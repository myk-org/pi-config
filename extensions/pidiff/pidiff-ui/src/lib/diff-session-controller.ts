import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createLogger } from "./create-logger.ts";
import { useWebSocket } from "../hooks/useWebSocket.ts";
import type {
  DiffData,
  DiffMode,
  FileDiffData,
  GitCommit,
  OpenCommentForm,
  PiSession,
  ReviewComment,
  Worktree,
} from "../types.ts";

const log = createLogger("pidiff-ui");

const SESSION_STORAGE_KEY = "pidiff-session";
const COMMENTS_STORAGE_KEY = "pidiff-comments";
/** Longer than the server waits for a session (DIFF_RPC_TIMEOUT_MS), so its answer or error comes first. */
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const NOT_CONNECTED = "Not connected. The changes load when the connection is back.";
const NO_ANSWER = "No answer yet. The changes show up here when they arrive.";

export type RequestDiffsMessage = {
  type: "request-diffs";
  mode: DiffMode;
  fromRef?: string;
  toRef?: string;
};

export interface RefreshButtonState {
  disabled: boolean;
  spinning: boolean;
  unmountBody: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DiffSessionState {
  connected: boolean;
  sessions: PiSession[];
  activeSession: PiSession | null;
  activeWorktree: Worktree | null;
  diffData: DiffData;
  mode: DiffMode;
  loading: boolean;
  /** Why the changes on screen are missing or old, or "". */
  loadError: string;
  refreshing: boolean;
  commits: GitCommit[] | null;
  commitFrom: string;
  commitTo: string;
  stale: boolean;
  staleWorktrees: ReadonlySet<string>;
  comments: ReviewComment[];
  openForms: OpenCommentForm[];
  editingCommentIndex: number | null;
  editingCommentDraft: string;
  refreshButton: RefreshButtonState;
}

export interface DeepLinkParams {
  session?: string;
  worktree?: string;
  branch?: string;
}

export interface DeepLinkResolution {
  session: PiSession;
  worktree: Worktree | null;
}

export interface DiffSessionControllerOptions {
  send: (msg: object) => boolean;
  storage?: StorageLike;
  initialStale?: boolean;
  timeoutMs?: number;
  locationSearch?: string;
}

export interface DiffSessionController {
  getState: () => DiffSessionState;
  subscribe: (listener: () => void) => () => void;
  setConnected: (connected: boolean) => void;
  handleMessage: (ev: any) => void;
  switchSession: (session: PiSession) => void;
  /** Shows a session and, when the link names one, its worktree. */
  openDeepLink: (target: DeepLinkResolution) => void;
  switchWorktree: (worktree: Worktree) => void;
  switchMode: (mode: DiffMode) => void;
  setCommitFrom: (hash: string) => void;
  setCommitTo: (hash: string) => void;
  swapCommits: () => void;
  compareCommits: () => boolean;
  refresh: () => boolean;
  addCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  submitComment: (file: string, side: "deletions" | "additions", lineNumber: number, body: string) => void;
  cancelCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  editComment: (index: number) => void;
  setEditingCommentDraft: (draft: string) => void;
  saveEditedComment: (index: number, body: string) => void;
  cancelEditComment: () => void;
  deleteComment: (index: number) => void;
  resolveComment: (index: number) => void;
  replyToComment: (index: number, body: string) => void;
  publishReview: () => boolean;
  dispose: () => void;
}

/** Build the canonical WebSocket payload for every `request-diffs` send. */
export function buildRequestDiffsMessage(
  mode: DiffMode,
  commitFrom: string,
  commitTo: string,
): RequestDiffsMessage {
  if (mode === "commits" && commitFrom && commitTo) {
    const msg: RequestDiffsMessage = {
      type: "request-diffs",
      mode,
      fromRef: commitFrom,
      toRef: commitTo,
    };
    log.debug("request-diffs", { mode, fromRef: commitFrom, toRef: commitTo });
    return msg;
  }
  const msg: RequestDiffsMessage = { type: "request-diffs", mode };
  log.debug("request-diffs", { mode });
  return msg;
}

/** Derive Refresh button UI state; in-place refresh keeps the diff body mounted. */
export function getRefreshButtonState(
  refreshing: boolean,
  connected = true,
): RefreshButtonState {
  const disabled = refreshing || !connected;
  return { disabled, spinning: refreshing && connected, unmountBody: false };
}

function normalizePath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Compare a candidate path against a trusted server-supplied target path and its optional
 * host-verified `canonicalPath` alias (for sandboxes below a linked `~/.pi`). Never infers
 * alias equivalence from container names alone, so distinct sandbox bases cannot collide.
 */
function matchesPathWithAlias(
  candidate: string | null | undefined,
  targetPath: string | null | undefined,
  targetCanonicalPath?: string | null,
): boolean {
  const nc = candidate ? normalizePath(candidate) : "";
  if (!nc) return false;
  const nt = targetPath ? normalizePath(targetPath) : "";
  if (nt && nc === nt) return true;
  const nCanon = targetCanonicalPath ? normalizePath(targetCanonicalPath) : "";
  return Boolean(nCanon && nc === nCanon);
}

function matchesTwoEntriesWithAliases(
  pathA: string | null | undefined,
  canonA: string | null | undefined,
  pathB: string | null | undefined,
  canonB: string | null | undefined,
): boolean {
  return (
    matchesPathWithAlias(pathA, pathB, canonB) ||
    Boolean(canonA && matchesPathWithAlias(canonA, pathB, canonB))
  );
}

/** Parse optional `?session=...&worktree=...&branch=...` deep-link query params. */
export function parseDeepLinkParams(search?: string): DeepLinkParams | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    const session = params.get("session")?.trim() || undefined;
    const worktree = params.get("worktree")?.trim() || undefined;
    const branch = params.get("branch")?.trim() || undefined;
    if (!session && !worktree && !branch) return null;
    return { session, worktree, branch };
  } catch (err) {
    log.warn("failed to parse deep-link query params", { error: String(err) });
    return null;
  }
}

