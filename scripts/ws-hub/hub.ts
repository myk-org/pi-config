/**
 * Pluggable domain handler registry, RPC router, and event broadcaster for `pi-ws-server`.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "../../extensions/shared/logger.ts";
import { sanitizeRemoteHostnameToAlias } from "../../extensions/shared/remote-machines.ts";
import {
  MAX_WS_HUB_FRAME_BYTES,
  WS_HUB_PROTOCOL_VERSION,
  parseWsHubMessage,
  redactRepoStateForRemote,
  redactSessionForRemote,
  type WsHubDomain,
  type WsHubEventMessage,
  type WsHubHelloMessage,
  type WsHubMessage,
  type WsHubRepoState,
  type WsHubRole,
  type WsHubRpcRequestMessage,
  type WsHubRpcResponseMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import { isConnectedMachineToken, isPeerOfOtherMachine, type WsHubTokenMetadata } from "./auth.ts";

const log = createLogger("pi-ws-hub");

/** Not possible in a configured alias, so the label never matches a machine. */
const UNVERIFIED_SUFFIX = " (unverified)";
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_RPC_TIMEOUT_MS = 60_000;
const MAX_CONFIRM_RPC_TIMEOUT_MS = 360_000;
const WS_OPEN = 1;
const SESSION_RELOAD = /^(?:session\.)?reload$/;
/** Peer coordination that is open to sessions on the machine of the hub only. Autostart has its own rule. */
const COMS_COORDINATION = /^(?:coms\.)?(?:peers|list|list_peers|(?:slot|waiter|supervision)\.\w+)$/;

export interface WsHubSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

export interface WsHubAuthenticatedRemoteMachine {
  alias: string;
  host: string;
  backend: "podman" | "native";
}

export interface WsHubConnectionMeta {
  remoteCaller: boolean;
  isLoopback?: boolean;
  token?: WsHubTokenMetadata | null;
  remoteMachine?: WsHubAuthenticatedRemoteMachine | null;
  remoteAddress?: string;
  /** True when `/ws/peer` authenticated via the reusable static `pi_ws_hub_token`. */
  staticHubAuth?: boolean;
  /** The client authenticated with the token of a subagent: it may only ask its parent, and hears nothing else. */
  confirmOnly?: boolean;
}

function isConfirmOnlyFrame(msg: WsHubMessage): boolean {
  if (msg.type === "ping" || msg.type === "pong") return true;
  return msg.type === "rpc.request" && msg.domain === "confirm" && !msg.targetSessionId &&
    (msg.method === "request" || msg.method === "confirm.request");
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

export interface WsHubForwardRpcInput {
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
  isLoopback?: boolean;
  token?: WsHubTokenMetadata | null;
  remoteMachine?: WsHubAuthenticatedRemoteMachine | null;
  /** Connection secret of a Pi session on a connected machine, which has another settings key file than this one. */
  machineSessionSecret?: (sessionId: string) => string | undefined;
  broadcastEvent: (ev: WsHubEventInput) => void;
  callPeerRpc: <T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ) => Promise<T>;
  forwardToPeer: <T = unknown>(targetSessionId: string, req: WsHubForwardRpcInput) => Promise<T>;
}

export interface WsHubEventContext {
  callerRole: WsHubRole;
  callerSessionId?: string;
  callerConnId?: string;
  remoteCaller: boolean;
  token?: WsHubTokenMetadata | null;
  /** Hub-authenticated machine alias from the peer's hello/connection metadata. */
  machine?: string | null;
  /** Hub-authenticated remote flag from the peer's hello/connection metadata. */
  remote?: boolean;
  /** Hub-authenticated session metadata from the peer's hello. */
  backend?: "native" | "podman";
  isPeer?: boolean;
  parentSessionId?: string;
  cwd?: string;
  project?: string;
  sessionName?: string;
}

export interface WsHubHttpContext {
  remoteCaller: boolean;
  isLoopback?: boolean;
  /** The request comes from a connected machine and counts as local, but its process ids are not of this machine. */
  otherMachine?: boolean;
  token?: WsHubTokenMetadata | null;
}

