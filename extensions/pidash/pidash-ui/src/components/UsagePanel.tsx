import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";
import { CopyButton } from "./CopyButton";
import { buildStatuspageUsageUrl } from "@/lib/pidash-ux-helpers";
import type { SessionInfo } from "@/types";

const log = createLogger("UsagePanel");

export type UsagePeriod = "today" | "7d" | "30d" | "all";

export interface UsageModelRow {
  provider: string;
  model: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_pct: number;
  cost_usd: number;
  share_pct: number;
}

export interface UsageSessionRow {
  session_id: string;
  session_name: string;
  session_cwd: string;
  first_ts: string;
  last_ts: string;
  turns: number;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  models: UsageModelRow[];
}

export interface UsageProjectRow {
  project_key: string;
  project_name: string;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cache_hit_pct: number;
  turns: number;
  sessions_count: number;
  last_ts: string;
  models: UsageModelRow[];
  sessions: UsageSessionRow[];
}

export interface UsageApiResponse {
  period: UsagePeriod;
  generated_at: string;
  db_available: boolean;
  db_stats: {
    files_indexed: number;
    files_updated: number;
    sync_ms: number;
  };
  totals: {
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    total_tokens: number;
    cache_hit_pct: number;
    turns: number;
    sessions: number;
    projects: number;
  };
  models: UsageModelRow[];
  projects: UsageProjectRow[];
}

const PERIODS: Array<{ id: UsagePeriod; label: string }> = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All Time" },
];

