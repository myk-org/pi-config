/**
 * Status bar slot registry — single source of truth for layout and ordering.
 *
 * All status bar updates go through setSlot/clearSlot. No module should
 * call ctx.ui.setStatus directly — use this module instead.
 *
 * Adding a new slot: add to SLOTS, import setSlot in the consumer.
 * Reordering: change the sort-key prefix here — nothing else changes.
 *
 * Stale-ctx safety (reload crash postmortem, PR #950): ctx.ui getters call
 * assertActive() and THROW after a runtime reload/replacement — an async
 * continuation (e.g. a trail build resolving across a reload) or a
 * session_shutdown handler touching a captured ctx must never crash the
 * process over a footer update. Guarded with isLiveExtensionCtx + try/catch.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { isPiOneshotInvocation } from "../shared/oneshot.js";

const log = createLogger("status-bar");

/** Slot sort-keys — alphabetical order determines left-to-right position in the bar. */
export const SLOTS = {
  afk:        "0-afk",
  time:       "1-time",
  async:      "2-async",
  crons:      "3-crons",
  dream:      "3b-dream",
  git:        "4-git",
  worktrees:  "4a-worktrees",
  trail:      "4b-trail",
  review:     "5-review",
  statuspage: "9b-statuspage",
} as const;

export type StatusBarSlot = keyof typeof SLOTS;

/** Extension status keys rendered on Status Line 1 (workspace & activity). */
export const LINE1_STATUS_KEYS: ReadonlySet<string> = new Set([
  SLOTS.afk,
  SLOTS.time,
  SLOTS.async,
  SLOTS.crons,
  SLOTS.dream,
  SLOTS.git,
  SLOTS.worktrees,
  SLOTS.trail,
  SLOTS.review,
  "7-podman-peer",
]);

/** Priority-ordered keys rendered first on Status Line 2 (clickable daemon links & COMS). */
export const LINE2_PRIORITY_KEYS: readonly string[] = [
  "8-diff",
  "9-pidash",
  SLOTS.statuspage,
  "coms",
];

const LINE2_PRIORITY_SET: ReadonlySet<string> = new Set(LINE2_PRIORITY_KEYS);

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/** Format token counts identically to Pi's built-in footer. */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

/** Replace home directory prefix with `~`, matching Pi's built-in footer. */
export function formatCwdForFooter(cwd: string, home?: string): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/**
 * Partition extension status slots into up to 2 terminal lines:
 * - Line 1: workspace & activity slots (`0-afk`..`7-podman-peer`), sorted by key.
 * - Line 2: daemon links (`8-diff`, `9-pidash`, `9b-statuspage`), `coms`, unknown/third-party slots,
 *   plus any narrow-terminal overflow from Line 1 placed after Line 2's own items so daemon links stay unclipped.
 * Empty lines collapse completely (0 blank lines).
 */
