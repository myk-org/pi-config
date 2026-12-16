/**
 * The chat engine driven by a NON-Discord adapter.
 *
 * This is the point of `extensions/shared/chat/`: a Signal or Telegram client
 * implements `ChatAdapter` and inherits streaming, echo suppression, prompt
 * lifecycle and answer mapping. The in-memory adapter below is that proof — if
 * it works here, the platform-specific code is only transport.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createChatBridge, initialChatRuntime, type ChatRuntimeState } from "../../../extensions/shared/chat/chat-bridge.ts";
import type { ChatAdapter, ChatTarget } from "../../../extensions/shared/chat/chat-types.ts";
import { DEFAULT_CAPABILITIES } from "../../../extensions/shared/chat/chat-types.ts";
import type { DiscordUserState } from "../../../extensions/shared/chat/chat-state.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";

const log = createLogger("chat-bridge-test");

/** What the Discord runtime actually holds: the engine's state plus the platform's persisted
 *  bookkeeping (`threadId` lives in the store, not in the engine's contract). */
type RuntimeState = ChatRuntimeState & Pick<DiscordUserState, "threadId">;

interface Sent {
  target: ChatTarget;
  text: string;
  id: string;
}

function memoryAdapter(overrides: Partial<typeof DEFAULT_CAPABILITIES> = {}) {
  const sent: Sent[] = [];
  const edits: Array<{ id: string; text: string }> = [];
  const typing: boolean[] = [];
  let nextId = 1;
  const adapter: ChatAdapter = {
    platform: "memory",
    capabilities: { ...DEFAULT_CAPABILITIES, ...overrides },
    log,
    async sendText(target, text) {
      const id = `m${nextId++}`;
      sent.push({ target, text, id });
      return id;
    },
    async editText(_target, messageId, text) {
      edits.push({ id: messageId, text });
      return true;
    },
    async setTyping(_target, active) {
      typing.push(active);
    },
  };
  return { adapter, sent, edits, typing };
}

function setup(overrides: Partial<typeof DEFAULT_CAPABILITIES> = {}) {
  const mem = memoryAdapter(overrides);
  const states = new Map<string, ChatRuntimeState>();
  const state = initialChatRuntime("s1", { channelId: "chan" });
  states.set("user1", state);
  const sessionPayloads: Array<Record<string, unknown>> = [];
  const bridge = createChatBridge({
    adapter: mem.adapter,
    users: () => states.entries(),
    sendToSession: (sessionId, payload) => {
      sessionPayloads.push({ sessionId, ...payload });
      return true;
    },
    streamEditIntervalMs: 0,
  });
  return { ...mem, bridge, state, sessionPayloads, states };
}

