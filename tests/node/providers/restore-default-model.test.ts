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
  resolveDefaultModel,
  resolvePiAgentSettingsPath,
  resolveProjectPiSettingsPath,
  isRestoreModelHopeless,
  restoreDefaultModelOnSessionStart,
} from "../../../extensions/providers/restore-default-model.js";
import { resolvePiAgentDir } from "../../../extensions/shared/pi-agent-dir.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("shouldRestoreDefaultModel + CLI/scope gates (#753)", () => {
  const base = {
    reason: "startup",
    defaultProvider: "foo",
    defaultModelId: "foo-model",
    currentProvider: "bar",
    currentModelId: "bar-model",
  };

  it("restores on startup, resume, empty /new, same-provider diff id, and trimmed matches", () => {
    assert.equal(shouldRestoreDefaultModel({ ...base, currentProvider: null, currentModelId: null }), true);
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: "resume" }), true);
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: "new", currentProvider: null, currentModelId: null }), true);
    assert.equal(shouldRestoreDefaultModel({ ...base, currentProvider: "foo", currentModelId: "foo-b" }), true);
    assert.equal(shouldRestoreDefaultModel({ ...base, argv: ["node", "pi", "--no-session"], enabledModels: [] }), true);
    assert.equal(shouldRestoreDefaultModel({ ...base, defaultProvider: " foo ", defaultModelId: " foo-model ", currentProvider: "foo", currentModelId: "foo-model" }), false);
  });

  it("skips on /new with selection, fork, reload, missing reason, already-at-default, or missing defaults", () => {
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: "new" }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: "fork" }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: "reload" }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, reason: undefined }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, currentProvider: "foo", currentModelId: "foo-model" }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, defaultModelId: "" }), false);
    assert.equal(shouldRestoreDefaultModel({ ...base, defaultProvider: undefined }), false);
  });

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

  it("resolves explicit agentDir > PI_CODING_AGENT_DIR > ~/.pi/agent and project settings path", () => {
    process.env.PI_CODING_AGENT_DIR = "/custom/pi-agent";
    assert.equal(resolvePiAgentDir("/explicit/agent"), "/explicit/agent");
    assert.equal(resolvePiAgentSettingsPath("/explicit/agent"), join("/explicit/agent", "settings.json"));
    assert.equal(resolvePiAgentDir(), "/custom/pi-agent");
    delete process.env.PI_CODING_AGENT_DIR;
    assert.ok(resolvePiAgentDir().endsWith(join(".pi", "agent")));
    assert.equal(resolveProjectPiSettingsPath("/proj"), join("/proj", ".pi", "settings.json"));
  });

  it("reads global settings, preserves empty enabledModels, and returns {} when missing", () => {
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ defaultProvider: "foo", defaultModel: "foo-model", enabledModels: [] }));
    const got = readPiAgentDefaults(path);
    assert.deepEqual(got, { defaultProvider: "foo", defaultModel: "foo-model", enabledModels: [] });

    process.env.PI_CODING_AGENT_DIR = dir;
    assert.equal(readPiAgentDefaults().defaultProvider, "foo");
    assert.deepEqual(readPiAgentDefaults(join(dir, "missing.json")), {});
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

  it("resolves via find or getAvailable and detects hopeless unregistered providers", () => {
    assert.equal(resolveDefaultModel({ find: (p, id) => (p === "foo" && id === "foo-model" ? target : undefined) }, "foo", "foo-model"), target);
    assert.equal(resolveDefaultModel({ getAvailable: () => [target] }, "foo", "foo-model"), target);
    assert.equal(isRestoreModelHopeless(undefined, "foo", "foo-model", ["bar"]), true);
    assert.equal(isRestoreModelHopeless(undefined, "foo", "foo-model", []), true);
    assert.equal(isRestoreModelHopeless({ find: () => undefined, getAvailable: () => [] }, "foo", "foo-model", ["foo"]), false);
    assert.equal(isRestoreModelHopeless({ getAvailable: () => [] }, "foo", "foo-model"), false);
  });

  it("restores on startup/resume/empty-new, respects project trust, and skips on gates/fail-fast", async () => {
    const calls: unknown[] = [];
    const okStartup = await restoreDefaultModelOnSessionStart({
      settingsPath,
      reason: "startup",
      argv: ["node", "pi"],
      ctx: { model: { id: "bar-model", provider: "bar" }, modelRegistry: { find: () => target } },
      setModel: async (m) => { calls.push(m); return true; },
    });
    assert.equal(okStartup, true);
    assert.deepEqual(calls, [target]);

    // Skips when /new already has a model, or argv overrides, or registeredProviders lacks default
    for (const extra of [
      { reason: "new" },
      { argv: ["node", "pi", "--model", "bar/bar-model"] },
      { registeredProviders: ["bar"] },
      { settingsPath: join(dir, "missing.json") },
    ]) {
      let called = false;
      const ok = await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        ctx: { model: { id: "bar-model", provider: "bar" }, modelRegistry: { find: () => target } },
        setModel: async () => { called = true; return true; },
        ...extra,
      });
      assert.equal(ok, false);
      assert.equal(called, false);
    }

    // Merges trusted project settings over global
    const agentDir = join(dir, "agent");
    const cwd = join(dir, "proj");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "foo", defaultModel: "foo-model" }));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "proj", defaultModel: "proj-model" }));
    const projTarget = { id: "proj-model", provider: "proj" };
    let selected: unknown;
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        agentDir,
        cwd,
        projectTrusted: true,
        reason: "startup",
        argv: ["node", "pi"],
        ctx: { model: { id: "bar", provider: "bar" }, modelRegistry: { find: (p, id) => (p === "proj" && id === "proj-model" ? projTarget : undefined) } },
        setModel: async (m) => { selected = m; return true; },
      }),
      true,
    );
    assert.equal(selected, projTarget);
  });

  it("retries when setModel fails transiently or model resolves on a later attempt, and stops after max retries", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        registeredProviders: ["foo"],
        retries: 5,
        delayMs: 25,
        sleep: async (ms) => { sleeps.push(ms); },
        ctx: {
          model: { id: "bar-model", provider: "bar" },
          modelRegistry: { find: () => (attempts >= 1 ? target : undefined), getAvailable: () => [] },
        },
        setModel: async () => { attempts += 1; return attempts >= 2; },
      }),
      false,
    );

    let finds = 0;
    let setCalls = 0;
    sleeps.length = 0;
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        registeredProviders: ["foo"],
        retries: 4,
        delayMs: 20,
        sleep: async (ms) => { sleeps.push(ms); },
        ctx: {
          model: { id: "bar-model", provider: "bar" },
          modelRegistry: { find: () => (++finds >= 2 ? target : undefined), getAvailable: () => [] },
        },
        setModel: async () => { setCalls += 1; return setCalls >= 2; },
      }),
      true,
    );
    assert.equal(finds, 3);
    assert.equal(setCalls, 2);
    assert.deepEqual(sleeps, [20, 20]);

    let failCalls = 0;
    assert.equal(
      await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason: "startup",
        argv: ["node", "pi"],
        retries: 3,
        delayMs: 10,
        sleep: async () => {},
        ctx: { model: { id: "bar-model", provider: "bar" }, modelRegistry: { find: () => target } },
        setModel: async () => { failCalls += 1; return false; },
      }),
      false,
    );
    assert.equal(failCalls, 3);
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

  it("empty /new (including padded reason) aborts if a selection appears mid-retry", async () => {
    for (const reason of ["new", " new "]) {
      let called = false;
      let polls = 0;
      const ok = await restoreDefaultModelOnSessionStart({
        settingsPath,
        reason,
        argv: ["node", "pi"],
        retries: 5,
        delayMs: 10,
        sleep: async () => {},
        ctx: { model: undefined, modelRegistry: { find: () => target } },
        getCurrentModel: () => (++polls <= 1 ? undefined : { id: "bar-model", provider: "bar" }),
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

  it("aborts pending retry timer immediately when signal aborts", async () => {
    const controller = new AbortController();
    let findCalls = 0;
    const start = Date.now();
    const ok = await restoreDefaultModelOnSessionStart({
      settingsPath,
      reason: "startup",
      argv: ["node", "pi"],
      retries: 5,
      delayMs: 10_000,
      signal: controller.signal,
      ctx: {
        model: { id: "bar-model", provider: "bar" },
        modelRegistry: {
          find: () => {
            findCalls += 1;
            queueMicrotask(() => controller.abort());
            return undefined;
          },
        },
      },
      setModel: async () => true,
    });
    assert.equal(ok, false);
    assert.equal(findCalls, 1);
    assert.ok(Date.now() - start < 1000);
  });
});
