/**
 * Shared floating TUI hover/click-pin tooltip controller for Pi 1.7.0+.
 *
 * Uses Pi's native non-capturing overlays (`tui.showOverlay(..., { nonCapturing: true })`)
 * and normalized mouse events (`Component.handleMouse(event)`) to display a single bounded,
 * bordered floating tooltip at a time without stealing keyboard focus.
 *
 * - Hover (`event.type === "move"`) shows/updates tooltips in terminals with all-motion tracking.
 * - Click-pin toggle provides a fallback for tmux/zellij/screen (button-motion tracking only).
 * - Moving outside trigger bounds, wheel scrolling, focus-out, clicking outside a pinned tooltip,
 *   `Esc`, or any keypress dismisses cleanly.
 * - Strictly no-op when headless/RPC/subagent (`!hasInteractiveTui(ctx)` or no attached `TUI`).
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  allocateImageId,
  deleteKittyImage,
  getCapabilities,
  isKeyRelease,
  Key,
  matchesKey,
  renderImage,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type OverlayHandle,
  type TUI,
  type TuiInputListener,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { hasInteractiveTui } from "./live-ctx.js";
import { createLogger } from "./logger.js";

const log = createLogger("tui-tooltip");

const DEFAULT_MAX_WIDTH = 72;
const DEFAULT_MAX_LINES = 15;
const DEFAULT_PREVIEW_MAX_LINES = 14;
const MIN_BOX_WIDTH = 16;

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const LEGACY_MOUSE_PREFIX = "\x1b[M";
const FOCUS_OUT = "\x1b[O";
const FOCUS_IN = "\x1b[I";

/** Screen-space rectangle (zero-based terminal columns and rows). */
export interface TooltipRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Anchor coordinates for placing a floating tooltip near a trigger. */
export interface TooltipAnchor {
  /** Absolute terminal column of the pointer (zero-based). */
  screenX: number;
  /** Absolute terminal row of the pointer (zero-based). */
  screenY: number;
  /** Screen-space bounding box of the hovered/clicked trigger. */
  triggerRect?: TooltipRect;
}

/** Optional inline terminal image rendered when the terminal supports Kitty/iTerm2 graphics. */
export interface TooltipImage {
  base64: string;
  widthPx: number;
  heightPx: number;
  maxWidthCells: number;
  maxHeightCells?: number;
}

/** Structured content rendered inside a floating tooltip box. */
export interface TooltipContent {
  title: string;
  lines: readonly string[];
  image?: TooltipImage;
  footerHint?: string;
  maxWidth?: number;
  maxLines?: number;
}

/** Request payload to show or toggle a tooltip. */
export interface TooltipRequest {
  triggerId: string;
  content: TooltipContent;
  anchor: TooltipAnchor;
  tui?: TUI;
  theme?: Theme;
  /** Optional ExtensionContext; when supplied and `!hasInteractiveTui(ctx)`, becomes a strict no-op. */
  ctx?: unknown;
}

/** Parsed SGR mouse escape sequence (zero-based coordinates). */
export interface SgrMouseEvent {
  button: number;
  x: number;
  y: number;
  release: boolean;
  isMotion: boolean;
  isWheel: boolean;
  isMove: boolean;
  isPress: boolean;
}

/** Parse an SGR mouse sequence (`\x1b[<btn;col;rowM` or `m`) into zero-based coordinates. */
export function parseSgrMouseSequence(data: string): SgrMouseEvent | null {
  const match = SGR_MOUSE_RE.exec(data);
  if (!match) return null;
  const button = Number.parseInt(match[1], 10);
  const x = Number.parseInt(match[2], 10) - 1;
  const y = Number.parseInt(match[3], 10) - 1;
  const release = match[4] === "m";
  const isWheel = (button & 64) !== 0;
  const isMotion = !isWheel && (button & 32) !== 0;
  const isMove = !release && isMotion && (button & 3) === 3;
  const isPress = !release && !isWheel && !isMotion;
  return { button, x, y, release, isMotion, isWheel, isMove, isPress };
}

function isAnyMouseSequence(data: string): boolean {
  return SGR_MOUSE_RE.test(data) || (data.length === 6 && data.startsWith(LEGACY_MOUSE_PREFIX));
}

/** Check whether a zero-based screen coordinate falls within `rect`. */
export function isPointInRect(x: number, y: number, rect: TooltipRect): boolean {
  return (
    x >= rect.x &&
    x < rect.x + Math.max(1, rect.width) &&
    y >= rect.y &&
    y < rect.y + Math.max(1, rect.height)
  );
}

/** Compute screen-space trigger bounds from a component's normalized `TuiMouseEvent`. */
export function triggerRectFromMouseEvent(
  event: TuiMouseEvent,
  override?: Partial<TooltipRect>,
): TooltipRect {
  const originX = event.screenX - event.x;
  const originY = event.screenY - event.y;
  return {
    x: override?.x ?? originX,
    y: override?.y ?? originY,
    width: Math.max(1, override?.width ?? event.width),
    height: Math.max(1, override?.height ?? event.height),
  };
}

