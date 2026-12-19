/**
 * Reusable reconnecting WebSocket client for `pi-ws-server` (`/ws/peer` and `/ws/client`).
 *
 * Stays strictly within the `extensions/shared/` architecture boundary.
 */

import * as crypto from "node:crypto";
import { createRequire } from "node:module";
import { createLogger } from "./logger.js";
import {
  WS_HUB_PROTOCOL_VERSION,
  parseWsHubMessage,
  type WsHubDomain,
  type WsHubEventMessage,
  type WsHubHelloMessage,
  type WsHubMessage,
  type WsHubRpcRequestMessage,
  type WsHubSessionPatch,
  type WsHubWelcomeMessage,
} from "./ws-hub-protocol.js";

const log = createLogger("ws-hub-client");

const INITIAL_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 10_000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const WS_OPEN = 1;

let cachedWsCtor: any = null;
function getWsCtor(): any {
  if (!cachedWsCtor) {
    cachedWsCtor = createRequire(import.meta.url)("ws");
  }
  return cachedWsCtor;
}

export type WsHubClientHello = Omit<WsHubHelloMessage, "type" | "protocolVersion"> & {
  type?: "hello";
  protocolVersion?: number;
};

export interface WsHubClientOptions {
  url: string;
  token?: string;
  hello?: WsHubClientHello;
  reconnect?: boolean;
  heartbeatMs?: number;
  defaultRpcTimeoutMs?: number;
  /** Unref the underlying TCP socket so short-lived child processes can exit cleanly. */
  unrefSocket?: boolean;
  /** Injectable WebSocket constructor for tests. */
  createWebSocket?: (url: string, wsOpts?: Record<string, unknown>) => any;
}

export type WsHubRpcHandler = (
  params: Record<string, unknown> | undefined,
  req: WsHubRpcRequestMessage,
) => Promise<unknown> | unknown;

export interface WsHubClient {
  connect(): void;
  close(): void;
  isConnected(): boolean;
  send(msg: WsHubMessage): boolean;
  emitEvent(domain: WsHubDomain, event: string, payload?: unknown, sessionId?: string): boolean;
  updateSession(patch: WsHubSessionPatch): boolean;
  rpc<T = unknown>(
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    opts?: { targetSessionId?: string; timeoutMs?: number },
  ): Promise<T>;
  handleRpc(domain: WsHubDomain, method: string, fn: WsHubRpcHandler): () => void;
  onEvent(fn: (ev: WsHubEventMessage) => void): () => void;
  onWelcome(fn: (welcome: WsHubWelcomeMessage) => void): () => void;
  onDisconnect(fn: () => void): () => void;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class WsHubRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WsHubRpcError";
    this.code = code;
  }
}