/** `?view=sessions` (from the PiDash overview) shows all sessions and opens none. */
export function wantsSessionList(search?: string): boolean {
  return new URLSearchParams(search ?? "").get("view") === "sessions";
}

/**
 * Resolve a deep-link request against available pidiff sessions.
 * Priority: exact `sessionId` → session `cwd` matching `worktree` → session containing
 * a linked worktree matching `worktree` → session `branch` matching `branch` →
 * session containing a worktree matching `branch`.
 */
export function resolveDeepLinkTarget(
  sessions: readonly PiSession[],
  deepLink: DeepLinkParams | null,
): DeepLinkResolution | null {
  if (!deepLink || sessions.length === 0) return null;
  const normWorktree = deepLink.worktree ? normalizePath(deepLink.worktree) : "";
  const branch = deepLink.branch || "";

  const sessionHasWorktree = (s: PiSession, wt: string): boolean =>
    matchesPathWithAlias(wt, s.cwd, s.canonicalPath) ||
    Boolean(s.worktrees?.some((w) => matchesPathWithAlias(wt, w.path, w.canonicalPath)));

  let session: PiSession | undefined;
  if (deepLink.session) {
    session = sessions.find(
      (s) => s.sessionId === deepLink.session && (!normWorktree || sessionHasWorktree(s, normWorktree)),
    );
  }
  if (!session && normWorktree) {
    session = sessions.find((s) => matchesPathWithAlias(normWorktree, s.cwd, s.canonicalPath));
  }
  if (!session && normWorktree) {
    session = sessions.find((s) =>
      s.worktrees?.some((w) => matchesPathWithAlias(normWorktree, w.path, w.canonicalPath)),
    );
  }
  if (!session && !normWorktree && branch) {
    session = sessions.find((s) => s.branch === branch);
  }
  if (!session && !normWorktree && branch) {
    session = sessions.find((s) => s.worktrees?.some((w) => w.branch === branch));
  }
  if (!session) return null;

  let worktree: Worktree | null = null;
  if (session.worktrees?.length) {
    if (normWorktree) {
      worktree = session.worktrees.find((w) => matchesPathWithAlias(normWorktree, w.path, w.canonicalPath)) ?? null;
    }
    if (!worktree && !normWorktree && branch) {
      worktree = session.worktrees.find((w) => w.branch === branch) ?? null;
    }
  }
  if (normWorktree && !worktree && !matchesPathWithAlias(normWorktree, session.cwd, session.canonicalPath)) {
    return null;
  }
  return { session, worktree };
}

function readStoredSession(storage: StorageLike | undefined): PiSession | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.sessionId === "string") {
      return parsed as PiSession;
    }
  } catch (err) {
    log.warn("failed to read stored session", { error: String(err) });
  }
  return null;
}

function writeStoredSession(storage: StorageLike | undefined, session: PiSession | null): void {
  if (!storage) return;
  try {
    if (session) storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    else storage.removeItem(SESSION_STORAGE_KEY);
  } catch (err) {
    log.warn("failed to persist session", { error: String(err) });
  }
}

function readStoredComments(storage: StorageLike | undefined): ReviewComment[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(COMMENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // Older versions kept resolved comments in the list.
    if (Array.isArray(parsed)) return (parsed as ReviewComment[]).filter((c) => !c?.resolved);
  } catch (err) {
    log.warn("failed to read stored comments", { error: String(err) });
  }
  return [];
}

function writeStoredComments(storage: StorageLike | undefined, comments: ReviewComment[]): void {
  if (!storage) return;
  try {
    if (comments.length > 0) storage.setItem(COMMENTS_STORAGE_KEY, JSON.stringify(comments));
    else storage.removeItem(COMMENTS_STORAGE_KEY);
  } catch (err) {
    log.warn("failed to persist comments", { error: String(err) });
  }
}

