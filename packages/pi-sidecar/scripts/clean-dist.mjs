#!/usr/bin/env node
/**
 * Portable postbuild cleanup for @myk-org/pi-sidecar.
 *
 * tsc and uv build share dist/. Strip Unix-only leftovers so npm pack never
 * ships Python wheels/sdists and so tests can run postbuild on Windows.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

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

function resolvePostbuildLogDir(name) {
  const home = homedir();
  if (
    process.env.NODE_TEST_CONTEXT !== undefined &&
    process.env.PI_TEST_ALLOW_REAL_LOGS !== "1" &&
    !isInsideTempTree(home)
  ) {
    const baseCandidate = process.env.PI_TEST_TMP_BASE || join(INITIAL_TMPDIR, "pi-config-tests");
    let parentDir = INITIAL_TMPDIR;
    if (isInsideTempTree(baseCandidate)) {
      const resolvedBase = nearestRealPath(baseCandidate);
      if (!existsSync(resolvedBase)) {
        mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
      }
      if (isOwnedRealDir(resolvedBase)) parentDir = resolvedBase;
    }
    const testRoot = join(parentDir, `pi-config-test-logs-${process.pid}-${randomBytes(8).toString("hex")}`);
    mkdirSync(testRoot, { mode: 0o700 });
    if (process.platform !== "win32") {
      try { chmodSync(testRoot, 0o700); } catch { /* best effort */ }
    }
    const cleanup = () => {
      try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    process.once("exit", cleanup);
    for (const [signal, code] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]]) {
      process.once(signal, () => {
        cleanup();
        if (process.listenerCount(signal) === 0) process.exit(128 + code);
      });
    }
    const dir = join(testRoot, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const dir = join(home, ".pi", "logs", name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createLogger(name) {
  const noop = {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  let file;
  try {
    const dir = resolvePostbuildLogDir(name);
    file = join(dir, "postbuild.log");
  } catch (err) {
    try {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[sidecar] clean-dist: file logging unavailable for ${name}: ${detail}\n`,
      );
    } catch {
      // stderr may be closed; logging stays best-effort.
    }
    return noop;
  }
  const emit = (level, args) => {
    try {
      const msg = args
        .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
        .join(" ");
      appendFileSync(file, `${new Date().toISOString()} ${level} [clean-dist] ${msg}\n`);
    } catch {
      // Never fail postbuild on log I/O.
    }
  };
  const logger = {
    debug: (...args) => emit("debug", args),
    info: (...args) => emit("info", args),
    warn: (...args) => emit("warn", args),
    error: (...args) => emit("error", args),
  };
  logger.debug("createLogger", { name, file });
  return logger;
}

const log = createLogger("pi-sidecar");

function rmForce(path) {
  log.debug("rmForce", { path });
  rmSync(path, { force: true });
}

rmForce(join(dist, ".gitignore"));

let names;
try {
  names = readdirSync(dist);
} catch (err) {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  if (code === "ENOENT") {
    log.info("dist/ missing, nothing to strip");
    process.exit(0);
  }
  log.error("readdir dist failed", { code, err: String(err) });
  throw err;
}

const removed = [];
for (const name of names) {
  if (!name.endsWith(".whl") && !name.endsWith(".tar.gz")) continue;
  rmForce(join(dist, name));
  removed.push(name);
}

if (removed.length > 0) {
  log.info("removed Python artifacts", { removed });
} else {
  log.debug("no Python artifacts in dist/");
}
