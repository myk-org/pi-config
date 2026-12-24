/**
 * Read-only HTTP JSON API surface for PiDash (`/api/*`).
 *
 * Exposes 17 authoritative read-only endpoints (plus preserved `/api/podman-build-status`)
 * for external scripts, status bars, and dashboards without requiring them to scrape
 * internal `.pi/` files:
 *   1.  GET /api/peers?project=<slug|*>&format=array
 *   2.  GET /api/worktrees?cwd=<repo>
 *   3.  GET /api/tasks?cwd=<repo>&project=<slug|*>&session=<id>&assignee=<user|llm|all>
 *   4.  GET /api/agents?session=<id>&cwd=<repo>
 *   5.  GET /api/crons?cwd=<repo>
 *   6.  GET /api/settings?cwd=<repo>&category=<cat>&only_overrides=true
 *   7.  GET /api/memory?cwd=<repo>
 *   8.  GET /api/review?cwd=<repo>
 *   9.  GET /api/trail?cwd=<repo>&session=<id>
 *   10. GET /api/skills?cwd=<repo>
 *   11. GET /api/daemons?cwd=<repo>
 *   12. GET /api/security?cwd=<repo>
 *   13. GET /api/version
 *   14. GET /api/status?cwd=<repo>&project=<slug|*>
 *   15. GET /api/usage?period=all|today|7d|30d&from=YYYY-MM-DD&to=YYYY-MM-DD
 *   16. GET /api/discord
 *   17. GET /api/decision-model?cwd=<repo>
 *   18. GET /api/machines
 *   +   GET /api/podman-build-status
 *
 * Security & runtime invariants:
 * - Honors `pidash_bind` (`deps.getBind?.()`, default `127.0.0.1`): strictly loopback-only
 *   when bound loopback (`isLoopbackAddress`, loopback `Host`, loopback `Origin`); when
 *   bound non-loopback (`0.0.0.0`, `::`, or concrete LAN/Tailscale IP), allows clients on
 *   that bind while enforcing anti-DNS-rebinding IP/localhost `Host` and same-origin `Origin`.
 * - Strictly GET-only (HTTP 405 with `Allow: GET` for non-GET methods, including OPTIONS).
 * - Strictly read-only: SQLite databases opened with `{ readOnly: true }`, zero LLM/MCP/
 *   external network calls, zero directory/DB/marker creation or
 *   legacy migration on missing `.pi/` state, zero secrets or private tool/prompt outputs.
 * - Standalone daemon safe: zero runtime imports from `@earendil-works/*` or `typebox`.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { RuntimeCronSnapshot } from "./ws-hub/runtime-handler.ts";

import {
  DEFAULT_BIND_ADDRESS,
  isAllowedDaemonOrigin,
  isLoopbackBindAddress,
  isLoopbackOrigin,
  isValidDaemonHostHeader,
  parseBindAddress,
  resolveLanIpv4,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../extensions/shared/lan-host.ts";
import { readGlobalAfkPresence, resolveGlobalAfkFilePath } from "../extensions/shared/afk-presence.ts";
import { readLogLimits } from "../extensions/shared/file-logger.ts";
import type { LogLimits } from "../extensions/shared/log-limits.ts";
import { readLastLogSweep, type LogSweepResult } from "../extensions/shared/log-retention.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { extractAgentDirFromArgv, normalizeAgentDir } from "../extensions/shared/pi-agent-dir-parser.mjs";
import { MIN_PI_VERSION, getPiVersion } from "../extensions/shared/pi-version.ts";
import { hasRequireBeforeWork, readFrontmatterBlock } from "../extensions/shared/skill-frontmatter.ts";
import { tryResolveTargetPeerImageSync } from "../extensions/shared/podman-image-target.ts";
import {
  buildRemoteMachineImageStatusView,
  computePeerPoolCapacity,
  normalizePeerPlacementPreference,
  normalizeRemoteMachinesList,
  readRemoteMachineImageStatuses,
  redactRemoteMachine,
  resolveHubProbeUrlForRemote,
  resolveRemoteMachineImageStatusPath,
  type PeerPlacementPreference,
  type PeerPoolCapacityBreakdown,
  type PoolCapacitySide,
  type RedactedRemoteMachineRecord,
  type RemoteMachineImageStatus,
  type RemoteMachineRecord,
  type RemoteMachineRexStatus,
  type RexReleaseChannel,
  type RexUserAction,
} from "../extensions/shared/remote-machines.ts";
import {
  buildRexAttachPlan,
  buildRexMachineConnectCommand,
  formatRexInstallCommand,
  formatRexSshTarget,
} from "../extensions/shared/rex-remote.ts";
import { isRegistryRowAlive } from "../extensions/coms/coms-registry.ts";
import {
  isPeerBusy,
  listActiveSupervisedPeers,
  parsePeerSandboxResources,
  pickSupervisionRecord,
  supervisionRecordMatchesRow,
  type RegistryRow,
  type SpawnSlotReservation,
  type SpawnSlotWaiter,
  type SupervisionRecord,
} from "../extensions/coms/coms-registry-core.ts";
import { readBuildStatus } from "../extensions/coms/podman-peer-helpers.ts";
import { isGitRepo, listWorktreesCheckedAsync, matchPathToWorktrees, type WorktreeEntry } from "../extensions/orchestrator/git-helpers.ts";
import { readDurableCronStoreOutcome } from "../extensions/orchestrator/cron-store.ts";
import {
  SETTINGS_KEYS,
  findSettingsFile,
  getCachedSettingsLayers,
  getEffectiveSettingsLayers,
  getHostResources,
  getPiWsHubToken,
  getSetting,
  isRemoteMachinesEnabled,
  parseSettingInput,
  parseSettingsFile,
  resolveEffectiveOutsideCwdAccess,
  resolveProjectSettingsRoots,
  resolveSetting,
  tryResolveMainCheckoutRoot,
  validateSetting,
} from "../extensions/orchestrator/project-settings.ts";
import { loadOutsideCwdAllowlists } from "../extensions/orchestrator/cwd-boundary.ts";
import {
  MODEL_PICKER_KEYS,
  PAIRED_MODEL_KEYS,
  PROVIDER_PICKER_KEYS,
  buildSettingBreakdown,
  sanitizeSettingValueForModel,
  type SettingBreakdown,
} from "../extensions/orchestrator/settings-tui-helpers.ts";
import { getMemoryTokenBudget } from "../extensions/orchestrator/situation-report.ts";
import { canonicalTopicLine, parseTopicLine } from "../extensions/orchestrator/memory-line.ts";
import { entryHash } from "../extensions/orchestrator/memory-scoring.ts";
import { parsePromotionsMarkdown } from "../extensions/orchestrator/promotion-queue.ts";
import type { ReviewState, ReviewSubject } from "../extensions/orchestrator/pi-config-review-state.ts";
import {
  getApprovalHmacKeyPath,
  readApprovalHmacKey,
  resolveEffectiveRestrictedFoldersScopesReadOnly,
  resolveProjectDbIdentity,
  verifyApprovalSignature,
} from "../extensions/orchestrator/restricted-folders.ts";
import {
  isValidExactHostname,
  loadToolPermissionLayers,
  verifyHostApprovalSignature,
} from "../extensions/orchestrator/tool-permissions.ts";
import { MAX_SNAPSHOT_STACK } from "../extensions/orchestrator/snapshots.ts";
import { resolveWorktreeRoot } from "../extensions/orchestrator/utils.ts";
import {
  isLoopbackAddress,
  sanitizeSessionForRemoteViewer,
  type ActiveAsyncAgentInfo,
  type PiClient,
} from "./pidash-session-state.ts";
import { loadMergedDiscordEnv, resolveDiscordConfig, type DiscordChannelCleanup } from "../extensions/pidash/discord-config.ts";
import { getVoiceSttPublicStatus, resolveVoiceSttConfig } from "../extensions/pidash/discord-voice.ts";
import type {
  DiscordGuildStatusSnapshot,
  DiscordMappedSessionView,
  DiscordMappedSubagentView,
} from "../extensions/pidash/discord-guild-channels.ts";
import { readState } from "../extensions/shared/chat/chat-state.ts";
import {
  aggregateDecisionModelStats,
  clampDecisionTimeoutMs,
  createEmptyDecisionModelStats,
  sanitizeDecisionModelStats,
  type DecisionModelRuntimeStats,
} from "../extensions/shared/decision-model.ts";
import { redactUsagePathForRemote, redactUsageProjectKeyForRemote } from "./ws-hub/usage-redaction.ts";

const log = createLogger("pidash-api");

const SKILL_MAINTENANCE_MARKER_RE = /^\s*skill-maintenance\s*:\s*auto(?:\s+#.*|\s*)$/;
const TRAIL_STALE_SKEW_MS = 5_000;
const HEALTH_PROBE_TIMEOUT_MS = 300;
const VERSION_CACHE_TTL_MS = 60_000;
const VERSION_MISS_CACHE_TTL_MS = 10_000;
const VERSION_CMD_TIMEOUT_MS = 1_500;
const UVX_VERSION_CMD_TIMEOUT_MS = 15_000;
const DEFAULT_SIDECAR_PORT = 9100;
const MEMORY_SCORING_STORE_KEY = "memory-scoring";
const MEMORY_LINT_STORE_KEY = "memory-lint";

export const PIDASH_API_ROUTES: ReadonlySet<string> = new Set([
  "/api/peers",
  "/api/worktrees",
  "/api/tasks",
  "/api/agents",
  "/api/crons",
  "/api/settings",
  "/api/memory",
  "/api/review",
  "/api/trail",
  "/api/skills",
  "/api/daemons",
  "/api/security",
  "/api/version",
  "/api/status",
  "/api/usage",
  "/api/discord",
  "/api/decision-model",
  "/api/machines",
  "/api/podman-build-status",
]);

export interface LiveTaskRecord {
  id: string;
  subject: string;
  status: string;
  assignee?: "user" | "llm" | string;
  blockedBy?: string[];
  blocks?: string[];
  sessionId?: string | null;
  project?: string | null;
  cname?: string | null;
}

export interface PidashApiDeps {
  getPort: () => number;
  getBind?: () => string;
  getPiClients: () => Map<string, PiClient>;
  getLivePeers?: () => RegistryRow[];
  getSupervisionRecords?: () => SupervisionRecord[];
  getSpawnSlots?: () => SpawnSlotReservation[];
  getSpawnWaiters?: () => SpawnSlotWaiter[];
  /** Cached authoritative hub pool-capacity snapshot from `pi-ws-server` (`coms.peers` / `coms.capacity`; #1970). */
  getPoolCapacity?: () => PeerPoolCapacityBreakdown | null;
  /** Live hub pool-capacity RPC (`coms.capacity`) invoked on `GET /api/machines` so PiDash never duplicates capacity math (#1970). */
  fetchPoolCapacity?: () => Promise<PeerPoolCapacityBreakdown | null>;
  getLiveTasks?: () => Iterable<LiveTaskRecord>;
  fetchLiveTasks?: (query: {
    session: string | null;
    project: string | null;
    assignee: "all" | "user" | "llm";
    remoteCaller: boolean;
  }) => Promise<LiveTaskRecord[] | null>;
  getBrowserCount: () => number;
  getAsyncAgents: () => Iterable<ActiveAsyncAgentInfo>;
  getSyncAgents?: () => Iterable<ActiveAsyncAgentInfo>;
  getLiveCrons?: () => Iterable<RuntimeCronSnapshot>;
  getStartupError?: () => string | null;
  getDiscordStatus?: (cwd?: string | null) => DiscordGuildStatusSnapshot | null;
  getDecisionModelStats?: () => DecisionModelRuntimeStats | null;
  defaultCwd?: string;
  comsDir?: string;
  homeDir?: string;
  usageDbPath?: string;
  /** Authoritative usage query proxied to `pi-ws-server` (`GET /api/usage`). */
  fetchUsage?: (query: {
    period?: string | null;
    from?: string | null;
    to?: string | null;
    days?: string | null;
    project?: string | null;
    model?: string | null;
    sessionId?: string | null;
    activeDaysProject?: string | null;
    activeDaysSession?: string | null;
  }) => Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }>;
  packageRoot?: string;
  sidecarPort?: number;
  statuspagePort?: number;
  piWsPort?: number;
  getRexStatus?: () => {
    local?: {
      ok: boolean;
      version: string | null;
      apiRev?: number | null;
      supportedApiMin?: number | null;
      supportedApiMax?: number | null;
    };
    machines?: Record<string, RemoteMachineRexStatus>;
  } | null;
  getRexDiscovery?: () => PidashRexDiscoverySummary | null;
  fetchRexDiscovery?: () => Promise<PidashRexDiscoverySummary | null>;
  getRexPeerLogs?: () => Record<
    string,
    {
      scrollbackTail: string | null;
      exitStatus: { running: boolean; lastExit: number | null; pid: number | null } | null;
    }
  > | null;
  env?: NodeJS.ProcessEnv;
  interfaces?: Parameters<typeof resolveReachableUrl>[0]["interfaces"];
  now?: () => number;
  probeLocalHttp?: (port: number, urlPath: string, timeoutMs: number, host?: string) => Promise<{ ok: boolean; status: number; body: any } | null>;
  readRemoteMachineImageStatuses?: () => Record<string, RemoteMachineImageStatus>;
  resolvePodmanTargetImage?: () => string | null;
  execVersionCmd?: (cmd: string, args: string[], timeoutMs: number) => Promise<string | null>;
  readPodmanBuildStatus?: () => unknown;
  logger?: Pick<typeof log, "debug" | "info" | "warn" | "error">;
}

// ── Shared helpers ──────────────────────────────────────────────────

function resolveMainRootReadOnly(cwd: string): string {
  return tryResolveMainCheckoutRoot(cwd) ?? path.resolve(cwd);
}

function tryRealPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  return isValidDaemonHostHeader(host, DEFAULT_BIND_ADDRESS);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function applyApiCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  listenAddress: string,
): void {
  const origin = req.headers.origin || "";
  const isRemoteLoopbackOrigin =
    Boolean(origin) && !isLoopbackAddress(req.socket?.remoteAddress) && isLoopbackOrigin(origin);
  const allowedOrigin =
    origin && !isRemoteLoopbackOrigin && isAllowedDaemonOrigin(origin, req.headers.host, listenAddress)
      ? origin
      : `http://127.0.0.1:${port}`;
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET");
  res.setHeader("Cache-Control", "no-store");
}

function resolveRequestedCwd(
  url: URL,
  deps: PidashApiDeps,
): { ok: true; cwd: string } | { ok: false; error: string } {
  if (url.searchParams.has("cwd")) {
    const raw = url.searchParams.get("cwd") ?? "";
    if (!raw.trim() || raw.includes("\0")) {
      return { ok: false, error: "Invalid cwd: must be a non-empty existing absolute directory path" };
    }
    if (!path.isAbsolute(raw)) {
      return { ok: false, error: "Invalid cwd: must be an absolute path" };
    }
    try {
      const st = fs.statSync(raw);
      if (!st.isDirectory()) {
        return { ok: false, error: "Invalid cwd: path is not a directory" };
      }
      return { ok: true, cwd: path.resolve(raw) };
    } catch {
      return { ok: false, error: "Invalid cwd: directory does not exist" };
    }
  }

  const clients = Array.from(deps.getPiClients().values());
  const orderedClients = [
    ...clients.filter((c) => c?.session?.subagentChild !== true),
    ...clients.filter((c) => c?.session?.subagentChild === true),
  ];
  for (const client of orderedClients) {
    const candidate = client?.session?.active ? client.session.cwd : "";
    if (candidate && path.isAbsolute(candidate)) {
      try {
        if (fs.statSync(candidate).isDirectory()) return { ok: true, cwd: path.resolve(candidate) };
      } catch {
        /* try next */
      }
    }
  }
  const fallback = deps.defaultCwd ?? process.cwd();
  return { ok: true, cwd: path.resolve(fallback) };
}

function defaultProbeLocalHttp(
  port: number,
  urlPath: string,
  timeoutMs: number,
  host = "127.0.0.1",
): Promise<{ ok: boolean; status: number; body: any } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { ok: boolean; status: number; body: any } | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.get(
      { hostname: host, port, path: urlPath, timeout: timeoutMs },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 32_768) raw += chunk;
        });
        res.on("end", () => {
          let body: any = null;
          try {
            body = JSON.parse(raw);
          } catch {
            body = null;
          }
          const status = res.statusCode ?? 0;
          finish({ ok: status >= 200 && status < 300, status, body });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
  });
}

function defaultExecVersionCmd(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const line = String(stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
      resolve(line || null);
    });
  });
}

