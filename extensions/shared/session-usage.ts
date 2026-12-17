/**
 * Shared cumulative session usage & cost scanner (TUI footer + PiDash parity).
 *
 * Pure zero-dependency helper imported by:
 * - `extensions/orchestrator/status-bar.ts` (TUI footer `$X.XXX` & tooltip)
 * - `extensions/pidash/pidash.ts` (live `sessionCostUsd` & `sessionUsageTotals` emission)
 * - `scripts/pidash-session-state.ts` (daemon session projection validation)
 * - `extensions/pidash/pidash-ui/` (InfoBar & SessionSidebar formatting)
 */

import type { SessionUsageTotals } from "./types.ts";

export type { SessionUsageTotals };
export type UsageTotals = SessionUsageTotals;

export interface SessionUsageScanResult {
  usageTotals: SessionUsageTotals;
  latestCacheHitRate: number | undefined;
}

function addUsage(totals: SessionUsageTotals, usage: any): void {
  if (!usage || typeof usage !== "object") return;
  if (typeof usage.input === "number" && Number.isFinite(usage.input)) totals.input += usage.input;
  if (typeof usage.output === "number" && Number.isFinite(usage.output)) totals.output += usage.output;
  if (typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead)) totals.cacheRead += usage.cacheRead;
  if (typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)) totals.cacheWrite += usage.cacheWrite;
  if (typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total)) totals.cost += usage.cost.total;
}

/**
 * Scan Pi session entries to compute cumulative token and USD cost totals,
 * summing main assistant turns, `toolResult` usage, `compaction`/`branch_summary`
 * usage, and off-transcript `entry.type === "usage"` records (subagents, crons,
 * dreams, advisor, decision models).
 */
export function scanSessionUsage(entries: readonly any[]): SessionUsageScanResult {
  const usageTotals: SessionUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let latestCacheHitRate: number | undefined;
  if (!Array.isArray(entries)) return { usageTotals, latestCacheHitRate };

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "usage" && entry.usage) {
      addUsage(usageTotals, entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const u = entry.message.usage;
      addUsage(usageTotals, u);
      const latestPromptTokens = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      latestCacheHitRate =
        latestPromptTokens > 0 ? ((u.cacheRead || 0) / latestPromptTokens) * 100 : undefined;
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      addUsage(usageTotals, entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(usageTotals, entry.usage);
    }
  }
  return { usageTotals, latestCacheHitRate };
}

export function sessionUsageTotalsEqual(
  a: SessionUsageTotals | null | undefined,
  b: SessionUsageTotals,
): boolean {
  if (!a) return false;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.cost === b.cost
  );
}

export function hasAnySessionUsage(totals: SessionUsageTotals): boolean {
  return (
    totals.cost > 0 ||
    totals.input > 0 ||
    totals.output > 0 ||
    totals.cacheRead > 0 ||
    totals.cacheWrite > 0
  );
}

/** Validate a non-negative finite USD cost from wire payloads. */
export function normalizeSessionCostUsd(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

/** Validate a `SessionUsageTotals` object from wire payloads. */
export function normalizeSessionUsageTotals(raw: unknown): SessionUsageTotals | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const input = normalizeSessionCostUsd(r.input);
  const output = normalizeSessionCostUsd(r.output);
  const cacheRead = normalizeSessionCostUsd(r.cacheRead);
  const cacheWrite = normalizeSessionCostUsd(r.cacheWrite);
  const cost = normalizeSessionCostUsd(r.cost);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    cost === undefined
  ) {
    return undefined;
  }
  return { input, output, cacheRead, cacheWrite, cost };
}

/** Format cumulative session cost matching the TUI status footer (`$X.XXX`). */
export function formatSessionCostUsd(costUsd: number): string {
  const safe = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0;
  return `$${safe.toFixed(3)}`;
}

/** Build the hover tooltip text showing cumulative session cost and token totals. */
export function formatSessionCostTooltip(costUsd: number, totals?: SessionUsageTotals): string {
  const costStr = formatSessionCostUsd(costUsd);
  if (!totals) {
    return `Session cost: ${costStr} (cumulative across turns, tools, compaction, subagents, crons, advisor & decision models)`;
  }
  const parts = [
    `↑${totals.input.toLocaleString("en-US")} in`,
    `↓${totals.output.toLocaleString("en-US")} out`,
    `R${totals.cacheRead.toLocaleString("en-US")} cache read`,
    `W${totals.cacheWrite.toLocaleString("en-US")} cache write`,
  ];
  return `Session cost: ${costStr} · Tokens: ${parts.join(" · ")}`;
}
