/**
 * Enforcement hook adapter — thin Pi extension wiring over `bash-policy.ts`,
 * `enforcement-rules.ts`, and `pi-config-review-state.ts`.
 */

import { spawnSync } from "node:child_process";
import path, { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLogger } from "../shared/logger.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { createBridgedUi, hasInteractiveTui } from "../shared/ui-bridge.js";
import { buildAfkDeferredApprovalNote, getAfkState } from "./afk-state.js";
import { asBashCall, BACKGROUND_COMMAND_TOOL } from "./background-command.js";
import { isMovedResult } from "./background-move.js";
import { evaluateBashTwoStage, type BashTwoStageDecision } from "./bash-decision-stage.js";
import {
  checkExternalIssueRulesGate,
  checkSpecialistDelegationBlock,
  clearDangerousSessionApprovals,
  clearExternalIssueRuleInspections,
  evaluateFileWritePolicy,
  failedFileEditSkipMessage,
  getCachedBranch,
  isBumpVersionBranch,
  isTestRunnerCommand,
  recordCompletedExternalIssueInspection,
  resolveCommentSignatureModelId,
  resolveCommitTrailerModelId,
  resolveEffectiveCwd,
  type BashPolicyUi,
} from "./bash-policy.js";
import {
  clearCwdBoundarySessionGrants,
  evaluateCwdBoundaryStageAForFileTools,
  type LoadedSkillFilePin,
  pinLoadedSkillFiles,
  renderPinnedSkillReadResult,
  syncExistingOutsideSymlinksToAllowlist,
  verifyLoadedSkillPinTarget,
} from "./cwd-boundary.js";
import { executeAction, loadEnforcedEntries, matchBashCommand, matchToolCall } from "./enforcement-rules.js";
import {
  isCommitAllowed,
  markNeedsReview,
  markTestsFailed,
  markTestsPassed,
  readReviewState,
  statePath,
  subjectLabel,
} from "./pi-config-review-state.js";
import { getSetting, nearestRealPath, resolveEffectiveOutsideCwdAccess } from "./project-settings.js";
import {
  clearSessionApprovals as clearRestrictedFolderSessionApprovals,
  evaluateRestrictedFolderAccess,
  expandHomePath,
  expandReadToolPathCandidates,
  forgetApprovals,
  isProtectedApprovalKeyPath,
  loadRestrictedFolders,
  normalizeToolPath,
  resolveCanonicalPath,
} from "./restricted-folders.js";
import { clearSubagentModelOverrideSessionGrants } from "./resolve-agent-model.js";
import { createSecretVault } from "./secret-obfuscation.js";
import { skillsFromCommands } from "./skill-maintenance.js";
import { getProjectStateDbPath } from "./state-db.js";
import { createParentConfirmBridgeUi, type ParentConfirmBridgeUi } from "./subagent-confirm-bridge.js";
import { evaluateToolPermissions, forgetToolHostApprovals } from "./tool-permissions.js";
import { resolveWorktreeRoot } from "./utils.js";

const log = createLogger("enforcement");

export { checkExternalIssueRulesGate, checkSpecialistDelegationBlock, isBumpVersionBranch, getCachedBranch };

/** Cached trailer selection for comma-separated commit_trailer values (reset on session_start). */
let cachedTrailerSelection: string | null = null;

/** Resolve the model id used in commit/PR trailers (env first, then ctx). */
export function commitTrailerModelId(ctx: any): string {
  return resolveCommitTrailerModelId((ctx as any)?.model?.id);
}

/** Session id for session-scoped approvals, or null when this context has none. */
function sessionIdOf(ctx: any): string | null {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() !== "" ? id : null;
  } catch {
    return null;
  }
}

export interface RegisterEnforcementOptions {
  /** Optional secret-obfuscation adapter so pinned skill read results stay redacted when secret_obfuscation is enabled. */
  obfuscateToolResult?: (
    content: readonly { type: "text"; text: string }[],
    ctx: any,
  ) => Array<{ type: string; text?: string }>;
}

/** A finished test command decides whether the review loop may commit. */
export function recordTestRun(command: string, cwd: string, failed: boolean): void {
  if (!isTestRunnerCommand(command)) return;
  const effectiveCwd = resolveEffectiveCwd(command, cwd);
  if (!getSetting(effectiveCwd, "review_loop_enforcement")) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (failed) markTestsFailed(effectiveCwd);
      else markTestsPassed(effectiveCwd);
      return;
    } catch (e: any) {
      if (attempt === 2) log.error("markTests(Passed|Failed) failed after 3 attempts", e?.message || e);
    }
  }
}

