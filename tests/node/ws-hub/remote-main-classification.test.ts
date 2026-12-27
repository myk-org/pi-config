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
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiInputListener, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  SLOTS,
  clearAllSlotTooltips,
  createTwoLineFooterFactory,
  formatExtensionStatusLinesWithSpans,
} from "../../../extensions/orchestrator/status-bar.ts";
import {
  mintRemoteMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.ts";
import {
  buildRemoteHubFooterTooltip,
  formatRemoteHubStatusBadge,
  registerWsHub,
  type RemoteHubStatusInfo,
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

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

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

function setupInteractiveWsHubTestEnv(
  dir: string,
  settings: Record<string, unknown>,
  registerOpts: {
    probeHealthFn?: () => Promise<any>;
  } = {},
) {
  const prevEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_ONESHOT: process.env.PI_ONESHOT,
    PI_WS_REMOTE_URL: process.env.PI_WS_REMOTE_URL,
    PI_WS_REMOTE_TOKEN: process.env.PI_WS_REMOTE_TOKEN,
    PI_WS_HUB_TOKEN: process.env.PI_WS_HUB_TOKEN,
    PI_WS_DISABLE: process.env.PI_WS_DISABLE,
    PI_WS_PORT: process.env.PI_WS_PORT,
    PI_WS_HOST: process.env.PI_WS_HOST,
    PI_WS_LOCKFILE: process.env.PI_WS_LOCKFILE,
  };

  const settingsPath = path.join(dir, "global-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  setGlobalSettingsPath(settingsPath);
  clearSettingsCache();

  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_ONESHOT;
  delete process.env.PI_WS_REMOTE_URL;
  delete process.env.PI_WS_REMOTE_TOKEN;
  delete process.env.PI_WS_HUB_TOKEN;
  delete process.env.PI_WS_DISABLE;
  delete process.env.PI_WS_PORT;
  delete process.env.PI_WS_HOST;
  process.env.PI_WS_LOCKFILE = path.join(dir, "pi-ws.lock");

  const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const statusHistory: Array<{ key: string; value: string | undefined }> = [];
  const currentStatuses = new Map<string, string>();
  const fakePi = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = eventHandlers.get(event) ?? [];
      list.push(fn);
      eventHandlers.set(event, list);
    },
    registerCommand() {},
    sendMessage() {},
    sendUserMessage() {},
    events: {
      on() {},
      emit() {},
    },
  } as any;

  registerWsHub(fakePi, {
    probeHealthFn: registerOpts.probeHealthFn ?? (async () => null),
    spawnDaemonFn: () => {},
    stopProcessFn: () => false,
  });

  const fakeCtx = {
    cwd: dir,
    hasUI: true,
    ui: {
      theme: {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      },
      notify() {},
      setStatus(key: string, value: string | undefined) {
        statusHistory.push({ key, value });
        if (value === undefined) currentStatuses.delete(key);
        else currentStatuses.set(key, value);
      },
    },
    sessionManager: {
      getSessionId: () => "tui-remote-hub-sess",
      getCwd: () => dir,
      getSessionName: () => undefined,
      getLeafId: () => "leaf-1",
      getEntryCount: () => 0,
      getEntries: () => [],
    },
  };

  cleanups.push(() => {
    for (const fn of eventHandlers.get("session_shutdown") ?? []) {
      try {
        fn({}, fakeCtx);
      } catch {}
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  return {
    fakeCtx,
    statusHistory,
    currentStatuses,
    startSession: async () => {
      for (const fn of eventHandlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, fakeCtx);
      }
    },
  };
}

function createFakeTooltipTui(cols = 120, rows = 30) {
  const overlays: Array<{ component: Component; options: OverlayOptions | undefined; hidden: boolean }> = [];
  const listeners = new Set<TuiInputListener>();
  const tui = {
    terminal: { columns: cols, rows },
    requestRender() {},
    addInputListener(fn: TuiInputListener) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    removeInputListener(fn: TuiInputListener) {
      listeners.delete(fn);
    },
    showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
      const rec = { component, options, hidden: false };
      overlays.push(rec);
      return {
        hide() {
          rec.hidden = true;
        },
        setHidden(h: boolean) {
          rec.hidden = h;
        },
        isHidden() {
          return rec.hidden;
        },
        focus() {},
        unfocus() {},
        isFocused() {
          return false;
        },
        getBounds() {
          return undefined;
        },
      };
    },
  } as unknown as TUI;

  return {
    tui,
    latestOverlayText: () => {
      const active = overlays.filter((o) => !o.hidden);
      const last = active[active.length - 1];
      return last ? last.component.render(cols).join("\n") : "";
    },
  };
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
  it("preserves remote main Pi session metadata via remote machine token on /api/sessions", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const { wsServer, pidash } = await startStack({
      machinesOptions: {
        loadMachines: () => [rec.machine],
      },
    });

    await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      bearerToken: rec.plaintextToken,
      peerSid: "peer-remote-main-1",
      runtimeSid: "rt-remote-main-1",
      backend: "native",
      supervised: false,
      container: false,
    });

    const rtSession = wsServer.runtimeHandler.getPiClients().get("rt-remote-main-1")?.session;
    assert.ok(rtSession);
    assert.equal(rtSession.remote, true);
    assert.equal(rtSession.machine, "build-host");
    assert.equal(rtSession.container, false);
    assert.equal("supervisedPeer" in rtSession, false);
    assert.equal("localhostOnly" in rtSession, false);

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/sessions");
      return Array.isArray(res.body) && Boolean(res.body.find((s: any) => s.sessionId === "rt-remote-main-1"));
    }, "direct remote main session on PiDash /api/sessions");

    const sessionsRes = await httpJson(pidash.port, "/api/sessions");
    assert.equal(sessionsRes.status, 200);
    const apiSession = sessionsRes.body.find((s: any) => s.sessionId === "rt-remote-main-1");
    assert.ok(apiSession);
    assert.equal(apiSession.remote, true);
    assert.equal(apiSession.machine, "build-host");
    assert.equal(apiSession.container, false);
    assert.equal(apiSession.supervisedPeer, undefined);
    assert.equal(apiSession.localhostOnly, undefined);

    const hubSessionsRes = await httpJson(wsServer.port, "/api/sessions");
    assert.equal(hubSessionsRes.status, 200);
    assert.ok(hubSessionsRes.body.sessions.find((s: any) => s.sessionId === "peer-remote-main-1"));
  });

  it("increments PiDash /api/status sessions.remoteMain for static-hub-token remote main Pi sessions", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const staticHubToken = `pihub_test_${Date.now()}_static`;
    const { wsServer, pidash } = await startStack({
      machinesOptions: {
        loadMachines: () => [rec.machine],
        loadHubToken: () => staticHubToken,
      },
    });

    await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      bearerToken: staticHubToken,
      peerSid: "peer-static-main-1",
      runtimeSid: "rt-static-main-1",
      backend: "native",
      supervised: false,
      container: false,
    });

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/status");
      return res.body?.sessions?.remoteMain === 1;
    }, "sessions.remoteMain === 1 on /api/status");

    const statusRes = await httpJson(pidash.port, "/api/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.sessions.remoteMain, 1);
    const apiSession = statusRes.body.sessions.sessions.find((s: any) => s.sessionId === "rt-static-main-1");
    assert.ok(apiSession);
    assert.equal(apiSession.remote, true);
    assert.equal(apiSession.machine, "build-host");
    assert.equal(apiSession.container, false);
    assert.equal(apiSession.supervisedPeer, undefined);
    assert.equal(apiSession.localhostOnly, undefined);
  });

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

  it("forces supervisedPeer, localhostOnly while keeping container false for remote supervised native peers", async () => {
    const rec = makeMachine({ alias: "build-box", host: "127.0.0.1", enabled: true });
    const { wsServer, pidash } = await startStack({
      machinesOptions: {
        loadMachines: () => [rec.machine],
      },
    });

    await registerPeerWithHello({
      wsServer,
      peerUrl: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      bearerToken: rec.plaintextToken,
      peerSid: "peer-remote-native-sup-1",
      runtimeSid: "rt-remote-native-sup-1",
      backend: "native",
      supervised: true,
      container: false,
    });

    const rtSession = wsServer.runtimeHandler.getPiClients().get("rt-remote-native-sup-1")?.session;
    assert.ok(rtSession);
    assert.equal(rtSession.remote, true);
    assert.equal(rtSession.machine, "build-box");
    assert.equal(rtSession.container, false);
    assert.equal(rtSession.supervisedPeer, true);
    assert.equal(rtSession.localhostOnly, true);

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/sessions");
      return Array.isArray(res.body) && Boolean(res.body.find((s: any) => s.sessionId === "rt-remote-native-sup-1"));
    }, "supervised native peer on /api/sessions");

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

  it("shows an agent that a session moved to the background, for that session only", () => {
    const { handler, register } = start();
    register("host", LOCAL, "/repo");
    register("other", LOCAL, "/repo", "second");
    const report = (peer: string, action: string, payload: object) => handler.onEvent!(
      { callerRole: "peer", callerSessionId: peer, callerConnId: `conn-${peer}`, remoteCaller: false },
      { type: "event", domain: "runtime", event: "pi.frame", payload: { type: "moved-agent", action, payload: { id: "sync-1", ...payload } }, ts: "" },
    );
    const shared = () => handler.getPiClients().get("shared")!;
    const card = () => shared().viewState.messages.find((message) => /worker/.test(message.text))?.text ?? "";
    report("host", "register", { agent: "worker", task: "t", cwd: "/repo", sessionId: "second" });
    report("host", "event", { event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } } });
    assert.equal(card(), "⏳ worker — repo\nworking");
    assert.equal(shared().session.runningAsyncAgents, 1);

    report("other", "complete", { success: true });
    report("other", "register", { agent: "worker" });
    assert.match(card(), /^⏳/);
    report("host", "complete", { success: true });
    assert.match(card(), /^✅ worker/);
    assert.equal(shared().session.runningAsyncAgents, 0);

    // It ends with the connection of its Pi, and an agent that a worker process reports is not its own.
    report("host", "register", { id: "sync-2", agent: "worker" });
    handler.onEvent!(
      { callerRole: "client", callerConnId: "conn-worker", remoteCaller: false },
      { type: "event", domain: "runtime", event: "async.register", payload: { id: "job-1", agent: "reviewer", sessionId: "shared" }, ts: "" },
    );
    report("host", "complete", { id: "job-1", success: true });
    report("host", "register", { id: "job-1", agent: "worker" });
    handler.onPeerDisconnect!("host");
    assert.deepEqual(handler.getAsyncAgents().map((agent) => `${agent.id} ${agent.agent}`), ["job-1 reviewer"]);
  });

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

