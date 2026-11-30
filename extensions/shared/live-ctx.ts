/**
 * Probe whether a captured extension ctx is still usable.
 *
 * After session replacement or /reload, pi marks the old ctx inactive.
 * Property getters such as `mode` call assertActive() and throw
 * uncaughtException if a surviving setInterval/setTimeout reads them.
 */

import { createLogger } from "./logger.js";

const log = createLogger("live-ctx");

const BROWSER_DISPATCH = Symbol.for("pi-config.browserDispatchCtx");

/** Tag the ctx pidash hands a browser-dispatched command. Tag the COPY, never the live ctx. */
export function markBrowserDispatch(ctx: unknown): void {
  if (ctx && typeof ctx === "object") (ctx as Record<symbol, unknown>)[BROWSER_DISPATCH] = true;
  log.debug("browser dispatch context marked", { tagged: Boolean(ctx && typeof ctx === "object") });
}

/** True when this command came from the pidash browser — a surface where no terminal overlay,
 *  and no keypress on it, is reachable. Callers render text instead of opening one. */
export function isBrowserDispatch(ctx: unknown): boolean {
  const browserDispatch = !!(ctx && typeof ctx === "object" && (ctx as Record<symbol, unknown>)[BROWSER_DISPATCH] === true);
  log.debug("browser dispatch context checked", { browserDispatch });
  return browserDispatch;
}

export function isLiveExtensionCtx(ctx: unknown): boolean {
  if (ctx == null || typeof ctx !== "object") return false;
  try {
    void (ctx as { mode?: unknown }).mode;
    void (ctx as { hasUI?: unknown }).hasUI;
    return true;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    log.debug(`captured ctx is stale: ${msg}`);
    return false;
  }
}

/**
 * True when this process is a headless child session (either a subagent child or a
 * supervised COMS peer) rather than the user's own interactive orchestrator session.
 * Use this single helper wherever host-only daemons, background workers, peer lifecycle
 * mutations, or interactive UI prompts must be skipped or blocked.
 */
export function isHeadlessChildSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_SUBAGENT_CHILD === "1" || env.PI_COMS_SUPERVISED_PEER === "1";
}

/**
 * Return `true` only when `ctx` represents an interactive TUI session that can
 * safely display blocking UI prompts (`select`/`confirm`/`input`/`custom`) or
 * bridge them to PiDash/Discord.
 *
 * Pi 1.7.0 sets `ctx.hasUI = true` in `--mode rpc` (used by supervised COMS
 * peers and headless RPC clients), so `ctx.hasUI` alone is insufficient.
 * Fails closed for any explicit non-`"tui"` mode (`rpc`, `print`, `json`, `sdk`),
 * supervised COMS peers (`PI_COMS_SUPERVISED_PEER === "1"`), subagent children
 * (`PI_SUBAGENT_CHILD === "1"`), missing `hasUI`, or stale contexts.
 */
export function hasInteractiveTui(
  ctx: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isHeadlessChildSession(env)) {
    return false;
  }
  if (ctx == null || typeof ctx !== "object") return false;
  let hasUI: unknown;
  let mode: unknown;
  try {
    hasUI = (ctx as { hasUI?: unknown }).hasUI;
    mode = (ctx as { mode?: unknown }).mode;
  } catch {
    return false;
  }
  if (!hasUI) return false;
  return mode === undefined || mode === "tui";
}

/** Emit on an extension's event bus, tolerating a dead instance.
 *
 *  After /reload or a session replacement the captured `pi` rejects every emit (pi's
 *  assertActive), and an unguarded emit from a surviving setTimeout is an uncaughtException that
 *  exits the whole process. Returns false when the emit was skipped. */
export function emitIfLive(
  piRef: { events: { emit: (event: string, data: unknown) => void } } | null | undefined,
  event: string,
  data: unknown,
): boolean {
  const id = data && typeof data === "object" && "id" in (data as Record<string, unknown>)
    ? String((data as Record<string, unknown>).id)
    : undefined;
  if (!piRef?.events?.emit) {
    // Nothing was emitted: report the skip honestly instead of pretending success.
    log.warn("emit skipped: no live extension instance", { event, id });
    return false;
  }
  try {
    piRef.events.emit(event, data);
    return true;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    // A stale instance is expected after /reload — but the event (job completion/failure) is LOST,
    // so it is a warning with the job id, never a debug line.
    if (/stale after session replacement or reload|assertActive/i.test(msg)) {
      log.warn("emit skipped on a stale instance — event lost", { event, id, reason: msg.slice(0, 120) });
    } else {
      // A live listener threw: that is a defect in the receiver, not a reload artefact.
      log.error("emit failed on a live instance", { event, id, reason: msg.slice(0, 200) });
    }
    return false;
  }
}

/**
 * Pidash session_start: keep a live incoming ctx as lastCtx so reconnect
 * after /new|/resume still has a context. Stale incoming does not wipe previous.
 */
export function lastCtxAfterSessionStart<T>(previous: T | null, incoming: unknown): T | null {
  if (isLiveExtensionCtx(incoming)) {
    log.debug("session_start lastCtx: using live incoming ctx");
    return incoming as T;
  }
  log.debug("session_start lastCtx: incoming stale, keeping previous");
  return previous;
}

/** Safe ctxs for pidash session_start: never read properties on a stale incoming. */
export function resolveSessionStartCtx<T>(
  previous: T | null,
  incoming: unknown,
): { lastCtx: T | null; execCtx: T | null; switchCtx: T | null } {
  const lastCtx = lastCtxAfterSessionStart(previous, incoming);
  if (isLiveExtensionCtx(incoming)) {
    const live = incoming as T;
    log.debug("session_start: incoming ctx is live");
    return { lastCtx, execCtx: live, switchCtx: live };
  }
  const fallback = isLiveExtensionCtx(lastCtx) ? lastCtx : null;
  if (fallback) {
    log.debug("session_start: incoming stale, falling back to previous lastCtx");
  } else {
    log.debug("session_start: incoming stale and no live lastCtx");
  }
  return { lastCtx, execCtx: fallback, switchCtx: fallback };
}

/** First captured ctx that is still live; skips null and stale getters. */
export function firstLiveExtensionCtx<T>(...candidates: Array<T | null | undefined>): T | null {
  for (const c of candidates) {
    if (c == null) continue;
    if (isLiveExtensionCtx(c)) {
      log.debug("firstLiveExtensionCtx: selected live candidate");
      return c;
    }
  }
  log.debug("firstLiveExtensionCtx: no live candidate");
  return null;
}
