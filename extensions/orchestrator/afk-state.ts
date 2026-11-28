/**
 * Shared per-session AFK mode state & Auto-AFK prompt inactivity timer (#1540).
 *
 * Activated either manually (`/afk`, preserving `prompts/afk.md` expansion) or
 * automatically when an interactive prompt (`ask_user` or a bridged prompt via
 * `ui-bridge.ts`) goes unanswered for `auto_afk_minutes` (> 0).
 *
 * Safety invariant: Auto-AFK ALWAYS discards/denies timed-out prompts and fails
 * closed on subsequent approval prompts while AFK — never auto-approving gated
 * or destructive actions. Automatically deactivates on the next real user input
 * (excluding `/afk` itself and automated COMS/async/cron follow-ups).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import {
  hasHumanRelayedPrompt,
  normalizeBridgeSessionKey,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { getSetting } from "./project-settings.js";
import { clearSlot, setSlot } from "./status-bar.js";

const log = createLogger("afk");

const AFK_STATE_SYMBOL = Symbol.for("pi-config.afkState");
const MANUAL_AFK_CMD_RE = /^\/afk(?:\s|$)/i;

export type AfkReason = "auto" | "manual";

export interface SessionAfkState {
  afkActive: boolean;
  afkReason?: AfkReason;
  afkActivatedAt?: number;
  /** Auto-AFK timeout minutes that triggered this AFK session, when `afkReason === "auto"`. */
  timeoutMinutes?: number;
}

export interface AutoAfkTimerHandle {
  readonly active: boolean;
  readonly minutes: number;
  /** Footer hint suffix (`" · auto-AFK in Xm"`) while running, or `""` when disabled/cancelled. */
  readonly suffix: string;
  /** Cancel the timer on user activity; returns `true` if a running timer was cancelled. */
  cancel(): boolean;
  /** Idempotent cleanup on dialog close/abort/shutdown. */
  dispose(): void;
}

const activeAutoAfkTimers = new Set<() => void>();

