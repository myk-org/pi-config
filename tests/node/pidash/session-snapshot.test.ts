/**
 * Canonical server-side SessionViewState reducer, bounded trimming,
 * single-frame session_snapshot emission, and useMessageHandler hydration (#1398).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { useMessageHandler } from "../../../extensions/pidash/pidash-ui/src/hooks/useMessageHandler.ts";
import type { ChatMessage, SessionInfo, TokenUsage } from "../../../extensions/pidash/pidash-ui/src/types.ts";
import {
  applyEventToViewState,
  buildSessionSnapshot,
  createAsyncAgentRegistry,
  createPidashSessionState,
  isLoopbackAddress,
  resetSessionViewState,
} from "../../../scripts/pidash-session-state.ts";
import {
  ASYNC_AGENT_TEXT_MAX,
} from "../../../extensions/shared/pidash-transcript-reducer.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";

const mounted: Root[] = [];
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
});

const notifications = {
  permission: "denied" as NotificationPermission,
  supported: false,
  preferences: {
    turnComplete: false,
    agentComplete: false,
    testResults: false,
    sessionError: false,
    toolComplete: false,
    inputNeeded: false,
  },
  notify: () => {},
} as any;

function makeClient(overrides: Record<string, unknown> = {}) {
  const state = createPidashSessionState(() => {});
  const socket = { send: () => {} };
  const client = state.register(socket, {
    type: "register",
    pid: 101,
    sessionId: "101:/repo",
    cwd: "/repo",
    model: "claude-opus-4-6",
    activity: "idle",
    activitySequence: 1,
    streaming: false,
    ...overrides,
  });
  client.replaying = false;
  return { state, socket, client };
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: "101:/repo",
    pid: 101,
    cwd: "/repo",
    branch: "main",
    model: "claude-opus-4-6",
    startedAt: "now",
    lastActivity: 0,
    active: true,
    ...overrides,
  };
}

async function mountHandler(session: SessionInfo = makeSession()) {
  const { container } = installReactDomShim();
  let emit: (ev: any) => void = () => {};
  let resetHandlerState: (nextSessionId?: string | null) => void = () => {};
  let setLastUserText: (text: string) => void = () => {};
  let addMsg: (role: ChatMessage["role"], text: string, className?: string, meta?: ChatMessage["meta"]) => string = () => "";
  let latest: {
    messages: ChatMessage[];
    model: string;
    tokens: TokenUsage | null;
    streaming: boolean;
    queuedCount: number;
    streamingBehavior: string | null;
    availableCommands: Array<{ name: string; description: string }>;
  } = {
    messages: [],
    model: "",
    tokens: null,
    streaming: false,
    queuedCount: 0,
    streamingBehavior: null,
    availableCommands: [],
  };
  let renderCount = 0;

  function Probe() {
    renderCount++;
    const state = useMessageHandler(
      (handler) => { emit = handler as any; return () => {}; },
      session,
      notifications,
      () => {},
    );
    resetHandlerState = state.resetHandlerState;
    setLastUserText = state.setLastUserText;
    addMsg = state.addMsg;
    latest = {
      messages: state.messages,
      model: state.model,
      tokens: state.tokens,
      streaming: state.streaming,
      queuedCount: state.queuedCount,
      streamingBehavior: state.streamingBehavior,
      availableCommands: state.availableCommands,
    };
    return null;
  }

  const root = createRoot(container);
  mounted.push(root);
  await act(async () => root.render(createElement(Probe)));
  return {
    emit: (ev: any) => emit(ev),
    resetHandlerState: (nextSessionId?: string | null) => resetHandlerState(nextSessionId),
    setLastUserText: (text: string) => setLastUserText(text),
    addMsg: (role: ChatMessage["role"], text: string, className?: string, meta?: ChatMessage["meta"]) => addMsg(role, text, className, meta),
    state: () => latest,
    renders: () => renderCount,
  };
}

describe("SessionViewState server snapshot (#1398)", () => {
  it("folds full conversation history, tool metadata, commands, and status into one snapshot", () => {
    const { client } = makeClient();

    const events = [
      { type: "replay_start" },
      { type: "message_start", message: { role: "user", content: [{ type: "text", text: "Run tests" }] }, timestamp: 1000 },
      { type: "message_start", message: { role: "assistant" }, timestamp: 1001 },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Checking " }, timestamp: 1002 },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "suite" }, timestamp: 1003 },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Running " }, timestamp: 1004 },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "tests now." }, timestamp: 1005 },
      { type: "tool_execution_start", toolName: "subagent", toolCallId: "tc-sub", args: { agent: "test-runner", task: "Run pytest" }, timestamp: 1006 },
      {
        type: "tool_execution_end",
        toolName: "subagent",
        toolCallId: "tc-sub",
        isError: false,
        timestamp: 1010,
        result: {
          content: [{ type: "text", text: "all green" }],
          details: { results: [{ model: "sonnet", usage: { input: 100, output: 50, turns: 2, cacheRead: 10, contextTokens: 150, cost: 0.01 } }] },
        },
      },
      { type: "message_end", message: { role: "assistant", model: "gemini-4-neon", usage: { input: 300, output: 120 } }, timestamp: 1011 },
      { type: "message_start", message: { role: "custom", display: true, content: "Summary ready" }, timestamp: 1012 },
      { type: "coms_peer_event", content: "Peer ping", timestamp: 1013 },
      { type: "notification", message: "Heads up", timestamp: 1014 },
      { type: "commands-list", commands: [{ name: "status", description: "Show status" }] },
      { type: "replay_end" },
    ];
    for (const ev of events) applyEventToViewState(client, ev);

    const snap = JSON.parse(JSON.stringify(buildSessionSnapshot(client)));
    assert.equal(snap.type, "session_snapshot");
    assert.equal(snap.model, "gemini-4-neon");
    assert.deepEqual(snap.tokens, { input: 300, output: 120 });
    assert.deepEqual(snap.availableCommands, [{ name: "status", description: "Show status" }]);
    assert.deepEqual(
      snap.messages.map((m: ChatMessage) => [m.role, m.text, m.className ?? null]),
      [
        ["user", "Run tests", null],
        ["thinking", "Checking suite", null],
        ["assistant", "Running tests now.", null],
        ["subagent (test-runner)", 'Run pytest\n\n{\n  "agent": "test-runner"\n}', "tool-call"],
        ["subagent (test-runner)", "✓ all green", "tool-result"],
        ["system", "Summary ready", null],
        ["system", "Peer ping", null],
        ["system", "⚠️ Heads up", null],
      ],
    );
    assert.equal(snap.messages[4].meta.callId, "tc-sub");
    assert.equal(snap.messages[4].meta.turns, 2);
    assert.equal(snap.messages[4].meta.cost, 0.01);
  });

  it("trims bounded history at message boundaries without orphaned deltas or evicting active streams", () => {
    const { client } = makeClient();

    // Push 5 committed turns (10 messages), then start a live assistant + tool stream under maxMessages=4
    for (let i = 0; i < 5; i++) {
      applyEventToViewState(client, { type: "message_start", message: { role: "user", content: `prompt-${i}` } }, 4);
      applyEventToViewState(client, { type: "tool_execution_start", toolName: "bash", toolCallId: `c-${i}`, args: { command: `echo ${i}` } }, 4);
      applyEventToViewState(client, { type: "tool_execution_end", toolName: "bash", toolCallId: `c-${i}`, result: { content: [{ type: "text", text: `out-${i}` }] }, isError: false }, 4);
    }

    // Now start an active in-flight thinking + assistant + async agent stream
    applyEventToViewState(client, { type: "agent_start" }, 4);
    applyEventToViewState(client, { type: "message_start", message: { role: "assistant" } }, 4);
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "deep " } }, 4);
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thought" } }, 4);
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial " } }, 4);
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "reply" } }, 4);
    applyEventToViewState(client, { type: "async_agent_start", id: "job-1", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }, 4);
    applyEventToViewState(client, { type: "async_agent_event", id: "job-1", sessionId: client.session.sessionId, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } } }, 4);

    // Push extra committed system notifications that force trimming
    for (let i = 0; i < 4; i++) {
      applyEventToViewState(client, { type: "notification", message: `note-${i}` }, 4);
    }

    const snap = buildSessionSnapshot(client);
    assert.ok(snap.messages.length <= 4, `expected <=4 messages, got ${snap.messages.length}`);
    // No orphaned tool-result at index 0
    assert.notEqual(snap.messages[0]?.className, "tool-result");
    // All active in-flight messages survived trimming intact
    assert.ok(snap.messages.some((m) => m.id === snap.live.think.id && m.text === "deep thought"));
    assert.ok(snap.messages.some((m) => m.id === snap.live.assist.id && m.text === "partial reply" && m.className === "streaming"));
    assert.ok(snap.live.asyncMsgs["job-1"]);
    assert.ok(snap.messages.some((m) => m.id === snap.live.asyncMsgs["job-1"].msgId && m.text.includes("working")));
  });

  it("resets cleanly on replay_start and session_switch without cross-session leakage", () => {
    const { client } = makeClient({ model: "model-a" });
    applyEventToViewState(client, { type: "agent_start" });
    applyEventToViewState(client, { type: "prompt-queued" });
    applyEventToViewState(client, { type: "streaming-behavior", behavior: "steer" });
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: "session A msg" } });
    applyEventToViewState(client, { type: "message_end", message: { role: "assistant", model: "model-a", usage: { input: 50, output: 20 } } });

    // Simulate session_switch reset
    client.session.model = "model-b";
    client.session.streaming = false;
    client.session.tokens = undefined;
    resetSessionViewState(client);

    let snap = buildSessionSnapshot(client);
    assert.deepEqual(snap.messages, []);
    assert.equal(snap.model, "model-b");
    assert.equal(snap.tokens, null);
    assert.equal(snap.streaming, false);
    assert.equal(snap.queuedCount, 0);
    assert.equal(snap.streamingBehavior, null);

    // Populate then replay_start clears again
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: "before replay" } });
    applyEventToViewState(client, { type: "replay_start" });
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: "after replay" } });
    applyEventToViewState(client, { type: "replay_end" });

    snap = buildSessionSnapshot(client);
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.messages[0].text, "after replay");
  });

  it("evicts tool-call and newly appended tool-result atomically at exact message-limit boundary", () => {
    const { client } = makeClient();
    // Fill maxMessages=2 with [tool-call(c1), user1]
    applyEventToViewState(client, { type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: { command: "ls" } }, 2);
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: "follow up" } }, 2);
    assert.equal(client.viewState.messages.length, 2);

    // Appending tool-result(c1) pushes past max=2; evicting tool-call(c1) must also evict its new result
    applyEventToViewState(
      client,
      { type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
      2,
    );

    const snap = buildSessionSnapshot(client);
    assert.equal(snap.messages.some((m) => m.className === "tool-result" && m.meta?.callId === "c1"), false);
    assert.equal(snap.messages.some((m) => m.className === "tool-call" && m.meta?.callId === "c1"), false);
    assert.deepEqual(snap.messages.map((m) => m.text), ["follow up"]);
  });

  it("keeps identical repeated user prompts separated by an assistant reply during replay without agent_end", () => {
    const { client } = makeClient();
    applyEventToViewState(client, { type: "replay_start" });
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: [{ type: "text", text: "continue" }] } });
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first reply" } });
    applyEventToViewState(client, { type: "message_end", message: { role: "assistant" } });
    applyEventToViewState(client, { type: "message_start", message: { role: "user", content: [{ type: "text", text: "continue" }] } });
    applyEventToViewState(client, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "second reply" } });
    applyEventToViewState(client, { type: "message_end", message: { role: "assistant" } });
    applyEventToViewState(client, { type: "replay_end" });

    const snap = buildSessionSnapshot(client);
    assert.deepEqual(
      snap.messages.map((m) => [m.role, m.text]),
      [
        ["user", "continue"],
        ["assistant", "first reply"],
        ["user", "continue"],
        ["assistant", "second reply"],
      ],
    );
  });

  it("enforces loopback validation, valid session registration, capacity limits, and bounded async text", () => {
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("192.168.1.25"), false);
    assert.equal(isLoopbackAddress("10.0.0.5"), false);
    assert.equal(isLoopbackAddress(undefined), false);

    const { state, client } = makeClient();
    const broadcasted: any[] = [];
    const registry = createAsyncAgentRegistry(state.sessions, (ev) => broadcasted.push(ev), { maxAgents: 2 });
    const ws1 = {};
    const ws2 = {};
    const ws3 = {};

    // Reject unknown sessionId
    assert.equal(registry.register(ws1, { id: "bad-sess", agent: "worker", sessionId: "unknown" }), null);
    assert.equal(registry.agents.size, 0);

    // Accept up to maxAgents=2 for a valid session
    assert.ok(registry.register(ws1, { id: "a1", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }));
    assert.ok(registry.register(ws2, { id: "a2", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }));
    assert.equal(registry.register(ws3, { id: "a3", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }), null);

    // Flood progress text well past ASYNC_AGENT_TEXT_MAX — both registry and snapshot card stay bounded
    const hugeChunk = "x".repeat(ASYNC_AGENT_TEXT_MAX);
    registry.event(ws1, { id: "a1", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: hugeChunk } } });
    registry.event(ws1, { id: "a1", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "TAIL-MARKER" } } });

    const info = registry.agents.get("a1");
    assert.ok(info);
    assert.ok(info.text.length <= ASYNC_AGENT_TEXT_MAX);
    assert.ok(info.text.endsWith("TAIL-MARKER"));

    const snap = buildSessionSnapshot(client);
    const card = snap.messages.find((m) => m.id === snap.live.asyncMsgs["a1"].msgId);
    assert.ok(card);
    assert.ok(snap.live.asyncMsgs["a1"].text.length <= ASYNC_AGENT_TEXT_MAX);
    assert.ok(card.text.includes("TAIL-MARKER"));
  });

  it("prevents an older closing async socket from failing or deleting a live replacement socket", () => {
    const { state, client } = makeClient();
    const broadcasted: any[] = [];
    const registry = createAsyncAgentRegistry(state.sessions, (ev) => broadcasted.push(ev));
    const oldSocket = {};
    const newSocket = {};

    assert.ok(registry.register(oldSocket, { id: "dup-job", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }));
    assert.ok(registry.register(newSocket, { id: "dup-job", agent: "worker", cwd: "/repo", sessionId: client.session.sessionId }));

    // Stale events and disconnect from oldSocket must be ignored
    assert.equal(
      registry.event(oldSocket, { id: "dup-job", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale" } } }),
      false,
    );
    assert.equal(registry.disconnect(oldSocket, "dup-job"), false);
    assert.equal(broadcasted.some((ev) => ev.type === "async_agent_complete"), false);
    assert.equal(registry.agents.get("dup-job")?.ws, newSocket);

    // Replacement socket continues updating and completing normally
    assert.equal(
      registry.event(newSocket, { id: "dup-job", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "live progress" } } }),
      true,
    );
    assert.equal(registry.complete(newSocket, { id: "dup-job", success: true }), true);

    const snap = buildSessionSnapshot(client);
    const doneCard = snap.messages.find((m) => m.className === "async-agent-done");
    assert.ok(doneCard);
    assert.ok(doneCard.text.includes("live progress"));
    assert.ok(doneCard.text.startsWith("✅"));
  });
});

describe("useMessageHandler session_snapshot hydration (#1398)", () => {
  it("ignores a stale session_snapshot belonging to a different sessionId", async () => {
    const h = await mountHandler(makeSession({ sessionId: "session-current" }));

    await act(async () => {
      h.emit({
        type: "session_snapshot",
        sessionId: "session-other",
        messages: [{ id: "s-1", role: "user", text: "wrong session" }],
        live: {
          think: { id: "", text: "", startTs: 0 },
          assist: { id: "", text: "" },
          tool: { id: "", name: "", startTs: 0, callId: "" },
          asyncMsgs: {},
          lastUserText: "",
        },
        model: "wrong-model",
        tokens: null,
        streaming: true,
        queuedCount: 3,
        streamingBehavior: null,
        availableCommands: [],
        pendingUiRequests: [],
      });
    });

    assert.deepEqual(h.state().messages, []);
    assert.equal(h.state().streaming, false);
    assert.equal(h.state().queuedCount, 0);
  });

  it("does not duplicate a locally sent prompt when streaming deltas arrive before Pi echoes message_start", async () => {
    const h = await mountHandler(makeSession());

    await act(async () => {
      // Simulate App.tsx handleSend while assistant is mid-stream
      h.emit({ type: "agent_start" });
      h.emit({ type: "message_start", message: { role: "assistant" } });
      h.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Working..." } });
      h.setLastUserText("steer now");
      h.addMsg("user", "steer now");
      // Ongoing streaming deltas and tool calls arrive before Pi echoes the user prompt
      h.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "still thinking" } });
      h.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " more text" } });
      h.emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "t1", args: { command: "pwd" } });
      // Now Pi echoes the matching user message_start
      h.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "steer now" }] } });
    });

    const userMsgs = h.state().messages.filter((m) => m.role === "user");
    assert.equal(userMsgs.length, 1);
    assert.equal(userMsgs[0].text, "steer now");
  });

  it("suppresses back-to-back identical mid-stream local echoes while preserving a later non-local prompt", async () => {
    const h = await mountHandler(makeSession());

    await act(async () => {
      h.emit({ type: "agent_start" });
      h.setLastUserText("ping");
      h.addMsg("user", "ping");
      h.setLastUserText("ping");
      h.addMsg("user", "ping");
      h.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } });
      // Echoes for both local prompts are suppressed
      h.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "ping" }] } });
      h.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "ping" }] } });
      // Assistant reply finishes, then a third prompt arrives from TUI (non-local)
      h.emit({ type: "message_end", message: { role: "assistant" } });
      h.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "ping" }] } });
    });

    const userMsgs = h.state().messages.filter((m) => m.role === "user");
    assert.equal(userMsgs.length, 3);
    assert.deepEqual(userMsgs.map((m) => m.text), ["ping", "ping", "ping"]);
  });
});
