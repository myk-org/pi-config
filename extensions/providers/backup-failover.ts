/**
 * Opt-in pre-stream backup-model automatic failover (#1580).
 *
 * Strictly disabled by default (`backup_model_failover_enabled: false`).
 * When explicitly enabled with a non-empty ordered `backup_models` list
 * (`["provider/model-id", ...]`), handles transient pre-stream provider errors
 * (HTTP 408/429/5xx, rate limits, quota/overload, connection/timeout failures)
 * that occur BEFORE any assistant content or tool call starts streaming.
 *
 * With `auto_resume_after_limit`, a plan that is used up (`plan-limits:reached`) is handled too, also
 * in the middle of the work: the next backup model goes on until the limit resets. Without a usable
 * backup model the session waits for the reset (`limit-wait.ts`).
 *
 * Safety invariants:
 * - Zero behavior change when both settings are `false`.
 * - Never retries mid-stream (once any text/thinking/toolCall output started), except at a plan limit.
 * - Never fails over on genuine context-window overflow (delegates to compaction).
 * - Filters backup candidates by registry availability (auth-configured), image
 *   input capability (when context contains images), and `< 90%` context-window fit.
 * - Clamps thinking level safely for the backup model without overwriting saved
 *   per-model thinking preferences.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "../shared/logger.js";
import {
  assistantMessageHasOutput,
  isGenuineContextOverflowError,
  isStreamedContentUpdate,
  JOB_MODEL_FALLBACK_ENV,
  parseProviderModelSpec,
} from "../shared/model-fallback.js";
import { isPlanLimitError, PLAN_LIMIT_REACHED_EVENT, type PlanLimitReached } from "../shared/plan-limits.js";
import { getSetting } from "../orchestrator/project-settings.js";
import {
  clampSavedThinkingLevel,
  isThinkingLevel,
  modelThinkingKey,
  type RuntimeModel,
  type SavedThinkingLevel,
} from "./last-thinking-level.js";
import { clockTime, createLimitWait, nextAttemptAt } from "./limit-wait.js";

export { assistantMessageHasOutput, isGenuineContextOverflowError, parseProviderModelSpec };

const defaultLog = createLogger("providers");

/** Default cooldown (minutes) before auto-returning from a backup model to primary (`0` = sticky). */
export const DEFAULT_FAILOVER_COOLDOWN_MINUTES = 10;

/** Max allowed failover cooldown (minutes = 24 hours). */
export const MAX_FAILOVER_COOLDOWN_MINUTES = 1440;

/** Candidate context-fit ceiling: estimated context tokens must be strictly `< 90%` of candidate `contextWindow`. */
export const DEFAULT_MAX_CONTEXT_FIT_RATIO = 0.9;

/** Conservative fallback token estimate per image block when exact usage tokens are unavailable. */
export const IMAGE_TOKEN_ESTIMATE = 1200;

/** Fallback characters-per-token divisor for conservative token estimation. */
const CHARS_PER_TOKEN = 4;

