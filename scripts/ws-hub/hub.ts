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
const MAX_CONFIRM_RPC_TIMEOUT_MS = 360_000;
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
}

export interface WsHubRpcContext {
  callerRole: WsHubRole;
  callerSessionId?: string;
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
  broadcastEvent: (ev: WsHubEventInput) => void;
}

export interface WsHubEventContext {
  callerRole: WsHubRole;
  callerSessionId?: string;
  remoteCaller: boolean;
}

export interface WsHubHttpContext {
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
}

export interface WsHubDomainHandler {
  readonly domain: WsHubDomain;
  onRpc?(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> | unknown;
  onEvent?(ctx: WsHubEventContext, ev: WsHubEventMessage): void;
  onPeerHello?(session: WsHubSessionRecord): void;
  onSessionUpdate?(sessionId: string, patch: WsHubSessionPatch): void;
  onPeerDisconnect?(sessionId: string): void;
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
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
  sessionId: string | null;
}

interface ClientConn {
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
}

interface ForwardedRpc {
  callerWs: WsHubSocketLike;
  originalMsgId: string;
  targetSessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPeerRpc {
  targetSessionId: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WsHub {
  readonly serverId: string;
  registerHandler(handler: WsHubDomainHandler): void;
  getDomains(): WsHubDomain[];
  attachPeerSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  attachClientSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  broadcastEvent(ev: WsHubEventInput): void;
  sendEventToPeer(sessionId: string, ev: WsHubEventInput): boolean;
  broadcastEventToPeers(ev: WsHubEventInput, opts?: { excludeSessionId?: string }): void;
  isPeerConnected(sessionId: string): boolean;
  invokePeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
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
  const pendingPeerRpcs = new Map<string, PendingPeerRpc>();

  function getDomains(): WsHubDomain[] {
    return Array.from(handlers.keys());
  }

  function makeEventMessage(ev: WsHubEventInput): WsHubEventMessage {
    return {
      type: "event",
      domain: ev.domain,
      event: ev.event,
      ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
      ts: ev.ts ?? new Date().toISOString(),
    };
  }

  function broadcastEvent(ev: WsHubEventInput): void {
    const baseMsg = makeEventMessage(ev);

    let redactedMsg: WsHubEventMessage | null = null;
    for (const client of clients) {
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

  function isPeerConnected(sessionId: string): boolean {
    const peer = peers.get(sessionId);
    return Boolean(peer && peer.ws.readyState === WS_OPEN);
  }

  function sendEventToPeer(sessionId: string, ev: WsHubEventInput): boolean {
    const peer = peers.get(sessionId);
    if (!peer || peer.ws.readyState !== WS_OPEN) return false;
    const baseMsg = makeEventMessage(ev);
    if (peer.meta.remoteCaller && baseMsg.payload !== undefined) {
      return safeSend(peer.ws, {
        ...baseMsg,
        payload: redactPayloadForRemote(baseMsg.payload),
      });
    }
    return safeSend(peer.ws, baseMsg);
  }

  function broadcastEventToPeers(ev: WsHubEventInput, opts?: { excludeSessionId?: string }): void {
    const baseMsg = makeEventMessage(ev);
    let redactedMsg: WsHubEventMessage | null = null;
    for (const [sid, peer] of peers) {
      if (opts?.excludeSessionId && sid === opts.excludeSessionId) continue;
      if (peer.ws.readyState !== WS_OPEN) continue;
      if (peer.meta.remoteCaller) {
        if (!redactedMsg) {
          redactedMsg = {
            ...baseMsg,
            ...(baseMsg.payload !== undefined ? { payload: redactPayloadForRemote(baseMsg.payload) } : {}),
          };
        }
        safeSend(peer.ws, redactedMsg);
      } else {
        safeSend(peer.ws, baseMsg);
      }
    }
  }

  function invokePeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    requestedTimeoutMs?: number,
  ): Promise<T> {
    const target = peers.get(targetSessionId);
    if (!target || target.ws.readyState !== WS_OPEN) {
      const err = new Error(`Peer session "${targetSessionId}" is offline`) as Error & { code?: string };
      err.code = "peer_offline";
      return Promise.reject(err);
    }

    const cap = domain === "confirm" ? Math.max(maxRpcTimeoutMs, MAX_CONFIRM_RPC_TIMEOUT_MS) : maxRpcTimeoutMs;
    const timeoutMs = Math.min(Math.max(100, requestedTimeoutMs ?? defaultRpcTimeoutMs), cap);
    const forwardId = crypto.randomUUID();

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pendingPeerRpcs.get(forwardId);
        if (!entry) return;
        pendingPeerRpcs.delete(forwardId);
        const err = new Error(
          `Peer RPC ${domain}.${method} to "${targetSessionId}" timed out after ${timeoutMs}ms`,
        ) as Error & { code?: string };
        err.code = "timeout";
        entry.reject(err);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      pendingPeerRpcs.set(forwardId, {
        targetSessionId,
        resolve,
        reject,
        timer,
      });

      const rpcMsg: WsHubRpcRequestMessage = {
        type: "rpc.request",
        msgId: forwardId,
        domain,
        method,
        targetSessionId,
        ...(params !== undefined ? { params } : {}),
        timeoutMs,
      };
      if (!safeSend(target.ws, rpcMsg)) {
        clearTimeout(timer);
        pendingPeerRpcs.delete(forwardId);
        const err = new Error(`Failed to send RPC to peer "${targetSessionId}"`) as Error & { code?: string };
        err.code = "peer_offline";
        reject(err);
      }
    });
  }

  function failForwardedForTarget(targetSessionId: string, code: string, message: string): void {
    for (const [forwardId, pending] of forwardedRpcs) {
      if (pending.targetSessionId !== targetSessionId) continue;
      clearTimeout(pending.timer);
      forwardedRpcs.delete(forwardId);
      safeSend(pending.callerWs, {
        type: "rpc.response",
        msgId: pending.originalMsgId,
        ok: false,
        error: { code, message },
      });
    }
    for (const [forwardId, pending] of pendingPeerRpcs) {
      if (pending.targetSessionId !== targetSessionId) continue;
      clearTimeout(pending.timer);
      pendingPeerRpcs.delete(forwardId);
      const err = new Error(message) as Error & { code?: string };
      err.code = code;
      pending.reject(err);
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
    meta: WsHubConnectionMeta,
    req: WsHubRpcRequestMessage,
  ): Promise<void> {
    const handler = handlers.get(req.domain);
    if (handler?.onRpc) {
      const ctx: WsHubRpcContext = {
        callerRole,
        callerSessionId,
        remoteCaller: meta.remoteCaller,
        token: meta.token,
        broadcastEvent,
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
        safeSend(entry.callerWs, {
          type: "rpc.response",
          msgId: entry.originalMsgId,
          ok: false,
          error: {
            code: "timeout",
            message: `Forwarded RPC ${req.domain}.${req.method} to "${req.targetSessionId}" timed out after ${timeoutMs}ms`,
          },
        });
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
    if (entry) {
      forwardedRpcs.delete(resp.msgId);
      clearTimeout(entry.timer);
      safeSend(entry.callerWs, {
        ...resp,
        msgId: entry.originalMsgId,
      });
      return;
    }
    const peerRpc = pendingPeerRpcs.get(resp.msgId);
    if (!peerRpc) return;
    pendingPeerRpcs.delete(resp.msgId);
    clearTimeout(peerRpc.timer);
    if (resp.ok) {
      peerRpc.resolve(resp.result);
    } else {
      const err = new Error(resp.error?.message ?? "Peer RPC failed") as Error & { code?: string };
      err.code = resp.error?.code ?? "rpc_error";
      peerRpc.reject(err);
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
    const conn: PeerConn = { ws, meta, sessionId: null };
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
              handler.onPeerHello?.(sessionRecord);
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
          void handleRpcRequest(ws, "peer", conn.sessionId ?? undefined, meta, msg);
          break;

        case "rpc.response":
          handleForwardedResponse(msg);
          break;

        case "event": {
          const handler = handlers.get(msg.domain);
          handler?.onEvent?.(
            {
              callerRole: "peer",
              callerSessionId: conn.sessionId ?? undefined,
              remoteCaller: meta.remoteCaller,
            },
            msg,
          );
          broadcastEvent({
            domain: msg.domain,
            event: msg.event,
            sessionId: msg.sessionId ?? conn.sessionId ?? undefined,
            payload: msg.payload,
            ts: msg.ts,
          });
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
    const conn: ClientConn = { ws, meta };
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
          void handleRpcRequest(ws, "client", undefined, meta, msg);
          break;

        default:
          break;
      }
    });

    ws.on("close", () => {
      clients.delete(conn);
      clearForwardedForCaller(ws);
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
    sendEventToPeer,
    broadcastEventToPeers,
    isPeerConnected,
    invokePeerRpc,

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
      for (const [forwardId, pending] of forwardedRpcs) {
        clearTimeout(pending.timer);
        forwardedRpcs.delete(forwardId);
      }
      for (const [forwardId, pending] of pendingPeerRpcs) {
        clearTimeout(pending.timer);
        pendingPeerRpcs.delete(forwardId);
        const err = new Error("Server shutting down") as Error & { code?: string };
        err.code = "server_closed";
        pending.reject(err);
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
