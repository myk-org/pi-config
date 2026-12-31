/**
 * /qa overlay & configurable shortcut (default Alt+Q) (#1453, #1597):
 * - Extracts real human Q&A pairs from Pi's native `SessionManager.getTree()` (`SessionTreeNode` / `SessionEntry`),
 *   preserving Pi `/tree` labels (`node.label` / `getLabel()`) and distinguishing active-branch vs sibling-branch pairs
 * - Fullscreen scrollable list -> detail reader with `/` live filter and `b` active/all-branches toggle
 * - Native `ctx.navigateTree()` jump (`g`) to any selected Q&A entry from `/qa` command context
 * - 1-key quoting into the TUI editor via `ctx.ui.pasteToEditor()`: `r` quotes whole answer, `1`–`9` quotes section/item
 * - Final replies of background turns after a question (`laterReplies`) are kept below its answer: Pi does not record
 *   which reply answers which question, so the real answer can come in a later background turn (#2383)
 * - 1-line dim "buried answer" widget above editor when >= 1 background turn follows the latest active-branch human answer
 */

import type {
  CustomEntry,
  CustomMessageEntry,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  KeybindingsManager,
  SessionEntry,
  SessionTreeNode,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, KeyId, TUI } from "@earendil-works/pi-tui";
import {
  Key,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { hasInteractiveTui, isBrowserDispatch, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { resolveBridgeSessionKey } from "../shared/session-bridge.js";
import { SYSTEM_NOTE_MARKER } from "../shared/system-note.js";
import { bodyRowsFor, maxBodyRows, renderFrame, type FrameOptions } from "../shared/tui-frame.js";
import { normalizeShortcut } from "../shared/widget-visibility.js";
import {
  OVERLAY_OPTS,
  OverlayScrollDetail,
  matchesOverlayKey,
  normalizeOverlayKey,
  reconcileSelection,
  splitRow,
  type OverlaySelection,
} from "./overlay-dashboard.js";
import { getSetting } from "./project-settings.js";

const log = createLogger("qa-overlay");

export const QA_HINT_WIDGET_KEY = "qa-buried-answer";
export const QA_SHORTCUT_SETTING_KEY = "qa_overlay_shortcut" as const;
export const CRON_USER_MESSAGE_ENTRY_TYPE = "cron-user-message";

const MAX_SESSIONS = 32;
const MAX_QUOTABLE_SECTIONS = 9;
/** Digits kept free for later replies when the answer alone could use all of them. */
const MAX_RESERVED_REPLY_SECTIONS = 4;
const MAX_QUOTE_LABEL_CHARS = 72;
const MAX_PREVIEW_CHARS = 60;

// ── Public types ────────────────────────────────────────────────────

export interface QaSection {
  /** 1-based shortcut digit (`1`..`9`). */
  index: number;
  /** `"reply"` quotes a later reply as a whole. */
  kind: "heading" | "item" | "reply";
  label: string;
  /** 0-based line index within the text the section belongs to (`-1` for `"reply"`). */
  lineIndex: number;
  /** 0-based index in `pair.laterReplies`; absent for sections of `pair.answer`. */
  replyIndex?: number;
}

/** Final reply of a background turn between a question and the next message of the user. */
export interface QaLaterReply {
  entryId: string;
  text: string;
  timestamp?: string;
}

export interface QaPair {
  /** Stable identifier for overlay selection and dismissal tracking. */
  id: string;
  promptEntryId: string;
  answerEntryId: string;
  /** Safe entry ID for `ctx.navigateTree()` (avoids landing on an assistant message with open tool calls). */
  jumpTargetEntryId?: string;
  /** True when the turn ended with unresolved tool calls and has no safe tree-jump target. */
  hasUnfinishedToolCall?: boolean;
  question: string;
  questionPreview: string;
  answer: string;
  answerTitle: string;
  /** Quotable sections of the answer, then of the later replies. */
  sections: QaSection[];
  /** Oldest first; absent when no background turn replied. */
  laterReplies?: QaLaterReply[];
  timestamp?: string;
  /** Resolved Pi `/tree` label on the answer or prompt entry, if any. */
  label?: string;
  /** True when this Q&A pair lies on the active branch (`root -> getLeafId()`). */
  onActiveBranch?: boolean;
}

export interface QaHistory {
  /** Human Q&A pairs ordered newest-first. */
  pairs: QaPair[];
  /** Latest human Q&A pair when buried by >= 1 background turn before the next human prompt. */
  buriedLatest: QaPair | null;
  backgroundTurnsAfterLatest: number;
}

export interface QaTreeHistory {
  /** Active branch (`root -> getLeafId()`) Q&A history and buried-answer state. */
  active: QaHistory;
  /** Deduplicated human Q&A pairs across all branches in the session tree, newest-first. */
  allPairs: QaPair[];
  /** True when at least one Q&A pair exists outside the active branch. */
  hasOtherBranches: boolean;
  /** Count of Q&A pairs outside the active branch. */
  otherBranchPairCount: number;
}

/**
 * Structural subset of Pi's `SessionEntry` accepted by `extractQaHistory`.
 * Accepts real typed `SessionEntry` objects directly as well as lightweight test fixtures.
 */
export type QaSessionEntryInput =
  | SessionEntry
  | (Pick<CustomEntry, "type" | "id" | "customType" | "data"> & { timestamp?: string })
  | (Pick<CustomMessageEntry, "type" | "id" | "customType"> & {
      display?: boolean;
      details?: unknown;
      content?: unknown;
      timestamp?: string;
    })
  | {
      type: "message";
      id: string;
      timestamp?: string;
      message: {
        role: string;
        content?: unknown;
        customType?: string;
        display?: boolean;
        details?: unknown;
      };
    };

export interface ExtractQaHistoryOptions {
  /** Optional map of entry id -> Pi `/tree` label. */
  labelsById?: ReadonlyMap<string, string>;
  /** Optional active-branch membership flag applied to extracted pairs. */
  onActiveBranch?: boolean;
}

export interface ExtractQaTreeOptions {
  /** Optional fallback label resolver (e.g. `sessionManager.getLabel`) when a node omits `label`. */
  getLabel?: (entryId: string) => string | undefined;
  /** When true, only extract the active branch (`root -> leafId`) and skip traversing inactive branches. */
  activeOnly?: boolean;
}

// ── Text & Markdown helpers ─────────────────────────────────────────

/** Collapse whitespace and truncate cleanly with an ellipsis. */
function cleanPreview(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Strip common inline Markdown syntax while preserving snake_case identifiers. */
export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[\s([{"'])\*([^*]+)\*(?=[\s)\]}"'.,;:!?]|$)/g, "$1$2")
    .replace(/(^|[\s([{"'])_([^_]+)_(?=[\s)\]}"'.,;:!?]|$)/g, "$1$2")
    .replace(/^>\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Format a concise `Re: "<label>" — ` prefix for `ctx.ui.pasteToEditor()`. */
export function formatQuotePrefix(label: string): string {
  const cleaned = cleanPreview(
    stripInlineMarkdown(label)
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/"/g, "'")
      .replace(/:+$/, ""),
    MAX_QUOTE_LABEL_CHARS,
  );
  const safe = cleaned || "earlier answer";
  return `Re: "${safe}" — `;
}

/** Format a normalized KeyId (`"alt+q"`) into a human-friendly badge (`"Alt+Q"`), or `"/qa"` when disabled. */
export function formatShortcutLabel(shortcut: KeyId | null): string {
  if (!shortcut) return "/qa";
  return shortcut
    .split("+")
    .map((part) => {
      if (part.length === 1) return part.toUpperCase();
      return part[0].toUpperCase() + part.slice(1);
    })
    .join("+");
}

/** Format the 1-line dim buried-answer hint widget text. */
export function formatBuriedAnswerHint(pair: QaPair, shortcut: KeyId | null): string {
  const preview = cleanPreview(
    pair.questionPreview.replace(/"/g, "'"),
    MAX_PREVIEW_CHARS,
  );
  const trigger = formatShortcutLabel(shortcut);
  return `💬 Answer ready for "${preview}" — ${trigger} to read`;
}

/**
 * Extract up to 9 quotable Markdown headings (`#`–`######`) and numbered list items (`1.` / `1)`)
 * from an assistant answer, ignoring lines inside fenced code blocks.
 */
export function extractAnswerSections(markdown: string): QaSection[] {
  const lines = markdown.split(/\r?\n/);
  const sections: QaSection[] = [];
  let inFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (inFence === null) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence !== null) continue;

    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const label = cleanPreview(
        stripInlineMarkdown(headingMatch[1]).replace(/:+$/, ""),
        MAX_QUOTE_LABEL_CHARS,
      );
      if (label) {
        sections.push({
          index: sections.length + 1,
          kind: "heading",
          label,
          lineIndex: i,
        });
        if (sections.length >= MAX_QUOTABLE_SECTIONS) break;
      }
      continue;
    }

    const itemMatch = /^\s*\d{1,2}[.)]\s+(.+?)\s*$/.exec(line);
    if (itemMatch) {
      const label = cleanPreview(
        stripInlineMarkdown(itemMatch[1]).replace(/:+$/, ""),
        MAX_QUOTE_LABEL_CHARS,
      );
      if (label) {
        sections.push({
          index: sections.length + 1,
          kind: "item",
          label,
          lineIndex: i,
        });
        if (sections.length >= MAX_QUOTABLE_SECTIONS) break;
      }
    }
  }

  return sections;
}

/** Number the sections of the answer and its later replies, so that every reply gets a digit while any is left. */
function extractPairSections(answer: string, replies: readonly QaLaterReply[]): QaSection[] {
  const reserved = Math.min(replies.length, MAX_RESERVED_REPLY_SECTIONS);
  const sections = extractAnswerSections(answer).slice(0, MAX_QUOTABLE_SECTIONS - reserved);
  for (const [replyIndex, reply] of replies.entries()) {
    const room = MAX_QUOTABLE_SECTIONS - sections.length;
    if (room === 0) break;
    const repliesAfter = replies.length - 1 - replyIndex;
    const label = extractAnswerTitle(reply.text, `later reply ${replyIndex + 1}`);
    const own: QaSection[] = [
      { index: 0, kind: "reply", label, lineIndex: -1 },
      ...extractAnswerSections(reply.text).filter((s) => s.label !== label),
    ];
    for (const section of own.slice(0, Math.max(1, room - repliesAfter))) {
      sections.push({ ...section, index: sections.length + 1, replyIndex });
    }
  }
  return sections;
}

/** Extract a concise heading or first meaningful prose line from an assistant answer. */
export function extractAnswerTitle(markdown: string, fallback = "earlier answer"): string {
  const lines = markdown.split(/\r?\n/);
  let inFence: string | null = null;

  for (const line of lines) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (inFence === null) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence !== null) continue;

    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    const unwrapped = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/\s+#+$/, "")
      .replace(/^\d{1,2}[.)]\s+/, "")
      .replace(/^[-*+]\s+/, "");
    const cleaned = cleanPreview(
      stripInlineMarkdown(unwrapped).replace(/:+$/, ""),
      MAX_QUOTE_LABEL_CHARS,
    );
    if (cleaned) return cleaned;
  }

  return cleanPreview(fallback, MAX_QUOTE_LABEL_CHARS) || "earlier answer";
}

// ── Branch Q&A extraction (human vs background classification) ──────

const AUTOMATED_USER_PATTERNS: readonly RegExp[] = [
  /^\[system message — not written by the user\]/i,
  /^##\s*Async Agent Result:/i,
  /^📡\s*(?:Connected to coms|Peer joined:|Peer left:)/i,
  /^\[(?:from|steer from|response from|broadcast from)\s+[^\]]+\]/i,
  /^\/reload-flag(?:\s|$)/i,
  /^\[reload-flag\]/i,
  /^🔄\s*Reload complete/i,
  /^\[cron:/i,
  /^##\s*Cron Result:/i,
  /^\[Task Focus Reminder\]/i,
  /^\[Task Reminder\]/i,
  /^\[Stuck Task/i,
  /^⚠️\s*Task reminder:/i,
  /^⏰\s*Idle task reminder/i,
  /^\[Background Advisor Observation\]/i,
];

/** True when a `role: "user"` message text is clearly automated/background traffic, not human prose. */
export function isAutomatedUserMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith(SYSTEM_NOTE_MARKER)) return true;
  return AUTOMATED_USER_PATTERNS.some((re) => re.test(trimmed));
}

const PASSIVE_CUSTOM_TYPES = new Set([
  "coms-peer-joined",
  "coms-peer-left",
  "coms-welcome",
  "memory-reminder",
  "qa-overlay",
  "snapshots",
  "worktree",
  "skill-maintenance",
]);

const MID_TURN_CUSTOM_TYPES = new Set([
  "standing-project-memory",
  "orchestrator-turn-context",
  "trail-turn-context",
  "review-lessons-turn-context",
  "magic-keyword-notice",
  "advisor-watchdog-note",
  "enforcement-violation",
  "tool-arg-rejected",
  "malformed-response-recovery",
  "skill-maintenance-nudge",
  "skill-builder-guide",
  "skill-builder-finish",
  "subagent-taskid-error",
  "subagent-chain-error",
]);

const RECOVERY_CUSTOM_TYPES = new Set([
  "subagent-chain-error",
  "subagent-taskid-error",
  "malformed-response-recovery",
]);

/**
 * Classify a `custom_message` / `role: "custom"` entry:
 * - `"passive"`: informational/hidden notice that does not trigger its own assistant turn.
 * - `"mid-turn"`: guardrail/steer/context injection belonging to whichever turn is already active.
 * - `"background"`: background turn trigger (async agent result, COMS inbound/response, idle recovery, task nudge, reload, etc.).
 */
export function classifyCustomMessage(
  customType: string,
  display?: boolean,
  details?: unknown,
): "passive" | "mid-turn" | "background" {
  const type = (customType || "").trim();
  const separateTurn =
    details !== null &&
    typeof details === "object" &&
    (details as { separateTurn?: unknown }).separateTurn === true;
  if (separateTurn) return "background";
  if (MID_TURN_CUSTOM_TYPES.has(type)) return "mid-turn";
  if (display === false) return "passive";
  if (PASSIVE_CUSTOM_TYPES.has(type)) return "passive";
  return "background";
}

/** Extract plain text (excluding thinking/toolCall blocks), toolCall IDs, and image/toolCall presence from message content. */
export function extractTextContent(content: unknown): {
  text: string;
  hasImage: boolean;
  hasToolCall: boolean;
  toolCallIds: string[];
} {
  if (typeof content === "string") {
    return { text: content.trim(), hasImage: false, hasToolCall: false, toolCallIds: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", hasImage: false, hasToolCall: false, toolCallIds: [] };
  }
  const parts: string[] = [];
  const toolCallIds: string[] = [];
  let hasImage = false;
  let hasToolCall = false;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: unknown; text?: unknown; id?: unknown };
    if (typed.type === "text" && typeof typed.text === "string") {
      const trimmed = typed.text.trim();
      if (trimmed) parts.push(trimmed);
    } else if (typed.type === "image") {
      hasImage = true;
    } else if (typed.type === "toolCall") {
      hasToolCall = true;
      toolCallIds.push(typeof typed.id === "string" && typed.id ? typed.id : `__anon_tc_${i}`);
    }
  }
  return { text: parts.join("\n\n").trim(), hasImage, hasToolCall, toolCallIds };
}

interface PendingHumanTurn {
  promptEntryId: string;
  question: string;
  promptTimestamp?: string;
  answerEntryId?: string;
  answer?: string;
  answerTimestamp?: string;
  /** True once an assistant message in this turn produced text without tool calls. */
  hasFinalTextAnswer: boolean;
  /** Tool-call IDs emitted by assistant messages in this turn awaiting a matching `toolResult`. */
  openToolCallIds: Set<string>;
  /** Latest entry ID in this turn that has zero open tool calls (safe for `ctx.navigateTree()`). */
  safeJumpEntryId?: string;
  /** Final replies of the background turns since this turn ended. */
  laterReplies: QaLaterReply[];
  /** True while a final text of the current background turn replaces the last of `laterReplies`. */
  backgroundTurnReplied: boolean;
}

interface QaWalkState {
  owner: "none" | "human" | "background";
  pending: PendingHumanTurn | null;
  latestHumanHasAnswer: boolean;
  backgroundTurnsAfterLatest: number;
  backgroundTurnCountedForTrigger: boolean;
  pendingCronCommands: string[];
}

interface QaWalkHooks {
  labelsById?: ReadonlyMap<string, string>;
  activeEntryIds?: ReadonlySet<string>;
  defaultOnActiveBranch?: boolean;
  onPair: (pair: QaPair) => void;
}

function createInitialWalkState(): QaWalkState {
  return {
    owner: "none",
    pending: null,
    latestHumanHasAnswer: false,
    backgroundTurnsAfterLatest: 0,
    backgroundTurnCountedForTrigger: false,
    pendingCronCommands: [],
  };
}

function cloneWalkState(state: QaWalkState): QaWalkState {
  return {
    owner: state.owner,
    pending: state.pending
      ? {
          ...state.pending,
          openToolCallIds: new Set(state.pending.openToolCallIds),
          laterReplies: [...state.pending.laterReplies],
        }
      : null,
    latestHumanHasAnswer: state.latestHumanHasAnswer,
    backgroundTurnsAfterLatest: state.backgroundTurnsAfterLatest,
    backgroundTurnCountedForTrigger: state.backgroundTurnCountedForTrigger,
    pendingCronCommands: [...state.pendingCronCommands],
  };
}

function finalizePendingTurn(state: QaWalkState, hooks: QaWalkHooks): void {
  const pending = state.pending;
  if (pending && !pending.answer) {
    // The turn of the question ended without text: the first later reply is the best answer there is.
    const first = pending.laterReplies.shift();
    if (first) {
      pending.answer = first.text;
      pending.answerEntryId = first.entryId;
      pending.answerTimestamp = first.timestamp;
      pending.safeJumpEntryId = first.entryId;
      pending.openToolCallIds.clear();
    }
  }
  if (!pending || !pending.answer || !pending.answerEntryId) {
    state.pending = null;
    return;
  }
  const questionPreview = cleanPreview(pending.question, MAX_PREVIEW_CHARS);
  const answerTitle = extractAnswerTitle(pending.answer, questionPreview);
  const label =
    hooks.labelsById?.get(pending.answerEntryId) ??
    hooks.labelsById?.get(pending.promptEntryId);
  const onActiveBranch =
    hooks.activeEntryIds !== undefined
      ? hooks.activeEntryIds.has(pending.answerEntryId)
      : hooks.defaultOnActiveBranch;
  const hasUnfinishedToolCall = pending.openToolCallIds.size > 0 || !pending.safeJumpEntryId;
  const pair: QaPair = {
    id: pending.answerEntryId,
    promptEntryId: pending.promptEntryId,
    answerEntryId: pending.answerEntryId,
    ...(pending.safeJumpEntryId && !hasUnfinishedToolCall
      ? { jumpTargetEntryId: pending.safeJumpEntryId }
      : {}),
    ...(hasUnfinishedToolCall ? { hasUnfinishedToolCall: true } : {}),
    question: pending.question,
    questionPreview,
    answer: pending.answer,
    answerTitle,
    sections: extractPairSections(pending.answer, pending.laterReplies),
    ...(pending.laterReplies.length > 0 ? { laterReplies: pending.laterReplies } : {}),
    timestamp: pending.answerTimestamp || pending.promptTimestamp,
    ...(label ? { label } : {}),
    ...(onActiveBranch !== undefined ? { onActiveBranch } : {}),
  };
  state.pending = null;
  hooks.onPair(pair);
}

/** The pending pair stays open, so that it can collect the replies of background turns. */
function enterBackgroundTurnState(state: QaWalkState): void {
  if (state.pending) state.pending.backgroundTurnReplied = false;
  state.owner = "background";
  if (state.latestHumanHasAnswer) {
    state.backgroundTurnsAfterLatest += 1;
    state.backgroundTurnCountedForTrigger = true;
  }
}

function handleCustomEntryKind(
  state: QaWalkState,
  customType: string,
  display?: boolean,
  details?: unknown,
): void {
  const kind = classifyCustomMessage(customType, display, details);
  const isIdleRecoveryAfterAnswer =
    kind === "mid-turn" &&
    state.owner === "human" &&
    RECOVERY_CUSTOM_TYPES.has((customType || "").trim()) &&
    state.pending?.hasFinalTextAnswer === true;
  if (kind === "background" || isIdleRecoveryAfterAnswer) {
    enterBackgroundTurnState(state);
  }
}

function stepQaEntry(
  state: QaWalkState,
  entry: QaSessionEntryInput | null | undefined,
  fallbackId: string,
  hooks: QaWalkHooks,
): void {
  if (!entry || typeof entry !== "object") return;
  const entryId = typeof entry.id === "string" && entry.id ? entry.id : fallbackId;
  const entryTimestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;

  if (entry.type === "custom") {
    if (entry.customType === CRON_USER_MESSAGE_ENTRY_TYPE) {
      const cmd =
        entry.data && typeof entry.data === "object"
          ? (entry.data as { command?: unknown }).command
          : undefined;
      if (typeof cmd === "string" && cmd.trim()) {
        state.pendingCronCommands.push(cmd.trim());
      }
    }
    return;
  }

  if (entry.type === "custom_message") {
    handleCustomEntryKind(
      state,
      typeof entry.customType === "string" ? entry.customType : "",
      typeof entry.display === "boolean" ? entry.display : undefined,
      entry.details,
    );
    return;
  }

  if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
    return;
  }

  const msg = entry.message;
  if (msg.role === "custom") {
    const customMsg = msg as { customType?: unknown; display?: unknown; details?: unknown };
    handleCustomEntryKind(
      state,
      typeof customMsg.customType === "string" ? customMsg.customType : "",
      typeof customMsg.display === "boolean" ? customMsg.display : undefined,
      customMsg.details,
    );
    return;
  }

  if (msg.role === "user") {
    const { text, hasImage } = extractTextContent(msg.content);
    const effectiveText = text || (hasImage ? "[Image]" : "");
    const cronMatchIdx = effectiveText ? state.pendingCronCommands.indexOf(effectiveText.trim()) : -1;
    if (cronMatchIdx >= 0) {
      state.pendingCronCommands.splice(cronMatchIdx, 1);
      enterBackgroundTurnState(state);
      return;
    }
    if (!effectiveText || (!hasImage && isAutomatedUserMessage(effectiveText))) {
      enterBackgroundTurnState(state);
      return;
    }
    // Real human prompt starts a new human turn and resets buried state.
    finalizePendingTurn(state, hooks);
    state.owner = "human";
    state.latestHumanHasAnswer = false;
    state.backgroundTurnsAfterLatest = 0;
    state.backgroundTurnCountedForTrigger = false;
    state.pending = {
      promptEntryId: entryId,
      question: effectiveText,
      promptTimestamp: entryTimestamp,
      hasFinalTextAnswer: false,
      openToolCallIds: new Set<string>(),
      laterReplies: [],
      backgroundTurnReplied: false,
    };
    return;
  }

  if (msg.role === "toolResult") {
    if (state.owner === "human" && state.pending) {
      const tcId = (msg as { toolCallId?: unknown }).toolCallId;
      if (typeof tcId === "string" && tcId && state.pending.openToolCallIds.has(tcId)) {
        state.pending.openToolCallIds.delete(tcId);
        if (state.pending.openToolCallIds.size === 0 && state.pending.answerEntryId) {
          state.pending.safeJumpEntryId = entryId;
        }
      }
    }
    return;
  }

  if (msg.role === "assistant") {
    const { text, hasToolCall, toolCallIds } = extractTextContent(msg.content);
    if (state.owner === "human" && state.pending) {
      if (hasToolCall) {
        for (const tcId of toolCallIds) {
          state.pending.openToolCallIds.add(tcId);
        }
        // An assistant message carrying tool calls cannot be a safe jump leaf until its toolResults arrive.
        state.pending.safeJumpEntryId = undefined;
      }
      if (text) {
        state.pending.answer = text;
        state.pending.answerEntryId = entryId;
        state.pending.answerTimestamp = entryTimestamp;
        state.pending.hasFinalTextAnswer = !hasToolCall;
        if (!hasToolCall && state.pending.openToolCallIds.size === 0) {
          state.pending.safeJumpEntryId = entryId;
        }
        state.latestHumanHasAnswer = true;
      }
    } else if (state.owner === "background") {
      // Text next to tool calls is progress, and text of a cancelled or failed response is incomplete: no replies.
      const { stopReason } = msg as { stopReason?: unknown };
      const isReply = text && !hasToolCall && stopReason !== "aborted" && stopReason !== "error";
      if (state.pending && isReply) {
        if (state.pending.backgroundTurnReplied) state.pending.laterReplies.pop();
        state.pending.laterReplies.push({
          entryId,
          text,
          ...(entryTimestamp ? { timestamp: entryTimestamp } : {}),
        });
        state.pending.backgroundTurnReplied = true;
        if (!state.latestHumanHasAnswer) {
          // This reply becomes the answer, so its own turn does not bury it.
          state.latestHumanHasAnswer = true;
          state.backgroundTurnCountedForTrigger = true;
        }
      }
      if (state.latestHumanHasAnswer && !state.backgroundTurnCountedForTrigger) {
        state.backgroundTurnsAfterLatest += 1;
        state.backgroundTurnCountedForTrigger = true;
      }
    }
  }
}

/**
 * Walk a linear list of Pi `SessionEntry` items (e.g. a branch from root to leaf)
 * and extract pure human Q&A pairs newest-first, along with buried-answer status.
 */
export function extractQaHistory(
  entries: readonly QaSessionEntryInput[],
  options: ExtractQaHistoryOptions = {},
): QaHistory {
  const chronological: QaPair[] = [];
  const state = createInitialWalkState();
  const hooks: QaWalkHooks = {
    labelsById: options.labelsById,
    defaultOnActiveBranch: options.onActiveBranch,
    onPair: (pair) => chronological.push(pair),
  };

  for (let i = 0; i < entries.length; i++) {
    stepQaEntry(state, entries[i], `entry-${i}`, hooks);
  }
  finalizePendingTurn(state, hooks);

  const pairs = chronological.reverse();
  const buriedLatest =
    state.latestHumanHasAnswer && pairs.length > 0 && state.backgroundTurnsAfterLatest > 0
      ? pairs[0]
      : null;
  return {
    pairs,
    buriedLatest,
    backgroundTurnsAfterLatest: state.backgroundTurnsAfterLatest,
  };
}

/**
 * Walk Pi's native `SessionTreeNode[]` from `ctx.sessionManager.getTree()`, resolving
 * Pi `/tree` labels (`node.label`) and extracting both the active branch (`root -> leafId`)
 * and deduplicated Q&A pairs across all branches in the session tree.
 */
export function extractQaTreeHistory(
  roots: readonly SessionTreeNode[],
  leafId: string | null = null,
  options: ExtractQaTreeOptions = {},
): QaTreeHistory {
  if (!Array.isArray(roots) || roots.length === 0) {
    return {
      active: { pairs: [], buriedLatest: null, backgroundTurnsAfterLatest: 0 },
      allPairs: [],
      hasOtherBranches: false,
      otherBranchPairCount: 0,
    };
  }

  // Iterative pass: collect Pi entry labels and parent pointers for active-branch reconstruction.
  const labelsById = new Map<string, string>();
  const nodeById = new Map<string, SessionTreeNode>();
  const parentById = new Map<string, string | null>();
  const indexStack: Array<{ node: SessionTreeNode; parentId: string | null }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    if (roots[i]) indexStack.push({ node: roots[i], parentId: null });
  }
  while (indexStack.length > 0) {
    const current = indexStack.pop()!;
    const entry = current.node.entry;
    if (!entry || typeof entry.id !== "string") continue;
    if (nodeById.has(entry.id)) continue;
    nodeById.set(entry.id, current.node);
    parentById.set(entry.id, current.parentId);

    const rawLabel =
      typeof current.node.label === "string" && current.node.label.trim()
        ? current.node.label.trim()
        : options.getLabel?.(entry.id)?.trim();
    if (rawLabel) {
      labelsById.set(entry.id, rawLabel);
    }

    const children = current.node.children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i]) indexStack.push({ node: children[i], parentId: entry.id });
      }
    }
  }

  // Reconstruct active branch path from root -> leafId.
  const activeEntries: SessionEntry[] = [];
  const activeEntryIds = new Set<string>();
  if (leafId && nodeById.has(leafId)) {
    const reversed: SessionEntry[] = [];
    const seen = new Set<string>();
    let curId: string | null = leafId;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const node = nodeById.get(curId);
      if (!node) break;
      reversed.push(node.entry);
      activeEntryIds.add(curId);
      curId = parentById.get(curId) ?? null;
    }
    reversed.reverse();
    activeEntries.push(...reversed);
  }

  const active = extractQaHistory(activeEntries, { labelsById, onActiveBranch: true });

  if (options.activeOnly) {
    return {
      active,
      allPairs: [...active.pairs],
      hasOtherBranches: false,
      otherBranchPairCount: 0,
    };
  }

  // Iterative DFS across all branches (clones walk state only at fork points).
  const recorded = new Map<string, { pair: QaPair; order: number }>();
  let orderCounter = 0;
  let fallbackCounter = 0;
  const activeById = new Map(active.pairs.map((pair) => [pair.id, pair]));
  const hooks: QaWalkHooks = {
    labelsById,
    activeEntryIds,
    onPair: (walked) => {
      // Branches that fork after an answer share the pair but not its later replies: the active branch wins,
      // otherwise the one with the most replies.
      const pair = activeById.get(walked.id) ?? walked;
      const existing = recorded.get(pair.id);
      if (
        !existing ||
        (pair.laterReplies?.length ?? 0) > (existing.pair.laterReplies?.length ?? 0)
      ) {
        recorded.set(pair.id, { pair, order: existing ? existing.order : orderCounter++ });
      }
    },
  };

  const dfsStack: Array<{ node: SessionTreeNode; state: QaWalkState }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    if (roots[i]) dfsStack.push({ node: roots[i], state: createInitialWalkState() });
  }
  while (dfsStack.length > 0) {
    const { node, state } = dfsStack.pop()!;
    stepQaEntry(state, node.entry, `tree-entry-${fallbackCounter++}`, hooks);

    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      finalizePendingTurn(state, hooks);
    } else if (children.length === 1) {
      dfsStack.push({ node: children[0], state });
    } else {
      for (let i = children.length - 1; i >= 0; i--) {
        const childState = i === 0 ? state : cloneWalkState(state);
        dfsStack.push({ node: children[i], state: childState });
      }
    }
  }

  let otherBranchPairCount = 0;
  for (const { pair } of recorded.values()) {
    if (!pair.onActiveBranch) otherBranchPairCount += 1;
  }
  const hasOtherBranches = otherBranchPairCount > 0;

  let allPairs: QaPair[];
  if (!hasOtherBranches && recorded.size === active.pairs.length) {
    allPairs = [...active.pairs];
  } else {
    allPairs = [...recorded.values()]
      .sort((a, b) => {
        const ta = a.pair.timestamp ? Date.parse(a.pair.timestamp) : Number.NaN;
        const tb = b.pair.timestamp ? Date.parse(b.pair.timestamp) : Number.NaN;
        const aValid = Number.isFinite(ta);
        const bValid = Number.isFinite(tb);
        if (aValid && bValid && ta !== tb) return tb - ta;
        if (a.order !== b.order) return b.order - a.order;
        return Number(Boolean(b.pair.onActiveBranch)) - Number(Boolean(a.pair.onActiveBranch));
      })
      .map((item) => item.pair);
  }

  return {
    active,
    allPairs,
    hasOtherBranches,
    otherBranchPairCount,
  };
}

