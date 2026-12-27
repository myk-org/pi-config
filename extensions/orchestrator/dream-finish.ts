/**
 * dream-finish.ts — what must happen after a dream: put back protected entries it removed,
 * rebuild the scores and merge provenance.
 *
 * Normally the session that started the dream does this. A dream started when Pi quits
 * outlives that session (#2162), so its starting state is also kept on disk and the next
 * session finishes it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileLog } from "../shared/file-logger.js";
import { createLogger } from "../shared/logger.js";
import { canonicalizeTopicLine } from "./memory-line.js";
import { mergeProvenancePending } from "./memory-provenance.js";
import { entryHash } from "./memory-scoring.js";
import { removalsSince, restoreProtectedTopicLines } from "./memory-store.js";
import { deletePeerSessions } from "./peer-sessions.js";
import { rebuildAndOrganize } from "./situation-report.js";
import { getProjectMemoryDir } from "./utils.js";

const log = createLogger("dreaming");

const PENDING_FILE_RE = /^\.dream-pending-[\d-]+\.json$/;
/** After this long the worker is gone, whether or not it wrote the watermark. */
const MAX_DREAM_MS = 30 * 60 * 1000;

export interface PendingDream {
  startedAt: number;
  /** Topic file name → its lines before the dream. */
  topics: Record<string, string[]>;
  /** Sessions of peers that this dream reads. */
  peerSessions?: string[];
  file?: string;
}

function watermarkTime(memoryDir: string): number {
  // Missing until a dream has finished here.
  return fs.statSync(path.join(memoryDir, ".dream-watermark"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

/** The worker writes the watermark after its last topic edit. */
export function isDreamOver(startedAt: number, watermarkMtimeMs: number, now: number): boolean {
  return watermarkMtimeMs >= startedAt || now - startedAt > MAX_DREAM_MS;
}

/** Keep the dream's starting state on disk. Fail-soft: the running session still has it in memory. */
export function savePendingDream(cwd: string, dream: PendingDream): PendingDream {
  const file = path.join(getProjectMemoryDir(cwd), `.dream-pending-${process.pid}-${dream.startedAt}.json`);
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ startedAt: dream.startedAt, topics: dream.topics, peerSessions: dream.peerSessions }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ...dream, file };
  } catch (err) {
    log.warn("dream_pending_save_failed", { reason: String((err as Error)?.message ?? err).slice(0, 200) });
    return dream;
  }
}

export function clearPendingDream(dream: PendingDream): void {
  if (!dream.file) return;
  try {
    fs.rmSync(dream.file, { force: true });
  } catch (err) {
    log.warn("dream_pending_clear_failed", { reason: String((err as Error)?.message ?? err).slice(0, 200) });
  }
}

/** Finish dreams whose session is gone. Returns how many are still running. */
export function finishOrphanedDreams(cwd: string): number {
  const memoryDir = getProjectMemoryDir(cwd);
  let files: string[];
  try {
    files = fs.readdirSync(memoryDir).filter((name) => PENDING_FILE_RE.test(name));
  } catch {
    return 0; // No memory folder yet.
  }
  const watermarkMtimeMs = watermarkTime(memoryDir);

  let running = 0;
  for (const name of files) {
    const file = path.join(memoryDir, name);
    let saved: PendingDream;
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf-8")) as PendingDream;
      if (!Number.isFinite(saved.startedAt) || typeof saved.topics !== "object" || saved.topics === null) {
        throw new Error("unexpected content");
      }
    } catch (err) {
      log.warn("dream_pending_unreadable", { name, reason: String((err as Error)?.message ?? err).slice(0, 200) });
      clearPendingDream({ startedAt: 0, topics: {}, file });
      continue;
    }
    if (!isDreamOver(saved.startedAt, watermarkMtimeMs, Date.now())) {
      running += 1;
      continue;
    }
    log.info("dream_finished_for_closed_session", { cwd });
    finishDream(cwd, { ...saved, file });
  }
  return running;
}

/** Safe to run twice for one dream. */
export function finishDream(cwd: string, dream: PendingDream): void {
  // Undo any deletion of strictly protected entries (*(pinned)* / *(enforced)*).
  try {
    const removed = removalsSince(cwd, dream.startedAt);
    const report = restoreProtectedTopicLines(path.join(getProjectMemoryDir(cwd), "topics"), dream.topics, (line) =>
      removed.has(entryHash(canonicalizeTopicLine(line))),
    );
    if (report.restored > 0) {
      log.warn("dream_restored_protected_entries", { restored: report.restored });
    }
    if (report.overCapTopics.length > 0) {
      log.warn("dream_restore_left_topic_over_cap", { topics: report.overCapTopics });
    }
    if (report.failed > 0) {
      log.error("dream_restore_write_failed", { failedTopics: report.failed });
    }
    if (report.restored > 0 || report.failed > 0 || report.overCapTopics.length > 0) {
      fileLog(
        "dreaming",
        report.failed > 0 ? "error" : "warn",
        "dreaming",
        `protected-memory reconcile: restored=${report.restored} over_cap=${report.overCapTopics.join(",") || "-"} failed=${report.failed}`,
      );
    }
  } catch (err) {
    log.error("dream_restore_failed", { reason: String((err as Error)?.message ?? err).slice(0, 200) });
    fileLog("dreaming", "error", "dreaming", "protected-memory restore failed", err);
  }
  // File log only — console.* leaks into the chat text box.
  try {
    rebuildAndOrganize(cwd);
  } catch (err) {
    fileLog("dreaming", "error", "dreaming", "rebuildAndOrganize failed", err);
  }
  try {
    const n = mergeProvenancePending(cwd);
    if (n > 0) fileLog("dreaming", "info", "dreaming", `merged provenance for ${n} entries`);
  } catch (err) {
    fileLog("dreaming", "error", "dreaming", "provenance merge failed", err);
  }
  // A dream that failed leaves them for the next one.
  if (dream.peerSessions?.length && watermarkTime(getProjectMemoryDir(cwd)) >= dream.startedAt) deletePeerSessions(dream.peerSessions);
  clearPendingDream(dream);
}
