/**
 * WS Hub Extension for pi (`pi-ws-server` lifecycle & peer client).
 *
 * Manages the dedicated `pi-ws-server` control-plane daemon (`/pi-ws [status|start|stop|restart]`
 * and `daemon_manage(name="pi-ws")`) and registers this pi session as a live `/ws/peer`.
 */

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getGitBranch,
  killDaemon,
  registerDaemonCommand,
  spawnDaemon,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
  type DaemonAction,
  type DaemonActionResult,
} from "../shared/daemon-manager.js";
import { stopThroughService } from "../shared/user-service.js";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isLoopbackBindAddress,
  parseBindAddress,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import { finishRequest, getCacheResult, noteHistoryRewrite, recordRequest, storeCacheResult, type CacheResult } from "../shared/cache-miss.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { parseRemoteWsUrl } from "../shared/remote-machines.js";
import {
  createWsHubClient,
  readWsHubEndpointOverride,
  resolveWsHubConnection,
  type WsHubClient,
  type WsHubConnectionTarget,
  type WsHubRpcHandler,
} from "../shared/ws-hub-client.js";
import {
  DEFAULT_PI_WS_PORT,
  WS_HUB_PEER_RELOAD_EXIT_CODE,
  WS_HUB_PROTOCOL_VERSION,
  isValidWsHubDomain,
  type WsHubDomain,
} from "../shared/ws-hub-protocol.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  countRunningAsyncAgents,
  notifyWsHubClientChanged,
  publishWsHubClient,
  publishedWsHubRpcHandlers,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import type { TooltipContent } from "../shared/tui-tooltip.js";
import { waitForMcpSettled } from "../shared/mcp-settle.js";
import {
  clearSettingsCache,
  getPiWsHubToken,
  getRemoteHubConfig,
  getSetting,
  isRemoteHubMode,
  loadGlobalSettings,
  isRemoteMachinesEnabled,
} from "../orchestrator/project-settings.js";
import {
  clearSlot,
  clearSlotTooltip,
  setSlot,
  setSlotTooltip,
} from "../orchestrator/status-bar.js";
import { collectRepoState } from "../orchestrator/git-helpers.js";
import { tryResolveMainCheckoutRoot } from "../orchestrator/utils.js";

const log = createLogger("ws-hub");

const HEALTH_PROBE_TIMEOUT_MS = 1500;
const STARTUP_WAIT_SECONDS = 10;
const RESPAWN_PROBE_DELAY_MS = 1500;
const RESPAWN_COOLDOWN_MS = 5000;
const DEFAULT_RELOAD_DISPATCH_DELAY_MS = 25;
const DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_PENDING_RELOAD_POLL_MS = 250;
const DEFAULT_PENDING_RELOAD_IDLE_GRACE_MS = 500;
const DEFAULT_SELF_RELOAD_CONTINUATION_DELAY_MS = 250;
const WS_RELOAD_NOTICE_TTL_MS = 60_000;
const WS_RELOAD_NOTICE_KEY = Symbol.for("pi.wsHub.reloadNotice");

interface WsReloadNoticeEntry {
  requestedAt: number;
  triggerTurn: boolean;
  source: "coms_peer_reload" | "ws_reload";
}

function getWsReloadNoticeMap(): Map<string, WsReloadNoticeEntry> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[WS_RELOAD_NOTICE_KEY] as Map<string, WsReloadNoticeEntry> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, WsReloadNoticeEntry>();
    g[WS_RELOAD_NOTICE_KEY] = map;
  }
  return map;
}

function pruneExpiredWsReloadNotices(map: Map<string, WsReloadNoticeEntry>, now = Date.now()): void {
  for (const [sid, entry] of map) {
    if (!entry || typeof entry.requestedAt !== "number" || now - entry.requestedAt > WS_RELOAD_NOTICE_TTL_MS) {
      map.delete(sid);
    }
  }
}

function markWsReloadNotice(
  sessionId: string,
  opts: { triggerTurn: boolean; source: "coms_peer_reload" | "ws_reload" },
): void {
  const now = Date.now();
  const map = getWsReloadNoticeMap();
  pruneExpiredWsReloadNotices(map, now);
  const existing = map.get(sessionId);
  const mergedTriggerTurn = Boolean(existing?.triggerTurn || opts.triggerTurn);
  const mergedSource: "coms_peer_reload" | "ws_reload" =
    existing?.source === "coms_peer_reload" || opts.source === "coms_peer_reload"
      ? "coms_peer_reload"
      : "ws_reload";
  map.set(sessionId, { requestedAt: now, triggerTurn: mergedTriggerTurn, source: mergedSource });
}

function clearWsReloadNotice(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  getWsReloadNoticeMap().delete(sessionId);
}

function peekWsReloadNotice(sessionId: string | null | undefined): WsReloadNoticeEntry | null {
  if (!sessionId) return null;
  const now = Date.now();
  const map = getWsReloadNoticeMap();
  pruneExpiredWsReloadNotices(map, now);
  const entry = map.get(sessionId);
  if (!entry || typeof entry.requestedAt !== "number") return null;
  return entry;
}

function consumeWsReloadNotice(sessionId: string | null | undefined): WsReloadNoticeEntry | null {
  if (!sessionId) return null;
  const now = Date.now();
  const map = getWsReloadNoticeMap();
  const entry = map.get(sessionId);
  map.delete(sessionId);
  pruneExpiredWsReloadNotices(map, now);
  if (!entry || typeof entry.requestedAt !== "number") return null;
  if (now - entry.requestedAt > WS_RELOAD_NOTICE_TTL_MS) return null;
  return entry;
}

export interface WsHubExtensionOptions {
  /** Override brief wait before probing `/api/health` after unexpected disconnect (default 1500ms). */
  respawnProbeDelayMs?: number;
  /** Override minimum cooldown between mid-session auto-respawn attempts (default 5000ms). */
  respawnCooldownMs?: number;
  /** Override startup health wait timeout in seconds (default 10s). */
  startupWaitSeconds?: number;
  /** Optional override for spawning the daemon (used by tests). */
  spawnDaemonFn?: typeof spawnDaemon;
  hasGlobalRemoteHub?: () => boolean;
  /** Optional override for probing daemon health (used by tests). */
  probeHealthFn?: (port: number, host?: string) => Promise<PiWsHealthInfo | null>;
  /** Optional override for stopping a local daemon process (used by tests). */
  stopProcessFn?: typeof stopPiWsProcess;
  /** Optional override for supervised peer reload exit (used by tests; defaults to `process.exit`). */
  onSupervisedReloadExit?: (exitCode: number) => void;
  /** Optional override for process exit on supervised peer auth revocation (used by tests; defaults to `process.exit`). */
  exitProcess?: (code: number) => void;
  /** Optional override for delay between RPC ack and reload trigger (default 25ms). */
  reloadDispatchDelayMs?: number;
  /** Optional override for bounded `ctx.waitForIdle()` timeout inside `/ws-reload` (default 15s). */
  waitForIdleTimeoutMs?: number;
  /** Optional override for pending reload poll interval while waiting on async subagents (default 250ms). */
  pendingReloadPollMs?: number;
  /** Optional override for idle grace window before draining a queued reload after async subagents finish (default 500ms). */
  pendingReloadIdleGraceMs?: number;
  /** Optional override for post-reload continuation follow-up delay after agent-initiated self reload (default 250ms). */
  selfReloadContinuationDelayMs?: number;
}

export interface PiWsLockInfo {
  pid: number;
  port: number;
  bind?: string;
  startedAt?: string;
  protocolVersion?: number;
}

export interface PiWsHealthInfo {
  ok: boolean;
  status: string;
  port: number;
  bind: string;
  pid: number | null;
  sessions: number;
  peers: number;
  clients: number;
  domains: string[];
  protocolVersion: number;
}

export type RemoteHubConnectionState = "connected" | "connecting" | "disconnected" | "unavailable";

export interface RemoteHubStatusInfo {
  url: string | null;
  host: string | null;
  connected: boolean;
  state: RemoteHubConnectionState;
}

const REMOTE_HUB_MAX_HOST_LEN = 24;

function applyThemeFg(
  theme: { fg: (color: any, text: string) => string } | undefined,
  color: string,
  text: string,
): string {
  if (!theme) return text;
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

function sanitizeRemoteHubUrlForDisplay(rawUrl: string | null): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return "unconfigured / invalid";
  try {
    const parsed = new URL(trimmed);
    if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
      return trimmed;
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return trimmed.split(/[?#]/, 1)[0] || "unconfigured / invalid";
  }
}

export function formatRemoteHubStatusBadge(
  info: RemoteHubStatusInfo,
  theme?: { fg: (color: any, text: string) => string },
): string {
  const rawHost = (info.host ?? "").trim();
  const label = !rawHost
    ? "remote"
    : rawHost.length > REMOTE_HUB_MAX_HOST_LEN
      ? `${rawHost.slice(0, REMOTE_HUB_MAX_HOST_LEN - 1)}…`
      : rawHost;
  switch (info.state) {
    case "connected":
      return applyThemeFg(theme, "accent", `⇄ ${label}`);
    case "connecting":
      return applyThemeFg(theme, "warning", `⇄ ${label}…`);
    case "disconnected":
      return applyThemeFg(theme, "warning", `⇄ ${label} (offline)`);
    case "unavailable":
      return applyThemeFg(theme, "error", "⇄ remote (!)");
  }
}

export function buildRemoteHubFooterTooltip(
  info: RemoteHubStatusInfo,
  theme?: { fg: (color: any, text: string) => string },
): TooltipContent {
  const statusColor =
    info.state === "connected"
      ? "accent"
      : info.state === "unavailable"
        ? "error"
        : "warning";
  const urlDisplay = sanitizeRemoteHubUrlForDisplay(info.url);
  return {
    title: "Remote WS Hub",
    lines: [
      `${applyThemeFg(theme, "muted", "Status:")} ${applyThemeFg(theme, statusColor, info.state)}`,
      `${applyThemeFg(theme, "muted", "Hub URL:")} ${urlDisplay}`,
      `${applyThemeFg(theme, "muted", "Mode:")} remote_hub_mode (local daemons disabled)`,
    ],
  };
}

function resolveLockfilePath(): string {
  const envPath = process.env.PI_WS_LOCKFILE?.trim();
  if (envPath) return envPath;
  return path.join(os.homedir(), ".pi", "pi-ws-server.lock");
}

function resolveLogFilePath(): string {
  const dir = path.join(os.homedir(), ".pi", "logs", "pi-ws-server");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return path.join(dir, "daemon.log");
}

function readLockfile(lockfilePath: string): PiWsLockInfo | null {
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
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
      protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : undefined,
    };
  } catch {
    return null;
  }
}

