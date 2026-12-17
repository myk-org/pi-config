/**
 * Pure parsers for async agent output.log JSONL — no TUI deps (unit-testable).
 */

import {
  boundToolEndText,
  computeIncrementalDelta,
  formatAsyncRetryOrErrorEvent,
  toToolPartialCursor,
} from "../shared/pidash-transcript-reducer.js";
import type { ToolPartialCursor } from "../shared/types.js";

export { boundToolEndText, computeIncrementalDelta };

const MAX_TOOL_ARG_PREVIEW_CHARS = 120;
export const MAX_TOOL_END_CHARS = 1000;
const MAX_TRACKED_TOOL_CALLS = 64;

export type AsyncStreamChunkKind =
  | "text"
  | "thinking"
  | "tool_start"
  | "tool_update"
  | "tool_end"
  | "retry"
  | "error"
  | "agent_end";

export interface AsyncStreamChunk {
  kind: AsyncStreamChunkKind;
  /** Text payload for this event. Inline chunks append onto the current line unless `startNewLine` is true or `text` contains `\n`. */
  text: string;
  /** True when this chunk starts a new block/line rather than concatenating onto the current line. */
  startNewLine: boolean;
  /** Set on error chunks (`tool_end` with error, failed `auto_retry_end`, error/aborted `message_end`). */
  isError?: boolean;
}

export interface AsyncStreamParser {
  /** Parse a pre-parsed JSON event object into a stream chunk, updating stateful mode/dedup tracking. */
  parseEvent: (ev: unknown) => AsyncStreamChunk | null;
  /** Parse one raw JSONL line into a stream chunk, returning `null` for non-display or invalid lines. */
  parseLine: (raw: string) => AsyncStreamChunk | null;
  /** Reset stream mode and per-tool deduplication state (e.g. on log truncation/rewrite). */
  reset: () => void;
}

