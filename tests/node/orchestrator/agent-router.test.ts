/**
 * Unit tests for the opt-in semantic specialist agent intent router (issue #1858).
 *
 * Covers:
 * - Dynamic `choice` question building from discovered specialist agents (`agents.ts`),
 *   including custom project agents and excluding internal-only reviewers (`code-reviewer-*`,
 *   `issue-reviewer-*`, `reviewer`).
 * - `classifySpecialistAgent(taskText, cwd, ctx)` returning `{ agent, confidence, probabilities,
 *   provider, model, attribution, message, latencyMs }` with `[decision-model: <provider>/<model>]`.
 * - Clean `null` fallback when disabled, blank task, < 2 agents, unknown choice, or on any error/timeout.
 * - Non-blocking `observeSubagentRouting` telemetry/hints with attribution on BOTH agree/approve
 *   AND suggest/hint verdicts without ever overriding explicit agent or model choices.
 * - End-to-end integration with Pi `modelRegistry.classify()` and `/api/decision-model` exposure.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import {
  buildSpecialistAgentChoiceQuestion,
  classifySpecialistAgent,
  formatRoutingHint,
  isInternalReviewerAgent,
  observeSubagentRouting,
  SPECIALIST_ROUTER_QUESTION_ID,
} from "../../../extensions/orchestrator/agent-router.ts";
import { clearAgentsCache, type AgentConfig } from "../../../extensions/orchestrator/agents.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  classifyDecision,
  createDecisionModelStatsStore,
  formatDecisionModelAttribution,
} from "../../../extensions/shared/decision-model.ts";
import { collectDecisionModel } from "../../../scripts/pidash-api.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

function makeAgent(name: string, description: string, source: AgentConfig["source"] = "package"): AgentConfig {
  return {
    name,
    description,
    systemPrompt: `You are ${name}.`,
    source,
    filePath: `/fake/agents/${name}.md`,
  };
}

function createFakePi() {
  const events: Array<{ event: string; data: unknown }> = [];
  const usages: unknown[] = [];
  return {
    events,
    usages,
    pi: {
      appendUsage(record: unknown) {
        usages.push(record);
      },
      events: {
        emit(event: string, data: unknown) {
          events.push({ event, data });
        },
      },
    },
  };
}

describe("specialist agent intent router (#1858)", () => {
  let tmpRoot: string;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "PI_SUBAGENT_CHILD",
    "PI_DECISION_MODEL_ENABLED",
    "PI_DECISION_MODEL_PROVIDER",
    "PI_DECISION_MODEL_ID",
    "PI_DECISION_MODEL_TIMEOUT_MS",
  ];

  function writeProjectSettings(data: Record<string, unknown>) {
    mkdirSync(join(tmpRoot, ".pi"), { recursive: true });
    writeFileSync(join(tmpRoot, ".pi", "pi-config-settings.json"), JSON.stringify(data));
    clearSettingsCache();
  }

  beforeEach(() => {
    tmpRoot = makeTempDir("pi-agent-router-");
    setGlobalSettingsPath(join(tmpRoot, "global-settings.json"));
    clearSettingsCache();
    clearAgentsCache();
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    clearAgentsCache();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("excludes internal-only reviewers and builds dynamic choice criteria from discovered agents including project specialists", () => {
    assert.equal(isInternalReviewerAgent("code-reviewer-quality"), true);
    assert.equal(isInternalReviewerAgent("code-reviewer-security"), true);
    assert.equal(isInternalReviewerAgent("issue-reviewer-spec"), true);
    assert.equal(isInternalReviewerAgent("reviewer"), true);
    assert.equal(isInternalReviewerAgent("ts-expert"), false);
    assert.equal(isInternalReviewerAgent("python-expert"), false);
    assert.equal(isInternalReviewerAgent("worker"), false);

    // Fewer than 2 eligible agents -> null
    assert.equal(
      buildSpecialistAgentChoiceQuestion([
        makeAgent("code-reviewer-quality", "Internal code reviewer"),
        makeAgent("reviewer", "Internal reviewer"),
        makeAgent("ts-expert", "TypeScript specialist"),
      ]),
      null,
    );

    const built = buildSpecialistAgentChoiceQuestion([
      makeAgent("code-reviewer-quality", "Internal quality reviewer"),
      makeAgent("issue-reviewer-scope", "Internal issue scope reviewer"),
      makeAgent("reviewer", "Internal general reviewer"),
      makeAgent("ts-expert", "TypeScript & React specialist"),
      makeAgent("python-expert", "Python backend specialist"),
      makeAgent("custom-rust-expert", "Rust systems specialist", "project"),
      makeAgent("worker", "General fallback worker"),
    ]);

    assert.ok(built);
    const keys = Object.keys(built.question.criteria);
    assert.deepEqual(keys, ["custom-rust-expert", "python-expert", "ts-expert", "worker"]);
    assert.equal(built.question.type, "choice");
    assert.equal(built.question.criteria["custom-rust-expert"], "Rust systems specialist");
    assert.equal(built.question.criteria["code-reviewer-quality"], undefined);
    assert.equal(built.question.criteria["issue-reviewer-scope"], undefined);
    assert.equal(built.question.criteria["reviewer"], undefined);
  });

  it("discovers real project-local specialist agents via agents.ts and excludes bundled internal reviewers", async () => {
    mkdirSync(join(tmpRoot, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(tmpRoot, ".pi", "agents", "my-sql-expert.md"),
      [
        "---",
        "name: my-sql-expert",
        "description: Optimizes SQL queries, indexes, and database schemas.",
        "tools: read, bash",
        "---",
        "You optimize SQL.",
      ].join("\n"),
      "utf8",
    );
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });

    let capturedCriteria: Record<string, string> = {};
    const stats = createDecisionModelStatsStore();
    const fakePi = createFakePi();

    const route = await classifySpecialistAgent("Optimize slow Postgres JOIN query", tmpRoot, { cwd: tmpRoot }, {
      pi: fakePi.pi,
      stats,
      classifyFn: async (_ctx, req) => {
        const q = req.questions[SPECIALIST_ROUTER_QUESTION_ID];
        assert.equal(q?.type, "choice");
        capturedCriteria = q.type === "choice" ? q.criteria : {};
        return {
          ok: true,
          provider: "acme-router",
          model: "router-choice-v2",
          answers: {
            [SPECIALIST_ROUTER_QUESTION_ID]: {
              type: "choice",
              choice: "my-sql-expert",
              confidence: 0.91,
              probabilities: { "my-sql-expert": 0.91, "python-expert": 0.05, worker: 0.04 },
            },
          },
          latencyMs: 38,
        };
      },
    });

    assert.ok(route);
    assert.equal(route.agent, "my-sql-expert");
    assert.equal(route.confidence, 0.91);
    assert.equal(route.probabilities["my-sql-expert"], 0.91);
    const expectedAttr = formatDecisionModelAttribution("acme-router", "router-choice-v2", "route:my-sql-expert");
    assert.equal(route.attribution, expectedAttr);
    assert.ok(route.message.includes(expectedAttr));

    // Verified discovered project agent present & bundled internal reviewers absent
    assert.ok(Object.prototype.hasOwnProperty.call(capturedCriteria, "my-sql-expert"));
    assert.ok(Object.prototype.hasOwnProperty.call(capturedCriteria, "ts-expert"));
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCriteria, "code-reviewer-quality"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCriteria, "issue-reviewer-spec"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCriteria, "reviewer"), false);

    // Telemetry recorded
    const snap = stats.snapshot();
    assert.equal(snap.agentRouter.classifications, 1);
    assert.equal(snap.agentRouter.lastSuggestedAgent, "my-sql-expert");
    assert.equal(snap.agentRouter.lastConfidence, 0.91);
    assert.equal(snap.agentRouter.lastAttribution, expectedAttr);
    assert.ok(fakePi.events.some((e) => e.event === "pidash:decision-model-stats"));
  });

  it("returns null cleanly when disabled, blank task, unknown choice, or on any decision error/timeout", async () => {
    const agents = [
      makeAgent("ts-expert", "TypeScript specialist"),
      makeAgent("python-expert", "Python specialist"),
    ];
    let calls = 0;

    // Disabled -> null, 0 calls
    writeProjectSettings({ decision_model_enabled: false });
    const disabled = await classifySpecialistAgent("Fix TypeScript error", tmpRoot, null, {
      agents,
      classifyFn: async () => {
        calls += 1;
        return { ok: false, fallbackReason: "disabled", latencyMs: 0 };
      },
    });
    assert.equal(disabled, null);
    assert.equal(calls, 0);

    // Enabled cases
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-v1",
    });

    // Blank task -> null, 0 calls
    assert.equal(await classifySpecialistAgent("   ", tmpRoot, null, { agents }), null);

    // Timeout fallback -> null, increments router fallbacks
    const stats = createDecisionModelStatsStore();
    const timedOut = await classifySpecialistAgent("Refactor module", tmpRoot, null, {
      agents,
      stats,
      classifyFn: async () => ({
        ok: false,
        fallbackReason: "timeout",
        error: "timed out",
        latencyMs: 2500,
      }),
    });
    assert.equal(timedOut, null);
    assert.equal(stats.snapshot().agentRouter.fallbacks, 1);

    // Thrown error -> null, increments router fallbacks
    const threw = await classifySpecialistAgent("Refactor module", tmpRoot, null, {
      agents,
      stats,
      classifyFn: async () => {
        throw new Error("connection refused");
      },
    });
    assert.equal(threw, null);
    assert.equal(stats.snapshot().agentRouter.fallbacks, 2);

    // Unknown choice not in criteria -> null, increments router fallbacks
    const badChoice = await classifySpecialistAgent("Refactor module", tmpRoot, null, {
      agents,
      stats,
      classifyFn: async () => ({
        ok: true,
        provider: "acme-router",
        model: "router-v1",
        answers: {
          [SPECIALIST_ROUTER_QUESTION_ID]: {
            type: "choice",
            choice: "nonexistent-agent",
            confidence: 0.99,
            probabilities: { "nonexistent-agent": 0.99 },
          },
        },
        latencyMs: 25,
      }),
    });
    assert.equal(badChoice, null);
    assert.equal(stats.snapshot().agentRouter.fallbacks, 3);
  });

  it("records non-blocking routing telemetry and attribution on both agree/approve and suggest verdicts without overriding explicit choice", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });
    const agents = [
      makeAgent("ts-expert", "TypeScript & React specialist"),
      makeAgent("python-expert", "Python specialist"),
      makeAgent("worker", "General fallback worker"),
    ];
    const stats = createDecisionModelStatsStore();
    const fakePi = createFakePi();

    // 1. Agree / approve verdict
    const agreeVerdict = await observeSubagentRouting("ts-expert", "Fix React hook in TSX file", tmpRoot, null, {
      agents,
      pi: fakePi.pi,
      stats,
      classifyFn: async () => ({
        ok: true,
        provider: "acme-router",
        model: "router-choice-v2",
        answers: {
          [SPECIALIST_ROUTER_QUESTION_ID]: {
            type: "choice",
            choice: "ts-expert",
            confidence: 0.88,
            probabilities: { "ts-expert": 0.88, "python-expert": 0.07, worker: 0.05 },
          },
        },
        latencyMs: 30,
      }),
    });
    assert.ok(agreeVerdict);
    assert.equal(agreeVerdict.kind, "agree");
    const expectedAgreeAttr = formatDecisionModelAttribution("acme-router", "router-choice-v2", "agree:ts-expert");
    assert.equal(agreeVerdict.attribution, expectedAgreeAttr);
    assert.ok(agreeVerdict.message.includes(expectedAgreeAttr));
    assert.ok(fakePi.events.some((e) => e.event === "agent-router:verdict"));

    // 2. Suggest / non-blocking hint verdict (explicit choice preserved)
    const suggestVerdict = await observeSubagentRouting("worker", "Fix pyproject.toml and pytest fixture", tmpRoot, null, {
      agents,
      pi: fakePi.pi,
      stats,
      classifyFn: async () => ({
        ok: true,
        provider: "acme-router",
        model: "router-choice-v2",
        answers: {
          [SPECIALIST_ROUTER_QUESTION_ID]: {
            type: "choice",
            choice: "python-expert",
            confidence: 0.84,
            probabilities: { "python-expert": 0.84, "ts-expert": 0.06, worker: 0.1 },
          },
        },
        latencyMs: 32,
      }),
    });
    assert.ok(suggestVerdict);
    assert.equal(suggestVerdict.kind, "suggest");
    assert.equal(suggestVerdict.requestedAgent, "worker");
    assert.equal(suggestVerdict.suggestedAgent, "python-expert");
    const expectedSuggestAttr = formatDecisionModelAttribution("acme-router", "router-choice-v2", "suggest:python-expert");
    assert.equal(suggestVerdict.attribution, expectedSuggestAttr);
    assert.ok(suggestVerdict.message.includes(expectedSuggestAttr));
    assert.ok(suggestVerdict.message.includes("explicit choice preserved"));
    assert.ok(fakePi.events.some((e) => e.event === "agent-router:hint"));

    // No double-counting across classifications, agreements, suggestions
    const snap = stats.snapshot();
    assert.equal(snap.agentRouter.classifications, 2);
    assert.equal(snap.agentRouter.agreements, 1);
    assert.equal(snap.agentRouter.suggestions, 1);
    assert.equal(snap.agentRouter.lastSuggestedAgent, "python-expert");
    assert.equal(snap.agentRouter.lastAttribution, expectedSuggestAttr);

    // 3. Internal reviewer skipped cleanly
    const internalSkip = await observeSubagentRouting("code-reviewer-security", "Audit diff", tmpRoot, null, {
      agents,
      stats,
    });
    assert.equal(internalSkip, null);
    assert.equal(stats.snapshot().agentRouter.classifications, 2);

    // 4. Standalone formatRoutingHint covers route/agree/suggest attribution
    const standalone = formatRoutingHint({
      agent: "ts-expert",
      confidence: 0.77,
      provider: "acme-router",
      model: "router-choice-v2",
    });
    assert.equal(standalone.kind, "route");
    assert.ok(standalone.message.includes("[decision-model: acme-router/router-choice-v2 · route:ts-expert]"));
  });

  it("integrates end-to-end with classifyDecision via modelRegistry.classify() and exposes telemetry on collectDecisionModel", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "openrouter",
      decision_model_id: "acme/classifier-mini",
    });

    const classifierModel = {
      id: "acme/classifier-mini",
      name: "classifier-mini",
      provider: "openrouter",
      type: "classifier",
      api: "openai-classifiers",
      cost: { input: 0.1, output: 0 },
    } as unknown as ClassifierModel<ClassifierApi>;

    const stats = createDecisionModelStatsStore();
    const fakePi = createFakePi();

    const route = await classifySpecialistAgent(
      "Write a Dockerfile for multi-stage Node build",
      tmpRoot,
      {
        cwd: tmpRoot,
        pi: fakePi.pi,
        modelRegistry: {
          getModelOfType: (type, provider, modelId) =>
            type === "classifier" && provider === "openrouter" && modelId === "acme/classifier-mini"
              ? classifierModel
              : undefined,
          classify: async (): Promise<ClassifierResult> => ({
            api: "openai-classifiers",
            provider: "openrouter",
            model: "acme/classifier-mini",
            stopReason: "stop",
            timestamp: Date.now(),
            answers: {
              [SPECIALIST_ROUTER_QUESTION_ID]: {
                type: "choice",
                choice: "docker-expert",
                confidence: 0.94,
                probabilities: { "docker-expert": 0.94, worker: 0.06 },
              },
            },
            usage: {
              input: 210,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 210,
              cost: { input: 0.000021, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000021 },
            },
          }),
        },
      },
      {
        agents: [
          makeAgent("docker-expert", "Dockerfiles and container builds"),
          makeAgent("worker", "General fallback worker"),
        ],
        stats,
        classifyFn: classifyDecision,
      },
    );

    assert.ok(route);
    assert.equal(route.agent, "docker-expert");
    assert.equal(route.provider, "openrouter");
    assert.equal(route.model, "acme/classifier-mini");
    assert.ok(route.attribution.includes("[decision-model: openrouter/acme/classifier-mini · route:docker-expert]"));

    // Verify /api/decision-model collector surfaces both advisorPreGate and agentRouter telemetry
    const apiData = collectDecisionModel(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        getDecisionModelStats: () => stats.snapshot(),
      },
      tmpRoot,
    );
    assert.equal(apiData.enabled, true);
    assert.equal(apiData.stats.calls, 1);
    assert.equal(apiData.agentRouter.classifications, 1);
    assert.equal(apiData.agentRouter.lastSuggestedAgent, "docker-expert");
    assert.equal(apiData.agentRouter.lastConfidence, 0.94);
    assert.equal(apiData.advisorPreGate.skippedClean, 0);
  });
});
