/**
 * Focused unit & in-process integration tests for configurable `thinking_level`
 * on `POST /sessions` and `reasoning: boolean` on `GET /models` &
 * `POST /models/for-api-key` (#1715).
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";

import {
  PiProviderRuntime,
  SessionStore,
  THINKING_LEVELS,
  type BackupFailoverConfig,
  type BackupModelCandidate,
  type CreatedRuntimeSession,
  type ProviderRuntime,
  type SavedThinkingLevel,
  type SidecarBackupFailoverInput,
  type StoredSession,
} from "../../src/sessions.js";
import { createRequestHandler } from "../../src/request-handler.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";
import { invoke, type RequestHandler } from "./helpers/invoke-handler.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

function makeInMemoryHandler(runtime: InMemoryProviderRuntime): {
  store: SessionStore;
  handler: RequestHandler;
} {
  const store = new SessionStore({ runtime });
  const handler = createRequestHandler({
    store,
    isDraining: () => false,
    getTrustBindHost: () => "127.0.0.1",
    beginRequest: () => {},
    endRequest: () => {},
  });
  return { store, handler };
}

describe("POST /sessions thinking_level validation & clamping (in-memory)", () => {
  it("rejects a body that is not an object with 400", async () => {
    const { store, handler } = makeInMemoryHandler(new InMemoryProviderRuntime({ ready: true }));
    try {
      for (const body of ["null", "[]", "5"]) {
        const res = await invoke(handler, { method: "POST", url: "/sessions", headers: { "content-type": "application/json" }, body });
        assert.equal(res.status, 400, body);
      }
    } finally {
      await store.disposeAll();
    }
  });

  it("defaults thinking_level to 'off' when omitted", async () => {
    const runtime = new InMemoryProviderRuntime({
      ready: true,
      available: [
        { id: "reason-model", name: "Reason Model", provider: "google", reasoning: true },
      ],
    });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      const res = await invoke(handler, {
        method: "POST",
        url: "/sessions",
        headers: { "content-type": "application/json" },
        body: { provider: "google", model: "reason-model", system_prompt: "hi" },
      });
      assert.equal(res.status, 201);
      assert.equal(typeof res.json.session_id, "string");
      assert.equal(res.json.thinking_level, "off");
      assert.equal(store.getThinkingLevel(res.json.session_id), "off");
    } finally {
      await store.disposeAll();
    }
  });

  it("accepts every THINKING_LEVELS value when the model supports all levels", async () => {
    const fullMap = {
      off: "off",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    };
    const runtime = new InMemoryProviderRuntime({
      ready: true,
      available: [
        {
          id: "full-reasoner",
          name: "Full Reasoner",
          provider: "google",
          reasoning: true,
          thinkingLevelMap: fullMap,
        },
      ],
    });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const level of THINKING_LEVELS) {
        const res = await invoke(handler, {
          method: "POST",
          url: "/sessions",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            model: "full-reasoner",
            system_prompt: "hi",
            thinking_level: level,
          },
        });
        assert.equal(res.status, 201, `expected 201 for thinking_level=${level}: ${res.body}`);
        assert.equal(res.json.thinking_level, level);
        assert.equal(store.getThinkingLevel(res.json.session_id), level);
      }
    } finally {
      await store.disposeAll();
    }
  });

  it("rejects non-string and unknown thinking_level values with HTTP 400", async () => {
    const runtime = new InMemoryProviderRuntime({ ready: true });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const bad of [null, 123, true, false, ["high"], { level: "high" }, "", "   ", "HIGH", " medium ", "ultra", "none"]) {
        const res = await invoke(handler, {
          method: "POST",
          url: "/sessions",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            model: "gemini-2.5-flash",
            system_prompt: "hi",
            thinking_level: bad,
          },
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
        assert.match(res.json.error, /thinking_level/);
      }
      assert.equal(store.count(), 0);

      // The same validation applies on the direct SessionStore.create path.
      await assert.rejects(
        () =>
          store.create({
            provider: "google",
            model: "gemini-2.5-flash",
            systemPrompt: "hi",
            cwd: "/tmp",
            thinkingLevel: "extreme" as SavedThinkingLevel,
          }),
        (err: any) => err?.statusCode === 400 && /thinking_level/.test(err?.message ?? ""),
      );
      assert.equal(store.count(), 0);
    } finally {
      await store.disposeAll();
    }
  });

  it("clamps thinking_level to what the model supports (non-reasoning → off, capped map → high)", async () => {
    const cases: Array<{
      model: { id: string; name: string; reasoning: boolean; thinkingLevelMap?: Record<string, string | null> };
      requests: string[];
      expected: string;
    }> = [
      {
        model: { id: "plain-chat", name: "Plain Chat", reasoning: false },
        requests: ["high"],
        expected: "off",
      },
      {
        model: {
          id: "capped-reasoner",
          name: "Capped Reasoner",
          reasoning: true,
          thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
        },
        requests: ["xhigh", "max"],
        expected: "high",
      },
    ];
    for (const { model, requests, expected } of cases) {
      const runtime = new InMemoryProviderRuntime({
        ready: true,
        available: [{ ...model, provider: "google" }],
      });
      const { store, handler } = makeInMemoryHandler(runtime);
      try {
        for (const requested of requests) {
          const res = await invoke(handler, {
            method: "POST",
            url: "/sessions",
            headers: { "content-type": "application/json" },
            body: {
              provider: "google",
              model: model.id,
              system_prompt: "hi",
              thinking_level: requested,
            },
          });
          assert.equal(res.status, 201, `expected 201 for ${model.id} + ${requested}: ${res.body}`);
          assert.equal(res.json.thinking_level, expected);
          assert.equal(store.getThinkingLevel(res.json.session_id), expected);
        }
      } finally {
        await store.disposeAll();
      }
    }
  });

  it("clamps omitted thinking_level upward when a reasoning model disallows 'off'", async () => {
    const runtime = new InMemoryProviderRuntime({
      ready: true,
      available: [
        {
          id: "always-on-reasoner",
          name: "Always-On Reasoner",
          provider: "google",
          reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
        },
      ],
    });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      const res = await invoke(handler, {
        method: "POST",
        url: "/sessions",
        headers: { "content-type": "application/json" },
        body: {
          provider: "google",
          model: "always-on-reasoner",
          system_prompt: "hi",
        },
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.thinking_level, "low");
      assert.equal(store.getThinkingLevel(res.json.session_id), "low");
    } finally {
      await store.disposeAll();
    }
  });
});

describe("PiProviderRuntime thinking_level & model reasoning flag (offline models.json)", () => {
  const PROVIDER = "think-1715-provider";
  const REASON_MODEL = "think-1715-reasoner";
  const PLAIN_MODEL = "think-1715-plain";
  const MANIFEST_ONLY_MODEL = "think-1715-manifest-reasoner";

  let dir: string;
  let transcripts: string;
  let store: SessionStore;
  let handler: RequestHandler;
  const offline = process.env.PI_OFFLINE;
  const recording = process.env.RECORD_TRANSCRIPTS;
  const transcriptsDir = process.env.PI_SIDECAR_TRANSCRIPTS_DIR;

  before(() => {
    dir = makeTempDir("sidecar-think-1715-");
    transcripts = makeTempDir("sidecar-think-1715-transcripts-");
    process.env.PI_SIDECAR_TRANSCRIPTS_DIR = transcripts;
    delete process.env.RECORD_TRANSCRIPTS;
    process.env.PI_OFFLINE = "1";
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          [PROVIDER]: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "think-1715-test-key", // pragma: allowlist secret — synthetic test credential
            trustKeyScopedListing: true,
            models: [
              {
                id: REASON_MODEL,
                name: "Think 1715 Reasoner",
                reasoning: true,
                contextWindow: 128000,
                maxTokens: 8192,
                thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
              },
              {
                id: PLAIN_MODEL,
                name: "Think 1715 Plain",
                reasoning: false,
                contextWindow: 128000,
                maxTokens: 8192,
              },
              {
                id: MANIFEST_ONLY_MODEL,
                name: "Think 1715 Manifest Reasoner",
                reasoning: true,
                contextWindow: 64000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
    );
    store = new SessionStore({ agentDir: dir });
    handler = createRequestHandler({
      store,
      isDraining: () => false,
      getTrustBindHost: () => "127.0.0.1",
      beginRequest: () => {},
      endRequest: () => {},
    });
  });

  after(async () => {
    await store.disposeAll();
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
    if (recording === undefined) delete process.env.RECORD_TRANSCRIPTS;
    else process.env.RECORD_TRANSCRIPTS = recording;
    if (transcriptsDir === undefined) delete process.env.PI_SIDECAR_TRANSCRIPTS_DIR;
    else process.env.PI_SIDECAR_TRANSCRIPTS_DIR = transcriptsDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(transcripts, { recursive: true, force: true });
  });

  /** Temporarily replace global fetch with a stub returning the given JSON body. */
  async function withFetchStub<T>(body: unknown, fn: () => Promise<T>): Promise<T> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("exposes reasoning: boolean on GET /models", async () => {
    const res = await invoke(handler, { method: "GET", url: "/models" });
    assert.equal(res.status, 200);
    const models = res.json.models as Array<{ id: string; provider: string; reasoning: unknown }>;
    const reasoner = models.find((m) => m.provider === PROVIDER && m.id === REASON_MODEL);
    const plain = models.find((m) => m.provider === PROVIDER && m.id === PLAIN_MODEL);
    assert.ok(reasoner, "reasoning model must be listed");
    assert.ok(plain, "non-reasoning model must be listed");
    assert.strictEqual(reasoner.reasoning, true);
    assert.strictEqual(plain.reasoning, false);
  });

  it("exposes reasoning: boolean on POST /models/for-api-key for listed and manifest models", async () => {
    await withFetchStub(
      {
        data: [
          { id: REASON_MODEL, name: "Live Reasoner" },
          { id: PLAIN_MODEL, name: "Live Plain" },
          { id: "key-only-unlisted-1715", name: "Key Only" },
        ],
      },
      async () => {
        const res = await invoke(handler, {
          method: "POST",
          url: "/models/for-api-key",
          headers: { "content-type": "application/json" },
          body: {
            provider: PROVIDER,
            api_key: "synthetic-user-key-1715", // pragma: allowlist secret — synthetic test credential
          },
        });
        assert.equal(res.status, 200, res.body);
        assert.equal(res.json.modelListingSupported, true);
        const byId = new Map<string, { reasoning: unknown; source: string }>(
          (res.json.models as Array<{ id: string; reasoning: unknown; source: string }>).map((m) => [m.id, m]),
        );
        assert.strictEqual(byId.get(REASON_MODEL)?.reasoning, true);
        assert.strictEqual(byId.get(PLAIN_MODEL)?.reasoning, false);
        assert.strictEqual(byId.get("key-only-unlisted-1715")?.reasoning, false);
        assert.strictEqual(byId.get(MANIFEST_ONLY_MODEL)?.reasoning, true);
        assert.strictEqual(byId.get(MANIFEST_ONLY_MODEL)?.source, "manifest");
      },
    );
  });

  it("passes and clamps requested thinking_level through real createAgentSession", async () => {
    const cases: Array<{ model: string; requested: string; expected: string }> = [
      { model: REASON_MODEL, requested: "medium", expected: "medium" },
      { model: REASON_MODEL, requested: "xhigh", expected: "high" },
      { model: PLAIN_MODEL, requested: "high", expected: "off" },
    ];
    for (const { model, requested, expected } of cases) {
      const res = await invoke(handler, {
        method: "POST",
        url: "/sessions",
        headers: { "content-type": "application/json" },
        body: {
          provider: PROVIDER,
          model,
          system_prompt: "thinking level test",
          thinking_level: requested,
        },
      });
      assert.equal(res.status, 201, res.body);
      assert.equal(res.json.thinking_level, expected);
      assert.equal(store.getThinkingLevel(res.json.session_id), expected);
      store.delete(res.json.session_id);
    }
  });

  it("does not drop non-reasoning models in POST /models/for-api-key when key is 'false'", async () => {
    await withFetchStub({ data: [{ id: PLAIN_MODEL, name: "Live Plain" }] }, async () => {
      const res = await invoke(handler, {
        method: "POST",
        url: "/models/for-api-key",
        headers: { "content-type": "application/json" },
        body: { provider: PROVIDER, api_key: "false" }, // pragma: allowlist secret — synthetic literal test key
      });
      assert.equal(res.status, 200, res.body);
      const ids = (res.json.models as Array<{ id: string }>).map((m) => m.id);
      assert.ok(ids.includes(PLAIN_MODEL), "non-reasoning model must not be dropped when api_key is 'false'");
    });
  });

  it("uses Gemini upstream thinking for catalog-absent models but prefers the local catalog on conflict", async () => {
    // Catalog-absent model: the upstream thinking field is authoritative.
    const { listed, created } = await withFetchStub(
      {
        models: [
          {
            name: "models/gemini-future-thinker-1715",
            displayName: "Future Thinker",
            supportedGenerationMethods: ["generateContent"],
            inputTokenLimit: 65536,
            outputTokenLimit: 8192,
            thinking: true,
          },
        ],
      },
      async () => ({
        listed: await invoke(handler, {
          method: "POST",
          url: "/models/for-api-key",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            api_key: "synthetic-google-key-1715", // pragma: allowlist secret — synthetic test credential
          },
        }),
        created: await invoke(handler, {
          method: "POST",
          url: "/sessions",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            model: "gemini-future-thinker-1715",
            system_prompt: "gemini thinking test",
            api_key: "synthetic-google-key-1715", // pragma: allowlist secret — synthetic test credential
            thinking_level: "high",
          },
        }),
      }),
    );
    assert.equal(listed.status, 200, listed.body);
    const entry = (listed.json.models as Array<{ id: string; reasoning: unknown }>).find(
      (m) => m.id === "gemini-future-thinker-1715",
    );
    assert.ok(entry, "unknown Gemini model must be returned");
    assert.strictEqual(entry.reasoning, true);

    assert.equal(created.status, 201, created.body);
    assert.equal(created.json.thinking_level, "high");
    store.delete(created.json.session_id);

    // Catalog-present model: a conflicting upstream thinking flag must not
    // override the catalog's reasoning value.
    const knownGoogle = getModel("google", "gemini-2.5-flash");
    assert.ok(knownGoogle, "expected builtin google/gemini-2.5-flash catalog model");
    const conflicted = await withFetchStub(
      {
        models: [
          {
            name: `models/${knownGoogle.id}`,
            displayName: knownGoogle.name,
            supportedGenerationMethods: ["generateContent"],
            inputTokenLimit: 65536,
            outputTokenLimit: 8192,
            thinking: !knownGoogle.reasoning,
          },
        ],
      },
      async () => store.getModelsForApiKey("google", "synthetic-google-key-conflict"), // pragma: allowlist secret — synthetic test credential
    );
    const catalogEntry = conflicted.models.find((m) => m.id === knownGoogle.id);
    assert.ok(catalogEntry);
    assert.strictEqual(catalogEntry.reasoning, Boolean(knownGoogle.reasoning));
  });
});