/**
 * Place a floating tooltip cleanly inside `(termWidth, termHeight)` near `anchor`.
 * Prefers above the trigger when near the bottom (footer / lower rows), flipping below
 * when there is insufficient room above, and clamps within terminal margins.
 */
export function computeTooltipPlacement(
  boxWidth: number,
  boxHeight: number,
  anchor: TooltipAnchor,
  termWidth: number,
  termHeight: number,
): { row: number; col: number } {
  const safeTermW = Math.max(1, Math.floor(termWidth));
  const safeTermH = Math.max(1, Math.floor(termHeight));
  const safeBoxW = Math.max(1, Math.min(boxWidth, safeTermW));
  const safeBoxH = Math.max(1, Math.min(boxHeight, safeTermH));

  const rect = anchor.triggerRect ?? {
    x: anchor.screenX,
    y: anchor.screenY,
    width: 1,
    height: 1,
  };

  const spaceAbove = rect.y;
  const belowRow = rect.y + Math.max(1, rect.height);
  const spaceBelow = safeTermH - belowRow;

  let row: number;
  if (spaceAbove >= safeBoxH) {
    row = rect.y - safeBoxH;
  } else if (spaceBelow >= safeBoxH) {
    row = belowRow;
  } else if (spaceAbove >= spaceBelow) {
    row = Math.max(0, rect.y - safeBoxH);
  } else {
    row = Math.min(Math.max(0, safeTermH - safeBoxH), belowRow);
  }
  row = Math.max(0, Math.min(row, Math.max(0, safeTermH - safeBoxH)));

  const marginX = safeTermW - safeBoxW >= 2 ? 1 : 0;
  const maxCol = Math.max(marginX, safeTermW - safeBoxW - marginX);
  let col = rect.x;
  if (col > maxCol) col = maxCol;
  if (col < marginX) col = marginX;

  return { row, col };
}

