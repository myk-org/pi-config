/**
 * Single-behavior integration tests for `session.reload` + `POST /api/reload` (#1897).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import { buildPodmanRunArgs } from "../../../scripts/podman-peer-image.mjs";
import {
  createWsHubTokenLifecycle,
  runPodmanReloadCycle,
} from "../../../scripts/coms-peer-supervisor.mjs";
import {
  handlePidashBrowserSessionReload,
  SUBAGENT_READ_ONLY_REASON,
} from "../../../scripts/pidash-session-state.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { WS_HUB_PEER_RELOAD_EXIT_CODE } from "../../../extensions/shared/ws-hub-protocol.ts";
import {
  publishWorkloadSources,
  publishWsHubClient,
  resetSessionBridge,
  type WorkloadAgent,
} from "../../../extensions/shared/session-bridge.ts";
import {
  clearLogLevelCache,
  getPiLogPath,
  setGlobalSessionId,
} from "../../../extensions/shared/file-logger.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { isolatedChildEnv, withIsolatedHome } from "../helpers/isolated-env.ts";

const servers: PiWsServerHandle[] = [];
const clients: WsHubClient[] = [];
const rawSockets: WebSocket[] = [];
const tmpDirs: string[] = [];
const childProcs: ReturnType<typeof spawn>[] = [];
const envCleanups: Array<() => void> = [];

function withSavedEnv(overrides: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  envCleanups.push(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHttpOk(port: number, pathname: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpJson(port, "GET", pathname);
      if (res.status === 200) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`Timed out waiting for http://127.0.0.1:${port}${pathname}`);
}

async function startHub(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    comsQueuePath: null,
    ...opts,
  });
  servers.push(handle);
  return handle;
}

async function connectPeerClient(
  port: number,
  hello: {
    sessionId: string;
    project: string;
    cwd: string;
    cname?: string;
    supervised?: boolean;
    subagentChild?: boolean;
    machine?: string;
  },
  opts: { token?: string } = {},
): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    hello,
    token: opts.token,
    reconnect: false,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("peer welcome timeout")), 4000);
    client.onWelcome(() => {
      clearTimeout(t);
      resolve();
    });
    client.connect();
  });
  return client;
}

async function connectClient(port: number): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/client`,
    reconnect: false,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("client welcome timeout")), 4000);
    client.onWelcome(() => {
      clearTimeout(t);
      resolve();
    });
    client.connect();
  });
  return client;
}

function httpJson(
  port: number,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (payload !== null && !hasContentType) headers["Content-Type"] = "application/json";
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method, headers, agent: false },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (raw += chunk));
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
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: any) => any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ message: any; opts?: any }> = [];
  const sentUserMessages: Array<{ content: string; opts?: any }> = [];
  const bus = new Map<string, Array<(data: unknown) => void>>();

  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: any) => any }) {
      commands.set(name, spec.handler);
    },
    registerTool(spec: any) {
      tools.set(spec.name, spec);
    },
    registerFlag() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools() {
      return Array.from(tools.values());
    },
    getActiveTools() {
      return Array.from(tools.keys());
    },
    setActiveTools() {},
    sendMessage(message: any, opts?: any) {
      sentMessages.push({ message, opts });
    },
    sendUserMessage(content: string, opts?: any) {
      sentUserMessages.push({ content, opts });
    },
    events: {
      on(ev: string, fn: (data: unknown) => void) {
        const list = bus.get(ev) ?? [];
        list.push(fn);
        bus.set(ev, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        };
      },
      emit(ev: string, data: unknown) {
        for (const fn of bus.get(ev) ?? []) fn(data);
      },
    },
  };

  return {
    pi,
    commands,
    tools,
    sentMessages,
    sentUserMessages,
    async emit(event: string, evObj: any, ctx?: any) {
      let lastResult: any;
      for (const fn of handlers.get(event) ?? []) {
        const res = await fn(evObj, ctx);
        if (res !== undefined) lastResult = res;
      }
      return lastResult;
    },
  };
}

afterEach(async () => {
  const noticeMap = (globalThis as Record<symbol, unknown>)[Symbol.for("pi.wsHub.reloadNotice")];
  if (noticeMap instanceof Map) noticeMap.clear();
  for (const fn of envCleanups.splice(0).reverse()) fn();
  for (const proc of childProcs.splice(0)) {
    try { proc.kill("SIGKILL"); } catch {}
  }
  for (const ws of rawSockets.splice(0)) {
    try { ws.close(); } catch {}
  }
  for (const c of clients.splice(0)) {
    try { c.close(); } catch {}
  }
  for (const s of servers.splice(0)) {
    try { await s.stop(); } catch {}
  }
  resetSessionBridge({ all: true });
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("pi-ws-server session.reload (#1897)", () => {
  it("POST /api/reload rejects invalid Host header with 403", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Host: "evil.example.com" },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("POST /api/reload rejects unauthenticated non-loopback request with 401", async () => {
    const hub = await startHub({ isLocalClient: () => false });
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "alpha" },
    });
    assert.equal(res.status, 401);
  });

  it("POST /api/reload rejects disallowed Origin header with 403", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Origin: "https://evil.example.com" },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("POST /api/reload rejects text/plain CSRF POST with 415", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ name: "alpha" }),
    });
    assert.equal(res.status, 415);
  });

  it("POST /api/reload rejects peer-role bearer token with 403", async () => {
    const hub = await startHub();
    const peerToken = hub.tokenStore.mint({ role: "peer", label: "podman:alpha@proj-a" });
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Authorization: `Bearer ${peerToken.token}` },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 403);
  });

  it("POST /api/reload allows client-role bearer token from non-loopback caller", async () => {
    const hub = await startHub({ isLocalClient: () => false });
    const peerToken = hub.tokenStore.mint({ role: "peer", label: "alpha-peer" });
    const peer = await connectPeerClient(
      hub.port,
      {
        sessionId: "sess-client-tok-1",
        project: "proj-a",
        cwd: "/tmp/proj-a",
        cname: "alpha",
        supervised: true,
      },
      { token: peerToken.token },
    );
    peer.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: false,
      mode: "supervisor-restart",
    }));
    const clientToken = hub.tokenStore.mint({ role: "client", label: "remote-ui" });
    const res = await httpJson(hub.port, "POST", "/api/reload", {
      headers: { Authorization: `Bearer ${clientToken.token}` },
      body: { name: "alpha" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].reloaded, true);
  });

  it("session.reload RPC rejects token-authenticated peer callers with forbidden", async () => {
    const hub = await startHub();
    const hostPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-host-1",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "host",
    });
    let hostReloaded = false;
    hostPeer.handleRpc("session", "reload", async () => {
      hostReloaded = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const peerToken = hub.tokenStore.mint({ role: "peer", label: "sandbox", machine: "box-1" });
    const sandboxPeer = await connectPeerClient(
      hub.port,
      {
        sessionId: "sess-sandbox-1",
        project: "proj-a",
        cwd: "/workspace",
        cname: "sandbox",
        machine: "box-1",
      },
      { token: peerToken.token },
    );

    await assert.rejects(
      () => sandboxPeer.rpc("session", "reload", { sessionId: "sess-host-1", force: true }),
      (err: any) => err?.code === "forbidden",
    );
    await assert.rejects(
      () => sandboxPeer.rpc("session", "reload", { force: true }, { targetSessionId: "sess-host-1" }),
      (err: any) => err?.code === "forbidden",
    );
    assert.equal(hostReloaded, false);
  });

  it("session.reload RPC rejects supervised peer callers with forbidden", async () => {
    const hub = await startHub();
    const hostPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-host-2",
      project: "proj-a",
      cwd: "/tmp/proj-a",
    });
    let hostReloaded = false;
    hostPeer.handleRpc("session", "reload", async () => {
      hostReloaded = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const supervisedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-supervised-caller",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker",
      supervised: true,
    });

    await assert.rejects(
      () => supervisedPeer.rpc("session", "reload", { sessionId: "sess-host-2" }),
      (err: any) => err?.code === "forbidden",
    );
    assert.equal(hostReloaded, false);
  });

  it("reloadSessions enforces project alongside sessionId", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-proj-check",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "alpha",
      supervised: true,
    });
    let called = 0;
    peer.handleRpc("session", "reload", async () => {
      called += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const wrongProj = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-proj-check",
      project: "proj-b",
    });
    assert.equal(wrongProj.results.length, 0);
    assert.equal(called, 0);

    const rightProj = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-proj-check",
      project: "proj-a",
    });
    assert.equal(rightProj.results.length, 1);
    assert.equal(rightProj.results[0].reloaded, true);
    assert.equal(called, 1);
  });

  it("reloadSessions skips subagentChild sessions when reloading with all: true or project selector", async () => {
    const hub = await startHub();
    const regularPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-regular-1",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      cname: "alpha",
      supervised: true,
    });
    const childPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-child-1",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      cname: "child-worker",
      subagentChild: true,
    });

    let regularCalls = 0;
    let childCalls = 0;
    regularPeer.handleRpc("session", "reload", async () => {
      regularCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    childPeer.handleRpc("session", "reload", async () => {
      childCalls += 1;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const byAll = await hub.sessionsHandler.reloadSessions({ all: true });
    assert.equal(byAll.ok, true);
    assert.deepEqual(
      byAll.results.map((r) => r.sessionId),
      ["sess-regular-1"],
    );

    const byProject = await hub.sessionsHandler.reloadSessions({ project: "proj-sub" });
    assert.equal(byProject.ok, true);
    assert.deepEqual(
      byProject.results.map((r) => r.sessionId),
      ["sess-regular-1"],
    );

    const byName = await hub.sessionsHandler.reloadSessions({ name: "child-worker" });
    assert.equal(byName.ok, true);
    assert.deepEqual(byName.results, []);

    assert.equal(regularCalls, 2);
    assert.equal(childCalls, 0);
  });

  it("reloadSessions refuses direct sessionId reload targeting a subagentChild", async () => {
    const hub = await startHub();
    const childPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-child-direct",
      project: "proj-sub",
      cwd: "/tmp/proj-sub",
      subagentChild: true,
    });

    let childCalls = 0;
    childPeer.handleRpc("session", "reload", async () => {
      childCalls += 1;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const res = await hub.sessionsHandler.reloadSessions({ sessionId: "sess-child-direct" });
    assert.equal(res.ok, false);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].sessionId, "sess-child-direct");
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].reloaded, false);
    assert.equal(res.results[0].reason, "subagent_read_only");
    assert.equal(childCalls, 0);
  });

  it("reloadSessions maps rejected or timed-out peer RPC to { ok: false, reason }", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-timeout-1",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "slow-peer",
      supervised: true,
    });
    peer.handleRpc("session", "reload", async () => {
      await sleep(500);
      return { ok: true, reloaded: true };
    });

    const res = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-timeout-1",
      timeoutMs: 200,
    });
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].reloaded, false);
    assert.equal(res.results[0].reason, "timeout");
  });

  it("POST /api/reload rejects missing target selector with 400", async () => {
    const hub = await startHub();
    const res = await httpJson(hub.port, "POST", "/api/reload", { body: {} });
    assert.equal(res.status, 400);
  });

  it("POST /api/reload targets a single peer by name", async () => {
    const hub = await startHub();
    const alpha = await connectPeerClient(hub.port, {
      sessionId: "sess-alpha",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "alpha",
      supervised: true,
    });
    const beta = await connectPeerClient(hub.port, {
      sessionId: "sess-beta",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "beta",
      supervised: true,
    });

    const received: string[] = [];
    alpha.handleRpc("session", "reload", async (params) => {
      received.push(`alpha:${Boolean(params?.force)}`);
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });
    beta.handleRpc("session", "reload", async () => {
      received.push("beta");
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "alpha", force: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].sessionId, "sess-alpha");
    assert.equal(res.body.results[0].cname, "alpha");
    assert.equal(res.body.results[0].reloaded, true);
    assert.deepEqual(received, ["alpha:true"]);
  });

  it("session.reload RPC with all:true excludes excludeSessionId", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-self",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "orchestrator",
    });
    const peer1 = await connectPeerClient(hub.port, {
      sessionId: "sess-p1",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker-1",
      supervised: true,
    });
    const peer2 = await connectPeerClient(hub.port, {
      sessionId: "sess-p2",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "worker-2",
      supervised: true,
    });

    let selfCalled = false;
    selfPeer.handleRpc("session", "reload", async () => {
      selfCalled = true;
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peer1.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "supervisor-restart",
    }));
    peer2.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: false,
      mode: "supervisor-restart",
    }));

    const client = await connectClient(hub.port);
    const resp = await client.rpc<{ ok: boolean; results: any[] }>("session", "reload", {
      all: true,
      excludeSessionId: "sess-self",
    });

    assert.equal(resp.ok, true);
    assert.equal(selfCalled, false);
    assert.equal(resp.results.length, 2);
    const byId = new Map(resp.results.map((r) => [r.sessionId, r]));
    assert.equal(byId.get("sess-p1")?.queued, true);
    assert.equal(byId.get("sess-p2")?.queued, false);
    assert.equal(byId.get("sess-p2")?.reloaded, true);
  });

  it("interactive ws-hub session queues session.reload while busy", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-busy-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5, stopProcessFn: () => false });
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => false,
      sessionManager: { getSessionId: () => "sess-interactive-busy" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);
    await emit("agent_start", {}, ctx);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-interactive-busy" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].queued, true);
    assert.equal(res.body.results[0].mode, "reload");
    assert.equal(sentUserMessages.length, 0);

    await emit("session_shutdown", {}, ctx);
  });

  it("interactive ws-hub session dispatches /ws-reload on agent_end without writing reload.flag", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-idle-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5, stopProcessFn: () => false });
    let idle = false;
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => idle,
      sessionManager: { getSessionId: () => "sess-interactive-idle" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);
    await emit("agent_start", {}, ctx);

    await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-interactive-idle" },
    });

    idle = true;
    await emit("agent_end", {}, ctx);
    assert.equal(sentUserMessages.length, 1);
    assert.equal(sentUserMessages[0].content, "/ws-reload");
    assert.equal(sentUserMessages[0].opts?.deliverAs, "followUp");
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "run", "reload.flag")), false);

    await emit("session_shutdown", {}, ctx);
  });

  it("/ws-reload command invokes ctx.reload() when idle", async () => {
    const { pi, commands } = createFakePi();

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
    });

    registerWsHub(pi, { reloadDispatchDelayMs: 5, stopProcessFn: () => false });
    let reloadCalled = false;
    const ctx = {
      cwd: makeTmpDir("pi-ws-reload-cmd-"),
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      reload: async () => {
        reloadCalled = true;
        return true;
      },
      sessionManager: { getSessionId: () => "sess-cmd-1" },
    };

    const wsReloadHandler = commands.get("ws-reload");
    assert.ok(wsReloadHandler, "/ws-reload command should be registered");
    await wsReloadHandler!("", ctx);
    assert.equal(reloadCalled, true);
  });

  it("supervised ws-hub peer exits with WS_HUB_PEER_RELOAD_EXIT_CODE on session.reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-supervised-");
    const { pi, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: "1",
      PI_PEER_CNAME: "pod-worker",
      PI_PEER_PROJECT: "proj-r",
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: 5,
      stopProcessFn: () => false,
      onSupervisedReloadExit: (code) => exitCodes.push(code),
    });
    const ctx = {
      cwd,
      hasUI: true,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-sup-1" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { name: "pod-worker" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].mode, "supervisor-restart");
    assert.equal(res.body.results[0].reloaded, true);

    await sleep(50);
    assert.deepEqual(exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    await emit("session_shutdown", {}, ctx);
  });

  it("unsupervised RPC ws-hub session does NOT exit with code 75 on session.reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-reload-unsup-rpc-");
    const { pi, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_SUPERVISED: undefined,
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: 5,
      stopProcessFn: () => false,
      onSupervisedReloadExit: (code) => exitCodes.push(code),
    });
    const ctx = {
      cwd,
      hasUI: false,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-unsup-rpc-1" },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: { sessionId: "sess-unsup-rpc-1" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].mode, "reload");

    await sleep(50);
    assert.deepEqual(exitCodes, []);
    assert.equal(sentUserMessages.length, 1);
    assert.equal(sentUserMessages[0].content, "/ws-reload");
    await emit("session_shutdown", {}, ctx);
  });

  it("runPodmanReloadCycle re-prepares agent dir, re-mints WS token, and launches replacement with PI_PEER_CONTINUE=1", async () => {
    const cwd = makeTmpDir("pi-podman-cycle-");
    const steps: string[] = [];
    let launchedArgs: string[] = [];

    const result = await runPodmanReloadCycle({
      containerName: "pi-peer-proj-worker-1234",
      cname: "worker",
      project: "proj-r",
      removeOwnContainer: () => {
        steps.push("remove");
        return true;
      },
      revokeWsToken: () => {
        steps.push("revoke");
      },
      preserveSessionAndCheckOwner: () => {
        steps.push("owner");
        return { owned: true, preservedSessionId: {} };
      },
      prepareAgentDir: () => {
        steps.push("prepareAgentDir");
        return { agentDir: cwd };
      },
      mintWsToken: async () => {
        steps.push("mintToken");
        return { wsHubTarget: { port: 19192 }, mintedWsToken: { tokenId: "tok-2", token: "secret-2" } };
      },
      buildRunArgs: ({ isReload, resumeSession, continueSession, agentMounts, wsAuth }) => {
        steps.push("buildArgs");
        return buildPodmanRunArgs({
          containerName: "pi-peer-proj-worker-1234",
          imageTag: "localhost/pi-peer:latest",
          uid: 1000,
          gid: 1000,
          selinuxEnforcing: false,
          cpus: 2,
          memory: "2g",
          pidsLimit: 256,
          piConfigDir: cwd,
          agentDir: agentMounts.agentDir,
          entrypointPath: path.join(cwd, "entrypoint.sh"),
          gitconfigSeedPath: path.join(cwd, "gitconfig"),
          workspacePath: cwd,
          comsDir: cwd,
          cname: "worker",
          project: "proj-r",
          ...(resumeSession ? { session: resumeSession } : {}),
          ...(isReload && continueSession ? { continueSession: true } : {}),
          wsHubPort: wsAuth.wsHubTarget.port,
          wsHubTokenEnv: true,
        });
      },
      launchContainer: async ({ runArgs }) => {
        steps.push("launch");
        launchedArgs = runArgs;
        return "cid-new-123456";
      },
      retryDelayMs: 0,
    });

    assert.equal(result.ok, true);
    assert.equal(result.continueSession, true);
    assert.equal(result.cid, "cid-new-123456");
    assert.deepEqual(steps, ["remove", "revoke", "owner", "prepareAgentDir", "mintToken", "buildArgs", "launch"]);
    assert.ok(launchedArgs.includes("PI_PEER_CONTINUE=1"));
  });

  it("runPodmanReloadCycle retries container removal once and aborts cleanly if removal fails", async () => {
    let removeCalls = 0;
    let launchCalls = 0;
    let revokeCalls = 0;
    const logged: string[] = [];

    const result = await runPodmanReloadCycle({
      containerName: "pi-peer-stuck-1234",
      cname: "stuck",
      project: "proj-r",
      removeOwnContainer: () => {
        removeCalls += 1;
        return false;
      },
      revokeWsToken: () => {
        revokeCalls += 1;
      },
      preserveSessionAndCheckOwner: () => ({ owned: true, preservedSessionId: {} }),
      prepareAgentDir: () => ({ agentDir: "/tmp" }),
      mintWsToken: async () => ({ wsHubTarget: null, mintedWsToken: null }),
      buildRunArgs: () => [],
      launchContainer: async () => {
        launchCalls += 1;
        return "should-not-launch";
      },
      retryDelayMs: 1,
      sleepFn: async () => {},
      logger: {
        warn: (ev: string) => logged.push(`warn:${ev}`),
        error: (ev: string) => logged.push(`error:${ev}`),
        info: (ev: string) => logged.push(`info:${ev}`),
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "container_remove_failed");
    assert.equal(removeCalls, 2);
    assert.equal(revokeCalls, 1);
    assert.equal(launchCalls, 0);
    assert.deepEqual(logged, [
      "warn:podman_peer_reload_remove_retry",
      "error:podman_peer_reload_remove_failed",
    ]);
  });

  it("runPodmanReloadCycle retries a transient replacement launch failure once and succeeds", async () => {
    let launchCalls = 0;
    let revokeCalls = 0;
    const sleepDelays: number[] = [];
    const logged: string[] = [];

    const result = await runPodmanReloadCycle({
      containerName: "pi-peer-retry-1234",
      cname: "retry-peer",
      project: "proj-r",
      removeOwnContainer: () => true,
      revokeWsToken: () => {
        revokeCalls += 1;
      },
      preserveSessionAndCheckOwner: () => ({ owned: true, preservedSessionId: {} }),
      prepareAgentDir: () => ({ agentDir: "/tmp" }),
      mintWsToken: async () => ({
        wsHubTarget: { port: 19192 },
        mintedWsToken: { tokenId: "tok-retry-1", token: "sec-retry-1" },
      }),
      buildRunArgs: () => ["run", "-d", "localhost/pi-peer:latest"],
      launchContainer: async () => {
        launchCalls += 1;
        if (launchCalls === 1) throw new Error("transient podman run failure");
        return "cid-retry-ok";
      },
      retryDelayMs: 5,
      sleepFn: async (ms: number) => {
        sleepDelays.push(ms);
      },
      logger: {
        warn: (ev: string) => logged.push(`warn:${ev}`),
        error: (ev: string) => logged.push(`error:${ev}`),
        info: (ev: string) => logged.push(`info:${ev}`),
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.cid, "cid-retry-ok");
    assert.equal(launchCalls, 2);
    assert.equal(revokeCalls, 1);
    assert.deepEqual(sleepDelays, [5]);
    assert.ok(logged.includes("warn:podman_peer_reload_launch_retry"));
  });

  it("createWsHubTokenLifecycle awaits in-flight mint on shutdown and immediately revokes the freshly minted token", async () => {
    let shuttingDown = false;
    let mintedCallbackCalls = 0;
    const revoked: Array<{ target: any; tokenId: string }> = [];
    const target = { port: 19192, bind: "0.0.0.0" };

    let resolveMint!: (val: { tokenId: string; token: string } | null) => void;
    let mintStarted!: () => void;
    const mintStartedPromise = new Promise<void>((resolve) => {
      mintStarted = resolve;
    });

    const lifecycle = createWsHubTokenLifecycle({
      resolveTarget: async () => target,
      mintToken: () => {
        mintStarted();
        return new Promise((resolve) => {
          resolveMint = resolve;
        });
      },
      revokeToken: async (revTarget, tokenId) => {
        revoked.push({ target: revTarget, tokenId });
        return true;
      },
      isShuttingDown: () => shuttingDown,
      onTokenMinted: () => {
        mintedCallbackCalls += 1;
      },
      containerName: "pi-peer-race-1234",
    });

    const ensurePromise = lifecycle.ensureToken();
    await mintStartedPromise;

    shuttingDown = true;
    let revokeSettled = false;
    const revokePromise = lifecycle.revokeIfNeeded(2_000).then((ok) => {
      revokeSettled = true;
      return ok;
    });

    // Give microtasks a turn: revokeIfNeeded must wait for the in-flight mint before settling.
    await Promise.resolve();
    assert.equal(revokeSettled, false);

    resolveMint({ tokenId: "tok-race-99", token: "sec-race-99" });

    const [ensureResult, revokeResult] = await Promise.all([ensurePromise, revokePromise]);
    assert.equal(ensureResult, null);
    assert.equal(revokeResult, true);
    assert.equal(mintedCallbackCalls, 0);
    assert.deepEqual(revoked, [{ target, tokenId: "tok-race-99" }]);
    assert.deepEqual(lifecycle.getState(), { wsHubTarget: null, mintedWsToken: null });
  });

  it("buildPodmanRunArgs sets PI_PEER_CONTINUE=1 when continueSession is true", () => {
    const cwd = makeTmpDir("pi-podman-continue-");
    const podmanArgs = buildPodmanRunArgs({
      containerName: "pi-peer-test-1234",
      imageTag: "localhost/pi-peer:latest",
      uid: 1000,
      gid: 1000,
      selinuxEnforcing: false,
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      piConfigDir: cwd,
      agentDir: cwd,
      entrypointPath: path.join(cwd, "entrypoint.sh"),
      gitconfigSeedPath: path.join(cwd, "gitconfig"),
      workspacePath: cwd,
      comsDir: cwd,
      cname: "pod-worker",
      project: "proj-r",
      continueSession: true,
    });
    assert.ok(podmanArgs.includes("PI_PEER_CONTINUE=1"));
  });

  it("coms-peer-supervisor restarts native peer with --continue after exit code 75", async () => {
    const cwd = makeTmpDir("pi-sup-restart-cwd-");
    const fakeBinDir = makeTmpDir("pi-fake-bin-");
    const homeDir = makeTmpDir("pi-sup-home-");
    const logPath = path.join(fakeBinDir, "invocations.jsonl");
    const fakePiPath = path.join(fakeBinDir, "pi");
    fs.writeFileSync(
      fakePiPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const countFile = ${JSON.stringify(logPath)};
let count = 0;
if (fs.existsSync(countFile)) count = fs.readFileSync(countFile, "utf8").trim().split("\\n").filter(Boolean).length;
fs.appendFileSync(countFile, JSON.stringify({ run: count + 1, args }) + "\\n");
if (count === 0) {
  setTimeout(() => process.exit(${WS_HUB_PEER_RELOAD_EXIT_CODE}), 40);
} else {
  // End with the supervisor, so a failed test leaves no process behind.
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 200);
}
`,
      { mode: 0o755 },
    );
    const supervisorScript = path.resolve("scripts/coms-peer-supervisor.mjs");
    const sup = spawn(
      process.execPath,
      [supervisorScript, "reload-native", "--project", "proj-sup", "--cwd", cwd],
      {
        env: isolatedChildEnv(homeDir, {
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          PI_COMS_DIR: path.join(homeDir, ".pi", "coms"),
        }),
        stdio: "ignore",
      },
    );
    childProcs.push(sup);

    const deadline = Date.now() + 5000;
    let lines: Array<{ run: number; args: string[] }> = [];
    while (Date.now() < deadline) {
      if (fs.existsSync(logPath)) {
        lines = fs
          .readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        if (lines.length >= 2) break;
      }
      await sleep(40);
    }
    assert.equal(lines.length, 2, "supervisor should restart child once after exit code 75");
    assert.equal(lines[0].args.includes("--continue"), false);
    assert.equal(lines[1].args.includes("--continue"), true);
    const exited = once(sup, "exit", { signal: AbortSignal.timeout(10_000) });
    sup.kill("SIGTERM");
    await exited;
  });

  it("coms_peer_reload tool scopes to ownProject by default and excludes caller session", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const targetPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-target",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });
    const otherProjectPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-other-proj",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "foreign-helper",
      supervised: true,
    });

    const reloads: string[] = [];
    selfPeer.handleRpc("session", "reload", async () => {
      reloads.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    targetPeer.handleRpc("session", "reload", async () => {
      reloads.push("helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    otherProjectPeer.handleRpc("session", "reload", async () => {
      reloads.push("foreign-helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hub.port}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => selfPeer, "sess-caller");

    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "sess-caller" },
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const toolRes = await reloadTool.execute("t1", { all: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, true);
    assert.deepEqual(reloads, ["helper"]);
  });

  it("/reload-peers command dispatches session.reload scoped to ownProject for named peer", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const targetPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-target",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });
    const foreignPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-foreign",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "helper",
      supervised: true,
    });

    const reloads: string[] = [];
    targetPeer.handleRpc("session", "reload", async () => {
      reloads.push("tmp__proj-c:helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    foreignPeer.handleRpc("session", "reload", async () => {
      reloads.push("other-proj:helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, commands } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hub.port}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => selfPeer, "sess-cmd-caller");

    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "sess-cmd-caller" },
    };

    const cmd = commands.get("reload-peers");
    assert.ok(cmd, "/reload-peers command should be registered");
    await cmd!("helper", ctx);
    assert.deepEqual(reloads, ["tmp__proj-c:helper"]);
  });

  it("/reload-peers command refuses execution inside supervised COMS peer sessions", async () => {
    withSavedEnv({
      PI_COMS_SUPERVISED_PEER: "1",
    });

    const { pi, commands } = createFakePi();
    registerComs(pi, {
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd: "/tmp/proj-c",
      hasUI: true,
      ui: { notify(msg: string, level: string) { notices.push({ msg, level }); } },
      sessionManager: { getSessionId: () => "sess-sup-cmd" },
    };

    const cmd = commands.get("reload-peers");
    assert.ok(cmd, "/reload-peers command should be registered");
    await cmd!("all", ctx);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].level, "warning");
    assert.match(notices[0].msg, /Refused: \/reload-peers is blocked/);
  });

  it("PiDash browser session-reload rejects non-loopback client when bound to loopback", () => {
    const sent: any[] = [];
    let postCalled = false;

    handlePidashBrowserSessionReload({
      ws: { send: (raw) => sent.push(JSON.parse(raw)) },
      parsed: { type: "session-reload", sessionId: "sess-1", requestId: "req-nonloop" },
      listenAddress: "127.0.0.1",
      remoteAddress: "192.168.1.50",
      piClients: new Map(),
      postReload: async () => {
        postCalled = true;
        return { ok: true, results: [] };
      },
    });

    assert.equal(postCalled, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "session-reload-result");
    assert.equal(sent[0].requestId, "req-nonloop");
    assert.equal(sent[0].ok, false);
    assert.match(sent[0].message, /restricted to localhost/);
  });

  it("PiDash browser session-reload routes through pi-ws-server POST /api/reload", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-pidash-1",
      project: "proj-ui",
      cwd: "/tmp/proj-ui",
      cname: "ui-peer",
      supervised: true,
    });
    let reloadCount = 0;
    peer.handleRpc("session", "reload", async () => {
      reloadCount += 1;
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const pidashPort = await getFreePort();
    const homeDir = makeTmpDir("pi-pidash-reload-home-");
    const pidashProc = spawn(
      process.execPath,
      ["--import", "tsx", path.resolve("scripts/pidash-server.ts")],
      {
        env: isolatedChildEnv(homeDir, {
          PI_PIDASH_PORT: String(pidashPort),
          PI_PIDASH_BIND: "127.0.0.1",
          PI_WS_URL: `http://127.0.0.1:${hub.port}`,
        }),
        stdio: "ignore",
      },
    );
    childProcs.push(pidashProc);
    await waitForHttpOk(pidashPort, "/api/health");

    const browserWs = new WebSocket(`ws://127.0.0.1:${pidashPort}/ws/browser`);
    rawSockets.push(browserWs);
    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });

    const resultPromise = new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("session-reload-result timeout")), 4000);
      browserWs.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "session-reload-result") {
          clearTimeout(t);
          resolve(msg);
        }
      });
    });

    browserWs.send(
      JSON.stringify({
        type: "session-reload",
        sessionId: "sess-pidash-1",
        requestId: "req-1",
      }),
    );

    const msg = await resultPromise;
    assert.equal(msg.ok, true);
    assert.equal(msg.requestId, "req-1");
    assert.equal(msg.results.length, 1);
    assert.equal(reloadCount, 1);
  });
});

describe("session.reload async subagent deferral (#2013)", () => {
  async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(15);
    }
  }

  function makeRunningAgent(
    id: string,
    overrides: Partial<WorkloadAgent> = {},
  ): WorkloadAgent {
    return {
      id,
      agent: "worker",
      task: `async task ${id}`,
      status: "running",
      startedAt: Date.now(),
      ...overrides,
    };
  }

  async function setupAsyncReloadSession(opts: {
    sessionId: string;
    mode: "supervised" | "interactive";
    agents?: WorkloadAgent[];
    idle?: boolean;
    reloadDispatchDelayMs?: number;
    pendingReloadPollMs?: number;
    pendingReloadIdleGraceMs?: number;
  }) {
    const hub = await startHub();
    const cwd = makeTmpDir(`pi-ws-reload-async-${opts.sessionId}-`);
    const { pi, commands, sentUserMessages, emit } = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: opts.mode === "supervised" ? "1" : undefined,
      PI_COMS_SUPERVISED: undefined,
      ...(opts.mode === "supervised"
        ? { PI_PEER_CNAME: opts.sessionId, PI_PEER_PROJECT: "proj-async" }
        : {}),
    });

    const exitCodes: number[] = [];
    registerWsHub(pi, {
      reloadDispatchDelayMs: opts.reloadDispatchDelayMs ?? 5,
      pendingReloadPollMs: opts.pendingReloadPollMs ?? 15,
      pendingReloadIdleGraceMs: opts.pendingReloadIdleGraceMs ?? 25,
      stopProcessFn: () => false,
      ...(opts.mode === "supervised"
        ? { onSupervisedReloadExit: (code) => exitCodes.push(code) }
        : {}),
    });

    let agents: WorkloadAgent[] = [...(opts.agents ?? [])];
    let idle = opts.idle ?? true;
    let reloadCalled = false;
    const unregisterWorkload = publishWorkloadSources(
      { agents: () => agents, crons: () => [] },
      opts.sessionId,
    );
    const ctx = {
      cwd,
      hasUI: true,
      mode: opts.mode === "supervised" ? "rpc" : "tui",
      isIdle: () => idle,
      sessionManager: { getSessionId: () => opts.sessionId },
      ...(opts.mode === "interactive"
        ? {
            waitForIdle: async () => {},
            reload: async () => {
              reloadCalled = true;
              return true;
            },
          }
        : {}),
    };

    await emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    return {
      hub,
      ctx,
      commands,
      sentUserMessages,
      exitCodes,
      emit,
      setAgents(next: WorkloadAgent[]) {
        agents = next;
      },
      setIdle(next: boolean) {
        idle = next;
      },
      isReloadCalled() {
        return reloadCalled;
      },
      async cleanup() {
        unregisterWorkload();
        await emit("session_shutdown", {}, ctx);
      },
    };
  }

  it("queues supervised session.reload when idle with a running non-fireAndForget async subagent", async () => {
    const sessionId = "sess-async-sup-queue";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [makeRunningAgent("async-job-1")],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results.length, 1);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, true);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      await sleep(80);
      assert.deepEqual(session.exitCodes, []);
    } finally {
      await session.cleanup();
    }
  });

  it("dispatches queued supervised reload exit 75 once running non-fireAndForget async subagent finishes", async () => {
    const sessionId = "sess-async-sup-finish";
    const running = makeRunningAgent("async-job-2");
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [running],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);

      session.setAgents([{ ...running, status: "complete", delivered: true }]);
      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("keeps queued supervised reload pending across agent_end while a non-fireAndForget async subagent is still running", async () => {
    const sessionId = "sess-async-sup-agent-end";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      idle: false,
      agents: [makeRunningAgent("async-job-3")],
    });

    try {
      await session.emit("agent_start", {}, session.ctx);

      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      session.setIdle(true);
      await session.emit("agent_end", {}, session.ctx);
      await sleep(80);
      assert.deepEqual(session.exitCodes, []);

      session.setIdle(false);
      await session.emit("agent_start", {}, session.ctx);
      session.setAgents([]);
      session.setIdle(true);
      await session.emit("agent_end", {}, session.ctx);

      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("logs pi_ws_session_reload_deferred_async with runningAsyncAgents when agent_end defers for active async subagents", async () => {
    const sessionId = "sess-async-defer-log";
    const restoreHome = withIsolatedHome(makeTmpDir("pi-ws-reload-async-log-home-"));
    const prevSessionId = (globalThis as any).__piConfigSessionId as string | undefined;
    const prevSessionIdEnv = process.env.__PI_CONFIG_SESSION_ID;
    const prevParentSessionId = process.env.__PI_PARENT_SESSION_ID;
    const prevLogLevel = process.env.PI_LOG_WS_HUB;
    let session: Awaited<ReturnType<typeof setupAsyncReloadSession>> | null = null;

    try {
      delete process.env.__PI_PARENT_SESSION_ID;
      process.env.PI_LOG_WS_HUB = "info";
      clearLogLevelCache();
      setGlobalSessionId(sessionId);

      session = await setupAsyncReloadSession({
        sessionId,
        mode: "supervised",
        idle: false,
        agents: [makeRunningAgent("async-job-log")],
      });

      await session.emit("agent_start", {}, session.ctx);

      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);

      session.setIdle(true);
      await session.emit("agent_end", {}, session.ctx);

      const logPath = getPiLogPath("ws-hub");
      assert.ok(logPath, "expected ws-hub log path");
      const content = fs.readFileSync(logPath, "utf8");
      assert.ok(
        content.includes("pi_ws_session_reload_deferred_async"),
        `expected deferred async log event in ${logPath}`,
      );
      assert.ok(
        content.includes('"runningAsyncAgents":1'),
        `expected runningAsyncAgents count in ${logPath}`,
      );
    } finally {
      if (session) await session.cleanup();
      if (prevSessionId === undefined) {
        delete (globalThis as any).__piConfigSessionId;
        if (prevSessionIdEnv === undefined) delete process.env.__PI_CONFIG_SESSION_ID;
        else process.env.__PI_CONFIG_SESSION_ID = prevSessionIdEnv;
      } else {
        setGlobalSessionId(prevSessionId);
      }
      if (prevParentSessionId === undefined) delete process.env.__PI_PARENT_SESSION_ID;
      else process.env.__PI_PARENT_SESSION_ID = prevParentSessionId;
      if (prevLogLevel === undefined) delete process.env.PI_LOG_WS_HUB;
      else process.env.PI_LOG_WS_HUB = prevLogLevel;
      clearLogLevelCache();
      restoreHome();
    }
  });

  it("queues interactive session.reload when idle with a running non-fireAndForget async subagent", async () => {
    const sessionId = "sess-async-tui-queue";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "interactive",
      agents: [makeRunningAgent("async-job-4")],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results.length, 1);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, true);
      assert.equal(res.body.results[0].mode, "reload");

      await sleep(80);
      assert.equal(session.sentUserMessages.length, 0);
    } finally {
      await session.cleanup();
    }
  });

  it("dispatches queued /ws-reload once running non-fireAndForget async subagent finishes", async () => {
    const sessionId = "sess-async-tui-finish";
    const running = makeRunningAgent("async-job-5");
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "interactive",
      agents: [running],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].queued, true);

      session.setAgents([{ ...running, status: "complete", delivered: true }]);
      await waitUntil(() => session.sentUserMessages.length > 0);
      assert.equal(session.sentUserMessages.length, 1);
      assert.equal(session.sentUserMessages[0].content, "/ws-reload");
      assert.equal(session.sentUserMessages[0].opts?.deliverAs, "followUp");
    } finally {
      await session.cleanup();
    }
  });

  it("requeues scheduled supervised reload exit if an async subagent starts during reloadDispatchDelayMs", async () => {
    const sessionId = "sess-async-sup-requeue-delay";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      reloadDispatchDelayMs: 60,
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      session.setAgents([makeRunningAgent("async-job-delay-race")]);
      await sleep(100);
      assert.deepEqual(session.exitCodes, []);

      session.setAgents([]);
      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("requeues /ws-reload command and re-arms watch when an async subagent starts before command execution", async () => {
    const sessionId = "sess-async-tui-cmd-requeue";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "interactive",
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "reload");

      await waitUntil(() => session.sentUserMessages.length === 1);
      assert.equal(session.sentUserMessages[0].content, "/ws-reload");

      session.setAgents([makeRunningAgent("async-job-cmd-race")]);
      const wsReloadHandler = session.commands.get("ws-reload");
      assert.ok(wsReloadHandler, "/ws-reload command should be registered");
      await wsReloadHandler!("", session.ctx);
      assert.equal(session.isReloadCalled(), false);

      session.setAgents([]);
      await waitUntil(() => session.sentUserMessages.length >= 2);
      assert.equal(session.sentUserMessages.length, 2);
      assert.equal(session.sentUserMessages[1].content, "/ws-reload");
      assert.equal(session.sentUserMessages[1].opts?.deliverAs, "followUp");
    } finally {
      await session.cleanup();
    }
  });

  it("does not block session.reload for fireAndForget async subagents", async () => {
    const sessionId = "sess-async-faf";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [
        makeRunningAgent("async-job-faf", {
          agent: "dreamer",
          task: "silent background task",
          fireAndForget: true,
        }),
      ],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results.length, 1);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].reloaded, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });

  it("bypasses running non-fireAndForget async subagents when session.reload has force: true", async () => {
    const sessionId = "sess-async-force";
    const session = await setupAsyncReloadSession({
      sessionId,
      mode: "supervised",
      agents: [makeRunningAgent("async-job-force")],
    });

    try {
      const res = await httpJson(session.hub.port, "POST", "/api/reload", {
        body: { sessionId, force: true },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.results.length, 1);
      assert.equal(res.body.results[0].ok, true);
      assert.equal(res.body.results[0].reloaded, true);
      assert.equal(res.body.results[0].queued, false);
      assert.equal(res.body.results[0].mode, "supervisor-restart");

      await waitUntil(() => session.exitCodes.length > 0);
      assert.deepEqual(session.exitCodes, [WS_HUB_PEER_RELOAD_EXIT_CODE]);
    } finally {
      await session.cleanup();
    }
  });
});

describe("session.reload self / --self and includeSessionId (#2045)", () => {
  function setupComsReloadHarness(
    hubPort: number,
    client: Awaited<ReturnType<typeof connectPeerClient>>,
    sessionId?: string,
    cwd = "/tmp/proj-c",
  ) {
    withSavedEnv({
      ...(sessionId === undefined ? { PI_SESSION_ID: undefined } : {}),
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools, commands } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hubPort}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => client, sessionId);

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        notify(msg: string, level: string) {
          notices.push({ msg, level });
        },
      },
      sessionManager: sessionId ? { getSessionId: () => sessionId } : {},
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const reloadCmd = commands.get("reload-peers");
    assert.ok(reloadCmd, "/reload-peers command should be registered");

    return { reloadTool, reloadCmd: reloadCmd!, ctx, notices };
  }

  it("coms_peer_reload with { self: true } reloads only the unnamed caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-only-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const peerClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-only-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const received: Array<{ id: string; force: boolean }> = [];
    selfClient.handleRpc("session", "reload", async (params) => {
      received.push({ id: "self", force: Boolean(params?.force) });
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peerClient.handleRpc("session", "reload", async (params) => {
      received.push({ id: "helper", force: Boolean(params?.force) });
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-self-only-caller");
    const res = await reloadTool.execute("t-self-1", { self: true }, undefined, undefined, ctx);
    assert.equal(res.details.ok, true);
    assert.equal(res.isError, undefined);
    assert.deepEqual(received, [{ id: "self", force: false }]);
  });

  it("coms_peer_reload with { self: true, force: true } forwards force flag to caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-force-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const peerClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-force-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const received: Array<{ id: string; force: boolean }> = [];
    selfClient.handleRpc("session", "reload", async (params) => {
      received.push({ id: "self", force: Boolean(params?.force) });
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peerClient.handleRpc("session", "reload", async (params) => {
      received.push({ id: "helper", force: Boolean(params?.force) });
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-self-force-caller");
    const res = await reloadTool.execute("t-self-force", { self: true, force: true }, undefined, undefined, ctx);
    assert.equal(res.details.ok, true);
    assert.equal(res.isError, undefined);
    assert.deepEqual(received, [{ id: "self", force: true }]);
  });

  it("coms_peer_reload with { all: true, self: true } reloads unnamed caller alongside same-project peers", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-all-self-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const otherUnnamed = await connectPeerClient(hub.port, {
      sessionId: "sess-all-self-other-unnamed",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const sameProjectPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-all-self-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });
    const foreignPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-all-self-foreign",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "foreign",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("sess-all-self-caller");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    otherUnnamed.handleRpc("session", "reload", async () => {
      reloaded.push("sess-all-self-other-unnamed");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    sameProjectPeer.handleRpc("session", "reload", async () => {
      reloaded.push("sess-all-self-peer");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    foreignPeer.handleRpc("session", "reload", async () => {
      reloaded.push("sess-all-self-foreign");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-all-self-caller");
    const toolRes = await reloadTool.execute("t-all-self", { all: true, self: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, true);
    assert.equal(toolRes.isError, undefined);
    assert.deepEqual(
      toolRes.details.results.map((r: any) => r.sessionId).sort(),
      ["sess-all-self-caller", "sess-all-self-peer"],
    );
    assert.deepEqual(reloaded, ["sess-all-self-peer", "sess-all-self-caller"]);
  });

  it("coms_peer_reload with { name, self: true } reloads the named peer alongside caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-name-self-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const alphaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-name-self-alpha",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "alpha",
      supervised: true,
    });
    const betaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-name-self-beta",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "beta",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    alphaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("alpha");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    betaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("beta");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-name-self-caller");
    const toolRes = await reloadTool.execute("t-name-self", { name: "alpha", self: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, true);
    assert.equal(toolRes.isError, undefined);
    assert.deepEqual(reloaded.sort(), ["alpha", "lead"]);
  });

  it("coms_peer_reload with mistyped name + self: true fails without reloading caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-tool-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const alphaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-tool-alpha",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "alpha",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    alphaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("alpha");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-typo-tool-caller");
    const toolRes = await reloadTool.execute("t-typo-self", { name: "typo", self: true }, undefined, undefined, ctx);
    assert.equal(toolRes.details.ok, false);
    assert.equal(toolRes.isError, true);
    assert.deepEqual(reloaded, []);
  });

  it("/reload-peers --self reloads only caller session without defaulting to all", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-self-only",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const peerClient = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-self-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("self");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peerClient.handleRpc("session", "reload", async () => {
      reloaded.push("helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadCmd, ctx, notices } = setupComsReloadHarness(hub.port, selfClient, "sess-cmd-self-only");
    await reloadCmd("--self", ctx);

    assert.deepEqual(reloaded, ["self"]);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].level, "info");
  });

  it("/reload-peers all --self reloads same-project peers alongside caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-all-self-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const alphaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-all-self-alpha",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "alpha",
      supervised: true,
    });
    const betaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-all-self-beta",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "beta",
      supervised: true,
    });
    const foreignPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-all-self-foreign",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "gamma",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("self");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    alphaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("alpha");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    betaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("beta");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    foreignPeer.handleRpc("session", "reload", async () => {
      reloaded.push("gamma");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadCmd, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-cmd-all-self-caller");
    await reloadCmd("all --self", ctx);
    assert.deepEqual(reloaded.sort(), ["alpha", "beta", "self"]);
  });

  it("/reload-peers <peer> --self reloads the named peer alongside caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-peer-self-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
    });
    const alphaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-peer-self-alpha",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "alpha",
      supervised: true,
    });
    const betaPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cmd-peer-self-beta",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "beta",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("self");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    alphaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("alpha");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    betaPeer.handleRpc("session", "reload", async () => {
      reloaded.push("beta");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadCmd, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-cmd-peer-self-caller");
    await reloadCmd("alpha --self", ctx);
    assert.deepEqual(reloaded.sort(), ["alpha", "self"]);
  });

  it("coms_peer_reload with { self: true } fails when current session ID cannot be resolved", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-err-missing-sid-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    let reloadRpcCalls = 0;
    peer.handleRpc("session", "reload", async () => {
      reloadRpcCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, peer, undefined);
    for (const params of [{ self: true }, { all: true, self: true }]) {
      const res = await reloadTool.execute("t-err-missing-sid", params, undefined, undefined, ctx);
      assert.equal(res.details.ok, false);
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /Cannot resolve current session ID to reload self\./);
    }
    assert.equal(reloadRpcCalls, 0);
  });

  it("coms_peer_reload fails when none of name, all, or self is provided", async () => {
    const hub = await startHub();
    const peer = await connectPeerClient(hub.port, {
      sessionId: "sess-err-no-target-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    let reloadRpcCalls = 0;
    peer.handleRpc("session", "reload", async () => {
      reloadRpcCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, peer, "sess-err-no-target-peer");
    const res = await reloadTool.execute("t-err-no-target", {}, undefined, undefined, ctx);
    assert.equal(res.details.ok, false);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Specify peer `name`, `all: true`, or `self: true`/);
    assert.equal(reloadRpcCalls, 0);
  });

  it("coms_peer_reload with { all: true, self: false } excludes caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-false-caller",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "lead",
    });
    const peerClient = await connectPeerClient(hub.port, {
      sessionId: "sess-self-false-peer",
      project: "tmp__proj-c",
      cwd: "/tmp/proj-c",
      cname: "helper",
      supervised: true,
    });

    const reloaded: string[] = [];
    selfClient.handleRpc("session", "reload", async () => {
      reloaded.push("lead");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    peerClient.handleRpc("session", "reload", async () => {
      reloaded.push("helper");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsReloadHarness(hub.port, selfClient, "sess-self-false-caller");
    const res = await reloadTool.execute("t-self-false", { all: true, self: false }, undefined, undefined, ctx);
    assert.equal(res.details.ok, true);
    assert.deepEqual(reloaded, ["helper"]);
  });

  it("POST /api/reload with includeSessionId includes unnamed session once alongside all peers", async () => {
    const hub = await startHub();
    const unnamedSelf = await connectPeerClient(hub.port, {
      sessionId: "sess-inc-unnamed",
      project: "proj-inc",
      cwd: "/tmp/proj-inc",
    });
    const otherUnnamed = await connectPeerClient(hub.port, {
      sessionId: "sess-inc-other-unnamed",
      project: "proj-inc",
      cwd: "/tmp/proj-inc",
    });
    const namedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-inc-named",
      project: "proj-inc",
      cwd: "/tmp/proj-inc",
      cname: "alpha",
      supervised: true,
    });

    const counts = new Map<string, number>([
      ["sess-inc-unnamed", 0],
      ["sess-inc-other-unnamed", 0],
      ["sess-inc-named", 0],
    ]);
    for (const [id, client] of [
      ["sess-inc-unnamed", unnamedSelf],
      ["sess-inc-other-unnamed", otherUnnamed],
      ["sess-inc-named", namedPeer],
    ] as const) {
      client.handleRpc("session", "reload", async () => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { ok: true, reloaded: true, mode: "reload" };
      });
    }

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: {
        all: true,
        project: "proj-inc",
        includeSessions: false,
        includeSessionId: "sess-inc-unnamed",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(
      res.body.results.map((r: any) => r.sessionId).sort(),
      ["sess-inc-named", "sess-inc-unnamed"],
    );
    assert.equal(counts.get("sess-inc-unnamed"), 1);
    assert.equal(counts.get("sess-inc-named"), 1);
    assert.equal(counts.get("sess-inc-other-unnamed"), 0);
  });

  it("POST /api/reload with includeSessionId deduplicates a named session already matching all", async () => {
    const hub = await startHub();
    const unnamedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-dedup-unnamed",
      project: "proj-dedup",
      cwd: "/tmp/proj-dedup",
    });
    const namedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-dedup-named",
      project: "proj-dedup",
      cwd: "/tmp/proj-dedup",
      cname: "alpha",
      supervised: true,
    });

    const counts = new Map<string, number>([
      ["sess-dedup-unnamed", 0],
      ["sess-dedup-named", 0],
    ]);
    for (const [id, client] of [
      ["sess-dedup-unnamed", unnamedPeer],
      ["sess-dedup-named", namedPeer],
    ] as const) {
      client.handleRpc("session", "reload", async () => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { ok: true, reloaded: true, mode: "reload" };
      });
    }

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: {
        all: true,
        project: "proj-dedup",
        includeSessions: false,
        includeSessionId: "sess-dedup-named",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(
      res.body.results.map((r: any) => r.sessionId),
      ["sess-dedup-named"],
    );
    assert.equal(counts.get("sess-dedup-named"), 1);
    assert.equal(counts.get("sess-dedup-unnamed"), 0);
  });

  it("POST /api/reload with includeSessionId targeting a subagentChild refuses without reloading peers", async () => {
    const hub = await startHub();
    const regularPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-inc-sub-regular",
      project: "proj-sub-inc",
      cwd: "/tmp/proj-sub-inc",
      cname: "worker",
      supervised: true,
    });
    const subagentPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-inc-sub-child",
      project: "proj-sub-inc",
      cwd: "/tmp/proj-sub-inc",
      subagentChild: true,
    });

    let regularCalls = 0;
    let subagentCalls = 0;
    regularPeer.handleRpc("session", "reload", async () => {
      regularCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    subagentPeer.handleRpc("session", "reload", async () => {
      subagentCalls += 1;
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: {
        all: true,
        includeSessionId: "sess-inc-sub-child",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].sessionId, "sess-inc-sub-child");
    assert.equal(res.body.results[0].ok, false);
    assert.equal(res.body.results[0].reloaded, false);
    assert.equal(res.body.results[0].reason, "subagent_read_only");
    assert.equal(regularCalls, 0);
    assert.equal(subagentCalls, 0);
  });

  it("POST /api/reload with name + project + includeSessionId reloads cross-project targets", async () => {
    const hub = await startHub();
    const callerInProjA = await connectPeerClient(hub.port, {
      sessionId: "sess-xproj-caller",
      project: "proj-a",
      cwd: "/tmp/proj-a",
    });
    const bystanderInProjA = await connectPeerClient(hub.port, {
      sessionId: "sess-xproj-bystander-a",
      project: "proj-a",
      cwd: "/tmp/proj-a",
      cname: "peer-a",
      supervised: true,
    });
    const targetInOtherProj = await connectPeerClient(hub.port, {
      sessionId: "sess-xproj-target",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "alpha",
      supervised: true,
    });
    const bystanderInOtherProj = await connectPeerClient(hub.port, {
      sessionId: "sess-xproj-bystander-b",
      project: "other-proj",
      cwd: "/tmp/other-proj",
      cname: "beta",
      supervised: true,
    });

    const reloaded: string[] = [];
    for (const [id, client] of [
      ["sess-xproj-caller", callerInProjA],
      ["sess-xproj-bystander-a", bystanderInProjA],
      ["sess-xproj-target", targetInOtherProj],
      ["sess-xproj-bystander-b", bystanderInOtherProj],
    ] as const) {
      client.handleRpc("session", "reload", async () => {
        reloaded.push(id);
        return { ok: true, reloaded: true, mode: "reload" };
      });
    }

    const res = await httpJson(hub.port, "POST", "/api/reload", {
      body: {
        name: "alpha",
        project: "other-proj",
        includeSessionId: "sess-xproj-caller",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(
      res.body.results.map((r: any) => r.sessionId).sort(),
      ["sess-xproj-caller", "sess-xproj-target"],
    );
    assert.deepEqual(reloaded.sort(), ["sess-xproj-caller", "sess-xproj-target"]);
  });

  it("reloadSessions with mistyped name + includeSessionId returns zero matches", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-self",
      project: "proj-typo",
      cwd: "/tmp/proj-typo",
      cname: "self-peer",
    });
    const otherPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-typo-other",
      project: "proj-typo",
      cwd: "/tmp/proj-typo",
      cname: "real-peer",
      supervised: true,
    });

    const called: string[] = [];
    selfPeer.handleRpc("session", "reload", async () => {
      called.push("sess-typo-self");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    otherPeer.handleRpc("session", "reload", async () => {
      called.push("sess-typo-other");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const mistyped = await hub.sessionsHandler.reloadSessions({
      name: "does-not-exist",
      project: "proj-typo",
      includeSessionId: "sess-typo-self",
    });
    assert.equal(mistyped.ok, true);
    assert.deepEqual(mistyped.results, []);
    assert.deepEqual(called, []);
  });

  it("reloadSessions with caller cname + includeSessionId reloads caller once", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cname-self",
      project: "proj-cname",
      cwd: "/tmp/proj-cname",
      cname: "self-peer",
    });
    const otherPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-cname-other",
      project: "proj-cname",
      cwd: "/tmp/proj-cname",
      cname: "real-peer",
      supervised: true,
    });

    const called: string[] = [];
    selfPeer.handleRpc("session", "reload", async () => {
      called.push("sess-cname-self");
      return { ok: true, reloaded: true, mode: "reload" };
    });
    otherPeer.handleRpc("session", "reload", async () => {
      called.push("sess-cname-other");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const res = await hub.sessionsHandler.reloadSessions({
      name: "self-peer",
      project: "proj-cname",
      includeSessionId: "sess-cname-self",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.results.map((r) => r.sessionId),
      ["sess-cname-self"],
    );
    assert.deepEqual(called, ["sess-cname-self"]);
  });

  it("reloadSessions with includeSessionId settles peer reloads before dispatching to self", async () => {
    const hub = await startHub();
    const selfPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-order-self",
      project: "proj-order",
      cwd: "/tmp/proj-order",
      cname: "caller",
    });
    const slowPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-order-peer",
      project: "proj-order",
      cwd: "/tmp/proj-order",
      cname: "worker",
      supervised: true,
    });

    const events: string[] = [];
    slowPeer.handleRpc("session", "reload", async () => {
      events.push("peer:start");
      await new Promise((r) => setTimeout(r, 40));
      events.push("peer:end");
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });
    selfPeer.handleRpc("session", "reload", async () => {
      events.push("self:start");
      return { ok: true, reloaded: true, mode: "reload" };
    });

    const res = await hub.sessionsHandler.reloadSessions({
      all: true,
      project: "proj-order",
      includeSessionId: "sess-order-self",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.results.map((r) => r.sessionId),
      ["sess-order-peer", "sess-order-self"],
    );
    assert.deepEqual(events, ["peer:start", "peer:end", "self:start"]);
  });

  it("reloadSessions with sessionId plus name reloads the linked peer session", async () => {
    const hub = await startHub();
    const linkedPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-linked-peer",
      project: "proj-linked",
      cwd: "/tmp/proj-linked",
      cname: "linked-peer",
      supervised: true,
    });

    let rpcCalls = 0;
    linkedPeer.handleRpc("session", "reload", async () => {
      rpcCalls += 1;
      return { ok: true, reloaded: true, mode: "supervisor-restart" };
    });

    const res = await hub.sessionsHandler.reloadSessions({
      sessionId: "sess-linked-peer",
      name: "linked-peer",
      project: "proj-linked",
    });
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].sessionId, "sess-linked-peer");
    assert.equal(rpcCalls, 1);
  });

  it("handlePidashBrowserSessionReload forwards includeSessionId in payload", async () => {
    const sent: any[] = [];
    const forwardedPayloads: Array<Record<string, unknown>> = [];

    const waitForSend = (expectedCount: number) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (sent.length >= expectedCount) return resolve();
          if (Date.now() > deadline) return reject(new Error("timed out waiting for ws.send"));
          setTimeout(poll, 5);
        };
        poll();
      });

    handlePidashBrowserSessionReload({
      ws: { send: (raw) => sent.push(JSON.parse(raw)) },
      parsed: {
        type: "session-reload",
        all: true,
        project: "proj-a",
        includeSessionId: "sess-browser-self",
        requestId: "req-inc-forward",
      },
      listenAddress: "127.0.0.1",
      remoteAddress: "127.0.0.1",
      piClients: new Map(),
      postReload: async (payload) => {
        forwardedPayloads.push(payload);
        return {
          ok: true,
          results: [
            { sessionId: "sess-browser-self", project: "proj-a", ok: true, reloaded: true, mode: "reload" },
          ],
        };
      },
    });

    await waitForSend(1);
    assert.deepEqual(forwardedPayloads, [
      { all: true, project: "proj-a", includeSessionId: "sess-browser-self" },
    ]);
    assert.equal(sent[0].type, "session-reload-result");
    assert.equal(sent[0].requestId, "req-inc-forward");
    assert.equal(sent[0].ok, true);
  });

  it("handlePidashBrowserSessionReload refuses subagentChild includeSessionId", () => {
    const subSent: any[] = [];
    let subPostCalled = false;
    const piClients = new Map<string, any>([
      [
        "sess-browser-subagent",
        {
          session: { sessionId: "sess-browser-subagent", subagentChild: true },
        },
      ],
    ]);

    handlePidashBrowserSessionReload({
      ws: { send: (raw) => subSent.push(JSON.parse(raw)) },
      parsed: {
        type: "session-reload",
        all: true,
        includeSessionId: "sess-browser-subagent",
        requestId: "req-inc-subagent",
      },
      listenAddress: "127.0.0.1",
      remoteAddress: "127.0.0.1",
      piClients,
      postReload: async () => {
        subPostCalled = true;
        return { ok: true, results: [] };
      },
    });

    assert.equal(subPostCalled, false);
    assert.equal(subSent.length, 1);
    assert.equal(subSent[0].type, "session-reload-result");
    assert.equal(subSent[0].requestId, "req-inc-subagent");
    assert.equal(subSent[0].ok, false);
    assert.equal(subSent[0].sessionId, "sess-browser-subagent");
    assert.equal(subSent[0].message, SUBAGENT_READ_ONLY_REASON);
  });
});

describe("coms_peer_reload self-reload guard & post-reload continuation (#2071)", () => {
  function setupComsGuardHarness(
    hubPort: number,
    client: Awaited<ReturnType<typeof connectPeerClient>>,
    sessionId: string,
    cwd = "/tmp/proj-2071",
  ) {
    withSavedEnv({
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const { pi, tools, commands, emit } = createFakePi();
    registerComs(pi, {
      wsHubUrl: `ws://127.0.0.1:${hubPort}/ws/peer`,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    publishWsHubClient(() => client, sessionId);

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string, level: string) {
          notices.push({ msg, level });
        },
      },
      sessionManager: { getSessionId: () => sessionId },
    };

    const reloadTool = tools.get("coms_peer_reload");
    assert.ok(reloadTool, "coms_peer_reload tool should be registered");
    const reloadCmd = commands.get("reload-peers");
    assert.ok(reloadCmd, "/reload-peers command should be registered");

    return { reloadTool, reloadCmd: reloadCmd!, emit, ctx, notices };
  }

  it("coms_peer_reload(self: true) returns selfQueued directive when caller reload queues", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-directive",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-directive");
    assert.match(reloadTool.description, /end your turn immediately/i);

    const res = await reloadTool.execute("t-2071-dir", { self: true }, undefined, undefined, ctx);
    assert.equal(res.details.ok, true);
    assert.equal(res.details.selfQueued, true);
    assert.match(res.content[0].text, /Self-reload is queued for THIS session/);
    assert.match(res.content[0].text, /Stop making tool calls now and finish your reply/);
  });

  it("coms_peer_reload(self: true) blocks subsequent tool calls in the same turn while queued", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-block",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-block");
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);

    await reloadTool.execute("t-2071-blk", { self: true }, undefined, undefined, ctx);

    const bashDecision = await emit("tool_call", { toolName: "bash" }, ctx);
    assert.equal(bashDecision?.block, true);
    assert.match(bashDecision?.reason ?? "", /Self-reload is queued for this session/);

    const codemodeDecision = await emit("tool_call", { toolName: "codemode" }, ctx);
    assert.equal(codemodeDecision?.block, true);
  });

  it("self-reload tool_call guard clears on agent_end", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-agent-end",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-agent-end");
    await reloadTool.execute("t-2071-ae", { self: true }, undefined, undefined, ctx);
    assert.equal((await emit("tool_call", { toolName: "read" }, ctx))?.block, true);

    await emit("agent_end", {}, ctx);
    assert.equal(await emit("tool_call", { toolName: "read" }, ctx), undefined);
  });

  it("self-reload tool_call guard clears on session_start", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-sess-start",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: true,
      reloaded: true,
      queued: true,
      mode: "reload",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-sess-start");
    await reloadTool.execute("t-2071-ss", { self: true }, undefined, undefined, ctx);
    assert.equal((await emit("tool_call", { toolName: "edit" }, ctx))?.block, true);

    await emit("session_start", { reason: "reload" }, ctx);
    assert.equal(await emit("tool_call", { toolName: "edit" }, ctx), undefined);
  });

  it("coms_peer_reload({ all: true }) without self does not arm same-turn guard", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-other-self",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    const otherPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-other-peer",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
      cname: "worker-a",
      supervised: true,
    });

    const receivedParams: Array<Record<string, unknown> | undefined> = [];
    otherPeer.handleRpc("session", "reload", async (params) => {
      receivedParams.push(params);
      return { ok: true, reloaded: true, queued: true, mode: "supervisor-restart" };
    });

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-other-self");
    const res = await reloadTool.execute("t-2071-all", { all: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.details.selfQueued, undefined);
    assert.doesNotMatch(res.content[0].text, /Self-reload is queued for THIS session/);
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);
    assert.equal(receivedParams.length, 1);
    assert.equal(receivedParams[0]?.continueAfterReload, undefined);
  });

  it("coms_peer_reload({ self: true, force: true }) does not arm same-turn guard", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-force",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    const receivedParams: Array<Record<string, unknown> | undefined> = [];
    selfClient.handleRpc("session", "reload", async (params) => {
      receivedParams.push(params);
      return { ok: true, reloaded: true, queued: false, mode: "reload" };
    });

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-force");
    const res = await reloadTool.execute("t-2071-force", { self: true, force: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.details.selfQueued, undefined);
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);
    assert.equal(receivedParams[0]?.force, true);
    assert.equal(receivedParams[0]?.continueAfterReload, true);
  });

  it("coms_peer_reload({ self: true }) does not arm same-turn guard when reload fails", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fail",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    selfClient.handleRpc("session", "reload", async () => ({
      ok: false,
      reloaded: false,
      queued: true,
      reason: "reload_unsupported",
    }));

    const { reloadTool, emit, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-fail");
    const res = await reloadTool.execute("t-2071-fail", { self: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, false);
    assert.equal(res.details.selfQueued, undefined);
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);
  });

  it("coms_peer_reload({ all: true, self: true }) forwards continueAfterReload exclusively to caller session", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fanout-self",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    const otherPeer = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-fanout-peer",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
      cname: "worker-fanout",
      supervised: true,
    });

    const receivedBySession = new Map<string, Record<string, unknown> | undefined>();
    selfClient.handleRpc("session", "reload", async (params) => {
      receivedBySession.set("sess-2071-fanout-self", params);
      return { ok: true, reloaded: true, queued: true, mode: "reload" };
    });
    otherPeer.handleRpc("session", "reload", async (params) => {
      receivedBySession.set("sess-2071-fanout-peer", params);
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    });

    const { reloadTool, ctx } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-fanout-self");
    const res = await reloadTool.execute("t-2071-fanout", { all: true, self: true }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.details.selfQueued, true);
    assert.equal(receivedBySession.get("sess-2071-fanout-self")?.continueAfterReload, true);
    assert.equal(receivedBySession.get("sess-2071-fanout-peer")?.continueAfterReload, undefined);
  });

  it("/reload-peers --self slash command omits continueAfterReload from peer RPC", async () => {
    const hub = await startHub();
    const selfClient = await connectPeerClient(hub.port, {
      sessionId: "sess-2071-slash",
      project: "tmp__proj-2071",
      cwd: "/tmp/proj-2071",
    });
    const receivedParams: Array<Record<string, unknown> | undefined> = [];
    selfClient.handleRpc("session", "reload", async (params) => {
      receivedParams.push(params);
      return { ok: true, reloaded: true, queued: true, mode: "reload" };
    });

    const { reloadCmd, emit, ctx, notices } = setupComsGuardHarness(hub.port, selfClient, "sess-2071-slash");
    await reloadCmd("--self", ctx);

    assert.equal(receivedParams.length, 1);
    assert.equal(receivedParams[0]?.continueAfterReload, undefined);
    assert.equal(await emit("tool_call", { toolName: "bash" }, ctx), undefined);
    assert.doesNotMatch(notices[0]?.msg ?? "", /Stop making tool calls now/);
  });

  it("ws-hub sends followUp continuation once on reload session_start after agent-initiated self reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-cont-");
    const sessionId = "sess-2071-cont-live";
    const oldHarness = createFakePi();
    const newHarness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(oldHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    let idle = false;
    const oldCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => idle,
      waitForIdle: async () => {},
      sessionManager: { getSessionId: () => sessionId },
      reload: async () => {
        await oldHarness.emit("session_shutdown", {}, oldCtx);
        registerWsHub(newHarness.pi, {
          reloadDispatchDelayMs: 5,
          selfReloadContinuationDelayMs: 10,
          stopProcessFn: () => false,
        });
        await newHarness.emit("session_start", { reason: "reload" }, newCtx);
        return true;
      },
    };
    const newCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };

    await oldHarness.emit("session_start", { reason: "startup" }, oldCtx);
    await sleep(100);
    await oldHarness.emit("agent_start", {}, oldCtx);

    const reloadRes = await hub.sessionsHandler.reloadSessions({
      sessionId,
      continueSessionId: sessionId,
    });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.results[0]?.queued, true);

    idle = true;
    await oldHarness.emit("agent_end", {}, oldCtx);
    assert.equal(oldHarness.sentUserMessages.length, 1);
    assert.equal(oldHarness.sentUserMessages[0].content, "/ws-reload");

    const wsReloadCmd = oldHarness.commands.get("ws-reload");
    assert.ok(wsReloadCmd, "/ws-reload should be registered");
    await wsReloadCmd!("", oldCtx);

    await sleep(50);
    const contMsgs = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 1);
    assert.deepEqual(contMsgs[0].opts, { triggerTurn: true, deliverAs: "followUp" });
    assert.deepEqual(contMsgs[0].message.details, { source: "coms_peer_reload", triggerTurn: true });
    assert.equal(contMsgs[0].message.content, "Runtime reloaded — continue pending work on the new code.");

    // Subsequent manual /reload must not re-fire the consumed marker.
    await newHarness.emit("session_start", { reason: "reload" }, newCtx);
    await sleep(50);
    const contMsgsAfterManual = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgsAfterManual.length, 1);

    await newHarness.emit("session_shutdown", {}, newCtx);
  });

  it("ws-hub sends non-triggering visible notice when a busy non-self interactive session reloads from outside", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-busy-other-");
    const sessionId = "sess-2071-busy-other";
    const oldHarness = createFakePi();
    const newHarness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(oldHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    let idle = false;
    const newCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };
    const oldCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => idle,
      waitForIdle: async () => {},
      sessionManager: { getSessionId: () => sessionId },
      reload: async () => {
        await oldHarness.emit("session_shutdown", {}, oldCtx);
        registerWsHub(newHarness.pi, {
          reloadDispatchDelayMs: 5,
          selfReloadContinuationDelayMs: 10,
          stopProcessFn: () => false,
        });
        await newHarness.emit("session_start", { reason: "reload" }, newCtx);
        return true;
      },
    };

    await oldHarness.emit("session_start", { reason: "startup" }, oldCtx);
    await sleep(100);
    await oldHarness.emit("agent_start", {}, oldCtx);

    const res = await httpJson(hub.port, "POST", "/api/reload", { body: { sessionId } });
    assert.equal(res.status, 200);
    assert.equal(res.body.results[0]?.queued, true);

    idle = true;
    await oldHarness.emit("agent_end", {}, oldCtx);
    await oldHarness.commands.get("ws-reload")!("", oldCtx);
    await sleep(50);

    const noticeMsgs = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(noticeMsgs.length, 1);
    assert.deepEqual(noticeMsgs[0].opts, { triggerTurn: false });
    assert.equal(noticeMsgs[0].message.display, true);
    assert.equal(noticeMsgs[0].message.content, "Runtime reloaded (extensions refreshed).");
    await newHarness.emit("session_shutdown", {}, newCtx);
  });

  it("ws-hub preserves pending self-reload continuation across a second reload within the delay window", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-double-reload-");
    const sessionId = "sess-2071-double-reload";
    const firstHarness = createFakePi();
    const secondHarness = createFakePi();
    const thirdHarness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(firstHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 80,
      stopProcessFn: () => false,
    });

    const secondCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };
    const thirdCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };
    const firstCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      sessionManager: { getSessionId: () => sessionId },
      reload: async () => {
        await firstHarness.emit("session_shutdown", {}, firstCtx);
        registerWsHub(secondHarness.pi, {
          reloadDispatchDelayMs: 5,
          selfReloadContinuationDelayMs: 80,
          stopProcessFn: () => false,
        });
        await secondHarness.emit("session_start", { reason: "reload" }, secondCtx);
        return true;
      },
    };

    await firstHarness.emit("session_start", { reason: "startup" }, firstCtx);
    await sleep(100);

    await hub.sessionsHandler.reloadSessions({ sessionId, continueSessionId: sessionId });
    await sleep(25);
    await firstHarness.commands.get("ws-reload")!("", firstCtx);

    // Before the 80ms delay elapses, simulate a second reload (e.g. manual /reload) replacing secondHarness.
    await sleep(15);
    await secondHarness.emit("session_shutdown", {}, secondCtx);
    registerWsHub(thirdHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 20,
      stopProcessFn: () => false,
    });
    await thirdHarness.emit("session_start", { reason: "reload" }, thirdCtx);

    await sleep(110);
    const secondMsgs = secondHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    const thirdMsgs = thirdHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(secondMsgs.length, 0);
    assert.equal(thirdMsgs.length, 1);
    assert.deepEqual(thirdMsgs[0].opts, { triggerTurn: true, deliverAs: "followUp" });
    assert.equal(thirdMsgs[0].message.content, "Runtime reloaded — continue pending work on the new code.");

    await thirdHarness.emit("session_shutdown", {}, thirdCtx);
  });

  it("ws-hub skips reload notice on manual reload without ws-hub marker", async () => {
    const cwd = makeTmpDir("pi-ws-2071-manual-");
    const harness = createFakePi();

    withSavedEnv({
      PI_WS_DISABLE: "1",
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(harness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-2071-manual" },
    };

    await harness.emit("session_start", { reason: "reload" }, ctx);
    await sleep(50);

    const contMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 0);
    await harness.emit("session_shutdown", {}, ctx);
  });

  it("ws-hub sends non-triggering visible notice when an idle non-self session reloads via POST /api/reload", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-pidash-");
    const sessionId = "sess-2071-pidash";
    const oldHarness = createFakePi();
    const newHarness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(oldHarness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const newCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };
    const oldCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      sessionManager: { getSessionId: () => sessionId },
      reload: async () => {
        await oldHarness.emit("session_shutdown", {}, oldCtx);
        registerWsHub(newHarness.pi, {
          reloadDispatchDelayMs: 5,
          selfReloadContinuationDelayMs: 10,
          stopProcessFn: () => false,
        });
        await newHarness.emit("session_start", { reason: "reload" }, newCtx);
        return true;
      },
    };

    await oldHarness.emit("session_start", { reason: "startup" }, oldCtx);
    await sleep(100);

    const res = await httpJson(hub.port, "POST", "/api/reload", { body: { sessionId } });
    assert.equal(res.status, 200);
    assert.equal(res.body.results[0]?.queued, false);
    await sleep(30);

    await oldHarness.commands.get("ws-reload")!("", oldCtx);
    await sleep(50);

    const noticeMsgs = newHarness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(noticeMsgs.length, 1);
    assert.deepEqual(noticeMsgs[0].opts, { triggerTurn: false });
    assert.equal(noticeMsgs[0].message.display, true);
    assert.equal(noticeMsgs[0].message.content, "Runtime reloaded (extensions refreshed).");
    await newHarness.emit("session_shutdown", {}, newCtx);
  });

  it("ws-hub clears reload notice marker when ctx.reload refuses", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-refuse-");
    const sessionId = "sess-2071-refuse";
    const harness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(harness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      reload: async () => false,
      sessionManager: { getSessionId: () => sessionId },
    };

    await harness.emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    await hub.sessionsHandler.reloadSessions({ sessionId, continueSessionId: sessionId });
    await sleep(30);

    await harness.commands.get("ws-reload")!("", ctx);
    await harness.emit("session_start", { reason: "reload" }, ctx);
    await sleep(50);

    const contMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 0);
    await harness.emit("session_shutdown", {}, ctx);
  });

  it("ws-hub clears reload notice marker when ctx.reload throws", async () => {
    const hub = await startHub();
    const cwd = makeTmpDir("pi-ws-2071-throw-");
    const sessionId = "sess-2071-throw";
    const harness = createFakePi();

    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    registerWsHub(harness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      waitForIdle: async () => {},
      reload: async () => {
        throw new Error("reload failed");
      },
      sessionManager: { getSessionId: () => sessionId },
    };

    await harness.emit("session_start", { reason: "startup" }, ctx);
    await sleep(100);

    await hub.sessionsHandler.reloadSessions({ sessionId, continueSessionId: sessionId });
    await sleep(30);

    await harness.commands.get("ws-reload")!("", ctx);
    await harness.emit("session_start", { reason: "reload" }, ctx);
    await sleep(50);

    const contMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 0);
    await harness.emit("session_shutdown", {}, ctx);
  });

  it("ws-hub skips expired reload notice marker beyond TTL", async () => {
    const cwd = makeTmpDir("pi-ws-2071-ttl-");
    const sessionId = "sess-2071-ttl";
    const harness = createFakePi();

    withSavedEnv({
      PI_WS_DISABLE: "1",
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
    });

    const sym = Symbol.for("pi.wsHub.reloadNotice");
    const g = globalThis as Record<symbol, unknown>;
    const map = new Map<string, { requestedAt: number; triggerTurn: boolean; source: string }>([
      [sessionId, { requestedAt: Date.now() - 120_000, triggerTurn: true, source: "coms_peer_reload" }],
    ]);
    g[sym] = map;

    registerWsHub(harness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => sessionId },
    };

    await harness.emit("session_start", { reason: "reload" }, ctx);
    await sleep(50);

    const contMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(contMsgs.length, 0);
    assert.equal(map.has(sessionId), false);
    await harness.emit("session_shutdown", {}, ctx);
  });

  it("supervised peer restart with PI_PEER_RELOADED=1 emits visible reload notice once without triggering a turn", async () => {
    const cwd = makeTmpDir("pi-ws-2071-sup-reloaded-");
    const harness = createFakePi();

    withSavedEnv({
      PI_WS_DISABLE: "1",
      PI_COMS_SUPERVISED_PEER: "1",
      PI_PEER_RELOADED: "1",
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
    });

    registerWsHub(harness.pi, {
      reloadDispatchDelayMs: 5,
      selfReloadContinuationDelayMs: 10,
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd,
      hasUI: false,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-2071-sup-reloaded" },
    };

    await harness.emit("session_start", { reason: "startup" }, ctx);
    assert.equal(process.env.PI_PEER_RELOADED, undefined);

    const firstMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(firstMsgs.length, 1);
    assert.deepEqual(firstMsgs[0].opts, { triggerTurn: false });
    assert.equal(firstMsgs[0].message.display, true);
    assert.equal(firstMsgs[0].message.content, "Runtime reloaded (extensions refreshed).");

    // Subsequent session_start in the same process must not repeat the notice.
    await harness.emit("session_start", { reason: "resume" }, ctx);
    const secondMsgs = harness.sentMessages.filter((m) => m.message?.customType === "ws-reload-done");
    assert.equal(secondMsgs.length, 1);
    await harness.emit("session_shutdown", {}, ctx);
  });

  it("buildPodmanRunArgs sets PI_PEER_RELOADED=1 only when reloaded is true", () => {
    const dir = makeTmpDir("pi-podman-reloaded-flag-");
    const baseOpts = {
      containerName: "pi-peer-test-reloaded",
      imageTag: "localhost/pi-peer:test",
      uid: 1000,
      gid: 1000,
      piConfigDir: dir,
      agentDir: dir,
      entrypointPath: path.join(dir, "entrypoint.sh"),
      workspacePath: dir,
      comsDir: dir,
      cname: "worker-rel",
      project: "proj-rel",
    };

    const initialArgs = buildPodmanRunArgs(baseOpts);
    assert.equal(initialArgs.includes("PI_PEER_RELOADED=1"), false);

    const reloadArgs = buildPodmanRunArgs({ ...baseOpts, reloaded: true });
    assert.equal(reloadArgs.includes("PI_PEER_RELOADED=1"), true);
  });
});
