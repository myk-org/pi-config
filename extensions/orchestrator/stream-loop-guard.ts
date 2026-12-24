/**
 * Streaming repetition/degeneration loop abort guard (issues #1374, #1867).
 *
 * Some providers intermittently fail to emit `<EOS>` and either stream hundreds
 * of repeated short lines (e.g. `.\n.\n.\n...`) / repeated 2–4 line blocks until
 * hitting the token limit, or continue past the end of a reply with a bare role
 * marker (`user`/`assistant`) followed by hallucinated harness-injected turn
 * blocks (`[from <peer> @ ...]`, `## Async Agent Result:`, etc.). This module
 * inspects `message_update` text/thinking deltas with an O(1) sliding tail
 * buffer, ignores fenced code blocks and legitimate structural constructs (GFM
 * tables, bounded unified diff hunks, pretty-printed JSON containers, and
 * Markdown list items), and calls `ctx.abort()` once per message on unambiguous
 * degeneration.
 *
 * Issue #2088 adds two slower loops that used to run to the output limit: endless
 * whitespace, and a reply that keeps restating itself with small wording changes. It also
 * removes the repeated part from context on `turn_end`, and restarts messages that were
 * queued when the abort happened (Pi never drains its queue after an abort).
 */
import { createHash } from "node:crypto";
import type { ExtensionAPI, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "../shared/logger.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  clearStreamLoopAborted,
  markStreamLoopAborted,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { sendSystemNote, SYSTEM_NOTE_MARKER } from "../shared/system-note.js";
import {
  clearDeliveries,
  markDeliveryStarted,
  matchesDelivery,
  pendingDeliveries,
  type QueuedDelivery,
} from "../shared/queued-deliveries.js";

const defaultLog = createLogger("orchestrator");

export const CONSECUTIVE_LINE_THRESHOLD = 12;
export const BLOCK_REPEAT_THRESHOLD = 5;
export const MIN_BLOCK_SIZE = 2;
export const MAX_BLOCK_SIZE = 4;
export const HALLUCINATED_TURN_MAX_GAP_LINES = 2;
/** Consecutive whitespace characters (outside code fences) that can only be a runaway reply. */
export const WHITESPACE_RUN_THRESHOLD = 4096;
/** A reply is restating itself when this many consecutive non-blank lines… */
export const RECURRING_WINDOW_LINES = 80;
/** …contain at most this many different lines. */
export const RECURRING_MAX_DISTINCT = 8;

const MAX_RECENT_LINES = Math.max(
  CONSECUTIVE_LINE_THRESHOLD,
  MAX_BLOCK_SIZE * BLOCK_REPEAT_THRESHOLD,
);
const MAX_TRACKED_LINE_LEN = 512;

// CommonMark fenced code blocks allow only 0–3 leading spaces (4+ spaces or tabs are indented code).
const BACKTICK_OPEN_RE = /^ {0,3}(`{3,})([^`]*)$/;
const TILDE_OPEN_RE = /^ {0,3}(~{3,})(.*)$/;
const BACKTICK_CLOSE_RE = /^ {0,3}(`{3,})[ \t]*$/;
const TILDE_CLOSE_RE = /^ {0,3}(~{3,})[ \t]*$/;

const GFM_TABLE_MULTI_COL_DELIM_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/;
const GFM_TABLE_SINGLE_COL_DELIM_RE = /^\|\s*:?-{3,}:?\s*\|$/;
const MAX_DIFF_HUNK_LINES = 10_000;
const DIFF_HUNK_HEADER_RE = /^@@ -\d{1,7}(?:,(\d{1,5}))? \+\d{1,7}(?:,(\d{1,5}))? @@(?: |$)/;
const MARKDOWN_LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+\S/;
const CLOSING_DELIMITER_RE = /^[}\]),;]+$/;

const JSON_CLOSER_RE = /^[}\]]+,?$/;
const JSON_PROPERTY_RE = /^"(?:[^"\\]|\\.)*"\s*:\s*(.+)$/;

// Bare chat-template role lines at column 0 (excludes indented code blocks, bullets, headings, prose).
const BARE_ROLE_LINE_RE = /^(?:user|assistant)[ \t]*$/;
// Prefix-anchored harness headers (safe to match mid-line or on oversized retained prefixes).
const HARNESS_TURN_PREFIX_RES: readonly RegExp[] = [
  /^\[from (?:USER \(a human\), via )?[^\s\]]+(?: → [^\s\]]+)?(?: @ \S[^\]]*)?\][ \t]/,
  /^## Async Agent Result:[ \t]/,
  /^Starting points for this task \(from the Trail code map\):[ \t]/,
];
// Full-line exact harness markers (require a complete, non-oversized line).
const HARNESS_TURN_EXACT_LINE_RES: readonly RegExp[] = [
  /^\[from (?:USER \(a human\), via )?[^\s\]]+(?: → [^\s\]]+)?(?: @ \S[^\]]*)?\][ \t]*$/,
  /^## Async Agent Result:[ \t]*$/,
  /^Starting points for this task \(from the Trail code map\):[ \t]*$/,
  /^<review-lessons>[ \t]*$/,
];
// `# Async Agents Status` is an ordinary heading on its own, so require its harness-emitted body line.
const ASYNC_AGENTS_STATUS_HEADING_RE = /^# Async Agents Status[ \t]*$/;
const ASYNC_AGENTS_STATUS_BODY_RE =
  /^(?:No async agents running\.|\d+ async agent\(s\) running — kill any that are no longer needed:)[ \t]*$/;

export type StreamKind = "text" | "thinking";
export type RepetitionKind =
  | "repeated_line"
  | "repeated_block"
  | "hallucinated_turn"
  | "whitespace_run"
  | "recurring_lines";

export interface StreamLoopDetection {
  kind: RepetitionKind;
  stream: StreamKind;
  runLength: number;
  /** Redacted structural fingerprint (never contains raw streamed text or thinking). */
  sample: string;
  sampleLength: number;
  sampleHash: string;
}

interface FenceState {
  char: "`" | "~";
  length: number;
}

interface DiffHunkState {
  oldRemaining: number;
  newRemaining: number;
}

interface LineEntry {
  raw: string;
  trimmed: string;
}

interface RoleMarkerState {
  line: string;
  remainingLines: number;
  awaitingAsyncStatusBody?: boolean;
  asyncStatusRemainingLines?: number;
}

function matchesHarnessTurnPrefix(line: string, isCompleteLine: boolean): boolean {
  if (HARNESS_TURN_PREFIX_RES.some((re) => re.test(line))) return true;
  return isCompleteLine && HARNESS_TURN_EXACT_LINE_RES.some((re) => re.test(line));
}

function matchOpeningFence(line: string): FenceState | null {
  const backticks = BACKTICK_OPEN_RE.exec(line);
  if (backticks) return { char: "`", length: backticks[1].length };
  const tildes = TILDE_OPEN_RE.exec(line);
  if (tildes) return { char: "~", length: tildes[1].length };
  return null;
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const match = fence.char === "`" ? BACKTICK_CLOSE_RE.exec(line) : TILDE_CLOSE_RE.exec(line);
  return match !== null && match[1].length >= fence.length;
}

function isGfmTableDelimiter(trimmed: string): boolean {
  return GFM_TABLE_MULTI_COL_DELIM_RE.test(trimmed) || GFM_TABLE_SINGLE_COL_DELIM_RE.test(trimmed);
}

function isTablePipeRow(trimmed: string): boolean {
  return trimmed.includes("|") && /[^|\s]/.test(trimmed);
}

function parseDiffHunkHeader(line: string): DiffHunkState | null {
  const match = DIFF_HUNK_HEADER_RE.exec(line);
  if (!match) return null;
  const oldRemaining = match[1] !== undefined ? Number(match[1]) : 1;
  const newRemaining = match[2] !== undefined ? Number(match[2]) : 1;
  if (
    !Number.isSafeInteger(oldRemaining) ||
    !Number.isSafeInteger(newRemaining) ||
    oldRemaining > MAX_DIFF_HUNK_LINES ||
    newRemaining > MAX_DIFF_HUNK_LINES ||
    (oldRemaining === 0 && newRemaining === 0)
  ) {
    return null;
  }
  return { oldRemaining, newRemaining };
}

function isValidJsonValueFragment(val: string): boolean {
  const trimmed = val.trim();
  if (trimmed === "{" || trimmed === "[") return true;
  const candidate = trimmed.endsWith(",") ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (candidate.length === 0) return false;
  try {
    JSON.parse(candidate);
    return true;
  } catch {
    return false;
  }
}

function isValidJsonLine(trimmed: string): boolean {
  if (JSON_CLOSER_RE.test(trimmed)) return true;
  const prop = JSON_PROPERTY_RE.exec(trimmed);
  if (prop) return isValidJsonValueFragment(prop[1]);
  return isValidJsonValueFragment(trimmed);
}

/** Net JSON container depth delta outside double-quoted strings, or null on unterminated string. */
function computeJsonDepthDelta(trimmed: string): number | null {
  let delta = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      delta += 1;
    } else if (ch === "}" || ch === "]") {
      delta -= 1;
    }
  }
  return inString ? null : delta;
}

