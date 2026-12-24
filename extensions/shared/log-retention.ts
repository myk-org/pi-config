/**
 * Daily sweep of `~/.pi/logs` (#2091): trim oversized files, delete old ones, then delete
 * oldest-first until the total fits. Sessions and `pi-ws-server` both call it; a lock and a
 * timestamp keep it to one run a day per machine.
 *
 * Safe while other processes are logging: `file-logger.ts` reopens its file for every line, so
 * a deleted log is simply created again. It also refreshes the timestamps of a live session's
 * logs, so files touched in the last day are never deleted. Symlinks are never followed.
 */
import { constants, fstatSync, ftruncateSync, readSync, writeSync, type Dirent, type Stats } from "node:fs";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { acquireMtimeFileLock } from "./file-lock.js";
import { getPiLogsDir, readLogLimits } from "./file-logger.js";
import type { LogLimits } from "./log-limits.js";
import { createLogger } from "./logger.js";

const log = createLogger("log-retention");

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 60 * 60 * 1000;
/** Files written this recently may belong to a live session. */
const LIVE_WINDOW_MS = DAY_MS;
const LOCK_FILE = ".sweep.lock";
const STATE_FILE = ".sweep.json";
/** `main.log`, `main.log.1` left by rotation, and `main.log.rotate` left by an interrupted one. */
const LOG_FILE_RE = /\.log(\.1|\.rotate)?$/;

export interface LogSweepResult {
  /** Epoch milliseconds when the sweep finished. */
  at: number;
  beforeBytes: number;
  afterBytes: number;
  files: number;
  deleted: number;
  trimmed: number;
  /** True when only recently written files are left and they exceed the size limit. */
  overLimit: boolean;
}

export type LogSweepOutcome =
  | { status: "swept"; result: LogSweepResult }
  | { status: "skipped"; reason: "recent" | "locked" | "disabled" | "no_logs" };

interface LogFile {
  path: string;
  stat: Stats;
}

/** Regular log files below `dir`, and the directories visited (deepest last). */
async function scan(dir: string, files: LogFile[], dirs: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error: any) {
    log.debug("log_sweep_readdir_failed", { code: error?.code });
    return;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    // Dirent types come from lstat, so a symlink is neither a directory nor a file here.
    if (entry.isDirectory()) {
      dirs.push(target);
      await scan(target, files, dirs);
    } else if (entry.isFile() && LOG_FILE_RE.test(entry.name)) {
      try {
        files.push({ path: target, stat: await fsp.lstat(target) });
      } catch {
        // Deleted since the directory was read.
      }
    }
  }
}

/** Delete the exact file that was measured; false when it changed, vanished or failed. */
async function deleteFile(file: LogFile): Promise<boolean> {
  try {
    const live = await fsp.lstat(file.path);
    if (!live.isFile() || live.ino !== file.stat.ino || live.mtimeMs !== file.stat.mtimeMs) return false;
    await fsp.unlink(file.path);
    return true;
  } catch (error: any) {
    if (error?.code !== "ENOENT") log.warn("log_sweep_delete_failed", { file: file.path, code: error?.code });
    return false;
  }
}

/**
 * Keep the newest `maxBytes` of an oversized file as `<file>.1` and empty the original in
 * place. Truncating (not renaming) also works for daemons that keep the file open.
 */
async function trimFile(file: LogFile, maxBytes: number): Promise<boolean> {
  const backup = `${file.path}.1`;
  const partial = `${backup}.tmp`;
  try {
    await fsp.rm(partial, { force: true });
    const source = await fsp.open(file.path, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      const { size } = await source.stat();
      const target = await fsp.open(partial, "wx", 0o600);
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        let position = Math.max(0, size - maxBytes);
        while (position < size) {
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - position), position);
          if (bytesRead === 0) break;
          await target.write(buffer, 0, bytesRead);
          position += bytesRead;
        }
        // A daemon may have written meanwhile. Copy those lines and empty the file in one
        // synchronous step, which leaves other processes almost no time to write in between.
        for (let last = fstatSync(source.fd).size; position < last; ) {
          const bytesRead = readSync(source.fd, buffer, 0, Math.min(buffer.length, last - position), position);
          if (bytesRead === 0) break;
          writeSync(target.fd, buffer, 0, bytesRead);
          position += bytesRead;
        }
        ftruncateSync(source.fd, 0);
      } finally {
        await target.close();
      }
      await fsp.rename(partial, backup);
    } finally {
      await source.close();
    }
    return true;
  } catch (error: any) {
    log.warn("log_sweep_trim_failed", { file: file.path, code: error?.code });
    await fsp.rm(partial, { force: true }).catch(() => {});
    return false;
  }
}

