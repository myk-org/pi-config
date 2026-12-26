import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SettingsList } from "@earendil-works/pi-tui";
import { InputSubmenu, ModelListSubmenu, PickerSubmenu, StringListSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import {
  OPEN_REMOTE_MACHINES_EVENT,
  SettingsOverlay,
  buildCategoryItems,
  buildSettingItems,
  buildSettingRowTooltip,
  getSettingsListState,
  openSettingsTui,
  triggerSettingsRexAutoImport,
  type OpenRemoteMachinesEventPayload,
} from "../../../extensions/orchestrator/settings-tui.js";
import { publishWsHubClient } from "../../../extensions/shared/session-bridge.js";
import {
  formatValue,
  parseRawValue,
  CATEGORIES,
  registerSettingsTuiCommand,
  isSecretNoChange,
  resolveSecretPrefill,
  filterModelsByProvider,
  resolveModelPickerProvider,
  resolveModelPickerItems,
  resolveModelKeySubmenu,
  EMPTY_VALUE_SENTINEL,
} from "../../../extensions/orchestrator/settings-tui-helpers.js";
import {
  resolveSettingForScope,
  SETTINGS_KEYS,
  setGlobalSettingsPath,
  clearSettingsCache,
  loadSettingsSourceSnapshot,
  readSettingsFile,
  beginSettingsEditSession,
  endSettingsEditSession,
  getFilePathForScope,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  testMutateSetting as updateSetting,
  testTuiSettingsProof,
  testWriteSettingsFile as writeSettingsFile,
} from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv, withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { clearTrackedSettingsCache } from "../../../extensions/orchestrator/bash-policy.js";

describe("Setting source & CATEGORIES schema integrity", () => {
  let tempDir: string;
  let piDir: string;
  let globalDir: string;
  let globalSettingsPath: string;

  beforeEach(() => {
    tempDir = makeTempDir("settings-tui-test-");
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
    delete process.env.PI_DCO;
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("classifies source precedence (P > E > G > D) and scope paths", () => {
    const source = () => resolveSettingForScope(tempDir, "dco", "project", loadSettingsSourceSnapshot(tempDir))?.source;
    assert.equal(source(), "D");
    writeFileSync(globalSettingsPath, JSON.stringify({ dco: true }));
    assert.equal(source(), "G");
    process.env.PI_DCO = "false";
    assert.equal(source(), "E");
    writeFileSync(join(piDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    assert.equal(source(), "P");

    assert.ok(getFilePathForScope("project", tempDir).includes(".pi"));
    assert.ok(getFilePathForScope("global", tempDir).includes("pi-config-settings"));
  });

  it("keeps CATEGORIES synchronized with SETTINGS_KEYS (no missing, duplicate, or invalid constraints)", () => {
    const allSchemaKeys = new Set(Object.keys(SETTINGS_KEYS));
    const seen = new Set<string>();
    const validTypes = new Set([
      "bool", "bool_enable", "bool_or_string", "string", "int",
      "port", "number", "agent_overrides", "string_list", "tool_permissions", "remote_machines",
    ]);
    for (const cat of CATEGORIES) {
      for (const key of cat.keys) {
        assert.ok(!seen.has(key), `duplicate key "${key}" across categories`);
        seen.add(key);
        const def = SETTINGS_KEYS[key];
        assert.ok(def, `unknown key "${key}" in category "${cat.label}"`);
        assert.ok(validTypes.has(def.type));
        if (def.type === "bool" || def.type === "bool_enable") {
          assert.equal(def.min, undefined);
          assert.equal(def.max, undefined);
        }
        if ((def.type === "int" || def.type === "port") && def.min !== undefined && def.max !== undefined) {
          assert.ok(def.min <= def.max);
        }
      }
    }
    assert.deepEqual([...seen].sort(), [...allSchemaKeys].sort());
  });

  it("groups remote machine keys in Remote Machines while keeping hub port/bind in Dashboard", () => {
    const remoteCat = CATEGORIES.find((c) => c.label === "Remote Machines");
    assert.ok(remoteCat, "Remote Machines category should exist");
    assert.deepEqual(remoteCat.keys, [
      "remote_machines_enabled",
      "remote_machines",
      "remote_peer_hub_lease_seconds",
      "pi_ws_hub_token",
      "pi_ws_remote_url",
      "pi_ws_remote_token",
    ]);
    const dashboardCat = CATEGORIES.find((c) => c.label === "Dashboard");
    assert.ok(dashboardCat, "Dashboard category should exist");
    assert.ok(dashboardCat.keys.includes("pi_ws_port"));
    assert.ok(dashboardCat.keys.includes("pi_ws_bind"));
  });
});

describe("formatValue, parseRawValue, and secret prefill", () => {
  it("formats, parses, and round-trips every non-secret setting type", () => {
    assert.equal(formatValue("dangerous_command_allowlist", ["a", "b"], SETTINGS_KEYS.dangerous_command_allowlist), "2 entries");
    assert.equal(formatValue("dangerous_command_allowlist", [], SETTINGS_KEYS.dangerous_command_allowlist), "(empty)");
    assert.equal(formatValue("agent_overrides", { w: { model: "m" } }, SETTINGS_KEYS.agent_overrides), "1 override(s)");
    assert.equal(formatValue("agent_overrides", {}, SETTINGS_KEYS.agent_overrides), "(none)");
    assert.equal(formatValue("dco", null, SETTINGS_KEYS.dco), "false");
    assert.equal(formatValue("agent_provider", "", SETTINGS_KEYS.agent_provider), "(empty)");

    assert.deepEqual(parseRawValue("dangerous_command_allowlist", '["git *", 123, ""]', SETTINGS_KEYS.dangerous_command_allowlist), ["git *"]);
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", "sudo zsh", SETTINGS_KEYS.dangerous_command_allowlist), ["sudo zsh"]);
    assert.deepEqual(parseRawValue("dangerous_command_allowlist", "", SETTINGS_KEYS.dangerous_command_allowlist), []);
    assert.equal(parseRawValue("advisor_interval_turns", "", SETTINGS_KEYS.advisor_interval_turns), undefined);
    assert.equal(parseRawValue("pidash_port", "", SETTINGS_KEYS.pidash_port), undefined);

    const mockTheme = { fg: (color: string, text: string) => `[${color}:${text}]` };

    const samples: Record<string, unknown> = {
      bool: true, bool_enable: false, bool_or_string: "custom-trailer",
      string: "test-value", int: 5, port: 8080, number: 3.5,
    };
    const SECRET_RE = /token|secret|auth/i;
    for (const cat of CATEGORIES) {
      for (const key of cat.keys) {
        const def = SETTINGS_KEYS[key];
        let val = samples[def.type];
        if (val === undefined || SECRET_RE.test(key)) continue;
        if (def.type === "string" && def.enum?.length) val = def.enum[0];
        else if (key === "advisor_model") val = "google/gemini-2.5-flash";
        else if (key === "coms_peer_sandbox_memory") val = "8g";
        else if (key.endsWith("_bind")) val = "0.0.0.0";
        else if (key === "pi_ws_remote_url") val = "ws://hub.example.com:3333/ws/peer";
        else if (def.type === "int") {
          const min = def.min ?? 1;
          const max = def.max ?? min + 10;
          val = Math.min(max, Math.max(min, 5));
        }
        assert.equal(parseRawValue(key, formatValue(key, val, def), def), val, `round-trip failed for ${key}`);
      }
    }
  });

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

describe("command guard, model pickers, submenus, and lazy metadata (#1267, #1491)", () => {
  it("guards /pi-config-settings registration by PI_SUBAGENT_CHILD", () => {
    const prev = process.env.PI_SUBAGENT_CHILD;
    try {
      for (const [envVal, expected] of [[undefined, 1], ["1", 0], ["0", 1]] as const) {
        if (envVal === undefined) delete process.env.PI_SUBAGENT_CHILD;
        else process.env.PI_SUBAGENT_CHILD = envVal;
        const registered: string[] = [];
        registerSettingsTuiCommand({ registerCommand: (n: string) => registered.push(n) } as any, async () => {});
        assert.equal(registered.length, expected);
      }
    } finally {
      if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prev;
    }
  });

  it("filters and resolves model pickers dynamically without stale closures", () => {
    const models = [
      { value: "gemini-2.0-flash", label: "gemini-2.0-flash", description: "google" },
      { value: "gpt-4o", label: "gpt-4o", description: "openai" },
      { value: "gemini-2.5-pro", label: "gemini-2.5-pro", description: "google" },
    ];
    assert.equal(filterModelsByProvider(models, undefined).length, 3);
    assert.equal(filterModelsByProvider(models, "google").length, 2);
    assert.equal(filterModelsByProvider(models, "missing").length, 0);

    assert.equal(resolveModelPickerProvider("agent_model", { agent_provider: "openai" }), "openai");
    assert.equal(resolveModelPickerProvider("internal_operations_model", { internal_operations_provider: "google" }), "google");
    assert.equal(resolveModelPickerProvider("unknown_key", {}), undefined);

    assert.equal(resolveModelPickerItems("agent_model", models, "missing").length, 3);
    assert.equal(resolveModelPickerItems("agent_model", models, "openai").length, 1);

    const sub = resolveModelKeySubmenu("agent_model", models, { agent_provider: "openai" });
    assert.equal(sub.mode, "picker");
    if (sub.mode === "picker") assert.equal(sub.models[0].value, "gpt-4o");
  });

  it("handles StringListSubmenu add/edit/delete/cancel and SettingsList hasActiveSubmenu guard", () => {
    const ENTER = "\r";
    const ESC = "\x1b";
    const DOWN = "\x1b[B";
    const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s, dim: (s: string) => s };

    // Clean Esc submits nothing
    let clean: string | undefined = "SENTINEL";
    new StringListSubmenu("t", ["a"], theme, (v) => { clean = v; }).handleInput(ESC);
    assert.equal(clean, undefined);

    // Add, edit in place, delete, and commit JSON
    let submitted: string | undefined;
    const c = new StringListSubmenu("t", ["a", "b"], theme, (v) => { submitted = v; });
    c.handleInput("d"); // delete "a" -> ["b"]
    c.handleInput(ENTER); // edit "b"
    c.handleInput("2");
    c.handleInput(ENTER); // -> ["b2"]
    c.handleInput(DOWN); // add row
    c.handleInput(ENTER);
    for (const ch of "sudo ksh") c.handleInput(ch);
    c.handleInput(ENTER);
    c.handleInput(ESC);
    assert.deepEqual(JSON.parse(submitted!), ["b2", "sudo ksh"]);

    // Tab-guard state on SettingsList
    const list = new SettingsList([{ id: "k", label: "k", currentValue: "x", submenu: (_v, done) => new StringListSubmenu("t", ["a"], theme, done) }], 20, {} as any, () => {}, () => {});
    assert.equal(getSettingsListState(list).hasActiveSubmenu, false);
    list.handleInput(ENTER);
    assert.equal(getSettingsListState(list).hasActiveSubmenu, true);
    list.handleInput(ESC);
    assert.equal(getSettingsListState(list).hasActiveSubmenu, false);
  });

  describe("backup model list", () => {
    const ENTER = "\r";
    const ESC = "\x1b";
    const UP = "\x1b[A";
    const DOWN = "\x1b[B";
    const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    const providers = [{ value: "anthropic", label: "anthropic" }, { value: "google", label: "google" }];
    const models = [
      { value: "claude-a", label: "claude-a", description: "anthropic" },
      { value: "gemini-a", label: "gemini-a", description: "google" },
      { value: "gemini-b", label: "gemini-b", description: "google" },
    ];
    /** Send keys (or typed text) and return the saved list, `undefined` when nothing was saved. */
    const edit = (entries: string[], keys: string[], items = { providers, models }) => {
      let saved: string | undefined = "open";
      const menu = new ModelListSubmenu("Backup models", entries, items.providers, items.models, theme, (v) => { saved = v; });
      for (const key of keys) {
        if (key.startsWith("\x1b") || key === ENTER) menu.handleInput(key);
        else for (const ch of key) menu.handleInput(ch);
      }
      return { saved: saved === undefined || saved === "open" ? saved : JSON.parse(saved), screen: () => menu.render(100).join("\n") };
    };

    it("adds several models with the provider and model pickers", () => {
      const { saved } = edit([], [ENTER, "google", ENTER, "gemini-b", ENTER, ENTER, "anthropic", ENTER, ENTER, ESC]);
      assert.deepEqual(saved, ["google/gemini-b", "anthropic/claude-a"]);
    });

    it("offers only the models of the picked provider", () => {
      // Filtering for another provider's model finds nothing, so Enter picks nothing.
      const { saved } = edit([], [ENTER, "google", ENTER, "claude-a", ENTER, ESC, ESC, ESC]);
      assert.equal(saved, undefined);
    });

    it("changes an entry in place and deletes another", () => {
      const { saved } = edit(["google/gemini-a", "anthropic/claude-a"], [ENTER, ENTER, DOWN, ENTER, DOWN, "d", ESC]);
      assert.deepEqual(saved, ["google/gemini-b"]);
    });

    it("keeps an entry whose provider is not available", () => {
      const { saved } = edit(["other/model-x"], [ENTER, ENTER, ENTER, ESC]);
      assert.equal(saved, undefined);
    });

    it("accepts a typed reference and refuses an invalid or repeated one", () => {
      const typed = [ENTER, UP, ENTER];
      assert.deepEqual(edit([], [...typed, "other/model-x", ENTER, ESC]).saved, ["other/model-x"]);
      assert.match(edit([], [...typed, "no-slash", ENTER]).screen(), /not a provider\/model-id/);
      assert.match(edit(["google/gemini-a"], [DOWN, ENTER, "google", ENTER, ENTER]).screen(), /already in the list/);
    });

    it("asks for the text when no models are known", () => {
      const { saved } = edit([], [ENTER, "other/model-x", ENTER, ESC], { providers: [], models: [] });
      assert.deepEqual(saved, ["other/model-x"]);
    });

    it("goes back one step at a time and saves nothing without a change", () => {
      const { saved } = edit(["google/gemini-a"], [ENTER, ENTER, ESC, ESC, ESC]);
      assert.equal(saved, undefined);
    });
  });

  it("uses preloaded snapshot, lazy metadata callbacks, single getAvailable call, and skips emit on no-op delete", async () => {
    const tmpDir = makeTempDir("settings-snap-");
    const globalTmp = makeTempDir("settings-snap-global-");
    setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
    clearSettingsCache();
    try {
      mkdirSync(join(tmpDir, ".pi"), { recursive: true });
      writeFileSync(join(tmpDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }));
      const snapshot = loadSettingsSourceSnapshot(tmpDir);
      rmSync(join(tmpDir, ".pi", "pi-config-settings.json"));
      assert.equal(resolveSettingForScope(tmpDir, "dco", "project", snapshot)?.source, "P");

      const stubTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
      const unrelatedIdx = CATEGORIES.findIndex((c) => !c.keys.some((k) => k.includes("provider") || k.includes("model") || SETTINGS_KEYS[k]?.type === "agent_overrides"));
      let metaCalled = false;
      buildCategoryItems(unrelatedIdx, tmpDir, "project", stubTheme, undefined, {
        getProviderModelInfo: () => { metaCalled = true; return { providers: [], models: [] }; },
        getAvailableAgents: () => { metaCalled = true; return []; },
      });
      assert.equal(metaCalled, false);

      // Dynamic registry upgrade from InputSubmenu -> PickerSubmenu
      const subagentIdx = CATEGORIES.findIndex((c) => c.keys.includes("agent_provider"));
      let models: Array<{ id: string; provider: string }> = [];
      let getAvailableCalls = 0;
      const reg = { getAvailable: () => { getAvailableCalls++; return models; } } as any;
      assert.ok(buildCategoryItems(subagentIdx, tmpDir, "project", stubTheme, reg).find((i) => i.id === "agent_provider")!.submenu!("", () => {}) instanceof InputSubmenu);
      models = [{ id: "gemini-2.5-pro", provider: "google" }];
      assert.ok(buildCategoryItems(subagentIdx, tmpDir, "project", stubTheme, reg).find((i) => i.id === "agent_provider")!.submenu!("", () => {}) instanceof PickerSubmenu);

      getAvailableCalls = 0;
      buildSettingItems(tmpDir, "project", stubTheme, reg);
      assert.equal(getAvailableCalls, 1);

      // Delete unset vs set changed flag
      const noop = updateSetting(tmpDir, "project", "dream_auto_enable", undefined);
      assert.equal(noop.ok && noop.changed, false);
      updateSetting(tmpDir, "project", "dream_auto_enable", false);
      const hit = updateSetting(tmpDir, "project", "dream_auto_enable", undefined);
      assert.equal(hit.ok && hit.changed, true);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(globalTmp, { recursive: true, force: true });
    }
  });

  it("dims global_only keys on project scope, blocks edits/deletes with inline warning, and clears warning on navigation/Tab", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const projectDir = makeTempDir("settings-1491-proj-");
    const globalDir = makeTempDir("settings-1491-global-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    const recordingTheme = { fg: (c: string, t: string) => `<${c}>${t}</${c}>`, bold: (t: string) => t } as any;
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    try {
      const comsIdx = CATEGORIES.findIndex((c) => c.keys.includes("coms_peer_sandbox"));
      const projRow = buildCategoryItems(comsIdx, projectDir, "project", recordingTheme).find((i) => i.id === "coms_peer_sandbox")!;
      assert.equal(projRow.globalOnly, true);
      const globRow = buildCategoryItems(comsIdx, projectDir, "global", recordingTheme).find((i) => i.id === "coms_peer_sandbox")!;
      assert.equal(globRow.globalOnly, false);

      const notifications: string[] = [];
      const overlay = new SettingsOverlay(
        { terminal: { rows: 30 }, requestRender: () => {} } as any,
        recordingTheme,
        projectDir,
        undefined,
        "project",
        () => {},
        (m) => notifications.push(m),
        undefined,
        { categories: [{ label: "Coms", keys: ["coms_peer_sandbox", "coms_peer_sandbox_memory"] }] },
      );

      // Blocked Enter and Delete surface inline warning without toast notification
      overlay.handleInput("\r");
      assert.match(stripAnsi(overlay.render(120).join("\n")), /can only be set globally — press Tab/);
      assert.equal(notifications.length, 0);

      // Arrow navigation clears warning; Delete triggers warning again; Tab clears and switches to Global
      overlay.handleInput("\x1b[B");
      assert.doesNotMatch(stripAnsi(overlay.render(120).join("\n")), /can only be set globally/);
      overlay.handleInput("\x1b[3~");
      assert.match(stripAnsi(overlay.render(120).join("\n")), /can only be set globally/);
      overlay.handleInput("\t");
      const afterTab = stripAnsi(overlay.render(120).join("\n"));
      assert.match(afterTab, / GLOBAL /);
      assert.doesNotMatch(afterTab, /can only be set globally/);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });
});

describe("settings TUI union P+G display (#1866)", () => {
  const GIT_ENV = isolatedGitEnv();
  let projectDir: string;
  let globalDir: string;
  const mockTheme = { fg: (color: string, text: string) => `[${color}:${text}]` } as any;

  beforeEach(() => {
    projectDir = makeTempDir("settings-tui-union-proj-");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir, env: GIT_ENV, stdio: "ignore" });
    globalDir = makeTempDir("settings-tui-union-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    clearTrackedSettingsCache();
  });

  afterEach(() => {
    clearTrackedSettingsCache();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("shows both sources and the unioned count in project scope while global scope stays strictly isolated", () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ outside_cwd_allowlist: ["/srv/global-a"] }));
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ outside_cwd_allowlist: ["/srv/project-x"] }));
    clearSettingsCache();

    const idx = CATEGORIES.findIndex((c) => c.keys.includes("outside_cwd_allowlist"));
    assert.ok(idx >= 0);

    const projItem = buildCategoryItems(idx, projectDir, "project", mockTheme).find(
      (i) => i.id === "outside_cwd_allowlist",
    )!;
    assert.deepEqual([projItem.source, projItem.currentValue], ["P+G", "2 entries"]);

    const globItem = buildCategoryItems(idx, projectDir, "global", mockTheme).find(
      (i) => i.id === "outside_cwd_allowlist",
    )!;
    assert.deepEqual([globItem.source, globItem.currentValue], ["G", "1 entry"]);
  });

  it("buildSettingRowTooltip shows the P+G unioned effective line in project scope only", () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ restricted_folders: ["/rf/global-a"] }));
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ restricted_folders: ["/rf/project-x"] }));
    clearSettingsCache();

    const projTip = buildSettingRowTooltip("restricted_folders", projectDir, mockTheme, { editScope: "project" })!;
    const projText = projTip.lines.join("\n");
    assert.match(projText, /project \+ global:.*2 entries/);
    assert.match(projText, /active \(unioned\)/);

    const globTip = buildSettingRowTooltip("restricted_folders", projectDir, mockTheme, { editScope: "global" })!;
    const globText = globTip.lines.join("\n");
    assert.doesNotMatch(globText, /project \+ global/);
    assert.doesNotMatch(globText, /unioned/);
  });
});

