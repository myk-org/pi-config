import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseDiffFromFile, type FileDiffMetadata } from "@pierre/diffs";
import { FileDiff, useWorkerPool, WorkerPoolContextProvider } from "@pierre/diffs/react";
import type { FileContents, WorkerPoolOptions, WorkerInitializationRenderOptions } from "@pierre/diffs/react";
import { useFileTree, FileTree, useFileTreeSelection } from "@pierre/trees/react";
import { ChevronDown, GitBranch, Keyboard, Menu, Moon, PanelLeftClose, Pencil, RefreshCw, Send, Sun, X } from "lucide-react";
import { themeToTreeStyles, type GitStatusEntry } from "@pierre/trees";
import { cn } from "./lib/utils";
import { countChangedLines, toPatch, type FileChange, type LineCounts } from "./lib/file-diff";
import { pierreFileCacheKey } from "./lib/file-cache-key";
import { createLogger } from "./lib/create-logger";
import { parseDeepLinkParams, resolveDeepLinkTarget, useDiffSessionController, type RefreshButtonState } from "./lib/diff-session-controller";
import { Button } from "@ui/button";
import { useSidebarWidth } from "@ui/useSidebarWidth.ts";
import { CopyButton } from "@ui/copy-button";
import { ServiceNav } from "@ui/service-nav";
import { useTheme } from "@ui/useTheme.ts";
import { askFirst, attachPlaceKeys, goToPlace, type Theme } from "@ui/web-ui.js";
import { useServiceUrls } from "./hooks/useServiceUrls";
import { PILL, SessionList, SessionPicker, sessionTitle } from "./components/SessionPicker";
import { DEFAULT_VIEW, Segments, TOOL_BUTTON, ViewMenu, type ViewOptions } from "./components/ViewMenu";
import type { FileDiffData, GitCommit, OpenCommentForm, PiSession, ReviewComment, Worktree } from "./types";

export type { OpenCommentForm };

const log = createLogger("pidiff-ui");

// ── WorkerPool (offloads diff computation to web workers) ───────────
const WORKER_POOL_OPTIONS: WorkerPoolOptions = {
  poolSize: Math.min(Math.max(1, (navigator?.hardwareConcurrency ?? 1) - 1), 3),
  workerFactory() {
    return new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), { type: "module" });
  },
};

const PAGE_CODE_THEMES = { dark: "pierre-dark", light: "pierre-light" } as const;

const HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: PAGE_CODE_THEMES,
  langs: ["typescript", "tsx", "javascript", "jsx", "css", "json", "markdown", "python", "sh", "yaml", "html"],
};

/** Graphite instead of the black of pierre-dark. */
const PAGE_CODE_BACKGROUND = ":host, pre, code { --diffs-dark-bg: #17181b !important; --diffs-bg: light-dark(var(--diffs-light-bg, #fff), #17181b) !important; }";

// ── Tree theme (the colours of shared/ui/{theme,light}-tokens.css) ─────────────────────────────

function treeTheme(type: Theme, c: Record<"side" | "fg" | "field" | "border" | "selected" | "hover" | "changed" | "added" | "deleted" | "ignored" | "focus", string>) {
  return {
    ...themeToTreeStyles({
      type,
      bg: c.side,
      fg: c.fg,
      colors: {
        "list.activeSelectionBackground": c.selected,
        "list.activeSelectionForeground": c.fg,
        "list.hoverBackground": c.hover,
        "sideBar.background": c.side,
        "sideBar.foreground": c.fg,
        "sideBarSectionHeader.background": c.side,
        "gitDecoration.modifiedResourceForeground": c.changed,
        "gitDecoration.addedResourceForeground": c.added,
        "gitDecoration.deletedResourceForeground": c.deleted,
        "gitDecoration.untrackedResourceForeground": c.added,
        "gitDecoration.renamedResourceForeground": c.changed,
        "gitDecoration.ignoredResourceForeground": c.ignored,
        "input.background": c.field,
        "input.border": c.border,
        "input.foreground": c.fg,
        focusBorder: c.focus,
      },
    }),
    height: "100%",
    colorScheme: type,
    "--trees-search-bg-override": c.field,
    "--trees-font-family-override": "var(--font-heading)",
    "--trees-font-size-override": "13px",
  } as React.CSSProperties;
}

const TREE_THEMES: Record<Theme, React.CSSProperties> = {
  dark: treeTheme("dark", {
    side: "#151619", fg: "#ececee", field: "#232529", border: "#3a3d43", selected: "#2c2e33", hover: "#232529",
    changed: "#d29922", added: "#3fb950", deleted: "#f85149", ignored: "#868a92", focus: "#4c8dff",
  }),
  light: treeTheme("light", {
    side: "#f5f6f7", fg: "#1a1d21", field: "#ffffff", border: "#d9dde2", selected: "#e6e9ed", hover: "#eceef1",
    changed: "#8a5a00", added: "#1a7f37", deleted: "#cf222e", ignored: "#59616b", focus: "#2563eb",
  }),
};

export interface PreparedDiffFile {
  key: string;
  path: string;
  area?: "staged" | "unstaged";
  change: FileChange;
  oldFile: FileContents;
  newFile: FileContents;
  contentUnavailable?: boolean;
  unavailableReason?: "oversized" | "symlink" | "unavailable";
}

export interface IndexedFileComment {
  comment: ReviewComment;
  globalIndex: number;
}

const EMPTY_FILE_COMMENTS: readonly IndexedFileComment[] = [];
const EMPTY_FILE_FORMS: readonly OpenCommentForm[] = [];