function collapseWhitespace(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Extract concatenated text from tool `content` blocks (array of `{ text }` / strings, or bare string). */
export function extractToolContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as { type?: unknown; text?: unknown };
    if (typeof rec.text === "string" && rec.text && (!rec.type || rec.type === "text")) {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

/** Build a concise single-line preview of meaningful arguments for `tool_execution_start`. */
export function formatToolStartArgs(_toolName: string, args: unknown): string {
  let obj: unknown = args;
  if (typeof obj === "string") {
    const rawStr = obj;
    try {
      obj = JSON.parse(rawStr);
    } catch {
      return collapseWhitespace(rawStr, MAX_TOOL_ARG_PREVIEW_CHARS);
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  const a = obj as Record<string, unknown>;

  if (typeof a.command === "string" && a.command.trim()) {
    return collapseWhitespace(a.command, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (typeof a.path === "string" && a.path.trim()) {
    if (typeof a.pattern === "string" && a.pattern.trim()) {
      return `${collapseWhitespace(a.pattern, 55)} in ${collapseWhitespace(a.path, 55)}`;
    }
    if (Array.isArray(a.edits)) {
      const count = a.edits.length;
      return `${collapseWhitespace(a.path, 90)} (${count} edit${count === 1 ? "" : "s"})`;
    }
    if (a.offset != null || a.limit != null) {
      const range: string[] = [];
      if (a.offset != null) range.push(`offset ${a.offset}`);
      if (a.limit != null) range.push(`limit ${a.limit}`);
      return `${collapseWhitespace(a.path, 90)} (${range.join(", ")})`;
    }
    return collapseWhitespace(a.path, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (typeof a.pattern === "string" && a.pattern.trim()) {
    return collapseWhitespace(a.pattern, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (typeof a.query === "string" && a.query.trim()) {
    return collapseWhitespace(a.query, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (Array.isArray(a.queries)) {
    const first = a.queries.find((q): q is string => typeof q === "string" && q.trim().length > 0);
    if (first) {
      const extra = a.queries.length > 1 ? ` (+${a.queries.length - 1})` : "";
      return `${collapseWhitespace(first, MAX_TOOL_ARG_PREVIEW_CHARS - extra.length)}${extra}`;
    }
  }

  if (typeof a.url === "string" && a.url.trim()) {
    return collapseWhitespace(a.url, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (Array.isArray(a.urls)) {
    const first = a.urls.find((u): u is string => typeof u === "string" && u.trim().length > 0);
    if (first) {
      const extra = a.urls.length > 1 ? ` (+${a.urls.length - 1})` : "";
      return `${collapseWhitespace(first, MAX_TOOL_ARG_PREVIEW_CHARS - extra.length)}${extra}`;
    }
  }

  if (typeof a.action === "string" && a.action.trim()) {
    const sub =
      (typeof a.name === "string" && a.name.trim()) ||
      (typeof a.key === "string" && a.key.trim()) ||
      (typeof a.id === "string" && a.id.trim()) ||
      (typeof a.target === "string" && a.target.trim()) ||
      "";
    const action = collapseWhitespace(a.action, 40);
    return sub ? `${action} ${collapseWhitespace(sub, 75)}` : action;
  }

  if (typeof a.target === "string" && a.target.trim()) {
    const target = collapseWhitespace(a.target, 55);
    if (typeof a.prompt === "string" && a.prompt.trim()) {
      return `${target} ${collapseWhitespace(a.prompt, 60)}`;
    }
    return target;
  }

  if (typeof a.asyncKill === "string" && a.asyncKill.trim()) {
    return `kill ${collapseWhitespace(a.asyncKill, 80)}`;
  }

  if (typeof a.name === "string" || typeof a.agent === "string") {
    const label =
      (typeof a.name === "string" && a.name.trim()) ||
      (typeof a.agent === "string" && a.agent.trim()) ||
      "";
    if (label) {
      const cleanLabel = collapseWhitespace(label, 45);
      if (typeof a.task === "string" && a.task.trim()) {
        return `${cleanLabel}: ${collapseWhitespace(a.task, 70)}`;
      }
      return cleanLabel;
    }
  }

  if (Array.isArray(a.tasks)) {
    const n = a.tasks.length;
    return `${n} parallel task${n === 1 ? "" : "s"}`;
  }

  if (Array.isArray(a.chain)) {
    const n = a.chain.length;
    return `${n} chain step${n === 1 ? "" : "s"}`;
  }

  if (typeof a.code === "string" && a.code.trim()) {
    const lines = a.code.split("\n").map((l) => l.trim()).filter(Boolean);
    const firstCodeLine = lines.find((l) => !l.startsWith("//")) ?? lines[0] ?? a.code;
    return collapseWhitespace(firstCodeLine, MAX_TOOL_ARG_PREVIEW_CHARS);
  }

  if (typeof a.taskId === "string" || typeof a.subject === "string") {
    const idPart = typeof a.taskId === "string" && a.taskId.trim() ? `#${a.taskId.trim()}` : "";
    const subjPart = typeof a.subject === "string" && a.subject.trim()
      ? collapseWhitespace(a.subject, 90)
      : "";
    return [idPart, subjPart].filter(Boolean).join(" ");
  }

  for (const [k, v] of Object.entries(a)) {
    if (typeof v === "string" && v.trim()) {
      if (k === "text" || k === "prompt" || k === "claim" || k === "message" || k === "id" || k === "file") {
        return collapseWhitespace(v, MAX_TOOL_ARG_PREVIEW_CHARS);
      }
      const prefix = `${k}=`;
      return `${prefix}${collapseWhitespace(v, Math.max(16, MAX_TOOL_ARG_PREVIEW_CHARS - prefix.length))}`;
    }
  }

  return "";
}

function formatToolEndPayload(ev: any): { text: string; isError: boolean } {
  const rawText = extractToolContentText(ev.result?.content);
  const fullOutputError =
    typeof ev.result?.details?.fullOutputError === "string"
      ? ev.result.details.fullOutputError.trim()
      : "";
  const combined = fullOutputError
    ? `${rawText}${rawText ? "\n" : ""}⚠️ Full output not saved: ${fullOutputError}`
    : rawText;
  const bounded = combined ? boundToolEndText(combined, MAX_TOOL_END_CHARS) : "";
  const isError = Boolean(ev.isError);
  const prefix = isError ? "✗" : "✓";
  return {
    text: bounded ? `${prefix} ${bounded}` : prefix,
    isError,
  };
}

/** Format a stream chunk as plain text suitable for string concatenation. */
export function formatStreamChunkText(chunk: AsyncStreamChunk, prevText = ""): string {
  const needsNewline = chunk.startNewLine && !prevText.endsWith("\n");
  return needsNewline ? `\n${chunk.text}` : chunk.text;
}

export interface AsyncStreamParserOptions {
  /** Include `thinking_delta` chunks (default false so killed/crashed LLM results stay focused on output). */
  includeThinking?: boolean;
  /** Include deduplicated `tool_execution_update` chunks (default false so killed/crashed LLM results stay focused on output). */
  includeToolUpdates?: boolean;
}

/**
 * Stateful JSONL stream parser for async/sync agent output streams.
 * Tracks inline vs block transitions (`text`, `thinking`, `tool_update`, tool/agent boundaries)
 * and deduplicates cumulative `tool_execution_update` progress snapshots per `toolCallId`.
 */
export function createAsyncStreamParser(opts?: AsyncStreamParserOptions): AsyncStreamParser {
  const includeThinking = opts?.includeThinking === true;
  const includeToolUpdates = opts?.includeToolUpdates === true;
  let mode: "idle" | "text" | "thinking" | "tool_update" | "block" = "idle";
  let activeToolCallId = "";
  const toolPartials = new Map<string, ToolPartialCursor>();

  const reset = () => {
    mode = "idle";
    activeToolCallId = "";
    toolPartials.clear();
  };

  const setToolPartial = (callKey: string, value: string) => {
    if (toolPartials.has(callKey)) {
      toolPartials.delete(callKey);
    } else if (toolPartials.size >= MAX_TRACKED_TOOL_CALLS) {
      const oldest = toolPartials.keys().next();
      if (!oldest.done) toolPartials.delete(oldest.value);
    }
    toolPartials.set(callKey, toToolPartialCursor(value));
  };

  const parseEvent = (candidate: unknown): AsyncStreamChunk | null => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const ev = candidate as any;

    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const ae = ev.assistantMessageEvent;
      if (ae.type === "text_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
        const startNewLine = mode !== "idle" && mode !== "text";
        mode = "text";
        return { kind: "text", text: ae.delta, startNewLine };
      }
      if (includeThinking && ae.type === "thinking_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
        if (mode === "thinking") {
          return { kind: "thinking", text: ae.delta, startNewLine: false };
        }
        const startNewLine = mode !== "idle";
        mode = "thinking";
        return { kind: "thinking", text: `💭 Thinking:\n${ae.delta}`, startNewLine };
      }
      return null;
    }

    if (ev.type === "tool_execution_start") {
      const callKey = typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : "__default__";
      toolPartials.delete(callKey);
      const name = ev.toolName || "tool";
      const preview = formatToolStartArgs(name, ev.args);
      const startNewLine = mode !== "idle";
      mode = "block";
      activeToolCallId = "";
      return {
        kind: "tool_start",
        text: `→ ${name}${preview ? ` ${preview}` : ""}`,
        startNewLine,
      };
    }

    if (includeToolUpdates && ev.type === "tool_execution_update") {
      const callKey = typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : "__default__";
      const current =
        extractToolContentText(ev.partialResult?.content) ||
        (typeof ev.partialResult === "string" ? ev.partialResult : "");
      if (!current) return null;
      const prev = toolPartials.get(callKey);
      const { delta, replaced } = computeIncrementalDelta(prev, current);
      setToolPartial(callKey, current);
      if (!delta) return null;
      const sameStream = mode === "tool_update" && activeToolCallId === callKey && !replaced;
      const startNewLine = mode !== "idle" && !sameStream;
      mode = "tool_update";
      activeToolCallId = callKey;
      return { kind: "tool_update", text: delta, startNewLine };
    }

    if (ev.type === "tool_execution_end") {
      const callKey = typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : "__default__";
      toolPartials.delete(callKey);
      activeToolCallId = "";
      const { text, isError } = formatToolEndPayload(ev);
      const startNewLine = mode !== "idle";
      mode = "block";
      return { kind: "tool_end", text, startNewLine, isError };
    }

    const retryOrError = formatAsyncRetryOrErrorEvent(ev, MAX_TOOL_END_CHARS);
    if (retryOrError) {
      const startNewLine = mode !== "idle";
      mode = "block";
      activeToolCallId = "";
      return {
        kind: retryOrError.kind,
        text: retryOrError.text,
        startNewLine,
        ...(retryOrError.kind === "error" ? { isError: true } : {}),
      };
    }

    if (ev.type === "agent_end") {
      const startNewLine = mode !== "idle";
      mode = "block";
      activeToolCallId = "";
      return { kind: "agent_end", text: "--- Agent finished ---", startNewLine };
    }

    return null;
  };

  const parseLine = (raw: string): AsyncStreamChunk | null => {
    try {
      return parseEvent(JSON.parse(raw));
    } catch {
      return null;
    }
  };

  return { parseEvent, parseLine, reset };
}

function formatParsedAsyncEvent(ev: any): string | null {
  if (ev.type === "message_update" && ev.assistantMessageEvent) {
    const ae = ev.assistantMessageEvent;
    if (ae.type === "text_delta" && typeof ae.delta === "string" && ae.delta.length > 0) return ae.delta;
    if (ae.type === "thinking_delta" && typeof ae.delta === "string" && ae.delta.length > 0) return ae.delta;
    return null;
  }
  if (ev.type === "tool_execution_start") {
    const name = ev.toolName || "tool";
    const preview = formatToolStartArgs(name, ev.args);
    return `\n→ ${name}${preview ? ` ${preview}` : ""}`;
  }
  if (ev.type === "tool_execution_update") {
    const partial =
      extractToolContentText(ev.partialResult?.content) ||
      (typeof ev.partialResult === "string" ? ev.partialResult : "");
    return partial ? `\n${partial}` : null;
  }
  if (ev.type === "tool_execution_end") {
    const { text } = formatToolEndPayload(ev);
    return `\n${text}`;
  }
  const retryOrError = formatAsyncRetryOrErrorEvent(ev, MAX_TOOL_END_CHARS);
  if (retryOrError) return `\n${retryOrError.text}`;
  if (ev.type === "agent_end") return "\n--- Agent finished ---";
  return null;
}

/** Parse one JSONL event line from async output.log into display text. */
export function parseAsyncOutputLine(raw: string): string | null {
  try {
    const ev = JSON.parse(raw);
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;
    return formatParsedAsyncEvent(ev);
  } catch {
    return null;
  }
}

export interface ExtractAsyncFallbackOptions {
  /** When true, extract only assistant `text_delta` streams (omits thinking, tool/agent annotations, and plain-text lines). */
  textOnly?: boolean;
}

/**
 * Extract readable fallback output from raw JSONL stdout tail when no `message_end`
 * text block was captured.
 * - Preserves plain-text non-JSON lines (e.g. crash/stack-trace output) alongside parsed events.
 * - Returns `""` when valid JSONL events parsed but produced no readable text (never leaks raw JSON envelopes).
 * - Falls back to raw `stdoutTail.slice(-maxChars)` only when no JSONL events parsed at all.
 */
export function extractAsyncFallbackOutput(
  stdoutTail: string,
  maxChars = 2000,
  opts?: ExtractAsyncFallbackOptions,
): string {
  if (!stdoutTail) return "";
  const textOnly = opts?.textOnly === true;
  const parser = textOnly ? null : createAsyncStreamParser();
  let extracted = "";
  let parsedAnyJson = false;

  for (const line of stdoutTail.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsedObj: any = null;
    try {
      const candidate = JSON.parse(trimmed);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedObj = candidate;
      }
    } catch {
      /* not valid JSON */
    }

    if (parsedObj !== null) {
      parsedAnyJson = true;
      if (textOnly) {
        if (
          parsedObj.type === "message_update" &&
          parsedObj.assistantMessageEvent?.type === "text_delta" &&
          typeof parsedObj.assistantMessageEvent.delta === "string" &&
          parsedObj.assistantMessageEvent.delta.length > 0
        ) {
          extracted += parsedObj.assistantMessageEvent.delta;
        }
      } else {
        const chunk = parser!.parseEvent(parsedObj);
        if (chunk !== null) extracted += formatStreamChunkText(chunk, extracted);
      }
    } else if (!textOnly && !trimmed.startsWith("{")) {
      // Preserve plain-text error/crash lines alongside any extracted JSONL events.
      extracted += (extracted ? "\n" : "") + trimmed;
    }
  }

  const readable = extracted.trim();
  if (readable) {
    return readable.length > maxChars ? readable.slice(-maxChars) : readable;
  }
  if (parsedAnyJson) return "";
  return stdoutTail.slice(-maxChars);
}
