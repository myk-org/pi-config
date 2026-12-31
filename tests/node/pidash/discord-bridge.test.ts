/**
 * Discord bridge pure logic — chunking, attachments, answers, state, layout,
 * event rendering. These are the parts the old bot inlined into a 592-line
 * function with no coverage; they are covered here so the correctness bugs
 * found in review cannot come back.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chunkDiscordText, NO_MENTIONS } from "../../../extensions/pidash/discord-format.ts";
import {
  fetchAttachment,
} from "../../../extensions/shared/chat/chat-attachments.ts";
import {
  mapAnswer,
  toBridgeResponse,
  isPromptExpired,
  DEFAULT_PENDING_PROMPT_TTL_MS,
  isAnswerLike,
  type PendingPrompt,
} from "../../../extensions/shared/chat/chat-prompts.ts";
import {
  buildSessionPage,
  MAX_ACTION_ROWS,
  type SessionSummary,
} from "../../../extensions/shared/chat/chat-sessions.ts";
import { renderEvent, initialRenderState, shouldSuppressEcho } from "../../../extensions/shared/chat/chat-events.ts";
import { resolveDiscordConfig } from "../../../extensions/pidash/discord-config.ts";
import { createChatBridge, initialChatRuntime } from "../../../extensions/shared/chat/chat-bridge.ts";
import { DEFAULT_CAPABILITIES } from "../../../extensions/shared/chat/chat-types.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";
import { migrateState, STATE_VERSION, emptyState } from "../../../extensions/shared/chat/chat-state.ts";

describe("discord chunking", () => {
  it("suppresses mentions in every send", () => {
    assert.deepEqual(NO_MENTIONS.allowedMentions.parse, []);
  });
});

describe("discord prompt answers", () => {
  const confirm: PendingPrompt = { id: "q1", sessionId: "s", method: "confirm", options: ["Yes", "No"], createdAt: Date.now() };
  const select: PendingPrompt = { id: "q2", sessionId: "s", method: "select", options: ["Approve", "Deny", "Always"], createdAt: Date.now() };
  const input: PendingPrompt = { id: "q3", sessionId: "s", method: "input", options: [], createdAt: Date.now() };

  it("answers a confirm with the confirmed flag the bridge requires", () => {
    // ui-bridge ignores anything but `confirmed` for confirm prompts — the old
    // bot only ever sent `value`, so approvals silently hung.
    const answer = mapAnswer(confirm, "yes");
    assert.deepEqual(toBridgeResponse(confirm, answer), { type: "extension_ui_response", id: "q1", confirmed: true });
    assert.equal((toBridgeResponse(confirm, mapAnswer(confirm, "no")) as any).confirmed, false);
    assert.equal((toBridgeResponse(confirm, mapAnswer(confirm, "2")) as any).confirmed, false);
  });

  it("maps an exact option and a unique prefix", () => {
    assert.equal((toBridgeResponse(select, mapAnswer(select, "always")) as any).value, "Always");
    assert.equal((toBridgeResponse(select, mapAnswer(select, "app")) as any).value, "Approve");
  });

  it("refuses an out-of-range number instead of inventing an answer", () => {
    assert.equal(mapAnswer(select, "9").kind, "reject");
  });

  it("knows whether a reply is an answer at all", () => {
    assert.equal(isAnswerLike(confirm, "yes"), true);
    assert.equal(isAnswerLike(confirm, "deploy it now"), false);
    assert.equal(isAnswerLike(select, "anything"), true);
  });

  it("refuses an ambiguous prefix", () => {
    const ambiguous: PendingPrompt = { ...select, options: ["Deny", "Delete"] };
    assert.equal(mapAnswer(ambiguous, "de").kind, "reject");
  });

  it("lets any prompt be cancelled", () => {
    for (const prompt of [confirm, select, input]) {
      assert.deepEqual(toBridgeResponse(prompt, mapAnswer(prompt, "/cancel")), {
        type: "extension_ui_response", id: prompt.id, cancelled: true,
      });
    }
  });

  it("expires a stale prompt so it cannot eat a later message", () => {
    const old = { ...confirm, createdAt: Date.now() - DEFAULT_PENDING_PROMPT_TTL_MS - 1 };
    assert.equal(isPromptExpired(old), true);
    assert.equal(isPromptExpired(confirm), false);
  });
});

describe("discord sessions layout", () => {
  const sessions: SessionSummary[] = Array.from({ length: 60 }, (_, i) => ({
    sessionId: `s${i}`, cwd: `/tmp/project-${i}`, model: "m", active: i % 2 === 0,
  }));

  it("never exceeds Discord's five action rows", () => {
    for (const total of [1, 5, 19, 20, 21, 25, 60, 200]) {
      const page = buildSessionPage(sessions.slice(0, total), 1);
      assert.ok(page.rows <= MAX_ACTION_ROWS, `${total} sessions produced ${page.rows} rows`);
    }
  });
});

describe("discord event rendering", () => {
  it("accumulates assistant deltas and flushes once at message end", () => {
    const state = initialRenderState();
    assert.equal(renderEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hel" } }, state).kind, "append-text");
    renderEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo" } }, state);
    const action = renderEvent({ type: "message_end", message: { role: "assistant" } }, state);
    assert.deepEqual(action, { kind: "flush-assistant", text: "Hello" });
    assert.equal(state.pendingText, "");
  });
});

describe("discord state migration", () => {
  it("drops a persisted pending prompt (the restart bug)", () => {
    const v1 = {
      "111": { watchedSessionId: "s1", responseChannelId: "c1", pendingAskUser: { id: "q", sessionId: "s1" } },
    };
    const migrated = migrateState(v1);
    assert.equal(migrated.version, STATE_VERSION);
    assert.equal(migrated.users["111"].watchedSessionId, "s1");
    assert.equal("pendingAskUser" in (migrated.users["111"] as any), false);
  });

  it("survives a corrupt or empty file", () => {
    assert.deepEqual(migrateState(null), emptyState());
    assert.deepEqual(migrateState("nonsense"), emptyState());
  });
});

describe("discord echo correlation (Qodo 8faf3fdd / 9306351e)", () => {
  it("suppresses only the exact prompt we forwarded", () => {
    assert.equal(shouldSuppressEcho("deploy it", "deploy it"), true);
    assert.equal(shouldSuppressEcho("deploy it", "  deploy it  "), true);
    assert.equal(shouldSuppressEcho("deploy it", "deploy it now"), false);
    assert.equal(shouldSuppressEcho(undefined, "anything"), false, "no marker means no suppression");
  });
});

describe("discord startup configuration (Qodo 5e9bc957)", () => {
  it("fails closed when no allowlist and no explicit opt-in", () => {
    const result = resolveDiscordConfig({ HOME: "/home/x", DISCORD_BOT_TOKEN: "t" });
    assert.equal(result.ok, false, "a token alone must not mean open access");
    assert.match((result as any).reason, /DISCORD_ALLOWED_USERS/);
  });
});

describe("chunk size invariant (Qodo 983b4f6f)", () => {
  const fenced = (limit: number, text: string) => chunkDiscordText(text, limit);

  it("closes and reopens 4-backtick fences around commands containing triple backticks (#1601)", () => {
    const longBody = Array.from({ length: 12 }, (_, i) => `echo "line-${i} \`\`\` ${"x".repeat(40)}"`).join("\n");
    const text = "⚠️ Dangerous statement:\n\n````sh\n" + longBody + "\n````\n\nAllow?";
    const chunks = fenced(220, text);
    assert.ok(chunks.length >= 3, `expected multiple chunks, got ${chunks.length}`);
    assert.ok(chunks.every((chunk) => chunk.length <= 220));
    const fenceChunks = chunks.filter((chunk) => chunk.includes("echo "));
    assert.ok(fenceChunks.length >= 2);
    for (const chunk of fenceChunks) {
      const lines = chunk.split("\n");
      const openCount = lines.filter((l) => l === "````sh").length;
      const closeCount = lines.filter((l) => l === "````").length;
      assert.equal(openCount, 1, `expected one 4-backtick opener in chunk:\n${chunk}`);
      assert.equal(closeCount, 1, `expected one 4-backtick closer in chunk:\n${chunk}`);
    }
  });

  it("keeps the invariant across mixed content and limits", () => {
    const text = "a\n```js\nx\n```\nb\n```py\ny\n```\nc\n" + "z".repeat(900) + "\n" + "w ".repeat(500);
    for (const limit of [120, 200, 250, 500, 1000]) {
      const chunks = fenced(limit, text);
      assert.ok(chunks.every((chunk) => chunk.length <= limit), `limit ${limit} exceeded`);
    }
  });
});

describe("discord attachment download (Qodo bdb68b09)", () => {
  it("refuses a body that only turns out to be oversized after download", async () => {
    // No content-length: the cap has to be enforced on the bytes themselves.
    const response = new Response("y".repeat(500), { headers: {} });
    assert.equal(await fetchAttachment("https://cdn.example/x", 10, async () => response), null);
  });
});

describe("modal answers are literal (Qodo PR #1135)", () => {
  /** The bridge with an in-memory adapter: the answer paths, not the transport. */
  function bridgeHarness() {
    const sent: Array<Record<string, unknown>> = [];
    const replies: string[] = [];
    const state = initialChatRuntime("s1", { channelId: "chan" });
    const users = new Map([["u", state]]);
    const bridge = createChatBridge({
      adapter: {
        platform: "memory",
        capabilities: DEFAULT_CAPABILITIES,
        log: createLogger("discord-bridge-test"),
        async sendText() { return "m1"; },
        async editText() { return true; },
      },
      users: () => users.entries(),
      sendToSession: (_sessionId, payload) => { sent.push(payload); return true; },
      streamEditIntervalMs: 0,
    });
    return { bridge, state, sent, replies, reply: (text: string) => replies.push(text) };
  }

  it("sends a typed answer as written, for an option prompt and a no-options prompt", () => {
    // Both share Discord's `answer-submit:` handler, so the literality is a bridge property.
    for (const event of [
      { id: "opt", method: "select", options: ["Approve", "Deny"], title: "Approval", freeText: true },
      { id: "noopt", method: "input", title: "Which cluster?", freeText: true },
    ]) {
      for (const typed of ["1", "cancel", "use the staging cluster", "  2  "]) {
        const { bridge, state, sent, replies, reply } = bridgeHarness();
        assert.ok(bridge.askUser("s1", event, state));
        assert.equal(bridge.answerLiteral(state, typed, reply), true);
        assert.deepEqual(sent.at(-1), { type: "extension_ui_response", id: event.id, value: typed.trim() });
        assert.equal(state.pendingPrompt, null);
        assert.deepEqual(replies, ["Answer sent."]);
      }
    }
  });

  it("refuses an empty modal submission instead of sending it", () => {
    const { bridge, state, sent, replies, reply } = bridgeHarness();
    bridge.askUser("s1", { id: "opt", method: "select", options: ["A"], title: "Pick", freeText: true }, state);
    assert.equal(bridge.answerLiteral(state, "   ", reply), false);
    assert.equal(sent.length, 0);
    assert.match(replies[0] ?? "", /Didn't understand/);
    assert.equal(state.pendingPrompt?.id, "opt", "still answerable");
  });
});
