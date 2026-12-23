/**
 * `/optimize` slash command, persistent TUI footer badge, and `memory_optimize_resolve` tool
 * for Dream efficiency findings (issue #2066).
 *
 * Efficiency proposals (`destination: "optimize"` in `.pi/memory/promotions.md`) are NEVER
 * injected into `<project_memory>` (zero normal-turn token bloat). They surface only via:
 * - TUI footer badge (`⚡N`, hidden when 0) with hover/click tooltip
 * - PiDash `MemoryPanel` & `GET /api/memory`
 * - Explicit `/optimize` (and `/optimize dismiss <id|all>`) slash command
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { ICON_OPTIMIZE } from "./icons.js";
import {
  dismissAllOptimizations,
  listProposedOptimizations,
  setPromotionStatus,
  updatePromotionStatuses,
  type PromotionCandidate,
} from "./promotion-queue.js";
import { clearSlot, clearSlotTooltip, setSlot, setSlotTooltip } from "./status-bar.js";

const log = createLogger("optimize-command");

export const PROMOTIONS_CHANGED_EVENT = "orchestrator:promotions-changed";
const MAX_TOOLTIP_ITEMS = 5;

function safeFg(theme: Theme | undefined, color: Parameters<Theme["fg"]>[0], text: string): string {
  if (!theme) return text;
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

/** Build a structured `/optimize` review prompt from pending efficiency proposals. */
export function buildOptimizePrompt(pending: readonly PromotionCandidate[]): string {
  const items = pending.map((c, idx) => {
    const parts = [
      `${idx + 1}. [${c.id}] ${c.text}`,
      ...(c.targetFile ? [`   - target_file: ${c.targetFile}`] : []),
      ...(c.measuredWaste ? [`   - measured_waste: ${c.measuredWaste}`] : []),
      ...(c.evidenceCount !== undefined ? [`   - evidence_count: ${c.evidenceCount}`] : []),
      ...(c.suggestion ? [`   - suggestion: ${c.suggestion}`] : []),
      `   - reason: ${c.reason}`,
    ];
    return parts.join("\n");
  });

  return [
    `Review the following ${pending.length} pending efficiency finding(s) from \`.pi/memory/promotions.md\`:`,
    "",
    ...items,
    "",
    "Instructions:",
    "1. Inspect each referenced file, script, skill, or config to verify the waste is real and still present (never trust proposal metadata blindly).",
    "2. Present a concise, ranked summary with verified impact, estimated token/time savings, and concrete fix for each real finding (flag any stale/false positives).",
    "3. Call `ask_user` to let the user choose which items to apply and which to dismiss — NEVER mutate scripts, repo code, `rtk` config, prompts, or `rules/` before explicit user approval.",
    "4. After applying approved fixes and/or dismissing declined items, call `memory_optimize_resolve` with `{ resolutions: [{ id, status: 'applied' | 'rejected' }] }` so `.pi/memory/promotions.md` and the TUI/PiDash badge update immediately.",
  ].join("\n");
}

/** Build the footer tooltip content for pending efficiency findings. */
export function buildOptimizeTooltipContent(
  pending: readonly PromotionCandidate[],
  theme?: Theme,
): { title: string; lines: string[]; maxWidth: number; maxLines: number } | null {
  if (pending.length === 0) return null;
  const lines: string[] = [];
  for (const item of pending.slice(0, MAX_TOOLTIP_ITEMS)) {
    const target = item.targetFile ? `${item.targetFile}: ` : "";
    const waste = item.measuredWaste ? ` (${item.measuredWaste})` : "";
    const summary = `${target}${item.text}${waste}`.slice(0, 68);
    lines.push(`• ${summary}`);
  }
  const extra = pending.length - MAX_TOOLTIP_ITEMS;
  if (extra > 0) {
    lines.push(safeFg(theme, "dim", `… +${extra} more`));
  }
  lines.push(safeFg(theme, "accent", "Run /optimize to review & apply"));
  return {
    title: `Efficiency Findings (${pending.length})`,
    lines,
    maxWidth: 76,
    maxLines: lines.length + 1,
  };
}

/**
 * Refresh the persistent TUI footer badge (`3c-optimize`, hidden when 0) and its tooltip.
 * Returns the count of pending `optimize` proposals.
 */
