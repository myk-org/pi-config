import { describe, it, beforeEach, afterEach } from "node:test";
import { InputSubmenu, PickerSubmenu, StringListSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import { SettingsList } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SettingsOverlay,
  buildCategoryItems,
  buildSettingItems,
  getSettingsListState,
} from "../../../extensions/orchestrator/settings-tui.js";
import {
  formatValue,
  parseRawValue,
  CATEGORIES,
  registerSettingsTuiCommand,
  isSecretNoChange,
  resolveSecretPrefill,
  sourceGlyph,
  filterModelsByProvider,
  resolveModelPickerProvider,
  resolveModelPickerItems,
  resolveModelKeySubmenu,
  EMPTY_VALUE_SENTINEL,
} from "../../../extensions/orchestrator/settings-tui-helpers.js";
import {
  SETTINGS_KEYS,
  setGlobalSettingsPath,
  clearSettingsCache,
  detectSource,
  loadSettingsSourceSnapshot,
  readSettingsFile,
  writeSettingsFile,
  updateSetting,
  beginSettingsEditSession,
  endSettingsEditSession,
  getFilePathForScope,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  getPiLogPath,
  setGlobalSessionId,
  setLogLevelPin,
} from "../../../extensions/shared/file-logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


// ── detectSource ────────────────────────────────────────────────────

describe("detectSource", () => {
  let tempDir: string;
  let piDir: string;
  let globalDir: string;
  let globalSettingsPath: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-tui-test-");
    // Create a fake git repo so resolveRepoRoot works
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    piDir = join(tempDir, ".pi");
    mkdirSync(piDir, { recursive: true });
    globalDir = makeTempDir("settings-tui-global-");
    globalSettingsPath = join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(globalSettingsPath);
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    // Clean up env vars we may have set
    delete process.env.PI_DCO;
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("returns D when no file and no env", () => {
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "D");
  });

  it("returns P when key exists in project settings", () => {
    writeFileSync(join(piDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "P");
  });

  it("returns G when key exists in global settings only", () => {
    writeFileSync(globalSettingsPath, JSON.stringify({ dco: true }));
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "G");
  });

  it("returns E when key set via env var only", () => {
    process.env.PI_DCO = "true";
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "E");
  });

  it("returns P when key exists in both project and global", () => {
    writeFileSync(join(piDir, "pi-config-settings.json"), JSON.stringify({ dco: false }));
    writeFileSync(globalSettingsPath, JSON.stringify({ dco: true }));
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "P");
  });

  it("returns P over E when both project file and env exist", () => {
    writeFileSync(join(piDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    process.env.PI_DCO = "false";
    const result = detectSource("dco", SETTINGS_KEYS.dco, tempDir);
    assert.equal(result, "P");
  });
});

// ── formatValue ─────────────────────────────────────────────────────

describe("formatValue", () => {
  it("formats string_list arrays as a count, empty as sentinel (Qodo PR #950 R6)", () => {
    const def = SETTINGS_KEYS.dangerous_command_allowlist;
    assert.equal(formatValue("dangerous_command_allowlist", ["a", "b", "c"], def), "3 pattern(s)");
    assert.equal(formatValue("dangerous_command_allowlist", ["a"], def), "1 pattern(s)");
    assert.equal(formatValue("dangerous_command_allowlist", [], def), "(empty)");
    // Non-array garbage degrades to String(), never throws
    assert.equal(formatValue("dangerous_command_allowlist", "oops", def), "oops");
  });

  it("formats bool true", () => {
    assert.equal(formatValue("dco", true, SETTINGS_KEYS.dco), "true");
  });

  it("formats bool false", () => {
    assert.equal(formatValue("dco", false, SETTINGS_KEYS.dco), "false");
  });

  it("formats bool_enable", () => {
    assert.equal(formatValue("pidash_enable", true, SETTINGS_KEYS.pidash_enable), "true");
    assert.equal(formatValue("pidash_enable", false, SETTINGS_KEYS.pidash_enable), "false");
  });

  it("formats bool_or_string with boolean", () => {
    assert.equal(formatValue("commit_trailer", true, SETTINGS_KEYS.commit_trailer), "true");
    assert.equal(formatValue("commit_trailer", false, SETTINGS_KEYS.commit_trailer), "false");
  });

  it("formats bool_or_string with string", () => {
    assert.equal(formatValue("commit_trailer", "my-trailer", SETTINGS_KEYS.commit_trailer), "my-trailer");
  });

  it("formats int", () => {
    assert.equal(formatValue("review_loop_max_cycles", 5, SETTINGS_KEYS.review_loop_max_cycles), "5");
  });

  it("formats port", () => {
    assert.equal(formatValue("pidash_port", 19190, SETTINGS_KEYS.pidash_port), "19190");
  });

  it("formats number", () => {
    assert.equal(formatValue("dream_interval_hours", 3, SETTINGS_KEYS.dream_interval_hours), "3");
  });

  it("formats empty string as (empty)", () => {
    assert.equal(formatValue("internal_operations_model", "", SETTINGS_KEYS.internal_operations_model), EMPTY_VALUE_SENTINEL);
  });

  it("formats non-empty string", () => {
    assert.equal(formatValue("internal_operations_model", "gemini-2.0-flash", SETTINGS_KEYS.internal_operations_model), "gemini-2.0-flash");
  });

  it("formats agent_overrides with entries", () => {
    const overrides = { worker: { provider: "litellm" } };
    assert.equal(formatValue("agent_overrides", overrides, SETTINGS_KEYS.agent_overrides), "1 override(s)");
  });

  it("formats empty agent_overrides", () => {
    assert.equal(formatValue("agent_overrides", {}, SETTINGS_KEYS.agent_overrides), "(none)");
  });

  it("formats null/undefined as default", () => {
    assert.equal(formatValue("dco", undefined, SETTINGS_KEYS.dco), "false");
    assert.equal(formatValue("dco", null, SETTINGS_KEYS.dco), "false");
  });

  it("masks secret-like string keys", () => {
    const tokenDef = { type: "string", default: "", env: "PI_EXAMPLE_AUTH_TOKEN" } as any;
    assert.equal(formatValue("coms_dir", "my-super-secret-token", tokenDef), "••••oken");
  });

  it("masks short secret values fully", () => {
    const tokenDef = { type: "string", default: "", env: "PI_EXAMPLE_AUTH_TOKEN" } as any;
    assert.equal(formatValue("coms_dir", "abc", tokenDef), "••••••••");
  });

  it("does not mask empty secret values", () => {
    const tokenDef = { type: "string", default: "", env: "PI_EXAMPLE_AUTH_TOKEN" } as any;
    assert.equal(formatValue("coms_dir", "", tokenDef), EMPTY_VALUE_SENTINEL);
  });

  it("does not mask non-secret string keys", () => {
    assert.equal(formatValue("internal_operations_model", "gemini-2.0-flash", SETTINGS_KEYS.internal_operations_model), "gemini-2.0-flash");
  });

  it("reads secret value from scope file that contains it", () => {
    const projectDir = makeTempDir("settings-secret-scope-");
    const settingsPath = join(projectDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ coms_dir: "real-token-value" }));

    const data = readSettingsFile(settingsPath);
    assert.ok(data !== null);
    assert.equal(data!["coms_dir"], "real-token-value");

    rmSync(projectDir, { recursive: true, force: true });
  });

  it("returns no secret from scope file that does not contain it", () => {
    const projectDir = makeTempDir("settings-secret-scope-");
    const otherPath = join(projectDir, "other.json");
    const otherData = readSettingsFile(otherPath);
    assert.deepEqual(otherData, {});
    assert.equal(otherData!["coms_dir"], undefined);

    rmSync(projectDir, { recursive: true, force: true });
  });

  it("isSecretNoChange treats whitespace-only as no-change when scope has no value", () => {
    // When scope does NOT have the value, empty/whitespace = no change
    assert.equal(isSecretNoChange(undefined, false), true);
    assert.equal(isSecretNoChange("", false), true);
    assert.equal(isSecretNoChange(" ", false), true);
    assert.equal(isSecretNoChange("\t", false), true);
    assert.equal(isSecretNoChange(" \t\n ", false), true);
    assert.equal(isSecretNoChange(EMPTY_VALUE_SENTINEL, false), true);
    // Real input = change
    assert.equal(isSecretNoChange("real-token", false), false);
    assert.equal(isSecretNoChange(" token ", false), false);
  });

  it("isSecretNoChange allows all input when scope has existing value", () => {
    // When scope HAS the value, user is editing — even empty is a valid change (clear)
    assert.equal(isSecretNoChange(undefined, true), false);
    assert.equal(isSecretNoChange("", true), false);
    assert.equal(isSecretNoChange(" ", true), false);
    assert.equal(isSecretNoChange("new-token", true), false);
  });
});

