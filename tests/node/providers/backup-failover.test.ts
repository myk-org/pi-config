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
    logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"), child: () => ({} as any) } as any,
  };
}

function makeRegistry(available: BackupModelCandidate[]): BackupModelRegistryLike {
  return {
    getAvailable: () => available,
    find: (provider: string, id: string) => available.find((m) => m.provider === provider && m.id === id),
  };
}

function createFakePi(opts: { initialThinking?: string; onSetModel?: (model: any) => Promise<boolean> } = {}) {
  const handlers = new Map<string, Handler[]>();
  const emittedBusEvents: Array<{ name: string; payload: unknown }> = [];
  const setModelCalls: Array<{ provider: string; id: string }> = [];
  let level = opts.initialThinking ?? "high";

  const pi = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    events: { emit: (name: string, payload: unknown) => { emittedBusEvents.push({ name, payload }); } },
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => { level = next; },
    setModel: async (model: any) => {
      setModelCalls.push({ provider: String(model.provider), id: model.id });
      return opts.onSetModel ? opts.onSetModel(model) : true;
    },
  } as any;

  const emitAsync = async (name: string, event: any, ctx?: any) => {
    let lastResult: any;
    for (const h of handlers.get(name) ?? []) lastResult = await h(event, ctx);
    return lastResult;
  };

  return { pi, emittedBusEvents, setModelCalls, level: () => level, emitAsync };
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

  it("declares defaults, ranges, and strict provider/model-id validation", () => {
    assert.equal(SETTINGS_KEYS.backup_model_failover_enabled?.default, false);
    assert.deepEqual(SETTINGS_KEYS.backup_models?.default, []);
    assert.equal(SETTINGS_KEYS.backup_model_failover_cooldown_minutes?.default, 10);
    assert.equal(getSetting(tmpDir, "backup_model_failover_enabled"), false);
    assert.equal(getSetting(tmpDir, "backup_model_failover_cooldown_minutes"), 10);

    assert.deepEqual(validateSetting("backup_model_failover_cooldown_minutes", 0), { ok: true, value: 0 });
    assert.deepEqual(validateSetting("backup_model_failover_cooldown_minutes", 1440), { ok: true, value: 1440 });
    for (const bad of [-1, 1441, 2.5, "abc"]) {
      assert.equal(validateSetting("backup_model_failover_cooldown_minutes", bad).ok, false);
    }

    assert.deepEqual(
      validateSetting("backup_models", [" anthropic/claude-sonnet-4-5 ", "openai/gpt-4o"]),
      { ok: true, value: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"] },
    );
    for (const bad of ["", "gpt-4o", "/gpt-4o", "openai/", "openai//gpt-4o", "openai/gpt 4o"]) {
      assert.equal(validateSetting("backup_models", [bad]).ok, false);
      assert.equal(parseSettingInput("backup_models", JSON.stringify([bad])).ok, false);
    }
    assert.deepEqual(
      validateSetting("backup_models", ["invalid", "google/gemini-2.5-pro"], { mode: "lenient" }),
      { ok: true, value: ["google/gemini-2.5-pro"] },
    );
  });

  it("reads env overrides and exposes validated keys in PiDash /api/settings and SettingsPanel parser", () => {
    process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED = "true";
    process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES = "25";
    process.env.PI_BACKUP_MODELS = "anthropic/claude-sonnet-4-5, openai/gpt-4o";
    clearSettingsCache();
    assert.equal(getSetting(tmpDir, "backup_model_failover_enabled"), true);
    assert.equal(getSetting(tmpDir, "backup_model_failover_cooldown_minutes"), 25);
    assert.deepEqual(getSetting(tmpDir, "backup_models"), ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"]);

    process.env.PI_BACKUP_MODELS = JSON.stringify(["google/gemini-2.5-flash"]);
    clearSettingsCache();
    assert.deepEqual(getSetting(tmpDir, "backup_models"), ["google/gemini-2.5-flash"]);

    delete process.env.PI_BACKUP_MODEL_FAILOVER_ENABLED;
    delete process.env.PI_BACKUP_MODELS;
    delete process.env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES;
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ backup_model_failover_enabled: true, backup_models: ["openai/gpt-4o"], backup_model_failover_cooldown_minutes: 15 }),
    );
    clearSettingsCache();

    const settings = collectSettings(tmpDir, "Model Failover", null).settings;
    assert.equal(settings.find((s) => s.key === "backup_model_failover_enabled")?.effective, true);
    assert.deepEqual(settings.find((s) => s.key === "backup_models")?.effective, ["openai/gpt-4o"]);
    assert.equal(settings.find((s) => s.key === "backup_model_failover_cooldown_minutes")?.effective, 15);

    const parsedOk = parseTypedSetting("anthropic/claude-sonnet-4-5, openai/gpt-4o", { key: "backup_models", type: "string_list", default: [] } as any);
    assert.deepEqual(parsedOk.value, ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"]);
    assert.ok(parseTypedSetting("no-provider-slash", { key: "backup_models", type: "string_list", default: [] } as any).error);
  });
});

