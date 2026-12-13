/**
 * Compaction input-budget guard (`session_before_compact`, issue #1762).
 *
 * Prevents oversized compaction summarization payloads from starving output/thinking
 * tokens in Pi's `clampMaxTokensToContext()`, which causes provider `stopReason: "length"`
 * errors (`Summarization failed: generation hit the token cap and the summary is incomplete`)
 * or provider `400` context-length errors that leave overflow recovery unrecoverable.
 *
 * Runs strictly fail-soft on `session_before_compact` across all compaction triggers
 * (`manual`, `threshold`, `overflow`), both main sessions and subagents, and both
 * `preparation.messagesToSummarize` and split-turn `preparation.turnPrefixMessages`:
 * - Under budget: complete zero-mutation no-op.
 * - Stage 1: copy-on-write mechanical elision of bulky `toolResult`, `toolCall` arguments,
 *   `thinking` blocks, and `bashExecution` outputs (each retaining concise head/tail excerpts
 *   plus a character-count marker) while preserving user/assistant prose, file paths, and
 *   short outputs.
 * - Stage 2 (if still over budget): cap oversized single text blocks and head-trim oldest
 *   messages with a compact omission notice (preserving leading `standing-project-memory`
 *   and, on split turns, the turn-opening request) until estimated serialized tokens fit
 *   strictly within budget.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "../shared/logger.js";

const defaultLog = createLogger("orchestrator");

/** Default maximum share of `contextWindow` allocated to the full summarization prompt. */
export const COMPACTION_INPUT_BUDGET_RATIO = 0.65;

/** Matches `@earendil-works/pi-ai`'s `estimate.js` (`CHARS_PER_TOKEN = 3.5`). */
export const COMPACTION_CHARS_PER_TOKEN = 3.5;

/** Matches Pi's `serializeConversation()` truncation cap for `toolResult` blocks. */
const PI_SERIALIZE_TOOL_RESULT_MAX_CHARS = 2_000;
const PI_SERIALIZE_TOOL_RESULT_MARKER_CHARS = 48;

/** Fixed overhead estimates for Pi's summarization prompts + XML framing. */
const SUMMARIZATION_OVERHEAD_CHARS = 3_000;
const TURN_PREFIX_OVERHEAD_CHARS = 1_600;

/** Pi's `clampMaxTokensToContext` fixed safety margin (`CONTEXT_SAFETY_TOKENS`). */
const PI_CONTEXT_SAFETY_TOKENS = 4_096;

/** Stage 1 thresholds and head/tail retention sizes. */
const STAGE1_TOOL_RESULT_MAX_CHARS = 400;
const STAGE1_TOOL_RESULT_HEAD_CHARS = 200;
const STAGE1_TOOL_RESULT_TAIL_CHARS = 120;

const STAGE1_TOOL_CALL_ARG_MAX_CHARS = 300;
const STAGE1_TOOL_CALL_ARG_HEAD_CHARS = 160;
const STAGE1_TOOL_CALL_ARG_TAIL_CHARS = 80;

const STAGE1_THINKING_MAX_CHARS = 200;
const STAGE1_THINKING_HEAD_CHARS = 70;
const STAGE1_THINKING_TAIL_CHARS = 50;

/** Stage 2 per-block capping bounds. */
const STAGE2_MIN_BLOCK_CHARS = 400;
const STAGE2_MAX_BLOCK_CHARS = 4_000;

const STANDING_MEMORY_CUSTOM_TYPE = "standing-project-memory";
const GUARD_NOTICE_CUSTOM_TYPE = "compaction-guard-notice";
const NOTICE_RESERVE_CHARS = 180;
/** Minimum conversation token budget required to trim without risking an empty message array. */
const MIN_GUARD_CONVERSATION_TOKENS = 16;

export interface CompactionBudgetBreakdown {
  maxPromptTokens: number;
  overheadTokens: number;
  conversationBudgetTokens: number;
}

export interface CompactionTargetGuardResult {
  trimmed: boolean;
  stage: 0 | 1 | 2;
  beforeTokens: number;
  afterTokens: number;
  budgetTokens: number;
  elidedBlocks: number;
  cappedBlocks: number;
  trimmedMessages: number;
}

export interface GuardCompactionMessagesOptions {
  /**
   * Preserve the first turn-opening message after any leading `standing-project-memory`
   * during Stage 2 head-trimming (used for split-turn `turnPrefixMessages` so Pi's
   * turn-prefix summarizer always sees the original user request).
   */
  preserveTurnOpeningMessage?: boolean;
}

export interface CompactionGuardResult {
  guarded: boolean;
  trimmed: boolean;
  contextWindow: number;
  messagesToSummarize?: CompactionTargetGuardResult;
  turnPrefixMessages?: CompactionTargetGuardResult;
  previousSummaryTrimmed: boolean;
}

export interface GuardCompactionPreparationOptions {
  contextWindow?: number;
  customInstructions?: string;
  budgetRatio?: number;
  reason?: string;
  log?: Logger;
}

export interface RegisterCompactionGuardOptions {
  budgetRatio?: number;
  log?: Logger;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

/** Slice prefix without splitting a trailing high surrogate. */
function sliceSafeHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (maxChars >= text.length) return text;
  const code = text.charCodeAt(maxChars - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return text.slice(0, maxChars - 1);
  }
  return text.slice(0, maxChars);
}

/** Slice suffix without splitting a leading low surrogate. */
function sliceSafeTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (maxChars >= text.length) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start++;
  }
  return text.slice(start);
}

