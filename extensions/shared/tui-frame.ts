/**
 * The one frame all fullscreen lists and detail pages are drawn in: title and summary in the top border,
 * an optional side panel, the keys inside the box, and as high as its content.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { padAnsi, wrapFooterHints } from "./tui-overlay-primitives.js";

/** Below this inner width the side panel would leave too little room for the rows. */
const MIN_WIDTH_FOR_SIDE = 96;
const MIN_BODY_ROWS = 6;
/** Rows outside the body: top border, line above the keys, bottom border. */
const FRAME_ROWS = 3;

export interface FrameOptions {
  title: string;
  /** Short summary at the right end of the top border. */
  summary?: string;
  /** Key hints separated by " · ", each starting with its key. Empty when the body shows its own. */
  hints: string;
  /** One line above the hints. */
  notice?: string;
  /** Label at the right end of the bottom border, e.g. the scroll position. */
  position?: string;
  sideWidth?: number;
  /** Inner columns of further dividers that the body draws itself. */
  dividers?: readonly number[];
}

/** The widths of the list and the side panel; no side panel on narrow terminals. */
export function splitFrameWidth(width: number, wantsSide: boolean): { main: number; side: number } {
  const inner = Math.max(0, width - 2);
  if (!wantsSide || inner < MIN_WIDTH_FOR_SIDE) return { main: inner, side: 0 };
  const side = Math.floor(inner * 0.44);
  return { main: inner - side - 1, side };
}

/** Keys bright, their meaning dim, so the keys can be found at a glance. */
export function styleKeyHints(theme: Theme, line: string): string {
  return line
    .split(" · ")
    .map((hint) => {
      const space = hint.indexOf(" ");
      if (space <= 0) return theme.fg("muted", hint);
      return `${theme.fg("text", hint.slice(0, space))}${theme.fg("dim", hint.slice(space))}`;
    })
    .join(theme.fg("dim", "  "));
}

function hintLines(theme: Theme, hints: string, width: number): string[] {
  if (!hints) return [];
  return wrapFooterHints(hints, Math.max(1, width - 2), {
    indent: " ",
    style: (line) => styleKeyHints(theme, line),
  });
}

/** How many body rows fit on the screen. */
export function maxBodyRows(theme: Theme, width: number, rows: number, options: FrameOptions): number {
  return Math.max(MIN_BODY_ROWS, rows - FRAME_ROWS - (options.notice ? 1 : 0) - hintLines(theme, options.hints, width).length);
}

/** Never lower than before, so that the box does not jump while the selection moves. */
export function bodyRowsFor(content: number, max: number, before: number): number {
  return Math.min(max, Math.max(MIN_BODY_ROWS, content, before));
}

/** The text of a side panel, wrapped and cut to the height. */
export function sideLines(theme: Theme, title: string, lines: readonly string[], width: number, max: number): string[] {
  const wrapWidth = Math.max(1, width - 2);
  const wrapped = [theme.bold(theme.fg("accent", title)), "", ...lines]
    .flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, wrapWidth)));
  return wrapped.length <= max ? wrapped : [...wrapped.slice(0, max - 1), theme.fg("dim", "… Enter shows all")];
}

/** A border line that joins the dividers below or above it. */
function joined(count: number, from: number, dividers: readonly number[], joint: string): string {
  return Array.from({ length: Math.max(0, count) }, (_, i) => (dividers.includes(from + i) ? joint : "─")).join("");
}

function topBorder(theme: Theme, inner: number, title: string, summary: string | undefined, dividers: readonly number[]): string {
  const right = summary ? ` ${theme.fg("muted", truncateToWidth(summary, Math.floor(inner / 2)))} ` : "";
  const left = ` ${truncateToWidth(title, Math.max(0, inner - visibleWidth(right) - 5))} `;
  const gap = inner - 2 - visibleWidth(left) - visibleWidth(right);
  const middle = theme.fg("border", joined(gap, 1 + visibleWidth(left), dividers, "┬"));
  return theme.fg("border", "╭─") + left + middle + right + theme.fg("border", "─╮");
}

export function renderFrame(
  theme: Theme,
  width: number,
  body: readonly string[],
  side: readonly string[],
  bodyRows: number,
  options: FrameOptions,
): string[] {
  const inner = Math.max(0, width - 2);
  const sideWidth = options.sideWidth ?? 0;
  const mainWidth = sideWidth > 0 ? inner - sideWidth - 1 : inner;
  const bar = theme.fg("border", "│");
  const dividers = [...(options.dividers ?? []), ...(sideWidth > 0 ? [mainWidth] : [])];
  const out = [topBorder(theme, inner, options.title, options.summary, dividers)];
  for (let i = 0; i < bodyRows; i++) {
    const right = sideWidth > 0 ? `${bar}${padAnsi(` ${side[i] ?? ""}`, sideWidth)}` : "";
    out.push(`${bar}${padAnsi(body[i] ?? "", mainWidth)}${right}${bar}`);
  }
  const below = options.notice !== undefined || options.hints !== "";
  if (below) out.push(theme.fg("border", `├${joined(inner, 0, dividers, "┴")}┤`));
  if (options.notice) out.push(`${bar}${padAnsi(` ${options.notice}`, inner)}${bar}`);
  for (const line of hintLines(theme, options.hints, width)) out.push(`${bar}${padAnsi(line, inner)}${bar}`);
  const position = options.position ? ` ${options.position} ` : "";
  out.push(
    theme.fg("border", `╰${joined(inner - visibleWidth(position) - 1, 0, below ? [] : dividers, "┴")}`) +
      theme.fg("muted", position) +
      theme.fg("border", "─╯"),
  );
  return out;
}

export type RowState = "running" | "waiting" | "done" | "failed" | "off";

const STATE_MARK = { running: "●", waiting: "○", done: "✓", failed: "✗", off: "○" } as const;
const STATE_COLOR = { running: "warning", waiting: "text", done: "success", failed: "error", off: "muted" } as const;

/** The one symbol per state, the same on every screen and in every common font. */
export function stateMark(theme: Theme, state: RowState): string {
  return theme.fg(STATE_COLOR[state], STATE_MARK[state]);
}

export function stateWord(theme: Theme, state: RowState, word: string): string {
  return theme.fg(STATE_COLOR[state], word);
}

/** One "Label      value" row of a side panel or detail page. */
export function detailRow(theme: Pick<Theme, "fg"> | undefined, label: string, value: string): string {
  const padded = label.padEnd(10);
  return `${theme ? theme.fg("muted", padded) : padded} ${value}`;
}
