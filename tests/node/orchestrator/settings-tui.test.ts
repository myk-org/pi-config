import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatValue,
  isSecretNoChange,
  resolveSecretPrefill,
  EMPTY_VALUE_SENTINEL,
} from "../../../extensions/orchestrator/settings-tui-helpers.js";
import {
  setGlobalSettingsPath,
  clearSettingsCache,
  readSettingsFile,
  beginSettingsEditSession,
  endSettingsEditSession,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  testWriteSettingsFile as writeSettingsFile,
} from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";

describe("formatValue, parseRawValue, and secret prefill", () => {

  it("masks secret values and keeps secret prefill strictly scope-isolated", () => {
    const secretDef = { type: "string" as const, default: "", description: "secret" };
    assert.equal(formatValue("api_token", "supersecretvalue1234", secretDef), "••••1234");
    assert.equal(formatValue("api_token", "abc", secretDef), "••••••••");
    assert.equal(formatValue("api_token", "", secretDef), "(empty)");

    const tempDir = makeTempDir("settings-secret-");
    const globalDir = makeTempDir("settings-secret-global-");
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    const restoreComs = withIsolatedComsEnv(join(tempDir, "coms"));
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    try {
      writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_dir: "global-token" }));
      const projMiss = resolveSecretPrefill("coms_dir", "project", tempDir);
      assert.equal(projMiss.scopeValue, null);
      assert.equal(projMiss.prefill, "");
      assert.equal(isSecretNoChange("", false), true);
      assert.equal(isSecretNoChange(EMPTY_VALUE_SENTINEL, false), true);
      assert.equal(isSecretNoChange("new-token", false), false);

      const globHit = resolveSecretPrefill("coms_dir", "global", tempDir);
      assert.equal(globHit.scopeValue, "global-token");
      assert.equal(globHit.prefill, "");
      assert.equal(isSecretNoChange("", true), false);
    } finally {
      restoreComs();
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });
});

