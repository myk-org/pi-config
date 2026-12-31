/**
 * Tests for worktree helpers, COMS peer matching, cleanup guards,
 * /worktree overlay + subcommands, /status summary, and autocomplete (#1316).
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import * as http from "node:http";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  countLinkedWorktrees,
  invalidateWorktreeCache,
  isInLinkedWorktree,
  listWorktreesAsync,
  parseWorktreePorcelain,
  type GitAsyncRunner,
} from "../../../extensions/orchestrator/git-helpers.js";
import {
  executeGuardedWorktreeRemove,
  openWorktreeOverlay,
} from "../../../extensions/orchestrator/worktree.js";
import {
  attachPeersToWorktrees,
  canRemoveWorktree,
  fetchOpenPrsByBranchAsync,
  inspectLiveComsPeers,
  withoutOtherMachines,
  isGitForceRemoveError,
  type GhPrListRunner,
  type WorktreePeerInfo,
  type WorktreeView,
} from "../../../extensions/orchestrator/worktree-helpers.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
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

    it("allows only a clean, free, linked worktree", () => {
      const peer: WorktreePeerInfo = { name: "peer-x", project: "p", cwd: "/repo/.worktrees/clean", busy: false, pid: 1, purpose: "" };
      assert.equal(canRemoveWorktree(baseView()).allowed, true);
      const refused: Array<Partial<WorktreeView>> = [
        { isMain: true },
        { isCurrent: true },
        { peers: [peer] },
        { peersUnverifiedReason: "unreadable COMS registry" },
        { locked: true, lockedReason: "CI" },
        { dirty: { modified: 2, added: 0, deleted: 0, untracked: 1, total: 3 } },
        { dirty: undefined },
      ];
      for (const change of refused) {
        assert.equal(canRemoveWorktree({ ...baseView(), ...change }).allowed, false, JSON.stringify(change));
      }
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

  describe("/worktree command subcommands", () => {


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
  });
});
