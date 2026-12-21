/**
 * Shared global & session-local AFK mode state + Auto-AFK prompt inactivity timer (#1540, #1784).
 *
 * Semantics:
 * - Bare `/afk` and Auto-AFK (`auto_afk_minutes`, `global_only: true`) write presence-only
 *   metadata to `~/.pi/afk.json` (`PI_AFK_FILE` override for tests). Other sessions sync
 *   immediately via `~/.pi/` directory watch + `statSync` freshness checks.
 * - `/afk <extra msg>` sets global presence AND keeps `<extra msg>` strictly scoped to the
 *   originating session (never persisted to `~/.pi/afk.json` or broadcast to other sessions),
 *   recording a durable `afk-scoped-episode` marker in the session branch so reopened chats
 *   still revoke ended AFK instructions.
 * - `/afk --local [msg]` sets session-local AFK (`afkScope: "local"`) without touching
 *   `~/.pi/afk.json`, stripping `--local` via input transform before `prompts/afk.md` expansion.
 * - Any real human input (never synthetic extension/COMS/cron/async/reload, never `/afk ...`,
 *   never RPC or supervised headless peer input) in any interactive TUI or human-relayed browser
 *   prompt immediately clears global presence (`away: false`), revoking global AFK & any
 *   AFK-conditioned permissions across all sessions (steering active turns, blocking stale
 *   in-flight tool calls until the next turn sees the revocation, and delivering a revocation
 *   notice on next `before_agent_start`) while leaving `--local` sessions untouched until
 *   messaged directly.
 * - TUI dialog keypresses (`autoAfkTimer.reset()`) and verified browser/TUI dialog answers
 *   (`autoAfkTimer.cancel()`) also update `lastHumanActivityAt` so older prompts in other tabs
 *   defer rather than putting an active user away.
 * - Lifecycle events (`session_shutdown`, `session_start` new/resume/fork) clear only
 *   session-local AFK and never clear shared global presence for sibling unattended tabs.
 *
 * Safety invariant: Auto-AFK ALWAYS discards/denies timed-out prompts and fails closed on
 * subsequent approval prompts while AFK — never auto-approving gated or destructive actions.
 * Global away presence NEVER authorizes merges, releases, or other elevated actions.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  AFK_LOCAL_ACTIVATED_AT_ENV,
  AFK_LOCAL_ACTIVE_ENV,
  AFK_LOCAL_FILE_ENV,
  AFK_LOCAL_REASON_ENV,
  AFK_READONLY_PRESENCE_ENV,
  GLOBAL_AFK_SCHEMA_VERSION,
  parseManualAfkCommand,
  readGlobalAfkPresence,
  resolveGlobalAfkFilePath,
  statGlobalAfkFingerprint,
  updateGlobalAfkPresenceLocked,
  writeGlobalAfkPresence,
  type AfkReason,
  type AfkScope,
  type GlobalAfkPresence,
  type ParsedManualAfkCommand,
} from "../shared/afk-presence.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  consumeHumanRelayedImagePrompt,
  hasHumanRelayedPrompt,
  normalizeBridgeSessionKey,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { getSetting } from "./project-settings.js";
import { clearSlot, setSlot } from "./status-bar.js";

export {
  AFK_LOCAL_ACTIVATED_AT_ENV,
  AFK_LOCAL_ACTIVE_ENV,
  AFK_LOCAL_FILE_ENV,
  AFK_LOCAL_REASON_ENV,
  AFK_READONLY_PRESENCE_ENV,
  GLOBAL_AFK_SCHEMA_VERSION,
  parseManualAfkCommand,
  readGlobalAfkPresence,
  resolveGlobalAfkFilePath,
  writeGlobalAfkPresence,
  type AfkReason,
  type AfkScope,
  type GlobalAfkPresence,
  type ParsedManualAfkCommand,
};

const log = createLogger("afk");

/**
 * True when this process must treat global `~/.pi/afk.json` as read-only:
 * - subagent child / supervised COMS peer (`isHeadlessChildSession(env)`), or
 * - any nested child / PTY `pi` session that inherited `PI_AFK_READONLY_PRESENCE=1` (#1949).
 */
export function isAfkPresenceReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AFK_READONLY_PRESENCE_ENV] === "1" || isHeadlessChildSession(env);
}

interface InheritedLocalAfkConfig {
  filePath?: string;
  active: boolean;
  reason: AfkReason;
  activatedAt?: number;
}

let capturedInheritedLocalAfk: InheritedLocalAfkConfig | null = null;

function parseInheritedLocalAfkEnv(env: NodeJS.ProcessEnv = process.env): InheritedLocalAfkConfig | null {
  const active = env[AFK_LOCAL_ACTIVE_ENV] === "1";
  const filePath = env[AFK_LOCAL_FILE_ENV]?.trim() || undefined;
  if (!active && !filePath) return null;
  const rawReason = env[AFK_LOCAL_REASON_ENV]?.trim();
  const reason: AfkReason = rawReason === "auto" ? "auto" : "manual";
  const rawActivatedAt = env[AFK_LOCAL_ACTIVATED_AT_ENV]?.trim();
  const parsedAt = rawActivatedAt ? Number(rawActivatedAt) : Number.NaN;
  const activatedAt = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : undefined;
  return {
    ...(filePath ? { filePath } : {}),
    active,
    reason,
    ...(activatedAt !== undefined ? { activatedAt } : {}),
  };
}

function captureAndScrubInheritedLocalAfkEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!isHeadlessChildSession(env)) return;
  const parsed = parseInheritedLocalAfkEnv(env);
  if (!parsed) return;
  capturedInheritedLocalAfk = parsed;
  delete env[AFK_LOCAL_FILE_ENV];
  delete env[AFK_LOCAL_ACTIVE_ENV];
  delete env[AFK_LOCAL_REASON_ENV];
  delete env[AFK_LOCAL_ACTIVATED_AT_ENV];
  log.debug("afk_inherited_local_env_scrubbed", { hasFile: Boolean(parsed.filePath) });
}

function readInheritedLocalAfk(
  env: NodeJS.ProcessEnv = process.env,
): { reason: AfkReason; activatedAt?: number; stateFilePath?: string } | null {
  if (!isHeadlessChildSession(env)) return null;
  const cfg = parseInheritedLocalAfkEnv(env) ?? (env === process.env ? capturedInheritedLocalAfk : null);
  if (!cfg) return null;
  if (cfg.filePath) {
    const presence = readFreshLocalPresence(cfg.filePath);
    if (presence?.away !== true) return null;
    const activatedAt = presence.activatedAt ?? cfg.activatedAt;
    return {
      reason: presence.reason ?? cfg.reason,
      ...(activatedAt !== undefined ? { activatedAt } : {}),
      stateFilePath: cfg.filePath,
    };
  }
  if (cfg.active) {
    return {
      reason: cfg.reason,
      ...(cfg.activatedAt !== undefined ? { activatedAt: cfg.activatedAt } : {}),
    };
  }
  return null;
}

const AFK_STATE_SYMBOL = Symbol.for("pi-config.afkState");
export const AFK_SCOPED_EPISODE_ENTRY_TYPE = "afk-scoped-episode";
export const AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE = "afk-scoped-episode-revoked";

export interface SessionAfkState {
  afkActive: boolean;
  afkReason?: AfkReason;
  afkScope?: AfkScope;
  afkActivatedAt?: number;
  /** Auto-AFK timeout minutes that triggered this AFK session, when `afkReason === "auto"`. */
  timeoutMinutes?: number;
  /** True once the hidden AFK policy reminder has been injected for the current AFK period. */
  reminderInjected?: boolean;
  /** Live per-parent session-local AFK state file path propagated to subagent children. */
  localStateFile?: string;
}

export interface ActivateAfkOptions {
  scope?: AfkScope;
  /** True when `/afk <extra msg>` included session-scoped extra instructions. */
  hasExtraInstructions?: boolean;
}

export interface DeactivateAfkOptions {
  /** Override whether global `~/.pi/afk.json` presence should also be cleared. */
  clearGlobal?: boolean;
  /** True when triggered by a verified human-relayed browser/Discord/PiDiff prompt. */
  fromHumanRelayed?: boolean;
}

