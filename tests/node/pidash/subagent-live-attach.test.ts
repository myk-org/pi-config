/**
 * #1610 — Tests for attaching live subagents read-only nested under their parent session in PiDash.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { createDaemonClient } from "../../../extensions/shared/daemon-manager.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  SUBAGENT_READ_ONLY_REASON,
  authorizeSupervisedPeerBrowserAccess,
  classifyBrowserBroadcastAccess,
  createPidashSessionState,
  disconnectPidashSession,
  handlePidashBrowserMessage,
  handlePidashBrowserWatch,
  registerPidashSession,
  shouldDeliverSupervisedPeerBroadcast,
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
import { isolatedGitEnv } from "../helpers/isolated-env.js";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let SessionSidebar: any;
let InputBar: any;
let InfoBar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({ root: path.resolve("extensions/pidash/pidash-ui"), server: { middlewareMode: true, hmr: false }, appType: "custom" });
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
  ({ InputBar } = await vite.ssrLoadModule("/src/components/InputBar.tsx"));
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
});
after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, { configurable: true, get: () => pidashInternals[key], set: (v) => { pidashInternals[key] = v; } });
}

const mounted: Root[] = [];
const originalLocalStorage = globalThis.localStorage;
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
});

const EMPTY_IDS = new Set<string>();
const makeSession = (sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo => ({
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

  it("propagates PI_PIDASH_PROJECT_ROOT and PI_PIDASH_PROJECT across Podman sandboxes, linked worktrees, and cross-project repos", () => {
    const sandboxCwd = "/home/dev/.pi/sandboxes/pi-peer-home__dev__git-peer-1618-abcd1234/workspace";
    let restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/pi-config",
      PI_PEER_PROJECT: "home__dev__git__pi-config",
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    try {
      const sameProj = buildSubagentChildSpec({ mode: "async", agentName: "worker", agent: { systemPrompt: "x" }, task: "x", cwd: sandboxCwd, persistSession: false, parentPidashSessionId: `200:${sandboxCwd}` });
      assert.equal(sameProj.env.PI_PIDASH_PROJECT_ROOT, "/home/dev/git/pi-config");
      assert.equal(sameProj.env.PI_PIDASH_PROJECT, "home__dev__git__pi-config");
    } finally { restore(); }

    restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/repo-a",
      PI_PEER_PROJECT: "home__dev__git__repo-b",
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    try {
      const crossProj = buildSubagentChildSpec({ mode: "async", agentName: "worker", agent: { systemPrompt: "x" }, task: "x", cwd: sandboxCwd, persistSession: false, parentPidashSessionId: `200:${sandboxCwd}` });
      assert.equal(crossProj.env.PI_PIDASH_PROJECT_ROOT, undefined);
      assert.equal(crossProj.env.PI_PIDASH_PROJECT, "home__dev__git__repo-b");
    } finally { restore(); }

    const root = makeTempDir("subagent-env-wt-");
    const mainRepo = path.join(root, "main-repo");
    const extWt = path.join(root, "external-wt");
    restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_PARENT_SESSION_ID: undefined,
      PI_PEER_PROJECT: undefined,
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    try {
      mkdirSync(mainRepo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.name", "T"], { cwd: mainRepo, env: isolatedGitEnv() });
      writeFileSync(path.join(mainRepo, "README.md"), "hi\n");
      execFileSync("git", ["add", "README.md"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-1618", extWt], { cwd: mainRepo, env: isolatedGitEnv() });

      const wtSpec = buildSubagentChildSpec({ mode: "async", agentName: "worker", agent: { systemPrompt: "x" }, task: "x", cwd: extWt, persistSession: false, parentPidashSessionId: `300:${extWt}`, argv: ["--coms", "--project", "main-repo"] });
      assert.equal(realpathSync(wtSpec.env.PI_PIDASH_PROJECT_ROOT!), realpathSync(mainRepo));
      assert.equal(wtSpec.env.PI_PIDASH_PROJECT, "main-repo");

      // Child running in its own real git repo prefers its own repo over inherited spawner env
      const repoB = path.join(root, "repo-b");
      mkdirSync(repoB, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repoB, env: isolatedGitEnv() });
      writeFileSync(path.join(repoB, "README.md"), "b\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoB, env: isolatedGitEnv() });
      const restoreCross = saveAndSetEnv({
        PI_COMS_SUPERVISED_PEER: "1",
        PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/repo-a",
        PI_PIDASH_PROJECT_ROOT: "/home/dev/git/repo-a",
        PI_PIDASH_PROJECT: "home__dev__git__repo-a",
        PI_PEER_PROJECT: undefined,
      });
      try {
        const ownRepoSpec = buildSubagentChildSpec({ mode: "async", agentName: "worker", agent: { systemPrompt: "x" }, task: "x", cwd: repoB, persistSession: false, parentPidashSessionId: `200:${repoB}` });
        assert.equal(realpathSync(ownRepoSpec.env.PI_PIDASH_PROJECT_ROOT!), realpathSync(repoB));
        assert.equal(ownRepoSpec.env.PI_PIDASH_PROJECT, undefined);
      } finally {
        restoreCross();
      }
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pidash read-only subagent attach client (#1610)", () => {
  it("gates connectability, UI forwarding, periodic policy, PI_PIDASH_DISABLE, and unrefSocket", async () => {
    assert.equal(isSubagentChildPidashEnabled({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isSubagentChildCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "print", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" }), false);
    assert.equal(isPidashConnectableCtx({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(isPidashConnectableCtx({ mode: "rpc", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(shouldForwardPidashUiRequest({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), false);
    const policy = getPeriodicStatusPolicy({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" });
    assert.equal(policy.intervalMs, RPC_PERIODIC_STATUS_INTERVAL_MS);
    assert.equal(policy.pollWorktrees, false);

    const restore = saveAndSetEnv({ PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" });
    let registeredHandlers = 0;
    try {
      registerPidash({ events: new EventEmitter(), on: () => { registeredHandlers++; }, registerCommand: () => { registeredHandlers++; } } as unknown as ExtensionAPI);
      assert.equal(registeredHandlers, 0);
    } finally { restore(); }

    const reqEmitter = new EventEmitter();
    let unrefCount = 0;
    const fakeWs: any = Object.assign(new EventEmitter(), { _req: reqEmitter, readyState: 0, close: () => {}, terminate: () => {} });
    const client = createDaemonClient({ events: new EventEmitter(), on: () => {}, registerCommand: () => {} } as unknown as ExtensionAPI, {
      name: "pidash-test-unref", settingKey: "pidash_enable", statusKey: "9-test", log: createLogger("pidash"), port: 19999, unrefSocket: true,
      shouldAutoSpawn: () => false, probeHealth: async () => true, createWebSocket: () => fakeWs, spawn: () => 19999,
      getStartupTimeoutSeconds: () => 1, onOpen: () => {}, onMessage: () => {}, stopDaemon: () => {},
    });
    await client.connect({ mode: "json", hasUI: false, cwd: process.cwd() });
    reqEmitter.emit("socket", { unref: () => { unrefCount++; } });
    assert.equal(unrefCount, 1);
    client.shutdown();
  });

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
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: port }));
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
    assert.equal(handlePidashBrowserWatch({ ws: { send: () => {} }, watchId: peerSub.session.sessionId, client: peerSub, remoteAddress: "192.168.1.50" }), null);
    assert.equal(handlePidashBrowserWatch({ ws: { send: () => {} }, watchId: peerSub.session.sessionId, client: peerSub, remoteAddress: "192.168.1.50", listenAddress: "0.0.0.0" }), peerSub.session.sessionId);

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

describe("sidebar nesting & UI rendering for live subagents (#1610, #1618)", () => {
  it("nests subagents under parents, routes detached worktree/sandbox subagents accurately, and avoids prefix/tie misattribution", () => {
    const main = makeSession("100:/home/dev/git/pi-config", { cwd: "/home/dev/git/pi-config", comsProject: "home__dev__git__pi-config" });
    const mainSub = makeSession("101:/home/dev/git/pi-config", { subagentChild: true, subagentAgent: "ts-expert", subagentName: "Edit sidebar", parentSessionId: main.sessionId });
    const peer = makeSession("200:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", { cwd: "/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", containerName: "pi-peer-pi-config-worker-deadbeef", comsName: "worker", comsProject: "home__dev__git__pi-config", supervisedPeer: true, parentSessionId: main.sessionId });
    const peerSub = makeSession("201:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", { subagentChild: true, subagentAgent: "test-runner", parentSessionId: peer.sessionId });
    const shutdownDream = makeSession("150:/tmp/scratch", { cwd: "/tmp/scratch", subagentChild: true, subagentAgent: "worker", subagentName: "Dream", parentSessionId: "99:/home/dev/git/pi-config" });
    const extWtSub = makeSession("151:/tmp/ext-wt", { cwd: "/tmp/ext-wt", projectRoot: "/home/dev/git/pi-config", subagentChild: true, subagentAgent: "test-runner", parentSessionId: "98:/tmp/ext-wt" });
    const slugSub = makeSession("152:/home/dev/.pi/sandboxes/pi-peer-x/workspace", { cwd: "/home/dev/.pi/sandboxes/pi-peer-x/workspace", projectSlug: "home__dev__git__pi-config", subagentChild: true, subagentAgent: "worker", parentSessionId: "97:/x" });
    const pureOrphan = makeSession("103:/tmp/elsewhere", { cwd: "/tmp/elsewhere", subagentChild: true, subagentAgent: "scout", parentSessionId: "999:/gone" });

    const parts = partitionSidebarSessions([peerSub, peer, mainSub, main, shutdownDream, extWtSub, slugSub, pureOrphan], { pinnedIds: new Set([mainSub.sessionId]), archivedIds: new Set([peerSub.sessionId]) });
    assert.deepEqual(parts.pinned, []);
    assert.deepEqual(parts.subagentsByParent.get(main.sessionId)?.map((s) => s.sessionId), [mainSub.sessionId]);
    assert.deepEqual(parts.subagentsByParent.get(peer.sessionId)?.map((s) => s.sessionId), [peerSub.sessionId]);
    assert.deepEqual(new Set(parts.groups[0].projectSubagents.map((s) => s.sessionId)), new Set([shutdownDream.sessionId, extWtSub.sessionId, slugSub.sessionId]));
    assert.deepEqual(parts.orphanSubagents.map((s) => s.sessionId), [pureOrphan.sessionId]);
    assert.equal(flattenSidebarSessions(parts).indexOf(mainSub), 1);
    assert.equal(sessionRowDisplayLabel(mainSub), "Edit sidebar");
    assert.equal(sessionRowDisplayLabel(peerSub), "test-runner");
    assert.equal(formatDocumentTitle(mainSub), "⚡ Edit sidebar — pidash");

    // Prefix isolation & explicit projectSlug precedence & worktree disambiguation
    const repoA = makeSession("10:/home/dev/git/pi", { cwd: "/home/dev/git/pi" });
    const repoB = makeSession("11:/home/dev/git/repo-b", { cwd: "/home/dev/git/repo-b" });
    const unattrPiConfig = makeSession("20:/home/dev/.pi/sandboxes/pi-peer-pi-config-w-deadbeef/workspace", { cwd: "/home/dev/.pi/sandboxes/pi-peer-pi-config-w-deadbeef/workspace", subagentChild: true, subagentAgent: "worker", parentSessionId: "19:/x" });
    const crossSlug = makeSession("21:/sb/w/workspace", { cwd: "/sb/w/workspace", projectRoot: "/home/dev/git/pi", projectSlug: "home__dev__git__repo-b", subagentChild: true, subagentAgent: "worker", parentSessionId: "18:/x" });
    const p2 = partitionSidebarSessions([repoA, repoB, unattrPiConfig, crossSlug], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.deepEqual(p2.groups.find((g) => g.cwd === "/home/dev/git/pi")?.projectSubagents, []);
    assert.deepEqual(p2.groups.find((g) => g.cwd === "/home/dev/git/repo-b")?.projectSubagents.map((s) => s.sessionId), [crossSlug.sessionId]);
    assert.deepEqual(p2.orphanSubagents.map((s) => s.sessionId), [unattrPiConfig.sessionId]);

    const wtA = makeSession("30:/repo/.worktrees/wt-a", { cwd: "/repo/.worktrees/wt-a", projectRoot: "/repo" });
    const wtB = makeSession("31:/repo/.worktrees/wt-b", { cwd: "/repo/.worktrees/wt-b", projectRoot: "/repo" });
    const wtBSub = makeSession("32:/tmp/x", { cwd: "/tmp/x", projectRoot: "/repo", subagentChild: true, subagentAgent: "worker", parentSessionId: "29:/repo/.worktrees/wt-b" });
    const tiedSub = makeSession("33:/tmp/y", { cwd: "/tmp/y", projectRoot: "/repo", subagentChild: true, subagentAgent: "scout", parentSessionId: "28:/tmp/y" });
    const p3 = partitionSidebarSessions([wtA, wtB, wtBSub, tiedSub], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.deepEqual(p3.groups.find((g) => g.cwd.endsWith("wt-b"))?.projectSubagents.map((s) => s.sessionId), [wtBSub.sessionId]);
    assert.deepEqual(p3.orphanSubagents.map((s) => s.sessionId), [tiedSub.sessionId]);
  });

  it("renders nested subagents in SessionSidebar (including under archived parent), read-only InputBar/InfoBar, and preserves transcript on session_removed", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);

    const main = makeSession("100:/home/dev/git/pi-config", { cwd: "/home/dev/git/pi-config", comsProject: "home__dev__git__pi-config" });
    const mainSub = makeSession("101:/home/dev/git/pi-config", { model: "anthropic/claude-sonnet-4", subagentChild: true, subagentAgent: "ts-expert", subagentName: "UI Edit", parentSessionId: main.sessionId, activity: "working", streaming: true });
    const peer = makeSession("200:/home/dev/git/pi-config/.worktrees/wt-1", { cwd: "/home/dev/git/pi-config/.worktrees/wt-1", comsProject: "home__dev__git__pi-config", comsName: "peer-1610", supervisedPeer: true, parentSessionId: main.sessionId });
    const peerSub = makeSession("201:/home/dev/git/pi-config/.worktrees/wt-1", { model: "google/gemini-2.5-flash", subagentChild: true, subagentAgent: "test-runner", parentSessionId: peer.sessionId, activity: "working", streaming: true });

    let selected: SessionInfo | null = null;
    await act(async () => {
      root.render(createElement(SessionSidebar, { sessions: [main, mainSub, peer, peerSub], activeSessionId: main.sessionId, connected: true, onSelect: (s: SessionInfo) => { selected = s; }, collapsed: false, onToggle: () => {} }));
    });
    const rows = elements(container, "div").filter((el) => el.getAttribute("data-subagent-child") === "true");
    assert.equal(rows.find((el) => el.getAttribute("data-session-id") === mainSub.sessionId)?.getAttribute("data-nest-depth"), "1");
    const depth2 = rows.find((el) => el.getAttribute("data-session-id") === peerSub.sessionId)!;
    assert.equal(depth2.getAttribute("data-nest-depth"), "2");
    await act(async () => { depth2.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal((selected as SessionInfo | null)?.sessionId, peerSub.sessionId);

    // InputBar read-only banner + InfoBar read-only badge
    let jumped = false;
    await act(async () => {
      root.render(createElement("div", null,
        createElement(InputBar, { disabled: false, streaming: true, readOnly: true, readOnlyLabel: "Subagent session (read-only) · Sidebar Fix", onJumpToParent: () => { jumped = true; }, onSend: () => { throw new Error("no"); } }),
        createElement(InfoBar, { session: mainSub, model: "claude-sonnet-4", tokens: null, send: () => { throw new Error("no"); }, onMessage: () => () => {}, activePanel: null, onOpenPanel: () => {}, onCompact: () => {} }),
      ));
    });
    const banner = elements(container, "div").find((el) => el.getAttribute("data-testid") === "subagent-readonly-banner")!;
    assert.equal(elements(container, "textarea").length, 0);
    await act(async () => { elements(banner, "button")[0].dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(jumped, true);
    assert.ok(elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-subagent-badge")?.textContent?.includes("UI Edit (read-only)"));

    // Transcript preserved as inactive on session_removed
    let handler: (ev: any) => void = () => {};
    let currentSession: SessionInfo | null = makeSession("101:/repo", { subagentChild: true, subagentAgent: "worker", streaming: true, active: true });
    let latestMessages: ChatMessage[] = [];
    let latestStreaming = true;
    function Probe() {
      const res = useMessageHandler((fn) => { handler = fn; return () => {}; }, currentSession, { preferences: { turnComplete: false, agentComplete: false, testResults: false, sessionError: false, toolComplete: false, inputNeeded: false }, notify: () => {} }, (u) => { currentSession = typeof u === "function" ? u(currentSession) : u; });
      latestMessages = res.messages;
      latestStreaming = res.streaming;
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    await act(async () => handler({ type: "session_snapshot", sessionId: "101:/repo", messages: [{ id: "s-1", role: "assistant", text: "Final result" }], live: { think: { id: "", text: "", startTs: 0 }, assist: { id: "", text: "" }, tool: { id: "", name: "", startTs: 0, callId: "" }, asyncMsgs: {}, lastUserText: "" }, model: "claude-sonnet-4", tokens: null, streaming: true, queuedCount: 0, streamingBehavior: null, availableCommands: [], pendingUiRequests: [] }));
    await act(async () => handler({ type: "session_removed", sessionId: "101:/repo" }));
    assert.equal(latestMessages[0]?.text, "Final result");
    assert.equal(latestStreaming, false);
    assert.equal(currentSession?.active, false);
  });
});
