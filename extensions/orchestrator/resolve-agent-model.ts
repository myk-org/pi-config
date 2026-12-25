/**
 * Resolve effective model/provider/thinking for an agent.
 * Each field resolved independently through priority chain:
 * - model/provider: explicit > agent_overrides[name] > tier of the call > agent frontmatter model > tier of the agent >
 *   agent_provider/agent_model setting > parent
 *   (null in overrides = skip settings & frontmatter, use parent directly)
 * - thinking: agent_overrides[name] > agent frontmatter > undefined
 *   (null in overrides = skip frontmatter, inherit parent session thinking level)
 */

import { isThinkingLevel, type ThinkingLevel } from "../shared/thinking-levels.js";
import type { ModelRef } from "../shared/model-fallback.js";
import { resolveTierModels, type ModelOverride, type ModelTier } from "./model-tiers.js";
import { getSetting, type AgentOverrideEntry } from "./project-settings.js";

export interface SubagentModelOverrideConflict {
  agentName: string;
  configuredProvider: string | undefined;
  configuredModel: string | undefined;
  configuredLabel: string;
  requestedProvider: string | undefined;
  requestedModel: string | undefined;
  requestedLabel: string;
}

const MODEL_OVERRIDE_SESSION_GRANTS_KEY = Symbol.for("pi-config:subagent-model-override-session-grants");
const MAX_MODEL_OVERRIDE_GRANT_SESSIONS = 64;

type ModelOverrideGrantRecord = {
  agentName: string;
  provider?: string;
  model?: string;
};

type ModelOverrideGrantStore = Map<string, Map<string, ModelOverrideGrantRecord>>;

function getModelOverrideGrantStore(): ModelOverrideGrantStore {
  const g = globalThis as Record<PropertyKey, unknown>;
  let store = g[MODEL_OVERRIDE_SESSION_GRANTS_KEY] as ModelOverrideGrantStore | undefined;
  if (!store) {
    store = new Map();
    g[MODEL_OVERRIDE_SESSION_GRANTS_KEY] = store;
  }
  return store;
}

