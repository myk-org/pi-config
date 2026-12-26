/**
 * `pi-ws-server` client bridge for the PiDash Discord bot.
 *
 * Connects to `pi-ws-server` (`/ws/client` + `/api/*` with optional bearer token)
 * as the sole session/event/RPC source (zero fallback to PiDash in-process `piClients`).
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports; never creates a
 * WebSocket server.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { getSetting } from "../orchestrator/project-settings.ts";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  parseBindAddress,
  resolveLocalProbeHost,
} from "../shared/lan-host.ts";
import { createLogger, type Logger } from "../shared/logger.ts";
import {
  applyTranscriptEvent,
  type TranscriptRefs,
  type TranscriptSink,
} from "../shared/pidash-transcript-reducer.ts";
import type { ChatMessage, TokenUsage } from "../shared/types.ts";
import { createWsHubClient, type WsHubClient } from "../shared/ws-hub-client.ts";
import {
  DEFAULT_PI_WS_PORT,
  type WsHubBackend,
  type WsHubDomain,
  type WsHubEventMessage,
  type WsHubSessionPatch,
  type WsHubSessionRecord,
  type WsHubSessionStatus,
} from "../shared/ws-hub-protocol.ts";

const log = createLogger("pidash-discord-ws");

const MAX_LOCKFILE_BYTES = 4096;
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 2500;
export const MAX_VIEW_MESSAGES = 1000;

const TASK_COMMAND_METHODS: Record<string, string> = {
  "tasks-list": "list",
  "task-list": "list",
  "task.list": "list",
  "tasks-get": "get",
  "task-get": "get",
  "task.get": "get",
  "tasks-create": "create",
  "task-create": "create",
  "task.create": "create",
  "tasks-update": "update",
  "task-update": "update",
  "task.update": "update",
  "tasks-delete": "delete",
  "task-delete": "delete",
  "task.delete": "delete",
};

const DIRECT_WATCHER_PANEL_TYPES = new Set([
  "sessions-list",
  "models-list",
  "qa-list",
  "qa-jump-result",
  "session_tree",
  "worktrees-list",
  "worktrees-detail",
  "worktrees-op-result",
  "snapshot-op-result",
  "new-session-result",
]);

export interface ResolvePiWsHubTargetOptions {
  url?: string;
  port?: number;
  bind?: string;
  lockfilePath?: string;
  token?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface PiWsHubTarget {
  httpBase: string;
  wsClientUrl: string;
  host: string;
  port: number;
  bind: string;
  token: string | undefined;
  lockfilePath: string;
  hasLockfile: boolean;
}

export type FetchPiWsJsonResult<T = unknown> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

export interface WsHubDiscordSession {
  sessionId: string;
  id: string;
  name: string;
  cwd: string;
  project: string;
  projectRoot: string;
  comsName: string | undefined;
  comsProject: string;
  purpose: string | undefined;
  branch: string | undefined;
  model: string | undefined;
  active: true;
  working: boolean;
  waitingForInput: boolean;
  supervisedPeer: boolean;
  subagentChild?: boolean;
  parentSessionId?: string;
  subagentAgent?: string;
  subagentName?: string;
  pid?: number;
  backend: WsHubBackend;
  machine: string;
  remote?: true;
  capabilities: WsHubDomain[];
  lastActivity: number;
  source: "pi-ws-server";
}

export interface WsHubDiscordBridgeOptions extends ResolvePiWsHubTargetOptions {
  wsClient?: WsHubClient;
  piEventHooks?: Array<(sessionId: string, event: any) => void>;
  reconnect?: boolean;
  httpTimeoutMs?: number;
  rpcTimeoutMs?: number;
  heartbeatMs?: number;
  log?: Pick<Logger, "debug" | "info" | "warn" | "error">;
}

export interface WsHubDiscordBridge {
  getClient(sessionId: string): any;
  getMergedClients(): Map<string, any>;
  getActiveSessions(): any[];
  sendCommand(sessionId: string, payload: Record<string, unknown>): boolean;
  sendPrompt(
    sessionId: string,
    payload: {
      text: string;
      images?: Array<{ data: string; mimeType: string; filename: string }>;
      delivery?: "steer" | "followUp";
    },
  ): boolean;
  sendUiResponse(sessionId: string, payload: Record<string, unknown>): boolean;
  start(): void;
  stop(): void;
  isConnected(): boolean;
  refreshSessions(): Promise<WsHubDiscordSession[]>;
  getTarget(): PiWsHubTarget;
  readonly wsClient: WsHubClient;
  readonly piEventHooks: Array<(sessionId: string, event: any) => void>;
}

interface PiWsLockInfo {
  port: number;
  bind?: string;
}

interface DiscordSessionViewState extends TranscriptRefs {
  messages: ChatMessage[];
  indexById: Map<string, number>;
  nextSeq: number;
  model: string;
  tokens: TokenUsage | null;
  streaming: boolean;
}

interface WsHubSessionEntry {
  record: WsHubSessionRecord;
  session: WsHubDiscordSession;
  ws: { send: (raw: string) => boolean };
  runtimeSession?: Record<string, unknown>;
  replaying: boolean;
  viewState: DiscordSessionViewState;
}

function createDiscordViewState(model = "", streaming = false): DiscordSessionViewState {
  return {
    messages: [],
    indexById: new Map(),
    nextSeq: 0,
    think: { id: "", text: "", startTs: 0 },
    assist: { id: "", text: "" },
    tool: { id: "", name: "", startTs: 0, callId: "" },
    asyncMsgs: new Map(),
    lastUserText: "",
    model,
    tokens: null,
    streaming,
  };
}

function trimDiscordViewMessages(state: DiscordSessionViewState, maxMessages = MAX_VIEW_MESSAGES): void {
  if (maxMessages < 1 || state.messages.length <= maxMessages) return;
  const kept = state.messages.slice(-maxMessages);
  const nextIndex = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    nextIndex.set(kept[i].id, i);
  }
  state.messages = kept;
  state.indexById = nextIndex;
}

function applyFrameToDiscordViewState(
  state: DiscordSessionViewState,
  frame: Record<string, unknown>,
  maxMessages = MAX_VIEW_MESSAGES,
): void {
  const frameType = typeof frame.type === "string" ? frame.type : "";
  if (!frameType) return;
  if (frameType === "replay_start") {
    state.messages = [];
    state.indexById.clear();
    state.think = { id: "", text: "", startTs: 0 };
    state.assist = { id: "", text: "" };
    state.tool = { id: "", name: "", startTs: 0, callId: "" };
    state.asyncMsgs.clear();
    state.lastUserText = "";
    state.tokens = null;
    return;
  }
  if (frameType === "replay_end" || frameType === "replay_complete") return;

  const sink: TranscriptSink = {
    add: (role, text, className, meta, options) => {
      const id = options?.explicitId ?? `d-${++state.nextSeq}`;
      const msg: ChatMessage = {
        id,
        role,
        text,
        ...(className !== undefined ? { className } : {}),
        ...(meta !== undefined ? { meta } : {}),
        timestamp: options?.timestamp ?? Date.now(),
      };
      state.indexById.set(id, state.messages.length);
      state.messages.push(msg);
      trimDiscordViewMessages(state, maxMessages);
      return id;
    },
    patch: (id, fn) => {
      const idx = state.indexById.get(id);
      if (idx !== undefined) {
        state.messages[idx] = fn(state.messages[idx]);
      }
    },
    findLast: (pred) => {
      for (let i = state.messages.length - 1; i >= 0; i--) {
        if (pred(state.messages[i])) return state.messages[i];
      }
      return undefined;
    },
    dismissAsk: () => {},
    nextId: () => `d-${++state.nextSeq}`,
  };

  applyTranscriptEvent(frame, state, sink, {
    onModel: (model) => { state.model = model; },
    onTokens: (tokens) => { state.tokens = tokens; },
    onStreamingChange: (streaming) => { state.streaming = streaming; },
    shouldSkipUiRequest: () => true,
  });
}

function hydrateViewStateFromSnapshot(
  state: DiscordSessionViewState,
  snapshot: unknown,
  maxMessages = MAX_VIEW_MESSAGES,
): void {
  if (!isPlainObject(snapshot)) return;
  const rawMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const kept: ChatMessage[] = [];
  const nextIndex = new Map<string, number>();
  const slice = maxMessages > 0 ? rawMessages.slice(-maxMessages) : [];
  for (const raw of slice) {
    if (!isPlainObject(raw) || typeof raw.role !== "string" || typeof raw.text !== "string") continue;
    const id = typeof raw.id === "string" && raw.id ? raw.id : `d-${++state.nextSeq}`;
    const msg: ChatMessage = {
      id,
      role: raw.role as ChatMessage["role"],
      text: raw.text,
      ...(typeof raw.className === "string" ? { className: raw.className } : {}),
      ...(isPlainObject(raw.meta) ? { meta: { ...raw.meta } as ChatMessage["meta"] } : {}),
      timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
    };
    nextIndex.set(id, kept.length);
    kept.push(msg);
  }
  state.messages = kept;
  state.indexById = nextIndex;
  state.think = { id: "", text: "", startTs: 0 };
  state.assist = { id: "", text: "" };
  state.tool = { id: "", name: "", startTs: 0, callId: "" };
  state.asyncMsgs.clear();
  state.lastUserText = "";
  if (typeof snapshot.model === "string") state.model = snapshot.model;
  if (typeof snapshot.streaming === "boolean") state.streaming = snapshot.streaming;
  if (isPlainObject(snapshot.tokens)) {
    state.tokens = { ...(snapshot.tokens as unknown as TokenUsage) };
  } else if (snapshot.tokens === null) {
    state.tokens = null;
  }
  if (isPlainObject(snapshot.live)) {
    const live = snapshot.live;
    if (typeof live.lastUserText === "string") state.lastUserText = live.lastUserText;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function parseValidPort(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function readSettingSafe(cwd: string, key: "pi_ws_port" | "pi_ws_bind"): unknown {
  try {
    return getSetting(cwd, key);
  } catch {
    return undefined;
  }
}

function readPiWsLockfile(lockfilePath: string): PiWsLockInfo | null {
  try {
    const st = fs.lstatSync(lockfilePath);
    if (!st.isFile() || st.size > MAX_LOCKFILE_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    if (!isPlainObject(parsed)) return null;
    const port = parseValidPort(parsed.port);
    if (port === null) return null;
    const bind = typeof parsed.bind === "string" ? (parseBindAddress(parsed.bind) ?? undefined) : undefined;
    return { port, bind };
  } catch {
    return null;
  }
}

function isSessionRecordLike(v: unknown): v is WsHubSessionRecord {
  if (!isPlainObject(v)) return false;
  return (
    typeof v.sessionId === "string" &&
    v.sessionId.length > 0 &&
    typeof v.project === "string" &&
    typeof v.cwd === "string" &&
    typeof v.machine === "string"
  );
}

export function resolvePiWsHubTarget(opts: ResolvePiWsHubTargetOptions = {}): PiWsHubTarget {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir || env.HOME || os.homedir();
  const cwd = opts.cwd || process.cwd();
  const lockfilePath =
    (opts.lockfilePath ?? env.PI_WS_LOCKFILE ?? "").trim() ||
    path.join(homeDir, ".pi", "pi-ws-server.lock");
  const rawToken = opts.token ?? env.PI_WS_TOKEN;
  const token = typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : undefined;

  const lock = readPiWsLockfile(lockfilePath);
  const hasLockfile = lock !== null;

  const explicitUrl = (opts.url ?? env.PI_WS_URL ?? "").trim();
  if (explicitUrl) {
    let parsed: URL;
    try {
      parsed = new URL(explicitUrl);
    } catch {
      throw new Error(`Invalid pi-ws-server URL: "${explicitUrl}"`);
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      throw new Error(`Unsupported pi-ws-server URL protocol "${parsed.protocol}" (expected http/https/ws/wss)`);
    }
    if (!parsed.hostname) {
      throw new Error(`Invalid pi-ws-server URL (missing hostname): "${explicitUrl}"`);
    }
    const isSecure = parsed.protocol === "https:" || parsed.protocol === "wss:";
    const httpProtocol = isSecure ? "https:" : "http:";
    const wsProtocol = isSecure ? "wss:" : "ws:";
    const host =
      parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : isSecure ? 443 : 80;
    const authority = parsed.port ? `${formatHostForUrl(host)}:${parsed.port}` : formatHostForUrl(host);
    const trimmedPath = parsed.pathname.replace(/\/+$/, "").replace(/\/ws\/(?:client|peer)$/i, "");
    const basePath = trimmedPath === "/" ? "" : trimmedPath;
    return {
      httpBase: `${httpProtocol}//${authority}${basePath}`,
      wsClientUrl: `${wsProtocol}//${authority}${basePath}/ws/client`,
      host,
      port,
      bind: parseBindAddress(host) ?? host,
      token,
      lockfilePath,
      hasLockfile,
    };
  }

  const port =
    parseValidPort(opts.port) ??
    parseValidPort(env.PI_WS_PORT) ??
    lock?.port ??
    parseValidPort(readSettingSafe(cwd, "pi_ws_port")) ??
    DEFAULT_PI_WS_PORT;

  const bind =
    parseBindAddress(opts.bind) ??
    parseBindAddress(env.PI_WS_BIND) ??
    lock?.bind ??
    parseBindAddress(readSettingSafe(cwd, "pi_ws_bind")) ??
    DEFAULT_BIND_ADDRESS;

  const host = resolveLocalProbeHost(bind);
  const urlHost = formatHostForUrl(host);

  return {
    httpBase: `http://${urlHost}:${port}`,
    wsClientUrl: `ws://${urlHost}:${port}/ws/client`,
    host,
    port,
    bind,
    token,
    lockfilePath,
    hasLockfile,
  };
}

export function fetchPiWsJson<T = unknown>(
  target: Pick<PiWsHubTarget, "httpBase" | "token">,
  pathname: string,
  opts?: { timeoutMs?: number },
): Promise<FetchPiWsJsonResult<T>> {
  const timeoutMs = Math.max(100, opts?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const fullUrl = `${target.httpBase.replace(/\/+$/, "")}${normalizedPath}`;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(fullUrl);
  } catch (err: any) {
    return Promise.resolve({ ok: false, status: 0, error: err?.message ?? "Invalid URL" });
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return Promise.resolve({ ok: false, status: 0, error: `Unsupported protocol: ${parsedUrl.protocol}` });
  }

  const transport = parsedUrl.protocol === "https:" ? https : http;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (target.token) {
    headers.Authorization = `Bearer ${target.token}`;
  }

  return new Promise<FetchPiWsJsonResult<T>>((resolve) => {
    let settled = false;
    const finish = (result: FetchPiWsJsonResult<T>) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = transport.request(
      parsedUrl,
      {
        method: "GET",
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
          totalBytes += buf.length;
          if (totalBytes > MAX_HTTP_BODY_BYTES) {
            req.destroy();
            finish({ ok: false, status, error: `Response body exceeded ${MAX_HTTP_BODY_BYTES} bytes` });
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = rawBody.length > 0 ? JSON.parse(rawBody) : null;
          } catch {
            finish({
              ok: false,
              status,
              error: status >= 200 && status < 300 ? "Invalid JSON response" : `HTTP ${status}`,
            });
            return;
          }

          if (status >= 200 && status < 300) {
            finish({ ok: true, status, data: parsed as T });
            return;
          }

          const errMsg =
            isPlainObject(parsed) && typeof parsed.error === "string" && parsed.error
              ? parsed.error
              : `HTTP ${status}`;
          finish({ ok: false, status, error: errMsg });
        });

        res.on("error", (err: Error) => {
          finish({ ok: false, status, error: err?.message ?? String(err) });
        });
      },
    );

    req.on("socket", (sock) => {
      sock.unref?.();
    });
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, status: 0, error: `Request timed out after ${timeoutMs}ms` });
    });
    req.on("error", (err: Error) => {
      finish({ ok: false, status: 0, error: err?.message ?? String(err) });
    });
    req.end();
  });
}

export function mapWsHubRecordToDiscordSession(record: WsHubSessionRecord): WsHubDiscordSession {
  const parsedTs = Date.parse(record.lastSeenAt || record.connectedAt || "");
  const lastActivity = Number.isFinite(parsedTs) ? parsedTs : Date.now();
  const displayName =
    (typeof record.cname === "string" && record.cname.trim()) ||
    (typeof record.project === "string" && record.project.trim()) ||
    (record.cwd ? path.basename(record.cwd) : "") ||
    record.sessionId;

  return {
    sessionId: record.sessionId,
    id: record.sessionId,
    name: displayName,
    cwd: record.cwd,
    project: record.project,
    projectRoot: record.cwd,
    comsName: record.cname,
    comsProject: record.project,
    purpose: record.purpose,
    branch: record.branch,
    model: record.model,
    active: true,
    working: record.status === "working",
    waitingForInput: record.status === "waiting_for_input",
    supervisedPeer: record.supervised === true,
    ...(record.subagentChild === true ? { subagentChild: true } : {}),
    ...(typeof record.parentSessionId === "string" && record.parentSessionId.trim()
      ? { parentSessionId: record.parentSessionId.trim() }
      : {}),
    ...(typeof record.subagentAgent === "string" && record.subagentAgent.trim()
      ? { subagentAgent: record.subagentAgent.trim() }
      : {}),
    ...(typeof record.subagentName === "string" && record.subagentName.trim()
      ? { subagentName: record.subagentName.trim() }
      : {}),
    ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
    backend: record.backend,
    machine: record.machine,
    ...(record.remote === true ? { remote: true as const } : {}),
    capabilities: Array.isArray(record.capabilities) ? [...record.capabilities] : ["session"],
    lastActivity,
    source: "pi-ws-server",
  };
}

function extractCommandName(payload: Record<string, unknown>): string {
  if (typeof payload.command === "string" && payload.command.trim()) {
    return payload.command.trim();
  }
  if (typeof payload.type === "string" && payload.type.trim() && payload.type.trim() !== "pidash-command") {
    return payload.type.trim();
  }
  return "";
}

export function inferWsHubRpcDomain(payload: Record<string, unknown>): WsHubDomain {
  const raw = extractCommandName(payload);
  if (raw in TASK_COMMAND_METHODS) return "task";
  if (raw.startsWith("coms.")) return "coms";
  if (raw.startsWith("diff.")) return "diff";
  if (raw.startsWith("confirm.")) return "confirm";
  if (raw.startsWith("session.")) return "session";
  return "runtime";
}

function applySessionPatch(
  existing: WsHubSessionRecord,
  patch: WsHubSessionPatch,
  ts?: string,
): WsHubSessionRecord {
  const nextStatus: WsHubSessionStatus =
    patch.status === "idle" || patch.status === "working" || patch.status === "waiting_for_input"
      ? patch.status
      : existing.status;
  return {
    ...existing,
    ...(typeof patch.cwd === "string" ? { cwd: patch.cwd } : {}),
    ...(typeof patch.cname === "string" ? { cname: patch.cname } : {}),
    ...(typeof patch.purpose === "string" ? { purpose: patch.purpose } : {}),
    ...(typeof patch.branch === "string" ? { branch: patch.branch } : {}),
    ...(typeof patch.model === "string" ? { model: patch.model } : {}),
    status: nextStatus,
    ...(Array.isArray(patch.capabilities) ? { capabilities: [...patch.capabilities] } : {}),
    lastSeenAt: ts || new Date().toISOString(),
  };
}

export function createWsHubDiscordBridge(opts: WsHubDiscordBridgeOptions = {}): WsHubDiscordBridge {
  const bridgeLog = opts.log ?? log;
  const target = resolvePiWsHubTarget(opts);
  const piEventHooks = opts.piEventHooks ?? [];
  const wsSessions = new Map<string, WsHubSessionEntry>();
  const replayingSessions = new Set<string>();
  let started = false;

  const wsClient =
    opts.wsClient ??
    createWsHubClient({
      url: target.wsClientUrl,
      token: target.token,
      reconnect: opts.reconnect ?? true,
      heartbeatMs: opts.heartbeatMs,
      defaultRpcTimeoutMs: opts.rpcTimeoutMs,
    });

  function isSubagentEntry(entry: WsHubSessionEntry | undefined): boolean {
    return (
      entry?.record.subagentChild === true ||
      entry?.session.subagentChild === true ||
      entry?.runtimeSession?.subagentChild === true
    );
  }

  function emitToHooks(sessionId: string, event: any): void {
    for (const hook of [...piEventHooks]) {
      try {
        hook(sessionId, event);
      } catch (err: any) {
        log.warn("ws_hub_event_hook_error", {
          sessionId,
          type: event?.type ?? null,
          error: err?.message ?? String(err),
        });
      }
    }
  }

  function buildClientView(sessionId: string, entry: WsHubSessionEntry): any {
    const rt = entry.runtimeSession;
    const isSubagent = isSubagentEntry(entry);
    const mergedSession = {
      ...(rt ?? {}),
      ...entry.session,
      ...(rt?.supportsImages !== undefined ? { supportsImages: rt.supportsImages } : {}),
      ...(rt?.diffPort !== undefined ? { diffPort: rt.diffPort } : {}),
      ...(rt?.contextWindow !== undefined ? { contextWindow: rt.contextWindow } : {}),
      ...(rt?.startedAt !== undefined ? { startedAt: rt.startedAt } : {}),
      ...(isSubagent ? { subagentChild: true } : {}),
      ...(rt?.parentSessionId !== undefined
        ? { parentSessionId: rt.parentSessionId }
        : entry.session.parentSessionId !== undefined
          ? { parentSessionId: entry.session.parentSessionId }
          : {}),
      ...(rt?.subagentAgent !== undefined
        ? { subagentAgent: rt.subagentAgent }
        : entry.session.subagentAgent !== undefined
          ? { subagentAgent: entry.session.subagentAgent }
          : {}),
      ...(rt?.subagentName !== undefined
        ? { subagentName: rt.subagentName }
        : entry.session.subagentName !== undefined
          ? { subagentName: entry.session.subagentName }
          : {}),
      ...(rt?.disablePidash !== undefined ? { disablePidash: rt.disablePidash } : {}),
    };
    return {
      ws: entry.ws,
      session: mergedSession,
      replaying: entry.replaying || replayingSessions.has(sessionId),
      viewState: entry.viewState,
    };
  }

  function makeMarkerWs(sessionId: string): { send: (raw: string) => boolean } {
    return {
      send: (raw: string): boolean => {
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (!isPlainObject(parsed)) return false;
          if (parsed.type === "prompt") {
            return sendPrompt(sessionId, {
              text: typeof parsed.text === "string" ? parsed.text : "",
              images: Array.isArray(parsed.images) ? (parsed.images as any) : undefined,
              delivery: parsed.delivery === "steer" || parsed.delivery === "followUp" ? parsed.delivery : undefined,
            });
          }
          if (
            parsed.type === "extension_ui_response" ||
            (typeof parsed.type === "string" && parsed.type.startsWith("ui-"))
          ) {
            return sendUiResponse(sessionId, parsed);
          }
          return sendCommand(sessionId, parsed);
        } catch (err: any) {
          log.warn("ws_hub_marker_ws_send_failed", { sessionId, error: err?.message ?? String(err) });
          return false;
        }
      },
    };
  }

  function upsertSession(record: WsHubSessionRecord): { entry: WsHubSessionEntry; existed: boolean; prevWorking: boolean } {
    const existing = wsSessions.get(record.sessionId);
    const prevWorking = existing?.session.working === true;
    const mapped = mapWsHubRecordToDiscordSession(record);
    const entry: WsHubSessionEntry = {
      record,
      session: mapped,
      ws: existing?.ws ?? makeMarkerWs(record.sessionId),
      ...(existing?.runtimeSession ? { runtimeSession: existing.runtimeSession } : {}),
      replaying: existing?.replaying ?? replayingSessions.has(record.sessionId),
      viewState: existing?.viewState ?? createDiscordViewState(mapped.model ?? "", mapped.working),
    };
    wsSessions.set(record.sessionId, entry);
    return { entry, existed: Boolean(existing), prevWorking };
  }

  async function hydrateSessionSnapshot(sessionId: string): Promise<void> {
    if (!wsClient.isConnected()) return;
    const entry = wsSessions.get(sessionId);
    if (!entry || isSubagentEntry(entry)) return;
    try {
      const res = await wsClient.rpc<{ snapshot?: unknown }>(
        "runtime",
        "session.snapshot",
        { sessionId },
        { timeoutMs: opts.rpcTimeoutMs },
      );
      const current = wsSessions.get(sessionId);
      if (!current || isSubagentEntry(current) || current.replaying || replayingSessions.has(sessionId)) return;
      hydrateViewStateFromSnapshot(current.viewState, res?.snapshot);
    } catch (err: any) {
      log.debug("ws_hub_snapshot_hydrate_skipped", {
        sessionId,
        error: err?.message ?? String(err),
      });
    }
  }

  function getClient(sessionId: string): any {
    const entry = wsSessions.get(sessionId);
    return entry ? buildClientView(sessionId, entry) : undefined;
  }

  function getMergedClients(): Map<string, any> {
    const merged = new Map<string, any>();
    for (const [sid, entry] of wsSessions.entries()) {
      merged.set(sid, buildClientView(sid, entry));
    }
    return merged;
  }

  function getActiveSessions(): any[] {
    const out: any[] = [];
    for (const client of getMergedClients().values()) {
      const s = client?.session;
      if (!s || s.active === false || s.subagentChild === true) continue;
      out.push(s);
    }
    return out;
  }

  function sendCommand(sessionId: string, payload: Record<string, unknown>): boolean {
    const client = getClient(sessionId);
    if (client?.session?.subagentChild === true) return false;

    const raw = extractCommandName(payload);
    if (raw === "extension_ui_response") {
      return sendUiResponse(sessionId, payload);
    }

    if (!wsClient.isConnected() || !wsSessions.has(sessionId)) {
      if (!wsClient.isConnected()) {
        bridgeLog.warn("ws_hub_command_dropped_disconnected", {
          sessionId,
          command: raw || "command",
          url: target.wsClientUrl,
          hint: "Run /pi-ws start to start pi-ws-server",
        });
      } else {
        bridgeLog.debug("ws_hub_command_dropped_unknown_session", { sessionId, command: raw || "command" });
      }
      return false;
    }

    const domain = inferWsHubRpcDomain(payload);
    let method: string;
    let rpcParams: Record<string, unknown>;
    if (domain === "task" && raw in TASK_COMMAND_METHODS) {
      method = TASK_COMMAND_METHODS[raw];
      rpcParams = payload;
    } else if (raw === "abort") {
      method = "abort";
      rpcParams = { sessionId };
    } else if (raw.startsWith(`${domain}.`)) {
      method = raw.slice(domain.length + 1);
      rpcParams = domain === "runtime" ? { ...payload, sessionId } : payload;
    } else {
      method = "command";
      rpcParams = { ...payload, sessionId, command: raw || "command" };
    }
    const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
    const responseEventType = raw || method;

    void wsClient
      .rpc(domain, method, rpcParams, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
      .then((result) => {
        // `runtime` RPCs return an ack `{ ok: true }` while the real response frame arrives via `runtime.watcher_frame`/`runtime.panel_event`.
        if (domain !== "runtime" && requestId && isPlainObject(result)) {
          emitToHooks(sessionId, {
            ...result,
            type: responseEventType,
            requestId,
          });
        }
      })
      .catch((err: any) => {
        const code = typeof err?.code === "string" ? err.code : "";
        log.warn("ws_hub_command_rpc_failed", {
          sessionId,
          domain,
          method,
          code,
          error: err?.message ?? String(err),
        });
      });
    return true;
  }

  function sendPrompt(
    sessionId: string,
    payload: {
      text: string;
      images?: Array<{ data: string; mimeType: string; filename: string }>;
      delivery?: "steer" | "followUp";
    },
  ): boolean {
    const client = getClient(sessionId);
    if (client?.session?.subagentChild === true) return false;

    if (!wsClient.isConnected() || !wsSessions.has(sessionId)) {
      if (!wsClient.isConnected()) {
        bridgeLog.warn("ws_hub_prompt_dropped_disconnected", {
          sessionId,
          url: target.wsClientUrl,
          hint: "Run /pi-ws start to start pi-ws-server",
        });
      } else {
        bridgeLog.debug("ws_hub_prompt_dropped_unknown_session", { sessionId });
      }
      return false;
    }

    const rpcParams: Record<string, unknown> = {
      sessionId,
      text: payload.text,
      ...(payload.images !== undefined ? { images: payload.images } : {}),
      ...(payload.delivery === "steer" || payload.delivery === "followUp" ? { delivery: payload.delivery } : {}),
    };
    void wsClient
      .rpc("runtime", "prompt", rpcParams, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
      .catch((err: any) => {
        const code = typeof err?.code === "string" ? err.code : "";
        log.warn("ws_hub_prompt_rpc_failed", {
          sessionId,
          code,
          error: err?.message ?? String(err),
        });
      });
    return true;
  }

  function sendUiResponse(sessionId: string, payload: Record<string, unknown>): boolean {
    if (!wsClient.isConnected() || !wsSessions.has(sessionId)) {
      if (!wsClient.isConnected()) {
        bridgeLog.warn("ws_hub_ui_dropped_disconnected", {
          sessionId,
          url: target.wsClientUrl,
          hint: "Run /pi-ws start to start pi-ws-server",
        });
      } else {
        bridgeLog.debug("ws_hub_ui_dropped_unknown_session", { sessionId });
      }
      return false;
    }
    const wire: Record<string, unknown> = { ...payload, sessionId };
    void wsClient
      .rpc("runtime", "uiResponse", wire, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
      .catch((err: any) => {
        const code = typeof err?.code === "string" ? err.code : "";
        log.warn("ws_hub_ui_rpc_failed", {
          sessionId,
          code,
          error: err?.message ?? String(err),
        });
      });
    return true;
  }

  async function refreshSessions(): Promise<WsHubDiscordSession[]> {
    let records: WsHubSessionRecord[] | null = null;
    const httpRes = await fetchPiWsJson<{ sessions?: unknown }>(target, "/api/sessions", {
      timeoutMs: opts.httpTimeoutMs,
    });
    if (httpRes.ok && isPlainObject(httpRes.data) && Array.isArray(httpRes.data.sessions)) {
      records = httpRes.data.sessions.filter(isSessionRecordLike);
    } else if (wsClient.isConnected()) {
      try {
        const rpcRes = await wsClient.rpc<{ sessions?: unknown }>("session", "list", undefined, {
          timeoutMs: opts.rpcTimeoutMs,
        });
        if (isPlainObject(rpcRes) && Array.isArray(rpcRes.sessions)) {
          records = rpcRes.sessions.filter(isSessionRecordLike);
        }
      } catch (err: any) {
        log.debug("ws_hub_refresh_rpc_failed", { error: err?.message ?? String(err) });
      }
    }

    if (!records) {
      bridgeLog.warn("ws_hub_refresh_sessions_unavailable", {
        url: target.httpBase,
        httpOk: httpRes.ok,
        status: httpRes.status,
        error: httpRes.ok ? null : httpRes.error,
        hint: "Run /pi-ws start to start pi-ws-server",
      });
      return Array.from(wsSessions.values(), (entry) => entry.session);
    }

    const seen = new Set<string>();
    const newlyAddedTopLevel: string[] = [];
    for (const record of records) {
      seen.add(record.sessionId);
      const { entry, existed } = upsertSession(record);
      if (!existed && !isSubagentEntry(entry)) {
        newlyAddedTopLevel.push(record.sessionId);
      }
    }

    for (const existingId of [...wsSessions.keys()]) {
      if (!seen.has(existingId)) {
        const prev = wsSessions.get(existingId);
        wsSessions.delete(existingId);
        replayingSessions.delete(existingId);
        if (!isSubagentEntry(prev)) {
          emitToHooks(existingId, { type: "session_removed", sessionId: existingId });
        }
      }
    }

    if (newlyAddedTopLevel.length > 0 && wsClient.isConnected()) {
      await Promise.allSettled(newlyAddedTopLevel.map((sid) => hydrateSessionSnapshot(sid)));
    }

    for (const sid of newlyAddedTopLevel) {
      const current = wsSessions.get(sid);
      if (!current || isSubagentEntry(current)) continue;
      emitToHooks(sid, {
        type: "session_connected",
        session: getClient(sid)?.session ?? current.session,
      });
    }

    return Array.from(wsSessions.values(), (entry) => entry.session);
  }

  function handleWsEvent(ev: WsHubEventMessage): void {
    const payloadObj = isPlainObject(ev.payload) ? ev.payload : null;

    if (ev.domain === "session" && ev.event === "session.joined") {
      const record = isSessionRecordLike(payloadObj?.session) ? payloadObj.session : null;
      if (!record) return;
      const { entry } = upsertSession(record);
      if (isSubagentEntry(entry)) return;
      emitToHooks(record.sessionId, {
        type: "session_connected",
        session: getClient(record.sessionId)?.session ?? entry.session,
      });
      return;
    }

    if (ev.domain === "session" && ev.event === "session.updated") {
      const recordFromPayload = isSessionRecordLike(payloadObj?.session) ? payloadObj.session : null;
      const sid = ev.sessionId || recordFromPayload?.sessionId;
      if (!sid) return;
      const existing = wsSessions.get(sid);
      const nextRecord =
        recordFromPayload ??
        (existing && isPlainObject(payloadObj?.patch)
          ? applySessionPatch(existing.record, payloadObj.patch as WsHubSessionPatch, ev.ts)
          : null);
      if (!nextRecord) return;
      const { entry, prevWorking } = upsertSession(nextRecord);
      if (isSubagentEntry(entry)) return;
      emitToHooks(sid, {
        type: "session_updated",
        session: getClient(sid)?.session ?? entry.session,
        ...(payloadObj?.patch !== undefined ? { patch: payloadObj.patch } : {}),
      });
      const nextWorking = entry.session.working === true;
      if (!prevWorking && nextWorking) {
        emitToHooks(sid, { type: "agent_start", sessionId: sid });
      } else if (prevWorking && !nextWorking) {
        emitToHooks(sid, { type: "agent_end", sessionId: sid });
      }
      return;
    }

    if (ev.domain === "session" && ev.event === "session.left") {
      const sid =
        ev.sessionId ||
        (payloadObj && typeof payloadObj.sessionId === "string" ? payloadObj.sessionId : undefined);
      if (!sid) return;
      const prev = wsSessions.get(sid);
      replayingSessions.delete(sid);
      if (wsSessions.delete(sid) && !isSubagentEntry(prev)) {
        emitToHooks(sid, { type: "session_removed", sessionId: sid });
      }
      return;
    }

    if (ev.domain === "runtime") {
      const sid =
        ev.sessionId ||
        (payloadObj && typeof payloadObj.sessionId === "string" ? payloadObj.sessionId : undefined) ||
        (isPlainObject(payloadObj?.session) && typeof payloadObj.session.sessionId === "string"
          ? payloadObj.session.sessionId
          : undefined);
      if (!sid) return;

      switch (ev.event) {
        case "runtime.watcher_frame": {
          if (isPlainObject(payloadObj?.frame)) {
            const frame = payloadObj.frame;
            const frameType = typeof frame.type === "string" ? frame.type : "";
            const entry = wsSessions.get(sid);
            if (frameType === "replay_start") {
              replayingSessions.add(sid);
              if (entry) {
                entry.replaying = true;
                if (!isSubagentEntry(entry)) {
                  applyFrameToDiscordViewState(entry.viewState, frame);
                }
              }
              return;
            }
            if (frameType === "replay_end" || frameType === "replay_complete") {
              replayingSessions.delete(sid);
              if (entry) entry.replaying = false;
              return;
            }
            const isReplaying =
              payloadObj.replaying === true ||
              replayingSessions.has(sid) ||
              entry?.replaying === true;
            if (entry && !isSubagentEntry(entry)) {
              applyFrameToDiscordViewState(entry.viewState, frame);
            }
            if (isReplaying) return;
            const client = getClient(sid);
            if (
              frameType &&
              !isSubagentEntry(entry) &&
              client?.session?.subagentChild !== true &&
              !DIRECT_WATCHER_PANEL_TYPES.has(frameType)
            ) {
              emitToHooks(sid, { ...frame, sessionId: sid });
            }
          }
          return;
        }
        case "runtime.replay_complete": {
          replayingSessions.delete(sid);
          const entry = wsSessions.get(sid);
          if (entry) {
            entry.replaying = false;
            if (!isSubagentEntry(entry) && isPlainObject(payloadObj?.snapshot)) {
              hydrateViewStateFromSnapshot(entry.viewState, payloadObj.snapshot);
            }
          }
          return;
        }
        case "runtime.panel_event": {
          if (isPlainObject(payloadObj?.frame) && !isSubagentEntry(wsSessions.get(sid))) {
            emitToHooks(sid, { ...payloadObj.frame, sessionId: sid });
          }
          return;
        }
        case "runtime.session_added":
        case "runtime.session_connected":
        case "runtime.session_updated": {
          const runtimeSession = isPlainObject(payloadObj?.session) ? payloadObj.session : null;
          const existing = wsSessions.get(sid);
          if (ev.event === "runtime.session_connected") {
            replayingSessions.delete(sid);
            if (existing) existing.replaying = false;
          }
          if (runtimeSession) {
            if (existing) {
              existing.runtimeSession = runtimeSession;
              if (!isSubagentEntry(existing)) {
                if (isPlainObject(runtimeSession.tokens)) {
                  existing.viewState.tokens = { ...(runtimeSession.tokens as unknown as TokenUsage) };
                } else if (runtimeSession.tokens === null) {
                  existing.viewState.tokens = null;
                }
              }
            }
            if (
              ev.event === "runtime.session_connected" &&
              existing &&
              !isSubagentEntry(existing) &&
              existing.viewState.messages.length === 0
            ) {
              void hydrateSessionSnapshot(sid);
            }
            if (
              ev.event === "runtime.session_updated" &&
              runtimeSession.active !== false &&
              runtimeSession.subagentChild !== true &&
              !isSubagentEntry(existing)
            ) {
              emitToHooks(sid, {
                type: "session_updated",
                session: getClient(sid)?.session ?? runtimeSession,
              });
            }
          }
          return;
        }
        case "runtime.session_removed": {
          const prev = wsSessions.get(sid);
          replayingSessions.delete(sid);
          if (wsSessions.delete(sid) && !isSubagentEntry(prev)) {
            emitToHooks(sid, { type: "session_removed", sessionId: sid });
          }
          return;
        }
        case "runtime.subagent_connected": {
          if (isPlainObject(payloadObj?.session)) {
            const existing = wsSessions.get(sid);
            if (existing) {
              existing.runtimeSession = {
                ...(existing.runtimeSession ?? {}),
                ...payloadObj.session,
                subagentChild: true,
              };
            }
            emitToHooks(sid, { type: "subagent_connected", session: payloadObj.session });
          }
          return;
        }
        case "runtime.subagent_removed": {
          emitToHooks(sid, { type: "subagent_removed", sessionId: sid, session: payloadObj?.session });
          return;
        }
        case "runtime.subagent_event": {
          if (payloadObj?.event) {
            emitToHooks(sid, {
              type: "subagent_event",
              session: payloadObj.session ?? getClient(sid)?.session,
              event: payloadObj.event,
            });
          }
          return;
        }
        default:
          return;
      }
    }

    const sid =
      ev.sessionId ||
      (payloadObj && typeof payloadObj.sessionId === "string" ? payloadObj.sessionId : undefined);
    if (!sid || isSubagentEntry(wsSessions.get(sid))) return;

    const normalized: Record<string, unknown> = {
      ...(payloadObj ? payloadObj : ev.payload !== undefined ? { payload: ev.payload } : {}),
      type: ev.event,
      sessionId: sid,
    };
    emitToHooks(sid, normalized);
  }

  wsClient.onWelcome((welcome) => {
    log.info("ws_hub_connected_welcome", {
      serverId: welcome.serverId,
      role: welcome.role,
      capabilities: welcome.capabilities,
      url: target.wsClientUrl,
    });
    void refreshSessions();
  });

  wsClient.onDisconnect(() => {
    replayingSessions.clear();
    for (const entry of wsSessions.values()) {
      entry.replaying = false;
    }
    if (started) {
      bridgeLog.warn("ws_hub_disconnected", {
        url: target.wsClientUrl,
        hint: "Run /pi-ws start to start or restart pi-ws-server",
      });
    }
  });

  wsClient.onEvent((ev) => {
    handleWsEvent(ev);
  });

  return {
    getClient,
    getMergedClients,
    getActiveSessions,
    sendCommand,
    sendPrompt,
    sendUiResponse,
    start() {
      if (started) return;
      started = true;
      log.info("ws_hub_bridge_starting", {
        url: target.wsClientUrl,
        httpBase: target.httpBase,
        hasToken: Boolean(target.token),
        hasLockfile: target.hasLockfile,
      });
      wsClient.connect();
    },
    stop() {
      started = false;
      wsClient.close();
      wsSessions.clear();
      replayingSessions.clear();
      log.info("ws_hub_bridge_stopped", { url: target.wsClientUrl });
    },
    isConnected: () => wsClient.isConnected(),
    refreshSessions,
    getTarget: () => target,
    wsClient,
    piEventHooks,
  };
}
