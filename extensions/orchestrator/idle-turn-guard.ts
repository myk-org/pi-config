/**
 * End the turn when the model only calls tools that do nothing.
 *
 * A model that waits for an async result should reply with text, which ends its turn. Some call
 * `bash true` or `return "waiting"` instead, get an empty result, and do it again: real sessions
 * had more than 600 such turns in a row, each one a full request. The second no-op in a row is
 * refused and ends the turn. Nothing is lost: results and messages start a new turn by themselves.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";

const log = createLogger("idle-turn-guard");

const NOOP_BASH = /^\s*(?:true|:(?:\s+\w+)?|exit(?:\s+0)?|(?:echo|printf)(?:\s+(?:""|''))?)\s*;?\s*$/;
/** `return "waiting";`, `"ok"`, `return;` and the like: a script that calls nothing. */
const NOOP_CODEMODE = /^\s*(?:return\b\s*)?(?:"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`|null|undefined|true)?\s*;?\s*$/;

export const IDLE_TURN_REASON =
  "This call does nothing, so your turn ends here. Results of async agents, background commands and messages arrive by themselves and start a new turn. To end a turn yourself, reply with text and no tool call.";

export function isNoopCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName === "bash") return typeof input?.command === "string" && NOOP_BASH.test(input.command);
  if (toolName === "codemode") return typeof input?.code === "string" && NOOP_CODEMODE.test(input.code);
  return false;
}

export function registerIdleTurnGuard(pi: ExtensionAPI): void {
  let noops = 0;
  pi.on("agent_start", () => { noops = 0; });
  pi.on("tool_call", (event) => {
    if (!isNoopCall(event.toolName, event.input)) {
      noops = 0;
      return;
    }
    noops += 1;
    if (noops < 2) return;
    log.info("idle_turn_ended", "tool", event.toolName);
    return { block: true, terminate: true, reason: IDLE_TURN_REASON };
  });
}
