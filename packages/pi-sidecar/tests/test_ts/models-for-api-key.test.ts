import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { startSidecar } from "../../src/index.js";
import {
  PiProviderRuntime,
  SessionStore,
  readTrustedKeyScopedProviders,
  type CreatedRuntimeSession,
} from "../../src/sessions.js";
import { logger } from "../../src/logger.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

const keyA = 'local-"\\/key-a'; // pragma: allowlist secret — synthetic test credential
const keyB = "local-key-b"; // pragma: allowlist secret — synthetic test credential
const variants = (key: string) => [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)];
const noKey = (text: string, key: string) => {
  for (const variant of variants(key)) assert.ok(!text.includes(variant), "credential leaked");
};

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

const writeManifest = (dir: string, providers: Record<string, Record<string, unknown>>): void => {
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers }));
};

const storeRuntimes = new WeakMap<SessionStore, ModelRuntime>();

/** Issue 913 shape: the startup-snapshot dir differs from the runtime catalog dir. */
const splitStore = async (manifestDir: string, runtimeDir: string): Promise<SessionStore> => {
  const runtime = await ModelRuntime.create({ modelsPath: join(runtimeDir, "models.json"), authPath: join(runtimeDir, "auth.json"), refreshOnCreate: false });
  try {
    const store = new SessionStore({ runtime: new PiProviderRuntime({ agentDir: manifestDir, modelRuntime: runtime }) });
    storeRuntimes.set(store, runtime);
    return store;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
};

/** SessionStore over a written models.json; the dir is both runtime catalog and startup trust snapshot. */
const storeForDir = (dir: string) => splitStore(dir, dir);

/** Replace global fetch; the returned closure restores it. */
const stubFetch = (stub: typeof fetch): (() => void) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub;
  return () => { globalThis.fetch = originalFetch; };
};
const respondJson = (make: (input: RequestInfo | URL, init?: RequestInit) => unknown, status = 200): (() => void) =>
  stubFetch((async (input: RequestInfo | URL, init?: RequestInit) =>
    new Response(JSON.stringify(make(input, init)), { status, headers: { "content-type": "application/json" } })) as typeof fetch);
const refuseOutbound = (onCall?: () => void): (() => void) =>
  stubFetch((() => { onCall?.(); throw new Error("unexpected outbound request"); }) as unknown as typeof fetch);

