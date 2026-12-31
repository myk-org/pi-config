import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, Pause, PanelLeftClose, ChevronRight, ChevronDown, Cpu, BookOpen, Folder, Hash, Keyboard, LayoutGrid, Pencil, Plus, Search, Sun, Moon, Pin, PinOff, Archive, ArchiveRestore, RotateCw } from "lucide-react";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { NotificationSettings } from "@/components/NotificationSettings";
import { cn } from "@/lib/utils";
import type { SessionInfo, NotificationPreferences } from "@/types";
import { decisionStatsRevision, groupSidebarByState, isSessionBusy, runningAsyncAgentCount, type SidebarGrouping } from "@/lib/session-state";
import { ServiceNav } from "@ui/service-nav";
import { useTheme } from "@ui/useTheme.ts";
import { serviceUrlsOf } from "@/lib/pidash-ux-helpers";
import type { ServiceUrls } from "@ui/web-ui.js";
import { createLogger } from "@/lib/create-logger";
import { DiscordStatusSection } from "@/components/DiscordStatusSection";
import { DecisionModelSection } from "@/components/DecisionModelSection";
import { SkillsSection } from "@/components/SkillsSection";
import { HubStatus } from "@/components/HubStatus";
import { ProjectTile, projectName } from "@ui/project-tile";
import { formatSessionCostTooltip, formatSessionCostUsd } from "../../../../shared/session-usage.ts";
import { capSessionIdSet, deriveComsProjectFromCwd, isSessionWaitingForInput, MAX_PERSISTED_SESSION_IDS, newSessionTargets, partitionSidebarSessions, sessionRowDisplayLabel } from "@/lib/pidash-ux-helpers";

const log = createLogger("SessionSidebar");
const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set();

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function compactModelLabel(model: string | undefined): string {
  const trimmed = (model || "").trim();
  if (!trimmed) return "";
  return trimmed.split("/").filter(Boolean).pop() || trimmed;
}

interface Props {
  sessions: SessionInfo[];
  activeSessionId: string | null;
  connected: boolean;
  onSelect: (s: SessionInfo) => void;
  collapsed: boolean;
  onToggle: () => void;
  onSettings?: () => void;
  onNewSession?: () => void;
  /** New session in the Pi of this row. */
  onNewSessionIn?: (s: SessionInfo) => void;
  onRename?: (sessionId: string, name: string) => void;
  onReload?: (s: SessionInfo) => void;
  reloadingSessionIds?: ReadonlySet<string>;
  pinnedSessionIds?: ReadonlySet<string>;
  archivedSessionIds?: ReadonlySet<string>;
  extraAttentionIds?: ReadonlySet<string>;
  onTogglePin?: (sessionId: string) => void;
  onToggleArchive?: (sessionId: string) => void;
  /** "state" lists Needs you, Working and Idle; "project" lists one group per folder. */
  groupBy?: SidebarGrouping;
  onGroupBy?: (grouping: SidebarGrouping) => void;
  overviewOpen?: boolean;
  onOverview?: () => void;
  onFindSession?: () => void;
  notifications?: {
    permission: NotificationPermission;
    supported: boolean;
    preferences: NotificationPreferences;
    setPreference: <K extends keyof NotificationPreferences>(key: K, value: boolean) => void;
    requestPermission: () => void;
  };
}

// Track which groups the user explicitly collapsed.
// Everything NOT in this set is expanded by default.
//
// Keys are NAMESPACED: a coms project and a directory can share a name ("tmp"),
// and collapsing one must never collapse the other. Stored keys from before the
// namespace existed have no prefix and are read as directory keys.
const COLLAPSED_STORAGE_KEY = "pidash-collapsed-projects-v2";
// v1 stored bare directory names. A legacy name may itself contain a colon
// ("tmp:old"), so sniffing for ":" cannot tell legacy from namespaced — the
// versioned key makes the migration unambiguous instead.
const LEGACY_COLLAPSED_STORAGE_KEY = "pidash-collapsed-projects";

const dirKey = (name: string) => `dir:${name}`;
const PEER_SESSION_KEY_PREFIX = "peers:session:";
const projectPeersKey = (projectIdOrName: string) => `peers:project:${projectIdOrName}`;
const parentPeersKey = (sessionId: string) => `${PEER_SESSION_KEY_PREFIX}${sessionId}`;

/** Cap per-session `peers:session:*` keys so persisted collapse state stays bounded across restarts. */
function boundCollapsedProjects(projects: ReadonlySet<string>): Set<string> {
  const staticKeys: string[] = [];
  const sessionPeerKeys = new Set<string>();
  for (const key of projects) {
    if (key.startsWith(PEER_SESSION_KEY_PREFIX)) {
      sessionPeerKeys.add(key);
    } else {
      staticKeys.push(key);
    }
  }
  const cappedSessionKeys = capSessionIdSet(sessionPeerKeys, MAX_PERSISTED_SESSION_IDS);
  return new Set([...staticKeys, ...cappedSessionKeys]);
}

function loadCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (raw) return boundCollapsedProjects(new Set(JSON.parse(raw) as string[]));
    const legacy = localStorage.getItem(LEGACY_COLLAPSED_STORAGE_KEY);
    if (legacy) {
      // Every v1 entry was a directory name, colons and all.
      const migrated = new Set((JSON.parse(legacy) as string[]).map(dirKey));
      saveCollapsedProjects(migrated);
      log.debug("migrated collapsed groups to namespaced keys", { count: migrated.size });
      return migrated;
    }
  } catch {}
  return new Set();
}

