/**
 * Pidash extension — connects to the pidash daemon to expose this session.
 *
 * On session_start:
 * 1. Check if pidash daemon is running (HTTP health check)
 * 2. If not, spawn it as a detached process
 * 3. Connect via WebSocket, register this session
 * 4. Forward all pi events to the daemon
 * 5. Receive prompts from the daemon (browser → daemon → here → pi)
 */

import { execFile, type ExecFileOptions } from "node:child_process";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import {
  checkHealth,
  createDaemonClient,
  ensureUiBuilt,
  getGitBranch,
  killDaemon,
  parseHealth,
  spawnDaemon as spawnDaemonGeneric,
  stoppedMarkerFile,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
} from "../shared/daemon-manager.js";
import {
  clearSettingsCache,
  getRemoteHubConfig,
  getSetting,
  isRemoteHubMode,
  resolveSetting,
  resolveSettingForScope,
  tryResolveMainCheckoutRoot,
} from "../orchestrator/project-settings.js";
import { buildDaemonQrTooltip, clearSlotTooltip, setSlotTooltip } from "../orchestrator/status-bar.js";
import { extractQaFromSession, jumpToQaPair } from "../orchestrator/qa-overlay.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import {
  firstLiveExtensionCtx,
  hasInteractiveTui,
  isHeadlessChildSession,
  isLiveExtensionCtx,
  resolveSessionStartCtx,
} from "../shared/live-ctx.js";
import { markBrowserDispatch } from "../shared/ui-bridge.js";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  parseBindAddress,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { knownHubAddress, resolveHubAddress, resolveRemoteHubHttpTarget } from "../shared/hub-http.js";
import { createLogger } from "../shared/logger.js";
import {
  resetDecisionModelStats,
  sanitizeDecisionModelStats,
  type DecisionModelRuntimeStats,
} from "../shared/decision-model.js";
import { extractToolContentText } from "../shared/pidash-transcript-reducer.js";
import {
  hasAnySessionUsage,
  scanSessionUsage,
  sessionUsageTotalsEqual,
  tokenUsageEqual,
  type SessionUsageTotals,
  type TokenUsage,
} from "../shared/session-usage.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  hasPublishedWsHubClientProvider,
  markHumanRelayedImagePrompt,
  markHumanRelayedPrompt,
  publishedWsHubClient,
  resolveBridgeSessionKey,
  waitForPublishedWsHubClient,
} from "../shared/session-bridge.js";
import type { WsHubClient } from "../shared/ws-hub-client.js";
import { projectTurnEndEvent } from "./event-projection.js";
import { pidashModelInfo } from "./model-info.js";
import {
  authorizePidashBrowserSettingsMutation,
  buildSettingsRpcTargetBinding,
} from "../orchestrator/settings-authority.js";
import {
  WORKTREE_DIRTY_POLL_INTERVAL_MS,
  applySetting,
  buildSettingsPayload,
  extractAvailableDecisionModelsForSettings,
  extractAvailableModelsForSettings,
  getWorktreeSummary,
  loadWorktreeDetailPayload,
  loadWorktreesPayload,
  mcpList,
  pruneWorktreesOp,
  removeWorktreesOp,
  runMcp,
  worktreeSummaryEqual,
  type WorktreeSummary,
} from "./browser-ops.js";
import {
  clearPendingUiRequests,
  dismissPendingUiRequest,
  modelInfoPayload,
  recordPendingUiRequest,
  snapshotPendingUiRequests,
  supportsImagesFor,
} from "../../scripts/pidash-session-state.ts";
import {
  DEFAULT_PI_WS_PORT,
  WS_HUB_PROTOCOL_VERSION,
  isValidSessionId,
  parseWsHubMessage,
} from "../shared/ws-hub-protocol.js";

const log = createLogger("pidash");
const debugLog = (msg: string) => log.debug(msg);

/**
 * Last pushed async/cron snapshots.
 *
 * The orchestrator emits these as events (browser gets them live); Discord asks
 * on demand with `async-list` / `cron-list`, so the newest snapshot is kept here
 * instead of forcing a round trip into the orchestrator.
 */
let lastAsyncStatus: Record<string, unknown> | null = null;
let lastCronStatus: Record<string, unknown> | null = null;

// Module-level ref — survives closure replacement on /reload.
// raceWithBrowser captures `pi` from the closure, but after reload
// the old `pi` is stale (assertActive throws). This ref is updated
// on each extension factory call so event listeners always use the
// current runtime.

function createSharedWsHubSocketAdapter(
  sharedClient: WsHubClient,
  onRuntimeMessage: (inner: unknown) => Promise<void>,
): any {
  const emitter = new EventEmitter();
  let closed = false;
  let readyState = sharedClient.isConnected() ? 1 : 0;

  const offRpc = sharedClient.handleRpc("runtime", "peer.message", async (params) => {
    const inner = params?.message;
    if (inner && typeof inner === "object") {
      await onRuntimeMessage(inner);
    }
    return { ok: true };
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    readyState = 3;
    offRpc();
    offWelcome();
    offDisconnect();
  };

  const offWelcome = sharedClient.onWelcome(() => {
    if (closed) return;
    readyState = 1;
    // Always re-emit "open" on every welcome so PiDash re-sends runtime registration
    // after hub-host sleep/suspend/reboot even if the socket opened before welcome arrived.
    emitter.emit("open");
  });

  const offDisconnect = sharedClient.onDisconnect(() => {
    if (closed) return;
    cleanup();
    emitter.emit("close", 1006, Buffer.from("shared ws-hub disconnected"));
  });

  if (readyState === 1) {
    queueMicrotask(() => {
      if (!closed) emitter.emit("open");
    });
  }

  const adapter: any = {
    get readyState() {
      return readyState;
    },
    on: (ev: string, fn: (...args: any[]) => void) => {
      emitter.on(ev, fn);
      return adapter;
    },
    once: (ev: string, fn: (...args: any[]) => void) => {
      emitter.once(ev, fn);
      return adapter;
    },
    off: (ev: string, fn: (...args: any[]) => void) => {
      emitter.off(ev, fn);
      return adapter;
    },
    removeListener: (ev: string, fn: (...args: any[]) => void) => {
      emitter.removeListener(ev, fn);
      return adapter;
    },
    send(raw: string) {
      if (closed) return;
      const msg = parseWsHubMessage(raw);
      if (!msg) return;
      if (msg.type === "hello") {
        sharedClient.addCapabilities(["runtime"]);
        const patch: Record<string, unknown> = {};
        if (msg.cname) patch.cname = msg.cname;
        if (msg.purpose) patch.purpose = msg.purpose;
        if (msg.branch) patch.branch = msg.branch;
        if (msg.model) patch.model = msg.model;
        if (Object.keys(patch).length > 0) {
          sharedClient.updateSession(patch);
        }
        return;
      }
      if (msg.type === "event") {
        const sid = sharedClient.getSessionId() ?? msg.sessionId;
        sharedClient.send({ ...msg, ...(sid ? { sessionId: sid } : {}) });
        return;
      }
      sharedClient.send(msg);
    },
    ping() {
      if (!closed && sharedClient.isConnected()) {
        queueMicrotask(() => {
          if (!closed) emitter.emit("pong");
        });
      }
    },
    close() {
      if (closed) return;
      cleanup();
      emitter.emit("close", 1000, Buffer.from("closed"));
    },
    terminate() {
      adapter.close();
    },
  };
  return adapter;
}

/**
 * Deferred socket adapter used when `ws-hub` is registered in this process but its
 * shared `WsHubClient` is still connecting. Awaits the published shared client and
 * delegates to it instead of ever opening a second standalone `/ws/peer` socket.
 */
function createDeferredSharedWsHubSocketAdapter(
  awaitSharedClient: () => Promise<WsHubClient | null>,
  onAttached: (client: WsHubClient) => void,
  onRuntimeMessage: (inner: unknown) => Promise<void>,
): any {
  const emitter = new EventEmitter();
  let closed = false;
  let innerAdapter: any = null;
  const queuedSends: string[] = [];

  const adapter: any = {
    get readyState() {
      if (closed) return 3;
      return innerAdapter ? innerAdapter.readyState : 0;
    },
    on: (ev: string, fn: (...args: any[]) => void) => {
      emitter.on(ev, fn);
      return adapter;
    },
    once: (ev: string, fn: (...args: any[]) => void) => {
      emitter.once(ev, fn);
      return adapter;
    },
    off: (ev: string, fn: (...args: any[]) => void) => {
      emitter.off(ev, fn);
      return adapter;
    },
    removeListener: (ev: string, fn: (...args: any[]) => void) => {
      emitter.removeListener(ev, fn);
      return adapter;
    },
    send(raw: string) {
      if (closed) return;
      if (innerAdapter) {
        innerAdapter.send(raw);
      } else {
        queuedSends.push(raw);
      }
    },
    ping() {
      if (!closed && innerAdapter) innerAdapter.ping();
    },
    close() {
      if (closed) return;
      closed = true;
      queuedSends.length = 0;
      if (innerAdapter) {
        innerAdapter.close();
      } else {
        emitter.emit("close", 1000, Buffer.from("closed"));
      }
    },
    terminate() {
      adapter.close();
    },
  };

  void awaitSharedClient()
    .then((resolved) => {
      if (closed) return;
      if (!resolved) {
        closed = true;
        queuedSends.length = 0;
        emitter.emit("close", 1006, Buffer.from("shared ws-hub unavailable"));
        return;
      }
      onAttached(resolved);
      const bound = createSharedWsHubSocketAdapter(resolved, onRuntimeMessage);
      innerAdapter = bound;
      bound.on("open", () => {
        if (closed) return;
        for (const msg of queuedSends.splice(0)) {
          bound.send(msg);
        }
        emitter.emit("open");
      });
      bound.on("pong", () => {
        if (!closed) emitter.emit("pong");
      });
      bound.on("close", (code: number, reason: Buffer) => {
        if (closed) return;
        closed = true;
        emitter.emit("close", code, reason);
      });
    })
    .catch(() => {
      if (closed) return;
      closed = true;
      queuedSends.length = 0;
      emitter.emit("close", 1006, Buffer.from("shared ws-hub wait failed"));
    });

  return adapter;
}

const _pidashRequire = createRequire(import.meta.url);

// ── Helpers ──────────────────────────────────────────────────────────

function resolvePidashConnectHost(bind: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_PIDASH_HOST?.trim();
  if (override) return override;
  return resolveLocalProbeHost(bind);
}

/**
 * Build the browser-facing PiDash URL for a remote hub from `pi_ws_remote_url`.
 *
 * In `remote_hub_mode` the PiDash UI is served by the hub, not by a local
 * daemon, so the link must use the remote hub host (never a local bind/LAN IP)
 * and the PiDash HTTP port (never the hub's `/ws/peer` port).
 */
export function buildPidashRemoteHubDisplayUrl(
  remoteHubUrl: string | null | undefined,
  displayPort?: number | null,
): string | null {
  const raw = String(remoteHubUrl || "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!host) return null;
    const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const defaultPort = secure ? 443 : 80;
    const explicitDisplayPort =
      typeof displayPort === "number" && Number.isInteger(displayPort) && displayPort > 0 && displayPort <= 65535
        ? displayPort
        : null;
    const port = explicitDisplayPort ?? (parsed.port ? Number(parsed.port) : defaultPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const protocol = secure ? "https:" : "http:";
    const portSuffix = port === defaultPort ? "" : `:${port}`;
    return `${protocol}//${formatHostForUrl(host)}${portSuffix}`;
  } catch {
    return null;
  }
}

function spawnDaemon(
  port: number,
  bind = DEFAULT_BIND_ADDRESS,
  extraEnv: Record<string, string> = {},
): void {
  if (isRemoteHubMode()) {
    log.info("pidash_spawn_skipped_remote_hub_mode", { port, bind });
    return;
  }
  ensureUiBuilt(import.meta.url, "pidash-ui", debugLog);
  spawnDaemonGeneric({
    serverScript: "pidash-server.ts",
    logFile: path.join(process.env.HOME || "/tmp", ".pi", "pidash-server.log"),
    env: { PI_PIDASH_PORT: String(port), PI_PIDASH_BIND: bind, ...extraEnv },
    log: debugLog,
  });
}

function readPiWsLockfile(lockfilePath?: string): { port: number; bind: string } | null {
  const target = lockfilePath?.trim() || process.env.PI_WS_LOCKFILE?.trim() || path.join(os.homedir(), ".pi", "pi-ws-server.lock");
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    const port = Number(raw?.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const bind = parseBindAddress(raw?.bind) ?? DEFAULT_BIND_ADDRESS;
    return { port, bind };
  } catch {
    return null;
  }
}

function isPiWsStopMarkerPresent(): boolean {
  try {
    return fs.existsSync(
      `${(process.env.PI_WS_LOCKFILE || "").trim() || path.join(os.homedir(), ".pi", "pi-ws-server.lock")}.stopped`,
    );
  } catch {
    return false;
  }
}

function toValidWsHubSessionId(rawSessionId: string): string {
  if (isValidSessionId(rawSessionId)) return rawSessionId;
  const digest = crypto.createHash("sha256").update(rawSessionId, "utf8").digest("hex").slice(0, 24);
  return `pidash-${process.pid}-${digest}`;
}

const execFileAsync = promisify(execFile);

export interface GitStatus {
  branch: string;
  dirty: boolean;
  changes: number;
}

export function parseGitStatusPorcelainB(output: string): GitStatus {
  if (!output) return { branch: "", dirty: false, changes: 0 };
  const lines = output.split(/\r?\n/);
  let branch = "";
  const headerLine = lines[0] ?? "";
  if (headerLine.startsWith("## ")) {
    const header = headerLine.slice(3).trim();
    if (header === "HEAD (no branch)") {
      branch = "";
    } else if (header.startsWith("No commits yet on ")) {
      branch = header.slice("No commits yet on ".length);
    } else if (header.startsWith("Initial commit on ")) {
      branch = header.slice("Initial commit on ".length);
    } else {
      branch = header.split("...")[0].replace(/ \[.*\]$/, "");
    }
  }
  let changes = 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].length > 0) changes++;
  }
  return { branch, dirty: changes > 0, changes };
}

export function gitStatusEqual(a: GitStatus | null, b: GitStatus): boolean {
  return a !== null && a.branch === b.branch && a.dirty === b.dirty && a.changes === b.changes;
}

/** True only when an async git status check still belongs to the active connection, session epoch, and latest scan generation. */
export function shouldPublishPeriodicGitStatus(opts: {
  shuttingDown: boolean;
  connected: boolean;
  sameSocket: boolean;
  startEpoch: number;
  currentEpoch: number;
  scanSeq?: number;
  currentScanSeq?: number;
  lastGitStatus: GitStatus | null;
  nextGitStatus: GitStatus | null;
}): boolean {
  if (opts.nextGitStatus === null) return false;
  if (opts.shuttingDown || !opts.connected || !opts.sameSocket) return false;
  if (opts.startEpoch !== opts.currentEpoch) return false;
  if (opts.scanSeq !== undefined && opts.currentScanSeq !== undefined && opts.scanSeq !== opts.currentScanSeq) {
    return false;
  }
  return !gitStatusEqual(opts.lastGitStatus, opts.nextGitStatus);
}

const slowGitStatusDirs = new Set<string>();

/** `null` when git took too long: that says nothing about the checkout, so callers keep what they have. */
export async function getGitStatus(
  cwd: string,
  exec: (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string | Buffer }> = execFileAsync,
): Promise<GitStatus | null> {
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "-b"], {
      cwd, encoding: "utf-8", timeout: 3000,
    });
    return parseGitStatusPorcelainB(String(stdout));
  } catch (error) {
    if ((error as { killed?: unknown }).killed === true) {
      if (!slowGitStatusDirs.has(cwd)) log.warn("git_status_timeout", { cwd }); // Once: this runs every few seconds.
      slowGitStatusDirs.add(cwd);
      return null;
    }
    return { branch: "", dirty: false, changes: 0 };
  }
}

function isContainer(): boolean {
  try {
    return fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
  } catch { return false; }
}

/** Resolve host for PiDash daemon HTTP health checks and WebSocket connections (#1512). */
export function resolvePidashHost(env: Record<string, string | undefined> = process.env): string {
  const configured = (env.PI_PIDASH_HOST || "").trim();
  return configured || "127.0.0.1";
}

/** True when `host` refers to a valid local loopback address (`127.0.0.0/8`, `localhost`, `::1`). */
export function isLocalDaemonHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
  const parts = normalized.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((octet) => /^(?:0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255);
}

function parseReplayTimestamp(timestamp: unknown): number {
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
  if (typeof timestamp === "string" && timestamp) {
    const parsed = new Date(timestamp).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function normalizeCustomReplayContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw == null) return "";
  if (Array.isArray(raw)) {
    return extractToolContentText(raw) || JSON.stringify(raw);
  }
  return JSON.stringify(raw);
}

function buildCustomMessageReplayEvent(
  source: { display?: unknown; content?: unknown; customType?: unknown; details?: unknown },
  timestamp: number,
): string | null {
  if (!source.display) return null;
  const content = normalizeCustomReplayContent(source.content);
  return JSON.stringify({
    type: "message_start",
    message: {
      role: "custom",
      display: true,
      content,
      customType: source.customType,
      ...(source.details !== undefined ? { details: source.details } : {}),
    },
    timestamp,
  });
}

/** Replay session history to the WebSocket client for browser display. */
export function replaySessionHistory(wsClient: any, ctx: any, pushBuffered: (ev: string) => void): void {
  // Wrap the whole history in the replay markers the browser already
  // understands. Without them every entry arrived as its own frame, so a
  // large transcript cost one React render per event and the browser visibly
  // crawled through the history before reaching the bottom.
  const send = (ev: object) => { try { pushBuffered(JSON.stringify(ev)); } catch {} };
  send({ type: "replay_start" });
  try {
    const entries = ctx.sessionManager?.getEntries?.() || [];
    let historyCount = 0;
    for (const entry of entries) {
      const e = entry as any;
      // Pi SessionManager persists `pi.sendMessage(...)` as top-level `custom_message` entries.
      if (e && e.type === "custom_message") {
        const customMsgEv = buildCustomMessageReplayEvent(e, parseReplayTimestamp(e.timestamp));
        if (customMsgEv) {
          pushBuffered(customMsgEv);
          historyCount++;
        }
        continue;
      }
      if (!e || e.type !== "message" || !e.message) continue;
      const msg = e.message;
      const ts = parseReplayTimestamp(e.timestamp);

      if (msg.role === "user") {
        pushBuffered(JSON.stringify({ type: "message_start", message: msg, timestamp: ts }));
      }

      if (msg.role === "assistant" && msg.content) {
        // Send thinking blocks (omit historical usage so replay never backfills bottom-bar metrics)
        for (const part of msg.content) {
          if (part.type === "thinking" && part.thinking) {
            const thinkEv = JSON.stringify({
              type: "message_update",
              assistantMessageEvent: { type: "thinking_delta", delta: part.thinking, partial: { model: msg.model } },
              timestamp: ts,
            });
            pushBuffered(thinkEv);
          }
        }

        // Send text blocks
        for (const part of msg.content) {
          if (part.type === "text" && part.text) {
            const textEv = JSON.stringify({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: part.text, partial: { model: msg.model } },
              timestamp: ts,
            });
            pushBuffered(textEv);
          }
        }

        // Send tool calls with full arguments and correlation ID
        for (const part of msg.content) {
          if (part.type === "toolCall") {
            const toolEv = JSON.stringify({
              type: "tool_execution_start",
              ...(part.id !== undefined ? { toolCallId: part.id } : {}),
              toolName: part.name,
              args: part.arguments,
              timestamp: ts,
            });
            pushBuffered(toolEv);
          }
        }

        // Send message_end without historical usage so replay never overwrites latest bottom-bar tokens (#1981)
        const { usage: _replayUsage, ...replayMsg } = msg;
        pushBuffered(JSON.stringify({ type: "message_end", message: replayMsg, timestamp: ts }));
      }

      // Tool results — preserve full content[0..N], toolCallId, and details
      if (msg.role === "toolResult") {
        const resultEv = JSON.stringify({
          type: "tool_execution_end",
          ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
          toolName: msg.toolName,
          result: {
            content: msg.content,
            ...(msg.details !== undefined ? { details: msg.details } : {}),
          },
          isError: msg.isError || false,
          timestamp: ts,
        });
        pushBuffered(resultEv);
      }

      // Custom messages fallback shape (`e.type === "message"` with `msg.role === "custom"`)
      if (msg.role === "custom" && msg.display) {
        const customMsgEv = buildCustomMessageReplayEvent(msg, ts);
        if (customMsgEv) pushBuffered(customMsgEv);
      }

      // Catch-all: any other message role — forward as-is
      if (!["user", "assistant", "toolResult", "custom"].includes(msg.role)) {
        pushBuffered(JSON.stringify({ type: "message_start", message: msg, timestamp: ts }));
      }

      historyCount++;
    }
    if (historyCount > 0) log.debug(`loaded ${historyCount} entries from session history`);
    const { usageTotals, latestTokens } = scanSessionUsage(entries);
    if (hasAnySessionUsage(usageTotals) || latestTokens) {
      try {
        wsClient.send(JSON.stringify({
          type: "update_info",
          ...(hasAnySessionUsage(usageTotals)
            ? { sessionCostUsd: usageTotals.cost, sessionUsageTotals: usageTotals }
            : {}),
          ...(latestTokens ? { tokens: latestTokens } : {}),
        }));
      } catch {}
    }
  } catch (e: any) {
    log.debug(`session history load error: ${e.message}`);
  }

  // Close the batch: the browser applies the buffered history in ONE pass.
  send({ type: "replay_end" });
  // Signal replay is complete so the server can stop suppressing notifications
  try { wsClient.send(JSON.stringify({ type: "replay_complete" })); } catch {}
}

