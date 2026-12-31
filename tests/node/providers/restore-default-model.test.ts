/**
 * Unit tests for #753 cold-start default model restore (provider-agnostic).
 *
 * Run: npx tsx --test tests/node/providers/restore-default-model.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  shouldRestoreDefaultModel,
  argvHasModelOrProviderOverride,
  hasEnabledModelsScope,
  readPiAgentDefaults,
  mergePiAgentDefaults,
  restoreDefaultModelOnSessionStart,
} from "../../../extensions/providers/restore-default-model.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("shouldRestoreDefaultModel + CLI/scope gates (#753)", () => {
  const base = {
    reason: "startup",
    defaultProvider: "foo",
    defaultModelId: "foo-model",
    currentProvider: "bar",
    currentModelId: "bar-model",
  };

  it("skips when argv overrides model/provider/models or enabledModels scopes models", () => {
    for (const flag of ["--model", "--provider", "--models"]) {
      assert.equal(argvHasModelOrProviderOverride(["node", "pi", flag, "x"]), true);
      assert.equal(shouldRestoreDefaultModel({ ...base, argv: ["node", "pi", flag, "x"] }), false);
      assert.equal(
        shouldRestoreDefaultModel({ ...base, reason: "new", currentProvider: null, currentModelId: null, argv: ["node", "pi", flag, "x"] }),
        false,
      );
    }
    assert.equal(argvHasModelOrProviderOverride(["node", "pi", "--help"]), false);
    assert.equal(hasEnabledModelsScope(["foo/bar"]), true);
    assert.equal(hasEnabledModelsScope([]), false);
    assert.equal(hasEnabledModelsScope(null), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, enabledModels: ["bar/bar-model"] }), false);
    assert.equal(
      shouldRestoreDefaultModel({ ...base, reason: "new", currentProvider: null, currentModelId: null, enabledModels: ["bar/bar-model"] }),
      false,
    );
  });
});

describe("readPiAgentDefaults + merge + agentDir resolution", () => {
  let dir: string;
  const prev = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    dir = makeTempDir("pi-agent-settings-");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  });

  it("merges project over global only when projectTrusted is true (fails closed otherwise)", () => {
    const globalCfg = { defaultProvider: "global-p", defaultModel: "global-m", enabledModels: ["g/a"] };
    const projectCfg = { defaultProvider: "project-p", defaultModel: "project-m", enabledModels: ["p/b"] };
    assert.deepEqual(mergePiAgentDefaults(globalCfg, projectCfg), projectCfg);
    assert.deepEqual(mergePiAgentDefaults(globalCfg, {}), globalCfg);

    const agentDir = join(dir, "agent");
    const cwd = join(dir, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(globalCfg));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(projectCfg));

    assert.equal(readPiAgentDefaults({ agentDir, cwd }).defaultProvider, "global-p");
    assert.equal(readPiAgentDefaults({ agentDir, cwd, projectTrusted: false }).defaultProvider, "global-p");
    assert.deepEqual(readPiAgentDefaults({ agentDir, cwd, projectTrusted: true }), projectCfg);
  });
});

describe("resolveDefaultModel + restoreDefaultModelOnSessionStart", () => {
  let dir: string;
  let settingsPath: string;
  const target = { id: "foo-model", provider: "foo" };

  beforeEach(() => {
    dir = makeTempDir("pi-restore-");
    settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "foo", defaultModel: "foo-model" }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("getCurrentModel aborts on already-default, user switch, or pre-setModel TOCTOU", async () => {
    for (const seq of [
      [{ id: "foo-model", provider: "foo" }], // already at default
      [{ id: "baz-model", provider: "baz" }], // switched before attempt 1
      [{ id: "bar-model", provider: "bar" }, { id: "baz-model", provider: "baz" }], // TOCTOU between resolve and setModel
    ]) {
      let called = false;
      let i = 0;
      const ok = await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        retries: 5,
        delayMs: 10,
        sleep: async () => {},
        ctx: { model: { id: "bar-model", provider: "bar" }, modelRegistry: { find: () => target } },
        getCurrentModel: () => seq[Math.min(i++, seq.length - 1)],
        setModel: async () => { called = true; return true; },
      });
      assert.equal(ok, false);
      assert.equal(called, false);
    }
  });

  it("empty startup snapshot treats first live non-default as baseline and aborts only if live changes later", async () => {
    let called = false;
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        retries: 3,
        delayMs: 10,
        sleep: async () => {},
        ctx: { model: undefined, modelRegistry: { find: () => target } },
        getCurrentModel: () => ({ id: "bar-model", provider: "bar" }),
        setModel: async () => { called = true; return true; },
      }),
      true,
    );
    assert.equal(called, true);

    called = false;
    let polls = 0;
    let finds = 0;
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        retries: 5,
        delayMs: 10,
        sleep: async () => {},
        ctx: { model: undefined, modelRegistry: { find: () => (++finds >= 2 ? target : undefined) } },
        getCurrentModel: () => (++polls <= 2 ? { id: "bar-model", provider: "bar" } : { id: "baz-model", provider: "baz" }),
        setModel: async () => { called = true; return true; },
      }),
      false,
    );
    assert.equal(called, false);
  });
});
