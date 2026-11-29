/**
 * Provenance pending merge, user-message quote verification, and secret guard
 * for project memory (#1399, #1579).
 *
 * - Stores pending provenance in `.pi/data/state.db` (`kv_state` key
 *   `"memory-provenance"`) and ingests dream-written sidecar files
 *   (`.pi/memory/provenance-pending.jsonl` or legacy `.json`).
 * - Verifies `supportQuote` provenance against recent real user messages
 *   (never tool results or assistant messages) with normalized matching.
 * - Detects raw credentials, API keys, and payment card numbers (reusing
 *   `extensions/shared/secret-patterns.mjs`) without leaking matched values.
 *
 * Sidecar shape per line:
 * `{ entries: [{ category, text, sourceSession?, derivedFrom?, informs?, supportQuote?, supportVerified? }] }`
 */

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../shared/logger.js";
import { BUILTIN_CREDENTIAL_RULES } from "../shared/secret-patterns.mjs";
import { loadScores, type MemoryCategory } from "./memory-scoring.js";
import { applyEntryProvenance } from "./memory-store.js";
import {
  createSqliteStateStore,
  getProjectStateDbPath,
  parseLastValidLine,
  type SqliteStateStore,
} from "./state-db.js";
import { getProjectMemoryDir } from "./utils.js";

const log = createLogger("memory");

export const MAX_SUPPORT_QUOTE_CHARS = 400;
export const MIN_SUPPORT_QUOTE_CHARS = 8;
const MAX_TRACKED_USER_MESSAGES = 50;

const QUOTE_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "for",
  "from", "had", "has", "have", "he", "her", "his", "if", "in", "is", "it",
  "its", "me", "my", "no", "not", "of", "ok", "on", "or", "our", "out",
  "please", "pls", "she", "so", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "to", "us", "was", "we", "were", "what",
  "when", "who", "will", "with", "yes", "you", "your",
]);

/** Local metadata/self tools whose outputs are not untrusted external content. */
const TRUSTED_MEMORY_SELF_TOOLS = new Set([
  "memory_search",
  "memory_reinforce",
  "memory_add",
  "memory_remove",
  "memory_edit",
  "memory_reflect",
  "memory_topics",
  "memory_consolidate",
  "memory_dream",
  "ask_user",
  "settings_get",
  "settings_set",
  "TaskList",
  "TaskGet",
  "TaskCreate",
  "TaskUpdate",
  "TaskBulkCreate",
  "TaskBulkUpdate",
  "TaskBulkDelete",
  "session_status",
  "async_status",
  "worktree_status",
  "list_models",
]);

export interface ProvenancePendingItem {
  category: MemoryCategory | string;
  text: string;
  sourceSession?: string;
  derivedFrom?: string;
  informs?: string[];
  supportQuote?: string;
  supportVerified?: boolean;
}

export interface ProvenancePendingFile {
  entries: ProvenancePendingItem[];
}

export interface SecretDetectionResult {
  matched: boolean;
  label: string | null;
}

export interface ProvenanceSessionSnapshot {
  userMessages: readonly string[];
  sawUntrustedToolOutput: boolean;
  lastUntrustedTool?: string;
}

export interface MemoryProvenanceSummary {
  verifiedQuotes: number;
  unverifiedQuotes: number;
  withSourceSession: number;
}

// ── Secret detection (reuses shared secret-patterns.mjs + Luhn card check) ─

const CARD_CANDIDATE_RE =
  /(?<!\d)(?:\d{4}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?|\d{4}[ -]?\d{6}[ -]?\d{5}|\d{13,19})(?!\d)/g;

/** Check major payment card IIN prefixes to avoid false positives on timestamps/IDs. */
function hasKnownCardIinPrefix(digits: string): boolean {
  const len = digits.length;
  if (len < 13 || len > 19) return false;
  if (digits.startsWith("4") && (len === 13 || len === 16 || len === 19)) return true; // Visa
  const p2 = Number(digits.slice(0, 2));
  const p3 = Number(digits.slice(0, 3));
  const p4 = Number(digits.slice(0, 4));
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return len === 16; // Mastercard
  if ((p2 === 34 || p2 === 37) && len === 15) return true; // Amex
  if ((p4 === 6011 || (p3 >= 644 && p3 <= 649) || p2 === 65) && (len === 16 || len === 19)) return true; // Discover
  if (p4 >= 3528 && p4 <= 3589 && len >= 16 && len <= 19) return true; // JCB
  if (((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38) && (len === 14 || len === 16)) return true; // Diners
  return false;
}

/** Standard Luhn checksum validation for payment card numbers. */
function passesLuhnCheck(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function containsPaymentCardNumber(text: string): boolean {
  CARD_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CARD_CANDIDATE_RE.exec(text)) !== null) {
    const digits = match[0].replace(/[ -]/g, "");
    if (hasKnownCardIinPrefix(digits) && passesLuhnCheck(digits)) {
      CARD_CANDIDATE_RE.lastIndex = 0;
      return true;
    }
  }
  CARD_CANDIDATE_RE.lastIndex = 0;
  return false;
}

