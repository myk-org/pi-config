/**
 * Append-only file logger for extensions.
 *
 * NEVER use console.* for operational/debug messages in extensions — pi
 * surfaces them into the chat text box. Write here instead:
 *   ~/.pi/logs/<name>/<PI_SESSION_ID>.log
 *
 * I/O is intentionally synchronous (mkdirSync/appendFileSync). Call sites are
 * low-volume ops events (reaper, discovery, dream complete) — not hot loops.
 * Async would force every caller to await and risk unordered lines.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getGlobalSettingsPath,
  nearestRealPath,
  readSettingsObject,
  resolveSetting,
  SETTINGS_KEYS,
} from "../orchestrator/project-settings.js";
import { parseLogLimits, type LogLimits } from "./log-limits.js";
import { formatErr, oneLine } from "./logger-core.mjs";

var logLevelDecision: (message: string, context: object) => void;
logLevelDecision = () => {};
export function setLogLevelDiagnosticLogger(logger: { info(message: string, context: object): void }): void {
  logLevelDecision = logger.info.bind(logger);
}

export type FileLogLevel = "debug" | "info" | "warn" | "error";

export interface PendingLogLine {
  name: string;
  line: string;
  prefix?: string;
}

declare global {
  /** Session id shared between extensions through `globalThis`; set by {@link setGlobalSessionId}. */
  var __piConfigSessionId: string | undefined;
  /** Pre-session buffered log lines shared across separate `jiti` module instances. */
  var __piConfigPendingLogLines: PendingLogLine[] | undefined;
}

const SESSION_ID_ENV_KEY = "__PI_CONFIG_SESSION_ID";
export const MAX_PENDING_LOG_LINES = 1_000;

function getPendingLogLines(): PendingLogLine[] {
  const g = globalThis as typeof globalThis & { __piConfigPendingLogLines?: PendingLogLine[] };
  if (!Array.isArray(g.__piConfigPendingLogLines)) {
    g.__piConfigPendingLogLines = [];
  }
  return g.__piConfigPendingLogLines;
}

/** Drop buffered pre-session log lines (tests). */
export function clearPendingLogLines(): void {
  getPendingLogLines().length = 0;
}

function flushPendingLogLines(): void {
  const pending = getPendingLogLines();
  if (pending.length === 0) return;
  if (!(globalThis as any).__piConfigSessionId) return;
  // Drain before writing so re-entrant writes cannot duplicate buffered lines.
  const batch = pending.splice(0, pending.length);
  for (const { name, line, prefix } of batch) {
    try {
      const logPath = resolvePiLogPath(name, prefix);
      if (logPath) writeResolvedLogLine(name, line, logPath);
    } catch (e) {
      recordWriteError(e);
    }
  }
}

// Auto-init session ID from environment (subagent processes inherit parent's session ID)
if (!((globalThis as any).__piConfigSessionId) && process.env.__PI_CONFIG_SESSION_ID) {
  (globalThis as any).__piConfigSessionId = process.env.__PI_CONFIG_SESSION_ID;
}

export function setGlobalSessionId(id: string): void {
  if ((globalThis as any).__piConfigSessionId !== id) getLiveLogs().files.clear();
  process.env[SESSION_ID_ENV_KEY] = id;
  (globalThis as any).__piConfigSessionId = id;
  flushPendingLogLines();
}

/** Last filesystem failure from fileLog (for diagnostics; never console.*). */
let lastFileLogError: string | null = null;
let fileLogErrorCount = 0;

export function getLastFileLogError(): string | null {
  return lastFileLogError;
}

export function getFileLogErrorCount(): number {
  return fileLogErrorCount;
}

const testLogsDirsToClean = new Set<string>();
let testLogsCleanupRegistered = false;
const reapedParents = new Set<string>();
const ensuredTestRoots = new Set<string>();
const validatedBaseDirs = new Map<string, string>();
const TEST_LOGS_TOKEN = randomBytes(8).toString("hex");
const TEST_LOGS_DIR_PATTERN = /^pi-config-test-logs-(\d+)-[0-9a-f]{16}$/;