function readPackageVersion(packageRoot: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function readRegularSmallTextFile(filePath: string, maxBytes = 128): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Open an existing SQLite DB strictly read-only, run `fn`, and always close the handle. */
function withReadOnlySqlite<T>(dbPath: string, fn: (db: DatabaseSync) => T): T | null {
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

function isMissingSqliteTableError(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? "");
  return /no such table/i.test(msg);
}

function resolveEffectiveDiscordAskDelayMinutes(
  env: Record<string, string | undefined>,
  home: string,
  cwd?: string | null,
): number {
  const defaultDelay = Number(SETTINGS_KEYS.discord_ask_delay_minutes?.default ?? 1);
  if (cwd && cwd.trim()) {
    try {
      const roots = resolveProjectSettingsRoots(cwd, env as NodeJS.ProcessEnv);
      for (const root of roots) {
        const projectPath = path.join(root, ".pi", "pi-config-settings.json");
        if (!fs.existsSync(projectPath)) continue;
        const parsedProject = parseSettingsFile(projectPath);
        if (parsedProject && parsedProject.discord_ask_delay_minutes !== undefined) {
          const validated = validateSetting("discord_ask_delay_minutes", parsedProject.discord_ask_delay_minutes);
          if (validated.ok && typeof validated.value === "number") {
            return validated.value;
          }
        }
      }
    } catch {
      // Strictly read-only: ignore unreadable project settings and fall through to env/global/default.
    }
  }
  const envRaw = env.PI_DISCORD_ASK_DELAY_MINUTES;
  if (typeof envRaw === "string" && envRaw.trim() !== "") {
    const parsedEnv = parseSettingInput("discord_ask_delay_minutes", envRaw);
    if (parsedEnv.ok && typeof parsedEnv.value === "number") {
      return parsedEnv.value;
    }
  }
  const globalPath = path.join(home, ".pi", "pi-config-settings.json");
  try {
    if (fs.existsSync(globalPath)) {
      const parsedFile = parseSettingsFile(globalPath);
      if (parsedFile && parsedFile.discord_ask_delay_minutes !== undefined) {
        const validated = validateSetting("discord_ask_delay_minutes", parsedFile.discord_ask_delay_minutes);
        if (validated.ok && typeof validated.value === "number") {
          return validated.value;
        }
      }
    }
  } catch {
    // Strictly read-only: ignore unreadable global settings and fall back to default.
  }
  return defaultDelay;
}

function sanitizeDiscordSnapshot(
  raw: DiscordGuildStatusSnapshot,
  fallbackAskDelayMinutes: number,
): DiscordGuildStatusSnapshot {
  const mode = raw.mode === "guild" ? "guild" : "disabled";
  const cleanupMode: DiscordChannelCleanup =
    raw.cleanupMode === "archive" || raw.cleanupMode === "delete" || raw.cleanupMode === "keep"
      ? raw.cleanupMode
      : "delete";
  const mappedSessions: DiscordMappedSessionView[] = Array.isArray(raw.mappedSessions)
    ? raw.mappedSessions
        .filter((entry) => entry && typeof entry.sessionId === "string" && typeof entry.channelId === "string")
        .map((entry) => ({
          sessionId: String(entry.sessionId),
          channelId: String(entry.channelId),
          channelName: typeof entry.channelName === "string" ? entry.channelName : "pi-session",
          projectName:
            typeof entry.projectName === "string" && entry.projectName.trim() ? entry.projectName.trim() : null,
          categoryId:
            typeof entry.categoryId === "string" && entry.categoryId.trim() ? entry.categoryId.trim() : null,
          ...(typeof entry.headerMessageId === "string" && entry.headerMessageId.trim()
            ? { headerMessageId: entry.headerMessageId.trim() }
            : {}),
          status:
            entry.status === "active" || entry.status === "archived" || entry.status === "kept"
              ? entry.status
              : "active",
          ...(typeof entry.askDelayMinutes === "number" && Number.isFinite(entry.askDelayMinutes)
            ? { askDelayMinutes: Math.max(0, Math.min(60, Math.trunc(entry.askDelayMinutes))) }
            : {}),
        }))
    : [];
  const mappedSubagents: DiscordMappedSubagentView[] = Array.isArray(raw.mappedSubagents)
    ? raw.mappedSubagents
        .filter(
          (entry) =>
            entry &&
            typeof entry.sessionId === "string" &&
            typeof entry.parentSessionId === "string" &&
            typeof entry.parentChannelId === "string",
        )
        .map((entry) => ({
          sessionId: String(entry.sessionId),
          parentSessionId: String(entry.parentSessionId),
          parentChannelId: String(entry.parentChannelId),
          threadId: typeof entry.threadId === "string" && entry.threadId.trim() ? entry.threadId.trim() : null,
          threadName: typeof entry.threadName === "string" ? entry.threadName : "subagent",
          status:
            entry.status === "active" || entry.status === "archived" || entry.status === "fallback"
              ? entry.status
              : "active",
        }))
    : [];
  const enabled = Boolean(raw.enabled);
  const voiceSttBackend =
    raw.voiceSttBackend === "gemini" || raw.voiceSttBackend === "http" || raw.voiceSttBackend === "cli"
      ? raw.voiceSttBackend
      : null;
  const voiceSttConfigured = raw.voiceSttConfigured === true;
  const voiceSttModel =
    voiceSttConfigured &&
    (voiceSttBackend === "gemini" || voiceSttBackend === "http") &&
    typeof raw.voiceSttModel === "string" &&
    raw.voiceSttModel.trim() &&
    !/[\r\n\0]/.test(raw.voiceSttModel)
      ? raw.voiceSttModel.trim().slice(0, 128)
      : null;
  const commands = Array.isArray(raw.commands)
    ? raw.commands.filter((cmd): cmd is string => typeof cmd === "string" && cmd.trim().length > 0).map((cmd) => cmd.trim())
    : [];
  return {
    enabled,
    mode,
    guildId: typeof raw.guildId === "string" && raw.guildId.trim() ? raw.guildId.trim() : null,
    activeCategoryId:
      typeof raw.activeCategoryId === "string" && raw.activeCategoryId.trim() ? raw.activeCategoryId.trim() : null,
    archiveCategoryId:
      typeof raw.archiveCategoryId === "string" && raw.archiveCategoryId.trim() ? raw.archiveCategoryId.trim() : null,
    askChannelId:
      typeof raw.askChannelId === "string" && raw.askChannelId.trim() ? raw.askChannelId.trim() : null,
    askChannelName:
      typeof raw.askChannelName === "string" && raw.askChannelName.trim() ? raw.askChannelName.trim() : null,
    prChannelId:
      typeof raw.prChannelId === "string" && raw.prChannelId.trim() ? raw.prChannelId.trim() : null,
    prChannelName:
      typeof raw.prChannelName === "string" && raw.prChannelName.trim() ? raw.prChannelName.trim() : null,
    prAlertsEnabled: raw.prAlertsEnabled === true,
    cleanupMode,
    askDelayMinutes:
      typeof raw.askDelayMinutes === "number" && Number.isFinite(raw.askDelayMinutes)
        ? Math.max(0, Math.min(60, Math.trunc(raw.askDelayMinutes)))
        : fallbackAskDelayMinutes,
    voiceSttConfigured,
    voiceSttBackend,
    voiceSttModel,
    commands,
    mappedSessions,
    mappedSubagents,
  };
}

/**
 * Collect sanitized read-only Discord bot mode & guild channel-mapping state.
 * Never exposes tokens, allowlists, or prompt/message content.
 * Redacts guild/category/channel/session identifiers for non-loopback remote callers.
 */
export function collectDiscord(
  deps: PidashApiDeps,
  opts: { remoteCaller?: boolean; cwd?: string | null } = {},
): DiscordGuildStatusSnapshot {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? env.HOME ?? os.homedir();
  const mergedEnv = loadMergedDiscordEnv(env, home);
  const effectiveAskDelayMinutes = resolveEffectiveDiscordAskDelayMinutes(mergedEnv, home, opts.cwd ?? null);

  const redactIfRemote = (snapshot: DiscordGuildStatusSnapshot): DiscordGuildStatusSnapshot => {
    if (!opts.remoteCaller) return snapshot;
    return {
      enabled: snapshot.enabled,
      mode: snapshot.mode,
      guildId: null,
      activeCategoryId: null,
      archiveCategoryId: null,
      askChannelId: null,
      askChannelName: null,
      prChannelId: null,
      prChannelName: null,
      prAlertsEnabled: snapshot.prAlertsEnabled,
      cleanupMode: snapshot.cleanupMode,
      askDelayMinutes: snapshot.askDelayMinutes,
      voiceSttConfigured: Boolean(snapshot.voiceSttConfigured),
      voiceSttBackend: snapshot.voiceSttBackend ?? null,
      voiceSttModel: null,
      commands: [],
      mappedSessions: [],
      mappedSubagents: [],
    };
  };

  const live = deps.getDiscordStatus?.(opts.cwd ?? null);
  if (live) {
    const sanitized = sanitizeDiscordSnapshot(live, effectiveAskDelayMinutes);
    // When caller explicitly requested ?cwd=<repo>, honor project override even if a test mock ignored the cwd arg.
    if (opts.cwd && deps.getDiscordStatus && deps.getDiscordStatus.length === 0) {
      sanitized.askDelayMinutes = effectiveAskDelayMinutes;
    }
    return redactIfRemote(sanitized);
  }

  const resolved = resolveDiscordConfig(mergedEnv, home);
  if (!resolved.ok) {
    const standaloneVoice = getVoiceSttPublicStatus(resolveVoiceSttConfig(mergedEnv));
    return redactIfRemote({
      enabled: false,
      mode: "disabled",
      guildId: null,
      activeCategoryId: null,
      archiveCategoryId: null,
      askChannelId: null,
      askChannelName: null,
      prChannelId: null,
      prChannelName: null,
      prAlertsEnabled: false,
      cleanupMode: "delete",
      askDelayMinutes: effectiveAskDelayMinutes,
      voiceSttConfigured: standaloneVoice.voiceSttConfigured,
      voiceSttBackend: standaloneVoice.voiceSttBackend,
      voiceSttModel: standaloneVoice.voiceSttModel,
      commands: [],
      mappedSessions: [],
      mappedSubagents: [],
    });
  }
  const { config } = resolved;
  const voiceStatus = getVoiceSttPublicStatus(config.voiceStt);
  const persisted = readState(config.stateFile, (deps.now ?? Date.now)());
  const mappedSessions: DiscordMappedSessionView[] = Object.entries(persisted.guildChannels ?? {})
    .filter(([, entry]) => entry.guildId === config.guildId)
    .map(([sessionId, entry]) => {
      const sessionDelay = entry.cwd
        ? resolveEffectiveDiscordAskDelayMinutes(mergedEnv, home, entry.cwd)
        : effectiveAskDelayMinutes;
      return {
        sessionId,
        channelId: entry.channelId,
        channelName: entry.channelName,
        projectName: entry.projectName ?? null,
        categoryId: entry.categoryId ?? null,
        ...(entry.headerMessageId ? { headerMessageId: entry.headerMessageId } : {}),
        status: entry.status,
        ...(sessionDelay !== effectiveAskDelayMinutes ? { askDelayMinutes: sessionDelay } : {}),
      };
    })
    .sort((a, b) =>
      (a.projectName ?? "").localeCompare(b.projectName ?? "") ||
      a.channelName.localeCompare(b.channelName) ||
      a.sessionId.localeCompare(b.sessionId),
    );
  const persistedAsk = persisted.guildAskChannel && persisted.guildAskChannel.guildId === config.guildId
    ? persisted.guildAskChannel
    : null;
  const persistedPr = persisted.guildPrChannel && persisted.guildPrChannel.guildId === config.guildId
    ? persisted.guildPrChannel
    : null;

  return redactIfRemote({
    enabled: true,
    mode: "guild",
    guildId: config.guildId,
    activeCategoryId: config.categoryId,
    archiveCategoryId: config.archiveCategoryId,
    askChannelId: persistedAsk?.channelId ?? config.askChannelId,
    askChannelName: persistedAsk?.channelName ?? null,
    prChannelId: config.prAlertsEnabled ? (persistedPr?.channelId ?? config.prChannelId) : null,
    prChannelName: config.prAlertsEnabled ? (persistedPr?.channelName ?? null) : null,
    prAlertsEnabled: config.prAlertsEnabled,
    cleanupMode: config.channelCleanup,
    askDelayMinutes: effectiveAskDelayMinutes,
    ...voiceStatus,
    commands: [],
    mappedSessions,
    mappedSubagents: [],
  });
}

// ── Domain collectors ───────────────────────────────────────────────

function loadNormalizedRemoteMachines(cwd: string, preloadedGlobal?: Record<string, unknown>): RemoteMachineRecord[] {
  try {
    const raw = preloadedGlobal
      ? preloadedGlobal.remote_machines
      : getCachedSettingsLayers(cwd, { verifyFresh: true }).global.remote_machines;
    const normalized = normalizeRemoteMachinesList(raw, { mode: "lenient" });
    return normalized.ok ? normalized.value : [];
  } catch {
    return [];
  }
}

export interface PidashMachineLivePeerView {
  name: string;
  project: string;
  container: string | null;
  rexBlockId: string | null;
  attachCommand: string;
  attachMode: "rex_split" | "rex_window" | "rex_remote";
  scrollbackTail?: string | null;
  exitStatus?: { running: boolean; lastExit: number | null; pid: number | null } | null;
}

export interface PidashRexDiscoveredHostSummary {
  label: string;
  alias: string;
  host: string;
  port: number;
  user: string;
  endpoints: string[];
  source: string | null;
  managedBy: string | null;
  addedFrom: string | null;
  from: string | null;
  alreadyConfigured: boolean;
  matchedAlias: string | null;
  importable: boolean;
  reason: string | null;
}

export interface PidashRexDiscoverySummary {
  ok: boolean;
  hosts: PidashRexDiscoveredHostSummary[];
  importableCount: number;
  usedFallback?: boolean;
  error?: string | null;
}

export interface PidashMachineView extends RedactedRemoteMachineRecord {
  activePeers: number;
  rexTarget: string;
  rexInstallCommand: string;
  rexCommand: string;
  rexStatus?: RemoteMachineRexStatus | null;
  versionMismatch?: boolean;
  channel?: RexReleaseChannel;
  userAction?: RexUserAction | null;
  livePeers: PidashMachineLivePeerView[];
  imageStatus?: RemoteMachineImageStatus;
}

function redactRexDiscoverySummary(
  discovery: PidashRexDiscoverySummary | null | undefined,
  remoteCaller?: boolean,
): PidashRexDiscoverySummary | null {
  if (!discovery) return null;
  const hosts: PidashRexDiscoveredHostSummary[] = Array.isArray(discovery.hosts)
    ? discovery.hosts.map((h) => ({
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        endpoints: remoteCaller ? [] : Array.isArray(h.endpoints) ? [...h.endpoints] : [],
        source: remoteCaller ? null : (h.source ?? null),
        managedBy: h.managedBy ?? null,
        addedFrom: remoteCaller ? null : (h.addedFrom ?? null),
        from: h.from ?? null,
        alreadyConfigured: Boolean(h.alreadyConfigured),
        matchedAlias: h.matchedAlias ?? null,
        importable: Boolean(h.importable),
        reason: h.reason ?? null,
      }))
    : [];
  return {
    ok: Boolean(discovery.ok),
    hosts,
    importableCount: typeof discovery.importableCount === "number"
      ? discovery.importableCount
      : hosts.filter((h) => h.importable).length,
    ...(!remoteCaller && discovery.usedFallback !== undefined ? { usedFallback: discovery.usedFallback } : {}),
    ...(!remoteCaller && discovery.error ? { error: discovery.error } : {}),
  };
}

export function collectMachines(
  deps: PidashApiDeps,
  cwd: string,
  opts: {
    remoteCaller?: boolean;
    poolCapacity?: PeerPoolCapacityBreakdown | null;
    rexDiscovery?: PidashRexDiscoverySummary | null;
  } = {},
): {
  enabled: boolean;
  rexImportSupported: boolean;
  count: number;
  podmanTargetImage: string | null;
  machines: PidashMachineView[];
  local: PoolCapacitySide;
  remote: PoolCapacitySide;
  total: PoolCapacitySide;
  placementPreference: PeerPlacementPreference;
  rexDiscovery?: PidashRexDiscoverySummary | null;
  hubToken?: string;
  hubWsUrl?: string | null;
  inRex?: boolean;
  localRex?: {
    ok: boolean;
    version: string | null;
    apiRev?: number | null;
    supportedApiMin?: number | null;
    supportedApiMax?: number | null;
  } | null;
} {
  // Stat-verify global settings once per request so cross-process `pi-ws-server` edits
  // are visible with 0ms staleness without clearing unrelated project-trust caches.
  const freshGlobal = getCachedSettingsLayers(cwd, { verifyFresh: true }).global as Record<string, unknown>;
  const enabled = isRemoteMachinesEnabled(cwd);
  const now = (deps.now ?? Date.now)();
  const configured = loadNormalizedRemoteMachines(cwd, freshGlobal);
  const supervisionRecords = deps.getSupervisionRecords ? deps.getSupervisionRecords() : [];
  // Resolve live interactive session REX_BLOCK (never read the detached daemon's stale process.env.REX_BLOCK).
  const activeLocalRexBlock = (() => {
    if (opts.remoteCaller) return null;
    for (const client of deps.getPiClients().values()) {
      const s = client?.session;
      if (!s || !s.active || s.remote === true || s.supervisedPeer === true || s.subagentChild === true) continue;
      if (typeof s.rexBlock === "string" && s.rexBlock.trim()) return s.rexBlock.trim();
    }
    if (deps.env && typeof deps.env.REX_BLOCK === "string" && deps.env.REX_BLOCK.trim()) {
      return deps.env.REX_BLOCK.trim();
    }
    return null;
  })();
  const peerLogsMap = !opts.remoteCaller ? (deps.getRexPeerLogs?.() ?? null) : null;
  const peerCounts = new Map<string, number>();
  const peersByMachine = new Map<string, PidashMachineLivePeerView[]>();
  const machineByAlias = new Map(configured.map((m) => [m.alias, m]));
  const liveRows = (deps.getLivePeers ? deps.getLivePeers() : []).filter((row) => isRegistryRowAlive(row, now));
  const countedKeys = new Set<string>();
  for (const row of liveRows) {
    if (row.remote === true && row.machine) {
      const key = `${row.project}::${row.name}`;
      countedKeys.add(key);
      peerCounts.set(row.machine, (peerCounts.get(row.machine) ?? 0) + 1);
      const m = machineByAlias.get(row.machine);
      if (m) {
        const sup = pickSupervisionRecord(supervisionRecords, row);
        const supMatches = supervisionRecordMatchesRow(sup, row);
        const container =
          (typeof row.container === "string" && row.container.trim() ? row.container.trim() : null) ??
          (supMatches && typeof sup?.container === "string" && sup.container.trim() ? sup.container.trim() : null);
        const rexBlockId =
          !opts.remoteCaller && supMatches && typeof sup?.rexBlockId === "string" && sup.rexBlockId.trim()
            ? sup.rexBlockId.trim()
            : null;
        let attachCommand = buildRexMachineConnectCommand(m);
        let attachMode: "rex_split" | "rex_window" | "rex_remote" = "rex_remote";
        try {
          const plan = buildRexAttachPlan(m, {
            containerName: container ?? undefined,
            rexBlock: activeLocalRexBlock,
            remoteCaller: opts.remoteCaller,
          });
          attachCommand = plan.command;
          attachMode = plan.mode;
        } catch {
          /* keep pure rex connect command */
        }
        const peerLogSnap = !opts.remoteCaller && rexBlockId ? peerLogsMap?.[`${row.machine}::${rexBlockId}`] : undefined;
        const list = peersByMachine.get(row.machine) ?? [];
        list.push({
          name: row.name,
          project: row.project,
          container,
          rexBlockId,
          attachCommand,
          attachMode,
          ...(peerLogSnap
            ? {
                scrollbackTail: peerLogSnap.scrollbackTail,
                exitStatus: peerLogSnap.exitStatus,
              }
            : {}),
        });
        peersByMachine.set(row.machine, list);
      }
    }
  }
  for (const client of deps.getPiClients().values()) {
    const s = client?.session;
    if (!s || !s.active || s.remote !== true || !s.machine) continue;
    if (s.subagentChild === true || s.supervisedPeer !== true) continue;
    if (s.comsName && s.comsProject && countedKeys.has(`${s.comsProject}::${s.comsName}`)) continue;
    peerCounts.set(s.machine, (peerCounts.get(s.machine) ?? 0) + 1);
  }
  const rexSnap = !opts.remoteCaller ? (deps.getRexStatus?.() ?? null) : null;
  const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "").trim() || undefined;
  const podmanTargetImage = deps.resolvePodmanTargetImage
    ? deps.resolvePodmanTargetImage()
    : (tryResolveTargetPeerImageSync({
        ...(baseImage ? { baseImage } : {}),
        minVersion: MIN_PI_VERSION,
        ...(deps.packageRoot ? { packageRoot: deps.packageRoot } : {}),
      })?.tag ?? null);
  const persistedStatuses = deps.readRemoteMachineImageStatuses
    ? deps.readRemoteMachineImageStatuses()
    : readRemoteMachineImageStatuses(resolveRemoteMachineImageStatusPath(deps.homeDir));

  // Prefer the authoritative hub-computed pool capacity snapshot from `pi-ws-server` (#1970, #1985);
  // fall back to local computation only in standalone unit tests without a connected hub.
  const hubPoolCapacity = opts.poolCapacity ?? deps.getPoolCapacity?.() ?? null;
  const authoritativeActiveByAlias = hubPoolCapacity
    ? new Map<string, number>(
        (hubPoolCapacity.machines ?? [])
          .filter((entry) => typeof entry.alias === "string" && entry.alias.trim().length > 0)
          .map((entry) => [
            entry.alias.trim(),
            typeof entry.active === "number" && Number.isFinite(entry.active) && entry.active > 0
              ? Math.floor(entry.active)
              : 0,
          ]),
      )
    : null;

  const machines: PidashMachineView[] = configured.map((m) => {
    const rexTarget = formatRexSshTarget(m);
    const rexStatus = rexSnap?.machines?.[m.alias] ?? null;
    return {
      ...redactRemoteMachine(m, { remoteCaller: opts.remoteCaller }),
      activePeers:
        authoritativeActiveByAlias && authoritativeActiveByAlias.has(m.alias)
          ? authoritativeActiveByAlias.get(m.alias)!
          : (peerCounts.get(m.alias) ?? 0),
      rexTarget,
      rexInstallCommand: formatRexInstallCommand(rexTarget),
      rexCommand: buildRexMachineConnectCommand(m),
      ...(rexStatus
        ? {
            rexStatus,
            versionMismatch: rexStatus.versionMismatch === true,
            ...(rexStatus.channel ? { channel: rexStatus.channel } : {}),
            ...(rexStatus.userAction !== undefined ? { userAction: rexStatus.userAction } : {}),
          }
        : {}),
      livePeers: peersByMachine.get(m.alias) ?? [],
      imageStatus: buildRemoteMachineImageStatusView(m.alias, podmanTargetImage, persistedStatuses, {
        remoteCaller: opts.remoteCaller,
      }),
    };
  });
  const poolCapacity: PeerPoolCapacityBreakdown = hubPoolCapacity ?? (() => {
    const activeSupervised = listActiveSupervisedPeers(supervisionRecords, liveRows);
    const activeSupervisedKeys = new Set(activeSupervised.map((p) => `${p.project}::${p.name}`));
    const activeSpawnSlots = (deps.getSpawnSlots ? deps.getSpawnSlots() : []).filter(
      (s) => !activeSupervisedKeys.has(`${s.project}::${s.name}`) && !countedKeys.has(`${s.project}::${s.name}`),
    );
    const localActiveKeys = new Set<string>();
    for (const p of activeSupervised) {
      if (p.remote !== true) localActiveKeys.add(`${p.project}::${p.name}`);
    }
    const remoteActiveByAlias = new Map<string, number>(peerCounts);
    for (const slot of activeSpawnSlots) {
      const slotMachine = slot.machine && slot.machine.trim() && slot.machine.trim().toLowerCase() !== "local"
        ? slot.machine.trim()
        : "local";
      if (slotMachine === "local") {
        localActiveKeys.add(`${slot.project}::${slot.name}`);
      } else {
        remoteActiveByAlias.set(slotMachine, (remoteActiveByAlias.get(slotMachine) ?? 0) + 1);
      }
    }
    let localMax = 5;
    try {
      const rawMax = Number(getSetting(cwd, "coms_max_concurrent_peers"));
      if (Number.isInteger(rawMax) && rawMax >= 0) localMax = rawMax;
    } catch { /* default 5 */ }
    let placementPreference: PeerPlacementPreference = "local";
    try {
      placementPreference = normalizePeerPlacementPreference(getSetting(cwd, "coms_peer_placement_preference"));
    } catch { /* default "local" */ }
    return computePeerPoolCapacity({
      localActive: localActiveKeys.size,
      localMax,
      remoteMachinesEnabled: enabled,
      machines: configured,
      remoteActiveByAlias,
      placementPreference,
    });
  })();

  const rawRexDiscovery = opts.rexDiscovery !== undefined ? opts.rexDiscovery : (deps.getRexDiscovery?.() ?? null);
  const rexDiscovery = redactRexDiscoverySummary(rawRexDiscovery, opts.remoteCaller);

  if (opts.remoteCaller) {
    // NEVER expose pi_ws_hub_token, local $REX_BLOCK, or local Rex status to non-loopback HTTP callers.
    return {
      enabled,
      rexImportSupported: true,
      count: machines.length,
      podmanTargetImage,
      machines,
      local: poolCapacity.local,
      remote: poolCapacity.remote,
      total: poolCapacity.total,
      placementPreference: poolCapacity.placementPreference,
      ...(rexDiscovery ? { rexDiscovery } : {}),
    };
  }
  const hubBind = String(getSetting(cwd, "pi_ws_bind") || DEFAULT_BIND_ADDRESS);
  const hubPort = Number(getSetting(cwd, "pi_ws_port")) || 19192;
  const probeTarget = resolveHubProbeUrlForRemote({ bind: hubBind, port: hubPort });
  const inRex = Boolean(activeLocalRexBlock);
  return {
    enabled,
    rexImportSupported: true,
    count: machines.length,
    podmanTargetImage,
    machines,
    local: poolCapacity.local,
    remote: poolCapacity.remote,
    total: poolCapacity.total,
    placementPreference: poolCapacity.placementPreference,
    ...(rexDiscovery ? { rexDiscovery } : {}),
    ...(enabled ? { hubToken: getPiWsHubToken(cwd) } : {}),
    hubWsUrl: probeTarget.ok ? probeTarget.wsUrl : null,
    inRex,
    ...(rexSnap?.local ? { localRex: rexSnap.local } : {}),
  };
}

