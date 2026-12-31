import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  type Api, type AssistantMessage, type AssistantMessageEvent, isContextOverflow, type Message, type Model, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { AppServer } from "../../../extensions/codex-acp/app-server.js";
import { LONG_CONTEXT_WINDOW } from "../../../extensions/codex-acp/models.js";
import { CodexSessions } from "../../../extensions/codex-acp/stream.js";
import { isTransientPreStreamError } from "../../../extensions/providers/backup-failover.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import { createFakeCodex, type Reply } from "./fake-codex.js";

useMemoryFileSystem();

const model = {
  id: "gpt-6-luna", name: "Luna", api: "codex-app-server", provider: "codex-acp", baseUrl: "", reasoning: true, input: ["text"],
  thinkingLevelMap: { low: "low", high: "high" }, contextWindow: 272_000, maxTokens: 1000,
  cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<Api>;
const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;
const system = (tools: string[], content = "You are Pi."): Message => ({ role: "system", content, toolsAdded: tools.map(tool), timestamp: 1 }) as unknown as Message;
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const result = (toolCallId: string, text: string, isError = false): Message =>
  ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError, timestamp: 1 }) as Message;
const said = (text: string) => [{ type: "text", text }];

const cleanup: CodexSessions[] = [];
afterEach(() => {
  for (const sessions of cleanup.splice(0)) sessions.closeAll();
});

/** A Pi session: `send` adds messages, runs one request and adds the answer. */
function setup(replies: Reply[], tools: string[] = ["read"]) {
  const codex = createFakeCodex(replies);
  const sessions = new CodexSessions(() => AppServer.open(codex.connect));
  cleanup.push(sessions);
  const messages: Message[] = [system(tools)];
  const events: AssistantMessageEvent[] = [];
  const request = async (list: Message[], options: SimpleStreamOptions = {}, on: Model<Api> = model): Promise<AssistantMessage> => {
    const stream = sessions.stream(on, { messages: list }, { sessionId: "s1", ...options });
    for await (const event of stream) events.push(event);
    return await stream.result();
  };
  const send = async (added: Message[], options?: SimpleStreamOptions, on?: Model<Api>) => {
    messages.push(...added);
    const answer = await request([...messages], options, on);
    messages.push(answer);
    return answer;
  };
  return { ...codex, sessions, messages, events, request, send };
}

