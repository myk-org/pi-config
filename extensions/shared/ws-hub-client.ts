/**
 * Reusable reconnecting WebSocket client for `pi-ws-server` (`/ws/peer` and `/ws/client`).
 *
 * Stays strictly within the `extensions/shared/` architecture boundary.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_BIND_ADDRESS, formatHostForUrl, resolveLocalProbeHost } from "./lan-host.js";
import { createLogger } from "./logger.js";
import { getRemoteHubConfig } from "../orchestrator/project-settings.js";
import {
  DEFAULT_PI_WS_PORT,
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

export const WS_HUB_INITIAL_RECONNECT_MS = 500;
export const WS_HUB_MAX_RECONNECT_MS = 20_000;
export const WS_HUB_ENDPOINT_OVERRIDE_FILENAME = "ws-hub-endpoint.json";
const DEFAULT_HEARTBEAT_MS = 30_000;

/**
 * Read a hub-refreshed WebSocket endpoint pointer (`$PI_CODING_AGENT_DIR/ws-hub-endpoint.json`)
 * written by `pi-ws-server` when recreating loopback `rex forward share` tunnels after hub restart/reboot.
 * Rejects symlinks, oversized files (>4096B), embedded credentials, non-`ws://`/`wss://` URLs,
 * and overrides whose `instanceId` does not match `expectedInstanceId`.
 */
export function readWsHubEndpointOverride(agentDir?: string, expectedInstanceId?: string): string | null {
  const dir = typeof agentDir === "string" ? agentDir.trim() : "";
  if (!dir) return null;
  const filePath = path.join(dir, WS_HUB_ENDPOINT_OVERRIDE_FILENAME);
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const expected = typeof expectedInstanceId === "string" ? expectedInstanceId.trim() : "";
    const fileInstanceId = typeof raw?.instanceId === "string" ? raw.instanceId.trim() : "";
    if (expected && fileInstanceId && fileInstanceId !== expected) return null;
    const candidate = typeof raw?.wsUrl === "string" ? raw.wsUrl.trim() : "";
    if (!candidate) return null;
    const parsed = new URL(candidate);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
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
  /** Optional dynamic URL resolver invoked on each connect/reconnect attempt (e.g. refreshed Rex forward URL). */
  resolveUrl?: () => string | null;
  token?: string;
  hello?: WsHubClientHello;
  reconnect?: boolean;
  /** Initial reconnect backoff delay in ms (default 500ms). */
  initialReconnectMs?: number;
  /** Maximum bounded reconnect backoff delay in ms (default 20_000ms); retries indefinitely. */
  maxReconnectMs?: number;
  heartbeatMs?: number;
  defaultRpcTimeoutMs?: number;
  /** Unref the underlying TCP socket so short-lived child processes can exit cleanly. */
  unrefSocket?: boolean;
  /** Invoked when auth is permanently revoked (HTTP 401/403 on upgrade or WS close 4003); stops reconnect. */
  onAuthRevoked?: (info: { code?: number; statusCode?: number; reason?: string }) => void;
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
  getSessionId(): string | null;
  getCapabilities(): WsHubDomain[];
  addCapabilities(domains: readonly WsHubDomain[]): boolean;
  send(msg: WsHubMessage): boolean;
  emitEvent(domain: WsHubDomain, event: string, payload?: unknown, sessionId?: string): boolean;
  updateSession(patch: WsHubSessionPatch): boolean;
  rpc<T = unknown>(
    domain: WsHubDomain,
    method: string,
    params?: Record<string, unknown>,
    opts?: { targetSessionId?: string; timeoutMs?: number; msgId?: string },
  ): Promise<T>;
  handleRpc(domain: WsHubDomain, method: string, fn: WsHubRpcHandler): () => void;
  /** Optional per-connection secret proving ownership of the WS session to peer-facing HTTP routes. */
  getSessionSecret?(): string | null;
  /** Signs settings changes for a hub that needs a token: its machine has another settings key file. */
  getSettingsSecret?(): string | undefined;
  onEvent(fn: (ev: WsHubEventMessage) => void): () => void;
  onWelcome(fn: (welcome: WsHubWelcomeMessage) => void): () => void;
  onClose(fn: () => void): () => void;
  onDisconnect(fn: () => void): () => void;
}