export interface AutoAfkTimerHandle {
  readonly active: boolean;
  readonly minutes: number;
  /** Footer hint suffix (`" · auto-AFK in Xm"`) while running, or `""` when disabled/cancelled. */
  readonly suffix: string;
  /** Reset (re-arm) the countdown on user keypress so an active user is never timed out while still catching a later walk-away. */
  reset(): boolean;
  /** Cancel the timer permanently on verified prompt resolution/dismissal; returns `true` if a running timer was cancelled. */
  cancel(): boolean;
  /** Idempotent cleanup on dialog close/abort/shutdown. */
  dispose(): void;
}

export interface StartAutoAfkTimerOptions {
  signal?: AbortSignal;
  sessionKey?: string;
}

interface SessionInternalAfkState {
  local?: {
    reason: AfkReason;
    activatedAt: number;
    reminderInjected: boolean;
    stateFilePath?: string;
  };
  global?: {
    activatedAt: number;
    reminderInjected: boolean;
    hadActiveGlobalAfk: boolean;
    hasScopedExtraInstructions?: boolean;
  };
  /** Undelivered return-revocation notice; cleared only once actually delivered into model context. */
  pendingGlobalReturnNotice?: boolean;
  /** True once a steering revocation message has been enqueued for the current active run. */
  revocationSteerQueued?: boolean;
  /** Unique cross-process UUID matching the currently queued steering revocation message. */
  pendingSteerRevocationId?: string;
  /** Episode timestamp awaiting durable revocation marker in the session branch. */
  revokingEpisodeAt?: number;
  /** True once the hidden reminder for env-inherited parent `--local` AFK has been injected. */
  inheritedLocalReminderInjected?: boolean;
  /** Blocks in-flight tool calls proposed by a stale AFK-era response until revocation reaches model context. */
  blockToolsUntilNextTurn?: boolean;
}

interface RegisteredAfkSession {
  pi: ExtensionAPI;
  ctx: any;
  lastEmittedKey: string;
  badgeShown: boolean;
  isAgentRunning: boolean;
}

interface GlobalPresenceCache {
  initialized: boolean;
  filePath: string;
  fingerprint: string | null;
  presence: GlobalAfkPresence | null;
}

const activeAutoAfkTimers = new Map<string, Set<() => void>>();
const registeredSessions = new Set<RegisteredAfkSession>();
const persistedEpisodeCheckedSessions = new Set<string>();
const afkDisabledAskUserPis = new Set<ExtensionAPI>();

function syncAskUserActiveTool(pi: ExtensionAPI | undefined, afkActive: boolean): void {
  if (!pi || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") {
    return;
  }
  try {
    const active = pi.getActiveTools();
    if (!Array.isArray(active)) return;
    if (afkActive) {
      if (active.includes("ask_user")) {
        pi.setActiveTools(active.filter((name) => name !== "ask_user"));
        afkDisabledAskUserPis.add(pi);
        log.debug("afk_ask_user_tool_disabled");
      }
      return;
    }
    if (!afkDisabledAskUserPis.has(pi)) return;
    afkDisabledAskUserPis.delete(pi);
    if (active.includes("ask_user")) return;
    const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined;
    if (Array.isArray(allTools) && allTools.length > 0 && !allTools.some((t: any) => t?.name === "ask_user")) {
      return;
    }
    pi.setActiveTools([...active, "ask_user"]);
    log.debug("afk_ask_user_tool_restored");
  } catch (err: any) {
    log.debug("afk_sync_ask_user_tool_failed", {
      afkActive,
      error: String(err?.message ?? err),
    });
  }
}

let globalCache: GlobalPresenceCache = {
  initialized: false,
  filePath: "",
  fingerprint: null,
  presence: null,
};
let localFileCache: GlobalPresenceCache = {
  initialized: false,
  filePath: "",
  fingerprint: null,
  presence: null,
};
const ownedLocalAfkFiles = new Set<string>();
let localAfkExitHookRegistered = false;
let lastWrittenActivatedAt = 0;
let lastWrittenActivityAt = 0;
let lastTimerBaselineAt = 0;
let globalWatcher: fs.FSWatcher | null = null;
let watchedDir: string | null = null;

function resolveLocalAfkFilePath(sessionKey: string): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
  return path.join(path.dirname(resolveGlobalAfkFilePath()), "afk-local", `local-${process.pid}-${hash}.json`);
}

function removeLocalAfkFile(filePath: string): void {
  ownedLocalAfkFiles.delete(filePath);
  if (localFileCache.filePath === filePath) {
    localFileCache = {
      initialized: false,
      filePath: "",
      fingerprint: null,
      presence: null,
    };
  }
  try {
    fs.unlinkSync(filePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      log.debug("local_afk_file_unlink_failed", { filePath, error: String(err?.message ?? err) });
    }
  }
}

function cleanupOwnedLocalAfkFiles(): void {
  for (const filePath of [...ownedLocalAfkFiles]) {
    removeLocalAfkFile(filePath);
  }
}

function trackOwnedLocalAfkFile(filePath: string): void {
  ownedLocalAfkFiles.add(filePath);
  if (!localAfkExitHookRegistered) {
    localAfkExitHookRegistered = true;
    process.once("exit", cleanupOwnedLocalAfkFiles);
  }
}

function clearLocalAfkEntry(entry: SessionInternalAfkState | undefined): void {
  if (!entry) return;
  const filePath = entry.local?.stateFilePath;
  entry.local = undefined;
  if (filePath) {
    removeLocalAfkFile(filePath);
  }
}

function readFreshLocalPresence(filePath: string): GlobalAfkPresence | null {
  const fingerprint = statGlobalAfkFingerprint(filePath);
  if (
    localFileCache.initialized &&
    localFileCache.filePath === filePath &&
    localFileCache.fingerprint === fingerprint
  ) {
    return localFileCache.presence;
  }
  const presence = fingerprint === null ? null : readGlobalAfkPresence(filePath);
  localFileCache = {
    initialized: true,
    filePath,
    fingerprint,
    presence,
  };
  return presence;
}

function registerSessionTimer(sessionKey: string, dispose: () => void): void {
  let set = activeAutoAfkTimers.get(sessionKey);
  if (!set) {
    set = new Set<() => void>();
    activeAutoAfkTimers.set(sessionKey, set);
  }
  set.add(dispose);
}

function unregisterSessionTimer(sessionKey: string, dispose: () => void): void {
  const set = activeAutoAfkTimers.get(sessionKey);
  if (!set) return;
  set.delete(dispose);
  if (set.size === 0) activeAutoAfkTimers.delete(sessionKey);
}

function disposeSessionTimers(sessionKey: string): void {
  const set = activeAutoAfkTimers.get(sessionKey);
  if (!set) return;
  for (const dispose of [...set]) {
    dispose();
  }
}

function getExistingAfkMap(): Map<string, SessionInternalAfkState> | undefined {
  const value = (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  return value instanceof Map ? (value as Map<string, SessionInternalAfkState>) : undefined;
}

function getOrCreateAfkMap(): Map<string, SessionInternalAfkState> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[AFK_STATE_SYMBOL];
  if (!(map instanceof Map)) {
    map = new Map<string, SessionInternalAfkState>();
    g[AFK_STATE_SYMBOL] = map;
  }
  return map as Map<string, SessionInternalAfkState>;
}

function pruneSessionEntryIfEmpty(key: string): void {
  const map = getExistingAfkMap();
  if (!map) return;
  const entry = map.get(key);
  if (!entry) return;
  if (
    !entry.local &&
    !entry.global &&
    !entry.pendingGlobalReturnNotice &&
    !entry.revocationSteerQueued &&
    !entry.inheritedLocalReminderInjected &&
    !entry.blockToolsUntilNextTurn &&
    entry.revokingEpisodeAt === undefined
  ) {
    map.delete(key);
  }
  if (map.size === 0) {
    delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  }
}

function stateSignature(state: SessionAfkState): string {
  if (!state.afkActive) return "inactive";
  return `active:${state.afkScope ?? "global"}:${state.afkReason ?? "manual"}:${state.afkActivatedAt ?? 0}`;
}