function redactSample(text: string): { sample: string; sampleLength: number; sampleHash: string } {
  const sampleLength = text.length;
  const sampleHash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return {
    sample: `<redacted:len=${sampleLength},sha256=${sampleHash}>`,
    sampleLength,
    sampleHash,
  };
}

/** Sliding window over the last non-blank lines, counting how many are different. */
class RecurringLineWindow {
  private readonly lines: Array<{ key: string; listItem: boolean }> = [];
  private readonly counts = new Map<string, number>();
  private listItems = 0;

  clear(): void {
    this.lines.length = 0;
    this.counts.clear();
    this.listItems = 0;
  }

  /** Add a line and return true when the window is full of the same few lines. */
  add(key: string, listItem = false): boolean {
    if (key.length === 0) return false;
    this.lines.push({ key, listItem });
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    if (listItem) this.listItems += 1;
    if (this.lines.length > RECURRING_WINDOW_LINES) {
      const old = this.lines.shift()!;
      const left = this.counts.get(old.key)! - 1;
      if (left === 0) this.counts.delete(old.key);
      else this.counts.set(old.key, left);
      if (old.listItem) this.listItems -= 1;
    }
    return (
      this.lines.length === RECURRING_WINDOW_LINES &&
      this.counts.size <= RECURRING_MAX_DISTINCT &&
      // Long checklists legitimately repeat an item, so lists alone never count as a loop.
      this.listItems * 2 < RECURRING_WINDOW_LINES
    );
  }
}

