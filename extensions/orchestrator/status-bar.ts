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
import {
  getCapabilities,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { resolveReserveTokens } from "./auto-compact.js";
import { createLogger } from "../shared/logger.js";
import { isPiOneshotInvocation } from "../shared/oneshot.js";
import {
  DEFAULT_BIND_ADDRESS,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { renderQrPng, renderQrUnicodeLines } from "../shared/qr-unicode.js";
import { costSplit, scanSessionUsage, type UsageTotals } from "../shared/session-usage.js";
import {
  attachTooltipTui,
  dismissTooltip,
  showTooltip,
  togglePinnedTooltip,
  triggerRectFromMouseEvent,
  type TooltipContent,
} from "../shared/tui-tooltip.js";

const log = createLogger("status-bar");

/** Slot sort-keys — alphabetical order determines left-to-right position in the bar. */
export const SLOTS = {
  afk:        "0-afk",
  remoteHub:  "0b-remote-hub",
  time:       "1-time",
  async:      "2-async",
  background: "2b-background",
  crons:      "3-crons",
  dream:      "3b-dream",
  git:        "4-git",
  worktrees:  "4a-worktrees",
  trail:      "4b-trail",
  review:     "5-review",
  planLimits: "6-plan-limits",
  limitWait:  "6b-limit-wait",
  statuspage: "9b-statuspage",
} as const;

export type StatusBarSlot = keyof typeof SLOTS;

/** Canonical footer tooltip slots (`coms` and `tasks` remain explicitly excluded). */
export type FooterTooltipSlot =
  | "remoteHub"
  | "async"
  | "crons"
  | "worktrees"
  | "planLimits"
  | "ctx"
  | "pidash"
  | "pidiff"
  | "statuspage";
export type FooterTooltipSlotInput = FooterTooltipSlot | "remote-hub" | "cron" | "worktree" | "status";
export type FooterTooltipProvider = (theme?: Theme, termRows?: number, termCols?: number) => TooltipContent | null | undefined;

const STATUS_KEY_TO_TOOLTIP_SLOT: ReadonlyMap<string, FooterTooltipSlot> = new Map([
  [SLOTS.remoteHub, "remoteHub"],
  [SLOTS.async, "async"],
  [SLOTS.crons, "crons"],
  [SLOTS.worktrees, "worktrees"],
  [SLOTS.planLimits, "planLimits"],
  ["8-diff", "pidiff"],
  ["9-pidash", "pidash"],
  [SLOTS.statuspage, "statuspage"],
]);

export const FOOTER_SLOT_TOOLTIPS_SYMBOL = Symbol.for("pi-config:footer-slot-tooltips");

interface FooterSlotTooltipsStore {
  providers: Map<FooterTooltipSlot, FooterTooltipProvider>;
  qrCache: Map<string, { at: number; content: TooltipContent }>;
}

function getFooterSlotTooltipsStore(): FooterSlotTooltipsStore {
  const g = globalThis as Record<PropertyKey, unknown>;
  let store = g[FOOTER_SLOT_TOOLTIPS_SYMBOL] as FooterSlotTooltipsStore | undefined;
  if (!store || !(store.providers instanceof Map) || !(store.qrCache instanceof Map)) {
    store = {
      providers: new Map<FooterTooltipSlot, FooterTooltipProvider>(),
      qrCache: new Map<string, { at: number; content: TooltipContent }>(),
    };
    g[FOOTER_SLOT_TOOLTIPS_SYMBOL] = store;
  }
  return store;
}

const slotTooltipProviders = getFooterSlotTooltipsStore().providers;

function normalizeFooterTooltipSlot(slot: FooterTooltipSlotInput): FooterTooltipSlot | null {
  if (slot === "remoteHub" || slot === "remote-hub") return "remoteHub";
  if (slot === "async") return "async";
  if (slot === "crons" || slot === "cron") return "crons";
  if (slot === "worktrees" || slot === "worktree") return "worktrees";
  if (slot === "planLimits") return "planLimits";
  if (slot === "ctx") return "ctx";
  if (slot === "pidash") return "pidash";
  if (slot === "pidiff") return "pidiff";
  if (slot === "statuspage" || slot === "status") return "statuspage";
  return null;
}

export interface DaemonQrTooltipOptions {
  /** Human-readable service title (e.g. `"pi-dash"`, `"pi-diff"`, `"status"`). */
  service: string;
  port: number;
  bind?: string | null;
  path?: string;
  /** Available terminal rows (used to guarantee the full QR code fits without truncating rows). */
  termRows?: number;
  /** Available terminal columns (used to guarantee QR rows never wrap on narrow terminals). */
  termCols?: number;
  interfaces?: Parameters<typeof resolveReachableUrl>[0]["interfaces"];
  theme?: Theme;
}

const QR_TOOLTIP_CACHE_TTL_MS = 10_000;
const QR_IMAGE_MAX_WIDTH_CELLS = 12;
const QR_IMAGE_MAX_HEIGHT_CELLS = 6;
const QR_TOOLTIP_CACHE_VERSION = 2;
const qrTooltipCache = getFooterSlotTooltipsStore().qrCache;

/**
 * Build a cached QR code hover/click tooltip for a footer daemon link (`pidash`, `pidiff`, `status`).
 * Attaches an inline PNG QR image (`12×6` cells -> `16×8` bordered box) for terminals advertising
 * Kitty/iTerm2 image support via `@earendil-works/pi-tui`, alongside compact `quietZone: 1`
 * QR-only Unicode half-block fallback lines for text-only terminals. Falls back to a plain URL
 * notice instead of ever displaying a wrapped or truncated unscannable QR code.
 */
export function buildDaemonQrTooltip(opts: DaemonQrTooltipOptions): TooltipContent {
  const bindStr = opts.bind ?? DEFAULT_BIND_ADDRESS;
  const pathStr = opts.path ?? "";
  const termRows = typeof opts.termRows === "number" && opts.termRows > 0 ? Math.floor(opts.termRows) : undefined;
  const termCols = typeof opts.termCols === "number" && opts.termCols > 0 ? Math.floor(opts.termCols) : undefined;
  const imageProto = getCapabilities().images;
  const useCache = opts.interfaces === undefined;
  const cacheKey = `v${QR_TOOLTIP_CACHE_VERSION}|${opts.service}|${opts.port}|${bindStr}|${pathStr}|${termRows ?? "auto"}|${termCols ?? "auto"}|${imageProto ?? "none"}`;
  const now = Date.now();
  if (useCache) {
    const cached = qrTooltipCache.get(cacheKey);
    if (cached && now - cached.at < QR_TOOLTIP_CACHE_TTL_MS) {
      return cached.content;
    }
  }

  const resolved = resolveReachableUrl({
    bind: bindStr,
    port: opts.port,
    path: pathStr,
    interfaces: opts.interfaces,
  });

  // Match TuiTooltipController.show width clamping: min(maxWidth, max(6, termCols - 2)), chrome = 4 cols.
  const maxBoxWidth = 78;
  const effectiveBoxWidth = termCols !== undefined ? Math.max(6, Math.min(maxBoxWidth, Math.max(6, termCols - 2))) : maxBoxWidth;
  const maxInnerWidth = Math.max(1, effectiveBoxWidth - 4);
  // Match TuiTooltipController.show vertical budget (2 border + 1 pinned footer + 1 margin = 4 rows)
  // so neither unpinned hover nor click-pin ever truncates a scannable QR matrix.
  const maxBodyRows = termRows !== undefined ? Math.max(1, termRows - 4) : Number.POSITIVE_INFINITY;
  // Inline PNG cell footprint is fixed at 12×6 regardless of quietZone; keep 2-module white pixel
  // padding for reliable phone scanning against dark terminal themes (Unicode fallback uses quietZone: 1).
  const qrPng = renderQrPng(resolved.url, { quietZone: 2, moduleSize: 6 });
  const qrImage = qrPng
    ? { ...qrPng, maxWidthCells: QR_IMAGE_MAX_WIDTH_CELLS, maxHeightCells: QR_IMAGE_MAX_HEIGHT_CELLS }
    : undefined;
  const qrLinesFull = renderQrUnicodeLines(resolved.url, { quietZone: 1, ansi: true });
  const qrRowWidth = qrLinesFull && qrLinesFull.length > 0 ? visibleWidth(qrLinesFull[0]) : 0;

  const imageFits =
    imageProto !== null &&
    qrImage !== undefined &&
    QR_IMAGE_MAX_WIDTH_CELLS + 4 <= effectiveBoxWidth &&
    QR_IMAGE_MAX_HEIGHT_CELLS <= maxBodyRows;
  const unicodeFits =
    qrLinesFull !== null &&
    qrLinesFull.length <= maxBodyRows &&
    qrRowWidth <= maxInnerWidth;
  // Never render a wrapped or partially truncated unscannable QR code on a small terminal.
  const qrOmittedForSize = !imageFits && !unicodeFits && (qrLinesFull !== null || qrPng !== null);

  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!opts.theme) return text;
    try { return opts.theme.fg(color, text); } catch { return text; }
  };

  const title = `${opts.service} QR`;
  let content: TooltipContent;
  if (imageFits || unicodeFits) {
    const lines = unicodeFits && qrLinesFull ? [...qrLinesFull] : [fg("accent", resolved.url)];
    const widthBasis = unicodeFits ? qrRowWidth + 4 : QR_IMAGE_MAX_WIDTH_CELLS + 4;
    const heightBasis =
      unicodeFits && qrLinesFull
        ? Math.max(QR_IMAGE_MAX_HEIGHT_CELLS, qrLinesFull.length)
        : QR_IMAGE_MAX_HEIGHT_CELLS;
    content = {
      title,
      lines,
      ...(qrImage ? { image: qrImage } : {}),
      maxWidth: Math.min(maxBoxWidth, Math.max(widthBasis, visibleWidth(title) + 6)),
      maxLines: Math.max(1, heightBasis),
    };
  } else {
    const lines: string[] = [];
    if (qrOmittedForSize) {
      lines.push(fg("dim", "Terminal too small for QR:"));
    }
    lines.push(fg("accent", resolved.url));
    const fallbackWidth = Math.max(
      visibleWidth(title) + 6,
      ...lines.map((line) => visibleWidth(line) + 4),
    );
    content = {
      title,
      lines,
      maxWidth: Math.min(maxBoxWidth, fallbackWidth),
      maxLines: Math.max(6, lines.length),
    };
  }

  if (useCache) {
    qrTooltipCache.set(cacheKey, { at: now, content });
    if (qrTooltipCache.size > 16) {
      const oldest = qrTooltipCache.keys().next().value;
      if (oldest !== undefined) qrTooltipCache.delete(oldest);
    }
  }
  return content;
}