function cleanupTestLogDirs(): void {
  for (const target of testLogsDirsToClean) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function registerTestLogsCleanup(dir: string): void {
  testLogsDirsToClean.add(dir);
  if (testLogsCleanupRegistered) return;
  testLogsCleanupRegistered = true;
  process.once("exit", cleanupTestLogDirs);
  for (const [signal, code] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
    process.once(signal, () => {
      cleanupTestLogDirs();
      // Only exit if no application/test handler owns this signal.
      if (process.listenerCount(signal) === 0) {
        process.exit(128 + code);
      }
    });
  }
}

function reapDeadTestLogDirs(parentDir: string): void {
  if (reapedParents.has(parentDir)) return;
  reapedParents.add(parentDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(parentDir);
  } catch {
    return;
  }
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const name of entries) {
    const match = TEST_LOGS_DIR_PATTERN.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // process still alive (or EPERM for another user)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") continue;
    }
    const candidate = path.join(parentDir, name);
    try {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (myUid !== null && st.uid !== myUid) continue;
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {
      /* already gone or raced */
    }
  }
}

function isOwnedRealDir(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    return !st.isSymbolicLink() && st.isDirectory() && (myUid === null || st.uid === myUid);
  } catch {
    return false;
  }
}

function getTestLogsParentDir(): string {
  // Place each process's own private log root directly under the shared test base
  // (`PI_TEST_TMP_BASE` or `<tmpdir>/pi-config-tests`), NEVER inside a parent's `run-<ppid>`
  // directory, so a parent exiting cannot delete a still-running child's active log dir.
  const baseCandidate = process.env.PI_TEST_TMP_BASE || path.join(INITIAL_TMPDIR, "pi-config-tests");
  const cached = validatedBaseDirs.get(baseCandidate);
  if (cached !== undefined) return cached;
  if (isInsideTempTree(baseCandidate)) {
    const resolved = nearestRealPath(baseCandidate);
    if (!fs.existsSync(resolved)) {
      return resolved;
    }
    if (isOwnedRealDir(resolved)) {
      validatedBaseDirs.set(baseCandidate, resolved);
      return resolved;
    }
  }
  return INITIAL_TMPDIR;
}

function ensurePrivateTestLogsRoot(testRoot: string, force = false): void {
  if (!force && ensuredTestRoots.has(testRoot)) return;
  if (force) validatedBaseDirs.clear();
  const parentDir = path.dirname(testRoot);
  if (parentDir !== INITIAL_TMPDIR) {
    if (!isInsideTempTree(parentDir)) {
      throw new Error(`Refusing test log parent outside temp tree: ${parentDir}`);
    }
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }
    if (!isOwnedRealDir(parentDir) || !isInsideTempTree(parentDir)) {
      throw new Error(`Refusing unsafe test log parent directory: ${parentDir}`);
    }
  }
  reapDeadTestLogDirs(INITIAL_TMPDIR);
  reapDeadTestLogDirs(parentDir);
  registerTestLogsCleanup(testRoot);
  try {
    fs.mkdirSync(testRoot, { mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(testRoot, 0o700);
      } catch {
        /* best effort */
      }
    }
    ensuredTestRoots.add(testRoot);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  }
  if (!isOwnedRealDir(testRoot)) {
    throw new Error(`Refusing unsafe test log directory: ${testRoot}`);
  }
  ensuredTestRoots.add(testRoot);
}

const INITIAL_TMPDIR = nearestRealPath(os.tmpdir());

function isInsideTempTree(targetPath: string): boolean {
  const target = nearestRealPath(targetPath);
  if (target === INITIAL_TMPDIR || target.startsWith(INITIAL_TMPDIR + path.sep)) return true;
  const current = nearestRealPath(os.tmpdir());
  return target === current || target.startsWith(current + path.sep);
}

function isTestRealHomeBlocked(home: string): boolean {
  return (
    process.env.NODE_TEST_CONTEXT !== undefined &&
    process.env.PI_TEST_ALLOW_REAL_LOGS !== "1" &&
    !isInsideTempTree(home)
  );
}