function resolveDefaultCommitRange(
  commits: readonly GitCommit[],
  currentFrom: string,
  currentTo: string,
): { commitFrom: string; commitTo: string } {
  if (commits.length === 0) {
    return { commitFrom: "", commitTo: "" };
  }
  const hashes = new Set(commits.map((c) => c.hash));
  if (currentFrom && currentTo && hashes.has(currentFrom) && hashes.has(currentTo)) {
    return { commitFrom: currentFrom, commitTo: currentTo };
  }
  if (commits.length >= 2) {
    return { commitFrom: commits[1].hash, commitTo: commits[0].hash };
  }
  return { commitFrom: "", commitTo: commits[0].hash };
}

function deduplicateDiffFiles(ev: {
  committed?: any[];
  staged?: any[];
  unstaged?: any[];
}): FileDiffData[] {
  const committed: FileDiffData[] = (ev.committed || []).map((f: any) => ({ ...f, area: "committed" as const }));
  const staged: FileDiffData[] = (ev.staged || []).map((f: any) => ({ ...f, area: "staged" as const }));
  const unstaged: FileDiffData[] = (ev.unstaged || []).map((f: any) => ({ ...f, area: "unstaged" as const }));
  // Deduplicate: unstaged > staged > committed
  const seen = new Set<string>();
  const allFiles: FileDiffData[] = [];
  for (const f of unstaged) { seen.add(f.name); allFiles.push(f); }
  for (const f of staged) { if (!seen.has(f.name)) { seen.add(f.name); allFiles.push(f); } }
  for (const f of committed) { if (!seen.has(f.name)) { seen.add(f.name); allFiles.push(f); } }
  return allFiles;
}

/**
 * In-process controller owning the entire pidiff browser↔daemon protocol:
 * WebSocket dispatch, reconnect watch restoration, canonical request-diffs sends,
 * session/worktree/mode/commit/refresh state, safety timers, and review comments.
 */
