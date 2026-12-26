/**
 * Focused single-behavior unit tests for per-agent thinking level overrides (#1657).
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";

import { clearAgentsCache, discoverAgents } from "../../../extensions/orchestrator/agents.js";
import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { resolveAgentModelProvider } from "../../../extensions/orchestrator/resolve-agent-model.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import {
  registerSettingsTools,
  SETTINGS_APPROVAL_APPROVE,
} from "../../../extensions/orchestrator/settings-tools.js";
import { AgentOverridesSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../../../extensions/shared/thinking-levels.js";
import { validateSettingValue } from "../../../extensions/pidash/browser-ops.js";
import { parseTypedSetting } from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.ts";
import { collectSettings } from "../../../scripts/pidash-api.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

const stubTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as any;

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "test-model",
    name: "Test Model",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
    ...overrides,
  } as Model<Api>;
}

describe("agent_overrides thinking validation", () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("thinking-val-");
    globalDir = makeTempDir("thinking-val-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  for (const level of THINKING_LEVELS) {
    it(`accepts thinking level "${level}" in strict mode`, () => {
      const res = validateSetting("agent_overrides", { worker: { thinking: level } });
      assert.equal(res.ok, true);
      if (res.ok) assert.deepEqual(res.value, { worker: { thinking: level } });
    });
  }

  it("accepts null thinking in strict mode", () => {
    const res = validateSetting("agent_overrides", { worker: { thinking: null } });
    assert.equal(res.ok, true);
    if (res.ok) assert.deepEqual(res.value, { worker: { thinking: null } });
  });

  it("rejects unknown thinking string in strict mode", () => {
    const res = validateSetting("agent_overrides", { worker: { thinking: "ultra" } });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /worker\.thinking/);
  });

  it("rejects empty thinking string in strict mode", () => {
    const res = validateSetting("agent_overrides", { worker: { thinking: "" } });
    assert.equal(res.ok, false);
  });

  it("rejects non-string thinking value in strict mode", () => {
    const res = validateSetting("agent_overrides", { worker: { thinking: 3 } });
    assert.equal(res.ok, false);
  });

  it("drops invalid thinking in lenient file reads while keeping sibling fields", () => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        agent_overrides: {
          worker: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "bogus" },
        },
      }),
    );
    clearSettingsCache();
    assert.deepEqual(getSetting(cwd, "agent_overrides"), {
      worker: { provider: "anthropic", model: "claude-sonnet-4-5" },
    });
  });
});

describe("agents.ts thinking frontmatter parsing", () => {
  let cwd: string;

  beforeEach(() => {
    clearAgentsCache();
    cwd = makeTempDir("agents-thinking-fm-");
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  });

  afterEach(() => {
    clearAgentsCache();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("parses valid thinking frontmatter on a project agent", () => {
    writeFileSync(
      join(cwd, ".pi", "agents", "custom-thinker.md"),
      "---\nname: custom-thinker\ndescription: Custom agent\nthinking: high\n---\nPrompt body\n",
    );
    const { agents } = discoverAgents(cwd, "project");
    const found = agents.find((a) => a.name === "custom-thinker");
    assert.equal(found?.thinking, "high");
  });

  it("parses off thinking frontmatter on a project agent", () => {
    writeFileSync(
      join(cwd, ".pi", "agents", "custom-off.md"),
      "---\nname: custom-off\ndescription: No thinking\nthinking: off\n---\nPrompt body\n",
    );
    const { agents } = discoverAgents(cwd, "project");
    const found = agents.find((a) => a.name === "custom-off");
    assert.equal(found?.thinking, "off");
  });

  it("ignores invalid thinking frontmatter on a project agent", () => {
    writeFileSync(
      join(cwd, ".pi", "agents", "custom-bad.md"),
      "---\nname: custom-bad\ndescription: Bad thinking\nthinking: cosmic\n---\nPrompt body\n",
    );
    const { agents } = discoverAgents(cwd, "project");
    const found = agents.find((a) => a.name === "custom-bad");
    assert.equal(found?.thinking, undefined);
  });
});

describe("resolveAgentModelProvider thinking priority", () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("resolve-thinking-");
    globalDir = makeTempDir("resolve-thinking-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  function writeSettings(data: Record<string, unknown>): void {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify(data));
    clearSettingsCache();
  }

  it("uses agent frontmatter thinking when no override is configured", () => {
    const res = resolveAgentModelProvider("worker", { thinking: "medium" }, "m1", "p1", cwd);
    assert.equal(res.thinking, "medium");
  });

  it("prefers agent_overrides thinking over frontmatter", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "low" } } });
    const res = resolveAgentModelProvider("worker", { thinking: "high" }, "m1", "p1", cwd);
    assert.equal(res.thinking, "low");
  });

  it("skips frontmatter when agent_overrides thinking is null", () => {
    writeSettings({ agent_overrides: { worker: { thinking: null } } });
    const res = resolveAgentModelProvider("worker", { thinking: "high" }, "m1", "p1", cwd);
    assert.equal(res.thinking, undefined);
  });

  it("omits thinking key when unresolved", () => {
    const res = resolveAgentModelProvider("worker", {}, "m1", "p1", cwd);
    assert.equal("thinking" in res, false);
  });
});

describe("buildSubagentChildSpec thinking emission and fallback", () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("child-spec-thinking-");
    globalDir = makeTempDir("child-spec-thinking-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  function writeSettings(data: Record<string, unknown>): void {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify(data));
    clearSettingsCache();
  }

  it("emits --thinking for sync subagent when supported by target model", () => {
    writeSettings({ agent_overrides: { "docs-fetcher": { thinking: "low" } } });
    const targetModel = makeModel({ id: "gemini-2.5-pro", provider: "google", reasoning: true });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "docs-fetcher",
      agent: { systemPrompt: "Git helper" },
      task: "commit",
      cwd,
      persistSession: false,
      parentModelId: "gemini-2.5-pro",
      parentProvider: "google",
      targetModel,
      parentThinkingLevel: "high",
    });

    assert.equal(spec.effectiveThinking, "low");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "low");
  });

  it("emits --thinking for async subagent when supported by target model", () => {
    writeSettings({ agent_overrides: { "code-reviewer-quality": { thinking: "xhigh" } } });
    const targetModel = makeModel({
      id: "claude-opus-4-6",
      provider: "anthropic",
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh" },
    });
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "code-reviewer-quality",
      agent: { systemPrompt: "Review" },
      task: "review",
      cwd,
      persistSession: false,
      parentModelId: "claude-opus-4-6",
      parentProvider: "anthropic",
      targetModel,
      parentThinkingLevel: "medium",
    });

    assert.equal(spec.effectiveThinking, "xhigh");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "xhigh");
  });

  it("propagates clamped parentThinkingLevel when no override or frontmatter is set", () => {
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: makeModel({ reasoning: true }),
      parentThinkingLevel: "high",
    });

    assert.equal(spec.effectiveThinking, "high");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "high");
  });

  it("propagates clamped parentThinkingLevel when agent_overrides sets thinking to null", () => {
    writeSettings({ agent_overrides: { worker: { thinking: null } } });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { thinking: "high", systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: makeModel({ reasoning: true }),
      parentThinkingLevel: "medium",
    });

    assert.equal(spec.effectiveThinking, "medium");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "medium");
  });

  it("omits --thinking when unset and parentThinkingLevel is absent", () => {
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: makeModel({ reasoning: true }),
    });

    assert.equal(spec.effectiveThinking, undefined);
    assert.equal(spec.args.includes("--thinking"), false);
  });

  it("omits --thinking when requested level is unsupported and parentThinkingLevel is absent", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "xhigh" } } });
    const standardModel = makeModel({
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      reasoning: true,
    });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: standardModel,
    });

    assert.equal(spec.effectiveThinking, undefined);
    assert.equal(spec.args.includes("--thinking"), false);
  });

  it("omits --thinking when requested reasoning level cannot be verified against a targetModel", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "xhigh" } } });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      parentThinkingLevel: "medium",
    });

    assert.equal(spec.effectiveThinking, undefined);
    assert.equal(spec.args.includes("--thinking"), false);
  });

  it("emits --thinking off even when targetModel metadata is unavailable", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "off" } } });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
    });

    assert.equal(spec.effectiveThinking, "off");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "off");
  });

  it("does not validate against parentModel when effectiveModel is unpinned (cron dispatch)", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "xhigh" } } });
    const parentXhighModel = makeModel({
      id: "claude-opus-4-6",
      provider: "anthropic",
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh" },
    });
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "worker",
      agent: { systemPrompt: "Cron worker" },
      task: "run cron",
      cwd,
      persistSession: false,
      // Cron omits parentModelId/parentProvider so child has no --model flag
      parentModel: parentXhighModel,
      parentThinkingLevel: "high",
    });

    assert.equal(spec.args.includes("--model"), false);
    assert.equal(spec.effectiveThinking, undefined);
    assert.equal(spec.args.includes("--thinking"), false);
  });

  it("falls back to parentThinkingLevel when xhigh is unsupported on target model", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "xhigh" } } });
    const standardModel = makeModel({
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      reasoning: true,
      // No thinkingLevelMap.xhigh => supports off..high only
    });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: standardModel,
      parentThinkingLevel: "medium",
    });

    assert.equal(spec.effectiveThinking, "medium");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "medium");
  });

  it("clamps parentThinkingLevel to target model maximum when both requested and parent exceed support", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "max" } } });
    const standardModel = makeModel({
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      reasoning: true,
    });
    const spec = buildSubagentChildSpec({
      mode: "async",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: standardModel,
      parentThinkingLevel: "xhigh",
    });

    assert.equal(spec.effectiveThinking, "high");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "high");
  });

  it("clamps fallback to off when target model is non-reasoning", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "low" } } });
    const nonReasoning = makeModel({
      id: "fast-non-reasoning",
      provider: "openai",
      reasoning: false,
    });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: nonReasoning,
      parentThinkingLevel: "high",
    });

    assert.equal(spec.effectiveThinking, "off");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "off");
  });

  it("accepts thinking off directly on a non-reasoning model", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "off" } } });
    const nonReasoning = makeModel({ reasoning: false });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      targetModel: nonReasoning,
      parentThinkingLevel: "high",
    });

    assert.equal(spec.effectiveThinking, "off");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "off");
  });

  it("looks up overridden target model via modelRegistry for capability fallback", () => {
    writeSettings({
      agent_overrides: {
        "custom-agent": { provider: "google", model: "gemini-2.5-flash", thinking: "xhigh" },
      },
    });
    const flashModel = makeModel({ id: "gemini-2.5-flash", provider: "google", reasoning: true });
    const registry = {
      find: (provider: string, modelId: string) =>
        provider === "google" && modelId === "gemini-2.5-flash" ? flashModel : undefined,
    };
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "custom-agent",
      agent: { systemPrompt: "Custom" },
      task: "check",
      cwd,
      persistSession: false,
      modelRegistry: registry,
      parentThinkingLevel: "low",
    });

    assert.equal(spec.effectiveThinking, "low");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "low");
  });

  it("validates against parentModel when effectiveModel matches parentModelId", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "xhigh" } } });
    const parentModel = makeModel({
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      reasoning: true,
    });
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { systemPrompt: "Work" },
      task: "do work",
      cwd,
      persistSession: false,
      parentModelId: "claude-sonnet-4-5",
      parentProvider: "anthropic",
      parentModel,
      parentThinkingLevel: "low",
    });

    assert.equal(spec.effectiveThinking, "low");
    const idx = spec.args.indexOf("--thinking");
    assert.ok(idx >= 0);
    assert.equal(spec.args[idx + 1], "low");
  });
});

describe("settings_set agent_overrides thinking", () => {
  let projectDir: string;
  let globalDir: string;
  let prevSubagentChild: string | undefined;
  let prevSupervisedPeer: string | undefined;

  beforeEach(() => {
    prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    prevSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    clearSettingsCache();
    projectDir = makeTempDir("settings-tools-thinking-");
    globalDir = makeTempDir("settings-tools-thinking-global-");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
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

  function createToolHarness() {
    const tools = new Map<string, any>();
    registerSettingsTools({
      registerTool(def: any) {
        tools.set(def.name, def);
      },
    } as any);
    return tools;
  }

  it("persists thinking field inside JSON-encoded agent_overrides", async () => {
    const tools = createToolHarness();
    const overrides = {
      "docs-fetcher": { provider: "google", model: "gemini-2.5-flash", thinking: "low" as ThinkingLevel },
      "custom-agent": { thinking: null },
    };
    const res = await tools.get("settings_set").execute(
      "t1",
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

  it("rejects invalid thinking level in settings_set before prompting", async () => {
    const tools = createToolHarness();
    let prompted = false;
    const res = await tools.get("settings_set").execute(
      "t2",
      {
        action: "set",
        key: "agent_overrides",
        scope: "project",
        value: JSON.stringify({ worker: { thinking: "mega" } }),
      },
      undefined,
      undefined,
      {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        ui: {
          select: async () => {
            prompted = true;
            return SETTINGS_APPROVAL_APPROVE;
          },
        },
      },
    );

    assert.equal(res.isError, true);
    assert.equal(prompted, false);
  });
});

describe("AgentOverridesSubmenu Thinking picker", () => {
  it("renders Thinking field in edit-agent view", () => {
    const sub = new AgentOverridesSubmenu(
      "Agent overrides",
      { worker: { provider: "google", model: "gemini-2.5-pro", thinking: "low" } },
      ["worker"],
      stubTheme,
      () => {},
      [],
      [],
    );
    sub.handleInput(ENTER);
    const rendered = stripAnsi(sub.render(100).join("\n"));
    assert.match(rendered, /Provider:\s+google/);
    assert.match(rendered, /Model:\s+gemini-2\.5-pro/);
    assert.match(rendered, /Thinking:\s+low/);
  });

  it("saves chosen thinking level from the Thinking picker", () => {
    let committed: string | undefined;
    const sub = new AgentOverridesSubmenu(
      "Agent overrides",
      {},
      ["worker"],
      stubTheme,
      (val) => {
        committed = val;
      },
      [],
      [],
    );
    sub.handleInput(ENTER); // edit worker
    sub.handleInput(DOWN); // Model
    sub.handleInput(DOWN); // Thinking
    sub.handleInput(ENTER); // open Thinking picker (index 0 = (inherit), 1 = off, 2 = minimal, 3 = low)
    sub.handleInput(DOWN); // off
    sub.handleInput(DOWN); // minimal
    sub.handleInput(DOWN); // low
    sub.handleInput(ENTER); // select low
    sub.handleInput(ESC); // back to agent list
    sub.handleInput(ESC); // save & close

    assert.ok(committed);
    assert.deepEqual(JSON.parse(committed), { worker: { thinking: "low" } });
  });

  it("clears thinking override when (inherit) is selected", () => {
    let committed: string | undefined;
    const sub = new AgentOverridesSubmenu(
      "Agent overrides",
      { worker: { thinking: "high" } },
      ["worker"],
      stubTheme,
      (val) => {
        committed = val;
      },
      [],
      [],
    );
    sub.handleInput(ENTER); // edit worker
    sub.handleInput(DOWN); // Model
    sub.handleInput(DOWN); // Thinking
    sub.handleInput(ENTER); // open picker (pre-selected on "high" at index 5)
    // Navigate back to index 0 = (inherit)
    for (let i = 0; i < 5; i++) sub.handleInput("\x1b[A");
    sub.handleInput(ENTER); // select (inherit) -> "" -> delete thinking (and empty worker)
    sub.handleInput(ESC); // back to list
    sub.handleInput(ESC); // save & close

    assert.ok(committed);
    assert.deepEqual(JSON.parse(committed), {});
  });

  it("saves explicit null thinking when null (inherit parent) is selected", () => {
    let committed: string | undefined;
    const sub = new AgentOverridesSubmenu(
      "Agent overrides",
      {},
      ["worker"],
      stubTheme,
      (val) => {
        committed = val;
      },
      [],
      [],
    );
    sub.handleInput(ENTER); // edit worker
    sub.handleInput(DOWN); // Model
    sub.handleInput(DOWN); // Thinking
    sub.handleInput(ENTER); // open picker (0=(inherit), 1..7=levels, 8=null)
    for (let i = 0; i < 8; i++) sub.handleInput(DOWN);
    sub.handleInput(ENTER); // select null
    sub.handleInput(ESC); // back to list
    sub.handleInput(ESC); // save & close

    assert.ok(committed);
    assert.deepEqual(JSON.parse(committed), { worker: { thinking: null } });
  });
});

describe("PiDash settings parity for agent_overrides thinking", () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(() => {
    clearSettingsCache();
    cwd = makeTempDir("pidash-thinking-");
    globalDir = makeTempDir("pidash-thinking-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("parseTypedSetting accepts thinking inside agent_overrides JSON", () => {
    const res = parseTypedSetting('{"worker":{"provider":"google","model":"gemini-2.5-pro","thinking":"xhigh"}}', {
      key: "agent_overrides",
      type: "agent_overrides",
      description: "",
      default: {},
      group: "Provider",
    } as any);
    assert.equal(res.error, undefined);
    assert.deepEqual(res.value, {
      worker: { provider: "google", model: "gemini-2.5-pro", thinking: "xhigh" },
    });
  });

  it("parseTypedSetting rejects invalid thinking inside agent_overrides JSON", () => {
    const res = parseTypedSetting('{"worker":{"thinking":"turbo"}}', {
      key: "agent_overrides",
      type: "agent_overrides",
      description: "",
      default: {},
      group: "Provider",
    } as any);
    assert.match(res.error ?? "", /worker\.thinking/);
  });

  it("validateSettingValue accepts valid thinking in agent_overrides", () => {
    assert.equal(validateSettingValue("agent_overrides", { worker: { thinking: "max" } }), null);
  });

  it("validateSettingValue rejects invalid thinking in agent_overrides", () => {
    assert.match(validateSettingValue("agent_overrides", { worker: { thinking: "invalid" } }) ?? "", /thinking/);
  });

  it("collectSettings exposes thinking in /api/settings agent_overrides", () => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({ agent_overrides: { "custom-agent": { thinking: "low" } } }),
    );
    clearSettingsCache();

    const payload = collectSettings(cwd, "Provider", null);
    const entry = payload.settings.find((s) => s.key === "agent_overrides");
    assert.deepEqual(entry?.effective, { "custom-agent": { thinking: "low" } });
  });
});
