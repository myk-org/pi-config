/**
 * Deterministic zero-LLM memory lint & repair (#1579).
 *
 * Pure repair pipeline (`repairMemoryEntries`) plus disk-backed runner
 * (`runMemoryLint`) executed automatically before LLM dreaming:
 *
 *   1. Archive entries past an explicit `expires` / `expiresAt` date.
 *   2. Deduplicate entries within the same category whose normalized text
 *      matches (case-folded, diacritics stripped, collapsed punctuation and
 *      whitespace), skipping merges between distinct executable enforcement
 *      rules, keeping the stronger entry (pinned > executable enforced >
 *      enforced marker > broader scope > higher evidenceCount > newer), and
 *      merging `evidenceCount`, scope, enforcement, and provenance.
 *   3. Archive stale single-evidence (`evidenceCount < 2`), non-pinned,
 *      non-enforced **inferred** entries (`cue` in behavioral/structural/
 *      recurrence; explicit and undated/uncued entries are preserved) older
 *      than `staleDays` (default: 60 days).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../shared/logger.js";
import {
  type CueType,
  type EnforcementAction,
  type EnforcementTrigger,
  type LifecycleState,
  type MemoryCategory,
  type MemoryScope,
  type ScoredEntry,
  type UserState,
  entryHash,
  hasEnforcementFields,
  loadScores,
} from "./memory-scoring.js";
import {
  applyMemoryLintRepair,
  type MemoryLintArchivedItem,
  type MemoryLintMergedWinner,
} from "./memory-store.js";
import { canonicalTopicLine, parseTopicLine } from "./memory-tree.js";
import { createSqliteStateStore, getProjectStateDbPath } from "./state-db.js";
import { getProjectMemoryDir } from "./utils.js";

const log = createLogger("memory");

export const DEFAULT_STALE_DAYS = 60;
export const MEMORY_LINT_STORE_KEY = "memory-lint";
const MS_PER_DAY = 86_400_000;

/** Only inferred cues are eligible for stale single-evidence archival (#1579). */
const INFERRED_CUES = new Set<CueType>(["behavioral", "structural", "recurrence"]);

export interface MemoryLintEntry {
  category: MemoryCategory;
  text: string;
  pinned?: boolean;
  enforced?: boolean;
  id?: string;
  /** Explicit expiry date or ISO timestamp (alias for `expiresAt`). */
  expires?: string;
  /** Explicit expiry ISO timestamp. */
  expiresAt?: string;
  evidenceCount?: number;
  cue?: CueType;
  userState?: UserState;
  firstSeen?: string;
  lastReinforced?: string;
  sourceSession?: string;
  sourceSessions?: string[];
  derivedFrom?: string;
  informs?: string[];
  supportQuote?: string;
  supportVerified?: boolean;
  trigger?: EnforcementTrigger;
  action?: EnforcementAction;
  actionCommand?: string;
  verifier?: string;
  scope?: MemoryScope;
  score?: number;
  lifecycle?: LifecycleState;
  /** Optional topic file basename (e.g. `lessons.md`) for exact line removal. */
  sourceFile?: string;
  /** Optional 0-based line index inside `sourceFile` for exact line removal. */
  lineIndex?: number;
}

export interface RepairMemoryOptions {
  /** Days after which stale single-evidence inferred entries are archived (default: 60). */
  staleDays?: number;
}

export interface ArchivedMemoryEntry {
  entry: MemoryLintEntry;
  reason: "expired" | "stale";
}

export interface DedupedMemoryPair {
  winner: MemoryLintEntry;
  loser: MemoryLintEntry;
  normalizedKey: string;
}

export interface MemoryLintSummary {
  totalInput: number;
  kept: number;
  expired: number;
  stale: number;
  deduped: number;
  lastRunAt: string;
}

export interface RepairMemoryResult {
  kept: MemoryLintEntry[];
  archived: ArchivedMemoryEntry[];
  deduped: DedupedMemoryPair[];
  summary: MemoryLintSummary;
  archiveFailed?: boolean;
  archiveError?: string;
}

// ── Pure normalization & comparison helpers ────────────────────────────────

/**
 * Normalize memory text for same-category duplicate detection:
 * NFD decompose + strip diacritics, case-fold, and collapse punctuation and
 * whitespace into single spaces.
 */
