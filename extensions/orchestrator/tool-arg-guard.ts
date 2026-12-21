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
import { sendSystemNote } from "../shared/system-note.js";

const log = createLogger("tool-arg-guard");

interface PendingRejection {
  tool: string;
  reason: string;
  toolCallId?: string;
}

/** Detect an aborted agent loop from either a direct stopReason or the last assistant message. */
function isAbortedAgentEnd(event: any): boolean {
  if (event?.stopReason === "aborted") return true;
  const messages = event?.messages;
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") return false;
    if (msg.role === "assistant") return msg.stopReason === "aborted";
  }
  return false;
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

  const clearPending = (reason: string): void => {
    if (pendingRejections.size === 0) return;
    log.debug("tool_call_rejections_cleared", {
      reason,
      count: pendingRejections.size,
      tools: [...pendingRejections.keys()],
    });
    pendingRejections.clear();
  };

  pi.on("agent_start", () => clearPending("agent_start"));
  // Pi emits `session_start` for startup, reload, new, resume, and fork (session switches).
  pi.on("session_start", () => clearPending("session_start"));
  pi.on("session_shutdown", () => clearPending("session_shutdown"));

  pi.on("tool_execution_end", (event: any) => {
    const toolName = typeof event?.toolName === "string" ? event.toolName : "";
    if (!event?.isError) {
      if (toolName && pendingRejections.delete(toolName)) {
        log.debug("tool_call_rejection_resolved_in_turn", {
          tool: toolName,
          toolCallId: event?.toolCallId,
        });
      }
      return;
    }

    // durationMs is absent when the tool never executed.
    const text = resultText(event?.result).trim();
    if (!isArgumentRejection(true, text)) return;

    const reason = rejectionReason(text);
    const key = toolName || (typeof event?.toolCallId === "string" && event.toolCallId) || "unknown";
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
      toolCallId: event?.toolCallId,
    });
  });

  pi.on("agent_end", async (event: any) => {
    if (pendingRejections.size === 0) return;

    if (isAbortedAgentEnd(event)) {
      clearPending("agent_end_aborted");
      return;
    }

    const unresolved = [...pendingRejections.values()];
    pendingRejections.clear();

    for (const rejection of unresolved) {
      log.warn("tool_call_rejected_unresolved_at_agent_end", {
        tool: rejection.tool,
        toolCallId: rejection.toolCallId,
        reason: rejection.reason,
      });
      await sendSystemNote(
        pi,
        `🚨 Your ${rejection.tool} call was REJECTED before it ran — the tool did NOT execute, so the action you intended did not happen:\n\n${rejection.reason}\n\nRetry now with corrected arguments. A frequent cause is a wrong parameter name (e.g. sending "path" to bash instead of "command", or "write" with no "content").`,
        { customType: "tool-arg-rejected", triggerTurn: true, deliverAs: "followUp" },
      );
    }
  });
}