describe("chat engine with a non-Discord adapter", () => {
  it("starts typing when a turn begins", () => {
    const { bridge, typing } = setup();
    bridge.onPiEvent("s1", { type: "agent_start" });
    assert.deepEqual(typing, [true]);
  });

  it("streams a turn into ONE live message", async () => {
    const { bridge, sent } = setup();
    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hel" } });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.length, 1, "only the live message is posted while streaming");
  });

  it("finalises the live message with the full text and clears the stream id", async () => {
    const { bridge, edits, state } = setup();
    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello" } });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(edits.at(-1)?.text, "**PI:** Hello");
    assert.equal(state.render.streamMessageId, null);
  });

  it("publishes a long reply without losing its beginning", async () => {
    const { bridge, sent, edits, state } = setup({ maxMessageLength: 120 });
    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "START " } });
    bridge.onPiEvent("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: `${"z".repeat(400)} END` },
    });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const finalText = edits.at(-1)?.text ?? "";
    const tail = sent.slice(1).map((entry) => entry.text).join("");
    assert.ok(finalText.startsWith("**PI:** START"), `beginning kept, got: ${finalText.slice(0, 24)}`);
    assert.ok(`${finalText}${tail}`.includes("END"), "end kept");
    assert.ok(sent.every((entry) => entry.text.length <= 120), "chunks respect the adapter limit");
  });

  it("suppresses the echo of a forwarded prompt per watcher", async () => {
    const { bridge, state, sent } = setup();
    bridge.expectEcho(state, "s1", "run the tests");
    bridge.onPiEvent("s1", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "run the tests" }] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.filter((entry) => entry.text.includes("USER:")).length, 0);
  });

  it("shows prompts, answers them with the confirmed flag, and expires them", () => {
    const { bridge, state, sessionPayloads } = setup();
    const prompt = bridge.askUser("s1", { id: "q1", method: "confirm", title: "Run rm -rf?" }, state);
    assert.ok(prompt);
    assert.equal(state.pendingPrompt?.id, "q1");

    const replies: string[] = [];
    assert.equal(bridge.handleInbound(state, "yes", (text) => replies.push(text)), "answered");
    assert.deepEqual(sessionPayloads.at(-1), {
      sessionId: "s1", type: "extension_ui_response", id: "q1", confirmed: true,
    });
    assert.equal(state.pendingPrompt, null);
    assert.deepEqual(replies, ["Answer sent."]);
  });

  it("clears a prompt dismissed in another surface", () => {
    const { bridge, state } = setup();
    bridge.askUser("s1", { id: "q2", method: "select", options: ["A", "B"], title: "Pick" }, state);
    assert.ok(state.pendingPrompt);
    bridge.onUiEvent("s1", { type: "ui-dismiss", id: "q2" });
    assert.equal(state.pendingPrompt, null, "a prompt answered in the TUI must not linger");
  });

  it("reports a non-answer instead of consuming the message", () => {
    const { bridge, state } = setup();
    bridge.askUser("s1", { id: "q3", method: "confirm", title: "Approve?" }, state);
    assert.equal(bridge.handleInbound(state, "deploy the other branch", () => {}), "not-an-answer");
    assert.equal(state.pendingPrompt?.id, "q3", "prompt stays answerable");
  });

  it("adapts to a client with no edit or typing support", async () => {
    const { bridge, sent, edits, typing, state } = setup({ supportsEdit: false, supportsTyping: false, maxMessageLength: 60 });
    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(200) } });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(edits.length, 0, "no edits without support");
    assert.deepEqual(typing, [], "no typing without support");
    assert.ok(sent.length >= 4, "published in chunks instead");
    assert.ok(sent.every((entry) => entry.text.length <= 60));
    assert.equal(state.render.streamMessageId, null);
  });
});

describe("chat engine regressions found in review (R2)", () => {
  it("a prompt-end for one session leaves another user's prompt alone", () => {
    const mem = memoryAdapter();
    const states = new Map<string, ChatRuntimeState>();
    const a = initialChatRuntime("s1", { channelId: "c1" });
    const b = initialChatRuntime("s2", { channelId: "c2" });
    states.set("u1", a);
    states.set("u2", b);
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true,
    });
    bridge.askUser("s1", { id: "q1", method: "confirm", title: "A?" }, a);
    bridge.askUser("s2", { id: "q2", method: "confirm", title: "B?" }, b);

    bridge.onUiEvent("s1", { type: "ui_prompt_end" });
    assert.equal(a.pendingPrompt, null, "the ended session's prompt is cleared");
    assert.equal(b.pendingPrompt?.id, "q2", "the other session's prompt survives");
  });

  it("drops a stream edit that lands after the final reply was published", async () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("s1", { channelId: "c" });
    const states = new Map([["u", state]]);
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true, streamEditIntervalMs: 0,
    });
    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first" } });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const finalEdit = mem.edits.at(-1)?.text;
    assert.equal(finalEdit, "**PI:** first");
    // a stale delta arriving after the turn must not edit the finished message
    const generation = state.renderGeneration;
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(state.renderGeneration, generation, "no new generation without a new turn");
  });
});