export function collectPeers(
  deps: PidashApiDeps,
  projectParam: string | null,
  cwd?: string,
  opts: { remoteCaller?: boolean } = {},
) {
  const now = (deps.now ?? Date.now)();
  const allRows = deps.getLivePeers ? deps.getLivePeers() : [];
  const supervisionRecords = deps.getSupervisionRecords ? deps.getSupervisionRecords() : [];

  const normalizedProject = projectParam && projectParam !== "*" ? projectParam.trim() : null;

  const piClients = deps.getPiClients();
  const findClientParentSessionId = (
    row: { project: string; name: string; pid: number | null },
    container: string | null,
  ): string | null => {
    for (const client of piClients.values()) {
      const s = client?.session;
      if (!s || !s.active) continue;
      if (s.comsProject !== row.project || s.comsName !== row.name) continue;
      const parentId = typeof s.parentSessionId === "string" ? s.parentSessionId.trim() : "";
      if (!parentId) continue;
      // Match reliable live process/container identity so a retained disconnected client
      // or a stale predecessor can never attribute an old parent to a replacement peer.
      if (container) {
        if (s.containerName === container) return parentId;
      } else if (typeof row.pid === "number" && Number.isInteger(row.pid) && row.pid > 0 && s.pid === row.pid) {
        return parentId;
      }
    }
    return null;
  };

  const liveAllRows = allRows.filter((row) => isRegistryRowAlive(row, now));
  const activeSupervised = listActiveSupervisedPeers(supervisionRecords, liveAllRows);
  const activeSupervisedKeys = new Set(activeSupervised.map((p) => `${p.project}::${p.name}`));
  const activeSpawnSlots = (deps.getSpawnSlots ? deps.getSpawnSlots() : []).filter(
    (s) => !activeSupervisedKeys.has(`${s.project}::${s.name}`),
  );
  const activeSupervisedPeers = activeSupervised.length + activeSpawnSlots.length;
  const activeSpawnWaiters = deps.getSpawnWaiters ? deps.getSpawnWaiters() : [];
  const spawnWaiters = activeSpawnWaiters.length;
  const waitingForSlot = spawnWaiters > 0;
  let maxConcurrentPeers = 5;
  try {
    maxConcurrentPeers = Number(getSetting(cwd ?? deps.defaultCwd ?? process.cwd(), "coms_max_concurrent_peers"));
  } catch { /* default 5 */ }

  const configuredMachines = loadNormalizedRemoteMachines(cwd ?? deps.defaultCwd ?? process.cwd());
  const machineByAlias = new Map(configuredMachines.map((m) => [m.alias, m]));

  const peers = liveAllRows
    .filter((row) => !normalizedProject || row.project === normalizedProject)
    .map((row) => {
      const sup = pickSupervisionRecord(supervisionRecords, row);
      const rowContainer = typeof row.container === "string" && row.container.trim() ? row.container.trim() : null;
      const supContainer = typeof sup?.container === "string" && sup.container.trim() ? sup.container.trim() : null;
      // Only attribute supervision runtime metadata when the record is verified to belong
      // to THIS live peer launch (preferring instanceId, rejecting PID/container contradictions
      // and dead supervisors on resumed session IDs) (#1547, #1770).
      const supMatchesRow = supervisionRecordMatchesRow(sup, row);
      const container = rowContainer ?? (supMatchesRow ? supContainer : null);
      const sandbox: "podman" | "off" =
        container || row.sandbox === "podman" || (supMatchesRow && sup?.sandbox === "podman")
          ? "podman"
          : "off";
      const resources =
        sandbox === "podman" && supMatchesRow
          ? parsePeerSandboxResources(sup?.resources)
          : null;
      const hostPid =
        container && supMatchesRow && sup?.container === container && Number.isInteger(sup?.childPid) && (sup.childPid as number) > 0
          ? (sup.childPid as number)
          : (row.hostPid ?? null);
      const supervised = supMatchesRow || Boolean(rowContainer);
      const requestedProvider =
        supMatchesRow && typeof sup?.provider === "string" && sup.provider.trim()
          ? sup.provider.trim()
          : null;
      const requestedModel =
        supMatchesRow && typeof sup?.model === "string" && sup.model.trim()
          ? sup.model.trim()
          : null;
      // Keep active peer-reported provider/model strictly separate from requested launch settings
      // so we never synthesize a false (requestedProvider, activeModel) pair (#1770).
      const provider = typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : null;
      const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : null;
      const parentSessionId =
        (typeof sup?.parentSessionId === "string" && sup.parentSessionId.trim() ? sup.parentSessionId.trim() : null)
        ?? findClientParentSessionId(row, container);
      const isRemote = row.remote === true;
      const machineAlias = typeof row.machine === "string" && row.machine.trim() ? row.machine.trim() : null;
      let attachCommand: string | null = null;
      if (isRemote && machineAlias) {
        const machineRec = machineByAlias.get(machineAlias);
        if (machineRec) {
          try {
            let peerRexBlock: string | null = null;
            if (!opts.remoteCaller) {
              for (const client of piClients.values()) {
                const s = client?.session;
                if (s && s.active && s.remote !== true && !s.supervisedPeer && !s.subagentChild && s.rexBlock?.trim()) {
                  peerRexBlock = s.rexBlock.trim();
                  break;
                }
              }
              if (!peerRexBlock && deps.env && typeof deps.env.REX_BLOCK === "string" && deps.env.REX_BLOCK.trim()) {
                peerRexBlock = deps.env.REX_BLOCK.trim();
              }
            }
            attachCommand = buildRexAttachPlan(machineRec, {
              containerName: container ?? undefined,
              rexBlock: peerRexBlock,
              remoteCaller: opts.remoteCaller,
            }).command;
          } catch {
            attachCommand = null;
          }
        }
      }

      return {
        name: row.name,
        project: row.project,
        busy: isPeerBusy(row),
        contextUsedPct: typeof row.contextUsedPct === "number" ? row.contextUsedPct : null,
        queueDepth: typeof row.queueDepth === "number" ? row.queueDepth : null,
        workload: row.workload ?? null,
        cwd: row.cwd,
        provider,
        model,
        requestedProvider,
        requestedModel,
        purpose: row.purpose,
        pid: hostPid ?? row.pid ?? null,
        hostPid,
        container,
        sandbox,
        supervised: supervised || isRemote,
        resources,
        ...(isRemote ? { remote: true } : {}),
        ...(machineAlias ? { machine: machineAlias } : {}),
        ...(attachCommand ? { attachCommand } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        alive: true,
        startedAt: row.startedAt ?? (typeof sup?.startedAt === "string" ? sup.startedAt : null),
        heartbeatAt: row.heartbeatAt ?? null,
      };
    });

  const busy = peers.filter((p) => p.busy).length;
  return {
    project: normalizedProject ?? "*",
    total: peers.length,
    busy,
    idle: peers.length - busy,
    activeSupervisedPeers,
    maxConcurrentPeers,
    spawnWaiters,
    waitingForSlot,
    peers,
  };
}

function countGhostWorktreeDirs(worktrees: readonly WorktreeEntry[]): number {
  const mainWt = worktrees.find((w) => w.isMain) ?? worktrees[0];
  if (!mainWt) return 0;
  const worktreesDir = path.join(mainWt.path, ".worktrees");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const registered = new Set(worktrees.map((w) => tryRealPath(w.path)));
  let ghosts = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const candidate = tryRealPath(path.join(worktreesDir, entry.name));
    if (!registered.has(candidate)) ghosts++;
  }
  return ghosts;
}

export async function collectWorktrees(deps: PidashApiDeps, cwd: string) {
  if (!isGitRepo(cwd)) {
    return {
      cwd,
      isGitRepo: false,
      count: 0,
      ghostDirCount: 0,
      worktrees: [],
    };
  }

  const checked = await listWorktreesCheckedAsync(cwd, { includeDirty: true, forceRefresh: true });
  const entries = checked.entries;
  const livePeers = collectPeers(deps, "*", cwd).peers;

  const peersByWorktree = new Map<string, string[]>();
  for (const peer of livePeers) {
    if (!peer.cwd) continue;
    const matched = matchPathToWorktrees(peer.cwd, entries);
    if (!matched) continue;
    const list = peersByWorktree.get(matched.path) ?? [];
    list.push(peer.name);
    peersByWorktree.set(matched.path, list);
  }

  const ghostDirCount = countGhostWorktreeDirs(entries);
  const worktrees = entries.map((wt) => {
    const activeComsPeers = (peersByWorktree.get(wt.path) ?? []).sort((a, b) => a.localeCompare(b));
    const changedFiles = wt.dirty?.total ?? 0;
    return {
      name: path.basename(wt.path),
      path: wt.path,
      branch: wt.branch,
      head: wt.head,
      dirty: wt.dirty !== null ? changedFiles > 0 : false,
      changedFiles,
      isMain: wt.isMain,
      activeComsPeers,
      ghostDirCount: wt.isMain ? ghostDirCount : 0,
    };
  });

  return {
    cwd,
    isGitRepo: true,
    count: worktrees.length,
    ghostDirCount,
    worktrees,
  };
}

function redactTaskProjectForRemote(raw: string): string {
  const trimmed = raw.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return path.posix.basename(trimmed.replaceAll("\\", "/")) || ".";
  }
  return trimmed;
}

function projectSlugFromPath(dirPath: string): string {
  const resolved = path.resolve(dirPath).replace(/[\\/]+$/, "");
  return resolved.replace(/^\/+/, "").replaceAll("\\", "/").replaceAll("/", "__");
}

function buildCwdTaskScopeMatchers(
  cwd: string,
  piClients?: Map<string, PiClient>,
): { projectKeys: Set<string>; sessionIds: Set<string> } {
  const resolvedCwd = path.resolve(cwd);
  const mainRoot = resolveMainRootReadOnly(resolvedCwd);
  const projectKeys = new Set<string>();
  for (const p of [resolvedCwd, mainRoot]) {
    if (!p) continue;
    projectKeys.add(p);
    const slug = projectSlugFromPath(p);
    if (slug) projectKeys.add(slug);
    const base = path.basename(p);
    if (base) projectKeys.add(base);
  }
  const sessionIds = new Set<string>();
  if (piClients) {
    for (const [sid, client] of piClients.entries()) {
      const s = client?.session;
      if (!s) continue;
      const sRoot = s.projectRoot
        ? resolveMainRootReadOnly(s.projectRoot)
        : s.cwd
          ? resolveMainRootReadOnly(s.cwd)
          : "";
      if (sRoot && sRoot === mainRoot) {
        sessionIds.add(sid);
        if (typeof s.projectSlug === "string" && s.projectSlug.trim()) projectKeys.add(s.projectSlug.trim());
        if (typeof s.comsProject === "string" && s.comsProject.trim()) projectKeys.add(s.comsProject.trim());
      }
    }
  }
  return { projectKeys, sessionIds };
}

/**
 * Collect tasks exclusively from `pi-ws-server` (`deps.getLiveTasks` pushed via `task.changed`,
 * or `deps.fetchLiveTasks` when explicitly refreshing / when no cache is supplied) with zero
 * local `.pi/tasks/` filesystem scanning (#1933).
 */
export async function collectTasks(
  deps: Pick<PidashApiDeps, "getLiveTasks" | "fetchLiveTasks"> & Partial<Pick<PidashApiDeps, "getPiClients">>,
  cwd: string,
  sessionParam: string | null,
  assigneeParam: string | null,
  opts: { project?: string | null; remoteCaller?: boolean; scopeToCwd?: boolean; liveRefresh?: boolean } = {},
): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
  const assigneeFilter = (assigneeParam || "all").trim().toLowerCase();
  if (assigneeFilter !== "all" && assigneeFilter !== "user" && assigneeFilter !== "llm") {
    return { ok: false, error: "Invalid assignee: must be 'user', 'llm', or 'all'" };
  }

  const session = sessionParam ? sessionParam.trim() : null;
  if (session && (/[/\\]/.test(session) || session.includes("..") || session.includes("\0"))) {
    return { ok: false, error: "Invalid session: must not contain path separators" };
  }

  const rawProjectParam = opts.project ? opts.project.trim() : "";
  const allProjectsRequested = rawProjectParam === "*";
  const project = rawProjectParam && !allProjectsRequested ? rawProjectParam : null;
  const remoteCaller = opts.remoteCaller === true;
  const applyCwdScope = opts.scopeToCwd === true && !project && !allProjectsRequested && !session;
  const cwdMatchers = applyCwdScope ? buildCwdTaskScopeMatchers(cwd, deps.getPiClients?.()) : null;

  let rawTasks: Iterable<LiveTaskRecord> = [];
  let fetchedFromHub = false;
  const shouldFetchLive = Boolean(deps.fetchLiveTasks) && (opts.liveRefresh === true || !deps.getLiveTasks);
  if (shouldFetchLive && deps.fetchLiveTasks) {
    try {
      const live = await deps.fetchLiveTasks({
        session,
        project,
        assignee: assigneeFilter,
        remoteCaller,
      });
      if (Array.isArray(live)) {
        rawTasks = live;
        fetchedFromHub = true;
      }
    } catch (err: any) {
      log.warn("pidash_api_live_tasks_fetch_failed", {
        session,
        project,
        error: String(err?.message ?? err),
      });
    }
  }
  if (!fetchedFromHub && deps.getLiveTasks) {
    rawTasks = deps.getLiveTasks();
  }

  const tasks: Array<{
    id: string;
    subject: string;
    status: string;
    assignee: "user" | "llm";
    blockedBy: string[];
    sessionId: string | null;
    project?: string;
    cname?: string;
  }> = [];

  for (const task of rawTasks) {
    if (!task || typeof task !== "object") continue;
    if (String(task.status ?? "") === "deleted") continue;
    const taskSessionId = typeof task.sessionId === "string" && task.sessionId.trim() ? task.sessionId.trim() : null;
    if (session && taskSessionId !== session) continue;
    const taskProject = typeof task.project === "string" && task.project.trim() ? task.project.trim() : null;
    if (project && taskProject !== project) continue;
    if (cwdMatchers) {
      const matchesProject = Boolean(taskProject && cwdMatchers.projectKeys.has(taskProject));
      const matchesSession = Boolean(taskSessionId && cwdMatchers.sessionIds.has(taskSessionId));
      if (!matchesProject && !matchesSession) continue;
    }
    const taskAssignee: "user" | "llm" = task.assignee === "user" ? "user" : "llm";
    if (assigneeFilter !== "all" && taskAssignee !== assigneeFilter) continue;
    const projectedProject = taskProject
      ? remoteCaller
        ? redactTaskProjectForRemote(taskProject)
        : taskProject
      : null;
    const cname = typeof task.cname === "string" && task.cname.trim() ? task.cname.trim() : null;
    tasks.push({
      id: String(task.id ?? ""),
      subject: String(task.subject ?? ""),
      status: String(task.status ?? "pending"),
      assignee: taskAssignee,
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.map((b) => String(b)) : [],
      sessionId: taskSessionId,
      ...(projectedProject ? { project: projectedProject } : {}),
      ...(cname ? { cname } : {}),
    });
  }

  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let userPending = 0;
  for (const t of tasks) {
    if (t.status === "pending") pending++;
    else if (t.status === "in_progress") inProgress++;
    else if (t.status === "completed") completed++;
    if (t.assignee === "user" && (t.status === "pending" || t.status === "in_progress")) {
      userPending++;
    }
  }

  return {
    ok: true,
    data: {
      ...(remoteCaller ? {} : { cwd }),
      session,
      project,
      assignee: assigneeFilter,
      total: tasks.length,
      open: pending + inProgress,
      pending,
      inProgress,
      completed,
      userPending,
      tasks,
    },
  };
}

interface AvailableAgentSummary {
  name: string;
  description: string;
  tools: string[];
  source: "package" | "user" | "project";
}

const FRONTMATTER_MAX_BYTES = 8_192;
const AVAILABLE_AGENTS_DIR_CACHE_MAX = 32;

interface DirAgentCacheEntry {
  dirMtimeMs: number;
  realDir: string;
  fileMeta: Map<string, { mtimeMs: number; size: number; realPath: string }>;
  entries: Array<{ name: string; description: string; tools: string[] }>;
}

const availableAgentsDirCache = new Map<string, DirAgentCacheEntry>();

function isPathContainedInDir(targetRealPath: string, rootRealPath: string): boolean {
  return targetRealPath === rootRealPath || targetRealPath.startsWith(rootRealPath + path.sep);
}

function readFrontmatterPrefix(filePath: string): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(FRONTMATTER_MAX_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, FRONTMATTER_MAX_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function decodeYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    // Find closing unescaped double quote (ignoring trailing comment)
    let end = -1;
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "\\") {
        i++;
        continue;
      }
      if (trimmed[i] === '"') {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const quoted = trimmed.slice(0, end + 1);
      try {
        return String(JSON.parse(quoted)).trim();
      } catch {
        return trimmed.slice(1, end).trim();
      }
    }
  }
  if (trimmed.startsWith("'")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return out.trim();
      }
      out += trimmed[i];
    }
  }
  // Unquoted scalar: strip inline `#` comment preceded by whitespace
  const commentIdx = trimmed.search(/\s+#/);
  const cleaned = commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed;
  return cleaned.trim();
}

function parseYamlToolsValue(val: string, blockItems: string[]): string[] {
  if (blockItems.length > 0) {
    return blockItems.map((item) => decodeYamlScalar(item)).filter(Boolean);
  }
  const trimmed = val.trim();
  if (!trimmed) return [];
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(",")
    .map((t) => decodeYamlScalar(t))
    .filter(Boolean);
}

