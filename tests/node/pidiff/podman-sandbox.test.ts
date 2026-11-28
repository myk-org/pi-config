/**
 * Focused unit tests for Podman sandbox checkout verification, default base branch resolution,
 * and live pidiff-server registration / diffing (#1542).
 * Run with: npx tsx --test tests/node/pidiff/podman-sandbox.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  createRepoCheckoutMatcher,
  inspectVerifiedPodmanSandbox,
  resolveDefaultBaseBranch,
} from "../../../scripts/pidiff-git-diff.ts";
import { findFreePort } from "../../../extensions/pidiff/lockfile.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function initGitRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "base content\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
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
  execFileSync("git", ["clone", "--no-hardlinks", sourceCwd, workspaceDir], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "peer@example.com"], { cwd: workspaceDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Podman Peer"], { cwd: workspaceDir, stdio: "ignore" });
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

function connectWs(url: string): Promise<{ ws: WebSocket; messages: any[]; waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any> }> {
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
      execFileSync("git", ["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir, stdio: "ignore" });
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
      execFileSync("git", ["clone", "--no-hardlinks", repoDir, externalClone], { stdio: "ignore" });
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
    const dir = makeTempDir("pidiff-srv-podman-");
    const repoDir = join(dir, "my-repo");
    const wtDir = join(dir, "wt-1542");
    const otherRepoDir = join(dir, "other-repo");
    const sandboxBase = join(dir, "sandboxes");
    let proc: ChildProcess | null = null;
    const sockets: WebSocket[] = [];

    try {
      initGitRepo(repoDir, "main");
      initGitRepo(otherRepoDir, "main");
      execFileSync("git", ["worktree", "add", "-b", "feat/issue-1542", wtDir], { cwd: repoDir, stdio: "ignore" });

      const validSb = createSandboxClone(sandboxBase, "pi-peer-my-repo-1542-deadbeef", wtDir, {
        cname: "peer-1542-pidiff",
      });
      // Add a committed branch change plus an uncommitted working-tree edit inside the sandbox clone.
      writeFileSync(join(validSb.workspaceDir, "committed.ts"), "export const ok = true;\n");
      execFileSync("git", ["add", "committed.ts"], { cwd: validSb.workspaceDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat: add committed file"], { cwd: validSb.workspaceDir, stdio: "ignore" });
      writeFileSync(join(validSb.workspaceDir, "README.md"), "base content\nuncommitted edit\n");

      const otherSb = createSandboxClone(sandboxBase, "pi-peer-other-repo-bad00001", otherRepoDir, {
        cname: "peer-other",
      });

      const port = await findFreePort("pidiff-podman-test");
      const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
      proc = spawn(tsxBin, [join(REPO_ROOT, "scripts", "pidiff-server.ts")], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PI_PIDIFF_PORT: String(port),
          PI_PIDIFF_CWD: repoDir,
          PI_COMS_SANDBOX_DIR: sandboxBase,
        },
        stdio: "ignore",
      });
      await waitForHealth(port);

      const browser = await connectWs(`ws://127.0.0.1:${port}/ws/browser`);
      sockets.push(browser.ws);
      await browser.waitFor((m) => m.type === "sessions-list");

      // Register host session first.
      const hostPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(hostPi.ws);
      hostPi.ws.send(JSON.stringify({
        type: "register",
        pid: 1001,
        sessionId: `1001:${repoDir}`,
        cwd: repoDir,
        branch: "main",
      }));
      await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === `1001:${repoDir}`);

      // Register verified same-repo Podman sandbox peer.
      const podmanPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(podmanPi.ws);
      const podmanSessionId = `7:${validSb.workspaceDir}`;
      podmanPi.ws.send(JSON.stringify({
        type: "register",
        pid: 7,
        sessionId: podmanSessionId,
        cwd: validSb.workspaceDir,
        branch: "feat/issue-1542",
      }));

      const addedPodman = await browser.waitFor(
        (m) => m.type === "session_added" && m.session?.sessionId === podmanSessionId,
      );
      assert.equal(addedPodman.session.repo, "my-repo");
      assert.equal(addedPodman.session.sandbox, "podman");
      assert.equal(addedPodman.session.containerName, "pi-peer-my-repo-1542-deadbeef");
      assert.equal(addedPodman.session.peerName, "peer-1542-pidiff");

      // Host session should be updated with the merged Podman sandbox worktree entry.
      const hostUpdated = await browser.waitFor(
        (m) =>
          m.type === "session_updated" &&
          m.session?.sessionId === `1001:${repoDir}` &&
          m.session.worktrees?.some((w: any) => w.sandbox === "podman" && w.peerName === "peer-1542-pidiff"),
      );
      const mergedSandboxWt = hostUpdated.session.worktrees.find((w: any) => w.sandbox === "podman");
      assert.ok(mergedSandboxWt);
      assert.equal(mergedSandboxWt.containerName, "pi-peer-my-repo-1542-deadbeef");
      assert.equal(mergedSandboxWt.isMain, false);

      // Attempt to register an unrelated-repo Podman sandbox peer — must be rejected.
      const otherPi = await connectWs(`ws://127.0.0.1:${port}/ws/pi`);
      sockets.push(otherPi.ws);
      const otherSessionId = `9:${otherSb.workspaceDir}`;
      otherPi.ws.send(JSON.stringify({
        type: "register",
        pid: 9,
        sessionId: otherSessionId,
        cwd: otherSb.workspaceDir,
        branch: "main",
      }));
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(
        browser.messages.some((m) => m.type === "session_added" && m.session?.sessionId === otherSessionId),
        false,
      );

      // Watch the Podman sandbox session directly and verify BOTH committed + unstaged diffs arrive.
      browser.ws.send(JSON.stringify({ type: "watch", sessionId: podmanSessionId }));
      const diffMsg = await browser.waitFor(
        (m) => m.type === "diff_update" && m.cwd === validSb.workspaceDir,
      );
      assert.equal(diffMsg.branch, "feat/issue-1542");
      assert.equal(diffMsg.committed.some((f: any) => f.name === "committed.ts"), true);
      assert.equal(diffMsg.unstaged.some((f: any) => f.name === "README.md"), true);

      // Also verify watching the Podman sandbox via watch-worktree on the host session works.
      browser.ws.send(JSON.stringify({ type: "watch", sessionId: `1001:${repoDir}` }));
      await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);
      const prevCount = browser.messages.length;
      browser.ws.send(JSON.stringify({ type: "watch-worktree", worktreePath: validSb.workspaceDir }));
      const wtDiff = await browser.waitFor(
        (m) => browser.messages.indexOf(m) >= prevCount && m.type === "diff_update" && m.cwd === validSb.workspaceDir,
      );
      assert.equal(wtDiff.committed.some((f: any) => f.name === "committed.ts"), true);

      // Disconnecting the Podman peer removes its sandbox worktree from the host session.
      const beforeCloseCount = browser.messages.length;
      podmanPi.ws.close();
      await browser.waitFor(
        (m) =>
          browser.messages.indexOf(m) >= beforeCloseCount &&
          m.type === "session_updated" &&
          m.session?.sessionId === `1001:${repoDir}` &&
          !m.session.worktrees?.some((w: any) => w.sandbox === "podman"),
      );
    } finally {
      for (const s of sockets) {
        try { s.terminate(); } catch {}
      }
      if (proc && !proc.killed) {
        try { proc.kill("SIGTERM"); } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
