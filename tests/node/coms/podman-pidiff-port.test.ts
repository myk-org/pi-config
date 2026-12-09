/**
 * Unit tests for host pidiff port discovery, health probing, Unix-socket bridge,
 * and PI_PIDIFF_PORT passthrough into Podman peers (#1542).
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

function initGitRepo(dir: string): void {
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env });
}

function makeBaseRunOpts(overrides: Record<string, unknown> = {}) {
  return {
    imageTag: "localhost/pi-peer:deadbeef1234",
    uid: 1000, gid: 1000,
    piConfigDir: "/opt/pi-config", agentDir: "/tmp/sb/agent",
    entrypointPath: "/opt/pi-config/scripts/podman-peer-entrypoint.sh",
    gitconfigSeedPath: "/tmp/sb/gitconfig.seed", workspacePath: "/tmp/sb/workspace",
    comsDir: "/tmp/coms", cname: "peer-diff", project: "demo-proj", env: {},
    ...overrides,
  };
}

async function startHealthServer(status = "ok"): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/api/health" ? 200 : 404, { "Content-Type": "application/json" });
    res.end(req.url === "/api/health" ? JSON.stringify({ status }) : "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp address");
  return { server, port: addr.port };
}

function startProxy(socketPath: string): Promise<{ proxy: net.Server; port: number }> {
  const proxy = net.createServer((s) => {
    const u = net.connect(socketPath);
    const done = () => { if (!s.destroyed) s.destroy(); if (!u.destroyed) u.destroy(); };
    s.on("error", done).on("close", done);
    u.on("error", done).on("close", done);
    s.pipe(u); u.pipe(s);
  });
  return new Promise((res, rej) => {
    proxy.once("error", rej);
    proxy.listen(0, "127.0.0.1", () => {
      const a = proxy.address();
      if (!a || typeof a === "string") return rej(new Error("expected tcp"));
      res({ proxy, port: a.port });
    });
  });
}

describe("resolveHostPidiffPort & probeLoopbackPidiffHealth (#1542)", () => {
  it("discovers live pidiff port across main repo, linked worktree, and .pi/tmp fallback", async () => {
    const dir = makeTempDir("podman-pidiff-disc-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-1");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      execFileSync("git", ["worktree", "add", "-b", "feat/wt", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });

      // Not running -> null without creating lockfiles
      assert.equal(await resolveHostPidiffPort(repoDir, { pidAliveFn: () => true, probeHealthFn: async () => true }), null);
      assert.equal(existsSync(join(repoDir, ".pi", "run", "pidiff.port")), false);

      const runDir = join(repoDir, ".pi", "run");
      const tmpDir = join(repoDir, ".pi", "tmp");
      mkdirSync(runDir, { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "54321\n");
      writeFileSync(join(tmpDir, "pidiff.port"), "40002\n");
      writeFileSync(join(tmpDir, "pidiff.pid"), "22222\n");

      // Main & worktree discovery from .pi/run
      assert.equal(await resolveHostPidiffPort(repoDir, { pidAliveFn: (p) => p === 54321, probeHealthFn: async (p) => p === 41234 }), 41234);
      assert.equal(await resolveHostPidiffPort(wtDir, { pidAliveFn: (p) => p === 54321, probeHealthFn: async (p) => p === 41234 }), 41234);

      // Fallback to .pi/tmp when .pi/run pid is dead OR health probe fails
      assert.equal(await resolveHostPidiffPort(repoDir, { pidAliveFn: (p) => p === 22222, probeHealthFn: async (p) => p === 40002 }), 40002);
      assert.equal(await resolveHostPidiffPort(repoDir, { pidAliveFn: () => true, probeHealthFn: async (p) => p === 40002 }), 40002);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects dead/missing PID, unhealthy probe, and symlinked pidiff.port; probes loopback health", async () => {
    const dir = makeTempDir("podman-pidiff-rej-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      assert.equal(await resolveHostPidiffPort(dir, { pidAliveFn: () => true, probeHealthFn: async () => true }), null);

      writeFileSync(join(runDir, "pidiff.pid"), "54321\n");
      assert.equal(await resolveHostPidiffPort(dir, { pidAliveFn: () => false, probeHealthFn: async () => true }), null);
      assert.equal(await resolveHostPidiffPort(dir, { pidAliveFn: () => true, probeHealthFn: async () => false }), null);

      rmSync(join(runDir, "pidiff.port"));
      const target = join(dir, "real-port");
      writeFileSync(target, "41234\n");
      symlinkSync(target, join(runDir, "pidiff.port"));
      assert.equal(await resolveHostPidiffPort(dir, { pidAliveFn: () => true, probeHealthFn: async () => true }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const okSrv = await startHealthServer("ok");
    const errSrv = await startHealthServer("error");
    try {
      assert.equal(await probeLoopbackPidiffHealth(okSrv.port), true);
      assert.equal(await probeLoopbackPidiffHealth(errSrv.port), false);
    } finally {
      await new Promise<void>((r) => okSrv.server.close(() => r()));
      await new Promise<void>((r) => errSrv.server.close(() => r()));
    }
  });
});

describe("startHostPidiffBridge, entrypoint & Podman argv (#1542)", () => {
  it("forwards /api/health and /ws/pi (stripping forged header), rejects /ws/browser and pipelining with 403", async () => {
    const dir = makeTempDir("podman-bridge-");
    const wsDir = join(dir, "workspace");
    mkdirSync(wsDir, { recursive: true });
    let receivedHeader: string | string[] | undefined;
    let browserConnected = false;

    const server = createServer((req, res) => {
      res.writeHead(req.url === "/api/health" ? 200 : 404, { "Content-Type": "application/json" });
      res.end(req.url === "/api/health" ? JSON.stringify({ status: "ok" }) : "");
    });
    const piWss = new WebSocketServer({ noServer: true });
    const browserWss = new WebSocketServer({ noServer: true });
    piWss.on("connection", (ws, req) => {
      receivedHeader = req.headers["x-pi-pidiff-bridge-workspace"];
      ws.on("message", (m) => ws.send(`echo:${m.toString()}`));
    });
    browserWss.on("connection", () => { browserConnected = true; });
    server.on("upgrade", (req, sock, head) => {
      if (req.url === "/ws/pi") piWss.handleUpgrade(req, sock, head, (ws) => piWss.emit("connection", ws, req));
      else if (req.url === "/ws/browser") browserWss.handleUpgrade(req, sock, head, (ws) => browserWss.emit("connection", ws, req));
      else sock.destroy();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const bridge = await startHostPidiffBridge(port, { workspacePath: wsDir });
    const { proxy, port: proxyPort } = await startProxy(bridge.socketPath);

    try {
      const health = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(health.status, 200);

      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws/pi`, { headers: { "X-Pi-Pidiff-Bridge-Workspace": "/forged" } });
      const reply = await new Promise<string>((res, rej) => {
        ws.once("open", () => ws.send("ping"));
        ws.once("message", (d) => res(d.toString()));
        ws.once("error", rej);
      });
      assert.equal(reply, "echo:ping");
      assert.equal(receivedHeader, `b64u:${Buffer.from(realpathSync(wsDir), "utf8").toString("base64url")}`);
      ws.close();

      for (const rawReq of [
        "GET /ws/browser HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\nGET /ws/browser HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      ]) {
        const resp = await new Promise<string>((res, rej) => {
          const s = net.connect(bridge.socketPath);
          let out = "";
          s.setEncoding("utf8").on("data", (d) => { out += d; }).on("end", () => res(out)).on("error", rej);
          s.write(rawReq);
        });
        assert.match(resp, /^HTTP\/1\.1 403 Forbidden/);
      }
      assert.equal(browserConnected, false);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await new Promise<void>((r) => piWss.close(() => r()));
      await new Promise<void>((r) => browserWss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
      assert.equal(existsSync(bridge.bridgeDir), false);
    }
  });

  it("spawns pi once on late bridge error, wires argv/PI_COMS_SANDBOX_DIR, and preserves sourceCwd on revive", async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const src = readFileSync(join(repoRoot, "scripts", "podman-peer-entrypoint.sh"), "utf8");
    const script = /exec node -e '([\s\S]*)'\s*$/.exec(src)![1];

    const dir = makeTempDir("podman-entry-lateerr-");
    const binDir = join(dir, "bin");
    const launchesFile = join(dir, "launches.log");
    const preloadPath = join(dir, "inject-late-error.cjs");
    const probeServer = net.createServer();
    try {
      mkdirSync(binDir, { recursive: true });
      await new Promise<void>((r) => probeServer.listen(0, "127.0.0.1", r));
      const freePort = (probeServer.address() as net.AddressInfo).port;
      await new Promise<void>((r) => probeServer.close(() => r()));

      writeFileSync(join(binDir, "pi"), `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(launchesFile)}, "spawn\\n");\nsetTimeout(() => process.exit(0), 120);\n`);
      chmodSync(join(binDir, "pi"), 0o755);
      writeFileSync(preloadPath, `const net = require("node:net"); const orig = net.createServer; net.createServer = function(...a) { const srv = orig.apply(this, a); srv.once("listening", () => setTimeout(() => srv.emit("error", new Error("EMFILE")), 25)); return srv; };\n`);

      const res = spawnSync(process.execPath, ["-r", preloadPath, "-e", script], {
        encoding: "utf8", timeout: 10_000,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, PI_PEER_CNAME: "peer-le", PI_PEER_PROJECT: "demo", PI_PIDIFF_HOST: "127.0.0.1", PI_PIDIFF_PORT: String(freePort), PI_PIDIFF_BRIDGE_SOCK: join(dir, "u.sock") },
      });
      assert.equal(res.status, 0);
      assert.equal(readFileSync(launchesFile, "utf8").trim().split("\n").length, 1);

      // buildPodmanRunArgs & resolveSandboxBaseDir
      const withBridge = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 43210, pidiffBridgeDir: "/tmp/pi-pd-test" }));
      assert.ok(withBridge.includes(`/tmp/pi-pd-test:${CONTAINER_PIDIFF_BRIDGE_DIR}:rw`));
      assert.ok(withBridge.includes("PI_PIDIFF_HOST=127.0.0.1") && withBridge.includes("PI_PIDIFF_PORT=43210") && withBridge.includes(`PI_PIDIFF_BRIDGE_SOCK=${CONTAINER_PIDIFF_BRIDGE_SOCK}`));
      assert.equal(buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 70000 })).some((a) => a.startsWith("PI_PIDIFF_PORT=")), false);
      assert.equal(resolveSandboxBaseDir(undefined, { PI_COMS_SANDBOX_DIR: "/tmp/custom-sb" }), resolve("/tmp/custom-sb"));

      // prepareSandboxWorkspace preserves host sourceCwd on revive
      const repoDir = join(dir, "repo");
      const sandboxDir = join(dir, "sandbox");
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repoDir, project: "demo", cname: "peer-a" });
      const revived = prepareSandboxWorkspace({ sandboxDir, sourceCwd: first.workspaceDir, project: "demo", cname: "peer-a" });
      assert.equal(revived.revived, true);
      assert.equal(revived.sourceCwd, resolve(repoDir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