/** Read fresh global presence with a lightweight `statSync` fingerprint check. */
function readFreshGlobalPresence(): GlobalAfkPresence | null {
  const filePath = resolveGlobalAfkFilePath();
  const fingerprint = statGlobalAfkFingerprint(filePath);
  if (globalCache.initialized && globalCache.filePath === filePath && globalCache.fingerprint === fingerprint) {
    return globalCache.presence;
  }
  const presence = fingerprint === null ? null : readGlobalAfkPresence(filePath);
  globalCache = {
    initialized: true,
    filePath,
    fingerprint,
    presence,
  };
  return presence;
}

/** Record verified human activity in `~/.pi/afk.json` atomically without clobbering a concurrent `away: true`. */
export function recordSharedHumanActivity(cwd?: string): void {
  if (isAfkPresenceReadOnly()) return;
  const cached = readFreshGlobalPresence();
  if (cached?.away === true) return;
  if (cached === null && getAutoAfkMinutes(cwd) <= 0) return;

  const updated = updateGlobalAfkPresenceLocked((current) => {
    // Re-check under the cross-process lock so a concurrent `away: true` from another
    // session is never overwritten by a stale dialog keypress or reply.
    if (current?.away === true) return null;
    if (current === null && getAutoAfkMinutes(cwd) <= 0) return null;
    const now = Math.max(
      Date.now(),
      (current?.lastHumanActivityAt ?? 0) + 1,
      lastWrittenActivityAt + 1,
      lastTimerBaselineAt + 1,
    );
    lastWrittenActivityAt = now;
    return {
      version: GLOBAL_AFK_SCHEMA_VERSION,
      away: false,
      lastHumanActivityAt: now,
    };
  });
  if (updated) {
    readFreshGlobalPresence();
  }
}

/**
 * Record a verified human dialog reply (e.g. PiDash browser `pidash:ui-response`):
 * clears active global AFK presence if another session went away while the dialog was open,
 * otherwise updates `lastHumanActivityAt` atomically under lock.
 */
export function recordVerifiedHumanDialogActivity(
  pi: ExtensionAPI | undefined,
  ctx: any,
  trigger = "dialog_activity",
): void {
  if (isAfkPresenceReadOnly()) return;
  const presence = readFreshGlobalPresence();
  if (presence?.away === true) {
    deactivateAfk(pi, ctx, "user_input", { fromHumanRelayed: true, clearGlobal: true });
    log.debug("afk_cleared_by_verified_dialog_activity", { trigger });
    return;
  }
  recordSharedHumanActivity(ctx?.cwd);
}

function appendScopedEpisodeEntry(pi: ExtensionAPI | undefined, activatedAt: number): void {
  if (typeof (pi as any)?.appendEntry !== "function") return;
  try {
    (pi as any).appendEntry(AFK_SCOPED_EPISODE_ENTRY_TYPE, { activatedAt });
  } catch (err: any) {
    log.error("afk_scoped_episode_append_failed", { error: String(err?.message ?? err) });
  }
}

function appendScopedEpisodeRevokedEntry(pi: ExtensionAPI | undefined, activatedAt: number | undefined): void {
  if (activatedAt === undefined || typeof (pi as any)?.appendEntry !== "function") return;
  try {
    (pi as any).appendEntry(AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE, { activatedAt });
  } catch (err: any) {
    log.warn("afk_scoped_episode_revoked_append_failed", { error: String(err?.message ?? err) });
  }
}

/**
 * Inspect the saved session branch for an unrevoked `afk-scoped-episode` marker so a
 * closed-and-reopened chat still revokes saved AFK-only instructions after global return.
 */
function reconcilePersistedScopedEpisode(ctx: any, key: string, force = false): void {
  if (!force && persistedEpisodeCheckedSessions.has(key)) return;

  const sm = ctx?.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") {
    persistedEpisodeCheckedSessions.add(key);
    return;
  }

  let branch: unknown;
  try {
    branch = sm.getBranch();
  } catch (err: any) {
    log.debug("afk_get_branch_failed", { sessionKey: key, error: String(err?.message ?? err) });
    return;
  }
  persistedEpisodeCheckedSessions.add(key);
  if (!Array.isArray(branch) || branch.length === 0) return;

  const revokedEpisodes = new Set<number>();
  let sawReturnNoticeAfterEpisode = false;
  let latestUnrevokedEpisodeAt: number | undefined;

  for (let i = branch.length - 1; i >= 0; i--) {
    const item = branch[i] as any;
    if (!item || typeof item !== "object") continue;

    if (item.type === "custom" && item.customType === AFK_SCOPED_EPISODE_REVOKED_ENTRY_TYPE) {
      const ts = item.data?.activatedAt;
      if (typeof ts === "number" && Number.isFinite(ts)) {
        revokedEpisodes.add(ts);
      }
      continue;
    }

    if (item.type === "custom_message" && item.customType === "afk-return-revocation") {
      sawReturnNoticeAfterEpisode = true;
      continue;
    }

    if (item.type === "custom" && item.customType === AFK_SCOPED_EPISODE_ENTRY_TYPE) {
      const ts = item.data?.activatedAt;
      if (typeof ts === "number" && Number.isFinite(ts)) {
        if (!revokedEpisodes.has(ts) && !sawReturnNoticeAfterEpisode) {
          latestUnrevokedEpisodeAt = ts;
        }
      }
      break;
    }
  }

  if (latestUnrevokedEpisodeAt === undefined) {
    return;
  }

  const presence = readFreshGlobalPresence();
  const map = getOrCreateAfkMap();
  let entry = map.get(key);
  if (!entry) {
    entry = {};
    map.set(key, entry);
  }

  if (presence?.away === true && presence.activatedAt === latestUnrevokedEpisodeAt) {
    // Still inside the exact same global AFK episode — restore scoped-instruction tracking.
    entry.global = {
      activatedAt: latestUnrevokedEpisodeAt,
      reminderInjected: entry.global?.reminderInjected ?? false,
      hadActiveGlobalAfk: true,
      hasScopedExtraInstructions: true,
    };
  } else {
    // Saved scoped AFK episode ended while this session was closed/reopened — queue revocation.
    entry.pendingGlobalReturnNotice = true;
    entry.revokingEpisodeAt = latestUnrevokedEpisodeAt;
    log.info("afk_reopened_episode_revocation_queued", {
      sessionKey: key,
      episodeActivatedAt: latestUnrevokedEpisodeAt,
    });
  }
}

function closeGlobalWatcher(): void {
  if (globalWatcher) {
    try {
      globalWatcher.close();
    } catch {
      // Ignore close errors during teardown
    }
    globalWatcher = null;
  }
  watchedDir = null;
}

function ensureGlobalWatcher(): void {
  if (registeredSessions.size === 0) return;
  const filePath = resolveGlobalAfkFilePath();
  const dir = path.dirname(filePath);
  if (globalWatcher && watchedDir === dir) return;

  closeGlobalWatcher();
  if (!fs.existsSync(dir)) return;

  const baseName = path.basename(filePath);
  try {
    const watcher = fs.watch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== baseName) return;
      syncRegisteredSessionsWithGlobal();
    });
    watcher.on("error", (err) => {
      log.debug("global_afk_watcher_error", { dir, error: String(err?.message ?? err) });
      if (globalWatcher === watcher) {
        closeGlobalWatcher();
      }
    });
    watcher.unref?.();
    globalWatcher = watcher;
    watchedDir = dir;
    log.debug("global_afk_watcher_started", { dir, file: baseName });
  } catch (err: any) {
    log.debug("global_afk_watcher_unavailable", { dir, error: String(err?.message ?? err) });
  }
}

function renderAfkBadge(ctx: any, scope?: AfkScope): string {
  const label = scope === "local" ? "AFK (local)" : "AFK";
  const theme = ctx?.ui?.theme;
  return typeof theme?.fg === "function" ? theme.fg("warning", label) : label;
}

function emitPidashAfkState(pi: ExtensionAPI | undefined, state: SessionAfkState): void {
  try {
    pi?.events?.emit?.("pidash:afk-state", {
      afkActive: state.afkActive,
      afkReason: state.afkActive ? (state.afkReason ?? null) : null,
      afkScope: state.afkActive ? (state.afkScope ?? "global") : null,
      afkActivatedAt: state.afkActive ? (state.afkActivatedAt ?? null) : null,
    });
  } catch (err: any) {
    log.debug("pidash_afk_state_emit_failed", { error: String(err?.message ?? err) });
  }
}

