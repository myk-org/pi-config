/**
 * Shared global AFK presence file (`~/.pi/afk.json`) and `/afk` command parser (#1784).
 *
 * Security & architecture invariants:
 * - Standalone daemon safe: zero runtime imports from `@earendil-works/*` or `typebox`
 *   so `scripts/pidash-api.ts` and `extensions/orchestrator/afk-state.ts` share one
 *   authoritative reader/writer.
 * - Strictly presence-only schema: NEVER persists, parses, or broadcasts extra `/afk`
 *   instructions or elevated permissions (such as auto-merge authority).
 * - Atomic `0o600` temp+rename writes so concurrent sessions never observe partial JSON
 *   and inode changes are immediately visible to `statSync` freshness checks.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireTokenFileLock, ensurePrivateParentDir } from "./file-lock.js";
import { createLogger } from "./logger.js";

const log = createLogger("afk");

export const GLOBAL_AFK_SCHEMA_VERSION = 1 as const;

/**
 * Env var propagated to subagent children so nested interactive PTY `pi` sessions
 * (e.g., E2E test drivers) can read live global AFK presence without ever clearing
 * or overwriting the user's real `~/.pi/afk.json` (#1949).
 */
export const AFK_READONLY_PRESENCE_ENV = "PI_AFK_READONLY_PRESENCE";

/**
 * Env vars propagating parent session-local (`/afk --local`) AFK state to subagent
 * children without writing `~/.pi/afk.json` or claiming `"global"` AFK scope (#1949).
 */
export const AFK_LOCAL_FILE_ENV = "PI_AFK_LOCAL_FILE";
export const AFK_LOCAL_ACTIVE_ENV = "PI_AFK_LOCAL_ACTIVE";
export const AFK_LOCAL_REASON_ENV = "PI_AFK_LOCAL_REASON";
export const AFK_LOCAL_ACTIVATED_AT_ENV = "PI_AFK_LOCAL_ACTIVATED_AT";

export type AfkReason = "auto" | "manual";
export type AfkScope = "global" | "local";

/**
 * Presence-only payload persisted in `~/.pi/afk.json`.
 * Never carries free-form `/afk` instructions or elevated permissions.
 */
export interface GlobalAfkPresence {
  version: typeof GLOBAL_AFK_SCHEMA_VERSION;
  away: boolean;
  reason?: AfkReason;
  activatedAt?: number;
  sourceSessionKey?: string;
  sourcePid?: number;
  timeoutMinutes?: number;
  /** Epoch ms of the most recent verified interactive human input across sessions (#1784). */
  lastHumanActivityAt?: number;
}

export interface ParsedManualAfkCommand {
  isAfk: true;
  local: boolean;
  extraMessage: string;
}

const MANUAL_AFK_CMD_RE = /^\/afk(?:\s+([\s\S]*))?$/i;
const LOCAL_FLAG_RE = /^--local(?:\s+([\s\S]*))?$/i;

/**
 * Parse a raw user input for `/afk`, `/afk <extra msg>`, or `/afk --local [msg]`.
 * Returns `null` when `text` is not a `/afk` invocation.
 */
export function parseManualAfkCommand(text: string): ParsedManualAfkCommand | null {
  const trimmed = text.trim();
  const match = MANUAL_AFK_CMD_RE.exec(trimmed);
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  const localMatch = LOCAL_FLAG_RE.exec(rest);
  if (localMatch) {
    return {
      isAfk: true,
      local: true,
      extraMessage: (localMatch[1] ?? "").trim(),
    };
  }
  return {
    isAfk: true,
    local: false,
    extraMessage: rest,
  };
}

/** Resolve global AFK presence path, honoring `PI_AFK_FILE` override for hermetic tests. */
export function resolveGlobalAfkFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_AFK_FILE?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".pi", "afk.json");
}

/**
 * Validate and sanitize an arbitrary JSON value into the strict presence-only schema.
 * Drops any unknown fields so extra instructions or permissions can never leak via disk.
 */
