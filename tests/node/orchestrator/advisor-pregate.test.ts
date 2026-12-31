/**
 * Unit tests for the opt-in decision-model advisor pre-gate (issue #1858).
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import {
  ADVISOR_PREGATE_QUESTION_ID,
  registerAdvisor,
  type AdvisorCheckSummary,
  type AdvisorClassifyFn,
} from "../../../extensions/orchestrator/advisor.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  createDecisionModelStatsStore,
  formatDecisionModelAttribution,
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

const PREGATE_SETTINGS = {
  advisor_enabled: true,
  advisor_model: "example-provider/example-advisor-model",
  advisor_interval_turns: 1,
  decision_model_enabled: true,
  decision_model_provider: "acme-decider",
  decision_model_id: "fast-classifier-v1",
};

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

  it("commits reviewed watermark after clean pre-gate skip", async () => {
    const seenStates: string[] = [];
    const harness = createHarness({
      sessionId: "pregate-watermark",
      settings: PREGATE_SETTINGS,
      completeFn: async () => makeAssistantResponse('{"status":"clean"}'),
      classifyFn: async (_ctx, request) => {
        seenStates.push(String(request.state));
        return {
          ok: true,
          provider: "acme-decider",
          model: "fast-classifier-v1",
          answers: { [ADVISOR_PREGATE_QUESTION_ID]: { type: "bool", probability: 0.1 } },
          latencyMs: 25,
        };
      },
    });

    const p1 = harness.waitSettled();
    await harness.fire("turn_end", { turnIndex: 0, outcome: "completed", message: { content: "TURN_ALPHA" } }, harness.ctx);
    await p1;

    const p2 = harness.waitSettled();
    await harness.fire("turn_end", { turnIndex: 1, outcome: "completed", message: { content: "TURN_BETA" } }, harness.ctx);
    await p2;

    assert.equal(seenStates[1]?.includes("TURN_ALPHA"), false);
    assert.equal(seenStates[1]?.includes("TURN_BETA"), true);
    assert.equal(harness.decisionStats.snapshot().advisorPreGate.skippedClean, 2);
  });

  it("escalates to read-only generative advisor at threshold 0.65 with attribution", async () => {
    const capturedTools: unknown[] = [];

    const harness = createHarness({
      sessionId: "pregate-escalate",
      settings: PREGATE_SETTINGS,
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

    assert.deepEqual(capturedTools, [undefined]);
    assert.equal(summary.status, "advise");
    assert.equal(summary.category, "bug");
    assert.equal(summary.preGate?.decision, "escalate");
    const expectedAttr = formatDecisionModelAttribution("acme-decider", "fast-classifier-v1", "escalate");
    assert.equal(summary.attribution, expectedAttr);
    assert.ok(summary.preGate?.message.includes(expectedAttr));
    assert.equal(harness.decisionStats.snapshot().advisorPreGate.escalated, 1);

    const startNote = await harness.fire(
      "before_agent_start",
      { messageType: "user", prompt: "Next step" },
      harness.ctx,
    );
    const content = String(startNote?.message?.content ?? "");
    assert.ok(content.startsWith(SYSTEM_NOTE_MARKER));
    assert.ok(content.includes(expectedAttr));
    assert.ok(content.includes("Null check missing before dereference."));
  });
});