/**
 * Reconcile a session's in-memory tracking against current global presence and return
 * its effective `SessionAfkState` (local AFK takes precedence over global presence,
 * while prior global episodes are still reconciled so returns are never hidden by `--local`).
 */
function resolveSessionState(
  key: string,
  options?: { markReturnNoticeOnGlobalClear?: boolean },
): SessionAfkState {
  const presence = readFreshGlobalPresence();
  const map = getExistingAfkMap();
  const entry = map?.get(key);

  // Always reconcile any prior global episode FIRST — even when a `--local` override is active —
  // so switching `/afk <extra>` -> `/afk --local` never hides a subsequent global return.
  if (entry?.global?.hadActiveGlobalAfk) {
    const stillSameGlobalEpisode =
      presence?.away === true && (presence.activatedAt ?? 0) === entry.global.activatedAt;
    if (!stillSameGlobalEpisode) {
      if (entry.global.hasScopedExtraInstructions) {
        entry.revokingEpisodeAt = entry.global.activatedAt;
      }
      entry.global = undefined;
      if (options?.markReturnNoticeOnGlobalClear !== false) {
        entry.pendingGlobalReturnNotice = true;
      }
    }
  }

  if (entry?.local) {
    return {
      afkActive: true,
      afkReason: entry.local.reason,
      afkScope: "local",
      afkActivatedAt: entry.local.activatedAt,
      ...(entry.local.stateFilePath ? { localStateFile: entry.local.stateFilePath } : {}),
      reminderInjected: entry.local.reminderInjected,
    };
  }

  const inheritedLocal = readInheritedLocalAfk();
  if (inheritedLocal) {
    return {
      afkActive: true,
      afkReason: inheritedLocal.reason,
      afkScope: "local",
      ...(inheritedLocal.activatedAt !== undefined ? { afkActivatedAt: inheritedLocal.activatedAt } : {}),
      ...(inheritedLocal.stateFilePath ? { localStateFile: inheritedLocal.stateFilePath } : {}),
      reminderInjected: Boolean(entry?.inheritedLocalReminderInjected),
    };
  }
  if (entry?.inheritedLocalReminderInjected) {
    entry.inheritedLocalReminderInjected = false;
  }

  if (presence?.away === true) {
    const activatedAt = presence.activatedAt ?? 0;
    const liveMap = getOrCreateAfkMap();
    let live = liveMap.get(key);
    if (!live) {
      live = {};
      liveMap.set(key, live);
    }
    if (!live.global || live.global.activatedAt !== activatedAt) {
      live.global = {
        activatedAt,
        reminderInjected: false,
        hadActiveGlobalAfk: true,
      };
    }
    return {
      afkActive: true,
      afkReason: presence.reason ?? "manual",
      afkScope: "global",
      ...(presence.activatedAt !== undefined ? { afkActivatedAt: presence.activatedAt } : {}),
      ...(presence.reason === "auto" && presence.timeoutMinutes ? { timeoutMinutes: presence.timeoutMinutes } : {}),
      reminderInjected: live.global.reminderInjected,
    };
  }

  pruneSessionEntryIfEmpty(key);
  return { afkActive: false };
}

function markRevocationDelivered(pi: ExtensionAPI | undefined, key: string): void {
  const entry = getExistingAfkMap()?.get(key);
  if (!entry) return;
  if (!entry.pendingGlobalReturnNotice && !entry.blockToolsUntilNextTurn && !entry.revocationSteerQueued) {
    return;
  }
  entry.pendingGlobalReturnNotice = false;
  entry.revocationSteerQueued = false;
  entry.pendingSteerRevocationId = undefined;
  entry.blockToolsUntilNextTurn = false;
  appendScopedEpisodeRevokedEntry(pi, entry.revokingEpisodeAt);
  entry.revokingEpisodeAt = undefined;
  pruneSessionEntryIfEmpty(key);
}

function trySteerRunningSessionRevocation(reg: RegisteredAfkSession, key: string): void {
  if (!reg.isAgentRunning) return;
  const entry = getExistingAfkMap()?.get(key);
  if (!entry?.pendingGlobalReturnNotice) return;

  // Block any remaining tool calls proposed by the current stale AFK-era response until
  // the revocation message actually enters model context (confirmed via `message_start` /
  // `context` / `before_agent_start`, never merely when enqueued).
  entry.blockToolsUntilNextTurn = true;
  if (entry.revocationSteerQueued) return;

  if (typeof (reg.pi as any)?.sendMessage !== "function") return;
  const revocationId = crypto.randomUUID();
  try {
    (reg.pi as any).sendMessage(
      {
        customType: "afk-return-revocation",
        content: buildAfkReturnRevocationNotice({ localStillActive: Boolean(entry.local) }),
        display: false,
        details: { revocationId },
      },
      { deliverAs: "steer" },
    );
    entry.revocationSteerQueued = true;
    entry.pendingSteerRevocationId = revocationId;
    log.info("afk_return_revocation_steered", {
      sessionKey: key,
      localStillActive: Boolean(entry.local),
      revocationId,
    });
  } catch (err: any) {
    log.debug("afk_return_revocation_steer_failed", {
      sessionKey: key,
      error: String(err?.message ?? err),
    });
  }
}

function syncRegisteredSessionsWithGlobal(excludeSessionKey?: string): void {
  for (const reg of [...registeredSessions]) {
    if (!reg.ctx) continue;
    if (!isLiveExtensionCtx(reg.ctx)) {
      registeredSessions.delete(reg);
      reg.ctx = null;
      continue;
    }

    try {
      const key = resolveBridgeSessionKey(reg.ctx);
      if (excludeSessionKey && key === excludeSessionKey) continue;

      const state = resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
      const sig = stateSignature(state);
      syncAskUserActiveTool(reg.pi, state.afkActive);
      if (sig !== reg.lastEmittedKey) {
        reg.lastEmittedKey = sig;
        if (state.afkActive) {
          setSlot("afk", renderAfkBadge(reg.ctx, state.afkScope), reg.ctx);
          reg.badgeShown = true;
        } else if (reg.badgeShown) {
          clearSlot("afk", reg.ctx);
          reg.badgeShown = false;
        }
        emitPidashAfkState(reg.pi, state);
      }

      // Steer active turns unconditionally when a global return queued a revocation notice
      // (including when the session currently holds a `--local` override).
      trySteerRunningSessionRevocation(reg, key);
    } catch (err: any) {
      log.debug("global_afk_sync_session_failed", { error: String(err?.message ?? err) });
    }
  }

  if (registeredSessions.size === 0) {
    closeGlobalWatcher();
  }
}

/** Read `auto_afk_minutes` safely for `cwd` (`0` = disabled). */
export function getAutoAfkMinutes(cwd?: string): number {
  try {
    const raw = getSetting(cwd || process.cwd(), "auto_afk_minutes");
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
      return raw;
    }
  } catch (err: any) {
    log.debug("auto_afk_minutes_read_failed", { error: String(err?.message ?? err) });
  }
  return 0;
}

/** Snapshot of effective AFK state for `ctx`'s session (checking global `~/.pi/afk.json` freshness). */
export function getAfkState(ctx?: any): SessionAfkState {
  const key = resolveBridgeSessionKey(ctx);
  return resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
}

/** True when AFK mode is currently active (local or global) for `ctx`'s session. */
export function isAfkActive(ctx?: any): boolean {
  return getAfkState(ctx).afkActive;
}

/** True when `text` invokes the `/afk` prompt command (with or without `--local` / arguments). */
export function isManualAfkCommand(text: string): boolean {
  return parseManualAfkCommand(text) !== null;
}

function updateRegisteredSessionCache(pi: ExtensionAPI | undefined, ctx: any, state: SessionAfkState): void {
  const sig = stateSignature(state);
  const targetKey = resolveBridgeSessionKey(ctx);
  for (const reg of registeredSessions) {
    const regKey = reg.ctx && isLiveExtensionCtx(reg.ctx) ? resolveBridgeSessionKey(reg.ctx) : null;
    if (reg.pi === pi || regKey === targetKey) {
      reg.ctx = ctx;
      reg.lastEmittedKey = sig;
      reg.badgeShown = state.afkActive;
    }
  }
}