export interface WsHubConnectionTarget {
  wsPeerUrl: string;
  wsClientUrl: string;
  httpBaseUrl: string;
  host: string;
  port: number;
  token?: string;
  explicit: boolean;
}

function buildTarget(host: string, port: number, token: string | undefined, explicit: boolean, secure = false): WsHubConnectionTarget {
  const authority = `${formatHostForUrl(host)}:${port}`;
  const wsProto = secure ? "wss" : "ws";
  const httpProto = secure ? "https" : "http";
  return {
    wsPeerUrl: `${wsProto}://${authority}/ws/peer`,
    wsClientUrl: `${wsProto}://${authority}/ws/client`,
    httpBaseUrl: `${httpProto}://${authority}`,
    host,
    port,
    ...(token ? { token } : {}),
    explicit,
  };
}

function readWsHubLockfile(lockfilePath: string): { pid: number; port: number; bind?: string } | null {
  try {
    const st = fs.lstatSync(lockfilePath);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const pid = Number(raw.pid);
    const port = Number(raw.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return {
      pid,
      port,
      bind: typeof raw.bind === "string" && raw.bind ? raw.bind : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the reachable `pi-ws-server` target from env vars (`PI_WS_URL`, `PI_WS_HOST` +
 * `PI_WS_PORT`), the remote hub of the settings (`pi_ws_remote_url`), then the lockfile of the hub on
 * this machine (`PI_WS_LOCKFILE`, `~/.pi/pi-ws-server.lock`).
 *
 * Under `NODE_TEST_CONTEXT`, refuses to dial the ambient host lockfile unless an explicit
 * override (`PI_WS_URL`, `PI_WS_HOST`, `PI_WS_LOCKFILE`, or `opts.wsHubUrl`) is supplied.
 */
export function resolveWsHubConnection(opts?: {
  wsHubUrl?: string;
  wsHubToken?: string;
  env?: NodeJS.ProcessEnv;
  lockfilePath?: string;
  homeDir?: string;
  allowAmbientInNodeTest?: boolean;
}): WsHubConnectionTarget | null {
  const env = opts?.env ?? process.env;
  if (env.PI_WS_DISABLE === "1" || env.PI_WS_DISABLE === "true") return null;

  const givenUrl = (opts?.wsHubUrl ?? env.PI_WS_URL ?? "").trim();
  const remoteHub = givenUrl || env.PI_WS_HOST?.trim() || opts?.lockfilePath?.trim() ? null : getRemoteHubConfig(process.cwd(), env);
  const token = (opts?.wsHubToken ?? (remoteHub?.token || env.PI_WS_TOKEN) ?? "").trim() || undefined;
  const rawUrl = givenUrl || remoteHub?.url || "";
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      const port = parsed.port ? Number(parsed.port) : secure ? 443 : DEFAULT_PI_WS_PORT;
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        return buildTarget(host, port, token, true, secure);
      }
    } catch {
      return null;
    }
  }

  const rawHost = (env.PI_WS_HOST ?? "").trim();
  const rawPort = (env.PI_WS_PORT ?? "").trim();
  if (rawHost) {
    const port = rawPort ? Number(rawPort) : DEFAULT_PI_WS_PORT;
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return buildTarget(rawHost, port, token, true, false);
    }
  }

  const explicitLock = (opts?.lockfilePath ?? env.PI_WS_LOCKFILE ?? "").trim();
  if (explicitLock) {
    const info = readWsHubLockfile(explicitLock);
    if (!info) return null;
    const host = resolveLocalProbeHost(info.bind ?? DEFAULT_BIND_ADDRESS);
    return buildTarget(host, info.port, token, true, false);
  }

  if (env.NODE_TEST_CONTEXT && opts?.allowAmbientInNodeTest !== true) {
    return null;
  }

  const homeDir = opts?.homeDir ?? env.HOME ?? os.homedir();
  const defaultLock = path.join(homeDir, ".pi", "pi-ws-server.lock");
  const info = readWsHubLockfile(defaultLock);
  if (!info) return null;
  const host = resolveLocalProbeHost(info.bind ?? DEFAULT_BIND_ADDRESS);
  return buildTarget(host, info.port, token, false, false);
}

