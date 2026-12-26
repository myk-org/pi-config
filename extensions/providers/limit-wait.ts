/** Waits until a plan's usage limit has reset and then lets the session continue its work. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SLOTS } from "../orchestrator/status-bar.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("providers");

const MINUTE_MS = 60_000;
/** The provider's clock and ours can differ a little. */
export const RESET_MARGIN_MS = MINUTE_MS;
/** A long timer would also stand still while the computer sleeps. */
const CHECK_MS = 30_000;
const MAX_BACKOFF_MS = 4 * 60 * MINUTE_MS;

export const LIMIT_RESUME_TYPE = "limit-resume";
const RESUME_TEXT = "The usage limit of the model has reset. Continue with the work that it interrupted.";

/** When to try again. `failures` counts the attempts in a row that ended at the limit, so that a wrong time cannot cause many requests. */
export function nextAttemptAt(resets: Array<number | undefined>, failures: number, now: number): number {
  const backoff = (minutes: number) => now + Math.min(minutes * MINUTE_MS * 2 ** failures, MAX_BACKOFF_MS);
  const known = resets.filter((at): at is number => at !== undefined && at > now);
  return known.length > 0 ? Math.max(Math.min(...known) + RESET_MARGIN_MS, backoff(2)) : backoff(30);
}

/** `15:05`, with the day when it is not today. */
export function clockTime(at: number, now: number): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return new Date(at).toLocaleString(undefined, { ...(sameDay ? {} : { weekday: "short" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

export function createLimitWait(pi: ExtensionAPI, isWanted: (cwd: string) => boolean, now: () => number) {
  let waiting: { at: number; ctx: ExtensionContext; timer: NodeJS.Timeout } | undefined;

  const cancel = (): void => {
    if (!waiting) return;
    clearInterval(waiting.timer);
    if (isLiveExtensionCtx(waiting.ctx) && waiting.ctx.hasUI) waiting.ctx.ui.setStatus(SLOTS.limitWait, undefined);
    waiting = undefined;
  };

  const check = (): void => {
    if (!waiting || now() < waiting.at) return;
    const { ctx } = waiting;
    if (!isLiveExtensionCtx(ctx)) return cancel();
    // Something else runs, such as a compaction.
    if (!ctx.isIdle()) return;
    cancel();
    if (!isWanted(ctx.cwd)) return;
    log.info("limit_wait_over");
    pi.sendMessage({ customType: LIMIT_RESUME_TYPE, content: RESUME_TEXT, display: true }, { triggerTurn: true });
  };

  return {
    get at(): number | undefined {
      return waiting?.at;
    },
    start(ctx: ExtensionContext, at: number): void {
      cancel();
      waiting = { at, ctx, timer: setInterval(check, CHECK_MS) };
      waiting.timer.unref();
      log.info("limit_wait_started", { at: new Date(at).toISOString() });
      if (ctx.hasUI) ctx.ui.setStatus(SLOTS.limitWait, ctx.ui.theme.fg("warning", `⏸ continues ${clockTime(at, now())}`));
    },
    cancel,
  };
}
