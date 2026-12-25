/**
 * Shared daemon server infrastructure — HTTP setup, WebSocket lifecycle,
 * browser broadcast, ping intervals, and server bootstrap.
 * Used by both pidash-server.ts and pidiff-server.ts.
 */

import * as fs from "node:fs";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as net from "node:net";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isAllowedDaemonOrigin,
  isLocalHostClient,
  isLoopbackBindAddress,
  isValidDaemonHostHeader,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveReachableUrl,
} from "../extensions/shared/lan-host.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { serveUi } from "./serve-ui.ts";

const daemonLog = createLogger("daemon-shared");

export const DEFAULT_DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface AsyncDebugLogWriterOptions {
  /** Minimum delay before attempting to reopen after a stream error (default: 5000ms). */
  reopenBackoffMs?: number;
  /** Maximum log file size in bytes before rotating `.log` -> `.log.1` (default: 5 MB). */
  maxBytes?: number;
  /** Injectable stream factory for testing. */
  createStream?: (logPath: string) => fs.WriteStream;
  /** Injectable clock for testing. */
  now?: () => number;
}

export interface AsyncDebugLogWriter {
  write: (line: string) => void;
  flush: (timeoutMs?: number) => Promise<void>;
  /** Exposed for observability and tests. */
  readonly droppedCount: number;
}

/**
 * Bounded, self-recovering, flushable asynchronous debug file writer.
 *
 * - Bounded memory: when `stream.write()` signals backpressure (`false`), drops
 *   subsequent lines and records a count until `drain`, emitting a single
 *   summary line once drained.
 * - Error recovery: on a stream error, destroys the broken stream and retries
 *   opening after `reopenBackoffMs` on a later `write()` call.
 * - Graceful shutdown: `flush()` ends the stream and resolves when finished or
 *   when `timeoutMs` elapses.
 */