export function prepareDiffFiles(files: readonly FileDiffData[]): PreparedDiffFile[] {
  const sorted = [...files].sort((a, b) => {
    const aParts = a.name.split("/");
    const bParts = b.name.split("/");
    const len = Math.min(aParts.length, bParts.length);
    for (let i = 0; i < len; i++) {
      const aIsDir = i < aParts.length - 1;
      const bIsDir = i < bParts.length - 1;
      if (aIsDir && !bIsDir) return -1;
      if (!aIsDir && bIsDir) return 1;
      const cmp = aParts[i].localeCompare(bParts[i]);
      if (cmp !== 0) return cmp;
    }
    return aParts.length - bParts.length;
  });

  return sorted.map((file) => {
    const oldContents = file.oldContents || "";
    const newContents = file.newContents || "";
    return {
      key: `${file.area}-${file.name}`,
      path: file.name,
      area: file.area !== "committed" ? file.area : undefined,
      change: { status: file.status, ...(file.oldName ? { oldName: file.oldName } : {}) },
      oldFile: { name: file.name, contents: oldContents, cacheKey: pierreFileCacheKey(file.name, oldContents) },
      newFile: { name: file.name, contents: newContents, cacheKey: pierreFileCacheKey(file.name, newContents) },
      ...(file.contentUnavailable ? { contentUnavailable: true, unavailableReason: file.unavailableReason } : {}),
    };
  });
}

export function groupCommentsByFile(comments: readonly ReviewComment[]): Map<string, IndexedFileComment[]> {
  const byFile = new Map<string, IndexedFileComment[]>();
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i];
    let list = byFile.get(c.file);
    if (!list) { list = []; byFile.set(c.file, list); }
    list.push({ comment: c, globalIndex: i });
  }
  return byFile;
}

export function groupOpenFormsByFile(openForms: readonly OpenCommentForm[]): Map<string, OpenCommentForm[]> {
  const byFile = new Map<string, OpenCommentForm[]>();
  for (const form of openForms) {
    let list = byFile.get(form.file);
    if (!list) { list = []; byFile.set(form.file, list); }
    list.push(form);
  }
  return byFile;
}

export function formatSessionRepoLabel(
  session: Pick<PiSession, "repo" | "sandbox" | "peerName" | "containerName" | "remote" | "machine">,
): string {
  const base =
    session.sandbox === "podman" && (!session.repo || session.repo === "workspace")
      ? (session.peerName || session.containerName || "podman")
      : (session.repo || session.peerName || session.containerName || "workspace");
  if (session.remote === true) {
    return session.machine ? `${base} [remote · ${session.machine}]` : `${base} [remote]`;
  }
  return base;
}

export function formatWorktreeLabel(
  wt: Pick<Worktree, "branch" | "sandbox" | "peerName" | "containerName">,
): string {
  const branch = wt.branch && wt.branch !== "(unknown)" ? wt.branch : "";
  if (wt.sandbox === "podman") {
    const peer = wt.peerName || wt.containerName || "";
    if (peer && branch && peer !== branch) return `${peer} · ${branch}`;
    return peer || branch || "podman";
  }
  return wt.branch || "(unknown)";
}

/** The parsed diff of every file that can be shown, with its line counts. */
export function prepareFileDiffs(files: readonly PreparedDiffFile[]): Map<string, { fileDiff: FileDiffMetadata; counts: LineCounts }> {
  const diffs = new Map<string, { fileDiff: FileDiffMetadata; counts: LineCounts }>();
  for (const file of files) {
    if (file.contentUnavailable) continue;
    const fileDiff = parseDiffFromFile(file.oldFile, file.newFile);
    diffs.set(file.key, { fileDiff, counts: countChangedLines(fileDiff) });
  }
  return diffs;
}

function LineCountsText({ added, removed }: LineCounts) {
  return (
    <span className="shrink-0 whitespace-nowrap tabular-nums">
      <span className="text-green-700 dark:text-green-400">+{added}</span>{" "}
      <span className="text-red-700 dark:text-red-400">−{removed}</span>
    </span>
  );
}

function FileCardHeader({ path, area, counts, copyText, copyTitle, collapsed, onToggle }: {
  path: string;
  area?: "staged" | "unstaged";
  counts?: LineCounts;
  copyText: string;
  copyTitle: string;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const nameStart = path.lastIndexOf("/") + 1;
  const name = (
    // The start of a long path is cut, not the file name.
    <span className="flex min-w-0 text-[13px]" title={path}>
      <span className="truncate text-muted-foreground">{path.slice(0, nameStart)}</span>
      <span className="max-w-full shrink-0 truncate font-semibold text-foreground">{path.slice(nameStart)}</span>
    </span>
  );
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-3 py-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        title={collapsed ? "Expand" : "Collapse"}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", collapsed && "-rotate-90")} />
        {name}
      </button>
      {counts && <LineCountsText {...counts} />}
      {area && (
        <span className={cn(
          PILL, "max-md:hidden",
          area === "staged"
            ? "bg-green-500/15 text-green-700 dark:text-green-400"
            : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
        )}>
          {area}
        </span>
      )}
      <CopyButton text={copyText} title={copyTitle} className="h-6 rounded-md px-2 text-xs" />
    </div>
  );
}

// ── RefreshButton ───────────────────────────────────────────────────

export function RefreshButton({
  button,
  onRefresh,
  className,
  slot,
}: {
  button: RefreshButtonState;
  onRefresh: () => void;
  className?: string;
  slot?: "header" | "banner";
}) {
  return (
    <button
      type="button"
      data-pidiff-refresh="true"
      data-pidiff-refresh-slot={slot ?? ""}
      data-spinning={button.spinning ? "true" : "false"}
      disabled={button.disabled}
      onClick={onRefresh}
      className={cn("inline-flex items-center gap-1.5", className)}
    >
      <RefreshCw className={cn("h-3 w-3", button.spinning && "animate-spin")} />
      Refresh
    </button>
  );
}

// ── App ─────────────────────────────────────────────────────────────

const SIDEBAR_HIDDEN_KEY = "pidiff-sidebar-hidden";

const placeOf = (session: PiSession, worktree?: Worktree | null) =>
  `?session=${encodeURIComponent(session.sessionId)}${worktree ? `&worktree=${encodeURIComponent(worktree.path)}` : ""}`;

