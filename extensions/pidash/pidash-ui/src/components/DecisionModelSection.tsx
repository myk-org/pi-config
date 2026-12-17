import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Cpu, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/CopyButton";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("DecisionModelSection");

export interface AdvisorPreGateStatsView {
  skippedClean: number;
  escalated: number;
  fallbacks: number;
  estimatedTokensSaved: number;
  lastAttribution: string | null;
  lastDecisionAt: string | null;
}

export interface AgentRouterStatsView {
  classifications: number;
  agreements: number;
  suggestions: number;
  fallbacks: number;
  lastSuggestedAgent: string | null;
  lastConfidence: number | null;
  lastAttribution: string | null;
  lastRoutedAt: string | null;
}

export interface DecisionModelMemoryTelemetryView {
  contradictionVerifications: number;
  contradictionsDetected: number;
  standingRejections: number;
  blockedInjectionWrites: number;
  skippedTrivialDreams: number;
  filteredNoiseProcedures: number;
  promotionClassifications: number;
}

export interface DecisionModelStatsView {
  calls: number;
  flagged: number;
  fallbacks: number;
  avgLatencyMs: number;
  totalLatencyMs: number;
  totalInputTokens: number;
  totalTokens: number;
  costUsd: number;
  lastError: string | null;
  lastUpdatedAt: string | null;
  advisorPreGate: AdvisorPreGateStatsView;
  agentRouter: AgentRouterStatsView;
  bashCalls: number;
  bashBlocks: number;
  bashFallbacks: number;
  injectionScans: number;
  injectionDetections: number;
  injectionFallbacks: number;
  memoryTelemetry?: DecisionModelMemoryTelemetryView;
}

export interface DecisionModelStatusData {
  cwd: string;
  enabled: boolean;
  configured: boolean;
  provider: string;
  modelId: string;
  timeoutMs: number;
  stats: DecisionModelStatsView;
  advisorPreGate?: AdvisorPreGateStatsView;
  agentRouter?: AgentRouterStatsView;
  memoryTelemetry?: DecisionModelMemoryTelemetryView;
}

export function formatDecisionModelCopyText(status: DecisionModelStatusData | null): string {
  if (!status) return "Decision Model status unavailable";
  return JSON.stringify(status, null, 2);
}

function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "$0.00";
  if (costUsd < 0.01) return `$${costUsd.toFixed(6)}`;
  return `$${costUsd.toFixed(4)}`;
}

function normalizeAdvisorPreGate(raw: unknown): AdvisorPreGateStatsView {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  return {
    skippedClean: num(r.skippedClean),
    escalated: num(r.escalated),
    fallbacks: num(r.fallbacks),
    estimatedTokensSaved: num(r.estimatedTokensSaved),
    lastAttribution: typeof r.lastAttribution === "string" && r.lastAttribution.trim() ? r.lastAttribution : null,
    lastDecisionAt: typeof r.lastDecisionAt === "string" && r.lastDecisionAt.trim() ? r.lastDecisionAt : null,
  };
}

function normalizeAgentRouter(raw: unknown): AgentRouterStatsView {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const conf =
    typeof r.lastConfidence === "number" && Number.isFinite(r.lastConfidence)
      ? Math.max(0, Math.min(1, r.lastConfidence))
      : null;
  return {
    classifications: num(r.classifications),
    agreements: num(r.agreements),
    suggestions: num(r.suggestions),
    fallbacks: num(r.fallbacks),
    lastSuggestedAgent:
      typeof r.lastSuggestedAgent === "string" && r.lastSuggestedAgent.trim() ? r.lastSuggestedAgent : null,
    lastConfidence: conf,
    lastAttribution: typeof r.lastAttribution === "string" && r.lastAttribution.trim() ? r.lastAttribution : null,
    lastRoutedAt: typeof r.lastRoutedAt === "string" && r.lastRoutedAt.trim() ? r.lastRoutedAt : null,
  };
}

function normalizeMemoryTelemetry(raw: unknown): DecisionModelMemoryTelemetryView {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const int = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  return {
    contradictionVerifications: int(r.contradictionVerifications),
    contradictionsDetected: int(r.contradictionsDetected),
    standingRejections: int(r.standingRejections),
    blockedInjectionWrites: int(r.blockedInjectionWrites),
    skippedTrivialDreams: int(r.skippedTrivialDreams),
    filteredNoiseProcedures: int(r.filteredNoiseProcedures),
    promotionClassifications: int(r.promotionClassifications),
  };
}