function parseAgentFrontmatterSummary(content: string): { name: string; description: string; tools: string[] } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return null;

  const lines = match[1].split(/\r?\n/);
  let name = "";
  let description = "";
  let toolsRaw = "";
  const toolsBlockItems: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || /^\s*#/.test(rawLine) || /^\s+/.test(rawLine)) continue;
    const idx = rawLine.indexOf(":");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const rest = rawLine.slice(idx + 1);
    const scalarHead = decodeYamlScalar(rest);

    if (key !== "name" && key !== "description" && key !== "tools") continue;

    // Handle YAML folded (> / >- / >+) and literal (| / |- / |+) block scalars
    if (/^[>|][+-]?$/.test(scalarHead)) {
      const folded = scalarHead.startsWith(">");
      const blockLines: string[] = [];
      let minIndent = Infinity;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const nextLine = lines[j];
        if (nextLine.trim() === "") {
          blockLines.push("");
          continue;
        }
        const indentMatch = /^([ \t]+)/.exec(nextLine);
        if (!indentMatch) break;
        minIndent = Math.min(minIndent, indentMatch[1].length);
        blockLines.push(nextLine);
      }
      i = j - 1;
      const stripped = blockLines.map((l) => (l === "" ? "" : l.slice(Number.isFinite(minIndent) ? minIndent : 0)));
      while (stripped.length > 0 && stripped[stripped.length - 1] === "") stripped.pop();
      let combined: string;
      if (folded) {
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const line of stripped) {
          if (line === "") {
            if (current.length > 0) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(line.trim());
          }
        }
        if (current.length > 0) paragraphs.push(current.join(" "));
        combined = paragraphs.join("\n").trim();
      } else {
        combined = stripped.join("\n").trim();
      }
      if (key === "name") name = combined;
      else if (key === "description") description = combined;
      else if (key === "tools") toolsRaw = combined;
      continue;
    }

    // Handle YAML block sequence for tools:
    if (key === "tools" && scalarHead === "") {
      let j = i + 1;
      for (; j < lines.length; j++) {
        const seqMatch = /^[ \t]+-[ \t]+(.+)$/.exec(lines[j]);
        if (!seqMatch) {
          if (lines[j].trim() === "" || /^[ \t]+#/.test(lines[j])) continue;
          break;
        }
        toolsBlockItems.push(seqMatch[1]);
      }
      i = j - 1;
      continue;
    }

    if (key === "name") name = scalarHead;
    else if (key === "description") description = scalarHead;
    else if (key === "tools") toolsRaw = scalarHead;
  }

  if (!name || !description) return null;
  const tools = parseYamlToolsValue(toolsRaw, toolsBlockItems);
  return { name, description, tools };
}

function loadAvailableAgentsFromDirCached(
  dir: string,
  authorizedRoot: string,
): Array<{ name: string; description: string; tools: string[] }> {
  let dirStat: fs.Stats;
  let realDir: string;
  let realRoot: string;
  try {
    dirStat = fs.statSync(dir);
    if (!dirStat.isDirectory()) return [];
    realDir = fs.realpathSync(dir);
    realRoot = fs.realpathSync(authorizedRoot);
  } catch {
    availableAgentsDirCache.delete(dir);
    return [];
  }

  // Confine directory to its authorized root (blocks symlink escapes outside workspace/package/user agent dir)
  if (!isPathContainedInDir(realDir, realRoot)) {
    log.warn("available_agents_dir_escape_blocked", { dir, realDir, authorizedRoot });
    return [];
  }

  const cached = availableAgentsDirCache.get(dir);
  if (cached && cached.dirMtimeMs === dirStat.mtimeMs && cached.realDir === realDir) {
    let valid = true;
    for (const [filePath, meta] of cached.fileMeta) {
      try {
        const st = fs.statSync(filePath);
        if (st.mtimeMs !== meta.mtimeMs || st.size !== meta.size || fs.realpathSync(filePath) !== meta.realPath) {
          valid = false;
          break;
        }
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) {
      availableAgentsDirCache.delete(dir);
      availableAgentsDirCache.set(dir, cached);
      return cached.entries;
    }
  }

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    availableAgentsDirCache.delete(dir);
    return [];
  }

  const entries: Array<{ name: string; description: string; tools: string[] }> = [];
  const fileMeta = new Map<string, { mtimeMs: number; size: number; realPath: string }>();
  let complete = true;

  for (const entry of dirEntries) {
    if (entry.name.startsWith("_") || !entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const filePath = path.join(realDir, entry.name);
    try {
      const realFile = fs.realpathSync(filePath);
      if (!isPathContainedInDir(realFile, realDir)) {
        log.warn("available_agent_file_escape_blocked", { filePath, realFile, realDir });
        continue;
      }
      const st = fs.statSync(realFile);
      if (!st.isFile()) continue;
      fileMeta.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, realPath: realFile });
      const parsed = parseAgentFrontmatterSummary(readFrontmatterPrefix(realFile));
      if (parsed) entries.push(parsed);
    } catch (err: any) {
      complete = false;
      log.warn("available_agent_read_failed", { filePath, error: String(err?.message ?? err) });
    }
  }

  if (complete) {
    if (availableAgentsDirCache.size >= AVAILABLE_AGENTS_DIR_CACHE_MAX) {
      const oldest = availableAgentsDirCache.keys().next().value;
      if (oldest !== undefined) availableAgentsDirCache.delete(oldest);
    }
    availableAgentsDirCache.set(dir, { dirMtimeMs: dirStat.mtimeMs, realDir, fileMeta, entries });
  } else {
    availableAgentsDirCache.delete(dir);
  }

  return entries;
}

function resolveUserAgentRootReadOnly(deps: PidashApiDeps): string {
  const env = deps.env ?? process.env;
  const envDir = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (envDir) return normalizeAgentDir(envDir);
  if (!deps.homeDir) {
    const cliDir = extractAgentDirFromArgv(process.argv);
    if (cliDir) return normalizeAgentDir(cliDir);
  }
  const homeDir = deps.homeDir ?? os.homedir();
  return path.join(homeDir, ".pi", "agent");
}

function findNearestProjectAgentsDirBounded(cwd: string): { dir: string; authorizedRoot: string } | null {
  const resolvedCwd = path.resolve(cwd);
  const boundary = path.resolve(resolveWorktreeRoot(resolvedCwd));
  const realBoundary = tryRealPath(boundary);
  let current = resolvedCwd;
  while (true) {
    const realCurrent = tryRealPath(current);
    if (!isPathContainedInDir(realCurrent, realBoundary)) return null;
    const candidate = path.join(current, ".pi", "agents");
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return { dir: candidate, authorizedRoot: current };
      }
    } catch {
      // ignore missing/unreadable candidate
    }
    if (realCurrent === realBoundary) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function collectAvailableAgents(
  deps: PidashApiDeps,
  cwd: string,
  options: { remoteCaller?: boolean } = {},
): AvailableAgentSummary[] {
  const remoteCaller = options.remoteCaller === true;
  const packageRoot = deps.packageRoot ?? defaultPackageRoot();

  const sources: Array<{ dir: string; authorizedRoot: string; source: "package" | "user" | "project" }> = [
    { dir: path.join(packageRoot, "agents"), authorizedRoot: packageRoot, source: "package" },
  ];

  // Never disclose user or project filesystem agent metadata to non-loopback remote callers
  if (!remoteCaller) {
    const userAgentRoot = resolveUserAgentRootReadOnly(deps);
    sources.push({ dir: path.join(userAgentRoot, "agents"), authorizedRoot: userAgentRoot, source: "user" });

    const nearestProject = findNearestProjectAgentsDirBounded(cwd);
    if (nearestProject) {
      sources.push({ dir: nearestProject.dir, authorizedRoot: nearestProject.authorizedRoot, source: "project" });
    }
  }

  const byName = new Map<string, AvailableAgentSummary>();
  for (const { dir, authorizedRoot, source } of sources) {
    for (const entry of loadAvailableAgentsFromDirCached(dir, authorizedRoot)) {
      byName.set(entry.name, { ...entry, source });
    }
  }

  const available = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  log.debug("available_agents_collected", { cwd, remoteCaller, count: available.length });
  return available;
}

export function collectAgents(
  deps: PidashApiDeps,
  sessionParam: string | null,
  cwd?: string,
  options: { remoteCaller?: boolean } = {},
) {
  const now = (deps.now ?? Date.now)();
  const sessionFilter = sessionParam ? sessionParam.trim() : null;
  const effectiveCwd = cwd ?? deps.defaultCwd ?? process.cwd();
  const seen = new Set<string>();
  const agents = [];

  const sources: Array<Iterable<ActiveAsyncAgentInfo>> = [
    deps.getAsyncAgents(),
    ...(deps.getSyncAgents ? [deps.getSyncAgents()] : []),
  ];

  for (const source of sources) {
    for (const info of source) {
      if (!info?.id || seen.has(info.id)) continue;
      if (sessionFilter && info.sessionId !== sessionFilter) continue;
      seen.add(info.id);
      const startedAt = typeof info.startedAt === "number" ? info.startedAt : now;
      agents.push({
        id: info.id,
        name: info.name || info.agent,
        agent: info.agent,
        mode: info.mode === "sync" ? "sync" : "async",
        status: "running" as const,
        elapsedMs: Math.max(0, now - startedAt),
        currentTool: info.currentTool ?? null,
        cwd: info.cwd,
        taskId: info.taskId ?? null,
        sessionId: info.sessionId ?? null,
      });
    }
  }

  const subagentSessions = [];
  for (const client of deps.getPiClients().values()) {
    const s = client?.session;
    if (!s || !s.active || s.subagentChild !== true) continue;
    if (sessionFilter && s.parentSessionId !== sessionFilter && s.sessionId !== sessionFilter) continue;
    subagentSessions.push({
      sessionId: s.sessionId,
      pid: s.pid,
      cwd: s.cwd,
      projectRoot: s.projectRoot ?? null,
      projectSlug: s.projectSlug ?? null,
      model: s.model || "",
      activity: s.activity || "idle",
      streaming: s.streaming === true,
      startedAt: s.startedAt,
      subagentChild: true as const,
      subagentAgent: s.subagentAgent ?? null,
      subagentName: s.subagentName ?? null,
      parentSessionId: s.parentSessionId ?? null,
    });
  }

  const available = collectAvailableAgents(deps, effectiveCwd, options);

  return {
    session: sessionFilter,
    count: agents.length,
    agents,
    subagentSessions,
    available,
  };
}

function canonicalCronId(id: string): string {
  return id.replace(/^(?:persist|project|session):/, "");
}

export function collectCrons(cwd: string, liveSnapshots?: Iterable<RuntimeCronSnapshot>) {
  const storePath = path.join(cwd, ".pi", "cron", "crons.json");
  const outcome = readDurableCronStoreOutcome(storePath);
  const rawTasks = outcome.status === "ok" ? outcome.tasks : [];
  const rawByCanonical = new Map(rawTasks.map((t) => [canonicalCronId(t.id), t]));

  const seenCanonicalIds = new Set<string>();
  const crons: Array<{
    id: string;
    description: string;
    intervalSeconds: number | null;
    atHour: number | null;
    atMinute: number | null;
    persist: boolean;
    paused: boolean;
    quietOnNoop: boolean;
    hasPrecheck: boolean;
    lastOutcome: string | null;
    lastRunAt: string | null;
    runCount: number;
    schedule?: string;
    scope?: string;
    sessionId?: string;
  }> = [];

  // Prefer live pi-ws-server cron snapshots so IDs (e.g. `persist:<uuid>`) and counts
  // match `pi-ws-server` `/api/crons` 1-to-1 without duplicating raw disk entries.
  if (liveSnapshots) {
    const resolvedCwd = path.resolve(cwd);
    for (const snap of liveSnapshots) {
      if (!snap || path.resolve(snap.cwd) !== resolvedCwd) continue;
      for (const t of snap.tasks) {
        if (!t?.id) continue;
        const canonical = canonicalCronId(t.id);
        if (seenCanonicalIds.has(canonical)) continue;
        seenCanonicalIds.add(canonical);
        const diskMatch = rawByCanonical.get(canonical);
        crons.push({
          id: t.id,
          description: t.description ?? diskMatch?.description ?? "",
          intervalSeconds: typeof diskMatch?.intervalMs === "number" ? Math.round(diskMatch.intervalMs / 1000) : null,
          atHour: typeof diskMatch?.atHour === "number" ? diskMatch.atHour : null,
          atMinute: typeof diskMatch?.atMinute === "number" ? diskMatch.atMinute : null,
          persist: t.scope === "project" || t.id.startsWith("persist:") || t.id.startsWith("project:"),
          paused: Boolean(t.paused),
          quietOnNoop: Boolean(t.quiet_on_noop ?? diskMatch?.quiet_on_noop),
          hasPrecheck: Boolean(t.has_precheck ?? diskMatch?.precheck),
          lastOutcome: t.lastOutcome ?? diskMatch?.lastOutcome ?? null,
          lastRunAt: typeof t.lastRun === "number" ? new Date(t.lastRun).toISOString() : null,
          runCount: typeof t.runCount === "number" ? t.runCount : (typeof diskMatch?.runCount === "number" ? diskMatch.runCount : 0),
          ...(t.schedule ? { schedule: t.schedule } : {}),
          ...(t.scope ? { scope: t.scope } : {}),
          sessionId: snap.sessionId,
        });
      }
    }
  }

  for (const t of rawTasks) {
    const canonical = canonicalCronId(t.id);
    if (seenCanonicalIds.has(canonical)) continue;
    seenCanonicalIds.add(canonical);
    crons.push({
      id: t.id,
      description: t.description,
      intervalSeconds: typeof t.intervalMs === "number" ? Math.round(t.intervalMs / 1000) : null,
      atHour: typeof t.atHour === "number" ? t.atHour : null,
      atMinute: typeof t.atMinute === "number" ? t.atMinute : null,
      persist: t.scope === "project",
      paused: Boolean(t.paused),
      quietOnNoop: Boolean(t.quiet_on_noop),
      hasPrecheck: Boolean(t.precheck),
      lastOutcome: t.lastOutcome ?? null,
      lastRunAt: typeof t.lastRun === "number" ? new Date(t.lastRun).toISOString() : null,
      runCount: typeof t.runCount === "number" ? t.runCount : 0,
    });
  }

  const paused = crons.filter((c) => c.paused).length;
  return {
    cwd,
    total: crons.length,
    count: crons.length,
    active: crons.length - paused,
    paused,
    crons,
    tasks: crons,
  };
}

export function collectSettings(
  cwd: string,
  categoryParam: string | null,
  onlyOverridesParam: string | null,
  opts: { remoteCaller?: boolean } = {},
) {
  const layers = getEffectiveSettingsLayers(cwd, { verifyFresh: true }) as {
    global: Record<string, unknown>;
    project: Record<string, unknown>;
  };

  const categoryFilter = categoryParam ? categoryParam.trim().toLowerCase() : null;
  const onlyOverrides = onlyOverridesParam === "true" || onlyOverridesParam === "1";

  const settings: SettingBreakdown[] = [];
  for (const key of Object.keys(SETTINGS_KEYS)) {
    const breakdown = buildSettingBreakdown(cwd, key, layers, {
      revealLocalViewableTokens: !opts.remoteCaller,
    });
    if (!breakdown) continue;
    if (categoryFilter && breakdown.category.toLowerCase() !== categoryFilter) continue;
    if (onlyOverrides && breakdown.source === "D") continue;
    settings.push(breakdown);
  }

  const decisionModelProvider = String(getSetting(cwd, "decision_model_provider") ?? "").trim();
  const decisionModelId = String(getSetting(cwd, "decision_model_id") ?? "").trim();

  return {
    cwd,
    category: categoryFilter,
    onlyOverrides,
    count: settings.length,
    hostResources: getHostResources(),
    decisionModel: {
      enabled: Boolean(getSetting(cwd, "decision_model_enabled")),
      configured: Boolean(decisionModelProvider && decisionModelId),
      provider: decisionModelProvider,
      modelId: decisionModelId,
      timeoutMs: clampDecisionTimeoutMs(getSetting(cwd, "decision_model_timeout_ms")),
    },
    pickers: {
      providers: [...PROVIDER_PICKER_KEYS],
      models: [...MODEL_PICKER_KEYS],
      pairedModelKeys: { ...PAIRED_MODEL_KEYS },
    },
    settings,
  };
}

interface ReadOnlyMemoryLintSummary {
  totalInput: number;
  kept: number;
  expired: number;
  stale: number;
  deduped: number;
  lastRunAt: string;
}

interface ReadOnlyMemoryProvenanceSummary {
  verifiedQuotes: number;
  unverifiedQuotes: number;
  withSourceSession: number;
}

function normalizeLintSummaryReadOnly(raw: any): ReadOnlyMemoryLintSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const totalInput = num(raw.totalInput);
  const kept = num(raw.kept);
  const expired = num(raw.expired);
  const stale = num(raw.stale);
  const deduped = num(raw.deduped);
  const lastRunAt = typeof raw.lastRunAt === "string" && raw.lastRunAt ? raw.lastRunAt : null;
  if (
    totalInput === null ||
    kept === null ||
    expired === null ||
    stale === null ||
    deduped === null ||
    !lastRunAt
  ) {
    return null;
  }
  return { totalInput, kept, expired, stale, deduped, lastRunAt };
}

function readMemoryStateReadOnly(mainRoot: string): {
  topics: Array<{ name: string; entries: number; tokens: number; hotness: number }>;
  lastLint: ReadOnlyMemoryLintSummary | null;
  provenance: ReadOnlyMemoryProvenanceSummary;
} {
  const topicsDir = path.join(mainRoot, ".pi", "memory", "topics");
  const provenance: ReadOnlyMemoryProvenanceSummary = {
    verifiedQuotes: 0,
    unverifiedQuotes: 0,
    withSourceSession: 0,
  };

  // Strictly read-only score + lint lookup against canonical store keys
  // (never triggers legacy FNV->SHA migration or DB creation).
  let scoreEntries: Record<
    string,
    { score?: number; supportVerified?: boolean; sourceSession?: string }
  > = {};
  let lastLint: ReadOnlyMemoryLintSummary | null = null;
  const dbPath = path.join(mainRoot, ".pi", "data", "state.db");
  try {
    const rawState = withReadOnlySqlite(dbPath, (db) => {
      try {
        const rows = db
          .prepare("SELECT store_key, payload FROM kv_state WHERE store_key IN (?, ?)")
          .all(MEMORY_SCORING_STORE_KEY, MEMORY_LINT_STORE_KEY) as Array<{
          store_key?: string;
          payload?: string;
        }>;
        let scoresPayload: any = null;
        let lintPayload: any = null;
        for (const row of rows) {
          if (!row?.payload) continue;
          if (row.store_key === MEMORY_SCORING_STORE_KEY) {
            try {
              scoresPayload = JSON.parse(row.payload);
            } catch (err: any) {
              log.warn("memory_scores_parse_failed", { dbPath, error: String(err?.message ?? err) });
            }
          } else if (row.store_key === MEMORY_LINT_STORE_KEY) {
            try {
              lintPayload = JSON.parse(row.payload);
            } catch (err: any) {
              log.warn("memory_lint_parse_failed", { dbPath, error: String(err?.message ?? err) });
            }
          }
        }
        return { scoresPayload, lintPayload };
      } catch (err) {
        if (isMissingSqliteTableError(err)) return null;
        throw err;
      }
    });
    if (rawState?.scoresPayload?.entries && typeof rawState.scoresPayload.entries === "object") {
      scoreEntries = rawState.scoresPayload.entries as Record<
        string,
        { score?: number; supportVerified?: boolean; sourceSession?: string }
      >;
      for (const entry of Object.values(scoreEntries)) {
        if (entry?.supportVerified === true) provenance.verifiedQuotes++;
        else if (entry?.supportVerified === false) provenance.unverifiedQuotes++;
        if (typeof entry?.sourceSession === "string" && entry.sourceSession) {
          provenance.withSourceSession++;
        }
      }
    }
    lastLint = normalizeLintSummaryReadOnly(rawState?.lintPayload);
  } catch (err: any) {
    log.warn("memory_scores_read_failed", { dbPath, error: String(err?.message ?? err) });
  }

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(topicsDir, { withFileTypes: true });
  } catch {
    return { topics: [], lastLint, provenance };
  }

  const topics: Array<{ name: string; entries: number; tokens: number; hotness: number }> = [];
  for (const d of dirents) {
    if (!d.isFile() || !d.name.endsWith(".md")) continue;
    const name = d.name.slice(0, -".md".length);
    try {
      const content = fs.readFileSync(path.join(topicsDir, d.name), "utf8");
      const lines = content.split(/\r?\n/);
      let entries = 0;
      let hotnessSum = 0;
      for (const line of lines) {
        const parsed = parseTopicLine(line);
        if (parsed) {
          entries++;
          const hash = entryHash(canonicalTopicLine(parsed));
          const scored = scoreEntries[hash];
          if (scored && typeof scored.score === "number" && Number.isFinite(scored.score)) {
            hotnessSum += scored.score;
          }
        } else if (/^\s*-\s+\S/.test(line)) {
          entries++;
        }
      }
      const tokens = Math.ceil(content.length / 4);
      const hotness = Number(hotnessSum.toFixed(3));
      topics.push({ name, entries, tokens, hotness });
    } catch (err: any) {
      log.warn("memory_topic_read_failed", { file: d.name, error: String(err?.message ?? err) });
    }
  }

  return {
    topics: topics.sort((a, b) => b.hotness - a.hotness || a.name.localeCompare(b.name)),
    lastLint,
    provenance,
  };
}