/** Number of whitespace characters at the end of `text`. */
function trailingWhitespace(text: string): number {
  let i = text.length;
  while (i > 0 && /\s/.test(text[i - 1])) i -= 1;
  return text.length - i;
}

class StreamLineTracker {
  private pendingLine = "";
  private pendingOversized = false;
  /** Length and hash of what an oversized line has beyond its retained prefix. */
  private overflowLength = 0;
  private overflowHash = 0;
  private openFence: FenceState | null = null;
  private diffHunk: DiffHunkState | null = null;
  private inMarkdownTable = false;
  private prevLineTableHeader = false;
  private jsonDepth = 0;
  private hasCommittedNonEmptyLine = false;
  private roleMarker: RoleMarkerState | null = null;
  private readonly recentLines: LineEntry[] = [];
  private readonly recurring = new RecurringLineWindow();
  private whitespaceRun = 0;

  constructor(private readonly stream: StreamKind) {}

  /** Forget repetition history at a structural boundary (fence, table, diff, JSON). */
  private clearRecent(): void {
    this.recentLines.length = 0;
    this.recurring.clear();
  }

  private noteRecurring(key: string, listItem = false): StreamLoopDetection | null {
    if (!this.recurring.add(key, listItem)) return null;
    return {
      kind: "recurring_lines",
      stream: this.stream,
      runLength: RECURRING_WINDOW_LINES,
      ...redactSample(key),
    };
  }

  /** O(delta) check for endless whitespace, independent of line structure. */
  private trackWhitespace(delta: string): StreamLoopDetection | null {
    const trailing = trailingWhitespace(delta);
    this.whitespaceRun = trailing === delta.length ? this.whitespaceRun + trailing : trailing;
    if (this.openFence) this.whitespaceRun = 0;
    if (this.whitespaceRun < WHITESPACE_RUN_THRESHOLD) return null;
    return {
      kind: "whitespace_run",
      stream: this.stream,
      runLength: this.whitespaceRun,
      ...redactSample(""),
    };
  }

  reset(): void {
    this.pendingLine = "";
    this.pendingOversized = false;
    this.overflowLength = 0;
    this.overflowHash = 0;
    this.openFence = null;
    this.diffHunk = null;
    this.inMarkdownTable = false;
    this.prevLineTableHeader = false;
    this.jsonDepth = 0;
    this.hasCommittedNonEmptyLine = false;
    this.roleMarker = null;
    this.clearRecent();
    this.whitespaceRun = 0;
  }

  hasState(): boolean {
    return (
      this.pendingLine.length > 0 ||
      this.pendingOversized ||
      this.openFence !== null ||
      this.diffHunk !== null ||
      this.inMarkdownTable ||
      this.prevLineTableHeader ||
      this.jsonDepth > 0 ||
      this.hasCommittedNonEmptyLine ||
      this.roleMarker !== null ||
      this.recentLines.length > 0 ||
      this.whitespaceRun > 0
    );
  }

  push(delta: string): StreamLoopDetection | null {
    return this.pushLines(delta) ?? this.trackWhitespace(delta);
  }

  private pushLines(delta: string): StreamLoopDetection | null {
    let pos = 0;
    while (pos < delta.length) {
      const nl = delta.indexOf("\n", pos);
      if (nl === -1) {
        this.appendPending(delta.slice(pos));
        return this.checkPendingHallucinatedTurn();
      }
      this.appendPending(delta.slice(pos, nl));
      const detection = this.commitLine();
      if (detection) return detection;
      pos = nl + 1;
    }
    return null;
  }

  flush(): StreamLoopDetection | null {
    if (this.pendingLine.length === 0 && !this.pendingOversized) return null;
    return this.commitLine();
  }

  private appendPending(chunk: string): void {
    if (chunk.length === 0) return;
    if (this.pendingOversized) {
      this.noteOverflow(chunk);
      return;
    }
    // Allow 1 extra char for a trailing '\r' before '\n'.
    const remaining = MAX_TRACKED_LINE_LEN + 1 - this.pendingLine.length;
    if (chunk.length > remaining) {
      // Retain a bounded prefix so oversized harness turn lines (e.g. long `[from ...]` prompts) still match.
      const prefixRoom = Math.max(0, MAX_TRACKED_LINE_LEN - this.pendingLine.length);
      if (prefixRoom > 0) {
        this.pendingLine += chunk.slice(0, prefixRoom);
      }
      this.pendingOversized = true;
      this.noteOverflow(chunk.slice(prefixRoom));
      return;
    }
    this.pendingLine += chunk;
  }

