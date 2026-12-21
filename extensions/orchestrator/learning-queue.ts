/**
 * Crash-safe bounded collector queue for background learning candidates (issue #1974).
 *
 * Pure collectors (`review-learning.ts` Part A, `pr-retro.ts`) append compact,
 * filtered candidates to `.pi/memory/learning-candidates.jsonl`. Dream
 * (`extensions/orchestrator/dreaming.ts`) is the single synthesizer: it snapshots
 * the queue before starting and drains only the exact processed lines in `onComplete`
 * on success (preserving concurrent appends and preserving queued items on worker error).
 *
 * Matches the lock + atomic-rewrite pattern established for `procedure-candidates.jsonl`.
 */

import fs from "node:fs";
import path from "node:path";
import { syncSleep } from "../shared/file-lock.js";
import { createLogger } from "../shared/logger.js";
import { withFileLock } from "./state-jsonl.js";
import { getProjectMemoryDir, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("learning-queue");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export const LEARNING_CANDIDATES_FILE = "learning-candidates.jsonl";
export const LEARNING_CANDIDATES_MAX_ENTRIES = 200;
export const LEARNING_CANDIDATE_MAX_TEXT_CHARS = 100;
const LEARNING_CANDIDATE_MAX_META_CHARS = 120;
const LEARNING_LOCK_RETRY_ATTEMPTS = 5;
const LEARNING_LOCK_BACKOFF_MS = 25;

export type LearningCandidateSource = "pr-retro" | "review-learning";
export type LearningCandidateCategory = "lesson" | "mistake" | "pattern";
export type LearningCandidateDestination = "memory" | "enforcement" | "project_rule" | "skill";

export interface LearningCandidate {
  source: LearningCandidateSource;
  pr?: string;
  category: LearningCandidateCategory;
  text: string;
  trigger?: string;
  action?: string;
  destination?: LearningCandidateDestination;
  evidenceCount?: number;
  derivedFrom?: string;
  at: string;
}

export interface LearningCandidateInput {
  source: LearningCandidateSource;
  pr?: string;
  category: LearningCandidateCategory;
  text: string;
  trigger?: string;
  action?: string;
  destination?: LearningCandidateDestination;
  evidenceCount?: number;
  derivedFrom?: string;
  at?: string;
}

export type AppendLearningResult = "queued" | "duplicate" | "invalid" | "failed";

const VALID_SOURCES = new Set<LearningCandidateSource>(["pr-retro", "review-learning"]);
const VALID_CATEGORIES = new Set<LearningCandidateCategory>(["lesson", "mistake", "pattern"]);
const VALID_DESTINATIONS = new Set<LearningCandidateDestination>([
  "memory",
  "enforcement",
  "project_rule",
  "skill",
]);

function cleanSingleLine(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars).trimEnd() : collapsed;
}

function withLearningQueueLock(file: string, fn: () => void): boolean {
  for (let attempt = 1; attempt <= LEARNING_LOCK_RETRY_ATTEMPTS; attempt++) {
    if (withFileLock(file, fn)) return true;
    if (attempt < LEARNING_LOCK_RETRY_ATTEMPTS) {
      syncSleep(LEARNING_LOCK_BACKOFF_MS * attempt);
    }
  }
  return false;
}