// ── parseRawValue ───────────────────────────────────────────────────

describe("parseRawValue", () => {
  it("parses bool true", () => {
    assert.equal(parseRawValue("dco", "true", SETTINGS_KEYS.dco), true);
  });

  it("parses bool false", () => {
    assert.equal(parseRawValue("dco", "false", SETTINGS_KEYS.dco), false);
  });

  it("parses bool_enable", () => {
    assert.equal(parseRawValue("pidash_enable", "true", SETTINGS_KEYS.pidash_enable), true);
    assert.equal(parseRawValue("pidash_enable", "false", SETTINGS_KEYS.pidash_enable), false);
  });

  it("parses bool_or_string true/false", () => {
    assert.equal(parseRawValue("commit_trailer", "true", SETTINGS_KEYS.commit_trailer), true);
    assert.equal(parseRawValue("commit_trailer", "false", SETTINGS_KEYS.commit_trailer), false);
  });

  it("parses bool_or_string custom value", () => {
    assert.equal(parseRawValue("commit_trailer", "my-trailer", SETTINGS_KEYS.commit_trailer), "my-trailer");
  });

  it("parses int", () => {
    assert.equal(parseRawValue("review_loop_max_cycles", "5", SETTINGS_KEYS.review_loop_max_cycles), 5);
  });

  it("parses port", () => {
    assert.equal(parseRawValue("pidash_port", "8080", SETTINGS_KEYS.pidash_port), 8080);
  });

  it("parses number", () => {
    assert.equal(parseRawValue("dream_interval_hours", "4.5", SETTINGS_KEYS.dream_interval_hours), 4.5);
  });

  it("parses string", () => {
    assert.equal(parseRawValue("internal_operations_model", "gemini-2.0-flash", SETTINGS_KEYS.internal_operations_model), "gemini-2.0-flash");
  });

  // Qodo PR #950 R6: string_list parse/format coverage — JSON arrays,
  // hand-typed patterns, invalid entries, empty input, and the display path.
  it("parses string_list from a JSON array, dropping invalid entries", () => {
    const def = SETTINGS_KEYS.dangerous_command_allowlist;
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", '["a","b"]', def), ["a", "b"]);
    // Non-string and empty entries are dropped, order preserved
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", '["a", 42, null, "", "b"]', def), ["a", "b"]);
    // A JSON non-array falls through to the single-pattern path
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", '42', def), ["42"]);
  });

  it("parses string_list hand-typed single pattern and empty input", () => {
    const def = SETTINGS_KEYS.dangerous_command_allowlist;
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", 'sudo rm -rf build', def), ["sudo rm -rf build"]);
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", '  ', def), []);
  });

  it("parses empty string to empty", () => {
    assert.equal(parseRawValue("internal_operations_model", EMPTY_VALUE_SENTINEL, SETTINGS_KEYS.internal_operations_model), "");
  });

  it("round-trips bool values", () => {
    const def = SETTINGS_KEYS.dco;
    const formatted = formatValue("dco", true, def);
    assert.equal(parseRawValue("dco", formatted, def), true);
  });

  it("round-trips int values", () => {
    const def = SETTINGS_KEYS.review_loop_max_cycles;
    const formatted = formatValue("review_loop_max_cycles", 7, def);
    assert.equal(parseRawValue("review_loop_max_cycles", formatted, def), 7);
  });

  it("round-trips string values", () => {
    const def = SETTINGS_KEYS.internal_operations_model;
    const formatted = formatValue("internal_operations_model", "gemini-2.0-flash", def);
    assert.equal(parseRawValue("internal_operations_model", formatted, def), "gemini-2.0-flash");
  });

  it("round-trips empty string", () => {
    const def = SETTINGS_KEYS.internal_operations_model;
    const formatted = formatValue("internal_operations_model", "", def);
    assert.equal(parseRawValue("internal_operations_model", formatted, def), "");
  });

  it("returns undefined for empty int", () => {
    assert.equal(parseRawValue("review_loop_max_cycles", "", SETTINGS_KEYS.review_loop_max_cycles), undefined);
  });

  it("returns undefined for empty port", () => {
    assert.equal(parseRawValue("pidash_port", "", SETTINGS_KEYS.pidash_port), undefined);
  });
});

// ── CATEGORIES coverage ─────────────────────────────────────────────────────

describe("CATEGORIES coverage (drift detection against settings-keys.json)", () => {
  it("covers all settings keys", () => {
    const categorizedKeys = new Set(CATEGORIES.flatMap((c) => c.keys));
    for (const key of Object.keys(SETTINGS_KEYS)) {
      assert.ok(categorizedKeys.has(key), `settings key "${key}" is not in any category`);
    }
  });

  it("has no duplicate keys across categories", () => {
    const seen = new Set<string>();
    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        assert.ok(!seen.has(key), `key "${key}" appears in multiple categories`);
        seen.add(key);
      }
    }
  });

  it("only references valid settings keys", () => {
    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        assert.ok(key in SETTINGS_KEYS, `category "${category.label}" references unknown key "${key}"`);
      }
    }
  });

  it("detectSource returns valid source types for all keys", () => {
    const validSources = new Set(["P", "G", "E", "D"]);
    // With no files and no env, every key should return "D"
    for (const key of Object.keys(SETTINGS_KEYS)) {
      const tempDir2 = makeTempDir("settings-drift-");
      mkdirSync(join(tempDir2, ".git"), { recursive: true });
      mkdirSync(join(tempDir2, ".pi"), { recursive: true });
      const source = detectSource(key, SETTINGS_KEYS[key], tempDir2);
      assert.ok(validSources.has(source), `detectSource for "${key}" returned invalid source "${source}"`);
      rmSync(tempDir2, { recursive: true, force: true });
    }
  });
});

// ── readSettingsFile / writeSettingsFile ─────────────────────────────

