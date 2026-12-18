#!/usr/bin/env node
/**
 * Guarded test runner for pre-commit hooks (`node-tests`, `sidecar-tests`, issue #1659).
 *
 * Strips ambient host/git/Podman/TMPDIR environment variables, snapshots the
 * SHA-256 hashes of real project (cwd + main git checkout root) and global
 * `pi-config-settings.{json,jsonc}` files before and after running the target
 * command, and fails loudly if any unit test creates, deletes, or modifies a
 * real settings file.
 *
 * Usage:
 *   node scripts/run-guarded-tests.mjs <command> [args...]
 */

import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../extensions/shared/install-logger.mjs";

const log = createLogger("run-guarded-tests");

/**
 * Maximum safe byte length for `TMPDIR`/`TEMP`/`TMP` on POSIX systems.
 * Linux caps `AF_UNIX` `sockaddr_un.sun_path` at 108 bytes (107 + NUL); `tsx`
 * binds `<TMPDIR>/tsx-<uid>/<pid>.pipe`, so > 70 bytes risks `listen EINVAL` (#1670).
 */
export const MAX_SAFE_TMPDIR_BYTES = 70;

/** Return true when `dir` exceeds the safe Linux AF_UNIX `sun_path` temp-dir ceiling. */
export function isOversizedTmpDir(dir) {
  return Buffer.byteLength(dir, "utf8") > MAX_SAFE_TMPDIR_BYTES;
}

export const SETTINGS_FILENAMES = Object.freeze([
  "pi-config-settings.json",
  "pi-config-settings.jsonc",
]);

export const STRIP_ENV_KEYS = Object.freeze([
  "TMPDIR",
  "TEMP",
  "TMP",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_DIR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_NAME",
  "PI_AGENT_NAME",
  "PI_OUTSIDE_CWD_ACCESS",
  "PI_CWD_BOUNDARY_MODE",
  "PI_CWD_BOUNDARY_ROOT",
  "PI_COMS_SUPERVISED_PEER",
  "PI_COMS_CONTAINER_NAME",
  "PI_COMS_PARENT_SESSION_ID",
  "PI_PIDASH_BRIDGE_SOCK",
  "PI_PIDASH_BRIDGE_URL",
  "PI_PIDASH_BRIDGE_TOKEN",
  "PI_PIDASH_HOST",
  "PI_PIDASH_PORT",
  "PI_PIDIFF_BRIDGE_SOCK",
  "PI_PIDIFF_HOST",
  "PI_PIDIFF_PORT",
]);

/** Collect real project (cwd + main checkout root) and global settings paths to guard. */
export function collectGuardedSettingsPaths(cwd = process.cwd(), homeDir = os.homedir()) {
  const dirs = new Set([path.join(path.resolve(cwd), ".pi"), path.join(path.resolve(homeDir), ".pi")]);
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    if (commonDir && !commonDir.startsWith("fatal")) {
      dirs.add(path.join(path.dirname(path.resolve(cwd, commonDir)), ".pi"));
    }
  } catch {
    // Non-git cwd: still guard cwd/.pi and home/.pi
  }

  const paths = [];
  for (const dir of dirs) {
    for (const filename of SETTINGS_FILENAMES) {
      paths.push(path.join(dir, filename));
    }
  }
  return Array.from(new Set(paths)).sort();
}

/** Hash each guarded file path (or `"MISSING"` when absent) for before/after comparison. */
export function snapshotSettingsFiles(filePaths) {
  const snapshot = {};
  for (const filePath of filePaths) {
    if (!fs.existsSync(filePath)) {
      snapshot[filePath] = "MISSING";
      continue;
    }
    snapshot[filePath] = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  }
  return snapshot;
}

/** Return the list of guarded paths whose content or presence changed between snapshots. */
export function diffSnapshots(before, after) {
  const changed = [];
  const allPaths = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  for (const filePath of allPaths) {
    if (before[filePath] !== after[filePath]) {
      changed.push({ path: filePath, before: before[filePath], after: after[filePath] });
    }
  }
  return changed;
}

