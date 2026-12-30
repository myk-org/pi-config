/**
 * Pluggable COMS & Confirmation domain handlers for `pi-ws-server` (#1891).
 *
 * Implements:
 * - Domain `"coms"`: peer discovery/cards, `coms.send` (FIFO + priority queue, steer,
 *   idempotent `msg_id` dedup with disk-backed queue durability across reconnects/restarts),
 *   `coms.broadcast`, `coms.reply`, `coms.progress`, `coms.queue` (inspect/delete/edit/clear/prioritize),
 *   `coms.describe`, `coms.ping`, `coms.task_update`, `coms.task_manage`, and `coms.shutdown` (`coms_peer_kill`).
 * - Domain `"confirm"`: token-authenticated `confirm.request` / `confirm.response` forwarding
 *   between child/peer sessions and their interactive parent TUI (fail-closed on error/timeout/disconnect).
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "../../extensions/shared/logger.ts";
import { getSetting, isRemoteMachinesEnabled } from "../../extensions/orchestrator/project-settings.ts";
import type { MemoryChange } from "../../extensions/orchestrator/memory-share.ts";
import { ALLOWLIST_SETTING_KEYS } from "../../extensions/orchestrator/settings-authority.ts";
import {
  buildOrderedSpawnCandidates,
  computePeerPoolCapacity,
  formatPoolCapacityBreakdown,
  normalizePeerPlacementPreference,
  normalizeRemoteMachinesList,
  type PeerPlacementPreference,
  type PeerPoolCapacityBreakdown,
  type RemoteMachineRecord,
} from "../../extensions/shared/remote-machines.ts";
import {
  isSupervisorProcess,
  listActiveSupervisedPeers,
  type ActiveSupervisedPeer,
  type PendingPeerWaitMetadata,
  type SupervisionRecord,
} from "../../extensions/coms/coms-registry-core.ts";
import {
  buildPeerContainerName,
  isValidPeerContainerName,
} from "../../extensions/coms/podman-peer-helpers.ts";
import { WS_HUB_LOGINS_PATH } from "../../extensions/shared/ws-hub-protocol.ts";
import { newerLogins, parseLoginRequests } from "./login-renewal.ts";
import type {
  WsHubRpcRequestMessage,
  WsHubSessionPatch,
  WsHubSessionRecord,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type {
  WsHub,
  WsHubDomainHandler,
  WsHubHttpContext,
  WsHubRpcContext,
} from "./hub.ts";

const log = createLogger("pi-ws-coms");

const MAX_SEEN_MSG_IDS = 5_000;
const SEEN_MSG_TTL_MS = 24 * 60 * 60 * 1_000;
const QUEUE_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_QUEUE_PER_PEER = 500;
const MAX_OFFLINE_TARGETS = 200;
const MAX_HTTP_BODY_BYTES = 32 * 1024;
const PREVIEW_TTL_MS = 5 * 60 * 1_000;
const MAX_CONFIRM_TITLE_CHARS = 4_096;
const MAX_CONFIRM_OPTIONS_COUNT = 16;
const MAX_CONFIRM_OPTION_CHARS = 256;
const DEFAULT_CONFIRM_SELECT_TIMEOUT_MS = 300_000;
const DEFAULT_CONFIRM_NOTIFY_TIMEOUT_MS = 5_000;
const DEFAULT_SPAWN_SLOT_TTL_MS = 10 * 60 * 1_000;
const MIN_SPAWN_SLOT_TTL_MS = 1_000;
const MAX_SPAWN_SLOT_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_WAITER_TTL_MS = 30 * 60 * 1_000;
const MIN_WAITER_TTL_MS = 1_000;
const MAX_WAITER_TTL_MS = 2 * 60 * 60 * 1_000;
const DEFAULT_AUTOSTART_LEASE_MS = 10_000;
const MIN_AUTOSTART_LEASE_MS = 500;
const MAX_AUTOSTART_LEASE_MS = 60_000;
const MAX_WAITER_PENDING_ITEMS = 16;
const MAX_SUPERVISION_RECORDS = 500;

export const WS_HUB_COMS_ENDPOINT_PREFIX = "ws-hub://";

export interface ComsSpawnSlotRecord {
  token: string;
  name: string;
  project: string;
  /** Target pool machine: `"local"` or remote machine alias (#1970). */
  machine: string;
  ownerSessionId?: string | null;
  ownerPid?: number | null;
  createdAt: string;
  expiresAt: number;
}

export interface ComsSpawnWaiterRecord {
  token: string;
  ownerSessionId?: string | null;
  sessionId?: string | null;
  ownerPid?: number | null;
  createdAt: string;
  expiresAt: number;
  pending: PendingPeerWaitMetadata[];
}

export interface ComsAutostartLeaseRecord {
  project: string;
  token: string;
  ownerSessionId?: string | null;
  ownerPid?: number | null;
  acquiredAt: number;
  expiresAt: number;
}

export interface ComsSupervisionRecord extends SupervisionRecord {
  cname: string;
  project: string;
  createdBySession?: string | null;
  parentPiSessionId?: string | null;
  updatedAt?: string;
}

export interface ComsCoordinationSnapshot {
  peers: ComsHubPeerCard[];
  activeSupervisedPeers: number;
  activeLocalSupervisedPeers: number;
  activePeersByMachine: Record<string, number>;
  /** Authoritative combined local + remote peer pool capacity snapshot computed on `pi-ws-server` (#1970). */
  poolCapacity: PeerPoolCapacityBreakdown;
  spawnSlots: ComsSpawnSlotRecord[];
  spawnWaiters: number;
  waitingForSlot: boolean;
  waiters: ComsSpawnWaiterRecord[];
  supervisionRecords: ComsSupervisionRecord[];
}

export interface ComsHubPeerCard {
  coms_session_id: string;
  name: string;
  project: string;
  purpose: string;
  provider?: string;
  model: string;
  color: string;
  pid: number;
  endpoint: string;
  cwd: string;
  started_at: string;
  heartbeat_at: string;
  explicit: boolean;
  version: number;
  pi_session_id?: string;
  task_store_path?: string | null;
  origin?: string;
  container?: string | null;
  host_pid?: number;
  instance_id?: string;
  machine: string;
  /** The connected machine that started this peer, when that is not the machine of the hub. */
  originMachine?: string;
  remote?: boolean;
  backend: "native" | "podman";
  supervised: boolean;
  context_used_pct: number;
  queue_depth: number;
  busy: boolean;
  tasks_summary?: { total: number; completed: number; in_progress: number } | null;
  workload?: { agents: number; tasks: number; crons: number } | null;
  online: boolean;
}

export interface QueuedComsMessage {
  msg_id: string;
  targetSessionId: string;
  sender_session: string;
  sender_name: string;
  sender_cwd: string;
  sender_endpoint: string;
  hops: number;
  prompt: string;
  conversation_id?: string | null;
  response_schema?: object | null;
  tasks?: Array<{ subject: string; description: string }> | null;
  priority?: boolean;
  steer?: boolean;
  origin: "user" | "peer";
  queued_at: string;
  timestamp: string;
}

export interface QueuedComsReply {
  msg_id: string;
  targetSessionId: string;
  sender_session: string;
  sender_endpoint: string;
  sender_name?: string;
  project?: string;
  buffered_offline?: boolean;
  fallback_delivery?: boolean;
  original_target_session?: string;
  response: unknown;
  error?: string | null;
  queued_msg_ids?: string[];
  your_pending?: Array<{ msg_id: string; preview: string }>;
  timestamp: string;
}

interface SeenMsgRecord {
  msg_id: string;
  targetSessionId: string;
  status: "queued" | "delivered" | "steered";
  acceptedAt: number;
  deliveredAt?: number;
}

const DEFAULT_REPLY_FALLBACK_GRACE_MS = 25_000;

function parseRemoteRexTokenLabel(
  label: string | undefined,
): { machine: string; cname: string; project: string } | null {
  if (typeof label !== "string" || !label.startsWith("remote-rex:")) return null;
  const rest = label.slice("remote-rex:".length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return null;
  const machine = rest.slice(0, colonIdx);
  const peerPart = rest.slice(colonIdx + 1);
  const atIdx = peerPart.indexOf("@");
  if (atIdx <= 0 || atIdx === peerPart.length - 1) return null;
  return {
    machine,
    cname: peerPart.slice(0, atIdx),
    project: peerPart.slice(atIdx + 1),
  };
}

interface ReplyRouteRecord {
  senderSessionId: string;
  targetSessionId: string;
  project?: string;
  createdAt: number;
}

interface PersistedComsQueueState {
  version: 1;
  queues: Record<string, QueuedComsMessage[]>;
  replyQueues: Record<string, QueuedComsReply[]>;
  seenMsgIds: SeenMsgRecord[];
  replyRoutes: Array<{ msg_id: string; senderSessionId: string; targetSessionId: string; project?: string; createdAt: number }>;
  knownPeers?: Array<{ sessionId: string; lastSeenAt: number }>;
  supervisionRecords?: ComsSupervisionRecord[];
}

interface StoredComsPeer {
  card: ComsHubPeerCard;
  shutdownTokenHash: Buffer | null;
}

interface HubQueuePreview {
  previewId: string;
  targetSessionId: string;
  senderSession: string;
  itemIds: string[];
  createdAt: number;
}

export interface ComsPoolConfig {
  localMax: number;
  remoteMachinesEnabled: boolean;
  machines: RemoteMachineRecord[];
  placementPreference: PeerPlacementPreference;
}

export interface ComsHandlerOptions {
  hub: WsHub;
  /** Disk path for durable queue & dedup state (`null` disables disk persistence, e.g. in unit tests). */
  queueStorePath?: string | null;
  now?: () => number;
  /** Injectable PID liveness predicate for unit tests (defaults to `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable supervisor PID liveness predicate for unit tests (defaults to `isSupervisorProcess`). */
  isSupervisorAlive?: (pid: number) => boolean;
  /** Optional pool-config provider (defaults to reading live global settings; wired to `machinesHandler` in `pi-ws-server`). */
  getPoolConfig?: () => ComsPoolConfig;
  /** Grace window (ms) before offline replies for an unconnected sender may fall back to another local orchestrator on the same project (default 25_000ms). */
  replyFallbackGraceMs?: number;
  /** Optional observer called whenever supervision records are added, updated, re-adopted, or stopped. */
  onSupervisionChanged?: () => void;
}

export interface ComsDomainHandler extends WsHubDomainHandler {
  readonly domain: "coms";
  getPeers(opts?: { project?: string; remoteCaller?: boolean; includeExplicit?: boolean }): ComsHubPeerCard[];
  getCoordinationSnapshot(opts?: { project?: string; remoteCaller?: boolean; includeExplicit?: boolean }): ComsCoordinationSnapshot;
  getActivePeersByMachine(): Readonly<Record<string, number>>;
  getPoolCapacity(): PeerPoolCapacityBreakdown;
  getSupervisionRecords(opts?: { project?: string; remoteCaller?: boolean }): ComsSupervisionRecord[];
  getQueuedCount(targetSessionId: string): number;
  getSeenRecord(msgId: string): SeenMsgRecord | null;
}

export interface ConfirmHandlerOptions {
  hub: WsHub;
  now?: () => number;
}

export interface ConfirmDomainHandler extends WsHubDomainHandler {
  readonly domain: "confirm";
  /** True for the token of a running subagent. */
  isActiveToken(token: string): boolean;
  activeTokenCount(): number;
  pendingRequestCount(): number;
}

function makeRpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function sha256Digest(raw: string): Buffer {
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

function safeCwdBasename(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  return trimmed ? path.posix.basename(trimmed.replaceAll("\\", "/")) || "." : "";
}

export function redactComsPeerForRemote(card: ComsHubPeerCard): ComsHubPeerCard {
  const {
    host_pid: _hostPid,
    task_store_path: _taskStorePath,
    instance_id: _instanceId,
    ...rest
  } = card;
  return {
    ...rest,
    pid: 0,
    cwd: safeCwdBasename(card.cwd),
  };
}

function redactSpawnSlotForRemote(slot: ComsSpawnSlotRecord): ComsSpawnSlotRecord {
  const { ownerSessionId: _ownerSessionId, ...rest } = slot;
  return {
    ...rest,
    ownerPid: 0,
  };
}

function redactSpawnWaiterForRemote(waiter: ComsSpawnWaiterRecord): ComsSpawnWaiterRecord {
  const { ownerSessionId: _ownerSessionId, sessionId: _sessionId, ...rest } = waiter;
  return {
    ...rest,
    ownerPid: 0,
    pending: waiter.pending.map((item) => ({
      ...item,
      ...(item.cwd ? { cwd: safeCwdBasename(item.cwd) } : {}),
    })),
  };
}

export function redactSupervisionRecordForRemote(rec: ComsSupervisionRecord): ComsSupervisionRecord {
  const {
    instanceId: _instanceId,
    wsTokenId: _wsTokenId,
    createdBySession: _createdBySession,
    parentPiSessionId: _parentPiSessionId,
    parentSessionId: _parentSessionId,
    session: _session,
    piSessionId: _piSessionId,
    attachCommand: _attachCommand,
    sourceAgentDir: _sourceAgentDir,
    ...rest
  } = rec;
  return {
    ...rest,
    pid: 0,
    childPid: null,
    ...(rest.remotePid !== undefined ? { remotePid: null } : {}),
    ...(typeof rest.cwd === "string" ? { cwd: safeCwdBasename(rest.cwd) } : {}),
    ...(typeof rest.sourceCwd === "string" ? { sourceCwd: safeCwdBasename(rest.sourceCwd) } : {}),
    ...(typeof rest.remoteWorkspace === "string" ? { remoteWorkspace: safeCwdBasename(rest.remoteWorkspace) } : {}),
  };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function clampTtl(raw: unknown, minMs: number, maxMs: number, defaultMs: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return defaultMs;
  return Math.max(minMs, Math.min(maxMs, Math.floor(raw)));
}

function sanitizeCoordinationText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, maxLen);
}

function insertByPriority<T extends { priority?: boolean }>(items: T[], item: T): T[] {
  if (!item.priority) return [...items, item];
  const firstNormalIdx = items.findIndex((x) => !x.priority);
  if (firstNormalIdx === -1) return [...items, item];
  return [...items.slice(0, firstNormalIdx), item, ...items.slice(firstNormalIdx)];
}

function stripControlChars(raw: string, allowNewline: boolean): string {
  const normalized = allowNewline ? raw.replace(/\r\n/g, "\n") : raw;
  return allowNewline
    ? normalized.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    : normalized.replace(/[\x00-\x1f\x7f]/g, "");
}

function defaultQueueStorePath(): string {
  const envPath = process.env.PI_WS_COMS_QUEUE_PATH?.trim();
  if (envPath) return envPath;
  const comsDir = process.env.PI_COMS_DIR?.trim() || path.join(os.homedir(), ".pi", "coms");
  return path.join(comsDir, "ws-hub-queue.json");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      result: { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        req.destroy();
        finish({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (total === 0) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: "JSON object body required" });
          return;
        }
        finish({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "Request stream error" }));
  });
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch { /* best-effort */ }
  fs.renameSync(tmpPath, filePath);
}

// ── COMS Domain Handler ──────────────────────────────────────────────────

