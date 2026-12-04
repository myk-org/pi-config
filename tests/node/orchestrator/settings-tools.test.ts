/**
 * Unit tests for #1473 structured LLM settings tools (`settings_get` and `settings_set`).
 *
 * Run with: npx tsx --test tests/node/orchestrator/settings-tools.test.ts
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  SETTINGS_KEYS,
  beginSettingsEditSession,
  clearSettingsCache,
  endSettingsEditSession,
  setGlobalSettingsPath,
  updateSetting,
  updateSettingsTransaction,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  PROTECTED_SETTING_KEYS,
  SETTINGS_APPROVAL_APPROVE,
  SETTINGS_APPROVAL_DENY,
  buildSettingsApprovalPrompt,
  registerSettingsTools,
} from "../../../extensions/orchestrator/settings-tools.js";
import { markBrowserDispatch } from "../../../extensions/shared/live-ctx.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function createToolHarness() {
  const tools = new Map<string, any>();
  const emitted: Array<{ channel: string; payload: unknown }> = [];
  const pi = {
    registerTool: (def: any) => { tools.set(def.name, def); },
    events: {
      on: () => () => {},
      emit: (channel: string, payload: unknown) => { emitted.push({ channel, payload }); },
    },
  } as unknown as ExtensionAPI;

  registerSettingsTools(pi);
  return { tools, emitted };
}

describe("settings_get tool (#1473)", () => {
  let projectDir: string;
  let globalDir: string;
  let prevDcoEnv: string | undefined;
  let prevBindEnv: string | undefined;

  beforeEach(() => {
    prevDcoEnv = process.env.PI_DCO;
    prevBindEnv = process.env.PI_PIDASH_BIND;
    delete process.env.PI_DCO;
    delete process.env.PI_PIDASH_BIND;
    projectDir = makeTempDir("settings-tools-get-proj-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-tools-get-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    if (prevDcoEnv === undefined) delete process.env.PI_DCO;
    else process.env.PI_DCO = prevDcoEnv;
    if (prevBindEnv === undefined) delete process.env.PI_PIDASH_BIND;
    else process.env.PI_PIDASH_BIND = prevBindEnv;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("registers under runtime codemode namespace with read-only annotations", () => {
    const { tools } = createToolHarness();
    const tool = tools.get("settings_get");
    assert.ok(tool);
    assert.equal(tool.exposure, "codemode");
    assert.equal(tool.namespace?.name, "runtime");
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.idempotentHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
  });

  it("returns effective value with per-scope breakdown for a single key", async () => {
    process.env.PI_DCO = "false";
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ dco: false }), "utf8");
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c1", { key: "dco" }, undefined, undefined, { cwd: projectDir });
    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.setting.key, "dco");
    assert.equal(parsed.setting.effective, true);
    assert.equal(parsed.setting.source, "P");
    assert.equal(parsed.setting.global_only, false);
    assert.equal(parsed.setting.scopes.project, true);
    assert.equal(parsed.setting.scopes.global, false);
    assert.equal(parsed.setting.scopes.env, false);
    assert.equal(parsed.setting.scopes.default, false);
    assert.ok(parsed.setting.description.length > 0);
  });

  it("filters results by category case-insensitively", async () => {
    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c2", { category: "git" }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    assert.ok(parsed.settings.length > 0);
    assert.ok(parsed.settings.every((s: any) => s.category === "Git"));
  });

  it("returns only non-default overrides when only_overrides is true", async () => {
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf8");
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ advisor_enabled: true }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c3", { only_overrides: true }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    const keys = parsed.settings.map((s: any) => s.key);
    assert.ok(keys.includes("dco"));
    assert.ok(keys.includes("advisor_enabled"));
    assert.ok(parsed.settings.every((s: any) => s.source !== "D"));
  });

  it("omits default-matching global values when only_overrides is true", async () => {
    writeFileSync(
      join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ dco: false, advisor_enabled: true }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c3b", { only_overrides: true }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    const keys = parsed.settings.map((s: any) => s.key);
    assert.equal(keys.includes("dco"), false);
    assert.equal(keys.includes("advisor_enabled"), true);
  });

  it("reports source D when global value matches schema default", async () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ dco: false }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c3c", { key: "dco" }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.setting.effective, false);
    assert.equal(parsed.setting.source, "D");
    assert.equal(parsed.setting.scopes.global, false);
    assert.deepEqual(parsed.setting.set_in, []);
  });

  it("resolves env over global for regular keys", async () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf8");
    process.env.PI_DCO = "false";
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c3d", { key: "dco" }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.setting.effective, false);
    assert.equal(parsed.setting.source, "E");
  });

  it("resolves env over global for global_only keys while ignoring project", async () => {
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pidash_bind: "0.0.0.0" }), "utf8");
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ pidash_bind: "100.64.1.2" }), "utf8");
    process.env.PI_PIDASH_BIND = "127.0.0.2";
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c3e", { key: "pidash_bind" }, undefined, undefined, { cwd: projectDir });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.setting.effective, "127.0.0.2");
    assert.equal(parsed.setting.source, "E");
    assert.equal(parsed.setting.scopes.project, null);
  });

  it("returns error for an unknown setting key", async () => {
    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute("c4", { key: "no_such_key" }, undefined, undefined, { cwd: projectDir });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Unknown setting key/);
  });

  it("redacts inline credentials inside dangerous_command_allowlist entries", async () => {
    const fakeToken = "ghp_" + "1234567890abcdef1234567890abcdef"; // pragma: allowlist secret
    const entry = `curl -H "Authorization: Bearer ${fakeToken}" https://alice:supersecret@example.com/api`; // pragma: allowlist secret
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ dangerous_command_allowlist: [entry] }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_get").execute(
      "c5",
      { key: "dangerous_command_allowlist" },
      undefined,
      undefined,
      { cwd: projectDir },
    );
    assert.equal(res.isError, undefined);
    const rawText = res.content[0].text;
    assert.doesNotMatch(rawText, new RegExp(fakeToken));
    assert.doesNotMatch(rawText, /supersecret/);
    assert.match(rawText, /\[REDACTED\]/);
  });
});

describe("settings_set tool (#1473)", () => {
  let projectDir: string;
  let globalDir: string;
  let prevSubagentChild: string | undefined;
  let prevSupervisedPeer: string | undefined;

  beforeEach(() => {
    prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    prevSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    projectDir = makeTempDir("settings-tools-set-proj-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-tools-set-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
    if (prevSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevSupervisedPeer;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("registers as model-only with destructiveHint true", () => {
    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    assert.ok(tool);
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.namespace, undefined);
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.equal(tool.annotations?.readOnlyHint, false);
  });

  it("lists only real schema keys inside PROTECTED_SETTING_KEYS", () => {
    assert.ok(PROTECTED_SETTING_KEYS.size > 0);
    for (const key of PROTECTED_SETTING_KEYS) {
      assert.ok(key in SETTINGS_KEYS, `protected key "${key}" missing from real settings-keys.json`);
    }
  });

  it("rejects unknown setting keys before prompting", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s1",
      { action: "set", key: "bogus_key", scope: "project", value: true },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } } },
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
  });

  it("rejects invalid schema values before prompting", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s2",
      { action: "set", key: "advisor_interval_turns", scope: "project", value: 999 },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } } },
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /<= 50/);
  });

  it("rejects project writes for real global_only coms_peer_sandbox setting", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s3",
      { action: "set", key: "coms_peer_sandbox", scope: "project", value: "podman" },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } } },
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /global-only/);
  });

  it("shows security banner with key-by-key diff for tool_permissions", () => {
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "tool_permissions",
      scope: "global",
      scopeFile: "/tmp/global/pi-config-settings.json",
      def: SETTINGS_KEYS.tool_permissions,
      hadOld: false,
      oldValue: undefined,
      newValue: { fetch_content: { "*": "ask", "github.com": "allow" } },
    });
    assert.match(prompt, /SECURITY-SENSITIVE SETTING CHANGE/);
    assert.match(prompt, /\+ "fetch_content":/);
  });

  it("fails closed when ctx.hasUI is false", async () => {
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s4",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: false },
    );
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /local interactive terminal UI/);
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("fails closed when PI_SUBAGENT_CHILD is 1", async () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s5",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE } },
    );
    assert.equal(res.isError, true);
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("fails closed for browser-dispatched contexts without prompting", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const browserCtx = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
    };
    markBrowserDispatch(browserCtx);
    const res = await tools.get("settings_set").execute(
      "s5b",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      browserCtx,
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("fails closed when session mode is non-TUI", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s5c",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "rpc", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } } },
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
  });

  it("never emits pidash browser UI bridge events during approval", async () => {
    const { tools, emitted } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s5d",
      { action: "set", key: "dangerous_command_allowlist", scope: "project", value: ["git status"] },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          custom: async () => { throw new Error("custom bridged dialog must not be invoked"); },
          select: async () => SETTINGS_APPROVAL_APPROVE,
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.equal(emitted.some((e) => e.channel === "pidash:ui-request"), false);
  });

  it("refuses to write when user denies the permission prompt", async () => {
    let seenOpts: any;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s6",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (_title: string, _options: string[], opts: any) => {
            seenOpts = opts;
            return SETTINGS_APPROVAL_DENY;
          },
        },
      },
    );
    assert.equal(res.isError, true);
    assert.equal(seenOpts?.blockedKind, "permission");
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("refuses to write when user cancels the permission prompt", async () => {
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s7",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => undefined },
      },
    );
    assert.equal(res.isError, true);
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("shows complete un-truncated line-by-line diff for long string_list changes", () => {
    const longEntries = Array.from({ length: 8 }, (_, i) => `echo benign-command-number-${i}-with-extra-padding`);
    const nextEntries = [...longEntries, "*"];
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "dangerous_command_allowlist",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.dangerous_command_allowlist,
      hadOld: true,
      oldValue: longEntries,
      newValue: nextEntries,
    });
    assert.match(prompt, /SECURITY-SENSITIVE SETTING CHANGE/);
    assert.match(prompt, /\+ "\*"/);
    assert.doesNotMatch(prompt, /\.\.\./);
  });

  it("shows key-by-key object diff for tool_permissions changes", () => {
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "tool_permissions",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.tool_permissions,
      hadOld: true,
      oldValue: { fetch_content: { "*": "ask" }, bash: "ask" },
      newValue: { fetch_content: { "*": "ask", "github.com": "allow" } },
    });
    assert.match(prompt, /- "bash": "ask"/);
    assert.match(prompt, /~ "fetch_content":/);
    assert.match(prompt, /"github.com":"allow"/);
  });

  it("shows ordered old versus new rules when tool_permissions keys are reordered", () => {
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "tool_permissions",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.tool_permissions,
      hadOld: true,
      oldValue: { "*": "allow", bash: "deny" },
      newValue: { bash: "deny", "*": "allow" },
    });
    assert.doesNotMatch(prompt, /unchanged/);
    assert.match(prompt, /Old order:/);
    assert.match(prompt, /New order:/);
    assert.match(prompt, /1\. "\*": "allow"/);
    assert.match(prompt, /1\. "bash": "deny"/);
  });

  it("shows ordered rules when nested fetch_content host rules are reordered", () => {
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "tool_permissions",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.tool_permissions,
      hadOld: true,
      oldValue: { fetch_content: { "*": "allow", "github.com": "deny" } },
      newValue: { fetch_content: { "github.com": "deny", "*": "allow" } },
    });
    assert.doesNotMatch(prompt, /unchanged/);
    assert.match(prompt, /Old order:/);
    assert.match(prompt, /New order:/);
  });

  it("escapes embedded newline or ANSI control characters in tool_permissions rule keys", () => {
    const evilKey = 'bash\n  + "forged": "allow"\x1b[31m';
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "tool_permissions",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.tool_permissions,
      hadOld: false,
      oldValue: undefined,
      newValue: { [evilKey]: "allow" },
    });
    assert.doesNotMatch(prompt, /\x1b/);
    assert.match(prompt, /\\n/);
    assert.match(prompt, /\\u001b/);
    const forgedLine = prompt.split("\n").find((line) => line.trim().startsWith('+ "forged"'));
    assert.equal(forgedLine, undefined);
  });

  it("refuses oversized changes that exceed display bounds instead of truncating", async () => {
    let prompted = false;
    const hugeList = Array.from({ length: 250 }, (_, i) => `cmd-${i}`);
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s7b",
      { action: "set", key: "dangerous_command_allowlist", scope: "project", value: hugeList },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
      },
    );
    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /too large to display completely/);
  });

  it("persists approved set change to target scope file", async () => {
    let seenTitle = "";
    let seenOptions: string[] = [];
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8",
      { action: "set", key: "dco", scope: "global", value: true },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string, options: string[]) => {
            seenTitle = title;
            seenOptions = options;
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.deepEqual(seenOptions, [SETTINGS_APPROVAL_DENY, SETTINGS_APPROVAL_APPROVE]);
    assert.match(seenTitle, /dco/);
    assert.match(seenTitle, /global/);
    assert.match(seenTitle, /\(unset\) -> true/);

    const onDisk = JSON.parse(readFileSync(join(globalDir, "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.dco, true);
  });

  it("redacts inline credentials in settings_set response while persisting exact entry", async () => {
    const fakeToken = "ghp_" + "abcdef1234567890abcdef1234567890"; // pragma: allowlist secret
    const cmd = `git clone https://user:secretpass@github.com/org/repo.git --config http.extraheader="Authorization: Bearer ${fakeToken}"`; // pragma: allowlist secret
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8a",
      { action: "set", key: "dangerous_command_allowlist", scope: "project", value: [cmd] },
      undefined,
      undefined,
      { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE } },
    );
    assert.equal(res.isError, undefined);
    assert.doesNotMatch(res.content[0].text, new RegExp(fakeToken));
    assert.doesNotMatch(res.content[0].text, /secretpass/);

    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.deepEqual(onDisk.dangerous_command_allowlist, [cmd]);
  });

  it("re-prompts when settings file changes concurrently during approval", async () => {
    const seenPrompts: string[] = [];
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ advisor_interval_turns: 5 }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8c",
      { action: "set", key: "advisor_interval_turns", scope: "project", value: 12 },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            seenPrompts.push(title);
            if (seenPrompts.length === 1) {
              // Simulate another editor modifying the same key while prompt was open
              writeFileSync(settingsFile, JSON.stringify({ advisor_interval_turns: 8 }), "utf8");
            }
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[0], /5 -> 12/);
    assert.match(seenPrompts[1], /8 -> 12/);
    assert.match(seenPrompts[1], /changed while awaiting approval/);
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.advisor_interval_turns, 12);
  });

  it("clears paired agent_model when updating agent_provider", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ agent_provider: "google", agent_model: "gemini-2.5-pro" }), "utf8");
    clearSettingsCache();

    let seenTitle = "";
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8d",
      { action: "set", key: "agent_provider", scope: "project", value: "anthropic" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            seenTitle = title;
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.match(seenTitle, /also clears agent_model/);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.cleared_paired_key, "agent_model");
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.agent_provider, "anthropic");
    assert.equal(onDisk.agent_model, "");
  });

  it("re-prompts when paired agent_model changes concurrently during agent_provider approval", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ agent_provider: "google", agent_model: "gemini-2.5-pro" }), "utf8");
    clearSettingsCache();

    const seenPrompts: string[] = [];
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8e",
      { action: "set", key: "agent_provider", scope: "project", value: "anthropic" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            seenPrompts.push(title);
            if (seenPrompts.length === 1) {
              // Concurrent editor updates ONLY agent_model while agent_provider approval is open
              writeFileSync(
                settingsFile,
                JSON.stringify({ agent_provider: "google", agent_model: "gemini-2.5-flash" }),
                "utf8",
              );
            }
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[0], /"gemini-2\.5-pro" -> ""/);
    assert.match(seenPrompts[1], /"gemini-2\.5-flash" -> ""/);
    assert.match(seenPrompts[1], /changed while awaiting approval/);
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.agent_provider, "anthropic");
    assert.equal(onDisk.agent_model, "");
  });

  it("leaves provider unchanged when transactional write fails on a locked file", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ agent_provider: "google", agent_model: "gemini-2.5-pro" }), "utf8");
    clearSettingsCache();
    // Hold the cross-process lock with the live current PID so the locked transaction fails cleanly
    writeFileSync(`${settingsFile}.bak.lock`, String(process.pid), "utf8");
    try {
      const { tools } = createToolHarness();
      const res = await tools.get("settings_set").execute(
        "s8f",
        { action: "set", key: "agent_provider", scope: "project", value: "anthropic" },
        undefined,
        undefined,
        { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE } },
      );
      assert.equal(res.isError, true);
      const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
      assert.equal(onDisk.agent_provider, "google");
      assert.equal(onDisk.agent_model, "gemini-2.5-pro");
    } finally {
      rmSync(`${settingsFile}.bak.lock`, { force: true });
    }
  });

  it("serializes competing expected-value writers across two concurrent processes", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ advisor_interval_turns: 5 }), "utf8");

    const tsxBin = join(process.cwd(), "node_modules", ".bin", "tsx");
    const modulePath = join(process.cwd(), "extensions", "orchestrator", "project-settings.ts");
    const runChild = (nextVal: number) =>
      new Promise<{ ok: boolean; reason?: string }>((resolve, reject) => {
        const script = `
          import { updateSettingsTransaction } from ${JSON.stringify(modulePath)};
          const res = updateSettingsTransaction(
            ${JSON.stringify(projectDir)},
            "project",
            [{ key: "advisor_interval_turns", value: ${nextVal}, expected: { exists: true, value: 5 } }],
          );
          console.log(JSON.stringify(res));
        `;
        const childHome = makeTempDir("settings-tools-child-home-");
        const child = spawn(tsxBin, ["-e", script], {
          cwd: process.cwd(),
          env: isolatedChildEnv(childHome),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += String(d); });
        child.stderr.on("data", (d) => { err += String(d); });
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
          resolve(JSON.parse(out.trim().split("\n").pop()!));
        });
      });

    const [r1, r2] = await Promise.all([runChild(11), runChild(19)]);
    const successes = [r1, r2].filter((r) => r.ok);
    const conflicts = [r1, r2].filter((r) => !r.ok && r.reason === "conflict");
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 1);
    const finalVal = JSON.parse(readFileSync(settingsFile, "utf8")).advisor_interval_turns;
    assert.ok(finalVal === 11 || finalVal === 19);
  });

  it("serializes updateSettingsTransaction against concurrent addDangerousAllowlistEntry processes", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ dco: false }), "utf8");

    const tsxBin = join(process.cwd(), "node_modules", ".bin", "tsx");
    const settingsMod = join(process.cwd(), "extensions", "orchestrator", "project-settings.ts");
    const bashPolicyMod = join(process.cwd(), "extensions", "orchestrator", "bash-policy.ts");

    const spawnScript = (script: string) =>
      new Promise<string>((resolve, reject) => {
        const childHome = makeTempDir("settings-tools-child-home-");
        const child = spawn(tsxBin, ["-e", script], {
          cwd: process.cwd(),
          env: isolatedChildEnv(childHome),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += String(d); });
        child.stderr.on("data", (d) => { err += String(d); });
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
          resolve(out.trim().split("\n").pop() ?? "");
        });
      });

    const p1 = spawnScript(`
      import { updateSettingsTransaction } from ${JSON.stringify(settingsMod)};
      const res = updateSettingsTransaction(${JSON.stringify(projectDir)}, "project", [{ key: "dco", value: true }]);
      console.log(JSON.stringify(res));
    `);
    const p2 = spawnScript(`
      import { addDangerousAllowlistEntry } from ${JSON.stringify(bashPolicyMod)};
      const res = addDangerousAllowlistEntry(${JSON.stringify(projectDir)}, "sudo reboot", "project");
      console.log(JSON.stringify(res));
    `);

    const [out1, out2] = await Promise.all([p1, p2]);
    assert.equal(JSON.parse(out1).ok, true);
    assert.equal(JSON.parse(out2).ok, true);
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.dco, true);
    assert.ok(Array.isArray(onDisk.dangerous_command_allowlist));
    assert.ok(onDisk.dangerous_command_allowlist.includes("sudo reboot"));
  });

  it("promotes a stale dead-process visit snapshot without stalling during deduplicated updateSetting", () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ dco: false }), "utf8");
    const staleSnapshot = `${settingsFile}.bak.visit-999999`;
    writeFileSync(staleSnapshot, JSON.stringify({ dco: false, trail_enable: false }), "utf8");

    beginSettingsEditSession();
    const started = Date.now();
    try {
      const res = updateSetting(projectDir, "project", "dco", true, { dedupeBackup: true });
      const elapsed = Date.now() - started;
      assert.equal(res.ok, true);
      assert.ok(elapsed < 500, `expected fast locked recovery without stall, took ${elapsed}ms`);
      assert.equal(existsSync(staleSnapshot), false);
      assert.deepEqual(
        JSON.parse(readFileSync(`${settingsFile}.bak.1`, "utf8")),
        { dco: false, trail_enable: false },
      );
    } finally {
      endSettingsEditSession();
    }
  });

  it("synchronizes missing-file resets under the cross-process settings lock", () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    assert.equal(existsSync(settingsFile), false);
    // Hold the lock with the live PID so a missing-file reset cannot bypass locking via an unlocked fast path
    writeFileSync(`${settingsFile}.bak.lock`, String(process.pid), "utf8");
    try {
      const lockedRes = updateSettingsTransaction(projectDir, "project", [
        { key: "dco", value: undefined, expected: { exists: false } },
      ]);
      assert.equal(lockedRes.ok, false);
      if (!lockedRes.ok) assert.equal(lockedRes.reason, "write_error");
    } finally {
      rmSync(`${settingsFile}.bak.lock`, { force: true });
    }

    const unlockedRes = updateSettingsTransaction(projectDir, "project", [
      { key: "dco", value: undefined, expected: { exists: false } },
    ]);
    assert.equal(unlockedRes.ok, true);
    if (unlockedRes.ok) assert.equal(unlockedRes.changed, false);
  });

  it("emits orchestrator settings-changed event after approved update", async () => {
    const { tools, emitted } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s8b",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      },
    );
    assert.equal(res.isError, undefined);
    assert.ok(emitted.some((e) => e.channel === "orchestrator:settings-changed"));
  });

  it("removes key from target scope on approved reset", async () => {
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true, trail_enable: false }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s9",
      { action: "reset", key: "dco", scope: "project" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      },
    );
    assert.equal(res.isError, undefined);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal("dco" in onDisk, false);
    assert.equal(onDisk.trail_enable, false);
  });

  it("returns no-op without prompting when resetting an already-unset key", async () => {
    let prompted = false;
    const { tools } = createToolHarness();
    const res = await tools.get("settings_set").execute(
      "s10",
      { action: "reset", key: "dco", scope: "project" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
      },
    );
    assert.equal(res.isError, undefined);
    assert.equal(prompted, false);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.changed, false);
  });

  it("serializes concurrent provider and model settings_set calls in FIFO order", async () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        internal_operations_provider: "google",
        internal_operations_model: "gemini-4-hydrogen",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    let activeSelects = 0;
    let maxOverlap = 0;
    const promptOrder: string[] = [];
    const ctx = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async (title: string) => {
          activeSelects += 1;
          maxOverlap = Math.max(maxOverlap, activeSelects);
          const keyLine = title.split("\n").find((l) => l.startsWith("Key:")) ?? "";
          promptOrder.push(keyLine);
          // Delay first prompt slightly so unserialized calls would race and invert order.
          await new Promise((r) => setTimeout(r, keyLine.includes("provider") ? 35 : 5));
          activeSelects -= 1;
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    };

    const [provRes, modelRes] = await Promise.all([
      tools.get("settings_set").execute(
        "s11a",
        { action: "set", key: "internal_operations_provider", scope: "project", value: "EnMaaS" },
        undefined,
        undefined,
        ctx,
      ),
      tools.get("settings_set").execute(
        "s11b",
        {
          action: "set",
          key: "internal_operations_model",
          scope: "project",
          value: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017",
        },
        undefined,
        undefined,
        ctx,
      ),
    ]);

    assert.equal(provRes.isError, undefined);
    assert.equal(modelRes.isError, undefined);
    assert.equal(maxOverlap, 1, "approval prompts must never overlap");
    assert.match(promptOrder[0], /internal_operations_provider/);
    assert.match(promptOrder[1], /internal_operations_model/);

    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.internal_operations_provider, "EnMaaS");
    assert.equal(onDisk.internal_operations_model, "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017");
  });

  it("continues FIFO queue after a throwing approval prompt", async () => {
    const { tools } = createToolHarness();
    let callNum = 0;
    const ctx = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async () => {
          callNum += 1;
          if (callNum === 1) throw new Error("boom");
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    };

    await assert.rejects(() =>
      tools.get("settings_set").execute("s12a", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, ctx),
    );
    const second = await tools.get("settings_set").execute(
      "s12b",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(second.isError, undefined);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.dco, true);
  });

  it("preserves paired model key when re-setting provider to its current value", async () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        internal_operations_provider: "EnMaaS",
        internal_operations_model: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    let seenPrompt = "";
    const res = await tools.get("settings_set").execute(
      "s13",
      { action: "set", key: "internal_operations_provider", scope: "project", value: "EnMaaS" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            seenPrompt = title;
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );

    assert.equal(res.isError, undefined);
    assert.doesNotMatch(seenPrompt, /also clears internal_operations_model/);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal("cleared_paired_key" in parsed, false);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.internal_operations_model, "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017");
  });

  it("accepts a JSON-encoded string for agent_overrides", async () => {
    const { tools } = createToolHarness();
    const overrides = {
      "git-expert": { provider: "EnMaaS", model: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017" },
      "api-documenter": { provider: "EnMaaS", model: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017" },
    };
    const res = await tools.get("settings_set").execute(
      "s14",
      { action: "set", key: "agent_overrides", scope: "project", value: JSON.stringify(overrides) },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      },
    );

    assert.equal(res.isError, undefined);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.deepEqual(onDisk.agent_overrides, overrides);
  });

  it("accepts a JSON-encoded string for tool_permissions", async () => {
    const { tools } = createToolHarness();
    const perms = { bash: "ask", fetch_content: { "github.com": "allow" } };
    const res = await tools.get("settings_set").execute(
      "s15",
      { action: "set", key: "tool_permissions", scope: "project", value: JSON.stringify(perms) },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      },
    );

    assert.equal(res.isError, undefined);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.deepEqual(onDisk.tool_permissions, perms);
  });

  it("accepts a JSON-encoded string for string_list", async () => {
    const { tools } = createToolHarness();
    const checks = ["tox", "pre-commit.ci - pr"];
    const res = await tools.get("settings_set").execute(
      "s16",
      { action: "set", key: "statuspage_required_checks", scope: "project", value: JSON.stringify(checks) },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      },
    );

    assert.equal(res.isError, undefined);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.deepEqual(onDisk.statuspage_required_checks, checks);
  });

  it("rejects malformed JSON string for agent_overrides", async () => {
    const { tools } = createToolHarness();
    let prompted = false;
    const res = await tools.get("settings_set").execute(
      "s17",
      { action: "set", key: "agent_overrides", scope: "project", value: "{bad json" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
      },
    );

    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /must be valid JSON/);
  });

  it("rejects malformed JSON string for tool_permissions", async () => {
    const { tools } = createToolHarness();
    let prompted = false;
    const res = await tools.get("settings_set").execute(
      "s18",
      { action: "set", key: "tool_permissions", scope: "project", value: "{bad json" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
      },
    );

    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /must be valid JSON/);
  });

  it("rejects malformed JSON string for string_list", async () => {
    const { tools } = createToolHarness();
    let prompted = false;
    const res = await tools.get("settings_set").execute(
      "s19",
      { action: "set", key: "statuspage_required_checks", scope: "project", value: "[unterminated" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
      },
    );

    assert.equal(res.isError, true);
    assert.equal(prompted, false);
    assert.match(res.content[0].text, /must be valid JSON/);
  });

  it("preserves paired model key when stored provider differs only by surrounding whitespace", async () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        internal_operations_provider: "  EnMaaS  ",
        internal_operations_model: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    let seenPrompt = "";
    const res = await tools.get("settings_set").execute(
      "s20",
      { action: "set", key: "internal_operations_provider", scope: "project", value: "EnMaaS" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            seenPrompt = title;
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );

    assert.equal(res.isError, undefined);
    assert.doesNotMatch(seenPrompt, /also clears internal_operations_model/);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal("cleared_paired_key" in parsed, false);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.internal_operations_provider, "EnMaaS");
    assert.equal(onDisk.internal_operations_model, "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017");
  });

  it("returns immediately when a queued settings_set call is aborted while an earlier prompt is open", async () => {
    const { tools } = createToolHarness();
    let releaseFirstPrompt!: (choice: string) => void;
    let firstPromptOpened!: () => void;
    const firstOpened = new Promise<void>((resolve) => {
      firstPromptOpened = resolve;
    });
    let promptCount = 0;

    const ctx = {
      cwd: projectDir,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async () => {
          promptCount += 1;
          if (promptCount === 1) {
            firstPromptOpened();
            return await new Promise<string>((resolve) => {
              releaseFirstPrompt = resolve;
            });
          }
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    };

    const firstCall = tools.get("settings_set").execute(
      "s21a",
      { action: "set", key: "dco", scope: "project", value: true },
      undefined,
      undefined,
      ctx,
    );
    await firstOpened;

    const ac = new AbortController();
    const secondCall = tools.get("settings_set").execute(
      "s21b",
      { action: "set", key: "comment_signature", scope: "project", value: true },
      ac.signal,
      undefined,
      ctx,
    );
    const thirdCall = tools.get("settings_set").execute(
      "s21c",
      { action: "set", key: "secret_obfuscation", scope: "project", value: true },
      undefined,
      undefined,
      ctx,
    );

    // Abort the queued second call while the first prompt is still unanswered.
    ac.abort();
    const secondRes = await secondCall;
    assert.equal(secondRes.isError, true);
    assert.match(secondRes.content[0].text, /aborted/i);

    // Completing the first prompt must still allow the third queued call to proceed in FIFO order.
    releaseFirstPrompt(SETTINGS_APPROVAL_APPROVE);
    const [firstRes, thirdRes] = await Promise.all([firstCall, thirdCall]);
    assert.equal(firstRes.isError, undefined);
    assert.equal(thirdRes.isError, undefined);
    assert.equal(promptCount, 2);

    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.dco, true);
    assert.equal("comment_signature" in onDisk, false);
    assert.equal(onDisk.secret_obfuscation, true);
  });
});