describe("readSettingsFile / writeSettingsFile", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-tui-rw-");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads existing JSON file", () => {
    const filePath = join(tempDir, "settings.json");
    writeFileSync(filePath, JSON.stringify({ dco: true, pidash_port: 9999 }));
    const result = readSettingsFile(filePath);
    assert.deepEqual(result, { dco: true, pidash_port: 9999 });
  });

  it("returns empty object for non-existent file", () => {
    const result = readSettingsFile(join(tempDir, "nope.json"));
    assert.deepEqual(result, {});
  });

  it("returns null for invalid JSON", () => {
    const filePath = join(tempDir, "bad.json");
    writeFileSync(filePath, "not json at all");
    const result = readSettingsFile(filePath);
    assert.equal(result, null);
  });

  it("returns null for array JSON", () => {
    const filePath = join(tempDir, "array.json");
    writeFileSync(filePath, "[1,2,3]");
    const result = readSettingsFile(filePath);
    assert.equal(result, null);
  });

  it("writes JSON file with formatting", () => {
    const filePath = join(tempDir, "out.json");
    writeSettingsFile(filePath, { dco: true, pidash_port: 8080 });
    const content = readFileSync(filePath, "utf-8");
    assert.ok(content.includes('"dco": true'), "should contain formatted dco");
    assert.ok(content.includes('"pidash_port": 8080'), "should contain formatted port");
    assert.ok(content.endsWith("\n"), "should end with newline");
  });

  it("keeps the previous content in .bak.1 before every write", () => {
    const filePath = join(tempDir, "backed-up.json");
    writeSettingsFile(filePath, { dco: true });
    assert.equal(existsSync(`${filePath}.bak.1`), false, "no backup for a first-ever write");
    writeSettingsFile(filePath, { dco: false, pidash_port: 8081 });
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { dco: true }, "previous version kept");
    assert.deepEqual(JSON.parse(readFileSync(filePath, "utf-8")), { dco: false, pidash_port: 8081 });
  });

  it("rotates up to settings_backup_count versions, newest at .bak.1", () => {
    const filePath = join(tempDir, "rotated.json");
    for (const port of [1, 2, 3, 4, 5, 6]) {
      if (existsSync(filePath)) writeSettingsFile(filePath, { pidash_port: port });
      else {
        mkdirSync(tempDir, { recursive: true });
        writeFileSync(filePath, JSON.stringify({ pidash_port: 0 }));
        writeSettingsFile(filePath, { pidash_port: port });
      }
    }
    // default count is 5: .bak.1..bak.5 exist, .bak.6 does not, newest is the previous write
    for (const slot of [1, 2, 3, 4, 5]) {
      assert.ok(existsSync(`${filePath}.bak.${slot}`), `.bak.${slot} must exist`);
    }
    assert.equal(existsSync(`${filePath}.bak.6`), false, "oldest beyond the count is dropped");
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 5 });
  });

  it("refuses the write when the previous version cannot be backed up", () => {
    const filePath = join(tempDir, "no-backup.json");
    writeSettingsFile(filePath, { dco: true });
    // One slot, occupied by a directory: the old copy cannot be unlinked or replaced.
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "1";
    mkdirSync(`${filePath}.bak.1`, { recursive: true });
    try {
      assert.throws(() => writeSettingsFile(filePath, { dco: false }), /without a backup/);
      assert.deepEqual(JSON.parse(readFileSync(filePath, "utf-8")), { dco: true }, "file untouched");
    } finally {
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
  });

  it("snapshots once per settings-TUI visit, not once per changed value", () => {
    const filePath = join(tempDir, "one-per-visit.json");
    writeSettingsFile(filePath, { dco: true, pidash_port: 1 });

    beginSettingsEditSession();
    try {
      for (const port of [2, 3, 4, 5, 6]) writeSettingsFile(filePath, { dco: true, pidash_port: port }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession(); // promotes the visit snapshot into `.bak.1`
    }

    // Five changes inside one visit, but the backup is the state the user arrived with.
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { dco: true, pidash_port: 1 });
    assert.equal(existsSync(`${filePath}.bak.2`), false, "no per-change rotation inside a visit");

    // The next visit snapshots the new pre-visit state.
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { dco: false, pidash_port: 7 }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession();
    }
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { dco: true, pidash_port: 6 });
  });

  it("an external save during a visit cannot consume the visit snapshot", () => {
    // retention 1 is the tightest case: the external save rotates the chain, yet the visit's own
    // copy must still be the pre-visit state when the visit closes.
    const filePath = join(tempDir, "visit-vs-external.json");
    writeSettingsFile(filePath, { pidash_port: 1 }); // pre-visit state
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "1";
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true }); // TUI change
      writeSettingsFile(filePath, { pidash_port: 3 }); // browser/allowlist write, rotates the chain
    } finally {
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
      endSettingsEditSession(); // promotes the visit snapshot to .bak.1
    }
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 },
      "the state the user opened the TUI with survives an interleaved external save");
    assert.equal(existsSync(`${filePath}.bak.visit-${process.pid}`), false, "no leftover snapshot after the visit");
  });

  it("takes over a lock file that never got its owner", () => {
    const filePath = join(tempDir, "orphan-lock.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    // Crash mid-write: the lock file exists with no usable owner, and is older than the grace.
    writeFileSync(`${filePath}.bak.lock`, "");
    utimesSync(`${filePath}.bak.lock`, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
    const started = Date.now();
    writeSettingsFile(filePath, { pidash_port: 2 });
    assert.ok(Date.now() - started < 1_000, "an orphaned lock must not burn the whole retry budget");
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 },
      "the settings were saved despite the orphaned lock");
    assert.equal(existsSync(`${filePath}.bak.lock`), false);
  });

  it("gives a lock being acquired time to publish its owner", () => {
    // The window this protects: a live writer has created the lock and is writing its pid right
    // now. A young lock is therefore left alone; only one past the grace may be taken over.
    const filePath = join(tempDir, "acquiring-lock.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    writeFileSync(`${filePath}.bak.lock`, "");
    const started = Date.now();
    writeSettingsFile(filePath, { pidash_port: 2 });
    assert.ok(Date.now() - started >= 190, "the young lock was left alone for its grace period");
    assert.equal(existsSync(`${filePath}.bak.lock`), false, "and released once it aged out");
  });

  it("takes over a lock whose owner is gone", () => {
    const filePath = join(tempDir, "stale-lock.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    // A dead process left its lock behind (pid 999999 is not running).
    writeFileSync(`${filePath}.bak.lock`, "999999");
    writeSettingsFile(filePath, { pidash_port: 2 });
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 },
      "the stale lock was taken over and the backup written");
    assert.equal(existsSync(`${filePath}.bak.lock`), false, "lock released after the write");
  });

  it("refuses the save when the backup lock cannot be taken", () => {
    // Fail closed: mutating the chain without the lock can lose another process's restore point.
    const filePath = join(tempDir, "locked.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    // A live owner: this very process, so the lock is never stolen.
    writeFileSync(`${filePath}.bak.lock`, String(process.pid));
    try {
      assert.throws(() => writeSettingsFile(filePath, { pidash_port: 2 }), /without a backup/);
      assert.deepEqual(JSON.parse(readFileSync(filePath, "utf-8")), { pidash_port: 1 }, "file untouched");
    } finally {
      rmSync(`${filePath}.bak.lock`, { force: true });
    }
  });

  it("recovers a snapshot left by a crashed visit instead of overwriting it", () => {
    const filePath = join(tempDir, "crashed-visit.json");
    writeSettingsFile(filePath, { pidash_port: 1 }); // pre-crash state
    // A dead process left its visit snapshot behind (pid 999999 is not running).
    writeFileSync(`${filePath}.bak.visit-999999`, JSON.stringify({ pidash_port: 0 }));

    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true });
      // Its own snapshot exists under this process's pid, not the dead one's name.
      assert.ok(existsSync(`${filePath}.bak.visit-${process.pid}`), "visit uses its own slot");
    } finally {
      endSettingsEditSession();
    }

    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 },
      "this visit's snapshot is in the newest slot");
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.2`, "utf-8")), { pidash_port: 0 },
      "the crashed visit's snapshot was promoted, not overwritten");
    assert.equal(existsSync(`${filePath}.bak.visit-999999`), false, "stale snapshot consumed");
  });

  it("retries the visit backup after a failed rotation", () => {
    const filePath = join(tempDir, "retry-backup.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "1";
    beginSettingsEditSession();
    try {
      // A directory squatting on the snapshot path makes the first snapshot fail.
      mkdirSync(`${filePath}.bak.visit-${process.pid}`, { recursive: true });
      assert.throws(() => writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true }),
        /without a backup/);
      rmSync(`${filePath}.bak.visit-${process.pid}`, { recursive: true, force: true });
      // Not recorded on failure → the next write in the same visit tries again and succeeds.
      writeSettingsFile(filePath, { pidash_port: 3 }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession();
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
    // The refused write never reached the file, so the retried snapshot holds the state that
    // survived it — port 1 — and a copy now exists at all, which is the point.
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 });
  });

  it("enabling backups mid-visit still creates one", () => {
    const filePath = join(tempDir, "enable-mid-visit.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "0";
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true }); // retention 0: no copy
      process.env.PI_SETTINGS_BACKUP_COUNT = "3";
      writeSettingsFile(filePath, { pidash_port: 3 }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession();
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
    assert.ok(existsSync(`${filePath}.bak.1`), "backup created once retention is enabled");
  });

  it("a file created during a visit is not backed up from its first partial version", () => {
    const filePath = join(tempDir, "created-in-visit.json");
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 1 }, { dedupeBackup: true });
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true });
      assert.equal(existsSync(`${filePath}.bak.1`), false, "nothing existed before the visit");
    } finally {
      endSettingsEditSession();
    }
  });

  it("an external save during a visit keeps its own backup", () => {
    // A browser or allowlist write arrives while the overlay is open: it is a separate action and
    // must get its own restore point, not inherit the visit's dedupe.
    const filePath = join(tempDir, "external-during-visit.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 2 }, { dedupeBackup: true });
      writeSettingsFile(filePath, { pidash_port: 3 }); // external write, no dedupe
    } finally {
      endSettingsEditSession();
    }
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 },
      "the visit snapshot wins the newest slot when the visit closes");
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.2`, "utf-8")), { pidash_port: 2 },
      "the external save kept its own restore point one slot older");
  });

  it("lowering retention during a visit prunes the extra slots", () => {
    const filePath = join(tempDir, "shrink-in-visit.json");
    writeSettingsFile(filePath, { pidash_port: 0 });
    for (const port of [1, 2, 3]) {
      beginSettingsEditSession();
      try {
        writeSettingsFile(filePath, { pidash_port: port }, { dedupeBackup: true });
      } finally {
        endSettingsEditSession();
      }
    }
    assert.ok(existsSync(`${filePath}.bak.3`), "three visits → three backups");
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "1";
    beginSettingsEditSession();
    try {
      writeSettingsFile(filePath, { pidash_port: 9 }, { dedupeBackup: true });
      writeSettingsFile(filePath, { pidash_port: 10 }, { dedupeBackup: true });
    } finally {
      endSettingsEditSession(); // promotion uses the retention in force during the visit
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
    for (const slot of [2, 3]) {
      assert.equal(existsSync(`${filePath}.bak.${slot}`), false, `.bak.${slot} must be pruned mid-visit`);
    }
  });

  it("keeps per-write backups for writes outside a TUI visit", () => {
    const filePath = join(tempDir, "outside-visit.json");
    writeSettingsFile(filePath, { pidash_port: 1 });
    writeSettingsFile(filePath, { pidash_port: 2 });
    assert.deepEqual(JSON.parse(readFileSync(`${filePath}.bak.1`, "utf-8")), { pidash_port: 1 });
  });

  it("removes slots beyond the retention when the count drops", () => {
    const filePath = join(tempDir, "pruned.json");
    writeSettingsFile(filePath, { dco: true });
    for (const port of [1, 2, 3]) writeSettingsFile(filePath, { pidash_port: port });
    assert.ok(existsSync(`${filePath}.bak.3`), "three backups kept by default");
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "1";
    try {
      writeSettingsFile(filePath, { pidash_port: 99 });
      assert.ok(existsSync(`${filePath}.bak.1`));
      for (const slot of [2, 3]) {
        assert.equal(existsSync(`${filePath}.bak.${slot}`), false, `.bak.${slot} must be gone`);
      }
    } finally {
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
  });

  it("keeps no backups at all when retention is 0", () => {
    const filePath = join(tempDir, "no-backups.json");
    writeSettingsFile(filePath, { dco: true });
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    process.env.PI_SETTINGS_BACKUP_COUNT = "0";
    try {
      writeSettingsFile(filePath, { dco: false });
      writeSettingsFile(filePath, { dco: true });
      assert.equal(existsSync(`${filePath}.bak.1`), false, "0 disables backups");
    } finally {
      if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
      else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
    }
  });

  it("a symlinked parent cannot smuggle a real project into the test sandbox", () => {
    // The fixture's `.pi` points outside the OS temp tree; a LEXICAL check would accept it
    // while the write landed there. /var/tmp is outside tmpdir() and safe to link to.
    const outside = "/var/tmp";
    const target = join(outside, `pi-config-settings-guard-${process.pid}.json`);
    const fixture = join(tempDir, "linked-fixture");
    mkdirSync(fixture, { recursive: true });
    symlinkSync(outside, join(fixture, ".pi"));
    const saved = process.env.NODE_TEST_CONTEXT;
    process.env.NODE_TEST_CONTEXT = "1";
    try {
      assert.throws(
        () => writeSettingsFile(join(fixture, ".pi", `pi-config-settings-guard-${process.pid}.json`), { dco: true }),
        /refused to write settings outside the temp tree/,
      );
      assert.equal(existsSync(target), false, "nothing written through the link");
    } finally {
      if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = saved;
    }
  });

  it("an invalid retention value falls back to the default instead of erasing backups", () => {
    const filePath = join(tempDir, "invalid-retention.json");
    writeSettingsFile(filePath, { dco: true });
    writeSettingsFile(filePath, { dco: false });
    assert.ok(existsSync(`${filePath}.bak.1`), "a backup exists before the bad value");
    const saved = process.env.PI_SETTINGS_BACKUP_COUNT;
    for (const bad of ["-1", "999", "2.5", "abc"]) {
      process.env.PI_SETTINGS_BACKUP_COUNT = bad;
      try {
        writeSettingsFile(filePath, { dco: true, pidash_port: 7 });
        assert.ok(existsSync(`${filePath}.bak.1`), `backup survives invalid value ${bad}`);
      } finally {
        if (saved === undefined) delete process.env.PI_SETTINGS_BACKUP_COUNT;
        else process.env.PI_SETTINGS_BACKUP_COUNT = saved;
      }
    }
  });

  it("refuses to overwrite an unparseable settings file and leaves it untouched", () => {
    const filePath = join(tempDir, "corrupt.json");
    const corrupt = '{ "dco": tru';
    writeFileSync(filePath, corrupt);
    assert.throws(() => writeSettingsFile(filePath, { dco: true }), /unparseable settings file/);
    assert.equal(readFileSync(filePath, "utf-8"), corrupt, "bytes are exactly as they were");
    assert.equal(existsSync(`${filePath}.bak`), false, "nothing was backed up over it either");
  });

  it("creates parent directories", () => {
    const filePath = join(tempDir, "sub", "dir", "settings.json");
    writeSettingsFile(filePath, { use_worktrees: true });
    const result = readSettingsFile(filePath);
    assert.deepEqual(result, { use_worktrees: true });
  });

  it("round-trips data correctly", () => {
    const filePath = join(tempDir, "roundtrip.json");
    const data = {
      dco: true,
      commit_trailer: "my-trailer",
      pidash_port: 9999,
      dangerous_command_allowlist: ["git status"],
      dream_interval_hours: 4.5,
    };
    writeSettingsFile(filePath, data);
    const result = readSettingsFile(filePath);
    assert.deepEqual(result, data);
  });

  it("writes data to the settings file", () => {
    const settingsPath = join(tempDir, "pi-config-settings.json");
    writeFileSync(settingsPath, '{"dco": true}');
    writeSettingsFile(settingsPath, { dco: true, use_worktrees: true });
    const content = readFileSync(settingsPath, "utf-8");
    assert.ok(content.includes('"use_worktrees": true'), "should have new data");
    assert.ok(content.includes('"dco": true'), "should preserve existing keys");
  });

  it("writes plain JSON even when the source file carried comments (per spec)", () => {
    const settingsPath = join(tempDir, "pi-config-settings-comments.json");
    writeFileSync(settingsPath, '// user comments\n{"dco": true}');
    writeSettingsFile(settingsPath, { dco: true });
    const content = readFileSync(settingsPath, "utf-8");
    assert.ok(!content.includes("// user comments"), "comments should be stripped");
  });

  it("throws on write to read-only path", () => {
    // writeSettingsFile wraps writeFileSync+renameSync in try/catch and re-throws
    // The callers (saveChange/deleteFromScope) catch this and return false
    // Use /proc as a path that exists but is not writable
    assert.throws(() => {
      writeSettingsFile("/proc/settings-tui-test.json", { dco: true });
    });
  });
});