describe("TUI remote-hub status bar integration (#2074)", () => {
  it("transitions SLOTS.remoteHub from connecting to connected on welcome in remote_hub_mode", async () => {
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

    const dir = makeTmpDir("pi-ws-remote-slot-");
    const env = setupInteractiveWsHubTestEnv(dir, {
      pi_ws_remote_url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      pi_ws_remote_token: rec.plaintextToken,
    });

    await env.startSession();
    await waitUntil(
      () => env.currentStatuses.get(SLOTS.remoteHub) === "⇄ 127.0.0.1",
      "SLOTS.remoteHub connected badge",
    );

    const remoteHubValues = env.statusHistory
      .filter((entry) => entry.key === SLOTS.remoteHub)
      .map((entry) => entry.value);
    assert.ok(remoteHubValues.includes("⇄ 127.0.0.1…"), `expected connecting badge in ${JSON.stringify(remoteHubValues)}`);
    assert.equal(remoteHubValues[remoteHubValues.length - 1], "⇄ 127.0.0.1");
  });

  it("registers remoteHub footer tooltip in remote_hub_mode", async () => {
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

    const dir = makeTmpDir("pi-ws-remote-tip-");
    const env = setupInteractiveWsHubTestEnv(dir, {
      pi_ws_remote_url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      pi_ws_remote_token: rec.plaintextToken,
    });

    await env.startSession();
    await waitUntil(
      () => env.currentStatuses.get(SLOTS.remoteHub) === "⇄ 127.0.0.1",
      "SLOTS.remoteHub connected badge",
    );

    const statuses = new Map<string, string>([[SLOTS.remoteHub, env.currentStatuses.get(SLOTS.remoteHub)!]]);
    const { spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "…");
    const span = spans.find((s) => s.key === SLOTS.remoteHub);
    assert.ok(span);

    const fake = createFakeTooltipTui(120, 30);
    const footer = createTwoLineFooterFactory({}, env.fakeCtx)(
      fake.tui,
      env.fakeCtx.ui.theme as unknown as Theme,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => statuses,
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      } as any,
    );
    try {
      footer.render(120);
      const hit = (footer as any).handleMouse?.({
        type: "move",
        button: "none",
        x: span.startCol + 1,
        y: 2,
        screenX: span.startCol + 1,
        screenY: 28,
        width: 120,
        height: 30,
        shift: false,
        ctrl: false,
        alt: false,
      } satisfies TuiMouseEvent);
      assert.equal(hit?.handled, true);
      const text = fake.latestOverlayText();
      assert.ok(text.includes("Remote WS Hub"));
      assert.ok(text.includes("connected"));
      assert.ok(text.includes(`ws://127.0.0.1:${wsServer.port}/ws/peer`));
    } finally {
      footer.dispose();
    }
  });

  it("updates SLOTS.remoteHub to offline on disconnect in remote_hub_mode", async () => {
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

    const dir = makeTmpDir("pi-ws-remote-disc-");
    const env = setupInteractiveWsHubTestEnv(dir, {
      pi_ws_remote_url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      pi_ws_remote_token: rec.plaintextToken,
    });

    await env.startSession();
    await waitUntil(
      () => env.currentStatuses.get(SLOTS.remoteHub) === "⇄ 127.0.0.1",
      "SLOTS.remoteHub connected badge",
    );

    await wsServer.stop();
    await waitUntil(
      () => env.currentStatuses.get(SLOTS.remoteHub) === "⇄ 127.0.0.1 (offline)",
      "SLOTS.remoteHub offline badge",
    );
    assert.equal(env.currentStatuses.get(SLOTS.remoteHub), "⇄ 127.0.0.1 (offline)");
  });

  it("leaves SLOTS.remoteHub unset in normal local hub mode", async () => {
    const wsServer = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      machinesOptions: {
        isEnabled: () => true,
        rexHostRegistrySync: false,
      },
    });
    wsServers.push(wsServer);

    const dir = makeTmpDir("pi-ws-local-slot-");
    const env = setupInteractiveWsHubTestEnv(
      dir,
      { pi_ws_port: wsServer.port },
      {
        probeHealthFn: async () => ({
          ok: true,
          serverId: "local-srv",
          port: wsServer.port,
          pid: process.pid,
          bind: "127.0.0.1",
          version: "1.0.0",
          protocolVersion: 1,
        }),
      },
    );

    await env.startSession();
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(env.currentStatuses.has(SLOTS.remoteHub), false);
    assert.equal(
      env.statusHistory.some((entry) => entry.key === SLOTS.remoteHub && typeof entry.value === "string"),
      false,
    );
  });
});

