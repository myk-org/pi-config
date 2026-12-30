/**
 * Shared wire protocol types, validation, and redaction helpers for `pi-ws-server`.
 *
 * Pure protocol module — zero imports from higher extension layers.
 */

import * as path from "node:path";

export const WS_HUB_PROTOCOL_VERSION = 1;
export const DEFAULT_PI_WS_PORT = 19192;
export const MAX_WS_HUB_FRAME_BYTES = 16 * 1024 * 1024;
/** Exit code emitted by supervised COMS peers when requesting a clean supervisor `--continue` restart on `session.reload`. */
export const WS_HUB_PEER_RELOAD_EXIT_CODE = 75;

export type WsHubDomain = "session" | "runtime" | "task" | "coms" | "diff" | "confirm" | "machines" | "usage";
export type WsHubBackend = "native" | "podman";
export type WsHubRole = "peer" | "client";
export type WsHubSessionStatus = "idle" | "working" | "waiting_for_input";

export const WS_HUB_DOMAINS: readonly WsHubDomain[] = ["session", "runtime", "task", "coms", "diff", "confirm", "machines", "usage"] as const;
export const WS_HUB_MACHINES_CHANGED_EVENT = "machines.changed" as const;
export const WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT = "machines.rex_status_updated" as const;

const WS_HUB_DOMAIN_SET = new Set<string>(WS_HUB_DOMAINS);
const WS_HUB_STATUS_SET = new Set<string>(["idle", "working", "waiting_for_input"]);

export interface WsHubRepoWorktree {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  /** Number of uncommitted files, or `null` when Git could not tell. */
  changedFiles: number | null;
  /** Whether HEAD has commits that no `origin` branch has, or `null` when Git could not tell. */
  unpushed: boolean | null;
}

/** Repo identity and local Git state of a session. Older peers do not send it. */
export interface WsHubRepoState {
  /** `host/path` of the `origin` remote, without scheme, credentials, or `.git`. Absent without a usable `origin`. */
  origin?: string;
  /** Empty when the folder of the session is not a Git repo. */
  worktrees: WsHubRepoWorktree[];
}

export interface WsHubSessionRecord {
  sessionId: string;
  project: string;
  cwd: string;
  cname?: string;
  purpose?: string;
  machine: string;
  /** Authoritatively stamped `true` by the hub when authenticated via a remote machine token. */
  remote?: boolean;
  /** Caller's live local Rex terminal block ID (`$REX_BLOCK`) for interactive local sessions only (omitted for remote callers). */
  rexBlock?: string;
  backend: WsHubBackend;
  supervised: boolean;
  pid?: number;
  branch?: string;
  repo?: WsHubRepoState;
  model?: string;
  subagentChild?: boolean;
  parentSessionId?: string;
  subagentAgent?: string;
  subagentName?: string;
  status: WsHubSessionStatus;
  capabilities: WsHubDomain[];
  connectedAt: string;
  lastSeenAt: string;
}

export type WsHubSessionPatch = Partial<
  Pick<WsHubSessionRecord, "cwd" | "cname" | "purpose" | "branch" | "repo" | "model" | "status" | "capabilities">
>;

export interface WsHubHelloMessage {
  type: "hello";
  protocolVersion: number;
  sessionId: string;
  project: string;
  cwd: string;
  cname?: string;
  purpose?: string;
  machine?: string;
  hostname?: string;
  backend?: WsHubBackend;
  supervised?: boolean;
  pid?: number;
  branch?: string;
  repo?: WsHubRepoState;
  model?: string;
  subagentChild?: boolean;
  parentSessionId?: string;
  subagentAgent?: string;
  subagentName?: string;
  rexBlock?: string;
  capabilities?: WsHubDomain[];
}

export interface WsHubWelcomeMessage {
  type: "welcome";
  protocolVersion: number;
  serverId: string;
  role: WsHubRole;
  sessionId?: string;
  capabilities: WsHubDomain[];
  /** Per-connection secret proving ownership of `sessionId` to peer-facing HTTP routes (peer role only). */
  sessionSecret?: string;
}

export interface WsHubSessionUpdateMessage {
  type: "session.update";
  sessionId: string;
  patch: WsHubSessionPatch;
}

