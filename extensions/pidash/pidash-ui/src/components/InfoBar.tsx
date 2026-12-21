import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, GitBranch, GitFork, Brain, Bot, Check, ChevronDown, Folder, ListTodo, Radio, Database, Plug, Settings2, Archive, MessageSquareText, BarChart3 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { CopyButton } from "@/components/CopyButton";
import { cn } from "@/lib/utils";
import type { SessionInfo, TokenUsage } from "@/types";
import type { PanelTab } from "@/components/SidePanel";
import { formatCompactTotal, formatExactTotal } from "@/lib/format-total";
import { formatSessionCostTooltip, formatSessionCostUsd } from "../../../../shared/session-usage.ts";
import { createLogger } from "@/lib/create-logger";
import { supportsReasoning, THINKING_LEVELS } from "@/lib/model-capabilities";
import {
  buildStatuspageUrl,
  deriveStatuspageRepoSlug,
  resolveCrossDaemonHost,
} from "@/lib/pidash-ux-helpers";
export { buildStatuspageUrl, deriveStatuspageRepoSlug };

const log = createLogger("InfoBar");

function fk(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
}

interface Props {
  session: SessionInfo;
  model: string;
  tokens: TokenUsage | null;
  send: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  activePanel: PanelTab | null;
  onOpenPanel: (tab: PanelTab) => void;
  onCompact: () => void;
}

interface ProjectSession {
  path: string;
  id: string;
  name?: string;
  cwd?: string;
  firstMessage?: string;
  modified?: string;
}

/** Build the pidiff deep-link URL targeting the active session's worktree and branch (null if unreachable remotely). */
export function buildPidiffUrl(
  session: Pick<SessionInfo, "diffPort" | "sessionId" | "cwd" | "branch">,
  browserHostname?: string | null,
  targetBind?: string | null,
  lanHost?: string | null,
): string | null {
  const parts: string[] = [];
  if (session.sessionId) parts.push(`session=${encodeURIComponent(session.sessionId)}`);
  if (session.cwd) parts.push(`worktree=${encodeURIComponent(session.cwd)}`);
  if (session.branch) parts.push(`branch=${encodeURIComponent(session.branch)}`);
  const effectiveHostname =
    browserHostname !== undefined
      ? browserHostname
      : (typeof window !== "undefined" ? window.location?.hostname : undefined);
  const host = resolveCrossDaemonHost(effectiveHostname, "localhost", targetBind, lanHost);
  if (!host) return null;
  return `http://${host}:${session.diffPort}/${parts.length ? `?${parts.join("&")}` : ""}`;
}



interface DaemonPiWsInfo {
  running: boolean;
  healthy: boolean;
  status: string;
  port: number | null;
  bind: string;
  pid: number | null;
  sessions: number;
  peers: number;
  clients: number;
  protocolVersion: number | null;
  url: string | null;
}

