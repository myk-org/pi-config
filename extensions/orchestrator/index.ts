/**
 * Orchestrator Extension for pi
 *
 * Bundles:
 * - Subagent tool (based on pi's subagent example, with package agent discovery)
 * - Enforcement handlers (python/pip, git protection, dangerous commands)
 * - Rule injection & memory loading (before_agent_start)
 * - Slash commands (/async, /cron, /worktree, /adopt-skill, /pi-config-settings)
 * - Notifications and status line
 * - Session validation (required tools check)
 * - Async agent infrastructure
 * - ask_user tool
 * - Memory dreaming (background consolidation)
 */

import { SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerAfkState } from "./afk-state.js";
import { registerAskUser } from "./ask-user.js";
import { discoverAgents } from "./agents.js";
import { registerAsyncAgents } from "./async-agents.js";
import { registerDreaming } from "./dreaming.js";
import { registerEnforcement } from "./enforcement.js";
import { registerMalformedResponseRecovery } from "./malformed-response-recovery.js";
import { registerStreamLoopGuard } from "./stream-loop-guard.js";
import { registerToolArgGuard } from "./tool-arg-guard.js";
import { ensureGlobalSettingsDefaults, getSetting, registerProjectSettings, resolveSetting } from "./project-settings.js";
import { appendSessionUsage } from "./usage-recording.js";
import {
  type DecisionModelRegistryLike,
  getDecisionModelStats,
  registerDecisionModelRuntime,
  resolveDecisionModelConfig,
} from "../shared/decision-model.js";
import { registerRules } from "./rules.js";
import { registerSessionValidation } from "./session-validation.js";
import { registerTmpCleanup } from "./tmp-cleanup.js";
import { registerStatusLine } from "./status-line.js";
import { registerSubagentTool } from "./subagent-tool.js";
import { registerGithubAutocomplete } from "./github-autocomplete.js";
import { registerExtendedAutocomplete } from "./extended-autocomplete.js";
import { registerCron } from "./cron.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  publishWorkloadSources,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { registerStatus } from "./status.js";
import { registerWorktree } from "./worktree.js";
import { registerNvim } from "./nvim.js";
import { registerPreferenceExtractor } from "./preference-extractor.js";
import { registerSkillMaintenance } from "./skill-maintenance.js";
import { registerMandatorySkills } from "./mandatory-skills.js";
import { registerMemoryTools } from "./memory-tools.js";
import { registerReviewUI } from "./review-ui.js";
import { registerSessionSearch } from "./session-search.js";
import { closeStateDbs } from "./state-db.js";
import { registerSettingsTui } from "./settings-tui.js";
import { registerSettingsTools } from "./settings-tools.js";
import { buildSituationReport } from "./situation-report.js";
import { listTopics, readAllTopicEntries } from "./memory-tree.js";
import { loadLastLintSummary } from "./memory-lint.js";
import { summarizeMemoryProvenance } from "./memory-provenance.js";
import { entryHash, loadScores, VALID_CATEGORIES, type MemoryCategory } from "./memory-scoring.js";
import { vectorSearch } from "./memory-embeddings.js";
import { addMemoryEntry, removeMemoryEntry } from "./memory-store.js";
import { registerMarkdownTransformer } from "./markdown-transformer.js";
import { registerTrail } from "./trail.js";
import { registerReviewLearning } from "./review-learning.js";
import { registerPrRetro } from "./pr-retro.js";
import { registerEfficiencyCollector } from "./efficiency-collector.js";
import { registerOptimizeCommand, PROMOTIONS_CHANGED_EVENT } from "./optimize-command.js";
import {
  dismissAllOptimizations,
  listProposedOptimizations,
  resolveProposedOptimizations,
  type PromotionCandidate,
} from "./promotion-queue.js";
import { registerSecretObfuscation } from "./secret-obfuscation.js";
import { registerUntrustedContentFencing } from "./untrusted-content.js";
import { registerSessionSpill } from "./session-spill.js";
import { registerToolResultImagePruning } from "./tool-result-images.js";
import { registerAutoCompact } from "./auto-compact.js";
import { registerCompactionGuard } from "./compaction-guard.js";
import { registerMagicKeywords } from "./magic-keywords.js";
import { registerAdvisor } from "./advisor.js";
import { registerSnapshots } from "./snapshots.js";
import { registerQaOverlay } from "./qa-overlay.js";
import { assertMinPiVersionOnLoad, ensureGitSshTimeout, isRunningInContainer, terminalNotify } from "./utils.js";
import { createLogger } from "../shared/logger.js";
import { buildFallbackModels, formatModelRef } from "../shared/model-fallback.js";
import { emitIfLive, hasInteractiveTui, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createBridgedUi } from "../shared/ui-bridge.js";
import { createSubagentConfirmBridgeServer } from "./subagent-confirm-bridge.js";
import {
  TOGGLE_ALL_WIDGETS_EVENT,
  registerWidgetShortcut,
  setWidgetShortcutActive,
  toggleAllWidgets,
} from "../shared/widget-visibility.js";
import { registerProviderStreamLog } from "../shared/provider-stream-log.js";
import { migrateMcpConfig } from "../shared/mcp-config-migration.js";
import { setGlobalSessionId } from "../shared/file-logger.js";
import { registerDaemonManageTool } from "../shared/daemon-manager.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
// TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
import { registerCodemodeUnfinishedCallGuard } from "../shared/pi-upstream-workarounds.js";
import { registerCodemodeActivation } from "./codemode-activation.js";

