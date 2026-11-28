/**
 * Focused unit tests for host pidiff port discovery, health probing, Unix-socket bridge,
 * and PI_PIDIFF_PORT passthrough into Podman peers (#1542).
 * Run with: npx tsx --test tests/node/coms/podman-pidiff-port.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import {
  CONTAINER_PIDIFF_BRIDGE_DIR,
  CONTAINER_PIDIFF_BRIDGE_SOCK,
  buildPodmanRunArgs,
  prepareSandboxWorkspace,
  probeLoopbackPidiffHealth,
  resolveHostPidiffPort,
  resolveSandboxBaseDir,
  startHostPidiffBridge,
} from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

function initGitRepo(dir: string, branch = "main"): void {
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function makeBaseRunOpts(overrides: Record<string, unknown> = {}) {
  return {
    imageTag: "localhost/pi-peer:deadbeef1234",
    uid: 1000,
    gid: 1000,
    piConfigDir: "/opt/pi-config",
    agentDir: "/tmp/sb/agent",
    entrypointPath: "/opt/pi-config/scripts/podman-peer-entrypoint.sh",
    gitconfigSeedPath: "/tmp/sb/gitconfig.seed",
    workspacePath: "/tmp/sb/workspace",
    comsDir: "/tmp/coms",
    cname: "peer-diff",
    project: "demo-proj",
    env: {},
    ...overrides,
  };
}

async function startHealthServer(status = "ok"): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp address");
  return { server, port: addr.port };
}

describe("resolveHostPidiffPort (#1542)", () => {
  it("discovers live pidiff port from main repo .pi/run lockfiles", async () => {
    const dir = makeTempDir("podman-pidiff-main-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "54321\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: (pid) => pid === 54321,
        probeHealthFn: async (p) => p === 41234,
      });
      assert.equal(port, 41234);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves main repo pidiff port from a linked worktree via git common dir", async () => {
    const dir = makeTempDir("podman-pidiff-wt-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-1");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      execFileSync("git", ["worktree", "add", "-b", "feat/wt", wtDir], { cwd: repoDir, stdio: "ignore" });
      const runDir = join(repoDir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "42345\n");
      writeFileSync(join(runDir, "pidiff.pid"), "7777\n");

      const port = await resolveHostPidiffPort(wtDir, {
        pidAliveFn: (pid) => pid === 7777,
        probeHealthFn: async (p) => p === 42345,
      });
      assert.equal(port, 42345);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy .pi/tmp lockfiles when .pi/run pid is dead", async () => {
    const dir = makeTempDir("podman-pidiff-legacy-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      const tmpDir = join(dir, ".pi", "tmp");
      mkdirSync(runDir, { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "40001\n");
      writeFileSync(join(runDir, "pidiff.pid"), "11111\n");
      writeFileSync(join(tmpDir, "pidiff.port"), "40002\n");
      writeFileSync(join(tmpDir, "pidiff.pid"), "22222\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: (pid) => pid === 22222,
        probeHealthFn: async (p) => p === 40002,
      });
      assert.equal(port, 40002);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale lockfile when reused pid fails health probe", async () => {
    const dir = makeTempDir("podman-pidiff-reuse-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "54321\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => true,
        probeHealthFn: async () => false,
      });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy .pi/tmp when .pi/run health probe fails", async () => {
    const dir = makeTempDir("podman-pidiff-health-fallback-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      const tmpDir = join(dir, ".pi", "tmp");
      mkdirSync(runDir, { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "40001\n");
      writeFileSync(join(runDir, "pidiff.pid"), "11111\n");
      writeFileSync(join(tmpDir, "pidiff.port"), "40002\n");
      writeFileSync(join(tmpDir, "pidiff.pid"), "22222\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => true,
        probeHealthFn: async (p) => p === 40002,
      });
      assert.equal(port, 40002);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when pidiff.pid belongs to a dead process", async () => {
    const dir = makeTempDir("podman-pidiff-dead-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "99999\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => false,
        probeHealthFn: async () => true,
      });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when pidiff.pid is missing", async () => {
    const dir = makeTempDir("podman-pidiff-nopid-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => true,
        probeHealthFn: async () => true,
      });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects symlinked pidiff.port files", async () => {
    const dir = makeTempDir("podman-pidiff-sym-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      const target = join(dir, "real-port");
      writeFileSync(target, "41234\n");
      symlinkSync(target, join(runDir, "pidiff.port"));
      writeFileSync(join(runDir, "pidiff.pid"), "12345\n");

      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => true,
        probeHealthFn: async () => true,
      });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null without creating lockfiles when pidiff is not running", async () => {
    const dir = makeTempDir("podman-pidiff-none-");
    try {
      initGitRepo(dir);
      const port = await resolveHostPidiffPort(dir, {
        pidAliveFn: () => true,
        probeHealthFn: async () => true,
      });
      assert.equal(port, null);
      assert.equal(existsSync(join(dir, ".pi", "run", "pidiff.port")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("probeLoopbackPidiffHealth (#1542)", () => {
  it("returns true for a live loopback pidiff health endpoint", async () => {
    const { server, port } = await startHealthServer("ok");
    try {
      assert.equal(await probeLoopbackPidiffHealth(port), true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("returns false for an unhealthy JSON payload", async () => {
    const { server, port } = await startHealthServer("error");
    try {
      assert.equal(await probeLoopbackPidiffHealth(port), false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("startHostPidiffBridge (#1542)", () => {
  it("forwards loopback TCP traffic over the per-container Unix socket bridge", async () => {
    const { server, port } = await startHealthServer("ok");
    const bridge = await startHostPidiffBridge(port);
    // Simulate container-side TCP listener piping into the mounted Unix socket.
    const containerProxy = net.createServer((localSock) => {
      const uds = net.connect(bridge.socketPath);
      const done = () => {
        if (!localSock.destroyed) localSock.destroy();
        if (!uds.destroyed) uds.destroy();
      };
      localSock.on("error", done);
      uds.on("error", done);
      localSock.on("close", done);
      uds.on("close", done);
      localSock.pipe(uds);
      uds.pipe(localSock);
    });
    try {
      await new Promise<void>((r) => containerProxy.listen(0, "127.0.0.1", r));
      const proxyAddr = containerProxy.address();
      assert.ok(proxyAddr && typeof proxyAddr !== "string");

      const res = await fetch(`http://127.0.0.1:${proxyAddr.port}/api/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok" });
    } finally {
      await new Promise<void>((r) => containerProxy.close(() => r()));
      bridge.close();
      await new Promise<void>((r) => server.close(() => r()));
      assert.equal(existsSync(bridge.bridgeDir), false);
    }
  });
});

describe("buildPodmanRunArgs PI_PIDIFF_PORT (#1542)", () => {
  it("passes PI_PIDIFF_PORT when pidiffPort is valid", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 43210 }));
    const idx = args.indexOf("PI_PIDIFF_PORT=43210");
    assert.ok(idx > 0, "expected PI_PIDIFF_PORT=43210 in args");
    assert.equal(args[idx - 1], "-e");
  });

  it("mounts private pidiff bridge dir setting PI_PIDIFF_HOST to 127.0.0.1", () => {
    const args = buildPodmanRunArgs(
      makeBaseRunOpts({ pidiffPort: 43210, pidiffBridgeDir: "/tmp/pi-pd-test" }),
    );
    assert.ok(args.includes(`/tmp/pi-pd-test:${CONTAINER_PIDIFF_BRIDGE_DIR}:rw`));
    assert.ok(args.includes("PI_PIDIFF_HOST=127.0.0.1"));
    assert.ok(args.includes("PI_PIDIFF_PORT=43210"));
    assert.ok(args.includes(`PI_PIDIFF_BRIDGE_SOCK=${CONTAINER_PIDIFF_BRIDGE_SOCK}`));
  });

  it("omits PI_PIDIFF_PORT when pidiffPort is undefined", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: undefined }));
    assert.equal(args.some((a) => a.startsWith("PI_PIDIFF_PORT=")), false);
    assert.equal(args.some((a) => a.startsWith("PI_PIDIFF_BRIDGE_SOCK=")), false);
  });

  it("omits PI_PIDIFF_PORT when pidiffPort is out of range", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 70000 }));
    assert.equal(args.some((a) => a.startsWith("PI_PIDIFF_PORT=")), false);
  });
});

describe("resolveSandboxBaseDir PI_COMS_SANDBOX_DIR (#1542)", () => {
  it("uses PI_COMS_SANDBOX_DIR when homeDir is omitted", () => {
    const custom = resolveSandboxBaseDir(undefined, { PI_COMS_SANDBOX_DIR: "/tmp/custom-sandboxes" });
    assert.equal(custom, resolve("/tmp/custom-sandboxes"));
  });
});

describe("prepareSandboxWorkspace sourceCwd preservation on revive (#1542)", () => {
  it("returns original host sourceCwd when reviving an existing sandbox workspace", () => {
    const dir = makeTempDir("podman-revive-src-");
    const repoDir = join(dir, "repo");
    const sandboxDir = join(dir, "sandbox");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      const first = prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: repoDir,
        project: "demo",
        cname: "peer-a",
      });
      assert.equal(first.sourceCwd, resolve(repoDir));

      const revived = prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: first.workspaceDir,
        project: "demo",
        cname: "peer-a",
      });
      assert.equal(revived.revived, true);
      assert.equal(revived.sourceCwd, resolve(repoDir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
