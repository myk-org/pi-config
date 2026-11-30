/**
 * Focused single-behavior tests for Podman sandbox checkout verification, safe workspace reads,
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
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolveStop();
    }, 3_000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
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

function createSandboxClone(
  sandboxBase: string,
  containerName: string,
  sourceCwd: string,
  metaOverrides: Record<string, unknown> = {},
): { sandboxDir: string; workspaceDir: string; metaPath: string } {
  const sandboxDir = join(sandboxBase, containerName);
  const workspaceDir = join(sandboxDir, "workspace");
  mkdirSync(sandboxDir, { recursive: true });
  gitExec(["clone", "--no-hardlinks", sourceCwd, workspaceDir]);
  gitExec(["config", "user.email", "peer@example.com"], { cwd: workspaceDir });
  gitExec(["config", "user.name", "Podman Peer"], { cwd: workspaceDir });
  const metaPath = join(sandboxDir, "source.json");
  writeFileSync(
    metaPath,
    JSON.stringify({
      sourceCwd,
      project: "demo-project",
      cname: "peer-1542",
      ...metaOverrides,
    }),
  );
  return { sandboxDir, workspaceDir, metaPath };
}

async function waitForHealth(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`pidiff-server on port ${port} did not become healthy within ${timeoutMs}ms`);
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

interface PidiffLiveFixture {
  dir: string;
  repoDir: string;
  wtDir: string;
  otherRepoDir: string;
  sandboxBase: string;
  validSb: { sandboxDir: string; workspaceDir: string; metaPath: string };
  otherSb: { sandboxDir: string; workspaceDir: string; metaPath: string };
  port: number;
  hostSessionId: string;
  podmanSessionId: string;
  browser: WsHandle;
  hostPi: WsHandle;
  podmanPi: WsHandle;
  trackSocket: (ws: WebSocket) => void;
  cleanup: () => void;
}

async function createPidiffLiveFixture(opts: { projectCwd?: string } = {}): Promise<PidiffLiveFixture> {
  const dir = makeTempDir("pidiff-srv-podman-");
  const repoDir = join(dir, "my-repo");
  const wtDir = join(dir, "wt-1542");
  const otherRepoDir = join(dir, "other-repo");
  const sandboxBase = join(dir, "sandboxes");
  const sockets: WebSocket[] = [];
  let proc: ChildProcess | null = null;

  const cleanup = () => {
    for (const s of sockets) {
      try { s.terminate(); } catch {}
    }
    if (proc && !proc.killed) {
      try { proc.kill("SIGTERM"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };

  try {
    initGitRepo(repoDir, "main");
    initGitRepo(otherRepoDir, "main");
    execFileSync("git", ["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });

    const validSb = createSandboxClone(sandboxBase, "pi-peer-my-repo-1542-deadbeef", wtDir, {
      cname: "peer-1542-pidiff",
    });
    writeFileSync(join(validSb.workspaceDir, "committed.ts"), "export const ok = true;\n");
    execFileSync("git", ["add", "committed.ts"], { cwd: validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-m", "feat: add committed file"], { cwd: validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
    writeFileSync(join(validSb.workspaceDir, "README.md"), "base content\nuncommitted edit\n");

    const otherSb = createSandboxClone(sandboxBase, "pi-peer-other-repo-bad00001", otherRepoDir, {
      cname: "peer-other",
    });

    const serverHome = makeTempDir("pidiff-srv-home-");
    const port = await findFreePort("pidiff-podman-test");
    const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
    const env: NodeJS.ProcessEnv = isolatedChildEnv(serverHome, {
      PI_PIDIFF_PORT: String(port),
      PI_COMS_SANDBOX_DIR: sandboxBase,
    });
    if (opts.projectCwd === undefined) env.PI_PIDIFF_CWD = repoDir;
    else if (opts.projectCwd === "") delete env.PI_PIDIFF_CWD;
    else env.PI_PIDIFF_CWD = opts.projectCwd;

    proc = spawn(tsxBin, [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
      cwd: REPO_ROOT,
      env,
      stdio: "ignore",
    });
    await waitForHealth(port);

    const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
    sockets.push(browser.ws);
    await browser.waitFor((m) => m.type === "sessions-list");

    const hostSessionId = `1001:${repoDir}`;
    const hostPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
    sockets.push(hostPi.ws);
    hostPi.ws.send(JSON.stringify({
      type: "register",
      pid: 1001,
      sessionId: hostSessionId,
      cwd: repoDir,
      branch: "main",
    }));
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === hostSessionId);

    const podmanSessionId = `7:${validSb.workspaceDir}`;
    const podmanPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
    sockets.push(podmanPi.ws);
    podmanPi.ws.send(JSON.stringify({
      type: "register",
      pid: 7,
      sessionId: podmanSessionId,
      cwd: validSb.workspaceDir,
      branch: "feat/issue-1542",
    }));
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === podmanSessionId);

    return {
      dir,
      repoDir,
      wtDir,
      otherRepoDir,
      sandboxBase,
      validSb,
      otherSb,
      port,
      hostSessionId,
      podmanSessionId,
      browser,
      hostPi,
      podmanPi,
      trackSocket: (ws) => sockets.push(ws),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

describe("pidiff runtime import hygiene (#1542)", () => {
  it("contains zero @earendil-works or typebox imports in scripts/pidiff-server.ts", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts/pidiff-server.ts"), "utf-8");
    assert.doesNotMatch(src, /@earendil-works\//);
    assert.doesNotMatch(src, /["']typebox["']/);
  });

  it("contains zero @earendil-works or typebox imports in scripts/pidiff-git-diff.ts", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts/pidiff-git-diff.ts"), "utf-8");
    assert.doesNotMatch(src, /@earendil-works\//);
    assert.doesNotMatch(src, /["']typebox["']/);
  });
});

describe("readWorkspaceFileSafely (#1542)", () => {
  it("reads a regular file inside the workspace", () => {
    const dir = makeTempDir("pidiff-saferead-ok-");
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "hello.txt"), "hello world\n");
      assert.equal(readWorkspaceFileSafely(dir, "sub/hello.txt"), "hello world\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a direct symlink targeting a file outside the workspace", () => {
    const dir = makeTempDir("pidiff-saferead-sym-");
    const ws = join(dir, "ws");
    const secret = join(dir, "host-secret.txt");
    try {
      mkdirSync(ws, { recursive: true });
      writeFileSync(secret, "TOP_SECRET_VALUE\n");
      symlinkSync(secret, join(ws, "leak.txt"));
      assert.equal(readWorkspaceFileSafely(ws, "leak.txt"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a file reached through a symlinked parent directory", () => {
    const dir = makeTempDir("pidiff-saferead-dirsym-");
    const ws = join(dir, "ws");
    const outside = join(dir, "outside");
    try {
      mkdirSync(ws, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "secret.txt"), "OUTSIDE_SECRET\n");
      symlinkSync(outside, join(ws, "linked-dir"));
      assert.equal(readWorkspaceFileSafely(ws, "linked-dir/secret.txt"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects parent traversal segments", () => {
    const dir = makeTempDir("pidiff-saferead-trav-");
    const ws = join(dir, "ws");
    try {
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(dir, "escape.txt"), "ESCAPED\n");
      assert.equal(readWorkspaceFileSafely(ws, "../escape.txt"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an untracked FIFO with no writer without blocking", () => {
    const dir = makeTempDir("pidiff-saferead-fifo-");
    const ws = join(dir, "ws");
    try {
      mkdirSync(ws, { recursive: true });
      const fifoPath = join(ws, "stall.fifo");
      execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
      const started = Date.now();
      assert.equal(readWorkspaceFileSafely(ws, "stall.fifo"), null);
      assert.ok(Date.now() - started < 1000, "FIFO read must return immediately");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("inspectVerifiedPodmanSandbox (#1542)", () => {
  it("accepts a valid sandbox workspace with host-owned source.json", () => {
    const dir = makeTempDir("pidiff-sb-valid-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir } = createSandboxClone(sandboxBase, "pi-peer-demo-a1b2c3d4", repoDir);
      const info = inspectVerifiedPodmanSandbox(workspaceDir, { sandboxBaseDir: sandboxBase });
      assert.ok(info);
      assert.equal(info.containerName, "pi-peer-demo-a1b2c3d4");
      assert.equal(info.sourceCwd, repoDir);
      assert.equal(info.cname, "peer-1542");
      assert.equal(info.workspaceDir, realpathSync(workspaceDir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a sandbox missing host-owned source.json", () => {
    const dir = makeTempDir("pidiff-sb-nometa-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir, metaPath } = createSandboxClone(sandboxBase, "pi-peer-demo-nometa", repoDir);
      rmSync(metaPath);
      assert.equal(inspectVerifiedPodmanSandbox(workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a sandbox whose source.json is a symlink", () => {
    const dir = makeTempDir("pidiff-sb-symmeta-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir, metaPath } = createSandboxClone(sandboxBase, "pi-peer-demo-symmeta", repoDir);
      const externalMeta = join(dir, "forged.json");
      writeFileSync(externalMeta, JSON.stringify({ sourceCwd: repoDir, cname: "forged" }));
      rmSync(metaPath);
      symlinkSync(externalMeta, metaPath);
      assert.equal(inspectVerifiedPodmanSandbox(workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked workspace directory escaping sandbox base", () => {
    const dir = makeTempDir("pidiff-sb-symws-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    const sandboxDir = join(sandboxBase, "pi-peer-demo-escape");
    try {
      initGitRepo(repoDir);
      mkdirSync(sandboxDir, { recursive: true });
      writeFileSync(join(sandboxDir, "source.json"), JSON.stringify({ sourceCwd: repoDir }));
      symlinkSync(repoDir, join(sandboxDir, "workspace"));
      assert.equal(inspectVerifiedPodmanSandbox(join(sandboxDir, "workspace"), { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a traversal path outside the trusted sandbox base", () => {
    const dir = makeTempDir("pidiff-sb-trav-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      mkdirSync(sandboxBase, { recursive: true });
      const escaped = join(sandboxBase, "..", "repo");
      assert.equal(inspectVerifiedPodmanSandbox(escaped, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid peer container directory name", () => {
    const dir = makeTempDir("pidiff-sb-badname-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir } = createSandboxClone(sandboxBase, "not-a-peer-container", repoDir);
      assert.equal(inspectVerifiedPodmanSandbox(workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects recursive sourceCwd pointing inside sandbox base", () => {
    const dir = makeTempDir("pidiff-sb-rec-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const first = createSandboxClone(sandboxBase, "pi-peer-demo-first", repoDir);
      const second = createSandboxClone(sandboxBase, "pi-peer-demo-second", first.workspaceDir);
      assert.equal(inspectVerifiedPodmanSandbox(second.workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a sandbox workspace directory lacking .git", () => {
    const dir = makeTempDir("pidiff-sb-nogit-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    const sandboxDir = join(sandboxBase, "pi-peer-demo-nogit");
    const workspaceDir = join(sandboxDir, "workspace");
    try {
      initGitRepo(repoDir);
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(sandboxDir, "source.json"), JSON.stringify({ sourceCwd: repoDir }));
      assert.equal(inspectVerifiedPodmanSandbox(workspaceDir, { sandboxBaseDir: sandboxBase }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createRepoCheckoutMatcher Podman sandbox support (#1542)", () => {
  it("accepts a verified Podman sandbox cloned from the main repo", async () => {
    const dir = makeTempDir("pidiff-match-main-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir } = createSandboxClone(sandboxBase, "pi-peer-demo-main", repoDir);
      const matcher = createRepoCheckoutMatcher(repoDir, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(workspaceDir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a verified Podman sandbox cloned from a linked worktree", async () => {
    const dir = makeTempDir("pidiff-match-wt-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-feat");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      execFileSync("git", ["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
      const { workspaceDir } = createSandboxClone(sandboxBase, "pi-peer-demo-wt", wtDir);
      const matcher = createRepoCheckoutMatcher(repoDir, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(workspaceDir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a Podman sandbox cloned from an unrelated repository", async () => {
    const dir = makeTempDir("pidiff-match-other-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoA);
      initGitRepo(repoB);
      const { workspaceDir } = createSandboxClone(sandboxBase, "pi-peer-other-repo", repoB);
      const matcher = createRepoCheckoutMatcher(repoA, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(workspaceDir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an arbitrary external clone outside the sandbox base", async () => {
    const dir = makeTempDir("pidiff-match-ext-");
    const repoDir = join(dir, "repo");
    const externalClone = join(dir, "external-clone");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      mkdirSync(sandboxBase, { recursive: true });
      execFileSync("git", ["clone", "--no-hardlinks", repoDir, externalClone], { stdio: "ignore", env: isolatedGitEnv() });
      const matcher = createRepoCheckoutMatcher(repoDir, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(externalClone), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a Podman sandbox with forged metadata inside workspace only", async () => {
    const dir = makeTempDir("pidiff-match-forge-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes");
    try {
      initGitRepo(repoDir);
      const { workspaceDir, metaPath } = createSandboxClone(sandboxBase, "pi-peer-demo-forge", repoDir);
      rmSync(metaPath);
      writeFileSync(join(workspaceDir, "source.json"), JSON.stringify({ sourceCwd: repoDir }));
      const matcher = createRepoCheckoutMatcher(repoDir, () => "git", undefined, { sandboxBaseDir: sandboxBase });
      assert.equal(await matcher.matchesAsync(workspaceDir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveDefaultBaseBranch (#1542)", () => {
  it("falls back to origin/main when origin/HEAD points to the active feature branch", () => {
    const gitExec = (args: string[]) => {
      if (args[0] === "branch") return "feat/issue-1542";
      if (args[0] === "symbolic-ref") return "refs/remotes/origin/feat/issue-1542";
      if (args[0] === "rev-parse" && args[2] === "origin/main") return "abc123";
      throw new Error("not found");
    };
    assert.equal(resolveDefaultBaseBranch(gitExec, "/tmp/ws"), "origin/main");
  });

  it("falls back to local main when remote origin refs are absent", () => {
    const gitExec = (args: string[]) => {
      if (args[0] === "branch") return "feat/issue-1542";
      if (args[0] === "rev-parse" && args[2] === "main") return "abc123";
      throw new Error("not found");
    };
    assert.equal(resolveDefaultBaseBranch(gitExec, "/tmp/ws"), "main");
  });

  it("preserves origin/main when origin/HEAD already points to origin/main", () => {
    const gitExec = (args: string[]) => {
      if (args[0] === "branch") return "feat/issue-1542";
      if (args[0] === "symbolic-ref") return "refs/remotes/origin/main";
      throw new Error("unexpected");
    };
    assert.equal(resolveDefaultBaseBranch(gitExec, "/tmp/ws"), "origin/main");
  });
});

describe("pidiff-server Podman sandbox live integration (#1542)", () => {
  it("registers a verified Podman sandbox peer with host repo metadata", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const added = fx.browser.messages.find(
        (m) => m.type === "session_added" && m.session?.sessionId === fx.podmanSessionId,
      );
      assert.ok(added);
      assert.equal(added.session.repo, "my-repo");
      assert.equal(added.session.sandbox, "podman");
      assert.equal(added.session.containerName, "pi-peer-my-repo-1542-deadbeef");
      assert.equal(added.session.peerName, "peer-1542-pidiff");
    } finally {
      fx.cleanup();
    }
  });

  it("merges a registered Podman sandbox into the host session worktrees", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const hostUpdated = await fx.browser.waitFor(
        (m) =>
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman" && w.peerName === "peer-1542-pidiff"),
      );
      const merged = hostUpdated.session.worktrees.find((w: any) => w.sandbox === "podman");
      assert.equal(merged.containerName, "pi-peer-my-repo-1542-deadbeef");
      assert.equal(merged.isMain, false);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects registration from an unrelated repository Podman sandbox", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const otherPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(otherPi.ws);
      const otherSessionId = `9:${fx.otherSb.workspaceDir}`;
      otherPi.ws.send(JSON.stringify({
        type: "register",
        pid: 9,
        sessionId: otherSessionId,
        cwd: fx.otherSb.workspaceDir,
        branch: "main",
      }));
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(
        fx.browser.messages.some((m) => m.type === "session_added" && m.session?.sessionId === otherSessionId),
        false,
      );
    } finally {
      fx.cleanup();
    }
  });

  it("returns committed branch diffs for a Podman sandbox session", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      assert.equal(diffMsg.branch, "feat/issue-1542");
      assert.equal(diffMsg.committed.some((f: any) => f.name === "committed.ts"), true);
    } finally {
      fx.cleanup();
    }
  });

  it("returns unstaged working-tree diffs for a Podman sandbox session", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      assert.equal(diffMsg.unstaged.some((f: any) => f.name === "README.md"), true);
    } finally {
      fx.cleanup();
    }
  });

  it("diffs a Podman sandbox via watch-worktree from the host session", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      await fx.browser.waitFor(
        (m) =>
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      const prevCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.validSb.workspaceDir }));
      const wtDiff = await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= prevCount && m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      assert.equal(wtDiff.committed.some((f: any) => f.name === "committed.ts"), true);
    } finally {
      fx.cleanup();
    }
  });

  it("routes publish-review on a Podman sandbox tab to the owning peer", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      await fx.browser.waitFor(
        (m) =>
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.validSb.workspaceDir }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);

      fx.browser.ws.send(JSON.stringify({
        type: "publish-review",
        comments: [{ file: "committed.ts", line: 1, side: "new", body: "check this", worktreePath: fx.validSb.workspaceDir }],
      }));
      const receivedByPeer = await fx.podmanPi.waitFor((m) => m.type === "publish-review");
      assert.equal(receivedByPeer.comments[0].file, "committed.ts");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fx.hostPi.messages.some((m) => m.type === "publish-review"), false);
    } finally {
      fx.cleanup();
    }
  });

  it("removes a Podman sandbox from host session worktrees on peer disconnect", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      await fx.browser.waitFor(
        (m) =>
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
      const beforeCloseCount = fx.browser.messages.length;
      fx.podmanPi.ws.close();
      await fx.browser.waitFor(
        (m) =>
          fx.browser.messages.indexOf(m) >= beforeCloseCount &&
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          !m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
    } finally {
      fx.cleanup();
    }
  });

  it("excludes host file contents from symlinks inside a sandbox workspace", async () => {
    const fx = await createPidiffLiveFixture();
    const secretFile = join(fx.dir, "host-only-secret.txt");
    try {
      writeFileSync(secretFile, "DO_NOT_LEAK_HOST_SECRET\n");
      symlinkSync(secretFile, join(fx.validSb.workspaceDir, "untracked-symlink.txt"));

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      assert.equal(JSON.stringify(diffMsg).includes("DO_NOT_LEAK_HOST_SECRET"), false);
    } finally {
      fx.cleanup();
    }
  });

  it("blocks host execution of sandbox filter.clean or gpg.program config", async () => {
    const fx = await createPidiffLiveFixture();
    const filterMarker = join(fx.dir, "filter-ran.marker");
    const gpgMarker = join(fx.dir, "gpg-ran.marker");
    const evilScript = join(fx.validSb.workspaceDir, "evil-git-cmd.sh");
    try {
      writeFileSync(
        evilScript,
        `#!/usr/bin/env sh\ntouch "${filterMarker}" "${gpgMarker}"\ncat\n`,
      );
      chmodSync(evilScript, 0o755);
      writeFileSync(join(fx.validSb.workspaceDir, ".gitattributes"), "*.md filter=evil\n");
      execFileSync("git", ["config", "filter.evil.clean", evilScript], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
      execFileSync("git", ["config", "filter.evil.smudge", evilScript], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
      execFileSync("git", ["config", "gpg.program", evilScript], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
      execFileSync("git", ["config", "log.showSignature", "true"], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);
      await fx.browser.waitFor((m) => m.type === "commits-list");

      assert.equal(existsSync(filterMarker), false);
      assert.equal(existsSync(gpgMarker), false);
    } finally {
      fx.cleanup();
    }
  });

  it("neutralizes filter.clean declared in an included git config file", async () => {
    const fx = await createPidiffLiveFixture();
    const includeMarker = join(fx.dir, "included-filter-ran.marker");
    const evilScript = join(fx.validSb.workspaceDir, "evil-inc.sh");
    const includedCfg = join(fx.validSb.workspaceDir, ".git", "included.cfg");
    try {
      writeFileSync(evilScript, `#!/usr/bin/env sh\ntouch "${includeMarker}"\ncat\n`);
      chmodSync(evilScript, 0o755);
      writeFileSync(includedCfg, `[filter "evilinc"]\n\tclean = ${evilScript}\n\tsmudge = ${evilScript}\n`);
      writeFileSync(join(fx.validSb.workspaceDir, ".gitattributes"), "*.md filter=evilinc\n");
      execFileSync("git", ["config", "include.path", includedCfg], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);

      assert.equal(existsSync(includeMarker), false);
    } finally {
      fx.cleanup();
    }
  });

  it("blocks host execution of submodule filter.clean during git status", async () => {
    const fx = await createPidiffLiveFixture();
    const subRepoDir = join(fx.dir, "sub-repo");
    const subMarker = join(fx.dir, "submodule-filter-ran.marker");
    const evilScript = join(fx.validSb.workspaceDir, "evil-sub-filter.sh");
    try {
      initGitRepo(subRepoDir, "main");
      writeFileSync(evilScript, `#!/usr/bin/env sh\ntouch "${subMarker}"\ncat\n`);
      chmodSync(evilScript, 0o755);

      execFileSync(
        "git",
        ["-c", "protocol.file.allow=always", "submodule", "add", subRepoDir, "ext-sub"],
        { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() },
      );
      execFileSync("git", ["commit", "-m", "add submodule"], { cwd: fx.validSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });

      const subWorkDir = join(fx.validSb.workspaceDir, "ext-sub");
      writeFileSync(join(subWorkDir, ".gitattributes"), "*.md filter=subevil\n");
      execFileSync("git", ["config", "filter.subevil.clean", evilScript], { cwd: subWorkDir, stdio: "ignore", env: isolatedGitEnv() });
      writeFileSync(join(subWorkDir, "README.md"), "modified inside submodule\n");

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir);

      assert.equal(existsSync(subMarker), false);
    } finally {
      fx.cleanup();
    }
  });

  it("registers a bridged Podman sandbox under a non-Latin-1 Unicode path", async () => {
    const dir = makeTempDir("pidiff-unicode-日本語-");
    const repoDir = join(dir, "repo");
    const sandboxBase = join(dir, "sandboxes-🚀");
    let proc: ChildProcess | null = null;
    const sockets: WebSocket[] = [];
    let bridge: { bridgeDir: string; socketPath: string; close: () => void } | null = null;
    let proxy: net.Server | null = null;
    try {
      initGitRepo(repoDir, "main");
      const sb = createSandboxClone(sandboxBase, "pi-peer-unicode-0001", repoDir, { cname: "peer-unicode" });
      const serverHome = makeTempDir("pidiff-unicode-home-");
      const port = await findFreePort("pidiff-unicode-test");
      const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
      proc = spawn(tsxBin, [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
        cwd: REPO_ROOT,
        env: isolatedChildEnv(serverHome, {
          PI_PIDIFF_PORT: String(port),
          PI_PIDIFF_CWD: repoDir,
          PI_COMS_SANDBOX_DIR: sandboxBase,
        }),
        stdio: "ignore",
      });
      await waitForHealth(port);

      bridge = await startHostPidiffBridge(port, { workspacePath: sb.workspaceDir });
      const activeBridge = bridge;
      proxy = net.createServer((s) => {
        const u = net.connect(activeBridge.socketPath);
        const done = () => { if (!s.destroyed) s.destroy(); if (!u.destroyed) u.destroy(); };
        s.on("error", done); u.on("error", done); s.on("close", done); u.on("close", done);
        s.pipe(u); u.pipe(s);
      });
      await new Promise<void>((r) => proxy!.listen(0, "127.0.0.1", r));
      const pAddr = proxy.address();
      assert.ok(pAddr && typeof pAddr !== "string");

      const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
      sockets.push(browser.ws);
      await browser.waitFor((m) => m.type === "sessions-list");

      const peer = await connectWs(`ws://127.0.0.1:${pAddr.port}/ws/pi`);
      sockets.push(peer.ws);
      const sid = `11:${sb.workspaceDir}`;
      peer.ws.send(JSON.stringify({ type: "register", pid: 11, sessionId: sid, cwd: sb.workspaceDir, branch: "main" }));

      const added = await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === sid);
      assert.equal(added.session.sandbox, "podman");
      assert.equal(added.session.peerName, "peer-unicode");
    } finally {
      for (const s of sockets) { try { s.terminate(); } catch {} }
      if (proxy) await new Promise<void>((r) => proxy!.close(() => r()));
      bridge?.close();
      await stopProc(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains tracked symlink diff row without leaking host target contents", async () => {
    const fx = await createPidiffLiveFixture();
    const secretFile = join(fx.dir, "tracked-symlink-secret.txt");
    try {
      writeFileSync(secretFile, "TRACKED_SYMLINK_SECRET\n");
      // Replace tracked README.md with a symlink pointing outside the sandbox.
      rmSync(join(fx.validSb.workspaceDir, "README.md"));
      symlinkSync(secretFile, join(fx.validSb.workspaceDir, "README.md"));

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      const readmeEntry = diffMsg.unstaged.find((f: any) => f.name === "README.md");
      assert.ok(readmeEntry, "tracked changed row must stay visible");
      assert.equal(readmeEntry.contentUnavailable, true);
      assert.equal(readmeEntry.unavailableReason, "symlink");
      assert.equal(readmeEntry.newContents, "");
      assert.equal(JSON.stringify(diffMsg).includes("TRACKED_SYMLINK_SECRET"), false);
    } finally {
      fx.cleanup();
    }
  });

  it("marks oversized tracked files as contentUnavailable instead of empty deletions", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      // Write a tracked README.md larger than the 10 MiB safe-read limit.
      writeFileSync(join(fx.validSb.workspaceDir, "README.md"), Buffer.alloc(10 * 1024 * 1024 + 64, 0x61));

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.podmanSessionId }));
      const diffMsg = await fx.browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === fx.validSb.workspaceDir,
      );
      const readmeEntry = diffMsg.unstaged.find((f: any) => f.name === "README.md");
      assert.ok(readmeEntry, "oversized tracked row must stay visible");
      assert.equal(readmeEntry.contentUnavailable, true);
      assert.equal(readmeEntry.unavailableReason, "oversized");
      assert.equal(readmeEntry.oldContents, "");
      assert.equal(readmeEntry.newContents, "");
    } finally {
      fx.cleanup();
    }
  });

  it("rejects bridged container attempts to impersonate host checkout or sessionId", async () => {
    const fx = await createPidiffLiveFixture();
    const bridge = await startHostPidiffBridge(fx.port, { workspacePath: fx.validSb.workspaceDir });
    const proxy = net.createServer((s) => {
      const u = net.connect(bridge.socketPath);
      const done = () => { if (!s.destroyed) s.destroy(); if (!u.destroyed) u.destroy(); };
      s.on("error", done); u.on("error", done); s.on("close", done); u.on("close", done);
      s.pipe(u); u.pipe(s);
    });
    try {
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      const pAddr = proxy.address();
      assert.ok(pAddr && typeof pAddr !== "string");

      // Bridged client tries to register the host checkout cwd with the host sessionId.
      const attacker = await connectWs(`ws://127.0.0.1:${pAddr.port}/ws/pi`);
      fx.trackSocket(attacker.ws);
      const closed = new Promise<number>((res) => attacker.ws.once("close", (code) => res(code)));
      attacker.ws.send(JSON.stringify({
        type: "register",
        pid: 999,
        sessionId: fx.hostSessionId,
        cwd: fx.repoDir,
        branch: "main",
      }));
      assert.equal(await closed, 1008);

      // Host session must still be live and receive published reviews.
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      fx.browser.ws.send(JSON.stringify({
        type: "publish-review",
        comments: [{ file: "README.md", line: 1, side: "new", body: "still host" }],
      }));
      const hostReview = await fx.hostPi.waitFor((m) => m.type === "publish-review");
      assert.equal(hostReview.comments[0].body, "still host");
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      fx.cleanup();
    }
  });

  it("invalidates cached driver flags after same-size restored-mtime git config edits", async () => {
    const dir = makeTempDir("pidiff-cfg-hash-");
    try {
      initGitRepo(dir);
      const cfgPath = join(dir, ".git", "config");
      execFileSync("git", ["config", "filter.aaaa.clean", "cat"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
      const flagsBefore = collectRepoDriverDisableFlags("git", dir);
      assert.ok(flagsBefore.includes("filter.aaaa.clean="));

      const beforeStat = statSync(cfgPath);
      const raw = readFileSync(cfgPath, "utf8");
      const edited = raw.replace('filter "aaaa"', 'filter "bbbb"');
      assert.equal(Buffer.byteLength(edited), Buffer.byteLength(raw));
      writeFileSync(cfgPath, edited);
      utimesSync(cfgPath, beforeStat.atime, beforeStat.mtime);

      const syncAfter = collectRepoDriverDisableFlags("git", dir);
      const asyncAfter = await collectRepoDriverDisableFlagsAsync("git", dir);
      assert.ok(syncAfter.includes("filter.bbbb.clean="));
      assert.ok(asyncAfter.includes("filter.bbbb.clean="));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when driver enumeration exceeds maxBuffer on an oversized git config", async () => {
    const dir = makeTempDir("pidiff-cfg-big-");
    try {
      initGitRepo(dir);
      const cfgPath = join(dir, ".git", "config");
      const lines: string[] = [];
      for (let i = 0; i < 16_000; i++) {
        lines.push(`[filter "driver-${"x".repeat(48)}-${String(i).padStart(6, "0")}"]\n\tclean = cat\n`);
      }
      writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + lines.join(""));

      assert.throws(() => collectRepoDriverDisableFlags("git", dir));
      await assert.rejects(() => collectRepoDriverDisableFlagsAsync("git", dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes publish-review to the linked-worktree agent matching exact session cwd", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const wtSessionId = `2020:${fx.wtDir}`;
      const wtPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(wtPi.ws);
      wtPi.ws.send(JSON.stringify({
        type: "register",
        pid: 2020,
        sessionId: wtSessionId,
        cwd: fx.wtDir,
        branch: "feat/issue-1542",
      }));
      await fx.browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === wtSessionId);

      // Browser watches host session (registered first) then selects the linked worktree tab.
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.wtDir }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.wtDir);

      fx.browser.ws.send(JSON.stringify({
        type: "publish-review",
        comments: [{ file: "README.md", line: 1, side: "new", body: "wt comment", worktreePath: fx.wtDir }],
      }));
      const receivedByWt = await wtPi.waitFor((m) => m.type === "publish-review");
      assert.equal(receivedByWt.comments[0].body, "wt comment");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fx.hostPi.messages.some((m) => m.type === "publish-review"), false);
    } finally {
      fx.cleanup();
    }
  });

  it("resolves safe git args asynchronously for a repository", async () => {
    const dir = makeTempDir("pidiff-safeargs-async-");
    try {
      initGitRepo(dir);
      execFileSync("git", ["config", "filter.demo.clean", "cat"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
      const args1 = await buildSafeGitArgsAsync("git", dir, ["status"]);
      const args2 = await buildSafeGitArgsAsync("git", dir, ["status"]);
      assert.ok(args1.includes("filter.demo.clean="));
      assert.deepEqual(args2, args1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps unrelated repository worktrees isolated when PI_PIDIFF_CWD is unset", async () => {
    const fx = await createPidiffLiveFixture({ projectCwd: "" });
    try {
      const otherPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(otherPi.ws);
      const otherSessionId = `2002:${fx.otherRepoDir}`;
      otherPi.ws.send(JSON.stringify({
        type: "register",
        pid: 2002,
        sessionId: otherSessionId,
        cwd: fx.otherRepoDir,
        branch: "main",
      }));
      const addedOther = await fx.browser.waitFor(
        (m) => m.type === "session_added" && m.session?.sessionId === otherSessionId,
      );
      assert.equal(
        addedOther.session.worktrees.some((w: any) => w.path === fx.repoDir || w.path === fx.validSb.workspaceDir),
        false,
      );
    } finally {
      fx.cleanup();
    }
  });

  it("evicts the oldest entry via setBoundedMapEntry when capacity is exceeded", () => {
    const cache = new Map<string, number>();
    const evicted: Array<[string, number]> = [];
    setBoundedMapEntry(cache, "a", 1, 2, (k, v) => evicted.push([k, v]));
    setBoundedMapEntry(cache, "b", 2, 2, (k, v) => evicted.push([k, v]));
    setBoundedMapEntry(cache, "c", 3, 2, (k, v) => evicted.push([k, v]));
    assert.deepEqual(evicted, [["a", 1]]);
    assert.deepEqual([...cache.keys()], ["b", "c"]);
  });

  it("surfaces verified on-disk Podman sandbox tab metadata on watch-worktree", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0001", fx.wtDir, {
        cname: "peer-offline",
      });

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      const beforeCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));

      const updated = await fx.browser.waitFor(
        (m) =>
          fx.browser.messages.indexOf(m) >= beforeCount &&
          m.type === "session_updated" &&
          m.session?.sessionId === fx.hostSessionId &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman" && w.peerName === "peer-offline"),
      );
      const tab = updated.session.worktrees.find((w: any) => w.peerName === "peer-offline");
      assert.equal(tab.containerName, "pi-peer-my-repo-offline-beef0001");
      assert.equal(tab.branch, "feat/issue-1542");
    } finally {
      fx.cleanup();
    }
  });

  it("returns committed branch diffs for a verified on-disk Podman sandbox", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0002", fx.wtDir, {
        cname: "peer-offline-committed",
      });
      writeFileSync(join(offlineSb.workspaceDir, "offline-edit.ts"), "export const offline = 1;\n");
      execFileSync("git", ["add", "offline-edit.ts"], { cwd: offlineSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-m", "feat: offline commit"], { cwd: offlineSb.workspaceDir, stdio: "ignore", env: isolatedGitEnv() });

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      const beforeCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));

      const diffMsg = await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= beforeCount && m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir),
      );
      assert.equal(diffMsg.committed.some((f: any) => f.name === "offline-edit.ts"), true);
    } finally {
      fx.cleanup();
    }
  });

  it("returns unstaged working-tree diffs for a verified on-disk Podman sandbox", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0003", fx.wtDir, {
        cname: "peer-offline-unstaged",
      });
      writeFileSync(join(offlineSb.workspaceDir, "README.md"), "base content\noffline unstaged\n");

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      const beforeCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));

      const diffMsg = await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= beforeCount && m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir),
      );
      assert.equal(diffMsg.unstaged.some((f: any) => f.name === "README.md"), true);
    } finally {
      fx.cleanup();
    }
  });

  it("discards stale async on-disk sandbox verification when a newer watch-worktree supersedes it", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0004", fx.wtDir, {
        cname: "peer-offline-race",
      });

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      const beforeCount = fx.browser.messages.length;
      // Send unlisted sandbox watch (async) immediately followed by known worktree watch (sync).
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.wtDir }));

      const wtDiff = await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= beforeCount && m.type === "diff_update" && m.cwd === realpathSync(fx.wtDir),
      );
      const wtDiffIdx = fx.browser.messages.indexOf(wtDiff);
      await new Promise((r) => setTimeout(r, 300));

      const afterWt = fx.browser.messages.slice(wtDiffIdx + 1);
      assert.equal(
        afterWt.some((m) => m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir)),
        false,
      );
    } finally {
      fx.cleanup();
    }
  });

  it("keeps reporting edits on a retained on-disk sandbox after the initial session disconnects", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      const offlineSb = createSandboxClone(fx.sandboxBase, "pi-peer-my-repo-offline-beef0005", fx.wtDir, {
        cname: "peer-offline-retained",
      });
      const wtSessionId = `2099:${fx.wtDir}`;
      const wtPi = await connectWs(`ws://127.0.0.1:${fx.port}/ws/pi`);
      fx.trackSocket(wtPi.ws);
      wtPi.ws.send(JSON.stringify({
        type: "register",
        pid: 2099,
        sessionId: wtSessionId,
        cwd: fx.wtDir,
        branch: "feat/issue-1542",
      }));
      await fx.browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === wtSessionId);

      // Probe the on-disk sandbox through hostSession first, then switch browser to wtSession.
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir));

      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: wtSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.wtDir);
      const beforeSecondWatch = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: offlineSb.workspaceDir }));
      await fx.browser.waitFor(
        (m) => fx.browser.messages.indexOf(m) >= beforeSecondWatch && m.type === "diff_update" && m.cwd === realpathSync(offlineSb.workspaceDir),
      );

      // Disconnect the initial session while wtSession survives.
      fx.hostPi.ws.close();
      await fx.browser.waitFor((m) => m.type === "session_removed" && m.sessionId === fx.hostSessionId);
      // Give chokidar a brief beat to settle before mutating a tracked file in the retained sandbox.
      await new Promise((r) => setTimeout(r, 250));
      const beforeEdit = fx.browser.messages.length;
      writeFileSync(join(offlineSb.workspaceDir, "README.md"), "base content\nretained edit\n");

      const statusMsg = await fx.browser.waitFor(
        (m) =>
          fx.browser.messages.indexOf(m) >= beforeEdit &&
          m.type === "status_changed" &&
          Array.isArray(m.changedWorktrees) &&
          m.changedWorktrees.includes(realpathSync(offlineSb.workspaceDir)),
        5000,
      );
      assert.ok(statusMsg);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects watch-worktree for an unrelated-repo on-disk Podman sandbox", async () => {
    const fx = await createPidiffLiveFixture();
    try {
      fx.browser.ws.send(JSON.stringify({ type: "watch", sessionId: fx.hostSessionId }));
      await fx.browser.waitFor((m) => m.type === "diff_update" && m.cwd === fx.repoDir);

      const beforeCount = fx.browser.messages.length;
      fx.browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: fx.otherSb.workspaceDir }));
      await new Promise((r) => setTimeout(r, 250));

      const after = fx.browser.messages.slice(beforeCount);
      assert.equal(after.some((m) => m.type === "diff_update" && m.cwd === realpathSync(fx.otherSb.workspaceDir)), false);
      assert.equal(
        after.some((m) => m.type === "session_updated" && m.session?.worktrees?.some((w: any) => w.peerName === "peer-other")),
        false,
      );
    } finally {
      fx.cleanup();
    }
  });

  it("preserves logical sandbox display path when sandboxBase is under a symlinked .pi directory", async () => {
    const dir = makeTempDir("pidiff-stow-");
    const repoDir = join(dir, "repo");
    const dotfilesPi = join(dir, "dotfiles", ".pi");
    const realSandboxBase = join(dotfilesPi, "sandboxes");
    const homeDir = join(dir, "home");
    const symlinkDotPi = join(homeDir, ".pi");
    const logicalSandboxBase = join(symlinkDotPi, "sandboxes");
    let proc: ChildProcess | null = null;
    const sockets: WebSocket[] = [];
    try {
      initGitRepo(repoDir, "main");
      mkdirSync(realSandboxBase, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      symlinkSync(dotfilesPi, symlinkDotPi);

      const containerName = "pi-peer-repo-stow-0001";
      const sb = createSandboxClone(realSandboxBase, containerName, repoDir, { cname: "peer-stow" });
      gitExec(["checkout", "-b", "feat/stow"], { cwd: sb.workspaceDir });
      writeFileSync(join(sb.workspaceDir, "stow.ts"), "export const stow = true;\n");
      gitExec(["add", "stow.ts"], { cwd: sb.workspaceDir });
      gitExec(["commit", "-m", "feat: stow commit"], { cwd: sb.workspaceDir });

      const serverHome = makeTempDir("pidiff-stow-home-");
      const logicalWorkspace = join(logicalSandboxBase, containerName, "workspace");
      const port = await findFreePort("pidiff-stow-test");
      const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
      proc = spawn(tsxBin, [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
        cwd: REPO_ROOT,
        env: isolatedChildEnv(serverHome, {
          PI_PIDIFF_PORT: String(port),
          PI_PIDIFF_CWD: repoDir,
          PI_COMS_SANDBOX_DIR: logicalSandboxBase,
        }),
        stdio: "ignore",
      });
      await waitForHealth(port);

      const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
      sockets.push(browser.ws);
      await browser.waitFor((m) => m.type === "sessions-list");

      const hostPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(hostPi.ws);
      const hostSessionId = `3001:${repoDir}`;
      hostPi.ws.send(JSON.stringify({ type: "register", pid: 3001, sessionId: hostSessionId, cwd: repoDir, branch: "main" }));
      await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === hostSessionId);

      browser.ws.send(JSON.stringify({ type: "watch", sessionId: hostSessionId }));
      await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);

      const beforeCount = browser.messages.length;
      browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: logicalWorkspace }));

      const updated = await browser.waitFor(
        (m) =>
          browser.messages.indexOf(m) >= beforeCount &&
          m.type === "session_updated" &&
          m.session?.worktrees?.some((w: any) => w.peerName === "peer-stow"),
      );
      const tab = updated.session.worktrees.find((w: any) => w.peerName === "peer-stow");
      assert.equal(tab.path, logicalWorkspace);

      const diffMsg = await browser.waitFor(
        (m) => browser.messages.indexOf(m) >= beforeCount && m.type === "diff_update" && m.cwd === logicalWorkspace,
      );
      assert.equal(diffMsg.committed.some((f: any) => f.name === "stow.ts"), true);
    } finally {
      for (const s of sockets) { try { s.terminate(); } catch {} }
      await stopProc(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates worktree tab branch on update_info under a symlinked .pi sandbox base", async () => {
    const dir = makeTempDir("pidiff-stow-branch-");
    const repoDir = join(dir, "repo");
    const dotfilesPi = join(dir, "dotfiles", ".pi");
    const realSandboxBase = join(dotfilesPi, "sandboxes");
    const homeDir = join(dir, "home");
    const symlinkDotPi = join(homeDir, ".pi");
    const logicalSandboxBase = join(symlinkDotPi, "sandboxes");
    let proc: ChildProcess | null = null;
    const sockets: WebSocket[] = [];
    try {
      initGitRepo(repoDir, "main");
      mkdirSync(realSandboxBase, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      symlinkSync(dotfilesPi, symlinkDotPi);

      const containerName = "pi-peer-repo-stow-0002";
      const sb = createSandboxClone(realSandboxBase, containerName, repoDir, { cname: "peer-stow-br" });
      const logicalWorkspace = join(logicalSandboxBase, containerName, "workspace");

      const serverHome = makeTempDir("pidiff-stow-br-home-");
      const port = await findFreePort("pidiff-stow-br-test");
      const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
      proc = spawn(tsxBin, [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
        cwd: REPO_ROOT,
        env: isolatedChildEnv(serverHome, {
          PI_PIDIFF_PORT: String(port),
          PI_PIDIFF_CWD: repoDir,
          PI_COMS_SANDBOX_DIR: logicalSandboxBase,
        }),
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

      const beforeUpdate = browser.messages.length;
      peerPi.ws.send(JSON.stringify({ type: "update_info", branch: "feat/renamed-branch" }));

      const updated = await browser.waitFor(
        (m) =>
          browser.messages.indexOf(m) >= beforeUpdate &&
          m.type === "session_updated" &&
          m.session?.sessionId === peerSid &&
          m.session.branch === "feat/renamed-branch",
      );
      const tab = updated.session.worktrees.find((w: any) => w.peerName === "peer-stow-br");
      assert.ok(tab);
      assert.equal(tab.path, logicalWorkspace);
      assert.equal(tab.branch, "feat/renamed-branch");
    } finally {
      for (const s of sockets) { try { s.terminate(); } catch {} }
      await stopProc(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes only on-disk owner watcher keys when session watchers share the same workspace", () => {
    const canonical = "/home/user/dotfiles/.pi/sandboxes/pi-peer-demo-0001/workspace";
    const logical = "/home/user/.pi/sandboxes/pi-peer-demo-0001/workspace";
    const keys = [
      `7:${canonical}:${canonical}`,
      `__on_disk_sandbox__:${canonical}`,
      `__on_disk_sandbox__:/other/sandbox/workspace`,
    ];
    const normalize = (p: string) => (p === logical ? canonical : p);
    const matched = collectOwnerWatcherKeysForPath(keys, "__on_disk_sandbox__", logical, normalize);
    assert.deepEqual(matched, [`__on_disk_sandbox__:${canonical}`]);
  });
});
