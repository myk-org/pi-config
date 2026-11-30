/**
 * Tests for opt-in pre-stream backup-model automatic failover (#1580).
 *
 * Run: npx tsx --test tests/node/providers/backup-failover.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_MAX_CONTEXT_FIT_RATIO,
  assistantMessageHasOutput,
  clampBackupThinkingLevel,
  contextHasImages,
  estimateContextTokens,
  isGenuineContextOverflowError,
  isTransientPreStreamError,
  parseProviderModelSpec,
  registerBackupModelFailover,
  selectBackupModel,
  type BackupModelCandidate,
  type BackupModelRegistryLike,
} from "../../../extensions/providers/backup-failover.js";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getSetting,
  parseSettingInput,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { collectSettings } from "../../../scripts/pidash-api.js";
import { parseTypedSetting } from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeModel } from "../helpers/fake-model.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

type Handler = (event: any, ctx: any) => any;

function createSpyLogger() {
  const entries: Array<{ level: string; message: string; context?: object }> = [];
  const record = (level: string) => (message: string, context?: object) => {
    entries.push({ level, message, context });
  };
  return {
    entries,
    logger: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
      child: () => ({} as any),
    } as any,
  };
}

function makeRegistry(available: BackupModelCandidate[]): BackupModelRegistryLike {
  return {
    getAvailable: () => available,
    find: (provider: string, id: string) =>
      available.find((m) => m.provider === provider && m.id === id),
  };
}

function createFakePi(opts: {
  initialThinking?: string;
  onSetModel?: (model: any) => Promise<boolean>;
} = {}) {
  const handlers = new Map<string, Handler[]>();
  const emittedBusEvents: Array<{ name: string; payload: unknown }> = [];
  const setModelCalls: Array<{ provider: string; id: string }> = [];
  const thinkingCalls: string[] = [];
  let level = opts.initialThinking ?? "high";

  const pi = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    events: {
      emit: (name: string, payload: unknown) => {
        emittedBusEvents.push({ name, payload });
      },
    },
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => {
      level = next;
      thinkingCalls.push(next);
    },
    setModel: async (model: any) => {
      setModelCalls.push({ provider: String(model.provider), id: model.id });
      if (opts.onSetModel) return opts.onSetModel(model);
      return true;
    },
  } as any;

  const emitAsync = async (name: string, event: any, ctx?: any) => {
    let lastResult: any;
    for (const h of handlers.get(name) ?? []) {
      lastResult = await h(event, ctx);
    }
    return lastResult;
  };

  return {
    pi,
    handlers,
    emittedBusEvents,
    setModelCalls,
    thinkingCalls,
    level: () => level,
    emitAsync,
  };
}

describe("backup-model failover settings schema (#1580)", () => {
  let tmpDir: string;
  const prevEnabled = process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED;
  const prevModels = process.env.PI_BACKUP_MODELS;
  const prevCooldown = process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES;

  beforeEach(() => {
    tmpDir = makeTempDir("pi-backup-failover-settings-");
    delete process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED;
    delete process.env.PI_BACKUP_MODELS;
    delete process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES;
    clearSettingsCache();
  });

  afterEach(() => {
    if (prevEnabled === undefined) delete process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED;
    else process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED = prevEnabled;
    if (prevModels === undefined) delete process.env.PI_BACKUP_MODELS;
    else process.env.PI_BACKUP_MODELS = prevModels;
    if (prevCooldown === undefined) delete process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES;
    else process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES = prevCooldown;
    clearSettingsCache();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("declares backup_model_failover_enabled with default false under Provider", () => {
    assert.equal(SETTINGS_KEYS.backup_model_failover_enabled?.type, "bool");
    assert.equal(SETTINGS_KEYS.backup_model_failover_enabled?.default, false);
    assert.equal(SETTINGS_KEYS.backup_model_failover_enabled?.env, "PI_BACKUP_MODEL_FAILOVER_ENABLED");
    assert.equal(SETTINGS_KEYS.backup_model_failover_enabled?.group, "Provider");
    assert.equal(getSetting(tmpDir, "backup_model_failover_enabled"), false);
  });

  it("declares backup_models with empty default list under Provider", () => {
    assert.equal(SETTINGS_KEYS.backup_models?.type, "string_list");
    assert.deepEqual(SETTINGS_KEYS.backup_models?.default, []);
    assert.equal(SETTINGS_KEYS.backup_models?.env, "PI_BACKUP_MODELS");
    assert.equal(SETTINGS_KEYS.backup_models?.group, "Provider");
    assert.deepEqual(getSetting(tmpDir, "backup_models"), []);
  });

  it("declares backup_model_failover_cooldown_minutes with default 10 under Provider", () => {
    const def = SETTINGS_KEYS.backup_model_failover_cooldown_minutes;
    assert.equal(def?.type, "int");
    assert.equal(def?.default, 10);
    assert.equal(def?.min, 0);
    assert.equal(def?.max, 1440);
    assert.equal(def?.env, "PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES");
    assert.equal(def?.group, "Provider");
    assert.equal(getSetting(tmpDir, "backup_model_failover_cooldown_minutes"), 10);
  });

  it("validates backup_model_failover_cooldown_minutes within integer range 0..1440", () => {
    assert.deepEqual(validateSetting("backup_model_failover_cooldown_minutes", 0), { ok: true, value: 0 });
    assert.deepEqual(validateSetting("backup_model_failover_cooldown_minutes", 10), { ok: true, value: 10 });
    assert.deepEqual(validateSetting("backup_model_failover_cooldown_minutes", 1440), { ok: true, value: 1440 });
    assert.deepEqual(parseSettingInput("backup_model_failover_cooldown_minutes", "15"), { ok: true, value: 15 });

    for (const bad of [-1, 1441, 2.5, "abc"]) {
      assert.equal(validateSetting("backup_model_failover_cooldown_minutes", bad).ok, false);
    }
    assert.equal(parseSettingInput("backup_model_failover_cooldown_minutes", "abc").ok, false);
  });

  it("reads PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES from environment", () => {
    process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES = "25";
    clearSettingsCache();
    assert.equal(getSetting(tmpDir, "backup_model_failover_cooldown_minutes"), 25);

    process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES = "0";
    clearSettingsCache();
    assert.equal(getSetting(tmpDir, "backup_model_failover_cooldown_minutes"), 0);
  });

  it("validates backup_models entries strictly as provider/model-id", () => {
    assert.deepEqual(
      validateSetting("backup_models", [" anthropic/claude-sonnet-4-5 ", "openai/gpt-4o"]),
      { ok: true, value: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"] },
    );
    assert.deepEqual(validateSetting("backup_models", []), { ok: true, value: [] });

    for (const bad of ["", "gpt-4o", "/gpt-4o", "openai/", "openai//gpt-4o", "openai/gpt 4o"]) {
      assert.equal(
        validateSetting("backup_models", [bad]).ok,
        false,
        `expected validateSetting to reject "${bad}"`,
      );
      assert.equal(
        parseSettingInput("backup_models", JSON.stringify([bad])).ok,
        false,
        `expected parseSettingInput to reject "${bad}"`,
      );
    }

    assert.deepEqual(
      validateSetting("backup_models", ["invalid", "google/gemini-2.5-pro"], { mode: "lenient" }),
      { ok: true, value: ["google/gemini-2.5-pro"] },
    );
  });

  it("reads PI_BACKUP_MODEL_FAILOVER_ENABLED from environment", () => {
    process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED = "true";
    clearSettingsCache();
    assert.equal(getSetting(tmpDir, "backup_model_failover_enabled"), true);
  });

  it("reads PI_BACKUP_MODELS comma list or JSON array from environment", () => {
    process.env.PI_BACKUP_MODELS = "anthropic/claude-sonnet-4-5, openai/gpt-4o";
    clearSettingsCache();
    assert.deepEqual(getSetting(tmpDir, "backup_models"), [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-4o",
    ]);

    process.env.PI_BACKUP_MODELS = JSON.stringify(["google/gemini-2.5-flash"]);
    clearSettingsCache();
    assert.deepEqual(getSetting(tmpDir, "backup_models"), ["google/gemini-2.5-flash"]);
  });

  it("exposes backup failover keys in PiDash /api/settings", () => {
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        backup_model_failover_enabled: true,
        backup_models: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
        backup_model_failover_cooldown_minutes: 15,
      }),
    );
    clearSettingsCache();

    const apiResult = collectSettings(tmpDir, "Provider", null);
    const enabledItem = apiResult.settings.find((s) => s.key === "backup_model_failover_enabled");
    const modelsItem = apiResult.settings.find((s) => s.key === "backup_models");
    const cooldownItem = apiResult.settings.find((s) => s.key === "backup_model_failover_cooldown_minutes");

    assert.ok(enabledItem, "backup_model_failover_enabled must be in /api/settings");
    assert.equal(enabledItem.effective, true);
    assert.equal(enabledItem.scopes.default, false);
    assert.ok(modelsItem, "backup_models must be in /api/settings");
    assert.deepEqual(modelsItem.effective, ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"]);
    assert.deepEqual(modelsItem.scopes.default, []);
    assert.ok(cooldownItem, "backup_model_failover_cooldown_minutes must be in /api/settings");
    assert.equal(cooldownItem.effective, 15);
    assert.equal(cooldownItem.scopes.default, 10);
  });

  it("validates backup_models format in PiDash SettingsPanel parser", () => {
    const validParsed = parseTypedSetting("anthropic/claude-sonnet-4-5, openai/gpt-4o", {
      key: "backup_models",
      description: "",
      type: "string_list",
      default: [],
      group: "Provider",
    } as any);
    assert.equal(validParsed.error, undefined);
    assert.deepEqual(validParsed.value, ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"]);

    const badParsed = parseTypedSetting("no-provider-slash", {
      key: "backup_models",
      description: "",
      type: "string_list",
      default: [],
      group: "Provider",
    } as any);
    assert.ok(badParsed.error, "SettingsPanel parser must reject entries without provider/model-id");
  });
});

describe("selectBackupModel() core behavior (#1580)", () => {
  const primary = fakeModel({
    provider: "anthropic",
    id: "claude-opus-4-6",
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
  });
  const backupSmallText = fakeModel({
    provider: "openai",
    id: "gpt-4o-mini",
    contextWindow: 16_000,
    input: ["text"],
    reasoning: false,
  });
  const backupLargeVision = fakeModel({
    provider: "google",
    id: "gemini-2.5-pro",
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
  });
  const backupReasoningNoHigh = fakeModel({
    provider: "openai",
    id: "o3-mini",
    contextWindow: 200_000,
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: null as any },
  });

  it("is a strict no-op when backup_model_failover_enabled is false", () => {
    const spy = createSpyLogger();
    const res = selectBackupModel(
      ["google/gemini-2.5-pro"],
      { estimatedTokens: 1000 },
      "HTTP 429 Too Many Requests",
      {
        enabled: false,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupLargeVision]),
        log: spy.logger,
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "disabled");
    assert.equal(spy.entries.length, 0, "default-off must emit no logs");
  });

  it("returns no_candidates when backup_models is empty", () => {
    const res = selectBackupModel(
      [],
      { estimatedTokens: 1000 },
      "503 Service Unavailable",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupLargeVision]),
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "no_candidates");
  });

  it("never retries mid-stream once assistant output started", () => {
    const spy = createSpyLogger();
    const res = selectBackupModel(
      ["google/gemini-2.5-pro"],
      { estimatedTokens: 1000 },
      "503 Service Unavailable",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupLargeVision]),
        streamedContent: true,
        log: spy.logger,
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "mid_stream");
    assert.ok(spy.entries.some((e) => e.message === "backup_model_failover_skipped"));
  });

  it("skips failover on genuine context-window overflow errors", () => {
    for (const overflowErr of [
      "prompt is too long: 213462 tokens > 200000 maximum",
      "maximum context length is 128000 tokens",
      "context_length_exceeded: input exceeds model limit",
      "413 Payload Too Large",
    ]) {
      assert.equal(isGenuineContextOverflowError(overflowErr), true, `expected overflow: ${overflowErr}`);
      const res = selectBackupModel(
        ["google/gemini-2.5-pro"],
        { estimatedTokens: 1000 },
        overflowErr,
        {
          enabled: true,
          currentModel: primary,
          modelRegistry: makeRegistry([primary, backupLargeVision]),
        },
      );
      assert.equal(res.ok, false, `must not fail over on overflow: ${overflowErr}`);
      if (!res.ok) assert.equal(res.reason, "context_overflow");
    }
  });

  it("recovers when upstream misclassifies a 429 TPM rate-limit error as overflow", () => {
    const misclassified = selectBackupModel(
      ["google/gemini-2.5-pro"],
      { estimatedTokens: 1000 },
      '429 {"error":{"message":"too many tokens in TPM window"}}',
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupLargeVision]),
        upstreamContextOverflow: true,
      },
    );
    assert.equal(misclassified.ok, true);
    if (misclassified.ok) assert.equal(misclassified.spec, "google/gemini-2.5-pro");
  });

  it("classifies transient pre-stream errors separately from client/auth errors", () => {
    for (const transient of [
      "HTTP 429 Too Many Requests",
      "500 Internal Server Error",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
      "anthropic API error (529): overloaded_error",
      "rate_limit_exceeded: requests per minute exceeded",
      "insufficient_quota: exceeded your current quota",
      "fetch failed: ECONNRESET",
      "connect ETIMEDOUT 10.0.0.1:443",
      "socket hang up",
      "RESOURCE_EXHAUSTED",
    ]) {
      assert.equal(isTransientPreStreamError(transient), true, `expected transient: ${transient}`);
    }

    for (const nonTransient of [
      "400 Bad Request: invalid tool schema",
      "401 Unauthorized: invalid api key",
      "403 Forbidden: access denied",
      "404 Not Found: model does not exist",
      "422 Unprocessable Entity",
    ]) {
      assert.equal(isTransientPreStreamError(nonTransient), false, `expected non-transient: ${nonTransient}`);
    }
  });

  it("filters candidates by validity, availability, image support in configured order", () => {
    const spy = createSpyLogger();
    const res = selectBackupModel(
      [
        "bad-spec",
        "anthropic/claude-opus-4-6",
        "missing/model-x",
        "openai/gpt-4o-mini",
        "google/gemini-2.5-pro",
      ],
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect this screenshot" },
              { type: "image", data: "abc", mimeType: "image/png" },
            ],
          },
        ],
        estimatedTokens: 50_000,
      },
      "HTTP 503 Service Unavailable",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupSmallText, backupLargeVision]),
        thinkingLevel: "xhigh",
        log: spy.logger,
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.spec, "google/gemini-2.5-pro");
      assert.equal(res.thinkingLevel, "high");
      assert.equal(res.hasImages, true);
      assert.deepEqual(
        res.skipped.map((s) => `${s.spec}:${s.reason}`),
        [
          "bad-spec:invalid_spec",
          "anthropic/claude-opus-4-6:already_tried",
          "missing/model-x:unavailable",
          "openai/gpt-4o-mini:no_image_support",
        ],
      );
    }
    assert.ok(spy.entries.some((e) => e.message === "backup_model_failover_selected"));
  });

  it("enforces strictly below 90% context-window threshold", () => {
    assert.equal(DEFAULT_MAX_CONTEXT_FIT_RATIO, 0.9);
    const exact90 = Math.floor(16_000 * 0.9);

    const resAt90 = selectBackupModel(
      ["openai/gpt-4o-mini", "google/gemini-2.5-pro"],
      { estimatedTokens: exact90 },
      "HTTP 429 Too Many Requests",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupSmallText, backupLargeVision]),
      },
    );
    assert.equal(resAt90.ok, true);
    if (resAt90.ok) {
      assert.equal(resAt90.spec, "google/gemini-2.5-pro");
      assert.equal(resAt90.skipped[0]?.reason, "context_too_large");
    }

    const resBelow90 = selectBackupModel(
      ["openai/gpt-4o-mini", "google/gemini-2.5-pro"],
      { estimatedTokens: exact90 - 1 },
      "HTTP 429 Too Many Requests",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupSmallText, backupLargeVision]),
        thinkingLevel: "high",
      },
    );
    assert.equal(resBelow90.ok, true);
    if (resBelow90.ok) {
      assert.equal(resBelow90.spec, "openai/gpt-4o-mini");
      assert.equal(resBelow90.thinkingLevel, "off");
    }
  });

  it("clamps thinking level safely for non-reasoning or limited-reasoning backup models", () => {
    assert.equal(clampBackupThinkingLevel(backupSmallText, "high"), "off");
    assert.equal(clampBackupThinkingLevel(backupLargeVision, "max"), "high");
    assert.equal(clampBackupThinkingLevel(backupReasoningNoHigh, "high"), "medium");
    assert.equal(clampBackupThinkingLevel(backupReasoningNoHigh, "low"), "low");
  });

  it("logs backup_model_failover_exhausted when all candidates are filtered out", () => {
    const spy = createSpyLogger();
    const res = selectBackupModel(
      ["openai/gpt-4o-mini"],
      { estimatedTokens: 15_500 },
      "502 Bad Gateway",
      {
        enabled: true,
        currentModel: primary,
        modelRegistry: makeRegistry([primary, backupSmallText]),
        log: spy.logger,
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "exhausted");
    assert.ok(spy.entries.some((e) => e.level === "warn" && e.message === "backup_model_failover_exhausted"));
  });

  it("detects images, assistant output, token estimates accurately in helper utilities", () => {
    assert.deepEqual(parseProviderModelSpec("openai/gpt-4o"), { provider: "openai", model: "gpt-4o" });
    assert.equal(parseProviderModelSpec("invalid"), null);

    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [], usage: { output: 0 } }), false);
    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [{ type: "text", text: "hi" }] }), true);
    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash" }] }), true);
    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [], usage: { output: 5 } }), true);

    assert.equal(contextHasImages({ messages: [{ role: "toolResult", content: [{ type: "image", data: "x" }] }] }), true);
    assert.equal(contextHasImages({ messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }), false);

    assert.ok(estimateContextTokens({ messages: [{ role: "user", content: "a".repeat(400) }] }) >= 100);
    assert.ok(estimateContextTokens({ messages: [{ role: "user", content: [{ type: "image", data: "x" }] }] }) >= 1200);
  });
});

describe("registerBackupModelFailover() lifecycle integration (#1580)", () => {
  const primary = fakeModel({
    provider: "anthropic",
    id: "claude-opus-4-6",
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
  });
  const backup1 = fakeModel({
    provider: "google",
    id: "gemini-2.5-pro",
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
  });
  const backup2 = fakeModel({
    provider: "openai",
    id: "gpt-4o",
    contextWindow: 128_000,
    input: ["text", "image"],
    reasoning: false,
  });

  function makeBeforeSettleEvent(failedMsg: Record<string, unknown>, extraMessages: unknown[] = []) {
    const userMsg = { role: "user", content: [{ type: "text", text: "Hello" }] };
    return {
      type: "agent_before_settle",
      outcome: "error",
      entries: [],
      continue: false,
      context: {
        contextEntries: [
          { sourceEntry: { id: "entry-user", type: "message" }, messages: [userMsg] },
          { sourceEntry: { id: "entry-failed-assistant", type: "message" }, messages: [failedMsg] },
        ],
        contextMessages: [userMsg, ...extraMessages, failedMsg],
        llmMessages: [userMsg, ...extraMessages, failedMsg],
        pendingMessages: [],
        canContinue: false,
      },
    };
  }

  it("does nothing when backup_model_failover_enabled is false", async () => {
    const fake = createFakePi();
    const notifications: string[] = [];
    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: false, backupModels: ["google/gemini-2.5-pro"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1]),
      hasUI: true,
      ui: { notify: (msg: string) => notifications.push(msg) },
      getContextUsage: () => ({ tokens: 2000 }),
    };

    const result = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "HTTP 429 Too Many Requests",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );

    assert.equal(result, undefined);
    assert.equal(fake.setModelCalls.length, 0);
    assert.equal(notifications.length, 0);
  });

  it("switches model, clamps thinking, omits failed assistant entry on pre-stream error", async () => {
    const fake = createFakePi({ initialThinking: "max" });
    const spy = createSpyLogger();

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o"] }),
      log: spy.logger,
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 5000 }),
    };

    await fake.emitAsync("before_agent_start", {}, ctx);

    const result = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );

    assert.deepEqual(fake.setModelCalls, [{ provider: "google", id: "gemini-2.5-pro" }]);
    assert.equal(fake.level(), "high");
    assert.ok(
      fake.emittedBusEvents.some((e) => e.name === "providers:suppress-thinking-save"),
      "must suppress thinking preference persistence during failover",
    );
    assert.deepEqual(result, {
      entries: [{ type: "context_edit", targetId: "entry-failed-assistant", replacement: null }],
      continue: true,
    });
  });

  it("emits a warning UI notification in interactive TUI sessions on failover", async () => {
    const fake = createFakePi({ initialThinking: "max" });
    const notifications: Array<{ msg: string; level: string }> = [];

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1]),
      hasUI: true,
      ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) },
      getContextUsage: () => ({ tokens: 5000 }),
    };

    await fake.emitAsync("before_agent_start", {}, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "warning");
    assert.match(notifications[0].msg, /google\/gemini-2\.5-pro/);
  });

  it("blocks failover if content already streamed via message_update", async () => {
    const fake = createFakePi();
    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 5000 }),
    };

    await fake.emitAsync("before_agent_start", {}, ctx);
    await fake.emitAsync("message_update", { assistantMessageEvent: { type: "text_delta", delta: "partial" } }, ctx);

    const result = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [{ type: "text", text: "partial" }],
        usage: { output: 3 },
      }),
      ctx,
    );

    assert.equal(result, undefined);
    assert.equal(fake.setModelCalls.length, 0);
  });

  it("blocks failover on a later turn within the same run after earlier tool execution or output", async () => {
    const fake = createFakePi();
    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 5000 }),
    };

    // Turn 0 ran a tool, then turn 1 failed before emitting content.
    await fake.emitAsync("before_agent_start", {}, ctx);
    await fake.emitAsync("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} }, ctx);
    await fake.emitAsync("turn_start", { turnIndex: 1 }, ctx);
    await fake.emitAsync("message_start", { message: { role: "assistant" } }, ctx);

    const result = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );

    assert.equal(result, undefined);
    assert.equal(fake.setModelCalls.length, 0);
  });

  it("falls through to the next backup when pi.setModel returns false", async () => {
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => model.provider !== "google",
    });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };

    await fake.emitAsync("before_agent_start", {}, ctx);

    const first = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );

    assert.deepEqual(fake.setModelCalls, [
      { provider: "google", id: "gemini-2.5-pro" },
      { provider: "openai", id: "gpt-4o" },
    ]);
    assert.equal(fake.level(), "off");
    assert.equal(first?.continue, true);
  });

  it("stops retrying once all backup candidates are exhausted in a run", async () => {
    const fake = createFakePi({ initialThinking: "high" });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({ enabled: true, backupModels: ["openai/gpt-4o"] }),
    });

    const ctx = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };

    await fake.emitAsync("before_agent_start", {}, ctx);

    const first = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    assert.equal(first?.continue, true);

    ctx.model = backup2;
    const second = await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "openai",
        model: "gpt-4o",
        stopReason: "error",
        errorMessage: "502 Bad Gateway",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    assert.equal(second, undefined);
    assert.equal(fake.setModelCalls.length, 1);
  });

  it("auto-returns to original primary model on next turn after cooldown elapses", async () => {
    let clockMs = 1_000_000;
    const notifications: Array<{ msg: string; level: string }> = [];
    const spy = createSpyLogger();
    const ctx: any = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup2]),
      hasUI: true,
      ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) },
      getContextUsage: () => ({ tokens: 2000 }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 10,
      }),
      log: spy.logger,
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);
    assert.equal(ctx.model.id, "gpt-4o");
    assert.equal(fake.level(), "off");

    // Advance clock past 10m cooldown.
    clockMs += 10 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "next" }, ctx);

    assert.equal(ctx.model.provider, "anthropic");
    assert.equal(ctx.model.id, "claude-opus-4-6");
    assert.equal(fake.level(), "high");
    assert.ok(spy.entries.some((e) => e.message === "backup_model_failover_returned_to_primary"));
    assert.ok(notifications.some((n) => n.level === "info" && /anthropic\/claude-opus-4-6/.test(n.msg)));
  });

  it("stays on backup model before cooldown elapses", async () => {
    let clockMs = 1_000_000;
    const ctx: any = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 10,
      }),
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);

    clockMs += 9 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "still cooling" }, ctx);

    assert.equal(ctx.model.id, "gpt-4o");
    assert.equal(fake.setModelCalls.length, 1);
  });

  it("stays sticky on backup model when cooldownMinutes is 0", async () => {
    let clockMs = 1_000_000;
    const ctx: any = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 0,
      }),
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);

    clockMs += 24 * 60 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "later" }, ctx);

    assert.equal(ctx.model.id, "gpt-4o");
    assert.equal(fake.setModelCalls.length, 1);
  });

  it("cancels pending auto-return when user switches models manually", async () => {
    let clockMs = 1_000_000;
    const ctx: any = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup1, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    const handle = registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 5,
      }),
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);

    // User manually picks backup1.
    ctx.model = backup1;
    handle.onModelSelect({ model: backup1, source: "cycle" });

    clockMs += 10 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "manual choice kept" }, ctx);

    assert.equal(ctx.model.id, "gemini-2.5-pro");
    assert.equal(fake.setModelCalls.length, 1);
  });

  it("cancels pending auto-return when user explicitly re-selects the active backup model", async () => {
    let clockMs = 1_000_000;
    const ctx: any = {
      cwd: "/tmp/proj",
      model: primary,
      modelRegistry: makeRegistry([primary, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: 2000 }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    const handle = registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 5,
      }),
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4-6",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);
    assert.equal(ctx.model.id, "gpt-4o");

    // User explicitly selects the active backup model itself -> cancels pending auto-return.
    handle.onModelSelect({ model: backup2, source: "set" });

    clockMs += 10 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "keep explicit backup" }, ctx);

    assert.equal(ctx.model.id, "gpt-4o");
    assert.equal(fake.setModelCalls.length, 1);
  });

  it("skips auto-return when context grew beyond primary 90% window", async () => {
    let clockMs = 1_000_000;
    const spy = createSpyLogger();
    const smallPrimary = fakeModel({
      provider: "anthropic",
      id: "claude-small",
      contextWindow: 10_000,
      input: ["text"],
      reasoning: true,
    });
    let currentTokens = 2000;
    const ctx: any = {
      cwd: "/tmp/proj",
      model: smallPrimary,
      modelRegistry: makeRegistry([smallPrimary, backup2]),
      hasUI: false,
      getContextUsage: () => ({ tokens: currentTokens }),
    };
    const fake = createFakePi({
      initialThinking: "high",
      onSetModel: async (model) => {
        ctx.model = model;
        return true;
      },
    });

    registerBackupModelFailover(fake.pi, {
      getConfig: () => ({
        enabled: true,
        backupModels: ["openai/gpt-4o"],
        cooldownMinutes: 5,
      }),
      log: spy.logger,
      now: () => clockMs,
    });

    await fake.emitAsync("before_agent_start", { prompt: "first" }, ctx);
    await fake.emitAsync(
      "agent_before_settle",
      makeBeforeSettleEvent({
        role: "assistant",
        provider: "anthropic",
        model: "claude-small",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
        usage: { output: 0 },
      }),
      ctx,
    );
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);

    currentTokens = 9500; // >= 90% of 10_000
    clockMs += 5 * 60_000;
    await fake.emitAsync("before_agent_start", { prompt: "too large for primary" }, ctx);

    assert.equal(ctx.model.id, "gpt-4o");
    assert.equal(fake.setModelCalls.length, 1);
    assert.ok(spy.entries.some((e) => e.message === "backup_model_failover_return_skipped"));
  });
});