function normalizeStats(
  raw: unknown,
  topAdvisorPreGate?: unknown,
  topAgentRouter?: unknown,
  fallbackTelemetry?: unknown,
): DecisionModelStatsView {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    calls: Math.floor(num(r.calls)),
    flagged: Math.floor(num(r.flagged)),
    fallbacks: Math.floor(num(r.fallbacks)),
    avgLatencyMs: Math.round(num(r.avgLatencyMs) * 100) / 100,
    totalLatencyMs: num(r.totalLatencyMs),
    totalInputTokens: Math.floor(num(r.totalInputTokens)),
    totalTokens: Math.floor(num(r.totalTokens)),
    costUsd: num(r.costUsd),
    lastError: typeof r.lastError === "string" && r.lastError.trim() ? r.lastError : null,
    lastUpdatedAt: typeof r.lastUpdatedAt === "string" && r.lastUpdatedAt.trim() ? r.lastUpdatedAt : null,
    advisorPreGate: normalizeAdvisorPreGate(r.advisorPreGate ?? topAdvisorPreGate),
    agentRouter: normalizeAgentRouter(r.agentRouter ?? topAgentRouter),
    bashCalls: Math.floor(num(r.bashCalls)),
    bashBlocks: Math.floor(num(r.bashBlocks)),
    bashFallbacks: Math.floor(num(r.bashFallbacks)),
    injectionScans: Math.floor(num(r.injectionScans)),
    injectionDetections: Math.floor(num(r.injectionDetections)),
    injectionFallbacks: Math.floor(num(r.injectionFallbacks)),
    memoryTelemetry: normalizeMemoryTelemetry(r.memoryTelemetry ?? fallbackTelemetry),
  };
}

/**
 * Collapsible Decision Model status & live runtime counters card (#1857).
 * Collapsed by default, shows full untruncated config and counters when expanded,
 * and exposes a visible Copy button for the entire section.
 */
