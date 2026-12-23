import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { SHELL_COMMAND_ENV_VAR, type ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import installOpenAiCompatibleDiscovery from "../../../extensions/openai-compatible-discovery/index.js";
import { getPiLogPath, setGlobalSessionId, setLogLevelPin } from "../../../extensions/shared/file-logger.js";
import {
  DISCOVERED_MODEL_LABEL,
  DISCOVERED_MODEL_RANK,
  findEligibleOpenAiCompatibleProviderConfigs,
  findEligibleOpenAiCompatibleProviderConfigsResult,
  formatOpenAiCompatibleDiscoverySummary,
  materializeOpenAiCompatibleModels,
  redactOpenAiCompatibleDiagnostic,
  resolveStaticOpenAiCompatibleHeaders,
  STATIC_MODEL_RANK,
} from "../../../extensions/shared/openai-compatible-discovery.js";
import { isPricingKnown, isPricingUnknown } from "../../../extensions/shared/pricing-provenance.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();


function modelIds(registry: ModelRegistry, provider = "gateway") {
  return registry.getAll().filter((model) => model.provider === provider).map((model) => model.id);
}

describe("OpenAI-compatible provider discovery", { concurrency: false }, () => {
  const originalFetch = globalThis.fetch;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let agentDir: string;
  const runtimes: ModelRuntime[] = [];

  beforeEach(() => {
    agentDir = makeTempDir("openai-compatible-discovery-agent-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(async () => {
    try {
      await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    } finally {
      globalThis.fetch = originalFetch;
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  async function setup(options: {
    provider?: string;
    name?: string;
    mode?: "tui" | "json" | "print";
    reason?: string;
    headers?: Record<string, string>;
    discoverModelCapabilities?: boolean;
    staticModels?: Array<Record<string, unknown>>;
    classifierModelOverrides?: Record<string, Record<string, unknown>>;
    imageModelOverrides?: Record<string, Record<string, unknown>>;
    beforeStart?: (runtime: ModelRuntime) => void;
    onRegister?: (handlers: Map<string, (...args: any[]) => any>, registry: ModelRegistry) => void;
    detachedRefreshSignal?: boolean;
  } = {}) {
    const provider = options.provider ?? "gateway";
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
      [provider]: {
        name: options.name,
        baseUrl: "https://gateway.example/v1?tenant=fake",
        apiKey: "fake-key", // pragma: allowlist secret
        api: "openai-completions",
        discoverModels: true,
        discoverModelCapabilities: options.discoverModelCapabilities,
        headers: options.headers,
        models: options.staticModels ?? [{ id: "static" }],
        ...(options.classifierModelOverrides ? { classifierModelOverrides: options.classifierModelOverrides } : {}),
        ...(options.imageModelOverrides ? { imageModelOverrides: options.imageModelOverrides } : {}),
      },
    } }));
    const { ModelRegistry, ModelRuntime } = await import("./pi-model-runtime.mts");
    const runtime = await ModelRuntime.create({
      modelsPath: join(agentDir, "models.json"),
      authPath: join(agentDir, "auth.json"),
      modelsStorePath: join(agentDir, "model-cache"),
      refreshOnCreate: false,
    });
    runtimes.push(runtime);
    options.beforeStart?.(runtime);
    const registry = new ModelRegistry(runtime);
    const handlers = new Map<string, (...args: any[]) => any>();
    const appended: Array<{ type: string; data: any }> = [];
    const shortcuts: string[] = [];
    const renderers: Array<{ type: string; render: any }> = [];
    const pi = {
      on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
      registerProvider: (id: string, config: any) => {
        registry.registerProvider(id, options.detachedRefreshSignal ? {
          ...config,
          refreshModels: (refresh: any) => config.refreshModels({ ...refresh, signal: new AbortController().signal }),
        } : config);
        options.onRegister?.(handlers, registry);
      },
      unregisterProvider: (id: string) => registry.unregisterProvider(id),
      appendEntry: (type: string, data: any) => appended.push({ type, data }),
      registerEntryRenderer: (type: string, render: any) => renderers.push({ type, render }),
      registerShortcut: (shortcut: string) => shortcuts.push(shortcut),
    };
    installOpenAiCompatibleDiscovery(pi as any);
    await handlers.get("session_start")?.({ reason: options.reason ?? "startup" }, {
      mode: options.mode ?? "tui",
      hasUI: (options.mode ?? "tui") === "tui",
      modelRegistry: registry,
    });
    return { runtime, registry, handlers, appended, shortcuts, renderers };
  }

  it("finds only exact opted-in OpenAI-compatible provider objects", () => {
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
      gateway: { api: "openai-completions", discoverModels: true },
      disabled: { api: "openai-completions" },
      wrongApi: { api: "openai-responses", discoverModels: true },
    } }));
    assert.deepEqual(findEligibleOpenAiCompatibleProviderConfigsResult().providers, [{
      id: "gateway",
      headers: undefined,
      discoverModelCapabilities: false,
    }]);
  });

  it("maps eligible provider headers through the public wrapper", () => {
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
      gateway: { api: "openai-completions", discoverModels: true, headers: { "X-Gateway": "relay" } },
    } }));
    assert.deepEqual(findEligibleOpenAiCompatibleProviderConfigs(), [{
      id: "gateway",
      headers: { "X-Gateway": "relay" },
      discoverModelCapabilities: false,
    }]);
  });

  it("publishes the startup catalog under the configured provider identity with static precedence", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [
      { id: "static", reasoning: true, contextWindow: 999 },
      { id: "discovered" },
    ] }));
    const { registry } = await setup({ staticModels: [{ id: "static", reasoning: false, contextWindow: 42 }] });

    assert.deepEqual(modelIds(registry), ["static", "discovered"]);
    const staticEntry = registry.find("gateway", "static")!;
    assert.equal(staticEntry.reasoning, false);
    assert.equal(staticEntry.contextWindow, 42);
    assert.equal(registry.find("gateway", "discovered")?.provider, "gateway");
  });

  it("waits for registration's offline refresh before startup discovery", async () => {
    let releaseOffline!: () => void;
    const offlineGate = new Promise<void>((resolve) => { releaseOffline = resolve; });
    let registered!: () => void;
    const registration = new Promise<void>((resolve) => { registered = resolve; });
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    };
    const starting = setup({
      beforeStart: (runtime) => {
        const refresh = runtime.refresh.bind(runtime);
        runtime.refresh = ((options) => options?.allowNetwork === false
          ? offlineGate.then(() => refresh(options))
          : refresh(options)) as typeof runtime.refresh;
      },
      onRegister: registered,
    });
    try {
      await registration;
      // The registration-triggered refresh has not finished. Network discovery must wait for it.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(requests, 0);
    } finally {
      releaseOffline();
    }
    const { registry, appended } = await starting;
    assert.deepEqual(modelIds(registry), ["static", "discovered"]);
    assert.deepEqual(appended.map(({ data }) => data.summary), ["Providers: gateway (1)"]);
  });

  it("retains the discovered snapshot during offline restore", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    };
    const { runtime, registry } = await setup();
    assert.equal(calls, 1);

    await runtime.refresh({ providers: ["gateway"], allowNetwork: false, force: true });
    assert.equal(calls, 1);
    assert.deepEqual(modelIds(registry), ["static", "discovered"]);
  });

  it("recovers through the public provider refresh after startup discovery fails", async () => {
    let succeeds = false;
    globalThis.fetch = async () => succeeds
      ? new Response(JSON.stringify({ data: [{ id: "recovered" }] }))
      : new Response("unavailable", { status: 503 });
    const { runtime, registry, appended } = await setup();
    assert.deepEqual(modelIds(registry), ["static"]);
    assert.deepEqual(appended, []);

    succeeds = true;
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "recovered"]);
    assert.deepEqual(appended, []);
  });

  it("removes discovered models after a successful empty response", async () => {
    let data = [{ id: "old" }];
    globalThis.fetch = async () => new Response(JSON.stringify({ data }));
    const { runtime, registry } = await setup();
    assert.deepEqual(modelIds(registry), ["static", "old"]);

    data = [];
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static"]);
  });

  it("retains the discovered snapshot after a failed response", async () => {
    let response = new Response(JSON.stringify({ data: [{ id: "old" }] }));
    globalThis.fetch = async () => response.clone();
    const { runtime, registry } = await setup();

    response = new Response("failed", { status: 502 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "old"]);

    response = new Response(JSON.stringify({ data: [{ id: "new" }] }));
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "new"]);
  });

  it("drops the old catalog after API key rotation on offline refresh", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "tenant-a" }] }));
    const { runtime, registry } = await setup();
    await runtime.setRuntimeApiKey("gateway", "tenant-b-key"); // pragma: allowlist secret
    assert.deepEqual(modelIds(registry), ["static"]);
    await runtime.refresh({ providers: ["gateway"], allowNetwork: false, force: true });
    assert.deepEqual(modelIds(registry), ["static"]);
  });

  it("retains only the new key's snapshot after a failed refresh", async () => {
    let id = "tenant-a";
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id }] }));
    const { runtime, registry } = await setup();
    await runtime.setRuntimeApiKey("gateway", "tenant-b-key"); // pragma: allowlist secret
    globalThis.fetch = async () => new Response("unavailable", { status: 503 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static"]);
    id = "tenant-b";
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id }] }));
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    globalThis.fetch = async () => new Response("unavailable", { status: 503 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "tenant-b"]);
  });

  it("drops the old catalog after routing header rotation", async () => {
    const previous = process.env.DISCOVERY_TEST_ROUTE;
    try {
      process.env.DISCOVERY_TEST_ROUTE = "tenant-a";
      globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "tenant-a" }] }));
      const { runtime, registry } = await setup({ headers: { "X-Route": "$DISCOVERY_TEST_ROUTE" } });
      process.env.DISCOVERY_TEST_ROUTE = "tenant-b";
      globalThis.fetch = async () => new Response("unavailable", { status: 503 });
      await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
      assert.deepEqual(modelIds(registry), ["static"]);
      await runtime.refresh({ providers: ["gateway"], allowNetwork: false, force: true });
      assert.deepEqual(modelIds(registry), ["static"]);
    } finally {
      if (previous === undefined) delete process.env.DISCOVERY_TEST_ROUTE;
      else process.env.DISCOVERY_TEST_ROUTE = previous;
    }
  });

  it("drops the old catalog after base URL rotation", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "tenant-a" }] }));
    const { runtime, registry } = await setup();
    const path = join(agentDir, "models.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.providers.gateway.baseUrl = "https://tenant-b.example/v1";
    writeFileSync(path, JSON.stringify(config));
    globalThis.fetch = async () => new Response("unavailable", { status: 503 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static"]);
    await runtime.refresh({ providers: ["gateway"], allowNetwork: false, force: true });
    assert.deepEqual(modelIds(registry), ["static"]);
  });

  it("ignores a superseded A response after B succeeds", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "initial-a" }] }));
    const { runtime, registry } = await setup();
    let release!: (response: Response) => void;
    let started!: () => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const requested = new Promise<void>((resolve) => { started = resolve; });
    globalThis.fetch = async () => { started(); return pending; };
    const first = runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    await requested;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "tenant-b" }] }));
    const second = runtime.setRuntimeApiKey("gateway", "tenant-b-key"); // pragma: allowlist secret
    await second;
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    release(new Response(JSON.stringify({ data: [{ id: "late-a" }] })));
    await first;
    assert.deepEqual(modelIds(registry), ["static", "tenant-b"]);
    globalThis.fetch = async () => new Response("unavailable", { status: 503 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "tenant-b"]);
  });

  it("prevents an older concurrent refresh from replacing the newest generation", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "initial" }] }));
    const { runtime, registry } = await setup();
    const signals: AbortSignal[] = [];
    globalThis.fetch = async (_input, init) => {
      const signal = init!.signal as AbortSignal;
      signals.push(signal);
      if (signals.length > 1)
        return new Response(JSON.stringify({ data: [{ id: "newest" }] }));
      return new Promise<Response>((_resolve, reject) => signal.addEventListener(
        "abort",
        () => reject(new DOMException("Superseded", "AbortError")),
        { once: true },
      ));
    };

    const first = runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    while (signals.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const second = runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    await Promise.all([first, second]);

    assert.equal(signals[0].aborted, true);
    assert.deepEqual(modelIds(registry), ["static", "newest"]);
  });

  it("preserves the previous snapshot when a superseding refresh fails", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "initial" }] }));
    const { runtime, registry } = await setup();
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    globalThis.fetch = async (_input, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => (init!.signal as AbortSignal).addEventListener(
        "abort", () => reject(new DOMException("Superseded", "AbortError")), { once: true },
      ));
    };
    const first = runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    await firstStarted;
    globalThis.fetch = async () => new Response("failed", { status: 503 });
    const second = runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    await Promise.all([first, second]);
    assert.deepEqual(modelIds(registry), ["static", "initial"]);
  });

  it("grants the capability endpoint a fresh timeout", async () => {
    const originalTimeout = AbortSignal.timeout;
    const timeoutSignals: AbortSignal[] = [];
    const requests: AbortSignal[] = [];
    AbortSignal.timeout = ((ms: number) => {
      const signal = originalTimeout(ms);
      timeoutSignals.push(signal);
      return signal;
    }) as typeof AbortSignal.timeout;
    try {
      globalThis.fetch = async (input, init) => {
        requests.push(init!.signal as AbortSignal);
        return new Response(JSON.stringify({ data: String(input).includes("model/info") ? [] : [{ id: "current" }] }));
      };
      await setup({ discoverModelCapabilities: true });
      assert.equal(requests.length, 2);
      assert.equal(timeoutSignals.length, 2);
      assert.notEqual(requests[0], requests[1]);
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
  });

  it("does not intercept Ctrl+P model snapshot cycling", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    };
    const { shortcuts } = await setup();
    assert.deepEqual(shortcuts, []);
    assert.equal(fetchCalls, 1);
  });

  it("preserves the configured provider stream implementation for discovered models", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    const { registry } = await setup();
    const source = registry.getProvider("gateway")!;
    assert.equal(source.getModels().some((model) => model.id === "discovered"), true);
    assert.equal(typeof source.stream, "function");
    assert.equal(typeof source.streamSimple, "function");
  });

  it("discovers models in non-TUI mode", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "headless" }] }));
    const { registry, appended } = await setup({ mode: "json" });
    assert.deepEqual(modelIds(registry), ["static", "headless"]);
    assert.deepEqual(appended, []);
  });

  it("does not infer capability discovery from provider strings containing litellm", async () => {
    const requests: string[] = [];
    globalThis.fetch = async (input) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ data: [{ id: "plain" }] }));
    };
    await setup({ provider: "contains-litellm", name: "also litellm" });

    assert.deepEqual(requests.map((url) => new URL(url).pathname), ["/v1/models"]);
  });

  it("routes opted-in arbitrary provider capabilities to model/info", async () => {
    const paths: string[] = [];
    globalThis.fetch = async (input) => {
      paths.push(new URL(String(input)).pathname);
      return new Response(JSON.stringify({ data: [] }));
    };
    await setup({ provider: "arbitrary-relay", name: "Unrelated vendor", discoverModelCapabilities: true });
    assert.deepEqual(paths, ["/v1/models", "/v1/model/info"]);
  });

  it("propagates bearer credentials to both discovery endpoints", async () => {
    const requests: Array<{ path: string; header: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, header: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ data: [] }));
    };
    await setup({ discoverModelCapabilities: true });
    assert.deepEqual(requests, [
      { path: "/v1/models", header: "Bearer fake-key" },
      { path: "/v1/model/info", header: "Bearer fake-key" },
    ]);
  });

  it("propagates custom routing headers to both discovery endpoints", async () => {
    const requests: Array<{ path: string; header: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, header: new Headers(init?.headers).get("x-route") });
      return new Response(JSON.stringify({ data: [] }));
    };
    await setup({ discoverModelCapabilities: true, headers: { "X-Route": "fake-route" } });
    assert.deepEqual(requests, [
      { path: "/v1/models", header: "fake-route" },
      { path: "/v1/model/info", header: "fake-route" },
    ]);
  });

  it("infers reasoning from supported_openai_params", async () => {
    globalThis.fetch = async (input) => new Response(JSON.stringify({ data: String(input).includes("model/info")
      ? [{ model_name: "reasoning", model_info: { supported_openai_params: ["reasoning_effort"] } }]
      : [{ id: "reasoning" }] }));
    const { registry } = await setup({ discoverModelCapabilities: true });
    assert.equal(registry.find("gateway", "reasoning")?.reasoning, true);
  });

  it("honors explicit reasoning opt-out over reasoning_effort inference", async () => {
    globalThis.fetch = async (input) => new Response(JSON.stringify({ data: String(input).includes("model/info")
      ? [{ model_name: "opt-out", model_info: { supports_reasoning: false, supported_openai_params: ["reasoning_effort"] } }]
      : [{ id: "opt-out" }] }));
    const { registry } = await setup({ discoverModelCapabilities: true });
    assert.equal(registry.find("gateway", "opt-out")?.reasoning, false);
  });

  it("preserves static reasoning metadata over discovered capabilities", async () => {
    globalThis.fetch = async (input) => new Response(JSON.stringify({ data: String(input).includes("model/info")
      ? [{ model_name: "static", model_info: { supports_reasoning: true } }]
      : [{ id: "static" }] }));
    const { registry } = await setup({ discoverModelCapabilities: true, staticModels: [{ id: "static", reasoning: false }] });
    assert.equal(registry.find("gateway", "static")?.reasoning, false);
  });

  it("keeps current discovered models un-enriched when capability discovery fails", async () => {
    globalThis.fetch = async (input) => String(input).includes("model/info")
      ? new Response("unavailable", { status: 503 })
      : new Response(JSON.stringify({ data: [{ id: "current", reasoning: false }] }));
    const { registry } = await setup({ provider: "arbitrary", discoverModelCapabilities: true });

    assert.deepEqual(modelIds(registry, "arbitrary"), ["static", "current"]);
    assert.equal(registry.find("arbitrary", "current")?.reasoning, false);
  });

  it("renders a durable TUI discovery summary with a valid theme color", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "one" }, { id: "two" }] }));
    const { appended, renderers } = await setup();
    assert.deepEqual(appended, [{ type: "openai-compatible-discovery-summary", data: { summary: "Providers: gateway (2)" } }]);
    const rendered = renderers[0].render(
      { data: appended[0].data },
      {},
      { fg: (color: string, text: string) => {
        assert.equal(color, "muted");
        return text;
      } },
    );
    assert.equal(rendered.render(80).join("\n"), "Providers: gateway (2)");
    assert.doesNotThrow(() => rendered.invalidate());
  });

  it("aborts delayed discovery on shutdown without publishing a summary or stale catalog", async () => {
    let release!: (response: Response) => void;
    let requested!: () => void;
    let shutdown!: () => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { requested = resolve; });
    let signal!: AbortSignal;
    globalThis.fetch = async (_input, init) => {
      signal = init!.signal as AbortSignal;
      requested();
      return pending; // Deliberately ignores abort to test a late network response.
    };
    const starting = setup({ detachedRefreshSignal: true, onRegister: (handlers) => { shutdown = handlers.get("session_shutdown")!; } });
    await started;
    shutdown();
    assert.equal(signal.aborted, true);
    release(new Response(JSON.stringify({ data: [{ id: "late" }] })));
    const { registry, appended } = await starting;
    assert.deepEqual(appended, []);
    assert.deepEqual(modelIds(registry), ["static"]);
  });

  it("ignores an old discovery response after a replacement session starts", async () => {
    let release!: (response: Response) => void;
    let requested!: () => void;
    let restart!: (...args: any[]) => Promise<void>;
    let registry!: ModelRegistry;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { requested = resolve; });
    let calls = 0;
    let oldSignal!: AbortSignal;
    globalThis.fetch = async (_input, init) => {
      if (++calls === 1) {
        oldSignal = init!.signal as AbortSignal;
        requested();
        return pending; // A completed old response must not publish into the replacement.
      }
      return new Response(JSON.stringify({ data: [{ id: "new" }] }));
    };
    const starting = setup({ detachedRefreshSignal: true, onRegister: (handlers, current) => {
      restart = handlers.get("session_start")!;
      registry = current;
    } });
    await started;
    await restart({ reason: "startup" }, { mode: "tui", hasUI: true, modelRegistry: registry });
    assert.equal(oldSignal.aborted, true);
    release(new Response(JSON.stringify({ data: [{ id: "late" }] })));
    const { appended } = await starting;
    assert.deepEqual(appended.map(({ data }) => data.summary), ["Providers: gateway (1)"]);
    assert.deepEqual(modelIds(registry), ["static", "new"]);
  });

  it("unregisters only its provider refresh overlays on shutdown", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    const { handlers, registry } = await setup();
    handlers.get("session_shutdown")?.();
    assert.deepEqual(modelIds(registry), ["static"]);
  });

  it("skips duplicate discovery summary entries on reload and resume (#1242)", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    for (const reason of ["reload", "resume", "fork"]) {
      const { appended, registry } = await setup({ reason });
      assert.deepEqual(modelIds(registry), ["static", "discovered"]);
      assert.deepEqual(appended, [], `reason=${reason} should still refresh models without duplicating summary`);
    }
  });

  it("preserves non-chat model entries across discovery refresh lifecycles", async () => {
    let response = new Response(JSON.stringify({ data: [{ id: "discovered-v1" }] }));
    globalThis.fetch = async () => response.clone();
    const { runtime, registry } = await setup({
      staticModels: [
        { id: "static" },
        { id: "gatekeeper", type: "classifier", api: "openai-decisions", contextWindow: 8192 },
        { id: "painter", type: "image", api: "openai-images" },
      ],
    });

    const assertNonChatPreserved = (phase: string) => {
      const classifiers = registry.getModelsOfType("classifier", "gateway");
      const images = registry.getModelsOfType("image", "gateway");
      assert.deepEqual(
        classifiers.map((model) => ({ id: model.id, api: model.api, contextWindow: model.contextWindow })),
        [{ id: "gatekeeper", api: "openai-decisions", contextWindow: 8192 }],
        `classifier entry missing after ${phase}`,
      );
      assert.deepEqual(
        images.map((model) => ({ id: model.id, api: model.api })),
        [{ id: "painter", api: "openai-images" }],
        `image entry missing after ${phase}`,
      );
    };

    assert.deepEqual(modelIds(registry), ["static", "discovered-v1"]);
    assertNonChatPreserved("startup");

    response = new Response(JSON.stringify({ data: [{ id: "discovered-v2" }] }));
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "discovered-v2"]);
    assertNonChatPreserved("network refresh");

    await runtime.refresh({ providers: ["gateway"], allowNetwork: false, force: true });
    assert.deepEqual(modelIds(registry), ["static", "discovered-v2"]);
    assertNonChatPreserved("offline refresh");

    response = new Response("unavailable", { status: 503 });
    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });
    assert.deepEqual(modelIds(registry), ["static", "discovered-v2"]);
    assertNonChatPreserved("failed network refresh");
  });

  it("keeps non-chat model overrides applied after discovery refresh", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
    const { runtime, registry } = await setup({
      staticModels: [
        { id: "static" },
        { id: "gatekeeper", type: "classifier", name: "Raw Classifier", api: "openai-decisions", contextWindow: 8192 },
        { id: "painter", type: "image", name: "Raw Image", api: "openai-images", output: ["image"] },
      ],
      classifierModelOverrides: {
        gatekeeper: { name: "Tuned Classifier", contextWindow: 16_384 },
      },
      imageModelOverrides: {
        painter: { name: "Tuned Image", output: ["text", "image"] },
      },
    });

    await runtime.refresh({ providers: ["gateway"], allowNetwork: true, force: true });

    const [classifier] = registry.getModelsOfType("classifier", "gateway");
    const [image] = registry.getModelsOfType("image", "gateway");
    assert.equal(classifier?.name, "Tuned Classifier");
    assert.equal(classifier?.contextWindow, 16_384);
    assert.equal(image?.name, "Tuned Image");
    assert.deepEqual(image?.output, ["text", "image"]);
  });

  it("prevents colliding /v1/models IDs from registering non-chat models as chat", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: [{ id: "gatekeeper" }, { id: "painter" }, { id: "fresh-chat" }],
    }));
    const { registry } = await setup({
      staticModels: [
        { id: "static" },
        { id: "gatekeeper", type: "classifier", api: "openai-decisions", contextWindow: 8192 },
        { id: "painter", type: "image", api: "openai-images" },
      ],
    });

    assert.deepEqual(modelIds(registry), ["static", "fresh-chat"]);
    assert.deepEqual(registry.getModelsOfType("classifier", "gateway").map((model) => model.id), ["gatekeeper"]);
    assert.deepEqual(registry.getModelsOfType("image", "gateway").map((model) => model.id), ["painter"]);
  });

  it("ranks static chat models ahead of discovered models", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered-chat" }] }));
    const { registry } = await setup({ staticModels: [{ id: "static-chat" }] });

    const staticModel = registry.find("gateway", "static-chat")!;
    const discoveredModel = registry.find("gateway", "discovered-chat")!;
    assert.equal(STATIC_MODEL_RANK, 0);
    assert.equal(staticModel.rank, STATIC_MODEL_RANK);
    assert.equal(discoveredModel.rank, DISCOVERED_MODEL_RANK);
    assert.equal(discoveredModel.label, DISCOVERED_MODEL_LABEL);
    assert.ok(staticModel.rank! < discoveredModel.rank!);
  });

  it("preserves explicit static model rank metadata through discovery", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered-chat" }] }));
    const { registry } = await setup({
      beforeStart: (runtime) => {
        runtime.registerProvider("gateway", {
          models: [
            {
              id: "pinned-static",
              name: "Pinned Static",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 16_384,
              rank: -1,
              label: "pinned",
            },
            {
              id: "default-static",
              name: "Default Static",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 16_384,
            },
          ],
        });
      },
    });

    const pinned = registry.find("gateway", "pinned-static")!;
    const defaultStatic = registry.find("gateway", "default-static")!;
    const discovered = registry.find("gateway", "discovered-chat")!;
    assert.equal(pinned.rank, -1);
    assert.equal(pinned.label, "pinned");
    assert.equal(defaultStatic.rank, STATIC_MODEL_RANK);
    assert.equal(defaultStatic.label, undefined);
    assert.equal(discovered.rank, DISCOVERED_MODEL_RANK);
    assert.equal(discovered.label, DISCOVERED_MODEL_LABEL);
    assert.ok(pinned.rank! < discovered.rank!);
    assert.ok(defaultStatic.rank! < discovered.rank!);
  });

  it("logs static model counts during startup discovery", async () => {
    const logHome = makeTempDir("openai-compatible-discovery-log-home-");
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevGlobalSid = globalThis.__piConfigSessionId;
    const prevEnvSid = process.env.__PI_CONFIG_SESSION_ID;
    try {
      process.env.HOME = logHome;
      process.env.USERPROFILE = logHome;
      setLogLevelPin("openai-compatible-discovery", "debug");
      setGlobalSessionId(`openai-compatible-discovery-debug-${process.pid}-${Date.now()}`);
      const logPath = getPiLogPath("openai-compatible-discovery");
      assert.ok(logPath, "expected openai-compatible-discovery log path");

      globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "discovered" }] }));
      await setup({
        staticModels: [
          { id: "static" },
          { id: "gatekeeper", type: "classifier", api: "openai-decisions", contextWindow: 8192 },
          { id: "painter", type: "image", api: "openai-images" },
        ],
      });

      const lines = readFileSync(logPath, "utf8").trim().split("\n");
      const parseDebugPayload = (marker: string): Record<string, unknown> => {
        const prefix = `[debug] [openai-compatible-discovery] ${marker} `;
        const line = lines.find((entry) => entry.includes(prefix));
        assert.ok(line, `expected debug log line containing ${prefix}`);
        return JSON.parse(line.slice(line.indexOf(prefix) + prefix.length));
      };

      assert.deepEqual(parseDebugPayload("preserved non-chat static models"), {
        provider: "gateway",
        totalCount: 3,
        nonChatCount: 2,
      });
      assert.deepEqual(parseDebugPayload("prepared static models"), {
        totalCount: 3,
        chatCount: 1,
        nonChatCount: 2,
      });
    } finally {
      setLogLevelPin("openai-compatible-discovery", null);
      if (prevGlobalSid === undefined) delete globalThis.__piConfigSessionId;
      else globalThis.__piConfigSessionId = prevGlobalSid;
      if (prevEnvSid === undefined) delete process.env.__PI_CONFIG_SESSION_ID;
      else process.env.__PI_CONFIG_SESSION_ID = prevEnvSid;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(logHome, { recursive: true, force: true });
    }
  });
});

