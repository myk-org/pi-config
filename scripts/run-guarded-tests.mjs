#!/usr/bin/env node
/**
 * Guarded test runner for pre-commit hooks (`node-tests`, `sidecar-tests`, issues #1659, #1916, #2000).
 *
 * Strips ambient host/git/Podman/TMPDIR/daemon/Rex environment variables, isolates
 * HOME/XDG (including `XDG_RUNTIME_DIR` with `0o700`)/TMPDIR/PATH inside an ephemeral
 * workspace with `pkill`/`killall`/`rex` blocker shims, snapshots real project & global
 * `pi-config-settings.{json,jsonc}`, host daemon lockfiles/PIDs, and `.pi/run/reload.flag`
 * before and after running the target command, and fails loudly if any unit test violates
 * host isolation. On Linux the command also runs in a private network (no real port or
 * outside host is reachable), and a process a test leaves behind is stopped and fails the run.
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

const log = createLogger("run-guarded-tests", undefined, path.resolve(import.meta.dirname, ".."));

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
  "XDG_RUNTIME_DIR",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_DIR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "PI_SUBAGENT_CHILD",
  "__PI_PARENT_SESSION_ID",
  "PI_SUBAGENT_NAME",
  "PI_AGENT_NAME",
  "PI_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_AFK_READONLY_PRESENCE",
  "PI_AFK_LOCAL_FILE",
  "PI_AFK_LOCAL_ACTIVE",
  "PI_AFK_LOCAL_REASON",
  "PI_AFK_LOCAL_ACTIVATED_AT",
  "PI_OUTSIDE_CWD_ACCESS",
  "PI_CWD_BOUNDARY_MODE",
  "PI_CWD_BOUNDARY_ROOT",
  // Set by the Pi session that runs the tests.
  "PI_MODEL",
  "PI_PRIMARY_MODEL",
  "PI_COMMENT_SIGNATURE",
  "PI_COMS_SUPERVISED_PEER",
  "PI_COMS_CONTAINER_NAME",
  "PI_COMS_PARENT_SESSION_ID",
  "PI_PODMAN_PEER",
  "PI_PIDASH_BRIDGE_SOCK",
  "PI_PIDASH_BRIDGE_URL",
  "PI_PIDASH_BRIDGE_TOKEN",
  "PI_PIDASH_HOST",
  "PI_PIDASH_PORT",
  "PI_PIDIFF_BRIDGE_SOCK",
  "PI_PIDIFF_HOST",
  "PI_PIDIFF_PORT",
]);

export const STRIP_ENV_PREFIXES = Object.freeze([
  "PI_WS_",
  "PI_STATUSPAGE_",
  "PI_COMS_",
  "PI_PEER_",
  "PI_PIDASH_",
  "PI_PIDIFF_",
  "REX_",
]);

/** Tools that reach real processes, containers, accounts, other machines or the desktop. */
export const BLOCKED_SHIM_COMMANDS = Object.freeze([
  "pkill", "killall", "rex",
  "podman", "docker", "systemctl",
  "pi", "claude", "gh", "qodo",
  "ssh", "scp", "rsync",
  "notify-send", "xdg-open", "tmux",
  "uvx", "trail", "curl", "wget",
]);

export const DAEMON_LOCKFILE_NAMES = Object.freeze([
  "pi-ws-server.lock",
  "pidash-server.lock",
  "pidash.lock",
  "pidiff-server.lock",
  "statuspage-server.lock",
]);