  /** Fold dropped text into a hash, so long lines that only share a prefix stay different. */
  private noteOverflow(chunk: string): void {
    this.overflowLength += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      this.overflowHash = (Math.imul(this.overflowHash, 31) + chunk.charCodeAt(i)) | 0;
    }
  }

  private clearStructuralContext(): void {
    this.diffHunk = null;
    this.inMarkdownTable = false;
    this.prevLineTableHeader = false;
    this.jsonDepth = 0;
  }

  private consumeDiffHunkLine(raw: string): boolean {
    const hunk = this.diffHunk;
    if (!hunk) return false;
    if (raw === "\\ No newline at end of file") return true;
    if (raw.startsWith("+") && hunk.newRemaining > 0) {
      hunk.newRemaining -= 1;
    } else if (raw.startsWith("-") && hunk.oldRemaining > 0) {
      hunk.oldRemaining -= 1;
    } else if ((raw.startsWith(" ") || raw === "") && hunk.oldRemaining > 0 && hunk.newRemaining > 0) {
      hunk.oldRemaining -= 1;
      hunk.newRemaining -= 1;
    } else {
      this.diffHunk = null;
      return false;
    }
    if (hunk.oldRemaining === 0 && hunk.newRemaining === 0) {
      this.diffHunk = null;
    }
    return true;
  }

  private checkPendingHallucinatedTurn(): StreamLoopDetection | null {
    if (
      this.stream !== "text" ||
      this.roleMarker === null ||
      this.roleMarker.awaitingAsyncStatusBody ||
      this.openFence !== null ||
      this.diffHunk !== null ||
      this.jsonDepth > 0 ||
      this.inMarkdownTable
    ) {
      return null;
    }
    const pending = this.pendingLine.endsWith("\r")
      ? this.pendingLine.slice(0, -1)
      : this.pendingLine;
    if (!matchesHarnessTurnPrefix(pending, false)) return null;
    const markerLine = this.roleMarker.line;
    this.roleMarker = null;
    return {
      kind: "hallucinated_turn",
      stream: this.stream,
      runLength: 1,
      ...redactSample(`${markerLine}\n${pending.trim()}`),
    };
  }

  private trackHallucinatedTurn(
    raw: string,
    trimmed: string,
    opts: { allowArm: boolean; isCompleteLine: boolean },
  ): StreamLoopDetection | null {
    if (this.stream !== "text") return null;

    if (this.roleMarker !== null) {
      if (this.roleMarker.awaitingAsyncStatusBody) {
        if (opts.isCompleteLine && ASYNC_AGENTS_STATUS_BODY_RE.test(raw)) {
          const markerLine = this.roleMarker.line;
          this.roleMarker = null;
          return {
            kind: "hallucinated_turn",
            stream: this.stream,
            runLength: 1,
            ...redactSample(`${markerLine}\n# Async Agents Status\n${trimmed}`),
          };
        }
        if (trimmed.length === 0 && (this.roleMarker.asyncStatusRemainingLines ?? 0) > 1) {
          this.roleMarker.asyncStatusRemainingLines = (this.roleMarker.asyncStatusRemainingLines ?? 1) - 1;
          return null;
        }
        if (opts.allowArm && opts.isCompleteLine && BARE_ROLE_LINE_RE.test(raw)) {
          this.roleMarker = {
            line: trimmed,
            remainingLines: HALLUCINATED_TURN_MAX_GAP_LINES + 1,
          };
          return null;
        }
        this.roleMarker = null;
        return null;
      }

      if (matchesHarnessTurnPrefix(raw, opts.isCompleteLine)) {
        const markerLine = this.roleMarker.line;
        this.roleMarker = null;
        return {
          kind: "hallucinated_turn",
          stream: this.stream,
          runLength: 1,
          ...redactSample(`${markerLine}\n${trimmed}`),
        };
      }
      if (opts.isCompleteLine && ASYNC_AGENTS_STATUS_HEADING_RE.test(raw)) {
        this.roleMarker = {
          line: this.roleMarker.line,
          remainingLines: 0,
          awaitingAsyncStatusBody: true,
          asyncStatusRemainingLines: 2,
        };
        return null;
      }
      if (opts.allowArm && opts.isCompleteLine && BARE_ROLE_LINE_RE.test(raw)) {
        this.roleMarker = {
          line: trimmed,
          remainingLines: HALLUCINATED_TURN_MAX_GAP_LINES + 1,
        };
        return null;
      }
      this.roleMarker.remainingLines -= 1;
      if (this.roleMarker.remainingLines <= 0) {
        this.roleMarker = null;
      }
      return null;
    }

    if (
      opts.allowArm &&
      opts.isCompleteLine &&
      this.hasCommittedNonEmptyLine &&
      BARE_ROLE_LINE_RE.test(raw)
    ) {
      this.roleMarker = {
        line: trimmed,
        remainingLines: HALLUCINATED_TURN_MAX_GAP_LINES + 1,
      };
    }
    return null;
  }

  private commitLine(): StreamLoopDetection | null {
    const raw = this.pendingLine.endsWith("\r")
      ? this.pendingLine.slice(0, -1)
      : this.pendingLine;
    const oversized = this.pendingOversized || raw.length > MAX_TRACKED_LINE_LEN;
    const overflowKey = this.overflowLength > 0 ? `\0${this.overflowLength}:${this.overflowHash}` : "";
    this.pendingLine = "";
    this.pendingOversized = false;
    this.overflowLength = 0;
    this.overflowHash = 0;

    if (oversized) {
      if (!this.openFence) {
        if (
          this.roleMarker !== null &&
          !this.diffHunk &&
          this.jsonDepth === 0 &&
          !this.inMarkdownTable
        ) {
          const hallucinated = this.trackHallucinatedTurn(raw, raw.trim(), {
            allowArm: false,
            isCompleteLine: false,
          });
          if (hallucinated) return hallucinated;
        } else {
          this.roleMarker = null;
        }
        this.clearStructuralContext();
        this.recentLines.length = 0;
      }
      if (raw.trim().length > 0) {
        this.hasCommittedNonEmptyLine = true;
      }
      return this.openFence ? null : this.noteRecurring(raw.trim() + overflowKey);
    }

    if (this.openFence) {
      if (isClosingFence(raw, this.openFence)) {
        this.openFence = null;
        this.roleMarker = null;
        this.clearRecent();
      }
      if (raw.trim().length > 0) {
        this.hasCommittedNonEmptyLine = true;
      }
      return null;
    }

    const opened = matchOpeningFence(raw);
    if (opened) {
      this.openFence = opened;
      this.clearStructuralContext();
      this.roleMarker = null;
      this.clearRecent();
      this.hasCommittedNonEmptyLine = true;
      return null;
    }

    // Bounded unified diff hunks (`@@ -old,n +new,m @@`).
    if (this.diffHunk && this.consumeDiffHunkLine(raw)) {
      this.roleMarker = null;
      this.clearRecent();
      if (raw.trim().length > 0) {
        this.hasCommittedNonEmptyLine = true;
      }
      return null;
    }
    const nextHunk = parseDiffHunkHeader(raw);
    if (nextHunk) {
      this.clearStructuralContext();
      this.diffHunk = nextHunk;
      this.roleMarker = null;
      this.clearRecent();
      this.hasCommittedNonEmptyLine = true;
      return null;
    }

    const trimmed = raw.trim();

    // Un-fenced pretty-printed JSON containers (`{` / `[`).
    if (this.jsonDepth > 0) {
      if (trimmed.length > 0 && isValidJsonLine(trimmed)) {
        const delta = computeJsonDepthDelta(trimmed);
        if (delta !== null) {
          this.jsonDepth = Math.max(0, this.jsonDepth + delta);
          this.prevLineTableHeader = false;
          this.roleMarker = null;
          this.clearRecent();
          this.hasCommittedNonEmptyLine = true;
          return null;
        }
      }
      this.jsonDepth = 0;
    } else if (trimmed === "{" || trimmed === "[") {
      this.inMarkdownTable = false;
      this.prevLineTableHeader = false;
      this.jsonDepth = 1;
      this.roleMarker = null;
      this.clearRecent();
      this.hasCommittedNonEmptyLine = true;
      return null;
    }

    // GFM markdown tables require a header row followed by a delimiter row (`| --- |`).
    if (this.inMarkdownTable) {
      if (isTablePipeRow(trimmed)) {
        this.roleMarker = null;
        this.clearRecent();
        this.hasCommittedNonEmptyLine = true;
        return null;
      }
      this.inMarkdownTable = false;
    } else if (this.prevLineTableHeader && isGfmTableDelimiter(trimmed)) {
      this.inMarkdownTable = true;
      this.prevLineTableHeader = false;
      this.roleMarker = null;
      this.clearRecent();
      this.hasCommittedNonEmptyLine = true;
      return null;
    }
    this.prevLineTableHeader = isTablePipeRow(trimmed) && !isGfmTableDelimiter(trimmed);

    // Valid Markdown bullet/numbered list items (e.g. `- [ ] TODO`, `1. step`); bare `-` is not matched.
    if (MARKDOWN_LIST_ITEM_RE.test(trimmed)) {
      this.prevLineTableHeader = false;
      this.roleMarker = null;
      this.recentLines.length = 0;
      this.hasCommittedNonEmptyLine = true;
      return this.noteRecurring(trimmed, true);
    }

    const hallucinated = this.trackHallucinatedTurn(raw, trimmed, {
      allowArm: true,
      isCompleteLine: true,
    });
    if (trimmed.length > 0) {
      this.hasCommittedNonEmptyLine = true;
    }
    if (hallucinated) return hallucinated;

    this.recentLines.push({ raw, trimmed });
    if (this.recentLines.length > MAX_RECENT_LINES) {
      this.recentLines.shift();
    }

    return this.detectLoop() ?? this.noteRecurring(trimmed);
  }

  private detectLoop(): StreamLoopDetection | null {
    const n = this.recentLines.length;
    const last = this.recentLines[n - 1];

    // Rule 1: >= 12 consecutive identical trimmed non-empty lines.
    if (last.trimmed.length > 0 && n >= CONSECUTIVE_LINE_THRESHOLD) {
      const start = n - CONSECUTIVE_LINE_THRESHOLD;
      let allMatch = true;
      let allSameRaw = true;
      for (let i = start; i < n - 1; i += 1) {
        if (this.recentLines[i].trimmed !== last.trimmed) {
          allMatch = false;
          break;
        }
        if (this.recentLines[i].raw !== last.raw) {
          allSameRaw = false;
        }
      }
      // Deeply nested JSON/code closing braces have identical trimmed text but varying indentation.
      if (allMatch && !(CLOSING_DELIMITER_RE.test(last.trimmed) && !allSameRaw)) {
        return {
          kind: "repeated_line",
          stream: this.stream,
          runLength: CONSECUTIVE_LINE_THRESHOLD,
          ...redactSample(last.trimmed),
        };
      }
    }

    // Rule 2: >= 5 consecutive exact repeats of a short 2–4 line block.
    for (let blockSize = MIN_BLOCK_SIZE; blockSize <= MAX_BLOCK_SIZE; blockSize += 1) {
      const windowSize = blockSize * BLOCK_REPEAT_THRESHOLD;
      if (n < windowSize) continue;
      const start = n - windowSize;

      const distinct = new Set<string>();
      let hasNonEmpty = false;
      let allClosingOrEmpty = true;
      for (let offset = 0; offset < blockSize; offset += 1) {
        const line = this.recentLines[start + offset].trimmed;
        distinct.add(line);
        if (line.length > 0) {
          hasNonEmpty = true;
          if (!CLOSING_DELIMITER_RE.test(line)) {
            allClosingOrEmpty = false;
          }
        }
      }
      // Require >= 2 distinct lines so single-line runs obey Rule 1's >= 12 threshold.
      if (!hasNonEmpty || distinct.size < 2) continue;

      let allBlocksMatch = true;
      let allBlocksSameRaw = true;
      for (let r = 1; r < BLOCK_REPEAT_THRESHOLD && allBlocksMatch; r += 1) {
        for (let offset = 0; offset < blockSize; offset += 1) {
          const base = this.recentLines[start + offset];
          const cur = this.recentLines[start + r * blockSize + offset];
          if (cur.trimmed !== base.trimmed) {
            allBlocksMatch = false;
            break;
          }
          if (cur.raw !== base.raw) {
            allBlocksSameRaw = false;
          }
        }
      }

      if (allBlocksMatch && !(allClosingOrEmpty && !allBlocksSameRaw)) {
        const blockText = this.recentLines
          .slice(start, start + blockSize)
          .map((entry) => entry.trimmed)
          .join("\n");
        return {
          kind: "repeated_block",
          stream: this.stream,
          runLength: BLOCK_REPEAT_THRESHOLD,
          ...redactSample(blockText),
        };
      }
    }

    return null;
  }
}

