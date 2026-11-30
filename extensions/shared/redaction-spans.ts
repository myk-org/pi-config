/**
 * Bounded, span-based text redaction utilities (issue #1582).
 *
 * Collects `{ start, end, replacement }` spans against the original input string,
 * enforces hard span and regex-iteration caps to guard against pathological/ReDoS
 * inputs, handles UTF-16 surrogate pairs safely on zero-length matches, merges
 * overlapping spans, and renders the redacted string in a single slice pass.
 */

import { createLogger } from "./logger.js";

const log = createLogger("redaction-spans");

/** Default hard cap on collected redaction spans per text pass. */
export const DEFAULT_MAX_REDACTION_SPANS = 4096;

/** Default hard cap on regex match iterations per pattern per text pass. */
export const DEFAULT_MAX_REGEX_MATCHES = 8192;

export interface RedactionSpan {
  start: number;
  end: number;
  replacement: string;
}

export interface RegexMatchCollection {
  matches: RegExpExecArray[];
  truncated: boolean;
}

/**
 * Advance `index` by one full Unicode code point in UTF-16 `input` so zero-length
 * regex matches never land in the middle of a surrogate pair.
 */
export function advanceCodePoint(input: string, index: number): number {
  if (index < 0) return 0;
  if (index >= input.length) return input.length + 1;
  const code = input.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < input.length) {
    const next = input.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return index + 2;
    }
  }
  return index + 1;
}

/**
 * Validate and append a redaction span to `spans` while enforcing `maxSpans`.
 * Returns `true` if added, `false` if invalid or if the hard cap was reached.
 */
export function addRedactionSpan(
  spans: RedactionSpan[],
  span: RedactionSpan,
  maxSpans: number = DEFAULT_MAX_REDACTION_SPANS,
  inputLength?: number,
): boolean {
  const cap = Number.isFinite(maxSpans) ? Math.max(0, Math.floor(maxSpans)) : DEFAULT_MAX_REDACTION_SPANS;
  if (spans.length >= cap) {
    return false;
  }
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end)) {
    log.debug("redaction_span_invalid_bounds", { start: span.start, end: span.end });
    return false;
  }
  if (span.start < 0 || span.end <= span.start) {
    return false;
  }
  if (inputLength !== undefined && span.end > inputLength) {
    log.debug("redaction_span_out_of_bounds", { start: span.start, end: span.end, inputLength });
    return false;
  }
  spans.push({ start: span.start, end: span.end, replacement: span.replacement });
  return true;
}

/**
 * Collect matches of `regex` against `input` with a hard iteration cap and
 * surrogate-pair-safe advancement on zero-length matches.
 *
 * Clones `regex` with the `g` flag so caller-owned RegExp `lastIndex` state is
 * never mutated across concurrent or nested scans.
 */
export function collectRegexMatches(
  input: string,
  regex: RegExp,
  maxMatches: number = DEFAULT_MAX_REGEX_MATCHES,
): RegexMatchCollection {
  if (!input) return { matches: [], truncated: false };

  const cap = Number.isFinite(maxMatches) ? Math.max(0, Math.floor(maxMatches)) : DEFAULT_MAX_REGEX_MATCHES;
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);

  const matches: RegExpExecArray[] = [];
  let truncated = false;
  let match: RegExpExecArray | null;

  while ((match = re.exec(input)) !== null) {
    if (matches.length >= cap) {
      truncated = true;
      log.warn("redaction_regex_match_cap_reached", {
        cap,
        pattern: regex.source.slice(0, 80),
      });
      break;
    }
    matches.push(match);

    if (match[0].length === 0 || re.lastIndex <= match.index) {
      const nextIndex = advanceCodePoint(input, match.index);
      if (nextIndex > input.length) break;
      re.lastIndex = nextIndex;
    }
  }

  return { matches, truncated };
}

/**
 * Sort spans (`start` ascending, `end` descending, preserving insertion order on ties),
 * merge any overlapping spans so partial overlaps never leak trailing secret bytes,
 * and render the final redacted string in a single slice pass.
 */
export function renderRedactionSpans(input: string, spans: readonly RedactionSpan[]): string {
  if (!input || spans.length === 0) return input;

  const valid: RedactionSpan[] = [];
  for (const span of spans) {
    if (!Number.isFinite(span.start) || !Number.isFinite(span.end)) continue;
    const start = Math.max(0, Math.floor(span.start));
    const end = Math.min(input.length, Math.floor(span.end));
    if (end <= start) continue;
    valid.push({ start, end, replacement: span.replacement });
  }
  if (valid.length === 0) return input;

  valid.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: RedactionSpan[] = [];
  for (const span of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || span.start >= prev.end) {
      merged.push({ start: span.start, end: span.end, replacement: span.replacement });
    } else if (span.end > prev.end) {
      prev.end = span.end;
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) {
      parts.push(input.slice(cursor, span.start));
    }
    parts.push(span.replacement);
    cursor = span.end;
  }
  if (cursor < input.length) {
    parts.push(input.slice(cursor));
  }
  return parts.join("");
}