describe("one answer", () => {
  it("returns the text", async () => {
    const answer = await setup([{ text: "hello" }]).send([user("hi")]);
    assert.deepEqual([answer.stopReason, answer.content], ["stop", said("hello")]);
  });

  it("joins the parts of a thinking summary as paragraphs", async () => {
    const answer = await setup([{ thinking: ["one", "two"], text: "hello" }]).send([user("hi")]);
    assert.deepEqual(answer.content[0], { type: "thinking", thinking: "one\n\ntwo" });
  });

  it("streams every block from start to end", async () => {
    const pi = setup([{ thinking: ["hm"], text: "hello" }]);
    await pi.send([user("hi")]);
    assert.deepEqual(pi.events.map((event) => event.type), ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end", "done"]);
  });

  it("asks Codex for the long context only for a model that offers it", async () => {
    const pi = setup([]);
    await pi.send([user("hi")]);
    await pi.request([system([]), user("hi")], { sessionId: "s2" }, { ...model, contextWindow: LONG_CONTEXT_WINDOW });
    assert.deepEqual(pi.threads.map(({ start }) => start.config), [undefined, { model_context_window: 872_000 }]);
  });

  it("starts a thread with Pi's prompt and tools and nothing of Codex", async () => {
    const pi = setup([], ["read", "web.search"]);
    await pi.send([user("hi")]);
    const { start } = pi.threads[0]!;
    assert.deepEqual(
      [start.baseInstructions, start.developerInstructions, start.isolatedDynamicTools, start.environments, start.approvalPolicy, start.dynamicTools.map((spec: any) => spec.name)],
      ["You are Pi.", "", true, [], "never", ["read", "web_search"]],
    );
  });

  it("refuses a codex that would add its own tools", async () => {
    const pi = setup([]);
    pi.state.isolated = false;
    const answer = await pi.send([user("hi")]);
    assert.match(answer.errorMessage ?? "", /Update it/);
    assert.deepEqual([pi.threads[0]!.turns.length, pi.threads[0]!.closed], [0, true]);
  });

  it("uses the chosen model and effort", async () => {
    const pi = setup([]);
    const answer = await pi.send([user("hi")], { reasoning: "high" });
    assert.deepEqual([pi.threads[0]!.turns[0].model, pi.threads[0]!.turns[0].effort, answer.providerThinkingLevel], ["gpt-6-luna", "high", "high"]);
  });

  it("counts and prices the tokens", async () => {
    const { usage } = await setup([{ text: "x", usage: { inputTokens: 110, cachedInputTokens: 100, outputTokens: 7 } }]).send([user("hi")]);
    assert.deepEqual([usage.input, usage.cacheRead, usage.output, usage.totalTokens, usage.cost.total], [10, 100, 7, 117, 10]);
  });

  it("lets an extension replace the prompt", async () => {
    const pi = setup([]);
    await pi.send([user("secret")], { onPayload: () => ({ input: [{ type: "text", text: "redacted", text_elements: [] }] }) });
    assert.deepEqual(pi.prompts(), [["redacted"]]);
  });
});

describe("tools", () => {
  const read = (id: string) => ({ id, name: "read", args: { path: `${id}.ts` } });

  it("hands a tool call to Pi and the result back to the same turn", async () => {
    const pi = setup([{ tools: [read("t1")] }, { text: "done" }]);
    const call = await pi.send([user("hi")]);
    assert.deepEqual([call.stopReason, call.content], ["toolUse", [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "t1.ts" } }]]);
    const answer = await pi.send([result("t1", "file")]);
    assert.deepEqual([answer.content, pi.threads.length, pi.threads[0]!.turns.length], [said("done"), 1, 1]);
    assert.deepEqual(pi.threads[0]!.answers, [{ contentItems: [{ type: "inputText", text: "file" }], success: true }]);
  });

  it("runs all calls of one response in one step, though Codex asks for them one by one", async () => {
    const pi = setup([{ tools: [read("t1"), read("t2")] }, { text: "done" }]);
    const call = await pi.send([user("hi")]);
    assert.equal(call.content.length, 2);
    assert.deepEqual((await pi.send([result("t1", "a"), result("t2", "b", true)])).content, said("done"));
    assert.deepEqual(pi.threads[0]!.answers.map((answer) => [answer.contentItems[0].text, answer.success]), [["a", true], ["b", false]]);
  });

  it("gives Pi its own name of a tool", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "web_search" }] }], ["web.search"]);
    assert.equal((await pi.send([user("hi")])).content.find((block) => block.type === "toolCall")?.name, "web.search");
  });

  it("goes on when the model calls a tool that does not exist", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "shell" }] }, { text: "sorry" }]);
    assert.deepEqual((await pi.send([user("hi")])).content, said("sorry"));
  });

  it("adds a message of the user to the running turn, before the results", async () => {
    const pi = setup([{ tools: [read("t1")] }, { text: "done" }]);
    await pi.send([user("hi")]);
    await pi.send([result("t1", "file"), user("hurry")]);
    assert.deepEqual([pi.threads[0]!.steers[0][0].text, pi.threads[0]!.turns.length], ["hurry", 1]);
  });

  it("refuses everything else Codex asks for", async () => {
    const codex = createFakeCodex([]);
    let push = (_message: object) => {};
    const server = await AppServer.open((onMessage, onEnd) => {
      const transport = codex.connect(onMessage, onEnd) as any;
      push = transport.push;
      return transport;
    });
    push({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId: "t0" } });
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    assert.equal(codex.state.refused[0]?.id, 99);
    server.close();
  });
});