function getExistingAfkMap(): Map<string, SessionAfkState> | undefined {
  const value = (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  return value instanceof Map ? (value as Map<string, SessionAfkState>) : undefined;
}

function getOrCreateAfkMap(): Map<string, SessionAfkState> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[AFK_STATE_SYMBOL];
  if (!(map instanceof Map)) {
    map = new Map<string, SessionAfkState>();
    g[AFK_STATE_SYMBOL] = map;
  }
  return map as Map<string, SessionAfkState>;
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

/** Snapshot of AFK state for `ctx`'s session. */
export function getAfkState(ctx?: any): SessionAfkState {
  const key = resolveBridgeSessionKey(ctx);
  const state = getExistingAfkMap()?.get(key);
  return state?.afkActive ? { ...state } : { afkActive: false };
}

/** True when AFK mode is currently active for `ctx`'s session. */
export function isAfkActive(ctx?: any): boolean {
  return getAfkState(ctx).afkActive;
}

/** True when `text` invokes the `/afk` prompt command (with or without arguments). */
export function isManualAfkCommand(text: string): boolean {
  return MANUAL_AFK_CMD_RE.test(text.trim());
}

function renderAfkBadge(ctx: any): string {
  const fg = ctx?.ui?.theme?.fg;
  return typeof fg === "function" ? fg("warning", "AFK") : "AFK";
}

function emitPidashAfkState(pi: ExtensionAPI | undefined, state: SessionAfkState): void {
  try {
    pi?.events?.emit?.("pidash:afk-state", {
      afkActive: state.afkActive,
      afkReason: state.afkActive ? (state.afkReason ?? null) : null,
      afkActivatedAt: state.afkActive ? (state.afkActivatedAt ?? null) : null,
    });
  } catch (err: any) {
    log.debug("pidash_afk_state_emit_failed", { error: String(err?.message ?? err) });
  }
}

/** Activate AFK mode for `ctx`'s session, update TUI footer status, and notify PiDash. */
export function activateAfk(
  pi: ExtensionAPI | undefined,
  ctx: any,
  reason: AfkReason,
  timeoutMinutes?: number,
): SessionAfkState {
  const key = resolveBridgeSessionKey(ctx);
  const next: SessionAfkState = {
    afkActive: true,
    afkReason: reason,
    afkActivatedAt: Date.now(),
    ...(typeof timeoutMinutes === "number" && timeoutMinutes > 0 ? { timeoutMinutes } : {}),
  };
  getOrCreateAfkMap().set(key, next);
  setSlot("afk", renderAfkBadge(ctx), ctx);
  emitPidashAfkState(pi, next);
  log.info("afk_activated", {
    sessionKey: key,
    reason,
    timeoutMinutes: next.timeoutMinutes ?? null,
  });
  return { ...next };
}

/** Deactivate AFK mode for `ctx`'s session, clear TUI footer status, and notify PiDash. */
export function deactivateAfk(
  pi: ExtensionAPI | undefined,
  ctx: any,
  trigger: string,
): boolean {
  const key = resolveBridgeSessionKey(ctx);
  const map = getExistingAfkMap();
  const prev = map?.get(key);
  if (!prev?.afkActive) return false;

  map!.delete(key);
  if (map!.size === 0) {
    delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  }
  clearSlot("afk", ctx);
  emitPidashAfkState(pi, { afkActive: false });
  log.info("afk_deactivated", {
    sessionKey: key,
    trigger,
    previousReason: prev.afkReason ?? null,
  });
  return true;
}

/** Clear AFK state for one session key (tests / teardown). */
export function resetAfkState(sessionKey?: string): void {
  const key = normalizeBridgeSessionKey(sessionKey);
  const map = getExistingAfkMap();
  if (!map) return;
  map.delete(key);
  if (map.size === 0) {
    delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
  }
}

/** Clear all AFK state and dispose any pending prompt timers (tests / teardown). */
export function resetAllAfkStates(): void {
  for (const dispose of [...activeAutoAfkTimers]) {
    dispose();
  }
  delete (globalThis as Record<symbol, unknown>)[AFK_STATE_SYMBOL];
}

/**
 * Start a single-shot Auto-AFK inactivity timer for an open interactive prompt.
 *
 * Returns an inert handle when `auto_afk_minutes === 0` (default) or already aborted.
 * Always `.unref?.()`'d and guaranteed to clear on `cancel()`, `dispose()`, `signal` abort,
 * or `session_shutdown`.
 */
export function startAutoAfkTimer(
  cwd: string | undefined,
  onTimeout: (minutes: number) => void,
  signal?: AbortSignal,
): AutoAfkTimerHandle {
  const minutes = getAutoAfkMinutes(cwd);
  if (minutes <= 0 || signal?.aborted) {
    return {
      active: false,
      minutes: 0,
      suffix: "",
      cancel: () => false,
      dispose: () => {},
    };
  }

  let active = true;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = (): boolean => {
    if (!active) return false;
    active = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    activeAutoAfkTimers.delete(dispose);
    signal?.removeEventListener("abort", onAbort);
    return true;
  };

  const dispose = (): void => {
    cleanup();
  };

  const onAbort = (): void => {
    cleanup();
  };

  activeAutoAfkTimers.add(dispose);
  signal?.addEventListener("abort", onAbort, { once: true });

  const delayMs = minutes * 60_000;
  timer = setTimeout(() => {
    if (!cleanup()) return;
    log.info("auto_afk_prompt_timer_fired", { minutes });
    onTimeout(minutes);
  }, delayMs);
  timer.unref?.();

  log.debug("auto_afk_prompt_timer_started", { minutes, delayMs });

  return {
    get active(): boolean {
      return active;
    },
    minutes,
    get suffix(): string {
      return active ? ` · auto-AFK in ${minutes}m` : "";
    },
    cancel: (): boolean => {
      const wasActive = cleanup();
      if (wasActive) {
        log.debug("auto_afk_prompt_timer_cancelled", { minutes });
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
  "- Never bypass approval gates or run destructive or externally visible actions unattended " +
  "(such as releases, publishing, merging, pushing to protected branches, or filing issues). " +
  "Defer that gated step and continue any independent work.\n" +
  "- List this deferred question/decision (and any other deferred items) for when the user returns.";

export function buildAfkAskUserTimeoutMessage(question: string, minutes: number): string {
  const unit = minutes === 1 ? "minute" : "minutes";
  return (
    `Auto-AFK triggered: no user response after ${minutes} ${unit}. ` +
    `The question ("${question}") was safely discarded (no option was selected) and session AFK mode is now active.\n\n` +
    `${AFK_POLICY_LINES}`
  );
}

export function buildAfkAskUserSkippedMessage(question: string, state: SessionAfkState): string {
  const origin =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `auto-AFK after ${state.timeoutMinutes}m inactivity`
      : state.afkReason === "manual"
        ? "/afk"
        : "active session AFK";
  return (
    `AFK mode is active (${origin}) — ask_user was not displayed to the user. ` +
    `Defer this question ("${question}") until the user returns.\n\n` +
    `${AFK_POLICY_LINES}`
  );
}

export function buildAfkDeferredApprovalNote(state: SessionAfkState): string {
  const prefix =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `Auto-AFK triggered after ${state.timeoutMinutes}m with no response: this approval prompt was safely denied (never auto-approved) and session AFK mode is now active.`
      : "AFK mode is active: this approval prompt was safely denied without blocking (never auto-approved).";
  return `${prefix}\n\n${AFK_POLICY_LINES}`;
}

export function buildAfkBeforeAgentStartReminder(state: SessionAfkState): string {
  const origin =
    state.afkReason === "auto" && state.timeoutMinutes
      ? `auto-AFK after ${state.timeoutMinutes}m prompt inactivity`
      : state.afkReason === "manual"
        ? "/afk"
        : "active";
  return (
    `[AFK mode active (${origin})]\n` +
    "The user is currently AFK. Keep going with independent work:\n" +
    `${AFK_POLICY_LINES}`
  );
}

/** Register shared AFK lifecycle hooks (manual `/afk`, auto-exit on real user return, reminder injection, PiDash sync). */
export function registerAfkState(pi: ExtensionAPI): void {
  let lastCtx: any = null;

  pi.on("input", (event, ctx) => {
    lastCtx = ctx;
    const text = typeof event?.text === "string" ? event.text.trim() : "";
    const hasImages = Array.isArray((event as any)?.images) && (event as any).images.length > 0;
    if (!text && !hasImages) return;

    // Automated extension inputs (COMS, async agent completions, cron, reload) must NEVER
    // deactivate AFK mode. Human-relayed browser/Discord/PiDiff prompts are marked explicitly
    // via `markHumanRelayedPrompt` before `pi.sendUserMessage`.
    if (event?.source === "extension") {
      if (!hasHumanRelayedPrompt(text, resolveBridgeSessionKey(ctx))) {
        log.debug("afk_input_ignored_synthetic_extension", { chars: text.length });
        return;
      }
    }

    if (text && isManualAfkCommand(text)) {
      activateAfk(pi, ctx, "manual");
      return;
    }

    if (isAfkActive(ctx)) {
      deactivateAfk(pi, ctx, "user_input");
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    lastCtx = ctx;
    const state = getAfkState(ctx);
    if (!state.afkActive) return;

    setSlot("afk", renderAfkBadge(ctx), ctx);

    // Avoid duplicating prompts/afk.md on the exact turn `/afk` itself expands.
    const prompt = typeof (event as any)?.prompt === "string" ? (event as any).prompt : "";
    if (prompt.includes("I am AFK.") && prompt.includes("Do not call `ask_user`")) {
      return;
    }

    log.debug("afk_reminder_injected", { reason: state.afkReason ?? null });
    return {
      message: {
        customType: "afk-active-reminder",
        content: buildAfkBeforeAgentStartReminder(state),
        display: false,
      },
    };
  });

  pi.on("session_start", (event: any, ctx) => {
    lastCtx = ctx;
    const reason = event?.reason ?? "unknown";
    if (reason === "reload") {
      const state = getAfkState(ctx);
      if (state.afkActive) {
        setSlot("afk", renderAfkBadge(ctx), ctx);
        emitPidashAfkState(pi, state);
      }
      return;
    }
    if (reason === "new" || reason === "resume" || reason === "fork") {
      const wasActive = deactivateAfk(pi, ctx, `session_${reason}`);
      if (!wasActive) {
        clearSlot("afk", ctx);
        emitPidashAfkState(pi, { afkActive: false });
      }
    }
  });

  pi.on("session_shutdown", (event: any, ctx) => {
    for (const dispose of [...activeAutoAfkTimers]) {
      dispose();
    }
    if (event?.reason === "reload") return;
    deactivateAfk(pi, ctx, `shutdown_${event?.reason ?? "unknown"}`);
  });

  pi.events?.on?.("pidash:request-afk-state", () => {
    emitPidashAfkState(pi, getAfkState(lastCtx));
  });
}
