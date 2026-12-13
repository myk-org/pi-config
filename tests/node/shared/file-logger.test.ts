import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { tmpdir } from "node:os";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = import.meta.resolve("tsx");

/** Strip comments so console.* in docs/strings does not false-fail. */
function stripTsComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("file-logger", () => {
  const originals = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    PI_SESSION_ID: process.env.PI_SESSION_ID,
    __PI_PARENT_SESSION_ID: process.env.__PI_PARENT_SESSION_ID,
    PI_LOG_TEST_LOGGER_INFO: process.env.PI_LOG_TEST_LOGGER_INFO,
    PI_LOG_TEST_LOGGER_ERR: process.env.PI_LOG_TEST_LOGGER_ERR,
  };
  let tmpHome: string | undefined;
  let tmpFallbackBase: string | undefined;
  let projectDir: string | undefined;
  let previousCwd: string | undefined;

  afterEach(() => {
    if (originals.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = originals.HOME;
    if (originals.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originals.USERPROFILE;
    if (originals.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originals.TMPDIR;
    if (originals.TMP === undefined) delete process.env.TMP;
    else process.env.TMP = originals.TMP;
    if (originals.TEMP === undefined) delete process.env.TEMP;
    else process.env.TEMP = originals.TEMP;
    if (originals.PI_SESSION_ID === undefined) delete process.env.PI_SESSION_ID;
    else process.env.PI_SESSION_ID = originals.PI_SESSION_ID;
    if (originals.__PI_PARENT_SESSION_ID === undefined) {
      delete process.env.__PI_PARENT_SESSION_ID;
    } else {
      process.env.__PI_PARENT_SESSION_ID = originals.__PI_PARENT_SESSION_ID;
    }
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;
    delete (globalThis as any).__piConfigPendingLogLines;
    if (originals.PI_LOG_TEST_LOGGER_INFO === undefined) delete process.env.PI_LOG_TEST_LOGGER_INFO;
    else process.env.PI_LOG_TEST_LOGGER_INFO = originals.PI_LOG_TEST_LOGGER_INFO;
    if (originals.PI_LOG_TEST_LOGGER_ERR === undefined) delete process.env.PI_LOG_TEST_LOGGER_ERR;
    else process.env.PI_LOG_TEST_LOGGER_ERR = originals.PI_LOG_TEST_LOGGER_ERR;
    for (const dir of [tmpHome, tmpFallbackBase]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    if (previousCwd) process.chdir(previousCwd);
    for (const dir of [projectDir]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    tmpHome = undefined;
    tmpFallbackBase = undefined;
    projectDir = undefined;
    previousCwd = undefined;
  });

  it("writes providers info lines to ~/.pi/logs", async () => {
    tmpHome = makeTempDir("pi-file-log-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { fileLog, getPiLogPath, setGlobalSessionId } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now()}`
    );
    setGlobalSessionId("test-session");

    assert.equal(fileLog("providers", "info", "providers", "restored model google/gemini-2.5-pro"), true);
    const body = readFileSync(getPiLogPath("providers"), "utf-8");
    assert.match(body, /\[info\] \[providers\] restored model google\/gemini-2\.5-pro/);
  });
  it("writes dreaming info lines to ~/.pi/logs", async () => {
    tmpHome = makeTempDir("pi-file-log-dream-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { fileLog, getPiLogPath, setGlobalSessionId } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 1}`
    );
    setGlobalSessionId("test-session");

    assert.equal(fileLog("dreaming", "info", "dreaming", "merged provenance for 2 entries"), true);
    const body = readFileSync(getPiLogPath("dreaming"), "utf-8");
    assert.match(body, /\[info\] \[dreaming\] merged provenance for 2 entries/);
  });
  it("collapses message and Error.stack newlines into one physical line", async () => {
    tmpHome = makeTempDir("pi-file-log-nl-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { fileLog, getPiLogPath, setGlobalSessionId } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 2}`
    );
    setGlobalSessionId("test-session");

    fileLog("providers", "warn", "providers", "a\nb\rc", new Error("x\ny"));
    const lines = readFileSync(getPiLogPath("providers"), "utf-8")
      .trimEnd()
      .split("\n");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /a\\nb\\nc/);
    assert.match(lines[0]!, /x\\ny/);
  });

  it("getPiLogPath is pure (no mkdir)", async () => {
    tmpHome = makeTempDir("pi-file-log-pure-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { getPiLogPath, getPiLogsDir } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 3}`
    );

    // Without session ID: returns null
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;
    assert.equal(getPiLogPath("providers"), null);

    // With globalThis session ID: per-session directory with main.log (no mkdir)
    (globalThis as any).__piConfigSessionId = "test-abc-123";
    assert.equal(getPiLogPath("providers"), join(getPiLogsDir(), "providers", "test-abc-123", "main.log"));
    delete (globalThis as any).__piConfigSessionId;

    // getPiLogPath returns correct path strings without side effects
  });

  it("falls back to the project .pi/tmp/pi-logs when only the log dir is unusable", async () => {
    tmpHome = makeTempDir("pi-file-log-ro-");
    projectDir = makeTempDir("pi-file-log-proj-");
    previousCwd = process.cwd();
    process.chdir(projectDir);
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    mkdirSync(join(tmpHome, ".pi"), { recursive: true });
    writeFileSync(join(tmpHome, ".pi", "logs"), "not-a-dir");

    const mod = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 4}`
    );
    mod.setGlobalSessionId("test-session");
    assert.equal(mod.fileLog("providers", "error", "providers", "fallback"), true);
    assert.ok(mod.getFileLogErrorCount() >= 1);
    assert.ok(mod.getLastFileLogError());

    // Never the OS temp dir, and the project comes first: its tmp sweep owns the file, so a
    // fallback log cannot outlive the checkout. Home is only the second chance.
    const fallback = join(projectDir, ".pi", "tmp", "pi-logs", "providers.log");
    assert.match(readFileSync(fallback, "utf-8"), /fallback/);
    assert.equal(existsSync(join(tmpHome, ".pi", "tmp", "pi-logs", "providers.log")), false,
      "home fallback must not be used while the project one works");
  });

  it("falls back to ~/.pi/tmp when the project is unwritable too", async () => {
    // The checkout's `.pi` is a regular file, so its `.pi/tmp/pi-logs` cannot be created; the
    // last non-/tmp chance is home `.pi/tmp`.
    tmpHome = makeTempDir("pi-file-log-home-");
    projectDir = makeTempDir("pi-file-log-blocked-");
    // Primary `~/.pi/logs` unusable as well, so the project fallback and then home are the
    // only options left.
    mkdirSync(join(tmpHome, ".pi"), { recursive: true });
    writeFileSync(join(tmpHome, ".pi", "logs"), "not-a-dir");
    writeFileSync(join(projectDir, ".pi"), "not-a-dir");
    previousCwd = process.cwd();
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.chdir(projectDir);

    const mod = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 6}`
    );
    mod.setGlobalSessionId("test-session");
    assert.equal(mod.fileLog("providers", "error", "providers", "home-fallback"), true);
    assert.match(
      readFileSync(join(tmpHome, ".pi", "tmp", "pi-logs", "providers.log"), "utf-8"),
      /home-fallback/,
    );
  });

  it("recreates log dir after external delete (no stale mkdir cache)", async () => {
    tmpHome = makeTempDir("pi-file-log-recreate-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { fileLog, getPiLogPath, setGlobalSessionId } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 5}`
    );
    setGlobalSessionId("test-session");

    assert.equal(fileLog("providers", "info", "providers", "first"), true);
    const logPath = getPiLogPath("providers");
    rmSync(join(tmpHome, ".pi", "logs"), { recursive: true, force: true });
    assert.equal(fileLog("providers", "info", "providers", "second"), true);
    const body = readFileSync(logPath, "utf-8");
    assert.match(body, /second/);
  });

  it("skips mkdirSync on subsequent writes once directory exists (#1188)", async (t) => {
    const fs = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    tmpHome = makeTempDir("pi-file-log-nomkdir-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const { fileLog, getPiLogPath, setGlobalSessionId } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 50}`
    );
    setGlobalSessionId("test-session-nomkdir");

    let mkdirCalls = 0;
    const origMkdir = fs.default.mkdirSync;
    t.mock.method(fs.default, "mkdirSync", (target: any, opts: any) => {
      mkdirCalls += 1;
      return origMkdir(target, opts);
    });
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 5; i++) {
        assert.equal(fileLog("providers", "info", "providers", `line-${i}`), true);
      }
      assert.equal(mkdirCalls, 1, "mkdirSync only called on initial ENOENT");
      const body = readFileSync(getPiLogPath("providers")!, "utf-8");
      assert.match(body, /line-0/);
      assert.match(body, /line-4/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  it("dreaming and providers sources have no executable console.* ops calls", () => {
    const files = [
      join(REPO, "extensions/orchestrator/dreaming.ts"),
      join(REPO, "extensions/providers/index.ts"),
    ];
    const consoleRe = /\bconsole\.(debug|log|info|warn|error)\s*\(/;
    for (const file of files) {
      const src = stripTsComments(readFileSync(file, "utf-8"));
      assert.equal(
        consoleRe.test(src),
        false,
        `${file} still uses console.* (chat leak)`,
      );
    }
  });

  it("createLogger returns debug/info/warn/error methods", async () => {
    tmpHome = makeTempDir("pi-file-log-logger-api-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_PARENT_SESSION_ID;

    const { createLogger } = await import(
      `../../../extensions/shared/logger.ts?t=${Date.now() + 10}`
    );

    const log = createLogger(`api_logger_${Date.now()}`);
    assert.equal(typeof log.debug, "function");
    assert.equal(typeof log.info, "function");
    assert.equal(typeof log.warn, "function");
    assert.equal(typeof log.error, "function");
  });

  it("createLogger returns isDebugEnabled", async () => {
    tmpHome = makeTempDir("pi-file-log-logger-dbg-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_PARENT_SESSION_ID;

    const { createLogger } = await import(
      `../../../extensions/shared/logger.ts?t=${Date.now() + 17}`
    );

    const loggerName = `api_dbg_${Date.now()}`;
    const apiEnvKey = `PI_LOG_${loggerName.toUpperCase()}`;
    const prevApiEnv = process.env[apiEnvKey];
    delete process.env[apiEnvKey];
    try {
      const log = createLogger(loggerName);
      assert.equal(typeof log.isDebugEnabled, "function");
      assert.equal(typeof log.isDebugEnabled(), "boolean");
    } finally {
      if (prevApiEnv === undefined) delete process.env[apiEnvKey];
      else process.env[apiEnvKey] = prevApiEnv;
    }
  });

  it("createLogger info writes to log file", async () => {
    tmpHome = makeTempDir("pi-file-log-logger-info-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_PARENT_SESSION_ID;
    process.env.PI_LOG_TEST_LOGGER_INFO = "debug";

    const mod = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 11}`
    );
    const { createLogger } = await import(
      `../../../extensions/shared/logger.ts?t=${Date.now() + 11}`
    );
    mod.setGlobalSessionId("test-logger-info");

    const log = createLogger("test_logger_info");
    log.info("hello", "world");

    const logPath = mod.getPiLogPath("test_logger_info");
    const body = readFileSync(logPath, "utf-8");
    assert.match(body, /\[info\] \[test_logger_info\] hello world/);
  });

  it("createLogger error preserves Error stack traces", async () => {
    tmpHome = makeTempDir("pi-file-log-logger-err-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_PARENT_SESSION_ID;
    process.env.PI_LOG_TEST_LOGGER_ERR = "debug";

    const mod = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 12}`
    );
    const { createLogger } = await import(
      `../../../extensions/shared/logger.ts?t=${Date.now() + 12}`
    );
    mod.setGlobalSessionId("test-logger-err");

    const log = createLogger("test_logger_err");
    log.error("fail", new Error("boom"));

    const logPath = mod.getPiLogPath("test_logger_err");
    const body = readFileSync(logPath, "utf-8");
    assert.match(body, /\[error\] \[test_logger_err\] fail/);
    assert.match(body, /boom/);
    // Verify stack frames are present (not just the error message)
    assert.match(body, /Error: boom/);
    assert.match(body, /\\n\s+at /);  // Stack frames collapsed by fileLog's oneLine()
  });

  it("providers import enables debug from project settings without project-settings import", () => {
    const project = makeTempDir("pi-file-log-setting-");
    const home = makeTempDir("pi-file-log-setting-home-");
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "pi-config-settings.json"), '{"log_providers":"debug"}');

    const script = `
      await import(${JSON.stringify(join(REPO, "extensions/providers/index.ts"))});
      const { isLevelEnabled } = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      if (!isLevelEnabled("providers", "debug")) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: project,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });

    rmSync(project, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("writes standalone settings diagnostics without recursing or exposing values", () => {
    const root = makeTempDir("pi-settings-audit-project-");
    const home = makeTempDir("pi-settings-audit-home-");
    mkdirSync(join(root, ".pi"));
    mkdirSync(join(home, ".pi"));
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":"debug","private_value":"do-not-log"}');
    const script = `
      delete process.env.__PI_PARENT_SESSION_ID;
      const logger = await import(${JSON.stringify(join(REPO, "extensions/shared/logger.ts"))});
      const fileLogger = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      fileLogger.setGlobalSessionId("audit-session");
      const { isLevelEnabled } = fileLogger;
      if (!isLevelEnabled("coms", "debug")) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: root,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    const settingsLog = readFileSync(join(home, ".pi", "logs", "settings-source", "audit-session", "main.log"), "utf8");
    const bootstrapLog = readFileSync(join(home, ".pi", "logs", "file-logger-bootstrap", "audit-session", "main.log"), "utf8");
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(settingsLog, /resolved setting/);
    assert.match(bootstrapLog, /resolved log level/);
    assert.doesNotMatch(settingsLog + bootstrapLog, /do-not-log/);
  });

  it("uses a valid global setting when the project setting is invalid", () => {
    const root = makeTempDir("pi-file-log-project-");
    const home = makeTempDir("pi-file-log-home-");
    mkdirSync(join(root, ".pi"));
    mkdirSync(join(home, ".pi"));
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":42}');
    writeFileSync(join(home, ".pi", "pi-config-settings.json"), '{"log_coms":"debug"}');
    const script = `
      const { isLevelEnabled } = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      if (!isLevelEnabled("coms", "debug")) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: root,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("caches repository resolution for repeated lookups", () => {
    const root = makeTempDir("pi-file-log-cache-");
    const home = makeTempDir("pi-file-log-cache-home-");
    mkdirSync(join(root, ".pi"));
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":"debug"}');
    const script = `
      const settings = await import(${JSON.stringify(join(REPO, "extensions/orchestrator/project-settings.ts"))});
      let resolutions = 0;
      settings.setRepoRootResolverForTests(cwd => { resolutions++; return cwd; });
      settings.getSetting(process.cwd(), "log_coms");
      settings.getSetting(process.cwd() + "/.", "log_providers");
      if (resolutions !== 1) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: root,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("caches repository fallback for repeated lookups", () => {
    const root = makeTempDir("pi-file-log-cache-fallback-");
    const home = makeTempDir("pi-file-log-cache-fallback-home-");
    const script = `
      const settings = await import(${JSON.stringify(join(REPO, "extensions/orchestrator/project-settings.ts"))});
      let resolutions = 0;
      settings.setRepoRootResolverForTests(cwd => { resolutions++; return cwd; });
      settings.getSetting(process.cwd(), "log_coms");
      settings.getSetting(process.cwd(), "log_providers");
      if (resolutions !== 1) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: root,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("shares a single coordinated cache between file-logger and clearSettingsCache (#1207, #1353)", () => {
    const root = makeTempDir("pi-unified-settings-cache-");
    const home = makeTempDir("pi-unified-settings-home-");
    mkdirSync(join(root, ".pi"));
    mkdirSync(join(home, ".pi"));
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":"debug"}');
    const script = `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const settings = await import(${JSON.stringify(join(REPO, "extensions/orchestrator/project-settings.ts"))});
      const fileLogger = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      settings.setRepoRootResolverForTests(cwd => cwd);
      if (settings.getSetting(process.cwd(), "log_coms") !== "debug") process.exit(1);
      if (!fileLogger.isLevelEnabled("coms", "debug")) process.exit(2);
      writeFileSync(${JSON.stringify(join(root, ".pi", "pi-config-settings.json"))}, '{"log_coms":"error"}');
      // Still cached within 30s TTL
      if (settings.getSetting(process.cwd(), "log_coms") !== "debug") process.exit(3);
      // Single clearSettingsCache() invalidates the cache for BOTH getSetting and file-logger
      settings.clearSettingsCache();
      fileLogger.clearLogLevelCache();
      if (settings.getSetting(process.cwd(), "log_coms") !== "error") process.exit(4);
      if (fileLogger.isLevelEnabled("coms", "debug")) process.exit(5);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: root,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("loads project log settings from a nested directory", () => {
    const root = makeTempDir("pi-file-log-nested-");
    const home = makeTempDir("pi-file-log-nested-home-");
    const nested = join(root, "a", "b");
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".pi"));
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":"debug"}');
    const script = `
      const { isLevelEnabled } = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      if (!isLevelEnabled("coms", "debug")) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: nested,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("loads project log settings from a linked worktree", () => {
    const root = makeTempDir("pi-file-log-main-");
    const home = makeTempDir("pi-file-log-main-home-");
    const worktree = makeTempDir("pi-file-log-worktree-");
    const nested = join(worktree, "nested");
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".pi"));
    mkdirSync(nested);
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(root, ".git", "worktrees", "test")}\n`);
    mkdirSync(join(root, ".git", "worktrees", "test"), { recursive: true });
    writeFileSync(join(root, ".git", "worktrees", "test", "commondir"), "../..\n");
    writeFileSync(join(root, ".pi", "pi-config-settings.json"), '{"log_coms":"debug"}');
    const script = `
      const { isLevelEnabled } = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      if (!isLevelEnabled("coms", "debug")) process.exit(1);
    `;
    const result = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: nested,
      env: isolatedChildEnv(home),
      encoding: "utf8",
    });
    rmSync(root, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("redirects default log dir into a private randomized tmpdir root under NODE_TEST_CONTEXT (#1626)", async () => {
    const mod = await import(`../../../extensions/shared/file-logger.ts?t=${Date.now() + 99}`);
    const savedNodeTest = process.env.NODE_TEST_CONTEXT;
    const savedAllowReal = process.env.PI_TEST_ALLOW_REAL_LOGS;
    const savedTmpBase = process.env.PI_TEST_TMP_BASE;
    const customBase = makeTempDir("pi-file-log-base-");
    const realCustomBase = realpathSync(customBase);
    const staleDeadDir = join(realCustomBase, "pi-config-test-logs-999999999-0123456789abcdef");
    try {
      process.env.NODE_TEST_CONTEXT = "child-v8";
      process.env.PI_TEST_TMP_BASE = customBase;
      delete process.env.PI_TEST_ALLOW_REAL_LOGS;

      // Non-temp home places each process's own private log root directly under PI_TEST_TMP_BASE
      process.env.HOME = "/non-temp-fake-home-1626";
      process.env.USERPROFILE = "/non-temp-fake-home-1626";
      const redirected = mod.getPiLogsDir();
      assert.match(
        redirected,
        new RegExp(`^${realCustomBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[/\\\\]pi-config-test-logs-${process.pid}-[0-9a-f]{16}$`),
      );
      assert.equal(existsSync(redirected), false, "getPiLogsDir must stay pure before any write");

      // Writing creates the private root with mode 0o700 and reaps dead-PID leftovers
      mkdirSync(staleDeadDir, { recursive: true, mode: 0o700 });
      mod.setGlobalSessionId("guard-session");
      assert.equal(mod.fileLog("providers", "info", "providers", "guarded-write"), true);
      assert.equal(existsSync(staleDeadDir), false, "dead-PID test log dir must be reaped");
      if (process.platform !== "win32") {
        assert.equal(statSync(redirected).mode & 0o777, 0o700);
      }

      // With PI_TEST_TMP_BASE unset, defaults to <tmpdir>/pi-config-tests
      delete process.env.PI_TEST_TMP_BASE;
      const defaultBase = join(realpathSync(tmpdir()), "pi-config-tests");
      assert.match(
        mod.getPiLogsDir(),
        new RegExp(`^${defaultBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[/\\\\]pi-config-test-logs-${process.pid}-[0-9a-f]{16}$`),
      );

      // Explicit temp HOME/USERPROFILE resolves under <home>/.pi/logs
      tmpHome = makeTempDir("pi-file-log-guard-");
      process.env.HOME = tmpHome;
      process.env.USERPROFILE = tmpHome;
      assert.equal(mod.getPiLogsDir(), join(tmpHome, ".pi", "logs"));

      // Explicit opt-in PI_TEST_ALLOW_REAL_LOGS=1 allows non-temp home
      process.env.HOME = "/non-temp-fake-home-1626";
      process.env.USERPROFILE = "/non-temp-fake-home-1626";
      process.env.PI_TEST_ALLOW_REAL_LOGS = "1";
      assert.equal(mod.getPiLogsDir(), join("/non-temp-fake-home-1626", ".pi", "logs"));
    } finally {
      rmSync(staleDeadDir, { recursive: true, force: true });
      if (savedTmpBase === undefined) delete process.env.PI_TEST_TMP_BASE;
      else process.env.PI_TEST_TMP_BASE = savedTmpBase;
      if (savedNodeTest === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = savedNodeTest;
      if (savedAllowReal === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
      else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllowReal;
    }
  });

  it("cleans up its private test log root when a child process is killed with SIGTERM (#1626)", async () => {
    if (process.platform === "win32") return;
    const baseDir = makeTempDir("pi-file-log-sigterm-");
    const readyFile = join(baseDir, "ready.txt");
    const script = `
      import { writeFileSync } from "node:fs";
      const mod = await import(${JSON.stringify(join(REPO, "extensions/shared/file-logger.ts"))});
      mod.setGlobalSessionId("sigterm-child");
      mod.fileLog("providers", "info", "providers", "before-sigterm");
      writeFileSync(${JSON.stringify(readyFile)}, mod.getPiLogsDir(), "utf8");
      setInterval(() => {}, 1_000);
    `;
    const child = spawn(process.execPath, ["--import", TSX, "--input-type=module", "--eval", script], {
      cwd: baseDir,
      env: isolatedChildEnv(baseDir, {
        NODE_TEST_CONTEXT: "child-v8",
        PI_TEST_TMP_BASE: baseDir,
        PI_TEST_ALLOW_REAL_LOGS: undefined,
        HOME: "/non-temp-fake-home-1626",
        USERPROFILE: "/non-temp-fake-home-1626",
      }),
      stdio: "ignore",
    });
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(existsSync(readyFile), true, "child should write its test logs root path");
      const childLogRoot = readFileSync(readyFile, "utf8").trim();
      assert.equal(existsSync(childLogRoot), true, "child test log root should exist before SIGTERM");

      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill("SIGTERM");
      await exited;
      assert.equal(existsSync(childLogRoot), false, "child test log root must be removed on SIGTERM");
    } finally {
      try { child.kill("SIGKILL"); } catch {}
    }
  });

  it("memoizes private test log root creation across repeated redirected writes (#1626)", async (t) => {
    const fs = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const mod = await import(`../../../extensions/shared/file-logger.ts?t=${Date.now() + 101}`);
    const savedNodeTest = process.env.NODE_TEST_CONTEXT;
    const savedAllowReal = process.env.PI_TEST_ALLOW_REAL_LOGS;
    process.env.NODE_TEST_CONTEXT = "child-v8";
    delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    process.env.HOME = "/non-temp-fake-home-1626";
    process.env.USERPROFILE = "/non-temp-fake-home-1626";
    mod.setGlobalSessionId("memo-root-session");
    // Prime the private test root and per-logger subdir on the first write.
    assert.equal(mod.fileLog("providers", "info", "providers", "memo-prime"), true);

    let mkdirCalls = 0;
    let lstatCalls = 0;
    const origMkdir = fs.default.mkdirSync;
    const origLstat = fs.default.lstatSync;
    t.mock.method(fs.default, "mkdirSync", (target: any, opts: any) => {
      mkdirCalls += 1;
      return origMkdir(target, opts);
    });
    t.mock.method(fs.default, "lstatSync", (target: any, opts: any) => {
      lstatCalls += 1;
      return origLstat(target, opts);
    });
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 5; i++) {
        assert.equal(mod.fileLog("providers", "info", "providers", `memo-${i}`), true);
      }
      assert.equal(mkdirCalls, 0, "subsequent redirected writes must not re-run mkdirSync");
      assert.equal(lstatCalls, 0, "subsequent redirected writes must not re-run lstatSync");

      // Mid-process deletion recovers cleanly via ENOENT re-validation.
      rmSync(mod.getPiLogsDir(), { recursive: true, force: true });
      assert.equal(mod.fileLog("providers", "info", "providers", "memo-after-delete"), true);
      assert.match(readFileSync(mod.getPiLogPath("providers")!, "utf8"), /memo-after-delete/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (savedNodeTest === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = savedNodeTest;
      if (savedAllowReal === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
      else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllowReal;
    }
  });

  it("isLevelEnabled is false for debug at default info", async () => {
    const { isLevelEnabled } = await import(
      `../../../extensions/shared/file-logger.ts?t=${Date.now() + 13}`
    );
    assert.equal(isLevelEnabled("level_default_info", "debug"), false);
    assert.equal(isLevelEnabled("level_default_info", "info"), true);
  });

  it("isLevelEnabled honors PI_LOG env", async () => {
    const prev = process.env.PI_LOG_LEVEL_ENV_DBG;
    process.env.PI_LOG_LEVEL_ENV_DBG = "debug";
    try {
      const { isLevelEnabled } = await import(
        `../../../extensions/shared/file-logger.ts?t=${Date.now() + 14}`
      );
      assert.equal(isLevelEnabled("level_env_dbg", "debug"), true);
    } finally {
      if (prev === undefined) delete process.env.PI_LOG_LEVEL_ENV_DBG;
      else process.env.PI_LOG_LEVEL_ENV_DBG = prev;
    }
  });

  it("isLevelEnabled is false when level is off", async () => {
    const prev = process.env.PI_LOG_LEVEL_ENV_OFF;
    process.env.PI_LOG_LEVEL_ENV_OFF = "off";
    try {
      const { isLevelEnabled } = await import(
        `../../../extensions/shared/file-logger.ts?t=${Date.now() + 15}`
      );
      assert.equal(isLevelEnabled("level_env_off", "error"), false);
    } finally {
      if (prev === undefined) delete process.env.PI_LOG_LEVEL_ENV_OFF;
      else process.env.PI_LOG_LEVEL_ENV_OFF = prev;
    }
  });

  it("clearLogLevelCache reflects current log level", async () => {
    const name = `cache_clr_${Date.now()}`;
    const envKey = `PI_LOG_${name.toUpperCase()}`;
    const prev = process.env[envKey];
    process.env[envKey] = "debug";
    try {
      const { isLevelEnabled, clearLogLevelCache } = await import(
        `../../../extensions/shared/file-logger.ts?t=${Date.now() + 16}`
      );
      isLevelEnabled(name, "debug");
      process.env[envKey] = "info";
      clearLogLevelCache();
      assert.equal(isLevelEnabled(name, "debug"), false);
    } finally {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    }
  });

  it("setLogLevelPin beats the environment and is released by null", async () => {
    const name = `pin_level_${Date.now()}`;
    const envKey = `PI_LOG_${name.toUpperCase()}`;
    const prev = process.env[envKey];
    // The environment says the opposite of the pin, so only the pin can decide.
    process.env[envKey] = "off";
    try {
      const { isLevelEnabled, setLogLevelPin } = await import(
        `../../../extensions/shared/file-logger.ts?t=${Date.now() + 18}`
      );
      setLogLevelPin(name, "debug");
      assert.equal(isLevelEnabled(name, "debug"), true);
      setLogLevelPin(name, null);
      assert.equal(isLevelEnabled(name, "debug"), false);
    } finally {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    }
  });

  it("flushes pre-session buffered logs across separate module instances without loss or duplication (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-cross-inst-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instA = await import(`../../../extensions/shared/file-logger.ts?inst=a-${stamp}`);
    const instB = await import(`../../../extensions/shared/file-logger.ts?inst=b-${stamp}`);
    assert.notEqual(instA, instB, "query-string imports must produce distinct module instances");

    instA.setLogLevelPin("coms", "info");
    instB.setLogLevelPin("coms", "info");
    try {
      // Instance A logs startup lines before any session ID is set
      assert.equal(instA.fileLog("coms", "warn", "coms", "startup-first"), true);
      assert.equal(instA.fileLog("coms", "info", "coms", "startup-second"), true);
      assert.equal(instA.getPiLogPath("coms"), null);

      // Instance B sets the session ID — must immediately flush Instance A's buffered lines in order
      instB.setGlobalSessionId("cross-inst-sid");
      const logPath = instA.getPiLogPath("coms");
      assert.equal(logPath, join(tmpHome, ".pi", "logs", "coms", "cross-inst-sid", "main.log"));
      const afterFlush = readFileSync(logPath!, "utf-8").trimEnd().split("\n");
      assert.equal(afterFlush.length, 2);
      assert.match(afterFlush[0]!, /\[warn\] \[coms\] startup-first$/);
      assert.match(afterFlush[1]!, /\[info\] \[coms\] startup-second$/);

      // Subsequent writes from Instance A and Instance B append cleanly without duplicating buffered lines
      assert.equal(instA.fileLog("coms", "info", "coms", "after-session-a"), true);
      assert.equal(instB.fileLog("coms", "info", "coms", "after-session-b"), true);
      const finalLines = readFileSync(logPath!, "utf-8").trimEnd().split("\n");
      assert.equal(finalLines.length, 4);
      assert.match(finalLines[0]!, /startup-first$/);
      assert.match(finalLines[1]!, /startup-second$/);
      assert.match(finalLines[2]!, /after-session-a$/);
      assert.match(finalLines[3]!, /after-session-b$/);
    } finally {
      instA.setLogLevelPin("coms", null);
      instB.setLogLevelPin("coms", null);
    }
  });

  it("drains pre-session buffered logs in writeFileLogLine when session ID is set directly on globalThis (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-direct-sid-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instA = await import(`../../../extensions/shared/file-logger.ts?direct=a-${stamp}`);
    const instB = await import(`../../../extensions/shared/file-logger.ts?direct=b-${stamp}`);

    instA.setLogLevelPin("coms", "info");
    instB.setLogLevelPin("coms", "info");
    try {
      assert.equal(instA.fileLog("coms", "warn", "coms", "buffered-before-direct-sid"), true);
      (globalThis as any).__piConfigSessionId = "direct-global-sid";

      assert.equal(instB.fileLog("coms", "info", "coms", "written-after-direct-sid"), true);
      const logPath = instA.getPiLogPath("coms")!;
      const lines = readFileSync(logPath, "utf-8").trimEnd().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0]!, /buffered-before-direct-sid$/);
      assert.match(lines[1]!, /written-after-direct-sid$/);
    } finally {
      instA.setLogLevelPin("coms", null);
      instB.setLogLevelPin("coms", null);
    }
  });

  it("preserves pre-session log file prefix across module instances when flushing (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-prefix-inst-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instA = await import(`../../../extensions/shared/file-logger.ts?prefix=a-${stamp}`);
    const instB = await import(`../../../extensions/shared/file-logger.ts?prefix=b-${stamp}`);

    instA.setLogLevelPin("coms", "info");
    try {
      assert.equal(instA.fileLog("coms", "warn", "coms", "early-before-prefix"), true);
      instA.setLogFilePrefix("coms", "peer-alpha");
      assert.equal(instA.fileLog("coms", "info", "coms", "boot-with-prefix"), true);
      instB.setGlobalSessionId("prefix-sid");

      const prefixedPath = join(tmpHome, ".pi", "logs", "coms", "prefix-sid", "peer-alpha-main.log");
      const unprefixedPath = join(tmpHome, ".pi", "logs", "coms", "prefix-sid", "main.log");
      assert.equal(existsSync(prefixedPath), true);
      assert.equal(existsSync(unprefixedPath), false);
      const lines = readFileSync(prefixedPath, "utf-8").trimEnd().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0]!, /early-before-prefix$/);
      assert.match(lines[1]!, /boot-with-prefix$/);
    } finally {
      instA.setLogLevelPin("coms", null);
    }
  });

  it("does not leak previous peer filename prefix into a freshly reloaded module instance (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-reload-prefix-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instOld = await import(`../../../extensions/shared/file-logger.ts?reload=old-${stamp}`);
    const instReloaded = await import(`../../../extensions/shared/file-logger.ts?reload=new-${stamp}`);

    instOld.setLogLevelPin("coms", "info");
    instReloaded.setLogLevelPin("coms", "info");
    try {
      instOld.setGlobalSessionId("reload-prefix-sid");
      instOld.setLogFilePrefix("coms", "peer-old");
      assert.equal(instOld.fileLog("coms", "info", "coms", "old-peer-boot"), true);

      // Fresh instance after /reload writes pre-boot startup log before naming itself
      assert.equal(instReloaded.fileLog("coms", "info", "coms", "new-peer-pre-boot"), true);
      instReloaded.setLogFilePrefix("coms", "peer-new");
      assert.equal(instReloaded.fileLog("coms", "info", "coms", "new-peer-post-boot"), true);

      const oldPath = join(tmpHome, ".pi", "logs", "coms", "reload-prefix-sid", "peer-old-main.log");
      const newPath = join(tmpHome, ".pi", "logs", "coms", "reload-prefix-sid", "peer-new-main.log");
      const mainPath = join(tmpHome, ".pi", "logs", "coms", "reload-prefix-sid", "main.log");
      assert.equal(existsSync(mainPath), false, "main.log must be migrated to peer-new-main.log");
      const oldLines = readFileSync(oldPath, "utf-8").trimEnd().split("\n");
      assert.equal(oldLines.length, 1);
      assert.match(oldLines[0]!, /old-peer-boot$/);
      const newLines = readFileSync(newPath, "utf-8").trimEnd().split("\n");
      assert.equal(newLines.length, 2);
      assert.match(newLines[0]!, /new-peer-pre-boot$/);
      assert.match(newLines[1]!, /new-peer-post-boot$/);
    } finally {
      instOld.setLogLevelPin("coms", null);
      instReloaded.setLogLevelPin("coms", null);
    }
  });

  it("evicts oldest pre-session lines when exceeding MAX_PENDING_LOG_LINES (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-cap-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instA = await import(`../../../extensions/shared/file-logger.ts?cap=a-${stamp}`);
    const instB = await import(`../../../extensions/shared/file-logger.ts?cap=b-${stamp}`);

    const total = instA.MAX_PENDING_LOG_LINES + 5;
    for (let i = 0; i < total; i++) {
      assert.equal(instA.writeFileLogLine("coms", `2026-01-01T00:00:00.000Z [info] [coms] line-${i}\n`), true);
    }
    instB.setGlobalSessionId("cap-sid");
    const capLogPath = instA.getPiLogPath("coms")!;
    const capLines = readFileSync(capLogPath, "utf-8").trimEnd().split("\n");
    assert.equal(capLines.length, instA.MAX_PENDING_LOG_LINES);
    assert.match(capLines[0]!, /line-5$/);
    assert.match(capLines[capLines.length - 1]!, new RegExp(`line-${total - 1}$`));
  });

  it("clearPendingLogLines discards buffered pre-session lines across module instances (#1759)", async () => {
    tmpHome = makeTempDir("pi-file-log-clear-");
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_CONFIG_SESSION_ID;
    delete process.env.__PI_PARENT_SESSION_ID;
    delete (globalThis as any).__piConfigSessionId;

    const stamp = Date.now();
    const instA = await import(`../../../extensions/shared/file-logger.ts?clear=a-${stamp}`);
    const instB = await import(`../../../extensions/shared/file-logger.ts?clear=b-${stamp}`);

    assert.equal(instA.writeFileLogLine("coms", "2026-01-01T00:00:00.000Z [info] [coms] should-be-cleared\n"), true);
    instB.clearPendingLogLines();
    instB.setGlobalSessionId("cleared-sid");
    assert.equal(existsSync(instA.getPiLogPath("coms")!), false);
  });
});