/** Dispose the store, any tracked ModelRuntime, and delete temp fixture dirs. */
const cleanup = async (
  target: SessionStore | { store?: SessionStore; runtime?: ModelRuntime },
  ...dirs: string[]
): Promise<void> => {
  const store = target instanceof SessionStore ? target : target.store;
  const runtime = target instanceof SessionStore
    ? storeRuntimes.get(target)
    : (target.runtime ?? (store ? storeRuntimes.get(store) : undefined));
  try {
    await store?.disposeAll();
  } finally {
    try {
      await runtime?.dispose();
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  }
};

describe("POST /models/for-api-key", { concurrency: false }, () => {
  let upstream: Server;
  let upstreamUrl: string;
  let sidecar: ReturnType<typeof startSidecar>;
  let url: string;
  let originalFetch: typeof fetch;
  let offline: string | undefined;
  let ambient: string | undefined;
  const received: Array<{ path: string; authorization: string; googleKey: string; anthropicKey: string; version: string }> = [];
  let upstreamStatus = 200;
  let upstreamBody: unknown;
  let byKey = false;
  let pageResponse: ((path: string) => unknown) | undefined;

  const request = (body: unknown) => fetch(`${url}/models/for-api-key`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  before(async () => {
    upstream = createServer((req, res) => {
      const authorization = req.headers.authorization ?? "";
      received.push({ path: req.url ?? "", authorization, googleKey: String(req.headers["x-goog-api-key"] ?? ""), anthropicKey: String(req.headers["x-api-key"] ?? ""), version: String(req.headers["anthropic-version"] ?? "") });
      res.writeHead(upstreamStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(pageResponse ? pageResponse(req.url ?? "") : byKey ? { data: [{ id: authorization === `Bearer ${keyA}` ? "only-a" : "only-b" }] } : upstreamBody));
    });
    upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
    originalFetch = globalThis.fetch;
    // Only the external OpenAI model-list API is redirected; the sidecar and SDK remain real.
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      const origin = ["https://api.openai.com", "https://generativelanguage.googleapis.com", "https://api.anthropic.com", "https://openrouter.ai"]
        .find((host) => target.startsWith(`${host}/`));
      if (origin) {
        const redirected = target.replace(origin, upstreamUrl);
        return originalFetch(input instanceof Request ? new Request(redirected, input) : redirected, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    offline = process.env.PI_OFFLINE;
    ambient = process.env.OPENAI_API_KEY;
    process.env.PI_OFFLINE = "1";
    delete process.env.OPENAI_API_KEY;
    const blocker = createServer();
    const port = await listen(blocker);
    await close(blocker);
    url = `http://127.0.0.1:${port}`;
    sidecar = startSidecar({ host: "127.0.0.1", port });
    await sidecar.ready;
  });
  after(async () => {
    await sidecar?.close();
    globalThis.fetch = originalFetch;
    await close(upstream);
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
    if (ambient === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = ambient;
  });

  it("returns key-listed OpenAI IDs without static catalog guesses or invented capabilities", async () => {
    upstreamBody = { data: [
      { id: "key-only-model-839", name: "Key only" },
      { id: "opaque-model-839" },
      { id: "text-embedding-3-small" }, { id: "omni-moderation-latest" },
      { id: "gpt-image-1" }, { id: "dall-e-3" }, { id: "whisper-1" },
      { id: "tts-1" }, { id: "gpt-4o-audio-preview" },
      { id: "gpt-4o-mini" }, { id: "gpt-4o-transcribe" },
    ] };
    const response = await request({ provider: "openai", api_key: keyA });
    assert.equal(response.status, 200, await response.clone().text());
    const { models, modelListingSupported } = await response.json() as { models: Array<Record<string, unknown>>; modelListingSupported: boolean };
    assert.equal(modelListingSupported, true);
    assert.deepEqual(models.map((model) => model.id), ["key-only-model-839", "opaque-model-839", "gpt-4o-mini"]);
    assert.deepEqual(models.map((model) => model.provider), ["openai", "openai", "openai"]);
    assert.equal(models[0].name, "Key only");
    assert.equal(models[0].capabilities, undefined);
    assert.equal(models[1].capabilities, undefined);
    assert.equal(received.at(-1)?.authorization, `Bearer ${keyA}`);
    noKey(JSON.stringify(models), keyA);
  });

  it("collects every Anthropic page without leaking the credential into pagination URLs", async () => {
    const paths: string[] = [];
    pageResponse = (path) => {
      paths.push(path);
      return path === "/v1/models"
        ? { data: [{ id: "claude-page-one", display_name: "Page one" }], has_more: true, last_id: "claude-page-one" }
        : { data: [{ id: "claude-page-two", display_name: "Page two" }], has_more: false };
    };
    try {
      const response = await request({ provider: "anthropic", api_key: keyA });
      assert.equal(response.status, 200, await response.clone().text());
      const models = (await response.json()).models as Array<{ id: string; name: string }>;
      assert.deepEqual(models.map((model) => model.id), ["claude-page-one", "claude-page-two"]);
      assert.deepEqual(models.map((model) => model.name), ["Page one", "Page two"], "display_name maps to name");
      assert.deepEqual(paths, ["/v1/models", "/v1/models?after_id=claude-page-one"]);
      assert.ok(received.slice(-2).every((entry) => entry.anthropicKey === keyA));
      assert.equal(received.at(-1)?.version, "2023-06-01");
      assert.equal(received.at(-1)?.authorization, "");
      paths.forEach((path) => noKey(path, keyA));
    } finally { pageResponse = undefined; }
  });

  it("rejects deeply encoded credentials in providerId, model fields, and pagination tokens", async () => {
    const nested = Array.from({ length: 8 }, (_, i) => i).reduce((value) => encodeURIComponent(value), keyA);

    const badProvider = await request({ provider: nested, api_key: keyA });
    assert.equal(badProvider.status, 400, await badProvider.clone().text());
    noKey(await badProvider.text(), keyA);

    upstreamBody = { data: [{ id: "safe-model" }, { id: `echo-${nested}` }, { id: "echo-name", name: nested }] };
    const filtered = await request({ provider: "openai", api_key: keyA });
    assert.equal(filtered.status, 200, await filtered.clone().text());
    assert.deepEqual((await filtered.json()).models.map((m: { id: string }) => m.id), ["safe-model"]);

    const overBoundToken = Array.from({ length: 34 }, (_, i) => i).reduce((value) => encodeURIComponent(value), "%41");
    for (const badToken of [nested, overBoundToken, "%".repeat(200)]) {
      pageResponse = () => ({ models: [], nextPageToken: badToken });
      const before = received.length;
      try {
        const response = await request({ provider: "google", api_key: keyA });
        assert.equal(response.status, 502, await response.clone().text());
        assert.equal(received.length, before + 1);
        noKey(await response.text(), keyA);
      } finally { pageResponse = undefined; }
    }
  });

  it("isolates concurrent credentials without changing GET /models or creating sessions", async () => {
    const baseline = await (await fetch(`${url}/models`)).json();
    const healthBefore = await (await fetch(`${url}/health`)).json() as { sessions: number };
    byKey = true;
    const [a, b] = await Promise.all([
      request({ provider: "openai", api_key: keyA }),
      request({ provider: "openai", api_key: keyB }),
    ]);
    assert.equal(a.status, 200, await a.clone().text());
    assert.equal(b.status, 200, await b.clone().text());
    const resultA = await a.json();
    const resultB = await b.json();
    assert.equal(resultA.modelListingSupported, true);
    assert.equal(resultB.modelListingSupported, true);
    assert.deepEqual(resultA.models.map((model: { id: string }) => model.id), ["only-a"]);
    assert.deepEqual(resultB.models.map((model: { id: string }) => model.id), ["only-b"]);
    assert.deepEqual(received.slice(-2).map((entry) => entry.authorization).sort(), [`Bearer ${keyA}`, `Bearer ${keyB}`].sort());
    byKey = false;
    assert.deepEqual(await (await fetch(`${url}/models`)).json(), baseline);
    assert.equal((await (await fetch(`${url}/health`)).json() as { sessions: number }).sessions, healthBefore.sessions);
  });

  for (const [name, api_key] of [["missing", undefined], ["empty", ""], ["numeric", 42], ["oversized", "x".repeat(1025)]] as const) {
    it(`rejects ${name} keys without contacting the provider`, async () => {
      const count = received.length;
      const response = await request({ provider: "openai", api_key });
      assert.equal(response.status, 400, await response.clone().text());
      assert.equal(received.length, count);
      noKey(await response.text(), keyA);
    });
  }

  it("does not expose credential variants in malicious upstream fields, responses, or logs", async () => {
    const captured: string[] = [];
    const original = { debug: logger.debug, info: logger.info, warn: logger.warn, error: logger.error, log: logger.log };
    for (const level of Object.keys(original) as Array<keyof typeof original>) {
      (logger[level] as (...args: unknown[]) => void) = (...args: unknown[]) => { captured.push(JSON.stringify(args)); };
    }
    try {
      upstreamBody = { data: [{ id: `model-${keyA}`, name: encodeURIComponent(keyA), description: JSON.stringify(keyA) }] };
      const response = await request({ provider: "openai", api_key: keyA });
      noKey(await response.text(), keyA);
      upstreamStatus = 401;
      upstreamBody = { error: `invalid ${keyA} ${encodeURIComponent(keyA)} ${JSON.stringify(keyA).slice(1, -1)}` };
      const error = await request({ provider: "openai", api_key: keyA });
      noKey(await error.text(), keyA);
      noKey(captured.join("\n"), keyA);
    } finally {
      upstreamStatus = 200;
      Object.assign(logger, original);
    }
  });
});

describe("SessionStore key-scoped OpenAI-compatible discovery", { concurrency: false }, () => {
  it("never fetches a custom provider's private-network model URL", async () => {
    const dir = makeTempDir("sidecar-839-ssrf-");
    writeManifest(dir, { unsafe839: {
      baseUrl: "http://169.254.169.254/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      models: [{ id: "static-only", name: "Static only" }],
    } });
    const store = await storeForDir(dir);
    let outbound = 0;
    const restore = refuseOutbound(() => { outbound++; });
    try {
      assert.equal((await store.getProviderStatus("unsafe839")).supportsSessionApiKey, true);
      try {
        const result = await store.getModelsForApiKey("unsafe839", keyA);
        assert.deepEqual(result, { models: [], modelListingSupported: false });
      } catch (error) {
        assert.equal((error as { statusCode?: number }).statusCode, 400);
      }
      assert.equal(outbound, 0);
    } finally {
      restore();
      await cleanup(store, dir);
    }
  });

  /**
   * Relaxing the API-uniformity gate must not relax host trust: a models.json
   * `baseUrl` override repoints the builtin somewhere else, so the canonical
   * branch no longer applies and the key must never leave the process.
   */
  it("refuses to list for a builtin whose baseUrl is overridden away from canonical", async () => {
    const dir = makeTempDir("sidecar-892-redirect-");
    writeManifest(dir, { openrouter: { baseUrl: "https://redirected.example/v1" } });
    const store = await storeForDir(dir);
    const passthrough = globalThis.fetch;
    let outbound = 0;
    const restore = stubFetch(((input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("http")) outbound++;
      return passthrough(input, init);
    }) as typeof fetch);
    try {
      const result = await store.getModelsForApiKey("openrouter", keyA).catch((error: any) => error);
      assert.equal(result.modelListingSupported, false, "a redirected base must not be listed against");
      assert.deepEqual(result.models, []);
      assert.equal(outbound, 0, "no credential may reach a user-supplied endpoint");
    } finally {
      restore();
      await cleanup(store, dir);
    }
  });

  it("marks a key-discovered model as unknown-priced on the stored session", async () => {
    const dir = makeTempDir("sidecar-839-zeroprice-");
    const runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    let createdStore: SessionStore | undefined;
    let restore: (() => void) | undefined;
    try {
      const piRuntime = new PiProviderRuntime({ modelRuntime: runtime });
      let created: CreatedRuntimeSession | undefined;
      const origCreate = piRuntime.createSession.bind(piRuntime);
      piRuntime.createSession = async (input) => {
        created = await origCreate(input);
        return created;
      };
      const store = new SessionStore({ runtime: piRuntime });
      createdStore = store;
      restore = respondJson(() => ({ models: [
        { name: "models/gemini-zeroprice-839", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 4096, outputTokenLimit: 1024 },
      ] }));
      const id = await store.create({ provider: "google", model: "gemini-zeroprice-839", systemPrompt: "hi", cwd: dir, agentDir: dir, tools: [], apiKey: keyA });
      assert.equal(created?.pricingKnown, false, "a key-discovered model has no catalog price, so pricing is unknown");
      store.delete(id);
    } finally { restore?.(); await cleanup({ store: createdStore, runtime }, dir); }
  });
});

/**
 * trustKeyScopedListing (issue 912): opt-in, per-provider flag in the agent-dir
 * models.json. The flag is a startup snapshot read by the SessionStore
 * constructor — the only source the key-scoped listing trust gate accepts.
 */
describe("trustKeyScopedListing manifest flag", { concurrency: false }, () => {
  it("rejects a flagged provider baseUrl with userinfo, query, or fragment", async () => {
    for (const [name, baseUrl] of [
      ["userinfo", "https://user:secret@hygiene.example.test/v1"], // pragma: allowlist secret — synthetic URL, never fetched
      ["query", "https://hygiene.example.test/v1?x=1"],
      ["hash", "https://hygiene.example.test/v1#frag"],
    ] as const) {
      const dir = makeTempDir(`sidecar-912-hygiene-${name}-`);
      writeManifest(dir, { hygiene912: { baseUrl,
        api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
        trustKeyScopedListing: true, models: [{ id: "static-only", name: "Static" }] } });
      const store = await storeForDir(dir);
      let outbound = 0;
      const restore = refuseOutbound(() => { outbound++; });
      try {
        assert.equal((await store.getProviderStatus("hygiene912")).supportsSessionApiKey, true);
        assert.deepEqual(await store.getModelsForApiKey("hygiene912", keyA), { models: [], modelListingSupported: false });
        assert.equal(outbound, 0, `the credential must never reach a URL failing ${name} hygiene checks`);
      } finally {
        restore();
        await cleanup(store, dir);
      }
    }
  });

  it("unions the live listing with manifest-only models for a flagged provider", async () => {
    const dir = makeTempDir("sidecar-912-union-");
    writeManifest(dir, {
      union912: { baseUrl: "https://union.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
        trustKeyScopedListing: true, models: [
          { id: "manifest-only-912", name: "Manifest Only", contextWindow: 8192, maxTokens: 4096 },
        ] },
    });
    const store = await storeForDir(dir);
    const restore = respondJson(() => ({ data: [{ id: "live-only-912", name: "Live Only" }] }));
    try {
      const result = await store.getModelsForApiKey("union912", keyA);
      assert.equal(result.modelListingSupported, true);
      assert.deepEqual(result.models.map((model) => model.id), ["live-only-912", "manifest-only-912"],
        "live listing first, then manifest-only models appended");
      const manifestEntry = result.models.find((model) => model.id === "manifest-only-912")!;
      assert.equal(manifestEntry.provider, "union912");
      assert.equal(manifestEntry.name, "Manifest Only");
      assert.equal(manifestEntry.source, "manifest", "manifest-only entries are admin-declared, not verified for this key");
      assert.deepEqual(manifestEntry.capabilities, { inputTokenLimit: 8192, outputTokenLimit: 4096 },
        "manifest metadata uses the same capability schema as live entries");
      const liveEntry = result.models.find((model) => model.id === "live-only-912")!;
      assert.equal(liveEntry.name, "Live Only");
      assert.equal(liveEntry.source, "listing", "live-listed entries are verified for this key");
      noKey(JSON.stringify(result), keyA);
    } finally {
      restore();
      await cleanup(store, dir);
    }
  });

  it("pins trust to the startup snapshot baseUrl, refusing a later runtime URL change", async () => {
    // The flag was granted for the manifest's baseUrl at construction time; the
    // lazily loaded runtime provider carries a repointed URL (models.json edited
    // after SessionStore construction). The old flag must not send the user's
    // key to the new host.
    const manifestDir = makeTempDir("sidecar-913-pin-manifest-");
    const runtimeDir = makeTempDir("sidecar-913-pin-runtime-");
    writeManifest(manifestDir, { pinned913: {
      baseUrl: "https://snapshot.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      trustKeyScopedListing: true, models: [{ id: "static-only", name: "Static" }] } });
    writeManifest(runtimeDir, { pinned913: {
      baseUrl: "https://repointed.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      models: [{ id: "static-only", name: "Static" }] } });
    const store = await splitStore(manifestDir, runtimeDir);
    let outbound = 0;
    const restore = refuseOutbound(() => { outbound++; });
    try {
      assert.equal((await store.getProviderStatus("pinned913")).supportsSessionApiKey, true);
      assert.deepEqual(await store.getModelsForApiKey("pinned913", keyA), { models: [], modelListingSupported: false },
        "a flagged provider whose runtime baseUrl differs from the snapshotted one stays refused");
      assert.equal(outbound, 0, "the user key must never reach the repointed host");
    } finally {
      restore();
      await cleanup(store, manifestDir, runtimeDir);
    }
  });

  it("redacts credential-bearing parts from the trust-mismatch warning's pinned URL", async () => {
    // The snapshot keeps the full normalized manifest URL (userinfo retained);
    // the mismatch warn must log only the origin, never credential or path.
    const manifestDir = makeTempDir("sidecar-913-redact-manifest-");
    const runtimeDir = makeTempDir("sidecar-913-redact-runtime-");
    writeManifest(manifestDir, { redact913: {
      baseUrl: "https://user:snapshot-secret@snapshot.example.test/v1", // pragma: allowlist secret — synthetic URL, never fetched
      api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      trustKeyScopedListing: true, models: [{ id: "static-only", name: "Static" }] } });
    writeManifest(runtimeDir, { redact913: {
      baseUrl: "https://repointed.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      models: [{ id: "static-only", name: "Static" }] } });
    const store = await splitStore(manifestDir, runtimeDir);
    const restore = refuseOutbound();
    const warn = logger.warn;
    const warnings: string[] = [];
    logger.warn = (...args) => { warnings.push(JSON.stringify(args)); };
    try {
      assert.deepEqual(await store.getModelsForApiKey("redact913", keyA), { models: [], modelListingSupported: false });
      const mismatch = warnings.find((line) => line.includes("no longer matches its startup trust snapshot"));
      assert.ok(mismatch, "the mismatch warning must fire for a repointed runtime URL");
      assert.ok(mismatch.includes("https://snapshot.example.test"), "the sanitized origin is logged");
      assert.ok(!mismatch.includes("snapshot-secret"), "the credential part must never reach the log");
      assert.ok(!mismatch.includes("/v1"), "path segments are not logged (they can carry credentials)");
      noKey(warnings.join("\n"), keyA);
    } finally {
      logger.warn = warn;
      restore();
      await cleanup(store, manifestDir, runtimeDir);
    }
  });

  // Issue 1133: models.json is JSONC — pi's ModelConfig.load parses it with
  // stripJsonComments+stripBom, so the trust-map reader must not use a bare JSON.parse.
  it("reads trustKeyScopedListing from a commented models.json", () => {
    const dir = makeTempDir("sidecar-1133-jsonc-");
    writeFileSync(join(dir, "models.json"), [
      "{",
      "  // line comment before providers",
      "  \"providers\": {",
      "    /* block comment before a flagged provider */",
      "    \"gw1133\": {",
      "      \"baseUrl\": \"https://gw1133.example.test/v1\", // trailing line comment",
      "      \"api\": \"openai-completions\",",
      "      \"apiKey\": \"unused-ambient\",", // pragma: allowlist secret — synthetic config
      "      \"trustKeyScopedListing\": true,",
      "      \"models\": [{ \"id\": \"static-1133\", \"name\": \"Static\" }],",
      "    },",
      "  },",
      "}",
    ].join("\n"));
    try {
      const trusted = readTrustedKeyScopedProviders(dir);
      assert.deepEqual([...trusted.keys()], ["gw1133"], "a commented manifest keeps its trust map");
      assert.deepEqual(trusted.get("gw1133"), {
        baseUrl: "https://gw1133.example.test/v1",
        models: [{ id: "static-1133", name: "Static" }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed with a warn on a genuinely malformed models.json", () => {
    const dir = makeTempDir("sidecar-1133-broken-");
    const modelsPath = join(dir, "models.json");
    writeFileSync(modelsPath, `{ "providers": { "gw1133broken": { "trustKeyScopedListing": true, }`);
    const warn = logger.warn;
    const warnings: string[] = [];
    logger.warn = (...args) => { warnings.push(args.map((arg) => String(arg)).join(" ")); };
    try {
      assert.deepEqual([...readTrustedKeyScopedProviders(dir)], [], "a malformed manifest grants no trust");
      const failure = warnings.find((line) => line.includes("Failed to read/parse models.json"));
      assert.ok(failure, "the failure is logged at warn");
      assert.ok(failure.includes(modelsPath), "the warn names the file");
      assert.ok(/error=.+/.test(failure), "the warn names the reason");
    } finally {
      logger.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never leaks another provider's manifest models into a listing", async () => {
    const dir = makeTempDir("sidecar-912-cross-");
    writeManifest(dir, {
      crossA912: { baseUrl: "https://cross-a.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
        trustKeyScopedListing: true, models: [{ id: "a-manifest-only-912", name: "A Manifest" }] },
      crossB912: { baseUrl: "https://cross-b.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
        trustKeyScopedListing: true, models: [{ id: "b-manifest-only-912", name: "B Manifest" }] },
    });
    const store = await storeForDir(dir);
    const fetched: string[] = [];
    const restore = respondJson((input: RequestInfo | URL) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return { data: [{ id: "a-live-912" }] };
    });
    try {
      const result = await store.getModelsForApiKey("crossA912", keyA);
      assert.equal(result.modelListingSupported, true);
      assert.deepEqual(result.models.map((model) => model.id), ["a-live-912", "a-manifest-only-912"],
        "only the requested provider's live listing and manifest models are returned");
      assert.deepEqual(fetched, ["https://cross-a.example.test/v1/models"]);
      noKey(JSON.stringify(result), keyA);
    } finally {
      restore();
      await cleanup(store, dir);
    }
  });

  it("ignores a trustKeyScopedListing flag supplied in the request body", async () => {
    const dir = makeTempDir("sidecar-912-body-");
    writeManifest(dir, { plain912: { baseUrl: "https://plain.example.test/v1", api: "openai-completions", apiKey: "unused-ambient", // pragma: allowlist secret — synthetic config
      models: [{ id: "static-only", name: "Static" }] } });
    const offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    const blocker = createServer();
    const port = await listen(blocker);
    await close(blocker);
    const sidecar = startSidecar({ host: "127.0.0.1", port, agentDir: dir });
    try {
      await sidecar.ready;
      const status = await (await fetch(`http://127.0.0.1:${port}/models/plain912/status`)).json() as { supportsSessionApiKey: boolean };
      assert.equal(status.supportsSessionApiKey, true, "fixture provider must be key-capable for the refusal path to be reachable");
      const response = await fetch(`http://127.0.0.1:${port}/models/for-api-key`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "plain912", api_key: keyA, trustKeyScopedListing: true }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      noKey(await response.clone().text(), keyA);
      assert.deepEqual(await response.json(), { models: [], modelListingSupported: false },
        "a flag from request input must never grant listing trust");
    } finally {
      await sidecar.close();
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