function saveCollapsedProjects(projects: Set<string>): void {
  try { localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...boundCollapsedProjects(projects)])); } catch {}
}

export function SessionSidebar({
  sessions,
  activeSessionId,
  connected,
  onSelect,
  collapsed,
  onToggle,
  onSettings,
  onNewSession,
  onNewSessionIn,
  onRename,
  onReload,
  reloadingSessionIds,
  pinnedSessionIds,
  archivedSessionIds,
  extraAttentionIds,
  onTogglePin,
  onToggleArchive,
  groupBy = "project",
  onGroupBy,
  overviewOpen = false,
  onOverview,
  onFindSession,
  notifications,
}: Props) {
  const [collapsedProjects, setCollapsedProjectsRaw] = useState<Set<string>>(() => loadCollapsedProjects());
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [archivedSectionOpen, setArchivedSectionOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const [serviceUrls, setServiceUrls] = useState<ServiceUrls>({});
  const { pinned, groups: sortedGroups, archived, subagentsByParent, orphanSubagents } = useMemo(
    () => {
      const byProject = partitionSidebarSessions(sessions, {
        pinnedIds: pinnedSessionIds ?? EMPTY_SESSION_IDS,
        archivedIds: archivedSessionIds ?? EMPTY_SESSION_IDS,
      });
      return groupBy === "state" ? groupSidebarByState(byProject, extraAttentionIds) : byProject;
    },
    [sessions, pinnedSessionIds, archivedSessionIds, groupBy, extraAttentionIds],
  );
  const [orphanSubagentsOpen, setOrphanSubagentsOpen] = useState(true);

  // When multiple distinct local project paths share the same folder basename, disambiguate
  // their collapse keys by canonical project path (`group.id`) so collapsing one does not
  // collapse the other, while preserving legacy `dir:<name>` keys for unique basenames.
  const groupNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of sortedGroups) {
      counts.set(g.name, (counts.get(g.name) ?? 0) + 1);
    }
    return counts;
  }, [sortedGroups]);

  const groupCollapseSuffix = useCallback(
    (group: { id: string; name: string }) =>
      group.id.startsWith("state:") || (groupNameCounts.get(group.name) ?? 0) > 1 ? group.id : group.name,
    [groupNameCounts],
  );

  const groupCollapseKey = useCallback(
    (group: { id: string; name: string }) => dirKey(groupCollapseSuffix(group)),
    [groupCollapseSuffix],
  );

  const projectPeersCollapseKey = useCallback(
    (group: { id: string; name: string }) => projectPeersKey(groupCollapseSuffix(group)),
    [groupCollapseSuffix],
  );

  // Wrap setter to persist bounded state to localStorage
  const setCollapsedProjects = useCallback((update: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    setCollapsedProjectsRaw((prev) => {
      const rawNext = typeof update === "function" ? update(prev) : update;
      const next = boundCollapsedProjects(rawNext);
      saveCollapsedProjects(next);
      return next;
    });
  }, []);

  // Prune stale `peers:session:*` keys once sessions are loaded so restarted parent PIDs never accumulate.
  useEffect(() => {
    if (sessions.length === 0) return;
    const liveIds = new Set(sessions.map((s) => s.sessionId));
    setCollapsedProjectsRaw((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (key.startsWith(PEER_SESSION_KEY_PREFIX)) {
          const sid = key.slice(PEER_SESSION_KEY_PREFIX.length);
          if (liveIds.has(sid)) next.add(key);
          else changed = true;
        } else {
          next.add(key);
        }
      }
      if (!changed) return prev;
      saveCollapsedProjects(next);
      return next;
    });
  }, [sessions]);

  // Reveal a newly selected session (e.g. via Ctrl+1..9 or SessionSwitcher) when its
  // owning directory group, parent peers list, project fallback peers list,
  // or Archived section is collapsed, without fighting manual collapse while selected.
  const lastRevealedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSessionId) {
      lastRevealedSessionIdRef.current = null;
      return;
    }
    if (lastRevealedSessionIdRef.current === activeSessionId) return;

    if (
      archived.some(
        (s) =>
          s.sessionId === activeSessionId ||
          (subagentsByParent.get(s.sessionId)?.some((sub) => sub.sessionId === activeSessionId) ?? false),
      )
    ) {
      lastRevealedSessionIdRef.current = activeSessionId;
      setArchivedSectionOpen((prev) => {
        if (prev) return prev;
        log.debug("auto-expanded archived section for selected session", { sessionId: activeSessionId });
        return true;
      });
      return;
    }

    const owningGroup = sortedGroups.find((g) => g.sessions.some((s) => s.sessionId === activeSessionId));
    if (owningGroup) {
      lastRevealedSessionIdRef.current = activeSessionId;
      const owningParent = owningGroup.nodes.find(
        (n) =>
          n.children.some(
            (c) =>
              c.sessionId === activeSessionId ||
              (subagentsByParent.get(c.sessionId)?.some((sub) => sub.sessionId === activeSessionId) ?? false),
          ) ||
          (subagentsByParent.get(n.session.sessionId)?.some((sub) => sub.sessionId === activeSessionId) ?? false),
      );
      const inProjectPeers = owningGroup.projectPeers.some(
        (p) =>
          p.sessionId === activeSessionId ||
          (subagentsByParent.get(p.sessionId)?.some((sub) => sub.sessionId === activeSessionId) ?? false),
      );
      const keysToExpand = [groupCollapseKey(owningGroup)];
      if (owningParent) keysToExpand.push(parentPeersKey(owningParent.session.sessionId));
      if (inProjectPeers) keysToExpand.push(projectPeersCollapseKey(owningGroup));

      setCollapsedProjects((prev) => {
        const missing = keysToExpand.filter((k) => prev.has(k));
        if (missing.length === 0) return prev;
        log.debug("auto-expanded nested peer container for selected session", {
          sessionId: activeSessionId,
          group: owningGroup.name,
          expandedKeys: missing,
        });
        const next = new Set(prev);
        for (const k of missing) next.delete(k);
        return next;
      });
      return;
    }

    if (orphanSubagents.some((s) => s.sessionId === activeSessionId)) {
      lastRevealedSessionIdRef.current = activeSessionId;
      setOrphanSubagentsOpen(true);
      return;
    }

    if (pinned.some((s) => s.sessionId === activeSessionId)) {
      lastRevealedSessionIdRef.current = activeSessionId;
    }
  }, [activeSessionId, archived, pinned, sortedGroups, subagentsByParent, orphanSubagents, groupCollapseKey, projectPeersCollapseKey, setCollapsedProjects]);

  if (collapsed) return null;

  const renderAttentionBadge = (waitingCount: number) => {
    if (waitingCount <= 0) return null;
    return (
      <span
        data-attention-badge="true"
        className="inline-flex items-center gap-0.5 px-1 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-400 font-medium shrink-0"
        title={`${waitingCount} session${waitingCount === 1 ? "" : "s"} waiting for input`}
        aria-label={`${waitingCount} waiting for input`}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
        {waitingCount}
      </span>
    );
  };

  /** One session row — shared by Pinned, directory groups (including nested peers & subagents), and Archived. */
  const renderSession = (
    s: SessionInfo,
    opts: {
      showLocation?: boolean;
      keyPrefix?: string;
      compactIndent?: boolean;
      nested?: boolean;
      nestDepth?: 0 | 1 | 2;
      nestedUnder?: string;
      nestedUnderProject?: string;
      preferComsName?: boolean;
      childSummary?: {
        count: number;
        subagentCount?: number;
        busy: number;
        waiting: number;
        expanded: boolean;
        onToggle: () => void;
      };
    } = {},
  ) => {
    const isActive = s.sessionId === activeSessionId;
    const isPinned = Boolean(pinnedSessionIds?.has(s.sessionId));
    const isArchived = Boolean(archivedSessionIds?.has(s.sessionId));
    const isWaiting = isSessionWaitingForInput(s, extraAttentionIds);
    const runningAgents = runningAsyncAgentCount(s);
    const isBusy = isSessionBusy(s);
    const containerName = s.containerName?.trim() || "";
    const isDirectRemoteMain = Boolean(s.remote && !s.supervisedPeer && !s.container && !containerName);
    const rowKey = opts.keyPrefix ? `${opts.keyPrefix}:${s.sessionId}` : s.sessionId;
    const displayLabel = sessionRowDisplayLabel(s, { preferComsName: opts.preferComsName });
    const nestDepth: 0 | 1 | 2 = opts.nestDepth ?? (opts.nested ? 1 : 0);
    const indentClass = nestDepth === 2
      ? "pl-10 pr-2"
      : nestDepth === 1
        ? "pl-6 pr-2"
        : "px-2";

    if (s.subagentChild === true) {
      const modelPill = compactModelLabel(s.model);
      const subagentTooltip = [
        displayLabel,
        s.subagentAgent && s.subagentAgent !== displayLabel ? `agent: ${s.subagentAgent}` : "",
        s.model ? `model: ${s.model}` : "",
        "read-only live subagent",
      ].filter(Boolean).join(" · ");
      return (
        <div
          key={rowKey}
          data-session-id={s.sessionId}
          data-subagent-child="true"
          data-subagent-agent={s.subagentAgent || undefined}
          data-nested-under={opts.nestedUnder}
          data-nested-under-project={opts.nestedUnderProject}
          data-nest-depth={String(nestDepth)}
          title={subagentTooltip}
          className={cn(
            "group/session mx-2 rounded-md py-1.5 cursor-pointer transition-colors min-w-0 overflow-hidden",
            indentClass,
            isActive ? "bg-accent" : "hover:bg-accent/50",
            !s.active && "opacity-65",
          )}
          onClick={() => onSelect(s)}
        >
          <div className="text-xs flex items-center gap-1.5 min-w-0 overflow-hidden text-muted-foreground">
            {nestDepth > 0 && (
              <span aria-hidden="true" className="text-[10px] text-muted-foreground/70 shrink-0 select-none">↳</span>
            )}
            <span aria-hidden="true" className="text-amber-500 dark:text-amber-400 shrink-0 select-none">⚡</span>
            {s.active && (
              <span className="relative flex h-2 w-2 flex-shrink-0" aria-label={isBusy || s.streaming ? "subagent working" : "subagent active"}>
                {(isBusy || s.streaming) && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                )}
                <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-400" />
              </span>
            )}
            <span className="truncate min-w-0 flex-1">{displayLabel}</span>
            {s.active && typeof s.sessionCostUsd === "number" && Number.isFinite(s.sessionCostUsd) && s.sessionCostUsd > 0 && (
              <span
                data-testid="sidebar-session-cost"
                className="text-[11px] shrink-0 tabular-nums"
                title={formatSessionCostTooltip(s.sessionCostUsd, s.sessionUsageTotals)}
              >
                {formatSessionCostUsd(s.sessionCostUsd)}
              </span>
            )}
            {modelPill && (
              <Badge
                variant="outline"
                data-testid="sidebar-subagent-model-pill"
                className="text-[10px] px-1 py-0 h-4 max-w-[6.5rem] truncate shrink-0 font-normal text-muted-foreground"
                title={s.model}
              >
                {modelPill}
              </Badge>
            )}
          </div>
        </div>
      );
    }

    const actions = (onNewSessionIn || onRename || onReload || onTogglePin || onToggleArchive) && editingSessionId !== s.sessionId && (
      <span
        className={cn(
          "absolute right-1 top-1 flex items-center gap-0.5 rounded-md bg-secondary px-0.5 shadow-sm transition-opacity",
          // A touch screen has no hover: the open session shows its buttons in a row of their own there.
          "[@media(hover:none)]:static [@media(hover:none)]:mt-1 [@media(hover:none)]:justify-around [@media(hover:none)]:bg-transparent [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none",
          !isActive && "[@media(hover:none)]:hidden",
          !reloadingSessionIds?.has(s.sessionId) && "opacity-0 group-hover/session:opacity-100 focus-within:opacity-100",
        )}
      >
          {onNewSessionIn && newSessionTargets([s]).length > 0 && (
            <button
              type="button"
              className="p-1 rounded [@media(hover:none)]:p-2 text-muted-foreground hover:text-primary hover:bg-accent/50 cursor-pointer transition-opacity"
              title={`New session in ${projectName(s.cwd)}`}
              aria-label="New session here"
              onClick={(e) => {
                e.stopPropagation();
                onNewSessionIn(s);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
          {onReload && s.active && (
            <button
              type="button"
              data-reload-session={s.sessionId}
              disabled={Boolean(reloadingSessionIds?.has(s.sessionId))}
              className={cn(
                "p-1 rounded [@media(hover:none)]:p-2 hover:bg-accent/50 cursor-pointer transition-opacity disabled:opacity-50",
                reloadingSessionIds?.has(s.sessionId)
                  ? "text-primary"
                  : "text-muted-foreground hover:text-primary",
              )}
              title="Reload session via pi-ws-server"
              aria-label="Reload session"
              onClick={(e) => {
                e.stopPropagation();
                onReload(s);
              }}
            >
              <RotateCw className={cn("h-3.5 w-3.5", reloadingSessionIds?.has(s.sessionId) && "animate-spin")} />
            </button>
          )}
          {onRename && (
            <button
              type="button"
              className="p-1 rounded [@media(hover:none)]:p-2 text-muted-foreground hover:text-primary hover:bg-accent/50 cursor-pointer transition-opacity"
              title="Rename session"
              aria-label="Rename session"
              onClick={(e) => {
                e.stopPropagation();
                setEditingSessionId(s.sessionId);
                setEditName(s.name || s.model || "");
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
          {onTogglePin && (
            <button
              type="button"
              className={cn(
                "p-1 rounded [@media(hover:none)]:p-2 hover:bg-accent/50 cursor-pointer transition-opacity",
                isPinned
                  ? "text-primary"
                  : "text-muted-foreground hover:text-primary",
              )}
              title={isPinned ? "Unpin session" : "Pin session"}
              aria-label={isPinned ? "Unpin session" : "Pin session"}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(s.sessionId);
              }}
            >
              {isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            </button>
          )}
          {onToggleArchive && (
            <button
              type="button"
              className="p-1 rounded [@media(hover:none)]:p-2 text-muted-foreground hover:text-primary hover:bg-accent/50 cursor-pointer transition-opacity"
              title={isArchived ? "Unarchive session" : "Archive session"}
              aria-label={isArchived ? "Unarchive session" : "Archive session"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleArchive(s.sessionId);
              }}
            >
              {isArchived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
            </button>
          )}
      </span>
    );

    return (
      <div
        key={rowKey}
        data-session-id={s.sessionId}
        data-waiting={isWaiting ? "true" : undefined}
        data-afk={s.active && s.afkActive ? "true" : undefined}
        data-supervised-peer={s.supervisedPeer ? "true" : undefined}
        data-remote={s.remote ? "true" : undefined}
        data-remote-main={isDirectRemoteMain ? "true" : undefined}
        data-nested-under={opts.nestedUnder}
        data-nested-under-project={opts.nestedUnderProject}
        data-nest-depth={nestDepth > 0 ? String(nestDepth) : undefined}
        className={cn(
          "group/session relative mx-2 cursor-pointer rounded-lg py-1.5 text-[13px] transition-colors min-w-0",
          indentClass,
          isActive ? "bg-accent" : isWaiting ? "bg-amber-500/[0.07] hover:bg-amber-500/15" : "hover:bg-accent/50",
          !s.active && "opacity-70",
        )}
        onClick={() => onSelect(s)}
      >
        {opts.showLocation && (
          <div className="mb-0.5 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <ProjectTile cwd={s.projectRoot || s.cwd} />
            <span className="min-w-0 flex-1 truncate" title={`Session lives in ${s.cwd}`}>{projectName(s.projectRoot || s.cwd)}</span>
          </div>
        )}
        <div className={cn("flex min-w-0 items-center gap-1.5", isActive || isWaiting ? "font-semibold text-foreground" : s.active ? "font-medium text-foreground" : "text-muted-foreground")}>
          {nestDepth > 0 && <span aria-hidden="true" className="shrink-0 select-none text-[10px] text-muted-foreground">↳</span>}
          {!s.active && <Pause className="h-3 w-3 flex-shrink-0 text-muted-foreground" aria-label="offline" />}
          {s.active && isBusy && (
            <span className="relative flex h-2 w-2 flex-shrink-0" aria-label="working">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-500 opacity-60" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500" />
            </span>
          )}
          {runningAgents > 0 && (
            <span
              data-running-agents={runningAgents}
              className="text-[10px] text-yellow-600 dark:text-yellow-400 shrink-0"
              title={`${runningAgents} running async subagent${runningAgents === 1 ? "" : "s"}`}
            >
              ⏳{runningAgents}
            </span>
          )}
          {editingSessionId === s.sessionId ? (
            <input
              aria-label="Session name"
              className="bg-transparent border-b border-primary outline-none text-[13px] w-full min-w-0"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editName.trim()) {
                  onRename?.(s.sessionId, editName.trim());
                  setEditingSessionId(null);
                }
                if (e.key === "Escape") setEditingSessionId(null);
              }}
              onBlur={() => setEditingSessionId(null)}
              autoFocus
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <>
              <span className="truncate min-w-0 flex-1" title={displayLabel}>{displayLabel}</span>
              {opts.childSummary && (() => {
                const peerCount = opts.childSummary.count;
                const subCount = opts.childSummary.subagentCount ?? 0;
                const summaryParts: string[] = [];
                if (peerCount > 0) summaryParts.push(`${peerCount} ${peerCount === 1 ? "peer" : "peers"}`);
                if (subCount > 0) summaryParts.push(`⚡${subCount}`);
                const summaryLabel = summaryParts.join(" · ");
                return (
                <button
                  type="button"
                  data-toggle-children={s.sessionId}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-muted/70 hover:bg-accent text-[11px] font-normal text-muted-foreground hover:text-primary cursor-pointer shrink-0"
                  aria-expanded={opts.childSummary.expanded}
                  aria-label={opts.childSummary.expanded ? `Collapse ${summaryLabel}` : `Expand ${summaryLabel}`}
                  title={opts.childSummary.expanded ? "Collapse nested sessions" : `Expand ${summaryLabel}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    opts.childSummary!.onToggle();
                  }}
                >
                  {opts.childSummary.expanded ? <ChevronDown className="h-2.5 w-2.5 shrink-0" /> : <ChevronRight className="h-2.5 w-2.5 shrink-0" />}
                  <span>{summaryLabel}</span>
                  {!opts.childSummary.expanded && renderAttentionBadge(opts.childSummary.waiting)}
                  {!opts.childSummary.expanded && opts.childSummary.busy > 0 && (
                    <span data-busy-badge="true" className="text-green-600 dark:text-green-400">●{opts.childSummary.busy}</span>
                  )}
                </button>
                );
              })()}
            </>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
          {isWaiting && (
            <span className="shrink-0 font-semibold text-amber-700 dark:text-amber-400 whitespace-nowrap" aria-label="waiting for input">
              waiting for input
            </span>
          )}
          {s.branch && (
            <span className="flex items-center gap-0.5 min-w-0">
              <GitBranch className="h-3 w-3 shrink-0" />
              <span className={cn("shrink-0", s.gitDirty ? "text-red-500" : "text-green-500")}>
                {s.gitDirty ? "●" : "✓"}
              </span>
              <span className="truncate">{s.branch}</span>
            </span>
          )}
          {s.comsProject && !opts.nested && (
            <span className="flex items-center gap-0.5 min-w-0 text-cyan-700 dark:text-cyan-400/90" title={`Coms project: ${s.comsProject}${s.comsName ? ` (you are ${s.comsName})` : ""}`}>
              <span aria-hidden="true" className="shrink-0">◆</span>
              {/* The usual project name is the folder path again: the tooltip is enough for that. */}
              {s.comsProject !== deriveComsProjectFromCwd(s.cwd) && <span className="truncate max-w-[5rem]">{s.comsProject}</span>}
            </span>
          )}
          {s.active && s.afkActive && (
            <span
              data-afk-badge="true"
              data-afk-scope={s.afkScope ?? "global"}
              className="shrink-0 rounded px-1 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold whitespace-nowrap"
              title={
                s.afkScope === "local"
                  ? "Session-local AFK active (/afk --local)"
                  : s.afkReason === "auto"
                    ? "Global AFK mode active (auto-AFK timeout)"
                    : "Global AFK mode active (/afk)"
              }
            >
              {s.afkScope === "local" ? "AFK (local)" : "AFK"}
            </span>
          )}
          {s.remote && (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-remote-badge"
              data-machine={s.machine ?? ""}
              data-remote-kind={isDirectRemoteMain ? "main" : "peer"}
              className={cn(
                "text-[10px] px-1 py-0 h-4 shrink-0",
                isDirectRemoteMain
                  ? "border-sky-500/50 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                  : "border-indigo-500/40 text-indigo-700 dark:text-indigo-300",
              )}
              title={
                isDirectRemoteMain
                  ? s.machine
                    ? `Direct remote Pi session on ${s.machine}`
                    : "Direct remote Pi session"
                  : s.machine
                    ? `Remote machine: ${s.machine}`
                    : "Remote session"
              }
            >
              {s.machine ? `remote · ${s.machine}` : "remote"}
            </Badge>
          )}
          {s.container || containerName ? (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-runtime-badge"
              data-runtime={containerName ? "podman" : "container"}
              className="text-[10px] px-1 py-0 h-4 shrink-0"
              title={containerName ? `Podman sandbox: ${containerName}` : "Containerized session"}
            >
              {containerName ? "🐳" : "📦"}
            </Badge>
          ) : isDirectRemoteMain ? (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-runtime-badge"
              data-runtime="remote-host"
              className="text-[10px] px-1 py-0 h-4 shrink-0 border-sky-500/40 text-sky-700 dark:text-sky-300"
              title={s.machine ? `Remote host: ${s.machine}` : "Remote host session"}
            >
              🖥️
            </Badge>
          ) : s.supervisedPeer ? (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-runtime-badge"
              data-runtime="host"
              className="text-[10px] px-1 py-0 h-4 shrink-0"
              title="Host process"
            >
              💻
            </Badge>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <span title={`Started ${new Date(s.startedAt).toLocaleString()}`}>{ago(s.startedAt)}</span>
            {s.active && typeof s.sessionCostUsd === "number" && Number.isFinite(s.sessionCostUsd) && s.sessionCostUsd > 0 && (
              <span
                data-testid="sidebar-session-cost"
                className="shrink-0 tabular-nums"
                title={formatSessionCostTooltip(s.sessionCostUsd, s.sessionUsageTotals)}
              >
                {formatSessionCostUsd(s.sessionCostUsd)}
              </span>
            )}
          </span>
        </div>
        {actions}
      </div>
    );
  };

  const archivedWaitingCount = archived.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)).length;

  const toggleProject = (key: string) => {
    log.debug("group toggled", { key });
    setCollapsedProjects(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); // was collapsed → expand
      else next.add(key); // was expanded → collapse
      return next;
    });
  };

  const waitingCount = sessions.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)).length;
  const activeCwd = sessions.find((s) => s.sessionId === activeSessionId)?.cwd ?? null;
  const shown = overviewOpen ? null : activeCwd;
  const footerButton = "inline-flex size-8 max-md:size-10 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";
  const footerPopover = "w-80 max-w-[94vw] max-h-[70vh] overflow-y-auto p-0";

  return (
    <div className="flex flex-col h-full min-w-0 overflow-hidden bg-sidebar">
      <div className="shrink-0 px-2.5 pt-2.5">
        <ServiceNav current="pidash" urls={serviceUrls} session={shown && activeSessionId} worktree={shown} />
      </div>
      <div data-testid="sidebar-header" className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 px-3.5 pt-2.5 pb-1.5 shrink-0 min-w-0">
        <span className="flex items-center gap-2 min-w-0 shrink-0">
          <span className="text-[15px] font-semibold">PiDash</span>
          <HubStatus connected={connected} onDaemons={(data) => setServiceUrls(serviceUrlsOf(data, window.location?.hostname))} />
          {!connected && (
            <span role="status" className="text-xs font-medium text-red-600 dark:text-red-400" title="This page lost its connection to PiDash and tries again">Disconnected</span>
          )}
        </span>
        <span className="flex items-center shrink-0 ml-auto">
          {onNewSession && (
            <Button variant="ghost" size="sm" className="size-8 max-md:size-10 p-0 text-muted-foreground hover:text-foreground" onClick={onNewSession} title="New session" aria-label="New session">
              <Plus className="size-4" />
            </Button>
          )}
          <Button variant="ghost" size="sm" className="size-8 max-md:size-10 p-0 text-muted-foreground hover:text-foreground" onClick={onToggle} title="Hide sidebar" aria-label="Hide sidebar">
            <PanelLeftClose className="size-4" />
          </Button>
        </span>
      </div>
      <div className="shrink-0 space-y-0.5 px-2.5 pb-1">
        {onFindSession && (
          <button type="button" onClick={onFindSession} className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-left text-[13px] text-muted-foreground hover:text-foreground max-md:py-2.5">
            <Search className="size-4 shrink-0" aria-hidden="true" />
            Find a session
          </button>
        )}
        {onOverview && (
          <button
            type="button"
            aria-pressed={overviewOpen}
            onClick={onOverview}
            className={cn("flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] max-md:py-2.5", overviewOpen ? "bg-accent" : "hover:bg-accent/50")}
          >
            <LayoutGrid className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">Overview</span>
            {renderAttentionBadge(waitingCount)}
          </button>
        )}
        {onGroupBy && (
          <div role="group" aria-label="Group sessions by" className="flex items-center gap-1 px-1.5 pt-2 text-xs text-muted-foreground">
            <span className="mr-auto">Group by</span>
            {(["state", "project"] as const).map((g) => (
              <button
                key={g}
                type="button"
                aria-pressed={groupBy === g}
                onClick={() => onGroupBy(g)}
                className={cn("cursor-pointer rounded-md px-2 py-0.5 max-md:py-2", groupBy === g ? "bg-accent text-foreground" : "hover:text-foreground")}
              >
                {g === "state" ? "State" : "Project"}
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        data-testid="sidebar-session-list"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pb-3"
      >
        {sessions.length === 0 && (
          <p className="p-4 text-center text-xs text-muted-foreground">No sessions</p>
        )}

        {pinned.length > 0 && (
          <div data-section="pinned">
            <div className="flex items-center gap-1.5 mx-2 rounded-md px-2 pt-3 pb-1 text-xs text-muted-foreground">
              <Pin className="h-3 w-3 shrink-0" />
              <span className="truncate">Pinned</span>
              <span className="ml-auto text-[10px] font-normal text-muted-foreground">{pinned.length}</span>
            </div>
            {pinned.map((s) => {
              const subs = subagentsByParent.get(s.sessionId) ?? [];
              return (
                <div key={`pinned:${s.sessionId}`}>
                  {renderSession(s, { showLocation: true, keyPrefix: "pinned", compactIndent: true })}
                  {subs.map((sub) => renderSession(sub, { keyPrefix: "pinned", nested: true, nestDepth: 1, nestedUnder: s.sessionId }))}
                </div>
              );
            })}
          </div>
        )}

        {sortedGroups.map((group) => {
          const name = group.name;
          const isDuplicateName = (groupNameCounts.get(name) ?? 0) > 1;
          const parentSegment = isDuplicateName
            ? (group.id.includes("/") || group.id.includes("\\")
                ? group.id.split(/[\\/]/).filter(Boolean).slice(-2, -1)[0]
                : group.id.split("__").filter(Boolean).slice(-2, -1)[0]) || ""
            : "";
          const groupKey = groupCollapseKey(group);
          const isExpanded = !collapsedProjects.has(groupKey);
          const count = group.sessions.length;
          const busyCount = group.sessions.filter((s) => isSessionBusy(s)).length;
          const waitingCount = group.sessions.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)).length;

          return (
            <div key={group.id} data-project-group={name} data-project-path={group.id}>
              {/* Project header */}
              <div
                className={cn(
                  "flex items-center gap-1.5 cursor-pointer text-muted-foreground hover:text-foreground mx-2 rounded-md px-2 pt-3 pb-1 text-xs",
                )}
                onClick={() => toggleProject(groupKey)}
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                title={group.cwd || name}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  toggleProject(groupKey);
                }}
              >
                {isExpanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                {groupBy === "project" && <Folder className="h-3 w-3 shrink-0" />}
                <span className="truncate font-medium">
                  {name}
                  {parentSegment && (
                    <span className="ml-1 text-[10px] font-normal text-muted-foreground">({parentSegment})</span>
                  )}
                </span>
                <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                  {!isExpanded && renderAttentionBadge(waitingCount)}
                  <span>{count}</span>
                  {busyCount > 0 && groupBy === "project" && (
                    <span
                      data-busy-badge="true"
                      className="text-green-600 dark:text-green-400"
                      title={`${busyCount} active working session${busyCount === 1 ? "" : "s"}`}
                    >
                      ●{busyCount}
                    </span>
                  )}
                </span>
              </div>

              {/* Sessions in this group (with same-project supervised peers & live subagents nested under parent) */}
              {isExpanded && (
                <>
                  {group.nodes.map((node) => {
                    const pKey = parentPeersKey(node.session.sessionId);
                    const childrenExpanded = !collapsedProjects.has(pKey);
                    const directSubs = subagentsByParent.get(node.session.sessionId) ?? [];
                    const nestedSubCount =
                      directSubs.length +
                      node.children.reduce((n, c) => n + (subagentsByParent.get(c.sessionId)?.length ?? 0), 0);
                    const childBusy =
                      node.children.filter((c) => isSessionBusy(c)).length +
                      directSubs.filter((sub) => isSessionBusy(sub)).length;
                    const childWaiting = node.children.filter((c) => isSessionWaitingForInput(c, extraAttentionIds)).length;
                    return (
                      <div key={node.session.sessionId}>
                        {renderSession(node.session, {
                          showLocation: groupBy === "state",
                          childSummary: node.children.length > 0 || nestedSubCount > 0
                            ? {
                                count: node.children.length,
                                subagentCount: nestedSubCount,
                                busy: childBusy,
                                waiting: childWaiting,
                                expanded: childrenExpanded,
                                onToggle: () => toggleProject(pKey),
                              }
                            : undefined,
                        })}
                        {childrenExpanded && (
                          <>
                            {directSubs.map((sub) =>
                              renderSession(sub, {
                                nested: true,
                                nestDepth: 1,
                                nestedUnder: node.session.sessionId,
                              }),
                            )}
                            {node.children.map((child) => {
                              const peerSubs = subagentsByParent.get(child.sessionId) ?? [];
                              return (
                                <div key={child.sessionId}>
                                  {renderSession(child, {
                                    nested: true,
                                    nestDepth: 1,
                                    nestedUnder: node.session.sessionId,
                                  })}
                                  {peerSubs.map((sub) =>
                                    renderSession(sub, {
                                      nested: true,
                                      nestDepth: 2,
                                      nestedUnder: child.sessionId,
                                    }),
                                  )}
                                </div>
                              );
                            })}
                          </>
                        )}
                      </div>
                    );
                  })}
                  {group.projectPeers.length > 0 && (() => {
                    const fallbackPeersKey = projectPeersCollapseKey(group);
                    const fallbackPeersExpanded = !collapsedProjects.has(fallbackPeersKey);
                    const fallbackBusy = group.projectPeers.filter((p) => isSessionBusy(p)).length;
                    const fallbackWaiting = group.projectPeers.filter((p) => isSessionWaitingForInput(p, extraAttentionIds)).length;
                    return (
                      <div data-project-peers-group={group.id}>
                        <div
                          data-toggle-project-peers={group.id}
                          className="flex items-center gap-1.5 mx-2 rounded-md px-2 py-1.5 cursor-pointer text-xs text-muted-foreground hover:bg-accent/50 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset min-w-0"
                          role="button"
                          tabIndex={0}
                          aria-expanded={fallbackPeersExpanded}
                          title={fallbackPeersExpanded ? "Collapse project peers" : `Expand ${group.projectPeers.length} project peer${group.projectPeers.length === 1 ? "" : "s"}`}
                          onClick={() => toggleProject(fallbackPeersKey)}
                          onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            toggleProject(fallbackPeersKey);
                          }}
                        >
                          {fallbackPeersExpanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                          <span className="truncate">Peers ({group.projectPeers.length})</span>
                          <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                            {!fallbackPeersExpanded && renderAttentionBadge(fallbackWaiting)}
                            {!fallbackPeersExpanded && fallbackBusy > 0 && (
                              <span
                                data-busy-badge="true"
                                className="text-green-600 dark:text-green-400"
                                title={`${fallbackBusy} busy peer${fallbackBusy === 1 ? "" : "s"}`}
                              >
                                ●{fallbackBusy}
                              </span>
                            )}
                          </span>
                        </div>
                        {fallbackPeersExpanded && group.projectPeers.map((peer) => {
                          const peerSubs = subagentsByParent.get(peer.sessionId) ?? [];
                          return (
                            <div key={peer.sessionId}>
                              {renderSession(peer, {
                                nested: true,
                                nestDepth: 1,
                                nestedUnderProject: name,
                              })}
                              {peerSubs.map((sub) =>
                                renderSession(sub, {
                                  nested: true,
                                  nestDepth: 2,
                                  nestedUnder: peer.sessionId,
                                }),
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                  {group.projectSubagents.map((sub) =>
                    renderSession(sub, {
                      nested: true,
                      nestDepth: 1,
                      nestedUnderProject: name,
                    }),
                  )}
                </>
              )}
            </div>
          );
        })}
        {orphanSubagents.length > 0 && (
          <div className="mt-1" data-section="subagents">
            <div
              className="flex items-center gap-1.5 mx-2 rounded-md px-2 pt-3 pb-1 text-xs cursor-pointer text-muted-foreground hover:text-foreground focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
              onClick={() => setOrphanSubagentsOpen((prev) => !prev)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                setOrphanSubagentsOpen((prev) => !prev);
              }}
              role="button"
              tabIndex={0}
              aria-expanded={orphanSubagentsOpen}
              title={`${orphanSubagents.length} live subagent${orphanSubagents.length === 1 ? "" : "s"}`}
            >
              {orphanSubagentsOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span aria-hidden="true" className="text-amber-500 dark:text-amber-400 shrink-0">⚡</span>
              <span className="truncate">Subagents</span>
              <span className="ml-auto text-[10px] font-normal shrink-0">{orphanSubagents.length}</span>
            </div>
            {orphanSubagentsOpen && orphanSubagents.map((sub) => renderSession(sub, { keyPrefix: "orphan-subagent", compactIndent: true }))}
          </div>
        )}

        {archived.length > 0 && (
          <div className="mt-1" data-section="archived">
            <div
              className="flex items-center gap-1.5 mx-2 rounded-md px-2 pt-3 pb-1 text-xs cursor-pointer text-muted-foreground hover:text-foreground focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
              onClick={() => {
                setArchivedSectionOpen((prev) => {
                  const next = !prev;
                  log.debug("archived section toggled", { open: next, count: archived.length });
                  return next;
                });
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                setArchivedSectionOpen((prev) => !prev);
              }}
              role="button"
              tabIndex={0}
              aria-expanded={archivedSectionOpen}
              title={`${archived.length} archived session${archived.length === 1 ? "" : "s"}`}
            >
              {archivedSectionOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <Archive className="h-3 w-3 shrink-0" />
              <span className="truncate">Archived</span>
              <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                {!archivedSectionOpen && renderAttentionBadge(archivedWaitingCount)}
                <span>{archived.length}</span>
              </span>
            </div>
            {archivedSectionOpen && archived.map((s) => {
              const subs = subagentsByParent.get(s.sessionId) ?? [];
              return (
                <div key={`archived:${s.sessionId}`}>
                  {renderSession(s, { showLocation: true, keyPrefix: "archived", compactIndent: true })}
                  {subs.map((sub) =>
                    renderSession(sub, {
                      keyPrefix: "archived",
                      nested: true,
                      nestDepth: 1,
                      nestedUnder: s.sessionId,
                    }),
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div data-testid="sidebar-footer" className="flex shrink-0 items-center border-t border-border px-2 py-1">
        <Popover>
          <PopoverTrigger className={footerButton} title="Decision model"><Cpu className="size-4" /></PopoverTrigger>
          <PopoverContent className={footerPopover}>
            <DecisionModelSection
              activeCwd={activeCwd}
              statsRevision={decisionStatsRevision(sessions)}
            />
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger className={footerButton} title="Skills"><BookOpen className="size-4" /></PopoverTrigger>
          <PopoverContent className={footerPopover}><SkillsSection activeCwd={activeCwd} /></PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger className={footerButton} title="Discord"><Hash className="size-4" /></PopoverTrigger>
          <PopoverContent className={footerPopover}><DiscordStatusSection activeCwd={activeCwd} /></PopoverContent>
        </Popover>
        <span className="flex-1" />
        {notifications && <NotificationSettings
          permission={notifications.permission}
          supported={notifications.supported}
          preferences={notifications.preferences}
          setPreference={notifications.setPreference}
          requestPermission={notifications.requestPermission}
        />}
        <Button
          variant="ghost"
          size="sm"
          className="size-8 max-md:size-10 p-0 text-muted-foreground hover:text-primary"
          onClick={toggleTheme}
          title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </Button>
        {onSettings && (
          <Button variant="ghost" size="sm" className="size-8 max-md:size-10 p-0 text-muted-foreground hover:text-foreground" onClick={onSettings} title="Keyboard shortcuts" aria-label="Keyboard shortcuts">
            <Keyboard className="size-4" />
          </Button>
        )}
      </div>
    </div>
  );
}
