/**
 * JSONL helpers: an append-only log with crash recovery (a truncated last line is skipped)
 * and size-based truncation, plus the reader for state files written before the move to SQLite.
 *
 * All operations are synchronous to match the extension API surface
 * (enforcement hooks, status bar pollers, transition callbacks).
 */

import { appendFileSync, readFileSync, writeFileSync, renameSync, existsSync, statSync, unlinkSync } from "node:fs";
import { acquirePidLock, ensurePrivateParentDir } from "../shared/file-lock.js";

/** Sentinel returned from a `mutate()` callback to indicate no state change occurred
 *  and skip appending a duplicate snapshot to disk. */
export const SKIP_MUTATE: unique symbol = Symbol("state-jsonl.skipMutate");

/**
 * Parse the last valid JSON line from raw JSONL content.
 * Scans from the end for efficiency — the last line is what we want.
 * Handles truncated last lines (crash recovery) by falling back to the previous line.
 */
export function parseLastValidLine<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lastNewline = trimmed.lastIndexOf("\n");
  if (lastNewline !== -1) {
    // Fast path for multi-line JSONL: try the last non-empty line first so we
    // skip a guaranteed-to-fail whole-file JSON.parse (~0.9ms on multi-MB logs).
    const lastLine = trimmed.slice(lastNewline + 1).trim();
    if (lastLine) {
      try {
        const parsed = JSON.parse(lastLine);
        if (isPlainObject(parsed)) return parsed as T;
      } catch {
        // Fall through to whole-file parse (pretty-printed JSON) and earlier lines
      }
    }
  }

  // Try whole-file parse — handles single-line JSON and multi-line pretty-printed
  // JSON (e.g., from LLM dream agents).
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return parsed as T;
  } catch {
    // Not a single JSON value — fall through to line-by-line scan
  }

  if (lastNewline === -1) return null;

  // Line-by-line scan from end — for JSONL files with truncated/corrupt tail lines.
  // Only accepts plain objects to avoid matching JSON primitives or arrays.
  let end = lastNewline;
  while (end > 0) {
    const prevNewline = trimmed.lastIndexOf("\n", end - 1);
    const line = trimmed.slice(prevNewline + 1, end).trim();
    if (line) {
      try {
        const parsed = JSON.parse(line);
        if (isPlainObject(parsed)) return parsed as T;
      } catch {
        // Continue backward
      }
    }
    if (prevNewline === -1) break;
    end = prevNewline;
  }
  return null;
}

/** Check if value is a plain object (not null, not array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── JsonlAppendLog ─────────────────────────────────────────────────────────

export interface JsonlAppendLogOptions {
  /** Maximum file size in bytes before truncation (default: 512KB). */
  maxSizeBytes?: number;
  /** Number of lines to keep when truncating (default: 200). */
  keepLines?: number;
}

const DEFAULT_MAX_SIZE = 512_000; // 512KB
const DEFAULT_KEEP_LINES = 200;

/**
 * Synchronous append-only JSONL log.
 *
 * For event logs like telemetry. Each append adds a JSON line
 * with an auto-incremented sequence number. Size-based truncation
 * prevents unbounded growth.
 *
 * Usage:
 * ```ts
 * const log = new JsonlAppendLog<TelemetryEvent>(filePath);
 * log.append({ event: "inject", count: 3 }); // adds { seq: 1, ts: "...", ...data }
 * ```
 */
export class JsonlAppendLog<T extends object> {
  private readonly filePath: string;
  private readonly maxSizeBytes: number;
  private readonly keepLines: number;
  private seq: number;

  constructor(filePath: string, options?: JsonlAppendLogOptions) {
    this.filePath = filePath;
    this.maxSizeBytes = options?.maxSizeBytes ?? DEFAULT_MAX_SIZE;
    this.keepLines = options?.keepLines ?? DEFAULT_KEEP_LINES;
    // Initialize seq from existing log to prevent reset on restart
    this.seq = this.readLastSeq();
  }

