import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discoverModels, toProviderModels } from "../../../extensions/claude-sdk/models.js";
import { createFakeClaude, MODELS } from "./fake-claude.js";

const catalog = [{
  id: "claude-opus-5-6", name: "Claude Opus 5.6", input: ["text" as const, "image" as const], contextWindow: 1_000_000, maxTokens: 128_000,
  cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
}];

describe("discoverModels", () => {
  it("returns the models of the plan", async () => {
    assert.deepEqual((await discoverModels(createFakeClaude([]).query, {})).models, MODELS);
  });

  it("closes the process", async () => {
    const claude = createFakeClaude([]);
    await discoverModels(claude.query, {});
    assert.equal(claude.processes[0]!.closed, true);
  });

  it("sends no prompt", async () => {
    const claude = createFakeClaude([]);
    await discoverModels(claude.query, {});
    assert.deepEqual(claude.processes[0]!.prompts, []);
  });
});

describe("toProviderModels", () => {
  const models = toProviderModels(MODELS, catalog);

  it("lists each model once", () => {
    assert.deepEqual(models.map((model) => model.id), ["claude-haiku-5-5", "claude-opus-5-6"]);
  });

  it("takes limits from Pi's catalog", () => {
    assert.equal(models[1]!.contextWindow, 1_000_000);
  });

  it("offers only the effort levels Claude lists", () => {
    assert.deepEqual(models[0]!.thinkingLevelMap, { off: null, minimal: "low", low: "low", medium: null, high: "high", xhigh: null, max: null });
  });

  it("gives a model missing from the catalog a cautious context window", () => {
    assert.equal(models[0]!.contextWindow, 200_000);
  });
});