function stripUnsafeControl(value: string): string {
  // Preserve valid CSI SGR color/style sequences (\x1b[...m) while stripping OSC, non-SGR CSI,
  // private CSI-m, 2-byte ESC sequences, stray ESC bytes, and C0/C1 controls (preserving \n and \t).
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-ln-~]/g, "")
    .replace(/\x1b\[(?![0-9;:]*m)[0-?]*[ -/]*m/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\x1b(?!\[[0-9;:]*m)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g, "");
}

function styleFg(theme: Theme | undefined, color: Parameters<Theme["fg"]>[0], text: string): string {
  if (!theme) return text;
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

function styleBold(theme: Theme | undefined, text: string): string {
  if (!theme) return text;
  try {
    return theme.bold(text);
  } catch {
    return text;
  }
}

export interface RenderedTooltipBox {
  lines: string[];
  width: number;
  height: number;
  imageId?: number;
}

function buildTopBorder(theme: Theme | undefined, safeTitle: string, topInnerCols: number): string {
  if (safeTitle && topInnerCols >= 4) {
    const maxTitleCols = Math.max(1, topInnerCols - 4);
    const trimmedTitle = truncateToWidth(safeTitle, maxTitleCols, "…");
    const titleToken = ` ${trimmedTitle} `;
    const rightDashes = Math.max(0, topInnerCols - 1 - visibleWidth(titleToken));
    return (
      styleFg(theme, "border", "╭─") +
      styleFg(theme, "accent", styleBold(theme, titleToken)) +
      styleFg(theme, "border", `${"─".repeat(rightDashes)}╮`)
    );
  }
  return styleFg(theme, "border", `╭${"─".repeat(topInnerCols)}╮`);
}

/**
 * Render a compact bordered tooltip box (`╭─ Title ─╮ ... ╰───╯`) clamped strictly to
 * `(maxWidth, maxLines)` using ANSI-aware `visibleWidth`, `wrapTextWithAnsi`, and `truncateToWidth`.
 * When `content.image` is supplied and the terminal advertises inline image support via Pi's
 * generic capability API (`kitty` or `iterm2`), renders a tight bordered inline-image box and
 * falls back seamlessly to `content.lines` otherwise.
 */
export function renderTooltipBox(
  content: TooltipContent,
  opts: {
    maxWidth: number;
    maxLines: number;
    pinned?: boolean;
    theme?: Theme;
    imageId?: number;
  },
): RenderedTooltipBox {
  const theme = opts.theme;
  const safeMaxWidth = Math.max(6, Math.floor(opts.maxWidth));
  const safeMaxLines = Math.max(1, Math.floor(opts.maxLines));
  // Box chrome: 1 col left border + 1 space padding + content + 1 space padding + 1 col right border = 4 cols
  const maxInnerWidth = Math.max(1, safeMaxWidth - 4);

  const safeTitle = stripUnsafeControl(content.title).replace(/[\r\n\t]+/g, " ").trim();
  const rawFooter = opts.pinned
    ? (content.footerHint ? `${content.footerHint} · pinned · Esc close` : "pinned · click again or Esc to close")
    : content.footerHint;
  const safeFooter = rawFooter ? stripUnsafeControl(rawFooter).replace(/[\r\n\t]+/g, " ").trim() : "";

  if (content.image) {
    const caps = getCapabilities();
    if (caps.images) {
      const imgMaxWidthCells = Math.max(1, Math.min(content.image.maxWidthCells, maxInnerWidth));
      const imgMaxHeightCells =
        content.image.maxHeightCells !== undefined
          ? Math.max(1, Math.min(content.image.maxHeightCells, safeMaxLines))
          : safeMaxLines;
      const imageId = caps.images === "kitty" ? (opts.imageId ?? allocateImageId()) : undefined;
      const renderedImg = renderImage(
        content.image.base64,
        { widthPx: content.image.widthPx, heightPx: content.image.heightPx },
        {
          maxWidthCells: imgMaxWidthCells,
          maxHeightCells: imgMaxHeightCells,
          imageId,
          moveCursor: false,
        },
      );
      if (renderedImg) {
        const titleWidth = safeTitle ? visibleWidth(safeTitle) + 2 : 0;
        const innerWidth = Math.min(maxInnerWidth, Math.max(renderedImg.columns, titleWidth));
        const boxWidth = innerWidth + 4;
        const topInnerCols = boxWidth - 2;
        const topBorder = buildTopBorder(theme, safeTitle, topInnerCols);
        const leftEdge = `${styleFg(theme, "border", "│")} `;
        const rightEdge = ` ${styleFg(theme, "border", "│")}`;
        const blankRow = `${leftEdge}${" ".repeat(innerWidth)}${rightEdge}`;
        const out: string[] = [topBorder];

        if (caps.images === "kitty") {
          out.push(`${leftEdge}${renderedImg.sequence}${" ".repeat(innerWidth)}${rightEdge}`);
          for (let i = 1; i < renderedImg.rows; i++) {
            out.push(blankRow);
          }
        } else {
          // Matches pi-tui/dist/components/image.js: clear rows 0..rows-2 first, then move up on last row.
          for (let i = 0; i < renderedImg.rows - 1; i++) {
            out.push(blankRow);
          }
          const rowOffset = renderedImg.rows - 1;
          const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
          const trailSpaces = Math.max(0, innerWidth - renderedImg.columns);
          out.push(`${leftEdge}${moveUp}${renderedImg.sequence}${" ".repeat(trailSpaces)}${rightEdge}`);
        }

        if (opts.pinned && safeFooter) {
          const footerDisplay = styleFg(theme, "dim", truncateToWidth(safeFooter, innerWidth, "…"));
          out.push(`${leftEdge}${truncateToWidth(footerDisplay, innerWidth, "…", true)}${rightEdge}`);
        }

        out.push(styleFg(theme, "border", `╰${"─".repeat(topInnerCols)}╯`));
        return {
          lines: out,
          width: boxWidth,
          height: out.length,
          ...(renderedImg.imageId !== undefined ? { imageId: renderedImg.imageId } : {}),
        };
      }
    }
  }

  const wrappedBody: string[] = [];
  // Bound wrapping work strictly to O(maxLines * maxWidth) so huge single-line previews never stall hover.
  const maxCharsPerSourceLine = Math.max(maxInnerWidth * (safeMaxLines + 2) * 2, 2048);
  let truncatedByBudget = false;
  let remainingSourceLines = 0;

  outer: for (let rawIdx = 0; rawIdx < content.lines.length; rawIdx++) {
    const rawLine = String(content.lines[rawIdx] ?? "");
    const rawSubLines = rawLine.replace(/\r/g, "").split("\n");
    for (let subIdx = 0; subIdx < rawSubLines.length; subIdx++) {
      if (wrappedBody.length > safeMaxLines) {
        truncatedByBudget = true;
        remainingSourceLines += rawSubLines.length - subIdx;
        remainingSourceLines += content.lines.length - rawIdx - 1;
        break outer;
      }
      let sub = rawSubLines[subIdx];
      let subClipped = false;
      if (sub.length > maxCharsPerSourceLine) {
        sub = sub.slice(0, maxCharsPerSourceLine);
        // Avoid cutting mid-escape sequence at the slice boundary
        sub = sub.replace(/\x1b(?:\[[0-9;]*)?$/, "");
        subClipped = true;
      }
      const cleaned = stripUnsafeControl(sub);
      if (cleaned.length === 0) {
        wrappedBody.push("");
      } else {
        const parts = wrapTextWithAnsi(cleaned, maxInnerWidth);
        if (parts.length === 0) {
          wrappedBody.push("");
        } else {
          for (const part of parts) {
            wrappedBody.push(part);
            if (wrappedBody.length > safeMaxLines) {
              truncatedByBudget = true;
              break;
            }
          }
        }
      }
      if (subClipped) {
        truncatedByBudget = true;
      }
    }
  }

  let bodyLines = wrappedBody;
  if (bodyLines.length > safeMaxLines || truncatedByBudget) {
    const keep = Math.max(0, safeMaxLines - 1);
    const hiddenWrapped = Math.max(0, bodyLines.length - keep);
    const hiddenTotal = hiddenWrapped + remainingSourceLines;
    const moreLabel =
      hiddenTotal > 0 && !truncatedByBudget
        ? `… (+${hiddenTotal} more ${hiddenTotal === 1 ? "line" : "lines"})`
        : hiddenTotal > 0
          ? `… (+${hiddenTotal}+ more lines)`
          : "… (truncated)";
    bodyLines = [
      ...bodyLines.slice(0, keep),
      styleFg(theme, "dim", moreLabel),
    ];
  }
  if (bodyLines.length === 0) {
    bodyLines = [styleFg(theme, "dim", "(empty)")];
  }

  const footerDisplay = safeFooter
    ? styleFg(theme, "dim", truncateToWidth(safeFooter, maxInnerWidth, "…"))
    : "";

  const titleLabelWidth = safeTitle ? visibleWidth(safeTitle) + 2 : 0;
  let naturalInnerWidth = Math.min(maxInnerWidth, titleLabelWidth);
  for (const line of bodyLines) {
    naturalInnerWidth = Math.max(naturalInnerWidth, Math.min(maxInnerWidth, visibleWidth(line)));
  }
  if (footerDisplay) {
    naturalInnerWidth = Math.max(naturalInnerWidth, Math.min(maxInnerWidth, visibleWidth(footerDisplay)));
  }
  const minInner = Math.min(maxInnerWidth, Math.max(1, MIN_BOX_WIDTH - 4));
  const innerWidth = Math.max(minInner, Math.min(maxInnerWidth, naturalInnerWidth));
  const boxWidth = innerWidth + 4;

  // Top border: ╭─ Title ────╮
  const topInnerCols = boxWidth - 2;
  const topBorder = buildTopBorder(theme, safeTitle, topInnerCols);

  const leftEdge = `${styleFg(theme, "border", "│")} `;
  const rightEdge = ` ${styleFg(theme, "border", "│")}`;
  const out: string[] = [topBorder];

  for (const line of bodyLines) {
    const fitted = truncateToWidth(line, innerWidth, "…", true);
    out.push(`${leftEdge}${fitted}${rightEdge}`);
  }

  if (footerDisplay) {
    const fittedFooter = truncateToWidth(footerDisplay, innerWidth, "…", true);
    out.push(`${leftEdge}${fittedFooter}${rightEdge}`);
  }

  out.push(styleFg(theme, "border", `╰${"─".repeat(topInnerCols)}╯`));

  return { lines: out, width: boxWidth, height: out.length };
}

/**
 * Build bounded floating preview content (~12–15 wrapped lines) from arbitrary card/result text.
 * Strips ANSI/control characters, trims leading/trailing blank lines, and returns `null` when empty.
 */
export function buildPreviewTooltipContent(
  title: string,
  text: string,
  opts?: { maxLines?: number; maxWidth?: number; subtitle?: string; footerHint?: string },
): TooltipContent | null {
  const maxLines = opts?.maxLines ?? DEFAULT_PREVIEW_MAX_LINES;
  const maxPreviewChars = Math.max(4096, (opts?.maxWidth ?? DEFAULT_MAX_WIDTH) * (maxLines + 4) * 2);
  const boundedInput = text.length > maxPreviewChars
    ? `${text.slice(0, maxPreviewChars).replace(/\x1b(?:\[[0-9;]*)?$/, "")}\n… (preview truncated)`
    : text;
  const cleaned = stripUnsafeControl(boundedInput).replace(/\r\n?/g, "\n");
  const rawLines = cleaned.split("\n");
  while (rawLines.length > 0 && rawLines[0].trim().length === 0) rawLines.shift();
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim().length === 0) rawLines.pop();
  if (rawLines.length === 0) return null;

  const lines: string[] = [];
  if (opts?.subtitle) {
    lines.push(opts.subtitle);
  }
  // Cap raw input lines generously before render-time wrapping caps exact rendered rows.
  const sliceLimit = Math.max(maxLines + 8, 24);
  if (rawLines.length > sliceLimit) {
    lines.push(...rawLines.slice(0, sliceLimit));
    lines.push(`… (+${rawLines.length - sliceLimit} more source lines)`);
  } else {
    lines.push(...rawLines);
  }

  return {
    title,
    lines,
    maxLines,
    ...(opts?.maxWidth !== undefined ? { maxWidth: opts.maxWidth } : {}),
    ...(opts?.footerHint !== undefined ? { footerHint: opts.footerHint } : {}),
  };
}

interface ActiveTooltipState {
  triggerId: string;
  pinned: boolean;
  triggerRect: TooltipRect;
  handle: OverlayHandle;
  tui: TUI;
  renderedLines: string[];
  row: number;
  col: number;
  boxWidth: number;
  boxHeight: number;
  imageId?: number;
  imageBase64?: string;
}

function deleteTooltipKittyImage(tui: TUI, imageId: number | undefined): void {
  if (imageId === undefined) return;
  try {
    tui.terminal?.write?.(deleteKittyImage(imageId));
  } catch (err) {
    log.debug("tooltip_kitty_image_delete_failed", {
      imageId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

class StaticTooltipComponent implements Component {
  private lines: readonly string[];

  constructor(lines: readonly string[]) {
    this.lines = lines;
  }

  setLines(lines: readonly string[]): void {
    this.lines = lines;
  }

  render(_width: number): readonly string[] {
    return this.lines;
  }

  invalidate(): void {}
}

/**
 * Register a passive non-consuming listener on `tui`. When Pi's `TuiBase` exposes its
 * `inputListeners` Set, inserts at the front so SGR pointer-move events outside trigger
 * bounds are observed before `TuiAltScreen.handleViewportInput` consumes them, without
 * ever consuming mouse/wheel/focus events. Falls back cleanly to `tui.addInputListener`.
 */
function addPassiveFrontInputListener(tui: TUI, listener: TuiInputListener): () => void {
  if (typeof tui.addInputListener !== "function") {
    return () => {};
  }
  const unsub = tui.addInputListener(listener);
  try {
    const rawSet = (tui as unknown as { inputListeners?: unknown }).inputListeners;
    if (rawSet instanceof Set && rawSet.has(listener) && rawSet.size > 1) {
      const existing = [...rawSet].filter((fn) => fn !== listener);
      rawSet.clear();
      rawSet.add(listener);
      for (const fn of existing) rawSet.add(fn);
    }
  } catch (err) {
    log.debug("input_listener_front_reorder_skipped", { error: err instanceof Error ? err.message : String(err) });
  }
  return () => {
    try {
      unsub();
    } catch {
      // Best-effort cleanup during shutdown.
    }
  };
}

/**
 * Single-active floating tooltip controller backed by Pi's non-capturing overlay stack.
 */
export class TuiTooltipController {
  private tui: TUI | null = null;
  private theme: Theme | undefined = undefined;
  private unsubscribeInput: (() => void) | null = null;
  private listenerTui: TUI | null = null;
  private active: ActiveTooltipState | null = null;
  private activeComponent: StaticTooltipComponent | null = null;

  /** Attach a live `TUI` handle (typically on footer install). Returns a scoped detach callback. */
  attach(tui: TUI, theme?: Theme): () => void {
    if (this.tui === tui) {
      if (theme) this.theme = theme;
      this.ensureInputListener(tui);
      return () => this.detach(tui);
    }
    if (this.tui) {
      this.detach(this.tui);
    }
    this.tui = tui;
    this.theme = theme;
    this.ensureInputListener(tui);
    log.debug("tooltip_tui_attached");
    return () => this.detach(tui);
  }

  /** Detach the live `TUI` handle (no-op if a different `TUI` has already replaced it). */
  detach(tui?: TUI): void {
    if (tui && this.tui && this.tui !== tui) return;
    this.dismiss();
    this.removeInputListener();
    this.tui = null;
    this.theme = undefined;
    log.debug("tooltip_tui_detached");
  }

  /** True when a live `TUI` handle is attached. */
  isAttached(): boolean {
    return this.tui !== null;
  }

  /** Snapshot of the currently active tooltip state, or `null` if hidden. */
  getActiveState(): { triggerId: string; pinned: boolean; triggerRect: TooltipRect; row: number; col: number; width: number; height: number } | null {
    if (!this.active) return null;
    return {
      triggerId: this.active.triggerId,
      pinned: this.active.pinned,
      triggerRect: { ...this.active.triggerRect },
      row: this.active.row,
      col: this.active.col,
      width: this.active.boxWidth,
      height: this.active.boxHeight,
    };
  }

  private ensureInputListener(tui: TUI): void {
    if (this.listenerTui === tui && this.unsubscribeInput) return;
    this.removeInputListener();
    this.listenerTui = tui;
    this.unsubscribeInput = addPassiveFrontInputListener(tui, (data) => this.onTerminalInput(data));
  }

  private removeInputListener(): void {
    if (this.unsubscribeInput) {
      this.unsubscribeInput();
      this.unsubscribeInput = null;
    }
    this.listenerTui = null;
  }

  private onTerminalInput(data: string): { consume?: boolean } | undefined {
    if (!this.active || !data) return undefined;

    if (data === FOCUS_IN) return undefined;
    if (data === FOCUS_OUT) {
      if (!this.active.pinned) {
        this.dismiss();
      }
      return undefined;
    }

    const sgr = parseSgrMouseSequence(data);
    if (sgr) {
      if (sgr.isWheel) {
        if (!this.active.pinned) this.dismiss();
        return undefined;
      }
      if (sgr.isMove) {
        if (!this.active.pinned && !isPointInRect(sgr.x, sgr.y, this.active.triggerRect)) {
          this.dismiss();
        }
        return undefined;
      }
      if (sgr.isPress && this.active.pinned) {
        const insideTrigger = isPointInRect(sgr.x, sgr.y, this.active.triggerRect);
        const overlayBounds = this.active.handle.getBounds?.();
        const insideOverlay = overlayBounds
          ? isPointInRect(sgr.x, sgr.y, {
              x: overlayBounds.col,
              y: overlayBounds.row,
              width: overlayBounds.width,
              height: overlayBounds.height,
            })
          : isPointInRect(sgr.x, sgr.y, {
              x: this.active.col,
              y: this.active.row,
              width: this.active.boxWidth,
              height: this.active.boxHeight,
            });
        if (!insideTrigger && !insideOverlay) {
          this.dismiss();
        }
      }
      return undefined;
    }

    if (isAnyMouseSequence(data)) return undefined;
    if (isKeyRelease(data)) return undefined;

    if (data === "\x1b" || matchesKey(data, Key.escape)) {
      const wasPinned = this.active.pinned;
      this.dismiss();
      return wasPinned ? { consume: true } : undefined;
    }

    // Any other keypress dismisses the tooltip without consuming the keystroke.
    this.dismiss();
    return undefined;
  }

  /**
   * Show (or update) the single active floating tooltip.
   * Returns `true` when displayed/updated, `false` when suppressed (headless, pinned other trigger, etc.).
   */
  show(request: TooltipRequest, opts?: { pinned?: boolean }): boolean {
    if (request.ctx !== undefined && !hasInteractiveTui(request.ctx)) {
      return false;
    }
    const tui = request.tui ?? this.tui;
    if (!tui || typeof tui.showOverlay !== "function") {
      return false;
    }
    const pinned = opts?.pinned === true;

    // Never clobber or unpin a user-pinned tooltip on passive hover (same or different trigger).
    if (!pinned && this.active?.pinned) {
      return false;
    }

    this.ensureInputListener(tui);

    const theme = request.theme ?? this.theme;
    const termWidth = Math.max(1, tui.terminal?.columns || 80);
    const termHeight = Math.max(1, tui.terminal?.rows || 24);

    const maxWidth = Math.max(
      6,
      Math.min(request.content.maxWidth ?? DEFAULT_MAX_WIDTH, Math.max(6, termWidth - 2)),
    );
    const reservedChromeRows = 2 + (pinned || request.content.footerHint ? 1 : 0);
    const maxLines = Math.max(
      1,
      Math.min(
        request.content.maxLines ?? DEFAULT_MAX_LINES,
        Math.max(1, termHeight - reservedChromeRows - 1),
      ),
    );

    const reuseImageId =
      this.active &&
      this.active.tui === tui &&
      this.active.triggerId === request.triggerId &&
      this.active.pinned === pinned &&
      this.active.imageId !== undefined &&
      request.content.image !== undefined &&
      this.active.imageBase64 === request.content.image.base64
        ? this.active.imageId
        : undefined;

    const rendered = renderTooltipBox(request.content, {
      maxWidth,
      maxLines,
      pinned,
      theme,
      imageId: reuseImageId,
    });
    const placement = computeTooltipPlacement(rendered.width, rendered.height, request.anchor, termWidth, termHeight);
    const triggerRect: TooltipRect = request.anchor.triggerRect
      ? { ...request.anchor.triggerRect }
      : { x: request.anchor.screenX, y: request.anchor.screenY, width: 1, height: 1 };

    // Fast path: same trigger, same TUI, same geometry & pin state — update lines in place or skip.
    if (
      this.active &&
      this.activeComponent &&
      this.active.tui === tui &&
      this.active.triggerId === request.triggerId &&
      this.active.pinned === pinned &&
      this.active.row === placement.row &&
      this.active.col === placement.col &&
      this.active.boxWidth === rendered.width &&
      this.active.boxHeight === rendered.height
    ) {
      this.active.triggerRect = triggerRect;
      const sameLines =
        this.active.renderedLines.length === rendered.lines.length &&
        this.active.renderedLines.every((line, i) => line === rendered.lines[i]);
      if (!sameLines) {
        if (this.active.imageId !== undefined && this.active.imageId !== rendered.imageId) {
          deleteTooltipKittyImage(tui, this.active.imageId);
        }
        this.active.renderedLines = rendered.lines;
        this.active.imageId = rendered.imageId;
        this.active.imageBase64 = rendered.imageId !== undefined ? request.content.image?.base64 : undefined;
        this.activeComponent.setLines(rendered.lines);
        try {
          tui.requestRender();
        } catch {
          // Best-effort render during shutdown.
        }
      }
      return true;
    }

    // Enforce single active tooltip globally: close any previous overlay before creating the next.
    this.hideActiveOverlayOnly();

    const component = new StaticTooltipComponent(rendered.lines);
    let handle: OverlayHandle;
    try {
      handle = tui.showOverlay(component, {
        nonCapturing: true,
        width: rendered.width,
        maxHeight: rendered.height,
        row: placement.row,
        col: placement.col,
      });
    } catch (err) {
      log.warn("tooltip_show_overlay_failed", {
        triggerId: request.triggerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    this.activeComponent = component;
    this.active = {
      triggerId: request.triggerId,
      pinned,
      triggerRect,
      handle,
      tui,
      renderedLines: rendered.lines,
      row: placement.row,
      col: placement.col,
      boxWidth: rendered.width,
      boxHeight: rendered.height,
      imageId: rendered.imageId,
      imageBase64: rendered.imageId !== undefined ? request.content.image?.base64 : undefined,
    };
    log.debug("tooltip_shown", {
      triggerId: request.triggerId,
      pinned,
      row: placement.row,
      col: placement.col,
      width: rendered.width,
      height: rendered.height,
    });
    return true;
  }

  /**
   * Toggle click-pin state for `request.triggerId` (fallback for tmux/zellij/screen).
   * Returns `true` if now pinned open, `false` if unpinned/dismissed or unavailable.
   */
  togglePin(request: TooltipRequest): boolean {
    if (this.active?.pinned && this.active.triggerId === request.triggerId) {
      this.dismiss();
      return false;
    }
    return this.show(request, { pinned: true });
  }

  /** Dismiss the active tooltip (optionally filtered by `onlyUnpinned` or `triggerId`). */
  dismiss(opts?: { onlyUnpinned?: boolean; triggerId?: string }): boolean {
    if (!this.active) return false;
    if (opts?.onlyUnpinned && this.active.pinned) return false;
    if (opts?.triggerId && this.active.triggerId !== opts.triggerId) return false;
    const triggerId = this.active.triggerId;
    this.hideActiveOverlayOnly();
    log.debug("tooltip_dismissed", { triggerId });
    return true;
  }

  /** Full cleanup for footer dispose / `session_shutdown`. */
  dispose(): void {
    this.hideActiveOverlayOnly();
    this.removeInputListener();
    this.tui = null;
    this.theme = undefined;
    log.debug("tooltip_controller_disposed");
  }

  private hideActiveOverlayOnly(): void {
    if (!this.active) return;
    const { handle, tui, imageId } = this.active;
    this.active = null;
    this.activeComponent = null;
    deleteTooltipKittyImage(tui, imageId);
    try {
      handle.hide();
    } catch (err) {
      log.debug("tooltip_hide_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export const TUI_TOOLTIP_CONTROLLER_SYMBOL = Symbol.for("pi-config:tui-tooltip-controller");
const TUI_TOOLTIP_CONTROLLER_VERSION = 2;

interface GlobalTooltipStore {
  version?: number;
  controller: TuiTooltipController;
  hoverPreviewSeq: number;
}

function getGlobalTooltipStore(): GlobalTooltipStore {
  const g = globalThis as Record<PropertyKey, unknown>;
  let store = g[TUI_TOOLTIP_CONTROLLER_SYMBOL] as GlobalTooltipStore | undefined;
  if (!store || typeof store.controller?.show !== "function" || store.version !== TUI_TOOLTIP_CONTROLLER_VERSION) {
    try {
      store?.controller?.dispose?.();
    } catch {
      // ignore stale pre-reload controller dispose failures
    }
    store = {
      version: TUI_TOOLTIP_CONTROLLER_VERSION,
      controller: new TuiTooltipController(),
      hoverPreviewSeq: store?.hoverPreviewSeq ?? 0,
    };
    g[TUI_TOOLTIP_CONTROLLER_SYMBOL] = store;
  }
  return store;
}

/** Return the process-wide single tooltip controller (shared across jiti extension graphs). */
export function getTooltipController(): TuiTooltipController {
  return getGlobalTooltipStore().controller;
}

/** Capture the live `TUI` handle on footer install; returns a detach function for `dispose()`. */
export function attachTooltipTui(tui: TUI, theme?: Theme): () => void {
  return getTooltipController().attach(tui, theme);
}

/** Clear the captured `TUI` handle and dismiss any active tooltip. */
export function detachTooltipTui(tui?: TUI): void {
  getTooltipController().detach(tui);
}

/** Show a hover tooltip via the shared global controller. */
export function showTooltip(request: TooltipRequest): boolean {
  return getTooltipController().show(request, { pinned: false });
}

/** Toggle a click-pinned tooltip via the shared global controller. */
export function togglePinnedTooltip(request: TooltipRequest): boolean {
  return getTooltipController().togglePin(request);
}

/** Dismiss the active tooltip on the shared global controller. */
export function dismissTooltip(opts?: { onlyUnpinned?: boolean; triggerId?: string }): boolean {
  return getTooltipController().dismiss(opts);
}

/** Dispose all tooltip state & listeners (call on `session_shutdown`). */
export function disposeTooltips(): void {
  getTooltipController().dispose();
}

export interface HoverPreviewOptions {
  /** Stable identifier for this card/result (auto-generated if omitted). */
  triggerId?: string;
  /** When `true`, suppresses hover preview tooltips (already expanded via `ctrl+o` or click). */
  expanded?: boolean;
  /**
   * When `true`, left-clicking a collapsed card toggles a pinned preview (for custom messages
   * without built-in click-to-expand). When `false` (default, for tool results inside Pi's
   * click-to-expand `MouseRegion`), left-click dismisses the hover tooltip and lets Pi expand.
   */
  pinOnClick?: boolean;
  /** Max wrapped lines inside the preview box (default 14). */
  maxLines?: number;
  /** Max width in columns for the preview box. */
  maxWidth?: number;
  theme?: Theme;
  tui?: TUI;
  ctx?: unknown;
  controller?: TuiTooltipController;
  /** Lazily build preview content when hovered. Returning `null`/`undefined` suppresses the tooltip. */
  getPreview: () => TooltipContent | null | undefined;
}

export function wrapHoverPreview<T extends Component>(
  component: T,
  options: HoverPreviewOptions,
): Component {
  const store = getGlobalTooltipStore();
  const triggerId = options.triggerId ?? `hover-preview:${++store.hoverPreviewSeq}`;
  const controller = options.controller ?? store.controller;

  const wrapper: Component = {
    render(width: number): readonly string[] {
      return component.render(width);
    },
    invalidate(): void {
      component.invalidate();
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (options.expanded) {
        controller.dismiss({ triggerId });
        return component.handleMouse?.(event);
      }

      if (event.type === "move") {
        const childResult = component.handleMouse?.(event);
        if (childResult?.handled) return childResult;
        const preview = options.getPreview();
        if (!preview) {
          controller.dismiss({ onlyUnpinned: true, triggerId });
          return undefined;
        }
        const content: TooltipContent = {
          ...preview,
          maxLines: preview.maxLines ?? options.maxLines ?? DEFAULT_PREVIEW_MAX_LINES,
          ...(preview.maxWidth !== undefined || options.maxWidth !== undefined
            ? { maxWidth: preview.maxWidth ?? options.maxWidth }
            : {}),
        };
        const shown = controller.show(
          {
            triggerId,
            content,
            anchor: {
              screenX: event.screenX,
              screenY: event.screenY,
              triggerRect: triggerRectFromMouseEvent(event),
            },
            tui: options.tui,
            theme: options.theme,
            ctx: options.ctx,
          },
          { pinned: false },
        );
        return shown ? { handled: true, render: false } : undefined;
      }

      if (event.type === "click" && event.button === "left") {
        if (options.pinOnClick) {
          const preview = options.getPreview();
          if (!preview) {
            controller.dismiss({ triggerId });
            return component.handleMouse?.(event);
          }
          const content: TooltipContent = {
            ...preview,
            maxLines: preview.maxLines ?? options.maxLines ?? DEFAULT_PREVIEW_MAX_LINES,
            ...(preview.maxWidth !== undefined || options.maxWidth !== undefined
              ? { maxWidth: preview.maxWidth ?? options.maxWidth }
              : {}),
          };
          controller.togglePin({
            triggerId,
            content,
            anchor: {
              screenX: event.screenX,
              screenY: event.screenY,
              triggerRect: triggerRectFromMouseEvent(event),
            },
            tui: options.tui,
            theme: options.theme,
            ctx: options.ctx,
          });
          return { handled: true };
        }
        // Let parent MouseRegion (e.g. ToolExecutionComponent click-to-expand) handle the click.
        controller.dismiss({ triggerId });
        return component.handleMouse?.(event);
      }

      return component.handleMouse?.(event);
    },
  };

  if (typeof component.handleInput === "function") {
    wrapper.handleInput = (data: string) => component.handleInput?.(data);
  }
  if (component.wantsKeyRelease !== undefined) {
    wrapper.wantsKeyRelease = component.wantsKeyRelease;
  }
  if (component.capturesViewportInput !== undefined) {
    wrapper.capturesViewportInput = component.capturesViewportInput;
  }

  return wrapper;
}