export function collectMemory(
  cwd: string,
  deps?: PidashApiDeps,
  opts: { remoteCaller?: boolean; nonLoopbackCaller?: boolean } = {},
) {
  const mainRoot = resolveMainRootReadOnly(cwd);
  const memoryDir = path.join(mainRoot, ".pi", "memory");
  const memoryExists = fs.existsSync(memoryDir);

  const memState = memoryExists
    ? readMemoryStateReadOnly(mainRoot)
    : {
        topics: [],
        lastLint: null,
        provenance: { verifiedQuotes: 0, unverifiedQuotes: 0, withSourceSession: 0 },
      };
  const { topics, lastLint, provenance } = memState;
  const totalEntries = topics.reduce((sum, t) => sum + t.entries, 0);
  const totalTokens = topics.reduce((sum, t) => sum + t.tokens, 0);
  const tokenBudget = getMemoryTokenBudget(cwd);
  const tokenBudgetPct = tokenBudget > 0 ? Math.round((totalTokens / tokenBudget) * 100) : 0;

  const watermarkPath = path.join(memoryDir, ".dream-watermark");
  const lastDreamAt = memoryExists ? readRegularSmallTextFile(watermarkPath, 128) : null;

  const promotionsPath = path.join(memoryDir, "promotions.md");
  let pendingPromotionsCount = 0;
  let pendingOptimizations: Array<{
    id: string;
    text: string;
    targetFile: string | null;
    measuredWaste: string | null;
    suggestion: string | null;
    evidenceCount: number | null;
    reason: string;
    created: string;
  }> = [];
  if (memoryExists && fs.existsSync(promotionsPath)) {
    try {
      const content = fs.readFileSync(promotionsPath, "utf8");
      const proposed = parsePromotionsMarkdown(content).filter((c) => c.status === "proposed");
      pendingPromotionsCount = proposed.length;
      pendingOptimizations = proposed
        .filter((c) => c.destination === "optimize")
        .map((c) => {
          let targetFile = c.targetFile ?? null;
          if ((opts.remoteCaller || opts.nonLoopbackCaller) && targetFile && path.isAbsolute(targetFile)) {
            const rel = path.relative(mainRoot, targetFile);
            targetFile = rel && !rel.startsWith("..") && !path.isAbsolute(rel)
              ? rel
              : path.basename(targetFile);
          }
          return {
            id: c.id,
            text: c.text,
            targetFile,
            measuredWaste: c.measuredWaste ?? null,
            suggestion: c.suggestion ?? null,
            evidenceCount: c.evidenceCount ?? null,
            reason: c.reason,
            created: c.createdAt,
          };
        });
    } catch (err: any) {
      log.warn("memory_promotions_read_failed", { promotionsPath, error: String(err?.message ?? err) });
    }
  }

  const learningQueuePath = path.join(memoryDir, "learning-candidates.jsonl");
  const learningQueueRaw = memoryExists ? readRegularSmallTextFile(learningQueuePath, 256 * 1024) : null;
  const pendingLearningCandidatesCount = learningQueueRaw
    ? learningQueueRaw.split("\n").filter((l) => l.trim().length > 0).length
    : 0;

  const decisionModel = deps ? collectDecisionModel(deps, cwd, opts) : null;

  return {
    cwd,
    topicCount: topics.length,
    totalEntries,
    totalTokens,
    tokenBudget,
    tokenBudgetPct,
    lastDreamAt,
    autoDream: {
      enabled: Boolean(getSetting(cwd, "dream_auto_enable")),
      intervalHours: Number(getSetting(cwd, "dream_interval_hours")),
    },
    pendingPromotionsCount,
    pendingOptimizationCount: pendingOptimizations.length,
    pendingOptimizations,
    pendingLearningCandidatesCount,
    lastLint,
    provenance,
    ...(decisionModel
      ? {
          decisionModel: {
            enabled: decisionModel.enabled,
            provider: decisionModel.provider,
            modelId: decisionModel.modelId,
            telemetry: decisionModel.stats.memoryTelemetry,
          },
        }
      : {}),
    topics,
  };
}

function normalizeReviewStatus(raw: ReviewState["status"]): "clean" | "findings" | "needed" | "in_progress" | "none" {
  switch (raw) {
    case "clean": return "clean";
    case "has_findings": return "findings";
    case "needs_review": return "needed";
    case "in_progress": return "in_progress";
    default: return "none";
  }
}

function normalizeReviewSubjectReadOnly(raw: any): ReviewSubject | null {
  if (!raw || typeof raw !== "object") return null;
  const str = (v: any) => (typeof v === "string" && v ? v : null);
  switch (raw.kind) {
    case "pr": {
      const repo = str(raw.repo);
      const head_sha = str(raw.head_sha);
      const number = Number(raw.number);
      return repo && head_sha && Number.isInteger(number) && number > 0
        ? { kind: "pr", repo, number, head_sha }
        : null;
    }
    case "issue": {
      const repo = str(raw.repo);
      const number = Number(raw.number);
      return repo && Number.isInteger(number) && number > 0 ? { kind: "issue", repo, number } : null;
    }
    case "local": {
      const head_sha = str(raw.head_sha);
      return head_sha ? { kind: "local", head_sha } : null;
    }
    case "plan": {
      const p = str(raw.path);
      return p ? { kind: "plan", path: p } : null;
    }
    case "other": {
      const id = str(raw.id);
      return id ? { kind: "other", id } : null;
    }
    default:
      return null;
  }
}

function parseLastValidJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  // Support pretty-printed single JSON objects (matching state-jsonl.ts canonical reader)
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === "object" && !Array.isArray(whole)) {
      return whole as Record<string, unknown>;
    }
  } catch {
    /* fall through to line-by-line JSONL scan */
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* skip malformed line */
    }
  }
  return null;
}

type ReviewStateReadResult =
  | { ok: true; state: Partial<ReviewState> | null }
  | { ok: false; error: string };

/** Strictly read-only review-state reader — never creates dirs/DBs, migrates, or writes markers. */
function readReviewStateReadOnly(cwd: string): ReviewStateReadResult {
  const wtRoot = resolveWorktreeRoot(cwd);
  const dataDir = path.join(wtRoot, ".pi", "data");
  const runDbPath = path.join(wtRoot, ".pi", "run", "state.db");
  const dataDbPath = path.join(dataDir, "state.db");
  // Containerized supervised Podman peers store per-peer review state in `.pi/run/state.db`
  // so it stays isolated from the shared `:rw` host project `.pi/data/state.db`.
  const hasRunDb = fs.existsSync(runDbPath);
  const dbPath = hasRunDb ? runDbPath : dataDbPath;

  let sqliteOutcome: { kind: "found"; raw: Record<string, unknown> } | { kind: "absent" } | { kind: "error"; error: string } = {
    kind: "absent",
  };

  if (fs.existsSync(dbPath)) {
    try {
      const result = withReadOnlySqlite(dbPath, (db) => {
        try {
          const row = db
            .prepare("SELECT payload FROM kv_state WHERE store_key = ?")
            .get("pi-config-review-state") as { payload?: unknown } | undefined;
          if (!row) return { kind: "absent" as const };
          if (typeof row.payload !== "string") {
            return { kind: "error" as const, error: "review state SQLite payload is not a string" };
          }
          const parsed = JSON.parse(row.payload);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { kind: "error" as const, error: "review state SQLite payload is not a JSON object" };
          }
          return { kind: "found" as const, raw: parsed as Record<string, unknown> };
        } catch (err: any) {
          if (isMissingSqliteTableError(err)) return { kind: "absent" as const };
          return { kind: "error" as const, error: String(err?.message ?? err) };
        }
      });
      if (result) sqliteOutcome = result;
    } catch (err: any) {
      sqliteOutcome = { kind: "error", error: String(err?.message ?? err) };
    }
  }

  if (sqliteOutcome.kind === "error") {
    // Authoritative DB row/file is corrupt or unreadable — NEVER silently fall back to stale legacy files.
    log.warn("review_state_sqlite_read_failed", { dbPath, error: sqliteOutcome.error });
    return { ok: false, error: sqliteOutcome.error };
  }

  let raw: Record<string, unknown> | null = sqliteOutcome.kind === "found" ? sqliteOutcome.raw : null;

  if (!raw && !hasRunDb) {
    const jsonlPath = path.join(dataDir, "pi-config-review-state.jsonl");
    if (fs.existsSync(jsonlPath)) {
      try {
        raw = parseLastValidJsonObject(fs.readFileSync(jsonlPath, "utf8"));
      } catch (err: any) {
        log.warn("review_state_jsonl_read_failed", { jsonlPath, error: String(err?.message ?? err) });
      }
    }
  }

  if (!raw && !hasRunDb) {
    const legacyJsonPath = path.join(dataDir, "pi-config-review-state.json");
    if (fs.existsSync(legacyJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(legacyJsonPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          raw = parsed as Record<string, unknown>;
        }
      } catch (err: any) {
        log.warn("review_state_json_read_failed", { legacyJsonPath, error: String(err?.message ?? err) });
      }
    }
  }

  if (!raw) return { ok: true, state: null };

  const validStatuses = new Set<ReviewState["status"]>(["none", "needs_review", "in_progress", "has_findings", "clean"]);
  const status: ReviewState["status"] = validStatuses.has(raw.status as ReviewState["status"])
    ? (raw.status as ReviewState["status"])
    : "none";
  return {
    ok: true,
    state: {
      status,
      cycle: Number.isInteger(raw.cycle) && (raw.cycle as number) >= 0 ? (raw.cycle as number) : 0,
      subject: normalizeReviewSubjectReadOnly(raw.subject),
      findings_count:
        Number.isInteger(raw.findings_count) && (raw.findings_count as number) >= 0 ? (raw.findings_count as number) : 0,
      reviewers_pending: Array.isArray(raw.reviewers_pending)
        ? raw.reviewers_pending.filter((r: unknown): r is string => typeof r === "string")
        : [],
      tests_passed: raw.tests_passed === true,
      last_clean_at: typeof raw.last_clean_at === "string" ? raw.last_clean_at : null,
    },
  };
}

export function collectReview(cwd: string) {
  const enabled = Boolean(getSetting(cwd, "review_loop_enforcement"));
  const readResult = readReviewStateReadOnly(cwd);
  if (!readResult.ok) {
    return {
      cwd,
      enabled,
      status: "unavailable" as const,
      rawStatus: "unavailable" as const,
      error: readResult.error,
      lastReviewedSha: null,
      cycle: 0,
      findingsCount: 0,
      reviewersPending: [] as string[],
      testsPassed: false,
      lastCleanAt: null,
    };
  }
  const state = readResult.state;
  const rawStatus: ReviewState["status"] = state?.status ?? "none";
  const lastReviewedSha =
    state?.subject && "head_sha" in state.subject && typeof state.subject.head_sha === "string"
      ? state.subject.head_sha
      : null;

  return {
    cwd,
    enabled,
    status: normalizeReviewStatus(rawStatus),
    rawStatus,
    lastReviewedSha,
    cycle: state?.cycle ?? 0,
    findingsCount: state?.findings_count ?? 0,
    reviewersPending: state?.reviewers_pending ? [...state.reviewers_pending] : [],
    testsPassed: state?.tests_passed ?? false,
    lastCleanAt: state?.last_clean_at ?? null,
  };
}

function isTrailEnabledReadOnly(cwd: string): boolean {
  const main = tryResolveMainCheckoutRoot(cwd);
  if (main && path.resolve(main) !== path.resolve(cwd)) {
    const own = findSettingsFile(path.join(cwd, ".pi"));
    const value = own ? parseSettingsFile(own).trail_enable : undefined;
    if (typeof value === "boolean") return value;
    return Boolean(getSetting(main, "trail_enable"));
  }
  return Boolean(getSetting(cwd, "trail_enable"));
}

function findTrailWiringFile(root: string): string | null {
  const modern = path.join(root, ".trail", "cache", ".graph", "wiring.json");
  if (fs.existsSync(modern)) return modern;
  const legacy = path.join(root, "graft", ".graph", "wiring.json");
  if (fs.existsSync(legacy)) return legacy;
  return null;
}

function resolveGitIndexMtimeMs(root: string): number | null {
  const dotGit = path.join(root, ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      const idx = path.join(dotGit, "index");
      return fs.existsSync(idx) ? fs.statSync(idx).mtimeMs : null;
    }
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (match) {
        const gitDir = path.resolve(root, match[1].trim());
        const idx = path.join(gitDir, "index");
        return fs.existsSync(idx) ? fs.statSync(idx).mtimeMs : null;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function readTrailSessionTokenSavings(root: string, sessionParam: string | null): number {
  const tmpDir = path.join(root, ".pi", "tmp");
  if (!fs.existsSync(tmpDir)) return 0;

  const readFileSavings = (file: string): number => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const val = parsed?.tokenSavings;
      return Number.isSafeInteger(val) && val >= 0 ? val : 0;
    } catch {
      return 0;
    }
  };

  if (sessionParam && sessionParam.trim()) {
    const hash = createHash("sha256").update(sessionParam.trim()).digest("hex");
    return readFileSavings(path.join(tmpDir, `trail-savings-${hash}.json`));
  }

  let total = 0;
  try {
    for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith("trail-savings-") || !entry.name.endsWith(".json")) continue;
      total += readFileSavings(path.join(tmpDir, entry.name));
    }
  } catch {
    /* ignore */
  }
  return total;
}

export function collectTrail(cwd: string, sessionParam: string | null = null) {
  const wtRoot = resolveWorktreeRoot(cwd);
  const enabled = isTrailEnabledReadOnly(wtRoot);
  const wiringPath = findTrailWiringFile(wtRoot);
  const sessionTokenSavings = readTrailSessionTokenSavings(wtRoot, sessionParam);

  if (!wiringPath) {
    return {
      cwd,
      enabled,
      status: "missing" as const,
      fileCount: 0,
      nodeCount: 0,
      sessionTokenSavings,
    };
  }

  try {
    const wiringStat = fs.statSync(wiringPath);
    const parsed = JSON.parse(fs.readFileSync(wiringPath, "utf8")) as {
      nodes?: Array<{ path?: string }>;
      meta?: { nodeCount?: number };
    };
    const nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
    const filePaths = new Set<string>();
    for (const n of nodes) {
      if (typeof n?.path === "string" && n.path) filePaths.add(n.path);
    }
    const nodeCount = Number.isSafeInteger(parsed?.meta?.nodeCount)
      ? (parsed.meta!.nodeCount as number)
      : nodes.length;

    const indexMtimeMs = resolveGitIndexMtimeMs(wtRoot);
    const stale = indexMtimeMs !== null && indexMtimeMs - wiringStat.mtimeMs > TRAIL_STALE_SKEW_MS;

    return {
      cwd,
      enabled,
      status: stale ? ("stale" as const) : ("indexed" as const),
      fileCount: filePaths.size,
      nodeCount,
      sessionTokenSavings,
    };
  } catch (err: any) {
    log.warn("trail_wiring_read_failed", { wiringPath, error: String(err?.message ?? err) });
    return {
      cwd,
      enabled,
      status: "missing" as const,
      fileCount: 0,
      nodeCount: 0,
      sessionTokenSavings,
    };
  }
}

function isSkillContentAdopted(content: string): boolean {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  return match !== null && match[1].split(/\r?\n/).some((line) => SKILL_MAINTENANCE_MARKER_RE.test(line));
}

export { hasRequireBeforeWork as isSkillRequireBeforeWork };

function isPackageSkillRealPath(realFile: string, realPackageSkillsDir: string): boolean {
  const normalized = realFile.replace(/\\/g, "/");
  if (
    normalized.includes("/pi-orchestrator-config/skills/") ||
    normalized.includes("/node_modules/")
  ) {
    return true;
  }
  const rel = path.relative(realPackageSkillsDir, realFile);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function collectSkills(deps: PidashApiDeps, cwd: string) {
  const homeDir = deps.homeDir ?? os.homedir();
  const packageRoot = deps.packageRoot ?? defaultPackageRoot();
  const mainRoot = resolveMainRootReadOnly(cwd);
  const packageSkillsDir = path.join(packageRoot, "skills");
  const realPackageSkillsDir = tryRealPath(packageSkillsDir);

  const roots: Array<{ dir: string; scope: "project" | "user" | "package"; origin: "top-level" | "package" }> = [
    { dir: path.join(cwd, ".pi", "skills"), scope: "project", origin: "top-level" },
  ];
  if (path.resolve(mainRoot) !== path.resolve(cwd)) {
    roots.push({ dir: path.join(mainRoot, ".pi", "skills"), scope: "project", origin: "top-level" });
  }
  roots.push(
    { dir: path.join(homeDir, ".pi", "agent", "skills"), scope: "user", origin: "top-level" },
    { dir: path.join(homeDir, ".agents", "skills"), scope: "user", origin: "top-level" },
    { dir: packageSkillsDir, scope: "package", origin: "package" },
  );

  const byName = new Map<
    string,
    {
      name: string;
      scope: "project" | "user" | "package";
      origin: "top-level" | "package";
      adoptable: boolean;
      adopted: boolean;
      requireBeforeWork: boolean;
    }
  >();

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (byName.has(entry.name)) continue;
      const skillFile = path.join(root.dir, entry.name, "SKILL.md");
      let content: string;
      try {
        if (!fs.statSync(skillFile).isFile()) continue;
        content = readFrontmatterBlock(skillFile);
      } catch {
        continue;
      }
      const realSkillFile = tryRealPath(skillFile);
      const isPkg = root.origin === "package" || isPackageSkillRealPath(realSkillFile, realPackageSkillsDir);
      const adoptable = !isPkg;
      const adopted = adoptable && isSkillContentAdopted(content);
      const requireBeforeWork = hasRequireBeforeWork(content);
      byName.set(entry.name, {
        name: entry.name,
        scope: root.scope,
        origin: isPkg ? "package" : "top-level",
        adoptable,
        adopted,
        requireBeforeWork,
      });
    }
  }

  const loaded = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const adopted = loaded.filter((s) => s.adopted).map((s) => s.name);
  const unmarkedAdoptable = loaded.filter((s) => s.adoptable && !s.adopted).map((s) => s.name);
  const requireBeforeWorkNames = loaded.filter((s) => s.requireBeforeWork).map((s) => s.name);

  return {
    cwd,
    total: loaded.length,
    adoptedCount: adopted.length,
    unmarkedAdoptableCount: unmarkedAdoptable.length,
    requireBeforeWorkCount: requireBeforeWorkNames.length,
    loaded,
    adopted,
    unmarkedAdoptable,
    requireBeforeWork: requireBeforeWorkNames,
  };
}

