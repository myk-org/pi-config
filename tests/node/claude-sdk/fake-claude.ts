/**
 * Stands in for the Agent SDK's `query`: no process, no network, no login. It talks to the
 * provider's MCP server through the real protocol, in memory, and answers from a script.
 */
import { randomUUID } from "node:crypto";
import type { AccountInfo, ModelInfo, Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { QueryFunction } from "../../../extensions/claude-sdk/models.js";
import type { Runtime } from "../../../extensions/claude-sdk/runtime.js";

/** One API response of the scripted model. */
export interface Reply {
  text?: string;
  thinking?: string;
  tools?: Array<{ id: string; name: string; args?: Record<string, unknown> }>;
  stopReason?: string;
  /** The turn ends with this error instead of an answer. */
  error?: { kind: string; text: string; result?: string };
  /** The answer starts and then waits for an interrupt. */
  hangs?: boolean;
  /** The process dies. */
  crashes?: string;
  usage?: Record<string, unknown>;
  /** Sent as the `rate_limit_info` of a `rate_limit_event`, like Claude Code after the answer, or before an error. */
  limits?: unknown;
}

export interface FakeProcess {
  options: Options;
  prompts: string[];
  toolNames: string[];
  toolResults: CallToolResult[];
  changes: string[];
  interrupts: number;
  closed: boolean;
}

export const MODELS = [
  { value: "default", resolvedModel: "claude-haiku-5-5", displayName: "Default", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  { value: "opus[1m]", resolvedModel: "claude-opus-5-6[1m]", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
] as ModelInfo[];

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

export function createFakeClaude(replies: Reply[], models: ModelInfo[] = MODELS) {
  const processes: FakeProcess[] = [];
  /** When set, a model change fails with this error. */
  const faults: { setModel?: Error } = {};
  const login: { account: AccountInfo; usage: () => Promise<unknown> } = { account: {}, usage: async () => ({ rate_limits: null }) };

  const query: QueryFunction = ({ prompt, options = {} }) => {
    const state: FakeProcess = { options, prompts: [], toolNames: [], toolResults: [], changes: [], interrupts: 0, closed: false };
    processes.push(state);

    const output: SDKMessage[] = [];
    const unread: SDKUserMessage[] = [];
    let failure: Error | undefined;
    let done = false;
    let wake = () => {};
    let wakePrompt = () => {};
    let turn = new AbortController();

    const emit = (message: unknown) => {
      output.push(message as SDKMessage);
      wake();
    };
    const event = (body: unknown) => emit({ type: "stream_event", parent_tool_use_id: null, event: body });
    const end = (error?: Error) => {
      failure = error;
      done = true;
      wake();
      wakePrompt();
    };
    const readPrompts = (): string[] => unread.splice(0).map((message) => {
      const content = message.message.content;
      state.prompts.push(typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n"));
      return message.uuid!;
    });

    const client = new Client({ name: "fake-claude", version: "1.0.0" });
    const listTools = async () => {
      state.toolNames = (await client.listTools()).tools.map((tool) => tool.name);
    };
    const connect = async () => {
      const server = options.mcpServers?.pi as { instance: McpServer } | undefined;
      if (!server) return;
      const [a, b] = InMemoryTransport.createLinkedPair();
      client.setNotificationHandler(ToolListChangedNotificationSchema, listTools);
      await server.instance.connect(a);
      await client.connect(b);
      await listTools();
    };

    /** Returns false when the turn ended early. */
    const say = async (reply: Reply): Promise<boolean> => {
      const sendLimits = () => {
        if (reply.limits) emit({ type: "rate_limit_event", rate_limit_info: reply.limits });
      };
      if (reply.crashes) {
        end(new Error(reply.crashes));
        return false;
      }
      if (reply.error) {
        sendLimits();
        emit({ type: "assistant", parent_tool_use_id: null, error: reply.error.kind, message: { content: [{ type: "text", text: reply.error.text }] } });
        emit({ type: "result", subtype: "success", is_error: true, result: reply.error.result ?? reply.error.text });
        return false;
      }
      event({ type: "message_start", message: { id: `msg_${randomUUID()}`, model: options.model, usage: { ...USAGE, ...reply.usage } } });
      let index = 0;
      const block = (start: unknown, delta: unknown) => {
        event({ type: "content_block_start", index, content_block: start });
        event({ type: "content_block_delta", index, delta });
        if (!reply.hangs) event({ type: "content_block_stop", index });
        index++;
      };
      if (reply.thinking) block({ type: "thinking", thinking: "" }, { type: "thinking_delta", thinking: reply.thinking });
      if (reply.text) block({ type: "text", text: "" }, { type: "text_delta", text: reply.text });
      for (const tool of reply.tools ?? []) {
        block({ type: "tool_use", id: tool.id, name: `mcp__pi__${tool.name}`, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(tool.args ?? {}) });
      }
      const { signal } = turn;
      if (reply.hangs) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return false;
      }
      event({ type: "message_delta", delta: { stop_reason: reply.stopReason ?? (reply.tools ? "tool_use" : "end_turn") }, usage: { output_tokens: 7 } });
      event({ type: "message_stop" });
      // Pi stops listening after a tool call, and only then the limits arrive.
      await new Promise<void>((resolve) => setImmediate(resolve));
      sendLimits();
      // Like Claude Code, one call after the other.
      for (const tool of reply.tools ?? []) {
        try {
          const result = await client.callTool(
            { name: tool.name, arguments: tool.args ?? {}, _meta: { "claudecode/toolUseId": tool.id } },
            undefined,
            { signal },
          );
          state.toolResults.push(result as CallToolResult);
        } catch (error) {
          if (!signal.aborted) throw error;
          return false;
        }
      }
      return true;
    };

    const run = async () => {
      await connect();
      while (!done) {
        if (unread.length === 0) {
          await new Promise<void>((resolve) => { wakePrompt = resolve; });
          continue;
        }
        turn = new AbortController();
        const uuids = readPrompts();
        for (;;) {
          const reply = replies.shift() ?? { text: "ok" };
          if (!(await say(reply))) {
            if (turn.signal.aborted) emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"] });
            break;
          }
          uuids.push(...readPrompts());
          if (!reply.tools) {
            emit({ type: "result", subtype: "success", is_error: false, result: reply.text ?? "", user_message_uuids: uuids });
            break;
          }
        }
      }
    };
    // Discovery only asks for the models and never prompts.
    const readInput = async () => {
      for await (const message of prompt) {
        unread.push(message);
        wakePrompt();
      }
      end();
    };
    void readInput();
    if (options.mcpServers) run().catch((error) => end(error as Error));

    return {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (output.length > 0) yield output.shift()!;
          if (failure) throw failure;
          if (done) return;
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      },
      initializationResult: async () => ({ models, account: login.account }),
      accountInfo: async () => login.account,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => login.usage(),
      setModel: async (model: string) => {
        if (faults.setModel) throw faults.setModel;
        state.changes.push(`model ${model}`);
      },
      applyFlagSettings: async (settings: { effortLevel?: string | null }) => { state.changes.push(`effort ${settings.effortLevel}`); },
      interrupt: async () => {
        state.interrupts++;
        turn.abort();
      },
      close: () => {
        state.closed = true;
        turn.abort();
        end();
      },
    } as unknown as Query;
  };

  const runtime: Runtime = { query, McpServer, CallToolRequestSchema, ListToolsRequestSchema };
  return { query, runtime, processes, faults, login };
}