let statuspagePort: number | null = null;
let statuspageSlug: string | null = null;
let isStreaming = false;

export const TUI_PERIODIC_STATUS_INTERVAL_MS = 10_000;
export const RPC_PERIODIC_STATUS_INTERVAL_MS = 60_000;

interface SharedGitStatusEntry {
  value?: GitStatus | null;
  expiresAt: number;
  inFlight?: Promise<GitStatus | null>;
}

const SHARED_GIT_STATUS_CACHE_MAX = 64;
const sharedGitStatusCaches = new WeakMap<
  (cwd: string) => Promise<GitStatus | null>,
  Map<string, SharedGitStatusEntry>
>();

/**
 * Invalidate any cached git status entry for `cwd` (e.g. on session switch)
 * so subsequent reads fetch fresh repository state rather than reusing a prior
 * visit's cached snapshot.
 */
export function invalidateSharedPeerGitStatus(
  cwd: string,
  fetcher: (dir: string) => Promise<GitStatus | null> = getGitStatus,
): void {
  const cache = sharedGitStatusCaches.get(fetcher);
  if (cache) cache.delete(path.resolve(cwd));
}

/**
 * Coalesce and cache git status scans by resolved checkout directory so multiple
 * supervised RPC peers sharing a repository checkout do not multiply scans.
 * Expiry is measured from fetch start so periodic polls at a larger cadence
 * always observe fresh data rather than stalling on a prior fetch's completion time.
 */
export async function getSharedPeerGitStatus(
  cwd: string,
  ttlMs: number,
  fetcher: (dir: string) => Promise<GitStatus | null> = getGitStatus,
): Promise<GitStatus | null> {
  const key = path.resolve(cwd);
  let cache = sharedGitStatusCaches.get(fetcher);
  if (!cache) {
    cache = new Map();
    sharedGitStatusCaches.set(fetcher, cache);
  }
  const startedAt = Date.now();
  const existing = cache.get(key);
  if (existing) {
    if (existing.value !== undefined && startedAt < existing.expiresAt) {
      return existing.value;
    }
    if (existing.inFlight) {
      return existing.inFlight;
    }
  }
  const entry: SharedGitStatusEntry = {
    value: existing?.value,
    expiresAt: existing?.expiresAt ?? 0,
  };
  const inFlight = fetcher(cwd).then((value) => {
    if (cache!.get(key) === entry) {
      cache!.set(key, { value, expiresAt: startedAt + Math.max(0, ttlMs) });
    }
    return value;
  }, (err) => {
    if (cache!.get(key) === entry) cache!.delete(key);
    throw err;
  });
  entry.inFlight = inFlight;
  if (cache.size >= SHARED_GIT_STATUS_CACHE_MAX && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, entry);
  return inFlight;
}

export interface PeriodicStatusPolicy {
  intervalMs: number;
  pollWorktrees: boolean;
  includeInitialWorktreeDirty: boolean;
}

export function isSupervisedRpcPeerCtx(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.PI_SUBAGENT_CHILD === "1") return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  return (ctx as { mode?: unknown }).mode === "rpc" && env.PI_COMS_SUPERVISED_PEER === "1";
}

/**
 * True when a subagent child (`PI_SUBAGENT_CHILD === "1"`) is permitted to attach
 * read-only to an already-running PiDash daemon (`PI_PIDASH_DISABLE !== "1"`) (#1610).
 */
export function isSubagentChildPidashEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PI_SUBAGENT_CHILD === "1" && env.PI_PIDASH_DISABLE !== "1";
}

/**
 * True when `ctx` belongs to a live subagent child running in `json` or `print` mode
 * that should attach read-only to PiDash (never `tui` or `rpc`, never when `PI_PIDASH_DISABLE=1`).
 */
export function isSubagentChildCtx(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isSubagentChildPidashEnabled(env)) return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  const mode = (ctx as { mode?: unknown }).mode;
  return mode === "json" || mode === "print";
}

/**
 * Status-polling policy per session mode:
 * - Interactive TUI sessions poll git status every 10s and keep periodic worktree badge updates.
 * - Supervised headless COMS RPC peers and live subagent children poll git status every 60s and
 *   skip periodic/initial repository-wide worktree scans so parallel workers do not multiply git work.
 */
export function getPeriodicStatusPolicy(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { tuiIntervalMs?: number; rpcIntervalMs?: number },
): PeriodicStatusPolicy {
  if (isSupervisedRpcPeerCtx(ctx, env) || isSubagentChildCtx(ctx, env)) {
    return {
      intervalMs: overrides?.rpcIntervalMs ?? RPC_PERIODIC_STATUS_INTERVAL_MS,
      pollWorktrees: false,
      includeInitialWorktreeDirty: false,
    };
  }
  return {
    intervalMs: overrides?.tuiIntervalMs ?? TUI_PERIODIC_STATUS_INTERVAL_MS,
    pollWorktrees: true,
    includeInitialWorktreeDirty: true,
  };
}

export interface ComsRegistrationIdentity {
  comsName?: string | null;
  comsPurpose?: string | null;
  comsProject?: string | null;
}

/**
 * Resolve COMS identity fields for a PiDash `register` frame:
 * - Once `pidash:coms-identity` has fired, use only that authoritative state (including
 *   explicit `null` after COMS stops so reconnects never restore CLI flag metadata).
 * - Before `pidash:coms-identity` fires, fall back to `--cname`/`--purpose`/`--project`
 *   only when COMS autostart (`--coms`) or supervised-peer mode is active.
 */
export function resolveComsRegistrationIdentity(opts: {
  comsIdentityKnown: boolean;
  comsIdentityName: string | undefined;
  comsIdentityPurpose: string | undefined;
  comsIdentityProject: string | undefined;
  comsFlag: unknown;
  cnameFlag: string | undefined;
  purposeFlag: string | undefined;
  projectFlag: string | undefined;
  env: NodeJS.ProcessEnv;
}): ComsRegistrationIdentity {
  if (opts.comsIdentityKnown) {
    return {
      comsName: opts.comsIdentityName ?? null,
      comsPurpose: opts.comsIdentityPurpose ?? null,
      comsProject: opts.comsIdentityProject ?? null,
    };
  }
  const comsStartupActive = opts.comsFlag === true || opts.env.PI_COMS_SUPERVISED_PEER === "1";
  if (!comsStartupActive) {
    return { comsName: undefined, comsPurpose: undefined, comsProject: undefined };
  }
  const envPurpose =
    opts.env.PI_COMS_SUPERVISED_PEER === "1"
    && typeof opts.env.PI_PEER_PURPOSE === "string"
    && opts.env.PI_PEER_PURPOSE
    && opts.env.PI_PEER_CNAME === opts.cnameFlag
    && opts.env.PI_PEER_PROJECT === opts.projectFlag
      ? opts.env.PI_PEER_PURPOSE
      : undefined;
  return {
    comsName: opts.cnameFlag,
    comsPurpose: opts.purposeFlag || envPurpose,
    comsProject: opts.projectFlag,
  };
}

/**
 * Defense-in-depth gate for forwarding `pidash:ui-request` prompts to the
 * pidash daemon (and onward to browser/Discord). Only real interactive TUI
 * sessions may emit blocking UI prompts; supervised COMS RPC peers, generic
 * headless RPC/print/json/sdk sessions, subagent children, and `hasUI: false`
 * contexts never forward UI requests.
 */
export function shouldForwardPidashUiRequest(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isHeadlessChildSession(env)) return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  const { mode, hasUI } = ctx as { mode?: unknown; hasUI?: unknown };
  if (hasUI === false) return false;
  return mode === "tui";
}

const PODMAN_SANDBOX_WORKSPACE_RE = /(?:^|[\\/])sandboxes[\\/]pi-peer-[^\\/]+[\\/]workspace(?:[\\/]|$)/i;

function extractCwdFromPidashSessionId(sessionId: string | undefined): string | undefined {
  const trimmed = (sessionId ?? "").trim();
  if (!trimmed) return undefined;
  const match = /^\d+:(.+)$/.exec(trimmed);
  return match ? match[1].trim() || undefined : undefined;
}

function stripWorktreeSuffix(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const idx = trimmed.search(/[\\/]\.worktrees(?:[\\/]|$)/);
  return idx > 0 ? trimmed.slice(0, idx) : trimmed;
}

function deriveSlugFromPath(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
}

function basenameFromPath(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.split(/[\\/]/).pop() || cleaned;
}

function pathMatchesSlug(dir: string, projectSlug: string | undefined): boolean {
  const slug = (projectSlug ?? "").trim();
  if (!slug) return true;
  return slug === deriveSlugFromPath(dir) || slug === basenameFromPath(dir);
}

/**
 * Resolve the normalized main repository root for PiDash project-group attachment (#1618).
 * Prefers the session's own resolvable non-sandbox git checkout root, falling back to propagated
 * `PI_PIDASH_PROJECT_ROOT` (for subagents in sandboxes/non-git dirs) or `PI_COMS_PARENT_SESSION_ID`'s
 * `:cwd` suffix (for same-project Podman peers) only when consistent with any explicit project slug.
 */
export function resolvePidashProjectRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  subagentChild = false,
): string | undefined {
  const cwdIsSandbox = PODMAN_SANDBOX_WORKSPACE_RE.test(cwd);
  if (!cwdIsSandbox && cwd) {
    const mainRoot = tryResolveMainCheckoutRoot(cwd);
    if (mainRoot && !PODMAN_SANDBOX_WORKSPACE_RE.test(mainRoot)) return mainRoot;
  }
  const projectSlug = subagentChild
    ? (env.PI_PIDASH_PROJECT || env.PI_PEER_PROJECT || "").trim()
    : (env.PI_PEER_PROJECT || "").trim();
  if (subagentChild) {
    const propagated = (env.PI_PIDASH_PROJECT_ROOT || "").trim();
    if (propagated && !PODMAN_SANDBOX_WORKSPACE_RE.test(propagated) && pathMatchesSlug(propagated, projectSlug)) {
      return propagated;
    }
  }
  if (!subagentChild && env.PI_COMS_SUPERVISED_PEER === "1") {
    const parentCwd = extractCwdFromPidashSessionId(env.PI_COMS_PARENT_SESSION_ID);
    if (parentCwd && !PODMAN_SANDBOX_WORKSPACE_RE.test(parentCwd)) {
      const candidate = tryResolveMainCheckoutRoot(parentCwd) || stripWorktreeSuffix(parentCwd) || undefined;
      if (candidate && pathMatchesSlug(candidate, projectSlug)) return candidate;
    }
  }
  return undefined;
}

/**
 * True when a session context should connect to the pidash daemon:
 * - Interactive TUI sessions (`ctx.mode === "tui"`)
 * - Supervised headless COMS peers (`ctx.mode === "rpc"` with `PI_COMS_SUPERVISED_PEER === "1"`)
 * - Live subagent children (`ctx.mode === "json" | "print"` with `PI_SUBAGENT_CHILD === "1"` and
 *   `PI_PIDASH_DISABLE !== "1"`), attached strictly read-only without spawning PiDash (#1610)
 *
 * Excludes `PI_PIDASH_DISABLE=1`, unsupervised RPC sessions (e.g. `pi-sidecar`),
 * non-subagent `print`/`json` invocations, subagent children claiming `tui`/`rpc`,
 * and missing/stale contexts.
 */
export function isPidashConnectableCtx(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.PI_PIDASH_DISABLE === "1") return false;
  if (!isLiveExtensionCtx(ctx)) return false;
  const mode = (ctx as { mode?: unknown }).mode;
  if (env.PI_SUBAGENT_CHILD === "1") {
    return mode === "json" || mode === "print";
  }
  if (mode === "tui") return true;
  return mode === "rpc" && env.PI_COMS_SUPERVISED_PEER === "1";
}

const DEFAULT_PIDASH_PORT = 19190;
const INITIAL_TMPDIR = nearestRealPath(os.tmpdir());
const INITIAL_PIDASH_PORT = (process.env.PI_PIDASH_PORT || "").trim();

function nearestRealPath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideTempTree(targetPath: string): boolean {
  const target = nearestRealPath(targetPath);
  if (target === INITIAL_TMPDIR || target.startsWith(INITIAL_TMPDIR + path.sep)) return true;
  const current = nearestRealPath(os.tmpdir());
  return target === current || target.startsWith(current + path.sep);
}

function parseValidPidashPort(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/**
 * Under `node:test` (`NODE_TEST_CONTEXT !== undefined`), resolve an explicitly isolated
 * test PiDash port — or return `null` to refuse auto-connecting to the live host PiDash
 * server or Podman bridge (#1653).
 */
export function resolveIsolatedNodeTestPidashPort(opts: {
  cwd: string;
  explicitPort?: number;
  env?: NodeJS.ProcessEnv;
  initialPidashPort?: string;
}): number | null {
  const env = opts.env ?? process.env;
  if (env.NODE_TEST_CONTEXT === undefined) return null;

  const explicit = parseValidPidashPort(opts.explicitPort);
  if (explicit !== null) return explicit;

  const initPort = (opts.initialPidashPort ?? INITIAL_PIDASH_PORT).trim();
  const rawEnvPort = (env.PI_PIDASH_PORT || "").trim();
  const parsedEnvPort = parseValidPidashPort(rawEnvPort);

  // 1. Explicit isolated project or global settings file inside os.tmpdir().
  for (const scope of ["project", "global"] as const) {
    for (const key of ["pi_ws_port", "pidash_port"] as const) {
      const resolved = resolveSettingForScope(opts.cwd, key, scope);
      if (
        resolved &&
        (resolved.source === "P" || resolved.source === "G") &&
        resolved.path &&
        isInsideTempTree(resolved.path)
      ) {
        const configured = parseValidPidashPort(resolved.value);
        const defaultForKey = key === "pi_ws_port" ? DEFAULT_PI_WS_PORT : DEFAULT_PIDASH_PORT;
        if (configured !== null && configured !== defaultForKey) {
          return configured;
        }
      }
    }
  }

  // 2. Explicit non-default PI_PIDASH_PORT set by the test (never inherited port).
  if (parsedEnvPort === null || parsedEnvPort === DEFAULT_PIDASH_PORT) return null;
  if (initPort && rawEnvPort === initPort) return null;
  return parsedEnvPort;
}

export interface LiveMcpReconnectResult {
  ok: boolean;
  server: string;
  output: string;
}

const MCP_SERVER_NAME_INVALID_RE = /[\s\r\n\0]/;
const DEFAULT_MCP_RECONNECT_TIMEOUT_MS = 25_000;
const DEFAULT_MCP_RECONNECT_ALL_TIMEOUT_MS = 85_000;
const COMMAND_CTX_TIMEOUT_MS = 2_000;
/** Argument of the `/pidash` command that PiDash runs itself, so that no other `/pidash` action is taken for it. */
const COMMAND_CTX_ARG = "__command-context";
/** Pi loads the extensions again for a new session: the newest instance leaves its `send` here for the older one. */
const LIVE_SEND_KEY = Symbol.for("pi-config.pidashLiveSend");
/** As long as Discord waits for a new session, so a slow reconnect does not lose the answer. */
const LIVE_SEND_TIMEOUT_MS = 30_000;
const LIVE_SEND_INTERVAL_MS = 100;

/**
 * Classify a `ctx.ui.notify` call emitted while `/mcp reconnect <serverName>` is running.
 * Returns a terminal outcome only for exact `builtin:mcp` reconnect notifications (or explicit
 * error notifications), ignoring unrelated extension warnings or intermediate progress toasts.
 */
export function classifyMcpReconnectNotification(
  msg: string,
  level: string | undefined,
  serverName: string,
): { ok: boolean; output: string } | null {
  const text = msg.trim();
  if (!text) return null;
  if (text.startsWith(`Reconnected to MCP server "${serverName}"`)) {
    return { ok: true, output: text };
  }
  if (
    text === `No MCP server named "${serverName}".` ||
    text === `MCP server "${serverName}" is disabled.` ||
    text === "No enabled MCP server to reconnect." ||
    text.startsWith("Usage: /mcp")
  ) {
    return { ok: false, output: text };
  }
  if (level === "error") {
    return { ok: false, output: text };
  }
  return null;
}

/**
 * Forward a live-session MCP reconnect to the running Pi session's built-in `/mcp` command.
 * Supports reconnecting a single named server or `"all"` (every enabled server from `mcpList`).
 */
export async function runLiveMcpReconnect(opts: {
  server?: string;
  cwd: string;
  pi: Pick<ExtensionAPI, "sendUserMessage"> & { getCommands?: () => Array<{ name?: string }> };
  ctx?: any;
  mcpListFn?: typeof mcpList;
  timeoutMs?: number;
  totalTimeoutMs?: number;
}): Promise<LiveMcpReconnectResult> {
  const rawServer = typeof opts.server === "string" ? opts.server.trim() : "";
  const isAll = !rawServer || rawServer.toLowerCase() === "all";
  const targetLabel = isAll ? "all" : rawServer;

  if (!isAll && MCP_SERVER_NAME_INVALID_RE.test(rawServer)) {
    log.warn("mcp_reconnect_invalid_server_name", { server: rawServer.slice(0, 64) });
    return {
      ok: false,
      server: rawServer,
      output: "Invalid MCP server name (whitespace and control characters are not allowed).",
    };
  }

  if (typeof opts.pi?.sendUserMessage !== "function") {
    log.warn("mcp_reconnect_unavailable_no_sendUserMessage", { server: targetLabel });
    return {
      ok: false,
      server: targetLabel,
      output: "Live session MCP runtime is unavailable in this session.",
    };
  }

  if (typeof opts.pi.getCommands === "function") {
    try {
      const cmds = opts.pi.getCommands();
      if (Array.isArray(cmds) && cmds.length > 0 && !cmds.some((c) => c?.name === "mcp")) {
        log.warn("mcp_reconnect_command_not_registered", { server: targetLabel });
        return {
          ok: false,
          server: targetLabel,
          output: "Live session MCP runtime (/mcp) is not registered in this session.",
        };
      }
    } catch (e: any) {
      log.debug("mcp_reconnect_getCommands_failed", { error: e?.message || String(e) });
    }
  }

  const perServerTimeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_MCP_RECONNECT_TIMEOUT_MS;
  const totalBudgetMs =
    typeof opts.totalTimeoutMs === "number" && Number.isFinite(opts.totalTimeoutMs) && opts.totalTimeoutMs > 0
      ? opts.totalTimeoutMs
      : isAll
        ? DEFAULT_MCP_RECONNECT_ALL_TIMEOUT_MS
        : perServerTimeoutMs;
  const deadlineAt = Date.now() + totalBudgetMs;

  const reconnectSingle = async (
    serverName: string,
    singleTimeoutMs: number,
  ): Promise<{ ok: boolean; output: string }> => {
    const ui = opts.ctx?.ui;
    const origNotify = ui && typeof ui.notify === "function" ? ui.notify : null;
    let patched = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resolveCapture: ((res: { ok: boolean; output: string }) => void) | null = null;

    const capturePromise = new Promise<{ ok: boolean; output: string }>((resolve) => {
      resolveCapture = resolve;
    });

    const settle = (res: { ok: boolean; output: string }) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolveCapture?.(res);
    };

    const wrappedNotify = function (this: any, msg: unknown, level?: string) {
      const classified = classifyMcpReconnectNotification(String(msg ?? ""), level, serverName);
      if (classified) settle(classified);
      return origNotify?.call(this, msg, level);
    };

    if (ui && origNotify) {
      try {
        ui.notify = wrappedNotify;
        patched = ui.notify === wrappedNotify;
      } catch {
        patched = false;
      }
    }

    try {
      if (patched) {
        timer = setTimeout(() => {
          settle({ ok: false, output: `Timed out waiting for MCP server "${serverName}" to reconnect.` });
        }, Math.max(1, singleTimeoutMs));
      }

      const sendResult = opts.pi.sendUserMessage(`/mcp reconnect ${serverName}`, {
        deliverAs: "followUp",
        expandPromptTemplates: true,
      } as any);

      if (!patched) {
        await Promise.resolve(sendResult);
        return { ok: true, output: `Reconnect requested for MCP server "${serverName}".` };
      }

      await Promise.resolve(sendResult).catch((err: any) => {
        settle({ ok: false, output: String(err?.message || err) });
      });

      return await capturePromise;
    } catch (e: any) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log.warn("mcp_reconnect_dispatch_failed", { server: serverName, error: errMsg });
      return { ok: false, output: errMsg };
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (patched && ui && ui.notify === wrappedNotify) {
        try {
          ui.notify = origNotify;
        } catch { /* ignore */ }
      }
    }
  };

  if (!isAll) {
    const res = await reconnectSingle(rawServer, perServerTimeoutMs);
    return { ok: res.ok, server: rawServer, output: res.output };
  }

  const listFn = opts.mcpListFn ?? mcpList;
  let listed: Awaited<ReturnType<typeof mcpList>>;
  try {
    listed = await listFn(opts.cwd);
  } catch (e: any) {
    const errMsg = e instanceof Error ? e.message : String(e);
    log.warn("mcp_reconnect_list_threw", { error: errMsg });
    return { ok: false, server: "all", output: `Failed to list MCP servers: ${errMsg}` };
  }
  if (listed.error && (!Array.isArray(listed.servers) || listed.servers.length === 0)) {
    return { ok: false, server: "all", output: listed.error };
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of (listed.servers ?? []) as Array<Record<string, unknown>>) {
    const state = String(entry?.status ?? entry?.state ?? "").trim();
    if (/^disabled$/i.test(state)) continue;
    const name = String(entry?.name ?? entry?.server ?? "").trim();
    if (!name || MCP_SERVER_NAME_INVALID_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (names.length === 0) {
    return { ok: false, server: "all", output: "No enabled MCP servers found to reconnect." };
  }

  const lines: string[] = [];
  let failed = 0;
  for (const name of names) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      failed += 1;
      lines.push(`✗ ${name}: Timed out (overall reconnect budget exhausted).`);
      continue;
    }
    const res = await reconnectSingle(name, Math.min(perServerTimeoutMs, remainingMs));
    if (!res.ok) failed += 1;
    lines.push(`${res.ok ? "✓" : "✗"} ${name}: ${res.output}`);
  }
  return {
    ok: failed === 0,
    server: "all",
    output: lines.join("\n"),
  };
}