// ── getFilePathForScope ─────────────────────────────────────────────

describe("getFilePathForScope", () => {
  let tempDir: string;
  let globalDir: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-tui-scope-");
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-tui-scope-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("returns project path for project scope", () => {
    const result = getFilePathForScope("project", tempDir);
    assert.ok(result.includes(".pi"), "should include .pi directory");
    assert.ok(result.includes("pi-config-settings"), "should include settings filename");
  });

  it("returns global path for global scope", () => {
    const result = getFilePathForScope("global", tempDir);
    assert.ok(result.includes("pi-config-settings"), "should include settings filename");
  });
});

// ── buildSettingItems coverage (indirect — via helpers it composes) ──

describe("buildSettingItems integration", () => {
  it("every CATEGORIES key has a matching SETTINGS_KEYS entry with valid type", () => {
    const validTypes = new Set(["bool", "bool_enable", "bool_or_string", "string", "int", "port", "number", "agent_overrides", "string_list", "tool_permissions"]);
    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        const def = SETTINGS_KEYS[key];
        assert.ok(def, `key "${key}" in category "${category.label}" not found in SETTINGS_KEYS`);
        assert.ok(validTypes.has(def.type), `key "${key}" has unknown type "${def.type}"`);
      }
    }
  });

  it("bool keys have no min/max", () => {
    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        const def = SETTINGS_KEYS[key];
        if (def.type === "bool" || def.type === "bool_enable") {
          assert.equal(def.min, undefined, `bool key "${key}" should not have min`);
          assert.equal(def.max, undefined, `bool key "${key}" should not have max`);
        }
      }
    }
  });

  it("int/port keys have valid min/max constraints", () => {
    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        const def = SETTINGS_KEYS[key];
        if (def.type === "int" || def.type === "port") {
          if (def.min !== undefined && def.max !== undefined) {
            assert.ok(def.min <= def.max, `key "${key}": min (${def.min}) > max (${def.max})`);
          }
        }
      }
    }
  });

  it("formatValue round-trips with parseRawValue for every type", () => {
    const testValues: Record<string, unknown> = {
      bool: true,
      bool_enable: false,
      bool_or_string: "custom-trailer",
      string: "test-value",
      int: 5,
      port: 8080,
      number: 3.5,
      agent_overrides: { worker: { provider: "litellm" } },
    };

    const SECRET_PATTERNS = /token|secret|password|auth/i;

    for (const category of CATEGORIES) {
      for (const key of category.keys) {
        const def = SETTINGS_KEYS[key];
        let testVal = testValues[def.type];
        // Secret strings are masked by formatValue — skip round-trip
        if (testVal === undefined || def.type === "agent_overrides" || SECRET_PATTERNS.test(key)) continue;
        if (def.type === "string" && def.enum && def.enum.length > 0) {
          testVal = def.enum[0];
        } else if (key === "advisor_model") {
          testVal = "google/gemini-2.5-flash";
        } else if (key === "coms_peer_sandbox_memory") {
          testVal = "8g";
        } else if (key === "pidash_bind" || key === "pidiff_bind" || key === "statuspage_bind") {
          testVal = "0.0.0.0";
        } else if (def.type === "int") {
          const min = def.min ?? 1;
          const max = def.max ?? min + 10;
          testVal = Math.min(max, Math.max(min, 5));
        }

        const formatted = formatValue(key, testVal, def);
        const parsed = parseRawValue(key, formatted, def);

        assert.equal(parsed, testVal, `round-trip failed for ${key} (${def.type})`);
      }
    }
  });
});