export class StreamLoopGuard {
  private aborted = false;
  private readonly streams: Record<StreamKind, StreamLineTracker> = {
    text: new StreamLineTracker("text"),
    thinking: new StreamLineTracker("thinking"),
  };

  reset(): void {
    this.aborted = false;
    this.streams.text.reset();
    this.streams.thinking.reset();
  }

  resetStream(stream: StreamKind): void {
    this.streams[stream].reset();
  }

  hasState(): boolean {
    return this.aborted || this.streams.text.hasState() || this.streams.thinking.hasState();
  }

  push(stream: StreamKind, delta: string): StreamLoopDetection | null {
    if (this.aborted || delta.length === 0) return null;
    const detection = this.streams[stream].push(delta);
    if (detection) {
      this.aborted = true;
    }
    return detection;
  }

  flush(stream: StreamKind): StreamLoopDetection | null {
    if (this.aborted) return null;
    const detection = this.streams[stream].flush();
    if (detection) {
      this.aborted = true;
    }
    return detection;
  }
}

/** Lines at the end of a reply that make up its loop, by the rule that caught it. */
const TAIL_WINDOW: Partial<Record<RepetitionKind, number>> = {
  repeated_line: CONSECUTIVE_LINE_THRESHOLD,
  repeated_block: MAX_BLOCK_SIZE * BLOCK_REPEAT_THRESHOLD,
  recurring_lines: RECURRING_WINDOW_LINES,
};