/** What a message that a browser or Discord user typed is, when it starts with "/". */
export type SlashText = "text" | "command" | "prompt" | "unknown";

/**
 * - `command`: PiDash runs the registered handler itself.
 * - `prompt`: a prompt template or a skill, which Pi must expand.
 * - `text`: a normal message, such as one that starts with a file path.
 */
export function classifySlashText(
  text: string,
  registered: { has(name: string): boolean },
  commands: ReadonlyArray<{ name?: string; source?: string }>,
  pathExists: (path: string) => boolean = fs.existsSync,
): SlashText {
  if (!text.startsWith("/")) return "text";
  const name = text.slice(1).split(/\s/, 1)[0]!;
  if (registered.has(name.toLowerCase())) return "command";
  if (commands.some((c) => c.name === name && (c.source === "prompt" || c.source === "skill"))) return "prompt";
  return /^[\w:-]+$/.test(name) && !pathExists(`/${name}`) ? "unknown" : "text";
}

export interface PidashRegisterOptions {
  /** Explicit isolated test port (allows connecting under NODE_TEST_CONTEXT). */
  port?: number;
  /** Explicit isolated test host (defaults to 127.0.0.1 when `port` is set under NODE_TEST_CONTEXT). */
  host?: string;
  /** Explicit `pi-ws-server` `/ws/peer` URL override (primarily for tests). */
  wsHubUrl?: string;
  /** Explicit `pi-ws-server` port override (primarily for tests). */
  wsHubPort?: number;
  /** Explicit `pi-ws-server` bearer token override. */
  wsHubToken?: string;
  reconnectPollIntervalMs?: number;
  periodicStatusTickMs?: number;
  rpcStatusIntervalMs?: number;
  fetchGitStatus?: (cwd: string) => Promise<GitStatus | null>;
  fetchWorktreeSummary?: typeof getWorktreeSummary;
  /** Test injection seams for live settings-change restart tests. */
  spawnDaemonFn?: (port: number, bind: string) => void;
  stopDaemonFn?: () => void;
  probeHealthFn?: (port: number) => Promise<boolean>;
  probeHealthDetailsFn?: (port: number, host: string) => Promise<{ running: boolean; bind: string | null }>;
  waitReadyFn?: (port: number, maxWaitSeconds: number, onLog: (msg: string) => void) => Promise<boolean>;
  createWebSocketFn?: (url: string, wsOpts?: Record<string, unknown>) => any;
  settingsDebounceMs?: number;
  restartWaitMs?: number;
}

// ── Registration ─────────────────────────────────────────────────────

