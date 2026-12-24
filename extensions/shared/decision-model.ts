/**
 * Unified opt-in decision-model client (issue #1857).
 *
 * Evaluates typed `bool`, `choice`, and `score` questions against structured
 * state or text using either:
 * - Google's direct REST Decisions API (`POST https://generativelanguage.googleapis.com/v1beta/decisions`)
 *   when `provider === "google"` (authenticated via `x-goog-api-key` header,
 *   never via URL query parameter), or
 * - Pi 1.10's native `ctx.modelRegistry.classify()` for all other providers
 *   (OpenRouter, OpenCode, OpenAI, TypeSafe, Cloudflare Workers AI, Baseten,
 *   GitHub Copilot, local llama.cpp, etc.).
 *
 * Security & reliability invariants:
 * - Strictly opt-in (`decision_model_enabled: false` by default).
 * - Mandatory one-way secret redaction via `redactChatSecrets` over ALL input
 *   state and question strings before any external network call.
 * - Enforces `AbortController` + race timeout (`decision_model_timeout_ms`).
 * - Never throws into callers: returns a strict discriminated union so every
 *   consumer automatically falls back to its static code path on error,
 *   timeout, missing auth, or misconfiguration.
 * - Records token usage & USD cost into Pi session usage and maintains
 *   lightweight runtime counters exposed to PiDash `/api/decision-model`.
 *
 * Architecture-safe: zero runtime imports from `extensions/orchestrator/*`,
 * `@earendil-works/*`, or `typebox` (type-only imports only).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ClassifierAnswer,
  ClassifierApi,
  ClassifierBoolQuestion,
  ClassifierChoiceQuestion,
  ClassifierContext,
  ClassifierModel,
  ClassifierQuestion,
  ClassifierResult,
  ClassifierScoreQuestion,
  JsonObject,
  Usage,
} from "@earendil-works/pi-ai";
import { redactChatSecrets } from "./chat/chat-redact.ts";
import { createLogger } from "./logger.ts";
import { parseProviderModelSpec, type ModelRef } from "./model-fallback.ts";

const log = createLogger("decision-model");

export const GOOGLE_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_DECISION_MODEL_TIMEOUT_MS = 2500;
export const MIN_DECISION_MODEL_TIMEOUT_MS = 500;
export const MAX_DECISION_MODEL_TIMEOUT_MS = 30000;

const MAX_ERROR_LEN = 200;
const MAX_REDACT_DEPTH = 32;

// ── Public types ────────────────────────────────────────────────────

export type DecisionBoolQuestion = ClassifierBoolQuestion;
export type DecisionChoiceQuestion = ClassifierChoiceQuestion;
export type DecisionScoreQuestion = ClassifierScoreQuestion;
export type DecisionQuestion = ClassifierQuestion;

export interface DecisionBoolAnswer {
  type: "bool";
  probability: number;
  confidence?: number;
}

export interface DecisionChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface DecisionScoreAnswer {
  type: "score";
  score: number;
  confidence: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
}

export type DecisionAnswer = DecisionBoolAnswer | DecisionChoiceAnswer | DecisionScoreAnswer;

export interface DecisionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    totalFromProvider?: boolean;
  };
}

export type DecisionFallbackReason =
  | "disabled"
  | "unconfigured"
  | "invalid_request"
  | "missing_auth"
  | "model_not_found"
  | "unsupported_registry"
  | "timeout"
  | "aborted"
  | "http_error"
  | "network_error"
  | "invalid_response"
  | "provider_error";

export type DecisionResult =
  | {
      ok: true;
      provider: string;
      model: string;
      answers: Record<string, DecisionAnswer>;
      usage?: DecisionUsage;
      latencyMs: number;
    }
  | {
      ok: false;
      fallbackReason: DecisionFallbackReason;
      provider?: string;
      model?: string;
      error?: string;
      latencyMs: number;
    };

/**
 * Canonical attribution tag for decision-model consumer messages (approve/allow
 * as well as deny/block/warn/reject), identifying the exact `<provider>/<model>`
 * decision model used.
 */
export function formatDecisionModelAttribution(
  provider: string,
  model: string,
  outcome?: string,
): string {
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  const cleanModel = typeof model === "string" ? model.trim() : "";
  const label =
    cleanProvider && cleanModel
      ? cleanModel.toLowerCase().startsWith(`${cleanProvider.toLowerCase()}/`)
        ? cleanModel
        : `${cleanProvider}/${cleanModel}`
      : cleanModel || cleanProvider || "unknown";
  const cleanOutcome = typeof outcome === "string" ? outcome.trim() : "";
  return cleanOutcome ? `[decision-model: ${label} · ${cleanOutcome}]` : `[decision-model: ${label}]`;
}

export interface DecisionModelConfig {
  enabled: boolean;
  provider: string;
  modelId: string;
  timeoutMs: number;
}

export interface AdvisorPreGateStats {
  /** Number of advisor intervals skipped as clean by the decision-model pre-gate. */
  skippedClean: number;
  /** Number of advisor intervals escalated to the generative advisor_model. */
  escalated: number;
  /** Number of pre-gate errors/timeouts that fell back to the generative advisor_model. */
  fallbacks: number;
  /** Estimated generative advisor prompt tokens saved by skipping clean turns. */
  estimatedTokensSaved: number;
  /** Most recent pre-gate attribution tag (e.g. `[decision-model: provider/model · skip-clean]`). */
  lastAttribution: string | null;
  /** ISO timestamp of the most recent pre-gate decision. */
  lastDecisionAt: string | null;
}

export interface AgentRouterStats {
  /** Total specialist agent classifications completed. */
  classifications: number;
  /** Classifications where the suggested specialist matched the explicitly chosen agent. */
  agreements: number;
  /** Classifications where the router surfaced a non-blocking alternative suggestion. */
  suggestions: number;
  /** Router errors/timeouts that fell back cleanly to null. */
  fallbacks: number;
  /** Most recently suggested specialist agent name (non-sensitive identifier). */
  lastSuggestedAgent: string | null;
  /** Confidence (0..1) of the most recent classification. */
  lastConfidence: number | null;
  /** Most recent router attribution tag (e.g. `[decision-model: provider/model · route:ts-expert]`). */
  lastAttribution: string | null;
  /** ISO timestamp of the most recent router decision. */
  lastRoutedAt: string | null;
}

export type DecisionSecurityMetric =
  | "bash_call"
  | "bash_block"
  | "bash_fallback"
  | "injection_scan"
  | "injection_detected"
  | "injection_fallback";

export interface DecisionModelMemoryTelemetry {
  contradictionVerifications: number;
  contradictionsDetected: number;
  standingRejections: number;
  blockedInjectionWrites: number;
  skippedTrivialDreams: number;
  filteredNoiseProcedures: number;
  promotionClassifications: number;
}

export type DecisionModelMemoryTelemetryKey = keyof DecisionModelMemoryTelemetry;

export interface DecisionModelRuntimeStats {
  calls: number;
  flagged: number;
  fallbacks: number;
  avgLatencyMs: number;
  totalLatencyMs: number;
  totalInputTokens: number;
  totalTokens: number;
  costUsd: number;
  lastError: string | null;
  lastUpdatedAt: string | null;
  advisorPreGate: AdvisorPreGateStats;
  agentRouter: AgentRouterStats;
  /** Stage-B bash security decision-model evaluations completed. */
  bashCalls: number;
  /** Stage-B bash commands blocked/denied via decision model. */
  bashBlocks: number;
  /** Stage-B bash evaluations that fell back to static Stage B on error/timeout. */
  bashFallbacks: number;
  /** Untrusted tool outputs scanned for indirect prompt injection. */
  injectionScans: number;
  /** Untrusted tool outputs flagged for indirect prompt injection (prob >= 0.50). */
  injectionDetections: number;
  /** Indirect prompt-injection scans that fell back to static XML fencing on error/timeout. */
  injectionFallbacks: number;
  memoryTelemetry?: DecisionModelMemoryTelemetry;
}

export interface DecisionRequest {
  /** Structured state object or raw text string evaluated against all questions. */
  state: JsonObject | string;
  /** Typed decision questions keyed by caller-defined identifiers. */
  questions: Record<string, DecisionQuestion>;
}

export interface DecisionModelRegistryLike {
  getModelsOfType?: (type: "classifier", provider?: string) => readonly ClassifierModel<ClassifierApi>[];
  getModelOfType?: (type: "classifier", provider: string, modelId: string) => ClassifierModel<ClassifierApi> | undefined;
  findOfType?: (type: "classifier", provider: string, modelId: string) => ClassifierModel<ClassifierApi> | undefined;
  find?: (provider: string, modelId: string) => { provider?: string; id?: string; cost?: { input?: number; output?: number } } | undefined;
  getAll?: () => readonly { provider?: string; id?: string; cost?: { input?: number; output?: number } }[];
  classify?: (
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: { signal?: AbortSignal },
  ) => Promise<ClassifierResult>;
  getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
}

export interface PiAppendUsageLike {
  appendUsage: (record: {
    kind: string;
    provider: string;
    model: string;
    usage: Usage;
    note?: string;
  }) => void;
  events?: {
    emit?: (event: string, data?: unknown) => void;
  };
}

export interface DecisionCallContext {
  cwd?: string;
  modelRegistry?: DecisionModelRegistryLike | null;
  pi?: PiAppendUsageLike | null;
}

export type DecisionSettingsReader = (cwd: string, key: string) => unknown;

export type DecisionUsageRecorder = (
  pi: PiAppendUsageLike | null | undefined,
  record: {
    kind: string;
    provider?: unknown;
    model?: unknown;
    usage: unknown;
    note?: string;
  },
) => boolean;