describe("Qodo regressions: refresh reasoning, manifest thinkingLevelMap, and failover thinking", () => {
  /**
   * StoredSession double for backup-failover tests: the session fails with a
   * 503 on the listed model ids (optionally emitting preFailEvents first) and
   * otherwise succeeds with successText.
   */
  function makeFailoverSession(options: {
    initialModel: BackupModelCandidate;
    initialLevel: SavedThinkingLevel;
    failsOn: string[];
    preFailEvents?: unknown[];
    successText: string;
    onSetThinkingLevel?: (model: BackupModelCandidate, level: string) => void;
  }): StoredSession {
    let currentModel = options.initialModel;
    let currentLevel = options.initialLevel;
    let listeners: Array<(event: any) => void> = [];
    return {
      get model() {
        return currentModel as any;
      },
      get thinkingLevel() {
        return currentLevel;
      },
      setModel: async (m: any) => {
        currentModel = m;
      },
      setThinkingLevel: (lvl: any) => {
        currentLevel = lvl;
        options.onSetThinkingLevel?.(currentModel, String(lvl));
      },
      subscribe: (cb: any) => {
        listeners.push(cb);
        return () => {
          listeners = listeners.filter((l) => l !== cb);
        };
      },
      prompt: async () => {
        if (options.failsOn.includes(currentModel.id)) {
          for (const l of listeners) for (const e of options.preFailEvents ?? []) l(e);
          throw new Error("HTTP 503 service unavailable");
        }
        for (const l of listeners) {
          l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: options.successText } });
          l({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: options.successText }], stopReason: "stop" }] });
        }
      },
      abort: async () => {},
      dispose: () => {},
    };
  }

  /** SessionStore over a ProviderRuntime that delegates failover selection to a real PiProviderRuntime. */
  function makeFailoverStore(
    available: BackupModelCandidate[],
    session: StoredSession,
    primary: BackupModelCandidate,
    initialLevel: SavedThinkingLevel,
  ): SessionStore {
    const backupModels = available.filter((m) => m !== primary).map((m) => `${m.provider}/${m.id}`);
    const config: BackupFailoverConfig = { enabled: true, backupModels, cooldownMinutes: 10 };
    const realRuntime = new PiProviderRuntime({ backupFailoverConfig: config });
    const registry = {
      getAvailable: () => available,
      find: (p: string, id: string) => available.find((m) => m.provider === p && m.id === id),
    };
    const runtime: ProviderRuntime = {
      ready: true,
      discoveryError: null,
      getBackupFailoverConfig: () => realRuntime.getBackupFailoverConfig(),
      selectBackupModelForSession: (input: SidecarBackupFailoverInput) =>
        realRuntime.selectBackupModelForSession({ ...input, modelRegistry: registry }),
      getProviders: async () => [],
      getModels: async () => [],
      refreshModels: async () => [],
      getProviderStatus: async (provider) => ({
        provider,
        registered: true,
        modelCount: available.length,
        supportsSessionApiKey: true,
        authStatus: null,
        authCheck: null,
      }),
      getModelsForApiKey: async () => ({ models: [], modelListingSupported: false }),
      createSession: async (): Promise<CreatedRuntimeSession> => ({
        session,
        pricingKnown: true,
        customToolNames: [],
        modelRegistry: registry,
        primaryModel: primary,
        thinkingLevel: initialLevel,
      }),
      dispose: async () => {
        await realRuntime.dispose();
      },
    };
    return new SessionStore({ runtime });
  }

  it("prefers refreshed live catalog reasoning flag over stale startup manifest snapshot", async () => {
    const dir = makeTempDir("sidecar-think-refresh-1715-");
    const offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    const modelsFile = join(dir, "models.json");
    const providerId = "refresh-think-1715";
    const modelId = "flip-model-1715";
    writeFileSync(
      modelsFile,
      JSON.stringify({
        providers: {
          [providerId]: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "refresh-test-key", // pragma: allowlist secret — synthetic test credential
            trustKeyScopedListing: true,
            models: [{ id: modelId, name: "Flip Model", reasoning: false, contextWindow: 8192, maxTokens: 2048 }],
          },
        },
      }),
    );
    const store = new SessionStore({ agentDir: dir });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: modelId, name: "Flip Model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      await store.refreshModels();
      // Admin updates models.json to enable reasoning and triggers POST /models/refresh.
      writeFileSync(
        modelsFile,
        JSON.stringify({
          providers: {
            [providerId]: {
              baseUrl: "http://127.0.0.1:9/v1",
              api: "openai-completions",
              apiKey: "refresh-test-key", // pragma: allowlist secret — synthetic test credential
              trustKeyScopedListing: true,
              models: [{ id: modelId, name: "Flip Model", reasoning: true, contextWindow: 8192, maxTokens: 2048 }],
            },
          },
        }),
      );
      await store.refreshModels();
      const discovered = await store.getModelsForApiKey(providerId, "synthetic-user-key-refresh"); // pragma: allowlist secret — synthetic test credential
      const entry = discovered.models.find((m) => m.id === modelId);
      assert.ok(entry);
      assert.strictEqual(entry.reasoning, true);
    } finally {
      globalThis.fetch = originalFetch;
      await store.disposeAll();
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves manifest thinkingLevelMap when creating a keyed fallback session absent from live catalog", async () => {
    const manifestDir = makeTempDir("sidecar-think-manifest-1715-");
    const runtimeDir = makeTempDir("sidecar-think-runtime-1715-");
    const offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    const providerId = "split-think-1715";
    writeFileSync(
      join(manifestDir, "models.json"),
      JSON.stringify({
        providers: {
          [providerId]: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "unused-ambient", // pragma: allowlist secret — synthetic test credential
            trustKeyScopedListing: true,
            models: [
              {
                id: "fallback-reasoner-1715",
                name: "Fallback Reasoner",
                reasoning: true,
                contextWindow: 16384,
                maxTokens: 4096,
                thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high", xhigh: "xhigh" },
              },
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(runtimeDir, "models.json"),
      JSON.stringify({
        providers: {
          [providerId]: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "unused-ambient", // pragma: allowlist secret — synthetic test credential
            models: [{ id: "template-only-1715", name: "Template Only" }],
          },
        },
      }),
    );
    const backing = new PiProviderRuntime({ agentDir: runtimeDir });
    const store = new SessionStore({
      runtime: new PiProviderRuntime({
        agentDir: manifestDir,
        createInternalRuntime: async () => {
          await backing.refreshModels();
          return (backing as any).internalRuntime;
        },
      }),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: "fallback-reasoner-1715", name: "Live" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const idXhigh = await store.create({
        provider: providerId,
        model: "fallback-reasoner-1715",
        systemPrompt: "hi",
        cwd: "/tmp",
        apiKey: "synthetic-key-1715", // pragma: allowlist secret — synthetic test credential
        thinkingLevel: "xhigh",
      });
      assert.equal(store.getThinkingLevel(idXhigh), "xhigh");
      store.delete(idXhigh);

      const idDefault = await store.create({
        provider: providerId,
        model: "fallback-reasoner-1715",
        systemPrompt: "hi",
        cwd: "/tmp",
        apiKey: "synthetic-key-1715", // pragma: allowlist secret — synthetic test credential
      });
      assert.equal(store.getThinkingLevel(idDefault), "low");
      store.delete(idDefault);
    } finally {
      globalThis.fetch = originalFetch;
      await store.disposeAll();
      await backing.dispose();
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(manifestDir, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("preserves original requested thinkingLevel across multi-hop backup failover through a non-reasoning backup", async () => {
    const primary: BackupModelCandidate = { provider: "p", id: "primary-reasoner", contextWindow: 200_000, reasoning: true };
    const backup1: BackupModelCandidate = { provider: "p", id: "backup-plain", contextWindow: 200_000, reasoning: false };
    const backup2: BackupModelCandidate = { provider: "p", id: "backup-reasoner", contextWindow: 200_000, reasoning: true };
    const observedLevels: Array<{ model: string; level: string }> = [];
    const session = makeFailoverSession({
      initialModel: primary,
      initialLevel: "high",
      failsOn: ["primary-reasoner", "backup-plain"],
      successText: "ok",
      onSetThinkingLevel: (m, level) => observedLevels.push({ model: m.id, level }),
    });
    const store = makeFailoverStore([primary, backup1, backup2], session, primary, "high");
    try {
      const id = await store.create({
        provider: "p",
        model: "primary-reasoner",
        systemPrompt: "hi",
        cwd: "/tmp",
        thinkingLevel: "high",
        backupModels: ["p/backup-plain", "p/backup-reasoner"],
      });
      const result = await store.prompt(id, "hello");
      assert.equal(result.text, "ok");
      assert.equal(result.model, "backup-reasoner");
      assert.deepEqual(observedLevels, [
        { model: "backup-plain", level: "off" },
        { model: "backup-reasoner", level: "high" },
      ]);
    } finally {
      await store.disposeAll();
    }
  });

  it("still fails over when a reasoning model emits only an empty thinking_start before transient failure", async () => {
    const primary: BackupModelCandidate = { provider: "p", id: "primary-reasoner", contextWindow: 200_000, reasoning: true };
    const backup: BackupModelCandidate = { provider: "p", id: "backup-reasoner", contextWindow: 200_000, reasoning: true };
    const session = makeFailoverSession({
      initialModel: primary,
      initialLevel: "high",
      failsOn: ["primary-reasoner"],
      preFailEvents: [{ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } }],
      successText: "recovered",
    });
    const store = makeFailoverStore([primary, backup], session, primary, "high");
    try {
      const id = await store.create({
        provider: "p",
        model: "primary-reasoner",
        systemPrompt: "hi",
        cwd: "/tmp",
        thinkingLevel: "high",
        backupModels: ["p/backup-reasoner"],
      });
      const result = await store.prompt(id, "hello");
      assert.equal(result.text, "recovered");
      assert.equal(result.model, "backup-reasoner");
    } finally {
      await store.disposeAll();
    }
  });

  it("preserves caller requested thinkingLevel when failing over from a non-reasoning primary to a reasoning backup", async () => {
    const primary: BackupModelCandidate = { provider: "p", id: "primary-plain", contextWindow: 200_000, reasoning: false };
    const backup: BackupModelCandidate = { provider: "p", id: "backup-reasoner", contextWindow: 200_000, reasoning: true };
    const observedLevels: Array<{ model: string; level: string }> = [];
    const session = makeFailoverSession({
      initialModel: primary,
      initialLevel: "off",
      failsOn: ["primary-plain"],
      successText: "ok",
      onSetThinkingLevel: (m, level) => observedLevels.push({ model: m.id, level }),
    });
    const store = makeFailoverStore([primary, backup], session, primary, "off");
    try {
      const id = await store.create({
        provider: "p",
        model: "primary-plain",
        systemPrompt: "hi",
        cwd: "/tmp",
        thinkingLevel: "high",
        backupModels: ["p/backup-reasoner"],
      });
      assert.equal(store.getThinkingLevel(id), "off");
      const result = await store.prompt(id, "hello");
      assert.equal(result.text, "ok");
      assert.equal(result.model, "backup-reasoner");
      assert.deepEqual(observedLevels, [{ model: "backup-reasoner", level: "high" }]);
    } finally {
      await store.disposeAll();
    }
  });
});