/**
 * Keep the real answer and drop the loop: cut where a line of the loop appears for the second
 * time. One copy of the loop stays, because its first pass can be part of the answer. Returns
 * null when the text does not end in the given kind of loop.
 */
export function trimRepeatedTail(text: string, kind: RepetitionKind): string | null {
  if (kind === "whitespace_run") {
    const kept = text.trimEnd();
    return text.length - kept.length >= WHITESPACE_RUN_THRESHOLD ? kept : null;
  }
  const window = TAIL_WINDOW[kind];
  if (window === undefined) return null;

  const lines: Array<{ key: string; start: number }> = [];
  let start = 0;
  for (const raw of text.split("\n")) {
    const key = raw.trim();
    if (key.length > 0) lines.push({ key, start });
    start += raw.length + 1;
  }
  // The final line may have been cut off mid-word.
  const last = lines.pop();
  if (!last) return null;
  const counts = new Map<string, number>();
  for (const { key } of lines.slice(-window)) counts.set(key, (counts.get(key) ?? 0) + 1);
  if (counts.size === 0 || counts.size > RECURRING_MAX_DISTINCT) return null;

  // Text after the loop is part of the reply: leave the whole block alone.
  if ((counts.get(lines[lines.length - 1].key) ?? 0) < 2) return null;
  if (![...counts.keys()].some((key) => key.startsWith(last.key))) return null;

  // Look only inside the loop, so a line the answer itself repeats is never a cut point.
  // The wording can drift, so step over a changed line while most of one pass is still there.
  const isLoopPass = (from: number): boolean =>
    from >= 0 &&
    new Set(lines.slice(from, from + counts.size).map((line) => line.key).filter((key) => counts.has(key)))
      .size * 2 > counts.size;
  let first = lines.length;
  while (first > 0) {
    if (counts.has(lines[first - 1].key)) first -= 1;
    else if (isLoopPass(first - counts.size)) first -= counts.size;
    else break;
  }
  const seen = new Set<string>();
  for (const { key, start: at } of lines.slice(first)) {
    if (counts.get(key)! < 2) continue;
    if (seen.has(key)) return text.slice(0, at).trimEnd();
    seen.add(key);
  }
  return null;
}

