/**
 * Focused single-behavior unit tests for per-agent thinking level overrides (#1657).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";

import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { resolveAgentModelProvider } from "../../../extensions/orchestrator/resolve-agent-model.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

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

  it("prefers agent_overrides thinking over frontmatter", () => {
    writeSettings({ agent_overrides: { worker: { thinking: "low" } } });
    const res = resolveAgentModelProvider("worker", { thinking: "high" }, "m1", "p1", cwd);
    assert.equal(res.thinking, "low");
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
});
