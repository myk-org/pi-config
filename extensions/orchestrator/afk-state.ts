/**
 * Shared global & session-local AFK mode state + Auto-AFK prompt inactivity timer (#1540, #1784).
 *
 * Semantics:
 * - Bare `/afk` and Auto-AFK (`auto_afk_minutes`, `global_only: true`) write presence-only
 *   metadata to `~/.pi/afk.json` (`PI_AFK_FILE` override for tests). Other sessions sync
 *   immediately via `~/.pi/` directory watch + `statSync` freshness checks.
 * - `/afk <extra msg>` sets global presence AND keeps `<extra msg>` strictly scoped to the
 *   originating session (never persisted to `~/.pi/afk.json` or broadcast to other sessions).
 * - `/afk --local [msg]` sets session-local AFK (`afkScope: "local"`) without touching
 *   `~/.pi/afk.json`, stripping `--local` via input transform before `prompts/afk.md` expansion.
 * - Any real human input (never synthetic extension/COMS/cron/async/reload, never `/afk ...`,
 *   never supervised headless peer RPC input) in any interactive session immediately clears
 *   global presence (`away: false`), revoking global AFK & any AFK-conditioned permissions
 *   across all sessions while leaving `--local` sessions untouched until messaged directly.
 *
 * Safety invariant: Auto-AFK ALWAYS discards/denies timed-out prompts and fails closed on
 * subsequent approval prompts while AFK — never auto-approving gated or destructive actions.
 * Global away presence NEVER authorizes merges, releases, or other elevated actions.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  GLOBAL_AFK_SCHEMA_VERSION,
  parseManualAfkCommand,
  readGlobalAfkPresence,
  resolveGlobalAfkFilePath,
  statGlobalAfkFingerprint,
  writeGlobalAfkPresence,
  type AfkReason,
  type AfkScope,
  type GlobalAfkPresence,
  type ParsedManualAfkCommand,
} from "../shared/afk-presence.js";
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

const AFK_STATE_SYMBOL = Symbol.for("pi-config.afkState");

export interface SessionAfkState {
  afkActive: boolean;
  afkReason?: AfkReason;
  afkScope?: AfkScope;
  afkActivatedAt?: number;
  /** Auto-AFK timeout minutes that triggered this AFK session, when `afkReason === "auto"`. */
  timeoutMinutes?: number;
  /** True once the hidden AFK policy reminder has been injected for the current AFK period. */
  reminderInjected?: boolean;
}

export interface ActivateAfkOptions {
  scope?: AfkScope;
}

export interface DeactivateAfkOptions {
  /** Override whether global `~/.pi/afk.json` presence should also be cleared. */
  clearGlobal?: boolean;
}

export interface AutoAfkTimerHandle {
  readonly active: boolean;
  readonly minutes: number;
  /** Footer hint suffix (`" · auto-AFK in Xm"`) while running, or `""` when disabled/cancelled. */
  readonly suffix: string;
  /** Reset (re-arm) the countdown on user keypress so an active user is never timed out while still catching a later walk-away. */
  reset(): boolean;
  /** Cancel the timer permanently on prompt resolution/dismissal; returns `true` if a running timer was cancelled. */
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
  };
  global?: {
    activatedAt: number;
    reminderInjected: boolean;
    hadActiveGlobalAfk: boolean;
  };
  pendingGlobalReturnNotice?: boolean;
}

interface RegisteredAfkSession {
  pi: ExtensionAPI;
  ctx: any;
  lastEmittedKey: string;
  badgeShown: boolean;
}

interface GlobalPresenceCache {
  initialized: boolean;
  filePath: string;
  fingerprint: string | null;
  presence: GlobalAfkPresence | null;
}

const activeAutoAfkTimers = new Map<string, Set<() => void>>();
const registeredSessions = new Set<RegisteredAfkSession>();

let globalCache: GlobalPresenceCache = {
  initialized: false,
  filePath: "",
  fingerprint: null,
  presence: null,
};
let lastWrittenActivatedAt = 0;
let globalWatcher: fs.FSWatcher | null = null;
let watchedDir: string | null = null;