export interface WsHubDomainHandler {
  readonly domain: WsHubDomain;
  /** Opt in to intercepting targeted RPCs (`req.targetSessionId`) before hub direct forwarding. */
  readonly handlesTargetedRpc?: boolean;
  onRpc?(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> | unknown;
  /** Return `true` to indicate the handler handled broadcasting and suppress raw hub echo. */
  onEvent?(ctx: WsHubEventContext, ev: WsHubEventMessage): boolean | void;
  onPeerHello?(session: WsHubSessionRecord, meta?: WsHubConnectionMeta): void;
  onSessionUpdate?(sessionId: string, patch: WsHubSessionPatch): void;
  onPeerDisconnect?(sessionId: string): void;
  onClientDisconnect?(connId: string): void;
  redactEventPayload?(payload: unknown): unknown;
  getStatusSnapshot?(ctx: { remoteCaller: boolean; isLoopback?: boolean }): unknown;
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
  /** Optional predicate checking whether remote machines pool is currently enabled (fail-closed on live remote sockets). */
  isRemoteMachinesEnabled?: () => boolean;
  /** Find a configured `remote_machines` entry by the hostname that a static-hub-token peer claims. */
  resolveStaticHubMachine?: (info: {
    remoteAddress?: string;
    hostname?: string;
  }) => WsHubAuthenticatedRemoteMachine | null;
}

interface PeerConn {
  connId: string;
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
  sessionId: string | null;
  session?: WsHubSessionRecord | null;
  /** Events before hello are logged once: a peer that never says hello can stream thousands. */
  eventBeforeHelloLogged?: boolean;
}

interface ClientConn {
  connId: string;
  ws: WsHubSocketLike;
  meta: WsHubConnectionMeta;
}

interface HubPendingRpc {
  callerWs?: WsHubSocketLike;
  targetSessionId: string;
  resolve: (value: unknown) => void;
  reject: (err: Error & { code?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WsHub {
  readonly serverId: string;
  registerHandler(handler: WsHubDomainHandler): void;
  getDomains(): WsHubDomain[];
  getDomainSnapshots(ctx: { remoteCaller: boolean; isLoopback?: boolean }): Record<string, unknown>;
  attachPeerSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  attachClientSocket(ws: WsHubSocketLike, meta: WsHubConnectionMeta): void;
  broadcastEvent(ev: WsHubEventInput): void;
  sendEventToPeer(sessionId: string, ev: WsHubEventInput): boolean;
  broadcastEventToPeers(ev: WsHubEventInput, opts?: { excludeSessionId?: string }): void;
  callPeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T>;
  invokePeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  forwardToPeer<T = unknown>(targetSessionId: string, req: WsHubForwardRpcInput): Promise<T>;
  hasPeer(sessionId: string): boolean;
  isPeerConnected(sessionId: string): boolean;
  getPeerSessionIds(): string[];
  /** Verify the per-connection secret delivered to a `/ws/peer` session's welcome frame. */
  verifyPeerSessionSecret?(sessionId: string, secret: string): boolean;
  disconnectPeersByMachine(machineAlias: string, reason?: string): number;
  disconnectAllRemotePeers(reason?: string): number;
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

function redactPatchForRemote(patch: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const next: Record<string, unknown> = { ...patch };
  if (typeof next.cwd === "string") {
    const trimmed = next.cwd.replace(/[\\/]+$/, "");
    next.cwd = trimmed ? path.posix.basename(trimmed.replaceAll("\\", "/")) || "." : "";
    changed = true;
  }
  if (next.repo) {
    next.repo = redactRepoStateForRemote(next.repo as WsHubRepoState);
    changed = true;
  }
  if ("pid" in next) {
    delete next.pid;
    changed = true;
  }
  if ("machine" in next) {
    delete next.machine;
    changed = true;
  }
  return changed ? next : patch;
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
  if (obj.patch && typeof obj.patch === "object" && !Array.isArray(obj.patch)) {
    const redactedPatch = redactPatchForRemote(obj.patch as Record<string, unknown>);
    if (redactedPatch !== obj.patch) {
      next.patch = redactedPatch;
      changed = true;
    }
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

/** True when both connections use the same token, or both are local ones without a token. */
export function isSamePeerIdentity(existing: WsHubConnectionMeta, incoming: WsHubConnectionMeta): boolean {
  if (existing.token && incoming.token) return existing.token.tokenId === incoming.token.tokenId;
  const isLocal = (meta: WsHubConnectionMeta) => (meta.isLoopback ?? !meta.remoteCaller) && !meta.token;
  return isLocal(existing) && isLocal(incoming);
}

function canReplaceExistingPeer(
  existing: PeerConn,
  incomingMeta: WsHubConnectionMeta,
  sessionId: string,
): boolean {
  return incomingMeta.token?.sessionId === sessionId || isSamePeerIdentity(existing.meta, incomingMeta);
}

/**
 * Machine label of a peer that connected with the shared hub token but whose address matches no
 * `remote_machines` entry. The hostname is only a claim, so a name that belongs to a configured
 * machine gets a suffix: the peer connects, but is never taken for that machine.
 */
export function unverifiedMachineLabel(
  claimedHostname: string | undefined,
  resolveMachine: WsHubOptions["resolveStaticHubMachine"],
): string {
  const label = sanitizeRemoteHostnameToAlias(claimedHostname);
  const configured = [claimedHostname, label].some((hostname) => hostname && resolveMachine?.({ hostname }));
  return configured ? `${label.slice(0, 32 - UNVERIFIED_SUFFIX.length)}${UNVERIFIED_SUFFIX}` : label;
}

function buildSessionRecord(
  msg: WsHubHelloMessage,
  meta: WsHubConnectionMeta,
  resolveMachine?: WsHubOptions["resolveStaticHubMachine"],
): WsHubSessionRecord {
  const nowIso = new Date().toISOString();
  if (meta.staticHubAuth === true) {
    const matchedMachine = meta.remoteMachine ?? null;
    const machineLabel = matchedMachine
      ? matchedMachine.alias
      : unverifiedMachineLabel(msg.hostname?.trim() ? msg.hostname : msg.machine, resolveMachine);
    return {
      sessionId: msg.sessionId,
      project: msg.project,
      cwd: msg.cwd,
      ...(msg.cname !== undefined ? { cname: msg.cname } : {}),
      ...(msg.purpose !== undefined ? { purpose: msg.purpose } : {}),
      machine: machineLabel,
      remote: true,
      backend: msg.backend ?? matchedMachine?.backend ?? "native",
      supervised: Boolean(msg.supervised),
      ...(msg.pid !== undefined ? { pid: msg.pid } : {}),
      ...(msg.branch !== undefined ? { branch: msg.branch } : {}),
      ...(msg.repo ? { repo: msg.repo } : {}),
      ...(msg.model !== undefined ? { model: msg.model } : {}),
      ...(msg.subagentChild === true ? { subagentChild: true } : {}),
      ...(msg.parentSessionId !== undefined ? { parentSessionId: msg.parentSessionId } : {}),
      ...(msg.subagentAgent !== undefined ? { subagentAgent: msg.subagentAgent } : {}),
      ...(msg.subagentName !== undefined ? { subagentName: msg.subagentName } : {}),
      status: "idle",
      capabilities: msg.capabilities && msg.capabilities.length > 0 ? [...msg.capabilities] : ["session"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
    };
  }
  const authoritativeRemoteAlias =
    meta.remoteMachine?.alias ||
    (meta.token?.remote === true && meta.token.machine ? meta.token.machine : null);
  return {
    sessionId: msg.sessionId,
    project: msg.project,
    cwd: msg.cwd,
    ...(msg.cname !== undefined ? { cname: msg.cname } : {}),
    ...(msg.purpose !== undefined ? { purpose: msg.purpose } : {}),
    // Authoritatively stamp machine & remote when authenticated via a remote machine token;
    // never trust client-supplied machine/remote fields on remote connections.
    machine: authoritativeRemoteAlias ?? (meta.token?.machine || msg.machine || os.hostname()),
    ...(authoritativeRemoteAlias ? { remote: true } : {}),
    backend: msg.backend ?? meta.remoteMachine?.backend ?? "native",
    supervised: Boolean(msg.supervised),
    ...(msg.pid !== undefined ? { pid: msg.pid } : {}),
    ...(msg.branch !== undefined ? { branch: msg.branch } : {}),
    ...(msg.repo ? { repo: msg.repo } : {}),
    ...(msg.model !== undefined ? { model: msg.model } : {}),
    ...(msg.subagentChild === true ? { subagentChild: true } : {}),
    ...(msg.parentSessionId !== undefined ? { parentSessionId: msg.parentSessionId } : {}),
    ...(msg.subagentAgent !== undefined ? { subagentAgent: msg.subagentAgent } : {}),
    ...(msg.subagentName !== undefined ? { subagentName: msg.subagentName } : {}),
    ...(msg.rexBlock !== undefined && !authoritativeRemoteAlias && !msg.supervised ? { rexBlock: msg.rexBlock } : {}),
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
  const peerSessionSecrets = new Map<string, { connId: string; secret: string }>();
  const allPeerSockets = new Set<PeerConn>();
  const clients = new Set<ClientConn>();
  const hubPendingRpcs = new Map<string, HubPendingRpc>();

  function makeRpcError(code: string, message: string): Error & { code: string } {
    const err = new Error(message) as Error & { code: string };
    err.code = code;
    return err;
  }

  function isRemoteMachinesDisabled(): boolean {
    return Boolean(opts.isRemoteMachinesEnabled && !opts.isRemoteMachinesEnabled());
  }

  function isRemotePeerConn(conn: PeerConn): boolean {
    return (
      Boolean(conn.meta.remoteMachine) ||
      conn.meta.staticHubAuth === true ||
      conn.meta.token?.remote === true ||
      (conn.sessionId ? peers.get(conn.sessionId)?.session?.remote === true : false)
    );
  }

  function closeDisabledRemotePeer(conn: PeerConn, reason = "Remote machines pool disabled"): void {
    log.warn("ws_hub_remote_peer_closed_pool_disabled", {
      sessionId: conn.sessionId,
      machine: conn.meta.remoteMachine?.alias ?? conn.meta.token?.machine ?? null,
      reason,
    });
    try {
      conn.ws.close(4003, reason);
    } catch {
      try {
        conn.ws.terminate?.();
      } catch {}
    }
  }

  function getDomains(): WsHubDomain[] {
    return Array.from(handlers.keys());
  }

  // Omit newer domains unless the peer advertised them: older peers reject unknown
  // welcome capabilities and drop the frame, breaking coms.register on hub restart.
  function getWelcomeCapabilities(advertised?: readonly WsHubDomain[]): WsHubDomain[] {
    const domains = getDomains();
    return domains.filter(
      (d) => (d !== "machines" && d !== "usage") || advertised?.includes(d) === true,
    );
  }

  function getDomainSnapshots(ctx: { remoteCaller: boolean; isLoopback?: boolean }): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const handler of handlers.values()) {
      if (!handler.getStatusSnapshot) continue;
      try {
        out[handler.domain] = handler.getStatusSnapshot(ctx);
      } catch (err: any) {
        log.warn("ws_hub_domain_snapshot_error", {
          domain: handler.domain,
          error: err?.message ?? String(err),
        });
      }
    }
    return out;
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

  function redactEventForRemote(baseMsg: WsHubEventMessage): WsHubEventMessage {
    const domainHandler = handlers.get(baseMsg.domain);
    let redactedPayload =
      baseMsg.payload !== undefined ? redactPayloadForRemote(baseMsg.payload) : undefined;
    if (redactedPayload !== undefined && domainHandler?.redactEventPayload) {
      redactedPayload = domainHandler.redactEventPayload(redactedPayload);
    }
    return {
      ...baseMsg,
      ...(redactedPayload !== undefined ? { payload: redactedPayload } : {}),
    };
  }

  function broadcastEvent(ev: WsHubEventInput): void {
    const baseMsg = makeEventMessage(ev);
    let redactedMsg: WsHubEventMessage | null = null;
    for (const client of clients) {
      if (client.meta.confirmOnly) continue;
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
          redactedMsg = redactEventForRemote(baseMsg);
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

  /** A Pi session of a connected machine manages peers, machines and reloads like a session on this machine. */
  function isConnectedMachineSession(peer: PeerConn | undefined): boolean {
    return isConnectedMachineToken(peer?.meta.token) && peer?.session?.supervised === false;
  }

  function machineSessionSecret(sessionId: string): string | undefined {
    return isConnectedMachineSession(peers.get(sessionId)) ? peerSessionSecrets.get(sessionId)?.secret : undefined;
  }

  function getsRedactedEvents(peer: PeerConn): boolean {
    return (peer.meta.remoteCaller || isPeerOfOtherMachine(peer.meta.token)) && !isConnectedMachineSession(peer);
  }

  function sendEventToPeer(sessionId: string, ev: WsHubEventInput): boolean {
    const peer = peers.get(sessionId);
    if (!peer || peer.ws.readyState !== WS_OPEN) return false;
    if (isRemoteMachinesDisabled() && isRemotePeerConn(peer)) {
      closeDisabledRemotePeer(peer);
      return false;
    }
    const baseMsg = makeEventMessage(ev);
    if (getsRedactedEvents(peer)) {
      return safeSend(peer.ws, redactEventForRemote(baseMsg));
    }
    return safeSend(peer.ws, baseMsg);
  }

  function broadcastEventToPeers(ev: WsHubEventInput, opts?: { excludeSessionId?: string }): void {
    const baseMsg = makeEventMessage(ev);
    let redactedMsg: WsHubEventMessage | null = null;
    for (const [sid, peer] of peers) {
      if (opts?.excludeSessionId && sid === opts.excludeSessionId) continue;
      if (peer.ws.readyState !== WS_OPEN) continue;
      if (isRemoteMachinesDisabled() && isRemotePeerConn(peer)) {
        closeDisabledRemotePeer(peer);
        continue;
      }
      if (getsRedactedEvents(peer)) {
        if (!redactedMsg) {
          redactedMsg = redactEventForRemote(baseMsg);
        }
        safeSend(peer.ws, redactedMsg);
      } else {
        safeSend(peer.ws, baseMsg);
      }
    }
  }

  function callPeerRpcInternal<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    callOpts?: { timeoutMs?: number; callerWs?: WsHubSocketLike },
  ): Promise<T> {
    const target = peers.get(targetSessionId);
    if (!target || target.ws.readyState !== WS_OPEN) {
      return Promise.reject(makeRpcError("peer_offline", `Peer session "${targetSessionId}" is offline`));
    }
    if (isRemoteMachinesDisabled() && isRemotePeerConn(target)) {
      closeDisabledRemotePeer(target);
      return Promise.reject(makeRpcError("disabled", "Remote machines pool disabled"));
    }
    const cap = domain === "confirm" ? Math.max(maxRpcTimeoutMs, MAX_CONFIRM_RPC_TIMEOUT_MS) : maxRpcTimeoutMs;
    const timeoutMs = Math.min(Math.max(100, callOpts?.timeoutMs ?? defaultRpcTimeoutMs), cap);
    const msgId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = hubPendingRpcs.get(msgId);
        if (!entry) return;
        hubPendingRpcs.delete(msgId);
        entry.reject(
          makeRpcError(
            "timeout",
            `RPC ${domain}.${method} to "${targetSessionId}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      hubPendingRpcs.set(msgId, {
        callerWs: callOpts?.callerWs,
        targetSessionId,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const reqMsg: WsHubRpcRequestMessage = {
        type: "rpc.request",
        msgId,
        domain,
        method,
        targetSessionId,
        ...(params !== undefined ? { params } : {}),
        timeoutMs,
      };
      if (!safeSend(target.ws, reqMsg)) {
        clearTimeout(timer);
        hubPendingRpcs.delete(msgId);
        reject(makeRpcError("peer_offline", `Failed to send RPC to peer "${targetSessionId}"`));
      }
    });
  }

  function callPeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    callOpts?: { timeoutMs?: number },
  ): Promise<T> {
    return callPeerRpcInternal<T>(targetSessionId, domain, method, params, callOpts);
  }

  function invokePeerRpc<T = unknown>(
    targetSessionId: string,
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    requestedTimeoutMs?: number,
  ): Promise<T> {
    return callPeerRpc<T>(
      targetSessionId,
      domain,
      method,
      params,
      requestedTimeoutMs !== undefined ? { timeoutMs: requestedTimeoutMs } : undefined,
    );
  }

  function forwardToPeer<T = unknown>(
    targetSessionId: string,
    req: WsHubForwardRpcInput,
    callerWs?: WsHubSocketLike,
  ): Promise<T> {
    return callPeerRpcInternal<T>(targetSessionId, req.domain, req.method, req.params, {
      timeoutMs: req.timeoutMs,
      callerWs,
    });
  }

  function failForwardedForTarget(targetSessionId: string, code: string, message: string): void {
    for (const [msgId, pending] of hubPendingRpcs) {
      if (pending.targetSessionId !== targetSessionId) continue;
      clearTimeout(pending.timer);
      hubPendingRpcs.delete(msgId);
      pending.reject(makeRpcError(code, message));
    }
  }

  function clearForwardedForCaller(callerWs: WsHubSocketLike): void {
    for (const [msgId, pending] of hubPendingRpcs) {
      if (pending.callerWs !== callerWs) continue;
      clearTimeout(pending.timer);
      hubPendingRpcs.delete(msgId);
      pending.reject(makeRpcError("caller_disconnected", "Caller WebSocket disconnected"));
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
    if (typeof req.targetSessionId === "string" && req.targetSessionId.length > 0 && !handler?.handlesTargetedRpc) {
      try {
        const result = await forwardToPeer(
          req.targetSessionId,
          {
            domain: req.domain,
            method: req.method,
            params: req.params,
            timeoutMs: req.timeoutMs,
          },
          callerWs,
        );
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

    if (handler?.onRpc) {
      const asLocal =
        callerSessionId !== undefined &&
        isConnectedMachineSession(peers.get(callerSessionId)) &&
        (req.domain === "machines" || (req.domain === "session" && SESSION_RELOAD.test(req.method)) || (req.domain === "coms" && COMS_COORDINATION.test(req.method)));
      const ctx: WsHubRpcContext = {
        callerRole,
        callerSessionId,
        callerConnId,
        ...(asLocal
          ? { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null }
          : { remoteCaller: meta.remoteCaller || isPeerOfOtherMachine(meta.token), isLoopback: meta.isLoopback, token: meta.token, remoteMachine: meta.remoteMachine ?? null }),
        machineSessionSecret,
        broadcastEvent,
        callPeerRpc,
        forwardToPeer: (targetSessionId, fwdReq) =>
          forwardToPeer(targetSessionId, fwdReq, callerWs),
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
    const hubPending = hubPendingRpcs.get(resp.msgId);
    if (!hubPending) return;
    hubPendingRpcs.delete(resp.msgId);
    clearTimeout(hubPending.timer);
    if (resp.ok) {
      hubPending.resolve(resp.result);
    } else {
      const code = resp.error?.code ?? "rpc_error";
      const message = resp.error?.message ?? "Peer RPC failed";
      hubPending.reject(makeRpcError(code, message));
    }
  }

  function measureRawBytes(rawData: unknown): number {
    if (Buffer.isBuffer(rawData)) return rawData.byteLength;
    if (typeof rawData === "string") return Buffer.byteLength(rawData, "utf8");
    if (rawData instanceof Uint8Array) return rawData.byteLength;
    return Buffer.byteLength(String(rawData), "utf8");
  }

  function extractMsgIdFromOversized(rawData: unknown): string | null {
    const sliceWindow = 4096;
    const chunks: string[] = [];
    if (Buffer.isBuffer(rawData)) {
      chunks.push(rawData.subarray(0, sliceWindow).toString("utf8"));
      if (rawData.byteLength > sliceWindow) {
        chunks.push(rawData.subarray(Math.max(0, rawData.byteLength - sliceWindow)).toString("utf8"));
      }
    } else if (typeof rawData === "string") {
      chunks.push(rawData.slice(0, sliceWindow));
      if (rawData.length > sliceWindow) {
        chunks.push(rawData.slice(-sliceWindow));
      }
    } else {
      const s = String(rawData);
      chunks.push(s.slice(0, sliceWindow));
      if (s.length > sliceWindow) chunks.push(s.slice(-sliceWindow));
    }
    for (const part of chunks) {
      const m = /"msgId"\s*:\s*"([^"\\]{1,256})"/.exec(part);
      if (m?.[1]) return m[1];
    }
    return null;
  }

  function handleOversizedIfNeeded(
    ws: WsHubSocketLike,
    rawData: unknown,
    role: WsHubRole,
    sessionId?: string | null,
  ): boolean {
    const bytes = measureRawBytes(rawData);
    if (bytes <= MAX_WS_HUB_FRAME_BYTES) return false;
    const msgId = extractMsgIdFromOversized(rawData);
    log.warn("ws_hub_frame_too_large", {
      role,
      ...(sessionId ? { sessionId } : {}),
      bytes,
      maxBytes: MAX_WS_HUB_FRAME_BYTES,
      ...(msgId ? { msgId } : {}),
    });
    if (msgId) {
      safeSend(ws, {
        type: "rpc.response",
        msgId,
        ok: false,
        error: {
          code: "frame_too_large",
          message: `Frame size ${bytes} exceeds maximum ${MAX_WS_HUB_FRAME_BYTES} bytes`,
        },
      });
    }
    return true;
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
      if (isRemoteMachinesDisabled() && isRemotePeerConn(conn)) {
        closeDisabledRemotePeer(conn);
        return;
      }
      if (handleOversizedIfNeeded(ws, rawData, "peer", conn.sessionId)) return;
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
          const isAuthoritativeRemote = Boolean(meta.remoteMachine || meta.token?.remote === true);
          if (!isAuthoritativeRemote && meta.token?.machine && msg.machine && msg.machine !== meta.token.machine) {
            log.warn("ws_hub_token_machine_mismatch", {
              tokenMachine: meta.token.machine,
              helloMachine: msg.machine,
            });
            safeSend(ws, {
              type: "event",
              domain: "session",
              event: "session.error",
              sessionId: msg.sessionId,
              payload: { code: "token_machine_mismatch", message: "Token machine mismatch" },
              ts: new Date().toISOString(),
            });
            ws.close(4003, "Token machine mismatch");
            return;
          }

          const existing = peers.get(msg.sessionId);
          if (existing && existing !== conn) {
            if (!canReplaceExistingPeer(existing, meta, msg.sessionId)) {
              log.warn("ws_hub_session_hijack_rejected", {
                sessionId: msg.sessionId,
                incomingTokenId: meta.token?.tokenId ?? null,
                existingTokenId: existing.meta.token?.tokenId ?? null,
              });
              safeSend(ws, {
                type: "event",
                domain: "session",
                event: "session.error",
                sessionId: msg.sessionId,
                payload: {
                  code: "session_in_use",
                  message: `Session "${msg.sessionId}" is already connected with a different identity`,
                },
                ts: new Date().toISOString(),
              });
              ws.close(4003, "Session already connected with different identity");
              return;
            }
            existing.sessionId = null;
            existing.session = null;
            try { existing.ws.close(1000, "Replaced by newer connection"); } catch {}
          }

          if (conn.sessionId && conn.sessionId !== msg.sessionId) {
            const oldId = conn.sessionId;
            const oldSecret = peerSessionSecrets.get(oldId);
            if (oldSecret?.connId === conn.connId) {
              peerSessionSecrets.delete(oldId);
            }
          }

          if (conn.sessionId && conn.sessionId !== msg.sessionId && peers.get(conn.sessionId) === conn) {
            const oldId = conn.sessionId;
            peers.delete(oldId);
            failForwardedForTarget(oldId, "peer_offline", `Peer session "${oldId}" disconnected`);
            for (const handler of handlers.values()) {
              handler.onPeerDisconnect?.(oldId);
            }
          }

          const sessionRecord = buildSessionRecord(msg, meta, opts.resolveStaticHubMachine);
          if (meta.staticHubAuth === true && !meta.remoteMachine) {
            log.info("ws_hub_static_token_unregistered_peer", {
              sessionId: msg.sessionId,
              machine: sessionRecord.machine,
            });
          }
          conn.sessionId = msg.sessionId;
          conn.session = sessionRecord;
          peers.set(msg.sessionId, conn);
          const sessionSecret = crypto.randomBytes(32).toString("base64url");
          peerSessionSecrets.set(msg.sessionId, { connId: conn.connId, secret: sessionSecret });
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
            capabilities: getWelcomeCapabilities(msg.capabilities),
            sessionSecret,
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
          if (!conn.sessionId) {
            log.warn("ws_hub_peer_rpc_before_hello", { domain: msg.domain, method: msg.method });
            safeSend(ws, {
              type: "rpc.response",
              msgId: msg.msgId,
              ok: false,
              error: {
                code: "hello_required",
                message: "Peer must complete hello handshake before sending RPC requests",
              },
            });
            break;
          }
          void handleRpcRequest(ws, "peer", conn.sessionId, conn.connId, meta, msg);
          break;

        case "rpc.response":
          if (!conn.sessionId) break;
          handleForwardedResponse(msg);
          break;

        case "event": {
          if (!conn.sessionId) {
            if (!conn.eventBeforeHelloLogged) {
              conn.eventBeforeHelloLogged = true;
              log.warn("ws_hub_peer_event_before_hello", { domain: msg.domain, event: msg.event });
            }
            break;
          }
          const handler = handlers.get(msg.domain);
          let handled = false;
          try {
            handled =
              handler?.onEvent?.(
                {
                  callerRole: "peer",
                  callerSessionId: conn.sessionId,
                  callerConnId: conn.connId,
                  remoteCaller: meta.remoteCaller,
                  token: meta.token,
                  machine:
                    meta.remoteMachine?.alias ??
                    meta.token?.machine ??
                    (meta.staticHubAuth === true ? null : (conn.session?.machine ?? null)),
                  remote:
                    conn.session?.remote === true ||
                    meta.remoteMachine != null ||
                    meta.staticHubAuth === true ||
                    meta.token?.remote === true,
                  backend: conn.session?.backend,
                  isPeer: conn.session?.backend === "podman" || conn.session?.supervised === true,
                  parentSessionId: conn.session?.parentSessionId,
                  cwd: conn.session?.cwd,
                  project: conn.session?.project,
                  sessionName: conn.session?.cname,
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
              sessionId: conn.sessionId,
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
      conn.session = null;
      if (sessionId && peers.get(sessionId) === conn) {
        peers.delete(sessionId);
        const secretEntry = peerSessionSecrets.get(sessionId);
        if (secretEntry?.connId === conn.connId) {
          peerSessionSecrets.delete(sessionId);
        }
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
      capabilities: getWelcomeCapabilities(),
    });

    ws.on("message", (rawData: unknown) => {
      if (handleOversizedIfNeeded(ws, rawData, "client")) return;
      const msg = decodeRaw(rawData);
      if (!msg) {
        log.debug("ws_hub_client_invalid_frame");
        return;
      }
      if (meta.confirmOnly && !isConfirmOnlyFrame(msg)) {
        log.warn("ws_hub_confirm_client_refused", { type: msg.type });
        if (msg.type === "rpc.request") {
          safeSend(ws, {
            type: "rpc.response",
            msgId: msg.msgId,
            ok: false,
            error: { code: "unauthorized", message: "The token of a subagent only allows prompts to its parent" },
          });
        }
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
    getDomainSnapshots,
    attachPeerSocket,
    attachClientSocket,
    broadcastEvent,
    sendEventToPeer,
    broadcastEventToPeers,
    callPeerRpc,
    invokePeerRpc,
    forwardToPeer: <T = unknown>(targetSessionId: string, req: WsHubForwardRpcInput) =>
      forwardToPeer<T>(targetSessionId, req),
    hasPeer: isPeerConnected,
    isPeerConnected,
    getPeerSessionIds: () => Array.from(peers.keys()),

    verifyPeerSessionSecret(sessionId: string, secret: string): boolean {
      const entry = peerSessionSecrets.get(sessionId);
      if (!entry || typeof secret !== "string" || secret.length === 0) return false; // pragma: allowlist secret
      const peer = peers.get(sessionId);
      if (!peer || peer.connId !== entry.connId || peer.sessionId !== sessionId) return false;
      const expected = Buffer.from(entry.secret, "utf8");
      const actual = Buffer.from(secret, "utf8");
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    },

    disconnectPeersByMachine(machineAlias: string, reason = "Remote machine revoked or token rotated"): number {
      const safeReason =
        Buffer.byteLength(reason, "utf8") <= 123
          ? reason
          : Buffer.from(reason, "utf8").subarray(0, 123).toString("utf8").replace(/\uFFFD+$/, "");
      let count = 0;
      for (const conn of allPeerSockets) {
        const alias =
          conn.meta.remoteMachine?.alias ??
          (conn.meta.token?.remote === true ? conn.meta.token.machine : undefined);
        if (alias !== machineAlias) continue;
        count++;
        try {
          conn.ws.close(4003, safeReason);
        } catch {
          try { conn.ws.terminate?.(); } catch {}
        }
      }
      if (count > 0) {
        log.info("ws_hub_disconnected_remote_machine_peers", { machine: machineAlias, count, reason });
      }
      return count;
    },

    disconnectAllRemotePeers(reason = "Remote machines pool disabled"): number {
      const safeReason =
        Buffer.byteLength(reason, "utf8") <= 123
          ? reason
          : Buffer.from(reason, "utf8").subarray(0, 123).toString("utf8").replace(/\uFFFD+$/, "");
      let count = 0;
      for (const conn of Array.from(allPeerSockets)) {
        if (!isRemotePeerConn(conn)) continue;
        count++;
        try {
          conn.ws.close(4003, safeReason);
        } catch {
          try { conn.ws.terminate?.(); } catch {}
        }
      }
      if (count > 0) {
        log.info("ws_hub_disconnected_all_remote_peers", { count, reason });
      }
      return count;
    },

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
      for (const [msgId, pending] of hubPendingRpcs) {
        clearTimeout(pending.timer);
        hubPendingRpcs.delete(msgId);
        pending.reject(makeRpcError("connection_closed", "Server shutting down"));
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