export interface DecisionCallOptions {
  /** Override resolved settings (useful for tests or caller-specific timeouts). */
  config?: Partial<DecisionModelConfig>;
  /** Explicit Pi API handle for `appendUsage` and `pidash:decision-model-stats` events. */
  pi?: PiAppendUsageLike | null;
  /** Optional usage recorder override (defaults to registered `appendSessionUsage`). */
  recordUsage?: DecisionUsageRecorder;
  /** Optional caller abort signal chained with the internal timeout AbortController. */
  signal?: AbortSignal;
  /** Optional note attached to recorded session usage (e.g. subsystem name). */
  note?: string;
  /** Optional predicate to increment the `flagged` counter on positive matches. */
  isFlagged?: (answers: Record<string, DecisionAnswer>) => boolean;
  /** Optional isolated stats store (defaults to the shared process runtime store). */
  stats?: DecisionModelStatsStore;
  /** Optional fetch implementation override (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional environment override (for redaction and GEMINI_API_KEY lookup). */
  env?: NodeJS.ProcessEnv;
  /** Optional path to Pi's `auth.json` (for tests). */
  authJsonPath?: string;
  /** Optional Google Decisions endpoint override (for tests). */
  googleEndpoint?: string;
  /** Optional clock override (for deterministic tests). */
  now?: () => number;
}

// ── Injected runtime hooks (registered by orchestrator at boot) ─────

let registeredSettingsReader: DecisionSettingsReader | null = null;
let registeredUsageRecorder: DecisionUsageRecorder | null = null;
let registeredPi: PiAppendUsageLike | null = null;
let registeredFallbackModels: ((cwd: string) => readonly string[]) | null = null;
let registeredModelRegistryGetter: (() => DecisionModelRegistryLike | null | undefined) | null = null;

/**
 * Register orchestrator-layer `getSetting`, `appendSessionUsage`, `pi`, and
 * live `modelRegistry` hooks at startup without creating a static
 * `extensions/shared -> extensions/orchestrator` import cycle.
 */
export function registerDecisionModelRuntime(hooks: {
  getSetting?: DecisionSettingsReader | null;
  appendSessionUsage?: DecisionUsageRecorder | null;
  pi?: PiAppendUsageLike | null;
  getModelRegistry?: (() => DecisionModelRegistryLike | null | undefined) | null;
  /** `provider/model-id` specs to try after the decision model, in order (#2107). */
  getFallbackModels?: ((cwd: string) => readonly string[]) | null;
}): void {
  if ("getFallbackModels" in hooks) {
    registeredFallbackModels = hooks.getFallbackModels ?? null;
  }
  if ("getSetting" in hooks) {
    registeredSettingsReader = hooks.getSetting ?? null;
  }
  if ("appendSessionUsage" in hooks) {
    registeredUsageRecorder = hooks.appendSessionUsage ?? null;
  }
  if ("pi" in hooks) {
    registeredPi = hooks.pi ?? null;
  }
  if ("getModelRegistry" in hooks) {
    registeredModelRegistryGetter = hooks.getModelRegistry ?? null;
  }
}

// ── Runtime counters store ──────────────────────────────────────────

export interface DecisionModelStatsStore {
  recordSuccess(entry: {
    latencyMs: number;
    inputTokens: number;
    totalTokens: number;
    costUsd: number;
    flagged: boolean;
    nowMs: number;
  }): DecisionModelRuntimeStats;
  recordFallback(entry: {
    latencyMs: number;
    error: string;
    inputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
    nowMs: number;
  }): DecisionModelRuntimeStats;
  recordFlagged(count?: number, nowMs?: number): DecisionModelRuntimeStats;
  recordAdvisorPreGate(entry: {
    outcome: "skipped_clean" | "escalated" | "fallback";
    estimatedTokensSaved?: number;
    attribution?: string | null;
    nowMs?: number;
  }): DecisionModelRuntimeStats;
  recordAgentRouter(entry: {
    outcome: "classified" | "agree" | "suggest" | "fallback";
    suggestedAgent?: string | null;
    confidence?: number | null;
    attribution?: string | null;
    nowMs?: number;
  }): DecisionModelRuntimeStats;
  recordSecurityMetric(metric: DecisionSecurityMetric, count?: number, nowMs?: number): DecisionModelRuntimeStats;
  recordMemoryTelemetry(
    key: DecisionModelMemoryTelemetryKey,
    count?: number,
    nowMs?: number,
  ): DecisionModelRuntimeStats;
  snapshot(): DecisionModelRuntimeStats;
  reset(): void;
}

export function createEmptyAdvisorPreGateStats(): AdvisorPreGateStats {
  return {
    skippedClean: 0,
    escalated: 0,
    fallbacks: 0,
    estimatedTokensSaved: 0,
    lastAttribution: null,
    lastDecisionAt: null,
  };
}

export function createEmptyAgentRouterStats(): AgentRouterStats {
  return {
    classifications: 0,
    agreements: 0,
    suggestions: 0,
    fallbacks: 0,
    lastSuggestedAgent: null,
    lastConfidence: null,
    lastAttribution: null,
    lastRoutedAt: null,
  };
}

export function createEmptyDecisionModelMemoryTelemetry(): DecisionModelMemoryTelemetry {
  return {
    contradictionVerifications: 0,
    contradictionsDetected: 0,
    standingRejections: 0,
    blockedInjectionWrites: 0,
    skippedTrivialDreams: 0,
    filteredNoiseProcedures: 0,
    promotionClassifications: 0,
  };
}

export function createEmptyDecisionModelStats(): DecisionModelRuntimeStats {
  return {
    calls: 0,
    flagged: 0,
    fallbacks: 0,
    avgLatencyMs: 0,
    totalLatencyMs: 0,
    totalInputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    lastError: null,
    lastUpdatedAt: null,
    advisorPreGate: createEmptyAdvisorPreGateStats(),
    agentRouter: createEmptyAgentRouterStats(),
    bashCalls: 0,
    bashBlocks: 0,
    bashFallbacks: 0,
    injectionScans: 0,
    injectionDetections: 0,
    injectionFallbacks: 0,
    memoryTelemetry: createEmptyDecisionModelMemoryTelemetry(),
  };
}

/** Sanitize an error message before storing or returning so keys/secrets never leak. */
export function sanitizeDecisionError(error: unknown, env?: NodeJS.ProcessEnv): string {
  const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
  const singleLine = raw.replace(/\s+/g, " ").trim() || "unknown error";
  const redacted = redactChatSecrets(singleLine, { env: env ?? process.env });
  return redacted.length > MAX_ERROR_LEN ? `${redacted.slice(0, MAX_ERROR_LEN - 1)}…` : redacted;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonNegativeInt(value: unknown): number {
  return Math.floor(finiteNonNegative(value));
}

function sanitizeShortLabel(value: unknown, maxLen = 160): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const cleaned = sanitizeDecisionError(value);
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function sanitizeAgentIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeConfidence(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 10000) / 10000;
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : null;
}

function sanitizeAdvisorPreGateStats(raw: unknown): AdvisorPreGateStats {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyAdvisorPreGateStats();
  }
  const r = raw as Record<string, unknown>;
  return {
    skippedClean: nonNegativeInt(r.skippedClean),
    escalated: nonNegativeInt(r.escalated),
    fallbacks: nonNegativeInt(r.fallbacks),
    estimatedTokensSaved: nonNegativeInt(r.estimatedTokensSaved),
    lastAttribution: sanitizeShortLabel(r.lastAttribution),
    lastDecisionAt: sanitizeIsoTimestamp(r.lastDecisionAt),
  };
}

function sanitizeAgentRouterStats(raw: unknown): AgentRouterStats {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyAgentRouterStats();
  }
  const r = raw as Record<string, unknown>;
  return {
    classifications: nonNegativeInt(r.classifications),
    agreements: nonNegativeInt(r.agreements),
    suggestions: nonNegativeInt(r.suggestions),
    fallbacks: nonNegativeInt(r.fallbacks),
    lastSuggestedAgent: sanitizeAgentIdentifier(r.lastSuggestedAgent),
    lastConfidence: sanitizeConfidence(r.lastConfidence),
    lastAttribution: sanitizeShortLabel(r.lastAttribution),
    lastRoutedAt: sanitizeIsoTimestamp(r.lastRoutedAt),
  };
}

export function sanitizeDecisionModelMemoryTelemetry(raw: unknown): DecisionModelMemoryTelemetry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyDecisionModelMemoryTelemetry();
  }
  const r = raw as Record<string, unknown>;
  return {
    contradictionVerifications: nonNegativeInt(r.contradictionVerifications),
    contradictionsDetected: nonNegativeInt(r.contradictionsDetected),
    standingRejections: nonNegativeInt(r.standingRejections),
    blockedInjectionWrites: nonNegativeInt(r.blockedInjectionWrites),
    skippedTrivialDreams: nonNegativeInt(r.skippedTrivialDreams),
    filteredNoiseProcedures: nonNegativeInt(r.filteredNoiseProcedures),
    promotionClassifications: nonNegativeInt(r.promotionClassifications),
  };
}

/** Validate and normalize a runtime stats payload (safe across WS/API boundaries). */
export function sanitizeDecisionModelStats(raw: unknown): DecisionModelRuntimeStats | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const calls = nonNegativeInt(r.calls);
  const flagged = nonNegativeInt(r.flagged);
  const fallbacks = nonNegativeInt(r.fallbacks);
  const totalLatencyMs = finiteNonNegative(r.totalLatencyMs);
  const avgLatencyMs =
    calls > 0
      ? Math.round((totalLatencyMs > 0 ? totalLatencyMs / calls : finiteNonNegative(r.avgLatencyMs)) * 100) / 100
      : 0;
  const totalInputTokens = nonNegativeInt(r.totalInputTokens);
  const totalTokens = Math.max(totalInputTokens, nonNegativeInt(r.totalTokens));
  const costUsd = Math.round(finiteNonNegative(r.costUsd) * 1e9) / 1e9;
  const lastError =
    typeof r.lastError === "string" && r.lastError.trim()
      ? sanitizeDecisionError(r.lastError)
      : null;
  const lastUpdatedAt = sanitizeIsoTimestamp(r.lastUpdatedAt);
  const bashCalls = nonNegativeInt(r.bashCalls);
  const bashBlocks = nonNegativeInt(r.bashBlocks);
  const bashFallbacks = nonNegativeInt(r.bashFallbacks);
  const injectionScans = nonNegativeInt(r.injectionScans);
  const injectionDetections = nonNegativeInt(r.injectionDetections);
  const injectionFallbacks = nonNegativeInt(r.injectionFallbacks);
  const memoryTelemetry = sanitizeDecisionModelMemoryTelemetry(r.memoryTelemetry);

  return {
    calls,
    flagged,
    fallbacks,
    avgLatencyMs,
    totalLatencyMs,
    totalInputTokens,
    totalTokens,
    costUsd,
    lastError,
    lastUpdatedAt,
    advisorPreGate: sanitizeAdvisorPreGateStats(r.advisorPreGate),
    agentRouter: sanitizeAgentRouterStats(r.agentRouter),
    bashCalls,
    bashBlocks,
    bashFallbacks,
    injectionScans,
    injectionDetections,
    injectionFallbacks,
    memoryTelemetry,
  };
}

