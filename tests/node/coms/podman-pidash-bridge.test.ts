/**
 * Unit tests for #1633: host UDS->TCP bridge for PiDash (`PI_PIDASH_BRIDGE_SOCK`),
 * dynamic bind-aware PiDash & PiDiff host dial targets, dual entrypoint loopback
 * TCP->UDS proxy, and any-subnet PiDash browser exposure.
 * Run with: npx tsx --test tests/node/coms/podman-pidash-bridge.test.ts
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
    cname: "peer-dash",
    project: "demo-proj",
    env: {},
    ...overrides,
  };
}

async function canBindHost(host: string): Promise<boolean> {
  const srv = net.createServer();
  return new Promise((resolvePromise) => {
    srv.once("error", () => {
      try { srv.close(); } catch { /* ignore */ }
      resolvePromise(false);
    });
    srv.listen(0, host, () => {
      srv.close(() => resolvePromise(true));
    });
  });
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  const { port } = addr;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function startMockDaemon(
  host: string,
  tag: string,
): Promise<{
  server: Server;
  piWss: WebSocketServer;
  asyncWss: WebSocketServer;
  browserWss: WebSocketServer;
  port: number;
  seenHosts: string[];
  seenPiHeaders: Array<Record<string, string | string[] | undefined>>;
  close: () => Promise<void>;
}> {
  const seenHosts: string[] = [];
  const seenPiHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server = createServer((req, res) => {
    seenHosts.push(String(req.headers.host || ""));
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", tag, bind: host }));
      return;
    }
    if (req.url === "/api/settings" || req.url === "/api/peers" || req.url === "/api/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ blocked: "should-not-cross-bridge" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const piWss = new WebSocketServer({ noServer: true });
  const asyncWss = new WebSocketServer({ noServer: true });
  const browserWss = new WebSocketServer({ noServer: true });

  piWss.on("connection", (ws) => {
    ws.on("message", (d) => ws.send(`${tag}:pi:${d.toString()}`));
  });
  asyncWss.on("connection", (ws) => {
    ws.on("message", (d) => ws.send(`${tag}:async:${d.toString()}`));
  });
  browserWss.on("connection", (ws) => {
    ws.send("browser-connected");
  });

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
    server,
    piWss,
    asyncWss,
    browserWss,
    port: addr.port,
    seenHosts,
    seenPiHeaders,
    close: async () => {
      for (const wss of [piWss, asyncWss, browserWss]) {
        for (const client of wss.clients) {
          try { client.terminate(); } catch { /* ignore */ }
        }
        await new Promise<void>((r) => wss.close(() => r()));
      }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function startTcpToUdsProxy(socketPath: string): Promise<{ proxy: net.Server; port: number }> {
  const proxy = net.createServer((localSock) => {
    const uds = net.connect(socketPath);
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
  return new Promise((resolvePromise, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      const addr = proxy.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("expected tcp address"));
        return;
      }
      resolvePromise({ proxy, port: addr.port });
    });
  });
}

function sendRawUdsHttp(socketPath: string, rawRequest: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const sock = net.connect(socketPath);
    let out = "";
    sock.setEncoding("utf8");
    sock.on("data", (d) => { out += d; });
    sock.on("end", () => resolvePromise(out));
    sock.on("error", reject);
    sock.write(rawRequest);
  });
}

function extractEntrypointNodeScript(): string {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const src = readFileSync(join(repoRoot, "scripts", "podman-peer-entrypoint.sh"), "utf8");
  const match = /exec node -e '([\s\S]*)'\s*$/.exec(src);
  assert.ok(match, "expected embedded node -e script in scripts/podman-peer-entrypoint.sh");
  return match[1];
}