describe("multiple sessions per user (Qodo 721fc807 / 1eec9a4d)", () => {
  function twoSessions() {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "thread-a", threadId: "thread-a" });
    state.targets = { a: { channelId: "thread-a", threadId: "thread-a" }, b: { channelId: "thread-b", threadId: "thread-b" } };
    const states = new Map([["u", state]]);
    const sent: Array<{ channelId: string; text: string }> = [];
    const adapter = { ...mem.adapter, async sendText(target: ChatTarget, text: string) { sent.push({ channelId: target.channelId, text }); return "m"; } };
    const payloads: Array<Record<string, unknown>> = [];
    const bridge = createChatBridge({
      adapter, users: () => states.entries(), sendToSession: (id, payload) => { payloads.push({ sessionId: id, ...payload }); return true; },
    });
    return { bridge, state, sent, payloads, states, mem };
  }

  it("posts a session's output into ITS thread even while another is watched", async () => {
    const { bridge, sent } = twoSessions();
    bridge.onPiEvent("b", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "from thread b" }] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.at(-1)?.channelId, "thread-b", "reply follows the session, not the watch");
  });

  it("keeps one pending prompt per session", () => {
    const { bridge, state, payloads } = twoSessions();
    bridge.askUser("a", { id: "qa", method: "confirm", title: "A?" }, state);
    bridge.askUser("b", { id: "qb", method: "confirm", title: "B?" }, state);
    assert.deepEqual(Object.keys(state.pendingPrompts ?? {}).sort(), ["a", "b"]);

    // cancelling for session a must not touch b's prompt
    bridge.answer(state, "/cancel", () => {}, "a");
    assert.equal(state.pendingPrompts?.b?.id, "qb");
    assert.equal(state.pendingPrompts?.a, undefined);
    assert.deepEqual(payloads.at(-1), { sessionId: "a", type: "extension_ui_response", id: "qa", cancelled: true });
  });

  it("expires a prompt without clearing the other session's", () => {
    const { bridge, state } = twoSessions();
    const stale = { id: "old", sessionId: "b", method: "confirm" as const, options: ["Yes", "No"], createdAt: Date.now() - 11 * 60 * 1000 };
    state.pendingPrompts = { b: stale };
    state.pendingPrompt = stale;
    bridge.askUser("a", { id: "fresh", method: "confirm", title: "A?" }, state);
    assert.equal(bridge.handleInbound(state, "yes", () => {}, "b"), "expired");
    assert.equal(state.pendingPrompts?.b, undefined);
    assert.equal(state.pendingPrompts?.a?.id, "fresh", "the other session keeps its question");
  });
});

describe("concurrent sessions do not merge streams (Qodo be90d322)", () => {
  it("keeps a separate streaming buffer and message per session", async () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "thread-a", threadId: "thread-a" });
    state.targets = { a: { channelId: "thread-a", threadId: "thread-a" }, b: { channelId: "thread-b", threadId: "thread-b" } };
    const sent: Array<{ channelId: string; text: string }> = [];
    const edits: Array<{ id: string; text: string }> = [];
    const adapter = {
      ...mem.adapter,
      async sendText(target: ChatTarget, text: string) { sent.push({ channelId: target.channelId, text }); return `m-${target.channelId}`; },
      async editText(_t: ChatTarget, id: string, text: string) { edits.push({ id, text }); return true; },
    };
    const bridge = createChatBridge({ adapter, users: () => new Map([["u", state]]).entries(), sendToSession: () => true, streamEditIntervalMs: 0 });

    // interleaved deltas from two sessions
    bridge.onPiEvent("a", { type: "agent_start" });
    bridge.onPiEvent("b", { type: "agent_start" });
    bridge.onPiEvent("a", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "AAA" } });
    bridge.onPiEvent("b", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "BBB" } });
    bridge.onPiEvent("a", { type: "message_end", message: { role: "assistant" } });
    bridge.onPiEvent("b", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const finalA = edits.find((edit) => edit.id === "m-thread-a")?.text;
    const finalB = edits.find((edit) => edit.id === "m-thread-b")?.text;
    assert.equal(finalA, "**PI:** AAA", "session a keeps only its own text");
    assert.equal(finalB, "**PI:** BBB", "session b keeps only its own text");
    assert.ok(sent.some((entry) => entry.channelId === "thread-a"));
    assert.ok(sent.some((entry) => entry.channelId === "thread-b"));
  });
});