/** Activate AFK mode (`"global"` by default, or `"local"` for `/afk --local`), update footer, and notify PiDash. */
export function activateAfk(
  pi: ExtensionAPI | undefined,
  ctx: any,
  reason: AfkReason,
  timeoutMinutes?: number,
  options?: ActivateAfkOptions,
): SessionAfkState {
  const scope: AfkScope = options?.scope ?? "global";
  const key = resolveBridgeSessionKey(ctx);
  const now = Math.max(Date.now(), lastWrittenActivatedAt + 1);
  lastWrittenActivatedAt = now;

  const map = getOrCreateAfkMap();
  let entry = map.get(key);
  if (!entry) {
    entry = {};
    map.set(key, entry);
  }

  const activateLocalFallback = (logEvent: string): SessionAfkState => {
    const previousStateFile = entry!.local?.stateFilePath;
    let stateFilePath: string | undefined;
    if (!isAfkPresenceReadOnly()) {
      const localFilePath = resolveLocalAfkFilePath(key);
      if (previousStateFile && previousStateFile !== localFilePath) {
        removeLocalAfkFile(previousStateFile);
      }
      const localWritten = writeGlobalAfkPresence(
        {
          version: GLOBAL_AFK_SCHEMA_VERSION,
          away: true,
          reason,
          activatedAt: now,
          sourceSessionKey: key,
          sourcePid: process.pid,
        },
        localFilePath,
      );
      if (localWritten) {
        stateFilePath = localFilePath;
        trackOwnedLocalAfkFile(localFilePath);
      } else if (previousStateFile) {
        removeLocalAfkFile(previousStateFile);
      }
    } else if (previousStateFile) {
      removeLocalAfkFile(previousStateFile);
    }

    entry!.local = {
      reason,
      activatedAt: now,
      reminderInjected: false,
      ...(stateFilePath ? { stateFilePath } : {}),
    };
    const next: SessionAfkState = {
      afkActive: true,
      afkReason: reason,
      afkScope: "local",
      afkActivatedAt: now,
      reminderInjected: false,
      ...(stateFilePath ? { localStateFile: stateFilePath } : {}),
      ...(reason === "auto" && typeof timeoutMinutes === "number" && timeoutMinutes > 0
        ? { timeoutMinutes }
        : {}),
    };
    setSlot("afk", renderAfkBadge(ctx, "local"), ctx);
    syncAskUserActiveTool(pi, true);
    emitPidashAfkState(pi, next);
    updateRegisteredSessionCache(pi, ctx, next);
    if (logEvent === "global_afk_write_fallback_local") {
      log.warn(logEvent, {
        sessionKey: key,
        reason,
        scope: "local",
        timeoutMinutes: next.timeoutMinutes ?? null,
      });
    } else {
      log.info(logEvent, {
        sessionKey: key,
        reason,
        scope: "local",
        timeoutMinutes: next.timeoutMinutes ?? null,
      });
    }
    return { ...next };
  };

  if (scope === "local") {
    return activateLocalFallback("afk_activated");
  }

  if (isAfkPresenceReadOnly()) {
    return activateLocalFallback("afk_readonly_presence_fallback_local");
  }

  const existingPresence = readFreshGlobalPresence();
  const payload: GlobalAfkPresence = {
    version: GLOBAL_AFK_SCHEMA_VERSION,
    away: true,
    reason,
    activatedAt: now,
    sourceSessionKey: key,
    sourcePid: process.pid,
    ...(reason === "auto" && typeof timeoutMinutes === "number" && timeoutMinutes > 0
      ? { timeoutMinutes }
      : {}),
    ...(existingPresence?.lastHumanActivityAt !== undefined
      ? { lastHumanActivityAt: existingPresence.lastHumanActivityAt }
      : {}),
  };

  const written = writeGlobalAfkPresence(payload);
  if (!written) {
    // Presence file is unwritable — fall back safely to session-local AFK so this
    // session still fails closed on prompts without lying about global sync.
    return activateLocalFallback("global_afk_write_fallback_local");
  }

  // Global AFK succeeded: clear any prior session-local override so global return clears this session too.
  clearLocalAfkEntry(entry);
  readFreshGlobalPresence();
  ensureGlobalWatcher();

  entry.global = {
    activatedAt: now,
    reminderInjected: false,
    hadActiveGlobalAfk: true,
    ...(options?.hasExtraInstructions ? { hasScopedExtraInstructions: true } : {}),
  };
  if (options?.hasExtraInstructions) {
    appendScopedEpisodeEntry(pi, now);
  }

  const next: SessionAfkState = {
    afkActive: true,
    afkReason: reason,
    afkScope: "global",
    afkActivatedAt: now,
    reminderInjected: false,
    ...(payload.timeoutMinutes !== undefined ? { timeoutMinutes: payload.timeoutMinutes } : {}),
  };
  setSlot("afk", renderAfkBadge(ctx, "global"), ctx);
  syncAskUserActiveTool(pi, true);
  emitPidashAfkState(pi, next);
  updateRegisteredSessionCache(pi, ctx, next);
  syncRegisteredSessionsWithGlobal(key);
  log.info("afk_activated", {
    sessionKey: key,
    reason,
    scope: "global",
    timeoutMinutes: next.timeoutMinutes ?? null,
  });
  return { ...next };
}

/** Deactivate AFK mode for `ctx`'s session (and clear global presence on real human return), update footer, and notify PiDash. */
export function deactivateAfk(
  pi: ExtensionAPI | undefined,
  ctx: any,
  trigger: string,
  options?: DeactivateAfkOptions,
): boolean {
  const key = resolveBridgeSessionKey(ctx);
  const map = getExistingAfkMap();
  const entry = map?.get(key);
  const hadLocal = Boolean(entry?.local);
  const hadScopedExtra = Boolean(entry?.global?.hasScopedExtraInstructions);
  const scopedEpisodeAt = entry?.global?.activatedAt;
  const previousLocalReason = entry?.local?.reason ?? null;
  const presence = readFreshGlobalPresence();
  const globalAway = presence?.away === true;
  const previousGlobalReason = globalAway ? (presence?.reason ?? "manual") : null;

  // Only real human input (`trigger === "user_input"` from an interactive TUI or verified
  // human-relayed prompt) or explicit `clearGlobal: true` may clear shared global presence.
  // Lifecycle events (`shutdown_*`, `session_new`, `session_resume`, `session_fork`) never
  // end global AFK for sibling unattended tabs.
  let shouldClearGlobal = false;
  if (!isAfkPresenceReadOnly() && globalAway) {
    if (options?.clearGlobal === false) {
      shouldClearGlobal = false;
    } else if (options?.clearGlobal === true) {
      shouldClearGlobal = true;
    } else if (trigger === "user_input") {
      shouldClearGlobal = options?.fromHumanRelayed === true || hasInteractiveTui(ctx);
    }
  }

  if (!hadLocal && !shouldClearGlobal) {
    if (entry?.global && (trigger.startsWith("shutdown_") || trigger.startsWith("session_"))) {
      entry.global = undefined;
      pruneSessionEntryIfEmpty(key);
    }
    return false;
  }

  let clearedGlobal = false;
  if (shouldClearGlobal) {
    const activityAt = Math.max(
      Date.now(),
      (presence?.lastHumanActivityAt ?? 0) + 1,
      lastWrittenActivityAt + 1,
      lastTimerBaselineAt + 1,
    );
    lastWrittenActivityAt = activityAt;
    clearedGlobal = writeGlobalAfkPresence({
      version: GLOBAL_AFK_SCHEMA_VERSION,
      away: false,
      lastHumanActivityAt: activityAt,
    });
    if (!clearedGlobal) {
      log.warn("global_afk_clear_failed", { sessionKey: key, trigger });
    }
    readFreshGlobalPresence();
  }

  if (entry) {
    if (hadLocal) clearLocalAfkEntry(entry);
    if (clearedGlobal || trigger.startsWith("shutdown_") || trigger.startsWith("session_")) {
      entry.global = undefined;
    }
    // If this session's ended AFK period carried scoped extra instructions, queue the
    // revocation notice even on direct user return so the next turn explicitly revokes them.
    if (clearedGlobal && hadScopedExtra) {
      entry.pendingGlobalReturnNotice = true;
      if (scopedEpisodeAt !== undefined) {
        entry.revokingEpisodeAt = scopedEpisodeAt;
      }
    }
    pruneSessionEntryIfEmpty(key);
  }

  const afterState = resolveSessionState(key, { markReturnNoticeOnGlobalClear: false });
  if (afterState.afkActive) {
    setSlot("afk", renderAfkBadge(ctx, afterState.afkScope), ctx);
  } else {
    clearSlot("afk", ctx);
  }
  syncAskUserActiveTool(pi, afterState.afkActive);
  emitPidashAfkState(pi, afterState);
  updateRegisteredSessionCache(pi, ctx, afterState);

  if (clearedGlobal) {
    syncRegisteredSessionsWithGlobal(key);
  }

  if (!hadLocal && !clearedGlobal) {
    return false;
  }

  log.info("afk_deactivated", {
    sessionKey: key,
    trigger,
    clearedLocal: hadLocal,
    clearedGlobal,
    previousReason: previousLocalReason ?? previousGlobalReason,
  });
  return true;
}

