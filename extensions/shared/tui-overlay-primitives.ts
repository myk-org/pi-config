/**
 * Shared ANSI-aware multiline footer/hint wrapping and reusable in-overlay TUI primitives
 * (`InOverlayFormView`, `InOverlayConfirmView`, `InOverlayChoiceView`, `InOverlayInputView`).
 *
 * Designed for use inside active `ctx.ui.custom(...)` overlay sessions (including the
 * `OverlayListDashboard` view-stack) so overlays never exit/reopen just to collect form edits,
 * confirmations, choices, or text inputs.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  isKeyRelease,
  Key,
  matchesKey,
  parseKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeyId,
} from "@earendil-works/pi-tui";
import { createLogger } from "./logger.js";

const log = createLogger("tui-overlay-primitives");

// ── Shared overlay key & layout helpers ──────────────────────────────

/**
 * Normalize a raw terminal input sequence into a single-key string when possible.
 * Handles plain characters, Kitty CSI-u (including NumLock/CapsLock lock bits and
 * non-Latin base layout keys), and xterm modifyOtherKeys. Shift+letter normalizes
 * to uppercase ("X"); unrecognized sequences pass through unchanged.
 */
export function normalizeOverlayKey(data: string): string {
  if (!data || isKeyRelease(data)) return "";
  const parsed = parseKey(data);
  if (!parsed) return data;
  const shiftedLetter = /^shift\+([a-z])$/.exec(parsed);
  if (shiftedLetter) return shiftedLetter[1].toUpperCase();
  return parsed;
}

/**
 * Match a raw terminal input sequence against a single-key overlay binding.
 * Lowercase "x" matches unshifted x; uppercase "X" matches Shift+x.
 * Supports legacy input, Kitty CSI-u (including NumLock/CapsLock and non-Latin
 * base layout keys), and modifyOtherKeys. Ignores key release events.
 */
export function matchesOverlayKey(data: string, key: string): boolean {
  if (!data || !key || isKeyRelease(data)) return false;
  if (key.length === 1 && key >= "A" && key <= "Z") {
    return matchesKey(data, `shift+${key.toLowerCase()}` as KeyId);
  }
  return matchesKey(data, key as KeyId);
}

/** Truncate and right-pad ANSI-styled text to an exact terminal column width. */
export function padAnsi(text: string, width: number): string {
  const truncated = truncateToWidth(text, width);
  return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

/** Render a horizontal border segment with an optional centered-left title label. */
export function borderSegment(theme: Theme, width: number, title: string): string {
  const label = title
    ? ` ${truncateToWidth(title, Math.max(0, width - 3))} `
    : "";
  const labelWidth = visibleWidth(label);
  return (
    theme.fg("border", "─") +
    (label ? theme.fg("text", label) : "") +
    theme.fg("border", "─".repeat(Math.max(0, width - 1 - labelWidth)))
  );
}

// ── ANSI-aware SGR state tracker for clean line-break splitting ──────

interface SgrState {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strikethrough: boolean;
  fg: string | null;
  bg: string | null;
}

function createSgrState(): SgrState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    strikethrough: false,
    fg: null,
    bg: null,
  };
}

