/**
 * Reversible secret obfuscation for LLM context and tool calls (issue #1413).
 *
 * Opt-in via `secret_obfuscation` (`PI_SECRET_OBFUSCATION`, default `false`).
 * When enabled:
 * - Collects secrets at session startup from:
 *   1. Env vars with `_`-delimited secret tokens (`KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIALS?|PRIVATE|OAUTH`, len >= 8)
 *   2. Passwords embedded in URL credentials across all env vars (len >= 8)
 *   3. Optional `.pi/secrets.jsonc` (project) and `~/.pi/agent/secrets.jsonc` (global)
 *      supporting `obfuscate` (reversible) and `replace` (one-way) entries
 * - Scans provider-bound `context` messages and `tool_result` outputs with collected
 *   secrets + built-in credential regexes (Anthropic, OpenAI, GitHub, GitLab, AWS,
 *   Google, Slack, npm, Stripe, JWT, Bearer, PEM private keys, URL passwords),
 *   replacing matches with deterministic placeholders (`$$<LABEL>_<HASH>$$`) while
 *   protecting already-emitted placeholder spans from later literal/regex passes.
 * - Never mutates static system prompts (keeps prompt caches intact).
 * - Persists dynamically discovered placeholder mappings across `/reload` and cwd
 *   changes on `globalThis` (cleared on non-reload `session_shutdown`).
 * - Reversibly restores placeholders in model-authored `tool_call` arguments right
 *   before execution (never restoring one-way `replace` substitutions), and blocks
 *   calls if an unresolved reversible placeholder remains (preventing `$$` PID expansion).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import stripJsonComments from "strip-json-comments";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { createLogger, type Logger } from "../shared/logger.js";
import {
  addRedactionSpan,
  collectRegexMatches,
  DEFAULT_MAX_REDACTION_SPANS,
  DEFAULT_MAX_REGEX_MATCHES,
  renderRedactionSpans,
  type RedactionSpan,
} from "../shared/redaction-spans.js";
import {
  BUILTIN_CREDENTIAL_RULES,
  isIgnoredEnvName,
  MIN_SECRET_LENGTH,
  SECRET_ENV_NAME_RE,
  URL_CREDENTIAL_EXTRACT_RE,
} from "../shared/secret-patterns.mjs";
import { getSetting } from "./project-settings.js";

export { MIN_SECRET_LENGTH };

const defaultLog = createLogger("secret-obfuscation");

const PLACEHOLDER_TOKEN_RE = /\$\$[A-Z0-9]+_[a-f0-9]{10,64}\$\$/g;
const PLACEHOLDER_AT_RE = /^\$\$[A-Z0-9]+_[a-f0-9]{10,64}\$\$/;
const PLACEHOLDER_EXACT_RE = /^\$\$[A-Z0-9]+_[a-f0-9]{10,64}\$\$$/;
const TRUNCATED_REDACTION_MARKER = "[REDACTED:TRUNCATED]";

// ── Process-lifetime dynamic placeholder store (survives /reload & cwd changes) ──

const DYNAMIC_STORE_SYMBOL = Symbol.for("pi-config.secretObfuscationDynamicStore.v1");
const DEFAULT_VAULT_BUCKET = "__process__";

type DynamicMappingBucket = Map<string, string>; // placeholder -> secret

function getDynamicStore(): Map<string, DynamicMappingBucket> {
  const g = globalThis as Record<symbol, Map<string, DynamicMappingBucket> | undefined>;
  let store = g[DYNAMIC_STORE_SYMBOL];
  if (!store) {
    store = new Map();
    g[DYNAMIC_STORE_SYMBOL] = store;
  }
  return store;
}

function dynamicBucketKey(sessionId?: string | null): string {
  return typeof sessionId === "string" && sessionId.trim() !== "" ? sessionId : DEFAULT_VAULT_BUCKET;
}

/** Clear persisted dynamic secret mappings (called on non-reload session_shutdown and in tests). */
export function clearDynamicSecretStore(sessionId?: string | null): void {
  const store = getDynamicStore();
  if (sessionId === undefined) {
    store.clear();
    return;
  }
  store.delete(dynamicBucketKey(sessionId));
}

export interface SecretConfigEntry {
  /** Exact literal secret string to match. */
  value?: string;
  /** Regular expression pattern source to match. */
  pattern?: string;
  /** Optional RegExp flags (e.g. `"i"`); `"g"` is always added automatically. */
  flags?: string;
  /** Label used in `$$<LABEL>_<HASH>$$` placeholders (obfuscate mode). */
  label?: string;
  /** `"obfuscate"` (default, reversible) or `"replace"` (one-way, never restored). */
  mode?: "obfuscate" | "replace";
  /** Replacement text for `"replace"` mode (default `"[REDACTED]"`). */
  replacement?: string;
}