describe("buildPodmanRunArgs PiDash bridge (#1633)", () => {
  it("exports /opt/pidash-bridge constants and wires mount + 127.0.0.1 host + PI_PIDASH_BRIDGE_SOCK", () => {
    assert.equal(CONTAINER_PIDASH_BRIDGE_DIR, "/opt/pidash-bridge");
    assert.equal(CONTAINER_PIDASH_BRIDGE_SOCK, "/opt/pidash-bridge/bridge.sock");

    const args = buildPodmanRunArgs(
      makeBaseRunOpts({ pidashPort: 19195, pidashBridgeDir: "/tmp/pi-pdash-test" }),
    );
    assert.ok(args.includes(`/tmp/pi-pdash-test:${CONTAINER_PIDASH_BRIDGE_DIR}:rw`));
    assert.ok(args.includes("PI_PIDASH_HOST=127.0.0.1"));
    assert.ok(args.includes("PI_PIDASH_PORT=19195"));
    assert.ok(args.includes(`PI_PIDASH_BRIDGE_SOCK=${CONTAINER_PIDASH_BRIDGE_SOCK}`));
  });

  it("defaults PI_PIDASH_PORT to 19190 when pidashBridgeDir is provided without pidashPort", () => {
    const args = buildPodmanRunArgs(
      makeBaseRunOpts({ pidashBridgeDir: "/tmp/pi-pdash-default" }),
    );
    assert.ok(args.includes(`/tmp/pi-pdash-default:${CONTAINER_PIDASH_BRIDGE_DIR}:rw`));
    assert.ok(args.includes("PI_PIDASH_HOST=127.0.0.1"));
    assert.ok(args.includes(`PI_PIDASH_PORT=${DEFAULT_PIDASH_PORT}`));
    assert.ok(args.includes(`PI_PIDASH_BRIDGE_SOCK=${CONTAINER_PIDASH_BRIDGE_SOCK}`));
  });

  it("falls back to host.containers.internal when no pidashBridgeDir is provided", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts());
    assert.ok(args.includes(`PI_PIDASH_HOST=${DEFAULT_PIDASH_HOST}`));
    assert.equal(args.some((a) => a.startsWith("PI_PIDASH_BRIDGE_SOCK=")), false);
    assert.equal(args.some((a) => a.includes(CONTAINER_PIDASH_BRIDGE_DIR)), false);
  });

  it("rejects pidashBridgeDir containing colons or control chars and falls back cleanly", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidashBridgeDir: "/tmp/bad:dir" }));
    assert.ok(args.includes(`PI_PIDASH_HOST=${DEFAULT_PIDASH_HOST}`));
    assert.equal(args.some((a) => a.startsWith("PI_PIDASH_BRIDGE_SOCK=")), false);
  });

  it("mounts both PiDash and PiDiff bridges simultaneously", () => {
    const args = buildPodmanRunArgs(
      makeBaseRunOpts({
        pidashPort: 19190,
        pidashBridgeDir: "/tmp/pi-pdash-both",
        pidiffPort: 43210,
        pidiffBridgeDir: "/tmp/pi-pd-both",
      }),
    );
    assert.ok(args.includes(`/tmp/pi-pdash-both:${CONTAINER_PIDASH_BRIDGE_DIR}:rw`));
    assert.ok(args.includes(`PI_PIDASH_BRIDGE_SOCK=${CONTAINER_PIDASH_BRIDGE_SOCK}`));
    assert.ok(args.includes("PI_PIDASH_HOST=127.0.0.1"));
    assert.ok(args.includes(`/tmp/pi-pd-both:${CONTAINER_PIDIFF_BRIDGE_DIR}:rw`));
    assert.ok(args.includes(`PI_PIDIFF_BRIDGE_SOCK=${CONTAINER_PIDIFF_BRIDGE_SOCK}`));
    assert.ok(args.includes("PI_PIDIFF_HOST=127.0.0.1"));
  });
});

