import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, Circle, Pause, PanelLeftClose, ChevronRight, ChevronDown, Folder, Settings, Pencil, Plus, MessagesSquare, Sun, Moon, Pin, PinOff, Archive, ArchiveRestore } from "lucide-react";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { NotificationSettings } from "@/components/NotificationSettings";
import { cn } from "@/lib/utils";
import type { SessionInfo, NotificationPreferences } from "@/types";
import { sessionActivityDisplay } from "@/lib/activity-display";
import { isPeerBusy } from "../../../../coms/coms-registry-core.ts";
import { loadTheme, setTheme, type Theme } from "@/lib/theme";
import { createLogger } from "@/lib/create-logger";
import { capSessionIdSet, isSessionWaitingForInput, MAX_PERSISTED_SESSION_IDS, partitionSidebarSessions, sessionRowDisplayLabel } from "@/lib/pidash-ux-helpers";

const log = createLogger("SessionSidebar");
const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set();

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function runningAsyncAgentCount(s: SessionInfo): number {
  return s.active && typeof s.runningAsyncAgents === "number" && s.runningAsyncAgents > 0 ? s.runningAsyncAgents : 0;
}

function isSessionBusy(s: SessionInfo): boolean {
  if (!s.active) return false;
  const status = sessionActivityDisplay(s);
  return isPeerBusy({ busy: status.isWorking, workload: { agents: runningAsyncAgentCount(s) } });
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
  onRename?: (sessionId: string, name: string) => void;
  pinnedSessionIds?: ReadonlySet<string>;
  archivedSessionIds?: ReadonlySet<string>;
  extraAttentionIds?: ReadonlySet<string>;
  onTogglePin?: (sessionId: string) => void;
  onToggleArchive?: (sessionId: string) => void;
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
const comsKey = (project: string) => `coms:${project}`;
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
  onRename,
  pinnedSessionIds,
  archivedSessionIds,
  extraAttentionIds,
  onTogglePin,
  onToggleArchive,
  notifications,
}: Props) {
  const [collapsedProjects, setCollapsedProjectsRaw] = useState<Set<string>>(() => loadCollapsedProjects());
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [archivedSectionOpen, setArchivedSectionOpen] = useState(false);
  // Coms section: collapsible bottom view reserved strictly for cross-project or
  // unattached peers (hidden completely when empty).
  const [comsSectionOpen, setComsSectionOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("pidash-coms-section-open") !== "false"; } catch { return true; }
  });
  const toggleComsSection = () => {
    setComsSectionOpen((prev) => {
      const next = !prev;
      log.debug("coms section toggled", { open: next });
      try { localStorage.setItem("pidash-coms-section-open", String(next)); } catch {}
      return next;
    });
  };
  const [theme, setThemeState] = useState<Theme>(() => loadTheme());
  const { pinned, groups: sortedGroups, coms: sortedComsProjects, archived, subagentsByParent, orphanSubagents } = useMemo(
    () => partitionSidebarSessions(sessions, {
      pinnedIds: pinnedSessionIds ?? EMPTY_SESSION_IDS,
      archivedIds: archivedSessionIds ?? EMPTY_SESSION_IDS,
    }),
    [sessions, pinnedSessionIds, archivedSessionIds],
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
      (groupNameCounts.get(group.name) ?? 0) > 1 ? group.id : group.name,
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
  // owning directory group, parent peers list, project fallback peers list, Coms section,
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

    const owningComs = sortedComsProjects.find((c) =>
      c.sessions.some(
        (s) =>
          s.sessionId === activeSessionId ||
          (subagentsByParent.get(s.sessionId)?.some((sub) => sub.sessionId === activeSessionId) ?? false),
      ),
    );
    if (owningComs) {
      lastRevealedSessionIdRef.current = activeSessionId;
      setComsSectionOpen((prev) => {
        if (prev) return prev;
        log.debug("auto-expanded coms section for selected session", { sessionId: activeSessionId, project: owningComs.project });
        return true;
      });
      const projectComsKey = comsKey(owningComs.project);
      setCollapsedProjects((prev) => {
        if (!prev.has(projectComsKey)) return prev;
        log.debug("auto-expanded coms sub-project for selected session", { sessionId: activeSessionId, project: owningComs.project });
        const next = new Set(prev);
        next.delete(projectComsKey);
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
  }, [activeSessionId, archived, pinned, sortedGroups, sortedComsProjects, subagentsByParent, orphanSubagents, groupCollapseKey, projectPeersCollapseKey, setCollapsedProjects]);

  if (collapsed) return null;

  const renderAttentionBadge = (waitingCount: number) => {
    if (waitingCount <= 0) return null;
    return (
      <span
        data-attention-badge="true"
        className="inline-flex items-center gap-0.5 px-1 rounded-full bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 font-medium shrink-0"
        title={`${waitingCount} session${waitingCount === 1 ? "" : "s"} waiting for input`}
        aria-label={`${waitingCount} waiting for input`}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" aria-hidden="true" />
        {waitingCount}
      </span>
    );
  };

  /** One session row — shared by Pinned, directory groups (including nested peers & subagents), Coms, and Archived. */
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
    const rowKey = opts.keyPrefix ? `${opts.keyPrefix}:${s.sessionId}` : s.sessionId;
    const displayLabel = sessionRowDisplayLabel(s, { preferComsName: opts.preferComsName });
    const nestDepth: 0 | 1 | 2 = opts.nestDepth ?? (opts.nested ? 1 : 0);
    const indentClass = nestDepth === 2
      ? "pl-14 pr-2.5"
      : nestDepth === 1
        ? "pl-10 pr-2.5"
        : opts.compactIndent
          ? "pl-3 pr-2.5"
          : "pl-7 pr-2.5";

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
            "group/session py-1.5 cursor-pointer transition-colors border-b border-border/40 min-w-0 overflow-hidden",
            indentClass,
            "bg-amber-500/[0.04]",
            isActive
              ? "bg-accent border-l-3 border-l-amber-500"
              : "hover:bg-accent/30",
            !s.active && "opacity-65",
          )}
          onClick={() => onSelect(s)}
        >
          <div className="text-[11px] font-medium flex items-center gap-1.5 min-w-0 overflow-hidden text-foreground/90">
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
            {modelPill && (
              <Badge
                variant="outline"
                data-testid="sidebar-subagent-model-pill"
                className="text-[9px] px-1 py-0 h-3.5 max-w-[6.5rem] truncate shrink-0 font-normal text-muted-foreground"
                title={s.model}
              >
                {modelPill}
              </Badge>
            )}
          </div>
        </div>
      );
    }

    return (
      <div
        key={rowKey}
        data-session-id={s.sessionId}
        data-waiting={isWaiting ? "true" : undefined}
        data-afk={s.active && s.afkActive ? "true" : undefined}
        data-supervised-peer={s.supervisedPeer ? "true" : undefined}
        data-nested-under={opts.nestedUnder}
        data-nested-under-project={opts.nestedUnderProject}
        data-nest-depth={nestDepth > 0 ? String(nestDepth) : undefined}
        className={cn(
          "group/session py-2 cursor-pointer transition-colors border-b border-border/50 min-w-0",
          indentClass,
          nestDepth > 0 && "bg-muted/20",
          isActive
            ? cn("bg-accent border-l-3", isWaiting ? "border-l-cyan-500" : "border-l-primary")
            : isWaiting
              ? "bg-cyan-500/10 border-l-3 border-l-cyan-500 hover:bg-cyan-500/15"
              : "hover:bg-accent/30",
          !s.active && "opacity-65",
        )}
        onClick={() => onSelect(s)}
      >
        <div className={cn("text-xs font-medium flex items-center gap-1.5 min-w-0", s.active ? "text-primary" : "text-muted-foreground")}>
          {nestDepth > 0 && (
            <span aria-hidden="true" className="text-[10px] text-muted-foreground/70 shrink-0 select-none">↳</span>
          )}
          {opts.showLocation && (
            <span
              className="shrink-0 flex items-center gap-0.5 px-1 rounded border border-border bg-muted text-[9px] font-normal text-muted-foreground"
              title={`Session lives in ${s.cwd}`}
            >
              <Folder className="h-2.5 w-2.5 shrink-0" />
              <span className="max-w-[5.5rem] truncate">{s.cwd.split("/").pop() || s.cwd}</span>
            </span>
          )}
          {!s.active && <Pause className="h-3 w-3 flex-shrink-0 text-muted-foreground" />}
          {s.active && isBusy && (
            <span className="relative flex h-2 w-2 flex-shrink-0" aria-label="working">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-green-400" />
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
          {isWaiting && (
            <span className="h-2 w-2 flex-shrink-0 rounded-full bg-cyan-400" aria-label="waiting for input" />
          )}
          {editingSessionId === s.sessionId ? (
            <input
              className="bg-transparent border-b border-primary outline-none text-xs w-full min-w-0"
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
              <span className="truncate min-w-0 flex-1">{displayLabel}</span>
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
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-muted/70 hover:bg-accent text-[10px] font-normal text-muted-foreground hover:text-primary cursor-pointer shrink-0"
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
              {(onRename || onTogglePin || onToggleArchive) && (
                <span className="flex items-center gap-0.5 shrink-0">
                  {onRename && (
                    <button
                      type="button"
                      className="p-0.5 rounded opacity-0 group-hover/session:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-primary hover:bg-accent/50 cursor-pointer transition-opacity"
                      title="Rename session"
                      aria-label="Rename session"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingSessionId(s.sessionId);
                        setEditName(s.name || s.model || "");
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  )}
                  {onTogglePin && (
                    <button
                      type="button"
                      className={cn(
                        "p-0.5 rounded hover:bg-accent/50 cursor-pointer transition-opacity",
                        isPinned
                          ? "text-primary opacity-85 group-hover/session:opacity-100"
                          : "opacity-0 group-hover/session:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-primary",
                      )}
                      title={isPinned ? "Unpin session" : "Pin session"}
                      aria-label={isPinned ? "Unpin session" : "Pin session"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePin(s.sessionId);
                      }}
                    >
                      {isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                    </button>
                  )}
                  {onToggleArchive && (
                    <button
                      type="button"
                      className="p-0.5 rounded opacity-0 group-hover/session:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-primary hover:bg-accent/50 cursor-pointer transition-opacity"
                      title={isArchived ? "Unarchive session" : "Archive session"}
                      aria-label={isArchived ? "Unarchive session" : "Archive session"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleArchive(s.sessionId);
                      }}
                    >
                      {isArchived ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
                    </button>
                  )}
                </span>
              )}
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-muted-foreground min-w-0 overflow-hidden">
          {s.branch && (
            <span className="flex items-center gap-0.5 min-w-0">
              <GitBranch className="h-2.5 w-2.5 shrink-0" />
              <span className={cn("shrink-0", s.gitDirty ? "text-red-500" : "text-green-500")}>
                {s.gitDirty ? "●" : "✓"}
              </span>
              <span className="truncate">{s.branch}</span>
            </span>
          )}
          {s.comsProject && !opts.nested && (
            <span className="flex items-center gap-0.5 min-w-0 text-cyan-700 dark:text-cyan-400/90" title={`Coms project: ${s.comsProject}${s.comsName ? ` (you are ${s.comsName})` : ""}`}>
              <span aria-hidden="true" className="shrink-0">◆</span>
              <span className="truncate max-w-[5rem]">{s.comsProject}</span>
            </span>
          )}
          <span className="shrink-0">{ago(s.startedAt)}</span>
          {isWaiting && (
            <span className="shrink-0 rounded px-1 bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 font-medium whitespace-nowrap">
              waiting for input
            </span>
          )}
          {s.active && s.afkActive && (
            <span
              data-afk-badge="true"
              className="shrink-0 rounded px-1 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold whitespace-nowrap"
              title={
                s.afkReason === "auto"
                  ? "AFK mode active (auto-AFK timeout)"
                  : "AFK mode active (/afk)"
              }
            >
              AFK
            </span>
          )}
          {s.container || containerName ? (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-runtime-badge"
              data-runtime={containerName ? "podman" : "container"}
              className="text-[8px] px-1 py-0 h-3 shrink-0"
              title={containerName ? `Podman sandbox: ${containerName}` : "Containerized session"}
            >
              {containerName ? "🐳" : "📦"}
            </Badge>
          ) : s.supervisedPeer ? (
            <Badge
              variant="outline"
              data-testid="sidebar-peer-runtime-badge"
              data-runtime="host"
              className="text-[8px] px-1 py-0 h-3 shrink-0"
              title="Host process"
            >
              💻
            </Badge>
          ) : null}
        </div>
      </div>
    );
  };


  // ── Cross-project / unattached Coms summary counts ──────────────────
  const comsEntries = sortedComsProjects.map((entry) => ({
    project: entry.project,
    sessions: entry.sessions,
    busy: entry.sessions.filter((s) => isSessionBusy(s)).length,
    waiting: entry.sessions.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)).length,
  }));
  const comsMemberCount = comsEntries.reduce((n, info) => n + info.sessions.length, 0);
  const comsBusyCount = comsEntries.reduce((n, info) => n + info.busy, 0);
  const comsWaitingCount = comsEntries.reduce((n, info) => n + info.waiting, 0);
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

  return (
    <div className="flex flex-col h-full border-r border-border min-w-0 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-border shrink-0 min-w-0">
        <span className="text-sm font-bold text-primary">pidash</span>
        <span className="flex items-center gap-2">
          <Circle className={cn("h-2 w-2 fill-current", connected ? "text-green-500" : "text-red-500")} />
          {onNewSession && (
            <Button variant="ghost" size="sm" className="h-6 w-6 p-0 text-muted-foreground hover:text-primary" onClick={onNewSession} title="New session">
              <Plus className="h-3.5 w-3.5" />
            </Button>
          )}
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
            className="h-6 w-6 p-0 text-muted-foreground hover:text-primary"
            onClick={() => {
              const next: Theme = theme === "dark" ? "light" : "dark";
              setThemeState(next);
              setTheme(next);
            }}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          >
            {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </Button>
          {onSettings && (
            <Button variant="ghost" size="sm" className="h-6 w-6 p-0 text-muted-foreground" onClick={onSettings}>
              <Settings className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button variant="ghost" size="sm" className="h-6 w-6 p-0 text-muted-foreground" onClick={onToggle}>
            <PanelLeftClose className="h-3.5 w-3.5" />
          </Button>
        </span>
      </div>
      <div
        data-testid="sidebar-session-list"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
      >
        {sessions.length === 0 && (
          <p className="p-4 text-center text-xs text-muted-foreground">No sessions</p>
        )}

        {pinned.length > 0 && (
          <div className="border-b border-border" data-section="pinned">
            <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-primary border-b border-border/60">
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
            ? group.id.split(/[\\/]/).filter(Boolean).slice(-2, -1)[0] || ""
            : "";
          const groupKey = groupCollapseKey(group);
          const isExpanded = !collapsedProjects.has(groupKey);
          const hasActive = group.sessions.some(s => s.active);
          const count = group.sessions.length;
          const busyCount = group.sessions.filter((s) => isSessionBusy(s)).length;
          const waitingCount = group.sessions.filter((s) => isSessionWaitingForInput(s, extraAttentionIds)).length;

          return (
            <div key={group.id} data-project-group={name} data-project-path={group.id}>
              {/* Project header */}
              <div
                className={cn(
                  "flex items-center gap-1.5 px-3 py-2 cursor-pointer text-sm font-semibold border-b border-border",
                  hasActive ? "text-primary" : "text-muted-foreground",
                  "hover:bg-accent/30",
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
                <Folder className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  {name}
                  {parentSegment && (
                    <span className="ml-1 text-[10px] font-normal text-muted-foreground">({parentSegment})</span>
                  )}
                </span>
                <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                  {!isExpanded && renderAttentionBadge(waitingCount)}
                  <span>{count}</span>
                  {busyCount > 0 && (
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
                          className="flex items-center gap-1.5 pl-7 pr-2.5 py-1.5 cursor-pointer text-[11px] font-medium text-muted-foreground border-b border-border/50 bg-muted/15 hover:bg-accent/30 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset min-w-0"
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
        {/* Coms section — strictly cross-project or unattached peers; hidden completely when empty (#1527). */}
        {comsEntries.length > 0 && (
          <div className="border-t border-border mt-1" data-section="coms">
            <div
              className="flex items-center gap-1.5 px-3 py-2 cursor-pointer text-sm font-semibold text-muted-foreground hover:bg-accent/30 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
              onClick={toggleComsSection}
              onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                toggleComsSection();
              }}
              role="button"
              tabIndex={0}
              aria-expanded={comsSectionOpen}
              title={`${comsMemberCount} cross-project/unattached peer${comsMemberCount === 1 ? "" : "s"} in ${comsEntries.length} coms project${comsEntries.length === 1 ? "" : "s"}`}
            >
              {comsSectionOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <MessagesSquare className="h-3 w-3 shrink-0" />
              <span className="truncate">Coms</span>
              <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                {!comsSectionOpen && renderAttentionBadge(comsWaitingCount)}
                <span>{comsMemberCount}</span>
                {comsBusyCount > 0 && <span className="text-green-600 dark:text-green-400">●{comsBusyCount}</span>}
              </span>
            </div>
            {comsSectionOpen && comsEntries.map((info) => {
              const projectKey = comsKey(info.project);
              const isProjectOpen = !collapsedProjects.has(projectKey);
              return (
                <div key={projectKey}>
                  <div
                    className="flex items-center gap-1.5 pl-5 pr-3 py-1.5 cursor-pointer text-xs font-medium text-muted-foreground hover:bg-accent/30 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
                    onClick={() => toggleProject(projectKey)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      toggleProject(projectKey);
                    }}
                    role="button"
                    tabIndex={0}
                    aria-expanded={isProjectOpen}
                  >
                    {isProjectOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                    <span aria-hidden="true" className="text-cyan-700 dark:text-cyan-400/90 shrink-0">◆</span>
                    <span className="truncate">{info.project}</span>
                    <span className="ml-auto flex items-center gap-1 text-[10px] font-normal shrink-0">
                      {!isProjectOpen && renderAttentionBadge(info.waiting)}
                      <span>{info.sessions.length}</span>
                    </span>
                  </div>
                  {isProjectOpen && info.sessions.map((s) => {
                    const subs = subagentsByParent.get(s.sessionId) ?? [];
                    return (
                      <div key={`coms:${info.project}:${s.sessionId}`}>
                        {renderSession(s, { showLocation: true, keyPrefix: `coms:${info.project}`, preferComsName: true })}
                        {subs.map((sub) =>
                          renderSession(sub, {
                            keyPrefix: `coms:${info.project}`,
                            nested: true,
                            nestDepth: 1,
                            nestedUnder: s.sessionId,
                          }),
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}

        {orphanSubagents.length > 0 && (
          <div className="border-t border-border mt-1" data-section="subagents">
            <div
              className="flex items-center gap-1.5 px-3 py-2 cursor-pointer text-sm font-semibold text-muted-foreground hover:bg-accent/30 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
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
          <div className="border-t border-border mt-1" data-section="archived">
            <div
              className="flex items-center gap-1.5 px-3 py-2 cursor-pointer text-sm font-semibold text-muted-foreground hover:bg-accent/30 focus:outline-none focus:ring-1 focus:ring-primary focus:ring-inset"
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
    </div>
  );
}
