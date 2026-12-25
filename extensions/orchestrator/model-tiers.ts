/**
 * Model tiers: the user lists models for hard (`high`), simple (`low`) and mechanical (`free`)
 * work, and every agent declares the tier its usual work needs.
 *
 * No model is asked which tier to use. An agent's `tier:` decides, and the caller can name another
 * tier for one call. Within a tier the first model with a login runs; the others, then the models
 * of the stronger tiers, take over when it fails.
 */

import { parseProviderModelSpec, type ModelRef } from "../shared/model-fallback.js";
import { getSetting } from "./project-settings.js";

export const MODEL_TIERS = ["free", "low", "high"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/** Model and tier a caller asks for in one `subagent` call. */
export interface ModelOverride {
  model?: string;
  provider?: string;
  tier?: ModelTier;
}

export function isModelTier(value: unknown): value is ModelTier {
  return (MODEL_TIERS as readonly unknown[]).includes(value);
}

function listTier(cwd: string, tier: ModelTier): ModelRef[] {
  return getSetting(cwd, `${tier}_tier_models`).flatMap((spec) => parseProviderModelSpec(spec) ?? []);
}

/**
 * Models for `tier` in the order they are tried, or none when the tier is not configured.
 * Free work moves to the low models when no free model is listed. Low work never moves to the high
 * models for that reason alone: without a list it stays on the session model.
 */
export function resolveTierModels(cwd: string, tier: ModelTier | undefined): ModelRef[] {
  if (!tier) return [];
  const lists = MODEL_TIERS.slice(MODEL_TIERS.indexOf(tier)).map((name) => listTier(cwd, name));
  const usable = tier === "free" ? lists[0].length + lists[1].length : lists[0].length;
  return usable > 0 ? lists.flat() : [];
}