const TRANSIENT_PRE_STREAM_ERROR_PATTERNS: readonly RegExp[] = [
  // HTTP 408 / 429 / 5xx (including 500, 502, 503, 504, 529 overloaded).
  /^\s*(?:408|429|5\d\d)(?=$|[\s:({\[])(?!\s*tokens?\b)/i,
  /^\s*(?:[a-z_][\w.-]*error|error)\s*:\s*(?:408|429|5\d\d)(?=$|[\s:({\[])(?!\s*tokens?\b)/i,
  /\bhttp(?:\/\d(?:\.\d)?)?\s+(?:(?:status|error)(?:\s+code)?\s*[:=]?\s*)?(?:408|429|5\d\d)\b/i,
  /(?:"|\b)(?:http[\s_-]*)?(?:status(?:[\s_-]*code)?|code)"?\s*(?:[:=]|\s)\s*"?(?:408|429|5\d\d)"?(?!\d)/i,
  /\b(?:error|failed|failure)\s*(?:with\s+(?:http\s+|status(?:\s+code)?\s+)?|[:=\-]\s*|\(\s*(?:http\s+)?|\[\s*(?:http\s+)?)(?:408|429|5\d\d)\b(?!\s*tokens?\b)/i,
  // Rate limits, overload, quota/capacity, server outages.
  /(?<![a-z0-9])rate[\s_-]*limit/i,
  /\btoo\s+many\s+requests\b/i,
  /(?<![a-z0-9])(?:tpm|rpm|tpd|rpd)(?![a-z0-9])/i,
  /\b(?:tokens?|requests?)\s+per\s+(?:minute|min|day|second|hour)\b/i,
  /(?<![a-z0-9])(?:overloaded(?:_error)?|service[\s_-]*unavailable|bad[\s_-]*gateway|gateway[\s_-]*timeout|internal[\s_-]*server[\s_-]*error|server[\s_-]*error|resource[\s_-]*exhausted|throttl(?:ed|ing)|high\s+demand|temporarily\s+unavailable)(?![a-z0-9])/i,
  /(?<![a-z0-9])(?:insufficient[\s_-]*quota|quota[\s_-]*exceeded|usage[\s_-]*limit[\s_-]*reached)(?![a-z0-9])/i,
  /\bexceeded\s+(?:your\s+)?(?:current\s+)?quota\b/i,
  // Pre-stream connection, DNS, socket, and timeout errors.
  /(?<![a-z0-9])(?:econnrefused|econnreset|etimedout|ehostunreach|enetunreach|enotfound|eai_again|epipe|econnaborted|und_err_connect_timeout|und_err_headers_timeout|und_err_socket|und_err_body_timeout)(?![a-z0-9])/i,
  /\b(?:fetch\s+failed|network\s+error|socket\s+hang\s+up|connection\s+(?:reset|refused|closed|error|failed|timed?\s*out)|connect\s+timeout|request\s+timed?\s*out|headers\s+timeout|other\s+side\s+closed|premature\s+close|client\s+network\s+socket\s+disconnected)\b/i,
];

export interface BackupModelCandidate {
  id: string;
  provider: string;
  contextWindow?: number;
  input?: readonly string[];
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
}

export interface BackupModelRegistryLike {
  find?: (provider: string, modelId: string) => BackupModelCandidate | undefined;
  getAvailable?: () => readonly BackupModelCandidate[];
}

export interface FailoverContextInfo {
  /** Conversation messages to inspect for images and fallback token estimation. */
  messages?: readonly unknown[];
  /** Explicit token count when already known (e.g. `ctx.getContextUsage()?.tokens`). */
  estimatedTokens?: number | null;
  /** Explicit flag if caller already knows the context includes images. */
  hasImages?: boolean;
  /** Optional system prompt text for fallback token estimation. */
  systemPrompt?: string;
  /** Optional pending prompt text for fallback token estimation. */
  promptText?: string;
}

export type BackupFailoverSkipReason =
  | "invalid_spec"
  | "already_tried"
  | "provider_restricted"
  | "excluded_provider"
  | "unavailable"
  | "no_image_support"
  | "unknown_context_window"
  | "context_too_large"
  | "set_model_failed";

export interface BackupFailoverSkippedCandidate {
  spec: string;
  reason: BackupFailoverSkipReason;
  contextWindow?: number;
  estimatedTokens?: number;
}

export interface SelectBackupModelOptions {
  /** Must be `true` for failover to run (default off). */
  enabled: boolean;
  /** Model registry used to resolve available, auth-configured backup models. */
  modelRegistry?: BackupModelRegistryLike | null;
  /** Currently active/failing model so we never fail over to the same model. */
  currentModel?: { provider?: string; id?: string } | null;
  /** Models already attempted in this turn/failover chain (`provider/model-id`). */
  triedModels?: ReadonlySet<string>;
  /** Current thinking level to preserve/clamp for the selected backup model. */
  thinkingLevel?: SavedThinkingLevel | string;
  /** True if any assistant content/toolCall started streaming before the error. */
  streamedContent?: boolean;
  /** True if the request/turn was aborted by the user or caller. */
  aborted?: boolean;
  /** Optional upstream `isContextOverflow()` verdict (still guarded against 429/5xx false positives). */
  upstreamContextOverflow?: boolean;
  /** Context-window ceiling ratio (defaults to 0.9 = strictly `< 90%`). */
  maxContextRatio?: number;
  /** Optional provider allow-constraint (e.g. session-scoped API key isolation). */
  restrictToProvider?: string;
  /** Optional providers excluded in this runtime (e.g. OAuth-only headless providers). */
  excludedProviders?: ReadonlySet<string>;
  /** Optional auth check when `modelRegistry.getAvailable` is unavailable. */
  hasConfiguredAuth?: (provider: string) => boolean;
  /** Optional logger override for tests. */
  log?: Logger;
}

export type SelectBackupModelResult =
  | {
      ok: true;
      spec: string;
      model: BackupModelCandidate;
      thinkingLevel: SavedThinkingLevel;
      estimatedTokens: number;
      contextWindow: number;
      hasImages: boolean;
      skipped: BackupFailoverSkippedCandidate[];
    }
  | {
      ok: false;
      reason:
        | "disabled"
        | "no_candidates"
        | "mid_stream"
        | "aborted"
        | "context_overflow"
        | "ineligible_error"
        | "exhausted";
      skipped: BackupFailoverSkippedCandidate[];
    };

export type FailedErrorInput =
  | string
  | Error
  | { errorMessage?: unknown; message?: unknown; stopReason?: unknown }
  | null
  | undefined;

/** Extract a normalized error message string from heterogeneous error inputs. */
export function extractFailedErrorMessage(failedError: FailedErrorInput): string {
  if (typeof failedError === "string") return failedError.trim();
  if (failedError instanceof Error) return failedError.message.trim();
  if (failedError && typeof failedError === "object") {
    if (typeof failedError.errorMessage === "string" && failedError.errorMessage.trim()) {
      return failedError.errorMessage.trim();
    }
    if (typeof failedError.message === "string" && failedError.message.trim()) {
      return failedError.message.trim();
    }
  }
  return "";
}

/**
 * Return `true` when `errorMessage` represents a transient pre-stream provider
 * or transport failure (HTTP 408/429/5xx, rate limit, overload, quota/capacity,
 * or connection/timeout failure) rather than a client/auth error or context overflow.
 */
export function isTransientPreStreamError(
  errorMessage: string,
  upstreamContextOverflow = false,
): boolean {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) return false;
  if (isGenuineContextOverflowError(errorMessage, upstreamContextOverflow)) return false;
  return TRANSIENT_PRE_STREAM_ERROR_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

function contentContainsImages(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "image" || b.type === "image_url") return true;
  }
  return false;
}

/** Return `true` when the conversation context contains any image content blocks. */
export function contextHasImages(context: FailoverContextInfo | null | undefined): boolean {
  if (!context) return false;
  if (context.hasImages === true) return true;
  if (!Array.isArray(context.messages)) return false;
  for (const rawMsg of context.messages) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as Record<string, unknown>;
    if (contentContainsImages(msg.content)) return true;
  }
  return false;
}

function estimateContentTokens(content: unknown): number {
  if (typeof content === "string") return Math.ceil(content.length / CHARS_PER_TOKEN);
  if (!Array.isArray(content)) return 0;
  let tokens = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "image" || b.type === "image_url") {
      tokens += IMAGE_TOKEN_ESTIMATE;
    } else if (b.type === "text" && typeof b.text === "string") {
      tokens += Math.ceil(b.text.length / CHARS_PER_TOKEN);
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      tokens += Math.ceil(b.thinking.length / CHARS_PER_TOKEN);
    } else if (b.type === "toolCall" || b.type === "tool_use") {
      let chars = typeof b.name === "string" ? b.name.length : 0;
      if (b.arguments !== undefined) {
        try {
          chars += JSON.stringify(b.arguments).length;
        } catch {
          chars += 64;
        }
      }
      tokens += Math.ceil(chars / CHARS_PER_TOKEN);
    }
  }
  return tokens;
}

/**
 * Estimate context token count conservatively from explicit usage when provided,
 * falling back to message/prompt character + image estimation (with last assistant
 * usage floor when earlier turns reported usage).
 */
export function estimateContextTokens(context: FailoverContextInfo | null | undefined): number {
  if (!context) return 0;
  if (
    typeof context.estimatedTokens === "number"
    && Number.isFinite(context.estimatedTokens)
    && context.estimatedTokens >= 0
  ) {
    return Math.ceil(context.estimatedTokens);
  }

  let charTokens = 0;
  if (typeof context.systemPrompt === "string" && context.systemPrompt.length > 0) {
    charTokens += Math.ceil(context.systemPrompt.length / CHARS_PER_TOKEN);
  }
  if (typeof context.promptText === "string" && context.promptText.length > 0) {
    charTokens += Math.ceil(context.promptText.length / CHARS_PER_TOKEN);
  }

  let lastUsageTokens = 0;
  let tokensAfterLastUsage = 0;
  if (Array.isArray(context.messages)) {
    for (const rawMsg of context.messages) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const msg = rawMsg as Record<string, unknown>;
      const msgTokens = estimateContentTokens(msg.content);
      charTokens += msgTokens;
      if (msg.role === "assistant" && msg.usage && typeof msg.usage === "object") {
        const u = msg.usage as Record<string, unknown>;
        const total = (typeof u.input === "number" ? u.input : 0)
          + (typeof u.cacheRead === "number" ? u.cacheRead : 0)
          + (typeof u.cacheWrite === "number" ? u.cacheWrite : 0)
          + (typeof u.output === "number" ? u.output : 0);
        if (Number.isFinite(total) && total > 0) {
          lastUsageTokens = total;
          tokensAfterLastUsage = 0;
          continue;
        }
      }
      tokensAfterLastUsage += msgTokens;
    }
  }

  if (typeof context.promptText === "string" && context.promptText.length > 0) {
    tokensAfterLastUsage += Math.ceil(context.promptText.length / CHARS_PER_TOKEN);
  }

  return Math.max(charTokens, lastUsageTokens > 0 ? lastUsageTokens + tokensAfterLastUsage : 0);
}

/** Clamp `requested` thinking level safely for `model` (non-reasoning models always clamp to `"off"`). */
export function clampBackupThinkingLevel(
  model: BackupModelCandidate,
  requested: SavedThinkingLevel | string | undefined,
): SavedThinkingLevel {
  if (model.reasoning !== true) return "off";
  if (!isThinkingLevel(requested)) return "off";
  return clampSavedThinkingLevel(model as RuntimeModel, requested);
}

function resolveAvailableCandidate(
  registry: BackupModelRegistryLike | null | undefined,
  provider: string,
  modelId: string,
  hasConfiguredAuth?: (provider: string) => boolean,
): BackupModelCandidate | undefined {
  if (!registry) return undefined;
  if (typeof registry.getAvailable === "function") {
    const available = registry.getAvailable();
    if (Array.isArray(available)) {
      return available.find((m) => String(m.provider) === provider && m.id === modelId);
    }
  }
  if (typeof registry.find === "function") {
    if (hasConfiguredAuth && !hasConfiguredAuth(provider)) return undefined;
    return registry.find(provider, modelId);
  }
  return undefined;
}

/**
 * Select the first eligible backup model from `candidates` for a failed pre-stream
 * provider call. Returns `{ ok: false, reason, skipped }` when disabled, mid-stream,
 * context-overflow, non-transient, or when no candidate satisfies availability,
 * image-input, and `< 90%` context-window constraints.
 */
export function selectBackupModel(
  candidates: readonly string[],
  context: FailoverContextInfo | null | undefined,
  failedError: FailedErrorInput,
  opts: SelectBackupModelOptions,
): SelectBackupModelResult {
  const log = opts.log ?? defaultLog;

  if (opts.enabled !== true) {
    return { ok: false, reason: "disabled", skipped: [] };
  }

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, reason: "no_candidates", skipped: [] };
  }

  const fromSpec = opts.currentModel?.provider && opts.currentModel?.id
    ? `${opts.currentModel.provider}/${opts.currentModel.id}`
    : undefined;

  if (opts.aborted === true) {
    log.debug("backup_model_failover_skipped", { from: fromSpec, reason: "aborted" });
    return { ok: false, reason: "aborted", skipped: [] };
  }

  if (opts.streamedContent === true) {
    log.info("backup_model_failover_skipped", { from: fromSpec, reason: "mid_stream_output" });
    return { ok: false, reason: "mid_stream", skipped: [] };
  }

  const errorMessage = extractFailedErrorMessage(failedError);
  if (isGenuineContextOverflowError(errorMessage, opts.upstreamContextOverflow === true)) {
    log.info("backup_model_failover_skipped", { from: fromSpec, reason: "context_overflow" });
    return { ok: false, reason: "context_overflow", skipped: [] };
  }

  if (!isTransientPreStreamError(errorMessage, opts.upstreamContextOverflow === true)) {
    log.debug("backup_model_failover_skipped", { from: fromSpec, reason: "ineligible_error" });
    return { ok: false, reason: "ineligible_error", skipped: [] };
  }

  const hasImages = contextHasImages(context);
  const estimatedTokens = estimateContextTokens(context);
  const maxContextRatio =
    typeof opts.maxContextRatio === "number"
    && Number.isFinite(opts.maxContextRatio)
    && opts.maxContextRatio > 0
    && opts.maxContextRatio <= 1
      ? opts.maxContextRatio
      : DEFAULT_MAX_CONTEXT_FIT_RATIO;

  const tried = new Set<string>(opts.triedModels ?? []);
  if (fromSpec) tried.add(fromSpec);

  const skipped: BackupFailoverSkippedCandidate[] = [];

  for (const rawSpec of candidates) {
    const parsed = parseProviderModelSpec(rawSpec);
    if (!parsed) {
      skipped.push({ spec: String(rawSpec ?? ""), reason: "invalid_spec" });
      log.debug("backup_model_failover_skipped", {
        from: fromSpec,
        candidate: String(rawSpec ?? ""),
        reason: "invalid_spec",
      });
      continue;
    }

    const spec = `${parsed.provider}/${parsed.model}`;
    if (tried.has(spec)) {
      skipped.push({ spec, reason: "already_tried" });
      log.debug("backup_model_failover_skipped", { from: fromSpec, candidate: spec, reason: "already_tried" });
      continue;
    }

    if (opts.restrictToProvider && parsed.provider !== opts.restrictToProvider) {
      skipped.push({ spec, reason: "provider_restricted" });
      log.debug("backup_model_failover_skipped", {
        from: fromSpec,
        candidate: spec,
        reason: "provider_restricted",
      });
      continue;
    }

    if (opts.excludedProviders?.has(parsed.provider)) {
      skipped.push({ spec, reason: "excluded_provider" });
      log.debug("backup_model_failover_skipped", {
        from: fromSpec,
        candidate: spec,
        reason: "excluded_provider",
      });
      continue;
    }

    const model = resolveAvailableCandidate(
      opts.modelRegistry,
      parsed.provider,
      parsed.model,
      opts.hasConfiguredAuth,
    );
    if (!model) {
      skipped.push({ spec, reason: "unavailable" });
      log.debug("backup_model_failover_skipped", { from: fromSpec, candidate: spec, reason: "unavailable" });
      continue;
    }

    if (hasImages && !(Array.isArray(model.input) && model.input.includes("image"))) {
      skipped.push({ spec, reason: "no_image_support" });
      log.debug("backup_model_failover_skipped", { from: fromSpec, candidate: spec, reason: "no_image_support" });
      continue;
    }

    const contextWindow = model.contextWindow;
    if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      skipped.push({ spec, reason: "unknown_context_window", estimatedTokens });
      log.debug("backup_model_failover_skipped", {
        from: fromSpec,
        candidate: spec,
        reason: "unknown_context_window",
        estimatedTokens,
      });
      continue;
    }

    if (estimatedTokens >= contextWindow * maxContextRatio) {
      skipped.push({ spec, reason: "context_too_large", contextWindow, estimatedTokens });
      log.debug("backup_model_failover_skipped", {
        from: fromSpec,
        candidate: spec,
        reason: "context_too_large",
        estimatedTokens,
        contextWindow,
        maxContextRatio,
      });
      continue;
    }

    const thinkingLevel = clampBackupThinkingLevel(model, opts.thinkingLevel);
    log.info("backup_model_failover_selected", {
      from: fromSpec,
      to: spec,
      thinkingLevel,
      requestedThinkingLevel: opts.thinkingLevel,
      estimatedTokens,
      contextWindow,
      hasImages,
      skippedCount: skipped.length,
    });
    return {
      ok: true,
      spec,
      model,
      thinkingLevel,
      estimatedTokens,
      contextWindow,
      hasImages,
      skipped,
    };
  }

  log.warn("backup_model_failover_exhausted", {
    from: fromSpec,
    candidateCount: candidates.length,
    estimatedTokens,
    hasImages,
    skipped,
  });
  return { ok: false, reason: "exhausted", skipped };
}