describe("review regressions: echo queue and cross-thread answers", () => {
  it("keeps every forwarded prompt in the echo queue, including identical text", async () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("s1", { channelId: "c" });
    const sent: string[] = [];
    const adapter = { ...mem.adapter, async sendText(_t: ChatTarget, text: string) { sent.push(text); return "m"; } };
    const bridge = createChatBridge({ adapter, users: () => new Map([["u", state]]).entries(), sendToSession: () => true });

    // two prompts before either echo arrives, with the SAME text
    bridge.expectEcho(state, "s1", "status");
    bridge.expectEcho(state, "s1", "status");
    assert.equal(state.streams?.s1.pendingEchoes?.length, 2, "both markers are queued");

    bridge.onPiEvent("s1", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "status" }] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.filter((entry) => entry.includes("USER:")).length, 0, "first echo suppressed");
    assert.equal(state.streams?.s1.pendingEchoes?.length, 1, "one marker consumed");

    bridge.onPiEvent("s1", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "status" }] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.filter((entry) => entry.includes("USER:")).length, 0, "second echo suppressed too");
    assert.equal(state.streams?.s1.pendingEchoes?.length, 0);
  });

  it("answers the prompt of the session the message names", () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "ta", threadId: "ta" });
    state.targets = { a: { channelId: "ta", threadId: "ta" }, b: { channelId: "tb", threadId: "tb" } };
    const payloads: Array<Record<string, unknown>> = [];
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => new Map([["u", state]]).entries(),
      sendToSession: (id, payload) => { payloads.push({ sessionId: id, ...payload }); return true; },
    });
    bridge.askUser("a", { id: "qa", method: "confirm", title: "A?" }, state);
    bridge.askUser("b", { id: "qb", method: "confirm", title: "B?" }, state);

    // a reply in thread A must answer A and leave B waiting
    assert.equal(bridge.handleInbound(state, "yes", () => {}, "a"), "answered");
    assert.deepEqual(payloads.at(-1), { sessionId: "a", type: "extension_ui_response", id: "qa", confirmed: true });
    assert.equal(state.pendingPrompts?.b?.id, "qb", "session B still waiting");

    // and the reverse: a reply in thread B answers B, not A
    assert.equal(bridge.handleInbound(state, "no", () => {}, "b"), "answered");
    assert.deepEqual(payloads.at(-1), { sessionId: "b", type: "extension_ui_response", id: "qb", confirmed: false });
  });

  it("a DM (no session) still reaches the one pending prompt", () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "dm" });
    const payloads: Array<Record<string, unknown>> = [];
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => new Map([["u", state]]).entries(),
      sendToSession: (id, payload) => { payloads.push({ sessionId: id, ...payload }); return true; },
    });
    // The question belongs to the watched session (a target always exists there);
    // the user then answers from the DM, which carries no thread/session id.
    bridge.askUser("a", { id: "q-a", method: "confirm", title: "Proceed?" }, state);
    assert.equal(bridge.handleInbound(state, "yes", () => {}), "answered");
    assert.deepEqual(payloads.at(-1), { sessionId: "a", type: "extension_ui_response", id: "q-a", confirmed: true });
  });
});