describe("readSettingsFile / writeSettingsFile persistence, backups, and locking", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-tui-rw-");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads/writes JSON, handles missing/corrupt/read-only files, and blocks symlink escapes in test sandbox", () => {
    assert.deepEqual(readSettingsFile(join(tempDir, "nope.json")), {});
    const badPath = join(tempDir, "bad.json");
    writeFileSync(badPath, '{ "dco": tru');
    assert.equal(readSettingsFile(badPath), null);
    assert.throws(() => writeSettingsFile(badPath, { dco: true }), /unparseable settings file/);
    writeFileSync(join(tempDir, "arr.json"), "[1,2,3]");
    assert.equal(readSettingsFile(join(tempDir, "arr.json")), null);

    const nested = join(tempDir, "sub", "dir", "settings.json");
    const data = { dco: true, commit_trailer: "t", pidash_port: 9999, dangerous_command_allowlist: ["git status"] };
    writeSettingsFile(nested, data);
    assert.deepEqual(readSettingsFile(nested), data);
    assert.throws(() => writeSettingsFile("/proc/settings-tui-test.json", { dco: true }));

    // Symlink escape guard inside test sandbox
    const fixture = join(tempDir, "linked-fixture");
    mkdirSync(fixture, { recursive: true });
    symlinkSync("/var/tmp", join(fixture, ".pi"));
    const saved = process.env.NODE_TEST_CONTEXT;
    process.env.NODE_TEST_CONTEXT = "1";
    try {
      assert.throws(
        () => writeSettingsFile(join(fixture, ".pi", `pi-config-settings-guard-${process.pid}.json`), { dco: true }),
        /refused to write settings outside the temp tree/,
      );
    } finally {
      if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = saved;
    }
  });

  it("rotates backups, prunes on retention drop, refuses write on backup failure, and ignores invalid retention", () => {
    const filePath = join(tempDir, "rotated.json");
    writeSettingsFile(filePath, { pidash_port: 0 });
    assert.equal(existsSync(`${filePath}.bak.1`), false);
    for (const port of [1, 2, 3, 4, 5, 6]) writeSettingsFile(filePath, { pidash_port: port });
    for (const slot of [1, 2, 3, 4, 5]) assert.ok(existsSync(`${filePath}.bak.${slot}`));
    assert.equal(existsSync(`${filePath}.bak.6`), false);
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 5 });

    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    try {
      // Invalid retention falls back without erasing backups
      process.env.PI_SETTINGS_BACKUP_COUNT = "-1";
      writeSettingsFile(filePath, { pidash_port: 7 });
      assert.ok(existsSync(`${filePath}.bak.1`));

      // Lowering retention prunes extra slots
      process.env.PI_SETTINGS_BACKUP_COUNT = "1";
      writeSettingsFile(filePath, { pidash_port: 8 });
      assert.ok(existsSync(`${filePath}.bak.1`));
      assert.equal(existsSync(`${filePath}.bak.2`), false);

      // Refuses write when backup slot is blocked
      const blocked = join(tempDir, "blocked.json");
      writeSettingsFile(blocked, { dco: true });
      mkdirSync(`${blocked}.bak.1`, { recursive: true });
      assert.throws(() => writeSettingsFile(blocked, { dco: false }), /without a backup/);
      assert.deepEqual(JSON.parse(readFileSync(blocked, "utf-8")), { dco: true });

      // Retention 0 keeps no backups
      process.env.PI_SETTINGS_BACKUP_COUNT = "0";
      const zero = join(tempDir, "zero.json");
      writeSettingsFile(zero, { dco: true });
      writeSettingsFile(zero, { dco: false });
      assert.equal(existsSync(`${zero}.bak.1`), false);
    } finally {
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
  });

  it("deduplicates visit snapshots, preserves external saves, recovers crashed visits, and retries failed rotation", () => {
    const filePath = join(tempDir, "visit.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    writeFileSync(`${filePath}.bak.visit-999999`, JSON.stringify({ pidash_port: 0 }));

    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true });
      writeSettingsFile(filePath, { pidash_port: 3 }, { dedupeBackup: true });
      writeSettingsFile(filePath, { pidash_port: 4 }); // external save gets its own backup
    } finally {
      endSettingsEditSession();
    }
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 });
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.2`, "utf-8")), { pidash_port: 3 });
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.3`, "utf-8")), { pidash_port: 0 });
    assert.equal(existsSync(`${filePath}.bak.visit-999999`), false);

    // Retry after failed visit snapshot
    const retryPath = join(tempDir, "retry.json");
    writeSettingsFile(retryPath, { pidash_port: 1 });
    beginSettingsEditSession();
    try {
      mkdirSync(`${retryPath}.bak.visit-${process.pid}`, { recursive: true });
      assert.throws(() => writeSettingsFile(retryPath, { pidash_port: 2 }, { dedupeBackup: true }), /without a backup/);
      rmSync(`${retryPath}.bak.visit-${process.pid}`, { recursive: true, force: true });
      writeSettingsFile(retryPath, { pidash_port: 3 }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession();
    }
    assert.deepEqual(JSON.parse(readFileSync(`${retryPath}.bak.1`, "utf-8")), { pidash_port: 1 });
  });

  it("recovers stale/orphaned backup locks and fails closed on live owner locks", () => {
    // Dead PID lock taken over immediately
    const stale = join(tempDir, "stale-lock.json");
    writeSettingsFile(stale, { pidash_port: 1 });
    writeFileSync(`${stale}.bak.lock`, "999999");
    writeSettingsFile(stale, { pidash_port: 2 });
    assert.equal(existsSync(`${stale}.bak.lock`), false);

    // Aged empty orphan lock taken over quickly
    const orphan = join(tempDir, "orphan-lock.json");
    writeSettingsFile(orphan, { pidash_port: 1 });
    writeFileSync(`${orphan}.bak.lock`, "");
    utimesSync(`${orphan}.bak.lock`, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
    const started = Date.now();
    writeSettingsFile(orphan, { pidash_port: 2 });
    assert.ok(Date.now() - started < 1_000);

    // Live PID lock fails closed
    const locked = join(tempDir, "live-lock.json");
    writeSettingsFile(locked, { pidash_port: 1 });
    writeFileSync(`${locked}.bak.lock`, String(process.pid));
    try {
      assert.throws(() => writeSettingsFile(locked, { pidash_port: 2 }), /without a backup/);
      assert.deepEqual(JSON.parse(readFileSync(locked, "utf-8")), { pidash_port: 1 });
    } finally {
      rmSync(`${locked}.bak.lock`, { force: true });
    }
  });
});