export interface BackupFailoverConfig {
  enabled: boolean;
  /** Go on after a plan limit: on a backup model, or after the reset. */
  autoResume?: boolean;
  backupModels: string[];
  /** Minutes on backup before auto-returning to primary (`0` = sticky, default `10`). */
  cooldownMinutes?: number;
}

export interface RegisterBackupFailoverOptions {
  /** Override config reader (tests). Defaults to reading `pi-config-settings.json` via `getSetting`. */
  getConfig?: (cwd: string) => BackupFailoverConfig;
  /** Override logger (tests). */
  log?: Logger;
  /** Override wall-clock provider (tests). Defaults to `Date.now`. */
  now?: () => number;
}

export interface BackupFailoverHandle {
  /** The model and thinking level that a backup model stands in for right now. */
  primaryModel: () => { provider: string; id: string; thinking: string } | undefined;
  /** Reset per-run and per-session failover state: with `start` on session_start, without on session_shutdown. */
  reset: (start?: { reason: string; ctx: ExtensionContext }) => void;
  /** Observe model_select events to clear sticky/cooldown return state on explicit user model switches. */
  onModelSelect: (event: { model?: { provider?: unknown; id?: unknown }; source?: unknown }) => void;
}

function normalizeCooldownMinutes(raw: unknown): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= MAX_FAILOVER_COOLDOWN_MINUTES) {
    return raw;
  }
  return DEFAULT_FAILOVER_COOLDOWN_MINUTES;
}