function getTestLogsRoot(): string {
  return path.join(getTestLogsParentDir(), `pi-config-test-logs-${process.pid}-${TEST_LOGS_TOKEN}`);
}

/** Pure path — no mkdir.
 *
 * Under `node:test` (`NODE_TEST_CONTEXT`), an unredirected (non-temp) home resolves into a
 * private per-process temp directory so tests never mutate the real host `~/.pi/logs/` unless
 * the test home is inside the OS temp tree or `PI_TEST_ALLOW_REAL_LOGS=1` is set.
 */
export function getPiLogsDir(): string {
  const home = os.homedir();
  if (isTestRealHomeBlocked(home)) {
    return getTestLogsRoot();
  }
  return path.join(home, ".pi", "logs");
}

function resolvePiLogPath(name: string, prefixOverride?: string): string | null {
  const sid = (globalThis as any).__piConfigSessionId;
  if (!sid) return null;
  const safeSid = sid.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_");
  const prefix = prefixOverride ?? logFilePrefixes.get(name);

  const parentSid = process.env.__PI_PARENT_SESSION_ID;
  if (parentSid && parentSid !== sid) {
    // Subagent: nest under parent session
    const safeParentSid = parentSid.replace(/[^a-zA-Z0-9._-]/g, "_");
    const filename = prefix ? `${prefix}-${safeSid}.log` : `${safeSid}.log`;
    return path.join(getPiLogsDir(), safe, safeParentSid, filename);
  }

  // Parent: use <name>/<sid>/main.log (or <prefix>-main.log)
  const filename = prefix ? `${prefix}-main.log` : "main.log";
  return path.join(getPiLogsDir(), safe, safeSid, filename);
}

/** Pure path — no mkdir. Returns null if session ID not yet set. */
export function getPiLogPath(name: string): string | null {
  return resolvePiLogPath(name);
}

const logFilePrefixes: Map<string, string> = new Map();

export function setLogFilePrefix(name: string, prefix: string): void {
  const sid = (globalThis as any).__piConfigSessionId;
  if (sid) {
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_");
    const safeSid = sid.replace(/[^a-zA-Z0-9._-]/g, "_");
    const oldPath = path.join(getPiLogsDir(), safe, safeSid, "main.log");
    const newPath = path.join(getPiLogsDir(), safe, safeSid, `${prefix}-main.log`);
    try {
      if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
        fs.renameSync(oldPath, newPath);
      } else if (fs.existsSync(oldPath) && fs.existsSync(newPath)) {
        fs.appendFileSync(newPath, fs.readFileSync(oldPath, "utf-8"));
        fs.unlinkSync(oldPath);
      }
    } catch {}
  }
  // Stamp unprefixed pre-session buffered entries so cross-instance flushes route to this prefix.
  for (const entry of getPendingLogLines()) {
    if (entry.name === name && entry.prefix === undefined) {
      entry.prefix = prefix;
    }
  }
  logFilePrefixes.set(name, prefix);
}

function recordWriteError(err: unknown): void {
  fileLogErrorCount += 1;
  lastFileLogError =
    err instanceof Error ? err.message : String(err);
}

/**
 * Current `~/.pi/logs` limits, in the `Env > Global > Default` order of a `global_only` setting.
 * Read raw: the settings getter replaces an invalid value with the default, which would delete
 * logs the user tried to keep.
 */
export function readLogLimits(): LogLimits {
  const global = readSettingsObject(getGlobalSettingsPath()) as Record<string, unknown>;
  return parseLogLimits((key) => {
    const def = SETTINGS_KEYS[key];
    const env = def.env ? process.env[def.env] : undefined;
    return env !== undefined && env !== "" ? env : key in global ? global[key] : def.default;
  });
}

/** Re-read the limit this often; also bounds how long a changed setting takes to apply. */
const MAX_FILE_BYTES_CACHE_MS = 30_000;
let maxFileBytesCache = { value: 0, at: 0 };
/** Bytes this process may still append to a file before checking its real size. */
const appendBudget = new Map<string, number>();
const MAX_TRACKED_BUDGETS = 1_000;

