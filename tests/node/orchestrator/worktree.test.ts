/**
 * Tests for worktree helpers, COMS peer matching, cleanup guards,
 * /worktree overlay + subcommands, /status summary, and autocomplete (#1316).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { describe, it, beforeEach, afterEach } from "node:test";
import { hyperlink } from "@earendil-works/pi-tui";
import {
  countLinkedWorktrees,
  detectWorktreePresence,
  invalidateWorktreeCache,
  isInLinkedWorktree,
  listWorktreesAsync,
  parseGitStatusPorcelain,
  parseWorktreePorcelain,
  runGitAsync,
  type GitAsyncRunner,
  type OpenPr,
} from "../../../extensions/orchestrator/git-helpers.js";
import { registerExtendedAutocomplete } from "../../../extensions/orchestrator/extended-autocomplete.js";
import { registerStatus } from "../../../extensions/orchestrator/status.js";
import {
  buildWorktreeDetailLines,
  buildWorktreeRowParts,
  executeGuardedWorktreeRemove,
  loadWorktreeDetail,
  openWorktreeOverlay,
  registerWorktree,
} from "../../../extensions/orchestrator/worktree.js";
import {
  attachPeersToWorktrees,
  canRemoveWorktree,
  copyTextToClipboard,
  fetchOpenPrsByBranchAsync,
  formatPruneResult,
  formatWorktreeStatusSummary,
  formatWorktreeTable,
  inspectLiveComsPeers,
  withoutOtherMachines,
  isGitForceRemoveError,
  runClipboardCommand,
  type GhPrListRunner,
  type WorktreePeerInfo,
  type WorktreeView,
} from "../../../extensions/orchestrator/worktree-helpers.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const SAMPLE_PORCELAIN = [
  "worktree /repo",
  "HEAD aaaaaaa11111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  "worktree /repo/.worktrees/feat-a",
  "HEAD bbbbbbb22222222222222222222222222222222",
  "branch refs/heads/feat/a",
  "",
  "worktree /repo/.worktrees/detached-wt",
  "HEAD ccccccc33333333333333333333333333333333",
  "detached",
  "locked in use by CI",
  "",
  "worktree /repo/.worktrees/stale-wt",
  "HEAD ddddddd44444444444444444444444444444444",
  "branch refs/heads/fix/stale",
  "prunable gitdir file points to non-existent location",
  "",
].join("\n");

describe("parseWorktreePorcelain & listWorktreesAsync (#1316)", () => {
  beforeEach(() => invalidateWorktreeCache());

  it("parses main, linked, detached, locked, prunable, and longest-prefix isCurrent", () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo/.worktrees/feat-a/nested/dir");
    assert.equal(entries.length, 4);

    assert.equal(entries[0].path, "/repo");
    assert.equal(entries[0].branch, "main");
    assert.equal(entries[0].isMain, true);
    assert.equal(entries[0].isCurrent, false);

    assert.equal(entries[1].path, "/repo/.worktrees/feat-a");
    assert.equal(entries[1].branch, "feat/a");
    assert.equal(entries[1].isMain, false);
    assert.equal(entries[1].isCurrent, true);

    assert.equal(entries[2].detached, true);
    assert.equal(entries[2].branch, null);
    assert.equal(entries[2].locked, true);
    assert.equal(entries[2].lockedReason, "in use by CI");

    assert.equal(entries[3].prunable, true);
    assert.equal(entries[3].prunableReason, "gitdir file points to non-existent location");

    assert.equal(isInLinkedWorktree(entries), true);
    assert.equal(countLinkedWorktrees(entries), 3);
  });

  it("marks main worktree as isCurrent when cwd is in main checkout", () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo/src");
    assert.equal(entries[0].isCurrent, true);
    assert.equal(entries[1].isCurrent, false);
    assert.equal(isInLinkedWorktree(entries), false);
  });

  it("parses bare worktrees and git status porcelain counters", () => {
    const bareRaw = "worktree /srv/bare.git\nbare\n";
    const bare = parseWorktreePorcelain(bareRaw);
    assert.equal(bare.length, 1);
    assert.equal(bare[0].bare, true);
    assert.equal(bare[0].branch, null);

    const dirty = parseGitStatusPorcelain(" M a.ts\nA  b.ts\n D c.ts\n?? d.ts\nUU e.ts\n");
    assert.deepEqual(dirty, { modified: 2, added: 1, deleted: 1, untracked: 1, total: 5 });
    assert.deepEqual(parseGitStatusPorcelain(""), { modified: 0, added: 0, deleted: 0, untracked: 0, total: 0 });
  });

  it("caches worktree listing within TTL until forceRefresh", async () => {
    let updated = false;
    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree") {
        return {
          stdout: updated
            ? SAMPLE_PORCELAIN.replace("refs/heads/feat/a", "refs/heads/feat/updated")
            : SAMPLE_PORCELAIN,
          code: 0,
        };
      }
      if (args[0] === "status") return { stdout: " M index.ts\n", code: 0 };
      return { stdout: "", code: 0 };
    };

    const first = await listWorktreesAsync("/repo/.worktrees/feat-a", { runGitAsync: runner, ttlMs: 5_000 });
    assert.equal(first[1].branch, "feat/a");

    updated = true;
    const cached = await listWorktreesAsync("/repo/.worktrees/feat-a", { runGitAsync: runner, ttlMs: 5_000 });
    assert.equal(cached[1].branch, "feat/a", "should reuse cached listing within TTL");

    const refreshed = await listWorktreesAsync("/repo/.worktrees/feat-a", {
      runGitAsync: runner,
      includeDirty: true,
      forceRefresh: true,
    });
    assert.equal(refreshed[1].branch, "feat/updated", "forceRefresh should bypass cache");
    assert.equal(refreshed[0].dirty?.total, 1);
    assert.equal(refreshed[3].dirty, undefined, "prunable worktree skips git status");
  });

  it("prevents older worktree listing from overwriting newer forced refresh", async () => {
    let resolveSlow!: (v: { stdout: string; code: number }) => void;
    const slowPromise = new Promise<{ stdout: string; code: number }>((r) => { resolveSlow = r; });
    let started = 0;

    const runner: GitAsyncRunner = async () => {
      started++;
      if (started === 1) return slowPromise;
      return { stdout: "worktree /repo\nHEAD bbb\nbranch refs/heads/main\n", code: 0 };
    };

    const olderLoad = listWorktreesAsync("/repo", { runGitAsync: runner, ttlMs: 5_000 });
    const newerLoad = await listWorktreesAsync("/repo", {
      runGitAsync: runner,
      ttlMs: 5_000,
      forceRefresh: true,
    });
    assert.equal(newerLoad.length, 1);

    resolveSlow({ stdout: SAMPLE_PORCELAIN, code: 0 });
    await olderLoad;

    const cachedAfter = await listWorktreesAsync("/repo", { runGitAsync: runner, ttlMs: 5_000 });
    assert.equal(cachedAfter.length, 1, "stale older refresh must not overwrite newer cached listing");
  });

  it("does not cache non-zero exit failures", async () => {
    let failedOnce = false;
    const runner: GitAsyncRunner = async () => {
      if (!failedOnce) {
        failedOnce = true;
        return { stdout: "", code: 128 };
      }
      return { stdout: "worktree /repo\nHEAD aaa\nbranch refs/heads/main\n", code: 0 };
    };
    const r1 = await listWorktreesAsync("/repo", { runGitAsync: runner });
    assert.deepEqual(r1, []);
    const r2 = await listWorktreesAsync("/repo", { runGitAsync: runner });
    assert.equal(r2.length, 1);
  });

  it("runs real runGitAsync against a temporary git repository", async () => {
    const tmpRepo = makeTempDir("wt-real-git-");
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmpRepo, env: isolatedGitEnv() });
      const res = await runGitAsync(["worktree", "list", "--porcelain"], tmpRepo);
      assert.equal(res.code, 0);
      assert.match(res.stdout, /worktree /);
      assert.equal(detectWorktreePresence(tmpRepo), false);

      const nonRepo = makeTempDir("wt-non-git-");
      try {
        const failRes = await runGitAsync(["rev-parse", "--git-dir"], nonRepo);
        assert.notEqual(failRes.code, 0);
      } finally {
        rmSync(nonRepo, { recursive: true, force: true });
      }
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe("sessions of other machines (#2378)", () => {
  it("leaves out the same path on another machine, and keeps everything it is not sure about (#2378)", () => {
    const row = (sessionId: string, machine: string, more = {}) => ({ sessionId, machine, remote: true, backend: "native", supervised: false, cwd: "/home/dev/demo", ...more });
    const rows = [
      row("own", "desk"),
      row("same-machine", "desk"),
      row("other-machine", "build-host"),
      row("container", "build-host", { backend: "podman", supervised: true }),
      row("next-to-hub", "hub-host", { remote: undefined }),
    ];
    const left = (own: string | null, list = rows) => withoutOtherMachines(list, own).map((r: any) => r.sessionId);
    assert.deepEqual(left("own"), ["own", "same-machine", "container", "next-to-hub"]);
    assert.deepEqual(left("next-to-hub"), ["container", "next-to-hub"], "on the machine of the hub");
    assert.equal(left("container").length, 5, "a container does not know its machine");
    assert.equal(left(null).length, 5);
  });
});

describe("COMS peer matching & cleanup guards (#1316)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir("wt-coms-");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("queries live peers from pi-ws-server GET /api/peers and matches by longest worktree prefix", async () => {
    let seenAuth = "";
    const srv = http.createServer((req, res) => {
      if (req.url === "/api/peers") {
        seenAuth = String(req.headers.authorization ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            peers: [
              {
                sessionId: "sess-1",
                cname: "peer-live",
                project: "proj-a",
                cwd: "/repo/.worktrees/feat-a/sub",
                status: "working",
                pid: 12345,
                purpose: "working on #1316",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const { peers } = await inspectLiveComsPeers("/repo", { wsHubUrl: `ws://127.0.0.1:${port}`, wsHubToken: "tok-secret" });
      assert.equal(seenAuth, "Bearer tok-secret");
      assert.deepEqual(peers.map((p) => [p.name, p.busy, p.pid]), [["peer-live", true, 12345]]);

      const views = attachPeersToWorktrees(parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo"), peers);
      assert.equal(views[0].peers.length, 0, "main worktree must not steal nested linked-worktree peer");
      assert.deepEqual(views[1].peers.map((p) => p.name), ["peer-live"]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("returns unverified result when pi-ws-server is unconfigured", async () => {
    const unconfigured = await inspectLiveComsPeers("/repo", {
      env: { NODE_TEST_CONTEXT: "1" },
      strict: true,
    });
    assert.equal(unconfigured.verified, false);
    assert.deepEqual(unconfigured.peers, []);
    assert.ok(unconfigured.error);
  });

  it("returns unverified result when pi-ws-server is unreachable", async () => {
    const unreachable = await inspectLiveComsPeers("/repo", {
      wsHubUrl: "ws://127.0.0.1:1",
      timeoutMs: 300,
      strict: true,
    });
    assert.equal(unreachable.verified, false);
    assert.deepEqual(unreachable.peers, []);
    assert.ok(unreachable.error);
  });

  it("returns unverified result when /api/peers responds with non-200 status", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await inspectLiveComsPeers("/repo", {
        wsHubUrl: `ws://127.0.0.1:${port}`,
      });
      assert.equal(res.verified, false);
      assert.deepEqual(res.peers, []);
      assert.match(res.error ?? "", /http_503/);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("marks malformed /api/peers responses as unverified in strict mode", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not-valid-json");
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await inspectLiveComsPeers("/repo", {
        wsHubUrl: `ws://127.0.0.1:${port}`,
        strict: true,
      });
      assert.equal(res.verified, false);
      assert.match(res.error ?? "", /malformed/);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  describe("canRemoveWorktree guards", () => {
    const baseView = (): WorktreeView => ({
      id: "/repo/.worktrees/clean",
      path: "/repo/.worktrees/clean",
      head: "aaaaaaa1111111",
      branch: "feat/clean",
      detached: false,
      bare: false,
      isMain: false,
      isCurrent: false,
      locked: false,
      prunable: false,
      dirty: { modified: 0, added: 0, deleted: 0, untracked: 0, total: 0 },
      peers: [],
    });

    it("allows removing a clean linked worktree", () => {
      assert.deepEqual(canRemoveWorktree(baseView()), { allowed: true });
    });

    it("refuses removing the main worktree", () => {
      assert.equal(canRemoveWorktree({ ...baseView(), isMain: true }).allowed, false);
    });

    it("refuses removing the current session worktree", () => {
      assert.equal(canRemoveWorktree({ ...baseView(), isCurrent: true }).allowed, false);
    });

    it("refuses removing a worktree with an active COMS peer", () => {
      const peer: WorktreePeerInfo = { name: "peer-x", project: "p", cwd: "/repo/.worktrees/clean", busy: false, pid: 1, purpose: "" };
      const res = canRemoveWorktree({ ...baseView(), peers: [peer] });
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /peer-x/);
    });

    it("refuses removing a worktree when COMS peer state is unverified", () => {
      const res = canRemoveWorktree({ ...baseView(), peersUnverifiedReason: "unreadable COMS registry" });
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /unreadable COMS registry/);
    });

    it("refuses removing a locked worktree", () => {
      const res = canRemoveWorktree({ ...baseView(), locked: true, lockedReason: "CI" });
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /locked.*CI/i);
    });

    it("refuses removing a dirty worktree", () => {
      const res = canRemoveWorktree({
        ...baseView(),
        dirty: { modified: 2, added: 0, deleted: 0, untracked: 1, total: 3 },
      });
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /3 uncommitted changes/);
    });

    it("refuses removing a worktree with unknown dirty state", () => {
      assert.equal(canRemoveWorktree({ ...baseView(), dirty: undefined }).allowed, false);
    });

    it("allows removing a prunable worktree without dirty status", () => {
      assert.equal(canRemoveWorktree({ ...baseView(), prunable: true, dirty: undefined }).allowed, true);
    });

    it("distinguishes forceable dirty/unknown blockers from strictly hard-blocked worktrees (#1750)", () => {
      const peer: WorktreePeerInfo = { name: "peer-x", project: "p", cwd: "/repo/.worktrees/clean", busy: false, pid: 1, purpose: "" };

      // Hard-blocked: needsForce is false and stays blocked even when { force: true }
      for (const hard of [
        { ...baseView(), isMain: true },
        { ...baseView(), isCurrent: true },
        { ...baseView(), peers: [peer] },
        { ...baseView(), peersUnverifiedReason: "unreadable registry" },
        { ...baseView(), locked: true, lockedReason: "CI" },
      ]) {
        const res = canRemoveWorktree(hard);
        assert.equal(res.allowed, false);
        if (!res.allowed) assert.equal(res.needsForce, false);
        const forced = canRemoveWorktree(hard, { force: true });
        assert.equal(forced.allowed, false);
        if (!forced.allowed) assert.equal(forced.needsForce, false);
      }

      // Dirty worktree: needsForce is true without force, allowed with { force: true }
      const dirtyWt = { ...baseView(), dirty: { modified: 1, added: 0, deleted: 0, untracked: 1, total: 2 } };
      const dirtyGuard = canRemoveWorktree(dirtyWt);
      assert.equal(dirtyGuard.allowed, false);
      if (!dirtyGuard.allowed) assert.equal(dirtyGuard.needsForce, true);
      assert.deepEqual(canRemoveWorktree(dirtyWt, { force: true }), { allowed: true });

      // Unknown dirty state: needsForce is true without force, allowed with { force: true }
      const unknownDirtyWt = { ...baseView(), dirty: undefined };
      const unknownGuard = canRemoveWorktree(unknownDirtyWt);
      assert.equal(unknownGuard.allowed, false);
      if (!unknownGuard.allowed) assert.equal(unknownGuard.needsForce, true);
      assert.deepEqual(canRemoveWorktree(unknownDirtyWt, { force: true }), { allowed: true });
    });

    it("detects git stderr errors requiring --force without matching locked worktrees or path words (#1750)", () => {
      assert.equal(isGitForceRemoveError("fatal: '/repo/.worktrees/a' contains modified or untracked files, use --force to delete it"), true);
      assert.equal(isGitForceRemoveError("fatal: '/repo/.worktrees/fix-locked-state' contains modified or untracked files, use --force to delete it"), true);
      assert.equal(isGitForceRemoveError("fatal: working trees containing submodules cannot be moved or removed"), true);
      assert.equal(isGitForceRemoveError("fatal: cannot remove a locked working tree; use 'remove -f -f' to override"), false);
      assert.equal(isGitForceRemoveError("fatal: '/repo/.worktrees/use --force' permission denied"), false);
      assert.equal(isGitForceRemoveError("fatal: permission denied"), false);
      assert.equal(isGitForceRemoveError(""), false);
    });
  });

  it("executeGuardedWorktreeRemove supports --force for dirty worktrees, blocks hard guards even with force, and surfaces git needsForce (#1750)", async () => {
    const calls: string[][] = [];
    const dirtyRunner: GitAsyncRunner = async (args) => {
      calls.push(args);
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "status") return { stdout: " M dirty.ts\n?? untracked.txt\n", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };

    // Non-force on dirty returns needsForce: true without calling git remove
    const blocked = await executeGuardedWorktreeRemove("/repo", "/repo/.worktrees/feat-a", {
      runGitAsync: dirtyRunner,
      readLivePeers: () => [],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsForce, true);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);

    // Force on dirty calls git worktree remove --force <path>
    const forced = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/feat-a",
      { runGitAsync: dirtyRunner, readLivePeers: () => [] },
      { force: true },
    );
    assert.equal(forced.ok, true);
    assert.equal(
      calls.some((a) => a[0] === "worktree" && a[1] === "remove" && a[2] === "--force" && a[3] === "/repo/.worktrees/feat-a"),
      true,
    );

    // Hard-blocked (locked / active peer) remain refused even with { force: true }
    calls.length = 0;
    const lockedForced = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/detached-wt",
      { runGitAsync: dirtyRunner, readLivePeers: () => [] },
      { force: true },
    );
    assert.equal(lockedForced.ok, false);
    assert.equal(lockedForced.needsForce, undefined);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);

    const peerForced = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/feat-a",
      {
        runGitAsync: dirtyRunner,
        readLivePeers: () => [{ name: "peer-1", project: "p", cwd: "/repo/.worktrees/feat-a", busy: true, pid: 42, purpose: "" }],
      },
      { force: true },
    );
    assert.equal(peerForced.ok, false);
    assert.equal(peerForced.needsForce, undefined);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);

    // Clean pre-check where git remove fails with --force stderr returns needsForce: true when !force, and NOT when force: true
    const gitForceErrRunner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      if (args[0] === "worktree" && args[1] === "remove") {
        return {
          stdout: "",
          stderr: "fatal: '/repo/.worktrees/feat-a' contains modified or untracked files, use --force to delete it",
          code: 128,
        };
      }
      return { stdout: "", code: 0 };
    };
    const nonForceGitFail = await executeGuardedWorktreeRemove("/repo", "/repo/.worktrees/feat-a", {
      runGitAsync: gitForceErrRunner,
      readLivePeers: () => [],
    });
    assert.equal(nonForceGitFail.ok, false);
    assert.equal(nonForceGitFail.needsForce, true);

    const alreadyForcedGitFail = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/feat-a",
      { runGitAsync: gitForceErrRunner, readLivePeers: () => [] },
      { force: true },
    );
    assert.equal(alreadyForcedGitFail.ok, false);
    assert.equal(alreadyForcedGitFail.needsForce, undefined, "already-forced failure must not set needsForce again");

    // Replacement worktree at same path with different HEAD/branch must be rejected even with { force: true }
    calls.length = 0;
    const headMismatch = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/feat-a",
      { runGitAsync: dirtyRunner, readLivePeers: () => [] },
      { force: true, expectedHead: "9999999999999999999999999999999999999999", expectedBranch: "feat/a" },
    );
    assert.equal(headMismatch.ok, false);
    assert.equal(headMismatch.needsForce, undefined);
    assert.match(headMismatch.message, /changed since confirmation/i);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);

    const branchMismatch = await executeGuardedWorktreeRemove(
      "/repo",
      "/repo/.worktrees/feat-a",
      { runGitAsync: dirtyRunner, readLivePeers: () => [] },
      { force: true, expectedHead: "bbbbbbb22222222222222222222222222222222", expectedBranch: "feat/other" },
    );
    assert.equal(branchMismatch.ok, false);
    assert.match(branchMismatch.message, /changed since confirmation/i);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);
  });

  it("refuses executeGuardedWorktreeRemove when COMS peer state cannot be verified", async () => {
    const calls: string[][] = [];
    const runner: GitAsyncRunner = async (args) => {
      calls.push(args);
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };

    const res = await executeGuardedWorktreeRemove("/repo", "/repo/.worktrees/feat-a", {
      runGitAsync: runner,
      inspectLivePeers: () => ({ peers: [], verified: false, error: "EACCES reading registry" }),
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /EACCES reading registry/);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);
  });

  it("re-verifies live state inside executeGuardedWorktreeRemove before calling git remove", async () => {
    const calls: string[][] = [];
    const runner: GitAsyncRunner = async (args) => {
      calls.push(args);
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "status") return { stdout: " M dirty-now.ts\n", code: 0 };
      return { stdout: "", code: 0 };
    };

    const blocked = await executeGuardedWorktreeRemove("/repo", "/repo/.worktrees/feat-a", {
      runGitAsync: runner,
      readLivePeers: () => [],
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /uncommitted/);
    assert.equal(calls.some((a) => a[0] === "worktree" && a[1] === "remove"), false);

    const cleanCalls: string[][] = [];
    let changed = 0;
    const cleanRunner: GitAsyncRunner = async (args) => {
      cleanCalls.push(args);
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };
    const removed = await executeGuardedWorktreeRemove("/repo", "/repo/.worktrees/feat-a", {
      runGitAsync: cleanRunner,
      readLivePeers: () => [],
      onWorktreesChanged: () => { changed++; },
    });
    assert.equal(removed.ok, true);
    assert.equal(changed, 1);
    assert.equal(cleanCalls.some((a) => a[0] === "worktree" && a[1] === "remove" && a[2] === "/repo/.worktrees/feat-a"), true);
  });
});

describe("formatting & /worktree subcommands + overlay (#1316)", () => {
  it("formats plain-text table, 1-line /status summary, and prune results", () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo/.worktrees/feat-a");
    entries[0].dirty = { modified: 0, added: 0, deleted: 0, untracked: 0, total: 0 };
    entries[1].dirty = { modified: 2, added: 1, deleted: 0, untracked: 1, total: 4 };
    const peer: WorktreePeerInfo = { name: "peer-wt", project: "p", cwd: "/repo/.worktrees/feat-a", busy: true, pid: 42, purpose: "dev" };
    const views = attachPeersToWorktrees(entries, [peer]);

    const table = formatWorktreeTable(views, "/repo");
    assert.match(table, /Worktrees \(4 total, 3 linked\)/);
    assert.match(table, /feat\/a/);
    assert.match(table, /\[current\]/);
    assert.match(table, /~2 \+1 \?1/);
    assert.match(table, /@peer-wt/);
    assert.match(table, /\[locked\]/);
    assert.match(table, /\[prunable\]/);

    const summary = formatWorktreeStatusSummary(entries);
    assert.equal(summary, "⊞ Worktrees: 3 linked (current: feat/a [wt])");
    assert.equal(formatWorktreeStatusSummary([entries[0]]), null, "single checkout hides /status worktrees line");

    const emptyPrune = formatPruneResult("", "", 0);
    assert.equal(emptyPrune.ok, true);
    assert.match(emptyPrune.message, /No stale worktrees/);

    const realPrune = formatPruneResult("", "Removing worktrees/stale: gitdir file points to non-existent location\n", 0);
    assert.equal(realPrune.ok, true);
    assert.equal(realPrune.pruned.length, 1);
    assert.match(realPrune.message, /Pruned 1 stale worktree/);

    const errPrune = formatPruneResult("", "fatal: not a git repository", 128);
    assert.equal(errPrune.ok, false);
    assert.match(errPrune.message, /fatal: not a git repository/);
  });

  it("renders overlay row parts and detail lines with HEAD, status, COMS peer, PR link, and guard status", () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo/.worktrees/feat-a");
    entries[1].dirty = { modified: 1, added: 0, deleted: 0, untracked: 1, total: 2 };
    const prUrl = "https://github.com/myk-org/pi-config/pull/1323";
    const prs = new Map<string, OpenPr>([["feat/a", { number: 1323, url: prUrl }]]);
    const views = attachPeersToWorktrees(
      entries,
      [{ name: "peer-worktree-ux", project: "p", cwd: "/repo/.worktrees/feat-a", busy: true, pid: 77, purpose: "#1316" }],
      prs,
    );

    const theme = fakeTheme();
    const parts = buildWorktreeRowParts(views[1], "/repo", theme as any);
    assert.equal(parts.title, "feat/a");
    assert.match(parts.idLabel, /\[current\]/);
    assert.ok(parts.rightParts.some((p) => p.includes(hyperlink("#1323", prUrl))));
    assert.ok(parts.rightParts.some((p) => p.includes("~1 ?1")));
    assert.ok(parts.rightParts.some((p) => p.includes("peer-worktree-ux")));

    const mainParts = buildWorktreeRowParts(views[0], "/repo", theme as any);
    assert.equal(mainParts.rightParts.some((p) => p.includes("#1323")), false);

    const detailLines = buildWorktreeDetailLines(
      views[1],
      { headSubject: "feat: initial worktree ux", statusLines: [" M a.ts", "?? b.ts"] },
      theme as any,
    );
    const joined = detailLines.join("\n");
    assert.match(joined, /\/repo\/.worktrees\/feat-a/);
    assert.ok(joined.includes(hyperlink("#1323", prUrl)));
    assert.ok(joined.includes(hyperlink(prUrl, prUrl)));
    assert.match(joined, /feat: initial worktree ux/);
    assert.match(joined, /peer-worktree-ux \(busy, pid:77\) — #1316/);
    assert.match(joined, /M a\.ts/);
    assert.match(joined, /Cannot remove the current session/);

    const mainDetail = buildWorktreeDetailLines(views[0], { headSubject: "main", statusLines: [] }, theme as any).join("\n");
    assert.doesNotMatch(mainDetail, /^PR\s+/m);
  });

  it("marks failed detail git status as unavailable instead of clean", async () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo");
    const views = attachPeersToWorktrees(entries, []);
    const detail = await loadWorktreeDetail(views[1], async (args) => {
      if (args[0] === "log") return { stdout: "feat: wip", code: 0 };
      return { stdout: "", stderr: "fatal: unable to read index", code: 128 };
    });
    assert.equal(detail.statusOk, false);
    assert.match(detail.statusError ?? "", /unable to read index/);

    const lines = buildWorktreeDetailLines(views[1], detail, fakeTheme() as any).join("\n");
    assert.match(lines, /Working tree status unavailable/);
    assert.doesNotMatch(lines, /Working tree clean/);
  });

  it("ignores unsafe PR URLs and non-positive PR numbers when fetching open PRs", async () => {
    const prUrl = "https://github.com/myk-org/pi-config/pull/1323";
    const runner: GhPrListRunner = async () =>
      JSON.stringify([
        { number: 1323, url: prUrl, headRefName: "feat/a" },
        { number: 99, url: "javascript:alert(1)", headRefName: "feat/bad-url" },
        { number: 0, url: "https://github.com/myk-org/pi-config/pull/0", headRefName: "feat/zero" },
      ]);

    const res = await fetchOpenPrsByBranchAsync("/repo", { runner, ttlMs: 15_000 });
    assert.deepEqual(res.get("feat/a"), { number: 1323, url: prUrl });
    assert.equal(res.has("feat/bad-url"), false, "unsafe URL must be ignored");
    assert.equal(res.has("feat/zero"), false, "non-positive PR number must be ignored");
  });

  it("serves cached open PRs within TTL until forceRefresh", async () => {
    const prUrl1 = "https://github.com/myk-org/pi-config/pull/1323";
    const prUrl2 = "https://github.com/myk-org/pi-config/pull/1400";
    let updated = false;
    const runner: GhPrListRunner = async () =>
      JSON.stringify(
        updated
          ? [{ number: 1400, url: prUrl2, headRefName: "feat/a" }]
          : [{ number: 1323, url: prUrl1, headRefName: "feat/a" }],
      );

    const first = await fetchOpenPrsByBranchAsync("/repo-pr-cache", { runner, ttlMs: 15_000 });
    assert.equal(first.get("feat/a")?.number, 1323);

    updated = true;
    const cached = await fetchOpenPrsByBranchAsync("/repo-pr-cache", { runner, ttlMs: 15_000 });
    assert.equal(cached.get("feat/a")?.number, 1323, "should serve cached PR map within TTL");

    const refreshed = await fetchOpenPrsByBranchAsync("/repo-pr-cache", {
      runner,
      ttlMs: 15_000,
      forceRefresh: true,
    });
    assert.equal(refreshed.get("feat/a")?.number, 1400, "forceRefresh should bypass PR cache");
  });

  it("fails open on gh PR errors without caching failures", async () => {
    let step = 0;
    const flakyRunner: GhPrListRunner = async () => {
      step++;
      if (step === 1) throw new Error("gh not found");
      if (step === 2) return "not json{";
      return JSON.stringify([{ number: 42, url: "https://github.com/myk-org/pi-config/pull/42", headRefName: "feat/ok" }]);
    };
    const errRes = await fetchOpenPrsByBranchAsync("/repo-flaky", { runner: flakyRunner });
    assert.equal(errRes.size, 0);
    const badJsonRes = await fetchOpenPrsByBranchAsync("/repo-flaky", { runner: flakyRunner });
    assert.equal(badJsonRes.size, 0);
    const recovered = await fetchOpenPrsByBranchAsync("/repo-flaky", { runner: flakyRunner });
    assert.deepEqual(recovered.get("feat/ok"), { number: 42, url: "https://github.com/myk-org/pi-config/pull/42" });
  });

  it("formats PR column with OSC 8 hyperlinks for TUI and markdown links for headless, showing '-' when unmatched", () => {
    const entries = parseWorktreePorcelain(SAMPLE_PORCELAIN, "/repo/.worktrees/feat-a");
    entries[0].dirty = { modified: 0, added: 0, deleted: 0, untracked: 0, total: 0 };
    entries[1].dirty = { modified: 0, added: 0, deleted: 0, untracked: 0, total: 0 };
    const prUrl = "https://github.com/myk-org/pi-config/pull/1323";
    const views = attachPeersToWorktrees(
      entries,
      [],
      new Map<string, OpenPr>([["feat/a", { number: 1323, url: prUrl }]]),
    );

    const tuiTable = formatWorktreeTable(views, "/repo", { hyperlinks: true });
    assert.ok(tuiTable.includes(hyperlink("#1323", prUrl)));
    const tuiLines = tuiTable.split("\n");
    const mainLine = tuiLines.find((l) => l.includes("main"));
    assert.ok(mainLine && /\s-\s+clean/.test(mainLine), `expected '-' for worktree without PR: ${mainLine}`);

    const mdTable = formatWorktreeTable(views, "/repo", { hyperlinks: false });
    assert.ok(mdTable.includes(`[#1323](${prUrl})`));

    // When no worktrees have PRs, omit PR column entirely
    const noPrViews = attachPeersToWorktrees(entries, []);
    const plainTable = formatWorktreeTable(noPrViews, "/repo", { hyperlinks: true });
    assert.equal(plainTable.includes("\x1b]8;;"), false);
    assert.doesNotMatch(plainTable, /\s-\s+clean/);
  });

  const flushOverlayAsync = async (turns = 8): Promise<void> => {
    for (let i = 0; i < turns; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };

  const driveWorktreeOverlay = async (
    options: {
      cwd?: string;
      runner: GitAsyncRunner;
      copyToClipboard?: (text: string) => Promise<{ ok: boolean; method?: string; error?: string }>;
      readLivePeers?: () => WorktreePeerInfo[];
    },
    script: (
      comp: { handleInput?: (d: string) => void; render: (w: number) => string[] },
      render: () => string,
    ) => Promise<void>,
  ) => {
    const notifications: Array<{ msg: string; level: string }> = [];
    let customCalls = 0;
    let confirmCalls = 0;
    let selectCalls = 0;
    let scriptError: unknown;
    const theme = fakeTheme();
    const tui = fakeTui({ rows: 24 });
    const kb = fakeKeybindings();
    const ctx: any = {
      hasUI: true,
      cwd: options.cwd ?? "/repo",
      ui: {
        theme,
        notify: (msg: string, level: string) => notifications.push({ msg, level }),
        confirm: async () => {
          confirmCalls++;
          throw new Error("ctx.ui.confirm must not be called by /worktree in-overlay flows");
        },
        select: async () => {
          selectCalls++;
          throw new Error("ctx.ui.select must not be called by /worktree in-overlay flows");
        },
        custom: async (factory: any) => {
          customCalls++;
          return new Promise<any>((resolve) => {
            let settled = false;
            const comp = factory(tui, theme, kb, (val: any) => {
              if (settled) return;
              settled = true;
              comp.dispose?.();
              resolve(val);
            });
            void (async () => {
              try {
                await script(comp, () => comp.render(100).join("\n"));
              } catch (err) {
                scriptError = err;
              } finally {
                for (let i = 0; i < 6 && !settled; i++) {
                  comp.handleInput?.("\x1b");
                  await flushOverlayAsync(2);
                }
              }
            })();
          });
        },
      },
    };
    await openWorktreeOverlay(ctx, {
      runGitAsync: options.runner,
      readLivePeers: options.readLivePeers ?? (() => []),
      fetchOpenPrs: async () => new Map(),
      ...(options.copyToClipboard ? { copyToClipboard: options.copyToClipboard } : {}),
    });
    if (scriptError) throw scriptError;
    return { notifications, customCalls, confirmCalls, selectCalls };
  };

  it("drives openWorktreeOverlay detail actions in a single overlay: c copy, p prune, d in-overlay confirm remove", async () => {
    let removed = false;
    const copied: string[] = [];

    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") {
        const raw = removed
          ? "worktree /repo\nHEAD aaa\nbranch refs/heads/main\n"
          : [
              "worktree /repo",
              "HEAD aaaaaaa",
              "branch refs/heads/main",
              "",
              "worktree /repo/.worktrees/clean-wt",
              "HEAD bbbbbbb",
              "branch refs/heads/feat/clean",
              "",
            ].join("\n");
        return { stdout: raw, code: 0 };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        removed = true;
        return { stdout: "", code: 0 };
      }
      if (args[0] === "worktree" && args[1] === "prune") {
        return { stdout: "", stderr: "Removing worktrees/old: missing\n", code: 0 };
      }
      if (args[0] === "log") return { stdout: "chore: clean commit", code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };

    let confirmFrame = "";
    let listAfterRemove = "";
    const res = await driveWorktreeOverlay(
      {
        runner,
        copyToClipboard: async (text) => {
          copied.push(text);
          return { ok: true, method: "test" };
        },
      },
      async (comp, render) => {
        // Focus clean-wt (2nd row) and push detail in-place
        comp.handleInput?.("j");
        comp.handleInput?.("\r");
        await flushOverlayAsync();

        // Copy path & prune inside detail view without exiting overlay
        comp.handleInput?.("c");
        await flushOverlayAsync();
        comp.handleInput?.("p");
        await flushOverlayAsync();

        // Press 'd' -> pushes InOverlayConfirmView (default Cancel); verify Esc cancels, then re-open & confirm 'y'
        comp.handleInput?.("d");
        confirmFrame = render();
        assert.match(confirmFrame, /Remove worktree\?/);
        assert.match(confirmFrame, /clean-wt/);
        // Default Enter cancels (destructive: true)
        comp.handleInput?.("\r");
        await flushOverlayAsync();
        assert.equal(removed, false, "default Enter on destructive confirm must cancel");

        comp.handleInput?.("d");
        comp.handleInput?.("y");
        await flushOverlayAsync();
        listAfterRemove = render();
      },
    );

    assert.equal(res.customCalls, 1, "must stay in a single ctx.ui.custom overlay");
    assert.equal(res.confirmCalls, 0);
    assert.equal(res.selectCalls, 0);
    assert.deepEqual(copied, ["/repo/.worktrees/clean-wt"]);
    assert.equal(removed, true);
    const listBodyAfterRemove = listAfterRemove
      .split("\n")
      .filter((line) => line.startsWith("│") && !line.includes("Removed worktree"))
      .join("\n");
    assert.doesNotMatch(listBodyAfterRemove, /clean-wt/, "list refreshes live after in-overlay remove");
    assert.match(listAfterRemove, /Removed worktree.*clean-wt/, "inline removal confirmation persists on list");
    assert.ok(res.notifications.some((n) => n.msg.includes("Copied worktree path")));
    assert.ok(res.notifications.some((n) => n.msg.includes("Pruned 1 stale worktree")));
    assert.ok(res.notifications.some((n) => n.msg.includes("Removed worktree")));
  });

  it("refuses 'd' in detail view on current/dirty/peer worktrees without prompting confirm", async () => {
    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "log") return { stdout: "wip", code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };

    const res = await driveWorktreeOverlay(
      { cwd: "/repo/.worktrees/feat-a", runner },
      async (comp, render) => {
        // Initial selection is already feat-a ([current]); press Enter to open detail
        comp.handleInput?.("\r");
        await flushOverlayAsync();
        comp.handleInput?.("d");
        await flushOverlayAsync();
        assert.doesNotMatch(render(), /Remove worktree\?/, "must not push confirm view for current worktree");
      },
    );

    assert.equal(res.customCalls, 1);
    assert.equal(res.confirmCalls, 0);
    assert.ok(res.notifications.some((n) => n.level === "warning" && n.msg.includes("current session")));
  });

  it("uses best-effort OSC 52 wording when clipboard falls back to terminal sequence", async () => {
    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "log") return { stdout: "init", code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };
    const res = await driveWorktreeOverlay(
      { runner, copyToClipboard: async () => ({ ok: true, method: "osc52" }) },
      async (comp) => {
        comp.handleInput?.("j"); // feat-a
        comp.handleInput?.("\r");
        await flushOverlayAsync();
        comp.handleInput?.("c");
        await flushOverlayAsync();
      },
    );
    assert.equal(res.customCalls, 1);
    assert.ok(
      res.notifications.some((n) => n.msg.includes("OSC 52") && n.msg.includes("/repo/.worktrees/feat-a")),
      `expected OSC 52 wording with path, got: ${JSON.stringify(res.notifications)}`,
    );
  });

  it("handles Kitty CSI-u keys for list r/p and detail c/d/p/r in openWorktreeOverlay (#1391)", async () => {
    const copied: string[] = [];
    let pruneCount = 0;
    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
      if (args[0] === "worktree" && args[1] === "prune") {
        pruneCount++;
        return { stdout: "", code: 0 };
      }
      if (args[0] === "log") return { stdout: "init", code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };
    const res = await driveWorktreeOverlay(
      {
        runner,
        copyToClipboard: async (text) => {
          copied.push(text);
          return { ok: true, method: "test" };
        },
      },
      async (comp) => {
        comp.handleInput?.("\x1b[112;129u"); // Kitty p + NumLock in list view
        await flushOverlayAsync();
        comp.handleInput?.("j"); // feat-a
        comp.handleInput?.("\r"); // detail view
        await flushOverlayAsync();
        comp.handleInput?.("\x1b[1489::99u"); // non-Latin 'c'
        await flushOverlayAsync();
        comp.handleInput?.("\x1b[114;129u"); // Kitty 'r' + NumLock
        await flushOverlayAsync();
      },
    );
    assert.equal(res.customCalls, 1);
    assert.equal(pruneCount, 1);
    assert.deepEqual(copied, ["/repo/.worktrees/feat-a"]);
  });

  it("aborts pending in-overlay remove prompt cleanly if the overlay is disposed mid-confirmation", async () => {
    const gitRemoveCalls: string[][] = [];
    const runner: GitAsyncRunner = async (args) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: "worktree /repo\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repo/.worktrees/clean-wt\nHEAD bbb\nbranch refs/heads/feat/clean\n",
          code: 0,
        };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        gitRemoveCalls.push(args);
        return { stdout: "", code: 0 };
      }
      if (args[0] === "log") return { stdout: "clean", code: 0 };
      if (args[0] === "status") return { stdout: "", code: 0 };
      return { stdout: "", code: 0 };
    };
    const theme = fakeTheme();
    const tui = fakeTui({ rows: 24 });
    const kb = fakeKeybindings();
    let customCalls = 0;
    const ctx: any = {
      hasUI: true,
      cwd: "/repo",
      ui: {
        theme,
        notify: () => {},
        custom: async (factory: any) => {
          customCalls++;
          return new Promise<any>((resolve) => {
            const comp = factory(tui, theme, kb, (val: any) => {
              comp.dispose?.();
              resolve(val);
            });
            comp.handleInput?.("j");
            comp.handleInput?.("d");
            // Simulate abrupt overlay teardown while confirm prompt is open
            comp.dispose?.();
            resolve(null);
          });
        },
      },
    };
    await openWorktreeOverlay(ctx, {
      runGitAsync: runner,
      readLivePeers: () => [],
      fetchOpenPrs: async () => new Map(),
    });
    assert.equal(customCalls, 1);
    assert.deepEqual(gitRemoveCalls, []);
  });

  describe("copyTextToClipboard & runClipboardCommand", () => {
    it("dispatches pbcopy on darwin", async () => {
      const tried: string[] = [];
      const res = await copyTextToClipboard("/tmp/wt", {
        platform: "darwin",
        isTTY: false,
        runCommand: async (cmd) => {
          tried.push(cmd);
          return cmd === "pbcopy";
        },
      });
      assert.deepEqual(tried, ["pbcopy"]);
      assert.deepEqual(res, { ok: true, method: "pbcopy" });
    });

    it("prefers wl-copy on Wayland Linux before falling back to xclip and xsel", async () => {
      const tried: Array<{ cmd: string; args: string[] }> = [];
      const res = await copyTextToClipboard("/tmp/wt", {
        platform: "linux",
        waylandDisplay: "wayland-0",
        isTTY: false,
        runCommand: async (cmd, args) => {
          tried.push({ cmd, args });
          return cmd === "xsel";
        },
      });
      assert.deepEqual(tried, [
        { cmd: "wl-copy", args: ["--type", "text/plain"] },
        { cmd: "xclip", args: ["-selection", "clipboard"] },
        { cmd: "xsel", args: ["--clipboard", "--input"] },
      ]);
      assert.deepEqual(res, { ok: true, method: "xsel" });
    });

    it("falls back to OSC 52 on a TTY when clipboard utilities fail", async () => {
      const written: string[] = [];
      const res = await copyTextToClipboard("/repo/wt", {
        platform: "linux",
        waylandDisplay: "",
        isTTY: true,
        runCommand: async () => false,
        writeStdout: (data) => written.push(data),
      });
      assert.deepEqual(res, { ok: true, method: "osc52" });
      const b64 = Buffer.from("/repo/wt", "utf-8").toString("base64");
      assert.equal(written[0], `\x1b]52;c;${b64}\x07`);
    });

    it("returns an error outside a TTY when no clipboard utility succeeds", async () => {
      const res = await copyTextToClipboard("/repo/wt", {
        platform: "linux",
        waylandDisplay: "",
        isTTY: false,
        runCommand: async () => false,
      });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /No clipboard utility/);
    });

    it("returns true when runClipboardCommand exits with code 0", async () => {
      const ok = await runClipboardCommand(process.execPath, ["-e", "process.stdin.resume()"], "hello", 2000);
      assert.equal(ok, true);
    });

    it("returns false when runClipboardCommand exits with non-zero code", async () => {
      const ok = await runClipboardCommand(process.execPath, ["-e", "process.exit(1)"], "hello", 2000);
      assert.equal(ok, false);
    });

    it("kills hung clipboard process when runClipboardCommand exceeds timeout", async () => {
      const ok = await runClipboardCommand(
        process.execPath,
        ["-e", "setTimeout(() => {}, 10000)"],
        "hello",
        60,
      );
      assert.equal(ok, false);
    });
  });

  describe("/worktree command subcommands", () => {
    const prUrl = "https://github.com/myk-org/pi-config/pull/1323";

    const setupWorktreeCommand = () => {
      let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
      const sentMessages: string[] = [];
      const emittedEvents: string[] = [];
      const mockPi: any = {
        registerCommand(name: string, opts: any) {
          if (name === "worktree") handler = opts.handler;
        },
        registerTool() {},
        sendMessage(msg: any) {
          sentMessages.push(msg.content);
        },
        events: {
          emit(ch: string) {
            emittedEvents.push(ch);
          },
        },
      };
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") return { stdout: SAMPLE_PORCELAIN, code: 0 };
        if (args[0] === "worktree" && args[1] === "prune") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "status") return { stdout: "", code: 0 };
        return { stdout: "", code: 0 };
      };
      withSubagentChildEnv(undefined, () => {
        registerWorktree(mockPi, {
          runGitAsync: runner,
          readLivePeers: () => [],
          fetchOpenPrs: async () => new Map<string, OpenPr>([["feat/a", { number: 1323, url: prUrl }]]),
        });
      });
      assert.ok(handler);
      return { handler: handler!, sentMessages, emittedEvents };
    };

    it("skips /worktree registration when PI_SUBAGENT_CHILD=1", () => {
      const childRegistered: string[] = [];
      withSubagentChildEnv("1", () => {
        registerWorktree({ registerCommand: (n: string) => childRegistered.push(n) } as any);
      });
      assert.deepEqual(childRegistered, []);
    });

    it("falls back to markdown table via sendMessage when headless regardless of args", async () => {
      const { handler, sentMessages } = setupWorktreeCommand();
      await handler("", { hasUI: false, cwd: "/repo" });
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0], /Worktrees \(4 total, 3 linked\)/);
      assert.ok(sentMessages[0].includes(`[#1323](${prUrl})`));
    });

    it("removes multiple Space-selected clean worktrees via in-overlay confirm in a single overlay", async () => {
      const removedPaths: string[] = [];
      let viewsList = [
        { path: "/repo", head: "aaaa", branch: "main", isMain: true, isCurrent: true, detached: false, bare: false, locked: false, prunable: false },
        { path: "/repo/.worktrees/w1", head: "bbbb", branch: "feat/1", isMain: false, isCurrent: false, detached: false, bare: false, locked: false, prunable: false },
        { path: "/repo/.worktrees/w2", head: "cccc", branch: "feat/2", isMain: false, isCurrent: false, detached: false, bare: false, locked: false, prunable: false },
      ];
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const out = viewsList
            .map((w) => `worktree ${w.path}\nHEAD ${w.head}\nbranch refs/heads/${w.branch}\n`)
            .join("\n");
          return { stdout: out, stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          removedPaths.push(args[2]);
          viewsList = viewsList.filter((w) => w.path !== args[2]);
          return { stdout: "", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };
      let confirmFrame = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // w1
        comp.handleInput?.(" "); // select w1
        comp.handleInput?.("j"); // w2
        comp.handleInput?.(" "); // select w2
        comp.handleInput?.("x");
        confirmFrame = render();
        comp.handleInput?.("y");
        await flushOverlayAsync();
      });
      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.match(confirmFrame, /Remove 2 worktrees\?/);
      assert.deepEqual(removedPaths, ["/repo/.worktrees/w1", "/repo/.worktrees/w2"]);
      assert.match(res.notifications.at(-1)?.msg ?? "", /removed 2 worktrees/i);
    });
  });

  it("includes 1-line Worktrees summary in /status for detached HEAD linked worktrees", async () => {
    const tmpBase = makeTempDir("wt-status-detached-");
    const mainDir = join(tmpBase, "main");
    const wtDir = join(tmpBase, "detached-wt");
    try {
      mkdirSync(mainDir, { recursive: true });
      const gitEnv = isolatedGitEnv();
      execFileSync("git", ["init", "-q"], { cwd: mainDir, env: gitEnv });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir, env: gitEnv });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: mainDir, env: gitEnv });
      writeFileSync(join(mainDir, "a.txt"), "hello\n");
      execFileSync("git", ["add", "a.txt"], { cwd: mainDir, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainDir, env: gitEnv });
      execFileSync("git", ["worktree", "add", "-q", "--detach", wtDir, "HEAD"], { cwd: mainDir, env: gitEnv });

      let statusHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
      const mockPi: any = {
        registerCommand(name: string, opts: any) {
          if (name === "status") statusHandler = opts.handler;
        },
        registerTool() {},
      };
      registerStatus(mockPi, false, () => [], () => []);
      assert.ok(statusHandler);

      let notified = "";
      await statusHandler!("", {
        hasUI: true,
        cwd: wtDir,
        ui: { notify: (msg: string) => { notified = msg; } },
      });
      assert.match(notified, /Git: \(detached /);
      assert.match(notified, /⊞ Worktrees: 1 linked \(current: \(detached /);
    } finally {
      invalidateWorktreeCache();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("does not attach argument completions to zero-arg /worktree via extended-autocomplete", () => {
    const commands = new Map<string, any>();
    const mockPi: any = {
      registerCommand(name: string, opts: any) { commands.set(name, opts); },
      on() {},
      exec: async () => ({ code: 0, stdout: "" }),
    };
    withSubagentChildEnv(undefined, () => {
      registerExtendedAutocomplete(mockPi);
      mockPi.registerCommand("worktree", { description: "worktree", handler: async () => {} });
    });
    const cmd = commands.get("worktree");
    assert.equal(cmd?.getArgumentCompletions, undefined);
  });

  it("includes 1-line Worktrees summary in /status when linked worktrees exist", async () => {
    const base = makeTempDir("wt-status-git-");
    const mainDir = join(base, "main");
    const wtDir = join(base, "wt-linked");
    mkdirSync(mainDir, { recursive: true });
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-q"], { cwd: mainDir, env: gitEnv });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir, env: gitEnv });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainDir, env: gitEnv });
    writeFileSync(join(mainDir, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: mainDir, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainDir, env: gitEnv });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/linked", wtDir, "HEAD"], { cwd: mainDir, env: gitEnv });

    let statusHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const mockPi: any = {
      registerCommand(name: string, opts: any) {
        if (name === "status") statusHandler = opts.handler;
      },
      registerTool() {},
    };
    registerStatus(mockPi, false, () => [], () => []);
    assert.ok(statusHandler);

    let notified = "";
    await statusHandler!("", {
      hasUI: true,
      cwd: mainDir,
      ui: { notify: (msg: string) => { notified = msg; } },
    });
    assert.match(notified, /Git:/);
    assert.match(notified, /Worktrees:/);
  });

  it("omits Git and Worktrees lines in /status for non-git directories", async () => {
    const plainDir = makeTempDir("wt-status-nongit-");
    try {
      let statusHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
      const mockPi: any = {
        registerCommand(name: string, opts: any) {
          if (name === "status") statusHandler = opts.handler;
        },
        registerTool() {},
      };
      registerStatus(mockPi, false, () => [], () => []);
      assert.ok(statusHandler);

      let notified = "";
      await statusHandler!("", {
        hasUI: true,
        cwd: plainDir,
        ui: { notify: (msg: string) => { notified = msg; } },
      });
      assert.doesNotMatch(notified, /🔀 Git:/);
      assert.doesNotMatch(notified, /⊞ Worktrees:/);
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  describe("openWorktreeOverlay in-overlay Cancel / Force remove prompts (#1750, #2030)", () => {
    const makeDirtyRunner = (wtName: string, statusLine: string, onRemoved: () => void, gitRemoveCalls: string[][]): GitAsyncRunner => {
      let dirtyRemoved = false;
      return async (args, cwd) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const base = "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n";
          const dirty = `\nworktree /repo/.worktrees/${wtName}\nHEAD bbbb\nbranch refs/heads/feat/${wtName}\n`;
          return { stdout: dirtyRemoved ? base : base + dirty, stderr: "", code: 0 };
        }
        if (args[0] === "log") return { stdout: "wip", stderr: "", code: 0 };
        if (args[0] === "status") {
          return { stdout: cwd === `/repo/.worktrees/${wtName}` ? statusLine : "", stderr: "", code: 0 };
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          gitRemoveCalls.push(args);
          if (args.includes("--force")) {
            dirtyRemoved = true;
            onRemoved();
          }
          return { stdout: "", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };
    };

    it("defaults list view dirty-worktree force-remove choice to Cancel with zero git calls on Enter", async () => {
      const gitRemoveCalls: string[][] = [];
      let dirtyRemoved = false;
      const runner = makeDirtyRunner("dirty-wt", " M a.ts\n?? b.ts\n", () => { dirtyRemoved = true; }, gitRemoveCalls);

      let choiceFrame = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // dirty-wt
        comp.handleInput?.("d");
        choiceFrame = render();
        comp.handleInput?.("\r"); // default choice is Cancel
        await flushOverlayAsync();
      });

      assert.equal(res.customCalls, 1, "must never exit/reopen ctx.ui.custom");
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.match(choiceFrame, /Force remove/);
      assert.match(choiceFrame, /dirty-wt/);
      assert.match(choiceFrame, /2 uncommitted changes/);
      assert.match(choiceFrame, /Cancel/);
      assert.equal(gitRemoveCalls.length, 0);
      assert.equal(dirtyRemoved, false);
    });

    it("runs git worktree remove --force when Force remove is chosen for a dirty worktree in list view", async () => {
      const gitRemoveCalls: string[][] = [];
      let dirtyRemoved = false;
      const runner = makeDirtyRunner("dirty-wt", " M a.ts\n?? b.ts\n", () => { dirtyRemoved = true; }, gitRemoveCalls);

      const res = await driveWorktreeOverlay({ runner }, async (comp) => {
        comp.handleInput?.("j"); // dirty-wt
        comp.handleInput?.("d");
        comp.handleInput?.("f"); // Force remove shortcut
        await flushOverlayAsync();
      });

      assert.equal(res.customCalls, 1, "must never exit/reopen ctx.ui.custom");
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.deepEqual(gitRemoveCalls, [["worktree", "remove", "--force", "/repo/.worktrees/dirty-wt"]]);
      assert.equal(dirtyRemoved, true);
      assert.ok(res.notifications.some((n) => n.level === "info" && n.msg.includes("Removed worktree")));
    });

    it("warns inline without opening a prompt when list view 'd' targets a hard-blocked locked worktree", async () => {
      const gitRemoveCalls: string[][] = [];
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout:
              "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n\n" +
              "worktree /repo/.worktrees/locked-wt\nHEAD cccc\nbranch refs/heads/feat/locked\nlocked CI\n",
            stderr: "",
            code: 0,
          };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          gitRemoveCalls.push(args);
          return { stdout: "", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // locked-wt
        comp.handleInput?.("d");
        await flushOverlayAsync();
        assert.doesNotMatch(render(), /Remove worktree\?|Force remove/);
      });

      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.deepEqual(gitRemoveCalls, []);
      assert.ok(res.notifications.some((n) => n.level === "warning" && /locked/i.test(n.msg)));
    });

    it("escalates to in-overlay Force remove choice when non-force git remove fails with --force error", async () => {
      const gitRemoveCalls: string[][] = [];
      let wtRemoved = false;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const base = "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n";
          const raceWt = "\nworktree /repo/.worktrees/race-wt\nHEAD bbbb\nbranch refs/heads/feat/race\n";
          return { stdout: wtRemoved ? base : base + raceWt, stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          gitRemoveCalls.push(args);
          if (!args.includes("--force")) {
            return {
              stdout: "",
              stderr: "fatal: '/repo/.worktrees/race-wt' contains modified or untracked files, use --force to delete it",
              code: 128,
            };
          }
          wtRemoved = true;
          return { stdout: "", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      let forceFrame = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // race-wt
        comp.handleInput?.("d");
        assert.match(render(), /Remove worktree\?/);
        comp.handleInput?.("y");
        await flushOverlayAsync();
        forceFrame = render();
        comp.handleInput?.("j"); // move from Cancel to Force remove
        comp.handleInput?.("\r");
        await flushOverlayAsync();
      });

      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.match(forceFrame, /race-wt/);
      assert.match(forceFrame, /use --force/);
      assert.deepEqual(gitRemoveCalls, [
        ["worktree", "remove", "/repo/.worktrees/race-wt"],
        ["worktree", "remove", "--force", "/repo/.worktrees/race-wt"],
      ]);
      assert.equal(wtRemoved, true);
    });

    it("cancels detail view dirty-worktree force-remove choice on Esc without removing", async () => {
      const gitRemoveCalls: string[][] = [];
      let dirtyRemoved = false;
      const runner = makeDirtyRunner("dirty-detail", " M file.ts\n", () => { dirtyRemoved = true; }, gitRemoveCalls);

      let choiceFrame = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // dirty-detail
        comp.handleInput?.("\r"); // open detail in-place
        await flushOverlayAsync();
        comp.handleInput?.("d");
        choiceFrame = render();
        comp.handleInput?.("\x1b"); // cancel force choice
        await flushOverlayAsync();
      });

      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.match(choiceFrame, /dirty-detail/);
      assert.match(choiceFrame, /1 uncommitted change/);
      assert.match(choiceFrame, /Cancel/);
      assert.match(choiceFrame, /Force remove/);
      assert.equal(gitRemoveCalls.length, 0);
      assert.equal(dirtyRemoved, false);
    });

    it("force-removes dirty worktree from detail view with inline list confirmation on pop", async () => {
      const gitRemoveCalls: string[][] = [];
      let dirtyRemoved = false;
      const runner = makeDirtyRunner("dirty-detail", " M file.ts\n", () => { dirtyRemoved = true; }, gitRemoveCalls);

      let listFrameAfterPop = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // dirty-detail
        comp.handleInput?.("\r"); // open detail in-place
        await flushOverlayAsync();
        comp.handleInput?.("d");
        comp.handleInput?.("f"); // Force remove
        await flushOverlayAsync();
        listFrameAfterPop = render();
      });

      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.deepEqual(gitRemoveCalls, [["worktree", "remove", "--force", "/repo/.worktrees/dirty-detail"]]);
      assert.equal(dirtyRemoved, true);
      assert.match(listFrameAfterPop, /Removed worktree/, "removal confirmation persists as inline list banner after detail pops");
      assert.ok(res.notifications.some((n) => n.level === "info" && n.msg.includes("Removed worktree")));
    });

    it("cancelling in-overlay force prompt after clean-to-dirty race does not report worktree as removed (#1750)", async () => {
      const gitRemoveCalls: string[][] = [];
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout:
              "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n\n" +
              "worktree /repo/.worktrees/race-cancel\nHEAD bbbb\nbranch refs/heads/feat/race\n",
            stderr: "",
            code: 0,
          };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          gitRemoveCalls.push(args);
          return {
            stdout: "",
            stderr: "fatal: '/repo/.worktrees/race-cancel' contains modified or untracked files, use --force to delete it",
            code: 128,
          };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await driveWorktreeOverlay({ runner }, async (comp) => {
        comp.handleInput?.("j"); // race-cancel
        comp.handleInput?.("d");
        comp.handleInput?.("y"); // confirm normal remove
        await flushOverlayAsync();
        comp.handleInput?.("c"); // Cancel on in-overlay Force remove choice
        await flushOverlayAsync();
      });

      assert.equal(res.customCalls, 1);
      assert.equal(res.confirmCalls, 0);
      assert.equal(res.selectCalls, 0);
      assert.deepEqual(gitRemoveCalls, [["worktree", "remove", "/repo/.worktrees/race-cancel"]]);
      assert.equal(
        res.notifications.some((n) => /removed/i.test(n.msg)),
        false,
        `cancelling force prompt must never claim removal, got: ${JSON.stringify(res.notifications)}`,
      );
    });

    it("prevents overlapping list removal with a concurrent detail removal on the same worktree", async () => {
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((r) => { releaseRemove = r; });
      const gitRemoveCalls: string[][] = [];
      let removed = false;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const base = "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n";
          const wt = "\nworktree /repo/.worktrees/slow-wt\nHEAD bbbb\nbranch refs/heads/feat/slow\n";
          return { stdout: removed ? base : base + wt, stderr: "", code: 0 };
        }
        if (args[0] === "log") return { stdout: "init", stderr: "", code: 0 };
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          gitRemoveCalls.push(args);
          await removeGate;
          removed = true;
          return { stdout: "", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j"); // slow-wt
        comp.handleInput?.("d"); // open confirm
        comp.handleInput?.("y"); // start background list removal (blocked on removeGate)
        await flushOverlayAsync();
        comp.handleInput?.("\r"); // push detail view while list removal is still running
        await flushOverlayAsync();
        comp.handleInput?.("d"); // attempt second removal from detail view
        assert.doesNotMatch(render(), /Remove worktree\?/, "detail 'd' must not open a second confirm while list removal is in flight");
        releaseRemove();
        await flushOverlayAsync();
      });

      assert.equal(gitRemoveCalls.length, 1, "only one git worktree remove must execute");
      assert.ok(res.notifications.some((n) => n.msg.includes("already in progress")));
    });

    it("renders an error with retry guidance when initial detail load rejects", async () => {
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout: "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n\nworktree /repo/.worktrees/err-wt\nHEAD bbbb\nbranch refs/heads/feat/err\n",
            stderr: "",
            code: 0,
          };
        }
        if (args[0] === "log") throw new Error("git log boom");
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      };

      let detailFrame = "";
      await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j");
        comp.handleInput?.("\r");
        await flushOverlayAsync();
        detailFrame = render();
      });

      assert.doesNotMatch(detailFrame, /Loading worktree details/);
      assert.match(detailFrame, /Failed to load worktree details: git log boom/);
      assert.match(detailFrame, /Press r to retry/);
    });

    it("ignores stale initial detail results when a newer detail refresh finishes first", async () => {
      let releaseInitialLog!: (val: { stdout: string; stderr: string; code: number }) => void;
      const initialLogPromise = new Promise<{ stdout: string; stderr: string; code: number }>((r) => {
        releaseInitialLog = r;
      });
      let logCallCount = 0;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout: "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n\nworktree /repo/.worktrees/race-det\nHEAD bbbb\nbranch refs/heads/feat/det\n",
            stderr: "",
            code: 0,
          };
        }
        if (args[0] === "log") {
          logCallCount++;
          if (logCallCount === 1) return initialLogPromise;
          return { stdout: "fresh refreshed commit", stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      };

      let finalFrame = "";
      await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("j");
        comp.handleInput?.("\r"); // starts slow initial log load (call #1)
        await flushOverlayAsync(2);
        comp.handleInput?.("r"); // triggers fast refresh log load (call #2)
        await flushOverlayAsync();
        assert.match(render(), /fresh refreshed commit/);
        releaseInitialLog({ stdout: "stale initial commit", stderr: "", code: 0 });
        await flushOverlayAsync();
        finalFrame = render();
      });

      assert.match(finalFrame, /fresh refreshed commit/);
      assert.doesNotMatch(finalFrame, /stale initial commit/);
    });

    it("shows empty-state message in list overlay when repository disappears on refresh", async () => {
      let vanished = false;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return vanished
            ? { stdout: "", stderr: "fatal: not a git repository", code: 128 }
            : { stdout: "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      let frameAfterVanish = "";
      await driveWorktreeOverlay({ runner }, async (comp, render) => {
        vanished = true;
        comp.handleInput?.("r");
        await flushOverlayAsync();
        frameAfterVanish = render();
      });

      assert.match(frameAfterVanish, /Not in a git repository \(no worktrees found\)\./);
    });

    it("surfaces an inline error notice when a list refresh operation rejects", async () => {
      let listCalls = 0;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          listCalls++;
          if (listCalls > 1) throw new Error("git binary missing");
          return { stdout: "worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      let frameAfterFail = "";
      const res = await driveWorktreeOverlay({ runner }, async (comp, render) => {
        comp.handleInput?.("r");
        await flushOverlayAsync();
        frameAfterFail = render();
      });

      assert.match(frameAfterFail, /Worktree refresh failed: git binary missing/);
      assert.ok(res.notifications.some((n) => n.level === "error" && n.msg.includes("git binary missing")));
    });
  });
});
