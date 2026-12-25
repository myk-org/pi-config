/** Registers the `background_command` tool. Apart from background-command.ts, so the job runner does not load it. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import type { registerAsyncAgents } from "./async-agents.js";
import { BACKGROUND_COMMAND_TOOL, COMMAND_JOB_AGENT } from "./background-command.js";
import { validateTaskId } from "./subagent-tool.js";

interface ToolResult {
  content: { type: "text"; text: string }[];
  details: { started: boolean; id?: string };
  isError?: boolean;
}

const failure = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: { started: false }, isError: true });

export function registerBackgroundCommand(
  pi: ExtensionAPI,
  spawnAsyncAgent: ReturnType<typeof registerAsyncAgents>["spawnAsyncAgent"],
  /** Applied to the command where it is shown; the command that runs stays as it is. */
  redact: (text: string, ctx: ExtensionContext) => string = (text) => text,
): void {
  // A subagent ends with its answer, so nothing there could wait for the result.
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  pi.registerTool({
    name: BACKGROUND_COMMAND_TOOL,
    label: "Background Command",
    exposure: "codemode",
    namespace: TOOL_NAMESPACES.runtime,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      "Run one shell command in the background, without an agent. Returns at once; its exit code and the end of its output arrive as a message when it finishes. " +
      "Use it instead of an agent to wait for something slow (CI, a poll, a build) while you do other work. Stop it with subagent(asyncKill=<id>).",
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "Shell command, run with bash in the session's directory (use `cd` to change it)." }),
      name: Type.Optional(Type.String({ description: "Short name shown in the job list and on the result." })),
      taskId: Type.Optional(Type.String({ description: "Task ID to complete when the command succeeds." })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (params.taskId) {
        const taskError = await validateTaskId(params.taskId, ctx.cwd, sessionId);
        if (taskError) return failure(taskError);
      }
      const { id, error } = spawnAsyncAgent(COMMAND_JOB_AGENT, redact(params.command, ctx), ctx.cwd, [], {
        command: params.command,
        name: params.name?.trim() || COMMAND_JOB_AGENT,
        taskId: params.taskId,
        projectCwd: ctx.cwd,
        sessionId,
      });
      if (error) return failure(error);
      return {
        content: [{ type: "text", text: `Started ${id}. The result arrives as a message; do not wait or poll for it.` }],
        details: { started: true, id },
      };
    },
  });
}