/** Apply the limits to `logsDir`. `logsDir` must be a real directory, not a symlink. */
export async function sweepLogs(
  logsDir: string,
  limits: Pick<LogLimits, "retentionDays" | "maxBytes" | "maxFileBytes">,
  now: number = Date.now(),
): Promise<LogSweepResult> {
  const dirs: string[] = [];
  let files: LogFile[] = [];
  await scan(logsDir, files, dirs);
  const beforeBytes = files.reduce((sum, file) => sum + file.stat.size, 0);
  let deleted = 0;
  let trimmed = 0;

  if (limits.retentionDays > 0) {
    const cutoff = now - limits.retentionDays * DAY_MS;
    const kept: LogFile[] = [];
    for (const file of files) {
      if (file.stat.mtimeMs < cutoff && (await deleteFile(file))) deleted++;
      else kept.push(file);
    }
    files = kept;
  }

  if (limits.maxFileBytes > 0) {
    let didTrim = false;
    for (const file of files) {
      if (file.path.endsWith(".1") || file.stat.size <= limits.maxFileBytes) continue;
      if (await trimFile(file, limits.maxFileBytes)) {
        trimmed++;
        didTrim = true;
      }
    }
    if (didTrim) {
      files = [];
      await scan(logsDir, files, []);
    }
  }

  let total = files.reduce((sum, file) => sum + file.stat.size, 0);
  let count = files.length;
  if (limits.maxBytes > 0 && total > limits.maxBytes) {
    files.sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs);
    for (const file of files) {
      if (total <= limits.maxBytes) break;
      // Rotated copies are never written again, so they are always fair game.
      const live = !file.path.endsWith(".1") && now - file.stat.mtimeMs < LIVE_WINDOW_MS;
      if (live || !(await deleteFile(file))) continue;
      total -= file.stat.size;
      count--;
      deleted++;
    }
  }

  if (deleted > 0) {
    // rmdir only removes empty directories. Keep `logs/<name>`: a daemon creates it only once.
    for (const dir of dirs.reverse()) {
      if (path.dirname(dir) !== logsDir) await fsp.rmdir(dir).catch(() => {});
    }
  }

  return {
    at: Date.now(),
    beforeBytes,
    afterBytes: total,
    files: count,
    deleted,
    trimmed,
    overLimit: limits.maxBytes > 0 && total > limits.maxBytes,
  };
}

/** Result of the last sweep on this machine, or null. */
export async function readLastLogSweep(logsDir: string = getPiLogsDir()): Promise<LogSweepResult | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(logsDir, STATE_FILE), "utf-8"));
    return raw && typeof raw === "object" && Number.isFinite(raw.at) ? (raw as LogSweepResult) : null;
  } catch {
    return null;
  }
}

/** Replace the state file by rename, so an existing link is never written through. */
async function writeSweepState(logsDir: string, result: LogSweepResult): Promise<void> {
  const target = path.join(logsDir, STATE_FILE);
  const partial = `${target}.tmp`;
  await fsp.rm(partial, { force: true });
  await fsp.writeFile(partial, JSON.stringify(result), { mode: 0o600, flag: "wx" });
  await fsp.rename(partial, target);
}

/** Sweep unless one already ran in the last day. Never throws. */
export async function runDailyLogSweep(
  opts: { logsDir?: string; now?: number } = {},
): Promise<LogSweepOutcome> {
  const logsDir = opts.logsDir ?? getPiLogsDir();
  const now = opts.now ?? Date.now();
  try {
    const stat = await fsp.lstat(logsDir).catch(() => null);
    if (!stat?.isDirectory()) return { status: "skipped", reason: "no_logs" };

    const isRecent = async (): Promise<boolean> => {
      const last = await readLastLogSweep(logsDir);
      return last !== null && last.at <= now && now - last.at < DAY_MS;
    };
    if (await isRecent()) return { status: "skipped", reason: "recent" };

    const limits = readLogLimits();
    if (limits.invalid.length > 0) log.warn("log_sweep_invalid_setting", { keys: limits.invalid });
    if (limits.retentionDays === 0 && limits.maxBytes === 0 && limits.maxFileBytes === 0) {
      return { status: "skipped", reason: "disabled" };
    }

    const release = acquireMtimeFileLock(path.join(logsDir, LOCK_FILE), LOCK_STALE_MS, {
      onLockFailed: (error) => log.warn("log_sweep_lock_failed", { error: error?.message }),
    });
    if (!release) return { status: "skipped", reason: "locked" };
    try {
      if (await isRecent()) return { status: "skipped", reason: "recent" };
      const started = Date.now();
      const result = await sweepLogs(logsDir, limits, now);
      if (opts.now !== undefined) result.at = opts.now;
      await writeSweepState(logsDir, result);
      log.info("log_sweep", { ...result, elapsedMs: Date.now() - started });
      return { status: "swept", result };
    } finally {
      release();
    }
  } catch (error) {
    log.error("log_sweep_failed", error instanceof Error ? error : new Error(String(error)));
    return { status: "skipped", reason: "locked" };
  }
}