describe("remote_machines settings TUI submenu (#1895)", () => {
  let projectDir: string;
  let globalDir: string;
  const mockTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;

  beforeEach(() => {
    projectDir = makeTempDir("settings-tui-rm-proj-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-tui-rm-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("buildSettingItems attaches a submenu handler for remote_machines", () => {
    const items = buildSettingItems(projectDir, "global", mockTheme);
    const rmItem = items.find((i) => i.id === "remote_machines");
    assert.ok(rmItem, "remote_machines item should exist");
    assert.equal(typeof rmItem.submenu, "function");

    let closed = false;
    const comp = rmItem.submenu!("(none)", () => { closed = true; });
    const rendered = comp.render(80).join("\n");
    assert.match(rendered, /\/coms-machines/);
    assert.match(rendered, /\bedit\b/i);
    comp.handleInput?.("\x1b");
    assert.equal(closed, true);
  });

  it("triggering remote_machines submenu invokes onOpenRemoteMachines and closes without sticking", async () => {
    let opened = 0;
    const items = buildSettingItems(projectDir, "global", mockTheme, undefined, {
      categories: [{ label: "Remote Machines", keys: ["remote_machines"] }],
      onOpenRemoteMachines: () => { opened++; },
    });
    const list = new SettingsList(items, 10, {} as any, () => {}, () => {});
    list.handleInput("\r");
    await Promise.resolve();
    assert.equal(opened, 1);
    assert.equal(getSettingsListState(list).hasActiveSubmenu, false);
  });

  it("openSettingsTui emits coms:open-machines-overlay on Enter and refreshes count on return", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const { mintRemoteMachineToken } = await import("../../../extensions/shared/remote-machines.js");

    let openCount = 0;
    let machinesOpened = 0;
    let embeddedDisposed = false;
    let renderedEmbedded = "";
    let renderedAfterReturn = "";
    let receivedEmbed: OpenRemoteMachinesEventPayload["embed"] | undefined;
    const settingsChangedKeys: string[] = [];
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

    const piStub = {
      events: {
        emit: (channel: string, data: unknown) => {
          if (channel === "orchestrator:settings-changed") {
            settingsChangedKeys.push((data as { key: string }).key);
            return;
          }
          if (channel !== OPEN_REMOTE_MACHINES_EVENT) return;
          const payload = data as OpenRemoteMachinesEventPayload;
          receivedEmbed = payload.embed;
          assert.ok(payload.embed, "expected payload.embed to be defined");
          assert.ok(payload.embed.tui, "expected embed.tui");
          assert.ok(payload.embed.theme, "expected embed.theme");
          assert.equal(typeof payload.embed.onClose, "function");
          assert.equal(typeof payload.embed.onMutated, "function");

          machinesOpened++;
          payload.handled = true;
          payload.component = {
            render: () => ["Embedded Remote Machines Mock"],
            handleInput: (key: string) => {
              if (key === "a") {
                const { tokenHash } = mintRemoteMachineToken();
                const saved = updateSetting(projectDir, "global", "remote_machines", [{
                  alias: "gpu-box",
                  host: "100.64.0.12",
                  port: 22,
                  user: "dev",
                  backend: "podman",
                  maxPeers: 2,
                  enabled: true,
                  tokenHash,
                  createdAt: new Date().toISOString(),
                }]);
                assert.equal(saved.ok, true);
                payload.embed?.onMutated?.();
              } else if (key === "\x1b") {
                payload.embed?.onClose();
              }
            },
            invalidate: () => {},
            dispose: () => {
              embeddedDisposed = true;
            },
          };
        },
      },
    } as any;

    const ctxStub = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          openCount++;
          await new Promise<void>((resolve) => {
            const comp = factory(
              { terminal: { rows: 30 }, requestRender: () => {} },
              mockTheme,
              { matches: () => false },
              () => resolve(),
            ) as SettingsOverlay;
            try {
              // Switch to Global scope, search for remote_machines, and press Enter.
              comp.handleInput("\t");
              for (const ch of "remote_machines") comp.handleInput(ch);
              comp.handleInput("\r");

              assert.equal(comp.hasEmbeddedView, true, "expected embedded view to be mounted");
              renderedEmbedded = stripAnsi(comp.render(120).join("\n"));

              // Mutate remote_machines inside embedded view, then press Esc to return to Settings.
              comp.handleInput("a");
              comp.handleInput("\x1b");

              assert.equal(comp.hasEmbeddedView, false, "expected embedded view to close back to Settings");
              renderedAfterReturn = stripAnsi(comp.render(120).join("\n"));

              // Clear search and close Settings overlay cleanly inside the SAME custom session.
              comp.handleInput("\x1b");
              comp.handleInput("\x1b");
            } finally {
              comp.dispose?.();
            }
          });
        },
      },
    } as any;

    await openSettingsTui(ctxStub, piStub);
    assert.equal(openCount, 1);
    assert.equal(machinesOpened, 1);
    assert.ok(receivedEmbed?.keybindings, "expected embed.keybindings");
    assert.equal(embeddedDisposed, true);
    assert.match(renderedEmbedded, /Embedded Remote Machines Mock/);
    assert.match(renderedAfterReturn, /1 machine\(s\)/);
    assert.ok(
      settingsChangedKeys.includes("remote_machines"),
      `expected orchestrator:settings-changed for remote_machines, got: ${JSON.stringify(settingsChangedKeys)}`,
    );
  });

  async function createRealEmbeddedMachinesPiStub() {
    const { createComsMachinesComponent } = await import("../../../extensions/coms/coms-machines-ui.js");
    return {
      events: {
        emit: (channel: string, data: unknown) => {
          if (channel !== OPEN_REMOTE_MACHINES_EVENT) return;
          const payload = data as OpenRemoteMachinesEventPayload;
          assert.ok(payload.embed, "expected payload.embed");
          payload.handled = true;
          payload.component = createComsMachinesComponent(
            payload.embed.tui,
            payload.embed.theme,
            payload.embed.keybindings,
            {
              listMachines: () => [],
              addMachine: async () => ({ ok: false, error: "unused" }),
              probeMachine: async () => ({
                ok: true,
                alias: "gpu",
                backend: "podman",
                rexOk: true,
                backendOk: true,
                reverseHubOk: true,
                hubProbeUrl: "",
                versions: {},
                errors: [],
                latencyMs: 1,
              }),
              setMachineEnabled: async () => ({ ok: false, error: "unused" }),
              rotateMachineToken: async () => ({ ok: false, error: "unused" }),
              removeMachine: async () => ({ ok: false, error: "unused" }),
            },
            {
              embedded: true,
              initialMachines: [],
              initialHubToken: "",
              initialHubWsUrl: null,
              initialPoolCapacity: null,
              onClose: payload.embed.onClose,
              onMutated: payload.embed.onMutated,
            },
          );
        },
      },
    } as any;
  }

  async function runOpenRemoteMachinesEvent(
    handleEvent: (payload: OpenRemoteMachinesEventPayload) => void,
  ): Promise<{ openCount: number; hasEmbeddedAfterEnter: boolean | undefined; renderedBanner: string }> {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    let openCount = 0;
    let renderedBanner = "";
    let hasEmbeddedAfterEnter: boolean | undefined;

    const piStub = {
      events: {
        emit: (channel: string, data: unknown) => {
          if (channel === OPEN_REMOTE_MACHINES_EVENT) {
            handleEvent(data as OpenRemoteMachinesEventPayload);
          }
        },
      },
    } as any;

    const ctxStub = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          openCount++;
          await new Promise<void>((resolve) => {
            const comp = factory(
              { terminal: { rows: 30 }, requestRender: () => {} },
              mockTheme,
              { matches: () => false },
              () => resolve(),
            ) as SettingsOverlay;
            try {
              comp.handleInput("\t");
              for (const ch of "remote_machines") comp.handleInput(ch);
              comp.handleInput("\r");

              hasEmbeddedAfterEnter = comp.hasEmbeddedView;
              renderedBanner = stripAnsi(comp.render(140).join("\n"));

              comp.handleInput("\x1b");
              comp.handleInput("\x1b");
            } finally {
              comp.dispose?.();
            }
          });
        },
      },
    } as any;

    await openSettingsTui(ctxStub, piStub);
    return { openCount, hasEmbeddedAfterEnter, renderedBanner };
  }

  it("openSettingsTui mounts embedded createComsMachinesComponent without exiting overlay", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const piStub = await createRealEmbeddedMachinesPiStub();

    let openCount = 0;
    let renderedList = "";

    const ctxStub = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          openCount++;
          await new Promise<void>((resolve) => {
            const comp = factory(
              { terminal: { rows: 36 }, requestRender: () => {} },
              mockTheme,
              { matches: () => false },
              () => resolve(),
            ) as SettingsOverlay;
            try {
              comp.handleInput("\t");
              for (const ch of "remote_machines") comp.handleInput(ch);
              comp.handleInput("\r");

              assert.equal(comp.hasEmbeddedView, true);
              renderedList = stripAnsi(comp.render(120).join("\n"));

              comp.handleInput("\x1b");
              comp.handleInput("\x1b");
              comp.handleInput("\x1b");
            } finally {
              comp.dispose?.();
            }
          });
        },
      },
    } as any;

    await openSettingsTui(ctxStub, piStub);
    assert.equal(openCount, 1);
    assert.match(renderedList, /Remote machines/);
    assert.match(renderedList, /Esc back/);
  });

  it("Esc pops stacked Add form back to embedded Remote Machines list before returning to Settings", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const piStub = await createRealEmbeddedMachinesPiStub();

    let openCount = 0;
    let renderedAddForm = "";
    let renderedBackInList = "";
    let renderedBackInSettings = "";

    const ctxStub = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          openCount++;
          await new Promise<void>((resolve) => {
            const comp = factory(
              { terminal: { rows: 36 }, requestRender: () => {} },
              mockTheme,
              { matches: () => false },
              () => resolve(),
            ) as SettingsOverlay;
            try {
              comp.handleInput("\t");
              for (const ch of "remote_machines") comp.handleInput(ch);
              comp.handleInput("\r");

              // Press 'a' to push in-overlay Add remote machine form.
              comp.handleInput("a");
              assert.equal(comp.hasEmbeddedView, true);
              renderedAddForm = stripAnsi(comp.render(120).join("\n"));

              // First Esc pops Add form back to Remote Machines list.
              comp.handleInput("\x1b");
              assert.equal(comp.hasEmbeddedView, true);
              renderedBackInList = stripAnsi(comp.render(120).join("\n"));

              // Second Esc closes Remote Machines embedded view back to Settings.
              comp.handleInput("\x1b");
              assert.equal(comp.hasEmbeddedView, false);
              renderedBackInSettings = stripAnsi(comp.render(120).join("\n"));

              // Clear search and exit Settings.
              comp.handleInput("\x1b");
              comp.handleInput("\x1b");
            } finally {
              comp.dispose?.();
            }
          });
        },
      },
    } as any;

    await openSettingsTui(ctxStub, piStub);
    assert.equal(openCount, 1);
    assert.match(renderedAddForm, /Add remote machine/);
    assert.match(renderedBackInList, /Remote machines/);
    assert.doesNotMatch(renderedBackInList, /Add remote machine/);
    assert.match(renderedBackInSettings, /remote_machines/);
  });

  it("openSettingsTui shows unavailable warning banner when remote machines event is unhandled", async () => {
    const { openCount, hasEmbeddedAfterEnter, renderedBanner } = await runOpenRemoteMachinesEvent(() => {});
    assert.equal(openCount, 1);
    assert.equal(hasEmbeddedAfterEnter, false);
    assert.match(renderedBanner, /⚠.*Remote machines manager unavailable/);
  });

  it("openSettingsTui shows inline warning banner when remote machines event returns disabled error", async () => {
    const { openCount, hasEmbeddedAfterEnter, renderedBanner } = await runOpenRemoteMachinesEvent((payload) => {
      payload.handled = true;
      payload.error = "Remote machines are disabled — enable remote_machines_enabled first";
      payload.errorLevel = "warning";
    });
    assert.equal(openCount, 1);
    assert.equal(hasEmbeddedAfterEnter, false);
    assert.match(renderedBanner, /⚠.*Remote machines are disabled/);
  });

  it("openSettingsTui shows inline error banner when remote machines event returns auth error", async () => {
    const { openCount, hasEmbeddedAfterEnter, renderedBanner } = await runOpenRemoteMachinesEvent((payload) => {
      payload.handled = true;
      payload.error = "Hub authentication failed — invalid pi_ws_hub_token";
      payload.errorLevel = "error";
    });
    assert.equal(openCount, 1);
    assert.equal(hasEmbeddedAfterEnter, false);
    assert.match(renderedBanner, /✗.*Hub authentication failed/);
  });

  it("draws project settings in green and global settings in blue, and Tab switches", () => {
    const colors = new Set<string>();
    const theme = { fg: (color: string, text: string) => (colors.add(color), text), bold: (text: string) => text };
    const overlay = new SettingsOverlay({ terminal: { rows: 30 }, requestRender: () => {} } as any, theme as any, projectDir, undefined, "project", () => {}, () => {});
    const drawn = () => {
      colors.clear();
      const title = overlay.render(100)[0]!;
      return [/PROJECT|GLOBAL/.exec(title)?.[0], ["success", "mdLink", "accent", "border"].filter((color) => colors.has(color))];
    };
    try {
      assert.deepEqual(drawn(), ["PROJECT", ["success"]]);
      overlay.handleInput("\t");
      assert.deepEqual(drawn(), ["GLOBAL", ["mdLink"]]);
    } finally {
      overlay.dispose?.();
    }
  });

  it("refreshAfterExternalChange calls refresh on an open embedded Remote Machines view", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    let refreshCalls = 0;

    const overlay = new SettingsOverlay(
      { terminal: { rows: 30 }, requestRender: () => {} } as any,
      mockTheme as any,
      projectDir,
      undefined,
      "global",
      () => {},
      () => {},
      undefined,
      {
        createRemoteMachinesView: () => ({
          component: {
            render: () => ["Embedded Remote Machines Mock"],
            handleInput: () => {},
            invalidate: () => {},
            refresh: () => { refreshCalls += 1; },
            dispose: () => {},
          },
        }),
      },
    );

    try {
      for (const ch of "remote_machines") overlay.handleInput(ch);
      overlay.handleInput("\r");
      assert.equal(overlay.hasEmbeddedView, true);

      overlay.refreshAfterExternalChange("Imported 1 host", "info");
      assert.equal(refreshCalls, 1);
    } finally {
      overlay.dispose?.();
    }
  });

  it("emits orchestrator:settings-changed when embedded onMutated fires after Esc returned to Settings", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const { mintRemoteMachineToken } = await import("../../../extensions/shared/remote-machines.js");
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

    const changedKeys: string[] = [];
    let capturedEmbed: OpenRemoteMachinesEventPayload["embed"] | undefined;

    const overlay = new SettingsOverlay(
      { terminal: { rows: 30 }, requestRender: () => {} } as any,
      mockTheme as any,
      projectDir,
      undefined,
      "global",
      () => {},
      () => {},
      (key) => changedKeys.push(key),
      {
        createRemoteMachinesView: (embed) => {
          capturedEmbed = embed;
          return {
            component: {
              render: () => ["Embedded Remote Machines Mock"],
              handleInput: (key: string) => {
                if (key === "\x1b") embed.onClose();
              },
              invalidate: () => {},
              dispose: () => {},
            },
          };
        },
      },
    );

    try {
      for (const ch of "remote_machines") overlay.handleInput(ch);
      overlay.handleInput("\r");
      assert.equal(overlay.hasEmbeddedView, true);

      // Press Esc while an async save is still in flight -> closes embedded view back to Settings.
      overlay.handleInput("\x1b");
      assert.equal(overlay.hasEmbeddedView, false);
      assert.deepEqual(changedKeys, []);

      // Simulate the in-flight save persisting a machine and invoking onMutated after Esc.
      const { tokenHash } = mintRemoteMachineToken();
      const saved = updateSetting(projectDir, "global", "remote_machines", [{
        alias: "late-box",
        host: "100.64.0.99",
        port: 22,
        user: "dev",
        backend: "podman",
        maxPeers: 2,
        enabled: true,
        tokenHash,
        createdAt: new Date().toISOString(),
      }]);
      assert.equal(saved.ok, true);

      capturedEmbed?.onMutated?.();

      assert.deepEqual(changedKeys, ["remote_machines"]);
      const rendered = stripAnsi(overlay.render(120).join("\n"));
      assert.match(rendered, /1 machine\(s\)/);
    } finally {
      overlay.dispose?.();
    }
  });

  it("displays pi_ws_hub_token unmasked in local /pi-config-settings while keeping pi_ws_remote_token masked", () => {
    assert.equal(SETTINGS_KEYS.pi_ws_hub_token.global_only, true);
    assert.equal(SETTINGS_KEYS.pi_ws_hub_token.group, "Remote Machines");
    assert.equal(
      formatValue("pi_ws_hub_token", "pihub_visible_token_1234", SETTINGS_KEYS.pi_ws_hub_token),
      "pihub_visible_token_1234",
    );
    assert.equal(
      formatValue("pi_ws_remote_token", "pihub_secret_remote_1234", SETTINGS_KEYS.pi_ws_remote_token),
      "••••1234",
    );
  });

  it("refreshAfterExternalChange updates banner, preserves selection, refreshes values, and requests render (#2007)", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    let renderCalls = 0;
    const overlay = new SettingsOverlay(
      { terminal: { rows: 30 }, requestRender: () => { renderCalls++; } } as any,
      mockTheme as any,
      projectDir,
      undefined,
      "global",
      () => {},
      () => {},
    );
    // Select the second item in the first category
    overlay.handleInput("\x1b[B");
    const beforeState = getSettingsListState((overlay as any).settingsList);
    const selectedBefore = beforeState.displayItems[beforeState.selectedIndex]?.id;
    assert.ok(selectedBefore, "should have a selected item before refresh");

    renderCalls = 0;
    overlay.refreshAfterExternalChange("Imported 2 remote Rex machines (disabled)", "info");
    assert.equal(renderCalls, 1);
    const rendered = stripAnsi(overlay.render(120).join("\n"));
    assert.match(rendered, /Imported 2 remote Rex machines \(disabled\)/);
    const afterState = getSettingsListState((overlay as any).settingsList);
    assert.equal(afterState.displayItems[afterState.selectedIndex]?.id, selectedBefore);

    // Calling without banner text keeps existing banner and still rebuilds/renders cleanly
    overlay.refreshAfterExternalChange();
    assert.equal(renderCalls, 2);
    const renderedNoBanner = stripAnsi(overlay.render(120).join("\n"));
    assert.match(renderedNoBanner, /Imported 2 remote Rex machines \(disabled\)/);
  });

  it("refreshAfterExternalChange defers rebuild while a submenu is active until submenu closes (#2007)", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const overlay = new SettingsOverlay(
      { terminal: { rows: 30 }, requestRender: () => {} } as any,
      mockTheme as any,
      projectDir,
      undefined,
      "project",
      () => {},
      () => {},
    );
    // Search for a string_list setting and open its submenu with Enter
    for (const ch of "dangerous_command_allowlist") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.equal(
      getSettingsListState((overlay as any).settingsList).hasActiveSubmenu,
      true,
      "submenu should be open",
    );

    const listBefore = (overlay as any).settingsList;
    overlay.refreshAfterExternalChange("Imported 1 remote Rex machine (disabled)", "info");
    assert.equal(
      (overlay as any).settingsList,
      listBefore,
      "must not rebuild SettingsList while submenu is active",
    );
    assert.equal(
      getSettingsListState((overlay as any).settingsList).hasActiveSubmenu,
      true,
      "submenu must stay open after deferred external refresh",
    );

    // Close submenu with Esc -> triggers deferred rebuild
    overlay.handleInput("\x1b");
    assert.equal(
      getSettingsListState((overlay as any).settingsList).hasActiveSubmenu,
      false,
      "submenu should close on Esc",
    );
    assert.notEqual(
      (overlay as any).settingsList,
      listBefore,
      "deferred rebuild should run once submenu closes",
    );
  });

  it("triggerSettingsRexAutoImport resolves session-keyed publishedWsHubClient via command ctx (#2007)", async () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ remote_machines_enabled: true }), "utf8");
    clearSettingsCache();

    const sessionId = "sess-bridge-key-2007";
    const rpcCalls: Array<{ domain: string; method: string; params: any }> = [];
    const unpublish = publishWsHubClient(
      () =>
        ({
          isConnected: () => true,
          getSessionId: () => sessionId,
          rpc: async (domain: string, method: string, params: any) => {
            rpcCalls.push({ domain, method, params });
            return { ok: true, imported: [{ alias: "studio", enabled: false }] };
          },
        }) as any,
      sessionId,
    );
    try {
      let imported = 0;
      const count = await triggerSettingsRexAutoImport({
        cwd: projectDir,
        ctx: { sessionManager: { getSessionId: () => sessionId } },
        authProof: testTuiSettingsProof("settings-tui-bridge-test"),
        onImported: (n) => {
          imported = n;
        },
      });
      assert.equal(count, 1);
      assert.equal(imported, 1);
      assert.equal(rpcCalls.length, 1);
      assert.equal(rpcCalls[0]!.method, "import_rex");
      assert.equal(rpcCalls[0]!.params.auto, true);
    } finally {
      unpublish();
    }
  });
});

