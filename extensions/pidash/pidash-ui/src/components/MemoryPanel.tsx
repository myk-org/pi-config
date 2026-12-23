import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Sparkles, X, Zap } from "lucide-react";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";
import { CopyButton } from "@/components/CopyButton";
import type { MemoryStatus, PendingOptimizationItem } from "@/types";

const log = createLogger("MemoryPanel");
const DREAM_RESULT_TIMEOUT_MS = 15_000;

interface Props {
  sendCmd: (command: string, extra?: Record<string, unknown>) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  notify?: (msg: string, level?: string) => void;
}

/** #968 E / #1481 — memory status: usage, topics, situation report with Refresh, Dream, and Copy buttons. */
export function MemoryPanel({ sendCmd, onMessage, notify }: Props) {
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [reportOpen, setReportOpen] = useState(true);
  const [optimizeOpen, setOptimizeOpen] = useState(false);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [lintOpen, setLintOpen] = useState(false);
  const [decisionOpen, setDecisionOpen] = useState(false);
  const pendingDreamReqRef = useRef<string | null>(null);
  const dreamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearDreamTimer = () => {
    if (dreamTimerRef.current) {
      clearTimeout(dreamTimerRef.current);
      dreamTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearDreamTimer();
    pendingDreamReqRef.current = null;
    setDreaming(false);
    sendCmd("memory-status");
    const unsub = onMessage((ev: any) => {
      if (ev.type === "memory-status") {
        setRefreshing(false);
        setStatus(ev as MemoryStatus);
      }
      if (ev.type === "memory-dream-result") {
        if (ev.requestId && pendingDreamReqRef.current !== ev.requestId) return;
        clearDreamTimer();
        pendingDreamReqRef.current = null;
        setDreaming(false);
        if (ev.ok) {
          notify?.(ev.message || "Started background memory dreaming");
          sendCmd("memory-status");
        } else {
          notify?.(ev.message || ev.error || "Memory dreaming failed", "error");
        }
      }
      if (ev.type === "memory-optimize-dismiss-result") {
        setDismissingId(null);
        if (Array.isArray(ev.pendingOptimizations)) {
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  pendingOptimizations: ev.pendingOptimizations as PendingOptimizationItem[],
                  pendingOptimizationCount:
                    typeof ev.pendingOptimizationCount === "number"
                      ? ev.pendingOptimizationCount
                      : ev.pendingOptimizations.length,
                }
              : prev,
          );
        }
        if (ev.ok) {
          notify?.(ev.message || "Dismissed efficiency finding");
        } else {
          notify?.(ev.message || "Failed to dismiss efficiency finding", "error");
        }
      }
      if (ev.type === "memory-optimizations-changed" && Array.isArray(ev.pendingOptimizations)) {
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                pendingOptimizations: ev.pendingOptimizations as PendingOptimizationItem[],
                pendingOptimizationCount:
                  typeof ev.pendingOptimizationCount === "number"
                    ? ev.pendingOptimizationCount
                    : ev.pendingOptimizations.length,
              }
            : prev,
        );
      }
    });
    return () => {
      clearDreamTimer();
      pendingDreamReqRef.current = null;
      unsub();
    };
  }, [sendCmd, onMessage, notify]);

  const refresh = () => {
    setRefreshing(true);
    log.debug("memory_status_refresh");
    sendCmd("memory-status");
  };

  const triggerDream = () => {
    if (dreaming) return;
    const requestId = `dream-${Date.now()}`;
    pendingDreamReqRef.current = requestId;
    setDreaming(true);
    clearDreamTimer();
    dreamTimerRef.current = setTimeout(() => {
      if (pendingDreamReqRef.current !== requestId) return;
      dreamTimerRef.current = null;
      pendingDreamReqRef.current = null;
      setDreaming(false);
      log.warn("memory_dream_timeout", { requestId });
      notify?.("Memory dreaming timed out — no response from session.", "error");
    }, DREAM_RESULT_TIMEOUT_MS);
    log.debug("memory_dream_trigger", { requestId });
    sendCmd("memory-dream", { requestId });
  };

  const topicsCopyText = useMemo(() => {
    if (!status?.topics?.length) return "";
    return status.topics
      .map((t) => `${t.name} — ${t.entryCount} entries (hotness ${t.hotness})`)
      .join("\n");
  }, [status?.topics]);

  const lintCopyText = useMemo(() => {
    const lines: string[] = [];
    if (status?.lint) {
      const l = status.lint;
      lines.push(
        `Last lint: ${l.lastRunAt}`,
        `Checked: ${l.totalInput}, Kept: ${l.kept}, Expired: ${l.expired}, Stale: ${l.stale}, Deduped: ${l.deduped}`,
      );
    }
    if (status?.provenance) {
      const p = status.provenance;
      lines.push(
        `Verified quotes: ${p.verifiedQuotes}, Unverified quotes: ${p.unverifiedQuotes}, With session: ${p.withSourceSession}`,
      );
    }
    return lines.join("\n");
  }, [status?.lint, status?.provenance]);

  const pendingOptimizations = useMemo(
    () => (Array.isArray(status?.pendingOptimizations) ? status.pendingOptimizations : []),
    [status?.pendingOptimizations],
  );
  const pendingOptimizationCount =
    typeof status?.pendingOptimizationCount === "number"
      ? status.pendingOptimizationCount
      : pendingOptimizations.length;

  const optimizationsCopyText = useMemo(() => {
    if (pendingOptimizations.length === 0) return "";
    return pendingOptimizations
      .map((item) => {
        const lines = [`[${item.id}] ${item.text}`];
        if (item.targetFile) lines.push(`target_file: ${item.targetFile}`);
        if (item.measuredWaste) lines.push(`measured_waste: ${item.measuredWaste}`);
        if (item.evidenceCount !== null && item.evidenceCount !== undefined) {
          lines.push(`evidence_count: ${item.evidenceCount}`);
        }
        if (item.suggestion) lines.push(`suggestion: ${item.suggestion}`);
        lines.push(`reason: ${item.reason}`);
        if (item.created) lines.push(`created: ${item.created}`);
        return lines.join("\n");
      })
      .join("\n\n");
  }, [pendingOptimizations]);

  const runOptimize = () => {
    log.debug("memory_optimize_run", { count: pendingOptimizationCount });
    sendCmd("memory-optimize-run");
    notify?.("Sent /optimize to session");
  };

  const dismissOptimization = (id: string) => {
    if (dismissingId) return;
    setDismissingId(id);
    const requestId = `opt-dismiss-${Date.now()}`;
    log.debug("memory_optimize_dismiss", { id, requestId });
    sendCmd("memory-optimize-dismiss", { id, requestId });
  };

  const decisionCopyText = useMemo(() => {
    const dm = status?.decisionModel;
    if (!dm) return "";
    const t = dm.telemetry;
    const lines = [
      `Decision Model: ${dm.enabled ? "enabled" : "disabled"}${dm.provider && dm.modelId ? ` (${dm.provider}/${dm.modelId})` : ""}`,
    ];
    if (t) {
      lines.push(
        `Contradiction verifications: ${t.contradictionVerifications} (detected: ${t.contradictionsDetected})`,
        `Blocked injection writes: ${t.blockedInjectionWrites}`,
        `Standing rejections: ${t.standingRejections}`,
        `Skipped trivial dreams: ${t.skippedTrivialDreams}`,
        `Filtered noise procedures: ${t.filteredNoiseProcedures}`,
        `Promotion classifications: ${t.promotionClassifications}`,
      );
    }
    return lines.join("\n");
  }, [status?.decisionModel]);

  const header = (
    <div className="flex items-center justify-between gap-2 flex-wrap">
      <span className="text-xs font-semibold text-foreground">Memory</span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-accent/40 text-foreground hover:bg-accent disabled:opacity-50"
          onClick={triggerDream}
          disabled={dreaming}
          title="Run background memory consolidation (dream)"
        >
          <Sparkles className={cn("h-2.5 w-2.5", dreaming && "animate-pulse")} />
          <span>{dreaming ? "Dreaming…" : "Dream"}</span>
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted"
          onClick={refresh}
          title="Refresh memory status"
        >
          <RefreshCw className={cn("h-2.5 w-2.5", refreshing && "animate-spin")} />
          <span>Refresh</span>
        </button>
      </div>
    </div>
  );

  if (!status) {
    return (
      <div className="p-3 space-y-2 min-w-0">
        {header}
        <div className="text-xs text-muted-foreground py-4 text-center">Loading memory status…</div>
      </div>
    );
  }

  if (status.error) {
    return (
      <div className="p-3 space-y-2 min-w-0">
        {header}
        <div className="text-xs text-red-400 p-2 rounded bg-red-500/10 border border-red-500/30 space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="font-medium">Memory status failed</span>
            <CopyButton
              text={status.error}
              title="Copy memory error"
              onCopied={() => notify?.("Copied memory error")}
            />
          </div>
          <pre className="text-[10px] whitespace-pre-wrap break-words max-h-60 overflow-y-auto">{status.error}</pre>
        </div>
      </div>
    );
  }

  const pct = status.usagePct;
  return (
    <div className="p-3 space-y-3 min-w-0">
      {header}

      {pct !== null && (
        <div>
          <div className="flex justify-between text-[11px] text-muted-foreground mb-1">
            <span>Injection budget</span>
            <span>{pct}%</span>
          </div>
          <div className="h-1.5 rounded-full bg-muted overflow-hidden">
            <div
              className={cn(
                "h-full rounded-full transition-all",
                pct > 80 ? "bg-red-500" : pct > 60 ? "bg-orange-400" : "bg-green-500",
              )}
              style={{ width: `${Math.min(100, pct)}%` }}
            />
          </div>
        </div>
      )}

      <div className="min-w-0">
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="text-[11px] font-medium text-foreground">Topics ({status.topics.length})</span>
          {status.topics.length > 0 && (
            <CopyButton
              text={topicsCopyText}
              title="Copy topics list"
              onCopied={() => notify?.("Copied topics list")}
            />
          )}
        </div>
        {status.topics.length === 0 && <div className="text-xs text-muted-foreground">No topics</div>}
        <div className="space-y-1">
          {status.topics.map((t) => (
            <div key={t.name} className="flex items-center gap-2 p-1.5 rounded-md bg-card border border-border text-xs min-w-0">
              <span className="font-medium text-foreground flex-1 truncate">{t.name}</span>
              <span className="text-[10px] text-muted-foreground shrink-0">{t.entryCount} entries</span>
              <span className="text-[10px] text-primary shrink-0" title="hotness">
                🔥{t.hotness}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="min-w-0" data-section="memory-optimizations">
        <div className="flex items-center justify-between gap-2 mb-1">
          <button
            type="button"
            aria-expanded={optimizeOpen}
            onClick={() => setOptimizeOpen((v) => !v)}
            className="flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline min-w-0"
          >
            {optimizeOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
            <span className="truncate">Efficiency Findings</span>
            {pendingOptimizationCount > 0 && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded-full text-[10px] font-semibold bg-amber-500/20 text-amber-400 border border-amber-500/40 shrink-0"
                data-optimize-badge="true"
              >
                <Zap className="h-2.5 w-2.5" />
                <span>{pendingOptimizationCount}</span>
              </span>
            )}
          </button>
          <div className="flex items-center gap-1 shrink-0">
            {pendingOptimizationCount > 0 && (
              <button
                type="button"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-accent/40 text-foreground hover:bg-accent"
                onClick={runOptimize}
                title="Run /optimize in the active session"
              >
                <Zap className="h-2.5 w-2.5" />
                <span>Run /optimize</span>
              </button>
            )}
            <CopyButton
              text={optimizationsCopyText || "No pending efficiency findings."}
              title="Copy efficiency findings"
              onCopied={() => notify?.("Copied efficiency findings")}
            />
          </div>
        </div>
        {optimizeOpen && (
          <div className="space-y-1.5">
            {pendingOptimizations.length === 0 ? (
              <div className="text-[11px] text-muted-foreground p-2 rounded-md bg-card border border-border">
                No pending efficiency findings.
              </div>
            ) : (
              pendingOptimizations.map((item) => (
                <div
                  key={item.id}
                  className="p-2 rounded-md bg-card border border-border text-[11px] space-y-1 min-w-0"
                  data-optimize-item={item.id}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium text-foreground break-words">{item.text}</span>
                    <button
                      type="button"
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 shrink-0"
                      onClick={() => dismissOptimization(item.id)}
                      disabled={dismissingId === item.id}
                      title={`Dismiss finding ${item.id}`}
                    >
                      <X className="h-2.5 w-2.5" />
                      <span>Dismiss</span>
                    </button>
                  </div>
                  {item.targetFile && (
                    <div className="text-[10px] text-muted-foreground break-all">
                      Target: <span className="font-mono text-foreground">{item.targetFile}</span>
                    </div>
                  )}
                  {(item.measuredWaste || (item.evidenceCount !== null && item.evidenceCount !== undefined)) && (
                    <div className="text-[10px] text-amber-400 break-words">
                      {item.measuredWaste ? `Waste: ${item.measuredWaste}` : ""}
                      {item.measuredWaste && item.evidenceCount !== null && item.evidenceCount !== undefined ? " · " : ""}
                      {item.evidenceCount !== null && item.evidenceCount !== undefined ? `Evidence: ${item.evidenceCount}×` : ""}
                    </div>
                  )}
                  {item.suggestion && (
                    <div className="text-[10px] text-muted-foreground break-words">
                      Suggestion: {item.suggestion}
                    </div>
                  )}
                  <div className="text-[10px] text-muted-foreground break-words">
                    Reason: {item.reason}
                  </div>
                  <div className="text-[9px] text-muted-foreground font-mono">
                    {item.id}{item.created ? ` · ${item.created}` : ""}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {(status.lint || status.provenance) && (
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2 mb-1">
            <button
              type="button"
              aria-expanded={lintOpen}
              onClick={() => setLintOpen((v) => !v)}
              className="flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline min-w-0"
            >
              {lintOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span className="truncate">Lint &amp; Provenance</span>
            </button>
            {lintCopyText && (
              <CopyButton
                text={lintCopyText}
                title="Copy lint and provenance summary"
                onCopied={() => notify?.("Copied lint and provenance summary")}
              />
            )}
          </div>
          {lintOpen && (
            <div className="text-[10px] text-muted-foreground space-y-1 p-2 rounded-md bg-card border border-border">
              {status.lint ? (
                <>
                  <div>Last run: {status.lint.lastRunAt}</div>
                  <div>
                    Checked: {status.lint.totalInput} · Kept: {status.lint.kept} · Expired: {status.lint.expired} · Stale: {status.lint.stale} · Deduped: {status.lint.deduped}
                  </div>
                </>
              ) : (
                <div>Last lint: not yet run</div>
              )}
              {status.provenance && (
                <div>
                  Quotes — Verified: {status.provenance.verifiedQuotes} · Unverified: {status.provenance.unverifiedQuotes} · With session: {status.provenance.withSourceSession}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {status.decisionModel && (
        <div className="min-w-0" data-section="memory-decision-model">
          <div className="flex items-center justify-between gap-2 mb-1">
            <button
              type="button"
              aria-expanded={decisionOpen}
              onClick={() => setDecisionOpen((v) => !v)}
              className="flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline min-w-0"
            >
              {decisionOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span className="truncate">
                Decision Model ({status.decisionModel.enabled ? "on" : "off"})
              </span>
            </button>
            {decisionCopyText && (
              <CopyButton
                text={decisionCopyText}
                title="Copy memory decision-model telemetry"
                onCopied={() => notify?.("Copied memory decision-model telemetry")}
              />
            )}
          </div>
          {decisionOpen && (
            <div className="text-[10px] text-muted-foreground space-y-1 p-2 rounded-md bg-card border border-border">
              <div>
                Model:{" "}
                <span className="font-mono text-foreground">
                  {status.decisionModel.provider && status.decisionModel.modelId
                    ? `${status.decisionModel.provider}/${status.decisionModel.modelId}`
                    : "(not configured)"}
                </span>
              </div>
              {status.decisionModel.telemetry && (
                <div>
                  Contradictions Checked: {status.decisionModel.telemetry.contradictionVerifications} ·
                  Blocked Injections: {status.decisionModel.telemetry.blockedInjectionWrites} ·
                  Standing Rejected: {status.decisionModel.telemetry.standingRejections} ·
                  Skipped Dreams: {status.decisionModel.telemetry.skippedTrivialDreams} ·
                  Filtered Procedures: {status.decisionModel.telemetry.filteredNoiseProcedures} ·
                  Promotions Classified: {status.decisionModel.telemetry.promotionClassifications}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {status.report && (
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2 mb-1">
            <button
              type="button"
              aria-expanded={reportOpen}
              onClick={() => setReportOpen((v) => !v)}
              className="flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline min-w-0"
            >
              {reportOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span className="truncate">Situation report</span>
            </button>
            <CopyButton
              text={status.report}
              title="Copy situation report"
              onCopied={() => notify?.("Copied situation report")}
            />
          </div>
          {reportOpen && (
            <pre className="text-[10px] text-muted-foreground whitespace-pre-wrap break-words p-2 rounded-md bg-card border border-border max-h-72 overflow-y-auto">
              {status.report}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