describe("selectBackupModel() core behavior (#1580)", () => {
  const primary = fakeModel({ provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000, input: ["text", "image"], reasoning: true });
  const backupSmallText = fakeModel({ provider: "openai", id: "gpt-4o-mini", contextWindow: 16_000, input: ["text"], reasoning: false });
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

  it("no-ops when disabled, empty candidates, or mid-stream", () => {
    const spy = createSpyLogger();
    const reg = makeRegistry([primary, backupLargeVision]);
    const disabled = selectBackupModel(["google/gemini-2.5-pro"], { estimatedTokens: 1000 }, "HTTP 429", { enabled: false, currentModel: primary, modelRegistry: reg, log: spy.logger });
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.reason, "disabled");
    assert.equal(spy.entries.length, 0);

    const empty = selectBackupModel([], { estimatedTokens: 1000 }, "503", { enabled: true, currentModel: primary, modelRegistry: reg });
    assert.equal(empty.ok ? "" : empty.reason, "no_candidates");

    const mid = selectBackupModel(["google/gemini-2.5-pro"], { estimatedTokens: 1000 }, "503", { enabled: true, currentModel: primary, modelRegistry: reg, streamedContent: true, log: spy.logger });
    assert.equal(mid.ok ? "" : mid.reason, "mid_stream");
  });

  it("distinguishes genuine context overflow, misclassified 429 TPM, transient errors, and client/auth errors", () => {
    const reg = makeRegistry([primary, backupLargeVision]);
    for (const err of ["prompt is too long: 213462 tokens > 200000 maximum", "context_length_exceeded", "413 Payload Too Large"]) {
      assert.equal(isGenuineContextOverflowError(err), true);
      const res = selectBackupModel(["google/gemini-2.5-pro"], { estimatedTokens: 1000 }, err, { enabled: true, currentModel: primary, modelRegistry: reg });
      assert.equal(res.ok ? "" : res.reason, "context_overflow");
    }

    const tpm = selectBackupModel(["google/gemini-2.5-pro"], { estimatedTokens: 1000 }, '429 {"error":{"message":"too many tokens in TPM window"}}', {
      enabled: true,
      currentModel: primary,
      modelRegistry: reg,
      upstreamContextOverflow: true,
    });
    assert.equal(tpm.ok, true);

    for (const transient of ["HTTP 429", "502 Bad Gateway", "503 Service Unavailable", "overloaded_error", "ECONNRESET", "RESOURCE_EXHAUSTED"]) {
      assert.equal(isTransientPreStreamError(transient), true);
    }
    for (const client of ["400 Bad Request", "401 Unauthorized", "403 Forbidden", "404 Not Found"]) {
      assert.equal(isTransientPreStreamError(client), false);
    }
  });

  it("filters candidates by validity, availability, image support, strict 90% context fit, and clamps thinking", () => {
    const spy = createSpyLogger();
    const reg = makeRegistry([primary, backupSmallText, backupLargeVision]);
    const res = selectBackupModel(
      ["bad-spec", "anthropic/claude-opus-4-6", "missing/model-x", "openai/gpt-4o-mini", "google/gemini-2.5-pro"],
      { messages: [{ role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }] }], estimatedTokens: 50_000 },
      "HTTP 503",
      { enabled: true, currentModel: primary, modelRegistry: reg, thinkingLevel: "xhigh", log: spy.logger },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.spec, "google/gemini-2.5-pro");
      assert.equal(res.thinkingLevel, "high");
      assert.deepEqual(res.skipped.map((s) => `${s.spec}:${s.reason}`), [
        "bad-spec:invalid_spec",
        "anthropic/claude-opus-4-6:already_tried",
        "missing/model-x:unavailable",
        "openai/gpt-4o-mini:no_image_support",
      ]);
    }

    assert.equal(DEFAULT_MAX_CONTEXT_FIT_RATIO, 0.9);
    const exact90 = Math.floor(16_000 * 0.9);
    const at90 = selectBackupModel(["openai/gpt-4o-mini", "google/gemini-2.5-pro"], { estimatedTokens: exact90 }, "429", { enabled: true, currentModel: primary, modelRegistry: reg });
    assert.equal(at90.ok ? at90.spec : "", "google/gemini-2.5-pro");
    const below90 = selectBackupModel(["openai/gpt-4o-mini"], { estimatedTokens: exact90 - 1 }, "429", { enabled: true, currentModel: primary, modelRegistry: reg, thinkingLevel: "high" });
    assert.equal(below90.ok ? below90.thinkingLevel : "", "off");

    const exhausted = selectBackupModel(["openai/gpt-4o-mini"], { estimatedTokens: 15_500 }, "502", { enabled: true, currentModel: primary, modelRegistry: reg, log: spy.logger });
    assert.equal(exhausted.ok ? "" : exhausted.reason, "exhausted");

    assert.equal(clampBackupThinkingLevel(backupSmallText, "high"), "off");
    assert.equal(clampBackupThinkingLevel(backupLargeVision, "max"), "high");
    assert.equal(clampBackupThinkingLevel(backupReasoningNoHigh, "high"), "medium");
    assert.deepEqual(parseProviderModelSpec("openai/gpt-4o"), { provider: "openai", model: "gpt-4o" });
    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [], usage: { output: 0 } }), false);
    assert.equal(assistantMessageHasOutput({ role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash" }] }), true);
    assert.equal(contextHasImages({ messages: [{ role: "toolResult", content: [{ type: "image", data: "x" }] }] }), true);
    assert.ok(estimateContextTokens({ messages: [{ role: "user", content: [{ type: "image", data: "x" }] }] }) >= 1200);
  });
});