export function normalizeMemoryText(text: string): string {
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return normalized || text.trim().toLowerCase();
}

function parseTimestampMs(raw?: string): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

function isPinnedEntry(entry: MemoryLintEntry): boolean {
  return Boolean(entry.pinned || entry.userState === "pinned");
}

/** True when an entry carries complete executable enforcement fields (not just a topic marker). */
function hasExecutableEnforcement(entry: MemoryLintEntry): boolean {
  return Boolean((entry.trigger && entry.action) || entry.verifier);
}

/** True when an entry is protected as enforced (either executable metadata or topic marker). */
function isEnforcedEntry(entry: MemoryLintEntry): boolean {
  return Boolean(entry.enforced || hasExecutableEnforcement(entry));
}

function enforcementSignature(entry: MemoryLintEntry): string {
  if (!hasExecutableEnforcement(entry)) return "";
  return JSON.stringify([
    entry.trigger ?? "",
    entry.action ?? "",
    entry.actionCommand ?? "",
    entry.verifier ?? "",
  ]);
}

function hasDistinctExecutableEnforcement(a: MemoryLintEntry, b: MemoryLintEntry): boolean {
  if (!hasExecutableEnforcement(a) || !hasExecutableEnforcement(b)) return false;
  return enforcementSignature(a) !== enforcementSignature(b);
}

/** Broader scope ranks higher: project (or absent) = 3, task = 2, session = 1. */
function scopeRank(scope?: MemoryScope): number {
  if (!scope || scope === "project") return 3;
  if (scope === "task") return 2;
  return 1;
}

function isInferredEntry(entry: MemoryLintEntry): boolean {
  return entry.cue !== undefined && INFERRED_CUES.has(entry.cue);
}

