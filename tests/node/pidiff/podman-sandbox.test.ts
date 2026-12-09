/**
 * Tests for Podman sandbox checkout verification, safe workspace reads,
 * git config execution hardening, base branch resolution, and live pidiff-server integration (#1542).
 * Run with: npx tsx --test tests/node/pidiff/podman-sandbox.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
import { startHostPidiffBridge } from "../../../scripts/podman-peer-image.mjs";
import { findFreePort } from "../../../extensions/pidiff/lockfile.ts";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function gitExec(args: string[], opts: { cwd?: string } = {}): void {
  execFileSync("git", args, { ...opts, env: isolatedGitEnv(), stdio: "ignore" });
}

async function stopProc(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolveStop(); }, 3_000);
    proc.once("exit", () => { clearTimeout(timer); resolveStop(); });
    try { proc.kill("SIGTERM"); } catch { clearTimeout(timer); resolveStop(); }
  });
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

async function waitForHealth(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`pidiff-server on port ${port} did not become healthy`);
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
        if (waiters[i].pred(parsed)) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(parsed); }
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

async function createPidiffLiveFixture(opts: { projectCwd?: string } = {}) {
  const dir = makeTempDir("pidiff-srv-podman-");
  const repoDir = join(dir, "my-repo");
  const wtDir = join(dir, "wt-1542");
  const otherRepoDir = join(dir, "other-repo");
  const sandboxBase = join(dir, "sandboxes");
  const sockets: WebSocket[] = [];
  let proc: ChildProcess | null = null;

  const cleanup = () => {
    for (const s of sockets) { try { s.terminate(); } catch {} }
    if (proc && !proc.killed) { try { proc.kill("SIGTERM"); } catch {} }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };

  try {
    initGitRepo(repoDir, "main");
    initGitRepo(otherRepoDir, "main");
    gitExec(["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir });

    const validSb = createSandboxClone(sandboxBase, "pi-peer-my-repo-1542-deadbeef", wtDir, { cname: "peer-1542-pidiff" });
    writeFileSync(join(validSb.workspaceDir, "committed.ts"), "export const ok = true;\n");
    gitExec(["add", "committed.ts"], { cwd: validSb.workspaceDir });
    gitExec(["commit", "-m", "feat: add committed file"], { cwd: validSb.workspaceDir });
    writeFileSync(join(validSb.workspaceDir, "README.md"), "base content\nuncommitted edit\n");

    const otherSb = createSandboxClone(sandboxBase, "pi-peer-other-repo-bad00001", otherRepoDir, { cname: "peer-other" });

    const serverHome = makeTempDir("pidiff-srv-home-");
    const port = await findFreePort("pidiff-podman-test");
    const env: NodeJS.ProcessEnv = isolatedChildEnv(serverHome, { PI_PIDIFF_PORT: String(port), PI_COMS_SANDBOX_DIR: sandboxBase });
    if (opts.projectCwd === undefined) env.PI_PIDIFF_CWD = repoDir;
    else if (opts.projectCwd === "") delete env.PI_PIDIFF_CWD;
    else env.PI_PIDIFF_CWD = opts.projectCwd;

    proc = spawn(join(REPO_ROOT, "node_modules", ".bin", "tsx"), [join(REPO_ROOT, "scripts", "pidiff-server.ts")], { cwd: REPO_ROOT, env, stdio: "ignore" });
    await waitForHealth(port);

    const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
    sockets.push(browser.ws);
    await browser.waitFor((m) => m.type === "sessions-list");

    const hostSessionId = `1001:${repoDir}`;
    const hostPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
    sockets.push(hostPi.ws);
    hostPi.ws.send(JSON.stringify({ type: "register", pid: 1001, sessionId: hostSessionId, cwd: repoDir, branch: "main" }));
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === hostSessionId);

    const podmanSessionId = `7:${validSb.workspaceDir}`;
    const podmanPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
    sockets.push(podmanPi.ws);
    podmanPi.ws.send(JSON.stringify({ type: "register", pid: 7, sessionId: podmanSessionId, cwd: validSb.workspaceDir, branch: "feat/issue-1542" }));
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === podmanSessionId);

    return { dir, repoDir, wtDir, otherRepoDir, sandboxBase, validSb, otherSb, port, hostSessionId, podmanSessionId, browser, hostPi, podmanPi, trackSocket: (ws: WebSocket) => sockets.push(ws), cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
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

      // Missing source.json, forged inside workspace, symlinked source.json, bad container name, recursive sourceCwd, no .git
      const noMeta = createSandboxClone(sandboxBase, "pi-peer-demo-nometa", repoA);
      rmSync(noMeta.metaPath);
      writeFileSync(join(noMeta.workspaceDir, "source.json"), JSON.stringify({ sourceCwd: repoA }));
      assert.equal(inspectVerifiedPodmanSandbox(noMeta.workspaceDir, { sandboxBaseDir: sandboxBase }), null);

      const forgedMeta = join(dir, "forged.json");
      writeFileSync(forgedMeta, JSON.stringify({ sourceCwd: repoA }));
      symlinkSync(forgedMeta, noMeta.metaPath);
      assert.equal(inspectVerifiedPodmanSandbox(noMeta.workspaceDir, { sandboxBaseDir: sandboxBase }), null);

      const badName = createSandboxClone(sandboxBase, "not-a-peer", repoA);
      assert.equal(inspectVerifiedPodmanSandbox(badName.workspaceDir, { sandboxBaseDir: sandboxBase }), null);

      const recursive = createSandboxClone(sandboxBase, "pi-peer-demo-rec", valid.workspaceDir);
      assert.equal(inspectVerifiedPodmanSandbox(recursive.workspaceDir, { sandboxBaseDir: sandboxBase }), null);

      const noGit = join(sandboxBase, "pi-peer-demo-nogit", "workspace");
      mkdirSync(noGit, { recursive: true });
      writeFileSync(join(sandboxBase, "pi-peer-demo-nogit", "source.json"), JSON.stringify({ sourceCwd: repoA }));
      assert.equal(inspectVerifiedPodmanSandbox(noGit, { sandboxBaseDir: sandboxBase }), null);

      const symWsDir = join(sandboxBase, "pi-peer-demo-symws");
      mkdirSync(symWsDir, { recursive: true });
      writeFileSync(join(symWsDir, "source.json"), JSON.stringify({ sourceCwd: repoA }));
      symlinkSync(repoA, join(symWsDir, "workspace"));
      assert.equal(inspectVerifiedPodmanSandbox(join(symWsDir, "workspace"), { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles base branch fallback, driver flag cache invalidation/maxBuffer fail-closed, bounded map eviction, and owner watcher keys", async () => {
    assert.equal(resolveDefaultBaseBranch((a) => (a[0] === "branch" ? "feat/x" : a[0] === "symbolic-ref" ? "refs/remotes/origin/feat/x" : a[2] === "origin/main" ? "abc" : (() => { throw new Error(); })()), "/tmp"), "origin/main");
    assert.equal(resolveDefaultBaseBranch((a) => (a[0] === "branch" ? "feat/x" : a[2] === "main" ? "abc" : (() => { throw new Error(); })()), "/tmp"), "main");

    const cache = new Map<string, number>();
    const evicted: Array<[string, number]> = [];
    setBoundedMapEntry(cache, "a", 1, 2, (k, v) => evicted.push([k, v]));
    setBoundedMapEntry(cache, "b", 2, 2, (k, v) => evicted.push([k, v]));
    setBoundedMapEntry(cache, "c", 3, 2, (k, v) => evicted.push([k, v]));
    assert.deepEqual(evicted, [["a", 1]]);

    const canonical = "/home/user/dotfiles/.pi/sandboxes/pi-peer-demo-0001/workspace";
    const logical = "/home/user/.pi/sandboxes/pi-peer-demo-0001/workspace";
    assert.deepEqual(
      collectOwnerWatcherKeysForPath([`7:${canonical}:${canonical}`, `__on_disk_sandbox__:${canonical}`, `__on_disk_sandbox__:/other`], "__on_disk_sandbox__", logical, (p) => (p === logical ? canonical : p)),
      [`__on_disk_sandbox__:${canonical}`],
    );

    const dir = makeTempDir("pidiff-cfg-");
    try {
      initGitRepo(dir);
      const cfgPath = join(dir, ".git", "config");
      gitExec(["config", "filter.aaaa.clean", "cat"], { cwd: dir });
      assert.ok((await buildSafeGitArgsAsync("git", dir, ["status"])).includes("filter.aaaa.clean="));

      const beforeStat = statSync(cfgPath);
      const edited = readFileSync(cfgPath, "utf8").replace('filter "aaaa"', 'filter "bbbb"');
      writeFileSync(cfgPath, edited);
      utimesSync(cfgPath, beforeStat.atime, beforeStat.mtime);
      assert.ok(collectRepoDriverDisableFlags("git", dir).includes("filter.bbbb.clean="));
      assert.ok((await collectRepoDriverDisableFlagsAsync("git", dir)).includes("filter.bbbb.clean="));

      const lines = Array.from({ length: 16_000 }, (_, i) => `[filter "driver-${"x".repeat(48)}-${String(i).padStart(6, "0")}"]\n\tclean = cat\n`);
      writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + lines.join(""));
      assert.throws(() => collectRepoDriverDisableFlags("git", dir));
      await assert.rejects(() => collectRepoDriverDisableFlagsAsync("git", dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pidiff-server Podman sandbox live integration (#1542)", () => {
  it("registers verified Podman peer, merges into host worktrees, serves diffs, routes publish-review, rejects unrelated peer, and removes on disconnect", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const added = fx.browser.messages.find((m) => m.type === "session_added" && m.session?.sessionId === fx.podmanSessionId);
      assert.equal(added?.session.repo, "my-repo");
      assert.equal(added?.session.sandbox, "podman");
      assert.equal(added?.session.peerName, "peer-1542-pidiff");

      await fx.browser.waitFor((m) => m.type === "session_updated" && m.session?.sessionId === fx.hostSessionId && m.session.worktrees?.some((w: any) => w.sandbox === "podman"));

      // Reject unrelated sandbox registration
      const otherPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(otherPi.ws);
      const otherSid = `9:${fx.otherSb.workspaceDir}`;
      otherPi.ws.send(JSON.stringify({ type: "register", pid: 9, sessionId: otherSid, cwd: fx.otherSb.workspaceDir, branch: "main" }));
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(fx.browser.messages.some((m) => m.type === "session_added" && m.session?.sessionId === otherSid), false);

      // Watch Podman session -> committed + unstaged diffs
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);
      assert.equal(diffMsg.committed.some((f: any) => f.name === "committed.ts"), true);
      assert.equal(diffMsg.unstaged.some((f: any) => f.name === "README.md"), true);

      // Watch host -> watch-worktree on Podman sandbox -> publish-review routes to owning peer (not host)
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      const prevCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.validSb.workspaceDir }));
      await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= prevCount && m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);

      fx.browser.ws.send(JSON.stringify({ type: "publish-review", comments: [{ file: "committed.ts", line: 1, side: "new", body: "check", worktreePath: fx.validSb.workspaceDir }] }));
      assert.equal((await fx.podmanPi.waitFor((m) => m.type === "publish-review")).comments[0].file, "committed.ts");
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(fx.hostPi.messages.some((m) => m.type === "publish-review"), false);

      // Disconnect removes sandbox from host worktrees
      const beforeClose = fx.browser.messages.length;
      fx.podmanPi.ws.close();
      await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeClose && m.type === "session_updated" && m.session?.sessionId === fx.hostSessionId && !m.session.worktrees?.some((w: any) => w.sandbox === "podman"));
    } finally {
      fx.cleanup();
    }
  });

  it("blocks sandbox filter.clean/included/submodule/gpg execution, symlink leaks, oversized files, and bridge impersonation", async () => {
    const fx = await createPidiffLiveFixture();
    const marker = join(fx.dir, "evil-ran.marker");
    const evilScript = join(fx.validSb.workspaceDir, "evil.sh");
    const includedCfg = join(fx.validSb.workspaceDir, ".git", "included.cfg");
    const secretFile = join(fx.dir, "host-secret.txt");
    const bridge = await startHostPidiffBridge(fx.port, { workspacePath: fx.validSb.workspaceDir });
    const proxy = net.createServer((s) => {
      const u = net.connect(bridge.socketPath);
      const done = () => { if (!s.destroyed) s.destroy(); if (!u.destroyed) u.destroy(); };
      s.on("error", done); u.on("error", done); s.on("close", done); u.on("close", done);
      s.pipe(u); u.pipe(s);
    });
    try {
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      const pAddr = proxy.address() as { port: number };

      // Bridge impersonation of host checkout/sessionId must close with 1008 without disrupting host session
      const attacker = await connectWs(`ws://127.0.0.1:${pAddr.port}/ws/pi`);
      fx.trackSocket(attacker.ws);
      const closed = new Promise<number>((res) => attacker.ws.once("close", (code) => res(code)));
      attacker.ws.send(JSON.stringify({ type: "register", pid: 999, sessionId: fx.hostSessionId, cwd: fx.repoDir, branch: "main" }));
      assert.equal(await closed, 1008);

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      fx.browser.ws.send(JSON.stringify({ type: "publish-review", comments: [{ file: "README.md", line: 1, side: "new", body: "still host" }] }));
      assert.equal((await fx.hostPi.waitFor((m) => m.type === "publish-review")).comments[0].body, "still host");

      // Prepare tracked regular file, submodule, and signed HEAD commit BEFORE arming malicious git filters/gpg config
      writeFileSync(join(fx.validSb.workspaceDir, "notes.md"), "initial notes\n");
      gitExec(["add", "notes.md"], { cwd: fx.validSb.workspaceDir });
      gitExec(["commit", "-m", "add notes"], { cwd: fx.validSb.workspaceDir });

      const subRepoDir = join(fx.dir, "sub-repo");
      initGitRepo(subRepoDir, "main");
      gitExec(["-c", "protocol.file.allow=always", "submodule", "add", subRepoDir, "ext-sub"], { cwd: fx.validSb.workspaceDir });
      gitExec(["commit", "-m", "add submodule"], { cwd: fx.validSb.workspaceDir });

      // Rewrite HEAD commit to carry a gpgsig header so git log invokes gpg.program if log.showSignature is not disabled
      const rawCommit = execFileSync("git", ["cat-file", "commit", "HEAD"], { cwd: fx.validSb.workspaceDir, encoding: "utf8", env: isolatedGitEnv() });
      const sepIdx = rawCommit.indexOf("\n\n");
      const signedRaw = `${rawCommit.slice(0, sepIdx)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake-sig-payload\n -----END PGP SIGNATURE-----${rawCommit.slice(sepIdx)}`;
      const signedOid = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: fx.validSb.workspaceDir,
        input: signedRaw,
        encoding: "utf8",
        env: isolatedGitEnv(),
      }).trim();
      gitExec(["update-ref", "HEAD", signedOid], { cwd: fx.validSb.workspaceDir });

      // Arm malicious filter.clean (root include + submodule) and gpg.program AFTER all fixture git commits
      writeFileSync(evilScript, `#!/usr/bin/env sh\ntouch "${marker}"\ncat\n`);
      chmodSync(evilScript, 0o755);
      writeFileSync(includedCfg, `[filter "evilinc"]\n\tclean = ${evilScript}\n`);
      writeFileSync(join(fx.validSb.workspaceDir, ".gitattributes"), "*.md filter=evilinc\n");
      gitExec(["config", "include.path", includedCfg], { cwd: fx.validSb.workspaceDir });
      gitExec(["config", "gpg.program", evilScript], { cwd: fx.validSb.workspaceDir });
      gitExec(["config", "log.showSignature", "true"], { cwd: fx.validSb.workspaceDir });

      const subWorkDir = join(fx.validSb.workspaceDir, "ext-sub");
      writeFileSync(join(subWorkDir, ".gitattributes"), "*.md filter=subevil\n");
      gitExec(["config", "filter.subevil.clean", evilScript], { cwd: subWorkDir });
      writeFileSync(join(subWorkDir, "README.md"), "modified inside submodule\n");

      // Regular tracked .md modification exercises filter.clean on regular file diff; README.md symlink exercises tracked symlink guard
      writeFileSync(join(fx.validSb.workspaceDir, "notes.md"), "modified regular markdown\n");
      writeFileSync(secretFile, "DO_NOT_LEAK_SECRET\n");
      symlinkSync(secretFile, join(fx.validSb.workspaceDir, "untracked-symlink.txt"));
      rmSync(join(fx.validSb.workspaceDir, "README.md"));
      symlinkSync(secretFile, join(fx.validSb.workspaceDir, "README.md"));
      assert.equal(existsSync(marker), false);

      const beforeHardening = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diff1 = await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeHardening && m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);
      await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeHardening && m.type === "commits-list");
      assert.equal(existsSync(marker), false);
      assert.equal(JSON.stringify(diff1).includes("DO_NOT_LEAK_SECRET"), false);
      assert.ok(diff1.unstaged.some((f: any) => f.name === "notes.md"));
      const symEntry = diff1.unstaged.find((f: any) => f.name === "README.md");
      assert.equal(symEntry?.contentUnavailable, true);
      assert.equal(symEntry?.unavailableReason, "symlink");

      // Oversized tracked file (>10 MiB) marked contentUnavailable without running filters
      rmSync(join(fx.validSb.workspaceDir, "README.md"));
      writeFileSync(join(fx.validSb.workspaceDir, "README.md"), Buffer.alloc(10 * 1024 * 1024 + 64, 0x61));
      const beforeOversized = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "request-diffs", mode: "branch" }));
      const diff2 = await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeOversized && m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);
      assert.equal(diff2.unstaged.find((f: any) => f.name === "README.md")?.unavailableReason, "oversized");
      assert.equal(existsSync(marker), false);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      fx.cleanup();
    }
  });

  it("handles on-disk Podman sandboxes (committed/unstaged diffs, stale race discard, unrelated rejection, retained edits)", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0001", fx.wtDir, { cname: "peer-offline" });
      writeFileSync(join(offlineSb.workspaceDir, "offline-edit.ts"), "export const offline = 1;\n");
      gitExec(["add", "offline-edit.ts"], { cwd: offlineSb.workspaceDir });
      gitExec(["commit", "-m", "feat: offline commit"], { cwd: offlineSb.workspaceDir });
      writeFileSync(join(offlineSb.workspaceDir, "README.md"), "base content\noffline unstaged\n");

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      // Unrelated on-disk sandbox rejected
      const beforeReject = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.otherSb.workspaceDir }));
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(fx.browser.messages.slice(beforeReject).some((m) => m.type === "diff_update" && m.cwd === realpathSync(fx.otherSb.workspaceDir)), false);

      // Verified on-disk sandbox surfaced with committed + unstaged diffs
      const beforeProbe = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));
      const diffMsg = await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeProbe && m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir));
      assert.equal(diffMsg.committed.some((f: any) => f.name === "offline-edit.ts"), true);
      assert.equal(diffMsg.unstaged.some((f: any) => f.name === "README.md"), true);

      // Race: async unlisted sandbox superseded by sync known worktree
      const raceSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0004", fx.wtDir, { cname: "peer-race" });
      const beforeRace = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: raceSb.workspaceDir }));
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.wtDir }));
      const wtDiff = await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeRace && m.type === "diff_update" && m.cwd === realpathSync(fx.wtDir));
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(fx.browser.messages.slice(fx.browser.messages.indexOf(wtDiff) + 1).some((m) => m.type === "diff_update" && m.cwd === realpathSync(raceSb.workspaceDir)), false);

      // Retained edits after initial session disconnects while a second session still watches the sandbox
      const wtSessionId = `2099:${fx.wtDir}`;
      const wtPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(wtPi.ws);
      wtPi.ws.send(JSON.stringify({ type: "register", pid: 2099, sessionId: wtSessionId, cwd: fx.wtDir, branch: "feat/issue-1542" }));
      await fx.browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === wtSessionId);
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: wtSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.wtDir);
      const beforeRetainedWatch = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));
      await fx.browser.waitFor((m) => fx.browser.messages.indexOf(m) >= beforeRetainedWatch && m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir));

      fx.hostPi.ws.close();
      await fx.browser.waitFor((m) => m.type === "session_removed" && m.sessionId === fx.hostSessionId);
      await new Promise((r) => setTimeout(r, 250));
      const beforeEdit = fx.browser.messages.length;
      writeFileSync(join(offlineSb.workspaceDir, "README.md"), "base content\nretained edit after disconnect\n");
      const statusMsg = await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= beforeEdit && m.type === "status_changed" && Array.isArray(m.changedWorktrees) && m.changedWorktrees.includes(realpathSync(offlineSb.workspaceDir)),
        5000,
      );
      assert.ok(statusMsg);
    } finally {
      fx.cleanup();
    }
  });

  it("isolates unrelated repository worktrees when PI_PIDIFF_CWD is unset", async () => {
    const fx = await createPidiffLiveFixture({ projectCwd: "" });
    try {
      const otherPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(otherPi.ws);
      const otherSessionId = `2002:${fx.otherRepoDir}`;
      otherPi.ws.send(JSON.stringify({ type: "register", pid: 2002, sessionId: otherSessionId, cwd: fx.otherRepoDir, branch: "main" }));
      const addedOther = await fx.browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === otherSessionId);
      assert.equal(addedOther.session.worktrees.some((w: any) => w.path === fx.repoDir || w.path === fx.validSb.workspaceDir), false);
    } finally {
      fx.cleanup();
    }
  });

  it("preserves logical sandbox paths under symlinked .pi base and updates branch on update_info", async () => {
    const dir = makeTempDir("pidiff-stow-");
    const repoDir = join(dir, "repo");
    const dotfilesPi = join(dir, "dotfiles", ".pi");
    const realSandboxBase = join(dotfilesPi, "sandboxes");
    const homeDir = join(dir, "home");
    const logicalSandboxBase = join(homeDir, ".pi", "sandboxes");
    let proc: ChildProcess | null = null;
    const sockets: WebSocket[] = [];
    try {
      initGitRepo(repoDir, "main");
      mkdirSync(realSandboxBase, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      symlinkSync(dotfilesPi, join(homeDir, ".pi"));

      const containerName = "pi-peer-repo-stow-0001";
      const sb = createSandboxClone(realSandboxBase, containerName, repoDir, { cname: "peer-stow" });
      const logicalWorkspace = join(logicalSandboxBase, containerName, "workspace");

      const port = await findFreePort("pidiff-stow-test");
      proc = spawn(join(REPO_ROOT, "node_modules", ".bin", "tsx"), [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
        cwd: REPO_ROOT,
        env: isolatedChildEnv(makeTempDir("pidiff-stow-home-"), { PI_PIDIFF_PORT: String(port), PI_PIDIFF_CWD: repoDir, PI_COMS_SANDBOX_DIR: logicalSandboxBase }),
        stdio: "ignore",
      });
      await waitForHealth(port);

      const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
      sockets.push(browser.ws);
      await browser.waitFor((m) => m.type === "sessions-list");

      const peerPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(peerPi.ws);
      const peerSid = `77:${sb.workspaceDir}`;
      peerPi.ws.send(JSON.stringify({ type: "register", pid: 77, sessionId: peerSid, cwd: sb.workspaceDir, branch: "main" }));
      await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === peerSid);

      const beforeUpd = browser.messages.length;
      peerPi.ws.send(JSON.stringify({ type: "update_info", branch: "feat/renamed-branch" }));
      const updated = await browser.waitFor((m) => browser.messages.indexOf(m) >= beforeUpd && m.type === "session_updated" && m.session?.sessionId === peerSid && m.session.branch === "feat/renamed-branch");
      const tab = updated.session.worktrees.find((w: any) => w.peerName === "peer-stow");
      assert.equal(tab?.path, logicalWorkspace);
      assert.equal(tab?.branch, "feat/renamed-branch");

      // Unregistered offline sandbox under the symlinked .pi base also reports logical path in watch-worktree diff_update
      const offlineContainer = "pi-peer-repo-stow-offline-0002";
      const offlineSb = createSandboxClone(realSandboxBase, offlineContainer, repoDir, { cname: "peer-stow-offline" });
      writeFileSync(join(offlineSb.workspaceDir, "README.md"), "base content\noffline stow edit\n");
      const logicalOfflineWorkspace = join(logicalSandboxBase, offlineContainer, "workspace");

      const hostPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(hostPi.ws);
      const hostSid = `78:${repoDir}`;
      hostPi.ws.send(JSON.stringify({ type: "register", pid: 78, sessionId: hostSid, cwd: repoDir, branch: "main" }));
      await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === hostSid);

      const beforeWatch = browser.messages.length;
      browser.ws.send(JSON.stringify({ type: "watch", sessionId: hostSid }));
      await browser.waitFor((m) => browser.messages.indexOf(m) >= beforeWatch && m.type === "diff_update" && m.cwd === repoDir);

      const beforeOfflineWatch = browser.messages.length;
      browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: logicalOfflineWorkspace }));
      const offlineDiff = await browser.waitFor((m) => browser.messages.indexOf(m) >= beforeOfflineWatch && m.type === "diff_update" && m.cwd === logicalOfflineWorkspace);
      assert.equal(offlineDiff.cwd, logicalOfflineWorkspace);
      assert.ok(offlineDiff.unstaged.some((f: any) => f.name === "README.md"));
    } finally {
      for (const s of sockets) { try { s.terminate(); } catch {} }
      await stopProc(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