/** Case-insensitive multi-token live filter across question, answer, later replies, and Pi `/tree` label text. */
export function filterQaPairs(pairs: readonly QaPair[], query: string): QaPair[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...pairs];
  return pairs.filter((pair) => {
    const replies = (pair.laterReplies ?? []).map((reply) => reply.text).join("\n");
    const haystack = `${pair.question}\n${pair.answer}\n${replies}\n${pair.label ?? ""}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

/** Plain-text fallback for headless / non-UI `/qa` invocations. */
export function formatQaPlainText(pairs: readonly QaPair[]): string {
  if (pairs.length === 0) return "No human Q&A pairs in this session yet.";
  const lines = [`Human Q&A (${pairs.length}):`];
  for (let i = 0; i < Math.min(pairs.length, 20); i++) {
    const p = pairs[i];
    const tags: string[] = [];
    if (p.label) tags.push(`[${p.label}]`);
    if (p.onActiveBranch === false) tags.push("[branch]");
    const tagPrefix = tags.length > 0 ? `${tags.join(" ")} ` : "";
    lines.push(`${i + 1}. ${tagPrefix}Q: ${p.questionPreview}`);
    const later = p.laterReplies?.length ?? 0;
    lines.push(`   A: ${p.answerTitle}${later > 0 ? ` (+${later} later)` : ""}`);
  }
  if (pairs.length > 20) {
    lines.push(`... and ${pairs.length - 20} more`);
  }
  return lines.join("\n");
}

function formatShortTime(timestamp?: string): string {
  if (!timestamp) return "";
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Build themed body lines for the scrollable answer reader with inline `[1]`–`[9]` section badges. */
export function buildQaDetailLines(pair: QaPair, theme: Theme): string[] {
  const lines: string[] = [];
  lines.push(theme.fg("accent", theme.bold("Q:")) + " " + theme.fg("text", pair.question));
  if (pair.label || pair.onActiveBranch === false) {
    const meta: string[] = [];
    if (pair.label) meta.push(theme.fg("warning", `[${pair.label}]`));
    if (pair.onActiveBranch === false) meta.push(theme.fg("dim", "(other branch)"));
    lines.push(meta.join(" "));
  }
  lines.push("");

  const pushText = (body: string, replyIndex?: number): void => {
    const sectionByLine = new Map<number, QaSection>();
    for (const s of pair.sections) {
      if (s.replyIndex === replyIndex) sectionByLine.set(s.lineIndex, s);
    }
    const badge = (s: QaSection): string => `${theme.fg("accent", `[${s.index}]`)} `;
    if (replyIndex !== undefined) {
      const whole = sectionByLine.get(-1);
      const time = formatShortTime(pair.laterReplies?.[replyIndex]?.timestamp);
      const title = theme.fg("accent", theme.bold(`Later reply${time ? ` · ${time}` : ""}`));
      lines.push("", `${whole ? badge(whole) : ""}${title}`);
    }
    body.split(/\r?\n/).forEach((raw, i) => {
      const section = sectionByLine.get(i);
      if (section) lines.push(`${badge(section)}${section.kind === "heading" ? theme.bold(raw) : raw}`);
      else lines.push(raw);
    });
  };
  pushText(pair.answer);
  pair.laterReplies?.forEach((reply, i) => pushText(reply.text, i));
  return lines;
}

/** Return a theme-memoized `getBodyLines` getter so `OverlayScrollDetail` reuses its wrap cache on scroll. */
export function createDetailBodyLinesGetter(pair: QaPair): (theme: Theme) => string[] {
  let cachedTheme: Theme | undefined;
  let cachedLines: string[] | undefined;
  return (theme: Theme): string[] => {
    if (!cachedLines || cachedTheme !== theme) {
      cachedTheme = theme;
      cachedLines = buildQaDetailLines(pair, theme);
    }
    return cachedLines;
  };
}

// ── Interactive TUI List Overlay (reuses overlay-dashboard primitives) ──

export type QaBranchScope = "active" | "all";

export interface QaListOverlayOptions {
  /** Deduplicated pairs across all session branches. Defaults to active pairs. */
  allBranchPairs?: readonly QaPair[];
  /** Initial branch view scope (`"active"` by default). */
  initialScope?: QaBranchScope;
  /** Whether `ctx.navigateTree()` is available in the calling context. */
  canNavigateTree?: boolean;
}

export type QaListResult =
  | { action: "close" }
  | { action: "open"; pair: QaPair; filterQuery: string; scope: QaBranchScope }
  | { action: "quote"; quoteText: string }
  | { action: "jump"; pair: QaPair };

export class QaListOverlay implements Component {
  private filtering = false;
  private filterQuery: string;
  private scope: QaBranchScope;
  private readonly allBranchPairs: readonly QaPair[];
  private readonly hasOtherBranches: boolean;
  private readonly otherBranchPairCount: number;
  private readonly canNavigateTree: boolean;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private bodyRows = 0;

  constructor(
    private tui: TUI,
    private theme: Theme,
    private activePairs: readonly QaPair[],
    private selection: OverlaySelection<string>,
    private done: (result: QaListResult) => void,
    initialFilterQuery = "",
    private keybindings?: KeybindingsManager,
    options: QaListOverlayOptions = {},
  ) {
    this.filterQuery = initialFilterQuery;
    this.allBranchPairs = options.allBranchPairs ?? activePairs;
    this.otherBranchPairCount = this.allBranchPairs.filter((p) => p.onActiveBranch === false).length;
    this.hasOtherBranches =
      this.otherBranchPairCount > 0 || this.allBranchPairs.length > activePairs.length;
    this.scope =
      options.initialScope ?? (activePairs.length > 0 ? "active" : "all");
    this.canNavigateTree = options.canNavigateTree === true;
  }

  private scopedPairs(): readonly QaPair[] {
    return this.scope === "all" ? this.allBranchPairs : this.activePairs;
  }

  private visiblePairs(): QaPair[] {
    return filterQaPairs(this.scopedPairs(), this.filterQuery);
  }

  private move(delta: number): void {
    const items = this.visiblePairs();
    if (items.length === 0) return;
    reconcileSelection(this.selection, items);
    this.selection.index = (this.selection.index + delta + items.length) % items.length;
    this.selection.id = items[this.selection.index]?.id;
    this.invalidate();
    this.tui.requestRender(true);
  }

  handleInput(data: string): void {
    if (!data || isKeyRelease(data)) return;
    const items = this.visiblePairs();
    reconcileSelection(this.selection, items);

    if (matchesKey(data, Key.ctrl("c"))) {
      this.done({ action: "close" });
      return;
    }

    if (this.filtering) {
      if (matchesKey(data, Key.escape)) {
        this.filtering = false;
        this.filterQuery = "";
        reconcileSelection(this.selection, this.visiblePairs());
        this.invalidate();
        this.tui.requestRender(true);
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.filtering = false;
        const focused = items[this.selection.index];
        if (focused) {
          this.done({
            action: "open",
            pair: focused,
            filterQuery: this.filterQuery,
            scope: this.scope,
          });
        } else {
          this.invalidate();
          this.tui.requestRender(true);
        }
        return;
      }
      if (matchesKey(data, Key.up)) {
        this.move(-1);
        return;
      }
      if (matchesKey(data, Key.down)) {
        this.move(1);
        return;
      }
      if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
        if (this.filterQuery.length > 0) {
          this.filterQuery = this.filterQuery.slice(0, -1);
          reconcileSelection(this.selection, this.visiblePairs());
          this.invalidate();
          this.tui.requestRender(true);
        }
        return;
      }
      if (matchesKey(data, Key.ctrl("u"))) {
        if (this.filterQuery.length > 0) {
          this.filterQuery = "";
          reconcileSelection(this.selection, this.visiblePairs());
          this.invalidate();
          this.tui.requestRender(true);
        }
        return;
      }
      // Accept printable characters (ASCII & non-ASCII) into the live filter query.
      const key = normalizeOverlayKey(data);
      const ch =
        key === "space"
          ? " "
          : key.length === 1 && key.charCodeAt(0) >= 0x20 && key.charCodeAt(0) !== 0x7f
            ? key
            : !data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data) && [...data].length === 1
              ? data
              : "";
      if (ch) {
        this.filterQuery += ch;
        reconcileSelection(this.selection, this.visiblePairs());
        this.invalidate();
        this.tui.requestRender(true);
      }
      return;
    }

    if (
      this.keybindings?.matches(data, "tui.select.cancel") ||
      matchesKey(data, Key.escape)
    ) {
      if (this.filterQuery) {
        this.filterQuery = "";
        reconcileSelection(this.selection, this.visiblePairs());
        this.invalidate();
        this.tui.requestRender(true);
        return;
      }
      this.done({ action: "close" });
      return;
    }
    if (
      this.keybindings?.matches(data, "tui.select.up") ||
      matchesKey(data, Key.up) ||
      matchesOverlayKey(data, "k")
    ) {
      this.move(-1);
      return;
    }
    if (
      this.keybindings?.matches(data, "tui.select.down") ||
      matchesKey(data, Key.down) ||
      matchesOverlayKey(data, "j")
    ) {
      this.move(1);
      return;
    }
    if (
      this.keybindings?.matches(data, "tui.select.confirm") ||
      matchesKey(data, Key.enter)
    ) {
      const focused = items[this.selection.index];
      if (focused) {
        this.done({
          action: "open",
          pair: focused,
          filterQuery: this.filterQuery,
          scope: this.scope,
        });
      }
      return;
    }
    if (matchesOverlayKey(data, "/")) {
      this.filtering = true;
      this.invalidate();
      this.tui.requestRender(true);
      return;
    }
    if (matchesOverlayKey(data, "b")) {
      if (this.hasOtherBranches) {
        this.scope = this.scope === "active" ? "all" : "active";
        reconcileSelection(this.selection, this.visiblePairs());
        this.invalidate();
        this.tui.requestRender(true);
      }
      return;
    }
    if (matchesOverlayKey(data, "g")) {
      if (this.canNavigateTree) {
        const focused = items[this.selection.index];
        if (focused) {
          this.done({ action: "jump", pair: focused });
        }
      }
      return;
    }
    if (matchesOverlayKey(data, "r")) {
      const focused = items[this.selection.index];
      if (focused) {
        this.done({ action: "quote", quoteText: formatQuotePrefix(focused.answerTitle) });
      }
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const theme = this.theme;
    const scoped = this.scopedPairs();
    const items = this.visiblePairs();
    reconcileSelection(this.selection, items);

    let footer: string;
    if (this.filtering) {
      footer = "Type to filter · ↑↓ move · Enter open · Backspace erase · Esc clear";
    } else {
      const parts = ["↑↓ move"];
      parts.push(this.filterQuery ? "/ edit filter" : "/ filter");
      if (this.hasOtherBranches) {
        parts.push(this.scope === "all" ? "b active branch" : "b all branches");
      }
      parts.push("Enter read");
      parts.push("r quote");
      if (this.canNavigateTree) parts.push("g jump");
      parts.push(this.filterQuery ? "Esc clear filter" : "Esc close");
      footer = parts.join(" · ");
    }
    let countText: string;
    if (this.filterQuery) {
      countText = `${items.length}/${scoped.length} matching`;
    } else if (this.scope === "all" && this.hasOtherBranches) {
      countText = `${items.length} ${items.length === 1 ? "answer" : "answers"} (all branches)`;
    } else if (this.hasOtherBranches && this.otherBranchPairCount > 0) {
      countText = `${items.length} ${items.length === 1 ? "answer" : "answers"} · +${this.otherBranchPairCount} other branch`;
    } else {
      countText = `${items.length} ${items.length === 1 ? "answer" : "answers"}`;
    }
    const branches = this.scope === "all" && this.hasOtherBranches ? " › all branches" : "";
    const filter = this.filtering || this.filterQuery ? ` › /${this.filterQuery}${this.filtering ? "▌" : ""}` : "";
    const options: FrameOptions = {
      title: theme.bold(theme.fg("accent", `Questions and answers${branches}${filter}`)),
      summary: countText,
      hints: footer,
      position: items.length > 0 ? `${this.selection.index + 1}/${items.length}` : undefined,
    };
    const maxRows = maxBodyRows(theme, width, this.tui.terminal.rows || 30, options);
    const body = this.renderRows(items, Math.max(0, width - 2), maxRows).slice(0, maxRows);
    this.bodyRows = bodyRowsFor(body.length, maxRows, this.bodyRows);
    const lines = renderFrame(theme, width, body, [], this.bodyRows, options);
    this.cachedLines = lines;
    this.cachedWidth = width;
    return lines;
  }

  private renderRows(items: readonly QaPair[], width: number, height: number): string[] {
    const theme = this.theme;
    if (items.length === 0) {
      const msg = this.filterQuery
        ? ` No Q&A pairs matching "${this.filterQuery}".`
        : this.scope === "active" && this.hasOtherBranches
          ? " No human Q&A pairs on the active branch (press b for all branches)."
          : " No human Q&A pairs in this session yet.";
      return [theme.fg("dim", msg)];
    }

    let start = 0;
    if (items.length > height) {
      start = Math.min(
        Math.max(0, this.selection.index - Math.floor(height / 2)),
        items.length - height,
      );
    }
    const visible = items.slice(start, start + height);
    const dot = theme.fg("dim", " · ");
    const out: string[] = [];

    for (let i = 0; i < visible.length; i++) {
      const item = visible[i];
      const idx = start + i;
      const isSelected = idx === this.selection.index;
      const marker = isSelected ? theme.fg("accent", "❯") : " ";
      const labelBadge = item.label
        ? `${theme.fg("warning", `[${cleanPreview(item.label, 24)}]`)} `
        : "";
      const qLabel = isSelected
        ? theme.fg("accent", item.questionPreview)
        : theme.fg("text", item.questionPreview);
      const aHint = theme.fg("dim", `→ ${item.answerTitle}`);
      const rightParts: string[] = [];
      if (this.scope === "all" && item.onActiveBranch === false) {
        rightParts.push(theme.fg("dim", "[branch]"));
      }
      if (item.laterReplies) {
        rightParts.push(theme.fg("muted", `+${item.laterReplies.length} later`));
      }
      if (item.sections.length > 0) {
        rightParts.push(theme.fg("muted", `1-${item.sections.length}`));
      }
      const time = formatShortTime(item.timestamp);
      if (time) rightParts.push(theme.fg("dim", time));
      const left = ` ${marker} ${labelBadge}${qLabel} ${aHint}`;
      const right = rightParts.length > 0 ? `${rightParts.join(dot)} ` : "";
      out.push(splitRow(left, right, width));
    }

    if (start > 0) {
      out[0] = truncateToWidth(theme.fg("dim", `   ... ${start} more`), width);
    }
    if (start + height < items.length) {
      out[out.length - 1] = truncateToWidth(
        theme.fg("dim", `   ... ${items.length - start - height} more`),
        width,
      );
    }
    return out;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

// ── Native tree navigation & overlay opener ─────────────────────────

function isCommandContextWithNavigateTree(
  ctx: ExtensionContext | ExtensionCommandContext,
): ctx is ExtensionCommandContext {
  return typeof (ctx as Partial<ExtensionCommandContext>).navigateTree === "function";
}

export interface JumpToQaPairResult {
  jumped: boolean;
  cancelled?: boolean;
  reason?: "non-command" | "busy" | "unfinished-tool-call" | "cancelled" | "error";
  targetId?: string;
}

function entryHasAssistantToolCalls(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const typed = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
  if (typed.type !== "message" || typed.message?.role !== "assistant") return false;
  return extractTextContent(typed.message.content).hasToolCall;
}

/**
 * Jump to a selected Q&A pair in Pi's native session tree via `ctx.navigateTree()`.
 * Uses the turn's safe leaf entry (`jumpTargetEntryId`) so navigation never lands on
 * an assistant message with unresolved tool calls. Fails gracefully if invoked outside
 * a command context, while busy, or on an aborted/unfinished tool-call turn.
 */
export async function jumpToQaPair(
  ctx: ExtensionContext | ExtensionCommandContext,
  pair: QaPair,
): Promise<JumpToQaPairResult> {
  if (pair.hasUnfinishedToolCall && !pair.jumpTargetEntryId) {
    const targetId = pair.answerEntryId || pair.promptEntryId;
    log.debug("qa_jump_blocked_unfinished_tool_call", { targetId, pairId: pair.id });
    try {
      ctx.ui?.notify?.(
        "Cannot jump: this turn ended with an unfinished tool call.",
        "warning",
      );
    } catch {}
    return { jumped: false, reason: "unfinished-tool-call", targetId };
  }

  const targetId = pair.jumpTargetEntryId || pair.answerEntryId || pair.promptEntryId;
  if (!isCommandContextWithNavigateTree(ctx)) {
    log.debug("qa_jump_unavailable_non_command", { targetId });
    try {
      ctx.ui?.notify?.("Tree navigation requires running /qa as a command.", "info");
    } catch {}
    return { jumped: false, reason: "non-command", targetId };
  }

  if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
    log.debug("qa_jump_blocked_busy", { targetId });
    try {
      ctx.ui?.notify?.(
        "Agent is busy — wait for the current response to finish before jumping in the tree.",
        "warning",
      );
    } catch {}
    return { jumped: false, reason: "busy", targetId };
  }

  // Defense in depth: verify the target entry itself does not leave an orphaned tool call at the leaf.
  try {
    const targetEntry = ctx.sessionManager?.getEntry?.(targetId);
    if (entryHasAssistantToolCalls(targetEntry)) {
      log.debug("qa_jump_blocked_entry_has_tool_call", { targetId, pairId: pair.id });
      try {
        ctx.ui?.notify?.(
          "Cannot jump: this turn ended with an unfinished tool call.",
          "warning",
        );
      } catch {}
      return { jumped: false, reason: "unfinished-tool-call", targetId };
    }
  } catch {}

  try {
    const result = await ctx.navigateTree(targetId, { summarize: false });
    if (result?.cancelled) {
      log.debug("qa_jump_cancelled", { targetId, pairId: pair.id });
      try {
        ctx.ui?.notify?.("Tree navigation cancelled.", "info");
      } catch {}
      return { jumped: false, cancelled: true, reason: "cancelled", targetId };
    }
    log.info("qa_tree_jumped", { targetId, pairId: pair.id });
    try {
      ctx.ui?.notify?.(`Jumped to "${pair.questionPreview}"`, "info");
    } catch {}
    return { jumped: true, targetId };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn("qa_jump_failed", { targetId, pairId: pair.id, error: message });
    try {
      ctx.ui?.notify?.(`Tree navigation failed: ${message}`, "error");
    } catch {}
    return { jumped: false, reason: "error", targetId };
  }
}

export interface OpenQaOverlayOptions {
  /** Override extracted active-branch pairs (useful in unit tests). */
  pairs?: QaPair[];
  /** Override extracted all-branch pairs (useful in unit tests). */
  allPairs?: QaPair[];
  /** Invoked when the overlay is opened (e.g. to dismiss the buried-answer widget). */
  onOpen?: (latestPair: QaPair | undefined) => void;
}

/**
 * Open the interactive `/qa` list -> detail overlay and paste any quoted prefix into the editor
 * or jump to a selected Q&A entry via `ctx.navigateTree()` after the overlay closes.
 * Returns the pasted quote prefix or `null` if closed without quoting.
 */
export async function openQaOverlay(
  ctx: ExtensionContext | ExtensionCommandContext,
  options: OpenQaOverlayOptions = {},
): Promise<string | null> {
  if (!hasInteractiveTui(ctx)) return null;

  let activePairs: QaPair[];
  let allPairs: QaPair[];
  if (options.pairs) {
    activePairs = options.pairs;
    allPairs = options.allPairs ?? options.pairs;
  } else {
    const treeHistory = extractQaFromSession(ctx);
    activePairs = treeHistory.active.pairs;
    allPairs = treeHistory.allPairs;
  }
  options.onOpen?.(activePairs[0]);

  if (allPairs.length === 0) {
    try {
      ctx.ui.notify("No human Q&A pairs in this session yet.", "info");
    } catch {}
    log.debug("qa_overlay_empty");
    return null;
  }

  let scope: QaBranchScope = activePairs.length > 0 ? "active" : "all";
  const initialVisible = scope === "active" ? activePairs : allPairs;
  const selection: OverlaySelection<string> = {
    index: 0,
    id: initialVisible[0]?.id,
  };
  let filterQuery = "";
  let quoteToPaste: string | null = null;
  let pairToJump: QaPair | null = null;
  const canNavigateTree = isCommandContextWithNavigateTree(ctx);

  log.debug("qa_overlay_open", {
    activePairs: activePairs.length,
    allPairs: allPairs.length,
    canNavigateTree,
  });

  while (true) {
    const listResult = await ctx.ui.custom<QaListResult>(
      (tui, theme, kb, done) =>
        new QaListOverlay(tui, theme, activePairs, selection, done, filterQuery, kb, {
          allBranchPairs: allPairs,
          initialScope: scope,
          canNavigateTree,
        }),
      OVERLAY_OPTS,
    );

    if (!listResult || listResult.action === "close") {
      break;
    }

    if (listResult.action === "quote") {
      quoteToPaste = listResult.quoteText;
      break;
    }

    if (listResult.action === "jump") {
      pairToJump = listResult.pair;
      break;
    }

    filterQuery = listResult.filterQuery;
    scope = listResult.scope;
    const pair = listResult.pair;
    const sections = pair.sections;
    const detailFooterParts = ["↑↓/jk/PgUp/PgDn scroll", "r quote answer"];
    if (sections.length > 0) detailFooterParts.push(`1-${sections.length} quote section`);
    if (canNavigateTree) detailFooterParts.push("g jump");
    detailFooterParts.push("Esc back");
    const detailFooter = detailFooterParts.join(" · ");

    let detailQuote: string | null = null;
    let detailJump = false;
    const getBodyLines = createDetailBodyLinesGetter(pair);
    await ctx.ui.custom<null>(
      (tui, theme, _kb, done) =>
        new OverlayScrollDetail(
          tui,
          theme,
          {
            footerHints: detailFooter,
            getHeader: (t) => {
              const labelPart = pair.label ? t.fg("warning", ` · [${pair.label}]`) : "";
              const branchPart = pair.onActiveBranch === false ? t.fg("dim", " · [branch]") : "";
              return (
                t.fg("accent", t.bold("Questions and answers")) +
                labelPart +
                branchPart +
                t.fg("dim", ` › ${pair.questionPreview}`)
              );
            },
            getBodyLines,
            onKey: (key) => {
              if (key === "r") {
                detailQuote = formatQuotePrefix(pair.answerTitle);
                log.debug("qa_detail_quote_answer", { pairId: pair.id });
                return "close";
              }
              if (key === "g" && canNavigateTree) {
                detailJump = true;
                log.debug("qa_detail_jump", { pairId: pair.id });
                return "close";
              }
              if (/^[1-9]$/.test(key)) {
                const idx = Number(key) - 1;
                const section = sections[idx];
                if (section) {
                  detailQuote = formatQuotePrefix(section.label);
                  log.debug("qa_detail_quote_section", {
                    pairId: pair.id,
                    index: section.index,
                    kind: section.kind,
                  });
                  return "close";
                }
              }
              return false;
            },
          },
          done,
        ),
      OVERLAY_OPTS,
    );

    if (detailQuote !== null) {
      quoteToPaste = detailQuote;
      break;
    }
    if (detailJump) {
      pairToJump = pair;
      break;
    }
  }

  if (pairToJump !== null) {
    await jumpToQaPair(ctx, pairToJump);
    return null;
  }

  if (quoteToPaste !== null) {
    try {
      ctx.ui.pasteToEditor(quoteToPaste);
      log.info("qa_quote_pasted", { chars: quoteToPaste.length });
    } catch (err: unknown) {
      log.warn("qa_quote_paste_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return quoteToPaste;
}

// ── SessionManager typed tree/branch accessors & shortcut config ────

type QaSessionManagerLike = {
  getTree?: () => SessionTreeNode[];
  getLeafId?: () => string | null;
  getLabel?: (id: string) => string | undefined;
  getBranch?: () => readonly QaSessionEntryInput[];
};

function safeGetTree(sm: QaSessionManagerLike | undefined): SessionTreeNode[] | null {
  if (!sm || typeof sm.getTree !== "function") return null;
  try {
    const tree = sm.getTree();
    return Array.isArray(tree) ? tree : [];
  } catch (err: unknown) {
    log.warn("qa_get_tree_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function safeGetLeafId(sm: QaSessionManagerLike | undefined): string | null {
  if (!sm || typeof sm.getLeafId !== "function") return null;
  try {
    const leaf = sm.getLeafId();
    return typeof leaf === "string" && leaf ? leaf : null;
  } catch (err: unknown) {
    log.warn("qa_get_leaf_id_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function safeGetLabel(sm: QaSessionManagerLike | undefined, id: string): string | undefined {
  if (!sm || typeof sm.getLabel !== "function") return undefined;
  try {
    const label = sm.getLabel(id);
    return typeof label === "string" && label.trim() ? label.trim() : undefined;
  } catch {
    return undefined;
  }
}

function safeGetBranch(sm: QaSessionManagerLike | undefined): readonly QaSessionEntryInput[] {
  if (!sm || typeof sm.getBranch !== "function") return [];
  try {
    const branch = sm.getBranch();
    return Array.isArray(branch) ? branch : [];
  } catch (err: unknown) {
    log.warn("qa_get_branch_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function resolveBranchLabels(
  sm: QaSessionManagerLike,
  branch: readonly QaSessionEntryInput[],
): Map<string, string> | undefined {
  if (typeof sm.getLabel !== "function") return undefined;
  const labelsById = new Map<string, string>();
  for (const entry of branch) {
    if (entry && typeof entry.id === "string") {
      const label = safeGetLabel(sm, entry.id);
      if (label) labelsById.set(entry.id, label);
    }
  }
  return labelsById.size > 0 ? labelsById : undefined;
}

/**
 * Extract Q&A history from a Pi session context, preferring Pi's native typed
 * `sessionManager.getTree()` + `getLeafId()` + `SessionTreeNode.label` / `getLabel()`,
 * with graceful fallback to `getBranch()` for minimal session-manager mocks.
 * Pass `{ activeOnly: true }` (e.g. for buried-answer hint updates) to resolve only
 * the active branch (`root -> leafId`) via `getTree()` without walking/parsing inactive
 * branches into Q&A pairs.
 */
export function extractQaFromSession(
  ctx: { sessionManager?: QaSessionManagerLike } | undefined,
  options: { activeOnly?: boolean } = {},
): QaTreeHistory {
  const sm = ctx?.sessionManager;
  if (!sm) {
    return {
      active: { pairs: [], buriedLatest: null, backgroundTurnsAfterLatest: 0 },
      allPairs: [],
      hasOtherBranches: false,
      otherBranchPairCount: 0,
    };
  }

  const tree = safeGetTree(sm);
  if (tree !== null) {
    let leafId: string | null;
    if (typeof sm.getLeafId === "function") {
      leafId = safeGetLeafId(sm);
    } else {
      const branch = safeGetBranch(sm);
      const last = branch.at(-1);
      leafId = last && typeof last.id === "string" ? last.id : null;
    }
    const getLabel =
      typeof sm.getLabel === "function" ? (id: string) => safeGetLabel(sm, id) : undefined;
    return extractQaTreeHistory(tree, leafId, { getLabel, activeOnly: options.activeOnly });
  }

  const branch = safeGetBranch(sm);
  const active = extractQaHistory(branch, {
    labelsById: resolveBranchLabels(sm, branch),
    onActiveBranch: true,
  });
  return {
    active,
    allPairs: [...active.pairs],
    hasOtherBranches: false,
    otherBranchPairCount: 0,
  };
}

/** Read and validate `qa_overlay_shortcut`. Empty string disables quietly; invalid syntax logs a warning. */
export function resolveConfiguredQaShortcut(cwd: string): KeyId | null {
  let raw: unknown;
  try {
    raw = getSetting(cwd || process.cwd(), QA_SHORTCUT_SETTING_KEY);
  } catch (err: unknown) {
    log.warn("qa_shortcut_setting_read_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  const normalized = normalizeShortcut(trimmed);
  if (!normalized) {
    log.warn("invalid_qa_overlay_shortcut", { value: trimmed });
    return null;
  }
  return normalized;
}

interface PendingUserInputRecord {
  rawCmd: string;
  isCron: boolean;
}

interface QaSessionState {
  dismissedAnswerId: string | null;
  hintVisible: boolean;
  overlayOpen: boolean;
  pendingUserInputs: PendingUserInputRecord[];
}

export interface RegisterQaOverlayResult {
  registeredShortcut: KeyId | null;
}

/**
 * Register `/qa` command, configurable shortcut (`qa_overlay_shortcut`), and the 1-line
 * buried-answer widget hint lifecycle. Skipped automatically in subagent children.
 */
export function registerQaOverlay(
  pi: ExtensionAPI,
  options: { cwd?: string } = {},
): RegisterQaOverlayResult {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    log.debug("qa_overlay_skipped_subagent_child");
    return { registeredShortcut: null };
  }

  const sessions = new Map<string, QaSessionState>();
  const pendingCronDispatch: string[] = [];

  const safeSessionKey = (ctx: unknown): string | null => {
    try {
      return resolveBridgeSessionKey(ctx as any);
    } catch (err: unknown) {
      log.debug("qa_session_key_stale", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  const getState = (ctx: unknown): QaSessionState | null => {
    const key = safeSessionKey(ctx);
    if (!key) return null;
    const existing = sessions.get(key);
    if (existing) return existing;
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    const fresh: QaSessionState = {
      dismissedAnswerId: null,
      hintVisible: false,
      overlayOpen: false,
      pendingUserInputs: [],
    };
    sessions.set(key, fresh);
    return fresh;
  };

  let registeredShortcut: KeyId | null = null;

  const clearHint = (
    ctx: ExtensionContext | ExtensionCommandContext | undefined,
    force = false,
  ): void => {
    const state = getState(ctx);
    if (state) {
      if (!force && !state.hintVisible) return;
      state.hintVisible = false;
    } else if (!force) {
      return;
    }
    if (!ctx || !isLiveExtensionCtx(ctx)) return;
    try {
      ctx.ui?.setWidget?.(QA_HINT_WIDGET_KEY, undefined);
      log.debug("qa_buried_hint_cleared");
    } catch {}
  };

  const syncBuriedHint = (ctx: ExtensionContext | undefined): void => {
    if (!ctx || !isLiveExtensionCtx(ctx)) return;
    if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) return;
    const state = getState(ctx);
    if (!state) return;
    const history = extractQaFromSession(ctx, { activeOnly: true }).active;
    const buried = history.buriedLatest;
    if (!buried || buried.answerEntryId === state.dismissedAnswerId) {
      clearHint(ctx);
      return;
    }
    const hintLine = formatBuriedAnswerHint(buried, registeredShortcut);
    try {
      ctx.ui.setWidget(
        QA_HINT_WIDGET_KEY,
        (_tui, theme) => ({
          render(width: number): string[] {
            return [truncateToWidth(theme.fg("dim", hintLine), width)];
          },
          invalidate(): void {},
        }),
        { placement: "aboveEditor" },
      );
      state.hintVisible = true;
      log.debug("qa_buried_hint_shown", {
        pairId: buried.answerEntryId,
        backgroundTurns: history.backgroundTurnsAfterLatest,
      });
    } catch (err: unknown) {
      log.warn("qa_buried_hint_render_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const openForContext = async (ctx: ExtensionContext | ExtensionCommandContext): Promise<void> => {
    if (!isLiveExtensionCtx(ctx)) return;
    const state = getState(ctx);
    if (!state) return;
    if (state.overlayOpen) {
      log.debug("qa_overlay_already_open");
      return;
    }
    state.overlayOpen = true;
    try {
      await openQaOverlay(ctx, {
        onOpen: (latestPair) => {
          if (latestPair) state.dismissedAnswerId = latestPair.answerEntryId;
          clearHint(ctx);
        },
      });
    } finally {
      state.overlayOpen = false;
    }
  };

  pi.events?.on?.("cron:dispatch-command", (data: unknown) => {
    const cmd =
      data && typeof data === "object"
        ? (data as { command?: unknown }).command
        : undefined;
    if (typeof cmd === "string" && cmd.trim()) {
      if (pendingCronDispatch.length >= 32) pendingCronDispatch.shift();
      pendingCronDispatch.push(cmd.trim());
    }
  });

  pi.registerCommand("qa", {
    description: "Open the human Q&A reader overlay with labels, branch toggle, tree jump, and 1-key quoting",
    handler: async (_args, ctx) => {
      if (!isLiveExtensionCtx(ctx)) return;
      log.debug("qa_command", { hasUI: !!ctx.hasUI, browser: isBrowserDispatch(ctx) });
      if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
        const treeHistory = extractQaFromSession(ctx);
        const pairs =
          treeHistory.active.pairs.length > 0
            ? treeHistory.active.pairs
            : treeHistory.allPairs;
        const text = formatQaPlainText(pairs);
        try {
          pi.sendMessage({ customType: "qa-overlay", content: text, display: true }, { triggerTurn: false });
        } catch {
          try { ctx.ui?.notify?.(text, "info"); } catch {}
        }
        return;
      }
      await openForContext(ctx);
    },
  });

  const configuredKey = resolveConfiguredQaShortcut(options.cwd || process.cwd());
  if (configuredKey) {
    try {
      pi.registerShortcut(configuredKey, {
        description: "Open /qa human Q&A reader overlay",
        handler: async (ctx) => {
          if (!isLiveExtensionCtx(ctx)) return;
          await openForContext(ctx);
        },
      });
      registeredShortcut = configuredKey;
      log.info("qa_overlay_shortcut_registered", { key: configuredKey });
    } catch (err: unknown) {
      log.warn("qa_overlay_shortcut_register_failed", {
        key: configuredKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    log.debug("qa_overlay_shortcut_disabled");
  }

  pi.on("input", (event, ctx) => {
    const text = typeof event?.text === "string" ? event.text.trim() : "";
    if (!text) return;
    const state = getState(ctx);
    const enqueueInput = (record: PendingUserInputRecord): void => {
      if (!state) return;
      if (state.pendingUserInputs.length >= 32) state.pendingUserInputs.shift();
      state.pendingUserInputs.push(record);
    };

    if (event?.source === "extension") {
      const idx = pendingCronDispatch.indexOf(text);
      if (idx >= 0) {
        pendingCronDispatch.splice(idx, 1);
        enqueueInput({ rawCmd: text, isCron: true });
      } else {
        enqueueInput({ rawCmd: text, isCron: false });
      }
      return;
    }

    if (text.startsWith("/") || isAutomatedUserMessage(text)) return;
    enqueueInput({ rawCmd: text, isCron: false });
    if (!isLiveExtensionCtx(ctx)) return;
    if (state) state.dismissedAnswerId = null;
    clearHint(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (event?.messageType !== "user") return;
    const prompt = typeof event.prompt === "string" ? event.prompt : "";
    const trimmed = prompt.trim();
    const state = getState(ctx);

    if (state && state.pendingUserInputs.length > 0 && trimmed) {
      // Match an exact queued input first so unconsumed extension slash commands (e.g. /status)
      // never steal provenance from a subsequent human prompt.
      const exactIdx = state.pendingUserInputs.findIndex((entry) => entry.rawCmd === trimmed);
      const matched =
        exactIdx >= 0
          ? state.pendingUserInputs.splice(0, exactIdx + 1).at(-1)
          : state.pendingUserInputs.shift();
      if (matched?.isCron) {
        if (trimmed !== matched.rawCmd) {
          try {
            pi.appendEntry(CRON_USER_MESSAGE_ENTRY_TYPE, { command: trimmed });
          } catch (err: unknown) {
            log.warn("qa_cron_provenance_record_failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return;
      }
    }

    if (!prompt || isAutomatedUserMessage(prompt)) return;
    if (!isLiveExtensionCtx(ctx)) return;
    if (state) state.dismissedAnswerId = null;
    clearHint(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    syncBuriedHint(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    syncBuriedHint(ctx);
  });

  pi.on("session_start", (_event, ctx) => {
    const key = safeSessionKey(ctx);
    if (key) sessions.delete(key);
    clearHint(ctx, true);
    syncBuriedHint(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    clearHint(ctx);
    const key = safeSessionKey(ctx);
    if (key) sessions.delete(key);
  });

  return { registeredShortcut };
}