/** Create an ephemeral isolation workspace with HOME/XDG/TMPDIR and blocker PATH shims. */
export function createIsolationWorkspace(tmpBase) {
  const base = tmpBase ?? "/tmp";
  const isoRoot = fs.mkdtempSync(path.join(base, "pi-test-iso-"));
  const homeDir = path.join(isoRoot, "home");
  const piConfigDir = path.join(homeDir, ".pi");
  const xdgConfigHome = path.join(isoRoot, "xdg-config");
  const xdgDataHome = path.join(isoRoot, "xdg-data");
  const xdgCacheHome = path.join(isoRoot, "xdg-cache");
  const xdgRuntimeDir = path.join(isoRoot, "xdg-runtime");
  const tmpDir = path.join(isoRoot, "tmp");
  const shimBinDir = path.join(isoRoot, "bin");

  for (const dir of [homeDir, piConfigDir, xdgConfigHome, xdgDataHome, xdgCacheHome, tmpDir, shimBinDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(xdgRuntimeDir, 0o700);

  for (const cmd of BLOCKED_SHIM_COMMANDS) {
    const shimPath = path.join(shimBinDir, cmd);
    const script =
      `#!/bin/sh\n` +
      `echo "BLOCKED BY TEST ISOLATION: '$0' is disabled inside unit tests (inject a stub instead of invoking host processes or daemons)." >&2\n` +
      `exit 126\n`;
    fs.writeFileSync(shimPath, script, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(shimPath, 0o755);
  }

  const cleanup = () => {
    try {
      fs.rmSync(isoRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  };

  return {
    isoRoot,
    homeDir,
    piConfigDir,
    xdgConfigHome,
    xdgDataHome,
    xdgCacheHome,
    xdgRuntimeDir,
    tmpDir,
    shimBinDir,
    cleanup,
  };
}

/** Resolve the main git checkout root for `cwd` (works in linked worktrees), or `null`. */
export function resolveGitCommonRepoRoot(cwd = process.cwd()) {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    if (commonDir && !commonDir.startsWith("fatal")) {
      return path.dirname(path.resolve(cwd, commonDir));
    }
  } catch {
    // Non-git cwd
  }
  return null;
}

/** Collect real project (cwd + main checkout root) and global settings paths to guard. */
export function collectGuardedSettingsPaths(cwd = process.cwd(), homeDir = os.homedir()) {
  const dirs = new Set([path.join(path.resolve(cwd), ".pi"), path.join(path.resolve(homeDir), ".pi")]);
  const mainRoot = resolveGitCommonRepoRoot(cwd);
  if (mainRoot) {
    dirs.add(path.join(mainRoot, ".pi"));
  }

  const paths = [];
  for (const dir of dirs) {
    for (const filename of SETTINGS_FILENAMES) {
      paths.push(path.join(dir, filename));
    }
  }
  return Array.from(new Set(paths)).sort();
}

/** Return true when `pid` is a positive integer matching a live OS process. */
export function isProcessAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Collect host daemon lockfile paths under `<homeDir>/.pi/`. */
export function collectDaemonLockfilePaths(homeDir = os.homedir()) {
  const resolvedHome = path.resolve(homeDir);
  return DAEMON_LOCKFILE_NAMES.map((name) => path.join(resolvedHome, ".pi", name));
}

/** Collect real `.pi/run/reload.flag` paths for `cwd` and (if in a worktree) main checkout root. */
export function collectReloadFlagPaths(cwd = process.cwd()) {
  const paths = new Set([path.join(path.resolve(cwd), ".pi", "run", "reload.flag")]);
  const mainRoot = resolveGitCommonRepoRoot(cwd);
  if (mainRoot) {
    paths.add(path.join(mainRoot, ".pi", "run", "reload.flag"));
  }
  return Array.from(paths).sort();
}

/** Parse a positive integer PID from a small regular lockfile (JSON `.pid` or plain digits). */
export function readLockfilePid(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > 8192) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.pid === "number" &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0
      ) {
        return parsed.pid;
      }
    } catch {
      // Fall through to plain integer text parsing
    }
    if (/^\d+$/.test(raw)) {
      const pid = Number.parseInt(raw, 10);
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    }
  } catch {
    // Missing or unreadable lockfile
  }
  return null;
}

/** Snapshot host daemon lockfile presence, PID, liveness, and content hash. */
export function snapshotDaemonLockfiles(lockPaths, isPidAliveFn = isProcessAlive) {
  const snapshot = {};
  for (const filePath of lockPaths) {
    if (!fs.existsSync(filePath)) {
      snapshot[filePath] = { exists: false, pid: null, alive: false, hash: null };
      continue;
    }
    const pid = readLockfilePid(filePath);
    const alive = pid !== null ? Boolean(isPidAliveFn(pid)) : false;
    let hash = null;
    try {
      const st = fs.lstatSync(filePath);
      if (st.isFile() && st.size <= 8192) {
        hash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
      }
    } catch {
      hash = null;
    }
    snapshot[filePath] = { exists: true, pid, alive, hash };
  }
  return snapshot;
}