function elideHeadTail(
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
  markerFn: (omitted: number) => string,
): string {
  if (text.length <= maxChars) return text;
  const effectiveHead = Math.max(0, Math.min(headChars, text.length));
  const effectiveTail = Math.max(0, Math.min(tailChars, text.length - effectiveHead));
  const omitted = text.length - effectiveHead - effectiveTail;
  if (omitted <= 0) return text;
  const marker = markerFn(omitted);
  if (effectiveHead + marker.length + effectiveTail >= text.length) return text;
  return `${sliceSafeHead(text, effectiveHead)}${marker}${sliceSafeTail(text, effectiveTail)}`;
}

function isStandingMemoryMessage(msg: AgentMessage | undefined): boolean {
  return Boolean(
    msg &&
      typeof msg === "object" &&
      (msg as any).role === "custom" &&
      (msg as any).customType === STANDING_MEMORY_CUSTOM_TYPE,
  );
}

function isGuardNoticeMessage(msg: AgentMessage | undefined): boolean {
  return Boolean(
    msg &&
      typeof msg === "object" &&
      (msg as any).role === "custom" &&
      (msg as any).customType === GUARD_NOTICE_CUSTOM_TYPE,
  );
}

function extractContentTextChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (block && typeof block === "object" && (block as any).type === "text" && typeof (block as any).text === "string") {
      chars += (block as any).text.length;
    }
  }
  return chars;
}

/**
 * Estimate the serialized character length produced for a single `AgentMessage`.
 * Counts `thinking` blocks conservatively alongside visible text, tool calls, and
 * tool results so reasoning-heavy transcripts never bypass the budget guard even
 * when a serializer emits `[Assistant thinking]: ...` sections.
 */
function estimateSerializedMessageChars(msg: AgentMessage | undefined): number {
  if (!msg || typeof msg !== "object") return 0;
  const role = (msg as any).role;

  switch (role) {
    case "user":
    case "custom": {
      const len = extractContentTextChars((msg as any).content);
      return len > 0 ? "[User]: ".length + len : 0;
    }
    case "bashExecution": {
      if ((msg as any).excludeFromContext) return 0;
      const cmdLen = typeof (msg as any).command === "string" ? (msg as any).command.length : 0;
      const outLen = typeof (msg as any).output === "string" ? (msg as any).output.length : 0;
      return "[User]: Ran ``\n```\n\n```".length + cmdLen + outLen;
    }
    case "branchSummary":
    case "compactionSummary": {
      const summaryLen = typeof (msg as any).summary === "string" ? (msg as any).summary.length : 0;
      return summaryLen > 0 ? "[User]: ".length + summaryLen + 110 : 0;
    }
    case "toolResult": {
      const rawLen = extractContentTextChars((msg as any).content);
      if (rawLen === 0) return 0;
      const serializedLen =
        rawLen <= PI_SERIALIZE_TOOL_RESULT_MAX_CHARS
          ? rawLen
          : PI_SERIALIZE_TOOL_RESULT_MAX_CHARS + PI_SERIALIZE_TOOL_RESULT_MARKER_CHARS;
      return "[Tool result]: ".length + serializedLen;
    }
    case "assistant": {
      const content = (msg as any).content;
      if (!Array.isArray(content)) return 0;
      let textChars = 0;
      let hasText = false;
      let thinkingChars = 0;
      let thinkingCount = 0;
      let toolCallChars = 0;
      let toolCallCount = 0;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") {
          hasText = true;
          textChars += block.text.length;
        } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
          thinkingCount++;
          thinkingChars += block.thinking.length + (thinkingCount > 1 ? 1 : 0);
        } else if (block.type === "toolCall") {
          toolCallCount++;
          const nameLen = typeof block.name === "string" ? block.name.length : 0;
          let argsLen = 0;
          if (block.arguments && typeof block.arguments === "object") {
            const entries = Object.entries(block.arguments);
            for (let i = 0; i < entries.length; i++) {
              const [k, v] = entries[i];
              argsLen += k.length + 1 + safeJsonStringify(v).length + (i > 0 ? 2 : 0);
            }
          }
          toolCallChars += nameLen + 2 + argsLen + (toolCallCount > 1 ? 2 : 0);
        }
      }
      let total = 0;
      if (thinkingCount > 0) total += "[Assistant thinking]: ".length + thinkingChars;
      if (hasText) total += (total > 0 ? 2 : 0) + "[Assistant]: ".length + textChars;
      if (toolCallCount > 0) total += (total > 0 ? 2 : 0) + "[Assistant tool calls]: ".length + toolCallChars;
      return total;
    }
    default:
      return 0;
  }
}

/**
 * Estimate the token count of `messages` once serialized for compaction summarization,
 * using `@earendil-works/pi-ai`'s `3.5` chars/token ratio.
 */
export function estimateSerializedConversationTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  let partCount = 0;
  for (const msg of messages) {
    const msgChars = estimateSerializedMessageChars(msg);
    if (msgChars > 0) {
      if (partCount > 0) chars += 2; // "\n\n" separator in serializeConversation
      chars += msgChars;
      partCount++;
    }
  }
  return Math.ceil(chars / COMPACTION_CHARS_PER_TOKEN);
}

/**
 * Compute the safe conversation input token budget for a single compaction summarization call.
 * Ensures the full prompt (conversation + overhead) stays within `budgetRatio * contextWindow`
 * and preserves meaningful output headroom even on small context windows (e.g., 8k–16k)
 * after Pi's `clampMaxTokensToContext` subtracts its fixed `4096`-token safety margin.
 */
