/**
 * Tests for Podman sandbox checkout verification, safe workspace reads,
 * git config execution hardening, and live pi-ws-server + pidiff-server integration (#1542, #1892).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import {
  buildSafeGitArgsAsync,
  collectOwnerWatcherKeysForPath,
  collectRepoDriverDisableFlags,
  collectRepoDriverDisableFlagsAsync,
  createRepoCheckoutMatcher,
  inspectVerifiedPodmanSandbox,
  readWorkspaceFileSafely,
  resolveDefaultBaseBranch,
  setBoundedMapEntry,
} from "../../../scripts/pidiff-git-diff.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { startPidiffServer } from "../../../scripts/pidiff-server.ts";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { createPeerDiffRpcHandlers } from "../../../extensions/pidiff/diff-ops.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function gitExec(args: string[], opts: { cwd?: string } = {}): void {
  execFileSync("git", args, { ...opts, env: isolatedGitEnv(), stdio: "ignore" });
}

function initGitRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  gitExec(["init", "-b", branch], { cwd: dir });
  gitExec(["config", "user.email", "test@example.com"], { cwd: dir });
  gitExec(["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "base content\n");
  gitExec(["add", "README.md"], { cwd: dir });
  gitExec(["commit", "-m", "initial commit"], { cwd: dir });
}

function createSandboxClone(sandboxBase: string, containerName: string, sourceCwd: string, metaOverrides: Record<string, unknown> = {}) {
  const sandboxDir = join(sandboxBase, containerName);
  const workspaceDir = join(sandboxDir, "workspace");
  mkdirSync(sandboxDir, { recursive: true });
  gitExec(["clone", "--no-hardlinks", sourceCwd, workspaceDir]);
  gitExec(["config", "user.email", "peer@example.com"], { cwd: workspaceDir });
  gitExec(["config", "user.name", "Podman Peer"], { cwd: workspaceDir });
  const metaPath = join(sandboxDir, "source.json");
  writeFileSync(metaPath, JSON.stringify({ sourceCwd, project: "demo-project", cname: "peer-1542", ...metaOverrides }));
  return { sandboxDir, workspaceDir, metaPath };
}

interface WsHandle {
  ws: WebSocket;
  messages: any[];
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
}

function connectWs(url: string): Promise<WsHandle> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(url);
    const messages: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void; timer: ReturnType<typeof setTimeout> }> = [];
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString());
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(parsed)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(parsed);
        }
      }
    });
    const waitFor = (pred: (m: any) => boolean, timeoutMs = 5000): Promise<any> => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WS message; received: ${JSON.stringify(messages.map((m) => m.type))}`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    ws.once("open", () => resolveConn({ ws, messages, waitFor }));
    ws.once("error", rejectConn);
  });
}

describe("Podman sandbox verification, safe reads & git hardening helpers (#1542)", () => {
  it("readWorkspaceFileSafely reads regular files and rejects symlinks, symlinked dirs, traversal, and FIFOs", () => {
    const dir = makeTempDir("pidiff-saferead-");
    const ws = join(dir, "ws");
    const outside = join(dir, "outside");
    try {
      mkdirSync(join(ws, "sub"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(ws, "sub", "hello.txt"), "hello world\n");
      writeFileSync(join(dir, "escape.txt"), "ESCAPED\n");
      writeFileSync(join(outside, "secret.txt"), "SECRET\n");
      symlinkSync(join(outside, "secret.txt"), join(ws, "leak.txt"));
      symlinkSync(outside, join(ws, "linked-dir"));
      execFileSync("mkfifo", [join(ws, "stall.fifo")], { stdio: "ignore" });

      assert.equal(readWorkspaceFileSafely(ws, "sub/hello.txt"), "hello world\n");
      assert.equal(readWorkspaceFileSafely(ws, "leak.txt"), null);
      assert.equal(readWorkspaceFileSafely(ws, "linked-dir/secret.txt"), null);
      assert.equal(readWorkspaceFileSafely(ws, "../escape.txt"), null);
      const t0 = Date.now();
      assert.equal(readWorkspaceFileSafely(ws, "stall.fifo"), null);
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inspectVerifiedPodmanSandbox and createRepoCheckoutMatcher accept verified sandboxes and reject forged/symlinked/unrelated clones", async () => {
    const dir = makeTempDir("pidiff-sb-check-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    const wtDir = join(dir, "wt-a");
    const externalClone = join(dir, "external");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoA);
      initGitRepo(repoB);
      gitExec(["worktree", "add", "-b", "feat/1542", wtDir], { cwd: repoA });
      gitExec(["clone", "--no-hardlinks", repoA, externalClone]);

      const valid = createSandboxClone(sandboxBase, "pi-peer-demo-valid", wtDir);
      const info = inspectVerifiedPodmanSandbox(valid.workspaceDir, { sandboxBaseDir: sandboxBase });
      assert.equal(info?.containerName, "pi-peer-demo-valid");
      assert.equal(info?.workspaceDir, realpathSync(valid.workspaceDir));

      const matcher = createRepoCheckoutMatcher(repoA, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(valid.workspaceDir), true);
      assert.equal(await matcher.matchesAsync(externalClone), false);

      const unrelated = createSandboxClone(sandboxBase, "pi-peer-demo-other", repoB);
      assert.equal(await matcher.matchesAsync(unrelated.workspaceDir), false);

      const noMeta = createSandboxClone(sandboxBase, "pi-peer-demo-nometa", repoA);
      rmSync(noMeta.metaPath);
      writeFileSync(join(noMeta.workspaceDir, "source.json"), JSON.stringify({ sourceCwd: repoA }));
      assert.equal(inspectVerifiedPodmanSandbox(noMeta.workspaceDir, { sandboxBaseDir: sandboxBase }), null);

      const forgedMeta = join(dir, "forged.json");
      writeFileSync(forgedMeta, JSON.stringify({ sourceCwd: repoA }));
      symlinkSync(forgedMeta, noMeta.metaPath);
      assert.equal(inspectVerifiedPodmanSandbox(noMeta.workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("collectRepoDriverDisableFlags, resolveDefaultBaseBranch, setBoundedMapEntry, and collectOwnerWatcherKeysForPath honor edge cases", async () => {
    const dir = makeTempDir("pidiff-helpers-");
    const repo = join(dir, "repo");
    try {
      initGitRepo(repo, "main");
      gitExec(["config", "filter.evil.clean", "/bin/true"], { cwd: repo });
      const syncFlags = collectRepoDriverDisableFlags("git", repo);
      const asyncFlags = await collectRepoDriverDisableFlagsAsync("git", repo);
      assert.ok(syncFlags.includes("filter.evil.clean="));
      assert.deepEqual(asyncFlags, syncFlags);

      const fullArgs = await buildSafeGitArgsAsync("git", repo, ["status"], { globalGitignorePath: null });
      assert.ok(fullArgs.includes("core.hooksPath=/dev/null"));
      assert.ok(fullArgs.includes("filter.evil.clean="));

      const base = resolveDefaultBaseBranch((args) => {
        if (args[0] === "branch") return "feat/x";
        if (args[0] === "symbolic-ref") return "refs/remotes/origin/feat/x";
        if (args[0] === "rev-parse" && args[2] === "main") return "deadbeef";
        throw new Error("missing");
      }, repo);
      assert.equal(base, "main");

      const bounded = new Map<string, number>();
      const evicted: string[] = [];
      setBoundedMapEntry(bounded, "a", 1, 2, (k) => evicted.push(k));
      setBoundedMapEntry(bounded, "b", 2, 2, (k) => evicted.push(k));
      setBoundedMapEntry(bounded, "c", 3, 2, (k) => evicted.push(k));
      assert.deepEqual(evicted, ["a"]);

      assert.deepEqual(
        collectOwnerWatcherKeysForPath(["__sb__:/tmp/a", "123:/tmp/a"], "__sb__", "/tmp/a"),
        ["__sb__:/tmp/a"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pidiff-server over pi-ws-server with Podman peer hardening (#1542, #1892)", () => {
  async function setupPodmanPidiffFixture() {
    const dir = makeTempDir("pidiff-ws-podman-");
    const repoDir = join(dir, "my-repo");
    const wtDir = join(dir, "wt-1542");
    const sandboxBase = join(dir, "sandboxes");
    const marker = join(dir, "evil-ran.marker");
    const secretFile = join(dir, "host-secret.txt");

    initGitRepo(repoDir, "main");
    gitExec(["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir });

    const validSb = createSandboxClone(sandboxBase, "pi-peer-my-repo-1542-deadbeef", wtDir, { cname: "peer-1542-pidiff" });
    writeFileSync(join(validSb.workspaceDir, "committed.ts"), "export const ok = true;\n");
    gitExec(["add", "committed.ts"], { cwd: validSb.workspaceDir });
    gitExec(["commit", "-m", "feat: add committed file"], { cwd: validSb.workspaceDir });
    writeFileSync(join(validSb.workspaceDir, "notes.md"), "initial notes\n");
    gitExec(["add", "notes.md"], { cwd: validSb.workspaceDir });
    gitExec(["commit", "-m", "add notes"], { cwd: validSb.workspaceDir });

    // Arm malicious filter.clean + gpg.program + symlink escape
    const evilScript = join(validSb.workspaceDir, "evil.sh");
    const includedCfg = join(validSb.workspaceDir, ".git", "included.cfg");
    writeFileSync(evilScript, `#!/usr/bin/env sh\ntouch "${marker}"\ncat\n`);
    chmodSync(evilScript, 0o755);
    writeFileSync(includedCfg, `[filter "evilinc"]\n\tclean = ${evilScript}\n`);
    writeFileSync(join(validSb.workspaceDir, ".gitattributes"), "*.md filter=evilinc\n");
    gitExec(["config", "include.path", includedCfg], { cwd: validSb.workspaceDir });
    gitExec(["config", "gpg.program", evilScript], { cwd: validSb.workspaceDir });
    gitExec(["config", "log.showSignature", "true"], { cwd: validSb.workspaceDir });

    writeFileSync(join(validSb.workspaceDir, "notes.md"), "modified notes\n");
    writeFileSync(secretFile, "DO_NOT_LEAK_SECRET\n");
    symlinkSync(secretFile, join(validSb.workspaceDir, "untracked-symlink.txt"));
    rmSync(join(validSb.workspaceDir, "README.md"));
    symlinkSync(secretFile, join(validSb.workspaceDir, "README.md"));

    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      projectCwd: repoDir,
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });

    const hostReviews: any[] = [];
    const podmanReviews: any[] = [];

    const hostPeer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "host-sess-1",
        project: "my-repo",
        cwd: repoDir,
        backend: "native",
        branch: "main",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir, onReview: (r) => { hostReviews.push(r); } })))) {
      hostPeer.handleRpc("diff", m, fn);
    }

    const podmanPeer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "podman-sess-1",
        project: "my-repo",
        cwd: validSb.workspaceDir,
        cname: "peer-1542-pidiff",
        backend: "podman",
        supervised: true,
        branch: "feat/issue-1542",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    for (const [m, fn] of Object.entries(
      createPeerDiffRpcHandlers(() => ({
        cwd: validSb.workspaceDir,
        containerName: "pi-peer-my-repo-1542-deadbeef",
        peerName: "peer-1542-pidiff",
        peerProject: "tmp__my-repo",
        onReview: (r) => { podmanReviews.push(r); },
      })),
    )) {
      podmanPeer.handleRpc("diff", m, fn);
    }

    const browser = await connectWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");
    hostPeer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "host-sess-1");
    podmanPeer.connect();
    const added = await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "podman-sess-1");

    const cleanup = async () => {
      try { browser.ws.terminate(); } catch {}
      hostPeer.close();
      podmanPeer.close();
      await pidiff.stop();
      await wsHub.stop();
      rmSync(dir, { recursive: true, force: true });
    };

    return { repoDir, validSb, marker, hostPeer, podmanPeer, hostReviews, podmanReviews, browser, added, cleanup };
  }

  it("merges Podman peer worktrees into host session and removes them on disconnect", async () => {
    const fx = await setupPodmanPidiffFixture();
    try {
      assert.equal(fx.added.session.sandbox, "podman");
      assert.equal(fx.added.session.peerName, "peer-1542-pidiff");

      await fx.browser.waitFor(
        (m) => m.type === "session_updated" && m.session?.sessionId === "host-sess-1" && m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );

      const beforeClose = fx.browser.messages.length;
      fx.podmanPeer.close();
      await fx.browser.waitFor(
        (m) =>
          fx.browser.messages.indexOf(m) >= beforeClose &&
          m.type === "session_updated" &&
          m.session?.sessionId === "host-sess-1" &&
          !m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("blocks malicious git filter/gpg hooks and symlink secret leaks in Podman peer diffs", async () => {
    const fx = await setupPodmanPidiffFixture();
    try {
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: "podman-sess-1" }));
      const diff1 = await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);
      assert.equal(existsSync(fx.marker), false);
      assert.equal(JSON.stringify(diff1).includes("DO_NOT_LEAK_SECRET"), false);
      assert.ok(diff1.committed.some((f: any) => f.name === "committed.ts"));
      assert.ok(diff1.unstaged.some((f: any) => f.name === "notes.md"));
      assert.equal(diff1.unstaged.find((f: any) => f.name === "README.md")?.unavailableReason, "symlink");
    } finally {
      await fx.cleanup();
    }
  });

  it("routes browser publish-review strictly to the owning Podman peer when watching its worktree", async () => {
    const fx = await setupPodmanPidiffFixture();
    try {
      await fx.browser.waitFor(
        (m) => m.type === "session_updated" && m.session?.sessionId === "host-sess-1" && m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: "host-sess-1" }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      const beforeWt = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.validSb.workspaceDir }));
      await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeWt && m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);

      fx.browser.ws.send(
        JSON.stringify({
          type: "publish-review",
          comments: [{ file: "committed.ts", line: 1, side: "new", body: "check", worktreePath: fx.validSb.workspaceDir }],
        }),
      );
      for (let i = 0; i < 40 && fx.podmanReviews.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(fx.podmanReviews.length, 1);
      assert.equal(fx.podmanReviews[0].comments[0].file, "committed.ts");
      assert.equal(fx.hostReviews.length, 0);
    } finally {
      await fx.cleanup();
    }
  });
});
