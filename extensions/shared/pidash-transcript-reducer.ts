/**
 * Pure, browser-safe transcript reducer shared between the pidash daemon
 * (`scripts/pidash-session-state.ts`) and browser UI (`useMessageHandler.ts`).
 *
 * Single source of truth for folding Pi session events into `ChatMessage` entries
 * and live streaming refs so live streams and `session_snapshot` reconnects
 * never drift.
 */

import type {
  AsyncAgentStreamSnapshot,
  ChatMessage,
  CompactCustomSummary,
  CompactCustomType,
  MessageRole,
  PendingUiRequestPayload,
  SessionCommandInfo,
  TokenUsage,
  ToolPartialCursor,
} from "./types.ts";

export const ASYNC_AGENT_TEXT_MAX = 32_768;
const TRUNCATED_PREFIX = "...(truncated)\n";

export interface TranscriptRefs {
  think: { id: string; text: string; startTs: number };
  assist: { id: string; text: string };
  tool: { id: string; name: string; startTs: number; callId: string };
  asyncMsgs: Map<string, { msgId: string; text: string }>;
  lastUserText: string;
  /** Local prompts already rendered by the browser awaiting Pi's echoed user message_start. */
  pendingLocalUserTexts?: string[];
}

export interface TranscriptAddOptions {
  timestamp?: number;
  /** Keep active in-flight messages protected from bounded history trimming. */
  protect?: boolean;
  explicitId?: string;
}

export interface TranscriptSink {
  add(
    role: ChatMessage["role"],
    text: string,
    className?: string,
    meta?: ChatMessage["meta"],
    options?: TranscriptAddOptions,
  ): string;
  patch(id: string, fn: (msg: ChatMessage) => ChatMessage): void;
  findLast(pred: (msg: ChatMessage) => boolean): ChatMessage | undefined;
  dismissAsk(askId: string): void;
  nextId(): string;
}

export interface TranscriptHooks {
  onStreamingChange?: (streaming: boolean, ev: any) => void;
  onQueuedIncrement?: () => void;
  onQueuedReset?: () => void;
  onStreamingBehavior?: (behavior: string | null) => void;
  onModel?: (model: string) => void;
  onTokens?: (tokens: TokenUsage) => void;
  onCommandsList?: (commands: SessionCommandInfo[]) => void;
  onFlushLiveDeltas?: () => void;
  /** Return true when delta patching is deferred (e.g. browser rAF coalescing). */
  onScheduleDelta?: (kind: "think" | "assist") => boolean;
  shouldSkipUiRequest?: (ev: any) => boolean;
  sessionId?: () => string | undefined;
}

/**
 * Trim trailing whitespace and blank lines from user/assistant display text
 * while preserving leading indentation and all internal newlines.
 */
export function trimMessageDisplayText(text: string): string {
  return text.trimEnd();
}

export function textFromMessage(msg: any): string {
  if (typeof msg?.content === "string") return trimMessageDisplayText(msg.content);
  if (!Array.isArray(msg?.content)) return "";
  return trimMessageDisplayText(
    msg.content
      .filter((c: any) => c?.type === "text")
      .map((c: any) => c.text ?? "")
      .join("\n"),
  );
}

/**
 * Extract full displayable text from a tool result or partialResult `content` field.
 * Joins ALL `text` blocks across `content[0..N]` and emits `[image: <mimeType>]`
 * markers for image blocks so multi-part outputs (e.g. codemode) never lose data.
 */
export function extractToolContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown; mimeType?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      if (b.text.length > 0) parts.push(b.text);
    } else if (b.type === "image") {
      const mime = typeof b.mimeType === "string" && b.mimeType.trim() ? b.mimeType.trim() : "unknown";
      parts.push(`[image: ${mime}]`);
    }
  }
  return parts.join("\n");
}

function safeFormatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function omitNonNullish(
  obj: Record<string, unknown>,
  exclude: readonly string[],
): Record<string, unknown> | null {
  const skip = new Set(exclude);
  const rest: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(obj)) {
    if (skip.has(k) || v === undefined || v === null) continue;
    rest[k] = v;
    hasKeys = true;
  }
  return hasKeys ? rest : null;
}

function formatSubagentSteps(items: unknown[]): string[] {
  return items.map((item, idx) => {
    if (!item || typeof item !== "object") return `[${idx + 1}] ${String(item)}`;
    const step = item as Record<string, unknown>;
    const agent = typeof step.agent === "string" && step.agent ? step.agent : "agent";
    const who = typeof step.name === "string" && step.name ? `${agent} (${step.name})` : agent;
    const meta = omitNonNullish(step, ["agent", "name", "task"]);
    const lines = [`[${idx + 1}] ${who}`];
    if (typeof step.task === "string" && step.task) lines.push(step.task);
    if (meta) lines.push(safeFormatJson(meta));
    return lines.join("\n");
  });
}

/** Concise 1-line preview for collapsed tool/collapsible rows without dropping full expanded text. */
export function formatToolCallSummary(text: string, maxLen = 120): string {
  if (!text) return "";
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return trimmed.replace(/\s+/g, " ").slice(0, maxLen);
  }
  const firstNonEmpty = text.split("\n").find((line) => line.trim().length > 0) ?? "";
  return firstNonEmpty.trim().slice(0, maxLen);
}

// ── Compact Custom Message Summaries (#1546 — TUI parity with #1454) ────────

const COMPACT_SUMMARY_MAX_CHARS = 120;
const KILL_ORIGIN_LABELS: Record<string, string> = {
  user: "Killed by user",
  orchestrator: "Killed by orchestrator",
  "task-system": "Killed by task system",
};
const BUNDLE_SEPARATOR_LINE_RE = /^---\s*Message\s+\d+\s+of\s+\d+(?:\s+\[[^\]]*\])?\s*---\s*$/gm;
const ORIGIN_MARKER_FULL_RE = /\[from USER \(a human\), via[^\]]{0,120}\]/gi;
const ORIGIN_MARKER_HUMAN_RE = /\bfrom user\s*\(a human\)|^\s*\(a human\)\s*$/gi;
const ORIGIN_MARKER_FROM_USER_RE = /\bfrom USER\b/g;
const ORIGIN_MARKER_LEADING_RE = /^\s*\[from\s+/i;

function stripAnsiAndControl(value: string): string {
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function stripOriginMarker(text: string): string {
  return text
    .replace(ORIGIN_MARKER_FULL_RE, " ")
    .replace(ORIGIN_MARKER_HUMAN_RE, " ")
    .replace(ORIGIN_MARKER_FROM_USER_RE, " ")
    .replace(ORIGIN_MARKER_LEADING_RE, " ");
}

function sanitizeComsName(name: string): string {
  return stripOriginMarker(name)
    .replace(/[\x00-\x1f\x7f-\x9f\[\]]/g, "")
    .trim()
    .replace(/\s+/g, "-") || "?";
}

function extractCompactSummaryLine(text: string, maxChars = COMPACT_SUMMARY_MAX_CHARS): string {
  if (!text) return "";
  const cleaned = stripAnsiAndControl(text);
  for (const rawLine of cleaned.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^```/.test(line) || /^[-*_=`]{3,}$/.test(line) || /^[\[\]{},]+$/.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!line) continue;
    if (maxChars > 0 && line.length > maxChars) {
      return `${line.slice(0, Math.max(1, maxChars - 1))}…`;
    }
    return line;
  }
  return "";
}

function formatCompactDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 1000) return `${Math.round(safeMs)}ms`;
  if (safeMs < 60_000) return `${(safeMs / 1000).toFixed(1)}s`;
  const m = Math.floor(safeMs / 60_000);
  const s = Math.floor((safeMs % 60_000) / 1000);
  return `${m}m${s}s`;
}

function parseLegacyAsyncResultFallback(body: string): {
  displayName: string;
  status: "complete" | "failed";
  durationStr: string;
  summaryLine: string;
  late: boolean;
  warning?: string;
} {
  const headerMatch = body.match(/^## Async Agent Result:\s*(.+?)\s+(✅ completed|❌ failed)/m);
  const displayName = headerMatch?.[1]?.trim() || "async-agent";
  const status: "complete" | "failed" = headerMatch?.[2]?.startsWith("❌") ? "failed" : "complete";
  const durMatch = body.match(/^Duration:\s*(.+)$/m);
  const durationStr = durMatch?.[1]?.trim() || "";
  const late = /_\(late result/m.test(body);
  const warnings: string[] = [];
  if (/⚠️ Failed to auto-complete task/.test(body)) warnings.push("task auto-complete failed");
  if (/⚠️ Reviewer .+ produced its result AFTER the delivery timeout/.test(body)) warnings.push("late reviewer unapplied");
  const stripped = body
    .replace(/^## Async Agent Result:[^\n]*\n*/m, "")
    .replace(/^_\(late result[^\n]*\n*/m, "")
    .replace(/^Task:[^\n]*\n*/m, "")
    .replace(/^Duration:[^\n]*\n*/m, "");
  const summaryLine = extractCompactSummaryLine(stripped) || (status === "complete" ? "completed" : "failed");
  return { displayName, status, durationStr, summaryLine, late, warning: warnings.join("; ") || undefined };
}

/**
 * Build structured 1-line summary metadata for `async-agent-result` and `coms-*`
 * displayable custom messages while leaving the full untruncated `body` intact.
 * Returns `undefined` for all other custom message types.
 */
export function buildCompactCustomSummary(
  customType: unknown,
  body: string,
  details?: unknown,
): CompactCustomSummary | undefined {
  if (typeof customType !== "string") return undefined;
  const d = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;

  switch (customType as CompactCustomType) {
    case "async-agent-result": {
      const structuredStatus = d?.status === "complete" || d?.status === "failed" ? d.status : undefined;
      const hasPrimary = typeof d?.displayName === "string" && d.displayName.length > 0 && structuredStatus !== undefined;
      const needFallback = !hasPrimary
        || !(typeof d?.durationMs === "number" && Number.isFinite(d.durationMs))
        || !(typeof d?.summaryLine === "string" && d.summaryLine.trim().length > 0);
      const fallback = needFallback ? parseLegacyAsyncResultFallback(body) : null;
      const rawName = (typeof d?.displayName === "string" && d.displayName)
        || (typeof d?.agent === "string" && d.agent)
        || fallback?.displayName
        || "async-agent";
      const displayName = stripAnsiAndControl(rawName).replace(/[\r\n]+/g, " ").trim() || "async-agent";
      const status: "complete" | "failed" = structuredStatus ?? fallback?.status ?? "complete";
      const durationStr = typeof d?.durationMs === "number" && Number.isFinite(d.durationMs)
        ? formatCompactDuration(d.durationMs)
        : (fallback?.durationStr || "");
      const killLabel = typeof d?.killOrigin === "string" && Object.prototype.hasOwnProperty.call(KILL_ORIGIN_LABELS, d.killOrigin)
        ? KILL_ORIGIN_LABELS[d.killOrigin]
        : "";
      const summary = typeof d?.summaryLine === "string" && d.summaryLine.trim().length > 0
        ? extractCompactSummaryLine(d.summaryLine)
        : (killLabel || fallback?.summaryLine || (status === "complete" ? "completed" : "failed"));
      const isLate = typeof d?.late === "boolean"
        ? d.late
        : (!hasPrimary && fallback?.late === true);
      const warningText = typeof d?.warning === "string" && d.warning.trim().length > 0
        ? extractCompactSummaryLine(d.warning, 60)
        : (!hasPrimary && d?.warning === undefined && fallback?.warning ? fallback.warning : "");
      const badgeParts: string[] = [];
      if (warningText) badgeParts.push(warningText);
      if (isLate && !warningText.toLowerCase().includes("late")) badgeParts.push("late");
      const ok = status === "complete";
      return {
        customType: "async-agent-result",
        icon: ok ? "✓" : "✗",
        tone: ok ? "success" : "error",
        label: displayName,
        ...(durationStr ? { metaText: `(${durationStr})` } : {}),
        ...(badgeParts.length > 0 ? { badge: `⚠ ${badgeParts.join("; ")}` } : {}),
        separator: " — ",
        summary,
      };
    }

    case "coms-inbound": {
      const parsedSender = body.match(/^\[from (?:USER \(a human\), via )?([^\s@\]]+)/)?.[1];
      const sender = sanitizeComsName(
        (typeof d?.sender === "string" && d.sender) || parsedSender || "peer",
      );
      const isUser = d?.origin === "user";
      const summaryIsUser = isUser || d?.summaryOrigin === "user";
      const isMixedUserFirst = !isUser && d?.summaryOrigin === "user";
      const strippedBody = body
        .replace(/^\[from [^\]]+\]\s*/, "")
        .replace(/^\[BUNDLED:[^\]]*\]\s*/m, "")
        .replace(BUNDLE_SEPARATOR_LINE_RE, "")
        .replace(/^\[from [^\]]+\]\s*/gm, "")
        .replace(/\n\nReply to me via coms_send\([^)]*\)/g, "");
      let summary = typeof d?.summaryLine === "string" && d.summaryLine.trim().length > 0
        ? extractCompactSummaryLine(summaryIsUser ? d.summaryLine : stripOriginMarker(d.summaryLine))
        : extractCompactSummaryLine(summaryIsUser ? strippedBody : stripOriginMarker(strippedBody));
      const bundledCount = Array.isArray(d?.bundled_msg_ids) ? d.bundled_msg_ids.length : 0;
      if (bundledCount > 1 && !summary.startsWith(`(${bundledCount} msgs`)) {
        const badge = isMixedUserFirst ? `(${bundledCount} msgs, USER)` : `(${bundledCount} msgs)`;
        summary = summary ? `${badge} ${summary}` : badge;
      } else if (bundledCount <= 1 && isMixedUserFirst && !summary.startsWith("(USER)")) {
        summary = summary ? `(USER) ${summary}` : "(USER)";
      }
      const tags: string[] = [];
      if (isUser) tags.push("USER");
      if (d?.steer === true) tags.push("steer");
      return {
        customType: "coms-inbound",
        icon: "📡 ←",
        tone: "accent",
        label: sender,
        ...(tags.length > 0 ? { badge: `(${tags.join(", ")})` } : {}),
        separator: ": ",
        ...(summary ? { summary } : {}),
      };
    }

    case "coms-response": {
      const queued = Array.isArray(d?.queuedMsgIds)
        ? d.queuedMsgIds
        : (Array.isArray(d?.queued_msg_ids) ? d.queued_msg_ids : []);
      const rawSender = (typeof d?.sender === "string" && d.sender)
        || (typeof d?.target_name === "string" && d.target_name)
        || body.match(/^\[coms-response from ([^\]\r\n]+?)(?:\s+\(error\))?\]/)?.[1]?.trim()
        || body.match(/^\[from (?:USER \(a human\), via )?([^\s@\]]+)/)?.[1]
        || "peer";
      const sender = sanitizeComsName(rawSender);
      const isError = typeof d?.error === "string" && d.error.trim().length > 0;
      const summary = typeof d?.summaryLine === "string" && d.summaryLine.trim().length > 0
        ? extractCompactSummaryLine(d.summaryLine)
        : extractCompactSummaryLine(body.replace(/^\[coms-response from [^\]]+\](?:\r?\n)?/, ""));
      return {
        customType: "coms-response",
        icon: "📡 ←",
        tone: isError ? "error" : "success",
        label: sender,
        ...(queued.length > 0 ? { badge: `(+${queued.length})` } : {}),
        separator: ": ",
        ...(summary ? { summary } : {}),
      };
    }

    case "coms-peer-joined": {
      const rawPeer = (typeof d?.peer === "string" && d.peer)
        || body.match(/Peer joined:\s*([^\s(\[]+)/)?.[1]
        || "peer";
      return {
        customType: "coms-peer-joined",
        icon: "📡 +",
        tone: "success",
        label: sanitizeComsName(rawPeer),
        metaText: "joined",
      };
    }

    case "coms-peer-left": {
      const rawPeer = (typeof d?.peer === "string" && d.peer)
        || body.match(/Peer left:\s*([^\s\[]+)/)?.[1]
        || "peer";
      return {
        customType: "coms-peer-left",
        icon: "📡 -",
        tone: "muted",
        label: sanitizeComsName(rawPeer),
        metaText: "left",
      };
    }

    default:
      return undefined;
  }
}

/** Flatten compact summary metadata into searchable text so search matches header fields as well as full body. */
export function formatCompactCustomSearchText(compact?: CompactCustomSummary): string {
  if (!compact) return "";
  return [compact.icon, compact.label, compact.metaText, compact.badge, compact.summary]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
}

/**
 * Format full, lossless tool call arguments for every tool.
 * First line stays concise for collapsed row previews while expanded CALL boxes
 * preserve 100% of arguments without truncation.
 */
export function formatToolCallDetail(toolName: string, args: unknown): string {
  if (args === undefined || args === null) return "";
  let parsedArgs: unknown = args;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedArgs = parsed;
      } else {
        return args;
      }
    } catch {
      return args;
    }
  }
  if (typeof parsedArgs !== "object") return String(parsedArgs);
  if (Array.isArray(parsedArgs)) return safeFormatJson(parsedArgs);

  const a = parsedArgs as Record<string, unknown>;
  if (Object.keys(a).length === 0) return "";

  const normalized = (toolName || "").trim().toLowerCase();

  if ((normalized === "bash" || normalized === "shell" || normalized === "background_command") && typeof a.command === "string") {
    const extra = omitNonNullish(a, ["command"]);
    return extra ? `${a.command}\n\n${safeFormatJson(extra)}` : a.command;
  }

  if (normalized === "codemode" && typeof a.code === "string") {
    const extra = omitNonNullish(a, ["code"]);
    return extra ? `${a.code}\n\n${safeFormatJson(extra)}` : a.code;
  }

  if (normalized === "read" && typeof a.path === "string") {
    const range: string[] = [];
    if (a.offset !== undefined && a.offset !== null) range.push(`offset: ${a.offset}`);
    if (a.limit !== undefined && a.limit !== null) range.push(`limit: ${a.limit}`);
    const header = range.length > 0 ? `${a.path} (${range.join(", ")})` : a.path;
    const extra = omitNonNullish(a, ["path", "offset", "limit"]);
    return extra ? `${header}\n\n${safeFormatJson(extra)}` : header;
  }

  if (normalized === "write" && typeof a.path === "string") {
    const sections = [a.path];
    if (typeof a.content === "string" && a.content.length > 0) sections.push(a.content);
    const extra = omitNonNullish(a, ["path", "content"]);
    if (extra) sections.push(safeFormatJson(extra));
    return sections.join("\n\n");
  }

  if (normalized === "edit" && typeof a.path === "string") {
    if (Array.isArray(a.edits)) {
      const header = `${a.path} (${a.edits.length} edit${a.edits.length === 1 ? "" : "s"})`;
      const formattedEdits = a.edits.map((ed, idx) => {
        if (ed && typeof ed === "object" && !Array.isArray(ed)) {
          const rec = ed as Record<string, unknown>;
          if (typeof rec.oldText === "string" && typeof rec.newText === "string") {
            const edExtra = omitNonNullish(rec, ["oldText", "newText"]);
            const block = `--- edit ${idx + 1} (old) ---\n${rec.oldText}\n+++ edit ${idx + 1} (new) +++\n${rec.newText}`;
            return edExtra ? `${block}\n${safeFormatJson(edExtra)}` : block;
          }
        }
        return `[edit ${idx + 1}]\n${safeFormatJson(ed)}`;
      });
      const extra = omitNonNullish(a, ["path", "edits"]);
      const sections = [header, ...formattedEdits];
      if (extra) sections.push(safeFormatJson(extra));
      return sections.join("\n\n");
    }
    if (typeof a.oldText === "string" || typeof a.newText === "string") {
      const sections = [
        a.path,
        `--- old ---\n${typeof a.oldText === "string" ? a.oldText : ""}\n+++ new +++\n${typeof a.newText === "string" ? a.newText : ""}`,
      ];
      const extra = omitNonNullish(a, ["path", "oldText", "newText"]);
      if (extra) sections.push(safeFormatJson(extra));
      return sections.join("\n\n");
    }
  }

  if (normalized === "subagent") {
    if (typeof a.asyncKill === "string" && a.asyncKill) {
      const extra = omitNonNullish(a, ["asyncKill"]);
      return extra ? `kill: ${a.asyncKill}\n\n${safeFormatJson(extra)}` : `kill: ${a.asyncKill}`;
    }
    if (typeof a.task === "string") {
      const extra = omitNonNullish(a, ["task"]);
      return extra ? `${a.task}\n\n${safeFormatJson(extra)}` : a.task;
    }
    if (Array.isArray(a.tasks)) {
      const header = `${a.tasks.length} parallel task${a.tasks.length === 1 ? "" : "s"}`;
      const extra = omitNonNullish(a, ["tasks"]);
      const sections = [header, ...formatSubagentSteps(a.tasks)];
      if (extra) sections.push(safeFormatJson(extra));
      return sections.join("\n\n");
    }
    if (Array.isArray(a.chain)) {
      const header = `${a.chain.length} chain step${a.chain.length === 1 ? "" : "s"}`;
      const extra = omitNonNullish(a, ["chain"]);
      const sections = [header, ...formatSubagentSteps(a.chain)];
      if (extra) sections.push(safeFormatJson(extra));
      return sections.join("\n\n");
    }
  }

  if (typeof a.command === "string") {
    const extra = omitNonNullish(a, ["command"]);
    return extra ? `${a.command}\n\n${safeFormatJson(extra)}` : a.command;
  }

  return safeFormatJson(a);
}