export interface SecretVaultOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Optional session ID used to retain dynamically discovered mappings across `/reload` and cwd changes. */
  sessionId?: string | null;
  /** Set `true` to seed/persist dynamically discovered mappings on `globalThis` (used by `registerSecretObfuscation`). */
  persistDynamicMappings?: boolean;
  /** Optional explicit config entries (in addition to `.pi/secrets.jsonc` / `~/.pi/agent/secrets.jsonc`). */
  entries?: SecretConfigEntry[];
  /** Set `false` to skip reading `.pi/secrets.jsonc` and `~/.pi/agent/secrets.jsonc` from disk. */
  loadConfigFiles?: boolean;
  log?: Logger;
}

interface CompiledReplaceLiteral {
  value: string;
  replacement: string;
}

interface CompiledReplaceRegex {
  regex: RegExp;
  replacement: string;
}

interface CompiledObfuscateRegex {
  label: string;
  regex: RegExp;
}

function normalizeLabel(raw: string | undefined, fallback = "SECRET"): string {
  const cleaned = (raw ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 24);
  return cleaned || fallback;
}

function compileGlobalRegex(pattern: string, flags?: string): RegExp | null {
  try {
    const allowed = new Set(["i", "m", "s", "u"]);
    const filtered = [...new Set((flags ?? "").split("").filter((f) => allowed.has(f)))];
    filtered.push("g");
    return new RegExp(pattern, filtered.join(""));
  } catch {
    return null;
  }
}

function isPlaceholderToken(value: string): boolean {
  return PLACEHOLDER_EXACT_RE.test(value);
}

interface TextInterval {
  start: number;
  end: number;
}

function findIntervalIndex(intervals: readonly TextInterval[], start: number): number {
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid].start < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function overlapsOccupied(intervals: readonly TextInterval[], start: number, end: number): boolean {
  const idx = findIntervalIndex(intervals, start);
  if (idx > 0 && intervals[idx - 1].end > start) return true;
  if (idx < intervals.length && intervals[idx].start < end) return true;
  return false;
}

function markOccupied(intervals: TextInterval[], start: number, end: number): void {
  const idx = findIntervalIndex(intervals, start);
  intervals.splice(idx, 0, { start, end });
}

/**
 * Scan every intact `$$<LABEL>_<HEX>$$` placeholder in `text` in linear time with no
 * match-count ceiling so late placeholders are never corrupted by subsequent literal passes.
 */
function collectExistingPlaceholderIntervals(text: string): TextInterval[] {
  const intervals: TextInterval[] = [];
  if (!text.includes("$$")) return intervals;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf("$$", pos);
    if (idx === -1) break;
    // Max placeholder length: "$$" (2) + label (<=24) + "_" (1) + sha256 hex (<=64) + "$$" (2) = 93
    const match = PLACEHOLDER_AT_RE.exec(text.slice(idx, idx + 128));
    if (match) {
      const end = idx + match[0].length;
      intervals.push({ start: idx, end });
      pos = end;
    } else {
      pos = idx + 2;
    }
  }
  return intervals;
}

/** Parse `.pi/secrets.jsonc` or `~/.pi/agent/secrets.jsonc`. Fail-soft on missing/malformed files. */
export function loadSecretsConfigFile(filePath: string, log: Logger = defaultLog): SecretConfigEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : null;
    if (!list) {
      log.warn("secrets_config_invalid_shape", { filePath });
      return [];
    }
    const entries: SecretConfigEntry[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const mode = obj.mode === "replace" ? "replace" : "obfuscate";
      const entry: SecretConfigEntry = { mode };
      if (typeof obj.value === "string" && obj.value.length > 0) entry.value = obj.value;
      if (typeof obj.pattern === "string" && obj.pattern.length > 0) entry.pattern = obj.pattern;
      if (typeof obj.flags === "string") entry.flags = obj.flags;
      if (typeof obj.label === "string") entry.label = obj.label;
      if (typeof obj.replacement === "string") entry.replacement = obj.replacement;
      if (entry.value !== undefined || entry.pattern !== undefined) {
        entries.push(entry);
      }
    }
    return entries;
  } catch (err) {
    log.warn("secrets_config_parse_failed", { filePath }, err);
    return [];
  }
}

/**
 * In-memory deterministic secret vault for a session.
 *
 * Maps secrets -> deterministic placeholders (`$$<LABEL>_<HASH>$$`) for outbound
 * provider traffic and placeholders -> original secrets for inbound `tool_call`
 * restoration. One-way `replace` rules are never stored in the reverse map.
 */
