import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Api, AssistantMessage, AssistantMessageEvent, Message, Model, SimpleStreamOptions, Tool } from "@earendil-works/pi-ai";
import { ClaudeSessions } from "../../../extensions/claude-sdk/stream.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import { createFakeClaude, type Reply } from "./fake-claude.js";

useMemoryFileSystem();

const model = {
  id: "claude-opus-5-6", name: "Opus", api: "claude-agent-sdk", provider: "claude-sdk", baseUrl: "", reasoning: true, input: ["text"],
  thinkingLevelMap: { low: "low", high: "high" }, contextWindow: 1_000_000, maxTokens: 1000,
  cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<Api>;
const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;
const system = (tools: string[], content = "You are Pi."): Message => ({ role: "system", content, toolsAdded: tools.map(tool), timestamp: 1 }) as unknown as Message;
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const result = (toolCallId: string, text: string): Message =>
  ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 }) as Message;

const cleanup: ClaudeSessions[] = [];
afterEach(() => {
  for (const sessions of cleanup.splice(0)) sessions.closeAll();
});

/** A Pi session: `send` adds messages, runs one request and adds the answer. */
function setup(replies: Reply[], tools: string[] = ["read"]) {
  const claude = createFakeClaude(replies);
  const reached: Array<number | undefined> = [];
  const sessions = new ClaudeSessions(async () => claude.runtime, {}, { update() {}, reached: (resetsAt) => reached.push(resetsAt) });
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
  return { ...claude, reached, sessions, messages, events, request, send };
}

describe("one answer", () => {
  it("returns the text", async () => {
    const answer = await setup([{ text: "hello" }]).send([user("hi")]);
    assert.deepEqual([answer.stopReason, answer.content], ["stop", [{ type: "text", text: "hello" }]]);
  });

  it("returns the thinking summary", async () => {
    const answer = await setup([{ thinking: "hmm", text: "hello" }]).send([user("hi")]);
    assert.deepEqual(answer.content[0], { type: "thinking", thinking: "hmm" });
  });

  it("streams every block from start to end", async () => {
    const pi = setup([{ text: "hello" }]);
    await pi.send([user("hi")]);
    assert.deepEqual(pi.events.map((event) => event.type), ["start", "text_start", "text_delta", "text_end", "done"]);
  });

  it("uses Pi's system prompt", async () => {
    const pi = setup([]);
    await pi.send([user("hi")]);
    assert.equal(pi.processes[0]!.options.systemPrompt, "You are Pi.");
  });

  it("offers Pi's tools", async () => {
    const pi = setup([], ["read", "web.search"]);
    await pi.send([user("hi")]);
    assert.deepEqual(pi.processes[0]!.toolNames, ["read", "web_search"]);
  });

  it("starts with the chosen effort", async () => {
    const pi = setup([]);
    await pi.send([user("hi")], { reasoning: "high" });
    assert.equal(pi.processes[0]!.options.effort, "high");
  });

  it("reports an answer cut off by the token limit", async () => {
    assert.equal((await setup([{ text: "hel", stopReason: "max_tokens" }]).send([user("hi")])).stopReason, "length");
  });

  it("reports a refusal as an error", async () => {
    assert.equal((await setup([{ text: "no", stopReason: "refusal" }]).send([user("hi")])).stopReason, "error");
  });

  it("reports the token usage", async () => {
    const { usage } = await setup([{ text: "x", usage: { input_tokens: 10, cache_read_input_tokens: 100 } }]).send([user("hi")]);
    assert.deepEqual([usage.input, usage.output, usage.cacheRead, usage.totalTokens], [10, 7, 100, 117]);
  });

  it("prices the usage", async () => {
    assert.equal((await setup([{ text: "x" }]).send([user("hi")])).usage.cost.total, 10);
  });

  it("lets an extension replace the prompt", async () => {
    const pi = setup([]);
    await pi.send([user("secret")], { onPayload: () => ({ prompt: [{ type: "text", text: "redacted" }] }) });
    assert.deepEqual(pi.processes[0]!.prompts, ["redacted"]);
  });
});