/** Register (or clear with `undefined`) a hover/click tooltip provider for a supported footer slot. */
export function setSlotTooltip(
  slot: FooterTooltipSlotInput,
  provider: FooterTooltipProvider | undefined,
): void {
  const canonical = normalizeFooterTooltipSlot(slot);
  if (!canonical) {
    log.debug("slot_tooltip_ignored_unsupported", { slot });
    return;
  }
  if (!provider) {
    slotTooltipProviders.delete(canonical);
    return;
  }
  slotTooltipProviders.set(canonical, provider);
}

/** Clear a registered footer tooltip provider. */
export function clearSlotTooltip(slot: FooterTooltipSlotInput): void {
  const canonical = normalizeFooterTooltipSlot(slot);
  if (!canonical) return;
  slotTooltipProviders.delete(canonical);
}

/** Close the tooltip of a footer slot when it is open, also when it is pinned. */
export function dismissSlotTooltip(slot: FooterTooltipSlotInput): void {
  const canonical = normalizeFooterTooltipSlot(slot);
  if (canonical) dismissTooltip({ triggerId: `footer:${canonical}` });
}

/** Clear all registered footer tooltip providers (for shutdown / tests). */
export function clearAllSlotTooltips(): void {
  slotTooltipProviders.clear();
  qrTooltipCache.clear();
}

