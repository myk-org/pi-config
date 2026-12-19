/**
 * `pi-ws-server` client bridge for the PiDash Discord bot.
 *
 * Connects to `pi-ws-server` (`/ws/client` + `/api/*` with optional bearer token)
 * as the primary session/event/RPC source, with clean fallback to PiDash's
 * in-process `piClients` map when `pi-ws-server` is unreachable or does not
 * handle a domain/method.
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
import { createLogger } from "../shared/logger.ts";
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

const FALLBACK_ELIGIBLE_RPC_CODES = new Set([
  "method_not_found",
  "unhandled_domain",
  "peer_offline",
  "not_connected",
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
  backend: WsHubBackend;
  machine: string;
  capabilities: WsHubDomain[];
  lastActivity: number;
  source: "pi-ws-server";
}

export interface WsHubDiscordBridgeOptions extends ResolvePiWsHubTargetOptions {
  fallbackPiClients?: Map<string, any>;
  piEventHooks?: Array<(sessionId: string, event: any) => void>;
  reconnect?: boolean;
  httpTimeoutMs?: number;
  rpcTimeoutMs?: number;
  heartbeatMs?: number;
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

interface WsHubSessionEntry {
  record: WsHubSessionRecord;
  session: WsHubDiscordSession;
  ws: { send: (raw: string) => boolean };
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
    lock?.port ??
    parseValidPort(opts.port) ??
    parseValidPort(env.PI_WS_PORT) ??
    parseValidPort(readSettingSafe(cwd, "pi_ws_port")) ??
    DEFAULT_PI_WS_PORT;

  const bind =
    lock?.bind ??
    parseBindAddress(opts.bind) ??
    parseBindAddress(env.PI_WS_BIND) ??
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
    backend: record.backend,
    machine: record.machine,
    capabilities: Array.isArray(record.capabilities) ? [...record.capabilities] : ["session"],
    lastActivity,
    source: "pi-ws-server",
  };
}

export function inferWsHubRpcDomain(payload: Record<string, unknown>): WsHubDomain {
  const raw =
    typeof payload.command === "string" && payload.command.trim()
      ? payload.command.trim()
      : typeof payload.type === "string" && payload.type.trim()
        ? payload.type.trim()
        : "";
  if (raw.startsWith("tasks-") || raw.startsWith("task-")) return "task";
  if (raw.startsWith("coms-")) return "coms";
  if (raw.startsWith("diff-")) return "diff";
  if (raw === "extension_ui_response" || raw.startsWith("ui-")) return "confirm";
  return "session";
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
  const target = resolvePiWsHubTarget(opts);
  const fallbackPiClients = opts.fallbackPiClients;
  const piEventHooks = opts.piEventHooks ?? [];
  const wsSessions = new Map<string, WsHubSessionEntry>();
  let started = false;

  const wsClient = createWsHubClient({
    url: target.wsClientUrl,
    token: target.token,
    reconnect: opts.reconnect ?? true,
    heartbeatMs: opts.heartbeatMs,
    defaultRpcTimeoutMs: opts.rpcTimeoutMs,
  });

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
    const fb = fallbackPiClients?.get(sessionId);
    if (!fb) {
      return {
        ws: entry.ws,
        session: entry.session,
      };
    }
    const fbSession = isPlainObject(fb.session) ? fb.session : null;
    const mergedSession = {
      ...(fbSession ?? {}),
      ...entry.session,
      ...(fbSession?.supportsImages !== undefined ? { supportsImages: fbSession.supportsImages } : {}),
      ...(fbSession?.diffPort !== undefined ? { diffPort: fbSession.diffPort } : {}),
      ...(fbSession?.contextWindow !== undefined ? { contextWindow: fbSession.contextWindow } : {}),
      ...(fbSession?.startedAt !== undefined ? { startedAt: fbSession.startedAt } : {}),
      ...(fbSession?.subagentChild !== undefined ? { subagentChild: fbSession.subagentChild } : {}),
      ...(fbSession?.parentSessionId !== undefined ? { parentSessionId: fbSession.parentSessionId } : {}),
      ...(fbSession?.subagentAgent !== undefined ? { subagentAgent: fbSession.subagentAgent } : {}),
      ...(fbSession?.subagentName !== undefined ? { subagentName: fbSession.subagentName } : {}),
      ...(fbSession?.disablePidash !== undefined ? { disablePidash: fbSession.disablePidash } : {}),
    };
    return {
      ...fb,
      ws: fb.ws ?? entry.ws,
      session: mergedSession,
      viewState: fb.viewState,
      replaying: fb.replaying,
      supportsImages: fb.supportsImages ?? fbSession?.supportsImages,
      diffPort: fb.diffPort ?? fbSession?.diffPort,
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
    };
    wsSessions.set(record.sessionId, entry);
    return { entry, existed: Boolean(existing), prevWorking };
  }

  function getClient(sessionId: string): any {
    const entry = wsSessions.get(sessionId);
    if (entry) return buildClientView(sessionId, entry);
    return fallbackPiClients?.get(sessionId);
  }

  function getMergedClients(): Map<string, any> {
    const merged = new Map<string, any>();
    if (fallbackPiClients) {
      for (const [sid, fb] of fallbackPiClients.entries()) {
        merged.set(sid, fb);
      }
    }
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

  function sendFallbackRaw(sessionId: string, wire: Record<string, unknown>, kind: "command" | "prompt" | "ui"): boolean {
    const fb = fallbackPiClients?.get(sessionId);
    if (!fb?.ws) return false;
    if (kind !== "ui" && fb.session?.subagentChild === true) return false;
    try {
      fb.ws.send(JSON.stringify(wire));
      return true;
    } catch (err: any) {
      log.warn("ws_hub_fallback_send_failed", { sessionId, kind, error: err?.message ?? String(err) });
      return false;
    }
  }

  function sendCommand(sessionId: string, payload: Record<string, unknown>): boolean {
    const client = getClient(sessionId);
    if (client?.session?.subagentChild === true) return false;

    const fallbackWire: Record<string, unknown> = { type: "pidash-command", sessionId, ...payload };
    if (wsClient.isConnected() && wsSessions.has(sessionId)) {
      const domain = inferWsHubRpcDomain(payload);
      const method =
        typeof payload.type === "string" && payload.type.trim() && payload.type.trim() !== "pidash-command"
          ? payload.type.trim()
          : typeof payload.command === "string" && payload.command.trim()
            ? payload.command.trim()
            : "command";
      const requestId = typeof payload.requestId === "string" ? payload.requestId : null;

      void wsClient
        .rpc(domain, method, payload, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
        .then((result) => {
          if (requestId && isPlainObject(result)) {
            emitToHooks(sessionId, {
              ...result,
              type: method,
              requestId,
            });
          }
        })
        .catch((err: any) => {
          const code = typeof err?.code === "string" ? err.code : "";
          if (FALLBACK_ELIGIBLE_RPC_CODES.has(code)) {
            const fellBack = sendFallbackRaw(sessionId, fallbackWire, "command");
            log.debug("ws_hub_command_rpc_fallback", { sessionId, domain, method, code, fellBack });
            return;
          }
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

    return sendFallbackRaw(sessionId, fallbackWire, "command");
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

    const wire: Record<string, unknown> = { type: "prompt", text: payload.text };
    if (payload.images !== undefined) wire.images = payload.images;
    if (payload.delivery === "steer" || payload.delivery === "followUp") wire.delivery = payload.delivery;

    if (wsClient.isConnected() && wsSessions.has(sessionId)) {
      void wsClient
        .rpc("session", "prompt", wire, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
        .catch((err: any) => {
          const code = typeof err?.code === "string" ? err.code : "";
          if (FALLBACK_ELIGIBLE_RPC_CODES.has(code)) {
            const fellBack = sendFallbackRaw(sessionId, wire, "prompt");
            log.debug("ws_hub_prompt_rpc_fallback", { sessionId, code, fellBack });
            return;
          }
          log.warn("ws_hub_prompt_rpc_failed", {
            sessionId,
            code,
            error: err?.message ?? String(err),
          });
        });
      return true;
    }

    return sendFallbackRaw(sessionId, wire, "prompt");
  }

  function sendUiResponse(sessionId: string, payload: Record<string, unknown>): boolean {
    const wire: Record<string, unknown> = { ...payload, sessionId };
    if (wsClient.isConnected() && wsSessions.has(sessionId)) {
      void wsClient
        .rpc("confirm", "respond", wire, { targetSessionId: sessionId, timeoutMs: opts.rpcTimeoutMs })
        .catch((err: any) => {
          const code = typeof err?.code === "string" ? err.code : "";
          if (FALLBACK_ELIGIBLE_RPC_CODES.has(code)) {
            const fellBack = sendFallbackRaw(sessionId, wire, "ui");
            log.debug("ws_hub_ui_rpc_fallback", { sessionId, code, fellBack });
            return;
          }
          log.warn("ws_hub_ui_rpc_failed", {
            sessionId,
            code,
            error: err?.message ?? String(err),
          });
        });
      return true;
    }

    return sendFallbackRaw(sessionId, wire, "ui");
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
      log.debug("ws_hub_refresh_sessions_unavailable", {
        httpOk: httpRes.ok,
        status: httpRes.status,
        error: httpRes.ok ? null : httpRes.error,
      });
      return Array.from(wsSessions.values(), (entry) => entry.session);
    }

    const seen = new Set<string>();
    for (const record of records) {
      seen.add(record.sessionId);
      const { entry, existed } = upsertSession(record);
      if (!existed) {
        emitToHooks(record.sessionId, {
          type: "session_connected",
          session: getClient(record.sessionId)?.session ?? entry.session,
        });
      }
    }

    for (const existingId of [...wsSessions.keys()]) {
      if (!seen.has(existingId)) {
        wsSessions.delete(existingId);
        emitToHooks(existingId, { type: "session_removed", sessionId: existingId });
      }
    }

    return Array.from(wsSessions.values(), (entry) => entry.session);
  }

  function handleWsEvent(ev: WsHubEventMessage): void {
    const payloadObj = isPlainObject(ev.payload) ? ev.payload : null;

    if (ev.domain === "session" && ev.event === "session.joined") {
      const record = isSessionRecordLike(payloadObj?.session) ? payloadObj.session : null;
      if (!record) return;
      const { entry } = upsertSession(record);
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
      wsSessions.delete(sid);
      emitToHooks(sid, { type: "session_removed", sessionId: sid });
      return;
    }

    const sid =
      ev.sessionId ||
      (payloadObj && typeof payloadObj.sessionId === "string" ? payloadObj.sessionId : undefined);
    if (!sid) return;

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
      log.info("ws_hub_bridge_stopped", { url: target.wsClientUrl });
    },
    isConnected: () => wsClient.isConnected(),
    refreshSessions,
    getTarget: () => target,
    wsClient,
    piEventHooks,
  };
}