export function InfoBar({ session, model, tokens, send, onMessage, activePanel, onOpenPanel, onCompact }: Props) {
  const inactive = !session.active;
  const isReadOnlySubagent = session.subagentChild === true;
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [projectSessions, setProjectSessions] = useState<ProjectSession[]>([]);
  const [thinkingLevel, setThinkingLevel] = useState(session.thinkingLevel || "medium");

  // Sync thinkingLevel from session prop when it changes
  useEffect(() => {
    if (session.thinkingLevel) setThinkingLevel(session.thinkingLevel);
  }, [session.thinkingLevel]);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [asyncAgents, setAsyncAgents] = useState<{
    count: number;
    agents: string;
    jobs: Array<{ id: string; name: string; agent: string; task: string; status: string; startedAt: number; mode?: "sync" | "async"; currentTool?: string }>;
  }>({ count: 0, agents: "", jobs: [] });
  const [cronTasks, setCronTasks] = useState<{
    count: number;
    tasks: Array<{ id: string; description: string; schedule: string; lastRun?: number; nextRun?: number; leader?: boolean; paused?: boolean }>;
  }>({ count: 0, tasks: [] });
  const [podmanBuild, setPodmanBuild] = useState<{ state: string; targetTag?: string | null; logPath?: string } | null>(null);
  const [daemonStatuspagePort, setDaemonStatuspagePort] = useState<number | null>(null);
  const [daemonStatuspageBind, setDaemonStatuspageBind] = useState<string | null>(null);
  const [daemonStatuspageAutoRefresh, setDaemonStatuspageAutoRefresh] = useState<{
    enabled: boolean;
    intervalMinutes: number;
  } | null>(null);
  const [daemonPidiffBind, setDaemonPidiffBind] = useState<string | null>(null);
  const [daemonLanHost, setDaemonLanHost] = useState<string | null>(null);
  const [daemonPiWs, setDaemonPiWs] = useState<DaemonPiWsInfo | null>(null);
  const [piWsOpen, setPiWsOpen] = useState(false);
  const browserHostname = typeof window !== "undefined" ? window.location?.hostname : undefined;
  const lastDaemonFetchAtRef = useRef<number>(0);
  const daemonFetchSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchDaemons = useCallback((opts?: { minIntervalMs?: number }) => {
    const minIntervalMs = opts?.minIntervalMs ?? 0;
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastDaemonFetchAtRef.current < minIntervalMs) return;
    lastDaemonFetchAtRef.current = now;
    const seq = ++daemonFetchSeqRef.current;
    const query = session.cwd ? `?cwd=${encodeURIComponent(session.cwd)}` : "";
    fetch(`/api/daemons${query}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!mountedRef.current || seq !== daemonFetchSeqRef.current || !data) return;
        const sp = data?.statuspage;
        if (sp?.running && typeof sp.port === "number" && sp.port > 0) {
          setDaemonStatuspagePort(sp.port);
        } else {
          setDaemonStatuspagePort(null);
        }
        setDaemonStatuspageBind(typeof sp?.bind === "string" && sp.bind ? sp.bind : null);
        const ar = sp?.autoRefresh;
        if (ar && typeof ar === "object") {
          setDaemonStatuspageAutoRefresh({
            enabled: Boolean(ar.enabled),
            intervalMinutes: typeof ar.intervalMinutes === "number" ? ar.intervalMinutes : 0,
          });
        } else {
          setDaemonStatuspageAutoRefresh(null);
        }
        const pd = data?.pidiff;
        setDaemonPidiffBind(typeof pd?.bind === "string" && pd.bind ? pd.bind : null);
        setDaemonLanHost(typeof data?.lanHost === "string" && data.lanHost ? data.lanHost : null);
        const ws = data?.piWs;
        if (ws && typeof ws === "object") {
          setDaemonPiWs({
            running: Boolean(ws.running),
            healthy: Boolean(ws.healthy),
            status: typeof ws.status === "string" ? ws.status : ws.running ? "ok" : "stopped",
            port: typeof ws.port === "number" ? ws.port : null,
            bind: typeof ws.bind === "string" ? ws.bind : "127.0.0.1",
            pid: typeof ws.pid === "number" ? ws.pid : null,
            sessions: typeof ws.sessions === "number" ? ws.sessions : 0,
            peers: typeof ws.peers === "number" ? ws.peers : 0,
            clients: typeof ws.clients === "number" ? ws.clients : 0,
            protocolVersion: typeof ws.protocolVersion === "number" ? ws.protocolVersion : null,
            url: typeof ws.url === "string" ? ws.url : null,
          });
        } else {
          setDaemonPiWs(null);
        }
      })
      .catch(() => {
        if (!mountedRef.current || seq !== daemonFetchSeqRef.current) return;
        setDaemonStatuspagePort(null);
        setDaemonStatuspageBind(null);
        setDaemonStatuspageAutoRefresh(null);
        setDaemonPidiffBind(null);
        setDaemonLanHost(null);
        setDaemonPiWs(null);
      });
  }, [session.cwd]);

  useEffect(() => {
    fetchDaemons();
    const onFocus = () => fetchDaemons({ minIntervalMs: 1500 });
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        fetchDaemons({ minIntervalMs: 1500 });
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchDaemons, session.statuspagePort, session.diffPort, activePanel]);

  const statuspageUrl = buildStatuspageUrl(
    session,
    daemonStatuspagePort,
    browserHostname,
    daemonStatuspageBind,
    daemonLanHost,
  );
  const pidiffUrl = session.diffPort
    ? buildPidiffUrl(session, browserHostname, daemonPidiffBind, daemonLanHost)
    : null;
  const filterRef = useRef<HTMLInputElement>(null);
  const thinkingButtonRef = useRef<HTMLButtonElement>(null);
  const thinkingOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const ctxWin = session.contextWindow || 1000000;
  const input = tokens?.input || 0;
  const output = tokens?.output || 0;
  const cache = tokens?.cacheRead || 0;
  const cacheWrite = tokens?.cacheWrite || 0;
  // Prompt size = everything that entered the window this turn. `input` is the
  // FRESH tokens only (cache reads are reported separately), so in a cached
  // session it is a few dozen tokens and the gauge read 0% everywhere.
  const promptTokens = input + cache + cacheWrite;
  const pct = (promptTokens / ctxWin) * 100;
  // Token accounting is the one place where a wrong number is invisible (a
  // percentage looks plausible at any value), so record the inputs whenever they
  // change — debug level, ordered, no per-render spam.
  const gaugeRef = useRef<string>("");
  const gaugeKey = `${input}:${cache}:${cacheWrite}:${ctxWin}`;
  if (gaugeRef.current !== gaugeKey) {
    gaugeRef.current = gaugeKey;
    log.debug("context gauge", {
      promptTokens, ctxWin, pct: Number(pct.toFixed(1)), input, cacheRead: cache, cacheWrite,
    });
  }
  const pctColor = pct > 80 ? "text-red-500" : pct > 50 ? "text-orange-400" : "";
  const sessionModel = model || session.model || "";
  // `session.model` carries the model ID; the discovered list carries the
  // display name. Resolve the name so a long id never becomes the label
  // (reconnect and session-switch paths only have the id). When only an id is
  // known, drop the provider prefix — "rits/deepseek-ai/DeepSeek-V4.1-Flash"
  // truncates to "rits/dee…" in a narrow slot while the leaf name stays legible.
  const displayModel = sessionModel
    ? models.find((m) => m.id === sessionModel)?.name || sessionModel.split("/").filter(Boolean).pop() || sessionModel
    : "—";

  // Reset async agents and cron tasks when session changes
  useEffect(() => {
    setAsyncAgents({ count: 0, agents: "", jobs: [] });
    setCronTasks({ count: 0, tasks: [] });
  }, [session.sessionId]);

  useEffect(() => {
    return onMessage((ev: any) => {
      if (ev.type === "models-list" && ev.models) {
        setModels(ev.models);
        // NEVER open the picker here: models-list is broadcast to every
        // connected browser, so opening on the event made the dropdown pop up
        // in tabs whose user never clicked it (any other tab, or automation,
        // requesting the list was enough). The click that asks for the list
        // already opens the menu; the response only fills it.
        log.debug("models list received", { count: ev.models.length });
      }
      if (ev.type === "update_info") {
        if (ev.thinkingLevel) setThinkingLevel(ev.thinkingLevel);
      }
      if (ev.type === "sessions-list" && ev.sessions) {
        setProjectSessions(ev.sessions);
      }
      if (ev.type === "async-status") {
        const newCount = ev.count || 0;
        const newAgents = ev.agents || "";
        const newJobs = ev.jobs || [];
        setAsyncAgents(prev => {
          // Compare the rows too: a sync agent's current tool changes without changing
          // the count or the agent names, and a stale tool is worse than a re-render.
          if (prev.count === newCount && prev.agents === newAgents && JSON.stringify(prev.jobs) === JSON.stringify(newJobs)) return prev;
          return { count: newCount, agents: newAgents, jobs: newJobs };
        });
      }
      if (ev.type === "cron-status") {
        setCronTasks({ count: ev.count || 0, tasks: ev.tasks || [] });
      }
      if (ev.type === "podman-build-status") {
        if (ev.state === "building" || ev.state === "ready") {
          setPodmanBuild({ state: ev.state, targetTag: ev.targetTag, logPath: ev.logPath });
        } else {
          setPodmanBuild(null);
        }
      }
    });
  }, [onMessage]);

  // Close menu on outside click or Escape
  useEffect(() => {
    if (!openMenu) { setFilter(""); return; }
    if (openMenu === "models") setTimeout(() => filterRef.current?.focus(), 50);
    if (openMenu === "thinking") {
      const currentIndex = Math.max(0, THINKING_LEVELS.indexOf(thinkingLevel as typeof THINKING_LEVELS[number]));
      setTimeout(() => thinkingOptionRefs.current[currentIndex]?.focus(), 0);
    }
    const close = () => { setOpenMenu(null); setFilter(""); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      if (openMenu === "thinking") thinkingButtonRef.current?.focus();
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", escape);
    };
  }, [openMenu, thinkingLevel]);

  const toggleMenu = useCallback((name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (openMenu === name) { setOpenMenu(null); return; }
    setOpenMenu(name);
    if (name === "models") send({ type: "pidash-command", command: "list-models", sessionId: session.sessionId });
    if (name === "sessions") send({ type: "pidash-command", command: "list-sessions", sessionId: session.sessionId });
  }, [openMenu, send, session.sessionId]);

  const pausedCronCount = cronTasks.tasks.filter((t) => t.paused).length;
  const activeCronCount = Math.max(0, cronTasks.count - pausedCronCount);
  const hasSessionCost =
    typeof session.sessionCostUsd === "number" &&
    Number.isFinite(session.sessionCostUsd) &&
    session.sessionCostUsd >= 0;
  const sessionCostLabel = hasSessionCost ? formatSessionCostUsd(session.sessionCostUsd!) : null;
  const sessionCostTooltip = hasSessionCost
    ? formatSessionCostTooltip(session.sessionCostUsd!, session.sessionUsageTotals)
    : undefined;

  return (
    <div
      data-testid="pidash-infobar"
      className={cn(
        "flex flex-col border-t border-border text-xs text-muted-foreground relative whitespace-nowrap shrink-0",
        inactive && "opacity-65 pointer-events-none",
      )}
    >
      {/* Row 1 — Primary controls & pinned actions. Wrapping cleanly on narrow
          center panes (e.g. 1280×800 with Sidebar + SidePanel open) prevents
          context stats from painting over the right-hand actions while staying
          single-line on wider viewports. */}
      <div
        data-testid="pidash-infobar-controls"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 max-md:gap-x-1.5 min-h-7 max-md:min-h-10 py-1 px-3 max-md:px-2 min-w-0"
      >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 max-w-full">
      {/* Model */}
      <div className="relative min-w-[4.5rem] max-w-[16rem] shrink max-md:min-w-0 max-md:max-w-[90px]">
        {isReadOnlySubagent ? (
          <span
            className="flex items-center gap-1 font-semibold text-foreground min-w-0 w-full cursor-default"
            title={displayModel}
          >
            <Bot className="h-3.5 w-3.5 shrink-0" /> <span className="truncate min-w-0">{displayModel}</span>
          </span>
        ) : (
        <button
          className="flex items-center gap-1 font-semibold text-foreground hover:text-primary transition-colors min-w-0 w-full"
          title={displayModel}
          aria-haspopup="dialog"
          aria-expanded={openMenu === "models"}
          aria-controls="model-menu"
          onClick={(e) => toggleMenu("models", e)}
        >
          <Bot className="h-3.5 w-3.5 shrink-0" /> <span className="truncate min-w-0">{displayModel}</span> <ChevronDown className="h-3 w-3 shrink-0" />
        </button>
        )}
        {!isReadOnlySubagent && openMenu === "models" && (
          <div
            id="model-menu"
            role="dialog"
            aria-label="Select model"
            className="absolute bottom-full left-0 mb-1 z-50 bg-card border border-border rounded-lg shadow-xl py-1 min-w-[200px] max-h-60 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-2 py-1">
              <input
                ref={openMenu === "models" ? filterRef : undefined}
                className="w-full px-2 py-1.5 text-sm bg-background border border-border rounded outline-none focus:border-primary font-mono"
                placeholder="Search models..."
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              />
            </div>
            {models.length === 0 && <div className="px-3 py-2 text-xs text-muted-foreground">Loading...</div>}
            {models.filter((m) => {
              if (!filter) return true;
              const f = filter.toLowerCase();
              return m.name?.toLowerCase().includes(f) || m.id?.toLowerCase().includes(f) || m.provider?.toLowerCase().includes(f);
            }).map((m) => (
              <button
                key={m.id}
                className={`w-full text-left px-3 py-1.5 text-sm hover:bg-accent transition-colors flex justify-between ${(m.name === displayModel || m.id === displayModel) ? "bg-accent/50" : ""}`}
                onClick={() => {
                  log.debug("model selected", { id: m.id, reasoning: m.reasoning });
                  send({ type: "pidash-command", sessionId: session.sessionId, command: "set-model", modelId: m.id });
                  setOpenMenu(null);
                }}
              >
                <span className="truncate">{m.name || m.id}</span>
                <span className="text-[10px] text-muted-foreground ml-2">{m.provider}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Thinking — compact on phones (icon + short level text) instead of
          hidden: it is the only browser control for set-thinking (Qodo R3). */}
      {supportsReasoning(session) && <div className="relative shrink-0 border-l border-border pl-2 max-md:border-l-0 max-md:pl-0">
        {isReadOnlySubagent ? (
          <span className="flex items-center gap-1 min-w-[3.75rem] cursor-default">
            <Brain className="h-3.5 w-3.5" /> <span className="max-md:text-[10px]">{thinkingLevel}</span>
          </span>
        ) : (
        <button
          ref={thinkingButtonRef}
          className="flex items-center gap-1 hover:text-primary transition-colors min-w-[3.75rem]"
          aria-haspopup="menu"
          aria-expanded={openMenu === "thinking"}
          aria-controls="thinking-level-menu"
          onClick={(e) => toggleMenu("thinking", e)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            e.stopPropagation();
            setOpenMenu("thinking");
          }}
        >
          <Brain className="h-3.5 w-3.5" /> <span className="max-md:text-[10px]">{thinkingLevel}</span> <ChevronDown className="h-3 w-3 max-md:hidden" />
        </button>
        )}
        {!isReadOnlySubagent && openMenu === "thinking" && (
          <div
            id="thinking-level-menu"
            role="menu"
            aria-label="Thinking level"
            className="absolute bottom-full left-0 mb-1 z-50 w-max min-w-28 bg-card border border-border rounded-lg shadow-xl py-1"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              const index = thinkingOptionRefs.current.indexOf(document.activeElement as HTMLButtonElement);
              let next = index;
              if (e.key === "ArrowDown") next = (index + 1) % THINKING_LEVELS.length;
              else if (e.key === "ArrowUp") next = (index - 1 + THINKING_LEVELS.length) % THINKING_LEVELS.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = THINKING_LEVELS.length - 1;
              else return;
              e.preventDefault();
              e.stopPropagation();
              thinkingOptionRefs.current[next]?.focus();
            }}
          >
            {THINKING_LEVELS.map((lvl, index) => (
              <button
                key={lvl}
                ref={(element) => { thinkingOptionRefs.current[index] = element; }}
                role="menuitemradio"
                aria-checked={lvl === thinkingLevel}
                tabIndex={lvl === thinkingLevel ? 0 : -1}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none transition-colors ${lvl === thinkingLevel ? "bg-accent/50 text-foreground" : ""}`}
                onClick={() => {
                  setThinkingLevel(lvl);
                  send({ type: "pidash-command", sessionId: session.sessionId, command: "set-thinking", level: lvl });
                  setOpenMenu(null);
                  thinkingButtonRef.current?.focus();
                }}
              >
                <Check className={cn("h-3 w-3", lvl !== thinkingLevel && "invisible")} aria-hidden="true" />
                {lvl}
              </button>
            ))}
          </div>
        )}
      </div>}

      {/* Context gauge — stays in Row 1 so compaction proximity is always visible. */}
      {/* Same shape as the TUI footer: one decimal plus the window, e.g.
          "ctx 32.0%/1.0M". The percentage is the SESSION's context — the prompt
          the model actually received last turn (fresh + cache), not the running
          turn's fresh-token count. */}
      <span className={cn("inline-flex items-center tabular-nums shrink-0 border-l border-border pl-2", pctColor)} title={`Context window usage: ${promptTokens.toLocaleString()} / ${ctxWin.toLocaleString()} tokens (${input.toLocaleString()} fresh + ${cache.toLocaleString()} cache-read${cacheWrite ? ` + ${cacheWrite.toLocaleString()} cache-write` : ""})`}>ctx {pct.toFixed(1)}%/{fk(ctxWin)}</span>

      {/* Live cumulative session cost — compact mobile display (Row 2 is hidden on max-md). */}
      {sessionCostLabel && (
        isReadOnlySubagent ? (
          <span
            data-testid="pidash-session-cost-mobile"
            className="hidden max-md:inline-flex items-center tabular-nums font-mono text-green-600 dark:text-green-400 shrink-0 border-l border-border pl-1.5"
            title={sessionCostTooltip}
          >
            {sessionCostLabel}
          </span>
        ) : (
          <button
            type="button"
            data-testid="pidash-session-cost-mobile"
            className={cn(
              "hidden max-md:inline-flex items-center tabular-nums font-mono shrink-0 border-l border-border pl-1.5 transition-colors cursor-pointer",
              activePanel === "usage" ? "text-primary" : "text-green-600 dark:text-green-400 hover:underline",
            )}
            onClick={() => onOpenPanel?.("usage")}
            aria-label={`Session cost ${sessionCostLabel} — click to open Usage panel`}
            title={sessionCostTooltip}
          >
            {sessionCostLabel}
          </button>
        )
      )}
      </div>

      {/* Actions zone — right-aligned via ml-auto; wraps cleanly onto a second
          line instead of overlapping Row 1 stats on narrow center panes. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ml-auto max-w-full">
      {isReadOnlySubagent ? (
        <span
          data-testid="pidash-subagent-badge"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium shrink-0"
          title={`Read-only live subagent${session.subagentAgent ? ` (${session.subagentAgent})` : ""}`}
        >
          <span aria-hidden="true">⚡</span>
          <span>{session.subagentName || session.subagentAgent || "subagent"} (read-only)</span>
        </span>
      ) : (
      <>
      {/* Cron — hidden on phones while idle (count 0): the bar must keep the
          action icons reachable on a phone-width column (Qodo R2). */}
      <div className={cn("relative inline-block shrink-0", cronTasks.count === 0 && "max-md:hidden")}>
        <Popover>
          <PopoverTrigger className={cn(
            "cursor-pointer text-xs",
            cronTasks.count === 0
              ? "text-muted-foreground/75"
              : pausedCronCount === 0
                ? "text-blue-400 hover:text-blue-300"
                : activeCronCount === 0
                  ? "text-amber-400 hover:text-amber-300"
                  : ""
          )}>
            {cronTasks.count === 0 || pausedCronCount === 0 ? (
              <>⏰ {cronTasks.count} cron{cronTasks.count !== 1 ? "s" : ""}</>
            ) : activeCronCount === 0 ? (
              <>⏸ {pausedCronCount} cron{pausedCronCount !== 1 ? "s" : ""}</>
            ) : (
              <>
                <span className="text-blue-400 hover:text-blue-300">⏰ {activeCronCount}</span>
                <span className="text-muted-foreground/75"> · </span>
                <span className="text-amber-400 hover:text-amber-300">⏸ {pausedCronCount}</span>
              </>
            )}
          </PopoverTrigger>
          {cronTasks.count > 0 && (
            <PopoverContent className="w-72 max-h-60 overflow-y-auto">
              <div className="text-xs space-y-1.5">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-foreground">Scheduled Tasks ({cronTasks.count})</span>
                  {cronTasks.count > 1 && (
                    <button
                      onClick={() => {
                        send({ type: "pidash-command", command: "cron-kill", target: "all", sessionId: session.sessionId });
                      }}
                      className="px-1.5 py-0.5 rounded text-[10px] bg-red-500/20 text-red-400 hover:bg-red-500/40"
                    >
                      Kill All
                    </button>
                  )}
                </div>
                {cronTasks.tasks.map((task) => {
                  const lastRunStr = task.lastRun ? new Date(task.lastRun).toLocaleTimeString() : "never";
                  const nextRunStr = task.nextRun ? new Date(task.nextRun).toLocaleTimeString() : "—";
                  return (
                    <div key={task.id} className="flex items-center justify-between gap-2 p-1.5 rounded bg-muted/50">
                      <div className="flex-1 min-w-0">
                        <div className="font-medium text-foreground truncate">{task.description}</div>
                        <div className="text-muted-foreground text-[10px]">{task.schedule}</div>
                        <div className="text-muted-foreground text-[10px]">last: {lastRunStr} · next: {nextRunStr}{task.paused ? " · ⏸ paused" : task.leader === false ? " · waiting for leader" : ""}</div>
                      </div>
                      <div className="flex gap-1 shrink-0">
                        <button
                          onClick={() => {
                            send({ type: "pidash-command", command: "cron-kill", target: String(task.id), sessionId: session.sessionId });
                          }}
                          className="px-1.5 py-0.5 rounded text-[10px] bg-red-500/20 text-red-400 hover:bg-red-500/40"
                          title="Kill this cron task"
                        >
                          Kill
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </PopoverContent>
          )}
        </Popover>
      </div>

      {/* Async agents — hidden on phones while idle (count 0) */}
      <div className={cn("relative inline-block shrink-0", asyncAgents.count === 0 && "max-md:hidden")}>
        <Popover>
          <PopoverTrigger className={cn(
            "cursor-pointer text-xs",
            asyncAgents.count > 0 ? "text-yellow-400 hover:text-yellow-300" : "text-muted-foreground/75"
          )}>
            ⏳ {asyncAgents.count} agent{asyncAgents.count === 1 ? "" : "s"}
          </PopoverTrigger>
          {asyncAgents.count > 0 && (
            <PopoverContent className="w-72 max-h-60 overflow-y-auto">
              <div className="text-xs space-y-1.5">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-foreground">Running Agents ({asyncAgents.count})</span>
                  {asyncAgents.jobs.filter((j) => j.mode !== "sync").length > 1 && (
                    <button
                      onClick={() => {
                        send({ type: "pidash-command", command: "async-kill", target: "all", sessionId: session.sessionId });
                      }}
                      className="px-1.5 py-0.5 rounded text-[10px] bg-red-500/20 text-red-400 hover:bg-red-500/40"
                    >
                      Kill All
                    </button>
                  )}
                </div>
                {asyncAgents.jobs.length === 0 && asyncAgents.agents && (
                  <div className="text-muted-foreground">
                    {asyncAgents.agents.split(", ").map((name, i) => (
                      <div key={i} className="p-1.5 rounded bg-muted/50 mb-1">
                        <span className="font-medium text-foreground">{name}</span>
                      </div>
                    ))}
                    <div className="text-[10px] mt-1 italic">Relaunch session for full details + kill</div>
                  </div>
                )}
                {asyncAgents.jobs.map((job) => {
                  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
                  const mins = Math.floor(elapsed / 60);
                  const secs = elapsed % 60;
                  const duration = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
                  const isSync = job.mode === "sync";
                  return (
                    <div key={job.id} className="flex items-center justify-between gap-2 p-1.5 rounded bg-muted/50">
                      <div className="flex-1 min-w-0">
                        <div className="font-medium text-foreground truncate">
                          {job.name}
                          {isSync && (
                            <span className="ml-1 px-1 rounded bg-muted text-[9px] text-muted-foreground align-middle" title="Sync agent: runs inside this session's turn — stop it from the session that owns it">
                              sync
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground truncate text-[10px]">{job.task.slice(0, 60)}</div>
                        <div className="text-muted-foreground text-[10px] truncate">
                          {job.agent} · {duration}
                          {job.currentTool ? ` · ${job.currentTool}` : ""}
                        </div>
                      </div>
                      {/* A sync agent has no async job to kill: its stop belongs to the
                          session that owns it, hence no button and no misleading one. */}
                      {!isSync && (
                        <div className="flex gap-1 shrink-0">
                          <button
                            onClick={() => {
                              send({ type: "pidash-command", command: "async-kill", target: job.name, sessionId: session.sessionId });
                            }}
                            className="px-1.5 py-0.5 rounded text-[10px] bg-red-500/20 text-red-400 hover:bg-red-500/40"
                            title="Kill this agent"
                          >
                            Kill
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </PopoverContent>
          )}
        </Popover>
      </div>

      {/* #968 D + parity panels — action icons. Compact is an icon here (not
          a text button at the far end) so it stays compact and always visible. */}
      <div className="flex items-center gap-0.5 shrink-0">
        <button
          className={cn("p-1 rounded transition-colors", "text-muted-foreground hover:text-foreground hover:bg-accent/30")}
          onClick={onCompact}
          title="Compact session context (summarize history to free context window)"
        >
          <Archive className="h-3.5 w-3.5" />
        </button>
        {([
          ["tasks", ListTodo, "Tasks panel"],
          ["worktrees", GitFork, "Worktrees panel"],
          ["coms", Radio, "Coms peers"],
          ["memory", Database, "Memory status"],
          ["mcp", Plug, "MCP servers"],
          ["qa", MessageSquareText, "Human Q&A reader"],
          ["usage", BarChart3, "Usage analytics"],
          ["settings", Settings2, "Settings"],
        ] as Array<[PanelTab, typeof ListTodo, string]>).map(([tab, Icon, title]) => (
          <button
            key={tab}
            className={cn("p-1 rounded transition-colors", activePanel === tab ? "text-primary bg-accent/50" : "text-muted-foreground hover:text-foreground hover:bg-accent/30")}
            onClick={() => onOpenPanel(tab)}
            title={title}
          >
            <Icon className="h-3.5 w-3.5" />
          </button>
        ))}
      </div>

      {/* Sessions — icon-only on phones (full label + chevron on desktop):
          the sidebar only WATCHES sessions; this dropdown is the only way to
          switch/resume the live session from the browser (Qodo R3). */}
      <>
        <div className="relative shrink-0">
          <button
            className="flex items-center gap-1 hover:text-primary transition-colors"
            onClick={(e) => toggleMenu("sessions", e)}
            title="Switch session"
          >
            <Folder className="h-3.5 w-3.5" /> <span className="max-md:hidden">sessions</span> <ChevronDown className="h-3 w-3 max-md:hidden" />
          </button>
          {openMenu === "sessions" && (
            <div className="absolute bottom-full right-0 mb-1 z-50 bg-card border border-border rounded-lg shadow-xl py-1 w-[320px] max-h-[300px] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
              <div className="px-3 py-1 text-xs text-muted-foreground font-medium">Switch session ({projectSessions.length})</div>
              {projectSessions.length === 0 && <div className="px-3 py-2 text-xs text-muted-foreground">Loading...</div>}
              {projectSessions.slice(0, 30).map((s) => {
                const currentFile = session.sessionFile;
                const isCurrent = s.path === currentFile;
                const displayName = s.name || s.firstMessage?.slice(0, 50) || s.id?.slice(0, 12) || "unnamed";
                return (
                  <button
                    key={s.path}
                    className={cn(
                      "w-full text-left px-3 py-1.5 text-xs hover:bg-accent transition-colors block",
                      isCurrent && "bg-accent/50",
                    )}
                    onClick={() => {
                      if (!isCurrent) {
                        send({ type: "pidash-command", sessionId: session.sessionId, command: "switch-session", sessionFile: s.path });
                      }
                      setOpenMenu(null);
                    }}
                    disabled={isCurrent}
                  >
                    <div className="flex items-center gap-2 overflow-hidden">
                      <span className="truncate font-medium text-foreground flex-1 min-w-0">{displayName}</span>
                      {isCurrent && <span className="text-[10px] text-primary shrink-0">current</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </>
      </>
      )}
      </div>
      </div>

      {/* Row 2 — Desktop telemetry & workspace strip (tokens, Trail, git branch,
          compact worktree count, diff, container, coms). Dedicated fixed-height row
          eliminates horizontal clipping at 1280×800 / 1440×900 / 110% zoom while
          preventing mid-turn height jumps. */}
      <div
        data-testid="pidash-infobar-stats"
        className="flex items-center gap-2.5 h-7 px-3 border-t border-border/50 min-w-0 overflow-x-auto scrollbar-none max-md:hidden"
      >
        {/* Tokens — render optional cache/reasoning segments only when non-zero. */}
        <span className="tabular-nums shrink-0 inline-flex items-center gap-1.5">
          <span title={`Input tokens: ${input.toLocaleString()}`}>↑{fk(input)}</span>
          <span title={`Output tokens: ${output.toLocaleString()}`}>↓{fk(output)}</span>
          {cache > 0 && (
            <span title={`Cache-read tokens: ${cache.toLocaleString()}`}>{fk(cache)}</span>
          )}
          {(tokens?.reasoning ?? 0) > 0 && (
            <span title={`Reasoning tokens: ${(tokens?.reasoning ?? 0).toLocaleString()}`}>{fk(tokens?.reasoning ?? 0)}</span>
          )}
        </span>

        {/* Live cumulative session cost — matches TUI status footer ($X.XXX). */}
        {sessionCostLabel && (
          isReadOnlySubagent ? (
            <span
              data-testid="pidash-session-cost"
              className="tabular-nums font-mono text-green-600 dark:text-green-400 shrink-0 border-l border-border pl-2.5"
              title={sessionCostTooltip}
            >
              {sessionCostLabel}
            </span>
          ) : (
            <button
              type="button"
              data-testid="pidash-session-cost"
              className={cn(
                "inline-flex items-center tabular-nums font-mono shrink-0 border-l border-border pl-2.5 transition-colors cursor-pointer",
                activePanel === "usage" ? "text-primary" : "text-green-600 dark:text-green-400 hover:underline",
              )}
              onClick={() => onOpenPanel?.("usage")}
              aria-label={`Session cost ${sessionCostLabel} — click to open Usage panel`}
              title={sessionCostTooltip}
            >
              {sessionCostLabel}
            </button>
          )
        )}

        {/* Trail savings — mount only when reported (no dead invisible spacer). */}
        {session.trailTokenSavings !== undefined && (
          <span
            className="tabular-nums text-green-500 shrink-0 border-l border-border pl-2.5"
            title={`${formatExactTotal(session.trailTokenSavings)} Trail tokens saved (retrieval instead of full-file reads)`}
          >
            ◤ {formatCompactTotal(session.trailTokenSavings)} saved
          </span>
        )}

        {/* Git branch — min-w ensures short branch names never crush to 0px. */}
        {session.branch && (
          <span
            className="flex items-center gap-1 min-w-[4.5rem] max-w-[14rem] shrink border-l border-border pl-2.5"
            title={`Git branch: ${session.branch}${session.gitDirty ? " — dirty (uncommitted changes)" : " — clean"}${session.gitChanges ? ` — ${session.gitChanges} changed files` : ""}`}
          >
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span className={cn("shrink-0", session.gitDirty ? "text-red-500" : "text-green-500")}>
              {session.gitDirty ? "●" : "✓"}
            </span>
            <span className="truncate">{session.branch}{session.gitChanges ? ` ~${session.gitChanges}` : ""}</span>
          </span>
        )}

        {/* Worktrees indicator — compact count only; click opens Worktrees panel for full details. */}
        {((session.worktreeCount ?? 0) > 0 || session.inLinkedWorktree) && (
          <button
            type="button"
            className={cn(
              "inline-flex items-center gap-1 shrink-0 tabular-nums transition-colors cursor-pointer",
              !session.branch && "border-l border-border pl-2.5",
              activePanel === "worktrees"
                ? "text-primary"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onOpenPanel("worktrees")}
            aria-label={`Worktrees: ${session.worktreeCount ?? 0} linked — click to open Worktrees panel`}
            title={`Worktrees: ${session.worktreeCount ?? 0} linked — click to open Worktrees panel`}
          >
            <GitFork className="h-3.5 w-3.5 shrink-0" />
            <span>{session.worktreeCount ?? 0}</span>
          </button>
        )}

        {/* Diff viewer — mount only when diffPort is active and reachable from this browser host. */}
        {pidiffUrl && (
          <a
            href={pidiffUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-0.5 text-primary hover:underline shrink-0 border-l border-border pl-2.5"
            title="Open the pidiff diff viewer for this session's working tree"
          >
            diff <ExternalLink className="h-3 w-3" />
          </a>
        )}

        {/* Built-in Status Page — mount only when statuspage daemon is running (#1550). */}
        {statuspageUrl && (
          <a
            data-testid="pidash-statuspage-link"
            href={statuspageUrl}
            target="_blank"
            rel="noreferrer"
            onMouseEnter={() => fetchDaemons({ minIntervalMs: 1500 })}
            onFocus={() => fetchDaemons({ minIntervalMs: 1500 })}
            className={cn(
              "flex items-center gap-0.5 text-primary hover:underline shrink-0",
              !pidiffUrl && "border-l border-border pl-2.5",
            )}
            title={
              daemonStatuspageAutoRefresh
                ? `Open the built-in PR & work Status Page for this repository (auto-refresh: ${
                    daemonStatuspageAutoRefresh.enabled && daemonStatuspageAutoRefresh.intervalMinutes > 0
                      ? `${daemonStatuspageAutoRefresh.intervalMinutes}m`
                      : "off"
                  })`
                : "Open the built-in PR & work Status Page for this repository"
            }
          >
            status <ExternalLink className="h-3 w-3" />
          </a>
        )}

        {/* pi-ws-server control-plane hub status — collapsed by default, details + Copy in popover (#1889). */}
        {daemonPiWs && (
          <div
            data-testid="pidash-piws-status"
            className={cn("relative inline-block shrink-0", !pidiffUrl && !statuspageUrl && "border-l border-border pl-2.5")}
            title={`pi-ws-server: ${daemonPiWs.running ? `running on ${daemonPiWs.bind}:${daemonPiWs.port}` : "stopped"}`}
          >
            <Popover
              open={piWsOpen}
              onOpenChange={(next) => {
                setPiWsOpen(next);
                if (next) fetchDaemons({ minIntervalMs: 1500 });
              }}
            >
              <PopoverTrigger
                className={cn(
                  "inline-flex items-center gap-1 text-xs cursor-pointer hover:text-foreground transition-colors",
                  daemonPiWs.running ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground/75",
                )}
              >
                <span aria-hidden="true">{daemonPiWs.running ? "●" : "○"}</span>
                <span>ws{daemonPiWs.running ? ` · ${daemonPiWs.sessions}` : ""}</span>
              </PopoverTrigger>
              <PopoverContent className="w-72 whitespace-normal bg-popover text-popover-foreground border border-border shadow-xl">
                <div data-testid="pidash-piws-popover" className="text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-foreground">pi-ws-server</span>
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "px-1.5 py-0.5 rounded text-[10px] font-medium",
                          daemonPiWs.running
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {daemonPiWs.running ? "running" : "stopped"}
                      </span>
                      <CopyButton
                        text={JSON.stringify(daemonPiWs, null, 2)}
                        label="Copy"
                        title="Copy pi-ws-server status JSON"
                      />
                    </div>
                  </div>
                  <div className="space-y-1 text-[11px] font-mono text-muted-foreground break-all">
                    <div>bind: <span className="text-foreground">{daemonPiWs.bind}</span></div>
                    <div>port: <span className="text-foreground">{daemonPiWs.port ?? "—"}</span></div>
                    {daemonPiWs.url && (
                      <div>url: <span className="text-foreground">{daemonPiWs.url}</span></div>
                    )}
                    <div>
                      sessions: <span className="text-foreground">{daemonPiWs.sessions}</span>
                      {" · "}peers: <span className="text-foreground">{daemonPiWs.peers}</span>
                      {" · "}clients: <span className="text-foreground">{daemonPiWs.clients}</span>
                    </div>
                    {daemonPiWs.protocolVersion !== null && (
                      <div>protocol: <span className="text-foreground">v{daemonPiWs.protocolVersion}</span></div>
                    )}
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        )}

        {/* AFK mode indicator (#1540, #1784) — mount only when session AFK mode is active. */}
        {session.afkActive && (
          <span
            data-testid="pidash-afk-badge"
            data-afk-scope={session.afkScope ?? "global"}
            className="text-[10px] px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold shrink-0"
            title={
              session.afkScope === "local"
                ? "Session-local AFK active (/afk --local) — isolated from global AFK presence; prompts are deferred until you reply here"
                : session.afkReason === "auto"
                  ? "Global AFK mode active (auto-AFK timeout) — prompts are deferred across sessions until you reply"
                  : "Global AFK mode active (/afk) — prompts are deferred across sessions until you reply"
            }
          >
            {session.afkScope === "local" ? "AFK (local)" : "AFK"}
          </span>
        )}

        {/* Remote machine — mount only when session runs on a remote machine (#1962). */}
        {session.remote && (
          <span
            data-testid="pidash-remote-badge"
            data-machine={session.machine ?? ""}
            className="text-[10px] px-1.5 py-0.5 rounded border border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 shrink-0 max-w-[12rem] truncate"
            title={session.machine ? `Remote machine: ${session.machine}` : "Remote session"}
          >
            {session.machine ? `remote · ${session.machine}` : "remote"}
          </span>
        )}

        {/* Container — mount only when running inside a container. */}
        {(session.container || session.containerName) && (
          <span
            data-testid="pidash-container-badge"
            className="text-[10px] px-1 py-0.5 border border-border rounded shrink-0 max-w-[12rem] truncate"
            title={
              session.containerName
                ? session.remote
                  ? session.machine
                    ? `Remote container on ${session.machine}: ${session.containerName} (attach via Rex)`
                    : `Remote container: ${session.containerName} (attach via Rex)`
                  : `Container: ${session.containerName} (podman exec -it ${session.containerName} bash)`
                : session.remote
                  ? session.machine
                    ? `Session runs inside a container on remote machine ${session.machine}`
                    : "Session runs inside a remote container"
                  : "Session runs inside a container"
            }
          >
            {session.containerName ? `🐳 ${session.containerName}` : "🧊"}
          </span>
        )}

        {/* Non-blocking Podman peer image build status (#1512) */}
        {podmanBuild && (podmanBuild.state === "building" || podmanBuild.state === "ready") && (
          <span
            data-testid="pidash-podman-build-status"
            className="text-[10px] px-1.5 py-0.5 border border-border rounded shrink-0 text-cyan-600 dark:text-cyan-400"
            title={podmanBuild.logPath ? `Podman peer image build (${podmanBuild.logPath})` : "Podman peer image build"}
          >
            {podmanBuild.state === "building" ? "🐳 Building peer image…" : "✓ Peer image ready"}
          </span>
        )}

        {/* Coms identity — mount only when connected to Coms. */}
        {session.comsName && (
          <span
            className="flex items-center gap-1 min-w-[5rem] max-w-[14rem] shrink cursor-default border-l border-border pl-2.5"
            title={[
              `Coms: ${session.comsName}`,
              session.comsProject ? `Project: ${session.comsProject}` : "",
              session.comsPurpose ? `Purpose: ${session.comsPurpose}` : "",
            ].filter(Boolean).join(" · ")}
          >
            <span className="shrink-0">📡 Coms:</span>
            <span className="truncate">{session.comsName}</span>
          </span>
        )}
      </div>
    </div>
  );
}