describe("OpenAI-compatible discovery helpers", () => {
  it("formats a provider discovery summary", () => {
    assert.equal(formatOpenAiCompatibleDiscoverySummary("my-openai-relay", 242), "Providers: my-openai-relay (242)");
  });

  it("materializes generic capacity metadata", () => {
    const [model] = materializeOpenAiCompatibleModels([{
      id: "gpt-5.6-terra",
      max_input_tokens: 922_000,
      max_output_tokens: 128_000,
    }], "https://gateway.example/v1", "arbitrary");
    // max_input_tokens is the context window — pi measures input-side tokens,
    // and output is drawn from within the window for shared-window providers.
    // Never sum input + output (overstates the window, delays compaction).
    assert.equal(model.contextWindow, 922_000);
    assert.equal(model.maxTokens, 128_000);
    assert.deepEqual(model.input, ["text", "image"]);
  });

  it("falls back to the static context window when capability capacity is invalid", () => {
    const [model] = materializeOpenAiCompatibleModels(
      [{ id: "overflow", max_input_tokens: "unbounded", max_output_tokens: NaN }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    assert.equal(model.contextWindow, 128_000);
    assert.equal(model.maxTokens, 16_384);
  });

  it("treats implausibly huge token counts (Number.MAX_VALUE) as absent, not clamped (Qodo #17 PR #916)", () => {
    const [model] = materializeOpenAiCompatibleModels(
      [{ id: "maxvalue", max_input_tokens: Number.MAX_VALUE, max_output_tokens: Number.MAX_VALUE }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    // 9e15 would overflow every downstream token calculation — fall back
    assert.equal(model.contextWindow, 128_000);
    assert.equal(model.maxTokens, 16_384);
  });

  it("marks an unpriced record as unknown pricing, not free", () => {
    const [model] = materializeOpenAiCompatibleModels(
      [{ id: "gpt-5.6-terra" }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(
      isPricingUnknown(model),
      true,
      "a /v1/models record with no priced component must not read as a free model",
    );
  });

  it("leaves a record that reports prices marked source-published, including all zeros", () => {
    const [priced] = materializeOpenAiCompatibleModels(
      [{ id: "gpt-5.6-terra", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    assert.equal(isPricingUnknown(priced), false, "an explicit zero price is not unknown");
    assert.equal(isPricingKnown(priced), true, "an explicit zero price is source-published, so the model is free");

    const [paid] = materializeOpenAiCompatibleModels(
      [{ id: "gpt-5.6-terra", cost: { input: 2, output: 6 } }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    assert.equal(isPricingUnknown(paid), false, "a partially priced record still carries real prices");
    assert.equal(isPricingKnown(paid), true);
  });

  it("treats a record mixing a valid zero with an invalid component as unknown", () => {
    for (const cost of [{ input: 0, output: -1 }, { input: 0, output: "free" }, { input: 0, output: null }]) {
      const [model] = materializeOpenAiCompatibleModels(
        [{ id: "gpt-5.6-terra", cost }],
        "https://gateway.example/v1",
        "arbitrary",
      );
      assert.equal(
        isPricingUnknown(model),
        true,
        `a malformed record ${JSON.stringify(cost)} must not mark a zero-filled cost as a published free price`,
      );
      assert.equal(isPricingKnown(model), false);
    }
  });

  it("treats invalid prices as no price at all", () => {
    for (const cost of [{ input: Number.NaN }, { input: Number.POSITIVE_INFINITY }, { input: -1 }, { output: -0.5 }]) {
      const [model] = materializeOpenAiCompatibleModels(
        [{ id: "gpt-5.6-terra", cost }],
        "https://gateway.example/v1",
        "arbitrary",
      );
      assert.equal(
        isPricingUnknown(model),
        true,
        `a record priced only with ${JSON.stringify(cost)} describes a broken source, not a price`,
      );
      assert.deepEqual(
        model.cost,
        { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        "invalid components collapse to the placeholder zero, matching the provenance decision",
      );
    }
  });

  it("redacts sensitive diagnostics", () => {
    const diagnostic = redactOpenAiCompatibleDiagnostic(
      "GET https://user:pass@gateway.example/v1/models?key=query-secret failed with Bearer fake-key and fake-route", // pragma: allowlist secret
      { apiKey: "fake-key", headers: { "X-Route": "fake-route" } }, // pragma: allowlist secret
    );
    for (const secret of ["user", "pass", "query-secret", "fake-key", "fake-route"])
      assert.equal(diagnostic.includes(secret), false);
  });

  it("retains opaque IDs while removing exact duplicates", () => {
    assert.deepEqual(materializeOpenAiCompatibleModels(
      [{ id: "x" }, { id: "x" }, { id: " x " }, { id: "" }], "https://gateway.example/v1", "generic",
    ).map((model) => model.id), ["x", " x ", ""]);
  });

  it("assigns discovered rank metadata during model materialization", () => {
    const [model] = materializeOpenAiCompatibleModels(
      [{ id: "discovered-a" }],
      "https://gateway.example/v1",
      "arbitrary",
    );
    assert.equal(DISCOVERED_MODEL_RANK, 1);
    assert.equal(DISCOVERED_MODEL_LABEL, "discovered");
    assert.equal(model.rank, DISCOVERED_MODEL_RANK);
    assert.equal(model.label, DISCOVERED_MODEL_LABEL);
  });

  it("resolves Windows command headers via env transport", async () => {
    let captured: { shell: string; args: readonly string[]; options: Record<string, unknown> } | undefined;
    const headers = await resolveStaticOpenAiCompatibleHeaders(
      { "X-Token": "!print-token --flag" },
      {
        platform: "win32",
        getShellConfig: () => ({
          shell: "C:\\Program Files\\Git\\bin\\bash.exe",
          args: ["-c", "runner"],
          commandTransport: "env",
        }),
        spawnSync: (shell, args, options) => {
          captured = { shell, args, options };
          return { status: 0, stdout: "  env-value\r\n" };
        },
      },
    );

    assert.deepEqual(headers, { "X-Token": "env-value" });
    assert.equal(captured?.shell, "C:\\Program Files\\Git\\bin\\bash.exe");
    assert.deepEqual(captured?.args, ["-c", "runner"]);
    assert.equal((captured?.options.env as Record<string, string>)[SHELL_COMMAND_ENV_VAR], "print-token --flag");
    assert.equal(captured?.options.input, undefined);
    assert.deepEqual(captured?.options.stdio, ["ignore", "pipe", "ignore"]);
  });

  it("resolves Windows command headers via stdin transport", async () => {
    let captured: { shell: string; args: readonly string[]; options: Record<string, unknown> } | undefined;
    const headers = await resolveStaticOpenAiCompatibleHeaders(
      { "X-Token": "!print-token --stdin" },
      {
        platform: "win32",
        getShellConfig: () => ({
          shell: "C:\\Windows\\System32\\bash.exe",
          args: ["-s"],
          commandTransport: "stdin",
        }),
        spawnSync: (shell, args, options) => {
          captured = { shell, args, options };
          return { status: 0, stdout: " stdin-value \n" };
        },
      },
    );

    assert.deepEqual(headers, { "X-Token": "stdin-value" });
    assert.deepEqual(captured?.args, ["-s"]);
    assert.equal(captured?.options.input, "print-token --stdin");
    assert.equal(captured?.options.env, undefined);
    assert.deepEqual(captured?.options.stdio, ["pipe", "pipe", "ignore"]);
  });

  it("resolves Windows command headers via argv transport by default", async () => {
    for (const commandTransport of ["argv", undefined] as const) {
      let captured: { shell: string; args: readonly string[]; options: Record<string, unknown> } | undefined;
      const headers = await resolveStaticOpenAiCompatibleHeaders(
        { "X-Token": "!print-token --argv" },
        {
          platform: "win32",
          getShellConfig: () => ({
            shell: "C:\\Program Files\\Git\\bin\\bash.exe",
            args: ["-c"],
            ...(commandTransport ? { commandTransport } : {}),
          }),
          spawnSync: (shell, args, options) => {
            captured = { shell, args, options };
            return { status: 0, stdout: " argv-value\n" };
          },
        },
      );

      assert.deepEqual(headers, { "X-Token": "argv-value" }, `transport=${String(commandTransport)}`);
      assert.deepEqual(captured?.args, ["-c", "print-token --argv"], `transport=${String(commandTransport)}`);
      assert.equal(captured?.options.env, undefined, `transport=${String(commandTransport)}`);
      assert.equal(captured?.options.input, undefined, `transport=${String(commandTransport)}`);
      assert.deepEqual(captured?.options.stdio, ["ignore", "pipe", "ignore"], `transport=${String(commandTransport)}`);
    }
  });
});
