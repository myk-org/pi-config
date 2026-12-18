/**
 * Opt-in semantic specialist-agent intent router (issue #1858).
 *
 * Uses the unified decision-model client (`extensions/shared/decision-model.ts`)
 * with a dynamic `choice` question built from discovered specialist agents
 * (`extensions/orchestrator/agents.ts`, excluding internal-only reviewers).
 *
 * Invariants:
 * - Strictly opt-in (`decision_model_enabled: false` by default → zero calls, returns `null`).
 * - Fail-soft: returns `null` cleanly on any error, timeout, missing auth, or unknown choice.
 * - Non-blocking telemetry & hint only: never silently overrides an explicitly chosen
 *   user or subagent `agent` or `model`.
 * - Every decision-model verdict (route, agree/approve, and suggest/hint) includes
 *   explicit `<provider>/<model>` attribution via `formatDecisionModelAttribution`.
 */

import {
  classifyDecision,
  clampDecisionTimeoutMs,
  formatDecisionModelAttribution,
  recordAgentRouterOutcome,
  redactDecisionKey,
  type DecisionCallContext,
  type DecisionCallOptions,
  type DecisionChoiceQuestion,
  type DecisionModelConfig,
  type DecisionModelStatsStore,
  type DecisionRequest,
  type DecisionResult,
  type PiAppendUsageLike,
} from "../shared/decision-model.js";
import { createLogger } from "../shared/logger.js";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.js";
import { getSetting } from "./project-settings.js";

const log = createLogger("agent-router");

export const SPECIALIST_ROUTER_QUESTION_ID = "specialist_agent";
export const DEFAULT_ROUTER_MIN_CONFIDENCE = 0.55;

const MAX_TASK_TEXT_CHARS = 4_000;
const MAX_AGENT_DESC_CHARS = 240;

/** Internal-only agent names excluded from general specialist intent routing. */
export const INTERNAL_REVIEWER_AGENT_NAMES: ReadonlySet<string> = new Set([
  "reviewer",
  "planner",
  "scout",
]);

/** Internal-only reviewer agent prefixes excluded from general specialist intent routing. */
export const INTERNAL_REVIEWER_AGENT_PREFIXES: readonly string[] = [
  "code-reviewer-",
  "issue-reviewer-",
];

