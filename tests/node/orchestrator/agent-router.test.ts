/**
 * Unit tests for the opt-in semantic specialist agent intent router (issue #1858).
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

  it("identifies internal-only reviewer agents for exclusion", () => {
    assert.equal(isInternalReviewerAgent("code-reviewer-quality"), true);
    assert.equal(isInternalReviewerAgent("code-reviewer-security"), true);
    assert.equal(isInternalReviewerAgent("issue-reviewer-spec"), true);
    assert.equal(isInternalReviewerAgent("reviewer"), true);
    assert.equal(isInternalReviewerAgent("planner"), true);
    assert.equal(isInternalReviewerAgent("scout"), true);
    assert.equal(isInternalReviewerAgent("ts-expert"), false);
    assert.equal(isInternalReviewerAgent("python-expert"), false);
    assert.equal(isInternalReviewerAgent("worker"), false);
  });

  it("builds dynamic choice criteria excluding internal reviewers and secret-bearing agent names", () => {
    assert.equal(
      buildSpecialistAgentChoiceQuestion([
        makeAgent("code-reviewer-quality", "Internal code reviewer"),
        makeAgent("reviewer", "Internal reviewer"),
        makeAgent("ts-expert", "TypeScript specialist"),
      ]),
      null,
    );

    const secretToken = "ghp_" + "1234567890abcdefghijklmnopqrstuvwxyz"; // pragma: allowlist secret
    const built = buildSpecialistAgentChoiceQuestion([
      makeAgent("code-reviewer-quality", "Internal quality reviewer"),
      makeAgent("issue-reviewer-scope", "Internal issue scope reviewer"),
      makeAgent("reviewer", "Internal general reviewer"),
      makeAgent("planner", "Internal planner"),
      makeAgent("scout", "Internal scout"),
      makeAgent(`bad-${secretToken}`, "Agent with secret in name", "project"),
      makeAgent("ts-expert", "TypeScript & React specialist"),
      makeAgent("python-expert", "Python backend specialist"),
      makeAgent("custom-rust-expert", "Rust systems specialist", "project"),
      makeAgent("worker", "General fallback worker"),
    ]);

    assert.ok(built);
    assert.deepEqual(Object.keys(built.question.criteria), [
      "custom-rust-expert",
      "python-expert",
      "ts-expert",
      "worker",
    ]);
    assert.equal(built.question.type, "choice");
    assert.equal(built.question.criteria["custom-rust-expert"], "Rust systems specialist");
  });

  it("classifies discovered project specialists via agents.ts with route attribution", async () => {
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
    assert.ok(Object.prototype.hasOwnProperty.call(capturedCriteria, "my-sql-expert"));
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCriteria, "code-reviewer-quality"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCriteria, "reviewer"), false);

    const snap = stats.snapshot();
    assert.equal(snap.agentRouter.classifications, 1);
    assert.equal(snap.agentRouter.lastSuggestedAgent, "my-sql-expert");
    assert.equal(snap.agentRouter.lastConfidence, 0.91);
    assert.equal(snap.agentRouter.lastAttribution, expectedAttr);
    assert.ok(fakePi.events.some((e) => e.event === "pidash:decision-model-stats"));
  });

  it("returns null without invoking classifier when decision_model_enabled is false", async () => {
    const agents = [
      makeAgent("ts-expert", "TypeScript specialist"),
      makeAgent("python-expert", "Python specialist"),
    ];
    let calls = 0;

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
  });

  it("returns null on classifier timeout, thrown error, or unknown choice", async () => {
    const agents = [
      makeAgent("ts-expert", "TypeScript specialist"),
      makeAgent("python-expert", "Python specialist"),
    ];
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-v1",
    });

    assert.equal(await classifySpecialistAgent("   ", tmpRoot, null, { agents }), null);

    const stats = createDecisionModelStatsStore();
    assert.equal(
      await classifySpecialistAgent("Refactor module", tmpRoot, null, {
        agents,
        stats,
        classifyFn: async () => ({
          ok: false,
          fallbackReason: "timeout",
          error: "timed out",
          latencyMs: 2500,
        }),
      }),
      null,
    );
    assert.equal(stats.snapshot().agentRouter.fallbacks, 1);

    assert.equal(
      await classifySpecialistAgent("Refactor module", tmpRoot, null, {
        agents,
        stats,
        classifyFn: async () => {
          throw new Error("connection refused");
        },
      }),
      null,
    );
    assert.equal(stats.snapshot().agentRouter.fallbacks, 2);

    assert.equal(
      await classifySpecialistAgent("Refactor module", tmpRoot, null, {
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
      }),
      null,
    );
    assert.equal(stats.snapshot().agentRouter.fallbacks, 3);
  });

  it("emits attributed agreement verdict without overriding explicit agent", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });
    const agents = [
      makeAgent("ts-expert", "TypeScript & React specialist"),
      makeAgent("python-expert", "Python specialist"),
    ];
    const stats = createDecisionModelStatsStore();
    const fakePi = createFakePi();

    const verdict = await observeSubagentRouting("ts-expert", "Fix React hook in TSX file", tmpRoot, null, {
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
            probabilities: { "ts-expert": 0.88, "python-expert": 0.12 },
          },
        },
        latencyMs: 30,
      }),
    });

    assert.ok(verdict);
    assert.equal(verdict.kind, "agree");
    const expectedAttr = formatDecisionModelAttribution("acme-router", "router-choice-v2", "agree:ts-expert");
    assert.equal(verdict.attribution, expectedAttr);
    assert.ok(verdict.message.includes(expectedAttr));
    assert.ok(fakePi.events.some((e) => e.event === "agent-router:verdict"));
    assert.equal(stats.snapshot().agentRouter.classifications, 1);
    assert.equal(stats.snapshot().agentRouter.agreements, 1);
  });

  it("emits attributed non-blocking suggestion hint when explicit agent differs", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });
    const agents = [
      makeAgent("python-expert", "Python specialist"),
      makeAgent("worker", "General fallback worker"),
    ];
    const stats = createDecisionModelStatsStore();
    const fakePi = createFakePi();

    const verdict = await observeSubagentRouting("worker", "Fix pyproject.toml and pytest fixture", tmpRoot, null, {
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
            probabilities: { "python-expert": 0.84, worker: 0.16 },
          },
        },
        latencyMs: 32,
      }),
    });

    assert.ok(verdict);
    assert.equal(verdict.kind, "suggest");
    assert.equal(verdict.requestedAgent, "worker");
    assert.equal(verdict.suggestedAgent, "python-expert");
    const expectedAttr = formatDecisionModelAttribution("acme-router", "router-choice-v2", "suggest:python-expert");
    assert.equal(verdict.attribution, expectedAttr);
    assert.ok(verdict.message.includes(expectedAttr));
    assert.ok(verdict.message.includes("explicit choice preserved"));
    assert.ok(fakePi.events.some((e) => e.event === "agent-router:hint"));
    assert.equal(stats.snapshot().agentRouter.classifications, 1);
    assert.equal(stats.snapshot().agentRouter.suggestions, 1);

    const standalone = formatRoutingHint({
      agent: "python-expert",
      confidence: 0.77,
      provider: "acme-router",
      model: "router-choice-v2",
    });
    assert.equal(standalone.kind, "route");
    assert.ok(standalone.message.includes("[decision-model: acme-router/router-choice-v2 · route:python-expert]"));
  });

  it("suppresses late routing hints when the subagent abort signal fires mid-flight", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });
    const agents = [
      makeAgent("python-expert", "Python specialist"),
      makeAgent("worker", "General fallback worker"),
    ];
    const fakePi = createFakePi();
    const controller = new AbortController();

    const verdict = await observeSubagentRouting("worker", "Fix Python test", tmpRoot, null, {
      agents,
      pi: fakePi.pi,
      signal: controller.signal,
      classifyFn: async () => {
        controller.abort();
        return {
          ok: true,
          provider: "acme-router",
          model: "router-choice-v2",
          answers: {
            [SPECIALIST_ROUTER_QUESTION_ID]: {
              type: "choice",
              choice: "python-expert",
              confidence: 0.9,
              probabilities: { "python-expert": 0.9, worker: 0.1 },
            },
          },
          latencyMs: 10,
        };
      },
    });

    assert.equal(verdict, null);
    assert.equal(fakePi.events.some((e) => e.event === "agent-router:hint"), false);
  });

  it("skips routing observation for internal-only reviewers", async () => {
    writeProjectSettings({
      decision_model_enabled: true,
      decision_model_provider: "acme-router",
      decision_model_id: "router-choice-v2",
    });
    const stats = createDecisionModelStatsStore();
    const skipped = await observeSubagentRouting("code-reviewer-security", "Audit diff", tmpRoot, null, {
      agents: [makeAgent("ts-expert", "TS"), makeAgent("worker", "Worker")],
      stats,
    });
    assert.equal(skipped, null);
    assert.equal(stats.snapshot().agentRouter.classifications, 0);
  });

  it("routes through classifyDecision modelRegistry.classify() and surfaces counters in collectDecisionModel", async () => {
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
    assert.ok(route.attribution.includes("[decision-model: openrouter/acme/classifier-mini · route:docker-expert]"));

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