/** The `run_after` and `warn` rules that match a finished call. */
function runMatchedRules(
  matches: ReturnType<typeof matchToolCall>,
  toolName: string,
  cwd: string,
  failed: boolean,
): Array<{ type: "text"; text: string }> {
  const messages: Array<{ type: "text"; text: string }> = [];
  for (const { rule } of matches) {
    if (rule.action === "run_after" && rule.actionCommand && !failed) {
      const result = executeAction(rule.actionCommand, cwd);
      const head = result.success ? "✅ Auto-enforced" : "❌ Enforcement failed";
      messages.push({ type: "text", text: `\n${head}: ${rule.actionCommand}\n${result.output}` });
    }
    if (rule.action === "warn") {
      log.warn("enforcement_warn", toolName, rule.text);
      messages.push({ type: "text", text: `\n⚠️ ENFORCEMENT WARNING: ${rule.text}` });
    }
  }
  return messages;
}

/** What a `bash` result does, for a background command that ended. Returns text to add to its result. */
export function finishBackgroundCommand(run: { command: string; cwd: string; sessionId?: string; failed: boolean }): string {
  recordTestRun(run.command, run.cwd, run.failed);
  try {
    const matches = matchToolCall(loadEnforcedEntries(run.cwd, run.sessionId), "bash", { command: run.command }, run.failed);
    return runMatchedRules(matches, "bash", run.cwd, run.failed).map((message) => message.text).join("\n");
  } catch (e: any) {
    log.error("background command rules failed", e?.message || e);
    return "";
  }
}