/** Aggregate multiple per-session runtime stats into a single summary snapshot. */
export function aggregateDecisionModelStats(
  items: Iterable<Partial<DecisionModelRuntimeStats> | null | undefined>,
): DecisionModelRuntimeStats {
  const agg = createEmptyDecisionModelStats();
  const aggMem = agg.memoryTelemetry!;
  let latestMs = -1;
  let latestAdvisorMs = -1;
  let latestRouterMs = -1;
  for (const item of items) {
    if (!item) continue;
    const s = sanitizeDecisionModelStats(item);
    if (!s) continue;
    agg.calls += s.calls;
    agg.flagged += s.flagged;
    agg.fallbacks += s.fallbacks;
    agg.totalLatencyMs += s.totalLatencyMs > 0 ? s.totalLatencyMs : s.avgLatencyMs * s.calls;
    agg.totalInputTokens += s.totalInputTokens;
    agg.totalTokens += s.totalTokens;
    agg.costUsd = Math.round((agg.costUsd + s.costUsd) * 1e9) / 1e9;
    agg.bashCalls += s.bashCalls;
    agg.bashBlocks += s.bashBlocks;
    agg.bashFallbacks += s.bashFallbacks;
    agg.injectionScans += s.injectionScans;
    agg.injectionDetections += s.injectionDetections;
    agg.injectionFallbacks += s.injectionFallbacks;
    const m = s.memoryTelemetry;
    if (m) {
      aggMem.contradictionVerifications += m.contradictionVerifications;
      aggMem.contradictionsDetected += m.contradictionsDetected;
      aggMem.standingRejections += m.standingRejections;
      aggMem.blockedInjectionWrites += m.blockedInjectionWrites;
      aggMem.skippedTrivialDreams += m.skippedTrivialDreams;
      aggMem.filteredNoiseProcedures += m.filteredNoiseProcedures;
      aggMem.promotionClassifications += m.promotionClassifications;
    }
    const parsedMs = s.lastUpdatedAt ? Date.parse(s.lastUpdatedAt) : Number.NaN;
    if (Number.isFinite(parsedMs) && parsedMs >= latestMs) {
      latestMs = parsedMs;
      agg.lastUpdatedAt = s.lastUpdatedAt;
      if (s.lastError !== null) {
        agg.lastError = s.lastError;
      }
    } else if (agg.lastError === null && s.lastError !== null) {
      agg.lastError = s.lastError;
    }

    agg.advisorPreGate.skippedClean += s.advisorPreGate.skippedClean;
    agg.advisorPreGate.escalated += s.advisorPreGate.escalated;
    agg.advisorPreGate.fallbacks += s.advisorPreGate.fallbacks;
    agg.advisorPreGate.estimatedTokensSaved += s.advisorPreGate.estimatedTokensSaved;
    const advMs = s.advisorPreGate.lastDecisionAt ? Date.parse(s.advisorPreGate.lastDecisionAt) : Number.NaN;
    if (Number.isFinite(advMs) && advMs >= latestAdvisorMs) {
      latestAdvisorMs = advMs;
      agg.advisorPreGate.lastDecisionAt = s.advisorPreGate.lastDecisionAt;
      if (s.advisorPreGate.lastAttribution !== null) {
        agg.advisorPreGate.lastAttribution = s.advisorPreGate.lastAttribution;
      }
    } else if (agg.advisorPreGate.lastAttribution === null && s.advisorPreGate.lastAttribution !== null) {
      agg.advisorPreGate.lastAttribution = s.advisorPreGate.lastAttribution;
    }

    agg.agentRouter.classifications += s.agentRouter.classifications;
    agg.agentRouter.agreements += s.agentRouter.agreements;
    agg.agentRouter.suggestions += s.agentRouter.suggestions;
    agg.agentRouter.fallbacks += s.agentRouter.fallbacks;
    const routerMs = s.agentRouter.lastRoutedAt ? Date.parse(s.agentRouter.lastRoutedAt) : Number.NaN;
    if (Number.isFinite(routerMs) && routerMs >= latestRouterMs) {
      latestRouterMs = routerMs;
      agg.agentRouter.lastRoutedAt = s.agentRouter.lastRoutedAt;
      if (s.agentRouter.lastSuggestedAgent !== null) {
        agg.agentRouter.lastSuggestedAgent = s.agentRouter.lastSuggestedAgent;
        agg.agentRouter.lastConfidence = s.agentRouter.lastConfidence;
      }
      if (s.agentRouter.lastAttribution !== null) {
        agg.agentRouter.lastAttribution = s.agentRouter.lastAttribution;
      }
    } else {
      if (agg.agentRouter.lastSuggestedAgent === null && s.agentRouter.lastSuggestedAgent !== null) {
        agg.agentRouter.lastSuggestedAgent = s.agentRouter.lastSuggestedAgent;
        agg.agentRouter.lastConfidence = s.agentRouter.lastConfidence;
      }
      if (agg.agentRouter.lastAttribution === null && s.agentRouter.lastAttribution !== null) {
        agg.agentRouter.lastAttribution = s.agentRouter.lastAttribution;
      }
    }
  }
  agg.avgLatencyMs = agg.calls > 0 ? Math.round((agg.totalLatencyMs / agg.calls) * 100) / 100 : 0;
  return agg;
}

export function createDecisionModelStatsStore(): DecisionModelStatsStore {
  let state = createEmptyDecisionModelStats();

  const snapshot = (): DecisionModelRuntimeStats => ({
    ...state,
    advisorPreGate: { ...state.advisorPreGate },
    agentRouter: { ...state.agentRouter },
    memoryTelemetry: { ...(state.memoryTelemetry ?? createEmptyDecisionModelMemoryTelemetry()) },
  });

  return {
    recordSuccess({ latencyMs, inputTokens, totalTokens, costUsd, flagged, nowMs }) {
      state.calls += 1;
      if (flagged) state.flagged += 1;
      const safeLatency = finiteNonNegative(latencyMs);
      state.totalLatencyMs += safeLatency;
      state.avgLatencyMs = Math.round((state.totalLatencyMs / state.calls) * 100) / 100;
      const safeIn = nonNegativeInt(inputTokens);
      const safeTot = Math.max(safeIn, nonNegativeInt(totalTokens));
      state.totalInputTokens += safeIn;
      state.totalTokens += safeTot;
      state.costUsd = Math.round((state.costUsd + finiteNonNegative(costUsd)) * 1e9) / 1e9;
      state.lastUpdatedAt = new Date(nowMs).toISOString();
      return snapshot();
    },
    recordFallback({ latencyMs, error, inputTokens, totalTokens, costUsd, nowMs }) {
      state.calls += 1;
      state.fallbacks += 1;
      const safeLatency = finiteNonNegative(latencyMs);
      state.totalLatencyMs += safeLatency;
      state.avgLatencyMs = Math.round((state.totalLatencyMs / state.calls) * 100) / 100;
      if (inputTokens) state.totalInputTokens += nonNegativeInt(inputTokens);
      if (totalTokens || inputTokens) {
        state.totalTokens += Math.max(nonNegativeInt(inputTokens), nonNegativeInt(totalTokens));
      }
      if (costUsd) {
        state.costUsd = Math.round((state.costUsd + finiteNonNegative(costUsd)) * 1e9) / 1e9;
      }
      state.lastError = sanitizeDecisionError(error);
      state.lastUpdatedAt = new Date(nowMs).toISOString();
      return snapshot();
    },
    recordFlagged(count = 1, nowMs = Date.now()) {
      const inc = nonNegativeInt(count);
      if (inc > 0) {
        state.flagged += inc;
        state.lastUpdatedAt = new Date(nowMs).toISOString();
      }
      return snapshot();
    },
    recordAdvisorPreGate({ outcome, estimatedTokensSaved, attribution, nowMs = Date.now() }) {
      const iso = new Date(nowMs).toISOString();
      if (outcome === "skipped_clean") {
        state.advisorPreGate.skippedClean += 1;
        state.advisorPreGate.estimatedTokensSaved += nonNegativeInt(estimatedTokensSaved);
      } else if (outcome === "escalated") {
        state.advisorPreGate.escalated += 1;
      } else {
        state.advisorPreGate.fallbacks += 1;
      }
      const cleanAttr = sanitizeShortLabel(attribution);
      if (cleanAttr) state.advisorPreGate.lastAttribution = cleanAttr;
      state.advisorPreGate.lastDecisionAt = iso;
      state.lastUpdatedAt = iso;
      return snapshot();
    },
    recordAgentRouter({ outcome, suggestedAgent, confidence, attribution, nowMs = Date.now() }) {
      const iso = new Date(nowMs).toISOString();
      if (outcome === "fallback") {
        state.agentRouter.fallbacks += 1;
      } else {
        state.agentRouter.classifications += 1;
        if (outcome === "agree") state.agentRouter.agreements += 1;
        else if (outcome === "suggest") state.agentRouter.suggestions += 1;
      }
      const cleanAgent = sanitizeAgentIdentifier(suggestedAgent);
      if (cleanAgent) {
        state.agentRouter.lastSuggestedAgent = cleanAgent;
        state.agentRouter.lastConfidence = sanitizeConfidence(confidence);
      }
      const cleanAttr = sanitizeShortLabel(attribution);
      if (cleanAttr) state.agentRouter.lastAttribution = cleanAttr;
      state.agentRouter.lastRoutedAt = iso;
      state.lastUpdatedAt = iso;
      return snapshot();
    },
    recordSecurityMetric(metric, count = 1, nowMs = Date.now()) {
      const inc = nonNegativeInt(count);
      if (inc > 0) {
        switch (metric) {
          case "bash_call":
            state.bashCalls += inc;
            break;
          case "bash_block":
            state.bashBlocks += inc;
            break;
          case "bash_fallback":
            state.bashFallbacks += inc;
            break;
          case "injection_scan":
            state.injectionScans += inc;
            break;
          case "injection_detected":
            state.injectionDetections += inc;
            break;
          case "injection_fallback":
            state.injectionFallbacks += inc;
            break;
        }
        state.lastUpdatedAt = new Date(nowMs).toISOString();
      }
      return snapshot();
    },
    recordMemoryTelemetry(key, count = 1, nowMs = Date.now()) {
      const inc = nonNegativeInt(count);
      if (!state.memoryTelemetry) {
        state.memoryTelemetry = createEmptyDecisionModelMemoryTelemetry();
      }
      if (inc > 0) {
        state.memoryTelemetry[key] += inc;
        state.lastUpdatedAt = new Date(nowMs).toISOString();
      }
      return snapshot();
    },
    snapshot,
    reset() {
      state = createEmptyDecisionModelStats();
    },
  };
}