describe("registerBackupModelFailover() lifecycle integration (#1580)", () => {
  const primary = fakeModel({ provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000, input: ["text", "image"], reasoning: true });
  const backup1 = fakeModel({
    provider: "google",
    id: "gemini-2.5-pro",
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
  });
  const backup2 = fakeModel({ provider: "openai", id: "gpt-4o", contextWindow: 128_000, input: ["text", "image"], reasoning: false });

  function makeBeforeSettleEvent(failedMsg: Record<string, unknown>) {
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
        contextMessages: [userMsg, failedMsg],
        llmMessages: [userMsg, failedMsg],
        pendingMessages: [],
        canContinue: false,
      },
    };
  }

  const preStreamError = (model = "claude-opus-4-6", provider = "anthropic", errorMessage = "503 Service Unavailable") => ({
    role: "assistant",
    provider,
    model,
    stopReason: "error",
    errorMessage,
    content: [],
    usage: { output: 0 },
  });

  it("no-ops when disabled, and switches model + clamps thinking + notifies TUI + omits failed entry when enabled", async () => {
    const offFake = createFakePi();
    registerBackupModelFailover(offFake.pi, { getConfig: () => ({ enabled: false, backupModels: ["google/gemini-2.5-pro"] }) });
    const baseCtx = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup1, backup2]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
    assert.equal(await offFake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), baseCtx), undefined);
    assert.equal(offFake.setModelCalls.length, 0);

    const fake = createFakePi({ initialThinking: "max" });
    const notifications: Array<{ msg: string; level: string }> = [];
    registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o"] }) });
    const tuiCtx = { ...baseCtx, hasUI: true, ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) } };
    await fake.emitAsync("before_agent_start", {}, tuiCtx);
    const result = await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), tuiCtx);

    assert.deepEqual(fake.setModelCalls, [{ provider: "google", id: "gemini-2.5-pro" }]);
    assert.equal(fake.level(), "high");
    assert.ok(fake.emittedBusEvents.some((e) => e.name === "providers:suppress-thinking-save"));
    assert.deepEqual(result, { entries: [{ type: "context_edit", targetId: "entry-failed-assistant", replacement: null }], continue: true });
    assert.equal(notifications[0]?.level, "warning");
    assert.match(notifications[0]?.msg ?? "", /google\/gemini-2\.5-pro/);
  });

  it("blocks failover after streamed output or earlier tool execution in the same run", async () => {
    for (const mode of ["stream", "tool"] as const) {
      const fake = createFakePi();
      registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro"] }) });
      const ctx = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup1]), hasUI: false, getContextUsage: () => ({ tokens: 5000 }) };
      await fake.emitAsync("before_agent_start", {}, ctx);
      if (mode === "stream") {
        await fake.emitAsync("message_update", { assistantMessageEvent: { type: "text_delta", delta: "partial" } }, ctx);
      } else {
        await fake.emitAsync("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} }, ctx);
        await fake.emitAsync("turn_start", { turnIndex: 1 }, ctx);
      }
      const res = await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), ctx);
      assert.equal(res, undefined);
      assert.equal(fake.setModelCalls.length, 0);
    }
  });

  it("falls through when setModel returns false and stops retrying once candidates are exhausted", async () => {
    const fake = createFakePi({ initialThinking: "high", onSetModel: async (m) => m.provider !== "google" });
    registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o"] }) });
    const ctx: any = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup1, backup2]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
    await fake.emitAsync("before_agent_start", {}, ctx);

    const first = await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), ctx);
    assert.deepEqual(fake.setModelCalls, [{ provider: "google", id: "gemini-2.5-pro" }, { provider: "openai", id: "gpt-4o" }]);
    assert.equal(fake.level(), "off");
    assert.equal(first?.continue, true);

    ctx.model = backup2;
    assert.equal(await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError("gpt-4o", "openai", "502 Bad Gateway")), ctx), undefined);
  });

  it("auto-returns to primary after cooldown elapses, stays on backup before cooldown or when cooldown=0", async () => {
    let clockMs = 1_000_000;
    const ctx: any = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup2]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
    const fake = createFakePi({ initialThinking: "high", onSetModel: async (m) => { ctx.model = m; return true; } });
    registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 10 }), now: () => clockMs });

    await fake.emitAsync("before_agent_start", {}, ctx);
    await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), ctx);
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);
    assert.equal(ctx.model.id, "gpt-4o");

    clockMs += 9 * 60_000;
    await fake.emitAsync("before_agent_start", {}, ctx);
    assert.equal(ctx.model.id, "gpt-4o");

    clockMs += 60_000;
    await fake.emitAsync("before_agent_start", {}, ctx);
    assert.equal(ctx.model.id, "claude-opus-4-6");
    assert.equal(fake.level(), "high");

    // cooldownMinutes=0 stays sticky
    const stickyCtx: any = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup2]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
    const stickyFake = createFakePi({ initialThinking: "high", onSetModel: async (m) => { stickyCtx.model = m; return true; } });
    registerBackupModelFailover(stickyFake.pi, { getConfig: () => ({ enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 0 }), now: () => clockMs });
    await stickyFake.emitAsync("before_agent_start", {}, stickyCtx);
    await stickyFake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), stickyCtx);
    await stickyFake.emitAsync("agent_settled", { aborted: false }, stickyCtx);
    clockMs += 24 * 60 * 60_000;
    await stickyFake.emitAsync("before_agent_start", {}, stickyCtx);
    assert.equal(stickyCtx.model.id, "gpt-4o");
  });

  it("a thinking level chosen on the backup model goes back to the primary model", async () => {
    for (const [chosen, expected] of [[undefined, "max"], ["low", "low"]] as const) {
      let clockMs = 1_000_000;
      const ctx: any = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup1]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
      const fake = createFakePi({ initialThinking: "max", onSetModel: async (m) => { ctx.model = m; return true; } });
      const handle = registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["google/gemini-2.5-pro"], cooldownMinutes: 5 }), now: () => clockMs });
      await fake.emitAsync("before_agent_start", {}, ctx);
      await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), ctx);
      assert.equal(fake.level(), "high", "the backup model has no max");
      if (chosen) fake.pi.setThinkingLevel(chosen);
      assert.equal(handle.primaryModel()?.thinking, expected);
      clockMs += 5 * 60_000;
      await fake.emitAsync("before_agent_start", {}, ctx);
      assert.equal(ctx.model.id, primary.id);
      assert.equal(handle.primaryModel(), undefined);
      if (chosen) assert.equal(fake.level(), expected);
    }
  });

  it("cancels pending auto-return on manual model switch/re-select or when context exceeds primary 90% window", async () => {
    let clockMs = 1_000_000;
    for (const action of ["switch", "reselect"] as const) {
      const ctx: any = { cwd: "/tmp/proj", model: primary, modelRegistry: makeRegistry([primary, backup1, backup2]), hasUI: false, getContextUsage: () => ({ tokens: 2000 }) };
      const fake = createFakePi({ initialThinking: "high", onSetModel: async (m) => { ctx.model = m; return true; } });
      const handle = registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 }), now: () => clockMs });
      await fake.emitAsync("before_agent_start", {}, ctx);
      await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError()), ctx);
      await fake.emitAsync("agent_settled", { aborted: false }, ctx);
      if (action === "switch") {
        ctx.model = backup1;
        handle.onModelSelect({ model: backup1, source: "cycle" });
      } else {
        handle.onModelSelect({ model: backup2, source: "set" });
      }
      clockMs += 10 * 60_000;
      await fake.emitAsync("before_agent_start", {}, ctx);
      assert.equal(ctx.model.id, action === "switch" ? "gemini-2.5-pro" : "gpt-4o");
    }

    const smallPrimary = fakeModel({ provider: "anthropic", id: "claude-small", contextWindow: 10_000, input: ["text"], reasoning: true });
    let tokens = 2000;
    const ctx: any = { cwd: "/tmp/proj", model: smallPrimary, modelRegistry: makeRegistry([smallPrimary, backup2]), hasUI: false, getContextUsage: () => ({ tokens }) };
    const fake = createFakePi({ initialThinking: "high", onSetModel: async (m) => { ctx.model = m; return true; } });
    registerBackupModelFailover(fake.pi, { getConfig: () => ({ enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 }), now: () => clockMs });
    await fake.emitAsync("before_agent_start", {}, ctx);
    await fake.emitAsync("agent_before_settle", makeBeforeSettleEvent(preStreamError("claude-small")), ctx);
    await fake.emitAsync("agent_settled", { aborted: false }, ctx);
    tokens = 9500;
    clockMs += 5 * 60_000;
    await fake.emitAsync("before_agent_start", {}, ctx);
    assert.equal(ctx.model.id, "gpt-4o");
  });
});