/** Lightweight HTTP probe against `pi-ws-server` `/api/health`. */
export function probeWsHubHealth(httpBaseUrl: string, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL("/api/health", httpBaseUrl);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port ? Number(parsed.port) : 80,
        path: parsed.pathname,
        method: "GET",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length < 8192) body += chunk;
        });
        res.on("end", () => {
          try {
            const json = JSON.parse(body);
            finish(
              res.statusCode === 200 &&
                Boolean(json) &&
                json.service === "pi-ws-server" &&
                json.status === "ok",
            );
          } catch {
            finish(false);
          }
        });
      },
    );
    req.on("error", () => finish(false));
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.end();
  });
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
  const initialReconnectMs =
    typeof opts.initialReconnectMs === "number" && Number.isFinite(opts.initialReconnectMs) && opts.initialReconnectMs > 0
      ? Math.floor(opts.initialReconnectMs)
      : WS_HUB_INITIAL_RECONNECT_MS;
  const maxReconnectMs =
    typeof opts.maxReconnectMs === "number" && Number.isFinite(opts.maxReconnectMs) && opts.maxReconnectMs >= initialReconnectMs
      ? Math.floor(opts.maxReconnectMs)
      : Math.max(initialReconnectMs, WS_HUB_MAX_RECONNECT_MS);
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const defaultRpcTimeoutMs = opts.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const unrefSocket = opts.unrefSocket === true;

  let ws: any = null;
  let closed = false;
  let reconnectDelayMs = initialReconnectMs;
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
  let welcomeSessionSecret: string | null = null;
  const closeListeners = new Set<() => void>();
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
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, maxReconnectMs);
    log.debug("ws_hub_schedule_reconnect", { url: opts.url, delayMs: delay, maxReconnectMs });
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
        welcomeSessionSecret =
          typeof msg.sessionSecret === "string" && msg.sessionSecret.trim() ? msg.sessionSecret : null; // pragma: allowlist secret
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

    let activeUrl = opts.url;
    if (opts.resolveUrl) {
      try {
        const resolved = opts.resolveUrl();
        if (typeof resolved === "string" && resolved.trim()) {
          activeUrl = resolved.trim();
        }
      } catch {
        /* keep default opts.url */
      }
    }

    const wsOpts: Record<string, unknown> = {};
    if (opts.token) {
      wsOpts.headers = { Authorization: `Bearer ${opts.token}` };
    }

    let socket: any;
    try {
      if (opts.createWebSocket) {
        socket = opts.createWebSocket(activeUrl, wsOpts);
      } else {
        const WsCtor = getWsCtor();
        socket = new WsCtor(activeUrl, wsOpts);
      }
    } catch (err: any) {
      log.warn("ws_hub_connect_error", { url: activeUrl, error: err?.message ?? String(err) });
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
      reconnectDelayMs = initialReconnectMs;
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

    if (opts.onAuthRevoked) {
      socket.on("unexpected-response", (req: any, res: any) => {
        if (ws !== socket) return;
        const statusCode = typeof res?.statusCode === "number" ? res.statusCode : undefined;
        if (statusCode === 401 || statusCode === 403) {
          closed = true;
          ws = null;
          clearReconnectTimer();
          clearHeartbeat();
          rejectAllPending(`Authentication revoked (HTTP ${statusCode})`);
          try { res?.resume?.(); } catch {}
          try { req?.destroy?.(); } catch {}
          try {
            socket.terminate?.();
          } catch {
            try { socket.close?.(); } catch {}
          }
          try {
            opts.onAuthRevoked?.({
              statusCode,
              reason: typeof res?.statusMessage === "string" ? res.statusMessage : undefined,
            });
          } catch (err: any) {
            log.warn("ws_hub_auth_revoked_listener_error", { error: err?.message ?? String(err) });
          }
          return;
        }
        // Non-auth unexpected HTTP response: abort handshake and allow reconnect.
        ws = null;
        clearHeartbeat();
        rejectAllPending(`Unexpected HTTP response (${statusCode ?? "unknown"})`);
        try { res?.resume?.(); } catch {}
        try { req?.destroy?.(); } catch {}
        try {
          socket.terminate?.();
        } catch {
          try { socket.close?.(); } catch {}
        }
        scheduleReconnect();
      });
    }

    socket.on("close", (code?: number, reason?: Buffer | string) => {
      if (ws !== socket) return;
      ws = null;
      welcomeSessionSecret = null;
      clearHeartbeat();
      if (opts.onAuthRevoked && code === 4003) {
        closed = true;
        clearReconnectTimer();
        const reasonStr =
          typeof reason === "string"
            ? reason
            : Buffer.isBuffer(reason)
              ? reason.toString("utf8")
              : typeof (reason as any)?.toString === "function"
                ? String((reason as any).toString("utf8"))
                : undefined;
        rejectAllPending(reasonStr || "Authentication revoked (close 4003)");
        try {
          opts.onAuthRevoked({ code, reason: reasonStr || undefined });
        } catch (err: any) {
          log.warn("ws_hub_auth_revoked_listener_error", { error: err?.message ?? String(err) });
        }
        return;
      }
      rejectAllPending("WebSocket disconnected");
      for (const fn of closeListeners) {
        try { fn(); } catch (err: any) {
          log.warn("ws_hub_close_listener_error", { error: err?.message ?? String(err) });
        }
      }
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
    getSessionId(): string | null {
      return helloState?.sessionId ?? null;
    },
    getSessionSecret(): string | null {
      return welcomeSessionSecret;
    },
    getSettingsSecret(): string | undefined {
      return opts.token ? (welcomeSessionSecret ?? undefined) : undefined;
    },
    getCapabilities(): WsHubDomain[] {
      return Array.isArray(helloState?.capabilities) ? [...helloState.capabilities] : [];
    },
    addCapabilities(domains: readonly WsHubDomain[]): boolean {
      if (!helloState || !Array.isArray(domains) || domains.length === 0) return false;
      const current = new Set<WsHubDomain>(helloState.capabilities ?? []);
      let changed = false;
      for (const domain of domains) {
        if (!current.has(domain)) {
          current.add(domain);
          changed = true;
        }
      }
      if (!changed) return false;
      const next = Array.from(current);
      helloState.capabilities = next;
      return send({
        type: "session.update",
        sessionId: helloState.sessionId,
        patch: { capabilities: next },
      });
    },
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
      if (patch.repo !== undefined) helloState.repo = patch.repo;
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
      rpcOpts?: { targetSessionId?: string; timeoutMs?: number; msgId?: string },
    ): Promise<T> {
      if (!isConnected()) {
        return Promise.reject(new WsHubRpcError("not_connected", "WebSocket hub client is not connected"));
      }
      const msgId = rpcOpts?.msgId && rpcOpts.msgId.trim() ? rpcOpts.msgId.trim() : crypto.randomUUID();
      if (pendingRpcs.has(msgId)) {
        return Promise.reject(new Error(`Duplicate in-flight RPC msgId: ${msgId}`));
      }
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

    onClose(fn: () => void): () => void {
      closeListeners.add(fn);
      return () => { closeListeners.delete(fn); };
    },

    onDisconnect(fn: () => void): () => void {
      disconnectListeners.add(fn);
      return () => { disconnectListeners.delete(fn); };
    },
  };
}