export class SecretVault {
  private readonly secretToPlaceholder = new Map<string, string>();
  private readonly placeholderToSecret = new Map<string, string>();
  private readonly replaceLiterals: CompiledReplaceLiteral[] = [];
  private readonly replaceRegexes: CompiledReplaceRegex[] = [];
  private readonly oneWayReplacements = new Set<string>(["[REDACTED]", TRUNCATED_REDACTION_MARKER]);
  private readonly obfuscateRegexes: CompiledObfuscateRegex[] = [];
  private readonly dynamicBucket: DynamicMappingBucket | null;
  private sortedLiterals: string[] = [];
  private literalsDirty = false;
  private readonly log: Logger;

  constructor(options: SecretVaultOptions = {}) {
    this.log = options.log ?? defaultLog;
    const env = options.env ?? process.env;
    const cwd = options.cwd;
    const home = options.homeDir ?? homedir();

    if (options.persistDynamicMappings) {
      const store = getDynamicStore();
      const key = dynamicBucketKey(options.sessionId);
      let bucket = store.get(key);
      if (!bucket) {
        bucket = new Map();
        store.set(key, bucket);
      }
      this.dynamicBucket = bucket;
    } else {
      this.dynamicBucket = null;
    }

    // 1. Collect explicit & config-file entries first so one-way `replace` rules
    //    take precedence over reversible env collection if the same secret overlaps.
    const configEntries: SecretConfigEntry[] = [];
    if (options.loadConfigFiles !== false) {
      const globalPath = join(home, ".pi", "agent", "secrets.jsonc");
      configEntries.push(...loadSecretsConfigFile(globalPath, this.log));
      if (cwd) {
        const projectPath = join(cwd, ".pi", "secrets.jsonc");
        configEntries.push(...loadSecretsConfigFile(projectPath, this.log));
      }
    }
    if (options.entries) {
      configEntries.push(...options.entries);
    }

    const oneWayValues = new Set<string>();
    for (const entry of configEntries) {
      const mode = entry.mode ?? "obfuscate";
      if (mode === "replace") {
        const replacement = entry.replacement ?? "[REDACTED]";
        if (replacement) this.oneWayReplacements.add(replacement);
        if (entry.value && entry.value.length > 0) {
          this.replaceLiterals.push({ value: entry.value, replacement });
          oneWayValues.add(entry.value);
        }
        if (entry.pattern && entry.pattern.length > 0) {
          const compiled = compileGlobalRegex(entry.pattern, entry.flags);
          if (compiled) {
            this.replaceRegexes.push({ regex: compiled, replacement });
          } else {
            this.log.warn("secrets_config_invalid_regex", { label: entry.label ?? "replace" });
          }
        }
        continue;
      }

      // Reversible obfuscate mode
      const label = normalizeLabel(entry.label, "CUSTOM");
      if (entry.value) {
        if (entry.value.length >= MIN_SECRET_LENGTH && !oneWayValues.has(entry.value)) {
          this.registerSecret(entry.value, label);
        } else {
          this.log.debug("secrets_config_short_value_skipped", { label, minLength: MIN_SECRET_LENGTH });
        }
      }
      if (entry.pattern) {
        const compiled = compileGlobalRegex(entry.pattern, entry.flags);
        if (compiled) {
          this.obfuscateRegexes.push({ label, regex: compiled });
        } else {
          this.log.warn("secrets_config_invalid_regex", { label });
        }
      }
    }

    // Sort one-way literal replacements longest-first to avoid partial substring clobbering.
    this.replaceLiterals.sort((a, b) => b.value.length - a.value.length);

    // 2. Seed any previously discovered dynamic placeholder->secret mappings so
    //    rebuilds after `/reload` or cwd changes still restore existing placeholders.
    if (this.dynamicBucket) {
      for (const [placeholder, secret] of this.dynamicBucket) {
        if (oneWayValues.has(secret) || this.oneWayReplacements.has(placeholder)) continue;
        if (!this.placeholderToSecret.has(placeholder) && !this.secretToPlaceholder.has(secret)) {
          this.placeholderToSecret.set(placeholder, secret);
          this.secretToPlaceholder.set(secret, placeholder);
          this.literalsDirty = true;
        }
      }
    }

    // 3. Collect secrets from environment variables.
    let envSecretCount = 0;
    let urlPasswordCount = 0;
    for (const [name, value] of Object.entries(env)) {
      if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) continue;
      if (isIgnoredEnvName(name)) continue;

      if (SECRET_ENV_NAME_RE.test(name) && !oneWayValues.has(value)) {
        if (this.registerSecret(value, normalizeLabel(name, "ENV"))) {
          envSecretCount++;
        }
      }

      // Extract passwords embedded in URL credentials across ANY env var.
      const { matches: urlMatches } = collectRegexMatches(value, URL_CREDENTIAL_EXTRACT_RE);
      for (const m of urlMatches) {
        const password = m[1];
        if (password && password.length >= MIN_SECRET_LENGTH && !oneWayValues.has(password)) {
          if (this.registerSecret(password, normalizeLabel(name, "URLPASS"))) {
            urlPasswordCount++;
          }
        }
      }
    }

