/**
 * Unit tests for #1633: host UDS->TCP bridge for PiDash (`PI_PIDASH_BRIDGE_SOCK`),
 * dynamic bind-aware PiDash & PiDiff host dial targets, dual entrypoint loopback
 * TCP->UDS proxy, and any-subnet PiDash browser exposure.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import {
  CONTAINER_PIDASH_BRIDGE_DIR,
  CONTAINER_PIDASH_BRIDGE_SOCK,
  CONTAINER_PIDIFF_BRIDGE_DIR,
  CONTAINER_PIDIFF_BRIDGE_SOCK,
  DEFAULT_PIDASH_HOST,
  DEFAULT_PIDASH_PORT,
  buildPodmanRunArgs,
  resolveHostDaemonBind,
  resolveHostPidashTarget,
  resolveHostPidiffPort,
  resolveHostPidiffTarget,
  resolveLocalProbeHost as resolveLocalProbeHostMjs,
  startHostPidashBridge,
  startHostPidiffBridge,
} from "../../../scripts/podman-peer-image.mjs";
import {
  isLocalHostClient,
  normalizeIpAddress,
  resolveLocalProbeHost as resolveLocalProbeHostTs,
} from "../../../extensions/shared/lan-host.ts";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import { createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import {
  decodePidashBridgeIdentity,
  handlePidashBrowserMessage,
  isCwdWithinBridgeWorkspace,
  registerPidashSession,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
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
    comsDir: "/tmp/coms", cname: "peer-dash", project: "demo-proj", env: {},
    ...overrides,
  };
}

async function canBindHost(host: string): Promise<boolean> {
  const srv = net.createServer();
  return new Promise((res) => {
    srv.once("error", () => { try { srv.close(); } catch { /* ignore */ } res(false); });
    srv.listen(0, host, () => srv.close(() => res(true)));
  });
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  await new Promise<void>((r) => srv.close(() => r()));
  return addr.port;
}

