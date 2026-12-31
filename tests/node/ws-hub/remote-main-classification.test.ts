/**
 * Focused integration and unit tests for Issue #2074:
 * - Remote main Pi session classification in `runtime-handler` / `startPiWsServer` + `startPidashServer`
 * - TUI remote-hub status bar integration via `registerWsHub`
 * - Pure status badge & tooltip helpers (`formatRemoteHubStatusBadge`, `buildRemoteHubFooterTooltip`)
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  clearAllSlotTooltips,
} from "../../../extensions/orchestrator/status-bar.ts";
import {
  mintRemoteMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.ts";
import {
  buildRemoteHubFooterTooltip,

} from "../../../extensions/ws-hub/index.ts";
import {
  startPidashServer,
  type PidashServerHandle,
} from "../../../scripts/pidash-server.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import type { WsHubConnectionMeta } from "../../../scripts/ws-hub/hub.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";

const TIMEOUT_MS = 5_000;

const wsServers: PiWsServerHandle[] = [];
const pidashServers: PidashServerHandle[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): {
  machine: RemoteMachineRecord;
  plaintextToken: string;
} {
  const { plaintextToken, tokenHash } = mintRemoteMachineToken();
  return {
    plaintextToken,
    machine: {
      alias: "build-host",
      host: "127.0.0.1",
      port: 22,
      user: "worker",
      backend: "podman",
      maxPeers: 4,
      enabled: true,
      tokenHash,
      createdAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    },
  };
}

function httpJson(
  port: number,
  pathname: string,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method: "GET", agent: false },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          let body: any = null;
          try {
            body = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  messages: any[];
  send: (obj: unknown) => void;
  waitFor: (pred: (msg: any) => boolean, label: string) => Promise<any>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    sockets.push(ws);
    const messages: any[] = [];
    const emitter = new EventEmitter();
    ws.on("message", (data) => {
      const parsed = JSON.parse(String(data));
      messages.push(parsed);
      emitter.emit("msg", parsed);
    });
    const timer = setTimeout(() => reject(new Error(`ws connect timeout: ${url}`)), TIMEOUT_MS);
    timer.unref();
    ws.on("open", () => {
      clearTimeout(timer);
      resolve({
        ws,
        messages,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, label) =>
          new Promise((res, rej) => {
            const existing = messages.find(pred);
            if (existing) {
              res(existing);
              return;
            }
            const t = setTimeout(() => {
              emitter.off("msg", onMsg);
              rej(new Error(`timed out waiting for ${label}`));
            }, TIMEOUT_MS);
            t.unref();
            const onMsg = (msg: any) => {
              if (!pred(msg)) return;
              clearTimeout(t);
              emitter.off("msg", onMsg);
              res(msg);
            };
            emitter.on("msg", onMsg);
          }),
      });
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitUntil(pred: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startStack(wsOpts: StartPiWsServerOptions = {}) {
  const wsServer = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    ...wsOpts,
    machinesOptions: {
      isEnabled: () => true,
      rexHostRegistrySync: false,
      ...wsOpts.machinesOptions,
    },
  });
  wsServers.push(wsServer);

  const pidash = await startPidashServer({
    port: 0,
    bind: "127.0.0.1",
    piWsUrl: `ws://127.0.0.1:${wsServer.port}/ws/client`,
    enableDiscord: false,
    registerSignalHandlers: false,
  });
  pidashServers.push(pidash);
  await pidash.waitForHubReady();

  return { wsServer, pidash };
}

async function registerPeerWithHello(opts: {
  wsServer: PiWsServerHandle;
  peerUrl: string;
  bearerToken?: string;
  peerSid: string;
  runtimeSid: string;
  backend: "native" | "podman";
  supervised: boolean;
  container: boolean;
  cwd?: string;
  extraRegister?: Record<string, unknown>;
}) {
  const headers = opts.bearerToken ? { Authorization: `Bearer ${opts.bearerToken}` } : undefined;
  const conn = await connectWs(opts.peerUrl, headers);
  conn.send({
    type: "hello",
    role: "peer",
    protocolVersion: 1,
    sessionId: opts.peerSid,
    project: "demo",
    cwd: opts.cwd ?? "/srv/workspace/demo",
    backend: opts.backend,
    supervised: opts.supervised,
  });
  await conn.waitFor((m) => m.type === "welcome", `welcome (${opts.peerSid})`);

  conn.send({
    type: "event",
    domain: "runtime",
    event: "pi.frame",
    sessionId: opts.peerSid,
    ts: new Date().toISOString(),
    payload: {
      type: "register",
      sessionId: opts.runtimeSid,
      pid: 4321,
      cwd: opts.cwd ?? "/srv/workspace/demo",
      branch: "main",
      model: "Gemini 4 Neon",
      container: opts.container,
      ...(opts.extraRegister ?? {}),
    },
  });

  await waitUntil(
    () => opts.wsServer.runtimeHandler.getPiClients().has(opts.runtimeSid),
    `runtime session ${opts.runtimeSid}`,
  );
  return conn;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {}
  }
  for (const s of sockets.splice(0)) {
    try {
      s.terminate();
    } catch {}
  }
  for (const p of pidashServers.splice(0)) {
    try {
      await p.stop();
    } catch {}
  }
  for (const w of wsServers.splice(0)) {
    try {
      await w.stop();
    } catch {}
  }
  clearAllSlotTooltips();
  disposeTooltips();
  resetSessionBridge({ all: true });
  setGlobalSettingsPath(null);
  clearSettingsCache();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("runtime-handler remote main session classification (#2074)", () => {
  it("forces container, supervisedPeer, localhostOnly for remote supervised Podman peers", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    const { wsServer, pidash } = await startStack({
      machinesOptions: {
        loadMachines: () => [rec.machine],
      },
    });

    await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      bearerToken: rec.plaintextToken,
      peerSid: "peer-remote-podman-1",
      runtimeSid: "rt-remote-podman-1",
      backend: "podman",
      supervised: true,
      container: false,
    });

    const rtSession = wsServer.runtimeHandler.getPiClients().get("rt-remote-podman-1")?.session;
    assert.ok(rtSession);
    assert.equal(rtSession.remote, true);
    assert.equal(rtSession.machine, "gpu-box");
    assert.equal(rtSession.container, true);
    assert.equal(rtSession.supervisedPeer, true);
    assert.equal(rtSession.localhostOnly, true);

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/sessions");
      return Array.isArray(res.body) && Boolean(res.body.find((s: any) => s.sessionId === "rt-remote-podman-1"));
    }, "supervised podman peer on /api/sessions");

    const statusRes = await httpJson(pidash.port, "/api/status");
    assert.equal(statusRes.body.sessions.remoteMain, 0);
  });

  it("rejects settings-broadcast frames from direct remote main Pi sessions", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const wsServer = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      machinesOptions: {
        isEnabled: () => true,
        rexHostRegistrySync: false,
        loadMachines: () => [rec.machine],
      },
    });
    wsServers.push(wsServer);

    const client = await connectWs(`ws://127.0.0.1:${wsServer.port}/ws/client`);
    await client.waitFor((m) => m.type === "welcome", "client welcome");

    const remoteConn = await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      bearerToken: rec.plaintextToken,
      peerSid: "peer-remote-settings-1",
      runtimeSid: "rt-remote-settings-1",
      backend: "native",
      supervised: false,
      container: false,
    });

    const localConn = await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      peerSid: "peer-local-settings-1",
      runtimeSid: "rt-local-settings-1",
      backend: "native",
      supervised: false,
      container: false,
    });

    remoteConn.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "peer-remote-settings-1",
      ts: new Date().toISOString(),
      payload: {
        type: "settings-broadcast",
        payload: { scope: "global", key: "afk", value: true, origin: "remote-blocked" },
      },
    });

    localConn.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "peer-local-settings-1",
      ts: new Date().toISOString(),
      payload: {
        type: "settings-broadcast",
        payload: { scope: "global", key: "afk", value: false, origin: "local-sentinel" },
      },
    });

    await client.waitFor(
      (m) =>
        m.type === "event" &&
        m.domain === "runtime" &&
        m.event === "runtime.settings_broadcast" &&
        m.payload?.payload?.origin === "local-sentinel",
      "local sentinel settings broadcast",
    );

    const settingsBroadcasts = client.messages.filter(
      (m) => m.type === "event" && m.domain === "runtime" && m.event === "runtime.settings_broadcast",
    );
    assert.equal(settingsBroadcasts.length, 1);
    assert.equal(settingsBroadcasts[0].payload?.payload?.origin, "local-sentinel");
  });
});

describe("runtime-handler session ownership (#2164)", () => {
  const LOCAL: WsHubConnectionMeta = { remoteCaller: false, isLoopback: true };
  const withToken = (tokenId: string) => ({ remoteCaller: false, token: { tokenId } }) as WsHubConnectionMeta;

  function start() {
    const handler = createRuntimeHandler({});
    cleanups.push(() => handler.close!());
    /** Registers `sessionId` from `peer`, and returns the folder the hub now has for session "shared". */
    const register = (peer: string, meta: WsHubConnectionMeta, cwd: string, sessionId = "shared") => {
      handler.onPeerHello!({ sessionId: peer, supervised: Boolean(meta.token) } as any, meta);
      handler.onEvent!(
        { callerRole: "peer", callerSessionId: peer, callerConnId: `conn-${peer}`, remoteCaller: false },
        { type: "event", domain: "runtime", event: "pi.frame", payload: { type: "register", sessionId, pid: 1, cwd }, ts: "" },
      );
      return handler.getPiClients().get("shared")!.session.cwd;
    };
    return { handler, register };
  }

  it("keeps a peer with its own token from taking over a connected session", () => {
    const { handler, register } = start();
    register("host", LOCAL, "/repo");
    assert.equal(register("peer-a", withToken("a"), "/evil"), "/repo");
    handler.onPeerDisconnect!("host");
    assert.equal(register("peer-a", withToken("a"), "/a"), "/a", "free once the owner is gone");
  });

  it("lets the same identity take over, and protects the new owner after the old one moves on", () => {
    const { register } = start();
    register("old", LOCAL, "/repo");
    assert.equal(register("new", LOCAL, "/repo2"), "/repo2");
    register("old", LOCAL, "/elsewhere", "another");
    assert.equal(register("peer-a", withToken("a"), "/evil"), "/repo2");
  });
});