/** Build a scrubbed child environment for test execution. */
export function buildGuardedEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of STRIP_ENV_KEYS) {
    delete env[key];
  }
  // Pin TMPDIR to `/tmp` on POSIX so child processes (such as `tsx` IPC pipes at
  // `<TMPDIR>/tsx-<uid>/<pid>.pipe`) never inherit an oversized (>70 byte) or
  // repo-internal temp directory (issues #1659, #1670).
  if (process.platform !== "win32") {
    env.TMPDIR = "/tmp";
  }
  // Isolate global AFK presence so tests never fail closed when the host session is in `/afk`.
  if (!env.PI_AFK_FILE?.trim()) {
    env.PI_AFK_FILE = path.join(
      env.TMPDIR || os.tmpdir(),
      `pi-guarded-afk-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
    );
  }
  return env;
}

/** Return true when `cmd` is a Node binary invoked with `--import tsx` (or `tsx/*`). */
export function usesNodeImportTsx(cmd, args) {
  const base = path.basename(String(cmd || "")).toLowerCase();
  if (base !== "node" && base !== "node.exe" && cmd !== process.execPath) {
    return false;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--import") {
      const next = args[i + 1];
      if (next === "tsx" || (typeof next === "string" && next.startsWith("tsx/"))) {
        return true;
      }
      i++;
    } else if (arg === "--import=tsx" || arg.startsWith("--import=tsx/")) {
      return true;
    }
  }
  return false;
}

/** Execute `<cmd> [...args]` with scrubbed env and fail if any guarded settings file changed. */
export function runGuardedTests(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const spawn = options.spawnSyncFn ?? spawnSync;

  if (!Array.isArray(argv) || argv.length === 0) {
    stderr.write("Usage: node scripts/run-guarded-tests.mjs <command> [args...]\n");
    return 2;
  }

  const [cmd, ...args] = argv;
  if (cmd === "npx" && args[0] === "tsx" && !fs.existsSync(path.join(cwd, "node_modules", ".bin", "tsx"))) {
    log.error("guarded_tests_missing_tsx", { cwd, mode: "npx-tsx" });
    stderr.write("run-guarded-tests: node_modules/.bin/tsx missing — run npm install first\n");
    return 1;
  }
  if (usesNodeImportTsx(cmd, args) && !fs.existsSync(path.join(cwd, "node_modules", "tsx"))) {
    log.error("guarded_tests_missing_tsx", { cwd, mode: "node-import-tsx" });
    stderr.write("run-guarded-tests: node_modules/tsx missing — run npm install first\n");
    return 1;
  }

  for (const key of ["TMPDIR", "TEMP", "TMP"]) {
    const val = env[key];
    if (typeof val === "string" && isOversizedTmpDir(val)) {
      log.warn("guarded_tests_normalized_oversized_tmpdir", {
        key,
        bytes: Buffer.byteLength(val, "utf8"),
        fallback: "/tmp",
      });
    }
  }

  const guardedPaths = options.guardedPaths ?? collectGuardedSettingsPaths(cwd, homeDir);
  const before = snapshotSettingsFiles(guardedPaths);
  log.debug("guarded_tests_start", { cmd, argc: args.length, guardedCount: guardedPaths.length });

  const childEnv = buildGuardedEnv(env);
  const autoAfkFile = !env.PI_AFK_FILE?.trim() ? childEnv.PI_AFK_FILE : null;
  let result;
  try {
    result = spawn(cmd, args, { cwd, env: childEnv, stdio: options.stdio ?? "inherit" });
  } finally {
    if (autoAfkFile) {
      try {
        fs.rmSync(autoAfkFile, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
  const after = snapshotSettingsFiles(guardedPaths);
  const changed = diffSnapshots(before, after);

  if (changed.length > 0) {
    log.error("guarded_tests_mutated_real_settings", { changed });
    stderr.write("ERROR: unit tests mutated real settings file(s)!\n");
    for (const item of changed) {
      stderr.write(`  ${item.path}: ${item.before} -> ${item.after}\n`);
    }
    return 1;
  }

  if (result.error) {
    log.error("guarded_tests_spawn_error", { cmd, error: result.error.message });
    stderr.write(`run-guarded-tests: failed to execute ${cmd}: ${result.error.message}\n`);
    return 1;
  }

  const exitCode = typeof result.status === "number" ? result.status : 1;
  log.info("guarded_tests_complete", { cmd, exitCode, guardedCount: guardedPaths.length });
  return exitCode;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  process.exit(runGuardedTests(process.argv.slice(2)));
}