export interface Enforcement {
  /** Everything that a tool result sets off, for a call that ended in the background. Returns its content with the notes. */
  finishMovedCall: (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultEvent["content"]>;
}

export function registerEnforcement(
  pi: ExtensionAPI,
  inContainer?: boolean,
  options?: RegisterEnforcementOptions,
): Enforcement {
  // #968 part B: enforcement prompts (dangerous-command approvals, trailer
  // selection) are bridged — answerable from TUI or pidash browser, first
  // answer wins, same enforcement semantics either way.
  const bridgedUi = createBridgedUi(pi);
  let pinnedLoadedSkills: LoadedSkillFilePin[] | undefined;
  const pinnedSkillReads = new Map<string, LoadedSkillFilePin>();
  const pendingIssueRuleInspections = new Map<string, { sessionId: string | null; repos: string[] }>();
  const obfuscatePinnedContent = (
    content: Array<{ type: "text"; text: string }>,
    ctx: any,
  ): Array<{ type: "text"; text: string }> => {
    if (options?.obfuscateToolResult) {
      return options.obfuscateToolResult(content, ctx) as Array<{ type: "text"; text: string }>;
    }
    if (getSetting(ctx.cwd, "secret_obfuscation")) {
      const fallbackVault = createSecretVault({
        cwd: ctx.cwd,
        sessionId: sessionIdOf(ctx),
        persistDynamicMappings: true,
        log,
      });
      return fallbackVault.obfuscateToolResult(content).content as Array<{ type: "text"; text: string }>;
    }
    return content;
  };

  pi.on("session_start", (_event, ctx) => {
    cachedTrailerSelection = null;
    pinnedSkillReads.clear();
    pendingIssueRuleInspections.clear();
    // Pin loaded skill file identities at discovery time (verifying frontmatter name +
    // description against Pi's in-memory command registry via one open fd) so pre- or
    // post-discovery symlink retargeting cannot bypass the outside_cwd_access guard (#1753).
    if (typeof pi.getCommands === "function") {
      try {
        const commands = pi.getCommands();
        const cmdDescByPath = new Map<string, string>();
        for (const cmd of commands) {
          if (cmd.source === "skill" && typeof cmd.sourceInfo?.path === "string" && typeof cmd.description === "string") {
            cmdDescByPath.set(resolve(cmd.sourceInfo.path), cmd.description);
          }
        }
        const pinInputs = skillsFromCommands(commands)
          .map((s) => ({ filePath: s.filePath, name: s.name, description: cmdDescByPath.get(s.filePath) }))
          .filter(
            (entry): entry is { filePath: string; name: string; description: string } =>
              typeof entry.description === "string" && entry.description.trim() !== "",
          );
        pinnedLoadedSkills = pinLoadedSkillFiles(pinInputs, ctx.cwd, undefined, parseFrontmatter);
      } catch (err) {
        pinnedLoadedSkills = undefined;
        log.warn("cwd_boundary_loaded_skills_pin_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Prime the monotonic restricted_folders floor at session start before any tool runs.
    loadRestrictedFolders(ctx.cwd);
    if (ctx.hasUI && process.env.NODE_TEST_CONTEXT === undefined) {
      try {
        syncExistingOutsideSymlinksToAllowlist(ctx.cwd, { interactive: true });
      } catch (err) {
        log.warn("outside_symlinks_sync_failed", {
          cwd: ctx.cwd,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (getSetting(ctx.cwd, "comment_signature")) {
      const modelId = resolveCommentSignatureModelId((ctx as any).model?.id);
      process.env.PI_COMMENT_SIGNATURE = `Assisted-by: PI (${modelId})`;
    } else {
      delete process.env.PI_COMMENT_SIGNATURE;
    }
  });

  // Also sync existing escaping symlinks immediately when `outside_cwd_access` is switched
  // to `ask` or `deny` mid-session via `/pi-config-settings` or `settings_set`.
  pi.events?.on?.("orchestrator:settings-changed", (data: unknown) => {
    if (process.env.NODE_TEST_CONTEXT !== undefined) return;
    if (!data || typeof data !== "object") return;
    const payload = data as { key?: unknown; cwd?: unknown };
    if (payload.key !== "outside_cwd_access" || typeof payload.cwd !== "string" || !payload.cwd) return;
    if (resolveEffectiveOutsideCwdAccess(payload.cwd) === "allow") return;
    try {
      syncExistingOutsideSymlinksToAllowlist(payload.cwd, { interactive: true });
    } catch (err) {
      log.warn("outside_symlinks_sync_on_setting_change_failed", {
        cwd: payload.cwd,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Session-scoped dangerous-command approvals die with the session (issue
  // #1073). "reload" is the one reason that must NOT clear them: it rebinds
  // the extension while the same session keeps running, and the store lives
  // on globalThis precisely so the grants survive that.
  pi.on("session_shutdown", (event: any, ctx: any) => {
    pinnedLoadedSkills = undefined;
    pinnedSkillReads.clear();
    pendingIssueRuleInspections.clear();
    if (event?.reason === "reload") return;
    const sessionId = sessionIdOf(ctx);
    clearDangerousSessionApprovals(sessionId);
    clearExternalIssueRuleInspections(sessionId);
    const clearedRestricted = clearRestrictedFolderSessionApprovals(sessionId);
    const clearedCwdGrants = clearCwdBoundarySessionGrants(sessionId);
    const clearedModelOverrideGrants = clearSubagentModelOverrideSessionGrants(sessionId);
    log.debug("dangerous_session_approvals_cleared", { reason: event?.reason, hasSessionId: sessionId !== null });
    if (clearedRestricted > 0 || clearedCwdGrants > 0 || clearedModelOverrideGrants > 0) {
      log.debug("restricted_folder_session_approvals_cleared", {
        reason: event?.reason,
        cleared: clearedRestricted,
        cwdBoundaryCleared: clearedCwdGrants,
        subagentModelOverrideCleared: clearedModelOverrideGrants,
      });
    }
  });

  // Capture and strip bridge credentials from process.env eagerly so LLM-spawned bash
  // subprocesses never inherit them, while caching the adapter for all tool calls in this child.
  let cachedParentBridgeUi: ParentConfirmBridgeUi | null = createParentConfirmBridgeUi();

  pi.on("tool_call", async (rawEvent, ctx) => {
    const event = asBashCall(rawEvent);
    // Memory-based enforcement — block rules checked before execution (all tool types).
    try {
      const entries = loadEnforcedEntries(ctx.cwd, (ctx as any).sessionManager?.getSessionId?.());
      const blockEntries = entries.filter((e) => e.action === "block");
      if (blockEntries.length > 0) {
        const toolName = isToolCallEventType("bash", event)
          ? "bash"
          : isToolCallEventType("write", event)
            ? "write"
            : isToolCallEventType("edit", event)
              ? "edit"
              : isToolCallEventType("read", event)
                ? "read"
                : (event as any).toolName || "";
        const input = (event as any).input || {};
        const matches = matchToolCall(blockEntries, toolName, input);
        if (matches.length > 0) {
          const rule = matches[0].rule;
          log.info("enforcement_block", toolName, rule.text);
          return { block: true, reason: `⛔ ENFORCEMENT [${rule.entry.class}]: ${rule.text}` };
        }
      }
    } catch {
      /* enforcement should never break normal flow */
    }

    let promptedInThisCall = false;
    let remoteAfkNote: string | null = null;
    const interactiveLocalUi = hasInteractiveTui(ctx);
    if (!interactiveLocalUi && !cachedParentBridgeUi) {
      cachedParentBridgeUi = createParentConfirmBridgeUi();
    }
    const parentBridgeUi = !interactiveLocalUi ? cachedParentBridgeUi : null;
    const ui: BashPolicyUi | null = interactiveLocalUi
      ? {
          select: (title, options) => {
            promptedInThisCall = true;
            return bridgedUi.select(ctx, title, options, { blockedKind: "permission" });
          },
          notify: (message, level) => ctx.ui.notify(message, level),
        }
      : parentBridgeUi
        ? {
            select: (title, options, callOpts) => {
              promptedInThisCall = true;
              return parentBridgeUi.select(title, options, {
                ...callOpts,
                onAfkNote: (note) => {
                  remoteAfkNote = note;
                },
              });
            },
            notify: (message, level) => parentBridgeUi.notify(message, level),
          }
        : null;

    const withAfkDeferredNote = <T extends { block: true; reason: string } | undefined>(decision: T): T => {
      if (!decision?.block || !promptedInThisCall) return decision;
      if (remoteAfkNote) {
        return {
          ...decision,
          reason: `${decision.reason}\n\n${remoteAfkNote}`,
        };
      }
      const afkState = getAfkState(ctx);
      if (!afkState.afkActive) return decision;
      return {
        ...decision,
        reason: `${decision.reason}\n\n${buildAfkDeferredApprovalNote(afkState)}`,
      };
    };

    const eventToolName = isToolCallEventType("bash", event)
      ? "bash"
      : isToolCallEventType("write", event)
        ? "write"
        : isToolCallEventType("edit", event)
          ? "edit"
          : isToolCallEventType("read", event)
            ? "read"
            : (event as any).toolName || "";
    const eventInput = ((event as any).input || {}) as Record<string, unknown>;
    let pendingBashDecision: BashTwoStageDecision | null = null;
    let toolPermInput: Record<string, unknown> = eventInput;

    // Hard-block `ask_user` while AFK mode is active (global or `--local`) before
    // `tool_permissions` or tool execution so interactive prompts never fire while AFK (#1949).
    if (eventToolName === "ask_user") {
      const afkState = getAfkState(ctx);
      if (afkState.afkActive) {
        log.info("enforcement_ask_user_blocked_afk", {
          reason: afkState.afkReason ?? null,
          scope: afkState.afkScope ?? null,
        });
        return {
          block: true,
          reason:
            "⛔ ask_user is disabled while AFK mode is active. Do not call ask_user while AFK — defer gated questions and continue independent work.",
        };
      }
    }

    // Direct edit/write guards (hard security invariants — never weakened by tool_permissions).
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      const toolUsed = isToolCallEventType("edit", event) ? "edit" : "write";
      if (process.env.PI_SUBAGENT_CHILD !== "1" && getSetting(ctx.cwd, "orchestrator_edit_write_block")) {
        return {
          block: true,
          reason: `⛔ Orchestrator cannot use ${toolUsed} directly. Delegate to the appropriate specialist subagent via the subagent tool.`,
        };
      }

      const filePath: string | undefined = (event as any).input?.path;
      if (filePath) {
        const candidates =
          toolUsed === "edit"
            ? expandReadToolPathCandidates(filePath)
            : (() => {
                const literal = normalizeToolPath(filePath);
                return literal ? [literal] : [];
              })();
        if (candidates.length > 0) {
          const reviewDbPath = statePath(ctx.cwd);
          const reviewDataDir = dirname(reviewDbPath);
          const projectDbPath = getProjectStateDbPath(ctx.cwd);
          const protectedStatePaths = new Set([
            reviewDbPath,
            `${reviewDbPath}-wal`,
            `${reviewDbPath}-shm`,
            projectDbPath,
            `${projectDbPath}-wal`,
            `${projectDbPath}-shm`,
            nearestRealPath(reviewDbPath),
            nearestRealPath(projectDbPath),
            join(reviewDataDir, "pi-config-review-state.jsonl"),
            join(reviewDataDir, "pi-config-review-state.json"),
            join(resolveWorktreeRoot(ctx.cwd), ".pi", "run", "review-tracked"),
          ]);
          for (const candidate of candidates) {
            if (isProtectedApprovalKeyPath(candidate, ctx.cwd)) {
              return {
                block: true,
                reason: "⛔ Direct access to .approval-hmac-key is blocked. Approval integrity keys are managed exclusively by the enforcement system.",
              };
            }
            const resolvedPath = resolve(ctx.cwd, expandHomePath(candidate));
            const realResolvedPath = nearestRealPath(resolvedPath);
            if (protectedStatePaths.has(resolvedPath) || protectedStatePaths.has(realResolvedPath)) {
              return {
                block: true,
                reason: "⛔ Direct modification of enforcement/review state storage (state.db / pi-config-review-state) blocked. State storage is managed by the enforcement system.",
              };
            }
            const writeDecision = evaluateFileWritePolicy(candidate, ctx.cwd);
            if (writeDecision) return writeDecision;
          }
        }
      }

      const restrictedWrite = await evaluateRestrictedFolderAccess({
        toolName: toolUsed,
        input: eventInput,
        cwd: ctx.cwd,
        sessionId: sessionIdOf(ctx),
        ui,
      });
      if (restrictedWrite) return withAfkDeferredNote(restrictedWrite);
    } else if (
      // Restricted folder & HMAC key checks for read and search tools (read/grep/find/ls).
      isToolCallEventType("read", event) ||
      isToolCallEventType("grep", event) ||
      isToolCallEventType("find", event) ||
      isToolCallEventType("ls", event)
    ) {
      const targetPath: string | undefined = (event as any).input?.path;
      if (targetPath && expandReadToolPathCandidates(targetPath).some((c) => isProtectedApprovalKeyPath(c, ctx.cwd))) {
        return {
          block: true,
          reason: "⛔ Direct access to .approval-hmac-key is blocked. Approval integrity keys are managed exclusively by the enforcement system.",
        };
      }
      const restrictedRead = await evaluateRestrictedFolderAccess({
        toolName: event.toolName,
        input: eventInput,
        cwd: ctx.cwd,
        sessionId: sessionIdOf(ctx),
        ui,
      });
      if (restrictedRead) return withAfkDeferredNote(restrictedRead);
    } else if (isToolCallEventType("bash", event)) {
      const decision = await evaluateBashTwoStage({
        command: event.input.command,
        rawToolInput: event.input as unknown as Record<string, unknown>,
        cwd: ctx.cwd,
        hasTimeout: Boolean(event.input.timeout),
        inContainer,
        isSubagentChild: process.env.PI_SUBAGENT_CHILD === "1",
        agentName: process.env.PI_AGENT_NAME,
        ctxModelId: (ctx as any).model?.id,
        sessionId: sessionIdOf(ctx),
        ui,
        pi: pi as any,
        decisionCtx: {
          cwd: ctx.cwd,
          modelRegistry: (ctx as any).modelRegistry,
          pi: pi as any,
        },
        trailerSelection: {
          get: () => cachedTrailerSelection,
          set: (value: string) => {
            cachedTrailerSelection = value;
          },
        },
        checkReviewLoopCommit: (gitCwd, branch) => {
          if (!isBumpVersionBranch(branch) && getSetting(gitCwd, "review_loop_enforcement") && !isCommitAllowed(gitCwd)) {
            const state = readReviewState(gitCwd);
            const testInfo =
              state.status === "clean" && !state.tests_passed
                ? " Tests have not passed yet — run tests before committing."
                : "";
            const reviewAdvice =
              state.status !== "clean" ? " Fix findings and re-run all reviewers until 0 comments." : "";
            return {
              block: true,
              reason: `⛔ Review loop incomplete (status: ${state.status}, cycle ${state.cycle}, ${state.findings_count} findings, ${state.reviewers_pending.length} reviewers pending, tests_passed: ${state.tests_passed}).${testInfo}${reviewAdvice}`,
            };
          }
          return undefined;
        },
      });

      if (decision.action === "block") {
        return withAfkDeferredNote({ block: true, reason: decision.reason });
      }
      const effectiveCommand = decision.modifiedCommand ?? event.input.command;
      pendingBashDecision = decision;
      toolPermInput = { ...event.input, command: effectiveCommand };
    }

    // Working-directory boundary guard (`outside_cwd_access`, issue #1732).
    // For direct file/non-bash tools this always runs deterministic Stage A (`realpathSync`);
    // `bash` calls were already evaluated by `evaluateBashTwoStage` above (Stage A + Stage B).
    let matchedPinnedSkillRead: LoadedSkillFilePin | null = null;
    const toolCallId = typeof (event as any).toolCallId === "string" ? (event as any).toolCallId : null;
    if (eventToolName && eventToolName !== "bash") {
      const cwdBoundaryDecision = await evaluateCwdBoundaryStageAForFileTools({
        toolName: eventToolName,
        input: toolPermInput,
        cwd: ctx.cwd,
        toolCallId,
        sessionId: sessionIdOf(ctx),
        loadedSkillPins: eventToolName === "read" ? pinnedLoadedSkills : undefined,
        onMatchedLoadedSkillPin:
          eventToolName === "read"
            ? (pin) => {
                matchedPinnedSkillRead = pin;
              }
            : undefined,
        ui,
      });
      if (cwdBoundaryDecision) return withAfkDeferredNote(cwdBoundaryDecision);
    }

    // Declarative tool_permissions & domain-scoped fetch_content approvals (#1450).
    // Runs strictly AFTER all built-in hard security blocks so user rules can never weaken them.
    if (eventToolName) {
      const toolAnnotations = pi.getAllTools().find((t) => t.name === eventToolName)?.annotations;
      const permDecision = await evaluateToolPermissions({
        toolName: eventToolName,
        input: toolPermInput,
        cwd: ctx.cwd,
        annotations: toolAnnotations,
        ui,
      });
      if (permDecision) return withAfkDeferredNote(permDecision);
    }

    // Re-verify any pinned symlinked skill read right before `read` opens the file (closing
    // TOCTOU across any async tool_permissions prompt), bind the input directly to the pinned
    // canonical path, and register the call for post-read content + identity verification in `tool_result`.
    if (matchedPinnedSkillRead && isToolCallEventType("read", event)) {
      const pin: LoadedSkillFilePin = matchedPinnedSkillRead;
      const readCandidates =
        typeof event.input.path === "string" ? expandReadToolPathCandidates(event.input.path) : [];
      const recheckedCanons = readCandidates.map((c) => resolveCanonicalPath(c, ctx.cwd));
      const recheckedCanon = recheckedCanons.includes(pin.canonicalTarget)
        ? pin.canonicalTarget
        : (recheckedCanons[0] ?? "");
      if (recheckedCanon !== pin.canonicalTarget || !verifyLoadedSkillPinTarget(pin)) {
        log.warn("cwd_boundary_pinned_skill_changed_before_read", {
          filePath: pin.filePath,
          pinnedTarget: pin.canonicalTarget,
          recheckedCanon,
        });
        return withAfkDeferredNote({
          block: true,
          reason: `⛔ Outside working directory access is denied: pinned skill file changed before read (${pin.filePath}).`,
        });
      }
      event.input.path = pin.canonicalTarget;
      if (toolCallId) {
        pinnedSkillReads.set(toolCallId, pin);
      }
    }

    if (pendingBashDecision && isToolCallEventType("bash", event)) {
      if (pendingBashDecision.stripTimeout) {
        delete event.input.timeout;
      }
      if (pendingBashDecision.modifiedCommand !== undefined) {
        event.input.command = pendingBashDecision.modifiedCommand;
      }
      if (
        toolCallId &&
        // Its result only says that the command started, so nothing was read yet.
        (rawEvent as any).toolName !== BACKGROUND_COMMAND_TOOL &&
        pendingBashDecision.action === "allow" &&
        pendingBashDecision.inspectedIssueRuleRepos &&
        pendingBashDecision.inspectedIssueRuleRepos.length > 0
      ) {
        pendingIssueRuleInspections.set(toolCallId, {
          sessionId: sessionIdOf(ctx),
          repos: pendingBashDecision.inspectedIssueRuleRepos,
        });
      }
    }
    return undefined;
  });

  // ── Memory-based enforcement (tool_result hook) ───────────────────
  const onToolResult = async (event: ToolResultEvent, ctx: ExtensionContext) => {
    if (isMovedResult(event)) return; // `finishMovedCall` does this when the work ends.
    let pinnedOverride:
      | { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: boolean }
      | undefined;
    const resultCallId = typeof (event as any).toolCallId === "string" ? (event as any).toolCallId : null;
    // Record external-repo issue-rule inspections ONLY after bash execution completes
    // (runs before PI_SUBAGENT_CHILD early return so subagents record too).
    if (resultCallId && pendingIssueRuleInspections.has(resultCallId)) {
      const pending = pendingIssueRuleInspections.get(resultCallId)!;
      pendingIssueRuleInspections.delete(resultCallId);
      const rawContent = Array.isArray((event as any).content) ? (event as any).content : [];
      const outputText = rawContent
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n");
      recordCompletedExternalIssueInspection({
        sessionId: pending.sessionId,
        repos: pending.repos,
        isError: (event as any).isError === true,
        outputText,
      });
    }
    if (resultCallId && pinnedSkillReads.has(resultCallId)) {
      const pin = pinnedSkillReads.get(resultCallId)!;
      pinnedSkillReads.delete(resultCallId);
      if (!verifyLoadedSkillPinTarget(pin)) {
        log.warn("cwd_boundary_pinned_skill_changed_during_read", {
          toolCallId: resultCallId,
          filePath: pin.filePath,
          canonicalTarget: pin.canonicalTarget,
        });
        return {
          content: [
            {
              type: "text",
              text: `⛔ Outside working directory read blocked: pinned skill file changed during read (${pin.filePath}).`,
            },
          ],
          details: { blocked: true, reason: "pinned_skill_changed" },
          isError: true,
        };
      }
      // Always serve the verified slice directly from pin.contentText and replace details
      // so no unpinned bytes, digits, or metadata from the disk read can reach the model or PiDash.
      // Re-run secret obfuscation over the pinned slice so redacted secrets stay redacted in
      // session history and PiDash even though secret-obfuscation ran before enforcement.
      const rendered = renderPinnedSkillReadResult(pin, (event as any).input);
      pinnedOverride = { ...rendered, content: obfuscatePinnedContent(rendered.content, ctx) };
    }

    if (process.env.PI_SUBAGENT_CHILD === "1") return pinnedOverride;

    const toolName = (event as any).toolName as string;
    const input = (event as any).input || {};

    let entries: ReturnType<typeof loadEnforcedEntries>;
    try {
      entries = loadEnforcedEntries(ctx.cwd, (ctx as any).sessionManager?.getSessionId?.());
    } catch (e: any) {
      log.debug("enforcement: loadEnforcedEntries failed:", e?.message?.slice(0, 100));
      return pinnedOverride;
    }
    log.info("enforcement_loaded", entries.length);
    if (entries.length === 0) return pinnedOverride;

    const isToolCallError = pinnedOverride ? pinnedOverride.isError : (event as any).isError === true;
    if (isToolCallError && (toolName === "edit" || toolName === "write") && input?.path) {
      failedFileEditSkipMessage(toolName, input.path);
    }
    const matches = matchToolCall(entries, toolName, input, isToolCallError);

    if (toolName === "subagent") {
      const details = (event as any).details;
      const results = Array.isArray(details?.results) ? details.results : [];
      if (!Array.isArray(details?.results) && details?.results) {
        log.debug(`enforcement: subagent details.results is ${typeof details.results} (expected array), skipping bash extraction`);
      }
      const nonBlockEntries = entries.filter((e) => e.action !== "block");
      const seen = new Set<string>();
      const bashCommands: string[] = [];
      for (const r of results) {
        const msgs = Array.isArray(r?.messages) ? r.messages : [];
        const erroredCalls = new Set<string>();
        const resolvedCalls = new Set<string>();
        for (const msg of msgs) {
          if (msg?.role !== "toolResult") continue;
          if (typeof (msg as any).toolCallId === "string") {
            resolvedCalls.add((msg as any).toolCallId);
          }
          if ((msg as any).isError === true && typeof (msg as any).toolCallId === "string") {
            erroredCalls.add((msg as any).toolCallId);
          }
        }
        for (const msg of msgs) {
          if (msg?.role !== "assistant") continue;
          const parts = Array.isArray(msg?.content) ? msg.content : [];
          for (const part of parts) {
            if (part?.type !== "toolCall") continue;
            const partToolName = part?.name || part?.toolName;
            const partToolArgs = part?.arguments || part?.args;
            const partCallId = part?.id ?? part?.toolCallId;
            const partIsError = partCallId !== undefined && erroredCalls.has(partCallId);
            const partUnresolved = partCallId !== undefined && !resolvedCalls.has(partCallId);
            if (partToolName === "bash" && partToolArgs?.command) {
              bashCommands.push(partToolArgs.command);
            }
            if (partToolName && partToolName !== "bash") {
              if (
                partIsError &&
                (partToolName === "edit" || partToolName === "write") &&
                partToolArgs?.path
              ) {
                failedFileEditSkipMessage(partToolName, partToolArgs.path);
              }
              const toolMatches = matchToolCall(
                nonBlockEntries,
                partToolName,
                partToolArgs || {},
                partIsError || partUnresolved,
              );
              for (const m of toolMatches) {
                if (!seen.has(m.rule.hash)) {
                  seen.add(m.rule.hash);
                  matches.push(m);
                }
              }
            }
          }
        }
      }
      if (bashCommands.length > 0) {
        for (const cmd of bashCommands) {
          const cmdMatches = matchBashCommand(nonBlockEntries, cmd);
          for (const m of cmdMatches) {
            if (!seen.has(m.rule.hash)) {
              seen.add(m.rule.hash);
              matches.push(m);
            }
          }
        }
      }
    }

    if (matches.length === 0) return pinnedOverride;

    const currentContent = pinnedOverride ? pinnedOverride.content : (event as any).content || [];
    const appendMessages = runMatchedRules(matches, toolName, ctx.cwd, isToolCallError);

    if (appendMessages.length > 0) {
      const safeAppend = obfuscatePinnedContent(appendMessages, ctx);
      return pinnedOverride
        ? {
            content: [...currentContent, ...safeAppend],
            details: pinnedOverride.details,
            isError: pinnedOverride.isError,
          }
        : {
            content: [...currentContent, ...safeAppend],
          };
    }
    return pinnedOverride;
  };
  pi.on("tool_result", onToolResult);

  // ── Review state tracking (edit/write detection) ────────────────────
  pi.on("tool_result", async (event, ctx) => {
    if (!getSetting(ctx.cwd, "review_loop_enforcement")) return;

    const toolName = (event as any).toolName as string;
    if (toolName !== "edit" && toolName !== "write") return;

    const input = (event as any).input || {};
    const filePath: string | undefined = input.path;
    if (!filePath) return;

    if ((event as any).isError === true) return;

    const absPath = resolve(ctx.cwd, filePath);
    const fileDir = dirname(absPath);
    let effectiveCwd: string;
    try {
      effectiveCwd = resolveWorktreeRoot(fileDir);
    } catch {
      effectiveCwd = ctx.cwd;
    }
    if (isBumpVersionBranch(getCachedBranch(effectiveCwd))) return;
    const relativePath = path.relative(effectiveCwd, absPath);

    try {
      const result = spawnSync("git", ["check-ignore", "-q", relativePath], {
        cwd: effectiveCwd,
        timeout: 3000,
        stdio: "ignore",
      });
      if (result.status === 0) return;
    } catch {
      // git not available or error — proceed with marking (safe default)
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        markNeedsReview(effectiveCwd);
        break;
      } catch (e: any) {
        if (attempt === 2) {
          log.error("markNeedsReview failed after 3 attempts — review state may be stale", e?.message || e);
        }
      }
    }
  });

  // ── Test command detection (auto-mark tests_passed in review state) ──
  const onTestResult = (event: ToolResultEvent, ctx: ExtensionContext): void => {
    const toolName = (event as any).toolName as string;
    if (toolName !== "bash" || isMovedResult(event)) return;

    const agentName = process.env.PI_AGENT_NAME || "";
    if (agentName.startsWith("code-reviewer-")) return;

    const command: string = (event as any).input?.command || "";
    if (!command) return;

    recordTestRun(command, ctx.cwd, (event as any).isError === true);
  };
  pi.on("tool_result", onTestResult);

  // ── /forget-approvals command (issues #1416, #1450, #1875) ───────────
  pi.registerCommand("forget-approvals", {
    description:
      "Clear cached restricted-folder, cwd-boundary, subagent model-override, and tool host approvals (session and persistent SQLite grants). Optional arg: session | persistent",
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim().toLowerCase();
      const mode: "all" | "session" | "persistent" =
        raw === "session" || raw === "persistent" ? raw : "all";
      const { sessionCleared: folderSessionCleared, persistentCleared: folderPersistentCleared } = forgetApprovals(
        ctx.cwd,
        sessionIdOf(ctx),
        mode,
      );
      const sessId = sessionIdOf(ctx);
      const cwdSessionCleared = mode === "persistent" ? 0 : clearCwdBoundarySessionGrants(sessId);
      const modelOverrideSessionCleared =
        mode === "persistent" ? 0 : clearSubagentModelOverrideSessionGrants(sessId);
      const sessionCleared = folderSessionCleared + cwdSessionCleared + modelOverrideSessionCleared;
      const hostResult = forgetToolHostApprovals(ctx.cwd, mode);
      if (hostResult.failed) {
        const errSummary =
          `Failed to clear persistent tool host approvals (${hostResult.error || "database error"}); ` +
          `existing host grants may still be active. Cleared ${sessionCleared} session and ${folderPersistentCleared} folder persistent approval(s).`;
        if (ctx.hasUI) {
          ctx.ui.notify(errSummary, "error");
        } else {
          log.error("forget_approvals_host_clear_failed", {
            mode,
            sessionCleared,
            folderPersistentCleared,
            error: hostResult.error,
          });
        }
        return;
      }
      const persistentCleared = folderPersistentCleared + hostResult.persistentCleared;
      const summary = `Cleared ${sessionCleared} session approval(s) and ${persistentCleared} persistent approval(s).`;
      if (ctx.hasUI) {
        ctx.ui.notify(summary, "info");
      } else {
        log.info("forget_approvals_completed", {
          mode,
          sessionCleared,
          persistentCleared,
          folderPersistentCleared,
          hostPersistentCleared: hostResult.persistentCleared,
        });
      }
    },
  });

  // ── /review-status command ──────────────────────────────────────────
  pi.registerCommand("review-status", {
    description: "Show current review loop enforcement state. Pass optional worktree path to check its state.",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const worktreePath = args?.trim() || "";
      const targetCwd = worktreePath ? resolve(ctx.cwd, worktreePath) : ctx.cwd;
      const state = readReviewState(targetCwd);
      const enabled = getSetting(ctx.cwd, "review_loop_enforcement");
      ctx.ui.notify(formatReviewStateSummary(state, enabled, { mode: "ui", worktreePath }), "info");
    },
  });

  // ── review_status tool — LLM-callable read-only access to review state ──
  pi.registerTool({
    name: "review_status",
    label: "Review Status",
    exposure: "deferred",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    description:
      "Get current review loop enforcement state. Use to check if review is needed, in progress, clean, or has findings before committing. Pass worktree_path to check a specific worktree's state.",
    parameters: Type.Object({
      worktree_path: Type.Optional(
        Type.String({
          description: "Path to a worktree directory to check its review state instead of the main repo",
        }),
      ),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const targetCwd = params.worktree_path ? resolve(ctx.cwd, params.worktree_path) : ctx.cwd;
      const state = readReviewState(targetCwd);
      const enabled = getSetting(ctx.cwd, "review_loop_enforcement");
      const summary = formatReviewStateSummary(state, enabled, { mode: "tool", worktreePath: params.worktree_path });
      return {
        content: [{ type: "text" as const, text: summary }],
        details: { state, enabled, worktree_path: params.worktree_path || null },
      };
    },
  });

  return {
    finishMovedCall: async (event, ctx) => {
      onTestResult(event, ctx);
      return ((await onToolResult(event, ctx))?.content ?? event.content) as ToolResultEvent["content"];
    },
  };
}

export function formatReviewStateSummary(
  state: ReturnType<typeof readReviewState>,
  enabled: boolean,
  opts: { mode: "ui" | "tool"; worktreePath?: string },
): string {
  const pendingStr = `${state.reviewers_pending.length}/${state.reviewers_total}${state.reviewers_pending.length > 0 ? " (" + state.reviewers_pending.join(", ") + ")" : ""}`;
  const enabledStr = enabled ? "enabled" : "disabled";
  if (opts.mode === "ui") {
    const worktreeLabel = opts.worktreePath ? ` (worktree: ${opts.worktreePath})` : "";
    return [
      `Review Loop Enforcement: ${enabledStr}${worktreeLabel}`,
      `Status: ${state.status}`,
      `Subject: ${subjectLabel(state.subject)}`,
      `Cycle: ${state.cycle}`,
      `Findings: ${state.findings_count}`,
      `Reviewers pending: ${pendingStr}`,
      `Edited during cycle: ${state.edited_during_cycle}`,
      `Tests passed: ${state.tests_passed}`,
      `Last edit: ${state.last_edit_at || "none"}`,
      `Last clean: ${state.last_clean_at || "none"}`,
    ].join("\n");
  }
  const prefix = opts.worktreePath ? `worktree: ${opts.worktreePath}\n` : "";
  return [
    `${prefix}enforcement: ${enabledStr}`,
    `status: ${state.status}`,
    `cycle: ${state.cycle}`,
    `findings: ${state.findings_count}`,
    `pending: ${pendingStr}`,
    `edited_during_cycle: ${state.edited_during_cycle}`,
    `tests_passed: ${state.tests_passed}`,
    `last_edit: ${state.last_edit_at || "none"}`,
    `last_clean: ${state.last_clean_at || "none"}`,
  ].join("\n");
}
