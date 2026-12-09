/**
 * Unit & integration tests for pi-sidecar opt-in pre-stream backup-model failover (#1580).
 *
 * Run: npx tsx --test packages/pi-sidecar/tests/test_ts/backup-failover.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  PiProviderRuntime,
  SessionStore,
  clampBackupThinkingLevel,
  isGenuineContextOverflowError,
  isTransientPreStreamError,
  readSidecarBackupFailoverConfig,
  type BackupFailoverConfig,
  type BackupModelCandidate,
  type CreatedRuntimeSession,
  type ProviderRuntime,
  type SidecarBackupFailoverInput,
  type StoredSession,
} from "../../src/sessions.js";
import { createRequestHandler } from "../../src/request-handler.js";
import { invoke } from "./helpers/invoke-handler.js";
import * as extFailover from "../../../../extensions/providers/backup-failover.js";

function makeModel(overrides: Partial<BackupModelCandidate> & { provider: string; id: string }): BackupModelCandidate {
  return {
    contextWindow: 200_000,
    input: ["text", "image"],
    reasoning: true,
    ...overrides,
  };
}

function makeFakeRuntime(opts: {
  config: BackupFailoverConfig;
  availableModels: BackupModelCandidate[];
  sessionFactory: (provider: string, model: string) => StoredSession;
}): ProviderRuntime {
  const realRuntime = new PiProviderRuntime({
    backupFailoverConfig: opts.config,
  });
  const registry = {
    getAvailable: () => opts.availableModels,
    find: (p: string, id: string) => opts.availableModels.find((m) => m.provider === p && m.id === id),
  };
  return {
    ready: true,
    discoveryError: null,
    getBackupFailoverConfig: () => realRuntime.getBackupFailoverConfig(),
    selectBackupModelForSession: (input: SidecarBackupFailoverInput) =>
      realRuntime.selectBackupModelForSession({
        ...input,
        modelRegistry: input.modelRegistry ?? registry,
      }),
    async getProviders() {
      return [];
    },
    async getModels() {
      return [];
    },
    async refreshModels() {
      return [];
    },
    async getProviderStatus(provider: string) {
      return {
        provider,
        registered: true,
        modelCount: 1,
        supportsSessionApiKey: true,
        authStatus: null,
        authCheck: null,
      };
    },
    async getModelsForApiKey() {
      return { models: [], modelListingSupported: false };
    },
    async createSession({ options }): Promise<CreatedRuntimeSession> {
      return {
        session: opts.sessionFactory(options.provider, options.model),
        pricingKnown: true,
        customToolNames: [],
        modelRegistry: registry,
      };
    },
    async dispose() {
      await realRuntime.dispose();
    },
  };
}

/**
 * Shared fake-SDK harness for SessionStore failover tests: one session whose
 * model/thinking level are mutable SDK state, whose prompt either fails
 * (per `failWhen`) or succeeds with `ran-on:<provider>/<model>`, and whose
 * setModel / setThinkingLevel / appendContextEdit behavior is configurable.
 */
