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

  it("lets an extension replace the prompt", async () => {
    const pi = setup([]);
    await pi.send([user("secret")], { onPayload: () => ({ prompt: [{ type: "text", text: "redacted" }] }) });
    assert.deepEqual(pi.processes[0]!.prompts, ["redacted"]);
  });
});

describe("tools", () => {
  const read = { id: "t1", name: "read", args: { path: "a.ts" } };

  it("keeps two tools apart whose names Claude would see as the same", async () => {
    const calls = ["web_search", "web_search_2"].map((name, index) => ({ id: `t${index}`, name }));
    const answer = await setup([{ tools: calls }], ["web.search", "web_search"]).send([user("hi")]);
    assert.deepEqual(answer.content.map((block) => (block as { name: string }).name), ["web_search", "web.search"]);
  });

  it("matches parallel results by call", async () => {
    const pi = setup([{ tools: [read, { ...read, id: "t2" }] }, { text: "done" }]);
    await pi.send([user("hi")]);
    await pi.send([result("t2", "second"), result("t1", "first")]);
    assert.deepEqual(pi.processes[0]!.toolResults.map((entry) => (entry.content[0] as { text: string }).text), ["first", "second"]);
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

  it("starts a new process after a failed model change", async () => {
    const pi = setup([]);
    const other = { ...model, id: "claude-haiku-5-5" };
    await pi.send([user("one")]);
    pi.faults.setModel = new Error("no");
    await pi.request([...pi.messages, user("two")], {}, other);
    await pi.request([...pi.messages, user("two")], {}, other);
    assert.deepEqual(pi.processes.map((entry) => [entry.options.model, entry.closed]), [[model.id, true], [other.id, false]]);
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

  it("interrupts Claude", async () => {
    const pi = setup([{ text: "hel", hangs: true }]);
    await abortWhileStreaming(pi);
    assert.equal(pi.processes[0]!.interrupts, 1);
  });

  it("tells the result of a tool that ran when the user aborted", async () => {
    const pi = setup([{ tools: [{ id: "t1", name: "read" }] }, { text: "fine" }]);
    const controller = new AbortController();
    await pi.send([user("hi")], { signal: controller.signal });
    controller.abort();
    await pi.send([result("t1", "Operation aborted"), user("again")]);
    assert.match(pi.processes[0]!.prompts[1]!, /Operation aborted[\s\S]*again$/);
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
