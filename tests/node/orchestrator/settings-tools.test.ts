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
    prevBindEnv = process.env.PI_WS_BIND;
    delete process.env.PI_DCO;
    delete process.env.PI_WS_BIND;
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
    if (prevBindEnv === undefined) delete process.env.PI_WS_BIND;
    else process.env.PI_WS_BIND = prevBindEnv;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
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

  it("serializes concurrent settings_set calls one after the other, so that no change is lost", async () => {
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
    assert.equal(onDisk.internal_operations_provider, "example-provider");
    assert.equal(onDisk.internal_operations_model, "m-next");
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

  it("excludes TRACKED project allowlist entries from effective while restricted_folders stays unioned", async () => {
    const projectVals = {
      dangerous_command_allowlist: ["sudo project-*"],
      restricted_folders: ["/rf/project-x"],
    };
    writeGlobal({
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
    const readAllowlist = async () => JSON.parse(
      (await tool.execute("t-dca", { key: "dangerous_command_allowlist" }, undefined, undefined, { cwd: projectDir })).content[0].text,
    ).setting;
    const withGlobal = await readAllowlist();
    assert.equal(withGlobal.source, "G");
    assert.deepEqual(withGlobal.effective, ["sudo global-*"]);
    assert.deepEqual(withGlobal.scopes.project, projectVals.dangerous_command_allowlist, "scopes.project still reflects file value");
    assert.ok(withGlobal.set_in.includes("project"));

    // Trust-gated list with global unset -> source D, effective empty
    writeGlobal({ restricted_folders: ["/rf/global-a"] });
    clearSettingsCache();
    const withoutGlobal = await readAllowlist();
    assert.equal(withoutGlobal.source, "D");
    assert.deepEqual(withoutGlobal.effective, []);
    assert.deepEqual(withoutGlobal.scopes.project, ["sudo project-*"]);

    // restricted_folders unions unconditionally even when the project file is tracked
    const rf = JSON.parse(
      (await tool.execute("t-rf", { key: "restricted_folders" }, undefined, undefined, { cwd: projectDir })).content[0].text,
    ).setting;
    assert.equal(rf.source, "P+G");
    assert.deepEqual(rf.effective, ["/rf/global-a", "/rf/project-x"]);
  });

  it("does not inherit the parent repo's allowlists or restricted_folders into a nested git repo", () => {
    writeProject({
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
    assert.equal(layers.project.dangerous_command_allowlist, undefined);
    assert.equal(layers.project.restricted_folders, undefined);

    for (const key of ["dangerous_command_allowlist", "restricted_folders"] as const) {
      const entry = buildSettingBreakdown(nestedDir, key)!;
      assert.equal(entry.source, "D", `${key} source`);
      assert.deepEqual(entry.effective, [], `${key} effective`);
      assert.equal(entry.scopes.project, null, `${key} scopes.project`);
    }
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