/**
 * Detect raw credentials, API keys, tokens, private keys, URL passwords, or
 * payment card numbers in candidate memory text. Never returns or logs the
 * matched secret value — only the pattern label.
 */
export function detectMemorySecret(text: string): SecretDetectionResult {
  if (!text || typeof text !== "string") {
    return { matched: false, label: null };
  }
  for (const rule of BUILTIN_CREDENTIAL_RULES) {
    rule.regex.lastIndex = 0;
    const hit = rule.regex.test(text);
    rule.regex.lastIndex = 0;
    if (hit) {
      return { matched: true, label: rule.label };
    }
  }
  if (containsPaymentCardNumber(text)) {
    return { matched: true, label: "CARDNUMBER" };
  }
  return { matched: false, label: null };
}

// ── User-message quote verification (#1579) ────────────────────────────────

/**
 * Normalize text for quote verification:
 * - NFD decompose and strip combining diacritics/accents
 * - Strip straight and curly quotes/apostrophes so typographic and ASCII quotes match
 * - Lowercase
 * - Collapse all whitespace and line breaks to a single space
 */
export function normalizeQuoteText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['"\u2018\u2019\u201A\u201B\u2032\u201C\u201D\u201E\u201F\u2033]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function extractQuoteContentTokens(text: string): Set<string> {
  const tokens = normalizeQuoteText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !QUOTE_STOP_WORDS.has(t));
  return new Set(tokens);
}

/**
 * Verify that `quote` (min 8 chars / non-trivial, max 400 chars) appears in at
 * least one real user message in `userMessages`, ignoring case, accents,
 * whitespace, line breaks, and straight/curly quote differences.
 */
export function verifySupportQuote(
  quote: string,
  userMessages: readonly string[],
): boolean {
  if (typeof quote !== "string" || !Array.isArray(userMessages) || userMessages.length === 0) {
    return false;
  }
  const trimmed = quote.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SUPPORT_QUOTE_CHARS) {
    return false;
  }
  const normalizedQuote = normalizeQuoteText(trimmed);
  if (normalizedQuote.length < MIN_SUPPORT_QUOTE_CHARS) return false;
  const words = normalizedQuote.split(/\s+/).filter(Boolean);
  // Reject trivial one-word quotes unless it's a substantial single token (>=12 chars).
  if (words.length < 2 && normalizedQuote.length < 12) return false;

  for (const msg of userMessages) {
    if (typeof msg !== "string" || !msg) continue;
    if (normalizeQuoteText(msg).includes(normalizedQuote)) {
      return true;
    }
  }
  return false;
}

/**
 * Check that a verified user quote has meaningful lexical overlap with the
 * memory text being saved, preventing an unrelated real user quote from
 * bypassing the unverified-quote check (#1579).
 */
export function quoteSupportsMemoryText(quote: string, memoryText: string): boolean {
  const quoteTokens = extractQuoteContentTokens(quote);
  const memTokens = extractQuoteContentTokens(memoryText);
  if (quoteTokens.size === 0 || memTokens.size === 0) return false;
  let shared = 0;
  for (const tok of memTokens) {
    if (quoteTokens.has(tok)) shared++;
  }
  if (shared === 0) return false;
  const required = memTokens.size <= 2 ? 1 : Math.max(1, Math.min(2, Math.ceil(memTokens.size * 0.25)));
  return shared >= required;
}

/**
 * If candidate memory `text` matches a recent user message (within the 400-char
 * quote limit), return the trimmed quote; otherwise null.
 */
export function findMatchingUserQuote(
  text: string,
  userMessages: readonly string[],
): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_SUPPORT_QUOTE_CHARS) return null;
  return verifySupportQuote(trimmed, userMessages) ? trimmed : null;
}

// ── Session user-message & untrusted-tool-output tracker (#1579) ───────────

interface SessionProvenanceState {
  userMessages: string[];
  sawUntrustedToolOutput: boolean;
  lastUntrustedTool?: string;
}

const DEFAULT_SESSION_KEY = "__default__";
const sessionProvenanceStates = new Map<string, SessionProvenanceState>();

function resolveSessionKey(sessionKey?: string): string {
  return sessionKey && sessionKey.trim() ? sessionKey.trim() : DEFAULT_SESSION_KEY;
}

