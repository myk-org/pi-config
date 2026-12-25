/**
 * Earlier auto-compaction (issue #1486).
 *
 * Pi compacts when the context reaches `contextWindow - compaction.reserveTokens`, also between
 * the turns of a long run. With a 1M window that limit is far too late: every turn pays again for
 * the whole context. This raises the reserve Pi reads, so its own check fires at the lower of
 * `auto_compact_threshold_tokens` and `auto_compact_threshold_pct`. Pi's settings files stay
 * untouched, and `compaction.enabled: false` still turns compaction off.
 */

import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { getSetting } from "./project-settings.js";

const log = createLogger("orchestrator");

/**
 * No configured limit goes below this. The prompt, the tools, the summary and the recent messages
 * survive a compaction, so a lower limit would compact again on every turn.
 */
export const MIN_COMPACT_LIMIT_TOKENS = 100_000;

const ORIGINAL = Symbol.for("pi-config.autoCompact.originalReserveTokens");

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
 * Make Pi's own compaction check use the configured limit. The class is a parameter, because the
 * status bar and COMS peers load this file, and importing Pi adds its signal handlers to them.
 */
export function registerAutoCompact(settingsManager: typeof SettingsManager): void {
  const proto = settingsManager.prototype as any;
  // A reload runs this again: always wrap Pi's function, never an earlier wrapper.
  const original = proto[ORIGINAL] ?? proto.getCompactionReserveTokens;
  if (typeof original !== "function") {
    log.warn("auto_compact_unavailable", { reason: "Pi has no getCompactionReserveTokens" });
    return;
  }
  proto[ORIGINAL] = original;
  proto.getCompactionReserveTokens = function (model?: CompactModel): number {
    const piReserve = original.call(this, model);
    try {
      return resolveReserveTokens(process.cwd(), model, piReserve);
    } catch (error) {
      log.warn("auto_compact_limit_failed", { error: String(error) });
      return piReserve;
    }
  };
  log.debug("auto_compact_registered");
}