export function refreshOptimizeBadge(cwd: string, ctx: any): number {
  const pending = listProposedOptimizations(cwd);
  if (!ctx?.ui || !isLiveExtensionCtx(ctx)) {
    if (pending.length === 0) clearSlotTooltip("optimize");
    return pending.length;
  }
  try {
    if (pending.length === 0) {
      clearSlot("optimize", ctx);
      clearSlotTooltip("optimize");
    } else {
      const badge = safeFg(ctx.ui.theme, "warning", `${ICON_OPTIMIZE}${pending.length}`);
      setSlot("optimize", badge, ctx);
      setSlotTooltip("optimize", (theme) => buildOptimizeTooltipContent(pending, theme));
    }
  } catch (err) {
    log.debug("optimize_badge_refresh_failed", { error: String((err as Error)?.message ?? err).slice(0, 120) });
  }
  return pending.length;
}

/** Argument completions for `/optimize` (`dismiss`, `dismiss all`, and pending finding IDs). */
export function optimizeArgumentCompletions(cwd: string, prefix: string): AutocompleteItem[] | null {
  const trimmed = prefix.trimStart();
  const hasTrailingSpace = /\s$/.test(prefix);
  const tokens = trimmed ? trimmed.split(/\s+/) : [];

  if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
    const part = (tokens[0] ?? "").toLowerCase();
    const candidates: AutocompleteItem[] = [
      { value: "dismiss ", label: "dismiss", description: "Dismiss a finding ID or 'all' (0 LLM tokens)" },
    ];
    const matched = candidates.filter((c) => c.label.startsWith(part));
    return matched.length > 0 ? matched : null;
  }

  if (tokens[0] === "dismiss") {
    const part = hasTrailingSpace ? "" : (tokens[1] ?? "").toLowerCase();
    const pending = listProposedOptimizations(cwd);
    const items: AutocompleteItem[] = [
      {
        value: "dismiss all",
        label: "all",
        description: `Dismiss all ${pending.length} pending efficiency finding(s)`,
      },
      ...pending.map((p) => ({
        value: `dismiss ${p.id}`,
        label: p.id,
        description: (p.targetFile ? `${p.targetFile} — ${p.text}` : p.text).slice(0, 72),
      })),
    ];
    const matched = items.filter((item) => item.label.toLowerCase().includes(part));
    return matched.length > 0 ? matched : null;
  }

  return null;
}

/**
 * Register the `/optimize` slash command, `memory_optimize_resolve` deferred tool,
 * and TUI footer badge lifecycle listeners.
 */
