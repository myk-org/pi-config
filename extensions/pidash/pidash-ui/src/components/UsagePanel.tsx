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

export interface UsageKindRow {
  kind: string;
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
  session_key?: string;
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
  kinds?: UsageKindRow[];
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
  kinds?: UsageKindRow[];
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
  kinds?: UsageKindRow[];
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

const ZERO_TOTALS: ScopedTotals = {
  cost_usd: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  reasoning_tokens: 0,
  total_tokens: 0,
  cache_hit_pct: 0,
  turns: 0,
  sessions: 0,
  projects: 0,
};

const STORAGE_PERIOD_KEY = "pidash.usage.period";
const STORAGE_PROJECT_KEY = "pidash.usage.project";
const STORAGE_SESSION_KEY = "pidash.usage.session";
const STORAGE_EXPANDED_PROJECTS_KEY = "pidash.usage.expandedProjects";

const PERIODS: Array<{ id: UsagePeriod; label: string }> = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All Time" },
];

function readLocal(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

function loadSavedPeriod(): UsagePeriod {
  const saved = readLocal(STORAGE_PERIOD_KEY);
  if (saved === "today" || saved === "7d" || saved === "30d" || saved === "all") return saved;
  return "today";
}

function loadSavedExpandedProjects(): Set<string> {
  try {
    const raw = readLocal(STORAGE_EXPANDED_PROJECTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === "string" && x.length > 0));
    }
  } catch {
    /* ignore */
  }
  return new Set();
}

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

function sessionKeyOf(s: UsageSessionRow): string {
  return s.session_key || s.session_id;
}