export function sanitizeGlobalAfkPresence(raw: unknown): GlobalAfkPresence | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.away !== "boolean") return null;

  const lastHumanActivityAt =
    typeof obj.lastHumanActivityAt === "number" &&
    Number.isFinite(obj.lastHumanActivityAt) &&
    obj.lastHumanActivityAt > 0
      ? obj.lastHumanActivityAt
      : undefined;

  if (!obj.away) {
    return {
      version: GLOBAL_AFK_SCHEMA_VERSION,
      away: false,
      ...(lastHumanActivityAt !== undefined ? { lastHumanActivityAt } : {}),
    };
  }

  const reason: AfkReason = obj.reason === "auto" ? "auto" : "manual";
  const presence: GlobalAfkPresence = {
    version: GLOBAL_AFK_SCHEMA_VERSION,
    away: true,
    reason,
    ...(lastHumanActivityAt !== undefined ? { lastHumanActivityAt } : {}),
  };
  if (typeof obj.activatedAt === "number" && Number.isFinite(obj.activatedAt) && obj.activatedAt > 0) {
    presence.activatedAt = obj.activatedAt;
  }
  if (typeof obj.sourceSessionKey === "string" && obj.sourceSessionKey.trim().length > 0) {
    presence.sourceSessionKey = obj.sourceSessionKey.trim();
  }
  if (typeof obj.sourcePid === "number" && Number.isSafeInteger(obj.sourcePid) && obj.sourcePid > 0) {
    presence.sourcePid = obj.sourcePid;
  }
  if (
    reason === "auto" &&
    typeof obj.timeoutMinutes === "number" &&
    Number.isInteger(obj.timeoutMinutes) &&
    obj.timeoutMinutes > 0
  ) {
    presence.timeoutMinutes = obj.timeoutMinutes;
  }
  return presence;
}

/**
 * Fast `statSync` fingerprint (`ino:size:mtimeMs:ctimeMs`) for detecting atomic rewrites
 * even when two writes happen within the same millisecond. Returns `null` if absent.
 */
export function statGlobalAfkFingerprint(filePath: string = resolveGlobalAfkFilePath()): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      log.debug("global_afk_stat_failed", { filePath, error: String(err?.message ?? err) });
    }
    return null;
  }
}

/** Read and sanitize global AFK presence from disk. Never creates directories or files. */
export function readGlobalAfkPresence(filePath: string = resolveGlobalAfkFilePath()): GlobalAfkPresence | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return sanitizeGlobalAfkPresence(JSON.parse(raw));
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      log.debug("global_afk_read_failed", { filePath, error: String(err?.message ?? err) });
    }
    return null;
  }
}

function writeGlobalAfkPresenceUnlocked(sanitized: GlobalAfkPresence, filePath: string): boolean {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    ensurePrivateParentDir(filePath);
    fs.writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    log.debug("global_afk_written", {
      filePath,
      away: sanitized.away,
      reason: sanitized.reason ?? null,
      sourceSessionKey: sanitized.sourceSessionKey ?? null,
    });
    return true;
  } catch (err: any) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    log.warn("global_afk_write_failed", { filePath, error: String(err?.message ?? err) });
    return false;
  }
}

/**
 * Atomically read, transform, and write `~/.pi/afk.json` under a cross-process O_EXCL lock
 * (`${filePath}.lock`). Return `null` from `updater` to abort without modifying the file
 * (e.g., so dialog activity never clobbers a concurrent `away: true` episode).
 */
export function updateGlobalAfkPresenceLocked(
  updater: (current: GlobalAfkPresence | null) => GlobalAfkPresence | null,
  filePath: string = resolveGlobalAfkFilePath(),
): boolean {
  try {
    ensurePrivateParentDir(filePath);
  } catch (err: any) {
    log.warn("global_afk_write_failed", { filePath, error: String(err?.message ?? err) });
    return false;
  }

  const lockPath = `${filePath}.lock`;
  let lockErrCode: string | undefined;
  const release = acquireTokenFileLock(lockPath, {
    attempts: 20,
    sleepMs: 5,
    uniqueClaim: true,
    linkTemp: true,
    onError: (code) => {
      lockErrCode = code;
    },
  });
  if (!release) {
    log.warn("global_afk_lock_failed", { filePath, lockPath, code: lockErrCode ?? "LOCK_BUSY" });
    return false;
  }

  try {
    const current = readGlobalAfkPresence(filePath);
    const next = updater(current);
    if (next === null) return false;
    const sanitized = sanitizeGlobalAfkPresence(next);
    if (!sanitized) {
      log.warn("global_afk_write_rejected_invalid_payload");
      return false;
    }
    return writeGlobalAfkPresenceUnlocked(sanitized, filePath);
  } finally {
    release();
  }
}

/** Atomically write strictly sanitized global AFK presence (`0o600` temp file + rename under file lock). */
export function writeGlobalAfkPresence(
  presence: GlobalAfkPresence,
  filePath: string = resolveGlobalAfkFilePath(),
): boolean {
  const sanitized = sanitizeGlobalAfkPresence(presence);
  if (!sanitized) {
    log.warn("global_afk_write_rejected_invalid_payload");
    return false;
  }
  return updateGlobalAfkPresenceLocked(() => sanitized, filePath);
}