const IN_CONTAINER = isRunningInContainer();
ensureGitSshTimeout();

const log = createLogger("orchestrator");

export default function (pi: ExtensionAPI) {
  assertMinPiVersionOnLoad("orchestrator");

  // Set global session ID FIRST so all fileLog callers get per-session files.
  // Seed missing schema defaults into ~/.pi/pi-config-settings.json once per interactive TUI startup.
  let seededGlobalDefaults = false;
  let lastModelRegistry: DecisionModelRegistryLike | null = null;
  let liveSessionCtx: any | null = null;
  const liveSessionModel = (): { provider?: string; model?: string } | undefined => {
    const model = getLiveSessionCtx()?.model;
    return model ? { provider: String(model.provider), model: model.id } : undefined;
  };
  const getLiveSessionCtx = (): any | null => {
    if (!isLiveExtensionCtx(liveSessionCtx)) {
      liveSessionCtx = null;
      return null;
    }
    return liveSessionCtx;
  };
  pi.on("session_start", (_event, ctx) => {
    const reason = (_event as any)?.reason ?? "unknown";
    const sid = ctx.sessionManager?.getSessionId?.();
    log.info("session_start", reason, sid ?? "?");
    if (isLiveExtensionCtx(ctx)) {
      liveSessionCtx = ctx;
    }
    if (sid) setGlobalSessionId(sid);
    if ((ctx as any)?.modelRegistry) {
      lastModelRegistry = (ctx as any).modelRegistry;
    }
    if (!seededGlobalDefaults && hasInteractiveTui(ctx)) {
      const seedResult = ensureGlobalSettingsDefaults({ interactive: true });
      if (seedResult.skippedReason !== "write_error") {
        seededGlobalDefaults = true;
      }
    }
  });
  pi.on("before_agent_start", (_event, ctx) => {
    if (isLiveExtensionCtx(ctx)) {
      liveSessionCtx = ctx;
    }
    if ((ctx as any)?.modelRegistry) {
      lastModelRegistry = (ctx as any).modelRegistry;
    }
  });

  // ── Pidash command handler bridge ──────────────────────────────────
  // TODO: Remove once pidash uses PiClient/RemoteSession (#732) — native
  // command dispatch via RemoteSession.submit() eliminates the need for
  // this event-based handler forwarding.
  const originalRegisterCommand = pi.registerCommand.bind(pi);
  const commandHandlerRegistry = new Map<string, Function>();

  pi.registerCommand = (name: string, options: any) => {
    if (options?.handler) {
      const origHandler = options.handler;
      options.handler = async (args: string, ctx: any) => {
        pi.events.emit("pidash:command-ctx", ctx);
        return origHandler(args, ctx);
      };
      commandHandlerRegistry.set(name, options.handler);
      // Notify pidash extension about new command handler
      pi.events.emit("pidash:register-command", { name, handler: options.handler });
    }
    return originalRegisterCommand(name, options);
  };

  // Replay all registered command handlers when pidash requests them
  // (handles extension load order — pidash may load after orchestrator)
  // TODO: Remove once pidash uses PiClient/RemoteSession (#732)
  pi.events.on("pidash:request-commands", () => {
    for (const [name, handler] of commandHandlerRegistry) {
      pi.events.emit("pidash:register-command", { name, handler });
    }
  });

  // ── #968 part E: memory status surface for pidash ──────────────────
  // Read-only snapshot through the live orchestrator memory modules —
  // situation report, topic hotness, entry counts, budget usage.
  // The requesting session's cwd comes in the event payload (the pidash
  // browser may be watching a session in a different project than this
  // process's cwd).
  pi.events.on("pidash:memory-status-request", (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as { cwd?: unknown; requestId?: unknown };
    const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    try {
      const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
      const report = buildSituationReport(cwd);
      const topics = listTopics(cwd).map((t) => ({
        name: t.name,
        entryCount: t.entryCount,
        hotness: Math.round(t.hotness),
        newestEntry: t.newestEntry,
      }));
      const usageMatch = report.match(/# Project Memory \[([0-9]+)%[^\]]*\]/);
      const lint = loadLastLintSummary(cwd);
      const provenance = summarizeMemoryProvenance(cwd);
      const dmConfig = resolveDecisionModelConfig(cwd);
      const dmStats = getDecisionModelStats();
      const mapOptimization = (c: PromotionCandidate) => ({
        id: c.id,
        text: c.text,
        targetFile: c.targetFile ?? null,
        measuredWaste: c.measuredWaste ?? null,
        suggestion: c.suggestion ?? null,
        evidenceCount: c.evidenceCount ?? null,
        reason: c.reason,
        created: c.createdAt,
      });
      const pendingOptimizations = listProposedOptimizations(cwd).map(mapOptimization);
      pi.events.emit("pidash:memory-status", {
        ...(requestId ? { requestId } : {}),
        topics,
        usagePct: usageMatch ? Number(usageMatch[1]) : null,
        report,
        lint,
        provenance,
        pendingOptimizations,
        pendingOptimizationCount: pendingOptimizations.length,
        decisionModel: {
          enabled: dmConfig.enabled,
          provider: dmConfig.provider,
          modelId: dmConfig.modelId,
          telemetry: dmStats.memoryTelemetry,
        },
      });
      log.info("pidash_memory_status_sent", {
        topics: topics.length,
        pendingOptimizations: pendingOptimizations.length,
      });
    } catch (e: any) {
      log.warn("pidash_memory_status_failed", { error: e?.message });
      pi.events.emit("pidash:memory-status", {
        ...(requestId ? { requestId } : {}),
        topics: [],
        usagePct: null,
        report: "",
        pendingOptimizations: [],
        pendingOptimizationCount: 0,
        error: e?.message,
      });
    }
  });

  pi.events.on("pidash:memory-optimize-dismiss-request", (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as {
      cwd?: unknown;
      id?: unknown;
      requestId?: unknown;
    };
    const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    const serializePending = () =>
      listProposedOptimizations(cwd).map((c) => ({
        id: c.id,
        text: c.text,
        targetFile: c.targetFile ?? null,
        measuredWaste: c.measuredWaste ?? null,
        suggestion: c.suggestion ?? null,
        evidenceCount: c.evidenceCount ?? null,
        reason: c.reason,
        created: c.createdAt,
      }));
    try {
      if (!id) {
        const pendingOptimizations = serializePending();
        pi.events.emit("pidash:memory-optimize-dismiss-result", {
          ...(requestId ? { requestId } : {}),
          ok: false,
          id: "",
          dismissed: 0,
          pendingOptimizations,
          pendingOptimizationCount: pendingOptimizations.length,
          message: "Optimization finding id is required.",
        });
        return;
      }
      let dismissed = 0;
      if (id.toLowerCase() === "all") {
        dismissed = dismissAllOptimizations(cwd);
      } else {
        dismissed = resolveProposedOptimizations(cwd, [{ id, status: "rejected" }]);
      }
      if (dismissed > 0) {
        pi.events.emit(PROMOTIONS_CHANGED_EVENT, { cwd });
      }
      const pendingOptimizations = serializePending();
      const ok = dismissed > 0 || id.toLowerCase() === "all";
      log.info("pidash_memory_optimize_dismiss", { cwd, id, dismissed, remaining: pendingOptimizations.length });
      pi.events.emit("pidash:memory-optimize-dismiss-result", {
        ...(requestId ? { requestId } : {}),
        ok,
        id,
        dismissed,
        pendingOptimizations,
        pendingOptimizationCount: pendingOptimizations.length,
        message:
          dismissed > 0
            ? `Dismissed ${dismissed} efficiency finding(s).`
            : id.toLowerCase() === "all"
              ? "No pending efficiency findings to dismiss."
              : `No pending efficiency finding with id "${id}".`,
      });
    } catch (e: any) {
      log.warn("pidash_memory_optimize_dismiss_failed", { error: e?.message });
      pi.events.emit("pidash:memory-optimize-dismiss-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        id,
        dismissed: 0,
        message: e?.message || "Failed to dismiss efficiency finding.",
      });
    }
  });

  pi.events.on(PROMOTIONS_CHANGED_EVENT, (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as { cwd?: unknown };
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    try {
      const pendingOptimizations = listProposedOptimizations(cwd).map((c) => ({
        id: c.id,
        text: c.text,
        targetFile: c.targetFile ?? null,
        measuredWaste: c.measuredWaste ?? null,
        suggestion: c.suggestion ?? null,
        evidenceCount: c.evidenceCount ?? null,
        reason: c.reason,
        created: c.createdAt,
      }));
      pi.events.emit("pidash:memory-optimizations-changed", {
        cwd,
        pendingOptimizations,
        pendingOptimizationCount: pendingOptimizations.length,
      });
    } catch (e: any) {
      log.warn("pidash_memory_optimizations_changed_failed", { error: e?.message });
    }
  });

  pi.events.on("pidash:memory-search-request", async (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as {
      cwd?: unknown;
      query?: unknown;
      category?: unknown;
      requestId?: unknown;
    };
    const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    const query = typeof payload.query === "string" ? payload.query.trim() : "";
    const category = typeof payload.category === "string" && payload.category.trim() ? payload.category.trim() : undefined;
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    if (!query) {
      pi.events.emit("pidash:memory-search-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        query: "",
        results: [],
        error: "Search query is required.",
      });
      return;
    }
    if (category && !VALID_CATEGORIES.includes(category as MemoryCategory)) {
      pi.events.emit("pidash:memory-search-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        query,
        results: [],
        error: `Invalid category "${category}". Valid: ${VALID_CATEGORIES.join(", ")}.`,
      });
      return;
    }
    try {
      const topicEntries = readAllTopicEntries(cwd);
      const scores = loadScores(cwd);
      const queryLower = query.toLowerCase();
      const filtered = topicEntries.filter((e) => !category || e.category === category);
      const keywordMatches = filtered.filter(
        (e) => e.text.toLowerCase().includes(queryLower) || e.category.includes(queryLower),
      );
      let vectorMatches: Array<{ text: string; category: string; pinned: boolean; similarity?: number }> = [];
      try {
        vectorMatches = await vectorSearch(
          cwd,
          query,
          filtered.map((e) => ({ text: e.text, category: e.category, pinned: e.pinned, fullLine: `- [${e.category}] ${e.text}` })),
        );
      } catch (vecErr: any) {
        log.debug("pidash_memory_search_vector_skipped", { error: vecErr?.message || String(vecErr) });
      }
      const topicIdByKey = new Map<string, string>();
      for (const e of filtered) {
        if (e.id) topicIdByKey.set(`${e.category}:${e.text}`, e.id);
      }
      const seen = new Set<string>();
      const merged: Array<{ text: string; category: string; pinned: boolean; similarity?: number }> = [];
      for (const hit of [...vectorMatches, ...keywordMatches]) {
        const key = `${hit.category}:${hit.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(hit);
      }
      const results = merged
        .map((entry) => {
          const hash = entryHash(`- [${entry.category}] ${entry.text}`);
          const scored = scores.entries[hash];
          const stableId = topicIdByKey.get(`${entry.category}:${entry.text}`) || scored?.id || hash.slice(0, 8);
          return {
            id: stableId,
            category: entry.category,
            text: entry.text,
            pinned: entry.pinned,
            score: scored?.score ?? 0,
            evidenceCount: scored?.evidenceCount ?? 0,
            ...(entry.similarity !== undefined ? { similarity: entry.similarity } : {}),
          };
        })
        .sort((a, b) => {
          if (a.pinned && !b.pinned) return -1;
          if (!a.pinned && b.pinned) return 1;
          return ((b.similarity ?? 0) * 100 + b.score) - ((a.similarity ?? 0) * 100 + a.score);
        })
        .slice(0, 20);
      log.info("pidash_memory_search_sent", { query: query.slice(0, 40), count: results.length });
      pi.events.emit("pidash:memory-search-result", {
        ...(requestId ? { requestId } : {}),
        ok: true,
        query,
        results,
      });
    } catch (e: any) {
      log.warn("pidash_memory_search_failed", { error: e?.message });
      pi.events.emit("pidash:memory-search-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        query,
        results: [],
        error: e?.message || "Memory search failed.",
      });
    }
  });

  pi.events.on("pidash:memory-add-request", async (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as {
      cwd?: unknown;
      text?: unknown;
      category?: unknown;
      requestId?: unknown;
    };
    const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const category = typeof payload.category === "string" && payload.category.trim() ? payload.category.trim() : "lesson";
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    if (!text) {
      pi.events.emit("pidash:memory-add-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        status: "rejected",
        category,
        text: "",
        message: "Memory text is required.",
      });
      return;
    }
    try {
      const res = await addMemoryEntry(cwd, { category, text });
      const ok = res.status === "added" || res.status === "reinforced";
      log.info("pidash_memory_add_result", { status: res.status, category });
      pi.events.emit("pidash:memory-add-result", {
        ...(requestId ? { requestId } : {}),
        ok,
        status: res.status,
        category,
        text: res.errorCode === "secret_rejected" ? "" : text,
        message: res.message,
      });
    } catch (e: any) {
      log.warn("pidash_memory_add_failed", { error: e?.message });
      pi.events.emit("pidash:memory-add-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        status: "rejected",
        category,
        text: "",
        message: e?.message || "Failed to add memory entry.",
      });
    }
  });

  pi.events.on("pidash:memory-forget-request", (data: unknown) => {
    const payload = (typeof data === "object" && data !== null ? data : {}) as {
      cwd?: unknown;
      query?: unknown;
      category?: unknown;
      requestId?: unknown;
    };
    const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
    const query = typeof payload.query === "string" ? payload.query.trim() : "";
    const category = typeof payload.category === "string" && payload.category.trim() ? payload.category.trim() : undefined;
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    if (!query) {
      pi.events.emit("pidash:memory-forget-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        message: "Query or entry ID is required to forget a memory.",
      });
      return;
    }
    if (category && !VALID_CATEGORIES.includes(category as MemoryCategory)) {
      pi.events.emit("pidash:memory-forget-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        message: `Invalid category "${category}". Valid: ${VALID_CATEGORIES.join(", ")}.`,
      });
      return;
    }
    try {
      const entries = readAllTopicEntries(cwd).filter((e) => !category || e.category === category);
      const scores = loadScores(cwd);
      const needle = query.toLowerCase();
      const annotated = entries.map((e) => {
        const hash = entryHash(`- [${e.category}] ${e.text}`);
        const scored = scores.entries[hash];
        const topicId = typeof e.id === "string" && e.id.trim() ? e.id.trim() : undefined;
        const scoreId = typeof scored?.id === "string" && scored.id.trim() ? scored.id.trim() : undefined;
        return { ...e, hash, topicId, scoreId, id: topicId || scoreId || hash.slice(0, 8) };
      });
      // 1. Exact stable ID (topic {#id}, score id, full hash, or >=8-char hash prefix)
      const idMatches = annotated.filter(
        (e) =>
          (e.topicId !== undefined && e.topicId.toLowerCase() === needle) ||
          (e.scoreId !== undefined && e.scoreId.toLowerCase() === needle) ||
          e.id.toLowerCase() === needle ||
          e.hash.toLowerCase() === needle ||
          (needle.length >= 8 && e.hash.toLowerCase().startsWith(needle)),
      );
      // 2. Exact full text match (case-insensitive)
      const exactMatches = idMatches.length > 0
        ? idMatches
        : annotated.filter((e) => e.text.toLowerCase() === needle);

      if (exactMatches.length === 0) {
        // Never auto-delete + tombstone on a loose substring fragment; return candidates with IDs instead.
        const partialMatches = annotated.filter((e) => e.text.toLowerCase().includes(needle));
        if (partialMatches.length > 0) {
          pi.events.emit("pidash:memory-forget-result", {
            ...(requestId ? { requestId } : {}),
            ok: false,
            ambiguous: true,
            candidates: partialMatches.slice(0, 5).map((m) => ({ id: m.id, category: m.category, text: m.text })),
            message: `Found ${partialMatches.length} memory entry(ies) matching "${query}". Pass an exact entry ID (e.g. ${partialMatches[0].id}) or exact text to forget.`,
          });
          return;
        }
        pi.events.emit("pidash:memory-forget-result", {
          ...(requestId ? { requestId } : {}),
          ok: false,
          message: `No memory entry matched "${query}".`,
        });
        return;
      }
      if (exactMatches.length > 1) {
        pi.events.emit("pidash:memory-forget-result", {
          ...(requestId ? { requestId } : {}),
          ok: false,
          ambiguous: true,
          candidates: exactMatches.slice(0, 5).map((m) => ({ id: m.id, category: m.category, text: m.text })),
          message: `Multiple memories (${exactMatches.length}) matched "${query}". Pass a specific entry ID or category.`,
        });
        return;
      }
      const target = exactMatches[0];
      const removed = removeMemoryEntry(cwd, target.category, target.text, { recordTombstone: true });
      const ok = removed.status === "removed";
      log.info("pidash_memory_forget_result", { ok, status: removed.status, category: target.category });
      pi.events.emit("pidash:memory-forget-result", {
        ...(requestId ? { requestId } : {}),
        ok,
        category: target.category,
        text: target.text,
        id: removed.status === "removed" ? (removed.id ?? target.id) : target.id,
        message: ok
          ? `Removed [${target.category}] ${target.text}`
          : `Could not remove memory entry (${removed.status}).`,
      });
    } catch (e: any) {
      log.warn("pidash_memory_forget_failed", { error: e?.message });
      pi.events.emit("pidash:memory-forget-result", {
        ...(requestId ? { requestId } : {}),
        ok: false,
        message: e?.message || "Failed to forget memory entry.",
      });
    }
  });

  // Extended autocomplete must register FIRST — it wraps registerCommand
  // to inject getArgumentCompletions before other modules register their commands.
  registerExtendedAutocomplete(pi);

  // Track the active session key and cwd before wiring notification callers so in-session
  // COMS peer activation (`coms_start`) and per-project `desktop_notifications` settings are
  // reflected in desktop notifications.
  let workloadSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
  let sessionCwd: string | undefined;
  const sessionTerminalNotify = (title: string, body: string, cwd?: string): void => {
    terminalNotify(title, body, { sessionKey: workloadSessionKey, cwd: cwd ?? sessionCwd });
  };

  // Shared per-session AFK state (`/afk` + Auto-AFK prompt timeout) (#1540).
  // Registered before `registerAdvisor` so `input` peeks human-relayed markers before advisor consumes them.
  registerAfkState(pi);
  registerAskUser(pi, sessionTerminalNotify);
  const bridgedUi = createBridgedUi(pi);
  const subagentConfirmBridge =
    process.env.PI_SUBAGENT_CHILD !== "1"
      ? createSubagentConfirmBridgeServer(pi, { bridgedUi, getLiveCtx: getLiveSessionCtx })
      : undefined;
  const { spawnAsyncAgent, killAsyncAgent, getAsyncJobs, getPendingAsyncJobs } = registerAsyncAgents(pi, sessionTerminalNotify, {
    confirmBridge: subagentConfirmBridge,
    discoverAgents,
  });
  registerSubagentTool(pi, spawnAsyncAgent, killAsyncAgent, {
    confirmBridge: subagentConfirmBridge,
  });
  registerProjectSettings(pi);
  registerTrail(pi);
  // Reversible secret obfuscation (#1413): restore tool_call placeholders BEFORE
  // enforcement sees arguments, obfuscate tool_result BEFORE spill/LLM, and
  // obfuscate provider-bound context without mutating static system prompts.
  const secretObfuscation = registerSecretObfuscation(pi);
  // The mandatory skill gate must fire BEFORE enforcement on tool_call: enforcement's unconditional
  // git commit/push git-expert block would otherwise mask the work/pr-mode gate message
  // (issue #2068 E2E: direct `git push` never surfaced "read skill before publishing").
  const mandatorySkills = registerMandatorySkills(pi);
  registerEnforcement(pi, IN_CONTAINER, { obfuscateToolResult: secretObfuscation.obfuscateToolResult });
  // Read tracking must run AFTER enforcement's tool_result hook so a rejected pinned-skill
  // read (isError replacement) never unlocks the gate.
  mandatorySkills.registerSkillReadTracking();
  // A rejected-before-run tool call must force a retry, not end the turn silently.
  registerToolArgGuard(pi);
  // Bounded auto-recovery when a provider aborts with MALFORMED_RESPONSE (#1333).
  registerMalformedResponseRecovery(pi);
  // Abort runaway streaming repetition/degeneration loops (#1374).
  registerStreamLoopGuard(pi);
  registerReviewUI(pi);
  registerRules(pi, getAsyncJobs);

  registerStatusLine(pi, IN_CONTAINER, sessionTerminalNotify);
  registerDreaming(pi, spawnAsyncAgent);
  registerSkillMaintenance(pi);
  const { getCronTasks } = registerCron(pi, spawnAsyncAgent);
  // #1083: peers report their OWN workload — session crons live only in this process, so the
  // coms extension must read them here rather than scan for them.
  let unregisterWorkload: (() => void) | null = null;
  const publishOwnWorkload = (ctx?: any, preserveNamedOnMissingId = false): void => {
    if (typeof ctx?.cwd === "string" && ctx.cwd) {
      sessionCwd = ctx.cwd;
    }
    const resolvedKey = ctx ? resolveBridgeSessionKey(ctx) : workloadSessionKey;
    const nextKey =
      preserveNamedOnMissingId &&
      resolvedKey === DEFAULT_BRIDGE_SESSION_KEY &&
      workloadSessionKey !== DEFAULT_BRIDGE_SESSION_KEY
        ? workloadSessionKey
        : resolvedKey;
    if (unregisterWorkload && nextKey !== workloadSessionKey) {
      unregisterWorkload();
      unregisterWorkload = null;
    }
    workloadSessionKey = nextKey;
    unregisterWorkload = publishWorkloadSources(
      { agents: getAsyncJobs, crons: getCronTasks, pendingAsyncAgents: getPendingAsyncJobs },
      workloadSessionKey,
    );
  };
  publishOwnWorkload();
  let onAllWidgetsShortcut: ((ctx: any) => void) | undefined;
  // #1084: re-publish on every session transition. The getters themselves are live, but a
  // session switch/reload must not leave peers reading a binding from the previous session.
  pi.on("session_start", (_event, ctx) => {
    log.debug("workload_sources_republish", "session_start");
    if (onAllWidgetsShortcut) setWidgetShortcutActive("widget_all_shortcut", true, onAllWidgetsShortcut);
    publishOwnWorkload(ctx);
  });
  // A watched-session switch or any other ctx change shows up as a turn in the new ctx, so
  // re-publishing here keeps the getters bound to the session that is actually running.
  pi.on("before_agent_start", (_event, ctx) => publishOwnWorkload(ctx, true));
  // A torn-down runtime must not keep answering coms drilldowns from dead getters
  // or hold open SQLite state DB handles.
  pi.on("session_shutdown", () => {
    log.debug("session_shutdown", "clearing workload sources and closing state DBs");
    liveSessionCtx = null;
    if (onAllWidgetsShortcut) setWidgetShortcutActive("widget_all_shortcut", false, onAllWidgetsShortcut);
    unregisterWorkload?.();
    unregisterWorkload = null;
    closeStateDbs();
  });
  registerSessionValidation(pi);
  registerGithubAutocomplete(pi);
  registerStatus(pi, IN_CONTAINER, getAsyncJobs, getCronTasks);
  registerWorktree(pi);
  registerDaemonManageTool(pi);
  registerNvim(pi);
  registerPreferenceExtractor(pi);
  registerMemoryTools(pi);
  registerReviewLearning(pi);
  registerPrRetro(pi, spawnAsyncAgent);
  registerEfficiencyCollector(pi);
  registerOptimizeCommand(pi);
  registerTmpCleanup(pi);
  registerSessionSearch(pi);
  registerSettingsTui(pi);
  registerSettingsTools(pi);
  registerMarkdownTransformer(pi);
  // Delimiter-neutralized data fences for external/untrusted tool results (#1576).
  // Registered BEFORE registerSessionSpill so spilled previews remain fenced.
  registerUntrustedContentFencing(pi);
  // TODO(pi-upstream): revert once @earendil-works/pi-coding-agent settles pending codemode calls upstream (#1578).
  // Warn when a codemode script fails/returns with cancelled or still-running nested calls.
  registerCodemodeUnfinishedCallGuard(pi);
  // Register session spill LAST among tool_result hooks so enforcement, trail,
  // review-learning, pr-retro, and skill-maintenance inspect full outputs first (#1420).
  registerSessionSpill(pi);
  // Limit on old tool-result images sent to the model (#1577).
  registerToolResultImagePruning(pi);
  // Make Pi compact at auto_compact_threshold_tokens / _pct, also during a long run (#1486).
  registerAutoCompact(pi, SettingsManager);
  // Compaction input-budget guard on session_before_compact (#1762): registered after
  // registerRules() so spurious-overflow cancellation and standing-memory prepending run first.
  registerCompactionGuard(pi);
  // Per-turn reasoning-effort magic keywords (`ultrathink` / `chillax`) (#1418).
  registerMagicKeywords(pi);
  // Opt-in background read-only advisor/watchdog model (default disabled) (#1419).
  registerAdvisor(pi);
  // Wire opt-in decision-model runtime settings (mtime-fresh) + usage recording (#1857, #1855).
  registerDecisionModelRuntime({
    getSetting: (cwd, key) => resolveSetting(cwd, key, { verifyFresh: true })?.value,
    appendSessionUsage,
    pi,
    getModelRegistry: () => lastModelRegistry,
    getFallbackModels: (cwd) =>
      getSetting(cwd, "backup_model_failover_enabled") === true
        ? buildFallbackModels({ main: liveSessionModel(), backups: getSetting(cwd, "backup_models") }).map(formatModelRef)
        : [],
  });
  // Git-backed per-turn file snapshots with /undo and /redo (#1449).
  registerSnapshots(pi);
  // Human Q&A reader overlay (/qa, Alt+Q), 1-key quoting, and buried-answer hint (#1453).
  registerQaOverlay(pi);
  if (process.env.PI_SUBAGENT_CHILD !== "1") {
    onAllWidgetsShortcut = (ctx) => {
      if (!isLiveExtensionCtx(ctx)) return;
      const cwd = ctx?.cwd || process.cwd();
      const modes = toggleAllWidgets(cwd);
      emitIfLive(pi, TOGGLE_ALL_WIDGETS_EVENT, { modes, cwd });
      log.info("widget_all_shortcut_toggled", { modes });
    };
    registerWidgetShortcut(
      pi,
      "widget_all_shortcut",
      process.cwd(),
      "Collapse/expand both tasks and coms widgets",
      onAllWidgetsShortcut,
    );
  }
  // Raw provider stream logging — gated on `log_providers=debug` (#848).
  registerProviderStreamLog(pi);
  // Copy a pre-#848 `~/.pi/pi-config/mcp.json` to where builtin:mcp reads it (#848).
  migrateMcpConfig();
  // Auto-activate Pi's built-in codemode tool on session_start when available and not excluded (#1451).
  registerCodemodeActivation(pi);

  // ── list_models tool — LLM-callable model discovery ──
  pi.registerTool({
    name: "list_models",
    label: "List Models",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    description: "List available models and providers. Use when the user asks to run an agent or COMS peer with a specific model, or when you need to discover available models for the subagent or coms_peer_spawn model parameter. Returns provider/model pairs that can be passed to subagent(model=\"provider/model-id\") or coms_peer_spawn(model=\"provider/model-id\").",
    parameters: Type.Object({
      provider: Type.Optional(Type.String({ description: "Filter by provider name (e.g., 'litellm', 'google', 'anthropic')" })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      let models: any[];
      try {
        const registry = ctx.modelRegistry;
        if (!registry) {
          return {
            content: [{ type: "text" as const, text: "Model registry not available." }],
            details: undefined,
          };
        }
        models = registry.getAvailable?.() || registry.getAll?.() || [];
      } catch (e: any) {
        return {
          content: [{ type: "text" as const, text: `Failed to list models: ${e?.message || e}` }],
          details: undefined,
        };
      }
      const filtered = params.provider
        ? models.filter((m: any) => m.provider === params.provider)
        : models;
      if (filtered.length === 0) {
        return {
          content: [{ type: "text" as const, text: params.provider ? `No models found for provider "${params.provider}".` : "No models available." }],
          details: undefined,
        };
      }
      // Group by provider for readability
      const byProvider = new Map<string, string[]>();
      for (const m of filtered) {
        const list = byProvider.get(m.provider) || [];
        list.push(m.id);
        byProvider.set(m.provider, list);
      }
      const lines: string[] = [];
      for (const [prov, ids] of byProvider) {
        lines.push(`## ${prov}`);
        for (const id of ids) {
          lines.push(`- ${prov}/${id}`);
        }
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: undefined,
      };
    },
  });
}