/** Diff before/after host daemon snapshots to detect killed daemons or lockfile tampering. */
export function diffDaemonSnapshots(before, after, isPidAliveFn = isProcessAlive) {
  const changes = [];
  const allPaths = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  for (const filePath of allPaths) {
    const b = before[filePath] ?? { exists: false, pid: null, alive: false, hash: null };
    const a = after[filePath] ?? { exists: false, pid: null, alive: false, hash: null };
    if (b.alive && ((b.pid !== null && !isPidAliveFn(b.pid)) || !a.exists || !a.alive)) {
      changes.push({ path: filePath, reason: "live daemon died", before: b, after: a });
    } else if (b.alive && a.pid !== b.pid) {
      changes.push({ path: filePath, reason: "live daemon PID changed", before: b, after: a });
    } else if (!b.exists && a.exists) {
      changes.push({ path: filePath, reason: "daemon lockfile created", before: b, after: a });
    } else if (b.exists && !a.exists) {
      changes.push({ path: filePath, reason: "daemon lockfile deleted", before: b, after: a });
    } else if (b.pid !== a.pid) {
      changes.push({ path: filePath, reason: "daemon lockfile PID mutated", before: b, after: a });
    } else if (b.exists && a.exists && b.hash !== a.hash) {
      changes.push({ path: filePath, reason: "daemon lockfile content mutated", before: b, after: a });
    }
  }
  return changes;
}

/** Snapshot reload flag paths as `"MISSING"` or `"<sha256>:<mtimeMs>"`. */
export function snapshotReloadFlags(flagPaths) {
  const snapshot = {};
  for (const filePath of flagPaths) {
    if (!fs.existsSync(filePath)) {
      snapshot[filePath] = "MISSING";
      continue;
    }
    const stat = fs.statSync(filePath);
    const hash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    snapshot[filePath] = `${hash}:${stat.mtimeMs}`;
  }
  return snapshot;
}