function writeQueueLinesAtomic(file: string, lines: readonly string[]): void {
  if (lines.length === 0) {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    return;
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function parseCandidateLine(line: string): LearningCandidate | null {
  try {
    const parsed = JSON.parse(line) as Partial<LearningCandidate>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !VALID_SOURCES.has(parsed.source as LearningCandidateSource) ||
      !VALID_CATEGORIES.has(parsed.category as LearningCandidateCategory)
    ) {
      return null;
    }
    const text = cleanSingleLine(parsed.text, LEARNING_CANDIDATE_MAX_TEXT_CHARS);
    if (!text) return null;
    const pr = cleanSingleLine(parsed.pr, LEARNING_CANDIDATE_MAX_META_CHARS);
    const trigger = cleanSingleLine(parsed.trigger, LEARNING_CANDIDATE_MAX_META_CHARS);
    const action = cleanSingleLine(parsed.action, LEARNING_CANDIDATE_MAX_META_CHARS);
    const derivedFrom = cleanSingleLine(parsed.derivedFrom, LEARNING_CANDIDATE_MAX_META_CHARS);
    const destination = VALID_DESTINATIONS.has(parsed.destination as LearningCandidateDestination)
      ? (parsed.destination as LearningCandidateDestination)
      : undefined;
    const evidenceCount =
      typeof parsed.evidenceCount === "number" &&
      Number.isInteger(parsed.evidenceCount) &&
      parsed.evidenceCount > 0
        ? parsed.evidenceCount
        : undefined;
    const at = typeof parsed.at === "string" && parsed.at.trim() ? parsed.at.trim() : "";
    return {
      source: parsed.source as LearningCandidateSource,
      ...(pr ? { pr } : {}),
      category: parsed.category as LearningCandidateCategory,
      text,
      ...(trigger ? { trigger } : {}),
      ...(action ? { action } : {}),
      ...(destination ? { destination } : {}),
      ...(evidenceCount !== undefined ? { evidenceCount } : {}),
      ...(derivedFrom ? { derivedFrom } : {}),
      at,
    };
  } catch {
    return null;
  }
}

/** Queue path (creates `.pi/memory/` if needed). */
export function learningCandidateQueuePath(cwd: string): string {
  return path.join(getProjectMemoryDir(cwd), LEARNING_CANDIDATES_FILE);
}

/** Queue path without creating `.pi/memory/` (for read-only probes, snapshots, and drains). */
export function learningCandidateQueuePathReadOnly(cwd: string): string {
  return path.join(resolveMainCheckoutRoot(cwd), ".pi", "memory", LEARNING_CANDIDATES_FILE);
}

/**
 * Append a compact learning candidate to `.pi/memory/learning-candidates.jsonl`
 * under the shared queue lock, enforcing deduplication and the 200-entry cap.
 * Fail-soft: never throws.
 */
export function appendLearningCandidate(
  cwd: string,
  input: LearningCandidateInput,
): AppendLearningResult {
  if (!VALID_SOURCES.has(input.source) || !VALID_CATEGORIES.has(input.category)) {
    return "invalid";
  }
  const text = cleanSingleLine(input.text, LEARNING_CANDIDATE_MAX_TEXT_CHARS);
  if (!text) return "invalid";

  const pr = cleanSingleLine(input.pr, LEARNING_CANDIDATE_MAX_META_CHARS);
  const trigger = cleanSingleLine(input.trigger, LEARNING_CANDIDATE_MAX_META_CHARS);
  const action = cleanSingleLine(input.action, LEARNING_CANDIDATE_MAX_META_CHARS);
  const derivedFrom = cleanSingleLine(input.derivedFrom, LEARNING_CANDIDATE_MAX_META_CHARS);
  const destination = VALID_DESTINATIONS.has(input.destination as LearningCandidateDestination)
    ? input.destination
    : undefined;
  const evidenceCount =
    typeof input.evidenceCount === "number" &&
    Number.isInteger(input.evidenceCount) &&
    input.evidenceCount > 0
      ? input.evidenceCount
      : undefined;

  const record: LearningCandidate = {
    source: input.source,
    ...(pr ? { pr } : {}),
    category: input.category,
    text,
    ...(trigger ? { trigger } : {}),
    ...(action ? { action } : {}),
    ...(destination ? { destination } : {}),
    ...(evidenceCount !== undefined ? { evidenceCount } : {}),
    ...(derivedFrom ? { derivedFrom } : {}),
    at: typeof input.at === "string" && input.at.trim() ? input.at.trim() : new Date().toISOString(),
  };

  try {
    const file = learningCandidateQueuePath(cwd);
    let outcome: AppendLearningResult = "queued";
    let writeError: unknown = null;

    const locked = withLearningQueueLock(file, () => {
      try {
        const rawExisting = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
        const existingLines = rawExisting ? rawExisting.split("\n").filter((l) => l.trim().length > 0) : [];
        const textLower = record.text.toLowerCase();
        for (const line of existingLines) {
          const existing = parseCandidateLine(line);
          if (!existing) continue;
          if (record.derivedFrom && existing.derivedFrom === record.derivedFrom) {
            outcome = "duplicate";
            return;
          }
          if (
            existing.source === record.source &&
            existing.category === record.category &&
            (existing.pr ?? "") === (record.pr ?? "") &&
            existing.text.toLowerCase() === textLower &&
            (existing.derivedFrom ?? "") === (record.derivedFrom ?? "")
          ) {
            outcome = "duplicate";
            return;
          }
        }

        const serialized = JSON.stringify(record);
        const prefix = rawExisting.length > 0 && !rawExisting.endsWith("\n") ? "\n" : "";
        fs.appendFileSync(file, `${prefix}${serialized}\n`, { mode: 0o600 });
        const nextLines = [...existingLines, serialized];
        if (nextLines.length > LEARNING_CANDIDATES_MAX_ENTRIES) {
          writeQueueLinesAtomic(file, nextLines.slice(-LEARNING_CANDIDATES_MAX_ENTRIES));
        }
      } catch (err) {
        writeError = err;
      }
    });

    if (!locked) {
      log.warn("learning_candidate_lock_failed", { attempts: LEARNING_LOCK_RETRY_ATTEMPTS });
      return "failed";
    }
    if (writeError !== null) {
      throw writeError;
    }
    log.debug("learning_candidate_append", { source: record.source, category: record.category, outcome });
    return outcome;
  } catch (err) {
    log.warn("learning_candidate_append_failed", { reason: errMsg(err) });
    return "failed";
  }
}

/** Snapshot raw non-empty JSONL lines currently queued before a Dream run starts. */
export function snapshotLearningQueueLines(cwd: string): string[] {
  try {
    const file = learningCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return [];
    let snapshot: string[] = [];
    const locked = withLearningQueueLock(file, () => {
      if (!fs.existsSync(file)) return;
      snapshot = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
    });
    if (!locked) {
      snapshot = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
    }
    return snapshot;
  } catch (err) {
    log.debug("learning_candidate_snapshot_failed", { reason: errMsg(err) });
    return [];
  }
}

/**
 * Drain processed learning-candidate lines under the shared queue lock after Dream
 * succeeds, preserving every entry appended concurrently during the Dream run.
 */
export function drainLearningCandidates(cwd: string, processedLines: readonly string[]): number {
  if (processedLines.length === 0) return 0;
  try {
    const file = learningCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return 0;

    let drained = 0;
    let drainError: unknown = null;
    const locked = withLearningQueueLock(file, () => {
      try {
        if (!fs.existsSync(file)) return;
        const current = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
        const toDrop = new Map<string, number>();
        for (const line of processedLines) {
          toDrop.set(line, (toDrop.get(line) ?? 0) + 1);
        }
        const remaining: string[] = [];
        for (const line of current) {
          const count = toDrop.get(line) ?? 0;
          if (count > 0) {
            if (count === 1) toDrop.delete(line);
            else toDrop.set(line, count - 1);
            drained++;
          } else {
            remaining.push(line);
          }
        }
        if (drained > 0 || remaining.length > LEARNING_CANDIDATES_MAX_ENTRIES) {
          writeQueueLinesAtomic(file, remaining.slice(-LEARNING_CANDIDATES_MAX_ENTRIES));
        }
      } catch (err) {
        drainError = err;
      }
    });

    if (!locked) {
      log.warn("learning_candidate_drain_lock_failed", { attempts: LEARNING_LOCK_RETRY_ATTEMPTS });
      return 0;
    }
    if (drainError !== null) {
      throw drainError;
    }
    log.debug("learning_candidates_drained", { drained });
    return drained;
  } catch (err) {
    log.warn("learning_candidate_drain_failed", { reason: errMsg(err) });
    return 0;
  }
}

/** Read queued learning candidates from `.pi/memory/learning-candidates.jsonl` (skipping malformed lines). */
export function readLearningCandidates(cwd: string): LearningCandidate[] {
  try {
    const file = learningCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return [];
    const entries: LearningCandidate[] = [];
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseCandidateLine(trimmed);
      if (parsed) entries.push(parsed);
    }
    return entries;
  } catch (err) {
    log.debug("learning_candidates_read_failed", { reason: errMsg(err) });
    return [];
  }
}

/** True when `.pi/memory/learning-candidates.jsonl` contains at least one non-empty line. */
export function hasPendingLearningCandidates(cwd: string): boolean {
  try {
    const file = learningCandidateQueuePathReadOnly(cwd);
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return false;
    return fs.readFileSync(file, "utf-8").split("\n").some((l) => l.trim().length > 0);
  } catch {
    return false;
  }
}