/** Rendered column span for a single extension status slot inside `formatExtensionStatusLinesWithSpans`. */
export interface FooterStatusSpan {
  key: string;
  lineIndex: number;
  startCol: number;
  endCol: number;
}

/** Extension status keys rendered on Status Line 1 (workspace & activity). */
export const LINE1_STATUS_KEYS: ReadonlySet<string> = new Set([
  SLOTS.afk,
  SLOTS.remoteHub,
  SLOTS.time,
  SLOTS.async,
  SLOTS.background,
  SLOTS.crons,
  SLOTS.dream,
  SLOTS.git,
  SLOTS.worktrees,
  SLOTS.trail,
  SLOTS.review,
  SLOTS.planLimits,
  SLOTS.limitWait,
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

function appendTrailingWithoutClippingWithSpans(
  baseLine: string,
  trailingEntries: readonly Array<[string, string]>[number][],
  width: number,
  ellipsis: string,
  lineIndex: number,
  spans: FooterStatusSpan[],
): string {
  if (trailingEntries.length === 0) return baseLine;
  const baseWidth = visibleWidth(baseLine);
  const trailingJoined = trailingEntries.map(([, text]) => text).join(" ");
  if (baseWidth + 1 + visibleWidth(trailingJoined) <= width) {
    let col = baseWidth + 1;
    for (const [key, text] of trailingEntries) {
      const w = visibleWidth(text);
      spans.push({ key, lineIndex, startCol: col, endCol: col + w });
      col += w + 1;
    }
    return `${baseLine} ${trailingJoined}`;
  }
  const remaining = width - baseWidth - 1;
  const ellipsisWidth = visibleWidth(ellipsis);
  if (remaining <= ellipsisWidth) {
    return baseLine;
  }
  const clippedTrailing = truncateToWidth(trailingJoined, remaining, ellipsis);
  if (!clippedTrailing) return baseLine;
  const maxEnd = Math.min(width, baseWidth + 1 + visibleWidth(clippedTrailing));
  let col = baseWidth + 1;
  for (const [key, text] of trailingEntries) {
    if (col >= maxEnd) break;
    const w = visibleWidth(text);
    const endCol = Math.min(maxEnd, col + w);
    if (endCol > col) spans.push({ key, lineIndex, startCol: col, endCol });
    col += w + 1;
  }
  return `${baseLine} ${clippedTrailing}`;
}

/**
 * Partition extension status slots into 2 primary terminal lines and return exact rendered
 * column spans per status key (used for footer hover/click hit-testing).
 */
export function formatExtensionStatusLinesWithSpans(
  statuses: ReadonlyMap<string, string>,
  width: number,
  ellipsis: string,
): { lines: string[]; spans: FooterStatusSpan[] } {
  if (statuses.size === 0 || width <= 0) return { lines: [], spans: [] };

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

  const keptLine1: Array<[string, string]> = [];
  const overflowFromLine1: Array<[string, string]> = [];
  let usedWidth = 0;

  for (let i = 0; i < line1Entries.length; i++) {
    const entry = line1Entries[i];
    const itemWidth = visibleWidth(entry[1]);
    const nextWidth = keptLine1.length === 0 ? itemWidth : usedWidth + 1 + itemWidth;
    if (keptLine1.length === 0 || nextWidth <= width) {
      keptLine1.push(entry);
      usedWidth = nextWidth;
    } else {
      overflowFromLine1.push(...line1Entries.slice(i));
      break;
    }
  }

  const priorityEntries: Array<[string, string]> = [];
  for (const key of LINE2_PRIORITY_KEYS) {
    const text = line2Priority.get(key);
    if (text !== undefined) priorityEntries.push([key, text]);
  }
  const trailingEntries: Array<[string, string]> = [
    ...line2Other,
    ...overflowFromLine1,
  ];

  const lines: string[] = [];
  const spans: FooterStatusSpan[] = [];

  const recordEntriesOnLine = (
    entries: readonly Array<[string, string]>[number][],
    lineIndex: number,
    renderedLine: string,
  ): void => {
    const maxEnd = Math.min(width, visibleWidth(renderedLine));
    let col = 0;
    for (const [key, text] of entries) {
      if (col >= maxEnd) break;
      const w = visibleWidth(text);
      const endCol = Math.min(maxEnd, col + w);
      if (endCol > col) spans.push({ key, lineIndex, startCol: col, endCol });
      col += w + 1;
    }
  };

  if (keptLine1.length > 0) {
    const lineIndex = lines.length;
    const rendered = truncateToWidth(keptLine1.map(([, text]) => text).join(" "), width, ellipsis);
    lines.push(rendered);
    recordEntriesOnLine(keptLine1, lineIndex, rendered);
  }

  if (priorityEntries.length > 0) {
    const priorityRows: Array<Array<[string, string]>> = [];
    let currentRow: Array<[string, string]> = [];
    let rowWidth = 0;
    for (const entry of priorityEntries) {
      const itemWidth = visibleWidth(entry[1]);
      const nextWidth = currentRow.length === 0 ? itemWidth : rowWidth + 1 + itemWidth;
      if (currentRow.length === 0 || nextWidth <= width) {
        currentRow.push(entry);
        rowWidth = nextWidth;
      } else {
        priorityRows.push(currentRow);
        currentRow = [entry];
        rowWidth = itemWidth;
      }
    }
    if (currentRow.length > 0) priorityRows.push(currentRow);

    for (let r = 0; r < priorityRows.length; r++) {
      const lineIndex = lines.length;
      const rowJoined = truncateToWidth(
        priorityRows[r].map(([, text]) => text).join(" "),
        width,
        ellipsis,
      );
      recordEntriesOnLine(priorityRows[r], lineIndex, rowJoined);
      if (r === priorityRows.length - 1) {
        lines.push(
          appendTrailingWithoutClippingWithSpans(
            rowJoined,
            trailingEntries,
            width,
            ellipsis,
            lineIndex,
            spans,
          ),
        );
      } else {
        lines.push(rowJoined);
      }
    }
  } else if (trailingEntries.length > 0) {
    const lineIndex = lines.length;
    const rendered = truncateToWidth(trailingEntries.map(([, text]) => text).join(" "), width, ellipsis);
    lines.push(rendered);
    recordEntriesOnLine(trailingEntries, lineIndex, rendered);
  }

  return { lines, spans };
}

/**
 * Partition extension status slots into 2 primary terminal lines:
 * - Line 1: workspace & activity slots (`0-afk`..`7-podman-peer`), sorted by key.
 * - Line 2: priority daemon links (`8-diff`, `9-pidash`, `9b-statuspage`, `coms`), unknown/third-party slots,
 *   plus any narrow-terminal overflow from Line 1 placed after priority links so daemon links stay unclipped.
 * When terminal width is narrower than the priority links alone (<22 cols), priority links wrap at item
 * boundaries instead of cutting through or hiding a clickable link. Empty lines collapse completely.
 */
export function formatExtensionStatusLines(
  statuses: ReadonlyMap<string, string>,
  width: number,
  ellipsis: string,
): string[] {
  return formatExtensionStatusLinesWithSpans(statuses, width, ellipsis).lines;
}

interface CachedSessionUsage {
  sessionId: string | undefined;
  leafId: string | null | undefined;
  entryCount: number;
  usageTotals: UsageTotals;
  latestCacheHitRate: number | undefined;
}

const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export interface ContextTooltipSnapshot {
  usageTotals: UsageTotals;
  latestCacheHitRate: number | undefined;
  contextTokens: number | null;
  contextWindow: number;
  contextPercent: number | null;
  usingSubscription: boolean;
  autoCompactEnabled: boolean;
  reserveTokens?: number;
}

/** Build the compact token, cache, cost, and auto-compact breakdown tooltip for the footer `ctx` span. */
export function buildContextFooterTooltip(
  snapshot: ContextTooltipSnapshot,
  theme?: Theme,
): TooltipContent {
  const fg = (color: Parameters<Theme["fg"]>[0], text: string): string => {
    if (!theme) return text;
    try { return theme.fg(color, text); } catch { return text; }
  };
  const lines: string[] = [];

  const pctStr = snapshot.contextPercent !== null ? `${snapshot.contextPercent.toFixed(1)}%` : "?";
  const usedStr = snapshot.contextTokens !== null ? formatTokens(snapshot.contextTokens) : "?";
  const winStr = snapshot.contextWindow > 0 ? formatTokens(snapshot.contextWindow) : "?";
  const pctColor: Parameters<Theme["fg"]>[0] =
    snapshot.contextPercent !== null && snapshot.contextPercent > 90
      ? "error"
      : snapshot.contextPercent !== null && snapshot.contextPercent > 70
        ? "warning"
        : "accent";
  lines.push(`${fg("muted", "Context:")} ${fg(pctColor, pctStr)} (${usedStr} / ${winStr})`);

  const tokenParts: string[] = [
    `↑${formatTokens(snapshot.usageTotals.input)} in`,
    `↓${formatTokens(snapshot.usageTotals.output)} out`,
    `R${formatTokens(snapshot.usageTotals.cacheRead)} read`,
    `W${formatTokens(snapshot.usageTotals.cacheWrite)} write`,
  ];
  lines.push(`${fg("muted", "Tokens:")}  ${tokenParts.join(" · ")}`);

  const hasCache = snapshot.usageTotals.cacheRead > 0 || snapshot.usageTotals.cacheWrite > 0;
  const cacheHitText =
    hasCache && snapshot.latestCacheHitRate !== undefined
      ? `${snapshot.latestCacheHitRate.toFixed(1)}%`
      : "n/a";
  const costText = `$${snapshot.usageTotals.cost.toFixed(3)}${snapshot.usingSubscription ? " (subscription)" : ""}`;
  lines.push(`${fg("muted", "Cache:")}   ${cacheHitText}   ${fg("muted", "Cost:")} ${costText}`);

  if (snapshot.autoCompactEnabled) {
    const reserve = snapshot.reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
    let thresholdText = "enabled";
    if (snapshot.contextWindow > 0 && reserve >= 0 && reserve < snapshot.contextWindow) {
      const thresholdPct = ((snapshot.contextWindow - reserve) / snapshot.contextWindow) * 100;
      thresholdText = `enabled @ ${thresholdPct.toFixed(1)}% (${formatTokens(snapshot.contextWindow - reserve)})`;
    }
    lines.push(`${fg("muted", "Compact:")} ${thresholdText}`);
  } else {
    lines.push(`${fg("muted", "Compact:")} disabled`);
  }

  // Last, because a small terminal cuts the end.
  const split = costSplit(snapshot.usageTotals);
  const labelWidth = Math.max(0, ...split.map(({ label }) => label.length));
  for (const { label, cost } of split) lines.push(`  ${fg("muted", label.padEnd(labelWidth))}  ${cost}`);

  return {
    title: "Context & Usage",
    lines,
  };
}

interface FooterRenderedSpan {
  slot: FooterTooltipSlot;
  y: number;
  startCol: number;
  endCol: number;
}

/**
 * Create a `ctx.ui.setFooter(...)` factory preserving Pi's standard top lines
 * (`pwd` + git branch/session name, and token/cost/context/model/thinking stats)
 * while splitting extension status slots cleanly across 2 lines.
 */
export function createTwoLineFooterFactory(
  pi: Partial<Pick<ExtensionAPI, "getSettings" | "getThinkingLevel" | "events">>,
  ctx: any,
  onDispose?: () => void,
): (tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose(): void } {
  return (tui, theme, footerData) => {
    let disposed = false;
    const detachTooltip = attachTooltipTui(tui, theme);
    const unsub = footerData.onBranchChange(() => {
      if (!disposed) tui.requestRender();
    });
    let cachedUsage: CachedSessionUsage | null = null;
    const unsubUsage =
      typeof pi.events?.on === "function"
        ? pi.events.on("pidash:usage-recorded", () => {
            if (disposed) return;
            cachedUsage = null;
            tui.requestRender();
          })
        : undefined;
    let renderedSpans: FooterRenderedSpan[] = [];
    let latestContextSnapshot: ContextTooltipSnapshot | null = null;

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

    const resolveSlotContent = (slot: FooterTooltipSlot): TooltipContent | null => {
      const customProvider = slotTooltipProviders.get(slot);
      if (customProvider) {
        try {
          return customProvider(theme, tui.terminal?.rows, tui.terminal?.columns) ?? null;
        } catch (err) {
          log.warn("footer_slot_tooltip_failed", {
            slot,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        }
      }
      if (slot === "ctx" && latestContextSnapshot) {
        return buildContextFooterTooltip(latestContextSnapshot, theme);
      }
      return null;
    };

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        unsub();
        if (typeof unsubUsage === "function") unsubUsage();
        detachTooltip();
        onDispose?.();
      },
      invalidate() {
        cachedUsage = null;
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (disposed) return undefined;
        const matched = renderedSpans.find(
          (span) => span.y === event.y && event.x >= span.startCol && event.x < span.endCol,
        );
        if (event.type === "move") {
          if (!matched) {
            dismissTooltip({ onlyUnpinned: true });
            return undefined;
          }
          const content = resolveSlotContent(matched.slot);
          if (!content) {
            dismissTooltip({ onlyUnpinned: true });
            return undefined;
          }
          const originX = event.screenX - event.x;
          const originY = event.screenY - event.y;
          const shown = showTooltip({
            triggerId: `footer:${matched.slot}`,
            content,
            anchor: {
              screenX: event.screenX,
              screenY: event.screenY,
              triggerRect: triggerRectFromMouseEvent(event, {
                x: originX + matched.startCol,
                y: originY + matched.y,
                width: Math.max(1, matched.endCol - matched.startCol),
                height: 1,
              }),
            },
            tui,
            theme,
          });
          return shown ? { handled: true, render: false } : undefined;
        }
        if (event.type === "click" && event.button === "left" && matched) {
          const content = resolveSlotContent(matched.slot);
          if (!content) return undefined;
          const originX = event.screenX - event.x;
          const originY = event.screenY - event.y;
          togglePinnedTooltip({
            triggerId: `footer:${matched.slot}`,
            content,
            anchor: {
              screenX: event.screenX,
              screenY: event.screenY,
              triggerRect: triggerRectFromMouseEvent(event, {
                x: originX + matched.startCol,
                y: originY + matched.y,
                width: Math.max(1, matched.endCol - matched.startCol),
                height: 1,
              }),
            },
            tui,
            theme,
          });
          return { handled: true };
        }
        return undefined;
      },
      render(width: number): string[] {
        if (width <= 0) {
          renderedSpans = [];
          return [];
        }
        const dimEllipsis = theme.fg("dim", "...");
        const { lines: statusLines, spans: statusSpans } = formatExtensionStatusLinesWithSpans(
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
        let reserveTokens: number | undefined;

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
            if (typeof settings?.compaction?.reserveTokens === "number") {
              reserveTokens = settings.compaction.reserveTokens;
            }
            reserveTokens = resolveReserveTokens(cwd, model, reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS);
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

        latestContextSnapshot = {
          usageTotals: { ...usageTotals },
          latestCacheHitRate,
          contextTokens: contextUsage?.tokens ?? null,
          contextWindow,
          contextPercent: contextUsage?.percent ?? null,
          usingSubscription,
          autoCompactEnabled,
          reserveTokens,
        };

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

        const beforeCtxWidth =
          statsParts.length > 0 ? visibleWidth(statsParts.join(" ")) + 1 : 0;

        const autoIndicator = autoCompactEnabled ? " (auto)" : "";
        const contextPercentDisplay =
          contextPercent === "?"
            ? `?/${formatTokens(contextWindow)}${autoIndicator}`
            : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
        const ctxDisplayWidth = visibleWidth(contextPercentDisplay);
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

        const nextSpans: FooterRenderedSpan[] = [];
        if (beforeCtxWidth < statsLeftWidth) {
          const ctxEndCol = Math.min(statsLeftWidth, beforeCtxWidth + ctxDisplayWidth);
          if (ctxEndCol > beforeCtxWidth) {
            nextSpans.push({ slot: "ctx", y: 1, startCol: beforeCtxWidth, endCol: ctxEndCol });
          }
        }
        for (const span of statusSpans) {
          const slot = STATUS_KEY_TO_TOOLTIP_SLOT.get(span.key);
          if (slot) {
            nextSpans.push({
              slot,
              y: 2 + span.lineIndex,
              startCol: span.startCol,
              endCol: span.endCol,
            });
          }
        }
        renderedSpans = nextSpans;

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

export interface TwoLineFooterHandle {
  /** True while this extension's footer has not been disposed/replaced by another footer. */
  isOwned(): boolean;
  /** Restore Pi's built-in footer only if this extension still owns the active footer. */
  clear(): void;
}

/**
 * Install the 2-line extension-status footer when running in an interactive TUI session.
 * Skips subagents, oneshot invocations, non-TUI modes (`rpc`/`json`/`print`), and stale contexts.
 * Returns an ownership handle so shutdown only restores Pi's built-in footer when no other
 * extension has replaced our footer in the meantime.
 */
export function installTwoLineFooter(
  pi: Partial<Pick<ExtensionAPI, "getSettings" | "getThinkingLevel" | "events">>,
  ctx: any,
  opts?: { argv?: string[]; env?: NodeJS.ProcessEnv },
): TwoLineFooterHandle | null {
  const env = opts?.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD === "1") {
    log.debug("footer_install_skipped_subagent");
    return null;
  }
  if (isPiOneshotInvocation(opts?.argv)) {
    log.debug("footer_install_skipped_oneshot");
    return null;
  }
  if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) {
    log.debug("footer_install_skipped_no_ui");
    return null;
  }
  if (ctx.mode && ctx.mode !== "tui") {
    log.debug("footer_install_skipped_non_tui", { mode: ctx.mode });
    return null;
  }
  let owned = true;
  try {
    ctx.ui.setFooter(
      createTwoLineFooterFactory(pi, ctx, () => {
        owned = false;
      }),
    );
    log.info("two_line_footer_installed");
  } catch (e: unknown) {
    owned = false;
    log.warn("two_line_footer_install_failed", { error: String(e) });
    return null;
  }
  return {
    isOwned: () => owned,
    clear: () => {
      if (!owned) {
        log.debug("two_line_footer_clear_skipped_not_owned");
        return;
      }
      owned = false;
      clearTwoLineFooter(ctx);
    },
  };
}

/** Restore Pi's built-in footer on shutdown without throwing on stale contexts. */
export function clearTwoLineFooter(ctx: any): void {
  if (!isLiveExtensionCtx(ctx)) return;
  try {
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