describe("tools", () => {
  const read = { id: "t1", name: "read", args: { path: "a.ts" } };

  it("hands a tool call to Pi", async () => {
    const answer = await setup([{ tools: [read] }]).send([user("hi")]);
    assert.deepEqual([answer.stopReason, answer.content], ["toolUse", [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }]]);
  });

  it("gives Pi's name back when Claude had to change it", async () => {
    const answer = await setup([{ tools: [{ id: "t1", name: "web_search" }] }], ["web.search"]).send([user("hi")]);
    assert.equal((answer.content[0] as { name: string }).name, "web.search");
  });

  it("keeps two tools apart whose names Claude would see as the same", async () => {
    const calls = ["web_search", "web_search_2"].map((name, index) => ({ id: `t${index}`, name }));
    const answer = await setup([{ tools: calls }], ["web.search", "web_search"]).send([user("hi")]);
    assert.deepEqual(answer.content.map((block) => (block as { name: string }).name), ["web_search", "web.search"]);
  });

  it("gives Pi's result to the waiting call", async () => {
    const pi = setup([{ tools: [read] }, { text: "done" }]);
    await pi.send([user("hi")]);
    await pi.send([result("t1", "file body")]);
    assert.deepEqual(pi.processes[0]!.toolResults[0]!.content, [{ type: "text", text: "file body" }]);
  });

  it("matches parallel results by call", async () => {
    const pi = setup([{ tools: [read, { ...read, id: "t2" }] }, { text: "done" }]);
    await pi.send([user("hi")]);
    await pi.send([result("t2", "second"), result("t1", "first")]);
    assert.deepEqual(pi.processes[0]!.toolResults.map((entry) => (entry.content[0] as { text: string }).text), ["first", "second"]);
  });

  it("answers after the tool in the same process", async () => {
    const pi = setup([{ tools: [read] }, { text: "done" }]);
    await pi.send([user("hi")]);
    const answer = await pi.send([result("t1", "x")]);
    assert.deepEqual([answer.stopReason, pi.processes.length], ["stop", 1]);
  });

  it("delivers a message the user sent while a tool ran", async () => {
    const pi = setup([{ tools: [read] }, { text: "done" }]);
    await pi.send([user("hi")]);
    await pi.send([result("t1", "x"), user("also this")]);
    assert.deepEqual(pi.processes[0]!.prompts, ["hi", "also this"]);
  });
});

describe("a longer conversation", () => {
  it("sends only the new message to the live process", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([user("two")]);
    assert.deepEqual(pi.processes.map((entry) => entry.prompts), [["one", "two"]]);
  });

  it("changes the model without a restart", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([user("two")], {}, { ...model, id: "claude-haiku-5-5" });
    assert.deepEqual([pi.processes.length, pi.processes[0]!.changes], [1, ["model claude-haiku-5-5"]]);
  });

  it("starts a new process after a failed model change", async () => {
    const pi = setup([]);
    const other = { ...model, id: "claude-haiku-5-5" };
    await pi.send([user("one")]);
    pi.faults.setModel = new Error("no");
    await pi.request([...pi.messages, user("two")], {}, other);
    await pi.request([...pi.messages, user("two")], {}, other);
    assert.deepEqual(pi.processes.map((entry) => [entry.options.model, entry.closed]), [[model.id, true], [other.id, false]]);
  });

  it("changes the effort without a restart", async () => {
    const pi = setup([]);
    await pi.send([user("one")], { reasoning: "low" });
    await pi.send([user("two")], { reasoning: "high" });
    assert.deepEqual([pi.processes.length, pi.processes[0]!.changes], [1, ["effort high"]]);
  });

  it("offers a tool that was added later", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.send([{ role: "system", content: "", toolsAdded: [tool("edit")], timestamp: 2 } as unknown as Message, user("two")]);
    assert.deepEqual([pi.processes.length, pi.processes[0]!.toolNames], [1, ["read", "edit"]]);
  });

  it("starts again with the history after a compaction", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.request([system(["read"]), user("summary of one"), user("two")]);
    assert.deepEqual([pi.processes.length, pi.processes[0]!.closed, pi.processes[1]!.prompts], [2, true, ["summary of one\ntwo"]]);
  });

  it("keeps the session apart from a summary request", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.request([system([], "Summarize."), user("the chat")]);
    await pi.send([user("two")]);
    assert.deepEqual(pi.processes.map((entry) => entry.prompts), [["one", "two"], ["the chat"]]);
  });

  it("closes the process of a summary request", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    await pi.request([system([], "Summarize."), user("the chat")]);
    assert.deepEqual(pi.processes.map((entry) => entry.closed), [false, true]);
  });

  it("closes the process of Pi's compaction request", async () => {
    const pi = setup([]);
    await pi.request([system([], "Summarize."), user("the chat")], { sessionId: "other", cacheRetention: "none" });
    assert.equal(pi.processes[0]!.closed, true);
  });

  it("does not pay for caching a compaction request", async () => {
    const pi = setup([]);
    await pi.request([system([], "Summarize."), user("the chat")], { sessionId: "other", cacheRetention: "none" });
    assert.equal(pi.processes[0]!.options.env?.DISABLE_PROMPT_CACHING, "1");
  });

  it("closes the process of a request without a session", async () => {
    const pi = setup([]);
    await pi.request([system([]), user("one")], { sessionId: undefined });
    assert.equal(pi.processes[0]!.closed, true);
  });

  it("closes a process that was idle for longer than the cache lives", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    pi.sessions.closeIdle(Date.now() + 2 * 60 * 60 * 1000);
    assert.equal(pi.processes[0]!.closed, true);
  });

  it("keeps a process that waits for a tool", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "read" }] }]);
    await pi.send([user("one")]);
    pi.sessions.closeIdle(Date.now() + 2 * 60 * 60 * 1000);
    assert.equal(pi.processes[0]!.closed, false);
  });
});