export async function collectDaemons(deps: PidashApiDeps, cwd: string, opts: { remoteCaller?: boolean } = {}) {
  const probe = deps.probeLocalHttp ?? defaultProbeLocalHttp;
  const env = deps.env ?? process.env;
  const pidashPort = deps.getPort();
  const piWsBindSetting = resolveSetting(cwd, "pi_ws_bind");
  const pidashBindSetting = resolveSetting(cwd, "pidash_bind");
  const configuredPiWsBind = String(piWsBindSetting?.value || "127.0.0.1");
  const resolvedConfiguredPidashBind =
    piWsBindSetting && piWsBindSetting.source !== "D"
      ? String(piWsBindSetting.value || "127.0.0.1")
      : pidashBindSetting && pidashBindSetting.source !== "D"
        ? String(pidashBindSetting.value || "127.0.0.1")
        : configuredPiWsBind;
  const pidashBind = deps.getBind?.() || resolvedConfiguredPidashBind;
  const configuredPidiffBind = String(getSetting(cwd, "pidiff_bind") || "127.0.0.1");
  const configuredStatuspageBind = String(getSetting(cwd, "statuspage_bind") || "127.0.0.1");
  const startupError = deps.getStartupError?.() ?? null;
  const piClients = deps.getPiClients();

  const lanHost = resolveLanIpv4(deps.interfaces);
  const pidash = {
    running: true,
    healthy: !startupError,
    status: startupError ? "degraded" : "ok",
    ...(startupError ? { startupError } : {}),
    port: pidashPort,
    bind: pidashBind,
    url: resolveReachableUrl({ bind: pidashBind, port: pidashPort, interfaces: deps.interfaces }).url,
    sessions: piClients.size,
    browsers: deps.getBrowserCount(),
    uptime: process.uptime(),
  };

  const mainRoot = resolveMainRootReadOnly(cwd);
  const candidateDirs = [
    path.join(cwd, ".pi", "run"),
    path.join(cwd, ".pi", "tmp"),
    ...(path.resolve(mainRoot) !== path.resolve(cwd)
      ? [path.join(mainRoot, ".pi", "run"), path.join(mainRoot, ".pi", "tmp")]
      : []),
  ];

  let pidiffPort: number | null = null;
  let pidiffPid: number | null = null;
  for (const dir of candidateDirs) {
    const portVal = parsePositiveInt(readRegularSmallTextFile(path.join(dir, "pidiff.port"), 32));
    if (portVal !== null) {
      pidiffPort = portVal;
      pidiffPid = parsePositiveInt(readRegularSmallTextFile(path.join(dir, "pidiff.pid"), 32));
      break;
    }
  }

  const sidecarPort =
    deps.sidecarPort ??
    (parsePositiveInt(env.SIDECAR_PORT ?? null) ?? DEFAULT_SIDECAR_PORT);

  const homeDir = deps.homeDir ?? os.homedir();
  const statuspageLockRaw = readRegularSmallTextFile(path.join(homeDir, ".pi", "statuspage-server.lock"), 4096);
  let statuspagePort: number | null = deps.statuspagePort ?? null;
  let statuspagePid: number | null = null;
  let statuspageLockBind: string | null = null;
  if (statuspageLockRaw) {
    try {
      const parsed = JSON.parse(statuspageLockRaw);
      if (parsed && typeof parsed === "object") {
        const lockPort = Number((parsed as { port?: unknown }).port);
        const lockPid = Number((parsed as { pid?: unknown }).pid);
        const lockBind = (parsed as { bind?: unknown }).bind;
        if (statuspagePort === null && Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535) {
          statuspagePort = lockPort;
        }
        if (Number.isInteger(lockPid) && lockPid > 0) {
          statuspagePid = lockPid;
        }
        if (typeof lockBind === "string" && lockBind.trim()) {
          statuspageLockBind = lockBind.trim();
        }
      }
    } catch {
      /* ignore corrupt lockfile */
    }
  }
  if (statuspagePort === null) {
    const envSpPort = parsePositiveInt(env.PI_STATUSPAGE_PORT ?? null);
    if (envSpPort !== null) {
      statuspagePort = envSpPort;
    } else {
      const settingSpPort = getSetting(cwd, "statuspage_port");
      if (typeof settingSpPort === "number" && Number.isInteger(settingSpPort) && settingSpPort > 0 && settingSpPort <= 65535) {
        statuspagePort = settingSpPort;
      }
    }
  }

  const piWsLockPath = env.PI_WS_LOCKFILE?.trim() || path.join(homeDir, ".pi", "pi-ws-server.lock");
  const piWsLockRaw = readRegularSmallTextFile(piWsLockPath, 4096);
  let piWsPort: number | null = deps.piWsPort ?? null;
  let piWsPid: number | null = null;
  let piWsLockBind: string | null = null;
  let piWsLockProtocolVersion: number | null = null;
  if (piWsLockRaw) {
    try {
      const parsed = JSON.parse(piWsLockRaw);
      if (parsed && typeof parsed === "object") {
        const lockPort = Number((parsed as { port?: unknown }).port);
        const lockPid = Number((parsed as { pid?: unknown }).pid);
        const lockBind = (parsed as { bind?: unknown }).bind;
        const lockProto = Number((parsed as { protocolVersion?: unknown }).protocolVersion);
        if (piWsPort === null && Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535) {
          piWsPort = lockPort;
        }
        if (Number.isInteger(lockPid) && lockPid > 0) {
          piWsPid = lockPid;
        }
        if (typeof lockBind === "string" && lockBind.trim()) {
          piWsLockBind = lockBind.trim();
        }
        if (Number.isInteger(lockProto) && lockProto > 0) {
          piWsLockProtocolVersion = lockProto;
        }
      }
    } catch {
      /* ignore corrupt lockfile */
    }
  }
  if (piWsPort === null) {
    const envPiWsPort = parsePositiveInt(env.PI_WS_PORT ?? null);
    if (envPiWsPort !== null) {
      piWsPort = envPiWsPort;
    } else {
      const settingPiWsPort = getSetting(cwd, "pi_ws_port");
      if (typeof settingPiWsPort === "number" && Number.isInteger(settingPiWsPort) && settingPiWsPort > 0 && settingPiWsPort <= 65535) {
        piWsPort = settingPiWsPort;
      }
    }
  }

  const pidiffProbeHost = resolveLocalProbeHost(configuredPidiffBind);
  const statuspageProbeHost = resolveLocalProbeHost(statuspageLockBind ?? configuredStatuspageBind);
  const piWsProbeHost = resolveLocalProbeHost(piWsLockBind ?? configuredPiWsBind);

  const [pidiffProbe, sidecarProbe, statuspageProbe, piWsProbe] = await Promise.all([
    pidiffPort !== null ? probe(pidiffPort, "/api/health", HEALTH_PROBE_TIMEOUT_MS, pidiffProbeHost) : Promise.resolve(null),
    probe(sidecarPort, "/health", HEALTH_PROBE_TIMEOUT_MS, "127.0.0.1"),
    statuspagePort !== null ? probe(statuspagePort, "/api/health", HEALTH_PROBE_TIMEOUT_MS, statuspageProbeHost) : Promise.resolve(null),
    piWsPort !== null ? probe(piWsPort, "/api/health", HEALTH_PROBE_TIMEOUT_MS, piWsProbeHost) : Promise.resolve(null),
  ]);

  const pidiffRunning = Boolean(pidiffProbe?.ok && pidiffProbe.body && typeof pidiffProbe.body === "object");
  const pidiffStatus = pidiffRunning && typeof pidiffProbe?.body?.status === "string"
    ? (pidiffProbe.body.status as string)
    : pidiffRunning
      ? "ok"
      : "stopped";

  const sidecarBody = sidecarProbe?.body && typeof sidecarProbe.body === "object" ? sidecarProbe.body : null;
  const sidecarRunning = Boolean(sidecarProbe && sidecarBody && typeof sidecarBody.status === "string");

  const statuspageBody =
    statuspageProbe?.ok && statuspageProbe.body && typeof statuspageProbe.body === "object"
      ? statuspageProbe.body
      : null;
  const statuspageRunning = Boolean(
    statuspageBody && statuspageBody.service === "statuspage" && statuspageBody.status === "ok",
  );
  const resolvedSpPort =
    statuspageRunning && Number.isInteger(statuspageBody.port)
      ? (statuspageBody.port as number)
      : statuspageRunning
        ? statuspagePort
        : null;
  const resolvedSpPid =
    statuspageRunning && Number.isInteger(statuspageBody.pid)
      ? (statuspageBody.pid as number)
      : statuspageRunning
        ? statuspagePid
        : null;

  const resolvedSpBind =
    statuspageRunning && typeof statuspageBody?.bind === "string" && statuspageBody.bind
      ? (statuspageBody.bind as string)
      : configuredStatuspageBind;
  const rawSpAutoRefresh =
    statuspageRunning && statuspageBody?.auto_refresh && typeof statuspageBody.auto_refresh === "object"
      ? (statuspageBody.auto_refresh as Record<string, unknown>)
      : null;
  const resolvedSpAutoRefresh = rawSpAutoRefresh
    ? {
        enabled: Boolean(rawSpAutoRefresh.enabled),
        intervalMinutes:
          typeof rawSpAutoRefresh.interval_minutes === "number" && Number.isFinite(rawSpAutoRefresh.interval_minutes)
            ? rawSpAutoRefresh.interval_minutes
            : 0,
        running: Boolean(rawSpAutoRefresh.running),
        lastRunAt:
          typeof rawSpAutoRefresh.last_run_at === "string" && rawSpAutoRefresh.last_run_at
            ? rawSpAutoRefresh.last_run_at
            : null,
        nextRunAt:
          typeof rawSpAutoRefresh.next_run_at === "string" && rawSpAutoRefresh.next_run_at
            ? rawSpAutoRefresh.next_run_at
            : null,
        lastError:
          typeof rawSpAutoRefresh.last_error === "string" && rawSpAutoRefresh.last_error
            ? rawSpAutoRefresh.last_error
            : null,
      }
    : null;
  const resolvedPidiffBind =
    pidiffRunning && typeof pidiffProbe?.body?.bind === "string" && pidiffProbe.body.bind
      ? (pidiffProbe.body.bind as string)
      : configuredPidiffBind;

  const piWsBody =
    piWsProbe?.ok && piWsProbe.body && typeof piWsProbe.body === "object"
      ? piWsProbe.body
      : null;
  const piWsRunning = Boolean(
    piWsBody && piWsBody.service === "pi-ws-server" && piWsBody.status === "ok",
  );
  const resolvedPiWsPort =
    piWsRunning && Number.isInteger(piWsBody.port)
      ? (piWsBody.port as number)
      : piWsRunning
        ? piWsPort
        : null;
  const resolvedPiWsPid =
    piWsRunning && Number.isInteger(piWsBody.pid)
      ? (piWsBody.pid as number)
      : piWsRunning
        ? piWsPid
        : null;
  const resolvedPiWsBind =
    piWsRunning && typeof piWsBody?.bind === "string" && piWsBody.bind
      ? (piWsBody.bind as string)
      : piWsLockBind ?? configuredPiWsBind;

  return {
    cwd,
    lanHost,
    pidash,
    pidiff: {
      running: pidiffRunning,
      healthy: pidiffRunning && pidiffStatus === "ok",
      status: pidiffStatus,
      port: pidiffRunning ? pidiffPort : null,
      bind: resolvedPidiffBind,
      pid: pidiffRunning ? pidiffPid : null,
      url:
        pidiffRunning && pidiffPort !== null
          ? resolveReachableUrl({ bind: resolvedPidiffBind, port: pidiffPort, interfaces: deps.interfaces }).url
          : null,
    },
    statuspage: {
      running: statuspageRunning,
      healthy: statuspageRunning,
      status: statuspageRunning ? "ok" : "stopped",
      port: resolvedSpPort,
      bind: resolvedSpBind,
      pid: resolvedSpPid,
      url:
        resolvedSpPort !== null
          ? resolveReachableUrl({ bind: resolvedSpBind, port: resolvedSpPort, interfaces: deps.interfaces }).url
          : null,
      hub: statuspageRunning ? Boolean(statuspageBody?.hub) : false,
      repos: statuspageRunning && typeof statuspageBody?.repos === "number" ? (statuspageBody.repos as number) : 0,
      autoRefresh: resolvedSpAutoRefresh,
    },
    piWs: {
      running: piWsRunning,
      healthy: piWsRunning,
      status: piWsRunning ? "ok" : "stopped",
      port: resolvedPiWsPort,
      bind: resolvedPiWsBind,
      pid: opts.remoteCaller ? null : resolvedPiWsPid,
      sessions: piWsRunning && typeof piWsBody?.sessions === "number" ? (piWsBody.sessions as number) : 0,
      peers: piWsRunning && typeof piWsBody?.peers === "number" ? (piWsBody.peers as number) : 0,
      clients: piWsRunning && typeof piWsBody?.clients === "number" ? (piWsBody.clients as number) : 0,
      protocolVersion:
        piWsRunning && typeof piWsBody?.protocolVersion === "number"
          ? (piWsBody.protocolVersion as number)
          : piWsLockProtocolVersion,
      url:
        resolvedPiWsPort !== null
          ? resolveReachableUrl({ bind: resolvedPiWsBind, port: resolvedPiWsPort, interfaces: deps.interfaces }).url
          : null,
    },
    piSidecar: {
      running: sidecarRunning,
      healthy: sidecarRunning && sidecarBody?.status === "ok",
      status: sidecarRunning ? (sidecarBody.status as string) : "stopped",
      port: sidecarRunning ? sidecarPort : null,
    },
    logs: await collectLogs(),
  };
}

/** Limits for `~/.pi/logs` and the result of the last daily sweep (#2091). */
export async function collectLogs(): Promise<{ limits: LogLimits; lastSweep: LogSweepResult | null }> {
  return { limits: readLogLimits(), lastSweep: await readLastLogSweep() };
}

/** Count HMAC-verified persistent folder and host approvals using a strictly read-only SQLite handle. */
function countApprovalsReadOnly(
  cwd: string,
  projectDbPath: string,
  homeDir: string,
): { folderApprovals: number; hostGrants: number } {
  if (!fs.existsSync(projectDbPath)) return { folderApprovals: 0, hostGrants: 0 };

  const key = readApprovalHmacKey(getApprovalHmacKeyPath(homeDir));
  const projectDbId = resolveProjectDbIdentity(projectDbPath, cwd, homeDir);
  let folderApprovals = 0;
  let hostGrants = 0;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(projectDbPath, { readOnly: true });

    try {
      const rows = db
        .prepare("SELECT scope, target_path, restricted_root, signature FROM restricted_folder_approvals")
        .all() as Array<{ scope?: string; target_path?: string; restricted_root?: string; signature?: string }>;
      if (key) {
        for (const row of rows) {
          if (
            (row.scope === "file" || row.scope === "directory") &&
            typeof row.target_path === "string" &&
            typeof row.restricted_root === "string" &&
            typeof row.signature === "string" &&
            verifyApprovalSignature(key, projectDbId, row.scope, row.target_path, row.restricted_root, row.signature)
          ) {
            folderApprovals++;
          }
        }
      }
    } catch (err: any) {
      if (!isMissingSqliteTableError(err)) {
        log.warn("restricted_folder_approvals_count_failed", { error: String(err?.message ?? err) });
      }
    }

    try {
      const rows = db
        .prepare("SELECT tool_name, hostname, signature FROM tool_host_approvals")
        .all() as Array<{ tool_name?: string; hostname?: string; signature?: string }>;
      if (key) {
        for (const row of rows) {
          if (
            typeof row.tool_name === "string" &&
            typeof row.hostname === "string" &&
            typeof row.signature === "string" &&
            isValidExactHostname(row.hostname) &&
            verifyHostApprovalSignature(key, projectDbId, row.tool_name, row.hostname, row.signature)
          ) {
            hostGrants++;
          }
        }
      }
    } catch (err: any) {
      if (!isMissingSqliteTableError(err)) {
        log.warn("tool_host_approvals_count_failed", { error: String(err?.message ?? err) });
      }
    }
  } catch (err: any) {
    log.warn("security_state_db_read_failed", { projectDbPath, error: String(err?.message ?? err) });
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }

  return { folderApprovals, hostGrants };
}

export function collectDecisionModel(
  deps: PidashApiDeps,
  cwd: string,
  opts: { remoteCaller?: boolean } = {},
) {
  // Verify mtime freshness against disk so live settings edits reflect immediately without 30s TTL lag.
  getEffectiveSettingsLayers(cwd, { verifyFresh: true });
  const enabled = Boolean(getSetting(cwd, "decision_model_enabled"));
  const rawProvider = String(getSetting(cwd, "decision_model_provider") ?? "").trim();
  const rawModelId = String(getSetting(cwd, "decision_model_id") ?? "").trim();
  const provider =
    rawProvider ? String(sanitizeSettingValueForModel("decision_model_provider", rawProvider) ?? "") : "";
  const modelId =
    rawModelId ? String(sanitizeSettingValueForModel("decision_model_id", rawModelId) ?? "") : "";
  const timeoutMs = clampDecisionTimeoutMs(getSetting(cwd, "decision_model_timeout_ms"));
  const mainRoot = tryRealPath(resolveMainRootReadOnly(cwd));

  const matchedSessionStats: DecisionModelRuntimeStats[] = [];
  for (const client of deps.getPiClients().values()) {
    const s = client.session;
    if (opts.remoteCaller && (s.supervisedPeer === true || s.localhostOnly === true)) {
      continue;
    }
    const sanitized = sanitizeDecisionModelStats(s.decisionModelStats);
    if (!sanitized) continue;
    const sessionRoot = s.projectRoot
      ? tryRealPath(s.projectRoot)
      : s.cwd
        ? tryRealPath(resolveMainRootReadOnly(s.cwd))
        : "";
    if (sessionRoot && sessionRoot === mainRoot) {
      matchedSessionStats.push(sanitized);
    }
  }

  let stats: DecisionModelRuntimeStats;
  if (matchedSessionStats.length > 0) {
    stats = aggregateDecisionModelStats(matchedSessionStats);
  } else if (typeof deps.getDecisionModelStats === "function") {
    stats = sanitizeDecisionModelStats(deps.getDecisionModelStats()) ?? createEmptyDecisionModelStats();
  } else {
    stats = createEmptyDecisionModelStats();
  }

  return {
    cwd,
    enabled,
    configured: Boolean(provider && modelId),
    provider,
    modelId,
    timeoutMs,
    stats,
    advisorPreGate: stats.advisorPreGate,
    agentRouter: stats.agentRouter,
    memoryTelemetry: stats.memoryTelemetry,
  };
}

export function collectSecurity(deps: PidashApiDeps, cwd: string, opts: { remoteCaller?: boolean } = {}) {
  const homeDir = deps.homeDir ?? os.homedir();
  const mainRoot = resolveMainRootReadOnly(cwd);
  const projectDbPath = path.join(mainRoot, ".pi", "data", "state.db");

  // Read restricted_folders with read-only monotonic floor projection so GET /api/security
  // matches runtime enforcement without ever opening a writable SQLite handle.
  const settingsLayers = getCachedSettingsLayers(cwd, { verifyFresh: true });
  const flooredRestricted = resolveEffectiveRestrictedFoldersScopesReadOnly(
    cwd,
    Array.isArray(settingsLayers.global.restricted_folders) ? settingsLayers.global.restricted_folders : [],
    Array.isArray(settingsLayers.project.restricted_folders) ? settingsLayers.project.restricted_folders : [],
  );
  const restrictedFolderSet = new Set<string>([...flooredRestricted.global, ...flooredRestricted.project]);
  const { folderApprovals, hostGrants } = countApprovalsReadOnly(cwd, projectDbPath, homeDir);

  const layers = loadToolPermissionLayers(cwd);
  let toolRuleCount = 0;
  for (const layer of layers) {
    for (const val of Object.values(layer.rules)) {
      if (typeof val === "string") {
        toolRuleCount++;
      } else if (val && typeof val === "object") {
        toolRuleCount += Object.keys(val).length;
      }
    }
  }

  const rawAdvisorModel = getSetting(cwd, "advisor_model");
  const advisorModel =
    typeof rawAdvisorModel === "string" && rawAdvisorModel.trim()
      ? (sanitizeSettingValueForModel("advisor_model", rawAdvisorModel.trim()) as string)
      : null;

  const outsideCwdMode = resolveEffectiveOutsideCwdAccess(cwd);
  const outsideAllowlists = loadOutsideCwdAllowlists(cwd);
  const decisionModel = collectDecisionModel(deps, cwd, opts);

  return {
    cwd,
    secret_obfuscation: Boolean(getSetting(cwd, "secret_obfuscation")),
    untrusted_tool_fencing: Boolean(getSetting(cwd, "untrusted_tool_fencing")),
    outside_cwd_access: {
      mode: outsideCwdMode,
      allowlistCount: outsideAllowlists.outsidePaths.length,
      symlinkAllowlistCount: outsideAllowlists.outsideSymlinks.length,
    },
    restricted_folders: {
      count: restrictedFolderSet.size,
      persistentApprovalCount: folderApprovals,
    },
    tool_permissions: {
      ruleCount: toolRuleCount,
      hostGrantCount: hostGrants,
    },
    turn_snapshots: {
      enabled: Boolean(getSetting(cwd, "turn_snapshots")),
      depth: MAX_SNAPSHOT_STACK,
    },
    advisor: {
      enabled: Boolean(getSetting(cwd, "advisor_enabled")),
      model: advisorModel,
      intervalTurns: Number(getSetting(cwd, "advisor_interval_turns")),
      preGate: decisionModel.advisorPreGate,
    },
    decision_model: {
      enabled: decisionModel.enabled,
      configured: decisionModel.configured,
      provider: decisionModel.provider || null,
      modelId: decisionModel.modelId || null,
      timeoutMs: decisionModel.timeoutMs,
      calls: decisionModel.stats.calls,
      flagged: decisionModel.stats.flagged,
      fallbacks: decisionModel.stats.fallbacks,
      avgLatencyMs: decisionModel.stats.avgLatencyMs,
      totalInputTokens: decisionModel.stats.totalInputTokens,
      costUsd: decisionModel.stats.costUsd,
      lastError: decisionModel.stats.lastError,
      advisorPreGate: decisionModel.advisorPreGate,
      agentRouter: decisionModel.agentRouter,
      bashCalls: decisionModel.stats.bashCalls,
      bashBlocks: decisionModel.stats.bashBlocks,
      bashFallbacks: decisionModel.stats.bashFallbacks,
      injectionScans: decisionModel.stats.injectionScans,
      injectionDetections: decisionModel.stats.injectionDetections,
      injectionFallbacks: decisionModel.stats.injectionFallbacks,
    },
  };
}