export function createAsyncDebugLogWriter(
  logPath: string,
  onWarn: (msg: string, err?: unknown) => void,
  opts: AsyncDebugLogWriterOptions = {},
): AsyncDebugLogWriter {
  const reopenBackoffMs = opts.reopenBackoffMs ?? 5000;
  const maxBytes = opts.maxBytes ?? DEFAULT_DEBUG_LOG_MAX_BYTES;
  const now = opts.now ?? Date.now;
  const makeStream =
    opts.createStream ??
    ((p: string) => {
      // Open fd synchronously so the file exists immediately on disk (preventing
      // missed rotation if two writes exceed maxBytes in the same tick).
      const fd = fs.openSync(p, "a");
      return fs.createWriteStream(p, { fd, autoClose: true });
    });

  let stream: fs.WriteStream | null = null;
  let rotatingStreams: Set<fs.WriteStream> = new Set();
  let backpressured = false;
  let droppedCount = 0;
  let nextReopenAt = 0;
  let closing = false;
  let bytesWritten = 0;

  function rotateFileIfPresent(): void {
    try {
      if (fs.existsSync(logPath)) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
    } catch (error) {
      onWarn("could not rotate debug log", error);
    }
  }

  function openStream(): fs.WriteStream | null {
    if (closing) return null;
    if (stream && !stream.destroyed) return stream;
    if (now() < nextReopenAt) return null;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      let existingSize = 0;
      try {
        existingSize = fs.statSync(logPath).size;
      } catch {}
      if (maxBytes > 0 && existingSize >= maxBytes) {
        rotateFileIfPresent();
        bytesWritten = 0;
      } else {
        bytesWritten = existingSize;
      }
      const created = makeStream(logPath);
      stream = created;
      backpressured = false;
      created.on("error", (error) => {
        onWarn("debug log stream error", error);
        if (stream === created) {
          stream = null;
          backpressured = false;
          nextReopenAt = now() + reopenBackoffMs;
        }
        try { created.destroy(); } catch {}
      });
      return created;
    } catch (error) {
      onWarn("could not open debug log stream", error);
      stream = null;
      backpressured = false;
      nextReopenAt = now() + reopenBackoffMs;
      return null;
    }
  }

  function armDrain(target: fs.WriteStream): void {
    backpressured = true;
    target.once("drain", () => {
      if (stream !== target) return;
      backpressured = false;
      if (droppedCount > 0 && !closing && !target.destroyed) {
        const count = droppedCount;
        droppedCount = 0;
        try {
          const ok = target.write(`${new Date(now()).toISOString()} [srv] debug log backpressure: dropped ${count} line(s)\n`);
          if (!ok) armDrain(target);
        } catch (error) {
          onWarn("could not write backpressure summary", error);
        }
      }
    });
  }

  // Eagerly open on startup so early messages write immediately
  openStream();

  return {
    get droppedCount() {
      return droppedCount;
    },
    write(line: string) {
      if (closing) return;
      const lineBytes = Buffer.byteLength(line);
      if (maxBytes > 0 && stream && !stream.destroyed && bytesWritten > 0 && bytesWritten + lineBytes > maxBytes) {
        const prev = stream;
        stream = null;
        backpressured = false;
        rotatingStreams.add(prev);
        const untrack = () => { rotatingStreams.delete(prev); };
        prev.once("finish", untrack);
        prev.once("close", untrack);
        prev.once("error", untrack);
        try { prev.end(); } catch { untrack(); }
        rotateFileIfPresent();
        bytesWritten = 0;
      }
      const target = openStream();
      if (!target) return;
      if (backpressured) {
        droppedCount++;
        return;
      }
      try {
        const ok = target.write(line);
        bytesWritten += lineBytes;
        if (!ok) armDrain(target);
      } catch (error) {
        onWarn("could not write debug log", error);
        stream = null;
        backpressured = false;
        nextReopenAt = now() + reopenBackoffMs;
        try { target.destroy(); } catch {}
      }
    },
    flush(timeoutMs = 1500): Promise<void> {
      closing = true;
      const target = stream;
      stream = null;
      backpressured = false;
      const pending: fs.WriteStream[] = [...rotatingStreams];
      if (target && !target.destroyed && !target.writableEnded) {
        pending.push(target);
      }
      if (pending.length === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        let remaining = pending.length;
        const finishAll = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const onOneDone = () => {
          remaining--;
          if (remaining <= 0) finishAll();
        };
        const timer = setTimeout(finishAll, Math.max(0, timeoutMs));
        if (timer.unref) timer.unref();
        for (const s of pending) {
          if (s.destroyed || s.writableFinished) {
            onOneDone();
            continue;
          }
          let oneDone = false;
          const done = () => {
            if (oneDone) return;
            oneDone = true;
            onOneDone();
          };
          s.once("finish", done);
          s.once("close", done);
          s.once("error", done);
          if (s === target) {
            try {
              s.end();
            } catch {
              done();
            }
          }
        }
      });
    },
  };
}

export function resolveUiDir(programPath: string | undefined, moduleUrl: string, ...segments: string[]): string {
  const resolved = path.join(path.dirname(programPath || fileURLToPath(moduleUrl)), ...segments);
  daemonLog.debug("resolved UI directory", { programPath: programPath || "(module URL)", resolved });
  return resolved;
}

const _require = createRequire(import.meta.url);
const WebSocket = _require("ws");

// ── Types ───────────────────────────────────────────────────────────

/** Strip JSONC comments (`//`, `/* ... *\/`) and trailing commas outside string literals. */
function stripJsonc(raw: string): string {
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function isInsideTmpDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const tmp = path.resolve(os.tmpdir());
  return resolved === tmp || resolved.startsWith(`${tmp}${path.sep}`);
}

/**
 * Read global `pi_ws_bind` from `~/.pi/pi-config-settings.json(c)`, honoring
 * `PI_CONFIG_HOME` / `HOME`. Under `NODE_TEST_CONTEXT`, ignores a real non-temp
 * `HOME` when `PI_CONFIG_HOME` is unset so unit tests stay isolated.
 */
