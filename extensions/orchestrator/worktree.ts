/**
 * /worktree command — interactive zero-arg worktree TUI overlay.
 * Built on openListDetailOverlay / OverlayScrollDetail.
 */

import { lstatSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { hyperlink, isKeyRelease, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { hasInteractiveTui, isBrowserDispatch, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger, type Logger } from "../shared/logger.js";
import { TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import {
  countLinkedWorktrees,
  invalidateWorktreeCache,
  listWorktreesCheckedAsync,
  normalizePathForMatch,
  runGitAsync,
  type GitAsyncRunner,
  type OpenPr,
} from "./git-helpers.js";
import {
  DEFAULT_NOTICE_MS,
  InOverlayChoiceView,
  InOverlayConfirmView,
  OVERLAY_OPTS,
  OverlayListDashboard,
  OverlayScrollDetail,
  bulkResultMessage,
  matchesOverlayKey,
  openListDetailOverlay,
  selectionIndexFor,
  type OverlayListSpec,
  type OverlayNotice,
  type OverlayNoticeLevel,
  type OverlayNotify,
  type OverlayRowParts,
  type OverlaySelection,
  type OverlayStackComponent,
  type OverlayViewContext,
} from "./overlay-dashboard.js";
import {
  attachPeersToWorktrees,
  canRemoveWorktree,
  classifyGhostWorktreeDir,
  copyTextToClipboard,
  displayWorktreePath,
  fetchOpenPrsByBranchAsync,
  formatDirtyText,
  formatPruneResult,
  formatWorktreeLabel,
  formatWorktreeTable,
  formatWorktreeTags,
  inspectLiveComsPeers,
  isGitForceRemoveError,
  type GhostPruneResult,
  type PeerInspectionResult,
  type WorktreePeerInfo,
  type WorktreeView,
} from "./worktree-helpers.js";

const log = createLogger("worktree");

const MAX_STATUS_LINES = 60;

export interface WorktreeDeps {
  runGitAsync?: GitAsyncRunner;
  readLivePeers?: (cwd: string) => WorktreePeerInfo[] | Promise<WorktreePeerInfo[]>;
  inspectLivePeers?: (cwd: string, opts?: { strict?: boolean }) => PeerInspectionResult | Promise<PeerInspectionResult>;
  fetchOpenPrs?: (cwd: string, opts?: { forceRefresh?: boolean }) => Promise<Map<string, OpenPr>>;
  copyToClipboard?: (text: string) => Promise<{ ok: boolean; method?: string; error?: string }>;
  openOverlay?: typeof openListDetailOverlay;
  onWorktreesChanged?: () => void;
  logger?: Logger;
}

function safeNotify(
  ctx: ExtensionCommandContext,
  msg: string,
  level: "info" | "warning" | "error",
): void {
  if (!isLiveExtensionCtx(ctx)) return;
  try {
    ctx.ui.notify(msg, level);
  } catch (e: any) {
    log.debug("worktree_notify_failed", { error: e?.message || String(e) });
  }
}

function emitOutput(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  text: string,
  level: "info" | "warning" | "error" = "info",
): void {
  if (ctx?.hasUI) {
    safeNotify(ctx, text, level);
    return;
  }
  try {
    pi.sendMessage({ customType: "worktree", content: text, display: true }, { triggerTurn: false });
  } catch {
    try { ctx?.ui?.notify?.(text, level); } catch {}
  }
}

export interface CheckedWorktreeViewsResult {
  ok: boolean;
  views: WorktreeView[];
  error?: string;
}

/**
 * Load worktrees with dirty counts, matched live COMS peers, and open GitHub PRs,
 * preserving git listing errors (`ok: false`) distinctly from non-git directories (`ok: true, views: []`).
 */
export async function loadWorktreeViewsChecked(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "fetchOpenPrs"> = {},
  forceRefresh = true,
  opts: { includePrs?: boolean; forceRefreshPrs?: boolean; strictPeers?: boolean } = {},
): Promise<CheckedWorktreeViewsResult> {
  const includePrs = opts.includePrs ?? true;
  const prFetcher =
    deps.fetchOpenPrs ??
    ((dir, o) => fetchOpenPrsByBranchAsync(dir, { forceRefresh: o?.forceRefresh }));

  const [listed, prsByBranch] = await Promise.all([
    listWorktreesCheckedAsync(cwd, {
      includeDirty: true,
      forceRefresh,
      runGitAsync: deps.runGitAsync,
    }),
    includePrs
      ? prFetcher(cwd, { forceRefresh: opts.forceRefreshPrs }).catch((e: any) => {
          log.debug("open_prs_load_failed", { cwd, error: e?.message || String(e) });
          return new Map<string, OpenPr>();
        })
      : Promise.resolve(new Map<string, OpenPr>()),
  ]);
  if (!listed.ok) {
    return { ok: false, views: [], error: listed.error };
  }
  const peerInspection: PeerInspectionResult = deps.inspectLivePeers
    ? await deps.inspectLivePeers(cwd, { strict: opts.strictPeers })
    : deps.readLivePeers
      ? { peers: await deps.readLivePeers(cwd), verified: true }
      : await inspectLiveComsPeers(cwd, { strict: opts.strictPeers });
  const unverifiedReason = peerInspection.verified
    ? undefined
    : (peerInspection.error || "COMS registry unreadable");
  return {
    ok: true,
    views: attachPeersToWorktrees(listed.entries, peerInspection.peers, prsByBranch, unverifiedReason),
  };
}

/** Load worktrees with dirty counts, matched live COMS peers, and open GitHub PRs. */
export async function loadWorktreeViews(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "fetchOpenPrs"> = {},
  forceRefresh = true,
  opts: { includePrs?: boolean; forceRefreshPrs?: boolean; strictPeers?: boolean } = {},
): Promise<WorktreeView[]> {
  const res = await loadWorktreeViewsChecked(cwd, deps, forceRefresh, opts);
  return res.views;
}

async function loadWorktreeViewsOrThrow(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "fetchOpenPrs"> = {},
  opts: { forceRefreshPrs?: boolean; strictPeers?: boolean } = {},
): Promise<WorktreeView[]> {
  const checked = await loadWorktreeViewsChecked(cwd, deps, true, opts);
  if (!checked.ok) {
    throw new Error(checked.error || "Failed to list worktrees");
  }
  return checked.views;
}

export interface WorktreeDetailInfo {
  headSubject: string;
  statusLines: string[];
  statusOk?: boolean;
  statusError?: string;
}

/** Load HEAD commit subject and `git status --short` lines for the detail view. */
export async function loadWorktreeDetail(
  wt: WorktreeView,
  runner: GitAsyncRunner = runGitAsync,
): Promise<WorktreeDetailInfo> {
  if (wt.prunable || wt.bare) {
    return { headSubject: "", statusLines: [], statusOk: true };
  }
  const [logRes, statusRes] = await Promise.all([
    runner(["log", "-1", "--format=%s"], wt.path),
    runner(["status", "--short"], wt.path),
  ]);
  const headSubject = logRes.code === 0 ? logRes.stdout.trim() : "";
  if (statusRes.code !== 0) {
    const statusError = (statusRes.stderr || statusRes.stdout || "git status failed").trim();
    log.debug("worktree_detail_status_failed", { path: wt.path, code: statusRes.code, error: statusError });
    return { headSubject, statusLines: [], statusOk: false, statusError };
  }
  const statusLines = statusRes.stdout
    ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];
  return { headSubject, statusLines, statusOk: true };
}

/** Build themed row parts for `openListDetailOverlay`. */
export function buildWorktreeRowParts(
  wt: WorktreeView,
  cwd: string,
  theme: Theme,
): OverlayRowParts {
  const isDirty = (wt.dirty?.total ?? 0) > 0;
  const glyph = wt.prunable
    ? theme.fg("error", "◌")
    : wt.bare
      ? theme.fg("dim", "○")
      : isDirty
        ? theme.fg("warning", "●")
        : theme.fg("success", "●");

  const title = formatWorktreeLabel(wt);
  const tagTokens = formatWorktreeTags(wt).map((tag) => {
    if (tag === "[current]") return theme.fg("accent", tag);
    if (tag === "[locked]") return theme.fg("warning", tag);
    if (tag === "[prunable]") return theme.fg("error", tag);
    return theme.fg("dim", tag);
  });
  const idLabel = tagTokens.join(" ");

  const dirtyText = formatDirtyText(wt);
  const dirtyPart =
    dirtyText === "clean"
      ? theme.fg("success", "clean")
      : dirtyText === "prunable"
        ? theme.fg("error", "prunable")
        : dirtyText === "bare" || dirtyText === "unknown"
          ? theme.fg("dim", dirtyText)
          : theme.fg("warning", dirtyText);

  const rightParts: string[] = [];
  if (wt.pr) {
    rightParts.push(theme.fg("accent", hyperlink(`#${wt.pr.number}`, wt.pr.url)));
  }
  rightParts.push(dirtyPart);
  if (wt.peers.length > 0) {
    const peerLabel =
      wt.peers.length === 1
        ? `📡 ${wt.peers[0].name}`
        : `📡 ${wt.peers[0].name} +${wt.peers.length - 1}`;
    rightParts.push(theme.fg("accent", peerLabel));
  }
  rightParts.push(theme.fg("dim", displayWorktreePath(wt.path, cwd)));

  return { glyph, title, idLabel, rightParts };
}

/** Build detail body lines for a single worktree. */
export function buildWorktreeDetailLines(
  wt: WorktreeView,
  detail: WorktreeDetailInfo,
  theme: Theme,
): string[] {
  const lines: string[] = [];
  const kv = (label: string, value: string) =>
    `${theme.fg("muted", label.padEnd(11))} ${value}`;

  lines.push(kv("Path", wt.path));
  lines.push(kv("Branch", formatWorktreeLabel(wt)));
  if (wt.pr) {
    const prNum = theme.fg("accent", hyperlink(`#${wt.pr.number}`, wt.pr.url));
    const prUrl = theme.fg("dim", hyperlink(wt.pr.url, wt.pr.url));
    lines.push(kv("PR", `${prNum} — ${prUrl}`));
  }
  const shortSha = wt.head ? wt.head.slice(0, 10) : "(none)";
  const headText = detail.headSubject ? `${shortSha} — ${detail.headSubject}` : shortSha;
  lines.push(kv("HEAD", headText));

  const flags = formatWorktreeTags(wt);
  if (flags.length > 0) {
    const extra: string[] = [];
    if (wt.lockedReason) extra.push(`locked: ${wt.lockedReason}`);
    if (wt.prunableReason) extra.push(`prunable: ${wt.prunableReason}`);
    const flagStr = extra.length > 0 ? `${flags.join(" ")} (${extra.join("; ")})` : flags.join(" ");
    lines.push(kv("Flags", flagStr));
  }

  if (wt.peers.length > 0) {
    const peerDesc = wt.peers
      .map((p) => {
        const state = p.busy ? "busy" : "idle";
        const pid = p.pid ? `, pid:${p.pid}` : "";
        const purpose = p.purpose ? ` — ${p.purpose}` : "";
        return `${p.name} (${state}${pid})${purpose}`;
      })
      .join("; ");
    lines.push(kv("COMS peer", theme.fg("accent", peerDesc)));
  } else {
    lines.push(kv("COMS peer", theme.fg("dim", "none")));
  }

  const guard = canRemoveWorktree(wt);
  if (!guard.allowed && guard.needsForce) {
    lines.push(kv("Remove", theme.fg("warning", `press d to force-remove (${guard.reason})`)));
  } else if (!guard.allowed) {
    lines.push(kv("Remove", theme.fg("dim", `blocked — ${guard.reason}`)));
  } else {
    lines.push(kv("Remove", theme.fg("muted", "press d to remove (confirmation required)")));
  }

  lines.push("");
  if (wt.prunable) {
    lines.push(theme.fg("error", "Worktree directory is missing/prunable — press p to prune."));
  } else if (wt.bare) {
    lines.push(theme.fg("dim", "Bare repository worktree."));
  } else if (detail.statusOk === false) {
    const errSuffix = detail.statusError ? ` (${detail.statusError})` : "";
    lines.push(theme.fg("warning", `Working tree status unavailable${errSuffix}.`));
  } else if (detail.statusLines.length === 0) {
    lines.push(theme.fg("success", "Working tree clean."));
  } else {
    lines.push(theme.fg("muted", `git status --short (${detail.statusLines.length}):`));
    const shown = detail.statusLines.slice(0, MAX_STATUS_LINES);
    for (const s of shown) lines.push(`  ${s}`);
    if (detail.statusLines.length > MAX_STATUS_LINES) {
      lines.push(theme.fg("dim", `  ... +${detail.statusLines.length - MAX_STATUS_LINES} more`));
    }
  }

  return lines;
}

const GHOST_CLEANUP_PREFIX = ".pi-ghost-cleanup-";

function isPathRegisteredOrAncestor(realTarget: string, registeredRealpaths: readonly string[]): boolean {
  const prefix = realTarget.endsWith(path.sep) ? realTarget : `${realTarget}${path.sep}`;
  for (const reg of registeredRealpaths) {
    if (reg === realTarget || reg.startsWith(prefix)) return true;
  }
  return false;
}

function isRealPathInside(realChild: string, realParent: string): boolean {
  const prefix = realParent.endsWith(path.sep) ? realParent : `${realParent}${path.sep}`;
  return realChild.startsWith(prefix) && path.dirname(realChild) === realParent;
}

/**
 * Atomically isolate a verified ghost directory via same-parent rename before final
 * allowlist re-classification and recursive removal, preventing TOCTOU symlink swaps.
 */
function isolateAndRemoveGhostDir(
  dirPath: string,
  expectedRealPath: string,
  logger: Logger,
): { removed: boolean; entries?: string[]; skipReason?: string } {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { removed: false };
    return { removed: false, skipReason: "stat_failed" };
  }
  if (st.isSymbolicLink()) return { removed: false, skipReason: "symlink" };
  if (!st.isDirectory()) return { removed: false, skipReason: "not_dir" };

  let realDir: string;
  try {
    realDir = realpathSync(dirPath);
  } catch {
    return { removed: false, skipReason: "realpath_failed" };
  }
  if (realDir !== expectedRealPath) {
    logger.warn("worktree_ghost_path_changed", { path: dirPath, expectedRealPath, actualRealPath: realDir });
    return { removed: false, skipReason: "path_changed" };
  }

  const preCls = classifyGhostWorktreeDir(realDir);
  if (!preCls.safe) {
    return { removed: false, skipReason: preCls.reason };
  }

  const stagingPath = path.join(
    path.dirname(realDir),
    `${GHOST_CLEANUP_PREFIX}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    renameSync(realDir, stagingPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { removed: false };
    logger.warn("worktree_ghost_remove_failed", { path: realDir, error: e?.message || String(e) });
    return { removed: false, skipReason: "rename_failed" };
  }

  const isolatedCls = classifyGhostWorktreeDir(stagingPath);
  if (!isolatedCls.safe) {
    try {
      renameSync(stagingPath, realDir);
    } catch (restoreErr: any) {
      logger.warn("worktree_ghost_restore_failed", {
        stagingPath,
        target: realDir,
        error: restoreErr?.message || String(restoreErr),
      });
    }
    return { removed: false, skipReason: isolatedCls.reason };
  }

  try {
    rmSync(stagingPath, { recursive: true, force: true });
    return { removed: true, entries: isolatedCls.entries };
  } catch (e: any) {
    logger.warn("worktree_ghost_remove_failed", { path: realDir, error: e?.message || String(e) });
    return { removed: false, skipReason: "rm_failed" };
  }
}

/**
 * Sweep unregistered `.pi/` / `graft`-only ghost directories directly under `<repoRoot>/.worktrees/`.
 * Fails closed if `git worktree list --porcelain` fails or COMS peer state cannot be verified;
 * never follows symlinks, never escapes `.worktrees/`, never touches registered worktrees,
 * active `cwd`, live COMS peer directories, or directories containing any non-allowlisted entry.
 */
export async function pruneOrphanedWorktreeShells(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "logger"> = {},
): Promise<GhostPruneResult> {
  const runner = deps.runGitAsync ?? runGitAsync;
  const logger = deps.logger ?? log;
  const listed = await listWorktreesCheckedAsync(cwd, {
    includeDirty: false,
    forceRefresh: true,
    runGitAsync: runner,
  });
  if (!listed.ok) {
    const error = listed.error || "git worktree list failed";
    logger.warn("worktree_ghost_prune_list_failed", { cwd, error });
    return { ok: false, removed: [], skipped: [], error };
  }
  if (listed.entries.length === 0) {
    return { ok: true, removed: [], skipped: [] };
  }

  const mainEntry =
    listed.entries.find((e) => e.isMain && !e.bare) ?? listed.entries.find((e) => !e.bare);
  if (!mainEntry) {
    return { ok: true, removed: [], skipped: [] };
  }

  let realRepoRoot: string;
  try {
    realRepoRoot = realpathSync(path.resolve(mainEntry.path));
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      return { ok: true, removed: [], skipped: [] };
    }
    const error = e?.message || String(e);
    return { ok: false, removed: [], skipped: [], error };
  }

  const worktreesDir = path.join(realRepoRoot, ".worktrees");
  let wtDirStat;
  try {
    wtDirStat = lstatSync(worktreesDir);
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      return { ok: true, removed: [], skipped: [] };
    }
    const error = e?.message || String(e);
    return { ok: false, removed: [], skipped: [], error };
  }
  if (wtDirStat.isSymbolicLink() || !wtDirStat.isDirectory()) {
    return { ok: true, removed: [], skipped: [] };
  }

  let realWorktreesDir: string;
  let childNames: string[];
  try {
    realWorktreesDir = realpathSync(worktreesDir);
    childNames = readdirSync(realWorktreesDir).sort();
  } catch (e: any) {
    const error = e?.message || String(e);
    return { ok: false, removed: [], skipped: [], error };
  }
  if (childNames.length === 0) {
    return { ok: true, removed: [], skipped: [] };
  }

  const peerInspection: PeerInspectionResult = deps.inspectLivePeers
    ? await deps.inspectLivePeers(cwd, { strict: true })
    : deps.readLivePeers
      ? { peers: await deps.readLivePeers(cwd), verified: true }
      : await inspectLiveComsPeers(cwd, { strict: true });
  if (!peerInspection.verified) {
    const error = peerInspection.error || "COMS registry unreadable";
    logger.warn("worktree_ghost_prune_peers_unverified", { cwd, error });
    return { ok: false, removed: [], skipped: [], error };
  }
  const livePeerCwds = peerInspection.peers
    .filter((p) => Boolean(p.cwd))
    .map((p) => normalizePathForMatch(p.cwd));

  const registeredRealpaths: string[] = [];
  const registeredResolved = new Set<string>();
  for (const entry of listed.entries) {
    registeredResolved.add(path.resolve(entry.path));
    registeredRealpaths.push(normalizePathForMatch(entry.path));
  }
  const realCwd = normalizePathForMatch(cwd);

  const removed: string[] = [];
  const skipped: string[] = [];

  for (const name of childNames) {
    if (name.startsWith(GHOST_CLEANUP_PREFIX)) continue;
    const childPath = path.join(realWorktreesDir, name);
    let st;
    try {
      st = lstatSync(childPath);
    } catch (e: any) {
      if (e?.code === "ENOENT") continue;
      skipped.push(name);
      continue;
    }

    if (st.isSymbolicLink()) {
      if (!registeredResolved.has(path.resolve(childPath))) {
        logger.warn("worktree_ghost_skip_symlink", { name, path: childPath });
        skipped.push(name);
      }
      continue;
    }
    if (!st.isDirectory()) continue;

    let realChild: string;
    try {
      realChild = realpathSync(childPath);
    } catch {
      skipped.push(name);
      continue;
    }

    if (!isRealPathInside(realChild, realWorktreesDir)) {
      skipped.push(name);
      continue;
    }

    if (isPathRegisteredOrAncestor(realChild, registeredRealpaths)) {
      continue;
    }

    const childPrefix = realChild.endsWith(path.sep) ? realChild : `${realChild}${path.sep}`;
    if (realCwd === realChild || realCwd.startsWith(childPrefix)) {
      logger.warn("worktree_ghost_skip_current_cwd", { name, path: realChild, cwd: realCwd });
      skipped.push(name);
      continue;
    }

    if (livePeerCwds.some((pCwd) => pCwd === realChild || pCwd.startsWith(childPrefix))) {
      logger.warn("worktree_ghost_skip_live_peer", { name, path: realChild });
      skipped.push(name);
      continue;
    }

    const outcome = isolateAndRemoveGhostDir(childPath, realChild, logger);
    if (outcome.removed) {
      removed.push(name);
      logger.info("worktree_ghost_removed", { name, path: realChild, entries: outcome.entries });
    } else if (outcome.skipReason) {
      logger.info("worktree_ghost_skip_unsafe", {
        name,
        path: realChild,
        reason: outcome.skipReason,
      });
      skipped.push(name);
    }
  }

  return { ok: true, removed, skipped };
}

async function cleanupRemovedWorktreeGhost(
  cwd: string,
  targetPath: string,
  expectedRealTarget: string | null,
  runner: GitAsyncRunner,
  logger: Logger,
): Promise<{ cleaned: boolean; entries?: string[]; skipReason?: string }> {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { cleaned: false };
    return { cleaned: false, skipReason: "stat_failed" };
  }
  if (st.isSymbolicLink()) {
    logger.warn("worktree_ghost_path_changed", { path: targetPath, reason: "symlink" });
    return { cleaned: false, skipReason: "symlink" };
  }
  if (!st.isDirectory()) {
    return { cleaned: false, skipReason: "not_dir" };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    return { cleaned: false, skipReason: "realpath_failed" };
  }
  if (expectedRealTarget === null || realTarget !== expectedRealTarget) {
    logger.warn("worktree_ghost_path_changed", {
      path: targetPath,
      expectedRealTarget,
      actualRealTarget: realTarget,
    });
    return { cleaned: false, skipReason: "path_changed" };
  }

  const realCwd = normalizePathForMatch(cwd);
  const targetPrefix = realTarget.endsWith(path.sep) ? realTarget : `${realTarget}${path.sep}`;
  if (realCwd === realTarget || realCwd.startsWith(targetPrefix)) {
    return { cleaned: false, skipReason: "current_cwd" };
  }

  const recheck = await listWorktreesCheckedAsync(cwd, {
    includeDirty: false,
    forceRefresh: true,
    runGitAsync: runner,
  });
  if (!recheck.ok) {
    logger.warn("worktree_ghost_prune_list_failed", { cwd, error: recheck.error });
    return { cleaned: false, skipReason: "list_failed" };
  }

  const registeredRealpaths = recheck.entries.map((e) => normalizePathForMatch(e.path));
  if (isPathRegisteredOrAncestor(realTarget, registeredRealpaths)) {
    return { cleaned: false, skipReason: "still_registered" };
  }

  const outcome = isolateAndRemoveGhostDir(targetPath, expectedRealTarget, logger);
  if (!outcome.removed) {
    if (outcome.skipReason) {
      logger.info("worktree_remove_ghost_skip_unsafe", {
        path: realTarget,
        reason: outcome.skipReason,
      });
    }
    return { cleaned: false, skipReason: outcome.skipReason };
  }
  return { cleaned: true, entries: outcome.entries };
}

/** Run `git worktree prune -v`, sweep safe unregistered `.pi/` ghost folders under `.worktrees/`, invalidate caches, and notify listeners. */
export async function runWorktreePrune(
  cwd: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "onWorktreesChanged" | "logger"> = {},
): Promise<{
  ok: boolean;
  pruned: string[];
  removedGhosts: string[];
  skippedGhosts: string[];
  message: string;
}> {
  const runner = deps.runGitAsync ?? runGitAsync;
  const logger = deps.logger ?? log;
  const res = await runner(["worktree", "prune", "-v"], cwd);
  if (res.code !== 0) {
    const failed = formatPruneResult(res.stdout, res.stderr ?? "", res.code);
    const detail = (res.stderr || res.stdout || "git worktree prune failed").trim();
    logger.error("worktree_prune", {
      ok: false,
      code: res.code,
      detail,
      pruned: 0,
      removedGhosts: 0,
      skippedGhosts: 0,
    });
    return failed;
  }

  const ghosts = await pruneOrphanedWorktreeShells(cwd, {
    runGitAsync: runner,
    readLivePeers: deps.readLivePeers,
    inspectLivePeers: deps.inspectLivePeers,
    logger,
  });
  const parsed = formatPruneResult(res.stdout, res.stderr ?? "", res.code, ghosts);
  invalidateWorktreeCache(cwd);
  deps.onWorktreesChanged?.();
  if (parsed.ok) {
    logger.info("worktree_prune", {
      ok: true,
      pruned: parsed.pruned.length,
      removedGhosts: parsed.removedGhosts.length,
      skippedGhosts: parsed.skippedGhosts.length,
    });
  } else {
    logger.error("worktree_prune", {
      ok: false,
      error: ghosts.error,
      pruned: parsed.pruned.length,
      removedGhosts: parsed.removedGhosts.length,
      skippedGhosts: parsed.skippedGhosts.length,
    });
  }
  return parsed;
}

export interface GuardedWorktreeRemoveResult {
  ok: boolean;
  message: string;
  cleanedGhost?: boolean;
  needsForce?: boolean;
}

const FORCE_CHOICE_CANCEL = "Cancel";
const FORCE_CHOICE_REMOVE = "Force remove";

type PushOverlayPrompt = (
  factory: (theme: Theme, pop: () => void) => OverlayStackComponent,
  onPop?: () => void,
) => boolean;

function attachPromptDispose(
  component: OverlayStackComponent,
  onDispose: () => void,
): OverlayStackComponent {
  const originalDispose = component.dispose?.bind(component);
  component.dispose = () => {
    try {
      originalDispose?.();
    } finally {
      onDispose();
    }
  };
  return component;
}

function promptConfirmRemoveInOverlay(
  pushPrompt: PushOverlayPrompt,
  cwd: string,
  removable: readonly WorktreeView[],
  hardBlockedCount: number,
): Promise<"confirm" | "cancel" | "aborted"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (decision: "confirm" | "cancel" | "aborted"): void => {
      if (settled) return;
      settled = true;
      resolve(decision);
    };

    const blockedNote =
      hardBlockedCount > 0
        ? `(${hardBlockedCount} selected worktree${hardBlockedCount === 1 ? "" : "s"} skipped: protected/locked/active)`
        : undefined;

    let title: string;
    let message: string[];
    if (removable.length === 1) {
      const wt = removable[0];
      const label = formatWorktreeLabel(wt);
      const rel = displayWorktreePath(wt.path, cwd);
      title = "Remove worktree?";
      message = [
        `Remove worktree "${rel}" (${label})?`,
        `Path: ${wt.path}`,
        ...(blockedNote ? [blockedNote] : []),
      ];
    } else {
      title = `Remove ${removable.length} worktrees?`;
      message = [
        "Remove these worktrees?",
        ...removable.map((w) => `- ${displayWorktreePath(w.path, cwd)} (${formatWorktreeLabel(w)})`),
        ...(blockedNote ? [blockedNote] : []),
      ];
    }

    const pushed = pushPrompt(
      (theme, pop) =>
        attachPromptDispose(
          new InOverlayConfirmView(theme, {
            title,
            message,
            confirmLabel: "Remove",
            cancelLabel: "Cancel",
            destructive: true,
            onConfirm: () => {
              finish("confirm");
              pop();
            },
            onCancel: () => {
              finish("cancel");
              pop();
            },
          }),
          () => finish("aborted"),
        ),
      () => finish("aborted"),
    );
    if (!pushed) {
      finish("aborted");
    }
  });
}

function promptForceRemoveInOverlay(
  pushPrompt: PushOverlayPrompt,
  cwd: string,
  wt: WorktreeView,
  reason: string,
): Promise<"force" | "cancel" | "aborted"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (decision: "force" | "cancel" | "aborted"): void => {
      if (settled) return;
      settled = true;
      resolve(decision);
    };

    const rel = displayWorktreePath(wt.path, cwd);
    const label = formatWorktreeLabel(wt);
    const compactReason = reason.replace(/\s+/g, " ").trim();

    const pushed = pushPrompt(
      (theme, pop) =>
        attachPromptDispose(
          new InOverlayChoiceView<"cancel" | "force">(theme, {
            title: `Force remove "${rel}" (${label})?`,
            message: [compactReason, `Path: ${wt.path}`],
            initialValue: "cancel",
            options: [
              {
                value: "cancel",
                label: FORCE_CHOICE_CANCEL,
                description: "Keep this worktree untouched",
                shortcut: "c",
              },
              {
                value: "force",
                label: FORCE_CHOICE_REMOVE,
                description: "Discard uncommitted changes (git worktree remove --force)",
                shortcut: "f",
              },
            ],
            onSelect: (value) => {
              finish(value);
              pop();
            },
            onCancel: () => {
              finish("cancel");
              pop();
            },
          }),
          () => finish("aborted"),
        ),
      () => finish("aborted"),
    );
    if (!pushed) {
      finish("aborted");
    }
  });
}

export interface GuardedWorktreeRemoveOptions {
  force?: boolean;
  /** Expected HEAD SHA observed when the user confirmed removal (prevents deleting a replacement worktree). */
  expectedHead?: string;
  /** Expected branch name (or null when detached/bare) observed when the user confirmed removal. */
  expectedBranch?: string | null;
}

/**
 * Guarded `git worktree remove [--force] <path>` — re-verifies live COMS peers and
 * hard protections (main, current, locked, active/unverifiable COMS peers) right before
 * executing git so state cannot drift between UI render and confirmation.
 * When `options.expectedHead` / `options.expectedBranch` are supplied, also verifies the
 * freshly listed worktree identity matches what the user approved so a replacement checkout
 * created at the same path cannot be removed by mistake.
 * When `options.force` is not set and removal is blocked only by uncommitted/unknown
 * dirty state or a git error requiring `--force`, returns `{ ok: false, needsForce: true }`.
 * If git unregisters the worktree but leaves a `.pi/`/`graft`-only ghost directory behind
 * on disk, cleans up the safe ghost directory cleanly.
 */
export async function executeGuardedWorktreeRemove(
  cwd: string,
  targetPath: string,
  deps: Pick<WorktreeDeps, "runGitAsync" | "readLivePeers" | "inspectLivePeers" | "onWorktreesChanged" | "logger"> = {},
  options?: GuardedWorktreeRemoveOptions,
): Promise<GuardedWorktreeRemoveResult> {
  const force = options?.force === true;
  const runner = deps.runGitAsync ?? runGitAsync;
  const logger = deps.logger ?? log;
  const freshViews = await loadWorktreeViews(cwd, deps, true, { includePrs: false, strictPeers: true });
  const fresh = freshViews.find((w) => w.path === targetPath);
  if (!fresh) {
    invalidateWorktreeCache(cwd);
    deps.onWorktreesChanged?.();
    return { ok: false, message: `Worktree no longer exists: ${targetPath}` };
  }
  if (
    (options?.expectedHead !== undefined && fresh.head !== options.expectedHead) ||
    (options?.expectedBranch !== undefined && fresh.branch !== options.expectedBranch)
  ) {
    logger.warn("worktree_remove_target_changed", {
      path: targetPath,
      force,
      expectedHead: options?.expectedHead,
      actualHead: fresh.head,
      expectedBranch: options?.expectedBranch,
      actualBranch: fresh.branch,
    });
    invalidateWorktreeCache(cwd);
    deps.onWorktreesChanged?.();
    return {
      ok: false,
      message: `Worktree changed since confirmation (${displayWorktreePath(targetPath, cwd)}) — refresh and confirm again.`,
    };
  }
  const guard = canRemoveWorktree(fresh, { force });
  if (!guard.allowed) {
    logger.info("worktree_remove_blocked", {
      path: targetPath,
      reason: guard.reason,
      force,
      needsForce: !!guard.needsForce,
    });
    return {
      ok: false,
      message: guard.reason,
      ...(guard.needsForce ? { needsForce: true } : {}),
    };
  }

  let expectedRealTarget: string | null = null;
  try {
    const preSt = lstatSync(targetPath);
    if (!preSt.isSymbolicLink() && preSt.isDirectory()) {
      expectedRealTarget = realpathSync(targetPath);
    }
  } catch {
    expectedRealTarget = null;
  }

  const gitArgs = force
    ? ["worktree", "remove", "--force", targetPath]
    : ["worktree", "remove", targetPath];
  const res = await runner(gitArgs, cwd);
  const cleanup = await cleanupRemovedWorktreeGhost(cwd, targetPath, expectedRealTarget, runner, logger);

  if (res.code !== 0) {
    if (cleanup.cleaned) {
      invalidateWorktreeCache(cwd);
      deps.onWorktreesChanged?.();
      logger.info("worktree_removed_with_ghost_cleanup", {
        path: targetPath,
        branch: fresh.branch,
        ...(force ? { force: true } : {}),
        gitExitCode: res.code,
        leftoverEntries: cleanup.entries,
      });
      return {
        ok: true,
        cleanedGhost: true,
        message: `Removed worktree (cleaned ${cleanup.entries?.join("/") || ".pi"} leftovers): ${displayWorktreePath(targetPath, cwd)}`,
      };
    }
    const detail = (res.stderr || res.stdout || "git worktree remove failed").trim();
    const needsForce = !force && isGitForceRemoveError(detail);
    logger.warn("worktree_remove_failed", {
      path: targetPath,
      force,
      needsForce,
      detail,
      ...(cleanup.skipReason ? { ghostSkipReason: cleanup.skipReason } : {}),
    });
    return {
      ok: false,
      message: `Failed to remove worktree: ${detail}`,
      ...(needsForce ? { needsForce: true } : {}),
    };
  }

  invalidateWorktreeCache(cwd);
  deps.onWorktreesChanged?.();
  logger.info("worktree_removed", {
    path: targetPath,
    branch: fresh.branch,
    ...(force ? { force: true } : {}),
    ...(cleanup.cleaned ? { cleanedGhost: true, leftoverEntries: cleanup.entries } : {}),
  });
  return {
    ok: true,
    ...(cleanup.cleaned ? { cleanedGhost: true } : {}),
    message: cleanup.cleaned
      ? `Removed worktree (cleaned ${cleanup.entries?.join("/") || ".pi"} leftovers): ${displayWorktreePath(targetPath, cwd)}`
      : `Removed worktree${force ? " (forced)" : ""}: ${displayWorktreePath(targetPath, cwd)}`,
  };
}

interface WorktreeRemoveFlowOutcome {
  executedAny: boolean;
  singleOk: boolean;
  needsRefresh: boolean;
  notice?: OverlayNotice;
}

async function runWorktreeRemoveFlow(options: {
  ctx: ExtensionCommandContext;
  deps: WorktreeDeps;
  targets: readonly WorktreeView[];
  pushPrompt: PushOverlayPrompt;
  notify: OverlayNotify;
  isActive: () => boolean;
}): Promise<WorktreeRemoveFlowOutcome> {
  const { ctx, deps, targets, pushPrompt, notify, isActive } = options;
  const removable: WorktreeView[] = [];
  const forceCandidates: Array<{ wt: WorktreeView; reason: string }> = [];
  const hardBlocked: Array<{ wt: WorktreeView; reason: string }> = [];

  for (const target of targets) {
    const guard = canRemoveWorktree(target);
    if (guard.allowed) removable.push(target);
    else if (guard.needsForce) forceCandidates.push({ wt: target, reason: guard.reason });
    else hardBlocked.push({ wt: target, reason: guard.reason });
  }

  if (removable.length === 0 && forceCandidates.length === 0) {
    const msg =
      hardBlocked.length === 1
        ? hardBlocked[0].reason
        : `Cannot remove ${hardBlocked.length} selected worktrees: ${hardBlocked
            .map((b) => `${displayWorktreePath(b.wt.path, ctx.cwd)} (${b.reason})`)
            .join("; ")}`;
    notify(msg, "warning");
    return { executedAny: false, singleOk: false, needsRefresh: false, notice: { message: msg, level: "warning" } };
  }

  if (removable.length > 0) {
    const decision = await promptConfirmRemoveInOverlay(pushPrompt, ctx.cwd, removable, hardBlocked.length);
    if (!isLiveExtensionCtx(ctx) || !isActive() || decision === "aborted") {
      return { executedAny: false, singleOk: false, needsRefresh: false };
    }
    if (decision === "cancel") {
      log.debug("worktree_remove_cancelled", { count: removable.length });
      return { executedAny: false, singleOk: false, needsRefresh: false };
    }
  }

  const isSingleTarget = targets.length === 1;
  const failed: string[] = hardBlocked.map((b) => displayWorktreePath(b.wt.path, ctx.cwd));
  let executedAny = false;
  let singleResult: GuardedWorktreeRemoveResult | null = null;
  let needsRefreshAfterCancel = false;

  for (const wt of removable) {
    const res = await executeGuardedWorktreeRemove(ctx.cwd, wt.path, deps, {
      expectedHead: wt.head,
      expectedBranch: wt.branch,
    });
    if (!res.ok && res.needsForce) {
      needsRefreshAfterCancel = true;
      forceCandidates.push({ wt, reason: res.message });
    } else {
      executedAny = true;
      if (isSingleTarget) {
        singleResult = res;
      } else if (!res.ok) {
        failed.push(displayWorktreePath(wt.path, ctx.cwd));
      }
    }
  }

  for (const candidate of forceCandidates) {
    if (!isLiveExtensionCtx(ctx) || !isActive()) {
      return {
        executedAny,
        singleOk: !!singleResult?.ok,
        needsRefresh: executedAny || needsRefreshAfterCancel,
      };
    }
    const decision = await promptForceRemoveInOverlay(pushPrompt, ctx.cwd, candidate.wt, candidate.reason);
    if (!isLiveExtensionCtx(ctx) || decision === "aborted") {
      return {
        executedAny,
        singleOk: !!singleResult?.ok,
        needsRefresh: executedAny || needsRefreshAfterCancel,
      };
    }
    if (decision === "cancel") {
      log.debug("worktree_force_remove_cancelled", { path: candidate.wt.path });
      if (!isSingleTarget) {
        failed.push(displayWorktreePath(candidate.wt.path, ctx.cwd));
      }
      continue;
    }
    executedAny = true;
    const res = await executeGuardedWorktreeRemove(ctx.cwd, candidate.wt.path, deps, {
      force: true,
      expectedHead: candidate.wt.head,
      expectedBranch: candidate.wt.branch,
    });
    if (isSingleTarget) {
      singleResult = res;
    } else if (!res.ok) {
      failed.push(displayWorktreePath(candidate.wt.path, ctx.cwd));
    }
  }

  if (!executedAny && hardBlocked.length === 0) {
    return { executedAny: false, singleOk: false, needsRefresh: needsRefreshAfterCancel };
  }

  let notice: OverlayNotice | undefined;
  if (isSingleTarget) {
    if (singleResult) {
      const level: OverlayNoticeLevel = singleResult.ok ? "info" : "warning";
      notice = { message: singleResult.message, level };
      notify(singleResult.message, level);
    }
  } else {
    const total = targets.length;
    log.info("worktree_bulk_remove", { total, failed: failed.length });
    const message = bulkResultMessage("removed", "worktree", total, failed);
    const level: OverlayNoticeLevel = failed.length === 0 ? "info" : "warning";
    notice = { message, level };
    notify(message, level);
  }

  return { executedAny, singleOk: !!singleResult?.ok, needsRefresh: true, notice };
}

class WorktreeDetailView implements OverlayStackComponent {
  private currentWt: WorktreeView;
  private detail: WorktreeDetailInfo | null = null;
  private detailError: string | null = null;
  private detailLoadGen = 0;
  private readonly scrollDetail: OverlayScrollDetail;
  private notice: OverlayNotice | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private rowsProvider: () => number;

  constructor(
    private readonly ctx: ExtensionCommandContext,
    private readonly deps: WorktreeDeps,
    private readonly runner: GitAsyncRunner,
    private readonly copyFn: NonNullable<WorktreeDeps["copyToClipboard"]>,
    wt: WorktreeView,
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly done: (value: null) => void,
    private readonly pushPrompt: PushOverlayPrompt,
    private readonly busyState: { active: boolean },
    private readonly onViewsUpdated: (views: WorktreeView[]) => void,
    private readonly setListNotice: (message: string, level: OverlayNoticeLevel) => void,
    private readonly track: (promise: Promise<void>, onError?: (errMsg: string) => void) => void,
  ) {
    this.currentWt = wt;
    this.rowsProvider = () => this.tui.terminal.rows || 30;
    this.scrollDetail = new OverlayScrollDetail(
      tui,
      theme,
      {
        footerHints: "↑↓/jk scroll · c copy path · d remove · p prune · r refresh · Esc back",
        getHeader: (t) => {
          const tags = formatWorktreeTags(this.currentWt).join(" ");
          const tagStr = tags ? ` ${t.fg("dim", tags)}` : "";
          return `${t.fg("accent", t.bold(formatWorktreeLabel(this.currentWt)))}${tagStr}`;
        },
        getBodyLines: (t) => {
          if (this.detail) return buildWorktreeDetailLines(this.currentWt, this.detail, t);
          if (this.detailError) {
            return [
              t.fg("error", `Failed to load worktree details: ${this.detailError}`),
              t.fg("dim", "Press r to retry."),
            ];
          }
          return [t.fg("dim", "Loading worktree details…")];
        },
        onKey: (key) => this.handleDetailKey(key),
      },
      done,
    );
    this.track(this.loadDetailFor(wt));
  }

  setRowsProvider(getRows: () => number): void {
    this.rowsProvider = getRows;
  }

  private readonly emitNotice: OverlayNotify = (message, level: OverlayNoticeLevel = "info") => {
    safeNotify(this.ctx, message, level);
    if (this.disposed) return;
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    this.notice = { message, level };
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = undefined;
      if (this.disposed || !this.notice) return;
      this.notice = undefined;
      this.invalidate();
      this.tui.requestRender(true);
    }, DEFAULT_NOTICE_MS);
    this.noticeTimer.unref?.();
    this.invalidate();
    this.tui.requestRender(true);
  };

  private clearNotice(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    this.notice = undefined;
  }

  private async loadDetailFor(wt: WorktreeView): Promise<void> {
    const gen = ++this.detailLoadGen;
    try {
      const loaded = await loadWorktreeDetail(wt, this.runner);
      if (
        gen !== this.detailLoadGen ||
        this.disposed ||
        !isLiveExtensionCtx(this.ctx) ||
        this.currentWt.path !== wt.path
      ) {
        return;
      }
      this.detail = loaded;
      this.detailError = null;
      this.invalidate();
      this.tui.requestRender(true);
    } catch (e: any) {
      const errMsg = e?.message || String(e);
      log.warn("worktree_detail_load_failed", { path: wt.path, error: errMsg });
      if (
        gen !== this.detailLoadGen ||
        this.disposed ||
        !isLiveExtensionCtx(this.ctx) ||
        this.currentWt.path !== wt.path
      ) {
        return;
      }
      this.detailError = errMsg;
      if (this.detail) {
        this.emitNotice(`Failed to refresh worktree details: ${errMsg}`, "error");
      } else {
        this.invalidate();
        this.tui.requestRender(true);
      }
    }
  }

  private handleDetailKey(key: string): "close" | "redraw" | false {
    if (matchesOverlayKey(key, "c")) {
      const targetPath = this.currentWt.path;
      this.track(
        (async () => {
          const res = await this.copyFn(targetPath);
          if (!isLiveExtensionCtx(this.ctx)) return;
          if (res.ok) {
            const msg =
              res.method === "osc52"
                ? `Sent worktree path to terminal clipboard (OSC 52): ${targetPath}`
                : `Copied worktree path: ${targetPath}`;
            this.emitNotice(msg, "info");
          } else {
            this.emitNotice(`Copy unavailable (${res.error}) — path: ${targetPath}`, "warning");
          }
        })(),
        (errMsg) => this.emitNotice(`Copy failed: ${errMsg}`, "error"),
      );
      return "redraw";
    }

    if (matchesOverlayKey(key, "r")) {
      if (this.busyState.active) {
        this.emitNotice("Worktree operation already in progress…", "info");
        return "redraw";
      }
      const targetPath = this.currentWt.path;
      this.busyState.active = true;
      if (!this.detail) {
        this.detailError = null;
      }
      this.track(
        (async () => {
          try {
            const fresh = await loadWorktreeViewsOrThrow(this.ctx.cwd, this.deps, {
              forceRefreshPrs: true,
              strictPeers: true,
            });
            if (!isLiveExtensionCtx(this.ctx)) return;
            this.onViewsUpdated(fresh);
            if (this.disposed) return;
            const match = fresh.find((w) => w.path === targetPath);
            if (!match) {
              this.setListNotice(`Worktree no longer exists: ${displayWorktreePath(targetPath, this.ctx.cwd)}`, "warning");
              this.done(null);
              return;
            }
            this.currentWt = match;
            await this.loadDetailFor(match);
          } finally {
            this.busyState.active = false;
          }
        })(),
        (errMsg) => this.emitNotice(`Worktree refresh failed: ${errMsg}`, "error"),
      );
      return "redraw";
    }

    if (matchesOverlayKey(key, "p")) {
      if (this.busyState.active) {
        this.emitNotice("Worktree operation already in progress…", "info");
        return "redraw";
      }
      const targetPath = this.currentWt.path;
      this.busyState.active = true;
      this.track(
        (async () => {
          try {
            const pruned = await runWorktreePrune(this.ctx.cwd, this.deps);
            if (!isLiveExtensionCtx(this.ctx)) return;
            const pruneLevel: OverlayNoticeLevel = pruned.ok ? "info" : "warning";
            this.emitNotice(pruned.message, pruneLevel);
            const fresh = await loadWorktreeViewsOrThrow(this.ctx.cwd, this.deps, { strictPeers: true });
            if (!isLiveExtensionCtx(this.ctx)) return;
            this.onViewsUpdated(fresh);
            if (this.disposed) return;
            const match = fresh.find((w) => w.path === targetPath);
            if (!match) {
              this.setListNotice(pruned.message, pruneLevel);
              this.done(null);
              return;
            }
            this.currentWt = match;
            await this.loadDetailFor(match);
          } finally {
            this.busyState.active = false;
          }
        })(),
        (errMsg) => this.emitNotice(`Worktree prune failed: ${errMsg}`, "error"),
      );
      return "redraw";
    }

    if (matchesOverlayKey(key, "d")) {
      if (this.busyState.active) {
        this.emitNotice("Worktree operation already in progress…", "info");
        return "redraw";
      }
      const wt = this.currentWt;
      const guard = canRemoveWorktree(wt);
      if (!guard.allowed && !guard.needsForce) {
        this.emitNotice(guard.reason, "warning");
        return "redraw";
      }
      this.busyState.active = true;
      this.track(
        (async () => {
          try {
            const outcome = await runWorktreeRemoveFlow({
              ctx: this.ctx,
              deps: this.deps,
              targets: [wt],
              pushPrompt: this.pushPrompt,
              notify: this.emitNotice,
              isActive: () => !this.disposed,
            });
            if (!outcome.needsRefresh || !isLiveExtensionCtx(this.ctx)) return;
            const fresh = await loadWorktreeViewsOrThrow(this.ctx.cwd, this.deps, { strictPeers: true });
            if (!isLiveExtensionCtx(this.ctx)) return;
            this.onViewsUpdated(fresh);
            if (this.disposed) return;
            const match = fresh.find((w) => w.path === wt.path);
            if (outcome.singleOk || !match) {
              if (outcome.notice) {
                this.setListNotice(outcome.notice.message, outcome.notice.level);
              }
              this.done(null);
              return;
            }
            this.currentWt = match;
            await this.loadDetailFor(match);
          } finally {
            this.busyState.active = false;
          }
        })(),
        (errMsg) => this.emitNotice(`Worktree remove failed: ${errMsg}`, "error"),
      );
      return "redraw";
    }

    return false;
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    this.clearNotice();
    this.scrollDetail.handleInput(data);
  }

  render(width: number): string[] {
    const lines = [...this.scrollDetail.render(width)];
    if (this.notice && lines.length < this.rowsProvider()) {
      const color =
        this.notice.level === "error"
          ? "error"
          : this.notice.level === "warning"
            ? "warning"
            : "accent";
      const prefix =
        this.notice.level === "error"
          ? "✖"
          : this.notice.level === "warning"
            ? "⚠"
            : "ℹ";
      lines.push(truncateToWidth(this.theme.fg(color, `  ${prefix} ${this.notice.message}`), Math.max(10, width)));
    }
    return lines;
  }

  invalidate(): void {
    this.scrollDetail.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearNotice();
    this.scrollDetail.dispose();
  }
}

/** Interactive list → detail overlay for `/worktree` (single in-overlay view stack, zero exit/reopen). */
export async function openWorktreeOverlay(
  ctx: ExtensionCommandContext,
  deps: WorktreeDeps = {},
): Promise<void> {
  if (!hasInteractiveTui(ctx)) return;
  const runner = deps.runGitAsync ?? runGitAsync;
  const copyFn = deps.copyToClipboard ?? copyTextToClipboard;
  const emptyMessage = "Not in a git repository (no worktrees found).";

  let views = await loadWorktreeViews(ctx.cwd, deps, true, { strictPeers: true });
  if (!isLiveExtensionCtx(ctx)) return;
  if (views.length === 0) {
    safeNotify(ctx, emptyMessage, "info");
    return;
  }

  const initialSelectionId: string | undefined = views.find((w) => w.isCurrent)?.id ?? views[0]?.id;
  let overlayClosed = false;
  // Shared across list and detail views so a background list removal cannot overlap with detail `d`/`r`/`p`.
  const busyState = { active: false };
  const inFlight = new Set<Promise<void>>();
  const track = (promise: Promise<void>, onError?: (errMsg: string) => void): void => {
    const wrapped = promise.catch((err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.warn("worktree_overlay_async_failed", { error: errMsg });
      onError?.(errMsg);
    });
    inFlight.add(wrapped);
    void wrapped.finally(() => {
      inFlight.delete(wrapped);
    });
  };

  const pushOnViewStack = (viewCtx: OverlayViewContext): PushOverlayPrompt => (factory, onPop) =>
    viewCtx.stack.push((childCtx) => factory(childCtx.theme, childCtx.pop), onPop ? { onPop } : undefined);

  const listSpec: OverlayListSpec<string, WorktreeView> = {
    title: "Worktrees",
    countLabel: (items) => {
      const linked = countLinkedWorktrees(items);
      return `${items.length} worktree${items.length === 1 ? "" : "s"} (${linked} linked)`;
    },
    borderTitle: (items) => {
      const linked = countLinkedWorktrees(items);
      const dirty = items.filter((w) => (w.dirty?.total ?? 0) > 0).length;
      return `worktrees · ${linked} linked${dirty > 0 ? ` · ${dirty} dirty` : ""}`;
    },
    emptyBody: emptyMessage,
    footerHints: "↑↓/jk navigate · Space select · d/x remove · p prune · r refresh · Enter detail · Esc close",
    listItems: () => views,
    rowParts: (wt, theme) => buildWorktreeRowParts(wt, ctx.cwd, theme),
    selectable: true,
    onKey: (key, wt, selected, notify, viewCtx) => {
      if (matchesOverlayKey(key, "d") || matchesOverlayKey(key, "x")) {
        const targets = selected.length > 0 ? [...selected] : wt ? [wt] : [];
        if (targets.length === 0) return false;
        if (busyState.active) {
          notify("Worktree operation already in progress…", "info");
          return "redraw";
        }
        if (!viewCtx) return false;
        busyState.active = true;
        track(
          (async () => {
            try {
              const outcome = await runWorktreeRemoveFlow({
                ctx,
                deps,
                targets,
                pushPrompt: pushOnViewStack(viewCtx),
                notify,
                isActive: () => !overlayClosed,
              });
              if (!outcome.needsRefresh || !isLiveExtensionCtx(ctx)) return;
              if (outcome.executedAny) {
                viewCtx.clearSelection();
              }
              const fresh = await loadWorktreeViewsOrThrow(ctx.cwd, deps, { strictPeers: true });
              if (!isLiveExtensionCtx(ctx)) return;
              views = fresh;
              if (!overlayClosed) {
                viewCtx.stack.refresh();
              }
            } finally {
              busyState.active = false;
            }
          })(),
          (errMsg) => notify(`Worktree remove failed: ${errMsg}`, "error"),
        );
        return "redraw";
      }
      if (matchesOverlayKey(key, "r")) {
        if (busyState.active) {
          notify("Worktree operation already in progress…", "info");
          return "redraw";
        }
        busyState.active = true;
        track(
          (async () => {
            try {
              const fresh = await loadWorktreeViewsOrThrow(ctx.cwd, deps, {
                forceRefreshPrs: true,
                strictPeers: true,
              });
              if (!isLiveExtensionCtx(ctx)) return;
              views = fresh;
              if (!overlayClosed) {
                viewCtx?.stack.refresh();
              }
            } finally {
              busyState.active = false;
            }
          })(),
          (errMsg) => notify(`Worktree refresh failed: ${errMsg}`, "error"),
        );
        return "redraw";
      }
      if (matchesOverlayKey(key, "p")) {
        if (busyState.active) {
          notify("Worktree operation already in progress…", "info");
          return "redraw";
        }
        busyState.active = true;
        track(
          (async () => {
            try {
              const pruned = await runWorktreePrune(ctx.cwd, deps);
              if (!isLiveExtensionCtx(ctx)) return;
              notify(pruned.message, pruned.ok ? "info" : "warning");
              const fresh = await loadWorktreeViewsOrThrow(ctx.cwd, deps, { strictPeers: true });
              if (!isLiveExtensionCtx(ctx)) return;
              views = fresh;
              if (!overlayClosed) {
                viewCtx?.stack.refresh();
              }
            } finally {
              busyState.active = false;
            }
          })(),
          (errMsg) => notify(`Worktree prune failed: ${errMsg}`, "error"),
        );
        return "redraw";
      }
      return false;
    },
  };

  try {
    if (deps.openOverlay) {
      await deps.openOverlay<string, WorktreeView>(ctx, {
        emptyMessage,
        initialSelectionId,
        pushDetailInPlace: true,
        listSpec,
        createDetail: (wt, tui, theme, done) =>
          new WorktreeDetailView(
            ctx,
            deps,
            runner,
            copyFn,
            wt,
            tui,
            theme,
            done,
            () => false,
            busyState,
            (fresh) => {
              views = fresh;
            },
            () => {},
            track,
          ),
      });
    } else {
      const selection: OverlaySelection<string> = {
        index: selectionIndexFor(views, initialSelectionId),
        ...(initialSelectionId !== undefined ? { id: initialSelectionId } : {}),
      };
      const forwardNotify: OverlayNotify = (msg, level = "info") => {
        safeNotify(ctx, msg, level);
      };
      await ctx.ui.custom<string | null>((tui, theme, keybindings, done) => {
        let dash!: OverlayListDashboard<string, WorktreeView>;
        dash = new OverlayListDashboard<string, WorktreeView>(
          tui,
          theme,
          keybindings,
          listSpec,
          selection,
          done,
          [],
          true,
          forwardNotify,
          DEFAULT_NOTICE_MS,
          (wt, viewCtx) =>
            new WorktreeDetailView(
              ctx,
              deps,
              runner,
              copyFn,
              wt,
              viewCtx.tui,
              viewCtx.theme,
              viewCtx.pop,
              pushOnViewStack(viewCtx),
              busyState,
              (fresh) => {
                views = fresh;
              },
              (message, level) => {
                dash.setNotice(message, level);
              },
              track,
            ),
        );
        return dash;
      }, OVERLAY_OPTS);
    }
  } finally {
    overlayClosed = true;
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  }
}

export function registerWorktree(pi: ExtensionAPI, deps: WorktreeDeps = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  const effectiveDeps: WorktreeDeps = {
    ...deps,
    onWorktreesChanged: () => {
      deps.onWorktreesChanged?.();
      pi.events?.emit?.("orchestrator:worktrees-changed", {});
    },
  };

  pi.registerCommand("worktree", {
    description: "Open the git worktrees TUI overlay",
    handler: async (_args, ctx) => {
      log.debug("worktree_command", { hasUI: !!ctx?.hasUI, browser: isBrowserDispatch(ctx) });
      if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
        const views = await loadWorktreeViews(ctx.cwd, effectiveDeps, true);
        emitOutput(pi, ctx, formatWorktreeTable(views, ctx.cwd, { hyperlinks: false }), "info");
        return;
      }
      await openWorktreeOverlay(ctx, effectiveDeps);
    },
  });

  pi.registerTool({
    name: "worktree_status",
    label: "Worktree Status",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Inspect git worktrees (path, branch, dirty counts, open PR, active COMS peers) or prune stale worktree metadata and unregistered .pi/ ghost directories under .worktrees/.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("prune")], {
        description:
          "'list' to list git worktrees with dirty counts, PRs, and active COMS peers; 'prune' to run git worktree prune -v and sweep unregistered .pi/ or graft-only ghost directories under .worktrees/.",
      }),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx?.cwd || process.cwd();
      if (params.action === "list") {
        const views = await loadWorktreeViews(cwd, effectiveDeps, true);
        const text = formatWorktreeTable(views, cwd, { hyperlinks: false });
        log.debug("worktree_status_tool_list", { cwd, count: views.length });
        return {
          content: [{ type: "text" as const, text }],
          details: { action: "list", count: views.length, worktrees: views },
        };
      }
      if (params.action === "prune") {
        const res = await runWorktreePrune(cwd, effectiveDeps);
        log.info("worktree_status_tool_prune", {
          cwd,
          ok: res.ok,
          pruned: res.pruned.length,
          removedGhosts: res.removedGhosts.length,
          skippedGhosts: res.skippedGhosts.length,
        });
        return {
          content: [{ type: "text" as const, text: res.message }],
          details: { action: "prune", ...res },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Unknown action "${String(params.action)}". Use "list" or "prune".` }],
        details: { ok: false },
      };
    },
  });
}