export function formatExtensionStatusLines(
  statuses: ReadonlyMap<string, string>,
  width: number,
  ellipsis: string,
): string[] {
  if (statuses.size === 0 || width <= 0) return [];

  const line1Entries: Array<[string, string]> = [];
  const line2Priority = new Map<string, string>();
  const line2Other: Array<[string, string]> = [];

  for (const [key, rawText] of statuses.entries()) {
    const clean = sanitizeStatusText(rawText);
    if (!clean) continue;
    if (LINE1_STATUS_KEYS.has(key)) {
      line1Entries.push([key, clean]);
    } else if (LINE2_PRIORITY_SET.has(key)) {
      line2Priority.set(key, clean);
    } else {
      line2Other.push([key, clean]);
    }
  }

  line1Entries.sort(([a], [b]) => compareKeys(a, b));
  line2Other.sort(([a], [b]) => compareKeys(a, b));

  const line1Texts = line1Entries.map(([, text]) => text);
  const keptLine1: string[] = [];
  const overflowFromLine1: string[] = [];
  let usedWidth = 0;

  for (let i = 0; i < line1Texts.length; i++) {
    const item = line1Texts[i];
    const itemWidth = visibleWidth(item);
    const nextWidth = keptLine1.length === 0 ? itemWidth : usedWidth + 1 + itemWidth;
    if (keptLine1.length === 0 || nextWidth <= width) {
      keptLine1.push(item);
      usedWidth = nextWidth;
    } else {
      overflowFromLine1.push(...line1Texts.slice(i));
      break;
    }
  }

  const line2Texts: string[] = [];
  for (const key of LINE2_PRIORITY_KEYS) {
    const text = line2Priority.get(key);
    if (text !== undefined) line2Texts.push(text);
  }
  for (const [, text] of line2Other) {
    line2Texts.push(text);
  }
  for (const item of overflowFromLine1) {
    line2Texts.push(item);
  }

  const lines: string[] = [];
  if (keptLine1.length > 0) {
    lines.push(truncateToWidth(keptLine1.join(" "), width, ellipsis));
  }
  if (line2Texts.length > 0) {
    lines.push(truncateToWidth(line2Texts.join(" "), width, ellipsis));
  }
  return lines;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

interface CachedSessionUsage {
  sessionId: string | undefined;
  leafId: string | null | undefined;
  entryCount: number;
  usageTotals: UsageTotals;
  latestCacheHitRate: number | undefined;
}

function addUsage(totals: UsageTotals, usage: any): void {
  if (!usage || typeof usage !== "object") return;
  if (typeof usage.input === "number") totals.input += usage.input;
  if (typeof usage.output === "number") totals.output += usage.output;
  if (typeof usage.cacheRead === "number") totals.cacheRead += usage.cacheRead;
  if (typeof usage.cacheWrite === "number") totals.cacheWrite += usage.cacheWrite;
  if (typeof usage.cost?.total === "number") totals.cost += usage.cost.total;
}

function scanSessionUsage(entries: readonly any[]): {
  usageTotals: UsageTotals;
  latestCacheHitRate: number | undefined;
} {
  const usageTotals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let latestCacheHitRate: number | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "usage" && entry.usage) {
      addUsage(usageTotals, entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const u = entry.message.usage;
      addUsage(usageTotals, u);
      const latestPromptTokens = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      latestCacheHitRate =
        latestPromptTokens > 0 ? ((u.cacheRead || 0) / latestPromptTokens) * 100 : undefined;
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      addUsage(usageTotals, entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(usageTotals, entry.usage);
    }
  }
  return { usageTotals, latestCacheHitRate };
}

/**
 * Create a `ctx.ui.setFooter(...)` factory preserving Pi's standard top lines
 * (`pwd` + git branch/session name, and token/cost/context/model/thinking stats)
 * while splitting extension status slots cleanly across 2 lines.
 */
export function createTwoLineFooterFactory(
  pi: Partial<Pick<ExtensionAPI, "getSettings" | "getThinkingLevel">>,
  ctx: any,
): (tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose(): void } {
  return (tui, theme, footerData) => {
    let disposed = false;
    const unsub = footerData.onBranchChange(() => {
      if (!disposed) tui.requestRender();
    });
    let cachedUsage: CachedSessionUsage | null = null;

    const getUsage = (sessionManager: any): {
      usageTotals: UsageTotals;
      latestCacheHitRate: number | undefined;
    } => {
      const sessionId = sessionManager?.getSessionId?.();
      const leafId = sessionManager?.getLeafId?.();
      const entryCount =
        typeof sessionManager?.getEntryCount === "function" ? sessionManager.getEntryCount() : undefined;
      if (
        cachedUsage &&
        entryCount !== undefined &&
        cachedUsage.sessionId === sessionId &&
        cachedUsage.leafId === leafId &&
        cachedUsage.entryCount === entryCount
      ) {
        return {
          usageTotals: cachedUsage.usageTotals,
          latestCacheHitRate: cachedUsage.latestCacheHitRate,
        };
      }
      const entries = sessionManager?.getEntries?.() ?? [];
      const computed = scanSessionUsage(entries);
      if (entryCount !== undefined) {
        cachedUsage = {
          sessionId,
          leafId,
          entryCount,
          usageTotals: computed.usageTotals,
          latestCacheHitRate: computed.latestCacheHitRate,
        };
      }
      return computed;
    };

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        unsub();
      },
      invalidate() {
        cachedUsage = null;
      },
      render(width: number): string[] {
        if (width <= 0) return [];
        const dimEllipsis = theme.fg("dim", "...");
        const statusLines = formatExtensionStatusLines(
          footerData.getExtensionStatuses(),
          width,
          dimEllipsis,
        );

        let cwd = "";
        let sessionName: string | undefined;
        let model: any;
        let contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
        let thinkingLevel: string | undefined;
        let usingSubscription = false;
        let usageTotals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
        let latestCacheHitRate: number | undefined;
        let autoCompactEnabled = true;

        try {
          if (isLiveExtensionCtx(ctx)) {
            const sm = ctx.sessionManager;
            cwd = sm?.getCwd?.() || ctx.cwd || "";
            sessionName = sm?.getSessionName?.();
            model = ctx.model;
            contextUsage = ctx.getContextUsage?.();
            thinkingLevel = ctx.thinkingLevel ?? pi.getThinkingLevel?.();
            const usage = getUsage(sm);
            usageTotals = usage.usageTotals;
            latestCacheHitRate = usage.latestCacheHitRate;
            if (model) {
              const providerMeta = ctx.modelRegistry?.getProvider?.(model.provider);
              usingSubscription =
                model.provider === "kimi-coding" ||
                (Boolean(ctx.modelRegistry?.isUsingOAuth?.(model)) &&
                  (providerMeta ? providerMeta.auth?.oauth?.isSubscription === true : true));
            }
            const settings = pi.getSettings?.();
            if (settings?.compaction?.enabled === false) autoCompactEnabled = false;
          }
        } catch (e: unknown) {
          log.debug("footer_render_ctx_unavailable", { error: String(e) });
        }

        // Line A: pwd (+ git branch + session name)
        let pwd = formatCwdForFooter(cwd, process.env.HOME || process.env.USERPROFILE);
        const branch = footerData.getGitBranch();
        if (branch) pwd = `${pwd} (${branch})`;
        if (sessionName) pwd = `${pwd} • ${sessionName}`;
        const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, dimEllipsis);

        // Line B: token usage, cache hit rate, cost, context %, model + thinking
        const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
        const contextPercentValue = contextUsage?.percent ?? 0;
        const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

        const statsParts: string[] = [];
        if (usageTotals.input) statsParts.push(`↑${formatTokens(usageTotals.input)}`);
        if (usageTotals.output) statsParts.push(`↓${formatTokens(usageTotals.output)}`);
        if (usageTotals.cacheRead) statsParts.push(`R${formatTokens(usageTotals.cacheRead)}`);
        if (usageTotals.cacheWrite) statsParts.push(`W${formatTokens(usageTotals.cacheWrite)}`);
        if ((usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
          statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
        }
        if (usageTotals.cost || usingSubscription) {
          statsParts.push(`$${usageTotals.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
        }

        const autoIndicator = autoCompactEnabled ? " (auto)" : "";
        const contextPercentDisplay =
          contextPercent === "?"
            ? `?/${formatTokens(contextWindow)}${autoIndicator}`
            : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
        if (contextPercentValue > 90) {
          statsParts.push(theme.fg("error", contextPercentDisplay));
        } else if (contextPercentValue > 70) {
          statsParts.push(theme.fg("warning", contextPercentDisplay));
        } else {
          statsParts.push(contextPercentDisplay);
        }

        if (process.env.PI_EXPERIMENTAL === "1") {
          statsParts.push(`${theme.fg("dim", "•")} ${theme.bold(theme.fg("warning", "xp"))}`);
        }

        let statsLeft = statsParts.join(" ");
        let statsLeftWidth = visibleWidth(statsLeft);
        if (statsLeftWidth > width) {
          statsLeft = truncateToWidth(statsLeft, width, "...");
          statsLeftWidth = visibleWidth(statsLeft);
        }

        const minPadding = 2;
        const modelName = model?.id || "no-model";
        let rightSideWithoutProvider = modelName;
        if (model?.reasoning) {
          const level = thinkingLevel || "off";
          rightSideWithoutProvider =
            level === "off" ? `${modelName} • thinking off` : `${modelName} • ${level}`;
        }

        let rightSide = rightSideWithoutProvider;
        if (footerData.getAvailableProviderCount() > 1 && model) {
          const withProvider = `(${model.provider}) ${rightSideWithoutProvider}`;
          if (statsLeftWidth + minPadding + visibleWidth(withProvider) <= width) {
            rightSide = withProvider;
          }
        }

        const rightSideWidth = visibleWidth(rightSide);
        let statsLine: string;
        if (statsLeftWidth + minPadding + rightSideWidth <= width) {
          const padding = " ".repeat(Math.max(0, width - statsLeftWidth - rightSideWidth));
          statsLine = statsLeft + padding + rightSide;
        } else {
          const availableForRight = width - statsLeftWidth - minPadding;
          if (availableForRight > 0) {
            const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
            const truncatedRightWidth = visibleWidth(truncatedRight);
            const padding = " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth));
            statsLine = statsLeft + padding + truncatedRight;
          } else {
            statsLine = statsLeft;
          }
        }

        const dimStatsLeft = theme.fg("dim", statsLeft);
        const remainder = statsLine.slice(statsLeft.length);
        const dimRemainder = theme.fg("dim", remainder);
        return [pwdLine, dimStatsLeft + dimRemainder, ...statusLines];
      },
    };
  };
}

/**
 * Install the 2-line extension-status footer when running in an interactive TUI session.
 * Skips subagents, oneshot invocations, non-TUI modes (`rpc`/`json`/`print`), and stale contexts.
 */
export function installTwoLineFooter(
  pi: Partial<Pick<ExtensionAPI, "getSettings" | "getThinkingLevel">>,
  ctx: any,
  opts?: { argv?: string[]; env?: NodeJS.ProcessEnv },
): boolean {
  const env = opts?.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD === "1") {
    log.debug("footer_install_skipped_subagent");
    return false;
  }
  if (isPiOneshotInvocation(opts?.argv)) {
    log.debug("footer_install_skipped_oneshot");
    return false;
  }
  if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) {
    log.debug("footer_install_skipped_no_ui");
    return false;
  }
  if (ctx.mode && ctx.mode !== "tui") {
    log.debug("footer_install_skipped_non_tui", { mode: ctx.mode });
    return false;
  }
  try {
    if (typeof ctx.ui?.setFooter !== "function") {
      log.debug("footer_install_skipped_no_setFooter");
      return false;
    }
    ctx.ui.setFooter(createTwoLineFooterFactory(pi, ctx));
    log.info("two_line_footer_installed");
    return true;
  } catch (e: unknown) {
    log.warn("two_line_footer_install_failed", { error: String(e) });
    return false;
  }
}

/** Restore Pi's built-in footer on shutdown without throwing on stale contexts. */
export function clearTwoLineFooter(ctx: any): void {
  if (!isLiveExtensionCtx(ctx)) return;
  try {
    if (typeof ctx.ui?.setFooter !== "function") return;
    ctx.ui.setFooter(undefined);
    log.debug("two_line_footer_cleared");
  } catch (e: unknown) {
    log.debug("two_line_footer_clear_failed", { error: String(e) });
  }
}

function safeSetStatus(key: string, text: string | undefined, ctx: any): void {
  if (!isLiveExtensionCtx(ctx)) {
    log.debug("status_update_skipped_stale_ctx", { key });
    return;
  }
  try {
    ctx.ui.setStatus(key, text);
  } catch (e: unknown) {
    log.warn("status_update_failed", { key, error: String(e) });
  }
}

/** Set a status bar slot value. Pass undefined to clear. */
export function setSlot(slot: StatusBarSlot, text: string | undefined, ctx: any): void {
  safeSetStatus(SLOTS[slot], text, ctx);
}

/** Clear a status bar slot. */
export function clearSlot(slot: StatusBarSlot, ctx: any): void {
  safeSetStatus(SLOTS[slot], undefined, ctx);
}