// ── registerSettingsTui guard ────────────────────────────────────────

describe("registerSettingsTuiCommand", () => {
  it("registers pi-config-settings command when PI_SUBAGENT_CHILD is unset", () => {
    const original = process.env.PI_SUBAGENT_CHILD;
    try {
      delete process.env.PI_SUBAGENT_CHILD;

      const registered: Array<{ name: string; description: string }> = [];
      const mockPi = {
        registerCommand: (name: string, opts: { description: string; handler: any }) => {
          registered.push({ name, description: opts.description });
        },
      };
      const mockHandler = async () => {};

      registerSettingsTuiCommand(mockPi, mockHandler);

      assert.equal(registered.length, 1, "should register one command");
      assert.equal(registered[0].name, "pi-config-settings");
      assert.equal(registered[0].description, "Interactive settings editor for pi-config");
    } finally {
      if (original !== undefined) process.env.PI_SUBAGENT_CHILD = original;
      else delete process.env.PI_SUBAGENT_CHILD;
    }
  });

  it("skips registration when PI_SUBAGENT_CHILD=1", () => {
    const original = process.env.PI_SUBAGENT_CHILD;
    try {
      process.env.PI_SUBAGENT_CHILD = "1";

      const registered: string[] = [];
      const mockPi = {
        registerCommand: (name: string) => { registered.push(name); },
      };
      const mockHandler = async () => {};

      registerSettingsTuiCommand(mockPi as any, mockHandler);

      assert.equal(registered.length, 0, "should not register when PI_SUBAGENT_CHILD=1");
    } finally {
      if (original !== undefined) process.env.PI_SUBAGENT_CHILD = original;
      else delete process.env.PI_SUBAGENT_CHILD;
    }
  });

  it("allows registration when PI_SUBAGENT_CHILD=0", () => {
    const original = process.env.PI_SUBAGENT_CHILD;
    try {
      process.env.PI_SUBAGENT_CHILD = "0";

      const registered: string[] = [];
      const mockPi = {
        registerCommand: (name: string) => { registered.push(name); },
      };
      const mockHandler = async () => {};

      registerSettingsTuiCommand(mockPi as any, mockHandler);

      assert.equal(registered.length, 1, "should register when PI_SUBAGENT_CHILD=0");
      assert.equal(registered[0], "pi-config-settings");
    } finally {
      if (original !== undefined) process.env.PI_SUBAGENT_CHILD = original;
      else delete process.env.PI_SUBAGENT_CHILD;
    }
  });
});

// ── resolveSecretPrefill (secret scope composition) ────────────────

describe("resolveSecretPrefill", () => {
  let tempDir: string;
  let globalDir: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-secret-prefill-");
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-secret-prefill-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("returns scope value but empty prefill when secret exists in project scope", () => {
    // test-isolation-ok: pure resolveSecretPrefill unit test using coms_dir as a synthetic key name (never invokes COMS)
    writeFileSync(join(tempDir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: "project-token" }));
    const result = resolveSecretPrefill("coms_dir", "project", tempDir);
    assert.equal(result.scopeValue, "project-token");
    assert.equal(result.prefill, "", "prefill must be empty to avoid exposing secret on screen");
    assert.ok(result.hint.length > 0, "hint should be non-empty");
  });

  it("returns null scope value when secret not in project scope", () => {
    const result = resolveSecretPrefill("coms_dir", "project", tempDir);
    assert.equal(result.scopeValue, null);
    assert.equal(result.prefill, "");
    assert.ok(result.hint.length > 0, "hint should be non-empty");
  });

  it("does not leak global secret into project scope prefill", () => {
    // Secret set in global, NOT in project
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_dir: "global-token" }));
    const result = resolveSecretPrefill("coms_dir", "project", tempDir);
    assert.equal(result.scopeValue, null, "should not see global token in project scope");
    assert.equal(result.prefill, "");
  });

  it("returns global scope value but empty prefill when editing global scope", () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_dir: "global-token" }));
    const result = resolveSecretPrefill("coms_dir", "global", tempDir);
    assert.equal(result.scopeValue, "global-token");
    assert.equal(result.prefill, "", "prefill must be empty to avoid exposing secret on screen");
  });

  it("end-to-end: secret not in scope + empty submit = no change", () => {
    // Compose resolveSecretPrefill + isSecretNoChange like buildSettingItems does
    const info = resolveSecretPrefill("coms_dir", "project", tempDir);
    assert.equal(info.scopeValue, null);
    // Empty submit should be treated as no-change
    assert.equal(isSecretNoChange("", info.scopeValue !== null), true);
    assert.equal(isSecretNoChange(undefined, info.scopeValue !== null), true);
    assert.equal(isSecretNoChange(EMPTY_VALUE_SENTINEL, info.scopeValue !== null), true);
    // Real input should be a change
    assert.equal(isSecretNoChange("new-token", info.scopeValue !== null), false);
  });

  it("end-to-end: secret in scope + empty submit = allowed change", () => {
    // test-isolation-ok: pure resolveSecretPrefill unit test using coms_dir as a synthetic key name (never invokes COMS)
    writeFileSync(join(tempDir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: "existing" }));
    const info = resolveSecretPrefill("coms_dir", "project", tempDir);
    assert.equal(info.scopeValue, "existing");
    // Empty submit when scope HAS value = user wants to clear
    assert.equal(isSecretNoChange("", info.scopeValue !== null), false);
    assert.equal(isSecretNoChange(undefined, info.scopeValue !== null), false);
  });
});

// ── sourceGlyph ───────────────────────────────────────────────────────

describe("sourceGlyph", () => {
  const mockTheme = {
    fg: (color: string, text: string) => `[${color}:${text}]`,
  };

  it("returns themed P for project source", () => {
    assert.equal(sourceGlyph("P", mockTheme), "[success:P]");
  });

  it("returns themed G for global source", () => {
    assert.equal(sourceGlyph("G", mockTheme), "[accent:G]");
  });

  it("returns themed E for env source", () => {
    assert.equal(sourceGlyph("E", mockTheme), "[warning:E]");
  });

  it("returns themed D for default source", () => {
    assert.equal(sourceGlyph("D", mockTheme), "[dim:D]");
  });

  it("returns themed ? for unknown source", () => {
    assert.equal(sourceGlyph("X", mockTheme), "[dim:?]");
  });
});

// ── filterModelsByProvider ──────────────────────────────────────────