export function createWsHubClient(opts: WsHubClientOptions): WsHubClient {
  const shouldReconnect = opts.reconnect ?? true;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const defaultRpcTimeoutMs = opts.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const unrefSocket = opts.unrefSocket === true;

  let ws: any = null;
  let closed = false;
  let reconnectDelayMs = INITIAL_RECONNECT_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let alive = false;

  let helloState: WsHubHelloMessage | null = opts.hello
    ? {
        ...opts.hello,
        type: "hello",
        protocolVersion: opts.hello.protocolVersion ?? WS_HUB_PROTOCOL_VERSION,
      }
    : null;

  const pendingRpcs = new Map<string, PendingRpc>();
  const rpcHandlers = new Map<string, WsHubRpcHandler>();
  const eventListeners = new Set<(ev: WsHubEventMessage) => void>();
  const welcomeListeners = new Set<(welcome: WsHubWelcomeMessage) => void>();
  const disconnectListeners = new Set<() => void>();

  function clearHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function rejectAllPending(reason: string): void {
    for (const [msgId, entry] of pendingRpcs) {
      clearTimeout(entry.timer);
      entry.reject(new WsHubRpcError("connection_closed", reason));
      pendingRpcs.delete(msgId);
    }
  }

  function isConnected(): boolean {
    return Boolean(ws && ws.readyState === WS_OPEN);
  }

  function send(msg: WsHubMessage): boolean {
    if (!isConnected()) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (err: any) {
      log.warn("ws_hub_send_failed", { type: msg.type, error: err?.message ?? String(err) });
      return false;
    }
  }

  function startHeartbeat(): void {
    clearHeartbeat();
    if (heartbeatMs <= 0) return;
    alive = true;
    heartbeatTimer = setInterval(() => {
      if (!ws || ws.readyState !== WS_OPEN) return;
      if (!alive) {
        log.warn("ws_hub_heartbeat_timeout", { url: opts.url });
        try {
          ws.terminate();
        } catch {
          try { ws.close(); } catch {}
        }
        return;
      }
      alive = false;
      send({ type: "ping", ts: Date.now() });
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
  }

  function scheduleReconnect(): void {
    if (closed || !shouldReconnect || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_MS);
    log.debug("ws_hub_schedule_reconnect", { url: opts.url, delayMs: delay });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) openSocket();
    }, delay);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  async function dispatchIncomingRpc(req: WsHubRpcRequestMessage): Promise<void> {
    const key = `${req.domain}:${req.method}`;
    const handler = rpcHandlers.get(key);
    if (!handler) {
      send({
        type: "rpc.response",
        msgId: req.msgId,
        ok: false,
        error: { code: "method_not_found", message: `No handler registered for ${key}` },
      });
      return;
    }
    try {
      const result = await handler(req.params, req);
      send({ type: "rpc.response", msgId: req.msgId, ok: true, result });
    } catch (err: any) {
      const code = typeof err?.code === "string" && err.code ? err.code : "rpc_error";
      const message = err instanceof Error ? err.message : String(err);
      send({
        type: "rpc.response",
        msgId: req.msgId,
        ok: false,
        error: { code, message },
      });
    }
  }

  function handleMessage(rawData: unknown): void {
    alive = true;
    const raw = typeof rawData === "string" ? rawData : Buffer.isBuffer(rawData) ? rawData.toString("utf8") : String(rawData);
    const msg = parseWsHubMessage(raw);
    if (!msg) {
      log.debug("ws_hub_ignored_invalid_frame");
      return;
    }

    switch (msg.type) {
      case "ping":
        send({ type: "pong", ts: msg.ts });
        break;

      case "pong":
        break;

      case "welcome":
        for (const fn of welcomeListeners) {
          try { fn(msg); } catch (err: any) {
            log.warn("ws_hub_welcome_listener_error", { error: err?.message ?? String(err) });
          }
        }
        break;

      case "event":
        for (const fn of eventListeners) {
          try { fn(msg); } catch (err: any) {
            log.warn("ws_hub_event_listener_error", { error: err?.message ?? String(err) });
          }
        }
        break;

      case "rpc.response": {
        const pending = pendingRpcs.get(msg.msgId);
        if (!pending) break;
        pendingRpcs.delete(msg.msgId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          const code = msg.error?.code ?? "rpc_error";
          const message = msg.error?.message ?? "RPC request failed";
          pending.reject(new WsHubRpcError(code, message));
        }
        break;
      }

      case "rpc.request":
        void dispatchIncomingRpc(msg);
        break;

      default:
        break;
    }
  }

  function openSocket(): void {
    if (closed) return;
    if (ws && (ws.readyState === WS_OPEN || ws.readyState === 0)) return;

    const wsOpts: Record<string, unknown> = {};
    if (opts.token) {
      wsOpts.headers = { Authorization: `Bearer ${opts.token}` };
    }

    let socket: any;
    try {
      if (opts.createWebSocket) {
        socket = opts.createWebSocket(opts.url, wsOpts);
      } else {
        const WsCtor = getWsCtor();
        socket = new WsCtor(opts.url, wsOpts);
      }
    } catch (err: any) {
      log.warn("ws_hub_connect_error", { url: opts.url, error: err?.message ?? String(err) });
      scheduleReconnect();
      return;
    }
    if (unrefSocket) {
      try { socket?._socket?.unref?.(); } catch {}
      try { socket?._req?.socket?.unref?.(); } catch {}
      try { socket?._req?.on?.("socket", (s: any) => s?.unref?.()); } catch {}
    }
    ws = socket;

    socket.on("open", () => {
      if (ws !== socket) return;
      if (unrefSocket) {
        try { socket?._socket?.unref?.(); } catch {}
      }
      reconnectDelayMs = INITIAL_RECONNECT_MS;
      log.debug("ws_hub_connected", { url: opts.url });
      startHeartbeat();
      if (helloState) {
        send(helloState);
      }
    });

    socket.on("message", (data: unknown) => {
      if (ws !== socket) return;
      handleMessage(data);
    });

    socket.on("pong", () => {
      if (ws !== socket) return;
      alive = true;
    });

    socket.on("error", (err: any) => {
      if (ws !== socket) return;
      log.debug("ws_hub_socket_error", { url: opts.url, error: err?.message ?? String(err) });
    });

    socket.on("close", () => {
      if (ws !== socket) return;
      ws = null;
      clearHeartbeat();
      rejectAllPending("WebSocket disconnected");
      for (const fn of disconnectListeners) {
        try { fn(); } catch (err: any) {
          log.warn("ws_hub_disconnect_listener_error", { error: err?.message ?? String(err) });
        }
      }
      scheduleReconnect();
    });
  }

  return {
    connect() {
      closed = false;
      clearReconnectTimer();
      openSocket();
    },

    close() {
      closed = true;
      clearReconnectTimer();
      clearHeartbeat();
      const socket = ws;
      ws = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          try { socket.terminate(); } catch {}
        }
      }
      rejectAllPending("Client closed");
    },

    isConnected,
    send,

    emitEvent(domain: WsHubDomain, event: string, payload?: unknown, sessionId?: string): boolean {
      const effectiveSessionId = sessionId ?? helloState?.sessionId;
      return send({
        type: "event",
        domain,
        event,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ts: new Date().toISOString(),
      });
    },

    updateSession(patch: WsHubSessionPatch): boolean {
      if (!helloState) return false;
      if (patch.cwd !== undefined) helloState.cwd = patch.cwd;
      if (patch.cname !== undefined) helloState.cname = patch.cname;
      if (patch.purpose !== undefined) helloState.purpose = patch.purpose;
      if (patch.branch !== undefined) helloState.branch = patch.branch;
      if (patch.model !== undefined) helloState.model = patch.model;
      if (patch.capabilities !== undefined) helloState.capabilities = patch.capabilities;
      return send({
        type: "session.update",
        sessionId: helloState.sessionId,
        patch,
      });
    },

    rpc<T = unknown>(
      domain: WsHubDomain,
      method: string,
      params?: Record<string, unknown>,
      rpcOpts?: { targetSessionId?: string; timeoutMs?: number },
    ): Promise<T> {
      if (!isConnected()) {
        return Promise.reject(new WsHubRpcError("not_connected", "WebSocket hub client is not connected"));
      }
      const msgId = crypto.randomUUID();
      const timeoutMs = Math.max(100, rpcOpts?.timeoutMs ?? defaultRpcTimeoutMs);
      const reqMsg: WsHubRpcRequestMessage = {
        type: "rpc.request",
        msgId,
        domain,
        method,
        ...(rpcOpts?.targetSessionId ? { targetSessionId: rpcOpts.targetSessionId } : {}),
        ...(params !== undefined ? { params } : {}),
        timeoutMs,
      };

      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(msgId);
          reject(new WsHubRpcError("timeout", `RPC ${domain}.${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        pendingRpcs.set(msgId, { resolve, reject, timer });
        if (!send(reqMsg)) {
          clearTimeout(timer);
          pendingRpcs.delete(msgId);
          reject(new WsHubRpcError("send_failed", `Failed to send RPC ${domain}.${method}`));
        }
      });
    },

    handleRpc(domain: WsHubDomain, method: string, fn: WsHubRpcHandler): () => void {
      const key = `${domain}:${method}`;
      rpcHandlers.set(key, fn);
      return () => {
        if (rpcHandlers.get(key) === fn) rpcHandlers.delete(key);
      };
    },

    onEvent(fn: (ev: WsHubEventMessage) => void): () => void {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },

    onWelcome(fn: (welcome: WsHubWelcomeMessage) => void): () => void {
      welcomeListeners.add(fn);
      return () => { welcomeListeners.delete(fn); };
    },

    onDisconnect(fn: () => void): () => void {
      disconnectListeners.add(fn);
      return () => { disconnectListeners.delete(fn); };
    },
  };
}
