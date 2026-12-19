/**
 * Parent-child security confirmation bridge for subagents (#1879).
 *
 * Bridges blocking security confirmation prompts (`select` / `notify`) from
 * sync and async subagent child processes (`PI_SUBAGENT_CHILD=1`) back to an
 * interactive parent TUI over a local-only, 0o600 Unix domain socket guarded by
 * per-spawn 32-byte constant-time-verified tokens.
 *
 * Security invariants:
 * - Zero new dependencies: pure Node (`node:net`, `node:crypto`, `node:fs`, `node:path`).
 * - Tokens are issued ONLY by an interactive parent TUI (`hasInteractiveTui(ctx)`),
 *   never for fireAndForget/cron/dream/retro workers, and scrubbed from nested children.
 * - Parent re-checks `hasInteractiveTui(parentCtx)` and `getAfkState(parentCtx)` live
 *   for every prompt and serializes concurrent subagent dialogs via a FIFO queue.
 * - Child always fails closed (`undefined`) on missing env, error, timeout, disconnect,
 *   `unauthorized`, `no_ui`, or `afk`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { createBridgedUi, type BridgedUi } from "../shared/ui-bridge.js";
import { createWsHubClient, type WsHubClient } from "../shared/ws-hub-client.js";
import { buildAfkDeferredApprovalNote, getAfkState } from "./afk-state.js";
import type { BashPolicyUi } from "./bash-policy.js";
import { CONFIRM_BRIDGE_SOCK_ENV, CONFIRM_BRIDGE_TOKEN_ENV } from "./subagent-child-spec.js";

const log = createLogger("subagent_confirm_bridge");

export { CONFIRM_BRIDGE_SOCK_ENV, CONFIRM_BRIDGE_TOKEN_ENV };

const MAX_LINE_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 4096;
const MAX_OPTIONS_COUNT = 16;
const MAX_OPTION_CHARS = 256;
const SERVER_HEADER_TIMEOUT_MS = 5_000;
const DEFAULT_SELECT_TIMEOUT_MS = 300_000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 5_000;
const CONNECT_RETRY_DELAY_MS = 15;
const MAX_CONNECT_RETRIES = 4;
/** Safe margin under macOS (104) and Linux (108) `sockaddr_un.sun_path` limits. */
const UNIX_SOCK_MAX_BYTES = 95;

export interface SubagentConfirmTokenInput {
  agentName: string;
  mode: "sync" | "async";
  cwd: string;
  abortSignal?: AbortSignal;
}

export interface IssuedConfirmBridgeToken {
  env: {
    [CONFIRM_BRIDGE_SOCK_ENV]: string;
    [CONFIRM_BRIDGE_TOKEN_ENV]: string;
  };
  revoke: () => void;
}

export interface SubagentConfirmBridgeServerOptions {
  /** Returns the parent's current live ExtensionContext (or null if stale/unavailable). */
  getLiveCtx: () => any | null;
  /** Optional shared BridgedUi instance (defaults to `createBridgedUi(pi)`). */
  bridgedUi?: BridgedUi;
  /** Optional socket directory override (defaults to parent session `<cwd>/.pi/run`). */
  socketDir?: string;
  /** Optional parent process environment override for `hasInteractiveTui` checks (defaults to `process.env`). */
  parentEnv?: NodeJS.ProcessEnv;
}

export interface SubagentConfirmBridgeServer {
  issueToken(input: SubagentConfirmTokenInput): IssuedConfirmBridgeToken;
  /** Resolves once the listening socket is bound (or immediately if not yet started). */
  whenReady(): Promise<void>;
  /** Current socket path if lazily started, else null. */
  getSocketPath(): string | null;
  /** Close server, abort active prompts, revoke tokens, and unlink socket file. */
  close(): void;
}

export interface ParentConfirmBridgeUiOptions {
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Delete bridge credentials from `env` after capturing them in closure memory.
   * Defaults to `true` when reading `process.env`, and `false` for explicit test env objects.
   */
  consumeEnv?: boolean;
  /** Invoked when the parent denies a prompt because parent AFK mode is active. */
  onAfkNote?: (note: string) => void;
  /** Timeout for interactive `select` round-trip in ms (default 300_000). */
  selectTimeoutMs?: number;
  /** Timeout for `notify` round-trip in ms (default 5_000). */
  notifyTimeoutMs?: number;
  /** Optional bearer token when forwarding confirmations over `pi-ws-server` (`ws://` / `wss://`). */
  wsHubToken?: string;
}

