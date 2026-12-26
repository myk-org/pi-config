/**
 * End the turn when the model only calls tools that do nothing.
 *
 * A model that waits for an async result should reply with text, which ends its turn. Some call
 * `bash true` or `return "waiting"` instead, get an empty result, and do it again: real sessions
 * had more than 600 such turns in a row, each one a full request. The second no-op in a row is
 * refused and ends the turn. Nothing is lost: results and messages start a new turn by themselves.
 * With text in the same message even the first one is refused: the model has said what it had to
 * say, and in 1,336 real cases only two went on with real work.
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

export function isNoopCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName === "bash") return typeof input?.command === "string" && NOOP_BASH.test(input.command);
  if (toolName === "codemode") return typeof input?.code === "string" && NOOP_CODEMODE.test(input.code);
  return false;
}

export function registerIdleTurnGuard(pi: ExtensionAPI): void {
  let noops = 0;
  let saidSomething = false;
  /** How often each status question was asked since something else happened. */
  const asked = new Map<string, number>();
  /** Running scripts by call id, and those whose own calls used up the limit of a status question. */
  const scripts = new Map<string, string>();
  const pollingScripts = new Set<string>();
  const forgetQuestions = () => {
    asked.clear();
    pollingScripts.clear();
  };
  const endLoop = (tool: string) => {
    log.info("status_loop_ended", "tool", tool);
    return { block: true, terminate: true, reason: STATUS_LOOP_REASON };
  };
  pi.on("agent_start", () => {
    noops = 0;
    scripts.clear();
    forgetQuestions();
  });
  pi.on("message_start", (event) => {
    // A result or a message that arrives during the turn is a reason to look at the status again.
    if (event.message.role === "user" || event.message.role === "custom") forgetQuestions();
  });
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    saidSomething = event.message.content.some((part) => part.type === "text" && part.text.trim() !== "");
  });
  pi.on("tool_call", (event) => {
    if (!isNoopCall(event.toolName, event.input)) {
      noops = 0;
      const key = `${event.toolName} ${JSON.stringify(event.input)}`;
      // A script is judged by the tools it calls, not by its text. Only a refused script ends the turn, so the next run is refused.
      if (event.toolName === "codemode") {
        if (pollingScripts.has(key)) return endLoop(event.toolName);
        scripts.set(event.toolCallId, key);
        return;
      }
      if (!Object.hasOwn(STATUS_TOOLS, event.toolName)) {
        forgetQuestions();
        return;
      }
      const limit = STATUS_TOOLS[event.toolName]!;
      const times = (asked.get(key) ?? 0) + 1;
      asked.set(key, times);
      const script = event.parentToolCallId === undefined ? undefined : scripts.get(event.parentToolCallId);
      if (script !== undefined) {
        if (times >= limit) pollingScripts.add(script);
        return;
      }
      return times > limit ? endLoop(event.toolName) : undefined;
    }
    noops += 1;
    if (noops < 2 && (!saidSomething || event.parentToolCallId !== undefined)) return;
    log.info("idle_turn_ended", "tool", event.toolName);
    return { block: true, terminate: true, reason: IDLE_TURN_REASON };
  });
}