describe("remote-hub status bar pure helpers (#2074)", () => {
  it("formats formatRemoteHubStatusBadge across connection states", () => {
    const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
    const cases: Array<[RemoteHubStatusInfo, string]> = [
      [
        { url: "ws://hub.local:19192/ws/peer", host: "hub.local", connected: true, state: "connected" },
        "<accent>⇄ hub.local</accent>",
      ],
      [
        { url: "ws://hub.local:19192/ws/peer", host: "hub.local", connected: false, state: "connecting" },
        "<warning>⇄ hub.local…</warning>",
      ],
      [
        { url: "ws://hub.local:19192/ws/peer", host: "hub.local", connected: false, state: "disconnected" },
        "<warning>⇄ hub.local (offline)</warning>",
      ],
      [
        { url: null, host: null, connected: false, state: "unavailable" },
        "<error>⇄ remote (!)</error>",
      ],
      [
        { url: "ws://hub.local:19192/ws/peer", host: "", connected: true, state: "connected" },
        "<accent>⇄ remote</accent>",
      ],
    ];

    for (const [info, expected] of cases) {
      assert.equal(formatRemoteHubStatusBadge(info, theme), expected);
    }
  });

  it("truncates long hostnames in formatRemoteHubStatusBadge", () => {
    const longHost = "very-long-remote-hub-hostname.internal.example";
    const badge = formatRemoteHubStatusBadge({
      url: `ws://${longHost}:19192/ws/peer`,
      host: longHost,
      connected: true,
      state: "connected",
    });
    assert.equal(badge, `⇄ ${longHost.slice(0, 23)}…`);
  });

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