describe("decision model pickers (#2060)", () => {
  const stubTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const sampleModels = [
    { value: "gemini-2.5-flash", label: "gemini-2.5-flash", description: "google" },
    { value: "gpt-4o-mini", label: "gpt-4o-mini", description: "openai" },
    { value: "gemini-2.5-pro", label: "gemini-2.5-pro", description: "google" },
  ];

  async function withIsolatedDirs(
    fn: (dirs: { projectDir: string; globalDir: string; projectFile: string; globalFile: string }) => Promise<void> | void,
  ): Promise<void> {
    const projectDir = makeTempDir("settings-tui-dm-proj-");
    const globalDir = makeTempDir("settings-tui-dm-global-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    const projectFile = join(projectDir, ".pi", "pi-config-settings.json");
    const globalFile = join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();
    try {
      await fn({ projectDir, globalDir, projectFile, globalFile });
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  }

  it("resolveModelPickerProvider returns trimmed decision_model_provider for decision_model_id", () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ decision_model_provider: "  google  " }, "google"],
      [{ decision_model_provider: "openrouter" }, "openrouter"],
    ];
    for (const [paired, expected] of cases) {
      assert.equal(resolveModelPickerProvider("decision_model_id", paired), expected);
    }
  });

  it("resolveModelPickerProvider returns undefined for decision_model_id when unset or blank", () => {
    const cases: Array<Record<string, string | undefined>> = [
      {},
      { decision_model_provider: "" },
      { decision_model_provider: "   " },
    ];
    for (const paired of cases) {
      assert.equal(resolveModelPickerProvider("decision_model_id", paired), undefined);
    }
  });

  it("resolveModelKeySubmenu filters decision_model_id models by decision_model_provider", () => {
    const submenu = resolveModelKeySubmenu("decision_model_id", sampleModels, {
      decision_model_provider: "google",
    });
    assert.equal(submenu.mode, "picker");
    assert.equal(submenu.provider, "google");
    if (submenu.mode === "picker") {
      assert.deepEqual(
        submenu.models.map((m) => m.value),
        ["gemini-2.5-flash", "gemini-2.5-pro"],
      );
    }
  });

  it("resolveModelKeySubmenu returns all decision models for decision_model_id when provider is unset", () => {
    for (const paired of [{}, { decision_model_provider: "" }]) {
      const submenu = resolveModelKeySubmenu("decision_model_id", sampleModels, paired);
      assert.equal(submenu.mode, "picker");
      if (submenu.mode === "picker") {
        assert.deepEqual(
          submenu.models.map((m) => m.value),
          sampleModels.map((m) => m.value),
        );
      }
    }
  });

  it("resolveModelKeySubmenu returns input mode for decision_model_id when non-Google provider has no classifier models", () => {
    const submenu = resolveModelKeySubmenu("decision_model_id", sampleModels, {
      decision_model_provider: "openrouter",
    });
    assert.deepEqual(submenu, { mode: "input", provider: "openrouter" });
  });

  it("buildCategoryItems opens PickerSubmenu for decision_model_provider when providers exist", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir }) => {
      const idx = CATEGORIES.findIndex((c) => c.keys.includes("decision_model_provider"));
      assert.ok(idx >= 0, "Decision Model category should exist");
      const reg = { getModelsOfType: () => [{ id: "clf-1", provider: "openrouter" }] } as any;
      const item = buildCategoryItems(idx, projectDir, "project", stubTheme, reg).find(
        (i) => i.id === "decision_model_provider",
      )!;
      assert.ok(item.submenu!("", () => {}) instanceof PickerSubmenu);
    });
  });

  it("buildCategoryItems includes google in decision_model_provider picker with only non-Google chat models", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir }) => {
      const idx = CATEGORIES.findIndex((c) => c.keys.includes("decision_model_provider"));
      assert.ok(idx >= 0, "Decision Model category should exist");
      const reg = { getAvailable: () => [{ id: "gpt-4o-mini", provider: "openai" }] } as any;
      const item = buildCategoryItems(idx, projectDir, "project", stubTheme, reg).find(
        (i) => i.id === "decision_model_provider",
      )!;
      const submenu = item.submenu!("", () => {});
      assert.ok(submenu instanceof PickerSubmenu);
      const rendered = stripAnsi(submenu.render(100).join("\n"));
      assert.match(rendered, /\bgoogle\b/);
      assert.doesNotMatch(rendered, /\bopenai\b/);
    });
  });

  it("buildCategoryItems exposes only classifier models plus gemini-decision-2 for decision_model_id", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir }) => {
      const idx = CATEGORIES.findIndex((c) => c.keys.includes("decision_model_id"));
      assert.ok(idx >= 0, "Decision Model category should exist");
      const reg = {
        getAvailable: () => [
          { id: "gpt-4o-chat", provider: "openai" },
          { id: "gemini-2.5-pro", provider: "google" },
        ],
        getModelsOfType: (type: string) =>
          type === "classifier" ? [{ id: "clf-openrouter", provider: "openrouter" }] : [],
      } as any;
      const item = buildCategoryItems(idx, projectDir, "project", stubTheme, reg).find(
        (i) => i.id === "decision_model_id",
      )!;
      const submenu = item.submenu!("", () => {});
      assert.ok(submenu instanceof PickerSubmenu);
      const rendered = stripAnsi(submenu.render(100).join("\n"));
      assert.match(rendered, /gemini-decision-2/);
      assert.match(rendered, /clf-openrouter/);
      assert.doesNotMatch(rendered, /gpt-4o-chat/);
      assert.doesNotMatch(rendered, /gemini-2\.5-pro/);
    });
  });

  it("buildCategoryItems falls back to InputSubmenu for decision_model_provider when modelRegistry is absent", async () => {
    await withIsolatedDirs(({ projectDir }) => {
      const idx = CATEGORIES.findIndex((c) => c.keys.includes("decision_model_provider"));
      assert.ok(idx >= 0, "Decision Model category should exist");
      const item = buildCategoryItems(idx, projectDir, "project", stubTheme, undefined).find(
        (i) => i.id === "decision_model_provider",
      )!;
      assert.ok(item.submenu!("", () => {}) instanceof InputSubmenu);
    });
  });

  it("buildCategoryItems filters decision_model_id PickerSubmenu by active edit scope without leaking project provider", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir, projectFile, globalFile }) => {
      writeFileSync(globalFile, JSON.stringify({ decision_model_provider: "openrouter" }), "utf8");
      writeFileSync(projectFile, JSON.stringify({ decision_model_provider: "google" }), "utf8");
      clearSettingsCache();

      const idx = CATEGORIES.findIndex((c) => c.keys.includes("decision_model_id"));
      assert.ok(idx >= 0, "Decision Model category should exist");
      const reg = {
        getModelsOfType: (type: string) =>
          type === "classifier"
            ? [
                { id: "clf-google", provider: "google" },
                { id: "clf-openrouter", provider: "openrouter" },
              ]
            : [],
      } as any;

      const projectItem = buildCategoryItems(idx, projectDir, "project", stubTheme, reg).find(
        (i) => i.id === "decision_model_id",
      )!;
      const projectSubmenu = projectItem.submenu!("", () => {});
      assert.ok(projectSubmenu instanceof PickerSubmenu);
      const projectRendered = stripAnsi(projectSubmenu.render(100).join("\n"));
      assert.match(projectRendered, /gemini-decision-2/);
      assert.match(projectRendered, /clf-google/);
      assert.doesNotMatch(projectRendered, /clf-openrouter/);

      const globalItem = buildCategoryItems(idx, projectDir, "global", stubTheme, reg).find(
        (i) => i.id === "decision_model_id",
      )!;
      const globalSubmenu = globalItem.submenu!("", () => {});
      assert.ok(globalSubmenu instanceof PickerSubmenu);
      const globalRendered = stripAnsi(globalSubmenu.render(100).join("\n"));
      assert.match(globalRendered, /clf-openrouter/);
      assert.doesNotMatch(globalRendered, /gemini-decision-2/);
    });
  });

  it("PickerSubmenu with customInput submits typed custom value after selecting custom sentinel", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    let submitted: string | undefined;
    const submenu = new PickerSubmenu(
      "Select model for decision_model_id",
      [{ value: "gemini-decision-2", label: "gemini-decision-2" }],
      stubTheme,
      (val) => {
        submitted = val;
      },
      "",
      {
        label: "(custom model ID…)",
        description: "Enter a custom Google Decisions REST model ID",
        hint: "Enter custom decision model ID",
      },
    );

    // Move from gemini-decision-2 down to custom sentinel and select it
    submenu.handleInput("\x1b[B");
    submenu.handleInput("\r");

    const inputRendered = stripAnsi(submenu.render(100).join("\n"));
    assert.match(inputRendered, /Enter custom decision model ID/);

    for (const ch of "gemini-decision-3") submenu.handleInput(ch);
    submenu.handleInput("\r");
    assert.equal(submitted, "gemini-decision-3");
  });

  it("SettingsOverlay auto-clears decision_model_id in the same scope when decision_model_provider changes", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir, projectFile, globalFile }) => {
      writeFileSync(
        globalFile,
        JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-global" }),
        "utf8",
      );
      writeFileSync(
        projectFile,
        JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-decision-2" }),
        "utf8",
      );
      clearSettingsCache();

      const reg = {
        getModelsOfType: (type: string) =>
          type === "classifier" ? [{ id: "clf-openrouter", provider: "openrouter" }] : [],
      } as any;
      const overlay = new SettingsOverlay(
        { terminal: { rows: 30 }, requestRender: () => {} } as any,
        stubTheme,
        projectDir,
        reg,
        "project",
        () => {},
        () => {},
        undefined,
        {
          categories: [{ label: "Decision Model", keys: ["decision_model_provider", "decision_model_id"] }],
          authProof: testTuiSettingsProof("settings-tui-decision-model-2060"),
        },
      );
      try {
        assert.match(stripAnsi(overlay.render(120).join("\n")), /gemini-decision-2/);

        // Open decision_model_provider picker (google -> openrouter) and confirm selection
        overlay.handleInput("\r");
        overlay.handleInput("\x1b[B");
        overlay.handleInput("\r");

        const projectSaved = JSON.parse(readFileSync(projectFile, "utf8"));
        assert.equal(projectSaved.decision_model_provider, "openrouter");
        assert.equal(projectSaved.decision_model_id, "");

        const globalSaved = JSON.parse(readFileSync(globalFile, "utf8"));
        assert.equal(globalSaved.decision_model_id, "gemini-global");

        const visibleModelRow = getSettingsListState((overlay as any).settingsList).displayItems.find(
          (i) => i.id === "decision_model_id",
        );
        assert.equal(visibleModelRow?.currentValue, EMPTY_VALUE_SENTINEL);

        const renderedAfter = stripAnsi(overlay.render(120).join("\n"));
        assert.doesNotMatch(renderedAfter, /gemini-decision-2/);
        assert.match(renderedAfter, /\(empty\)/);
      } finally {
        overlay.dispose?.();
      }
    });
  });

  it("SettingsOverlay preserves decision_model_id when re-selecting the same trimmed decision_model_provider", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir, projectFile }) => {
      writeFileSync(
        projectFile,
        JSON.stringify({ decision_model_provider: "  google  ", decision_model_id: "gemini-decision-2" }),
        "utf8",
      );
      clearSettingsCache();

      const reg = {
        getModelsOfType: (type: string) =>
          type === "classifier" ? [{ id: "clf-openrouter", provider: "openrouter" }] : [],
      } as any;
      const overlay = new SettingsOverlay(
        { terminal: { rows: 30 }, requestRender: () => {} } as any,
        stubTheme,
        projectDir,
        reg,
        "project",
        () => {},
        () => {},
        undefined,
        {
          categories: [{ label: "Decision Model", keys: ["decision_model_provider", "decision_model_id"] }],
          authProof: testTuiSettingsProof("settings-tui-decision-model-qodo3"),
        },
      );
      try {
        // Open decision_model_provider picker (preselected at "google") and confirm unchanged provider
        overlay.handleInput("\r");
        overlay.handleInput("\r");

        const projectSaved = JSON.parse(readFileSync(projectFile, "utf8"));
        assert.equal(projectSaved.decision_model_provider, "google");
        assert.equal(projectSaved.decision_model_id, "gemini-decision-2");
      } finally {
        overlay.dispose?.();
      }
    });
  });

  it("SettingsOverlay leaves decision_model_provider paired state unchanged when atomic transaction fails", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    await withIsolatedDirs(({ projectDir, projectFile }) => {
      writeFileSync(
        projectFile,
        JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-decision-2" }),
        "utf8",
      );
      clearSettingsCache();

      const lockPath = `${projectFile}.bak.lock`;
      writeFileSync(lockPath, String(process.pid), "utf8");
      const notifications: Array<{ msg: string; level?: string }> = [];

      const reg = {
        getModelsOfType: (type: string) =>
          type === "classifier" ? [{ id: "clf-openrouter", provider: "openrouter" }] : [],
      } as any;
      const overlay = new SettingsOverlay(
        { terminal: { rows: 30 }, requestRender: () => {} } as any,
        stubTheme,
        projectDir,
        reg,
        "project",
        () => {},
        (msg, level) => notifications.push({ msg, level }),
        undefined,
        {
          categories: [{ label: "Decision Model", keys: ["decision_model_provider", "decision_model_id"] }],
          authProof: testTuiSettingsProof("settings-tui-decision-model-qodo3-atomic"),
        },
      );
      try {
        // Attempt decision_model_provider change (google -> openrouter) while lock is held
        overlay.handleInput("\r");
        overlay.handleInput("\x1b[B");
        overlay.handleInput("\r");

        const rendered = stripAnsi(overlay.render(120).join("\n"));
        assert.match(rendered, /Failed to write settings/);
        assert.match(rendered, /gemini-decision-2/);
        assert.ok(
          notifications.some((n) => n.level === "error" && /Failed to write settings/.test(n.msg)),
          "expected error notification on failed atomic transaction",
        );

        const projectSaved = JSON.parse(readFileSync(projectFile, "utf8"));
        assert.deepEqual(projectSaved, {
          decision_model_provider: "google",
          decision_model_id: "gemini-decision-2",
        });
      } finally {
        rmSync(lockPath, { force: true });
        overlay.dispose?.();
      }
    });
  });
});
