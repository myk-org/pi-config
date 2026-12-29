import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { MultiFileDiff, WorkerPoolContextProvider } from "@pierre/diffs/react";
import type { FileContents, WorkerPoolOptions, WorkerInitializationRenderOptions } from "@pierre/diffs/react";
import { useFileTree, FileTree, useFileTreeSelection } from "@pierre/trees/react";
import { GitBranch, X, Send, Pencil, RefreshCw } from "lucide-react";
import { themeToTreeStyles, type GitStatusEntry } from "@pierre/trees";
import { cn } from "./lib/utils";
import { pierreFileCacheKey } from "./lib/file-cache-key";
import { createLogger } from "./lib/create-logger";
import { useDiffSessionController, type RefreshButtonState } from "./lib/diff-session-controller";
import { Button } from "@ui/button";
import { Separator } from "@ui/separator";
import { Switch } from "./components/ui/switch";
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

const HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: { dark: "pierre-dark", light: "pierre-light" },
  langs: ["typescript", "tsx", "javascript", "jsx", "css", "json", "markdown", "python", "sh", "yaml", "html"],
};

// ── Tree theme (graphite, see shared/ui/theme-tokens.css) ────────────────────────────────────────

const TREE_THEME = themeToTreeStyles({
  type: "dark",
  bg: "#232529",
  fg: "#e6edf3",
  colors: {
    "list.activeSelectionBackground": "#1f6feb33",
    "list.activeSelectionForeground": "#e6edf3",
    "list.hoverBackground": "#1f6feb1a",
    "sideBar.background": "#151619",
    "sideBar.foreground": "#e6edf3",
    "sideBarSectionHeader.background": "#151619",
    "gitDecoration.modifiedResourceForeground": "#d29922",
    "gitDecoration.addedResourceForeground": "#3fb950",
    "gitDecoration.deletedResourceForeground": "#f85149",
    "gitDecoration.untrackedResourceForeground": "#3fb950",
    "gitDecoration.renamedResourceForeground": "#d29922",
    "gitDecoration.ignoredResourceForeground": "#484f58",
    "input.background": "#232529",
    "input.border": "#3a3d43",
    "input.foreground": "#e6edf3",
    "focusBorder": "#1f6feb",
  },
});

export interface PreparedDiffFile {
  key: string;
  path: string;
  area?: "staged" | "unstaged";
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
    if (c.resolved) continue;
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