export function createComsHandler(opts: ComsHandlerOptions): ComsDomainHandler {
  const { hub } = opts;
  const now = opts.now ?? Date.now;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const isSupervisorAlive = opts.isSupervisorAlive ?? isSupervisorProcess;
  const queueStorePath = opts.queueStorePath === undefined ? defaultQueueStorePath() : opts.queueStorePath;

  const peersBySession = new Map<string, StoredComsPeer>();
  const baseSessions = new Map<string, WsHubSessionRecord>();
  const knownPeers = new Map<string, number>();
  const sessionsConnectedSinceBoot = new Set<string>();
  const peerDisconnectedAt = new Map<string, number>();
  const hubStartedAt = now();
  const replyFallbackGraceMs =
    typeof opts.replyFallbackGraceMs === "number" &&
    Number.isFinite(opts.replyFallbackGraceMs) &&
    opts.replyFallbackGraceMs >= 0
      ? Math.floor(opts.replyFallbackGraceMs)
      : DEFAULT_REPLY_FALLBACK_GRACE_MS;
  const fallbackGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const queues = new Map<string, QueuedComsMessage[]>();
  const replyQueues = new Map<string, QueuedComsReply[]>();
  const deliveredReplyMsgIds = new Map<string, number>();
  const inFlightReplyDeliveries = new Set<string>();
  const seenMsgIds = new Map<string, SeenMsgRecord>();
  const replyRoutes = new Map<string, ReplyRouteRecord>();
  const flushingSessions = new Set<string>();
  const queuePreviews = new Map<string, HubQueuePreview>();
  const spawnSlots = new Map<string, ComsSpawnSlotRecord>();
  const spawnWaiters = new Map<string, ComsSpawnWaiterRecord>();
  const autostartLeases = new Map<string, ComsAutostartLeaseRecord>();
  const supervisionRecords = new Map<string, ComsSupervisionRecord>();
  /** The remote peer that a request says it is, when its token was made for that peer. */
  const remotePeerCaller = (token: { role?: string; label?: string } | null | undefined, params: Record<string, unknown>) => {
    const name = sanitizeCoordinationText(params.name, 64);
    const project = sanitizeCoordinationText(params.project, 128) || "default";
    const record = supervisionRecords.get(`${project}::${name}`);
    return token?.role === "peer" && record?.sourceCwd && token.label === `remote-rex:${record.machine}:${name}@${project}`
      ? { name, project, sourceCwd: record.sourceCwd, agentDir: record.sourceAgentDir }
      : undefined;
  };
  let slotExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  function requirePeerCaller(ctx: WsHubRpcContext, action: string): string {
    if (ctx.callerRole !== "peer" || !ctx.callerSessionId) {
      throw makeRpcError("unauthorized", `${action} requires an authenticated /ws/peer session`);
    }
    return ctx.callerSessionId;
  }

  function isSupervisedPeerCaller(ctx: WsHubRpcContext): boolean {
    if (ctx.token?.role === "peer") return true;
    const sid = ctx.callerSessionId;
    if (!sid) return false;
    const card = peersBySession.get(sid)?.card;
    const base = baseSessions.get(sid);
    return Boolean(card?.supervised || base?.supervised);
  }

  function requireInteractiveOrHostCaller(ctx: WsHubRpcContext, action: string): void {
    if (!ctx.isLoopback || ctx.remoteCaller || isSupervisedPeerCaller(ctx)) {
      throw makeRpcError("unauthorized", `${action} is restricted to local interactive sessions and host supervisors`);
    }
  }

  /**
   * Autostart leases coordinate peer-name selection for interactive sessions, including direct
   * remote interactive Pi sessions (`supervised: false`) connected with a verified remote-machine
   * or static hub token. Supervised peers (local Podman or remote) remain blocked.
   */
  function requireAutostartCaller(ctx: WsHubRpcContext, action: string): void {
    if (!ctx.isLoopback || ctx.remoteCaller || isSupervisedPeerCaller(ctx)) {
      const sid = ctx.callerSessionId;
      const card = sid ? peersBySession.get(sid)?.card : undefined;
      const base = sid ? baseSessions.get(sid) : undefined;
      const explicitlySupervised = Boolean(card?.supervised || base?.supervised);
      const isRemotePeerToken =
        ctx.callerRole === "peer" &&
        Boolean(ctx.token && (ctx.token.remote === true || ctx.token.tokenId === "static-hub-token"));
      if (isRemotePeerToken && !explicitlySupervised) {
        return;
      }
      throw makeRpcError("unauthorized", `${action} is restricted to local interactive sessions and host supervisors`);
    }
  }

  function clearSlotExpiryTimer(): void {
    if (slotExpiryTimer) {
      clearTimeout(slotExpiryTimer);
      slotExpiryTimer = null;
    }
  }

  function scheduleSlotExpiryTimer(): void {
    clearSlotExpiryTimer();
    if (spawnSlots.size === 0) return;
    let earliest = Infinity;
    for (const slot of spawnSlots.values()) {
      if (slot.expiresAt < earliest) earliest = slot.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(10, Math.min(earliest - now() + 5, 60_000));
    slotExpiryTimer = setTimeout(() => {
      slotExpiryTimer = null;
      pruneCoordinationState({ emitSlotReleased: true });
      scheduleSlotExpiryTimer();
    }, delayMs);
    if (typeof slotExpiryTimer.unref === "function") slotExpiryTimer.unref();
  }

  function pruneOldRecords(): void {
    const cutoff = now() - SEEN_MSG_TTL_MS;
    const queueCutoff = now() - QUEUE_TTL_MS;
    for (const [sid, list] of queues) {
      const fresh = list.filter((m) => {
        const ts = Date.parse(m.queued_at || m.timestamp);
        return !Number.isFinite(ts) || ts >= queueCutoff;
      });
      if (fresh.length === 0) queues.delete(sid);
      else if (fresh.length !== list.length) queues.set(sid, fresh);
    }
    for (const [sid, list] of replyQueues) {
      const fresh = list.filter((r) => {
        const ts = Date.parse(r.timestamp);
        return !Number.isFinite(ts) || ts >= queueCutoff;
      });
      if (fresh.length === 0) replyQueues.delete(sid);
      else if (fresh.length !== list.length) replyQueues.set(sid, fresh);
    }
    for (const [sid, lastSeenAt] of knownPeers) {
      if (!peersBySession.has(sid) && !queues.has(sid) && !replyQueues.has(sid) && lastSeenAt < queueCutoff) {
        knownPeers.delete(sid);
      }
    }
    for (const [key, rec] of seenMsgIds) {
      if (rec.acceptedAt < cutoff) seenMsgIds.delete(key);
    }
    while (seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldestKey = seenMsgIds.keys().next().value;
      if (!oldestKey) break;
      seenMsgIds.delete(oldestKey);
    }
    for (const [key, route] of replyRoutes) {
      if (route.createdAt < cutoff) replyRoutes.delete(key);
    }
    while (replyRoutes.size > MAX_SEEN_MSG_IDS) {
      const oldestKey = replyRoutes.keys().next().value;
      if (!oldestKey) break;
      replyRoutes.delete(oldestKey);
    }
    for (const [key, deliveredAt] of deliveredReplyMsgIds) {
      if (deliveredAt < cutoff) deliveredReplyMsgIds.delete(key);
    }
    while (deliveredReplyMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldestKey = deliveredReplyMsgIds.keys().next().value;
      if (!oldestKey) break;
      deliveredReplyMsgIds.delete(oldestKey);
    }
    const previewCutoff = now() - PREVIEW_TTL_MS;
    for (const [id, pv] of queuePreviews) {
      if (pv.createdAt < previewCutoff) queuePreviews.delete(id);
    }
  }

  function persistState(): boolean {
    if (!queueStorePath) return true;
    pruneOldRecords();
    const state: PersistedComsQueueState = {
      version: 1,
      queues: Object.fromEntries(
        Array.from(queues.entries()).filter(([, list]) => list.length > 0),
      ),
      replyQueues: Object.fromEntries(
        Array.from(replyQueues.entries()).filter(([, list]) => list.length > 0),
      ),
      seenMsgIds: Array.from(seenMsgIds.values()),
      replyRoutes: Array.from(replyRoutes.entries()).map(([msg_id, r]) => ({
        msg_id,
        senderSessionId: r.senderSessionId,
        targetSessionId: r.targetSessionId,
        ...(r.project ? { project: r.project } : {}),
        createdAt: r.createdAt,
      })),
      knownPeers: Array.from(knownPeers.entries()).map(([sessionId, lastSeenAt]) => ({
        sessionId,
        lastSeenAt,
      })),
      supervisionRecords: Array.from(supervisionRecords.values()),
    };
    try {
      writeJsonAtomic(queueStorePath, state);
      return true;
    } catch (err: any) {
      log.error("coms_queue_persist_failed", {
        queueStorePath,
        error: err?.message ?? String(err),
      });
      return false;
    }
  }

  function loadPersistedState(): void {
    if (!queueStorePath) return;
    if (!fs.existsSync(queueStorePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(queueStorePath, "utf8")) as Partial<PersistedComsQueueState>;
      if (!raw || typeof raw !== "object") return;
      if (Array.isArray(raw.knownPeers)) {
        for (const kp of raw.knownPeers) {
          if (kp && typeof kp.sessionId === "string" && kp.sessionId) {
            knownPeers.set(kp.sessionId, typeof kp.lastSeenAt === "number" ? kp.lastSeenAt : now());
          }
        }
      }
      if (raw.queues && typeof raw.queues === "object") {
        for (const [sid, list] of Object.entries(raw.queues)) {
          if (queues.size >= MAX_OFFLINE_TARGETS) break;
          if (Array.isArray(list) && list.length > 0) {
            queues.set(sid, list.slice(0, MAX_QUEUE_PER_PEER));
            if (!knownPeers.has(sid)) knownPeers.set(sid, now());
          }
        }
      }
      if (raw.replyQueues && typeof raw.replyQueues === "object") {
        for (const [sid, list] of Object.entries(raw.replyQueues)) {
          if (replyQueues.size >= MAX_OFFLINE_TARGETS) break;
          if (Array.isArray(list) && list.length > 0) {
            replyQueues.set(sid, list.slice(0, MAX_QUEUE_PER_PEER));
            if (!knownPeers.has(sid)) knownPeers.set(sid, now());
          }
        }
      }
      if (Array.isArray(raw.seenMsgIds)) {
        for (const rec of raw.seenMsgIds) {
          if (rec && typeof rec.msg_id === "string" && typeof rec.targetSessionId === "string") {
            seenMsgIds.set(rec.msg_id, rec);
          }
        }
      }
      if (Array.isArray(raw.replyRoutes)) {
        for (const r of raw.replyRoutes) {
          if (r && typeof r.msg_id === "string" && typeof r.senderSessionId === "string") {
            replyRoutes.set(r.msg_id, {
              senderSessionId: r.senderSessionId,
              targetSessionId: r.targetSessionId,
              ...(typeof r.project === "string" && r.project ? { project: r.project } : {}),
              createdAt: typeof r.createdAt === "number" ? r.createdAt : now(),
            });
          }
        }
      }
      if (Array.isArray(raw.supervisionRecords)) {
        for (const rec of raw.supervisionRecords) {
          if (supervisionRecords.size >= MAX_SUPERVISION_RECORDS) break;
          if (rec && typeof rec === "object" && typeof rec.cname === "string" && rec.cname.trim()) {
            const cname = rec.cname.trim();
            const project = typeof rec.project === "string" && rec.project.trim() ? rec.project.trim() : "default";
            supervisionRecords.set(`${project}::${cname}`, { ...rec, cname, project });
          }
        }
      }
      pruneOldRecords();
      log.info("coms_queue_loaded", {
        queueStorePath,
        queuedPeers: queues.size,
        seenCount: seenMsgIds.size,
        supervisionRecords: supervisionRecords.size,
      });
    } catch (err: any) {
      log.warn("coms_queue_load_failed", {
        queueStorePath,
        error: err?.message ?? String(err),
      });
    }
  }

  loadPersistedState();

  function formatPeer(card: ComsHubPeerCard, remoteCaller?: boolean): ComsHubPeerCard {
    const copy: ComsHubPeerCard = {
      ...card,
      ...(card.tasks_summary ? { tasks_summary: { ...card.tasks_summary } } : {}),
      ...(card.workload ? { workload: { ...card.workload } } : {}),
    };
    return remoteCaller ? redactComsPeerForRemote(copy) : copy;
  }

  function queryPeers(queryOpts: { project?: string; remoteCaller?: boolean; includeExplicit?: boolean } = {}): ComsHubPeerCard[] {
    const out: ComsHubPeerCard[] = [];
    for (const stored of peersBySession.values()) {
      if (!stored.card.online) continue;
      if (queryOpts.project && queryOpts.project !== "*" && stored.card.project !== queryOpts.project) {
        continue;
      }
      if (queryOpts.includeExplicit === false && stored.card.explicit) {
        continue;
      }
      out.push(formatPeer(stored.card, queryOpts.remoteCaller));
    }
    return out;
  }

  function resolveTargetSessionId(params: Record<string, unknown>, fallbackProject?: string): string | null {
    const directId = typeof params.targetSessionId === "string" ? params.targetSessionId.trim() : "";
    if (directId) return directId;

    const instanceId = typeof params.instanceId === "string" ? params.instanceId.trim() : "";
    if (instanceId) {
      for (const stored of peersBySession.values()) {
        if (stored.card.instance_id === instanceId) return stored.card.coms_session_id;
      }
      // Strict instance_id isolation: never fall back to name/project and hit a replacement peer.
      return null;
    }

    const ref =
      typeof params.target === "string"
        ? params.target.trim()
        : typeof params.name === "string"
          ? params.name.trim()
          : "";
    if (!ref) return null;

    if (peersBySession.has(ref)) return ref;

    const project = typeof params.project === "string" && params.project.trim()
      ? params.project.trim()
      : fallbackProject;

    // Prefer same-project live match first.
    if (project) {
      for (const stored of peersBySession.values()) {
        if (stored.card.online && stored.card.project === project && stored.card.name === ref) {
          return stored.card.coms_session_id;
        }
      }
    }
    // Fallback across projects if unambiguous or first online match.
    for (const stored of peersBySession.values()) {
      if (stored.card.online && stored.card.name === ref) {
        return stored.card.coms_session_id;
      }
    }
    return null;
  }

  function emitComsEvent(event: string, sessionId: string | undefined, payload: unknown): void {
    const ev = { domain: "coms" as const, event, sessionId, payload };
    hub.broadcastEvent(ev);
    hub.broadcastEventToPeers(ev);
  }

  async function flushQueuesForPeer(sessionId: string): Promise<void> {
    if (flushingSessions.has(sessionId)) return;
    if (!hub.isPeerConnected(sessionId)) return;
    flushingSessions.add(sessionId);
    try {
      // 1. Drain buffered outbound prompts in FIFO/priority order.
      // Always re-read `queues.get(sessionId)` across awaits so concurrent enqueues or clears
      // never lose items or delete newly-enqueued messages.
      while (hub.isPeerConnected(sessionId)) {
        const liveQueue = queues.get(sessionId);
        if (!liveQueue || liveQueue.length === 0) {
          queues.delete(sessionId);
          break;
        }
        const msg = liveQueue[0];
        try {
          const ack = await hub.invokePeerRpc<{ steered?: boolean }>(
            sessionId,
            "coms",
            "deliver",
            msg as unknown as Record<string, unknown>,
            15_000,
          );
          const current = queues.get(sessionId);
          if (current) {
            const idx = current.findIndex((m) => m.msg_id === msg.msg_id);
            if (idx !== -1) current.splice(idx, 1);
            if (current.length === 0) queues.delete(sessionId);
          }
          const seen = seenMsgIds.get(msg.msg_id);
          if (seen) {
            seen.status = ack?.steered ? "steered" : "delivered";
            seen.deliveredAt = now();
          }
          persistState();
          log.debug("coms_durable_msg_flushed", {
            msgId: msg.msg_id,
            targetSessionId: sessionId,
            remaining: queues.get(sessionId)?.length ?? 0,
          });
        } catch (err: any) {
          const code = err?.code;
          if (code === "peer_offline" || code === "timeout" || code === "method_not_found") {
            log.debug("coms_durable_flush_paused", {
              targetSessionId: sessionId,
              code,
              remaining: queues.get(sessionId)?.length ?? 0,
            });
            break;
          }
          // Non-transient delivery rejection (e.g. malformed) — drop by msg_id to avoid head-of-line poison pill.
          const current = queues.get(sessionId);
          if (current) {
            const idx = current.findIndex((m) => m.msg_id === msg.msg_id);
            if (idx !== -1) current.splice(idx, 1);
            if (current.length === 0) queues.delete(sessionId);
          }
          persistState();
          log.warn("coms_durable_msg_dropped", {
            msgId: msg.msg_id,
            targetSessionId: sessionId,
            error: err?.message ?? String(err),
          });
        }
      }

      // 2. Drain buffered replies in FIFO order.
      while (hub.isPeerConnected(sessionId)) {
        const liveReplies = replyQueues.get(sessionId);
        if (!liveReplies || liveReplies.length === 0) {
          replyQueues.delete(sessionId);
          break;
        }
        const rep = liveReplies[0];
        try {
          await hub.invokePeerRpc(
            sessionId,
            "coms",
            "reply",
            // Marked, so a peer that got the reply after the hub stopped waiting does not show it twice.
            { ...rep, buffered_offline: true } as unknown as Record<string, unknown>,
            15_000,
          );
          const current = replyQueues.get(sessionId);
          if (current) {
            const idx = current.findIndex((r) => r === rep || (r.msg_id === rep.msg_id && r.timestamp === rep.timestamp));
            if (idx !== -1) current.splice(idx, 1);
            if (current.length === 0) replyQueues.delete(sessionId);
          }
          deliveredReplyMsgIds.set(rep.msg_id, now());
          persistState();
        } catch (err: any) {
          const code = err?.code;
          if (code === "peer_offline" || code === "timeout" || code === "method_not_found") {
            break;
          }
          const current = replyQueues.get(sessionId);
          if (current) {
            const idx = current.findIndex((r) => r === rep || (r.msg_id === rep.msg_id && r.timestamp === rep.timestamp));
            if (idx !== -1) current.splice(idx, 1);
            if (current.length === 0) replyQueues.delete(sessionId);
          }
          persistState();
        }
      }
    } finally {
      flushingSessions.delete(sessionId);
    }
  }

  function getFallbackGraceRemainingMs(targetSessionId: string): number {
    if (hub.isPeerConnected(targetSessionId)) return Number.POSITIVE_INFINITY;
    if (sessionsConnectedSinceBoot.has(targetSessionId)) {
      const disconnectedAt = peerDisconnectedAt.get(targetSessionId);
      if (disconnectedAt === undefined) return replyFallbackGraceMs;
      return Math.max(0, replyFallbackGraceMs - (now() - disconnectedAt));
    }
    return Math.max(0, replyFallbackGraceMs - (now() - hubStartedAt));
  }

  function clearFallbackGraceTimer(targetSessionId: string): void {
    const t = fallbackGraceTimers.get(targetSessionId);
    if (t) {
      clearTimeout(t);
      fallbackGraceTimers.delete(targetSessionId);
    }
  }

  function findActiveLocalOrchestrator(project: string, excludeSessionId?: string): string | null {
    for (const stored of peersBySession.values()) {
      const c = stored.card;
      if (
        c.online &&
        c.project === project &&
        c.coms_session_id !== excludeSessionId &&
        !c.supervised &&
        c.remote !== true &&
        hub.isPeerConnected(c.coms_session_id)
      ) {
        return c.coms_session_id;
      }
    }
    return null;
  }

  async function drainOrphanRepliesForTarget(deadTargetId: string, preferredOrchestratorSid?: string): Promise<void> {
    if (hub.isPeerConnected(deadTargetId)) return;
    if (getFallbackGraceRemainingMs(deadTargetId) > 0) return;
    if (flushingSessions.has(deadTargetId)) return;
    const initial = replyQueues.get(deadTargetId);
    if (!initial || initial.length === 0) return;

    flushingSessions.add(deadTargetId);
    try {
      const attemptedIds = new Set<string>();
      while (!hub.isPeerConnected(deadTargetId)) {
        const liveList = replyQueues.get(deadTargetId);
        if (!liveList || liveList.length === 0) {
          replyQueues.delete(deadTargetId);
          break;
        }
        const rep = liveList.find((r) => !attemptedIds.has(r.msg_id));
        if (!rep) break;
        attemptedIds.add(rep.msg_id);

        if (deliveredReplyMsgIds.has(rep.msg_id)) {
          const idx = liveList.indexOf(rep);
          if (idx !== -1) liveList.splice(idx, 1);
          if (liveList.length === 0) replyQueues.delete(deadTargetId);
          persistState();
          continue;
        }
        if (!rep.project || inFlightReplyDeliveries.has(rep.msg_id)) continue;

        const targetOrch =
          preferredOrchestratorSid &&
          preferredOrchestratorSid !== rep.sender_session &&
          hub.isPeerConnected(preferredOrchestratorSid) &&
          peersBySession.get(preferredOrchestratorSid)?.card.project === rep.project
            ? preferredOrchestratorSid
            : findActiveLocalOrchestrator(rep.project, rep.sender_session);
        if (!targetOrch) continue;

        inFlightReplyDeliveries.add(rep.msg_id);
        try {
          await hub.invokePeerRpc(
            targetOrch,
            "coms",
            "reply",
            {
              ...rep,
              targetSessionId: targetOrch,
              buffered_offline: true,
              fallback_delivery: true,
              original_target_session: deadTargetId,
            } as unknown as Record<string, unknown>,
            15_000,
          );
          deliveredReplyMsgIds.set(rep.msg_id, now());
          const current = replyQueues.get(deadTargetId);
          if (current) {
            const idx = current.findIndex((r) => r === rep || r.msg_id === rep.msg_id);
            if (idx !== -1) current.splice(idx, 1);
            if (current.length === 0) replyQueues.delete(deadTargetId);
          }
          persistState();
          log.info("coms_orphan_reply_delivered_to_project_orchestrator", {
            msgId: rep.msg_id,
            project: rep.project,
            originalTargetSessionId: deadTargetId,
            deliveredToSessionId: targetOrch,
          });
        } catch (err: any) {
          log.debug("coms_orphan_reply_fallback_deferred", {
            msgId: rep.msg_id,
            originalTargetSessionId: deadTargetId,
            targetOrch,
            error: err?.message ?? String(err),
          });
        } finally {
          inFlightReplyDeliveries.delete(rep.msg_id);
        }
      }
    } finally {
      flushingSessions.delete(deadTargetId);
    }
  }

  function scheduleFallbackGraceDrain(targetSessionId: string): void {
    if (fallbackGraceTimers.has(targetSessionId)) return;
    const remainingMs = getFallbackGraceRemainingMs(targetSessionId);
    if (!Number.isFinite(remainingMs)) return;
    const delayMs = Math.max(10, remainingMs + 5);
    const timer = setTimeout(() => {
      fallbackGraceTimers.delete(targetSessionId);
      if (getFallbackGraceRemainingMs(targetSessionId) > 0) {
        scheduleFallbackGraceDrain(targetSessionId);
        return;
      }
      void drainOrphanRepliesForTarget(targetSessionId);
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    fallbackGraceTimers.set(targetSessionId, timer);
  }

  function enqueueDurableMessage(msg: QueuedComsMessage): number {
    pruneOldRecords();
    if (!knownPeers.has(msg.targetSessionId) && !peersBySession.has(msg.targetSessionId)) {
      throw makeRpcError(
        "unknown_target",
        `Cannot queue message for unknown peer session "${msg.targetSessionId}"`,
      );
    }
    if (!queues.has(msg.targetSessionId) && queues.size >= MAX_OFFLINE_TARGETS) {
      throw makeRpcError(
        "offline_targets_limit",
        `Offline target queue limit reached (${MAX_OFFLINE_TARGETS})`,
      );
    }
    const prevQueue = queues.get(msg.targetSessionId);
    const existing = prevQueue ?? [];
    if (existing.length >= MAX_QUEUE_PER_PEER) {
      throw makeRpcError("queue_full", `Durable queue for "${msg.targetSessionId}" is full (${MAX_QUEUE_PER_PEER})`);
    }
    const prevSeen = seenMsgIds.get(msg.msg_id);
    const next = insertByPriority(existing, msg);
    queues.set(msg.targetSessionId, next);
    seenMsgIds.set(msg.msg_id, {
      msg_id: msg.msg_id,
      targetSessionId: msg.targetSessionId,
      status: "queued",
      acceptedAt: now(),
    });
    if (!persistState()) {
      if (prevQueue) queues.set(msg.targetSessionId, prevQueue);
      else queues.delete(msg.targetSessionId);
      if (prevSeen) seenMsgIds.set(msg.msg_id, prevSeen);
      else seenMsgIds.delete(msg.msg_id);
      throw makeRpcError("persist_failed", "Failed to persist durable COMS queue state");
    }
    return next.length;
  }

  async function handleComsSend(
    ctx: WsHubRpcContext,
    params: Record<string, unknown>,
    callerProject?: string,
  ): Promise<Record<string, unknown>> {
    const senderSession = requirePeerCaller(ctx, "coms.send");
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    if (!prompt && params.prompt !== "") {
      throw makeRpcError("invalid_params", "coms.send requires string prompt");
    }

    const targetSessionId = resolveTargetSessionId(params, callerProject);
    if (!targetSessionId) {
      throw makeRpcError(
        "peer_not_found",
        `No live peer matching "${String(params.target ?? params.targetSessionId ?? "")}"`,
      );
    }

    const msgId =
      typeof params.msg_id === "string" && params.msg_id.trim()
        ? params.msg_id.trim()
        : `msg-${crypto.randomUUID()}`;

    // Idempotent msg_id deduplication across reconnects & daemon restarts.
    const prior = seenMsgIds.get(msgId);
    if (prior && prior.targetSessionId === targetSessionId) {
      log.debug("coms_send_deduplicated", { msgId, targetSessionId, status: prior.status });
      return {
        ok: true,
        msg_id: msgId,
        deduplicated: true,
        delivery: prior.status,
        targetSessionId,
      };
    }

    const senderCard = peersBySession.get(senderSession)?.card;
    const senderName =
      senderCard?.name ||
      (typeof params.sender_name === "string" && params.sender_name.trim()) ||
      senderSession;
    const senderCwd =
      senderCard?.cwd ??
      (typeof params.sender_cwd === "string" ? params.sender_cwd : "");
    const senderEndpoint = `${WS_HUB_COMS_ENDPOINT_PREFIX}${senderSession}`;
    const hops = typeof params.hops === "number" && Number.isInteger(params.hops) && params.hops >= 0 ? params.hops : 0;
    const origin: "user" | "peer" = params.origin === "user" ? "user" : "peer";
    const nowIsoStr = new Date(now()).toISOString();

    const queuedMsg: QueuedComsMessage = {
      msg_id: msgId,
      targetSessionId,
      sender_session: senderSession,
      sender_name: senderName,
      sender_cwd: senderCwd,
      sender_endpoint: senderEndpoint,
      hops,
      prompt,
      ...(params.conversation_id !== undefined ? { conversation_id: (params.conversation_id as string | null) ?? null } : {}),
      ...(params.response_schema !== undefined ? { response_schema: (params.response_schema as object | null) ?? null } : {}),
      ...(Array.isArray(params.tasks) ? { tasks: params.tasks as Array<{ subject: string; description: string }> } : {}),
      ...(params.priority === true ? { priority: true } : {}),
      ...(params.steer === true ? { steer: true } : {}),
      origin,
      queued_at: nowIsoStr,
      timestamp: typeof params.timestamp === "string" && params.timestamp ? params.timestamp : nowIsoStr,
    };

    const routeProject =
      peersBySession.get(senderSession)?.card.project ||
      peersBySession.get(targetSessionId)?.card.project ||
      callerProject ||
      undefined;
    replyRoutes.set(msgId, {
      senderSessionId: senderSession,
      targetSessionId,
      ...(routeProject ? { project: routeProject } : {}),
      createdAt: now(),
    });

    const queueIfOffline = params.queueIfOffline !== false;

    if (hub.isPeerConnected(targetSessionId)) {
      try {
        const ack = await hub.invokePeerRpc<{ ok?: boolean; steered?: boolean; queue_depth?: number }>(
          targetSessionId,
          "coms",
          "deliver",
          queuedMsg as unknown as Record<string, unknown>,
          // Shorter than the sender's own 15 s limit, so "queued" reaches it and it doesn't send again.
          10_000,
        );
        const delivery = ack?.steered ? "steered" : "delivered";
        seenMsgIds.set(msgId, {
          msg_id: msgId,
          targetSessionId,
          status: delivery,
          acceptedAt: now(),
          deliveredAt: now(),
        });
        persistState();
        return {
          ok: true,
          msg_id: msgId,
          deduplicated: false,
          delivery,
          targetSessionId,
          ack: ack ?? { ok: true },
        };
      } catch (err: any) {
        if ((err?.code === "peer_offline" || err?.code === "timeout") && queueIfOffline) {
          const queuedDepth = enqueueDurableMessage(queuedMsg);
          log.info("coms_send_buffered_after_disconnect", { msgId, targetSessionId, queuedDepth });
          return {
            ok: true,
            msg_id: msgId,
            deduplicated: false,
            delivery: "queued",
            queuedDepth,
            targetSessionId,
          };
        }
        throw err;
      }
    }

    if (!queueIfOffline) {
      throw makeRpcError("peer_offline", `Peer session "${targetSessionId}" is offline`);
    }

    const queuedDepth = enqueueDurableMessage(queuedMsg);
    log.debug("coms_send_queued_offline", { msgId, targetSessionId, queuedDepth, priority: Boolean(queuedMsg.priority) });
    return {
      ok: true,
      msg_id: msgId,
      deduplicated: false,
      delivery: "queued",
      queuedDepth,
      targetSessionId,
    };
  }

  function handleHubQueueManage(
    targetSessionId: string,
    senderSession: string,
    params: Record<string, unknown>,
  ): { affected: number; error: string | null; preview?: unknown } {
    pruneOldRecords();
    const action = typeof params.action === "string" ? params.action : "";
    const list = queues.get(targetSessionId) ?? [];
    const targetName = peersBySession.get(targetSessionId)?.card.name ?? targetSessionId;

    if (action === "inspect") {
      const owned = list.filter((m) => m.sender_session === senderSession);
      const nowMs = now();
      const previewId = `hub-preview-${crypto.randomBytes(6).toString("hex")}`;
      const items = owned.map((m, idx) => ({
        id: m.msg_id,
        sender: m.sender_name,
        target: targetName,
        queuedAt: m.queued_at,
        ageMs: Math.max(0, nowMs - Date.parse(m.queued_at || new Date(nowMs).toISOString())),
        position: idx + 1,
        deliveryState: "queued" as const,
      }));
      queuePreviews.set(previewId, {
        previewId,
        targetSessionId,
        senderSession,
        itemIds: owned.map((m) => m.msg_id),
        createdAt: nowMs,
      });
      return {
        affected: 0,
        error: null,
        preview: {
          outcome: "supported",
          provider: "local",
          previewId,
          createdAt: nowMs,
          items,
        },
      };
    }

    if (action === "delete") {
      const targetMsgId = typeof params.target_msg_id === "string" ? params.target_msg_id : "";
      const previewId = typeof params.preview_id === "string" ? params.preview_id : "";
      if (!previewId) return { affected: 0, error: "preview_required" };
      const pv = queuePreviews.get(previewId);
      if (!pv || pv.senderSession !== senderSession || pv.targetSessionId !== targetSessionId || !pv.itemIds.includes(targetMsgId)) {
        return { affected: 0, error: "invalid_preview" };
      }
      const idx = list.findIndex((m) => m.msg_id === targetMsgId);
      if (idx === -1) return { affected: 0, error: "not_found" };
      if (list[idx].sender_session !== senderSession) return { affected: 0, error: "not_owned" };
      list.splice(idx, 1);
      if (list.length === 0) queues.delete(targetSessionId);
      queuePreviews.delete(previewId);
      persistState();
      return { affected: 1, error: null };
    }

    if (action === "edit") {
      const targetMsgId = typeof params.target_msg_id === "string" ? params.target_msg_id : "";
      const newContent = typeof params.new_content === "string" ? params.new_content : null;
      if (!targetMsgId || newContent === null) return { affected: 0, error: "invalid_params" };
      const msg = list.find((m) => m.msg_id === targetMsgId);
      if (!msg) return { affected: 0, error: "not_found" };
      if (msg.sender_session !== senderSession) return { affected: 0, error: "not_owned" };
      msg.prompt = newContent;
      persistState();
      return { affected: 1, error: null };
    }

    if (action === "clear") {
      const previewId = typeof params.preview_id === "string" ? params.preview_id : "";
      if (!previewId) return { affected: 0, error: "preview_required" };
      const pv = queuePreviews.get(previewId);
      if (!pv || pv.senderSession !== senderSession || pv.targetSessionId !== targetSessionId) {
        return { affected: 0, error: "invalid_preview" };
      }
      const allowSet = new Set(pv.itemIds);
      let affected = 0;
      const kept: QueuedComsMessage[] = [];
      for (const m of list) {
        if (m.sender_session === senderSession && allowSet.has(m.msg_id)) {
          affected++;
        } else {
          kept.push(m);
        }
      }
      if (kept.length === 0) queues.delete(targetSessionId);
      else queues.set(targetSessionId, kept);
      queuePreviews.delete(previewId);
      persistState();
      return { affected, error: null };
    }

    if (action === "prioritize") {
      const targetMsgId = typeof params.target_msg_id === "string" ? params.target_msg_id : "";
      const idx = list.findIndex((m) => m.msg_id === targetMsgId);
      if (idx === -1) return { affected: 0, error: "not_found" };
      if (list[idx].sender_session !== senderSession) return { affected: 0, error: "not_owned" };
      const [item] = list.splice(idx, 1);
      item.priority = true;
      list.unshift(item);
      queues.set(targetSessionId, list);
      persistState();
      return { affected: 1, error: null };
    }

    return { affected: 0, error: `unknown_action:${action}` };
  }

  async function executeShutdownRequest(
    params: Record<string, unknown>,
    callerSessionId?: string,
  ): Promise<{ ok: boolean; busy: boolean; alreadyShuttingDown: boolean; targetSessionId: string }> {
    const targetSessionId = resolveTargetSessionId(params);
    if (!targetSessionId) {
      throw makeRpcError("peer_not_found", "No matching live peer for shutdown");
    }
    const stored = peersBySession.get(targetSessionId);
    const providedToken =
      typeof params.shutdown_token === "string"
        ? params.shutdown_token
        : typeof params.shutdownToken === "string"
          ? params.shutdownToken
          : undefined;

    if (stored?.shutdownTokenHash) {
      if (!providedToken) {
        throw makeRpcError("unauthorized", "shutdown_token required for supervised peer");
      }
      const providedHash = sha256Digest(providedToken);
      if (
        providedHash.length !== stored.shutdownTokenHash.length ||
        !crypto.timingSafeEqual(providedHash, stored.shutdownTokenHash)
      ) {
        throw makeRpcError("unauthorized", "Invalid shutdown_token");
      }
    }

    const timeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? Math.min(params.timeoutMs, 10_000)
        : 2_000;

    const ack = await hub.invokePeerRpc<{ ok?: boolean; busy?: boolean; alreadyShuttingDown?: boolean; already_shutting_down?: boolean }>(
      targetSessionId,
      "coms",
      "shutdown",
      {
        msg_id: typeof params.msg_id === "string" ? params.msg_id : `shutdown-${crypto.randomUUID()}`,
        sender_session:
          (typeof params.sender_session === "string" && params.sender_session) ||
          (typeof params.senderSession === "string" && params.senderSession) ||
          callerSessionId ||
          "supervisor",
        reason: typeof params.reason === "string" && params.reason ? params.reason : "supervisor_stop",
        ...(providedToken ? { shutdown_token: providedToken } : {}),
        timestamp: new Date(now()).toISOString(),
      },
      timeoutMs,
    );

    return {
      ok: ack?.ok !== false,
      busy: ack?.busy === true,
      alreadyShuttingDown: ack?.alreadyShuttingDown === true || ack?.already_shutting_down === true,
      targetSessionId,
    };
  }

  // ── Spawn slots, waitlists, autostart leases & supervision state (#1934) ──

  function normalizeSlotMachine(raw: unknown): string {
    const cleaned = sanitizeCoordinationText(raw, 64);
    if (!cleaned || cleaned.toLowerCase() === "local") return "local";
    return cleaned;
  }

  function resolveActivePeerMachine(peer: Pick<ActiveSupervisedPeer, "machine" | "remote">): string {
    if (peer.remote === true && typeof peer.machine === "string" && peer.machine.trim()) {
      const m = peer.machine.trim();
      // A connected machine outside of the pool starts its peers itself, as "local" ones.
      return m.toLowerCase() === "local" || !readPoolConfig().machines.some(({ alias }) => alias === m) ? "local" : m;
    }
    return "local";
  }

  function computeActiveSupervisedPeers(): ActiveSupervisedPeer[] {
    const liveRows = Array.from(peersBySession.values())
      .filter((s) => s.card.online)
      .map((s) => ({
        project: s.card.project,
        name: s.card.name,
        pid: s.card.pid > 0 ? s.card.pid : null,
        hostPid: typeof s.card.host_pid === "number" && s.card.host_pid > 0 ? s.card.host_pid : null,
        container: typeof s.card.container === "string" && s.card.container.trim() ? s.card.container.trim() : null,
        piSessionId: typeof s.card.pi_session_id === "string" && s.card.pi_session_id.trim() ? s.card.pi_session_id.trim() : null,
        machine: s.card.remote === true && typeof s.card.machine === "string" && s.card.machine.trim() ? s.card.machine.trim() : "local",
        remote: s.card.remote === true,
      }));
    const active = listActiveSupervisedPeers(Array.from(supervisionRecords.values()), liveRows, {
      isSupervisorAlive,
    });
    const byKey = new Map<string, ActiveSupervisedPeer>(
      active.map((p) => [`${p.project}::${p.name}`, p]),
    );
    for (const stored of peersBySession.values()) {
      const c = stored.card;
      if (!c.online) continue;
      if (!c.supervised && !(typeof c.container === "string" && c.container.trim())) continue;
      const key = `${c.project}::${c.name}`;
      if (!byKey.has(key)) {
        const isRemote = c.remote === true;
        const machine = isRemote && typeof c.machine === "string" && c.machine.trim() ? c.machine.trim() : "local";
        byKey.set(key, {
          name: c.name,
          project: c.project,
          pid: typeof c.host_pid === "number" && c.host_pid > 0 ? c.host_pid : (c.pid > 0 ? c.pid : null),
          container: typeof c.container === "string" && c.container.trim() ? c.container.trim() : null,
          machine,
          ...(isRemote ? { remote: true } : {}),
        });
      }
    }
    return [...byKey.values()].sort((a, b) =>
      a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project),
    );
  }

  function slotIdentityKey(machine: string, project: string, name: string): string {
    return `${normalizeSlotMachine(machine)}::${project}::${name}`;
  }

  function computeActivePeersByMachine(
    activeSupervised: readonly ActiveSupervisedPeer[],
    activeSlots: readonly ComsSpawnSlotRecord[],
  ): Record<string, number> {
    const byMachine = new Map<string, Set<string>>();
    const addKey = (machine: string, key: string) => {
      let set = byMachine.get(machine);
      if (!set) {
        set = new Set<string>();
        byMachine.set(machine, set);
      }
      set.add(key);
    };

    for (const p of activeSupervised) {
      addKey(resolveActivePeerMachine(p), `${p.project}::${p.name}`);
    }
    for (const s of activeSlots) {
      addKey(normalizeSlotMachine(s.machine), `${s.project}::${s.name}`);
    }

    const counts: Record<string, number> = { local: byMachine.get("local")?.size ?? 0 };
    for (const [m, set] of byMachine) {
      if (m !== "local") counts[m] = set.size;
    }
    return counts;
  }

  function getActiveSpawnSlots(activeMachineKeys: ReadonlySet<string>): ComsSpawnSlotRecord[] {
    const byKey = new Map<string, ComsSpawnSlotRecord>();
    for (const slot of spawnSlots.values()) {
      const key = slotIdentityKey(slot.machine, slot.project, slot.name);
      if (activeMachineKeys.has(key)) continue;
      if (!byKey.has(key)) byKey.set(key, { ...slot });
    }
    return [...byKey.values()];
  }

  function emitSlotReleased(reason: string): void {
    const activeSupervised = computeActiveSupervisedPeers();
    const activeMachineKeys = new Set(
      activeSupervised.map((p) => slotIdentityKey(resolveActivePeerMachine(p), p.project, p.name)),
    );
    const activeSlots = getActiveSpawnSlots(activeMachineKeys);
    emitComsEvent("coms.slot.released", undefined, {
      reason,
      activeSupervisedPeers: activeSupervised.length + activeSlots.length,
      spawnWaiters: spawnWaiters.size,
      waitingForSlot: spawnWaiters.size > 0,
    });
  }

  function emitWaiterUpdated(reason: string): void {
    emitComsEvent("coms.waiter.updated", undefined, {
      reason,
      spawnWaiters: spawnWaiters.size,
      waitingForSlot: spawnWaiters.size > 0,
    });
  }

  function pruneCoordinationState(pruneOpts: { emitSlotReleased?: boolean } = {}): {
    activeSupervised: ActiveSupervisedPeer[];
    activeKeys: Set<string>;
  } {
    const currentNow = now();
    const activeSupervised = computeActiveSupervisedPeers();
    // Qualify active keys by target machine so same-named spawns on different machines never collide (#1970).
    const activeKeys = new Set(
      activeSupervised.map((p) => slotIdentityKey(resolveActivePeerMachine(p), p.project, p.name)),
    );

    let freedSlots = 0;
    for (const [token, slot] of spawnSlots) {
      const key = slotIdentityKey(slot.machine, slot.project, slot.name);
      if (activeKeys.has(key)) {
        spawnSlots.delete(token);
        continue;
      }
      const expired = slot.expiresAt <= currentNow;
      const deadLocalOwner =
        !slot.ownerSessionId &&
        typeof slot.ownerPid === "number" &&
        slot.ownerPid > 0 &&
        !isPidAlive(slot.ownerPid);
      if (expired || deadLocalOwner) {
        spawnSlots.delete(token);
        freedSlots++;
      }
    }

    let prunedWaiters = 0;
    for (const [token, waiter] of spawnWaiters) {
      const expired = waiter.expiresAt <= currentNow;
      const deadLocalOwner =
        !waiter.ownerSessionId &&
        typeof waiter.ownerPid === "number" &&
        waiter.ownerPid > 0 &&
        !isPidAlive(waiter.ownerPid);
      if (expired || deadLocalOwner) {
        spawnWaiters.delete(token);
        prunedWaiters++;
      }
    }

    for (const [project, lease] of autostartLeases) {
      const expired = lease.expiresAt <= currentNow;
      const deadLocalOwner =
        !lease.ownerSessionId &&
        typeof lease.ownerPid === "number" &&
        lease.ownerPid > 0 &&
        !isPidAlive(lease.ownerPid);
      if (expired || deadLocalOwner) {
        autostartLeases.delete(project);
      }
    }

    if (freedSlots > 0 && pruneOpts.emitSlotReleased !== false) {
      emitSlotReleased("slot_expired");
    }
    if (prunedWaiters > 0) {
      emitWaiterUpdated("waiter_pruned");
    }
    return { activeSupervised, activeKeys };
  }

  function querySupervisionRecords(queryOpts: { project?: string; remoteCaller?: boolean } = {}): ComsSupervisionRecord[] {
    const out: ComsSupervisionRecord[] = [];
    for (const rec of supervisionRecords.values()) {
      if (queryOpts.project && queryOpts.project !== "*" && rec.project !== queryOpts.project) continue;
      const copy: ComsSupervisionRecord = {
        ...rec,
        ...(rec.resources ? { resources: { ...rec.resources } } : {}),
      };
      out.push(queryOpts.remoteCaller ? redactSupervisionRecordForRemote(copy) : copy);
    }
    return out;
  }

  function readPoolConfig(): ComsPoolConfig {
    if (opts.getPoolConfig) return opts.getPoolConfig();
    let localMax = 5;
    try {
      const rawMax = Number(getSetting(process.cwd(), "coms_max_concurrent_peers"));
      if (Number.isInteger(rawMax) && rawMax >= 0) localMax = rawMax;
    } catch { /* default 5 */ }
    let remoteMachinesEnabled = false;
    try {
      remoteMachinesEnabled = isRemoteMachinesEnabled(process.cwd());
    } catch { /* default false */ }
    let machines: RemoteMachineRecord[] = [];
    try {
      const normalized = normalizeRemoteMachinesList(getSetting(process.cwd(), "remote_machines"), { mode: "lenient" });
      if (normalized.ok) machines = normalized.value;
    } catch { /* default [] */ }
    let placementPreference: PeerPlacementPreference = "local";
    try {
      placementPreference = normalizePeerPlacementPreference(
        getSetting(process.cwd(), "coms_peer_placement_preference"),
      );
    } catch { /* default "local" */ }
    return { localMax, remoteMachinesEnabled, machines, placementPreference };
  }

  function buildPoolCapacity(
    activePeersByMachine: Readonly<Record<string, number>>,
    poolCfg?: ComsPoolConfig,
  ): PeerPoolCapacityBreakdown {
    const cfg = poolCfg ?? readPoolConfig();
    return computePeerPoolCapacity({
      localActive: activePeersByMachine.local ?? 0,
      localMax: cfg.localMax,
      remoteMachinesEnabled: cfg.remoteMachinesEnabled,
      machines: cfg.machines,
      remoteActiveByAlias: activePeersByMachine,
      placementPreference: cfg.placementPreference,
    });
  }

  function getActivePeersByMachine(): Readonly<Record<string, number>> {
    const { activeSupervised, activeKeys } = pruneCoordinationState({ emitSlotReleased: true });
    const activeSlots = getActiveSpawnSlots(activeKeys);
    return computeActivePeersByMachine(activeSupervised, activeSlots);
  }

  function getPoolCapacity(): PeerPoolCapacityBreakdown {
    return buildPoolCapacity(getActivePeersByMachine());
  }

  function buildCoordinationSnapshot(queryOpts: {
    project?: string;
    remoteCaller?: boolean;
    includeExplicit?: boolean;
  } = {}): ComsCoordinationSnapshot {
    const { activeSupervised, activeKeys } = pruneCoordinationState({ emitSlotReleased: true });
    const rawSlots = getActiveSpawnSlots(activeKeys);
    const rawWaiters = Array.from(spawnWaiters.values()).map((w) => ({
      ...w,
      pending: w.pending.map((item) => ({ ...item })),
    }));
    const slots = queryOpts.remoteCaller ? rawSlots.map(redactSpawnSlotForRemote) : rawSlots;
    const waiters = queryOpts.remoteCaller ? rawWaiters.map(redactSpawnWaiterForRemote) : rawWaiters;
    const peers = queryPeers(queryOpts);
    const records = querySupervisionRecords({
      project: queryOpts.project,
      remoteCaller: queryOpts.remoteCaller,
    });
    const activePeersByMachine = computeActivePeersByMachine(activeSupervised, rawSlots);
    const poolCapacity = buildPoolCapacity(activePeersByMachine);
    return {
      peers,
      activeSupervisedPeers: activeSupervised.length + rawSlots.length,
      activeLocalSupervisedPeers: activePeersByMachine.local ?? 0,
      activePeersByMachine,
      poolCapacity,
      spawnSlots: slots,
      spawnWaiters: waiters.length,
      waitingForSlot: waiters.length > 0,
      waiters,
      supervisionRecords: records,
    };
  }

  function reserveSpawnSlot(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
  ):
    | {
        ok: true;
        allowed: true;
        machine: string;
        spilledOver?: boolean;
        slot: ComsSpawnSlotRecord | null;
        activeCount: number;
        maxPeers: number;
        poolCapacity: PeerPoolCapacityBreakdown;
        alreadyActive?: boolean;
      }
    | {
        ok: false;
        allowed: false;
        machine: string;
        activeCount: number;
        maxPeers: number;
        activePeers: Array<{ name: string; project: string }>;
        poolCapacity: PeerPoolCapacityBreakdown;
        message: string;
      } {
    const { activeSupervised, activeKeys } = pruneCoordinationState({ emitSlotReleased: true });
    const activeSlots = getActiveSpawnSlots(activeKeys);
    const project = sanitizeCoordinationText(params.project, 128) || "default";
    const token = sanitizeCoordinationText(params.token, 128) || `slot-${crypto.randomUUID()}`;
    const rawName = sanitizeCoordinationText(params.name, 64);
    const name = rawName || `pending-${token.slice(0, 8)}`;
    const ttlMs = clampTtl(params.ttlMs, MIN_SPAWN_SLOT_TTL_MS, MAX_SPAWN_SLOT_TTL_MS, DEFAULT_SPAWN_SLOT_TTL_MS);
    const ownerPid =
      typeof params.ownerPid === "number" && Number.isInteger(params.ownerPid) && params.ownerPid > 0
        ? params.ownerPid
        : null;
    const currentNow = now();
    const targetKey = `${project}::${name}`;
    const poolCfg = readPoolConfig();

    const buildOccupancyForMachine = (targetMachine: string): Map<string, { name: string; project: string }> => {
      const combined = new Map<string, { name: string; project: string }>();
      for (const p of activeSupervised) {
        if (resolveActivePeerMachine(p) !== targetMachine) continue;
        combined.set(`${p.project}::${p.name}`, { name: p.name, project: p.project });
      }
      for (const s of activeSlots) {
        if (normalizeSlotMachine(s.machine) !== targetMachine) continue;
        const k = `${s.project}::${s.name}`;
        if (!combined.has(k)) combined.set(k, { name: s.name, project: s.project });
      }
      return combined;
    };

    const commitSlotOnMachine = (
      targetMachine: string,
      maxPeers: number,
      combined: Map<string, { name: string; project: string }>,
      spilledOver?: boolean,
    ) => {
      const slot: ComsSpawnSlotRecord = {
        token,
        name,
        project,
        machine: targetMachine,
        ownerSessionId: callerSessionId ?? null,
        ownerPid,
        createdAt: new Date(currentNow).toISOString(),
        expiresAt: currentNow + ttlMs,
      };
      spawnSlots.set(token, slot);
      scheduleSlotExpiryTimer();
      const activeCount = combined.has(targetKey) ? combined.size : combined.size + 1;
      const updatedSlots = getActiveSpawnSlots(activeKeys);
      const updatedByMachine = computeActivePeersByMachine(activeSupervised, updatedSlots);
      const poolCapacity = buildPoolCapacity(updatedByMachine, poolCfg);
      emitComsEvent("coms.slot.reserved", callerSessionId ?? undefined, {
        slot: { ...slot },
        machine: targetMachine,
        activeSupervisedPeers: activeSupervised.length + updatedSlots.length,
      });
      log.debug("coms_spawn_slot_reserved", {
        token,
        name,
        project,
        machine: targetMachine,
        activeCount,
        maxPeers,
        ttlMs,
        ...(spilledOver !== undefined ? { spilledOver } : {}),
      });
      return {
        ok: true as const,
        allowed: true as const,
        machine: targetMachine,
        ...(spilledOver !== undefined ? { spilledOver } : {}),
        slot: { ...slot },
        activeCount,
        maxPeers,
        poolCapacity,
      };
    };

    // Authoritative hub-side mechanical placement & bidirectional spillover (#1970).
    if (params.autoPlace === true) {
      const activeByMachine = computeActivePeersByMachine(activeSupervised, activeSlots);
      const excludeSet = new Set<string>(
        Array.isArray(params.excludeMachines)
          ? params.excludeMachines
              .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
              .map((m) => normalizeSlotMachine(m))
          : [],
      );
      const candidates = buildOrderedSpawnCandidates({
        localMax: poolCfg.localMax,
        remoteMachinesEnabled: poolCfg.remoteMachinesEnabled,
        machines: poolCfg.machines,
        remoteActiveByAlias: activeByMachine,
        placementPreference: poolCfg.placementPreference,
      }).filter((c) => !excludeSet.has(c.machine));

      for (const candidate of candidates) {
        const combined = buildOccupancyForMachine(candidate.machine);
        const spilledOver =
          (candidate.target === "local" && poolCfg.placementPreference === "remote" && poolCfg.remoteMachinesEnabled && poolCfg.machines.some((m) => m.enabled)) ||
          (candidate.target === "remote" && poolCfg.placementPreference === "local");
        if (candidate.target === "local" && candidate.maxPeers === 0) {
          const poolCapacity = buildPoolCapacity(activeByMachine, poolCfg);
          log.debug("coms_spawn_slot_autoplace_unlimited_local", { name, project, spilledOver });
          return {
            ok: true,
            allowed: true,
            machine: "local",
            spilledOver,
            slot: null,
            activeCount: combined.size,
            maxPeers: 0,
            poolCapacity,
          };
        }
        if (candidate.maxPeers === 0 || combined.size < candidate.maxPeers) {
          return commitSlotOnMachine(candidate.machine, candidate.maxPeers, combined, spilledOver);
        }
      }

      const poolCapacity = buildPoolCapacity(activeByMachine, poolCfg);
      const targetLabel = rawName || "peer";
      const hasEnabledRemotes = poolCfg.remoteMachinesEnabled && poolCfg.machines.some((m) => m.enabled);
      let message: string;
      let activePeers: Array<{ name: string; project: string }> = [];
      if (!hasEnabledRemotes) {
        const localOcc = buildOccupancyForMachine("local");
        activePeers = [...localOcc.values()];
        const activeLabels = activePeers
          .sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)))
          .map((p) => (p.project === project ? p.name : `${p.name}·${p.project}`))
          .join(", ");
        message = `Cannot spawn peer "${targetLabel}": concurrent supervised peer limit reached (${localOcc.size}/${poolCfg.localMax} active: ${activeLabels}). Stop a peer with coms_peer_kill or raise coms_max_concurrent_peers (set to 0 for unlimited).`;
      } else {
        const allOcc = new Map<string, { name: string; project: string }>();
        for (const c of candidates) {
          for (const [k, v] of buildOccupancyForMachine(c.machine)) allOcc.set(k, v);
        }
        activePeers = [...allOcc.values()];
        const breakdown = formatPoolCapacityBreakdown(poolCapacity, true);
        message = `Cannot spawn peer "${targetLabel}": concurrent supervised peer limit reached (${breakdown}). Stop a peer with coms_peer_kill or raise coms_max_concurrent_peers / remote maxPeers.`;
      }
      log.debug("coms_spawn_slot_autoplace_full", {
        name: targetLabel,
        project,
        localActive: poolCapacity.local.active,
        localMax: poolCapacity.local.max,
        remoteActive: poolCapacity.remote.active,
        remoteMax: poolCapacity.remote.max,
        totalActive: poolCapacity.total.active,
        totalMax: poolCapacity.total.max,
        placementPreference: poolCapacity.placementPreference,
      });
      return {
        ok: false,
        allowed: false,
        machine: hasEnabledRemotes ? "any" : "local",
        activeCount: poolCapacity.total.active,
        maxPeers: poolCapacity.total.max,
        activePeers,
        poolCapacity,
        message,
      };
    }

    const machine = normalizeSlotMachine(params.machine);
    const maxConcurrentPeers =
      typeof params.maxConcurrentPeers === "number" &&
      Number.isInteger(params.maxConcurrentPeers) &&
      params.maxConcurrentPeers >= 0
        ? params.maxConcurrentPeers
        : 0;
    const targetMachineKey = slotIdentityKey(machine, project, name);
    const combined = buildOccupancyForMachine(machine);
    const currentPoolCapacity = buildPoolCapacity(computeActivePeersByMachine(activeSupervised, activeSlots), poolCfg);

    // Idempotent renewal of an existing slot by the same owner/token/machine (prevents slow Podman clones from timing out).
    const existingByToken = spawnSlots.get(token);
    if (
      existingByToken &&
      existingByToken.project === project &&
      existingByToken.name === name &&
      normalizeSlotMachine(existingByToken.machine) === machine &&
      (!existingByToken.ownerSessionId || existingByToken.ownerSessionId === (callerSessionId ?? null))
    ) {
      existingByToken.expiresAt = currentNow + ttlMs;
      if (ownerPid !== null) existingByToken.ownerPid = ownerPid;
      scheduleSlotExpiryTimer();
      return {
        ok: true,
        allowed: true,
        machine,
        slot: { ...existingByToken },
        activeCount: combined.size,
        maxPeers: maxConcurrentPeers,
        poolCapacity: currentPoolCapacity,
      };
    }

    // If this peer is already actively tracked on this target machine by supervision state and caller didn't ask for a cap rejection,
    // avoid stranding a redundant provisional slot (#1934).
    if (maxConcurrentPeers === 0 && activeKeys.has(targetMachineKey)) {
      return {
        ok: true,
        allowed: true,
        machine,
        alreadyActive: true,
        slot: {
          token,
          name,
          project,
          machine,
          ownerSessionId: callerSessionId ?? null,
          ownerPid,
          createdAt: new Date(currentNow).toISOString(),
          expiresAt: currentNow + ttlMs,
        },
        activeCount: combined.size,
        maxPeers: 0,
        poolCapacity: currentPoolCapacity,
      };
    }

    if (maxConcurrentPeers > 0 && combined.size >= maxConcurrentPeers) {
      const activeLabels = [...combined.values()]
        .sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)))
        .map((p) => (p.project === project ? p.name : `${p.name}·${p.project}`))
        .join(", ");
      const targetLabel = rawName || "peer";
      log.debug("coms_spawn_slot_cap_reached", {
        name: targetLabel,
        project,
        machine,
        activeCount: combined.size,
        maxPeers: maxConcurrentPeers,
      });
      const message =
        machine === "local"
          ? `Cannot spawn peer "${targetLabel}": concurrent supervised peer limit reached (${combined.size}/${maxConcurrentPeers} active: ${activeLabels}). Stop a peer with coms_peer_kill or raise coms_max_concurrent_peers (set to 0 for unlimited).`
          : `Cannot spawn peer "${targetLabel}": remote machine "${machine}" is at its maxPeers limit (${combined.size}/${maxConcurrentPeers} active: ${activeLabels}). Stop a remote peer on "${machine}" with coms_peer_kill or raise maxPeers.`;
      return {
        ok: false,
        allowed: false,
        machine,
        activeCount: combined.size,
        maxPeers: maxConcurrentPeers,
        activePeers: [...combined.values()],
        poolCapacity: currentPoolCapacity,
        message,
      };
    }

    return commitSlotOnMachine(machine, maxConcurrentPeers, combined);
  }

  function releaseSpawnSlot(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
    isLoopbackNonPeer = false,
  ): { ok: true; released: number } {
    const token = sanitizeCoordinationText(params.token, 128);
    const name = sanitizeCoordinationText(params.name, 64);
    const project = sanitizeCoordinationText(params.project, 128);
    let released = 0;

    const canReleaseSlot = (slot: ComsSpawnSlotRecord): boolean =>
      isLoopbackNonPeer ||
      !slot.ownerSessionId ||
      !callerSessionId ||
      slot.ownerSessionId === callerSessionId;

    if (token) {
      const slot = spawnSlots.get(token);
      if (slot) {
        if (!canReleaseSlot(slot)) {
          throw makeRpcError("unauthorized", "Cannot release another session's spawn slot");
        }
        spawnSlots.delete(token);
        released = 1;
      }
    } else if (name) {
      for (const [tok, slot] of spawnSlots) {
        if (slot.name === name && (!project || slot.project === project)) {
          if (!canReleaseSlot(slot)) continue;
          spawnSlots.delete(tok);
          released++;
        }
      }
    }

    if (released > 0) {
      scheduleSlotExpiryTimer();
      log.debug("coms_spawn_slot_released", { token: token || null, name: name || null, project: project || null, released });
      emitSlotReleased("slot_released");
    }
    return { ok: true, released };
  }

  function registerSpawnWaiter(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
  ): { ok: true; waiter: ComsSpawnWaiterRecord; spawnWaiters: number; waitingForSlot: boolean } {
    pruneCoordinationState({ emitSlotReleased: true });
    const token = sanitizeCoordinationText(params.token, 128) || `waiter-${crypto.randomUUID()}`;
    const existing = spawnWaiters.get(token);
    if (existing?.ownerSessionId && callerSessionId && existing.ownerSessionId !== callerSessionId) {
      throw makeRpcError("unauthorized", "Cannot modify another session's waitlist entry");
    }
    const rawPending = Array.isArray(params.pending) ? params.pending : [];
    const pending: PendingPeerWaitMetadata[] = [];
    for (const item of rawPending) {
      if (pending.length >= MAX_WAITER_PENDING_ITEMS) break;
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = sanitizeCoordinationText(rec.name, 48);
      if (!name) continue;
      const project = sanitizeCoordinationText(rec.project, 64);
      const cwd = sanitizeCoordinationText(rec.cwd, 200);
      const model = sanitizeCoordinationText(rec.model, 80);
      const machine = sanitizeCoordinationText(rec.machine, 64);
      pending.push({
        name,
        ...(project ? { project } : {}),
        ...(cwd ? { cwd } : {}),
        ...(model ? { model } : {}),
        ...(machine ? { machine } : {}),
      });
    }
    const ttlMs = clampTtl(params.ttlMs, MIN_WAITER_TTL_MS, MAX_WAITER_TTL_MS, DEFAULT_WAITER_TTL_MS);
    const ownerPid =
      typeof params.ownerPid === "number" && Number.isInteger(params.ownerPid) && params.ownerPid > 0
        ? params.ownerPid
        : null;
    const sessionId = sanitizeCoordinationText(params.sessionId, 128) || null;
    const currentNow = now();
    const waiter: ComsSpawnWaiterRecord = {
      token,
      ownerSessionId: callerSessionId ?? existing?.ownerSessionId ?? null,
      ...(sessionId ? { sessionId } : {}),
      ownerPid,
      createdAt: existing?.createdAt ?? new Date(currentNow).toISOString(),
      expiresAt: currentNow + ttlMs,
      pending,
    };
    spawnWaiters.set(token, waiter);
    emitWaiterUpdated("waiter_registered");
    log.debug("coms_spawn_waiter_registered", {
      token,
      pendingCount: pending.length,
      totalWaiters: spawnWaiters.size,
    });
    return {
      ok: true,
      waiter: { ...waiter, pending: waiter.pending.map((p) => ({ ...p })) },
      spawnWaiters: spawnWaiters.size,
      waitingForSlot: spawnWaiters.size > 0,
    };
  }

  function cancelSpawnWaiter(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
    isLoopbackNonPeer = false,
  ): { ok: true; removed: boolean; spawnWaiters: number; waitingForSlot: boolean } {
    const token = sanitizeCoordinationText(params.token, 128);
    if (!token) {
      return { ok: true, removed: false, spawnWaiters: spawnWaiters.size, waitingForSlot: spawnWaiters.size > 0 };
    }
    const existing = spawnWaiters.get(token);
    if (!existing) {
      return { ok: true, removed: false, spawnWaiters: spawnWaiters.size, waitingForSlot: spawnWaiters.size > 0 };
    }
    if (!isLoopbackNonPeer && existing.ownerSessionId && callerSessionId && existing.ownerSessionId !== callerSessionId) {
      throw makeRpcError("unauthorized", "Cannot cancel another session's waitlist entry");
    }
    spawnWaiters.delete(token);
    emitWaiterUpdated("waiter_cancelled");
    log.debug("coms_spawn_waiter_cancelled", { token, totalWaiters: spawnWaiters.size });
    return {
      ok: true,
      removed: true,
      spawnWaiters: spawnWaiters.size,
      waitingForSlot: spawnWaiters.size > 0,
    };
  }

  function acquireAutostartLease(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
  ): { ok: true; acquired: boolean; project: string; token?: string; expiresAt: number } {
    pruneCoordinationState({ emitSlotReleased: false });
    const project = sanitizeCoordinationText(params.project, 256);
    if (!project) {
      throw makeRpcError("invalid_params", "coms.autostart.acquire requires non-empty project");
    }
    const existing = autostartLeases.get(project);
    const currentNow = now();
    if (existing && existing.expiresAt > currentNow) {
      return {
        ok: true,
        acquired: false,
        project,
        expiresAt: existing.expiresAt,
      };
    }
    const ttlMs = clampTtl(params.ttlMs, MIN_AUTOSTART_LEASE_MS, MAX_AUTOSTART_LEASE_MS, DEFAULT_AUTOSTART_LEASE_MS);
    const ownerPid =
      typeof params.ownerPid === "number" && Number.isInteger(params.ownerPid) && params.ownerPid > 0
        ? params.ownerPid
        : null;
    const token = `autostart-${crypto.randomUUID()}`;
    const expiresAt = currentNow + ttlMs;
    autostartLeases.set(project, {
      project,
      token,
      ownerSessionId: callerSessionId ?? null,
      ownerPid,
      acquiredAt: currentNow,
      expiresAt,
    });
    log.debug("coms_autostart_lease_acquired", { project, ownerPid, ttlMs });
    return { ok: true, acquired: true, project, token, expiresAt };
  }

  function renewAutostartLease(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
  ): { ok: true; renewed: boolean; expiresAt?: number } {
    const project = sanitizeCoordinationText(params.project, 256);
    const token = sanitizeCoordinationText(params.token, 128);
    if (!project || !token) return { ok: true, renewed: false };
    const existing = autostartLeases.get(project);
    if (!existing || existing.token !== token) return { ok: true, renewed: false };
    if (callerSessionId && existing.ownerSessionId && existing.ownerSessionId !== callerSessionId) {
      return { ok: true, renewed: false };
    }
    const ttlMs = clampTtl(params.ttlMs, MIN_AUTOSTART_LEASE_MS, MAX_AUTOSTART_LEASE_MS, DEFAULT_AUTOSTART_LEASE_MS);
    existing.expiresAt = now() + ttlMs;
    log.debug("coms_autostart_lease_renewed", { project, ttlMs });
    return { ok: true, renewed: true, expiresAt: existing.expiresAt };
  }

  function releaseAutostartLease(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
  ): { ok: true; released: boolean } {
    const project = sanitizeCoordinationText(params.project, 256);
    const token = sanitizeCoordinationText(params.token, 128);
    if (!project || !token) return { ok: true, released: false };
    const existing = autostartLeases.get(project);
    if (!existing || existing.token !== token) return { ok: true, released: false };
    if (callerSessionId && existing.ownerSessionId && existing.ownerSessionId !== callerSessionId) {
      return { ok: true, released: false };
    }
    autostartLeases.delete(project);
    log.debug("coms_autostart_lease_released", { project });
    return { ok: true, released: true };
  }

  function evictExcessSupervisionRecords(): void {
    if (supervisionRecords.size <= MAX_SUPERVISION_RECORDS) return;
    const retired = Array.from(supervisionRecords.entries())
      .filter(([, rec]) => Boolean(rec.exitedAt || rec.stoppedAt || rec.failedAt))
      .sort((a, b) => {
        const tsA = Date.parse(a[1].updatedAt || a[1].exitedAt || a[1].stoppedAt || a[1].failedAt || a[1].startedAt || "") || 0;
        const tsB = Date.parse(b[1].updatedAt || b[1].exitedAt || b[1].stoppedAt || b[1].failedAt || b[1].startedAt || "") || 0;
        return tsA - tsB;
      });
    for (const [key] of retired) {
      if (supervisionRecords.size <= MAX_SUPERVISION_RECORDS) break;
      supervisionRecords.delete(key);
    }
  }

  function upsertSupervisionRecord(params: Record<string, unknown>): {
    ok: true;
    owned: boolean;
    skipped?: boolean;
    record?: ComsSupervisionRecord;
  } {
    const rawRec =
      params.record && typeof params.record === "object" && !Array.isArray(params.record)
        ? (params.record as Record<string, unknown>)
        : params;
    const cname = sanitizeCoordinationText(rawRec.cname, 64);
    const project = sanitizeCoordinationText(rawRec.project, 128) || "default";
    if (!cname) {
      throw makeRpcError("invalid_params", "supervision upsert requires non-empty cname");
    }

    const key = `${project}::${cname}`;
    const existing = supervisionRecords.get(key);
    const checkOwnerPid =
      typeof params.checkOwnerPid === "number" && Number.isInteger(params.checkOwnerPid) && params.checkOwnerPid > 0
        ? params.checkOwnerPid
        : null;
    const incomingStartedAt = typeof rawRec.startedAt === "string" ? rawRec.startedAt : "";
    if (
      checkOwnerPid !== null &&
      existing &&
      typeof existing.pid === "number" &&
      existing.pid > 0 &&
      existing.pid !== checkOwnerPid
    ) {
      const isRetiredPredecessor =
        params.stateRecordWritten !== true &&
        Boolean(existing.exitedAt || existing.failedAt) &&
        (typeof existing.startedAt !== "string" || !existing.startedAt || (incomingStartedAt && existing.startedAt < incomingStartedAt));
      if (!isRetiredPredecessor) {
        log.info("coms_supervision_owned_by_replacement", {
          cname,
          project,
          ownerPid: existing.pid,
          callerPid: checkOwnerPid,
        });
        return { ok: true, owned: false, skipped: true };
      }
    }

    const preserveSession = params.preserveSession !== false;
    const incomingPiSessionId =
      typeof rawRec.piSessionId === "string" && rawRec.piSessionId.trim() ? rawRec.piSessionId.trim() : undefined;
    const preservedPiSessionId =
      preserveSession && !incomingPiSessionId && typeof existing?.piSessionId === "string" && existing.piSessionId.trim()
        ? existing.piSessionId.trim()
        : undefined;

    const wasActive = existing ? !(existing.stoppedAt || existing.exitedAt || existing.failedAt) : false;
    const nextRecord: ComsSupervisionRecord = {
      ...(rawRec as SupervisionRecord),
      cname,
      project,
      ...(incomingPiSessionId
        ? { piSessionId: incomingPiSessionId }
        : preservedPiSessionId
          ? { piSessionId: preservedPiSessionId }
          : {}),
      updatedAt: new Date(now()).toISOString(),
    };
    const isNowActive = !(nextRecord.stoppedAt || nextRecord.exitedAt || nextRecord.failedAt);

    supervisionRecords.set(key, nextRecord);
    evictExcessSupervisionRecords();

    // Clear provisional startup/spawn slots for this peer once active supervision is recorded.
    if (isNowActive) {
      for (const [tok, slot] of spawnSlots) {
        if (slot.project === project && slot.name === cname) {
          spawnSlots.delete(tok);
        }
      }
    }

    persistState();
    emitComsEvent("coms.supervision.updated", undefined, {
      name: cname,
      project,
      retired: !isNowActive,
      record: { ...nextRecord },
    });
    opts.onSupervisionChanged?.();
    if (wasActive && !isNowActive) {
      emitSlotReleased("supervision_retired");
    }
    log.debug("coms_supervision_upserted", {
      cname,
      project,
      active: isNowActive,
      hasSession: Boolean(nextRecord.piSessionId),
    });
    return { ok: true, owned: true, record: { ...nextRecord } };
  }

  function setSupervisionSession(
    params: Record<string, unknown>,
    callerSessionId?: string | null,
    requireSelfPeerMatch = false,
  ): { ok: true; updated: boolean } {
    const name = sanitizeCoordinationText(params.name ?? params.cname, 64);
    const project = sanitizeCoordinationText(params.project, 128) || "default";
    const piSessionId = sanitizeCoordinationText(params.piSessionId ?? params.pi_session_id, 256);
    if (!name || !piSessionId) {
      throw makeRpcError("invalid_params", "supervision.set_session requires non-empty name and piSessionId");
    }
    if (requireSelfPeerMatch) {
      const callerCard = callerSessionId ? peersBySession.get(callerSessionId)?.card : undefined;
      if (!callerCard || callerCard.name !== name || callerCard.project !== project) {
        throw makeRpcError("unauthorized", "Supervised or remote peers may only persist their own revive session ID");
      }
    }
    const key = `${project}::${name}`;
    const existing = supervisionRecords.get(key);
    if (!existing) {
      return { ok: true, updated: false };
    }
    // Podman containers run in an isolated PID namespace where process.pid does not match host childPid;
    // they are already bound to their container/peer token, so only enforce expectedChildPid for native peers.
    if (
      existing.sandbox !== "podman" &&
      typeof params.expectedChildPid === "number" &&
      Number.isInteger(params.expectedChildPid) &&
      params.expectedChildPid > 0 &&
      typeof existing.childPid === "number" &&
      existing.childPid > 0 &&
      existing.childPid !== params.expectedChildPid
    ) {
      return { ok: true, updated: false };
    }
    existing.piSessionId = piSessionId;
    existing.updatedAt = new Date(now()).toISOString();
    persistState();
    emitComsEvent("coms.supervision.updated", callerSessionId ?? undefined, {
      name,
      project,
      retired: Boolean(existing.stoppedAt || existing.exitedAt || existing.failedAt),
      record: { ...existing },
    });
    log.debug("coms_supervision_session_persisted", { name, project });
    return { ok: true, updated: true };
  }

  function markSupervisionStopped(params: Record<string, unknown>): { ok: true; updated: boolean } {
    const name = sanitizeCoordinationText(params.name ?? params.cname, 64);
    const project = sanitizeCoordinationText(params.project, 128) || "default";
    const expectedRexBlockId = sanitizeCoordinationText(params.expectedRexBlockId, 128) || undefined;
    if (!name) {
      throw makeRpcError("invalid_params", "supervision.mark_stopped requires non-empty name");
    }
    const key = `${project}::${name}`;
    const existing = supervisionRecords.get(key);
    if (expectedRexBlockId) {
      const existingBlockId = typeof existing?.rexBlockId === "string" ? existing.rexBlockId.trim() : "";
      if (!existing || existingBlockId !== expectedRexBlockId) {
        return { ok: true, updated: false };
      }
    }
    let slotReleased = false;
    if (!expectedRexBlockId) {
      for (const [tok, slot] of spawnSlots) {
        if (slot.project === project && slot.name === name) {
          spawnSlots.delete(tok);
          slotReleased = true;
        }
      }
    }
    if (!existing) {
      if (slotReleased) emitSlotReleased("supervision_stopped");
      return { ok: true, updated: false };
    }
    const wasActive = !(existing.stoppedAt || existing.exitedAt || existing.failedAt);
    existing.stoppedAt = typeof params.stoppedAt === "string" && params.stoppedAt ? params.stoppedAt : new Date(now()).toISOString();
    existing.updatedAt = new Date(now()).toISOString();
    persistState();
    emitComsEvent("coms.supervision.updated", undefined, {
      name,
      project,
      retired: true,
      record: { ...existing },
    });
    opts.onSupervisionChanged?.();
    if (wasActive || slotReleased) {
      emitSlotReleased("supervision_stopped");
    }
    log.debug("coms_supervision_marked_stopped", { name, project });
    return { ok: true, updated: true };
  }

  return {
    domain: "coms",
    handlesTargetedRpc: true,

    getPeers: queryPeers,

    getCoordinationSnapshot: buildCoordinationSnapshot,

    getActivePeersByMachine,

    getPoolCapacity,

    getSupervisionRecords: querySupervisionRecords,

    getQueuedCount(targetSessionId: string): number {
      return queues.get(targetSessionId)?.length ?? 0;
    },

    getSeenRecord(msgId: string): SeenMsgRecord | null {
      const rec = seenMsgIds.get(msgId);
      return rec ? { ...rec } : null;
    },

    close(): void {
      clearSlotExpiryTimer();
      for (const timer of fallbackGraceTimers.values()) {
        clearTimeout(timer);
      }
      fallbackGraceTimers.clear();
    },

    redactEventPayload(payload: unknown): unknown {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
      const obj = payload as Record<string, unknown>;
      const out: Record<string, unknown> = { ...obj };
      if (obj.peer && typeof obj.peer === "object" && !Array.isArray(obj.peer)) {
        out.peer = redactComsPeerForRemote(obj.peer as ComsHubPeerCard);
      }
      if (obj.slot && typeof obj.slot === "object" && !Array.isArray(obj.slot)) {
        out.slot = redactSpawnSlotForRemote(obj.slot as ComsSpawnSlotRecord);
      }
      if (obj.record && typeof obj.record === "object" && !Array.isArray(obj.record)) {
        out.record = redactSupervisionRecordForRemote(obj.record as ComsSupervisionRecord);
      }
      return out;
    },

    getStatusSnapshot(ctx: { remoteCaller: boolean }): unknown {
      const snap = buildCoordinationSnapshot({ remoteCaller: ctx.remoteCaller });
      let queuedMessages = 0;
      for (const list of queues.values()) queuedMessages += list.length;
      for (const list of replyQueues.values()) queuedMessages += list.length;
      return {
        peerCount: snap.peers.length,
        queuedMessages,
        activeSupervisedPeers: snap.activeSupervisedPeers,
        spawnWaiters: snap.spawnWaiters,
        waitingForSlot: snap.waitingForSlot,
        peers: snap.peers,
      };
    },

    onPeerHello(session: WsHubSessionRecord): void {
      sessionsConnectedSinceBoot.add(session.sessionId);
      peerDisconnectedAt.delete(session.sessionId);
      clearFallbackGraceTimer(session.sessionId);
      baseSessions.set(session.sessionId, { ...session, capabilities: [...session.capabilities] });
      const existing = peersBySession.get(session.sessionId);
      if (existing) {
        existing.card.online = true;
        existing.card.heartbeat_at = new Date(now()).toISOString();
      }
      if (queues.has(session.sessionId) || replyQueues.has(session.sessionId)) {
        // Slight defer lets the peer complete handler registration on welcome before flush.
        const t = setTimeout(() => {
          void flushQueuesForPeer(session.sessionId);
        }, 10);
        if (typeof t.unref === "function") t.unref();
      }
    },

    onSessionUpdate(sessionId: string, patch: WsHubSessionPatch): void {
      const base = baseSessions.get(sessionId);
      if (base) {
        baseSessions.set(sessionId, { ...base, ...patch, lastSeenAt: new Date(now()).toISOString() });
      }
      const stored = peersBySession.get(sessionId);
      if (!stored) return;
      if (patch.cwd !== undefined) stored.card.cwd = patch.cwd;
      if (patch.cname !== undefined) stored.card.name = patch.cname;
      if (patch.purpose !== undefined) stored.card.purpose = patch.purpose;
      if (patch.model !== undefined) stored.card.model = patch.model;
      if (patch.status !== undefined) stored.card.busy = patch.status === "working";
      stored.card.heartbeat_at = new Date(now()).toISOString();
    },

    onPeerDisconnect(sessionId: string): void {
      peerDisconnectedAt.set(sessionId, now());
      baseSessions.delete(sessionId);
      let releasedSlots = 0;
      for (const [tok, slot] of spawnSlots) {
        if (slot.ownerSessionId === sessionId) {
          spawnSlots.delete(tok);
          releasedSlots++;
        }
      }
      let removedWaiters = 0;
      for (const [tok, waiter] of spawnWaiters) {
        if (waiter.ownerSessionId === sessionId) {
          spawnWaiters.delete(tok);
          removedWaiters++;
        }
      }
      for (const [project, lease] of autostartLeases) {
        if (lease.ownerSessionId === sessionId) {
          autostartLeases.delete(project);
        }
      }

      const existing = peersBySession.get(sessionId);
      if (existing) {
        peersBySession.delete(sessionId);
        emitComsEvent("coms.peer.left", sessionId, {
          sessionId,
          name: existing.card.name,
          project: existing.card.project,
          reason: "disconnect",
        });
        log.info("coms_peer_disconnected", {
          sessionId,
          name: existing.card.name,
          project: existing.card.project,
        });
      }
      if (removedWaiters > 0) {
        emitWaiterUpdated("peer_disconnect");
      }
      if (releasedSlots > 0 || existing?.card.supervised || Boolean(existing?.card.container)) {
        emitSlotReleased("peer_disconnect");
      }
    },

    async onHttpRoute(
      url: URL,
      req: IncomingMessage,
      res: ServerResponse,
      ctx: WsHubHttpContext,
    ): Promise<boolean> {
      const method = (req.method || "GET").toUpperCase();
      const rejectNonLoopback = (endpointName: string): boolean => {
        if (ctx.remoteCaller || ctx.token?.role === "peer") {
          sendJson(res, 403, { error: `${endpointName} is restricted to loopback clients` });
          return true;
        }
        return false;
      };

      /** A process id of another machine says nothing here: the reservation then ends with its own time limit. */
      const withoutForeignPid = (body: Record<string, unknown>): Record<string, unknown> =>
        ctx.otherMachine ? { ...body, ownerPid: undefined } : body;

      if (method === "GET" && url.pathname === "/api/coms/peers") {
        const project = url.searchParams.get("project") ?? undefined;
        sendJson(res, 200, buildCoordinationSnapshot({ project, remoteCaller: ctx.remoteCaller }));
        return true;
      }

      if (method === "GET" && url.pathname === "/api/coms/capacity") {
        sendJson(res, 200, getPoolCapacity());
        return true;
      }

      if (method === "GET" && url.pathname === "/api/coms/supervision") {
        const project = url.searchParams.get("project") ?? undefined;
        sendJson(res, 200, {
          records: querySupervisionRecords({ project, remoteCaller: ctx.remoteCaller }),
        });
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/slots/reserve") {
        if (rejectNonLoopback("COMS spawn slot reservation")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          const result = reserveSpawnSlot(withoutForeignPid(bodyRes.data), null);
          sendJson(res, 200, result);
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/slots/release") {
        if (rejectNonLoopback("COMS spawn slot release")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          sendJson(res, 200, releaseSpawnSlot(bodyRes.data, null, true));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/waiters/register") {
        if (rejectNonLoopback("COMS spawn waiter registration")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          sendJson(res, 200, registerSpawnWaiter(withoutForeignPid(bodyRes.data), null));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/waiters/cancel") {
        if (rejectNonLoopback("COMS spawn waiter cancellation")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          sendJson(res, 200, cancelSpawnWaiter(bodyRes.data, null, true));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      type HttpAutostartAuth = { ok: true; sessionId: string | null } | { ok: false };
      const authorizeHttpAutostart = (
        body: Record<string, unknown>,
        endpointName: string,
      ): HttpAutostartAuth => {
        if (ctx.isLoopback && !ctx.remoteCaller) return { ok: true, sessionId: null };
        const sessionId = sanitizeCoordinationText(body.sessionId, 256);
        const sessionSecret = typeof body.sessionSecret === "string" ? body.sessionSecret : ""; // pragma: allowlist secret
        if (
          !sessionId ||
          !sessionSecret ||
          hub.verifyPeerSessionSecret?.(sessionId, sessionSecret) !== true
        ) {
          sendJson(res, 403, {
            error: `${endpointName} requires a live session-bound identity`,
          });
          return { ok: false };
        }
        const card = peersBySession.get(sessionId)?.card;
        const base = baseSessions.get(sessionId);
        if (card?.supervised || base?.supervised) {
          sendJson(res, 403, { error: `${endpointName} is not available to supervised peers` });
          return { ok: false };
        }
        return { ok: true, sessionId };
      };

      if (method === "POST" && url.pathname === "/api/coms/autostart/acquire") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        const auth = authorizeHttpAutostart(bodyRes.data, "COMS autostart lease");
        if (!auth.ok) return true;
        try {
          sendJson(res, 200, acquireAutostartLease(bodyRes.data, auth.sessionId));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/autostart/renew") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        const auth = authorizeHttpAutostart(bodyRes.data, "COMS autostart lease renewal");
        if (!auth.ok) return true;
        try {
          sendJson(res, 200, renewAutostartLease(bodyRes.data, auth.sessionId));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/autostart/release") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        const auth = authorizeHttpAutostart(bodyRes.data, "COMS autostart lease release");
        if (!auth.ok) return true;
        try {
          sendJson(res, 200, releaseAutostartLease(bodyRes.data, auth.sessionId));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/supervision") {
        if (rejectNonLoopback("COMS supervision state update")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          sendJson(res, 200, upsertSupervisionRecord(bodyRes.data));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/supervision/session") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        if (!ctx.isLoopback || ctx.remoteCaller || ctx.token?.role === "peer") {
          // Allow an authenticated peer bearer token (e.g. Podman peer during WS-offline shutdown)
          // strictly for its own supervision record matching its minted label or container machine.
          const reqName = sanitizeCoordinationText(bodyRes.data.name ?? bodyRes.data.cname, 64);
          const reqProj = sanitizeCoordinationText(bodyRes.data.project, 128) || "default";
          const existing = reqName ? supervisionRecords.get(`${reqProj}::${reqName}`) : undefined;
          const labelMatch = Boolean(
            ctx.token?.role === "peer" &&
            typeof ctx.token.label === "string" &&
            ctx.token.label === `podman:${reqName}@${reqProj}`,
          );
          const containerMatch = Boolean(
            ctx.token?.role === "peer" &&
            typeof ctx.token.machine === "string" &&
            ctx.token.machine &&
            existing?.container === ctx.token.machine,
          );
          if (!labelMatch && !containerMatch) {
            sendJson(res, 403, { error: "COMS supervision session update is restricted to loopback or matching peer token" });
            return true;
          }
        }
        try {
          sendJson(res, 200, setSupervisionSession(bodyRes.data, null, false));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/memory") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        const caller = remotePeerCaller(ctx.token, bodyRes.data);
        if (!caller) {
          sendJson(res, 403, { error: "Memory changes are accepted only from the remote peer they belong to" });
          return true;
        }
        const { name, project, sourceCwd } = caller;
        const change = bodyRes.data.change as MemoryChange | undefined;
        const fields = change?.op === "add" ? change.input : change;
        if (!change || typeof fields?.text !== "string" || typeof fields?.category !== "string") {
          sendJson(res, 400, { ok: false, error: "change needs a text and a category" });
          return true;
        }
        const { applyMemoryChange } = await import("../../extensions/orchestrator/memory-store.ts");
        const applied = await applyMemoryChange(sourceCwd, change);
        log.info("remote_peer_memory_change", { name, project, op: change.op, applied });
        sendJson(res, 200, { ok: true, applied });
        return true;
      }

      if (method === "POST" && url.pathname === WS_HUB_LOGINS_PATH) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        const caller = remotePeerCaller(ctx.token, bodyRes.data);
        if (!caller) {
          sendJson(res, 403, { error: "Logins are given only to a remote peer of this hub" });
          return true;
        }
        const requests = parseLoginRequests(bodyRes.data.logins);
        if (!requests) {
          sendJson(res, 400, { ok: false, error: "each login needs a file, a key and when it ends" });
          return true;
        }
        const logins = await newerLogins(requests, caller);
        log.info("remote_peer_logins", { name: caller.name, project: caller.project, asked: requests.length, sent: logins.length });
        sendJson(res, 200, { ok: true, logins });
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/supervision/stop") {
        if (rejectNonLoopback("COMS supervision stop update")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          sendJson(res, 200, markSupervisionStopped(bodyRes.data));
        } catch (err: any) {
          sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: err?.code ?? "invalid_params" });
        }
        return true;
      }

      if (method === "POST" && url.pathname === "/api/coms/shutdown") {
        if (rejectNonLoopback("COMS HTTP shutdown endpoint")) return true;
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return true;
        }
        try {
          const result = await executeShutdownRequest(bodyRes.data);
          sendJson(res, 200, result);
        } catch (err: any) {
          const code = err?.code;
          const status = code === "unauthorized" ? 403 : code === "peer_not_found" ? 404 : 502;
          sendJson(res, status, { ok: false, error: err?.message ?? String(err), code: code ?? "shutdown_failed" });
        }
        return true;
      }

      return false;
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const params = req.params ?? {};
      const callerSid = ctx.callerSessionId;
      const callerCard = callerSid ? peersBySession.get(callerSid)?.card : undefined;

      switch (req.method) {
        case "register":
        case "coms.register": {
          const sessionId = requirePeerCaller(ctx, "coms.register");
          const name = typeof params.name === "string" ? params.name.trim() : "";
          const project = typeof params.project === "string" ? params.project.trim() : "";
          if (!name || !project) {
            throw makeRpcError("invalid_params", "coms.register requires non-empty name and project");
          }

          // Enforce unique live name per project (matching legacy ComsRegistry check).
          for (const [sid, existing] of peersBySession) {
            if (
              sid !== sessionId &&
              existing.card.online &&
              existing.card.project === project &&
              existing.card.name === name &&
              hub.isPeerConnected(sid)
            ) {
              throw makeRpcError(
                "name_taken",
                `name "${name}" is already taken by a live peer in project "${project}".`,
              );
            }
          }

          const base = baseSessions.get(sessionId);
          const nowIsoStr = new Date(now()).toISOString();
          const prev = peersBySession.get(sessionId);
          const shutdownToken =
            typeof params.shutdown_token === "string" && params.shutdown_token
              ? params.shutdown_token
              : undefined;

          const inferredRemote = base?.remote === true || ctx.token?.remote === true || Boolean(ctx.remoteMachine);
          const parsedRemoteRexToken =
            ctx.token?.remote === true ? parseRemoteRexTokenLabel(ctx.token.label) : null;
          const inferredMachine =
            ctx.remoteMachine?.alias ||
            (ctx.token?.remote === true && ctx.token.machine ? ctx.token.machine : undefined) ||
            base?.machine ||
            os.hostname();
          const inferredBackend = base?.backend ?? (params.container || inferredRemote ? "podman" : "native");
          // For remote connections, never allow caller params to self-assert supervision unless
          // backed by a server-minted remote-rex peer token matching this exact (machine, name, project).
          const verifiedRemoteSupervised = Boolean(
            inferredRemote &&
              base?.supervised === true &&
              parsedRemoteRexToken &&
              ctx.token?.remote === true &&
              ctx.token.machine === inferredMachine &&
              parsedRemoteRexToken.machine === inferredMachine &&
              parsedRemoteRexToken.cname === name &&
              parsedRemoteRexToken.project === project,
          );
          const effectiveSupervised = inferredRemote
            ? verifiedRemoteSupervised
            : base?.supervised ?? Boolean(params.supervised);
          const rawContainer = typeof params.container === "string" ? params.container.trim() : "";
          const canonicalRemotePodmanContainer =
            verifiedRemoteSupervised && inferredBackend === "podman"
              ? buildPeerContainerName(project, name)
              : null;
          const validatedContainer = canonicalRemotePodmanContainer
            ? canonicalRemotePodmanContainer
            : isValidPeerContainerName(rawContainer)
              ? rawContainer
              : null;

          const card: ComsHubPeerCard = {
            coms_session_id: sessionId,
            name,
            project,
            purpose: typeof params.purpose === "string" ? params.purpose : base?.purpose ?? "",
            ...(typeof params.provider === "string" && params.provider ? { provider: params.provider } : {}),
            model: typeof params.model === "string" ? params.model : base?.model ?? "unknown",
            color: typeof params.color === "string" && params.color ? params.color : "#88c0d0",
            pid: typeof params.pid === "number" && Number.isInteger(params.pid) ? params.pid : base?.pid ?? 0,
            endpoint:
              typeof params.endpoint === "string" && params.endpoint
                ? params.endpoint
                : `${WS_HUB_COMS_ENDPOINT_PREFIX}${sessionId}`,
            cwd: typeof params.cwd === "string" ? params.cwd : base?.cwd ?? "",
            started_at:
              typeof params.started_at === "string" && params.started_at
                ? params.started_at
                : prev?.card.started_at ?? nowIsoStr,
            heartbeat_at: nowIsoStr,
            explicit: params.explicit === true,
            version: 1,
            ...(typeof params.pi_session_id === "string" && params.pi_session_id
              ? { pi_session_id: params.pi_session_id }
              : {}),
            ...(typeof params.task_store_path === "string" || params.task_store_path === null
              ? { task_store_path: params.task_store_path }
              : {}),
            ...(typeof params.origin === "string" && params.origin ? { origin: params.origin } : {}),
            ...(validatedContainer
              ? { container: validatedContainer }
              : params.container !== undefined
                ? { container: (params.container as string | null) ?? null }
                : {}),
            ...(typeof params.host_pid === "number" && Number.isInteger(params.host_pid)
              ? { host_pid: params.host_pid }
              : {}),
            ...(typeof params.instance_id === "string" && params.instance_id
              ? { instance_id: params.instance_id }
              : {}),
            machine: inferredMachine,
            ...(ctx.token?.originMachine ? { originMachine: ctx.token.originMachine } : {}),
            ...(inferredRemote ? { remote: true } : {}),
            backend: inferredBackend,
            supervised: effectiveSupervised,
            context_used_pct: typeof params.context_used_pct === "number" ? params.context_used_pct : 0,
            queue_depth: typeof params.queue_depth === "number" ? params.queue_depth : 0,
            busy: params.busy === true,
            ...(params.tasks_summary !== undefined
              ? { tasks_summary: params.tasks_summary as ComsHubPeerCard["tasks_summary"] }
              : {}),
            ...(params.workload !== undefined
              ? { workload: params.workload as ComsHubPeerCard["workload"] }
              : {}),
            online: true,
          };

          peersBySession.set(sessionId, {
            card,
            shutdownTokenHash: shutdownToken
              ? sha256Digest(shutdownToken)
              : prev?.shutdownTokenHash ?? null,
          });
          sessionsConnectedSinceBoot.add(sessionId);
          peerDisconnectedAt.delete(sessionId);
          clearFallbackGraceTimer(sessionId);
          const wasKnown = knownPeers.has(sessionId);
          knownPeers.set(sessionId, now());

          // Re-adopt live remote supervised peers after a hub-host restart/reboot ONLY when
          // cryptographically bound to a hub-minted `remote-rex:<machine>:<cname>@<project>` peer token
          // (never overwrites a local supervision record or trusts unverified caller claims).
          let readoptedSupervision = false;
          if (verifiedRemoteSupervised) {
            const supKey = `${project}::${name}`;
            const existingSup = supervisionRecords.get(supKey);
            const isLocalSupervisionRecord = Boolean(existingSup && existingSup.remote !== true);
            const recentlyStoppedSameInstance = Boolean(
              existingSup?.stoppedAt &&
                Number.isFinite(Date.parse(existingSup.stoppedAt)) &&
                now() - Date.parse(existingSup.stoppedAt) < 15_000 &&
                existingSup.instanceId &&
                card.instance_id &&
                existingSup.instanceId === card.instance_id,
            );
            const authTokenId = ctx.token?.tokenId ?? existingSup?.wsTokenId;
            const resolvedContainer =
              card.backend === "podman"
                ? buildPeerContainerName(project, name)
                : (isValidPeerContainerName(card.container) ? card.container : undefined) ??
                  (isValidPeerContainerName(existingSup?.container) ? existingSup.container : undefined);
            const paramRemoteWorkspace =
              typeof params.remote_workspace === "string" && params.remote_workspace.trim()
                ? params.remote_workspace.trim()
                : undefined;
            const paramSourceCwd =
              typeof params.source_cwd === "string" && params.source_cwd.trim()
                ? params.source_cwd.trim()
                : undefined;
            const paramImage =
              typeof params.image === "string" && params.image.trim()
                ? params.image.trim()
                : undefined;

            const metadataChanged = Boolean(
              existingSup &&
                (existingSup.machine !== inferredMachine ||
                  (Boolean(resolvedContainer) && existingSup.container !== resolvedContainer) ||
                  (Boolean(authTokenId) && existingSup.wsTokenId !== authTokenId)),
            );

            const needsAdopt =
              !isLocalSupervisionRecord &&
              !recentlyStoppedSameInstance &&
              (!existingSup ||
                Boolean(existingSup.stoppedAt || existingSup.exitedAt || existingSup.failedAt) ||
                metadataChanged ||
                !existingSup.machine ||
                (Boolean(resolvedContainer) && !existingSup.container) ||
                (Boolean(authTokenId) && !existingSup.wsTokenId));

            if (needsAdopt) {
              const {
                stoppedAt: _s,
                exitedAt: _e,
                failedAt: _f,
                exitCode: _ec,
                rexBlockId: existingRexBlockId,
                attachCommand: existingAttachCommand,
                ...preservedBase
              } = (existingSup ?? {}) as ComsSupervisionRecord;
              const adopted: ComsSupervisionRecord = {
                ...preservedBase,
                cname: name,
                project,
                cwd: (!metadataChanged && existingSup?.cwd) || paramRemoteWorkspace || card.cwd,
                ...(existingSup?.sourceCwd || paramSourceCwd
                  ? { sourceCwd: existingSup?.sourceCwd || paramSourceCwd }
                  : {}),
                purpose: card.purpose || existingSup?.purpose || "",
                provider: card.provider ?? existingSup?.provider ?? null,
                model: card.model ?? existingSup?.model ?? null,
                ...(card.instance_id ?? existingSup?.instanceId
                  ? { instanceId: card.instance_id ?? existingSup?.instanceId }
                  : {}),
                ...(card.pi_session_id ?? existingSup?.piSessionId
                  ? { piSessionId: card.pi_session_id ?? existingSup?.piSessionId }
                  : {}),
                remote: true,
                machine: inferredMachine,
                remoteBackend: "podman",
                sandbox: "podman",
                ...(!metadataChanged && existingRexBlockId ? { rexBlockId: existingRexBlockId } : {}),
                ...(!metadataChanged && existingAttachCommand ? { attachCommand: existingAttachCommand } : {}),
                ...(resolvedContainer ? { container: resolvedContainer } : {}),
                ...(authTokenId ? { wsTokenId: authTokenId } : {}),
                ...((!metadataChanged && existingSup?.remoteWorkspace) || paramRemoteWorkspace
                  ? { remoteWorkspace: (!metadataChanged && existingSup?.remoteWorkspace) || paramRemoteWorkspace }
                  : {}),
                ...(existingSup?.image || paramImage ? { image: existingSup?.image || paramImage } : {}),
                createdBy: existingSup?.createdBy ?? "agent",
                startedAt: (!metadataChanged && existingSup?.startedAt) || card.started_at,
                updatedAt: nowIsoStr,
              };
              supervisionRecords.set(supKey, adopted);
              evictExcessSupervisionRecords();
              readoptedSupervision = true;
              emitComsEvent("coms.supervision.updated", sessionId, {
                name,
                project,
                retired: false,
                readopted: true,
                record: { ...adopted },
              });
              log.info("coms_remote_peer_readopted", {
                sessionId,
                name,
                project,
                machine: inferredMachine,
                container: resolvedContainer ?? null,
                hadRecord: Boolean(existingSup),
                metadataChanged,
                preservedRexBlockId: Boolean(adopted.rexBlockId),
              });
            }
          }

          // A reload resumes the session of the record, which may still be the one of an earlier peer with this name.
          if (card.supervised && card.remote !== true && card.pi_session_id) {
            setSupervisionSession({ name, project, piSessionId: card.pi_session_id, expectedChildPid: card.pid }, sessionId);
          }

          if (!wasKnown || readoptedSupervision) persistState();

          emitComsEvent(prev ? "coms.peer.updated" : "coms.peer.joined", sessionId, {
            peer: formatPeer(card, false),
          });
          log.info("coms_peer_registered", { sessionId, name, project, backend: card.backend });

          // Flush any durably queued messages/replies waiting for this peer.
          void flushQueuesForPeer(sessionId);

          // If a local non-supervised orchestrator joins on this project, drain any orphaned replies
          // whose original sender has exceeded the post-restart / disconnect grace window (or arm timer).
          if (!card.supervised && card.remote !== true) {
            for (const [queuedTargetId, list] of replyQueues) {
              if (queuedTargetId === sessionId) continue;
              if (hub.isPeerConnected(queuedTargetId)) continue;
              if (!list.some((r) => r.project === project && r.sender_session !== sessionId)) continue;
              if (getFallbackGraceRemainingMs(queuedTargetId) === 0) {
                void drainOrphanRepliesForTarget(queuedTargetId, sessionId);
              } else {
                scheduleFallbackGraceDrain(queuedTargetId);
              }
            }
          }

          return { ok: true, peer: formatPeer(card, ctx.remoteCaller) };
        }

        case "unregister":
        case "coms.unregister": {
          const sessionId = requirePeerCaller(ctx, "coms.unregister");
          const reason = typeof params.reason === "string" && params.reason ? params.reason : "stop";
          const existing = peersBySession.get(sessionId);
          if (existing) {
            peersBySession.delete(sessionId);
            emitComsEvent("coms.peer.left", sessionId, {
              sessionId,
              name: existing.card.name,
              project: existing.card.project,
              reason,
            });
            if (existing.card.supervised || Boolean(existing.card.container)) {
              emitSlotReleased("peer_unregister");
            }
            log.info("coms_peer_unregistered", {
              sessionId,
              name: existing.card.name,
              project: existing.card.project,
              reason,
            });
          }
          return { ok: true };
        }

        case "heartbeat":
        case "coms.heartbeat":
        case "card.update":
        case "coms.card.update": {
          const sessionId = requirePeerCaller(ctx, "coms.card.update");
          const stored = peersBySession.get(sessionId);
          if (!stored) {
            return { ok: false, error: "not_registered" };
          }
          const c = stored.card;
          if (typeof params.purpose === "string") c.purpose = params.purpose;
          if (typeof params.model === "string") c.model = params.model;
          if (typeof params.provider === "string") c.provider = params.provider;
          if (typeof params.context_used_pct === "number") c.context_used_pct = params.context_used_pct;
          if (typeof params.queue_depth === "number") c.queue_depth = params.queue_depth;
          if (typeof params.busy === "boolean") c.busy = params.busy;
          if (params.tasks_summary !== undefined) {
            c.tasks_summary = params.tasks_summary as ComsHubPeerCard["tasks_summary"];
          }
          if (params.workload !== undefined) {
            c.workload = params.workload as ComsHubPeerCard["workload"];
          }
          c.heartbeat_at = new Date(now()).toISOString();
          emitComsEvent("coms.peer.updated", sessionId, { peer: formatPeer(c, false) });
          // Messages are also queued for a connected peer that answered too late: a heartbeat shows it is back.
          void flushQueuesForPeer(sessionId);
          return { ok: true };
        }

        case "peers":
        case "coms.peers":
        case "list":
        case "coms.list":
        case "list_peers":
        case "coms.list_peers": {
          const project = typeof params.project === "string" ? params.project : undefined;
          const includeExplicit = params.includeExplicit !== false;
          return buildCoordinationSnapshot({ project, remoteCaller: ctx.remoteCaller, includeExplicit });
        }

        case "capacity":
        case "coms.capacity": {
          return getPoolCapacity();
        }

        case "slot.reserve":
        case "coms.slot.reserve": {
          requireInteractiveOrHostCaller(ctx, "coms.slot.reserve");
          return reserveSpawnSlot(params, callerSid);
        }

        case "slot.release":
        case "coms.slot.release": {
          requireInteractiveOrHostCaller(ctx, "coms.slot.release");
          return releaseSpawnSlot(params, callerSid, ctx.callerRole !== "peer");
        }

        case "waiter.register":
        case "coms.waiter.register": {
          requireInteractiveOrHostCaller(ctx, "coms.waiter.register");
          return registerSpawnWaiter(params, callerSid);
        }

        case "waiter.cancel":
        case "coms.waiter.cancel": {
          requireInteractiveOrHostCaller(ctx, "coms.waiter.cancel");
          return cancelSpawnWaiter(params, callerSid, ctx.callerRole !== "peer");
        }

        case "autostart.acquire":
        case "coms.autostart.acquire": {
          requireAutostartCaller(ctx, "coms.autostart.acquire");
          return acquireAutostartLease(params, callerSid);
        }

        case "autostart.renew":
        case "coms.autostart.renew": {
          requireAutostartCaller(ctx, "coms.autostart.renew");
          return renewAutostartLease(params, callerSid);
        }

        case "autostart.release":
        case "coms.autostart.release": {
          requireAutostartCaller(ctx, "coms.autostart.release");
          return releaseAutostartLease(params, callerSid);
        }

        case "supervision.upsert":
        case "coms.supervision.upsert": {
          requireInteractiveOrHostCaller(ctx, "coms.supervision.upsert");
          return upsertSupervisionRecord(params);
        }

        case "supervision.set_session":
        case "coms.supervision.set_session": {
          return setSupervisionSession(
            params,
            callerSid,
            !ctx.isLoopback || ctx.remoteCaller || isSupervisedPeerCaller(ctx),
          );
        }

        case "supervision.mark_stopped":
        case "coms.supervision.mark_stopped": {
          requireInteractiveOrHostCaller(ctx, "coms.supervision.mark_stopped");
          return markSupervisionStopped(params);
        }

        case "supervision.list":
        case "coms.supervision.list": {
          const project = typeof params.project === "string" ? params.project : undefined;
          return { records: querySupervisionRecords({ project, remoteCaller: ctx.remoteCaller }) };
        }

        case "ping":
        case "coms.ping": {
          const targetSessionId = resolveTargetSessionId(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
          if (!targetSessionId) {
            throw makeRpcError("peer_not_found", "Target peer not found");
          }
          const stored = peersBySession.get(targetSessionId);
          if (hub.isPeerConnected(targetSessionId)) {
            try {
              const live = await hub.invokePeerRpc<{ agent_card?: Record<string, unknown> }>(
                targetSessionId,
                "coms",
                "ping",
                { msg_id: req.msgId, sender_session: callerSid ?? "" },
                5_000,
              );
              if (live?.agent_card) {
                return {
                  type: "pong",
                  msg_id: req.msgId,
                  agent_card: live.agent_card,
                };
              }
            } catch { /* fall back to stored card */ }
          }
          if (!stored) {
            throw makeRpcError("peer_offline", `Peer "${targetSessionId}" is offline`);
          }
          return {
            type: "pong",
            msg_id: req.msgId,
            agent_card: formatPeer(stored.card, ctx.remoteCaller),
          };
        }

        case "describe":
        case "coms.describe": {
          const targetSessionId = resolveTargetSessionId(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
          if (!targetSessionId) {
            throw makeRpcError("peer_not_found", "Target peer not found");
          }
          return await hub.invokePeerRpc(
            targetSessionId,
            "coms",
            "describe",
            { msg_id: req.msgId, sender_session: callerSid ?? "" },
            5_000,
          );
        }

        case "send":
        case "coms.send": {
          return await handleComsSend(
            ctx,
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
        }

        case "broadcast":
        case "coms.broadcast": {
          const rawTargets = Array.isArray(params.targets)
            ? params.targets.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            : [];
          if (rawTargets.length === 0) {
            throw makeRpcError("invalid_params", "coms.broadcast requires non-empty targets array");
          }
          const project =
            (typeof params.project === "string" && params.project.trim()) || callerCard?.project;
          const resolvedIds = new Map<string, string>(); // sessionId -> display name
          const results: Array<{
            target: string;
            targetSessionId?: string;
            msg_id?: string;
            status: "sent" | "queued" | "error";
            error?: string;
          }> = [];

          if (rawTargets.includes("*")) {
            for (const stored of peersBySession.values()) {
              if (!stored.card.online) continue;
              if (stored.card.coms_session_id === callerSid) continue;
              if (stored.card.explicit) continue;
              if (project && stored.card.project !== project) continue;
              resolvedIds.set(stored.card.coms_session_id, stored.card.name);
            }
          }

          for (const t of rawTargets) {
            if (t === "*") continue;
            const sid = resolveTargetSessionId({ target: t, project }, project);
            if (!sid) {
              results.push({ target: t, status: "error", error: `no live agent matching "${t}"` });
              continue;
            }
            const name = peersBySession.get(sid)?.card.name ?? t;
            resolvedIds.set(sid, name);
          }

          await Promise.allSettled(
            Array.from(resolvedIds.entries()).map(async ([sid, name]) => {
              const perTargetMsgId =
                typeof params.msg_id_prefix === "string" && params.msg_id_prefix
                  ? `${params.msg_id_prefix}:${sid}`
                  : `bcast-${crypto.randomUUID()}`;
              try {
                const res = await handleComsSend(
                  ctx,
                  {
                    ...params,
                    msg_id: perTargetMsgId,
                    targetSessionId: sid,
                    queueIfOffline: params.queueIfOffline === true,
                  },
                  project,
                );
                results.push({
                  target: name,
                  targetSessionId: sid,
                  msg_id: String(res.msg_id),
                  status: res.delivery === "queued" ? "queued" : "sent",
                });
              } catch (err: any) {
                results.push({
                  target: name,
                  targetSessionId: sid,
                  status: "error",
                  error: err?.message ?? String(err),
                });
              }
            }),
          );

          const sent = results.filter((r) => r.status === "sent" || r.status === "queued").length;
          const failed = results.length - sent;
          return { results, sent, failed };
        }

        case "reply":
        case "coms.reply": {
          const replyingSession = requirePeerCaller(ctx, "coms.reply");
          const msgId = typeof params.msg_id === "string" ? params.msg_id.trim() : "";
          if (!msgId) {
            throw makeRpcError("invalid_params", "coms.reply requires msg_id");
          }
          const route = replyRoutes.get(msgId);
          if (route && route.targetSessionId !== replyingSession) {
            throw makeRpcError("unauthorized", `Session "${replyingSession}" is not authorized to reply to msg_id "${msgId}"`);
          }
          const targetSessionId = route
            ? route.senderSessionId
            : (typeof req.targetSessionId === "string" && req.targetSessionId) ||
              (typeof params.targetSessionId === "string" && params.targetSessionId.trim()) ||
              "";
          if (!targetSessionId) {
            throw makeRpcError("peer_not_found", `No reply target for msg_id "${msgId}"`);
          }

          // Always derive project strictly from hub-authenticated route or replying peer card —
          // NEVER trust caller-supplied params.project (prevents cross-project reply injection).
          const replyProject =
            route?.project || callerCard?.project || baseSessions.get(replyingSession)?.project || undefined;
          const replySenderName =
            callerCard?.name || (typeof params.sender_name === "string" && params.sender_name.trim()) || undefined;

          // Idempotent dedup for buffered offline replay & queued replies:
          // never swallow distinct live RPCs that reuse a msg_id unless buffered_offline is set.
          if (params.buffered_offline === true && (deliveredReplyMsgIds.has(msgId) || inFlightReplyDeliveries.has(msgId))) {
            return { ok: true, delivered: true, duplicate: true, targetSessionId };
          }
          const existingQueue = replyQueues.get(targetSessionId);
          if (existingQueue?.some((r) => r.msg_id === msgId)) {
            return { ok: true, delivered: false, queued: true, duplicate: true, targetSessionId };
          }

          const replyPayload: QueuedComsReply = {
            msg_id: msgId,
            targetSessionId,
            sender_session: replyingSession,
            sender_endpoint: `${WS_HUB_COMS_ENDPOINT_PREFIX}${replyingSession}`,
            ...(replySenderName ? { sender_name: replySenderName } : {}),
            ...(replyProject ? { project: replyProject } : {}),
            ...(params.buffered_offline === true ? { buffered_offline: true } : {}),
            response: params.response ?? null,
            error: typeof params.error === "string" ? params.error : null,
            ...(Array.isArray(params.queued_msg_ids)
              ? { queued_msg_ids: params.queued_msg_ids.filter((id): id is string => typeof id === "string") }
              : {}),
            ...(Array.isArray(params.your_pending)
              ? { your_pending: params.your_pending as Array<{ msg_id: string; preview: string }> }
              : {}),
            timestamp: typeof params.timestamp === "string" ? params.timestamp : new Date(now()).toISOString(),
          };

          if (hub.isPeerConnected(targetSessionId)) {
            inFlightReplyDeliveries.add(msgId);
            try {
              await hub.invokePeerRpc(
                targetSessionId,
                "coms",
                "reply",
                replyPayload as unknown as Record<string, unknown>,
                10_000,
              );
              deliveredReplyMsgIds.set(msgId, now());
              return { ok: true, delivered: true, targetSessionId };
            } catch (err: any) {
              if (err?.code !== "peer_offline" && err?.code !== "timeout") {
                throw err;
              }
            } finally {
              inFlightReplyDeliveries.delete(msgId);
            }
          }

          // Only allow fallback delivery to an active local orchestrator in the replying peer's
          // own hub-verified project AFTER the post-restart / disconnect grace window elapses.
          const graceRemainingMs = getFallbackGraceRemainingMs(targetSessionId);
          if (graceRemainingMs === 0 && replyProject && callerCard && callerCard.project === replyProject) {
            const fallbackOrchestratorSid = findActiveLocalOrchestrator(replyProject, replyingSession);
            if (fallbackOrchestratorSid) {
              inFlightReplyDeliveries.add(msgId);
              try {
                await hub.invokePeerRpc(
                  fallbackOrchestratorSid,
                  "coms",
                  "reply",
                  {
                    ...replyPayload,
                    targetSessionId: fallbackOrchestratorSid,
                    buffered_offline: true,
                    fallback_delivery: true,
                    original_target_session: targetSessionId,
                  } as unknown as Record<string, unknown>,
                  10_000,
                );
                deliveredReplyMsgIds.set(msgId, now());
                log.info("coms_reply_delivered_to_project_fallback", {
                  msgId,
                  project: replyProject,
                  originalTargetSessionId: targetSessionId,
                  fallbackSessionId: fallbackOrchestratorSid,
                });
                return { ok: true, delivered: true, fallback: true, targetSessionId: fallbackOrchestratorSid };
              } catch (err: any) {
                if (err?.code !== "peer_offline" && err?.code !== "timeout") {
                  throw err;
                }
              } finally {
                inFlightReplyDeliveries.delete(msgId);
              }
            }
          }

          // Sender temporarily disconnected (or within post-restart reconnect grace window) —
          // buffer reply durably for reconnect flush (or fallback drain after grace expires).
          pruneOldRecords();
          const allowBufferedQueueDuringGrace =
            params.buffered_offline === true && Boolean(replyProject && callerCard && callerCard.project === replyProject);
          if (
            !route &&
            !knownPeers.has(targetSessionId) &&
            !peersBySession.has(targetSessionId) &&
            !allowBufferedQueueDuringGrace
          ) {
            return { ok: false, delivered: false, queued: false, reason: "unknown_target", targetSessionId };
          }
          if (!replyQueues.has(targetSessionId) && replyQueues.size >= MAX_OFFLINE_TARGETS) {
            return { ok: false, delivered: false, queued: false, reason: "offline_targets_limit", targetSessionId };
          }
          const q = replyQueues.get(targetSessionId) ?? [];
          if (q.length >= MAX_QUEUE_PER_PEER) {
            return { ok: false, delivered: false, queued: false, reason: "queue_full", targetSessionId };
          }
          q.push(replyPayload);
          replyQueues.set(targetSessionId, q);
          if (!persistState()) {
            q.pop();
            if (q.length === 0) replyQueues.delete(targetSessionId);
            return { ok: false, delivered: false, queued: false, reason: "persist_failed", targetSessionId };
          }
          if (replyProject && callerCard && callerCard.project === replyProject) {
            scheduleFallbackGraceDrain(targetSessionId);
          }
          return { ok: true, delivered: false, queued: true, targetSessionId };
        }

        case "progress":
        case "coms.progress": {
          const caller = requirePeerCaller(ctx, "coms.progress");
          const msgId = typeof params.msg_id === "string" ? params.msg_id.trim() : "";
          const route = msgId ? replyRoutes.get(msgId) : undefined;
          if (route && route.targetSessionId !== caller) {
            throw makeRpcError("unauthorized", `Session "${caller}" is not authorized to report progress for msg_id "${msgId}"`);
          }
          const targetSessionId = route
            ? route.senderSessionId
            : (typeof req.targetSessionId === "string" && req.targetSessionId) ||
              (typeof params.targetSessionId === "string" && params.targetSessionId.trim()) ||
              "";
          if (!targetSessionId || !hub.isPeerConnected(targetSessionId)) {
            return { ok: false, delivered: false };
          }
          try {
            await hub.invokePeerRpc(targetSessionId, "coms", "progress", { ...params, sender_session: caller }, 5_000);
            return { ok: true, delivered: true };
          } catch {
            return { ok: false, delivered: false };
          }
        }

        case "queue":
        case "coms.queue":
        case "queue.inspect":
        case "queue.delete":
        case "queue.edit":
        case "queue.clear":
        case "queue.prioritize": {
          const senderSession = requirePeerCaller(ctx, "coms.queue");
          const derivedAction = req.method.startsWith("queue.")
            ? req.method.slice("queue.".length)
            : typeof params.action === "string"
              ? params.action
              : "";
          const targetSessionId = resolveTargetSessionId(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
          if (!targetSessionId) {
            throw makeRpcError("peer_not_found", "Target peer not found");
          }

          if (hub.isPeerConnected(targetSessionId) && (queues.get(targetSessionId)?.length ?? 0) === 0) {
            return await hub.invokePeerRpc(
              targetSessionId,
              "coms",
              "queue_manage",
              {
                ...params,
                action: derivedAction,
                sender_session: senderSession,
              },
              10_000,
            );
          }

          return handleHubQueueManage(targetSessionId, senderSession, {
            ...params,
            action: derivedAction,
          });
        }

        case "task_update":
        case "coms.task_update": {
          const targetSessionId = resolveTargetSessionId(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
          if (!targetSessionId || !hub.isPeerConnected(targetSessionId)) {
            return { ok: false, delivered: false };
          }
          await hub.invokePeerRpc(targetSessionId, "coms", "task_update", params, 5_000);
          return { ok: true, delivered: true };
        }

        case "task_manage":
        case "coms.task_manage": {
          const targetSessionId = resolveTargetSessionId(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerCard?.project,
          );
          if (!targetSessionId || !hub.isPeerConnected(targetSessionId)) {
            throw makeRpcError("peer_offline", `Peer "${targetSessionId || "unknown"}" is offline`);
          }
          const taskMsgId = typeof params.msg_id === "string" ? params.msg_id.trim() : "";
          if (taskMsgId && callerSid) {
            replyRoutes.set(taskMsgId, {
              senderSessionId: callerSid,
              targetSessionId,
              createdAt: now(),
            });
          }
          return await hub.invokePeerRpc(
            targetSessionId,
            "coms",
            "task_manage",
            callerSid ? { ...params, sender_session: callerSid } : params,
            10_000,
          );
        }

        case "shutdown":
        case "coms.shutdown": {
          return await executeShutdownRequest(
            { ...params, ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}) },
            callerSid,
          );
        }

        default:
          throw makeRpcError("method_not_found", `Unknown coms RPC method: ${req.method}`);
      }
    },
  };
}

// ── Confirm Domain Handler ───────────────────────────────────────────────

interface ConfirmTokenRecord {
  tokenId: string;
  tokenHash: Buffer;
  parentSessionId: string;
  agentName: string;
  mode: "sync" | "async";
  cwd: string;
  revoked: boolean;
  activeSelects: number;
  createdAt: number;
}

interface PendingConfirmRequest {
  requestId: string;
  parentSessionId: string;
  tokenId: string;
  resolve: (result: {
    ok: boolean;
    value?: string | null;
    persisted?: Record<string, unknown>;
    error?: string;
    afkNote?: string;
  }) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sanitizeConfirmPersisted(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  if (p.attempted !== true || typeof p.ok !== "boolean") return undefined;
  const out: Record<string, unknown> = { attempted: true, ok: p.ok };
  if (p.scope === "project" || p.scope === "global") out.scope = p.scope;
  if (
    p.reason === "corrupt" ||
    p.reason === "write_failed" ||
    p.reason === "trust_unknown" ||
    p.reason === "project_untrusted" ||
    p.reason === "forbidden"
  ) {
    out.reason = p.reason;
  }
  if (typeof p.error === "string" && p.error.length <= 512) out.error = p.error;
  if (typeof p.savedCount === "number" && Number.isInteger(p.savedCount) && p.savedCount >= 0) {
    out.savedCount = p.savedCount;
  }
  if (typeof p.failedCount === "number" && Number.isInteger(p.failedCount) && p.failedCount >= 0) {
    out.failedCount = p.failedCount;
  }
  return out;
}

export function createConfirmHandler(opts: ConfirmHandlerOptions): ConfirmDomainHandler {
  const { hub } = opts;
  const now = opts.now ?? Date.now;

  const tokens = new Map<string, ConfirmTokenRecord>();
  const pendingRequests = new Map<string, PendingConfirmRequest>();

  function findTokenConstantTime(provided: unknown): ConfirmTokenRecord | null {
    if (typeof provided !== "string" || provided.length === 0) return null;
    const candidateHash = sha256Digest(provided);
    let matched: ConfirmTokenRecord | null = null;
    for (const rec of tokens.values()) {
      if (
        !rec.revoked &&
        rec.tokenHash.length === candidateHash.length &&
        crypto.timingSafeEqual(rec.tokenHash, candidateHash)
      ) {
        matched = rec;
      }
    }
    return matched;
  }

  function failPendingForToken(tokenId: string, error: string): void {
    for (const [reqId, pending] of pendingRequests) {
      if (pending.tokenId !== tokenId) continue;
      clearTimeout(pending.timer);
      pendingRequests.delete(reqId);
      pending.resolve({ ok: false, error });
    }
  }

  function failPendingForParent(parentSessionId: string, error: string): void {
    for (const [reqId, pending] of pendingRequests) {
      if (pending.parentSessionId !== parentSessionId) continue;
      clearTimeout(pending.timer);
      pendingRequests.delete(reqId);
      pending.resolve({ ok: false, error });
    }
  }

  function revokeToken(tokenId: string): boolean {
    const rec = tokens.get(tokenId);
    if (!rec) return false;
    rec.revoked = true;
    tokens.delete(tokenId);
    failPendingForToken(tokenId, "unauthorized");
    log.debug("confirm_token_revoked", { tokenId, parentSessionId: rec.parentSessionId });
    return true;
  }

  return {
    domain: "confirm",
    handlesTargetedRpc: true,

    isActiveToken: (token) => findTokenConstantTime(token) !== null,

    activeTokenCount(): number {
      return tokens.size;
    },

    pendingRequestCount(): number {
      return pendingRequests.size;
    },

    getStatusSnapshot(): { activeTokens: number; pendingRequests: number } {
      return {
        activeTokens: tokens.size,
        pendingRequests: pendingRequests.size,
      };
    },

    onPeerDisconnect(sessionId: string): void {
      const ownedTokenIds: string[] = [];
      for (const [tokenId, rec] of tokens) {
        if (rec.parentSessionId === sessionId) ownedTokenIds.push(tokenId);
      }
      for (const tokenId of ownedTokenIds) {
        tokens.delete(tokenId);
      }
      failPendingForParent(sessionId, "parent_disconnected");
      if (ownedTokenIds.length > 0) {
        log.info("confirm_tokens_revoked_on_disconnect", {
          parentSessionId: sessionId,
          count: ownedTokenIds.length,
        });
      }
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const params = req.params ?? {};

      switch (req.method) {
        case "issue_token":
        case "confirm.issue_token": {
          if (ctx.callerRole !== "peer" || !ctx.callerSessionId) {
            throw makeRpcError("unauthorized", "Only connected peer sessions can issue confirm tokens");
          }
          const agentName = typeof params.agentName === "string" && params.agentName.trim()
            ? stripControlChars(params.agentName.trim(), false).slice(0, 128)
            : "subagent";
          const mode: "sync" | "async" = params.mode === "async" ? "async" : "sync";
          const cwd = typeof params.cwd === "string" ? stripControlChars(params.cwd, false).slice(0, 512) : "";

          const providedToken = typeof params.confirmToken === "string" ? params.confirmToken.trim() : "";
          if (providedToken) {
            if (!/^[0-9a-f]{64}$/.test(providedToken)) {
              throw makeRpcError("invalid_request", "confirmToken must be a 64-character lowercase hex string");
            }
            if (findTokenConstantTime(providedToken)) {
              throw makeRpcError("invalid_request", "Duplicate confirmToken");
            }
          }
          const tokenId = `cfmtok_${crypto.randomBytes(8).toString("hex")}`;
          const confirmToken = providedToken || crypto.randomBytes(32).toString("hex");
          tokens.set(tokenId, {
            tokenId,
            tokenHash: sha256Digest(confirmToken),
            parentSessionId: ctx.callerSessionId,
            agentName,
            mode,
            cwd,
            revoked: false,
            activeSelects: 0,
            createdAt: now(),
          });
          log.debug("confirm_token_issued", {
            tokenId,
            parentSessionId: ctx.callerSessionId,
            agentName,
            mode,
          });
          return {
            confirmToken,
            tokenId,
            parentSessionId: ctx.callerSessionId,
          };
        }

        case "revoke_token":
        case "confirm.revoke_token": {
          const tokenId = typeof params.tokenId === "string" ? params.tokenId.trim() : "";
          const rec = tokens.get(tokenId);
          if (!rec) return { ok: true, revoked: false };
          if (ctx.callerSessionId && rec.parentSessionId !== ctx.callerSessionId) {
            throw makeRpcError("unauthorized", "Cannot revoke another session's confirm token");
          }
          return { ok: true, revoked: revokeToken(tokenId) };
        }

        case "request":
        case "confirm.request": {
          const rec = findTokenConstantTime(params.confirmToken ?? params.token);
          if (!rec) {
            log.warn("confirm_request_unauthorized");
            return { ok: false, error: "unauthorized" };
          }

          const promptType = params.type;
          if (promptType !== "select" && promptType !== "notify") {
            return { ok: false, error: "invalid_request" };
          }

          if (!hub.isPeerConnected(rec.parentSessionId)) {
            return { ok: false, error: "parent_offline" };
          }

          if (promptType === "notify") {
            const message =
              typeof params.message === "string"
                ? stripControlChars(params.message, true).slice(0, MAX_CONFIRM_TITLE_CHARS)
                : "";
            const level: "info" | "warning" | "error" =
              params.level === "warning" || params.level === "error" ? params.level : "info";
            const timeoutMs =
              typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
                ? Math.min(params.timeoutMs, 30_000)
                : DEFAULT_CONFIRM_NOTIFY_TIMEOUT_MS;
            try {
              const res = await hub.invokePeerRpc<{ ok?: boolean; error?: string }>(
                rec.parentSessionId,
                "confirm",
                "prompt",
                {
                  requestId: `cfm_${crypto.randomUUID()}`,
                  type: "notify",
                  agentName: rec.agentName,
                  mode: rec.mode,
                  cwd: rec.cwd,
                  message,
                  level,
                },
                timeoutMs,
              );
              return res?.ok === false ? { ok: false, error: res.error ?? "notify_failed" } : { ok: true };
            } catch (err: any) {
              return { ok: false, error: err?.code ?? "parent_error" };
            }
          }

          // promptType === "select"
          if (
            typeof params.title !== "string" ||
            !Array.isArray(params.options) ||
            params.options.length === 0 ||
            !params.options.every((opt) => typeof opt === "string")
          ) {
            return { ok: false, error: "invalid_request" };
          }

          const rawTitle = stripControlChars(params.title, true);
          const rawOptions = (params.options as string[]).map((opt) => stripControlChars(opt, false));
          if (
            rawTitle.length > MAX_CONFIRM_TITLE_CHARS ||
            rawOptions.length > MAX_CONFIRM_OPTIONS_COUNT ||
            rawOptions.some((opt) => opt.length > MAX_CONFIRM_OPTION_CHARS)
          ) {
            return { ok: false, error: "invalid_request" };
          }

          const selectOptions = rawOptions.filter((opt) => opt.length > 0);
          if (selectOptions.length === 0) {
            return { ok: false, error: "invalid_request" };
          }

          let forwardPersistAllowlist: Record<string, unknown> | undefined;
          if (params.persistAllowlist !== undefined) {
            const rawPa = params.persistAllowlist;
            if (!rawPa || typeof rawPa !== "object" || Array.isArray(rawPa)) {
              return { ok: false, error: "invalid_request" };
            }
            const paObj = rawPa as Record<string, unknown>;
            if (typeof paObj.key !== "string" || !ALLOWLIST_SETTING_KEYS.has(paObj.key)) {
              return { ok: false, error: "invalid_request" };
            }
            const rawOptMap = paObj.options;
            if (!rawOptMap || typeof rawOptMap !== "object" || Array.isArray(rawOptMap)) {
              return { ok: false, error: "invalid_request" };
            }
            const mapEntries = Object.entries(rawOptMap as Record<string, unknown>);
            if (mapEntries.length === 0 || mapEntries.length > MAX_CONFIRM_OPTIONS_COUNT) {
              return { ok: false, error: "invalid_request" };
            }
            const optionSet = new Set(selectOptions);
            const cleanOptMap: Record<string, unknown> = {};
            for (const [optLabel, rawTarget] of mapEntries) {
              if (!optionSet.has(optLabel) || !rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
                return { ok: false, error: "invalid_request" };
              }
              const target = rawTarget as Record<string, unknown>;
              if (target.scope !== "project" && target.scope !== "global") {
                return { ok: false, error: "invalid_request" };
              }
              const hasEntry = target.entry !== undefined;
              const hasEntries = target.entries !== undefined;
              if (hasEntry === hasEntries) {
                return { ok: false, error: "invalid_request" };
              }
              if (hasEntry) {
                if (
                  typeof target.entry !== "string" ||
                  target.entry.trim().length === 0 ||
                  target.entry.length > MAX_CONFIRM_TITLE_CHARS
                ) {
                  return { ok: false, error: "invalid_request" };
                }
                cleanOptMap[optLabel] = { scope: target.scope, entry: target.entry };
              } else {
                if (
                  paObj.key !== "dangerous_command_allowlist" ||
                  !Array.isArray(target.entries) ||
                  target.entries.length === 0 ||
                  target.entries.length > MAX_CONFIRM_OPTIONS_COUNT ||
                  !target.entries.every(
                    (item) => typeof item === "string" && item.trim().length > 0 && item.length <= MAX_CONFIRM_TITLE_CHARS,
                  )
                ) {
                  return { ok: false, error: "invalid_request" };
                }
                cleanOptMap[optLabel] = { scope: target.scope, entries: [...target.entries] };
              }
            }
            forwardPersistAllowlist = { key: paObj.key, options: cleanOptMap };
          }

          if (rec.activeSelects >= 1) {
            return { ok: false, error: "busy" };
          }
          rec.activeSelects++;

          const requestId = `cfm_${crypto.randomUUID()}`;
          const timeoutMs =
            typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
              ? Math.min(params.timeoutMs, 360_000)
              : DEFAULT_CONFIRM_SELECT_TIMEOUT_MS;

          try {
            const result = await new Promise<{
              ok: boolean;
              value?: string | null;
              persisted?: Record<string, unknown>;
              error?: string;
              afkNote?: string;
            }>((resolve) => {
              let settled = false;
              const finish = (res: {
                ok: boolean;
                value?: string | null;
                persisted?: Record<string, unknown>;
                error?: string;
                afkNote?: string;
              }) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                pendingRequests.delete(requestId);
                resolve(res);
              };

              const timer = setTimeout(() => {
                finish({ ok: false, error: "timeout" });
              }, timeoutMs);
              if (typeof timer.unref === "function") timer.unref();

              pendingRequests.set(requestId, {
                requestId,
                parentSessionId: rec.parentSessionId,
                tokenId: rec.tokenId,
                resolve: finish,
                timer,
              });

              void hub
                .invokePeerRpc<{
                  ok?: boolean;
                  value?: string | null;
                  persisted?: unknown;
                  error?: string;
                  afkNote?: string;
                  deferred?: boolean;
                }>(
                  rec.parentSessionId,
                  "confirm",
                  "prompt",
                  {
                    requestId,
                    tokenId: rec.tokenId,
                    type: "select",
                    agentName: rec.agentName,
                    mode: rec.mode,
                    cwd: rec.cwd,
                    title: rawTitle,
                    options: selectOptions,
                    ...(forwardPersistAllowlist ? { persistAllowlist: forwardPersistAllowlist } : {}),
                    timeoutMs,
                    expiresAt: now() + timeoutMs,
                  },
                  timeoutMs,
                )
                .then((parentRes) => {
                  // Parent may either return the decision inline OR return `{ deferred: true }`
                  // and submit `confirm.response` asynchronously.
                  if (parentRes && parentRes.deferred === true) return;
                  if (!parentRes || typeof parentRes !== "object" || typeof parentRes.ok !== "boolean") {
                    finish({ ok: false, error: "malformed_response" });
                    return;
                  }
                  if (!parentRes.ok) {
                    finish({
                      ok: false,
                      error: typeof parentRes.error === "string" ? parentRes.error : "denied",
                      ...(typeof parentRes.afkNote === "string" ? { afkNote: parentRes.afkNote } : {}),
                    });
                    return;
                  }
                  const val = parentRes.value ?? null;
                  if (val !== null && (typeof val !== "string" || !selectOptions.includes(val))) {
                    finish({ ok: false, error: "invalid_selection" });
                    return;
                  }
                  const persisted = sanitizeConfirmPersisted(parentRes.persisted);
                  finish({ ok: true, value: val, ...(persisted ? { persisted } : {}) });
                })
                .catch((err: any) => {
                  finish({ ok: false, error: err?.code ?? "parent_error" });
                });
            });
            return result;
          } finally {
            rec.activeSelects = Math.max(0, rec.activeSelects - 1);
          }
        }

        case "response":
        case "confirm.response": {
          const requestId = typeof params.requestId === "string" ? params.requestId.trim() : "";
          const pending = pendingRequests.get(requestId);
          if (!pending) {
            return { ok: false, error: "not_found" };
          }
          if (!ctx.callerSessionId || ctx.callerSessionId !== pending.parentSessionId) {
            log.warn("confirm_response_unauthorized", {
              requestId,
              callerSessionId: ctx.callerSessionId ?? null,
            });
            throw makeRpcError("unauthorized", "Only the owning parent session can respond to a confirmation request");
          }
          const ok = params.ok === true;
          const persisted = ok ? sanitizeConfirmPersisted(params.persisted) : undefined;
          pending.resolve({
            ok,
            ...(ok ? { value: typeof params.value === "string" ? params.value : null } : {}),
            ...(persisted ? { persisted } : {}),
            ...(!ok ? { error: typeof params.error === "string" ? params.error : "denied" } : {}),
            ...(typeof params.afkNote === "string" ? { afkNote: params.afkNote } : {}),
          });
          hub.broadcastEvent({
            domain: "confirm",
            event: "confirm.resolved",
            sessionId: pending.parentSessionId,
            payload: { requestId, ok },
          });
          return { ok: true };
        }

        default:
          throw makeRpcError("method_not_found", `Unknown confirm RPC method: ${req.method}`);
      }
    },
  };
}