export function readGlobalPiWsBind(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configHome = (env.PI_CONFIG_HOME || "").trim();
  const candidates: string[] = [];
  if (configHome) {
    candidates.push(
      path.join(configHome, "pi-config-settings.json"),
      path.join(configHome, "pi-config-settings.jsonc"),
      path.join(configHome, ".pi", "pi-config-settings.json"),
      path.join(configHome, ".pi", "pi-config-settings.jsonc"),
    );
  } else {
    const home = (env.HOME || "").trim() || os.homedir();
    if (env.NODE_TEST_CONTEXT !== undefined && !isInsideTmpDir(home)) {
      return undefined;
    }
    candidates.push(
      path.join(home, ".pi", "pi-config-settings.json"),
      path.join(home, ".pi", "pi-config-settings.jsonc"),
    );
  }
  for (const filePath of candidates) {
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const parsed = JSON.parse(stripJsonc(fs.readFileSync(filePath, "utf8")));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const bind = parseBindAddress((parsed as Record<string, unknown>).pi_ws_bind);
      if (bind) return bind;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Parse a daemon listen address from CLI `--bind <addr>` / `--bind=<addr>`,
 * falling back to `envValue`, global `~/.pi/pi-config-settings.json(c)` `pi_ws_bind`,
 * and `defaultBind` (`"127.0.0.1"`).
 */
export function parseBindArgFromArgv(
  argv: readonly string[],
  envValue: string | undefined,
  defaultBind = DEFAULT_BIND_ADDRESS,
): string {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bind" && i + 1 < argv.length) {
      const parsed = parseBindAddress(argv[i + 1]);
      if (parsed) return parsed;
    } else if (arg.startsWith("--bind=")) {
      const parsed = parseBindAddress(arg.slice("--bind=".length));
      if (parsed) return parsed;
    }
  }
  const fromEnv = parseBindAddress(envValue);
  if (fromEnv) return fromEnv;
  const fromGlobal = readGlobalPiWsBind();
  if (fromGlobal) return fromGlobal;
  return parseBindAddress(defaultBind) ?? DEFAULT_BIND_ADDRESS;
}

/**
 * Validate a browser `Origin` header against the daemon's configured `listenAddress`
 * without artificial RFC 1918 IP-range scoping:
 * - If an explicit `customOriginPattern` is provided, use it.
 * - If bound to loopback (`127.0.0.0/8`, `::1`), accept only loopback `http(s)://` origins.
 * - If bound to a non-loopback address (`0.0.0.0`, `::`, concrete IP), accept loopback
 *   origins and same-origin `http(s)://` requests whose authority matches the `Host` header.
 */
export function isAllowedBrowserOrigin(
  origin: string,
  hostHeader: string | undefined,
  listenAddress: string,
  customOriginPattern?: RegExp,
): boolean {
  if (!origin) return true;
  if (customOriginPattern) return customOriginPattern.test(origin);
  return isAllowedDaemonOrigin(origin, hostHeader, listenAddress);
}