function normalizeSessionKey(sessionId?: string | null): string | null {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeModelPart(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function modelOverrideGrantKey(
  agentName: string,
  requestedProvider: string | undefined,
  requestedModel: string | undefined,
): string {
  return JSON.stringify([agentName, normalizeModelPart(requestedProvider), normalizeModelPart(requestedModel)]);
}

/** Format a resolved provider/model pair for display in prompts, logs, and errors. */
export function formatResolvedModelLabel(
  provider: string | undefined,
  model: string | undefined,
): string {
  const p = normalizeModelPart(provider);
  const m = normalizeModelPart(model);
  if (p && m) return `${p}/${m}`;
  return m || p || "(inherited)";
}

/** True when `agent_overrides[agentName]` sets a non-null provider or model string. */
export function hasConfiguredAgentModelOverride(entry: AgentOverrideEntry | undefined): boolean {
  if (!entry || typeof entry !== "object") return false;
  const hasProvider = typeof entry.provider === "string" && entry.provider.trim().length > 0;
  const hasModel = typeof entry.model === "string" && entry.model.trim().length > 0;
  return hasProvider || hasModel;
}

/**
 * Detect whether an explicit `subagent(model=...)` override conflicts with a non-null
 * configured `agent_overrides[agentName]` entry for `cwd`.
 *
 * Returns `null` when:
 * - no explicit model/provider override is supplied,
 * - `agent_overrides[agentName]` has no non-null provider or model configured, or
 * - the effective provider/model with `explicit` matches the configured override.
 */
export function detectSubagentModelOverrideConflict(
  agentName: string,
  agent: { model?: string; provider?: string; tier?: ModelTier; thinking?: ThinkingLevel } | undefined,
  parentModelId: string | undefined,
  parentProvider: string | undefined,
  cwd: string,
  explicit?: ModelOverride,
): SubagentModelOverrideConflict | null {
  if (!explicit) return null;
  const hasExplicit =
    normalizeModelPart(explicit.model).length > 0 || normalizeModelPart(explicit.provider).length > 0;
  if (!hasExplicit) return null;

  const overrides = getSetting(cwd, "agent_overrides");
  const entry = overrides?.[agentName];
  if (!hasConfiguredAgentModelOverride(entry)) return null;

  const agentDef = agent ?? {};
  const configured = resolveAgentModelProvider(
    agentName,
    agentDef,
    parentModelId,
    parentProvider,
    cwd,
    undefined,
  );
  const requested = resolveAgentModelProvider(
    agentName,
    agentDef,
    parentModelId,
    parentProvider,
    cwd,
    explicit,
  );

  const cfgProvider = normalizeModelPart(configured.provider) || undefined;
  const cfgModel = normalizeModelPart(configured.model) || undefined;
  const reqProvider = normalizeModelPart(requested.provider) || undefined;
  const reqModel = normalizeModelPart(requested.model) || undefined;

  if (cfgProvider === reqProvider && cfgModel === reqModel) {
    return null;
  }

  return {
    agentName,
    configuredProvider: cfgProvider,
    configuredModel: cfgModel,
    configuredLabel: formatResolvedModelLabel(cfgProvider, cfgModel),
    requestedProvider: reqProvider,
    requestedModel: reqModel,
    requestedLabel: formatResolvedModelLabel(reqProvider, reqModel),
  };
}

export function hasSubagentModelOverrideSessionGrant(
  sessionId: string | null | undefined,
  agentName: string,
  requestedProvider: string | undefined,
  requestedModel: string | undefined,
): boolean {
  const sid = normalizeSessionKey(sessionId);
  if (!sid) return false;
  const bucket = getModelOverrideGrantStore().get(sid);
  if (!bucket) return false;
  return bucket.has(modelOverrideGrantKey(agentName, requestedProvider, requestedModel));
}

export function addSubagentModelOverrideSessionGrant(
  sessionId: string | null | undefined,
  agentName: string,
  requestedProvider: string | undefined,
  requestedModel: string | undefined,
): boolean {
  const sid = normalizeSessionKey(sessionId);
  if (!sid) return false;
  const store = getModelOverrideGrantStore();
  let bucket = store.get(sid);
  if (bucket) {
    // Refresh LRU order on write
    store.delete(sid);
  } else {
    if (store.size >= MAX_MODEL_OVERRIDE_GRANT_SESSIONS) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    bucket = new Map();
  }
  store.set(sid, bucket);
  const provider = normalizeModelPart(requestedProvider) || undefined;
  const model = normalizeModelPart(requestedModel) || undefined;
  bucket.set(modelOverrideGrantKey(agentName, provider, model), {
    agentName,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  });
  return true;
}

export function listSubagentModelOverrideSessionGrants(
  sessionId?: string | null,
): ModelOverrideGrantRecord[] {
  const sid = normalizeSessionKey(sessionId);
  if (!sid) return [];
  const bucket = getModelOverrideGrantStore().get(sid);
  return bucket ? [...bucket.values()] : [];
}

export function clearSubagentModelOverrideSessionGrants(sessionId?: string | null): number {
  const store = getModelOverrideGrantStore();
  if (sessionId === undefined) {
    let total = 0;
    for (const bucket of store.values()) total += bucket.size;
    store.clear();
    return total;
  }
  const sid = normalizeSessionKey(sessionId);
  if (!sid) return 0;
  const bucket = store.get(sid);
  const count = bucket ? bucket.size : 0;
  store.delete(sid);
  return count;
}

export function resolveAgentModelProvider(
  agentName: string,
  agent: { model?: string; provider?: string; tier?: ModelTier; thinking?: ThinkingLevel },
  parentModelId: string | undefined,
  parentProvider: string | undefined,
  cwd: string,
  explicit?: ModelOverride,
  isAvailable: (ref: ModelRef) => boolean = () => true,
): { model: string | undefined; provider: string | undefined; thinking?: ThinkingLevel; tierModels?: ModelRef[] } {
  const overrides = getSetting(cwd, "agent_overrides");
  const override = overrides[agentName];
  const namesModel = (entry: { model?: unknown; provider?: unknown } | undefined): boolean =>
    Boolean(entry && (entry.model !== undefined || entry.provider !== undefined));
  const pinned = Boolean(explicit?.model || explicit?.provider) || namesModel(override);
  const tier = explicit?.tier ?? (agent.model || agent.provider ? undefined : agent.tier);
  const tierModels = pinned ? [] : resolveTierModels(cwd, tier).filter(isAvailable);
  const tierModel = tierModels[0];

  // Resolve each field independently through the priority chain:
  // explicit > agent_overrides[name] > agent frontmatter > agent_provider/agent_model setting > parent
  // null in overrides = skip settings, use parent directly.
  function resolveModel(): string | undefined {
    if (explicit?.model) return explicit.model;
    if (override) {
      if (override.model === null) return parentModelId;
      if (override.model) return override.model;
    }
    if (tierModel) return tierModel.model;
    return agent.model || getSetting(cwd, "agent_model") || parentModelId || undefined;
  }

  function resolveProvider(): string | undefined {
    if (explicit?.provider) return explicit.provider;
    if (override) {
      if (override.provider === null) return parentProvider;
      if (override.provider) return override.provider;
    }
    if (tierModel) return tierModel.provider;
    return agent.provider || getSetting(cwd, "agent_provider") || parentProvider || undefined;
  }

  // Thinking priority: agent_overrides[name] > agent frontmatter > undefined
  // null in overrides = skip frontmatter, inherit parent session thinking level.
  function resolveThinking(): ThinkingLevel | undefined {
    if (override) {
      if (override.thinking === null) return undefined;
      if (override.thinking && isThinkingLevel(override.thinking)) return override.thinking;
    }
    return agent.thinking && isThinkingLevel(agent.thinking) ? agent.thinking : undefined;
  }

  const thinking = resolveThinking();
  return {
    model: resolveModel(),
    provider: resolveProvider(),
    ...(tierModels.length > 0 ? { tierModels } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}