function getOrCreateSessionState(sessionKey?: string): SessionProvenanceState {
  const key = resolveSessionKey(sessionKey);
  let state = sessionProvenanceStates.get(key);
  if (!state) {
    state = { userMessages: [], sawUntrustedToolOutput: false };
    sessionProvenanceStates.set(key, state);
  }
  return state;
}

/** True when `toolName` is a trusted local metadata/memory tool rather than external output. */
export function isTrustedSelfTool(toolName: string): boolean {
  return TRUSTED_MEMORY_SELF_TOOLS.has(toolName);
}

/**
 * Record a real user-authored message (never tool results or assistant messages)
 * in session provenance state. Resets the untrusted-tool-output flag for the new turn.
 */
export function recordUserMessage(sessionKey: string | undefined, text: string): void {
  if (typeof text !== "string" || !text.trim()) return;
  const state = getOrCreateSessionState(sessionKey);
  state.userMessages.push(text);
  if (state.userMessages.length > MAX_TRACKED_USER_MESSAGES) {
    state.userMessages.splice(0, state.userMessages.length - MAX_TRACKED_USER_MESSAGES);
  }
  state.sawUntrustedToolOutput = false;
  state.lastUntrustedTool = undefined;
  log.debug("provenance_user_message_recorded", {
    sessionKey: resolveSessionKey(sessionKey),
    count: state.userMessages.length,
  });
}

/**
 * Mark that a non-trusted tool returned output since the last user message so
 * subsequent unverified memory saves can warn and log `memory_unverified_quote`.
 */
export function recordToolResultForProvenance(
  sessionKey: string | undefined,
  toolName: string,
): void {
  if (!toolName || isTrustedSelfTool(toolName)) return;
  const state = getOrCreateSessionState(sessionKey);
  state.sawUntrustedToolOutput = true;
  state.lastUntrustedTool = toolName;
  log.debug("provenance_untrusted_tool_seen", {
    sessionKey: resolveSessionKey(sessionKey),
    toolName,
  });
}

/** Read an immutable snapshot of recent user messages and untrusted-tool state. */
export function getProvenanceSessionSnapshot(
  sessionKey?: string,
): ProvenanceSessionSnapshot {
  const state = sessionProvenanceStates.get(resolveSessionKey(sessionKey));
  if (!state) {
    return { userMessages: [], sawUntrustedToolOutput: false };
  }
  return {
    userMessages: [...state.userMessages],
    sawUntrustedToolOutput: state.sawUntrustedToolOutput,
    ...(state.lastUntrustedTool ? { lastUntrustedTool: state.lastUntrustedTool } : {}),
  };
}

/** Clear tracked user messages for one session or all sessions (lifecycle / tests). */
export function clearProvenanceSessionState(sessionKey?: string): void {
  if (sessionKey === undefined) {
    sessionProvenanceStates.clear();
  } else {
    sessionProvenanceStates.delete(resolveSessionKey(sessionKey));
  }
}

/**
 * Read-only provenance aggregate counts from `memory-scoring` without creating
 * `.pi/data/state.db` if absent.
 */
export function summarizeMemoryProvenance(cwd: string): MemoryProvenanceSummary {
  const dbPath = getProjectStateDbPath(cwd);
  if (!existsSync(dbPath)) {
    return { verifiedQuotes: 0, unverifiedQuotes: 0, withSourceSession: 0 };
  }
  const scores = loadScores(cwd);
  let verifiedQuotes = 0;
  let unverifiedQuotes = 0;
  let withSourceSession = 0;
  for (const entry of Object.values(scores.entries)) {
    if (entry.supportVerified === true) verifiedQuotes++;
    else if (entry.supportVerified === false) unverifiedQuotes++;
    if (entry.sourceSession) withSourceSession++;
  }
  return { verifiedQuotes, unverifiedQuotes, withSourceSession };
}

// ── Pending provenance store & sidecar merge ───────────────────────────────

const PROVENANCE_STORE_KEY = "memory-provenance";
const PROVENANCE_FILENAME_JSONL = "provenance-pending.jsonl";
const LEGACY_PROVENANCE_FILENAME = "provenance-pending.json";

function getProvenanceStore(cwd: string): SqliteStateStore<ProvenancePendingFile> {
  return createSqliteStateStore<ProvenancePendingFile>(
    getProjectStateDbPath(cwd),
    PROVENANCE_STORE_KEY,
  );
}

/** Path where background dream agents write optional provenance sidecars. */
export function getProvenancePendingPath(cwd: string): string {
  return join(getProjectMemoryDir(cwd), PROVENANCE_FILENAME_JSONL);
}

