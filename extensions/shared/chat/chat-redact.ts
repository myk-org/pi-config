/**
 * Bounded, one-way secret redaction for chat/Discord outbound payloads (issue #1842).
 *
 * Reuses the repository's canonical `BUILTIN_CREDENTIAL_RULES` and env-var filters
 * (`extensions/shared/secret-patterns.mjs`) alongside bounded span rendering
 * (`extensions/shared/redaction-spans.ts`) so tool outputs and thinking blocks
 * posted to Discord Work Threads never leak API keys, tokens, auth headers, or
 * credential environment variable values.
 */

import { createLogger } from "../logger.ts";
import {
  addRedactionSpan,
  collectRegexMatches,
  DEFAULT_MAX_REDACTION_SPANS,
  renderRedactionSpans,
  type RedactionSpan,
} from "../redaction-spans.ts";
import {
  BUILTIN_CREDENTIAL_RULES,
  isIgnoredEnvName,
  MIN_SECRET_LENGTH,
  SECRET_ENV_NAME_RE,
  URL_CREDENTIAL_EXTRACT_RE,
} from "../secret-patterns.mjs";

const log = createLogger("chat-redact");

const TRUNCATED_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const AUTH_HEADER_DOUBLE_QUOTED_RE =
  /(\b(?:Authorization|Proxy-Authorization|X-Api-Key|X-Goog-Api-Key|X-Auth-Token|Api-Key)[ \t]*:[ \t]*"[ \t]*(?:(?:Basic|Digest|Token|ApiKey|Bearer)[ \t]+)?)((?:\\.|[^"\\\r\n]){8,})/gi;
const AUTH_HEADER_SINGLE_QUOTED_RE =
  /(\b(?:Authorization|Proxy-Authorization|X-Api-Key|X-Goog-Api-Key|X-Auth-Token|Api-Key)[ \t]*:[ \t]*'[ \t]*(?:(?:Basic|Digest|Token|ApiKey|Bearer)[ \t]+)?)((?:\\.|[^'\\\r\n]){8,})/gi;
const AUTH_HEADER_UNQUOTED_RE =
  /(\b(?:Authorization|Proxy-Authorization|X-Api-Key|X-Goog-Api-Key|X-Auth-Token|Api-Key)[ \t]*:[ \t]*(?:(?:Basic|Digest|Token|ApiKey)[ \t]+)?)([^\r\n\s,"'`]{8,})/gi;
const COOKIE_HEADER_DOUBLE_QUOTED_RE =
  /(\b(?:Set-Cookie|Cookie)[ \t]*:[ \t]*")((?:\\.|[^"\\\r\n])+)/gi;
const COOKIE_HEADER_SINGLE_QUOTED_RE =
  /(\b(?:Set-Cookie|Cookie)[ \t]*:[ \t]*')((?:\\.|[^'\\\r\n])+)/gi;