describe("remote-hub status bar pure helpers (#2074)", () => {
  it("sanitizes sensitive URL parts in buildRemoteHubFooterTooltip", () => {
    const cases: Array<[string | null, string]> = [
      [
        "wss://alice:s3cret@hub.example.com:19192/ws/peer?token=leak#frag", // pragma: allowlist secret
        "wss://hub.example.com:19192/ws/peer",
      ],
      [
        "ws://10.0.0.5:19192/ws/peer?auth=secret", // pragma: allowlist secret
        "ws://10.0.0.5:19192/ws/peer",
      ],
      [
        null,
        "unconfigured / invalid",
      ],
    ];

    for (const [url, expectedUrl] of cases) {
      const tip = buildRemoteHubFooterTooltip({
        url,
        host: "hub.example.com",
        connected: Boolean(url),
        state: url ? "connected" : "unavailable",
      });
      assert.equal(tip.title, "Remote WS Hub");
      const joined = tip.lines.join("\n");
      assert.ok(joined.includes(`Hub URL: ${expectedUrl}`), `expected ${expectedUrl} in ${joined}`);
      assert.equal(joined.includes("s3cret"), false);
      assert.equal(joined.includes("alice"), false);
      assert.equal(joined.includes("token=leak"), false);
      assert.equal(joined.includes("auth=secret"), false);
      assert.equal(joined.includes("#frag"), false);
    }
  });
});