export function computeCompactionConversationBudget(
  contextWindow: number,
  overheadChars: number,
  budgetRatio: number = COMPACTION_INPUT_BUDGET_RATIO,
): CompactionBudgetBreakdown {
  const safeRatio =
    Number.isFinite(budgetRatio) && budgetRatio > 0.1 && budgetRatio < 0.9
      ? budgetRatio
      : COMPACTION_INPUT_BUDGET_RATIO;
  const ratioCap = Math.floor(contextWindow * safeRatio);
  const availableAfterSafety = contextWindow - PI_CONTEXT_SAFETY_TOKENS;
  let maxPromptTokens: number;
  if (availableAfterSafety > 0) {
    // Keep at least half of post-safety room (up to 4096) or 20% of window (up to 32768) for output.
    const desiredOutput = Math.min(
      32_768,
      Math.max(Math.min(4_096, Math.floor(availableAfterSafety * 0.5)), Math.floor(contextWindow * 0.2)),
    );
    const clampedOutput = Math.min(desiredOutput, Math.floor(availableAfterSafety * 0.5));
    const headroomCap = Math.max(0, availableAfterSafety - clampedOutput);
    maxPromptTokens = Math.min(ratioCap, headroomCap);
  } else {
    maxPromptTokens = Math.max(0, Math.floor(contextWindow * 0.5));
  }
  const overheadTokens = Math.ceil(Math.max(0, overheadChars) / COMPACTION_CHARS_PER_TOKEN);
  const conversationBudgetTokens = Math.max(0, maxPromptTokens - overheadTokens);
  return { maxPromptTokens, overheadTokens, conversationBudgetTokens };
}

function elideToolCallArguments(args: Record<string, unknown>): { nextArgs: Record<string, unknown>; changed: boolean } {
  let changed = false;
  let nextArgs: Record<string, unknown> | null = null;

  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      if (value.length > STAGE1_TOOL_CALL_ARG_MAX_CHARS) {
        const elided = elideHeadTail(
          value,
          STAGE1_TOOL_CALL_ARG_MAX_CHARS,
          STAGE1_TOOL_CALL_ARG_HEAD_CHARS,
          STAGE1_TOOL_CALL_ARG_TAIL_CHARS,
          (omitted) => ` ... [${omitted} chars elided] ... `,
        );
        if (elided !== value) {
          if (!nextArgs) nextArgs = { ...args };
          nextArgs[key] = elided;
          changed = true;
        }
      }
    } else if (value !== null && typeof value === "object") {
      const serialized = safeJsonStringify(value);
      if (serialized.length > STAGE1_TOOL_CALL_ARG_MAX_CHARS) {
        const compact = elideHeadTail(
          serialized,
          STAGE1_TOOL_CALL_ARG_MAX_CHARS,
          STAGE1_TOOL_CALL_ARG_HEAD_CHARS,
          STAGE1_TOOL_CALL_ARG_TAIL_CHARS,
          (omitted) => ` ... [${omitted} chars elided] ... `,
        );
        if (compact !== serialized) {
          if (!nextArgs) nextArgs = { ...args };
          nextArgs[key] = compact;
          changed = true;
        }
      }
    }
  }

  return { nextArgs: nextArgs ?? args, changed };
}

/**
 * Stage 1: Copy-on-write mechanical elision of bulky `toolResult`, `toolCall` arguments,
 * `thinking` blocks, and `bashExecution` outputs. Retains head/tail excerpts + char-count
 * markers and never mutates input message objects.
 */
function runStage1Elision(messages: readonly AgentMessage[]): { messages: AgentMessage[]; elidedBlocks: number } {
  let elidedBlocks = 0;
  const nextMessages: AgentMessage[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as any;
    if (!msg || typeof msg !== "object") {
      nextMessages[i] = messages[i];
      continue;
    }

    if (msg.role === "toolResult" && Array.isArray(msg.content)) {
      let nextContent: any[] | null = null;
      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (!block || block.type !== "text" || typeof block.text !== "string") continue;
        if (block.text.length <= STAGE1_TOOL_RESULT_MAX_CHARS) continue;
        const elided = elideHeadTail(
          block.text,
          STAGE1_TOOL_RESULT_MAX_CHARS,
          STAGE1_TOOL_RESULT_HEAD_CHARS,
          STAGE1_TOOL_RESULT_TAIL_CHARS,
          (omitted) => `\n[... ${omitted} chars elided for compaction ...]\n`,
        );
        if (elided !== block.text) {
          if (!nextContent) nextContent = [...msg.content];
          nextContent[j] = { ...block, text: elided };
          elidedBlocks++;
        }
      }
      nextMessages[i] = nextContent ? { ...msg, content: nextContent } : msg;
      continue;
    }

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      let nextContent: any[] | null = null;
      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (!block || typeof block !== "object") continue;
        if (
          block.type === "thinking" &&
          typeof block.thinking === "string" &&
          block.thinking.length > STAGE1_THINKING_MAX_CHARS
        ) {
          const elided = elideHeadTail(
            block.thinking,
            STAGE1_THINKING_MAX_CHARS,
            STAGE1_THINKING_HEAD_CHARS,
            STAGE1_THINKING_TAIL_CHARS,
            (omitted) => ` ... [${omitted} chars elided] ... `,
          );
          if (elided !== block.thinking) {
            if (!nextContent) nextContent = [...msg.content];
            nextContent[j] = { ...block, thinking: elided };
            elidedBlocks++;
          }
        } else if (
          block.type === "toolCall" &&
          block.arguments &&
          typeof block.arguments === "object" &&
          !Array.isArray(block.arguments)
        ) {
          const { nextArgs, changed } = elideToolCallArguments(block.arguments);
          if (changed) {
            if (!nextContent) nextContent = [...msg.content];
            nextContent[j] = { ...block, arguments: nextArgs };
            elidedBlocks++;
          }
        }
      }
      nextMessages[i] = nextContent ? { ...msg, content: nextContent } : msg;
      continue;
    }

    if (
      msg.role === "bashExecution" &&
      !msg.excludeFromContext &&
      typeof msg.output === "string" &&
      msg.output.length > STAGE1_TOOL_RESULT_MAX_CHARS
    ) {
      const elided = elideHeadTail(
        msg.output,
        STAGE1_TOOL_RESULT_MAX_CHARS,
        STAGE1_TOOL_RESULT_HEAD_CHARS,
        STAGE1_TOOL_RESULT_TAIL_CHARS,
        (omitted) => `\n[... ${omitted} chars elided for compaction ...]\n`,
      );
      if (elided !== msg.output) {
        nextMessages[i] = { ...msg, output: elided };
        elidedBlocks++;
        continue;
      }
    }

    nextMessages[i] = msg;
  }

  return { messages: nextMessages, elidedBlocks };
}