describe("Dynamic bind-aware host dial target resolution (#1633)", () => {
  it("resolves 127.0.0.1, 0.0.0.0, ::1, ::, and concrete subnet IPv4/IPv6 binds", () => {
    const dir = makeTempDir("podman-bind-res-");
    const settingsPath = join(dir, "pi-config-settings.json");
    try {
      const cases: Array<[string, string]> = [
        ["127.0.0.1", "127.0.0.1"],
        ["0.0.0.0", "127.0.0.1"],
        ["::1", "::1"],
        ["::", "::1"],
        ["127.0.0.2", "127.0.0.2"],
        ["192.168.1.50", "192.168.1.50"],
        ["100.64.12.34", "100.64.12.34"],
        ["10.8.0.5", "10.8.0.5"],
        ["fd00::42", "fd00::42"],
        ["[fd00::42]", "fd00::42"],
        ["fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"],
        ["0000:0000:0000:0000:0000:0000:0000:0001", "::1"],
        ["0000:0000:0000:0000:0000:0000:0000:0000", "::1"],
      ];
      for (const [bind, expectedHost] of cases) {
        assert.equal(resolveLocalProbeHostMjs(bind), resolveLocalProbeHostTs(bind), `TS/MJS parity for bind=${bind}`);
        writeFileSync(settingsPath, JSON.stringify({ pidash_bind: bind, pidiff_bind: bind }));
        const dash = resolveHostPidashTarget("", { globalSettingsPath: settingsPath, env: {} });
        const diff = resolveHostPidiffTarget("", { globalSettingsPath: settingsPath, env: {}, fallbackPort: 41000 });
        assert.equal(dash.host, expectedHost, `pidash bind=${bind}`);
        assert.equal(diff?.host, expectedHost, `pidiff bind=${bind}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves pidash_bind with env over global", () => {
    const dir = makeTempDir("podman-bind-env-over-global-");
    const globalSettings = join(dir, "global.json");
    try {
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20" }));
      assert.equal(
        resolveHostDaemonBind("pidash_bind", "PI_PIDASH_BIND", {
          globalSettingsPath: globalSettings,
          env: { PI_PIDASH_BIND: "100.64.1.2" },
        }),
        "100.64.1.2",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to global pidash_bind when env is unset", () => {
    const dir = makeTempDir("podman-bind-global-fallback-");
    const globalSettings = join(dir, "global.json");
    try {
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20" }));
      assert.equal(
        resolveHostDaemonBind("pidash_bind", "PI_PIDASH_BIND", {
          globalSettingsPath: globalSettings,
          env: {},
        }),
        "192.168.10.20",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves pidash_port with env over global", () => {
    const dir = makeTempDir("podman-port-env-over-global-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20", pidash_port: 19992 }));

      assert.deepEqual(
        resolveHostPidashTarget(repoDir, {
          globalSettingsPath: globalSettings,
          env: { PI_PIDASH_BIND: "0.0.0.0", PI_PIDASH_PORT: "19991" },
        }),
        { bind: "0.0.0.0", host: "127.0.0.1", port: 19991 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves pidash_port with project over env", () => {
    const dir = makeTempDir("podman-port-project-over-env-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    try {
      mkdirSync(join(repoDir, ".pi"), { recursive: true });
      initGitRepo(repoDir);
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20", pidash_port: 19992 }));
      writeFileSync(join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pidash_port: 19993 }));

      assert.deepEqual(
        resolveHostPidashTarget(repoDir, {
          globalSettingsPath: globalSettings,
          env: { PI_PIDASH_PORT: "19991" },
        }),
        { bind: "192.168.10.20", host: "192.168.10.20", port: 19993 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to global pidash_port when project and env are unset", () => {
    const dir = makeTempDir("podman-port-global-fallback-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "192.168.10.20", pidash_port: 19992 }));

      assert.deepEqual(
        resolveHostPidashTarget(repoDir, {
          globalSettingsPath: globalSettings,
          env: {},
        }),
        { bind: "192.168.10.20", host: "192.168.10.20", port: 19992 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers pidiff running on a concrete non-127.0.0.1 bind (127.0.0.2) via resolveHostPidiffPort", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    const dir = makeTempDir("podman-pidiff-bind2-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    const daemon = await startMockDaemon("127.0.0.2", "pidiff-127-2");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      const runDir = join(repoDir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), `${daemon.port}\n`);
      writeFileSync(join(runDir, "pidiff.pid"), `${process.pid}\n`);
      writeFileSync(globalSettings, JSON.stringify({ pidiff_bind: "127.0.0.2" }));

      const resolvedPort = await resolveHostPidiffPort(repoDir, {
        globalSettingsPath: globalSettings,
        env: {},
      });
      assert.equal(resolvedPort, daemon.port);
    } finally {
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host UDS->TCP bridges: forwarding, security, and live rebinds (#1633)", () => {
  it("enforces 0o700 dir / 0o600 bridge.sock perms, forwards /api/health and /ws/pi with host identity headers, rejects /ws/async, /ws/browser and /api/*, and cleans up on close", async () => {
    const wsDir = makeTempDir("podman-pidash-ws-");
    const containerName = "pi-peer-demo-dash-a1b2c3d4";
    const daemon = await startMockDaemon("127.0.0.1", "dash-a");
    const bridge = await startHostPidashBridge(daemon.port, {
      bind: "127.0.0.1",
      containerName,
      workspacePath: wsDir,
    });
    const { proxy, port: proxyPort } = await startTcpToUdsProxy(bridge.socketPath);
    try {
      assert.equal(statSync(bridge.bridgeDir).mode & 0o777, 0o700);
      assert.equal(statSync(bridge.socketPath).mode & 0o777, 0o600);
      assert.ok(bridge.socketPath.endsWith("/bridge.sock"));

      // /api/health allowed
      const healthRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: "ok", tag: "dash-a", bind: "127.0.0.1" });

      // /ws/pi allowed; forged container/workspace headers are stripped and replaced with host-verified values
      const piWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws/pi`, {
        headers: {
          "X-Pi-Pidash-Bridge-Container": "pi-peer-forged-00000000",
          "X-Pi-Pidash-Bridge-Workspace": "b64u:L2ZvcmdlZA",
        },
      });
      const piReply = await new Promise<string>((res, rej) => {
        piWs.once("open", () => piWs.send("hello"));
        piWs.once("message", (d) => res(d.toString()));
        piWs.once("error", rej);
      });
      assert.equal(piReply, "dash-a:pi:hello");
      assert.equal(daemon.seenPiHeaders.length, 1);
      assert.equal(daemon.seenPiHeaders[0]["x-pi-pidash-bridge-container"], containerName);
      assert.equal(
        daemon.seenPiHeaders[0]["x-pi-pidash-bridge-workspace"],
        `b64u:${Buffer.from(realpathSync(wsDir), "utf8").toString("base64url")}`,
      );
      piWs.close();

      // /ws/async rejected with 403 so containers cannot exhaust or pollute host async registry
      const asyncResp = await sendRawUdsHttp(
        bridge.socketPath,
        "GET /ws/async HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      assert.match(asyncResp, /^HTTP\/1\.1 403 Forbidden/);

      // /ws/browser rejected with 403
      const browserResp = await sendRawUdsHttp(
        bridge.socketPath,
        "GET /ws/browser HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      assert.match(browserResp, /^HTTP\/1\.1 403 Forbidden/);

      // /api/settings, /api/peers, /api/sessions, / rejected with 403
      for (const blockedPath of ["/api/settings", "/api/peers", "/api/sessions", "/"]) {
        const resp = await sendRawUdsHttp(
          bridge.socketPath,
          `GET ${blockedPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        );
        assert.match(resp, /^HTTP\/1\.1 403 Forbidden/, `expected 403 for ${blockedPath}`);
      }

      // Pipelined /api/health rejected with 403
      const pipeResp = await sendRawUdsHttp(
        bridge.socketPath,
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n" +
        "GET /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
      );
      assert.match(pipeResp, /^HTTP\/1\.1 403 Forbidden/);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await daemon.close();
      rmSync(wsDir, { recursive: true, force: true });
      assert.equal(existsSync(bridge.bridgeDir), false);
    }
  });

  it("blocks bridged containers from hijacking host sessions, escaping workspace, or downgrading supervisedPeer", () => {
    const sessions = new Map<string, PiClient>();
    const broadcasts: object[] = [];
    const hostWs = { id: "host-ws" };
    const peerWs = { id: "peer-ws" };
    const otherPeerWs = { id: "other-peer-ws" };

    // Register a normal host session first
    const hostClient = registerPidashSession(
      sessions,
      hostWs,
      { type: "register", pid: 100, cwd: "/host/repo", sessionId: "100:/host/repo" },
      (e) => broadcasts.push(e),
    );
    assert.equal(hostClient.bridgeContainerName, undefined);

    const peerIdentity = {
      containerName: "pi-peer-demo-worker-12345678",
      workspacePath: "/sandboxes/pi-peer-demo-worker-12345678/workspace",
    };

    // 1. Bridged container trying to hijack host sessionId -> rejected, host session untouched
    const hijackRes = registerPidashSession(
      sessions,
      peerWs,
      { type: "register", pid: 100, cwd: "/host/repo", sessionId: "100:/host/repo", supervisedPeer: false },
      (e) => broadcasts.push(e),
      { bridgeIdentity: peerIdentity },
    );
    assert.equal(hijackRes, null);
    assert.equal(sessions.get("100:/host/repo")?.ws, hostWs);

    // 2. Bridged container registering with valid workspace cwd but forged host sessionId -> rejected
    const unscopedRes = registerPidashSession(
      sessions,
      peerWs,
      {
        type: "register",
        pid: 100,
        cwd: peerIdentity.workspacePath,
        sessionId: "100:/host/repo",
      },
      (e) => broadcasts.push(e),
      { bridgeIdentity: peerIdentity },
    );
    assert.equal(unscopedRes, null);
    assert.equal(sessions.get("100:/host/repo")?.ws, hostWs);

    // 3. Valid bridged peer registration pins containerName, supervisedPeer=true, localhostOnly=true even if payload sends false
    const peerSessionId = `42:${peerIdentity.workspacePath}`;
    const peerClient = registerPidashSession(
      sessions,
      peerWs,
      {
        type: "register",
        pid: 42,
        cwd: peerIdentity.workspacePath,
        sessionId: peerSessionId,
        supervisedPeer: false,
        localhostOnly: false,
        containerName: "pi-peer-forged-99999999",
      },
      (e) => broadcasts.push(e),
      { bridgeIdentity: peerIdentity },
    );
    assert.ok(peerClient);
    assert.equal(peerClient.bridgeContainerName, peerIdentity.containerName);
    assert.equal(peerClient.session.containerName, peerIdentity.containerName);
    assert.equal(peerClient.session.supervisedPeer, true);
    assert.equal(peerClient.session.localhostOnly, true);

    // 4. Another container cannot take over peerSessionId
    const crossContainer = registerPidashSession(
      sessions,
      otherPeerWs,
      { type: "register", pid: 42, cwd: peerIdentity.workspacePath, sessionId: peerSessionId },
      (e) => broadcasts.push(e),
      { bridgeIdentity: { containerName: "pi-peer-demo-other-87654321" } },
    );
    assert.equal(crossContainer, null);
    assert.equal(sessions.get(peerSessionId)?.ws, peerWs);

    // 5. decodePidashBridgeIdentity rejects non-local senders and malformed headers
    const nonLocal = decodePidashBridgeIdentity(
      {
        headers: { "x-pi-pidash-bridge-container": peerIdentity.containerName },
        socket: { remoteAddress: "192.168.1.99", localAddress: "192.168.1.50" },
      },
      { listenAddress: "192.168.1.50" },
    );
    assert.equal(nonLocal.ok, false);

    const validLocal = decodePidashBridgeIdentity(
      {
        headers: {
          "x-pi-pidash-bridge-container": peerIdentity.containerName,
          "x-pi-pidash-bridge-workspace": `b64u:${Buffer.from(peerIdentity.workspacePath, "utf8").toString("base64url")}`,
        },
        socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
      },
      { listenAddress: "127.0.0.1" },
    );
    assert.deepEqual(validLocal, { ok: true, identity: peerIdentity });
  });

  it("accepts bridged registrations and session_switch cwds under symlinked home ancestors while rejecting symlink escapes", async () => {
    const tmpRoot = makeTempDir("podman-symlink-home-");
    const realHome = join(tmpRoot, "var-home", "user");
    const symHome = join(tmpRoot, "home-link");
    const realWorkspace = join(realHome, ".pi", "sandboxes", "pi-peer-demo-sym-12345678", "workspace");
    const realSubdir = join(realWorkspace, "packages", "app");
    const symWorkspace = join(symHome, ".pi", "sandboxes", "pi-peer-demo-sym-12345678", "workspace");
    const symSubdir = join(symWorkspace, "packages", "app");
    const outsideDir = join(tmpRoot, "outside-secret");
    const escapeLink = join(realWorkspace, "escape-link");
    const containerName = "pi-peer-demo-sym-12345678";

    mkdirSync(realSubdir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(realHome, symHome);
    symlinkSync(outsideDir, escapeLink);

    const daemon = await startMockDaemon("127.0.0.1", "sym-dash");
    const bridge = await startHostPidashBridge(daemon.port, {
      bind: "127.0.0.1",
      containerName,
      workspacePath: symWorkspace,
    });
    const { proxy, port: proxyPort } = await startTcpToUdsProxy(bridge.socketPath);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws/pi`);
      await new Promise<void>((res, rej) => {
        ws.once("open", () => res());
        ws.once("error", rej);
      });
      ws.close();

      assert.equal(daemon.seenPiHeaders.length, 1);
      const decoded = decodePidashBridgeIdentity(
        {
          headers: daemon.seenPiHeaders[0],
          socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
        },
        { listenAddress: "127.0.0.1" },
      );
      assert.equal(decoded.ok, true);
      assert.ok(decoded.ok && decoded.identity);
      assert.equal(decoded.identity.workspacePath, realpathSync(realWorkspace));

      // Container reports unresolved symlink path as cwd and sessionId — must be accepted
      const sessions = new Map<string, PiClient>();
      const registered = registerPidashSession(
        sessions,
        { id: "sym-ws" },
        {
          type: "register",
          pid: 77,
          cwd: symWorkspace,
          sessionId: `77:${symWorkspace}`,
        },
        () => {},
        { bridgeIdentity: decoded.identity },
      );
      assert.ok(registered);
      assert.equal(registered.session.containerName, containerName);
      assert.equal(registered.session.supervisedPeer, true);

      // Subdirectory under symlinked ancestor is also accepted for session_switch
      assert.equal(isCwdWithinBridgeWorkspace(symSubdir, decoded.identity.workspacePath!), true);

      // Symlink inside workspace pointing outside workspace MUST be rejected
      assert.equal(isCwdWithinBridgeWorkspace(escapeLink, decoded.identity.workspacePath!), false);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await daemon.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("matches expanded IPv6 bind spellings against compressed OS socket addresses in isLocalHostClient", () => {
    assert.equal(normalizeIpAddress("fd00:0000:0000:0000:0000:0000:0000:0042"), "fd00::42");
    assert.equal(normalizeIpAddress("2001:0db8:0000:0000::0001"), "2001:db8::1");
    assert.equal(normalizeIpAddress("0000:0000:0000:0000:0000:0000:0000:0001"), "::1");
    assert.equal(normalizeIpAddress("::ffff:7f00:0001"), "127.0.0.1");

    // Same-host worker connecting to expanded IPv6 listenAddress -> accepted
    assert.equal(
      isLocalHostClient("fd00::42", "fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"),
      true,
    );
    assert.equal(
      isLocalHostClient("2001:db8::1", "[2001:0db8:0000:0000::0001]", "2001:db8::1"),
      true,
    );
    // Remote IPv6 peer -> still rejected
    assert.equal(
      isLocalHostClient("fd00::99", "fd00:0000:0000:0000:0000:0000:0000:0042", "fd00::42"),
      false,
    );
  });

  it("survives live host pidash_bind and pidash_port rebinds (127.0.0.1 -> 127.0.0.2) without restarting the bridge", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    const dir = makeTempDir("podman-pidash-rebind-");
    const globalSettings = join(dir, "global.json");
    const daemonA = await startMockDaemon("127.0.0.1", "before-rebind");
    const daemonB = await startMockDaemon("127.0.0.2", "after-rebind");
    writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "127.0.0.1", pidash_port: daemonA.port }));

    const bridge = await startHostPidashBridge(daemonA.port, {
      globalSettingsPath: globalSettings,
      env: {},
    });
    const { proxy, port: proxyPort } = await startTcpToUdsProxy(bridge.socketPath);
    try {
      const res1 = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(res1.status, 200);
      assert.deepEqual(await res1.json(), { status: "ok", tag: "before-rebind", bind: "127.0.0.1" });

      // Simulate live pidash_bind + pidash_port change on host without restarting container or bridge
      writeFileSync(globalSettings, JSON.stringify({ pidash_bind: "127.0.0.2", pidash_port: daemonB.port }));

      const res2 = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(res2.status, 200);
      assert.deepEqual(await res2.json(), { status: "ok", tag: "after-rebind", bind: "127.0.0.2" });
      assert.ok(daemonB.seenHosts.includes(`127.0.0.2:${daemonB.port}`));

      // WebSocket /ws/pi also routes to newly rebound daemonB
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/ws/pi`);
      const reply = await new Promise<string>((res, rej) => {
        ws.once("open", () => ws.send("rebound"));
        ws.once("message", (d) => res(d.toString()));
        ws.once("error", rej);
      });
      assert.equal(reply, "after-rebind:pi:rebound");
      ws.close();
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await daemonA.close();
      await daemonB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("survives live host pidiff_bind and pidiff.port rebinds (127.0.0.1 -> 127.0.0.2) without restarting the bridge", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    const dir = makeTempDir("podman-pidiff-rebind-");
    const repoDir = join(dir, "repo");
    const globalSettings = join(dir, "global.json");
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const runDir = join(repoDir, ".pi", "run");
    mkdirSync(runDir, { recursive: true });

    const daemonA = await startMockDaemon("127.0.0.1", "diff-before");
    const daemonB = await startMockDaemon("127.0.0.2", "diff-after");
    writeFileSync(join(runDir, "pidiff.port"), `${daemonA.port}\n`);
    writeFileSync(join(runDir, "pidiff.pid"), `${process.pid}\n`);
    writeFileSync(globalSettings, JSON.stringify({ pidiff_bind: "127.0.0.1" }));

    const bridge = await startHostPidiffBridge(daemonA.port, {
      sourceCwd: repoDir,
      globalSettingsPath: globalSettings,
      env: {},
    });
    const { proxy, port: proxyPort } = await startTcpToUdsProxy(bridge.socketPath);
    try {
      const res1 = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(res1.status, 200);
      assert.deepEqual(await res1.json(), { status: "ok", tag: "diff-before", bind: "127.0.0.1" });

      // Simulate live pidiff_bind + port restart on host
      writeFileSync(join(runDir, "pidiff.port"), `${daemonB.port}\n`);
      writeFileSync(globalSettings, JSON.stringify({ pidiff_bind: "127.0.0.2" }));

      const res2 = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
      assert.equal(res2.status, 200);
      assert.deepEqual(await res2.json(), { status: "ok", tag: "diff-after", bind: "127.0.0.2" });
      assert.ok(daemonB.seenHosts.includes(`127.0.0.2:${daemonB.port}`));
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      bridge.close();
      await daemonA.close();
      await daemonB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("podman-peer-entrypoint dual PiDash + PiDiff loopback TCP->UDS proxy (#1633)", () => {
  it("forwards real TCP traffic for BOTH PiDash (127.0.0.1) and PiDiff (127.0.0.2) and releases ports on SIGTERM", async (t) => {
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

    try {
      const stubPi = join(binDir, "pi");
      writeFileSync(
        stubPi,
        `#!/usr/bin/env node\n` +
        `const fs = require("node:fs");\n` +
        `(async () => {\n` +
        `  const dashRes = await fetch("http://127.0.0.1:" + process.env.PI_PIDASH_PORT + "/api/health");\n` +
        `  const diffRes = await fetch("http://127.0.0.1:" + process.env.PI_PIDIFF_PORT + "/api/health");\n` +
        `  const out = {\n` +
        `    dashStatus: dashRes.status,\n` +
        `    dashBody: await dashRes.json(),\n` +
        `    diffStatus: diffRes.status,\n` +
        `    diffBody: await diffRes.json(),\n` +
        `  };\n` +
        `  fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(out));\n` +
        `  fs.writeFileSync(${JSON.stringify(readyFile)}, "ok");\n` +
        `  setInterval(() => {}, 1000);\n` +
        `})().catch((e) => { console.error(e); process.exit(1); });\n`,
      );
      chmodSync(stubPi, 0o755);

      const script = extractEntrypointNodeScript();
      const proc = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          PI_PEER_CNAME: "peer-dual",
          PI_PEER_PROJECT: "demo",
          PI_PEER_REAP_GRACE_MS: "500",
          PI_PIDASH_HOST: "127.0.0.1",
          PI_PIDASH_PORT: String(containerDashPort),
          PI_PIDASH_BRIDGE_SOCK: dashBridge.socketPath,
          PI_PIDIFF_HOST: "127.0.0.1",
          PI_PIDIFF_PORT: String(containerDiffPort),
          PI_PIDIFF_BRIDGE_SOCK: diffBridge.socketPath,
        },
      });

      const deadline = Date.now() + 8000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(existsSync(readyFile), true, "stub pi did not complete dual bridge probes");

      const parsed = JSON.parse(readFileSync(resultFile, "utf8"));
      assert.equal(parsed.dashStatus, 200);
      assert.deepEqual(parsed.dashBody, { status: "ok", tag: "dual-dash", bind: "127.0.0.1" });
      assert.equal(parsed.diffStatus, 200);
      assert.deepEqual(parsed.diffBody, { status: "ok", tag: "dual-diff", bind: diffHost });

      // SIGTERM must tear down stub pi AND close both loopback proxy servers cleanly
      proc.kill("SIGTERM");
      await new Promise<void>((resolvePromise, reject) => {
        const timer = setTimeout(() => reject(new Error("entrypoint did not exit on SIGTERM")), 5000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });

      // Verify both container loopback proxy ports were released
      for (const port of [containerDashPort, containerDiffPort]) {
        const check = net.createServer();
        await new Promise<void>((res, rej) => {
          check.once("error", rej);
          check.listen(port, "127.0.0.1", () => check.close(() => res()));
        });
      }
    } finally {
      dashBridge.close();
      diffBridge.close();
      await dashDaemon.close();
      await diffDaemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
    if (diffHost !== "127.0.0.2") {
      t.diagnostic("127.0.0.2 unavailable; verified dual proxy against 127.0.0.1");
    }
  });

  it("strips only PI_PIDASH_* vars if PiDash loopback bind fails while keeping PI_PIDIFF_* active", async () => {
    const dir = makeTempDir("podman-entry-dashfail-");
    const binDir = join(dir, "bin");
    const envOut = join(dir, "pi-env.json");
    const occupier = net.createServer();
    const diffPort = await getFreePort();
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
        `  dashHost: process.env.PI_PIDASH_HOST ?? null,\n` +
        `  dashPort: process.env.PI_PIDASH_PORT ?? null,\n` +
        `  dashSock: process.env.PI_PIDASH_BRIDGE_SOCK ?? null,\n` +
        `  diffHost: process.env.PI_PIDIFF_HOST ?? null,\n` +
        `  diffPort: process.env.PI_PIDIFF_PORT ?? null,\n` +
        `  diffSock: process.env.PI_PIDIFF_BRIDGE_SOCK ?? null,\n` +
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
          PI_PEER_CNAME: "peer-dashfail",
          PI_PEER_PROJECT: "demo",
          PI_PIDASH_HOST: "127.0.0.1",
          PI_PIDASH_PORT: String(occAddr.port),
          PI_PIDASH_BRIDGE_SOCK: join(dir, "dash.sock"),
          PI_PIDIFF_HOST: "127.0.0.1",
          PI_PIDIFF_PORT: String(diffPort),
          PI_PIDIFF_BRIDGE_SOCK: join(dir, "diff.sock"),
        },
      });
      assert.equal(res.status, 0);
      assert.deepEqual(JSON.parse(readFileSync(envOut, "utf8")), {
        dashHost: null,
        dashPort: null,
        dashSock: null,
        diffHost: "127.0.0.1",
        diffPort: String(diffPort),
        diffSock: join(dir, "diff.sock"),
      });
    } finally {
      await new Promise<void>((r) => occupier.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Any-subnet PiDash browser exposure & loopback security invariants (#1633)", () => {
  async function withSubnetDaemon(
    fn: (
      boundPort: number,
      httpWithHeaders: (pathName: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>,
    ) => Promise<void>,
  ): Promise<void> {
    const uiDir = makeTempDir("pidash-subnet-ui-");
    writeFileSync(join(uiDir, "index.html"), "<!doctype html><html><body>pidash-ok</body></html>");

    let boundPort = 0;
    const apiRouter = createPidashApiRouter({
      getPort: () => boundPort,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getSyncAgents: () => [],
      getStartupError: () => null,
    });

    const daemon = createDaemonServer({
      port: 0,
      uiDir,
      uiName: "pidash-ui",
      log: () => {},
      listenAddress: "0.0.0.0",
      extraApiRoutes: apiRouter,
      onPiMessage: () => {},
      onPiClose: () => {},
    });

    await new Promise<void>((resolvePromise) => {
      daemon.server.listen(0, "0.0.0.0", () => {
        const addr = daemon.server.address();
        assert.ok(addr && typeof addr !== "string");
        boundPort = addr.port;
        resolvePromise();
      });
    });

    const httpWithHeaders = (pathName: string, headers: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolvePromise, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: boundPort, path: pathName, headers },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (d) => { body += d; });
            res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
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

  it("accepts HTTP and /ws/browser across arbitrary subnets on 0.0.0.0", async () => {
    await withSubnetDaemon(async (boundPort, httpWithHeaders) => {
      const subnetAuthorities = [
        `192.168.1.50:${boundPort}`,
        `100.64.12.34:${boundPort}`,
        `10.8.0.5:${boundPort}`,
        `203.0.113.9:${boundPort}`,
        `[fd00::42]:${boundPort}`,
      ];
      for (const authority of subnetAuthorities) {
        const origin = `http://${authority}`;
        const httpRes = await httpWithHeaders("/api/health", { Host: authority, Origin: origin });
        assert.equal(httpRes.status, 200, `expected HTTP 200 for ${authority}`);

        const uiRes = await httpWithHeaders("/", { Host: authority, Origin: origin });
        assert.equal(uiRes.status, 200, `expected UI 200 for ${authority}`);

        const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/browser`, {
          headers: { Host: authority, Origin: origin },
        });
        await new Promise<void>((res, rej) => {
          ws.once("open", () => res());
          ws.once("error", rej);
        });
        ws.close();
      }
    });
  });

  it("serves read-only /api/version for same-origin IP literals on 0.0.0.0", async () => {
    await withSubnetDaemon(async (boundPort, httpWithHeaders) => {
      for (const authority of [
        `192.168.1.50:${boundPort}`,
        `100.64.12.34:${boundPort}`,
        `203.0.113.9:${boundPort}`,
        `[fd00::42]:${boundPort}`,
      ]) {
        const apiRes = await httpWithHeaders("/api/version", { Host: authority, Origin: `http://${authority}` });
        assert.equal(apiRes.status, 200, `expected /api/version 200 for same-origin ${authority}`);
      }
    });
  });

  it("rejects DNS-rebinding Host, cross-origin Origin, and localhost Origin on LAN Host", async () => {
    await withSubnetDaemon(async (boundPort, httpWithHeaders) => {
      const evilHttp = await httpWithHeaders("/api/health", {
        Host: `rebind.evil.test:${boundPort}`,
        Origin: `http://rebind.evil.test:${boundPort}`,
      });
      assert.equal(evilHttp.status, 403);

      const evilApi = await httpWithHeaders("/api/version", {
        Host: `rebind.evil.test:${boundPort}`,
        Origin: `http://rebind.evil.test:${boundPort}`,
      });
      assert.equal(evilApi.status, 403);

      const crossOriginApi = await httpWithHeaders("/api/version", {
        Host: `100.64.12.34:${boundPort}`,
        Origin: `http://100.64.99.99:${boundPort}`,
      });
      assert.equal(crossOriginApi.status, 403);

      const localhostOriginApi = await httpWithHeaders("/api/version", {
        Host: `192.168.1.50:${boundPort}`,
        Origin: "http://localhost:3000",
      });
      assert.equal(localhostOriginApi.status, 403);

      const crossOriginErr = await new Promise<number>((resolvePromise, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws/browser`, {
          headers: { Host: `100.64.12.34:${boundPort}`, Origin: `http://100.64.99.99:${boundPort}` },
        });
        ws.once("unexpected-response", (_req, res) => resolvePromise(res.statusCode ?? 0));
        ws.once("open", () => { ws.close(); reject(new Error("expected 403 on cross-origin")); });
      });
      assert.equal(crossOriginErr, 403);
    });
  });

  it("blocks non-loopback browser settings-set commands", () => {
    const sent: string[] = [];
    const ok = handlePidashBrowserMessage({
      ws: { send: (m: string) => sent.push(m) },
      parsed: { type: "pidash-command", sessionId: "s1", command: "settings-set", scope: "global", key: "pidash_bind", value: "0.0.0.0" },
      piClients: new Map([["s1", { ws: { send: () => {} }, session: { sessionId: "s1", active: true } } as any]]),
      watchedSessionId: "s1",
      remoteAddress: "100.64.12.34",
      onLog: () => {},
    });
    assert.equal(ok, false);
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0]).type, "settings-error");
  });
});