/** Return true when `name` refers to an internal-only reviewer dispatched by rules/prompts. */
export function isInternalReviewerAgent(name: string): boolean {
  const normalized = typeof name === "string" ? name.trim().toLowerCase() : "";
  if (!normalized) return true;
  if (INTERNAL_REVIEWER_AGENT_NAMES.has(normalized)) return true;
  return INTERNAL_REVIEWER_AGENT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function toSingleLine(text: string, maxChars: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/**
 * Build a dynamic `choice` decision question from discovered specialist agents,
 * excluding internal-only reviewers (`code-reviewer-*`, `issue-reviewer-*`, `reviewer`).
 * Returns `null` when fewer than 2 eligible specialist agents are available.
 */
export function buildSpecialistAgentChoiceQuestion(
  agents: readonly AgentConfig[],
): { question: DecisionChoiceQuestion; eligibleAgents: AgentConfig[] } | null {
  const byName = new Map<string, AgentConfig>();
  for (const agent of agents) {
    const name = typeof agent?.name === "string" ? agent.name.trim() : "";
    const desc = typeof agent?.description === "string" ? toSingleLine(agent.description, MAX_AGENT_DESC_CHARS) : "";
    if (!name || !desc) continue;
    if (isInternalReviewerAgent(name)) continue;
    if (redactDecisionKey(name) !== name) {
      log.warn("agent_router_skipped_secret_name", { source: agent.source });
      continue;
    }
    byName.set(name, { ...agent, name, description: desc });
  }

  const eligibleAgents = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  if (eligibleAgents.length < 2) {
    return null;
  }

  const criteria: Record<string, string> = {};
  for (const agent of eligibleAgents) {
    criteria[agent.name] = agent.description;
  }

  const hasWorker = Object.prototype.hasOwnProperty.call(criteria, "worker");
  const instructions = hasWorker
    ? "Select the single best specialist agent to handle this coding task based on intent, domain, and tool or language focus. Choose 'worker' only when no specialized domain agent matches."
    : "Select the single best specialist agent to handle this coding task based on intent, domain, and tool or language focus.";

  return {
    question: {
      type: "choice",
      instructions,
      criteria,
    },
    eligibleAgents,
  };
}

export interface SpecialistAgentRouteResult {
  agent: string;
  confidence: number;
  probabilities: Record<string, number>;
  provider: string;
  model: string;
  attribution: string;
  message: string;
  latencyMs: number;
}

export interface RoutingHintVerdict {
  kind: "route" | "agree" | "suggest";
  suggestedAgent: string;
  requestedAgent?: string;
  confidence: number;
  provider: string;
  model: string;
  attribution: string;
  message: string;
}

export type AgentRouterClassifyFn = (
  ctx: DecisionCallContext | null | undefined,
  request: DecisionRequest,
  opts?: DecisionCallOptions,
) => Promise<DecisionResult>;

export interface AgentRouterContext extends DecisionCallContext {
  cwd?: string;
}

export interface ClassifySpecialistAgentOptions {
  /** Agent discovery scope (default `"both"`). */
  agentScope?: AgentScope;
  /** Pre-discovered agent list (skips disk discovery when supplied). */
  agents?: readonly AgentConfig[];
  /** Override `discoverAgents` (for unit tests). */
  discoverAgentsFn?: (cwd: string, scope: AgentScope) => { agents: AgentConfig[] };
  /** Override decision-model classifier function (for unit tests). */
  classifyFn?: AgentRouterClassifyFn;
  /** Explicit config override (for unit tests). */
  config?: Partial<DecisionModelConfig>;
  /** Pi API handle for usage recording and PiDash stats events. */
  pi?: PiAppendUsageLike | null;
  /** Optional isolated decision-model stats store (for unit tests). */
  stats?: DecisionModelStatsStore;
  /** Optional caller abort signal. */
  signal?: AbortSignal;
  /** Optional explicitly chosen agent to evaluate agreement vs suggestion (never overridden). */
  requestedAgent?: string;
  /** Optional clock override (for deterministic tests). */
  now?: () => number;
}

export interface ObserveSubagentRoutingOptions extends ClassifySpecialistAgentOptions {
  /** Minimum confidence (0..1) required to emit a non-blocking alternative hint (default `0.55`). */
  minConfidence?: number;
  /** Optional callback invoked when a routing observation settles (for deterministic tests). */
  onVerdict?: (verdict: RoutingHintVerdict | null) => void;
}

/**
 * Format an attributed routing message covering standalone routes, agreements
 * (approve/confirm), and non-blocking alternative suggestions.
 */
export function formatRoutingHint(
  route: Pick<SpecialistAgentRouteResult, "agent" | "confidence" | "provider" | "model">,
  requestedAgent?: string,
): RoutingHintVerdict {
  const pct = Math.round(Math.max(0, Math.min(1, route.confidence)) * 100);
  const cleanRequested = typeof requestedAgent === "string" ? requestedAgent.trim() : "";

  if (cleanRequested) {
    if (cleanRequested === route.agent) {
      const attribution = formatDecisionModelAttribution(
        route.provider,
        route.model,
        `agree:${route.agent}`,
      );
      return {
        kind: "agree",
        suggestedAgent: route.agent,
        requestedAgent: cleanRequested,
        confidence: route.confidence,
        provider: route.provider,
        model: route.model,
        attribution,
        message: `Specialist routing confirmed "${route.agent}" (${pct}% confidence) ${attribution}`,
      };
    }

    const attribution = formatDecisionModelAttribution(
      route.provider,
      route.model,
      `suggest:${route.agent}`,
    );
    return {
      kind: "suggest",
      suggestedAgent: route.agent,
      requestedAgent: cleanRequested,
      confidence: route.confidence,
      provider: route.provider,
      model: route.model,
      attribution,
      message: `Specialist routing hint: "${route.agent}" may better fit this task than "${cleanRequested}" (${pct}% confidence; explicit choice preserved) ${attribution}`,
    };
  }

  const attribution = formatDecisionModelAttribution(
    route.provider,
    route.model,
    `route:${route.agent}`,
  );
  return {
    kind: "route",
    suggestedAgent: route.agent,
    confidence: route.confidence,
    provider: route.provider,
    model: route.model,
    attribution,
    message: `Suggested specialist agent: "${route.agent}" (${pct}% confidence) ${attribution}`,
  };
}

function resolveRouterDecisionConfig(
  cwd: string,
  override?: Partial<DecisionModelConfig>,
): DecisionModelConfig {
  const enabled =
    typeof override?.enabled === "boolean"
      ? override.enabled
      : Boolean(getSetting(cwd, "decision_model_enabled"));
  const provider =
    typeof override?.provider === "string"
      ? override.provider.trim()
      : String(getSetting(cwd, "decision_model_provider") ?? "").trim();
  const modelId =
    typeof override?.modelId === "string"
      ? override.modelId.trim()
      : String(getSetting(cwd, "decision_model_id") ?? "").trim();
  const timeoutMs =
    override?.timeoutMs !== undefined
      ? clampDecisionTimeoutMs(override.timeoutMs)
      : clampDecisionTimeoutMs(getSetting(cwd, "decision_model_timeout_ms"));
  return { enabled, provider, modelId, timeoutMs };
}

/**
 * Classify the best specialist agent for `taskText` using a dynamic `choice`
 * question built from discovered agents (excluding internal-only reviewers).
 *
 * Returns `{ agent, confidence, probabilities, provider, model, attribution, message, latencyMs }`
 * on success, or `null` cleanly when disabled, unconfigured, invalid, or on any error/timeout.
 */
export async function classifySpecialistAgent(
  taskText: string,
  cwd: string,
  ctx?: AgentRouterContext | null,
  opts: ClassifySpecialistAgentOptions = {},
): Promise<SpecialistAgentRouteResult | null> {
  const trimmedTask = typeof taskText === "string" ? taskText.trim() : "";
  if (!trimmedTask) {
    return null;
  }

  const resolvedCwd = cwd || ctx?.cwd || process.cwd();
  const config = resolveRouterDecisionConfig(resolvedCwd, opts.config);
  if (!config.enabled) {
    return null;
  }

  const pi = opts.pi ?? ctx?.pi ?? null;
  const now = opts.now ?? Date.now;
  const requestedAgent = typeof opts.requestedAgent === "string" ? opts.requestedAgent.trim() : "";

  let discovered: readonly AgentConfig[];
  try {
    discovered =
      opts.agents ??
      (opts.discoverAgentsFn ?? discoverAgents)(resolvedCwd, opts.agentScope ?? "both").agents;
  } catch (err) {
    log.warn("agent_router_discovery_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    recordAgentRouterOutcome(pi, { outcome: "fallback", nowMs: now() }, opts.stats);
    return null;
  }

  const built = buildSpecialistAgentChoiceQuestion(discovered);
  if (!built) {
    log.debug("agent_router_insufficient_agents", { count: discovered.length });
    return null;
  }

  const classifyFn: AgentRouterClassifyFn = opts.classifyFn ?? classifyDecision;
  let result: DecisionResult;
  try {
    result = await classifyFn(
      {
        cwd: resolvedCwd,
        modelRegistry: ctx?.modelRegistry,
        pi,
      },
      {
        state: {
          task: trimmedTask.slice(0, MAX_TASK_TEXT_CHARS),
        },
        questions: {
          [SPECIALIST_ROUTER_QUESTION_ID]: built.question,
        },
      },
      {
        config,
        pi,
        signal: opts.signal,
        note: "agent-router",
        stats: opts.stats,
        now,
        isFlagged: (answers) => {
          if (!requestedAgent) return false;
          const ans = answers[SPECIALIST_ROUTER_QUESTION_ID];
          return ans?.type === "choice" && ans.choice !== requestedAgent;
        },
      },
    );
  } catch (err) {
    log.warn("agent_router_classify_threw", {
      error: err instanceof Error ? err.message : String(err),
    });
    recordAgentRouterOutcome(pi, { outcome: "fallback", nowMs: now() }, opts.stats);
    return null;
  }

  if (!result.ok) {
    if (result.fallbackReason !== "disabled") {
      recordAgentRouterOutcome(pi, { outcome: "fallback", nowMs: now() }, opts.stats);
      log.warn("agent_router_fallback", {
        fallbackReason: result.fallbackReason,
        error: result.error,
        latencyMs: result.latencyMs,
      });
    } else {
      log.debug("agent_router_disabled");
    }
    return null;
  }

  const ans = result.answers[SPECIALIST_ROUTER_QUESTION_ID];
  if (
    !ans ||
    ans.type !== "choice" ||
    typeof ans.choice !== "string" ||
    !Object.prototype.hasOwnProperty.call(built.question.criteria, ans.choice)
  ) {
    log.warn("agent_router_invalid_choice", {
      provider: result.provider,
      model: result.model,
      choice: ans?.type === "choice" ? ans.choice : undefined,
    });
    recordAgentRouterOutcome(pi, { outcome: "fallback", nowMs: now() }, opts.stats);
    return null;
  }

  const confidence =
    typeof ans.confidence === "number" && Number.isFinite(ans.confidence)
      ? Math.max(0, Math.min(1, ans.confidence))
      : 0;
  const probabilities: Record<string, number> = { ...ans.probabilities };

  const verdict = formatRoutingHint(
    {
      agent: ans.choice,
      confidence,
      provider: result.provider,
      model: result.model,
    },
    requestedAgent || undefined,
  );

  const outcome =
    verdict.kind === "agree"
      ? "agree"
      : verdict.kind === "suggest"
        ? "suggest"
        : "classified";

  recordAgentRouterOutcome(
    pi,
    {
      outcome,
      suggestedAgent: ans.choice,
      confidence,
      attribution: verdict.attribution,
      nowMs: now(),
    },
    opts.stats,
  );

  log.info("agent_router_classified", {
    kind: verdict.kind,
    agent: ans.choice,
    ...(requestedAgent ? { requestedAgent } : {}),
    confidence,
    provider: result.provider,
    model: result.model,
    attribution: verdict.attribution,
    message: verdict.message,
    latencyMs: result.latencyMs,
  });

  return {
    agent: ans.choice,
    confidence,
    probabilities,
    provider: result.provider,
    model: result.model,
    attribution: verdict.attribution,
    message: verdict.message,
    latencyMs: result.latencyMs,
  };
}

/**
 * Non-blocking routing telemetry & hint observer for explicit subagent dispatches.
 *
 * Never mutates the caller's chosen `requestedAgent` or model overrides, never
 * throws, and skips silently when `decision_model_enabled` is false, inside
 * subagent children, or for internal-only reviewers.
 */
export async function observeSubagentRouting(
  requestedAgent: string,
  taskText: string,
  cwd: string,
  ctx?: AgentRouterContext | null,
  opts: ObserveSubagentRoutingOptions = {},
): Promise<RoutingHintVerdict | null> {
  try {
    if (process.env.PI_SUBAGENT_CHILD === "1" || opts.signal?.aborted) {
      opts.onVerdict?.(null);
      return null;
    }
    const cleanRequested = typeof requestedAgent === "string" ? requestedAgent.trim() : "";
    if (!cleanRequested || isInternalReviewerAgent(cleanRequested)) {
      opts.onVerdict?.(null);
      return null;
    }

    const route = await classifySpecialistAgent(taskText, cwd, ctx, {
      ...opts,
      requestedAgent: cleanRequested,
    });
    if (!route || opts.signal?.aborted) {
      opts.onVerdict?.(null);
      return null;
    }

    const verdict = formatRoutingHint(route, cleanRequested);
    const minConfidence =
      typeof opts.minConfidence === "number" &&
      Number.isFinite(opts.minConfidence) &&
      opts.minConfidence >= 0 &&
      opts.minConfidence <= 1
        ? opts.minConfidence
        : DEFAULT_ROUTER_MIN_CONFIDENCE;

    const pi = opts.pi ?? ctx?.pi ?? null;
    if (verdict.kind === "suggest" && verdict.confidence >= minConfidence) {
      log.info("agent_router_hint", {
        requestedAgent: cleanRequested,
        suggestedAgent: verdict.suggestedAgent,
        confidence: verdict.confidence,
        attribution: verdict.attribution,
        message: verdict.message,
      });
      try {
        pi?.events?.emit?.("agent-router:hint", verdict);
      } catch {
        /* listener unavailable */
      }
    } else if (verdict.kind === "agree") {
      log.debug("agent_router_agree", {
        requestedAgent: cleanRequested,
        confidence: verdict.confidence,
        attribution: verdict.attribution,
        message: verdict.message,
      });
      try {
        pi?.events?.emit?.("agent-router:verdict", verdict);
      } catch {
        /* listener unavailable */
      }
    }

    opts.onVerdict?.(verdict);
    return verdict;
  } catch (err) {
    log.warn("agent_router_observe_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    opts.onVerdict?.(null);
    return null;
  }
}
