/**
 * Unit & integration tests for pi-sidecar opt-in pre-stream backup-model failover (#1580).
 *
 * Covers:
 * - Strict default-off behavior (zero retries, zero setModel calls when disabled).
 * - Parity with `extensions/providers/backup-failover.ts` across error classification,
 *   context-fit (<90%), image-capability filtering, and thinking-level clamping.
 * - `readSidecarBackupFailoverConfig` precedence (global pi-config-settings.json >
 *   settingsSeed > env vars > default OFF).
 * - `SessionStore` + `PiProviderRuntime` pre-stream failover (both `agent_end` error
 *   and pre-stream rejected prompt), mid-stream no-retry safety, context-overflow
 *   non-failover, failed-attempt context omission, HEADLESS_EXCLUDED_PROVIDERS
 *   filtering, and per-session `api_key` provider isolation.
 *
 * Run: npx tsx --test packages/pi-sidecar/tests/test_ts/backup-failover.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  HEADLESS_EXCLUDED_PROVIDERS,
  SessionStore,
  clampBackupThinkingLevel,
  isGenuineContextOverflowError,
  isTransientPreStreamError,
  readSidecarBackupFailoverConfig,
  selectBackupModel,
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
  return {
    ready: true,
    discoveryError: null,
    getBackupFailoverConfig: () => ({
      enabled: opts.config.enabled,
      backupModels: [...opts.config.backupModels],
    }),
    selectBackupModelForSession: (input: SidecarBackupFailoverInput) =>
      selectBackupModel(opts.config.backupModels, input.context, input.failedError, {
        enabled: opts.config.enabled,
        modelRegistry: {
          getAvailable: () => opts.availableModels,
          find: (p, id) => opts.availableModels.find((m) => m.provider === p && m.id === id),
        },
        currentModel: input.currentModel,
        triedModels: input.triedModels,
        thinkingLevel: input.thinkingLevel,
        streamedContent: input.streamedContent,
        aborted: input.aborted,
        upstreamContextOverflow: input.upstreamContextOverflow,
        restrictToProvider: input.sessionApiKeyProvider,
        excludedProviders: HEADLESS_EXCLUDED_PROVIDERS,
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
      };
    },
    async dispose() {},
  };
}

describe("pi-sidecar backup-failover (#1580)", () => {
  it("defaults strictly to OFF when no settings or env vars are set", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const cfg = readSidecarBackupFailoverConfig({
        globalSettingsPath: join(dir, "missing.json"),
        settingsSeed: {},
        env: {},
      });
      assert.deepEqual(cfg, { enabled: false, backupModels: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads config with precedence: global pi-config-settings.json > settingsSeed > env > default", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const globalFile = join(dir, "pi-config-settings.json");

      // Env only
      const fromEnv = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: {},
        env: {
          PI_BACKUP_MODEL_FAILOVER_ENABLED: "true",
          PI_BACKUP_MODELS: "anthropic/claude-sonnet-4-5, openai/gpt-4o",
        },
      });
      assert.deepEqual(fromEnv, {
        enabled: true,
        backupModels: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
      });

      // settingsSeed overrides env
      const fromSeed = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: {
          backup_model_failover_enabled: false,
          backup_models: ["google/gemini-2.5-pro"],
        },
        env: {
          PI_BACKUP_MODEL_FAILOVER_ENABLED: "true",
          PI_BACKUP_MODELS: "openai/gpt-4o",
        },
      });
      assert.deepEqual(fromSeed, {
        enabled: false,
        backupModels: ["google/gemini-2.5-pro"],
      });

      // Global pi-config-settings.json overrides settingsSeed & env
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: true,
          backup_models: ["google/gemini-2.5-flash", "malformed-entry"],
        }),
      );
      const fromGlobal = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: { backup_model_failover_enabled: false, backup_models: ["openai/gpt-4o"] },
        env: { PI_BACKUP_MODEL_FAILOVER_ENABLED: "false" },
      });
      assert.deepEqual(fromGlobal, {
        enabled: true,
        backupModels: ["google/gemini-2.5-flash"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches extensions/providers/backup-failover.ts across error corpus and clamping", () => {
    const corpus = [
      "HTTP 429 Too Many Requests",
      "503 Service Unavailable",
      "502 Bad Gateway",
      "anthropic API error (529): overloaded_error",
      "fetch failed: ECONNRESET",
      "429 {\"error\":{\"message\":\"too many tokens in TPM window\"}}",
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

  it("SessionStore default-off does NOT retry or switch model on pre-stream 429", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    let promptCalls = 0;
    let setModelCalls = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: false, backupModels: ["google/gemini-2.5-pro"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async () => {
              setModelCalls++;
            },
            prompt: async () => {
              promptCalls++;
              for (const fn of listeners) {
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "error",
                      errorMessage: "HTTP 429 Too Many Requests",
                      content: [],
                      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(promptCalls, 1);
      assert.equal(setModelCalls, 0);
      assert.equal(result.stop_reason, "error");
      assert.match(result.error ?? "", /429/);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore fails over pre-stream on 503, clamps thinking, omits failed entries, and returns backup response", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const copilot = makeModel({ provider: "github-copilot", id: "gpt-4o", reasoning: false });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false, contextWindow: 128_000 });

    const switchedModels: string[] = [];
    const thinkingLevels: string[] = [];
    const omittedEntryIds: string[] = [];
    let current = "anthropic/claude-opus-4-6";
    let branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: {
          enabled: true,
          // github-copilot must be skipped via HEADLESS_EXCLUDED_PROVIDERS -> selects openai/gpt-4o
          backupModels: ["github-copilot/gpt-4o", "openai/gpt-4o"],
        },
        availableModels: [primary, copilot, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            thinkingLevel: "high",
            messages: [],
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: (id: string, replacement: null) => {
                if (replacement === null) omittedEntryIds.push(id);
                return `edit-${id}`;
              },
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              current = `${m.provider}/${m.id}`;
              switchedModels.push(current);
            },
            setThinkingLevel: (lvl: any) => {
              thinkingLevels.push(String(lvl));
            },
            prompt: async () => {
              if (current === "anthropic/claude-opus-4-6") {
                branchEntries.push(
                  { id: "msg-user-1", type: "message" },
                  { id: "msg-err-1", type: "message" },
                );
                for (const fn of listeners) {
                  fn({
                    type: "agent_end",
                    messages: [
                      {
                        role: "assistant",
                        stopReason: "error",
                        errorMessage: "503 Service Unavailable",
                        content: [],
                        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      },
                    ],
                  });
                }
                return;
              }
              for (const fn of listeners) {
                fn({
                  type: "message_update",
                  assistantMessageEvent: { type: "text_delta", delta: "backup ok" },
                });
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: "backup ok" }],
                      usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.deepEqual(switchedModels, ["openai/gpt-4o"]);
      assert.deepEqual(thinkingLevels, ["off"]); // non-reasoning backup clamped to off
      assert.deepEqual(omittedEntryIds, ["msg-user-1", "msg-err-1"]);
      assert.equal(result.error, undefined);
      assert.equal(result.stop_reason, "stop");
      assert.equal(result.text, "backup ok");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore recovers when session.prompt rejects pre-stream with a connection error", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    let current = "anthropic/claude-opus-4-6";

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              current = `${m.provider}/${m.id}`;
            },
            prompt: async () => {
              if (current === "anthropic/claude-opus-4-6") {
                throw new Error("fetch failed: ECONNRESET");
              }
              for (const fn of listeners) {
                fn({
                  type: "message_update",
                  assistantMessageEvent: { type: "text_delta", delta: "recovered" },
                });
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: "recovered" }],
                      usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(result.error, undefined);
      assert.equal(result.text, "recovered");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore NEVER retries mid-stream once text_delta was emitted", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    let setModelCalls = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async () => {
              setModelCalls++;
            },
            prompt: async () => {
              for (const fn of listeners) {
                fn({
                  type: "message_update",
                  assistantMessageEvent: { type: "text_delta", delta: "partial answer" },
                });
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "error",
                      errorMessage: "503 Service Unavailable",
                      content: [{ type: "text", text: "partial answer" }],
                      usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(setModelCalls, 0);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.text, "partial answer");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore NEVER fails over on genuine context overflow and preserves context_overflow: true", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    let setModelCalls = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["google/gemini-2.5-pro"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async () => {
              setModelCalls++;
            },
            prompt: async () => {
              for (const fn of listeners) {
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "error",
                      errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
                      content: [],
                      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(setModelCalls, 0);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.context_overflow, true);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore restricts per-session api_key failover to the same provider", async () => {
    const primary = makeModel({ provider: "openai", id: "gpt-4o" });
    const crossProvider = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const sameProvider = makeModel({ provider: "openai", id: "gpt-4o-mini" });
    const switched: string[] = [];
    let current = "openai/gpt-4o";

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o-mini"] },
        availableModels: [primary, crossProvider, sameProvider],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              current = `${m.provider}/${m.id}`;
              switched.push(current);
            },
            prompt: async () => {
              if (current === "openai/gpt-4o") {
                for (const fn of listeners) {
                  fn({
                    type: "agent_end",
                    messages: [
                      {
                        role: "assistant",
                        stopReason: "error",
                        errorMessage: "429 Too Many Requests",
                        content: [],
                        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      },
                    ],
                  });
                }
                return;
              }
              for (const fn of listeners) {
                fn({
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: "same-provider backup ok" }],
                      usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                });
              }
            },
            dispose: () => {},
            abort: async () => {},
          };
        },
      }),
    });

    try {
      const sid = await store.create({
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-test-tenant-key-1234567890", // pragma: allowlist secret
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      const result = await store.prompt(sid, "hello");
      assert.deepEqual(switched, ["openai/gpt-4o-mini"]);
      assert.equal(result.error, undefined);
      assert.equal(result.text, "same-provider backup ok");
    } finally {
      await store.disposeAll();
    }
  });
});
