/**
 * Turning pi events into Discord output.
 *
 * Two things the old bot could not do: it showed nothing for tool calls (a
 * long `cargo test` looked like the agent had died) and it buffered assistant
 * deltas until `message_end`, so a multi-minute turn produced only a typing
 * indicator. Both are decided here, pure, so they can be tested.
 */

import { createLogger } from "../logger.ts";
import { extractToolContentText } from "../pidash-transcript-reducer.ts";
import { truncateLine } from "./chat-format.ts";
import { redactChatSecrets } from "./chat-redact.ts";
import type { ChatToolResult } from "./chat-types.ts";

export type { ChatToolResult };

const log = createLogger("chat-events");

/** Maximum thinking characters buffered per block before stopping accumulation. */
export const MAX_PENDING_THINKING_CHARS = 32_768;

export interface RenderState {
  /** Assistant text accumulated since the last flush. */
  pendingText: string;
  /** Thinking/reasoning text accumulated since the last flush. */
  pendingThinking?: string;
  /** Id of the Discord message currently being edited, if streaming. */
  streamMessageId: string | null;
  /** Last text pushed to the live message, to skip no-op edits. */
  streamedText: string;
  /**
   * Prompt we forwarded that will come back as a user message, keyed by session:
   * a user may watch several sessions, each with its own pending echo.
   */
  expectedEcho?: Record<string, string>;
  /** Tool call IDs already rendered in the current turn (deduplicates tool_call + tool_execution_start). */
  seenToolCallIds?: Set<string>;
  /** Last ID-less tool_call name emitted so an immediately following ID-less tool_execution_start does not double-emit. */
  pendingIdlessToolName?: string | null;
}

const MAX_SEEN_TOOL_CALL_IDS = 256;

export function initialRenderState(): RenderState {
  return {
    pendingText: "",
    pendingThinking: "",
    streamMessageId: null,
    streamedText: "",
    expectedEcho: {},
    seenToolCallIds: new Set(),
    pendingIdlessToolName: null,
  };
}