const defaultStatsStore = createDecisionModelStatsStore();

/** Return a snapshot of the current process's decision-model runtime counters. */
export function getDecisionModelStats(): DecisionModelRuntimeStats {
  return defaultStatsStore.snapshot();
}

/** Reset the current process's decision-model runtime counters (tests / session reset). */
export function resetDecisionModelStats(): void {
  defaultStatsStore.reset();
}

/** Increment the flagged counter after a caller interprets a decision-model answer as flagged. */
export function recordDecisionModelFlagged(
  pi?: PiAppendUsageLike | null,
  count = 1,
): DecisionModelRuntimeStats {
  const snap = defaultStatsStore.recordFlagged(count);
  emitStatsEvent(pi ?? registeredPi, snap);
  return snap;
}

/** Increment a memory/dream/skill decision telemetry counter and emit live stats to PiDash. */
export function recordDecisionModelMemoryTelemetry(
  key: DecisionModelMemoryTelemetryKey,
  pi?: PiAppendUsageLike | null,
  count = 1,
  statsStore?: DecisionModelStatsStore,
): DecisionModelRuntimeStats {
  const targetStore = statsStore ?? defaultStatsStore;
  const snap = targetStore.recordMemoryTelemetry(key, count);
  emitStatsEvent(pi ?? registeredPi, snap);
  return snap;
}

/** Record an advisor pre-gate outcome and broadcast updated stats to PiDash. */
export function recordAdvisorPreGateOutcome(
  pi: PiAppendUsageLike | null | undefined,
  entry: {
    outcome: "skipped_clean" | "escalated" | "fallback";
    estimatedTokensSaved?: number;
    attribution?: string | null;
    nowMs?: number;
  },
  store: DecisionModelStatsStore = defaultStatsStore,
): DecisionModelRuntimeStats {
  const snap = store.recordAdvisorPreGate(entry);
  emitStatsEvent(pi, snap);
  return snap;
}

/** Record a specialist agent router outcome and broadcast updated stats to PiDash. */
export function recordAgentRouterOutcome(
  pi: PiAppendUsageLike | null | undefined,
  entry: {
    outcome: "classified" | "agree" | "suggest" | "fallback";
    suggestedAgent?: string | null;
    confidence?: number | null;
    attribution?: string | null;
    nowMs?: number;
  },
  store: DecisionModelStatsStore = defaultStatsStore,
): DecisionModelRuntimeStats {
  const snap = store.recordAgentRouter(entry);
  emitStatsEvent(pi, snap);
  return snap;
}

/** Increment a security-specific decision-model counter (Stage-B bash / prompt injection) and notify PiDash. */
export function recordDecisionModelSecurityMetric(
  metric: DecisionSecurityMetric,
  pi?: PiAppendUsageLike | null,
  count = 1,
  statsStore: DecisionModelStatsStore = defaultStatsStore,
): DecisionModelRuntimeStats {
  const snap = statsStore.recordSecurityMetric(metric, count);
  emitStatsEvent(pi, snap);
  return snap;
}

function emitStatsEvent(pi: PiAppendUsageLike | null | undefined, snap: DecisionModelRuntimeStats): void {
  try {
    pi?.events?.emit?.("pidash:decision-model-stats", snap);
  } catch {
    /* pidash listener unavailable */
  }
}

// ── Config resolution ───────────────────────────────────────────────

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return undefined;
}

export function clampDecisionTimeoutMs(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_DECISION_MODEL_TIMEOUT_MS;
  return Math.max(MIN_DECISION_MODEL_TIMEOUT_MS, Math.min(MAX_DECISION_MODEL_TIMEOUT_MS, Math.round(n)));
}

/**
 * Resolve effective decision-model configuration from registered project/global
 * settings (when booted under orchestrator) or environment variables.
 */
export function resolveDecisionModelConfig(
  cwd: string = process.cwd(),
  overrides?: Partial<DecisionModelConfig>,
  env: NodeJS.ProcessEnv = process.env,
): DecisionModelConfig {
  let enabled = false;
  let provider = "";
  let modelId = "";
  let timeoutMs = DEFAULT_DECISION_MODEL_TIMEOUT_MS;

  if (registeredSettingsReader) {
    try {
      enabled = Boolean(registeredSettingsReader(cwd, "decision_model_enabled"));
      const p = registeredSettingsReader(cwd, "decision_model_provider");
      provider = typeof p === "string" ? p.trim() : "";
      const m = registeredSettingsReader(cwd, "decision_model_id");
      modelId = typeof m === "string" ? m.trim() : "";
      timeoutMs = clampDecisionTimeoutMs(registeredSettingsReader(cwd, "decision_model_timeout_ms"));
    } catch (err) {
      log.warn("settings_read_failed", { error: sanitizeDecisionError(err, env) });
    }
  } else {
    const envEnabled = parseBoolEnv(env.PI_DECISION_MODEL_ENABLED);
    if (envEnabled !== undefined) enabled = envEnabled;
    if (typeof env.PI_DECISION_MODEL_PROVIDER === "string") {
      provider = env.PI_DECISION_MODEL_PROVIDER.trim();
    }
    if (typeof env.PI_DECISION_MODEL_ID === "string") {
      modelId = env.PI_DECISION_MODEL_ID.trim();
    }
    if (typeof env.PI_DECISION_MODEL_TIMEOUT_MS === "string") {
      timeoutMs = clampDecisionTimeoutMs(env.PI_DECISION_MODEL_TIMEOUT_MS);
    }
  }

  if (overrides) {
    if (typeof overrides.enabled === "boolean") enabled = overrides.enabled;
    if (typeof overrides.provider === "string") provider = overrides.provider.trim();
    if (typeof overrides.modelId === "string") modelId = overrides.modelId.trim();
    if (overrides.timeoutMs !== undefined) timeoutMs = clampDecisionTimeoutMs(overrides.timeoutMs);
  }

  return { enabled, provider, modelId, timeoutMs };
}

// ── Pre-egress secret redaction ─────────────────────────────────────

function redactUnknownValue(
  value: unknown,
  env: NodeJS.ProcessEnv,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") {
    return redactChatSecrets(value, { env });
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return "[REDACTED:MAX_DEPTH]";
  }
  if (seen.has(value)) {
    return "[REDACTED:CIRCULAR]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, env, seen, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactUnknownValue(v, env, seen, depth + 1);
  }
  return out;
}

/**
 * Redact secrets across `state` (both recursively on leaf strings and across
 * the serialized JSON text so key-value JSON rules like `"api_key": "..."` catch
 * non-prefixed secrets too).
 */
export function redactDecisionState(
  state: JsonObject | string,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; object: JsonObject } {
  if (typeof state === "string") {
    const redactedText = redactChatSecrets(state, { env });
    return { text: redactedText, object: { input: redactedText } };
  }
  const leafRedacted = redactUnknownValue(state, env, new WeakSet(), 0);
  let serialized: string;
  try {
    serialized = JSON.stringify(leafRedacted);
  } catch {
    serialized = String(leafRedacted);
  }
  const redactedJson = redactChatSecrets(serialized, { env });
  try {
    const parsed = JSON.parse(redactedJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { text: redactedJson, object: parsed as JsonObject };
    }
  } catch {
    /* truncation marker made JSON unparsable — wrap redacted string safely */
  }
  return { text: redactedJson, object: { input: redactedJson } };
}

/**
 * Detect whether a question ID or choice key contains secret material, including
 * underscore-delimited forms of arbitrary length (e.g. `q_sk-proj-...`,
 * `opt_sk-proj-...`, `a_b_..._ghp_<36>_v2`, `a_..._github_pat_...`) where `_`
 * (a regex word char) would otherwise suppress `\b`.
 *
 * Runs in O(N) time via at most 4 bounded `redactChatSecrets` passes over:
 * 1. The raw key (catches exact env literals and non-underscore-prefixed tokens).
 * 2. Single underscore-split segments (`w=1`: catches `sk-proj-...`, `AIza...`, etc.).
 * 3. Adjacent 2-segment windows (`w=2`: catches 1-underscore tokens like `ghp_<36>`, `glpat_...`, `npm_...`).
 * 4. Adjacent 3-segment windows (`w=3`: catches 2-underscore tokens like `github_pat_...`).
 */
