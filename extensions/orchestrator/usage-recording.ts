/**
 * Off-transcript session usage recording via Pi 1.8.0+ `pi.appendUsage()`.
 *
 * Accumulates per-(provider, model) token and cost totals for child runs (sync
 * subagents, async/cron/dream workers) and in-process background calls (advisor),
 * then appends `UsageEntry` records to the parent session. A child never reports
 * to the hub, so this is the only place where its cost is counted, also when it
 * keeps a session file of its own.
 */
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, UsageRecord } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";

const log = createLogger("usage-recording");

export type PiAppendUsageTarget =
  | (Pick<ExtensionAPI, "appendUsage"> & {
      events?: { emit?: (event: string, data?: unknown) => void };
    })
  | null
  | undefined;

export interface ModelUsageSummary {
  provider: string;
  model: string;
  usage: Usage;
}

interface RawCostLike {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  total?: unknown;
  totalFromProvider?: unknown;
}

interface RawUsageLike {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cacheWrite1h?: unknown;
  reasoning?: unknown;
  imageOutput?: unknown;
  totalTokens?: unknown;
  cost?: RawCostLike | null;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalFiniteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Normalize a raw provider usage payload into a valid Pi `Usage` object, or `null` if empty. */
export function normalizeUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as RawUsageLike;
  const input = finiteNonNegative(u.input);
  const output = finiteNonNegative(u.output);
  const cacheRead = finiteNonNegative(u.cacheRead);
  const cacheWrite = finiteNonNegative(u.cacheWrite);
  const cacheWrite1h = optionalFiniteNonNegative(u.cacheWrite1h);
  const reasoning = optionalFiniteNonNegative(u.reasoning);
  const imageOutput = optionalFiniteNonNegative(u.imageOutput);
  const derivedTotal = input + output + cacheRead + cacheWrite;
  const reportedTotal = finiteNonNegative(u.totalTokens);
  const totalTokens = reportedTotal > 0 ? reportedTotal : derivedTotal;

  const rawCost = u.cost && typeof u.cost === "object" ? u.cost : undefined;
  const costInput = finiteNonNegative(rawCost?.input);
  const costOutput = finiteNonNegative(rawCost?.output);
  const costCacheRead = finiteNonNegative(rawCost?.cacheRead);
  const costCacheWrite = finiteNonNegative(rawCost?.cacheWrite);
  const derivedCost = costInput + costOutput + costCacheRead + costCacheWrite;
  const hasReportedCost =
    typeof rawCost?.total === "number" && Number.isFinite(rawCost.total) && rawCost.total >= 0;
  const reportedCost = hasReportedCost ? (rawCost!.total as number) : 0;
  const totalFromProvider = rawCost?.totalFromProvider === true;
  // Preserve an authoritative provider-billed $0.00 (e.g. waived/free call) instead of
  // overwriting it with positive catalog component estimates.
  const costTotal = totalFromProvider && hasReportedCost
    ? reportedCost
    : reportedCost > 0
      ? reportedCost
      : derivedCost;

  if (totalTokens === 0 && costTotal === 0) return null;

  const cost: Usage["cost"] = {
    input: costInput,
    output: costOutput,
    cacheRead: costCacheRead,
    cacheWrite: costCacheWrite,
    total: costTotal,
    ...(totalFromProvider ? { totalFromProvider: true } : {}),
  };

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    totalTokens,
    cost,
  };
}

function normalizeLabel(value: unknown, fallback = "unknown"): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

interface AccumulatorBucket {
  provider: string;
  model: string;
  usage: Usage;
  providerCostSeen: boolean;
  nonProviderCostSeen: boolean;
}

export interface ModelUsageAccumulator {
  add(
    message: { provider?: unknown; model?: unknown; usage?: unknown } | null | undefined,
    fallback?: { provider?: unknown; model?: unknown },
  ): void;
  /** Adds what one event of a child's JSON stream cost: a turn, a tool, a compaction, or a usage entry. */
  addEvent(event: any, fallback?: { provider?: unknown; model?: unknown }): void;
  /** The next events come from another process, maybe with another model. */
  startAttempt(): void;
  toRecords(): ModelUsageSummary[];
}

