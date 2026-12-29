/**
 * Real-contract integration tests for Issue #1893:
 * `registerPidash` -> `pi-ws-server` (`runtime-handler`) -> `pidash-server` -> `/ws/browser` & `/api/*`.
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })` and real `startPidashServer({ port: 0 })`
 * over real HTTP and WebSocket connections.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { createWsHubDiscordBridge } from "../../../extensions/pidash/discord-ws-hub.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { collectDaemons } from "../../../scripts/pidash-api.ts";
import { startPiWsServer, type PiWsServerHandle, type StartPiWsServerOptions } from "../../../scripts/pi-ws-server.ts";
import {
  resolvePiWsClientUrl,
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

  it("streams transcript deltas into session_snapshot via pi-ws-server", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session hydrated on pidash-server");

    fakePi.emitPi("message_start", { message: { role: "assistant", content: [] } });
    fakePi.emitPi("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "Hello from pi-ws-server!" },
    });
    fakePi.emitPi("message_end", { message: { role: "assistant", model: "gemini-4-neon" } });

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });

    const snap = await browser.waitFor((m) => m.type === "session_snapshot", "session_snapshot");
    assert.ok(
      Array.isArray(snap.messages) &&
        snap.messages.some((m: { text?: string }) => String(m.text ?? "").includes("Hello from pi-ws-server!")),
    );
  });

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

  it("round-trips browser steer prompt through pi-ws-server RPC", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });
    await browser.waitFor((m) => m.type === "session_snapshot", "initial snapshot");

    browser.send({ type: "prompt", sessionId: fakePi.sessionId, text: "steer now", delivery: "steer" });
    await waitUntil(() => fakePi.sentUserMessages.length === 1, "steer delivered to pi session");

    assert.equal(fakePi.sentUserMessages[0].content, "steer now");
    assert.deepEqual(fakePi.sentUserMessages[0].opts, { deliverAs: "steer" });
  });

  it("round-trips browser abort command through pi-ws-server RPC", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });

    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: fakePi.sessionId });
    await browser.waitFor((m) => m.type === "session_snapshot", "initial snapshot");

    browser.send({ type: "pidash-command", sessionId: fakePi.sessionId, command: "abort" });
    await waitUntil(() => fakePi.getAbortCount() === 1, "abort delivered to pi session");
    assert.equal(fakePi.getAbortCount(), 1);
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

  it("exposes registered async subagents on pi-ws-server /api/agents", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    await registerAsyncWorker(wsServer.port, fakePi.sessionId, dir);
    await browser.waitFor((m) => m.type === "async_agent_event" && m.id === "async-worker-1", "async_agent_event");

    const wsAgents = await httpJson(wsServer.port, "/api/agents");
    assert.equal(wsAgents.status, 200);
    assert.equal(wsAgents.body.count, 1);
    assert.equal(wsAgents.body.agents[0].id, "async-worker-1");
    assert.equal(wsAgents.body.agents[0].currentTool, "read");
  });

  it("mirrors registered async subagents onto pidash-server /api/agents", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => pidash.piClients.has(fakePi.sessionId), "session registered");

    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    await registerAsyncWorker(wsServer.port, fakePi.sessionId, dir);
    await browser.waitFor((m) => m.type === "async_agent_event" && m.id === "async-worker-1", "async_agent_event");

    const dashAgents = await httpJson(pidash.port, `/api/agents?cwd=${encodeURIComponent(dir)}`);
    assert.equal(dashAgents.status, 200);
    assert.equal(dashAgents.body.count, 1);
    assert.equal(dashAgents.body.agents[0].id, "async-worker-1");
    assert.equal(dashAgents.body.agents[0].currentTool, "read");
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

  it("registers async-runner worker against a hub-registered Pi session UUID", async () => {
    const { dir, wsServer } = await startStack();
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440001";
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: { sessionId: canonicalUuid, project: "test-proj", cwd: dir, capabilities: ["runtime"] },
      reconnect: false,
    });
    cleanups.push(() => peer.close());
    const welcomed = new Promise<void>((resolve) => peer.onWelcome(() => resolve()));
    peer.connect();
    await welcomed;
    peer.send({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: canonicalUuid,
      payload: { type: "register", sessionId: canonicalUuid, pid: process.pid, cwd: dir, model: "m" },
      ts: new Date().toISOString(),
    });
    await waitUntil(() => wsServer.runtimeHandler.getPiClients().has(canonicalUuid), "UUID peer registered");

    const workerDir = path.join(dir, "worker-uuid");
    const resultPath = path.join(dir, "results", "uuid-job.json");
    const configPath = path.join(dir, "async-cfg-uuid.json");
    fs.mkdirSync(workerDir, { recursive: true });

    const childScript = `
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "bash" }) + "\\n");
      }, 150);
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } }) + "\\n");
        process.exit(0);
      }, 600);
    `;
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        id: "uuid-job-1",
        name: "UUID Job",
        agent: "worker",
        task: "Check hub registration",
        cwd: dir,
        sessionId: `${process.pid}:${dir}`,
        piSessionId: canonicalUuid,
        resultPath,
        workerDir,
        piCommand: process.execPath,
        piArgs: ["-e", childScript],
      }),
      "utf8",
    );

    const runnerPath = path.resolve("extensions/orchestrator/async-runner.ts");
    const child = spawn(process.execPath, ["--import", "tsx", runnerPath, configPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_WS_PORT: String(wsServer.port), PI_WS_HOST: "127.0.0.1" },
    });
    cleanups.push(() => { try { child.kill("SIGKILL"); } catch {} });

    await waitUntil(
      () => wsServer.runtimeHandler.getAsyncAgents().some((a) => a.id === "uuid-job-1" && a.sessionId === canonicalUuid),
      "async-runner registered under hub UUID",
    );
    const wsAgents = await httpJson(wsServer.port, `/api/agents?session=${encodeURIComponent(canonicalUuid)}`);
    assert.equal(wsAgents.status, 200);
    assert.equal(wsAgents.body.count, 1);
    assert.equal(wsAgents.body.agents[0].id, "uuid-job-1");
    assert.equal(wsAgents.body.agents[0].sessionId, canonicalUuid);

    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
  });

  it("serves live cron-status snapshots from pi-ws-server /api/crons", async () => {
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
    await waitUntil(() => wsServer.runtimeHandler.getCronSnapshots().length === 1, "cron stored on hub");

    const wsCrons = await httpJson(wsServer.port, `/api/crons?cwd=${encodeURIComponent(dir)}`);
    assert.equal(wsCrons.status, 200);
    assert.equal(wsCrons.body.total, 2);
    assert.equal(wsCrons.body.count, 2);
    assert.equal(wsCrons.body.active, 1);
    assert.equal(wsCrons.body.paused, 1);
    assert.equal(wsCrons.body.tasks.length, 2);
  });

  it("mirrors live cron-status snapshots onto pidash-server /api/crons", async () => {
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

    const dashCrons = await httpJson(pidash.port, `/api/crons?cwd=${encodeURIComponent(dir)}`);
    assert.equal(dashCrons.status, 200);
    assert.equal(dashCrons.body.total, 2);
    assert.equal(dashCrons.body.active, 1);
    assert.equal(dashCrons.body.paused, 1);
  });

  it("retains over 200 cron tasks up to 2000 with count aligned to stored tasks", async () => {
    const { dir, wsServer } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => wsServer.runtimeHandler.getPiClients().has(fakePi.sessionId), "session registered");

    const tasks = Array.from({ length: 260 }, (_, idx) => ({
      id: `session:c-${idx}`,
      scope: "session",
      description: `Task ${idx}`,
      paused: false,
      runCount: 0,
    }));
    // Pass a deliberately mismatched count (999) + one invalid entry without id
    fakePi.events.emit("pidash:cron-status", {
      count: 999,
      tasks: [...tasks, { id: "", scope: "session" }],
    });

    await waitUntil(
      () => wsServer.runtimeHandler.getCronSnapshots()[0]?.tasks.some((t) => t.id === "session:c-259") === true,
      "260-task cron snapshot stored",
    );
    const snap = wsServer.runtimeHandler.getCronSnapshots()[0];
    assert.equal(snap.tasks.length, 260);
    assert.equal(snap.count, snap.tasks.length);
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

  it("awaits a late ws-hub shared client without opening a second /ws/peer socket", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const canonicalSid = "sess-late-hub-1";
    let lateClient: ReturnType<typeof createWsHubClient> | null = null;

    cleanups.push(() => {
      lateClient?.close();
      resetSessionBridge({ all: true });
    });

    // Publish a ws-hub provider whose client is NOT ready yet when registerPidash starts.
    const unreg = publishWsHubClient(
      () => lateClient,
      canonicalSid,
      undefined,
      async () => {
        await new Promise((r) => setTimeout(r, 120));
        if (!lateClient) {
          const c = createWsHubClient({
            url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
            hello: { sessionId: canonicalSid, project: "test-proj", cwd: dir, capabilities: ["session"] },
            reconnect: false,
          });
          const welcomed = new Promise<void>((resolve) => c.onWelcome(() => resolve()));
          c.connect();
          await welcomed;
          lateClient = c;
        }
        return lateClient;
      },
    );
    cleanups.push(unreg);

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

    await waitUntil(() => pidash.piClients.has(canonicalSid), "pidash attached to late shared client");
    const sessionsRes = await httpJson(wsServer.port, "/api/sessions");
    assert.equal(sessionsRes.body.sessions.length, 1);
    assert.equal(sessionsRes.body.sessions[0].sessionId, canonicalSid);
    assert.ok(sessionsRes.body.sessions[0].capabilities.includes("runtime"));
  });

  it("rejects legacy /ws/pi upgrades on pidash-server", async () => {
    const { pidash } = await startStack();
    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${pidash.port}/ws/pi`);
      sockets.push(ws);
      ws.on("open", () => resolve(false));
      ws.on("error", () => resolve(true));
      ws.on("close", () => resolve(true));
    });
    assert.equal(rejected, true);
  });

  it("rejects legacy /ws/async upgrades on pidash-server", async () => {
    const { pidash } = await startStack();
    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${pidash.port}/ws/async`);
      sockets.push(ws);
      ws.on("open", () => resolve(false));
      ws.on("error", () => resolve(true));
      ws.on("close", () => resolve(true));
    });
    assert.equal(rejected, true);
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

  it("resolves targetSessionId in runtime.session.snapshot when params.sessionId is omitted", async () => {
    const { dir, wsServer } = await startStack();
    const fakePi = attachFakePiSession({ dir, wsPort: wsServer.port });
    fakePi.emitPi("session_start", { reason: "startup" });
    await waitUntil(() => wsServer.runtimeHandler.getPiClients().has(fakePi.sessionId), "session registered on hub");

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/client`,
      reconnect: false,
    });
    cleanups.push(() => client.close());
    const welcomed = new Promise<void>((resolve) => client.onWelcome(() => resolve()));
    client.connect();
    await welcomed;

    const result = await client.rpc<{ snapshot: { sessionId: string } }>(
      "runtime",
      "session.snapshot",
      {},
      { targetSessionId: fakePi.sessionId },
    );
    assert.equal(result.snapshot.sessionId, fakePi.sessionId);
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

  it("retries hydrateFromHub with backoff after a transient snapshot.all failure", async () => {
    let snapshotAttempts = 0;
    const mockHub = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    mockHub.on("upgrade", (req, socket, head) => {
      if (req.url === "/ws/client") {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({
            type: "welcome",
            protocolVersion: 1,
            serverId: "mock-hub",
            role: "client",
            capabilities: ["runtime"],
          }));
          ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.type === "rpc.request" && msg.domain === "runtime" && msg.method === "snapshot.all") {
              snapshotAttempts++;
              if (snapshotAttempts === 1) {
                ws.send(JSON.stringify({
                  type: "rpc.response",
                  msgId: msg.msgId,
                  ok: false,
                  error: { code: "internal_error", message: "transient hub error" },
                }));
              } else {
                ws.send(JSON.stringify({
                  type: "rpc.response",
                  msgId: msg.msgId,
                  ok: true,
                  result: { sessions: [], asyncAgents: [], syncAgents: {}, crons: [], repoRoots: {} },
                }));
              }
            }
          });
        });
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
    const addr = mockHub.address();
    assert.ok(addr && typeof addr !== "string");
    cleanups.push(() => {
      for (const c of wss.clients) { try { c.terminate(); } catch {} }
      wss.close();
      mockHub.close();
    });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${addr.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
    });
    pidashServers.push(pidash);

    await pidash.waitForHubReady(3_000);
    assert.equal(snapshotAttempts, 2);
  });

  it("resolvePiWsClientUrl honors PI_WS_HOST when PI_WS_URL is unset", () => {
    const url = resolvePiWsClientUrl({
      env: { PI_WS_HOST: "host.containers.internal", PI_WS_PORT: "19444" },
    });
    assert.equal(url, "ws://host.containers.internal:19444/ws/client");
  });

  it("collectDaemons prefers explicit pi_ws_bind over legacy pidash_bind", async () => {
    const dir = makeTmpDir("ws-bind-precedence-");
    const globalFile = path.join(dir, "global.json");
    fs.writeFileSync(globalFile, JSON.stringify({ pidash_bind: "127.0.0.1", pi_ws_bind: "0.0.0.0" }), "utf8");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();
    cleanups.push(() => {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    });

    const daemons = await collectDaemons(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        probeLocalHttp: async () => null,
        homeDir: dir,
      },
      dir,
    );
    assert.equal(daemons.pidash.bind, "0.0.0.0");
  });

  it("collectDaemons falls back to legacy pidash_bind when pi_ws_bind is unset", async () => {
    const dir = makeTmpDir("ws-bind-fallback-");
    const globalFile = path.join(dir, "global.json");
    fs.writeFileSync(globalFile, JSON.stringify({ pidash_bind: "0.0.0.0" }), "utf8");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();
    cleanups.push(() => {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    });

    const daemons = await collectDaemons(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        probeLocalHttp: async () => null,
        homeDir: dir,
      },
      dir,
    );
    assert.equal(daemons.pidash.bind, "0.0.0.0");
  });

  /** Nothing listens here, so these tests open no server and never reach the user's PiDash. */
  const CLOSED_PORT = 1;

  it("registerPidash prefers explicit pi_ws_bind over legacy pidash_bind when spawning", async () => {
    const dir = makeTmpDir("pidash-bind-precedence-");
    const globalFile = path.join(dir, "global.json");
    fs.writeFileSync(
      globalFile,
      JSON.stringify({ pidash_enable: true, pidash_bind: "127.0.0.1", pi_ws_bind: "0.0.0.0" }),
      "utf8",
    );
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();
    cleanups.push(() => {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    });

    const spawns: Array<{ port: number; bind: string }> = [];
    const { pi, handlers } = createBarePidashPi();
    registerPidash(pi, {
      port: CLOSED_PORT,
      host: "127.0.0.1",
      probeHealthDetailsFn: async () => ({ running: false, bind: null }),
      spawnDaemonFn: (port, bind) => { spawns.push({ port, bind }); },
      waitReadyFn: async () => false,
      fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
      fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
    });
    const ctx: any = {
      cwd: dir,
      mode: "tui",
      hasUI: true,
      sessionManager: { getSessionId: () => "bind-prec-sess", getSessionFile: () => "", getEntries: () => [], getLeafId: () => null, getEntryCount: () => 0 },
      ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
    };
    cleanups.push(() => {
      for (const fn of handlers.get("session_shutdown") ?? []) { try { fn({}, ctx); } catch {} }
    });
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }
    await waitUntil(() => spawns.length === 1, "pidash spawned with pi_ws_bind");
    assert.deepEqual(spawns, [{ port: CLOSED_PORT, bind: "0.0.0.0" }]);
  });

  it("restarts pidash daemon when pi_ws_port changes in settings", async () => {
    const dir = makeTmpDir("pidash-ws-port-restart-");
    const globalFile = path.join(dir, "global.json");
    fs.writeFileSync(globalFile, JSON.stringify({ pidash_enable: true, pi_ws_port: 19189 }), "utf8");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();
    cleanups.push(() => {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    });

    let stops = 0;
    let spawns = 0;
    const { pi, events, handlers } = createBarePidashPi();
    registerPidash(pi, {
      port: CLOSED_PORT,
      host: "127.0.0.1",
      settingsDebounceMs: 10,
      restartWaitMs: 10,
      probeHealthDetailsFn: async () => ({ running: true, bind: "127.0.0.1" }),
      stopDaemonFn: () => { stops++; },
      spawnDaemonFn: () => { spawns++; },
      waitReadyFn: async () => false,
      fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
      fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
    });
    const ctx: any = {
      cwd: dir,
      mode: "tui",
      hasUI: true,
      sessionManager: { getSessionId: () => "ws-port-restart-sess", getSessionFile: () => "", getEntries: () => [], getLeafId: () => null, getEntryCount: () => 0 },
      ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
    };
    cleanups.push(() => {
      for (const fn of handlers.get("session_shutdown") ?? []) { try { fn({}, ctx); } catch {} }
    });
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }

    fs.writeFileSync(globalFile, JSON.stringify({ pidash_enable: true, pi_ws_port: 19222 }), "utf8");
    events.emit("pi-config:settings-changed", { key: "pi_ws_port", cwd: dir });

    await waitUntil(() => stops >= 1 && spawns >= 1, "pidash restarted on pi_ws_port change");
    assert.ok(stops >= 1);
    assert.ok(spawns >= 1);
  });

  function makeMockComsPeer(sessionId: string, name: string, project = "test-proj", purpose = "mock peer") {
    const nowIso = new Date().toISOString();
    return {
      coms_session_id: sessionId,
      name,
      project,
      purpose,
      model: "gemini-4-neon",
      color: "#88c0d0",
      pid: process.pid,
      endpoint: `ws-hub://${sessionId}`,
      cwd: "/tmp/test-proj",
      started_at: nowIso,
      heartbeat_at: nowIso,
      explicit: false,
      version: 1,
      busy: false,
      queue_depth: 0,
      context_used_pct: 0,
      online: true,
    };
  }

  async function connectComsPeer(wsPort: number, sessionId: string, cwd: string) {
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsPort}/ws/peer`,
      hello: { sessionId, project: "test-proj", cwd, capabilities: ["coms"] },
      reconnect: false,
    });
    cleanups.push(() => peer.close());
    const welcomed = new Promise<void>((resolve) => peer.onWelcome(() => resolve()));
    peer.connect();
    await welcomed;
    return peer;
  }

  async function startMockComsHub(onClient: (ws: WebSocket) => void): Promise<number> {
    const mockHub = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    mockHub.on("upgrade", (req, socket, head) => {
      if (req.url === "/ws/client") {
        wss.handleUpgrade(req, socket, head, onClient);
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
    const addr = mockHub.address();
    assert.ok(addr && typeof addr !== "string");
    cleanups.push(() => {
      for (const c of wss.clients) { try { c.terminate(); } catch {} }
      wss.close();
      mockHub.close();
    });
    return addr.port;
  }

  it("hydrates existing COMS peers from pi-ws-server into /api/peers", async () => {
    const dir = makeTmpDir("ws-pidash-coms-hydrate-");
    const wsServer = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsServer);

    const peer = await connectComsPeer(wsServer.port, "coms-hydrate-1", dir);
    await peer.rpc("coms", "register", {
      name: "alpha",
      project: "test-proj",
      cwd: dir,
      purpose: "initial peer",
    });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${wsServer.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
    });
    pidashServers.push(pidash);
    await pidash.waitForHubReady();

    const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(res.status, 200);
    const alpha = res.body?.peers?.find((p: any) => p.name === "alpha");
    assert.ok(alpha, "alpha should be hydrated into /api/peers");
    assert.equal(alpha.purpose, "initial peer");
  });

  it("reflects live coms.peer.joined and coms.peer.updated events in /api/peers", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const peer = await connectComsPeer(wsServer.port, "coms-live-1", dir);

    await peer.rpc("coms", "register", {
      name: "beta",
      project: "test-proj",
      cwd: dir,
      purpose: "initial purpose",
    });

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "beta" && p.purpose === "initial purpose");
    }, "beta joined in /api/peers");

    await peer.rpc("coms", "card.update", { purpose: "updated purpose" });

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "beta" && p.purpose === "updated purpose");
    }, "beta updated in /api/peers");

    const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(res.status, 200);
    const beta = res.body?.peers?.find((p: any) => p.name === "beta");
    assert.equal(beta?.purpose, "updated purpose");
  });

  it("removes COMS peer from /api/peers on coms.peer.left", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const peer = await connectComsPeer(wsServer.port, "coms-leave-1", dir);

    await peer.rpc("coms", "register", {
      name: "gamma",
      project: "test-proj",
      cwd: dir,
      purpose: "leaving peer",
    });

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "gamma");
    }, "gamma registered in /api/peers");

    await peer.rpc("coms", "unregister", {});

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && !res.body?.peers?.some((p: any) => p.name === "gamma");
    }, "gamma removed from /api/peers");

    const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(res.status, 200);
    assert.equal(res.body?.peers?.some((p: any) => p.name === "gamma"), false);
  });

  it("preserves existing COMS peers and retries coms.peers on transient hub error", async () => {
    const existingPeer = makeMockComsPeer("coms-existing-1", "existing-peer");
    const recoveredPeer = makeMockComsPeer("coms-recovered-1", "recovered-peer");
    let snapshotAttempts = 0;
    let comsPeersAttempts = 0;
    let resolveFirstFail!: () => void;
    const firstFailSent = new Promise<void>((r) => { resolveFirstFail = r; });
    let releaseSecondReply!: () => void;
    const secondReplyGate = new Promise<void>((r) => { releaseSecondReply = r; });
    cleanups.push(() => releaseSecondReply());

    const mockPort = await startMockComsHub((ws) => {
      ws.send(JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "mock-hub",
        role: "client",
        capabilities: ["runtime", "coms"],
      }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "rpc.request" && msg.domain === "runtime" && msg.method === "snapshot.all") {
          snapshotAttempts++;
          if (snapshotAttempts === 1) {
            ws.send(JSON.stringify({
              type: "event",
              domain: "coms",
              event: "coms.peer.joined",
              sessionId: existingPeer.coms_session_id,
              payload: { peer: existingPeer },
              ts: new Date().toISOString(),
            }));
          }
          ws.send(JSON.stringify({
            type: "rpc.response",
            msgId: msg.msgId,
            ok: true,
            result: { sessions: [], asyncAgents: [], syncAgents: {}, crons: [], repoRoots: {} },
          }));
          return;
        }
        if (msg.type === "rpc.request" && msg.domain === "coms" && msg.method === "peers") {
          comsPeersAttempts++;
          if (comsPeersAttempts === 1) {
            ws.send(JSON.stringify({
              type: "rpc.response",
              msgId: msg.msgId,
              ok: false,
              error: { code: "internal_error", message: "transient coms error" },
            }));
            resolveFirstFail();
          } else {
            void secondReplyGate.then(() => {
              if (ws.readyState !== WebSocket.OPEN) return;
              ws.send(JSON.stringify({
                type: "rpc.response",
                msgId: msg.msgId,
                ok: true,
                result: { peers: [existingPeer, recoveredPeer] },
              }));
            });
          }
        }
      });
    });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${mockPort}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
    });
    pidashServers.push(pidash);

    await firstFailSent;
    await new Promise<void>((r) => {
      const t = setTimeout(r, 30);
      t.unref();
    });

    const afterFail = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(afterFail.status, 200);
    assert.ok(
      afterFail.body?.peers?.some((p: any) => p.name === "existing-peer"),
      "existing-peer must remain visible after a transient coms.peers failure",
    );

    releaseSecondReply();
    await waitUntil(async () => {
      if (comsPeersAttempts !== 2) return false;
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      const names = (res.body?.peers ?? []).map((p: any) => p.name);
      return names.includes("existing-peer") && names.includes("recovered-peer");
    }, "coms.peers retry populates existing-peer and recovered-peer");

    const finalRes = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(comsPeersAttempts, 2);
    assert.deepEqual(
      finalRes.body.peers.map((p: any) => p.name).sort(),
      ["existing-peer", "recovered-peer"],
    );
  });

  it("does not restore a peer that left while coms.peers hydration was in flight", async () => {
    const leavingPeer = makeMockComsPeer("coms-leaving-1", "leaving-peer");
    const stayingPeer = makeMockComsPeer("coms-staying-1", "staying-peer");

    const mockPort = await startMockComsHub((ws) => {
      ws.send(JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "mock-hub",
        role: "client",
        capabilities: ["runtime", "coms"],
      }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "rpc.request" && msg.domain === "runtime" && msg.method === "snapshot.all") {
          ws.send(JSON.stringify({
            type: "rpc.response",
            msgId: msg.msgId,
            ok: true,
            result: { sessions: [], asyncAgents: [], syncAgents: {}, crons: [], repoRoots: {} },
          }));
          return;
        }
        if (msg.type === "rpc.request" && msg.domain === "coms" && msg.method === "peers") {
          ws.send(JSON.stringify({
            type: "event",
            domain: "coms",
            event: "coms.peer.left",
            sessionId: leavingPeer.coms_session_id,
            payload: {
              sessionId: leavingPeer.coms_session_id,
              name: leavingPeer.name,
              project: leavingPeer.project,
              reason: "stop",
            },
            ts: new Date().toISOString(),
          }));
          ws.send(JSON.stringify({
            type: "rpc.response",
            msgId: msg.msgId,
            ok: true,
            result: { peers: [leavingPeer, stayingPeer] },
          }));
        }
      });
    });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${mockPort}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
    });
    pidashServers.push(pidash);

    await pidash.waitForHubReady(3_000);
    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "staying-peer");
    }, "staying-peer hydrated in /api/peers");

    const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.peers.map((p: any) => p.name),
      ["staying-peer"],
    );
  });

  it("ignores stale coms.peers response from a prior hydration generation", async () => {
    const stalePeer = makeMockComsPeer("coms-stale-1", "stale-peer");
    const freshPeer = makeMockComsPeer("coms-fresh-1", "fresh-peer");
    let comsMsgId1: string | null = null;
    let clientWs: WebSocket | null = null;

    const mockPort = await startMockComsHub((ws) => {
      clientWs = ws;
      ws.send(JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "mock-hub",
        role: "client",
        capabilities: ["runtime", "coms"],
      }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "rpc.request" && msg.domain === "runtime" && msg.method === "snapshot.all") {
          ws.send(JSON.stringify({
            type: "rpc.response",
            msgId: msg.msgId,
            ok: true,
            result: { sessions: [], asyncAgents: [], syncAgents: {}, crons: [], repoRoots: {} },
          }));
          return;
        }
        if (msg.type === "rpc.request" && msg.domain === "coms" && msg.method === "peers") {
          if (!comsMsgId1) {
            comsMsgId1 = msg.msgId;
            ws.send(JSON.stringify({
              type: "welcome",
              protocolVersion: 1,
              serverId: "mock-hub",
              role: "client",
              capabilities: ["runtime", "coms"],
            }));
          } else {
            ws.send(JSON.stringify({
              type: "rpc.response",
              msgId: msg.msgId,
              ok: true,
              result: { peers: [freshPeer] },
            }));
          }
        }
      });
    });

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${mockPort}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
    });
    pidashServers.push(pidash);

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "fresh-peer");
    }, "fresh-peer hydrated from generation 2");

    assert.ok(comsMsgId1, "first coms.peers msgId should be held");
    assert.ok(clientWs, "mock hub client socket should be active");
    const activeWs: WebSocket = clientWs;
    activeWs.send(JSON.stringify({
      type: "rpc.response",
      msgId: comsMsgId1,
      ok: true,
      result: { peers: [stalePeer] },
    }));
    activeWs.send(JSON.stringify({
      type: "event",
      domain: "coms",
      event: "coms.peer.updated",
      sessionId: freshPeer.coms_session_id,
      payload: { peer: { ...freshPeer, purpose: "confirmed-fresh" } },
      ts: new Date().toISOString(),
    }));

    await waitUntil(async () => {
      const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
      return res.status === 200 && res.body?.peers?.some((p: any) => p.name === "fresh-peer" && p.purpose === "confirmed-fresh");
    }, "post-stale event processed");

    const res = await httpJson(pidash.port, "/api/peers?project=test-proj");
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.peers.map((p: any) => p.name),
      ["fresh-peer"],
    );
  });

  it("routes PiDash /api/tasks exclusively through pi-ws-server for sandboxed peers without local disk files", async () => {
    const { dir, wsServer, pidash } = await startStack();
    // Write a stale local .pi/tasks file to prove PiDash ignores host disk completely.
    const staleDir = path.join(dir, ".pi", "tasks");
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleDir, "tasks-stale-host.json"),
      JSON.stringify({ nextId: 2, tasks: [{ id: "99", subject: "Stale host file", status: "pending", assignee: "llm", blockedBy: [] }] }),
    );

    const peerTasks: Array<Record<string, unknown>> = [
      { id: "1", subject: "Build remote artifact", description: "SECRET_BODY", status: "in_progress", assignee: "llm", blockedBy: [] },
      { id: "2", subject: "Approve deploy", status: "pending", assignee: "user", blockedBy: ["1"] },
    ];
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: {
        sessionId: "remote-peer-task-1",
        project: "remote-proj",
        cwd: "/sandbox/nonexistent-workspace",
        cname: "sandbox-worker",
        capabilities: ["session", "task"],
      },
      reconnect: false,
    });
    cleanups.push(() => peer.close());
    peer.handleRpc("task", "list", () => ({ tasks: peerTasks }));
    const welcomed = new Promise<void>((res) => { peer.onWelcome(() => res()); });
    peer.connect();
    await welcomed;
    peer.emitEvent("task", "task.changed", { sessionId: "remote-peer-task-1", action: "snapshot", tasks: peerTasks }, "remote-peer-task-1");

    await waitUntil(async () => {
      const probe = await httpJson(pidash.port, `/api/tasks?project=remote-proj`);
      return probe.status === 200 && probe.body?.total === 2;
    }, "pidash-server live task.changed cache hydrated");

    const res = await httpJson(pidash.port, `/api/tasks?cwd=${encodeURIComponent(dir)}&project=remote-proj`);
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 2);
    assert.equal(res.body.open, 2);
    assert.equal(res.body.userPending, 1);
    assert.deepEqual(
      res.body.tasks.map((t: any) => ({ id: t.id, subject: t.subject, sessionId: t.sessionId, cname: t.cname })),
      [
        { id: "1", subject: "Build remote artifact", sessionId: "remote-peer-task-1", cname: "sandbox-worker" },
        { id: "2", subject: "Approve deploy", sessionId: "remote-peer-task-1", cname: "sandbox-worker" },
      ],
    );
    assert.equal(JSON.stringify(res.body).includes("Stale host file"), false);
    assert.equal(JSON.stringify(res.body).includes("SECRET_BODY"), false);

    // cwd-only query without project excludes unrelated project tasks
    const cwdOnlyRes = await httpJson(pidash.port, `/api/tasks?cwd=${encodeURIComponent(dir)}`);
    assert.equal(cwdOnlyRes.status, 200);
    assert.equal(cwdOnlyRes.body.total, 0);
  });

  it("suppresses per-frame watcher_frame during replay and pushes one atomic session_snapshot with latest tokens on replay_complete (#1981)", async () => {
    const { dir, wsServer, pidash } = await startStack();
    const sid = `replay-no-backfill:${dir}`;
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: {
        sessionId: sid,
        project: path.basename(dir),
        cwd: dir,
        capabilities: ["session", "runtime"],
      },
      reconnect: false,
    });
    cleanups.push(() => peer.close());
    const welcomed = new Promise<void>((res) => { peer.onWelcome(() => res()); });
    peer.connect();
    await welcomed;

    const sendFrame = (frame: Record<string, unknown>) => {
      peer.emitEvent("runtime", "pi.frame", frame, sid);
    };

    const initialTokens = { input: 5000, output: 1200, cacheRead: 40000, reasoning: 300 };
    sendFrame({
      type: "register",
      sessionId: sid,
      pid: process.pid,
      cwd: dir,
      model: "gemini-4-neon",
      tokens: initialTokens,
      sessionCostUsd: 1.25,
    });
    sendFrame({ type: "replay_start" });
    sendFrame({ type: "replay_end" });
    sendFrame({ type: "replay_complete" });

    await waitUntil(() => pidash.piClients.has(sid), "session hydrated on pidash-server");
    const browser = await connectWs(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    browser.send({ type: "watch", sessionId: sid });
    const initialSnap = await browser.waitFor((m) => m.type === "session_snapshot", "initial snapshot");
    assert.deepEqual(initialSnap.tokens, initialTokens);

    // Clear received browser frames and simulate Pi /reload reconnect with a 3-turn historical replay
    const startIdx = browser.messages.length;
    const latestTokens = { input: 9000, output: 2000, cacheRead: 80000, reasoning: 500 };
    sendFrame({
      type: "register",
      sessionId: sid,
      pid: process.pid,
      cwd: dir,
      model: "gemini-4-neon",
      tokens: latestTokens,
      sessionCostUsd: 2.5,
    });
    sendFrame({ type: "replay_start" });
    for (const [i, usage] of [
      { input: 100, output: 20 },
      { input: 500, output: 80 },
      { input: 2000, output: 300 },
    ].entries()) {
      sendFrame({ type: "message_start", message: { role: "user", content: `hist-user-${i + 1}` }, timestamp: 100 + i * 10 });
      sendFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `hist-reply-${i + 1}` }, timestamp: 101 + i * 10 });
      sendFrame({ type: "message_end", message: { role: "assistant", model: "gemini-4-neon", usage }, timestamp: 102 + i * 10 });
    }
    sendFrame({ type: "replay_end" });

    // Wait until pi-ws-server has folded all 6 historical messages into viewState (still replaying)
    await waitUntil(
      () => (wsServer.runtimeHandler.getPiClients().get(sid)?.viewState.messages.length ?? 0) === 6,
      "all historical replay frames folded into hub viewState",
    );

    // Mid-replay snapshot on hub must preserve latestTokens (never null, never older historical usage)
    const hubClient = wsServer.runtimeHandler.getPiClients().get(sid)!;
    assert.equal(hubClient.replaying, true);
    assert.deepEqual(hubClient.viewState.tokens, latestTokens);

    // Watching browser must have received ZERO per-frame replay events while replaying
    const midReplayFrames = browser.messages.slice(startIdx);
    const leakedReplayFrames = midReplayFrames.filter((m) =>
      ["replay_start", "replay_end", "message_start", "message_update", "message_end"].includes(String(m.type)),
    );
    assert.deepEqual(leakedReplayFrames, []);

    // Now finish replay: hub emits runtime.replay_complete -> pidash-server pushes ONE atomic session_snapshot
    sendFrame({ type: "replay_complete" });
    const postReplaySnap = await browser.waitFor(
      (m) => m.type === "session_snapshot" && Array.isArray(m.messages) && m.messages.length === 6,
      "atomic post-replay session_snapshot",
    );
    assert.deepEqual(postReplaySnap.tokens, latestTokens);
    assert.equal(postReplaySnap.messages[0].text, "hist-user-1");
    assert.equal(postReplaySnap.messages[5].text, "hist-reply-3");

    // Verify still zero leaked replay frames before/after replay_complete
    const allPostReloadFrames = browser.messages.slice(startIdx);
    assert.deepEqual(
      allPostReloadFrames.filter((m) =>
        ["replay_start", "replay_end", "message_start", "message_update", "message_end"].includes(String(m.type)),
      ),
      [],
    );

    // Subsequent live message_end DOES reach watching browser and updates session.tokens
    const liveTokens = { input: 9500, output: 2150, cacheRead: 82000 };
    sendFrame({
      type: "message_end",
      message: { role: "assistant", model: "gemini-4-neon", usage: liveTokens },
      timestamp: 500,
    });
    const liveFrame = await browser.waitFor(
      (m) => m.type === "message_end" && m.message?.usage?.input === 9500,
      "live message_end after replay_complete",
    );
    assert.deepEqual(liveFrame.message.usage, liveTokens);
    await waitUntil(
      () => pidash.piClients.get(sid)?.session.tokens?.input === 9500,
      "mirrored session.tokens updated from live message_end",
    );
  });

  it("rebuilds discord-ws-hub viewState (messages and latest tokens) on runtime.replay_complete after Pi reconnect (#1981)", async () => {
    const { dir, wsServer } = await startStack();
    const sid = `discord-replay-rebuild:${dir}`;
    const liveDiscordEvents: Array<{ sessionId: string; event: any }> = [];
    const bridge = createWsHubDiscordBridge({
      url: `http://127.0.0.1:${wsServer.port}`,
      piEventHooks: [(sessionId, event) => liveDiscordEvents.push({ sessionId, event })],
      reconnect: false,
    });
    cleanups.push(() => bridge.stop());
    bridge.start();
    await waitUntil(() => bridge.isConnected(), "discord ws-hub bridge connected");

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsServer.port}/ws/peer`,
      hello: {
        sessionId: sid,
        project: path.basename(dir),
        cwd: dir,
        capabilities: ["session", "runtime"],
      },
      reconnect: false,
    });
    cleanups.push(() => peer.close());
    const welcomed = new Promise<void>((res) => { peer.onWelcome(() => res()); });
    peer.connect();
    await welcomed;

    const sendFrame = (frame: Record<string, unknown>) => {
      peer.emitEvent("runtime", "pi.frame", frame, sid);
    };

    // 1. Initial register + replay populates Discord bridge viewState with initial transcript & tokens
    const initialTokens = { input: 1000, output: 200 };
    sendFrame({
      type: "register",
      sessionId: sid,
      pid: process.pid,
      cwd: dir,
      model: "gemini-4-neon",
      tokens: initialTokens,
    });
    sendFrame({ type: "replay_start" });
    sendFrame({ type: "message_start", message: { role: "user", content: "before-reload" }, timestamp: 100 });
    sendFrame({ type: "replay_end" });
    sendFrame({ type: "replay_complete" });

    await waitUntil(
      () => bridge.getClient(sid)?.viewState?.messages?.some((m: any) => m.text === "before-reload") === true,
      "discord bridge hydrated initial transcript",
    );
    assert.deepEqual(bridge.getClient(sid)?.viewState?.tokens, initialTokens);

    // 2. Reconnect / reload replays a new transcript with updated latest tokens; Discord must replace stale messages & tokens
    const reloadedTokens = { input: 7500, output: 1800, cacheRead: 50000 };
    const eventCountBeforeReload = liveDiscordEvents.length;
    sendFrame({
      type: "register",
      sessionId: sid,
      pid: process.pid,
      cwd: dir,
      model: "gemini-4-neon",
      tokens: reloadedTokens,
    });
    sendFrame({ type: "replay_start" });
    sendFrame({ type: "message_start", message: { role: "user", content: "after-reload-user" }, timestamp: 200 });
    sendFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "after-reload-reply" }, timestamp: 201 });
    sendFrame({ type: "message_end", message: { role: "assistant", model: "gemini-4-neon", usage: { input: 10, output: 5 } }, timestamp: 202 });
    sendFrame({ type: "replay_end" });
    sendFrame({ type: "replay_complete" });

    await waitUntil(
      () => {
        const msgs = bridge.getClient(sid)?.viewState?.messages ?? [];
        return msgs.length === 2 && msgs[0]?.text === "after-reload-user" && msgs[1]?.text === "after-reload-reply";
      },
      "discord bridge rebuilt transcript atomically on runtime.replay_complete",
    );
    assert.deepEqual(bridge.getClient(sid)?.viewState?.tokens, reloadedTokens);
    assert.equal(bridge.getClient(sid)?.replaying, false);

    // Zero historical replay message_start/message_end events leaked to live Discord hooks
    const leaked = liveDiscordEvents
      .slice(eventCountBeforeReload)
      .filter((e) => e.event?.type === "message_start" || e.event?.type === "message_end");
    assert.deepEqual(leaked, []);
  });
});
