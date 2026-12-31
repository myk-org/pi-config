import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { type ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import installOpenAiCompatibleDiscovery from "../../../extensions/openai-compatible-discovery/index.js";
import {
  findEligibleOpenAiCompatibleProviderConfigsResult,
  materializeOpenAiCompatibleModels,
  redactOpenAiCompatibleDiagnostic,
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
});

describe("OpenAI-compatible discovery helpers", () => {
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

  it("redacts sensitive diagnostics", () => {
    const diagnostic = redactOpenAiCompatibleDiagnostic(
      "GET https://user:pass@gateway.example/v1/models?key=query-secret failed with Bearer fake-key and fake-route", // pragma: allowlist secret
      { apiKey: "fake-key", headers: { "X-Route": "fake-route" } }, // pragma: allowlist secret
    );
    for (const secret of ["user", "pass", "query-secret", "fake-key", "fake-route"])
      assert.equal(diagnostic.includes(secret), false);
  });
});