function entryEvidence(entry: MemoryLintEntry): number {
  const n = entry.evidenceCount;
  return typeof n === "number" && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function entryTimestampMs(entry: MemoryLintEntry): number {
  return parseTimestampMs(entry.lastReinforced) ?? parseTimestampMs(entry.firstSeen) ?? 0;
}

/**
 * Compare candidate vs incumbent strength:
 * pinned > executable enforced > enforced marker > broader scope > higher evidenceCount > newer.
 * Returns positive if `candidate` is strictly stronger than `incumbent`.
 */
function compareEntryStrength(candidate: MemoryLintEntry, incumbent: MemoryLintEntry): number {
  const pinDiff = Number(isPinnedEntry(candidate)) - Number(isPinnedEntry(incumbent));
  if (pinDiff !== 0) return pinDiff;

  const execEnfDiff =
    Number(hasExecutableEnforcement(candidate)) - Number(hasExecutableEnforcement(incumbent));
  if (execEnfDiff !== 0) return execEnfDiff;

  const markerEnfDiff = Number(isEnforcedEntry(candidate)) - Number(isEnforcedEntry(incumbent));
  if (markerEnfDiff !== 0) return markerEnfDiff;

  const scopeDiff = scopeRank(candidate.scope) - scopeRank(incumbent.scope);
  if (scopeDiff !== 0) return scopeDiff;

  const evDiff = entryEvidence(candidate) - entryEvidence(incumbent);
  if (evDiff !== 0) return evDiff;

  return entryTimestampMs(candidate) - entryTimestampMs(incumbent);
}

function cloneEntry(entry: MemoryLintEntry): MemoryLintEntry {
  return {
    ...entry,
    ...(entry.sourceSessions ? { sourceSessions: [...entry.sourceSessions] } : {}),
    ...(entry.informs ? { informs: [...entry.informs] } : {}),
  };
}

function earliestIso(a?: string, b?: string): string | undefined {
  const ams = parseTimestampMs(a);
  const bms = parseTimestampMs(b);
  if (ams === null) return b;
  if (bms === null) return a;
  return ams <= bms ? a : b;
}

function latestIso(a?: string, b?: string): string | undefined {
  const ams = parseTimestampMs(a);
  const bms = parseTimestampMs(b);
  if (ams === null) return b;
  if (bms === null) return a;
  return ams >= bms ? a : b;
}

/** Merge loser's evidence, scope, timestamps, provenance, and enforcement fields into winner. */
function mergeWinnerAndLoser(winner: MemoryLintEntry, loser: MemoryLintEntry): MemoryLintEntry {
  const merged = cloneEntry(winner);
  merged.evidenceCount = entryEvidence(winner) + entryEvidence(loser);

  if (isPinnedEntry(winner) || isPinnedEntry(loser)) {
    merged.pinned = true;
    merged.userState = "pinned";
  }

  // Transfer executable enforcement fields whenever the winner lacks them
  // (including when the winner only carried a topic `*(enforced)*` marker).
  if (hasExecutableEnforcement(loser) && !hasExecutableEnforcement(merged)) {
    merged.enforced = true;
    if (loser.trigger) merged.trigger = loser.trigger;
    if (loser.action) merged.action = loser.action;
    if (loser.actionCommand) merged.actionCommand = loser.actionCommand;
    if (loser.verifier) merged.verifier = loser.verifier;
    if (loser.id && !merged.id) merged.id = loser.id;
  }

  // Reconcile scope to the broadest scope; project scope clears narrower expiry.
  const maxScopeRank = Math.max(scopeRank(winner.scope), scopeRank(loser.scope));
  if (maxScopeRank >= 3) {
    delete merged.scope;
    delete merged.expiresAt;
    delete merged.expires;
  } else {
    merged.scope = maxScopeRank === 2 ? "task" : "session";
    const latestExp = latestIso(
      winner.expiresAt ?? winner.expires,
      loser.expiresAt ?? loser.expires,
    );
    if (latestExp) merged.expiresAt = latestExp;
  }

  // Explicit cue survives merging with an inferred duplicate.
  if (winner.cue === "explicit" || loser.cue === "explicit") {
    merged.cue = "explicit";
  } else if (!merged.cue && loser.cue) {
    merged.cue = loser.cue;
  }

  const first = earliestIso(winner.firstSeen, loser.firstSeen);
  if (first) merged.firstSeen = first;
  const last = latestIso(winner.lastReinforced, loser.lastReinforced);
  if (last) merged.lastReinforced = last;

  // Provenance merge
  if (!merged.sourceSession && loser.sourceSession) {
    merged.sourceSession = loser.sourceSession;
  }
  const allSessions = Array.from(
    new Set(
      [
        winner.sourceSession,
        ...(winner.sourceSessions ?? []),
        loser.sourceSession,
        ...(loser.sourceSessions ?? []),
      ].filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  );
  if (allSessions.length > 1 || winner.sourceSessions || loser.sourceSessions) {
    merged.sourceSessions = allSessions;
  }

  if (!merged.derivedFrom && loser.derivedFrom) {
    merged.derivedFrom = loser.derivedFrom;
  }

  const allInforms = Array.from(
    new Set(
      [...(winner.informs ?? []), ...(loser.informs ?? [])].filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      ),
    ),
  );
  if (allInforms.length > 0) {
    merged.informs = allInforms;
  }

  // Prefer a verified support quote over an unverified/absent one.
  if (winner.supportVerified === true && winner.supportQuote) {
    merged.supportQuote = winner.supportQuote;
    merged.supportVerified = true;
  } else if (loser.supportVerified === true && loser.supportQuote) {
    merged.supportQuote = loser.supportQuote;
    merged.supportVerified = true;
  } else if (!merged.supportQuote && loser.supportQuote) {
    merged.supportQuote = loser.supportQuote;
    if (typeof loser.supportVerified === "boolean" && merged.supportVerified === undefined) {
      merged.supportVerified = loser.supportVerified;
    }
  } else if (merged.supportVerified === undefined && typeof loser.supportVerified === "boolean") {
    merged.supportVerified = loser.supportVerified;
  }

  return merged;
}

// ── Core pure repair pass ──────────────────────────────────────────────────

/**
 * Deterministic zero-LLM repair pass over memory entries:
 *   1. Archives entries past an explicit `expires` / `expiresAt` date.
 *   2. Deduplicates same-category entries matching under `normalizeMemoryText`
 *      (without merging distinct executable enforcement configurations),
 *      keeping pinned > executable enforced > enforced marker > broader scope >
 *      higher evidenceCount > newer and merging evidenceCount + provenance.
 *   3. Archives stale single-evidence (`evidenceCount < 2`), non-pinned,
 *      non-enforced **inferred** entries older than `opts.staleDays` (default 60 days).
 */
export function repairMemoryEntries(
  entries: readonly MemoryLintEntry[],
  now: number | Date = Date.now(),
  opts: RepairMemoryOptions = {},
): RepairMemoryResult {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const staleDays =
    typeof opts.staleDays === "number" && Number.isFinite(opts.staleDays) && opts.staleDays > 0
      ? opts.staleDays
      : DEFAULT_STALE_DAYS;
  const staleMs = staleDays * MS_PER_DAY;

  const archived: ArchivedMemoryEntry[] = [];
  const deduped: DedupedMemoryPair[] = [];
  let expiredCount = 0;
  let staleCount = 0;

  // Pass 1: Archive entries past explicit expires / expiresAt date
  const nonExpired: MemoryLintEntry[] = [];
  for (const raw of entries) {
    const entry = cloneEntry(raw);
    const expiresRaw = entry.expires ?? entry.expiresAt;
    const expMs = parseTimestampMs(expiresRaw);
    if (expMs !== null && expMs <= nowMs) {
      archived.push({ entry, reason: "expired" });
      expiredCount++;
      continue;
    }
    nonExpired.push(entry);
  }

  // Pass 2: Same-category normalized deduplication (preserving distinct executable rules)
  const dedupOrder: Array<{ key: string; slot: number }> = [];
  const byGroup = new Map<string, MemoryLintEntry[]>();
  for (const candidate of nonExpired) {
    const norm = normalizeMemoryText(candidate.text);
    const key = `${candidate.category}\0${norm}`;
    const bucket = byGroup.get(key);
    if (!bucket) {
      byGroup.set(key, [candidate]);
      dedupOrder.push({ key, slot: 0 });
      continue;
    }
    // Find a compatible slot (skip slots with a distinct executable enforcement config).
    const matchIdx = bucket.findIndex(
      (existing) => !hasDistinctExecutableEnforcement(candidate, existing),
    );
    if (matchIdx === -1) {
      const slot = bucket.length;
      bucket.push(candidate);
      dedupOrder.push({ key, slot });
      continue;
    }
    const existing = bucket[matchIdx]!;
    if (compareEntryStrength(candidate, existing) > 0) {
      const merged = mergeWinnerAndLoser(candidate, existing);
      bucket[matchIdx] = merged;
      deduped.push({ winner: merged, loser: existing, normalizedKey: key });
    } else {
      const merged = mergeWinnerAndLoser(existing, candidate);
      bucket[matchIdx] = merged;
      deduped.push({ winner: merged, loser: candidate, normalizedKey: key });
    }
  }

  // Pass 3: Archive stale single-evidence inferred entries (never explicit/pinned/enforced)
  const kept: MemoryLintEntry[] = [];
  for (const { key, slot } of dedupOrder) {
    const entry = byGroup.get(key)![slot]!;
    if (
      isInferredEntry(entry) &&
      !isPinnedEntry(entry) &&
      !isEnforcedEntry(entry) &&
      entryEvidence(entry) < 2
    ) {
      const refMs = parseTimestampMs(entry.lastReinforced) ?? parseTimestampMs(entry.firstSeen);
      if (refMs !== null && nowMs - refMs > staleMs) {
        archived.push({ entry, reason: "stale" });
        staleCount++;
        continue;
      }
    }
    kept.push(entry);
  }

  const summary: MemoryLintSummary = {
    totalInput: entries.length,
    kept: kept.length,
    expired: expiredCount,
    stale: staleCount,
    deduped: deduped.length,
    lastRunAt: new Date(nowMs).toISOString(),
  };

  return { kept, archived, deduped, summary };
}

// ── Disk-backed lint helpers & state persistence ───────────────────────────

function getLintStore(cwd: string) {
  return createSqliteStateStore<MemoryLintSummary>(
    getProjectStateDbPath(cwd),
    MEMORY_LINT_STORE_KEY,
  );
}

/**
 * Load the last persisted lint summary from `state.db` without creating the DB
 * when absent.
 */
export function loadLastLintSummary(cwd: string): MemoryLintSummary | null {
  const dbPath = getProjectStateDbPath(cwd);
  if (!existsSync(dbPath)) return null;
  try {
    return getLintStore(cwd).read();
  } catch (err) {
    log.warn("memory_lint_summary_read_failed", {
      reason: String((err as Error)?.message ?? err).slice(0, 120),
    });
    return null;
  }
}

function saveLastLintSummary(cwd: string, summary: MemoryLintSummary): void {
  try {
    getLintStore(cwd).write(summary);
  } catch (err) {
    log.warn("memory_lint_summary_write_failed", {
      reason: String((err as Error)?.message ?? err).slice(0, 120),
    });
  }
}

/**
 * Collect all topic entries joined with their score metadata and exact file/line
 * coordinates (strictly read-only; does not create `.pi/data/state.db` when absent).
 */
export function collectLintEntries(cwd: string): MemoryLintEntry[] {
  const topicsDir = join(getProjectMemoryDir(cwd), "topics");
  if (!existsSync(topicsDir)) return [];

  const dbExists = existsSync(getProjectStateDbPath(cwd));
  const scoreMap: Record<string, ScoredEntry> = dbExists ? loadScores(cwd).entries : {};
  const entries: MemoryLintEntry[] = [];

  try {
    const files = readdirSync(topicsDir).filter((f) => f.endsWith(".md")).sort();
    for (const file of files) {
      const content = readFileSync(join(topicsDir, file), "utf-8");
      const rawLines = content.split("\n");
      for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
        const rawLine = rawLines[lineIndex]!;
        const parsed = parseTopicLine(rawLine);
        if (!parsed) continue;
        const hash = entryHash(canonicalTopicLine(parsed));
        const scored = scoreMap[hash];
        const lineEnforced = rawLine.includes("*(enforced)*");
        entries.push({
          category: parsed.category,
          text: parsed.text,
          pinned: parsed.pinned || scored?.userState === "pinned",
          enforced: lineEnforced || hasEnforcementFields(scored),
          id: parsed.id ?? scored?.id,
          expiresAt: scored?.expiresAt,
          evidenceCount: scored?.evidenceCount ?? 1,
          cue: scored?.cue,
          userState: scored?.userState,
          firstSeen: scored?.firstSeen,
          lastReinforced: scored?.lastReinforced,
          sourceSession: scored?.sourceSession,
          sourceSessions: scored?.sourceSessions,
          derivedFrom: scored?.derivedFrom,
          informs: scored?.informs,
          supportQuote: scored?.supportQuote,
          supportVerified: scored?.supportVerified,
          trigger: scored?.trigger,
          action: scored?.action,
          actionCommand: scored?.actionCommand,
          verifier: scored?.verifier,
          scope: scored?.scope,
          score: scored?.score,
          lifecycle: scored?.lifecycle,
          sourceFile: file,
          lineIndex,
        });
      }
    }
  } catch (err) {
    log.warn("memory_lint_collect_failed", {
      reason: String((err as Error)?.message ?? err).slice(0, 120),
    });
  }

  return entries;
}