describe("filterModelsByProvider", () => {
  it("returns all models when no provider specified", () => {
    const models = [
      { value: "model-a", label: "model-a", description: "provider-1" },
      { value: "model-b", label: "model-b", description: "provider-2" },
    ];
    const result = filterModelsByProvider(models);
    assert.equal(result.length, 2);
  });

  it("returns all models when provider is empty string", () => {
    const models = [
      { value: "model-a", label: "model-a", description: "provider-1" },
    ];
    const result = filterModelsByProvider(models, "");
    assert.equal(result.length, 1);
  });

  it("filters models by provider", () => {
    const models = [
      { value: "model-a", label: "model-a", description: "provider-1" },
      { value: "model-b", label: "model-b", description: "provider-2" },
      { value: "model-c", label: "model-c", description: "provider-1" },
    ];
    const result = filterModelsByProvider(models, "provider-1");
    assert.equal(result.length, 2);
    assert.ok(result.every((m) => m.description === "provider-1"));
  });

  it("returns empty array when no models match provider", () => {
    const models = [
      { value: "model-a", label: "model-a", description: "provider-1" },
    ];
    const result = filterModelsByProvider(models, "unknown");
    assert.equal(result.length, 0);
  });
});

// ── resolveModelPickerProvider ──────────────────────────────────

describe("resolveModelPickerProvider", () => {
  it("uses agent_provider for agent_model", () => {
    assert.equal(
      resolveModelPickerProvider("agent_model", { agent_provider: "anthropic" }),
      "anthropic",
    );
  });

  it("uses internal_operations_provider for internal_operations_model", () => {
    assert.equal(
      resolveModelPickerProvider("internal_operations_model", {
        internal_operations_provider: "google",
      }),
      "google",
    );
  });

  it("returns undefined when paired provider is empty", () => {
    assert.equal(resolveModelPickerProvider("agent_model", { agent_provider: "" }), undefined);
    assert.equal(resolveModelPickerProvider("agent_model", { agent_provider: "  " }), undefined);
    assert.equal(resolveModelPickerProvider("agent_model", {}), undefined);
    assert.equal(
      resolveModelPickerProvider("internal_operations_model", {
        internal_operations_provider: "",
      }),
      undefined,
    );
  });

  it("returns undefined for unknown keys", () => {
    assert.equal(resolveModelPickerProvider("agent_provider"), undefined);
  });
});

// ── resolveModelPickerItems ─────────────────────────────────────

describe("resolveModelPickerItems", () => {
  const models = [
    { value: "gemini-2.0-flash", label: "gemini-2.0-flash", description: "google" },
    { value: "gpt-4o", label: "gpt-4o", description: "openai" },
    { value: "gemini-2.5-pro", label: "gemini-2.5-pro", description: "google" },
  ];

  it("agent_model falls back to all models when filter is empty", () => {
    const result = resolveModelPickerItems("agent_model", models, "missing-provider");
    assert.equal(result.length, 3);
  });

  it("agent_model returns filtered models when provider matches", () => {
    const result = resolveModelPickerItems("agent_model", models, "openai");
    assert.equal(result.length, 1);
    assert.equal(result[0].value, "gpt-4o");
  });

  it("internal_operations_model falls back to all when filter empty", () => {
    const result = resolveModelPickerItems("internal_operations_model", models, "nope");
    assert.equal(result.length, 3);
  });
});

// ── resolveModelKeySubmenu (buildCategoryItems wiring helper) ────────

describe("resolveModelKeySubmenu wiring", () => {
  /** Same shape getProviderModelInfo produces from a ModelRegistry. */
  const registryModels = [
    { value: "gemini-2.0-flash", label: "gemini-2.0-flash", description: "google" },
    { value: "gpt-4o", label: "gpt-4o", description: "openai" },
    { value: "gemini-2.5-pro", label: "gemini-2.5-pro", description: "google" },
  ];

  it("agent_model re-resolves paired provider at call time (no stale closure)", () => {
    const withOpenai = resolveModelKeySubmenu("agent_model", registryModels, {
      agent_provider: "openai",
    });
    assert.equal(withOpenai.mode, "picker");
    if (withOpenai.mode === "picker") {
      assert.equal(withOpenai.models.length, 1);
      assert.equal(withOpenai.models[0].value, "gpt-4o");
    }

    const withGoogle = resolveModelKeySubmenu("agent_model", registryModels, {
      agent_provider: "google",
    });
    assert.equal(withGoogle.mode, "picker");
    if (withGoogle.mode === "picker") {
      assert.equal(withGoogle.models.length, 2);
      assert.ok(withGoogle.models.every((m) => m.description === "google"));
    }
  });
});

// ── Tab-switch guard inputs (Qodo PR #950 R7) ──────────────────────

describe("getSettingsListState (overlay Tab-guard inputs)", () => {
  const ENTER = "\r";

  it("reports hasActiveSubmenu=true while a submenu is open, false after it closes", () => {
    // A string_list item whose submenu factory creates a real StringListSubmenu
    const items: any[] = [
      {
        id: "dangerous_command_allowlist",
        label: "dangerous_command_allowlist",
        type: "string_list",
        submenu: (_current: string, done: (val?: string) => void) =>
          new StringListSubmenu("t", ["a"], {} as any, done),
      },
    ];
    const list = new SettingsList(items as any, 20, {} as any, () => {}, () => {});
    assert.equal(getSettingsListState(list).hasActiveSubmenu, false, "no submenu initially");
    list.handleInput(ENTER); // open the item's submenu
    assert.equal(getSettingsListState(list).hasActiveSubmenu, true, "submenu open — Tab/category switching must be suppressed");
    list.handleInput("\x1b"); // Esc closes the submenu
    assert.equal(getSettingsListState(list).hasActiveSubmenu, false, "submenu closed — switching is safe again");
  });
});

// ── StringListSubmenu behavior (Qodo PR #950 R3) ───────────────────

describe("StringListSubmenu behavior", () => {
  const ENTER = "\r";
  const ESC = "\x1b";
  const UP = "\x1b[A";
  const DOWN = "\x1b[B";
  // Identity theme — the component only styles text through it
  const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s, dim: (s: string) => s };

  const render = (c: { render(w: number): readonly string[] }): string => c.render(80).join("\n");

  it("renders entries, the add row, and navigation help", () => {
    const c = new StringListSubmenu("test — patterns", ["sudo zsh", "nohup *"], theme, () => {});
    const out = render(c);
    assert.match(out, /sudo zsh/);
    assert.match(out, /nohup \*/);
    assert.match(out, /＋ add pattern/);
    assert.match(out, /Enter edit\/add/);
  });

  it("Esc with no edits submits nothing (done gets undefined)", () => {
    let submitted: string | undefined = "SENTINEL";
    const c = new StringListSubmenu("t", ["a"], theme, (v) => { submitted = v; });
    c.handleInput(ESC);
    assert.equal(submitted, undefined);
  });

  it("add → type → Enter adds the entry; Esc then submits the dirty list as JSON", () => {
    let submitted: string | undefined;
    const c = new StringListSubmenu("t", ["a"], theme, (v) => { submitted = v; });
    // move to the add row and open it
    c.handleInput(DOWN);
    c.handleInput(ENTER);
    for (const ch of "sudo ksh") c.handleInput(ch);
    c.handleInput(ENTER); // save entry, back to list
    c.handleInput(ESC); // commit
    assert.deepEqual(JSON.parse(submitted!), ["a", "sudo ksh"]);
  });

  it("an empty add is ignored — Esc stays clean", () => {
    let submitted: string | undefined = "SENTINEL";
    const c = new StringListSubmenu("t", ["a"], theme, (v) => { submitted = v; });
    c.handleInput(DOWN);
    c.handleInput(ENTER);
    c.handleInput(ENTER); // empty value → no add
    c.handleInput(ESC);
    assert.equal(submitted, undefined, "no edits → no commit");
  });

  it("'d' deletes the selected entry and only a dirty list commits", () => {
    let submitted: string | undefined;
    const c = new StringListSubmenu("t", ["a", "b"], theme, (v) => { submitted = v; });
    c.handleInput("d");
    c.handleInput(ESC);
    assert.deepEqual(JSON.parse(submitted!), ["b"]);
  });

  it("editing an existing entry replaces it in place", () => {
    let submitted: string | undefined;
    const c = new StringListSubmenu("t", ["a", "b"], theme, (v) => { submitted = v; });
    c.handleInput(DOWN); // select "b"
    c.handleInput(ENTER); // edit — Input prefills "b" with the cursor at position 0
    for (const ch of "b2") c.handleInput(ch); // typed text inserts BEFORE the prefill
    c.handleInput(ENTER);
    c.handleInput(ESC);
    assert.deepEqual(JSON.parse(submitted!), ["a", "b2b"]);
  });

  it("Esc inside the editor cancels back to the list without marking dirty", () => {
    let submitted: string | undefined = "SENTINEL";
    const c = new StringListSubmenu("t", ["a"], theme, (v) => { submitted = v; });
    c.handleInput(DOWN);
    c.handleInput(ENTER);
    for (const ch of "x") c.handleInput(ch);
    c.handleInput(ESC); // cancel edit
    c.handleInput(ESC); // close — still clean
    assert.equal(submitted, undefined);
  });

  it("UP wraps around from the first row to the add row", () => {
    const c = new StringListSubmenu("t", ["a"], theme, () => {});
    c.handleInput(UP); // wraps to add row
    const out = render(c);
    assert.match(out, /❯ ＋ add pattern/);
  });
});

