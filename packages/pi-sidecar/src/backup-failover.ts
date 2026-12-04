/**
 * Opt-in pre-stream backup-model automatic failover for `pi-sidecar` (#1580).
 *
 * Mirrors `extensions/providers/backup-failover.ts` (separate tsconfig rootDir;
 * parity enforced by `packages/pi-sidecar/tests/test_ts/backup-failover.test.ts`).
 *
 * Strictly disabled by default (`backup_model_failover_enabled: false`).
 * When explicitly enabled with a non-empty ordered `backup_models` list
 * (`["provider/model-id", ...]`), handles transient pre-stream provider errors
 * (HTTP 408/429/5xx, rate limits, quota/overload, connection/timeout failures)
 * that occur BEFORE any assistant content or tool call starts streaming.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { isDefinitelyNonOverflowError } from "./pi-upstream-workarounds.js";

const log = createLogger("providers");

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type SavedThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Default cooldown (minutes) before auto-returning from a backup model to primary (`0` = sticky). */
export const DEFAULT_FAILOVER_COOLDOWN_MINUTES = 10;

/** Max allowed failover cooldown (minutes = 24 hours). */
export const MAX_FAILOVER_COOLDOWN_MINUTES = 1440;

/** Candidate context-fit ceiling: estimated context tokens must be strictly `< 90%` of candidate `contextWindow`. */
export const DEFAULT_MAX_CONTEXT_FIT_RATIO = 0.9;

/** Conservative fallback token estimate per image block when exact usage tokens are unavailable. */
export const IMAGE_TOKEN_ESTIMATE = 1200;

const CHARS_PER_TOKEN = 4;

const GENUINE_CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt\s+is\s+too\s+long/i,
  /context[\s_-]*length[\s_-]*exceeded/i,
  /maximum\s+context\s+length/i,
  /exceeds?\s+the\s+context\s+window/i,
  /context\s+window.*exceeded/i,
  /input\s+is\s+too\s+long/i,
  /too\s+many\s+input\s+tokens/i,
  /input\s+token\s+count.*exceeds/i,
  /exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens/i,
  /request\s+too\s+large/i,
  /\b413\s+payload\s+too\s+large\b/i,
];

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
  messages?: readonly unknown[];
  estimatedTokens?: number | null;
  hasImages?: boolean;
  systemPrompt?: string;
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

export interface BackupFailoverConfig {
  enabled: boolean;
  backupModels: string[];
  /** Minutes on backup before auto-returning to primary (`0` = sticky, default `10`). */
  cooldownMinutes?: number;
}

export interface SelectBackupModelOptions {
  enabled: boolean;
  modelRegistry?: BackupModelRegistryLike | null;
  currentModel?: { provider?: string; id?: string } | null;
  triedModels?: ReadonlySet<string>;
  thinkingLevel?: SavedThinkingLevel | string;
  streamedContent?: boolean;
  aborted?: boolean;
  upstreamContextOverflow?: boolean;
  maxContextRatio?: number;
  restrictToProvider?: string;
  excludedProviders?: ReadonlySet<string>;
  hasConfiguredAuth?: (provider: string) => boolean;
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
        | "session_backup_not_authorized"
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

export function isThinkingLevel(value: unknown): value is SavedThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Parse an explicit `provider/model-id` spec (no whitespace, non-empty parts). */
export function parseProviderModelSpec(raw: string): { provider: string; model: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIdx);
  const model = trimmed.slice(slashIdx + 1);
  if (!provider || !model || model.startsWith("/") || model.endsWith("/")) return null;
  return { provider, model };
}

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
 * Return `true` when `errorMessage` represents a genuine context-window overflow
 * (guarded against upstream 429/5xx/quota/TPM/RPM false positives per #1578).
 */
export function isGenuineContextOverflowError(
  errorMessage: string,
  upstreamContextOverflow = false,
): boolean {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) {
    return upstreamContextOverflow === true;
  }
  if (isDefinitelyNonOverflowError(errorMessage)) return false;
  if (upstreamContextOverflow) return true;
  return GENUINE_CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

/**
 * Return `true` when `errorMessage` represents a transient pre-stream provider
 * or transport failure rather than a client/auth error or genuine context overflow.
 */
export function isTransientPreStreamError(
  errorMessage: string,
  upstreamContextOverflow = false,
): boolean {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) return false;
  if (isGenuineContextOverflowError(errorMessage, upstreamContextOverflow)) return false;
  return TRANSIENT_PRE_STREAM_ERROR_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

/** Return `true` if an assistant message already contains emitted output tokens or blocks. */
export function assistantMessageHasOutput(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const msg = message as Record<string, unknown>;
  const usage = msg.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.output === "number" && Number.isFinite(usage.output) && usage.output > 0) {
    return true;
  }
  const content = msg.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "toolCall" || b.type === "tool_use") return true;
    if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) return true;
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.length > 0) return true;
  }
  return false;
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

/** Estimate context token count conservatively. */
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
  const available = THINKING_LEVELS.filter((candidate) => {
    const mapped = model.thinkingLevelMap?.[candidate];
    return mapped !== null && ((candidate !== "xhigh" && candidate !== "max") || mapped !== undefined);
  });
  const reqIdx = THINKING_LEVELS.indexOf(requested);
  if (available.includes(requested)) return requested;
  const higher = available.find((candidate) => THINKING_LEVELS.indexOf(candidate) > reqIdx);
  if (higher) return higher;
  for (let i = available.length - 1; i >= 0; i--) {
    if (THINKING_LEVELS.indexOf(available[i]) < reqIdx) return available[i];
  }
  return "off";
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

