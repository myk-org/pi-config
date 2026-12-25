/**
 * Git status line, container indicator, desktop notifications, git poller.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import * as path from "node:path";
import {
  countLinkedWorktrees,
  detectWorktreePresence,
  getOpenPr,
  isInLinkedWorktree,
  listWorktreesAsync,
  parseGitStatusPorcelain,
  runGitAsync,
  scheduleOpenPrStatusRefresh,
  type GitAsyncRunner,
  type WorktreeEntry,
} from "./git-helpers.js";
import { ICON_SEP, ICON_CONTAINER, ICON_GIT_CLEAN, ICON_GIT_DIRTY } from "./icons.js";
import {
  clearSlot,
  clearSlotTooltip,
  dismissSlotTooltip,
  installTwoLineFooter,
  setSlot,
  setSlotTooltip,
  type TwoLineFooterHandle,
} from "./status-bar.js";
import { clockHHMM } from "./utils.js";
import {
  CLAUDE_LIMITS_EVENT,
  claudeLimitDetails,
  type ClaudeLimits,
  formatClaudeLimits,
} from "../shared/claude-limits.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  disposeTooltips,
  getTooltipController,
  type TooltipContent,
} from "../shared/tui-tooltip.js";
import type { WsHubClient } from "../shared/ws-hub-client.js";

const log = createLogger("status-line");

export interface StatusLineDeps {
  runGitAsync?: GitAsyncRunner;
  debounceMs?: number;
  githubRepoCacheTtlMs?: number;
  worktreeCacheTtlMs?: number;
  hasLinkedWorktreesHint?: (cwd: string) => boolean | null;
}

/** Build the footer `worktrees` slot hover tooltip listing linked worktrees and dirty counts. */
export function buildWorktreeFooterTooltip(
  worktrees: readonly WorktreeEntry[],
  theme?: Theme,
): TooltipContent {
  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!theme) return text;
    try { return theme.fg(color, text); } catch { return text; }
  };

  const linked = worktrees.filter((wt) => !wt.isMain);
  const lines: string[] = [];

  if (linked.length === 0) {
    lines.push(fg("dim", "No linked worktrees."));
  } else {
    for (const wt of linked) {
      const branchLabel = wt.branch || (wt.detached ? `detached@${wt.head.slice(0, 7)}` : path.basename(wt.path));
      const currentTag = wt.isCurrent ? fg("accent", " (current)") : "";
      const flags: string[] = [];
      if (wt.locked) flags.push(fg("warning", "locked"));
      if (wt.prunable) flags.push(fg("error", "prunable"));

      let dirtyStr = "";
      if (wt.dirty) {
        const modifiedCount = wt.dirty.modified + wt.dirty.added + wt.dirty.deleted;
        const dirtyParts: string[] = [];
        if (modifiedCount > 0) dirtyParts.push(fg("warning", `+${modifiedCount}M`));
        if (wt.dirty.untracked > 0) dirtyParts.push(fg("dim", `?${wt.dirty.untracked}U`));
        dirtyStr = dirtyParts.length > 0 ? ` · ${dirtyParts.join(" ")}` : ` · ${fg("success", "clean")}`;
      }
      const flagStr = flags.length > 0 ? ` · ${flags.join(", ")}` : "";
      lines.push(`${fg("accent", "🌿")} ${branchLabel}${currentTag}${dirtyStr}${flagStr}`);
    }
  }

  return {
    title: `Linked Worktrees (${linked.length})`,
    lines,
    footerHint: "/worktree to manage",
  };
}