export function createVersionCollector(deps: PidashApiDeps) {
  let cache: { at: number; ttlMs: number; value: { pi: string | null; mykPiTools: string | null } } | null = null;
  let inFlight: Promise<{ pi: string | null; mykPiTools: string | null }> | null = null;
  const packageRoot = deps.packageRoot ?? defaultPackageRoot();
  const execCmd = deps.execVersionCmd ?? defaultExecVersionCmd;

  return async function collectVersion() {
    const nowFn = deps.now ?? Date.now;
    const now = nowFn();
    const runtimePi = getPiVersion();

    let pi = runtimePi;
    let mykPiTools: string | null = null;

    if (cache && now - cache.at < cache.ttlMs) {
      pi = pi ?? cache.value.pi;
      mykPiTools = cache.value.mykPiTools;
    } else {
      if (!inFlight) {
        const probePi = runtimePi;
        inFlight = Promise.all([
          probePi ? Promise.resolve(probePi) : execCmd("pi", ["--version"], VERSION_CMD_TIMEOUT_MS),
          execCmd("uvx", ["myk-pi-tools@latest", "--version"], UVX_VERSION_CMD_TIMEOUT_MS),
        ])
          .then(([cliPi, cliTools]) => {
            const value = { pi: cliPi, mykPiTools: cliTools };
            const ttlMs = cliTools !== null ? VERSION_CACHE_TTL_MS : VERSION_MISS_CACHE_TTL_MS;
            cache = { at: nowFn(), ttlMs, value };
            return value;
          })
          .finally(() => {
            inFlight = null;
          });
      }
      const resolved = await inFlight;
      pi = runtimePi ?? resolved.pi;
      mykPiTools = resolved.mykPiTools;
    }

    return {
      pi,
      minPiVersion: MIN_PI_VERSION,
      piOrchestratorConfig: readPackageVersion(packageRoot),
      mykPiTools,
      node: process.version,
    };
  };
}

export type UsagePeriod = "all" | "today" | "7d" | "30d";

const VALID_USAGE_PERIODS: ReadonlySet<string> = new Set(["all", "today", "7d", "30d"]);

interface UsageModelAcc {
  provider: string;
  model: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number;
}

export interface UsageModelSummary extends UsageModelAcc {
  cache_hit_pct: number;
  share_pct: number;
}

export interface UsageKindSummary {
  kind: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_pct: number;
  cost_usd: number;
  share_pct: number;
}

interface UsageKindAcc {
  kind: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number;
}

export interface UsageSessionSummary {
  session_key: string;
  session_id: string;
  session_name: string;
  session_cwd: string;
  first_ts: string;
  last_ts: string;
  is_peer: boolean;
  parent_session_id: string;
  machine: string | null;
  remote: boolean;
  turns: number;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  models: UsageModelSummary[];
  kinds: UsageKindSummary[];
}

export interface UsageProjectSummary {
  project_key: string;
  project_name: string;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  turns: number;
  sessions_count: number;
  last_ts: string;
  models: UsageModelSummary[];
  kinds: UsageKindSummary[];
  sessions: UsageSessionSummary[];
}

export interface UsageDateRange {
  from: string | null;
  to: string | null;
}

export interface UsagePayload {
  period: UsagePeriod | "custom";
  date_range: UsageDateRange;
  active_days: string[];
  generated_at: string;
  db_available: boolean;
  db_stats: {
    files_indexed: number;
    files_updated: number;
    sync_ms: number;
  };
  totals: {
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    total_tokens: number;
    cache_hit_pct: number;
    turns: number;
    sessions: number;
    projects: number;
  };
  models: UsageModelSummary[];
  kinds: UsageKindSummary[];
  projects: UsageProjectSummary[];
}

function roundUsageCost(val: number): number {
  return Math.round(val * 1e6) / 1e6;
}

function computeCacheHitPct(inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): number {
  const denom = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (denom <= 0) return 0;
  return Math.round((1000 * cacheReadTokens) / denom) / 10;
}

function computeSharePct(costUsd: number, totalCostUsd: number, tokens: number, totalTokens: number): number {
  if (totalCostUsd > 0) return Math.round((1000 * costUsd) / totalCostUsd) / 10;
  if (totalTokens > 0) return Math.round((1000 * tokens) / totalTokens) / 10;
  return 0;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDayParam(
  raw: string | null | undefined,
  paramName: "from" | "to",
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const cleaned = raw.trim();
  if (!cleaned) return { ok: true, value: null };
  if (!ISO_DAY_RE.test(cleaned)) {
    return { ok: false, error: `Invalid ${paramName} date: ${JSON.stringify(raw)}; expected YYYY-MM-DD` };
  }
  const [yStr, mStr, dStr] = cleaned.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    return {
      ok: false,
      error: `Invalid ${paramName} date: ${JSON.stringify(raw)}; expected a valid calendar date YYYY-MM-DD`,
    };
  }
  return { ok: true, value: cleaned };
}

function resolveUsageCutoffDay(period: UsagePeriod, nowMs: number): string | null {
  if (period === "all") return null;
  const daysBack = period === "today" ? 0 : period === "7d" ? 6 : 29;
  const d = new Date(nowMs);
  const localDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack);
  const y = String(localDay.getFullYear()).padStart(4, "0");
  const m = String(localDay.getMonth() + 1).padStart(2, "0");
  const day = String(localDay.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function resolveUsageDbPath(deps: PidashApiDeps): string {
  if (deps.usageDbPath) return path.resolve(deps.usageDbPath);
  const homeDir = deps.homeDir ?? os.homedir();
  const env = deps.env ?? process.env;
  const rawOverride = (env.PI_STATUSPAGE_USAGE_DB ?? "").trim();
  if (rawOverride) {
    if (rawOverride === "~") return homeDir;
    if (rawOverride.startsWith("~/") || rawOverride.startsWith("~\\")) {
      return path.resolve(path.join(homeDir, rawOverride.slice(2)));
    }
    return path.resolve(rawOverride);
  }
  return path.join(homeDir, ".pi", "statuspage", "usage.db");
}

function addUsageModelAcc(
  map: Map<string, UsageModelAcc>,
  provider: string,
  model: string,
  turns: number,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  reasoningTokens: number,
  totalTokens: number,
  costUsd: number,
): void {
  const key = `${provider}\0${model}`;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, {
      provider,
      model,
      turns,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      reasoning_tokens: reasoningTokens,
      total_tokens: totalTokens,
      cost_usd: costUsd,
    });
  } else {
    existing.turns += turns;
    existing.input_tokens += inputTokens;
    existing.output_tokens += outputTokens;
    existing.cache_read_tokens += cacheReadTokens;
    existing.cache_write_tokens += cacheWriteTokens;
    existing.reasoning_tokens += reasoningTokens;
    existing.total_tokens += totalTokens;
    existing.cost_usd += costUsd;
  }
}

function finalizeUsageModels(
  map: Map<string, UsageModelAcc>,
  totalCostUsd: number,
  totalTokens: number,
): UsageModelSummary[] {
  const rows: UsageModelSummary[] = [];
  for (const acc of map.values()) {
    const costUsd = roundUsageCost(acc.cost_usd);
    rows.push({
      ...acc,
      cost_usd: costUsd,
      cache_hit_pct: computeCacheHitPct(acc.input_tokens, acc.cache_read_tokens, acc.cache_write_tokens),
      share_pct: computeSharePct(costUsd, totalCostUsd, acc.total_tokens, totalTokens),
    });
  }
  rows.sort(
    (a, b) =>
      b.cost_usd - a.cost_usd ||
      b.total_tokens - a.total_tokens ||
      a.provider.localeCompare(b.provider) ||
      a.model.localeCompare(b.model),
  );
  return rows;
}

function addUsageKindAcc(
  map: Map<string, UsageKindAcc>,
  kind: string,
  turns: number,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  reasoningTokens: number,
  totalTokens: number,
  costUsd: number,
): void {
  const existing = map.get(kind);
  if (!existing) {
    map.set(kind, {
      kind,
      turns,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      reasoning_tokens: reasoningTokens,
      total_tokens: totalTokens,
      cost_usd: costUsd,
    });
  } else {
    existing.turns += turns;
    existing.input_tokens += inputTokens;
    existing.output_tokens += outputTokens;
    existing.cache_read_tokens += cacheReadTokens;
    existing.cache_write_tokens += cacheWriteTokens;
    existing.reasoning_tokens += reasoningTokens;
    existing.total_tokens += totalTokens;
    existing.cost_usd += costUsd;
  }
}

function finalizeUsageKinds(
  map: Map<string, UsageKindAcc>,
  totalCostUsd: number,
  totalTokens: number,
): UsageKindSummary[] {
  const rows: UsageKindSummary[] = [];
  for (const acc of map.values()) {
    const costUsd = roundUsageCost(acc.cost_usd);
    rows.push({
      ...acc,
      cost_usd: costUsd,
      cache_hit_pct: computeCacheHitPct(acc.input_tokens, acc.cache_read_tokens, acc.cache_write_tokens),
      share_pct: computeSharePct(costUsd, totalCostUsd, acc.total_tokens, totalTokens),
    });
  }
  rows.sort(
    (a, b) =>
      b.cost_usd - a.cost_usd ||
      b.total_tokens - a.total_tokens ||
      a.kind.localeCompare(b.kind),
  );
  return rows;
}

function sessionKeyForFile(sessionId: string, filePath: string): string {
  return `${sessionId}#${createHash("sha256").update(filePath).digest("hex").slice(0, 8)}`;
}