function readFailoverConfig(cwd: string): BackupFailoverConfig {
  const enabled = getSetting(cwd, "backup_model_failover_enabled") === true;
  const autoResume = getSetting(cwd, "auto_resume_after_limit") === true;
  if (!enabled && !autoResume) return { enabled, autoResume, backupModels: [], cooldownMinutes: DEFAULT_FAILOVER_COOLDOWN_MINUTES };
  const rawModels = getSetting(cwd, "backup_models");
  const backupModels = Array.isArray(rawModels) ? rawModels : [];
  const cooldownMinutes = normalizeCooldownMinutes(getSetting(cwd, "backup_model_failover_cooldown_minutes"));
  return { enabled, autoResume, backupModels, cooldownMinutes };
}

interface ActiveFailoverState {
  primaryModel: BackupModelCandidate;
  primarySpec: string;
  primaryThinkingLevel: SavedThinkingLevel;
  backupSpec: string;
  /** The level that the backup model started with. Another level now is the user's choice. */
  backupThinkingLevel?: SavedThinkingLevel;
  switchedAtMs: number;
  /** Set when a plan limit caused the switch: the primary model is used again after this time. */
  returnAtMs?: number;
}

/** Session entry with what is still to do after a plan limit, so that a reload does not lose it. */
const LIMIT_STATE_ENTRY = "plan-limit-state";
interface LimitState {
  resumeAt?: number;
  back?: ActiveFailoverState;
}

