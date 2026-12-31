import { useEffect, useState } from "react";
import { Archive, Check, Folder, PanelLeftOpen, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { CopyButton } from "@ui/copy-button";
import { PANEL_TABS, type PanelTab } from "@/components/SidePanel";
import { ProjectTile, projectName } from "@ui/project-tile";
import { contextUsage } from "@/lib/context-usage";
import { sessionRowDisplayLabel } from "@/lib/pidash-ux-helpers";
import { cn } from "@/lib/utils";
import type { SessionInfo, TokenUsage } from "@/types";
import { PLAN_LIMIT_NAMES, PLAN_NAMES, planLimitDetails } from "../../../../shared/plan-limits.ts";

interface ProjectSession {
  path: string;
  id: string;
  name?: string;
  firstMessage?: string;
}

interface Props {
  session: SessionInfo;
  tokens: TokenUsage | null;
  send: (data: object) => void;
  onMessage: (handler: (data: any) => void) => () => void;
  activePanel: PanelTab | null;
  onPanelChange: (tab: PanelTab | null) => void;
  onCompact: () => void;
  /** Set while the sidebar is hidden. */
  onOpenSidebar?: () => void;
  searchQuery: string;
  onSearchQuery: (value: string) => void;
  searchType: string;
  onSearchType: (value: string) => void;
  searchTypes: string[];
}

const ICON_BUTTON =
  "inline-flex size-8 max-md:size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50";

function Meter({ label, percent, warn, title }: { label: string; percent: number; warn: boolean; title: string }) {
  return (
    <span className="block w-24 text-[11px] text-muted-foreground" title={title}>
      <span className="mb-1 flex justify-between gap-1">
        <span className="truncate">{label}</span>
        <span className={cn("tabular-nums", warn && "text-amber-700 dark:text-amber-400")}>{Math.round(percent)}%</span>
      </span>
      <span className="block h-1 overflow-hidden rounded-full bg-border">
        <span
          className={cn("block h-full rounded-full", warn ? "bg-amber-500" : "bg-ring")}
          style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
        />
      </span>
    </span>
  );
}

/** Title, limits, search and the panel tabs of the open session. */
export function SessionHeader({
  session, tokens, send, onMessage, activePanel, onPanelChange, onCompact, onOpenSidebar,
  searchQuery, onSearchQuery, searchType, onSearchType, searchTypes,
}: Props) {
  const [projectSessions, setProjectSessions] = useState<ProjectSession[] | null>(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const readOnly = session.subagentChild === true;
  const disabled = !session.active;
  const ctx = contextUsage(session, tokens);
  const limits = session.planLimits;
  const searching = searchOpen || searchQuery !== "" || searchType !== "all";

  useEffect(() => onMessage((ev: any) => {
    if (ev.type === "sessions-list" && ev.sessions) setProjectSessions(ev.sessions);
  }), [onMessage]);

  useEffect(() => {
    setProjectSessions(null);
    setSwitchOpen(false);
    setSearchOpen(false);
  }, [session.sessionId]);

  const closeSearch = () => {
    setSearchOpen(false);
    onSearchQuery("");
    onSearchType("all");
  };

  return (
    <header data-testid="pidash-session-header" className="shrink-0 border-b border-border">
      <div className="@container flex h-[50px] min-w-0 items-center gap-2 px-3.5 max-md:gap-0.5 max-md:px-1.5">
        {onOpenSidebar && (
          <button type="button" className={ICON_BUTTON} onClick={onOpenSidebar} title="Show sessions" aria-label="Show sessions">
            <PanelLeftOpen className="size-4" />
          </button>
        )}
        <ProjectTile cwd={session.projectRoot || session.cwd} />
        <span className="shrink-0 text-sm text-muted-foreground @max-2xl:hidden" title={session.cwd}>{projectName(session.projectRoot || session.cwd)} /</span>
        <h1 className="ml-1 min-w-0 flex-1 truncate text-sm font-semibold" title={`${sessionRowDisplayLabel(session)} (${session.cwd})`}>
          {sessionRowDisplayLabel(session)}
        </h1>
        <div className="flex shrink-0 items-center gap-5 px-2 @max-2xl:hidden">
          <Meter label="Context" percent={ctx.pct} warn={ctx.pct > 50} title={ctx.title} />
          {limits && (
            <Popover>
              <PopoverTrigger className="flex cursor-pointer gap-5 text-left">
                {PLAN_LIMIT_NAMES.filter((name) => limits[name]).map((name) => (
                  <Meter
                    key={name}
                    label={`${PLAN_NAMES[limits.plan]} ${name === "five_hour" ? "5h" : "week"}`}
                    percent={limits[name]!.percent}
                    warn={limits[name]!.percent >= 80}
                    title="Show when the limits reset"
                  />
                ))}
              </PopoverTrigger>
              <PopoverContent side="bottom" className="w-72">
                <div className="space-y-1.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">{PLAN_NAMES[limits.plan]} plan limits</span>
                    <CopyButton text={planLimitDetails(limits).join("\n")} title="Copy plan limits" />
                  </div>
                  {planLimitDetails(limits).map((line) => <div key={line}>{line}</div>)}
                </div>
              </PopoverContent>
            </Popover>
          )}
        </div>
        {!readOnly && (
          <button
            type="button"
            className={ICON_BUTTON}
            onClick={onCompact}
            disabled={disabled}
            title="Compact session context (summarize history to free context window)"
            aria-label="Compact session context"
          >
            <Archive className="size-4" />
          </button>
        )}
        <button
          type="button"
          className={cn(ICON_BUTTON, searching && "bg-accent text-foreground")}
          onClick={() => (searching ? closeSearch() : setSearchOpen(true))}
          title="Search messages"
          aria-label="Search messages"
          aria-expanded={searching}
        >
          <Search className="size-4" />
        </button>
        {!readOnly && !disabled && (
          <Popover
            open={switchOpen}
            onOpenChange={(next) => {
              setSwitchOpen(next);
              if (next) send({ type: "pidash-command", command: "list-sessions", sessionId: session.sessionId });
            }}
          >
            <PopoverTrigger className={ICON_BUTTON} title="Switch session">
              <Folder className="size-4" />
            </PopoverTrigger>
            <PopoverContent side="bottom" className="max-h-[60vh] w-[340px] max-w-[94vw] overflow-y-auto">
              <div className="px-2 py-1 text-xs font-semibold">Switch session{projectSessions ? ` (${projectSessions.length})` : ""}</div>
              {!projectSessions && <div className="px-2 py-2 text-xs text-muted-foreground">Loading…</div>}
              {projectSessions?.length === 0 && <div className="px-2 py-2 text-xs text-muted-foreground">No saved sessions</div>}
              {projectSessions?.slice(0, 30).map((s) => {
                const isCurrent = s.path === session.sessionFile;
                return (
                  <button
                    key={s.path}
                    type="button"
                    disabled={isCurrent}
                    className={cn("flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-accent disabled:cursor-default", isCurrent && "bg-accent")}
                    onClick={() => {
                      send({ type: "pidash-command", sessionId: session.sessionId, command: "switch-session", sessionFile: s.path });
                      setSwitchOpen(false);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{s.name || s.firstMessage?.slice(0, 50) || s.id?.slice(0, 12) || "unnamed"}</span>
                    {isCurrent && <><Check className="size-3.5" aria-hidden="true" /><span className="text-[11px] text-muted-foreground">current</span></>}
                  </button>
                );
              })}
            </PopoverContent>
          </Popover>
        )}
      </div>

      {!readOnly && (
        <nav aria-label="Panels" className={cn("scrollbar-none flex gap-0.5 overflow-x-auto px-3.5 max-md:px-1.5", disabled && "pointer-events-none opacity-65")}>
          {[{ id: null, label: "Chat", title: "Chat only" }, ...PANEL_TABS].map((tab) => (
            <button
              key={tab.label}
              type="button"
              aria-pressed={activePanel === tab.id}
              className={cn(
                "shrink-0 cursor-pointer border-b-2 px-2 py-1.5 text-[13px] max-md:py-2.5",
                activePanel === tab.id ? "border-ring text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => onPanelChange(tab.id === activePanel ? null : tab.id)}
              title={tab.title}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      )}

      {searching && (
        <div className="flex items-center gap-2 border-t border-border px-3.5 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground max-md:text-base"
            placeholder="Search messages..."
            aria-label="Search messages"
            autoFocus
            value={searchQuery}
            onChange={(e) => onSearchQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") closeSearch(); }}
          />
          <select
            className="cursor-pointer rounded-md border border-border bg-card px-1.5 py-1 text-xs text-muted-foreground outline-none"
            aria-label="Message type"
            value={searchType}
            onChange={(e) => onSearchType(e.target.value)}
          >
            <option value="all">All</option>
            {searchTypes.map((role) => <option key={role} value={role}>{role}</option>)}
          </select>
          <button type="button" className={ICON_BUTTON} onClick={closeSearch} title="Clear and close search" aria-label="Clear and close search">
            <X className="size-3.5" />
          </button>
        </div>
      )}
    </header>
  );
}