  /** Read the last seq number from the existing log file. Returns 0 if no log exists. */
  private readLastSeq(): number {
    if (!existsSync(this.filePath)) return 0;
    try {
      const raw = readFileSync(this.filePath, "utf-8");
      const lines = raw.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          if (typeof entry.seq === "number") return entry.seq;
        } catch { continue; }
      }
    } catch { /* ignore */ }
    return 0;
  }

  /** Append a log entry. Adds `seq` (auto-incremented) and `ts` (ISO timestamp) fields.
   *  Auto-truncates when file exceeds size limit.
   *  Uses cross-process lock to prevent seq duplicates and protect truncation. */
  append(data: T): void {
    ensurePrivateParentDir(this.filePath);
    const locked = withFileLock(this.filePath, () => {
      this.seq++;
      const entry = { seq: this.seq, ts: new Date().toISOString(), ...data };
      appendFileSync(this.filePath, JSON.stringify(entry) + "\n");

      // Size-based truncation inside lock to prevent overwriting concurrent appends
      this.truncateIfNeeded();
    });
    if (!locked) {
      // Lock failed — skip this telemetry event rather than appending unlocked.
      // An unlocked append can race with truncateIfNeeded's read+rename in another
      // process, causing the append to be silently lost anyway. Dropping one event
      // under extreme lock contention is acceptable for best-effort telemetry.
      // Lock uses immediate retries with no backoff — failure can occur even with
      // brief contention, not just sustained overload.
    }
  }

  /** Read all valid log entries. Returns empty array if file doesn't exist. */
  readAll(): Array<T & { seq: number; ts: string }> {
    if (!existsSync(this.filePath)) return [];
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf-8");
    } catch {
      return [];
    }
    const entries: Array<T & { seq: number; ts: string }> = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        // Skip corrupt/truncated lines
        continue;
      }
    }
    return entries;
  }

  /** Check if the log file exists. */
  exists(): boolean {
    return existsSync(this.filePath);
  }

  /** Get the file path. */
  get path(): string {
    return this.filePath;
  }

  /** Truncate file to keepLines if it exceeds maxSizeBytes. */
  private truncateIfNeeded(): void {
    truncateJsonlFile(this.filePath, this.maxSizeBytes, this.keepLines);
  }
}

/**
 * Truncate a JSONL file to its last `keepLines` non-empty lines via atomic rename
 * if its size exceeds `maxSizeBytes`. Returns kept line count when rotated, or null.
 */
export function truncateJsonlFile(
  filePath: string,
  maxSizeBytes: number,
  keepLines: number,
  mode?: number,
  onError?: (err: unknown) => void,
): number | null {
  try {
    const stat = statSync(filePath);
    if (stat.size <= maxSizeBytes) return null;

    const raw = readFileSync(filePath, "utf-8");
    const lines = raw.split("\n").filter(Boolean);
    const kept = lines.slice(-keepLines);
    const tmp = `${filePath}.${process.pid}.truncate`;
    writeFileSync(tmp, kept.join("\n") + "\n", mode !== undefined ? { mode } : undefined);
    renameSync(tmp, filePath);
    return kept.length;
  } catch (err) {
    // Truncation failure is non-fatal — log file retains extra entries until next success.
    // Silent unless caller provides an error callback (extensions must not use console.*).
    onError?.(err);
    return null;
  }
}

// ── Cross-process file lock ────────────────────────────────────────────────
// Prevents concurrent write+compact races between orchestrator and subagents.
// Same pattern as pi-config-review-state.ts lock mechanism.

const fileLockDepth = new Map<string, number>();

/** Execute fn while holding a cross-process lock on the JSONL file.
 *  Lock file: <path>.wlock with PID. Uses ".wlock" suffix to avoid collision
 *  with pi-config-review-state's ".lock" suffix (separate depth maps). */
export function withFileLock(filePath: string, fn: () => void): boolean {
  const lockFile = filePath + ".wlock";
  const depth = fileLockDepth.get(lockFile) || 0;
  if (depth === 0) {
    try {
      ensurePrivateParentDir(lockFile);
    } catch {
      // Directory creation failed — treat as failed lock acquisition so callers like compact() stay fail-soft.
      return false;
    }
    if (!acquirePidLock(lockFile)) {
      // Lock acquisition failed — return false so caller can skip compaction.
      return false;
    }
  }
  fileLockDepth.set(lockFile, depth + 1);
  try {
    fn();
  } finally {
    const newDepth = (fileLockDepth.get(lockFile) || 1) - 1;
    if (newDepth <= 0) {
      fileLockDepth.delete(lockFile);
      releaseFileLock(lockFile);
    } else {
      fileLockDepth.set(lockFile, newDepth);
    }
  }
  return true;
}

function releaseFileLock(lockFile: string): void {
  try { unlinkSync(lockFile); } catch { /* ignore */ }
}