export function registerStatusLine(
  pi: ExtensionAPI,
  IN_CONTAINER: boolean,
  terminalNotify: (title: string, body: string, cwd?: string) => void,
  deps?: StatusLineDeps,
): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  const debounceMs = deps?.debounceMs ?? 350;
  const githubRepoCacheTtlMs = deps?.githubRepoCacheTtlMs ?? 60_000;
  const worktreeCacheTtlMs = deps?.worktreeCacheTtlMs ?? 5_000;
  const execGitAsync: GitAsyncRunner = deps?.runGitAsync ?? runGitAsync;
  const checkWorktreePresence = deps?.hasLinkedWorktreesHint ?? detectWorktreePresence;

  const githubRepoCache = new Map<string, { at: number; isGh: boolean }>();
  const getBranchAsync = async (cwd?: string): Promise<string | null> => {
    const r = await execGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (r.code === 0 && r.stdout && r.stdout !== "HEAD") return r.stdout;
    const s = await execGitAsync(["symbolic-ref", "HEAD"], cwd);
    if (s.code === 0 && s.stdout.startsWith("refs/heads/"))
      return s.stdout.slice("refs/heads/".length);
    return null;
  };
  const isGithubRepoAsync = async (cwd?: string): Promise<boolean> => {
    const key = cwd || "";
    const now = Date.now();
    const cached = githubRepoCache.get(key);
    if (cached && now - cached.at < githubRepoCacheTtlMs) return cached.isGh;
    const r = await execGitAsync(["remote", "get-url", "origin"], cwd);
    if (r.code !== 0) {
      githubRepoCache.delete(key);
      return false;
    }
    const result = r.stdout.toLowerCase().includes("github.com");
    githubRepoCache.set(key, { at: now, isGh: result });
    return result;
  };
  // ── Combined status line builder ───────────────────────────────────────

  let lastStatusText = "";
  let lastStatusCtx: any = null;
  let lastWorktreesText: string | undefined = undefined;
  let lastWorktreesCtx: any = null;
  let lastWorktrees: WorktreeEntry[] = [];
  let lastDirtyRefreshAt = 0;
  let dirtyRefreshInFlight = false;
  const buildStatus = (ctx: any, gitPart: string) => {
    if (!isLiveExtensionCtx(ctx)) return;
    const parts: string[] = [];

    if (IN_CONTAINER) parts.push(ICON_CONTAINER);
    parts.push(gitPart);

    const text = parts.join(ctx.ui.theme.fg("dim", ICON_SEP));
    if (text === lastStatusText && ctx === lastStatusCtx) return; // Skip redundant re-renders
    lastStatusText = text;
    lastStatusCtx = ctx;
    setSlot("git", text, ctx);
    // Clear legacy status keys to avoid duplicates
    ctx.ui.setStatus("container", undefined);
    ctx.ui.setStatus("git", undefined);
  };

  const updateWorktreesSlot = (ctx: any, linkedCount: number) => {
    if (!isLiveExtensionCtx(ctx)) return;
    if (linkedCount > 0) {
      const badge = ctx.ui.theme.fg("muted", `⊞ ${linkedCount} wt`);
      if (badge === lastWorktreesText && ctx === lastWorktreesCtx) return;
      lastWorktreesText = badge;
      lastWorktreesCtx = ctx;
      setSlot("worktrees", badge, ctx);
    } else if (lastWorktreesText !== undefined || (lastWorktreesCtx !== null && lastWorktreesCtx !== ctx)) {
      lastWorktreesText = undefined;
      lastWorktreesCtx = ctx;
      clearSlot("worktrees", ctx);
    }
  };

  // ── Git branch status line ─────────────────────────────────────────────

  let lastCtx: any = null;
  let activeFooter: TwoLineFooterHandle | null = null;
  let lastBranch: string | null = null;
  let shutDown = false;
  let branchUpdateSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDebounce = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const updateBranch = async (_event: any, ctx: any, forceWorktreeRefresh = false): Promise<void> => {
    if (shutDown || !ctx?.hasUI || !isLiveExtensionCtx(ctx)) return;
    lastCtx = ctx;
    const seq = ++branchUpdateSeq;
    try {
      const [b, status, isGh] = await Promise.all([
        getBranchAsync(ctx.cwd),
        execGitAsync(["status", "--porcelain"], ctx.cwd),
        isGithubRepoAsync(ctx.cwd),
      ]);
      if (shutDown || seq !== branchUpdateSeq || !isLiveExtensionCtx(ctx)) return;
      const isRepo = b !== null || status.code === 0;
      if (!isRepo) {
        lastBranch = null;
        lastWorktrees = [];
        updateWorktreesSlot(ctx, 0);
        return;
      }
      lastBranch = b;

      const presence = checkWorktreePresence(ctx.cwd || "");
      let worktrees: WorktreeEntry[] = [];
      if (presence !== false) {
        worktrees = await listWorktreesAsync(ctx.cwd, {
          runGitAsync: execGitAsync,
          ttlMs: worktreeCacheTtlMs,
          forceRefresh: forceWorktreeRefresh,
        });
        if (shutDown || seq !== branchUpdateSeq || !isLiveExtensionCtx(ctx)) return;
      }

      const { modified, added, deleted, untracked } =
        status.code === 0 && status.stdout
          ? parseGitStatusPorcelain(status.stdout)
          : { modified: 0, added: 0, deleted: 0, untracked: 0 };

      const changes: string[] = [];
      if (modified > 0)
        changes.push(ctx.ui.theme.fg("warning", `~${modified}`));
      if (added > 0) changes.push(ctx.ui.theme.fg("success", `+${added}`));
      if (deleted > 0) changes.push(ctx.ui.theme.fg("error", `-${deleted}`));
      if (untracked > 0) changes.push(ctx.ui.theme.fg("dim", `?${untracked}`));
      const icon =
        changes.length > 0
          ? ctx.ui.theme.fg("error", ICON_GIT_DIRTY)
          : ctx.ui.theme.fg("success", ICON_GIT_CLEAN);
      let gitPart =
        changes.length > 0 ? `${icon} ${changes.join(" ")}` : icon;

      // Sync cache only — never block the status path on `gh`.
      const pr = isGh && b ? getOpenPr(ctx.cwd, b, { assumeGithub: true }) : null;
      if (pr) {
        const prLabel = ctx.ui.theme.fg(
          "accent",
          hyperlink(`#${pr.number}`, pr.url),
        );
        gitPart = `${gitPart} ${prLabel}`;
      }

      if (isInLinkedWorktree(worktrees)) {
        gitPart = `${gitPart} ${ctx.ui.theme.fg("accent", "[wt]")}`;
      }

      // Preserve cached dirty counts across lightweight status polls until next hover refresh.
      const prevDirtyByPath = new Map(lastWorktrees.filter((w) => w.dirty).map((w) => [w.path, w.dirty]));
      lastWorktrees = worktrees.map((w) =>
        w.dirty ? w : (prevDirtyByPath.has(w.path) ? { ...w, dirty: prevDirtyByPath.get(w.path) } : w),
      );
      buildStatus(ctx, gitPart);
      updateWorktreesSlot(ctx, countLinkedWorktrees(lastWorktrees));

      // Per-key coalesce lives in refreshOpenPr — no global pending gate.
      if (isGh && b) {
        scheduleOpenPrStatusRefresh({
          cwd: ctx.cwd,
          branch: b,
          shownPr: pr,
          getState: () => ({ lastCtx, lastBranch }),
          onRerender: (c) => void updateBranch(null, c),
          assumeGithub: true,
        });
      }
    } catch (e: any) {
      log.debug("git status update failed", { error: e?.message || String(e) });
    }
  };

  pi.on("session_start", (event, ctx) => {
    clearDebounce();
    if (!shutDown) {
      const handle = installTwoLineFooter(pi, ctx);
      if (handle) activeFooter = handle;
    }
    void updateBranch(event, ctx);
  });
  pi.on("agent_end", (event, ctx) => {
    clearDebounce();
    void updateBranch(event, ctx);
  });
  pi.on("tool_execution_end", (_event, ctx) => {
    if (shutDown || !ctx?.hasUI) return;
    lastCtx = ctx;
    clearDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!shutDown) void updateBranch(null, ctx);
    }, debounceMs);
    if (debounceTimer.unref) debounceTimer.unref();
  });

  // Immediate refresh when /worktree removes or prunes worktrees
  pi.events?.on?.("orchestrator:worktrees-changed", () => {
    if (shutDown || !lastCtx || !isLiveExtensionCtx(lastCtx)) return;
    void updateBranch(null, lastCtx, true);
  });

  // Claude plan limits: the hub decides what is valid, this only shows it.
  let claudeLimits: ClaudeLimits | null = null;
  const showClaudeLimits = (limits: ClaudeLimits | null): void => {
    claudeLimits = limits;
    if (!limits) dismissSlotTooltip("claudeLimits");
    if (shutDown || !lastCtx || !isLiveExtensionCtx(lastCtx)) return;
    if (limits) setSlot("claudeLimits", lastCtx.ui.theme.fg(limits.warning ? "warning" : "muted", formatClaudeLimits(limits)), lastCtx);
    else clearSlot("claudeLimits", lastCtx);
  };
  pi.events?.on?.("ws-hub:client-ready", (data) => {
    const { client } = data as { client: WsHubClient };
    client.onEvent((ev) => {
      if (ev.domain === "runtime" && ev.event === CLAUDE_LIMITS_EVENT) showClaudeLimits((ev.payload as { limits: ClaudeLimits | null }).limits);
    });
    // Without the hub nobody would notice a reset.
    client.onDisconnect(() => showClaudeLimits(null));
  });
  // Closing the client on purpose does not count as a disconnect.
  pi.events?.on?.("ws-hub:client-changed", (data) => {
    if (!(data as { client: WsHubClient | null }).client) showClaudeLimits(null);
  });
  setSlotTooltip("claudeLimits", () => claudeLimits && { title: "Claude plan limits", lines: claudeLimitDetails(claudeLimits) });

  // Poll git status every 5s for updates during long-running operations
  const gitPoller = setInterval(() => {
    if (!lastCtx || !isLiveExtensionCtx(lastCtx)) return;
    try {
      lastCtx.ui.theme; // probe for stale ctx
      void updateBranch(null, lastCtx);
    } catch (e: any) {
      log.debug("git poller error, pausing until next session_start", { error: e?.message || String(e) });
      lastCtx = null;
    }
  }, 5000);
  if (gitPoller.unref) gitPoller.unref();

  // ── Last-activity timestamp ────────────────────────────────────────────

  let lastActivityTime: Date | null = null;



  const ago = (since: Date): string => {
    const diffMs = Date.now() - since.getTime();
    if (diffMs < 0) return "now";
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 1) return "now";
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  };

  const updateTimestamp = (ctx: any) => {
    if (!lastActivityTime) return;
    const text = ctx.ui.theme.fg("dim", `⏱ ${clockHHMM(lastActivityTime)} (${ago(lastActivityTime)})`);
    setSlot("time", text, ctx);
  };

  const touchActivity = (_event: any, ctx: any) => {
    if (shutDown || !ctx?.hasUI) return;
    lastActivityTime = new Date();
    updateTimestamp(ctx);
  };

  pi.on("session_start", touchActivity);
  pi.on("turn_end", touchActivity);
  pi.on("agent_end", touchActivity);
  pi.on("tool_execution_end", touchActivity);

  const timePoller = setInterval(() => {
    if (!lastCtx || !lastActivityTime) return;
    try {
      lastCtx.ui.theme; // probe for stale ctx
      updateTimestamp(lastCtx);
    } catch (e: any) {
      log.debug("time poller error, pausing until next session_start", { error: e?.message || String(e) });
      lastCtx = null;
    }
  }, 30_000);
  if (timePoller.unref) timePoller.unref();

  setSlotTooltip("worktrees", (theme) => {
    const now = Date.now();
    const hasScannableLinked = lastWorktrees.some((wt) => !wt.isMain && !wt.bare && !wt.prunable);
    const needsDirty =
      !shutDown &&
      !dirtyRefreshInFlight &&
      hasScannableLinked &&
      lastCtx &&
      isLiveExtensionCtx(lastCtx) &&
      now - lastDirtyRefreshAt >= worktreeCacheTtlMs;
    if (needsDirty) {
      dirtyRefreshInFlight = true;
      lastDirtyRefreshAt = now;
      const refreshSeq = branchUpdateSeq;
      const refreshCwd = lastCtx.cwd;
      void listWorktreesAsync(refreshCwd, {
        runGitAsync: execGitAsync,
        includeDirty: true,
        ttlMs: worktreeCacheTtlMs,
      })
        .then((enriched) => {
          if (shutDown || refreshSeq !== branchUpdateSeq) return;
          lastDirtyRefreshAt = Date.now();
          lastWorktrees = enriched;
          const active = getTooltipController().getActiveState();
          if (active && active.triggerId === "footer:worktrees") {
            getTooltipController().show(
              {
                triggerId: "footer:worktrees",
                content: buildWorktreeFooterTooltip(lastWorktrees, theme),
                anchor: {
                  screenX: active.triggerRect.x,
                  screenY: active.triggerRect.y,
                  triggerRect: active.triggerRect,
                },
                theme,
              },
              { pinned: active.pinned },
            );
          }
        })
        .catch((err: unknown) => {
          log.debug("worktree_tooltip_dirty_refresh_failed", { error: String(err) });
        })
        .finally(() => {
          dirtyRefreshInFlight = false;
        });
    }
    return buildWorktreeFooterTooltip(lastWorktrees, theme);
  });

  pi.on("session_shutdown", (_event) => {
    shutDown = true;
    branchUpdateSeq++;
    lastCtx = null;
    lastWorktrees = [];
    clearSlotTooltip("worktrees");
    clearSlotTooltip("claudeLimits");
    if (activeFooter) {
      activeFooter.clear();
      activeFooter = null;
    }
    disposeTooltips();
    clearDebounce();
    clearInterval(gitPoller);
    clearInterval(timePoller);
  });

  // ── Desktop notifications — notify when pi is truly idle ─────────────

  pi.on("agent_settled", async (_event, ctx) => {
    terminalNotify("pi", "Task completed", ctx?.cwd || lastCtx?.cwd);
  });

}