/** Extract a stable tool invocation identifier from a Pi tool event, if present. */
export function extractToolCallId(event: any): string | null {
  const raw = event?.toolCallId ?? event?.toolCall?.id ?? event?.id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Extract sanitized, secret-redacted text output from a `tool_execution_end` event,
 * matching PiDash's `extractToolContentText` + `details.fullOutputError` notice.
 */
export function extractToolResultOutput(event: any): string {
  const rawResult = event?.result;
  let text = typeof rawResult === "string"
    ? rawResult
    : extractToolContentText(rawResult?.content);

  const details = rawResult && typeof rawResult === "object" ? rawResult.details : undefined;
  const fullOutputError =
    typeof details?.fullOutputError === "string" ? details.fullOutputError.trim() : "";
  if (fullOutputError) {
    text = `${text}${text ? "\n" : ""}⚠️ Full output not saved: ${fullOutputError}`;
  }

  if (!text) {
    const fallbackError =
      (typeof details?.error === "string" && details.error.trim()) ||
      (typeof event?.error === "string" && event.error.trim()) ||
      "";
    if (fallbackError) text = fallbackError;
  }

  return text ? redactChatSecrets(text) : "";
}

export type RenderAction =
  | { kind: "append-text"; text: string }
  | { kind: "flush-assistant"; text: string }
  | { kind: "tool"; text: string }
  | ({ kind: "tool-result" } & ChatToolResult)
  | { kind: "thinking"; text: string }
  | { kind: "user"; text: string }
  | { kind: "agent-start" }
  | { kind: "agent-end" }
  | { kind: "none" };

function flushPendingThinking(state: RenderState): { kind: "thinking"; text: string } | null {
  const raw = state.pendingThinking ?? "";
  state.pendingThinking = "";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return { kind: "thinking", text: redactChatSecrets(trimmed) };
}

/** One-line summary of a tool invocation, for the transcript. */
export function toolLine(event: any): string | null {
  const name = event?.toolName || event?.name || event?.tool;
  if (!name) return null;
  const args = event?.args || event?.input || {};
  const detail =
    typeof args === "string"
      ? args
      : args.command || args.path || args.pattern || args.query || args.url || "";
  const trimmed = typeof detail === "string" ? truncateLine(redactChatSecrets(detail), 120) : "";
  return trimmed ? `🔧 **${name}** — \`${trimmed}\`` : `🔧 **${name}**`;
}

/**
 * Decide all ordered actions a single pi event produces for the chat bridge.
 *
 * Returns multiple actions when a single event both flushes accumulated thinking
 * and emits its primary action (e.g. `thinking_delta` followed directly by
 * `tool_execution_start`, `text_delta`, `message_end`, or `agent_end`).
 */
export function renderEvents(
  event: any,
  state: RenderState,
): RenderAction[] {
  const type = event?.type;

  if (type === "message_update") {
    const ae = event?.assistantMessageEvent;
    const aeType = ae?.type;
    const delta = ae?.delta;

    if (aeType === "thinking_delta" && typeof delta === "string" && delta) {
      const current = state.pendingThinking ?? "";
      if (current.length < MAX_PENDING_THINKING_CHARS) {
        state.pendingThinking = current + delta.slice(0, MAX_PENDING_THINKING_CHARS - current.length);
      }
      return [];
    }

    if (aeType === "thinking_end" || aeType === "text_start") {
      const thinking = flushPendingThinking(state);
      return thinking ? [thinking] : [];
    }

    if (aeType === "text_delta" && typeof delta === "string" && delta) {
      const thinking = flushPendingThinking(state);
      state.pendingText += delta;
      return thinking ? [thinking, { kind: "append-text", text: delta }] : [{ kind: "append-text", text: delta }];
    }

    return [];
  }

  if (type === "message_end" && event?.message?.role === "assistant") {
    const thinking = flushPendingThinking(state);
    const text = state.pendingText;
    state.pendingText = "";
    const actions: RenderAction[] = [];
    if (thinking) actions.push(thinking);
    if (text) actions.push({ kind: "flush-assistant", text });
    return actions;
  }

  if (type === "message_start" && event?.message?.role === "user") {
    const content = event.message.content;
    const text = Array.isArray(content)
      ? content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
      : typeof content === "string"
        ? content
        : "";
    return text ? [{ kind: "user", text }] : [];
  }

  if (type === "tool_execution_start" || type === "tool_call") {
    const actions: RenderAction[] = [];
    const thinking = flushPendingThinking(state);
    if (thinking) actions.push(thinking);

    const merged = { ...event, ...(event?.toolCall || {}) };
    const callId = extractToolCallId(event);
    const toolName = String(merged?.toolName || merged?.name || merged?.tool || "").trim();
    if (callId) {
      state.seenToolCallIds = state.seenToolCallIds ?? new Set();
      if (state.seenToolCallIds.has(callId)) return actions;
      if (state.seenToolCallIds.size >= MAX_SEEN_TOOL_CALL_IDS) {
        const oldest = state.seenToolCallIds.values().next().value;
        if (oldest !== undefined) state.seenToolCallIds.delete(oldest);
      }
      state.seenToolCallIds.add(callId);
      state.pendingIdlessToolName = null;
    } else if (type === "tool_execution_start" && toolName && state.pendingIdlessToolName === toolName) {
      state.pendingIdlessToolName = null;
      return actions;
    } else if (type === "tool_call" && toolName) {
      state.pendingIdlessToolName = toolName;
    } else {
      state.pendingIdlessToolName = null;
    }
    const line = toolLine(merged);
    if (line) actions.push({ kind: "tool", text: line });
    return actions;
  }

  if (type === "tool_execution_end") {
    const toolCallId = extractToolCallId(event);
    const toolName = String(event?.toolName || event?.name || event?.tool || "tool").trim() || "tool";
    const output = extractToolResultOutput(event);
    const isError = Boolean(event?.isError);
    return [{ kind: "tool-result", toolCallId, toolName, output, isError }];
  }

  if (type === "agent_start") return [{ kind: "agent-start" }];
  if (type === "agent_end" || type === "agent_settled") {
    const thinking = flushPendingThinking(state);
    state.seenToolCallIds?.clear();
    state.pendingIdlessToolName = null;
    return thinking ? [thinking, { kind: "agent-end" }] : [{ kind: "agent-end" }];
  }

  return [];
}

/**
 * Decide what a single pi event means for the Discord channel.
 *
 * `assistantDeltas` are accumulated and flushed at message end; tool calls and
 * tool results emit immediately so progress is visible while a command runs.
 */
export function renderEvent(
  event: any,
  state: RenderState,
): RenderAction {
  const actions = renderEvents(event, state);
  return actions.length > 0 ? actions[actions.length - 1]! : { kind: "none" };
}

/**
 * Text safe to put in a live-edited message: a message body may not exceed the
 * limit, and truncating mid-stream is better than a rejected edit.
 */
export function streamingView(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const tail = text.slice(-limit);
  log.debug("streaming view truncated", { length: text.length, limit });
  return `…${tail.slice(10)}`;
}

/**
 * Whether a user message is the echo of a prompt we just forwarded.
 *
 * Pulled out of the watcher loop because the old code deleted the marker inside
 * the loop, so with two watchers only the first saw the suppression and the
 * second got a duplicate (Qodo 8faf3fdd, 9306351e).
 */
export function shouldSuppressEcho(expected: string | undefined, actual: string): boolean {
  if (expected === undefined) return false;
  return expected.trim() === actual.trim();
}
