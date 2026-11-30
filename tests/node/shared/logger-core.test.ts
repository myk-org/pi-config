import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";

import { dirname, join } from "node:path";
import { afterEach, it } from "node:test";
import { createLoggerCore } from "../../../extensions/shared/logger-core.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";


let home: string | undefined;
const previousHome = process.env.HOME;
const previousLevel = process.env.PI_LOG_ADAPTER_PARITY;

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousLevel === undefined) delete process.env.PI_LOG_ADAPTER_PARITY;
  else process.env.PI_LOG_ADAPTER_PARITY = previousLevel;
  delete process.env.__PI_CONFIG_SESSION_ID;
  delete (globalThis as any).__piConfigSessionId;
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

async function adapters(level: "debug" | "info") {
  home ??= makeTempDir("pi-logger-core-");
  process.env.HOME = home;
  process.env.PI_LOG_ADAPTER_PARITY = level;

  const file = await import("../../../extensions/shared/file-logger.ts");
  const extension = await import("../../../extensions/shared/logger.ts");
  const standalone = await import("../../../extensions/shared/install-logger.mjs");
  file.clearLogLevelCache();
  file.setGlobalSessionId("parity-session");

  return {
    extension: extension.createLogger("adapter_parity", "parity"),
    standalone: standalone.createLogger("adapter_parity", "parity"),
    extensionPath: file.getPiLogPath("adapter_parity")!,
    standalonePath: join(home, ".pi/logs/adapter_parity/install.log"),
  };
}

const normalize = (body: string) => body.replace(/^\S+ /, "").replace(/\\n\s+at .*$/, "");

it("adapters produce identical canonical formatting", async () => {
  const logs = await adapters("info");
  const args = ["hello\nworld", { count: 2 }, new Error("failed\ncleanly")] as const;

  logs.extension.error(...args);
  logs.standalone.error(...args);

  const extensionBody = normalize(readFileSync(logs.extensionPath, "utf8"));
  const standaloneBody = normalize(readFileSync(logs.standalonePath, "utf8"));
  assert.equal(extensionBody, standaloneBody);
  assert.match(extensionBody, /^\[error\] \[parity\] hello\\nworld \{"count":2\} Error: failed\\ncleanly\\n {4}at /);
  assert.equal(extensionBody.split("\n").length, 2);
});

it("info level writes info and filters debug for each adapter", async () => {
  const logs = await adapters("info");

  logs.extension.debug("debug message");
  logs.extension.info("info message");
  logs.standalone.debug("debug message");
  logs.standalone.info("info message");

  for (const path of [logs.extensionPath, logs.standalonePath]) {
    const body = readFileSync(path, "utf8");
    assert.match(body, /\[info\] \[parity\] info message/);
    assert.doesNotMatch(body, /debug message/);
  }
});

it("isDebugEnabled reports the configured level for each adapter", async () => {
  const infoLogs = await adapters("info");
  assert.equal(infoLogs.extension.isDebugEnabled(), false);
  assert.equal(infoLogs.standalone.isDebugEnabled(), false);

  const debugLogs = await adapters("debug");
  assert.equal(debugLogs.extension.isDebugEnabled(), true);
  assert.equal(debugLogs.standalone.isDebugEnabled(), true);
});

it("install-logger redirects non-temp home under NODE_TEST_CONTEXT instead of writing host ~/.pi/logs (#1626)", async () => {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedAllow = process.env.PI_TEST_ALLOW_REAL_LOGS;
  try {
    delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    process.env.HOME = "/non-temp-fake-home-1626";
    process.env.USERPROFILE = "/non-temp-fake-home-1626";
    const { resolveGuardedLogPath } = await import("../../../extensions/shared/install-logger.mjs");
    const guarded = resolveGuardedLogPath("/non-temp-fake-home-1626", "check-architecture", "install.log");
    assert.ok(!guarded.startsWith("/non-temp-fake-home-1626"), `expected temp redirect, got ${guarded}`);
    assert.match(guarded, /pi-config-test-logs-\d+-[0-9a-f]{16}[/\\]check-architecture[/\\]install\.log$/);
    assert.equal(existsSync(guarded), false, "resolveGuardedLogPath must be pure");
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedAllow === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllow;
  }
});