function readLimitState(ctx: ExtensionContext): LimitState {
  const entries = ctx.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === LIMIT_STATE_ENTRY);
  return (entries.at(-1) as { data?: LimitState } | undefined)?.data ?? {};
}

/**
 * Register opt-in pre-stream backup-model failover hooks on `pi`.
 *
 * When `backup_model_failover_enabled` is `false` (the default), every hook
 * fast-paths out with zero behavior change.
 */
export function registerBackupModelFailover(
  pi: ExtensionAPI,
  opts: RegisterBackupFailoverOptions = {},
): BackupFailoverHandle {
  const log = opts.log ?? defaultLog;
  // The parent process moves this job to the next model. Clear the marker so a `pi` started by
  // the job's own tools, which nobody supervises, keeps its normal failover.
  const supervisedJob = process.env[JOB_MODEL_FALLBACK_ENV] === "1";
  delete process.env[JOB_MODEL_FALLBACK_ENV];
  const getConfig: (cwd: string) => BackupFailoverConfig = supervisedJob
    ? () => ({ enabled: false, backupModels: [] })
    : opts.getConfig ?? readFailoverConfig;
  const now = opts.now ?? Date.now;

  let runHadOutputOrToolEffect = false;
  const triedModels = new Set<string>();
  let activeFailover: ActiveFailoverState | undefined;
  let internalModelSwitchInFlight = false;

  /** The plan that ran out during this run. */
  let limit: PlanLimitReached | undefined;
  /** When the ended run continues. */
  let resumeAt: number | undefined;
  /** Attempts in a row that ended at the limit. */
  let limitFailures = 0;
  let savedState = "{}";
  const wait = createLimitWait(pi, (cwd) => getConfig(cwd).autoResume === true, now);

  let stopListening: (() => void) | undefined;
  const listen = () => {
    stopListening = pi.events?.on?.(PLAN_LIMIT_REACHED_EVENT, (payload) => {
      limit = payload as PlanLimitReached;
    });
  };

  const resetRunState = () => {
    runHadOutputOrToolEffect = false;
    triedModels.clear();
    limit = undefined;
    resumeAt = undefined;
  };

  const thinkingInUse = (): SavedThinkingLevel => {
    const level = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : "off";
    return isThinkingLevel(level) ? level : "off";
  };

  /** The level for the primary model: its own, or the one that the user chose since on the backup model. */
  const primaryThinking = (state: ActiveFailoverState, inUse = thinkingInUse()): SavedThinkingLevel =>
    state.backupThinkingLevel === undefined || inUse === state.backupThinkingLevel ? state.primaryThinkingLevel : inUse;

  const saveLimitState = () => {
    const state: LimitState = { resumeAt: wait.at, back: activeFailover?.returnAtMs === undefined ? undefined : activeFailover };
    const text = JSON.stringify(state);
    if (text === savedState) return;
    savedState = text;
    pi.appendEntry(LIMIT_STATE_ENTRY, state);
  };

  const resetSessionState = (start?: { reason: string; ctx: ExtensionContext }) => {
    resetRunState();
    activeFailover = undefined;
    internalModelSwitchInFlight = false;
    limitFailures = 0;
    wait.cancel();
    savedState = "{}";
    stopListening?.();
    stopListening = undefined;
    if (!start) return;
    listen();
    // A new session starts clean, and a fork must not do the same work a second time.
    if (start.reason === "new" || start.reason === "fork" || getConfig(start.ctx.cwd ?? process.cwd()).autoResume !== true) return;
    const state = readLimitState(start.ctx);
    savedState = JSON.stringify(state);
    const { model } = start.ctx;
    if (state.back && model && `${String(model.provider)}/${model.id}` === state.back.backupSpec) activeFailover = state.back;
    // Opening an old session must not start work by itself.
    if (state.resumeAt !== undefined && (state.resumeAt > now() || start.reason === "reload")) wait.start(start.ctx, state.resumeAt);
  };

  /** Without a usable backup model, the run continues after the reset. A `pi -p` ends instead. */
  const waitForReset = (ctx: ExtensionContext) => {
    if (!limit || ctx.mode === "print" || ctx.mode === "json") return;
    resumeAt = nextAttemptAt([limit.resetsAt, activeFailover?.returnAtMs], limitFailures++, now());
    if (ctx.hasUI) ctx.ui.notify(`Usage limit reached. The work continues at ${clockTime(resumeAt, now())}. Send a message to go on sooner, or choose another model.`, "warning");
  };

  const applyThinkingWithoutSave = (
    model: BackupModelCandidate,
    level: SavedThinkingLevel,
    logEventOnFailure: string,
    targetSpec: string,
  ) => {
    const targetKey = modelThinkingKey(model);
    try {
      pi.events?.emit?.("providers:suppress-thinking-save", {
        model: targetKey,
        level,
      });
      pi.setThinkingLevel(level as ThinkingLevel);
    } catch (err) {
      pi.events?.emit?.("providers:unsuppress-thinking-save", {
        model: targetKey,
        level,
      });
      log.warn(logEventOnFailure, {
        to: targetSpec,
        thinkingLevel: level,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  log.debug("backup-failover: registering lifecycle handlers");

  listen();

  pi.on("before_agent_start", async (event, ctx) => {
    resetRunState();
    wait.cancel();

    if (!activeFailover) return;
    const { returnAtMs } = activeFailover;

    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
    const config = getConfig(cwd);
    const cooldownMinutes = normalizeCooldownMinutes(config.cooldownMinutes);
    if (returnAtMs === undefined && (!config.enabled || cooldownMinutes <= 0)) return;

    const currentSpec = ctx?.model?.provider && ctx?.model?.id
      ? `${String(ctx.model.provider)}/${ctx.model.id}`
      : undefined;
    if (currentSpec !== activeFailover.backupSpec) {
      log.debug("backup_model_failover_return_cleared", {
        reason: "model_changed_externally",
        expectedBackup: activeFailover.backupSpec,
        currentModel: currentSpec,
      });
      activeFailover = undefined;
      return;
    }

    const elapsedMs = now() - activeFailover.switchedAtMs;
    const cooldownMs = cooldownMinutes * 60_000;
    if (returnAtMs === undefined ? elapsedMs < cooldownMs : now() < returnAtMs) return;

    const { primaryModel, primarySpec, backupSpec } = activeFailover;
    const primaryThinkingLevel = primaryThinking(activeFailover);
    const resolvedPrimary = resolveAvailableCandidate(
      ctx?.modelRegistry,
      primaryModel.provider,
      primaryModel.id,
    );
    if (!resolvedPrimary) {
      log.warn("backup_model_failover_return_skipped", {
        from: backupSpec,
        to: primarySpec,
        reason: "primary_unavailable",
      });
      activeFailover.switchedAtMs = now();
      return;
    }

    const usageTokens = typeof ctx?.getContextUsage === "function"
      ? ctx.getContextUsage()?.tokens
      : undefined;
    const eventPrompt = typeof (event as { prompt?: unknown })?.prompt === "string"
      ? (event as { prompt: string }).prompt
      : undefined;
    const eventImagesList = Array.isArray((event as { images?: unknown })?.images)
      ? ((event as { images: unknown[] }).images)
      : [];
    const eventImages = eventImagesList.length > 0;
    const pendingPromptTokens = (eventPrompt ? Math.ceil(eventPrompt.length / CHARS_PER_TOKEN) : 0)
      + eventImagesList.length * IMAGE_TOKEN_ESTIMATE;
    const branchEntries = typeof (ctx as any)?.sessionManager?.getBranch === "function"
      ? ((ctx as any).sessionManager.getBranch() as Array<{ type?: string; message?: unknown }>)
      : [];
    const branchMessages = branchEntries
      .filter((entry) => entry?.type === "message" && entry.message)
      .map((entry) => entry.message);
    const returnContext: FailoverContextInfo = {
      messages: branchMessages,
      estimatedTokens: typeof usageTokens === "number" && Number.isFinite(usageTokens) && usageTokens > 0
        ? usageTokens + pendingPromptTokens
        : undefined,
      hasImages: eventImages || undefined,
      systemPrompt: typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined,
      promptText: eventPrompt,
    };

    const hasImages = contextHasImages(returnContext);
    if (hasImages && !(Array.isArray(resolvedPrimary.input) && resolvedPrimary.input.includes("image"))) {
      log.warn("backup_model_failover_return_skipped", {
        from: backupSpec,
        to: primarySpec,
        reason: "no_image_support",
      });
      activeFailover.switchedAtMs = now();
      return;
    }

    const estimatedTokens = typeof returnContext.estimatedTokens === "number"
      ? returnContext.estimatedTokens
      : estimateContextTokens(returnContext) + eventImagesList.length * IMAGE_TOKEN_ESTIMATE;
    const contextWindow = resolvedPrimary.contextWindow;
    if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      log.warn("backup_model_failover_return_skipped", {
        from: backupSpec,
        to: primarySpec,
        reason: "unknown_context_window",
        estimatedTokens,
      });
      activeFailover.switchedAtMs = now();
      return;
    }
    if (estimatedTokens >= contextWindow * DEFAULT_MAX_CONTEXT_FIT_RATIO) {
      log.warn("backup_model_failover_return_skipped", {
        from: backupSpec,
        to: primarySpec,
        reason: "context_too_large",
        estimatedTokens,
        contextWindow,
      });
      activeFailover.switchedAtMs = now();
      return;
    }

    let restored = false;
    internalModelSwitchInFlight = true;
    try {
      restored = await pi.setModel(resolvedPrimary as unknown as Model<any>);
    } catch (err) {
      log.warn("backup_model_failover_return_skipped", {
        from: backupSpec,
        to: primarySpec,
        reason: "set_model_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      restored = false;
    } finally {
      internalModelSwitchInFlight = false;
    }

    if (!restored) {
      activeFailover.switchedAtMs = now();
      return;
    }

    const clampedThinking = clampBackupThinkingLevel(resolvedPrimary, primaryThinkingLevel);
    applyThinkingWithoutSave(
      resolvedPrimary,
      clampedThinking,
      "backup_model_failover_return_thinking_clamp_failed",
      primarySpec,
    );

    activeFailover = undefined;
    log.info("backup_model_failover_returned_to_primary", {
      from: backupSpec,
      to: primarySpec,
      thinkingLevel: clampedThinking,
      cooldownMinutes,
      elapsedMs,
    });

    if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
      ctx.ui.notify(
        `${returnAtMs === undefined ? `Backup-model cooldown (${cooldownMinutes}m) elapsed` : "The usage limit has reset"} — returning to primary model ${primarySpec} (thinking: ${clampedThinking})`,
        "info",
      );
    }
  });

  pi.on("message_update", (event) => {
    if (isStreamedContentUpdate(event)) {
      runHadOutputOrToolEffect = true;
    }
  });

  pi.on("tool_execution_start", () => {
    runHadOutputOrToolEffect = true;
  });

  pi.on("message_end", (event) => {
    const msg = event?.message as Record<string, unknown> | undefined;
    if (msg?.role === "assistant" && assistantMessageHasOutput(msg)) {
      runHadOutputOrToolEffect = true;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
    const config = getConfig(cwd);
    resumeAt = undefined;
    if (event?.outcome !== "error") {
      return undefined;
    }

    const atLimit = config.autoResume === true && limit !== undefined;
    // A backup model that stands in for a used-up plan is itself replaced when it fails.
    if (!config.enabled && !atLimit && activeFailover?.returnAtMs === undefined) {
      return undefined;
    }

    const contextEntries = event.context?.contextEntries;
    if (!Array.isArray(contextEntries) || contextEntries.length === 0) {
      return undefined;
    }

    // Entries without a message, such as the session name, can follow the failed answer.
    const lastProjected = contextEntries.filter((entry) => entry.messages.length > 0).at(-1) as {
      sourceEntry?: { id?: unknown };
      messages?: unknown[];
    } | undefined;
    const lastEntryId = typeof lastProjected?.sourceEntry?.id === "string"
      ? lastProjected.sourceEntry.id
      : undefined;
    const entryMessages = Array.isArray(lastProjected?.messages) ? lastProjected.messages : [];
    const failedMsg = entryMessages[entryMessages.length - 1] as Record<string, unknown> | undefined;

    if (!lastEntryId || !failedMsg || failedMsg.role !== "assistant" || failedMsg.stopReason !== "error") {
      return undefined;
    }

    const planLimit = atLimit && failedMsg.provider === limit!.provider && isPlanLimitError(failedMsg.errorMessage);
    // The limit can also be one of another model, such as the advisor's.
    if (!config.enabled && !planLimit && activeFailover?.returnAtMs === undefined) return undefined;
    const hadOutput = !planLimit && (runHadOutputOrToolEffect || assistantMessageHasOutput(failedMsg));
    const currentModel = ctx?.model
      ? { provider: String(ctx.model.provider), id: ctx.model.id }
      : typeof failedMsg.provider === "string" && typeof failedMsg.model === "string"
        ? { provider: failedMsg.provider, id: failedMsg.model }
        : undefined;
    // Snapshot the failing model metadata BEFORE pi.setModel() mutates ctx.model.
    const primaryModelSnapshot: BackupModelCandidate | undefined = ctx?.model
      ? {
          id: ctx.model.id,
          provider: String(ctx.model.provider),
          contextWindow: (ctx.model as BackupModelCandidate).contextWindow,
          input: (ctx.model as BackupModelCandidate).input,
          reasoning: (ctx.model as BackupModelCandidate).reasoning,
          thinkingLevelMap: (ctx.model as BackupModelCandidate).thinkingLevelMap,
        }
      : currentModel
        ? { provider: currentModel.provider, id: currentModel.id }
        : undefined;

    if (currentModel?.provider && currentModel?.id) {
      triedModels.add(`${currentModel.provider}/${currentModel.id}`);
    }

    const priorContextMessages = Array.isArray(event.context?.contextMessages)
      ? event.context.contextMessages.filter((m) => m !== failedMsg)
      : [];

    const usageTokens = typeof ctx?.getContextUsage === "function"
      ? ctx.getContextUsage()?.tokens
      : undefined;
    const contextInfo: FailoverContextInfo = {
      messages: priorContextMessages,
      estimatedTokens: typeof usageTokens === "number" && Number.isFinite(usageTokens) && usageTokens > 0
        ? usageTokens
        : undefined,
      systemPrompt: typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined,
    };

    const requestedThinking = thinkingInUse();

    const maxAttempts = config.backupModels.length;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const selection = selectBackupModel(
        config.backupModels,
        contextInfo,
        failedMsg,
        {
          enabled: true,
          modelRegistry: ctx?.modelRegistry,
          currentModel,
          triedModels,
          thinkingLevel: requestedThinking,
          streamedContent: hadOutput,
          log,
        },
      );

      if (!selection.ok) {
        break;
      }

      triedModels.add(selection.spec);

      let switched = false;
      internalModelSwitchInFlight = true;
      try {
        switched = await pi.setModel(selection.model as unknown as Model<any>);
      } catch (err) {
        log.warn("backup_model_failover_skipped", {
          from: currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined,
          candidate: selection.spec,
          reason: "set_model_failed",
          error: err instanceof Error ? err.message : String(err),
        });
        switched = false;
      } finally {
        internalModelSwitchInFlight = false;
      }

      if (!switched) {
        continue;
      }

      // Apply clamped thinking level without overwriting the user's saved per-model preference.
      applyThinkingWithoutSave(
        selection.model,
        selection.thinkingLevel,
        "backup_model_failover_thinking_clamp_failed",
        selection.spec,
      );

      // Record original primary model so cooldown auto-return restores the user's
      // true primary even across chained backup1 -> backup2 failovers.
      const prevSpec = currentModel ? `${currentModel.provider}/${currentModel.id}` : "primary model";
      const returnAtMs = planLimit ? nextAttemptAt([limit!.resetsAt], 0, now()) : undefined;
      if (activeFailover) {
        activeFailover = {
          ...activeFailover,
          primaryThinkingLevel: primaryThinking(activeFailover, requestedThinking),
          backupSpec: selection.spec,
          backupThinkingLevel: thinkingInUse(),
          switchedAtMs: now(),
        };
      } else if (primaryModelSnapshot && currentModel) {
        activeFailover = {
          primaryModel: primaryModelSnapshot,
          primarySpec: `${currentModel.provider}/${currentModel.id}`,
          primaryThinkingLevel: requestedThinking,
          backupSpec: selection.spec,
          backupThinkingLevel: thinkingInUse(),
          switchedAtMs: now(),
          returnAtMs,
        };
      }
      limit = undefined;

      if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
        ctx.ui.notify(
          activeFailover?.returnAtMs === undefined
            ? `Primary model ${prevSpec} failed before streaming — failing over to ${selection.spec} (thinking: ${selection.thinkingLevel})`
            : `Usage limit of ${prevSpec} reached — going on with ${selection.spec} until ${clockTime(activeFailover.returnAtMs, now())}`,
          "warning",
        );
      }

      return {
        entries: [{ type: "context_edit", targetId: lastEntryId, replacement: null }],
        continue: true,
      };
    }

    if (planLimit) waitForReset(ctx);
    return undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (resumeAt === undefined) limitFailures = 0;
    else wait.start(ctx, resumeAt);
    resetRunState();
    saveLimitState();
  });

  return {
    primaryModel: () => activeFailover && {
      provider: activeFailover.primaryModel.provider,
      id: activeFailover.primaryModel.id,
      thinking: primaryThinking(activeFailover),
    },
    reset: resetSessionState,
    onModelSelect: (event) => {
      if (internalModelSwitchInFlight) return;
      wait.cancel();
      if (!activeFailover) {
        saveLimitState();
        return;
      }
      const selectedSpec = event?.model?.provider && event?.model?.id
        ? `${String(event.model.provider)}/${String(event.model.id)}`
        : undefined;
      log.debug("backup_model_failover_return_cleared", {
        reason: "user_model_select",
        source: event?.source,
        selectedModel: selectedSpec,
        previousBackup: activeFailover.backupSpec,
      });
      activeFailover = undefined;
      saveLimitState();
    },
  };
}
