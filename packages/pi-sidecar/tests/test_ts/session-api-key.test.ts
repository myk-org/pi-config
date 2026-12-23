import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { startSidecar } from "../../src/index.js";
import { createServer } from "node:http";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { PiProviderRuntime, SessionStore, redactApiKey, resolveExt, snapshotLegacyAmbientProviders } from "../../src/sessions.js";
import { logger } from "../../src/logger.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

function makeAmbientLoginAuth(displayName: string) {
  return Object.assign(
    { name: displayName, resolve: async () => undefined },
    { [Symbol.for("pi-config.ambientLoginAuth")]: true },
  ) as never;
}

const secret = 'session-"\\-key';
const escaped = JSON.stringify(secret).slice(1, -1);

describe("session API key", () => {
  let store: SessionStore;
  let runtime: ModelRuntime;
  let legacyAmbientProviders: WeakSet<Provider>;
  let cwd: string;
  const seen: string[] = [];
  let echoError = false;

  before(async () => {
    cwd = makeTempDir("sidecar-key-");
    const faux = fauxProvider({ provider: "test-session-key", models: [{ id: "local" }] });
    // Real SDK runtime and agent sessions; the only fake is the external model provider.
    faux.setResponses(Array.from({ length: 30 }, () => async (_context, options) => {
      seen.push(options?.apiKey ?? "");
      await new Promise((resolve) => setTimeout(resolve, 10));
      return echoError
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: options?.apiKey ? `failed ${secret} / ${escaped} / ${encodeURIComponent(secret)}` : "provider failed without key" })
        : fauxAssistantMessage(options?.apiKey ?? "ambient");
    }));
    runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(cwd, "auth.json"), refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    const keyOnly = fauxProvider({ provider: "test-key-only", models: [{ id: "local" }] });
    keyOnly.provider.auth = { apiKey: { name: "Key only", resolve: async ({ credential }: any) => credential ? { auth: { apiKey: credential.key }, source: "key" } : undefined } } as never; // pragma: allowlist secret — fake provider
    runtime.registerNativeProvider(keyOnly.provider);
    legacyAmbientProviders = new WeakSet<Provider>();
    store = new SessionStore({ runtime: new PiProviderRuntime({ modelRuntime: runtime, legacyAmbientProviders }) });
  });
  after(async () => {
    try {
      await store?.disposeAll();
    } finally {
      try {
        await runtime?.dispose();
      } finally {
        if (cwd) rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  it("keeps auth exception frames without logging credential-bearing messages", async () => {
    const checkAuth = runtime.checkAuth;
    const getProviderAuthStatus = runtime.getProviderAuthStatus;
    const warn = logger.warn;
    const warnings: string[] = [];
    logger.warn = (...args) => { warnings.push(JSON.stringify(args)); };
    runtime.checkAuth = async () => { throw new Error(`failed credential ${secret}`); };
    runtime.getProviderAuthStatus = () => { throw new Error(`failed credential ${secret}`); };
    try {
      const status = await store.getProviderStatus("test-session-key");
      assert.equal(status.authCheck, null);
      assert.equal(status.authStatus, null);
      assert.equal(warnings.length, 2);
      assert.ok(warnings.every((line) => line.includes("stackFrames") && !line.includes(secret)));
    } finally {
      runtime.checkAuth = checkAuth;
      runtime.getProviderAuthStatus = getProviderAuthStatus;
      logger.warn = warn;
    }
  });

  const expectSafeAuthFailure = async (error: Error) => {
    const checkAuth = runtime.checkAuth;
    const getProviderAuthStatus = runtime.getProviderAuthStatus;
    const warn = logger.warn;
    const warnings: string[] = [];
    logger.warn = (...args) => { warnings.push(JSON.stringify(args)); };
    runtime.checkAuth = async () => { throw error; };
    runtime.getProviderAuthStatus = () => { throw error; };
    try {
      const status = await store.getProviderStatus("test-session-key");
      assert.equal(status.authCheck, null);
      assert.equal(status.authStatus, null);
      assert.equal(warnings.length, 2);
      assert.ok(warnings.every((line) => !line.includes(secret)));
    } finally {
      runtime.checkAuth = checkAuth;
      runtime.getProviderAuthStatus = getProviderAuthStatus;
      logger.warn = warn;
    }
  };

  it("preserves provider status for non-string and throwing auth error stacks", async () => {
    const nonString = new Error("non-string stack");
    Object.defineProperty(nonString, "stack", { value: 42 });
    await expectSafeAuthFailure(nonString);

    const throwing = new Error("throwing stack");
    Object.defineProperty(throwing, "stack", { get: () => { throw new Error(secret); } });
    await expectSafeAuthFailure(throwing);
  });

  it("reports session key capability independently of ambient authentication", async () => {
    for (const provider of ["openai", "google", "test-session-key", "test-key-only"]) {
      const status = await store.getProviderStatus(provider);
      assert.equal(status.supportsSessionApiKey, true, provider);
    }
    assert.equal((await store.getProviderStatus("totally-unknown-provider-xyz")).supportsSessionApiKey, false);
  });

  const create = (apiKey?: string) => store.create({
    provider: "test-session-key", model: "local", systemPrompt: "Reply briefly", cwd, agentDir: cwd, tools: [], apiKey,
  });

  it("keeps concurrent session streams separate from ambient credentials", async () => {
    const [a, b, ambient] = await Promise.all([create("first-key"), create("second-key"), create()]);
    const responses = await Promise.all([a, b, ambient].map((id) => store.prompt(id, "hi")));
    assert.deepEqual(responses.map((r) => r.text), ["[REDACTED]", "[REDACTED]", "ambient"]);
    assert.deepEqual(seen.slice(-3).sort(), ["", "first-key", "second-key"].sort());
    for (const id of [a, b, ambient]) store.delete(id);
  });

  it("rejects ambient login markers even when they advertise apiKey", async () => {
    const provider = "ambient-marker-test";
    const marker = fauxProvider({ provider, models: [{ id: "local" }] });
    marker.provider.auth = { apiKey: makeAmbientLoginAuth("Local login") };
    runtime.registerNativeProvider(marker.provider);
    assert.equal((await store.getProviderStatus(provider)).supportsSessionApiKey, false);
    await assert.rejects(() => store.create({ provider, model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: secret }),
      (error: any) => error.statusCode === 400 && /session API key/.test(error.message) && !error.message.includes(secret));
  });

  it("rejects session keys when models.json overlays marked native ambient auth", async () => {
    const ids = ["ambient-overlaid"];
    const modelsPath = join(cwd, "models.json");
    writeFileSync(modelsPath, JSON.stringify({ providers: Object.fromEntries(ids.map((id) => [id, { modelOverrides: { local: { name: "Overlay" } } }])) }));
    const overlaidRuntime = await ModelRuntime.create({ modelsPath, authPath: join(cwd, "overlaid-auth.json"), refreshOnCreate: false });
    let createdOverlaidStore: SessionStore | undefined;
    try {
      const overlaidStore = new SessionStore({ runtime: new PiProviderRuntime({ modelRuntime: overlaidRuntime }) });
      createdOverlaidStore = overlaidStore;
      for (const provider of ids) {
        const native = fauxProvider({ provider, models: [{ id: "local" }] });
        native.provider.auth = { apiKey: makeAmbientLoginAuth(provider) };
        overlaidRuntime.registerNativeProvider(native.provider);
        assert.notEqual(overlaidRuntime.getProvider(provider)?.auth.apiKey, native.provider.auth.apiKey);
        assert.equal(Reflect.get(overlaidRuntime.getProvider(provider)!.auth.apiKey!, Symbol.for("pi-config.ambientLoginAuth")), undefined);
        assert.equal((await overlaidStore.getProviderStatus(provider)).supportsSessionApiKey, false);
        await assert.rejects(() => overlaidStore.create({ provider, model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: secret }),
          (error: any) => error.statusCode === 400 && /session API key/.test(error.message) && !error.message.includes(secret));
      }
    } finally {
      try {
        await createdOverlaidStore?.disposeAll();
      } finally {
        try {
          await overlaidRuntime.dispose();
        } finally {
          rmSync(modelsPath, { force: true });
        }
      }
    }
  });

  it("reports registered ambient providers with empty models as unsupported", async () => {
    const provider = "ambient-empty-marker";
    const marker = fauxProvider({ provider, models: [] });
    marker.provider.getModels = () => [];
    marker.provider.auth = { apiKey: makeAmbientLoginAuth(provider) };
    runtime.registerNativeProvider(marker.provider);
    const status = await store.getProviderStatus(provider);
    assert.equal(status.registered, true);
    assert.equal(status.modelCount, 0);
    assert.equal(status.supportsSessionApiKey, false);
    await assert.rejects(() => store.create({ provider, model: "missing", systemPrompt: "hi", cwd, apiKey: secret }),
      (error: any) => error.statusCode === 400 && /not found for provider/.test(error.message) && !error.message.includes(secret));
  });

  it("classifies Vertex-path ADC registrations as ambient even with a legacy string apiKey (#919)", async () => {
    const vertexPath = resolveExt(
      "SIDECAR_VERTEX_EXTENSION_PATH", "@myk-org/pi-vertex-claude", "index.ts", "packages/pi-vertex-claude/index.ts",
    );
    // Pre-#919 shape: string apiKey carrying the project env var — cannot carry
    // the ambient marker, so only the extension-path classification catches it.
    // Self-contained store/runtime: the legacy provider must not leak into the
    // shared runtime other tests iterate for availability snapshots.
    const vertex = fauxProvider({ provider: "google-vertex-claude", models: [] });
    vertex.provider.auth = { apiKey: "$GOOGLE_CLOUD_PROJECT" } as never; // pragma: allowlist secret — synthetic env-var ref, not a credential
    const isolatedRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(cwd, "isolated-auth.json"), refreshOnCreate: false });
    let createdIsolatedStore: SessionStore | undefined;
    try {
      const isolatedLegacy = new WeakSet<Provider>();
      const isolatedStore = new SessionStore({
        runtime: new PiProviderRuntime({ modelRuntime: isolatedRuntime, legacyAmbientProviders: isolatedLegacy }),
      });
      createdIsolatedStore = isolatedStore;
      snapshotLegacyAmbientProviders([{ provider: vertex.provider, extensionPath: vertexPath }], isolatedLegacy);
      isolatedRuntime.registerNativeProvider(vertex.provider);
      assert.equal((await isolatedStore.getProviderStatus("google-vertex-claude")).supportsSessionApiKey, false);
      await assert.rejects(() => isolatedStore.create({ provider: "google-vertex-claude", model: "missing", systemPrompt: "hi", cwd, apiKey: secret }),
        (error: any) => error.statusCode === 400 && /not found for provider/.test(error.message));
    } finally {
      try {
        await createdIsolatedStore?.disposeAll();
      } finally {
        await isolatedRuntime.dispose();
      }
    }
  });

  const registerGenericOverLegacy = () => {
    const provider = "vertex-legacy-replaced";
    const generic = fauxProvider({ provider, models: [{ id: "local" }] });
    generic.provider.name = "Generic Replacement";
    const previous = fauxProvider({ provider, models: [] });
    snapshotLegacyAmbientProviders([{ provider: previous.provider, extensionPath: resolveExt(
      "SIDECAR_VERTEX_EXTENSION_PATH", "@myk-org/pi-vertex-claude", "index.ts", "packages/pi-vertex-claude/index.ts",
    ) }], legacyAmbientProviders);
    runtime.registerNativeProvider(previous.provider);
    snapshotLegacyAmbientProviders([{ provider: generic.provider, extensionPath: "/other-extension/index.ts" }], legacyAmbientProviders);
    runtime.registerNativeProvider(generic.provider);
    return provider;
  };

  it("reports key capability for an unmarked generic provider replacing a legacy agent and accepts its session key", async () => {
    const provider = registerGenericOverLegacy();
    assert.equal((await store.getProviderStatus(provider)).supportsSessionApiKey, true);
    const id = await store.create({ provider, model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: secret });
    store.delete(id);
  });

  it("accepts session keys for generic providers with explicit non-ambient marker", async () => {
    const provider = "generic-explicit-key";
    const generic = fauxProvider({ provider, models: [{ id: "local" }] });
    generic.provider.name = "Generic Key";
    // Explicit capability from an unrelated provider remains supported.
    Reflect.set(generic.provider.auth.apiKey!, Symbol.for("pi-config.ambientLoginAuth"), false);
    runtime.registerNativeProvider(generic.provider);
    assert.equal((await store.getProviderStatus(provider)).supportsSessionApiKey, true);
    const id = await store.create({ provider, model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: secret });
    store.delete(id);
  });

  it("rejects provider without API key capability", async () => {
    const oauth = fauxProvider({ provider: "test-oauth-only", models: [{ id: "local" }] });
    oauth.provider.auth = { oauth: { name: "test", login: async () => { throw new Error("unused"); } } } as never;
    runtime.registerNativeProvider(oauth.provider);
    assert.equal((await store.getProviderStatus("test-oauth-only")).supportsSessionApiKey, false);
    await assert.rejects(() => store.create({ provider: "test-oauth-only", model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: secret }),
      (error: any) => error.statusCode === 400 && /does not support session API key/.test(error.message));
  });

  it("reports headless-excluded providers as unable to accept a session key", async () => {
    const status = await store.getProviderStatus("github-copilot");
    assert.equal(status.supportsSessionApiKey, false);
    await assert.rejects(() => store.create({ provider: "github-copilot", model: "unused", systemPrompt: "hi", cwd, apiKey: secret }),
      (error: any) => error.statusCode === 400 && /headless/.test(error.message));
  });

  it("redacts the key in session creation errors and logs", async () => {
    const oldError = logger.error;
    const logs: string[] = [];
    logger.error = (...args) => { logs.push(args.join(" ")); };
    try {
      await assert.rejects(() => store.create({ provider: secret, model: "missing", systemPrompt: "hi", cwd, apiKey: secret }),
        (error: any) => !error.message.includes(secret) && !error.message.includes(escaped) && error.message.includes("[REDACTED]"));
      assert.ok(logs.some((message) => message.includes("[REDACTED]")));
      assert.ok(logs.every((message) => !message.includes(secret) && !message.includes(escaped)));
    } finally { logger.error = oldError; }
  });

  it("redacts lowercase percent escapes in rejected model names", async () => {
    const key = "a/b";
    const encoded = "a%2fb";
    const logs: string[] = [];
    const oldError = logger.error;
    logger.error = (...args) => { logs.push(args.join(" ")); };
    try {
      await assert.rejects(() => store.create({ provider: "test-session-key", model: encoded, systemPrompt: "hi", cwd, apiKey: key }),
        (error: any) => error.message.includes("[REDACTED]") && !error.message.includes(key) && !error.message.includes(encoded));
      assert.ok(logs.some((line) => line.includes("[REDACTED]")));
      assert.ok(logs.every((line) => !line.includes(key) && !line.includes(encoded)));
    } finally { logger.error = oldError; }
  });

  it("redactApiKey matches percent escapes case-insensitively but raw/JSON-escaped keys case-sensitively", () => {
    assert.equal(redactApiKey("a%2fb a%2Fb", "a/b"), "[REDACTED] [REDACTED]");
    assert.equal(redactApiKey("%c2%af %C2%AF %c2%AF", "¯"), "[REDACTED] [REDACTED] [REDACTED]");
    assert.equal(redactApiKey('Ab ab', 'Ab'), '[REDACTED] ab');
    assert.equal(redactApiKey('A\\nB a\\nB', 'A\nB'), '[REDACTED] a\\nB');
  });

  it("rejects unpaired surrogate and blank keys before session creation", async () => {
    for (const key of ["\ud800", "\udc00", "x\ud800y", "\ud800\ud800\udc00", "   "]) {
      await assert.rejects(() => create(key), (error: any) => error.statusCode === 400 && !error.message.includes(key));
    }
  });

  it("uses the session key for prompts and redacts echoed keys in prompt text", async () => {
    const id = await create(secret);
    try {
      const result = await store.prompt(id, "hi");
      assert.equal(result.text, "[REDACTED]");
      assert.equal(seen.at(-1), secret);
    } finally { store.delete(id); }
  });

  const keyOnlyProvider = "test-key-only";
  const createKeyOnly = (apiKey?: string) => store.create({
    provider: keyOnlyProvider, model: "local", systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey,
  });

  it("accepts private key-backed sessions without leaking them into shared availability", async () => {
    const count = store.count();
    await runtime.getAvailable();
    const before = await store.getModels();
    assert.ok(!before.some((m) => m.provider === keyOnlyProvider));
    const snapshot = runtime.getAvailableSnapshot();
    const id = await createKeyOnly("view-key"); // pragma: allowlist secret — test sentinel
    try {
      assert.equal(store.count(), count + 1);
      const models = await store.getModels();
      assert.deepEqual(models, before);
      assert.deepEqual(models.filter((model) => model.provider === keyOnlyProvider), []);
      assert.deepEqual(runtime.getAvailableSnapshot(), snapshot);
    } finally { store.delete(id); }
  });

  it("keeps other providers usable on ambient credentials alongside keyed sessions", async () => {
    const keyed = await createKeyOnly("view-key"); // pragma: allowlist secret — test sentinel
    try {
      const other = await create();
      try {
        assert.equal((await store.prompt(other, "hi")).text, "ambient");
      } finally { store.delete(other); }
    } finally { store.delete(keyed); }

    const privateSession = await create("private-key");
    const ambient = await create();
    try {
      assert.equal((await store.prompt(ambient, "hi")).text, "ambient");
      assert.equal(seen.at(-1), "");
    } finally { store.delete(privateSession); store.delete(ambient); }
  });

  it("accepts supplied auth for a builtin provider without ambient credentials", async () => {
    const model = runtime.getModels("openai")[0];
    assert.ok(model);
    assert.equal((await store.getProviderStatus("openai")).supportsSessionApiKey, true);
    const id = await store.create({ provider: "openai", model: model.id, systemPrompt: "hi", cwd, agentDir: cwd, tools: [], apiKey: "auth-only-key" }); // pragma: allowlist secret — test sentinel
    store.delete(id);
  });

  const providerError = async () => {
    const id = await create(secret);
    echoError = true;
    try { return await store.prompt(id, "hi"); }
    finally { echoError = false; store.delete(id); }
  };

  it("redacts raw, JSON-escaped, and URL-encoded keys in provider errors", async () => {
    const result = await providerError();
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(secret) && !serialized.includes(escaped) && !serialized.includes(encodeURIComponent(secret)));
    assert.match(result.error ?? "", /\[REDACTED\]/);
  });

  it("redacts keys in provider diagnostic logs", async () => {
    const logs: string[] = [];
    const oldError = logger.error;
    logger.error = (...args) => { logs.push(args.join(" ")); };
    try {
      await providerError();
      assert.ok(logs.every((message) => !message.includes(secret) && !message.includes(escaped) && !message.includes(encodeURIComponent(secret))));
    } finally { logger.error = oldError; }
  });

  it("returns final assistant errors without a session key", async () => {
    const id = await create();
    echoError = true;
    try {
      const result = await store.prompt(id, "hi");
      assert.equal(result.text, "");
      assert.equal(result.error, "provider failed without key");
    } finally {
      echoError = false;
      store.delete(id);
    }
  });

  it("removes deleted session credentials before later sessions", async () => {
    const first = await create("retired-key");
    store.delete(first);
    const next = await create();
    const result = await store.prompt(next, "hi");
    assert.equal(result.text, "ambient");
    store.delete(next);
  });
});

