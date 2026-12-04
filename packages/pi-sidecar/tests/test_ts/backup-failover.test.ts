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
  HEADLESS_EXCLUDED_PROVIDERS,
  PiProviderRuntime,
  SessionStore,
  clampBackupThinkingLevel,
  isGenuineContextOverflowError,
  isTransientPreStreamError,
  parseProviderModelSpec,
  readSidecarBackupFailoverConfig,
  selectBackupModel,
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

describe("pi-sidecar backup-failover (#1580)", () => {
  it("defaults strictly to OFF when no settings or env vars are set", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const cfg = readSidecarBackupFailoverConfig({
        globalSettingsPath: join(dir, "missing.json"),
        settingsSeed: {},
        env: {},
      });
      assert.deepEqual(cfg, { enabled: false, backupModels: [], cooldownMinutes: 10 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves env over seeded global defaults for backup failover", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const globalFile = join(dir, "pi-config-settings.json");
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: false,
          backup_models: [],
          backup_model_failover_cooldown_minutes: 10,
        }),
      );
      const fromEnv = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: {},
        env: {
          PI_BACKUP_MODEL_FAILOVER_ENABLED: "true",
          PI_BACKUP_MODELS: "anthropic/claude-sonnet-4-5, openai/gpt-4o",
          PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES: "20",
        },
      });
      assert.deepEqual(fromEnv, {
        enabled: true,
        backupModels: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
        cooldownMinutes: 20,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves settingsSeed over env and global", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const globalFile = join(dir, "pi-config-settings.json");
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: true,
          backup_models: ["google/gemini-2.5-flash"],
          backup_model_failover_cooldown_minutes: 45,
        }),
      );
      const fromSeed = readSidecarBackupFailoverConfig({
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
      });
      assert.deepEqual(fromSeed, {
        enabled: false,
        backupModels: ["google/gemini-2.5-pro"],
        cooldownMinutes: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to global pi-config-settings when settingsSeed and env are unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-sidecar-failover-"));
    try {
      const globalFile = join(dir, "pi-config-settings.json");
      writeFileSync(
        globalFile,
        JSON.stringify({
          backup_model_failover_enabled: true,
          backup_models: ["google/gemini-2.5-flash", "malformed-entry"],
          backup_model_failover_cooldown_minutes: 45,
        }),
      );
      const fromGlobal = readSidecarBackupFailoverConfig({
        globalSettingsPath: globalFile,
        settingsSeed: {},
        env: {},
      });
      assert.deepEqual(fromGlobal, {
        enabled: true,
        backupModels: ["google/gemini-2.5-flash"],
        cooldownMinutes: 45,
      });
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

  it("matches extensions/providers/backup-failover.ts across error corpus", () => {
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
  });

  it("matches extensions/providers/backup-failover.ts for thinking-level clamping", () => {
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

  it("PiProviderRuntime.getBackupFailoverConfig returns defensive copy of disabled config", async () => {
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
  });

  it("PiProviderRuntime.selectBackupModelForSession fails closed when server-credential session lacks backup_models allowlist", async () => {
    const backup = makeModel({ provider: "openai", id: "gpt-4o" });
    const runtime = new PiProviderRuntime({
      backupFailoverConfig: { enabled: true, backupModels: ["openai/gpt-4o"] },
    });
    try {
      const res = runtime.selectBackupModelForSession({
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
      await runtime.dispose();
    }
  });

  it("PiProviderRuntime.selectBackupModelForSession enforces HEADLESS_EXCLUDED_PROVIDERS alongside session allowlist", async () => {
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
  });

  it("PiProviderRuntime.selectBackupModelForSession restricts per-session api_key to same provider", async () => {
    const cross = makeModel({ provider: "google", id: "gemini-2.5-pro" });
    const same = makeModel({ provider: "openai", id: "gpt-4o-mini" });
    const runtime = new PiProviderRuntime({
      backupFailoverConfig: {
        enabled: true,
        backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o-mini"],
      },
    });
    try {
      const res = runtime.selectBackupModelForSession({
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
      await runtime.dispose();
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

  it("SessionStore default-off does not retry on pre-stream 429", async () => {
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
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(promptCalls, 1);
      assert.equal(setModelCalls, 0);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.provider, undefined);
      assert.equal(result.model, undefined);
      assert.match(result.error ?? "", /429/);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore throws httpError when prompt rejects with undefined while failover is disabled", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: false, backupModels: [] },
        availableModels: [primary],
        sessionFactory: () => ({
          subscribe: () => () => {},
          prompt: () => Promise.reject(undefined),
          dispose: () => {},
          abort: async () => {},
        }),
      }),
    });
    try {
      const sid = await store.create({
        provider: "anthropic",
        model: "claude-opus-4-6",
        systemPrompt: "You are helpful.",
        cwd: process.cwd(),
      });
      await assert.rejects(() => store.prompt(sid, "hello"));
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore switches to authorized backup on pre-stream 503 with clamped thinking", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const copilot = makeModel({ provider: "github-copilot", id: "gpt-4o", reasoning: false });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false, contextWindow: 128_000 });

    const switchedModels: string[] = [];
    const thinkingLevels: string[] = [];
    const omittedEntryIds: string[] = [];
    let current = "anthropic/claude-opus-4-6";
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: {
          enabled: true,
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
        backupModels: ["github-copilot/gpt-4o", "openai/gpt-4o"],
      });
      const result = await store.prompt(sid, "hello");
      assert.deepEqual(switchedModels, ["openai/gpt-4o"]);
      assert.deepEqual(thinkingLevels, ["off"]);
      assert.deepEqual(omittedEntryIds, ["msg-user-1", "msg-err-1"]);
      assert.equal(result.error, undefined);
      assert.equal(result.stop_reason, "stop");
      assert.equal(result.text, "backup ok");
      assert.equal(result.provider, "openai");
      assert.equal(result.model, "gpt-4o");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore recovers when prompt rejects pre-stream with connection error", async () => {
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
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(result.error, undefined);
      assert.equal(result.text, "recovered");
      assert.equal(result.provider, "google");
      assert.equal(result.model, "gemini-2.5-pro");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore does not count the failed attempt user prompt twice at the 90% threshold", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000 });
    // 10_000 token window -> 90% ceiling is 9_000 tokens.
    // A 24_000-char prompt is ~6_000 tokens: fits once (<9_000), fails if double-counted (12_000 >= 9_000).
    const backupTight = makeModel({ provider: "openai", id: "gpt-4o-tight", contextWindow: 10_000, reasoning: false });
    const largePrompt = "x".repeat(24_000);
    let current = "anthropic/claude-opus-4-6";
    const messages: any[] = [];
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o-tight"] },
        availableModels: [primary, backupTight],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            messages,
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              current = `${m.provider}/${m.id}`;
            },
            prompt: async (msg: string) => {
              if (current === "anthropic/claude-opus-4-6") {
                messages.push({ role: "user", content: msg });
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                      content: [{ type: "text", text: "fit once ok" }],
                      usage: { input: 6000, output: 3, cacheRead: 0, cacheWrite: 0 },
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
        systemPrompt: "short",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o-tight"],
      });
      const result = await store.prompt(sid, largePrompt);
      assert.equal(result.error, undefined);
      assert.equal(result.text, "fit once ok");
      assert.equal(result.model, "gpt-4o-tight");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore refuses replay when failed-attempt cleanup fails", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "openai", id: "gpt-4o" });
    let promptCalls = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            sessionManager: {
              getLeafId: () => null,
              getBranch: () => [{ id: "m1", type: "message" }],
              appendContextEdit: () => {
                throw new Error("disk full");
              },
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async () => {},
            prompt: async () => {
              promptCalls++;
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
        backupModels: ["openai/gpt-4o"],
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(promptCalls, 1);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.provider, undefined);
      assert.equal(result.model, undefined);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore does not replay backup turn when abort arrives during setModel", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6" });
    const backup = makeModel({ provider: "openai", id: "gpt-4o" });
    let promptCalls = 0;
    let releaseSetModel!: () => void;
    let setModelStarted!: () => void;
    const setModelGate = new Promise<void>((resolve) => {
      releaseSetModel = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      setModelStarted = resolve;
    });

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            sessionManager: {
              getLeafId: () => null,
              getBranch: () => [{ id: "m1", type: "message" }],
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async () => {
              setModelStarted();
              await setModelGate;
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
                      errorMessage: "503 Service Unavailable",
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
        backupModels: ["openai/gpt-4o"],
      });
      const promptPromise = store.prompt(sid, "hello");
      await startedPromise;
      await store.abort(sid);
      releaseSetModel();
      const result = await promptPromise;
      assert.equal(promptCalls, 1);
      assert.equal(result.stop_reason, "aborted");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore never retries mid-stream once text_delta was emitted", async () => {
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
        backupModels: ["google/gemini-2.5-pro"],
      });
      const result = await store.prompt(sid, "hello");
      assert.equal(setModelCalls, 0);
      assert.equal(result.stop_reason, "error");
      assert.equal(result.text, "partial answer");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore preserves context_overflow true without failing over on genuine overflow", async () => {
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
        backupModels: ["google/gemini-2.5-pro"],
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
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["google/gemini-2.5-pro", "openai/gpt-4o-mini"] },
        availableModels: [primary, crossProvider, sameProvider],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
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
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
      assert.equal(result.provider, "openai");
      assert.equal(result.model, "gpt-4o-mini");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore restores SDK model on cleanup failure so subsequent prompt uses original model", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let sdkModel: any = primary;
    let sdkThinking = "high";
    let attempt = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            get thinkingLevel() {
              return sdkThinking as any;
            },
            sessionManager: {
              getLeafId: () => null,
              getBranch: () => [{ id: "m1", type: "message" }],
              appendContextEdit: () => {
                throw new Error("cleanup write error");
              },
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            setThinkingLevel: (lvl: any) => {
              sdkThinking = String(lvl);
            },
            prompt: async () => {
              attempt++;
              if (attempt === 1) {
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      const first = await store.prompt(sid, "turn 1");
      assert.equal(first.stop_reason, "error");
      assert.equal(sdkModel.provider, "anthropic");
      assert.equal(sdkModel.id, "claude-opus-4-6");
      assert.equal(sdkThinking, "high");

      const second = await store.prompt(sid, "turn 2");
      assert.equal(second.text, "ran-on:anthropic/claude-opus-4-6");
      assert.equal(second.provider, undefined);
      assert.equal(second.model, undefined);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore restores SDK model on abort during setModel so subsequent prompt uses original model", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let sdkModel: any = primary;
    let sdkThinking = "high";
    let attempt = 0;
    let releaseSetModel!: () => void;
    let setModelStarted!: () => void;
    const setModelGate = new Promise<void>((resolve) => {
      releaseSetModel = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      setModelStarted = resolve;
    });

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            get thinkingLevel() {
              return sdkThinking as any;
            },
            sessionManager: {
              getLeafId: () => null,
              getBranch: () => [{ id: "m1", type: "message" }],
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              if (m.provider === "openai") {
                setModelStarted();
                await setModelGate;
              }
              sdkModel = m;
            },
            setThinkingLevel: (lvl: any) => {
              sdkThinking = String(lvl);
            },
            prompt: async () => {
              attempt++;
              if (attempt === 1) {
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      const firstPromise = store.prompt(sid, "turn 1");
      await startedPromise;
      await store.abort(sid);
      releaseSetModel();
      const first = await firstPromise;
      assert.equal(first.stop_reason, "aborted");
      assert.equal(sdkModel.provider, "anthropic");
      assert.equal(sdkThinking, "high");

      const second = await store.prompt(sid, "turn 2");
      assert.equal(second.text, "ran-on:anthropic/claude-opus-4-6");
      assert.equal(second.provider, undefined);
      assert.equal(second.model, undefined);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore retains backup model attribution on subsequent prompt when rollback fails", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let sdkModel: any = primary;
    let sdkThinking = "high";
    let attempt = 0;

    const store = new SessionStore({
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"] },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            get thinkingLevel() {
              return sdkThinking as any;
            },
            sessionManager: {
              getLeafId: () => null,
              getBranch: () => [{ id: "m1", type: "message" }],
              appendContextEdit: () => {
                throw new Error("cleanup write error");
              },
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              if (m.provider === "anthropic") {
                throw new Error("rollback rejected");
              }
              sdkModel = m;
            },
            setThinkingLevel: (lvl: any) => {
              sdkThinking = String(lvl);
            },
            prompt: async () => {
              attempt++;
              if (attempt === 1) {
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      const first = await store.prompt(sid, "turn 1");
      assert.equal(first.stop_reason, "error");
      // First attempt ran on primary (not backup), so no switched attribution on turn 1.
      assert.equal(first.provider, undefined);
      assert.equal(first.model, undefined);
      // Rollback failed, so SDK and metadata remain consistently on openai/gpt-4o with clamped thinking.
      assert.equal(sdkModel.provider, "openai");
      assert.equal(sdkThinking, "off");

      const second = await store.prompt(sid, "turn 2");
      assert.equal(second.text, "ran-on:openai/gpt-4o");
      assert.equal(second.provider, "openai");
      assert.equal(second.model, "gpt-4o");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore auto-returns to primary model after cooldown elapses", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    let sdkThinking = "high";
    let primaryHealthy = false;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 10 },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            get thinkingLevel() {
              return sdkThinking as any;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            setThinkingLevel: (lvl: any) => {
              sdkThinking = String(lvl);
            },
            prompt: async () => {
              if (sdkModel.provider === "anthropic" && !primaryHealthy) {
                branchEntries.push({ id: `u-${clockMs}`, type: "message" }, { id: `a-${clockMs}`, type: "message" });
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });

      const first = await store.prompt(sid, "turn 1");
      assert.equal(first.text, "ran-on:openai/gpt-4o");
      assert.equal(first.provider, "openai");
      assert.equal(sdkThinking, "off");

      // Before cooldown expires -> stays on backup even if primary recovered.
      primaryHealthy = true;
      clockMs += 9 * 60_000;
      const duringCooldown = await store.prompt(sid, "turn 2");
      assert.equal(duringCooldown.text, "ran-on:openai/gpt-4o");
      assert.equal(duringCooldown.provider, "openai");

      // Once 10m cooldown elapses -> returns to primary with restored thinking level.
      clockMs += 60_000;
      const afterCooldown = await store.prompt(sid, "turn 3");
      assert.equal(afterCooldown.text, "ran-on:anthropic/claude-opus-4-6");
      assert.equal(afterCooldown.provider, undefined);
      assert.equal(afterCooldown.model, undefined);
      assert.equal(sdkThinking, "high");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore stays sticky on backup model when cooldownMinutes is 0", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    let failedOnce = false;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 0 },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            prompt: async () => {
              if (!failedOnce) {
                failedOnce = true;
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      const first = await store.prompt(sid, "turn 1");
      assert.equal(first.text, "ran-on:openai/gpt-4o");

      clockMs += 24 * 60 * 60_000;
      const later = await store.prompt(sid, "turn 2");
      assert.equal(later.text, "ran-on:openai/gpt-4o");
      assert.equal(later.provider, "openai");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore skips primary auto-return when primary model is unavailable", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    const available: BackupModelCandidate[] = [primary, backup];
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: available,
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            prompt: async () => {
              if (sdkModel.provider === "anthropic") {
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      await store.prompt(sid, "turn 1");
      assert.equal(sdkModel.id, "gpt-4o");

      // Primary disappears from available models before cooldown expires.
      available.splice(0, 1);
      clockMs += 5 * 60_000;
      const turn2 = await store.prompt(sid, "turn 2");
      assert.equal(turn2.text, "ran-on:openai/gpt-4o");
      assert.equal(turn2.provider, "openai");
      assert.equal(turn2.model, "gpt-4o");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore skips primary auto-return when context exceeds primary 90% window", async () => {
    const smallPrimary = makeModel({
      provider: "anthropic",
      id: "claude-small",
      contextWindow: 10_000,
      reasoning: true,
    });
    const largeBackup = makeModel({
      provider: "openai",
      id: "gpt-4o",
      contextWindow: 200_000,
      reasoning: false,
    });
    let clockMs = 1_000_000;
    let sdkModel: any = smallPrimary;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: [smallPrimary, largeBackup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            prompt: async () => {
              if (sdkModel.provider === "anthropic") {
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        model: "claude-small",
        systemPrompt: "short",
        cwd: process.cwd(),
        backupModels: ["openai/gpt-4o"],
      });
      await store.prompt(sid, "turn 1");
      assert.equal(sdkModel.id, "gpt-4o");

      clockMs += 5 * 60_000;
      // 40_000 chars ~= 10_000 tokens >= 90% of smallPrimary's 10_000 window.
      const turn2 = await store.prompt(sid, "x".repeat(40_000));
      assert.equal(turn2.text, "ran-on:openai/gpt-4o");
      assert.equal(turn2.provider, "openai");
      assert.equal(turn2.model, "gpt-4o");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore stays on backup model when setModel throws during primary auto-return", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              if (m.provider === "anthropic") {
                throw new Error("primary auth expired");
              }
              sdkModel = m;
            },
            prompt: async () => {
              if (sdkModel.provider === "anthropic") {
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      await store.prompt(sid, "turn 1");
      assert.equal(sdkModel.id, "gpt-4o");

      clockMs += 5 * 60_000;
      const turn2 = await store.prompt(sid, "turn 2");
      assert.equal(turn2.text, "ran-on:openai/gpt-4o");
      assert.equal(turn2.provider, "openai");
      assert.equal(turn2.model, "gpt-4o");
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore completes primary auto-return when setThinkingLevel throws", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    let primaryHealthy = false;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: { enabled: true, backupModels: ["openai/gpt-4o"], cooldownMinutes: 5 },
        availableModels: [primary, backup],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => "edit",
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            setThinkingLevel: () => {
              if (sdkModel.provider === "anthropic") {
                throw new Error("thinking unsupported");
              }
            },
            prompt: async () => {
              if (sdkModel.provider === "anthropic" && !primaryHealthy) {
                branchEntries.push({ id: "u1", type: "message" }, { id: "a1", type: "message" });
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
                  type: "agent_end",
                  messages: [
                    {
                      role: "assistant",
                      stopReason: "stop",
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o"],
      });
      await store.prompt(sid, "turn 1");
      assert.equal(sdkModel.id, "gpt-4o");

      primaryHealthy = true;
      clockMs += 5 * 60_000;
      const turn2 = await store.prompt(sid, "turn 2");
      assert.equal(turn2.text, "ran-on:anthropic/claude-opus-4-6");
      assert.equal(turn2.provider, undefined);
      assert.equal(turn2.model, undefined);
    } finally {
      await store.disposeAll();
    }
  });

  it("SessionStore preserves first backup cooldown timestamp after rolled-back switch to second backup", async () => {
    const primary = makeModel({ provider: "anthropic", id: "claude-opus-4-6", reasoning: true });
    const backup1 = makeModel({ provider: "openai", id: "gpt-4o", reasoning: false });
    const backup2 = makeModel({ provider: "google", id: "gemini-2.5-pro", reasoning: true });
    let clockMs = 1_000_000;
    let sdkModel: any = primary;
    let primaryHealthy = false;
    let failCleanupOnTurn2 = false;
    let turnNumber = 0;
    const branchEntries: Array<{ id: string; type: string }> = [];

    const store = new SessionStore({
      now: () => clockMs,
      runtime: makeFakeRuntime({
        config: {
          enabled: true,
          backupModels: ["openai/gpt-4o", "google/gemini-2.5-pro"],
          cooldownMinutes: 10,
        },
        availableModels: [primary, backup1, backup2],
        sessionFactory: () => {
          const listeners: Array<(e: any) => void> = [];
          return {
            get model() {
              return sdkModel;
            },
            sessionManager: {
              getLeafId: () => (branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null),
              getBranch: () => branchEntries,
              appendContextEdit: () => {
                if (failCleanupOnTurn2) throw new Error("cleanup failed on backup1->backup2");
                return "edit";
              },
            } as any,
            subscribe: (fn) => {
              listeners.push(fn);
              return () => {};
            },
            setModel: async (m: any) => {
              sdkModel = m;
            },
            prompt: async () => {
              turnNumber++;
              // Turn 1: primary fails at t=1_000_000 -> switches to backup1 (cooldown starts at t=1_000_000).
              if (sdkModel.provider === "anthropic" && !primaryHealthy) {
                branchEntries.push({ id: `u-${turnNumber}`, type: "message" }, { id: `a-${turnNumber}`, type: "message" });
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
              // Turn 2 (at t+8m): backup1 fails -> switches to backup2 -> cleanup throws -> rolls back to backup1!
              if (failCleanupOnTurn2 && sdkModel.id === "gpt-4o") {
                branchEntries.push({ id: `u-${turnNumber}`, type: "message" }, { id: `a-${turnNumber}`, type: "message" });
                for (const fn of listeners) {
                  fn({
                    type: "agent_end",
                    messages: [
                      {
                        role: "assistant",
                        stopReason: "error",
                        errorMessage: "502 Bad Gateway",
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
                      content: [{ type: "text", text: `ran-on:${sdkModel.provider}/${sdkModel.id}` }],
                      usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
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
        backupModels: ["openai/gpt-4o", "google/gemini-2.5-pro"],
      });

      const t1 = await store.prompt(sid, "turn 1");
      assert.equal(t1.text, "ran-on:openai/gpt-4o");

      // Advance 8m (still inside 10m cooldown), trigger backup1->backup2 rollback.
      clockMs += 8 * 60_000;
      failCleanupOnTurn2 = true;
      const t2 = await store.prompt(sid, "turn 2");
      assert.equal(t2.stop_reason, "error");
      assert.equal(sdkModel.id, "gpt-4o");

      // Advance just 2m more (total 10m from t1): if rollback preserved t1's timestamp,
      // cooldown has now elapsed and turn 3 returns to primary!
      failCleanupOnTurn2 = false;
      primaryHealthy = true;
      clockMs += 2 * 60_000;
      const t3 = await store.prompt(sid, "turn 3");
      assert.equal(t3.text, "ran-on:anthropic/claude-opus-4-6");
      assert.equal(t3.provider, undefined);
      assert.equal(t3.model, undefined);
    } finally {
      await store.disposeAll();
    }
  });
});