function containsSecretInIdentifier(key: string, env: NodeJS.ProcessEnv): boolean {
  if (!key) return false;
  if (redactChatSecrets(key, { env }) !== key) return true;
  if (!key.includes("_")) return false;

  const parts = key.split("_").filter((p) => p.length > 0);
  if (parts.length === 0) return false;

  for (const width of [1, 2, 3]) {
    if (parts.length < width) continue;
    const windows: string[] = [];
    for (let i = 0; i <= parts.length - width; i += 1) {
      windows.push(width === 1 ? parts[i] : parts.slice(i, i + width).join("_"));
    }
    const candidate = windows.join(" ");
    if (redactChatSecrets(candidate, { env }) !== candidate) return true;
  }
  return false;
}

function scrubIdentifierKey(key: string, env: NodeJS.ProcessEnv): string {
  const direct = redactChatSecrets(key, { env });
  if (direct !== key) return direct;
  if (containsSecretInIdentifier(key, env)) return "[REDACTED]";
  return key;
}

/**
 * Redact secrets in identifier keys (question IDs, choice keys, agent names),
 * including underscore-delimited tokens of arbitrary length where regex `\b` does not fire.
 */
export function redactDecisionKey(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return scrubIdentifierKey(key, env);
}

function allocateUniqueKey(base: string, used: Set<string>): string {
  const clean = base.length > 0 ? base : "[REDACTED]";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let idx = 2;
  while (used.has(`${clean}#${idx}`)) {
    idx += 1;
  }
  const unique = `${clean}#${idx}`;
  used.add(unique);
  return unique;
}

/** Redact secrets inside all question IDs, instructions, choice keys, and criteria strings. */
export function redactDecisionQuestions(
  questions: Record<string, DecisionQuestion>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, DecisionQuestion> {
  const out: Record<string, DecisionQuestion> = {};
  const usedQuestionKeys = new Set<string>();
  for (const [id, q] of Object.entries(questions)) {
    const safeId = allocateUniqueKey(scrubIdentifierKey(id, env), usedQuestionKeys);
    const instructions = redactChatSecrets(q.instructions, { env });
    if (q.type === "bool") {
      out[safeId] = {
        type: "bool",
        instructions,
        criteria: {
          true: redactChatSecrets(q.criteria?.true ?? "", { env }),
          false: redactChatSecrets(q.criteria?.false ?? "", { env }),
        },
      };
    } else if (q.type === "choice") {
      const criteria: Record<string, string> = {};
      const usedChoiceKeys = new Set<string>();
      for (const [choiceKey, desc] of Object.entries(q.criteria)) {
        const safeChoiceKey = allocateUniqueKey(scrubIdentifierKey(choiceKey, env), usedChoiceKeys);
        criteria[safeChoiceKey] = redactChatSecrets(desc, { env });
      }
      out[safeId] = {
        type: "choice",
        instructions,
        criteria,
      };
    } else {
      out[safeId] = {
        type: "score",
        instructions,
        criteria: q.criteria.map((level) => redactChatSecrets(level, { env })),
      };
    }
  }
  return out;
}

// ── Google API key resolution (auth.json / GEMINI_API_KEY) ──────────

function readGoogleKeyFromAuthJson(authJsonPath: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    if (!fs.existsSync(authJsonPath)) return undefined;
    const raw = fs.readFileSync(authJsonPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const entry = parsed.google;
    if (typeof entry === "string" && entry.trim() && !entry.trim().startsWith("!")) {
      return entry.trim();
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (rec.type === undefined || rec.type === "api_key") {
        const key = typeof rec.key === "string" ? rec.key.trim() : "";
        if (!key || key.startsWith("!")) return undefined;
        // Support Pi auth.json env-var-name indirection (e.g. "GEMINI_API_KEY")
        if (/^[A-Z][A-Z0-9_]*$/.test(key) && typeof env[key] === "string" && env[key]!.trim()) {
          return env[key]!.trim();
        }
        return key;
      }
    }
  } catch (err) {
    log.debug("auth_json_read_failed", { error: sanitizeDecisionError(err, env) });
  }
  return undefined;
}

export async function resolveGoogleDecisionApiKey(
  modelRegistry: DecisionModelRegistryLike | null | undefined,
  opts: { env?: NodeJS.ProcessEnv; authJsonPath?: string } = {},
): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  if (typeof modelRegistry?.getApiKeyForProvider === "function") { // pragma: allowlist secret
    try {
      const resolved = await modelRegistry.getApiKeyForProvider("google");
      if (typeof resolved === "string" && resolved.trim()) {
        return resolved.trim();
      }
    } catch (err) {
      log.debug("registry_google_key_lookup_failed", { error: sanitizeDecisionError(err, env) });
    }
  }

  const defaultAgentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const authPath = opts.authJsonPath ?? path.join(defaultAgentDir, "auth.json");
  const fromAuthJson = readGoogleKeyFromAuthJson(authPath, env);
  if (fromAuthJson) return fromAuthJson;

  const fromEnv = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : ""; // pragma: allowlist secret
  return fromEnv || undefined;
}

// ── Google Decisions REST adapter ───────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeGoogleModelId(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.startsWith("google/") ? trimmed.slice("google/".length) : trimmed;
}

function toGoogleWireQuestions(questions: Record<string, DecisionQuestion>): Record<string, unknown> {
  const wire: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "bool") {
      const trueDesc = q.criteria?.true?.trim() ?? "";
      const falseDesc = q.criteria?.false?.trim() ?? "";
      const criteria: Record<string, string> = {};
      if (trueDesc) criteria.true_description = trueDesc;
      if (falseDesc) criteria.false_description = falseDesc;
      wire[id] = {
        type: "noul",
        instructions: q.instructions,
        ...(Object.keys(criteria).length > 0 ? { criteria } : {}),
      };
    } else if (q.type === "choice") {
      wire[id] = {
        type: "choice",
        instructions: q.instructions,
        criteria: q.criteria,
      };
    } else {
      wire[id] = {
        type: "score",
        instructions: q.instructions,
        criteria: q.criteria,
      };
    }
  }
  return wire;
}

/**
 * Dynamically resolve per-million token pricing from Pi's live `modelRegistry`
 * (`getModelsOfType("classifier")`, `getModelOfType`/`findOfType`, and `find`/`getAll`
 * including user `models.json` entries). Never hardcodes model names or prices;
 * returns `null` when the model is absent from the live registry so callers record
 * exact token counts with `$0` cost.
 */
export function resolveCatalogClassifierPricing(
  modelRegistry: DecisionModelRegistryLike | null | undefined,
  provider: string,
  modelId: string,
): { inputPerMillion: number; outputPerMillion: number } | null {
  if (!modelRegistry) return null;

  type PricedModelLike = {
    provider?: string;
    id?: string;
    cost?: { input?: number; output?: number };
  };

  const provLower = provider.trim().toLowerCase();
  const rawLower = modelId.trim().toLowerCase();
  const bareLower = rawLower.includes("/") ? rawLower.slice(rawLower.lastIndexOf("/") + 1) : rawLower;
  const prefixedLower = provLower && bareLower ? `${provLower}/${bareLower}` : "";
  if (!bareLower) return null;

  const hasValidCost = (m: PricedModelLike | undefined): m is PricedModelLike & { cost: { input: number; output?: number } } =>
    Boolean(
      m?.cost &&
        typeof m.cost.input === "number" &&
        Number.isFinite(m.cost.input) &&
        m.cost.input >= 0,
    );

  const pickBest = (candidates: readonly PricedModelLike[]): (PricedModelLike & { cost: { input: number; output?: number } }) | undefined => {
    const valid = candidates.filter(hasValidCost);
    return valid.find((m) => m.cost.input > 0 || (typeof m.cost.output === "number" && m.cost.output > 0)) ?? valid[0];
  };

  const searchList = (list: readonly PricedModelLike[]): { inputPerMillion: number; outputPerMillion: number } | null => {
    if (!Array.isArray(list) || list.length === 0) return null;
    // Tier 1: exact provider + exact id (or bare id)
    const tier1 = list.filter(
      (m) =>
        typeof m?.provider === "string" &&
        typeof m?.id === "string" &&
        m.provider.toLowerCase() === provLower &&
        (m.id.toLowerCase() === rawLower || m.id.toLowerCase() === bareLower),
    );
    // Tier 2: any provider carrying `<provider>/<id>` (e.g. OpenRouter catalog id)
    const tier2 = prefixedLower
      ? list.filter((m) => typeof m?.id === "string" && m.id.toLowerCase() === prefixedLower)
      : [];
    // Tier 3: any provider carrying exact bare `<id>` or suffix `/<id>`
    const tier3 = list.filter(
      (m) =>
        typeof m?.id === "string" &&
        (m.id.toLowerCase() === bareLower || m.id.toLowerCase().endsWith(`/${bareLower}`)),
    );
    const matched = pickBest(tier1) ?? pickBest(tier2) ?? pickBest(tier3);
    if (!matched) return null;
    return {
      inputPerMillion: finiteNonNegative(matched.cost.input),
      outputPerMillion: finiteNonNegative(matched.cost.output),
    };
  };

  // 1. Direct classifier lookup / classifier catalog
  try {
    const directClassifier =
      modelRegistry.getModelOfType?.("classifier", provider, modelId) ??
      modelRegistry.findOfType?.("classifier", provider, modelId) ??
      (bareLower !== rawLower
        ? modelRegistry.getModelOfType?.("classifier", provider, bareLower) ??
          modelRegistry.findOfType?.("classifier", provider, bareLower)
        : undefined);
    if (hasValidCost(directClassifier) && (directClassifier.cost.input > 0 || finiteNonNegative(directClassifier.cost.output) > 0)) {
      return {
        inputPerMillion: finiteNonNegative(directClassifier.cost.input),
        outputPerMillion: finiteNonNegative(directClassifier.cost.output),
      };
    }
  } catch {
    /* ignore registry lookup errors */
  }

  try {
    const classifiers = modelRegistry.getModelsOfType?.("classifier") ?? [];
    const fromClassifiers = searchList(classifiers);
    if (fromClassifiers) return fromClassifiers;
  } catch {
    /* ignore catalog errors */
  }

  // 2. Fallback to general live registry (`find` / `getAll`, including user `models.json` definitions)
  try {
    const directAny =
      modelRegistry.find?.(provider, modelId) ??
      (bareLower !== rawLower ? modelRegistry.find?.(provider, bareLower) : undefined);
    if (hasValidCost(directAny)) {
      return {
        inputPerMillion: finiteNonNegative(directAny.cost.input),
        outputPerMillion: finiteNonNegative(directAny.cost.output),
      };
    }
  } catch {
    /* ignore find errors */
  }

  try {
    const allModels = modelRegistry.getAll?.() ?? [];
    const fromAll = searchList(allModels);
    if (fromAll) return fromAll;
  } catch {
    /* ignore getAll errors */
  }

  return null;
}