    this.log.info("secret_vault_initialized", {
      envSecrets: envSecretCount,
      urlPasswords: urlPasswordCount,
      reversibleTotal: this.secretToPlaceholder.size,
      replaceLiterals: this.replaceLiterals.length,
      replaceRegexes: this.replaceRegexes.length,
      customObfuscateRegexes: this.obfuscateRegexes.length,
    });
  }

  /** Number of registered reversible secrets (for telemetry & tests). */
  get reversibleCount(): number {
    return this.secretToPlaceholder.size;
  }

  /** Register a secret and return its deterministic placeholder (or existing placeholder). */
  registerSecret(secret: string, label = "SECRET"): string | null {
    if (
      secret.length < MIN_SECRET_LENGTH ||
      isPlaceholderToken(secret) ||
      this.oneWayReplacements.has(secret)
    ) {
      return null;
    }
    const existing = this.secretToPlaceholder.get(secret);
    if (existing) return existing;

    const cleanLabel = normalizeLabel(label);
    const fullHash = createHash("sha256").update(secret).digest("hex");
    let hashLen = 10;
    let placeholder = `$$${cleanLabel}_${fullHash.slice(0, hashLen)}$$`;
    while (
      this.placeholderToSecret.has(placeholder) &&
      this.placeholderToSecret.get(placeholder) !== secret &&
      hashLen < fullHash.length
    ) {
      hashLen += 4;
      placeholder = `$$${cleanLabel}_${fullHash.slice(0, hashLen)}$$`;
    }

    this.secretToPlaceholder.set(secret, placeholder);
    this.placeholderToSecret.set(placeholder, secret);
    if (this.dynamicBucket) {
      this.dynamicBucket.set(placeholder, secret);
    }
    this.literalsDirty = true;
    return placeholder;
  }

  /** Look up the placeholder for a registered secret (if any). */
  getPlaceholder(secret: string): string | undefined {
    return this.secretToPlaceholder.get(secret);
  }

  /** Look up the original secret for a placeholder (undefined for one-way or unknown tokens). */
  getSecret(placeholder: string): string | undefined {
    return this.placeholderToSecret.get(placeholder);
  }

  /** True if `token` was intentionally emitted by a one-way `replace` rule. */
  isOneWayReplacement(token: string): boolean {
    return this.oneWayReplacements.has(token);
  }

  private getSortedLiterals(): string[] {
    if (this.literalsDirty) {
      this.sortedLiterals = [...this.secretToPlaceholder.keys()].sort((a, b) => b.length - a.length);
      this.literalsDirty = false;
    }
    return this.sortedLiterals;
  }

  /**
   * Obfuscate secrets in `text` via bounded span collection and single-pass rendering:
   * protects existing intact placeholder spans first, then applies one-way replacements,
   * known reversible literals, built-in credential regexes, and custom reversible regexes
   * without mutating intermediate text or corrupting placeholder boundaries.
   *
   * Fails closed on span or iteration cap exhaustion by truncating the unscanned tail
   * to `[REDACTED:TRUNCATED]` so secrets past the cap never reach the model.
   */
  obfuscateText(text: string): string {
    if (!text) return text;

    // 0. Protect every intact `$$<LABEL>_<HEX>$$` placeholder in linear time (unbounded count).
    const occupied = collectExistingPlaceholderIntervals(text);
    const spans: RedactionSpan[] = [];
    let spanCapWarned = false;
    let effectiveEnd = text.length;
    let truncated = false;

    const truncateAt = (offset: number): void => {
      truncated = true;
      effectiveEnd = Math.min(effectiveEnd, Math.max(0, offset));
    };

    const warnSpanCapOnce = (): void => {
      if (spanCapWarned) return;
      spanCapWarned = true;
      this.log.warn("secret_obfuscation_span_cap_reached", {
        cap: DEFAULT_MAX_REDACTION_SPANS,
        textLength: text.length,
      });
    };

    const claimSpan = (start: number, end: number, replacement: string): boolean => {
      if (start >= effectiveEnd) return false;
      if (overlapsOccupied(occupied, start, end)) return false;
      if (spans.length >= DEFAULT_MAX_REDACTION_SPANS) {
        warnSpanCapOnce();
        truncateAt(start);
        return false;
      }
      if (!addRedactionSpan(spans, { start, end, replacement }, DEFAULT_MAX_REDACTION_SPANS, text.length)) {
        return false;
      }
      markOccupied(occupied, start, end);
      return true;
    };

    const currentScanText = (): string => (effectiveEnd < text.length ? text.slice(0, effectiveEnd) : text);

    const collectLiteral = (needle: string, replacement: string): void => {
      if (!needle || effectiveEnd === 0) return;
      const scanText = currentScanText();
      if (!scanText.includes(needle)) return;
      let pos = 0;
      let iterations = 0;
      while (pos <= scanText.length - needle.length) {
        const idx = scanText.indexOf(needle, pos);
        if (idx === -1 || idx >= effectiveEnd) break;
        iterations++;
        if (iterations > DEFAULT_MAX_REGEX_MATCHES) {
          this.log.warn("secret_obfuscation_literal_cap_reached", {
            cap: DEFAULT_MAX_REGEX_MATCHES,
            needleLength: needle.length,
          });
          truncateAt(idx);
          break;
        }
        const end = idx + needle.length;
        if (overlapsOccupied(occupied, idx, end)) {
          pos = idx + 1;
          continue;
        }
        if (spans.length >= DEFAULT_MAX_REDACTION_SPANS) {
          warnSpanCapOnce();
          truncateAt(idx);
          break;
        }
        if (claimSpan(idx, end, replacement)) {
          pos = end;
        } else {
          pos = idx + 1;
        }
      }
    };

    // 1. One-way `replace` literals (longest-first; never added to reverse map).
    for (const rule of this.replaceLiterals) {
      if (effectiveEnd === 0) break;
      collectLiteral(rule.value, rule.replacement);
    }

    // 2. One-way `replace` regexes (never added to reverse map).
    for (const rule of this.replaceRegexes) {
      if (effectiveEnd === 0) break;
      const { matches, truncated: regexTruncated } = collectRegexMatches(currentScanText(), rule.regex);
      if (regexTruncated) {
        const last = matches[matches.length - 1];
        truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
      }
      for (const m of matches) {
        const start = m.index;
        if (start >= effectiveEnd) break;
        const end = start + m[0].length;
        if (end <= start || overlapsOccupied(occupied, start, end)) continue;
        if (!claimSpan(start, end, rule.replacement) && spans.length >= DEFAULT_MAX_REDACTION_SPANS) {
          break;
        }
      }
    }

    // 3. Known literal reversible secrets (longest-first, strictly outside occupied spans).
    const literals = this.getSortedLiterals();
    for (const secret of literals) {
      if (effectiveEnd === 0) break;
      collectLiteral(secret, this.secretToPlaceholder.get(secret)!);
    }

    // 4. Built-in credential regexes (dynamically register newly seen secrets outside occupied spans).
    for (const rule of BUILTIN_CREDENTIAL_RULES) {
      if (effectiveEnd === 0) break;
      const { matches, truncated: regexTruncated } = collectRegexMatches(currentScanText(), rule.regex);
      if (regexTruncated) {
        const last = matches[matches.length - 1];
        truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
      }
      for (const m of matches) {
        let secret: string;
        let start: number;
        let end: number;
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
        if (start >= effectiveEnd) break;
        if (!secret || secret.length < MIN_SECRET_LENGTH || isPlaceholderToken(secret)) continue;
        if (overlapsOccupied(occupied, start, end)) continue;
        if (spans.length >= DEFAULT_MAX_REDACTION_SPANS) {
          warnSpanCapOnce();
          truncateAt(start);
          break;
        }
        const placeholder = this.registerSecret(secret, rule.label);
        if (placeholder) {
          claimSpan(start, end, placeholder);
        }
      }
    }

    // 5. Custom reversible regexes from secrets.jsonc (strictly outside occupied spans).
    for (const rule of this.obfuscateRegexes) {
      if (effectiveEnd === 0) break;
      const { matches, truncated: regexTruncated } = collectRegexMatches(currentScanText(), rule.regex);
      if (regexTruncated) {
        const last = matches[matches.length - 1];
        truncateAt(last ? last.index + Math.max(1, last[0].length) : 0);
      }
      for (const m of matches) {
        const secret = m[0];
        const start = m.index;
        if (start >= effectiveEnd) break;
        const end = start + secret.length;
        if (!secret || secret.length < MIN_SECRET_LENGTH || isPlaceholderToken(secret)) continue;
        if (overlapsOccupied(occupied, start, end)) continue;
        if (spans.length >= DEFAULT_MAX_REDACTION_SPANS) {
          warnSpanCapOnce();
          truncateAt(start);
          break;
        }
        const placeholder = this.registerSecret(secret, rule.label);
        if (placeholder) {
          claimSpan(start, end, placeholder);
        }
      }
    }

    if (truncated) {
      let cutoff = effectiveEnd;
      for (const s of spans) {
        if (s.start < cutoff && s.end > cutoff) {
          cutoff = s.start;
        }
      }
      const keptSpans = spans.filter((s) => s.end <= cutoff);
      const prefix = cutoff > 0 ? renderRedactionSpans(text.slice(0, cutoff), keptSpans) : "";
      return `${prefix}${TRUNCATED_REDACTION_MARKER}`;
    }

    if (spans.length === 0) return text;
    return renderRedactionSpans(text, spans);
  }

  /** Reversibly restore placeholders in `text`. One-way replacements and unknown tokens stay untouched. */
  restoreText(text: string): string {
    if (!text || !text.includes("$$") || this.placeholderToSecret.size === 0) return text;
    PLACEHOLDER_TOKEN_RE.lastIndex = 0;
    return text.replace(PLACEHOLDER_TOKEN_RE, (token) => this.placeholderToSecret.get(token) ?? token);
  }

  /** Collect any `$$<LABEL>_<HEX>$$` tokens in `input` that were NOT restored and are NOT one-way replacements. */
  findUnresolvedPlaceholders(input: unknown, seen = new WeakSet<object>(), out: string[] = []): string[] {
    if (typeof input === "string") {
      if (!input.includes("$$")) return out;
      PLACEHOLDER_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PLACEHOLDER_TOKEN_RE.exec(input)) !== null) {
        const token = m[0];
        if (!this.placeholderToSecret.has(token) && !this.oneWayReplacements.has(token)) {
          if (!out.includes(token)) out.push(token);
        }
      }
      return out;
    }
    if (!input || typeof input !== "object") return out;
    if (seen.has(input)) return out;
    seen.add(input);
    if (Array.isArray(input)) {
      for (const el of input) this.findUnresolvedPlaceholders(el, seen, out);
      return out;
    }
    for (const val of Object.values(input as Record<string, unknown>)) {
      this.findUnresolvedPlaceholders(val, seen, out);
    }
    return out;
  }

  /** Copy-on-write recursive obfuscation for arbitrary JSON-like values (e.g. structuredContent, toolCall args). */
  obfuscateValue<T>(value: T): { value: T; changed: boolean } {
    if (typeof value === "string") {
      const next = this.obfuscateText(value);
      return next === value ? { value, changed: false } : { value: next as unknown as T, changed: true };
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const res = this.obfuscateValue(item);
        if (res.changed) changed = true;
        return res.value;
      });
      return changed ? { value: out as unknown as T, changed: true } : { value, changed: false };
    }
    if (value && typeof value === "object") {
      let changed = false;
      const src = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(src)) {
        const res = this.obfuscateValue(v);
        if (res.changed) changed = true;
        out[k] = res.value;
      }
      return changed ? { value: out as T, changed: true } : { value, changed: false };
    }
    return { value, changed: false };
  }

  /**
   * Mutate a tool_call `event.input` object in place to restore reversible placeholders
   * before tool execution. Never restores one-way `replace` values.
   */
  restoreToolInput(input: unknown, seen = new WeakSet<object>()): boolean {
    if (!input || typeof input !== "object" || this.placeholderToSecret.size === 0) return false;
    if (seen.has(input)) return false;
    seen.add(input);

    let changed = false;
    if (Array.isArray(input)) {
      for (let i = 0; i < input.length; i++) {
        const el = input[i];
        if (typeof el === "string") {
          const restored = this.restoreText(el);
          if (restored !== el) {
            input[i] = restored;
            changed = true;
          }
        } else if (el && typeof el === "object") {
          if (this.restoreToolInput(el, seen)) changed = true;
        }
      }
      return changed;
    }

    const record = input as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const val = record[key];
      if (typeof val === "string") {
        const restored = this.restoreText(val);
        if (restored !== val) {
          record[key] = restored;
          changed = true;
        }
      } else if (val && typeof val === "object") {
        if (this.restoreToolInput(val, seen)) changed = true;
      }
    }
    return changed;
  }

  /** Copy-on-write obfuscation of tool_result content blocks and optional structuredContent. */
  obfuscateToolResult(
    content: readonly (TextContent | ImageContent)[],
    structuredContent?: unknown,
  ): {
    content: (TextContent | ImageContent)[];
    structuredContent: unknown;
    changed: boolean;
  } {
    let changed = false;
    const nextContent = content.map((block) => {
      if (block && block.type === "text" && typeof block.text === "string") {
        const obfuscated = this.obfuscateText(block.text);
        if (obfuscated !== block.text) {
          changed = true;
          return { ...block, text: obfuscated };
        }
      }
      return block;
    });

    let nextStructured = structuredContent;
    if (structuredContent !== undefined) {
      const res = this.obfuscateValue(structuredContent);
      if (res.changed) {
        changed = true;
        nextStructured = res.value;
      }
    }

    return {
      content: changed ? nextContent : (content as (TextContent | ImageContent)[]),
      structuredContent: nextStructured,
      changed,
    };
  }

  /**
   * Copy-on-write obfuscation of provider-bound conversation messages.
   * Explicitly skips any `system` message so static system prompts are NEVER mutated.
   */
  obfuscateMessages(messages: readonly AgentMessage[]): {
    messages: AgentMessage[];
    changed: boolean;
  } {
    let changed = false;
    const nextMessages = messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;
      const anyMsg = msg as Record<string, unknown>;

      // Never mutate static system prompts (preserves prompt cache stability).
      if (anyMsg.role === "system") return msg;

      let msgChanged = false;
      let nextContent = anyMsg.content;

      if (typeof anyMsg.content === "string") {
        const obf = this.obfuscateText(anyMsg.content);
        if (obf !== anyMsg.content) {
          nextContent = obf;
          msgChanged = true;
        }
      } else if (Array.isArray(anyMsg.content)) {
        let blocksChanged = false;
        const mappedBlocks = anyMsg.content.map((block: any) => {
          if (!block || typeof block !== "object") return block;
          if (block.type === "text" && typeof block.text === "string") {
            const obf = this.obfuscateText(block.text);
            if (obf !== block.text) {
              blocksChanged = true;
              return { ...block, text: obf };
            }
          } else if (block.type === "thinking" && typeof block.thinking === "string") {
            const obf = this.obfuscateText(block.thinking);
            if (obf !== block.thinking) {
              blocksChanged = true;
              return { ...block, thinking: obf };
            }
          } else if (block.type === "toolCall" && block.arguments !== undefined) {
            const res = this.obfuscateValue(block.arguments);
            if (res.changed) {
              blocksChanged = true;
              return { ...block, arguments: res.value };
            }
          }
          return block;
        });
        if (blocksChanged) {
          nextContent = mappedBlocks;
          msgChanged = true;
        }
      }

      let nextStructured = anyMsg.structuredContent;
      if (anyMsg.structuredContent !== undefined) {
        const res = this.obfuscateValue(anyMsg.structuredContent);
        if (res.changed) {
          nextStructured = res.value;
          msgChanged = true;
        }
      }

      // bashExecution messages may store `command` / `output` directly.
      let nextCommand = anyMsg.command;
      if (typeof anyMsg.command === "string") {
        const obf = this.obfuscateText(anyMsg.command);
        if (obf !== anyMsg.command) {
          nextCommand = obf;
          msgChanged = true;
        }
      }
      let nextOutput = anyMsg.output;
      if (typeof anyMsg.output === "string") {
        const obf = this.obfuscateText(anyMsg.output);
        if (obf !== anyMsg.output) {
          nextOutput = obf;
          msgChanged = true;
        }
      }

      if (!msgChanged) return msg;
      changed = true;
      const cloned: Record<string, unknown> = { ...anyMsg };
      if (nextContent !== anyMsg.content) cloned.content = nextContent;
      if (nextStructured !== anyMsg.structuredContent) cloned.structuredContent = nextStructured;
      if (nextCommand !== anyMsg.command) cloned.command = nextCommand;
      if (nextOutput !== anyMsg.output) cloned.output = nextOutput;
      return cloned as unknown as AgentMessage;
    });

    return {
      messages: changed ? nextMessages : (messages as AgentMessage[]),
      changed,
    };
  }
}