export function DecisionModelSection({
  activeCwd,
  statsRevision,
}: {
  activeCwd?: string | null;
  /** Changing signature derived from live WS session `decisionModelStats` updates to auto-refresh counters. */
  statsRevision?: string;
} = {}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<DecisionModelStatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchStatus = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const url =
        activeCwd && activeCwd.trim()
          ? `/api/decision-model?cwd=${encodeURIComponent(activeCwd.trim())}`
          : "/api/decision-model";
      const res = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const raw = (await res.json()) as Partial<DecisionModelStatusData> | null;
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (!raw || typeof raw !== "object" || typeof raw.enabled !== "boolean") {
        setStatus(null);
        return;
      }
      const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
      const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
      const stats = normalizeStats(
        raw.stats,
        raw.advisorPreGate,
        raw.agentRouter,
        (raw as Record<string, unknown>).memoryTelemetry,
      );
      setStatus({
        cwd: typeof raw.cwd === "string" ? raw.cwd : activeCwd ?? "",
        enabled: raw.enabled,
        configured: raw.configured === true || Boolean(provider && modelId),
        provider,
        modelId,
        timeoutMs:
          typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)
            ? raw.timeoutMs
            : 2500,
        stats,
        advisorPreGate: stats.advisorPreGate,
        agentRouter: stats.agentRouter,
        memoryTelemetry: stats.memoryTelemetry,
      });
    } catch (err) {
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      log.debug("failed to fetch /api/decision-model", { error: message });
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeCwd]);

  useEffect(() => {
    void fetchStatus();
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchStatus, statsRevision]);

  const badgeLabel = !status
    ? "…"
    : !status.enabled
      ? "off"
      : !status.configured
        ? "unconfigured"
        : `on (${status.stats.calls})`;

  const modelLabel =
    status?.provider && status?.modelId
      ? `${status.provider}/${status.modelId}`
      : status?.provider || status?.modelId || "(not configured)";

  return (
    <div className="border-t border-border mt-1" data-section="decision-model-status">
      <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-accent/30 min-w-0">
        <button
          type="button"
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left focus:outline-none focus:ring-1 focus:ring-primary rounded"
          aria-expanded={open}
          onClick={() => {
            setOpen((prev) => {
              const next = !prev;
              log.debug("decision model section toggled", { open: next });
              if (next) {
                void fetchStatus();
              }
              return next;
            });
          }}
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Cpu className="h-3 w-3 shrink-0" />
          <span className="truncate">Decision Model</span>
          <span
            className={cn(
              "ml-auto text-[10px] font-normal px-1.5 py-0.5 rounded border shrink-0",
              status?.enabled && status.configured
                ? "text-green-600 dark:text-green-400 border-green-500/30 bg-green-500/10"
                : status?.enabled
                  ? "text-amber-600 dark:text-amber-400 border-amber-500/30 bg-amber-500/10"
                  : "text-muted-foreground border-border bg-muted/40",
            )}
          >
            {badgeLabel}
          </span>
        </button>
        <CopyButton
          text={formatDecisionModelCopyText(status)}
          label="Copy"
          title="Copy Decision Model status JSON"
        />
      </div>

      {open && (
        <div
          className="px-3 pb-3 pt-1 space-y-2 text-[11px] bg-muted/10 min-w-0"
          data-decision-model-details="true"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">
              State:{" "}
              <span className="text-foreground font-medium">
                {status ? (status.enabled ? "Enabled" : "Disabled") : "Unknown"}
              </span>
              {status ? ` · Timeout: ${status.timeoutMs}ms` : ""}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
              onClick={() => void fetchStatus()}
              title="Refresh Decision Model status"
            >
              <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
              <span>Refresh</span>
            </button>
          </div>

          {error && (
            <div className="text-[10px] text-red-400 break-all whitespace-pre-wrap">
              Failed to load Decision Model status: {error}
            </div>
          )}

          {status && (
            <div className="space-y-1.5 text-[10px] text-muted-foreground">
              <div className="break-all whitespace-pre-wrap">
                Model: <span className="font-mono text-foreground">{modelLabel}</span>
              </div>
              <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                <div>
                  Calls: <span className="font-mono text-foreground">{status.stats.calls}</span>
                </div>
                <div>
                  Flagged: <span className="font-mono text-foreground">{status.stats.flagged}</span>
                </div>
                <div>
                  Fallbacks: <span className="font-mono text-foreground">{status.stats.fallbacks}</span>
                </div>
                <div>
                  Avg Latency: <span className="font-mono text-foreground">{status.stats.avgLatencyMs}ms</span>
                </div>
                <div>
                  Input Tokens: <span className="font-mono text-foreground">{status.stats.totalInputTokens}</span>
                </div>
                <div>
                  Cost: <span className="font-mono text-foreground">{formatCostUsd(status.stats.costUsd)}</span>
                </div>
              </div>
              <div
                className="border-t border-border/60 pt-1.5 space-y-1"
                data-decision-model-security-counters="true"
              >
                <div className="font-semibold text-foreground/80">Security Stage B &amp; Prompt Injection</div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <div>
                    Bash Stage B:{" "}
                    <span className="font-mono text-foreground">{status.stats.bashCalls}</span>
                  </div>
                  <div>
                    Bash Blocked:{" "}
                    <span className="font-mono text-foreground">{status.stats.bashBlocks}</span>
                  </div>
                  <div>
                    Bash Fallbacks:{" "}
                    <span className="font-mono text-foreground">{status.stats.bashFallbacks}</span>
                  </div>
                  <div>
                    Injection Scans:{" "}
                    <span className="font-mono text-foreground">{status.stats.injectionScans}</span>
                  </div>
                  <div>
                    Injections Detected:{" "}
                    <span className="font-mono text-foreground">{status.stats.injectionDetections}</span>
                  </div>
                  <div>
                    Injection Fallbacks:{" "}
                    <span className="font-mono text-foreground">{status.stats.injectionFallbacks}</span>
                  </div>
                </div>
              </div>
              {status.stats.memoryTelemetry && (
                <div className="pt-1 border-t border-border/60 space-y-1" data-decision-model-memory-telemetry="true">
                  <div className="font-medium text-foreground">Memory / Dream / Skill Decisions</div>
                  <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                    <div>
                      Contradictions Checked:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.contradictionVerifications}
                      </span>
                      {status.stats.memoryTelemetry.contradictionsDetected > 0
                        ? ` (${status.stats.memoryTelemetry.contradictionsDetected} found)`
                        : ""}
                    </div>
                    <div>
                      Blocked Injections:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.blockedInjectionWrites}
                      </span>
                    </div>
                    <div>
                      Skipped Dreams:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.skippedTrivialDreams}
                      </span>
                    </div>
                    <div>
                      Filtered Procedures:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.filteredNoiseProcedures}
                      </span>
                    </div>
                    <div>
                      Standing Rejected:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.standingRejections}
                      </span>
                    </div>
                    <div>
                      Promotions Classified:{" "}
                      <span className="font-mono text-foreground">
                        {status.stats.memoryTelemetry.promotionClassifications}
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {status.stats.lastError && (
                <div className="text-red-400 break-all whitespace-pre-wrap">
                  Last Error: <span className="font-mono">{status.stats.lastError}</span>
                </div>
              )}
              {status.stats.lastUpdatedAt && (
                <div className="break-all whitespace-pre-wrap">
                  Updated: <span className="font-mono text-foreground">{status.stats.lastUpdatedAt}</span>
                </div>
              )}

              <div
                className="pt-1.5 border-t border-border/60 space-y-1"
                data-decision-model-advisor-pregate="true"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">Advisor Pre-Gate</span>
                  <CopyButton
                    text={JSON.stringify(status.stats.advisorPreGate, null, 2)}
                    label="Copy"
                    title="Copy Advisor Pre-Gate telemetry JSON"
                  />
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <div>
                    Skipped Clean:{" "}
                    <span className="font-mono text-foreground">{status.stats.advisorPreGate.skippedClean}</span>
                  </div>
                  <div>
                    Escalated:{" "}
                    <span className="font-mono text-foreground">{status.stats.advisorPreGate.escalated}</span>
                  </div>
                  <div>
                    Fallbacks:{" "}
                    <span className="font-mono text-foreground">{status.stats.advisorPreGate.fallbacks}</span>
                  </div>
                  <div>
                    Est. Tokens Saved:{" "}
                    <span className="font-mono text-foreground">
                      {status.stats.advisorPreGate.estimatedTokensSaved}
                    </span>
                  </div>
                </div>
                {status.stats.advisorPreGate.lastAttribution && (
                  <div className="break-all whitespace-pre-wrap">
                    Last Verdict:{" "}
                    <span className="font-mono text-foreground">
                      {status.stats.advisorPreGate.lastAttribution}
                    </span>
                  </div>
                )}
                {status.stats.advisorPreGate.lastDecisionAt && (
                  <div className="break-all whitespace-pre-wrap">
                    Last Pre-Gate:{" "}
                    <span className="font-mono text-foreground">
                      {status.stats.advisorPreGate.lastDecisionAt}
                    </span>
                  </div>
                )}
              </div>

              <div
                className="pt-1.5 border-t border-border/60 space-y-1"
                data-decision-model-agent-router="true"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">Agent Router</span>
                  <CopyButton
                    text={JSON.stringify(status.stats.agentRouter, null, 2)}
                    label="Copy"
                    title="Copy Agent Router telemetry JSON"
                  />
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <div>
                    Classified:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.classifications}</span>
                  </div>
                  <div>
                    Agreements:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.agreements}</span>
                  </div>
                  <div>
                    Suggestions:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.suggestions}</span>
                  </div>
                  <div>
                    Fallbacks:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.fallbacks}</span>
                  </div>
                </div>
                {status.stats.agentRouter.lastSuggestedAgent && (
                  <div className="break-all whitespace-pre-wrap">
                    Last Agent:{" "}
                    <span className="font-mono text-foreground">
                      {status.stats.agentRouter.lastSuggestedAgent}
                      {status.stats.agentRouter.lastConfidence !== null
                        ? ` (${Math.round(status.stats.agentRouter.lastConfidence * 100)}%)`
                        : ""}
                    </span>
                  </div>
                )}
                {status.stats.agentRouter.lastAttribution && (
                  <div className="break-all whitespace-pre-wrap">
                    Last Route:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.lastAttribution}</span>
                  </div>
                )}
                {status.stats.agentRouter.lastRoutedAt && (
                  <div className="break-all whitespace-pre-wrap">
                    Last Routed:{" "}
                    <span className="font-mono text-foreground">{status.stats.agentRouter.lastRoutedAt}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
