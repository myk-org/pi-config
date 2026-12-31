import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { makeTempDir } from "../helpers/temp-dirs.js";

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

it("appendGuardedLogLine refuses a symlinked test root or symlinked parent base (#1626)", async () => {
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