function queryUsageActiveDays(
  db: DatabaseSync,
  activeDaysProject?: string | null,
  activeDaysSession?: string | null,
): string[] {
  const normProject = (activeDaysProject ?? "").trim();
  const normSession = normProject ? (activeDaysSession ?? "").trim() : "";

  if (!normProject) {
    // Loose index scan over covering idx_usage_buckets_day (O(D * log N), zero table/join I/O).
    const rows = db
      .prepare(
        `
        WITH RECURSIVE active_days_cte(d) AS (
          SELECT MIN(day) FROM usage_buckets WHERE day > ''
          UNION ALL
          SELECT (SELECT MIN(day) FROM usage_buckets WHERE day > active_days_cte.d)
          FROM active_days_cte
          WHERE d IS NOT NULL
        )
        SELECT d FROM active_days_cte WHERE d IS NOT NULL
        `,
      )
      .all() as Array<{ d?: unknown }>;
    return rows.map((r) => String(r.d ?? "")).filter((d) => ISO_DAY_RE.test(d));
  }

  const fileRows = db
    .prepare("SELECT path, session_id FROM indexed_files WHERE project_key = ?")
    .all(normProject) as Array<{ path?: unknown; session_id?: unknown }>;
  const matchingPaths: string[] = [];
  for (const r of fileRows) {
    const fp = String(r.path ?? "");
    const sid = String(r.session_id ?? "");
    if (!fp) continue;
    if (!normSession) {
      matchingPaths.push(fp);
    } else if (normSession.includes("#")) {
      if (sessionKeyForFile(sid, fp) === normSession) matchingPaths.push(fp);
    } else if (sid === normSession) {
      matchingPaths.push(fp);
    }
  }
  if (matchingPaths.length === 0) return [];

  const daySet = new Set<string>();
  const chunkSize = 500;
  for (let start = 0; start < matchingPaths.length; start += chunkSize) {
    const chunk = matchingPaths.slice(start, start + chunkSize);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT DISTINCT day FROM usage_buckets WHERE file_path IN (${placeholders}) AND day > ''`)
      .all(...chunk) as Array<{ day?: unknown }>;
    for (const r of rows) {
      const d = String(r.day ?? "");
      if (ISO_DAY_RE.test(d)) daySet.add(d);
    }
  }
  return Array.from(daySet).sort();
}

/**
 * Strictly read-only query against the Status Page incremental SQLite usage DB
 * (`~/.pi/statuspage/usage.db` or `PI_STATUSPAGE_USAGE_DB`). Never creates files
 * or mutates the DB; returns a graceful empty payload when the DB does not exist.
 */
export function collectUsage(
  deps: PidashApiDeps,
  periodParam: string | null,
  fromParam?: string | null,
  toParam?: string | null,
  scopeOpts?: { activeDaysProject?: string | null; activeDaysSession?: string | null },
): { ok: true; data: UsagePayload } | { ok: false; status: number; error: string } {
  const apiLog = deps.logger ?? log;
  const rawPeriod = (periodParam ?? "all").trim().toLowerCase() || "all";
  if (!VALID_USAGE_PERIODS.has(rawPeriod)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid period: ${JSON.stringify(rawPeriod)}; expected one of all, today, 7d, 30d`,
    };
  }
  const parsedFrom = parseIsoDayParam(fromParam, "from");
  if (!parsedFrom.ok) {
    return { ok: false, status: 400, error: parsedFrom.error };
  }
  const parsedTo = parseIsoDayParam(toParam, "to");
  if (!parsedTo.ok) {
    return { ok: false, status: 400, error: parsedTo.error };
  }
  const normFrom = parsedFrom.value;
  const normTo = parsedTo.value;
  if (normFrom !== null && normTo !== null && normFrom > normTo) {
    return {
      ok: false,
      status: 400,
      error: `Invalid date range: from (${normFrom}) must be <= to (${normTo})`,
    };
  }

  const hasCustomRange = normFrom !== null || normTo !== null;
  const period = rawPeriod as UsagePeriod;
  const effectivePeriod: UsagePeriod | "custom" = hasCustomRange ? "custom" : period;
  const dateRange: UsageDateRange = { from: normFrom, to: normTo };
  const nowMs = (deps.now ?? Date.now)();
  const generatedAt = new Date(nowMs).toISOString();
  const dbPath = resolveUsageDbPath(deps);

  const emptyPayload = (dbAvailable: boolean): UsagePayload => ({
    period: effectivePeriod,
    date_range: dateRange,
    active_days: [],
    generated_at: generatedAt,
    db_available: dbAvailable,
    db_stats: { files_indexed: 0, files_updated: 0, sync_ms: 0 },
    totals: {
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      cache_hit_pct: 0,
      turns: 0,
      sessions: 0,
      projects: 0,
    },
    models: [],
    kinds: [],
    projects: [],
  });

  if (!fs.existsSync(dbPath)) {
    return { ok: true, data: emptyPayload(false) };
  }

  const cutoffDay = hasCustomRange ? null : resolveUsageCutoffDay(period, nowMs);

  try {
    const queryRes = withReadOnlySqlite(dbPath, (db) => {
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM indexed_files").get() as { cnt?: number } | undefined;
      const filesIndexed = Number(countRow?.cnt ?? 0) || 0;

      const bucketCols = new Set(
        (db.prepare("PRAGMA table_info(usage_buckets)").all() as Array<{ name?: unknown }>)
          .map((c) => String(c.name ?? "")),
      );
      const hasKindCol = bucketCols.has("kind");
      const kindSelect = hasKindCol ? "b.kind AS kind" : "'assistant' AS kind";
      const groupBy = hasKindCol ? "f.path, b.provider, b.model, b.kind" : "f.path, b.provider, b.model";

      const fileCols = new Set(
        (db.prepare("PRAGMA table_info(indexed_files)").all() as Array<{ name?: unknown }>)
          .map((c) => String(c.name ?? "")),
      );
      const isPeerSelect = fileCols.has("is_peer") ? "f.is_peer AS is_peer" : "0 AS is_peer";
      const parentSessionSelect = fileCols.has("parent_session_id")
        ? "f.parent_session_id AS parent_session_id"
        : "'' AS parent_session_id";
      const machineSelect = fileCols.has("machine") ? "f.machine AS machine" : "'' AS machine";
      const remoteSelect = fileCols.has("remote") ? "f.remote AS remote" : "0 AS remote";

      const activeDays = queryUsageActiveDays(db, scopeOpts?.activeDaysProject, scopeOpts?.activeDaysSession);

      const whereClauses: string[] = [];
      const sqlParams: string[] = [];
      if (hasCustomRange) {
        if (normFrom !== null) {
          whereClauses.push("b.day >= ?");
          sqlParams.push(normFrom);
        }
        if (normTo !== null) {
          whereClauses.push("b.day <= ?");
          sqlParams.push(normTo);
        }
      } else if (cutoffDay) {
        whereClauses.push("b.day >= ?");
        sqlParams.push(cutoffDay);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
      const sql = `
        SELECT
          f.path AS file_path,
          f.project_key AS project_key,
          f.project_name AS project_name,
          f.session_id AS session_id,
          f.session_cwd AS session_cwd,
          f.session_name AS session_name,
          f.first_ts AS first_ts,
          f.last_ts AS last_ts,
          ${isPeerSelect},
          ${parentSessionSelect},
          ${machineSelect},
          ${remoteSelect},
          b.provider AS provider,
          b.model AS model,
          ${kindSelect},
          TOTAL(b.turns) AS turns,
          TOTAL(b.input_tokens) AS input_tokens,
          TOTAL(b.output_tokens) AS output_tokens,
          TOTAL(b.cache_read_tokens) AS cache_read_tokens,
          TOTAL(b.cache_write_tokens) AS cache_write_tokens,
          TOTAL(b.reasoning_tokens) AS reasoning_tokens,
          TOTAL(b.total_tokens) AS total_tokens,
          TOTAL(b.cost_usd) AS cost_usd
        FROM usage_buckets b
        JOIN indexed_files f ON f.path = b.file_path
        ${whereSql}
        GROUP BY ${groupBy}
      `;

      const stmt = db.prepare(sql);
      const rows = (sqlParams.length > 0 ? stmt.all(...sqlParams) : stmt.all()) as Array<Record<string, unknown>>;
      return { filesIndexed, activeDays, rows };
    });

    if (!queryRes) {
      return { ok: true, data: emptyPayload(false) };
    }
    apiLog.debug("usage_query_complete", {
      period: effectivePeriod,
      from: normFrom,
      to: normTo,
      rows: queryRes.rows.length,
      activeDays: queryRes.activeDays.length,
    });

    let totalTurns = 0;
    let totalInp = 0;
    let totalOut = 0;
    let totalCr = 0;
    let totalCw = 0;
    let totalReas = 0;
    let totalTok = 0;
    let totalCost = 0;
    const globalModels = new Map<string, UsageModelAcc>();
    const globalKinds = new Map<string, UsageKindAcc>();
    const projectsAcc = new Map<
      string,
      {
        project_key: string;
        project_name: string;
        turns: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        reasoning_tokens: number;
        total_tokens: number;
        cost_usd: number;
        last_ts: string;
        models: Map<string, UsageModelAcc>;
        kinds: Map<string, UsageKindAcc>;
        sessions: Map<
          string,
          {
            session_id: string;
            session_name: string;
            session_cwd: string;
            first_ts: string;
            last_ts: string;
            is_peer: boolean;
            parent_session_id: string;
            machine: string;
            remote: boolean;
            turns: number;
            input_tokens: number;
            output_tokens: number;
            cache_read_tokens: number;
            cache_write_tokens: number;
            reasoning_tokens: number;
            total_tokens: number;
            cost_usd: number;
            models: Map<string, UsageModelAcc>;
            kinds: Map<string, UsageKindAcc>;
          }
        >;
      }
    >();

    for (const row of queryRes.rows) {
      const filePath = String(row.file_path ?? "");
      const projectKey = String(row.project_key ?? "unknown");
      const projectName = String(row.project_name ?? projectKey);
      const sessionId = String(row.session_id ?? "");
      const sessionCwd = String(row.session_cwd ?? "");
      const sessionName = String(row.session_name ?? "");
      const firstTs = String(row.first_ts ?? "");
      const lastTs = String(row.last_ts ?? "");
      const isPeer = Boolean(Number(row.is_peer ?? 0));
      const parentSessionId = String(row.parent_session_id ?? "");
      const machine = String(row.machine ?? "");
      const remote = Boolean(Number(row.remote ?? 0));
      const provider = String(row.provider ?? "unknown");
      const model = String(row.model ?? "unknown");
      const kind = String(row.kind ?? "assistant").trim() || "assistant";
      const turns = Number(row.turns ?? 0) || 0;
      const inp = Number(row.input_tokens ?? 0) || 0;
      const out = Number(row.output_tokens ?? 0) || 0;
      const cr = Number(row.cache_read_tokens ?? 0) || 0;
      const cw = Number(row.cache_write_tokens ?? 0) || 0;
      const reas = Number(row.reasoning_tokens ?? 0) || 0;
      const tot = Number(row.total_tokens ?? 0) || 0;
      const cost = Number(row.cost_usd ?? 0) || 0;

      totalTurns += turns;
      totalInp += inp;
      totalOut += out;
      totalCr += cr;
      totalCw += cw;
      totalReas += reas;
      totalTok += tot;
      totalCost += cost;

      addUsageModelAcc(globalModels, provider, model, turns, inp, out, cr, cw, reas, tot, cost);
      addUsageKindAcc(globalKinds, kind, turns, inp, out, cr, cw, reas, tot, cost);

      let proj = projectsAcc.get(projectKey);
      if (!proj) {
        proj = {
          project_key: projectKey,
          project_name: projectName,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
          last_ts: "",
          models: new Map(),
          kinds: new Map(),
          sessions: new Map(),
        };
        projectsAcc.set(projectKey, proj);
      }

      proj.turns += turns;
      proj.input_tokens += inp;
      proj.output_tokens += out;
      proj.cache_read_tokens += cr;
      proj.cache_write_tokens += cw;
      proj.reasoning_tokens += reas;
      proj.total_tokens += tot;
      proj.cost_usd += cost;
      if (lastTs && (!proj.last_ts || lastTs > proj.last_ts)) proj.last_ts = lastTs;
      addUsageModelAcc(proj.models, provider, model, turns, inp, out, cr, cw, reas, tot, cost);
      addUsageKindAcc(proj.kinds, kind, turns, inp, out, cr, cw, reas, tot, cost);

      let sess = proj.sessions.get(filePath);
      if (!sess) {
        sess = {
          session_id: sessionId,
          session_name: sessionName,
          session_cwd: sessionCwd,
          first_ts: firstTs,
          last_ts: lastTs,
          is_peer: isPeer,
          parent_session_id: parentSessionId,
          machine,
          remote,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
          models: new Map(),
          kinds: new Map(),
        };
        proj.sessions.set(filePath, sess);
      }

      sess.turns += turns;
      sess.input_tokens += inp;
      sess.output_tokens += out;
      sess.cache_read_tokens += cr;
      sess.cache_write_tokens += cw;
      sess.reasoning_tokens += reas;
      sess.total_tokens += tot;
      sess.cost_usd += cost;
      addUsageModelAcc(sess.models, provider, model, turns, inp, out, cr, cw, reas, tot, cost);
      addUsageKindAcc(sess.kinds, kind, turns, inp, out, cr, cw, reas, tot, cost);
    }

    const totalCostRounded = roundUsageCost(totalCost);
    const projectsOut: UsageProjectSummary[] = [];
    let totalSessions = 0;

    for (const proj of projectsAcc.values()) {
      const sessionsOut: UsageSessionSummary[] = [];
      for (const [fPath, sess] of proj.sessions.entries()) {
        // Period-invariant per-file key so switching periods never maps one copy to another.
        const sKey = sessionKeyForFile(sess.session_id, fPath);
        const sCost = roundUsageCost(sess.cost_usd);
        sessionsOut.push({
          session_key: sKey,
          session_id: sess.session_id,
          session_name: sess.session_name,
          session_cwd: sess.session_cwd,
          first_ts: sess.first_ts,
          last_ts: sess.last_ts,
          is_peer: sess.is_peer,
          parent_session_id: sess.parent_session_id,
          machine: sess.machine || null,
          remote: sess.remote,
          turns: sess.turns,
          cost_usd: sCost,
          total_tokens: sess.total_tokens,
          input_tokens: sess.input_tokens,
          output_tokens: sess.output_tokens,
          cache_read_tokens: sess.cache_read_tokens,
          cache_write_tokens: sess.cache_write_tokens,
          reasoning_tokens: sess.reasoning_tokens,
          cache_hit_pct: computeCacheHitPct(sess.input_tokens, sess.cache_read_tokens, sess.cache_write_tokens),
          models: finalizeUsageModels(sess.models, sCost, sess.total_tokens),
          kinds: finalizeUsageKinds(sess.kinds, sCost, sess.total_tokens),
        });
      }
      sessionsOut.sort(
        (a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens || b.last_ts.localeCompare(a.last_ts),
      );
      totalSessions += sessionsOut.length;

      const pCost = roundUsageCost(proj.cost_usd);
      projectsOut.push({
        project_key: proj.project_key,
        project_name: proj.project_name,
        cost_usd: pCost,
        total_tokens: proj.total_tokens,
        input_tokens: proj.input_tokens,
        output_tokens: proj.output_tokens,
        cache_read_tokens: proj.cache_read_tokens,
        cache_write_tokens: proj.cache_write_tokens,
        reasoning_tokens: proj.reasoning_tokens,
        cache_hit_pct: computeCacheHitPct(proj.input_tokens, proj.cache_read_tokens, proj.cache_write_tokens),
        turns: proj.turns,
        sessions_count: sessionsOut.length,
        last_ts: proj.last_ts,
        models: finalizeUsageModels(proj.models, pCost, proj.total_tokens),
        kinds: finalizeUsageKinds(proj.kinds, pCost, proj.total_tokens),
        sessions: sessionsOut,
      });
    }

    projectsOut.sort(
      (a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens || a.project_name.localeCompare(b.project_name),
    );

    return {
      ok: true,
      data: {
        period: effectivePeriod,
        date_range: dateRange,
        active_days: queryRes.activeDays,
        generated_at: generatedAt,
        db_available: true,
        db_stats: { files_indexed: queryRes.filesIndexed, files_updated: 0, sync_ms: 0 },
        totals: {
          cost_usd: totalCostRounded,
          input_tokens: totalInp,
          output_tokens: totalOut,
          cache_read_tokens: totalCr,
          cache_write_tokens: totalCw,
          reasoning_tokens: totalReas,
          total_tokens: totalTok,
          cache_hit_pct: computeCacheHitPct(totalInp, totalCr, totalCw),
          turns: totalTurns,
          sessions: totalSessions,
          projects: projectsOut.length,
        },
        models: finalizeUsageModels(globalModels, totalCostRounded, totalTok),
        kinds: finalizeUsageKinds(globalKinds, totalCostRounded, totalTok),
        projects: projectsOut,
      },
    };
  } catch (err: any) {
    if (isMissingSqliteTableError(err)) {
      log.debug("usage_db_missing_tables", { dbPath });
      return { ok: true, data: emptyPayload(false) };
    }
    const errMsg = String(err?.message ?? err);
    log.warn("usage_db_read_failed", { dbPath, error: errMsg });
    return { ok: false, status: 500, error: `Failed to read usage database: ${errMsg}` };
  }
}

/** Redact host-absolute usage paths for non-loopback PiDash callers. */
export function redactUsagePayloadForRemote<T>(payload: T): T {
  if (!payload || typeof payload !== "object") return payload;
  const root = payload as any;
  if (!Array.isArray(root.projects)) return payload;
  return {
    ...root,
    projects: root.projects.map((project: any) => ({
      ...project,
      project_key:
        typeof project?.project_key === "string"
          ? redactUsageProjectKeyForRemote(project.project_key)
          : project?.project_key,
      sessions: Array.isArray(project?.sessions)
        ? project.sessions.map((session: any) => ({
            ...session,
            session_cwd:
              typeof session?.session_cwd === "string"
                ? redactUsagePathForRemote(session.session_cwd)
                : session?.session_cwd,
          }))
        : project?.sessions,
    })),
  } as T;
}

// ── Router factory ──────────────────────────────────────────────────

export function createPidashApiRouter(deps: PidashApiDeps) {
  const collectVersion = createVersionCollector(deps);

  return function handlePidashApiRoute(url: URL, req: IncomingMessage, res: ServerResponse): boolean {
    if (!PIDASH_API_ROUTES.has(url.pathname)) return false;

    const listenAddress = parseBindAddress(deps.getBind?.()) ?? DEFAULT_BIND_ADDRESS;
    const loopbackOnly = isLoopbackBindAddress(listenAddress);

    const remoteAddress = req.socket?.remoteAddress;
    if (loopbackOnly && !isLoopbackAddress(remoteAddress)) {
      log.warn("rejected non-loopback /api request", {
        path: url.pathname,
        method: req.method,
        remoteAddress: remoteAddress ?? "unknown",
      });
      sendJson(res, 403, { error: "Forbidden: endpoint is restricted to loopback clients" });
      return true;
    }

    // DNS-rebinding defense: loopback Host when bound loopback; IP/localhost literal when bound non-loopback
    const hostHeader = req.headers.host;
    if (hostHeader !== undefined && !isValidDaemonHostHeader(hostHeader, listenAddress)) {
      log.warn("rejected invalid Host header on /api request", {
        path: url.pathname,
        host: hostHeader,
        listenAddress,
      });
      sendJson(res, 403, {
        error: loopbackOnly
          ? "Forbidden: non-loopback Host header rejected"
          : "Forbidden: invalid Host header rejected",
      });
      return true;
    }

    // Cross-origin defense: loopback Origin when bound loopback; same-origin IP/localhost when bound non-loopback
    const originHeader = req.headers.origin;
    const isRemoteLoopbackOrigin =
      typeof originHeader === "string" &&
      originHeader.length > 0 &&
      !isLoopbackAddress(remoteAddress) &&
      isLoopbackOrigin(originHeader);
    if (
      typeof originHeader === "string" &&
      originHeader.length > 0 &&
      (isRemoteLoopbackOrigin || !isAllowedDaemonOrigin(originHeader, hostHeader, listenAddress))
    ) {
      log.warn("rejected invalid Origin header on /api request", {
        path: url.pathname,
        origin: originHeader,
        host: hostHeader ?? "missing",
        listenAddress,
      });
      sendJson(res, 403, {
        error: loopbackOnly
          ? "Forbidden: non-loopback Origin header rejected"
          : "Forbidden: cross-origin Origin header rejected",
      });
      return true;
    }

    applyApiCorsHeaders(req, res, deps.getPort(), listenAddress);

    if (req.method !== "GET") {
      log.debug("rejected non-GET /api request", { path: url.pathname, method: req.method });
      sendJson(res, 405, { error: "Method Not Allowed: only GET is supported" }, { Allow: "GET" });
      return true;
    }

    const handleAsync = async () => {
      const pathname = url.pathname;
      const now = (deps.now ?? Date.now)();
      const env = deps.env ?? process.env;

      if (pathname === "/api/version") {
        sendJson(res, 200, await collectVersion());
        return;
      }

      // Honor configured pi_ws_bind: when explicitly bound non-loopback, LAN callers
      // reaching that bind receive full peer/session/cost/telemetry data (secrets/tokens/
      // auth.json/HMAC keys are always excluded regardless of caller).
      const nonLoopbackCaller = !isLoopbackAddress(remoteAddress);
      const remoteCaller = loopbackOnly && nonLoopbackCaller;

      if (pathname === "/api/usage") {
        const query = {
          period: url.searchParams.get("period") ?? url.searchParams.get("range"),
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
          days: url.searchParams.get("days"),
          project: url.searchParams.get("project"),
          model: url.searchParams.get("model"),
          sessionId: url.searchParams.get("session_id") ?? url.searchParams.get("session"),
          activeDaysProject: url.searchParams.get("active_days_project"),
          activeDaysSession: url.searchParams.get("active_days_session"),
        };
        if (!deps.fetchUsage) {
          sendJson(res, 503, { error: "usage unavailable: pi-ws-server is not configured" });
          return;
        }
        const result = await deps.fetchUsage(query);
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, nonLoopbackCaller ? redactUsagePayloadForRemote(result.data) : result.data);
        return;
      }

      if (pathname === "/api/podman-build-status") {
        const readStatus = deps.readPodmanBuildStatus ?? readBuildStatus;
        sendJson(res, 200, readStatus());
        return;
      }

      if (pathname === "/api/discord") {
        let discordCwd: string | null = null;
        if (url.searchParams.has("cwd")) {
          const cwdCheck = resolveRequestedCwd(url, deps);
          if (!cwdCheck.ok) {
            sendJson(res, 400, { error: cwdCheck.error });
            return;
          }
          discordCwd = cwdCheck.cwd;
        }
        sendJson(res, 200, collectDiscord(deps, { remoteCaller, cwd: discordCwd }));
        return;
      }

      if (pathname === "/api/agents") {
        const cwdCheck = resolveRequestedCwd(url, deps);
        if (!cwdCheck.ok) {
          sendJson(res, 400, { error: cwdCheck.error });
          return;
        }
        sendJson(res, 200, collectAgents(deps, url.searchParams.get("session"), cwdCheck.cwd, { remoteCaller }));
        return;
      }

      if (pathname === "/api/machines") {
        const cwdCheck = url.searchParams.has("cwd") ? resolveRequestedCwd(url, deps) : { ok: true as const, cwd: deps.defaultCwd ?? process.cwd() };
        if (!cwdCheck.ok) {
          sendJson(res, 400, { error: cwdCheck.error });
          return;
        }
        const [hubPoolCapacity, rexDiscovery] = await Promise.all([
          deps.fetchPoolCapacity ? deps.fetchPoolCapacity().catch(() => null) : Promise.resolve(null),
          deps.fetchRexDiscovery ? deps.fetchRexDiscovery().catch(() => null) : Promise.resolve(undefined),
        ]);
        sendJson(
          res,
          200,
          collectMachines(deps, cwdCheck.cwd, {
            remoteCaller: nonLoopbackCaller,
            poolCapacity: hubPoolCapacity,
            ...(rexDiscovery !== undefined ? { rexDiscovery } : {}),
          }),
        );
        return;
      }

      if (pathname === "/api/peers") {
        const cwdCheck = url.searchParams.has("cwd") ? resolveRequestedCwd(url, deps) : { ok: true as const, cwd: deps.defaultCwd ?? process.cwd() };
        if (!cwdCheck.ok) {
          sendJson(res, 400, { error: cwdCheck.error });
          return;
        }
        const summary = collectPeers(deps, url.searchParams.get("project"), cwdCheck.cwd, { remoteCaller: nonLoopbackCaller });
        const format = url.searchParams.get("format");
        sendJson(res, 200, format === "array" ? summary.peers : summary);
        return;
      }

      if (pathname === "/api/tasks") {
        const hasExplicitCwd = url.searchParams.has("cwd");
        const cwdCheck = hasExplicitCwd ? resolveRequestedCwd(url, deps) : { ok: true as const, cwd: deps.defaultCwd ?? process.cwd() };
        if (!cwdCheck.ok) {
          sendJson(res, 400, { error: cwdCheck.error });
          return;
        }
        const refreshParam = url.searchParams.get("refresh");
        const result = await collectTasks(
          deps,
          cwdCheck.cwd,
          url.searchParams.get("session"),
          url.searchParams.get("assignee"),
          {
            project: url.searchParams.get("project"),
            remoteCaller: nonLoopbackCaller,
            scopeToCwd: hasExplicitCwd,
            liveRefresh: refreshParam === "1" || refreshParam === "true",
          },
        );
        if (!result.ok) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 200, result.data);
        return;
      }

      const cwdResult = resolveRequestedCwd(url, deps);
      if (!cwdResult.ok) {
        sendJson(res, 400, { error: cwdResult.error });
        return;
      }
      const cwd = cwdResult.cwd;

      switch (pathname) {
        case "/api/worktrees": {
          sendJson(res, 200, await collectWorktrees(deps, cwd));
          return;
        }
        case "/api/crons": {
          sendJson(res, 200, collectCrons(cwd, deps.getLiveCrons?.()));
          return;
        }
        case "/api/settings": {
          sendJson(
            res,
            200,
            collectSettings(cwd, url.searchParams.get("category"), url.searchParams.get("only_overrides"), {
              remoteCaller: nonLoopbackCaller,
            }),
          );
          return;
        }
        case "/api/memory": {
          sendJson(res, 200, collectMemory(cwd, deps, { remoteCaller, nonLoopbackCaller }));
          return;
        }
        case "/api/review": {
          sendJson(res, 200, collectReview(cwd));
          return;
        }
        case "/api/trail": {
          sendJson(res, 200, collectTrail(cwd, url.searchParams.get("session")));
          return;
        }
        case "/api/skills": {
          sendJson(res, 200, collectSkills(deps, cwd));
          return;
        }
        case "/api/daemons": {
          sendJson(res, 200, await collectDaemons(deps, cwd, { remoteCaller }));
          return;
        }
        case "/api/security": {
          sendJson(res, 200, collectSecurity(deps, cwd, { remoteCaller }));
          return;
        }
        case "/api/decision-model": {
          sendJson(res, 200, collectDecisionModel(deps, cwd, { remoteCaller }));
          return;
        }
        case "/api/status": {
          const projectParam = url.searchParams.get("project");
          const sessionParam = url.searchParams.get("session");
          const rawSessions = Array.from(deps.getPiClients().values()).map((c) => c.session);
          const allSessions = remoteCaller
            ? rawSessions.map((s) => sanitizeSessionForRemoteViewer(s, remoteAddress, listenAddress))
            : rawSessions;
          const activeSessions = allSessions.filter((s) => s.active);

          const [worktrees, daemons, version, tasksRes] = await Promise.all([
            collectWorktrees(deps, cwd),
            collectDaemons(deps, cwd, { remoteCaller }),
            collectVersion(),
            collectTasks(deps, cwd, sessionParam, "all", {
              project: projectParam,
              remoteCaller: nonLoopbackCaller,
              scopeToCwd: true,
            }),
          ]);

          const peers = collectPeers(deps, projectParam, cwd, { remoteCaller: nonLoopbackCaller });
          const machines = collectMachines(deps, cwd, { remoteCaller: nonLoopbackCaller });
          const agents = collectAgents(deps, sessionParam, cwd, { remoteCaller });
          const crons = collectCrons(cwd, deps.getLiveCrons?.());
          const settingsAll = collectSettings(cwd, null, null, { remoteCaller: nonLoopbackCaller });
          const settingsOverrides = settingsAll.settings.filter((s) => s.source !== "D");
          const memory = collectMemory(cwd, deps, { remoteCaller, nonLoopbackCaller });
          const review = collectReview(cwd);
          const trail = collectTrail(cwd, sessionParam);
          const skills = collectSkills(deps, cwd);
          const decisionModel = collectDecisionModel(deps, cwd, { remoteCaller });
          const security = collectSecurity(deps, cwd, { remoteCaller });
          const rawGlobalAfk = readGlobalAfkPresence(resolveGlobalAfkFilePath(env));
          const globalAfk = {
            away: rawGlobalAfk?.away === true,
            reason: rawGlobalAfk?.away === true ? (rawGlobalAfk.reason ?? "manual") : null,
            activatedAt: rawGlobalAfk?.away === true ? (rawGlobalAfk.activatedAt ?? null) : null,
            // Redact backing session identity and PID for non-loopback LAN viewers (#1784).
            ...(!remoteCaller
              ? {
                  sourceSessionKey: rawGlobalAfk?.away === true ? (rawGlobalAfk.sourceSessionKey ?? null) : null,
                  sourcePid: rawGlobalAfk?.away === true ? (rawGlobalAfk.sourcePid ?? null) : null,
                }
              : {}),
            timeoutMinutes:
              rawGlobalAfk?.away === true && rawGlobalAfk.reason === "auto"
                ? (rawGlobalAfk.timeoutMinutes ?? null)
                : null,
          };

          sendJson(res, 200, {
            timestamp: new Date(now).toISOString(),
            cwd,
            project: peers.project,
            globalAfk,
            sessions: {
              total: allSessions.length,
              active: activeSessions.length,
              afk: activeSessions.filter((s) => s.afkActive === true).length,
              afkGlobal: activeSessions.filter((s) => s.afkActive === true && s.afkScope !== "local").length,
              afkLocal: activeSessions.filter((s) => s.afkActive === true && s.afkScope === "local").length,
              subagents: activeSessions.filter((s) => s.subagentChild === true).length,
              remoteMain: activeSessions.filter((s) => s.remote === true && s.supervisedPeer !== true && s.subagentChild !== true).length,
              // Exclude only ephemeral (`--no-session`, empty `sessionFile`) subagent children whose
              // spend is rolled up into the parent via `appendSessionUsage`. Persisted subagent
              // children (`persistSession: true`, non-empty `sessionFile`) keep their own transcript
              // and are skipped by parent usage recording, so they remain included here.
              activeCostUsd: activeSessions.reduce(
                (sum, s) => {
                  const isEphemeralSubagent =
                    s.subagentChild === true && !(typeof s.sessionFile === "string" && s.sessionFile.trim().length > 0);
                  if (isEphemeralSubagent) return sum;
                  return (
                    sum +
                    (typeof s.sessionCostUsd === "number" && Number.isFinite(s.sessionCostUsd) && s.sessionCostUsd > 0
                      ? s.sessionCostUsd
                      : 0)
                  );
                },
                0,
              ),
              sessions: allSessions,
            },
            peers,
            machines,
            worktrees,
            tasks: tasksRes.ok ? tasksRes.data : null,
            agents,
            crons,
            settings: {
              total: settingsAll.count,
              overridesCount: settingsOverrides.length,
              overrides: settingsOverrides,
            },
            memory,
            review,
            trail,
            skills,
            daemons,
            discord: collectDiscord(deps, { remoteCaller }),
            decisionModel,
            security,
            version,
          });
          return;
        }
      }
    };

    void handleAsync().catch((err: any) => {
      log.error("pidash_api_handler_error", {
        path: url.pathname,
        error: String(err?.message ?? err),
      });
      sendJson(res, 500, { error: "Internal Server Error" });
    });

    return true;
  };
}