const COOKIE_HEADER_UNQUOTED_RE = /(\b(?:Set-Cookie|Cookie)[ \t]*:[ \t]*)([^\s"'\r\n][^\r\n]*)/gi;

/** Env-style uppercase secret assignments (for example `export <SECRET_VAR>=<val>`). */
const ENV_ASSIGN_RE =
  /(^|[\s;])(?:export\s+)?([A-Z][A-Z0-9_]{2,})=((?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'`;#]+))/gm;

/** Quoted JSON/YAML secret string fields (key matching secret env patterns + quoted value). */
const QUOTED_KV_SECRET_RE =
  /("([A-Za-z0-9_-]{3,})"\s*:\s*")((?:\\.|[^"\\\r\n])+)(")/g;

/** YAML-style key/value secret fields (single-line and multiline quoted scalars). */
const YAML_KV_SECRET_RE =
  /(^[ \t]*(?:-[ \t]+)?(?:'([A-Za-z0-9_-]{3,})'|([A-Za-z_][A-Za-z0-9_-]{2,}))[ \t]*:[ \t]+)((?:"(?:\\.|(?:\r\n|\n)[ \t]*|[^"\\\r\n])*"|'(?:''|\\.|(?:\r\n|\n)[ \t]*|[^'\\\r\n])*'|[^\s"'`#;,{}[\]]+))/gm;

/** YAML block-scalar headers (`|`, `|-`, `|2-`, `>`, `>+`, etc.) for secret-named keys. */
const YAML_BLOCK_HEADER_RE =
  /^([ \t]*)(?:-[ \t]+)?(?:"([A-Za-z0-9_-]{3,})"|'([A-Za-z0-9_-]{3,})'|([A-Za-z_][A-Za-z0-9_-]{2,}))[ \t]*:[ \t]+([|>](?:[+-]?[1-9]?|[1-9]?[+-]?))[ \t]*(?:#[^\r\n]*)?$/gm;

const PLACEHOLDER_VALUE_RE =
  /^(?:\[REDACTED(?::[A-Z0-9_-]+)?\]|\$\$[A-Z0-9]+_[a-f0-9]{10,64}\$\$|\$\{[A-Za-z0-9_.-]+\}|<[A-Za-z0-9_.-]+>|\*+|x{4,}|process\.env\.[A-Za-z0-9_]+)$/i;

const NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "empty",
  "redacted",
  "[redacted]",
  "string",
  "number",
  "boolean",
  "object",
  "unknown",
]);

const TRUNCATED_REDACTION_MARKER = " [REDACTED:TRUNCATED]";

function isPlaceholderOrBenign(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_SECRET_LENGTH) return true;
  if (NON_SECRET_LITERALS.has(trimmed.toLowerCase())) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  return false;
}

function normalizeKeyForSecretCheck(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toUpperCase();
}

/**
 * Scan forward from the end of a YAML block-scalar header line (`|` / `>`) to the end
 * of its last indented content line, allowing intermediate blank/whitespace-only lines
 * without swallowing trailing blank lines or sibling keys at `<= keyIndent`.
 */
function scanYamlBlockScalarEnd(haystack: string, headerEnd: number, keyIndent: number): number {
  let cursor = headerEnd;
  let lastContentEnd = -1;
  while (cursor < haystack.length) {
    if (haystack[cursor] === "\r" && haystack[cursor + 1] === "\n") {
      cursor += 2;
    } else if (haystack[cursor] === "\n") {
      cursor += 1;
    } else {
      break;
    }
    const lineStart = cursor;
    let lineEnd = lineStart;
    while (lineEnd < haystack.length && haystack[lineEnd] !== "\n" && haystack[lineEnd] !== "\r") {
      lineEnd += 1;
    }
    let indentEnd = lineStart;
    while (indentEnd < lineEnd && (haystack[indentEnd] === " " || haystack[indentEnd] === "\t")) {
      indentEnd += 1;
    }
    if (indentEnd === lineEnd) {
      cursor = lineEnd;
      continue;
    }
    if (indentEnd - lineStart > keyIndent) {
      lastContentEnd = lineEnd;
      cursor = lineEnd;
      continue;
    }
    break;
  }
  return lastContentEnd;
}

function collectEnvSecretLiterals(env: NodeJS.ProcessEnv | undefined): string[] {
  if (!env || typeof env !== "object") return [];
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) continue;
    if (isIgnoredEnvName(name)) continue;

    if (SECRET_ENV_NAME_RE.test(name) && !isPlaceholderOrBenign(value)) {
      secrets.add(value);
    }

    const { matches } = collectRegexMatches(value, URL_CREDENTIAL_EXTRACT_RE);
    for (const m of matches) {
      if (m[1] && m[1].length >= MIN_SECRET_LENGTH && !isPlaceholderOrBenign(m[1])) {
        secrets.add(m[1]);
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export interface RedactChatSecretsOptions {
  env?: NodeJS.ProcessEnv;
  maxSpans?: number;
}

/**
 * Redact known credential patterns, auth/cookie headers, secret env/JSON values,
 * and active secret environment variable literals from outbound chat text.
 *
 * Bounded by `maxSpans` and regex match limits so large tool outputs cannot trigger
 * ReDoS; if a cap is reached, truncates at the cap boundary so unscanned trailing
 * bytes can never leak secrets.
 */
export function redactChatSecrets(
  text: string,
  opts: RedactChatSecretsOptions = {},
): string {
  if (typeof text !== "string" || text.length === 0) return "";

  const maxSpans = opts.maxSpans ?? DEFAULT_MAX_REDACTION_SPANS;
  const spans: RedactionSpan[] = [];
  let effectiveEnd = text.length;
  let truncated = false;

  const truncateAt = (pos: number): void => {
    const bounded = Math.max(0, Math.min(effectiveEnd, pos));
    if (bounded < effectiveEnd) {
      effectiveEnd = bounded;
      truncated = true;
    }
  };

  const pushSpan = (start: number, end: number, replacement: string): boolean => {
    if (start >= effectiveEnd) return false;
    const clampedEnd = Math.min(end, effectiveEnd);
    if (clampedEnd <= start) return false;
    if (!addRedactionSpan(spans, { start, end: clampedEnd, replacement }, maxSpans, text.length)) {
      if (spans.length >= maxSpans) {
        log.warn("chat_redaction_span_cap_reached", { maxSpans, inputLength: text.length });
        truncateAt(start);
      }
      return false;
    }
    return true;
  };

  const scanText = () => (effectiveEnd === text.length ? text : text.slice(0, effectiveEnd));

  // 1. Built-in credential regexes (Anthropic, OpenAI, GitHub, GitLab, AWS, Google, Slack, npm, Stripe, JWT, Bearer, PEM, URL passwords).
  for (const rule of BUILTIN_CREDENTIAL_RULES) {
    if (effectiveEnd === 0) break;
    const { matches, truncated: regexTruncated } = collectRegexMatches(scanText(), rule.regex);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    const replacement = `[REDACTED:${rule.label}]`;
    for (const m of matches) {
      let start: number;
      let end: number;
      let secret: string;
      if (rule.secretGroup === 2) {
        if (typeof m[1] !== "string" || typeof m[2] !== "string") continue;
        secret = m[2];
        start = m.index + m[1].length;
        end = start + secret.length;
      } else {
        secret = m[0];
        start = m.index;
        end = start + secret.length;
      }
      if (!secret || secret.startsWith("[REDACTED")) continue;
      if (!pushSpan(start, end, replacement) && spans.length >= maxSpans) break;
    }
  }

  // 2. Truncated PEM blocks, raw/quoted auth headers, and raw/quoted Cookie headers.
  for (const [regex, replacement, valueGroup] of [
    [TRUNCATED_PEM_RE, "[REDACTED:PEMKEY]", 0],
    [AUTH_HEADER_DOUBLE_QUOTED_RE, "[REDACTED:AUTH]", 2],
    [AUTH_HEADER_SINGLE_QUOTED_RE, "[REDACTED:AUTH]", 2],
    [AUTH_HEADER_UNQUOTED_RE, "[REDACTED:AUTH]", 2],
    [COOKIE_HEADER_DOUBLE_QUOTED_RE, "[REDACTED:COOKIE]", 2],
    [COOKIE_HEADER_SINGLE_QUOTED_RE, "[REDACTED:COOKIE]", 2],
    [COOKIE_HEADER_UNQUOTED_RE, "[REDACTED:COOKIE]", 2],
  ] as const) {
    if (effectiveEnd === 0) break;
    const { matches, truncated: regexTruncated } = collectRegexMatches(scanText(), regex);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    for (const m of matches) {
      if (valueGroup === 2) {
        if (typeof m[1] !== "string" || typeof m[2] !== "string") continue;
        const val = m[2];
        if (!val.trim() || val.trim().startsWith("[REDACTED")) continue;
        const start = m.index + m[1].length;
        if (!pushSpan(start, start + val.length, replacement) && spans.length >= maxSpans) break;
      } else {
        if (!pushSpan(m.index, m.index + m[0].length, replacement) && spans.length >= maxSpans) break;
      }
    }
  }

  // 3. Env-style uppercase secret assignments (`DISCORD_BOT_TOKEN=...`, `export MY_API_KEY="..."`).
  if (effectiveEnd > 0) {
    const { matches, truncated: regexTruncated } = collectRegexMatches(scanText(), ENV_ASSIGN_RE);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    for (const m of matches) {
      const key = m[2];
      const rawVal = m[3];
      if (!key || !rawVal) continue;
      if (isIgnoredEnvName(key) || !SECRET_ENV_NAME_RE.test(key)) continue;
      const isQuoted =
        (rawVal.startsWith("\"") && rawVal.endsWith("\"") && rawVal.length >= 2) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
      const inner = isQuoted ? rawVal.slice(1, -1) : rawVal;
      if (isPlaceholderOrBenign(inner)) continue;
      const valStart = m.index + m[0].length - rawVal.length + (isQuoted ? 1 : 0);
      const valEnd = valStart + inner.length;
      if (!pushSpan(valStart, valEnd, "[REDACTED]") && spans.length >= maxSpans) break;
    }
  }

  // 4. Quoted JSON key/value secret string fields (`"api_key": "..."`).
  if (effectiveEnd > 0) {
    const { matches, truncated: regexTruncated } = collectRegexMatches(scanText(), QUOTED_KV_SECRET_RE);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    for (const m of matches) {
      const prefix = m[1];
      const key = m[2];
      const val = m[3];
      if (!prefix || !key || !val) continue;
      const normalizedKey = normalizeKeyForSecretCheck(key);
      if (isIgnoredEnvName(normalizedKey) || !SECRET_ENV_NAME_RE.test(normalizedKey)) continue;
      if (isPlaceholderOrBenign(val)) continue;
      const start = m.index + prefix.length;
      if (!pushSpan(start, start + val.length, "[REDACTED]") && spans.length >= maxSpans) break;
    }
  }

  // 4b. YAML-style colon secret fields (unquoted/single-quoted key + bare or quoted value).
  if (effectiveEnd > 0) {
    const { matches, truncated: regexTruncated } = collectRegexMatches(scanText(), YAML_KV_SECRET_RE);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    for (const m of matches) {
      const prefix = m[1];
      const key = m[2] ?? m[3];
      const rawVal = m[4];
      if (!prefix || !key || !rawVal) continue;
      const normalizedKey = normalizeKeyForSecretCheck(key);
      if (isIgnoredEnvName(normalizedKey) || !SECRET_ENV_NAME_RE.test(normalizedKey)) continue;
      const isQuoted =
        (rawVal.startsWith("\"") && rawVal.endsWith("\"") && rawVal.length >= 2) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
      const inner = isQuoted ? rawVal.slice(1, -1) : rawVal;
      if (isPlaceholderOrBenign(inner)) continue;
      const valStart = m.index + prefix.length + (isQuoted ? 1 : 0);
      const valEnd = valStart + inner.length;
      if (!pushSpan(valStart, valEnd, "[REDACTED]") && spans.length >= maxSpans) break;
    }
  }

  // 4c. YAML block-scalar secret fields (`api_key: |\n  line1\n\n  line2`), allowing blank lines.
  if (effectiveEnd > 0) {
    const haystack = scanText();
    const { matches, truncated: regexTruncated } = collectRegexMatches(haystack, YAML_BLOCK_HEADER_RE);
    if (regexTruncated) {
      const last = matches[matches.length - 1];
      truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
    }
    for (const m of matches) {
      const indent = m[1] ?? "";
      const key = m[2] ?? m[3] ?? m[4];
      const indicator = m[5];
      if (!key || !indicator) continue;
      const normalizedKey = normalizeKeyForSecretCheck(key);
      if (isIgnoredEnvName(normalizedKey) || !SECRET_ENV_NAME_RE.test(normalizedKey)) continue;
      const headerEnd = m.index + m[0].length;
      const blockEnd = scanYamlBlockScalarEnd(haystack, headerEnd, indent.length);
      if (blockEnd <= headerEnd) continue;
      const blockBody = haystack.slice(headerEnd, blockEnd);
      if (isPlaceholderOrBenign(blockBody)) continue;
      const indicatorIdx = m[0].lastIndexOf(indicator);
      const valStart = m.index + (indicatorIdx >= 0 ? indicatorIdx : m[0].length);
      if (!pushSpan(valStart, blockEnd, "[REDACTED]") && spans.length >= maxSpans) break;
    }
  }

  // 5. Active secret environment variable literals (longest-first).
  const envSecrets = collectEnvSecretLiterals(opts.env ?? process.env);
  for (const secret of envSecrets) {
    if (effectiveEnd === 0) break;
    const haystack = scanText();
    let idx = haystack.indexOf(secret);
    while (idx !== -1) {
      if (!pushSpan(idx, idx + secret.length, "[REDACTED:ENV]") && spans.length >= maxSpans) {
        break;
      }
      idx = haystack.indexOf(secret, idx + secret.length);
    }
  }

  const base = effectiveEnd === text.length ? text : text.slice(0, effectiveEnd);
  const redacted = spans.length > 0 ? renderRedactionSpans(base, spans) : base;
  return truncated ? `${redacted}${TRUNCATED_REDACTION_MARKER}` : redacted;
}