describe("DM disambiguation with several waiting prompts (Qodo 4e656bb3)", () => {
  function twoWaiting() {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "dm" });
    state.targets = { a: { channelId: "dm" }, b: { channelId: "dm" } };
    const payloads: Array<Record<string, unknown>> = [];
    const replies: string[] = [];
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => new Map([["u", state]]).entries(),
      sendToSession: (id, payload) => { payloads.push({ sessionId: id, ...payload }); return true; },
    });
    // A asks first, B asks later; the user answers from a DM (no session id).
    bridge.askUser("a", { id: "qa", method: "confirm", title: "A?" }, state);
    state.pendingPrompts!.a.createdAt = Date.now() - 5000;
    bridge.askUser("b", { id: "qb", method: "confirm", title: "B?" }, state);
    return { bridge, state, payloads, replies };
  }

  it("answers the MOST RECENT question when a DM has several waiting", () => {
    const { bridge, state, payloads, replies } = twoWaiting();
    assert.equal(bridge.handleInbound(state, "yes", (text) => replies.push(text)), "answered");
    assert.deepEqual(payloads.at(-1), { sessionId: "b", type: "extension_ui_response", id: "qb", confirmed: true });
    assert.equal(state.pendingPrompts?.a?.id, "qa", "the older question is untouched");
  });

  it("names the session it answered when several are waiting", () => {
    const { bridge, state, replies } = twoWaiting();
    bridge.handleInbound(state, "yes", (text) => replies.push(text));
    assert.match(replies.at(-1) ?? "", /session: b/);
  });

  it("stays quiet when only one session is waiting", () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("a", { channelId: "dm" });
    const replies: string[] = [];
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => new Map([["u", state]]).entries(), sendToSession: () => true,
    });
    bridge.askUser("a", { id: "qa", method: "confirm", title: "A?" }, state);
    bridge.handleInbound(state, "yes", (text) => replies.push(text));
    assert.equal(replies.at(-1), "Answer sent.");
  });
});

describe("question delivery is owned by the host", () => {
  // The hook was declared and then ignored, so Discord users got question text
  // with nothing to tap and had to type numbers. This fails if the engine ever
  // bypasses the host again.
  it("renders questions through the host instead of plain text", async () => {
    const mem = memoryAdapter();
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    const rendered: Array<{ target: ChatTarget; promptId: string; body: string }> = [];
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
      renderPrompt: (target, prompt, body) => {
        rendered.push({ target, promptId: prompt.id, body });
      },
    });

    const prompt = bridge.askUser("s1", {
      id: "ask-1",
      method: "select",
      title: "Pick one",
      options: ["alpha", "beta"],
    }, state);

    await new Promise((resolve) => setTimeout(resolve, 10)); // delivery is async
    assert.ok(prompt);
    assert.equal(rendered.length, 1, "the host must receive the question");
    assert.equal(rendered[0].promptId, "ask-1");
    assert.equal(rendered[0].target.channelId, "chan");
    assert.match(rendered[0].body, /alpha/);
    assert.equal(mem.sent.length, 0, "no plain-text fallback once the host renders");
  });

  it("falls back to the adapter when the host has no renderer", () => {
    const { bridge, state, sent } = setup();
    bridge.askUser("s1", { id: "ask-2", method: "confirm", title: "Sure?" }, state);
    assert.equal(sent.length, 1, "a host without controls still gets the question");
  });

  it("preserves >500-char multi-line dangerous-command prompts verbatim without truncation (#1601)", async () => {
    const mem = memoryAdapter();
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    const rendered: Array<{ body: string }> = [];
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
      renderPrompt: (_target, _prompt, body) => {
        rendered.push({ body });
      },
    });

    const longCmd = `sudo rm -rf /srv/releases/${"archive-".repeat(80)}tail`;
    const fullTitle = [
      "pi-config (#1601)",
      "⚠️ Dangerous statement (of the full command):",
      "",
      "```sh",
      longCmd,
      "```",
      "",
      "What each answer grants:",
      "  • run once — this command, now, nothing else",
      "",
      "Allow?",
    ].join("\n");
    assert.ok(fullTitle.length > 700);

    bridge.askUser("s1", {
      id: "ask-long",
      method: "select",
      title: fullTitle,
      options: ["Yes — run once", "No"],
    }, state);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].body.split("\n")[0], "**pi-config (#1601)**");
    assert.ok(rendered[0].body.includes(longCmd), "full command over 500 chars must not be truncated");
    assert.ok(rendered[0].body.includes("What each answer grants:"), "trailing explanation must remain intact");
  });

  it("chunks oversized fallback prompts to adapter maxMessageLength when host has no renderer (#1601)", async () => {
    const mem = memoryAdapter({ maxMessageLength: 200 });
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
    });

    const longCmd = `rm -rf /tmp/${"subdir/".repeat(45)}target`;
    bridge.askUser("s1", {
      id: "ask-chunked",
      method: "confirm",
      title: `pi-config (#7)\n\n\`\`\`sh\n${longCmd}\n\`\`\``,
    }, state);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(mem.sent.length >= 2, `expected multi-chunk delivery, got ${mem.sent.length}`);
    assert.ok(mem.sent.every((m) => m.text.length <= 200), "every chunk must respect adapter maxMessageLength");
    const combined = mem.sent.map((m) => m.text).join("\n");
    assert.ok(combined.includes("target"), "end of long command must survive chunked delivery");
  });

  it("aborts remaining fallback chunks and clears the pending prompt when adapter.sendText returns null (#1601)", async () => {
    const sent: string[] = [];
    const adapter: ChatAdapter = {
      platform: "flaky",
      capabilities: { ...DEFAULT_CAPABILITIES, maxMessageLength: 180 },
      log,
      async sendText(_target, text) {
        sent.push(text);
        return null; // simulate failed delivery of the command-bearing chunk
      },
      async editText() {
        return false;
      },
    };
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    const bridge = createChatBridge({
      adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
    });

    const longCmd = `rm -rf /srv/${"dir/".repeat(60)}tail`;
    bridge.askUser("s1", {
      id: "ask-fail-chunk",
      method: "select",
      title: `pi-config (#8)\n\n\`\`\`sh\n${longCmd}\n\`\`\``,
      options: ["Yes — run once", "No"],
    }, state);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, 1, "must stop after the first failed chunk instead of posting answer options");
    assert.deepEqual(state.pendingPrompts, {}, "failed delivery must clear the pending prompt");
  });
});