function sessionLabel(s: UsageSessionRow): string {
  const name = (s.session_name || "").trim();
  if (name) return name;
  return s.session_id || "session";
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

function formatKindsCopy(kinds: UsageKindRow[]): string {
  if (!kinds.length) return "No usage source breakdown recorded.";
  return kinds
    .map(
      (k) =>
        `${k.kind}: ${fmtUsd(k.cost_usd)} (${k.share_pct.toFixed(1)}%) | ${k.total_tokens.toLocaleString()} tok (in ${k.input_tokens.toLocaleString()}, out ${k.output_tokens.toLocaleString()}, cache R ${k.cache_read_tokens.toLocaleString()} / W ${k.cache_write_tokens.toLocaleString()}, hit ${k.cache_hit_pct.toFixed(1)}%) | ${k.turns} turns`,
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
 * Defaults to `period=today` with persisted selection, hierarchical collapsible
 * Projects -> Sessions tree, Top 5 Projects / Top 5 Sessions focused views, and
 * visible Copy buttons on every section (all sections collapsed by default).
 */
export function UsagePanel({ session, notify }: Props) {
  const [period, setPeriod] = useState<UsagePeriod>(loadSavedPeriod);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(() => readLocal(STORAGE_PROJECT_KEY) ?? "");
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() => {
    const savedProj = readLocal(STORAGE_PROJECT_KEY) ?? "";
    return savedProj ? (readLocal(STORAGE_SESSION_KEY) ?? "") : "";
  });
  const [treeFilter, setTreeFilter] = useState("");
  const [data, setData] = useState<UsageApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [daemonStatuspagePort, setDaemonStatuspagePort] = useState<number | null>(null);

  // All sections collapsed by default (DoD #4).
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [topOpen, setTopOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [kindsOpen, setKindsOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(loadSavedExpandedProjects);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    writeLocal(STORAGE_PERIOD_KEY, period);
  }, [period]);

  useEffect(() => {
    writeLocal(STORAGE_PROJECT_KEY, selectedProjectKey);
    writeLocal(STORAGE_SESSION_KEY, selectedProjectKey ? selectedSessionId : "");
  }, [selectedProjectKey, selectedSessionId]);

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
    const exact = activeProject.sessions.find((s) => sessionKeyOf(s) === selectedSessionId);
    if (exact) return exact;
    if (selectedSessionId.includes("#")) return null;
    const byId = activeProject.sessions.filter((s) => s.session_id === selectedSessionId);
    return byId.length === 1 ? byId[0] : null;
  }, [activeProject, selectedSessionId]);

  const toggleProjectExpand = (projectKey: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectKey)) next.delete(projectKey);
      else next.add(projectKey);
      writeLocal(STORAGE_EXPANDED_PROJECTS_KEY, JSON.stringify(Array.from(next)));
      return next;
    });
  };

  const selectProject = (projectKey: string) => {
    setSelectedProjectKey(projectKey);
    setSelectedSessionId("");
  };

  const selectSession = (projectKey: string, sessionId: string) => {
    setSelectedProjectKey(projectKey);
    setSelectedSessionId(sessionId);
    setExpandedProjects((prev) => {
      if (prev.has(projectKey)) return prev;
      const next = new Set(prev);
      next.add(projectKey);
      writeLocal(STORAGE_EXPANDED_PROJECTS_KEY, JSON.stringify(Array.from(next)));
      return next;
    });
  };

  const projectDisplayName = useMemo(() => {
    if (activeProject) return activeProject.project_name;
    if (!selectedProjectKey) return "";
    return selectedProjectKey.split(/[\\/]/).filter(Boolean).pop() ?? selectedProjectKey;
  }, [activeProject, selectedProjectKey]);

  const sessionDisplayName = useMemo(() => {
    if (activeSession) return sessionLabel(activeSession);
    return selectedSessionId;
  }, [activeSession, selectedSessionId]);

  const scoped = useMemo(() => {
    if (!data) return null;
    if (selectedProjectKey && selectedSessionId) {
      const totals: ScopedTotals = activeSession
        ? {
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
          }
        : ZERO_TOTALS;
      return {
        scopeTitle: `${projectDisplayName} › ${sessionDisplayName}`,
        totals,
        models: activeSession?.models ?? [],
        kinds: activeSession?.kinds ?? [],
      };
    }
    if (selectedProjectKey) {
      const totals: ScopedTotals = activeProject
        ? {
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
          }
        : ZERO_TOTALS;
      return {
        scopeTitle: projectDisplayName,
        totals,
        models: activeProject?.models ?? [],
        kinds: activeProject?.kinds ?? [],
      };
    }
    return {
      scopeTitle: "All Projects",
      totals: data.totals,
      models: data.models,
      kinds: data.kinds ?? [],
    };
  }, [data, selectedProjectKey, selectedSessionId, activeProject, activeSession, projectDisplayName, sessionDisplayName]);

  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined;
  const statuspageUsageUrl = buildStatuspageUsageUrl(
    session.statuspagePort || daemonStatuspagePort || null,
    browserHostname,
    {
      period,
      project: selectedProjectKey || null,
      session: selectedProjectKey && selectedSessionId ? selectedSessionId : null,
    },
  );

  const visibleTreeProjects = useMemo(() => {
    const all = data?.projects ?? [];
    const q = treeFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((p) => `${p.project_name} ${p.project_key}`.toLowerCase().includes(q));
  }, [data, treeFilter]);

  const topSectionCopyText = useMemo(() => {
    if (!data) return "";
    if (selectedProjectKey && selectedSessionId) {
      return [
        `Session: ${sessionDisplayName} [${selectedSessionId}]`,
        activeSession?.session_cwd ? `CWD: ${activeSession.session_cwd}` : "",
        activeSession?.first_ts ? `First: ${activeSession.first_ts}` : "",
        activeSession?.last_ts ? `Last: ${activeSession.last_ts}` : "",
        `Models (${activeSession?.models.length ?? 0}):`,
        formatModelsCopy(activeSession?.models ?? []),
      ]
        .filter(Boolean)
        .join("\n");
    }
    if (selectedProjectKey) {
      return formatSessionsCopy((activeProject?.sessions ?? []).slice(0, 5));
    }
    return formatProjectsCopy(data.projects.slice(0, 5));
  }, [data, selectedProjectKey, selectedSessionId, activeProject, activeSession, sessionDisplayName]);

  const treeCopyText = useMemo(() => {
    if (!data) return "";
    return formatProjectsCopy(data.projects);
  }, [data]);

  const fullCopyText = useMemo(() => {
    if (!data || !scoped) return "";
    if (selectedProjectKey && selectedSessionId) {
      const metaLines = [
        `Session: ${sessionDisplayName} [${activeSession?.session_id ?? selectedSessionId}]`,
        activeSession?.session_cwd ? `CWD: ${activeSession.session_cwd}` : "",
        activeSession?.first_ts ? `First: ${activeSession.first_ts}` : "",
        activeSession?.last_ts ? `Last: ${activeSession.last_ts}` : "",
      ].filter(Boolean);
      return [
        formatTotalsCopy(scoped.scopeTitle, data.period, scoped.totals),
        "",
        ...metaLines,
        "",
        `Models (${scoped.models.length}):`,
        formatModelsCopy(scoped.models),
        ...(scoped.kinds.length > 0 ? ["", `By Source (${scoped.kinds.length}):`, formatKindsCopy(scoped.kinds)] : []),
      ].join("\n");
    }
    if (selectedProjectKey) {
      const sessions = activeProject?.sessions ?? [];
      return [
        formatTotalsCopy(scoped.scopeTitle, data.period, scoped.totals),
        "",
        `Models (${scoped.models.length}):`,
        formatModelsCopy(scoped.models),
        ...(scoped.kinds.length > 0 ? ["", `By Source (${scoped.kinds.length}):`, formatKindsCopy(scoped.kinds)] : []),
        "",
        `Sessions (${sessions.length}):`,
        formatSessionsCopy(sessions),
      ].join("\n");
    }
    return [
      formatTotalsCopy(scoped.scopeTitle, data.period, scoped.totals),
      "",
      `Models (${scoped.models.length}):`,
      formatModelsCopy(scoped.models),
      ...(scoped.kinds.length > 0 ? ["", `By Source (${scoped.kinds.length}):`, formatKindsCopy(scoped.kinds)] : []),
      "",
      `Projects (${data.projects.length}):`,
      treeCopyText,
    ].join("\n");
  }, [data, scoped, selectedProjectKey, selectedSessionId, activeProject, activeSession, sessionDisplayName, treeCopyText]);

  return (
    <div className="p-3 space-y-3 text-xs overflow-x-hidden" data-testid="usage-panel">
      {/* Header toolbar: period selector (default: Today), Refresh, Copy All */}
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

      {/* Breadcrumb when viewing a Project or Session node */}
      {selectedProjectKey && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 rounded border border-border bg-muted/20 font-mono text-[11px]"
          data-testid="usage-breadcrumb"
        >
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => selectProject("")}
            >
              Usage
            </button>
            <span className="text-muted-foreground">›</span>
            {selectedSessionId ? (
              <>
                <button
                  type="button"
                  className="text-primary hover:underline break-all"
                  onClick={() => setSelectedSessionId("")}
                >
                  {projectDisplayName}
                </button>
                <span className="text-muted-foreground">›</span>
                <span className="text-foreground font-semibold break-all">{sessionDisplayName}</span>
              </>
            ) : (
              <span className="text-foreground font-semibold break-all">{projectDisplayName}</span>
            )}
          </div>
          <button
            type="button"
            className="px-1.5 py-0.5 rounded border border-border bg-muted/30 text-[10px] text-primary hover:underline shrink-0"
            onClick={() => (selectedSessionId ? setSelectedSessionId("") : selectProject(""))}
          >
            {selectedSessionId ? `← ${projectDisplayName}` : "← All Usage"}
          </button>
        </div>
      )}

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

          {data.db_available &&
            selectedProjectKey &&
            (!activeProject || (Boolean(selectedSessionId) && !activeSession)) && (
              <div
                data-testid="usage-empty-period-notice"
                className="flex flex-wrap items-center justify-between gap-2 p-2 rounded border border-amber-500/40 bg-amber-500/10 text-amber-300 text-[11px]"
              >
                <span>
                  No recorded usage for <b>{scoped.scopeTitle}</b> in <b>{data.period}</b>.
                </span>
                <div className="flex items-center gap-1.5">
                  {period !== "all" && (
                    <button
                      type="button"
                      className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-background/40 hover:bg-background/70 text-[10px]"
                      onClick={() => setPeriod("all")}
                    >
                      Show All Time
                    </button>
                  )}
                  <button
                    type="button"
                    className="px-1.5 py-0.5 rounded border border-border bg-background/40 hover:bg-background/70 text-foreground text-[10px]"
                    onClick={() => selectProject("")}
                  >
                    All Projects
                  </button>
                </div>
              </div>
            )}

          {/* Section 1: Scoped Totals (collapsed by default) */}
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

          {/* Section 2: Top 5 Projects | Top 5 Sessions | Session Details (collapsed by default) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-top">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setTopOpen((v) => !v)}
                aria-expanded={topOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {topOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>
                  {selectedProjectKey && selectedSessionId
                    ? "Session Details"
                    : selectedProjectKey
                      ? `Top 5 Sessions (${Math.min(5, activeProject?.sessions.length ?? 0)})`
                      : `Top 5 Projects (${Math.min(5, data.projects.length)})`}
                </span>
              </button>
              <CopyButton
                text={topSectionCopyText}
                title={
                  selectedProjectKey && selectedSessionId
                    ? "Copy session details"
                    : selectedProjectKey
                      ? "Copy top sessions"
                      : "Copy top projects"
                }
                onCopied={() => notify?.("Copied usage summary")}
              />
            </div>
            {topOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {selectedProjectKey && selectedSessionId ? (
                  <div className="p-2.5 space-y-1 font-mono text-[11px] text-muted-foreground">
                    <div className="break-all">
                      <span className="text-foreground font-semibold">id:</span> {activeSession?.session_id ?? selectedSessionId}
                    </div>
                    {activeSession?.session_cwd && (
                      <div className="break-all">
                        <span className="text-foreground font-semibold">cwd:</span> {activeSession.session_cwd}
                      </div>
                    )}
                    {activeSession?.first_ts && (
                      <div>
                        <span className="text-foreground font-semibold">first:</span> {activeSession.first_ts}
                      </div>
                    )}
                    {activeSession?.last_ts && (
                      <div>
                        <span className="text-foreground font-semibold">last:</span> {activeSession.last_ts}
                      </div>
                    )}
                  </div>
                ) : selectedProjectKey ? (
                  (activeProject?.sessions ?? []).length === 0 ? (
                    <div className="p-2.5 text-muted-foreground text-[11px]">No sessions recorded in this period.</div>
                  ) : (
                    (activeProject?.sessions ?? []).slice(0, 5).map((s) => {
                      const sKey = sessionKeyOf(s);
                      return (
                        <button
                          key={sKey}
                          type="button"
                          onClick={() => selectSession(selectedProjectKey, sKey)}
                          className="w-full text-left p-2.5 hover:bg-accent/20 transition-colors space-y-0.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground break-all">{sessionLabel(s)}</span>
                            <span className="font-mono text-[11px] text-green-500 shrink-0">{fmtUsd(s.cost_usd)}</span>
                          </div>
                          {s.session_name && (
                            <div className="font-mono text-[10px] text-muted-foreground break-all">{s.session_id}</div>
                          )}
                          <div className="font-mono text-[10px] text-muted-foreground flex flex-wrap gap-x-2">
                            <span>{s.turns} turns</span>
                            <span>{s.total_tokens.toLocaleString()} tok</span>
                            <span>cache {s.cache_hit_pct.toFixed(1)}%</span>
                          </div>
                        </button>
                      );
                    })
                  )
                ) : data.projects.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No project usage recorded in this period.</div>
                ) : (
                  data.projects.slice(0, 5).map((p) => (
                    <button
                      key={p.project_key}
                      type="button"
                      onClick={() => selectProject(p.project_key)}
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

          {/* Section 3: Scoped Per-Model Breakdown (collapsed by default, untruncated) */}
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

          {/* Section 3b: Scoped Per-Source (Kind) Breakdown (collapsed by default, untruncated) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-kinds">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setKindsOpen((v) => !v)}
                aria-expanded={kindsOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {kindsOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>By Source ({scoped.kinds.length})</span>
              </button>
              <CopyButton
                text={formatKindsCopy(scoped.kinds)}
                title="Copy per-source usage"
                onCopied={() => notify?.("Copied per-source usage")}
              />
            </div>
            {kindsOpen && (
              <div className="border-t border-border divide-y divide-border/60">
                {scoped.kinds.length === 0 ? (
                  <div className="p-2.5 text-muted-foreground text-[11px]">No source breakdown recorded.</div>
                ) : (
                  scoped.kinds.map((k) => (
                    <div key={k.kind} className="p-2.5 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-medium text-foreground break-all">
                          {k.kind}
                        </span>
                        <span className="font-mono text-[11px] text-green-500 shrink-0">
                          {fmtUsd(k.cost_usd)} ({k.share_pct.toFixed(1)}%)
                        </span>
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground flex flex-wrap gap-x-2 gap-y-0.5">
                        <span>{k.turns.toLocaleString()} turns</span>
                        <span>{k.total_tokens.toLocaleString()} tok</span>
                        <span>in {fmtTok(k.input_tokens)}</span>
                        <span>out {fmtTok(k.output_tokens)}</span>
                        <span>
                          cache {fmtTok(k.cache_read_tokens)}/{fmtTok(k.cache_write_tokens)} ({k.cache_hit_pct.toFixed(1)}%)
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Section 4: Hierarchical Collapsible Projects -> Sessions Tree (collapsed by default) */}
          <div className="border border-border rounded-md bg-card/40 overflow-hidden" data-testid="usage-section-tree">
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-muted/20">
              <button
                type="button"
                onClick={() => setTreeOpen((v) => !v)}
                aria-expanded={treeOpen}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-medium text-foreground"
              >
                {treeOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>Projects Tree ({data.projects.length})</span>
              </button>
              <CopyButton
                text={treeCopyText}
                title="Copy per-project usage"
                onCopied={() => notify?.("Copied per-project usage")}
              />
            </div>
            {treeOpen && (
              <div className="border-t border-border p-2 space-y-1.5">
                {data.projects.length > 10 && (
                  <input
                    type="search"
                    value={treeFilter}
                    onChange={(e) => setTreeFilter(e.target.value)}
                    placeholder="Filter projects…"
                    aria-label="Filter projects"
                    className="w-full px-2 py-1 rounded border border-border bg-background text-[11px] font-mono outline-none focus:border-primary"
                  />
                )}
                {visibleTreeProjects.length === 0 ? (
                  <div className="p-1.5 text-muted-foreground text-[11px]">
                    {treeFilter.trim() ? "No matching projects." : "No projects recorded."}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {visibleTreeProjects.map((p) => {
                      const isExpanded = expandedProjects.has(p.project_key);
                      const isProjActive = selectedProjectKey === p.project_key && !selectedSessionId;
                      return (
                        <div key={p.project_key} className="space-y-0.5">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-label={`Toggle sessions for ${p.project_name}`}
                              onClick={() => toggleProjectExpand(p.project_key)}
                              className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent/30 shrink-0"
                            >
                              {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                            </button>
                            <button
                              type="button"
                              onClick={() => selectProject(p.project_key)}
                              className={cn(
                                "flex-1 min-w-0 flex items-center justify-between gap-2 px-1.5 py-1 rounded text-left font-mono text-[11px] transition-colors",
                                isProjActive
                                  ? "bg-primary/15 text-foreground font-semibold"
                                  : "text-muted-foreground hover:text-foreground hover:bg-accent/20",
                              )}
                            >
                              <span className="break-all">{p.project_name}</span>
                              <span className="text-green-500 shrink-0">{fmtUsd(p.cost_usd)}</span>
                            </button>
                          </div>
                          {isExpanded && (
                            <div className="pl-5 space-y-0.5">
                              {p.sessions.map((s) => {
                                const sKey = sessionKeyOf(s);
                                const isSessActive =
                                  selectedProjectKey === p.project_key && selectedSessionId === sKey;
                                return (
                                  <button
                                    key={sKey}
                                    type="button"
                                    onClick={() => selectSession(p.project_key, sKey)}
                                    className={cn(
                                      "w-full flex flex-col gap-0.5 px-1.5 py-0.5 rounded text-left font-mono text-[10px] transition-colors",
                                      isSessActive
                                        ? "bg-primary/15 text-foreground font-semibold"
                                        : "text-muted-foreground hover:text-foreground hover:bg-accent/20",
                                    )}
                                  >
                                    <div className="flex items-center justify-between gap-2 w-full">
                                      <span className="break-all">{sessionLabel(s)}</span>
                                      <span className="text-green-500 shrink-0">{fmtUsd(s.cost_usd)}</span>
                                    </div>
                                    {s.session_name && (
                                      <span className="text-[9px] text-muted-foreground/80 break-all">{s.session_id}</span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
