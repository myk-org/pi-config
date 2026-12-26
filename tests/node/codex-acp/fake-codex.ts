/** Stands in for `codex app-server`: no process, no network, no login. Answers from a script. */
import type { Connect, RpcMessage } from "../../../extensions/codex-acp/app-server.js";
import type { CodexModel } from "../../../extensions/codex-acp/models.js";

/** One response of the scripted model. */
export interface Reply {
  text?: string;
  thinking?: string[];
  tools?: Array<{ id: string; name: string; args?: Record<string, unknown> }>;
  usage?: Record<string, number>;
  /** The turn ends with this error instead of an answer. */
  error?: { codexErrorInfo?: string; message: string };
  /** The answer starts and then waits for an interrupt. */
  hangs?: boolean;
  /** The process dies. */
  crashes?: boolean;
}

export interface FakeThread {
  start: Record<string, any>;
  history: any[];
  turns: any[];
  steers: any[];
  answers: any[];
  interrupts: number;
  closed: boolean;
}

export const MODELS: CodexModel[] = [
  { id: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], inputModalities: ["text", "image"] },
  { id: "gpt-reserve", displayName: "Reserve", hidden: true, supportedReasoningEfforts: [] },
];

const texts = (input: any[]) => input.map((item) => item.text ?? `[${item.type}]`).join("\n");

export function createFakeCodex(replies: Reply[], models: CodexModel[] = MODELS) {
  const threads: FakeThread[] = [];
  const state = {
    account: { type: "chatgpt", email: "a@example.com", planType: "plus" } as { type: string } | null,
    isolated: true,
    processes: 0,
    running: 0,
    refused: [] as RpcMessage[],
    /** Sent with every answer, and read by the hub. */
    rateLimits: undefined as object | undefined,
    /** A request with this method fails. */
    failing: undefined as string | undefined,
  };

  const connect: Connect = (onMessage, onEnd) => {
    state.processes++;
    state.running++;
    let gone = false;
    let calls = 0;
    const waiting = new Map<number, (result: any) => void>();
    const send = (message: RpcMessage): void => { setImmediate(() => { if (!gone) onMessage(message); }); };
    const stop = (error?: Error) => {
      if (gone) return;
      gone = true;
      state.running--;
      if (error) onEnd(error);
    };

    /** Plays responses until one waits for tools or ends the turn. */
    const play = (thread: FakeThread, threadId: string, turnId: string): void => {
      const event = (method: string, params: object) => send({ method, params: { threadId, turnId, ...params } });
      const end = (status: string, error: object | null = null) => event("turn/completed", { turn: { id: turnId, status, error } });
      const reply = replies.shift() ?? { text: "ok" };
      if (reply.crashes) return stop(new Error("codex ended (exit code 1)."));
      if (reply.error) return end("failed", reply.error);
      reply.thinking?.forEach((delta, summaryIndex) => event("item/reasoning/summaryTextDelta", { itemId: `r${turnId}`, summaryIndex, delta }));
      if (reply.thinking) event("item/completed", { item: { type: "reasoning", id: `r${turnId}` } });
      if (reply.text) event("item/agentMessage/delta", { itemId: `m${turnId}`, delta: reply.text });
      if (reply.hangs) return;
      if (reply.text) event("item/completed", { item: { type: "agentMessage", id: `m${turnId}`, text: reply.text } });
      if (state.rateLimits) send({ method: "account/rateLimits/updated", params: { rateLimits: state.rateLimits } });
      const tools = reply.tools ?? [];
      for (const tool of tools) {
        event("rawResponseItem/completed", { item: { type: "function_call", name: tool.name, arguments: JSON.stringify(tool.args ?? {}), call_id: tool.id } });
      }
      event("rawResponse/completed", { responseId: "resp_1", usage: { inputTokens: 10, outputTokens: 5, ...reply.usage } });
      if (tools.length === 0) return end("completed");
      // Codex runs the calls of one response one after the other.
      const next = (index: number): void => {
        const tool = tools[index];
        if (!tool) return play(thread, threadId, turnId);
        if (!thread.start.dynamicTools.some((spec: any) => spec.name === tool.name)) return next(index + 1);
        const id = ++calls;
        waiting.set(id, (result) => { thread.answers.push(result); next(index + 1); });
        send({ id, method: "item/tool/call", params: { threadId, turnId, callId: tool.id, tool: tool.name, arguments: tool.args ?? {} } });
      };
      next(0);
    };

    const answers: Record<string, (params: any) => unknown> = {
      initialize: () => ({}),
      "account/read": () => ({ account: state.account }),
      "account/rateLimits/read": () => ({ rateLimits: state.rateLimits }),
      "model/list": () => ({ data: models, nextCursor: null }),
      "thread/start": (start) => {
        threads.push({ start, history: [], turns: [], steers: [], answers: [], interrupts: 0, closed: false });
        return { thread: { id: `t${threads.length - 1}` }, isolatedDynamicTools: state.isolated };
      },
    };
    const threadAnswers: Record<string, (thread: FakeThread, params: any) => unknown> = {
      "thread/inject_items": (thread, { items }) => { thread.history.push(...items); return {}; },
      "thread/unsubscribe": (thread) => { thread.closed = true; return {}; },
      "turn/start": (thread, params) => {
        thread.turns.push(params);
        const id = `${params.threadId}-${thread.turns.length}`;
        // The real one reports the history of a new thread here, before the turn starts.
        if (thread.turns.length === 1) {
          for (const item of thread.history) send({ method: "rawResponseItem/completed", params: { threadId: params.threadId, turnId: "auto-compact-0", item } });
        }
        send({ method: "turn/started", params: { threadId: params.threadId, turn: { id } } });
        setImmediate(() => play(thread, params.threadId, id));
        return { turn: { id } };
      },
      "turn/steer": (thread, { input }) => { thread.steers.push(input); return {}; },
      "turn/interrupt": (thread, { threadId, turnId }) => {
        thread.interrupts++;
        send({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "interrupted", error: null } } });
        return {};
      },
    };

    return {
      send(message) {
        const { id, method, params } = message;
        if (method === undefined) {
          if (message.error) state.refused.push(message);
          const deliver = waiting.get(id as number);
          waiting.delete(id as number);
          deliver?.(message.result);
          return;
        }
        if (id === undefined) return;
        if (method === state.failing) return send({ id, error: { message: `${method} failed` } });
        const thread = threads[Number(String(params?.threadId).slice(1))];
        send({ id, result: answers[method] ? answers[method](params) : threadAnswers[method]!(thread!, params) });
      },
      close: () => stop(),
      /** For tests: something Codex sends on its own. */
      push: send,
    } as ReturnType<Connect>;
  };

  return { connect, threads, state, prompts: () => threads.map((thread) => thread.turns.map((turn) => texts(turn.input))) };
}