describe("a conversation", () => {
  it("sends only what is new to the live thread", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([user("two")]);
    assert.deepEqual([pi.prompts(), pi.state.processes], [[["one", "two"]], 1]);
  });

  it("changes the model and the effort without a new thread", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([user("two")], { reasoning: "low" }, { ...model, id: "gpt-6-sol" });
    assert.deepEqual(pi.threads.map((thread) => thread.turns.map((turn) => [turn.model, turn.effort])), [[["gpt-6-luna", undefined], ["gpt-6-sol", "low"]]]);
  });

  it("starts a new thread with the history when the transcript was changed", async () => {
    const pi = setup([{ text: "first" }]);
    await pi.send([user("one")]);
    await pi.request([system(["read"]), user("summary"), user("two")]);
    await pi.request([system(["read"]), user("one"), pi.messages[2]!, result("x|1", "late"), user("three")]);
    assert.deepEqual(pi.prompts(), [["one"], ["summary\ntwo"], ["three"]]);
    assert.deepEqual(pi.threads.map((thread) => thread.closed), [true, true, false]);
    assert.deepEqual(pi.threads[2]!.history.map((item) => [item.role, item.content[0].text]), [["user", "one"], ["assistant", "first"], ["user", "late"]]);
  });

  it("gives the tool calls of another provider to a new thread", async () => {
    const pi = setup([]);
    const other = { role: "assistant", content: [{ type: "toolCall", id: "call|".padEnd(90, "x"), name: "read", arguments: { path: "a" } }, { type: "toolCall", id: "t2", name: "read", arguments: {} }] } as unknown as Message;
    const answer = await pi.request([system(["read"]), user("one"), other, result("call|".padEnd(90, "x"), "file")]);
    assert.deepEqual(answer.content.map((block) => block.type), ["text"], "the earlier calls must not run again");
    const [, call, open, noResult, output] = pi.threads[0]!.history;
    assert.match(call.call_id, /^[\w-]{1,64}$/);
    assert.deepEqual([output.call_id, output.output[0].text], [call.call_id, "file"]);
    assert.deepEqual([noResult.type, noResult.call_id], ["function_call_output", open.call_id], "OpenAI rejects a call without a result");
    assert.deepEqual(pi.prompts(), [[""]], "the model goes on by itself after a tool result");
  });

  it("starts a new thread when the tools change", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([system(["write"], ""), user("two")]);
    assert.deepEqual(pi.threads.map((thread) => thread.start.dynamicTools.length), [1, 2]);
  });

  it("keeps a summary apart from the conversation", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.request([user("summarize")], { cacheRetention: "none" });
    await pi.send([user("two")]);
    assert.deepEqual([pi.prompts(), pi.threads.map((thread) => thread.closed)], [[["one", "two"], ["summarize"]], [false, true]]);
  });

  it("goes on in a new process when codex died between two prompts", async () => {
    const pi = setup([{ text: "first" }, { crashes: true }, { text: "again" }]);
    await pi.send([user("one")]);
    assert.deepEqual((await pi.send([user("two")])).content, said("again"));
    assert.deepEqual([pi.prompts(), pi.state.processes], [[["one", "two"], ["two"]], 2]);
  });

  it("stops the process when nothing uses it any more", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    pi.sessions.closeIdle(Date.now() + 2 * 60 * 60 * 1000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pi.state.running, 0);
  });
});

describe("abort", () => {
  const abortOnText = async (pi: ReturnType<typeof setup>, prompt: string) => {
    const abort = new AbortController();
    const stream = pi.sessions.stream(model, { messages: [...pi.messages, user(prompt)] }, { sessionId: "s1", signal: abort.signal });
    for await (const event of stream) if (event.type === "text_delta") abort.abort();
    const answer = await stream.result();
    pi.messages.push(user(prompt), answer);
    return answer;
  };

  it("interrupts Codex and goes on in the same thread", async () => {
    const pi = setup([{ text: "It is", hangs: true }, { text: "Yes." }]);
    assert.equal((await abortOnText(pi, "one")).stopReason, "aborted");
    assert.deepEqual((await pi.send([user("two")])).content, said("Yes."));
    assert.deepEqual([pi.threads.length, pi.threads[0]!.interrupts], [1, 1]);
  });

  it("interrupts while Pi runs a tool, and tells the late result as text", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "read" }] }, { text: "ok" }]);
    const abort = new AbortController();
    await pi.send([user("one")], { signal: abort.signal });
    abort.abort();
    await pi.send([result("t1", "Command aborted"), user("two")]);
    assert.equal(pi.threads[0]!.interrupts, 1);
    assert.match(pi.prompts()[0]![1]!, /Command aborted[\s\S]*two/);
  });
});

describe("errors", () => {
  const fail = async (codexErrorInfo: string, message: string) => {
    const answer = await setup([{ error: { codexErrorInfo, message } }]).send([user("hi")]);
    assert.equal(answer.stopReason, "error");
    return answer;
  };

  it("lets Pi compact when the context is full", async () => {
    assert.equal(isContextOverflow(await fail("contextWindowExceeded", "Codex ran out of room."), 272_000), true);
  });

  it("lets Pi switch to a backup model when the plan limit is reached", async () => {
    const { errorMessage } = await fail("usageLimitExceeded", "You've hit your usage limit. Try again at 15:00.");
    assert.equal(isTransientPreStreamError(errorMessage!), true);
  });

  it("says how to sign in again", async () => {
    assert.match((await fail("unauthorized", "Token expired.")).errorMessage!, /Token expired\..*codex login/);
  });

  it("starts again after an error", async () => {
    const pi = setup([{ error: { message: "bad" } }, { text: "fine" }]);
    await pi.send([user("one")]);
    assert.deepEqual((await pi.request([system(["read"]), user("two")])).content, said("fine"));
  });

  it("reports a process that dies while it answers", async () => {
    assert.match((await setup([{ crashes: true }]).send([user("hi")])).errorMessage!, /exit code 1/);
  });
});
