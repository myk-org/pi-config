/**
 * End the turn when the model only calls tools that do nothing.
 *
 * A model that waits for an async result should reply with text, which ends its turn. Some call
 * `bash true` or `return "waiting"` instead, get an empty result, and do it again: real sessions
 * had more than 600 such turns in a row, each one a full request. The second no-op in a row is
 * refused and ends the turn. Nothing is lost: results and messages start a new turn by themselves.
 *
 * The same goes for the same status question again and again, with nothing else in between.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";

const log = createLogger("idle-turn-guard");

const NOOP_BASH = /^\s*(?:true|:(?: [\w .,:-]*)?|exit(?:\s+0)?|printf\s+(?:""|''))\s*;?\s*$/;
/** `return "waiting";`, `"ok"`, `return;` and the like: a script that calls nothing. */
const NOOP_CODEMODE = /^\s*(?:return\b\s*)?(?:"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`|null|undefined|true)?\s*;?\s*$/;

export const IDLE_TURN_REASON =
  "This call does nothing, so your turn ends here. Results of async agents, background commands and messages arrive by themselves and start a new turn. To end a turn yourself, reply with text and no tool call.";

/** Tools that only show or set a state that also arrives by itself, and how often the same call may repeat. */
const STATUS_TOOLS: Readonly<Record<string, number>> = {
  async_status: 2,
  TaskList: 5,
  TaskUpdate: 5,
  coms_peers: 5,
  coms_task_list: 5,
};

export const STATUS_LOOP_REASON =
  "You asked the same status question again and nothing else happened in between, so your turn ends here. Results of async agents, background commands and peers arrive by themselves and start a new turn.";

/** How often this exact call may be made in a row, or null when it is not a mere status question. */
export function statusRepeatLimit(toolName: string, input: Record<string, unknown> | undefined): number | null {
  if (toolName !== "codemode") return Object.hasOwn(STATUS_TOOLS, toolName) ? STATUS_TOOLS[toolName]! : null;
  const code = typeof input?.code === "string" ? input.code : "";
  const tools = [...code.matchAll(/\btools\s*(?:\.\s*(\w+)|\[)/g)].map((m) => m[1] ?? "");
  if (tools.length === 0 || !tools.every((name) => Object.hasOwn(STATUS_TOOLS, name))) return null;
  return Math.max(...tools.map((name) => STATUS_TOOLS[name]!));
}

export function isNoopCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName === "bash") return typeof input?.command === "string" && NOOP_BASH.test(input.command);
  if (toolName === "codemode") return typeof input?.code === "string" && NOOP_CODEMODE.test(input.code);
  return false;
}

export function registerIdleTurnGuard(pi: ExtensionAPI): void {
  let noops = 0;
  /** Status calls since the last call that did something else. A script and the tools it calls both count. */
  const asked = new Map<string, number>();
  pi.on("agent_start", () => {
    noops = 0;
    asked.clear();
  });
  pi.on("tool_call", (event) => {
    if (!isNoopCall(event.toolName, event.input)) {
      noops = 0;
      const limit = statusRepeatLimit(event.toolName, event.input);
      if (limit === null) {
        asked.clear();
        return;
      }
      const key = `${event.toolName} ${JSON.stringify(event.input)}`;
      const times = (asked.get(key) ?? 0) + 1;
      asked.set(key, times);
      if (times <= limit) return;
      log.info("status_loop_ended", "tool", event.toolName, "times", times);
      return { block: true, terminate: true, reason: STATUS_LOOP_REASON };
    }
    noops += 1;
    if (noops < 2) return;
    log.info("idle_turn_ended", "tool", event.toolName);
    return { block: true, terminate: true, reason: IDLE_TURN_REASON };
  });
}
