/**
 * Pluggable domain handler registry, RPC router, and event broadcaster for `pi-ws-server`.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import { createLogger } from "../../extensions/shared/logger.ts";
import {
  WS_HUB_PROTOCOL_VERSION,
  parseWsHubMessage,
  redactSessionForRemote,
  type WsHubDomain,
  type WsHubEventMessage,
  type WsHubHelloMessage,
  type WsHubMessage,
  type WsHubRole,
  type WsHubRpcRequestMessage,
  type WsHubRpcResponseMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type { WsHubTokenMetadata } from "./auth.ts";

const log = createLogger("pi-ws-hub");

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_RPC_TIMEOUT_MS = 60_000;
const WS_OPEN = 1;

export interface WsHubSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

export interface WsHubConnectionMeta {
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
  remoteAddress?: string;
}

export interface WsHubEventInput {
  domain: WsHubDomain;
  event: string;
  sessionId?: string;
  payload?: unknown;
  ts?: string;
  /**
   * Optional per-client delivery/redaction hook for non-loopback subscribers.
   * When omitted, remote callers receive `redactPayloadForRemote(payload)`.
   */
  filterForClient?: (meta: WsHubConnectionMeta) => "full" | "drop" | { payload: unknown };
}

export interface WsHubForwardRpcOptions {
  domain: WsHubDomain;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface WsHubRpcContext {
  callerRole: WsHubRole;
  callerSessionId?: string;
  callerConnId?: string;
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
  broadcastEvent: (ev: WsHubEventInput) => void;
  forwardToPeer: (targetSessionId: string, req: WsHubForwardRpcOptions) => Promise<unknown>;
}

export interface WsHubEventContext {
  callerRole: WsHubRole;
  callerSessionId?: string;
  callerConnId?: string;
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
}

export interface WsHubHttpContext {
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
}

export interface WsHubDomainHandler {
  readonly domain: WsHubDomain;
  onRpc?(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> | unknown;
  /** Return `true` to indicate the handler handled broadcasting and suppress raw hub echo. */
  onEvent?(ctx: WsHubEventContext, ev: WsHubEventMessage): boolean | void;
  onPeerHello?(session: WsHubSessionRecord, meta?: WsHubConnectionMeta): void;
  onSessionUpdate?(sessionId: string, patch: WsHubSessionPatch): void;
  onPeerDisconnect?(sessionId: string): void;
  onClientDisconnect?(connId: string): void;
  close?(): void;
  onHttpRoute?(
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
    ctx: WsHubHttpContext,
  ): boolean | Promise<boolean>;
}

export interface WsHubOptions {
  serverId?: string;
  defaultRpcTimeoutMs?: number;
  maxRpcTimeoutMs?: number;
}

interface PeerConn {
  connId: string;
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
  sessionId: string | null;
}

interface ClientConn {
  connId: string;
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
}

interface ForwardedRpc {
  callerWs?: WsHubSocketLike;
  originalMsgId?: string;
  resolve?: (result: unknown) => void;
  reject?: (err: Error & { code?: string }) => void;
  targetSessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface WsHub {
  readonly serverId: string;
  registerHandler(handler: WsHubDomainHandler): void;
  getDomains(): WsHubDomain[];
  attachPeerSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  attachClientSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  broadcastEvent(ev: WsHubEventInput): void;
  forwardToPeer(targetSessionId: string, req: WsHubForwardRpcOptions): Promise<unknown>;
  handleHttpRoute(url: URL, req: IncomingMessage, res: ServerResponse, ctx: WsHubHttpContext): Promise<boolean>;
  getPeerCount(): number;
  getClientCount(): number;
  close(): void;
}

function safeSend(ws: WsHubSocketLike, msg: WsHubMessage): boolean {
  if (ws.readyState !== WS_OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (err: any) {
    log.debug("ws_hub_socket_send_failed", { type: msg.type, error: err?.message ?? String(err) });
    return false;
  }
}

function isSessionRecordLike(v: unknown): v is WsHubSessionRecord {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.sessionId === "string" &&
    typeof r.project === "string" &&
    typeof r.cwd === "string" &&
    typeof r.machine === "string"
  );
}

function redactPayloadForRemote(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  if (isSessionRecordLike(payload)) {
    return redactSessionForRemote(payload);
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => (isSessionRecordLike(item) ? redactSessionForRemote(item) : item));
  }
  const obj = payload as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...obj };
  if (isSessionRecordLike(obj.session)) {
    next.session = redactSessionForRemote(obj.session);
    changed = true;
  }
  if (Array.isArray(obj.sessions)) {
    next.sessions = obj.sessions.map((item) => (isSessionRecordLike(item) ? redactSessionForRemote(item) : item));
    changed = true;
  }
  if (Array.isArray(obj.peers)) {
    next.peers = obj.peers.map((item) => (isSessionRecordLike(item) ? redactSessionForRemote(item) : item));
    changed = true;
  }
  return changed ? next : payload;
}

function buildSessionRecord(msg: WsHubHelloMessage, meta: WsHubConnectionMeta): WsHubSessionRecord {
  const nowIso = new Date().toISOString();
  return {
    sessionId: msg.sessionId,
    project: msg.project,
    cwd: msg.cwd,
    ...(msg.cname !== undefined ? { cname: msg.cname } : {}),
    ...(msg.purpose !== undefined ? { purpose: msg.purpose } : {}),
    machine: msg.machine || meta.token?.machine || os.hostname(),
    backend: msg.backend ?? "native",
    supervised: Boolean(msg.supervised),
    ...(msg.pid !== undefined ? { pid: msg.pid } : {}),
    ...(msg.branch !== undefined ? { branch: msg.branch } : {}),
    ...(msg.model !== undefined ? { model: msg.model } : {}),
    status: "idle",
    capabilities: msg.capabilities && msg.capabilities.length > 0 ? [...msg.capabilities] : ["session"],
    connectedAt: nowIso,
    lastSeenAt: nowIso,
  };
}

export function createWsHub(opts: WsHubOptions = {}): WsHub {
  const serverId = opts.serverId ?? `pi-ws-${crypto.randomBytes(4).toString("hex")}`;
  const defaultRpcTimeoutMs = opts.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const maxRpcTimeoutMs = opts.maxRpcTimeoutMs ?? MAX_RPC_TIMEOUT_MS;

  const handlers = new Map<WsHubDomain, WsHubDomainHandler>();
  const peers = new Map<string, PeerConn>();
  const allPeerSockets = new Set<PeerConn>();
  const clients = new Set<ClientConn>();
  const forwardedRpcs = new Map<string, ForwardedRpc>();

  function getDomains(): WsHubDomain[] {
    return Array.from(handlers.keys());
  }

  function broadcastEvent(ev: WsHubEventInput): void {
    const baseMsg: WsHubEventMessage = {
      type: "event",
      domain: ev.domain,
      event: ev.event,
      ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
      ts: ev.ts ?? new Date().toISOString(),
    };

    let redactedMsg: WsHubEventMessage | null = null;
    for (const client of clients) {
      if (ev.filterForClient) {
        const decision = ev.filterForClient(client.meta);
        if (decision === "drop") continue;
        if (decision === "full") {
          safeSend(client.ws, baseMsg);
        } else {
          safeSend(client.ws, {
            ...baseMsg,
            ...(decision.payload !== undefined ? { payload: decision.payload } : {}),
          });
        }
        continue;
      }
      if (client.meta.remoteCaller) {
        if (!redactedMsg) {
          redactedMsg = {
            ...baseMsg,
            ...(baseMsg.payload !== undefined ? { payload: redactPayloadForRemote(baseMsg.payload) } : {}),
          };
        }
        safeSend(client.ws, redactedMsg);
      } else {
        safeSend(client.ws, baseMsg);
      }
    }
  }

  function makeCodedError(code: string, message: string): Error & { code: string } {
    const err = new Error(message) as Error & { code: string };
    err.code = code;
    return err;
  }

  function forwardToPeer(targetSessionId: string, req: WsHubForwardRpcOptions): Promise<unknown> {
    const target = peers.get(targetSessionId);
    if (!target || target.ws.readyState !== WS_OPEN) {
      return Promise.reject(makeCodedError("peer_offline", `Peer session "${targetSessionId}" is offline`));
    }
    const timeoutMs = Math.min(
      Math.max(100, req.timeoutMs ?? defaultRpcTimeoutMs),
      maxRpcTimeoutMs,
    );
    const forwardId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = forwardedRpcs.get(forwardId);
        if (!entry) return;
        forwardedRpcs.delete(forwardId);
        reject(
          makeCodedError(
            "timeout",
            `Forwarded RPC ${req.domain}.${req.method} to "${targetSessionId}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      forwardedRpcs.set(forwardId, {
        resolve,
        reject,
        targetSessionId,
        timer,
      });

      const forwardedMsg: WsHubRpcRequestMessage = {
        type: "rpc.request",
        msgId: forwardId,
        domain: req.domain,
        method: req.method,
        targetSessionId,
        ...(req.params !== undefined ? { params: req.params } : {}),
        timeoutMs,
      };
      if (!safeSend(target.ws, forwardedMsg)) {
        clearTimeout(timer);
        forwardedRpcs.delete(forwardId);
        reject(makeCodedError("peer_offline", `Failed to forward RPC to peer "${targetSessionId}"`));
      }
    });
  }

  function failForwardedForTarget(targetSessionId: string, code: string, message: string): void {
    for (const [forwardId, pending] of forwardedRpcs) {
      if (pending.targetSessionId !== targetSessionId) continue;
      clearTimeout(pending.timer);
      forwardedRpcs.delete(forwardId);
      if (pending.reject) {
        pending.reject(makeCodedError(code, message));
      } else if (pending.callerWs && pending.originalMsgId) {
        safeSend(pending.callerWs, {
          type: "rpc.response",
          msgId: pending.originalMsgId,
          ok: false,
          error: { code, message },
        });
      }
    }
  }

  function clearForwardedForCaller(callerWs: WsHubSocketLike): void {
    for (const [forwardId, pending] of forwardedRpcs) {
      if (pending.callerWs !== callerWs) continue;
      clearTimeout(pending.timer);
      forwardedRpcs.delete(forwardId);
    }
  }

  async function handleRpcRequest(
    callerWs: WsHubSocketLike,
    callerRole: WsHubRole,
    callerSessionId: string | undefined,
    callerConnId: string,
    meta: WsHubConnectionMeta,
    req: WsHubRpcRequestMessage,
  ): Promise<void> {
    const handler = handlers.get(req.domain);
    if (handler?.onRpc) {
      const ctx: WsHubRpcContext = {
        callerRole,
        callerSessionId,
        callerConnId,
        remoteCaller: meta.remoteCaller,
        token: meta.token,
        broadcastEvent,
        forwardToPeer,
      };
      try {
        const result = await handler.onRpc(ctx, req);
        safeSend(callerWs, {
          type: "rpc.response",
          msgId: req.msgId,
          ok: true,
          result,
        });
      } catch (err: any) {
        const code = typeof err?.code === "string" && err.code ? err.code : "rpc_error";
        const message = err instanceof Error ? err.message : String(err);
        safeSend(callerWs, {
          type: "rpc.response",
          msgId: req.msgId,
          ok: false,
          error: { code, message },
        });
      }
      return;
    }

    if (req.targetSessionId) {
      const target = peers.get(req.targetSessionId);
      if (!target || target.ws.readyState !== WS_OPEN) {
        safeSend(callerWs, {
          type: "rpc.response",
          msgId: req.msgId,
          ok: false,
          error: { code: "peer_offline", message: `Peer session "${req.targetSessionId}" is offline` },
        });
        return;
      }

      const timeoutMs = Math.min(
        Math.max(100, req.timeoutMs ?? defaultRpcTimeoutMs),
        maxRpcTimeoutMs,
      );
      const forwardId = crypto.randomUUID();
      const timer = setTimeout(() => {
        const entry = forwardedRpcs.get(forwardId);
        if (!entry) return;
        forwardedRpcs.delete(forwardId);
        if (entry.callerWs && entry.originalMsgId) {
          safeSend(entry.callerWs, {
            type: "rpc.response",
            msgId: entry.originalMsgId,
            ok: false,
            error: {
              code: "timeout",
              message: `Forwarded RPC ${req.domain}.${req.method} to "${req.targetSessionId}" timed out after ${timeoutMs}ms`,
            },
          });
        }
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      forwardedRpcs.set(forwardId, {
        callerWs,
        originalMsgId: req.msgId,
        targetSessionId: req.targetSessionId,
        timer,
      });

      const forwardedMsg: WsHubRpcRequestMessage = {
        ...req,
        msgId: forwardId,
      };
      if (!safeSend(target.ws, forwardedMsg)) {
        clearTimeout(timer);
        forwardedRpcs.delete(forwardId);
        safeSend(callerWs, {
          type: "rpc.response",
          msgId: req.msgId,
          ok: false,
          error: { code: "peer_offline", message: `Failed to forward RPC to peer "${req.targetSessionId}"` },
        });
      }
      return;
    }

    safeSend(callerWs, {
      type: "rpc.response",
      msgId: req.msgId,
      ok: false,
      error: {
        code: "unhandled_domain",
        message: `No handler registered for domain "${req.domain}" and no targetSessionId specified`,
      },
    });
  }

  function handleForwardedResponse(resp: WsHubRpcResponseMessage): void {
    const entry = forwardedRpcs.get(resp.msgId);
    if (!entry) return;
    forwardedRpcs.delete(resp.msgId);
    clearTimeout(entry.timer);
    if (entry.resolve && entry.reject) {
      if (resp.ok) {
        entry.resolve(resp.result);
      } else {
        entry.reject(
          makeCodedError(resp.error?.code ?? "rpc_error", resp.error?.message ?? "Forwarded RPC failed"),
        );
      }
      return;
    }
    if (entry.callerWs && entry.originalMsgId) {
      safeSend(entry.callerWs, {
        ...resp,
        msgId: entry.originalMsgId,
      });
    }
  }

  function decodeRaw(rawData: unknown): WsHubMessage | null {
    const raw =
      typeof rawData === "string"
        ? rawData
        : Buffer.isBuffer(rawData)
          ? rawData.toString("utf8")
          : String(rawData);
    return parseWsHubMessage(raw);
  }

  function attachPeerSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void {
    const conn: PeerConn = { connId: crypto.randomUUID(), ws, meta, sessionId: null };
    allPeerSockets.add(conn);

    ws.on("message", (rawData: unknown) => {
      const msg = decodeRaw(rawData);
      if (!msg) {
        log.debug("ws_hub_peer_invalid_frame", { sessionId: conn.sessionId });
        return;
      }

      switch (msg.type) {
        case "ping":
          safeSend(ws, { type: "pong", ts: msg.ts });
          break;

        case "pong":
          break;

        case "hello": {
          if (msg.protocolVersion !== WS_HUB_PROTOCOL_VERSION) {
            log.warn("ws_hub_protocol_mismatch", {
              got: msg.protocolVersion,
              expected: WS_HUB_PROTOCOL_VERSION,
            });
            ws.close(1008, "Unsupported protocol version");
            return;
          }
          if (meta.token?.sessionId && meta.token.sessionId !== msg.sessionId) {
            log.warn("ws_hub_token_session_mismatch", {
              tokenSessionId: meta.token.sessionId,
              helloSessionId: msg.sessionId,
            });
            ws.close(1008, "Token session mismatch");
            return;
          }

          if (conn.sessionId && conn.sessionId !== msg.sessionId && peers.get(conn.sessionId) === conn) {
            const oldId = conn.sessionId;
            peers.delete(oldId);
            failForwardedForTarget(oldId, "peer_offline", `Peer session "${oldId}" disconnected`);
            for (const handler of handlers.values()) {
              handler.onPeerDisconnect?.(oldId);
            }
          }

          const existing = peers.get(msg.sessionId);
          if (existing && existing !== conn) {
            existing.sessionId = null;
            try { existing.ws.close(1000, "Replaced by newer connection"); } catch {}
          }

          conn.sessionId = msg.sessionId;
          peers.set(msg.sessionId, conn);

          const sessionRecord = buildSessionRecord(msg, meta);
          for (const handler of handlers.values()) {
            try {
              handler.onPeerHello?.(sessionRecord, meta);
            } catch (err: any) {
              log.warn("ws_hub_handler_hello_error", {
                domain: handler.domain,
                error: err?.message ?? String(err),
              });
            }
          }

          safeSend(ws, {
            type: "welcome",
            protocolVersion: WS_HUB_PROTOCOL_VERSION,
            serverId,
            role: "peer",
            sessionId: msg.sessionId,
            capabilities: getDomains(),
          });
          log.info("ws_hub_peer_registered", { sessionId: msg.sessionId, project: msg.project });
          break;
        }

        case "session.update": {
          if (!conn.sessionId || conn.sessionId !== msg.sessionId) {
            log.debug("ws_hub_session_update_ignored", {
              boundSessionId: conn.sessionId,
              msgSessionId: msg.sessionId,
            });
            break;
          }
          for (const handler of handlers.values()) {
            try {
              handler.onSessionUpdate?.(conn.sessionId, msg.patch);
            } catch (err: any) {
              log.warn("ws_hub_handler_update_error", {
                domain: handler.domain,
                error: err?.message ?? String(err),
              });
            }
          }
          break;
        }

        case "rpc.request":
          void handleRpcRequest(ws, "peer", conn.sessionId ?? undefined, conn.connId, meta, msg);
          break;

        case "rpc.response":
          handleForwardedResponse(msg);
          break;

        case "event": {
          const handler = handlers.get(msg.domain);
          let handled = false;
          try {
            handled =
              handler?.onEvent?.(
                {
                  callerRole: "peer",
                  callerSessionId: conn.sessionId ?? undefined,
                  callerConnId: conn.connId,
                  remoteCaller: meta.remoteCaller,
                  token: meta.token,
                },
                msg,
              ) === true;
          } catch (err: any) {
            log.warn("ws_hub_handler_event_error", {
              domain: msg.domain,
              event: msg.event,
              error: err?.message ?? String(err),
            });
          }
          if (!handled) {
            broadcastEvent({
              domain: msg.domain,
              event: msg.event,
              sessionId: conn.sessionId ?? msg.sessionId ?? undefined,
              payload: msg.payload,
              ts: msg.ts,
            });
          }
          break;
        }

        default:
          break;
      }
    });

    ws.on("close", () => {
      allPeerSockets.delete(conn);
      clearForwardedForCaller(ws);
      const sessionId = conn.sessionId;
      conn.sessionId = null;
      if (sessionId && peers.get(sessionId) === conn) {
        peers.delete(sessionId);
        failForwardedForTarget(sessionId, "peer_offline", `Peer session "${sessionId}" disconnected`);
        for (const handler of handlers.values()) {
          try {
            handler.onPeerDisconnect?.(sessionId);
          } catch (err: any) {
            log.warn("ws_hub_handler_disconnect_error", {
              domain: handler.domain,
              error: err?.message ?? String(err),
            });
          }
        }
        log.info("ws_hub_peer_disconnected", { sessionId });
      }
    });

    ws.on("error", (err: any) => {
      log.debug("ws_hub_peer_socket_error", {
        sessionId: conn.sessionId,
        error: err?.message ?? String(err),
      });
    });
  }

  function attachClientSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void {
    const conn: ClientConn = { connId: crypto.randomUUID(), ws, meta };
    clients.add(conn);

    safeSend(ws, {
      type: "welcome",
      protocolVersion: WS_HUB_PROTOCOL_VERSION,
      serverId,
      role: "client",
      capabilities: getDomains(),
    });

    ws.on("message", (rawData: unknown) => {
      const msg = decodeRaw(rawData);
      if (!msg) {
        log.debug("ws_hub_client_invalid_frame");
        return;
      }

      switch (msg.type) {
        case "ping":
          safeSend(ws, { type: "pong", ts: msg.ts });
          break;

        case "pong":
          break;

        case "rpc.request":
          void handleRpcRequest(ws, "client", undefined, conn.connId, meta, msg);
          break;

        case "event": {
          const handler = handlers.get(msg.domain);
          try {
            handler?.onEvent?.(
              {
                callerRole: "client",
                callerConnId: conn.connId,
                remoteCaller: meta.remoteCaller,
                token: meta.token,
              },
              msg,
            );
          } catch (err: any) {
            log.warn("ws_hub_client_event_error", {
              domain: msg.domain,
              event: msg.event,
              error: err?.message ?? String(err),
            });
          }
          break;
        }

        default:
          break;
      }
    });

    ws.on("close", () => {
      clients.delete(conn);
      clearForwardedForCaller(ws);
      for (const handler of handlers.values()) {
        try {
          handler.onClientDisconnect?.(conn.connId);
        } catch (err: any) {
          log.warn("ws_hub_handler_client_disconnect_error", {
            domain: handler.domain,
            error: err?.message ?? String(err),
          });
        }
      }
    });

    ws.on("error", (err: any) => {
      log.debug("ws_hub_client_socket_error", { error: err?.message ?? String(err) });
    });
  }

  return {
    serverId,

    registerHandler(handler: WsHubDomainHandler) {
      handlers.set(handler.domain, handler);
      log.debug("ws_hub_handler_registered", { domain: handler.domain });
    },

    getDomains,
    attachPeerSocket,
    attachClientSocket,
    broadcastEvent,
    forwardToPeer,

    async handleHttpRoute(
      url: URL,
      req: IncomingMessage,
      res: ServerResponse,
      ctx: WsHubHttpContext,
    ): Promise<boolean> {
      for (const handler of handlers.values()) {
        if (!handler.onHttpRoute) continue;
        const handled = await handler.onHttpRoute(url, req, res, ctx);
        if (handled) return true;
      }
      return false;
    },

    getPeerCount: () => peers.size,
    getClientCount: () => clients.size,

    close() {
      for (const handler of handlers.values()) {
        try {
          handler.close?.();
        } catch (err: any) {
          log.warn("ws_hub_handler_close_error", {
            domain: handler.domain,
            error: err?.message ?? String(err),
          });
        }
      }
      for (const [forwardId, pending] of forwardedRpcs) {
        clearTimeout(pending.timer);
        if (pending.reject) {
          pending.reject(makeCodedError("server_closing", "WebSocket hub is shutting down"));
        }
        forwardedRpcs.delete(forwardId);
      }
      for (const conn of allPeerSockets) {
        try { conn.ws.close(1001, "Server shutting down"); } catch {}
      }
      allPeerSockets.clear();
      peers.clear();
      for (const conn of clients) {
        try { conn.ws.close(1001, "Server shutting down"); } catch {}
      }
      clients.clear();
    },
  };
}