export interface DaemonServerOptions {
  port: number;
  uiDir: string;
  uiName: string;
  log: (msg: string) => void;
  /** Extra /api/* routes before fallback to serveUi */
  extraApiRoutes?: (url: URL, req: IncomingMessage, res: ServerResponse) => boolean;
  /** Called when a pi session WebSocket sends a message (5th arg is the raw decoded WS text). */
  onPiConnect?: (ws: any, req?: IncomingMessage) => void;
  onPiMessage: (ws: any, parsed: any, getPiClient: () => any, setPiClient: (c: any) => void, raw?: string) => void;
  /** Called when a pi session WebSocket closes */
  onPiClose: (piClient: any, ws: any) => void;
  /** Called when a pi session WebSocket errors */
  onPiError?: (piClient: any, ws: any) => void;
  /** Called when a browser WebSocket connects (after adding to set) */
  onBrowserConnect?: (ws: any, req?: IncomingMessage) => void;
  /** Called when a browser WebSocket sends a message */
  onBrowserMessage?: (ws: any, parsed: any) => void;
  /** Called when a browser sends a "watch" message. Receives the ws, sessionId, and the piClient (if found). Return value is stored in browserWatchMap. */
  onBrowserWatch?: (ws: any, sessionId: string | null, piClient: any | null) => any;
  /** Extra WebSocket upgrade paths beyond /ws/pi and /ws/browser */
  extraUpgrades?: (pathname: string, req: IncomingMessage, socket: any, head: Buffer) => boolean;
  /** Listen address (default "127.0.0.1") */
  listenAddress?: string;
  /** Custom origin validation regex (default: listenAddress-aware origin validation) */
  originPattern?: RegExp;
  /** When true, restrict `/ws/pi` upgrades strictly to loopback clients even when bound non-loopback. */
  loopbackOnlyPiWs?: boolean;
  /** When true, disable the legacy `/ws/pi` WebSocket endpoint (used when `pi-ws-server` is the live source). */
  disablePiWs?: boolean;
  /** Register process signal handlers in `start()` (default: true; set false in tests). */
  registerSignalHandlers?: boolean;
  /** Optional async cleanup hook awaited on SIGTERM/SIGINT (bounded by shutdownTimeoutMs). */
  onShutdown?: () => Promise<void> | void;
  /** Max time to wait for onShutdown before exiting on SIGTERM/SIGINT (default: 2000ms). */
  shutdownTimeoutMs?: number;
}

// ── Server factory ──────────────────────────────────────────────────

/** Parse a request target. Null for one that is not a valid URL, such as `//`: throwing in a request handler ends the daemon. */
export function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url || "/", "http://localhost");
  } catch {
    daemonLog.warn("daemon_invalid_request_url", { method: req.method });
    return null;
  }
}

export function rejectInvalidRequestUrl(res: ServerResponse): void {
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Invalid request URL" }));
}

export function rejectInvalidUpgradeUrl(socket: { write(data: string): unknown; destroy(): unknown }): void {
  socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
  socket.destroy();
}

