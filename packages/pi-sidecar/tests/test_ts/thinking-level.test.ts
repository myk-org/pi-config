/**
 * Focused unit & in-process integration tests for configurable `thinking_level`
 * on `POST /sessions` and `reasoning: boolean` on `GET /models` &
 * `POST /models/for-api-key` (#1715).
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  SessionStore,
  THINKING_LEVELS,
  type SavedThinkingLevel,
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

  it("rejects non-string thinking_level values with HTTP 400", async () => {
    const runtime = new InMemoryProviderRuntime({ ready: true });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const bad of [null, 123, true, false, ["high"], { level: "high" }]) {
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
    } finally {
      await store.disposeAll();
    }
  });

  it("rejects unknown thinking_level strings with HTTP 400", async () => {
    const runtime = new InMemoryProviderRuntime({ ready: true });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const bad of ["", "   ", "HIGH", " medium ", "ultra", "none"]) {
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
    } finally {
      await store.disposeAll();
    }
  });

  it("clamps valid thinking_level to 'off' on non-reasoning models without returning 400", async () => {
    const runtime = new InMemoryProviderRuntime({
      ready: true,
      available: [
        { id: "plain-chat", name: "Plain Chat", provider: "google", reasoning: false },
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
          model: "plain-chat",
          system_prompt: "hi",
          thinking_level: "high",
        },
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.thinking_level, "off");
      assert.equal(store.getThinkingLevel(res.json.session_id), "off");
    } finally {
      await store.disposeAll();
    }
  });

  it("clamps unsupported high levels like xhigh and max according to model thinkingLevelMap", async () => {
    const runtime = new InMemoryProviderRuntime({
      ready: true,
      available: [
        {
          id: "capped-reasoner",
          name: "Capped Reasoner",
          provider: "google",
          reasoning: true,
          thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
        },
      ],
    });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const requested of ["xhigh", "max"] as const) {
        const res = await invoke(handler, {
          method: "POST",
          url: "/sessions",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            model: "capped-reasoner",
            system_prompt: "hi",
            thinking_level: requested,
          },
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.thinking_level, "high");
        assert.equal(store.getThinkingLevel(res.json.session_id), "high");
      }
    } finally {
      await store.disposeAll();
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

  it("rejects invalid thinkingLevel passed directly to SessionStore.create with statusCode 400", async () => {
    const runtime = new InMemoryProviderRuntime({ ready: true });
    const store = new SessionStore({ runtime });
    try {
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
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: REASON_MODEL, name: "Live Reasoner" },
            { id: PLAIN_MODEL, name: "Live Plain" },
            { id: "key-only-unlisted-1715", name: "Key Only" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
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
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("passes requested thinking_level to real createAgentSession on a reasoning model", async () => {
    const res = await invoke(handler, {
      method: "POST",
      url: "/sessions",
      headers: { "content-type": "application/json" },
      body: {
        provider: PROVIDER,
        model: REASON_MODEL,
        system_prompt: "think test",
        thinking_level: "medium",
      },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(res.json.thinking_level, "medium");
    assert.equal(store.getThinkingLevel(res.json.session_id), "medium");
    store.delete(res.json.session_id);
  });

  it("clamps xhigh to high on a reasoning model whose thinkingLevelMap stops at high", async () => {
    const res = await invoke(handler, {
      method: "POST",
      url: "/sessions",
      headers: { "content-type": "application/json" },
      body: {
        provider: PROVIDER,
        model: REASON_MODEL,
        system_prompt: "clamp high test",
        thinking_level: "xhigh",
      },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(res.json.thinking_level, "high");
    assert.equal(store.getThinkingLevel(res.json.session_id), "high");
    store.delete(res.json.session_id);
  });

  it("clamps high to off on a non-reasoning model via real createAgentSession", async () => {
    const res = await invoke(handler, {
      method: "POST",
      url: "/sessions",
      headers: { "content-type": "application/json" },
      body: {
        provider: PROVIDER,
        model: PLAIN_MODEL,
        system_prompt: "non-reasoning clamp test",
        thinking_level: "high",
      },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(res.json.thinking_level, "off");
    assert.equal(store.getThinkingLevel(res.json.session_id), "off");
    store.delete(res.json.session_id);
  });
});