describe("session key HTTP validation", () => {
  /** Start a sidecar on an ephemeral port with PI_OFFLINE=1; call fn(port), then clean up. */
  async function withSidecar(fn: (port: number) => Promise<void>): Promise<void> {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    const offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    const handle = startSidecar({ port, host: "127.0.0.1" });
    try {
      await handle.ready;
      await fn(port);
    } finally {
      await handle.close();
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
    }
  }

  it("returns a public capability without revealing ambient credentials", async () => {
    const ambient = process.env.OPENAI_API_KEY;
    try {
      await withSidecar(async (port) => {
        for (const configured of [false, true]) {
          if (configured) process.env.OPENAI_API_KEY = secret;
          else delete process.env.OPENAI_API_KEY;
          const response = await fetch(`http://127.0.0.1:${port}/models/openai/status`);
          const body = await response.text();
          assert.equal(response.status, 200, body);
          assert.equal(JSON.parse(body).supportsSessionApiKey, true);
          assert.ok(!body.includes(secret) && !body.includes(escaped));
        }
        const unknown = await fetch(`http://127.0.0.1:${port}/models/totally-unknown-provider-xyz/status`);
        assert.equal(unknown.status, 404);
        assert.equal((await unknown.json()).supportsSessionApiKey, false);
      });
    } finally {
      if (ambient === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = ambient;
    }
  });

  it("returns 400 for unknown models after successful empty discovery", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith("https://api.openai.com/")
        ? Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        : originalFetch(input, init)) as typeof fetch;
    const logs: string[] = [];
    const oldError = logger.error;
    const oldWarn = logger.warn;
    logger.error = (...args) => { logs.push(args.join(" ")); };
    logger.warn = (...args) => { logs.push(args.join(" ")); };
    try {
      await withSidecar(async (port) => {
        for (const [api_key, model] of [["a/b", "a%2fb"], ["o", "o"]]) {
          const response = await fetch(`http://127.0.0.1:${port}/sessions`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider: "openai", model, system_prompt: "hi", api_key }),
          });
          const body = await response.text();
          assert.equal(response.status, 400, body);
          assert.match(body, /\[REDACTED\]/);
          assert.ok(!body.includes(`'${api_key}'`) && !body.includes(`'${model}'`), body);
          assert.ok(logs.filter((line) => line.includes("Session creation rejected") || line.includes("REQUEST_FAILED"))
            .every((line) => !line.includes(`'${api_key}'`) && !line.includes(`'${model}'`)));
        }
      });
    } finally {
      logger.error = oldError;
      logger.warn = oldWarn;
      globalThis.fetch = originalFetch;
    }
  });

  it("returns 400 without echoing an unpaired surrogate key", async () => {
    await withSidecar(async (port) => {
      const key = "\ud800";
      const response = await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai", model: "missing", system_prompt: "hi", api_key: key }),
      });
      const body = await response.text();
      assert.equal(response.status, 400, body);
      assert.match(body, /api_key/);
      assert.ok(!body.includes(key) && !body.includes("\\ud800"), body);
    });
  });

  it("rejects invalid keys without echoing their input", async () => {
    await withSidecar(async (port) => {
      for (const api_key of [null, "", "  ", 42, { password: secret }]) {
        const response = await fetch(`http://127.0.0.1:${port}/sessions`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "bad", system_prompt: "hi", api_key }),
        });
        assert.equal(response.status, 400);
        const body = await response.text();
        assert.match(body, /api_key must be a non-empty string/);
        assert.ok(!body.includes(secret));
      }
    });
  });
});