/**
 * Read-only dry-run of `repairMemoryEntries` against current project topics
 * (used by read-only `memory_consolidate` reporting).
 */
export function previewMemoryLint(
  cwd: string,
  now: number | Date = Date.now(),
  opts: RepairMemoryOptions = {},
): RepairMemoryResult {
  const entries = collectLintEntries(cwd);
  return repairMemoryEntries(entries, now, opts);
}

/**
 * Run deterministic zero-LLM memory lint on disk before LLM dreaming:
 * repairs topic files + scores + archive + embeddings when issues are found
 * and persists the summary in `state.db` (`kv_state` key `"memory-lint"`).
 */
export function runMemoryLint(
  cwd: string,
  opts: RepairMemoryOptions & { now?: number | Date } = {},
): RepairMemoryResult {
  const now = opts.now ?? Date.now();
  const entries = collectLintEntries(cwd);
  if (entries.length === 0) {
    const empty = repairMemoryEntries([], now, opts);
    log.debug("memory_lint_skipped_empty", { cwd });
    return empty;
  }

  const result = repairMemoryEntries(entries, now, opts);
  const hasChanges = result.archived.length > 0 || result.deduped.length > 0;

  if (hasChanges) {
    const winnerKeysWithMerges = new Set<string>(
      result.deduped.map((d) => `${d.winner.category}\0${d.winner.text}\0${d.winner.sourceFile ?? ""}\0${d.winner.lineIndex ?? -1}`),
    );
    const mergedWinners: MemoryLintMergedWinner[] = result.kept
      .filter((k) =>
        winnerKeysWithMerges.has(`${k.category}\0${k.text}\0${k.sourceFile ?? ""}\0${k.lineIndex ?? -1}`),
      )
      .map((k) => ({
        category: k.category,
        text: k.text,
        pinned: isPinnedEntry(k),
        enforced: isEnforcedEntry(k),
        id: k.id,
        scope: k.scope,
        expiresAt: k.expiresAt,
        evidenceCount: entryEvidence(k),
        firstSeen: k.firstSeen,
        lastReinforced: k.lastReinforced,
        sourceSession: k.sourceSession,
        sourceSessions: k.sourceSessions,
        derivedFrom: k.derivedFrom,
        informs: k.informs,
        supportQuote: k.supportQuote,
        supportVerified: k.supportVerified,
        trigger: k.trigger,
        action: k.action,
        actionCommand: k.actionCommand,
        verifier: k.verifier,
      }));

    // Preserve full archival metadata (scope, provenance, quote verification, enforcement)
    // before live score records are removed (#1579).
    const archivedItems: MemoryLintArchivedItem[] = result.archived.map((a) => ({
      category: a.entry.category,
      text: a.entry.text,
      reason: a.reason,
      pinned: a.entry.pinned,
      enforced: a.entry.enforced,
      id: a.entry.id,
      scope: a.entry.scope,
      cue: a.entry.cue,
      userState: a.entry.userState,
      score: a.entry.score,
      lifecycle: a.entry.lifecycle,
      evidenceCount: a.entry.evidenceCount,
      firstSeen: a.entry.firstSeen,
      lastReinforced: a.entry.lastReinforced,
      expires: a.entry.expires,
      expiresAt: a.entry.expiresAt,
      sourceSession: a.entry.sourceSession,
      sourceSessions: a.entry.sourceSessions,
      derivedFrom: a.entry.derivedFrom,
      informs: a.entry.informs,
      supportQuote: a.entry.supportQuote,
      supportVerified: a.entry.supportVerified,
      trigger: a.entry.trigger,
      action: a.entry.action,
      actionCommand: a.entry.actionCommand,
      verifier: a.entry.verifier,
      sourceFile: a.entry.sourceFile,
      lineIndex: a.entry.lineIndex,
    }));

    const keptKeys = new Set<string>(result.kept.map((k) => `${k.category}\0${k.text}`));

    const applied = applyMemoryLintRepair(cwd, {
      archived: archivedItems,
      removedDuplicates: result.deduped.map((d) => ({
        category: d.loser.category,
        text: d.loser.text,
        sourceFile: d.loser.sourceFile,
        lineIndex: d.loser.lineIndex,
      })),
      mergedWinners,
      keptKeys,
    });

    if (applied.archiveFailed) {
      // Archival failed: archived items were NOT deleted; reflect actual counts honestly.
      const unarchivedEntries = result.archived.map((a) => a.entry);
      const adjustedSummary: MemoryLintSummary = {
        ...result.summary,
        kept: result.kept.length + unarchivedEntries.length,
        expired: 0,
        stale: 0,
      };
      log.error("memory_lint_archive_failed", {
        error: applied.archiveError,
        skippedArchiveCount: unarchivedEntries.length,
      });
      return {
        kept: [...result.kept, ...unarchivedEntries],
        archived: [],
        deduped: result.deduped,
        summary: adjustedSummary,
        archiveFailed: true,
        archiveError: applied.archiveError,
      };
    }
  }

  saveLastLintSummary(cwd, result.summary);
  log.info("memory_lint_completed", result.summary);
  return result;
}

/** Format a compact one-line summary for `memory_dream(action="status")` and `memory_consolidate`. */
export function formatLintSummary(summary: MemoryLintSummary): string {
  return (
    `checked=${summary.totalInput}, kept=${summary.kept}, ` +
    `expired=${summary.expired}, stale=${summary.stale}, deduped=${summary.deduped}`
  );
}
