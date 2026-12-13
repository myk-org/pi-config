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
 *   `thinking` blocks, and `bashExecution` outputs while preserving user/assistant prose,
 *   file paths, and short outputs.
 * - Stage 2 (if still over budget): cap oversized single text blocks and head-trim oldest
 *   messages with a compact omission notice (preserving any leading `standing-project-memory`
 *   message) until estimated serialized tokens fit strictly within budget.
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

/** Stage 2 per-block capping bounds. */
const STAGE2_MIN_BLOCK_CHARS = 400;
const STAGE2_MAX_BLOCK_CHARS = 4_000;

const STANDING_MEMORY_CUSTOM_TYPE = "standing-project-memory";
const GUARD_NOTICE_CUSTOM_TYPE = "compaction-guard-notice";
const NOTICE_RESERVE_CHARS = 180;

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
 * Estimate the serialized character length produced by Pi's `convertToLlm()` +
 * `serializeConversation()` for a single `AgentMessage`.
 */
function estimateSerializedMessageChars(msg: AgentMessage | undefined): number {
  if (!msg || typeof msg !== "object") return 0;
  const role = (msg as any).role;

  switch (role) {
    case "user": {
      const len = extractContentTextChars((msg as any).content);
      return len > 0 ? "[User]: ".length + len : 0;
    }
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
      let toolCallChars = 0;
      let toolCallCount = 0;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") {
          hasText = true;
          textChars += block.text.length;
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
        // Note: Pi's `serializeConversation()` omits `thinking` blocks.
      }
      let total = 0;
      if (hasText) total += "[Assistant]: ".length + textChars;
      if (toolCallCount > 0) total += (total > 0 ? 2 : 0) + "[Assistant tool calls]: ".length + toolCallChars;
      return total;
    }
    default:
      return 0;
  }
}

