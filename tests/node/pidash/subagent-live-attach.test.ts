/**
 * #1610 — Tests for attaching live subagents read-only nested under their parent session in PiDash.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.ts";
import {
  registerPidash,
} from "../../../extensions/pidash/pidash.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  SUBAGENT_READ_ONLY_REASON,
  authorizeSupervisedPeerBrowserAccess,
  classifyBrowserBroadcastAccess,
  createPidashSessionState,
  disconnectPidashSession,
  handlePidashBrowserMessage,
  shouldDeliverSupervisedPeerBroadcast,
} from "../../../scripts/pidash-session-state.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const originalLocalStorage = globalThis.localStorage;
afterEach(async () => {
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
});

function saveAndSetEnv(overrides: Record<string, string | undefined>): () => void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function listenHttp(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return addr.port;
}

async function closeServer(server: Server, sockets?: WebSocketServer): Promise<void> {
  if (sockets) {
    for (const c of sockets.clients) c.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

function waitForFrame(sockets: WebSocketServer, predicate: (p: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
    timer.unref();
    const attach = (socket: { on: (ev: string, fn: (raw: Buffer) => void) => void }) => {
      socket.on("message", (raw) => {
        const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
        const parsed =
          outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object"
            ? (outer.payload as Record<string, unknown>)
            : outer;
        if (predicate(parsed)) { clearTimeout(timer); resolve(parsed); }
      });
    };
    for (const existing of sockets.clients) attach(existing);
    sockets.on("connection", attach);
  });
}

async function invokeRouter(router: ReturnType<typeof createPidashApiRouter>, urlPath: string) {
  let statusCode = 200;
  let bodyText = "";
  const req = { method: "GET", url: urlPath, headers: { host: "127.0.0.1:19190" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  await new Promise<void>((resolve) => {
    const res = {
      writableEnded: false,
      setHeader: () => {},
      writeHead: (code: number) => { statusCode = code; },
      end: (chunk?: string) => { if (chunk) bodyText += chunk; (res as any).writableEnded = true; resolve(); },
    } as unknown as ServerResponse;
    assert.equal(router(new URL(urlPath, "http://127.0.0.1:19190"), req, res), true);
  });
  return { statusCode, json: () => JSON.parse(bodyText) };
}

describe("subagent child env propagation (#1610, #1618)", () => {
  it("propagates display name, parent session, localhost-only scrubbing, and PI_PIDASH_DISABLE", () => {
    const cwd = makeTempDir("subagent-env-");
    const restore = saveAndSetEnv({
      PI_SUBAGENT_NAME: "stale",
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "999:/main-llm",
      PI_PIDASH_LOCALHOST_ONLY: undefined,
      PI_PIDASH_DISABLE: undefined,
    });
    try {
      const normal = buildSubagentChildSpec({
        mode: "async",
        agentName: "ts-expert",
        agent: { systemPrompt: "Work" },
        task: "Fix",
        cwd,
        persistSession: false,
        displayName: "Review sidebar",
        parentPidashSessionId: "200:/peer-wt",
      });
      assert.equal(normal.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(normal.env.PI_SUBAGENT_NAME, "Review sidebar");
      assert.equal(normal.env.PI_PIDASH_PARENT_SESSION_ID, "200:/peer-wt");
      assert.equal(normal.env.PI_COMS_SUPERVISED_PEER, undefined);
      assert.equal(normal.env.PI_COMS_PARENT_SESSION_ID, undefined);
      assert.equal(normal.env.PI_PIDASH_LOCALHOST_ONLY, "1");
      assert.equal(normal.env.PI_PIDASH_DISABLE, undefined);

      const disabled = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Dream" },
        task: "Dream",
        cwd,
        persistSession: false,
        disablePidash: true,
      });
      assert.equal(disabled.env.PI_PIDASH_DISABLE, "1");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("pidash read-only subagent attach client (#1610)", () => {
  it("registers subagent metadata over WS and drops inbound control frames and outbound ui-requests", async () => {
    const dir = makeTempDir("pidash-subagent-ws-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevArgv = process.argv;
    const restore = saveAndSetEnv({
      PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: undefined, PI_AGENT_NAME: "code-reviewer-quality", PI_SUBAGENT_NAME: "Quality Review",
      PI_PIDASH_PARENT_SESSION_ID: "555:/repo", PI_PIDASH_LOCALHOST_ONLY: "1", PI_PIDASH_PROJECT_ROOT: "/home/dev/git/pi-config",
      PI_PIDASH_PROJECT: "home__dev__git__pi-config", __PI_PARENT_SESSION_ID: "pi-sess-555", PI_COMS_SUPERVISED_PEER: undefined,
    });
    const handlers = new Map<string, Array<(e: unknown, c: unknown) => void>>();
    const events = new EventEmitter();
    const counters = { userMessages: 0, uiResponses: 0, aborts: 0 };
    events.on("pidash:ui-response", () => { counters.uiResponses++; });
    const pi = {
      events,
      on: (n: string, h: (e: unknown, c: unknown) => void) => { (handlers.get(n) ?? handlers.set(n, []).get(n)!).push(h); },
      registerCommand: () => {}, getThinkingLevel: () => "medium", sendUserMessage: () => { counters.userMessages++; }, setModel: async () => {}, setSessionName: () => {},
    } as unknown as ExtensionAPI;
    const ctx = { mode: "json", hasUI: false, cwd: dir, model: { id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true, contextWindow: 200000 }, sessionManager: { getEntries: () => [], getSessionFile: () => "", getSessionId: () => "sub-1" }, abort: () => { counters.aborts++; } };

    try {
      const port = await listenHttp(server);
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pidash_port: port }));
      setGlobalSettingsPath(path.join(dir, "settings.json"));
      clearSettingsCache();
      process.argv = ["node", "pi", "--mode", "json", "-p", "-nc", "Task: review"];

      const frames: Array<Record<string, unknown>> = [];
      let serverSocket: any = null;
      sockets.on("connection", (ws) => {
        serverSocket = ws;
        ws.on("message", (raw) => {
          const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
          frames.push(
            outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object"
              ? (outer.payload as Record<string, unknown>)
              : outer,
          );
        });
      });
      registerPidash(pi);
      const regP = waitForFrame(sockets, (p) => p.type === "register");
      const replayP = waitForFrame(sockets, (p) => p.type === "replay_complete");
      for (const h of handlers.get("session_start") ?? []) h({ reason: "startup" }, ctx);
      const reg = await regP;
      await replayP;

      assert.equal(reg.subagentChild, true);
      assert.equal(reg.subagentAgent, "code-reviewer-quality");
      assert.equal(reg.subagentName, "Quality Review");
      assert.equal(reg.localhostOnly, undefined);
      assert.equal(reg.projectRoot, "/home/dev/git/pi-config");
      assert.equal(reg.projectSlug, "home__dev__git__pi-config");
      assert.equal(reg.comsProject, undefined);

      serverSocket.send(JSON.stringify({ type: "rpc.request", msgId: "sub-1", domain: "runtime", method: "peer.message", params: { message: { type: "prompt", text: "hijack" } } }));
      serverSocket.send(JSON.stringify({ type: "rpc.request", msgId: "sub-2", domain: "runtime", method: "peer.message", params: { message: { type: "extension_ui_response", id: "u1", value: "ok" } } }));
      serverSocket.send(JSON.stringify({ type: "rpc.request", msgId: "sub-3", domain: "runtime", method: "peer.message", params: { message: { type: "pidash-command", command: "abort" } } }));
      events.emit("pidash:ui-request", { type: "extension_ui_request", id: "ask-sub", method: "select", title: "No" });
      await new Promise((r) => setTimeout(r, 50));

      assert.deepEqual(counters, { userMessages: 0, uiResponses: 0, aborts: 0 });
      assert.equal(frames.some((f) => f.type === "extension_ui_request"), false);
    } finally {
      for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
      process.argv = prevArgv;
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      clearSettingsCache();
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pidash-session-state & /api/* subagent lifecycle (#1610)", () => {
  it("resolves parentPiSessionId, inherits localhostOnly, rejects browser controls, and auto-removes on disconnect", async () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const state = createPidashSessionState((ev) => broadcasts.push(ev as Record<string, unknown>));
    const parentWs = { send: () => {} };
    const parent = state.register(parentWs, { sessionId: "100:/repo", piSessionId: "pi-p1", pid: 100, cwd: "/repo" });
    state.register({ send: () => {} }, { sessionId: "200:/repo/.worktrees/p", pid: 200, cwd: "/repo/.worktrees/p", supervisedPeer: true, parentSessionId: "100:/repo" });
    const subWs = { send: () => {} };
    const peerSub = state.register(subWs, { sessionId: "201:/repo/.worktrees/p", pid: 201, cwd: "/repo/.worktrees/p", subagentChild: true, subagentAgent: "test-runner", parentSessionId: "200:/repo/.worktrees/p" });
    const fallbackSub = state.register({ send: () => {} }, { sessionId: "202:/repo", pid: 202, cwd: "/repo", subagentChild: true, subagentAgent: "ts-expert", subagentName: "UI helper", parentPiSessionId: "pi-p1" });

    assert.equal(fallbackSub.session.parentSessionId, "100:/repo");
    assert.equal(peerSub.session.localhostOnly, true);
    assert.equal(authorizeSupervisedPeerBrowserAccess({ targetSession: peerSub.session, remoteAddress: "192.168.1.50" }).allowed, false);
    assert.equal(authorizeSupervisedPeerBrowserAccess({ targetSession: peerSub.session, remoteAddress: "192.168.1.50", listenAddress: "0.0.0.0" }).allowed, true);
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: peerSub.session, remoteAddress: "192.168.1.50" }), false);
    assert.equal(shouldDeliverSupervisedPeerBroadcast({ session: peerSub.session, remoteAddress: "192.168.1.50", listenAddress: "0.0.0.0" }), true);

    // Loopback bind drops remote async_agent_* for protected sessions; non-loopback bind delivers full events
    const resolveSession = (sid: string) => state.sessions.get(sid)?.session;
    const asyncCompleteErr = {
      type: "async_agent_complete",
      id: "job-1",
      success: false,
      error: "502 private provider token error",
      sessionId: "200:/repo/.worktrees/p",
    };
    assert.equal(classifyBrowserBroadcastAccess({ event: asyncCompleteErr, remoteAddress: "192.168.1.50", resolveSession }), "drop");
    assert.equal(classifyBrowserBroadcastAccess({ event: asyncCompleteErr, remoteAddress: "192.168.1.50", listenAddress: "0.0.0.0", resolveSession }), "full");
    assert.equal(classifyBrowserBroadcastAccess({ event: asyncCompleteErr, remoteAddress: "127.0.0.1", resolveSession }), "full");
    assert.equal(
      classifyBrowserBroadcastAccess({
        event: { ...asyncCompleteErr, sessionId: "100:/repo" },
        remoteAddress: "192.168.1.50",
        resolveSession,
      }),
      "full",
    );
    assert.equal(
      classifyBrowserBroadcastAccess({
        event: { ...asyncCompleteErr, sessionId: "999:/missing" },
        remoteAddress: "192.168.1.50",
        resolveSession,
      }),
      "drop",
    );
    assert.equal(
      classifyBrowserBroadcastAccess({
        event: { type: "session_removed", sessionId: "999:/missing" },
        remoteAddress: "192.168.1.50",
        resolveSession,
      }),
      "full",
    );

    const browserReceived: any[] = [];
    const browserWs = { send: (d: string) => browserReceived.push(JSON.parse(d)) };
    for (const parsed of [
      { type: "prompt", sessionId: peerSub.session.sessionId, text: "hi" },
      { type: "extension_ui_response", sessionId: peerSub.session.sessionId, id: "x", value: "y" },
      { type: "pidash-command", sessionId: peerSub.session.sessionId, command: "abort" },
    ]) {
      assert.equal(handlePidashBrowserMessage({ ws: browserWs, parsed, piClients: state.sessions, watchedSessionId: peerSub.session.sessionId, remoteAddress: "127.0.0.1" }), false);
    }
    assert.ok(browserReceived.some((m) => m.type === "notification" && m.message === SUBAGENT_READ_ONLY_REASON));

    // Loopback /api/agents and /api/status exposure
    const tmpRoot = makeTempDir("pidash-api-sub-");
    try {
      const router = createPidashApiRouter({
        getPort: () => 19190, getPiClients: () => state.sessions, getBrowserCount: () => 1, getAsyncAgents: () => [], getSyncAgents: () => [],
        defaultCwd: tmpRoot, comsDir: path.join(tmpRoot, "coms"), homeDir: tmpRoot, probeLocalHttp: async () => null, execVersionCmd: async () => null,
      } as PidashApiDeps);
      const agentsRes = await invokeRouter(router, `/api/agents?session=${encodeURIComponent("100:/repo")}`);
      assert.equal(agentsRes.json().subagentSessions.length, 1);
      assert.equal(agentsRes.json().subagentSessions[0].subagentName, "UI helper");
      const statusRes = await invokeRouter(router, `/api/status?cwd=${encodeURIComponent(tmpRoot)}`);
      assert.equal(statusRes.json().sessions.subagents, 2);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Subagent disconnect auto-removes; regular session stays inactive
    broadcasts.length = 0;
    state.disconnect(peerSub, subWs, "close");
    assert.equal(state.sessions.has(peerSub.session.sessionId), false);
    assert.deepEqual(broadcasts, [{ type: "session_removed", sessionId: peerSub.session.sessionId }]);

    const parentBroadcasts: Array<Record<string, unknown>> = [];
    disconnectPidashSession(parent, parentWs, "close", (ev: unknown) => { parentBroadcasts.push(ev as Record<string, unknown>); }, state.sessions);
    assert.equal(state.sessions.has("100:/repo"), true);
    assert.equal(parentBroadcasts[0]?.type, "session_updated");
  });
});
