/**
 * Unit tests for #1473 structured LLM settings tools (`settings_get` and `settings_set`).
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
    const catRes = JSON.parse((await tool.execute("c3", { category: "git" }, undefined, undefined, { cwd: projectDir })).content[0].text);
    assert.ok(catRes.settings.length > 0 && catRes.settings.every((s: any) => s.category === "Git"));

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
      ["agent_overrides", { "git-expert": { provider: "EnMaaS", model: "m1" } }],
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
      tool.execute("f1", { action: "set", key: "internal_operations_provider", scope: "project", value: "EnMaaS" }, undefined, undefined, ctx),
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

    const [r1, r2] = (await Promise.all([11, 19].map((v) => spawnScript(`
      import { updateSettingsTransaction } from ${JSON.stringify(settingsMod)};
      console.log(JSON.stringify(updateSettingsTransaction(${JSON.stringify(projectDir)}, "project", [{ key: "advisor_interval_turns", value: ${v}, expected: { exists: true, value: 5 } }])));
    `)))).map((s) => JSON.parse(s));
    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    assert.equal([r1, r2].filter((r) => !r.ok && r.reason === "conflict").length, 1);

    // Concurrent transaction + addDangerousAllowlistEntry both succeed without clobbering
    const [o1, o2] = await Promise.all([
      spawnScript(`import { updateSettingsTransaction } from ${JSON.stringify(settingsMod)}; console.log(JSON.stringify(updateSettingsTransaction(${JSON.stringify(projectDir)}, "project", [{ key: "dco", value: false }])));`),
      spawnScript(`import { addDangerousAllowlistEntry } from ${JSON.stringify(bashPolicyMod)}; console.log(JSON.stringify(addDangerousAllowlistEntry(${JSON.stringify(projectDir)}, "sudo reboot", "project")));`),
    ]);
    assert.equal(JSON.parse(o1).ok, true);
    assert.equal(JSON.parse(o2).ok, true);
    const finalDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(finalDisk.dco, false);
    assert.ok(finalDisk.dangerous_command_allowlist.includes("sudo reboot"));
  });
});