/** Kind of loop a finished text block ends in, or null. */
function findLoop(text: string): RepetitionKind | null {
  const guard = new StreamLoopGuard();
  return (guard.push("text", text) ?? guard.flush("text"))?.kind ?? null;
}

type TextPart = { type: "text"; text: string };

/** Return the reply's content without its repeated tail, or null when nothing should change. */
export function trimRunawayContent(content: unknown): unknown[] | null {
  if (!Array.isArray(content)) return null;
  // A reply with tool calls is left alone: its results refer to it.
  if (content.some((part) => part?.type === "toolCall")) return null;
  let changed = false;
  const kept: unknown[] = [];
  for (const part of content) {
    const text = part?.type === "text" ? (part as TextPart).text : undefined;
    const kind = typeof text === "string" ? findLoop(text) : null;
    const trimmed = kind && typeof text === "string" ? trimRepeatedTail(text, kind) : null;
    if (trimmed === null) {
      kept.push(part);
      continue;
    }
    changed = true;
    // A signature covers the original text, so it must not travel with the shortened one.
    if (trimmed.length > 0) kept.push({ type: "text", text: trimmed });
  }
  return changed ? kept : null;
}

function joinText(content: readonly unknown[]): string {
  return content
    .filter((part): part is TextPart => (part as TextPart)?.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export function registerStreamLoopGuard(
  pi: ExtensionAPI,
  opts?: { logger?: Logger },
): void {
  const log = opts?.logger ?? defaultLog;
  const guard = new StreamLoopGuard();
  let currentSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
  let markedSessionKey: string | null = null;
  // Set while a guard abort is settling: what was queued before `ctx.abort()` cleared it.
  let abortState: { queued: QueuedDelivery[]; resend: QueuedDelivery[]; queueIntact: boolean } | null =
    null;

  const clearMarkedAbort = (): void => {
    if (markedSessionKey !== null) {
      clearStreamLoopAborted(markedSessionKey);
      markedSessionKey = null;
    }
  };

  const reset = (reason: string, ctx?: unknown): void => {
    clearMarkedAbort();
    if (reason === "session_start" && ctx !== undefined) {
      currentSessionKey = resolveBridgeSessionKey(ctx);
    }
    if (guard.hasState()) {
      log.debug("stream_loop_guard_reset", { reason });
    }
    guard.reset();
  };

  pi.on("turn_start", (_event, ctx) => reset("turn_start", ctx));
  pi.on("message_start", (event, ctx) => {
    markDeliveryStarted((event as { message?: unknown } | undefined)?.message);
    reset("message_start", ctx);
  });
  pi.on("session_start", (_event, ctx) => {
    abortState = null;
    clearDeliveries("session_start");
    reset("session_start", ctx);
  });
  pi.on("session_shutdown", () => {
    abortState = null;
    clearDeliveries("session_shutdown");
    reset("session_shutdown");
  });

  // Drop the repeated part from what the model sees on later turns.
  pi.on("turn_end", (event) => {
    const message = event?.message as { role?: string; stopReason?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant") return undefined;

    if (abortState) {
      const pending = event.context?.pendingMessages ?? [];
      const { queued } = abortState;
      abortState.queueIntact = pending.length > 0;
      const survived = pending.some((msg) => queued.some((item) => matchesDelivery(item, msg)));
      abortState.resend = survived ? [] : queued;
    }

    const aborted = abortState !== null && message.stopReason === "aborted";
    if (!aborted && message.stopReason !== "length") return undefined;
    const content = trimRunawayContent(message.content);
    if (!content) return undefined;

    const text = joinText(content);
    let draft: SessionBoundaryDraft;
    if (aborted) {
      // Pi never replays an aborted reply, so carry its real answer in a hidden note.
      if (!text) return undefined;
      draft = {
        type: "custom_message",
        customType: "stream-loop-guard",
        content: `${SYSTEM_NOTE_MARKER}\nYour previous reply was stopped because it started repeating itself. The user saw this part of it:\n\n${text}`,
        display: false,
      };
    } else {
      draft = {
        type: "context_edit",
        targetId: event.messageEntryId,
        replacement: text ? { content: content as never } : null,
      };
    }
    log.info("stream_repetition_loop_trimmed", { draft: draft.type, keptChars: text.length });
    return { entries: [...(event.entries ?? []), draft] };
  });

  // Pi leaves its queue untouched (or cleared, in the TUI) after an abort. Start it again.
  pi.on("agent_settled", async () => {
    const state = abortState;
    abortState = null;
    if (state) {
      // Skip anything Pi delivered after the loop was detected.
      const waiting = new Set(pendingDeliveries());
      state.resend = state.resend.filter((item) => waiting.has(item));
    } else {
      // A user abort also clears the queue; do not resurrect those messages later.
      clearDeliveries("agent_settled");
      return;
    }
    try {
      if (state.resend.length > 0) {
        log.info("stream_loop_guard_resend_queued", { count: state.resend.length });
        for (const item of state.resend) item.pi.sendMessage(item.message, item.options);
      } else if (state.queueIntact) {
        log.info("stream_loop_guard_restart_queue");
        await sendSystemNote(
          pi,
          "Your previous reply was stopped because it started repeating itself. Messages that arrived meanwhile follow; handle them.",
          { customType: "stream-loop-guard", triggerTurn: true, deliverAs: "followUp", display: false },
        );
      }
    } catch (err) {
      log.error(
        "stream_loop_guard_restart_failed",
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  });

  pi.on("message_update", (event, ctx) => {
    const inner = (event as { assistantMessageEvent?: { type?: string; delta?: unknown } } | undefined)
      ?.assistantMessageEvent;
    if (!inner || typeof inner !== "object") return;

    if (inner.type === "text_start") {
      guard.resetStream("text");
      return;
    }
    if (inner.type === "thinking_start") {
      guard.resetStream("thinking");
      return;
    }

    let detection: StreamLoopDetection | null = null;
    if (inner.type === "text_end") {
      detection = guard.flush("text");
    } else if (inner.type === "thinking_end") {
      detection = guard.flush("thinking");
    } else if (inner.type === "text_delta" || inner.type === "thinking_delta") {
      if (typeof inner.delta !== "string" || inner.delta.length === 0) return;
      const stream: StreamKind = inner.type === "text_delta" ? "text" : "thinking";
      detection = guard.push(stream, inner.delta);
    } else {
      return;
    }

    if (!detection) return;

    log.warn("stream_repetition_loop_aborted", {
      kind: detection.kind,
      stream: detection.stream,
      runLength: detection.runLength,
      sample: detection.sample,
      sampleLength: detection.sampleLength,
      sampleHash: detection.sampleHash,
    });

    if (!isLiveExtensionCtx(ctx)) return;

    const fromCtx = resolveBridgeSessionKey(ctx);
    const sessionKey = fromCtx !== DEFAULT_BRIDGE_SESSION_KEY ? fromCtx : currentSessionKey;
    markStreamLoopAborted(sessionKey);
    markedSessionKey = sessionKey;
    abortState = { queued: pendingDeliveries(), resend: [], queueIntact: false };

    try {
      ctx.abort?.();
    } catch (err) {
      clearMarkedAbort();
      abortState = null;
      log.error(
        "stream_repetition_loop_abort_failed",
        err instanceof Error ? err : new Error(String(err)),
      );
    }

    if (ctx.hasUI) {
      try {
        const notifyMsg =
          detection.kind === "hallucinated_turn"
            ? "Aborted hallucinated role-turn continuation"
            : "Aborted streaming repetition loop";
        ctx.ui?.notify?.(notifyMsg, "warning");
      } catch (err) {
        log.debug("stream_repetition_loop_notify_failed", { error: String(err) });
      }
    }
  });
}