export function writeProvenancePending(
  cwd: string,
  entries: ProvenancePendingItem[],
): void {
  const payload: ProvenancePendingFile = { entries };
  getProvenanceStore(cwd).write(payload);
}

/** Read and parse any dream-written or legacy sidecar file on disk. */
function readSidecarEntries(cwd: string): {
  entries: ProvenancePendingItem[];
  consumedPaths: string[];
} {
  const memDir = getProjectMemoryDir(cwd);
  const candidates = [
    join(memDir, PROVENANCE_FILENAME_JSONL),
    join(memDir, LEGACY_PROVENANCE_FILENAME),
  ];
  const entries: ProvenancePendingItem[] = [];
  const consumedPaths: string[] = [];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = readFileSync(filePath, "utf-8");
      if (!raw.trim()) {
        consumedPaths.push(filePath);
        continue;
      }
      const parsed = parseLastValidLine<ProvenancePendingFile>(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        entries.push(...parsed.entries);
        consumedPaths.push(filePath);
      } else {
        log.warn("provenance_sidecar_parse_failed", { path: filePath });
      }
    } catch (err) {
      log.warn("provenance_sidecar_read_failed", { path: filePath }, err);
    }
  }
  return { entries, consumedPaths };
}

/**
 * Sanitize provenance patches so dream sidecars cannot smuggle secrets,
 * oversized quotes, or self-asserted `supportVerified: true` flags (#1579).
 */
function sanitizePendingItem(item: ProvenancePendingItem): ProvenancePendingItem {
  const clean: ProvenancePendingItem = {
    category: item.category,
    text: item.text,
  };
  if (item.sourceSession) {
    const secret = detectMemorySecret(item.sourceSession);
    if (secret.matched) {
      log.warn("provenance_secret_stripped", { field: "sourceSession", label: secret.label });
    } else {
      clean.sourceSession = item.sourceSession;
    }
  }
  if (Array.isArray(item.informs) && item.informs.length > 0) {
    const safeInforms: string[] = [];
    for (const inf of item.informs) {
      if (typeof inf !== "string" || !inf) continue;
      const secret = detectMemorySecret(inf);
      if (secret.matched) {
        log.warn("provenance_secret_stripped", { field: "informs", label: secret.label });
      } else {
        safeInforms.push(inf);
      }
    }
    if (safeInforms.length > 0) clean.informs = safeInforms;
  }
  if (item.derivedFrom) {
    const secret = detectMemorySecret(item.derivedFrom);
    if (secret.matched) {
      log.warn("provenance_secret_stripped", { field: "derivedFrom", label: secret.label });
    } else {
      clean.derivedFrom = item.derivedFrom;
    }
  }
  if (typeof item.supportQuote === "string" && item.supportQuote.trim()) {
    const trimmed = item.supportQuote.trim();
    const secret = detectMemorySecret(trimmed);
    if (secret.matched) {
      log.warn("provenance_secret_stripped", { field: "supportQuote", label: secret.label });
    } else if (trimmed.length <= MAX_SUPPORT_QUOTE_CHARS) {
      clean.supportQuote = trimmed;
      // Sidecars cannot self-attest verification: only trusted addMemoryEntry
      // verification against real user messages may mark supportVerified=true.
      clean.supportVerified = false;
    } else {
      log.warn("provenance_quote_too_long", { length: trimmed.length, max: MAX_SUPPORT_QUOTE_CHARS });
    }
  } else if (item.supportVerified === false) {
    clean.supportVerified = false;
  } else if (item.supportVerified === true) {
    log.warn("provenance_untrusted_verified_flag_stripped", { category: item.category });
  }
  return clean;
}

/**
 * Merge pending provenance (from `state.db` and any dream sidecar file) into
 * memory-scoring, then clear the pending state only after commit succeeds.
 * Returns number of entries updated.
 */
export function mergeProvenancePending(cwd: string): number {
  const store = getProvenanceStore(cwd);
  const dbPending = store.read()?.entries ?? [];
  const sidecar = readSidecarEntries(cwd);
  const combined = [...dbPending, ...sidecar.entries].map(sanitizePendingItem);

  if (combined.length === 0) {
    if (dbPending.length > 0 || store.exists()) {
      store.delete();
    }
    for (const p of sidecar.consumedPaths) {
      try {
        unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
    return 0;
  }

  const updated = applyEntryProvenance(cwd, combined);

  // Only clear pending state / sidecars AFTER applyEntryProvenance commits.
  store.delete();
  for (const p of sidecar.consumedPaths) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
  log.debug("provenance_merged", {
    pending: combined.length,
    updated,
    sidecarFiles: sidecar.consumedPaths.length,
  });
  return updated;
}
