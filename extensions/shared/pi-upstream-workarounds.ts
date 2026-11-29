/**
 * Temporary runtime workarounds for upstream Pi 1.7.0 edge cases (issue #1578).
 *
 * 1. Non-overflow error classifier guard:
 *    TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
 * 2. Codemode unfinished-call warning guard:
 *    TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
 */

import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "./logger.js";

const defaultLog = createLogger("pi-upstream-workarounds");

export type NonOverflowCategory = "http_status" | "quota" | "rate_limit";

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
const HTTP_STATUS_NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  // Leading HTTP status code header (e.g. "429 ...", "503 Service Unavailable", "500: ...", "401 {...}").
  // Negative lookahead avoids matching leading token counts like "500 tokens ...".
  /^\s*(?:40[123489]|410|429|5\d\d)(?=$|[\s:({\[])(?!\s*tokens?\b)/i,
  // SDK / generic error prefix followed by HTTP status (e.g. "Error: 429 ...", "APIError: 502 ...").
  /^\s*(?:[a-z_][\w.-]*error|error)\s*:\s*(?:40[123489]|410|429|5\d\d)(?=$|[\s:({\[])(?!\s*tokens?\b)/i,
  // Explicit HTTP/1.1 or HTTP status header/tail (e.g. "HTTP 429", "HTTP/1.1 502", "HTTP status code 503", "(HTTP 504)").
  /\bhttp(?:\/\d(?:\.\d)?)?\s+(?:(?:status|error)(?:\s+code)?\s*[:=]?\s*)?(?:40[123489]|410|429|5\d\d)\b/i,
  // Structured status / status_code / statusCode / http_status fields or phrases
  // (e.g. "status: 429", "status code 503", '"statusCode": 500', "http_status=502", "(status 401)").
  /(?:"|\b)(?:http[\s_-]*)?status(?:[\s_-]*code)?"?\s*(?:[:=]|\s)\s*"?(?:40[123489]|410|429|5\d\d)"?(?!\d)/i,
  // Provider / API / transport error headers & tails with status codes
  // (e.g. "anthropic API error (529):", "request failed (503)", "transport error [502]", "Request failed with 429").
  /\b(?:error|failed|failure)\s*(?:with\s+(?:http\s+|status(?:\s+code)?\s+)?|[:=\-]\s*|\(\s*(?:http\s+)?|\[\s*(?:http\s+)?)(?:40[123489]|410|429|5\d\d)\b(?!\s*tokens?\b)/i,
  // JSON error payload status/code fields (e.g. '{"error":{"code":429,...}}' or '{"code":"503"}').
  /"(?:code|status)"\s*:\s*"?(?:40[123489]|410|429|5\d\d)"?(?!\d)/i,
  // Standard HTTP status-code + reason-phrase pairs anywhere in an error message.
  /\b(?:401\s+unauthorized|402\s+payment\s+required|403\s+forbidden|404\s+not\s+found|408\s+request\s+timeout|409\s+conflict|410\s+gone|429\s+too\s+many\s+requests|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|529\s+overloaded)\b/i,
];

const QUOTA_NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9])insufficient[\s_-]*quota(?![a-z0-9])/i,
  /(?<![a-z0-9])quota[\s_-]*exceeded(?![a-z0-9])/i,
  /(?<![a-z0-9])usage[\s_-]*limit[\s_-]*reached(?![a-z0-9])/i,
  /\bexceeded\s+(?:your\s+)?(?:current\s+)?quota\b/i,
];

const RATE_LIMIT_NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\btokens?\s+per\s+(?:minute|min|day|second|hour)\b/i,
  /\brequests?\s+per\s+(?:minute|min|day|second|hour)\b/i,
  /(?<![a-z0-9])(?:tpm|rpm|tpd|rpd)(?![a-z0-9])/i,
  /(?<![a-z0-9])rate[\s_-]*limit/i,
  /\btoo\s+many\s+requests\b/i,
  // Upstream Bedrock / service prefixes (keeps this guard a strict superset of pi-ai NON_OVERFLOW_PATTERNS).
  /^(?:throttling error|service unavailable):/i,
];

/**
 * Patterns matching definite non-overflow provider/transport errors (HTTP
 * 401/402/403/404/408/409/410/429/5xx headers/tails, quota/billing limits,
 * and TPM/RPM/TPD/RPD/rate-limit errors) that upstream `@earendil-works/pi-ai`
 * 1.7.0 `isContextOverflow()` can misclassify when the error body also contains
 * generic phrases like "too many tokens" or "token limit exceeded".
 */
export const DEFINITELY_NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  ...HTTP_STATUS_NON_OVERFLOW_PATTERNS,
  ...QUOTA_NON_OVERFLOW_PATTERNS,
  ...RATE_LIMIT_NON_OVERFLOW_PATTERNS,
];

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Return the non-sensitive non-overflow error category matched by `message`,
 * or `null` when `message` does not match a known non-overflow category.
 */
export function classifyNonOverflowCategory(message: string): NonOverflowCategory | null {
  if (typeof message !== "string" || message.trim().length === 0) return null;
  if (HTTP_STATUS_NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))) return "http_status";
  if (QUOTA_NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))) return "quota";
  if (RATE_LIMIT_NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))) return "rate_limit";
  return null;
}

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Return `true` when `message` clearly represents a non-overflow HTTP status,
 * quota/billing, or rate-limit/TPM/RPM error rather than a context-window overflow.
 */