export function App() {
  const { state, controller } = useDiffSessionController();
  const {
    connected,
    sessions,
    activeSession,
    activeWorktree,
    diffData,
    mode,
    loading,
    loadError,
    commits,
    commitFrom,
    commitTo,
    stale,
    staleWorktrees,
    comments,
    openForms,
    editingCommentIndex,
    editingCommentDraft,
    refreshButton,
  } = state;

  const [view, setView] = useState<ViewOptions>(() => ({
    ...DEFAULT_VIEW,
    // Two columns do not fit on a phone.
    diffStyle: typeof window !== "undefined" && window.innerWidth < 768 ? "unified" : "split",
  }));
  const changeView = useCallback((change: Partial<ViewOptions>) => setView((v) => ({ ...v, ...change })), []);
  const [pageTheme, toggleTheme] = useTheme();
  const serviceUrls = useServiceUrls(connected);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "1"; } catch { return false; }
  });
  const hideSidebar = (hidden: boolean) => {
    setSidebarHidden(hidden);
    try { localStorage.setItem(SIDEBAR_HIDDEN_KEY, hidden ? "1" : "0"); } catch { /* Lasts as long as the page. */ }
  };
  const deleteComment = useCallback(async (index: number) => {
    if (await askFirst("Delete this comment?", "Delete")) controller.deleteComment(index);
  }, [controller]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSidebarOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  useEffect(() => {
    const onBack = () => {
      const target = resolveDeepLinkTarget(sessions, parseDeepLinkParams(window.location.search));
      if (target) controller.openDeepLink(target);
      // Gone: the address follows what is shown.
      else if (activeSession) window.history.replaceState(null, "", placeOf(activeSession, activeWorktree));
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [sessions, controller, activeSession, activeWorktree]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sidebar = useSidebarWidth();

  // ── File tree ─────────────────────────────────────────────────────

  const paths = useMemo(() => [...new Set(diffData.files.map(f => f.name))], [diffData.files]);
  const gitStatus: GitStatusEntry[] = useMemo(
    () => diffData.files.map(f => ({ path: f.name, status: f.status })),
    [diffData.files],
  );

  const { model } = useFileTree({
    paths,
    flattenEmptyDirectories: true,
    density: "default" as const,
    icons: { set: "complete", colored: true },
    initialExpansion: "open",
    gitStatus,
    search: true,
  });

  useEffect(() => { model.resetPaths(paths); }, [model, paths]);
  useEffect(() => { model.setGitStatus(gitStatus); }, [model, gitStatus]);

  // Tree click → scroll diff pane to the newly selected file
  const selectedPaths = useFileTreeSelection(model);
  const prevSelectedRef = useRef<readonly string[]>([]);

  useEffect(() => {
    if (selectedPaths === prevSelectedRef.current) return;
    const prev = new Set(prevSelectedRef.current);
    prevSelectedRef.current = selectedPaths;

    if (!selectedPaths.length || !scrollRef.current) return;

    let newPath: string | null = null;
    for (let i = selectedPaths.length - 1; i >= 0; i--) {
      if (!prev.has(selectedPaths[i])) { newPath = selectedPaths[i]; break; }
    }
    if (!newPath) return;

    log.debug("scroll diff to selected file", { path: newPath });
    setSidebarOpen(false);
    const el = scrollRef.current.querySelector(`[data-diff-file="${CSS.escape(newPath)}"]`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selectedPaths]);

  const empty = diffData.files.length === 0;
  const hasOpenForm = openForms.length > 0;
  const preparedFiles = useMemo(() => prepareDiffFiles(diffData.files), [diffData.files]);
  const diffs = useMemo(() => prepareFileDiffs(preparedFiles), [preparedFiles]);
  const totals = useMemo(() => {
    const sum: LineCounts = { added: 0, removed: 0 };
    for (const { counts } of diffs.values()) {
      sum.added += counts.added;
      sum.removed += counts.removed;
    }
    return sum;
  }, [diffs]);
  const commentsByFile = useMemo(() => groupCommentsByFile(comments), [comments]);
  const openFormsByFile = useMemo(() => groupOpenFormsByFile(openForms), [openForms]);
  const activeSandbox = activeWorktree
    ? (activeWorktree.sandbox === "podman" ? activeWorktree : null)
    : (activeSession?.sandbox === "podman" ? activeSession : null);

  // ── Render ────────────────────────────────────────────────────────

  const tabs: Worktree[] = !activeSession ? [] : activeSession.worktrees?.length
    ? activeSession.worktrees
    : [{
        path: activeSession.cwd,
        branch: diffData.branch || activeSession.branch,
        head: "",
        isMain: true,
        ...(activeSession.sandbox ? { sandbox: activeSession.sandbox } : {}),
        ...(activeSession.containerName ? { containerName: activeSession.containerName } : {}),
        ...(activeSession.peerName ? { peerName: activeSession.peerName } : {}),
      }];
  const selectSession = (next: PiSession) => {
    setSidebarOpen(false);
    controller.switchSession(next);
    // A reload stays on the chosen session, and Back returns to the one before.
    if (next.sessionId !== activeSession?.sessionId) goToPlace(activeSession && placeOf(activeSession, activeWorktree), placeOf(next));
  };
  const page = {
    word: "session",
    places: () => sessions
      .map((s) => ({ id: s.sessionId, label: sessionTitle(s, formatSessionRepoLabel(s)), detail: [formatSessionRepoLabel(s), s.branch].filter(Boolean).join(", ") }))
      .sort((a, b) => a.detail.localeCompare(b.detail)),
    current: () => activeSession?.sessionId,
    open: (id: string) => {
      const next = sessions.find((s) => s.sessionId === id);
      if (next) selectSession(next);
    },
  };
  const pageRef = useRef(page);
  pageRef.current = page;
  const keysRef = useRef<ReturnType<typeof attachPlaceKeys> | null>(null);
  useEffect(() => {
    const keys = attachPlaceKeys({
      word: page.word,
      places: () => pageRef.current.places(),
      current: () => pageRef.current.current(),
      open: (id) => pageRef.current.open(id),
    });
    keysRef.current = keys;
    return keys.detach;
  }, []);
  const title = activeSession ? sessionTitle(activeSession, formatSessionRepoLabel(activeSession)) : "";
  useEffect(() => { document.title = title ? `${title} — PiDiff` : "PiDiff"; }, [title]);
  const publishText = `Publish ${comments.length} comment${comments.length === 1 ? "" : "s"}`;

  return (
    <WorkerPoolContextProvider poolOptions={WORKER_POOL_OPTIONS} highlighterOptions={HIGHLIGHTER_OPTIONS}>
    <HighlighterOptions theme={view.theme} lineDiffType={view.lineDiffType} />
    <div className="flex h-dvh w-full min-w-0 overflow-hidden bg-background text-[13px] text-foreground">
      {sidebarOpen && <div className="fixed inset-0 z-20 bg-black/50 md:hidden" onClick={() => setSidebarOpen(false)} />}

      {/* ── Sidebar ────────────────────────────────────────────── */}
      <aside
        className={cn(
          "flex w-[300px] shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar md:w-[var(--sidebar-width)]",
          "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:transition-transform",
          !sidebarOpen && "max-md:invisible max-md:-translate-x-full",
          sidebarHidden && "md:hidden",
        )}
        style={{ "--sidebar-width": `${sidebar.width}px` } as React.CSSProperties}
      >
        <div className="px-2.5 pt-2.5">
          <ServiceNav current="pidiff" urls={serviceUrls} session={activeSession?.sessionId} worktree={activeWorktree?.path ?? activeSession?.cwd} />
        </div>
        <div className="flex items-center gap-2 px-3.5 pb-2 pt-2.5">
          <span className="text-[15px] font-semibold">PiDiff</span>
          <span className={cn("text-[11px] font-medium", connected ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400")}>
            ● {connected ? "connected" : "disconnected"}
          </span>
          <button type="button" title="Hide sidebar" aria-label="Hide sidebar" onClick={() => { setSidebarOpen(false); if (window.innerWidth >= 768) hideSidebar(true); }}
            className="ml-auto grid size-8 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
            <PanelLeftClose className="size-4" />
          </button>
        </div>
        <SessionPicker
          sessions={sessions}
          active={activeSession}
          repoLabelOf={formatSessionRepoLabel}
          onSelect={selectSession}
        />
        {(activeSession?.remote === true || activeSandbox) && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-2.5 pt-2">
            {activeSession?.remote === true && (
              <span
                data-pidiff-remote="true"
                data-pidiff-machine={activeSession.machine ?? ""}
                className={cn(PILL, "bg-blue-500/15 text-blue-700 dark:text-blue-300")}
                title={activeSession.machine ? `Remote machine: ${activeSession.machine}` : "Remote session"}
              >
                {activeSession.machine ? `remote · ${activeSession.machine}` : "remote"}
              </span>
            )}
            {activeSession?.remote === true && activeSession.remoteAttachCommand && (
              <span data-pidiff-remote-attach={activeSession.remoteAttachCommand}>
                <CopyButton text={activeSession.remoteAttachCommand} label="Copy SSH" title={activeSession.remoteAttachCommand} className="rounded-md text-[11px]" />
              </span>
            )}
            {activeSandbox && (
              <span
                data-pidiff-sandbox="podman"
                className={cn(PILL, "bg-secondary text-foreground")}
                title={
                  activeSandbox.containerName
                    ? `Podman sandbox: ${activeSandbox.containerName}`
                    : "Podman sandbox workspace"
                }
              >
                🐳 {activeSandbox.peerName || activeSandbox.containerName || "podman"}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center justify-between px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">
          <span>Changed files</span><span>{paths.length}</span>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden px-1">
          {!empty && <FileTree className="min-h-0 flex-1 overflow-auto" model={model} style={TREE_THEMES[pageTheme]} />}
        </div>

        {comments.length > 0 && (
          <div className="border-t border-sidebar-border pb-1.5">
            <div className="flex items-center justify-between px-4 pb-1 pt-2.5 text-xs font-medium text-muted-foreground">
              <span>Pending comments</span><span>{comments.length}</span>
            </div>
            <div className="max-h-[200px] overflow-y-auto">
              {comments.map((c, i) => (
                <div key={i} className="mx-2 flex items-start gap-1 rounded-lg px-2 py-1.5 hover:bg-accent/50">
                  <button type="button" className="min-w-0 flex-1 cursor-pointer text-left"
                    onClick={() => { controller.editComment(i); setSidebarOpen(false); }}>
                    <span className="block truncate text-xs text-muted-foreground">{c.file.split("/").pop()}, line {c.line}</span>
                    <span className="block truncate">{c.body}</span>
                  </button>
                  <button type="button" title="Edit comment" aria-label="Edit comment"
                    onClick={() => { controller.editComment(i); setSidebarOpen(false); }}
                    className="cursor-pointer rounded p-1 text-muted-foreground hover:text-foreground">
                    <Pencil className="size-3.5" />
                  </button>
                  <button type="button" title="Delete comment" aria-label="Delete comment" onClick={() => deleteComment(i)}
                    className="cursor-pointer rounded p-1 text-muted-foreground hover:text-red-500">
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex justify-end border-t border-sidebar-border px-2.5 py-2">
          <button type="button" title="Keyboard shortcuts" aria-label="Keyboard shortcuts" onClick={() => keysRef.current?.help()}
            className="grid size-8 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
            <Keyboard className="size-4" />
          </button>
          <button
            type="button"
            title={pageTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            aria-label={pageTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={toggleTheme}
            className="grid size-8 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {pageTheme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>
      </aside>

      <div
        ref={sidebar.handleRef}
        className={cn("relative z-10 block w-px shrink-0 cursor-col-resize touch-none after:absolute after:inset-y-0 after:-left-1 after:w-2 after:content-[''] hover:after:bg-primary/30 focus-visible:outline-none focus-visible:after:bg-ring max-md:hidden", sidebarHidden && "hidden")} />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* ── Top bar ──────────────────────────────────────────── */}
        <header className="min-w-0 shrink-0 border-b border-border pb-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 pb-2.5 pt-3 md:px-6 md:pt-4">
            <button type="button" title="Sessions and files" aria-label="Sessions and files" onClick={() => { setSidebarOpen(true); if (window.innerWidth >= 768) hideSidebar(false); }}
              className={cn("grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-accent", !sidebarHidden && "md:hidden")}>
              <Menu className="size-4" />
            </button>
            <div className="min-w-0 flex-1 max-md:basis-[70%]">
              <h1 className="truncate text-base font-semibold leading-tight md:text-xl">
                {activeSession ? sessionTitle(activeSession, formatSessionRepoLabel(activeSession)) : "PiDiff"}
              </h1>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-muted-foreground">
                {!activeSession || loading || (empty && loadError) ? <span>&nbsp;</span> : empty ? <span>No changes</span> : (
                  <>
                    <span className="truncate">{paths.length} file{paths.length === 1 ? "" : "s"} changed</span>
                    <LineCountsText {...totals} />
                  </>
                )}
                {mode === "commits" && diffData.fromRef && diffData.toRef && (
                  <span className="rounded bg-muted px-1.5 py-px font-mono text-[11px]">
                    {diffData.fromRef.slice(0, 7)}..{diffData.toRef.slice(0, 7)}
                  </span>
                )}
              </div>
            </div>
            <Segments label="What to compare" value={mode} onChange={controller.switchMode}
              options={[["branch", "Branch"], ["commits", "Commits"]]} />
            <Segments label="Layout" className="max-md:hidden" value={view.diffStyle} onChange={(diffStyle) => changeView({ diffStyle })}
              options={[["split", "Split"], ["unified", "Unified"]]} />
            <ViewMenu view={view} onChange={changeView} />
            {activeSession && <RefreshButton slot="header" button={refreshButton} onRefresh={controller.refresh} className={TOOL_BUTTON} />}
            {activeSession && comments.length > 0 && (
              <button type="button" onClick={controller.publishReview}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-blue-600 px-3 font-medium text-white hover:bg-blue-700">
                <Send className="size-3.5" />{publishText}
              </button>
            )}
          </div>

          {/* Each branch, worktree and Podman sandbox is a tab. */}
          {tabs.length > 0 && (
            <div className="flex w-full min-w-0 items-center gap-1 overflow-x-auto px-3 [scrollbar-width:none] md:px-6">
              {tabs.map(wt => {
                const isActive = activeWorktree ? activeWorktree.path === wt.path : wt.isMain;
                const isStale = staleWorktrees.has(wt.path);
                const isPodman = wt.sandbox === "podman";
                return (
                  <button key={wt.path} type="button" onClick={() => controller.switchWorktree(wt)}
                    title={isPodman ? `Podman sandbox: ${wt.containerName || wt.peerName || wt.path}` : wt.path}
                    aria-current={isActive ? "true" : undefined}
                    data-pidiff-sandbox-tab={isPodman ? "podman" : undefined}
                    className={cn(
                      "flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 font-medium transition-colors",
                      isActive ? "bg-secondary text-foreground" : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground",
                    )}>
                    {isPodman ? <span aria-hidden="true">🐳</span> : <GitBranch className="size-3.5" />}
                    {formatWorktreeLabel(wt)}
                    {wt.isMain && !isPodman && tabs.length > 1 && <span className="text-xs font-normal text-muted-foreground">root</span>}
                    {isStale && !isActive && <span title="Files changed" className="size-2 shrink-0 rounded-full bg-amber-500" />}
                  </button>
                );
              })}
            </div>
          )}
        </header>

        {mode === "commits" && (
          <CommitsBar
            commits={commits}
            commitFrom={commitFrom}
            commitTo={commitTo}
            onChangeFrom={controller.setCommitFrom}
            onChangeTo={controller.setCommitTo}
            onSwap={controller.swapCommits}
            onCompare={controller.compareCommits}
          />
        )}

        {(stale || (loadError && !empty)) && (
          <div role="status" className="mx-3 mt-3 flex items-center justify-between gap-2 rounded-xl bg-amber-500/15 py-1.5 pl-3 pr-2 text-amber-800 dark:text-amber-300 md:mx-6">
            <span>{loadError || "Files have changed since this diff was loaded"}</span>
            <RefreshButton slot="banner" button={refreshButton} onRefresh={controller.refresh}
              className="h-7 shrink-0 cursor-pointer rounded-lg border border-amber-500/40 px-2 font-medium" />
          </div>
        )}

        {/* ── Diffs ────────────────────────────────────────────── */}
        {!activeSession ? (
          sessions.length === 0
            ? <Notice>Waiting for pi sessions…</Notice>
            : <SessionList sessions={sessions} repoLabelOf={formatSessionRepoLabel} onSelect={selectSession} />
        ) : loading ? (
          <Notice>
            <span className="size-5 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
            Loading…
          </Notice>
        ) : empty ? (
          <Notice>{loadError ? <span role="alert">{loadError}</span> : mode === "commits" && !diffData.fromRef ? "Select two commits to compare" : "No changes"}</Notice>
        ) : (
          <main ref={scrollRef} className="min-w-0 flex-1 space-y-3.5 overflow-y-auto px-2 py-3 md:px-6">
            {preparedFiles.map(file => {
              const diff = diffs.get(file.key);
              const fileComments = commentsByFile.get(file.path) ?? EMPTY_FILE_COMMENTS;
              // Only the file with the edited comment gets the draft, so the others are not drawn again.
              const editing = fileComments.some((c) => c.globalIndex === editingCommentIndex);
              return !diff ? (
                <UnavailableFileCard
                  key={file.key}
                  file={file}
                  comments={fileComments}
                  editingCommentIndex={editingCommentIndex}
                  editingCommentDraft={editingCommentDraft}
                  onEditComment={controller.editComment}
                  onChangeEditingDraft={controller.setEditingCommentDraft}
                  onSaveEditedComment={controller.saveEditedComment}
                  onCancelEditComment={controller.cancelEditComment}
                  onDeleteComment={deleteComment}
                  onResolveComment={controller.resolveComment}
                  onReplyComment={controller.replyToComment}
                />
              ) : (
                <FileBlock key={file.key}
                  fileDiff={diff.fileDiff}
                  counts={diff.counts}
                  change={file.change}
                  path={file.path}
                  view={view}
                  pageTheme={pageTheme}
                  area={file.area}
                  comments={fileComments}
                  editingCommentIndex={editing ? editingCommentIndex : null}
                  editingCommentDraft={editing ? editingCommentDraft : ""}
                  openForms={openFormsByFile.get(file.path) ?? EMPTY_FILE_FORMS}
                  hasOpenForm={hasOpenForm}
                  onAddCommentForm={controller.addCommentForm}
                  onSubmitComment={controller.submitComment}
                  onCancelCommentForm={controller.cancelCommentForm}
                  onEditComment={controller.editComment}
                  onChangeEditingDraft={controller.setEditingCommentDraft}
                  onSaveEditedComment={controller.saveEditedComment}
                  onCancelEditComment={controller.cancelEditComment}
                  onDeleteComment={deleteComment}
                  onResolveComment={controller.resolveComment}
                  onReplyComment={controller.replyToComment} />
              );
            })}
          </main>
        )}
      </div>
    </div>
    </WorkerPoolContextProvider>
  );
}

/** With a worker pool, the library takes these two from the pool and ignores them on a file. */
export function HighlighterOptions({ theme, lineDiffType }: Pick<ViewOptions, "theme" | "lineDiffType">) {
  const pool = useWorkerPool();
  useEffect(() => {
    pool?.setRenderOptions({ theme: theme === "auto" ? PAGE_CODE_THEMES : theme as any, lineDiffType })
      .catch((error) => log.error("could not change the code theme", { theme, error: String(error) }));
  }, [pool, theme, lineDiffType]);
  return null;
}

function Notice({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">{children}</div>;
}

// ── UnavailableFileCard ─────────────────────────────────────────────

export function UnavailableFileCard({
  file,
  comments,
  editingCommentIndex,
  editingCommentDraft,
  onEditComment,
  onChangeEditingDraft,
  onSaveEditedComment,
  onCancelEditComment,
  onDeleteComment,
  onResolveComment,
  onReplyComment,
}: {
  file: Pick<PreparedDiffFile, "path" | "area" | "unavailableReason">;
  comments: readonly IndexedFileComment[];
  editingCommentIndex: number | null;
  editingCommentDraft: string;
  onEditComment: (index: number) => void;
  onChangeEditingDraft: (draft: string) => void;
  onSaveEditedComment: (index: number, body: string) => void;
  onCancelEditComment: () => void;
  onDeleteComment: (index: number) => void;
  onResolveComment: (index: number) => void;
  onReplyComment: (index: number, body: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <div
      data-diff-file={file.path}
      data-pidiff-unavailable={file.unavailableReason || "unavailable"}
      className="scroll-mt-3 overflow-hidden rounded-[14px] border border-border bg-card"
    >
      <FileCardHeader path={file.path} area={file.area} copyText={file.path} copyTitle="Copy the file name"
        collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} />
      {!collapsed && <div className="border-t border-border px-4 py-3 text-muted-foreground">
        {file.unavailableReason === "oversized"
          ? "Working-tree diff preview unavailable (file exceeds 10 MiB limit)."
          : file.unavailableReason === "symlink"
            ? "Working-tree diff preview unavailable (symlink target not followed)."
            : "Working-tree diff preview unavailable (non-regular file or submodule)."}
      </div>}
      {!collapsed && comments.length > 0 && (
        <div className="border-t border-border">
          {comments.map(({ comment, globalIndex }) => (
            editingCommentIndex === globalIndex ? (
              <InlineCommentEditForm
                key="active-edit-form"
                draft={editingCommentDraft}
                onChangeDraft={onChangeEditingDraft}
                onSave={(body) => onSaveEditedComment(globalIndex, body)}
                onCancel={onCancelEditComment}
              />
            ) : (
              <InlineComment
                key={`${comment.file}:${comment.line}:${globalIndex}`}
                comment={comment}
                globalIndex={globalIndex}
                onEdit={onEditComment}
                onDelete={onDeleteComment}
                onResolve={onResolveComment}
                onReply={onReplyComment}
              />
            )
          ))}
        </div>
      )}
    </div>
  );
}

function InlineCommentEditForm({
  draft,
  onChangeDraft,
  onSave,
  onCancel,
}: {
  draft: string;
  onChangeDraft: (value: string) => void;
  onSave: (body: string) => void;
  onCancel: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setTimeout(() => {
      const box = textareaRef.current;
      box?.focus();
      box?.setSelectionRange(box.value.length, box.value.length);
    }, 0);
  }, []);

  return (
    <div data-pidiff-edit-form="true" className="max-w-[95%] sm:max-w-[70%] m-5"
      style={{ whiteSpace: "normal", fontFamily: "Geist Variable, sans-serif" }}>
      <div className="bg-card rounded-xl border p-4 shadow-sm">
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={e => onChangeDraft(e.target.value)}
          placeholder="Edit comment"
          className="min-h-[60px] w-full resize-none rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          onKeyDown={e => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onSave(draft);
            if (e.key === "Escape") onCancel();
          }}
        />
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" className="cursor-pointer" onClick={() => onSave(draft)} disabled={!draft.trim()}>
            Save
          </Button>
          <button
            onClick={onCancel}
            className="cursor-pointer px-3 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ── CommitsBar & CommitSelect ───────────────────────────────────────

export function CommitsBar({
  commits,
  commitFrom,
  commitTo,
  onChangeFrom,
  onChangeTo,
  onSwap,
  onCompare,
}: {
  commits: GitCommit[] | null;
  commitFrom: string;
  commitTo: string;
  onChangeFrom: (v: string) => void;
  onChangeTo: (v: string) => void;
  onSwap: () => void;
  onCompare: () => void;
}) {
  return (
    <div
      data-pidiff-commits-bar="true"
      className="flex w-full min-w-0 flex-wrap items-end gap-2 px-3 pt-3 md:flex-nowrap md:px-6"
    >
      {commits === null ? (
        <span className="text-muted-foreground animate-pulse py-1">Loading commits…</span>
      ) : commits.length === 0 ? (
        <span className="text-muted-foreground py-1">No commits on this branch</span>
      ) : (<>
        <CommitSelect label="From (older)" value={commitFrom} onChange={onChangeFrom} commits={commits} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-pidiff-swap-commits="true"
          className="h-8 shrink-0 px-2.5 text-xs border border-border bg-card text-foreground hover:bg-secondary/50"
          title="Swap base and head commits"
          aria-label="Swap base and head commits"
          onClick={onSwap}
          disabled={!commitFrom || !commitTo}
        >
          ⇄
        </Button>
        <CommitSelect label="To (newer)" value={commitTo} onChange={onChangeTo} commits={commits} />
        <Button
          type="button"
          size="sm"
          data-pidiff-compare-commits="true"
          className="h-8 shrink-0 px-3 text-xs"
          onClick={onCompare}
          disabled={!commitFrom || !commitTo}
        >
          Compare
        </Button>
      </>)}
    </div>
  );
}

export function CommitSelect({ label, value, onChange, commits }: {
  label: string; value: string; onChange: (v: string) => void; commits: GitCommit[];
}) {
  return (
    <div className="min-w-0 basis-full md:flex-1 md:basis-0">
      <label className="mb-1 block truncate text-xs text-muted-foreground">{label}</label>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className="block w-full min-w-0 max-w-full truncate bg-card border border-border rounded-md px-2.5 py-1.5 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring"
      >
        <option value="">Select commit…</option>
        {commits.map(c => <option key={c.hash} value={c.hash}>{c.short} — {c.subject.slice(0, 80)}</option>)}
      </select>
    </div>
  );
}

/** GitHub sends an ISO time, an own new reply says "now". */
function formatReplyTime(timestamp = ""): string {
  const at = Date.parse(timestamp);
  return Number.isNaN(at) ? timestamp : new Date(at).toLocaleString();
}

// ── FileBlock ───────────────────────────────────────────────────────

export const FileBlock = memo(function FileBlock({ fileDiff, counts, change, path, view, pageTheme, area, comments, editingCommentIndex, editingCommentDraft, openForms, hasOpenForm, onAddCommentForm, onSubmitComment, onCancelCommentForm, onEditComment, onChangeEditingDraft, onSaveEditedComment, onCancelEditComment, onDeleteComment, onResolveComment, onReplyComment }: {
  fileDiff: FileDiffMetadata;
  counts: LineCounts;
  change: FileChange;
  path: string;
  view: ViewOptions;
  pageTheme: Theme;
  area?: "staged" | "unstaged";
  comments: readonly IndexedFileComment[];
  editingCommentIndex: number | null;
  editingCommentDraft: string;
  openForms: readonly OpenCommentForm[];
  hasOpenForm: boolean;
  onAddCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  onSubmitComment: (file: string, side: "deletions" | "additions", lineNumber: number, body: string) => void;
  onCancelCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  onEditComment: (index: number) => void;
  onChangeEditingDraft: (draft: string) => void;
  onSaveEditedComment: (index: number, body: string) => void;
  onCancelEditComment: () => void;
  onDeleteComment: (index: number) => void;
  onResolveComment: (index: number) => void;
  onReplyComment: (index: number, body: string) => void;
}) {
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number; side?: "deletions" | "additions"; endSide?: "deletions" | "additions" } | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const lineAnnotations = useMemo(() => {
    const annotations: Array<{ side: "deletions" | "additions"; lineNumber: number; metadata: any }> = [];

    for (const form of openForms) {
      annotations.push({
        side: form.side,
        lineNumber: form.lineNumber,
        metadata: { type: "form" as const, file: path, side: form.side, lineNumber: form.lineNumber },
      });
    }

    for (const { comment, globalIndex } of comments) {
      annotations.push({
        side: comment.side === "old" ? "deletions" : "additions",
        lineNumber: comment.line,
        metadata: { type: "thread" as const, comment, globalIndex },
      });
    }

    return annotations;
  }, [openForms, comments, path]);

  const handleLineSelectionEnd = useCallback((range: { start: number; end: number; side?: "deletions" | "additions"; endSide?: "deletions" | "additions" } | null) => {
    setSelectedRange(range);
    if (!range) return;
    const derivedSide = range.endSide ?? range.side;
    const side: "deletions" | "additions" = derivedSide === "deletions" ? "deletions" : "additions";
    onAddCommentForm(path, side, Math.max(range.end, range.start));
  }, [path, onAddCommentForm]);

  // A comment can be edited from the sidebar while its file is collapsed.
  const isCollapsed = collapsed && editingCommentIndex === null;
  const { fontSize, theme, ...diffOptions } = view;
  const options = useMemo(() => ({
    ...diffOptions,
    ...(theme === "auto"
      ? { theme: PAGE_CODE_THEMES, themeType: pageTheme, unsafeCSS: PAGE_CODE_BACKGROUND }
      : { theme: theme as any, themeType: "dark" as const }),
    expandUnchanged: false,
    disableFileHeader: true,
    collapsed: isCollapsed,
    enableLineSelection: !hasOpenForm,
    enableGutterUtility: !hasOpenForm,
    onLineSelectionEnd: handleLineSelectionEnd,
    onGutterUtilityClick: handleLineSelectionEnd,
  }), [view, pageTheme, isCollapsed, hasOpenForm, handleLineSelectionEnd]);

  // The library reads its own variables, not `font-size`.
  const style = useMemo(() => ({
    "--diffs-font-size": `${fontSize}px`,
    "--diffs-line-height": `${Math.round(fontSize * 1.55)}px`,
    "--diffs-header-font-family": "var(--font-heading)",
  }) as React.CSSProperties, [fontSize]);
  const toggleCollapsed = useCallback(() => setCollapsed(c => !c), []);

  const patch = useMemo(() => toPatch(fileDiff, change), [fileDiff, change]);

  const renderAnnotation = useCallback((annotation: any) => {
    const meta = annotation?.metadata;
    if (!meta) return null;

    if (meta.type === "form") {
      return <InlineCommentForm
        file={meta.file} side={meta.side} lineNumber={meta.lineNumber}
        onSubmit={onSubmitComment} onCancel={onCancelCommentForm} />;
    }

    if (meta.type === "thread" && meta.globalIndex === editingCommentIndex) {
      return <InlineCommentEditForm draft={editingCommentDraft} onChangeDraft={onChangeEditingDraft}
        onSave={(body) => onSaveEditedComment(meta.globalIndex, body)} onCancel={onCancelEditComment} />;
    }

    if (meta.type === "thread") {
      return <InlineComment comment={meta.comment} globalIndex={meta.globalIndex}
        onEdit={onEditComment} onDelete={onDeleteComment} onResolve={onResolveComment} onReply={onReplyComment} />;
    }

    return null;
  }, [editingCommentIndex, editingCommentDraft, onSubmitComment, onCancelCommentForm, onEditComment, onChangeEditingDraft, onSaveEditedComment, onCancelEditComment, onDeleteComment, onResolveComment, onReplyComment]);

  return (
    <div data-diff-file={path} className="scroll-mt-3 overflow-hidden rounded-[14px] border border-border bg-card">
      <FileCardHeader path={path} area={area} counts={counts} copyText={patch} copyTitle="Copy the changes as a patch"
        collapsed={isCollapsed} onToggle={toggleCollapsed} />
      <FileDiff
        fileDiff={fileDiff}
        options={options}
        style={style}
        selectedLines={selectedRange}
        lineAnnotations={lineAnnotations}
        renderAnnotation={renderAnnotation}
      />
    </div>
  );
});

// Annotation components following @pierre/diffs Annotations example pattern.
// Outer wrapper uses inline styles (required by @pierre/diffs annotation slot),
// inner content uses tailwind classes exclusively.

function InlineCommentForm({ file, side, lineNumber, onSubmit, onCancel }: {
  file: string;
  side: "deletions" | "additions";
  lineNumber: number;
  onSubmit: (file: string, side: "deletions" | "additions", lineNumber: number, body: string) => void;
  onCancel: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");

  useEffect(() => {
    setTimeout(() => { textareaRef.current?.focus(); }, 0);
  }, []);

  const handleSubmit = useCallback(() => {
    onSubmit(file, side, lineNumber, text);
  }, [file, side, lineNumber, text, onSubmit]);

  const handleCancel = useCallback(() => {
    onCancel(file, side, lineNumber);
  }, [file, side, lineNumber, onCancel]);

  return (
    <div style={{ overflow: "hidden", display: "flex", flexDirection: "row", gap: 1 }}>
      <div style={{ width: "100%" }}>
        <div className="max-w-[95%] sm:max-w-[70%]" style={{ whiteSpace: "normal", margin: 20, fontFamily: "Geist Variable, sans-serif" }}>
          <div className="bg-card rounded-xl border p-4 shadow-sm">
            <div className="flex gap-2">
              <div className="relative -mt-0.5 flex-shrink-0">
                <div className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-500 text-xs font-bold text-white">Y</div>
              </div>
              <div className="flex-1">
                <textarea
                  ref={textareaRef}
                  value={text}
                  onChange={e => setText(e.target.value)}
                  placeholder="Leave a comment"
                  className="min-h-[60px] w-full resize-none rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  onKeyDown={e => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmit();
                    if (e.key === "Escape") handleCancel();
                  }}
                />
                <div className="mt-3 flex items-center gap-2">
                  <Button size="sm" className="cursor-pointer" onClick={handleSubmit} disabled={!text.trim()}>
                    Comment
                  </Button>
                  <button onClick={handleCancel}
                    className="cursor-pointer px-3 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground">
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function InlineComment({ comment, globalIndex, onEdit, onDelete, onResolve, onReply }: {
  comment: ReviewComment;
  globalIndex: number;
  onEdit: (index: number) => void;
  onDelete: (index: number) => void;
  onResolve: (index: number) => void;
  onReply: (index: number, body: string) => void;
}) {
  const [replying, setReplying] = useState(false);
  const [replyText, setReplyText] = useState("");
  const replyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (replying) setTimeout(() => replyRef.current?.focus(), 0);
  }, [replying]);

  const handleSubmitReply = useCallback(() => {
    if (!replyText.trim()) return;
    onReply(globalIndex, replyText.trim());
    setReplyText("");
    setReplying(false);
  }, [globalIndex, replyText, onReply]);

  return (
    <div className="max-w-[95%] sm:max-w-[70%]" style={{ whiteSpace: "normal", margin: 20, fontFamily: "Geist Variable, sans-serif" }}>
      <div className="bg-card rounded-xl border p-4 shadow-sm">
        <div className="flex gap-2">
          <div className="relative -mt-0.5 flex-shrink-0">
            <div className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-500 text-xs font-bold text-white">Y</div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="font-semibold text-foreground">You</span>
              <span className="text-sm text-muted-foreground">line {comment.line}</span>
              <span className={cn(PILL, "bg-amber-500/15 text-amber-700 dark:text-amber-400")}>Pending</span>
            </div>
            <p className="leading-relaxed text-foreground">{comment.body}</p>
          </div>
        </div>

        {comment.replies && comment.replies.length > 0 && (
          <div className="ml-8 mt-4 space-y-4 sm:ml-[32px]">
            {comment.replies.map((reply, i) => (
              <div key={i} className="flex gap-2">
                <div className="relative -mt-0.5 flex-shrink-0">
                  <div className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold text-white">
                    {(reply.author || "pi")[0].toUpperCase()}
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="font-semibold text-foreground">{reply.author || "pi"}</span>
                    <span className="text-sm text-muted-foreground">{formatReplyTime(reply.timestamp)}</span>
                  </div>
                  <p className="leading-relaxed text-foreground">{reply.body}</p>
                </div>
              </div>
            ))}
          </div>
        )}

        {replying && (
          <div className="ml-8 mt-4 sm:ml-[32px]">
            <textarea
              ref={replyRef}
              value={replyText}
              onChange={e => setReplyText(e.target.value)}
              placeholder="Write a reply..."
              className="min-h-[60px] w-full resize-none rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              onKeyDown={e => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmitReply();
                if (e.key === "Escape") { setReplying(false); setReplyText(""); }
              }}
            />
            <div className="mt-2 flex items-center gap-2">
              <Button size="sm" className="cursor-pointer" onClick={handleSubmitReply} disabled={!replyText.trim()}>Reply</Button>
              <button onClick={() => { setReplying(false); setReplyText(""); }}
                className="cursor-pointer px-3 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground">Cancel</button>
            </div>
          </div>
        )}

        <div className="ml-8 mt-4 flex items-center gap-4 sm:ml-[32px]">
          {!replying && (
            <button onClick={() => setReplying(true)}
              className="cursor-pointer text-sm text-blue-600 transition-colors hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300">
              Add reply...
            </button>
          )}
          <button onClick={() => onEdit(globalIndex)}
            className="cursor-pointer text-sm text-blue-600 transition-colors hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300">
            Edit
          </button>
          <button onClick={() => onDelete(globalIndex)}
            className="cursor-pointer text-sm text-blue-600 transition-colors hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300">
            Delete
          </button>
          <button onClick={() => onResolve(globalIndex)}
            className="cursor-pointer text-sm text-blue-600 transition-colors hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300">
            Resolve
          </button>
        </div>
      </div>
    </div>
  );
}