/** Cap a single text string so its length is strictly `<= maxChars`. */
function capTextToMaxChars(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  if (limit === 0) return "";
  if (limit <= 80) {
    const suffix = limit >= 14 ? "…[truncated]" : "…";
    if (limit <= suffix.length) return sliceSafeHead(text, limit);
    return `${sliceSafeHead(text, limit - suffix.length)}${suffix}`;
  }
  const headChars = Math.floor(limit * 0.55);
  const tailChars = Math.floor(limit * 0.25);
  const elided = elideHeadTail(
    text,
    limit,
    headChars,
    tailChars,
    (omitted) => `\n[... ${omitted} chars truncated for compaction ...]\n`,
  );
  if (elided.length <= limit) return elided;
  const fallbackSuffix = "\n[... truncated ...]";
  return `${sliceSafeHead(text, Math.max(0, limit - fallbackSuffix.length))}${fallbackSuffix}`;
}

function capMessageTextBlocks(
  msg: AgentMessage,
  maxChars: number,
  options: { skipStandingMemory?: boolean } = {},
): { message: AgentMessage; cappedBlocks: number } {
  const m = msg as any;
  if (!m || typeof m !== "object") return { message: msg, cappedBlocks: 0 };
  if (options.skipStandingMemory && isStandingMemoryMessage(msg)) {
    return { message: msg, cappedBlocks: 0 };
  }

  let cappedBlocks = 0;

  if (m.role === "bashExecution" && !m.excludeFromContext) {
    // Share `maxChars` across command + output so bash messages never double the allowance.
    const cmdMax = Math.max(0, Math.floor(maxChars * 0.4));
    const outMax = Math.max(0, maxChars - Math.min(cmdMax, typeof m.command === "string" ? m.command.length : 0));
    let next = m;
    if (typeof m.command === "string" && m.command.length > cmdMax) {
      next = { ...next, command: capTextToMaxChars(m.command, cmdMax) };
      cappedBlocks++;
    }
    if (typeof m.output === "string" && m.output.length > outMax) {
      next = { ...next, output: capTextToMaxChars(m.output, outMax) };
      cappedBlocks++;
    }
    return { message: next, cappedBlocks };
  }

  if ((m.role === "branchSummary" || m.role === "compactionSummary") && typeof m.summary === "string") {
    if (m.summary.length > maxChars) {
      return { message: { ...m, summary: capTextToMaxChars(m.summary, maxChars) }, cappedBlocks: 1 };
    }
    return { message: msg, cappedBlocks: 0 };
  }

  if (typeof m.content === "string") {
    if (m.content.length > maxChars) {
      return { message: { ...m, content: capTextToMaxChars(m.content, maxChars) }, cappedBlocks: 1 };
    }
    return { message: msg, cappedBlocks: 0 };
  }

  if (Array.isArray(m.content)) {
    let nextContent: any[] | null = null;
    for (let j = 0; j < m.content.length; j++) {
      const block = m.content[j];
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.length > maxChars) {
        if (!nextContent) nextContent = [...m.content];
        nextContent[j] = { ...block, text: capTextToMaxChars(block.text, maxChars) };
        cappedBlocks++;
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > maxChars) {
        if (!nextContent) nextContent = [...m.content];
        nextContent[j] = { ...block, thinking: capTextToMaxChars(block.thinking, maxChars) };
        cappedBlocks++;
      } else if (block.type === "toolCall" && block.arguments && typeof block.arguments === "object") {
        const serialized = safeJsonStringify(block.arguments);
        if (serialized.length > maxChars) {
          if (!nextContent) nextContent = [...m.content];
          nextContent[j] = {
            ...block,
            arguments: { _truncated: capTextToMaxChars(serialized, Math.max(0, maxChars - 24)) },
          };
          cappedBlocks++;
        }
      }
    }
    if (nextContent) {
      return { message: { ...m, content: nextContent }, cappedBlocks };
    }
  }

  return { message: msg, cappedBlocks: 0 };
}

