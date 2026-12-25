import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createLoggerCore } from "./logger-core.mjs";

const LEVEL_ORDER = { off: -1, debug: 0, info: 1, warn: 2, error: 3 };

const testLogsDirsToClean = new Set();
let testLogsCleanupRegistered = false;
const reapedParents = new Set();
const ensuredTestRoots = new Set();
const validatedBaseDirs = new Map();
const TEST_LOGS_TOKEN = randomBytes(8).toString("hex");
const TEST_LOGS_DIR_PATTERN = /^pi-config-test-logs-(\d+)-[0-9a-f]{16}$/;

function nearestRealPath(target) {
  const absolute = resolve(target);
  const tail = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}

const INITIAL_TMPDIR = nearestRealPath(tmpdir());

function isInsideTempTree(targetPath) {
  const target = nearestRealPath(targetPath);
  if (target === INITIAL_TMPDIR || target.startsWith(INITIAL_TMPDIR + sep)) return true;
  const current = nearestRealPath(tmpdir());
  return target === current || target.startsWith(current + sep);
}

function isOwnedRealDir(dir) {
  try {
    const st = lstatSync(dir);
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    return !st.isSymbolicLink() && st.isDirectory() && (myUid === null || st.uid === myUid);
  } catch {
    return false;
  }
}

function cleanupTestLogDirs() {
  for (const target of testLogsDirsToClean) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function registerTestLogsCleanup(dir) {
  testLogsDirsToClean.add(dir);
  if (testLogsCleanupRegistered) return;
  testLogsCleanupRegistered = true;
  process.once("exit", cleanupTestLogDirs);
  for (const [signal, code] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]]) {
    process.once(signal, () => {
      cleanupTestLogDirs();
      if (process.listenerCount(signal) === 0) {
        process.exit(128 + code);
      }
    });
  }
}

function reapDeadTestLogDirs(parentDir) {
  if (reapedParents.has(parentDir)) return;
  reapedParents.add(parentDir);
  let entries;
  try {
    entries = readdirSync(parentDir);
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
      continue;
    } catch (err) {
      if (err?.code !== "ESRCH") continue;
    }
    const candidate = join(parentDir, name);
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (myUid !== null && st.uid !== myUid) continue;
      rmSync(candidate, { recursive: true, force: true });
    } catch {
      /* already gone or raced */
    }
  }
}

function getTestLogsParentDir() {
  const baseCandidate = process.env.PI_TEST_TMP_BASE || join(INITIAL_TMPDIR, "pi-config-tests");
  const cached = validatedBaseDirs.get(baseCandidate);
  if (cached !== undefined) return cached;
  if (isInsideTempTree(baseCandidate)) {
    const resolved = nearestRealPath(baseCandidate);
    if (!existsSync(resolved)) {
      return resolved;
    }
    if (isOwnedRealDir(resolved)) {
      validatedBaseDirs.set(baseCandidate, resolved);
      return resolved;
    }
  }
  return INITIAL_TMPDIR;
}

function getTestLogsRoot() {
  return join(getTestLogsParentDir(), `pi-config-test-logs-${process.pid}-${TEST_LOGS_TOKEN}`);
}

function ensurePrivateTestLogsRoot(testRoot, force = false) {
  if (!force && ensuredTestRoots.has(testRoot)) return;
  if (force) validatedBaseDirs.clear();
  const parentDir = dirname(testRoot);
  if (parentDir !== INITIAL_TMPDIR) {
    if (!isInsideTempTree(parentDir)) {
      throw new Error(`Refusing test log parent outside temp tree: ${parentDir}`);
    }
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }
    if (!isOwnedRealDir(parentDir) || !isInsideTempTree(parentDir)) {
      throw new Error(`Refusing unsafe test log parent directory: ${parentDir}`);
    }
  }
  reapDeadTestLogDirs(INITIAL_TMPDIR);
  reapDeadTestLogDirs(parentDir);
  registerTestLogsCleanup(testRoot);
  try {
    mkdirSync(testRoot, { mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(testRoot, 0o700);
      } catch {
        /* best effort */
      }
    }
    ensuredTestRoots.add(testRoot);
    return;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }
  if (!isOwnedRealDir(testRoot)) {
    throw new Error(`Refusing unsafe test log directory: ${testRoot}`);
  }
  ensuredTestRoots.add(testRoot);
}

/**
 * Pure log-path resolver shared by standalone `.mjs` loggers (`install-logger.mjs`,
 * `podman-peer-image.mjs`). Under `NODE_TEST_CONTEXT`, an unredirected (non-temp) home
 * resolves into a private `0o700` per-process temp root unless `PI_TEST_ALLOW_REAL_LOGS=1`.
 */
export function resolveGuardedLogPath(homeDir, ...segments) {
  const effectiveHome = homeDir ?? homedir();
  if (
    process.env.NODE_TEST_CONTEXT !== undefined &&
    process.env.PI_TEST_ALLOW_REAL_LOGS !== "1" &&
    !isInsideTempTree(effectiveHome)
  ) {
    return join(getTestLogsRoot(), ...segments);
  }
  return join(effectiveHome, ".pi", "logs", ...segments);
}

function findTestLogsRootInPath(filePath) {
  let current = resolve(filePath);
  for (;;) {
    if (TEST_LOGS_DIR_PATTERN.test(basename(current))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Append a log line safely: validates/creates the private `0o700` test root when `filePath`
 * targets a guarded test logs root, and avoids redundant per-write `mkdirSync` calls.
 */
export function appendGuardedLogLine(filePath, line) {
  const testRoot = findTestLogsRootInPath(filePath);
  if (testRoot) {
    ensurePrivateTestLogsRoot(testRoot);
  }
  try {
    appendFileSync(filePath, line, { mode: 0o600 });
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    if (testRoot && !existsSync(testRoot)) {
      ensurePrivateTestLogsRoot(testRoot, true);
    }
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    appendFileSync(filePath, line, { mode: 0o600 });
  }
}

/** `homeDir`: folder whose `.pi/logs` gets the file. Scripts for developing this repo pass the repo. */
export function createLogger(name, prefix, homeDir) {
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const envKey = `PI_LOG_${name.replaceAll("-", "_").toUpperCase()}`;
  const minimum = LEVEL_ORDER[process.env[envKey] ?? "info"] ?? LEVEL_ORDER.info;
  return createLoggerCore(name, prefix, {
    isLevelEnabled: level => minimum >= 0 && LEVEL_ORDER[level] >= minimum,
    write: line => {
      const logPath = resolveGuardedLogPath(homeDir ?? homedir(), safeName, "install.log");
      appendGuardedLogLine(logPath, line);
    },
  });
}
