/**
 * Temp dirs for tests: one run root, per-test teardown, nothing left behind.
 *
 * Every test temp dir is created inside ONE run root — `<tmp>/pi-config-tests/run-<pid>` — so a
 * run puts a single directory in /tmp, not thousands. `makeTempDir` is test-scoped (deleted by
 * `afterEach`, pass or fail); `makeFileTempDir` is for fixtures created in `before()` and dies
 * with the file. When the file's tests finish, the run root goes as a whole.
 *
 * The hooks register on import, so a test file cannot forget the teardown: 87 files used to call
 * `mkdtempSync` with no cleanup at all and 50k+ directories accumulated in /tmp.
 */
import { after, afterEach, beforeEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isOversizedTmpDir, MAX_SAFE_TMPDIR_BYTES } from "../../../scripts/run-guarded-tests.mjs";

export { isOversizedTmpDir, MAX_SAFE_TMPDIR_BYTES };

/** Resolve symlinks along the deepest existing ancestor of `targetPath`. */
function nearestRealPath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Return true when `dir` (resolving symlinks) or any ancestor contains a `.git` entry. */
export function isInsideGitRepo(dir: string): boolean {
  let current = nearestRealPath(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Return true when `dir` is unsafe for test temp dirs (inside a git repo or > 70 UTF-8 bytes). */
export function isUnsafeTmpDir(dir: string): boolean {
  return isInsideGitRepo(dir) || isOversizedTmpDir(dir);
}

/**
 * Normalize repo-internal or oversized (`> 70` UTF-8 bytes) `TMPDIR`/`TEMP`/`TMP`
 * entries in `env` to `/tmp` (deleting unsafe `TEMP`/`TMP`).
 */
export function normalizeTmpEnv(
  env: NodeJS.ProcessEnv = process.env,
  osTmpDir?: string,
): NodeJS.ProcessEnv {
  let normalized = false;
  for (const key of ["TMPDIR", "TEMP", "TMP"] as const) {
    const val = env[key];
    if (val && isUnsafeTmpDir(val)) {
      if (key === "TMPDIR") env.TMPDIR = "/tmp";
      else delete env[key];
      normalized = true;
    }
  }
  const effectiveOsTmp = osTmpDir ?? (env === process.env ? os.tmpdir() : undefined);
  if (normalized || (effectiveOsTmp !== undefined && isUnsafeTmpDir(effectiveOsTmp))) {
    if (!env.TMPDIR || isUnsafeTmpDir(env.TMPDIR)) {
      env.TMPDIR = "/tmp";
    }
  }
  return env;
}

function getCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function userScopedTmpBase(rootDir: string, uid: number | null = getCurrentUid()): string {
  return path.join(rootDir, uid !== null ? `pi-config-tests-${uid}` : "pi-config-tests");
}

function isUsableOwnedDir(dir: string, uid: number | null = getCurrentUid()): boolean {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (uid !== null && st.uid !== uid) return false;
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

/**
 * Resolve a safe base directory for test temp dirs that never lives inside a
 * git repository (issue #1659), never exceeds the AF_UNIX `sun_path` ceiling
 * (issue #1670), and never collides with another host user's `/tmp/pi-config-tests`.
 */
export function resolveTestTmpBase(
  env: NodeJS.ProcessEnv = process.env,
  osTmpDir: string = os.tmpdir(),
  uid: number | null = getCurrentUid(),
): string {
  const override = env.PI_TEST_TMP_BASE?.trim();
  if (override && !isInsideGitRepo(override)) {
    return override;
  }
  if (!isUnsafeTmpDir(osTmpDir)) {
    const shared = path.join(osTmpDir, "pi-config-tests");
    if (isUsableOwnedDir(shared, uid)) {
      return shared;
    }
    return userScopedTmpBase(osTmpDir, uid);
  }
  return userScopedTmpBase("/tmp", uid);
}

// If the process inherited a repo-internal or oversized (>70 byte) TMPDIR/TEMP/TMP,
// normalize it to `/tmp` so `os.tmpdir()` agrees with `TEST_TMP_BASE` (including
// `isInsideTempTree()` in `project-settings.ts`) and `tsx` IPC pipes never hit EINVAL.
const INITIAL_OS_TMPDIR = os.tmpdir();
normalizeTmpEnv(process.env, INITIAL_OS_TMPDIR);

/** Container for every run; one entry per active test process (never inside a git checkout). */
export const TEST_TMP_BASE = resolveTestTmpBase(process.env, INITIAL_OS_TMPDIR);
/** This process's run root — the single directory a run adds under /tmp. */
export const TEST_RUN_ROOT = path.join(TEST_TMP_BASE, `run-${process.pid}`);

// Stop `git` from ever walking up past the test temp tree into an enclosing repository.
{
  const ceilings = new Set(
    (process.env.GIT_CEILING_DIRECTORIES ?? "")
      .split(path.delimiter)
      .filter(Boolean),
  );
  ceilings.add(TEST_TMP_BASE);
  ceilings.add(TEST_RUN_ROOT);
  const currentTmp = os.tmpdir();
  if (currentTmp) ceilings.add(currentTmp);
  process.env.GIT_CEILING_DIRECTORIES = Array.from(ceilings).join(path.delimiter);
}

/** Every dir this file created, in creation order. Dirs made before the first test (module
 *  setup) or inside `before()` belong to the file and live until its teardown; dirs made
 *  inside a test die with that test. */
const created: string[] = [];
let testStart = 0;

function create(prefix: string): string {
  // `recursive` still throws if the container vanishes mid-call; one retry covers that window.
  try {
    fs.mkdirSync(TEST_RUN_ROOT, { recursive: true });
  } catch {
    fs.mkdirSync(TEST_RUN_ROOT, { recursive: true });
  }
  const dir = fs.mkdtempSync(path.join(TEST_RUN_ROOT, prefix));
  created.push(dir);
  return dir;
}

function removeDirs(dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
}

/** Delete run roots and private test-log roots whose owning process is gone. */
function reapDeadRuns(): void {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(TEST_TMP_BASE);
  } catch {
    return;
  }
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const name of entries) {
    const match = /^(?:run|pi-config-test-logs|pi-vertex-claude-test-logs)-(\d+)(?:-[0-9a-f]{16})?$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // owner still alive
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") continue;
    }
    const candidate = path.join(TEST_TMP_BASE, name);
    try {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (myUid !== null && st.uid !== myUid) continue;
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {
      /* raced with its own cleanup */
    }
  }
}

/** Test-scoped: deleted after the test that created it, pass or fail. */
export function makeTempDir(prefix: string): string {
  return create(prefix);
}

/** File-scoped: for a fixture created in `before()`; removed with the run root. */
/** Alias kept for fixtures created in `before()`; the scope comes from when it is created. */
export const makeFileTempDir = makeTempDir;

// A test process can end without reaching `after()`: a spawned child killed, a crash, Ctrl-C, or a
// cancelled CI job. `exit` covers the first two, but a signal terminates without emitting `exit`
// unless it is handled — so SIGINT/SIGTERM/SIGHUP remove the run root and then exit with the
// conventional 128+signal code. Only SIGKILL (and power loss) can still leave a directory, and the
// next run reaps it by PID.
function cleanupRunRoot(): void {
  try {
    fs.rmSync(TEST_RUN_ROOT, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

process.once("exit", cleanupRunRoot);
for (const [signal, number] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
  process.once(signal, () => {
    cleanupRunRoot();
    process.exit(128 + number);
  });
}

reapDeadRuns();

beforeEach(() => {
  testStart = created.length;
});
afterEach(() => {
  removeDirs(created.splice(testStart));
});
after(() => {
  removeDirs(created.splice(0));
  try {
    fs.rmSync(TEST_RUN_ROOT, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
  try {
    fs.rmdirSync(TEST_TMP_BASE);
  } catch {
    /* other test files are still running */
  }
});