// ── Snapshot & lazy metadata loading (#1267) ────────────────────────

describe("settings-tui snapshot & lazy metadata (#1267)", () => {
  const stubTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;

  let tmpDir: string;
  let globalTmp: string;

  beforeEach(() => {
    clearSettingsCache();
    tmpDir = makeTempDir("settings-snap-");
    globalTmp = makeTempDir("settings-snap-global-");
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(globalTmp, { recursive: true, force: true });
  });

  it("detectSource classifies keys from a preloaded snapshot without re-reading disk", () => {
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf-8");
    writeFileSync(join(globalTmp, "pi-config-settings.json"), JSON.stringify({ pidash_enable: false }), "utf-8");

    const snapshot = loadSettingsSourceSnapshot(tmpDir);
    rmSync(join(tmpDir, ".pi", "pi-config-settings.json"));
    rmSync(join(globalTmp, "pi-config-settings.json"));

    assert.equal(detectSource("dco", SETTINGS_KEYS.dco, tmpDir, snapshot), "P");
    assert.equal(detectSource("pidash_enable", SETTINGS_KEYS.pidash_enable, tmpDir, snapshot), "G");
    assert.equal(detectSource("comment_signature", SETTINGS_KEYS.comment_signature, tmpDir, snapshot), "D");
  });

  it("buildCategoryItems skips provider/agent metadata callbacks on unrelated tabs", () => {
    const unrelatedIdx = CATEGORIES.findIndex((c) => !c.keys.some((k) =>
      k === "agent_provider" || k === "internal_operations_provider" ||
      k === "agent_model" || k === "internal_operations_model" ||
      k === "advisor_model" || SETTINGS_KEYS[k]?.type === "agent_overrides"
    ));
    assert.ok(unrelatedIdx >= 0, "expected a category without provider/model/agent_overrides keys");

    let metadataInvoked = false;
    const items = buildCategoryItems(unrelatedIdx, tmpDir, "project", stubTheme, undefined, {
      getProviderModelInfo: () => { metadataInvoked = true; return { providers: [], models: [] }; },
      getAvailableAgents: () => { metadataInvoked = true; return []; },
    });
    assert.ok(items.length > 0);
    assert.equal(metadataInvoked, false);
  });

  it("buildCategoryItems populates agent_overrides submenu from lazy agent callback on the Subagent tab", () => {
    const subagentIdx = CATEGORIES.findIndex((c) => c.keys.some((k) => SETTINGS_KEYS[k]?.type === "agent_overrides"));
    assert.ok(subagentIdx >= 0, "expected a category with agent_overrides");

    const items = buildCategoryItems(subagentIdx, tmpDir, "project", stubTheme, undefined, {
      getProviderModelInfo: () => ({
        providers: [{ value: "google", label: "google" }],
        models: [{ value: "gemini-2.5-pro", label: "gemini-2.5-pro", description: "google" }],
      }),
      getAvailableAgents: () => ["custom-lazy-agent"],
    });
    const overridesItem = items.find((i) => i.id === "agent_overrides");
    assert.ok(overridesItem?.submenu, "agent_overrides should attach a submenu");
    const submenu = overridesItem.submenu!("", () => {});
    assert.match(submenu.render(100).join("\n"), /custom-lazy-agent/);
  });

  it("buildCategoryItems reflects newly added registry models on subsequent rebuilds", () => {
    const subagentIdx = CATEGORIES.findIndex((c) => c.keys.includes("agent_provider"));
    assert.ok(subagentIdx >= 0);

    let models: Array<{ id: string; provider: string }> = [];
    const dynamicRegistry = { getAvailable: () => models } as any;

    const first = buildCategoryItems(subagentIdx, tmpDir, "project", stubTheme, dynamicRegistry);
    const firstProviderItem = first.find((i) => i.id === "agent_provider");
    assert.ok(firstProviderItem?.submenu);
    const firstSub = firstProviderItem.submenu!("", () => {});
    assert.ok(firstSub instanceof InputSubmenu, "empty registry should fall back to free-text InputSubmenu");

    models = [{ id: "gemini-2.5-pro", provider: "google" }];
    const second = buildCategoryItems(subagentIdx, tmpDir, "project", stubTheme, dynamicRegistry);
    const secondProviderItem = second.find((i) => i.id === "agent_provider");
    assert.ok(secondProviderItem?.submenu);
    const secondSub = secondProviderItem.submenu!("", () => {});
    assert.ok(secondSub instanceof PickerSubmenu, "populated registry should attach PickerSubmenu on rebuild");
  });

  it("buildSettingItems queries modelRegistry.getAvailable once across all categories", () => {
    let getAvailableCalls = 0;
    const fakeRegistry = {
      getAvailable: () => {
        getAvailableCalls++;
        return [{ id: "gemini-2.5-pro", provider: "google" }];
      },
    } as any;

    buildSettingItems(tmpDir, "project", stubTheme, fakeRegistry);
    assert.equal(getAvailableCalls, 1);
  });

  it("declares dream_auto_enable under Memory group with default true (#1392)", () => {
    const def = SETTINGS_KEYS.dream_auto_enable;
    assert.ok(def);
    assert.equal(def.type, "bool");
    assert.equal(def.default, true);
    assert.equal(def.env, "PI_DREAM_AUTO_ENABLE");
    assert.equal(def.group, "Memory");
    const memCat = CATEGORIES.find((c) => c.label === "Memory");
    assert.ok(memCat?.keys.includes("dream_auto_enable"));
  });

  it("reports changed=false when deleting an unset setting from scope", () => {
    const cwd = makeTempDir("settings-delete-noop-");
    const res = updateSetting(cwd, "project", "dream_auto_enable", undefined);
    assert.equal(res.ok, true);
    assert.equal(res.ok ? res.changed : undefined, false);
  });

  it("reports changed=true when deleting an existing setting from scope", () => {
    const cwd = makeTempDir("settings-delete-hit-");
    updateSetting(cwd, "project", "dream_auto_enable", false);
    const res = updateSetting(cwd, "project", "dream_auto_enable", undefined);
    assert.equal(res.ok, true);
    assert.equal(res.ok ? res.changed : undefined, true);
  });

  it("skips orchestrator:settings-changed emit when deleting an unset setting in the overlay", async () => {
    const cwd = makeTempDir("settings-overlay-del-noop-");
    const emitted: unknown[] = [];
    const commands = new Map<string, any>();
    const fakePi: any = {
      registerCommand: (name: string, opts: any) => commands.set(name, opts),
      events: { emit: (ch: string, data: unknown) => { if (ch === "orchestrator:settings-changed") emitted.push(data); } },
    };
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      const { initTheme } = await import("@earendil-works/pi-coding-agent");
      initTheme();
      const { registerSettingsTui } = await import("../../../extensions/orchestrator/settings-tui.js");
      registerSettingsTui(fakePi);
      const handler = commands.get("pi-config-settings")?.handler;
      assert.ok(handler);
      const notifications: string[] = [];
      await handler("", {
        hasUI: true,
        mode: "tui",
        cwd,
        ui: {
          notify: (msg: string) => notifications.push(msg),
          custom: async (factory: any) =>
            await new Promise((resolve) => {
              const fakeTui = { terminal: { rows: 30 }, requestRender: () => {} };
              const comp = factory(fakeTui, stubTheme, {}, (v: any) => resolve(v));
              comp.handleInput("\x1b[3~"); // Delete on first unset setting
              resolve(undefined);
            }),
        },
      });
      assert.equal(emitted.length, 0, "deleting an unset setting must not emit settings-changed");
      assert.ok(notifications.some((m) => m.includes("is not set in project scope")));
    } finally {
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
    }
  });
});

// ── global_only UX on Project tab (#1491) ──────────────────────────