describe("Alternate loopback bind (127.0.0.2) (#1633)", () => {
  async function withLoopback2Daemon(fn: (port: number) => Promise<void>): Promise<void> {
    const uiDir = makeTempDir("pidash-loop2-ui-");
    writeFileSync(join(uiDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
    let boundPort = 0;
    const apiRouter = createPidashApiRouter({
      getPort: () => boundPort,
      getBind: () => "127.0.0.2",
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getSyncAgents: () => [],
      getStartupError: () => null,
      readPodmanBuildStatus: () => ({ state: "idle", targetTag: null, logPath: "" }),
      defaultCwd: uiDir,
    });
    const daemon = createDaemonServer({
      port: 0,
      uiDir,
      uiName: "pidash-ui",
      log: () => {},
      listenAddress: "127.0.0.2",
      extraApiRoutes: apiRouter,
      onPiMessage: () => {},
      onPiClose: () => {},
    });
    await new Promise<void>((resolvePromise) => {
      daemon.server.listen(0, "127.0.0.2", () => {
        const addr = daemon.server.address();
        assert.ok(addr && typeof addr !== "string");
        boundPort = addr.port;
        resolvePromise();
      });
    });
    try {
      await fn(boundPort);
    } finally {
      await new Promise<void>((r) => daemon.browserWss.close(() => r()));
      await new Promise<void>((r) => daemon.piWss.close(() => r()));
      await new Promise<void>((r) => daemon.server.close(() => r()));
      rmSync(uiDir, { recursive: true, force: true });
    }
  }

  it("accepts same-origin /ws/browser upgrades on 127.0.0.2", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    await withLoopback2Daemon(async (boundPort) => {
      const okWs = new WebSocket(`ws://127.0.0.2:${boundPort}/ws/browser`, {
        headers: { Host: `127.0.0.2:${boundPort}`, Origin: `http://127.0.0.2:${boundPort}` },
      });
      await new Promise<void>((res, rej) => {
        okWs.once("open", () => res());
        okWs.once("error", rej);
      });
      okWs.close();
    });
  });

  it("serves same-origin /api/podman-build-status and /api/version with loopback CORS on 127.0.0.2", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    await withLoopback2Daemon(async (boundPort) => {
      for (const apiPath of ["/api/podman-build-status", "/api/version"]) {
        const apiRes = await fetch(`http://127.0.0.2:${boundPort}${apiPath}`, {
          headers: { Origin: `http://127.0.0.2:${boundPort}` },
        });
        assert.equal(apiRes.status, 200, `expected 200 for ${apiPath} on 127.0.0.2`);
        assert.equal(apiRes.headers.get("access-control-allow-origin"), `http://127.0.0.2:${boundPort}`);
      }
    });
  });

  it("rejects non-loopback Origin headers on /api/version when bound to 127.0.0.2", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    await withLoopback2Daemon(async (boundPort) => {
      const badApiRes = await fetch(`http://127.0.0.2:${boundPort}/api/version`, {
        headers: { Origin: `http://192.168.1.5:${boundPort}` },
      });
      assert.equal(badApiRes.status, 403);
    });
  });

  it("rejects non-loopback Origin headers on /ws/browser upgrades when bound to 127.0.0.2", async (t) => {
    if (!(await canBindHost("127.0.0.2"))) {
      t.skip("127.0.0.2 not bindable on this host");
      return;
    }
    await withLoopback2Daemon(async (boundPort) => {
      for (const badOrigin of [`http://192.168.1.5:${boundPort}`, `http://evil.example:${boundPort}`]) {
        const status = await new Promise<number>((resolvePromise, reject) => {
          const ws = new WebSocket(`ws://127.0.0.2:${boundPort}/ws/browser`, {
            headers: { Host: `127.0.0.2:${boundPort}`, Origin: badOrigin },
          });
          ws.once("unexpected-response", (_req, res) => resolvePromise(res.statusCode ?? 0));
          ws.once("open", () => { ws.close(); reject(new Error(`expected 403 for ${badOrigin}`)); });
        });
        assert.equal(status, 403, `expected 403 for ${badOrigin}`);
      }
    });
  });
});