/**
 * Estimate the token count of `messages` once serialized by Pi's `convertToLlm` +
 * `serializeConversation`, using `@earendil-works/pi-ai`'s `3.5` chars/token ratio.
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
 * and preserves output headroom even on smaller context windows after Pi's `clampMaxTokensToContext`.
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
  const minOutputHeadroom = Math.min(32_768, Math.max(4_096, Math.floor(contextWindow * 0.2)));
  const headroomCap = contextWindow - PI_CONTEXT_SAFETY_TOKENS - minOutputHeadroom;
  const maxPromptTokens =
    headroomCap > 1_024 ? Math.min(ratioCap, headroomCap) : Math.max(512, Math.floor(contextWindow * 0.5));
  const overheadTokens = Math.ceil(Math.max(0, overheadChars) / COMPACTION_CHARS_PER_TOKEN);
  const conversationBudgetTokens = Math.max(256, maxPromptTokens - overheadTokens);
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
        const head = sliceSafeHead(serialized, STAGE1_TOOL_CALL_ARG_HEAD_CHARS);
        const omitted = serialized.length - head.length;
        const compact = `${head} ... [${omitted} chars elided]`;
        if (compact.length < serialized.length) {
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
 * `thinking` blocks, and `bashExecution` outputs. Never mutates input message objects.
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
          if (!nextContent) nextContent = [...msg.content];
          nextContent[j] = {
            ...block,
            thinking: `[thinking elided for compaction: ${block.thinking.length} chars]`,
          };
          elidedBlocks++;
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

/** Cap a single text string to `maxChars` (hard-enforcing the upper bound even for tiny limits). */
function capTextToMaxChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 80) {
    return `${sliceSafeHead(text, Math.max(16, maxChars - 16))}…[truncated]`;
  }
  const headChars = Math.floor(maxChars * 0.55);
  const tailChars = Math.floor(maxChars * 0.25);
  const elided = elideHeadTail(
    text,
    maxChars,
    headChars,
    tailChars,
    (omitted) => `\n[... ${omitted} chars truncated for compaction ...]\n`,
  );
  if (elided.length <= maxChars) return elided;
  return `${sliceSafeHead(text, Math.max(16, maxChars - 24))}\n[... truncated ...]`;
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
    let next = m;
    if (typeof m.command === "string" && m.command.length > maxChars) {
      next = { ...next, command: capTextToMaxChars(m.command, maxChars) };
      cappedBlocks++;
    }
    if (typeof m.output === "string" && m.output.length > maxChars) {
      next = { ...next, output: capTextToMaxChars(m.output, maxChars) };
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
      } else if (block.type === "toolCall" && block.arguments && typeof block.arguments === "object") {
        const serialized = safeJsonStringify(block.arguments);
        if (serialized.length > maxChars) {
          if (!nextContent) nextContent = [...m.content];
          nextContent[j] = {
            ...block,
            arguments: { _truncated: capTextToMaxChars(serialized, Math.max(48, maxChars - 24)) },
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

/**
 * Enforce `budgetTokens` on a mutable compaction message array in place.
 *
 * - Under budget: returns immediately without modifying `messages`.
 * - Stage 1: mechanically elides bulky tool results, tool call arguments, thinking
 *   blocks, and bash outputs.
 * - Stage 2: caps oversized single text blocks and head-trims oldest messages with a
 *   compact omission notice so serialized tokens stay strictly within `budgetTokens`.
 */
export function guardCompactionMessages(
  messages: AgentMessage[],
  budgetTokens: number,
): CompactionTargetGuardResult {
  const beforeTokens = estimateSerializedConversationTokens(messages);
  if (messages.length === 0 || beforeTokens <= budgetTokens) {
    return {
      trimmed: false,
      stage: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      budgetTokens,
      elidedBlocks: 0,
      cappedBlocks: 0,
      trimmedMessages: 0,
    };
  }

  // Stage 1: mechanical elision of bulky toolResult / toolCall / thinking / bashExecution.
  const stage1 = runStage1Elision(messages);
  const afterStage1Tokens = estimateSerializedConversationTokens(stage1.messages);
  if (afterStage1Tokens <= budgetTokens) {
    messages.splice(0, messages.length, ...stage1.messages);
    return {
      trimmed: true,
      stage: 1,
      beforeTokens,
      afterTokens: afterStage1Tokens,
      budgetTokens,
      elidedBlocks: stage1.elidedBlocks,
      cappedBlocks: 0,
      trimmedMessages: 0,
    };
  }

  // Stage 2a: cap giant individual text blocks before dropping any messages.
  const budgetChars = Math.floor(budgetTokens * COMPACTION_CHARS_PER_TOKEN);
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
  if (afterCapTokens <= budgetTokens) {
    messages.splice(0, messages.length, ...stage2Capped);
    return {
      trimmed: true,
      stage: 2,
      beforeTokens,
      afterTokens: afterCapTokens,
      budgetTokens,
      elidedBlocks: stage1.elidedBlocks,
      cappedBlocks,
      trimmedMessages: 0,
    };
  }

  // Stage 2b: head-trim oldest messages (preserving any leading standing-project-memory).
  let prefixEnd = 0;
  while (prefixEnd < stage2Capped.length && isStandingMemoryMessage(stage2Capped[prefixEnd])) {
    prefixEnd++;
  }
  const preservedPrefix = stage2Capped.slice(0, prefixEnd);
  const trimmable = stage2Capped.slice(prefixEnd);

  let preservedPrefixChars = 0;
  for (let i = 0; i < preservedPrefix.length; i++) {
    const c = estimateSerializedMessageChars(preservedPrefix[i]);
    if (c > 0) preservedPrefixChars += (preservedPrefixChars > 0 ? 2 : 0) + c;
  }

  // If even the preserved standing-memory prefix consumes more than half the budget,
  // cap it so recent conversation messages still have room.
  const effectivePrefix = preservedPrefix.slice();
  if (effectivePrefix.length > 0 && preservedPrefixChars > Math.floor(budgetChars * 0.5)) {
    const perPrefixCap = Math.max(120, Math.floor((budgetChars * 0.4) / effectivePrefix.length));
    preservedPrefixChars = 0;
    for (let i = 0; i < effectivePrefix.length; i++) {
      const res = capMessageTextBlocks(effectivePrefix[i], perPrefixCap);
      effectivePrefix[i] = res.message;
      cappedBlocks += res.cappedBlocks;
      const c = estimateSerializedMessageChars(effectivePrefix[i]);
      if (c > 0) preservedPrefixChars += (preservedPrefixChars > 0 ? 2 : 0) + c;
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
      // Always keep at least the newest message; Step 2c caps it if it alone exceeds budget.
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

  const trimmedMessages = firstKeptIdx;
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

  // Stage 2c: final hard-cap safeguard when a single kept message (e.g. many text/toolCall
  // blocks in one message) still pushes the payload over `budgetTokens`.
  let afterTokens = estimateSerializedConversationTokens(finalMessages);
  if (afterTokens > budgetTokens && finalMessages.length > 0) {
    const targetIdx = finalMessages.length - 1;
    const otherMessages = finalMessages.slice(0, targetIdx);
    const otherTokens = estimateSerializedConversationTokens(otherMessages);
    const remainingChars = Math.max(64, Math.floor((budgetTokens - otherTokens) * COMPACTION_CHARS_PER_TOKEN) - 48);
    const targetMsg = finalMessages[targetIdx] as any;
    const blockCount = Array.isArray(targetMsg?.content) ? Math.max(1, targetMsg.content.length) : 1;
    const perBlockMax = Math.max(48, Math.floor(remainingChars / blockCount));
    const capped = capMessageTextBlocks(targetMsg, perBlockMax);
    finalMessages[targetIdx] = capped.message;
    cappedBlocks += capped.cappedBlocks;
    afterTokens = estimateSerializedConversationTokens(finalMessages);

    // Extreme fallback: collapse multi-block oversized final message into one capped text block.
    if (afterTokens > budgetTokens && Array.isArray((finalMessages[targetIdx] as any)?.content)) {
      const m = finalMessages[targetIdx] as any;
      const joined = m.content
        .map((b: any) =>
          b?.type === "text" && typeof b.text === "string"
            ? b.text
            : b?.type === "toolCall"
              ? `${b.name}(${safeJsonStringify(b.arguments)})`
              : "",
        )
        .filter(Boolean)
        .join("\n");
      const hardCap = Math.max(48, remainingChars - 24);
      finalMessages[targetIdx] = {
        ...m,
        content: [{ type: "text", text: capTextToMaxChars(joined, hardCap) }],
      };
      cappedBlocks++;
      afterTokens = estimateSerializedConversationTokens(finalMessages);
    }
  }

  messages.splice(0, messages.length, ...finalMessages);
  return {
    trimmed: true,
    stage: 2,
    beforeTokens,
    afterTokens,
    budgetTokens,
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

  // Guard abnormally large previousSummary from consuming > 50% of the safe prompt ceiling.
  if (typeof preparation.previousSummary === "string" && preparation.previousSummary.length > 0) {
    const baseBudget = computeCompactionConversationBudget(contextWindow, 0, budgetRatio);
    const maxPrevSummaryChars = Math.floor(baseBudget.maxPromptTokens * 0.4 * COMPACTION_CHARS_PER_TOKEN);
    const prevSummaryTokens = Math.ceil(preparation.previousSummary.length / COMPACTION_CHARS_PER_TOKEN);
    if (prevSummaryTokens > Math.floor(baseBudget.maxPromptTokens * 0.5) && maxPrevSummaryChars >= 400) {
      preparation.previousSummary = capTextToMaxChars(preparation.previousSummary, maxPrevSummaryChars);
      previousSummaryTrimmed = true;
    }
  }

  const previousSummaryLen = typeof preparation.previousSummary === "string" ? preparation.previousSummary.length : 0;

  let messagesResult: CompactionTargetGuardResult | undefined;
  if (Array.isArray(preparation.messagesToSummarize) && preparation.messagesToSummarize.length > 0) {
    const budget = computeCompactionConversationBudget(
      contextWindow,
      SUMMARIZATION_OVERHEAD_CHARS + previousSummaryLen + customInstructionsLen,
      budgetRatio,
    );
    messagesResult = guardCompactionMessages(preparation.messagesToSummarize, budget.conversationBudgetTokens);
    if (messagesResult.trimmed) {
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
    } else {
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
    turnPrefixResult = guardCompactionMessages(preparation.turnPrefixMessages, budget.conversationBudgetTokens);
    if (turnPrefixResult.trimmed) {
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
      });
    } else {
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
