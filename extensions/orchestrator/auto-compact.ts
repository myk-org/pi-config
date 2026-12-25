/**
 * Earlier auto-compaction (issue #1486).
 *
 * Pi compacts when the context reaches `contextWindow - compaction.reserveTokens`, also between
 * the turns of a long run. With a 1M window that limit is far too late: every turn pays again for
 * the whole context. This raises the reserve Pi reads, so its own check fires at the lower of
 * `auto_compact_threshold_tokens` and `auto_compact_threshold_pct`. Pi's settings files stay
 * untouched, and `compaction.enabled: false` still turns compaction off.
 */

import type { ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { getSetting } from "./project-settings.js";

const log = createLogger("orchestrator");

/**
 * No configured limit goes below this. The prompt, the tools, the summary and the recent messages
 * survive a compaction, so a lower limit would compact again on every turn.
 */
export const MIN_COMPACT_LIMIT_TOKENS = 100_000;

const ORIGINAL = Symbol.for("pi-config.autoCompact.originalReserveTokens");
/** Set by `shared/host-pi.ts`: the class of the running Pi. */
const HOST_SETTINGS_MANAGER = Symbol.for("pi-config.hostSettingsManager");

type CompactModel = { contextWindow?: number; api?: string } | undefined;

/** Context size where compaction should start, or null when no limit is configured. */
export function resolveCompactLimit(cwd: string, contextWindow: number): number | null {
  const pct = Number(getSetting(cwd, "auto_compact_threshold_pct")) || 0;
  const tokens = Number(getSetting(cwd, "auto_compact_threshold_tokens")) || 0;
  const limits = [tokens, Math.floor((contextWindow * pct) / 100)].filter((limit) => limit > 0);
  return limits.length > 0 ? Math.max(MIN_COMPACT_LIMIT_TOKENS, Math.min(...limits)) : null;
}

/** The reserve Pi should use for `model`: never smaller than its own. */
export function resolveReserveTokens(cwd: string, model: CompactModel, piReserve: number): number {
  const contextWindow = model?.contextWindow ?? 0;
  // A virtual model is routed to a model with another window, so its own window says nothing.
  if (contextWindow <= 0 || model?.api === "pi-virtual") return piReserve;
  const limit = resolveCompactLimit(cwd, contextWindow);
  return limit === null ? piReserve : Math.max(piReserve, contextWindow - limit);
}

/**
 * Make Pi's own compaction check use the configured limit.
 *
 * Prebuilt extensions import their own copy of Pi, and a patch there never reaches the running
 * Pi, so `shared/host-pi.ts` publishes the right class. `imported` serves a source checkout, where
 * Pi loads this file itself. It is a parameter because the status bar and COMS peers load this
 * file, and importing Pi adds its signal handlers to them.
 */
export function registerAutoCompact(pi: ExtensionAPI, imported: typeof SettingsManager): void {
  const host = (globalThis as any)[HOST_SETTINGS_MANAGER] ?? imported;
  const proto = host.prototype as any;
  let cwd = process.cwd();
  // After a failed summary the context is still over the limit. Without this, every following turn
  // of the run would pay for one more failing summary.
  let failedInThisRun = false;
  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.sessionManager.getCwd();
    failedInThisRun = false;
  });
  pi.on("agent_start", () => {
    failedInThisRun = false;
  });
  pi.on("session_compact_failed", (event) => {
    if (event.reason === "threshold") failedInThisRun = true;
  });

  // A reload runs this again: always wrap Pi's function, never an earlier wrapper.
  const original = proto[ORIGINAL] ?? proto.getCompactionReserveTokens;
  proto[ORIGINAL] = original;
  proto.getCompactionReserveTokens = function (model?: CompactModel): number {
    const piReserve = original.call(this, model);
    if (failedInThisRun) return piReserve;
    try {
      return resolveReserveTokens(cwd, model, piReserve);
    } catch (error) {
      log.warn("auto_compact_limit_failed", { error: String(error) });
      return piReserve;
    }
  };
  log.debug("auto_compact_registered", { host: host !== imported });
}
