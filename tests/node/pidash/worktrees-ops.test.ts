/**
 * #1427 — Unit tests for PiDash backend worktree operations (`extensions/pidash/browser-ops.ts`)
 * and session-state worktree summary persistence (`scripts/pidash-session-state.ts`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GitAsyncRunner } from "../../../extensions/orchestrator/git-helpers.ts";
import type { WorktreePeerInfo } from "../../../extensions/orchestrator/worktree-helpers.ts";
import {
  loadWorktreesPayload,
  removeWorktreesOp,
} from "../../../extensions/pidash/browser-ops.ts";
import {
  authorizeWorktreeBrowserCommand,
} from "../../../scripts/pidash-session-state.ts";

const REPO_MAIN = "/repo";
const WT_CLEAN = "/repo/.worktrees/feat-clean";
const WT_DIRTY = "/repo/.worktrees/feat-dirty";
const WT_PEER = "/repo/.worktrees/feat-peer";
const WT_LOCKED = "/repo/.worktrees/feat-locked";

const SAMPLE_PORCELAIN = [
  `worktree ${REPO_MAIN}`,
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  `worktree ${WT_CLEAN}`,
  "HEAD 2222222222222222222222222222222222222222",
  "branch refs/heads/feat/clean",
  "",
  `worktree ${WT_DIRTY}`,
  "HEAD 3333333333333333333333333333333333333333",
  "branch refs/heads/feat/dirty",
  "",
  `worktree ${WT_PEER}`,
  "HEAD 4444444444444444444444444444444444444444",
  "branch refs/heads/feat/peer",
  "",
  `worktree ${WT_LOCKED}`,
  "HEAD 5555555555555555555555555555555555555555",
  "branch refs/heads/feat/locked",
  "locked in use",
  "",
].join("\n");

function makeMockGit(opts: {
  porcelain?: string;
  dirtyByPath?: Record<string, string>;
  logByPath?: Record<string, string>;
  statusShortByPath?: Record<string, string>;
  removeCalls?: string[];
  removeArgs?: string[][];
  pruneOutput?: { stdout: string; stderr?: string; code: number };
} = {}): GitAsyncRunner {
  const porcelain = opts.porcelain ?? SAMPLE_PORCELAIN;
  const dirtyByPath = opts.dirtyByPath ?? {
    [REPO_MAIN]: "",
    [WT_CLEAN]: "",
    [WT_DIRTY]: " M src/app.ts\n?? new.txt\n",
    [WT_PEER]: "",
    [WT_LOCKED]: "",
  };
  return async (args: string[], cwd?: string) => {
    if (args[0] === "worktree" && args[1] === "list") {
      return { stdout: porcelain, stderr: "", code: 0 };
    }
    if (args[0] === "status" && args[1] === "--porcelain") {
      return { stdout: dirtyByPath[cwd ?? ""] ?? "", stderr: "", code: 0 };
    }
    if (args[0] === "status" && args[1] === "--short") {
      const out = opts.statusShortByPath?.[cwd ?? ""] ?? dirtyByPath[cwd ?? ""] ?? "";
      return { stdout: out, stderr: "", code: 0 };
    }
    if (args[0] === "log" && args[1] === "-1") {
      return { stdout: opts.logByPath?.[cwd ?? ""] ?? "feat: sample commit", stderr: "", code: 0 };
    }
    if (args[0] === "worktree" && args[1] === "prune") {
      return opts.pruneOutput ?? { stdout: "Removing worktrees/stale: gitdir file points to non-existent location", stderr: "", code: 0 };
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      opts.removeArgs?.push(args);
      const target = args[2] === "--force" ? (args[3] ?? "") : (args[2] ?? "");
      opts.removeCalls?.push(target);
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: `unexpected git args: ${args.join(" ")}`, code: 1 };
  };
}

const ACTIVE_PEER: WorktreePeerInfo = {
  name: "peer-worker",
  project: "repo",
  cwd: WT_PEER,
  busy: true,
  pid: 99999,
  purpose: "implementing feature",
};

describe("browser-ops worktrees (#1427)", () => {
  it("removeWorktreesOp strictly enforces main/current/dirty/locked/active-peer/unverified-registry guards server-side", async () => {
    const removeCalls: string[] = [];
    const runGitAsync = makeMockGit({ removeCalls });
    const deps = { runGitAsync, readLivePeers: () => [ACTIVE_PEER] };

    // Main worktree rejected
    const rMain = await removeWorktreesOp(REPO_MAIN, [REPO_MAIN], deps);
    assert.equal(rMain.ok, false);
    assert.match(rMain.message, /main worktree/i);

    // Current linked worktree rejected
    const rCurrent = await removeWorktreesOp(WT_CLEAN, [WT_CLEAN], deps);
    assert.equal(rCurrent.ok, false);
    assert.match(rCurrent.message, /current session/i);

    // Dirty worktree rejected without force, surfacing needsForce: true
    const rDirty = await removeWorktreesOp(REPO_MAIN, [WT_DIRTY], deps);
    assert.equal(rDirty.ok, false);
    assert.equal(rDirty.needsForce, true);
    assert.equal(rDirty.failed?.[0]?.needsForce, true);
    assert.match(rDirty.message, /uncommitted/i);

    // Active COMS peer rejected
    const rPeer = await removeWorktreesOp(REPO_MAIN, [WT_PEER], deps);
    assert.equal(rPeer.ok, false);
    assert.match(rPeer.message, /active COMS peer/i);

    // Locked worktree rejected
    const rLocked = await removeWorktreesOp(REPO_MAIN, [WT_LOCKED], deps);
    assert.equal(rLocked.ok, false);
    assert.match(rLocked.message, /locked/i);

    // Unverified COMS registry fails closed
    const rUnverified = await removeWorktreesOp(REPO_MAIN, [WT_CLEAN], {
      runGitAsync,
      inspectLivePeers: () => ({ peers: [], verified: false, error: "EACCES" }),
    });
    assert.equal(rUnverified.ok, false);
    assert.match(rUnverified.message, /Cannot verify active COMS peers/i);

    assert.equal(removeCalls.length, 0, "git worktree remove must never be invoked for blocked targets");
  });

  it("removeWorktreesOp supports { force: true } for dirty worktrees while still hard-blocking main/current/locked/active-peer (#1750)", async () => {
    const removeArgs: string[][] = [];
    const runGitAsync = makeMockGit({ removeArgs });
    const deps = { runGitAsync, readLivePeers: () => [ACTIVE_PEER] };

    // Force succeeds for dirty worktree and passes --force to git
    const forcedDirty = await removeWorktreesOp(REPO_MAIN, [WT_DIRTY], deps, { force: true });
    assert.equal(forcedDirty.ok, true);
    assert.deepEqual(forcedDirty.removed, [WT_DIRTY]);
    assert.deepEqual(removeArgs, [["worktree", "remove", "--force", WT_DIRTY]]);

    // Hard-blocked targets remain rejected even when { force: true }
    removeArgs.length = 0;
    for (const [cwd, target] of [
      [REPO_MAIN, REPO_MAIN],
      [WT_CLEAN, WT_CLEAN],
      [REPO_MAIN, WT_PEER],
      [REPO_MAIN, WT_LOCKED],
    ] as const) {
      const res = await removeWorktreesOp(cwd, [target], deps, { force: true });
      assert.equal(res.ok, false);
      assert.equal(res.needsForce, undefined);
    }
    assert.equal(removeArgs.length, 0, "force: true must never bypass hard protections");

    // Replacement worktree at same path with mismatched expected HEAD/branch is rejected even with force: true
    const mismatch = await removeWorktreesOp(
      REPO_MAIN,
      [WT_DIRTY],
      { runGitAsync, readLivePeers: () => [] },
      { force: true, expectedByPath: { [WT_DIRTY]: { head: "0000000000000000000000000000000000000000", branch: "feat/dirty" } } },
    );
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.needsForce, undefined);
    assert.match(mismatch.message, /changed since confirmation/i);
    assert.equal(removeArgs.length, 0);
  });

  it("loadWorktreesPayload inspects peers in strict mode so stale-heartbeat live peers block canForceRemove (#1750)", async () => {
    const strictFlags: Array<boolean | undefined> = [];
    const payload = await loadWorktreesPayload(REPO_MAIN, {
      forceRefresh: true,
      includePrs: false,
      deps: {
        runGitAsync: makeMockGit(),
        inspectLivePeers: (_cwd, opts) => {
          strictFlags.push(opts?.strict);
          return {
            verified: true,
            peers: opts?.strict
              ? [{ name: "stale-live-peer", project: "repo", cwd: WT_DIRTY, busy: false, pid: 1234, purpose: "" }]
              : [],
          };
        },
      },
    });
    assert.deepEqual(strictFlags, [true]);
    const dirtyItem = payload.worktrees.find((w) => w.path === WT_DIRTY)!;
    assert.equal(dirtyItem.canRemove, false);
    assert.equal(dirtyItem.canForceRemove, undefined);
    assert.match(dirtyItem.removeBlockedReason!, /stale-live-peer/);
  });
});

describe("pidash-session-state worktree fields (#1427)", () => {
  it("authorizeWorktreeBrowserCommand restricts mutations to localhost and enforces watched-session matching", () => {
    // Localhost watching target session: allowed for read & mutation
    assert.deepEqual(
      authorizeWorktreeBrowserCommand({
        command: "worktrees-remove",
        targetSessionId: "s1",
        watchedSessionId: "s1",
        remoteAddress: "127.0.0.1",
      }),
      { allowed: true },
    );
    assert.deepEqual(
      authorizeWorktreeBrowserCommand({
        command: "worktrees-prune",
        targetSessionId: "s1",
        watchedSessionId: "s1",
        remoteAddress: "::ffff:127.0.0.1",
      }),
      { allowed: true },
    );

    // Non-loopback LAN client on loopback bind: mutations blocked; on non-loopback bind: full mutation access
    const lanRemove = authorizeWorktreeBrowserCommand({
      command: "worktrees-remove",
      targetSessionId: "s1",
      watchedSessionId: "s1",
      remoteAddress: "192.168.1.50",
    });
    assert.equal(lanRemove.allowed, false);
    assert.match((lanRemove as any).reason, /localhost/i);

    const lanPrune = authorizeWorktreeBrowserCommand({
      command: "worktrees-prune",
      targetSessionId: "s1",
      watchedSessionId: "s1",
      remoteAddress: "10.0.0.12",
    });
    assert.equal(lanPrune.allowed, false);

    assert.deepEqual(
      authorizeWorktreeBrowserCommand({
        command: "worktrees-remove",
        targetSessionId: "s1",
        watchedSessionId: "s1",
        remoteAddress: "192.168.1.50",
        listenAddress: "10.20.30.198",
      }),
      { allowed: true },
    );
    assert.deepEqual(
      authorizeWorktreeBrowserCommand({
        command: "worktrees-prune",
        targetSessionId: "s1",
        watchedSessionId: "s1",
        remoteAddress: "10.0.0.12",
        listenAddress: "0.0.0.0",
      }),
      { allowed: true },
    );

    assert.deepEqual(
      authorizeWorktreeBrowserCommand({
        command: "worktrees-list",
        targetSessionId: "s1",
        watchedSessionId: "s1",
        remoteAddress: "192.168.1.50",
      }),
      { allowed: true },
    );

    // Cross-session targeting (not watching targetSessionId) rejected even on localhost
    const crossSession = authorizeWorktreeBrowserCommand({
      command: "worktrees-list",
      targetSessionId: "s2",
      watchedSessionId: "s1",
      remoteAddress: "127.0.0.1",
    });
    assert.equal(crossSession.allowed, false);
    assert.match((crossSession as any).reason, /not watching/i);
  });
});
