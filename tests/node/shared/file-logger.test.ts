import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { tmpdir } from "node:os";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = import.meta.resolve("tsx");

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
      assert.equal(statSync(redirected).mode & 0o777, 0o700);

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
});