/** Clear AFK state and pending prompt timers for one session key (tests / teardown). */
export function resetAfkState(sessionKey?: string): void {
  const key = normalizeBridgeSessionKey(sessionKey);
  disposeSessionTimers(key);
  persistedEpisodeCheckedSessions.delete(key);
  const map = getExistingAfkMap();
  if (!map) return;
  clearLocalAfkEntry(map.get(key));
  map.delete(key);
  if (map.size === 0) {
    delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  }
}

/** Clear all in-memory AFK state, watchers, and pending prompt timers (tests / teardown). */
export function resetAllAfkStates(): void {
  for (const key of [...activeAutoAfkTimers.keys()]) {
    disposeSessionTimers(key);
  }
  closeGlobalWatcher();
  cleanupOwnedLocalAfkFiles();
  capturedInheritedLocalAfk = null;
  registeredSessions.clear();
  persistedEpisodeCheckedSessions.clear();
  afkDisabledAskUserPis.clear();
  globalCache = {
    initialized: false,
    filePath: "",
    fingerprint: null,
    presence: null,
  };
  localFileCache = {
    initialized: false,
    filePath: "",
    fingerprint: null,
    presence: null,
  };
  lastWrittenActivatedAt = 0;
  lastWrittenActivityAt = 0;
  lastTimerBaselineAt = 0;
  delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
}

/**
 * Start a single-shot Auto-AFK inactivity timer for an open interactive prompt.
 *
 * Returns an inert handle when `auto_afk_minutes === 0` (default) or already aborted.
 * Always `.unref?.()`'d and guaranteed to clear on `cancel()`, `dispose()`, `signal` abort,
 * or that session's `session_shutdown`. Call `reset()` on user keypresses and `cancel()`
 * on verified browser/TUI prompt replies to update `lastHumanActivityAt` across sessions.
 * Before firing, checks `lastHumanActivityAt` in `~/.pi/afk.json` and re-arms for the
 * remaining idle window if the user interacted in another session after this prompt opened.
 */
export function startAutoAfkTimer(
  cwd: string | undefined,
  onTimeout: (minutes: number) => void,
  options?: AbortSignal | StartAutoAfkTimerOptions,
): AutoAfkTimerHandle {
  const signal = options && "aborted" in options ? options : options?.signal;
  const sessionKey = normalizeBridgeSessionKey(
    options && !("aborted" in options) ? options.sessionKey : undefined,
  );
  const minutes = getAutoAfkMinutes(cwd);
  if (minutes <= 0 || signal?.aborted) {
    return {
      active: false,
      minutes: 0,
      suffix: "",
      reset: () => false,
      cancel: () => false,
      dispose: () => {},
    };
  }

  let active = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const delayMs = minutes * 60_000;
  let lastActivityBaseline = Math.max(Date.now(), readFreshGlobalPresence()?.lastHumanActivityAt ?? 0);
  lastTimerBaselineAt = Math.max(lastTimerBaselineAt, lastActivityBaseline);

  const cleanup = (): boolean => {
    if (!active) return false;
    active = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unregisterSessionTimer(sessionKey, dispose);
    signal?.removeEventListener("abort", onAbort);
    return true;
  };

  const dispose = (): void => {
    cleanup();
  };

  const onAbort = (): void => {
    cleanup();
  };

  const arm = (ms: number = delayMs): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    timer = setTimeout(() => {
      if (!active) return;
      const sharedActivity = readFreshGlobalPresence()?.lastHumanActivityAt;
      if (typeof sharedActivity === "number" && sharedActivity > lastActivityBaseline) {
        const elapsed = Date.now() - sharedActivity;
        if (elapsed < delayMs) {
          lastActivityBaseline = sharedActivity;
          const remainingMs = Math.max(1000, delayMs - elapsed);
          log.debug("auto_afk_prompt_timer_deferred_recent_human_activity", {
            sessionKey,
            minutes,
            remainingMs,
          });
          arm(remainingMs);
          return;
        }
      }
      if (!cleanup()) return;
      log.info("auto_afk_prompt_timer_fired", { sessionKey, minutes });
      onTimeout(minutes);
    }, ms);
    timer.unref?.();
  };

  registerSessionTimer(sessionKey, dispose);
  signal?.addEventListener("abort", onAbort, { once: true });
  arm(delayMs);

  log.debug("auto_afk_prompt_timer_started", { sessionKey, minutes, delayMs });

  return {
    get active(): boolean {
      return active;
    },
    minutes,
    get suffix(): string {
      return active ? ` · auto-AFK in ${minutes}m` : "";
    },
    reset: (): boolean => {
      if (!active) return false;
      recordSharedHumanActivity(cwd);
      lastActivityBaseline = Math.max(Date.now(), readFreshGlobalPresence()?.lastHumanActivityAt ?? 0);
      lastTimerBaselineAt = Math.max(lastTimerBaselineAt, lastActivityBaseline);
      arm(delayMs);
      log.debug("auto_afk_prompt_timer_reset", { sessionKey, minutes });
      return true;
    },
    cancel: (): boolean => {
      const wasActive = cleanup();
      if (wasActive) {
        recordSharedHumanActivity(cwd);
        log.debug("auto_afk_prompt_timer_cancelled", { sessionKey, minutes });
      }
      return wasActive;
    },
    dispose,
  };
}

// ── Consistent AFK continuation guidance (mirrors prompts/afk.md) ────

const AFK_POLICY_LINES =
  "- Do not call `ask_user` while AFK.\n" +
  "- Do not ask the user anything in your reply either, and do not stop or wait on routine work.\n" +
  "- Global AFK presence only means the user is away — it never grants elevated permissions " +
  "(such as `gh pr merge`, releases, publishing, or destructive/external actions).\n" +
  "- Never bypass approval gates or run destructive or externally visible actions unattended " +
  "(such as releases, publishing, merging, pushing to protected branches, or filing issues). " +
  "Defer that gated step and continue any independent work.\n" +
  "- List this deferred question/decision (and any other deferred items) for when the user returns.";

export function buildAfkAskUserTimeoutMessage(question: string, minutes: number): string {
  const unit = minutes === 1 ? "minute" : "minutes";
  return (
    `Auto-AFK triggered: no user response after ${minutes} ${unit}. ` +
    `The question ("${question}") was safely discarded (no option was selected) and global AFK presence is now active.\n\n` +
    `${AFK_POLICY_LINES}`
  );
}

export function buildAfkAskUserSkippedMessage(question: string, state: SessionAfkState): string {
  const origin =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `auto-AFK after ${state.timeoutMinutes}m inactivity`
      : state.afkScope === "local"
        ? "/afk --local"
        : state.afkReason === "manual"
          ? "/afk"
          : "active AFK";
  const scopeLabel = state.afkScope === "local" ? "session-local" : "global";
  return (
    `AFK mode is active (${scopeLabel}, ${origin}) — ask_user was not displayed to the user. ` +
    `Defer this question ("${question}") until the user returns.\n\n` +
    `${AFK_POLICY_LINES}`
  );
}

export function buildAfkDeferredApprovalNote(state: SessionAfkState): string {
  const prefix =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `Auto-AFK triggered after ${state.timeoutMinutes}m with no response: this approval prompt was safely denied (never auto-approved) and global AFK presence is now active.`
      : "AFK mode is active: this approval prompt was safely denied without blocking (never auto-approved).";
  return `${prefix}\n\n${AFK_POLICY_LINES}`;
}