export function createDiffSessionController(
  options: DiffSessionControllerOptions,
): DiffSessionController {
  const { send, storage, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = options;
  const initialStale = Boolean(options.initialStale);
  let pendingDeepLink = parseDeepLinkParams(options.locationSearch);
  /** Until the user picks a session. */
  let listOnly = !pendingDeepLink && wantsSessionList(options.locationSearch);

  const listeners = new Set<() => void>();
  let sessionBound = false;
  /** The watched session that is gone. The page shows other projects only when asked. */
  let endedSession: PiSession | null = null;
  let commitsRequested = false;
  let deepLinkProbeSentFor: string | null = null;
  let loadingTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  const initialSession = pendingDeepLink || listOnly ? null : readStoredSession(storage);
  const initialComments = readStoredComments(storage);

  let state: DiffSessionState = {
    connected: false,
    sessions: [],
    activeSession: initialSession,
    activeWorktree: null,
    diffData: { mode: "branch", files: [], branch: "" },
    mode: "branch",
    loading: false,
    loadError: "",
    refreshing: false,
    commits: null,
    commitFrom: "",
    commitTo: "",
    stale: initialStale,
    staleWorktrees: new Set<string>(),
    comments: initialComments,
    openForms: [],
    editingCommentIndex: null,
    editingCommentDraft: "",
    refreshButton: getRefreshButtonState(false, false),
  };

  log.debug("controller init", {
    hasStoredSession: Boolean(initialSession),
    initialStale,
    storedComments: initialComments.length,
  });

  function clearLoadingTimer(): void {
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  }

  function clearRefreshTimer(): void {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function armLoadingTimer(): void {
    clearLoadingTimer();
    loadingTimer = setTimeout(() => {
      loadingTimer = null;
      if (!state.loading) return;
      log.warn("loading timeout expired");
      commitState({ loading: false, loadError: NO_ANSWER });
    }, timeoutMs);
  }

  function armRefreshTimer(): void {
    clearRefreshTimer();
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!state.refreshing) return;
      log.warn("refresh timeout expired");
      commitState({ refreshing: false, loadError: NO_ANSWER });
    }, timeoutMs);
  }

  function commitState(patch: Partial<Omit<DiffSessionState, "refreshButton">>): void {
    const nextConnected = patch.connected ?? state.connected;
    const nextRefreshing = patch.refreshing ?? state.refreshing;
    state = {
      ...state,
      ...patch,
      refreshButton: getRefreshButtonState(nextRefreshing, nextConnected),
    };
    for (const listener of listeners) listener();
  }

  /** Single canonical outgoing path for every `{ type: "request-diffs" }` payload. */
  function sendRequestDiffs(mode: DiffMode, commitFrom: string, commitTo: string): boolean {
    const payload = buildRequestDiffsMessage(mode, commitFrom, commitTo);
    const sent = Boolean(send(payload));
    if (!sent) {
      log.error("request-diffs dropped", { mode, connected: state.connected });
    }
    return sent;
  }

  /** The session that goes on where the ended one was: after `/new`, `/reload` or a restart of the hub. */
  function successorOfEnded(sessions: readonly PiSession[]): PiSession | undefined {
    const ended = endedSession;
    if (!ended) return undefined;
    return (
      sessions.find((s) => s.sessionId === ended.sessionId) ??
      sessions.find((s) => s.cwd === ended.cwd && (s.machine ?? "") === (ended.machine ?? "") && s.containerName === ended.containerName)
    );
  }

  function getActivePath(): string | undefined {
    return state.activeWorktree?.path || (sessionBound ? state.activeSession?.cwd : undefined);
  }

  function bindSession(
    session: PiSession,
    opts?: {
      resetWorktree?: boolean;
      clearStaleWorktrees?: boolean;
      sessions?: PiSession[];
    },
  ): void {
    const resetWorktree = opts?.resetWorktree ?? false;
    const clearStaleWorktrees = opts?.clearStaleWorktrees ?? false;
    sessionBound = true;
    listOnly = false;
    endedSession = null;
    commitsRequested = false;
    clearRefreshTimer();
    writeStoredSession(storage, session);

    const sent = Boolean(send({ type: "watch", sessionId: session.sessionId }));
    if (sent) armLoadingTimer();
    else clearLoadingTimer();

    commitState({
      ...(opts?.sessions ? { sessions: opts.sessions } : {}),
      activeSession: session,
      ...(resetWorktree ? { activeWorktree: null } : {}),
      mode: "branch",
      diffData: { mode: "branch", files: [], branch: session.branch },
      commits: null,
      commitFrom: "",
      commitTo: "",
      stale: false,
      ...(clearStaleWorktrees ? { staleWorktrees: new Set<string>() } : {}),
      editingCommentIndex: null,
      editingCommentDraft: "",
      refreshing: false,
      loading: sent,
      loadError: sent ? "" : NOT_CONNECTED,
    });
  }

  function setConnected(nextConnected: boolean): void {
    if (nextConnected === state.connected) return;
    const reconnected = nextConnected && !state.connected;
    log.info("connection state changed", {
      connected: nextConnected,
      reconnected,
      sessionId: sessionBound ? state.activeSession?.sessionId || "" : "",
      hasWorktree: Boolean(state.activeWorktree?.path),
    });

    if (!nextConnected) {
      const waiting = state.loading || state.refreshing;
      clearLoadingTimer();
      clearRefreshTimer();
      commitState({ connected: false, loading: false, refreshing: false, ...(waiting ? { loadError: NOT_CONNECTED } : {}) });
      return;
    }

    commitState({ connected: true });

    // Restore watches only on a disconnected -> connected transition.
    // Bind session first, then active worktree (server requires session watch first).
    if (reconnected) {
      deepLinkProbeSentFor = null;
      if (sessionBound && state.activeSession?.sessionId) {
        log.debug("restore watch session", { sessionId: state.activeSession.sessionId });
        if (state.loadError && state.mode === "branch") {
          armLoadingTimer();
          commitState({ loading: true, loadError: "" });
        }
        send({ type: "watch", sessionId: state.activeSession.sessionId });
        if (state.activeWorktree?.path) {
          log.debug("restore watch worktree", { worktreePath: state.activeWorktree.path });
          send({ type: "watch-worktree", worktreePath: state.activeWorktree.path });
        } else {
          maybeProbePendingDeepLinkWorktree(state.activeSession);
        }
        // The watch above loads only the branch.
        if (state.loadError === NOT_CONNECTED && state.mode === "commits") compareCommits();
      }
    }
  }

  function selectWorktree(worktree: Worktree): void {
    commitsRequested = false;
    clearRefreshTimer();
    const sent = Boolean(send({ type: "watch-worktree", worktreePath: worktree.path }));
    if (sent) armLoadingTimer();
    else clearLoadingTimer();

    commitState({
      activeWorktree: worktree,
      mode: "branch",
      commits: null,
      commitFrom: "",
      commitTo: "",
      stale: state.staleWorktrees.has(worktree.path),
      editingCommentIndex: null,
      editingCommentDraft: "",
      diffData: { mode: "branch", files: [], branch: worktree.branch },
      refreshing: false,
      loading: sent,
      loadError: sent ? "" : NOT_CONNECTED,
    });
  }

  function maybeProbePendingDeepLinkWorktree(session: PiSession): void {
    const targetWorktree = pendingDeepLink?.worktree ? normalizePath(pendingDeepLink.worktree) : "";
    if (!targetWorktree) return;
    const probeKey = `${session.sessionId}\0${targetWorktree}`;
    if (deepLinkProbeSentFor === probeKey) return;
    log.debug("probing server watch-worktree for unresolved deep-link", {
      sessionId: session.sessionId,
      worktreePath: targetWorktree,
    });
    if (send({ type: "watch-worktree", worktreePath: targetWorktree })) {
      deepLinkProbeSentFor = probeKey;
    }
  }

  function getActiveCanonicalPath(): string | undefined {
    return state.activeWorktree ? state.activeWorktree.canonicalPath : state.activeSession?.canonicalPath;
  }

  function applyDeepLinkResolution(
    resolved: DeepLinkResolution,
    sessions?: PiSession[],
  ): void {
    pendingDeepLink = null;
    deepLinkProbeSentFor = null;
    log.info("deep-link selected session", {
      sessionId: resolved.session.sessionId,
      worktreePath: resolved.worktree?.path || "",
      branch: resolved.worktree?.branch || resolved.session.branch,
    });
    bindSession(resolved.session, { resetWorktree: true, sessions });
    const wt = resolved.worktree;
    if (
      wt &&
      (!wt.isMain || !matchesTwoEntriesWithAliases(wt.path, wt.canonicalPath, resolved.session.cwd, resolved.session.canonicalPath))
    ) {
      selectWorktree(wt);
    }
  }

  function handleMessage(ev: any): void {
    if (!ev || typeof ev !== "object") return;

    switch (ev.type) {
      case "diff_error":
      case "diff_update": {
        if (ev.mode && ev.mode !== state.mode) {
          log.debug("ignoring diff for inactive mode", { type: ev.type, incoming: ev.mode, active: state.mode });
          return;
        }
        const activePath = getActivePath();
        if (
          typeof ev.cwd === "string" &&
          ev.cwd &&
          activePath &&
          !matchesPathWithAlias(ev.cwd, activePath, getActiveCanonicalPath())
        ) {
          log.debug("ignoring diff for inactive path", { type: ev.type, incoming: ev.cwd, active: activePath });
          return;
        }
        clearLoadingTimer();
        clearRefreshTimer();
        if (ev.type === "diff_error") {
          log.warn("diff could not be loaded", { error: ev.error });
          commitState({ loading: false, refreshing: false, loadError: `The changes could not be loaded: ${ev.error}` });
          return;
        }
        const allFiles = deduplicateDiffFiles(ev);
        // Don't clear stale here — only explicit Refresh clears it.
        commitState({
          diffData: {
            mode: ev.mode || "branch",
            files: allFiles,
            branch: ev.branch || "",
            fromRef: ev.fromRef,
            toRef: ev.toRef,
          },
          loading: false,
          loadError: "",
          refreshing: false,
        });
        return;
      }

      case "commits-list": {
        if (Array.isArray(ev.commits)) {
          const activePath = getActivePath();
          if (
            typeof ev.cwd === "string" &&
            ev.cwd &&
            activePath &&
            !matchesPathWithAlias(ev.cwd, activePath, getActiveCanonicalPath())
          ) {
            log.debug("ignoring commits-list for inactive path", { incoming: ev.cwd, active: activePath });
            return;
          }
          const nextRange = resolveDefaultCommitRange(ev.commits, state.commitFrom, state.commitTo);
          log.debug("commits-list received", {
            count: ev.commits.length,
            commitFrom: nextRange.commitFrom,
            commitTo: nextRange.commitTo,
          });
          commitState({ commits: ev.commits, ...nextRange });
        }
        return;
      }

      case "status_changed": {
        if (Array.isArray(ev.changedWorktrees)) {
          const nextStaleWorktrees = new Set(state.staleWorktrees);
          for (const p of ev.changedWorktrees) nextStaleWorktrees.add(p);
          const activePath = getActivePath();
          const activeCanon = getActiveCanonicalPath();
          const nextStale = activePath && ev.changedWorktrees.some((p: string) => matchesPathWithAlias(p, activePath, activeCanon))
            ? true
            : state.stale;
          commitState({ staleWorktrees: nextStaleWorktrees, stale: nextStale });
        } else {
          commitState({ stale: true });
        }
        return;
      }

      case "sessions-list": {
        if (!Array.isArray(ev.sessions)) return;
        const sessions: PiSession[] = ev.sessions;
        if (pendingDeepLink && sessions.length > 0) {
          const deepLinked = resolveDeepLinkTarget(sessions, pendingDeepLink);
          if (deepLinked) {
            applyDeepLinkResolution(deepLinked, sessions);
            return;
          }
        }
        if (!sessionBound && !listOnly && sessions.length > 0) {
          // If a pending deep link names an existing session whose worktree is not yet listed,
          // prefer that session over saved/first so sandbox probing targets the right repository.
          const deepLinkSession = pendingDeepLink?.session
            ? sessions.find((s) => s.sessionId === pendingDeepLink!.session)
            : undefined;
          const saved = state.activeSession ?? readStoredSession(storage);
          const target =
            deepLinkSession ||
            (endedSession ? successorOfEnded(sessions) : saved ? sessions.find((s) => s.sessionId === saved.sessionId) || sessions[0] : sessions[0]);
          if (!target) {
            // The list has only other projects: never show one of them unasked.
            commitState({ sessions });
            return;
          }
          log.info("auto-selected session from sessions-list", { sessionId: target.sessionId });
          bindSession(target, { resetWorktree: true, sessions });
          maybeProbePendingDeepLinkWorktree(target);
          return;
        }
        if (!sessionBound && sessions.length === 0 && state.activeSession) {
          writeStoredSession(storage, null);
          commitState({ sessions, activeSession: null });
          return;
        }
        if (sessionBound && state.activeSession) {
          const updated = sessions.find((s) => s.sessionId === state.activeSession!.sessionId);
          if (updated) {
            writeStoredSession(storage, updated);
            commitState({ sessions, activeSession: updated });
            return;
          }
        }
        commitState({ sessions });
        return;
      }

      case "session_added": {
        if (!ev.session) return;
        if (state.sessions.some((s) => s.sessionId === ev.session.sessionId)) return;
        const nextSessions = [...state.sessions, ev.session];
        if (pendingDeepLink) {
          const deepLinked = resolveDeepLinkTarget(nextSessions, pendingDeepLink);
          if (deepLinked) {
            applyDeepLinkResolution(deepLinked, nextSessions);
            return;
          }
        }
        if (!sessionBound && !listOnly && (!endedSession || successorOfEnded([ev.session]))) {
          log.info("auto-selected added session", { sessionId: ev.session.sessionId });
          bindSession(ev.session, { resetWorktree: true, sessions: nextSessions });
          maybeProbePendingDeepLinkWorktree(ev.session);
          return;
        }
        commitState({ sessions: nextSessions });
        return;
      }

      case "session_removed": {
        if (!ev.sessionId) return;
        const nextSessions = state.sessions.filter((s) => s.sessionId !== ev.sessionId);
        if (state.activeSession?.sessionId === ev.sessionId) {
          log.info("active session removed", { sessionId: ev.sessionId });
          endedSession = state.activeSession;
          const successor = successorOfEnded(nextSessions);
          if (successor) {
            bindSession(successor, { resetWorktree: true, clearStaleWorktrees: true, sessions: nextSessions });
            return;
          }
          sessionBound = false;
          commitsRequested = false;
          clearLoadingTimer();
          clearRefreshTimer();
          writeStoredSession(storage, null);
          commitState({
            sessions: nextSessions,
            activeSession: null,
            activeWorktree: null,
            stale: false,
            refreshing: false,
            loading: false,
            loadError: "",
            staleWorktrees: new Set<string>(),
            editingCommentIndex: null,
            editingCommentDraft: "",
            diffData: { mode: "branch", files: [], branch: "" },
          });
          return;
        }
        commitState({ sessions: nextSessions });
        return;
      }

      case "session_updated": {
        if (!ev.session) return;
        const nextSessions = state.sessions.map((s) =>
          s.sessionId === ev.session.sessionId ? { ...s, ...ev.session } : s,
        );
        if (pendingDeepLink) {
          const deepLinked = resolveDeepLinkTarget(nextSessions, pendingDeepLink);
          if (deepLinked) {
            applyDeepLinkResolution(deepLinked, nextSessions);
            return;
          }
        }
        if (state.activeSession?.sessionId === ev.session.sessionId) {
          const nextActive: PiSession = { ...state.activeSession, ...ev.session };
          writeStoredSession(storage, nextActive);
          if (state.activeWorktree && Array.isArray(ev.session.worktrees)) {
            const matchedWorktree = nextActive.worktrees.find(
              (w: Worktree) =>
                matchesTwoEntriesWithAliases(
                  w.path,
                  w.canonicalPath,
                  state.activeWorktree!.path,
                  state.activeWorktree!.canonicalPath,
                ),
            );
            if (!matchedWorktree) {
              log.info("active worktree removed from session, resetting to session root", {
                sessionId: nextActive.sessionId,
                removedPath: state.activeWorktree.path,
              });
              commitsRequested = false;
              clearRefreshTimer();
              const sent = Boolean(send({ type: "watch", sessionId: nextActive.sessionId }));
              if (sent) armLoadingTimer();
              else clearLoadingTimer();
              commitState({
                sessions: nextSessions,
                activeSession: nextActive,
                activeWorktree: null,
                mode: "branch",
                diffData: { mode: "branch", files: [], branch: nextActive.branch },
                commits: null,
                commitFrom: "",
                commitTo: "",
                stale: false,
                editingCommentIndex: null,
                editingCommentDraft: "",
                refreshing: false,
                loading: sent,
                loadError: sent ? "" : NOT_CONNECTED,
              });
              return;
            }
            commitState({ sessions: nextSessions, activeSession: nextActive, activeWorktree: matchedWorktree });
            return;
          }
          commitState({ sessions: nextSessions, activeSession: nextActive });
          return;
        }
        commitState({ sessions: nextSessions });
        return;
      }

      default:
        return;
    }
  }

  function switchSession(session: PiSession): void {
    pendingDeepLink = null;
    deepLinkProbeSentFor = null;
    log.info("switchSession", { sessionId: session.sessionId, branch: session.branch });
    bindSession(session, { resetWorktree: true, clearStaleWorktrees: true });
  }

  function switchWorktree(worktree: Worktree): void {
    pendingDeepLink = null;
    deepLinkProbeSentFor = null;
    log.info("switchWorktree", { worktreePath: worktree.path, branch: worktree.branch });
    selectWorktree(worktree);
  }

  function switchMode(nextMode: DiffMode): void {
    log.info("switchMode", { mode: nextMode });
    clearRefreshTimer();
    if (nextMode === "commits") {
      clearLoadingTimer();
      commitState({
        mode: nextMode,
        loading: false,
        loadError: "",
        refreshing: false,
        editingCommentIndex: null,
        editingCommentDraft: "",
        diffData: { ...state.diffData, files: [], fromRef: undefined, toRef: undefined },
      });
      if (!commitsRequested) {
        const sent = Boolean(send({ type: "request-commits" }));
        if (sent) commitsRequested = true;
      }
      return;
    }

    const sent = sendRequestDiffs(nextMode, "", "");
    if (sent) armLoadingTimer();
    else clearLoadingTimer();
    commitState({ mode: nextMode, refreshing: false, loading: sent, loadError: sent ? "" : NOT_CONNECTED, editingCommentIndex: null, editingCommentDraft: "" });
  }

  function setCommitFrom(hash: string): void {
    if (hash === state.commitFrom) return;
    commitState({ commitFrom: hash });
  }

  function setCommitTo(hash: string): void {
    if (hash === state.commitTo) return;
    commitState({ commitTo: hash });
  }

  function swapCommits(): void {
    if (!state.commitFrom && !state.commitTo) return;
    if (state.commitFrom === state.commitTo) return;
    log.debug("swapCommits", { from: state.commitTo, to: state.commitFrom });
    commitState({ commitFrom: state.commitTo, commitTo: state.commitFrom });
  }

  function compareCommits(): boolean {
    if (!state.commitFrom || !state.commitTo) return false;
    clearRefreshTimer();
    const sent = sendRequestDiffs("commits", state.commitFrom, state.commitTo);
    if (sent) {
      armLoadingTimer();
      commitState({ loading: true, loadError: "", refreshing: false });
    } else {
      commitState({ loadError: NOT_CONNECTED });
    }
    return sent;
  }

  function refresh(): boolean {
    if (!state.connected || state.refreshing) {
      log.debug("refresh skipped", { connected: state.connected, refreshing: state.refreshing });
      return false;
    }

    // Commits-mode refresh re-fetches the currently displayed comparison rather than leftover picker state.
    const fromRef = state.mode === "commits" ? (state.diffData.fromRef || state.commitFrom) : "";
    const toRef = state.mode === "commits" ? (state.diffData.toRef || state.commitTo) : "";

    const sent = sendRequestDiffs(state.mode, fromRef, toRef);
    if (!sent) return false;

    const activePath = getActivePath();
    let nextStaleWorktrees = state.staleWorktrees;
    if (activePath && state.staleWorktrees.has(activePath)) {
      const copy = new Set(state.staleWorktrees);
      copy.delete(activePath);
      nextStaleWorktrees = copy;
    }

    armRefreshTimer();
    log.info("refresh", { mode: state.mode, path: activePath || "" });
    commitState({
      stale: false,
      staleWorktrees: nextStaleWorktrees,
      refreshing: true,
    });
    return true;
  }

  function addCommentForm(file: string, side: "deletions" | "additions", lineNumber: number): void {
    if (state.openForms.some((f) => f.file === file && f.side === side && f.lineNumber === lineNumber)) {
      return;
    }
    commitState({ openForms: [...state.openForms, { file, side, lineNumber }] });
  }

  function cancelCommentForm(file: string, side: "deletions" | "additions", lineNumber: number): void {
    const nextForms = state.openForms.filter(
      (f) => !(f.file === file && f.side === side && f.lineNumber === lineNumber),
    );
    if (nextForms.length === state.openForms.length) return;
    commitState({ openForms: nextForms });
  }

  function submitComment(file: string, side: "deletions" | "additions", lineNumber: number, body: string): void {
    const trimmed = body.trim();
    if (!trimmed) return;
    const wt = state.activeWorktree;
    const branch = wt?.branch || state.diffData.branch;
    const worktreePath = wt?.path;
    const nextComments: ReviewComment[] = [
      ...state.comments,
      {
        file,
        line: lineNumber,
        side: side === "deletions" ? "old" : "new",
        body: trimmed,
        branch,
        worktreePath,
      },
    ];
    const nextForms = state.openForms.filter(
      (f) => !(f.file === file && f.side === side && f.lineNumber === lineNumber),
    );
    writeStoredComments(storage, nextComments);
    commitState({ comments: nextComments, openForms: nextForms });
  }

  function editComment(index: number): void {
    const target = state.comments[index];
    if (!target) return;
    commitState({ editingCommentIndex: index, editingCommentDraft: target.body });
  }

  function setEditingCommentDraft(draft: string): void {
    if (state.editingCommentIndex === null || draft === state.editingCommentDraft) return;
    commitState({ editingCommentDraft: draft });
  }

  function saveEditedComment(index: number, body: string): void {
    const trimmed = body.trim();
    if (!trimmed || index < 0 || index >= state.comments.length) return;
    const nextComments = state.comments.map((c, i) => (i === index ? { ...c, body: trimmed } : c));
    writeStoredComments(storage, nextComments);
    commitState({ comments: nextComments, editingCommentIndex: null, editingCommentDraft: "" });
  }

  function cancelEditComment(): void {
    if (state.editingCommentIndex === null) return;
    commitState({ editingCommentIndex: null, editingCommentDraft: "" });
  }

  function deleteComment(index: number): void {
    if (index < 0 || index >= state.comments.length) return;
    const nextComments = state.comments.filter((_, i) => i !== index);
    const nextEditing =
      state.editingCommentIndex === null
        ? null
        : state.editingCommentIndex === index
          ? null
          : state.editingCommentIndex > index
            ? state.editingCommentIndex - 1
            : state.editingCommentIndex;
    const nextDraft = nextEditing === null ? "" : state.editingCommentDraft;
    writeStoredComments(storage, nextComments);
    commitState({ comments: nextComments, editingCommentIndex: nextEditing, editingCommentDraft: nextDraft });
  }

  function replyToComment(index: number, body: string): void {
    if (index < 0 || index >= state.comments.length) return;
    const nextComments = state.comments.map((c, i) => {
      if (i !== index) return c;
      const replies = [...(c.replies || []), { author: "You", body, timestamp: "now" }];
      return { ...c, replies };
    });
    writeStoredComments(storage, nextComments);
    commitState({ comments: nextComments });
  }

  function publishReview(): boolean {
    // Without a watched session, the server has nobody to send the comments to.
    if (state.comments.length === 0 || !sessionBound) return false;
    // An edit that is still open is sent as it is on the screen.
    if (state.editingCommentIndex !== null) saveEditedComment(state.editingCommentIndex, state.editingCommentDraft);
    const sent = Boolean(send({ type: "publish-review", comments: state.comments }));
    if (!sent) {
      log.warn("publish-review dropped while disconnected", { count: state.comments.length });
      return false;
    }
    log.info("publish-review sent", { count: state.comments.length });
    writeStoredComments(storage, []);
    commitState({ comments: [], editingCommentIndex: null, editingCommentDraft: "" });
    return true;
  }

  function dispose(): void {
    clearLoadingTimer();
    clearRefreshTimer();
    listeners.clear();
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setConnected,
    handleMessage,
    switchSession,
    openDeepLink: (target) => applyDeepLinkResolution(target),
    switchWorktree,
    switchMode,
    setCommitFrom,
    setCommitTo,
    swapCommits,
    compareCommits,
    refresh,
    addCommentForm,
    submitComment,
    cancelCommentForm,
    editComment,
    setEditingCommentDraft,
    saveEditedComment,
    cancelEditComment,
    deleteComment,
    // A resolved comment needs nothing from Pi, so it is not listed or sent.
    resolveComment: deleteComment,
    replyToComment,
    publishReview,
    dispose,
  };
}

function getBrowserStorage(): StorageLike | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch (err) {
    log.warn("browser localStorage unavailable", { error: String(err) });
    return undefined;
  }
}

function getBrowserSearch(): string | undefined {
  try {
    return typeof window !== "undefined" && typeof window.location?.search === "string"
      ? window.location.search
      : undefined;
  } catch {
    return undefined;
  }
}

/** React hook binding the in-process DiffSessionController to useWebSocket. */
export function useDiffSessionController(options?: {
  testWs?: WebSocket | null;
  reconnectMs?: number;
}) {
  const { connected, send, onMessage } = useWebSocket(options);
  const sendRef = useRef(send);
  sendRef.current = send;

  const controller = useMemo(
    () =>
      createDiffSessionController({
        send: (msg) => sendRef.current(msg),
        storage: getBrowserStorage(),
        initialStale: Boolean((globalThis as { __pidiffTestStale?: boolean }).__pidiffTestStale),
        locationSearch: getBrowserSearch(),
      }),
    [],
  );

  useEffect(() => {
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    return onMessage((ev) => controller.handleMessage(ev));
  }, [onMessage, controller]);

  useEffect(() => {
    controller.setConnected(connected);
  }, [connected, controller]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  return { state, controller };
}