export interface ParentConfirmBridgeUi extends BashPolicyUi {
  select(
    title: string,
    options: string[],
    callOpts?: { onAfkNote?: (note: string) => void },
  ): Promise<string | undefined>;
}

interface TokenRecord {
  token: string;
  tokenBuf: Buffer;
  agentName: string;
  mode: "sync" | "async";
  cwd: string;
  revoked: boolean;
  activeSelects: number;
  sockets: Set<net.Socket>;
  abortControllers: Set<AbortController>;
  detachAbort?: () => void;
}

type BridgeResponse =
  | { ok: true; value?: string | null }
  | { ok: false; error: string; afkNote?: string };

interface ResolvedSocketLocation {
  socketPath: string;
  ownedFallbackDir: string | null;
}

/** Strip ASCII control chars (preserving `\n` when allowed). */
function stripBridgeControlChars(raw: string, allowNewline: boolean): string {
  const normalized = allowNewline ? raw.replace(/\r\n/g, "\n") : raw;
  return allowNewline
    ? normalized.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    : normalized.replace(/[\x00-\x1f\x7f]/g, "");
}

/** Strip ASCII control chars (preserving `\n` when allowed) and cap string length (for non-interactive notices). */
function sanitizeBridgeText(raw: string, maxChars: number, allowNewline: boolean): string {
  return stripBridgeControlChars(raw, allowNewline).slice(0, maxChars);
}

function resolveSocketPath(baseDir: string): ResolvedSocketLocation {
  const hex6 = crypto.randomBytes(6).toString("hex");
  if (process.platform === "win32") {
    return {
      socketPath: `\\\\.\\pipe\\pi-subagent-confirm-${process.pid}-${hex6}`,
      ownedFallbackDir: null,
    };
  }

  const primary = path.join(baseDir, `subagent-confirm-${process.pid}-${hex6}.sock`);
  if (Buffer.byteLength(primary, "utf8") <= UNIX_SOCK_MAX_BYTES) {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    return { socketPath: primary, ownedFallbackDir: null };
  }

  const compact = path.join(baseDir, `scb-${process.pid}-${hex6.slice(0, 8)}.sock`);
  if (Buffer.byteLength(compact, "utf8") <= UNIX_SOCK_MAX_BYTES) {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    return { socketPath: compact, ownedFallbackDir: null };
  }

  // Deep worktree paths can exceed sun_path limits (~104-108 bytes); create an
  // exclusive randomized 0o700 temp directory instead of a predictable /tmp path.
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-scb-"));
  try {
    fs.chmodSync(fallbackDir, 0o700);
  } catch {
    /* best-effort */
  }
  return {
    socketPath: path.join(fallbackDir, "b.sock"),
    ownedFallbackDir: fallbackDir,
  };
}

function sendJsonLine(socket: net.Socket, payload: BridgeResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.end(`${JSON.stringify(payload)}\n`);
  } catch {
    try {
      socket.destroy();
    } catch {
      /* best-effort */
    }
  }
}