function appendFullOutputErrorNotice(text: string, details: any): string {
  const fullOutputError =
    typeof details?.fullOutputError === "string" ? details.fullOutputError.trim() : "";
  if (!fullOutputError) return text;
  return `${text}${text ? "\n" : ""}⚠️ Full output not saved: ${fullOutputError}`;
}

const ASYNC_TOOL_END_MAX_CHARS = 1000;
const ASYNC_TRACKED_TOOL_CALLS_MAX = 64;
export const ASYNC_TOOL_PARTIAL_TAIL_MAX = 1024;
const ASYNC_STREAM_SNAPSHOT_PARTIALS_MAX = 16;

interface AsyncAgentStreamState {
  mode: "idle" | "text" | "thinking" | "tool_update" | "block";
  activeToolCallId: string;
  toolPartials: Map<string, ToolPartialCursor>;
}

const asyncAgentStreamStates = new WeakMap<object, AsyncAgentStreamState>();

const ASYNC_STREAM_MODES = new Set<AsyncAgentStreamState["mode"]>([
  "idle",
  "text",
  "thinking",
  "tool_update",
  "block",
]);

/** Build a bounded tail cursor from a cumulative `tool_execution_update` payload. */
export function toToolPartialCursor(current: string): ToolPartialCursor {
  return {
    len: current.length,
    tail: current.length > ASYNC_TOOL_PARTIAL_TAIL_MAX
      ? current.slice(-ASYNC_TOOL_PARTIAL_TAIL_MAX)
      : current,
  };
}