export interface WsHubRpcRequestMessage {
  type: "rpc.request";
  msgId: string;
  domain: WsHubDomain;
  method: string;
  targetSessionId?: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface WsHubRpcResponseMessage {
  type: "rpc.response";
  msgId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface WsHubEventMessage {
  type: "event";
  domain: WsHubDomain;
  event: string;
  sessionId?: string;
  payload?: unknown;
  ts: string;
}

export interface WsHubPingPongMessage {
  type: "ping" | "pong";
  ts: number;
}

export type WsHubMessage =
  | WsHubHelloMessage
  | WsHubWelcomeMessage
  | WsHubSessionUpdateMessage
  | WsHubRpcRequestMessage
  | WsHubRpcResponseMessage
  | WsHubEventMessage
  | WsHubPingPongMessage;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v: unknown, maxLen = 256): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= maxLen;
}

export function isValidWsHubDomain(v: unknown): v is WsHubDomain {
  return typeof v === "string" && WS_HUB_DOMAIN_SET.has(v);
}

/** Valid session ID: 1–512 chars, no control characters or whitespace. */
export function isValidSessionId(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1 || v.length > 512) return false;
  return !/[\x00-\x1f\x7f\s]/.test(v);
}

/** `host[:port]/path`. Rejects `@`, `?` and `#`, so a remote URL that still has credentials never passes. */
const REPO_ORIGIN_RE = /^[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s/@:?#\\]+)+$/;
const MAX_REPO_WORKTREES = 200;

export function isValidRepoOrigin(v: unknown): v is string {
  return isNonEmptyString(v, 512) && REPO_ORIGIN_RE.test(v);
}

function parseRepoState(v: unknown): WsHubRepoState | null {
  if (!isPlainObject(v) || !Array.isArray(v.worktrees)) return null;
  const worktrees: WsHubRepoWorktree[] = [];
  for (const wt of v.worktrees.slice(0, MAX_REPO_WORKTREES)) {
    if (!isPlainObject(wt) || !isNonEmptyString(wt.path, 4096)) continue;
    const changed = wt.changedFiles;
    worktrees.push({
      path: wt.path,
      branch: isNonEmptyString(wt.branch, 1024) ? wt.branch : null,
      head: isNonEmptyString(wt.head, 64) ? wt.head : "",
      isMain: wt.isMain === true,
      changedFiles: typeof changed === "number" && Number.isSafeInteger(changed) && changed >= 0 ? changed : null,
      unpushed: typeof wt.unpushed === "boolean" ? wt.unpushed : null,
    });
  }
  return { ...(isValidRepoOrigin(v.origin) ? { origin: v.origin } : {}), worktrees };
}

function parseCapabilities(v: unknown): WsHubDomain[] | null {
  if (!Array.isArray(v) || v.length > 64) return null;
  const out: WsHubDomain[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !item.trim()) return null;
    if (!isValidWsHubDomain(item)) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function parseWsHubMessage(raw: string): WsHubMessage | null {
  if (typeof raw !== "string") return null;
  if (Buffer.byteLength(raw, "utf8") > MAX_WS_HUB_FRAME_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== "string") return null;

  switch (parsed.type) {
    case "hello": {
      if (
        typeof parsed.protocolVersion !== "number" ||
        !Number.isInteger(parsed.protocolVersion) ||
        parsed.protocolVersion < 1 ||
        !isValidSessionId(parsed.sessionId) ||
        !isNonEmptyString(parsed.project, 256) ||
        typeof parsed.cwd !== "string"
      ) {
        return null;
      }
      if (parsed.backend !== undefined && parsed.backend !== "native" && parsed.backend !== "podman") {
        return null;
      }
      if (parsed.capabilities !== undefined && parseCapabilities(parsed.capabilities) === null) {
        return null;
      }
      if (parsed.pid !== undefined && (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0)) {
        return null;
      }
      const msg: WsHubHelloMessage = {
        type: "hello",
        protocolVersion: parsed.protocolVersion,
        sessionId: parsed.sessionId,
        project: parsed.project,
        cwd: parsed.cwd,
      };
      if (typeof parsed.cname === "string") msg.cname = parsed.cname;
      if (typeof parsed.purpose === "string") msg.purpose = parsed.purpose;
      if (typeof parsed.machine === "string") msg.machine = parsed.machine;
      if (typeof parsed.hostname === "string") msg.hostname = parsed.hostname;
      if (parsed.backend) msg.backend = parsed.backend;
      if (typeof parsed.supervised === "boolean") msg.supervised = parsed.supervised;
      if (typeof parsed.pid === "number") msg.pid = parsed.pid;
      if (typeof parsed.branch === "string") msg.branch = parsed.branch;
      const repo = parseRepoState(parsed.repo);
      if (repo) msg.repo = repo;
      if (typeof parsed.model === "string") msg.model = parsed.model;
      if (typeof parsed.subagentChild === "boolean") msg.subagentChild = parsed.subagentChild;
      if (typeof parsed.parentSessionId === "string" && parsed.parentSessionId.trim()) {
        msg.parentSessionId = parsed.parentSessionId.trim();
      }
      if (typeof parsed.subagentAgent === "string" && parsed.subagentAgent.trim()) {
        msg.subagentAgent = parsed.subagentAgent.trim();
      }
      if (typeof parsed.subagentName === "string" && parsed.subagentName.trim()) {
        msg.subagentName = parsed.subagentName.trim();
      }
      if (typeof parsed.rexBlock === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(parsed.rexBlock.trim())) {
        msg.rexBlock = parsed.rexBlock.trim();
      }
      if (parsed.capabilities !== undefined) msg.capabilities = parseCapabilities(parsed.capabilities)!;
      return msg;
    }

    case "welcome": {
      const caps = parseCapabilities(parsed.capabilities);
      if (
        typeof parsed.protocolVersion !== "number" ||
        !Number.isInteger(parsed.protocolVersion) ||
        parsed.protocolVersion < 1 ||
        !isNonEmptyString(parsed.serverId, 128) ||
        (parsed.role !== "peer" && parsed.role !== "client") ||
        caps === null
      ) {
        return null;
      }
      if (parsed.sessionId !== undefined && !isValidSessionId(parsed.sessionId)) return null;
      const msg: WsHubWelcomeMessage = {
        type: "welcome",
        protocolVersion: parsed.protocolVersion,
        serverId: parsed.serverId,
        role: parsed.role,
        capabilities: caps,
      };
      if (typeof parsed.sessionId === "string") msg.sessionId = parsed.sessionId;
      if (
        typeof parsed.sessionSecret === "string" && // pragma: allowlist secret
        parsed.sessionSecret.trim().length > 0 && // pragma: allowlist secret
        parsed.sessionSecret.length <= 256 // pragma: allowlist secret
      ) {
        msg.sessionSecret = parsed.sessionSecret; // pragma: allowlist secret
      }
      return msg;
    }

    case "session.update": {
      if (!isValidSessionId(parsed.sessionId) || !isPlainObject(parsed.patch)) return null;
      const rawPatch = parsed.patch;
      const patch: WsHubSessionPatch = {};
      if (rawPatch.cwd !== undefined) {
        if (typeof rawPatch.cwd !== "string") return null;
        patch.cwd = rawPatch.cwd;
      }
      if (rawPatch.cname !== undefined) {
        if (typeof rawPatch.cname !== "string") return null;
        patch.cname = rawPatch.cname;
      }
      if (rawPatch.purpose !== undefined) {
        if (typeof rawPatch.purpose !== "string") return null;
        patch.purpose = rawPatch.purpose;
      }
      if (rawPatch.branch !== undefined) {
        if (typeof rawPatch.branch !== "string") return null;
        patch.branch = rawPatch.branch;
      }
      const repo = parseRepoState(rawPatch.repo);
      if (repo) patch.repo = repo;
      if (rawPatch.model !== undefined) {
        if (typeof rawPatch.model !== "string") return null;
        patch.model = rawPatch.model;
      }
      if (rawPatch.status !== undefined) {
        if (typeof rawPatch.status !== "string" || !WS_HUB_STATUS_SET.has(rawPatch.status)) return null;
        patch.status = rawPatch.status as WsHubSessionStatus;
      }
      if (rawPatch.capabilities !== undefined) {
        const caps = parseCapabilities(rawPatch.capabilities);
        if (caps === null) return null;
        patch.capabilities = caps;
      }
      return { type: "session.update", sessionId: parsed.sessionId, patch };
    }

    case "rpc.request": {
      if (
        !isNonEmptyString(parsed.msgId, 128) ||
        !isValidWsHubDomain(parsed.domain) ||
        !isNonEmptyString(parsed.method, 128)
      ) {
        return null;
      }
      if (parsed.targetSessionId !== undefined && !isValidSessionId(parsed.targetSessionId)) return null;
      if (parsed.params !== undefined && !isPlainObject(parsed.params)) return null;
      if (
        parsed.timeoutMs !== undefined &&
        (typeof parsed.timeoutMs !== "number" || !Number.isFinite(parsed.timeoutMs) || parsed.timeoutMs <= 0)
      ) {
        return null;
      }
      const msg: WsHubRpcRequestMessage = {
        type: "rpc.request",
        msgId: parsed.msgId,
        domain: parsed.domain,
        method: parsed.method,
      };
      if (typeof parsed.targetSessionId === "string") msg.targetSessionId = parsed.targetSessionId;
      if (parsed.params !== undefined) msg.params = parsed.params;
      if (typeof parsed.timeoutMs === "number") msg.timeoutMs = parsed.timeoutMs;
      return msg;
    }

    case "rpc.response": {
      if (!isNonEmptyString(parsed.msgId, 128) || typeof parsed.ok !== "boolean") return null;
      let errObj: { code: string; message: string } | undefined;
      if (parsed.error !== undefined) {
        if (
          !isPlainObject(parsed.error) ||
          !isNonEmptyString(parsed.error.code, 128) ||
          typeof parsed.error.message !== "string"
        ) {
          return null;
        }
        errObj = { code: parsed.error.code, message: parsed.error.message };
      }
      const msg: WsHubRpcResponseMessage = {
        type: "rpc.response",
        msgId: parsed.msgId,
        ok: parsed.ok,
      };
      if ("result" in parsed && parsed.result !== undefined) msg.result = parsed.result;
      if (errObj) msg.error = errObj;
      return msg;
    }

    case "event": {
      if (
        !isValidWsHubDomain(parsed.domain) ||
        !isNonEmptyString(parsed.event, 128) ||
        !isNonEmptyString(parsed.ts, 64)
      ) {
        return null;
      }
      if (parsed.sessionId !== undefined && !isValidSessionId(parsed.sessionId)) return null;
      const msg: WsHubEventMessage = {
        type: "event",
        domain: parsed.domain,
        event: parsed.event,
        ts: parsed.ts,
      };
      if (typeof parsed.sessionId === "string") msg.sessionId = parsed.sessionId;
      if ("payload" in parsed && parsed.payload !== undefined) msg.payload = parsed.payload;
      return msg;
    }

    case "ping":
    case "pong": {
      if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) return null;
      return { type: parsed.type, ts: parsed.ts };
    }

    default:
      return null;
  }
}

function lastPathSegment(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  return trimmed ? path.posix.basename(trimmed.replace(/\\/g, "/")) || "." : "";
}

/** Reduce the absolute worktree paths of a repo state to their folder names. */
export function redactRepoStateForRemote(repo: WsHubRepoState): WsHubRepoState {
  return { ...repo, worktrees: repo.worktrees.map((wt) => ({ ...wt, path: lastPathSegment(wt.path) })) };
}

/**
 * Redact host-sensitive fields from a session record before returning it to remote callers:
 * reduces absolute host paths (`cwd`, worktrees) to their final directory basename and omits host `pid`.
 */
export function redactSessionForRemote(s: WsHubSessionRecord): WsHubSessionRecord {
  const { pid: _pid, rexBlock: _rexBlock, ...rest } = s;
  return {
    ...rest,
    cwd: lastPathSegment(s.cwd),
    ...(s.repo ? { repo: redactRepoStateForRemote(s.repo) } : {}),
  };
}

/** A remote peer sends its memory changes here. */
export const WS_HUB_MEMORY_PATH = "/api/coms/memory";
/** Renewed logins for a remote peer. */
export const WS_HUB_LOGINS_PATH = "/api/coms/logins";

/** Routes that a connected machine uses like a program on the machine of the hub: read the state, start and stop peers and the web servers, reload. */
export function isConnectedMachineHttpPath(pathname: string): boolean {
  return /^\/api\/(?:sessions|peers|agents|reload|servers|tokens(?:\/.*)?|coms\/(?:peers|capacity|shutdown|(?:slots|waiters|supervision)(?:\/.*)?))$/.test(pathname);
}

/** The HTTP routes that a remote peer may call with its token, directly or through a Rex tunnel. */
export function isPeerAuthorizedComsHttpRoute(method: string, pathname: string): boolean {
  return (
    (method === "GET" && pathname === "/api/coms/peers") ||
    (method === "POST" &&
      (pathname === WS_HUB_MEMORY_PATH ||
        pathname === WS_HUB_LOGINS_PATH ||
        pathname === "/api/coms/autostart/acquire" ||
        pathname === "/api/coms/autostart/renew" ||
        pathname === "/api/coms/autostart/release"))
  );
}