function normalizeBackupModelsList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const parsed = parseProviderModelSpec(entry);
    if (parsed) list.push(`${parsed.provider}/${parsed.model}`);
  }
  return list;
}

function parseEnvBackupModels(raw: string | undefined): string[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizeBackupModelsList(parsed);
    } catch {
      // Fall through to comma-separated parsing.
    }
  }
  return normalizeBackupModelsList(trimmed.split(",").map((s) => s.trim()).filter(Boolean));
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    log.warn("Failed to read backup failover settings file", {
      path: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return undefined;
}

function parseCooldownMinutesValue(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= 0 && raw <= MAX_FAILOVER_COOLDOWN_MINUTES) {
      return raw;
    }
    return undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const n = Number.parseInt(trimmed, 10);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_FAILOVER_COOLDOWN_MINUTES) {
      return n;
    }
  }
  return undefined;
}

/** Normalize a cooldown setting value (defaults to `10`, valid integers `0..1440`). */
export function normalizeCooldownMinutes(raw: unknown): number {
  return parseCooldownMinutesValue(raw) ?? DEFAULT_FAILOVER_COOLDOWN_MINUTES;
}

/**
 * Verify whether returning to `primary` is safe for the current `context`
 * (image capability when context contains images, known positive contextWindow,
 * and estimated tokens strictly below `maxContextRatio`, default 90%).
 */
export function canReturnToPrimaryModel(
  primary: BackupModelCandidate | undefined,
  context: FailoverContextInfo | null | undefined,
  maxContextRatio = DEFAULT_MAX_CONTEXT_FIT_RATIO,
): { ok: true; estimatedTokens: number; contextWindow: number } | { ok: false; reason: string } {
  if (!primary) return { ok: false, reason: "primary_unavailable" };
  const hasImages = contextHasImages(context);
  if (hasImages && !(Array.isArray(primary.input) && primary.input.includes("image"))) {
    return { ok: false, reason: "no_image_support" };
  }
  const estimatedTokens = estimateContextTokens(context);
  const contextWindow = primary.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { ok: false, reason: "unknown_context_window" };
  }
  if (estimatedTokens >= contextWindow * maxContextRatio) {
    return { ok: false, reason: "context_too_large" };
  }
  return { ok: true, estimatedTokens, contextWindow };
}

/**
 * Resolve startup backup-model failover configuration for `pi-sidecar`.
 *
 * Precedence (per key):
 * 1. Deployment `<agentDir>/settings.json` (`settingsSeed`)
 * 2. Environment variables (`PI_BACKUP_MODEL_FAILOVER_ENABLED`, `PI_BACKUP_MODELS`,
 *    `PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES`)
 * 3. Global `~/.pi/pi-config-settings.json` (or `globalSettingsPath`)
 * 4. Defaults: `{ enabled: false, backupModels: [], cooldownMinutes: 10 }` (strictly opt-in).
 */
export function readSidecarBackupFailoverConfig(opts?: {
  settingsSeed?: Record<string, unknown>;
  globalSettingsPath?: string;
  env?: NodeJS.ProcessEnv;
}): BackupFailoverConfig {
  const env = opts?.env ?? process.env;
  const globalPath = opts?.globalSettingsPath ?? join(homedir(), ".pi", "pi-config-settings.json");
  const globalRaw = readJsonObject(globalPath);
  const seedRaw = opts?.settingsSeed;

  let enabled: boolean | undefined;
  if (typeof seedRaw?.backup_model_failover_enabled === "boolean") {
    enabled = seedRaw.backup_model_failover_enabled;
  } else if (typeof env.PI_BACKUP_MODEL_FAILOVER_ENABLED === "string" && env.PI_BACKUP_MODEL_FAILOVER_ENABLED.trim() !== "") {
    const normalized = env.PI_BACKUP_MODEL_FAILOVER_ENABLED.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) {
      enabled = true;
    } else if (["false", "0", "no", "off"].includes(normalized)) {
      enabled = false;
    }
  }
  if (enabled === undefined && typeof globalRaw?.backup_model_failover_enabled === "boolean") {
    enabled = globalRaw.backup_model_failover_enabled;
  }

  let backupModels: string[] | undefined;
  if (seedRaw && "backup_models" in seedRaw) {
    backupModels = normalizeBackupModelsList(seedRaw.backup_models);
  }
  if (backupModels === undefined) {
    backupModels = parseEnvBackupModels(env.PI_BACKUP_MODELS);
  }
  if (backupModels === undefined && globalRaw && "backup_models" in globalRaw) {
    backupModels = normalizeBackupModelsList(globalRaw.backup_models);
  }

  let cooldownMinutes: number | undefined;
  if (seedRaw && "backup_model_failover_cooldown_minutes" in seedRaw) {
    cooldownMinutes = parseCooldownMinutesValue(seedRaw.backup_model_failover_cooldown_minutes);
  }
  if (cooldownMinutes === undefined && typeof env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES === "string") {
    cooldownMinutes = parseCooldownMinutesValue(env.PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES);
  }
  if (cooldownMinutes === undefined && globalRaw && "backup_model_failover_cooldown_minutes" in globalRaw) {
    cooldownMinutes = parseCooldownMinutesValue(globalRaw.backup_model_failover_cooldown_minutes);
  }

  return {
    enabled: enabled === true,
    backupModels: backupModels ?? [],
    cooldownMinutes: cooldownMinutes ?? DEFAULT_FAILOVER_COOLDOWN_MINUTES,
  };
}