  // Presentation-only diff viewer preferences
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("split");
  const [diffIndicators, setDiffIndicators] = useState<"bars" | "classic" | "none">("bars");
  const [lineDiffType, setLineDiffType] = useState<"word-alt" | "word" | "char" | "none">("word-alt");
  const [disableBackground, setDisableBackground] = useState(false);
  const [overflow, setOverflow] = useState<"scroll" | "wrap">("scroll");
  const [disableLineNumbers, setDisableLineNumbers] = useState(false);
  const [hunkSeparators, setHunkSeparators] = useState<"line-info" | "line-info-basic" | "metadata" | "simple">("line-info");
  const [fontSize, setFontSize] = useState(13);
  const [theme, setTheme] = useState<string>("pierre-dark");
  const [copiedAttachCmd, setCopiedAttachCmd] = useState(false);
  const copiedAttachTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopiedAttachCmd(false);
    if (copiedAttachTimerRef.current) {
      clearTimeout(copiedAttachTimerRef.current);
      copiedAttachTimerRef.current = null;
    }
    return () => {
      if (copiedAttachTimerRef.current) {
        clearTimeout(copiedAttachTimerRef.current);
        copiedAttachTimerRef.current = null;
      }
    };
  }, [activeSession?.sessionId, activeSession?.remoteAttachCommand]);

  const handleCopyAttachCmd = useCallback(() => {
    const cmd = activeSession?.remoteAttachCommand;
    if (!cmd) return;
    navigator.clipboard?.writeText(cmd).then(() => {
      setCopiedAttachCmd(true);
      if (copiedAttachTimerRef.current) clearTimeout(copiedAttachTimerRef.current);
      copiedAttachTimerRef.current = setTimeout(() => {
        setCopiedAttachCmd(false);
        copiedAttachTimerRef.current = null;
      }, 1500);
    }).catch(() => {});
  }, [activeSession?.remoteAttachCommand]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const explorer = useExplorerWidth(280, 180, 600);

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
    const el = scrollRef.current.querySelector(`[data-diff-file="${CSS.escape(newPath)}"]`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selectedPaths]);

  const sessionOptions = useMemo(
    () =>
      sessions
        .map((session) => ({
          session,
          label: [
            `${formatSessionRepoLabel(session)}${session.branch ? ` (${session.branch})` : ""}`,
            // A session is often named after its repo.
            session.peerName === session.repo ? "" : session.peerName,
          ].filter(Boolean).join(" · "),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [sessions],
  );

  const empty = diffData.files.length === 0;
  const hasOpenForm = openForms.length > 0;
  const preparedFiles = useMemo(() => prepareDiffFiles(diffData.files), [diffData.files]);
  const commentsByFile = useMemo(() => groupCommentsByFile(comments), [comments]);
  const openFormsByFile = useMemo(() => groupOpenFormsByFile(openForms), [openForms]);
  const handleAvailableEditComment = useCallback(
    (index: number) => controller.editComment(index, { inPlace: false }),
    [controller],
  );
  const handleUnavailableEditComment = useCallback(
    (index: number) => controller.editComment(index, { inPlace: true }),
    [controller],
  );
  const activeSandbox = activeWorktree
    ? (activeWorktree.sandbox === "podman" ? activeWorktree : null)
    : (activeSession?.sandbox === "podman" ? activeSession : null);

  // ── Render ────────────────────────────────────────────────────────

  return (
    <WorkerPoolContextProvider poolOptions={WORKER_POOL_OPTIONS} highlighterOptions={HIGHLIGHTER_OPTIONS}>
    <div className="flex h-screen w-full min-w-0 flex-col overflow-x-hidden overflow-y-auto bg-background text-foreground">
      {/* ── Header ─────────────────────────────────────────────── */}
      <header className="w-full min-w-0 flex-shrink-0 border-b border-border">
        <div className="flex w-full min-w-0 items-center justify-between gap-2 px-4 h-11 bg-card">
          <div className="flex min-w-0 items-center gap-3 h-full">
            {sessions.length > (activeSession ? 1 : 0) ? (
              <select
                aria-label="Select Pi session"
                data-pidiff-session-picker="true"
                value={activeSession?.sessionId ?? ""}
                onChange={(e) => {
                  const next = sessions.find((s) => s.sessionId === e.target.value);
                  if (!next) return;
                  controller.switchSession(next);
                  // A reload stays on the chosen session.
                  window.history?.replaceState(null, "", `?session=${encodeURIComponent(next.sessionId)}`);
                }}
                className="h-7 max-w-[16rem] rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground outline-none"
              >
                {!activeSession && <option value="" disabled>Session ended. Choose another one</option>}
                {sessionOptions.map(({ session: s, label }) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {label}
                  </option>
                ))}
              </select>
            ) : activeSession ? (
              <span className="text-xs font-medium text-foreground">{formatSessionRepoLabel(activeSession)}</span>
            ) : (
              <span className="text-xs text-muted-foreground">Waiting for session...</span>
            )}
            {activeSession?.remote === true && (
              <span
                data-pidiff-remote="true"
                data-pidiff-machine={activeSession.machine ?? ""}
                className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400"
                title={activeSession.machine ? `Remote machine: ${activeSession.machine}` : "Remote session"}
              >
                {activeSession.machine ? `remote · ${activeSession.machine}` : "remote"}
              </span>
            )}
            {activeSession?.remote === true && activeSession.remoteAttachCommand && (
              <button
                type="button"
                data-pidiff-remote-attach={activeSession.remoteAttachCommand}
                title={activeSession.remoteAttachCommand}
                onClick={handleCopyAttachCmd}
                className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300 transition-colors cursor-pointer"
              >
                {copiedAttachCmd ? "Copied" : "Copy SSH"}
              </button>
            )}
            {activeSession && (
              <div className="flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="text-xs text-muted-foreground">{activeWorktree?.branch || diffData.branch || activeSession.branch}</span>
              </div>
            )}
            {activeSandbox && (
              <span
                data-pidiff-sandbox="podman"
                className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground"
                title={
                  activeSandbox.containerName
                    ? `Podman sandbox: ${activeSandbox.containerName}`
                    : "Podman sandbox workspace"
                }
              >
                🐳 {activeSandbox.peerName || activeSandbox.containerName || "podman"}
              </span>
            )}
            <Separator orientation="vertical" className="h-5" />
            <div className="flex items-center gap-1">
              <Button variant={mode === "branch" ? "secondary" : "ghost"} size="sm"
                className="h-7 px-3 text-xs" onClick={() => controller.switchMode("branch")}>Branch</Button>
              <Button variant={mode === "commits" ? "secondary" : "ghost"} size="sm"
                className="h-7 px-3 text-xs" onClick={() => controller.switchMode("commits")}>Commits</Button>
            </div>
            {mode === "commits" && diffData.fromRef && diffData.toRef && (
              <span className="text-[10px] font-mono text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                {diffData.fromRef.slice(0, 7)}..{diffData.toRef.slice(0, 7)}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex rounded-md border border-border overflow-hidden">
              <Button variant={diffStyle === "split" ? "secondary" : "ghost"} size="sm"
                className="h-6 px-2.5 text-[11px] rounded-none border-0" onClick={() => setDiffStyle("split")}>Split</Button>
              <Separator orientation="vertical" className="h-4" />
              <Button variant={diffStyle === "unified" ? "secondary" : "ghost"} size="sm"
                className="h-6 px-2.5 text-[11px] rounded-none border-0" onClick={() => setDiffStyle("unified")}>Unified</Button>
            </div>
            {!connected && <span className="text-[10px] text-red-400">● disconnected</span>}
            {activeSession && (
              <RefreshButton
                slot="header"
                button={refreshButton}
                onRefresh={controller.refresh}
                className="h-7 px-2.5 text-[11px] rounded-md border border-border"
              />
            )}
            {comments.length > 0 && (
              <Button size="sm" className="h-7 gap-1.5 bg-green-600 hover:bg-green-500 text-white text-[11px]" onClick={controller.publishReview}>
                <Send className="h-3 w-3" /> Publish ({comments.length})
              </Button>
            )}
          </div>
        </div>

        {/* Settings toolbar */}
        <div className="flex items-center gap-3 px-4 py-1.5 bg-background/50 border-t border-border flex-wrap">
          <div className="flex items-center rounded-md border border-border overflow-hidden">
            {(["bars", "classic", "none"] as const).map(v => (
              <button key={v} onClick={() => setDiffIndicators(v)}
                className={cn("h-6 px-2 text-[10px] capitalize", diffIndicators === v ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")}>
                {v.charAt(0).toUpperCase() + v.slice(1)}
              </button>
            ))}
          </div>

          <select value={lineDiffType} onChange={e => setLineDiffType(e.target.value as any)}
            className="h-6 bg-card border border-border rounded-md px-1.5 text-[10px] text-foreground outline-none">
            {(["word-alt", "word", "char", "none"] as const).map(v => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>

          <select value={hunkSeparators} onChange={e => setHunkSeparators(e.target.value as any)}
            className="h-6 bg-card border border-border rounded-md px-1.5 text-[10px] text-foreground outline-none">
            {(["line-info", "line-info-basic", "metadata", "simple"] as const).map(v => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>

          <select value={theme} onChange={e => setTheme(e.target.value)}
            className="h-6 bg-card border border-border rounded-md px-1.5 text-[10px] text-foreground outline-none">
            <optgroup label="Pierre">
              <option value="pierre-dark">pierre-dark</option>
              <option value="pierre-light">pierre-light</option>
            </optgroup>
            <optgroup label="GitHub">
              <option value="github-dark">github-dark</option>
              <option value="github-dark-default">github-dark-default</option>
              <option value="github-dark-dimmed">github-dark-dimmed</option>
              <option value="github-light">github-light</option>
              <option value="github-light-default">github-light-default</option>
            </optgroup>
            <optgroup label="Popular">
              <option value="dracula">dracula</option>
              <option value="dracula-soft">dracula-soft</option>
              <option value="monokai">monokai</option>
              <option value="nord">nord</option>
              <option value="one-dark-pro">one-dark-pro</option>
              <option value="tokyo-night">tokyo-night</option>
              <option value="night-owl">night-owl</option>
              <option value="vitesse-dark">vitesse-dark</option>
              <option value="vitesse-light">vitesse-light</option>
              <option value="poimandres">poimandres</option>
              <option value="rose-pine">rose-pine</option>
              <option value="rose-pine-moon">rose-pine-moon</option>
              <option value="catppuccin-mocha">catppuccin-mocha</option>
              <option value="catppuccin-frappe">catppuccin-frappe</option>
              <option value="solarized-dark">solarized-dark</option>
              <option value="solarized-light">solarized-light</option>
              <option value="min-dark">min-dark</option>
              <option value="min-light">min-light</option>
              <option value="synthwave-84">synthwave-84</option>
              <option value="houston">houston</option>
              <option value="vesper">vesper</option>
            </optgroup>
            <optgroup label="Material">
              <option value="material-theme">material-theme</option>
              <option value="material-theme-darker">material-theme-darker</option>
              <option value="material-theme-ocean">material-theme-ocean</option>
              <option value="material-theme-palenight">material-theme-palenight</option>
            </optgroup>
          </select>

          <select value={fontSize} onChange={e => setFontSize(Number(e.target.value))}
            className="h-6 bg-card border border-border rounded-md px-1.5 text-[10px] text-foreground outline-none">
            {[11, 12, 13, 14, 15, 16].map(v => (
              <option key={v} value={v}>{v}px</option>
            ))}
          </select>

          <Separator orientation="vertical" className="h-4" />

          <label className="flex items-center gap-1.5 text-[10px] text-foreground cursor-pointer">
            <Switch checked={!disableBackground} onCheckedChange={c => setDisableBackground(!c)} />
            Backgrounds
          </label>
          <label className="flex items-center gap-1.5 text-[10px] text-foreground cursor-pointer">
            <Switch checked={overflow === "wrap"} onCheckedChange={c => setOverflow(c ? "wrap" : "scroll")} />
            Wrapping
          </label>
          <label className="flex items-center gap-1.5 text-[10px] text-foreground cursor-pointer">
            <Switch checked={!disableLineNumbers} onCheckedChange={c => setDisableLineNumbers(!c)} />
            Line Numbers
          </label>
        </div>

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

        {/* Workspace tabs — each branch/worktree/Podman sandbox is a tab. */}
        {activeSession && (() => {
          const tabs: Worktree[] = activeSession.worktrees && activeSession.worktrees.length > 0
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
          return (
            <div className="flex w-full min-w-0 items-center gap-1 px-4 py-1 bg-card border-t border-border overflow-x-auto">
              {tabs.map(wt => {
                const isActive = activeWorktree ? activeWorktree.path === wt.path : wt.isMain;
                const isStale = staleWorktrees.has(wt.path);
                const isPodman = wt.sandbox === "podman";
                return (
                  <button key={wt.path} onClick={() => controller.switchWorktree(wt)}
                    title={isPodman ? `Podman sandbox: ${wt.containerName || wt.peerName || wt.path}` : wt.path}
                    data-pidiff-sandbox-tab={isPodman ? "podman" : undefined}
                    className={cn(
                      "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs whitespace-nowrap transition-colors",
                      isActive ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground hover:bg-secondary/50",
                    )}>
                    {isPodman ? <span aria-hidden="true">🐳</span> : <GitBranch className="h-3 w-3" />}
                    {formatWorktreeLabel(wt)}
                    {wt.isMain && !isPodman && tabs.length > 1 && <span className="text-[9px] text-muted-foreground">(root)</span>}
                    {isStale && !isActive && <span className="h-2 w-2 rounded-full bg-amber-400 flex-shrink-0" />}
                  </button>
                );
              })}
            </div>
          );
        })()}
      </header>

      {/* Stale banner */}
      {stale && (
        <div className="flex items-center justify-between px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/20">
          <span className="text-xs text-amber-400">Files have changed since this diff was loaded</span>
          <RefreshButton
            slot="banner"
            button={refreshButton}
            onRefresh={controller.refresh}
            className="h-6 px-2 text-[11px] rounded-md border border-amber-500/30 text-amber-400"
          />
        </div>
      )}

      {/* ── Body ────────────────────────────────────────────────── */}
      {!activeSession ? (
        <div className="flex flex-1 items-center justify-center">
          <span className="text-sm text-muted-foreground">{sessions.length === 0 ? "Waiting for pi sessions…" : "Select a session"}</span>
        </div>
      ) : loading ? (
        <div className="flex flex-1 items-center justify-center">
          <div className="flex flex-col items-center gap-2">
            <div className="h-5 w-5 border-2 border-muted-foreground border-t-transparent rounded-full animate-spin" />
            <span className="text-sm text-muted-foreground">Loading…</span>
          </div>
        </div>
      ) : empty ? (
        <div className="flex flex-1 items-center justify-center">
          <span className="text-sm text-muted-foreground">
            {mode === "commits" && !diffData.fromRef ? "Select two commits to compare" : "No changes"}
          </span>
        </div>
      ) : (
        <div className="flex flex-1 overflow-hidden">
          {/* ── File tree panel ─────────────────────────────────── */}
          <aside className="flex flex-shrink-0 flex-col overflow-hidden" style={{ width: explorer.width }}>
            <div className="flex-1 overflow-hidden p-2">
              <FileTree
                className="dark min-h-0 flex-1 overflow-auto rounded-lg py-3 border border-neutral-200 dark:border-neutral-800"
                model={model}
                style={{ ...TREE_THEME as React.CSSProperties, height: "100%", colorScheme: "dark", "--trees-search-bg-override": "#151619" } as React.CSSProperties}
              />
            </div>

            {comments.length > 0 && (
              <div className="border-t border-border bg-card">
                <div className="px-3 py-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider flex items-center justify-between">
                  <span>Pending ({comments.length})</span>
                  <Button size="sm" variant="ghost" className="h-5 text-[10px] text-green-400 hover:text-green-300 px-1.5"
                    onClick={controller.publishReview}>Publish</Button>
                </div>
                <div className="max-h-[200px] overflow-y-auto divide-y divide-border">
                  {comments.map((c, i) => (
                    <div key={i} className="flex items-start gap-1.5 px-3 py-1.5 text-[11px] group">
                      <div className="flex-1 min-w-0 cursor-pointer" onClick={() => controller.editComment(i)}>
                        <div className="text-muted-foreground font-mono text-[10px]">{c.file.split("/").pop()}:{c.line}</div>
                        <div className="text-foreground truncate">{c.body}</div>
                      </div>
                      <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                        <button onClick={() => controller.editComment(i)} className="text-muted-foreground hover:text-foreground p-0.5">
                          <Pencil className="h-2.5 w-2.5" />
                        </button>
                        <button onClick={() => controller.deleteComment(i)} className="text-muted-foreground hover:text-red-400 p-0.5">
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </aside>

          {/* Resize handle (from @pierre/trees TreeApp pattern) */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize explorer"
            onPointerDown={explorer.onPointerDown}
            onPointerMove={explorer.onPointerMove}
            onPointerUp={explorer.onPointerUp}
            onPointerCancel={explorer.onPointerUp}
            className="relative block w-px shrink-0 cursor-col-resize bg-white/0 after:absolute after:inset-y-0 after:-left-1 after:w-2 after:content-['']" />

          {/* ── Diff panes ─────────────────────────────────────── */}
          <main ref={scrollRef} className="flex-1 overflow-y-auto">
            <div className="p-4 space-y-4">
              {preparedFiles.map(file => (
                file.contentUnavailable ? (
                  <UnavailableFileCard
                    key={file.key}
                    file={file}
                    comments={commentsByFile.get(file.path) ?? EMPTY_FILE_COMMENTS}
                    editingCommentIndex={editingCommentIndex}
                    editingCommentDraft={editingCommentDraft}
                    onEditComment={handleUnavailableEditComment}
                    onChangeEditingDraft={controller.setEditingCommentDraft}
                    onSaveEditedComment={controller.saveEditedComment}
                    onCancelEditComment={controller.cancelEditComment}
                    onDeleteComment={controller.deleteComment}
                    onResolveComment={controller.resolveComment}
                    onReplyComment={controller.replyToComment}
                  />
                ) : (
                <FileBlock key={file.key}
                  oldFile={file.oldFile}
                  newFile={file.newFile}
                  path={file.path}
                  diffStyle={diffStyle}
                  diffIndicators={diffIndicators}
                  lineDiffType={lineDiffType}
                  disableBackground={disableBackground}
                  overflow={overflow}
                  disableLineNumbers={disableLineNumbers}
                  hunkSeparators={hunkSeparators}
                  fontSize={fontSize}
                  theme={theme}
                  area={file.area}
                  comments={commentsByFile.get(file.path) ?? EMPTY_FILE_COMMENTS}
                  openForms={openFormsByFile.get(file.path) ?? EMPTY_FILE_FORMS}
                  hasOpenForm={hasOpenForm}
                  onAddCommentForm={controller.addCommentForm}
                  onSubmitComment={controller.submitComment}
                  onCancelCommentForm={controller.cancelCommentForm}
                  onEditComment={handleAvailableEditComment}
                  onDeleteComment={controller.deleteComment}
                  onResolveComment={controller.resolveComment}
                  onReplyComment={controller.replyToComment} />
                )
              ))}
            </div>
          </main>
        </div>
      )}
    </div>
    </WorkerPoolContextProvider>
  );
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
  return (
    <div
      data-diff-file={file.path}
      data-pidiff-unavailable={file.unavailableReason || "unavailable"}
      className="overflow-hidden rounded-lg border border-neutral-800 bg-card"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-border text-xs font-mono text-foreground">
        <span>{file.path}</span>
        {file.area && (
          <span className={cn(
            "rounded px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider",
            file.area === "staged" ? "bg-green-500/15 text-green-400" : "bg-yellow-500/15 text-yellow-400",
          )}>
            {file.area}
          </span>
        )}
      </div>
      <div className="px-4 py-3 text-xs text-muted-foreground">
        {file.unavailableReason === "oversized"
          ? "Working-tree diff preview unavailable (file exceeds 10 MiB limit)."
          : file.unavailableReason === "symlink"
            ? "Working-tree diff preview unavailable (symlink target not followed)."
            : "Working-tree diff preview unavailable (non-regular file or submodule)."}
      </div>
      {comments.length > 0 && (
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
  return (
    <div data-pidiff-unavailable-edit-form="true" className="max-w-[95%] sm:max-w-[70%] m-5">
      <div className="bg-card rounded-lg border p-5 shadow-sm">
        <textarea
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
      className="flex w-full min-w-0 items-end gap-2 px-4 py-2.5 bg-background/50 border-t border-border"
    >
      {commits === null ? (
        <span className="text-xs text-muted-foreground animate-pulse py-1">Loading commits…</span>
      ) : commits.length === 0 ? (
        <span className="text-xs text-muted-foreground py-1">No commits on this branch</span>
      ) : (<>
        <CommitSelect label="Base (older)" value={commitFrom} onChange={onChangeFrom} commits={commits} />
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
        <CommitSelect label="Head (newer)" value={commitTo} onChange={onChangeTo} commits={commits} />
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
    <div className="flex-1 min-w-0">
      <label className="block text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1 truncate">{label}</label>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className="block w-full min-w-0 max-w-full truncate bg-card border border-border rounded-md px-2.5 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
      >
        <option value="">Select commit…</option>
        {commits.map(c => <option key={c.hash} value={c.hash}>{c.short} — {c.subject.slice(0, 80)}</option>)}
      </select>
    </div>
  );
}

// ── useExplorerWidth (from @pierre/trees TreeApp) ───────────────────

function useExplorerWidth(initial: number, min: number, max: number) {
  const clamp = useCallback(
    (value: number) => Math.max(min, Math.min(max, value)),
    [max, min],
  );
  const [width, setWidth] = useState(() => clamp(initial));
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragStateRef.current = { startWidth: width, startX: event.clientX };
    },
    [width],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const dragState = dragStateRef.current;
      if (dragState == null) return;
      const delta = event.clientX - dragState.startX;
      setWidth(clamp(dragState.startWidth + delta));
    },
    [clamp],
  );

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current == null) return;
    dragStateRef.current = null;
    const handle = event.currentTarget;
    if (handle.hasPointerCapture(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId);
    }
  }, []);

  return { onPointerDown, onPointerMove, onPointerUp: endDrag, width };
}

// ── FileBlock ───────────────────────────────────────────────────────

export const FileBlock = memo(function FileBlock({ oldFile, newFile, path, diffStyle, diffIndicators, lineDiffType, disableBackground, overflow, disableLineNumbers, hunkSeparators, fontSize, theme, area, comments, openForms, hasOpenForm, onAddCommentForm, onSubmitComment, onCancelCommentForm, onEditComment, onDeleteComment, onResolveComment, onReplyComment }: {
  oldFile: FileContents;
  newFile: FileContents;
  path: string;
  diffStyle: "unified" | "split";
  diffIndicators: "bars" | "classic" | "none";
  lineDiffType: "word-alt" | "word" | "char" | "none";
  disableBackground: boolean;
  overflow: "scroll" | "wrap";
  disableLineNumbers: boolean;
  hunkSeparators: "line-info" | "line-info-basic" | "metadata" | "simple";
  fontSize: number;
  theme: string;
  area?: "staged" | "unstaged";
  comments: readonly IndexedFileComment[];
  openForms: readonly OpenCommentForm[];
  hasOpenForm: boolean;
  onAddCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  onSubmitComment: (file: string, side: "deletions" | "additions", lineNumber: number, body: string) => void;
  onCancelCommentForm: (file: string, side: "deletions" | "additions", lineNumber: number) => void;
  onEditComment: (index: number) => void;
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
      if (!comment.resolved) {
        annotations.push({
          side: "additions" as const,
          lineNumber: comment.line,
          metadata: { type: "thread" as const, comment, globalIndex },
        });
      }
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

  const options = useMemo(() => ({
    theme: theme as any,
    themeType: "dark" as const,
    diffStyle,
    diffIndicators,
    lineDiffType,
    disableBackground,
    overflow,
    disableLineNumbers,
    hunkSeparators,
    expandUnchanged: false,
    collapsed,
    enableLineSelection: !hasOpenForm,
    enableGutterUtility: !hasOpenForm,
    onLineSelectionEnd: handleLineSelectionEnd,
    onGutterUtilityClick: handleLineSelectionEnd,
  }), [diffStyle, diffIndicators, lineDiffType, disableBackground, overflow, disableLineNumbers, hunkSeparators, collapsed, theme, hasOpenForm, handleLineSelectionEnd]);

  const style = useMemo(() => ({ fontSize }), [fontSize]);
  const toggleCollapsed = useCallback(() => setCollapsed(c => !c), []);

  const renderHeaderMetadata = useCallback(() => (
    <div className="ml-auto flex items-center gap-2 pr-2">
      {area && (
        <span className={cn(
          "rounded px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider",
          area === "staged" ? "bg-green-500/15 text-green-400" : "bg-yellow-500/15 text-yellow-400",
        )}>
          {area}
        </span>
      )}
      <button onClick={toggleCollapsed}
        className="cursor-pointer px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground">
        {collapsed ? "Expand" : "Collapse"}
      </button>
    </div>
  ), [area, collapsed, toggleCollapsed]);

  const renderAnnotation = useCallback((annotation: any) => {
    const meta = annotation?.metadata;
    if (!meta) return null;

    if (meta.type === "form") {
      return <InlineCommentForm
        file={meta.file} side={meta.side} lineNumber={meta.lineNumber}
        onSubmit={onSubmitComment} onCancel={onCancelCommentForm} />;
    }

    if (meta.type === "thread") {
      return <InlineComment comment={meta.comment} globalIndex={meta.globalIndex}
        onEdit={onEditComment} onDelete={onDeleteComment} onResolve={onResolveComment} onReply={onReplyComment} />;
    }

    return null;
  }, [onSubmitComment, onCancelCommentForm, onEditComment, onDeleteComment, onResolveComment, onReplyComment]);

  return (
    <div data-diff-file={path} className="overflow-hidden rounded-lg border border-neutral-800">
      <MultiFileDiff
        oldFile={oldFile}
        newFile={newFile}
        options={options}
        style={style}
        selectedLines={selectedRange}
        lineAnnotations={lineAnnotations}
        renderHeaderMetadata={renderHeaderMetadata}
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
          <div className="bg-card rounded-lg border p-5 shadow-sm">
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
      <div className="bg-card rounded-lg border p-5 shadow-sm">
        <div className="flex gap-2">
          <div className="relative -mt-0.5 flex-shrink-0">
            <div className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-500 text-xs font-bold text-white">Y</div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="font-semibold text-foreground">You</span>
              <span className="text-sm text-muted-foreground">now</span>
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
                    <span className="text-sm text-muted-foreground">{reply.timestamp || ""}</span>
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
