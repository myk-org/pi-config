/**
 * Unit tests for the opt-in decision-model advisor pre-gate (issue #1858).
 *
 * Covers:
 * - Skip-on-clean (`needs_advisor_intervention` < 0.65) -> skips generative advisor,
 *   commits watermark, logs & reports `[decision-model: <provider>/<model> · skip-clean]`,
 *   increments `advisorPreGate.skippedClean` & `estimatedTokensSaved`, emits PiDash stats.
 * - Escalate-on-issue (`needs_advisor_intervention` >= 0.65) -> falls through to
 *   read-only generative advisor (`tools: undefined`), increments `escalated`, includes
 *   `[decision-model: <provider>/<model> · escalate]` in summary & injected watchdog banner.
 * - Fallback-on-error / timeout / throw / malformed answer -> seamlessly falls through to
 *   read-only generative advisor (`tools: undefined`), increments `fallbacks`.
 * - Disabled gating (`advisor_enabled=false` or `decision_model_enabled=false`).
 * - End-to-end Google Decisions `noul` wire call through `classifyDecision`.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import {
  ADVISOR_PREGATE_QUESTION_ID,
  ADVISOR_PREGATE_THRESHOLD,
  buildAdvisorContext,
  buildAdvisorPreGateInput,
  estimateAdvisorTokensSaved,
  registerAdvisor,
  type AdvisorCheckSummary,
  type AdvisorClassifyFn,
} from "../../../extensions/orchestrator/advisor.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  classifyDecision,
  createDecisionModelStatsStore,
  formatDecisionModelAttribution,
  type DecisionResult,
} from "../../../extensions/shared/decision-model.ts";
import { SYSTEM_NOTE_MARKER } from "../../../extensions/shared/system-note.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

type Handler = (event: any, ctx: any) => any;

function createMockPi() {
  const handlers = new Map<string, Handler[]>();
  const emitted: Array<{ event: string; data: unknown }> = [];
  const usages: unknown[] = [];
  const pi: any = {
    on(name: string, fn: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    appendUsage(record: unknown) {
      usages.push(record);
    },
    events: {
      emit(event: string, data: unknown) {
        emitted.push({ event, data });
      },
    },
  };
  async function fire(name: string, event: any, ctx: any) {
    let lastResult: any;
    for (const fn of handlers.get(name) ?? []) {
      const res = await fn(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  }
  return { pi, fire, emitted, usages };
}

function makeModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  } as unknown as Model<Api>;
}

function makeAssistantResponse(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "example-provider",
    model: "example-advisor-model",
    usage: {
      input: 450,
      output: 35,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 485,
      cost: { input: 0.0001, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0002 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

describe("advisor decision-model pre-gate (#1858)", () => {
  let tmpRoot: string;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "PI_SUBAGENT_CHILD",
    "PI_COMS_SUPERVISED_PEER",
    "PI_ADVISOR_ENABLED",
    "PI_ADVISOR_MODEL",
    "PI_ADVISOR_INTERVAL_TURNS",
    "PI_ADVISOR_ALLOW_HEADLESS",
    "PI_DECISION_MODEL_ENABLED",
    "PI_DECISION_MODEL_PROVIDER",
    "PI_DECISION_MODEL_ID",
    "PI_DECISION_MODEL_TIMEOUT_MS",
    "GEMINI_API_KEY",
  ];

  function writeProjectSettings(data: Record<string, unknown>) {
    mkdirSync(join(tmpRoot, ".pi"), { recursive: true });
    writeFileSync(join(tmpRoot, ".pi", "pi-config-settings.json"), JSON.stringify(data));
    clearSettingsCache();
  }

  function createHarness(opts: {
    sessionId: string;
    settings: Record<string, unknown>;
    completeFn: (model: Model<Api>, context: Context, reqOpts?: { signal?: AbortSignal }) => Promise<AssistantMessage>;
    classifyFn?: AdvisorClassifyFn;
    preGateThreshold?: number;
  }) {
    writeProjectSettings(opts.settings);
    const advisorModel = makeModel("example-provider", "example-advisor-model");
    const sessionModel = makeModel("example-provider", "example-session-model");
    const decisionStats = createDecisionModelStatsStore();
    let settledResolve: ((s: AdvisorCheckSummary) => void) | null = null;
    const waitSettled = () => new Promise<AdvisorCheckSummary>((r) => { settledResolve = r; });

    const { pi, fire, emitted, usages } = createMockPi();
    registerAdvisor(pi, {
      completeFn: opts.completeFn,
      classifyFn: opts.classifyFn,
      preGateThreshold: opts.preGateThreshold,
      decisionStats,
      onCheckSettled: (summary) => {
        settledResolve?.(summary);
        settledResolve = null;
      },
    });

    const ctx = {
      cwd: tmpRoot,
      hasUI: true,
      mode: "tui",
      model: sessionModel,
      modelRegistry: {
        find: (p: string, id: string) =>
          p === "example-provider" && id === "example-advisor-model" ? advisorModel : undefined,
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getSessionId: () => opts.sessionId },
    };

    return { pi, fire, ctx, waitSettled, decisionStats, emitted, usages };
  }

  beforeEach(() => {
    tmpRoot = makeTempDir("pi-advisor-pregate-");
    setGlobalSettingsPath(join(tmpRoot, "global-settings.json"));
    clearSettingsCache();
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("bounds pre-gate payload to MAX_TRANSCRIPT_CHARS and computes deterministic token savings", () => {
    const huge = "x".repeat(20_000);
    const ctx = buildAdvisorContext("Investigate issue", [
      {
        seq: 1,
        turnIndex: 0,
        trigger: "human",
        outcome: "completed",
        assistantSnippet: huge,
        tools: [{ name: "bash", isError: false, snippet: huge }],
        hadError: false,
      },
    ]);
    const preGateInput = buildAdvisorPreGateInput(ctx);
    assert.ok(preGateInput.length > 0);
    assert.ok(preGateInput.length <= 12_000, `expected <= 12000 chars, got ${preGateInput.length}`);
    assert.ok(estimateAdvisorTokensSaved(ctx) >= 100);
  });

  it("skips generative advisor_model on clean pre-gate verdict (< 0.65), commits watermark, logs attribution, and increments counters", async () => {
    let generativeCalls = 0;
    const preGatePayloads: Array<{ state: unknown; questionIds: string[] }> = [];

    const harness = createHarness({
      sessionId: "pregate-clean",
      settings: {
        advisor_enabled: true,
        advisor_model: "example-provider/example-advisor-model",
        advisor_interval_turns: 1,
        decision_model_enabled: true,
        decision_model_provider: "acme-decider",
        decision_model_id: "fast-classifier-v1",
      },
      completeFn: async () => {
        generativeCalls += 1;
        return makeAssistantResponse('{"status":"clean"}');
      },
      classifyFn: async (_ctx, request) => {
        preGatePayloads.push({
          state: request.state,
          questionIds: Object.keys(request.questions),
        });
        return {
          ok: true,
          provider: "acme-decider",
          model: "fast-classifier-v1",
          answers: {
            [ADVISOR_PREGATE_QUESTION_ID]: { type: "bool", probability: 0.18 },
          },
          latencyMs: 42,
        };
      },
    });

    const p1 = harness.waitSettled();
    await harness.fire(
      "turn_end",
      { turnIndex: 0, outcome: "completed", message: { content: "TURN_CLEAN_ONE" } },
      harness.ctx,
    );
    const summary1 = await p1;

    assert.equal(generativeCalls, 0, "generative advisor must be skipped on clean pre-gate");
    assert.equal(summary1.status, "clean");
    assert.equal(summary1.preGate?.decision, "skip_clean");
    assert.equal(summary1.preGate?.threshold, ADVISOR_PREGATE_THRESHOLD);
    const expectedAttr = formatDecisionModelAttribution("acme-decider", "fast-classifier-v1", "skip-clean");
    assert.equal(summary1.attribution, expectedAttr);
    assert.ok(summary1.preGate?.message.includes(expectedAttr));
    assert.ok((summary1.preGate?.estimatedTokensSaved ?? 0) > 0);
    assert.deepEqual(preGatePayloads[0]?.questionIds, [ADVISOR_PREGATE_QUESTION_ID]);
    assert.ok(String(preGatePayloads[0]?.state).includes("TURN_CLEAN_ONE"));

    // Stats & PiDash event updated
    const snap = harness.decisionStats.snapshot();
    assert.equal(snap.advisorPreGate.skippedClean, 1);
    assert.equal(snap.advisorPreGate.escalated, 0);
    assert.equal(snap.advisorPreGate.fallbacks, 0);
    assert.ok(snap.advisorPreGate.estimatedTokensSaved > 0);
    assert.equal(snap.advisorPreGate.lastAttribution, expectedAttr);
    assert.ok(harness.emitted.some((e) => e.event === "pidash:decision-model-stats"));

    // No pending note injected on next turn (silence on clean)
    const startNote = await harness.fire(
      "before_agent_start",
      { messageType: "user", prompt: "Continue" },
      harness.ctx,
    );
    assert.equal(startNote, undefined);

    // Watermark committed: next turn only includes TURN_CLEAN_TWO, not TURN_CLEAN_ONE
    const p2 = harness.waitSettled();
    await harness.fire(
      "turn_end",
      { turnIndex: 1, outcome: "completed", message: { content: "TURN_CLEAN_TWO" } },
      harness.ctx,
    );
    await p2;
    assert.equal(String(preGatePayloads[1]?.state).includes("TURN_CLEAN_ONE"), false);
    assert.equal(String(preGatePayloads[1]?.state).includes("TURN_CLEAN_TWO"), true);
    assert.equal(harness.decisionStats.snapshot().advisorPreGate.skippedClean, 2);
  });

  it("escalates to read-only generative advisor at >= 0.65 and attaches decision-model attribution to summary and watchdog banner", async () => {
    const capturedTools: unknown[] = [];

    const harness = createHarness({
      sessionId: "pregate-escalate",
      settings: {
        advisor_enabled: true,
        advisor_model: "example-provider/example-advisor-model",
        advisor_interval_turns: 1,
        decision_model_enabled: true,
        decision_model_provider: "acme-decider",
        decision_model_id: "fast-classifier-v1",
      },
      completeFn: async (_model, context) => {
        capturedTools.push(context.tools);
        return makeAssistantResponse(
          '{"status":"advise","category":"bug","note":"Null check missing before dereference."}',
        );
      },
      classifyFn: async () => ({
        ok: true,
        provider: "acme-decider",
        model: "fast-classifier-v1",
        answers: {
          [ADVISOR_PREGATE_QUESTION_ID]: { type: "bool", probability: 0.65 },
        },
        latencyMs: 55,
      }),
    });

    const p = harness.waitSettled();
    await harness.fire(
      "turn_end",
      { turnIndex: 0, outcome: "completed", message: { content: "Claiming all tests pass." } },
      harness.ctx,
    );
    const summary = await p;

    assert.deepEqual(capturedTools, [undefined], "escalated generative advisor must keep tools: undefined");
    assert.equal(summary.status, "advise");
    assert.equal(summary.category, "bug");
    assert.equal(summary.preGate?.decision, "escalate");
    const expectedAttr = formatDecisionModelAttribution("acme-decider", "fast-classifier-v1", "escalate");
    assert.equal(summary.attribution, expectedAttr);
    assert.ok(summary.preGate?.message.includes(expectedAttr));

    const snap = harness.decisionStats.snapshot();
    assert.equal(snap.advisorPreGate.escalated, 1);
    assert.equal(snap.advisorPreGate.skippedClean, 0);
    assert.equal(snap.advisorPreGate.lastAttribution, expectedAttr);

    // Watchdog note injected on before_agent_start includes attribution tag
    const startNote = await harness.fire(
      "before_agent_start",
      { messageType: "user", prompt: "Next step" },
      harness.ctx,
    );
    const content = String(startNote?.message?.content ?? "");
    assert.ok(content.startsWith(SYSTEM_NOTE_MARKER));
    assert.ok(content.includes(expectedAttr), `expected watchdog banner to include ${expectedAttr}, got: ${content}`);
    assert.ok(content.includes("Null check missing before dereference."));
  });

  it("falls through seamlessly to read-only generative advisor on pre-gate timeout, error result, or thrown error", async () => {
    const scenarios: Array<{ label: string; fn: AdvisorClassifyFn }> = [
      {
        label: "timeout",
        fn: async () => ({
          ok: false,
          fallbackReason: "timeout",
          error: "decision model timed out after 2500ms",
          latencyMs: 2500,
        }),
      },
      {
        label: "http_error",
        fn: async () => ({
          ok: false,
          fallbackReason: "http_error",
          error: "HTTP 503",
          latencyMs: 120,
        }),
      },
      {
        label: "throw",
        fn: async () => {
          throw new Error("unexpected socket reset");
        },
      },
      {
        label: "invalid_answer",
        fn: async (): Promise<DecisionResult> => ({
          ok: true,
          provider: "acme-decider",
          model: "fast-classifier-v1",
          answers: {},
          latencyMs: 20,
        }),
      },
    ];

    for (const scenario of scenarios) {
      let genCalls = 0;
      const toolsSeen: unknown[] = [];
      const harness = createHarness({
        sessionId: `pregate-fb-${scenario.label}`,
        settings: {
          advisor_enabled: true,
          advisor_model: "example-provider/example-advisor-model",
          advisor_interval_turns: 1,
          decision_model_enabled: true,
          decision_model_provider: "acme-decider",
          decision_model_id: "fast-classifier-v1",
        },
        completeFn: async (_model, context) => {
          genCalls += 1;
          toolsSeen.push(context.tools);
          return makeAssistantResponse('{"status":"advise","category":"loop","note":"Retry loop detected."}');
        },
        classifyFn: scenario.fn,
      });

      const p = harness.waitSettled();
      await harness.fire(
        "turn_end",
        { turnIndex: 0, outcome: "completed", message: { content: `scenario-${scenario.label}` } },
        harness.ctx,
      );
      const summary = await p;

      assert.equal(genCalls, 1, `${scenario.label}: must fall through to generative advisor`);
      assert.deepEqual(toolsSeen, [undefined], `${scenario.label}: must preserve tools: undefined`);
      assert.equal(summary.status, "advise");
      assert.equal(summary.preGate?.decision, "fallback");
      assert.equal(harness.decisionStats.snapshot().advisorPreGate.fallbacks, 1);
    }
  });

  it("does not invoke pre-gate when decision_model_enabled is false, and runs zero calls when advisor_enabled is false", async () => {
    let preGateCalls = 0;
    let genCalls = 0;

    // advisor_enabled=true, decision_model_enabled=false -> direct generative call, 0 pre-gate calls
    const h1 = createHarness({
      sessionId: "pregate-dm-off",
      settings: {
        advisor_enabled: true,
        advisor_model: "example-provider/example-advisor-model",
        advisor_interval_turns: 1,
        decision_model_enabled: false,
      },
      completeFn: async () => {
        genCalls += 1;
        return makeAssistantResponse('{"status":"clean"}');
      },
      classifyFn: async () => {
        preGateCalls += 1;
        return { ok: false, fallbackReason: "disabled", latencyMs: 0 };
      },
    });
    const p1 = h1.waitSettled();
    await h1.fire("turn_end", { turnIndex: 0, outcome: "completed", message: { content: "ok" } }, h1.ctx);
    await p1;
    assert.equal(preGateCalls, 0);
    assert.equal(genCalls, 1);

    // advisor_enabled=false, decision_model_enabled=true -> 0 pre-gate calls, 0 generative calls
    const h2 = createHarness({
      sessionId: "pregate-adv-off",
      settings: {
        advisor_enabled: false,
        advisor_interval_turns: 1,
        decision_model_enabled: true,
        decision_model_provider: "acme-decider",
        decision_model_id: "fast-classifier-v1",
      },
      completeFn: async () => {
        genCalls += 1;
        return makeAssistantResponse('{"status":"clean"}');
      },
      classifyFn: async () => {
        preGateCalls += 1;
        return { ok: false, fallbackReason: "disabled", latencyMs: 0 };
      },
    });
    await h2.fire("turn_end", { turnIndex: 0, outcome: "completed", message: { content: "ok" } }, h2.ctx);
    assert.equal(preGateCalls, 0);
    assert.equal(genCalls, 1);
  });

  it("integrates end-to-end with classifyDecision Google noul REST wire format and x-goog-api-key header", async () => {
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBody: any;
    let genCalls = 0;

    const fakeFetch: typeof fetch = (async (_url: any, init: any) => {
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          answers: {
            [ADVISOR_PREGATE_QUESTION_ID]: { type: "noul", noul: 0.12 },
          },
          usage: { total_input_tokens: 320, total_output_tokens: 0, total_tokens: 320 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const harness = createHarness({
      sessionId: "pregate-e2e-google",
      settings: {
        advisor_enabled: true,
        advisor_model: "example-provider/example-advisor-model",
        advisor_interval_turns: 1,
        decision_model_enabled: true,
        decision_model_provider: "google",
        decision_model_id: "custom-decision-model",
      },
      completeFn: async () => {
        genCalls += 1;
        return makeAssistantResponse('{"status":"clean"}');
      },
      classifyFn: (ctx, req, opts) =>
        classifyDecision(ctx, req, {
          ...opts,
          fetchImpl: fakeFetch,
          env: { GEMINI_API_KEY: "test-google-key-redacted" }, // pragma: allowlist secret
          authJsonPath: join(tmpRoot, "missing-auth.json"),
        }),
    });

    const p = harness.waitSettled();
    await harness.fire(
      "turn_end",
      { turnIndex: 0, outcome: "completed", message: { content: "All checks green." } },
      harness.ctx,
    );
    const summary = await p;

    assert.equal(genCalls, 0);
    assert.equal(capturedHeaders?.["x-goog-api-key"], "test-google-key-redacted");
    assert.equal(capturedBody?.model, "custom-decision-model");
    assert.equal(capturedBody?.questions?.[ADVISOR_PREGATE_QUESTION_ID]?.type, "noul");
    assert.equal(summary.status, "clean");
    assert.equal(
      summary.attribution,
      formatDecisionModelAttribution("google", "custom-decision-model", "skip-clean"),
    );
    assert.equal(harness.decisionStats.snapshot().calls, 1);
    assert.equal(harness.decisionStats.snapshot().advisorPreGate.skippedClean, 1);
  });
});
