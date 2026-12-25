import type { ModelOverride, ModelTier } from "./model-tiers.js";

/** Parse 'provider/model-id' into separate provider and model. Plain 'model-id' returns undefined provider. */
export function parseModelOverride(modelStr: string | undefined): ModelOverride | undefined {
  if (!modelStr) return undefined;
  const trimmed = modelStr.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx).trim();
    const model = trimmed.slice(slashIdx + 1).trim();
    if (!provider || !model) return undefined;
    return { provider, model };
  }
  return { model: trimmed };
}

/** One task's model and tier on top of the call's. A task that names its own model or tier uses only that. */
export function mergeModelOverride(
  task: { model?: string; tier?: ModelTier },
  explicit: ModelOverride | undefined,
): ModelOverride | undefined {
  const parsed = parseModelOverride(task.model);
  if (!parsed) return task.tier ? { tier: task.tier } : explicit;
  return {
    model: parsed.model || explicit?.model,
    provider: parsed.provider || explicit?.provider,
  };
}
