/**
 * Unit & integration tests for pi-sidecar opt-in pre-stream backup-model failover (#1580).
 *
 * Run: npx tsx --test packages/pi-sidecar/tests/test_ts/backup-failover.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PiProviderRuntime,
  SessionStore,
  clampBackupThinkingLevel,
  isGenuineContextOverflowError,
  isTransientPreStreamError,
  type BackupFailoverConfig,
  type BackupModelCandidate,
  type CreatedRuntimeSession,
  type ProviderRuntime,
  type SidecarBackupFailoverInput,
  type StoredSession,
} from "../../src/sessions.js";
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
});