export function buildAfkBeforeAgentStartReminder(state: SessionAfkState): string {
  const origin =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `auto-AFK after ${state.timeoutMinutes}m prompt inactivity`
      : state.afkScope === "local"
        ? "/afk --local"
        : state.afkReason === "manual"
          ? "/afk"
          : "active";
  const scopeLabel = state.afkScope === "local" ? "session-local" : "global";
  return (
    `[AFK mode active (${scopeLabel}, ${origin})]\n` +
    "The user is currently AFK. Keep going with independent work:\n" +
    `${AFK_POLICY_LINES}`
  );
}

export function buildAfkReturnRevocationNotice(opts?: { localStillActive?: boolean }): string {
  if (opts?.localStillActive) {
    return (
      "[Global AFK mode ended — user has returned elsewhere]\n" +
      "Global AFK presence was cleared by real user activity in another interactive session.\n" +
      "- Any earlier global `/afk` instructions or elevated permissions (such as unattended merges) are immediately revoked.\n" +
      "- Your current session-local `/afk --local` mode remains active until the user messages this session directly (still never bypassing approval gates or destructive action guards)."
    );
  }
  return (
    "[AFK mode ended — user has returned]\n" +
    "Global AFK presence was cleared by real user activity in an interactive session.\n" +
    "- Any AFK-only instructions or elevated permissions granted via `/afk` (such as unattended merges) are immediately revoked.\n" +
    "- Resume normal interactive approval rules and present any deferred questions or decisions."
  );
}

function classifyHumanInput(event: any, ctx: any): { human: boolean; fromHumanRelayed: boolean } {
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  const hasImages = Array.isArray(event?.images) && event.images.length > 0;

  if (event?.source === "extension") {
    const sessionKey = resolveBridgeSessionKey(ctx);
    const isHumanRelayed = text
      ? hasHumanRelayedPrompt(text, sessionKey)
      : hasImages && consumeHumanRelayedImagePrompt(sessionKey);
    return { human: isHumanRelayed, fromHumanRelayed: isHumanRelayed };
  }

  // Unsupervised or supervised `--mode rpc` prompts are never interactive TUI keyboard input
  // even though Pi 1.7.0 sets `ctx.hasUI = true` in RPC mode.
  if (event?.source === "rpc") {
    return { human: false, fromHumanRelayed: false };
  }

  return { human: hasInteractiveTui(ctx), fromHumanRelayed: false };
}