function parseGoogleUsage(
  rawUsage: unknown,
  modelRegistry: DecisionModelRegistryLike | null | undefined,
  provider: string,
  modelId: string,
): DecisionUsage | undefined {
  if (!isRecord(rawUsage)) return undefined;
  const input = nonNegativeInt(rawUsage.total_input_tokens ?? rawUsage.input_tokens);
  const output = nonNegativeInt(rawUsage.total_output_tokens ?? rawUsage.output_tokens);
  const reportedTotal = nonNegativeInt(rawUsage.total_tokens);
  const totalTokens = reportedTotal > 0 ? reportedTotal : input + output;

  const rawCost = isRecord(rawUsage.cost) ? rawUsage.cost : undefined;
  const reportedTotalCost =
    typeof rawCost?.total === "number" && Number.isFinite(rawCost.total) && rawCost.total >= 0
      ? rawCost.total
      : typeof rawCost?.total_usd === "number" && Number.isFinite(rawCost.total_usd) && rawCost.total_usd >= 0
        ? rawCost.total_usd
        : typeof rawUsage.cost_usd === "number" && Number.isFinite(rawUsage.cost_usd) && rawUsage.cost_usd >= 0
          ? rawUsage.cost_usd
          : null;
  const hasReportedCost = reportedTotalCost !== null;

  if (totalTokens === 0 && input === 0 && output === 0 && !hasReportedCost) return undefined;

  if (hasReportedCost) {
    const costInput = finiteNonNegative(rawCost?.input);
    const costOutput = finiteNonNegative(rawCost?.output);
    const costCacheRead = finiteNonNegative(rawCost?.cacheRead);
    const costCacheWrite = finiteNonNegative(rawCost?.cacheWrite);
    const costTotal = Math.round(reportedTotalCost * 1e9) / 1e9;
    return {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: {
        input: costInput > 0 ? costInput : costTotal,
        output: costOutput,
        cacheRead: costCacheRead,
        cacheWrite: costCacheWrite,
        total: costTotal,
        ...(rawCost?.totalFromProvider === true ? { totalFromProvider: true } : {}),
      },
    };
  }

  const pricing = resolveCatalogClassifierPricing(modelRegistry, provider, modelId);
  if (!pricing) {
    log.debug("google_decision_pricing_unavailable", { provider, modelId, input, output, totalTokens });
  }
  const inputCost = pricing ? Math.round(((input / 1_000_000) * pricing.inputPerMillion) * 1e9) / 1e9 : 0;
  const outputCost = pricing ? Math.round(((output / 1_000_000) * pricing.outputPerMillion) * 1e9) / 1e9 : 0;
  const totalCost = Math.round((inputCost + outputCost) * 1e9) / 1e9;
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: {
      input: inputCost,
      output: outputCost,
      cacheRead: 0,
      cacheWrite: 0,
      total: totalCost,
    },
  };
}

