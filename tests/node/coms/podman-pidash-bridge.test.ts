/**
 * Unit tests for Podman peer bind/target resolution, bridge identity guards,
 * and any-subnet PiDash browser exposure (#1633).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import net from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import {
  DEFAULT_PIDASH_HOST,
  DEFAULT_PIDASH_PORT,
  buildPodmanRunArgs,
  resolveHostDaemonBind,
  resolveHostPidashTarget,
  resolveLocalProbeHost as resolveLocalProbeHostMjs,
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
  it("omits retired PiDash UDS bridge mounts/env and passes direct host target", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidashPort: DEFAULT_PIDASH_PORT }));
    assert.ok(args.includes(`PI_PIDASH_HOST=${DEFAULT_PIDASH_HOST}`));
    assert.ok(args.includes(`PI_PIDASH_PORT=${DEFAULT_PIDASH_PORT}`));
    assert.equal(args.some((a) => a.startsWith("PI_PIDASH_BRIDGE_SOCK=")), false);
    assert.equal(args.some((a) => a.includes("/opt/pidash-bridge")), false);
  });

  it("resolves IPv4/IPv6 binds with TS/MJS parity and project > env > global precedence", async () => {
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
        writeFileSync(globalSettings, JSON.stringify({ pi_ws_bind: bind }));
        assert.equal(resolveHostPidashTarget("", { globalSettingsPath: globalSettings, env: {} }).host, expected);
      }

      // Precedence: bind env > global; port project > env > global
      writeFileSync(globalSettings, JSON.stringify({ pi_ws_bind: "192.168.10.20", pidash_port: 19992 }));
      assert.equal(resolveHostDaemonBind("pi_ws_bind", "PI_WS_BIND", { globalSettingsPath: globalSettings, env: { PI_WS_BIND: "100.64.1.2" } }), "100.64.1.2");
      assert.deepEqual(resolveHostPidashTarget(repoDir, { globalSettingsPath: globalSettings, env: { PI_WS_BIND: "0.0.0.0", PI_PIDASH_PORT: "19991" } }), { bind: "0.0.0.0", host: "127.0.0.1", port: 19991 });
      writeFileSync(join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pidash_port: 19993 }));
      assert.deepEqual(resolveHostPidashTarget(repoDir, { globalSettingsPath: globalSettings, env: { PI_PIDASH_PORT: "19991" } }), { bind: "192.168.10.20", host: "192.168.10.20", port: 19993 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Session identity & workspace containment invariants (#1633)", () => {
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
      parsed: { type: "pidash-command", sessionId: "s1", command: "settings-set", scope: "global", key: "pi_ws_bind", value: "0.0.0.0" },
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