describe("abort", () => {
  /** Aborts when the first text arrives. */
  async function abortWhileStreaming(pi: ReturnType<typeof setup>) {
    const controller = new AbortController();
    pi.messages.push(user("hi"));
    const stream = pi.sessions.stream(model, { messages: [...pi.messages] }, { sessionId: "s1", signal: controller.signal });
    for await (const event of stream) if (event.type === "text_delta") controller.abort();
    const answer = await stream.result();
    pi.messages.push(answer);
    return answer;
  }

  it("ends the answer as aborted", async () => {
    assert.equal((await abortWhileStreaming(setup([{ text: "hel", hangs: true }]))).stopReason, "aborted");
  });

  it("interrupts Claude", async () => {
    const pi = setup([{ text: "hel", hangs: true }]);
    await abortWhileStreaming(pi);
    assert.equal(pi.processes[0]!.interrupts, 1);
  });

  it("continues in the same process", async () => {
    const pi = setup([{ text: "hel", hangs: true }, { text: "fine" }]);
    await abortWhileStreaming(pi);
    const answer = await pi.send([user("again")]);
    assert.deepEqual([pi.processes.length, answer.content], [1, [{ type: "text", text: "fine" }]]);
  });

  it("tells the result of a tool that ran when the user aborted", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "read" }] }, { text: "fine" }]);
    const controller = new AbortController();
    await pi.send([user("hi")], { signal: controller.signal });
    controller.abort();
    await pi.send([result("t1", "Operation aborted"), user("again")]);
    assert.match(pi.processes[0]!.prompts[1]!, /Operation aborted[\s\S]*again$/);
  });

  it("does not start claude for a request that is already aborted", async () => {
    const pi = setup([]);
    await pi.send([user("hi")], { signal: AbortSignal.abort() });
    assert.equal(pi.processes.length, 0);
  });
});

describe("failures", () => {
  it("tells a used-up plan from a moment with too many requests", async () => {
    const error = { kind: "rate_limit", text: "Try again later" };
    const pi = setup([{ limits: { status: "rejected", resetsAt: 1_800_000_000 }, error }, { error }]);
    assert.equal((await pi.send([user("hi")])).errorMessage, "Usage limit reached: Try again later");
    assert.deepEqual(pi.reached, [1_800_000_000_000]);
    assert.equal((await pi.send([user("hi")])).errorMessage, "Try again later");
    assert.equal(pi.reached.length, 1);
  });

  it("finds the plan limit in either text, but not a limit of requests", async () => {
    const kind = "rate_limit";
    const pi = setup([{ error: { kind, text: "You've hit your request limit" } }, { error: { kind, text: "rate limit", result: "You've hit your weekly limit" } }]);
    assert.equal((await pi.send([user("hi")])).errorMessage, "You've hit your request limit");
    assert.equal((await pi.send([user("hi")])).errorMessage, "Usage limit reached: You've hit your weekly limit");
    assert.equal(pi.reached.length, 1);
  });

  it("says how to log in again", async () => {
    const answer = await setup([{ error: { kind: "authentication_failed", text: "" } }]).send([user("hi")]);
    assert.match(answer.errorMessage!, /claude auth login.*claude setup-token/);
  });

  it("reports a process that died", async () => {
    const answer = await setup([{ crashes: "exited with code 1" }]).send([user("hi")]);
    assert.deepEqual([answer.stopReason, answer.errorMessage], ["error", "exited with code 1"]);
  });

  it("starts a new process after one died", async () => {
    const pi = setup([{ crashes: "exited with code 1" }, { text: "back" }]);
    await pi.send([user("hi")]);
    const answer = await pi.send([user("again")]);
    assert.deepEqual([pi.processes.length, answer.stopReason], [2, "stop"]);
  });

  it("starts a new process when one died between two requests", async () => {
    const pi = setup([]);
    await pi.send([user("one")]);
    pi.sessions.closeAll();
    await pi.send([user("two")]);
    assert.match(pi.processes[1]!.prompts[0]!, /one[\s\S]*two$/);
  });
});