function fmtUsd(val: number): string {
  const n = Number(val) || 0;
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtTok(val: number): string {
  const n = Math.round(Number(val) || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function formatTotalsCopy(data: UsageApiResponse): string {
  const t = data.totals;
  return [
    `Pi Usage (${data.period})`,
    `Cost: ${fmtUsd(t.cost_usd)}`,
    `Total Tokens: ${t.total_tokens.toLocaleString()} (in ${t.input_tokens.toLocaleString()}, out ${t.output_tokens.toLocaleString()}, cache R ${t.cache_read_tokens.toLocaleString()}, cache W ${t.cache_write_tokens.toLocaleString()}${t.reasoning_tokens > 0 ? `, reasoning ${t.reasoning_tokens.toLocaleString()}` : ""})`,
    `Cache Hit: ${t.cache_hit_pct.toFixed(1)}%`,
    `Activity: ${t.turns} turns, ${t.sessions} sessions, ${t.projects} projects`,
  ].join("\n");
}

function formatModelsCopy(models: UsageModelRow[]): string {
  if (!models.length) return "No model usage recorded.";
  return models
    .map(
      (m) =>
        `${m.provider}/${m.model}: ${fmtUsd(m.cost_usd)} (${m.share_pct.toFixed(1)}%) | ${m.total_tokens.toLocaleString()} tok (in ${m.input_tokens.toLocaleString()}, out ${m.output_tokens.toLocaleString()}, cache R ${m.cache_read_tokens.toLocaleString()} / W ${m.cache_write_tokens.toLocaleString()}, hit ${m.cache_hit_pct.toFixed(1)}%) | ${m.turns} turns`,
    )
    .join("\n");
}

function formatProjectsCopy(projects: UsageProjectRow[]): string {
  if (!projects.length) return "No project usage recorded.";
  return projects
    .map((p) => {
      const lines = [
        `${p.project_name} (${p.project_key}): ${fmtUsd(p.cost_usd)} | ${p.total_tokens.toLocaleString()} tok | cache ${p.cache_hit_pct.toFixed(1)}% | ${p.turns} turns | ${p.sessions_count} sessions`,
      ];
      if (p.models.length > 0) {
        lines.push(`  Models (${p.models.length}):`);
        for (const m of p.models) {
          lines.push(
            `    - ${m.provider}/${m.model}: ${fmtUsd(m.cost_usd)} (${m.share_pct.toFixed(1)}%) | ${m.total_tokens.toLocaleString()} tok | cache ${m.cache_hit_pct.toFixed(1)}% | ${m.turns} turns`,
          );
        }
      }
      if (p.sessions.length > 0) {
        lines.push(`  Sessions (${p.sessions.length}):`);
        for (const s of p.sessions) {
          const label = s.session_name || s.session_id;
          lines.push(
            `    - ${label} [${s.session_id}]${s.session_cwd ? ` (${s.session_cwd})` : ""}: ${fmtUsd(s.cost_usd)} | ${s.total_tokens.toLocaleString()} tok | cache ${s.cache_hit_pct.toFixed(1)}% | ${s.turns} turns`,
          );
          for (const sm of s.models) {
            lines.push(
              `      * ${sm.provider}/${sm.model}: ${fmtUsd(sm.cost_usd)} | ${sm.total_tokens.toLocaleString()} tok | ${sm.turns} turns`,
            );
          }
        }
      }
      return lines.join("\n");
    })
    .join("\n");
}

interface Props {
  session: SessionInfo;
  notify?: (msg: string, level?: string) => void;
}

/**
 * #1632 — PiDash parity Usage panel backed by loopback `GET /api/usage`.
 * Every section starts collapsed by default, renders complete untruncated data
 * when expanded, and provides a visible Copy button on every section.
 */
export function UsagePanel({ session, notify }: Props) {
  const [period, setPeriod] = useState<UsagePeriod>("all");
  const [data, setData] = useState<UsageApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [daemonStatuspagePort, setDaemonStatuspagePort] = useState<number | null>(null);

  // All sections collapsed by default (DoD #4).
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchUsage = useCallback(
    async (targetPeriod: UsagePeriod) => {
      abortRef.current?.abort();
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      abortRef.current = controller;
      const reqSeq = ++requestSeqRef.current;

      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/usage?period=${encodeURIComponent(targetPeriod)}`, {
          cache: "no-store",
          signal: controller?.signal,
        });
        const body = await res.json();
        if (reqSeq !== requestSeqRef.current) return;
        if (!res.ok) {
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        setData(body as UsageApiResponse);
        log.debug("loaded usage data", {
          period: targetPeriod,
          projects: body?.totals?.projects ?? 0,
          models: Array.isArray(body?.models) ? body.models.length : 0,
        });
      } catch (err: any) {
        if (reqSeq !== requestSeqRef.current || err?.name === "AbortError") return;
        const msg = String(err?.message ?? err ?? "Failed to load usage");
        log.warn("failed to load /api/usage", { period: targetPeriod, error: msg });
        setError(msg);
      } finally {
        if (reqSeq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void fetchUsage(period);
    return () => {
      abortRef.current?.abort();
    };
  }, [period, fetchUsage]);

  useEffect(() => {
    if (session.statuspagePort) return;
    let cancelled = false;
    const query = session.cwd ? `?cwd=${encodeURIComponent(session.cwd)}` : "";
    fetch(`/api/daemons${query}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (cancelled) return;
        const sp = body?.statuspage;
        if (sp?.running && typeof sp.port === "number" && sp.port > 0) {
          setDaemonStatuspagePort(sp.port);
        } else {
          setDaemonStatuspagePort(null);
        }
      })
      .catch(() => {
        if (!cancelled) setDaemonStatuspagePort(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session.statuspagePort, session.cwd]);

  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined;
  const statuspageUsageUrl = buildStatuspageUsageUrl(
    session.statuspagePort || daemonStatuspagePort || null,
    browserHostname,
  );

  const toggleProject = (key: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSession = (key: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const fullCopyText = useMemo(() => {
    if (!data) return "";
    return [
      formatTotalsCopy(data),
      "",
      `Models (${data.models.length}):`,
      formatModelsCopy(data.models),
      "",
      `Projects (${data.projects.length}):`,
      formatProjectsCopy(data.projects),
    ].join("\n");
  }, [data]);

  return (
    <div className="p-3 space-y-3 text-xs overflow-x-hidden" data-testid="usage-panel">
      {/* Header toolbar: period selector, Refresh, Copy All, and Status Page link */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border">
        <div className="flex items-center gap-1" role="group" aria-label="Usage period">
          {PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPeriod(p.id)}
              className={cn(
                "px-2 py-0.5 rounded text-[11px] font-medium border transition-colors",
                period === p.id
                  ? "bg-primary/15 text-foreground border-primary/50"
                  : "bg-muted/30 text-muted-foreground border-border hover:text-foreground",
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          {data && (
            <CopyButton
              text={fullCopyText}
              label="Copy"
              title="Copy full usage report"
              onCopied={() => notify?.("Copied usage report")}
            />
          )}
          <button
            type="button"
            onClick={() => void fetchUsage(period)}
            disabled={loading}
            title="Refresh usage data"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50"
          >
            <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {statuspageUsageUrl && (
        <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded border border-border bg-muted/20">
          <span className="text-[11px] text-muted-foreground">Full interactive analytics</span>
          <a
            data-testid="usage-statuspage-link"
            href={statuspageUsageUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline shrink-0"
          >
            <span>Status Page Usage</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}

      {error && (
        <div className="p-2 rounded border border-red-500/40 bg-red-500/10 text-red-400 text-[11px]">
          Failed to load usage: {error}
        </div>
      )}

      {!data && !error && <div className="text-muted-foreground py-4 text-center">Loading usage…</div>}

      {data && (
        <>
          {!data.db_available && (
            <div className="p-2 rounded border border-border bg-muted/20 text-muted-foreground text-[11px]">
              Usage index not initialized yet — open the Status Page Usage tab to run the first incremental scan.
            </div>
          )}

          {/* Section 1: Totals (collapsible, collapsed by default) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-totals">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setTotalsOpen((v) => !v)}
                aria-expanded={totalsOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {totalsOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>Totals</span>
                <span className="text-green-500 font-mono text-[11px] ml-1">{fmtUsd(data.totals.cost_usd)}</span>
                <span className="text-muted-foreground font-mono text-[10px]">
                  · {fmtTok(data.totals.total_tokens)} tok
                </span>
              </button>
              <CopyButton
                text={formatTotalsCopy(data)}
                title="Copy usage totals"
                onCopied={() => notify?.("Copied usage totals")}
              />
            </div>
            {totalsOpen && (
              <div className="p-2.5 border-t border-border space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cost (USD)</span>
                  <span className="text-green-500 font-semibold">{fmtUsd(data.totals.cost_usd)}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Total Tokens</span>
                  <span>{data.totals.total_tokens.toLocaleString()}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Input / Output</span>
                  <span>
                    {data.totals.input_tokens.toLocaleString()} / {data.totals.output_tokens.toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cache Read / Write</span>
                  <span>
                    {data.totals.cache_read_tokens.toLocaleString()} / {data.totals.cache_write_tokens.toLocaleString()}
                  </span>
                </div>
                {data.totals.reasoning_tokens > 0 && (
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Reasoning</span>
                    <span>{data.totals.reasoning_tokens.toLocaleString()}</span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cache Hit %</span>
                  <span>{data.totals.cache_hit_pct.toFixed(1)}%</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Turns / Sessions / Projects</span>
                  <span>
                    {data.totals.turns.toLocaleString()} / {data.totals.sessions.toLocaleString()} /{" "}
                    {data.totals.projects.toLocaleString()}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Section 2: Per-Model (collapsible, collapsed by default, untruncated) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-models">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setModelsOpen((v) => !v)}
                aria-expanded={modelsOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {modelsOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>Models ({data.models.length})</span>
              </button>
              <CopyButton
                text={formatModelsCopy(data.models)}
                title="Copy per-model usage"
                onCopied={() => notify?.("Copied per-model usage")}
              />
            </div>
            {modelsOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {data.models.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No model usage recorded.</div>
                ) : (
                  data.models.map((m) => (
                    <div key={`${m.provider}/${m.model}`} className="p-2.5 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-medium text-foreground break-all">
                          {m.provider}/{m.model}
                        </span>
                        <span className="font-mono text-[11px] text-green-500 shrink-0">
                          {fmtUsd(m.cost_usd)} ({m.share_pct.toFixed(1)}%)
                        </span>
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground flex flex-wrap gap-x-2 gap-y-0.5">
                        <span>{m.turns.toLocaleString()} turns</span>
                        <span>{m.total_tokens.toLocaleString()} tok</span>
                        <span>in {fmtTok(m.input_tokens)}</span>
                        <span>out {fmtTok(m.output_tokens)}</span>
                        <span>
                          cache {fmtTok(m.cache_read_tokens)}/{fmtTok(m.cache_write_tokens)} ({m.cache_hit_pct.toFixed(1)}%)
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Section 3: Per-Project (collapsible, collapsed by default, untruncated) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-projects">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setProjectsOpen((v) => !v)}
                aria-expanded={projectsOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {projectsOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>Projects ({data.projects.length})</span>
              </button>
              <CopyButton
                text={formatProjectsCopy(data.projects)}
                title="Copy per-project usage"
                onCopied={() => notify?.("Copied per-project usage")}
              />
            </div>
            {projectsOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {data.projects.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No project usage recorded.</div>
                ) : (
                  data.projects.map((p) => {
                    const isOpen = expandedProjects.has(p.project_key);
                    return (
                      <div key={p.project_key} className="p-2 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => toggleProject(p.project_key)}
                            aria-expanded={isOpen}
                            className="flex items-center gap-1 flex-1 min-w-0 text-left"
                          >
                            {isOpen ? (
                              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                            )}
                            <span className="font-medium text-foreground break-all">{p.project_name}</span>
                          </button>
                          <span className="font-mono text-[11px] text-green-500 shrink-0">{fmtUsd(p.cost_usd)}</span>
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground pl-4 flex flex-wrap gap-x-2 gap-y-0.5">
                          <span>{p.sessions_count} sessions</span>
                          <span>{p.turns.toLocaleString()} turns</span>
                          <span>{p.total_tokens.toLocaleString()} tok</span>
                          <span>cache {p.cache_hit_pct.toFixed(1)}%</span>
                        </div>
                        {isOpen && (
                          <div className="pl-4 pt-1 space-y-2 border-t border-border/50">
                            <div className="font-mono text-[10px] text-muted-foreground break-all">{p.project_key}</div>
                            <div className="space-y-1">
                              <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
                                Models ({p.models.length})
                              </div>
                              {p.models.map((m) => (
                                <div
                                  key={`${p.project_key}:${m.provider}/${m.model}`}
                                  className="flex items-center justify-between gap-2 font-mono text-[10px]"
                                >
                                  <span className="break-all text-foreground">
                                    {m.provider}/{m.model}
                                  </span>
                                  <span className="text-muted-foreground shrink-0">
                                    {fmtTok(m.total_tokens)} · {fmtUsd(m.cost_usd)}
                                  </span>
                                </div>
                              ))}
                            </div>
                            <div className="space-y-1">
                              <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
                                Sessions ({p.sessions.length})
                              </div>
                              {p.sessions.map((s) => {
                                const sKey = `${p.project_key}::${s.session_id}`;
                                const sOpen = expandedSessions.has(sKey);
                                return (
                                  <div key={sKey} className="rounded border border-border/60 p-1.5 bg-background/50">
                                    <button
                                      type="button"
                                      onClick={() => toggleSession(sKey)}
                                      aria-expanded={sOpen}
                                      className="flex items-center justify-between gap-2 w-full text-left"
                                    >
                                      <span className="flex items-center gap-1 min-w-0">
                                        {sOpen ? (
                                          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                                        ) : (
                                          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                                        )}
                                        <span className="font-mono text-[10px] text-foreground break-all">
                                          {s.session_name || s.session_id}
                                        </span>
                                      </span>
                                      <span className="font-mono text-[10px] text-green-500 shrink-0">
                                        {fmtUsd(s.cost_usd)}
                                      </span>
                                    </button>
                                    {sOpen && (
                                      <div className="pl-4 pt-1 space-y-1 font-mono text-[10px] text-muted-foreground">
                                        <div className="break-all">id: {s.session_id}</div>
                                        {s.session_cwd && <div className="break-all">cwd: {s.session_cwd}</div>}
                                        <div>
                                          {s.turns} turns · {s.total_tokens.toLocaleString()} tok · cache{" "}
                                          {s.cache_hit_pct.toFixed(1)}%
                                        </div>
                                        {s.models.map((sm) => (
                                          <div
                                            key={`${sKey}:${sm.provider}/${sm.model}`}
                                            className="flex justify-between gap-2 text-foreground/90"
                                          >
                                            <span className="break-all">
                                              {sm.provider}/{sm.model}
                                            </span>
                                            <span className="shrink-0">
                                              {fmtTok(sm.total_tokens)} · {fmtUsd(sm.cost_usd)}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
