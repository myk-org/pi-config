/**
 * #1610 — Focused single-behavior unit tests for attaching live subagents read-only
 * nested under their parent session in PiDash.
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

async function withSubagentWsHarness(
  envOverrides: Record<string, string | undefined>,
  run: (h: {
    reg: Record<string, unknown>;
    frames: Array<Record<string, unknown>>;
    serverSocket: any;
    events: EventEmitter;
    counters: { userMessages: number; uiResponses: number; aborts: number };
  }) => Promise<void>,
): Promise<void> {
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
    PI_PIDASH_LOCALHOST_ONLY: undefined,
    PI_PIDASH_PROJECT_ROOT: undefined,
    PI_PIDASH_PROJECT: undefined,
    PI_PEER_PROJECT: undefined,
    __PI_PARENT_SESSION_ID: "pi-sess-555",
    PI_PIDASH_HOST: undefined,
    PI_PIDASH_PORT: undefined,
    PI_COMS_SUPERVISED_PEER: undefined,
    PI_COMS_CONTAINER_NAME: undefined,
    PI_COMS_PARENT_SESSION_ID: undefined,
    ...envOverrides,
  });

  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const events = new EventEmitter();
  const counters = { userMessages: 0, uiResponses: 0, aborts: 0 };
  events.on("pidash:ui-response", () => { counters.uiResponses++; });

  const pi = {
    events,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    sendUserMessage: () => { counters.userMessages++; },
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
    abort: () => { counters.aborts++; },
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

    await run({ reg, frames, serverSocket, events, counters });
  } finally {
    emitPi("session_shutdown", {}, ctx);
    process.argv = prevArgv;
    await closeServer(server, sockets);
    setGlobalSettingsPath(null);
    clearSettingsCache();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("subagent child env propagation (#1610)", () => {
  it("propagates PI_SUBAGENT_NAME when displayName is provided", () => {
    const cwd = makeTempDir("subagent-env-name-");
    const restore = saveAndSetEnv({ PI_SUBAGENT_NAME: "stale-name", PI_PIDASH_DISABLE: undefined });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "ts-expert",
        agent: { systemPrompt: "TypeScript work" },
        task: "Fix sidebar",
        cwd,
        persistSession: false,
        displayName: "Review sidebar",
      });
      assert.equal(spec.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(spec.env.PI_AGENT_NAME, "ts-expert");
      assert.equal(spec.env.PI_SUBAGENT_NAME, "Review sidebar");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("propagates explicit parentPidashSessionId via PI_PIDASH_PARENT_SESSION_ID", () => {
    const cwd = makeTempDir("subagent-env-parent-");
    const restore = saveAndSetEnv({ PI_PIDASH_PARENT_SESSION_ID: undefined });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "ts-expert",
        agent: { systemPrompt: "Work" },
        task: "Fix sidebar",
        cwd,
        persistSession: false,
        parentPidashSessionId: "200:/peer-worktree",
      });
      assert.equal(spec.env.PI_PIDASH_PARENT_SESSION_ID, "200:/peer-worktree");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("scrubs inherited COMS peer identity while preserving localhost-only restriction via PI_PIDASH_LOCALHOST_ONLY", () => {
    const cwd = makeTempDir("subagent-env-peer-");
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "999:/main-llm",
      PI_PIDASH_LOCALHOST_ONLY: undefined,
    });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Work" },
        task: "Run tests",
        cwd,
        persistSession: false,
      });
      assert.equal(spec.env.PI_COMS_SUPERVISED_PEER, undefined);
      assert.equal(spec.env.PI_COMS_PARENT_SESSION_ID, undefined);
      assert.equal(spec.env.PI_PIDASH_LOCALHOST_ONLY, "1");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("sets PI_PIDASH_DISABLE=1 when disablePidash is true", () => {
    const cwd = makeTempDir("subagent-env-dream-");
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
      assert.equal(spec.env.PI_PIDASH_DISABLE, "1");
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("leaves PI_PIDASH_DISABLE unset when disablePidash is omitted", () => {
    const cwd = makeTempDir("subagent-env-normal-");
    const restore = saveAndSetEnv({ PI_PIDASH_DISABLE: undefined });
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Work" },
        task: "Inspect code",
        cwd,
        persistSession: false,
      });
      assert.equal(spec.env.PI_PIDASH_DISABLE, undefined);
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("propagates PI_PIDASH_PROJECT_ROOT and PI_PIDASH_PROJECT from Podman sandbox peer env (#1618)", () => {
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/pi-config",
      PI_PEER_PROJECT: "home__dev__git__pi-config",
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    const sandboxCwd = "/home/dev/.pi/sandboxes/pi-peer-home__dev__git-peer-1618-abcd1234/workspace";
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Dream" },
        task: "Consolidate memory",
        cwd: sandboxCwd,
        persistSession: false,
        displayName: "Dream",
        parentPidashSessionId: `200:${sandboxCwd}`,
      });
      assert.equal(spec.env.PI_PIDASH_PROJECT_ROOT, "/home/dev/git/pi-config");
      assert.equal(spec.env.PI_PIDASH_PROJECT, "home__dev__git__pi-config");
      assert.equal(spec.env.PI_PIDASH_LOCALHOST_ONLY, "1");
      assert.equal(spec.env.PI_COMS_PARENT_SESSION_ID, undefined);
    } finally {
      restore();
    }
  });

  it("propagates main repo PI_PIDASH_PROJECT_ROOT from an external linked git worktree (#1618)", () => {
    const root = makeTempDir("subagent-env-wt-");
    const mainRepo = path.join(root, "main-repo");
    const extWt = path.join(root, "external-wt");
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_PARENT_SESSION_ID: undefined,
      PI_PEER_PROJECT: undefined,
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    try {
      mkdirSync(mainRepo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, env: isolatedGitEnv() });
      writeFileSync(path.join(mainRepo, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo, env: isolatedGitEnv() });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-1618", extWt], { cwd: mainRepo, env: isolatedGitEnv() });

      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Work" },
        task: "Run task",
        cwd: extWt,
        persistSession: false,
        parentPidashSessionId: `300:${extWt}`,
        argv: ["--coms", "--project", "main-repo"],
      });
      assert.equal(realpathSync(spec.env.PI_PIDASH_PROJECT_ROOT!), realpathSync(mainRepo));
      assert.equal(spec.env.PI_PIDASH_PROJECT, "main-repo");
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers subagent's own git repo over spawner PI_COMS_PARENT_SESSION_ID and inherited projectRoot (#1618)", () => {
    const root = makeTempDir("subagent-env-crossrepo-");
    const repoB = path.join(root, "repo-b");
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/repo-a",
      PI_PIDASH_PROJECT_ROOT: "/home/dev/git/repo-a",
      PI_PIDASH_PROJECT: "home__dev__git__repo-a",
      PI_PEER_PROJECT: undefined,
    });
    try {
      mkdirSync(repoB, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoB, env: isolatedGitEnv() });
      writeFileSync(path.join(repoB, "README.md"), "b\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoB, env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoB, env: isolatedGitEnv() });

      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Work" },
        task: "Inspect repo B",
        cwd: repoB,
        persistSession: false,
        parentPidashSessionId: `200:${repoB}`,
      });
      assert.equal(realpathSync(spec.env.PI_PIDASH_PROJECT_ROOT!), realpathSync(repoB));
      assert.equal(spec.env.PI_PIDASH_PROJECT, undefined);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("omits spawner host root when cross-project Podman peer targets a different PI_PEER_PROJECT (#1618)", () => {
    const restore = saveAndSetEnv({
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/repo-a",
      PI_PEER_PROJECT: "home__dev__git__repo-b",
      PI_PIDASH_PROJECT_ROOT: undefined,
      PI_PIDASH_PROJECT: undefined,
    });
    const sandboxCwd = "/home/dev/.pi/sandboxes/pi-peer-home__dev__git-worker-1234abcd/workspace";
    try {
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: "worker",
        agent: { systemPrompt: "Work" },
        task: "Work in repo B",
        cwd: sandboxCwd,
        persistSession: false,
        parentPidashSessionId: `200:${sandboxCwd}`,
      });
      assert.equal(spec.env.PI_PIDASH_PROJECT_ROOT, undefined);
      assert.equal(spec.env.PI_PIDASH_PROJECT, "home__dev__git__repo-b");
    } finally {
      restore();
    }
  });
});

describe("pidash read-only subagent attach client (#1610)", () => {
  it("allows json subagent child in isPidashConnectableCtx", () => {
    assert.equal(isSubagentChildPidashEnabled({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isSubagentChildCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
  });

  it("allows print subagent child in isPidashConnectableCtx", () => {
    assert.equal(isSubagentChildCtx({ mode: "print", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isPidashConnectableCtx({ mode: "print", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), true);
  });

  it("blocks subagent child when PI_PIDASH_DISABLE=1", () => {
    assert.equal(isSubagentChildPidashEnabled({ PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" }), false);
    assert.equal(
      isPidashConnectableCtx({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_PIDASH_DISABLE: "1" }),
      false,
    );
  });

  it("blocks subagent child claiming tui or rpc mode", () => {
    assert.equal(isPidashConnectableCtx({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(
      isPidashConnectableCtx({ mode: "rpc", hasUI: false }, { PI_SUBAGENT_CHILD: "1", PI_COMS_SUPERVISED_PEER: "1" }),
      false,
    );
  });

  it("blocks UI request forwarding for subagent children", () => {
    assert.equal(shouldForwardPidashUiRequest({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(shouldForwardPidashUiRequest({ mode: "tui", hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);
  });

  it("uses lightweight periodic status policy for subagent children", () => {
    const policy = getPeriodicStatusPolicy({ mode: "json", hasUI: false }, { PI_SUBAGENT_CHILD: "1" });
    assert.equal(policy.intervalMs, RPC_PERIODIC_STATUS_INTERVAL_MS);
    assert.equal(policy.pollWorktrees, false);
    assert.equal(policy.includeInitialWorktreeDirty, false);
  });

  it("registers subagent metadata on WS connect in --mode json -p", async () => {
    await withSubagentWsHarness({}, async ({ reg }) => {
      assert.equal(reg.subagentChild, true);
      assert.equal(reg.subagentAgent, "code-reviewer-quality");
      assert.equal(reg.subagentName, "Quality Review");
      assert.equal(reg.parentSessionId, "555:/repo");
      assert.equal(reg.parentPiSessionId, "pi-sess-555");
      assert.equal(reg.supervisedPeer, undefined);
      assert.equal(reg.comsProject, undefined);
    });
  });

  it("forwards localhostOnly=true on register when PI_PIDASH_LOCALHOST_ONLY=1", async () => {
    await withSubagentWsHarness({ PI_PIDASH_LOCALHOST_ONLY: "1" }, async ({ reg }) => {
      assert.equal(reg.subagentChild, true);
      assert.equal(reg.localhostOnly, true);
    });
  });

  it("forwards projectRoot and projectSlug on subagent register while keeping comsProject undefined (#1618)", async () => {
    await withSubagentWsHarness(
      {
        PI_PIDASH_PROJECT_ROOT: "/home/dev/git/pi-config",
        PI_PIDASH_PROJECT: "home__dev__git__pi-config",
      },
      async ({ reg }) => {
        assert.equal(reg.subagentChild, true);
        assert.equal(reg.projectRoot, "/home/dev/git/pi-config");
        assert.equal(reg.projectSlug, "home__dev__git__pi-config");
        assert.equal(reg.comsProject, undefined);
      },
    );
  });

  it("drops inbound prompts, UI responses, and commands on subagent WS", async () => {
    await withSubagentWsHarness({}, async ({ serverSocket, counters }) => {
      serverSocket.send(JSON.stringify({ type: "prompt", text: "hijack" }));
      serverSocket.send(JSON.stringify({ type: "extension_ui_response", id: "u1", value: "ok" }));
      serverSocket.send(JSON.stringify({ type: "pidash-command", command: "abort" }));
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(counters.userMessages, 0);
      assert.equal(counters.uiResponses, 0);
      assert.equal(counters.aborts, 0);
    });
  });

  it("drops outbound pidash:ui-request events on subagent WS", async () => {
    await withSubagentWsHarness({}, async ({ events, frames }) => {
      events.emit("pidash:ui-request", { type: "extension_ui_request", id: "ask-sub", method: "select", title: "No" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(frames.some((f) => f.type === "extension_ui_request"), false);
    });
  });

  it("unrefs pending WebSocket handshake socket immediately when unrefSocket is enabled", async () => {
    const reqEmitter = new EventEmitter();
    let unrefCount = 0;
    const fakeWs: any = new EventEmitter();
    fakeWs._req = reqEmitter;
    fakeWs.readyState = 0;
    fakeWs.close = () => {};
    fakeWs.terminate = () => {};

    const pi = {
      events: new EventEmitter(),
      on: () => {},
      registerCommand: () => {},
    } as unknown as ExtensionAPI;

    const client = createDaemonClient(pi, {
      name: "pidash-test-unref",
      settingKey: "pidash_enable",
      statusKey: "9-test",
      log: createLogger("pidash"),
      port: 19999,
      unrefSocket: true,
      shouldAutoSpawn: () => false,
      probeHealth: async () => true,
      createWebSocket: () => fakeWs,
      spawn: () => 19999,
      getStartupTimeoutSeconds: () => 1,
      onOpen: () => {},
      onMessage: () => {},
      stopDaemon: () => {},
    });

    const ctx = { mode: "json", hasUI: false, cwd: process.cwd() };
    await client.connect(ctx);
    reqEmitter.emit("socket", { unref: () => { unrefCount++; } });
    assert.equal(unrefCount, 1);
    client.shutdown();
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

describe("pidash-session-state subagent lifecycle (#1610)", () => {
  it("resolves parentSessionId via parentPiSessionId fallback", () => {
    const state = createPidashSessionState(() => {});
    state.register({ send: () => {} }, {
      sessionId: "100:/repo",
      piSessionId: "pi-parent-1",
      pid: 100,
      cwd: "/repo",
      model: "Gemini 4 Neon",
    });
    const subClient = state.register({ send: () => {} }, {
      sessionId: "200:/repo",
      pid: 200,
      cwd: "/repo",
      model: "Claude Sonnet 4",
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "UI helper",
      parentPiSessionId: "pi-parent-1",
    });
    assert.equal(subClient.session.parentSessionId, "100:/repo");
    assert.equal(subClient.session.subagentChild, true);
    assert.equal(subClient.session.supervisedPeer, undefined);
  });

  it("inherits localhostOnly from supervised peer ancestor and blocks remote LAN watch", () => {
    const state = createPidashSessionState(() => {});
    state.register({ send: () => {} }, {
      sessionId: "100:/repo",
      pid: 100,
      cwd: "/repo",
      model: "Gemini 4 Neon",
    });
    state.register({ send: () => {} }, {
      sessionId: "200:/repo/.worktrees/peer",
      pid: 200,
      cwd: "/repo/.worktrees/peer",
      model: "Gemini 4 Neon",
      supervisedPeer: true,
      parentSessionId: "100:/repo",
    });
    const peerSub = state.register({ send: () => {} }, {
      sessionId: "201:/repo/.worktrees/peer",
      pid: 201,
      cwd: "/repo/.worktrees/peer",
      model: "Claude Sonnet 4",
      subagentChild: true,
      subagentAgent: "test-runner",
      parentSessionId: "200:/repo/.worktrees/peer",
    });

    assert.equal(peerSub.session.localhostOnly, true);
    assert.equal(peerSub.session.projectRoot, "/repo");
    assert.equal(
      authorizeSupervisedPeerBrowserAccess({ targetSession: peerSub.session, remoteAddress: "192.168.1.50" }).allowed,
      false,
    );
    assert.equal(
      shouldDeliverSupervisedPeerBroadcast({ session: peerSub.session, remoteAddress: "192.168.1.50" }),
      false,
    );
    assert.equal(
      authorizeSupervisedPeerBrowserAccess({ targetSession: peerSub.session, remoteAddress: "127.0.0.1" }).allowed,
      true,
    );

    const lanFrames: any[] = [];
    const watchResult = handlePidashBrowserWatch({
      ws: { send: (d) => lanFrames.push(JSON.parse(d)) },
      watchId: peerSub.session.sessionId,
      client: peerSub,
      remoteAddress: "192.168.1.50",
    });
    assert.equal(watchResult, null);
    assert.equal(lanFrames[0]?.type, "watch_denied");
  });

  it("rejects browser prompts, UI responses, and commands targeting a subagent", () => {
    const state = createPidashSessionState(() => {});
    const subSent: string[] = [];
    state.register({ send: (d: string) => subSent.push(d) }, {
      sessionId: "200:/repo",
      pid: 200,
      cwd: "/repo",
      subagentChild: true,
      subagentAgent: "worker",
    });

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
  });

  it("auto-removes disconnected subagent sessions immediately with session_removed", () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const state = createPidashSessionState((ev) => broadcasts.push(ev as Record<string, unknown>));
    const subWs = { send: () => {} };
    const subClient = state.register(subWs, {
      sessionId: "200:/repo",
      pid: 200,
      cwd: "/repo",
      subagentChild: true,
      subagentAgent: "worker",
    });

    broadcasts.length = 0;
    state.disconnect(subClient, subWs, "close");
    assert.equal(state.sessions.has("200:/repo"), false);
    assert.deepEqual(broadcasts, [{ type: "session_removed", sessionId: "200:/repo" }]);
  });

  it("retains disconnected non-subagent sessions as inactive with session_updated", () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const sessions = new Map<string, PiClient>();
    const parentWs = { send: () => {} };
    const parentClient = registerPidashSession(
      sessions,
      parentWs,
      { sessionId: "100:/repo", pid: 100, cwd: "/repo" },
      () => {},
    );
    disconnectPidashSession(parentClient, parentWs, "close", (ev) => broadcasts.push(ev as Record<string, unknown>), sessions);
    assert.equal(sessions.has("100:/repo"), true);
    assert.equal(parentClient.session.active, false);
    assert.equal(broadcasts[0]?.type, "session_updated");
  });
});

describe("pidash loopback /api/* subagent exposure (#1610)", () => {
  it("exposes live subagent metadata on /api/agents", async () => {
    const tmpRoot = makeTempDir("pidash-api-agents-sub-");
    const projDir = path.join(tmpRoot, "repo");
    mkdirSync(projDir, { recursive: true });
    try {
      const piClients = new Map<string, PiClient>();
      registerPidashSession(piClients, { send: () => {} }, { sessionId: "100:" + projDir, pid: 100, cwd: projDir }, () => {});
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
          projectRoot: projDir,
          projectSlug: "repo",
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
      assert.equal(agentsBody.subagentSessions[0].projectRoot, projDir);
      assert.equal(agentsBody.subagentSessions[0].projectSlug, "repo");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("exposes live subagent metadata and count on /api/status", async () => {
    const tmpRoot = makeTempDir("pidash-api-status-sub-");
    const projDir = path.join(tmpRoot, "repo");
    mkdirSync(projDir, { recursive: true });
    try {
      const piClients = new Map<string, PiClient>();
      registerPidashSession(piClients, { send: () => {} }, { sessionId: "100:" + projDir, pid: 100, cwd: projDir }, () => {});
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
        execVersionCmd: async () => null,
      };
      const router = createPidashApiRouter(deps);
      const statusRes = await invokeRouter(router, `/api/status?cwd=${encodeURIComponent(projDir)}`);
      assert.equal(statusRes.statusCode, 200);
      const statusBody = statusRes.json();
      assert.equal(statusBody.sessions.subagents, 1);
      const sub = statusBody.sessions.sessions.find((s: any) => s.sessionId === "200:" + projDir);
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
  it("nests subagents under Main LLM and under Supervised Peer in partitionSidebarSessions", () => {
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

    const parts = partitionSidebarSessions([peerSub, peer, mainSub, main], {
      pinnedIds: new Set([mainSub.sessionId]),
      archivedIds: new Set([peerSub.sessionId]),
    });

    assert.deepEqual(parts.pinned, []);
    assert.deepEqual(parts.archived, []);
    assert.deepEqual(parts.groups.map((g) => g.name), ["pi-config"]);
    assert.deepEqual(parts.subagentsByParent.get(main.sessionId)?.map((s) => s.sessionId), [mainSub.sessionId]);
    assert.deepEqual(parts.subagentsByParent.get(peer.sessionId)?.map((s) => s.sessionId), [peerSub.sessionId]);
    assert.deepEqual(
      flattenSidebarSessions(parts).map((s) => s.sessionId),
      [main.sessionId, mainSub.sessionId, peer.sessionId, peerSub.sessionId],
    );
  });

  it("formats subagent row display labels and document title with subagentName fallback to subagentAgent", () => {
    const namedSub = makeSession("101:/repo", {
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "Edit sidebar",
    });
    const unnamedSub = makeSession("102:/repo", {
      subagentChild: true,
      subagentAgent: "test-runner",
    });
    assert.equal(sessionRowDisplayLabel(namedSub), "Edit sidebar");
    assert.equal(sessionRowDisplayLabel(unnamedSub), "test-runner");
    assert.equal(formatDocumentTitle(namedSub), "⚡ Edit sidebar — pidash");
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

    assert.deepEqual(parts.groups[0].projectSubagents.map((s) => s.sessionId), [projOrphan.sessionId]);
    assert.deepEqual(parts.orphanSubagents.map((s) => s.sessionId), [pureOrphan.sessionId]);
  });

  it("attaches parent-disconnected shutdown Dream & worktree/sandbox subagents to owning project group (#1618)", () => {
    const main = makeSession("100:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      comsProject: "home__dev__git__pi-config",
    });
    const peer = makeSession("105:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace",
      containerName: "pi-peer-pi-config-worker-deadbeef",
      comsName: "worker",
      comsProject: "home__dev__git__pi-config",
      supervisedPeer: true,
      parentSessionId: main.sessionId,
    });
    // 1. Shutdown Dream whose parent disconnected and whose cwd differs, matched via parentSessionId :cwd suffix
    const shutdownDream = makeSession("150:/tmp/scratch", {
      cwd: "/tmp/scratch",
      subagentChild: true,
      subagentAgent: "worker",
      subagentName: "Dream",
      parentSessionId: "99:/home/dev/git/pi-config",
    });
    // 2. External linked worktree subagent matched via propagated projectRoot
    const extWorktreeSub = makeSession("151:/tmp/ext-wt-1618", {
      cwd: "/tmp/ext-wt-1618",
      projectRoot: "/home/dev/git/pi-config",
      subagentChild: true,
      subagentAgent: "test-runner",
      parentSessionId: "98:/tmp/ext-wt-1618",
    });
    // 3. Podman sandbox peer subagent matched via propagated projectSlug (even without projectRoot)
    const sandboxSlugSub = makeSession("152:/home/dev/.pi/sandboxes/pi-peer-home__dev__git-peer-1618-abcd1234/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-home__dev__git-peer-1618-abcd1234/workspace",
      projectSlug: "home__dev__git__pi-config",
      subagentChild: true,
      subagentAgent: "worker",
      subagentName: "Dream",
      parentSessionId: "97:/home/dev/.pi/sandboxes/pi-peer-home__dev__git-peer-1618-abcd1234/workspace",
    });
    // 4. Podman sandbox subagent with restarted peer PID matched via exact peer container/workspace
    const sandboxExactContainerSub = makeSession("153:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace",
      subagentChild: true,
      subagentAgent: "ts-expert",
      parentSessionId: "96:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace",
    });

    const parts = partitionSidebarSessions(
      [main, peer, shutdownDream, extWorktreeSub, sandboxSlugSub, sandboxExactContainerSub],
      { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS },
    );

    assert.equal(parts.orphanSubagents.length, 0);
    assert.deepEqual(
      new Set(parts.groups[0].projectSubagents.map((s) => s.sessionId)),
      new Set([
        shutdownDream.sessionId,
        extWorktreeSub.sessionId,
        sandboxSlugSub.sessionId,
        sandboxExactContainerSub.sessionId,
      ]),
    );
  });

  it("matches sibling worktree subagent when main interactive session is itself in a worktree (#1618)", () => {
    const wtMain = makeSession("100:/home/dev/git/pi-config/.worktrees/wt-main", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-main",
    });
    const siblingSub = makeSession("201:/home/dev/git/pi-config/.worktrees/wt-other", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-other",
      subagentChild: true,
      subagentAgent: "worker",
      subagentName: "Dream",
      parentSessionId: "200:/home/dev/git/pi-config/.worktrees/wt-other",
    });

    const parts = partitionSidebarSessions([wtMain, siblingSub], {
      pinnedIds: EMPTY_IDS,
      archivedIds: EMPTY_IDS,
    });

    assert.equal(parts.orphanSubagents.length, 0);
    assert.deepEqual(parts.groups[0].projectSubagents.map((s) => s.sessionId), [siblingSub.sessionId]);
  });

  it("routes sibling worktree detached subagent to its specific worktree group and avoids tying ambiguity (#1618)", () => {
    const wtA = makeSession("100:/home/dev/git/pi-config/.worktrees/wt-a", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-a",
      projectRoot: "/home/dev/git/pi-config",
    });
    const wtB = makeSession("101:/home/dev/git/pi-config/.worktrees/wt-b", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-b",
      projectRoot: "/home/dev/git/pi-config",
    });
    // Carries shared repo projectRoot, but its parentSessionId identifies wt-b specifically.
    const wtBSub = makeSession("201:/tmp/scratch", {
      cwd: "/tmp/scratch",
      projectRoot: "/home/dev/git/pi-config",
      subagentChild: true,
      subagentAgent: "worker",
      parentSessionId: "199:/home/dev/git/pi-config/.worktrees/wt-b",
    });
    // Carries only shared repo projectRoot with no worktree-specific signal — ambiguous across wt-a & wt-b.
    const tiedSub = makeSession("202:/tmp/other", {
      cwd: "/tmp/other",
      projectRoot: "/home/dev/git/pi-config",
      subagentChild: true,
      subagentAgent: "scout",
      parentSessionId: "198:/tmp/other",
    });

    const parts = partitionSidebarSessions([wtA, wtB, wtBSub, tiedSub], {
      pinnedIds: EMPTY_IDS,
      archivedIds: EMPTY_IDS,
    });

    const groupA = parts.groups.find((g) => g.cwd.endsWith("wt-a"));
    const groupB = parts.groups.find((g) => g.cwd.endsWith("wt-b"));
    assert.deepEqual(groupA?.projectSubagents, []);
    assert.deepEqual(groupB?.projectSubagents.map((s) => s.sessionId), [wtBSub.sessionId]);
    assert.deepEqual(parts.orphanSubagents.map((s) => s.sessionId), [tiedSub.sessionId]);
  });

  it("prefers explicit projectSlug over host projectRoot for cross-project detached peer subagents (#1618)", () => {
    const repoA = makeSession("100:/home/dev/git/repo-a", { cwd: "/home/dev/git/repo-a" });
    const repoB = makeSession("101:/home/dev/git/repo-b", { cwd: "/home/dev/git/repo-b" });
    const crossPeerSub = makeSession("201:/home/dev/.pi/sandboxes/pi-peer-home__dev__git-worker-deadbeef/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-home__dev__git-worker-deadbeef/workspace",
      projectRoot: "/home/dev/git/repo-a",
      projectSlug: "home__dev__git__repo-b",
      subagentChild: true,
      subagentAgent: "worker",
      subagentName: "Dream",
      parentSessionId: "200:/home/dev/.pi/sandboxes/pi-peer-home__dev__git-worker-deadbeef/workspace",
    });

    const parts = partitionSidebarSessions([repoA, repoB, crossPeerSub], {
      pinnedIds: EMPTY_IDS,
      archivedIds: EMPTY_IDS,
    });

    const groupA = parts.groups.find((g) => g.cwd === "/home/dev/git/repo-a");
    const groupB = parts.groups.find((g) => g.cwd === "/home/dev/git/repo-b");
    assert.deepEqual(groupA?.projectSubagents, []);
    assert.deepEqual(groupB?.projectSubagents.map((s) => s.sessionId), [crossPeerSub.sessionId]);
    assert.equal(parts.orphanSubagents.length, 0);
  });

  it("never attaches an unattributed pi-config sandbox container to an unrelated shorter-prefix pi project (#1618)", () => {
    const unrelatedPi = makeSession("100:/home/dev/git/pi", { cwd: "/home/dev/git/pi" });
    const unattributedPiConfigSub = makeSession("201:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace",
      subagentChild: true,
      subagentAgent: "worker",
      parentSessionId: "200:/home/dev/.pi/sandboxes/pi-peer-pi-config-worker-deadbeef/workspace",
    });

    const parts = partitionSidebarSessions([unrelatedPi, unattributedPiConfigSub], {
      pinnedIds: EMPTY_IDS,
      archivedIds: EMPTY_IDS,
    });

    assert.deepEqual(parts.groups[0].projectSubagents, []);
    assert.deepEqual(parts.orphanSubagents.map((s) => s.sessionId), [unattributedPiConfigSub.sessionId]);
  });

  it("renders nested subagents in SessionSidebar at depth 1 under Main LLM and depth 2 under Peer", async () => {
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

  it("renders live subagents nested beneath an archived parent session when Archived is expanded", async () => {
    const { container } = installReactDomShim();
    const archivedParent = makeSession("100:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      name: "Archived Main",
    });
    const liveSub = makeSession("101:/home/dev/git/pi-config", {
      cwd: "/home/dev/git/pi-config",
      subagentChild: true,
      subagentAgent: "worker",
      subagentName: "Still Running",
      parentSessionId: archivedParent.sessionId,
      activity: "working",
      streaming: true,
    });

    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SessionSidebar, {
          sessions: [archivedParent, liveSub],
          activeSessionId: liveSub.sessionId,
          connected: true,
          onSelect: () => {},
          collapsed: false,
          onToggle: () => {},
          archivedSessionIds: new Set([archivedParent.sessionId]),
        }),
      );
    });

    const archivedSection = elements(container, "div").find((el) => el.getAttribute("data-section") === "archived");
    assert.ok(archivedSection);
    const subRow = elements(archivedSection, "div").find((el) => el.getAttribute("data-session-id") === liveSub.sessionId);
    assert.ok(subRow);
    assert.equal(subRow.getAttribute("data-nested-under"), archivedParent.sessionId);
  });

  it("renders literal Subagent session (read-only) banner in InputBar without textarea", async () => {
    const { container } = installReactDomShim();
    let jumped = false;

    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(InputBar, {
          disabled: false,
          streaming: true,
          readOnly: true,
          readOnlyLabel: "Subagent session (read-only) · Sidebar Fix",
          onJumpToParent: () => { jumped = true; },
          onSend: () => { throw new Error("must not send"); },
        }),
      );
    });

    const banner = elements(container, "div").find((el) => el.getAttribute("data-testid") === "subagent-readonly-banner");
    assert.ok(banner);
    assert.ok(banner.textContent?.includes("Subagent session (read-only)"));
    assert.equal(elements(container, "textarea").length, 0);

    const backBtn = elements(banner, "button")[0];
    assert.ok(backBtn);
    await act(async () => { backBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(jumped, true);
  });

  it("renders read-only subagent badge in InfoBar for subagentChild sessions", async () => {
    const { container } = installReactDomShim();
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
      );
    });

    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-subagent-badge");
    assert.ok(badge);
    assert.ok(badge.textContent?.includes("Sidebar Fix (read-only)"));
  });

  it("preserves final transcript as inactive when session_removed arrives for watched subagent", async () => {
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
