/**
 * Real-contract integration tests for Issue #1893:
 * `registerPidash` -> `pi-ws-server` (`runtime-handler`) -> `pidash-server` -> `/ws/browser` & `/api/*`.
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })` and real `startPidashServer({ port: 0 })`
 * over real HTTP and WebSocket connections.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { startPiWsServer, type PiWsServerHandle, type StartPiWsServerOptions } from "../../../scripts/pi-ws-server.ts";
import { startPidashServer, type PidashServerHandle } from "../../../scripts/pidash-server.ts";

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

function httpJson(
  port: number,
  pathname: string,
  opts: { headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method: "GET", headers: opts.headers, agent: false },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { raw += chunk; });
        res.on("end", () => {
          let body: any = null;
          try { body = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function connectWs(url: string, headers?: Record<string, string>): Promise<{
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
            if (existing) { res(existing); return; }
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
  const dir = makeTmpDir("ws-pidash-int-");
  const wsServer = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null, ...wsOpts });
  wsServers.push(wsServer);

  const piWsUrl = `ws://127.0.0.1:${wsServer.port}/ws/client`;
  const pidash = await startPidashServer({
    port: 0,
    bind: "127.0.0.1",
    piWsUrl,
    enableDiscord: false,
    registerSignalHandlers: false,
    enableDebugLogFile: false,
  });
  pidashServers.push(pidash);
  await pidash.waitForHubReady();

  return { dir, wsServer, pidash };
}

function attachFakePiSession(opts: { dir: string; wsPort: number; supervised?: boolean }) {
  const prevEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
    PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
    PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
    PI_WS_HOST: process.env.PI_WS_HOST,
    PI_WS_PORT: process.env.PI_WS_PORT,
  };
  const settingsPath = path.join(opts.dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ pidash_enable: true, pi_ws_port: opts.wsPort }));
  setGlobalSettingsPath(settingsPath);
  clearSettingsCache();
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_PIDASH_HOST;
  delete process.env.PI_PIDASH_PORT;
  delete process.env.PI_WS_HOST;
  delete process.env.PI_WS_PORT;
  if (opts.supervised) process.env.PI_COMS_SUPERVISED_PEER = "1";
  else delete process.env.PI_COMS_SUPERVISED_PEER;

  const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => void>>();
  const events = new EventEmitter();
  const sentUserMessages: Array<{ content: unknown; opts: unknown }> = [];
  const uiResponses: any[] = [];
  let abortCount = 0;

  events.on("pidash:ui-response", (resp) => uiResponses.push(resp));

  const pi = {
    events,
    on: (name: string, fn: (ev: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    getFlag: () => undefined,
    sendUserMessage: (content: unknown, sendOpts: unknown) => {
      sentUserMessages.push({ content, opts: sendOpts });
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    mode: opts.supervised ? "rpc" : "tui",
    hasUI: !opts.supervised,
    cwd: opts.dir,
    model: { id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 128000 },
    sessionManager: {
      getEntries: () => [],
      getSessionFile: () => path.join(opts.dir, "session.jsonl"),
      getSessionId: () => "pi-sess-int-1",
    },
    abort: () => { abortCount++; },
  };

  registerPidash(pi, {
    wsHubPort: opts.wsPort,
    fetchGitStatus: async () => ({ branch: "feat/test", dirty: false, changes: 0 }),
    fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
  });

  const emitPi = (name: string, ev: unknown) => {
    for (const fn of handlers.get(name) ?? []) fn(ev, ctx);
  };

  cleanups.push(() => {
    emitPi("session_shutdown", { reason: "test_end" });
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  return {
    ctx,
    events,
    emitPi,
    sentUserMessages,
    uiResponses,
    getAbortCount: () => abortCount,
    sessionId: `${process.pid}:${process.cwd()}`,
  };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    try { fn(); } catch {}
  }
  for (const s of sockets.splice(0)) {
    try { s.terminate(); } catch {}
  }
  for (const p of pidashServers.splice(0)) {
    try { await p.stop(); } catch {}
  }
  for (const w of wsServers.splice(0)) {
    try { await w.stop(); } catch {}
  }
  for (const d of tmpDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("pi-ws-server runtime-handler <-> pidash-server real contract (#1893)", () => {
  it("streams transcript deltas and pending UI prompts into session_snapshot via pi-ws-server", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session hydrated on pidash-server");

    fakePi.emitPi("message_start", { message: { role: "assistant", content: [] } });
    fakePi.emitPi("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "Hello from pi-ws-server!" },
    });
    fakePi.emitPi("message_end", { message: { role: "assistant", model: "gemini-4-neon" } });
    fakePi.events.emit("pidash:ui-request", {
      type: "extension_ui_request",
      id: "ask-int-1",
      method: "confirm",
      title: "Proceed?",
    });

    await waitUntil(
      () => wsServer.runtimeHandler.getPiClients().get(fakePi.sessionId)?.pendingUiRequests.has("ask-int-1") === true,
      "pending UI request stored on pi-ws-server",
    );

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });

    const snap = await browser.waitFor((m) => m.type === "session_snapshot", "session_snapshot");
    assert.ok(
      Array.isArray(snap.messages) &&
        snap.messages.some((m: { text?: string }) => String(m.text ?? "").includes("Hello from pi-ws-server!")),
    );
    const uiReq = await browser.waitFor(
      (m) => m.type === "extension_ui_request" && m.id === "ask-int-1",
      "pending extension_ui_request replay",
    );
    assert.equal(uiReq.title, "Proceed?");

    const sessionsRes = await httpJson(pidash.port, "/api/sessions");
    assert.equal(sessionsRes.status, 200);
    assert.ok(sessionsRes.body.some((s: { sessionId: string }) => s.sessionId === fakePi.sessionId));
  });

  it("round-trips browser steer prompt, abort command, and UI response through pi-ws-server RPC", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });
    await browser.waitFor((m) => m.type === "session_snapshot", "initial snapshot");

    browser.send({ type: "prompt", sessionId: fakePi.sessionId, text: "steer now", delivery: "steer" });
    browser.send({ type: "pidash-command", sessionId: fakePi.sessionId, command: "abort" });
    browser.send({ type: "extension_ui_response", sessionId: fakePi.sessionId, id: "ask-rpc-1", confirmed: true });

    await waitUntil(
      () => fakePi.sentUserMessages.length === 1 && fakePi.getAbortCount() === 1 && fakePi.uiResponses.length === 1,
      "steer + abort + ui_response delivered to pi session",
    );

    assert.equal(fakePi.sentUserMessages[0].content, "steer now");
    assert.deepEqual(fakePi.sentUserMessages[0].opts, { deliverAs: "steer" });
    assert.equal(fakePi.getAbortCount(), 1);
    assert.equal(fakePi.uiResponses[0].id, "ask-rpc-1");
    assert.equal(fakePi.uiResponses[0].confirmed, true);
  });

  it("tracks async subagents on pi-ws-server, exposes /api/agents on both servers, and fails card on worker drop", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    const worker = await connectWs(`ws://127.0.0.1:${wsServer.port}/ws/client`);
    await worker.waitFor((m) => m.type === "welcome", "worker welcome");

    worker.send({
      type: "event",
      domain: "runtime",
      event: "async.register",
      sessionId: fakePi.sessionId,
      payload: {
        id: "async-worker-1",
        name: "Quality Review",
        agent: "code-reviewer-quality",
        mode: "async",
        task: "Review diff",
        cwd: dir,
        sessionId: fakePi.sessionId,
        startedAt: Date.now(),
      },
      ts: new Date().toISOString(),
    });
    worker.send({
      type: "event",
      domain: "runtime",
      event: "async.event",
      sessionId: fakePi.sessionId,
      payload: {
        id: "async-worker-1",
        event: { type: "tool_execution_start", toolName: "read" },
      },
      ts: new Date().toISOString(),
    });

    await browser.waitFor((m) => m.type === "async_agent_event" && m.id === "async-worker-1", "async_agent_event");

    const wsAgents = await httpJson(wsServer.port, "/api/agents");
    assert.equal(wsAgents.status, 200);
    assert.equal(wsAgents.body.count, 1);
    assert.equal(wsAgents.body.agents[0].id, "async-worker-1");
    assert.equal(wsAgents.body.agents[0].currentTool, "read");

    const dashAgents = await httpJson(pidash.port, `/api/agents?cwd=${encodeURIComponent(dir)}`);
    assert.equal(dashAgents.status, 200);
    assert.equal(dashAgents.body.count, 1);
    assert.equal(dashAgents.body.agents[0].id, "async-worker-1");
    assert.equal(dashAgents.body.agents[0].currentTool, "read");

    // Abrupt worker disconnect without async.complete must finalize card as failed
    worker.ws.terminate();
    const failed = await browser.waitFor(
      (m) => m.type === "async_agent_complete" && m.id === "async-worker-1",
      "async_agent_complete on worker drop",
    );
    assert.equal(failed.success, false);

    await waitUntil(async () => (await httpJson(wsServer.port, "/api/agents")).body.count === 0, "agent removed");
  });

  it("propagates live cron-status snapshots to both pi-ws-server and pidash-server /api/crons", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    fakePi.events.emit("pidash:cron-status", {
      count: 2,
      tasks: [
        { id: "session:c1", scope: "session", description: "Poll PRs", schedule: "every 5m", paused: false, runCount: 3 },
        { id: "session:c2", scope: "session", description: "Nightly check", schedule: "daily 02:00", paused: true, runCount: 0 },
      ],
    });

    await waitUntil(
      async () => (await httpJson(pidash.port, `/api/crons?cwd=${encodeURIComponent(dir)}`)).body.total === 2,
      "live crons reflected in pidash /api/crons",
    );

    const wsCrons = await httpJson(wsServer.port, `/api/crons?cwd=${encodeURIComponent(dir)}`);
    assert.equal(wsCrons.status, 200);
    assert.equal(wsCrons.body.total, 2);
    assert.equal(wsCrons.body.count, 2);
    assert.equal(wsCrons.body.active, 1);
    assert.equal(wsCrons.body.paused, 1);
    assert.equal(wsCrons.body.crons.length, 2);
    assert.equal(wsCrons.body.tasks.length, 2);

    const dashCrons = await httpJson(pidash.port, `/api/crons?cwd=${encodeURIComponent(dir)}`);
    assert.equal(dashCrons.status, 200);
    assert.equal(dashCrons.body.total, 2);
    assert.equal(dashCrons.body.count, 2);
    assert.equal(dashCrons.body.active, 1);
    assert.equal(dashCrons.body.paused, 1);
    assert.equal(dashCrons.body.crons.length, 2);
    assert.equal(dashCrons.body.tasks.length, 2);
  });

  it("shares one canonical /ws/peer WsHubClient across ws-hub and pidash with merged capabilities", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const canonicalSid = "sess-unified-1";
    const sharedClient = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: {
        sessionId: canonicalSid,
        project: "test-proj",
        cwd: dir,
        capabilities: ["session"],
      },
      reconnect: false,
    });
    cleanups.push(() => {
      sharedClient.close();
      resetSessionBridge({ all: true });
    });

    const welcomed = new Promise<void>((resolve) => {
      sharedClient.onWelcome(() => resolve());
    });
    sharedClient.connect();
    await welcomed;
    cleanups.push(publishWsHubClient(() => sharedClient, canonicalSid));

    // Attach PiDash (without explicit wsHubUrl/port so it reuses the published shared client)
    const pidashEvents = new EventEmitter();
    const pidashHandlers = new Map<string, Array<(...args: any[]) => any>>();
    const pidashPi: any = {
      events: pidashEvents,
      on(ev: string, fn: (...args: any[]) => any) {
        const list = pidashHandlers.get(ev) ?? [];
        list.push(fn);
        pidashHandlers.set(ev, list);
      },
      registerCommand() {},
      getFlag() { return undefined; },
      getSessionName() { return "Unified"; },
      getThinkingLevel() { return "medium"; },
    };
    registerPidash(pidashPi, {
      probeHealthFn: async () => true,
      fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
      fetchWorktreeSummary: async () => ({ worktreeCount: 1, worktreeDirtyCount: 0, inLinkedWorktree: false }),
      periodicStatusTickMs: 60_000,
    });
    const ctx: any = {
      cwd: dir,
      hasUI: false,
      mode: "tui",
      isIdle: () => true,
      model: { id: "claude-sonnet", name: "Claude Sonnet", contextWindow: 200_000, reasoning: true },
      sessionManager: { getSessionId: () => canonicalSid, getSessionFile: () => "", getEntries: () => [], getLeafId: () => null, getEntryCount: () => 0 },
      ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
    };
    for (const fn of pidashHandlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }
    await waitUntil(() => pidash.piClients.has(canonicalSid), "pidash registered under canonical sessionId");

    await waitUntil(async () => {
      const res = await httpJson(wsServer.port, "/api/sessions");
      const s = res.body.sessions?.[0];
      return res.body.sessions?.length === 1 && s?.capabilities?.includes("runtime");
    }, "single merged session in /api/sessions");

    const sessionsRes = await httpJson(wsServer.port, "/api/sessions");
    assert.equal(sessionsRes.body.sessions.length, 1);
    assert.equal(sessionsRes.body.sessions[0].sessionId, canonicalSid);
    for (const cap of ["session", "runtime"]) {
      assert.ok(sessionsRes.body.sessions[0].capabilities.includes(cap), `missing capability ${cap}`);
    }
  });

  it("retires legacy /ws/pi & /ws/async on pidash-server and redacts remote /api/agents & /api/crons on pi-ws-server", async () => {
    const dir = makeTmpDir("ws-pidash-remote-");
    const wsServer = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: (req) => !req.headers.authorization,
    });
    wsServers.push(wsServer);
    const remoteToken = wsServer.tokenStore.mint({ role: "client", label: "remote-check" });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${wsServer.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
      enableDebugLogFile: false,
    });
    pidashServers.push(pidash);
    await pidash.waitForHubReady();

    // Legacy /ws/pi and /ws/async upgrades on pidash-server must be rejected
    for (const legacyPath of ["/ws/pi", "/ws/async"]) {
      const rejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${pidash.port}${legacyPath}`);
        sockets.push(ws);
        ws.on("open", () => resolve(false));
        ws.on("error", () => resolve(true));
        ws.on("close", () => resolve(true));
      });
      assert.equal(rejected, true, `expected ${legacyPath} to be rejected on pidash-server`);
    }

    // Remote caller on pi-ws-server gets redacted basename cwd (never full host path)
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => wsServer.runtimeHandler.getPiClients().has(fakePi.sessionId), "session registered on hub");
    fakePi.events.emit("pidash:cron-status", {
      count: 1,
      tasks: [{ id: "session:c-remote", scope: "session", description: "Check", paused: false, runCount: 1 }],
    });
    await waitUntil(() => wsServer.runtimeHandler.getCronSnapshots().length === 1, "cron stored on hub");

    const remoteCrons = await httpJson(wsServer.port, "/api/crons", {
      headers: { Authorization: `Bearer ${remoteToken.token}` },
    });
    assert.equal(remoteCrons.status, 200);
    assert.equal(remoteCrons.body.sessions.length, 1);
    assert.equal(remoteCrons.body.sessions[0].cwd, path.basename(dir));
  });
});
