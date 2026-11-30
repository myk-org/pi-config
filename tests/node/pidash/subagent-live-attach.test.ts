/**
 * #1610 — Attach live subagents read-only nested under their parent session in PiDash:
 * - Subagent child env propagation (`PI_SUBAGENT_NAME`, `PI_PIDASH_PARENT_SESSION_ID`,
 *   `PI_PIDASH_DISABLE=1` for `fireAndForget` dreaming workers, scrubbing inherited COMS peer vars)
 * - Read-only attach-only PiDash registration (`isPidashConnectableCtx`, `shouldForwardPidashUiRequest`,
 *   `getPeriodicStatusPolicy`, live WS connect without spawning, dropping inbound prompts/commands/UI)
 * - Server session state (parentPiSessionId fallback, read-only browser message rejection,
 *   immediate removal on disconnect without Archived clutter)
 * - Loopback `/api/status` and `/api/agents` subagent metadata exposure (zero secrets/tool output)
 * - Sidebar nesting (Main LLM -> Subagent, Main LLM -> Peer -> Peer's Subagent, orphan fallback)
 * - UI rendering (`SessionSidebar`, `InputBar` read-only banner, `InfoBar` read-only badge,
 *   `useMessageHandler` graceful transcript preservation on `session_removed`)
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.ts";
import {
  RPC_PERIODIC_STATUS_INTERVAL_MS,
  getPeriodicStatusPolicy,
  isPidashConnectableCtx,
  isSubagentChildCtx,
  isSubagentChildPidashEnabled,
  registerPidash,
  shouldForwardPidashUiRequest,
} from "../../../extensions/pidash/pidash.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  SUBAGENT_READ_ONLY_REASON,
  createPidashSessionState,
  disconnectPidashSession,
  handlePidashBrowserMessage,
  registerPidashSession,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import {
  flattenSidebarSessions,
  formatDocumentTitle,
  partitionSidebarSessions,
  sessionRowDisplayLabel,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { useMessageHandler } from "../../../extensions/pidash/pidash-ui/src/hooks/useMessageHandler.ts";
import type { ChatMessage, SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let SessionSidebar: any;
let InputBar: any;
let InfoBar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
  ({ InputBar } = await vite.ssrLoadModule("/src/components/InputBar.tsx"));
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
});

after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => { pidashInternals[key] = value; },
  });
}

const mounted: Root[] = [];
const originalLocalStorage = globalThis.localStorage;

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (originalLocalStorage === undefined) {
    delete (globalThis as any).localStorage;
  } else {
    Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
  }
});

const EMPTY_IDS = new Set<string>();

function makeSession(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    pid: 1000,
    cwd: "/home/dev/git/pi-config",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: "2026-01-01T00:00:00.000Z",
    lastActivity: Date.now(),
    active: true,
    activity: "idle",
    ...overrides,
  };
}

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
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function closeServer(server: Server, sockets?: WebSocketServer): Promise<void> {
  if (sockets) {
    for (const c of sockets.clients) c.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function waitForFrame(
  sockets: WebSocketServer,
  predicate: (parsed: Record<string, unknown>) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
    timer.unref();
    const attach = (socket: { on: (ev: string, fn: (raw: Buffer) => void) => void }) => {
      socket.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          resolve(parsed);
        }
      });
    };
    for (const existing of sockets.clients) attach(existing);
    sockets.on("connection", attach);
  });
}

async function invokeRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  urlPath: string,
): Promise<{ statusCode: number; bodyText: string; json: () => any }> {
  let statusCode = 200;
  let bodyText = "";
  const req = {
    method: "GET",
    url: urlPath,
    headers: { host: "127.0.0.1:19190" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  const done = new Promise<void>((resolve) => {
    const res = {
      writableEnded: false,
      setHeader: () => {},
      writeHead: (code: number) => { statusCode = code; },
      end: (chunk?: string) => {
        if (chunk) bodyText += chunk;
        (res as any).writableEnded = true;
        resolve();
      },
    } as unknown as ServerResponse;
    const handled = router(new URL(urlPath, "http://127.0.0.1:19190"), req, res);
    assert.equal(handled, true);
  });
  await done;
  return { statusCode, bodyText, json: () => JSON.parse(bodyText) };
}

describe("subagent child env propagation (#1610)", () => {
  it("propagates PI_SUBAGENT_NAME, PI_PIDASH_PARENT_SESSION_ID, and scrubs inherited COMS peer env", () => {
    const cwd = makeTempDir("subagent-env-1610-");
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "999:/main-llm",
      PI_SUBAGENT_NAME: "stale-name",
      PI_PIDASH_DISABLE: undefined,
    });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "ts-expert",
        agent: { systemPrompt: "TypeScript work" },
        task: "Fix sidebar",
        cwd,
        persistSession: false,
        displayName: "Review sidebar",
        parentPidashSessionId: "200:/peer-worktree",
      });
      assert.equal(spec.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(spec.env.PI_AGENT_NAME, "ts-expert");
      assert.equal(spec.env.PI_SUBAGENT_NAME, "Review sidebar");
      assert.equal(spec.env.PI_PIDASH_PARENT_SESSION_ID, "200:/peer-worktree");
      assert.equal(spec.env.PI_PIDASH_DISABLE, undefined);
      assert.equal(spec.env.PI_COMS_SUPERVISED_PEER, undefined);
      assert.equal(spec.env.PI_COMS_PARENT_SESSION_ID, undefined);
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("sets PI_PIDASH_DISABLE=1 when disablePidash is true (fireAndForget dreaming workers)", () => {
    const cwd = makeTempDir("subagent-dream-1610-");
    const restore = saveAndSetEnv({ PI_PIDASH_DISABLE: undefined });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Dream" },
        task: "Consolidate memories",
        cwd,
        persistSession: false,
        displayName: "Dream",
        disablePidash: true,
      });
      assert.equal(spec.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(spec.env.PI_PIDASH_DISABLE, "1");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("pidash read-only subagent attach client (#1610)", () => {
  it("allows json and print subagent children unless PI_PIDASH_DISABLE=1 while blocking tui/rpc and UI forwarding", () => {
    assert.equal(isSubagentChildPidashEnabled({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isSubagentChildPidashEnabled({ PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" }), false);
    assert.equal(isSubagentChildCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isSubagentChildCtx({ mode: "print", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isSubagentChildCtx({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);

    assert.equal(isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "print", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(
      isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" }),
      false,
    );
    assert.equal(isPidashConnectableCtx({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(
      isPidashConnectableCtx({ mode: "rpc", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_COMS_SUPERVISED_PEER: "1" }),
      false,
    );

    assert.equal(shouldForwardPidashUiRequest({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(shouldForwardPidashUiRequest({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);

    const policy = getPeriodicStatusPolicy({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" });
    assert.equal(policy.intervalMs, RPC_PERIODIC_STATUS_INTERVAL_MS);
    assert.equal(policy.pollWorktrees, false);
    assert.equal(policy.includeInitialWorktreeDirty, false);
  });

  it("attaches read-only in --mode json -p, drops inbound prompts/commands/UI requests, and never spawns", async () => {
    const dir = makeTempDir("pidash-subagent-ws-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/pi" });
    const prevArgv = process.argv;
    const restore = saveAndSetEnv({
      PI_SUBAGENT_CHILD: "1",
      PI_PIDASH_DISABLE: undefined,
      PI_AGENT_NAME: "code-reviewer-quality",
      PI_SUBAGENT_NAME: "Quality Review",
      PI_PIDASH_PARENT_SESSION_ID: "555:/repo",
      __PI_PARENT_SESSION_ID: "pi-sess-555",
      PI_PIDASH_HOST: undefined,
      PI_PIDASH_PORT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_CONTAINER_NAME: undefined,
      PI_COMS_PARENT_SESSION_ID: undefined,
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const events = new EventEmitter();
    let userMessagesSent = 0;
    let uiResponsesEmitted = 0;
    let abortCalled = 0;
    events.on("pidash:ui-response", () => { uiResponsesEmitted++; });

    const pi = {
      events,
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      sendUserMessage: () => { userMessagesSent++; },
      setModel: async () => {},
      setSessionName: () => {},
    } as unknown as ExtensionAPI;

    const emitPi = (name: string, event: unknown, ctx: unknown) => {
      for (const h of handlers.get(name) ?? []) h(event, ctx);
    };
    const ctx = {
      mode: "json",
      hasUI: false,
      cwd: dir,
      model: { id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true, contextWindow: 200000 },
      sessionManager: { getEntries: () => [], getSessionFile: () => "", getSessionId: () => "sub-sess-1" },
      abort: () => { abortCalled++; },
    };

    try {
      const port = await listenHttp(server);
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
      setGlobalSettingsPath(path.join(dir, "settings.json"));
      clearSettingsCache();
      process.argv = ["node", "pi", "--mode", "json", "-p", "-nc", "Task: review"];

      const frames: Array<Record<string, unknown>> = [];
      let serverSocket: any = null;
      sockets.on("connection", (ws) => {
        serverSocket = ws;
        ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
      });

      registerPidash(pi);
      const regPromise = waitForFrame(sockets, (p) => p.type === "register");
      const replayDonePromise = waitForFrame(sockets, (p) => p.type === "replay_complete");

      emitPi("session_start", { reason: "startup" }, ctx);
      const reg = await regPromise;
      await replayDonePromise;

      assert.equal(reg.subagentChild, true);
      assert.equal(reg.subagentAgent, "code-reviewer-quality");
      assert.equal(reg.subagentName, "Quality Review");
      assert.equal(reg.parentSessionId, "555:/repo");
      assert.equal(reg.parentPiSessionId, "pi-sess-555");
      assert.equal(reg.supervisedPeer, undefined);
      assert.equal(reg.comsProject, undefined);

      // Inbound prompts, UI responses, and commands must be ignored on subagent child
      serverSocket.send(JSON.stringify({ type: "prompt", text: "hijack" }));
      serverSocket.send(JSON.stringify({ type: "extension_ui_response", id: "u1", value: "ok" }));
      serverSocket.send(JSON.stringify({ type: "pidash-command", command: "abort" }));

      // Outbound UI requests must be dropped
      events.emit("pidash:ui-request", { type: "extension_ui_request", id: "ask-sub", method: "select", title: "No" });
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(userMessagesSent, 0);
      assert.equal(uiResponsesEmitted, 0);
      assert.equal(abortCalled, 0);
      assert.equal(frames.some((f) => f.type === "extension_ui_request"), false);
    } finally {
      emitPi("session_shutdown", {}, ctx);
      process.argv = prevArgv;
      await closeServer(server, sockets);
      setGlobalSettingsPath(null);
      clearSettingsCache();
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips registration completely when PI_PIDASH_DISABLE=1", () => {
    const restore = saveAndSetEnv({
      PI_SUBAGENT_CHILD: "1",
      PI_PIDASH_DISABLE: "1",
    });
    let registeredHandlers = 0;
    const pi = {
      events: new EventEmitter(),
      on: () => { registeredHandlers++; },
      registerCommand: () => { registeredHandlers++; },
    } as unknown as ExtensionAPI;
    try {
      registerPidash(pi);
      assert.equal(registeredHandlers, 0);
    } finally {
      restore();
    }
  });
});

describe("pidash-session-state subagent lifecycle & read-only enforcement (#1610)", () => {
  it("resolves parentSessionId via parentPiSessionId fallback, blocks browser mutations, and auto-removes on disconnect", () => {
    const broadcasts: any[] = [];
    const state = createPidashSessionState((ev) => broadcasts.push(ev));

    const parentWs = { send: () => {} };
    state.register(parentWs, {
      sessionId: "100:/repo",
      piSessionId: "pi-parent-1",
      pid: 100,
      cwd: "/repo",
      model: "Gemini 4 Neon",
    });

    const subSent: string[] = [];
    const subWs = { send: (d: string) => subSent.push(d) };
    const subClient = state.register(subWs, {
      sessionId: "200:/repo",
      pid: 200,
      cwd: "/repo",
      model: "Claude Sonnet 4",
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "UI helper",
      parentPiSessionId: "pi-parent-1",
    });

    assert.equal(subClient.session.subagentChild, true);
    assert.equal(subClient.session.subagentAgent, "ts-expert");
    assert.equal(subClient.session.subagentName, "UI helper");
    assert.equal(subClient.session.parentSessionId, "100:/repo");
    assert.equal(subClient.session.supervisedPeer, undefined);

    // Browser prompts, UI responses, and commands targeting a subagent must be rejected
    const browserReceived: any[] = [];
    const browserWs = { send: (d: string) => browserReceived.push(JSON.parse(d)) };

    assert.equal(
      handlePidashBrowserMessage({
        ws: browserWs,
        parsed: { type: "prompt", sessionId: "200:/repo", text: "do something" },
        piClients: state.sessions,
        watchedSessionId: "200:/repo",
        remoteAddress: "127.0.0.1",
      }),
      false,
    );
    assert.equal(
      handlePidashBrowserMessage({
        ws: browserWs,
        parsed: { type: "extension_ui_response", sessionId: "200:/repo", id: "x", value: "y" },
        piClients: state.sessions,
        watchedSessionId: "200:/repo",
        remoteAddress: "127.0.0.1",
      }),
      false,
    );
    assert.equal(
      handlePidashBrowserMessage({
        ws: browserWs,
        parsed: { type: "pidash-command", sessionId: "200:/repo", command: "abort" },
        piClients: state.sessions,
        watchedSessionId: "200:/repo",
        remoteAddress: "127.0.0.1",
      }),
      false,
    );
    assert.equal(subSent.length, 0);
    assert.ok(browserReceived.some((m) => m.type === "notification" && m.message === SUBAGENT_READ_ONLY_REASON));

    // Disconnecting a subagent removes it immediately (NO inactive/archived remnant)
    broadcasts.length = 0;
    state.disconnect(subClient, subWs, "close");
    assert.equal(state.sessions.has("200:/repo"), false);
    assert.equal(state.sessions.has("100:/repo"), true);
    assert.deepEqual(broadcasts, [{ type: "session_removed", sessionId: "200:/repo" }]);

    // Non-subagent disconnect still keeps session inactive and broadcasts session_updated
    const parentClient = state.sessions.get("100:/repo")!;
    const parentBroadcasts: Array<Record<string, unknown>> = [];
    disconnectPidashSession(parentClient, parentWs, "close", (ev) => parentBroadcasts.push(ev as Record<string, unknown>), state.sessions);
    assert.equal(state.sessions.has("100:/repo"), true);
    assert.equal(parentClient.session.active, false);
    assert.equal(parentBroadcasts[0]?.type, "session_updated");
  });
});

describe("pidash loopback /api/* subagent exposure (#1610)", () => {
  it("exposes subagentChild, subagentAgent, subagentName, and parentSessionId on /api/status and /api/agents", async () => {
    const tmpRoot = makeTempDir("pidash-api-subagent-");
    const projDir = path.join(tmpRoot, "repo");
    mkdirSync(projDir, { recursive: true });
    try {
      const piClients = new Map<string, PiClient>();
      registerPidashSession(
        piClients,
        { send: () => {} },
        { sessionId: "100:" + projDir, pid: 100, cwd: projDir, model: "Gemini 4 Neon" },
        () => {},
      );
      registerPidashSession(
        piClients,
        { send: () => {} },
        {
          sessionId: "200:" + projDir,
          pid: 200,
          cwd: projDir,
          model: "Claude Sonnet 4",
          subagentChild: true,
          subagentAgent: "python-expert",
          subagentName: "Lint fix",
          parentSessionId: "100:" + projDir,
          activity: "working",
          streaming: true,
        },
        () => {},
      );

      const deps: PidashApiDeps = {
        getPort: () => 19190,
        getPiClients: () => piClients,
        getBrowserCount: () => 1,
        getAsyncAgents: () => [],
        getSyncAgents: () => [],
        defaultCwd: projDir,
        comsDir: path.join(tmpRoot, "coms"),
        homeDir: tmpRoot,
        probeLocalHttp: async () => null,
        pingLspBroker: async () => null,
        execVersionCmd: async () => null,
      };
      const router = createPidashApiRouter(deps);

      const agentsRes = await invokeRouter(router, `/api/agents?session=${encodeURIComponent("100:" + projDir)}`);
      assert.equal(agentsRes.statusCode, 200);
      const agentsBody = agentsRes.json();
      assert.equal(agentsBody.subagentSessions.length, 1);
      assert.equal(agentsBody.subagentSessions[0].subagentChild, true);
      assert.equal(agentsBody.subagentSessions[0].subagentAgent, "python-expert");
      assert.equal(agentsBody.subagentSessions[0].subagentName, "Lint fix");
      assert.equal(agentsBody.subagentSessions[0].parentSessionId, "100:" + projDir);

      const statusRes = await invokeRouter(router, `/api/status?cwd=${encodeURIComponent(projDir)}`);
      assert.equal(statusRes.statusCode, 200);
      const statusBody = statusRes.json();
      assert.equal(statusBody.sessions.subagents, 1);
      const sub = statusBody.sessions.sessions.find((s: any) => s.sessionId === "200:" + projDir);
      assert.ok(sub);
      assert.equal(sub.subagentChild, true);
      assert.equal(sub.subagentAgent, "python-expert");
      assert.equal(sub.subagentName, "Lint fix");
      assert.equal(sub.parentSessionId, "100:" + projDir);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("sidebar nesting & UI rendering for live subagents (#1610)", () => {
  it("nests Main LLM -> Subagent AND Main LLM -> Peer -> Peer's Subagent without ever creating top-level/archived entries", () => {
    const main = makeSession("100:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      comsProject: "home__dev__git__pi-config",
    });
    const mainSub = makeSession("101:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      model: "anthropic/claude-sonnet-4",
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "Edit sidebar",
      parentSessionId: main.sessionId,
      activity: "working",
      streaming: true,
    });
    const peer = makeSession("200:/home/dev/git/pi-config/.worktrees/wt-1610", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1610",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-1610",
      supervisedPeer: true,
      parentSessionId: main.sessionId,
    });
    const peerSub = makeSession("201:/home/dev/git/pi-config/.worktrees/wt-1610", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1610",
      model: "google/gemini-2.5-pro",
      subagentChild: true,
      subagentAgent: "test-runner",
      parentSessionId: peer.sessionId,
      activity: "working",
      streaming: true,
    });

    // Even if subagent IDs were somehow in archivedIds/pinnedIds, they stay nested and never archive/pin
    const parts = partitionSidebarSessions([peerSub, peer, mainSub, main], {
      pinnedIds: new Set([mainSub.sessionId]),
      archivedIds: new Set([peerSub.sessionId]),
    });

    assert.deepEqual(parts.pinned, []);
    assert.deepEqual(parts.archived, []);
    assert.deepEqual(parts.coms, []);
    assert.deepEqual(parts.orphanSubagents, []);
    assert.deepEqual(parts.groups.map((g) => g.name), ["pi-config"]);
    assert.deepEqual(parts.subagentsByParent.get(main.sessionId)?.map((s) => s.sessionId), [mainSub.sessionId]);
    assert.deepEqual(parts.subagentsByParent.get(peer.sessionId)?.map((s) => s.sessionId), [peerSub.sessionId]);
    assert.deepEqual(
      flattenSidebarSessions(parts).map((s) => s.sessionId),
      [main.sessionId, mainSub.sessionId, peer.sessionId, peerSub.sessionId],
    );

    assert.equal(sessionRowDisplayLabel(mainSub), "Edit sidebar");
    assert.equal(sessionRowDisplayLabel(peerSub), "test-runner");
    assert.equal(formatDocumentTitle(mainSub), "⚡ Edit sidebar — pidash");
  });

  it("routes orphan subagents to matching project folder or orphanSubagents fallback", () => {
    const main = makeSession("100:/home/dev/git/pi-config", { cwd: "/home/dev/git/pi-config" });
    const projOrphan = makeSession("102:/home/dev/git/pi-config/.worktrees/sub", {
      cwd: "/home/dev/git/pi-config/.worktrees/sub",
      subagentChild: true,
      subagentAgent: "worker",
      parentSessionId: "999:/gone",
    });
    const pureOrphan = makeSession("103:/tmp/elsewhere", {
      cwd: "/tmp/elsewhere",
      subagentChild: true,
      subagentAgent: "scout",
      parentSessionId: "999:/gone",
    });

    const parts = partitionSidebarSessions([main, projOrphan, pureOrphan], {
      pinnedIds: EMPTY_IDS,
      archivedIds: EMPTY_IDS,
    });

    assert.deepEqual(parts.groups.map((g) => g.name), ["pi-config"]);
    assert.deepEqual(parts.groups[0].projectSubagents.map((s) => s.sessionId), [projOrphan.sessionId]);
    assert.deepEqual(parts.orphanSubagents.map((s) => s.sessionId), [pureOrphan.sessionId]);
  });

  it("renders nested subagents in SessionSidebar at depth 1 & 2 with ⚡ badge, model pill, and no edit/archive buttons", async () => {
    const { container } = installReactDomShim();
    const main = makeSession("100:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      comsProject: "home__dev__git__pi-config",
    });
    const mainSub = makeSession("101:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      model: "anthropic/claude-sonnet-4",
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "UI Edit",
      parentSessionId: main.sessionId,
      activity: "working",
      streaming: true,
    });
    const peer = makeSession("200:/home/dev/git/pi-config/.worktrees/wt-1", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-1610",
      supervisedPeer: true,
      parentSessionId: main.sessionId,
    });
    const peerSub = makeSession("201:/home/dev/git/pi-config/.worktrees/wt-1", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1",
      model: "google/gemini-2.5-flash",
      subagentChild: true,
      subagentAgent: "test-runner",
      parentSessionId: peer.sessionId,
      activity: "working",
      streaming: true,
    });

    let selected: SessionInfo | null = null;
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SessionSidebar, {
          sessions: [main, mainSub, peer, peerSub],
          activeSessionId: main.sessionId,
          connected: true,
          onSelect: (s: SessionInfo) => { selected = s; },
          collapsed: false,
          onToggle: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onToggleArchive: () => {},
        }),
      );
    });

    const rows = elements(container, "div").filter((el) => el.getAttribute("data-subagent-child") === "true");
    assert.equal(rows.length, 2);

    const depth1 = rows.find((el) => el.getAttribute("data-session-id") === mainSub.sessionId)!;
    const depth2 = rows.find((el) => el.getAttribute("data-session-id") === peerSub.sessionId)!;
    assert.equal(depth1.getAttribute("data-nest-depth"), "1");
    assert.equal(depth1.getAttribute("data-nested-under"), main.sessionId);
    assert.ok(depth1.textContent?.includes("⚡"));
    assert.ok(depth1.textContent?.includes("UI Edit"));
    assert.ok(depth1.textContent?.includes("claude-sonnet-4"));
    assert.equal(elements(depth1, "button").length, 0);

    assert.equal(depth2.getAttribute("data-nest-depth"), "2");
    assert.equal(depth2.getAttribute("data-nested-under"), peer.sessionId);
    assert.ok(depth2.textContent?.includes("test-runner"));
    assert.ok(depth2.textContent?.includes("gemini-2.5-flash"));

    await act(async () => { depth2.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal((selected as SessionInfo | null)?.sessionId, peerSub.sessionId);
  });

  it("renders read-only banner in InputBar and read-only badge in InfoBar for subagentChild sessions", async () => {
    const { container } = installReactDomShim();
    let jumped = false;
    const subSession = makeSession("101:/repo", {
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "Sidebar Fix",
      parentSessionId: "100:/repo",
      model: "claude-sonnet-4",
      reasoning: true,
    });

    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement("div", null,
          createElement(InputBar, {
            disabled: false,
            streaming: true,
            readOnly: true,
            readOnlyLabel: "Subagent session (Sidebar Fix) — read-only",
            onJumpToParent: () => { jumped = true; },
            onSend: () => { throw new Error("must not send"); },
          }),
          createElement(InfoBar, {
            session: subSession,
            model: "claude-sonnet-4",
            tokens: { input: 1000, output: 500 },
            send: () => { throw new Error("must not send commands"); },
            onMessage: () => () => {},
            activePanel: null,
            onOpenPanel: () => {},
            onCompact: () => {},
          }),
        ),
      );
    });

    const banner = elements(container, "div").find((el) => el.getAttribute("data-testid") === "subagent-readonly-banner");
    assert.ok(banner);
    assert.ok(banner.textContent?.includes("read-only"));
    assert.equal(elements(container, "textarea").length, 0);

    const backBtn = elements(banner, "button")[0];
    assert.ok(backBtn);
    await act(async () => { backBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(jumped, true);

    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-subagent-badge");
    assert.ok(badge);
    assert.ok(badge.textContent?.includes("Sidebar Fix (read-only)"));
  });

  it("preserves final transcript and clears streaming when session_removed arrives for watched subagent", async () => {
    const { container } = installReactDomShim();
    let handler: (ev: any) => void = () => {};
    let currentSession: SessionInfo | null = makeSession("101:/repo", {
      subagentChild: true,
      subagentAgent: "worker",
      streaming: true,
      active: true,
      activity: "working",
    });
    let latestMessages: ChatMessage[] = [];
    let latestStreaming = true;

    function Probe() {
      const res = useMessageHandler(
        (fn) => { handler = fn; return () => {}; },
        currentSession,
        {
          preferences: {
            turnComplete: false,
            agentComplete: false,
            testResults: false,
            sessionError: false,
            toolComplete: false,
            inputNeeded: false,
          },
          notify: () => {},
        },
        (updater) => {
          currentSession = typeof updater === "function" ? updater(currentSession) : updater;
        },
      );
      latestMessages = res.messages;
      latestStreaming = res.streaming;
      return null;
    }

    const root = createRoot(container);
    mounted.push(root);
    await act(async () => root.render(createElement(Probe)));

    await act(async () => {
      handler({
        type: "session_snapshot",
        sessionId: "101:/repo",
        messages: [{ id: "s-1", role: "assistant", text: "Final subagent result" }],
        live: { think: { id: "", text: "", startTs: 0 }, assist: { id: "", text: "" }, tool: { id: "", name: "", startTs: 0, callId: "" }, asyncMsgs: {}, lastUserText: "" },
        model: "claude-sonnet-4",
        tokens: null,
        streaming: true,
        queuedCount: 0,
        streamingBehavior: null,
        availableCommands: [],
        pendingUiRequests: [],
      });
    });
    assert.equal(latestMessages.length, 1);
    assert.equal(latestStreaming, true);

    await act(async () => {
      handler({ type: "session_removed", sessionId: "101:/repo" });
    });

    assert.equal(latestMessages.length, 1);
    assert.equal(latestMessages[0].text, "Final subagent result");
    assert.equal(latestStreaming, false);
    assert.equal(currentSession?.active, false);
    assert.equal(currentSession?.streaming, false);
  });
});