/** Diff before/after reload flag snapshots. */
export function diffReloadFlags(before, after) {
  return diffSnapshots(before, after);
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
export function buildGuardedEnv(baseEnv = process.env, isolation = null) {
  const env = { ...baseEnv };
  for (const key of STRIP_ENV_KEYS) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (STRIP_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
    }
  }
  env.PI_TEST_ISOLATED = "1";
  // npm otherwise contacts its registry from tests, if only to check for a newer npm.
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false";
  env.NPM_CONFIG_OFFLINE = "true";

  if (isolation) {
    const realHome = baseEnv.HOME?.trim() || os.homedir();
    if (!env.UV_CACHE_DIR?.trim() && realHome) {
      const realUvCache = path.join(realHome, ".cache", "uv");
      if (fs.existsSync(realUvCache)) {
        env.UV_CACHE_DIR = realUvCache;
      }
    }
    env.HOME = isolation.homeDir;
    env.USERPROFILE = isolation.homeDir;
    env.XDG_CONFIG_HOME = isolation.xdgConfigHome;
    env.XDG_DATA_HOME = isolation.xdgDataHome;
    env.XDG_CACHE_HOME = isolation.xdgCacheHome;
    if (isolation.xdgRuntimeDir) {
      env.XDG_RUNTIME_DIR = isolation.xdgRuntimeDir;
    }
    env.PI_CONFIG_DIR = isolation.piConfigDir;
    env.PI_SIDECAR_AGENT_DIR = path.join(isolation.homeDir, "sidecar-agent"); // The default is a real folder in /tmp.
    env.TMPDIR = isolation.tmpDir;
    env.PATH = env.PATH
      ? `${isolation.shimBinDir}${path.delimiter}${env.PATH}`
      : isolation.shimBinDir;
  } else {
    // Pin TMPDIR to `/tmp` so child processes (such as `tsx` IPC pipes at
    // `<TMPDIR>/tsx-<uid>/<pid>.pipe`) never inherit an oversized (>70 byte) or
    // repo-internal temp directory (issues #1659, #1670).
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

/** Node passes `--import` on to the process of each test file. */
const UNSENT_RESULTS_CHECK = new URL("./fail-on-unsent-results.mjs", import.meta.url).href;

/** The arguments of a Node test run (`node`, `tsx` or `npx tsx`) with the check loaded; other commands stay as they are. */
export function withUnsentResultsCheck(cmd, args) {
  if (!args.includes("--test")) return args;
  if (cmd === "npx" && args[0] === "tsx") return ["tsx", "--import", UNSENT_RESULTS_CHECK, ...args.slice(1)];
  return ["node", "tsx"].includes(path.basename(cmd)) ? ["--import", UNSENT_RESULTS_CHECK, ...args] : args;
}

/** pidiff-ui is an npm workspace: the root install covers it, and its own would add a second React. */
const PIDASH_UI_DIR = "extensions/pidash/pidash-ui";

/** The full suite takes a few minutes. Without a limit, one stuck step blocks a commit forever (#2368). */
const RUN_LIMIT_MS = 20 * 60 * 1000;
const RUN_LIMIT = Object.freeze({ timeout: RUN_LIMIT_MS, killSignal: "SIGKILL" });

/** All an install needs from the caller; everything else may hold secrets. */
const INSTALL_ENV_KEYS = [
  "PATH", "LANG", "LC_ALL", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
];

/**
 * Install missing PiDash UI dependencies before a run that packs the package: that test builds the UI,
 * and npm is offline inside the guarded run. The install may use the network, but gets the
 * temporary home and runs no package scripts. Returns false when an install failed.
 */
function installMissingUiDependencies(cwd, args, spawn, env, isolation) {
  if (!args.some((arg) => arg.includes("npm-pack-json") || /^tests\/node\/\*\*/.test(arg))) return true;
  const uiDir = path.join(cwd, PIDASH_UI_DIR);
  if (!fs.existsSync(path.join(uiDir, "package.json")) || fs.existsSync(path.join(uiDir, "node_modules"))) return true;
  const allowed = Object.fromEntries(INSTALL_ENV_KEYS.filter((key) => env[key]).map((key) => [key, env[key]]));
  log.info("guarded_tests_installing_ui_dependencies", { dir: PIDASH_UI_DIR });
  const result = spawn("npm", ["--prefix", uiDir, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"], {
    cwd,
    env: { ...buildGuardedEnv({ ...allowed, HOME: isolation.homeDir }, isolation), NPM_CONFIG_OFFLINE: "false" },
    stdio: "inherit",
    ...RUN_LIMIT,
  });
  return result.status === 0;
}

/** Brings up loopback inside the new network, then drops the extra rights before running the command. */
const PRIVATE_NETWORK_PREFIX = Object.freeze([
  "--user", "--map-current-user", "--net", "--keep-caps",
  "sh", "-c", 'ip link set lo up && exec setpriv --inh-caps=-all --ambient-caps=-all "$@"', "sh",
]);

/** Return true when this machine lets the current user run a command in a private network. */
export function supportsPrivateNetwork(platform = process.platform, spawn = spawnSync) {
  if (platform !== "linux") return false;
  const probe = spawn("unshare", [...PRIVATE_NETWORK_PREFIX, "true"], { stdio: "ignore", timeout: 5000 });
  return probe.status === 0;
}

/** Say which protections this machine cannot give, so nobody relies on them. */
function reportReducedIsolation(stderr) {
  const missing = ["no private network: tests could reach real ports (needs Linux with unshare, ip, setpriv and user namespaces)"];
  if (process.platform !== "darwin" && !fs.existsSync("/proc/self/environ")) missing.push("no /proc: a process left behind by a test is not detected");
  log.warn("guarded_tests_reduced_isolation", { platform: process.platform, missing });
  for (const line of missing) stderr.write(`run-guarded-tests: warning: ${line}\n`);
}

/** Null when the processes cannot be listed. macOS has no /proc, but `ps -E` prints the environment of the user's own processes after the command. */
export function findLeftoverProcessesWithPs(isoRoot, spawn = spawnSync) {
  const result = spawn("ps", ["-axww", "-E", "-o", "pid=", "-o", "command="], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000,
  });
  if (result.status !== 0) return null;
  return result.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || Number(match[1]) === process.pid || !match[2].includes(`=${isoRoot}${path.sep}`)) return [];
    return [{ pid: Number(match[1]), command: match[2].split(/ (?=[A-Za-z_]\w*=)/)[0] }];
  });
}