export function createSubagentConfirmBridgeServer(
  pi: ExtensionAPI,
  options: SubagentConfirmBridgeServerOptions,
): SubagentConfirmBridgeServer {
  const bridgedUi = options.bridgedUi ?? createBridgedUi(pi);
  const activeTokens = new Map<string, TokenRecord>();
  const allSockets = new Set<net.Socket>();
  let server: net.Server | null = null;
  let socketPath: string | null = null;
  let ownedFallbackDir: string | null = null;
  let readyPromise: Promise<void> = Promise.resolve();
  let closed = false;
  let exitListenerAttached = false;
  let selectQueue: Promise<void> = Promise.resolve();

  function findTokenConstantTime(provided: unknown): TokenRecord | null {
    if (typeof provided !== "string" || provided.length === 0) return null;
    const providedBuf = Buffer.from(provided, "utf8");
    let matched: TokenRecord | null = null;
    for (const rec of activeTokens.values()) {
      if (
        !rec.revoked &&
        providedBuf.length === rec.tokenBuf.length &&
        crypto.timingSafeEqual(providedBuf, rec.tokenBuf)
      ) {
        matched = rec;
      }
    }
    return matched;
  }

  function cleanupSocketArtifacts(): void {
    if (socketPath && process.platform !== "win32") {
      try {
        fs.unlinkSync(socketPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          log.debug("confirm_bridge_unlink_failed", {
            socketPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (ownedFallbackDir) {
      const dirToRemove = ownedFallbackDir;
      ownedFallbackDir = null;
      try {
        fs.rmSync(dirToRemove, { recursive: true, force: true });
      } catch (err: unknown) {
        log.debug("confirm_bridge_fallback_rmdir_failed", {
          dir: dirToRemove,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  function revokeRecord(rec: TokenRecord): void {
    if (rec.revoked) return;
    rec.revoked = true;
    activeTokens.delete(rec.token);
    rec.detachAbort?.();
    rec.detachAbort = undefined;
    for (const ac of [...rec.abortControllers]) {
      try {
        ac.abort();
      } catch {
        /* best-effort */
      }
    }
    rec.abortControllers.clear();
    for (const sock of [...rec.sockets]) {
      try {
        sock.destroy();
      } catch {
        /* best-effort */
      }
    }
    rec.sockets.clear();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const rec of [...activeTokens.values()]) {
      revokeRecord(rec);
    }
    for (const sock of [...allSockets]) {
      try {
        sock.destroy();
      } catch {
        /* best-effort */
      }
    }
    allSockets.clear();
    if (server) {
      const srv = server;
      server = null;
      try {
        srv.close();
      } catch {
        /* best-effort */
      }
    }
    cleanupSocketArtifacts();
    if (exitListenerAttached) {
      exitListenerAttached = false;
      process.removeListener("exit", onProcessExit);
    }
  }

  function onProcessExit(): void {
    close();
  }

  function enqueueSelect(task: () => Promise<void>): void {
    const next = selectQueue.then(task, task);
    selectQueue = next.catch((err) => {
      log.warn("confirm_bridge_queue_error", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  function handleMessage(socket: net.Socket, rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      sendJsonLine(socket, { ok: false, error: "invalid_json" });
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJsonLine(socket, { ok: false, error: "invalid_request" });
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const rec = findTokenConstantTime(msg.token);
    if (!rec) {
      log.warn("confirm_bridge_unauthorized_request");
      sendJsonLine(socket, { ok: false, error: "unauthorized" });
      return;
    }

    rec.sockets.add(socket);
    socket.once("close", () => {
      rec.sockets.delete(socket);
    });

    if (msg.type === "notify") {
      const message =
        typeof msg.message === "string" ? sanitizeBridgeText(msg.message, MAX_TITLE_CHARS, true) : "";
      const rawLevel = msg.level;
      const level: "info" | "warning" | "error" =
        rawLevel === "warning" || rawLevel === "error" ? rawLevel : "info";
      const parentCtx = options.getLiveCtx();
      if (hasInteractiveTui(parentCtx, options.parentEnv) && typeof parentCtx?.ui?.notify === "function" && message) {
        try {
          parentCtx.ui.notify(`[${sanitizeBridgeText(rec.agentName, 128, false)}] ${message}`, level);
        } catch (err) {
          log.debug("confirm_bridge_notify_failed", {
            agent: rec.agentName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      sendJsonLine(socket, { ok: true });
      return;
    }

    if (msg.type === "select") {
      if (
        typeof msg.title !== "string" ||
        !Array.isArray(msg.options) ||
        msg.options.length === 0 ||
        !msg.options.every((opt) => typeof opt === "string")
      ) {
        sendJsonLine(socket, { ok: false, error: "invalid_request" });
        return;
      }

      const rawTitle = stripBridgeControlChars(msg.title, true);
      const rawOptions = (msg.options as string[]).map((opt) => stripBridgeControlChars(opt, false));
      // Fail closed on oversized select prompts rather than silently truncating destructive command suffixes.
      if (
        rawTitle.length > MAX_TITLE_CHARS ||
        rawOptions.length > MAX_OPTIONS_COUNT ||
        rawOptions.some((opt) => opt.length > MAX_OPTION_CHARS)
      ) {
        log.warn("confirm_bridge_oversized_select_rejected", {
          agent: rec.agentName,
          titleLength: rawTitle.length,
          optionCount: rawOptions.length,
        });
        sendJsonLine(socket, { ok: false, error: "invalid_request" });
        return;
      }

      const selectOptions = rawOptions.filter((opt) => opt.length > 0);
      if (selectOptions.length === 0) {
        sendJsonLine(socket, { ok: false, error: "invalid_request" });
        return;
      }

      if (rec.activeSelects >= 1) {
        log.warn("confirm_bridge_concurrent_select_rejected", { agent: rec.agentName });
        sendJsonLine(socket, { ok: false, error: "busy" });
        return;
      }
      rec.activeSelects++;

      const title = rawTitle;
      let disconnected = socket.destroyed;
      const promptAc = new AbortController();
      rec.abortControllers.add(promptAc);

      let resolveDisconnect: (() => void) | null = null;
      const disconnectPromise = new Promise<"__disconnected__">((resolve) => {
        if (disconnected) {
          resolve("__disconnected__");
          return;
        }
        resolveDisconnect = () => resolve("__disconnected__");
      });

      const onDisconnect = () => {
        if (disconnected) return;
        disconnected = true;
        try {
          promptAc.abort();
        } catch {
          /* best-effort */
        }
        resolveDisconnect?.();
      };
      socket.once("close", onDisconnect);
      socket.once("error", onDisconnect);

      enqueueSelect(async () => {
        try {
          if (closed || disconnected || rec.revoked) {
            return;
          }

          const parentCtx = options.getLiveCtx();
          if (!hasInteractiveTui(parentCtx, options.parentEnv)) {
            sendJsonLine(socket, { ok: false, error: "no_ui" });
            return;
          }

          const afkBefore = getAfkState(parentCtx);
          if (afkBefore.afkActive) {
            sendJsonLine(socket, {
              ok: false,
              error: "afk",
              afkNote: buildAfkDeferredApprovalNote(afkBefore),
            });
            return;
          }

          const headerAgent = sanitizeBridgeText(rec.agentName, 128, false);
          const headerCwd = sanitizeBridgeText(rec.cwd, 512, false);
          const prefixedTitle = `[Subagent: ${headerAgent} · ${rec.mode} · ${headerCwd}]\n${title}`;
          const selectPromise = Promise.resolve(
            bridgedUi.select(parentCtx, prefixedTitle, selectOptions, {
              blockedKind: "permission",
              signal: promptAc.signal,
            }),
          );
          // Prevent unhandled rejection if disconnect wins the race and select later rejects.
          selectPromise.catch(() => {});

          const outcome = await Promise.race([selectPromise, disconnectPromise]);
          if (outcome === "__disconnected__" || closed || disconnected || rec.revoked) {
            return;
          }

          // Re-check interactive TUI and AFK state even when a selection resolved.
          const liveCtxAfter = options.getLiveCtx();
          if (!hasInteractiveTui(liveCtxAfter, options.parentEnv)) {
            sendJsonLine(socket, { ok: false, error: "no_ui" });
            return;
          }

          const afkAfter = getAfkState(liveCtxAfter);
          if (afkAfter.afkActive) {
            sendJsonLine(socket, {
              ok: false,
              error: "afk",
              afkNote: buildAfkDeferredApprovalNote(afkAfter),
            });
            return;
          }

          sendJsonLine(socket, { ok: true, value: outcome ?? null });
        } catch (err) {
          log.warn("confirm_bridge_select_failed", {
            agent: rec.agentName,
            error: err instanceof Error ? err.message : String(err),
          });
          if (!disconnected && !closed) {
            sendJsonLine(socket, { ok: false, error: "prompt_failed" });
          }
        } finally {
          rec.activeSelects = Math.max(0, rec.activeSelects - 1);
          rec.abortControllers.delete(promptAc);
          socket.removeListener("close", onDisconnect);
          socket.removeListener("error", onDisconnect);
        }
      });
      return;
    }

    sendJsonLine(socket, { ok: false, error: "unknown_type" });
  }

  function handleConnection(socket: net.Socket): void {
    if (closed) {
      socket.destroy();
      return;
    }
    allSockets.add(socket);
    socket.once("close", () => {
      allSockets.delete(socket);
    });
    socket.on("error", () => {
      /* handled via close */
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let handled = false;

    const headerTimer = setTimeout(() => {
      if (handled) return;
      handled = true;
      sendJsonLine(socket, { ok: false, error: "timeout" });
    }, SERVER_HEADER_TIMEOUT_MS);
    headerTimer.unref();

    const finishLine = (lineBuf: Buffer) => {
      if (handled) return;
      handled = true;
      clearTimeout(headerTimer);
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      if (lineBuf.length > MAX_LINE_BYTES) {
        sendJsonLine(socket, { ok: false, error: "payload_too_large" });
        return;
      }
      handleMessage(socket, lineBuf.toString("utf8").trim());
    };

    const onData = (chunk: Buffer) => {
      if (handled) return;
      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx !== -1) {
        const lineLen = totalBytes + newlineIdx;
        if (lineLen > MAX_LINE_BYTES) {
          handled = true;
          clearTimeout(headerTimer);
          sendJsonLine(socket, { ok: false, error: "payload_too_large" });
          return;
        }
        chunks.push(chunk.subarray(0, newlineIdx));
        finishLine(Buffer.concat(chunks, lineLen));
        return;
      }

      totalBytes += chunk.length;
      if (totalBytes > MAX_LINE_BYTES) {
        handled = true;
        clearTimeout(headerTimer);
        sendJsonLine(socket, { ok: false, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (handled) return;
      if (totalBytes === 0) {
        handled = true;
        clearTimeout(headerTimer);
        return;
      }
      finishLine(Buffer.concat(chunks, totalBytes));
    };

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", () => {
      clearTimeout(headerTimer);
    });
  }

  function ensureListening(): string {
    if (server && socketPath) return socketPath;
    if (closed) {
      throw new Error("Subagent confirm bridge server is closed");
    }

    const parentCwd = options.getLiveCtx()?.cwd || process.cwd();
    const baseDir = options.socketDir ?? path.join(parentCwd, ".pi", "run");
    const resolved = resolveSocketPath(baseDir);
    const resolvedPath = resolved.socketPath;
    socketPath = resolvedPath;
    ownedFallbackDir = resolved.ownedFallbackDir;

    const srv = net.createServer((socket) => handleConnection(socket));
    server = srv;

    readyPromise = new Promise<void>((resolve) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      srv.once("listening", () => {
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(resolvedPath, 0o600);
          } catch (err) {
            log.warn("confirm_bridge_chmod_failed", {
              socketPath: resolvedPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        log.debug("confirm_bridge_listening", { socketPath: resolvedPath });
        settle();
      });
      srv.once("error", (err) => {
        log.warn("confirm_bridge_server_error", {
          socketPath: resolvedPath,
          error: err.message,
        });
        settle();
      });
    });

    try {
      srv.listen(resolvedPath);
      srv.unref();
    } catch (err) {
      server = null;
      cleanupSocketArtifacts();
      socketPath = null;
      throw err;
    }

    if (!exitListenerAttached) {
      exitListenerAttached = true;
      process.once("exit", onProcessExit);
    }

    return resolvedPath;
  }

  pi.on("session_shutdown", () => {
    close();
  });

  return {
    issueToken(input: SubagentConfirmTokenInput): IssuedConfirmBridgeToken {
      const sock = ensureListening();
      const token = crypto.randomBytes(32).toString("hex");
      const rec: TokenRecord = {
        token,
        tokenBuf: Buffer.from(token, "utf8"),
        agentName: input.agentName,
        mode: input.mode,
        cwd: input.cwd,
        revoked: false,
        activeSelects: 0,
        sockets: new Set(),
        abortControllers: new Set(),
      };
      activeTokens.set(token, rec);

      if (input.abortSignal) {
        if (input.abortSignal.aborted) {
          revokeRecord(rec);
        } else {
          const onAbort = () => revokeRecord(rec);
          input.abortSignal.addEventListener("abort", onAbort, { once: true });
          rec.detachAbort = () => {
            input.abortSignal?.removeEventListener("abort", onAbort);
          };
        }
      }

      log.debug("confirm_bridge_token_issued", {
        agent: input.agentName,
        mode: input.mode,
      });

      return {
        env: {
          [CONFIRM_BRIDGE_SOCK_ENV]: sock,
          [CONFIRM_BRIDGE_TOKEN_ENV]: token,
        },
        revoke: () => {
          revokeRecord(rec);
          log.debug("confirm_bridge_token_revoked", {
            agent: input.agentName,
            mode: input.mode,
          });
        },
      };
    },

    whenReady(): Promise<void> {
      return readyPromise;
    },

    getSocketPath(): string | null {
      return socketPath;
    },

    close,
  };
}

function sendBridgeRequest(
  sockPath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  attempt = 0,
): Promise<BridgeResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const socket = net.createConnection(sockPath);

    const finish = (result: BridgeResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        /* best-effort */
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      log.warn("confirm_bridge_client_timeout", {
        type: payload.type,
        timeoutMs,
      });
      finish(null);
    }, timeoutMs);
    timer.unref();

    socket.once("connect", () => {
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish(null);
      }
    });

    const parseResponse = (buf: Buffer) => {
      try {
        const parsed = JSON.parse(buf.toString("utf8").trim());
        if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") {
          finish(parsed as BridgeResponse);
          return;
        }
      } catch {
        /* fail closed */
      }
      finish(null);
    };

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx !== -1) {
        const lineLen = totalBytes + newlineIdx;
        if (lineLen > MAX_LINE_BYTES) {
          finish(null);
          return;
        }
        chunks.push(chunk.subarray(0, newlineIdx));
        parseResponse(Buffer.concat(chunks, lineLen));
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_LINE_BYTES) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    socket.once("end", () => {
      if (settled) return;
      if (totalBytes > 0) {
        parseResponse(Buffer.concat(chunks, totalBytes));
      } else {
        finish(null);
      }
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      // Retry briefly if the parent socket is still completing async bind on the immediate tick.
      if (
        (err.code === "ENOENT" || err.code === "ECONNREFUSED") &&
        attempt < MAX_CONNECT_RETRIES
      ) {
        settled = true;
        clearTimeout(timer);
        try {
          socket.destroy();
        } catch {
          /* best-effort */
        }
        const retryTimer = setTimeout(() => {
          void sendBridgeRequest(sockPath, payload, timeoutMs, attempt + 1).then(resolve);
        }, CONNECT_RETRY_DELAY_MS);
        retryTimer.unref();
        return;
      }
      log.debug("confirm_bridge_client_error", {
        type: payload.type,
        code: err.code ?? null,
        error: err.message,
      });
      finish(null);
    });

    socket.once("close", () => {
      if (!settled) finish(null);
    });
  });
}

function isWsHubConfirmUrl(raw: string): boolean {
  return /^wss?:\/\//i.test(raw);
}

/**
 * Attach a parent-side `confirm:prompt` RPC handler on a connected `pi-ws-server` peer client
 * so child/peer `confirm.request` calls flow through the interactive parent TUI with identical
 * serialization, AFK, and fail-closed guarantees as the local UDS bridge (#1891).
 */
export function attachWsHubConfirmBridge(
  client: WsHubClient,
  pi: ExtensionAPI,
  options: SubagentConfirmBridgeServerOptions,
): () => void {
  const bridgedUi = options.bridgedUi ?? createBridgedUi(pi);
  let selectQueue: Promise<void> = Promise.resolve();
  let disposed = false;

  const off = client.handleRpc("confirm", "prompt", async (params) => {
    if (disposed) return { ok: false, error: "closed" };
    const p = (params ?? {}) as Record<string, unknown>;
    const agentName = typeof p.agentName === "string" && p.agentName.trim() ? p.agentName.trim() : "subagent";
    const mode = p.mode === "async" ? "async" : "sync";
    const cwd = typeof p.cwd === "string" ? p.cwd : "";

    if (p.type === "notify") {
      const message =
        typeof p.message === "string" ? sanitizeBridgeText(p.message, MAX_TITLE_CHARS, true) : "";
      const level: "info" | "warning" | "error" =
        p.level === "warning" || p.level === "error" ? p.level : "info";
      const parentCtx = options.getLiveCtx();
      if (hasInteractiveTui(parentCtx, options.parentEnv) && typeof parentCtx?.ui?.notify === "function" && message) {
        try {
          parentCtx.ui.notify(`[${sanitizeBridgeText(agentName, 128, false)}] ${message}`, level);
        } catch (err) {
          log.debug("ws_confirm_bridge_notify_failed", {
            agent: agentName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { ok: true };
    }

    if (p.type !== "select") {
      return { ok: false, error: "unknown_type" };
    }

    if (
      typeof p.title !== "string" ||
      !Array.isArray(p.options) ||
      p.options.length === 0 ||
      !p.options.every((opt) => typeof opt === "string")
    ) {
      return { ok: false, error: "invalid_request" };
    }

    const rawTitle = stripBridgeControlChars(p.title, true);
    const rawOptions = (p.options as string[]).map((opt) => stripBridgeControlChars(opt, false));
    if (
      rawTitle.length > MAX_TITLE_CHARS ||
      rawOptions.length > MAX_OPTIONS_COUNT ||
      rawOptions.some((opt) => opt.length > MAX_OPTION_CHARS)
    ) {
      return { ok: false, error: "invalid_request" };
    }
    const selectOptions = rawOptions.filter((opt) => opt.length > 0);
    if (selectOptions.length === 0) {
      return { ok: false, error: "invalid_request" };
    }

    return await new Promise<BridgeResponse>((resolve) => {
      const run = async () => {
        if (disposed) {
          resolve({ ok: false, error: "closed" });
          return;
        }
        const parentCtx = options.getLiveCtx();
        if (!hasInteractiveTui(parentCtx, options.parentEnv)) {
          resolve({ ok: false, error: "no_ui" });
          return;
        }
        const afkBefore = getAfkState(parentCtx);
        if (afkBefore.afkActive) {
          resolve({ ok: false, error: "afk", afkNote: buildAfkDeferredApprovalNote(afkBefore) });
          return;
        }
        const headerAgent = sanitizeBridgeText(agentName, 128, false);
        const headerCwd = sanitizeBridgeText(cwd, 512, false);
        const prefixedTitle = `[Subagent: ${headerAgent} · ${mode} · ${headerCwd}]\n${rawTitle}`;
        try {
          const outcome = await Promise.resolve(
            bridgedUi.select(parentCtx, prefixedTitle, selectOptions, { blockedKind: "permission" }),
          );
          if (disposed) {
            resolve({ ok: false, error: "closed" });
            return;
          }
          const liveCtxAfter = options.getLiveCtx();
          if (!hasInteractiveTui(liveCtxAfter, options.parentEnv)) {
            resolve({ ok: false, error: "no_ui" });
            return;
          }
          const afkAfter = getAfkState(liveCtxAfter);
          if (afkAfter.afkActive) {
            resolve({ ok: false, error: "afk", afkNote: buildAfkDeferredApprovalNote(afkAfter) });
            return;
          }
          resolve({ ok: true, value: outcome ?? null });
        } catch (err) {
          log.warn("ws_confirm_bridge_select_failed", {
            agent: agentName,
            error: err instanceof Error ? err.message : String(err),
          });
          resolve({ ok: false, error: "prompt_failed" });
        }
      };
      selectQueue = selectQueue.then(run, run);
    });
  });

  const detach = () => {
    if (disposed) return;
    disposed = true;
    off();
  };
  pi.on("session_shutdown", detach);
  return detach;
}

/**
 * Forward a single `confirm.request` (`select` or `notify`) over `pi-ws-server`.
 * Always fails closed (`null`) on connection failure, timeout, or invalid response.
 */
export function sendWsHubConfirmRequest(
  wsUrl: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  wsToken?: string,
): Promise<BridgeResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const client = createWsHubClient({
      url: wsUrl,
      token: wsToken,
      reconnect: false,
      defaultRpcTimeoutMs: timeoutMs,
    });
    const finish = (res: BridgeResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.close(); } catch { /* ignore */ }
      resolve(res);
    };
    const timer = setTimeout(() => {
      log.warn("ws_confirm_bridge_client_timeout", { type: payload.type, timeoutMs });
      finish(null);
    }, timeoutMs + 1_000);
    timer.unref?.();

    client.onClose(() => finish(null));
    client.onWelcome(() => {
      void client
        .rpc<BridgeResponse>(
          "confirm",
          "request",
          { ...payload, confirmToken: payload.token, timeoutMs },
          { timeoutMs },
        )
        .then((resp) => {
          if (resp && typeof resp === "object" && typeof resp.ok === "boolean") {
            finish(resp);
          } else {
            finish(null);
          }
        })
        .catch(() => finish(null));
    });
    client.connect();
  });
}

/**
 * Child-side `BashPolicyUi` adapter that forwards security confirmation prompts
 * to the interactive parent over `pi-ws-server` (`ws://`/`wss://`) or the local Unix socket bridge.
 *
 * Returns `null` unless running inside a subagent child (`PI_SUBAGENT_CHILD === "1"`)
 * with both `__PI_CONFIRM_BRIDGE_SOCK` and `__PI_CONFIRM_BRIDGE_TOKEN` populated.
 */
export function createParentConfirmBridgeUi(
  options?: ParentConfirmBridgeUiOptions,
): ParentConfirmBridgeUi | null {
  const env = options?.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD !== "1") return null;

  const sockPath = (env[CONFIRM_BRIDGE_SOCK_ENV] ?? "").trim();
  const token = (env[CONFIRM_BRIDGE_TOKEN_ENV] ?? "").trim();
  const wsHubToken = (options?.wsHubToken ?? env.PI_WS_TOKEN ?? "").trim() || undefined;
  const shouldConsume = options?.consumeEnv ?? (options?.env === undefined || env === process.env);
  if (shouldConsume) {
    delete env[CONFIRM_BRIDGE_SOCK_ENV];
    delete env[CONFIRM_BRIDGE_TOKEN_ENV];
  }
  if (!sockPath || !token) return null;

  const selectTimeoutMs =
    typeof options?.selectTimeoutMs === "number" && options.selectTimeoutMs > 0
      ? options.selectTimeoutMs
      : DEFAULT_SELECT_TIMEOUT_MS;
  const notifyTimeoutMs =
    typeof options?.notifyTimeoutMs === "number" && options.notifyTimeoutMs > 0
      ? options.notifyTimeoutMs
      : DEFAULT_NOTIFY_TIMEOUT_MS;
  const useWsHub = isWsHubConfirmUrl(sockPath);

  const sendReq = (payload: Record<string, unknown>, timeoutMs: number): Promise<BridgeResponse | null> =>
    useWsHub
      ? sendWsHubConfirmRequest(sockPath, payload, timeoutMs, wsHubToken)
      : sendBridgeRequest(sockPath, payload, timeoutMs);

  return {
    async select(
      title: string,
      selectOptions: string[],
      callOpts?: { onAfkNote?: (note: string) => void },
    ): Promise<string | undefined> {
      const resp = await sendReq(
        { token, type: "select", title, options: selectOptions },
        selectTimeoutMs,
      );
      if (!resp) return undefined;
      if (!resp.ok) {
        if (resp.error === "afk" && typeof resp.afkNote === "string" && resp.afkNote.trim()) {
          try {
            (callOpts?.onAfkNote ?? options?.onAfkNote)?.(resp.afkNote);
          } catch {
            /* best-effort */
          }
        }
        return undefined;
      }
      if (typeof resp.value !== "string" || !selectOptions.includes(resp.value)) {
        return undefined;
      }
      return resp.value;
    },

    async notify(message: string, level: "info" | "warning" | "error"): Promise<void> {
      await sendReq(
        { token, type: "notify", message, level },
        notifyTimeoutMs,
      );
    },
  };
}