function getAsyncStreamState(tracked: object): AsyncAgentStreamState {
  let state = asyncAgentStreamStates.get(tracked);
  if (!state) {
    state = { mode: "idle", activeToolCallId: "", toolPartials: new Map() };
    asyncAgentStreamStates.set(tracked, state);
  }
  return state;
}

/** Serialize bounded per-tool async stream state for session_snapshot and daemon reconciliation. */
export function snapshotAsyncAgentStreamState(tracked: object): AsyncAgentStreamSnapshot | undefined {
  const st = asyncAgentStreamStates.get(tracked);
  if (!st || (st.mode === "idle" && st.toolPartials.size === 0)) return undefined;
  const entries = Array.from(st.toolPartials.entries()).slice(-ASYNC_STREAM_SNAPSHOT_PARTIALS_MAX);
  const toolPartials: Record<string, ToolPartialCursor> = {};
  for (const [k, cursor] of entries) {
    const tail = cursor.tail.length > ASYNC_TOOL_PARTIAL_TAIL_MAX
      ? cursor.tail.slice(-ASYNC_TOOL_PARTIAL_TAIL_MAX)
      : cursor.tail;
    toolPartials[k] = {
      len: Math.max(tail.length, cursor.len),
      tail,
    };
  }
  return {
    mode: st.mode,
    activeToolCallId: st.activeToolCallId,
    toolPartials,
  };
}

/** Restore bounded per-tool async stream state onto a hydrated or reconciled tracked object. */
export function restoreAsyncAgentStreamState(
  tracked: object,
  snapshot: AsyncAgentStreamSnapshot | undefined,
): void {
  if (!snapshot || typeof snapshot !== "object") return;
  const mode = ASYNC_STREAM_MODES.has(snapshot.mode) ? snapshot.mode : "idle";
  const activeToolCallId = typeof snapshot.activeToolCallId === "string" ? snapshot.activeToolCallId : "";
  const toolPartials = new Map<string, ToolPartialCursor>();
  if (snapshot.toolPartials && typeof snapshot.toolPartials === "object") {
    for (const [k, raw] of Object.entries(snapshot.toolPartials)) {
      if (toolPartials.size >= ASYNC_STREAM_SNAPSHOT_PARTIALS_MAX) break;
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as { len?: unknown; tail?: unknown };
      if (typeof rec.tail !== "string") continue;
      const tail = rec.tail.length > ASYNC_TOOL_PARTIAL_TAIL_MAX
        ? rec.tail.slice(-ASYNC_TOOL_PARTIAL_TAIL_MAX)
        : rec.tail;
      const len = typeof rec.len === "number" && Number.isInteger(rec.len) && rec.len >= tail.length
        ? rec.len
        : tail.length;
      toolPartials.set(k, { len, tail });
    }
  }
  asyncAgentStreamStates.set(tracked, { mode, activeToolCallId, toolPartials });
}