/** Register shared AFK lifecycle hooks (manual `/afk` + `--local`, global presence watch, auto-exit on real user return, reminder/revocation injection, in-flight tool guard, PiDash sync). */
export function registerAfkState(pi: ExtensionAPI): void {
  captureAndScrubInheritedLocalAfkEnv();
  const reg: RegisteredAfkSession = {
    pi,
    ctx: null,
    lastEmittedKey: "",
    badgeShown: false,
    isAgentRunning: false,
  };
  registeredSessions.add(reg);
  ensureGlobalWatcher();

  pi.on("agent_start", () => {
    reg.isAgentRunning = true;
  });

  // Confirm steered revocation delivery only when the exact queued message enters context
  // (never at enqueue time, never on an earlier historical revocation, and never blindly on turn_start).
  pi.on("message_start", (event: any, ctx) => {
    const msg = event?.message;
    if (msg?.customType !== "afk-return-revocation") return;
    const key = resolveBridgeSessionKey(ctx ?? reg.ctx);
    const entry = getExistingAfkMap()?.get(key);
    if (!entry) return;
    const expectedId = entry.pendingSteerRevocationId;
    if (expectedId !== undefined && msg?.details?.revocationId !== expectedId) return;
    markRevocationDelivered(pi, key);
  });

  pi.on("context", (event: any, ctx) => {
    const key = resolveBridgeSessionKey(ctx ?? reg.ctx);
    const entry = getExistingAfkMap()?.get(key);
    const expectedId = entry?.pendingSteerRevocationId;
    if (expectedId === undefined) return;
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const hasExactRevocation = messages.some(
      (m: any) => m?.customType === "afk-return-revocation" && m?.details?.revocationId === expectedId,
    );
    if (hasExactRevocation) {
      markRevocationDelivered(pi, key);
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    reg.isAgentRunning = false;
    const key = resolveBridgeSessionKey(ctx ?? reg.ctx);
    const entry = getExistingAfkMap()?.get(key);
    if (entry) {
      // If the run ended (e.g. Escape/abort) before the queued steer message was delivered,
      // clear run-scoped flags while KEEPING `pendingGlobalReturnNotice` + `revokingEpisodeAt`
      // intact so the next turn or reopened session still delivers the revocation.
      entry.revocationSteerQueued = false;
      entry.pendingSteerRevocationId = undefined;
      entry.blockToolsUntilNextTurn = false;
      pruneSessionEntryIfEmpty(key);
    }
  });

  pi.on("tool_call", (event, ctx) => {
    reg.ctx = ctx;
    const key = resolveBridgeSessionKey(ctx);
    // Fresh stat check catches cross-process global returns even before fs.watch fires.
    const state = resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
    syncAskUserActiveTool(pi, state.afkActive);
    const entry = getExistingAfkMap()?.get(key);
    if (!entry) return;

    if (entry.blockToolsUntilNextTurn || (reg.isAgentRunning && entry.pendingGlobalReturnNotice)) {
      entry.blockToolsUntilNextTurn = true;
      trySteerRunningSessionRevocation(reg, key);
      log.info("afk_tool_call_blocked_after_return", {
        sessionKey: key,
        toolName: (event as any)?.toolName ?? null,
      });
      return {
        block: true,
        reason:
          "AFK mode ended — user has returned. Blocked tool call proposed under stale AFK authority. " +
          "Any AFK-only instructions or elevated permissions granted via `/afk` are immediately revoked. " +
          "Resume normal interactive approval rules and present deferred decisions to the user.",
      };
    }
  });

  pi.on("input", (event, ctx) => {
    reg.ctx = ctx;
    ensureGlobalWatcher();
    const text = typeof event?.text === "string" ? event.text.trim() : "";
    const hasImages = Array.isArray((event as any)?.images) && (event as any).images.length > 0;
    if (!text && !hasImages) return;

    // Automated extension inputs (COMS, async agent completions, cron, reload), RPC inputs,
    // and headless supervised peer inputs must NEVER deactivate global AFK presence.
    const { human, fromHumanRelayed } = classifyHumanInput(event, ctx);
    if (!human) {
      log.debug("afk_input_ignored_automated", {
        source: (event as any)?.source ?? null,
        chars: text.length,
        hasImages,
      });
      return;
    }

    if (text) {
      const parsed = parseManualAfkCommand(text);
      if (parsed) {
        if (parsed.local) {
          activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
          const transformed = parsed.extraMessage ? `/afk ${parsed.extraMessage}` : "/afk";
          return { action: "transform", text: transformed };
        }
        activateAfk(pi, ctx, "manual", undefined, {
          scope: "global",
          hasExtraInstructions: parsed.extraMessage.length > 0,
        });
        return;
      }
    }

    if (isAfkActive(ctx)) {
      deactivateAfk(pi, ctx, "user_input", { fromHumanRelayed });
    } else {
      // Record cross-session human activity so older untouched prompt timers in sibling
      // sessions defer rather than marking an active user away. Never discard any
      // queued `pendingGlobalReturnNotice` here — let `before_agent_start` deliver it.
      recordSharedHumanActivity(ctx?.cwd);
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    reg.ctx = ctx;
    ensureGlobalWatcher();
    const key = resolveBridgeSessionKey(ctx);
    reconcilePersistedScopedEpisode(ctx, key);
    const state = resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
    const sig = stateSignature(state);
    const live = getExistingAfkMap()?.get(key);
    if (live?.blockToolsUntilNextTurn) {
      live.blockToolsUntilNextTurn = false;
    }
    const hasPendingRevocation = Boolean(live?.pendingGlobalReturnNotice);

    if (!state.afkActive) {
      syncAskUserActiveTool(pi, false);
      if (reg.badgeShown) {
        clearSlot("afk", ctx);
        reg.badgeShown = false;
      }
      if (reg.lastEmittedKey && reg.lastEmittedKey !== sig) {
        emitPidashAfkState(pi, state);
      }
      reg.lastEmittedKey = sig;

      if (hasPendingRevocation && live) {
        const localStillActive = Boolean(live.local);
        markRevocationDelivered(pi, key);
        log.info("afk_return_revocation_injected", { sessionKey: key });
        return {
          message: {
            customType: "afk-return-revocation",
            content: buildAfkReturnRevocationNotice({ localStillActive }),
            display: false,
          },
        };
      }
      return;
    }

    setSlot("afk", renderAfkBadge(ctx, state.afkScope), ctx);
    reg.badgeShown = true;
    syncAskUserActiveTool(pi, true);
    if (reg.lastEmittedKey !== sig) {
      emitPidashAfkState(pi, state);
      reg.lastEmittedKey = sig;
    }

    const markReminderInjected = (): void => {
      if (state.afkScope === "local" && live?.local) {
        live.local.reminderInjected = true;
      } else if (state.afkScope === "local" && readInheritedLocalAfk()) {
        const target = live ?? (() => {
          const map = getOrCreateAfkMap();
          let created = map.get(key);
          if (!created) {
            created = {};
            map.set(key, created);
          }
          return created;
        })();
        target.inheritedLocalReminderInjected = true;
      } else if (live?.global) {
        live.global.reminderInjected = true;
      }
    };

    // Avoid duplicating prompts/afk.md on the exact turn `/afk` itself expands.
    const prompt = typeof (event as any)?.prompt === "string" ? (event as any).prompt : "";
    const isAfkExpansionTurn = prompt.includes("I am AFK.") && prompt.includes("Do not call `ask_user`");

    if (hasPendingRevocation && live) {
      const localStillActive = Boolean(live.local);
      markRevocationDelivered(pi, key);
      markReminderInjected();
      log.info("afk_return_revocation_injected", { sessionKey: key, newAfkActive: true, localStillActive });
      const revocationText = buildAfkReturnRevocationNotice({ localStillActive });
      const content = isAfkExpansionTurn
        ? revocationText
        : `${revocationText}\n\n${buildAfkBeforeAgentStartReminder(state)}`;
      return {
        message: {
          customType: isAfkExpansionTurn ? "afk-return-revocation" : "afk-active-reminder",
          content,
          display: false,
        },
      };
    }

    if (isAfkExpansionTurn) {
      markReminderInjected();
      return;
    }

    // Inject the hidden policy reminder once per AFK period so repeated automated
    // cron/COMS/async turns do not accumulate duplicate copies in session context.
    if (state.reminderInjected) {
      return;
    }

    markReminderInjected();
    log.debug("afk_reminder_injected", { reason: state.afkReason ?? null, scope: state.afkScope ?? null });
    return {
      message: {
        customType: "afk-active-reminder",
        content: buildAfkBeforeAgentStartReminder(state),
        display: false,
      },
    };
  });

  pi.on("session_start", (event: any, ctx) => {
    reg.ctx = ctx;
    ensureGlobalWatcher();
    const key = resolveBridgeSessionKey(ctx);
    const reason = event?.reason ?? "unknown";
    if (reason === "reload" || reason === "startup" || reason === "unknown") {
      reconcilePersistedScopedEpisode(ctx, key, true);
      const state = getAfkState(ctx);
      reg.lastEmittedKey = stateSignature(state);
      syncAskUserActiveTool(pi, state.afkActive);
      if (state.afkActive) {
        setSlot("afk", renderAfkBadge(ctx, state.afkScope), ctx);
        reg.badgeShown = true;
        emitPidashAfkState(pi, state);
      }
      return;
    }
    if (reason === "new" || reason === "resume" || reason === "fork") {
      // Clear only session-local AFK; never clear shared global presence on session switches.
      const wasActive = deactivateAfk(pi, ctx, `session_${reason}`, { clearGlobal: false });
      reconcilePersistedScopedEpisode(ctx, key, true);
      if (!wasActive) {
        const after = getAfkState(ctx);
        reg.lastEmittedKey = stateSignature(after);
        syncAskUserActiveTool(pi, after.afkActive);
        if (after.afkActive) {
          setSlot("afk", renderAfkBadge(ctx, after.afkScope), ctx);
          reg.badgeShown = true;
        } else {
          clearSlot("afk", ctx);
          reg.badgeShown = false;
        }
        emitPidashAfkState(pi, after);
      }
    }
  });

  pi.on("session_tree", (_event: any, ctx) => {
    const key = resolveBridgeSessionKey(ctx ?? reg.ctx);
    persistedEpisodeCheckedSessions.delete(key);
  });

  pi.on("session_shutdown", (event: any, ctx) => {
    const key = resolveBridgeSessionKey(ctx);
    disposeSessionTimers(key);
    persistedEpisodeCheckedSessions.delete(key);
    // Always unregister and tear down watcher (including on reload) so old module instances
    // never retain stale ctx/pi references or leak FSWatchers.
    registeredSessions.delete(reg);
    afkDisabledAskUserPis.delete(pi);
    reg.ctx = null;
    reg.isAgentRunning = false;
    if (registeredSessions.size === 0) {
      closeGlobalWatcher();
    }
    if (event?.reason === "reload") return;
    // Clear only session-local AFK; never end global AFK for sibling unattended sessions.
    deactivateAfk(pi, ctx, `shutdown_${event?.reason ?? "unknown"}`, { clearGlobal: false });
  });

  pi.events?.on?.("pidash:request-afk-state", () => {
    if (reg.ctx && !isLiveExtensionCtx(reg.ctx)) return;
    const state = getAfkState(reg.ctx);
    reg.lastEmittedKey = stateSignature(state);
    emitPidashAfkState(pi, state);
  });

  pi.events?.on?.("pidash:set-afk", (data: any) => {
    if (!reg.ctx || !isLiveExtensionCtx(reg.ctx)) return;
    const action = data?.action;
    const eventAt = typeof data?.eventAt === "number" && Number.isFinite(data.eventAt) ? data.eventAt : undefined;
    if (action === "on") {
      const currentGlobal = readFreshGlobalPresence();
      if (eventAt !== undefined) {
        // Authoritative global presence was already written by the caller (e.g. Discord).
        // Never overwrite `~/.pi/afk.json` — only adopt this exact episode if it has not been
        // superseded by a newer toggle, otherwise reconcile to whatever is now current.
        if (currentGlobal?.away === true && currentGlobal.activatedAt === eventAt) {
          const key = resolveBridgeSessionKey(reg.ctx);
          const existing = getExistingAfkMap()?.get(key);
          if (existing?.local && existing.local.activatedAt <= eventAt) {
            clearLocalAfkEntry(existing);
            pruneSessionEntryIfEmpty(key);
          }
        }
        syncRegisteredSessionsWithGlobal();
        return;
      }
      if (currentGlobal?.away === true) {
        const key = resolveBridgeSessionKey(reg.ctx);
        const existing = getExistingAfkMap()?.get(key);
        if (existing?.local) {
          clearLocalAfkEntry(existing);
          pruneSessionEntryIfEmpty(key);
        }
        syncRegisteredSessionsWithGlobal();
        return;
      }
      activateAfk(pi, reg.ctx, "manual", undefined, { scope: "global" });
      return;
    }
    if (action === "off") {
      if (eventAt !== undefined) {
        // Authoritative global clear was already written by the caller (e.g. Discord).
        // Never clear a newer global AFK episode (or newer local AFK) if this message arrived late.
        const currentGlobal = readFreshGlobalPresence();
        const supersededByNewerGlobal = currentGlobal?.away === true && (currentGlobal.activatedAt ?? 0) >= eventAt;
        if (!supersededByNewerGlobal) {
          const key = resolveBridgeSessionKey(reg.ctx);
          const existing = getExistingAfkMap()?.get(key);
          if (existing?.local && existing.local.activatedAt <= eventAt) {
            deactivateAfk(pi, reg.ctx, "discord_afk_off", { clearGlobal: false });
          }
        }
        syncRegisteredSessionsWithGlobal();
        return;
      }
      const changed = deactivateAfk(pi, reg.ctx, "discord_afk_off", { clearGlobal: true });
      if (!changed) {
        syncRegisteredSessionsWithGlobal();
      }
    }
  });
}
