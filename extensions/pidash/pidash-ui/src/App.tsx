import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelLeftOpen, Timer } from "lucide-react";
import { SessionSidebar } from "@/components/SessionSidebar";
import { InfoBar } from "@/components/InfoBar";
import { Overview } from "@/components/Overview";
import { SessionHeader } from "@/components/SessionHeader";
import { decisionStatsRevision, groupSidebarByState, type SidebarGrouping } from "@/lib/session-state";
import { MessageList } from "@/components/MessageList";
import { InputBar } from "@/components/InputBar";
import { useWebSocket } from "@/hooks/useWebSocket";
import { useSessions } from "@/hooks/useSessions";
import { useNotifications } from "@/hooks/useNotifications";
import { useKeybindings } from "@/hooks/useKeybindings";
import { useMessageHandler, nextId } from "@/hooks/useMessageHandler";
import { useKeyboardNavigation } from "@/hooks/useKeyboardNavigation";
import { useSidebarSessionFlags } from "@/hooks/useSidebarSessionFlags";
import { SessionSwitcher } from "@/components/SessionSwitcher";
import { KeybindingSettings } from "@/components/KeybindingSettings";
import { SidePanel, type PanelTab } from "@/components/SidePanel";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { createLogger } from "@/lib/create-logger";
import {
  DEEP_LINK_INACTIVE_PEER_SETTLE_MS,
  flattenSidebarSessions,
  formatDocumentTitle,
  isDefinitiveDeepLinkMatch,
  newSessionTargets,
  isSessionWaitingForInput,
  matchDeepLinkSession,
  parsePidashDeepLink,
  partitionSidebarSessions,
  sessionRowDisplayLabel,
  shouldPausePromptHotkeys,
  type PidashDeepLinkTarget,
} from "@/lib/pidash-ux-helpers";
import { cn } from "@/lib/utils";
import { useSidebarWidth } from "@ui/useSidebarWidth.ts";
import { goToPlace } from "@ui/web-ui.js";
import type { SessionInfo } from "@/types";

const log = createLogger("App");

const STORAGE_KEY = "pidash-state";

interface SavedState {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  watchPid: number | null;
  watchSessionId: string | null;
  /** Subagent that was open; when it is gone, `watchSessionId` (its parent) opens. */
  watchSubagentId?: string | null;
  overviewOpen?: boolean;
  activePanel?: string | null;
  sidebarGroupBy?: SidebarGrouping;
}

function loadState(): SavedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return { sidebarWidth: 280, sidebarCollapsed: false, watchPid: null, watchSessionId: null, activePanel: null };
}

function saveState(state: SavedState) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
}

function getBrowserLocationSearch(): string {
  try {
    return typeof window !== "undefined" && typeof window.location?.search === "string"
      ? window.location.search
      : "";
  } catch {
    return "";
  }
}

/** After the user went somewhere else, a refresh must not follow the link that opened this tab. */
function forgetDeepLink(): void {
  if (parsePidashDeepLink(getBrowserLocationSearch())) window.history?.replaceState(null, "", window.location.pathname);
}

const OVERVIEW_PLACE = "?view=overview";
const placeOf = (s: SessionInfo) => `?session=${encodeURIComponent(s.sessionId)}`;

