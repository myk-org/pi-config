/**
 * Unit tests for the unified opt-in decision-model client, settings schema &
 * validation, pre-egress redaction, Google Decisions REST adapter, Pi 1.10
 * modelRegistry.classify() delegation, timeout/error fallbacks, usage
 * recording, and runtime counters (issue #1857).
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import {
  classifyDecision,
  createDecisionModelStatsStore,
  GOOGLE_DECISIONS_ENDPOINT,
  redactDecisionQuestions,
  redactDecisionState,
  registerDecisionModelRuntime,
  resetDecisionModelStats,
  resolveGoogleDecisionApiKey,
  type DecisionCallContext,
  type DecisionQuestion,
  type PiAppendUsageLike,
} from "../../../extensions/shared/decision-model.ts";
import { appendSessionUsage } from "../../../extensions/orchestrator/usage-recording.ts";

function makeTempDir(prefix = "decision-model-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeClassifierModel(provider: string, id: string): ClassifierModel<ClassifierApi> {
  return {
    type: "classifier",
    id,
    name: id,
    api: "typesafe-system-one",
    provider,
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
  };
}

function makeFakePi(): {
  pi: PiAppendUsageLike;
  appended: Array<Record<string, unknown>>;
  events: Array<{ event: string; data: unknown }>;
} {
  const appended: Array<Record<string, unknown>> = [];
  const events: Array<{ event: string; data: unknown }> = [];
  return {
    pi: {
      appendUsage(record) {
        appended.push(record as unknown as Record<string, unknown>);
      },
      events: {
        emit(event, data) {
          events.push({ event, data });
        },
      },
    },
    appended,
    events,
  };
}

const BOOL_Q: DecisionQuestion = {
  type: "bool",
  instructions: "ok?",
  criteria: { true: "y", false: "n" },
};

describe("decision-model Google REST adapter (#1857)", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = makeTempDir("decision-model-google-");
    resetDecisionModelStats();
  });

  afterEach(() => {
    registerDecisionModelRuntime({ getSetting: null, appendSessionUsage: null });
    resetDecisionModelStats();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("handles bool (noul), choice, and score questions over POST /v1beta/decisions with x-goog-api-key header only", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;
    const fakePi = makeFakePi();

    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          answers: {
            is_risky: { type: "noul", noul: 0.997, confidence: 0.99 },
            category: {
              type: "choice",
              choice: "destructive",
              probabilities: { safe: 0.01, destructive: 0.99 },
              confidence: 0.99,
            },
            severity: {
              type: "score",
              score: 1.85,
              confidence: 0.92,
              probabilities: { "0": 0.01, "1": 0.13, "2": 0.86 },
              legend: { "0": "low", "1": "medium", "2": "critical" },
            },
          },
          usage: {
            total_input_tokens: 1000,
            total_output_tokens: 0,
            total_tokens: 1000,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const ctx: DecisionCallContext = {
      cwd: tmpRoot,
      modelRegistry: {
        getModelsOfType(type) {
          assert.equal(type, "classifier");
          return [makeFakeClassifierModel("openrouter", "google/gemini-decision-2")];
        },
        async getApiKeyForProvider(provider) {
          assert.equal(provider, "google");
          return "AIza" + "SyTestGoogleKeyFromRegistry123456";
        },
      },
      pi: fakePi.pi,
    };

    const questions: Record<string, DecisionQuestion> = {
      is_risky: {
        type: "bool",
        instructions: "Is this command destructive?",
        criteria: { true: "Deletes data irreversibly", false: "Read-only or safe" },
      },
      category: {
        type: "choice",
        instructions: "Classify risk category",
        criteria: { safe: "Benign command", destructive: "Destructive command" },
      },
      severity: {
        type: "score",
        instructions: "Rate severity",
        criteria: ["low", "medium", "critical"],
      },
    };

    const stats = createDecisionModelStatsStore();
    const res = await classifyDecision(
      ctx,
      { state: { command: "rm -rf /tmp/demo" }, questions },
      {
        config: {
          enabled: true,
          provider: "google",
          modelId: "google/gemini-decision-2",
          timeoutMs: 2500,
        },
        fetchImpl: fakeFetch,
        recordUsage: appendSessionUsage,
        note: "bash-policy",
        isFlagged: (answers) => answers.is_risky?.type === "bool" && answers.is_risky.probability > 0.8,
        stats,
      },
    );

    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(capturedUrl, GOOGLE_DECISIONS_ENDPOINT);
    assert.equal(capturedUrl.includes("key="), false, "API key must NEVER be in query params");
    assert.equal(capturedHeaders["x-goog-api-key"], "AIza" + "SyTestGoogleKeyFromRegistry123456");
    assert.equal(capturedBody.model, "gemini-decision-2");
    assert.equal(typeof capturedBody.input, "string");
    assert.equal(capturedBody.questions.is_risky.type, "noul");
    assert.deepEqual(capturedBody.questions.is_risky.criteria, {
      true_description: "Deletes data irreversibly",
      false_description: "Read-only or safe",
    });
    assert.deepEqual(capturedBody.questions.severity.criteria, ["low", "medium", "critical"]);

    assert.deepEqual(res.answers.is_risky, { type: "bool", probability: 0.997, confidence: 0.99 });
    assert.equal(res.answers.category.type, "choice");
    if (res.answers.category.type === "choice") {
      assert.equal(res.answers.category.choice, "destructive");
    }
    assert.equal(res.answers.severity.type, "score");
    if (res.answers.severity.type === "score") {
      assert.equal(res.answers.severity.score, 1.85);
    }

    // Usage recorded via extensions/orchestrator/usage-recording.ts ($0.10/1M * 1000 = $0.0001)
    assert.equal(res.usage?.input, 1000);
    assert.equal(res.usage?.output, 0);
    assert.equal(res.usage?.cost.input, 0.0001);
    assert.equal(res.usage?.cost.output, 0);
    assert.equal(res.usage?.cost.total, 0.0001);
    assert.equal(fakePi.appended.length, 1);
    assert.equal(fakePi.appended[0].kind, "decision");
    assert.equal(fakePi.appended[0].provider, "google");
    assert.equal(fakePi.appended[0].model, "gemini-decision-2");
    assert.equal(fakePi.appended[0].note, "bash-policy");
    assert.ok(fakePi.events.some((e) => e.event === "pidash:usage-recorded"));
    assert.ok(fakePi.events.some((e) => e.event === "pidash:decision-model-stats"));

    const snap = stats.snapshot();
    assert.equal(snap.calls, 1);
    assert.equal(snap.flagged, 1);
    assert.equal(snap.fallbacks, 0);
    assert.equal(snap.totalInputTokens, 1000);
    assert.equal(snap.costUsd, 0.0001);
    assert.equal(snap.lastError, null);
  });

  it("resolves Google key from auth.json or GEMINI_API_KEY fallback and strips accidental query key", async () => {
    const authJson = path.join(tmpRoot, "auth.json");
    fs.writeFileSync(authJson, JSON.stringify({ google: { type: "api_key", key: "from-auth-json-key" } }), "utf8");
    assert.equal(await resolveGoogleDecisionApiKey(null, { authJsonPath: authJson, env: {} }), "from-auth-json-key");

    const missingAuthJson = path.join(tmpRoot, "nonexistent-auth.json");
    assert.equal(
      await resolveGoogleDecisionApiKey(null, {
        authJsonPath: missingAuthJson,
        env: { GEMINI_API_KEY: "from-env-key" }, // pragma: allowlist secret
      }),
      "from-env-key",
    );

    let seenUrl = "";
    const res = await classifyDecision(
      { cwd: tmpRoot },
      {
        state: "hello",
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 2500 },
        env: { GEMINI_API_KEY: "env-secret-key" }, // pragma: allowlist secret
        authJsonPath: missingAuthJson,
        googleEndpoint: "https://generativelanguage.googleapis.com/v1beta/decisions?key=leaked",
        fetchImpl: (async (url: RequestInfo | URL) => {
          seenUrl = String(url);
          return new Response(
            JSON.stringify({ answers: { q: { type: "noul", noul: 0.004 } } }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
    );
    assert.equal(res.ok, true);
    assert.equal(seenUrl, GOOGLE_DECISIONS_ENDPOINT);
  });
});

describe("decision-model Pi 1.10 modelRegistry.classify() delegation (#1857)", () => {
  it("tries the usable models of the fallback chain within one timeout (#2107)", async () => {
    const models = ["first/clf", "second/clf"].map((spec) => {
      const [provider, id] = spec.split("/");
      return { type: "classifier", provider, id, cost: { input: 0, output: 0 } } as any;
    });
    const used: string[] = [];
    let clock = 0;
    let firstCallMs = 100;
    const call = () =>
      classifyDecision(
        {
          cwd: os.tmpdir(),
          modelRegistry: {
            getModelOfType: (_t, provider, id) => models.find((m) => m.provider === provider && m.id === id),
            classify: async (m) => {
              used.push(m.provider);
              if (m.provider === "first") {
                clock += firstCallMs;
                throw new Error("503 overloaded");
              }
              return { stopReason: "stop", answers: { q: { type: "bool", probability: 0.9 } } } as any;
            },
          },
        },
        { state: { x: 1 }, questions: { q: BOOL_Q } },
        {
          config: { enabled: true, provider: "first", modelId: "clf", timeoutMs: 1000 },
          stats: createDecisionModelStatsStore(),
          now: () => clock,
        },
      );
    try {
      registerDecisionModelRuntime({ getFallbackModels: () => ["chat/model", "first/clf", "second/clf"] });
      const res = await call();
      assert.equal(res.ok, true);
      assert.equal(res.provider, "second");
      assert.equal(res.latencyMs, 100);
      assert.deepEqual(used, ["first", "second"], "the chat model is left out");

      used.length = 0;
      firstCallMs = 900;
      const late = await call();
      assert.equal(late.ok, false, "no time left: the caller uses its static rules");
      assert.deepEqual(used, ["first"]);
    } finally {
      registerDecisionModelRuntime({ getFallbackModels: null });
    }
  });
});

describe("decision-model mandatory pre-egress secret redaction (#1857)", () => {
  it("redacts API keys, auth headers, cookies, JSON secret fields, env literals, and question secrets before egress", async () => {
    const envSecret = "super_live_secret_value_9876543210"; // pragma: allowlist secret
    const ghToken = "ghp_" + "1234567890abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const env = { MY_CUSTOM_SECRET_TOKEN: envSecret };

    const { text, object } = redactDecisionState(
      {
        cmd: `curl -H "Authorization: Bearer ${ghToken}" -H "Cookie: sid=topsecretcookie123" https://api.example.com`,
        api_key: "non-prefixed-raw-api-key-9999", // pragma: allowlist secret
        nested: { leaked: `token is ${envSecret}` },
      },
      env,
    );

    assert.equal(text.includes(ghToken), false, "GitHub token must be redacted");
    assert.equal(text.includes("topsecretcookie123"), false, "Cookie value must be redacted");
    assert.equal(text.includes("non-prefixed-raw-api-key-9999"), false, "JSON api_key field must be redacted");
    assert.equal(text.includes(envSecret), false, "Active env secret literal must be redacted");
    assert.equal(JSON.stringify(object).includes(envSecret), false);

    const redactedQ = redactDecisionQuestions(
      {
        q: {
          type: "bool",
          instructions: `Check whether ${ghToken} is leaked`,
          criteria: { true: `Contains ${envSecret}`, false: "Clean" },
        },
      },
      env,
    );
    assert.equal(redactedQ.q.instructions.includes(ghToken), false);
    if (redactedQ.q.type === "bool") {
      assert.equal(redactedQ.q.criteria.true.includes(envSecret), false);
    }

    // Verify end-to-end on Google REST fetch body
    let outboundPayload = "";
    const res = await classifyDecision(
      { cwd: os.tmpdir() },
      {
        state: { header: `X-Api-Key: ${ghToken}`, secret: envSecret },
        questions: { q: { type: "bool", instructions: "Leaked?", criteria: { true: "y", false: "n" } } },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 2500 },
        env: { ...env, GEMINI_API_KEY: "AIza" + "SyFakeKeyForTestHeaderOnly12345" }, // pragma: allowlist secret
        authJsonPath: path.join(os.tmpdir(), "no-such-auth-file.json"),
        fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          outboundPayload = String(init?.body ?? "");
          return new Response(JSON.stringify({ answers: { q: { type: "noul", noul: 0.5 } } }), { status: 200 });
        }) as typeof fetch,
      },
    );
    assert.equal(res.ok, true);
    assert.equal(outboundPayload.includes(ghToken), false);
    assert.equal(outboundPayload.includes(envSecret), false);
    assert.equal(outboundPayload.includes("AIza" + "SyFakeKeyForTestHeaderOnly12345"), false);

    // Question IDs and choice keys containing secrets are redacted in redactDecisionQuestions
    // and rejected before egress in classifyDecision (Qodo HIGH finding).
    const redactedKeyQ = redactDecisionQuestions(
      {
        [`q-${ghToken}`]: {
          type: "choice",
          instructions: "Pick one",
          criteria: {
            [`opt_${envSecret}`]: "secret option",
            safe: "safe option",
          },
        },
      },
      env,
    );
    assert.equal(JSON.stringify(redactedKeyQ).includes(ghToken), false);
    assert.equal(JSON.stringify(redactedKeyQ).includes(envSecret), false);

    let egressAttempted = false;
    const keySecretBlocked = await classifyDecision(
      { cwd: os.tmpdir() },
      {
        state: { ok: true },
        questions: {
          [`q-${ghToken}`]: {
            type: "bool",
            instructions: "Check?",
            criteria: { true: "yes", false: "no" },
          },
        },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 },
        env: { ...env, GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
        fetchImpl: (async () => {
          egressAttempted = true;
          throw new Error("must not send request with secret in question key");
        }) as typeof fetch,
      },
    );
    assert.equal(egressAttempted, false);
    assert.equal(keySecretBlocked.ok, false);
    if (!keySecretBlocked.ok) assert.equal(keySecretBlocked.fallbackReason, "invalid_request");

    const choiceKeySecretBlocked = await classifyDecision(
      { cwd: os.tmpdir() },
      {
        state: { ok: true },
        questions: {
          pick: {
            type: "choice",
            instructions: "Pick?",
            criteria: { [`k_${envSecret}`]: "a", other: "b" },
          },
        },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 },
        env: { ...env, GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
        fetchImpl: (async () => {
          egressAttempted = true;
          throw new Error("must not send request with secret in choice key");
        }) as typeof fetch,
      },
    );
    assert.equal(egressAttempted, false);
    assert.equal(choiceKeySecretBlocked.ok, false);
    if (!choiceKeySecretBlocked.ok) assert.equal(choiceKeySecretBlocked.fallbackReason, "invalid_request");
  });

  it("fails closed before egress on underscore-prefixed and >16-underscore secret keys (#1857 E2E T03)", async () => {
    const openaiKey = "sk-proj-" + "1234567890abcdefghijklmnop"; // pragma: allowlist secret
    const ghToken = "ghp_" + "1234567890abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const manyUnderscorePrefix = "seg_".repeat(20);
    let egressAttempted = false;

    for (const [label, questions] of [
      [
        "underscore-prefixed OpenAI key in question ID",
        {
          [`q_${openaiKey}`]: {
            type: "bool" as const,
            instructions: "Check?",
            criteria: { true: "yes", false: "no" },
          },
        },
      ],
      [
        "underscore-prefixed OpenAI key in choice key",
        {
          classify: {
            type: "choice" as const,
            instructions: "Pick?",
            criteria: { [`opt_${openaiKey}`]: "a", safe: "b" },
          },
        },
      ],
      [
        "long >16-underscore prefix before GitHub token in question ID",
        {
          [`${manyUnderscorePrefix}${ghToken}_v2`]: {
            type: "bool" as const,
            instructions: "Check?",
            criteria: { true: "yes", false: "no" },
          },
        },
      ],
      [
        "long >16-underscore prefix before GitHub token in choice key",
        {
          classify: {
            type: "choice" as const,
            instructions: "Pick?",
            criteria: { [`${manyUnderscorePrefix}${ghToken}`]: "a", safe: "b" },
          },
        },
      ],
    ] as const) {
      const blocked = await classifyDecision(
        { cwd: os.tmpdir() },
        { state: { ok: true }, questions },
        {
          config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 },
          env: { GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
          fetchImpl: (async () => {
            egressAttempted = true;
            throw new Error(`must not send request for ${label}`);
          }) as typeof fetch,
        },
      );
      assert.equal(egressAttempted, false, `expected zero egress for ${label}`);
      assert.equal(blocked.ok, false, `expected fail-closed for ${label}`);
      if (!blocked.ok) assert.equal(blocked.fallbackReason, "invalid_request", `expected invalid_request for ${label}`);
    }
  });
});

describe("decision-model timeout, HTTP, auth, and malformed fallback guarantees (#1857)", () => {
  it("returns disabled cleanly with zero network calls and zero stat increments when disabled", async () => {
    let called = false;
    const stats = createDecisionModelStatsStore();
    const res = await classifyDecision(
      { cwd: os.tmpdir() },
      {
        state: { cmd: "ls" },
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: false, provider: "google", modelId: "gemini-decision-2" },
        fetchImpl: (async () => {
          called = true;
          throw new Error("must not call fetch when disabled");
        }) as typeof fetch,
        stats,
      },
    );
    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.fallbackReason, "disabled");
    assert.equal(stats.snapshot().calls, 0);
    assert.equal(stats.snapshot().fallbacks, 0);
  });

  it("enforces AbortController timeout on slow Google REST and unresponsive modelRegistry.classify()", async () => {
    const stats = createDecisionModelStatsStore();
    let googleAborted = false;
    const googleRes = await classifyDecision(
      { cwd: os.tmpdir() },
      {
        state: "slow test",
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 500 },
        env: { GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
        authJsonPath: path.join(os.tmpdir(), "missing-auth.json"),
        fetchImpl: ((_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              googleAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          })) as typeof fetch,
        stats,
      },
    );
    assert.equal(googleAborted, true);
    assert.equal(googleRes.ok, false);
    if (!googleRes.ok) assert.equal(googleRes.fallbackReason, "timeout");

    // Unresponsive classify() that ignores signal still times out via Promise.race
    const fakeModel = makeFakeClassifierModel("openai", "gpt-6-luna");
    const regRes = await classifyDecision(
      {
        cwd: os.tmpdir(),
        modelRegistry: {
          getModelOfType: () => fakeModel,
          classify: () => new Promise<ClassifierResult>(() => {}),
        },
      },
      {
        state: { text: "hang" },
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: true, provider: "openai", modelId: "gpt-6-luna", timeoutMs: 500 },
        stats,
      },
    );
    assert.equal(regRes.ok, false);
    if (!regRes.ok) assert.equal(regRes.fallbackReason, "timeout");
    assert.equal(stats.snapshot().fallbacks, 2);
  });

  describe("spending cap pause", () => {
    const CAPPED = "Your billing account has exceeded its monthly spending cap.";

    function googleStub() {
      const state = { clock: 1_000_000, calls: 0 };
      const ask = (key: string, message: string) => classifyDecision(
        { cwd: os.tmpdir(), modelRegistry: null },
        { state: "s", questions: { q: { type: "bool", instructions: "i", criteria: { true: "t", false: "f" } } } },
        {
          config: { enabled: true, provider: "google", modelId: "m" },
          env: { GEMINI_API_KEY: key },
          authJsonPath: path.join(os.tmpdir(), "does-not-exist-auth.json"),
          stats: createDecisionModelStatsStore(),
          now: () => state.clock,
          fetchImpl: (async () => {
            state.calls++;
            return new Response(JSON.stringify({ error: { message } }), { status: 429 });
          }) as typeof fetch,
        },
      );
      return { state, ask };
    }

    it("sends no request while paused and returns the same failure", async () => {
      const { state, ask } = googleStub();
      const first = await ask("capped-a", CAPPED);
      assert.deepEqual(await ask("capped-a", CAPPED), first);
      assert.equal(state.calls, 1);
    });

    it("asks again after five minutes", async () => {
      const { state, ask } = googleStub();
      await ask("capped-c", CAPPED);
      state.clock += 5 * 60_000;
      await ask("capped-c", CAPPED);
      assert.equal(state.calls, 2);
    });
  });

  it("maps missing auth, HTTP 401/500, malformed JSON, and missing answers to typed fallback reasons", async () => {
    const stats = createDecisionModelStatsStore();
    const missingAuth = path.join(os.tmpdir(), "does-not-exist-auth.json");
    const cases: Array<{
      label: string;
      reason: string;
      env?: Record<string, string>;
      body?: () => Response;
      check?: (res: any) => void;
    }> = [
      { label: "missing auth", reason: "missing_auth", env: {} },
      {
        label: "HTTP 401",
        reason: "missing_auth",
        env: { GEMINI_API_KEY: "AIza" + "SyBadKey12345678901234567890" }, // pragma: allowlist secret
        body: () =>
          new Response(
            JSON.stringify({ error: { message: "API key " + "AIza" + "SyBadKey12345678901234567890 not valid" } }),
            { status: 401 },
          ),
        // Secret key must be redacted from returned/stored error
        check: (res) => assert.equal(res.error?.includes("AIza" + "SyBadKey12345678901234567890"), false),
      },
      {
        label: "HTTP 500",
        reason: "http_error",
        env: { GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
        body: () => new Response("Internal Server Error", { status: 500 }),
      },
      {
        label: "malformed answers payload",
        reason: "invalid_response",
        env: { GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
        body: () =>
          new Response(JSON.stringify({ answers: {}, usage: { total_input_tokens: 500 } }), { status: 200 }),
      },
    ];

    for (const tc of cases) {
      const res = await classifyDecision(
        { cwd: os.tmpdir() },
        { state: "test", questions: { q: BOOL_Q } },
        {
          config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 },
          env: tc.env ?? {},
          authJsonPath: missingAuth,
          fetchImpl: (tc.body
            ? (async () => tc.body!()) as typeof fetch
            : (async () => {
                throw new Error(`must not fetch for ${tc.label}`);
              }) as typeof fetch),
          stats,
        },
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.fallbackReason, tc.reason, tc.label);
        tc.check?.(res);
      }
    }

    // Billed tokens still tracked even when response answers were malformed
    assert.equal(stats.snapshot().totalInputTokens, 500);
    assert.equal(stats.snapshot().fallbacks, 4);

    // Hanging Google API key lookup must still respect timeoutMs via guard.race
    const hangingKeyRes = await classifyDecision(
      {
        cwd: os.tmpdir(),
        modelRegistry: {
          getApiKeyForProvider: () => new Promise<string | undefined>(() => {}),
        },
      },
      {
        state: "ping",
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 500 },
        env: {},
        authJsonPath: path.join(os.tmpdir(), "nonexistent-auth-hanging.json"),
        stats,
      },
    );
    assert.equal(hangingKeyRes.ok, false);
    if (!hangingKeyRes.ok) assert.equal(hangingKeyRes.fallbackReason, "timeout");
  });

  it("rejects malformed rubrics, invalid provider answers on both paths, and hanging Google key lookups (Qodo fixes)", async () => {
    // 1. Malformed rubrics (non-string choice desc, non-string score level) -> invalid_request
    const badRubrics: Record<string, DecisionQuestion>[] = [
      { c: { type: "choice", instructions: "pick", criteria: { a: 123 as any, b: "ok" } } },
      { s: { type: "score", instructions: "rate", criteria: ["low", 42 as any] } },
    ];
    for (const questions of badRubrics) {
      const res = await classifyDecision(
        { cwd: os.tmpdir() },
        { state: "x", questions },
        { config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 } },
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.fallbackReason, "invalid_request");
    }

    // 2. Google REST unknown choice & out-of-range score -> invalid_response
    const badRestAnswers: Array<[Record<string, DecisionQuestion>, Record<string, unknown>]> = [
      [
        { c: { type: "choice", instructions: "pick", criteria: { allow: "a", deny: "d" } } },
        { c: { type: "choice", choice: "hallucinated", probabilities: { allow: 0.5, deny: 0.5 }, confidence: 0.9 } },
      ],
      [
        { s: { type: "score", instructions: "rate", criteria: ["low", "high"] } },
        { s: { type: "score", score: 5, confidence: 0.9 } },
      ],
    ];
    for (const [questions, answers] of badRestAnswers) {
      const res = await classifyDecision(
        { cwd: os.tmpdir() },
        { state: "x", questions },
        {
          config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 1000 },
          env: { GEMINI_API_KEY: "test-key" }, // pragma: allowlist secret
          authJsonPath: path.join(os.tmpdir(), "no-auth.json"),
          fetchImpl: (async () => new Response(JSON.stringify({ answers }), { status: 200 })) as typeof fetch,
        },
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.fallbackReason, "invalid_response");
    }

    // 3. Native modelRegistry.classify() invalid probability / unknown choice -> invalid_response
    const fakeModel = makeFakeClassifierModel("openai", "gpt-6-luna");
    const badNative = await classifyDecision(
      {
        cwd: os.tmpdir(),
        modelRegistry: {
          getModelOfType: () => fakeModel,
          classify: async () => ({
            api: fakeModel.api,
            provider: fakeModel.provider,
            model: fakeModel.id,
            answers: {
              q: { type: "bool", probability: 1.5 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        },
      },
      {
        state: { text: "x" },
        questions: { q: BOOL_Q },
      },
      { config: { enabled: true, provider: "openai", modelId: "gpt-6-luna", timeoutMs: 1000 } },
    );
    assert.equal(badNative.ok, false);
    if (!badNative.ok) assert.equal(badNative.fallbackReason, "invalid_response");

    // 4. Hanging Google key lookup respects timeout guard
    const stalledKey = await classifyDecision(
      {
        cwd: os.tmpdir(),
        modelRegistry: {
          getApiKeyForProvider: () => new Promise<string | undefined>(() => {}),
        },
      },
      {
        state: "x",
        questions: { q: BOOL_Q },
      },
      {
        config: { enabled: true, provider: "google", modelId: "gemini-decision-2", timeoutMs: 500 },
      },
    );
    assert.equal(stalledKey.ok, false);
    if (!stalledKey.ok) assert.equal(stalledKey.fallbackReason, "timeout");
  });

  it("deduplicates colliding redacted question keys with numeric suffixes", () => {
    const tok1 = "ghp_" + "1111111111abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const tok2 = "ghp_" + "2222222222abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const tok3 = "ghp_" + "3333333333abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const redacted = redactDecisionQuestions({
      [`route_${tok1}`]: {
        type: "choice",
        instructions: "Pick specialist",
        criteria: {
          [`agent_${tok1}`]: "First",
          [`agent_${tok2}`]: "Second",
          [`agent_${tok3}`]: "Third",
        },
      },
      [`route_${tok2}`]: {
        type: "bool",
        instructions: "Check flag",
        criteria: { true: "yes", false: "no" },
      },
    });

    const qKeys = Object.keys(redacted);
    assert.equal(qKeys.length, 2);
    assert.equal(qKeys[1], `${qKeys[0]}#2`);
    const firstQ = redacted[qKeys[0]!]!;
    assert.equal(firstQ.type, "choice");
    if (firstQ.type === "choice") {
      const cKeys = Object.keys(firstQ.criteria);
      assert.equal(cKeys.length, 3);
      assert.equal(cKeys[1], `${cKeys[0]}#2`);
      assert.equal(cKeys[2], `${cKeys[0]}#3`);
      for (const key of cKeys) {
        assert.equal(key.includes("1111111111"), false);
        assert.equal(key.includes("2222222222"), false);
        assert.equal(key.includes("3333333333"), false);
      }
    }
  });
});