/** Bound tool output while preserving both opening context and final error/summary lines. */
export function boundToolEndText(text: string, maxChars = ASYNC_TOOL_END_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return text.slice(0, maxChars);
  const estMarker = `\n… (${text.length} chars omitted) …\n`;
  const budget = Math.max(0, maxChars - estMarker.length);
  const headLen = Math.floor(budget / 2);
  const tailLen = budget - headLen;
  const omitted = Math.max(1, text.length - headLen - tailLen);
  const marker = `\n… (${omitted} chars omitted) …\n`;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

const MIN_INLINE_OVERLAP = 8;

/**
 * Compute only the newly appended suffix between consecutive `tool_execution_update`
 * payloads. Handles cumulative full-buffer snapshots, identical repeats, rolling tail
 * buffers of any overlap length (suffix/prefix overlap), and disjoint replacements.
 */
export function computeIncrementalDelta(
  prev: string | ToolPartialCursor | undefined,
  current: string,
): { delta: string; replaced: boolean } {
  if (!current) return { delta: "", replaced: false };
  if (!prev) return { delta: current, replaced: false };
  const prevLen = typeof prev === "string" ? prev.length : prev.len;
  const prevTail = typeof prev === "string" ? prev : prev.tail;
  if (!prevTail) return { delta: current, replaced: false };

  // Fast exact cumulative check (handles both identical repeats and cumulative growth,
  // including repetitive text, using only a bounded tail + prior length).
  if (current.length >= prevLen && prevLen >= prevTail.length) {
    const tailStart = prevLen - prevTail.length;
    if (current.slice(tailStart, prevLen) === prevTail) {
      return { delta: current.slice(prevLen), replaced: false };
    }
  }

  // Fast path for long rolling-tail buffers sharing >= 64 chars.
  if (prevTail.length >= 64) {
    const anchor = prevTail.slice(-64);
    const idx = current.lastIndexOf(anchor);
    if (idx >= 0) {
      const overlapLen = idx + anchor.length;
      const matches = overlapLen >= prevTail.length
        ? current.slice(overlapLen - prevTail.length, overlapLen) === prevTail
        : prevTail.endsWith(current.slice(0, overlapLen));
      if (matches) {
        return { delta: current.slice(overlapLen), replaced: false };
      }
    }
  }

  // Fallback for shorter overlaps (< 64 chars) on both short and long previous buffers.
  // Require either a line boundary or >= MIN_INLINE_OVERLAP chars to avoid false 1-char matches.
  const maxShort = Math.min(63, prevTail.length, current.length);
  for (let k = maxShort; k >= 1; k--) {
    const candidate = current.slice(0, k);
    if ((k >= MIN_INLINE_OVERLAP || candidate.endsWith("\n")) && prevTail.endsWith(candidate)) {
      return { delta: current.slice(k), replaced: false };
    }
  }

  return { delta: current, replaced: true };
}

function collapseAsyncEventText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Format `auto_retry_start`, failed `auto_retry_end`, and error/aborted assistant `message_end`
 * events into a concise display line shared by `/async`, fallback output extraction, and PiDash.
 * Returns `null` for successful `auto_retry_end`, non-error `message_end`, and all other events.
 */
export function formatAsyncRetryOrErrorEvent(
  ev: any,
  maxChars = ASYNC_TOOL_END_MAX_CHARS,
): { kind: "retry" | "error"; text: string } | null {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;

  if (ev.type === "auto_retry_start") {
    const attempt = typeof ev.attempt === "number" && Number.isFinite(ev.attempt) ? ev.attempt : undefined;
    const maxAttempts = typeof ev.maxAttempts === "number" && Number.isFinite(ev.maxAttempts) ? ev.maxAttempts : undefined;
    const progress =
      attempt != null && maxAttempts != null
        ? ` ${attempt}/${maxAttempts}`
        : attempt != null
          ? ` ${attempt}`
          : "";
    const reason =
      typeof ev.errorMessage === "string" && ev.errorMessage.trim()
        ? collapseAsyncEventText(ev.errorMessage, maxChars)
        : "";
    return {
      kind: "retry",
      text: reason ? `⟳ Retry${progress}: ${reason}` : `⟳ Retry${progress}`,
    };
  }

  if (ev.type === "auto_retry_end") {
    if (ev.success !== false) return null;
    const attempt =
      typeof ev.attempt === "number" && Number.isFinite(ev.attempt) && ev.attempt > 0
        ? ev.attempt
        : undefined;
    const attemptsLabel = attempt != null ? ` after ${attempt} attempt${attempt === 1 ? "" : "s"}` : "";
    const finalError =
      typeof ev.finalError === "string" && ev.finalError.trim()
        ? collapseAsyncEventText(ev.finalError, maxChars)
        : "";
    return {
      kind: "error",
      text: finalError ? `✗ Retry failed${attemptsLabel}: ${finalError}` : `✗ Retry failed${attemptsLabel}`,
    };
  }

  if (ev.type === "message_end") {
    const msg = ev.message;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") return null;
    const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
    const errorMessage =
      typeof msg.errorMessage === "string" && msg.errorMessage.trim()
        ? collapseAsyncEventText(msg.errorMessage, maxChars)
        : "";
    if (stopReason === "error") {
      return {
        kind: "error",
        text: `✗ Error: ${errorMessage || "Unknown provider error"}`,
      };
    }
    if (stopReason === "aborted") {
      return {
        kind: "error",
        text: errorMessage ? `✗ Aborted: ${errorMessage}` : "✗ Aborted",
      };
    }
  }

  return null;
}

/**
 * Append one inner `async_agent_event` payload onto an accumulated text buffer.
 * Shared by both the transcript reducer and the daemon's `asyncAgents` registry
 * so progress arriving during a Pi reconnect is preserved verbatim.
 */
export function appendAsyncAgentEventText(
  tracked: { text: string },
  inner: any,
  maxChars = ASYNC_AGENT_TEXT_MAX,
): boolean {
  if (!inner || typeof inner !== "object") return false;
  const st = getAsyncStreamState(tracked);
  let changed = false;

  if (inner.type === "message_update" && inner.assistantMessageEvent) {
    const ae = inner.assistantMessageEvent;
    if (ae.type === "text_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
      if (
        (st.mode === "thinking" || st.mode === "tool_update" || st.mode === "block") &&
        tracked.text &&
        !tracked.text.endsWith("\n") &&
        !ae.delta.startsWith("\n")
      ) {
        tracked.text += `\n${ae.delta}`;
      } else {
        tracked.text += ae.delta;
      }
      st.mode = "text";
      changed = true;
    } else if (ae.type === "thinking_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
      if (st.mode === "thinking") {
        tracked.text += ae.delta;
      } else {
        const prefix = tracked.text ? (tracked.text.endsWith("\n") ? "" : "\n") : "";
        tracked.text += `${prefix}💭 Thinking:\n${ae.delta}`;
        st.mode = "thinking";
      }
      changed = true;
    }
  }

  if (inner.type === "tool_execution_start") {
    const callKey = typeof inner.toolCallId === "string" && inner.toolCallId ? inner.toolCallId : "__default__";
    st.toolPartials.delete(callKey);
    st.mode = "block";
    st.activeToolCallId = "";
    const name = inner.toolName || "tool";
    const preview = formatToolCallSummary(formatToolCallDetail(name, inner.args), 120);
    const detail = preview ? ` ${preview}` : "";
    tracked.text += `\n🔧 ${name}${detail}`;
    changed = true;
  }

  if (inner.type === "tool_execution_update") {
    const callKey = typeof inner.toolCallId === "string" && inner.toolCallId ? inner.toolCallId : "__default__";
    const current = extractToolContentText(inner.partialResult?.content);
    if (current) {
      const prev = st.toolPartials.get(callKey);
      const { delta, replaced } = computeIncrementalDelta(prev, current);
      if (st.toolPartials.has(callKey)) {
        st.toolPartials.delete(callKey);
      } else if (st.toolPartials.size >= ASYNC_TRACKED_TOOL_CALLS_MAX) {
        const oldest = st.toolPartials.keys().next();
        if (!oldest.done) st.toolPartials.delete(oldest.value);
      }
      st.toolPartials.set(callKey, toToolPartialCursor(current));
      if (delta) {
        const sameStream = st.mode === "tool_update" && st.activeToolCallId === callKey && !replaced;
        const prefix = !sameStream && tracked.text && !tracked.text.endsWith("\n") ? "\n" : "";
        tracked.text += `${prefix}${delta}`;
        st.mode = "tool_update";
        st.activeToolCallId = callKey;
        changed = true;
      }
    }
  }

  if (inner.type === "tool_execution_end") {
    const callKey = typeof inner.toolCallId === "string" && inner.toolCallId ? inner.toolCallId : "__default__";
    st.toolPartials.delete(callKey);
    st.mode = "block";
    st.activeToolCallId = "";
    const extracted = extractToolContentText(inner.result?.content);
    const rawResult = extracted ? boundToolEndText(extracted, ASYNC_TOOL_END_MAX_CHARS) : "";
    const result = appendFullOutputErrorNotice(rawResult, inner.result?.details);
    if (result) {
      tracked.text += `\n${inner.isError ? "✗" : "✓"} ${result}`;
      changed = true;
    }
  }

  const retryOrError = formatAsyncRetryOrErrorEvent(inner, ASYNC_TOOL_END_MAX_CHARS);
  if (retryOrError) {
    st.mode = "block";
    st.activeToolCallId = "";
    const prefix = tracked.text && !tracked.text.endsWith("\n") ? "\n" : "";
    tracked.text += `${prefix}${retryOrError.text}`;
    changed = true;
  }

  if (changed && maxChars > 0 && tracked.text.length > maxChars) {
    const keep = Math.max(0, maxChars - TRUNCATED_PREFIX.length);
    tracked.text = keep > 0
      ? TRUNCATED_PREFIX + tracked.text.slice(-keep)
      : tracked.text.slice(-maxChars);
  }

  return changed;
}

/** Text and `ask|<id>|<method>|<options>` class of the chat card for one open question. */
export function promptMessage(req: PendingUiRequestPayload): Pick<ChatMessage, "text" | "className" | "meta"> {
  const options = req.method === "confirm" ? ["Yes", "No"] : req.options || [];
  return {
    text: `${req.title || "Input needed"}${req.message ? "\n" + req.message : ""}`,
    className: `ask|${req.id}|${req.method}|${options.join("|||")}`,
    ...(req.freeText === true ? { meta: { freeText: true } } : {}),
  };
}

/**
 * Apply one Pi / async / UI transcript event onto `refs` + `sink`.
 * Returns `true` if the event type was handled by the transcript reducer.
 */
export function applyTranscriptEvent(
  ev: any,
  refs: TranscriptRefs,
  sink: TranscriptSink,
  hooks: TranscriptHooks = {},
): boolean {
  if (!ev || typeof ev.type !== "string") return false;
  const ts = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();

  switch (ev.type) {
    case "prompt-queued":
      hooks.onQueuedIncrement?.();
      return true;

    case "streaming-behavior":
      hooks.onStreamingBehavior?.(typeof ev.behavior === "string" && ev.behavior ? ev.behavior : null);
      return true;

    case "agent_start":
      hooks.onStreamingChange?.(true, ev);
      hooks.onQueuedReset?.();
      return true;

    case "ui_prompt_start":
    case "ui_prompt_end":
      return true;

    case "agent_end":
      hooks.onFlushLiveDeltas?.();
      if (refs.think.id) {
        const endMeta = refs.think.startTs ? { startTs: refs.think.startTs, endTs: ts } : undefined;
        sink.patch(refs.think.id, (m) => ({
          ...m,
          className: undefined,
          ...(endMeta ? { meta: { ...m.meta, ...endMeta } } : {}),
        }));
      }
      if (refs.assist.id) {
        sink.patch(refs.assist.id, (m) => ({ ...m, text: trimMessageDisplayText(m.text), className: undefined }));
      }
      hooks.onQueuedReset?.();
      hooks.onStreamingBehavior?.(null);
      refs.think = { id: "", text: "", startTs: 0 };
      refs.assist = { id: "", text: "" };
      refs.lastUserText = "";
      return true;

    case "agent_settled":
      hooks.onStreamingChange?.(false, ev);
      return true;

    case "message_start": {
      hooks.onFlushLiveDeltas?.();
      const msg = ev.message;
      if (!msg) return true;
      if (msg.role === "user") {
        const t = textFromMessage(msg);
        if (t) {
          const localIdx = refs.pendingLocalUserTexts?.indexOf(t) ?? -1;
          if (localIdx !== -1) {
            refs.pendingLocalUserTexts!.splice(localIdx, 1);
          } else if (t !== refs.lastUserText) {
            refs.lastUserText = t;
            sink.add("user", t, undefined, undefined, { timestamp: ts });
          }
        }
      } else if (msg.role === "assistant") {
        refs.think = { id: "", text: "", startTs: 0 };
        refs.assist = { id: "", text: "" };
        // An assistant turn separates identical user prompts so repeated prompts are kept.
        refs.lastUserText = "";
      } else if (msg.role === "custom" && msg.display) {
        const content = msg.content || "";
        const text = typeof content === "string"
          ? content
          : Array.isArray(content)
            ? (extractToolContentText(content) || safeFormatJson(content))
            : safeFormatJson(content);
        const compactCustom = buildCompactCustomSummary(msg.customType, text, msg.details);
        const className = compactCustom?.customType;
        sink.add(
          "system",
          text,
          className,
          compactCustom ? { compactCustom } : undefined,
          { timestamp: ts },
        );
      }
      return true;
    }

    case "message_update": {
      const ae = ev.assistantMessageEvent;
      if (!ae) return true;
      if (ae.type === "thinking_delta" && ae.delta) {
        refs.lastUserText = "";
        refs.think.text += ae.delta;
        if (!refs.think.id) {
          refs.think.startTs = ts;
          refs.think.id = sink.add("thinking", refs.think.text, undefined, undefined, { timestamp: ts, protect: true });
        } else if (!hooks.onScheduleDelta?.("think")) {
          const text = refs.think.text;
          sink.patch(refs.think.id, (m) => ({ ...m, text }));
        }
      }
      if ((ae.type === "text_start" || ae.type === "text_delta") && refs.think.id && !refs.assist.id) {
        hooks.onFlushLiveDeltas?.();
        const endMeta = refs.think.startTs ? { startTs: refs.think.startTs, endTs: ts } : undefined;
        sink.patch(refs.think.id, (m) => ({
          ...m,
          className: undefined,
          ...(endMeta ? { meta: { ...m.meta, ...endMeta } } : {}),
        }));
      }
      if (ae.type === "text_delta" && ae.delta) {
        refs.lastUserText = "";
        refs.assist.text += ae.delta;
        if (!refs.assist.id) {
          refs.assist.id = sink.add("assistant", refs.assist.text, "streaming", undefined, { timestamp: ts, protect: true });
        } else if (!hooks.onScheduleDelta?.("assist")) {
          const text = refs.assist.text;
          sink.patch(refs.assist.id, (m) => ({ ...m, text }));
        }
      }
      if (ae.type === "text_end" && refs.assist.id) {
        hooks.onFlushLiveDeltas?.();
        sink.patch(refs.assist.id, (m) => ({ ...m, text: trimMessageDisplayText(m.text), className: undefined }));
      }
      return true;
    }

    case "message_end":
      hooks.onFlushLiveDeltas?.();
      if (refs.think.id) {
        const endMeta = refs.think.startTs ? { startTs: refs.think.startTs, endTs: ts } : undefined;
        sink.patch(refs.think.id, (m) => ({
          ...m,
          className: undefined,
          ...(endMeta ? { meta: { ...m.meta, ...endMeta } } : {}),
        }));
      }
      if (refs.assist.id) {
        sink.patch(refs.assist.id, (m) => ({ ...m, text: trimMessageDisplayText(m.text), className: undefined }));
      }
      refs.think = { id: "", text: "", startTs: 0 };
      refs.assist = { id: "", text: "" };
      if (ev.message?.role === "assistant") {
        // History replay emits assistant message_end without agent_end between turns.
        refs.lastUserText = "";
      }
      if (ev.message?.model) hooks.onModel?.(ev.message.model);
      if (ev.message?.usage && typeof ev.message.usage === "object") {
        hooks.onTokens?.({ ...ev.message.usage });
      }
      return true;

    case "turn_end":
      if (ev.message?.model) hooks.onModel?.(ev.message.model);
      if (ev.message?.usage && typeof ev.message.usage === "object") {
        hooks.onTokens?.({ ...ev.message.usage });
      }
      return true;

    case "tool_execution_start": {
      hooks.onFlushLiveDeltas?.();
      refs.lastUserText = "";
      const rawName = ev.toolName || "tool";
      let name = rawName;
      if (rawName === "subagent" && ev.args) {
        const label = ev.args.name || ev.args.agent;
        if (label) name = `subagent (${label})`;
      }
      const detail = formatToolCallDetail(rawName, ev.args);
      const cid = ev.toolCallId || sink.nextId();
      const id = sink.add(name as MessageRole, detail, "tool-call", { callId: cid }, { timestamp: ts, protect: true });
      refs.tool = { id, name, startTs: ts, callId: cid };
      return true;
    }

    case "tool_execution_update": {
      const targetId = (ev.toolCallId && ev.toolCallId !== refs.tool.callId)
        ? sink.findLast((m) => m.className === "tool-call" && m.meta?.callId === ev.toolCallId)?.id
        : refs.tool.id;
      if (targetId) {
        const partial = extractToolContentText(ev.partialResult?.content);
        if (partial) {
          sink.patch(targetId, (m) => ({
            ...m,
            meta: { ...m.meta, partialOutput: partial },
          }));
        }
      }
      return true;
    }

    case "tool_execution_end": {
      const idMismatch = Boolean(ev.toolCallId && ev.toolCallId !== refs.tool.callId);
      const matchedCall = idMismatch
        ? sink.findLast((m) => m.className === "tool-call" && m.meta?.callId === ev.toolCallId)
        : undefined;
      const callMsgId = idMismatch ? (matchedCall?.id ?? "") : refs.tool.id;
      const toolName = idMismatch
        ? (matchedCall?.role || ev.toolName || "tool")
        : (refs.tool.name || ev.toolName || "tool");
      const startTs = idMismatch ? (matchedCall?.timestamp ?? 0) : refs.tool.startTs;
      const callId = idMismatch
        ? (matchedCall?.meta?.callId || ev.toolCallId || "")
        : (refs.tool.callId || ev.toolCallId || "");
      if (!idMismatch) {
        refs.tool = { id: "", name: "", startTs: 0, callId: "" };
      }
      if (callMsgId) {
        sink.patch(callMsgId, (m) => {
          if (!m.meta || m.meta.partialOutput === undefined) return m;
          const { partialOutput: _drop, ...restMeta } = m.meta;
          return { ...m, meta: restMeta };
        });
      }
      const rawText = extractToolContentText(ev.result?.content);
      const t = appendFullOutputErrorNotice(rawText, ev.result?.details);
      if (t) {
        let meta: ChatMessage["meta"] = startTs ? { startTs, endTs: ts, callId } : { callId };
        const results = ev.result?.details?.results;
        if (Array.isArray(results) && results.length > 0) {
          let totalInput = 0;
          let totalOutput = 0;
          let totalTurns = 0;
          let totalCache = 0;
          let totalCtx = 0;
          let totalCost = 0;
          for (const res of results) {
            if (res.usage) {
              totalInput += res.usage.input || 0;
              totalOutput += res.usage.output || 0;
              totalTurns += res.usage.turns || 0;
              totalCache += res.usage.cacheRead || 0;
              totalCtx += res.usage.contextTokens || 0;
              totalCost += res.usage.cost || 0;
            }
          }
          meta = {
            ...meta,
            turns: totalTurns,
            input: totalInput,
            output: totalOutput,
            cacheRead: totalCache,
            contextTokens: totalCtx,
            cost: totalCost,
            model: results[0]?.model,
          };
        }
        sink.add(
          toolName as MessageRole,
          `${ev.isError ? "✗ " : "✓ "}${t}`,
          "tool-result",
          meta,
          { timestamp: ts },
        );
      }
      return true;
    }

    case "async_agent_start": {
      const asyncId = ev.id as string;
      if (!asyncId) return true;
      const currentSid = hooks.sessionId?.();
      if (ev.sessionId && currentSid && ev.sessionId !== currentSid) return true;
      const match = sink.findLast((m) => m.className === "tool-result" && m.text.includes(asyncId));
      let targetMsgId = match?.id ?? "";
      if (!targetMsgId) {
        const agent = ev.agent || "agent";
        const repo = String(ev.cwd || "").split("/").pop() || "";
        targetMsgId = sink.add("system", `⏳ ${agent} — ${repo}`, "async-agent-running", undefined, { timestamp: ts, protect: true });
      }
      refs.asyncMsgs.set(asyncId, { msgId: targetMsgId, text: "" });
      return true;
    }

    case "async_agent_event": {
      const asyncId = ev.id as string;
      const inner = ev.event;
      if (!asyncId || !inner) return true;
      const currentSid = hooks.sessionId?.();
      if (ev.sessionId && currentSid && ev.sessionId !== currentSid) return true;
      const tracked = refs.asyncMsgs.get(asyncId);
      if (!tracked) return true;

      if (appendAsyncAgentEventText(tracked, inner)) {
        const body = tracked.text.trim();
        sink.patch(tracked.msgId, (m) => {
          const header = m.text.split("\n")[0];
          return { ...m, text: `${header}\n${body}` };
        });
      }
      return true;
    }

    case "async_agent_complete": {
      const asyncId = ev.id as string;
      if (!asyncId) return true;
      const currentSid = hooks.sessionId?.();
      if (ev.sessionId && currentSid && ev.sessionId !== currentSid) return true;
      const tracked = refs.asyncMsgs.get(asyncId);
      if (!tracked) return true;
      const rawError = typeof ev.error === "string" && ev.error.trim() ? ev.error.trim() : "";
      let body = tracked.text.trim();
      const success = ev.success;
      if (success === false && rawError) {
        const collapsedError = collapseAsyncEventText(rawError, ASYNC_TOOL_END_MAX_CHARS);
        if (!body.includes(rawError) && (!collapsedError || !body.includes(collapsedError))) {
          body = body ? `${body}\n✗ Error: ${collapsedError || rawError}` : `✗ Error: ${collapsedError || rawError}`;
        }
      }
      sink.patch(tracked.msgId, (m) => {
        if (m.className === "async-agent-running") {
          const header = m.text.split("\n")[0].replace("⏳", success === false ? "❌" : "✅");
          return { ...m, text: body ? `${header}\n${body}` : header, className: "async-agent-done" };
        }
        const status = success === false ? "\n❌ Agent failed" : "\n✅ Agent complete";
        const header = m.text.split("\n")[0];
        return { ...m, text: `${header}\n${body}${status}` };
      });
      refs.asyncMsgs.delete(asyncId);
      return true;
    }

    case "extension_ui_request": {
      if (hooks.shouldSkipUiRequest?.(ev)) return true;
      if (ev.id && (ev.method === "select" || ev.method === "confirm" || ev.method === "input")) {
        const askId = ev.id as string;
        if (sink.findLast((m) => Boolean(m.className?.startsWith(`ask|${askId}|`)))) return true;
        const prompt = promptMessage(ev as PendingUiRequestPayload);
        sink.add("ask_user" as MessageRole, prompt.text, prompt.className, prompt.meta, { timestamp: ts });
      }
      return true;
    }

    case "coms_peer_event": {
      const content = ev.content || "";
      const text = typeof content === "string" ? content : JSON.stringify(content);
      const compactCustom = buildCompactCustomSummary(ev.customType, text, ev.details);
      sink.add(
        "system",
        text,
        compactCustom?.customType,
        compactCustom ? { compactCustom } : undefined,
        { timestamp: ts },
      );
      return true;
    }

    case "notification":
      sink.add("system", `⚠️ ${ev.message || "notification"}`, undefined, undefined, { timestamp: ts });
      return true;

    case "commands-list":
      if (Array.isArray(ev.commands)) {
        const commands = ev.commands
          .filter((cmd: any) => cmd && typeof cmd.name === "string")
          .map((cmd: any) => ({
            name: cmd.name,
            description: typeof cmd.description === "string" ? cmd.description : "",
          }));
        hooks.onCommandsList?.(commands);
      }
      return true;

    case "ui-dismiss":
      if (typeof ev.id === "string" && ev.id.length > 0) {
        sink.dismissAsk(ev.id);
      }
      return true;

    default:
      return false;
  }
}
