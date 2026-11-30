/**
 * Focused unit tests for host pidiff port discovery, health probing, Unix-socket bridge,
 * and PI_PIDIFF_PORT passthrough into Podman peers (#1542).
 * Run with: npx tsx --test tests/node/coms/podman-pidiff-port.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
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
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function initGitRepo(dir: string, branch = "main"): void {
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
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
      execFileSync("git", ["worktree", "add", "-b", "feat/wt", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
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

  it("allows WebSocket upgrade to /ws/pi across the host bridge", async () => {
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    const wss = new WebSocketServer({ server, path: "/ws/pi" });
    wss.on("connection", (ws) => {
      ws.on("message", (msg) => ws.send(`echo:${msg.toString()}`));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const bridge = await startHostPidiffBridge(addr.port);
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
      const ws = new WebSocket(`ws://127.0.0.1:${pAddr.port}/ws/pi`);
      const reply = await new Promise<string>((res, rej) => {
        ws.once("open", () => ws.send("ping"));
        ws.once("message", (d) => res(d.toString()));
        ws.once("error", rej);
      });
      assert.equal(reply, "echo:ping");
      ws.close();
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("rejects /ws/browser upgrades with 403 across the host bridge", async () => {
    const server = createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
    const wss = new WebSocketServer({ server, path: "/ws/browser" });
    let browserConnected = false;
    wss.on("connection", () => { browserConnected = true; });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const bridge = await startHostPidiffBridge(addr.port);
    try {
      const rawResponse = await new Promise<string>((res, rej) => {
        const sock = net.connect(bridge.socketPath);
        let out = "";
        sock.setEncoding("utf8");
        sock.on("data", (d) => { out += d; });
        sock.on("end", () => res(out));
        sock.on("error", rej);
        sock.write(
          "GET /ws/browser HTTP/1.1\r\n" +
          "Host: 127.0.0.1\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      assert.match(rawResponse, /^HTTP\/1\.1 403 Forbidden/);
      assert.equal(browserConnected, false);
    } finally {
      bridge.close();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("rejects pipelined /api/health followed by /ws/browser with 403 across the host bridge", async () => {
    const { server, port } = await startHealthServer("ok");
    const bridge = await startHostPidiffBridge(port);
    try {
      const rawResponse = await new Promise<string>((res, rej) => {
        const sock = net.connect(bridge.socketPath);
        let out = "";
        sock.setEncoding("utf8");
        sock.on("data", (d) => { out += d; });
        sock.on("end", () => res(out));
        sock.on("error", rej);
        sock.write(
          "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n" +
          "GET /ws/browser HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
      });
      assert.match(rawResponse, /^HTTP\/1\.1 403 Forbidden/);
    } finally {
      bridge.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("strips forged bridge header before injecting host workspacePath on /ws/pi", async () => {
    const dir = makeTempDir("podman-bridge-hdr-");
    const wsDir = join(dir, "workspace");
    mkdirSync(wsDir, { recursive: true });
    let receivedHeader: string | string[] | undefined;
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    const wss = new WebSocketServer({ server, path: "/ws/pi" });
    wss.on("connection", (ws, req) => {
      receivedHeader = req.headers["x-pi-pidiff-bridge-workspace"];
      ws.send("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const bridge = await startHostPidiffBridge(addr.port, { workspacePath: wsDir });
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
      const ws = new WebSocket(`ws://127.0.0.1:${pAddr.port}/ws/pi`, {
        headers: { "X-Pi-Pidiff-Bridge-Workspace": "/forged/host/repo" },
      });
      await new Promise<void>((res, rej) => {
        ws.once("message", () => res());
        ws.once("error", rej);
      });
      assert.equal(
        receivedHeader,
        `b64u:${Buffer.from(realpathSync(wsDir), "utf8").toString("base64url")}`,
      );
      ws.close();
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function extractEntrypointNodeScript(): string {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const src = readFileSync(join(repoRoot, "scripts", "podman-peer-entrypoint.sh"), "utf8");
  const match = /exec node -e '([\s\S]*)'\s*$/.exec(src);
  assert.ok(match, "expected embedded node -e script in scripts/podman-peer-entrypoint.sh");
  return match[1];
}

describe("podman-peer-entrypoint bridge lifecycle (#1542)", () => {
  it("strips inherited PI_PIDIFF env vars when the container bridge fails to bind", async () => {
    const dir = makeTempDir("podman-entry-bindfail-");
    const binDir = join(dir, "bin");
    const envOut = join(dir, "pi-env.json");
    const occupier = net.createServer();
    try {
      mkdirSync(binDir, { recursive: true });
      await new Promise<void>((r) => occupier.listen(0, "127.0.0.1", r));
      const occAddr = occupier.address();
      assert.ok(occAddr && typeof occAddr !== "string");

      const stubPi = join(binDir, "pi");
      writeFileSync(
        stubPi,
        `#!/usr/bin/env node\n` +
        `const fs = require("node:fs");\n` +
        `fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({\n` +
        `  host: process.env.PI_PIDIFF_HOST ?? null,\n` +
        `  port: process.env.PI_PIDIFF_PORT ?? null,\n` +
        `  sock: process.env.PI_PIDIFF_BRIDGE_SOCK ?? null,\n` +
        `}));\n`,
      );
      chmodSync(stubPi, 0o755);

      const script = extractEntrypointNodeScript();
      const res = spawnSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          PI_PEER_CNAME: "peer-bindfail",
          PI_PEER_PROJECT: "demo",
          PI_PIDIFF_HOST: "127.0.0.1",
          PI_PIDIFF_PORT: String(occAddr.port),
          PI_PIDIFF_BRIDGE_SOCK: join(dir, "unused.sock"),
        },
      });
      assert.equal(res.status, 0);
      assert.deepEqual(JSON.parse(readFileSync(envOut, "utf8")), {
        host: null,
        port: null,
        sock: null,
      });
    } finally {
      await new Promise<void>((r) => occupier.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawns pi exactly once when a late bridge error fires after listen succeeds", async () => {
    const dir = makeTempDir("podman-entry-lateerr-");
    const binDir = join(dir, "bin");
    const launchesFile = join(dir, "launches.log");
    const preloadPath = join(dir, "inject-late-error.cjs");
    const probeServer = net.createServer();
    try {
      mkdirSync(binDir, { recursive: true });
      // Pick a free port then immediately close it for the entrypoint bridge to bind.
      await new Promise<void>((r) => probeServer.listen(0, "127.0.0.1", r));
      const addr = probeServer.address();
      assert.ok(addr && typeof addr !== "string");
      const freePort = addr.port;
      await new Promise<void>((r) => probeServer.close(() => r()));

      const stubPi = join(binDir, "pi");
      writeFileSync(
        stubPi,
        `#!/usr/bin/env node\n` +
        `const fs = require("node:fs");\n` +
        `fs.appendFileSync(${JSON.stringify(launchesFile)}, "spawn\\n");\n` +
        `setTimeout(() => process.exit(0), 120);\n`,
      );
      chmodSync(stubPi, 0o755);

      // Monkey-patch net.createServer to emit a synthetic post-listen error event.
      writeFileSync(
        preloadPath,
        `const net = require("node:net");\n` +
        `const orig = net.createServer;\n` +
        `net.createServer = function(...a) {\n` +
        `  const srv = orig.apply(this, a);\n` +
        `  srv.once("listening", () => setTimeout(() => srv.emit("error", new Error("synthetic EMFILE")), 25));\n` +
        `  return srv;\n` +
        `};\n`,
      );

      const script = extractEntrypointNodeScript();
      const res = spawnSync(process.execPath, ["-r", preloadPath, "-e", script], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          PI_PEER_CNAME: "peer-lateerr",
          PI_PEER_PROJECT: "demo",
          PI_PIDIFF_HOST: "127.0.0.1",
          PI_PIDIFF_PORT: String(freePort),
          PI_PIDIFF_BRIDGE_SOCK: join(dir, "unused.sock"),
        },
      });
      assert.equal(res.status, 0);
      const lines = readFileSync(launchesFile, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(lines.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