/** Find live processes whose environment points into `isoRoot`: only a test can have started them. Null when unknown. */
export function findLeftoverProcesses(isoRoot, procDir = "/proc", platform = process.platform) {
  if (platform === "darwin") return findLeftoverProcessesWithPs(isoRoot);
  let pids;
  try {
    pids = fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid);
  } catch {
    return null; // No /proc on this platform.
  }
  const found = [];
  for (const pid of pids) {
    try {
      const vars = fs.readFileSync(path.join(procDir, pid, "environ"), "utf8").split("\0");
      if (!vars.some((entry) => entry.slice(entry.indexOf("=") + 1).startsWith(`${isoRoot}${path.sep}`))) continue;
      const command = fs.readFileSync(path.join(procDir, pid, "cmdline"), "utf8").replaceAll("\0", " ").trim();
      if (command) found.push({ pid: Number(pid), command }); // A zombie has no command line.
    } catch {
      // The process ended, or belongs to another user.
    }
  }
  return found;
}

/** Stop what the tests left running. A process that ends on its own within the grace time is no leak. */
function stopLeftoverProcesses(isoRoot, { graceMs = 2000, find = findLeftoverProcesses, kill = process.kill } = {}) {
  const deadline = Date.now() + graceMs;
  let left = find(isoRoot);
  while (left?.length > 0 && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    left = find(isoRoot);
  }
  for (const { pid } of left ?? []) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  return left;
}

