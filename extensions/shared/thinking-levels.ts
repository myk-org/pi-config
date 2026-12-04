/**
 * Canonical Pi thinking levels (Pi 1.8.0+) — single zero-dependency source of truth
 * shared across settings validation, agent frontmatter, subagent spawning, providers
 * restore, and settings TUI without circular imports.
 */

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}
