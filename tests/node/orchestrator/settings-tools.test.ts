/**
 * Unit tests for #1473 structured LLM settings tools (`settings_get` and `settings_set`).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  SETTINGS_KEYS,
  beginSettingsEditSession,
  clearSettingsCache,
  endSettingsEditSession,
  setGlobalSettingsPath,
  getEffectiveSettingsLayers,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  testMutateSetting as updateSetting,
  testMutateSettingsTransaction as updateSettingsTransaction,
} from "../helpers/settings-auth.js";
import { clearTrackedSettingsCache } from "../../../extensions/orchestrator/bash-policy.js";
import { clearRestrictedFoldersFloor, loadRestrictedFolders } from "../../../extensions/orchestrator/restricted-folders.js";
import {
  PROTECTED_SETTING_KEYS,
  SETTINGS_APPROVAL_APPROVE,
  SETTINGS_APPROVAL_DENY,
  buildSettingsApprovalPrompt,
  buildSettingBreakdown,
  registerSettingsTools,
} from "../../../extensions/orchestrator/settings-tools.js";
import { markBrowserDispatch } from "../../../extensions/shared/live-ctx.js";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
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

  it("registers under runtime codemode namespace and resolves scopes, env precedence, global_only, filters, and unknown keys", async () => {
    const { tools } = createToolHarness();
    const tool = tools.get("settings_get");
    assert.equal(tool.exposure, "codemode");
    assert.equal(tool.namespace?.name, "runtime");
    assert.equal(tool.annotations?.readOnlyHint, true);

    // Unknown key error
    const errRes = await tool.execute("c-err", { key: "no_such_key" }, undefined, undefined, { cwd: projectDir });
    assert.equal(errRes.isError, true);

    // Default-matching global value reports source D and is omitted from only_overrides
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ dco: false, advisor_enabled: true }), "utf8");
    clearSettingsCache();
    const defRes = JSON.parse((await tool.execute("c1", { key: "dco" }, undefined, undefined, { cwd: projectDir })).content[0].text);
    assert.equal(defRes.setting.source, "D");
    const overRes = JSON.parse((await tool.execute("c2", { only_overrides: true }, undefined, undefined, { cwd: projectDir })).content[0].text);
    const overKeys = overRes.settings.map((s: any) => s.key);
    assert.equal(overKeys.includes("dco"), false);
    assert.equal(overKeys.includes("advisor_enabled"), true);

    // Category filter (case-insensitive)
    const catRes = JSON.parse((await tool.execute("c3", { category: "git & review" }, undefined, undefined, { cwd: projectDir })).content[0].text);
    assert.ok(catRes.settings.length > 0 && catRes.settings.every((s: any) => s.category === "Git & Review"));

    // Env beats global; project beats env for regular keys; global_only ignores project
    process.env.PI_DCO = "true";
    process.env.PI_PIDASH_BIND = "127.0.0.2";
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pidash_bind: "0.0.0.0" }), "utf8");
    clearSettingsCache();
    assert.equal(JSON.parse((await tool.execute("c4", { key: "dco" }, undefined, undefined, { cwd: projectDir })).content[0].text).setting.source, "E");
    const bindRes = JSON.parse((await tool.execute("c5", { key: "pidash_bind" }, undefined, undefined, { cwd: projectDir })).content[0].text);
    assert.equal(bindRes.setting.effective, "127.0.0.2");
    assert.equal(bindRes.setting.scopes.project, null);

    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: false }), "utf8");
    clearSettingsCache();
    const projRes = JSON.parse((await tool.execute("c6", { key: "dco" }, undefined, undefined, { cwd: projectDir })).content[0].text);
    assert.equal(projRes.setting.source, "P");
    assert.equal(projRes.setting.effective, false);
  });

  it("redacts inline credentials inside dangerous_command_allowlist entries", async () => {
    const fakeToken = "ghp_" + "1234567890abcdef1234567890abcdef"; // pragma: allowlist secret
    const entry = `curl -H "Authorization: Bearer ${fakeToken}" https://alice:supersecret@example.com/api`; // pragma: allowlist secret
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dangerous_command_allowlist: [entry] }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const rawText = (await tools.get("settings_get").execute("c5", { key: "dangerous_command_allowlist" }, undefined, undefined, { cwd: projectDir })).content[0].text;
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

  it("registers as model-only destructive tool with valid PROTECTED_SETTING_KEYS and rejects invalid/global_only/oversized inputs before prompting", async () => {
    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.namespace, undefined);
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.ok(PROTECTED_SETTING_KEYS.size > 0);
    for (const key of PROTECTED_SETTING_KEYS) assert.ok(key in SETTINGS_KEYS);

    let prompted = false;
    const ctx = { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } } };
    const invalidInputs = [
      { action: "set", key: "bogus_key", scope: "project", value: true },
      { action: "set", key: "advisor_interval_turns", scope: "project", value: 999 },
      { action: "set", key: "coms_peer_sandbox", scope: "project", value: "podman" },
      { action: "set", key: "dangerous_command_allowlist", scope: "project", value: Array.from({ length: 250 }, (_, i) => `cmd-${i}`) },
      { action: "set", key: "agent_overrides", scope: "project", value: "{bad json" },
      { action: "set", key: "tool_permissions", scope: "project", value: "{bad json" },
      { action: "set", key: "statuspage_required_checks", scope: "project", value: "[unterminated" },
    ];
    for (const input of invalidInputs) {
      const res = await tool.execute("s-inv", input, undefined, undefined, ctx);
      assert.equal(res.isError, true, `expected error for ${input.key}`);
    }
    assert.equal(prompted, false);
  });

  it("fails closed in headless, subagent, browser-dispatched, and non-TUI contexts, and on deny/cancel without bridging UI", async () => {
    const { tools, emitted } = createToolHarness();
    const tool = tools.get("settings_set");
    let prompted = false;
    const baseUi = { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } };

    // hasUI: false
    assert.equal((await tool.execute("s1", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, { cwd: projectDir, hasUI: false })).isError, true);
    // mode: rpc
    assert.equal((await tool.execute("s2", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, { cwd: projectDir, hasUI: true, mode: "rpc", ui: baseUi })).isError, true);
    // browser-dispatched
    const browserCtx = { cwd: projectDir, hasUI: true, mode: "tui", ui: baseUi };
    markBrowserDispatch(browserCtx);
    assert.equal((await tool.execute("s3", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, browserCtx)).isError, true);
    // subagent child
    process.env.PI_SUBAGENT_CHILD = "1";
    assert.equal((await tool.execute("s4", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, { cwd: projectDir, hasUI: true, mode: "tui", ui: baseUi })).isError, true);
    delete process.env.PI_SUBAGENT_CHILD;
    assert.equal(prompted, false);

    // Deny and cancel refuse write
    for (const choice of [SETTINGS_APPROVAL_DENY, undefined]) {
      const res = await tool.execute("s5", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, {
        cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => choice },
      });
      assert.equal(res.isError, true);
    }
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);

    // Approved protected change never uses bridged custom dialog
    const okRes = await tool.execute("s6", { action: "set", key: "dangerous_command_allowlist", scope: "project", value: ["git status"] }, undefined, undefined, {
      cwd: projectDir, hasUI: true, mode: "tui",
      ui: { custom: async () => { throw new Error("must not invoke custom"); }, select: async () => SETTINGS_APPROVAL_APPROVE },
    });
    assert.equal(okRes.isError, undefined);
    assert.equal(emitted.some((e) => e.channel === "pidash:ui-request"), false);
  });

  it("renders un-truncated security diffs, order changes, and escaped control chars in approval prompts", () => {
    const longEntries = Array.from({ length: 8 }, (_, i) => `echo benign-command-${i}`);
    const listPrompt = buildSettingsApprovalPrompt({
      action: "set", key: "dangerous_command_allowlist", scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json", def: SETTINGS_KEYS.dangerous_command_allowlist,
      hadOld: true, oldValue: longEntries, newValue: [...longEntries, "*"],
    });
    assert.match(listPrompt, /SECURITY-SENSITIVE SETTING CHANGE/);
    assert.match(listPrompt, /\+ "\*"/);
    assert.doesNotMatch(listPrompt, /\.\.\./);

    const reorderPrompt = buildSettingsApprovalPrompt({
      action: "set", key: "tool_permissions", scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json", def: SETTINGS_KEYS.tool_permissions,
      hadOld: true,
      oldValue: { "*": "allow", bash: "deny" },
      newValue: { bash: "deny", "*": "allow" },
    });
    assert.match(reorderPrompt, /Old order:/);
    assert.match(reorderPrompt, /New order:/);

    const evilPrompt = buildSettingsApprovalPrompt({
      action: "set", key: "tool_permissions", scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json", def: SETTINGS_KEYS.tool_permissions,
      hadOld: false, oldValue: undefined,
      newValue: { ['bash\n  + "forged": "allow"\x1b[31m']: "allow" },
    });
    assert.doesNotMatch(evilPrompt, /\x1b/);
    assert.match(evilPrompt, /\\n/);
    assert.equal(evilPrompt.split("\n").find((l) => l.trim().startsWith('+ "forged"')), undefined);
  });

  it("marks protected_branches_exclude as a protected setting key with security approval banner", () => {
    assert.equal(PROTECTED_SETTING_KEYS.has("protected_branches_exclude"), true);
    const prompt = buildSettingsApprovalPrompt({
      action: "set",
      key: "protected_branches_exclude",
      scope: "project",
      scopeFile: "/tmp/proj/.pi/pi-config-settings.json",
      def: SETTINGS_KEYS.protected_branches_exclude,
      hadOld: false,
      oldValue: undefined,
      newValue: ["dev"],
    });
    assert.match(prompt, /SECURITY-SENSITIVE SETTING CHANGE/);
    assert.match(prompt, /\+ "dev"/);
  });

  it("persists approved set/reset/JSON-encoded structured settings, emits settings-changed, and redacts credentials in response", async () => {
    const { tools, emitted } = createToolHarness();
    const tool = tools.get("settings_set");
    const approveCtx = { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE } };

    // Set + reset + no-op reset
    assert.equal((await tool.execute("s1", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, approveCtx)).isError, undefined);
    assert.ok(emitted.some((e) => e.channel === "orchestrator:settings-changed"));
    assert.equal((await tool.execute("s2", { action: "reset", key: "dco", scope: "project" }, undefined, undefined, approveCtx)).isError, undefined);
    assert.equal("dco" in JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8")), false);

    let prompted = false;
    const noopRes = await tool.execute("s3", { action: "reset", key: "dco", scope: "project" }, undefined, undefined, {
      cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => { prompted = true; return SETTINGS_APPROVAL_APPROVE; } },
    });
    assert.equal(prompted, false);
    assert.equal(JSON.parse(noopRes.content[0].text).changed, false);

    // JSON-encoded strings accepted for structured keys
    const structured: Array<[string, unknown]> = [
      ["agent_overrides", { "docs-fetcher": { provider: "example-provider", model: "m1" } }],
      ["tool_permissions", { bash: "ask", fetch_content: { "github.com": "allow" } }],
      ["statuspage_required_checks", ["tox", "pre-commit.ci - pr"]],
    ];
    for (const [key, val] of structured) {
      const res = await tool.execute(`s-${key}`, { action: "set", key, scope: "project", value: JSON.stringify(val) }, undefined, undefined, approveCtx);
      assert.equal(res.isError, undefined, key);
      assert.deepEqual(JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"))[key], val);
    }

    // Inline credential redacted in response but exact entry persisted
    const fakeToken = "ghp_" + "abcdef1234567890abcdef1234567890"; // pragma: allowlist secret
    const cmd = `git clone https://user:secretpass@github.com/org/repo.git --config http.extraheader="Authorization: Bearer ${fakeToken}"`; // pragma: allowlist secret
    const credRes = await tool.execute("s-cred", { action: "set", key: "dangerous_command_allowlist", scope: "project", value: [cmd] }, undefined, undefined, approveCtx);
    assert.doesNotMatch(credRes.content[0].text, new RegExp(fakeToken));
    assert.deepEqual(JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8")).dangerous_command_allowlist, [cmd]);
  });

  it("handles paired provider/model clearing, same-value preservation (including whitespace), concurrent edit re-prompt, and lock failures", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ agent_provider: "  google  ", agent_model: "gemini-2.5-pro" }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");

    // Re-setting provider to same trimmed value preserves paired model
    const sameRes = await tool.execute("s-same", { action: "set", key: "agent_provider", scope: "project", value: "google" }, undefined, undefined, {
      cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
    });
    assert.equal("cleared_paired_key" in JSON.parse(sameRes.content[0].text), false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).agent_model, "gemini-2.5-pro");

    // Changing provider with concurrent edit to agent_model re-prompts and clears paired model
    const prompts: string[] = [];
    const changeRes = await tool.execute("s-chg", { action: "set", key: "agent_provider", scope: "project", value: "anthropic" }, undefined, undefined, {
      cwd: projectDir, hasUI: true, mode: "tui",
      ui: {
        select: async (title: string) => {
          prompts.push(title);
          if (prompts.length === 1) {
            writeFileSync(settingsFile, JSON.stringify({ agent_provider: "google", agent_model: "gemini-2.5-flash" }), "utf8");
          }
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    });
    assert.equal(changeRes.isError, undefined);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /changed while awaiting approval/);
    const after = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(after.agent_provider, "anthropic");
    assert.equal(after.agent_model, "");

    // Locked file fails closed without modifying disk
    writeFileSync(`${settingsFile}.bak.lock`, String(process.pid), "utf8");
    try {
      const locked = await tool.execute("s-lock", { action: "set", key: "agent_provider", scope: "project", value: "openai" }, undefined, undefined, {
        cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE },
      });
      assert.equal(locked.isError, true);
      assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).agent_provider, "anthropic");
    } finally {
      rmSync(`${settingsFile}.bak.lock`, { force: true });
    }
  });

  it("settings_set auto-clears decision_model_id when decision_model_provider changes (#2060)", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-2.5-flash" }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    const prompts: string[] = [];
    const res = await tool.execute(
      "s-dm-chg",
      { action: "set", key: "decision_model_provider", scope: "project", value: "openai" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            prompts.push(title);
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );

    assert.equal(res.isError, undefined);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Side-effect: also clears decision_model_id/);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.cleared_paired_key, "decision_model_id");
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.decision_model_provider, "openai");
    assert.equal(onDisk.decision_model_id, "");
  });

  it("settings_set preserves decision_model_id when decision_model_provider matches trimmed value (#2060)", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "  google  ", decision_model_id: "gemini-2.5-flash" }),
      "utf8",
    );
    clearSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    const prompts: string[] = [];
    const res = await tool.execute(
      "s-dm-same",
      { action: "set", key: "decision_model_provider", scope: "project", value: "google" },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async (title: string) => {
            prompts.push(title);
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );

    assert.equal(res.isError, undefined);
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /decision_model_id/);
    const payload = JSON.parse(res.content[0].text);
    assert.equal("cleared_paired_key" in payload, false);
    const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(onDisk.decision_model_id, "gemini-2.5-flash");
  });

  it("serializes concurrent settings_set calls in FIFO order, recovers from prompt throws, and honors queued abort signals", async () => {
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({
      internal_operations_provider: "google",
      internal_operations_model: "gemini-4-hydrogen",
    }), "utf8");
    clearSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    let active = 0;
    let maxOverlap = 0;
    const order: string[] = [];
    const ctx = {
      cwd: projectDir, hasUI: true, mode: "tui",
      ui: {
        select: async (title: string) => {
          active += 1;
          maxOverlap = Math.max(maxOverlap, active);
          const keyLine = title.split("\n").find((l) => l.startsWith("Key:")) ?? "";
          order.push(keyLine);
          await new Promise((r) => setTimeout(r, keyLine.includes("provider") ? 25 : 5));
          active -= 1;
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    };

    const [p1, p2] = await Promise.all([
      tool.execute("f1", { action: "set", key: "internal_operations_provider", scope: "project", value: "example-provider" }, undefined, undefined, ctx),
      tool.execute("f2", { action: "set", key: "internal_operations_model", scope: "project", value: "m-next" }, undefined, undefined, ctx),
    ]);
    assert.equal(p1.isError, undefined);
    assert.equal(p2.isError, undefined);
    assert.equal(maxOverlap, 1);
    assert.match(order[0], /internal_operations_provider/);
    assert.match(order[1], /internal_operations_model/);
    const onDisk = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(onDisk.internal_operations_model, "m-next");

    // Recover after throwing prompt + abort queued call
    let release!: (c: string) => void;
    let opened!: () => void;
    const firstOpened = new Promise<void>((r) => { opened = r; });
    let n = 0;
    const abortCtx = {
      cwd: projectDir, hasUI: true, mode: "tui",
      ui: {
        select: async () => {
          n += 1;
          if (n === 1) throw new Error("boom");
          if (n === 2) { opened(); return await new Promise<string>((r) => { release = r; }); }
          return SETTINGS_APPROVAL_APPROVE;
        },
      },
    };
    await assert.rejects(() => tool.execute("e1", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, abortCtx));
    const cA = tool.execute("e2", { action: "set", key: "dco", scope: "project", value: true }, undefined, undefined, abortCtx);
    await firstOpened;
    const ac = new AbortController();
    const cB = tool.execute("e3", { action: "set", key: "comment_signature", scope: "project", value: true }, ac.signal, undefined, abortCtx);
    const cC = tool.execute("e4", { action: "set", key: "secret_obfuscation", scope: "project", value: true }, undefined, undefined, abortCtx);
    ac.abort();
    assert.equal((await cB).isError, true);
    release(SETTINGS_APPROVAL_APPROVE);
    assert.equal((await cA).isError, undefined);
    assert.equal((await cC).isError, undefined);
  });

  it("serializes cross-process transactions/allowlist writes, promotes stale visit snapshots, and locks missing-file resets", async () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");

    // Missing-file reset respects lock
    writeFileSync(`${settingsFile}.bak.lock`, String(process.pid), "utf8");
    try {
      const locked = updateSettingsTransaction(projectDir, "project", [{ key: "dco", value: undefined, expected: { exists: false } }]);
      assert.equal(locked.ok, false);
    } finally {
      rmSync(`${settingsFile}.bak.lock`, { force: true });
    }
    const unlocked = updateSettingsTransaction(projectDir, "project", [{ key: "dco", value: undefined, expected: { exists: false } }]);
    assert.equal(unlocked.ok && unlocked.changed, false);

    // Dead-process visit snapshot promoted without stalling
    writeFileSync(settingsFile, JSON.stringify({ dco: false, advisor_interval_turns: 5 }), "utf8");
    const staleSnap = `${settingsFile}.bak.visit-999999`;
    writeFileSync(staleSnap, JSON.stringify({ dco: false, trail_enable: false }), "utf8");
    beginSettingsEditSession();
    try {
      assert.equal(updateSetting(projectDir, "project", "dco", true, { dedupeBackup: true }).ok, true);
      assert.equal(existsSync(staleSnap), false);
    } finally {
      endSettingsEditSession();
    }

    // Two competing cross-process expected-value writers: exactly one wins, one conflicts
    const tsxBin = join(process.cwd(), "node_modules", ".bin", "tsx");
    const settingsMod = join(process.cwd(), "extensions", "orchestrator", "project-settings.ts");
    const bashPolicyMod = join(process.cwd(), "extensions", "orchestrator", "bash-policy.ts");
    const spawnScript = (script: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(tsxBin, ["-e", script], {
          cwd: process.cwd(),
          env: isolatedChildEnv(makeTempDir("settings-tools-child-home-")),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += String(d); });
        child.stderr.on("data", (d) => { err += String(d); });
        child.on("close", (code) => code === 0 ? resolve(out.trim().split("\n").pop() ?? "") : reject(new Error(err)));
      });

    const authorityMod = join(process.cwd(), "extensions/orchestrator/settings-authority.ts");
    const [r1, r2] = (await Promise.all([11, 19].map((v) => spawnScript(`
      import { authorizeInteractiveTuiSettingsMutation, mutateSettingsTransaction } from ${JSON.stringify(authorityMod)};
      const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, "test", {});
      console.log(JSON.stringify(mutateSettingsTransaction(auth.proof, ${JSON.stringify(projectDir)}, "project", [{ key: "advisor_interval_turns", value: ${v}, expected: { exists: true, value: 5 } }])));
    `)))).map((s) => JSON.parse(s));
    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    assert.equal([r1, r2].filter((r) => !r.ok && r.reason === "conflict").length, 1);

    // Concurrent transaction + addDangerousAllowlistEntry both succeed without clobbering
    const [o1, o2] = await Promise.all([
      spawnScript(`import { authorizeInteractiveTuiSettingsMutation, mutateSettingsTransaction } from ${JSON.stringify(authorityMod)}; const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, "test", {}); console.log(JSON.stringify(mutateSettingsTransaction(auth.proof, ${JSON.stringify(projectDir)}, "project", [{ key: "dco", value: false }])));`),
      spawnScript(`import { addDangerousAllowlistEntry } from ${JSON.stringify(bashPolicyMod)}; console.log(JSON.stringify(addDangerousAllowlistEntry(${JSON.stringify(projectDir)}, "sudo reboot", "project")));`),
    ]);
    assert.equal(JSON.parse(o1).ok, true);
    assert.equal(JSON.parse(o2).ok, true);
    const finalDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(finalDisk.dco, false);
    assert.ok(finalDisk.dangerous_command_allowlist.includes("sudo reboot"));
  });
});

describe("unioned security lists & P+G source (#1866)", () => {
  const GIT_ENV = isolatedGitEnv();
  let projectDir: string;
  let globalDir: string;
  let globalSettingsFile: string;

  const writeProject = (settings: Record<string, unknown>) =>
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify(settings), "utf8");
  const writeGlobal = (settings: Record<string, unknown>) =>
    writeFileSync(globalSettingsFile, JSON.stringify(settings), "utf8");

  beforeEach(() => {
    projectDir = makeTempDir("settings-tools-union-proj-");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir, env: GIT_ENV, stdio: "ignore" });
    globalDir = makeTempDir("settings-tools-union-global-");
    globalSettingsFile = join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(globalSettingsFile);
    clearSettingsCache();
    clearTrackedSettingsCache();
    clearRestrictedFoldersFloor();
  });

  afterEach(() => {
    clearRestrictedFoldersFloor();
    clearTrackedSettingsCache();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("unions global + untracked project entries as P+G with set_in [project, global] for all four security lists", async () => {
    const globalVals: Record<string, string[]> = {
      outside_cwd_allowlist: ["/srv/shared", "/srv/global-a"],
      outside_symlinks_cwd_allowlist: ["/sym/shared", "/sym/global-a"],
      dangerous_command_allowlist: ["sudo global-*"],
      restricted_folders: ["/rf/shared", "/rf/global-a"],
    };
    const projectVals: Record<string, string[]> = {
      outside_cwd_allowlist: ["/srv/shared", "/srv/project-x"],
      outside_symlinks_cwd_allowlist: ["/sym/shared", "/sym/project-x"],
      dangerous_command_allowlist: ["sudo project-*", "sudo global-*"],
      restricted_folders: ["/rf/shared", "/rf/project-x"],
    };
    writeGlobal(globalVals);
    writeProject(projectVals);
    clearSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_get");
    for (const key of Object.keys(globalVals)) {
      const entry = JSON.parse(
        (await tool.execute(`u-${key}`, { key }, undefined, undefined, { cwd: projectDir })).content[0].text,
      ).setting;
      assert.equal(entry.source, "P+G", `${key} source`);
      assert.deepEqual(entry.set_in, ["project", "global"], `${key} set_in`);
      const globalEntries = globalVals[key];
      const projectEntries = projectVals[key].filter((e) => !globalEntries.includes(e));
      assert.deepEqual(entry.effective, [...globalEntries, ...projectEntries], `${key} unioned effective (global first, dedup, order preserved)`);
      assert.deepEqual(entry.scopes.project, projectVals[key], `${key} scopes.project`);
      assert.deepEqual(entry.scopes.global, globalVals[key], `${key} scopes.global`);

      const direct = buildSettingBreakdown(projectDir, key)!;
      assert.equal(direct.source, "P+G", `${key} direct breakdown source`);
      assert.deepEqual(direct.effective, [...globalEntries, ...projectEntries], `${key} direct breakdown effective`);
    }
  });

  it("excludes TRACKED project allowlist entries from effective while restricted_folders stays unioned", async () => {
    const projectVals = {
      outside_cwd_allowlist: ["/srv/project-x"],
      outside_symlinks_cwd_allowlist: ["/sym/project-x"],
      dangerous_command_allowlist: ["sudo project-*"],
      restricted_folders: ["/rf/project-x"],
    };
    // Global sets two of the three trust-gated lists (NOT outside_cwd_allowlist) + restricted_folders.
    writeGlobal({
      outside_symlinks_cwd_allowlist: ["/sym/global-a"],
      dangerous_command_allowlist: ["sudo global-*"],
      restricted_folders: ["/rf/global-a"],
    });
    writeProject(projectVals);
    execFileSync("git", ["add", ".pi/pi-config-settings.json"], { cwd: projectDir, env: GIT_ENV, stdio: "ignore" });
    clearSettingsCache();
    clearTrackedSettingsCache();

    const { tools } = createToolHarness();
    const tool = tools.get("settings_get");

    // Trust-gated list with global set -> source G, effective = global only, scopes.project keeps file value
    for (const key of ["outside_symlinks_cwd_allowlist", "dangerous_command_allowlist"] as const) {
      const entry = JSON.parse(
        (await tool.execute(`t-${key}`, { key }, undefined, undefined, { cwd: projectDir })).content[0].text,
      ).setting;
      assert.equal(entry.source, "G", `${key} source`);
      const globalEntries = key === "outside_symlinks_cwd_allowlist" ? ["/sym/global-a"] : ["sudo global-*"];
      assert.deepEqual(entry.effective, globalEntries, `${key} effective`);
      assert.deepEqual(entry.scopes.project, projectVals[key], `${key} scopes.project still reflects file value`);
      assert.ok(entry.set_in.includes("project"), `${key} set_in includes project`);
    }

    // Trust-gated list with global unset -> source D, effective empty
    const oca = JSON.parse(
      (await tool.execute("t-oca", { key: "outside_cwd_allowlist" }, undefined, undefined, { cwd: projectDir })).content[0].text,
    ).setting;
    assert.equal(oca.source, "D");
    assert.deepEqual(oca.effective, []);
    assert.deepEqual(oca.scopes.project, ["/srv/project-x"]);

    // restricted_folders unions unconditionally even when the project file is tracked
    const rf = JSON.parse(
      (await tool.execute("t-rf", { key: "restricted_folders" }, undefined, undefined, { cwd: projectDir })).content[0].text,
    ).setting;
    assert.equal(rf.source, "P+G");
    assert.deepEqual(rf.effective, ["/rf/global-a", "/rf/project-x"]);
  });

  it("keeps global restricted_folders effective when project sets an empty list", async () => {
    writeGlobal({ restricted_folders: ["/rf/global-a"] });
    writeProject({ restricted_folders: [] });
    clearSettingsCache();

    const { tools } = createToolHarness();
    const entry = JSON.parse(
      (await tools.get("settings_get").execute("e-rf", { key: "restricted_folders" }, undefined, undefined, { cwd: projectDir })).content[0].text,
    ).setting;
    assert.equal(entry.source, "G");
    assert.deepEqual(entry.effective, ["/rf/global-a"]);
    assert.deepEqual(entry.scopes.project, []);
    assert.deepEqual(entry.set_in, ["project", "global"]);
  });

  it("does not inherit the parent repo's allowlists or restricted_folders into a nested git repo", () => {
    writeProject({
      outside_cwd_allowlist: ["/srv/project-x"],
      outside_symlinks_cwd_allowlist: ["/sym/project-x"],
      dangerous_command_allowlist: ["sudo project-*"],
      restricted_folders: ["/rf/project-x"],
      dco: true,
    });
    const nestedDir = join(projectDir, "nested");
    mkdirSync(nestedDir);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: nestedDir, env: GIT_ENV, stdio: "ignore" });
    clearSettingsCache();
    clearTrackedSettingsCache();

    // Regular keys still inherit bottom-to-top from the parent repo...
    const layers = getEffectiveSettingsLayers(nestedDir);
    assert.equal(layers.project.dco, true);
    // ...but repo-anchored security lists never leak from the parent repo.
    assert.equal(layers.project.outside_cwd_allowlist, undefined);
    assert.equal(layers.project.outside_symlinks_cwd_allowlist, undefined);
    assert.equal(layers.project.dangerous_command_allowlist, undefined);
    assert.equal(layers.project.restricted_folders, undefined);

    for (const key of ["outside_cwd_allowlist", "restricted_folders"] as const) {
      const entry = buildSettingBreakdown(nestedDir, key)!;
      assert.equal(entry.source, "D", `${key} source`);
      assert.deepEqual(entry.effective, [], `${key} effective`);
      assert.equal(entry.scopes.project, null, `${key} scopes.project`);
    }
  });

  it("settings_set on global outside_cwd_allowlist reports unioned effective and P+G source while untracked project also defines it (#1866)", async () => {
    writeProject({ outside_cwd_allowlist: ["/srv/project-x"] });
    const { tools } = createToolHarness();
    const tool = tools.get("settings_set");
    const approveCtx = { cwd: projectDir, hasUI: true, mode: "tui", ui: { select: async () => SETTINGS_APPROVAL_APPROVE } };

    // Reset no-op on an unset global key returns the unioned breakdown (project-only so far)
    const noop = JSON.parse(
      (await tool.execute("u-noop", { action: "reset", key: "outside_cwd_allowlist", scope: "global" }, undefined, undefined, approveCtx)).content[0].text,
    );
    assert.equal(noop.ok, true);
    assert.equal(noop.changed, false);
    assert.equal(noop.source, "P");
    assert.deepEqual(noop.effective, ["/srv/project-x"]);

    // Updating global returns the unioned effective array with P+G source
    const set = JSON.parse(
      (await tool.execute("u-set", { action: "set", key: "outside_cwd_allowlist", scope: "global", value: ["/srv/global-y"] }, undefined, undefined, approveCtx)).content[0].text,
    );
    assert.equal(set.ok, true);
    assert.equal(set.source, "P+G");
    assert.deepEqual(set.effective, ["/srv/global-y", "/srv/project-x"]);
    assert.deepEqual(
      JSON.parse(readFileSync(globalSettingsFile, "utf8")).outside_cwd_allowlist,
      ["/srv/global-y"],
    );

    // Resetting the project key falls back to the global-only union, and a second reset is a no-op
    const reset = JSON.parse(
      (await tool.execute("u-reset", { action: "reset", key: "outside_cwd_allowlist", scope: "project" }, undefined, undefined, approveCtx)).content[0].text,
    );
    assert.equal(reset.ok, true);
    assert.equal(reset.source, "G");
    assert.deepEqual(reset.effective, ["/srv/global-y"]);
    const noop2 = JSON.parse(
      (await tool.execute("u-noop2", { action: "reset", key: "outside_cwd_allowlist", scope: "project" }, undefined, undefined, approveCtx)).content[0].text,
    );
    assert.equal(noop2.changed, false);
    assert.equal(noop2.source, "G");
    assert.deepEqual(noop2.effective, ["/srv/global-y"]);
  });

  it("preserves pinned monotonic restricted_folders floor in buildSettingBreakdown after external unattested shrink", () => {
    writeGlobal({ restricted_folders: ["~/.ssh"] });
    writeProject({ restricted_folders: ["secrets/prod"] });
    clearSettingsCache();

    // Prime the in-process monotonic floor via runtime loader.
    assert.deepEqual(loadRestrictedFolders(projectDir), ["~/.ssh", "secrets/prod"]);

    // External unattested edit empties both files — runtime still blocks both pinned folders.
    writeGlobal({ restricted_folders: [] });
    writeProject({ restricted_folders: [] });
    clearSettingsCache();

    const afterExternalShrink = buildSettingBreakdown(projectDir, "restricted_folders")!;
    assert.equal(afterExternalShrink.source, "P+G");
    assert.deepEqual(afterExternalShrink.effective, ["~/.ssh", "secrets/prod"]);

    // Authorized removal via updateSetting updates the floor and breakdown immediately.
    assert.equal(updateSetting(projectDir, "project", "restricted_folders", []).ok, true);
    clearSettingsCache();
    const afterAuthorizedProjectClear = buildSettingBreakdown(projectDir, "restricted_folders")!;
    assert.equal(afterAuthorizedProjectClear.source, "G");
    assert.deepEqual(afterAuthorizedProjectClear.effective, ["~/.ssh"]);
  });
});