function isSupervisedOrSubagentEnv(): boolean {
  return process.env.PI_COMS_SUPERVISED_PEER === "1" || process.env.PI_SUBAGENT_CHILD === "1";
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
  if (!entry.local && !entry.global && !entry.pendingGlobalReturnNotice) {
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
 * its effective `SessionAfkState` (local AFK takes precedence over global presence).
 */
function resolveSessionState(
  key: string,
  options?: { markReturnNoticeOnGlobalClear?: boolean },
): SessionAfkState {
  const presence = readFreshGlobalPresence();
  const map = getExistingAfkMap();
  const entry = map?.get(key);

  if (entry?.local) {
    return {
      afkActive: true,
      afkReason: entry.local.reason,
      afkScope: "local",
      afkActivatedAt: entry.local.activatedAt,
      reminderInjected: entry.local.reminderInjected,
    };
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
    live.pendingGlobalReturnNotice = false;
    return {
      afkActive: true,
      afkReason: presence.reason ?? "manual",
      afkScope: "global",
      ...(presence.activatedAt !== undefined ? { afkActivatedAt: presence.activatedAt } : {}),
      ...(presence.reason === "auto" && presence.timeoutMinutes ? { timeoutMinutes: presence.timeoutMinutes } : {}),
      reminderInjected: live.global.reminderInjected,
    };
  }

  // Global presence is not away — detect away -> returned transition for revocation notice.
  if (entry?.global?.hadActiveGlobalAfk) {
    entry.global = undefined;
    if (options?.markReturnNoticeOnGlobalClear !== false) {
      entry.pendingGlobalReturnNotice = true;
    }
    pruneSessionEntryIfEmpty(key);
  }

  return { afkActive: false };
}

function syncRegisteredSessionsWithGlobal(excludeSessionKey?: string): void {
  for (const reg of registeredSessions) {
    if (!reg.ctx) continue;
    const key = resolveBridgeSessionKey(reg.ctx);
    if (excludeSessionKey && key === excludeSessionKey) continue;

    const state = resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
    const sig = stateSignature(state);
    if (sig === reg.lastEmittedKey) continue;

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
  for (const reg of registeredSessions) {
    if (reg.pi === pi || (reg.ctx && resolveBridgeSessionKey(reg.ctx) === resolveBridgeSessionKey(ctx))) {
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
  entry.pendingGlobalReturnNotice = false;

  if (scope === "local") {
    entry.local = {
      reason,
      activatedAt: now,
      reminderInjected: false,
    };
    const next: SessionAfkState = {
      afkActive: true,
      afkReason: reason,
      afkScope: "local",
      afkActivatedAt: now,
      reminderInjected: false,
    };
    setSlot("afk", renderAfkBadge(ctx, "local"), ctx);
    emitPidashAfkState(pi, next);
    updateRegisteredSessionCache(pi, ctx, next);
    log.info("afk_activated", {
      sessionKey: key,
      reason,
      scope: "local",
      timeoutMinutes: null,
    });
    return { ...next };
  }

  // Global AFK: clear any prior session-local override so global return clears this session too.
  entry.local = undefined;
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
  };
  writeGlobalAfkPresence(payload);
  readFreshGlobalPresence();
  ensureGlobalWatcher();

  entry.global = {
    activatedAt: now,
    reminderInjected: false,
    hadActiveGlobalAfk: true,
  };

  const next: SessionAfkState = {
    afkActive: true,
    afkReason: reason,
    afkScope: "global",
    afkActivatedAt: now,
    reminderInjected: false,
    ...(payload.timeoutMinutes !== undefined ? { timeoutMinutes: payload.timeoutMinutes } : {}),
  };
  setSlot("afk", renderAfkBadge(ctx, "global"), ctx);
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

/** Deactivate AFK mode for `ctx`'s session (and clear global presence when appropriate), update footer, and notify PiDash. */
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
  const previousLocalReason = entry?.local?.reason ?? null;
  const presence = readFreshGlobalPresence();
  const globalAway = presence?.away === true;
  const previousGlobalReason = globalAway ? (presence?.reason ?? "manual") : null;

  let shouldClearGlobal = false;
  if (!isSupervisedOrSubagentEnv() && globalAway) {
    if (options?.clearGlobal === false) {
      shouldClearGlobal = false;
    } else if (options?.clearGlobal === true) {
      shouldClearGlobal = true;
    } else if (trigger.startsWith("shutdown_")) {
      // Only clear global presence on exit if THIS session originated it.
      shouldClearGlobal = presence?.sourceSessionKey === key && presence?.sourcePid === process.pid;
    } else {
      shouldClearGlobal = true;
    }
  }

  if (trigger === "user_input" && entry?.pendingGlobalReturnNotice) {
    entry.pendingGlobalReturnNotice = false;
    pruneSessionEntryIfEmpty(key);
  }

  if (!hadLocal && !shouldClearGlobal) {
    // Even if we didn't clear global presence (e.g., supervised peer shutdown), clean up
    // this session's local tracking entry if it was tracking global state.
    if (entry?.global && trigger.startsWith("shutdown_")) {
      entry.global = undefined;
      entry.pendingGlobalReturnNotice = false;
      pruneSessionEntryIfEmpty(key);
    }
    return false;
  }

  if (entry) {
    entry.local = undefined;
    if (shouldClearGlobal || trigger === "user_input" || trigger.startsWith("shutdown_")) {
      entry.global = undefined;
      entry.pendingGlobalReturnNotice = false;
    }
    pruneSessionEntryIfEmpty(key);
  }

  if (shouldClearGlobal) {
    writeGlobalAfkPresence({ version: GLOBAL_AFK_SCHEMA_VERSION, away: false });
    readFreshGlobalPresence();
  }

  const afterState = resolveSessionState(key, { markReturnNoticeOnGlobalClear: false });
  if (afterState.afkActive) {
    setSlot("afk", renderAfkBadge(ctx, afterState.afkScope), ctx);
  } else {
    clearSlot("afk", ctx);
  }
  emitPidashAfkState(pi, afterState);
  updateRegisteredSessionCache(pi, ctx, afterState);

  if (shouldClearGlobal) {
    syncRegisteredSessionsWithGlobal(key);
  }

  log.info("afk_deactivated", {
    sessionKey: key,
    trigger,
    clearedLocal: hadLocal,
    clearedGlobal: shouldClearGlobal,
    previousReason: previousLocalReason ?? previousGlobalReason,
  });
  return true;
}

/** Clear AFK state and pending prompt timers for one session key (tests / teardown). */
export function resetAfkState(sessionKey?: string): void {
  const key = normalizeBridgeSessionKey(sessionKey);
  disposeSessionTimers(key);
  const map = getExistingAfkMap();
  if (!map) return;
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
  registeredSessions.clear();
  globalCache = {
    initialized: false,
    filePath: "",
    fingerprint: null,
    presence: null,
  };
  lastWrittenActivatedAt = 0;
  delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
}

/**
 * Start a single-shot Auto-AFK inactivity timer for an open interactive prompt.
 *
 * Returns an inert handle when `auto_afk_minutes === 0` (default) or already aborted.
 * Always `.unref?.()`'d and guaranteed to clear on `cancel()`, `dispose()`, `signal` abort,
 * or that session's `session_shutdown`. Call `reset()` on user keypresses to restart the
 * countdown for the full configured window.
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

  const arm = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    timer = setTimeout(() => {
      if (!cleanup()) return;
      log.info("auto_afk_prompt_timer_fired", { sessionKey, minutes });
      onTimeout(minutes);
    }, delayMs);
    timer.unref?.();
  };

  registerSessionTimer(sessionKey, dispose);
  signal?.addEventListener("abort", onAbort, { once: true });
  arm();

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
      arm();
      log.debug("auto_afk_prompt_timer_reset", { sessionKey, minutes });
      return true;
    },
    cancel: (): boolean => {
      const wasActive = cleanup();
      if (wasActive) {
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

export function buildAfkReturnRevocationNotice(): string {
  return (
    "[AFK mode ended — user has returned]\n" +
    "Global AFK presence was cleared by real user activity in an interactive session.\n" +
    "- Any AFK-only instructions or elevated permissions granted via `/afk` (such as unattended merges) are immediately revoked.\n" +
    "- Resume normal interactive approval rules and present any deferred questions or decisions."
  );
}

function isAutomatedNonHumanInput(event: any, ctx: any): boolean {
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  const hasImages = Array.isArray(event?.images) && event.images.length > 0;

  if (event?.source === "extension") {
    const sessionKey = resolveBridgeSessionKey(ctx);
    const isHumanRelayed = text
      ? hasHumanRelayedPrompt(text, sessionKey)
      : hasImages && consumeHumanRelayedImagePrompt(sessionKey);
    return !isHumanRelayed;
  }

  // Supervised headless peers (pi --mode rpc, PI_COMS_SUPERVISED_PEER=1), subagent children,
  // and non-UI RPC sessions never treat automated stdin/RPC prompts as interactive human return.
  if (isSupervisedOrSubagentEnv()) return true;
  if (event?.source === "rpc" && ctx?.hasUI === false) return true;
  if (ctx?.hasUI === false) return true;

  return false;
}

/** Register shared AFK lifecycle hooks (manual `/afk` + `--local`, global presence watch, auto-exit on real user return, reminder/revocation injection, PiDash sync). */
export function registerAfkState(pi: ExtensionAPI): void {
  const reg: RegisteredAfkSession = {
    pi,
    ctx: null,
    lastEmittedKey: "",
    badgeShown: false,
  };
  registeredSessions.add(reg);
  ensureGlobalWatcher();

  pi.on("input", (event, ctx) => {
    reg.ctx = ctx;
    ensureGlobalWatcher();
    const text = typeof event?.text === "string" ? event.text.trim() : "";
    const hasImages = Array.isArray((event as any)?.images) && (event as any).images.length > 0;
    if (!text && !hasImages) return;

    // Automated extension inputs (COMS, async agent completions, cron, reload) and headless
    // supervised peer inputs must NEVER deactivate global AFK presence.
    if (isAutomatedNonHumanInput(event, ctx)) {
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
        activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
        return;
      }
    }

    if (isAfkActive(ctx)) {
      deactivateAfk(pi, ctx, "user_input");
    } else {
      // Clear any stale return revocation notice now that the user spoke directly here.
      const key = resolveBridgeSessionKey(ctx);
      const entry = getExistingAfkMap()?.get(key);
      if (entry?.pendingGlobalReturnNotice) {
        entry.pendingGlobalReturnNotice = false;
        pruneSessionEntryIfEmpty(key);
      }
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    reg.ctx = ctx;
    ensureGlobalWatcher();
    const key = resolveBridgeSessionKey(ctx);
    const state = resolveSessionState(key, { markReturnNoticeOnGlobalClear: true });
    const sig = stateSignature(state);

    if (!state.afkActive) {
      if (reg.badgeShown) {
        clearSlot("afk", ctx);
        reg.badgeShown = false;
      }
      if (reg.lastEmittedKey && reg.lastEmittedKey !== sig) {
        emitPidashAfkState(pi, state);
      }
      reg.lastEmittedKey = sig;

      const entry = getExistingAfkMap()?.get(key);
      if (entry?.pendingGlobalReturnNotice) {
        entry.pendingGlobalReturnNotice = false;
        pruneSessionEntryIfEmpty(key);
        log.info("afk_return_revocation_injected", { sessionKey: key });
        return {
          message: {
            customType: "afk-return-revocation",
            content: buildAfkReturnRevocationNotice(),
            display: false,
          },
        };
      }
      return;
    }

    setSlot("afk", renderAfkBadge(ctx, state.afkScope), ctx);
    reg.badgeShown = true;
    if (reg.lastEmittedKey !== sig) {
      emitPidashAfkState(pi, state);
      reg.lastEmittedKey = sig;
    }

    const live = getExistingAfkMap()?.get(key);
    const markReminderInjected = (): void => {
      if (!live) return;
      if (state.afkScope === "local" && live.local) {
        live.local.reminderInjected = true;
      } else if (live.global) {
        live.global.reminderInjected = true;
      }
    };

    // Avoid duplicating prompts/afk.md on the exact turn `/afk` itself expands.
    const prompt = typeof (event as any)?.prompt === "string" ? (event as any).prompt : "";
    if (prompt.includes("I am AFK.") && prompt.includes("Do not call `ask_user`")) {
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
    const reason = event?.reason ?? "unknown";
    if (reason === "reload" || reason === "startup" || reason === "unknown") {
      const state = getAfkState(ctx);
      reg.lastEmittedKey = stateSignature(state);
      if (state.afkActive) {
        setSlot("afk", renderAfkBadge(ctx, state.afkScope), ctx);
        reg.badgeShown = true;
        emitPidashAfkState(pi, state);
      }
      return;
    }
    if (reason === "new" || reason === "resume" || reason === "fork") {
      const wasActive = deactivateAfk(pi, ctx, `session_${reason}`);
      if (!wasActive) {
        const after = getAfkState(ctx);
        reg.lastEmittedKey = stateSignature(after);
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

  pi.on("session_shutdown", (event: any, ctx) => {
    disposeSessionTimers(resolveBridgeSessionKey(ctx));
    if (event?.reason === "reload") return;
    deactivateAfk(pi, ctx, `shutdown_${event?.reason ?? "unknown"}`);
    registeredSessions.delete(reg);
    if (registeredSessions.size === 0) {
      closeGlobalWatcher();
    }
  });

  pi.events?.on?.("pidash:request-afk-state", () => {
    const state = getAfkState(reg.ctx);
    reg.lastEmittedKey = stateSignature(state);
    emitPidashAfkState(pi, state);
  });
}