function probePiWsHealth(port: number, host = "127.0.0.1"): Promise<PiWsHealthInfo | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: PiWsHealthInfo | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      { hostname: host, port, path: "/api/health", method: "GET", timeout: HEALTH_PROBE_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (
              res.statusCode === 200 &&
              parsed &&
              typeof parsed === "object" &&
              parsed.service === "pi-ws-server" &&
              parsed.status === "ok"
            ) {
              finish({
                ok: true,
                status: parsed.status,
                port: Number.isInteger(parsed.port) ? parsed.port : port,
                bind: typeof parsed.bind === "string" && parsed.bind ? parsed.bind : DEFAULT_BIND_ADDRESS,
                pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
                sessions: typeof parsed.sessions === "number" ? parsed.sessions : 0,
                peers: typeof parsed.peers === "number" ? parsed.peers : 0,
                clients: typeof parsed.clients === "number" ? parsed.clients : 0,
                domains: Array.isArray(parsed.domains) ? parsed.domains.map(String) : [],
                protocolVersion:
                  typeof parsed.protocolVersion === "number" ? parsed.protocolVersion : WS_HUB_PROTOCOL_VERSION,
              });
              return;
            }
          } catch {}
          finish(null);
        });
      },
    );
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.end();
  });
}

function resolveConfiguredPort(cwd: string): number {
  const envPort = Number((process.env.PI_WS_PORT || "").trim());
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
    return envPort;
  }
  const raw = getSetting(cwd, "pi_ws_port");
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  return DEFAULT_PI_WS_PORT;
}

function resolveConfiguredHostOverride(): string | null {
  const raw = process.env.PI_WS_HOST?.trim();
  return raw ? raw : null;
}

function resolveConfiguredBind(cwd: string): string {
  const raw = getSetting(cwd, "pi_ws_bind");
  const parsed = parseBindAddress(raw);
  return parsed ?? DEFAULT_BIND_ADDRESS;
}

function resolvePeerProject(cwd: string): string {
  const peerProject = (process.env.PI_PEER_PROJECT || "").trim();
  if (peerProject) return peerProject;
  const repoRoot = tryResolveMainCheckoutRoot(cwd) ?? cwd;
  return repoRoot.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__") || "pi";
}

const PI_WS_SERVER_CMD_RE = /(?:^|[\s/\\])scripts[/\\]pi-ws-server\.ts(?:\s|$)/;
const PI_WS_RUNTIME_BIN_RE = /(?:^|[/\\])(?:node|nodejs|tsx|bun|env)(?:\.exe)?$/i;

function resolveConfiguredRemoteHubTarget(cwd: string): WsHubConnectionTarget | null {
  const cfg = getRemoteHubConfig(cwd);
  if (!cfg) return null;
  const validatedUrl = parseRemoteWsUrl(cfg.url);
  if (!validatedUrl) return null;
  const token = cfg.token || process.env.PI_WS_TOKEN?.trim() || undefined;
  return resolveWsHubConnection({ wsHubUrl: validatedUrl, wsHubToken: token });
}

const hasGlobalRemoteHub = (): boolean => Boolean(String(loadGlobalSettings().pi_ws_remote_url ?? "").trim());

function resolveExplicitEnvTarget(): WsHubConnectionTarget | null {
  if (!process.env.PI_WS_URL?.trim() && !process.env.PI_WS_HOST?.trim()) return null;
  const conn = resolveWsHubConnection();
  return conn?.explicit ? conn : null;
}

function resolveExplicitRemoteTarget(): WsHubConnectionTarget | null {
  const explicit = resolveExplicitEnvTarget();
  return explicit && !isLoopbackBindAddress(explicit.host) ? explicit : null;
}

export function matchesPiWsServerCmdline(args: readonly string[]): boolean {
  const nonEmpty = args.map((s) => s.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  if (!nonEmpty.slice(0, 2).some((tok) => PI_WS_RUNTIME_BIN_RE.test(tok))) return false;
  return PI_WS_SERVER_CMD_RE.test(nonEmpty.join(" "));
}

export function isLocalPiWsServerPid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!raw) return false;
      return matchesPiWsServerCmdline(raw.split("\0"));
    } catch (err: any) {
      if (err?.code === "ENOENT") return false;
    }
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    if (!out) return false;
    return matchesPiWsServerCmdline(out.split(/\s+/));
  } catch {
    return false;
  }
}

export function stopPiWsProcess(
  lockfilePath: string,
  healthPid: number | null,
  deps?: {
    isLocalPid?: (pid: number) => boolean;
    killPid?: (pid: number, signal: NodeJS.Signals) => void;
    killFallback?: () => void;
  },
): boolean {
  const remoteTarget = resolveExplicitRemoteTarget();
  if (remoteTarget) {
    log.info("pi_ws_stop_skipped_remote_target", { host: remoteTarget.host, port: remoteTarget.port });
    return false;
  }
  const verifyPid = deps?.isLocalPid ?? isLocalPiWsServerPid;
  const sendSignal = deps?.killPid ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const lock = readLockfile(lockfilePath);
  const candidates: number[] = [];
  if (healthPid && Number.isInteger(healthPid) && healthPid > 0) candidates.push(healthPid);
  if (lock?.pid && Number.isInteger(lock.pid) && lock.pid > 0 && !candidates.includes(lock.pid)) {
    candidates.push(lock.pid);
  }
  if (!deps) for (const pid of candidates) stopThroughService(pid);
  if (candidates.length > 0) {
    for (const targetPid of candidates) {
      if (!verifyPid(targetPid)) {
        log.warn("pi_ws_skip_unverified_pid", { pid: targetPid });
        continue;
      }
      try {
        sendSignal(targetPid, "SIGTERM");
        log.info("pi_ws_sent_sigterm", { pid: targetPid });
        return true;
      } catch (err: any) {
        if (err?.code !== "ESRCH") {
          log.warn("pi_ws_kill_pid_failed", { pid: targetPid, error: err?.message ?? String(err) });
        }
      }
    }
    return false;
  }
  const defaultLockfilePath = path.resolve(path.join(os.homedir(), ".pi", "pi-ws-server.lock"));
  const isCustomLockfile =
    Boolean(process.env.PI_WS_LOCKFILE?.trim()) || path.resolve(lockfilePath) !== defaultLockfilePath;
  if (isCustomLockfile) {
    log.debug("pi_ws_kill_fallback_skipped_custom_lockfile", { lockfilePath });
    return false;
  }
  if (deps?.killFallback) {
    deps.killFallback();
  } else {
    killDaemon("scripts/pi-ws-server.ts", (msg) => log.debug("pi_ws_kill_fallback", { msg }));
  }
  return true;
}

