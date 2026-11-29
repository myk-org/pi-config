/**
 * Temporary runtime workaround for upstream `@earendil-works/pi-ai` 1.7.0
 * `isContextOverflow()` false positives (issue #1578).
 *
 * TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
 *
 * Mirrors the non-overflow classifier in `extensions/shared/pi-upstream-workarounds.ts`
 * (separate tsconfig rootDir; parity enforced by `tests/test_ts/pi-upstream-workarounds.test.ts`).
 */

import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import { createLogger } from "./logger.js";

const log = createLogger("pi-upstream-workarounds");

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
export const DEFINITELY_NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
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
  // Quota / billing / usage limits.
  /(?<![a-z0-9])insufficient[\s_-]*quota(?![a-z0-9])/i,
  /(?<![a-z0-9])quota[\s_-]*exceeded(?![a-z0-9])/i,
  /(?<![a-z0-9])usage[\s_-]*limit[\s_-]*reached(?![a-z0-9])/i,
  /\bexceeded\s+(?:your\s+)?(?:current\s+)?quota\b/i,
  // Rate limiting and TPM / RPM / TPD / RPD ceilings.
  /\btokens?\s+per\s+(?:minute|min|day|second|hour)\b/i,
  /\brequests?\s+per\s+(?:minute|min|day|second|hour)\b/i,
  /(?<![a-z0-9])(?:tpm|rpm|tpd|rpd)(?![a-z0-9])/i,
  /(?<![a-z0-9])rate[\s_-]*limit/i,
  /\btoo\s+many\s+requests\b/i,
  // Upstream Bedrock / service prefixes (keeps this guard a strict superset of pi-ai NON_OVERFLOW_PATTERNS).
  /^(?:throttling error|service unavailable):/i,
];

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Return `true` when `message` clearly represents a non-overflow HTTP status,
 * quota/billing, or rate-limit/TPM/RPM error rather than a context-window overflow.
 */
export function isDefinitelyNonOverflowError(message: string): boolean {
  if (typeof message !== "string" || message.trim().length === 0) return false;
  return DEFINITELY_NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message));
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
 * Sidecar wrapper around `@earendil-works/pi-ai` `isContextOverflow()` that
 * suppresses false-positive overflow classifications on 401-410/429/5xx,
 * quota, and TPM/RPM errors.
 */
export function isSafeAssistantContextOverflow(
  message: AssistantMessage,
  contextWindow?: number,
): boolean {
  const upstreamIsOverflow = isContextOverflow(message, contextWindow);
  const rawError = typeof message.errorMessage === "string" ? message.errorMessage : "";
  const safe = isSafeContextOverflow(rawError, upstreamIsOverflow);
  if (upstreamIsOverflow && !safe) {
    log.debug("Suppressed upstream false-positive context overflow classification", {
      stopReason: message.stopReason,
      provider: message.provider,
    });
  }
  return safe;
}

// TODO(pi-upstream): revert once @earendil-works/pi-ai fixes NON_OVERFLOW_PATTERNS upstream (#1578).
/**
 * Classify a raw error message (from an `error` event or prompt rejection
 * without a final `AssistantMessage`) using upstream `isContextOverflow()`
 * guarded against definite non-overflow HTTP/quota/TPM-RPM errors.
 */
export function isSafeErrorMessageContextOverflow(
  errorMessage: string,
  provider = "",
): boolean {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) return false;
  const syntheticErrorMessage = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider,
    model: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  } satisfies AssistantMessage;
  return isSafeAssistantContextOverflow(syntheticErrorMessage);
}
