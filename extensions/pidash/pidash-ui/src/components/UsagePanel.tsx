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

interface ScopedTotals {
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

function sessionLabel(s: UsageSessionRow): string {
  const name = (s.session_name || "").trim();
  if (name) return name;
  return s.session_id ? s.session_id.slice(0, 16) : "session";
}

function formatTotalsCopy(scopeTitle: string, period: UsagePeriod, t: ScopedTotals): string {
  return [
    `Pi Usage — ${scopeTitle} (${period})`,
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

function formatSessionsCopy(sessions: UsageSessionRow[]): string {
  if (!sessions.length) return "No sessions recorded.";
  return sessions
    .map((s) => {
      const lines = [
        `${sessionLabel(s)} [${s.session_id}]${s.session_cwd ? ` (${s.session_cwd})` : ""}: ${fmtUsd(s.cost_usd)} | ${s.total_tokens.toLocaleString()} tok | cache ${s.cache_hit_pct.toFixed(1)}% | ${s.turns} turns`,
      ];
      for (const sm of s.models) {
        lines.push(
          `  - ${sm.provider}/${sm.model}: ${fmtUsd(sm.cost_usd)} | ${sm.total_tokens.toLocaleString()} tok | ${sm.turns} turns`,
        );
      }
      return lines.join("\n");
    })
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
          lines.push(
            `    - ${sessionLabel(s)} [${s.session_id}]${s.session_cwd ? ` (${s.session_cwd})` : ""}: ${fmtUsd(s.cost_usd)} | ${s.total_tokens.toLocaleString()} tok | cache ${s.cache_hit_pct.toFixed(1)}% | ${s.turns} turns`,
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
 * Uses interactive Project & Session selectors so large workspaces stay fast
 * and scannable. Every section starts collapsed by default, renders complete
 * untruncated data when expanded, and includes a visible Copy button.
 */
export function UsagePanel({ session, notify }: Props) {
  const [period, setPeriod] = useState<UsagePeriod>("all");
  const [selectedProjectKey, setSelectedProjectKey] = useState("");
  const [selectedSessionId, setSelectedSessionId] = useState("");
  const [data, setData] = useState<UsageApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [daemonStatuspagePort, setDaemonStatuspagePort] = useState<number | null>(null);

  // All sections collapsed by default (DoD #4).
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [drilldownOpen, setDrilldownOpen] = useState(false);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchUsage = useCallback(async (targetPeriod: UsagePeriod) => {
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
  }, []);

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

  const activeProject = useMemo(() => {
    if (!data || !selectedProjectKey) return null;
    return data.projects.find((p) => p.project_key === selectedProjectKey) ?? null;
  }, [data, selectedProjectKey]);

  const activeSession = useMemo(() => {
    if (!activeProject || !selectedSessionId) return null;
    return activeProject.sessions.find((s) => s.session_id === selectedSessionId) ?? null;
  }, [activeProject, selectedSessionId]);

  // Clear stale selection if a period switch excludes the previously chosen project/session
  useEffect(() => {
    if (!data) return;
    if (selectedProjectKey && !activeProject) {
      setSelectedProjectKey("");
      setSelectedSessionId("");
    } else if (selectedSessionId && !activeSession) {
      setSelectedSessionId("");
    }
  }, [data, selectedProjectKey, selectedSessionId, activeProject, activeSession]);

  const scoped = useMemo(() => {
    if (!data) return null;
    if (activeProject && activeSession) {
      const totals: ScopedTotals = {
        cost_usd: activeSession.cost_usd,
        input_tokens: activeSession.input_tokens,
        output_tokens: activeSession.output_tokens,
        cache_read_tokens: activeSession.cache_read_tokens,
        cache_write_tokens: activeSession.cache_write_tokens,
        reasoning_tokens: activeSession.reasoning_tokens,
        total_tokens: activeSession.total_tokens,
        cache_hit_pct: activeSession.cache_hit_pct,
        turns: activeSession.turns,
        sessions: 1,
        projects: 1,
      };
      return {
        scopeTitle: `${activeProject.project_name} › ${sessionLabel(activeSession)}`,
        totals,
        models: activeSession.models,
      };
    }
    if (activeProject) {
      const totals: ScopedTotals = {
        cost_usd: activeProject.cost_usd,
        input_tokens: activeProject.input_tokens,
        output_tokens: activeProject.output_tokens,
        cache_read_tokens: activeProject.cache_read_tokens,
        cache_write_tokens: activeProject.cache_write_tokens,
        reasoning_tokens: activeProject.reasoning_tokens,
        total_tokens: activeProject.total_tokens,
        cache_hit_pct: activeProject.cache_hit_pct,
        turns: activeProject.turns,
        sessions: activeProject.sessions_count,
        projects: 1,
      };
      return {
        scopeTitle: activeProject.project_name,
        totals,
        models: activeProject.models,
      };
    }
    return {
      scopeTitle: "All Projects",
      totals: data.totals,
      models: data.models,
    };
  }, [data, activeProject, activeSession]);

  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined;
  const statuspageUsageUrl = buildStatuspageUsageUrl(
    session.statuspagePort || daemonStatuspagePort || null,
    browserHostname,
    {
      period,
      project: activeProject?.project_key ?? null,
      session: activeSession?.session_id ?? null,
    },
  );

  const drilldownCopyText = useMemo(() => {
    if (!data) return "";
    if (activeProject && activeSession) {
      return [
        `Session: ${sessionLabel(activeSession)} [${activeSession.session_id}]`,
        activeSession.session_cwd ? `CWD: ${activeSession.session_cwd}` : "",
        activeSession.first_ts ? `First: ${activeSession.first_ts}` : "",
        activeSession.last_ts ? `Last: ${activeSession.last_ts}` : "",
        `Models (${activeSession.models.length}):`,
        formatModelsCopy(activeSession.models),
      ]
        .filter(Boolean)
        .join("\n");
    }
    if (activeProject) {
      return formatSessionsCopy(activeProject.sessions);
    }
    return formatProjectsCopy(data.projects);
  }, [data, activeProject, activeSession]);

  const fullCopyText = useMemo(() => {
    if (!data || !scoped) return "";
    const parts = [
      formatTotalsCopy(scoped.scopeTitle, data.period, scoped.totals),
      "",
      `Models (${scoped.models.length}):`,
      formatModelsCopy(scoped.models),
    ];
    if (activeProject && activeSession) {
      parts.push("", drilldownCopyText);
    } else if (activeProject) {
      parts.push("", `Sessions (${activeProject.sessions.length}):`, drilldownCopyText);
    } else {
      parts.push("", `Projects (${data.projects.length}):`, drilldownCopyText);
    }
    return parts.join("\n");
  }, [data, scoped, activeProject, activeSession, drilldownCopyText]);

  return (
    <div className="p-3 space-y-3 text-xs overflow-x-hidden" data-testid="usage-panel">
      {/* Header toolbar: period selector, Refresh, and Copy All */}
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
          {data && scoped && (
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

      {/* Interactive Project & Session selectors */}
      <div className="space-y-1.5" data-testid="usage-scope-selectors">
        <div className="flex items-center gap-1.5 min-w-0">
          <label htmlFor="pidash-usage-project" className="text-[10px] uppercase tracking-wider text-muted-foreground w-14 shrink-0">
            Project
          </label>
          <select
            id="pidash-usage-project"
            aria-label="Select project"
            value={activeProject?.project_key ?? ""}
            onChange={(e) => {
              setSelectedProjectKey(e.target.value);
              setSelectedSessionId("");
            }}
            className="flex-1 min-w-0 bg-card border border-border rounded px-2 py-1 text-[11px] font-mono text-foreground outline-none focus:border-primary"
          >
            <option value="">All Projects (Total{data ? ` — ${data.projects.length}` : ""})</option>
            {(data?.projects ?? []).map((p) => (
              <option key={p.project_key} value={p.project_key}>
                {p.project_name} ({fmtUsd(p.cost_usd)} · {p.sessions_count} sessions)
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5 min-w-0">
          <label htmlFor="pidash-usage-session" className="text-[10px] uppercase tracking-wider text-muted-foreground w-14 shrink-0">
            Session
          </label>
          <select
            id="pidash-usage-session"
            aria-label="Select session"
            disabled={!activeProject}
            value={activeSession?.session_id ?? ""}
            onChange={(e) => setSelectedSessionId(e.target.value)}
            className="flex-1 min-w-0 bg-card border border-border rounded px-2 py-1 text-[11px] font-mono text-foreground outline-none focus:border-primary disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {!activeProject ? (
              <option value="">All sessions (select a project)</option>
            ) : (
              <>
                <option value="">
                  All sessions in {activeProject.project_name} ({activeProject.sessions.length})
                </option>
                {activeProject.sessions.map((s) => (
                  <option key={s.session_id} value={s.session_id}>
                    {sessionLabel(s)} · {fmtUsd(s.cost_usd)}
                  </option>
                ))}
              </>
            )}
          </select>
        </div>

        {activeProject && (
          <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-muted-foreground pt-0.5">
            <div className="truncate">
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => {
                  setSelectedProjectKey("");
                  setSelectedSessionId("");
                }}
              >
                All Projects
              </button>
              <span> › </span>
              {activeSession ? (
                <>
                  <button
                    type="button"
                    className="text-primary hover:underline"
                    onClick={() => setSelectedSessionId("")}
                  >
                    {activeProject.project_name}
                  </button>
                  <span> › </span>
                  <span className="text-foreground">{sessionLabel(activeSession)}</span>
                </>
              ) : (
                <span className="text-foreground">{activeProject.project_name}</span>
              )}
            </div>
            <button
              type="button"
              className="px-1.5 py-0.5 rounded border border-border bg-muted/30 hover:text-foreground shrink-0"
              onClick={() => {
                setSelectedProjectKey("");
                setSelectedSessionId("");
              }}
            >
              Reset
            </button>
          </div>
        )}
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

      {data && scoped && (
        <>
          {!data.db_available && (
            <div className="p-2 rounded border border-border bg-muted/20 text-muted-foreground text-[11px]">
              Usage index not initialized yet — open the Status Page Usage tab to run the first incremental scan.
            </div>
          )}

          {/* Section 1: Scoped Totals (collapsible, collapsed by default) */}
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
                <span className="text-green-500 font-mono text-[11px] ml-1">{fmtUsd(scoped.totals.cost_usd)}</span>
                <span className="text-muted-foreground font-mono text-[10px]">
                  · {fmtTok(scoped.totals.total_tokens)} tok
                </span>
              </button>
              <CopyButton
                text={formatTotalsCopy(scoped.scopeTitle, data.period, scoped.totals)}
                title="Copy usage totals"
                onCopied={() => notify?.("Copied usage totals")}
              />
            </div>
            {totalsOpen && (
              <div className="p-2.5 border-t border-border space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Scope</span>
                  <span className="text-foreground break-all text-right">{scoped.scopeTitle}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cost (USD)</span>
                  <span className="text-green-500 font-semibold">{fmtUsd(scoped.totals.cost_usd)}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Total Tokens</span>
                  <span>{scoped.totals.total_tokens.toLocaleString()}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Input / Output</span>
                  <span>
                    {scoped.totals.input_tokens.toLocaleString()} / {scoped.totals.output_tokens.toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cache Read / Write</span>
                  <span>
                    {scoped.totals.cache_read_tokens.toLocaleString()} / {scoped.totals.cache_write_tokens.toLocaleString()}
                  </span>
                </div>
                {scoped.totals.reasoning_tokens > 0 && (
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Reasoning</span>
                    <span>{scoped.totals.reasoning_tokens.toLocaleString()}</span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Cache Hit %</span>
                  <span>{scoped.totals.cache_hit_pct.toFixed(1)}%</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Turns / Sessions / Projects</span>
                  <span>
                    {scoped.totals.turns.toLocaleString()} / {scoped.totals.sessions.toLocaleString()} /{" "}
                    {scoped.totals.projects.toLocaleString()}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Section 2: Scoped Per-Model Breakdown (collapsible, collapsed by default, untruncated) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-models">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setModelsOpen((v) => !v)}
                aria-expanded={modelsOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {modelsOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>Models ({scoped.models.length})</span>
              </button>
              <CopyButton
                text={formatModelsCopy(scoped.models)}
                title="Copy per-model usage"
                onCopied={() => notify?.("Copied per-model usage")}
              />
            </div>
            {modelsOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {scoped.models.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No model usage recorded.</div>
                ) : (
                  scoped.models.map((m) => (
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

          {/* Section 3: Contextual Drill-Down (Projects | Sessions | Session Details — collapsed by default) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-drilldown">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setDrilldownOpen((v) => !v)}
                aria-expanded={drilldownOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {drilldownOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>
                  {activeProject && activeSession
                    ? "Session Details"
                    : activeProject
                      ? `Sessions (${activeProject.sessions.length})`
                      : `Projects (${data.projects.length})`}
                </span>
              </button>
              <CopyButton
                text={drilldownCopyText}
                title={
                  activeProject && activeSession
                    ? "Copy session details"
                    : activeProject
                      ? "Copy project sessions"
                      : "Copy per-project usage"
                }
                onCopied={() => notify?.("Copied usage breakdown")}
              />
            </div>
            {drilldownOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {activeProject && activeSession ? (
                  <div className="p-2.5 space-y-1 font-mono text-[11px] text-muted-foreground">
                    <div className="break-all">
                      <span className="text-foreground font-semibold">id:</span> {activeSession.session_id}
                    </div>
                    {activeSession.session_cwd && (
                      <div className="break-all">
                        <span className="text-foreground font-semibold">cwd:</span> {activeSession.session_cwd}
                      </div>
                    )}
                    {activeSession.first_ts && (
                      <div>
                        <span className="text-foreground font-semibold">first:</span> {activeSession.first_ts}
                      </div>
                    )}
                    {activeSession.last_ts && (
                      <div>
                        <span className="text-foreground font-semibold">last:</span> {activeSession.last_ts}
                      </div>
                    )}
                    <button
                      type="button"
                      className="mt-1 px-2 py-0.5 rounded border border-border bg-muted/30 text-primary hover:underline"
                      onClick={() => setSelectedSessionId("")}
                    >
                      ← Back to {activeProject.project_name}
                    </button>
                  </div>
                ) : activeProject ? (
                  activeProject.sessions.length === 0 ? (
                    <div className="p-2.5 text-muted-foreground text-[11px]">No sessions recorded.</div>
                  ) : (
                    activeProject.sessions.map((s) => (
                      <button
                        key={s.session_id}
                        type="button"
                        onClick={() => setSelectedSessionId(s.session_id)}
                        className="w-full text-left p-2.5 hover:bg-accent/20 transition-colors space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground break-all">{sessionLabel(s)}</span>
                          <span className="font-mono text-[11px] text-green-500 shrink-0">{fmtUsd(s.cost_usd)}</span>
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground flex flex-wrap gap-x-2">
                          <span>{s.turns} turns</span>
                          <span>{s.total_tokens.toLocaleString()} tok</span>
                          <span>cache {s.cache_hit_pct.toFixed(1)}%</span>
                        </div>
                      </button>
                    ))
                  )
                ) : data.projects.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No project usage recorded.</div>
                ) : (
                  data.projects.map((p) => (
                    <button
                      key={p.project_key}
                      type="button"
                      onClick={() => {
                        setSelectedProjectKey(p.project_key);
                        setSelectedSessionId("");
                      }}
                      className="w-full text-left p-2.5 hover:bg-accent/20 transition-colors space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground break-all">{p.project_name}</span>
                        <span className="font-mono text-[11px] text-green-500 shrink-0">{fmtUsd(p.cost_usd)}</span>
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground flex flex-wrap gap-x-2">
                        <span>{p.sessions_count} sessions</span>
                        <span>{p.turns.toLocaleString()} turns</span>
                        <span>{p.total_tokens.toLocaleString()} tok</span>
                        <span>cache {p.cache_hit_pct.toFixed(1)}%</span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