export function registerWsHub(pi: ExtensionAPI, opts: WsHubExtensionOptions = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const lockfilePath = resolveLockfilePath();
  const stoppedMarkerPath = `${lockfilePath}.stopped`;
  const respawnProbeDelayMs = opts.respawnProbeDelayMs ?? RESPAWN_PROBE_DELAY_MS;
  const respawnCooldownMs = opts.respawnCooldownMs ?? RESPAWN_COOLDOWN_MS;
  const startupWaitSeconds = opts.startupWaitSeconds ?? STARTUP_WAIT_SECONDS;
  const doSpawnDaemon = opts.spawnDaemonFn ?? spawnDaemon;
  const doProbeHealth = opts.probeHealthFn ?? probePiWsHealth;
  const doStopProcess = opts.stopProcessFn ?? stopPiWsProcess;
  const doSupervisedReloadExit = opts.onSupervisedReloadExit ?? ((code: number) => process.exit(code));
  const reloadDispatchDelayMs = opts.reloadDispatchDelayMs ?? DEFAULT_RELOAD_DISPATCH_DELAY_MS;
  const waitForIdleTimeoutMs = opts.waitForIdleTimeoutMs ?? DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS;
  const pendingReloadPollMs = Math.max(10, opts.pendingReloadPollMs ?? DEFAULT_PENDING_RELOAD_POLL_MS);
  const pendingReloadIdleGraceMs = Math.max(
    0,
    opts.pendingReloadIdleGraceMs ?? DEFAULT_PENDING_RELOAD_IDLE_GRACE_MS,
  );
  const selfReloadContinuationDelayMs = Math.max(
    0,
    opts.selfReloadContinuationDelayMs ?? DEFAULT_SELF_RELOAD_CONTINUATION_DELAY_MS,
  );

  let client: WsHubClient | null = null;
  let activeSessionId: string | null = null;
  let fallbackSessionId: string | null = null;
  let lastCtx: any = null;
  let lastHealth: PiWsHealthInfo | null = null;
  let disposed = false;
  let userStopped = false;
  let remoteHubDisconnected = false;
  let respawnTimer: ReturnType<typeof setTimeout> | null = null;
  let respawnInFlight: Promise<void> | null = null;
  let lastRespawnAt = 0;
  let bridgeSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
  let unregisterBridgeClient: (() => void) | null = null;
  let registeredHandlerUnsubs: Array<() => void> = [];
  let inFlightConnect: Promise<WsHubClient | null> | null = null;
  let sessionBusy = false;
  let pendingInteractiveReload: {
    force: boolean;
    triggerTurn: boolean;
    source: "coms_peer_reload" | "ws_reload";
  } | null = null;
  let wsReloadDispatched = false;
  let wsReloadInFlight = false;
  let pendingSupervisedReload = false;
  let reloadDispatchTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingReloadWatchTimer: ReturnType<typeof setInterval> | null = null;
  let pendingReloadIdleSinceMs: number | null = null;
  const syncedUsageEntryIds = new Map<string, Set<string>>();
  const messageUsageEntryIds = new WeakMap<object, string>();
  /** Prompt-cache results of messages whose entry id is not known yet. */
  const messageCacheResults = new WeakMap<object, CacheResult>();
  let hubUsageCapability = false;
  let repoStateScan = 0;
  let sentRepoState = "";
  const MAX_USAGE_SYNC_BATCH = 200;

  function finiteUsageInt(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(1_000_000_000_000, Math.floor(n));
  }

  function finiteUsageCost(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(1_000_000_000_000, n);
  }

  function usageTimestamp(raw: unknown): string {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return new Date(raw > 1e11 ? raw : raw * 1000).toISOString();
    }
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
      return raw.trim();
    }
    return new Date().toISOString();
  }

  function findSessionEntryIdForMessage(ctx: any, message: any): string {
    const entries =
      typeof ctx?.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries() : [];
    if (!Array.isArray(entries)) return "";
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type === "message" && entry.message === message && typeof entry.id === "string" && entry.id) {
        return entry.id;
      }
    }
    // Fallback for session-manager implementations that clone message objects.
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        entry?.type === "message" &&
        entry.message?.role === "assistant" &&
        entry.message?.timestamp === message?.timestamp &&
        entry.message?.provider === message?.provider &&
        entry.message?.model === message?.model &&
        typeof entry.id === "string" &&
        entry.id
      ) {
        return entry.id;
      }
    }
    return "";
  }

  function usageSessionName(ctx: any): string {
    try {
      const name = ctx?.sessionManager?.getSessionName?.();
      if (typeof name === "string" && name.trim()) return name.trim();
    } catch {
      /* session manager unavailable */
    }
    return (process.env.PI_PEER_CNAME || "").trim();
  }

  function usageIsPeer(): boolean {
    const isSubagent = process.env.PI_SUBAGENT_CHILD === "1";
    if (isSubagent) return false;
    const isPodmanPeer = Boolean((process.env.PI_COMS_CONTAINER_NAME || "").trim() || process.env.PI_PODMAN_PEER === "1");
    return isPodmanPeer || isSupervisedPeerMode();
  }

  function usageParentSessionId(): string {
    return (
      (process.env.PI_COMS_PARENT_SESSION_ID || "").trim() ||
      (process.env.PI_PIDASH_PARENT_SESSION_ID || "").trim() ||
      (process.env.__PI_PARENT_SESSION_ID || "").trim()
    );
  }

  function buildUsageRecord(
    ctx: any,
    sessionId: string,
    entryId: string,
    source: { provider?: unknown; model?: unknown; usage?: any; timestamp?: unknown; kind?: unknown; message?: object },
  ): Record<string, unknown> | null {
    const usage = source.usage;
    if (!usage || typeof usage !== "object") return null;
    const cwd = currentCwd(ctx);
    const isPeer = usageIsPeer();
    const provider =
      (typeof source.provider === "string" && source.provider.trim()) ||
      (typeof ctx?.model?.provider === "string" && ctx.model.provider) ||
      "unknown";
    const model =
      (typeof source.model === "string" && source.model.trim()) ||
      (typeof ctx?.model?.id === "string" && ctx.model.id) ||
      "unknown";
    const inputTokens = finiteUsageInt(usage.input);
    const outputTokens = finiteUsageInt(usage.output);
    const cacheReadTokens = finiteUsageInt(usage.cacheRead);
    const cacheWriteTokens = finiteUsageInt(usage.cacheWrite);
    const costUsd = finiteUsageCost(
      typeof usage.cost?.total === "number"
        ? usage.cost.total
        : typeof usage.cost === "number"
          ? usage.cost
          : (usage as any).costUsd,
    );
    const explicitKind = typeof source.kind === "string" ? source.kind.trim() : "";
    const record: Record<string, unknown> = {
      sessionId,
      entryId,
      ts: usageTimestamp(source.timestamp),
      provider,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd,
      cwd,
      project: resolvePeerProject(cwd),
      sessionName: usageSessionName(ctx),
      isPeer,
      parentSessionId: usageParentSessionId(),
    };
    // Explicit `type: "usage"` entries carry their own kind (decision, cron,
    // etc.); message turns derive assistant/peer in the hub from `isPeer`.
    if (explicitKind) record.kind = explicitKind;
    // Whichever event links the message to its entry first sends the record that the hub keeps.
    const judged = source.message && messageCacheResults.get(source.message);
    if (judged) storeCacheResult(sessionId, entryId, judged);
    const cacheResult = judged ?? getCacheResult(sessionId, entryId);
    if (cacheResult) record.cacheResult = cacheResult;
    return record;
  }

  function usageSyncedSet(sessionId: string): Set<string> {
    let set = syncedUsageEntryIds.get(sessionId);
    if (!set) {
      set = new Set();
      syncedUsageEntryIds.set(sessionId, set);
    }
    return set;
  }

  function emitUsageRecord(ctx: any, sessionId: string, record: Record<string, unknown>): boolean {
    const entryId = typeof record.entryId === "string" ? record.entryId : "";
    if (!entryId || !hubUsageCapability || !client?.isConnected()) return false;
    if (usageSyncedSet(sessionId).has(entryId)) return true;
    return client.emitEvent("usage", "usage.record", record, sessionId);
  }

  function ackUsageEntries(sessionId: string, entryIds: unknown): void {
    if (!sessionId || !Array.isArray(entryIds)) return;
    const synced = usageSyncedSet(sessionId);
    for (const entryId of entryIds) {
      if (typeof entryId === "string" && entryId) synced.add(entryId);
    }
  }

  function collectUsageRecords(ctx: any, sessionId: string): Array<Record<string, unknown>> {
    const entries =
      typeof ctx?.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries() : [];
    if (!Array.isArray(entries)) return [];
    const synced = usageSyncedSet(sessionId);
    const records: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "message" && entry.message?.role === "assistant" && entry.message?.usage) {
        const entryId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!entryId || synced.has(entryId)) continue;
        const record = buildUsageRecord(ctx, sessionId, entryId, {
          provider: entry.message.provider,
          model: entry.message.model,
          usage: entry.message.usage,
          timestamp: entry.message.timestamp ?? entry.timestamp,
          message: entry.message,
        });
        if (record) records.push(record);
      } else if (entry.type === "usage" && entry.usage) {
        const entryId = String(entry.id || "").trim();
        if (!entryId || synced.has(entryId)) continue;
        const record = buildUsageRecord(ctx, sessionId, entryId, {
          provider: entry.provider,
          model: entry.model,
          usage: entry.usage,
          timestamp: entry.timestamp,
          kind: entry.kind,
        });
        if (record) records.push(record);
      }
    }
    return records;
  }

  function syncUsageForContext(ctx: any, reason: string): void {
    if (disposed || !hubUsageCapability || !client?.isConnected()) return;
    const sessionId = activeSessionId || resolveCtxSessionId(ctx);
    if (!sessionId) return;
    const records = collectUsageRecords(ctx, sessionId);
    if (records.length === 0) return;
    let sentCount = 0;
    for (let i = 0; i < records.length; i += MAX_USAGE_SYNC_BATCH) {
      const chunk = records.slice(i, i + MAX_USAGE_SYNC_BATCH);
      const sent = client.emitEvent("usage", "usage.sync_batch", { sessionId, records: chunk }, sessionId);
      if (!sent) break;
      sentCount += chunk.length;
    }
    if (sentCount > 0) {
      log.debug("pi_ws_usage_sync_sent", { sessionId, reason, records: sentCount });
    }
  }

  let selfReloadContinuationTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSelfReloadContinuationTimer(): void {
    if (selfReloadContinuationTimer) {
      clearTimeout(selfReloadContinuationTimer);
      selfReloadContinuationTimer = null;
    }
  }

  function clearRespawnTimer(): void {
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
  }

  function clearReloadDispatchTimer(): void {
    if (reloadDispatchTimer) {
      clearTimeout(reloadDispatchTimer);
      reloadDispatchTimer = null;
    }
  }

  function clearPendingReloadWatch(): void {
    if (pendingReloadWatchTimer) {
      clearInterval(pendingReloadWatchTimer);
      pendingReloadWatchTimer = null;
    }
    pendingReloadIdleSinceMs = null;
  }

  function isSupervisedPeerMode(): boolean {
    return (
      process.env.PI_COMS_SUPERVISED_PEER === "1" ||
      process.env.PI_COMS_SUPERVISED === "1"
    );
  }

  function resolveReloadSessionKey(ctx?: any): string {
    const resolved = resolveBridgeSessionKey(ctx);
    return resolved !== DEFAULT_BRIDGE_SESSION_KEY ? resolved : bridgeSessionKey;
  }

  function isTurnCurrentlyBusy(ctx?: any): boolean {
    if (typeof ctx?.isIdle === "function") {
      try {
        return !ctx.isIdle();
      } catch {}
    }
    return sessionBusy;
  }

  function countPendingAsyncAgents(ctx?: any): number {
    return countRunningAsyncAgents(resolveReloadSessionKey(ctx));
  }

  function isSessionCurrentlyBusy(ctx?: any): boolean {
    return isTurnCurrentlyBusy(ctx) || countPendingAsyncAgents(ctx) > 0;
  }

  function scheduleSupervisedReloadExit(force: boolean): void {
    clearReloadDispatchTimer();
    reloadDispatchTimer = setTimeout(() => {
      reloadDispatchTimer = null;
      if (!force && isSessionCurrentlyBusy(lastCtx)) {
        pendingSupervisedReload = true;
        armPendingReloadWatch();
        log.info("pi_ws_session_reload_requeued_busy", {
          sessionId: activeSessionId,
          mode: "supervisor-restart",
          runningAsyncAgents: countPendingAsyncAgents(lastCtx),
        });
        return;
      }
      triggerSupervisedPeerReloadExit();
    }, reloadDispatchDelayMs);
  }

  function tryDrainPendingReload(ctx?: any): boolean {
    if (disposed || (!pendingSupervisedReload && (!pendingInteractiveReload || wsReloadDispatched))) {
      clearPendingReloadWatch();
      return false;
    }
    if (isSessionCurrentlyBusy(ctx ?? lastCtx)) {
      return false;
    }
    clearPendingReloadWatch();
    if (pendingSupervisedReload) {
      pendingSupervisedReload = false;
      scheduleSupervisedReloadExit(false);
      return true;
    }
    if (pendingInteractiveReload && !wsReloadDispatched) {
      dispatchInteractiveWsReload();
      return true;
    }
    return false;
  }

  function armPendingReloadWatch(): void {
    if (disposed || pendingReloadWatchTimer) return;
    pendingReloadIdleSinceMs = null;
    pendingReloadWatchTimer = setInterval(() => {
      if (disposed || (!pendingSupervisedReload && (!pendingInteractiveReload || wsReloadDispatched))) {
        clearPendingReloadWatch();
        return;
      }
      if (isSessionCurrentlyBusy(lastCtx)) {
        pendingReloadIdleSinceMs = null;
        return;
      }
      const now = Date.now();
      pendingReloadIdleSinceMs ??= now;
      if (now - pendingReloadIdleSinceMs >= pendingReloadIdleGraceMs) {
        tryDrainPendingReload(lastCtx);
      }
    }, pendingReloadPollMs);
    pendingReloadWatchTimer.unref?.();
  }

  function dispatchInteractiveWsReload(): void {
    if (disposed || wsReloadDispatched) return;
    wsReloadDispatched = true;
    try {
      pi.sendUserMessage("/ws-reload", {
        expandPromptTemplates: true,
        deliverAs: "followUp",
      });
      log.info("pi_ws_reload_command_dispatched", { sessionId: activeSessionId });
    } catch (err: any) {
      wsReloadDispatched = false;
      pendingInteractiveReload = null;
      log.warn("pi_ws_reload_command_dispatch_failed", {
        sessionId: activeSessionId,
        error: err?.message ?? String(err),
      });
    }
  }

  function triggerSupervisedPeerReloadExit(): void {
    if (disposed) return;
    pendingSupervisedReload = false;
    log.info("pi_ws_supervised_peer_reload_exit", {
      sessionId: activeSessionId,
      exitCode: WS_HUB_PEER_RELOAD_EXIT_CODE,
    });
    disconnectClient();
    doSupervisedReloadExit(WS_HUB_PEER_RELOAD_EXIT_CODE);
  }

  const registeredRpcs = new Map<string, { domain: WsHubDomain; method: string; handler: WsHubRpcHandler }>();
  const registeredCapabilities = new Set<WsHubDomain>(["session", "usage"]);

  function registerExtensionRpc(domain: WsHubDomain, method: string, handler: WsHubRpcHandler): void {
    const key = `${domain}:${method}`;
    registeredRpcs.set(key, { domain, method, handler });
    const addedCap = !registeredCapabilities.has(domain);
    registeredCapabilities.add(domain);
    if (client) {
      client.handleRpc(domain, method, handler);
      if (addedCap) {
        client.updateSession({ capabilities: collectCapabilities(bridgeSessionKey) });
      }
    }
  }

  registerExtensionRpc("session", "reload", async (params) => {
    const force = params?.force === true;
    const continueAfterReload = params?.continueAfterReload === true;
    const runningAsyncAgents = countPendingAsyncAgents(lastCtx);
    const busy = isTurnCurrentlyBusy(lastCtx) || runningAsyncAgents > 0;

    if (isSupervisedPeerMode()) {
      if (busy && !force) {
        pendingSupervisedReload = true;
        armPendingReloadWatch();
        log.info("pi_ws_session_reload_queued", {
          sessionId: activeSessionId,
          mode: "supervisor-restart",
          runningAsyncAgents,
        });
        return { ok: true, reloaded: true, queued: true, mode: "supervisor-restart" };
      }
      pendingSupervisedReload = false;
      clearPendingReloadWatch();
      scheduleSupervisedReloadExit(force);
      log.info("pi_ws_session_reload_scheduled", {
        sessionId: activeSessionId,
        mode: "supervisor-restart",
        force,
      });
      return { ok: true, reloaded: true, queued: false, mode: "supervisor-restart" };
    }

    if (typeof pi.sendUserMessage !== "function") {
      return { ok: false, reloaded: false, reason: "reload_unsupported" };
    }

    const nextTriggerTurn = continueAfterReload || pendingInteractiveReload?.triggerTurn === true;
    const nextSource: "coms_peer_reload" | "ws_reload" =
      continueAfterReload || pendingInteractiveReload?.source === "coms_peer_reload"
        ? "coms_peer_reload"
        : "ws_reload";

    if (busy && !force) {
      pendingInteractiveReload = { force: false, triggerTurn: nextTriggerTurn, source: nextSource };
      armPendingReloadWatch();
      log.info("pi_ws_session_reload_queued", {
        sessionId: activeSessionId,
        mode: "reload",
        runningAsyncAgents,
        continueAfterReload,
        triggerTurn: nextTriggerTurn,
      });
      return { ok: true, reloaded: true, queued: true, mode: "reload" };
    }

    pendingInteractiveReload = { force, triggerTurn: nextTriggerTurn, source: nextSource };
    clearPendingReloadWatch();
    clearReloadDispatchTimer();
    reloadDispatchTimer = setTimeout(() => {
      reloadDispatchTimer = null;
      if (!force && isSessionCurrentlyBusy(lastCtx)) {
        pendingInteractiveReload = { force: false, triggerTurn: nextTriggerTurn, source: nextSource };
        armPendingReloadWatch();
        log.info("pi_ws_session_reload_requeued_busy", {
          sessionId: activeSessionId,
          mode: "reload",
          runningAsyncAgents: countPendingAsyncAgents(lastCtx),
        });
        return;
      }
      dispatchInteractiveWsReload();
    }, reloadDispatchDelayMs);
    log.info("pi_ws_session_reload_scheduled", {
      sessionId: activeSessionId,
      mode: "reload",
      force,
      continueAfterReload,
      triggerTurn: nextTriggerTurn,
    });
    return { ok: true, reloaded: true, queued: false, mode: "reload" };
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("ws-reload", {
      description: "Internal — ws-hub session reload bridge (reloads extensions cleanly in CommandContext when idle)",
      handler: async (_args: string, ctx: any) => {
        const pending = pendingInteractiveReload;
        const force = pending?.force === true;
        const triggerTurn = pending?.triggerTurn === true;
        const source = pending?.source ?? "ws_reload";
        let requeued = false;
        let markedNoticeSessionId: string | null = null;
        try {
          if (!force && typeof ctx?.waitForIdle === "function") {
            let timer: ReturnType<typeof setTimeout> | null = null;
            try {
              await Promise.race([
                ctx.waitForIdle(),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, Math.max(100, waitForIdleTimeoutMs));
                  if (typeof timer.unref === "function") timer.unref();
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
          if (disposed) return;
          if (!force && isSessionCurrentlyBusy(ctx)) {
            if (pendingInteractiveReload) {
              requeued = true;
              wsReloadDispatched = false;
              armPendingReloadWatch();
            }
            log.warn("pi_ws_reload_command_still_busy", {
              sessionId: activeSessionId,
              requeued,
              runningAsyncAgents: countPendingAsyncAgents(ctx),
            });
            return;
          }
          if (typeof ctx?.reload === "function") {
            const targetSessionId = resolveCtxSessionId(ctx) ?? activeSessionId;
            if (pending && targetSessionId) {
              markWsReloadNotice(targetSessionId, { triggerTurn, source });
              markedNoticeSessionId = targetSessionId;
            }
            wsReloadInFlight = true;
            try {
              const res = await ctx.reload();
              if (res === false) {
                if (markedNoticeSessionId) {
                  clearWsReloadNotice(markedNoticeSessionId);
                  markedNoticeSessionId = null;
                }
                log.warn("pi_ws_reload_command_refused", { sessionId: activeSessionId });
              }
            } catch (reloadErr) {
              if (markedNoticeSessionId) {
                clearWsReloadNotice(markedNoticeSessionId);
                markedNoticeSessionId = null;
              }
              throw reloadErr;
            } finally {
              wsReloadInFlight = false;
            }
          }
        } catch (err: any) {
          log.warn("pi_ws_reload_command_failed", {
            sessionId: activeSessionId,
            error: err?.message ?? String(err),
          });
        } finally {
          wsReloadDispatched = false;
          if (!requeued) {
            pendingInteractiveReload = null;
          }
        }
      },
    });
  }

  try {
    pi.events?.on("ws-hub:register-rpc", (data: unknown) => {
      if (!data || typeof data !== "object") return;
      const { domain, method, handler } = data as {
        domain?: unknown;
        method?: unknown;
        handler?: unknown;
      };
      if (!isValidWsHubDomain(domain) || typeof method !== "string" || !method || typeof handler !== "function") {
        return;
      }
      registerExtensionRpc(domain, method, handler as WsHubRpcHandler);
    });

    pi.events?.on("ws-hub:emit-event", (data: unknown) => {
      if (!client?.isConnected() || !data || typeof data !== "object") return;
      const { domain, event, payload } = data as {
        domain?: unknown;
        event?: unknown;
        payload?: unknown;
      };
      if (!isValidWsHubDomain(domain) || typeof event !== "string" || !event) return;
      client.send({
        type: "event",
        domain,
        event,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ts: new Date().toISOString(),
      });
    });

    pi.events?.emit("ws-hub:request-handlers", {});
  } catch (err: any) {
    log.debug("pi_ws_event_bus_init_failed", { error: err?.message ?? String(err) });
  }

  function currentCwd(ctx?: any): string {
    return (typeof ctx?.cwd === "string" && ctx.cwd) || process.cwd();
  }

  function syncRemoteHubStatusSlot(ctx?: any): void {
    const targetCtx = ctx ?? lastCtx;
    const cwd = currentCwd(targetCtx);
    if (!isRemoteHubMode(cwd)) {
      clearSlot("remoteHub", targetCtx);
      clearSlotTooltip("remoteHub");
      return;
    }
    if (isHeadlessChildSession() || !targetCtx?.hasUI) return;

    const remoteHub = resolveConfiguredRemoteHubTarget(cwd);
    const connected = Boolean(remoteHub && client?.isConnected());
    const state: RemoteHubConnectionState = !remoteHub
      ? "unavailable"
      : connected
        ? "connected"
        : remoteHubDisconnected || userStopped || !client
          ? "disconnected"
          : "connecting";
    const info: RemoteHubStatusInfo = {
      url: remoteHub?.wsPeerUrl ?? null,
      host: remoteHub?.host ?? null,
      connected,
      state,
    };
    setSlot("remoteHub", formatRemoteHubStatusBadge(info, targetCtx?.ui?.theme), targetCtx);
    setSlotTooltip("remoteHub", (theme) => buildRemoteHubFooterTooltip(info, theme));
    log.debug("pi_ws_remote_hub_status_slot_synced", {
      state: info.state,
      host: info.host,
      connected: info.connected,
    });
  }

  function clearAttachedRpcHandlers(): void {
    for (const unsub of registeredHandlerUnsubs.splice(0)) {
      try { unsub(); } catch {}
    }
  }

  function collectCapabilities(sessionKey: string): WsHubDomain[] {
    const caps = new Set<WsHubDomain>(registeredCapabilities);
    if (client) {
      for (const cap of client.getCapabilities()) {
        caps.add(cap);
      }
    }
    for (const entry of publishedWsHubRpcHandlers(sessionKey)) {
      caps.add(entry.domain);
    }
    return Array.from(caps);
  }

  function syncAttachedRpcHandlers(notifySessionUpdate: boolean): void {
    clearAttachedRpcHandlers();
    if (!client) return;
    const entries = publishedWsHubRpcHandlers(bridgeSessionKey);
    for (const entry of entries) {
      registeredHandlerUnsubs.push(client.handleRpc(entry.domain, entry.method, entry.handler));
    }
    if (notifySessionUpdate) {
      client.updateSession({ capabilities: collectCapabilities(bridgeSessionKey) });
    }
  }

  function syncWsHubBridge(ctx?: any): void {
    const nextKey = ctx ? resolveBridgeSessionKey(ctx) : bridgeSessionKey;
    if (unregisterBridgeClient && nextKey === bridgeSessionKey) return;
    if (
      client &&
      nextKey !== DEFAULT_BRIDGE_SESSION_KEY &&
      activeSessionId &&
      activeSessionId !== nextKey
    ) {
      disconnectClient();
    }
    unregisterBridgeClient?.();
    bridgeSessionKey = nextKey;
    unregisterBridgeClient = publishWsHubClient(
      () => (disposed ? null : client),
      bridgeSessionKey,
      () => syncAttachedRpcHandlers(true),
      (callerCtx?: unknown) => ensureConnectedSingleFlight(callerCtx ?? lastCtx),
    );
  }

  syncWsHubBridge();

  async function detectRunning(
    cwd: string,
  ): Promise<{ health: PiWsHealthInfo; probeHost: string; explicitUrl?: string } | null> {
    const explicitEnv = resolveExplicitEnvTarget();
    if (explicitEnv) {
      const h = await doProbeHealth(explicitEnv.port, explicitEnv.host);
      if (h?.ok) return { health: h, probeHost: explicitEnv.host, explicitUrl: explicitEnv.wsPeerUrl };
      // Never fall back to local lockfile/localhost probes when PI_WS_URL or PI_WS_HOST is explicitly configured.
      return null;
    }
    const explicit = resolveWsHubConnection();
    if (explicit?.explicit) {
      const h = await doProbeHealth(explicit.port, explicit.host);
      if (h?.ok) return { health: h, probeHost: explicit.host };
    }
    const configuredPort = resolveConfiguredPort(cwd);
    const configuredBind = resolveConfiguredBind(cwd);
    const hostOverride = resolveConfiguredHostOverride();
    if (hostOverride) {
      const h = await doProbeHealth(configuredPort, hostOverride);
      if (h?.ok) return { health: h, probeHost: hostOverride };
    }
    const configuredHost = resolveLocalProbeHost(configuredBind);
    const lock = readLockfile(lockfilePath);
    if (lock) {
      const lockHost = resolveLocalProbeHost(lock.bind ?? configuredBind);
      const h = await doProbeHealth(lock.port, lockHost);
      if (h?.ok) return { health: h, probeHost: lockHost };
    }
    if (!lock || lock.port !== configuredPort) {
      const h = await doProbeHealth(configuredPort, configuredHost);
      if (h?.ok) return { health: h, probeHost: configuredHost };
    }
    return null;
  }

  function disconnectClient(): void {
    clearRespawnTimer();
    clearAttachedRpcHandlers();
    const hadClient = Boolean(client);
    activeSessionId = null;
    if (client) {
      client.close();
      client = null;
    }
    if (hadClient) {
      notifyWsHubClientChanged(null, bridgeSessionKey);
      try {
        pi.events?.emit("ws-hub:client-changed", { sessionKey: bridgeSessionKey, client: null });
      } catch {}
    }
  }

  async function spawnAndWaitForDaemon(cwd: string): Promise<PiWsHealthInfo | null> {
    const port = resolveConfiguredPort(cwd);
    const bind = resolveConfiguredBind(cwd);
    const probeHost = resolveLocalProbeHost(bind);

    doSpawnDaemon({
      serverScript: "pi-ws-server.ts",
      logFile: resolveLogFilePath(),
      env: {
        PI_WS_PORT: String(port),
        PI_WS_BIND: bind,
        PI_WS_LOCKFILE: lockfilePath,
      },
      log: (msg) => log.debug("pi_ws_spawn", { msg }),
    });

    const ready = await waitForDaemon(
      port,
      startupWaitSeconds,
      (msg) => log.debug("pi_ws_wait", { msg }),
      async (p) => Boolean(await doProbeHealth(p, probeHost)),
    );
    if (!ready) {
      log.warn("pi_ws_start_timeout", { port, bind });
      return null;
    }

    return doProbeHealth(port, probeHost);
  }

  function writeStoppedMarker(): void {
    try {
      fs.mkdirSync(path.dirname(stoppedMarkerPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        stoppedMarkerPath,
        JSON.stringify({ stoppedAt: new Date().toISOString(), pid: process.pid }),
        { encoding: "utf8", mode: 0o600 },
      );
      try { fs.chmodSync(stoppedMarkerPath, 0o600); } catch {}
    } catch (err: any) {
      log.warn("pi_ws_stop_marker_write_failed", {
        stoppedMarkerPath,
        error: err?.message ?? String(err),
      });
    }
  }

  function clearStoppedMarker(): void {
    try {
      fs.unlinkSync(stoppedMarkerPath);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        log.warn("pi_ws_stop_marker_clear_failed", {
          stoppedMarkerPath,
          error: err?.message ?? String(err),
        });
      }
    }
  }

  function hasStoppedMarker(): boolean {
    try {
      return fs.existsSync(stoppedMarkerPath);
    } catch {
      return false;
    }
  }

  async function runAutoRespawn(disconnectedClient: WsHubClient): Promise<void> {
    if (disposed || userStopped || client !== disconnectedClient || disconnectedClient.isConnected()) return;
    if (isRemoteHubMode(currentCwd(lastCtx)) || resolveExplicitEnvTarget()) return;
    if (hasStoppedMarker()) {
      log.info("pi_ws_auto_respawn_suppressed_by_stop_marker", { stoppedMarkerPath });
      return;
    }
    if (isHeadlessChildSession() || !hasInteractiveTui(lastCtx)) return;
    if (respawnInFlight) return;

    const run = (async () => {
      const cwd = currentCwd(lastCtx);
      const detected = await detectRunning(cwd);
      if (disposed || userStopped || client !== disconnectedClient || disconnectedClient.isConnected()) return;
      if (hasStoppedMarker()) {
        log.info("pi_ws_auto_respawn_suppressed_by_stop_marker", { stoppedMarkerPath });
        return;
      }
      if (detected?.health.ok) {
        lastHealth = detected.health;
        log.debug("pi_ws_mid_session_disconnect_server_alive", {
          port: detected.health.port,
          bind: detected.health.bind,
        });
        return;
      }

      lastRespawnAt = Date.now();
      log.warn("pi_ws_mid_session_dead_respawning", { cwd });
      const health = await spawnAndWaitForDaemon(cwd);
      if (disposed || userStopped || hasStoppedMarker()) {
        doStopProcess(lockfilePath, health?.pid ?? null);
        return;
      }
      if (health) {
        lastHealth = health;
        log.info("pi_ws_mid_session_respawned", {
          port: health.port,
          bind: health.bind,
          pid: health.pid,
        });
        if (client === disconnectedClient && !disconnectedClient.isConnected()) {
          // Reconnect the existing shared client in place so attached extensions
          // (coms, pidash, confirm) keep their handle and re-register via onWelcome.
          disconnectedClient.connect();
        }
      }
    })()
      .catch((err: any) => {
        log.warn("pi_ws_mid_session_respawn_failed", { error: err?.message ?? String(err) });
      })
      .finally(() => {
        if (respawnInFlight === run) respawnInFlight = null;
      });
    respawnInFlight = run;
    await run;
  }

  function scheduleAutoRespawn(disconnectedClient: WsHubClient): void {
    if (disposed || userStopped || client !== disconnectedClient) return;
    if (isRemoteHubMode(currentCwd(lastCtx)) || resolveExplicitEnvTarget()) return;
    if (hasStoppedMarker()) {
      log.info("pi_ws_auto_respawn_suppressed_by_stop_marker", { stoppedMarkerPath });
      return;
    }
    if (isHeadlessChildSession() || !hasInteractiveTui(lastCtx)) return;
    if (respawnInFlight || respawnTimer) return;

    const cooldownRemaining =
      lastRespawnAt > 0 ? Math.max(0, respawnCooldownMs - (Date.now() - lastRespawnAt)) : 0;
    const delayMs = Math.max(respawnProbeDelayMs, cooldownRemaining);
    respawnTimer = setTimeout(() => {
      respawnTimer = null;
      void runAutoRespawn(disconnectedClient);
    }, delayMs);
    if (typeof respawnTimer.unref === "function") respawnTimer.unref();
  }

  /** Report repo identity and Git state; the Status Page has no other source for a repo on another machine. */
  async function syncRepoState(ctx: any): Promise<void> {
    // The Status Page reads the repos of its own machine from disk.
    if (process.env.PI_SUBAGENT_CHILD === "1" || !isRemoteHubMode(currentCwd(ctx))) return;
    const target = client;
    const scan = ++repoStateScan;
    const repo = await collectRepoState(currentCwd(ctx));
    if (disposed || !target || client !== target || scan !== repoStateScan || !repo) return;
    const serialized = JSON.stringify(repo);
    if (serialized === sentRepoState) return;
    if (!target.updateSession({ repo })) return;
    sentRepoState = serialized;
    log.debug("pi_ws_repo_state_sent", { origin: repo.origin ?? null, worktrees: repo.worktrees.length });
  }

  function connectPeer(
    ctx: any,
    port: number,
    bind: string,
    probeHostOverride?: string,
    wsUrlOverride?: string,
    tokenOverride?: string,
  ): void {
    if (disposed) return;
    disconnectClient();
    remoteHubDisconnected = false;
    syncWsHubBridge(ctx);
    const cwd = currentCwd(ctx);
    const project = resolvePeerProject(cwd);
    const sessionId =
      (typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : null) ||
      process.env.PI_SESSION_ID ||
      (fallbackSessionId ??= crypto.randomUUID());
    activeSessionId = sessionId;
    const probeHost = probeHostOverride || resolveConfiguredHostOverride() || resolveLocalProbeHost(bind);
    const url = wsUrlOverride || `ws://${formatHostForUrl(probeHost)}:${port}/ws/peer`;
    const resolvedToken =
      tokenOverride?.trim() ||
      process.env.PI_WS_REMOTE_TOKEN?.trim() ||
      process.env.PI_WS_TOKEN?.trim() ||
      undefined;
    const modelId = typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    const branch = getGitBranch(cwd) || undefined;
    const isSubagentChild = process.env.PI_SUBAGENT_CHILD === "1";
    const cname = !isSubagentChild ? ((process.env.PI_PEER_CNAME || "").trim() || undefined) : undefined;
    const purpose = !isSubagentChild ? ((process.env.PI_PEER_PURPOSE || "").trim() || undefined) : undefined;
    const parentSessionId = isSubagentChild
      ? ((process.env.PI_PIDASH_PARENT_SESSION_ID || process.env.__PI_PARENT_SESSION_ID || "").trim() || undefined)
      : undefined;
    const subagentAgent = isSubagentChild ? ((process.env.PI_AGENT_NAME || "").trim() || undefined) : undefined;
    const subagentName = isSubagentChild ? ((process.env.PI_SUBAGENT_NAME || "").trim() || undefined) : undefined;
    const containerName = (process.env.PI_COMS_CONTAINER_NAME || "").trim() || undefined;
    const isPodmanPeer = Boolean(containerName || process.env.PI_PODMAN_PEER === "1");
    const isSupervisedPeer = !isSubagentChild && (process.env.PI_COMS_SUPERVISED_PEER === "1" || process.env.PI_COMS_SUPERVISED === "1");
    const rawRexBlock = !isSupervisedPeer && !isSubagentChild && !isRemoteHubMode(cwd)
      ? (process.env.REX_BLOCK || "").trim()
      : "";
    const rexBlock = rawRexBlock && /^[A-Za-z0-9._:-]{1,128}$/.test(rawRexBlock) ? rawRexBlock : undefined;

    const connectedClient = createWsHubClient({
      url,
      ...(isPodmanPeer || isRemoteHubMode(cwd)
        ? {
            resolveUrl: () =>
              readWsHubEndpointOverride(resolvePiAgentDir(), (process.env.PI_COMS_INSTANCE_ID || "").trim() || undefined),
          }
        : {}),
      token: resolvedToken,
      ...(isSupervisedPeer && Boolean(resolvedToken)
        ? {
            onAuthRevoked: (info) => {
              log.warn("pi_ws_supervised_peer_auth_revoked_exiting", {
                sessionId,
                url,
                code: info.code ?? null,
                statusCode: info.statusCode ?? null,
                reason: info.reason ?? null,
                exitCode: 43,
              });
              disconnectClient();
              (opts.exitProcess ?? process.exit)(43);
            },
          }
        : {}),
      ...(isRemoteHubMode(cwd) && !isSupervisedPeer
        ? {
            onAuthRevoked: ({ statusCode }) => {
              log.error("pi_ws_remote_hub_refused", { url, statusCode: statusCode ?? null, hasToken: Boolean(resolvedToken) });
              if (!isLiveExtensionCtx(ctx) || !ctx.hasUI) return;
              ctx.ui.notify(
                resolvedToken
                  ? `The hub at ${url} refuses pi_ws_remote_token. Copy the token from /coms-machines on the machine of the hub.`
                  : `The hub at ${url} needs a token. Set pi_ws_remote_token; /coms-machines on the machine of the hub shows it.`,
                "error",
              );
            },
          }
        : {}),
      hello: {
        sessionId,
        project,
        cwd,
        ...(cname ? { cname } : {}),
        ...(purpose ? { purpose } : {}),
        machine: containerName || os.hostname(),
        hostname: os.hostname(),
        backend: isPodmanPeer ? "podman" : "native",
        supervised: isSupervisedPeer,
        pid: process.pid,
        ...(branch ? { branch } : {}),
        ...(modelId ? { model: modelId } : {}),
        ...(isSubagentChild ? { subagentChild: true } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(subagentAgent ? { subagentAgent } : {}),
        ...(subagentName ? { subagentName } : {}),
        ...(rexBlock ? { rexBlock } : {}),
        capabilities: collectCapabilities(bridgeSessionKey),
      },
      reconnect: true,
    });
    client = connectedClient;
    sentRepoState = "";
    syncAttachedRpcHandlers(false);
    for (const { domain, method, handler } of registeredRpcs.values()) {
      connectedClient.handleRpc(domain, method, handler);
    }
    connectedClient.onEvent((ev) => {
      if (ev.domain !== "usage" || ev.event !== "usage.ack") return;
      const ackSessionId = ev.sessionId || activeSessionId || sessionId;
      ackUsageEntries(ackSessionId, (ev.payload as any)?.entryIds);
    });
    connectedClient.onWelcome((w) => {
      clearRespawnTimer();
      hubUsageCapability = Array.isArray(w.capabilities) && w.capabilities.includes("usage");
      log.debug("pi_ws_usage_capability", { usage: hubUsageCapability });
      const syncedSessionId = w.sessionId || sessionId;
      if (syncedSessionId) syncedUsageEntryIds.delete(syncedSessionId);
      syncUsageForContext(lastCtx ?? ctx, "welcome");
      void syncRepoState(lastCtx ?? ctx);
      log.info("pi_ws_peer_connected", { serverId: w.serverId, sessionId: w.sessionId, port, bind });
      try {
        pi.events?.emit("ws-hub:connected", {
          sessionKey: bridgeSessionKey,
          sessionId: w.sessionId,
          serverId: w.serverId,
          client: connectedClient,
        });
      } catch {}
      if (client === connectedClient && !disposed) {
        remoteHubDisconnected = false;
        syncRemoteHubStatusSlot(lastCtx ?? ctx);
      }
    });
    connectedClient.onDisconnect(() => {
      hubUsageCapability = false;
      if (client === connectedClient && !disposed) {
        remoteHubDisconnected = true;
        syncRemoteHubStatusSlot(lastCtx ?? ctx);
      }
      scheduleAutoRespawn(connectedClient);
    });
    connectedClient.connect();
    syncRemoteHubStatusSlot(ctx);
    notifyWsHubClientChanged(connectedClient, bridgeSessionKey);
    try {
      pi.events?.emit("ws-hub:client-changed", {
        sessionKey: bridgeSessionKey,
        sessionId,
        client: connectedClient,
      });
      pi.events?.emit("ws-hub:client-ready", {
        sessionKey: bridgeSessionKey,
        client: connectedClient,
        sessionId,
      });
    } catch {}
  }

  function resolveCtxSessionId(ctx: any): string | null {
    return (
      (typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : null) ||
      process.env.PI_SESSION_ID ||
      null
    );
  }

  function ensureConnectedSingleFlight(ctx: any): Promise<WsHubClient | null> {
    if (disposed) return Promise.resolve(null);
    const effectiveCtx = ctx ?? lastCtx;
    if (effectiveCtx) lastCtx = effectiveCtx;
    const requestedSessionId = resolveCtxSessionId(effectiveCtx);
    if (client && (!requestedSessionId || !activeSessionId || requestedSessionId === activeSessionId)) {
      if (effectiveCtx) syncWsHubBridge(effectiveCtx);
      return Promise.resolve(client);
    }
    if (inFlightConnect) return inFlightConnect;
    const run = (async (): Promise<WsHubClient | null> => {
      if (effectiveCtx) syncWsHubBridge(effectiveCtx);
      const canSpawn = !isHeadlessChildSession() && hasInteractiveTui(effectiveCtx);
      try {
        lastHealth = await ensureRunningAndConnect(effectiveCtx, canSpawn);
      } catch (err: any) {
        log.warn("pi_ws_session_start_failed", { error: err?.message ?? String(err) });
      }
      return disposed ? null : client;
    })().finally(() => {
      if (inFlightConnect === run) inFlightConnect = null;
    });
    inFlightConnect = run;
    return run;
  }

  /** With a remote hub in the global settings nothing runs here. An address from a shell counts for that shell only. */
  function stopHubOfThisMachine(): void {
    if (isHeadlessChildSession() || !hasInteractiveTui(lastCtx) || !(opts.hasGlobalRemoteHub ?? hasGlobalRemoteHub)()) return;
    const pid = readLockfile(lockfilePath)?.pid;
    if (!pid) return;
    log.info("pi_ws_local_hub_stopped_for_remote_hub", { pid });
    doStopProcess(lockfilePath, pid);
  }

  async function ensureRunningAndConnect(ctx: any, allowSpawn: boolean): Promise<PiWsHealthInfo | null> {
    const disableEnv = (process.env.PI_WS_DISABLE || "").trim().toLowerCase();
    if (disableEnv === "1" || disableEnv === "true" || disableEnv === "yes") return null;
    const cwd = currentCwd(ctx);
    if (isRemoteHubMode(cwd)) {
      stopHubOfThisMachine();
      const remoteHub = resolveConfiguredRemoteHubTarget(cwd);
      if (!remoteHub) {
        log.warn("pi_ws_remote_hub_target_unavailable", { cwd });
        return null;
      }
      log.info("pi_ws_remote_hub_mode", {
        url: remoteHub.wsPeerUrl,
        host: remoteHub.host,
        port: remoteHub.port,
        hasToken: Boolean(remoteHub.token),
      });
      connectPeer(ctx, remoteHub.port, resolveConfiguredBind(cwd), remoteHub.host, remoteHub.wsPeerUrl, remoteHub.token);
      return null;
    }
    const detected = await detectRunning(cwd);
    if (detected) {
      connectPeer(ctx, detected.health.port, detected.health.bind, detected.probeHost, detected.explicitUrl);
      return detected.health;
    }
    const explicitEnv = resolveExplicitEnvTarget();
    if (explicitEnv) {
      log.info("pi_ws_explicit_target_unavailable_arming_reconnect", {
        host: explicitEnv.host,
        port: explicitEnv.port,
        url: explicitEnv.wsPeerUrl,
      });
      connectPeer(ctx, explicitEnv.port, resolveConfiguredBind(cwd), explicitEnv.host, explicitEnv.wsPeerUrl);
      return null;
    }
    const stoppedByMarker = allowSpawn && hasStoppedMarker();
    if (!allowSpawn || stoppedByMarker) {
      if (stoppedByMarker) {
        log.info("pi_ws_start_suppressed_by_stop_marker", { stoppedMarkerPath });
      }
      // Non-spawning peers (e.g. supervised RPC peers) still arm a reconnecting client
      // so they attach automatically if `pi-ws-server` starts moments later.
      const explicit = resolveWsHubConnection();
      if (explicit?.explicit) {
        connectPeer(ctx, explicit.port, resolveConfiguredBind(cwd), explicit.host, explicit.wsPeerUrl);
      } else {
        connectPeer(ctx, resolveConfiguredPort(cwd), resolveConfiguredBind(cwd));
      }
      return null;
    }

    const health = await spawnAndWaitForDaemon(cwd);
    if (health) {
      connectPeer(ctx, health.port, health.bind);
    }
    return health;
  }

  const executeAction = async (
    action: DaemonAction,
    ctx: any,
    opts?: { notifyProgress?: boolean },
  ): Promise<DaemonActionResult> => {
    const cwd = currentCwd(ctx ?? lastCtx);
    const notify = (text: string, level: "info" | "warning" | "error" = "info") => {
      if (opts?.notifyProgress !== false && ctx?.hasUI) {
        ctx.ui.notify(text, level);
      }
    };

    if (isRemoteHubMode(cwd)) {
      if (action !== "status") stopHubOfThisMachine();
      const remoteHub = resolveConfiguredRemoteHubTarget(cwd);
      if (!remoteHub) {
        log.warn("pi_ws_action_remote_hub_target_unavailable", { action, cwd });
        if (action === "stop") {
          userStopped = true;
          remoteHubDisconnected = true;
          clearRespawnTimer();
          disconnectClient();
        }
        syncRemoteHubStatusSlot(ctx ?? lastCtx);
        const text =
          "pi-ws-server: remote_hub_mode target is unavailable or invalid (check pi_ws_remote_url / PI_WS_DISABLE; local daemon disabled).";
        if (action !== "status") {
          notify(text, action === "stop" ? "warning" : "error");
        }
        return { ok: false, running: false, connected: false, port: null, text };
      }
      log.info("pi_ws_action_remote_hub_mode", { action, url: remoteHub.wsPeerUrl });
      if (action === "status") {
        syncRemoteHubStatusSlot(ctx ?? lastCtx);
        const text = `pi-ws-server: remote_hub_mode (target ${remoteHub.wsPeerUrl}, connected=${Boolean(client?.isConnected())}; local daemon disabled).`;
        return {
          ok: true,
          running: Boolean(client?.isConnected()),
          connected: Boolean(client?.isConnected()),
          port: remoteHub.port,
          remote: true,
          text,
        };
      }
      if (action === "stop") {
        userStopped = true;
        remoteHubDisconnected = true;
        clearRespawnTimer();
        disconnectClient();
        syncRemoteHubStatusSlot(ctx ?? lastCtx);
        const text = `pi-ws-server: remote_hub_mode — disconnected from ${remoteHub.wsPeerUrl} (no local daemon to stop).`;
        notify(text, "info");
        return { ok: true, running: false, connected: false, port: null, text };
      }
      // start / restart: reconnect directly to the remote hub without spawning any local daemon
      userStopped = false;
      remoteHubDisconnected = false;
      clearRespawnTimer();
      connectPeer(ctx ?? lastCtx, remoteHub.port, resolveConfiguredBind(cwd), remoteHub.host, remoteHub.wsPeerUrl, remoteHub.token);
      const text = `pi-ws-server: remote_hub_mode — connecting to ${remoteHub.wsPeerUrl} (local daemon spawn skipped).`;
      notify(text, "info");
      return {
        ok: true,
        running: true,
        connected: Boolean(client?.isConnected()),
        port: remoteHub.port,
        text,
      };
    }

    syncRemoteHubStatusSlot(ctx ?? lastCtx);

    if (action === "status") {
      const detected = await detectRunning(cwd);
      const hasHubToken = Boolean(getPiWsHubToken(cwd));
      if (!detected) {
        const port = resolveConfiguredPort(cwd);
        const bind = resolveConfiguredBind(cwd);
        const text = `pi-ws-server is stopped (configured: ${bind}:${port}; hub token: ${hasHubToken ? "configured (view in /coms-machines or /pi-config-settings)" : "unset"}).`;
        return { ok: true, running: false, connected: false, port: null, text };
      }
      const h = detected.health;
      const url = resolveReachableUrl({ bind: h.bind, port: h.port }).url;
      const text = `pi-ws-server is running at ${url} (bind ${h.bind}, pid ${h.pid ?? "?"}, sessions=${h.sessions}, peers=${h.peers}, clients=${h.clients}, connected=${Boolean(client?.isConnected())}; hub token: ${hasHubToken ? "configured (view in /coms-machines or /pi-config-settings)" : "unset"}).`;
      return {
        ok: true,
        running: true,
        connected: Boolean(client?.isConnected()),
        port: h.port,
        text,
      };
    }

    if (action === "stop") {
      userStopped = true;
      writeStoppedMarker();
      clearRespawnTimer();
      disconnectClient();
      const detected = await detectRunning(cwd);
      doStopProcess(lockfilePath, detected?.health.pid ?? null);
      const text = "pi-ws-server stopped.";
      notify(text, "info");
      return { ok: true, running: false, connected: false, port: null, text };
    }

    if (action === "restart") {
      userStopped = false;
      clearStoppedMarker();
      clearRespawnTimer();
      disconnectClient();
      const detected = await detectRunning(cwd);
      doStopProcess(lockfilePath, detected?.health.pid ?? null);
      await new Promise((r) => setTimeout(r, 400));
      const health = await ensureRunningAndConnect(ctx ?? lastCtx, true);
      if (!health) {
        const text = "Failed to restart pi-ws-server.";
        notify(text, "error");
        return { ok: false, running: false, connected: false, port: null, text };
      }
      const url = resolveReachableUrl({ bind: health.bind, port: health.port }).url;
      const text = `pi-ws-server restarted at ${url} (bind ${health.bind}, pid ${health.pid ?? "?"}).`;
      notify(text, "info");
      return { ok: true, running: true, connected: Boolean(client?.isConnected()), port: health.port, text };
    }

    // action === "start"
    userStopped = false;
    clearStoppedMarker();
    clearRespawnTimer();
    const health = await ensureRunningAndConnect(ctx ?? lastCtx, true);
    if (!health) {
      const text = "Failed to start pi-ws-server.";
      notify(text, "error");
      return { ok: false, running: false, connected: false, port: null, text };
    }
    const url = resolveReachableUrl({ bind: health.bind, port: health.port }).url;
    const text = `pi-ws-server running at ${url} (bind ${health.bind}, pid ${health.pid ?? "?"}).`;
    notify(text, "info");
    return { ok: true, running: true, connected: Boolean(client?.isConnected()), port: health.port, text };
  };

  registerDaemonCommand(
    pi,
    "pi-ws",
    async (args, ctx) => {
      const raw = (args || "").trim().toLowerCase();
      const action: DaemonAction =
        raw === "start" || raw === "stop" || raw === "restart" || raw === "status" ? raw : "status";
      const res = await executeAction(action, ctx, { notifyProgress: false });
      if (ctx?.hasUI) {
        ctx.ui.notify(res.text, res.ok ? "info" : "error");
      }
    },
    executeAction,
  );

  const unsubSettings = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pi_ws_port", "pi_ws_bind", "pi_ws_remote_url", "pi_ws_remote_token"]),
    async () => {
      if (disposed || !lastCtx) return;
      clearSettingsCache();
      await executeAction("restart", lastCtx, { notifyProgress: false });
      syncRemoteHubStatusSlot(lastCtx);
    },
    { isDisposed: () => disposed, getCtx: () => lastCtx },
  );

  const unsubRemoteMachinesSettings = subscribeDaemonSettingsChanged(
    pi,
    new Set(["remote_machines_enabled"]),
    async () => {
      if (disposed || !lastCtx) return;
      clearSettingsCache();
      if (isRemoteMachinesEnabled(currentCwd(lastCtx))) return;
      if (!client?.isConnected()) return;
      try {
        await client.rpc("machines", "enforce_disabled", {});
      } catch (err: any) {
        log.debug("pi_ws_enforce_remote_machines_disabled_failed", {
          error: err?.message ?? String(err),
        });
      }
    },
    { isDisposed: () => disposed, getCtx: () => lastCtx },
  );

  pi.on("session_start", async (event, ctx) => {
    disposed = false;
    userStopped = false;
    remoteHubDisconnected = false;
    sessionBusy = false;
    pendingInteractiveReload = null;
    wsReloadDispatched = false;
    pendingSupervisedReload = false;
    clearRespawnTimer();
    clearReloadDispatchTimer();
    clearPendingReloadWatch();
    clearSelfReloadContinuationTimer();
    const reason = (event as any)?.reason ?? "startup";
    const startSessionId = resolveCtxSessionId(ctx) ?? activeSessionId;
    if (reason !== "reload") {
      clearWsReloadNotice(startSessionId);
    }
    if (reason === "new") {
      fallbackSessionId = null;
    }
    lastCtx = ctx;
    syncWsHubBridge(ctx);
    const isInteractive = Boolean(ctx?.hasUI) && !isHeadlessChildSession();
    await ensureConnectedSingleFlight(ctx);
    syncUsageForContext(ctx, `session_start:${reason}`);
    syncRemoteHubStatusSlot(ctx);
    const health = lastHealth;
    if (isInteractive && (reason === "startup" || reason === "reload" || reason === "new")) {
      const cwd = currentCwd(ctx);
      const remoteHub = resolveConfiguredRemoteHubTarget(cwd);
      const content = isRemoteHubMode(cwd)
        ? remoteHub
          ? `pi-ws-server: remote_hub_mode (${remoteHub.wsPeerUrl}; local daemons disabled)`
          : "pi-ws-server: remote_hub_mode (target unavailable; local daemons disabled)"
        : (() => {
            const bind = health?.bind ?? resolveConfiguredBind(cwd);
            const port = health?.port ?? resolveConfiguredPort(cwd);
            const reachable = resolveReachableUrl({ bind, port }).url;
            return health
              ? `pi-ws-server: running at ${reachable} (bind ${bind})`
              : `pi-ws-server: stopped (${reachable}, bind ${bind})`;
          })();
      try {
        pi.sendMessage({ customType: "pi-ws-status", content, display: true }, { triggerTurn: false });
      } catch (err: any) {
        log.warn("pi_ws_status_message_failed", { error: err?.message ?? String(err) });
      }
    }
    if (reason === "reload" && !disposed) {
      const noticeSid = resolveCtxSessionId(ctx) ?? activeSessionId ?? startSessionId;
      const pendingNotice = peekWsReloadNotice(noticeSid);
      if (pendingNotice) {
        const capturedCtx = ctx;
        const capturedSessionId = noticeSid;
        selfReloadContinuationTimer = setTimeout(async () => {
          selfReloadContinuationTimer = null;
          if (!disposed && pendingNotice.triggerTurn) await waitForMcpSettled(pi);
          if (disposed || !isLiveExtensionCtx(capturedCtx)) {
            log.debug("pi_ws_reload_notice_skipped_stale", {
              sessionId: capturedSessionId,
              disposed,
            });
            return;
          }
          const delivered = consumeWsReloadNotice(capturedSessionId);
          if (!delivered) return;
          try {
            if (delivered.triggerTurn) {
              pi.sendMessage(
                {
                  customType: "ws-reload-done",
                  content: "Runtime reloaded — continue pending work on the new code.",
                  display: true,
                  details: { source: delivered.source, triggerTurn: true },
                },
                { triggerTurn: true, deliverAs: "followUp" },
              );
            } else {
              pi.sendMessage(
                {
                  customType: "ws-reload-done",
                  content: "Runtime reloaded (extensions refreshed).",
                  display: true,
                  details: { source: delivered.source, triggerTurn: false },
                },
                { triggerTurn: false },
              );
            }
            log.info("pi_ws_reload_notice_sent", {
              sessionId: capturedSessionId,
              source: delivered.source,
              triggerTurn: delivered.triggerTurn,
            });
          } catch (err: any) {
            log.error("pi_ws_reload_notice_failed", {
              sessionId: capturedSessionId,
              source: delivered.source,
              triggerTurn: delivered.triggerTurn,
              error: err?.message ?? String(err),
            });
          }
        }, selfReloadContinuationDelayMs);
        selfReloadContinuationTimer.unref?.();
      }
    }
    if (process.env.PI_PEER_RELOADED === "1" && !disposed) {
      delete process.env.PI_PEER_RELOADED;
      const peerSessionId = resolveCtxSessionId(ctx) ?? activeSessionId ?? startSessionId;
      try {
        pi.sendMessage(
          {
            customType: "ws-reload-done",
            content: "Runtime reloaded (extensions refreshed).",
            display: true,
            details: { source: "supervised_peer_reload", triggerTurn: false },
          },
          { triggerTurn: false },
        );
        log.info("pi_ws_supervised_peer_reload_notice_sent", { sessionId: peerSessionId });
      } catch (err: any) {
        log.warn("pi_ws_supervised_peer_reload_notice_failed", {
          sessionId: peerSessionId,
          error: err?.message ?? String(err),
        });
      }
    }
  });

  pi.on("model_select", (event: any, ctx: any) => {
    lastCtx = ctx;
    const modelId = typeof event?.model?.id === "string" ? event.model.id : typeof ctx?.model?.id === "string" ? ctx.model.id : undefined;
    if (modelId && client) {
      client.updateSession({ model: modelId });
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    lastCtx = ctx;
    sessionBusy = true;
    pendingReloadIdleSinceMs = null;
    if (client) {
      const branch = getGitBranch(currentCwd(ctx)) || undefined;
      client.updateSession({ status: "working", ...(branch ? { branch } : {}) });
    }
  });

  /** Run cache bookkeeping; it must never disturb a request. */
  function trackCache<T>(ctx: any, track: (sessionId: string) => T): T | null {
    try {
      const sessionId = activeSessionId || resolveCtxSessionId(ctx);
      return sessionId ? track(sessionId) : null;
    } catch (err: any) {
      log.warn("pi_ws_cache_tracking_failed", { error: err?.message ?? String(err) });
      return null;
    }
  }
  pi.on("before_provider_request", (event, ctx) => {
    trackCache(ctx, (sessionId) => recordRequest(sessionId, event.payload, `${ctx.model?.provider}/${ctx.model?.id}`));
  });
  pi.on("session_compact", (_event, ctx) => { trackCache(ctx, (sessionId) => noteHistoryRewrite(sessionId, "compaction")); });
  pi.on("session_tree", (_event, ctx) => { trackCache(ctx, (sessionId) => noteHistoryRewrite(sessionId, "branch")); });

  pi.on("message_end", (event: any, ctx: any) => {
    const message = event?.message;
    if (!message || message.role !== "assistant" || !message.usage) return;
    const sessionId = activeSessionId || resolveCtxSessionId(ctx);
    if (!sessionId) return;
    const cacheResult = trackCache(ctx, () => finishRequest(sessionId, message.usage));
    if (cacheResult) messageCacheResults.set(message, cacheResult);

    const emitForEntry = (entryId: string): void => {
      if (!entryId) return;
      messageUsageEntryIds.set(message, entryId);
      const record = buildUsageRecord(ctx, sessionId, entryId, {
        provider: message.provider,
        model: message.model,
        usage: message.usage,
        timestamp: message.timestamp,
        message,
      });
      if (record) emitUsageRecord(ctx, sessionId, record);
    };

    const explicitEntryId =
      (typeof event?.entryId === "string" && event.entryId.trim()) ||
      (typeof event?.messageEntryId === "string" && event.messageEntryId.trim()) ||
      "";
    if (explicitEntryId) {
      emitForEntry(explicitEntryId);
      return;
    }
    const cachedEntryId = messageUsageEntryIds.get(message);
    if (cachedEntryId) {
      emitForEntry(cachedEntryId);
      return;
    }
    const immediateEntryId = findSessionEntryIdForMessage(ctx, message);
    if (immediateEntryId) {
      emitForEntry(immediateEntryId);
      return;
    }
    // Pi persists the assistant entry after message_end handlers return. Resolve
    // the real entry id on the next check phase so live and replayed turns share
    // one idempotency key (and identical messages never collapse together).
    setImmediate(() => {
      if (disposed) return;
      const resolved = findSessionEntryIdForMessage(ctx, message);
      if (resolved) emitForEntry(resolved);
    }).unref?.();
  });

  pi.on("turn_end", (event: any, ctx: any) => {
    const message = event?.message;
    const entryId = typeof event?.messageEntryId === "string" ? event.messageEntryId.trim() : "";
    if (!message || message.role !== "assistant" || !message.usage || !entryId) return;
    const sessionId = activeSessionId || resolveCtxSessionId(ctx);
    if (!sessionId) return;
    messageUsageEntryIds.set(message, entryId);
    const record = buildUsageRecord(ctx, sessionId, entryId, {
      provider: message.provider,
      model: message.model,
      usage: message.usage,
      timestamp: message.timestamp,
      message,
    });
    if (record) emitUsageRecord(ctx, sessionId, record);
  });

  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    sessionBusy = false;
    syncUsageForContext(ctx, "agent_end");
    if (client) {
      const branch = getGitBranch(currentCwd(ctx)) || undefined;
      client.updateSession({ status: "idle", ...(branch ? { branch } : {}) });
      void syncRepoState(ctx);
    }
    if (pendingSupervisedReload || (pendingInteractiveReload && !wsReloadDispatched)) {
      if (!tryDrainPendingReload(ctx)) {
        armPendingReloadWatch();
        log.info("pi_ws_session_reload_deferred_async", {
          sessionId: activeSessionId,
          runningAsyncAgents: countPendingAsyncAgents(ctx),
        });
      }
    }
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    remoteHubDisconnected = false;
    sessionBusy = false;
    pendingInteractiveReload = null;
    wsReloadDispatched = false;
    pendingSupervisedReload = false;
    clearRespawnTimer();
    clearReloadDispatchTimer();
    clearPendingReloadWatch();
    const hadPendingNoticeTimer = selfReloadContinuationTimer !== null;
    clearSelfReloadContinuationTimer();
    if (!wsReloadInFlight && !hadPendingNoticeTimer) {
      clearWsReloadNotice(activeSessionId ?? resolveCtxSessionId(lastCtx));
    }
    inFlightConnect = null;
    lastHealth = null;
    fallbackSessionId = null;
    hubUsageCapability = false;
    syncedUsageEntryIds.clear();
    unsubSettings();
    unsubRemoteMachinesSettings();
    unregisterBridgeClient?.();
    unregisterBridgeClient = null;
    clearSlot("remoteHub", lastCtx);
    clearSlotTooltip("remoteHub");
    disconnectClient();
  });
}

export default function (pi: ExtensionAPI): void {
  registerWsHub(pi);
}