/** Accumulate multi-turn assistant usage grouped by `(provider, model)` for accurate attribution. */
export function createModelUsageAccumulator(): ModelUsageAccumulator {
  const buckets = new Map<string, AccumulatorBucket>();
  /** The model of the last turn: a compaction and a tool do not name theirs. */
  let lastTurn: { provider?: unknown; model?: unknown } | undefined;

  return {
    addEvent(event, fallback) {
      if (event?.type === "message_end") {
        this.add(event.message, lastTurn ?? fallback);
        if (event.message?.role === "assistant" && event.message.model) lastTurn = event.message;
      } else if (event?.type === "compaction_end") this.add(event.result, lastTurn ?? fallback);
      else if (event?.type === "entry_appended" && event.entry?.type === "usage") this.add(event.entry, fallback);
    },

    add(message, fallback) {
      if (!message || typeof message !== "object") return;
      const usage = normalizeUsage(message.usage);
      if (!usage) return;

      const provider = normalizeLabel(message.provider, normalizeLabel(fallback?.provider));
      const model = normalizeLabel(message.model, normalizeLabel(fallback?.model));
      const key = `${provider}\0${model}`;
      const existing = buckets.get(key);
      const hasCost = usage.cost.total > 0;
      const fromProvider = usage.cost.totalFromProvider === true;

      if (!existing) {
        buckets.set(key, {
          provider,
          model,
          usage: { ...usage, cost: { ...usage.cost } },
          providerCostSeen: hasCost && fromProvider,
          nonProviderCostSeen: hasCost && !fromProvider,
        });
        return;
      }

      const acc = existing.usage;
      acc.input += usage.input;
      acc.output += usage.output;
      acc.cacheRead += usage.cacheRead;
      acc.cacheWrite += usage.cacheWrite;
      if (usage.cacheWrite1h !== undefined) {
        acc.cacheWrite1h = (acc.cacheWrite1h ?? 0) + usage.cacheWrite1h;
      }
      if (usage.reasoning !== undefined) {
        acc.reasoning = (acc.reasoning ?? 0) + usage.reasoning;
      }
      if (usage.imageOutput !== undefined) {
        acc.imageOutput = (acc.imageOutput ?? 0) + usage.imageOutput;
      }
      acc.totalTokens += usage.totalTokens;
      acc.cost.input += usage.cost.input;
      acc.cost.output += usage.cost.output;
      acc.cost.cacheRead += usage.cost.cacheRead;
      acc.cost.cacheWrite += usage.cost.cacheWrite;
      acc.cost.total += usage.cost.total;
      if (hasCost) {
        if (fromProvider) existing.providerCostSeen = true;
        else existing.nonProviderCostSeen = true;
      }
      if (existing.providerCostSeen && !existing.nonProviderCostSeen) {
        acc.cost.totalFromProvider = true;
      } else {
        delete acc.cost.totalFromProvider;
      }
    },

    startAttempt() {
      lastTurn = undefined;
    },

    toRecords() {
      return [...buckets.values()].map((b) => ({
        provider: b.provider,
        model: b.model,
        usage: { ...b.usage, cost: { ...b.usage.cost } },
      }));
    },
  };
}

/** Append one normalized usage record to Pi's session via `pi.appendUsage()`. */
export function appendSessionUsage(
  pi: PiAppendUsageTarget,
  record: {
    kind: string;
    provider?: unknown;
    model?: unknown;
    usage: unknown;
    note?: string;
  },
  opts?: { emitEvent?: boolean },
): boolean {
  const usage = normalizeUsage(record.usage);
  if (!usage) return false;

  const kind = normalizeLabel(record.kind, "extension");
  const provider = normalizeLabel(record.provider);
  const model = normalizeLabel(record.model);
  const note = typeof record.note === "string" && record.note.trim() ? record.note.trim() : undefined;

  if (!pi) return false;
  if (typeof pi.appendUsage !== "function") {
    log.warn("append_usage_unavailable", {
      kind,
      provider,
      model,
      totalTokens: usage.totalTokens,
      costTotal: usage.cost.total,
    });
    return false;
  }

  const payload: UsageRecord = {
    kind,
    provider,
    model,
    usage,
    ...(note ? { note } : {}),
  };

  try {
    pi.appendUsage(payload);
    if (opts?.emitEvent !== false) {
      try {
        pi.events?.emit?.("pidash:usage-recorded", {
          kind,
          provider,
          model,
          costTotal: usage.cost.total,
        });
      } catch {
        /* pidash listener unavailable */
      }
    }
    log.debug("append_usage_recorded", {
      kind,
      provider,
      model,
      totalTokens: usage.totalTokens,
      costTotal: usage.cost.total,
      ...(note ? { note } : {}),
    });
    return true;
  } catch (err) {
    log.warn("append_usage_failed", {
      kind,
      provider,
      model,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Append accumulated per-model usage records. */
export function appendModelUsageRecords(
  pi: PiAppendUsageTarget,
  records: readonly ModelUsageSummary[] | null | undefined,
  opts: { kind: string; note?: string },
): number {
  if (!Array.isArray(records) || records.length === 0) return 0;
  let appended = 0;
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    if (
      appendSessionUsage(
        pi,
        {
          kind: opts.kind,
          provider: rec.provider,
          model: rec.model,
          usage: rec.usage,
          note: opts.note,
        },
        { emitEvent: false },
      )
    ) {
      appended += 1;
    }
  }
  if (appended > 0) {
    try {
      pi?.events?.emit?.("pidash:usage-recorded", {
        kind: opts.kind,
        count: appended,
      });
    } catch {
      /* pidash listener unavailable */
    }
  }
  return appended;
}