function getMaxFileBytes(): number {
  const now = Date.now();
  if (now - maxFileBytesCache.at >= MAX_FILE_BYTES_CACHE_MS) {
    // Stamp first: reading settings may log, which re-enters this function.
    maxFileBytesCache = { value: maxFileBytesCache.value, at: now };
    maxFileBytesCache.value = readLogLimits().maxFileBytes;
  }
  return maxFileBytesCache.value;
}

/** Drop the cached size limit and per-file budgets (tests). */
export function clearLogRotationState(): void {
  maxFileBytesCache = { value: 0, at: 0 };
  appendBudget.clear();
}

/** A rotation takes microseconds; an older claim was left by a process that died. */
const STALE_ROTATION_CLAIM_MS = 10_000;

/**
 * Rename a full log while holding `<file>.rotate`. Without it, two processes that both saw a full
 * file could rotate twice, and the second would replace the old copy with a nearly empty one.
 * Returns the size of the live file afterwards.
 */
function rotateClaimed(filePath: string, bytes: number, maxBytes: number): number {
  const sizeOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const claim = `${filePath}.rotate`;
  try {
    fs.closeSync(fs.openSync(claim, "wx"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    const claimedAt = fs.statSync(claim, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - claimedAt > STALE_ROTATION_CLAIM_MS) fs.rmSync(claim, { force: true });
    // Another process is rotating; the next size check follows shortly.
    return sizeOf(filePath);
  }
  try {
    // Another process may have rotated it since the caller looked.
    const size = sizeOf(filePath);
    if (size === 0 || size + bytes <= maxBytes) return size;
    fs.renameSync(filePath, `${filePath}.1`);
    return 0;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

/**
 * Move a full log to `<file>.1`, replacing the previous copy. The size is counted in memory;
 * several processes can share a file, so the real size is checked at least every tenth of the
 * limit. Failure to rotate never blocks logging.
 */
function rotateIfFull(filePath: string, bytes: number): void {
  try {
    const maxBytes = getMaxFileBytes();
    if (maxBytes <= 0) return;
    const budget = appendBudget.get(filePath);
    if (budget !== undefined && budget >= bytes) {
      appendBudget.set(filePath, budget - bytes);
      return;
    }
    let size = fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0 && size + bytes > maxBytes) size = rotateClaimed(filePath, bytes, maxBytes);
    if (appendBudget.size >= MAX_TRACKED_BUDGETS) appendBudget.clear();
    appendBudget.set(filePath, Math.max(0, Math.min(maxBytes - size, Math.ceil(maxBytes / 10)) - bytes));
  } catch (err) {
    recordWriteError(err);
  }
}

/** Well below the day after which the sweep takes a file for abandoned. */
const LIVE_LOG_TOUCH_MS = 6 * 60 * 60 * 1000;
interface LiveLogs {
  files: Set<string>;
  timer?: ReturnType<typeof setInterval>;
}
const LIVE_LOGS_SYMBOL = Symbol.for("pi-config.liveLogs");

/** Logs this process wrote in the current session, shared by all copies of this module. */
function getLiveLogs(): LiveLogs {
  const host = globalThis as { [LIVE_LOGS_SYMBOL]?: LiveLogs };
  return (host[LIVE_LOGS_SYMBOL] ??= { files: new Set() });
}

/** Refresh the timestamps of this session's logs, so the sweep never takes an idle one for abandoned. */
export function touchLiveLogs(): void {
  const { files } = getLiveLogs();
  const now = new Date();
  for (const file of files) {
    try {
      fs.utimesSync(file, now, now);
    } catch (err) {
      files.delete(file);
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") recordWriteError(err);
    }
  }
}

function trackLiveLog(filePath: string): void {
  const live = getLiveLogs();
  live.files.add(filePath);
  if (live.timer) return;
  live.timer = setInterval(touchLiveLogs, LIVE_LOG_TOUCH_MS);
  live.timer.unref?.();
}

function appendLine(filePath: string, line: string, testRoot?: string): void {
  trackLiveLog(filePath);
  rotateIfFull(filePath, Buffer.byteLength(line));
  // Fast path: append directly; only mkdirSync on ENOENT so mid-process dir
  // deletions still recover without a stale dir cache or per-write mkdir syscalls.
  try {
    fs.appendFileSync(filePath, line, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    if (testRoot && !fs.existsSync(testRoot)) ensurePrivateTestLogsRoot(testRoot, true);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, line, "utf-8");
  }
}

/**
 * Append one physical line to ~/.pi/logs/<name>/<session>.log.
 * Never writes to console.* (chat UI leak).
 * Returns true on success.
 * On primary-path failure, tries `~/.pi/tmp/pi-logs` then `<cwd>/.pi/tmp/pi-logs`: both are
 * swept by the tmp cleanup, and the home one still works when the checkout is read-only.
 */
const LEVEL_ORDER: Record<string, number> = Object.assign(Object.create(null), { off: -1, debug: 0, info: 1, warn: 2, error: 3 });

/** Match settings mtime throttle — burst register calls must not re-stat. */
const MIN_LEVEL_CACHE_MS = 30_000;
const minLevelCache = new Map<string, { level: number; at: number }>();
/** Level pinned by a test (see setLogLevelPin) — decided before settings and environment. */
const levelPins = new Map<string, number>();

/** Last reported level per logger — levels are re-resolved every 30s, usually unchanged. */
const lastReportedLevel = new Map<string, string>();

function logLevelIfChanged(context: { name: string; source: string; level: string }): void {
  const key = `${context.source}:${context.level}`;
  const last = lastReportedLevel.get(context.name);
  if (last === key) return;
  lastReportedLevel.set(context.name, key);
  // A default is not a decision: every process would write one line per logger for it.
  if (last === undefined && context.source === "default") return;
  logLevelDecision("resolved log level", context);
}

function resolveMinLevel(name: string): number {
  const settingKey = `log_${name.replace(/-/g, "_")}`;
  const resolved = resolveSetting(process.cwd(), settingKey, { audit: true });
  if (resolved && typeof resolved.value === "string" && resolved.value in LEVEL_ORDER) {
    const source = resolved.source === "E" ? "environment" : resolved.source === "D" ? "default" : "setting";
    logLevelIfChanged({ name, source, level: resolved.value });
    return LEVEL_ORDER[resolved.value];
  }

  const envKey = `PI_LOG_${name.replace(/-/g, "_").toUpperCase()}`;
  const val = process.env[envKey];
  if (val && val in LEVEL_ORDER) {
    logLevelIfChanged({ name, source: "environment", level: val });
    return LEVEL_ORDER[val];
  }

  logLevelIfChanged({ name, source: "default", level: "info" });
  return LEVEL_ORDER.info;
}

function getMinLevel(name: string): number {
  const pinned = levelPins.get(name);
  if (pinned !== undefined) return pinned;
  const now = Date.now();
  const hit = minLevelCache.get(name);
  if (hit && now - hit.at < MIN_LEVEL_CACHE_MS) return hit.level;
  const level = resolveMinLevel(name);
  minLevelCache.set(name, { level, at: now });
  return level;
}

/** Drop cached min levels (tests). No fileLog here — this is the log filter. */
export function clearLogLevelCache(): void {
  minLevelCache.clear();
  lastReportedLevel.clear();
}

/**
 * Pin a logger's level for tests, `null` to release it (tests).
 * Wins over the `log_<name>` setting and `PI_LOG_<NAME>`, so a test asserting on log lines does not
 * depend on the machine's settings or environment.
 */
export function setLogLevelPin(name: string, level: FileLogLevel | null): void {
  if (level === null) levelPins.delete(name);
  else levelPins.set(name, LEVEL_ORDER[level]);
}

/**
 * True when `level` would be written for `name`.
 * Same sources as fileLog (log_<name> setting, then PI_LOG_<NAME>, then info).
 * Cached 30s so debug gates on hot paths do not re-resolve settings.
 */
export function isLevelEnabled(name: string, level: FileLogLevel): boolean {
  const minLevel = getMinLevel(name);
  if (minLevel < 0) return false;
  return (LEVEL_ORDER[level] ?? 0) >= minLevel;
}

export function fileLog(
  name: string,
  level: FileLogLevel,
  prefix: string,
  message: string,
  err?: unknown,
): boolean {
  const minLevel = getMinLevel(name);
  if (minLevel < 0) return true; // logging disabled (off)
  if ((LEVEL_ORDER[level] ?? 0) < minLevel) return true; // filtered

  const detail =
    err !== undefined ? ` ${formatErr(err)}` : "";
  return writeFileLogLine(name, `${new Date().toISOString()} [${level}] [${prefix}] ${oneLine(message)}${detail}\n`);
}

function writeResolvedLogLine(name: string, line: string, logPath: string): boolean {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  try {
    const testRoot = getTestLogsRoot();
    const isUnderTestRoot = logPath === testRoot || logPath.startsWith(testRoot + path.sep);
    if (isUnderTestRoot) {
      ensurePrivateTestLogsRoot(testRoot);
    }
    appendLine(logPath, line, isUnderTestRoot ? testRoot : undefined);
    return true;
  } catch (primaryErr) {
    recordWriteError(primaryErr);
    // Never the OS temp dir: `.pi/tmp` is what the tmp cleanup sweeps. The project comes
    // first so its sweep owns the file; home is the second chance when the checkout is
    // read-only or has been deleted under us.
    const fallbackDirs: Array<{ dir: string; testRoot?: string }> = [];
    try {
      fallbackDirs.push({ dir: path.join(process.cwd(), ".pi", "tmp", "pi-logs") });
    } catch {
      /* cwd removed — the home fallback below still works */
    }
    try {
      const home = os.homedir();
      if (isTestRealHomeBlocked(home)) {
        const testRoot = getTestLogsRoot();
        ensurePrivateTestLogsRoot(testRoot);
        fallbackDirs.push({ dir: path.join(testRoot, "fallback"), testRoot });
      } else {
        fallbackDirs.push({ dir: path.join(home, ".pi", "tmp", "pi-logs") });
      }
    } catch {
      /* no home — nothing left to try */
    }
    const sid = (globalThis as any).__piConfigSessionId as string | undefined;
    const parentSid = process.env.__PI_PARENT_SESSION_ID;
    const effectiveSid = parentSid && parentSid !== sid ? parentSid : sid;
    const safeSid = effectiveSid ? effectiveSid.replace(/[^a-zA-Z0-9._-]/g, "_") : "";
    const fallbackLine = safeSid
      ? /^\S+\s+\[[a-z]+\]\s+/i.test(line)
        ? line.replace(/^(\S+\s+\[[a-z]+\]\s+)/i, `$1[session=${safeSid}] `)
        : `[session=${safeSid}] ${line}`
      : line;
    for (const { dir: fallbackDir, testRoot: fallbackTestRoot } of fallbackDirs) {
      try {
        appendLine(path.join(fallbackDir, `${safe}.log`), fallbackLine, fallbackTestRoot);
        return true;
      } catch (fallbackErr) {
        recordWriteError(fallbackErr);
      }
    }
    return false;
  }
}

/** Persist an already formatted canonical logger line. */
export function writeFileLogLine(name: string, line: string): boolean {
  const logPath = getPiLogPath(name);
  if (!logPath) {
    const pending = getPendingLogLines();
    if (pending.length >= MAX_PENDING_LOG_LINES) {
      pending.splice(0, pending.length - MAX_PENDING_LOG_LINES + 1);
    }
    const prefix = logFilePrefixes.get(name);
    pending.push(prefix !== undefined ? { name, line, prefix } : { name, line });
    return true;
  }
  flushPendingLogLines();
  return writeResolvedLogLine(name, line, logPath);
}