export function isDefinitelyNonOverflowError(message: string): boolean {
  return classifyNonOverflowCategory(message) !== null;
}

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Guard upstream `isContextOverflow()` classification against definite
 * non-overflow provider errors.
 */
export function isSafeContextOverflow(rawError: string, upstreamIsOverflow: boolean): boolean {
  if (!upstreamIsOverflow) return false;
  if (isDefinitelyNonOverflowError(rawError)) return false;
  return true;
}

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Extract the errorMessage of the latest assistant turn on a session branch,
 * skipping trailing `context_edit` omissions appended by Pi's overflow recovery.
 * Returns `null` if the latest assistant response did not end in an error (e.g.
 * silent overflow) or if a compaction / user boundary precedes it.
 */
export function findLatestOverflowTriggerError(branchEntries: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(branchEntries) || branchEntries.length === 0) return null;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i] as Record<string, unknown> | null | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction" || entry.type === "branch_summary") return null;
    if (entry.type !== "message") continue;
    const msg = entry.message as Record<string, unknown> | null | undefined;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") return null;
    if (msg.role === "assistant") {
      if (msg.stopReason === "error" && typeof msg.errorMessage === "string" && msg.errorMessage.trim().length > 0) {
        return msg.errorMessage;
      }
      return null;
    }
  }
  return null;
}

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Decide whether a `session_before_compact` event with `reason === "overflow"`
 * was falsely triggered by a definite non-overflow provider error.
 * Returns only non-sensitive category metadata so callers never log raw error text.
 */
export function shouldCancelSpuriousOverflowCompaction(
  event: unknown,
  ctx?: unknown,
): { cancel: true; category: NonOverflowCategory } | null {
  const ev = event as Record<string, unknown> | null | undefined;
  if (!ev || ev.reason !== "overflow") return null;

  const branchEntries = Array.isArray(ev.branchEntries)
    ? ev.branchEntries
    : typeof (ctx as any)?.sessionManager?.getBranch === "function"
      ? (ctx as any).sessionManager.getBranch()
      : undefined;

  const errorMessage = findLatestOverflowTriggerError(branchEntries);
  if (!errorMessage) return null;
  const category = classifyNonOverflowCategory(errorMessage);
  if (!category || isSafeContextOverflow(errorMessage, true)) return null;
  return { cancel: true, category };
}

// TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
export const CODEMODE_UNKNOWN_OUTCOME_NOTICE =
  "Some nested codemode tool results may be unknown. Check external state before repeating any non-idempotent action.";

const CODEMODE_FAILURE_SUMMARY_UNFINISHED_RE =
  /Tool calls made before the failure[^\n]*\((?:cancelled|running)\)/i;
const CODEMODE_UNFINISHED_CALL_STATUSES = new Set(["cancelled", "running"]);

// TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
/**
 * Annotate a `codemode` `tool_result` event when nested calls were still running
 * or cancelled (unknown external side-effect outcome). Idempotent: never appends
 * a duplicate notice.
 */
export function annotateCodemodeUnfinishedCalls(event: unknown): ToolResultEventResult | undefined {
  const ev = event as Record<string, unknown> | null | undefined;
  if (!ev || ev.toolName !== "codemode") return undefined;

  const content = Array.isArray(ev.content) ? ev.content : [];
  const combinedText = content
    .filter((block: any) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string)
    .join("\n");

  if (combinedText.includes(CODEMODE_UNKNOWN_OUTCOME_NOTICE)) return undefined;

  const detailsCalls = Array.isArray((ev.details as any)?.calls)
    ? ((ev.details as any).calls as unknown[])
    : null;
  const detailsHasUnfinished = detailsCalls !== null && detailsCalls.some((call) => {
    const status = (call as Record<string, unknown> | null | undefined)?.status;
    return typeof status === "string" && CODEMODE_UNFINISHED_CALL_STATUSES.has(status.toLowerCase());
  });
  const textHasFailureSummaryUnfinished = CODEMODE_FAILURE_SUMMARY_UNFINISHED_RE.test(combinedText);

  if (!detailsHasUnfinished && !textHasFailureSummaryUnfinished) {
    return undefined;
  }

  return {
    content: [
      ...(content as NonNullable<ToolResultEventResult["content"]>),
      { type: "text" as const, text: `\n\n${CODEMODE_UNKNOWN_OUTCOME_NOTICE}` },
    ],
    ...(ev.structuredContent !== undefined
      ? { structuredContent: ev.structuredContent as ToolResultEventResult["structuredContent"] }
      : {}),
  };
}

// TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
/**
 * Register a `tool_result` guard that warns the model when a `codemode` run ends
 * with cancelled or still-running nested tool calls whose side effects are unknown.
 */
export function registerCodemodeUnfinishedCallGuard(
  pi: ExtensionAPI,
  options: { log?: Logger } = {},
): void {
  const log = options.log ?? defaultLog;
  pi.on("tool_result", (event) => {
    const annotated = annotateCodemodeUnfinishedCalls(event);
    if (!annotated) return undefined;
    log.warn("codemode_unfinished_calls_annotated", {
      toolCallId: typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : undefined,
      isError: (event as any)?.isError === true,
    });
    return annotated;
  });
}
