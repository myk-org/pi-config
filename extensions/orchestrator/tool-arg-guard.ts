/**
 * Turn a rejected tool call back into a forced retry.
 *
 * Pi validates arguments BEFORE the lifecycle hooks: a call with invalid
 * arguments skips `tool_call` and `tool_result` entirely (docs: "An unknown
 * tool or invalid arguments skip `tool_call`"). Only `tool_execution_end`
 * fires, with the error result and no `durationMs` — so nothing in the
 * extension surface told the model its call never ran, and a turn could simply
 * end with the intended action silently not performed (passing `path` to
 * `bash`, or a `write` call with no `content`).
 *
 * This guard watches for exactly that shape on `tool_execution_end`, records
 * each rejected tool per turn, drops the entry if the same tool later succeeds
 * in the same turn, and flushes only still-unresolved rejections on `agent_end`
 * via a system note with `triggerTurn`, so the agent retries without getting
 * stale follow-ups after it already recovered.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  notifyMalformedRecoveryAborted,
  registerRecoveryCoordinator,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { sendSystemNote } from "../shared/system-note.js";

const log = createLogger("tool-arg-guard");

interface PendingRejection {
  tool: string;
  reason: string;
  toolCallId?: string;
  /** Assistant tool-call batch counter (> 0 when turn/message boundaries were observed). */
  batch: number;
}

function findLastTurnAssistantMessage(messages: readonly any[] | undefined): any | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") return null;
    if (msg.role === "assistant") return msg;
  }
  return null;
}

function isAbortedMessages(messages: readonly any[] | undefined): boolean {
  const lastAssistant = findLastTurnAssistantMessage(messages);
  return lastAssistant?.stopReason === "aborted";
}

/** Detect an aborted agent loop from either a direct stopReason or the last assistant message. */
function isAbortedAgentEnd(event: any): boolean {
  if (event?.stopReason === "aborted") return true;
  return isAbortedMessages(event?.messages);
}

function formatUnresolvedRejectionsNote(unresolved: readonly PendingRejection[]): string {
  if (unresolved.length === 1) {
    const r = unresolved[0];
    return `🚨 Your ${r.tool} call was REJECTED before it ran — the tool did NOT execute, so the action you intended did not happen:\n\n${r.reason}\n\nRetry now with corrected arguments. A frequent cause is a wrong parameter name (e.g. sending "path" to bash instead of "command", or "write" with no "content").`;
  }
  const sections = unresolved.map((r) => `- ${r.tool}:\n${r.reason}`).join("\n\n");
  return `🚨 ${unresolved.length} tool calls were REJECTED before they ran — those tools did NOT execute, so the actions you intended did not happen:\n\n${sections}\n\nRetry now with corrected arguments. A frequent cause is a wrong parameter name (e.g. sending "path" to bash instead of "command", or "write" with no "content").`;
}

/** Pi's own rejection preamble, anchored at the START of the result. An executed tool
 *  that merely *prints* this phrase cannot match, which stops false retries. */
const VALIDATION_FAILURE = /^\s*(?:Validation failed for tool\s+"[^"]+":|Unknown tool:)/i;

/** Keep only the parameter diagnostics — never the caller-controlled argument values.
 *  Those can hold credentials, and a system note is a provenance-marked channel. */
export function rejectionReason(text: string): string {
  const cut = text.split(/Received arguments:/i)[0];
  return cut.trim().slice(0, 300);
}

/** Flatten a tool result into text without assuming one shape. */
export function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    return result
      .map((part: any) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (result && typeof result === "object") {
    const text = (result as any).text;
    if (typeof text === "string") return text;
    // pi's rejected-call result: { content: [{ type: "text", text }], details }
    if (Array.isArray((result as any).content)) return resultText((result as any).content);
    try {
      return JSON.stringify(result);
    } catch {
      return "";
    }
  }
  return "";
}

/** True only for pi's argument/unknown-tool rejection, never for a policy block.
 *  The "never ran" signal (absent durationMs) proved unreliable — bash rejections can
 *  carry it — so the wording is the contract: pi emits this text only when it rejected
 *  the call before execution, while policy blocks use their own message. */