it("appendGuardedLogLine creates a private 0o700 test root and writes lines (#1626)", async () => {
  const customBase = makeTempDir("pi-install-log-write-");
  const savedBase = process.env.PI_TEST_TMP_BASE;
  const savedAllow = process.env.PI_TEST_ALLOW_REAL_LOGS;
  process.env.PI_TEST_TMP_BASE = customBase;
  delete process.env.PI_TEST_ALLOW_REAL_LOGS;
  try {
    const mod = await import(`../../../extensions/shared/install-logger.mjs?t=${Date.now() + 1}`);
    const logPath = mod.resolveGuardedLogPath("/non-temp-fake-home-1626", "check-architecture", "install.log");
    mod.appendGuardedLogLine(logPath, "line-1\n");
    mod.appendGuardedLogLine(logPath, "line-2\n");
    assert.equal(readFileSync(logPath, "utf8"), "line-1\nline-2\n");
    if (process.platform !== "win32") {
      const testRoot = dirname(dirname(logPath));
      assert.equal(statSync(testRoot).mode & 0o777, 0o700);
    }
  } finally {
    if (savedBase === undefined) delete process.env.PI_TEST_TMP_BASE;
    else process.env.PI_TEST_TMP_BASE = savedBase;
    if (savedAllow === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllow;
  }
});

it("appendGuardedLogLine recovers on ENOENT after external deletion of the test root (#1626)", async () => {
  const customBase = makeTempDir("pi-install-log-enoent-");
  const savedBase = process.env.PI_TEST_TMP_BASE;
  const savedAllow = process.env.PI_TEST_ALLOW_REAL_LOGS;
  process.env.PI_TEST_TMP_BASE = customBase;
  delete process.env.PI_TEST_ALLOW_REAL_LOGS;
  try {
    const mod = await import(`../../../extensions/shared/install-logger.mjs?t=${Date.now() + 2}`);
    const logPath = mod.resolveGuardedLogPath("/non-temp-fake-home-1626", "check-architecture", "install.log");
    const testRoot = dirname(dirname(logPath));
    mod.appendGuardedLogLine(logPath, "before-delete\n");
    rmSync(testRoot, { recursive: true, force: true });
    mod.appendGuardedLogLine(logPath, "after-delete\n");
    assert.equal(readFileSync(logPath, "utf8"), "after-delete\n");
  } finally {
    if (savedBase === undefined) delete process.env.PI_TEST_TMP_BASE;
    else process.env.PI_TEST_TMP_BASE = savedBase;
    if (savedAllow === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllow;
  }
});

it("appendGuardedLogLine refuses a symlinked test root or symlinked parent base (#1626)", async () => {
  if (process.platform === "win32") return;
  const dir = makeTempDir("pi-install-log-symlink-");
  const targetDir = join(dir, "real-target");
  const symlinkBase = join(dir, "symlink-base");
  mkdirSync(targetDir, { recursive: true });
  const savedBase = process.env.PI_TEST_TMP_BASE;
  const savedAllow = process.env.PI_TEST_ALLOW_REAL_LOGS;
  process.env.PI_TEST_TMP_BASE = symlinkBase;
  delete process.env.PI_TEST_ALLOW_REAL_LOGS;
  try {
    const mod = await import(`../../../extensions/shared/install-logger.mjs?t=${Date.now() + 3}`);
    // Resolve while symlinkBase does not exist yet (not cached), then plant a symlink before write.
    const logPath = mod.resolveGuardedLogPath("/non-temp-fake-home-1626", "check-architecture", "install.log");
    symlinkSync(targetDir, symlinkBase);
    assert.throws(
      () => mod.appendGuardedLogLine(logPath, "should-be-blocked\n"),
      /Refusing unsafe test log parent directory/,
    );
    assert.equal(existsSync(join(targetDir, "check-architecture")), false);
  } finally {
    if (savedBase === undefined) delete process.env.PI_TEST_TMP_BASE;
    else process.env.PI_TEST_TMP_BASE = savedBase;
    if (savedAllow === undefined) delete process.env.PI_TEST_ALLOW_REAL_LOGS;
    else process.env.PI_TEST_ALLOW_REAL_LOGS = savedAllow;
  }
});

it("canonical logger swallows destination failures", () => {
  const log = createLoggerCore("test", undefined, {
    isLevelEnabled: () => true,
    write: () => { throw new Error("unwritable"); },
  });
  assert.doesNotThrow(() => log.error("safe"));
});
