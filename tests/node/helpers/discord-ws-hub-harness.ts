import {
  createWsHubDiscordBridge,
  type WsHubDiscordBridge,
} from "../../../extensions/pidash/discord-ws-hub.ts";
import type { WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import {
  type WsHubDomain,
  type WsHubEventMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../../extensions/shared/ws-hub-protocol.ts";

export interface RecordedDiscordWsRpc {
  domain: WsHubDomain;
  method: string;
  params: Record<string, unknown>;
  targetSessionId?: string;
}

export type DiscordWsRpcHandler = (
  rpc: RecordedDiscordWsRpc,
) => Promise<unknown> | unknown;

export interface TestDiscordWsHubSessionInput {
  sessionId: string;
  cwd?: string;
  project?: string;
  projectRoot?: string;
  model?: string;
  working?: boolean;
  supportsImages?: boolean;
  lastActivity?: number;
  branch?: string;
  subagentChild?: boolean;
  parentSessionId?: string;
  subagentAgent?: string;
  subagentName?: string;
}

export interface TestDiscordWsHubBridge {
  /** Real `createWsHubDiscordBridge` instance wired to an in-memory `WsHubClient` transport. */
  bridge: WsHubDiscordBridge;
  /** Recorded `wsClient.rpc(...)` calls issued by `createWsHubDiscordBridge`. */
  rpcs: RecordedDiscordWsRpc[];
  /** Emit a real `session.joined` + `runtime.session_connected` event into `createWsHubDiscordBridge`. */
  joinSession(input: TestDiscordWsHubSessionInput): void;
  /** Emit a real `session.left` event into `createWsHubDiscordBridge`. */
  leaveSession(sessionId: string): void;
  /** Emit a real `session.updated` event into `createWsHubDiscordBridge`. */
  updateSession(sessionId: string, patch: WsHubSessionPatch): void;
  /** Emit a real `runtime.panel_event` frame into `createWsHubDiscordBridge`. */
  emitPanelEvent(sessionId: string, frame: Record<string, unknown>): void;
  /** Toggle the in-memory `WsHubClient` connection state. */
  setConnected(connected: boolean): void;
  /** Register an RPC responder for real `wsClient.rpc(...)` calls. */
  onRpc(fn: DiscordWsRpcHandler): () => void;
}

export interface CreateTestDiscordWsHubBridgeOptions {
  homeDir?: string;
  piEventHooks?: Array<(sessionId: string, event: any) => void>;
  sessions?: TestDiscordWsHubSessionInput[];
  onRpc?: DiscordWsRpcHandler;
}

/**
 * Real `createWsHubDiscordBridge` harness backed by an in-memory `WsHubClient`
 * transport (zero network sockets, zero legacy `piClients` bypass).
 */
export function createTestDiscordWsHubBridge(
  opts: CreateTestDiscordWsHubBridgeOptions = {},
): TestDiscordWsHubBridge {
  let connected = true;
  const eventListeners = new Set<(ev: WsHubEventMessage) => void>();
  const welcomeListeners = new Set<(welcome: any) => void>();
  const closeListeners = new Set<() => void>();
  const disconnectListeners = new Set<() => void>();
  const rpcListeners = new Set<DiscordWsRpcHandler>();
  if (opts.onRpc) rpcListeners.add(opts.onRpc);
  const rpcs: RecordedDiscordWsRpc[] = [];

  const wsClient: WsHubClient = {
    connect: () => {
      connected = true;
    },
    close: () => {
      connected = false;
      for (const fn of [...closeListeners]) fn();
    },
    isConnected: () => connected,
    getSessionId: () => "discord-test-client",
    getCapabilities: () => ["session", "runtime", "task"],
    addCapabilities: () => true,
    send: () => connected,
    emitEvent: () => connected,
    updateSession: () => connected,
    rpc: async <T = unknown>(
      domain: WsHubDomain,
      method: string,
      params?: Record<string, unknown>,
      rpcOpts?: { targetSessionId?: string },
    ): Promise<T> => {
      if (domain === "runtime" && method === "session.snapshot") {
        return { snapshot: { sessionId: params?.sessionId, messages: [] } } as T;
      }
      if (domain === "session" && method === "list") {
        return { sessions: [] } as T;
      }
      const record: RecordedDiscordWsRpc = {
        domain,
        method,
        params: { ...(params ?? {}) },
        ...(rpcOpts?.targetSessionId !== undefined ? { targetSessionId: rpcOpts.targetSessionId } : {}),
      };
      rpcs.push(record);
      let result: unknown = domain === "runtime" ? { ok: true } : undefined;
      for (const fn of [...rpcListeners]) {
        const out = await fn(record);
        if (out !== undefined) result = out;
      }
      return result as T;
    },
    handleRpc: () => () => {},
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onWelcome: (fn) => {
      welcomeListeners.add(fn);
      return () => welcomeListeners.delete(fn);
    },
    onClose: (fn) => {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    onDisconnect: (fn) => {
      disconnectListeners.add(fn);
      return () => disconnectListeners.delete(fn);
    },
  };

  const bridge = createWsHubDiscordBridge({
    wsClient,
    piEventHooks: opts.piEventHooks,
    homeDir: opts.homeDir,
    env: {},
    reconnect: false,
  });

  const dispatchEvent = (ev: WsHubEventMessage) => {
    for (const fn of [...eventListeners]) fn(ev);
  };

  const joinSession = (input: TestDiscordWsHubSessionInput) => {
    const nowIso = new Date(input.lastActivity ?? Date.now()).toISOString();
    const record: WsHubSessionRecord = {
      sessionId: input.sessionId,
      project: input.project ?? "test",
      cwd: input.cwd ?? "/work",
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.model ? { model: input.model } : {}),
      status: input.working ? "working" : "idle",
      backend: "native",
      supervised: false,
      machine: "local",
      capabilities: ["session", "runtime", "task"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
      ...(input.subagentChild ? { subagentChild: true } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.subagentAgent ? { subagentAgent: input.subagentAgent } : {}),
      ...(input.subagentName ? { subagentName: input.subagentName } : {}),
    };
    dispatchEvent({
      type: "event",
      domain: "session",
      event: "session.joined",
      sessionId: input.sessionId,
      payload: { session: record },
      ts: nowIso,
    });
    if (input.supportsImages !== undefined || input.projectRoot !== undefined) {
      dispatchEvent({
        type: "event",
        domain: "runtime",
        event: "runtime.session_connected",
        sessionId: input.sessionId,
        payload: {
          session: {
            sessionId: input.sessionId,
            active: true,
            ...(input.supportsImages !== undefined ? { supportsImages: input.supportsImages } : {}),
            ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}),
          },
        },
        ts: nowIso,
      });
    }
  };

  const leaveSession = (sessionId: string) => {
    dispatchEvent({
      type: "event",
      domain: "session",
      event: "session.left",
      sessionId,
      payload: { sessionId },
      ts: new Date().toISOString(),
    });
  };

  const updateSession = (sessionId: string, patch: WsHubSessionPatch) => {
    dispatchEvent({
      type: "event",
      domain: "session",
      event: "session.updated",
      sessionId,
      payload: { sessionId, patch },
      ts: new Date().toISOString(),
    });
  };

  const emitPanelEvent = (sessionId: string, frame: Record<string, unknown>) => {
    dispatchEvent({
      type: "event",
      domain: "runtime",
      event: "runtime.panel_event",
      sessionId,
      payload: { sessionId, frame },
      ts: new Date().toISOString(),
    });
  };

  for (const s of opts.sessions ?? []) {
    joinSession(s);
  }

  return {
    bridge,
    rpcs,
    joinSession,
    leaveSession,
    updateSession,
    emitPanelEvent,
    setConnected: (next: boolean) => {
      connected = next;
    },
    onRpc: (fn: DiscordWsRpcHandler) => {
      rpcListeners.add(fn);
      return () => rpcListeners.delete(fn);
    },
  };
}
