/**
 * Resolve effective model/provider/thinking for an agent.
 * Each field resolved independently through priority chain:
 * - model/provider: explicit > agent_overrides[name] > agent frontmatter > agent_provider/agent_model setting > parent
 *   (null in overrides = skip settings & frontmatter, use parent directly)
 * - thinking: explicit > agent_overrides[name] > agent frontmatter > undefined
 *   (null in overrides = skip frontmatter, inherit parent/default)
 */

import { isThinkingLevel, type ThinkingLevel } from "../shared/thinking-levels.js";
import { getSetting } from "./project-settings.js";

export function resolveAgentModelProvider(
  agentName: string,
  agent: { model?: string; provider?: string; thinking?: ThinkingLevel },
  parentModelId: string | undefined,
  parentProvider: string | undefined,
  cwd: string,
  explicit?: { model?: string; provider?: string; thinking?: ThinkingLevel },
): { model: string | undefined; provider: string | undefined; thinking?: ThinkingLevel } {
  const overrides = getSetting(cwd, "agent_overrides");
  const override = overrides[agentName];

  // Resolve each field independently through the priority chain:
  // explicit > agent_overrides[name] > agent frontmatter > agent_provider/agent_model setting > parent
  // null in overrides = skip settings, use parent directly.
  function resolveModel(): string | undefined {
    if (explicit?.model) return explicit.model;
    if (override) {
      if (override.model === null) return parentModelId;
      if (override.model) return override.model;
    }
    return agent.model || getSetting(cwd, "agent_model") || parentModelId || undefined;
  }

  function resolveProvider(): string | undefined {
    if (explicit?.provider) return explicit.provider;
    if (override) {
      if (override.provider === null) return parentProvider;
      if (override.provider) return override.provider;
    }
    return agent.provider || getSetting(cwd, "agent_provider") || parentProvider || undefined;
  }

  // Thinking priority: explicit > agent_overrides[name] > agent frontmatter > undefined
  // null in overrides = skip frontmatter, inherit parent/default.
  function resolveThinking(): ThinkingLevel | undefined {
    if (explicit?.thinking && isThinkingLevel(explicit.thinking)) return explicit.thinking;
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
    ...(thinking !== undefined ? { thinking } : {}),
  };
}