function makeFailoverStore(opts: {
  config: BackupFailoverConfig;
  availableModels: BackupModelCandidate[];
  primary: BackupModelCandidate;
  now?: () => number;
  failWhen?: (spec: string, turn: number) => boolean;
  errorMessage?: string;
  throwOnError?: boolean;
  rejectWithUndefined?: boolean;
  emitDeltaBeforeError?: boolean;
  emitDeltaOnSuccess?: boolean;
  successText?: string;
  trackMessages?: boolean;
  cleanupThrows?: (turn: number) => boolean;
  setModelThrowsOnProvider?: string;
  setModelGateProvider?: string;
  setThinkingThrowsOnProvider?: string;
}) {
  const state = {
    sdkModel: opts.primary as any,
    sdkThinking: "high",
    switched: [] as string[],
    thinkingLevels: [] as string[],
    omittedEntryIds: [] as string[],
    branchEntries: [] as Array<{ id: string; type: string }>,
    messages: [] as any[],
    promptCalls: 0,
  };
  let releaseSetModel!: () => void;
  let setModelStarted!: () => void;
  const setModelGate = new Promise<void>((resolve) => {
    releaseSetModel = resolve;
  });
  const startedPromise = new Promise<void>((resolve) => {
    setModelStarted = resolve;
  });
  const errorMessage = opts.errorMessage ?? "503 Service Unavailable";

  const listeners: Array<(e: any) => void> = [];
  const emit = (event: any) => {
    for (const fn of listeners) fn(event);
  };
  const agentEnd = (stopReason: string, extra: Record<string, unknown>) => ({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        stopReason,
        content: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...extra,
      },
    ],
  });

  const session: any = {
    get model() {
      return state.sdkModel;
    },
    get thinkingLevel() {
      return state.sdkThinking as any;
    },
    messages: state.messages,
    sessionManager: {
      getLeafId: () => (state.branchEntries.length > 0 ? state.branchEntries[state.branchEntries.length - 1].id : null),
      getBranch: () => state.branchEntries,
      appendContextEdit: (id: string, replacement: null) => {
        if (opts.cleanupThrows?.(state.promptCalls)) throw new Error("cleanup write error");
        if (replacement === null) state.omittedEntryIds.push(id);
        return `edit-${id}`;
      },
    },
    subscribe: (fn: (e: any) => void) => {
      listeners.push(fn);
      return () => {};
    },
    setModel: async (m: any) => {
      const spec = `${m.provider}/${m.id}`;
      if (opts.setModelGateProvider && m.provider === opts.setModelGateProvider) {
        setModelStarted();
        await setModelGate;
      }
      if (opts.setModelThrowsOnProvider && m.provider === opts.setModelThrowsOnProvider) {
        throw new Error(`${opts.setModelThrowsOnProvider} setModel rejected`);
      }
      state.sdkModel = m;
      state.switched.push(spec);
    },
    setThinkingLevel: (lvl: any) => {
      if (opts.setThinkingThrowsOnProvider && state.sdkModel.provider === opts.setThinkingThrowsOnProvider) {
        throw new Error("thinking unsupported");
      }
      state.sdkThinking = String(lvl);
      state.thinkingLevels.push(String(lvl));
    },
    prompt: async (message: string) => {
      state.promptCalls++;
      const turn = state.promptCalls;
      const spec = `${state.sdkModel.provider}/${state.sdkModel.id}`;
      if (opts.trackMessages) state.messages.push({ role: "user", content: message });
      if (opts.failWhen?.(spec, turn)) {
        state.branchEntries.push({ id: `u${turn}`, type: "message" }, { id: `a${turn}`, type: "message" });
        if (opts.throwOnError) throw new Error(errorMessage);
        if (opts.emitDeltaBeforeError) {
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial answer" } });
        }
        emit(agentEnd("error", { errorMessage, ...(opts.emitDeltaBeforeError ? { content: [{ type: "text", text: "partial answer" }] } : {}) }));
        return;
      }
      if (opts.rejectWithUndefined) return Promise.reject(undefined);
      const text = opts.successText ?? `ran-on:${spec}`;
      if (opts.emitDeltaOnSuccess) {
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
      }
      emit(agentEnd("stop", {
        content: [{ type: "text", text }],
        usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      }));
    },
    dispose: () => {},
    abort: async () => {},
  };

  const store = new SessionStore({
    ...(opts.now ? { now: opts.now } : {}),
    runtime: makeFakeRuntime({
      config: opts.config,
      availableModels: opts.availableModels,
      sessionFactory: () => session,
    }),
  });

  return {
    store,
    state,
    releaseSetModel,
    setModelStarted: () => startedPromise,
    session,
  };
}

const PRIMARY_SPEC = "anthropic/claude-opus-4-6";
const primaryModel = () => makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
const backupModel = () => makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });

describe("pi-sidecar backup-failover (#1580)", () => {
  it("resolves settingsSeed > env > global file > strict defaults, filtering malformed entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      // No settings anywhere: strictly OFF.
      assert.deepEqual(
        readSidecarBackupFailoverConfig({
          globalSettingsPath: join(dir, "missing.json"),
          settingsSeed: {},
          env: {},
        }),
        { enabled: false, backupModels: [], cooldownMinutes: 10 },
      );

      const globalFile = join(dir, "pi-config-settings.json");
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: true,
          backup_models: ["google/gemini-2.5-flash", "malformed-entry"],
          backup_model_failover_cooldown_minutes: 45,
        }),
      );
      // Global file applies when seed and env are unset; malformed entries are dropped.
      assert.deepEqual(
        readSidecarBackupFailoverConfig({ globalSettingsPath: globalFile, settingsSeed: {}, env: {} }),
        { enabled: true, backupModels: ["google/gemini-2.5-flash"], cooldownMinutes: 45 },
      );
      // Env wins over the global file.
      assert.deepEqual(
        readSidecarBackupFailoverConfig({
          globalSettingsPath: globalFile,
          settingsSeed: {},
          env: {
            PI_BACKUP_MODEL_FAILOVER_ENABLED: "true",
            PI_BACKUP_MODELS: "anthropic/claude-sonnet-4-5, openai/gpt-4o",
            PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES: "20",
          },
        }),
        { enabled: true, backupModels: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"], cooldownMinutes: 20 },
      );
      // The seeded settings win over both env and global.
      assert.deepEqual(
        readSidecarBackupFailoverConfig({
          globalSettingsPath: globalFile,
          settingsSeed: {
            backup_model_failover_enabled: false,
            backup_models: ["google/gemini-2.5-pro"],
            backup_model_failover_cooldown_minutes: 0,
          },
          env: {
            PI_BACKUP_MODEL_FAILOVER_ENABLED: "true",
            PI_BACKUP_MODELS: "openai/gpt-4o",
            PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES: "20",
          },
        }),
        { enabled: false, backupModels: ["google/gemini-2.5-pro"], cooldownMinutes: 0 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls through to global backup_model_failover_enabled when env flag is invalid", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const globalFile = join(dir, "pi-config-settings.json");
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: true,
          backup_models: ["google/gemini-2.5-flash"],
        }),
      );
      const cfg = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: {},
        env: { PI_BACKUP_MODEL_FAILOVER_ENABLED: "not-a-bool" },
      });
      assert.equal(cfg.enabled, true);
      assert.deepEqual(cfg.backupModels, ["google/gemini-2.5-flash"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches extensions/providers/backup-failover.ts across the error corpus and thinking-level clamping", () => {
    const corpus = [
      "HTTP 429 Too Many Requests",
      "503 Service Unavailable",
      "502 Bad Gateway",
      "anthropic API error (529): overloaded_error",
      "fetch failed: ECONNRESET",
      '429 {"error":{"message":"too many tokens in TPM window"}}',
      "prompt is too long: 213462 tokens > 200000 maximum",
      "context_length_exceeded",
      "400 Bad Request",
      "401 Unauthorized",
      "403 Forbidden",
    ];
    for (const msg of corpus) {
      assert.equal(
        isTransientPreStreamError(msg),
        extFailover.isTransientPreStreamError(msg),
        `transient parity mismatch for: ${msg}`,
      );
      assert.equal(
        isGenuineContextOverflowError(msg),
        extFailover.isGenuineContextOverflowError(msg),
        `overflow parity mismatch for: ${msg}`,
      );
    }

    const nonReasoning = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    const limitedReasoning = makeModel({
      provider: "google",
      id: "gemini-2.5-pro",
      reasoning: true,
      thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
    });
    for (const level of ["off", "low", "medium", "high", "xhigh", "max"] as const) {
      assert.equal(
        clampBackupThinkingLevel(nonReasoning, level),
        extFailover.clampBackupThinkingLevel(nonReasoning, level),
      );
      assert.equal(
        clampBackupThinkingLevel(limitedReasoning, level),
        extFailover.clampBackupThinkingLevel(limitedReasoning, level),
      );
    }
  });

  it("PiProviderRuntime.getBackupFailoverConfig is a defensive copy; selection fails closed when disabled or unauthorized", async () => {
    const runtime = new PiProviderRuntime({
      backupFailoverConfig: { enabled: false, backupModels: ["openai/gpt-4o"] },
    });
    try {
      const cfg = runtime.getBackupFailoverConfig();
      assert.deepEqual(cfg, { enabled: false, backupModels: ["openai/gpt-4o"], cooldownMinutes: 10 });
      cfg.backupModels.push("google/gemini-2.5-pro");
      assert.deepEqual(runtime.getBackupFailoverConfig().backupModels, ["openai/gpt-4o"]);

      const res = runtime.selectBackupModelForSession({
        currentModel: { provider: "anthropic", id: "claude-opus-4-6" },
        context: { promptText: "hi" },
        failedError: "HTTP 429 Too Many Requests",
        streamedContent: false,
        triedModels: new Set(["anthropic/claude-opus-4-6"]),
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "disabled");
    } finally {
      await runtime.dispose();
    }

    // A session created with server credentials (no per-session allowlist) must not fail over.
    const backup = makeModel({ provider: "openai", id: "gpt-4o" });
    const unauthorized = new PiProviderRuntime({
      backupFailoverConfig: { enabled: true, backupModels: ["openai/gpt-4o"] },
    });
    try {
      const res = unauthorized.selectBackupModelForSession({
        currentModel: { provider: "anthropic", id: "claude-opus-4-6" },
        context: { promptText: "hi" },
        failedError: "503 Service Unavailable",
        streamedContent: false,
        triedModels: new Set(["anthropic/claude-opus-4-6"]),
        modelRegistry: { getAvailable: () => [backup] },
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "session_backup_not_authorized");
    } finally {
      await unauthorized.dispose();
    }
  });

  it("PiProviderRuntime.selectBackupModelForSession enforces HEADLESS_EXCLUDED_PROVIDERS and api_key provider restriction", async () => {
    const copilot = makeModel({ provider: "github-copilot", id: "gpt-4o" });
    const disallowed = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const allowed = makeModel({ provider: "openai", id: "gpt-4o" });
    const runtime = new PiProviderRuntime({
      backupFailoverConfig: {
        enabled: true,
        backupModels: ["github-copilot/gpt-4o", "google/gemini-2.5-pro", "openai/gpt-4o"],
      },
    });
    try {
      const res = runtime.selectBackupModelForSession({
        currentModel: { provider: "anthropic", id: "claude-opus-4-6" },
        context: { promptText: "hi" },
        failedError: "503 Service Unavailable",
        streamedContent: false,
        triedModels: new Set(["anthropic/claude-opus-4-6"]),
        sessionBackupModels: ["github-copilot/gpt-4o", "openai/gpt-4o"],
        modelRegistry: { getAvailable: () => [copilot, disallowed, allowed] },
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.spec, "openai/gpt-4o");
        assert.equal(res.skipped[0]?.reason, "excluded_provider");
      }
    } finally {
      await runtime.dispose();
    }

    // A per-session api_key restricts failover to the same provider.
    const cross = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const same = makeModel({ provider: "openai", id: "gpt-4o-mini" });
    const restricted = new PiProviderRuntime({
      backupFailoverConfig: {
        enabled: true,
        backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o-mini"],
      },
    });
    try {
      const res = restricted.selectBackupModelForSession({
        currentModel: { provider: "openai", id: "gpt-4o" },
        context: { promptText: "hi" },
        failedError: "429 Too Many Requests",
        streamedContent: false,
        triedModels: new Set(["openai/gpt-4o"]),
        sessionApiKeyProvider: "openai", // pragma: allowlist secret — provider identifier, not a secret
        modelRegistry: { getAvailable: () => [cross, same] },
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.spec, "openai/gpt-4o-mini");
        assert.equal(res.skipped[0]?.reason, "provider_restricted");
      }
    } finally {
      await restricted.dispose();
    }
  });

  it("POST /sessions rejects invalid backup_models entries with HTTP 400", async () => {
    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: false, backupModels: [] },
        availableModels: [makeModel({ provider: "openai", id: "gpt-4o" })],
        sessionFactory: () => ({
          subscribe: () => () => {},
          prompt: async () => {},
          dispose: () => {},
          abort: async () => {},
        }),
      }),
    });
    const handler = createRequestHandler({
      store,
      isDraining: () => false,
      getTrustBindHost: () => "127.0.0.1",
      beginRequest: () => {},
      endRequest: () => {},
    });
    try {
      const bad = await invoke(handler, {
        method: "POST",
        url: "/sessions",
        body: {
          provider: "openai",
          model: "gpt-4o",
          system_prompt: "hi",
          backup_models: ["missing-slash"],
        },
      });
      assert.equal(bad.status, 400);

      const good = await invoke(handler, {
        method: "POST",
        url: "/sessions",
        body: {
          provider: "openai",
          model: "gpt-4o",
          system_prompt: "hi",
          backup_models: ["openai/gpt-4o-mini"],
        },
      });
      assert.equal(good.status, 201);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore default-off does not retry on pre-stream 429 and surfaces httpError on undefined rejection", async () => {
    const primary = primaryModel();
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const failover = makeFailoverStore({
      config: { enabled: false, backupModels: ["google/gemini-2.5-pro"] },
      availableModels: [primary, backup],
      primary,
      failWhen: (spec) => spec === PRIMARY_SPEC,
      errorMessage: "HTTP 429 Too Many Requests",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await failover.store.prompt(sid, "hello");
      assert.equal(failover.state.promptCalls, 1);
      assert.deepEqual(failover.state.switched, []);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.provider, undefined);
      assert.equal(result.model, undefined);
      assert.match(result.error ?? "", /429/);
    } finally {
      await failover.store.disposeAll();
    }

    const rejecting = makeFailoverStore({
      config: { enabled: false, backupModels: [] },
      availableModels: [primaryModel()],
      primary: primaryModel(),
      rejectWithUndefined: true,
    });
    try {
      const sid = await rejecting.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      await assert.rejects(() => rejecting.store.prompt(sid, "hello"));
    } finally {
      await rejecting.store.disposeAll();
    }
  });

  it("SessionStore switches to authorized backup on pre-stream 503 with clamped thinking", async () => {
    const primary = primaryModel();
    const copilot = makeModel({ provider: "github-copilot", id: "gpt-4o", reasoning: false });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false, contextWindow: 128_000 });

    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["github-copilot/gpt-4o", "openai/gpt-4o"] },
      availableModels: [primary, copilot, backup],
      primary,
      failWhen: (spec) => spec === PRIMARY_SPEC,
      emitDeltaOnSuccess: true,
      successText: "backup ok",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["github-copilot/gpt-4o", "openai/gpt-4o"],
      });
      const result = await failover.store.prompt(sid, "hello");
      assert.deepEqual(failover.state.switched, ["openai/gpt-4o"]);
      assert.deepEqual(failover.state.thinkingLevels, ["off"]);
      assert.deepEqual(failover.state.omittedEntryIds, ["u1", "a1"]);
      assert.equal(result.error, undefined);
      assert.equal(result.stop_reason, "stop");
      assert.equal(result.text, "backup ok");
      assert.equal(result.provider, "openai");
      assert.equal(result.model, "gpt-4o");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore recovers when prompt rejects pre-stream with a connection error", async () => {
    const primary = primaryModel();
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
      availableModels: [primary, backup],
      primary,
      failWhen: (spec) => spec === PRIMARY_SPEC,
      errorMessage: "fetch failed: ECONNRESET",
      throwOnError: true,
      successText: "recovered",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await failover.store.prompt(sid, "hello");
      assert.equal(result.error, undefined);
      assert.equal(result.text, "recovered");
      assert.equal(result.provider, "google");
      assert.equal(result.model, "gemini-2.5-pro");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore does not count the failed attempt user prompt twice at the 90% threshold", async () => {
    const primary = primaryModel();
    // 10_000 token window -> 90% ceiling is 9_000 tokens.
    // A 24_000-char prompt is ~6_000 tokens: fits once (<9_000), fails if double-counted (12_000 >= 9_000).
    const backupTight = makeModel({ provider: "openai", id: "gpt-4o-tight", contextWindow: 10_000, reasoning: false });
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o-tight"] },
      availableModels: [primary, backupTight],
      primary,
      failWhen: (spec) => spec === PRIMARY_SPEC,
      errorMessage: "429 Too Many Requests",
      trackMessages: true,
      successText: "fit once ok",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "short",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o-tight"],
      });
      const result = await failover.store.prompt(sid, "x".repeat(24_000));
      assert.equal(result.error, undefined);
      assert.equal(result.text, "fit once ok");
      assert.equal(result.model, "gpt-4o-tight");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore refuses replay when failed-attempt cleanup fails", async () => {
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"] },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      failWhen: () => true,
      cleanupThrows: () => true,
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      const result = await failover.store.prompt(sid, "hello");
      assert.equal(failover.state.promptCalls, 1);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.provider, undefined);
      assert.equal(result.model, undefined);
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore abort during setModel does not replay the backup turn and restores the primary model", async () => {
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"] },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      failWhen: (_spec, turn) => turn === 1,
      setModelGateProvider: "openai",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      const promptPromise = failover.store.prompt(sid, "turn 1");
      await failover.setModelStarted();
      await failover.store.abort(sid);
      failover.releaseSetModel();
      const first = await promptPromise;
      assert.equal(failover.state.promptCalls, 1);
      assert.equal(first.stop_reason, "aborted");
      // The SDK model and thinking level were restored to the primary.
      assert.equal(failover.state.sdkModel.provider, "anthropic");
      assert.equal(failover.state.sdkModel.id, "claude-opus-4-6");
      assert.equal(failover.state.sdkThinking, "high");

      const second = await failover.store.prompt(sid, "turn 2");
      assert.equal(second.stop_reason, "stop");
      assert.equal(second.text, `ran-on:${PRIMARY_SPEC}`);
      assert.equal(second.provider, undefined);
      assert.equal(second.model, undefined);
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore never retries mid-stream or on genuine context overflow", async () => {
    const midStream = makeFailoverStore({
      config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
      availableModels: [primaryModel(), makeModel({ provider: "google", id: "gemini-2.5-pro" })],
      primary: primaryModel(),
      failWhen: () => true,
      emitDeltaBeforeError: true,
    });
    try {
      const sid = await midStream.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await midStream.store.prompt(sid, "hello");
      assert.deepEqual(midStream.state.switched, []);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.text, "partial answer");
    } finally {
      await midStream.store.disposeAll();
    }

    const overflow = makeFailoverStore({
      config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
      availableModels: [primaryModel(), makeModel({ provider: "google", id: "gemini-2.5-pro" })],
      primary: primaryModel(),
      failWhen: () => true,
      errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
    });
    try {
      const sid = await overflow.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await overflow.store.prompt(sid, "hello");
      assert.deepEqual(overflow.state.switched, []);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.context_overflow, true);
    } finally {
      await overflow.store.disposeAll();
    }
  });

  it("SessionStore restricts per-session api_key failover to the same provider", async () => {
    const primary = makeModel({ provider: "openai", id: "gpt-4o" });
    const crossProvider = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const sameProvider = makeModel({ provider: "openai", id: "gpt-4o-mini" });
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o-mini"] },
      availableModels: [primary, crossProvider, sameProvider],
      primary,
      failWhen: (spec) => spec === "openai/gpt-4o",
      errorMessage: "429 Too Many Requests",
      successText: "same-provider backup ok",
    });
    try {
      const sid = await failover.store.create({
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-test-tenant-key-1234567890", // pragma: allowlist secret
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await failover.store.prompt(sid, "hello");
      assert.deepEqual(failover.state.switched, ["openai/gpt-4o-mini"]);
      assert.equal(result.error, undefined);
      assert.equal(result.text, "same-provider backup ok");
      assert.equal(result.provider, "openai");
      assert.equal(result.model, "gpt-4o-mini");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore restores SDK model on cleanup failure so subsequent prompt uses original model", async () => {
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"] },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      failWhen: (_spec, turn) => turn === 1,
      cleanupThrows: () => true,
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      const first = await failover.store.prompt(sid, "turn 1");
      assert.equal(first.stop_reason, "error");
      assert.equal(failover.state.sdkModel.provider, "anthropic");;
      assert.equal(failover.state.sdkModel.id, "claude-opus-4-6");
      assert.equal(failover.state.sdkThinking, "high");

      const second = await failover.store.prompt(sid, "turn 2");
      assert.equal(second.text, `ran-on:${PRIMARY_SPEC}`);
      assert.equal(second.provider, undefined);
      assert.equal(second.model, undefined);
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore retains backup model attribution on subsequent prompt when rollback fails", async () => {
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"] },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      failWhen: (_spec, turn) => turn === 1,
      cleanupThrows: () => true,
      setModelThrowsOnProvider: "anthropic",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      const first = await failover.store.prompt(sid, "turn 1");
      assert.equal(first.stop_reason, "error");
      // First attempt ran on primary (not backup), so no switched attribution on turn 1.
      assert.equal(first.provider, undefined);
      assert.equal(first.model, undefined);
      // Rollback failed, so SDK and metadata remain consistently on openai/gpt-4o with clamped thinking.
      assert.equal(failover.state.sdkModel.provider, "openai");
      assert.equal(failover.state.sdkThinking, "off");

      const second = await failover.store.prompt(sid, "turn 2");
      assert.equal(second.text, "ran-on:openai/gpt-4o");
      assert.equal(second.provider, "openai");
      assert.equal(second.model, "gpt-4o");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore auto-returns to primary model after cooldown elapses", async () => {
    let clockMs = 1_000_000;
    let primaryHealthy = false;
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 10 },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      now: () => clockMs,
      failWhen: (spec) => spec.startsWith("anthropic") && !primaryHealthy,
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });

      const first = await failover.store.prompt(sid, "turn 1");
      assert.equal(first.text, "ran-on:openai/gpt-4o");
      assert.equal(first.provider, "openai");
      assert.equal(failover.state.sdkThinking, "off");

      // Before cooldown expires -> stays on backup even if primary recovered.
      primaryHealthy = true;
      clockMs += 9 * 60_000;
      const duringCooldown = await failover.store.prompt(sid, "turn 2");
      assert.equal(duringCooldown.text, "ran-on:openai/gpt-4o");
      assert.equal(duringCooldown.provider, "openai");

      // Once 10m cooldown elapses -> returns to primary with restored thinking level.
      clockMs += 60_000;
      const afterCooldown = await failover.store.prompt(sid, "turn 3");
      assert.equal(afterCooldown.text, `ran-on:${PRIMARY_SPEC}`);
      assert.equal(afterCooldown.provider, undefined);
      assert.equal(afterCooldown.model, undefined);
      assert.equal(failover.state.sdkThinking, "high");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore stays sticky on backup model when cooldownMinutes is 0", async () => {
    let clockMs = 1_000_000;
    let failedOnce = false;
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 0 },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      now: () => clockMs,
      failWhen: () => {
        if (!failedOnce) {
          failedOnce = true;
          return true;
        }
        return false;
      },
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      const first = await failover.store.prompt(sid, "turn 1");
      assert.equal(first.text, "ran-on:openai/gpt-4o");

      clockMs += 24 * 60 * 60_000;
      const later = await failover.store.prompt(sid, "turn 2");
      assert.equal(later.text, "ran-on:openai/gpt-4o");
      assert.equal(later.provider, "openai");
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore skips primary auto-return when the primary is unavailable, the context exceeds its window, or setModel throws", async () => {
    // Each variant: turn 1 fails over to the backup; turn 2 (past cooldown) must stay on backup.
    const runVariant = async (
      name: string,
      setup: () => Promise<{ store: SessionStore; afterTurn1?: () => void }>,
    ) => {
      const { store, afterTurn1 } = await setup();
      try {
        const sid = await store.create({
          provider: "anthropic",
          model: "claude-opus-4-6",
          systemPrompt: "You are helpful.",
          cwd: process.cwd(),
          backupModels: ["openai/gpt-4o"],
        });
        await store.prompt(sid, "turn 1");
        afterTurn1?.();
        clockMs += 5 * 60_000;
        const turn2 = await store.prompt(sid, name === "context-window" ? "x".repeat(40_000) : "turn 2");
        assert.equal(turn2.text, "ran-on:openai/gpt-4o", `variant ${name} must stay on backup`);
        assert.equal(turn2.provider, "openai");
        assert.equal(turn2.model, "gpt-4o");
      } finally {
        await store.disposeAll();
      }
    };

    let clockMs = 1_000_000;

    // Primary disappears from available models after turn 1; primary would succeed if mistakenly tried on turn 2.
    await runVariant("unavailable", async () => {
      let failedOnce = false;
      const available: BackupModelCandidate[] = [primaryModel(), backupModel()];
      const failover = makeFailoverStore({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: available,
        primary: primaryModel(),
        now: () => clockMs,
        failWhen: (spec) => {
          if (spec.startsWith("anthropic") && !failedOnce) {
            failedOnce = true;
            return true;
          }
          return false;
        },
      });
      return { store: failover.store, afterTurn1: () => { available.splice(0, 1); } };
    });

    // Context grows past 90% of the (small) primary window: 40_000 chars ~= 10_000 tokens.
    // Primary is healthy on turn 2 so an accidental switch back would return ran-on:anthropic.
    await runVariant("context-window", async () => {
      let failedOnce = false;
      const smallPrimary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", contextWindow: 10_000, reasoning: true });
      const failover = makeFailoverStore({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: [smallPrimary, backupModel()],
        primary: smallPrimary,
        now: () => clockMs,
        failWhen: (spec) => {
          if (spec.startsWith("anthropic") && !failedOnce) {
            failedOnce = true;
            return true;
          }
          return false;
        },
      });
      return { store: failover.store };
    });

    // setModel throws while switching back to the primary.
    await runVariant("setModel-throws", async () => {
      let failedOnce = false;
      const failover = makeFailoverStore({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: [primaryModel(), backupModel()],
        primary: primaryModel(),
        now: () => clockMs,
        failWhen: (spec) => {
          if (spec.startsWith("anthropic") && !failedOnce) {
            failedOnce = true;
            return true;
          }
          return false;
        },
        setModelThrowsOnProvider: "anthropic",
      });
      return { store: failover.store };
    });
  });

  it("SessionStore completes primary auto-return when setThinkingLevel throws", async () => {
    let clockMs = 1_000_000;
    let primaryHealthy = false;
    const failover = makeFailoverStore({
      config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
      availableModels: [primaryModel(), backupModel()],
      primary: primaryModel(),
      now: () => clockMs,
      failWhen: (spec) => spec.startsWith("anthropic") && !primaryHealthy,
      setThinkingThrowsOnProvider: "anthropic",
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      await failover.store.prompt(sid, "turn 1");
      assert.equal(failover.state.sdkModel.id, "gpt-4o");

      primaryHealthy = true;
      clockMs += 5 * 60_000;
      const turn2 = await failover.store.prompt(sid, "turn 2");
      assert.equal(turn2.text, `ran-on:${PRIMARY_SPEC}`);
      assert.equal(turn2.provider, undefined);
      assert.equal(turn2.model, undefined);
    } finally {
      await failover.store.disposeAll();
    }
  });

  it("SessionStore preserves first backup cooldown timestamp after rolled-back switch to second backup", async () => {
    let clockMs = 1_000_000;
    let primaryHealthy = false;
    let failBackup1OnTurn2 = false;
    const failover = makeFailoverStore({
      config: {
        enabled: true,
        backupModels: ["openai/gpt-4o", "google/gemini-2.5-pro"],
        cooldownMinutes: 10,
      },
      availableModels: [
        primaryModel(),
        backupModel(),
        makeModel({ provider: "google", id: "gemini-2.5-pro", reasoning: true }),
      ],
      primary: primaryModel(),
      now: () => clockMs,
      failWhen: (spec) => {
        // Turn 1: primary fails at t=1_000_000 -> switches to backup1 (cooldown starts at t=1_000_000).
        if (spec.startsWith("anthropic") && !primaryHealthy) return true;
        // Turn 2 (at t+8m): backup1 fails -> switches to backup2 -> cleanup throws -> rolls back to backup1!
        return failBackup1OnTurn2 && spec === "openai/gpt-4o";
      },
      errorMessage: "502 Bad Gateway",
      cleanupThrows: (turn) => turn >= 2, // only the backup1->backup2 switch fails its cleanup
    });
    try {
      const sid = await failover.store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o", "google/gemini-2.5-pro"],
      });

      const t1 = await failover.store.prompt(sid, "turn 1");
      assert.equal(t1.text, "ran-on:openai/gpt-4o");

      // Advance 8m (still inside 10m cooldown), trigger backup1->backup2 rollback.
      clockMs += 8 * 60_000;
      failBackup1OnTurn2 = true;
      const t2 = await failover.store.prompt(sid, "turn 2");
      assert.equal(t2.stop_reason, "error");
      assert.equal(failover.state.sdkModel.id, "gpt-4o");

      // Advance just 2m more (total 10m from t1): if rollback preserved t1's timestamp,
      // cooldown has now elapsed and turn 3 returns to primary!
      failBackup1OnTurn2 = false;
      primaryHealthy = true;
      clockMs += 2 * 60_000;
      const t3 = await failover.store.prompt(sid, "turn 3");
      assert.equal(t3.text, `ran-on:${PRIMARY_SPEC}`);
      assert.equal(t3.provider, undefined);
      assert.equal(t3.model, undefined);
    } finally {
      await failover.store.disposeAll();
    }
  });
});