export function createDaemonServer(opts: DaemonServerOptions) {
  const {
    port, uiDir, uiName, log,
    extraApiRoutes,
    onPiConnect, onPiMessage, onPiClose, onPiError,
    onBrowserConnect, onBrowserMessage, onBrowserWatch,
    extraUpgrades,
    listenAddress = DEFAULT_BIND_ADDRESS,
    originPattern,
    loopbackOnlyPiWs = false,
    disablePiWs = false,
    registerSignalHandlers = true,
    onShutdown,
    shutdownTimeoutMs = 2000,
  } = opts;

  let actualPort = port;

  const piClients = new Map<string, any>();
  const browserClients = new Set<any>();
  const browserWatchMap = new WeakMap<any, any>();

  // ── HTTP Server ─────────────────────────────────────────────────

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = parseRequestUrl(req);
    if (!url) {
      rejectInvalidRequestUrl(res);
      return;
    }

    // Let daemon-specific API routes run before generic CORS/OPTIONS shortcuts so
    // loopback-only and GET-only endpoints enforce 403/405 on OPTIONS too.
    if (extraApiRoutes && extraApiRoutes(url, req, res)) return;

    // Anti-DNS-rebinding Host validation (requires localhost or IP literal, never attacker domains).
    // Allow Podman containerized peers probing /api/health via host.containers.internal when loopbackOnlyPiWs is false.
    const isContainerHealthProbe =
      url.pathname === "/api/health" &&
      !loopbackOnlyPiWs &&
      typeof req.headers.host === "string" &&
      /^host\.containers\.internal(?::\d{1,5})?$/i.test(req.headers.host.trim());
    if (
      req.headers.host &&
      !originPattern &&
      !isContainerHealthProbe &&
      !isValidDaemonHostHeader(req.headers.host, listenAddress)
    ) {
      log(`rejected HTTP request with forbidden Host header: ${req.headers.host}`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden host" }));
      return;
    }

    const origin = req.headers.origin || "";
    const originAllowed = isAllowedBrowserOrigin(origin, req.headers.host, listenAddress, originPattern);
    const allowedOrigin = origin && originAllowed ? origin : `http://localhost:${port}`;
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    if (url.pathname === "/api/health") {
      // A daemon whose startup hook failed is listening but degraded: sessions connect and their
      // questions have no consumer. Report that instead of a flat "ok".
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: startupError ? "degraded" : "ok",
        ...(startupError ? { startupError } : {}),
        port: actualPort, bind: listenAddress, sessions: piClients.size, browsers: browserClients.size, uptime: process.uptime(),
      }));
      return;
    }

    if (url.pathname === "/api/sessions") {
      // Strict GET-only policy: any other method must fail closed with 405 (matches pidash-api).
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "GET" });
        res.end(JSON.stringify({ error: "Method Not Allowed: only GET is supported" }));
        return;
      }
      const loopbackBind = isLoopbackBindAddress(listenAddress);
      const normalizedRemote = normalizeIpAddress(req.socket?.remoteAddress);
      const isLoopbackRemote =
        normalizedRemote === "::1" || (net.isIPv4(normalizedRemote) && normalizedRemote.startsWith("127."));
      const stripPrivateFields = loopbackBind && !isLoopbackRemote;
      const sessions = Array.from(piClients.values()).map((c: any) => {
        const s = c.session;
        if (
          stripPrivateFields &&
          s &&
          typeof s === "object" &&
          (s.supervisedPeer === true || s.localhostOnly === true) &&
          ("sessionCostUsd" in s || "sessionUsageTotals" in s || "tokens" in s || "claudeLimits" in s)
        ) {
          const copy = { ...s };
          delete copy.sessionCostUsd;
          delete copy.sessionUsageTotals;
          delete copy.tokens;
          delete copy.claudeLimits;
          return copy;
        }
        return s;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(sessions));
      return;
    }

    serveUi(url.pathname, res, { uiDir, name: uiName, log });
  });

  // ── Pi WebSocket ────────────────────────────────────────────────

  const piWss = disablePiWs ? null : new WebSocket.Server({ noServer: true });
  piWss?.on("connection", (ws: any, req?: IncomingMessage) => {
    let piClient: any = null;
    if (onPiConnect) onPiConnect(ws, req);

    ws.on("message", (data: Buffer) => {
      try {
        const raw = data.toString();
        const parsed = JSON.parse(raw);
        onPiMessage(
          ws, parsed,
          () => piClient,
          (c: any) => { piClient = c; },
          raw,
        );
      } catch (e: any) { log(`pi message error: ${e.message}`); }
    });

    let cleanedUp = false;
    function cleanup(kind: "close" | "error") {
      if (cleanedUp || !piClient) return;
      cleanedUp = true;
      const c = piClient;
      piClient = null;
      try {
        if (kind === "error" && onPiError) onPiError(c, ws);
      } catch (e: any) { log(`onPiError callback error: ${e.message}`); }
      try {
        onPiClose(c, ws);
      } catch (e: any) { log(`onPiClose callback error: ${e.message}`); }
    }
    ws.on("close", () => cleanup("close"));
    ws.on("error", () => cleanup("error"));
  });

  // ── Browser WebSocket ───────────────────────────────────────────

  const browserWss = new WebSocket.Server({ noServer: true });
  browserWss.on("connection", (ws: any, req?: IncomingMessage) => {
    browserClients.add(ws);
    log(`browser connected (total: ${browserClients.size})`);
    if (onBrowserConnect) onBrowserConnect(ws, req);

    ws.on("message", (data: Buffer) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === "watch") {
          const watchId = parsed.sessionId ?? null;
          const client = watchId ? piClients.get(watchId) : null;
          const watchData = onBrowserWatch ? onBrowserWatch(ws, watchId, client) : watchId;
          browserWatchMap.set(ws, watchData);
          log(`browser watching: ${watchId}`);
          return;
        }
        if (onBrowserMessage) onBrowserMessage(ws, parsed);
      } catch (e: any) { log(`browser message error: ${e.message}`); }
    });

    ws.on("close", () => {
      browserClients.delete(ws);
      log(`browser disconnected (total: ${browserClients.size})`);
    });
    ws.on("error", () => browserClients.delete(ws));
  });

  // ── Upgrade routing ─────────────────────────────────────────────

  server.on("upgrade", (req: IncomingMessage, socket: any, head: Buffer) => {
    const url = parseRequestUrl(req);
    if (!url) {
      rejectInvalidUpgradeUrl(socket);
      return;
    }
    if (req.headers.host && !originPattern && !isValidDaemonHostHeader(req.headers.host, listenAddress)) {
      // Allow Podman containerized peers connecting to /ws/pi via host.containers.internal when loopbackOnlyPiWs is false.
      const isContainerPiWs =
        url.pathname === "/ws/pi" &&
        !loopbackOnlyPiWs &&
        /^host\.containers\.internal(?::\d{1,5})?$/i.test(req.headers.host.trim());
      if (!isContainerPiWs) {
        log(`rejected WebSocket upgrade with forbidden Host header: ${req.headers.host}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    const origin = req.headers.origin || "";
    if (origin && !isAllowedBrowserOrigin(origin, req.headers.host, listenAddress, originPattern)) {
      log(`rejected WebSocket upgrade from origin: ${origin}`);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws/pi" && piWss) {
      if (
        loopbackOnlyPiWs &&
        !isLocalHostClient(req.socket?.remoteAddress, listenAddress, req.socket?.localAddress)
      ) {
        log(`rejected non-local /ws/pi upgrade from ${req.socket?.remoteAddress || "unknown"}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      piWss.handleUpgrade(req, socket, head, (ws: any) => piWss.emit("connection", ws, req));
    } else if (url.pathname === "/ws/browser") {
      if (
        isLoopbackBindAddress(listenAddress) &&
        !isLocalHostClient(req.socket?.remoteAddress, listenAddress, req.socket?.localAddress)
      ) {
        log(`rejected non-local /ws/browser upgrade on loopback bind from ${req.socket?.remoteAddress || "unknown"}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      browserWss.handleUpgrade(req, socket, head, (ws: any) => browserWss.emit("connection", ws, req));
    } else if (extraUpgrades && extraUpgrades(url.pathname, req, socket, head)) {
      // handled by caller
    } else {
      socket.destroy();
    }
  });

  // ── Ping interval ──────────────────────────────────────────────

  const pingInterval = disablePiWs
    ? null
    : setInterval(() => {
        for (const [, client] of piClients) {
          if (client.ws && typeof client.ws.ping === "function") { try { client.ws.ping(); } catch {} }
        }
      }, 30000);
  if (pingInterval?.unref) pingInterval.unref();

  // ── Broadcast helpers ──────────────────────────────────────────

  function broadcastToBrowsers(eventOrRaw: object | string) {
    if (browserClients.size === 0) return;
    const data = typeof eventOrRaw === "string" ? eventOrRaw : JSON.stringify(eventOrRaw);
    for (const browser of browserClients) {
      try { browser.send(data); } catch { browserClients.delete(browser); }
    }
  }

  function sendToMatchingBrowsers(
    predicate: (browser: any, watchData: any) => boolean,
    eventOrRaw: object | string,
  ) {
    let data: string | null = null;
    for (const browser of browserClients) {
      if (!predicate(browser, browserWatchMap.get(browser))) continue;
      if (data === null) {
        data = typeof eventOrRaw === "string" ? eventOrRaw : JSON.stringify(eventOrRaw);
      }
      try { browser.send(data); } catch { browserClients.delete(browser); }
    }
  }

  // ── Start ─────────────────────────────────────────────────────

  /** Set by the caller once listening succeeds; nothing with side effects (a Discord bot, a watcher)
   *  may start before that, or a second daemon that loses the port leaves a duplicate bot running. */
  let onListening: (() => void) | null = null;
  /** Set when a startup hook threw: the daemon answers HTTP but one of its consumers is missing
   *  (a Discord bot, a watcher), so /api/health must not claim to be healthy. */
  let startupError: string | null = null;

  function start(afterListen?: () => void) {
    onListening = afterListen ?? null;
    server.listen(port, listenAddress, () => {
      const addr = server.address();
      if (addr && typeof addr === "object") actualPort = addr.port;
      const listenUrl = `http://${formatHostForUrl(listenAddress)}:${actualPort}`;
      const reachable = resolveReachableUrl({ bind: listenAddress, port: actualPort });
      const logLine = isWildcardBindAddress(listenAddress)
        ? `listening on ${listenUrl} (reachable at ${reachable.url})`
        : `listening on ${listenUrl}`;
      log(logLine);
      try {
        onListening?.();
      } catch (error: any) {
        startupError = String(error?.message ?? error);
        log(`afterListen failed: ${startupError}`);
      }
    });

    server.on("error", (err: any) => {
      if (err.code === "EADDRINUSE") {
        log(`port ${port} already in use — daemon likely already running`);
        // `return` matters: relying on exit() to stop execution made a second daemon log a
        // misleading "server error" and report failure when exit was intercepted (tests) or thrown.
        process.exit(0);
        return;
      }
      log(`server error: ${err.message}`);
      process.exit(1);
      return;
    });

    if (registerSignalHandlers) {
      let shuttingDown = false;
      const handleShutdownSignal = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        server.close();
        const finish = () => { process.exit(0); };
        if (!onShutdown) {
          finish();
          return;
        }
        const forceExitTimer = setTimeout(finish, Math.max(0, shutdownTimeoutMs));
        if (forceExitTimer.unref) forceExitTimer.unref();
        Promise.resolve()
          .then(() => onShutdown())
          .catch((error: any) => { daemonLog.warn("onShutdown error", error); })
          .finally(() => {
            clearTimeout(forceExitTimer);
            finish();
          });
      };

      process.on("SIGHUP", () => {});
      process.on("SIGTERM", handleShutdownSignal);
      process.on("SIGINT", handleShutdownSignal);
    }
  }

  async function stop(): Promise<void> {
    if (pingInterval) clearInterval(pingInterval);
    for (const browser of browserClients) {
      try { browser.close(1001, "Server shutting down"); } catch {}
    }
    browserClients.clear();
    if (piWss) {
      for (const peer of piWss.clients) {
        try {
          if (typeof peer.terminate === "function") peer.terminate();
          else peer.close(1001, "Server shutting down");
        } catch {}
      }
    }
    await new Promise<void>((resolve) => {
      const closeServer = () => {
        if (server.listening) server.close(() => resolve());
        else resolve();
      };
      browserWss.close(() => {
        if (piWss) piWss.close(closeServer);
        else closeServer();
      });
    });
    if (onShutdown) {
      await Promise.resolve(onShutdown()).catch((error: any) => {
        daemonLog.warn("onShutdown error", error);
      });
    }
  }

  return {
    server,
    piClients,
    browserClients,
    browserWatchMap,
    broadcastToBrowsers,
    sendToMatchingBrowsers,
    piWss,
    browserWss,
    getPort: () => actualPort,
    getStartupError: () => startupError,
    start,
    stop,
  };
}