/** Collapse any message shape to fit strictly within `maxSerializedChars`. */
function shrinkMessageToSerializedLimit(
  msg: AgentMessage,
  maxSerializedChars: number,
): { message: AgentMessage | null; capped: boolean } {
  const limit = Math.max(0, Math.floor(maxSerializedChars));
  if (estimateSerializedMessageChars(msg) <= limit) {
    return { message: msg, capped: false };
  }
  const m = msg as any;
  if (!m || typeof m !== "object" || limit < 16) {
    return { message: null, capped: true };
  }

  if (m.role === "bashExecution" && !m.excludeFromContext) {
    const framing = "[User]: Ran ``\n```\n\n```".length;
    const payloadBudget = Math.max(0, limit - framing);
    if (payloadBudget === 0) return { message: null, capped: true };
    const cmdText = typeof m.command === "string" ? m.command : "";
    const outText = typeof m.output === "string" ? m.output : "";
    const cmdCap = Math.min(cmdText.length, Math.max(0, Math.floor(payloadBudget * 0.4)));
    const outCap = Math.max(0, payloadBudget - cmdCap);
    return {
      message: {
        ...m,
        command: capTextToMaxChars(cmdText, cmdCap),
        output: capTextToMaxChars(outText, outCap),
      },
      capped: true,
    };
  }

  if (m.role === "branchSummary" || m.role === "compactionSummary") {
    const framing = "[User]: ".length + 110;
    const summaryCap = Math.max(0, limit - framing);
    if (summaryCap === 0) return { message: null, capped: true };
    const summary = typeof m.summary === "string" ? m.summary : "";
    return {
      message: { ...m, summary: capTextToMaxChars(summary, summaryCap) },
      capped: true,
    };
  }

  const framing = m.role === "assistant" ? "[Assistant]: ".length : m.role === "toolResult" ? "[Tool result]: ".length : "[User]: ".length;
  const textBudget = Math.max(0, limit - framing);
  if (textBudget === 0) return { message: null, capped: true };

  if (typeof m.content === "string") {
    return {
      message: { ...m, content: capTextToMaxChars(m.content, textBudget) },
      capped: true,
    };
  }

  if (Array.isArray(m.content)) {
    const joined = m.content
      .map((b: any) => {
        if (!b || typeof b !== "object") return "";
        if (b.type === "text" && typeof b.text === "string") return b.text;
        if (b.type === "thinking" && typeof b.thinking === "string") return b.thinking;
        if (b.type === "toolCall") return `${b.name}(${safeJsonStringify(b.arguments)})`;
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return {
      message: {
        ...m,
        content: [{ type: "text", text: capTextToMaxChars(joined, textBudget) }],
      },
      capped: true,
    };
  }

  return { message: null, capped: true };
}

/**
 * Enforce `budgetTokens` on a mutable compaction message array in place.
 *
 * - Under budget: returns immediately without modifying `messages`.
 * - Stage 1: mechanically elides bulky tool results, tool call arguments, thinking
 *   blocks, and bash outputs.
 * - Stage 2: caps oversized single text blocks and head-trims oldest messages with a
 *   compact omission notice so serialized tokens stay strictly `<= budgetTokens`.
 */
export function guardCompactionMessages(
  messages: AgentMessage[],
  budgetTokens: number,
  options: GuardCompactionMessagesOptions = {},
): CompactionTargetGuardResult {
  const safeBudget = Math.max(0, Math.floor(budgetTokens));
  const beforeTokens = estimateSerializedConversationTokens(messages);
  if (messages.length === 0 || beforeTokens <= safeBudget || safeBudget < MIN_GUARD_CONVERSATION_TOKENS) {
    return {
      trimmed: false,
      stage: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      budgetTokens: safeBudget,
      elidedBlocks: 0,
      cappedBlocks: 0,
      trimmedMessages: 0,
    };
  }

  // Stage 1: mechanical elision of bulky toolResult / toolCall / thinking / bashExecution.
  const stage1 = runStage1Elision(messages);
  const afterStage1Tokens = estimateSerializedConversationTokens(stage1.messages);
  if (afterStage1Tokens <= safeBudget) {
    messages.splice(0, messages.length, ...stage1.messages);
    return {
      trimmed: true,
      stage: 1,
      beforeTokens,
      afterTokens: afterStage1Tokens,
      budgetTokens: safeBudget,
      elidedBlocks: stage1.elidedBlocks,
      cappedBlocks: 0,
      trimmedMessages: 0,
    };
  }

  // Stage 2a: cap giant individual text blocks before dropping any messages.
  const budgetChars = Math.floor(safeBudget * COMPACTION_CHARS_PER_TOKEN);
  const maxBlockChars = Math.max(
    STAGE2_MIN_BLOCK_CHARS,
    Math.min(STAGE2_MAX_BLOCK_CHARS, Math.floor(budgetChars / 4)),
  );
  let cappedBlocks = 0;
  const stage2Capped: AgentMessage[] = new Array(stage1.messages.length);
  for (let i = 0; i < stage1.messages.length; i++) {
    const res = capMessageTextBlocks(stage1.messages[i], maxBlockChars, { skipStandingMemory: true });
    stage2Capped[i] = res.message;
    cappedBlocks += res.cappedBlocks;
  }

  const afterCapTokens = estimateSerializedConversationTokens(stage2Capped);
  if (afterCapTokens <= safeBudget) {
    messages.splice(0, messages.length, ...stage2Capped);
    return {
      trimmed: true,
      stage: 2,
      beforeTokens,
      afterTokens: afterCapTokens,
      budgetTokens: safeBudget,
      elidedBlocks: stage1.elidedBlocks,
      cappedBlocks,
      trimmedMessages: 0,
    };
  }

  // Stage 2b: head-trim oldest messages (preserving leading standing-project-memory and,
  // for split-turn prefixes, the turn-opening user request).
  let prefixEnd = 0;
  while (prefixEnd < stage2Capped.length && isStandingMemoryMessage(stage2Capped[prefixEnd])) {
    prefixEnd++;
  }
  if (options.preserveTurnOpeningMessage && prefixEnd < stage2Capped.length) {
    // Preserve the turn-opening message right after standing memory so the split-turn
    // summarizer retains the original user request.
    prefixEnd++;
  }

  const preservedPrefix = stage2Capped.slice(0, prefixEnd);
  const trimmable = stage2Capped.slice(prefixEnd);

  let preservedPrefixChars = 0;
  for (let i = 0; i < preservedPrefix.length; i++) {
    const c = estimateSerializedMessageChars(preservedPrefix[i]);
    if (c > 0) preservedPrefixChars += (preservedPrefixChars > 0 ? 2 : 0) + c;
  }

  // If the preserved prefix consumes more than half the budget, cap its messages proportionally
  // so recent tail messages still have room.
  const effectivePrefix = preservedPrefix.slice();
  if (effectivePrefix.length > 0 && preservedPrefixChars > Math.floor(budgetChars * 0.5)) {
    const perPrefixLimit = Math.max(0, Math.floor((budgetChars * 0.45) / effectivePrefix.length));
    preservedPrefixChars = 0;
    for (let i = 0; i < effectivePrefix.length; i++) {
      const shrunk = shrinkMessageToSerializedLimit(effectivePrefix[i], perPrefixLimit);
      if (shrunk.capped) cappedBlocks++;
      if (shrunk.message) {
        effectivePrefix[i] = shrunk.message;
        const c = estimateSerializedMessageChars(effectivePrefix[i]);
        if (c > 0) preservedPrefixChars += (preservedPrefixChars > 0 ? 2 : 0) + c;
      } else {
        effectivePrefix.splice(i, 1);
        i--;
      }
    }
  }

  const availableChars = Math.max(
    0,
    budgetChars - preservedPrefixChars - (preservedPrefixChars > 0 ? 2 : 0) - NOTICE_RESERVE_CHARS,
  );

  const trimmableChars = trimmable.map((m) => estimateSerializedMessageChars(m));
  let keptChars = 0;
  let firstKeptIdx = trimmable.length;

  for (let i = trimmable.length - 1; i >= 0; i--) {
    const msgChars = trimmableChars[i];
    const sep = firstKeptIdx < trimmable.length && msgChars > 0 ? 2 : 0;
    if (firstKeptIdx === trimmable.length) {
      // Keep at least the newest message when trimmable is non-empty; Stage 2c enforces strict budget.
      firstKeptIdx = i;
      keptChars = msgChars;
      continue;
    }
    if (keptChars + sep + msgChars > availableChars) {
      break;
    }
    firstKeptIdx = i;
    keptChars += sep + msgChars;
  }

  let trimmedMessages = firstKeptIdx;
  let omittedChars = 0;
  for (let i = 0; i < firstKeptIdx; i++) {
    omittedChars += trimmableChars[i];
  }
  const omittedTokens = Math.ceil(omittedChars / COMPACTION_CHARS_PER_TOKEN);

  const finalMessages: AgentMessage[] = [...effectivePrefix];
  if (trimmedMessages > 0) {
    finalMessages.push({
      role: "custom",
      customType: GUARD_NOTICE_CUSTOM_TYPE,
      content: `[Compaction guard: ${trimmedMessages} earlier message${trimmedMessages === 1 ? "" : "s"} (~${omittedTokens} tokens) omitted to fit summarization input budget]`,
      display: false,
      timestamp: Date.now(),
    } as any);
  }
  const keptTail = trimmable.slice(firstKeptIdx);
  finalMessages.push(...keptTail);

  // Stage 2c: strict enforcement loop guaranteeing `afterTokens <= safeBudget` while
  // NEVER emptying a non-empty message array (emptying `messagesToSummarize` on a split
  // turn causes Pi to skip history summarization and silently drop unsummarized work).
  let afterTokens = estimateSerializedConversationTokens(finalMessages);
  if (afterTokens > safeBudget) {
    // 1. Shrink (or drop when other messages remain) the newest kept message to fit remaining room.
    if (finalMessages.length > 0) {
      const targetIdx = finalMessages.length - 1;
      const otherChars = Math.max(
        0,
        estimateSerializedConversationTokens(finalMessages.slice(0, targetIdx)) * COMPACTION_CHARS_PER_TOKEN,
      );
      const remainingChars = Math.max(0, budgetChars - otherChars - (targetIdx > 0 ? 2 : 0));
      const shrunk = shrinkMessageToSerializedLimit(finalMessages[targetIdx], remainingChars);
      if (shrunk.capped) cappedBlocks++;
      if (shrunk.message) {
        finalMessages[targetIdx] = shrunk.message;
      } else if (finalMessages.length > 1) {
        finalMessages.splice(targetIdx, 1);
        trimmedMessages++;
      }
      afterTokens = estimateSerializedConversationTokens(finalMessages);
    }

    // 2. If still over budget (e.g. preserved prefix + notice exceed a tiny budget), shrink
    //    or drop notices and excess messages while always retaining at least one message.
    while (afterTokens > safeBudget && finalMessages.length > 0) {
      const noticeIdx = finalMessages.findIndex(isGuardNoticeMessage);
      if (noticeIdx !== -1 && finalMessages.length > 1) {
        finalMessages.splice(noticeIdx, 1);
        afterTokens = estimateSerializedConversationTokens(finalMessages);
        continue;
      }
      const perMessageLimit = Math.floor(Math.max(0, budgetChars - (finalMessages.length - 1) * 2) / finalMessages.length);
      let reducedAny = false;
      for (let i = finalMessages.length - 1; i >= 0; i--) {
        if (estimateSerializedMessageChars(finalMessages[i]) <= perMessageLimit) continue;
        const shrunk = shrinkMessageToSerializedLimit(finalMessages[i], perMessageLimit);
        if (shrunk.capped) cappedBlocks++;
        if (shrunk.message && estimateSerializedMessageChars(shrunk.message) < estimateSerializedMessageChars(finalMessages[i])) {
          finalMessages[i] = shrunk.message;
          reducedAny = true;
        } else if (finalMessages.length > 1) {
          finalMessages.splice(i, 1);
          trimmedMessages++;
          reducedAny = true;
        }
      }
      if (!reducedAny) {
        if (finalMessages.length > 1) {
          finalMessages.shift();
          trimmedMessages++;
        } else {
          // Single remaining message exceeds `budgetChars`: cap to a minimal non-empty text block
          // strictly within `budgetChars` (since `safeBudget >= MIN_GUARD_CONVERSATION_TOKENS`).
          const shrunkLast = shrinkMessageToSerializedLimit(finalMessages[0], budgetChars);
          if (shrunkLast.message) {
            finalMessages[0] = shrunkLast.message;
            cappedBlocks++;
          }
          afterTokens = estimateSerializedConversationTokens(finalMessages);
          break;
        }
      }
      afterTokens = estimateSerializedConversationTokens(finalMessages);
    }
  }

  messages.splice(0, messages.length, ...finalMessages);
  return {
    trimmed: true,
    stage: 2,
    beforeTokens,
    afterTokens,
    budgetTokens: safeBudget,
    elidedBlocks: stage1.elidedBlocks,
    cappedBlocks,
    trimmedMessages,
  };
}

/**
 * Guard a Pi `CompactionPreparation` object in-place before Pi passes it to `compact()`.
 * Handles both `messagesToSummarize` and split-turn `turnPrefixMessages` independently.
 */
export function guardCompactionPreparation(
  preparation: any,
  opts: GuardCompactionPreparationOptions = {},
): CompactionGuardResult {
  const log = opts.log ?? defaultLog;
  const contextWindow = opts.contextWindow;
  if (
    !preparation ||
    typeof preparation !== "object" ||
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return {
      guarded: false,
      trimmed: false,
      contextWindow: typeof contextWindow === "number" && Number.isFinite(contextWindow) ? contextWindow : 0,
      previousSummaryTrimmed: false,
    };
  }

  const budgetRatio = opts.budgetRatio ?? COMPACTION_INPUT_BUDGET_RATIO;
  const customInstructionsLen = typeof opts.customInstructions === "string" ? opts.customInstructions.length : 0;
  let previousSummaryTrimmed = false;

  const hasMessagesToSummarize =
    Array.isArray(preparation.messagesToSummarize) && preparation.messagesToSummarize.length > 0;

  let messagesResult: CompactionTargetGuardResult | undefined;
  if (hasMessagesToSummarize) {
    // Budget `previousSummary` against room remaining AFTER fixed prompt overhead and
    // `customInstructions` so capping `previousSummary` always reserves room for
    // `messagesToSummarize` (preventing split-turn compaction from losing history).
    const fixedOverheadChars = SUMMARIZATION_OVERHEAD_CHARS + customInstructionsLen;
    const budgetWithoutSummary = computeCompactionConversationBudget(contextWindow, fixedOverheadChars, budgetRatio);

    // Only cap `previousSummary` when a history summarization LLM call will actually send it
    // AND the combined `previousSummary + messagesToSummarize` exceeds the post-overhead budget.
    // On split turns with empty `messagesToSummarize`, Pi preserves `previousSummary` verbatim
    // without passing it to an LLM call.
    if (typeof preparation.previousSummary === "string" && preparation.previousSummary.length > 0) {
      const remainingTokens = budgetWithoutSummary.conversationBudgetTokens;
      const beforeMessagesTokens = estimateSerializedConversationTokens(preparation.messagesToSummarize);
      const reservedForMessages = Math.max(
        MIN_GUARD_CONVERSATION_TOKENS,
        Math.min(beforeMessagesTokens, Math.ceil(remainingTokens * 0.5)),
      );
      const maxPrevSummaryTokens = Math.max(0, remainingTokens - reservedForMessages);
      const maxPrevSummaryChars = Math.floor(maxPrevSummaryTokens * COMPACTION_CHARS_PER_TOKEN);
      const beforeSummaryTokens = Math.ceil(preparation.previousSummary.length / COMPACTION_CHARS_PER_TOKEN);
      if (beforeSummaryTokens + beforeMessagesTokens > remainingTokens && beforeSummaryTokens > maxPrevSummaryTokens) {
        preparation.previousSummary = capTextToMaxChars(preparation.previousSummary, maxPrevSummaryChars);
        const afterSummaryTokens = Math.ceil(preparation.previousSummary.length / COMPACTION_CHARS_PER_TOKEN);
        previousSummaryTrimmed = true;
        log.info("compaction_guard_trimmed", {
          reason: opts.reason,
          target: "previousSummary",
          stage: 2,
          beforeTokens: beforeSummaryTokens,
          afterTokens: afterSummaryTokens,
          budgetTokens: maxPrevSummaryTokens,
          contextWindow,
        });
      }
    }

    const previousSummaryLen = typeof preparation.previousSummary === "string" ? preparation.previousSummary.length : 0;
    const budget = computeCompactionConversationBudget(
      contextWindow,
      fixedOverheadChars + previousSummaryLen,
      budgetRatio,
    );
    const budgetExhausted = budget.conversationBudgetTokens < MIN_GUARD_CONVERSATION_TOKENS;
    if (budgetExhausted) {
      // Explicit pass-through: `session_before_compact` cannot mutate caller `customInstructions`
      // and must never empty a non-empty message array (emptying `messagesToSummarize` on a split
      // turn causes Pi to skip history summarization). Leave messages untouched and log diagnostics.
      log.warn("compaction_guard_budget_exhausted_by_overhead", {
        reason: opts.reason,
        target: "messagesToSummarize",
        contextWindow,
        maxPromptTokens: budget.maxPromptTokens,
        overheadTokens: budget.overheadTokens,
        conversationBudgetTokens: budget.conversationBudgetTokens,
        action: "pass_through",
      });
    }
    messagesResult = guardCompactionMessages(preparation.messagesToSummarize, budget.conversationBudgetTokens);
    if (budgetExhausted) {
      log.debug("compaction_guard_skipped_budget_exhausted", {
        reason: opts.reason,
        target: "messagesToSummarize",
        estimatedTokens: messagesResult.beforeTokens,
        budgetTokens: messagesResult.budgetTokens,
        contextWindow,
        action: "pass_through",
      });
    } else if (messagesResult.trimmed) {
      log.info("compaction_guard_trimmed", {
        reason: opts.reason,
        target: "messagesToSummarize",
        stage: messagesResult.stage,
        beforeTokens: messagesResult.beforeTokens,
        afterTokens: messagesResult.afterTokens,
        budgetTokens: messagesResult.budgetTokens,
        contextWindow,
        elidedBlocks: messagesResult.elidedBlocks,
        cappedBlocks: messagesResult.cappedBlocks,
        trimmedMessages: messagesResult.trimmedMessages,
        previousSummaryTrimmed,
      });
    } else if (
      preparation.messagesToSummarize.length > 0 &&
      messagesResult.beforeTokens <= messagesResult.budgetTokens
    ) {
      log.debug("compaction_guard_within_budget", {
        reason: opts.reason,
        target: "messagesToSummarize",
        estimatedTokens: messagesResult.beforeTokens,
        budgetTokens: messagesResult.budgetTokens,
        contextWindow,
      });
    }
  }

  let turnPrefixResult: CompactionTargetGuardResult | undefined;
  if (
    preparation.isSplitTurn &&
    Array.isArray(preparation.turnPrefixMessages) &&
    preparation.turnPrefixMessages.length > 0
  ) {
    const budget = computeCompactionConversationBudget(
      contextWindow,
      TURN_PREFIX_OVERHEAD_CHARS + customInstructionsLen,
      budgetRatio,
    );
    const budgetExhausted = budget.conversationBudgetTokens < MIN_GUARD_CONVERSATION_TOKENS;
    if (budgetExhausted) {
      // Explicit pass-through when fixed prompt + customInstructions exhaust the prefix budget.
      log.warn("compaction_guard_budget_exhausted_by_overhead", {
        reason: opts.reason,
        target: "turnPrefixMessages",
        contextWindow,
        maxPromptTokens: budget.maxPromptTokens,
        overheadTokens: budget.overheadTokens,
        conversationBudgetTokens: budget.conversationBudgetTokens,
        action: "pass_through",
      });
    }
    turnPrefixResult = guardCompactionMessages(preparation.turnPrefixMessages, budget.conversationBudgetTokens, {
      preserveTurnOpeningMessage: true,
    });
    if (budgetExhausted) {
      log.debug("compaction_guard_skipped_budget_exhausted", {
        reason: opts.reason,
        target: "turnPrefixMessages",
        estimatedTokens: turnPrefixResult.beforeTokens,
        budgetTokens: turnPrefixResult.budgetTokens,
        contextWindow,
        action: "pass_through",
      });
    } else if (turnPrefixResult.trimmed) {
      log.info("compaction_guard_trimmed", {
        reason: opts.reason,
        target: "turnPrefixMessages",
        stage: turnPrefixResult.stage,
        beforeTokens: turnPrefixResult.beforeTokens,
        afterTokens: turnPrefixResult.afterTokens,
        budgetTokens: turnPrefixResult.budgetTokens,
        contextWindow,
        elidedBlocks: turnPrefixResult.elidedBlocks,
        cappedBlocks: turnPrefixResult.cappedBlocks,
        trimmedMessages: turnPrefixResult.trimmedMessages,
        previousSummaryTrimmed: false,
      });
    } else if (
      preparation.turnPrefixMessages.length > 0 &&
      turnPrefixResult.beforeTokens <= turnPrefixResult.budgetTokens
    ) {
      log.debug("compaction_guard_within_budget", {
        reason: opts.reason,
        target: "turnPrefixMessages",
        estimatedTokens: turnPrefixResult.beforeTokens,
        budgetTokens: turnPrefixResult.budgetTokens,
        contextWindow,
      });
    }
  }

  return {
    guarded: true,
    trimmed: Boolean(messagesResult?.trimmed || turnPrefixResult?.trimmed || previousSummaryTrimmed),
    contextWindow,
    messagesToSummarize: messagesResult,
    turnPrefixMessages: turnPrefixResult,
    previousSummaryTrimmed,
  };
}

/**
 * Register the fail-soft compaction input-budget guard on `session_before_compact`.
 * Must be registered after `registerRules()` so spurious-overflow cancellation and
 * standing-memory prepending run first.
 */
export function registerCompactionGuard(
  pi: ExtensionAPI,
  options: RegisterCompactionGuardOptions = {},
): void {
  const log = options.log ?? defaultLog;
  const budgetRatio = options.budgetRatio ?? COMPACTION_INPUT_BUDGET_RATIO;

  pi.on("session_before_compact", (event, ctx) => {
    try {
      const preparation = (event as any)?.preparation;
      if (!preparation) return;
      const contextWindow = (ctx as any)?.model?.contextWindow;
      if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        log.debug("compaction_guard_skipped_no_context_window", {
          reason: (event as any)?.reason,
        });
        return;
      }
      guardCompactionPreparation(preparation, {
        contextWindow,
        customInstructions: (event as any)?.customInstructions,
        budgetRatio,
        reason: (event as any)?.reason,
        log,
      });
    } catch (err) {
      // Fail-soft: never throw or cancel compaction on guard errors.
      log.warn("compaction_guard_failed", {
        reason: (event as any)?.reason,
        error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
      });
    }
  });
}
