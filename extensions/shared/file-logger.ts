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

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { nearestRealPath, resolveSetting } from "../orchestrator/project-settings.js";
import { formatErr, oneLine } from "./logger-core.mjs";

var logLevelDecision: (message: string, context: object) => void;
logLevelDecision = () => {};
export function setLogLevelDiagnosticLogger(logger: { info(message: string, context: object): void }): void {
  logLevelDecision = logger.info.bind(logger);
}

export type FileLogLevel = "debug" | "info" | "warn" | "error";

declare global {
  /** Session id shared between extensions through `globalThis`; set by {@link setGlobalSessionId}. */
  var __piConfigSessionId: string | undefined;
}

const SESSION_ID_ENV_KEY = "__PI_CONFIG_SESSION_ID";
let pendingLogLines: Array<{ name: string; line: string }> = [];

// Auto-init session ID from environment (subagent processes inherit parent's session ID)
if (!((globalThis as any).__piConfigSessionId) && process.env.__PI_CONFIG_SESSION_ID) {
  (globalThis as any).__piConfigSessionId = process.env.__PI_CONFIG_SESSION_ID;
}

export function setGlobalSessionId(id: string): void {
  process.env[SESSION_ID_ENV_KEY] = id;
  (globalThis as any).__piConfigSessionId = id;

  // Flush buffered log lines now that we have a session ID
  for (const { name, line } of pendingLogLines) {
    try {
      const logPath = getPiLogPath(name);
      if (logPath) appendLine(logPath, line);
    } catch (e) {
      recordWriteError(e);
    }
  }
  pendingLogLines = [];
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

function registerTestLogsCleanup(dir: string): void {
  testLogsDirsToClean.add(dir);
  if (testLogsCleanupRegistered) return;
  testLogsCleanupRegistered = true;
  process.once("exit", () => {
    for (const target of testLogsDirsToClean) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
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
  return path.join(INITIAL_TMPDIR, `pi-config-test-logs-${process.pid}`);
}

/** Pure path — no mkdir.
 *
 * Under `node:test` (`NODE_TEST_CONTEXT`), an unredirected (non-temp) `HOME` resolves into a
 * per-process temp directory so tests never mutate the real host `~/.pi/logs/` unless `HOME`
 * was explicitly redirected inside the OS temp tree or `PI_TEST_ALLOW_REAL_LOGS=1` is set.
 */
export function getPiLogsDir(): string {
  const home = process.env.HOME || os.homedir();
  if (isTestRealHomeBlocked(home)) {
    return getTestLogsRoot();
  }
  return path.join(home, ".pi", "logs");
}

/** Pure path — no mkdir. Returns null if session ID not yet set. */
export function getPiLogPath(name: string): string | null {
  const sid = (globalThis as any).__piConfigSessionId;
  if (!sid) return null;
  const safeSid = sid.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_");
  const prefix = logFilePrefixes.get(name);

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
  logFilePrefixes.set(name, prefix);
}

function recordWriteError(err: unknown): void {
  fileLogErrorCount += 1;
  lastFileLogError =
    err instanceof Error ? err.message : String(err);
}

function appendLine(filePath: string, line: string): void {
  // Fast path: append directly; only mkdirSync on ENOENT so mid-process dir
  // deletions still recover without a stale dir cache or per-write mkdir syscalls.
  try {
    fs.appendFileSync(filePath, line, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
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

function resolveMinLevel(name: string): number {
  const settingKey = `log_${name.replace(/-/g, "_")}`;
  const resolved = resolveSetting(process.cwd(), settingKey, { audit: true });
  if (resolved && typeof resolved.value === "string" && resolved.value in LEVEL_ORDER) {
    const source = resolved.source === "E" ? "environment" : resolved.source === "D" ? "default" : "setting";
    logLevelDecision("resolved log level", { name, source, level: resolved.value });
    return LEVEL_ORDER[resolved.value];
  }

  const envKey = `PI_LOG_${name.replace(/-/g, "_").toUpperCase()}`;
  const val = process.env[envKey];
  if (val && val in LEVEL_ORDER) {
    logLevelDecision("resolved log level", { name, source: "environment", level: val });
    return LEVEL_ORDER[val];
  }

  logLevelDecision("resolved log level", { name, source: "default", level: "info" });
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

/** Persist an already formatted canonical logger line. */
export function writeFileLogLine(name: string, line: string): boolean {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const logPath = getPiLogPath(name);
  if (!logPath) {
    pendingLogLines.push({ name, line });
    return true;
  }
  try {
    const testRoot = getTestLogsRoot();
    if (logPath === testRoot || logPath.startsWith(testRoot + path.sep)) {
      registerTestLogsCleanup(testRoot);
    }
    appendLine(logPath, line);
    return true;
  } catch (primaryErr) {
    recordWriteError(primaryErr);
    // Never the OS temp dir: `.pi/tmp` is what the tmp cleanup sweeps. The project comes
    // first so its sweep owns the file; home is the second chance when the checkout is
    // read-only or has been deleted under us.
    const fallbackDirs: string[] = [];
    try {
      fallbackDirs.push(path.join(process.cwd(), ".pi", "tmp", "pi-logs"));
    } catch {
      /* cwd removed — the home fallback below still works */
    }
    try {
      const home = process.env.HOME || os.homedir();
      if (isTestRealHomeBlocked(home)) {
        const testFallbackRoot = `${getTestLogsRoot()}-fallback`;
        registerTestLogsCleanup(testFallbackRoot);
        fallbackDirs.push(testFallbackRoot);
      } else {
        fallbackDirs.push(path.join(home, ".pi", "tmp", "pi-logs"));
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
    for (const fallbackDir of fallbackDirs) {
      try {
        appendLine(path.join(fallbackDir, `${safe}.log`), fallbackLine);
        return true;
      } catch (fallbackErr) {
        recordWriteError(fallbackErr);
      }
    }
    return false;
  }
}