export function createSecretVault(options: SecretVaultOptions = {}): SecretVault {
  return new SecretVault(options);
}

export interface RegisterSecretObfuscationOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  log?: Logger;
}

function sessionIdOf(ctx: any): string | null {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() !== "" ? id : null;
  } catch {
    return null;
  }
}

/**
 * Register reversible secret obfuscation hooks on the Pi extension API:
 * - `session_start`: collect secrets when `secret_obfuscation` is enabled (retaining dynamic mappings across reload/cwd changes)
 * - `session_shutdown`: clear persisted dynamic mappings unless `reason === "reload"`
 * - `tool_call`: restore placeholders in `event.input` before enforcement/execution; block unresolved placeholders
 * - `tool_result`: obfuscate tool outputs before persistence/spill/LLM delivery
 * - `context`: obfuscate provider-bound conversation messages (never system prompts)
 */
export function registerSecretObfuscation(
  pi: ExtensionAPI,
  options: RegisterSecretObfuscationOptions = {},
): {
  getVault: () => SecretVault | null;
  obfuscateToolResult: (content: readonly (TextContent | ImageContent)[], ctx: any) => (TextContent | ImageContent)[];
} {
  const log = options.log ?? defaultLog;
  let vault: SecretVault | null = null;
  let vaultCwd: string | null = null;
  let vaultSessionKey: string | null = null;

  function ensureVault(ctx: any): SecretVault | null {
    const cwd = ctx.cwd;
    if (!getSetting(cwd, "secret_obfuscation")) {
      return null;
    }
    const sid = sessionIdOf(ctx);
    const key = dynamicBucketKey(sid);
    if (!vault || vaultCwd !== cwd || vaultSessionKey !== key) {
      vault = new SecretVault({
        cwd,
        env: options.env,
        homeDir: options.homeDir,
        sessionId: sid,
        persistDynamicMappings: true,
        log,
      });
      vaultCwd = cwd;
      vaultSessionKey = key;
    }
    return vault;
  }

  pi.on("session_start", (_event, ctx) => {
    vault = null;
    vaultCwd = null;
    vaultSessionKey = null;
    if (getSetting(ctx.cwd, "secret_obfuscation")) {
      const sid = sessionIdOf(ctx);
      vault = new SecretVault({
        cwd: ctx.cwd,
        env: options.env,
        homeDir: options.homeDir,
        sessionId: sid,
        persistDynamicMappings: true,
        log,
      });
      vaultCwd = ctx.cwd;
      vaultSessionKey = dynamicBucketKey(sid);
    }
  });

  pi.on("session_shutdown", (event: any, ctx: any) => {
    if (event?.reason === "reload") return;
    clearDynamicSecretStore(sessionIdOf(ctx));
    vault = null;
    vaultCwd = null;
    vaultSessionKey = null;
  });

  pi.on("tool_call", (event, ctx) => {
    const activeVault = ensureVault(ctx);
    if (!activeVault) return undefined;
    const input = (event as { input?: unknown }).input;
    const restored = activeVault.restoreToolInput(input);
    const toolName = (event as { toolName?: string }).toolName ?? "unknown";
    if (restored) {
      log.debug("secret_obfuscation_tool_call_restored", { toolName });
    }
    const unresolved = activeVault.findUnresolvedPlaceholders(input);
    if (unresolved.length > 0) {
      log.warn("secret_obfuscation_unresolved_placeholder_blocked", {
        toolName,
        count: unresolved.length,
        placeholders: unresolved,
      });
      return {
        block: true,
        reason: `⛔ Unresolved secret placeholder (${unresolved.join(", ")}) could not be restored in ${toolName} arguments. Refusing to pass literal placeholder tokens to tool execution (in bash, $$ would expand to the shell PID). Re-read the source or re-supply the credential.`,
      };
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx): ToolResultEventResult | undefined => {
    const activeVault = ensureVault(ctx);
    if (!activeVault) return undefined;
    const content = Array.isArray(event.content) ? event.content : [];
    const res = activeVault.obfuscateToolResult(content, event.structuredContent);
    if (!res.changed) return undefined;
    log.debug("secret_obfuscation_tool_result_redacted", {
      toolName: event.toolName,
      reversibleTotal: activeVault.reversibleCount,
    });
    const out: ToolResultEventResult = { content: res.content };
    if (res.structuredContent !== undefined) {
      out.structuredContent = res.structuredContent as ToolResultEventResult["structuredContent"];
    }
    return out;
  });

  pi.on("context", (event, ctx) => {
    const activeVault = ensureVault(ctx);
    if (!activeVault) return undefined;
    const res = activeVault.obfuscateMessages(event.messages);
    if (!res.changed) return undefined;
    log.debug("secret_obfuscation_context_redacted", {
      messageCount: res.messages.length,
      reversibleTotal: activeVault.reversibleCount,
    });
    return { messages: res.messages };
  });

  return {
    getVault: () => vault,
    obfuscateToolResult: (content, ctx) => {
      const activeVault = ensureVault(ctx);
      if (!activeVault) return [...content];
      const res = activeVault.obfuscateToolResult(content);
      return res.changed ? res.content : [...content];
    },
  };
}
