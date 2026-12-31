import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { createLogger } from "@/lib/create-logger";
import { Badge } from "@ui/badge";
import { CopyButton } from "@ui/copy-button";
import { usageProjectLabel } from "../../../../shared/ui/web-ui.js";
import {
  buildCalendarMonthCells,
  buildStatuspageUsageUrl,
  formatUsageRangeLabel,
  isValidIsoDay,
  nextDateRangeOnDayClick,
} from "@/lib/pidash-ux-helpers";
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

export interface UsageCacheMisses {
  /** Turns with an earlier request to compare against. */
  judged: number;
  misses: number;
  miss_pct: number;
  uncached_tokens: number;
  causes: Array<{ cause: string; misses: number; uncached_tokens: number }>;
}

export interface UsageSessionRow {
  session_key?: string;
  session_id: string;
  session_name: string;
  session_cwd: string;
  first_ts: string;
  last_ts: string;
  is_peer?: boolean;
  parent_session_id?: string;
  machine?: string | null;
  remote?: boolean;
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
  cache_misses?: UsageCacheMisses;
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
  cache_misses?: UsageCacheMisses;
  sessions: UsageSessionRow[];
}

export interface UsageApiResponse {
  period: UsagePeriod | "custom";
  date_range?: {
    from: string | null;
    to: string | null;
  };
  active_days?: string[];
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
  cache_misses?: UsageCacheMisses;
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
const STORAGE_FROM_KEY = "pidash.usage.from";
const STORAGE_TO_KEY = "pidash.usage.to";
const STORAGE_PROJECT_KEY = "pidash.usage.project";
const STORAGE_SESSION_KEY = "pidash.usage.session";
const STORAGE_EXPANDED_PROJECTS_KEY = "pidash.usage.expandedProjects";
const STORAGE_EXPANDED_PEERS_KEY = "pidash.usage.expandedPeerGroups";
const MAX_PERSISTED_PEER_KEYS = 200;

export interface UsageSessionTreeNode {
  session: UsageSessionRow;
  peers: UsageSessionRow[];
  peersCostUsd: number;
}

export interface GroupedUsageSessions {
  nodes: UsageSessionTreeNode[];
  orphanPeers: UsageSessionRow[];
  orphanPeersCostUsd: number;
}

export function usageParentPeersKey(projectKey: string, parentSessionKey: string): string {
  return `p:${encodeURIComponent(projectKey)}:${encodeURIComponent(parentSessionKey)}`;
}

export function usageOrphanPeersKey(projectKey: string): string {
  return `o:${encodeURIComponent(projectKey)}`;
}

export function groupUsageSessions(sessions: UsageSessionRow[]): GroupedUsageSessions {
  const mainKeyBySessionId = new Map<string, string>();
  const nodes: UsageSessionTreeNode[] = [];
  const nodeByKey = new Map<string, UsageSessionTreeNode>();

  for (const s of sessions) {
    if (s.is_peer) continue;
    const sKey = sessionKeyOf(s);
    const node: UsageSessionTreeNode = { session: s, peers: [], peersCostUsd: 0 };
    nodes.push(node);
    nodeByKey.set(sKey, node);
    const sid = (s.session_id || "").trim();
    if (sid) {
      // Pick the canonical copy deterministically by period-invariant session_key ascending
      // so period spend ordering never moves a peer group between duplicate session UUIDs.
      const prevKey = mainKeyBySessionId.get(sid);
      if (!prevKey || sKey < prevKey) {
        mainKeyBySessionId.set(sid, sKey);
      }
    }
  }

  const orphanPeers: UsageSessionRow[] = [];
  let orphanPeersCostUsd = 0;
  for (const s of sessions) {
    if (!s.is_peer) continue;
    const parentId = (s.parent_session_id || "").trim();
    const parentKey = parentId ? mainKeyBySessionId.get(parentId) : undefined;
    const parentNode = parentKey ? nodeByKey.get(parentKey) : undefined;
    if (parentNode) {
      parentNode.peers.push(s);
      parentNode.peersCostUsd += Number(s.cost_usd) || 0;
    } else {
      orphanPeers.push(s);
      orphanPeersCostUsd += Number(s.cost_usd) || 0;
    }
  }

  return { nodes, orphanPeers, orphanPeersCostUsd };
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function localTodayIso(): string {
  const d = new Date();
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function loadSavedDateRange(): { from: string; to: string } {
  const rawFrom = (readLocal(STORAGE_FROM_KEY) ?? "").trim();
  const rawTo = (readLocal(STORAGE_TO_KEY) ?? "").trim();
  const valid =
    Boolean(rawFrom || rawTo) &&
    (!rawFrom || isValidIsoDay(rawFrom)) &&
    (!rawTo || isValidIsoDay(rawTo)) &&
    !(rawFrom && rawTo && rawFrom > rawTo);
  return valid ? { from: rawFrom, to: rawTo } : { from: "", to: "" };
}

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

function loadSavedExpandedPeerGroups(): Set<string> {
  try {
    const raw = readLocal(STORAGE_EXPANDED_PEERS_KEY);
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

function persistExpandedPeerGroups(keys: Set<string>): void {
  const arr = Array.from(keys);
  const bounded = arr.length > MAX_PERSISTED_PEER_KEYS ? arr.slice(-MAX_PERSISTED_PEER_KEYS) : arr;
  writeLocal(STORAGE_EXPANDED_PEERS_KEY, JSON.stringify(bounded));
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

function sessionAttribution(s: UsageSessionRow): string {
  const machine = (s.machine || "").trim();
  if (s.remote) return machine ? `remote · ${machine}` : "remote";
  return machine ? `local · ${machine}` : "";
}

/** The same badge as in the sidebar, for a project that ran on another machine. */
function ProjectPlace({ project }: { project: UsageProjectRow }) {
  const { place } = usageProjectLabel(project, []);
  if (!place) return null;
  return (
    <Badge
      variant="outline"
      data-testid="usage-project-place"
      className="text-[10px] px-1 py-0 h-auto whitespace-normal break-all border-sky-500/50 bg-sky-500/10 text-sky-700 dark:text-sky-300"
    >
      {place}
    </Badge>
  );
}

function formatTotalsCopy(scopeTitle: string, rangeLabel: string, t: ScopedTotals): string {
  return [
    `Pi Usage — ${scopeTitle} (${rangeLabel})`,
    `Cost: ${fmtUsd(t.cost_usd)}`,
    `Total Tokens: ${t.total_tokens.toLocaleString()} (in ${t.input_tokens.toLocaleString()}, out ${t.output_tokens.toLocaleString()}, cache R ${t.cache_read_tokens.toLocaleString()}, cache W ${t.cache_write_tokens.toLocaleString()}${t.reasoning_tokens > 0 ? `, reasoning ${t.reasoning_tokens.toLocaleString()}` : ""})`,
    `Cache Hit: ${t.cache_hit_pct.toFixed(1)}%`,
    `Activity: ${t.turns} turns, ${t.sessions} sessions, ${t.projects} projects`,
  ].join("\n");
}

function formatCacheMissesCopy(misses: UsageCacheMisses | undefined): string[] {
  if (!misses?.judged) return [];
  return [
    "",
    `Cache Misses: ${misses.misses} of ${misses.judged} turns (${misses.miss_pct.toFixed(1)}%)`,
    ...misses.causes.map((c) => `${c.cause}: ${c.misses} | ${c.uncached_tokens.toLocaleString()} uncached tok`),
  ];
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
      const attribution = sessionAttribution(s);
      const lines = [
        `${sessionLabel(s)} [${s.session_id}]${attribution ? ` [${attribution}]` : ""}${s.session_cwd ? ` (${s.session_cwd})` : ""}: ${fmtUsd(s.cost_usd)} | ${s.total_tokens.toLocaleString()} tok | cache ${s.cache_hit_pct.toFixed(1)}% | ${s.turns} turns`,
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

function formatProjectsCopy(projects: UsageProjectRow[], all: UsageProjectRow[]): string {
  if (!projects.length) return "No project usage recorded.";
  return projects
    .map((p) => {
      const { name, place } = usageProjectLabel(p, all);
      const lines = [
        `${name}${place ? ` [${place}]` : ""} (${p.project_key}): ${fmtUsd(p.cost_usd)} | ${p.total_tokens.toLocaleString()} tok | cache ${p.cache_hit_pct.toFixed(1)}% | ${p.turns} turns | ${p.sessions_count} sessions`,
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
          const attribution = sessionAttribution(s);
          lines.push(
            `    - ${sessionLabel(s)} [${s.session_id}]${attribution ? ` [${attribution}]` : ""}${s.session_cwd ? ` (${s.session_cwd})` : ""}: ${fmtUsd(s.cost_usd)} | ${s.total_tokens.toLocaleString()} tok | cache ${s.cache_hit_pct.toFixed(1)}% | ${s.turns} turns`,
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
  const initialRange = useMemo(loadSavedDateRange, []);
  const [fromDay, setFromDay] = useState<string>(initialRange.from);
  const [toDay, setToDay] = useState<string>(initialRange.to);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [calPickingEnd, setCalPickingEnd] = useState(false);
  const [calError, setCalError] = useState<string | null>(null);
  const [calMonth, setCalMonth] = useState<{ year: number; month: number }>(() => {
    const anchor = initialRange.from || initialRange.to || localTodayIso();
    const [y, m] = anchor.split("-").map(Number);
    return { year: y, month: m - 1 };
  });
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(() => readLocal(STORAGE_PROJECT_KEY) ?? "");
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() => {
    const savedProj = readLocal(STORAGE_PROJECT_KEY) ?? "";
    return savedProj ? (readLocal(STORAGE_SESSION_KEY) ?? "") : "";
  });
  const [treeFilter, setTreeFilter] = useState("");
  const [data, setData] = useState<UsageApiResponse | null>(null);
  const [activeDaysScopeKey, setActiveDaysScopeKey] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [daemonStatuspagePort, setDaemonStatuspagePort] = useState<number | null>(null);
  const [daemonStatuspageBind, setDaemonStatuspageBind] = useState<string | null>(null);
  const [daemonLanHost, setDaemonLanHost] = useState<string | null>(null);
  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined;

  // All sections collapsed by default (DoD #4).
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [topOpen, setTopOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [kindsOpen, setKindsOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(loadSavedExpandedProjects);
  const [expandedPeerGroups, setExpandedPeerGroups] = useState<Set<string>>(loadSavedExpandedPeerGroups);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeDaysScopeKeyRef = useRef<string>("");
  const lastAutoExpandedOuterRef = useRef<string>("");
  const lastAutoExpandedPeerRef = useRef<string>("");
  const hasCustomRange = Boolean(fromDay || toDay);
  const currentScopeKey = selectedProjectKey
    ? `${selectedProjectKey}\0${selectedSessionId || ""}`
    : "";

  useEffect(() => {
    writeLocal(STORAGE_PERIOD_KEY, period);
  }, [period]);

  useEffect(() => {
    writeLocal(STORAGE_FROM_KEY, fromDay);
    writeLocal(STORAGE_TO_KEY, toDay);
  }, [fromDay, toDay]);

  useEffect(() => {
    writeLocal(STORAGE_PROJECT_KEY, selectedProjectKey);
    writeLocal(STORAGE_SESSION_KEY, selectedProjectKey ? selectedSessionId : "");
  }, [selectedProjectKey, selectedSessionId]);

  // Auto-expand the owning project & peer group when a peer selection is restored on reload
  // or moves between parent and orphan groups after a date-range filter change, without
  // fighting subsequent manual collapse while the resolved container is unchanged.
  useEffect(() => {
    if (!selectedProjectKey || !selectedSessionId) {
      lastAutoExpandedOuterRef.current = "";
      lastAutoExpandedPeerRef.current = "";
      return;
    }
    if (!data) return;
    const proj = data.projects.find((p) => p.project_key === selectedProjectKey);
    if (!proj) return;

    const outerTarget = `${selectedProjectKey}\0${selectedSessionId}`;
    if (lastAutoExpandedOuterRef.current !== outerTarget) {
      lastAutoExpandedOuterRef.current = outerTarget;
      setExpandedProjects((prev) => {
        if (prev.has(selectedProjectKey)) return prev;
        const next = new Set(prev);
        next.add(selectedProjectKey);
        writeLocal(STORAGE_EXPANDED_PROJECTS_KEY, JSON.stringify(Array.from(next)));
        return next;
      });
    }

    const grouped = groupUsageSessions(proj.sessions);
    let peerGroupToOpen = "";
    for (const node of grouped.nodes) {
      if (node.peers.some((peer) => sessionKeyOf(peer) === selectedSessionId || peer.session_id === selectedSessionId)) {
        const parentExpandId = (node.session.session_id || "").trim() || sessionKeyOf(node.session);
        peerGroupToOpen = usageParentPeersKey(selectedProjectKey, parentExpandId);
        break;
      }
    }
    if (
      !peerGroupToOpen &&
      grouped.orphanPeers.some((peer) => sessionKeyOf(peer) === selectedSessionId || peer.session_id === selectedSessionId)
    ) {
      peerGroupToOpen = usageOrphanPeersKey(selectedProjectKey);
    }
    const peerTarget = `${selectedProjectKey}\0${selectedSessionId}\0${peerGroupToOpen}`;
    if (lastAutoExpandedPeerRef.current === peerTarget) return;
    lastAutoExpandedPeerRef.current = peerTarget;
    if (peerGroupToOpen) {
      setExpandedPeerGroups((prev) => {
        if (prev.has(peerGroupToOpen)) return prev;
        const next = new Set(prev);
        next.add(peerGroupToOpen);
        persistExpandedPeerGroups(next);
        return next;
      });
    }
  }, [data, selectedProjectKey, selectedSessionId]);

  const fetchUsage = useCallback(
    async (
      targetPeriod: UsagePeriod,
      targetFrom: string,
      targetTo: string,
      targetProject = "",
      targetSession = "",
    ) => {
      abortRef.current?.abort();
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      abortRef.current = controller;
      const reqSeq = ++requestSeqRef.current;
      const scopeKey = targetProject ? `${targetProject}\0${targetSession || ""}` : "";

      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams();
        if (targetFrom || targetTo) {
          if (targetFrom) qs.set("from", targetFrom);
          if (targetTo) qs.set("to", targetTo);
        } else {
          qs.set("period", targetPeriod);
        }
        if (targetProject) {
          qs.set("active_days_project", targetProject);
          if (targetSession) qs.set("active_days_session", targetSession);
        }
        const res = await fetch(`/api/usage?${qs.toString()}`, {
          cache: "no-store",
          signal: controller?.signal,
        });
        const body = await res.json();
        if (reqSeq !== requestSeqRef.current) return;
        if (!res.ok) {
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        const prevScopeKey = activeDaysScopeKeyRef.current;
        activeDaysScopeKeyRef.current = scopeKey;
        setActiveDaysScopeKey(scopeKey);
        setData(body as UsageApiResponse);
        if (scopeKey !== prevScopeKey && !targetFrom && !targetTo) {
          const days = Array.isArray(body?.active_days) ? body.active_days : [];
          const latest = days.length > 0 ? days[days.length - 1] : "";
          if (isValidIsoDay(latest)) {
            const [y, m] = latest.split("-").map(Number);
            setCalMonth({ year: y, month: m - 1 });
          }
        }
        log.debug("loaded usage data", {
          period: targetPeriod,
          from: targetFrom || null,
          to: targetTo || null,
          activeDaysProject: targetProject || null,
          activeDaysSession: targetSession || null,
          projects: body?.totals?.projects ?? 0,
          models: Array.isArray(body?.models) ? body.models.length : 0,
        });
      } catch (err: any) {
        if (reqSeq !== requestSeqRef.current || err?.name === "AbortError") return;
        const msg = String(err?.message ?? err ?? "Failed to load usage");
        log.warn("failed to load /api/usage", {
          period: targetPeriod,
          from: targetFrom || null,
          to: targetTo || null,
          error: msg,
        });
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
    void fetchUsage(period, fromDay, toDay, selectedProjectKey, selectedProjectKey ? selectedSessionId : "");
    return () => {
      abortRef.current?.abort();
    };
  }, [period, fromDay, toDay, fetchUsage]);

  useEffect(() => {
    if (!calendarOpen) return;
    if (activeDaysScopeKeyRef.current === currentScopeKey) return;
    void fetchUsage(period, fromDay, toDay, selectedProjectKey, selectedProjectKey ? selectedSessionId : "");
  }, [calendarOpen, currentScopeKey, period, fromDay, toDay, selectedProjectKey, selectedSessionId, fetchUsage]);

  useEffect(() => {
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
        setDaemonStatuspageBind(typeof sp?.bind === "string" && sp.bind ? sp.bind : null);
        setDaemonLanHost(typeof body?.lanHost === "string" && body.lanHost ? body.lanHost : null);
      })
      .catch(() => {
        if (!cancelled) {
          setDaemonStatuspagePort(null);
          setDaemonStatuspageBind(null);
          setDaemonLanHost(null);
        }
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

  const togglePeerGroupExpand = (groupKey: string) => {
    setExpandedPeerGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      persistExpandedPeerGroups(next);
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
    const proj = data?.projects.find((p) => p.project_key === projectKey);
    if (proj) {
      const grouped = groupUsageSessions(proj.sessions);
      let peerGroupToOpen = "";
      for (const node of grouped.nodes) {
        if (node.peers.some((peer) => sessionKeyOf(peer) === sessionId || peer.session_id === sessionId)) {
          const parentExpandId = (node.session.session_id || "").trim() || sessionKeyOf(node.session);
          peerGroupToOpen = usageParentPeersKey(projectKey, parentExpandId);
          break;
        }
      }
      if (!peerGroupToOpen && grouped.orphanPeers.some((peer) => sessionKeyOf(peer) === sessionId || peer.session_id === sessionId)) {
        peerGroupToOpen = usageOrphanPeersKey(projectKey);
      }
      if (peerGroupToOpen) {
        setExpandedPeerGroups((prev) => {
          if (prev.has(peerGroupToOpen)) return prev;
          const next = new Set(prev);
          next.add(peerGroupToOpen);
          persistExpandedPeerGroups(next);
          return next;
        });
      }
    }
  };

  const projectDisplayName = useMemo(() => {
    if (activeProject) return usageProjectLabel(activeProject, data?.projects ?? []).name;
    if (!selectedProjectKey) return "";
    return selectedProjectKey.split(/[\\/]/).filter(Boolean).pop() ?? selectedProjectKey;
  }, [activeProject, data, selectedProjectKey]);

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
        cacheMisses: activeSession?.cache_misses,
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
        cacheMisses: activeProject?.cache_misses,
      };
    }
    return {
      scopeTitle: "All Projects",
      totals: data.totals,
      models: data.models,
      kinds: data.kinds ?? [],
      cacheMisses: data.cache_misses,
    };
  }, [data, selectedProjectKey, selectedSessionId, activeProject, activeSession, projectDisplayName, sessionDisplayName]);

  const statuspageUsageUrl = buildStatuspageUsageUrl(
    session.statuspagePort || daemonStatuspagePort || null,
    browserHostname,
    {
      period,
      from: fromDay || null,
      to: toDay || null,
      project: selectedProjectKey || null,
      session: selectedProjectKey && selectedSessionId ? selectedSessionId : null,
    },
    daemonStatuspageBind,
    daemonLanHost,
  );

  const scopedActiveDays = useMemo(() => {
    if (!data || !Array.isArray(data.active_days)) return [];
    if (activeDaysScopeKey !== currentScopeKey) return [];
    return data.active_days;
  }, [data, activeDaysScopeKey, currentScopeKey]);

  const activeDaysSet = useMemo(() => new Set(scopedActiveDays), [scopedActiveDays]);
  const calendarCells = useMemo(() => buildCalendarMonthCells(calMonth.year, calMonth.month), [calMonth.year, calMonth.month]);
  const activeRangeLabel = useMemo(
    () => formatUsageRangeLabel(data?.period ?? period, data?.date_range ?? { from: fromDay || null, to: toDay || null }),
    [data?.period, data?.date_range, period, fromDay, toDay],
  );
  const calendarTriggerLabel = useMemo(() => {
    if (!hasCustomRange) return "Dates";
    if (fromDay && toDay) return fromDay === toDay ? fromDay : `${fromDay} → ${toDay}`;
    return fromDay ? `From ${fromDay}` : `Until ${toDay}`;
  }, [hasCustomRange, fromDay, toDay]);
  const calendarCopyText = useMemo(() => {
    return [
      `Selected Range: ${activeRangeLabel}`,
      `Active Usage Days (${scopedActiveDays.length}): ${scopedActiveDays.length > 0 ? scopedActiveDays.join(", ") : "none"}`,
    ].join("\n");
  }, [activeRangeLabel, scopedActiveDays]);

  const toggleCalendarOpen = () => {
    setCalendarOpen((prev) => {
      const next = !prev;
      setCalError(null);
      if (next) {
        const latestActive = scopedActiveDays.length > 0 ? scopedActiveDays[scopedActiveDays.length - 1] : "";
        const anchor =
          (isValidIsoDay(fromDay) ? fromDay : "") ||
          (isValidIsoDay(toDay) ? toDay : "") ||
          (isValidIsoDay(latestActive) ? latestActive : "") ||
          localTodayIso();
        const [y, m] = anchor.split("-").map(Number);
        setCalMonth({ year: y, month: m - 1 });
      } else {
        setCalPickingEnd(false);
      }
      return next;
    });
  };

  const handleSelectPreset = (nextPeriod: UsagePeriod) => {
    setPeriod(nextPeriod);
    setFromDay("");
    setToDay("");
    setCalPickingEnd(false);
    setCalError(null);
  };

  const handleCalendarDayClick = (clickedDay: string) => {
    setCalError(null);
    const next = nextDateRangeOnDayClick({ from: fromDay, to: toDay, pickingEnd: calPickingEnd }, clickedDay);
    setFromDay(next.from);
    setToDay(next.to);
    setCalPickingEnd(next.pickingEnd);
  };

  const handleDateInputChange = (which: "from" | "to", value: string) => {
    const cleaned = value.trim();
    const nextFrom = which === "from" ? cleaned : fromDay;
    const nextTo = which === "to" ? cleaned : toDay;
    if (cleaned && !isValidIsoDay(cleaned)) {
      setCalError(`Invalid ${which} date (expected YYYY-MM-DD)`);
      return;
    }
    if (nextFrom && nextTo && nextFrom > nextTo) {
      setCalError("From date must be on or before To date");
      return;
    }
    setCalError(null);
    setCalPickingEnd(false);
    setFromDay(nextFrom);
    setToDay(nextTo);
    const anchor = cleaned || nextFrom || nextTo;
    if (anchor && isValidIsoDay(anchor)) {
      const [y, m] = anchor.split("-").map(Number);
      setCalMonth({ year: y, month: m - 1 });
    }
  };

  const handleClearDateRange = () => {
    setFromDay("");
    setToDay("");
    setCalPickingEnd(false);
    setCalError(null);
  };

  const shiftCalMonth = (delta: number) => {
    setCalMonth((prev) => {
      let nextMonth = prev.month + delta;
      let nextYear = prev.year;
      if (nextMonth < 0) {
        nextMonth = 11;
        nextYear -= 1;
      } else if (nextMonth > 11) {
        nextMonth = 0;
        nextYear += 1;
      }
      return { year: nextYear, month: nextMonth };
    });
  };

  const visibleTreeProjects = useMemo(() => {
    const all = data?.projects ?? [];
    const q = treeFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((p) => {
      const { name, place } = usageProjectLabel(p, all);
      return `${name} ${place} ${p.project_key}`.toLowerCase().includes(q);
    });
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
    return formatProjectsCopy(data.projects.slice(0, 5), data.projects);
  }, [data, selectedProjectKey, selectedSessionId, activeProject, activeSession, sessionDisplayName]);

  const treeCopyText = useMemo(() => {
    if (!data) return "";
    return formatProjectsCopy(data.projects, data.projects);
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
        formatTotalsCopy(scoped.scopeTitle, activeRangeLabel, scoped.totals),
        ...formatCacheMissesCopy(scoped.cacheMisses),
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
        formatTotalsCopy(scoped.scopeTitle, activeRangeLabel, scoped.totals),
        ...formatCacheMissesCopy(scoped.cacheMisses),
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
      formatTotalsCopy(scoped.scopeTitle, activeRangeLabel, scoped.totals),
      ...formatCacheMissesCopy(scoped.cacheMisses),
      "",
      `Models (${scoped.models.length}):`,
      formatModelsCopy(scoped.models),
      ...(scoped.kinds.length > 0 ? ["", `By Source (${scoped.kinds.length}):`, formatKindsCopy(scoped.kinds)] : []),
      "",
      `Projects (${data.projects.length}):`,
      treeCopyText,
    ].join("\n");
  }, [data, scoped, activeRangeLabel, selectedProjectKey, selectedSessionId, activeProject, activeSession, sessionDisplayName, treeCopyText]);

  const todayIso = localTodayIso();

  return (
    <div className="p-3 space-y-3 text-xs overflow-x-hidden" data-testid="usage-panel">
      {/* Header toolbar: period selector (default: Today), calendar picker, Refresh, Copy All */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Usage period">
          {PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => handleSelectPreset(p.id)}
              className={cn(
                "px-2 py-0.5 rounded text-[11px] font-medium border transition-colors",
                !hasCustomRange && period === p.id
                  ? "bg-primary/15 text-foreground border-primary/50"
                  : "bg-muted/30 text-muted-foreground border-border hover:text-foreground",
              )}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            data-testid="usage-calendar-trigger"
            aria-expanded={calendarOpen}
            onClick={toggleCalendarOpen}
            title="Pick a single day or date range"
            className={cn(
              "inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border transition-colors",
              hasCustomRange
                ? "bg-primary/15 text-foreground border-primary/50"
                : "bg-muted/30 text-muted-foreground border-border hover:text-foreground",
            )}
          >
            <Calendar className="h-3 w-3 shrink-0" />
            <span>{calendarTriggerLabel}</span>
          </button>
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
            onClick={() =>
              void fetchUsage(period, fromDay, toDay, selectedProjectKey, selectedProjectKey ? selectedSessionId : "")
            }
            disabled={loading}
            title="Refresh usage data"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50"
          >
            <RefreshCw className={cn("h-2.5 w-2.5", loading && "animate-spin")} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Collapsible calendar day & date-range picker (collapsed by default) */}
      {calendarOpen && (
        <div
          className="border border-border rounded-md bg-card/60 p-2.5 space-y-2"
          data-testid="usage-calendar-popover"
        >
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() => shiftCalMonth(-1)}
                className="p-1 rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground"
              >
                <ChevronLeft className="h-3 w-3" />
              </button>
              <span className="font-mono text-[11px] font-semibold text-foreground px-1" data-testid="usage-cal-month-label">
                {MONTH_NAMES[calMonth.month]} {calMonth.year}
              </span>
              <button
                type="button"
                aria-label="Next month"
                onClick={() => shiftCalMonth(1)}
                className="p-1 rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground"
              >
                <ChevronRight className="h-3 w-3" />
              </button>
            </div>
            <CopyButton
              text={calendarCopyText}
              title="Copy date range and active days"
              onCopied={() => notify?.("Copied usage date range")}
            />
          </div>

          <div className="grid grid-cols-7 gap-0.5 text-center font-mono text-[10px] text-muted-foreground">
            {WEEKDAYS.map((wd) => (
              <span key={wd} className="py-0.5">
                {wd}
              </span>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-0.5" data-testid="usage-cal-grid">
            {calendarCells.map((cell, idx) => {
              if (!cell.day) {
                return <span key={`empty-${idx}`} className="h-6" aria-hidden="true" />;
              }
              const hasUsage = activeDaysSet.has(cell.day);
              const isSelected = cell.day === fromDay || cell.day === toDay;
              const isInRange =
                !isSelected &&
                Boolean(
                  (fromDay && toDay && cell.day > fromDay && cell.day < toDay) ||
                    (fromDay && !toDay && cell.day > fromDay) ||
                    (!fromDay && toDay && cell.day < toDay),
                );
              const isToday = cell.day === todayIso;
              return (
                <button
                  key={cell.day}
                  type="button"
                  data-cal-day={cell.day}
                  data-active-day={hasUsage ? "true" : "false"}
                  aria-pressed={isSelected}
                  title={hasUsage ? `${cell.day} (has recorded usage)` : cell.day}
                  onClick={() => handleCalendarDayClick(cell.day)}
                  className={cn(
                    "relative h-6 rounded font-mono text-[10px] border transition-colors flex items-center justify-center",
                    isSelected
                      ? "bg-primary text-primary-foreground border-primary font-bold"
                      : isInRange
                        ? "bg-primary/20 text-foreground border-primary/30"
                        : isToday
                          ? "border-border text-foreground bg-muted/30"
                          : "border-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                    hasUsage && !isSelected && "text-foreground font-semibold",
                  )}
                >
                  <span>{cell.dayNum}</span>
                  {hasUsage && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute bottom-0.5 left-1/2 -translate-x-1/2 h-1 w-1 rounded-full",
                        isSelected ? "bg-primary-foreground" : "bg-green-500",
                      )}
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-2 pt-2 border-t border-border">
            <label className="flex flex-col gap-0.5 text-[10px] font-mono text-muted-foreground">
              <span>From</span>
              <input
                type="date"
                aria-label="From date"
                data-testid="usage-date-from"
                value={fromDay}
                onChange={(e) => handleDateInputChange("from", e.target.value)}
                className="px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[11px]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[10px] font-mono text-muted-foreground">
              <span>To</span>
              <input
                type="date"
                aria-label="To date"
                data-testid="usage-date-to"
                value={toDay}
                onChange={(e) => handleDateInputChange("to", e.target.value)}
                className="px-1.5 py-0.5 rounded border border-border bg-background text-foreground font-mono text-[11px]"
              />
            </label>
          </div>

          {calError && (
            <div className="text-[10px] font-mono text-red-400" data-testid="usage-cal-error">
              {calError}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-muted-foreground">
            <span>{calPickingEnd ? "Click a 2nd day for range" : "Click 1 day or 2 for range"}</span>
            <button
              type="button"
              data-testid="usage-date-clear"
              onClick={handleClearDateRange}
              className="px-1.5 py-0.5 rounded border border-border bg-muted/40 text-muted-foreground hover:text-foreground"
            >
              Clear
            </button>
          </div>
        </div>
      )}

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
            {activeProject && <ProjectPlace project={activeProject} />}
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
                  No recorded usage for <b>{scoped.scopeTitle}</b> in <b>{activeRangeLabel}</b>.
                </span>
                <div className="flex items-center gap-1.5">
                  {(period !== "all" || hasCustomRange) && (
                    <button
                      type="button"
                      className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-background/40 hover:bg-background/70 text-[10px]"
                      onClick={() => handleSelectPreset("all")}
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
                text={formatTotalsCopy(scoped.scopeTitle, activeRangeLabel, scoped.totals)}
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
                {scoped.cacheMisses && scoped.cacheMisses.judged > 0 && (
                  <div data-testid="usage-cache-misses" className="space-y-0.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground" title="Turns where most of the repeated input was not cached">
                        Cache Misses
                      </span>
                      <span>
                        {scoped.cacheMisses.misses.toLocaleString()} of {scoped.cacheMisses.judged.toLocaleString()} turns (
                        {scoped.cacheMisses.miss_pct.toFixed(1)}%)
                      </span>
                    </div>
                    {scoped.cacheMisses.causes.slice(0, 5).map((c) => (
                      <div key={c.cause} className="flex justify-between gap-2 pl-3 text-muted-foreground">
                        <span className="break-all">{c.cause}</span>
                        <span className="shrink-0">
                          {c.misses.toLocaleString()} · {fmtTok(c.uncached_tokens)} tok
                        </span>
                      </div>
                    ))}
                  </div>
                )}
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
                    {activeSession?.parent_session_id && (
                      <div className="break-all">
                        <span className="text-foreground font-semibold">parent:</span> {activeSession.parent_session_id}
                      </div>
                    )}
                    {activeSession && sessionAttribution(activeSession) && (
                      <div className="break-all">
                        <span className="text-foreground font-semibold">machine:</span> {sessionAttribution(activeSession)}
                      </div>
                    )}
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
                          {sessionAttribution(s) && (
                            <div className="font-mono text-[10px] text-muted-foreground break-all">{sessionAttribution(s)}</div>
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
                        <span className="font-medium text-foreground break-all">
                          {usageProjectLabel(p, data.projects).name} <ProjectPlace project={p} />
                        </span>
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
                              aria-label={`Toggle sessions for ${usageProjectLabel(p, data.projects).name}`}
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
                              <span className="break-all">
                                {usageProjectLabel(p, data.projects).name} <ProjectPlace project={p} />
                              </span>
                              <span className="text-green-500 shrink-0">{fmtUsd(p.cost_usd)}</span>
                            </button>
                          </div>
                          {isExpanded && (() => {
                            const grouped = groupUsageSessions(p.sessions);
                            const hasNestedGroups =
                              grouped.nodes.some((n) => n.peers.length > 0) || grouped.orphanPeers.length > 0;
                            const renderSessionBtn = (
                              s: UsageSessionRow,
                              nestedProps?: { nestedUnder?: string; nestedUnderProject?: string; peerBadge?: { count: number; costUsd: number } },
                            ) => {
                              const sKey = sessionKeyOf(s);
                              const isSessActive =
                                selectedProjectKey === p.project_key && selectedSessionId === sKey;
                              return (
                                <button
                                  key={sKey}
                                  type="button"
                                  data-usage-nested-under={nestedProps?.nestedUnder}
                                  data-usage-nested-under-project={nestedProps?.nestedUnderProject}
                                  onClick={() => selectSession(p.project_key, sKey)}
                                  className={cn(
                                    "flex-1 min-w-0 w-full flex flex-col gap-0.5 px-1.5 py-0.5 rounded text-left font-mono text-[10px] transition-colors",
                                    isSessActive
                                      ? "bg-primary/15 text-foreground font-semibold"
                                      : "text-muted-foreground hover:text-foreground hover:bg-accent/20",
                                  )}
                                >
                                  <div className="flex items-center justify-between gap-2 w-full">
                                    <span className="break-all">{sessionLabel(s)}</span>
                                    <span className="flex items-center gap-1.5 shrink-0">
                                      {nestedProps?.peerBadge && (
                                        <span
                                          data-testid="usage-peer-count-badge"
                                          className="text-[9px] px-1 rounded bg-muted/70 text-muted-foreground border border-border/60"
                                          title={`${nestedProps.peerBadge.count} ${nestedProps.peerBadge.count === 1 ? "peer" : "peers"} · ${fmtUsd(nestedProps.peerBadge.costUsd)}`}
                                        >
                                          {nestedProps.peerBadge.count} {nestedProps.peerBadge.count === 1 ? "peer" : "peers"}
                                        </span>
                                      )}
                                      <span className="text-green-500">{fmtUsd(s.cost_usd)}</span>
                                    </span>
                                  </div>
                                  {s.session_name && (
                                    <span className="text-[9px] text-muted-foreground/80 break-all">{s.session_id}</span>
                                  )}
                                  {sessionAttribution(s) && (
                                    <span className="text-[9px] text-muted-foreground/80 break-all">{sessionAttribution(s)}</span>
                                  )}
                                </button>
                              );
                            };
                            return (
                              <div className="pl-5 space-y-0.5">
                                {grouped.nodes.map((node) => {
                                  const s = node.session;
                                  const sKey = sessionKeyOf(s);
                                  const peerCount = node.peers.length;
                                  const peerNoun = peerCount === 1 ? "peer" : "peers";
                                  const parentExpandId = (s.session_id || "").trim() || sKey;
                                  const peerGroupKey = usageParentPeersKey(p.project_key, parentExpandId);
                                  const peersExpanded = peerCount > 0 && expandedPeerGroups.has(peerGroupKey);
                                  return (
                                    <div key={sKey} data-usage-parent-node={sKey} className="space-y-0.5">
                                      <div className="flex items-start gap-0.5">
                                        {peerCount > 0 ? (
                                          <button
                                            type="button"
                                            data-toggle-usage-peers={peerGroupKey}
                                            aria-expanded={peersExpanded}
                                            aria-label={
                                              peersExpanded
                                                ? `Collapse ${peerCount} ${peerNoun} for ${sessionLabel(s)}`
                                                : `Expand ${peerCount} ${peerNoun} for ${sessionLabel(s)}`
                                            }
                                            title={
                                              peersExpanded
                                                ? `Collapse ${peerCount} ${peerNoun}`
                                                : `Expand ${peerCount} ${peerNoun} (${fmtUsd(node.peersCostUsd)})`
                                            }
                                            onClick={() => togglePeerGroupExpand(peerGroupKey)}
                                            className="p-0.5 mt-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent/30 shrink-0"
                                          >
                                            {peersExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                                          </button>
                                        ) : hasNestedGroups ? (
                                          <span className="w-4 shrink-0" aria-hidden="true" />
                                        ) : null}
                                        {renderSessionBtn(s, {
                                          peerBadge: peerCount > 0 ? { count: peerCount, costUsd: node.peersCostUsd } : undefined,
                                        })}
                                      </div>
                                      {peersExpanded && (
                                        <div
                                          data-usage-nested-peers={sKey}
                                          className="pl-3 ml-2 border-l border-border/70 space-y-0.5"
                                        >
                                          {node.peers.map((peer) =>
                                            renderSessionBtn(peer, { nestedUnder: sKey }),
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                                {grouped.orphanPeers.length > 0 && (() => {
                                  const orphanKey = usageOrphanPeersKey(p.project_key);
                                  const orphanExpanded = expandedPeerGroups.has(orphanKey);
                                  const orphanCount = grouped.orphanPeers.length;
                                  const orphanNoun = orphanCount === 1 ? "peer" : "peers";
                                  return (
                                    <div data-usage-orphan-peers={p.project_key} className="space-y-0.5 pt-0.5">
                                      <button
                                        type="button"
                                        data-toggle-usage-peers={orphanKey}
                                        aria-expanded={orphanExpanded}
                                        aria-label={
                                          orphanExpanded
                                            ? `Collapse ${orphanCount} project ${orphanNoun}`
                                            : `Expand ${orphanCount} project ${orphanNoun}`
                                        }
                                        title={`${orphanCount} ${orphanNoun} · ${fmtUsd(grouped.orphanPeersCostUsd)}`}
                                        onClick={() => togglePeerGroupExpand(orphanKey)}
                                        className="w-full flex items-center gap-1 px-1 py-0.5 rounded text-left font-mono text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/20"
                                      >
                                        {orphanExpanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                                        <span className="flex-1 min-w-0 truncate">Peers ({orphanCount})</span>
                                        <span className="text-green-500 shrink-0">{fmtUsd(grouped.orphanPeersCostUsd)}</span>
                                      </button>
                                      {orphanExpanded && (
                                        <div
                                          data-usage-nested-under-project={p.project_key}
                                          className="pl-3 ml-2 border-l border-border/70 space-y-0.5"
                                        >
                                          {grouped.orphanPeers.map((peer) =>
                                            renderSessionBtn(peer, { nestedUnderProject: p.project_key }),
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()}
                              </div>
                            );
                          })()}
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