export function registerOptimizeCommand(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    log.debug("optimize_command_skipped_subagent_child");
    return;
  }

  let lastCwd = "";
  let lastCtx: any = null;
  let initialized = false;

  const notifyPromotionsChanged = (cwd: string): void => {
    refreshOptimizeBadge(cwd, lastCtx);
    try {
      pi.events?.emit?.(PROMOTIONS_CHANGED_EVENT, { cwd });
    } catch {
      /* ignore stale event emitter */
    }
  };

  let unsubPromotions: (() => void) | undefined;
  const ensurePromotionsSubscription = (): void => {
    if (unsubPromotions) return;
    try {
      const unsub = pi.events?.on?.(PROMOTIONS_CHANGED_EVENT, (data: unknown) => {
        const payload = (typeof data === "object" && data !== null ? data : {}) as { cwd?: unknown };
        const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : lastCwd;
        if (!cwd) return;
        refreshOptimizeBadge(cwd, lastCtx);
      });
      if (typeof unsub === "function") unsubPromotions = unsub;
    } catch {
      /* ignore */
    }
  };
  ensurePromotionsSubscription();

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    if (ctx?.cwd) lastCwd = ctx.cwd;
    initialized = true;
    ensurePromotionsSubscription();
    if (lastCwd) refreshOptimizeBadge(lastCwd, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    if (ctx?.cwd) lastCwd = ctx.cwd;
    if (lastCwd) refreshOptimizeBadge(lastCwd, ctx);
  });

  pi.on("before_agent_start", (_event, ctx) => {
    lastCtx = ctx;
    if (ctx?.cwd) lastCwd = ctx.cwd;
    if (!initialized && lastCwd) {
      initialized = true;
      refreshOptimizeBadge(lastCwd, ctx);
    }
  });

  pi.on("session_shutdown", (event) => {
    const reason = (event as { reason?: unknown })?.reason;
    if (!reason || reason === "quit" || reason === "reload") {
      clearSlotTooltip("optimize");
      try {
        unsubPromotions?.();
      } catch {
        /* ignore */
      }
      unsubPromotions = undefined;
    }
  });

  pi.registerCommand("optimize", {
    description: "Review pending Dream efficiency findings (or `/optimize dismiss <id|all>`)",
    getArgumentCompletions: (prefix: string) => optimizeArgumentCompletions(lastCwd || process.cwd(), prefix),
    handler: async (args: string, ctx: any) => {
      const cwd = ctx?.cwd || lastCwd || process.cwd();
      lastCwd = cwd;
      if (ctx) lastCtx = ctx;
      const trimmed = (args ?? "").trim();

      if (trimmed) {
        const parts = trimmed.split(/\s+/);
        if (parts[0]?.toLowerCase() === "dismiss") {
          const target = parts[1]?.trim() ?? "";
          if (!target) {
            ctx?.ui?.notify?.("Usage: /optimize dismiss <id|all>", "warning");
            return;
          }
          if (target.toLowerCase() === "all") {
            const count = dismissAllOptimizations(cwd);
            notifyPromotionsChanged(cwd);
            log.info("optimize_dismiss_all", { cwd, count });
            ctx?.ui?.notify?.(
              count > 0
                ? `Dismissed ${count} pending efficiency finding(s).`
                : "No pending efficiency findings to dismiss.",
              "info",
            );
            return;
          }
          const pending = listProposedOptimizations(cwd);
          const match = pending.find((p) => p.id === target);
          if (!match) {
            ctx?.ui?.notify?.(`No pending efficiency finding with id "${target}".`, "warning");
            return;
          }
          const ok = setPromotionStatus(cwd, match.id, "rejected");
          notifyPromotionsChanged(cwd);
          log.info("optimize_dismiss_one", { cwd, id: match.id, ok });
          ctx?.ui?.notify?.(
            ok ? `Dismissed efficiency finding ${match.id}.` : `Failed to dismiss efficiency finding ${match.id}.`,
            ok ? "info" : "error",
          );
          return;
        }
        ctx?.ui?.notify?.("Usage: /optimize | /optimize dismiss <id|all>", "warning");
        return;
      }

      const pending = listProposedOptimizations(cwd);
      refreshOptimizeBadge(cwd, ctx);
      if (pending.length === 0) {
        log.debug("optimize_command_no_pending", { cwd });
        ctx?.ui?.notify?.("No pending efficiency findings.", "info");
        return;
      }

      log.info("optimize_command_dispatch", { cwd, count: pending.length });
      const prompt = buildOptimizePrompt(pending);
      pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    },
  });

  pi.registerTool({
    name: "memory_optimize_resolve",
    label: "Resolve Efficiency Findings",
    exposure: "deferred",
    namespace: TOOL_NAMESPACES.memory,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Mark pending efficiency findings in `.pi/memory/promotions.md` as 'applied' or 'rejected' and refresh the TUI/PiDash badge.",
    parameters: Type.Object({
      resolutions: Type.Array(
        Type.Object({
          id: Type.String({ description: "12-char promotion candidate ID" }),
          status: Type.Union([Type.Literal("applied"), Type.Literal("rejected")], {
            description: "'applied' after user-approved fix, or 'rejected' when dismissed",
          }),
        }),
        { description: "List of efficiency finding resolutions to persist" },
      ),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx?.cwd || lastCwd || process.cwd();
      lastCwd = cwd;
      const pendingById = new Set(listProposedOptimizations(cwd).map((c) => c.id));
      const validUpdates = (params.resolutions ?? []).filter((r) => pendingById.has(r.id));
      const updated = validUpdates.length > 0 ? updatePromotionStatuses(cwd, validUpdates) : 0;
      notifyPromotionsChanged(cwd);
      const remaining = listProposedOptimizations(cwd).length;
      log.info("memory_optimize_resolve", { cwd, requested: params.resolutions?.length ?? 0, updated, remaining });
      return {
        content: [
          {
            type: "text" as const,
            text: `Updated ${updated} efficiency finding(s). Remaining pending: ${remaining}.`,
          },
        ],
        details: { updated, remaining },
      };
    },
  });
}