export function App() {
  const { connected, send, onMessage } = useWebSocket("/ws/browser");
  const sessions = useSessions(connected, onMessage);
  const notifications = useNotifications();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const selectedSession = session && (sessions.find((candidate) => candidate.sessionId === session.sessionId) ?? session);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchType, setSearchType] = useState("all");
  const [scrollKey, setScrollKey] = useState(0);
  const keybindings = useKeybindings();
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showNewSession, setShowNewSession] = useState(false);
  const [voiceInputEnabled, setVoiceInputEnabled] = useState(false);
  const [voiceAuthToken, setVoiceAuthToken] = useState<string | null>(null);
  const [reloadingSessionIds, setReloadingSessionIds] = useState<Set<string>>(() => new Set());
  const saved = useRef(loadState());
  const pendingDeepLinkRef = useRef<PidashDeepLinkTarget | null | undefined>(undefined);
  if (pendingDeepLinkRef.current === undefined) {
    pendingDeepLinkRef.current = parsePidashDeepLink(getBrowserLocationSearch());
    if (pendingDeepLinkRef.current) {
      log.debug("parsed URL deep-link target", pendingDeepLinkRef.current);
    }
  }
  const provisionalDeepLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearProvisionalDeepLinkTimer = useCallback(() => {
    if (provisionalDeepLinkTimerRef.current !== null) {
      clearTimeout(provisionalDeepLinkTimerRef.current);
      provisionalDeepLinkTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => {
    clearProvisionalDeepLinkTimer();
  }, [clearProvisionalDeepLinkTimer]);
  // Restore the open panel across refreshes — the user's view survives a
  // reload (not on phones, where the drawer is a full-screen overlay).
  const [activePanel, setActivePanel] = useState<PanelTab | null>(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) return null;
    const savedPanel = saved.current.activePanel;
    return savedPanel === "tasks" || savedPanel === "worktrees" || savedPanel === "coms" || savedPanel === "memory" || savedPanel === "mcp" || savedPanel === "qa" || savedPanel === "usage" || savedPanel === "settings" ? savedPanel : null;
  });
  const [isMobileViewport, setIsMobileViewport] = useState(() => typeof window !== "undefined" && window.innerWidth <= 768);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(isMobileViewport ? true : saved.current.sidebarCollapsed);
  // The drawer of a narrow window is always closed at first: that must not hide the sidebar of a wide one.
  const wideCollapsedRef = useRef(saved.current.sidebarCollapsed);
  // Older versions kept the width in `pidash-state`.
  const { width: sidebarWidth, handleRef: resizeHandleRef } = useSidebarWidth(saved.current.sidebarWidth);
  const {
    pinned: pinnedSessionIds,
    archived: archivedSessionIds,
    togglePin: handleTogglePin,
    toggleArchive: handleToggleArchive,
    unarchive: unarchiveSession,
  } = useSidebarSessionFlags();
  const [groupBy, setGroupBy] = useState<SidebarGrouping>(saved.current.sidebarGroupBy === "project" ? "project" : "state");
  const [overviewOpen, setOverviewOpen] = useState(() => getBrowserLocationSearch() === OVERVIEW_PLACE || (saved.current.overviewOpen === true && !pendingDeepLinkRef.current));
  const sidebarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    let wasMobile = window.innerWidth <= 768;
    const onResize = () => {
      const mobile = window.innerWidth <= 768;
      if (mobile === wasMobile) return;
      wasMobile = mobile;
      setIsMobileViewport(mobile);
      setSidebarCollapsed(mobile || wideCollapsedRef.current);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const restoredRef = useRef(false);
  const messageCacheRef = useRef(new Map<string, { messages: any[]; model: string }>());
  const MAX_CACHED_SESSIONS = 5;

  const {
    messages, setMessages, addMsg,
    model, setModel,
    tokens, setTokens,
    streaming, setStreaming,
    queuedCount, setQueuedCount,
    availableCommands,
    resetHandlerState,
    setLastUserText,
  } = useMessageHandler(onMessage, session, notifications, setSession);

  const watchSession = useCallback((s: SessionInfo) => {
    if (s.sessionId === session?.sessionId) return;
    // Save current session messages to cache before switching
    if (session?.sessionId && messages.length > 0) {
      messageCacheRef.current.set(session.sessionId, { messages: [...messages], model });
      // Evict oldest if over limit
      if (messageCacheRef.current.size > MAX_CACHED_SESSIONS) {
        const oldest = messageCacheRef.current.keys().next().value;
        if (oldest) messageCacheRef.current.delete(oldest);
      }
    }
    setSession(s);
    // Check cache for instant restore
    const cached = messageCacheRef.current.get(s.sessionId);
    if (cached) {
      setMessages(cached.messages);
      setModel(cached.model || s.model || "");
    } else {
      setMessages([{ id: nextId(), role: "system", text: `Watching session — ${s.cwd}`, timestamp: Date.now() }]);
      setModel(s.model || "");
    }
    // Always seed tokens from live SessionInfo rather than stale message cache (#1981).
    setTokens(s.tokens ? { ...s.tokens } : null);
    // Adopt the daemon's streaming truth instead of assuming idle: a page
    // reloaded mid-turn never receives the agent_start that would have set
    // this, and the Stop button is the ONLY abort path now that no key is
    // bound to abort — guessing "idle" would strand a running turn.
    setStreaming(s.streaming === true || s.activity === "working");
    setQueuedCount(0);
    setSearchQuery("");
    setSearchType("all");
    setScrollKey(k => k + 1);
    resetHandlerState(s.sessionId);
    send({ type: "watch", sessionId: s.sessionId });
    if (s.subagentChild !== true) {
      send({ type: "pidash-command", sessionId: s.sessionId, command: "list-commands" });
    }
    // Auto-collapse sidebar on mobile
    if (typeof window !== 'undefined' && window.innerWidth <= 768) setSidebarCollapsed(true);
  }, [send, session, messages, model, setMessages, setModel, setTokens, setStreaming, setQueuedCount, resetHandlerState]);

  /** The Pi that is asked for a new session, until that session is there or the user goes elsewhere. */
  const followPiRef = useRef<{ pi: SessionInfo; known: ReadonlySet<string> } | null>(null);
  /** The user went somewhere else: a link that still waits for its session must not take over later. */
  const cancelDeepLink = useCallback(() => {
    if (pendingDeepLinkRef.current) {
      log.debug("clearing pending deep-link on manual navigation", { cancelledTarget: pendingDeepLinkRef.current });
      pendingDeepLinkRef.current = null;
    }
    clearProvisionalDeepLinkTimer();
    followPiRef.current = null;
  }, [clearProvisionalDeepLinkTimer]);

  /** The address to come back to. A link to a peer or folder stays as it is: later it can mean a newer session. */
  const shownPlace = () => {
    if (overviewOpen || !session) return overviewOpen ? OVERVIEW_PLACE : null;
    const search = getBrowserLocationSearch();
    return matchDeepLinkSession(sessions, parsePidashDeepLink(search))?.sessionId === session.sessionId ? search : placeOf(session);
  };
  const selectSession = (s: SessionInfo) => {
    cancelDeepLink();
    if (overviewOpen || s.sessionId !== session?.sessionId) goToPlace(shownPlace(), placeOf(s));
    restoredRef.current = true;
    setOverviewOpen(false);
    // Opening the session that is already watched returns from the overview: close the drawer here too.
    if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarCollapsed(true);
    watchSession(s);
  };
  const openOverview = () => {
    cancelDeepLink();
    goToPlace(shownPlace(), OVERVIEW_PLACE);
    setOverviewOpen(true);
    if (isMobileViewport) setSidebarCollapsed(true);
  };

  // Back and Forward: the address already is the one of the place to show.
  useEffect(() => {
    const onBack = () => {
      const search = getBrowserLocationSearch();
      const target = matchDeepLinkSession(sessions, parsePidashDeepLink(search));
      cancelDeepLink();
      // Also for a session that is gone: the chat of another one must not stand under its address.
      setOverviewOpen(!target);
      if (target) watchSession(target);
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [sessions, cancelDeepLink, watchSession]);

  const newSessionPis = useMemo(() => newSessionTargets(sessions), [sessions]);
  const beforeNewSessionRef = useRef<SessionInfo | null>(null);
  // Models, results and errors of a Pi only reach the browsers that watch it, so the dialog watches the chosen one.
  const openNewSession = (chosen?: SessionInfo) => {
    const pi = chosen
      ?? newSessionPis.find((s) => s.sessionId === session?.sessionId)
      ?? newSessionPis.find((s) => s.sessionId === session?.parentSessionId)
      ?? newSessionPis[0];
    if (!pi) return;
    cancelDeepLink();
    forgetDeepLink();
    restoredRef.current = true;
    beforeNewSessionRef.current = session;
    if (!session) setOverviewOpen(true);
    watchSession(pi);
    setShowNewSession(true);
  };
  const cancelNewSession = () => {
    setShowNewSession(false);
    const before = beforeNewSessionRef.current;
    if (before) {
      watchSession(sessions.find((s) => s.sessionId === before.sessionId) ?? before);
      return;
    }
    // Nothing was open: go back to that, also for the next refresh.
    setSession(null);
    setMessages([]);
    setStreaming(false);
    resetHandlerState(null);
  };
  // The new session has an id of its own, but the process, folder and machine stay the same.
  useEffect(() => {
    const follow = followPiRef.current;
    if (!follow) return;
    const created = newSessionPis.find((s) => !follow.known.has(s.sessionId)
      && s.pid === follow.pi.pid && s.cwd === follow.pi.cwd && (s.machine ?? null) === (follow.pi.machine ?? null));
    if (created) selectSession(created);
  }, [newSessionPis, selectSession]);

  const renameSession = useCallback((sessionId: string, name: string) => {
    send({ type: "pidash-command", command: "rename-session", sessionId, name });
  }, [send]);

  const reloadSession = useCallback((s: SessionInfo) => {
    if (!s.active || s.subagentChild === true) return;
    setReloadingSessionIds((prev) => {
      const next = new Set(prev);
      next.add(s.sessionId);
      return next;
    });
    log.debug("session_reload_dispatched", { sessionId: s.sessionId });
    send({ type: "session-reload", sessionId: s.sessionId, requestId: `sreload-${Date.now()}` });
  }, [send]);

  useEffect(() => {
    return onMessage((msg) => {
      if (msg?.type === "session-reload-result") {
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : null;
        if (sid) {
          setReloadingSessionIds((prev) => {
            if (!prev.has(sid)) return prev;
            const next = new Set(prev);
            next.delete(sid);
            return next;
          });
        }
        if (typeof msg.message === "string" && msg.message && sid && sid === watchedSessionIdRef.current) {
          addMsg("system", msg.message);
        }
      }
    });
  }, [onMessage, addMsg]);

  const hasPendingPrompt = useMemo(
    () => messages.some((m) => Boolean(m.className?.startsWith("ask|"))),
    [messages],
  );

  // Sync browser tab title with the watched session and waiting-for-input state
  useEffect(() => {
    document.title = formatDocumentTitle(selectedSession, hasPendingPrompt);
  }, [selectedSession, hasPendingPrompt]);

  useEffect(() => () => {
    document.title = "PiDash";
  }, []);

  // Persist UI state to localStorage. Until a session is open, keep the saved one: the server may not answer yet.
  useEffect(() => {
    if (!isMobileViewport) wideCollapsedRef.current = sidebarCollapsed;
    const watched = !session
      ? { watchPid: saved.current.watchPid, watchSessionId: saved.current.watchSessionId, watchSubagentId: saved.current.watchSubagentId }
      : session.subagentChild
        ? { watchPid: null, watchSessionId: session.parentSessionId ?? null, watchSubagentId: session.sessionId }
        : { watchPid: session.pid ?? null, watchSessionId: session.sessionId };
    saveState({
      sidebarWidth,
      sidebarCollapsed: wideCollapsedRef.current,
      ...watched,
      overviewOpen,
      activePanel,
      sidebarGroupBy: groupBy,
    });
  }, [sidebarWidth, sidebarCollapsed, isMobileViewport, session, overviewOpen, activePanel, groupBy]);

  // Receive voice capability & ephemeral session token over /ws/browser.
  useEffect(() => {
    return onMessage((msg) => {
      if (msg?.type === "voice_capabilities") {
        const token = typeof msg.token === "string" && msg.token.length > 0 ? msg.token : null;
        const enabled = msg.enabled === true && token !== null;
        setVoiceInputEnabled(enabled);
        setVoiceAuthToken(enabled ? token : null);
      }
    });
  }, [onMessage]);

  useEffect(() => {
    if (!connected) {
      setVoiceInputEnabled(false);
      setVoiceAuthToken(null);
      return;
    }
    send({ type: "voice-capabilities" });
  }, [connected, send]);

  // Reset restore state on disconnect so we re-watch after server restart
  useEffect(() => {
    if (!connected) restoredRef.current = false;
  }, [connected]);

  // Re-watch the current session on every reconnect — watchSession early-returns
  // for an already-selected session, so a daemon restart would otherwise leave the
  // tab watching nothing (commands still flow, but no events come back).
  // Keyed on sessionId (not the session object): session_updated events replace
  // the object on every stream tick and must not re-fire the watch.
  const watchedSessionIdRef = useRef<string | null>(null);
  watchedSessionIdRef.current = session?.sessionId ?? null;
  const watchedIsSubagentRef = useRef(false);
  watchedIsSubagentRef.current = session?.subagentChild === true;
  const selectedSubagentId = session?.subagentChild === true ? session.sessionId : null;
  const selectedSubagentLive = Boolean(
    selectedSubagentId && sessions.some((candidate) => candidate.sessionId === selectedSubagentId && candidate.active),
  );
  const watchedIsActiveRef = useRef(false);
  watchedIsActiveRef.current = selectedSubagentId ? selectedSubagentLive : selectedSession?.active === true;
  const prevSubagentLiveRef = useRef<{ sessionId: string | null; live: boolean }>({ sessionId: null, live: false });

  useEffect(() => {
    if (connected && watchedSessionIdRef.current) {
      if (watchedIsSubagentRef.current && !watchedIsActiveRef.current) return;
      log.debug("watching session", { sessionId: watchedSessionIdRef.current, reconnect: true });
      send({ type: "watch", sessionId: watchedSessionIdRef.current });
      if (!watchedIsSubagentRef.current) {
        send({ type: "pidash-command", sessionId: watchedSessionIdRef.current, command: "list-commands" });
      }
    }
  }, [connected, send]);

  // If a watched subagent temporarily disconnected (marked inactive by session_removed)
  // and later re-registers as active in `sessions`, re-subscribe to its snapshot and live stream.
  useEffect(() => {
    const prev = prevSubagentLiveRef.current;
    prevSubagentLiveRef.current = { sessionId: selectedSubagentId, live: selectedSubagentLive };
    if (!connected || !selectedSubagentId || !selectedSubagentLive) return;
    if (prev.sessionId === selectedSubagentId && !prev.live) {
      log.debug("re-watching reconnected subagent session", { sessionId: selectedSubagentId });
      send({ type: "watch", sessionId: selectedSubagentId });
    }
  }, [connected, selectedSubagentId, selectedSubagentLive, send]);

  useEffect(() => {
    if (!connected || !sessions.length) return;
    const pendingDeepLink = pendingDeepLinkRef.current;
    if (pendingDeepLink) {
      const matched = matchDeepLinkSession(sessions, pendingDeepLink);
      if (matched) {
        if (isDefinitiveDeepLinkMatch(matched, pendingDeepLink)) {
          log.info("deep-link matched session", {
            sessionId: matched.sessionId,
            comsName: matched.comsName ?? null,
            comsProject: matched.comsProject ?? null,
            target: pendingDeepLink,
          });
          clearProvisionalDeepLinkTimer();
          pendingDeepLinkRef.current = null;
          restoredRef.current = true;
          watchSession(matched);
          return;
        }
        if (provisionalDeepLinkTimerRef.current === null) {
          log.debug("deep-link provisionally matched inactive peer", {
            sessionId: matched.sessionId,
            comsName: matched.comsName ?? null,
            comsProject: matched.comsProject ?? null,
            settleMs: DEEP_LINK_INACTIVE_PEER_SETTLE_MS,
          });
          provisionalDeepLinkTimerRef.current = setTimeout(() => {
            provisionalDeepLinkTimerRef.current = null;
            if (pendingDeepLinkRef.current) {
              log.info("deep-link settled on inactive peer after timeout", {
                sessionId: watchedSessionIdRef.current,
                target: pendingDeepLinkRef.current,
              });
              pendingDeepLinkRef.current = null;
            }
          }, DEEP_LINK_INACTIVE_PEER_SETTLE_MS);
        }
        restoredRef.current = true;
        watchSession(matched);
        return;
      }
      // Unmatched pending deep-link: fall through to localStorage restore while
      // keeping pendingDeepLinkRef alive for late-arriving session_added/session_updated.
    }
    if (restoredRef.current || watchedSessionIdRef.current) return;
    // Restore from localStorage
    const sid = saved.current.watchSessionId;
    const pid = saved.current.watchPid;
    const subagentId = saved.current.watchSubagentId;
    const subagent = subagentId ? sessions.find((x) => x.sessionId === subagentId && x.active) : undefined;
    const s = subagent ?? (sid ? sessions.find((x) => x.sessionId === sid) : pid ? sessions.find((x) => x.pid === pid) : null);
    if (s) { restoredRef.current = true; watchSession(s); }
  }, [connected, sessions, watchSession, clearProvisionalDeepLinkTimer]);

  const handleAbort = useCallback(() => {
    if (session && session.subagentChild !== true) send({ type: "pidash-command", sessionId: session.sessionId, command: "abort" });
  }, [session, send]);

  const handleCompact = useCallback(() => {
    if (session && session.subagentChild !== true) send({ type: "pidash-command", sessionId: session.sessionId, command: "compact" });
  }, [session, send]);

  // Stable identity — MessageItem is memoized and this is a prop on every
  // item; an inline arrow would defeat the memo and re-render the whole
  // list on every App render.
  const answerPrompt = useCallback((sessionId: string | undefined, id: string, value: string) => {
    const answer = value === "__confirmed__" ? { confirmed: true } : value === "__denied__" ? { confirmed: false } : { value };
    log.debug("ask response sent", { id, sessionId, confirmed: "confirmed" in answer ? answer.confirmed : "value" });
    send({ type: "extension_ui_response", sessionId, id, ...answer });
  }, [send]);
  const handleAskResponse = useCallback((id: string, value: string) => {
    if (sessionRefForAsk.current?.subagentChild === true) return;
    answerPrompt(sessionRefForAsk.current?.sessionId, id, value);
  }, [answerPrompt]);
  const sessionRefForAsk = useRef(session);
  useEffect(() => { sessionRefForAsk.current = session; }, [session]);

  const handleOpenPanel = useCallback((tab: PanelTab) => {
    setActivePanel((prev) => (prev === tab ? null : tab));
  }, []);

  const rolesRef = useRef<string[]>([]);
  const availableRoles = useMemo(() => {
    const next = [...new Set(messages.map((m) => m.role))].sort();
    const prev = rolesRef.current;
    if (prev.length === next.length && prev.every((r, i) => r === next[i])) {
      return prev;
    }
    rolesRef.current = next;
    return next;
  }, [messages]);

  const extraAttentionIds = useMemo(() => {
    if (selectedSession?.active && hasPendingPrompt) {
      return new Set([selectedSession.sessionId]);
    }
    return undefined;
  }, [selectedSession, hasPendingPrompt]);

  // Same order as the sidebar, for the switcher and Ctrl+1..9.
  const flatSessions = useMemo(() => {
    const byProject = partitionSidebarSessions(sessions, { pinnedIds: pinnedSessionIds, archivedIds: archivedSessionIds });
    return flattenSidebarSessions(groupBy === "state" ? groupSidebarByState(byProject, extraAttentionIds) : byProject);
  }, [sessions, pinnedSessionIds, archivedSessionIds, groupBy, extraAttentionIds]);

  // The overview has no pinned group, and shows an archived session while it waits for an answer.
  const overviewSessions = useMemo(() => {
    const quiet = new Set([...archivedSessionIds].filter((id) => !sessions.some((s) => s.sessionId === id && isSessionWaitingForInput(s, extraAttentionIds))));
    const partitions = partitionSidebarSessions(sessions, { pinnedIds: new Set(), archivedIds: quiet });
    return groupSidebarByState(partitions, extraAttentionIds);
  }, [sessions, archivedSessionIds, extraAttentionIds]);

  useKeyboardNavigation({
    streaming, session, flatSessions, handleAbort, watchSession: selectSession,
    getKey: keybindings.getKey,
    showSwitcher, setShowSwitcher,
    showSettings, setShowSettings,
  });

  const handleSend = useCallback((text: string, images?: Array<{ data: string; mimeType: string; filename: string }>) => {
    if (!session || session.subagentChild === true) return;
    unarchiveSession(session.sessionId);
    setLastUserText(text);
    addMsg("user", text + (images ? ` [+${images.length} file(s)]` : ""));
    send({ type: "prompt", sessionId: session.sessionId, text, images: images || undefined });
  }, [session, send, addMsg, setLastUserText, unarchiveSession]);

  const isReadOnlySubagent = selectedSession?.subagentChild === true;
  const subagentParentSession = useMemo(() => {
    if (!isReadOnlySubagent || !selectedSession?.parentSessionId) return null;
    return sessions.find((s) => s.sessionId === selectedSession.parentSessionId) ?? null;
  }, [isReadOnlySubagent, selectedSession?.parentSessionId, sessions]);

  const showOverview = overviewOpen || !session;

  return (
    <div className="flex w-screen overflow-hidden" style={{ height: '100dvh' }}>
      {!sidebarCollapsed && (
        <>
          {/* Mobile overlay backdrop */}
          <div
            className="fixed inset-0 bg-black/50 z-40 hidden max-md:block"
            onClick={() => setSidebarCollapsed(true)}
          />
          <div
            className="h-full min-h-0 flex-shrink-0 border-r border-border relative max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-[88vw] max-md:max-w-[340px] bg-sidebar"
            style={{ width: typeof window !== 'undefined' && window.innerWidth <= 768 ? undefined : sidebarWidth }}
            ref={sidebarRef}
          >
            <SessionSidebar
            sessions={sessions}
            activeSessionId={session?.sessionId ?? null}
            connected={connected}
            onSelect={selectSession}
            onRename={renameSession}
            onReload={reloadSession}
            reloadingSessionIds={reloadingSessionIds}
            onNewSession={newSessionPis.length > 0 ? () => openNewSession() : undefined}
            onNewSessionIn={openNewSession}
            groupBy={groupBy}
            onGroupBy={setGroupBy}
            overviewOpen={showOverview}
            onOverview={openOverview}
            onFindSession={() => setShowSwitcher(true)}
            collapsed={false}
            onToggle={() => setSidebarCollapsed(true)}
            notifications={notifications}
            onSettings={() => setShowSettings(prev => !prev)}
            pinnedSessionIds={pinnedSessionIds}
            archivedSessionIds={archivedSessionIds}
            extraAttentionIds={extraAttentionIds}
            onTogglePin={handleTogglePin}
            onToggleArchive={handleToggleArchive}
          />
          <div
            ref={resizeHandleRef}
            className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize touch-none hover:bg-primary/30 focus-visible:bg-ring focus-visible:outline-none z-10 max-md:hidden"
          />
        </div>
        </>
      )}
      <div className="relative flex-1 flex flex-col overflow-hidden min-w-0">
        {showOverview && (
          <div className="absolute inset-0 z-20 flex flex-col bg-background">
            {sidebarCollapsed && (
              <button type="button" onClick={() => setSidebarCollapsed(false)} title="Show sessions" aria-label="Show sessions" className="m-1.5 inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
                <PanelLeftOpen className="size-4" />
              </button>
            )}
            <div className="min-h-0 flex-1">
              <Overview
                byState={overviewSessions}
                activeCwd={selectedSession?.cwd ?? null}
                statsRevision={decisionStatsRevision(sessions)}
                extraAttentionIds={extraAttentionIds}
                connected={connected}
                hasSession={Boolean(session)}
                hotkeysPaused={shouldPausePromptHotkeys({ showSwitcher, showSettings, showNewSession, hasActivePanel: false, sidebarOpen: !sidebarCollapsed, isMobileViewport })}
                onOpen={selectSession}
                onAnswer={answerPrompt}
                onNewSession={newSessionPis.length > 0 ? () => openNewSession() : undefined}
                send={send}
                onMessage={onMessage}
              />
            </div>
          </div>
        )}
        {/* The chat stays mounted behind the overview, so a half-written message and the scroll position survive. */}
        {session && (
          <div inert={showOverview} className={cn("flex min-h-0 flex-1 flex-col", showOverview && "invisible")}>
            <SessionHeader
              session={selectedSession!}
              tokens={tokens}
              send={send}
              onMessage={onMessage}
              activePanel={activePanel}
              onPanelChange={setActivePanel}
              onCompact={handleCompact}
              onOpenSidebar={sidebarCollapsed ? () => setSidebarCollapsed(false) : undefined}
              searchQuery={searchQuery}
              onSearchQuery={setSearchQuery}
              searchType={searchType}
              onSearchType={setSearchType}
              searchTypes={availableRoles}
            />
            <MessageList
              messages={messages}
              searchQuery={searchQuery}
              searchType={searchType}
              streaming={streaming}
              scrollKey={scrollKey}
              onAskResponse={handleAskResponse}
              promptHotkeysPaused={showOverview || shouldPausePromptHotkeys({
                showSwitcher,
                showSettings,
                showNewSession,
                hasActivePanel: Boolean(activePanel),
                sidebarOpen: !sidebarCollapsed,
                isMobileViewport,
              })}
            />
            <div className="shrink-0 px-3 pt-1 pb-2">
              <InfoBar
                session={selectedSession!}
                model={model}
                tokens={tokens}
                send={send}
                onMessage={onMessage}
                activePanel={activePanel}
                onOpenPanel={handleOpenPanel}
                composer={(controls) => (
                  <>
                    {queuedCount > 0 && (
                      <div className="mx-3 -mb-px flex items-center gap-2 rounded-t-xl border border-b-0 border-amber-500/30 bg-amber-500/10 px-3.5 py-1.5 text-xs text-amber-700 dark:text-amber-400">
                        <Timer className="size-3.5" aria-hidden="true" />
                        <span>{queuedCount} prompt{queuedCount > 1 ? "s" : ""} queued — will run after current turn</span>
                      </div>
                    )}
                  <InputBar
                    sessionId={selectedSession?.sessionId}
                    disabled={!selectedSession?.active}
                    streaming={streaming}
                    readOnly={isReadOnlySubagent}
                    voiceInputEnabled={voiceInputEnabled}
                    voiceAuthToken={voiceAuthToken}
                    readOnlyLabel={
                      isReadOnlySubagent
                        ? selectedSession?.active
                          ? `Subagent session (read-only)${selectedSession.subagentName || selectedSession.subagentAgent ? ` · ${selectedSession.subagentName || selectedSession.subagentAgent}` : ""}`
                          : `Subagent session (read-only) · finished (${selectedSession?.subagentName || selectedSession?.subagentAgent || "subagent"})`
                        : undefined
                    }
                    onJumpToParent={subagentParentSession ? () => selectSession(subagentParentSession) : undefined}
                    onSend={handleSend}
                    onAbort={handleAbort}
                    commands={availableCommands}
                    controls={controls}
                  />
                  </>
                )}
              />
            </div>
          </div>
        )}
      </div>

      {session && activePanel && !showOverview && (
        <SidePanel
          session={selectedSession!}
          activeTab={activePanel}
          onTabChange={setActivePanel}
          onClose={() => setActivePanel(null)}
          send={send}
          onMessage={onMessage}
          sessions={flatSessions}
          onWatch={selectSession}
        />
      )}

      {session && showNewSession && (
        <NewSessionDialog
          send={send}
          onMessage={onMessage}
          sessionId={session.sessionId}
          targets={newSessionPis}
          onTarget={watchSession}
          onCreated={() => {
            followPiRef.current = { pi: session, known: new Set(sessions.map((s) => s.sessionId)) };
            setShowNewSession(false);
            setOverviewOpen(false);
          }}
          onClose={cancelNewSession}
        />
      )}

      {showSettings && (
        <KeybindingSettings
          bindings={keybindings.bindings}
          onUpdate={keybindings.updateBinding}
          onReset={keybindings.resetToDefaults}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showSwitcher && (
        <SessionSwitcher
          sessions={flatSessions}
          activeSessionId={session?.sessionId ?? null}
          onSelect={selectSession}
          onClose={() => setShowSwitcher(false)}
        />
      )}
    </div>
  );
}