function sgrToAnsi(state: SgrState): string {
  const codes: string[] = [];
  if (state.bold) codes.push("1");
  if (state.dim) codes.push("2");
  if (state.italic) codes.push("3");
  if (state.underline) codes.push("4");
  if (state.inverse) codes.push("7");
  if (state.strikethrough) codes.push("9");
  if (state.fg) codes.push(state.fg);
  if (state.bg) codes.push(state.bg);
  return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

function applySgrSequence(state: SgrState, seq: string): void {
  // Only track standard CSI SGR sequences (`\x1b[...m`).
  if (!seq.startsWith("\x1b[") || !seq.endsWith("m")) return;
  const body = seq.slice(2, -1);
  if (body === "" || body === "0") {
    state.bold = false;
    state.dim = false;
    state.italic = false;
    state.underline = false;
    state.inverse = false;
    state.strikethrough = false;
    state.fg = null;
    state.bg = null;
    return;
  }
  const parts = body.split(";");
  for (let i = 0; i < parts.length; i++) {
    const code = Number.parseInt(parts[i] || "0", 10);
    if (Number.isNaN(code) || code === 0) {
      state.bold = false;
      state.dim = false;
      state.italic = false;
      state.underline = false;
      state.inverse = false;
      state.strikethrough = false;
      state.fg = null;
      state.bg = null;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 9) {
      state.strikethrough = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 29) {
      state.strikethrough = false;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      state.fg = String(code);
    } else if (code === 39) {
      state.fg = null;
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      state.bg = String(code);
    } else if (code === 49) {
      state.bg = null;
    } else if (code === 38 || code === 48) {
      const mode = parts[i + 1];
      if (mode === "5" && i + 2 < parts.length) {
        const val = `${code};5;${parts[i + 2]}`;
        if (code === 38) state.fg = val;
        else state.bg = val;
        i += 2;
      } else if (mode === "2" && i + 4 < parts.length) {
        const val = `${code};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
        if (code === 38) state.fg = val;
        else state.bg = val;
        i += 4;
      }
    }
  }
}

/** Length of an ANSI CSI / OSC / APC escape sequence starting at `pos`, or 0. */
function ansiSeqLength(str: string, pos: number): number {
  if (str.charCodeAt(pos) !== 0x1b || pos + 1 >= str.length) return 0;
  const next = str[pos + 1];
  if (next === "[") {
    let i = pos + 2;
    while (i < str.length) {
      const c = str.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i - pos + 1;
      i++;
    }
    return 0;
  }
  if (next === "]" || next === "_") {
    let i = pos + 2;
    while (i < str.length) {
      const c = str.charCodeAt(i);
      if (c === 0x07) return i - pos + 1;
      if (c === 0x1b && i + 1 < str.length && str[i + 1] === "\\") return i - pos + 2;
      i++;
    }
    return 0;
  }
  return 0;
}

function applySgrString(state: SgrState, text: string): void {
  let i = 0;
  while (i < text.length) {
    const len = ansiSeqLength(text, i);
    if (len > 0) {
      applySgrSequence(state, text.slice(i, i + len));
      i += len;
    } else {
      i++;
    }
  }
}

interface HintSegment {
  /** Raw text of this segment (may contain ANSI sequences). */
  raw: string;
  /** Active SGR state immediately before this segment starts. */
  sgrBefore: string;
  /** Active SGR state immediately after this segment ends (before trailing separator). */
  sgrAfter: string;
  /** Raw separator string (including any interleaved ANSI codes) following this segment, if any. */
  sepAfter: string;
}

/**
 * Split ANSI-styled text on visible occurrences of `separator` while preserving
 * exact active SGR styles before and after every segment boundary.
 */
function splitAnsiSegments(text: string, separator: string): HintSegment[] {
  const plain = stripTerminalSequences(text);
  if (!separator || !plain.includes(separator)) {
    const state = createSgrState();
    let i = 0;
    while (i < text.length) {
      const len = ansiSeqLength(text, i);
      if (len > 0) {
        applySgrSequence(state, text.slice(i, i + len));
        i += len;
      } else {
        i++;
      }
    }
    return [{ raw: text, sgrBefore: "", sgrAfter: sgrToAnsi(state), sepAfter: "" }];
  }

  const segments: HintSegment[] = [];
  const state = createSgrState();
  let rawIdx = 0;
  let plainIdx = 0;
  let segRaw = "";
  let segSgrBefore = "";

  while (rawIdx < text.length) {
    // Check if the next visible characters match `separator`.
    if (plain.startsWith(separator, plainIdx)) {
      const segSgrAfter = sgrToAnsi(state);
      let sepRaw = "";
      let matched = 0;
      while (rawIdx < text.length && matched < separator.length) {
        const len = ansiSeqLength(text, rawIdx);
        if (len > 0) {
          const seq = text.slice(rawIdx, rawIdx + len);
          applySgrSequence(state, seq);
          sepRaw += seq;
          rawIdx += len;
        } else {
          sepRaw += text[rawIdx];
          rawIdx++;
          plainIdx++;
          matched++;
        }
      }
      segments.push({
        raw: segRaw,
        sgrBefore: segSgrBefore,
        sgrAfter: segSgrAfter,
        sepAfter: sepRaw,
      });
      segRaw = "";
      segSgrBefore = sgrToAnsi(state);
      continue;
    }

    const len = ansiSeqLength(text, rawIdx);
    if (len > 0) {
      const seq = text.slice(rawIdx, rawIdx + len);
      applySgrSequence(state, seq);
      segRaw += seq;
      rawIdx += len;
    } else {
      segRaw += text[rawIdx];
      rawIdx++;
      plainIdx++;
    }
  }

  segments.push({
    raw: segRaw,
    sgrBefore: segSgrBefore,
    sgrAfter: sgrToAnsi(state),
    sepAfter: "",
  });

  return segments;
}

// ── Shared ANSI-aware multiline footer/hint wrapper ──────────────────

export interface WrapFooterHintsOptions {
  /** Leading indent on line 1 (default: `"  "` — 2 spaces). */
  indent?: string;
  /** Continuation indent on lines 2+ (default: same as `indent`, i.e., `"  "`). */
  continuationIndent?: string;
  /** Visible separator between hint segments (default: `" · "`). */
  separator?: string;
  /** Optional style function applied to each line's content (e.g. `(s) => theme.fg("dim", s)`). */
  style?: (line: string) => string;
}

/**
 * Wrap a TUI footer / keybinding hint bar onto multiple lines cleanly at `separator`
 * boundaries (`" · "` by default) with aligned continuation indent, falling back to
 * ANSI-aware word/char wrapping only when an individual segment exceeds the line width.
 *
 * Guarantees trailing keybinding hints (e.g. `x delete`, `Esc close`) are NEVER truncated.
 */
export function wrapFooterHints(
  text: string,
  width: number,
  options: WrapFooterHintsOptions = {},
): string[] {
  const maxWidth = Math.floor(width);
  if (maxWidth <= 0) return [];
  if (stripTerminalSequences(text).trim().length === 0) return [];

  const firstIndentRaw = options.indent ?? "  ";
  const contIndentRaw = options.continuationIndent ?? firstIndentRaw;
  const separator = options.separator ?? " · ";
  const style = options.style;

  // Drop indent only if it would consume the entire available width.
  const firstIndent = visibleWidth(firstIndentRaw) < maxWidth ? firstIndentRaw : "";
  const contIndent = visibleWidth(contIndentRaw) < maxWidth ? contIndentRaw : "";
  const firstBudget = Math.max(1, maxWidth - visibleWidth(firstIndent));
  const contBudget = Math.max(1, maxWidth - visibleWidth(contIndent));

  const out: string[] = [];
  const paragraphs = text.split("\n");

  const emitLine = (content: string, openSgr: string, closeSgrNeeded: boolean): void => {
    const indent = out.length === 0 ? firstIndent : contIndent;
    const body = `${openSgr}${content}${closeSgrNeeded ? "\x1b[0m" : ""}`;
    out.push(indent + (style ? style(body) : body));
  };

  for (const paragraph of paragraphs) {
    if (stripTerminalSequences(paragraph).trim().length === 0) continue;
    const segments = splitAnsiSegments(paragraph, separator);

    let currentRaw = "";
    let currentOpenSgr = "";
    let currentEndSgr = "";
    let currentPendingSep = "";
    let currentWidth = 0;

    const flushCurrent = (): void => {
      if (currentRaw.length === 0) return;
      emitLine(currentRaw, currentOpenSgr, currentEndSgr.length > 0);
      currentRaw = "";
      currentOpenSgr = "";
      currentEndSgr = "";
      currentPendingSep = "";
      currentWidth = 0;
    };

    for (const seg of segments) {
      if (stripTerminalSequences(seg.raw).length === 0) {
        continue;
      }
      const segWidth = visibleWidth(seg.raw);
      const sepWidth = currentRaw.length > 0 ? visibleWidth(currentPendingSep) : 0;
      const lineBudget = out.length === 0 ? firstBudget : contBudget;

      if (currentRaw.length > 0 && currentWidth + sepWidth + segWidth <= lineBudget) {
        currentRaw += currentPendingSep + seg.raw;
        currentWidth += sepWidth + segWidth;
        currentEndSgr = seg.sgrAfter;
        currentPendingSep = seg.sepAfter;
        continue;
      }

      // Doesn't fit on the current line — flush it first if non-empty.
      if (currentRaw.length > 0) {
        flushCurrent();
      }

      const freshBudget = out.length === 0 ? firstBudget : contBudget;
      if (segWidth <= freshBudget) {
        currentOpenSgr = seg.sgrBefore;
        currentRaw = seg.raw;
        currentWidth = segWidth;
        currentEndSgr = seg.sgrAfter;
        currentPendingSep = seg.sepAfter;
      } else {
        // Single segment exceeds full line budget: fall back to ANSI-aware word/char wrap.
        // Use the tighter of first/continuation budgets so continuation lines never spill past `maxWidth`.
        const wrapBudget = out.length === 0 ? Math.min(firstBudget, contBudget) : contBudget;
        const wrappedSeg = wrapTextWithAnsi(seg.sgrBefore + seg.raw, wrapBudget);
        const segState = createSgrState();
        applySgrString(segState, seg.sgrBefore);
        for (const wl of wrappedSeg) {
          const open = sgrToAnsi(segState);
          applySgrString(segState, wl);
          const needsClose = sgrToAnsi(segState).length > 0;
          const indent = out.length === 0 ? firstIndent : contIndent;
          const body = `${open}${wl}${needsClose ? "\x1b[0m" : ""}`;
          out.push(indent + (style ? style(body) : body));
        }
      }
    }

    flushCurrent();
  }

  return out;
}

// ── Shared bordered frame renderer for in-overlay primitives ─────────

interface OverlayFrameSpec {
  title: string;
  headerRight?: string;
  borderTitle?: string;
  bodyLines: string[];
  /** Actionable control lines pinned to the bottom of the body viewport (never clipped by long messages). */
  pinnedBottomLines?: string[];
  footerHints: string;
  banner?: { text: string; level: "info" | "warning" | "error" };
  maxRows: number;
}

/**
 * Compute body row height so the full frame (`header + borders + body + banner + footer`)
 * fits inside `maxRows` even on short terminals while keeping 1 breathing row on normal screens.
 */
function computeOverlayBodyHeight(
  maxRows: number,
  bannerCount: number,
  footerLineCount: number,
): number {
  const fixedChrome = 3 + bannerCount + footerLineCount;
  const withBreathing = maxRows - (fixedChrome + 1);
  if (withBreathing >= 4) return withBreathing;
  return Math.max(1, maxRows - fixedChrome);
}

function renderOverlayFrame(
  theme: Theme,
  width: number,
  spec: OverlayFrameSpec,
): string[] {
  const safeWidth = Math.max(10, width);
  const innerWidth = Math.max(0, safeWidth - 2);
  const footerLines = wrapFooterHints(spec.footerHints, safeWidth, {
    indent: "  ",
    continuationIndent: "  ",
    style: (s) => theme.fg("dim", s),
  });
  const bannerCount = spec.banner ? 1 : 0;
  const bodyHeight = computeOverlayBodyHeight(spec.maxRows, bannerCount, footerLines.length);

  const lines: string[] = [];
  const headerLeft = theme.fg("accent", theme.bold(spec.title));
  const headerRight = spec.headerRight ?? "";
  if (headerRight) {
    const pad = Math.max(
      1,
      safeWidth - visibleWidth(headerLeft) - visibleWidth(headerRight) - 4,
    );
    lines.push(
      truncateToWidth(`  ${headerLeft}${" ".repeat(pad)}${headerRight}  `, safeWidth),
    );
  } else {
    lines.push(truncateToWidth(`  ${headerLeft}`, safeWidth));
  }

  lines.push(
    theme.fg("border", "╭") +
      borderSegment(theme, innerWidth, spec.borderTitle ?? "") +
      theme.fg("border", "╮"),
  );

  const divider = theme.fg("border", "│");
  const pinned = spec.pinnedBottomLines ?? [];
  let visibleBody: string[];
  if (pinned.length > 0) {
    const keptPinned = pinned.length <= bodyHeight ? pinned : pinned.slice(pinned.length - bodyHeight);
    const topBudget = Math.max(0, bodyHeight - keptPinned.length);
    let keptTop: string[];
    if (spec.bodyLines.length <= topBudget) {
      keptTop = spec.bodyLines;
    } else if (topBudget === 0) {
      keptTop = [];
    } else if (topBudget === 1) {
      keptTop = [theme.fg("dim", "  …")];
    } else {
      keptTop = [...spec.bodyLines.slice(0, topBudget - 1), theme.fg("dim", "  …")];
    }
    visibleBody = [...keptTop, ...keptPinned];
  } else {
    visibleBody = spec.bodyLines.slice(0, bodyHeight);
  }
  for (let i = 0; i < bodyHeight; i++) {
    lines.push(divider + padAnsi(visibleBody[i] ?? "", innerWidth) + divider);
  }

  lines.push(
    theme.fg("border", "╰") +
      theme.fg("border", "─".repeat(innerWidth)) +
      theme.fg("border", "╯"),
  );

  if (spec.banner) {
    const color =
      spec.banner.level === "error"
        ? "error"
        : spec.banner.level === "warning"
          ? "warning"
          : "accent";
    const prefix =
      spec.banner.level === "error"
        ? "✖"
        : spec.banner.level === "warning"
          ? "⚠"
          : "ℹ";
    lines.push(truncateToWidth(theme.fg(color, `  ${prefix} ${spec.banner.text}`), safeWidth));
  }

  lines.push(...footerLines);
  return lines;
}

/**
 * Fit submenu output into `bodyHeight` while preserving:
 * 1. The submenu title and search line at the top,
 * 2. A scroll window centered around the active selection (`❯` / `→`) so middle rows never vanish,
 * 3. The trailing wrapped footer hints after the last blank separator line.
 */
export function fitSubmenuLines(
  rawSubmenuLines: readonly string[],
  bodyHeight: number,
): readonly string[] {
  if (bodyHeight <= 0) return [];
  if (rawSubmenuLines.length <= bodyHeight) return rawSubmenuLines;

  // First try dropping blank spacer lines — preserves every content + wrapped footer line on compact forms.
  const compacted = rawSubmenuLines.filter((line) => line.trim().length > 0);
  if (compacted.length <= bodyHeight) return compacted;

  // Identify trailing footer block (lines after the last blank line, else last 1–2 lines).
  let lastBlankIdx = -1;
  for (let i = rawSubmenuLines.length - 1; i >= 0; i--) {
    if (rawSubmenuLines[i].trim().length === 0) {
      lastBlankIdx = i;
      break;
    }
  }
  // With three rows or less, the search line and the selected row matter more than the key hints.
  const maxFooter = bodyHeight <= 3 ? 0 : Math.min(3, Math.floor(bodyHeight / 2));
  let footerLines: string[];
  let bodyContent: string[];
  if (lastBlankIdx >= 0 && lastBlankIdx < rawSubmenuLines.length - 1) {
    const rawFooter = rawSubmenuLines
      .slice(lastBlankIdx + 1)
      .filter((line) => line.trim().length > 0);
    footerLines = rawFooter.slice(Math.max(0, rawFooter.length - maxFooter));
    bodyContent = rawSubmenuLines
      .slice(0, lastBlankIdx)
      .filter((line) => line.trim().length > 0);
  } else {
    const fallbackFooterCount = Math.min(2, maxFooter);
    footerLines = compacted.slice(compacted.length - fallbackFooterCount);
    bodyContent = compacted.slice(0, compacted.length - fallbackFooterCount);
  }

  // One row is for the selection. The search line goes before the title when only one of them fits.
  const spare = bodyHeight - footerLines.length - 1;
  const searchIdx = bodyContent.findIndex((line) => line.includes("🔍"));
  const pinned = new Set([searchIdx, 0].filter((i) => i >= 0 && i < bodyContent.length).slice(0, Math.max(0, spare)));
  const head = bodyContent.filter((_, i) => pinned.has(i));
  const scrollable = bodyContent.filter((_, i) => !pinned.has(i));
  const middleBudget = Math.max(0, bodyHeight - head.length - footerLines.length);

  if (middleBudget === 0 || scrollable.length === 0) {
    return [...head, ...footerLines].slice(0, bodyHeight);
  }

  const selectedIdx = scrollable.findIndex((line) => {
    const plain = stripTerminalSequences(line);
    return /^\s*(?:[❯→]|> )/.test(plain); // a list row, or the line of a text input
  });
  let start = 0;
  if (scrollable.length > middleBudget && selectedIdx >= 0) {
    start = Math.min(
      Math.max(0, selectedIdx - Math.floor(middleBudget / 2)),
      scrollable.length - middleBudget,
    );
  }
  return [...head, ...scrollable.slice(start, start + middleBudget), ...footerLines];
}

function toMessageLines(message: string | readonly string[] | undefined): string[] {
  if (!message) return [];
  if (typeof message === "string") return message.split("\n");
  return message.flatMap((line) => line.split("\n"));
}

// ── 1. InOverlayFormView (Explicit Save) ─────────────────────────────

export type FormFieldType = "text" | "number" | "toggle" | "select";

export interface FormSelectOption {
  value: string;
  label?: string;
  description?: string;
}

export type FormFieldValue = string | number | boolean;

export interface FormFieldDef {
  /** Unique key in the submitted values object. */
  key: string;
  /** Human-readable field label. */
  label: string;
  /** Field editor type. */
  type: FormFieldType;
  /** Initial value. */
  value?: FormFieldValue;
  /** Placeholder shown for empty text/number fields. */
  placeholder?: string;
  /** Helper text shown beneath the field while focused. */
  hint?: string;
  /** Mark required and reject empty text/number values on save. */
  required?: boolean;
  /** Numeric constraints (`type === "number"`). */
  min?: number;
  max?: number;
  integer?: boolean;
  /** Discrete options (`type === "select"`). */
  options?: readonly (string | FormSelectOption)[];
  /** Mask displayed value when not actively editing. */
  secret?: boolean;
  /** Read-only field; cannot be edited or toggled. */
  disabled?: boolean;
  /** Opens in place of the inline editor of a text field. `done(undefined)` keeps the value. */
  openPicker?: (current: string, theme: Theme, done: (value?: string) => void) => Component;
  /** Custom validator returning an error message, or null/undefined/"" when valid. */
  validate?: (
    value: FormFieldValue,
    allValues: Readonly<Record<string, FormFieldValue>>,
  ) => string | null | undefined;
}

export interface InOverlayFormOptions {
  title: string;
  subtitle?: string;
  fields: readonly FormFieldDef[];
  saveLabel?: string;
  cancelLabel?: string;
  /** Optional terminal height provider (defaults to 30 rows). */
  getRows?: () => number;
  /** Optional form-level validator run after per-field validators on Explicit Save. */
  validateForm?: (
    values: Readonly<Record<string, FormFieldValue>>,
  ) => string | null | undefined;
  /**
   * Called once all fields pass validation on Explicit Save (`Ctrl+S`, `s`, or Save row).
   * Returning a non-empty error string keeps the form open and displays it as the inline
   * form error banner without discarding user drafts.
   */
  onSave:
    | ((values: Record<string, FormFieldValue>) => string | null | undefined | void)
    | ((values: Record<string, FormFieldValue>) => void);
  /** Called on `Esc` (outside field edit), `Ctrl+C`, or Cancel row. */
  onCancel: () => void;
  /** Optional override for navigation-mode footer hints. */
  footerHints?: string;
}

function normalizeSelectOptions(
  options: readonly (string | FormSelectOption)[] | undefined,
): FormSelectOption[] {
  if (!options) return [];
  return options.map((opt) =>
    typeof opt === "string"
      ? { value: opt, label: opt }
      : { value: opt.value, label: opt.label ?? opt.value, description: opt.description },
  );
}

function initialFieldValue(field: FormFieldDef): FormFieldValue {
  if (field.value !== undefined) return field.value;
  if (field.type === "toggle") return false;
  if (field.type === "select") {
    const opts = normalizeSelectOptions(field.options);
    return opts[0]?.value ?? "";
  }
  return "";
}

/**
 * Reusable in-overlay multi-field form with **Explicit Save**:
 * - Navigate fields freely with `↑↓` (or `j`/`k` outside inline edit).
 * - Press `Enter` on a field to edit inline (`Enter` commits the field draft, `Esc` cancels field edit).
 * - Toggle `toggle` fields or cycle `select` fields with `Enter` / `Space` / `←` / `→`.
 * - Commit all edits at once via **Explicit Save** (`Ctrl+S`, `s`, or activating `[ Save ]`).
 * - Discard all edits via `Esc`, `Ctrl+C`, or activating `[ Cancel ]`.
 */
export class InOverlayFormView implements Component {
  private readonly initialValues: Record<string, FormFieldValue>;
  private readonly values: Record<string, FormFieldValue>;
  private readonly errors = new Map<string, string>();
  private formError: string | undefined;
  private focusedIndex = 0;
  private editingIndex = -1;
  private editInput: Input | null = null;
  private picker: Component | null = null;
  private fallbackGetRows: (() => number) | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: InOverlayFormOptions,
  ) {
    this.initialValues = {};
    this.values = {};
    for (const field of options.fields) {
      const init = initialFieldValue(field);
      this.initialValues[field.key] = init;
      this.values[field.key] = init;
    }
    log.debug("form_view_init", {
      title: options.title,
      fields: options.fields.length,
    });
  }

  /** Set a fallback terminal-row provider (automatically wired by `OverlayListDashboard.pushView`). */
  setRowsProvider(getRows: () => number): void {
    this.fallbackGetRows = getRows;
  }

  private resolveRows(): number {
    return this.options.getRows?.() ?? this.fallbackGetRows?.() ?? 30;
  }

  private get saveRowIndex(): number {
    return this.options.fields.length;
  }

  private get cancelRowIndex(): number {
    return this.options.fields.length + 1;
  }

  private get rowCount(): number {
    return this.options.fields.length + 2;
  }

  /** Return a shallow copy of current draft values. */
  getValues(): Record<string, FormFieldValue> {
    return { ...this.values };
  }

  /** Return true when any field differs from its initial value. */
  isDirty(): boolean {
    for (const field of this.options.fields) {
      if (!Object.is(this.values[field.key], this.initialValues[field.key])) {
        return true;
      }
    }
    return false;
  }

  /** Return current per-field validation errors. */
  getErrors(): Record<string, string> {
    return Object.fromEntries(this.errors.entries());
  }

  private validateField(field: FormFieldDef): string | undefined {
    if (field.disabled) {
      this.errors.delete(field.key);
      return undefined;
    }
    const val = this.values[field.key];
    let err: string | undefined;

    if (field.required) {
      if (
        val === undefined ||
        val === null ||
        (typeof val === "string" && val.trim() === "")
      ) {
        err = "Required";
      }
    }

    if (!err && field.type === "number") {
      const str = typeof val === "number" ? String(val) : String(val ?? "").trim();
      if (str !== "") {
        const num = Number(str);
        if (!Number.isFinite(num)) {
          err = "Must be a valid number";
        } else if (field.integer && (!Number.isInteger(num) || !/^-?\d+$/.test(str))) {
          err = "Must be an integer";
        } else if (field.min !== undefined && num < field.min) {
          err = `Minimum: ${field.min}`;
        } else if (field.max !== undefined && num > field.max) {
          err = `Maximum: ${field.max}`;
        }
      }
    }

    if (!err && field.type === "select") {
      const opts = normalizeSelectOptions(field.options);
      if (opts.length > 0 && !opts.some((o) => o.value === String(val ?? ""))) {
        err = "Must be one of the available options";
      }
    }

    if (!err && field.validate) {
      const custom = field.validate(val, this.values);
      if (custom) err = custom;
    }

    if (err) this.errors.set(field.key, err);
    else this.errors.delete(field.key);
    return err;
  }

  private validateAll(): boolean {
    let firstInvalidIdx = -1;
    for (let i = 0; i < this.options.fields.length; i++) {
      const err = this.validateField(this.options.fields[i]);
      if (err && firstInvalidIdx === -1) firstInvalidIdx = i;
    }
    const formErr = this.options.validateForm?.(this.values);
    this.formError = formErr || undefined;
    if (firstInvalidIdx >= 0) {
      this.focusedIndex = firstInvalidIdx;
      return false;
    }
    return !this.formError;
  }

  private commitInlineEdit(): void {
    if (this.editingIndex < 0 || !this.editInput) return;
    const field = this.options.fields[this.editingIndex];
    const raw = this.editInput.getValue();
    this.editingIndex = -1;
    this.editInput = null;
    if (!field) return;

    if (field.type === "number") {
      const trimmed = raw.trim();
      if (trimmed === "") {
        this.values[field.key] = "";
      } else {
        const num = Number(trimmed);
        // Keep invalid text as string so validator reports the exact failure and re-editing preserves input.
        this.values[field.key] = Number.isFinite(num) && (!field.integer || /^-?\d+$/.test(trimmed))
          ? num
          : trimmed;
      }
    } else {
      this.values[field.key] = raw;
    }
    this.formError = undefined;
    this.validateField(field);
  }

  private cancelInlineEdit(): void {
    this.editingIndex = -1;
    this.editInput = null;
  }

  private startInlineEdit(index: number): void {
    const field = this.options.fields[index];
    if (!field || field.disabled) return;
    if (field.openPicker) {
      this.picker = field.openPicker(String(this.values[field.key] ?? ""), this.theme, (value) => {
        this.picker = null;
        if (value === undefined) return;
        this.values[field.key] = value.trim();
        this.formError = undefined;
        this.validateField(field);
      });
      return;
    }
    const input = new Input({
      placeholder: field.placeholder,
      placeholderStyle: (s) => this.theme.fg("dim", s),
    });
    input.focused = true;
    const current = this.values[field.key];
    input.setValue(current === undefined || current === null ? "" : String(current));
    input.onSubmit = () => this.commitInlineEdit();
    input.onEscape = () => this.cancelInlineEdit();
    this.editingIndex = index;
    this.editInput = input;
  }

  private cycleField(index: number, delta: 1 | -1): void {
    const field = this.options.fields[index];
    if (!field || field.disabled) return;
    if (field.type === "toggle") {
      this.values[field.key] = !Boolean(this.values[field.key]);
      this.formError = undefined;
      this.validateField(field);
      return;
    }
    if (field.type === "select") {
      const opts = normalizeSelectOptions(field.options);
      if (opts.length === 0) return;
      const curIdx = Math.max(0, opts.findIndex((o) => o.value === String(this.values[field.key] ?? "")));
      const nextIdx = (curIdx + delta + opts.length) % opts.length;
      this.values[field.key] = opts[nextIdx].value;
      this.formError = undefined;
      this.validateField(field);
    }
  }

  private attemptSave(): void {
    if (this.editingIndex >= 0) {
      this.commitInlineEdit();
    }
    if (!this.validateAll()) {
      log.debug("form_view_validation_failed", {
        title: this.options.title,
        errorCount: this.errors.size,
        hasFormError: !!this.formError,
      });
      return;
    }
    log.debug("form_view_saved", {
      title: this.options.title,
      dirty: this.isDirty(),
    });
    const saveError = this.options.onSave({ ...this.values });
    if (typeof saveError === "string" && saveError.length > 0) {
      this.formError = saveError;
    }
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    if (this.picker) {
      if (matchesKey(data, Key.ctrl("c"))) this.options.onCancel();
      else this.picker.handleInput?.(data);
      return;
    }

    // Inline editing mode: route typing to Input, while honoring Ctrl+S (save form), Enter (commit field), Esc (cancel field).
    if (this.editingIndex >= 0 && this.editInput) {
      if (matchesKey(data, Key.ctrl("s"))) {
        this.attemptSave();
        return;
      }
      if (matchesKey(data, Key.ctrl("c"))) {
        this.cancelInlineEdit();
        this.options.onCancel();
        return;
      }
      if (matchesKey(data, Key.escape)) {
        this.cancelInlineEdit();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.commitInlineEdit();
        return;
      }
      this.editInput.handleInput(data);
      return;
    }

    // Navigation mode
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      log.debug("form_view_cancelled", { title: this.options.title, dirty: this.isDirty() });
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.ctrl("s")) || matchesOverlayKey(data, "s")) {
      this.attemptSave();
      return;
    }
    if (matchesKey(data, Key.up) || matchesOverlayKey(data, "k")) {
      this.focusedIndex = Math.max(0, this.focusedIndex - 1);
      return;
    }
    if (matchesKey(data, Key.down) || matchesOverlayKey(data, "j")) {
      this.focusedIndex = Math.min(this.rowCount - 1, this.focusedIndex + 1);
      return;
    }
    if (matchesKey(data, Key.tab)) {
      this.focusedIndex = (this.focusedIndex + 1) % this.rowCount;
      return;
    }
    if (matchesKey(data, Key.shift("tab"))) {
      this.focusedIndex = (this.focusedIndex - 1 + this.rowCount) % this.rowCount;
      return;
    }

    // Action rows
    if (this.focusedIndex === this.saveRowIndex) {
      if (matchesKey(data, Key.enter) || matchesOverlayKey(data, Key.space)) {
        this.attemptSave();
      }
      return;
    }
    if (this.focusedIndex === this.cancelRowIndex) {
      if (matchesKey(data, Key.enter) || matchesOverlayKey(data, Key.space)) {
        log.debug("form_view_cancelled", { title: this.options.title, dirty: this.isDirty() });
        this.options.onCancel();
      }
      return;
    }

    // Field rows
    const field = this.options.fields[this.focusedIndex];
    if (!field || field.disabled) return;

    if (field.type === "toggle" || field.type === "select") {
      if (
        matchesKey(data, Key.enter) ||
        matchesOverlayKey(data, Key.space) ||
        matchesKey(data, Key.right) ||
        matchesOverlayKey(data, "l")
      ) {
        this.cycleField(this.focusedIndex, 1);
        return;
      }
      if (matchesKey(data, Key.left) || matchesOverlayKey(data, "h")) {
        this.cycleField(this.focusedIndex, -1);
        return;
      }
      return;
    }

    if (matchesKey(data, Key.enter)) {
      this.startInlineEdit(this.focusedIndex);
    }
  }

  private formatFieldValue(field: FormFieldDef): string {
    const t = this.theme;
    const val = this.values[field.key];
    if (field.type === "toggle") {
      return val ? t.fg("success", "[✓] enabled") : t.fg("dim", "[ ] disabled");
    }
    if (field.type === "select") {
      const opts = normalizeSelectOptions(field.options);
      if (opts.length === 0) return t.fg("dim", "(none)");
      const match = opts.find((o) => o.value === String(val ?? ""));
      const label = match?.label ?? String(val ?? "");
      const desc = match?.description ? ` ${t.fg("dim", `(${match.description})`)}` : "";
      return `${t.fg("text", `‹ ${label} ›`)}${desc}`;
    }
    const str = val === undefined || val === null ? "" : String(val);
    if (str === "") {
      return t.fg("dim", field.placeholder || "(empty)");
    }
    if (field.secret) {
      return t.fg("muted", "•".repeat(Math.min(12, Math.max(4, str.length))));
    }
    return field.disabled ? t.fg("dim", str) : t.fg("text", str);
  }

  render(width: number): string[] {
    const t = this.theme;
    const safeWidth = Math.max(10, width);
    const innerWidth = Math.max(10, safeWidth - 2);
    const dirty = this.isDirty();
    if (this.picker) {
      const rows = this.resolveRows();
      // The picker brings its own key hints.
      return renderOverlayFrame(t, safeWidth, {
        title: this.options.title,
        headerRight: "",
        borderTitle: this.options.fields[this.focusedIndex]?.label ?? "",
        bodyLines: [...fitSubmenuLines(this.picker.render(innerWidth), computeOverlayBodyHeight(rows, 0, 0))],
        footerHints: "",
        maxRows: rows,
      });
    }
    const editing = this.editingIndex >= 0;

    const footerHints = editing
      ? "Type to edit · Enter commit field · Ctrl+S save form · Esc cancel field"
      : (this.options.footerHints ??
          "↑↓/jk navigate · Enter edit · Ctrl+S / s save · Esc discard");

    const rows = this.resolveRows();
    const footerLineCount = wrapFooterHints(footerHints, safeWidth, {
      indent: "  ",
      continuationIndent: "  ",
    }).length;
    const banner = this.formError
      ? { text: this.formError, level: "error" as const }
      : undefined;
    const bodyHeight = computeOverlayBodyHeight(rows, banner ? 1 : 0, footerLineCount);

    // Build per-row rendered line blocks so scrolling always keeps the focused row in view.
    const rowBlocks: { rowIndex: number; lines: string[] }[] = [];
    const maxLabelLen = this.options.fields.reduce(
      (max, f) => Math.max(max, visibleWidth(f.label) + (f.required ? 1 : 0)),
      0,
    );
    const labelColWidth = Math.min(Math.max(8, maxLabelLen), Math.max(8, Math.floor(innerWidth * 0.38)));

    for (let i = 0; i < this.options.fields.length; i++) {
      const field = this.options.fields[i];
      const isFocused = i === this.focusedIndex;
      const isEditing = i === this.editingIndex && this.editInput !== null;
      const fieldDirty = !Object.is(this.values[field.key], this.initialValues[field.key]);
      const err = this.errors.get(field.key);

      const cursor = isFocused ? t.fg("accent", "❯") : " ";
      const dirtyDot = fieldDirty ? t.fg("warning", "●") : " ";
      const reqMark = field.required ? t.fg("warning", "*") : "";
      const rawLabel = `${field.label}${reqMark}`;
      const labelStyled = field.disabled
        ? t.fg("dim", rawLabel)
        : isFocused
          ? t.fg("accent", rawLabel)
          : t.fg("text", rawLabel);
      const labelPadded = padAnsi(labelStyled, labelColWidth);

      const blockLines: string[] = [];
      if (isEditing && this.editInput) {
        const inputWidth = Math.max(8, innerWidth - 6);
        blockLines.push(
          truncateToWidth(` ${dirtyDot}${cursor} ${labelPadded} ${t.fg("accent", "(editing)")}`, innerWidth),
        );
        if (field.secret) {
          // Never render cleartext secret characters on screen during inline editing.
          const secretLen = this.editInput.getValue().length;
          const masked = secretLen > 0
            ? `${t.fg("text", "•".repeat(secretLen))}${t.fg("accent", "▌")}`
            : `${t.fg("accent", "▌")}${field.placeholder ? t.fg("dim", ` ${field.placeholder}`) : ""}`;
          blockLines.push(truncateToWidth(`     > ${masked}`, innerWidth));
        } else {
          for (const il of this.editInput.render(inputWidth)) {
            blockLines.push(truncateToWidth(`     ${il}`, innerWidth));
          }
        }
      } else {
        const valueStr = this.formatFieldValue(field);
        const disabledTag = field.disabled ? ` ${t.fg("dim", "(read-only)")}` : "";
        blockLines.push(
          truncateToWidth(` ${dirtyDot}${cursor} ${labelPadded} ${valueStr}${disabledTag}`, innerWidth),
        );
      }

      if (err) {
        blockLines.push(truncateToWidth(`     ${t.fg("error", `⚠ ${err}`)}`, innerWidth));
      } else if (isFocused && field.hint) {
        blockLines.push(truncateToWidth(`     ${t.fg("dim", field.hint)}`, innerWidth));
      }

      rowBlocks.push({ rowIndex: i, lines: blockLines });
    }

    // Action rows: [ Save ] and [ Cancel ]
    const saveLabel = this.options.saveLabel ?? "Save";
    const cancelLabel = this.options.cancelLabel ?? "Cancel";
    const saveFocused = this.focusedIndex === this.saveRowIndex;
    const cancelFocused = this.focusedIndex === this.cancelRowIndex;

    rowBlocks.push({
      rowIndex: this.saveRowIndex,
      lines: [
        "",
        truncateToWidth(
          `  ${saveFocused ? t.fg("accent", "❯") : " "} ${
            saveFocused
              ? t.fg("success", t.bold(`[ ${saveLabel} ]`))
              : t.fg("text", `[ ${saveLabel} ]`)
          }${dirty ? ` ${t.fg("warning", "(unsaved changes)")}` : ""}`,
          innerWidth,
        ),
      ],
    });
    rowBlocks.push({
      rowIndex: this.cancelRowIndex,
      lines: [
        truncateToWidth(
          `  ${cancelFocused ? t.fg("accent", "❯") : " "} ${
            cancelFocused
              ? t.fg("accent", t.bold(`[ ${cancelLabel} ]`))
              : t.fg("dim", `[ ${cancelLabel} ]`)
          }`,
          innerWidth,
        ),
      ],
    });

    // Flatten blocks while tracking focused row's vertical span for clean scrolling.
    const flatLines: string[] = [];
    let focusStart = 0;
    let focusEnd = 0;
    for (const block of rowBlocks) {
      const start = flatLines.length;
      flatLines.push(...block.lines);
      if (block.rowIndex === this.focusedIndex) {
        focusStart = start;
        focusEnd = flatLines.length;
      }
    }

    let scrollStart = 0;
    if (flatLines.length > bodyHeight) {
      if (focusEnd > bodyHeight) {
        scrollStart = Math.min(focusStart, flatLines.length - bodyHeight);
        if (focusEnd - scrollStart > bodyHeight) {
          scrollStart = Math.max(0, focusEnd - bodyHeight);
        }
      }
    }
    const visibleBody = flatLines.slice(scrollStart, scrollStart + bodyHeight);

    const headerRight = dirty
      ? t.fg("warning", "● unsaved")
      : t.fg("dim", `${this.options.fields.length} field${this.options.fields.length === 1 ? "" : "s"}`);

    return renderOverlayFrame(t, safeWidth, {
      title: this.options.title,
      headerRight,
      borderTitle: this.options.subtitle ?? (dirty ? "Modified · Ctrl+S to save" : "Form"),
      bodyLines: visibleBody,
      footerHints,
      banner,
      maxRows: rows,
    });
  }

  invalidate(): void {}
}

// ── 2. InOverlayConfirmView ──────────────────────────────────────────

export interface InOverlayConfirmOptions {
  title: string;
  message: string | readonly string[];
  confirmLabel?: string;
  cancelLabel?: string;
  /** Highlight as destructive and default focus to Cancel unless `defaultConfirm` is set. */
  destructive?: boolean;
  /** Optional exact token the user must type before confirming (e.g. peer name or `"DELETE"`). */
  confirmToken?: string;
  /** Initial button focus in Yes/No mode (defaults to `false` when destructive, `true` otherwise). */
  defaultConfirm?: boolean;
  getRows?: () => number;
  onConfirm: () => void;
  onCancel: () => void;
  footerHints?: string;
}

/**
 * Reusable in-overlay confirmation view supporting both Yes/No selection and
 * typed confirmation tokens for destructive actions.
 */
export class InOverlayConfirmView implements Component {
  private selectedConfirm: boolean;
  private readonly tokenInput: Input | null;
  private error = "";
  private fallbackGetRows: (() => number) | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: InOverlayConfirmOptions,
  ) {
    this.selectedConfirm = options.defaultConfirm ?? !options.destructive;
    if (options.confirmToken) {
      this.tokenInput = new Input({
        placeholder: options.confirmToken,
        placeholderStyle: (s) => this.theme.fg("dim", s),
      });
      this.tokenInput.focused = true;
      this.tokenInput.onSubmit = () => this.submitToken();
      this.tokenInput.onEscape = () => this.options.onCancel();
    } else {
      this.tokenInput = null;
    }
    log.debug("confirm_view_init", {
      title: options.title,
      destructive: !!options.destructive,
      typedToken: !!options.confirmToken,
    });
  }

  /** Set a fallback terminal-row provider (automatically wired by `OverlayListDashboard.pushView`). */
  setRowsProvider(getRows: () => number): void {
    this.fallbackGetRows = getRows;
  }

  private submitToken(): void {
    const expected = this.options.confirmToken ?? "";
    const entered = this.tokenInput?.getValue().trim() ?? "";
    if (entered !== expected) {
      this.error = `Type "${expected}" to confirm`;
      return;
    }
    this.error = "";
    log.debug("confirm_view_confirmed", { title: this.options.title, mode: "token" });
    this.options.onConfirm();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      log.debug("confirm_view_cancelled", { title: this.options.title });
      this.options.onCancel();
      return;
    }

    if (this.tokenInput) {
      if (matchesKey(data, Key.enter)) {
        this.submitToken();
        return;
      }
      this.error = "";
      this.tokenInput.handleInput(data);
      return;
    }

    if (matchesOverlayKey(data, "y") || matchesOverlayKey(data, "Y")) {
      log.debug("confirm_view_confirmed", { title: this.options.title, mode: "shortcut" });
      this.options.onConfirm();
      return;
    }
    if (matchesOverlayKey(data, "n") || matchesOverlayKey(data, "N")) {
      log.debug("confirm_view_cancelled", { title: this.options.title, mode: "shortcut" });
      this.options.onCancel();
      return;
    }
    if (
      matchesKey(data, Key.left) ||
      matchesKey(data, Key.right) ||
      matchesKey(data, Key.up) ||
      matchesKey(data, Key.down) ||
      matchesKey(data, Key.tab) ||
      matchesOverlayKey(data, "h") ||
      matchesOverlayKey(data, "l") ||
      matchesOverlayKey(data, "j") ||
      matchesOverlayKey(data, "k")
    ) {
      this.selectedConfirm = !this.selectedConfirm;
      return;
    }
    if (matchesKey(data, Key.enter) || matchesOverlayKey(data, Key.space)) {
      if (this.selectedConfirm) {
        log.debug("confirm_view_confirmed", { title: this.options.title, mode: "enter" });
        this.options.onConfirm();
      } else {
        log.debug("confirm_view_cancelled", { title: this.options.title, mode: "enter" });
        this.options.onCancel();
      }
    }
  }

  render(width: number): string[] {
    const t = this.theme;
    const safeWidth = Math.max(10, width);
    const innerWidth = Math.max(10, safeWidth - 2);
    const messageLines: string[] = [];
    const controlLines: string[] = [];

    for (const msgLine of toMessageLines(this.options.message)) {
      for (const wl of wrapTextWithAnsi(msgLine, Math.max(10, innerWidth - 4))) {
        messageLines.push(`  ${t.fg("text", wl)}`);
      }
    }
    if (messageLines.length > 0) messageLines.push("");

    if (this.tokenInput && this.options.confirmToken) {
      controlLines.push(
        truncateToWidth(
          `  ${t.fg("warning", `Type "${this.options.confirmToken}" to confirm:`)}`,
          innerWidth,
        ),
      );
      for (const il of this.tokenInput.render(Math.max(10, innerWidth - 4))) {
        controlLines.push(truncateToWidth(`  ${il}`, innerWidth));
      }
      if (this.error) {
        controlLines.push(truncateToWidth(`  ${t.fg("error", `⚠ ${this.error}`)}`, innerWidth));
      }
    } else {
      const confirmLabel = this.options.confirmLabel ?? "Confirm";
      const cancelLabel = this.options.cancelLabel ?? "Cancel";
      const confirmColor = this.options.destructive ? "error" : "success";
      const confirmBtn = this.selectedConfirm
        ? `${t.fg("accent", "❯")} ${t.fg(confirmColor, t.bold(`[ ${confirmLabel} ]`))}`
        : `  ${t.fg("dim", `[ ${confirmLabel} ]`)}`;
      const cancelBtn = !this.selectedConfirm
        ? `${t.fg("accent", "❯")} ${t.fg("accent", t.bold(`[ ${cancelLabel} ]`))}`
        : `  ${t.fg("dim", `[ ${cancelLabel} ]`)}`;
      controlLines.push(truncateToWidth(`  ${confirmBtn}    ${cancelBtn}`, innerWidth));
    }

    const defaultHints = this.tokenInput
      ? "Type exact confirmation · Enter confirm · Esc cancel"
      : "←→/↑↓ switch · Enter confirm · y yes · n/Esc cancel";

    return renderOverlayFrame(t, safeWidth, {
      title: this.options.title,
      borderTitle: this.options.destructive ? "Confirm destructive action" : "Confirm",
      bodyLines: messageLines,
      pinnedBottomLines: controlLines,
      footerHints: this.options.footerHints ?? defaultHints,
      maxRows: this.options.getRows?.() ?? this.fallbackGetRows?.() ?? 30,
    });
  }

  invalidate(): void {}
}

// ── 3. InOverlayChoiceView ───────────────────────────────────────────

export interface OverlayChoiceOption<TValue = string> {
  value: TValue;
  label: string;
  description?: string;
  /** Optional single-key shortcut to pick this option immediately. */
  shortcut?: string;
  disabled?: boolean;
}

export interface InOverlayChoiceOptions<TValue = string> {
  title: string;
  message?: string | readonly string[];
  options: readonly OverlayChoiceOption<TValue>[];
  initialValue?: TValue;
  getRows?: () => number;
  onSelect: (value: TValue, option: OverlayChoiceOption<TValue>) => void;
  onCancel: () => void;
  footerHints?: string;
}

/**
 * Reusable in-overlay multi-option picker with keyboard navigation and optional shortcuts.
 */
export class InOverlayChoiceView<TValue = string> implements Component {
  private selectedIndex = 0;
  private fallbackGetRows: (() => number) | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: InOverlayChoiceOptions<TValue>,
  ) {
    const initialIdx =
      options.initialValue !== undefined
        ? options.options.findIndex(
            (opt) => opt.value === options.initialValue && !opt.disabled,
          )
        : -1;
    if (initialIdx >= 0) {
      this.selectedIndex = initialIdx;
    } else {
      const firstEnabled = options.options.findIndex((opt) => !opt.disabled);
      this.selectedIndex = firstEnabled >= 0 ? firstEnabled : 0;
    }
    log.debug("choice_view_init", {
      title: options.title,
      options: options.options.length,
    });
  }

  /** Set a fallback terminal-row provider (automatically wired by `OverlayListDashboard.pushView`). */
  setRowsProvider(getRows: () => number): void {
    this.fallbackGetRows = getRows;
  }

  private moveSelection(delta: 1 | -1): void {
    const opts = this.options.options;
    if (opts.length === 0) return;
    let next = this.selectedIndex;
    for (let step = 0; step < opts.length; step++) {
      next = (next + delta + opts.length) % opts.length;
      if (!opts[next].disabled) {
        this.selectedIndex = next;
        return;
      }
    }
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.up) || matchesOverlayKey(data, "k")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, Key.down) || matchesOverlayKey(data, "j")) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const opt = this.options.options[this.selectedIndex];
      if (opt && !opt.disabled) {
        log.debug("choice_view_selected", { title: this.options.title, index: this.selectedIndex });
        this.options.onSelect(opt.value, opt);
      }
      return;
    }

    const normalized = normalizeOverlayKey(data);
    if (normalized) {
      const match = this.options.options.find(
        (opt) => !opt.disabled && opt.shortcut && opt.shortcut === normalized,
      );
      if (match) {
        log.debug("choice_view_shortcut_selected", {
          title: this.options.title,
          shortcut: normalized,
        });
        this.options.onSelect(match.value, match);
      }
    }
  }

  render(width: number): string[] {
    const t = this.theme;
    const safeWidth = Math.max(10, width);
    const innerWidth = Math.max(10, safeWidth - 2);
    const footerHints = this.options.footerHints ?? "↑↓/jk select · Enter choose · Esc cancel";
    const footerCount = wrapFooterHints(footerHints, safeWidth, {
      indent: "  ",
      continuationIndent: "  ",
    }).length;
    const rows = this.options.getRows?.() ?? this.fallbackGetRows?.() ?? 30;
    const maxBody = computeOverlayBodyHeight(rows, 0, footerCount);

    const messageLines: string[] = [];
    for (const msgLine of toMessageLines(this.options.message)) {
      for (const wl of wrapTextWithAnsi(msgLine, Math.max(10, innerWidth - 4))) {
        messageLines.push(`  ${t.fg("dim", wl)}`);
      }
    }
    if (messageLines.length > 0) messageLines.push("");

    const optionLines: string[] = [];
    if (this.options.options.length === 0) {
      optionLines.push(`  ${t.fg("dim", "(no options)")}`);
    } else {
      // Reserve space so options remain visible even when `message` is long.
      const minListRows = Math.min(this.options.options.length, Math.max(1, Math.ceil(maxBody / 2)));
      const msgBudget = Math.max(0, maxBody - minListRows);
      const listHeight = Math.max(1, maxBody - Math.min(messageLines.length, msgBudget));
      let start = 0;
      if (this.options.options.length > listHeight) {
        start = Math.min(
          Math.max(0, this.selectedIndex - Math.floor(listHeight / 2)),
          this.options.options.length - listHeight,
        );
      }
      const end = Math.min(this.options.options.length, start + listHeight);
      for (let i = start; i < end; i++) {
        const opt = this.options.options[i];
        const isSelected = i === this.selectedIndex && !opt.disabled;
        const cursor = isSelected ? t.fg("accent", "❯") : " ";
        const badge = opt.shortcut ? `${t.fg("dim", `[${opt.shortcut}]`)} ` : "";
        const label = opt.disabled
          ? t.fg("dim", `${opt.label} (unavailable)`)
          : isSelected
            ? t.fg("accent", opt.label)
            : t.fg("text", opt.label);
        const desc = opt.description ? ` ${t.fg("dim", `— ${opt.description}`)}` : "";
        optionLines.push(truncateToWidth(`  ${cursor} ${badge}${label}${desc}`, innerWidth));
      }
    }

    return renderOverlayFrame(t, safeWidth, {
      title: this.options.title,
      borderTitle: "Choose",
      bodyLines: messageLines,
      pinnedBottomLines: optionLines,
      footerHints,
      maxRows: rows,
    });
  }

  invalidate(): void {}
}

// ── 4. InOverlayInputView ────────────────────────────────────────────

export interface InOverlayInputOptions {
  title: string;
  message?: string | readonly string[];
  label?: string;
  initialValue?: string;
  placeholder?: string;
  /** Trim input value before validating and passing to `onSubmit`. */
  trim?: boolean;
  /** Optional validator returning an error message, or null/undefined/"" when valid. */
  validate?: (value: string) => string | null | undefined;
  getRows?: () => number;
  onSubmit: (value: string) => void;
  onCancel: () => void;
  footerHints?: string;
}

/**
 * Reusable in-overlay single-line text input with prefill, placeholder, and inline validation.
 */
export class InOverlayInputView implements Component {
  private readonly input: Input;
  private error = "";
  private fallbackGetRows: (() => number) | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: InOverlayInputOptions,
  ) {
    this.input = new Input({
      placeholder: options.placeholder,
      placeholderStyle: (s) => this.theme.fg("dim", s),
    });
    this.input.focused = true;
    if (options.initialValue) {
      this.input.setValue(options.initialValue);
    }
    this.input.onSubmit = () => this.submit();
    this.input.onEscape = () => this.options.onCancel();
    log.debug("input_view_init", { title: options.title });
  }

  /** Set a fallback terminal-row provider (automatically wired by `OverlayListDashboard.pushView`). */
  setRowsProvider(getRows: () => number): void {
    this.fallbackGetRows = getRows;
  }

  getValue(): string {
    return this.input.getValue();
  }

  private submit(): void {
    const raw = this.input.getValue();
    const val = this.options.trim ? raw.trim() : raw;
    const err = this.options.validate?.(val);
    if (err) {
      this.error = err;
      return;
    }
    this.error = "";
    log.debug("input_view_submitted", { title: this.options.title, length: val.length });
    this.options.onSubmit(val);
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      log.debug("input_view_cancelled", { title: this.options.title });
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.submit();
      return;
    }
    this.error = "";
    this.input.handleInput(data);
  }

  render(width: number): string[] {
    const t = this.theme;
    const safeWidth = Math.max(10, width);
    const innerWidth = Math.max(10, safeWidth - 2);
    const messageLines: string[] = [];
    const controlLines: string[] = [];

    const msgLines = toMessageLines(this.options.message);
    for (const msgLine of msgLines) {
      for (const wl of wrapTextWithAnsi(msgLine, Math.max(10, innerWidth - 4))) {
        messageLines.push(`  ${t.fg("dim", wl)}`);
      }
    }
    if (msgLines.length > 0) messageLines.push("");

    if (this.options.label) {
      controlLines.push(truncateToWidth(`  ${t.fg("text", this.options.label)}`, innerWidth));
    }
    for (const il of this.input.render(Math.max(10, innerWidth - 4))) {
      controlLines.push(truncateToWidth(`  ${il}`, innerWidth));
    }
    if (this.error) {
      controlLines.push(truncateToWidth(`  ${t.fg("error", `⚠ ${this.error}`)}`, innerWidth));
    }

    return renderOverlayFrame(t, safeWidth, {
      title: this.options.title,
      borderTitle: this.options.label ?? "Input",
      bodyLines: messageLines,
      pinnedBottomLines: controlLines,
      footerHints: this.options.footerHints ?? "Enter submit · Esc cancel",
      maxRows: this.options.getRows?.() ?? this.fallbackGetRows?.() ?? 30,
    });
  }

  invalidate(): void {}
}