export function registerPidash(
  pi: ExtensionAPI,
  opts: PidashRegisterOptions = {},
): void {
  if (process.env.PI_PIDASH_DISABLE === "1") return;
  const isSubagentChild = process.env.PI_SUBAGENT_CHILD === "1";
  if (!isSubagentChild && shouldSkipOneshotRegister(log)) return;
  const registrationEnv: NodeJS.ProcessEnv = {
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_PIDASH_DISABLE: process.env.PI_PIDASH_DISABLE,
    PI_AGENT_NAME: process.env.PI_AGENT_NAME,
    PI_SUBAGENT_NAME: process.env.PI_SUBAGENT_NAME,
    PI_PIDASH_PARENT_SESSION_ID: process.env.PI_PIDASH_PARENT_SESSION_ID,
    PI_PIDASH_LOCALHOST_ONLY: process.env.PI_PIDASH_LOCALHOST_ONLY,
    PI_PIDASH_PROJECT_ROOT: process.env.PI_PIDASH_PROJECT_ROOT,
    PI_PIDASH_PROJECT: process.env.PI_PIDASH_PROJECT,
    PI_PEER_PROJECT: process.env.PI_PEER_PROJECT,
    PI_PEER_CNAME: process.env.PI_PEER_CNAME,
    PI_PEER_PURPOSE: process.env.PI_PEER_PURPOSE,
    __PI_PARENT_SESSION_ID: process.env.__PI_PARENT_SESSION_ID,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
    PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
    PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
    PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
    PI_COMS_PARENT_SESSION_ID: process.env.PI_COMS_PARENT_SESSION_ID,
    PI_WS_URL: process.env.PI_WS_URL,
    PI_WS_REMOTE_URL: process.env.PI_WS_REMOTE_URL,
    PI_WS_HOST: process.env.PI_WS_HOST,
    PI_WS_PORT: process.env.PI_WS_PORT,
    PI_WS_BIND: process.env.PI_WS_BIND,
    PI_WS_TOKEN: process.env.PI_WS_TOKEN,
    PI_WS_REMOTE_TOKEN: process.env.PI_WS_REMOTE_TOKEN,
    PI_WS_LOCKFILE: process.env.PI_WS_LOCKFILE,
  };
  const projectCwd = process.cwd();
  const isNodeTest = registrationEnv.NODE_TEST_CONTEXT !== undefined;
  const explicitTestHost = (opts.host || "").trim();
  const explicitTestPort = parseValidPidashPort(opts.wsHubPort ?? opts.port);
  const hasExplicitHostEnv = Boolean((registrationEnv.PI_PIDASH_HOST || registrationEnv.PI_WS_HOST || "").trim());
  const isContainerizedPeer = Boolean((registrationEnv.PI_COMS_CONTAINER_NAME || "").trim());
  const getPidashCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const resolveNodeTestPort = (ctx?: any): number | null => {
    const explicitWs = parseValidPidashPort(opts.wsHubPort);
    if (explicitWs !== null) return explicitWs;
    const rawEnvWsPort = parseValidPidashPort(registrationEnv.PI_WS_PORT);
    if (rawEnvWsPort !== null && rawEnvWsPort !== DEFAULT_PI_WS_PORT) return rawEnvWsPort;
    return resolveIsolatedNodeTestPidashPort({
      cwd: getPidashCwd(ctx),
      explicitPort: opts.port,
      env: registrationEnv,
    });
  };
  const getPiWsBind = (ctx?: any): string =>
    parseBindAddress(registrationEnv.PI_WS_BIND ?? getSetting(getPidashCwd(ctx), "pi_ws_bind")) ?? DEFAULT_BIND_ADDRESS;
  const getPiWsPort = (ctx?: any): number => {
    if (explicitTestPort !== null) return explicitTestPort;
    if (isNodeTest) {
      const testPort = resolveNodeTestPort(ctx);
      if (testPort !== null) return testPort;
    }
    const envPort = parseValidPidashPort(registrationEnv.PI_WS_PORT);
    if (envPort !== null) return envPort;
    if (!isNodeTest) {
      const lock = readPiWsLockfile(registrationEnv.PI_WS_LOCKFILE);
      if (lock) return lock.port;
    }
    return parseValidPidashPort(getSetting(getPidashCwd(ctx), "pi_ws_port")) ?? DEFAULT_PI_WS_PORT;
  };
  const getPiWsHost = (ctx?: any): string => {
    if (explicitTestHost) return explicitTestHost;
    if (isNodeTest && explicitTestPort !== null) return "127.0.0.1";
    const envHost = (registrationEnv.PI_WS_HOST || "").trim();
    if (envHost) return envHost;
    if ((registrationEnv.PI_PIDASH_HOST || "").trim()) return resolvePidashHost(registrationEnv);
    if (!isNodeTest) {
      const lock = readPiWsLockfile(registrationEnv.PI_WS_LOCKFILE);
      if (lock) return resolveLocalProbeHost(lock.bind);
    }
    return resolveLocalProbeHost(getPiWsBind(ctx));
  };
  const getPiWsToken = (ctx?: any): string | undefined =>
    opts.wsHubToken?.trim() ||
    (registrationEnv.PI_WS_TOKEN || "").trim() ||
    (registrationEnv.PI_WS_REMOTE_TOKEN || "").trim() ||
    getRemoteHubConfig(getPidashCwd(ctx))?.token ||
    undefined;
  const resolveExplicitWsHubTarget = (
    ctx?: any,
  ): { url: string; host: string; port: number; secure: boolean } | null => {
    const raw =
      opts.wsHubUrl?.trim() ||
      (registrationEnv.PI_WS_URL || "").trim() ||
      (registrationEnv.PI_WS_REMOTE_URL || "").trim() ||
      getRemoteHubConfig(getPidashCwd(ctx))?.url ||
      "";
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
      if (!parsed.pathname || parsed.pathname === "/") {
        parsed.pathname = "/ws/peer";
      }
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
      return { url: parsed.toString(), host, port, secure };
    } catch {
      return null;
    }
  };
  const getPidashBind = (ctx?: any): string => {
    const cwd = getPidashCwd(ctx);
    const piWsSetting = resolveSetting(cwd, "pi_ws_bind");
    if (piWsSetting && piWsSetting.source !== "D") {
      return parseBindAddress(piWsSetting.value) ?? DEFAULT_BIND_ADDRESS;
    }
    const pidashSetting = resolveSetting(cwd, "pidash_bind");
    if (pidashSetting && pidashSetting.source !== "D") {
      return parseBindAddress(pidashSetting.value) ?? DEFAULT_BIND_ADDRESS;
    }
    return parseBindAddress(piWsSetting?.value ?? pidashSetting?.value) ?? DEFAULT_BIND_ADDRESS;
  };
  const getPidashHost = (ctx?: any): string => {
    if (explicitTestHost) return explicitTestHost;
    if (isNodeTest && explicitTestPort !== null) return "127.0.0.1";
    return hasExplicitHostEnv
      ? resolvePidashHost(registrationEnv)
      : resolvePidashConnectHost(getPidashBind(ctx), registrationEnv);
  };
  const getPidashDisplayUrl = (port: number, ctx?: any): string => {
    if (isRemoteHubMode(getPidashCwd(ctx))) {
      const remoteUrl = resolveExplicitWsHubTarget(ctx)?.url ?? getRemoteHubConfig(getPidashCwd(ctx))?.url;
      const hub = resolveRemoteHubHttpTarget(remoteUrl ?? "");
      const pageHost = hub && !hub.secure ? `ws://${formatHostForUrl(knownHubAddress(hub.host))}` : remoteUrl;
      const remoteDisplay = buildPidashRemoteHubDisplayUrl(pageHost, port);
      if (remoteDisplay) return remoteDisplay;
    }
    if (explicitTestHost) {
      return parseBindAddress(explicitTestHost)
        ? resolveReachableUrl({ bind: explicitTestHost, port }).url
        : `http://${formatHostForUrl(explicitTestHost)}:${port}`;
    }
    if (isNodeTest && explicitTestPort !== null) {
      return resolveReachableUrl({ bind: DEFAULT_BIND_ADDRESS, port }).url;
    }
    if (hasExplicitHostEnv) {
      const explicit = resolvePidashHost(registrationEnv);
      return parseBindAddress(explicit)
        ? resolveReachableUrl({ bind: explicit, port }).url
        : `http://${formatHostForUrl(explicit)}:${port}`;
    }
    return resolveReachableUrl({ bind: getPidashBind(ctx), port }).url;
  };
  const canConnectCtx = (ctx: unknown): boolean => {
    if (!isPidashConnectableCtx(ctx, registrationEnv)) return false;
    if (isNodeTest) {
      const bridgeKey = resolveBridgeSessionKey(ctx as any);
      if (
        !opts.createWebSocketFn &&
        !opts.wsHubUrl &&
        (publishedWsHubClient(bridgeKey) || hasPublishedWsHubClientProvider(bridgeKey))
      ) {
        return true;
      }
      if (resolveNodeTestPort(ctx) === null) {
        log.debug("pidash_autoconnect_blocked_in_node_test", {
          cwd: getPidashCwd(ctx),
        });
        return false;
      }
      const resolvedHost = getPidashHost(ctx);
      if (!explicitTestHost && !isLocalDaemonHost(resolvedHost)) {
        log.debug("pidash_autoconnect_blocked_non_loopback_host_in_node_test", {
          cwd: getPidashCwd(ctx),
          host: resolvedHost,
        });
        return false;
      }
    }
    return true;
  };
  const fetchGitStatus = opts.fetchGitStatus ?? getGitStatus;
  const fetchWorktreeSummary = opts.fetchWorktreeSummary ?? getWorktreeSummary;
  const periodicStatusTickMs = opts.periodicStatusTickMs ?? TUI_PERIODIC_STATUS_INTERVAL_MS;
  const rpcStatusIntervalMs = opts.rpcStatusIntervalMs ?? RPC_PERIODIC_STATUS_INTERVAL_MS;
  const spawnPidashDaemon = opts.spawnDaemonFn ?? spawnDaemon;
  const stopPidashDaemon = opts.stopDaemonFn ?? (() => killDaemon("pidash-server", debugLog));

  const getPidashPort = (ctx?: any): number => {
    if (explicitTestPort !== null) return explicitTestPort;
    if (isNodeTest) {
      const testPort = resolveNodeTestPort(ctx);
      if (testPort !== null) return testPort;
    }
    return Number(getSetting(getPidashCwd(ctx), "pidash_port")) || DEFAULT_PIDASH_PORT;
  };
  // `pidash_enable` only controls the local daemon: a remote hub's PiDash always needs this session's data.
  const isPidashEnabled = (ctx?: any): boolean =>
    isRemoteHubMode(getPidashCwd(ctx)) || Boolean(getSetting(getPidashCwd(ctx), "pidash_enable"));

  // ── Closure state ──────────────────────────────────────────────────

  let lastCmdCtx: any = null;  // Command context with switchSession — updated by /pidash handler
  let statusInterval: ReturnType<typeof setInterval> | null = null;
  const sessionId = `${process.pid}:${process.cwd()}`;
  const peerSessionId = toValidWsHubSessionId(sessionId);
  let attachedSharedHubClient: WsHubClient | null = null;
  const getActiveSessionId = (): string => attachedSharedHubClient?.getSessionId() || sessionId;
  const getActivePeerSessionId = (): string => attachedSharedHubClient?.getSessionId() || peerSessionId;

  function encodeRuntimeFrame(payload: string | object): string {
    let parsedPayload: unknown = payload;
    if (typeof payload === "string") {
      try {
        parsedPayload = JSON.parse(payload);
      } catch {
        parsedPayload = payload;
      }
    }
    return JSON.stringify({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: getActivePeerSessionId(),
      payload: parsedPayload,
      ts: new Date().toISOString(),
    });
  }

  function sendRuntimeFrame(ws: any, payload: string | object): void {
    ws.send(encodeRuntimeFrame(payload));
  }
  const pendingUiStore = { pendingUiRequests: new Map<string, string>() };
  let activitySequence = 0;
  let activity: "working" | "waiting_for_input" | "idle" = "idle";
  let activityBeforePrompt: "working" | "waiting_for_input" | "idle" | null = null;
  let connectionGeneration = 0;
  let execCtx: any = null;
  let comsIdentityKnown = false;
  let comsIdentityName: string | undefined;
  let comsIdentityPurpose: string | undefined;
  let comsIdentityProject: string | undefined;
  let trailTokenSavings: number | undefined;
  let decisionModelStats: DecisionModelRuntimeStats | undefined;
  let afkActive = false;
  let afkReason: "auto" | "manual" | undefined;
  let afkScope: "global" | "local" | undefined;
  let afkActivatedAt: number | undefined;
  let lastGitStatus: GitStatus | null = null;
  let lastWorktreeSummary: WorktreeSummary | null = null;
  let lastWorktreeDirtyScanAt = 0;
  let lastStatusPollAt = 0;
  let gitStatusScanSeq = 0;
  let sessionEpoch = 0;
  let lastSessionUsageTotals: SessionUsageTotals | null = null;
  let lastLatestTokens: TokenUsage | undefined = undefined;
  let lastUsageCacheKey: {
    sessionId: string | undefined;
    leafId: string | null | undefined;
    entryCount: number | undefined;
  } | null = null;
  let mcpReconnectTail: Promise<void> = Promise.resolve();
  const commandHandlerRegistry = new Map<string, (args: string, ctx: any) => Promise<void> | void>();

  function getUsageCacheKey(sm: any): {
    sessionId: string | undefined;
    leafId: string | null | undefined;
    entryCount: number | undefined;
  } {
    return {
      sessionId: sm?.getSessionId?.(),
      leafId: sm?.getLeafId?.(),
      entryCount: typeof sm?.getEntryCount === "function" ? sm.getEntryCount() : undefined,
    };
  }

  function readSessionUsage(ctx: any): {
    sessionCostUsd: number;
    sessionUsageTotals: SessionUsageTotals;
    latestTokens: TokenUsage | undefined;
    cacheKey: {
      sessionId: string | undefined;
      leafId: string | null | undefined;
      entryCount: number | undefined;
    };
  } {
    const sm = ctx?.sessionManager;
    const cacheKey = getUsageCacheKey(sm);
    const entries = sm?.getEntries?.() || [];
    const { usageTotals, latestTokens } = scanSessionUsage(entries);
    return {
      sessionCostUsd: usageTotals.cost,
      sessionUsageTotals: usageTotals,
      latestTokens,
      cacheKey,
    };
  }

  function publishSessionUsage(
    ctx: any,
    usageOpts: { reason?: string } = {},
  ): void {
    if (client.shuttingDown || !client.connected || !ctx) return;
    try {
      const sm = ctx.sessionManager;
      const nextKey = getUsageCacheKey(sm);
      if (
        lastUsageCacheKey !== null &&
        lastSessionUsageTotals !== null &&
        nextKey.entryCount !== undefined &&
        lastUsageCacheKey.entryCount === nextKey.entryCount &&
        lastUsageCacheKey.sessionId === nextKey.sessionId &&
        lastUsageCacheKey.leafId === nextKey.leafId
      ) {
        return;
      }
      const { sessionCostUsd, sessionUsageTotals, latestTokens, cacheKey } = readSessionUsage(ctx);
      lastUsageCacheKey = cacheKey;
      if (
        sessionUsageTotalsEqual(lastSessionUsageTotals, sessionUsageTotals) &&
        tokenUsageEqual(lastLatestTokens, latestTokens)
      ) {
        return;
      }
      lastSessionUsageTotals = sessionUsageTotals;
      lastLatestTokens = latestTokens;
      log.debug("session_usage_updated", {
        reason: usageOpts.reason ?? "update",
        sessionCostUsd,
        input: sessionUsageTotals.input,
        output: sessionUsageTotals.output,
        cacheRead: sessionUsageTotals.cacheRead,
        cacheWrite: sessionUsageTotals.cacheWrite,
      });
      client.send({
        type: "update_info",
        sessionCostUsd,
        sessionUsageTotals,
        tokens: latestTokens ?? null,
      });
    } catch (e: any) {
      log.warn("session_usage_scan_failed", {
        reason: usageOpts.reason ?? "update",
        error: e?.message || String(e),
      });
    }
  }

  function publishWorktreeSummary(summary: WorktreeSummary, expectedEpoch?: number): void {
    if (client.shuttingDown || !client.connected) return;
    if (expectedEpoch !== undefined && expectedEpoch !== sessionEpoch) return;
    if (worktreeSummaryEqual(lastWorktreeSummary, summary)) return;
    lastWorktreeSummary = summary;
    client.send({
      type: "update_info",
      worktreeCount: summary.worktreeCount,
      worktreeDirtyCount: summary.worktreeDirtyCount,
      inLinkedWorktree: summary.inLinkedWorktree,
    });
  }

  // Listen for coms identity — coms ext emits this after boot and with { name: null } on stop
  pi.events.on("pidash:coms-identity", (data: any) => {
    comsIdentityKnown = true;
    const activeName = typeof data?.name === "string" && data.name.length > 0 ? data.name : undefined;
    // Supervised COMS peers keep their COMS identity across shutdown/disconnect so stopped
    // peers stay nested under their parent/project instead of becoming stray top-level folders (#1527).
    if (!activeName && registrationEnv.PI_COMS_SUPERVISED_PEER === "1") {
      log.debug("coms_identity_clear_ignored_for_supervised_peer", {
        name: comsIdentityName ?? null,
        project: comsIdentityProject ?? null,
      });
      return;
    }
    comsIdentityName = activeName;
    comsIdentityPurpose = activeName && typeof data?.purpose === "string" && data.purpose.length > 0 ? data.purpose : undefined;
    comsIdentityProject = activeName && typeof data?.project === "string" && data.project.length > 0 ? data.project : undefined;
    log.debug("coms_identity_received", { name: comsIdentityName ?? null, project: comsIdentityProject ?? null });
    client.send({
      type: "update_info",
      comsName: comsIdentityName ?? null,
      comsPurpose: comsIdentityPurpose ?? null,
      comsProject: comsIdentityProject ?? null,
    });
  });

  pi.events.on("pidash:trail-savings", (data: any) => {
    if (!Number.isSafeInteger(data?.tokenSavings) || data.tokenSavings < 0) return;
    trailTokenSavings = data.tokenSavings;
    log.debug("trail_savings_received", { tokenSavings: trailTokenSavings });
    client.send({ type: "update_info", trailTokenSavings });
  });

  pi.events.on("pidash:usage-recorded", () => {
    publishSessionUsage(client.lastCtx, { reason: "usage_recorded" });
  });

  pi.events.on("pidash:decision-model-stats", (data: any) => {
    const sanitized = sanitizeDecisionModelStats(data);
    if (!sanitized) return;
    decisionModelStats = sanitized;
    log.debug("decision_model_stats_received", {
      calls: sanitized.calls,
      flagged: sanitized.flagged,
      fallbacks: sanitized.fallbacks,
    });
    client.send({ type: "update_info", decisionModelStats });
  });

  pi.events.on("pidash:afk-state", (data: any) => {
    afkActive = data?.afkActive === true;
    afkReason = afkActive && (data?.afkReason === "auto" || data?.afkReason === "manual") ? data.afkReason : undefined;
    afkScope = afkActive && (data?.afkScope === "global" || data?.afkScope === "local") ? data.afkScope : undefined;
    afkActivatedAt = afkActive && typeof data?.afkActivatedAt === "number" && Number.isFinite(data.afkActivatedAt) ? data.afkActivatedAt : undefined;
    log.debug("afk_state_received", { afkActive, afkReason: afkReason ?? null, afkScope: afkScope ?? null });
    client.send({
      type: "update_info",
      afkActive,
      afkReason: afkReason ?? null,
      afkScope: afkScope ?? null,
      afkActivatedAt: afkActivatedAt ?? null,
    });
  });
  pi.events.emit("pidash:request-afk-state", undefined);

  // ── Command handler bridge via pi.events ──────────────────────────
  // TODO: Remove once pidash uses PiClient/RemoteSession (#732) — native
  // command dispatch via RemoteSession.submit() eliminates this.
  pi.events.on("pidash:register-command", (data: unknown) => {
    const d = data as { name: string; handler: (args: string, ctx: any) => Promise<void> };
    if (typeof d?.name === "string" && typeof d?.handler === "function") {
      commandHandlerRegistry.set(d.name, d.handler);
      log.debug("registered command handler", d.name);
    }
  });

  // Request existing commands (handles load order — orchestrator loaded first)
  // TODO: Remove once pidash uses PiClient/RemoteSession (#732)
  pi.events.emit("pidash:request-commands", undefined);

  // Capture command context from orchestrator
  // TODO: Remove once pidash uses PiClient/RemoteSession (#732)
  pi.events.on("pidash:command-ctx", (ctx: unknown) => {
    if (ctx && typeof (ctx as any)?.switchSession === "function") {
      lastCmdCtx = ctx as any;
    }
  });

  // ── Extracted inner functions ──────────────────────────────────────

  /** Set while PiDash waits for the context of its own `/pidash` command. */
  let captureCmdCtx: ((ctx: any) => void) | null = null;
  let pendingCmdCtx: Promise<any> | null = null;

  async function requestCommandCtx(): Promise<any> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const captured = await new Promise<any>((resolve) => {
      captureCmdCtx = resolve;
      timer = setTimeout(() => resolve(null), COMMAND_CTX_TIMEOUT_MS);
      timer.unref?.();
      try {
        pi.sendUserMessage(`/pidash ${COMMAND_CTX_ARG}`, { deliverAs: "followUp", expandPromptTemplates: true });
      } catch (e: any) {
        log.warn("command_ctx_request_failed", { error: e?.message ?? String(e) });
        resolve(null);
      }
    });
    clearTimeout(timer);
    captureCmdCtx = null;
    if (!captured) log.warn("command_ctx_unavailable");
    return captured ?? firstLiveExtensionCtx(lastCmdCtx, execCtx, client.lastCtx);
  }

  /**
   * A live command context, which can open and switch sessions and move in the tree. Pi gives it only to command
   * handlers, so without one PiDash runs `/pidash` itself; `beforeCommand` then keeps the context and stops there.
   */
  async function ensureCommandCtx(): Promise<any> {
    if (typeof firstLiveExtensionCtx(lastCmdCtx)?.newSession === "function") return lastCmdCtx;
    pendingCmdCtx ??= requestCommandCtx().finally(() => { pendingCmdCtx = null; });
    return pendingCmdCtx;
  }

  /** Send a frame, also when this instance is closed because the session was replaced: then the new one sends it. */
  async function sendFromLiveInstance(frame: object): Promise<void> {
    const deadline = Date.now() + LIVE_SEND_TIMEOUT_MS;
    let attempts = 0;
    do {
      attempts++;
      if (client.send(frame) || (globalThis as any)[LIVE_SEND_KEY]?.(frame)) return;
      await new Promise((resolve) => setTimeout(resolve, LIVE_SEND_INTERVAL_MS).unref?.());
    } while (Date.now() < deadline);
    log.error("live_instance_send_failed", { type: (frame as { type?: string }).type, attempts });
  }

  const listPiCommands = (): Array<{ name: string; description?: string; source?: string }> =>
    (pi as any).getCommands?.() ?? [];
  const slashKind = (text: unknown): SlashText =>
    typeof text === "string" && text.startsWith("/")
      ? classifySlashText(text, commandHandlerRegistry, listPiCommands())
      : "text";
  /** Pi leaves templates and skills as they are unless it is asked to expand them. */
  const expandOption = (text: unknown): { expandPromptTemplates?: true } =>
    slashKind(text) === "prompt" ? { expandPromptTemplates: true } : {};

  /** Handle incoming WebSocket messages from the pidash daemon (prompts, commands). */
  async function handleWsMessage(data: Buffer): Promise<void> {
    if (isSubagentChild) {
      log.debug("subagent_child_ws_message_ignored", { bytes: data?.length ?? 0 });
      return;
    }
    try {
      const parsed = JSON.parse(data.toString());
      if (parsed.type === "prompt" && (parsed.text || parsed.images)) {
        const delivery: "steer" | "followUp" = parsed.delivery === "steer" ? "steer" : "followUp";
        log.debug(`received prompt from browser (${delivery}): ${(parsed.text || "").slice(0, 100)}${parsed.images ? ` [+${parsed.images.length} images]` : ""}`);
        // Notify browser if prompt is queued during streaming
        if (isStreaming) client.send({ type: "prompt-queued", delivery });
        if (typeof parsed.text === "string" && parsed.text.trim()) {
          markHumanRelayedPrompt(parsed.text, resolveBridgeSessionKey(client.lastCtx));
        } else if (Array.isArray(parsed.images) && parsed.images.length > 0) {
          markHumanRelayedImagePrompt(resolveBridgeSessionKey(client.lastCtx));
        }
        if (parsed.images && parsed.images.length > 0) {
          // Build content array with text + images
          const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
          if (parsed.text) {
            content.push({ type: "text", text: parsed.text });
          }
          for (const img of parsed.images) {
            content.push({ type: "image", data: img.data, mimeType: img.mimeType });
          }
          pi.sendUserMessage(content, { deliverAs: delivery, ...expandOption(parsed.text) });
        } else {
          pi.sendUserMessage(parsed.text, { deliverAs: delivery, ...expandOption(parsed.text) });
        }
      }
      if (parsed.type === "extension_ui_response" && parsed.id) {
        log.debug(`received UI response from browser: ${JSON.stringify(parsed).slice(0, 100)}`);
        pi.events.emit("pidash:ui-response", parsed);
      }
      if (parsed.type === "pidash-command") {
        log.debug(`received command from browser: ${parsed.command}`);

        if (parsed.command === "list-sessions") {
          try {
            const sessions = await SessionManager.list(client.lastCtx?.cwd || process.cwd());
            log.debug(`list-sessions: found ${sessions.length}`);
            client.send({ type: "sessions-list", sessions });
          } catch (e: any) { log.debug(`list-sessions error: ${e.message}`); }
        }

        if (parsed.command === "list-models") {
          try {
            if (client.lastCtx?.modelRegistry) {
              const available = client.lastCtx.modelRegistry.getAvailable();
              const list = available.map((m: any) => ({
                id: m.id,
                name: m.name,
                provider: typeof m.provider === "string" ? m.provider : m.provider?.name || "",
                reasoning: m.reasoning === true,
              }));
              log.debug(`models found: ${list.length}`);
              client.send({ type: "models-list", sourceSessionId: getActiveSessionId(), models: list });
            } else {
              log.debug("list-models: no modelRegistry on ctx");
            }
          } catch (e: any) { log.debug(`list-models error: ${e.message}`); }
        }

        if (parsed.command === "set-model" && parsed.modelId) {
          try {
            const available = client.lastCtx?.modelRegistry?.getAvailable() ?? [];
            const wanted = String(parsed.modelId).trim();
            const canonical = (m: any): string => {
              const id = String(m?.id ?? "");
              const prov = typeof m?.provider === "string" ? m.provider : m?.provider?.name || "";
              return prov && id && !id.startsWith(`${prov}/`) ? `${prov}/${id}` : id;
            };
            const model =
              available.find((m: any) => canonical(m) === wanted || m.id === wanted || m.name === wanted) ??
              available.find((m: any) => canonical(m).includes(wanted) || m.id.includes(wanted) || m.name.includes(wanted));
            if (model) {
              await (pi as any).setModel(model);
              log.debug(`model set to: ${model.name}`);
              client.send({ type: "update_info", ...modelInfoPayload(model) });
            }
          } catch (e: any) { log.debug(`set-model error: ${e.message}`); }
        }

        if (parsed.command === "set-afk" && (parsed.action === "on" || parsed.action === "off")) {
          const eventAt = typeof parsed.eventAt === "number" && Number.isFinite(parsed.eventAt)
            ? parsed.eventAt
            : undefined;
          log.debug("received set-afk command", { action: parsed.action, eventAt: eventAt ?? null });
          pi.events.emit("pidash:set-afk", { action: parsed.action, ...(eventAt !== undefined ? { eventAt } : {}) });
        }

        if (parsed.command === "set-thinking" && parsed.level) {
          try {
            (pi as any).setThinkingLevel(parsed.level);
            const effectiveLevel = (pi as any).getThinkingLevel?.() ?? parsed.level;
            // Pi emits thinking_level_select for this setter; the provider
            // extension persists the validated effective level for pidash too.
            log.debug(`thinking set to: ${effectiveLevel}`);
            client.send({ type: "update_info", thinkingLevel: effectiveLevel });
          } catch (e: any) { log.debug(`set-thinking error: ${e.message}`); }
        }

        if (parsed.command === "switch-session" && parsed.sessionFile) {
          log.debug(`switch-session: ${parsed.sessionFile}`);
          const ctx = await ensureCommandCtx();
          if (ctx?.switchSession) {
            try {
              await ctx.switchSession(parsed.sessionFile, {
                withSession: async () => {
                  log.debug("switch-session: completed");
                },
              });
            } catch (e: any) {
              log.debug(`switch-session error: ${e.message}`);
            }
          } else {
            log.debug("switch-session: no command context available");
          }
        }

        if (parsed.command === "abort") {
          if (client.lastCtx) {
            try { client.lastCtx.abort(); log.debug("abort sent"); } catch {}
          }
        }

        if (parsed.command === "async-kill" && parsed.target) {
          log.debug(`async-kill from browser: ${parsed.target}`);
          pi.events.emit("pidash:async-kill", parsed.target);
        }

        if (parsed.command === "async-list") {
          const snapshot = lastAsyncStatus ?? { count: 0, jobs: [] };
          log.debug(`async-list from client: ${(snapshot as any).count ?? 0} running`);
          client.send({ type: "async-list", requestId: parsed.requestId, ...snapshot });
        }

        if (parsed.command === "cron-list") {
          const snapshot = lastCronStatus ?? { count: 0, tasks: [] };
          log.debug(`cron-list from client: ${(snapshot as any).count ?? 0} tasks`);
          client.send({ type: "cron-list", requestId: parsed.requestId, ...snapshot });
        }

        if (parsed.command === "cron-kill" && parsed.target) {
          log.debug(`cron-kill from browser: ${parsed.target}`);
          pi.events.emit("pidash:cron-kill", parsed.target);
        }

        if (parsed.command === "rename-session") {
          log.debug("rename-session full parsed", JSON.stringify(parsed));
          const newName = parsed.name ?? parsed.newName ?? "";
          if (newName !== undefined) {
            try {
              (pi as any).setSessionName?.(newName);
              sessionNamed = true;
              log.debug(`session renamed: ${newName}`);
              // Also send update_info to ensure sidebar updates immediately
              client.send({ type: "update_info", name: newName });
            } catch (e: any) { log.debug(`rename-session error: ${e.message}`); }
          }
        }

        // ── #968 part D: session lifecycle ─────────────────────────
        if (parsed.command === "compact") {
          const ctx = lastCmdCtx ?? client.lastCtx;
          try {
            if (typeof ctx?.compact === "function") {
              ctx.compact();
              log.info("compact triggered from browser");
            } else {
              // Never silently do nothing — the browser user clicked a button
              // and deserves to learn the operation is unavailable.
              log.warn("compact from browser unavailable — no compact on command context");
              client.send({ type: "error", error: "compact unavailable in this runtime" });
            }
          } catch (e: any) { log.warn(`compact error: ${e.message}`); }
        }

        if (parsed.command === "undo" || parsed.command === "redo") {
          const action: "undo" | "redo" = parsed.command;
          const requestId = typeof parsed.requestId === "string" ? parsed.requestId : undefined;
          if (isStreaming) {
            log.warn("snapshot_op_rejected_streaming", { action, requestId: requestId ?? null });
            client.send({
              type: "snapshot-op-result",
              ...(requestId ? { requestId } : {}),
              action,
              ok: false,
              level: "warning",
              message: `Cannot run /${action} while the session is busy. Wait for the current turn to finish or run /stop first.`,
              restored: [],
              removed: [],
              undoRemaining: 0,
              redoRemaining: 0,
            });
          } else {
            const ctx = firstLiveExtensionCtx(lastCmdCtx, execCtx, client.lastCtx);
            if (!ctx) {
              log.warn("snapshot_op_no_live_ctx", { action, requestId: requestId ?? null });
              client.send({
                type: "snapshot-op-result",
                ...(requestId ? { requestId } : {}),
                action,
                ok: false,
                level: "warning",
                message: `/${action} is unavailable right now — no active session context.`,
                restored: [],
                removed: [],
                undoRemaining: 0,
                redoRemaining: 0,
              });
            } else {
              const req = { action, requestId, ctx, handled: false };
              pi.events.emit("pidash:snapshot-op", req);
              if (!req.handled) {
                log.warn("snapshot_op_unavailable", { action, requestId: requestId ?? null });
                client.send({
                  type: "snapshot-op-result",
                  ...(requestId ? { requestId } : {}),
                  action,
                  ok: false,
                  level: "warning",
                  message: `/${action} is unavailable in this session (turn snapshots extension is not active).`,
                  restored: [],
                  removed: [],
                  undoRemaining: 0,
                  redoRemaining: 0,
                });
              }
            }
          }
        }

        if (parsed.command === "new-session") {
          const requestId = typeof parsed.requestId === "string" ? parsed.requestId : undefined;
          const ctx = await ensureCommandCtx();
          if (ctx?.newSession) {
            let appliedName: string | null = null;
            let appliedModel: string | null = null;
            let modelNotFound = false;
            let promptSent = false;
            let promptError: string | null = null;
            let newSessionCwd: string | null = null;
            let newPiSessionId: string | null = null;
            const initialPrompt = typeof parsed.prompt === "string" ? parsed.prompt.trim() : "";
            // The new session reads its templates and skills again, so this session's list can miss some:
            // leave only the commands of extensions to PiDash.
            const initialName = initialPrompt.slice(1).split(/\s/, 1)[0]!;
            const isExtensionCommand = slashKind(initialPrompt) === "command" ||
              listPiCommands().some((c) => c.source === "extension" && c.name === initialName);
            const initialPromptOptions = isExtensionCommand ? {} : { expandPromptTemplates: true };
            try {
              // Name/model/prompt are applied on the NEW session context inside
              // withSession — the captured `pi`/`lastCtx` are stale once the
              // session is replaced (assertActive throws, errors were
              // swallowed and the new session kept default name/model).
              const result = await ctx.newSession({
                withSession: async (newCtx: any) => {
                  newSessionCwd = typeof newCtx?.cwd === "string" ? newCtx.cwd : null;
                  const sid = newCtx?.sessionManager?.getSessionId?.();
                  newPiSessionId = typeof sid === "string" && sid.trim() ? sid.trim() : null;
                  if (parsed.name) {
                    try {
                      newCtx.setSessionName?.(String(parsed.name));
                      appliedName = String(parsed.name);
                    } catch (e: any) { log.warn(`setSessionName on new session failed: ${e.message}`); }
                  }
                  if (parsed.modelId && newCtx?.modelRegistry) {
                    const wanted = String(parsed.modelId).trim();
                    const canonical = (m: any): string => {
                      const id = String(m?.id ?? "");
                      const prov = typeof m?.provider === "string" ? m.provider : m?.provider?.name || "";
                      return prov && id && !id.startsWith(`${prov}/`) ? `${prov}/${id}` : id;
                    };
                    const available = newCtx.modelRegistry.getAvailable?.() ?? [];
                    const model =
                      available.find((m: any) => canonical(m) === wanted || m.id === wanted || m.name === wanted) ??
                      available.find((m: any) => canonical(m).includes(wanted) || m.id.includes(wanted) || m.name.includes(wanted));
                    if (model) {
                      try {
                        await newCtx.setModel(model);
                        appliedModel = canonical(model) || String(model.name || model.id || "");
                      } catch (e: any) { log.warn(`setModel on new session failed: ${e.message}`); }
                    } else {
                      modelNotFound = true;
                      log.warn(`new-session model not found: ${parsed.modelId}`);
                    }
                  }
                  if (initialPrompt) {
                    if (typeof newCtx?.sendUserMessage === "function") {
                      try {
                        markHumanRelayedPrompt(initialPrompt, resolveBridgeSessionKey(newCtx));
                        // Race against a short tick so immediate/startup rejections surface
                        // in new-session-result without blocking on a full multi-minute turn.
                        const sendPromise = Promise.resolve(
                          newCtx.sendUserMessage(initialPrompt, { deliverAs: "followUp", ...initialPromptOptions }),
                        );
                        let timer: ReturnType<typeof setTimeout> | null = null;
                        const race = await Promise.race([
                          sendPromise.then(
                            () => ({ kind: "resolved" as const }),
                            (err: unknown) => ({ kind: "rejected" as const, err }),
                          ),
                          new Promise<{ kind: "pending" }>((resolve) => {
                            timer = setTimeout(() => resolve({ kind: "pending" }), 25);
                            timer.unref?.();
                          }),
                        ]);
                        if (timer) clearTimeout(timer);
                        if (race.kind === "rejected") {
                          promptError = race.err instanceof Error ? race.err.message : String(race.err);
                          log.warn(`new-session initial prompt failed: ${promptError}`);
                        } else {
                          promptSent = true;
                          if (race.kind === "pending") {
                            void sendPromise.catch((e: any) => {
                              const msg = e?.message || String(e);
                              log.warn(`new-session initial prompt failed asynchronously: ${msg}`);
                              void sendFromLiveInstance({ type: "error", error: `Initial prompt failed: ${msg}` });
                            });
                          }
                        }
                      } catch (e: any) {
                        promptError = e?.message || String(e);
                        log.warn(`new-session initial prompt failed: ${promptError}`);
                      }
                    } else {
                      promptError = "Initial prompt could not be dispatched in this runtime.";
                    }
                  }
                },
              });
              log.info("new-session created from browser", {
                name: parsed.name,
                modelId: parsed.modelId,
                promptSent,
                promptError,
                cancelled: result?.cancelled,
              });
              await sendFromLiveInstance({
                type: "new-session-result",
                ...(requestId ? { requestId } : {}),
                ok: result?.cancelled !== true,
                cancelled: result?.cancelled === true,
                sessionId,
                ...(newPiSessionId ? { piSessionId: newPiSessionId } : {}),
                cwd: newSessionCwd ?? client.lastCtx?.cwd ?? process.cwd(),
                name: appliedName,
                model: appliedModel,
                modelNotFound,
                promptSent,
                ...(promptError ? { promptError } : {}),
              });
            } catch (e: any) {
              const errMsg = e?.message || String(e);
              log.warn(`new-session error: ${errMsg}`);
              await sendFromLiveInstance({
                type: "new-session-result",
                ...(requestId ? { requestId } : {}),
                ok: false,
                cancelled: false,
                sessionId,
                error: errMsg,
              });
            }
          } else {
            log.warn("new-session from browser unavailable — no newSession on command context");
            client.send({
              type: "new-session-result",
              ...(requestId ? { requestId } : {}),
              ok: false,
              cancelled: false,
              sessionId,
              error: "new-session unavailable in this runtime",
            });
          }
        }

        // ── #968 parts A/C/E: route to owning extensions ────────────
        if (parsed.command === "tasks-list") {
          pi.events.emit("pidash:tasks-list-request", undefined);
        }
        if (parsed.command === "task-op") {
          pi.events.emit("pidash:task-op", parsed);
        }
        if (parsed.command === "coms-peers") {
          pi.events.emit("pidash:coms-peers-request", {
            scope: parsed.scope === "all" ? "all" : "project",
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "coms-send") {
          pi.events.emit("pidash:coms-send", {
            requestId: parsed.requestId,
            target: parsed.target,
            project: typeof parsed.project === "string" ? parsed.project : undefined,
            prompt: parsed.prompt,
            steer: parsed.steer === true,
            priority: parsed.priority === true,
          });
        }
        if (parsed.command === "coms-kill") {
          pi.events.emit("pidash:coms-kill", {
            requestId: parsed.requestId,
            name: typeof parsed.name === "string" ? parsed.name : "",
            project: typeof parsed.project === "string" ? parsed.project : undefined,
            scope: parsed.scope === "all" ? "all" : "project",
          });
        }
        if (parsed.command === "coms-revive") {
          pi.events.emit("pidash:coms-revive", {
            requestId: parsed.requestId,
            name: typeof parsed.name === "string" ? parsed.name : "",
            project: typeof parsed.project === "string" ? parsed.project : undefined,
            scope: parsed.scope === "all" ? "all" : "project",
          });
        }
        if (parsed.command === "coms-queue") {
          pi.events.emit("pidash:coms-queue-request", {
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "coms-queue-kill") {
          pi.events.emit("pidash:coms-queue-kill", {
            requestId: parsed.requestId,
            msg_id: typeof parsed.msg_id === "string" ? parsed.msg_id : "",
          });
        }
        if (parsed.command === "memory-status") {
          // Pass the watched session's cwd — memory is per-project, and the
          // browser may be watching a session in a different project than
          // this process's cwd.
          pi.events.emit("pidash:memory-status-request", {
            cwd: client.lastCtx?.cwd || process.cwd(),
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "memory-search") {
          pi.events.emit("pidash:memory-search-request", {
            cwd: client.lastCtx?.cwd || process.cwd(),
            query: typeof parsed.query === "string" ? parsed.query : "",
            category: typeof parsed.category === "string" ? parsed.category : undefined,
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "memory-add") {
          pi.events.emit("pidash:memory-add-request", {
            cwd: client.lastCtx?.cwd || process.cwd(),
            text: typeof parsed.text === "string" ? parsed.text : "",
            category: typeof parsed.category === "string" ? parsed.category : undefined,
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "memory-forget") {
          pi.events.emit("pidash:memory-forget-request", {
            cwd: client.lastCtx?.cwd || process.cwd(),
            query: typeof parsed.query === "string" ? parsed.query : "",
            category: typeof parsed.category === "string" ? parsed.category : undefined,
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }
        if (parsed.command === "memory-dream") {
          pi.events.emit("pidash:memory-dream-request", {
            cwd: client.lastCtx?.cwd || process.cwd(),
            action: parsed.action === "status" ? "status" : "run",
            requestId: typeof parsed.requestId === "string" ? parsed.requestId : undefined,
          });
        }

        // ── #1597: Human Q&A reader parity (qa-list / qa-jump) ──────
        if (parsed.command === "qa-list") {
          const resolveSessionId = (ctx: any): string | null => {
            try {
              const sid = ctx?.sessionManager?.getSessionId?.();
              return typeof sid === "string" && sid ? sid : null;
            } catch {
              return null;
            }
          };
          try {
            await ensureCommandCtx();
            if (lastCmdCtx && !isLiveExtensionCtx(lastCmdCtx)) {
              lastCmdCtx = null;
            }
            const liveLastCtx = isLiveExtensionCtx(client.lastCtx) ? client.lastCtx : null;
            const liveCmdCtx = isLiveExtensionCtx(lastCmdCtx) ? lastCmdCtx : null;
            const readCtx = liveLastCtx ?? liveCmdCtx;
            if (!readCtx) {
              client.send({
                type: "qa-list",
                requestId: parsed.requestId,
                activePairs: [],
                allPairs: [],
                hasOtherBranches: false,
                otherBranchPairCount: 0,
                canNavigateTree: false,
                error: "Session context is unavailable.",
              });
            } else {
              const readSid = resolveSessionId(readCtx);
              const cmdSid = liveCmdCtx ? resolveSessionId(liveCmdCtx) : null;
              const sameSessionCmdCtx =
                liveCmdCtx && (!readSid || !cmdSid || cmdSid === readSid) ? liveCmdCtx : null;
              const navCtx =
                sameSessionCmdCtx && typeof (sameSessionCmdCtx as any).navigateTree === "function"
                  ? sameSessionCmdCtx
                  : typeof (readCtx as any).navigateTree === "function"
                    ? readCtx
                    : null;
              const history = extractQaFromSession(readCtx);
              const canNavigateTree = Boolean(navCtx);
              log.debug("qa-list from browser", {
                active: history.active.pairs.length,
                all: history.allPairs.length,
                canNavigateTree,
              });
              client.send({
                type: "qa-list",
                requestId: parsed.requestId,
                activePairs: history.active.pairs,
                allPairs: history.allPairs,
                hasOtherBranches: history.hasOtherBranches,
                otherBranchPairCount: history.otherBranchPairCount,
                canNavigateTree,
              });
            }
          } catch (err: any) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error("qa-list failed", err);
            client.send({
              type: "qa-list",
              requestId: parsed.requestId,
              activePairs: [],
              allPairs: [],
              hasOtherBranches: false,
              otherBranchPairCount: 0,
              canNavigateTree: false,
              error: `Failed to read Q&A history: ${msg}`,
            });
          }
        }
        if (parsed.command === "qa-jump" && typeof parsed.pairId === "string") {
          const resolveSessionId = (ctx: any): string | null => {
            try {
              const sid = ctx?.sessionManager?.getSessionId?.();
              return typeof sid === "string" && sid ? sid : null;
            } catch {
              return null;
            }
          };
          try {
            await ensureCommandCtx();
            if (lastCmdCtx && !isLiveExtensionCtx(lastCmdCtx)) {
              lastCmdCtx = null;
            }
            const liveLastCtx = isLiveExtensionCtx(client.lastCtx) ? client.lastCtx : null;
            const liveCmdCtx = isLiveExtensionCtx(lastCmdCtx) ? lastCmdCtx : null;
            const readCtx = liveLastCtx ?? liveCmdCtx;
            const readSid = readCtx ? resolveSessionId(readCtx) : null;
            const cmdSid = liveCmdCtx ? resolveSessionId(liveCmdCtx) : null;
            const sameSessionCmdCtx =
              liveCmdCtx && (!readSid || !cmdSid || cmdSid === readSid) ? liveCmdCtx : null;
            const navCtx =
              sameSessionCmdCtx && typeof (sameSessionCmdCtx as any).navigateTree === "function"
                ? sameSessionCmdCtx
                : readCtx && typeof (readCtx as any).navigateTree === "function"
                  ? readCtx
                  : null;

            if (!readCtx) {
              log.warn("qa-jump unavailable — no live session context");
              client.send({
                type: "qa-jump-result",
                requestId: parsed.requestId,
                ok: false,
                reason: "non-command",
                message: "Session context is unavailable.",
              });
            } else {
              const history = extractQaFromSession(readCtx);
              const targetPair = history.allPairs.find((p) => p.id === parsed.pairId);
              if (!targetPair) {
                log.warn("qa-jump pair not found", { pairId: parsed.pairId });
                client.send({
                  type: "qa-jump-result",
                  requestId: parsed.requestId,
                  ok: false,
                  reason: "not-found",
                  message: "Selected Q&A entry was not found in the current session.",
                });
              } else if (!navCtx) {
                log.warn("qa-jump unavailable — no live matching command context");
                client.send({
                  type: "qa-jump-result",
                  requestId: parsed.requestId,
                  ok: false,
                  reason: "non-command",
                  message: "Tree navigation requires an active command context for this session.",
                });
              } else {
                const jumpEpoch = sessionEpoch;
                const result = await jumpToQaPair(navCtx, targetPair);
                const liveAfterCtx = isLiveExtensionCtx(client.lastCtx) ? client.lastCtx : null;
                const afterSid = liveAfterCtx ? resolveSessionId(liveAfterCtx) : null;
                const sessionChanged =
                  client.shuttingDown ||
                  jumpEpoch !== sessionEpoch ||
                  !isLiveExtensionCtx(navCtx) ||
                  (readSid !== null && afterSid !== null && afterSid !== readSid);
                if (sessionChanged) {
                  log.warn("qa-jump completed after session switch", {
                    pairId: parsed.pairId,
                    jumpEpoch,
                    sessionEpoch,
                  });
                  if (!client.shuttingDown) {
                    client.send({
                      type: "qa-jump-result",
                      requestId: parsed.requestId,
                      ok: false,
                      reason: "stale-session",
                      message: "Session changed during tree navigation.",
                    });
                  }
                } else {
                  const message = result.jumped
                    ? `Jumped to "${targetPair.questionPreview}"`
                    : result.reason === "busy"
                      ? "Agent is busy — wait for the current response to finish before jumping."
                      : result.reason === "unfinished-tool-call"
                        ? "Cannot jump: this turn ended with an unfinished tool call."
                        : result.reason === "non-command"
                          ? "Tree navigation requires an active command context for this session."
                          : result.reason === "cancelled"
                            ? "Tree navigation cancelled."
                            : "Tree navigation failed.";
                  client.send({
                    type: "qa-jump-result",
                    requestId: parsed.requestId,
                    ok: result.jumped,
                    cancelled: result.cancelled === true,
                    reason: result.reason,
                    targetId: result.targetId,
                    message,
                  });
                }
              }
            }
          } catch (err: any) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error("qa-jump failed", err);
            client.send({
              type: "qa-jump-result",
              requestId: parsed.requestId,
              ok: false,
              reason: "error",
              message: `Tree navigation failed: ${msg}`,
            });
          }
        }

        // ── #968 part F / #1843: MCP management ─────────────────────
        if (parsed.command === "mcp-list") {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const result = await mcpList(cwd);
          client.send({
            type: "mcp-list",
            ...(typeof parsed.requestId === "string" ? { requestId: parsed.requestId } : {}),
            ...result,
          });
        }
        if (parsed.command === "mcp-reconnect") {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const serverArg = typeof parsed.server === "string" ? parsed.server : "";
          const requestId = typeof parsed.requestId === "string" ? parsed.requestId : undefined;
          const totalTimeoutMs =
            typeof parsed.totalTimeoutMs === "number" && Number.isFinite(parsed.totalTimeoutMs) && parsed.totalTimeoutMs > 0
              ? parsed.totalTimeoutMs
              : undefined;
          const fallbackServer = serverArg.trim() || "all";
          const runReconnect = async () => {
            try {
              const liveCtx = firstLiveExtensionCtx(lastCmdCtx, execCtx, client.lastCtx);
              const result = await runLiveMcpReconnect({
                server: serverArg,
                cwd,
                pi: pi as any,
                ctx: liveCtx,
                ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
              });
              if (result.ok) {
                log.info("mcp-reconnect from client succeeded", { server: result.server });
              } else {
                log.warn("mcp-reconnect from client failed", { server: result.server, output: result.output });
              }
              client.send({
                type: "mcp-op-result",
                op: "reconnect",
                server: result.server,
                ok: result.ok,
                output: result.output,
                ...(requestId ? { requestId } : {}),
              });
            } catch (err: any) {
              const errMsg = err instanceof Error ? err.message : String(err);
              log.warn("mcp-reconnect unexpected failure", { server: fallbackServer, error: errMsg });
              client.send({
                type: "mcp-op-result",
                op: "reconnect",
                server: fallbackServer,
                ok: false,
                output: errMsg || "MCP reconnect failed.",
                ...(requestId ? { requestId } : {}),
              });
            }
          };
          // Serialize reconnects without blocking handleWsMessage for other commands.
          mcpReconnectTail = mcpReconnectTail.then(runReconnect, runReconnect);
        }
        if (parsed.command === "mcp-login" && parsed.server) {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const server = String(parsed.server).trim();
          const requestId = typeof parsed.requestId === "string" ? parsed.requestId : undefined;
          try {
            const out = await runMcp(["login", server], cwd, 180000);
            log.info("mcp-login from browser", { server });
            client.send({ type: "mcp-op-result", op: "login", server, ok: true, output: out, ...(requestId ? { requestId } : {}) });
          } catch (e: any) {
            log.warn(`mcp-login error: ${e?.message}`);
            client.send({ type: "mcp-op-result", op: "login", server, ok: false, output: String(e?.stderr || e?.message || e), ...(requestId ? { requestId } : {}) });
          }
        }
        if (parsed.command === "mcp-logout" && parsed.server) {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const server = String(parsed.server).trim();
          const requestId = typeof parsed.requestId === "string" ? parsed.requestId : undefined;
          try {
            const out = await runMcp(["logout", server], cwd);
            log.info("mcp-logout from browser", { server });
            client.send({ type: "mcp-op-result", op: "logout", server, ok: true, output: out, ...(requestId ? { requestId } : {}) });
          } catch (e: any) {
            log.warn(`mcp-logout error: ${e?.message}`);
            client.send({ type: "mcp-op-result", op: "logout", server, ok: false, output: String(e?.stderr || e?.message || e), ...(requestId ? { requestId } : {}) });
          }
        }

        // ── #968 part G: settings page ──────────────────────────────
        if (parsed.command === "settings-get") {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const payload = buildSettingsPayload(
            cwd,
            parsed.scope,
            extractAvailableModelsForSettings(client.lastCtx?.modelRegistry),
            extractAvailableDecisionModelsForSettings(client.lastCtx?.modelRegistry),
          );
          client.send({
            type: "settings-data",
            ...(typeof parsed.refreshReason === "string" ? { refreshReason: parsed.refreshReason } : {}),
            ...payload,
          });
        }
        if (parsed.command === "settings-set" && parsed.key) {
          const cwd = client.lastCtx?.cwd || process.cwd();
          const auth = authorizePidashBrowserSettingsMutation({
            proofToken: parsed._settingsAuth,
            binding: buildSettingsRpcTargetBinding(getActiveSessionId(), parsed.scope, parsed.key),
            ctx: client.lastCtx,
            source: "pidash-browser-ui",
            secret: attachedSharedHubClient?.getSettingsSecret?.(),
          });
          if (!auth.ok) {
            log.warn("pidash_browser_settings_set_forbidden", {
              scope: parsed.scope,
              key: parsed.key,
              error: auth.error,
            });
            client.send({ type: "settings-error", scope: parsed.scope, key: parsed.key, error: auth.error });
          } else {
            const result = applySetting(
              cwd,
              parsed.scope,
              String(parsed.key),
              "value" in parsed ? parsed.value : null,
              {
                proof: auth.proof,
                ...("pairedValue" in parsed ? { pairedValue: parsed.pairedValue } : {}),
              },
            );
            if (result.ok) {
              try { pi.events.emit("orchestrator:settings-changed", { key: String(parsed.key), cwd }); } catch {}
              const pairedKey = result.clearedPairedKey ?? result.updatedPairedKey;
              if (pairedKey) {
                try { pi.events.emit("orchestrator:settings-changed", { key: pairedKey, cwd }); } catch {}
              }
              // Broadcast fresh state to EVERY connected browser — settings
              // files are shared across sessions (same project / global scope),
              // so browsers watching other sessions must not keep stale values
              // (Qodo R3). The daemon fans settings-broadcast out to all.
              const payload = buildSettingsPayload(
                cwd,
                parsed.scope,
                extractAvailableModelsForSettings(client.lastCtx?.modelRegistry),
                extractAvailableDecisionModelsForSettings(client.lastCtx?.modelRegistry),
              );
              // sourceCwd lets browsers watching OTHER projects ignore a
              // project-scoped broadcast that isn't theirs (Qodo R4)
              client.send({ type: "settings-broadcast", payload: { type: "settings-data", sourceCwd: cwd, ...payload } });
            } else {
              client.send({ type: "settings-error", scope: parsed.scope, key: parsed.key, error: result.error });
            }
          }
        }

        if (parsed.command === "list-commands") {
          try {
            // Other extensions' commands need the terminal; PiDash can only run the registered ones.
            const cmds = listPiCommands().filter((c) => c.source !== "extension" || commandHandlerRegistry.has(c.name.toLowerCase()));
            const list = cmds.map((c: any) => ({ name: c.name, description: c.description || "" }));
            client.send({ type: "commands-list", commands: list });
          } catch (e: any) { log.debug(`list-commands error: ${e.message}`); }
        }

        // ── #1427: Worktrees panel operations ──────────────────────
        if (parsed.command === "worktrees-list") {
          const startEpoch = sessionEpoch;
          const cwd = client.lastCtx?.cwd || process.cwd();
          const payload = await loadWorktreesPayload(cwd, {
            forceRefresh: parsed.forceRefresh !== false,
            forceRefreshPrs: parsed.forceRefreshPrs === true,
            includePrs: parsed.includePrs !== false,
          });
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          client.send({
            type: "worktrees-list",
            requestId: parsed.requestId,
            sourceSessionId: getActiveSessionId(),
            ...payload,
          });
          if (!payload.error) {
            lastWorktreeDirtyScanAt = Date.now();
            publishWorktreeSummary(
              {
                worktreeCount: payload.linkedCount,
                worktreeDirtyCount: payload.dirtyCount,
                inLinkedWorktree: payload.inLinkedWorktree,
              },
              startEpoch,
            );
          }
        }
        if (parsed.command === "worktrees-detail") {
          const startEpoch = sessionEpoch;
          const cwd = client.lastCtx?.cwd || process.cwd();
          const detail = await loadWorktreeDetailPayload(cwd, parsed.path);
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          client.send({
            type: "worktrees-detail",
            requestId: parsed.requestId,
            ...detail,
          });
        }
        if (parsed.command === "worktrees-prune") {
          const startEpoch = sessionEpoch;
          const cwd = client.lastCtx?.cwd || process.cwd();
          const result = await pruneWorktreesOp(cwd, {
            onWorktreesChanged: () => { pi.events.emit("orchestrator:worktrees-changed", { source: "pidash" }); },
          });
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          client.send({ type: "worktrees-op-result", requestId: parsed.requestId, ...result });
          const payload = await loadWorktreesPayload(cwd, { forceRefresh: true });
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          if (!payload.error) {
            lastWorktreeDirtyScanAt = Date.now();
            publishWorktreeSummary(
              {
                worktreeCount: payload.linkedCount,
                worktreeDirtyCount: payload.dirtyCount,
                inLinkedWorktree: payload.inLinkedWorktree,
              },
              startEpoch,
            );
          }
          client.send({
            type: "worktrees-broadcast",
            repoRoot: payload.repoRoot,
            sourceSessionId: getActiveSessionId(),
          });
        }
        if (parsed.command === "worktrees-remove") {
          const startEpoch = sessionEpoch;
          const cwd = client.lastCtx?.cwd || process.cwd();
          const targetPaths = parsed.paths !== undefined ? parsed.paths : parsed.path;
          const force = parsed.force === true;
          let expectedByPath: Record<string, { head?: string; branch?: string | null }> | undefined;
          if (parsed.expectedByPath && typeof parsed.expectedByPath === "object" && !Array.isArray(parsed.expectedByPath)) {
            expectedByPath = {};
            for (const [wtPath, info] of Object.entries(parsed.expectedByPath as Record<string, unknown>)) {
              if (!info || typeof info !== "object" || Array.isArray(info)) continue;
              const rec = info as Record<string, unknown>;
              const entry: { head?: string; branch?: string | null } = {};
              if (typeof rec.head === "string") entry.head = rec.head;
              if (typeof rec.branch === "string" || rec.branch === null) entry.branch = rec.branch;
              if (entry.head !== undefined || entry.branch !== undefined) {
                expectedByPath[wtPath] = entry;
              }
            }
          }
          const result = await removeWorktreesOp(
            cwd,
            targetPaths,
            {
              onWorktreesChanged: () => { pi.events.emit("orchestrator:worktrees-changed", { source: "pidash" }); },
            },
            { force, ...(expectedByPath ? { expectedByPath } : {}) },
          );
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          client.send({ type: "worktrees-op-result", requestId: parsed.requestId, ...result });
          const payload = await loadWorktreesPayload(cwd, { forceRefresh: true });
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          if (!payload.error) {
            lastWorktreeDirtyScanAt = Date.now();
            publishWorktreeSummary(
              {
                worktreeCount: payload.linkedCount,
                worktreeDirtyCount: payload.dirtyCount,
                inLinkedWorktree: payload.inLinkedWorktree,
              },
              startEpoch,
            );
          }
          client.send({
            type: "worktrees-broadcast",
            repoRoot: payload.repoRoot,
            sourceSessionId: getActiveSessionId(),
          });
        }

      }
    } catch (e: any) { log.debug(`message handler error: ${e.message}`); }
  }

  // ── Shared daemon client adapter ───────────────────────────────────

  const updatePidashFooterStatus = (ctx: any, port: number): void => {
    if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) return;
    try {
      const link = hyperlink("pi-dash", getPidashDisplayUrl(port, ctx));
      ctx.ui.setStatus("9-pidash", ctx.ui.theme.fg("accent", link));
      setSlotTooltip("pidash", (theme, termRows, termCols) => {
        const bind = getPidashBind(ctx);
        return buildDaemonQrTooltip({
          service: "pi-dash",
          port,
          bind,
          termRows,
          termCols,
          theme,
        });
      });
    } catch {
      /* stale ctx */
    }
  };
  /** The page of a remote hub refuses host names, so the link needs its address. */
  const linkRemotePidashByAddress = async (ctx: any): Promise<void> => {
    const hub = isRemoteHubMode(getPidashCwd(ctx)) ? resolveRemoteHubHttpTarget(getRemoteHubConfig(getPidashCwd(ctx))?.url ?? "") : null;
    if (!hub || hub.secure || isNodeTest || !ctx?.hasUI) return;
    const before = knownHubAddress(hub.host);
    if ((await resolveHubAddress(hub.host)) !== before && client.connected) updatePidashFooterStatus(ctx, getPidashPort(ctx));
  };

  let unsubSettingsWatch: (() => void) | null = null;
  let unsubWsClientReady: (() => void) | null = null;

  const client = createDaemonClient<{ git: GitStatus | null; worktrees: WorktreeSummary | null }>(pi, {
    name: "pidash",
    settingKey: "pidash_enable",
    statusKey: "9-pidash",
    log,
    getPort: (ctx) => (isNodeTest ? getPiWsPort(ctx) : getPidashPort(ctx)),
    getHost: (ctx) => (isNodeTest ? getPiWsHost(ctx) : getPidashHost(ctx)),
    getBind: (ctx) => getPidashBind(ctx),
    getDisplayUrl: (port, ctx) => getPidashDisplayUrl(port, ctx),
    isEnabled: (ctx) => isPidashEnabled(ctx),
    isRemoteHubMode: (ctx) => isRemoteHubMode(ctx?.cwd || process.cwd()),
    allowRemoteHubConnect: true,
    unrefSocket: isSubagentChild,
    startFailureHint: " — check ~/.pi/pidash-server.log",
    ...(isNodeTest ? {} : { stoppedMarker: stoppedMarkerFile(path.join(os.homedir(), ".pi", "run", "pidash.stopped")) }),
    strictCommandUsage: true,
    wsPath: "/ws/peer",
    formatOutbound: encodeRuntimeFrame,
    getWsTarget: (ctx) => {
      const token = getPiWsToken(ctx);
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      const explicitTarget = resolveExplicitWsHubTarget(ctx);
      if (explicitTarget) {
        return { url: explicitTarget.url, ...(headers ? { headers } : {}) };
      }
      return {
        host: getPiWsHost(ctx),
        port: getPiWsPort(ctx),
        path: "/ws/peer",
        ...(headers ? { headers } : {}),
      };
    },
    reconnectPollIntervalMs: opts.reconnectPollIntervalMs,
    restartWaitMs: opts.restartWaitMs,
    probeHealth: opts.probeHealthFn,
    waitReady: opts.waitReadyFn,
    createWebSocket:
      opts.createWebSocketFn ??
      ((url: string, wsOpts?: Record<string, unknown>) => {
        const activeCtx = client.lastCtx ?? execCtx;
        const bridgeKey = resolveBridgeSessionKey(activeCtx);
        const canUseSharedHub = !opts.wsHubUrl && !opts.port;
        const livePublished = canUseSharedHub ? publishedWsHubClient(bridgeKey) : null;
        const shared =
          (attachedSharedHubClient && (!livePublished || attachedSharedHubClient === livePublished)
            ? attachedSharedHubClient
            : null) ?? livePublished;
        if (shared) {
          attachedSharedHubClient = shared;
          return createSharedWsHubSocketAdapter(shared, async (inner) => {
            await handleWsMessage(Buffer.from(JSON.stringify(inner), "utf8"));
          });
        }
        if (canUseSharedHub && hasPublishedWsHubClientProvider(bridgeKey)) {
          return createDeferredSharedWsHubSocketAdapter(
            () => waitForPublishedWsHubClient(bridgeKey, 12_000, activeCtx),
            (resolved) => {
              attachedSharedHubClient = resolved;
            },
            async (inner) => {
              await handleWsMessage(Buffer.from(JSON.stringify(inner), "utf8"));
            },
          );
        }
        const WebSocket = _pidashRequire("ws");
        return wsOpts ? new WebSocket(url, wsOpts) : new WebSocket(url);
      }),
    shouldConnectCtx: (ctx) => isPidashEnabled(ctx) && canConnectCtx(ctx),
    // Only interactive TUI sessions targeting the local host auto-spawn pidash-server; supervised
    // COMS RPC peers, live subagent children (#1610), containerized peers (`PI_COMS_CONTAINER_NAME`,
    // `PI_WS_HOST=...`, or `PI_PIDASH_HOST=...`), remote-hub sessions (`PI_WS_REMOTE_URL`), and
    // `node:test` runs (#1653) never auto-spawn locally.
    shouldAutoSpawn: (ctx) =>
      (!isNodeTest || Boolean(opts.probeHealthDetailsFn)) &&
      !isSubagentChild &&
      !isContainerizedPeer &&
      !isRemoteHubMode(ctx?.cwd || process.cwd()) &&
      isPidashEnabled(ctx) &&
      ctx?.mode === "tui" &&
      (!hasExplicitHostEnv || isLocalDaemonHost(getPidashHost(ctx))),

    async findRunningPort(ctx) {
      // Non-TUI / subagent / containerized / remote-hub / test callers connect directly to
      // pi-ws-server /ws/peer without requiring a local pidash-server (19190) to be up.
      const remoteHubMode = isRemoteHubMode(ctx?.cwd || process.cwd());
      const probeHubDirectly =
        remoteHubMode ||
        (isNodeTest && !opts.probeHealthDetailsFn) ||
        isSubagentChild ||
        isContainerizedPeer ||
        ctx?.mode !== "tui";
      if (probeHubDirectly) {
        const bridgeKey = resolveBridgeSessionKey(ctx);
        if (
          !opts.createWebSocketFn &&
          !opts.wsHubUrl &&
          (publishedWsHubClient(bridgeKey) || hasPublishedWsHubClientProvider(bridgeKey))
        ) {
          return getPiWsPort(ctx);
        }
        let wsPort = getPiWsPort(ctx);
        let wsHost = getPiWsHost(ctx);
        let wsSecure = false;
        if (remoteHubMode) {
          const explicitTarget = resolveExplicitWsHubTarget(ctx);
          if (explicitTarget) {
            wsHost = explicitTarget.host;
            wsPort = explicitTarget.port;
            wsSecure = explicitTarget.secure;
          }
        }
        const ok = opts.probeHealthFn
          ? await opts.probeHealthFn(wsPort)
          : await checkHealth(wsPort, wsHost, isSubagentChild || remoteHubMode, wsSecure);
        return ok ? wsPort : null;
      }
      const uiPort = getPidashPort(ctx);
      const uiHost = getPidashHost(ctx);
      const configuredBind = getPidashBind(ctx);
      const probeUiHealth = async (): Promise<{ running: boolean; bind: string | null }> => {
        if (opts.probeHealthDetailsFn) {
          return opts.probeHealthDetailsFn(uiPort, uiHost);
        }
        if (opts.probeHealthFn) {
          return { running: await opts.probeHealthFn(uiPort), bind: null };
        }
        return await new Promise<{ running: boolean; bind: string | null }>((resolve) => {
          let settled = false;
          const finish = (val: { running: boolean; bind: string | null }) => {
            if (settled) return;
            settled = true;
            resolve(val);
          };
          const req = http.request(
            { hostname: uiHost, port: uiPort, path: "/api/health", timeout: 2000 },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                if (body.length < 16_384) body += chunk;
              });
              res.on("end", () => {
                const parsed = parseHealth(body);
                let bind: string | null = null;
                try {
                  const data = JSON.parse(body);
                  if (typeof data?.bind === "string" && data.bind.trim()) {
                    bind = data.bind.trim();
                  }
                } catch {}
                finish({ running: parsed.running, bind });
              });
            },
          );
          req.on("error", () => finish({ running: false, bind: null }));
          req.on("timeout", () => {
            req.destroy();
            finish({ running: false, bind: null });
          });
          req.end();
        });
      };
      const uiHealth = await probeUiHealth();
      if (!uiHealth.running) return null;
      const runningBind = parseBindAddress(uiHealth.bind);
      if (runningBind && runningBind !== configuredBind) {
        log.info("pidash_bind_mismatch_restart", {
          port: uiPort,
          runningBind,
          configuredBind,
        });
        stopPidashDaemon();
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
          const stillUp = await probeUiHealth();
          if (!stillUp.running) break;
        }
        return null;
      }
      // Ensure pi-ws-server is also up before connecting /ws/peer
      const wsPort = getPiWsPort(ctx);
      const wsHost = getPiWsHost(ctx);
      if (!opts.spawnDaemonFn && !(await checkHealth(wsPort, wsHost, false))) {
        if (isPiWsStopMarkerPresent()) {
          log.debug("pidash_pi_ws_spawn_skipped_stop_marker", { phase: "detect", port: wsPort });
        } else {
          const wsBind = getPiWsBind(ctx);
          spawnDaemonGeneric({
            serverScript: "pi-ws-server.ts",
            logFile: path.join(os.homedir(), ".pi", "logs", "pi-ws-server", "daemon.log"),
            env: { PI_WS_PORT: String(wsPort), PI_WS_BIND: wsBind },
            log: debugLog,
          });
          await waitForDaemon(wsPort, 10, debugLog, (p) => checkHealth(p, wsHost, false));
        }
      }
      return uiPort;
    },

    async spawn(ctx) {
      const freshPort = getPidashPort(ctx);
      const freshBind = getPidashBind(ctx);
      const wsPort = getPiWsPort(ctx);
      const wsBind = getPiWsBind(ctx);
      const wsHost = resolveLocalProbeHost(wsBind);
      if (!opts.spawnDaemonFn && !(await checkHealth(wsPort, wsHost, false))) {
        if (isPiWsStopMarkerPresent()) {
          log.debug("pidash_pi_ws_spawn_skipped_stop_marker", { phase: "spawn", port: wsPort });
        } else {
          spawnDaemonGeneric({
            serverScript: "pi-ws-server.ts",
            logFile: path.join(os.homedir(), ".pi", "logs", "pi-ws-server", "daemon.log"),
            env: { PI_WS_PORT: String(wsPort), PI_WS_BIND: wsBind },
            log: debugLog,
          });
          await waitForDaemon(wsPort, 10, debugLog, (p) => checkHealth(p, wsHost, false));
        }
      }
      if (opts.spawnDaemonFn) {
        spawnPidashDaemon(freshPort, freshBind);
      } else {
        spawnDaemon(freshPort, freshBind, {
          PI_WS_PORT: String(wsPort),
          PI_WS_BIND: wsBind,
        });
      }
      return freshPort;
    },

    getStartupTimeoutSeconds() {
      // jiti cold compilation can take 30+ seconds on first run
      return 60;
    },

    async beforeOpen(ctx) {
      const startEpoch = sessionEpoch;
      const bridgeKey = resolveBridgeSessionKey(ctx);
      if (!opts.createWebSocketFn && !opts.wsHubUrl && !opts.port) {
        attachedSharedHubClient = await waitForPublishedWsHubClient(bridgeKey, 12_000, ctx);
        if (!attachedSharedHubClient && hasPublishedWsHubClientProvider(bridgeKey)) {
          log.debug("pidash_deferred_until_shared_ws_hub_ready", { bridgeKey });
          return { abort: true };
        }
      } else {
        attachedSharedHubClient = null;
      }
      const policy = getPeriodicStatusPolicy(ctx, registrationEnv, {
        tuiIntervalMs: periodicStatusTickMs,
        rpcIntervalMs: rpcStatusIntervalMs,
      });
      const sharedCacheTtlMs = Math.max(0, Math.floor(policy.intervalMs / 2));
      const [git, worktrees] = await Promise.all([
        policy.pollWorktrees
          ? fetchGitStatus(ctx.cwd)
          : getSharedPeerGitStatus(ctx.cwd, sharedCacheTtlMs, fetchGitStatus),
        policy.pollWorktrees
          ? fetchWorktreeSummary(ctx.cwd, { includeDirty: policy.includeInitialWorktreeDirty })
          : Promise.resolve(null),
      ]);
      if (startEpoch !== sessionEpoch) return { abort: true };
      if (worktrees !== null) {
        lastWorktreeDirtyScanAt = Date.now();
      }
      return { data: { git, worktrees } };
    },

    onOpen(wsClient, ctx, _port, initial) {
      if (isSubagentChild) {
        // Never allow the optional PiDash watch socket to keep a print/json subagent process alive on exit.
        try { (wsClient as any)?._socket?.unref?.(); } catch {}
      }
      const thisConnectionGeneration = ++connectionGeneration;
      const resolvedGit = initial?.git ?? { branch: "", dirty: false, changes: 0 };
      const initialWorktrees = initial?.worktrees ?? null;
      lastGitStatus = resolvedGit;
      lastWorktreeSummary = initialWorktrees;
      lastStatusPollAt = Date.now();
      gitStatusScanSeq++;
      const regWorktrees = initialWorktrees ?? { worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false };
      const m = ctx.model;
      let thinking = "medium";
      try {
        thinking = (pi as any).getThinkingLevel?.() || "medium";
      } catch (e: any) { log.debug(`getThinkingLevel failed: session=${sessionId} error=${e?.message || e}`); }
      const stringFlag = (flag: string): string | undefined => {
        const val = (pi as any).getFlag?.(flag);
        return typeof val === "string" && val.length > 0 ? val : undefined;
      };
      const subagentChild = isSubagentChildCtx(ctx, registrationEnv);
      const comsIdentity = subagentChild
        ? { comsName: undefined, comsPurpose: undefined, comsProject: undefined }
        : resolveComsRegistrationIdentity({
            comsIdentityKnown,
            comsIdentityName,
            comsIdentityPurpose,
            comsIdentityProject,
            comsFlag: (pi as any).getFlag?.("coms"),
            cnameFlag: stringFlag("cname"),
            purposeFlag: stringFlag("purpose"),
            projectFlag: stringFlag("project"),
            env: registrationEnv,
          });
      const supervisedPeer = !subagentChild && isSupervisedRpcPeerCtx(ctx, registrationEnv);
      const containerName = !subagentChild
        ? ((registrationEnv.PI_COMS_CONTAINER_NAME || "").trim() || undefined)
        : undefined;
      const subagentAgent = subagentChild
        ? ((registrationEnv.PI_AGENT_NAME || "").trim() || undefined)
        : undefined;
      const subagentName = subagentChild
        ? ((registrationEnv.PI_SUBAGENT_NAME || "").trim() || undefined)
        : undefined;
      const parentPiSessionId = subagentChild
        ? ((registrationEnv.__PI_PARENT_SESSION_ID || "").trim() || undefined)
        : undefined;
      const parentSessionId = subagentChild
        ? ((registrationEnv.PI_PIDASH_PARENT_SESSION_ID || "").trim() || undefined)
        : supervisedPeer
          ? ((registrationEnv.PI_COMS_PARENT_SESSION_ID || "").trim() || undefined)
          : undefined;
      const projectRoot = resolvePidashProjectRoot(ctx.cwd, registrationEnv, subagentChild);
      const rawProjectSlug = subagentChild
        ? ((registrationEnv.PI_PIDASH_PROJECT || registrationEnv.PI_PEER_PROJECT || "").trim() || undefined)
        : undefined;
      const projectSlug =
        rawProjectSlug && (!projectRoot || pathMatchesSlug(projectRoot, rawProjectSlug))
          ? rawProjectSlug
          : undefined;
      const currentSessionFile = ctx.sessionManager?.getSessionFile?.() || ctx.sessionFile || "";
      const initialUsage = readSessionUsage(ctx);
      lastSessionUsageTotals = initialUsage.sessionUsageTotals;
      lastLatestTokens = initialUsage.latestTokens;
      lastUsageCacheKey = initialUsage.cacheKey;
      // 1. Register this peer session on pi-ws-server (/ws/peer) before emitting runtime frames.
      const activeSessionId = getActiveSessionId();
      const activePeerSessionId = getActivePeerSessionId();
      const effectiveHelloParentSessionId = parentSessionId || parentPiSessionId;
      const helloFrame = JSON.stringify({
        type: "hello",
        protocolVersion: WS_HUB_PROTOCOL_VERSION,
        sessionId: activePeerSessionId,
        project: path.basename(projectRoot || ctx.cwd) || "pi",
        cwd: ctx.cwd,
        ...(comsIdentity.comsName ? { cname: comsIdentity.comsName } : {}),
        ...(comsIdentity.comsPurpose ? { purpose: comsIdentity.comsPurpose } : {}),
        machine: os.hostname(),
        backend: isContainer() || Boolean(containerName) ? "podman" : "native",
        supervised: supervisedPeer,
        pid: process.pid,
        ...(resolvedGit.branch ? { branch: resolvedGit.branch } : {}),
        ...(m?.id || m?.name ? { model: m?.id || m?.name } : {}),
        ...(subagentChild ? { subagentChild: true } : {}),
        ...(subagentChild && effectiveHelloParentSessionId ? { parentSessionId: effectiveHelloParentSessionId } : {}),
        ...(subagentAgent ? { subagentAgent } : {}),
        ...(subagentName ? { subagentName } : {}),
        capabilities: ["runtime"],
      });
      wsClient.send(helloFrame);

      const regObj = {
        type: "register",
        pid: process.pid,
        sessionId: activeSessionId,
        piSessionId: ctx.sessionManager?.getSessionId?.() || null,
        connectionGeneration: thisConnectionGeneration,
        cwd: ctx.cwd,
        branch: resolvedGit.branch,
        gitDirty: resolvedGit.dirty,
        gitChanges: resolvedGit.changes,
        worktreeCount: regWorktrees.worktreeCount,
        worktreeDirtyCount: regWorktrees.worktreeDirtyCount,
        inLinkedWorktree: regWorktrees.inLinkedWorktree,
        container: isContainer() || Boolean(containerName),
        ...(containerName ? { containerName } : {}),
        model: m?.name || m?.id || "",
        reasoning: m?.reasoning === true,
        supportsImages: supportsImagesFor(m),
        contextWindow: m?.contextWindow || 0,
        startedAt: new Date().toISOString(),
        activity,
        activitySequence,
        activityBeforePrompt: activityBeforePrompt || undefined,
        streaming: isStreaming,
        sessionFile: currentSessionFile,
        thinkingLevel: thinking,
        statuspagePort,
        statuspageSlug,
        name: subagentChild ? (subagentName || subagentAgent || undefined) : ((pi as any).getSessionName?.() || undefined),
        comsName: comsIdentity.comsName,
        comsPurpose: comsIdentity.comsPurpose,
        comsProject: comsIdentity.comsProject,
        ...(supervisedPeer ? { supervisedPeer: true } : {}),
        ...(subagentChild ? { subagentChild: true } : {}),
        ...(subagentAgent ? { subagentAgent } : {}),
        ...(subagentName ? { subagentName } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(parentPiSessionId ? { parentPiSessionId } : {}),
        ...(projectRoot ? { projectRoot } : {}),
        ...(projectSlug ? { projectSlug } : {}),
        trailTokenSavings,
        ...(decisionModelStats ? { decisionModelStats } : {}),
        sessionCostUsd: initialUsage.sessionCostUsd,
        sessionUsageTotals: initialUsage.sessionUsageTotals,
        ...(initialUsage.latestTokens ? { tokens: initialUsage.latestTokens } : {}),
        afkActive,
        ...(afkActive && afkReason ? { afkReason } : {}),
        ...(afkActive && afkScope ? { afkScope } : {}),
        ...(afkActive && afkActivatedAt !== undefined ? { afkActivatedAt } : {}),
      };
      log.debug("sending runtime register", { sessionId: activeSessionId, peerSessionId: activePeerSessionId });
      sendRuntimeFrame(wsClient, regObj);

      // Always load history from session file (source of truth)
      const runtimeWsShim = { send: (ev: string) => sendRuntimeFrame(wsClient, ev) };
      replaySessionHistory(runtimeWsShim, ctx, (ev: string) => {
        sendRuntimeFrame(wsClient, ev);
      });

      // Re-send still-open interactive prompts after replay_complete so the daemon
      // records them as live (not replaying) and restores active browser dialogs.
      const pendingUi = snapshotPendingUiRequests(pendingUiStore);
      if (pendingUi.length > 0) {
        log.debug("resending pending UI requests after replay_complete", { count: pendingUi.length });
        for (const rawReq of pendingUi) {
          try { sendRuntimeFrame(wsClient, rawReq); } catch {}
        }
      }

      // Replay live async + sync subagent status after reconnect so running sync children
      // stay visible on /api/agents even when no new status event fires.
      const prevAsyncStatus = lastAsyncStatus;
      try { pi.events.emit("pidash:request-async-status", {}); } catch {}
      if (lastAsyncStatus && lastAsyncStatus === prevAsyncStatus) {
        try { sendRuntimeFrame(wsClient, { type: "async-status", ...lastAsyncStatus }); } catch {}
      }
      if (lastCronStatus) {
        try { sendRuntimeFrame(wsClient, { type: "cron-status", ...lastCronStatus }); } catch {}
      }

      updatePidashFooterStatus(ctx, getPidashPort(ctx));
      void linkRemotePidashByAddress(ctx);
    },

    async onMessage(data, wsClient) {
      const raw = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      const hubMsg = parseWsHubMessage(raw);
      if (hubMsg) {
        if (hubMsg.type === "ping") {
          try { wsClient.send(JSON.stringify({ type: "pong", ts: hubMsg.ts })); } catch {}
          return;
        }
        if (hubMsg.type === "pong" || hubMsg.type === "welcome") {
          return;
        }
        if (hubMsg.type === "rpc.request") {
          if (hubMsg.domain === "runtime" && hubMsg.method === "peer.message") {
            const inner = hubMsg.params?.message;
            try {
              if (inner && typeof inner === "object") {
                await handleWsMessage(Buffer.from(JSON.stringify(inner), "utf8"));
              }
              wsClient.send(JSON.stringify({
                type: "rpc.response",
                msgId: hubMsg.msgId,
                ok: true,
                result: { ok: true },
              }));
            } catch (err: any) {
              wsClient.send(JSON.stringify({
                type: "rpc.response",
                msgId: hubMsg.msgId,
                ok: false,
                error: { code: "rpc_error", message: err?.message ?? String(err) },
              }));
            }
            return;
          }
          wsClient.send(JSON.stringify({
            type: "rpc.response",
            msgId: hubMsg.msgId,
            ok: false,
            error: { code: "method_not_found", message: `Unsupported peer RPC ${hubMsg.domain}.${hubMsg.method}` },
          }));
          return;
        }
        return;
      }
      return handleWsMessage(data);
    },

    onDisconnect() {
      attachedSharedHubClient = null;
      lastGitStatus = null;
      lastWorktreeSummary = null;
      lastWorktreeDirtyScanAt = 0;
      lastStatusPollAt = 0;
      lastSessionUsageTotals = null;
      lastUsageCacheKey = null;
      gitStatusScanSeq++;
    },

    onBeforeShutdown(event, activeWs, isConnected) {
      if (unsubSettingsWatch) {
        unsubSettingsWatch();
        unsubSettingsWatch = null;
      }
      if (unsubWsClientReady) {
        try { unsubWsClientReady(); } catch {}
        unsubWsClientReady = null;
      }
      clearSlotTooltip("pidash");
      const cleared = clearPendingUiRequests(pendingUiStore);
      if (cleared > 0) log.debug("cleared pending UI requests on session_shutdown", { count: cleared });
      if (activeWs && isConnected) {
        try {
          sendRuntimeFrame(activeWs, {
            type: "session_shutdown",
            reason: (event as any)?.reason,
            targetSessionFile: (event as any)?.targetSessionFile,
          });
        } catch {}
      }
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
      }
    },

    beforeCommand(args, ctx) {
      lastCmdCtx = ctx;
      if (args.trim() === COMMAND_CTX_ARG) {
        captureCmdCtx?.(ctx);
        return false;
      }
      // Guard: pidash daemon connections only in TUI mode
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("pidash is only available in TUI mode.", "info");
        return false;
      }
      execCtx = ctx;
    },

    stopDaemon() {
      clearSlotTooltip("pidash");
      stopPidashDaemon();
    },
  });

  unsubSettingsWatch = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pidash_bind", "pi_ws_bind", "pidash_port", "pidash_enable", "pi_ws_port"]),
    async ({ keys, cwd }) => {
      const ctx = client.lastCtx ?? execCtx;
      if (isHeadlessChildSession(registrationEnv) || (ctx != null && !hasInteractiveTui(ctx, registrationEnv))) return;
      clearSettingsCache();
      const effectiveCtx = ctx ?? { cwd, hasUI: false, mode: "tui" };
      // These settings configure the local daemon; "restart" here would drop the hub connection.
      if (isRemoteHubMode(getPidashCwd(effectiveCtx))) return;

      if (!isPidashEnabled(effectiveCtx)) {
        await client.executeAction("stop", effectiveCtx, { fromSettings: true });
        if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
          ctx.ui.notify("pidash disabled and stopped.", "info");
        }
        return;
      }

      const nextBind = getPidashBind(effectiveCtx);
      const nextPort = getPidashPort(effectiveCtx);
      const needsRestart =
        keys.has("pidash_bind") ||
        keys.has("pi_ws_bind") ||
        keys.has("pidash_port") ||
        keys.has("pi_ws_port");
      const res = await client.executeAction(needsRestart ? "restart" : "start", effectiveCtx, { fromSettings: true });
      if (res.ok && res.running) updatePidashFooterStatus(ctx, res.port ?? nextPort);
      if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
        const effectivePort = res.port ?? nextPort;
        const displayHost = nextBind.includes(":") ? `[${nextBind}]` : nextBind;
        const displayUrl = getPidashDisplayUrl(effectivePort, effectiveCtx);
        ctx.ui.notify(
          res.ok
            ? (needsRestart && res.running
              ? `pidash rebound to ${displayHost}:${effectivePort} (${displayUrl})`
              : res.text)
            : res.text,
          res.ok ? "info" : "warning",
        );
      }
    },
    {
      debounceMs: opts.settingsDebounceMs,
      isDisposed: () => client.shuttingDown,
      getCtx: () => client.lastCtx ?? execCtx,
      env: registrationEnv,
    },
  );

  // Re-attach immediately if ws-hub publishes or replaces its shared client (e.g. /pi-ws restart).
  const rawUnsubWsClientReady = pi.events.on("ws-hub:client-ready", (data: unknown) => {
    if (client.shuttingDown) return;
    const payload = data as { client?: WsHubClient | null; sessionKey?: string } | undefined;
    const ctx = client.lastCtx ?? execCtx;
    const bridgeKey = ctx ? resolveBridgeSessionKey(ctx) : DEFAULT_BRIDGE_SESSION_KEY;
    if (
      typeof payload?.sessionKey === "string" &&
      payload.sessionKey &&
      bridgeKey !== DEFAULT_BRIDGE_SESSION_KEY &&
      payload.sessionKey !== DEFAULT_BRIDGE_SESSION_KEY &&
      payload.sessionKey !== bridgeKey
    ) {
      return;
    }
    const nextClient = payload?.client ?? null;
    if (client.connected) {
      if (!attachedSharedHubClient || !nextClient || attachedSharedHubClient === nextClient) {
        return;
      }
      attachedSharedHubClient = null;
      client.disconnect();
    } else if (attachedSharedHubClient && nextClient && attachedSharedHubClient !== nextClient) {
      attachedSharedHubClient = null;
    }
    if (ctx && isLiveExtensionCtx(ctx) && isPidashEnabled(ctx) && canConnectCtx(ctx)) {
      void client.connect(ctx);
    }
  });
  unsubWsClientReady = typeof rawUnsubWsClientReady === "function" ? rawUnsubWsClientReady : null;

  // ── forward() helper ──────────────────────────────────────────────

  // Forward events to daemon
  function forward(type: string) {
    pi.on(type as any, (event: any, ctx: any) => {
      if (client.shuttingDown) return;
      client.setLastCtx(ctx);
      const timestamp = Date.now();
      let payload: any = type === "turn_end"
        ? projectTurnEndEvent(event, timestamp)
        : { type, ...event, timestamp };
      // Per-token updates would log one line each.
      if (type !== "message_update" && type !== "tool_execution_update") log.debug("forwarding event", { type });
      if (["agent_start", "agent_end", "agent_settled", "ui_prompt_start", "ui_prompt_end"].includes(type)) {
        payload.activitySequence = ++activitySequence;
        if (type === "agent_start") activity = "working";
        else if (type === "ui_prompt_start") {
          activityBeforePrompt = activity;
          activity = "waiting_for_input";
        } else if (type === "ui_prompt_end") {
          activity = activityBeforePrompt ?? "working";
          activityBeforePrompt = null;
        } else if (type === "agent_end") activity = "idle";
        log.debug(`activity event forwarded: ${type} activity=${activity} sequence=${payload.activitySequence}`);
      }

      // Optimize message_update: strip the full accumulated partial message
      // to prevent events growing larger as streaming progresses.
      // Keep only delta + essential metadata (model, usage).
      if (type === "message_update" && payload.assistantMessageEvent?.partial) {
        const ae = payload.assistantMessageEvent;
        payload = {
          type,
          assistantMessageEvent: {
            type: ae.type,
            delta: ae.delta,
            contentIndex: ae.contentIndex,
            content: ae.content,
            partial: ae.partial ? {
              model: ae.partial.model,
              usage: ae.partial.usage,
              provider: ae.partial.provider,
            } : undefined,
          },
          timestamp: payload.timestamp,
        };
      }

      // Strip full message from message_end (can be large for resumed sessions)
      // Keep only role and essential content
      if (type === "message_end" && payload.message) {
        const m = payload.message;
        const isStreamed = ["user", "assistant", "toolResult"].includes(m.role);
        payload = {
          type,
          message: {
            role: m.role,
            model: m.model,
            usage: m.usage,
            provider: m.provider,
            customType: m.customType,
            display: m.display,
            ...(isStreamed ? {} : { content: m.content }),
          },
          timestamp: payload.timestamp,
        };
      }

      const msg = JSON.stringify(payload);
      if (!client.send(msg) && !client.connected) {
        log.debug(`forward ${type}: ws not connected`);
      }
    });
  }

  // ── Setup functions ────────────────────────────────────────────────

  /** Register all forward() calls and individual pi.on() handlers that forward events to the daemon. */
  function setupEventForwarding(): void {
    forward("agent_start");
    forward("agent_end");
    forward("agent_settled");
    forward("ui_prompt_start");
    forward("ui_prompt_end");

    // Track streaming state for prompt-queued feedback
    pi.on("agent_start", () => { if (client.shuttingDown) return; isStreaming = true; });
    pi.on("agent_settled", () => { if (client.shuttingDown) return; isStreaming = false; });
    forward("turn_end");
    forward("message_start");
    forward("message_update");
    forward("message_end");
    forward("tool_execution_start");
    forward("tool_execution_update");
    forward("tool_execution_end");
    forward("tool_call");
    forward("session_info_changed");

    pi.on("model_select", (event: any) => {
      if (client.shuttingDown) return;
      client.send({ type: "update_info", ...pidashModelInfo(event.model) });
    });

    // Sync thinking level and cumulative session cost on every turn
    pi.on("turn_end", (_event: any, ctx: any) => {
      if (client.shuttingDown || !client.connected) return;
      try {
        const level = (pi as any).getThinkingLevel?.();
        if (level) client.send({ type: "update_info", thinkingLevel: level });
      } catch {}
      publishSessionUsage(ctx ?? client.lastCtx, { reason: "turn_end" });
    });

    pi.on("agent_end", (_event: any, ctx: any) => {
      publishSessionUsage(ctx ?? client.lastCtx, { reason: "agent_end" });
    });

    pi.on("session_compact", (_event: any, ctx: any) => {
      publishSessionUsage(ctx ?? client.lastCtx, { reason: "session_compact" });
    });

    // Track built-in statuspage daemon port & active repo slug (#1550)
    pi.events.on("statuspage:info", (info: unknown) => {
      if (info && typeof info === "object") {
        const rec = info as { port?: unknown; slug?: unknown };
        statuspagePort = typeof rec.port === "number" && rec.port > 0 ? rec.port : null;
        statuspageSlug = typeof rec.slug === "string" && rec.slug.trim() ? rec.slug.trim() : null;
      } else {
        statuspagePort = null;
        statuspageSlug = null;
      }
      client.send({ type: "update_info", statuspagePort, statuspageSlug });
    });
    try { pi.events.emit("statuspage:request-info", undefined); } catch {}
  }

  /** Register pi.events.on() listeners for pidash-specific events. */
  function setupPidashEventListeners(): void {
    // Forward ask_user requests to the daemon for browser display ONLY from interactive TUI sessions
    pi.events.on("pidash:ui-request", (data: unknown) => {
      if (client.shuttingDown) return;
      const req = data as { id?: string; method?: string } | null;
      if (!shouldForwardPidashUiRequest(client.lastCtx, registrationEnv)) {
        log.warn("pidash_ui_request_dropped_non_tui", {
          id: req?.id ?? null,
          method: req?.method ?? null,
          supervisedPeer: registrationEnv.PI_COMS_SUPERVISED_PEER === "1",
          subagentChild: registrationEnv.PI_SUBAGENT_CHILD === "1",
          hasLastCtx: Boolean(client.lastCtx),
        });
        return;
      }
      let serialized: string | undefined;
      try { serialized = JSON.stringify(data); } catch {}
      if (typeof serialized !== "string") return;
      const recorded = recordPendingUiRequest(pendingUiStore, data, serialized);
      if (client.connected) {
        log.debug("forwarding pidash:ui-request", { id: req?.id, method: req?.method, recorded });
        client.send(serialized);
      } else if (recorded) {
        log.debug("recorded pending pidash:ui-request while disconnected", { id: req?.id, method: req?.method });
      }
    });

    // Forward dialog dismissals to the browser
    pi.events.on("pidash:ui-dismiss", (data: unknown) => {
      if (client.shuttingDown) return;
      const req = data as { id?: string } | null;
      const dismissed = dismissPendingUiRequest(pendingUiStore, req?.id);
      if (client.connected) {
        log.debug("forwarding pidash:ui-dismiss", { id: req?.id, dismissed });
        client.send(data as object);
      } else if (dismissed) {
        log.debug("dismissed pending pidash:ui-dismiss while disconnected", { id: req?.id });
      }
    });

    // Forward async agent status to browser, and keep the last snapshot: the
    // orchestrator PUSHES these, so a client that asks later (Discord `/async`)
    // needs something to read (request/response like every other command).
    pi.events.on("pidash:async-status", (data: unknown) => {
      lastAsyncStatus = (data ?? {}) as Record<string, unknown>;
      client.send({ type: "async-status", ...(data as any) });
    });

    // What this Pi reports for an agent that was moved to the background (`moved-agents-report.ts`)
    pi.events.on("pidash:moved-agent", (data: unknown) => {
      client.send({ type: "moved-agent", ...(data as object) });
    });

    // Forward cron status to browser
    pi.events.on("pidash:cron-status", (data: unknown) => {
      lastCronStatus = (data ?? {}) as Record<string, unknown>;
      client.send({ type: "cron-status", ...(data as any) });
    });

    // Forward task list updates & correlated op results to browser (#968 A, #1481)
    pi.events.on("pidash:tasks-list", (data: unknown) => {
      client.send({ type: "tasks-list", ...(data as any) });
    });
    pi.events.on("pidash:task-op-result", (data: unknown) => {
      client.send({ type: "task-op-result", ...(data as any) });
    });

    // Forward coms peer list / send / kill / queue results to browser (#968 C, #1481)
    pi.events.on("pidash:coms-peers", (data: unknown) => {
      client.send({ type: "coms-peers", ...(data as any) });
    });
    pi.events.on("pidash:coms-send-result", (data: unknown) => {
      client.send({ type: "coms-send-result", ...(data as any) });
    });
    pi.events.on("pidash:coms-kill-result", (data: unknown) => {
      client.send({ type: "coms-kill-result", ...(data as any) });
    });
    pi.events.on("pidash:coms-revive-result", (data: unknown) => {
      client.send({ type: "coms-revive-result", ...(data as any) });
    });
    pi.events.on("pidash:coms-queue", (data: unknown) => {
      client.send({ type: "coms-queue", ...(data as any) });
    });
    pi.events.on("pidash:coms-queue-kill-result", (data: unknown) => {
      client.send({ type: "coms-queue-kill-result", ...(data as any) });
    });

    // Forward memory status, search/add/forget & dream results to browser (#968 E, #1481, #1843)
    pi.events.on("pidash:memory-status", (data: unknown) => {
      client.send({ type: "memory-status", ...(data as any) });
    });
    pi.events.on("pidash:memory-search-result", (data: unknown) => {
      client.send({ type: "memory-search-result", ...(data as any) });
    });
    pi.events.on("pidash:memory-add-result", (data: unknown) => {
      client.send({ type: "memory-add-result", ...(data as any) });
    });
    pi.events.on("pidash:memory-forget-result", (data: unknown) => {
      client.send({ type: "memory-forget-result", ...(data as any) });
    });
    pi.events.on("pidash:memory-dream-result", (data: unknown) => {
      client.send({ type: "memory-dream-result", ...(data as any) });
    });

    // Forward per-turn snapshot undo/redo results to browser & Discord (#1845)
    pi.events.on("pidash:snapshot-op-result", (data: unknown) => {
      client.send({ type: "snapshot-op-result", ...(data as Record<string, unknown>) });
    });

    // Forward coms peer join/leave events to browser
    pi.events.on("pidash:coms-peer-event", (data: unknown) => {
      const d = data as { customType?: string; content?: string; details?: unknown };
      if (!d?.customType) return;
      client.send({
        type: "coms_peer_event",
        customType: d.customType,
        content: d.content || "",
        ...(d.details !== undefined ? { details: d.details } : {}),
      });
    });

    // Forward rootless Podman peer image build status to browser (#1512)
    pi.events.on("pidash:podman-build-status", (data: unknown) => {
      if (!data || typeof data !== "object") return;
      client.send({ type: "podman-build-status", ...(data as Record<string, unknown>) });
    });

    // Keep connected browsers in sync when TUI /worktree mutates worktrees (#1427)
    pi.events.on("orchestrator:worktrees-changed", (data: unknown) => {
      if (client.shuttingDown || !client.connected) return;
      if ((data as { source?: string } | null)?.source === "pidash") return;
      const startEpoch = sessionEpoch;
      const cwd = client.lastCtx?.cwd || process.cwd();
      void (async () => {
        try {
          const payload = await loadWorktreesPayload(cwd, { forceRefresh: true });
          if (client.shuttingDown || !client.connected || startEpoch !== sessionEpoch) return;
          if (!payload.error) {
            lastWorktreeDirtyScanAt = Date.now();
            publishWorktreeSummary(
              {
                worktreeCount: payload.linkedCount,
                worktreeDirtyCount: payload.dirtyCount,
                inLinkedWorktree: payload.inLinkedWorktree,
              },
              startEpoch,
            );
          }
          client.send({
            type: "worktrees-broadcast",
            repoRoot: payload.repoRoot,
            sourceSessionId: getActiveSessionId(),
          });
        } catch (e: any) {
          log.debug("worktrees_changed_broadcast_failed", { error: e?.message || String(e) });
        }
      })();
    });

  }

  /** Periodically send git status and worktree summary updates to the daemon (async, skipped when unchanged). */
  function setupPeriodicStatus(): ReturnType<typeof setInterval> {
    let inFlight = false;
    const interval = setInterval(async () => {
      if (client.shuttingDown || !client.ws || !client.connected || !client.lastCtx || inFlight) return;
      const ctx = client.lastCtx;
      const activeWs = client.ws;
      const startEpoch = sessionEpoch;
      if (!isLiveExtensionCtx(ctx)) {
        log.debug("periodic status stopped — stale ctx after session replacement");
        client.setLastCtx(null);
        return;
      }
      if (!canConnectCtx(ctx)) return;
      publishSessionUsage(ctx, { reason: "periodic" });
      const now = Date.now();
      const policy = getPeriodicStatusPolicy(ctx, registrationEnv, {
        tuiIntervalMs: periodicStatusTickMs,
        rpcIntervalMs: rpcStatusIntervalMs,
      });
      if (policy.intervalMs > periodicStatusTickMs && lastStatusPollAt > 0 && now - lastStatusPollAt < policy.intervalMs) {
        return;
      }
      lastStatusPollAt = now;
      const scanSeq = ++gitStatusScanSeq;
      inFlight = true;
      try {
        const shouldScanDirty = policy.pollWorktrees && now - lastWorktreeDirtyScanAt >= WORKTREE_DIRTY_POLL_INTERVAL_MS;
        const sharedCacheTtlMs = Math.max(0, Math.floor(policy.intervalMs / 2));
        const [git, wtSummary] = await Promise.all([
          policy.pollWorktrees
            ? fetchGitStatus(ctx.cwd)
            : getSharedPeerGitStatus(ctx.cwd, sharedCacheTtlMs, fetchGitStatus),
          policy.pollWorktrees
            ? fetchWorktreeSummary(ctx.cwd, {
                includeDirty: shouldScanDirty,
                fallbackDirtyCount: lastWorktreeSummary?.worktreeDirtyCount ?? 0,
              })
            : Promise.resolve(null),
        ]);
        const gitChanged = shouldPublishPeriodicGitStatus({
          shuttingDown: client.shuttingDown,
          connected: client.connected,
          sameSocket: client.ws === activeWs,
          startEpoch,
          currentEpoch: sessionEpoch,
          scanSeq,
          currentScanSeq: gitStatusScanSeq,
          lastGitStatus,
          nextGitStatus: git,
        });
        const stillValid = !client.shuttingDown && client.connected && client.ws === activeWs && startEpoch === sessionEpoch;
        if (stillValid && shouldScanDirty && wtSummary !== null) {
          lastWorktreeDirtyScanAt = now;
        }
        const wtChanged = stillValid && wtSummary !== null && !worktreeSummaryEqual(lastWorktreeSummary, wtSummary);
        if (!gitChanged && !wtChanged) return;
        if (gitChanged) lastGitStatus = git;
        if (wtChanged && wtSummary !== null) lastWorktreeSummary = wtSummary;
        sendRuntimeFrame(activeWs, {
          type: "update_info",
          ...(gitChanged && git ? { branch: git.branch, gitDirty: git.dirty, gitChanges: git.changes } : {}),
          ...(wtChanged && wtSummary !== null ? {
            worktreeCount: wtSummary.worktreeCount,
            worktreeDirtyCount: wtSummary.worktreeDirtyCount,
            inLinkedWorktree: wtSummary.inLinkedWorktree,
          } : {}),
        });
      } catch (e: any) { log.debug(`periodic status error: ${e?.message || e}`); }
      finally { inFlight = false; }
    }, periodicStatusTickMs);
    if (interval.unref) interval.unref();
    return interval;
  }

  /** Handle session_start event — connect or notify session switch. */
  function handleSessionStart(event: any, ctx: any): void {
    if (!isSubagentChild) (globalThis as any)[LIVE_SEND_KEY] = (frame: object) => client.send(frame);
    sessionNamed = false;
    log.debug("session_start", (event as any)?.reason);
    if (["new", "fork"].includes(event?.reason)) trailTokenSavings = 0;
    if (["new", "resume", "fork"].includes(event?.reason)) {
      decisionModelStats = undefined;
      resetDecisionModelStats();
      afkActive = false;
      afkReason = undefined;
      afkScope = undefined;
      afkActivatedAt = undefined;
      const cleared = clearPendingUiRequests(pendingUiStore);
      if (cleared > 0) log.debug("cleared pending UI requests on session_start", { reason: event?.reason, count: cleared });
    }

    if (event?.reason && ["new", "resume", "fork"].includes(event.reason)) {
      lastCmdCtx = null;
    }

    const resolved = resolveSessionStartCtx(client.lastCtx, ctx);
    client.setLastCtx(resolved.lastCtx);
    execCtx = resolved.execCtx;
    if (execCtx) log.debug("execCtx set from session_start");
    else log.debug("session_start: execCtx cleared — no live ctx");
    if (resolved.lastCtx === ctx) log.debug("lastCtx updated from session_start");

    const switchCtx = resolved.switchCtx;
    if (switchCtx && ["new", "resume", "fork"].includes(event?.reason)) {
      invalidateSharedPeerGitStatus(switchCtx.cwd, fetchGitStatus);
    }
    if (!client.connected && switchCtx && canConnectCtx(switchCtx)) {
      void client.connect(switchCtx);
    } else if (client.ws) {
      if (!switchCtx) {
        log.debug("session_switch skipped — no live ctx");
        return;
      }
      // Already connected — session switched (e.g., /resume, /new)
      sessionEpoch++;
      const cleared = clearPendingUiRequests(pendingUiStore);
      if (cleared > 0) log.debug("cleared pending UI requests on session_switch", { count: cleared });
      activitySequence = 0;
      activity = "idle";
      activityBeforePrompt = null;
      lastGitStatus = null;
      lastWorktreeSummary = { worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false };
      lastWorktreeDirtyScanAt = 0;
      lastStatusPollAt = Date.now();
      invalidateSharedPeerGitStatus(switchCtx.cwd, fetchGitStatus);
      const switchEpoch = sessionEpoch;
      const switchScanSeq = ++gitStatusScanSeq;
      const switchWs = client.ws;
      const switchPolicy = getPeriodicStatusPolicy(switchCtx, registrationEnv, {
        tuiIntervalMs: periodicStatusTickMs,
        rpcIntervalMs: rpcStatusIntervalMs,
      });
      const nextSessionFile = switchCtx.sessionManager?.getSessionFile?.() || switchCtx.sessionFile || "";
      const switchUsage = readSessionUsage(switchCtx);
      lastSessionUsageTotals = switchUsage.sessionUsageTotals;
      lastLatestTokens = switchUsage.latestTokens;
      lastUsageCacheKey = switchUsage.cacheKey;
      statuspagePort = null;
      statuspageSlug = null;
      decisionModelStats = undefined;
      resetDecisionModelStats();
      client.send({
        type: "session_switch",
        sessionId,
        piSessionId: switchCtx.sessionManager?.getSessionId?.() || null,
        cwd: switchCtx.cwd,
        branch: getGitBranch(switchCtx.cwd),
        worktreeCount: 0,
        worktreeDirtyCount: 0,
        inLinkedWorktree: false,
        sessionFile: nextSessionFile,
        // One producer for every model field, so a switch cannot omit the
        // capability the daemon relies on (Qodo 3e547c6d / 24f50129).
        ...modelInfoPayload(switchCtx.model),
        thinkingLevel: (pi as any).getThinkingLevel?.() || "medium",
        statuspagePort: null,
        statuspageSlug: null,
        trailTokenSavings,
        decisionModelStats: null,
        sessionCostUsd: switchUsage.sessionCostUsd,
        sessionUsageTotals: switchUsage.sessionUsageTotals,
        tokens: switchUsage.latestTokens ?? null,
        afkActive,
        afkReason: afkReason ?? null,
        afkScope: afkScope ?? null,
        afkActivatedAt: afkActivatedAt ?? null,
      });
      try { pi.events.emit("statuspage:request-info", undefined); } catch {}
      log.debug(`session_switch sent: cwd=${switchCtx.cwd}`);
      void (async () => {
        try {
          const git = await fetchGitStatus(switchCtx.cwd);
          const gitChanged = shouldPublishPeriodicGitStatus({
            shuttingDown: client.shuttingDown,
            connected: client.connected,
            sameSocket: client.ws === switchWs,
            startEpoch: switchEpoch,
            currentEpoch: sessionEpoch,
            scanSeq: switchScanSeq,
            currentScanSeq: gitStatusScanSeq,
            lastGitStatus,
            nextGitStatus: git,
          });
          if (gitChanged && git) {
            lastGitStatus = git;
            sendRuntimeFrame(switchWs, {
              type: "update_info",
              branch: git.branch,
              gitDirty: git.dirty,
              gitChanges: git.changes,
            });
          }
        } catch (e: any) {
          log.debug("session_switch_git_status_failed", { error: e?.message || String(e) });
        }
      })();
      if (switchPolicy.pollWorktrees) {
        void (async () => {
          try {
            const wtSummary = await fetchWorktreeSummary(switchCtx.cwd, {
              includeDirty: switchPolicy.includeInitialWorktreeDirty,
            });
            if (client.shuttingDown || !client.connected || switchEpoch !== sessionEpoch || wtSummary === null) return;
            lastWorktreeDirtyScanAt = Date.now();
            publishWorktreeSummary(wtSummary, switchEpoch);
          } catch (e: any) {
            log.debug("session_switch_worktree_summary_failed", { error: e?.message || String(e) });
          }
        })();
      }
    }
  }

  /** Handle input event — intercept extension commands from browser. */
  async function handleBrowserInput(event: any, _ctx: any): Promise<{ action: "handled" } | void> {
    if ((event as any).streamingBehavior) {
      client.send({ type: "streaming-behavior", behavior: (event as any).streamingBehavior });
    }

    // Intercept extension commands from browser
    if (event.source !== "extension") return;
    const kind = slashKind(event.text);
    if (kind === "text" || kind === "prompt") return;

    const text = event.text.trim();
    const spaceIdx = text.indexOf(" ");
    const cmdName = (spaceIdx > 0 ? text.slice(1, spaceIdx) : text.slice(1)).toLowerCase();
    const arg = spaceIdx > 0 ? text.slice(spaceIdx + 1).trim() : "";

    log.debug(`browser command: /${cmdName} ${arg.slice(0, 80)}`);

    const handler = commandHandlerRegistry.get(cmdName);
    if (handler) {
      try {
        const rawCtx = firstLiveExtensionCtx(lastCmdCtx, execCtx, client.lastCtx);
        if (!rawCtx) {
          log.debug(`browser command /${cmdName} skipped — no live ctx`);
          return { action: "handled" as const };
        }
        const ctx = rawCtx?.ui ? { ...rawCtx, ui: { ...rawCtx.ui, notify: (msg: string, level?: string) => {
          client.send({ type: "notification", level: level || "info", message: String(msg) });
          return rawCtx.ui.notify(msg, level);
        } } } : Object.create(rawCtx);
        // Tag the copy: a command from the browser must not open a terminal-only overlay its
        // user cannot see or drive (#1082). The live ctx object is never mutated.
        markBrowserDispatch(ctx);
        await handler(arg, ctx);
      } catch (e: any) {
        log.error(`command /${cmdName} error:`, e);
      }
      return { action: "handled" as const };
    }
    // Unknown command from browser — send error notification
    client.send({ type: "notification", level: "warning", message: `Unknown command: /${cmdName}` });
    return { action: "handled" as const };
  }

  // ── Wire everything up ─────────────────────────────────────────────

  setupEventForwarding();
  setupPidashEventListeners();
  statusInterval = setupPeriodicStatus();

  pi.on("session_start", (event: any, ctx: any) => { if (client.shuttingDown) return; handleSessionStart(event, ctx); });

  pi.on("session_tree", (event: any, ctx: any) => {
    if (client.shuttingDown) return;
    if (isLiveExtensionCtx(ctx)) {
      client.setLastCtx(ctx);
    }
    if (client.connected) {
      log.debug("session_tree forwarded to browser", {
        newLeafId: event?.newLeafId ?? null,
        oldLeafId: event?.oldLeafId ?? null,
      });
      client.send({
        type: "session_tree",
        newLeafId: event?.newLeafId ?? null,
        oldLeafId: event?.oldLeafId ?? null,
        timestamp: Date.now(),
      });
      publishSessionUsage(ctx ?? client.lastCtx, { reason: "session_tree" });
    }
  });

  commandHandlerRegistry.set("pidash", (args, ctx) => client.handleCommand(args, ctx));

  pi.on("input", async (event, _ctx) => { if (client.shuttingDown || isSubagentChild) return; return handleBrowserInput(event, _ctx); });

  // Auto-name session from first user prompt if no name set
  let sessionNamed = false;
  pi.on("agent_end" as any, () => {
    if (sessionNamed || client.shuttingDown || isSubagentChild) return;
    const currentName = (pi as any).getSessionName?.();
    if (currentName) { sessionNamed = true; return; }
    try {
      const entries = client.lastCtx?.sessionManager?.getEntries?.() || [];
      const firstUser = entries.find((e: any) => e.type === "message" && e.message?.role === "user");
      if (firstUser) {
        const content = firstUser.message.content;
        const text = typeof content === "string" ? content :
          Array.isArray(content) ? content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ") : "";
        if (text) {
          const name = text.slice(0, 60).replace(/\n/g, " ").trim();
          (pi as any).setSessionName?.(name);
          sessionNamed = true;
          log.debug("auto_session_name", name);
        }
      }
    } catch (e: any) { log.debug("auto_session_name_error", e?.message); }
  });
}