async function startMockDaemon(host: string, tag: string) {
  const seenHosts: string[] = [];
  const seenPiHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server: Server = createServer((req, res) => {
    seenHosts.push(String(req.headers.host || ""));
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", tag, bind: host }));
      return;
    }
    res.writeHead(req.url === "/api/settings" ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ blocked: "should-not-cross-bridge" }));
  });

  const piWss = new WebSocketServer({ noServer: true });
  const asyncWss = new WebSocketServer({ noServer: true });
  const browserWss = new WebSocketServer({ noServer: true });
  piWss.on("connection", (ws) => ws.on("message", (d) => ws.send(`${tag}:pi:${d.toString()}`)));
  asyncWss.on("connection", (ws) => ws.on("message", (d) => ws.send(`${tag}:async:${d.toString()}`)));
  browserWss.on("connection", (ws) => ws.send("browser-connected"));

  server.on("upgrade", (req, socket, head) => {
    seenHosts.push(String(req.headers.host || ""));
    if (req.url === "/ws/pi") {
      seenPiHeaders.push({ ...req.headers });
      piWss.handleUpgrade(req, socket, head, (ws) => piWss.emit("connection", ws, req));
    } else if (req.url === "/ws/async") {
      asyncWss.handleUpgrade(req, socket, head, (ws) => asyncWss.emit("connection", ws, req));
    } else if (req.url === "/ws/browser") {
      browserWss.handleUpgrade(req, socket, head, (ws) => browserWss.emit("connection", ws, req));
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((r) => server.listen(0, host, r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    port: addr.port, seenHosts, seenPiHeaders,
    close: async () => {
      for (const wss of [piWss, asyncWss, browserWss]) {
        for (const c of wss.clients) { try { c.terminate(); } catch { /* ignore */ } }
        await new Promise<void>((r) => wss.close(() => r()));
      }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function startTcpToUdsProxy(socketPath: string): Promise<{ proxy: net.Server; port: number }> {
  const proxy = net.createServer((localSock) => {
    const uds = net.connect(socketPath);
    const done = () => { if (!localSock.destroyed) localSock.destroy(); if (!uds.destroyed) uds.destroy(); };
    localSock.on("error", done).on("close", done);
    uds.on("error", done).on("close", done);
    localSock.pipe(uds);
    uds.pipe(localSock);
  });
  return new Promise((res, rej) => {
    proxy.once("error", rej);
    proxy.listen(0, "127.0.0.1", () => {
      const addr = proxy.address();
      if (!addr || typeof addr === "string") return rej(new Error("expected tcp address"));
      res({ proxy, port: addr.port });
    });
  });
}

function sendRawUdsHttp(socketPath: string, rawRequest: string): Promise<string> {
  return new Promise((res, rej) => {
    const sock = net.connect(socketPath);
    let out = "";
    sock.setEncoding("utf8").on("data", (d) => { out += d; }).on("end", () => res(out)).on("error", rej);
    sock.write(rawRequest);
  });
}

function extractEntrypointNodeScript(): string {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const src = readFileSync(join(repoRoot, "scripts", "podman-peer-entrypoint.sh"), "utf8");
  const match = /exec node -e '([\s\S]*)'\s*$/.exec(src);
  assert.ok(match, "expected embedded node -e script");
  return match[1];
}

async function withDaemon(
  listenAddress: string,
  fn: (port: number, httpWithHeaders: (p: string, h: Record<string, string>) => Promise<{ status: number; body: string }>) => Promise<void>,
): Promise<void> {
  const uiDir = makeTempDir("pidash-daemon-ui-");
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><html><body>pidash-ok</body></html>");
  let boundPort = 0;
  const apiRouter = createPidashApiRouter({
    getPort: () => boundPort,
    getBind: () => listenAddress,
    getPiClients: () => new Map(),
    getBrowserCount: () => 0,
    getAsyncAgents: () => [],
    getSyncAgents: () => [],
    getStartupError: () => null,
    readPodmanBuildStatus: () => ({ state: "idle", targetTag: null, logPath: "" }),
    defaultCwd: uiDir,
  });
  const daemon = createDaemonServer({
    port: 0, uiDir, uiName: "pidash-ui", log: () => {}, listenAddress, extraApiRoutes: apiRouter,
    onPiMessage: () => {}, onPiClose: () => {},
  });
  await new Promise<void>((r) => daemon.server.listen(0, listenAddress, () => {
    const addr = daemon.server.address();
    assert.ok(addr && typeof addr !== "string");
    boundPort = addr.port;
    r();
  }));
  const connectHost = listenAddress === "0.0.0.0" ? "127.0.0.1" : listenAddress;
  const httpWithHeaders = (pathName: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((res, rej) => {
      const req = httpRequest({ host: connectHost, port: boundPort, path: pathName, headers }, (r) => {
        let body = "";
        r.setEncoding("utf8").on("data", (d) => { body += d; }).on("end", () => res({ status: r.statusCode ?? 0, body }));
      });
      req.on("error", rej).end();
    });
  try {
    await fn(boundPort, httpWithHeaders);
  } finally {
    await new Promise<void>((r) => daemon.browserWss.close(() => r()));
    await new Promise<void>((r) => daemon.piWss.close(() => r()));
    await new Promise<void>((r) => daemon.server.close(() => r()));
    rmSync(uiDir, { recursive: true, force: true });
  }
}

describe("buildPodmanRunArgs & dynamic host target resolution (#1633)", () => {
  it("wires PiDash/PiDiff bridge mounts, default port, fallback, and rejects bad bridge paths", () => {
    assert.equal(CONTAINER_PIDASH_BRIDGE_DIR, "/opt/pidash-bridge");
    assert.equal(CONTAINER_PIDASH_BRIDGE_SOCK, "/opt/pidash-bridge/bridge.sock");

    const both = buildPodmanRunArgs(makeBaseRunOpts({
      pidashBridgeDir: "/tmp/pi-pdash-both",
      pidiffPort: 43210, pidiffBridgeDir: "/tmp/pi-pd-both",
    }));
    assert.ok(both.includes(`/tmp/pi-pdash-both:${CONTAINER_PIDASH_BRIDGE_DIR}:rw`));
    assert.ok(both.includes(`PI_PIDASH_PORT=${DEFAULT_PIDASH_PORT}`));
    assert.ok(both.includes("PI_PIDASH_HOST=127.0.0.1"));
    assert.ok(both.includes(`PI_PIDASH_BRIDGE_SOCK=${CONTAINER_PIDASH_BRIDGE_SOCK}`));
    assert.ok(both.includes(`/tmp/pi-pd-both:${CONTAINER_PIDIFF_BRIDGE_DIR}:rw`));
    assert.ok(both.includes(`PI_PIDIFF_BRIDGE_SOCK=${CONTAINER_PIDIFF_BRIDGE_SOCK}`));

    for (const opts of [{}, { pidashBridgeDir: "/tmp/bad:dir" }]) {
      const fallback = buildPodmanRunArgs(makeBaseRunOpts(opts));
      assert.ok(fallback.includes(`PI_PIDASH_HOST=${DEFAULT_PIDASH_HOST}`));
      assert.equal(fallback.some((a) => a.startsWith("PI_PIDASH_BRIDGE_SOCK=")), false);
    }
  });

  it("resolves IPv4/IPv6 binds with TS/MJS parity, project > env > global precedence, and 127.0.0.2 discovery", async () => {
    const dir = makeTempDir("podman-bind-res-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    try {
      mkdirSync(join(repoDir, ".pi"), { recursive: true });
      initGitRepo(repoDir);

      for (const [bind, expected] of [
        ["127.0.0.1", "127.0.0.1"], ["0.0.0.0", "127.0.0.1"], ["::1", "::1"], ["::", "::1"],
        ["127.0.0.2", "127.0.0.2"], ["100.64.12.34", "100.64.12.34"],
        ["fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"], ["[fd00::42]", "fd00::42"],
      ]) {
        assert.equal(resolveLocalProbeHostMjs(bind), resolveLocalProbeHostTs(bind));
        writeFileSync(globalSettings, JSON.stringify({ pidash_bind: bind, pidiff_bind: bind }));
        assert.equal(resolveHostPidashTarget("", { globalSettingsPath: globalSettings, env: {} }).host, expected);
        assert.equal(resolveHostPidiffTarget("", { globalSettingsPath: globalSettings, env: {}, fallbackPort: 41000 })?.host, expected);
      }

      // Precedence: bind env > global; port project > env > global
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20", pidash_port: 19992 }));
      assert.equal(resolveHostDaemonBind("pidash_bind", "PI_PIDASH_BIND", { globalSettingsPath: globalSettings, env: { PI_PIDASH_BIND: "100.64.1.2" } }), "100.64.1.2");
      assert.deepEqual(resolveHostPidashTarget(repoDir, { globalSettingsPath: globalSettings, env: { PI_PIDASH_BIND: "0.0.0.0", PI_PIDASH_PORT: "19991" } }), { bind: "0.0.0.0", host: "127.0.0.1", port: 19991 });
      writeFileSync(join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pidash_port: 19993 }));
      assert.deepEqual(resolveHostPidashTarget(repoDir, { globalSettingsPath: globalSettings, env: { PI_PIDASH_PORT: "19991" } }), { bind: "192.168.10.20", host: "192.168.10.20", port: 19993 });

      if (await canBindHost("127.0.0.2")) {
        const daemon = await startMockDaemon("127.0.0.2", "pidiff-127-2");
        try {
          const runDir = join(repoDir, ".pi", "run");
          mkdirSync(runDir, { recursive: true });
          writeFileSync(join(runDir, "pidiff.port"), `${daemon.port}\n`);
          writeFileSync(join(runDir, "pidiff.pid"), `${process.pid}\n`);
          writeFileSync(globalSettings, JSON.stringify({ pidiff_bind: "127.0.0.2" }));
          assert.equal(await resolveHostPidiffPort(repoDir, { globalSettingsPath: globalSettings, env: {} }), daemon.port);
        } finally {
          await daemon.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host UDS->TCP bridges: forwarding, security, and live rebinds (#1633)", () => {
  it("enforces socket perms, strips forged identity headers, blocks /ws/async, /ws/browser, /api/* and pipelining", async () => {
    const wsDir = makeTempDir("podman-pidash-ws-");
    const containerName = "pi-peer-demo-dash-a1b2c3d4";
    const daemon = await startMockDaemon("127.0.0.1", "dash-a");
    const bridge = await startHostPidashBridge(daemon.port, { bind: "127.0.0.1", containerName, workspacePath: wsDir });
    const { proxy, port: proxyPort } = await startTcpToUdsProxy(bridge.socketPath);
    try {
      assert.equal(statSync(bridge.bridgeDir).mode & 0o777, 0o700);
      assert.equal(statSync(bridge.socketPath).mode & 0o777, 0o600);

      const healthRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(healthRes.status, 200);

      const piWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws/pi`, {
        headers: { "X-Pi-Pidash-Bridge-Container": "pi-peer-forged-00000000", "X-Pi-Pidash-Bridge-Workspace": "b64u:L2ZvcmdlZA" },
      });
      const reply = await new Promise<string>((res, rej) => {
        piWs.once("open", () => piWs.send("hello"));
        piWs.once("message", (d) => res(d.toString()));
        piWs.once("error", rej);
      });
      assert.equal(reply, "dash-a:pi:hello");
      assert.equal(daemon.seenPiHeaders[0]["x-pi-pidash-bridge-container"], containerName);
      assert.equal(daemon.seenPiHeaders[0]["x-pi-pidash-bridge-workspace"], `b64u:${Buffer.from(realpathSync(wsDir), "utf8").toString("base64url")}`);
      piWs.close();

      for (const req of [
        "GET /ws/async HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        "GET /ws/browser HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        "GET /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\nGET /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
      ]) {
        assert.match(await sendRawUdsHttp(bridge.socketPath, req), /^HTTP\/1\.1 403 Forbidden/);
      }
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await daemon.close();
      rmSync(wsDir, { recursive: true, force: true });
      assert.equal(existsSync(bridge.bridgeDir), false);
    }
  });

  it("blocks session hijacking/downgrades, validates IPv6 local identity, and handles symlinked home vs escape", async () => {
    const sessions = new Map<string, PiClient>();
    const hostWs = { id: "host-ws" };
    const peerWs = { id: "peer-ws" };
    registerPidashSession(sessions, hostWs, { type: "register", pid: 100, cwd: "/host/repo", sessionId: "100:/host/repo" }, () => {});

    const peerIdentity = { containerName: "pi-peer-demo-worker-12345678", workspacePath: "/sandboxes/pi-peer-demo-worker-12345678/workspace" };
    // Hijack & unscoped sessionId rejected without disturbing existing host session
    assert.equal(registerPidashSession(sessions, peerWs, { type: "register", pid: 100, cwd: "/host/repo", sessionId: "100:/host/repo" }, () => {}, { bridgeIdentity: peerIdentity }), null);
    assert.equal(registerPidashSession(sessions, peerWs, { type: "register", pid: 100, cwd: peerIdentity.workspacePath, sessionId: "100:/host/repo" }, () => {}, { bridgeIdentity: peerIdentity }), null);
    assert.equal(sessions.get("100:/host/repo")?.ws, hostWs);

    // Valid peer registration pins supervisedPeer & localhostOnly
    const peerSessionId = `42:${peerIdentity.workspacePath}`;
    const peerClient = registerPidashSession(
      sessions, peerWs,
      { type: "register", pid: 42, cwd: peerIdentity.workspacePath, sessionId: peerSessionId, supervisedPeer: false, localhostOnly: false, containerName: "pi-peer-forged-99999999" },
      () => {}, { bridgeIdentity: peerIdentity },
    );
    assert.ok(peerClient && peerClient.session.supervisedPeer && peerClient.session.localhostOnly);
    assert.equal(peerClient.session.containerName, peerIdentity.containerName);

    // Cross-container takeover rejected without displacing existing peer session
    assert.equal(
      registerPidashSession(sessions, { id: "other" }, { type: "register", pid: 42, cwd: peerIdentity.workspacePath, sessionId: peerSessionId }, () => {}, { bridgeIdentity: { containerName: "pi-peer-demo-other-87654321" } }),
      null,
    );
    assert.equal(sessions.get(peerSessionId)?.ws, peerWs);
    assert.equal(sessions.get(peerSessionId)?.session.containerName, peerIdentity.containerName);

    // Non-local identity rejected; IPv6 normalization & isLocalHostClient
    assert.equal(decodePidashBridgeIdentity({ headers: { "x-pi-pidash-bridge-container": peerIdentity.containerName }, socket: { remoteAddress: "192.168.1.99", localAddress: "192.168.1.50" } }, { listenAddress: "192.168.1.50" }).ok, false);
    assert.equal(normalizeIpAddress("fd00:0000:0000:0000:0000:0000:0000:0042"), "fd00::42");
    assert.equal(isLocalHostClient("fd00::42", "fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"), true);
    assert.equal(isLocalHostClient("fd00::99", "fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"), false);

    // Symlinked home ancestor decoded from real bridge headers & accepted while symlink escape rejected
    const tmpRoot = makeTempDir("podman-symlink-home-");
    const realHome = join(tmpRoot, "var-home", "user");
    const symHome = join(tmpRoot, "home-link");
    const realWs = join(realHome, ".pi", "sandboxes", "pi-peer-demo-sym-12345678", "workspace");
    const symWs = join(symHome, ".pi", "sandboxes", "pi-peer-demo-sym-12345678", "workspace");
    const outsideDir = join(tmpRoot, "outside-secret");
    mkdirSync(join(realWs, "packages", "app"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(realHome, symHome);
    symlinkSync(outsideDir, join(realWs, "escape-link"));
    try {
      const decoded = decodePidashBridgeIdentity(
        {
          headers: {
            "x-pi-pidash-bridge-container": "pi-peer-demo-sym-12345678",
            "x-pi-pidash-bridge-workspace": `b64u:${Buffer.from(symWs, "utf8").toString("base64url")}`,
          },
          socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
        },
        { listenAddress: "127.0.0.1" },
      );
      assert.equal(decoded.ok, true);
      assert.ok(decoded.identity?.workspacePath);
      assert.equal(decoded.identity.workspacePath, realpathSync(realWs));
      assert.ok(registerPidashSession(new Map(), { id: "s" }, { type: "register", pid: 77, cwd: symWs, sessionId: `77:${symWs}` }, () => {}, { bridgeIdentity: decoded.identity }));
      assert.equal(isCwdWithinBridgeWorkspace(join(symWs, "packages", "app"), decoded.identity.workspacePath), true);
      assert.equal(isCwdWithinBridgeWorkspace(join(realWs, "escape-link"), decoded.identity.workspacePath), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("survives live host PiDash and PiDiff bind/port rebinds (127.0.0.1 -> 127.0.0.2)", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) { t.skip("127.0.0.2 not bindable"); return; }
    const dir = makeTempDir("podman-rebind-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const runDir = join(repoDir, ".pi", "run");
    mkdirSync(runDir, { recursive: true });

    const dA = await startMockDaemon("127.0.0.1", "before");
    const dB = await startMockDaemon("127.0.0.2", "after");
    writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "127.0.0.1", pidash_port: dA.port, pidiff_bind: "127.0.0.1" }));
    writeFileSync(join(runDir, "pidiff.port"), `${dA.port}\n`);
    writeFileSync(join(runDir, "pidiff.pid"), `${process.pid}\n`);

    const dashBridge = await startHostPidashBridge(dA.port, { globalSettingsPath: globalSettings, env: {} });
    const diffBridge = await startHostPidiffBridge(dA.port, { sourceCwd: repoDir, globalSettingsPath: globalSettings, env: {} });
    const pDash = await startTcpToUdsProxy(dashBridge.socketPath);
    const pDiff = await startTcpToUdsProxy(diffBridge.socketPath);
    try {
      assert.equal((await (await fetch(`http://127.0.0.1:${pDash.port}/api/health`)).json()).tag, "before");
      assert.equal((await (await fetch(`http://127.0.0.1:${pDiff.port}/api/health`)).json()).tag, "before");

      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "127.0.0.2", pidash_port: dB.port, pidiff_bind: "127.0.0.2" }));
      writeFileSync(join(runDir, "pidiff.port"), `${dB.port}\n`);

      assert.equal((await (await fetch(`http://127.0.0.1:${pDash.port}/api/health`)).json()).tag, "after");
      assert.equal((await (await fetch(`http://127.0.0.1:${pDiff.port}/api/health`)).json()).tag, "after");
      const ws = new WebSocket(`ws://127.0.0.1:${pDash.port}/ws/pi`);
      const reply = await new Promise<string>((res, rej) => {
        ws.once("open", () => ws.send("rebound"));
        ws.once("message", (d) => res(d.toString()));
        ws.once("error", rej);
      });
      assert.equal(reply, "after:pi:rebound");
      ws.close();
    } finally {
      await new Promise<void>((r) => pDash.proxy.close(() => r()));
      await new Promise<void>((r) => pDiff.proxy.close(() => r()));
      dashBridge.close();
      diffBridge.close();
      await dA.close();
      await dB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("podman-peer-entrypoint dual PiDash + PiDiff proxy (#1633)", () => {
  it("forwards TCP traffic for both bridges, releases ports on SIGTERM, and isolates bind failures", async () => {
    const diffHost = (await canBindHost("127.0.0.2")) ? "127.0.0.2" : "127.0.0.1";
    const dir = makeTempDir("podman-entry-dual-");
    const binDir = join(dir, "bin");
    const resultFile = join(dir, "result.json");
    const readyFile = join(dir, "ready");
    mkdirSync(binDir, { recursive: true });

    const dashDaemon = await startMockDaemon("127.0.0.1", "dual-dash");
    const diffDaemon = await startMockDaemon(diffHost, "dual-diff");
    const dashBridge = await startHostPidashBridge(dashDaemon.port, { bind: "127.0.0.1" });
    const diffBridge = await startHostPidiffBridge(diffDaemon.port, { bind: diffHost });
    const containerDashPort = await getFreePort();
    const containerDiffPort = await getFreePort();
    const script = extractEntrypointNodeScript();

    try {
      const stubPi = join(binDir, "pi");
      writeFileSync(
        stubPi,
        `#!/usr/bin/env node\nconst fs = require("node:fs");\n(async () => {\n  const d1 = await fetch("http://127.0.0.1:" + process.env.PI_PIDASH_PORT + "/api/health");\n  const d2 = await fetch("http://127.0.0.1:" + process.env.PI_PIDIFF_PORT + "/api/health");\n  fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ dash: await d1.json(), diff: await d2.json() }));\n  fs.writeFileSync(${JSON.stringify(readyFile)}, "ok");\n  setInterval(() => {}, 1000);\n})().catch((e) => { console.error(e); process.exit(1); });\n`,
      );
      chmodSync(stubPi, 0o755);

      const proc = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`,
          PI_PEER_CNAME: "peer-dual", PI_PEER_PROJECT: "demo", PI_PEER_REAP_GRACE_MS: "500",
          PI_PIDASH_HOST: "127.0.0.1", PI_PIDASH_PORT: String(containerDashPort), PI_PIDASH_BRIDGE_SOCK: dashBridge.socketPath,
          PI_PIDIFF_HOST: "127.0.0.1", PI_PIDIFF_PORT: String(containerDiffPort), PI_PIDIFF_BRIDGE_SOCK: diffBridge.socketPath,
        },
      });
      for (let i = 0; i < 320 && !existsSync(readyFile); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(existsSync(readyFile), true);
      const parsed = JSON.parse(readFileSync(resultFile, "utf8"));
      assert.equal(parsed.dash.tag, "dual-dash");
      assert.equal(parsed.diff.tag, "dual-diff");

      proc.kill("SIGTERM");
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("entrypoint did not exit")), 5000);
        proc.once("exit", () => { clearTimeout(timer); res(); });
      });
      for (const port of [containerDashPort, containerDiffPort]) {
        const check = net.createServer();
        await new Promise<void>((res, rej) => { check.once("error", rej); check.listen(port, "127.0.0.1", () => check.close(() => res())); });
      }

      // Bind failure on PiDash strips only PI_PIDASH_* while preserving PI_PIDIFF_*
      const envOut = join(dir, "pi-env.json");
      const occupier = net.createServer();
      await new Promise<void>((r) => occupier.listen(0, "127.0.0.1", r));
      const occPort = (occupier.address() as net.AddressInfo).port;
      try {
        writeFileSync(stubPi, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ dash: process.env.PI_PIDASH_PORT ?? null, diff: process.env.PI_PIDIFF_PORT ?? null }));\n`);
        const res = spawnSync(process.execPath, ["-e", script], {
          encoding: "utf8", timeout: 10_000,
          env: {
            ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`,
            PI_PEER_CNAME: "peer-df", PI_PEER_PROJECT: "demo",
            PI_PIDASH_HOST: "127.0.0.1", PI_PIDASH_PORT: String(occPort), PI_PIDASH_BRIDGE_SOCK: join(dir, "dash.sock"),
            PI_PIDIFF_HOST: "127.0.0.1", PI_PIDIFF_PORT: String(containerDiffPort), PI_PIDIFF_BRIDGE_SOCK: join(dir, "diff.sock"),
          },
        });
        assert.equal(res.status, 0);
        assert.deepEqual(JSON.parse(readFileSync(envOut, "utf8")), { dash: null, diff: String(containerDiffPort) });
      } finally {
        await new Promise<void>((r) => occupier.close(() => r()));
      }
    } finally {
      dashBridge.close();
      diffBridge.close();
      await dashDaemon.close();
      await diffDaemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Any-subnet & alternate loopback PiDash security invariants (#1633)", () => {
  it("allows same-origin IP literals on 0.0.0.0 and blocks DNS-rebind, cross-origin, and remote settings-set", async () => {
    await withDaemon("0.0.0.0", async (boundPort, httpWithHeaders) => {
      for (const authority of [`192.168.1.50:${boundPort}`, `100.64.12.34:${boundPort}`, `[fd00::42]:${boundPort}`]) {
        const origin = `http://${authority}`;
        assert.equal((await httpWithHeaders("/api/health", { Host: authority, Origin: origin })).status, 200);
        assert.equal((await httpWithHeaders("/api/version", { Host: authority, Origin: origin })).status, 200);
        const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/browser`, { headers: { Host: authority, Origin: origin } });
        await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
        ws.close();
      }

      assert.equal((await httpWithHeaders("/api/health", { Host: `rebind.evil.test:${boundPort}`, Origin: `http://rebind.evil.test:${boundPort}` })).status, 403);
      assert.equal((await httpWithHeaders("/api/version", { Host: `100.64.12.34:${boundPort}`, Origin: `http://100.64.99.99:${boundPort}` })).status, 403);
      assert.equal((await httpWithHeaders("/api/version", { Host: `192.168.1.50:${boundPort}`, Origin: "http://localhost:3000" })).status, 403);

      const wsStatus = await new Promise<number>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/browser`, { headers: { Host: `100.64.12.34:${boundPort}`, Origin: `http://100.64.99.99:${boundPort}` } });
        ws.once("unexpected-response", (_req, r) => res(r.statusCode ?? 0));
        ws.once("open", () => { ws.close(); rej(new Error("expected 403")); });
      });
      assert.equal(wsStatus, 403);
    });

    const sent: string[] = [];
    const ok = handlePidashBrowserMessage({
      ws: { send: (m: string) => sent.push(m) },
      parsed: { type: "pidash-command", sessionId: "s1", command: "settings-set", scope: "global", key: "pidash_bind", value: "0.0.0.0" },
      piClients: new Map([["s1", { ws: { send: () => {} }, session: { sessionId: "s1", active: true } } as any]]),
      watchedSessionId: "s1", remoteAddress: "100.64.12.34", onLog: () => {},
    });
    assert.equal(ok, false);
    assert.equal(JSON.parse(sent[0]).type, "settings-error");
  });

  it("allows same-origin and rejects non-loopback Origin on 127.0.0.2", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) { t.skip("127.0.0.2 not bindable"); return; }
    await withDaemon("127.0.0.2", async (boundPort) => {
      const origin = `http://127.0.0.2:${boundPort}`;
      const okWs = new WebSocket(`ws://127.0.0.2:${boundPort}/ws/browser`, { headers: { Host: `127.0.0.2:${boundPort}`, Origin: origin } });
      await new Promise<void>((res, rej) => { okWs.once("open", () => res()); okWs.once("error", rej); });
      okWs.close();

      const okApi = await fetch(`${origin}/api/version`, { headers: { Origin: origin } });
      assert.equal(okApi.status, 200);
      assert.equal(okApi.headers.get("access-control-allow-origin"), origin);

      assert.equal((await fetch(`${origin}/api/version`, { headers: { Origin: `http://192.168.1.5:${boundPort}` } })).status, 403);
      const wsStatus = await new Promise<number>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.2:${boundPort}/ws/browser`, { headers: { Host: `127.0.0.2:${boundPort}`, Origin: `http://192.168.1.5:${boundPort}` } });
        ws.once("unexpected-response", (_req, r) => res(r.statusCode ?? 0));
        ws.once("open", () => { ws.close(); rej(new Error("expected 403")); });
      });
      assert.equal(wsStatus, 403);
    });
  });
});