export function isArgumentRejection(isError: boolean, text: string): boolean {
  return isError && VALIDATION_FAILURE.test(text);
}

export function registerToolArgGuard(pi: ExtensionAPI): void {
  const pendingRejections = new Map<string, PendingRejection>();
  const callBatchById = new Map<string, number>();
  let currentBatch = 0;
  let turnOpen = false;
  let currentSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
  let shuttingDown = false;
  let schedulingRetry = false;
  let queuedForAssistant: object | null = null;
  let queuedForMessages: readonly any[] | null = null;
  let unregisterCoordinator: (() => void) | null = null;

  const willRetry = (messages: readonly any[] | undefined): boolean => {
    if (shuttingDown) return false;
    if (schedulingRetry) return true;
    if (queuedForAssistant !== null) {
      if (findLastTurnAssistantMessage(messages) === queuedForAssistant) return true;
    } else if (queuedForMessages !== null && messages === queuedForMessages) {
      return true;
    }
    if (pendingRejections.size === 0) return false;
    return !isAbortedMessages(messages);
  };

  const ensureCoordinatorRegistered = (): void => {
    if (!unregisterCoordinator) {
      unregisterCoordinator = registerRecoveryCoordinator(willRetry, currentSessionKey);
    }
  };

  const syncSessionKey = (ctx: unknown): void => {
    if (currentSessionKey !== DEFAULT_BRIDGE_SESSION_KEY) return;
    const resolvedKey = resolveBridgeSessionKey(ctx);
    if (resolvedKey === DEFAULT_BRIDGE_SESSION_KEY) return;
    unregisterCoordinator?.();
    unregisterCoordinator = null;
    currentSessionKey = resolvedKey;
    ensureCoordinatorRegistered();
  };

  const resetTurnState = (reason: string): void => {
    callBatchById.clear();
    currentBatch = 0;
    turnOpen = false;
    queuedForAssistant = null;
    queuedForMessages = null;
    if (pendingRejections.size === 0) return;
    log.debug("tool_call_rejections_cleared", {
      reason,
      count: pendingRejections.size,
      tools: [...pendingRejections.keys()],
    });
    pendingRejections.clear();
  };

  ensureCoordinatorRegistered();

  pi.on("agent_start", () => resetTurnState("agent_start"));

  // Pi emits `session_start` for startup, reload, new, resume, and fork (session switches).
  pi.on("session_start", (_event, ctx) => {
    const nextSessionKey = resolveBridgeSessionKey(ctx);
    shuttingDown = false;
    schedulingRetry = false;
    resetTurnState("session_start");
    if (nextSessionKey !== currentSessionKey) {
      unregisterCoordinator?.();
      unregisterCoordinator = null;
      currentSessionKey = nextSessionKey;
    }
    ensureCoordinatorRegistered();
  });

  pi.on("session_shutdown", () => {
    const wasScheduling = schedulingRetry || queuedForAssistant !== null || queuedForMessages !== null;
    const sessionKey = currentSessionKey;
    shuttingDown = true;
    schedulingRetry = false;
    resetTurnState("session_shutdown");
    unregisterCoordinator?.();
    unregisterCoordinator = null;
    if (wasScheduling) {
      notifyMalformedRecoveryAborted(sessionKey);
    }
  });

  const flushPendingRejections = async (
    messages: readonly any[] | undefined,
    lastAssistant: any | null,
    sessionKey: string,
  ): Promise<void> => {
    const unresolved = [...pendingRejections.values()];
    pendingRejections.clear();
    callBatchById.clear();
    currentBatch = 0;
    turnOpen = false;

    queuedForAssistant = lastAssistant;
    queuedForMessages = lastAssistant === null && Array.isArray(messages) ? messages : null;
    schedulingRetry = true;

    for (const rejection of unresolved) {
      log.warn("tool_call_rejected_unresolved_at_agent_end", {
        tool: rejection.tool,
        toolCallId: rejection.toolCallId,
        reason: rejection.reason,
      });
    }

    try {
      await sendSystemNote(
        pi,
        formatUnresolvedRejectionsNote(unresolved),
        { customType: "tool-arg-rejected", triggerTurn: true, deliverAs: "followUp" },
      );
      schedulingRetry = false;
    } catch (err) {
      schedulingRetry = false;
      queuedForAssistant = null;
      queuedForMessages = null;
      log.error("tool_arg_guard_followup_send_failed", {
        tools: unresolved.map((r) => r.tool),
        error: String(err),
      });
      notifyMalformedRecoveryAborted(sessionKey);
    }
  };

  pi.on("turn_start", () => {
    currentBatch += 1;
    turnOpen = true;
    // A new turn has started (retry or queued follow-up); stop deferring for a prior turn's flush.
    queuedForAssistant = null;
    queuedForMessages = null;
  });

  pi.on("turn_end", async (event: any, ctx?: any) => {
    turnOpen = false;
    if (shuttingDown) return;
    syncSessionKey(ctx);
    if (pendingRejections.size === 0) return;

    const msg = event?.message;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") return;
    if (msg.stopReason === "aborted") {
      resetTurnState("turn_end_aborted");
      return;
    }
    // Leave error turns (e.g. MALFORMED_RESPONSE) for agent_end coordination.
    if (msg.stopReason === "error") return;

    const toolResults = Array.isArray(event?.toolResults) ? event.toolResults : [];
    const hasToolCalls = Array.isArray(msg.content) && msg.content.some((b: any) => b && b.type === "toolCall");
    if (toolResults.length > 0 || hasToolCalls) return;

    // Commit the single retry followUp on the first zero-tool completion so subsequent
    // queued follow-ups cannot keep deferring COMS turn_end finalization (#1226, #1988).
    await flushPendingRejections([msg], msg, currentSessionKey);
  });

  pi.on("message_end", (event: any) => {
    const msg = event?.message;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") return;
    if (!turnOpen) {
      currentBatch += 1;
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === "object" && typeof block.id === "string" && block.id) {
          callBatchById.set(block.id, currentBatch);
        }
      }
    }
  });

  pi.on("tool_execution_end", (event: any, ctx?: any) => {
    syncSessionKey(ctx);
    const toolName = typeof event?.toolName === "string" ? event.toolName : "";
    const toolCallId = typeof event?.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
    const callBatch = (toolCallId ? callBatchById.get(toolCallId) : undefined) ?? currentBatch;

    if (!event?.isError) {
      const pending = toolName ? pendingRejections.get(toolName) : undefined;
      if (pending) {
        // A parallel sibling call in the same assistant batch cannot resolve a rejected sibling.
        const sameParallelBatch = callBatch > 0 && pending.batch > 0 && callBatch <= pending.batch;
        if (!sameParallelBatch) {
          pendingRejections.delete(toolName);
          log.debug("tool_call_rejection_resolved_in_turn", {
            tool: toolName,
            toolCallId,
          });
        }
      }
      return;
    }

    // durationMs is absent when the tool never executed.
    const text = resultText(event?.result).trim();
    if (!isArgumentRejection(true, text)) return;

    const reason = rejectionReason(text);
    const key = toolName || toolCallId || "unknown";
    const displayTool = toolName || "unknown";
    log.warn("tool_call_rejected_before_run", {
      tool: event?.toolName,
      toolCallId: event?.toolCallId,
      // Diagnostic only: recorded, not used to decide.
      durationMs: event?.durationMs,
      // Parameter diagnostics only — received argument values are deliberately dropped.
      reason,
    });
    pendingRejections.set(key, {
      tool: displayTool,
      reason,
      toolCallId,
      batch: callBatch,
    });
  });

  pi.on("agent_end", async (event: any, ctx?: any) => {
    if (shuttingDown) return;
    syncSessionKey(ctx);
    if (pendingRejections.size === 0) return;

    if (isAbortedAgentEnd(event)) {
      resetTurnState("agent_end_aborted");
      return;
    }

    await flushPendingRejections(
      event?.messages,
      findLastTurnAssistantMessage(event?.messages),
      currentSessionKey,
    );
  });
}