describe("global_only settings UX in TUI (#1491)", () => {
  const ENTER = "\r";
  const TAB = "\t";
  const DOWN = "\x1b[B";
  const DEL = "\x1b[3~";
  const recordingTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => text,
  } as any;

  let projectDir: string;
  let globalDir: string;

  function makeFakeTui(rows = 30) {
    return {
      terminal: { rows },
      requestRender: () => {},
    } as any;
  }

  function stripAnsi(s: string): string {
    return s.replace(/\x1b\[[0-9;]*m/g, "");
  }

  beforeEach(async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    projectDir = makeTempDir("settings-1491-proj-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-1491-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("dims global_only label with indicator on project scope", () => {
    const comsIdx = CATEGORIES.findIndex((c) => c.keys.includes("coms_peer_sandbox"));
    assert.ok(comsIdx >= 0);
    const items = buildCategoryItems(comsIdx, projectDir, "project", recordingTheme);
    const row = items.find((i) => i.id === "coms_peer_sandbox")!;
    assert.equal(row.label, "<dim>D coms_peer_sandbox (global-only)</dim>");
  });

  it("dims global_only currentValue on project scope", () => {
    const comsIdx = CATEGORIES.findIndex((c) => c.keys.includes("coms_peer_sandbox"));
    const items = buildCategoryItems(comsIdx, projectDir, "project", recordingTheme);
    const row = items.find((i) => i.id === "coms_peer_sandbox")!;
    assert.equal(row.currentValue, "<dim>off</dim>");
  });

  it("renders global_only row normally on global scope", () => {
    const comsIdx = CATEGORIES.findIndex((c) => c.keys.includes("coms_peer_sandbox"));
    const items = buildCategoryItems(comsIdx, projectDir, "global", recordingTheme);
    const row = items.find((i) => i.id === "coms_peer_sandbox")!;
    assert.equal(row.label, "<dim>D</dim> coms_peer_sandbox");
    assert.equal(row.currentValue, "off");
  });

  it("surfaces inline warning inside SettingsOverlay when activating global_only key on project scope", () => {
    const notifications: string[] = [];
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "project",
      () => {},
      (msg) => notifications.push(msg),
    );
    for (const ch of "coms_peer_sandbox_cpus") overlay.handleInput(ch);
    overlay.handleInput(ENTER);

    const rendered = stripAnsi(overlay.render(120).join("\n"));
    assert.match(rendered, /<warning>⚠ coms_peer_sandbox_cpus is global-only — press Tab to switch to Global scope<\/warning>/);
    assert.equal(notifications.length, 0);
  });

  it("blocks opening global_only submenu with inline warning on project scope", () => {
    const notifications: string[] = [];
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "project",
      () => {},
      (msg) => notifications.push(msg),
    );
    for (const ch of "coms_peer_sandbox_memory") overlay.handleInput(ch);
    overlay.handleInput(ENTER);

    const rendered = stripAnsi(overlay.render(120).join("\n"));
    assert.match(rendered, /coms_peer_sandbox_memory is global-only — press Tab to switch to Global scope/);
    assert.doesNotMatch(rendered, /Editing \(Project\)/);
    assert.equal(notifications.length, 0);
  });

  it("clears inline global_only warning on arrow navigation", () => {
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "project",
      () => {},
      () => {},
    );
    for (const ch of "coms_peer_sandbox") overlay.handleInput(ch);
    overlay.handleInput(ENTER);
    assert.match(stripAnsi(overlay.render(120).join("\n")), /is global-only — press Tab to switch to Global scope/);

    overlay.handleInput(DOWN);
    assert.doesNotMatch(stripAnsi(overlay.render(120).join("\n")), /is global-only — press Tab to switch to Global scope/);
  });

  it("clears inline global_only warning on Tab scope switch", () => {
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "project",
      () => {},
      () => {},
    );
    for (const ch of "coms_peer_sandbox_cpus") overlay.handleInput(ch);
    overlay.handleInput(ENTER);
    assert.match(stripAnsi(overlay.render(120).join("\n")), /is global-only — press Tab to switch to Global scope/);

    overlay.handleInput(TAB);
    const afterTab = stripAnsi(overlay.render(120).join("\n"));
    assert.match(afterTab, /\[Global\]/);
    assert.doesNotMatch(afterTab, /is global-only — press Tab to switch to Global scope/);
    assert.doesNotMatch(afterTab, /\(global-only\)/);
  });

  it("surfaces inline warning when pressing Delete on global_only key in project scope", () => {
    const notifications: string[] = [];
    const globalOnlyCategory = { label: "Coms", keys: ["coms_peer_sandbox", "coms_peer_sandbox_memory"] };
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "project",
      () => {},
      (msg) => notifications.push(msg),
      undefined,
      { categories: [globalOnlyCategory] },
    );
    overlay.handleInput(DEL);
    const rendered = stripAnsi(overlay.render(120).join("\n"));
    assert.match(rendered, /coms_peer_sandbox is global-only — press Tab to switch to Global scope/);
    assert.equal(notifications.length, 0);
  });

  function withIsolatedSettingsTuiDebugLog(fn: (readLog: () => string) => void): void {
    const logHome = makeTempDir("settings-1491-logs-");
    const prevHome = process.env.HOME;
    const prevSidEnv = process.env.__PI_CONFIG_SESSION_ID;
    const prevSidGlobal = (globalThis as any).__piConfigSessionId;
    process.env.HOME = logHome;
    setGlobalSessionId(`settings-1491-${process.pid}-${Date.now()}`);
    setLogLevelPin("settings_tui", "debug");
    try {
      fn(() => {
        const logPath = getPiLogPath("settings_tui");
        assert.ok(logPath, "expected settings_tui log path");
        return existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      });
    } finally {
      setLogLevelPin("settings_tui", null);
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevSidEnv === undefined) delete process.env.__PI_CONFIG_SESSION_ID;
      else process.env.__PI_CONFIG_SESSION_ID = prevSidEnv;
      (globalThis as any).__piConfigSessionId = prevSidGlobal;
      rmSync(logHome, { recursive: true, force: true });
    }
  }

  it("logs settings_global_only_blocked on blocked Enter edit in project scope", () => {
    withIsolatedSettingsTuiDebugLog((readLog) => {
      const overlay = new SettingsOverlay(
        makeFakeTui(30),
        recordingTheme,
        projectDir,
        undefined,
        "project",
        () => {},
        () => {},
      );
      for (const ch of "coms_peer_sandbox_cpus") overlay.handleInput(ch);
      overlay.handleInput(ENTER);
      const logBody = readLog();
      assert.match(logBody, /settings_global_only_blocked/);
      assert.match(logBody, /"key":"coms_peer_sandbox_cpus"/);
      assert.match(logBody, /"action":"edit"/);
    });
  });

  it("logs settings_global_only_blocked on blocked Delete in project scope", () => {
    withIsolatedSettingsTuiDebugLog((readLog) => {
      const globalOnlyCategory = { label: "Coms", keys: ["coms_peer_sandbox", "coms_peer_sandbox_memory"] };
      const overlay = new SettingsOverlay(
        makeFakeTui(30),
        recordingTheme,
        projectDir,
        undefined,
        "project",
        () => {},
        () => {},
        undefined,
        { categories: [globalOnlyCategory] },
      );
      overlay.handleInput(DEL);
      const logBody = readLog();
      assert.match(logBody, /settings_global_only_blocked/);
      assert.match(logBody, /"key":"coms_peer_sandbox"/);
      assert.match(logBody, /"action":"delete"/);
    });
  });

  it("logs settings_global_only_blocked on direct SettingsList onChange in project scope", () => {
    withIsolatedSettingsTuiDebugLog((readLog) => {
      const globalOnlyCategory = { label: "Coms", keys: ["coms_peer_sandbox", "coms_peer_sandbox_memory"] };
      const overlay = new SettingsOverlay(
        makeFakeTui(30),
        recordingTheme,
        projectDir,
        undefined,
        "project",
        () => {},
        () => {},
        undefined,
        { categories: [globalOnlyCategory] },
      );
      (overlay as any).settingsList.onChange("coms_peer_sandbox", "podman");
      const rendered = stripAnsi(overlay.render(120).join("\n"));
      assert.match(rendered, /coms_peer_sandbox is global-only — press Tab to switch to Global scope/);
      const logBody = readLog();
      assert.match(logBody, /settings_global_only_blocked/);
      assert.match(logBody, /"key":"coms_peer_sandbox"/);
      assert.match(logBody, /"action":"change"/);
    });
  });
});
