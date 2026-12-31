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
import {
  startPidashServer,
  type PidashServerHandle,
} from "../../../scripts/pidash-server.ts";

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
  fs.writeFileSync(settingsPath, JSON.stringify({ pi_ws_port: opts.wsPort }));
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
  async function registerAsyncWorker(wsPort: number, sessionId: string, dir: string, id = "async-worker-1") {
    const worker = await connectWs(`ws://127.0.0.1:${wsPort}/ws/client`);
    await worker.waitFor((m) => m.type === "welcome", "worker welcome");
    worker.send({
      type: "event",
      domain: "runtime",
      event: "async.register",
      sessionId,
      payload: {
        id,
        name: "Quality Review",
        agent: "code-reviewer-quality",
        mode: "async",
        task: "Review diff",
        cwd: dir,
        sessionId,
        startedAt: Date.now(),
      },
      ts: new Date().toISOString(),
    });
    worker.send({
      type: "event",
      domain: "runtime",
      event: "async.event",
      sessionId,
      payload: {
        id,
        event: { type: "tool_execution_start", toolName: "read" },
      },
      ts: new Date().toISOString(),
    });
    return worker;
  }

  function createBarePidashPi() {
    const events = new EventEmitter();
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi: any = {
      events,
      on(ev: string, fn: (...args: any[]) => any) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand() {},
      getFlag() { return undefined; },
      getSessionName() { return "Unified"; },
      getThinkingLevel() { return "medium"; },
    };
    return { pi, events, handlers };
  }

  it("replays pending UI requests on watch via pi-ws-server", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session hydrated on pidash-server");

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

    const uiReq = await browser.waitFor(
      (m) => m.type === "extension_ui_request" && m.id === "ask-int-1",
      "pending extension_ui_request replay",
    );
    assert.equal(uiReq.title, "Proceed?");
  });

  it("sends the open questions of a session that the browser does not watch", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");
    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);

    browser.send({ type: "pending-prompts", sessionId: "not-a-session" });
    browser.send({ type: "pending-prompts", sessionId: fakePi.sessionId });
    const none = await browser.waitFor((m) => m.type === "pending-prompts", "empty answer");
    assert.deepEqual([none.sessionId, none.requests], [fakePi.sessionId, []]);

    fakePi.events.emit("pidash:ui-request", { type: "extension_ui_request", id: "ask-overview", method: "select", title: "Which?", options: ["A", "B"] });
    await waitUntil(
      () => wsServer.runtimeHandler.getPiClients().get(fakePi.sessionId)?.pendingUiRequests.has("ask-overview") === true,
      "question stored on pi-ws-server",
    );
    browser.send({ type: "pending-prompts", sessionId: fakePi.sessionId });
    const open = await browser.waitFor((m) => m.type === "pending-prompts" && m.requests.length > 0, "open question");
    assert.deepEqual(open.requests[0].options, ["A", "B"]);
    assert.equal(browser.messages.some((m) => m.type === "session_snapshot"), false);

    browser.send({ type: "extension_ui_response", sessionId: fakePi.sessionId, id: "ask-overview", value: "B" });
    await waitUntil(() => fakePi.uiResponses.length === 1, "answer delivered without a watch");
    assert.equal(fakePi.uiResponses[0].value, "B");
  });

  it("round-trips browser extension UI response through pi-ws-server RPC", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });
    await browser.waitFor((m) => m.type === "session_snapshot", "initial snapshot");

    browser.send({ type: "extension_ui_response", sessionId: fakePi.sessionId, id: "ask-rpc-1", confirmed: true });
    await waitUntil(() => fakePi.uiResponses.length === 1, "ui_response delivered to pi session");

    assert.equal(fakePi.uiResponses[0].id, "ask-rpc-1");
    assert.equal(fakePi.uiResponses[0].confirmed, true);
  });

  it("marks async subagent failed when worker disconnects without async.complete", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    const worker = await registerAsyncWorker(wsServer.port, fakePi.sessionId, dir);
    await browser.waitFor((m) => m.type === "async_agent_event" && m.id === "async-worker-1", "async_agent_event");

    worker.ws.terminate();
    const failed = await browser.waitFor(
      (m) => m.type === "async_agent_complete" && m.id === "async-worker-1",
      "async_agent_complete on worker drop",
    );
    assert.equal(failed.success, false);
    await waitUntil(async () => (await httpJson(wsServer.port, "/api/agents")).body.count === 0, "agent removed");
  });

  it("merges runtime capability onto the canonical ws-hub /ws/peer client", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const canonicalSid = "sess-unified-1";
    const sharedClient = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: { sessionId: canonicalSid, project: "test-proj", cwd: dir, capabilities: ["session"] },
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

    const { pi: pidashPi, handlers: pidashHandlers } = createBarePidashPi();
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

  it("redacts cwd to basename on remote /api/crons queries", async () => {
    const dir = makeTmpDir("ws-pidash-remote-");
    const wsServer = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: (req) => !req.headers.authorization,
    });
    wsServers.push(wsServer);
    const remoteToken = wsServer.tokenStore.mint({ role: "client", label: "remote-check" });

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

  it("tells the browser that a session has ended when the hub does not know it", async () => {
    const { pidash } = await startStack();
    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: "non-existent-session" });

    const errMsg = await browser.waitFor(
      (m) => m.type === "error" && m.code === "session_ended" && m.sessionId === "non-existent-session",
      "session_ended error frame",
    );
    assert.equal(errMsg.code, "session_ended");
    assert.equal(errMsg.sessionId, "non-existent-session");
  });
});