describe("failed question delivery", () => {
  it("clears the prompt instead of leaving the agent waiting on a message nobody saw", async () => {
    const mem = memoryAdapter();
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
      renderPrompt: async () => {
        throw new Error("discord is down");
      },
    });
    bridge.askUser("s1", { id: "ask-3", method: "confirm", title: "Ship it?" }, state);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(state.pendingPrompts, {}, "the pending prompt is dropped");
    assert.equal(mem.sent.length, 0, "and nothing was posted as plain text either");
  });
});

describe("late delivery failure", () => {
  it("does not erase a newer question for the same session", async () => {
    const mem = memoryAdapter();
    const states = new Map<string, ChatRuntimeState>();
    const state = initialChatRuntime("s1", { channelId: "chan" });
    states.set("user1", state);
    let rejectFirst: (error: Error) => void = () => { throw new Error("renderPrompt was never called"); };
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 0,
      renderPrompt: (_target, prompt) => {
        if (prompt.id !== "slow") return;
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      },
    });

    bridge.askUser("s1", { id: "slow", method: "confirm", title: "first?" }, state);
    bridge.askUser("s1", { id: "fast", method: "confirm", title: "second?" }, state);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(state.pendingPrompts?.["s1"]?.id, "fast", "the newer question is waiting");

    rejectFirst?.(new Error("delivery failed later"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(state.pendingPrompts?.["s1"]?.id, "fast", "a late failure must not delete the newer question");
  });
});

/**
 * Answering a prompt delivered from ANOTHER session is not a session switch.
 *
 * The thread is a delivery address: whatever the user was watching before the answer — nothing, or
 * session A — is what they are watching after it. These assert the two states that must not move.
 */