function requireUnitInterval(label: string, value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} returned invalid ${field}`);
  }
  return value;
}

function parseProbMap(
  label: string,
  value: unknown,
  field: string,
  allowedKeys?: Record<string, unknown>,
): Record<string, number> {
  if (!isRecord(value)) throw new Error(`${label} returned invalid ${field}`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (allowedKeys && !Object.prototype.hasOwnProperty.call(allowedKeys, k)) {
      throw new Error(`${label} returned unknown key "${k}" in ${field}`);
    }
    out[k] = requireUnitInterval(label, v, `${field}.${k}`);
  }
  return out;
}

/** Validate a normalized answer payload against the declared question schema and bounds. */
function validateDecisionAnswer(
  label: string,
  id: string,
  q: DecisionQuestion,
  ans: unknown,
): DecisionAnswer {
  if (!isRecord(ans)) {
    throw new Error(`${label} missing answer for "${id}"`);
  }
  if (q.type === "bool") {
    if (ans.type !== "bool" && ans.type !== "noul") {
      throw new Error(`${label} returned non-bool answer for "${id}"`);
    }
    const prob = ans.type === "noul" ? ans.noul : ans.probability;
    const probability = requireUnitInterval(label, prob, `probability for "${id}"`);
    const confidence =
      ans.confidence !== undefined
        ? requireUnitInterval(label, ans.confidence, `confidence for "${id}"`)
        : undefined;
    return {
      type: "bool",
      probability,
      ...(confidence !== undefined ? { confidence } : {}),
    };
  }
  if (q.type === "choice") {
    if (ans.type !== "choice" || typeof ans.choice !== "string") {
      throw new Error(`${label} returned invalid choice answer for "${id}"`);
    }
    if (!Object.prototype.hasOwnProperty.call(q.criteria, ans.choice)) {
      throw new Error(`${label} returned unknown choice "${ans.choice}" for "${id}"`);
    }
    const confidence = requireUnitInterval(label, ans.confidence, `confidence for "${id}"`);
    const probabilities = parseProbMap(label, ans.probabilities, `probabilities for "${id}"`, q.criteria);
    return {
      type: "choice",
      choice: ans.choice,
      probabilities,
      confidence,
    };
  }
  if (ans.type !== "score" || typeof ans.score !== "number" || !Number.isFinite(ans.score)) {
    throw new Error(`${label} returned invalid score answer for "${id}"`);
  }
  const maxScore = Math.max(0, q.criteria.length - 1);
  if (ans.score < 0 || ans.score > maxScore) {
    throw new Error(`${label} returned out-of-range score ${ans.score} for "${id}"`);
  }
  const confidence = requireUnitInterval(label, ans.confidence, `confidence for "${id}"`);
  const probabilities =
    ans.probabilities !== undefined
      ? parseProbMap(label, ans.probabilities, `probabilities for "${id}"`)
      : undefined;
  let legend: Record<string, string> | undefined;
  if (isRecord(ans.legend)) {
    legend = {};
    for (const [k, v] of Object.entries(ans.legend)) {
      if (typeof v === "string") legend[k] = v;
    }
  }
  return {
    type: "score",
    score: ans.score,
    confidence,
    ...(probabilities ? { probabilities } : {}),
    ...(legend ? { legend } : {}),
  };
}

function parseGoogleAnswers(
  rawAnswers: unknown,
  questions: Record<string, DecisionQuestion>,
): Record<string, DecisionAnswer> {
  if (!isRecord(rawAnswers)) {
    throw new Error("Google Decisions response missing answers map");
  }
  const parsed: Record<string, DecisionAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    parsed[id] = validateDecisionAnswer("Google Decisions", id, q, rawAnswers[id]);
  }
  return parsed;
}

// ── Usage recording bridge ──────────────────────────────────────────

function normalizePiUsage(raw: Usage | DecisionUsage | undefined): DecisionUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = nonNegativeInt(raw.input);
  const output = nonNegativeInt(raw.output);
  const cacheRead = nonNegativeInt(raw.cacheRead);
  const cacheWrite = nonNegativeInt(raw.cacheWrite);
  const derivedTotal = input + output + cacheRead + cacheWrite;
  const reportedTotal = nonNegativeInt(raw.totalTokens);
  const totalTokens = reportedTotal > 0 ? reportedTotal : derivedTotal;
  const c = raw.cost;
  const costInput = finiteNonNegative(c?.input);
  const costOutput = finiteNonNegative(c?.output);
  const costCacheRead = finiteNonNegative(c?.cacheRead);
  const costCacheWrite = finiteNonNegative(c?.cacheWrite);
  const costTotal = finiteNonNegative(c?.total) || costInput + costOutput + costCacheRead + costCacheWrite;
  if (totalTokens === 0 && costTotal === 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costCacheRead,
      cacheWrite: costCacheWrite,
      total: costTotal,
      ...(c?.totalFromProvider === true ? { totalFromProvider: true } : {}),
    },
  };
}

function recordUsageToSession(
  pi: PiAppendUsageLike | null | undefined,
  recorder: DecisionUsageRecorder | undefined,
  provider: string,
  model: string,
  usage: DecisionUsage | undefined,
  note: string | undefined,
): void {
  if (!pi || !usage) return;
  const fn = recorder ?? registeredUsageRecorder;
  if (fn) {
    try {
      fn(pi, {
        kind: "decision",
        provider,
        model,
        usage,
        ...(note ? { note } : {}),
      });
    } catch (err) {
      log.warn("usage_recorder_failed", { error: sanitizeDecisionError(err) });
    }
    return;
  }
  if (typeof pi.appendUsage === "function") {
    try {
      pi.appendUsage({
        kind: "decision",
        provider,
        model,
        usage,
        ...(note ? { note } : {}),
      });
      pi.events?.emit?.("pidash:usage-recorded", {
        kind: "decision",
        provider,
        model,
        costTotal: usage.cost.total,
      });
    } catch (err) {
      log.warn("append_usage_failed", { error: sanitizeDecisionError(err) });
    }
  }
}

// ── Timeout / Abort helper ──────────────────────────────────────────

interface TimeoutGuard {
  controller: AbortController;
  isTimedOut: () => boolean;
  race: <T>(promise: Promise<T>) => Promise<T>;
  cleanup: () => void;
}

function createTimeoutGuard(timeoutMs: number, externalSignal?: AbortSignal): TimeoutGuard {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new Error("aborted"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let rejectTimeout: ((err: Error) => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  // Avoid unhandled rejection if the main promise settles before timeout fires.
  timeoutPromise.catch(() => {});

  timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`decision model timed out after ${timeoutMs}ms`);
    controller.abort(err);
    rejectTimeout?.(err);
  }, timeoutMs);

  return {
    controller,
    isTimedOut: () => timedOut,
    race<T>(promise: Promise<T>): Promise<T> {
      return Promise.race([promise, timeoutPromise]);
    },
    cleanup(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

function validateRequest(
  request: DecisionRequest | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!request || typeof request !== "object") return "missing decision request";
  if (request.state === undefined || request.state === null) return "missing decision state";
  if (!isRecord(request.questions) || Object.keys(request.questions).length === 0) {
    return "decision request must include at least one question";
  }
  for (const [id, q] of Object.entries(request.questions)) {
    if (!id.trim()) return "decision question key must be non-empty";
    if (containsSecretInIdentifier(id, env)) {
      return "decision question key contains sensitive secret material";
    }
    if (!q || typeof q !== "object") return `invalid question "${id}"`;
    if (typeof q.instructions !== "string" || !q.instructions.trim()) {
      return `question "${id}" must have non-empty instructions`;
    }
    if (q.type === "choice") {
      if (!isRecord(q.criteria) || Object.keys(q.criteria).length < 2) {
        return `choice question "${id}" requires at least 2 criteria options`;
      }
      for (const [choiceKey, desc] of Object.entries(q.criteria)) {
        if (!choiceKey.trim()) {
          return `choice question "${id}" has an empty option key`;
        }
        if (containsSecretInIdentifier(choiceKey, env)) {
          return `choice question "${id}" contains sensitive secret material in option key`;
        }
        if (typeof desc !== "string") {
          return `choice question "${id}" option "${choiceKey}" description must be a string`;
        }
      }
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2) {
        return `score question "${id}" requires at least 2 rubric levels`;
      }
      for (let i = 0; i < q.criteria.length; i += 1) {
        if (typeof q.criteria[i] !== "string" || !q.criteria[i].trim()) {
          return `score question "${id}" level ${i} must be a non-empty string`;
        }
      }
    } else if (q.type === "bool") {
      if (
        !isRecord(q.criteria) ||
        typeof q.criteria.true !== "string" ||
        typeof q.criteria.false !== "string"
      ) {
        return `bool question "${id}" requires string true/false criteria`;
      }
    } else {
      return `unsupported question type for "${id}"`;
    }
  }
  return null;
}

function looksLikeAuthError(message: string): boolean {
  return /\b(401|403|api[-_ ]?key|unauthoriz|forbidden|authentication|credential|no auth|missing.*key)\b/i.test(
    message,
  );
}

/** How long to skip requests for a key whose billing account is over its spending limit. */
const SPENDING_CAP_PAUSE_MS = 5 * 60_000;
const spendingCapPauses = new Map<string, { until: number; error: string }>();

/** Unlike a rate limit, a spending cap does not clear by itself, so asking again only adds delay. */
function isSpendingCapError(status: number, message: string): boolean {
  return status === 429 && /spending (?:cap|limit)/i.test(message);
}

// ── Main entry point ────────────────────────────────────────────────

/** Failures of the model itself; the request is fine and another model may answer it. */
const MODEL_FAILURES: ReadonlySet<DecisionFallbackReason> = new Set([
  "missing_auth",
  "model_not_found",
  "http_error",
  "network_error",
  "provider_error",
  "invalid_response",
]);

/** Fallback chain entries that can act as decision models. Chat models cannot. */
function decisionFallbackModels(
  cwd: string,
  registry: DecisionModelRegistryLike | null | undefined,
  own: DecisionModelConfig,
): ModelRef[] {
  if (!registeredFallbackModels || !own.enabled) return [];
  try {
    return registeredFallbackModels(cwd).flatMap((spec) => {
      const ref = parseProviderModelSpec(spec);
      if (!ref || (ref.provider === own.provider && ref.model === own.modelId)) return [];
      const classifier =
        registry?.getModelOfType?.("classifier", ref.provider, ref.model) ??
        registry?.findOfType?.("classifier", ref.provider, ref.model);
      return classifier ? [ref] : [];
    });
  } catch (err) {
    log.debug("decision_model_fallbacks_unavailable", { error: sanitizeDecisionError(err) });
    return [];
  }
}

/**
 * Evaluate typed decision questions against redacted state using the configured
 * decision model, then the usable entries of the shared fallback chain (#2107). All
 * attempts share one `decision_model_timeout_ms`, so a fallback never makes a caller wait
 * longer. NEVER throws; returns `{ ok: false, fallbackReason }` on any disabled state,
 * misconfiguration, missing auth, timeout, HTTP error, or malformed response so callers
 * seamlessly fall back to static logic.
 */
export async function classifyDecision(
  ctx: DecisionCallContext | null | undefined,
  request: DecisionRequest,
  opts: DecisionCallOptions = {},
): Promise<DecisionResult> {
  const now = opts.now ?? Date.now;
  const cwd = ctx?.cwd ?? process.cwd();
  const config = resolveDecisionModelConfig(cwd, opts.config, opts.env ?? process.env);
  const registry = ctx && "modelRegistry" in ctx ? ctx.modelRegistry : registeredModelRegistryGetter?.();
  const fallbacks = decisionFallbackModels(cwd, registry, config);

  let result = await classifyWithModel(ctx, request, opts);
  let spentMs = result.latencyMs;
  for (const next of fallbacks) {
    if (result.ok || !MODEL_FAILURES.has(result.fallbackReason)) break;
    const remainingMs = config.timeoutMs - spentMs;
    if (remainingMs < MIN_DECISION_MODEL_TIMEOUT_MS) break;
    log.warn("decision_model_next_model", {
      from: `${result.provider}/${result.model}`,
      to: `${next.provider}/${next.model}`,
      reason: result.fallbackReason,
    });
    result = await classifyWithModel(ctx, request, {
      ...opts,
      config: { ...opts.config, provider: next.provider, modelId: next.model, timeoutMs: remainingMs },
    }, now() + remainingMs);
    spentMs += result.latencyMs;
    result = { ...result, latencyMs: spentMs };
  }
  return result;
}

/** `deadline` (in `opts.now` time) also counts the checks and redaction before the request. */
async function classifyWithModel(
  ctx: DecisionCallContext | null | undefined,
  request: DecisionRequest,
  opts: DecisionCallOptions,
  deadline?: number,
): Promise<DecisionResult> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const env = opts.env ?? process.env;
  const cwd = ctx?.cwd ?? process.cwd();
  const hasExplicitPi = "pi" in opts || (ctx !== null && ctx !== undefined && "pi" in ctx);
  const pi = hasExplicitPi ? (opts.pi ?? ctx?.pi ?? null) : registeredPi;
  const hasExplicitRegistry = ctx !== null && ctx !== undefined && "modelRegistry" in ctx;
  const resolvedRegistry = hasExplicitRegistry
    ? (ctx?.modelRegistry ?? null)
    : (registeredModelRegistryGetter?.() ?? null);
  const statsStore = opts.stats ?? defaultStatsStore;

  const fail = (
    fallbackReason: DecisionFallbackReason,
    error: string,
    recordInStats = true,
    billedUsage?: DecisionUsage,
    provider?: string,
    model?: string,
  ): DecisionResult => {
    const latencyMs = Math.max(0, now() - startedAt);
    const safeError = sanitizeDecisionError(error, env);
    if (billedUsage && provider && model) {
      recordUsageToSession(pi, opts.recordUsage, provider, model, billedUsage, opts.note);
    }
    if (recordInStats) {
      const snap = statsStore.recordFallback({
        latencyMs,
        error: safeError,
        inputTokens: billedUsage?.input,
        totalTokens: billedUsage?.totalTokens,
        costUsd: billedUsage?.cost.total,
        nowMs: now(),
      });
      emitStatsEvent(pi, snap);
      log.warn("decision_model_fallback", {
        fallbackReason,
        provider: provider || undefined,
        model: model || undefined,
        latencyMs,
        error: safeError,
      });
    } else {
      log.debug("decision_model_skipped", { fallbackReason });
    }
    return {
      ok: false,
      fallbackReason,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      error: safeError,
      latencyMs,
    };
  };

  try {
    const config = resolveDecisionModelConfig(cwd, opts.config, env);
    if (!config.enabled) {
      return fail(
        "disabled",
        "decision model is disabled",
        false,
        undefined,
        config.provider || undefined,
        config.modelId || undefined,
      );
    }
    if (!config.provider || !config.modelId) {
      return fail(
        "unconfigured",
        "decision_model_provider and decision_model_id must both be configured",
        true,
        undefined,
        config.provider,
        config.modelId,
      );
    }

    const validationError = validateRequest(request, env);
    if (validationError) {
      return fail("invalid_request", validationError, true, undefined, config.provider, config.modelId);
    }

    // Mandatory pre-egress secret redaction before ANY external network call.
    const redactedState = redactDecisionState(request.state, env);
    const redactedQuestions = redactDecisionQuestions(request.questions, env);

    const provider = config.provider.toLowerCase();
    const timeoutMs = config.timeoutMs;
    const guard = createTimeoutGuard(
      deadline === undefined ? timeoutMs : Math.max(1, deadline - now()),
      opts.signal,
    );

    try {
      if (provider === "google") {
        const googleModelId = normalizeGoogleModelId(config.modelId);
        let apiKey: string | undefined;
        try {
          apiKey = await guard.race(
            resolveGoogleDecisionApiKey(resolvedRegistry, {
              env,
              authJsonPath: opts.authJsonPath,
            }),
          );
        } catch (err) {
          if (guard.isTimedOut()) {
            return fail(
              "timeout",
              `Google API key lookup timed out after ${timeoutMs}ms`,
              true,
              undefined,
              provider,
              googleModelId,
            );
          }
          if (guard.controller.signal.aborted) {
            return fail("aborted", "Google API key lookup aborted", true, undefined, provider, googleModelId);
          }
          return fail("missing_auth", sanitizeDecisionError(err, env), true, undefined, provider, googleModelId);
        }
        if (!apiKey) {
          return fail(
            "missing_auth",
            "missing Google API key (auth.json or GEMINI_API_KEY)",
            true,
            undefined,
            provider,
            googleModelId,
          );
        }

        const pause = spendingCapPauses.get(apiKey);
        if (pause && now() < pause.until) {
          return fail("http_error", pause.error, true, undefined, provider, googleModelId);
        }
        spendingCapPauses.delete(apiKey);

        const endpoint = opts.googleEndpoint ?? GOOGLE_DECISIONS_ENDPOINT;
        // Safety assertion: API key must never travel in URL query string.
        const parsedUrl = new URL(endpoint);
        parsedUrl.searchParams.delete("key");

        const fetchFn = opts.fetchImpl ?? globalThis.fetch;
        if (typeof fetchFn !== "function") {
          return fail("network_error", "fetch API unavailable", true, undefined, provider, googleModelId);
        }

        const wireBody = {
          model: googleModelId,
          input: redactedState.text,
          questions: toGoogleWireQuestions(redactedQuestions),
        };

        log.debug("decision_model_google_request", {
          model: googleModelId,
          questionCount: Object.keys(redactedQuestions).length,
          timeoutMs,
        });

        let response: Response;
        try {
          response = await guard.race(
            fetchFn(parsedUrl.toString(), {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
              },
              body: JSON.stringify(wireBody),
              signal: guard.controller.signal,
            }),
          );
        } catch (err) {
          if (guard.isTimedOut()) {
            return fail("timeout", `Google Decisions request timed out after ${timeoutMs}ms`, true, undefined, provider, googleModelId);
          }
          if (guard.controller.signal.aborted) {
            return fail("aborted", "Google Decisions request aborted", true, undefined, provider, googleModelId);
          }
          return fail("network_error", sanitizeDecisionError(err, env), true, undefined, provider, googleModelId);
        }

        if (!response.ok) {
          let errDetail = `HTTP ${response.status}`;
          try {
            const errBody = await guard.race(response.text());
            if (errBody) {
              try {
                const parsedErr = JSON.parse(errBody) as { error?: { message?: string; code?: string } };
                const msg = parsedErr?.error?.message;
                if (typeof msg === "string" && msg.trim()) {
                  errDetail = `HTTP ${response.status}: ${msg.trim()}`;
                }
              } catch {
                errDetail = `HTTP ${response.status}: ${errBody.slice(0, 120)}`;
              }
            }
          } catch {
            if (guard.isTimedOut()) {
              return fail(
                "timeout",
                `Google Decisions error response timed out after ${timeoutMs}ms (HTTP ${response.status})`,
                true,
                undefined,
                provider,
                googleModelId,
              );
            }
            if (guard.controller.signal.aborted) {
              return fail(
                "aborted",
                `Google Decisions error response aborted (HTTP ${response.status})`,
                true,
                undefined,
                provider,
                googleModelId,
              );
            }
            /* ignore non-timeout body read errors */
          }
          const reason: DecisionFallbackReason =
            response.status === 401 || response.status === 403 ? "missing_auth" : "http_error";
          if (isSpendingCapError(response.status, errDetail)) {
            spendingCapPauses.set(apiKey, { until: now() + SPENDING_CAP_PAUSE_MS, error: errDetail });
          }
          return fail(reason, errDetail, true, undefined, provider, googleModelId);
        }

        let body: unknown;
        try {
          body = await guard.race(response.json());
        } catch (err) {
          if (guard.isTimedOut()) {
            return fail("timeout", `Google Decisions response timed out after ${timeoutMs}ms`, true, undefined, provider, googleModelId);
          }
          return fail("invalid_response", `invalid JSON response: ${sanitizeDecisionError(err, env)}`, true, undefined, provider, googleModelId);
        }

        if (!isRecord(body)) {
          return fail("invalid_response", "Google Decisions returned non-object response", true, undefined, provider, googleModelId);
        }

        // Parse usage before answers so billed tokens are still recorded even on malformed answers.
        const usage = parseGoogleUsage(body.usage, resolvedRegistry, provider, googleModelId);
        let answers: Record<string, DecisionAnswer>;
        try {
          answers = parseGoogleAnswers(body.answers, redactedQuestions);
        } catch (err) {
          return fail("invalid_response", sanitizeDecisionError(err, env), true, usage, provider, googleModelId);
        }

        const latencyMs = Math.max(0, now() - startedAt);
        recordUsageToSession(pi, opts.recordUsage, provider, googleModelId, usage, opts.note);
        const flagged = safeEvalFlagged(opts.isFlagged, answers);
        const snap = statsStore.recordSuccess({
          latencyMs,
          inputTokens: usage?.input ?? 0,
          totalTokens: usage?.totalTokens ?? 0,
          costUsd: usage?.cost.total ?? 0,
          flagged,
          nowMs: now(),
        });
        emitStatsEvent(pi, snap);
        log.info("decision_model_completed", {
          provider,
          model: googleModelId,
          latencyMs,
          inputTokens: usage?.input ?? 0,
          costUsd: usage?.cost.total ?? 0,
          flagged,
        });
        return {
          ok: true,
          provider,
          model: googleModelId,
          answers,
          ...(usage ? { usage } : {}),
          latencyMs,
        };
      }

      // Non-Google providers: delegate to Pi 1.10 native `ctx.modelRegistry.classify()`.
      const registry = resolvedRegistry;
      if (!registry || typeof registry.classify !== "function") {
        return fail(
          "unsupported_registry",
          "ctx.modelRegistry.classify() is not available",
          true,
          undefined,
          provider,
          config.modelId,
        );
      }

      const classifierModel =
        registry.getModelOfType?.("classifier", config.provider, config.modelId) ??
        registry.findOfType?.("classifier", config.provider, config.modelId);
      if (!classifierModel) {
        return fail(
          "model_not_found",
          `classifier model not found in registry: ${config.provider}/${config.modelId}`,
          true,
          undefined,
          config.provider,
          config.modelId,
        );
      }

      log.debug("decision_model_registry_request", {
        provider: config.provider,
        model: config.modelId,
        questionCount: Object.keys(redactedQuestions).length,
        timeoutMs,
      });

      let result: ClassifierResult;
      try {
        result = await guard.race(
          registry.classify(
            classifierModel,
            {
              state: redactedState.object,
              questions: redactedQuestions,
            },
            { signal: guard.controller.signal },
          ),
        );
      } catch (err) {
        if (guard.isTimedOut()) {
          return fail(
            "timeout",
            `classifier request timed out after ${timeoutMs}ms`,
            true,
            undefined,
            config.provider,
            config.modelId,
          );
        }
        if (guard.controller.signal.aborted) {
          return fail("aborted", "classifier request aborted", true, undefined, config.provider, config.modelId);
        }
        return fail(
          "provider_error",
          sanitizeDecisionError(err, env),
          true,
          undefined,
          config.provider,
          config.modelId,
        );
      }

      if (!result || typeof result !== "object") {
        return fail("invalid_response", "classifier returned empty result", true, undefined, config.provider, config.modelId);
      }

      const usage = normalizePiUsage(result.usage);

      if (result.stopReason === "aborted") {
        const reason: DecisionFallbackReason = guard.isTimedOut() ? "timeout" : "aborted";
        return fail(
          reason,
          result.errorMessage || (guard.isTimedOut() ? `classifier timed out after ${timeoutMs}ms` : "classifier aborted"),
          true,
          usage,
          config.provider,
          config.modelId,
        );
      }
      if (result.stopReason === "error") {
        const msg = result.errorMessage || "classifier returned error";
        const reason: DecisionFallbackReason = looksLikeAuthError(msg) ? "missing_auth" : "provider_error";
        return fail(reason, msg, true, usage, config.provider, config.modelId);
      }

      // Verify all requested questions received valid, in-range typed answers.
      const answers: Record<string, DecisionAnswer> = {};
      try {
        for (const [id, q] of Object.entries(redactedQuestions)) {
          const ans: ClassifierAnswer | undefined = result.answers?.[id];
          answers[id] = validateDecisionAnswer("classifier", id, q, ans);
        }
      } catch (err) {
        return fail(
          "invalid_response",
          sanitizeDecisionError(err, env),
          true,
          usage,
          config.provider,
          config.modelId,
        );
      }

      const latencyMs = Math.max(0, now() - startedAt);
      recordUsageToSession(pi, opts.recordUsage, config.provider, config.modelId, usage, opts.note);
      const flagged = safeEvalFlagged(opts.isFlagged, answers);
      const snap = statsStore.recordSuccess({
        latencyMs,
        inputTokens: usage?.input ?? 0,
        totalTokens: usage?.totalTokens ?? 0,
        costUsd: usage?.cost.total ?? 0,
        flagged,
        nowMs: now(),
      });
      emitStatsEvent(pi, snap);
      log.info("decision_model_completed", {
        provider: config.provider,
        model: config.modelId,
        latencyMs,
        inputTokens: usage?.input ?? 0,
        costUsd: usage?.cost.total ?? 0,
        flagged,
      });

      return {
        ok: true,
        provider: config.provider,
        model: config.modelId,
        answers,
        ...(usage ? { usage } : {}),
        latencyMs,
      };
    } finally {
      guard.cleanup();
    }
  } catch (err) {
    // Ultimate safety net: classifyDecision must NEVER throw into callers.
    return fail("provider_error", sanitizeDecisionError(err, env), true);
  }
}

function safeEvalFlagged(
  predicate: ((answers: Record<string, DecisionAnswer>) => boolean) | undefined,
  answers: Record<string, DecisionAnswer>,
): boolean {
  if (typeof predicate !== "function") return false;
  try {
    return predicate(answers) === true;
  } catch (err) {
    log.debug("is_flagged_predicate_threw", { error: sanitizeDecisionError(err) });
    return false;
  }
}
