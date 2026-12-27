/**
 * Shared cumulative session usage & cost scanner (TUI footer + PiDash parity).
 *
 * Pure zero-dependency helper imported by:
 * - `extensions/orchestrator/status-bar.ts` (TUI footer `$X.XXX` & tooltip)
 * - `extensions/pidash/pidash.ts` (live `sessionCostUsd` & `sessionUsageTotals` emission)
 * - `scripts/pidash-session-state.ts` (daemon session projection validation)
 * - `extensions/pidash/pidash-ui/` (InfoBar & SessionSidebar formatting)
 */

import type { SessionUsageTotals, TokenUsage } from "./types.ts";

export type { SessionUsageTotals, TokenUsage };
export type UsageTotals = SessionUsageTotals;

export interface SessionUsageScanResult {
  usageTotals: SessionUsageTotals;
  latestCacheHitRate: number | undefined;
  latestTokens: TokenUsage | undefined;
}

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  main: "Main model",
  subagent: "Agents",
  compaction: "Compaction",
  cron: "Cron jobs",
  dream: "Dreaming",
  advisor: "Advisor",
  decision: "Decisions",
  tool: "Tools",
  other: "Other",
};
const sourceOf = (kind: unknown): string => (typeof kind === "string" && Object.prototype.hasOwnProperty.call(SOURCE_LABELS, kind) ? kind : "other");

function addUsage(totals: SessionUsageTotals, usage: any, source: string): void {
  if (!usage || typeof usage !== "object") return;
  if (typeof usage.input === "number" && Number.isFinite(usage.input)) totals.input += usage.input;
  if (typeof usage.output === "number" && Number.isFinite(usage.output)) totals.output += usage.output;
  if (typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead)) totals.cacheRead += usage.cacheRead;
  if (typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)) totals.cacheWrite += usage.cacheWrite;
  const cost = typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total) ? usage.cost.total : 0;
  totals.cost += cost;
  if (!cost && ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some((tokens) => tokens > 0)) return;
  const bySource = (totals.costBySource ??= {});
  bySource[source] = (bySource[source] ?? 0) + cost;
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
  let latestTokens: TokenUsage | undefined;
  if (!Array.isArray(entries)) return { usageTotals, latestCacheHitRate, latestTokens };

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "usage" && entry.usage) {
      addUsage(usageTotals, entry.usage, sourceOf(entry.kind));
    } else if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const u = entry.message.usage;
      addUsage(usageTotals, u, "main");
      const normalized = normalizeTokenUsage(u);
      if (normalized) latestTokens = normalized;
      const latestPromptTokens = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      latestCacheHitRate =
        latestPromptTokens > 0 ? ((u.cacheRead || 0) / latestPromptTokens) * 100 : undefined;
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      addUsage(usageTotals, entry.message.usage, "tool");
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(usageTotals, entry.usage, "compaction");
    }
  }
  return { usageTotals, latestCacheHitRate, latestTokens };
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
    a.cost === b.cost &&
    // Another branch can have the same total, and a free source does not change it.
    Object.keys(SOURCE_LABELS).every((source) => a.costBySource?.[source] === b.costBySource?.[source])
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

/** Validate a `TokenUsage` snapshot from wire payloads or session entries (#1981). */
export function normalizeTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const input = normalizeSessionCostUsd(r.input);
  const output = normalizeSessionCostUsd(r.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = normalizeSessionCostUsd(r.cacheRead);
  const cacheWrite = normalizeSessionCostUsd(r.cacheWrite);
  const totalTokens = normalizeSessionCostUsd(r.totalTokens);
  const reasoning = normalizeSessionCostUsd(r.reasoning);
  if (r.cacheRead != null && cacheRead === undefined) return undefined;
  if (r.cacheWrite != null && cacheWrite === undefined) return undefined;
  if (r.totalTokens != null && totalTokens === undefined) return undefined;
  if (r.reasoning != null && reasoning === undefined) return undefined;
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

export function tokenUsageEqual(
  a: TokenUsage | null | undefined,
  b: TokenUsage | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.totalTokens === b.totalTokens &&
    a.reasoning === b.reasoning
  );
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
  const costBySource = normalizeCostBySource(r.costBySource);
  return { input, output, cacheRead, cacheWrite, cost, ...(costBySource ? { costBySource } : {}) };
}

function normalizeCostBySource(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const valid = Object.entries(raw).filter(([source, cost]) => Object.prototype.hasOwnProperty.call(SOURCE_LABELS, source) && normalizeSessionCostUsd(cost) !== undefined);
  return valid.length > 0 ? Object.fromEntries(valid) : undefined;
}

/** The cost of each source, the highest first. Empty when only the main model was used: then the total says it all. */
export function costSplit(totals: SessionUsageTotals | undefined): Array<{ label: string; cost: string }> {
  const sources = Object.entries(totals?.costBySource ?? {});
  if (sources.length === 0 || (sources.length === 1 && sources[0]![0] === "main")) return [];
  return sources
    .sort(([, a], [, b]) => b - a)
    .map(([source, cost]) => ({ label: SOURCE_LABELS[source]!, cost: formatSessionCostUsd(cost) }));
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
  const split = costSplit(totals).map(({ label, cost }) => `\n${label}: ${cost}`).join("");
  return `Session cost: ${costStr} · Tokens: ${parts.join(" · ")}${split}`;
}