describe("answering a cross-session prompt keeps the user's watch", () => {
  function setupTwoSessions() {
    const mem = memoryAdapter();
    const state: RuntimeState = { ...initialChatRuntime("A", { channelId: "thread-a" }), threadId: "thread-a" };
    state.target = { channelId: "thread-a", threadId: "thread-a" };
    state.targets = { A: { channelId: "thread-a", threadId: "thread-a" }, B: { channelId: "thread-b", threadId: "thread-b" } };
    const states = new Map([["user", state]]);
    const payloads: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => states.entries(),
      sendToSession: (sessionId, payload) => { payloads.push({ sessionId, payload }); return true; },
    });
    return { bridge, state, payloads };
  }

  it("answers the asking session", () => {
    const { bridge, state, payloads } = setupTwoSessions();
    bridge.askUser("B", { id: "qB", method: "confirm", title: "Deploy?" }, state);
    const before = { watched: state.watchedSessionId, thread: state.threadId, target: state.target };

    assert.equal(bridge.answer(state, "yes", () => {}, "B"), true);

    assert.equal(payloads.at(-1)?.sessionId, "B", "the answer reaches the session that asked");
  });

  it("leaves the watched session and thread untouched", () => {
    const { bridge, state } = setupTwoSessions();
    bridge.askUser("B", { id: "qB2", method: "confirm", title: "Deploy?" }, state);
    const before = { watched: state.watchedSessionId, thread: state.threadId, target: state.target };

    assert.equal(bridge.answer(state, "yes", () => {}, "B"), true);

    assert.equal(state.watchedSessionId, before.watched, "still watching A");
    assert.equal(state.threadId, before.thread, "still in A's thread");
    assert.deepEqual(state.target, before.target, "output still goes to A");
  });

  it("does not invent a watch for a user who had none", () => {
    const mem = memoryAdapter();
    const state: RuntimeState = { ...initialChatRuntime(null, null), threadId: null };
    // This is what ensureSessionTarget creates for a never-watched session: a DELIVERY TARGET for
    // B, with no watch, no current thread — a target is an address, not a subscription.
    state.targets = { B: { channelId: "thread-b", threadId: "thread-b" } };
    const states = new Map([["user", state]]);
    const bridge = createChatBridge({
      adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true,
    });
    bridge.askUser("B", { id: "qB", method: "input", title: "Name?" }, state);
    assert.equal(bridge.handleInbound(state, "meni", () => {}, "B"), "answered");
    assert.equal(state.watchedSessionId, null, "answering does not subscribe the user to B");
    assert.equal(state.threadId ?? null, null, "and does not make B's thread the current one");
  });
});

describe("a prompt-only target is not a subscription", () => {
  function setup() {
    const mem = memoryAdapter();
    const state: RuntimeState = { ...initialChatRuntime("A", { channelId: "thread-a" }), threadId: "thread-a" };
    state.target = { channelId: "thread-a", threadId: "thread-a" };
    state.targets = { A: { channelId: "thread-a", threadId: "thread-a" } };
    state.promptOnlyTargets = {};
    const states = new Map([["user", state]]);
    const bridge = createChatBridge({ adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true });
    return { bridge, state, mem };
  }

  it("does not stream a session that only received a question target", async () => {
    // The leak: a session that asked a question got a target, and its whole output streamed.
    const { bridge, state, mem } = setup();
    state.targets!.B = { channelId: "thread-b", threadId: "thread-b" };
    state.promptOnlyTargets = { B: true };

    bridge.onPiEvent("B", { type: "agent_start" });
    bridge.onPiEvent("B", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "leaked" } });
    bridge.onPiEvent("B", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(mem.sent.filter((m) => m.target.channelId === "thread-b").length, 0, "nothing from B reaches its thread");
  });

  it("still streams the session the user watches", async () => {
    const { bridge, mem } = setup();
    bridge.onPiEvent("A", { type: "agent_start" });
    bridge.onPiEvent("A", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } });
    bridge.onPiEvent("A", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.ok(mem.sent.length > 0, "the watched session still streams");
  });

  it("streams a prompt-only session once the user actually selects it", async () => {
    // Watching is the explicit opt-in that overrides the prompt-only marker.
    const { bridge, state, mem } = setup();
    state.targets!.B = { channelId: "thread-b", threadId: "thread-b" };
    state.promptOnlyTargets = { B: true };
    state.watchedSessionId = "B";
    state.target = state.targets!.B;
    bridge.onPiEvent("B", { type: "agent_start" });
    bridge.onPiEvent("B", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "watched" } });
    bridge.onPiEvent("B", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.ok(mem.sent.some((m) => m.target.channelId === "thread-b"), "a watched session streams");
  });
});