/** Execute `<cmd> [...args]` with isolated env and fail if any host tripwire fires. */
export function runGuardedTests(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const realHomeDir = options.homeDir ?? (env.HOME?.trim() || os.homedir());
  const spawn = options.spawnSyncFn ?? spawnSync;
  const isPidAliveFn = options.isPidAliveFn ?? isProcessAlive;

  if (!Array.isArray(argv) || argv.length === 0) {
    stderr.write("Usage: node scripts/run-guarded-tests.mjs <command> [args...]\n");
    return 2;
  }

  const [cmd, ...args] = argv;
  // Node takes "_" for "-" in its options.
  if (args.some((arg) => arg.startsWith("--") && arg.replaceAll("_", "-") === "--test-force-exit")) {
    // A test process that is forced to exit drops the results it has not sent yet, and the run still passes (#2389).
    stderr.write("run-guarded-tests: --test-force-exit loses test results. Remove it, and close what keeps a test file open.\n");
    return 2;
  }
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

  const guardedPaths = options.guardedPaths ?? collectGuardedSettingsPaths(cwd, realHomeDir);
  const daemonLockPaths = options.daemonLockPaths ?? collectDaemonLockfilePaths(realHomeDir);
  const reloadFlagPaths = options.reloadFlagPaths ?? collectReloadFlagPaths(cwd);

  const beforeSettings = snapshotSettingsFiles(guardedPaths);
  const beforeDaemons = snapshotDaemonLockfiles(daemonLockPaths, isPidAliveFn);
  const beforeReloadFlags = snapshotReloadFlags(reloadFlagPaths);

  const isolation = options.isolation ?? createIsolationWorkspace();
  for (const key of ["TMPDIR", "TEMP", "TMP"]) {
    const val = env[key];
    if (typeof val === "string" && isOversizedTmpDir(val)) {
      log.warn("guarded_tests_normalized_oversized_tmpdir", {
        key,
        bytes: Buffer.byteLength(val, "utf8"),
        fallback: isolation.tmpDir,
      });
    }
  }

  log.debug("guarded_tests_start", {
    cmd,
    argc: args.length,
    guardedCount: guardedPaths.length,
    daemonLockCount: daemonLockPaths.length,
    reloadFlagCount: reloadFlagPaths.length,
    isoRoot: isolation.isoRoot,
  });

  let autoAfkFile = null;
  let result;
  let leftovers = [];
  try {
    if (!installMissingUiDependencies(cwd, args, spawn, env, isolation)) {
      log.error("guarded_tests_ui_dependencies_failed", { cwd });
      stderr.write("run-guarded-tests: could not install the PiDash UI dependencies (npm failed, or took over 20 minutes)\n");
      return 1;
    }
    const childEnv = buildGuardedEnv(env, isolation);
    autoAfkFile = !env.PI_AFK_FILE?.trim() ? childEnv.PI_AFK_FILE : null;
    const privateNetwork = options.privateNetwork ?? (spawn === spawnSync && supportsPrivateNetwork());
    if (!privateNetwork && spawn === spawnSync && options.privateNetwork === undefined) reportReducedIsolation(stderr);
    const testArgs = withUnsentResultsCheck(cmd, args);
    const [runCmd, runArgs] = privateNetwork ? ["unshare", [...PRIVATE_NETWORK_PREFIX, cmd, ...testArgs]] : [cmd, testArgs];
    result = spawn(runCmd, runArgs, { cwd, env: childEnv, stdio: options.stdio ?? "inherit", ...RUN_LIMIT });
    leftovers = stopLeftoverProcesses(isolation.isoRoot, options.leftovers);
  } finally {
    if (autoAfkFile) {
      try {
        fs.rmSync(autoAfkFile, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    isolation.cleanup();
  }

  const afterSettings = snapshotSettingsFiles(guardedPaths);
  const afterDaemons = snapshotDaemonLockfiles(daemonLockPaths, isPidAliveFn);
  const afterReloadFlags = snapshotReloadFlags(reloadFlagPaths);

  const settingsChanges = diffSnapshots(beforeSettings, afterSettings);
  const daemonChanges = diffDaemonSnapshots(beforeDaemons, afterDaemons, isPidAliveFn);
  const reloadFlagChanges = diffReloadFlags(beforeReloadFlags, afterReloadFlags);

  let tripwireTripped = false;

  if (result.error?.code === "ETIMEDOUT") {
    tripwireTripped = true;
    log.error("guarded_tests_time_limit", { cmd, limitMs: RUN_LIMIT_MS });
    stderr.write(
      `ERROR: the tests did not finish within ${RUN_LIMIT_MS / 60_000} minutes, so the run was stopped. ` +
        (leftovers
          ? "The processes listed below, if any, were still running: a test file among them is stuck.\n"
          : "Processes they started may still be running: this machine cannot list them.\n"),
    );
  }

  if (settingsChanges.length > 0) {
    tripwireTripped = true;
    log.error("guarded_tests_mutated_real_settings", { changed: settingsChanges });
    stderr.write("ERROR: unit tests mutated real settings file(s)!\n");
    for (const item of settingsChanges) {
      stderr.write(`  ${item.path}: ${item.before} -> ${item.after}\n`);
    }
  }

  if (daemonChanges.length > 0) {
    tripwireTripped = true;
    log.error("guarded_tests_host_daemon_tripwire", { changes: daemonChanges });
    stderr.write("ERROR: unit tests affected live host daemon(s) or lockfile(s)!\n");
    for (const item of daemonChanges) {
      stderr.write(
        `  ${item.path}: ${item.reason} (before=${JSON.stringify(item.before)}, after=${JSON.stringify(item.after)})\n`,
      );
    }
  }

  if (reloadFlagChanges.length > 0) {
    tripwireTripped = true;
    log.error("guarded_tests_mutated_reload_flag", { changed: reloadFlagChanges });
    stderr.write("ERROR: unit tests mutated real .pi/run/reload.flag!\n");
    for (const item of reloadFlagChanges) {
      stderr.write(`  ${item.path}: ${item.before} -> ${item.after}\n`);
    }
  }

  if (leftovers?.length > 0) {
    tripwireTripped = true;
    log.error("guarded_tests_leftover_processes", { leftovers });
    stderr.write("ERROR: unit tests left process(es) running (now stopped)!\n");
    for (const { pid, command } of leftovers) {
      // Node passes many options to a test process, and the name of the test file comes last.
      const shown = command.length > 300 ? `${command.slice(0, 60)} ... ${command.slice(-240)}` : command;
      stderr.write(`  ${pid}: ${shown}\n`);
    }
  }

  if (tripwireTripped) {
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