describe("disconnect silences output, not questions", () => {
  it("streams nothing for a muted user", async () => {
    const mem = memoryAdapter();
    const state = initialChatRuntime("A", { channelId: "c" });
    state.target = { channelId: "c", threadId: null };
    state.targets = { A: { channelId: "c", threadId: null } };
    state.deliveryMuted = true;
    const states = new Map([["u", state]]);
    const bridge = createChatBridge({ adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true });

    bridge.onPiEvent("A", { type: "agent_start" });
    bridge.onPiEvent("A", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hidden" } });
    bridge.onPiEvent("A", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(mem.sent.length, 0, "a disconnected user gets no output");
  });

  it("still forwards a question while muted", () => {
    // The point of the feature: no session watched must not mean no notification.
    const mem = memoryAdapter();
    const state: RuntimeState = { ...initialChatRuntime(null, null), threadId: null };
    state.deliveryMuted = true;
    state.targets = { B: { channelId: "dm", threadId: null } };
    const states = new Map([["u", state]]);
    const bridge = createChatBridge({ adapter: mem.adapter, users: () => states.entries(), sendToSession: () => true });

    const prompt = bridge.askUser("B", { id: "q1", method: "input", title: "Anyone?" }, state);
    assert.equal(prompt?.sessionId, "B", "the question is delivered even though output is muted");
  });
});

describe("adapter publishFinalText hook", () => {
  it("skips inline chunked sendText when adapter.publishFinalText returns true", async () => {
    const mem = memoryAdapter({ supportsEdit: false });
    const published: Array<{ text: string; label: string }> = [];
    mem.adapter.publishFinalText = async (_target, text, opts) => {
      published.push({ text, label: opts.label });
      return true;
    };
    const state = initialChatRuntime("s1", { channelId: "chan" });
    const states = new Map([["u", state]]);
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 60_000,
    });

    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "long payload" } });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.deepEqual(published, [{ text: "long payload", label: "PI" }]);
    assert.equal(mem.sent.length, 0);
  });

  it("falls back to inline chunked sendText when adapter.publishFinalText returns false", async () => {
    const mem = memoryAdapter({ supportsEdit: false });
    mem.adapter.publishFinalText = async () => false;
    const state = initialChatRuntime("s1", { channelId: "chan" });
    const states = new Map([["u", state]]);
    const bridge = createChatBridge({
      adapter: mem.adapter,
      users: () => states.entries(),
      sendToSession: () => true,
      streamEditIntervalMs: 60_000,
    });

    bridge.onPiEvent("s1", { type: "agent_start" });
    bridge.onPiEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "short reply" } });
    bridge.onPiEvent("s1", { type: "message_end", message: { role: "assistant" } });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(mem.sent.length, 1);
    assert.equal(mem.sent[0]?.text, "**PI:** short reply");
  });

  it("never falls back to adapter.sendText for tool_execution_end when sendToolResult is unset", async () => {
    const { bridge, sent } = setup();
    bridge.onPiEvent("s1", {
      type: "tool_execution_end",
      toolCallId: "tc-no-fallback",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "verbose stdout" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(sent.length, 0);
  });

  it("never falls back to adapter.sendText for thinking_delta when sendThinking is unset", async () => {
    const { bridge, sent } = setup();
    bridge.onPiEvent("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "private thought" },
    });
    bridge.onPiEvent("s1", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(sent.length, 0);
  });
});
