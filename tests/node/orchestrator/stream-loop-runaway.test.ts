/**
 * Runaway replies that restate themselves until the output limit (issue #2088).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  RECURRING_WINDOW_LINES,
  StreamLoopGuard,
  WHITESPACE_RUN_THRESHOLD,
  registerStreamLoopGuard,
  trimRunawayContent,
} from "../../../extensions/orchestrator/stream-loop-guard.js";
import { sendTrackedDelivery } from "../../../extensions/orchestrator/queued-deliveries.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";

afterEach(() => {
  resetSessionBridge({ all: true });
});

const ANSWER = "Fixed the parser and added a test.\n\nSkipped: docs. Risk: none.";
const SIGN_OFF = "\n\n\f\nEnd cleanly!\nActually end cleanly!\n\n\n\nPlain text only!Fixed the parser.\n\nSkipped: docs. Risk: none.";
const SIGN_OFF_LOOP = ANSWER + SIGN_OFF.repeat(60);

function detect(text: string, chunk = 40): string | null {
  const guard = new StreamLoopGuard();
  for (let i = 0; i < text.length; i += chunk) {
    const hit = guard.push("text", text.slice(i, i + chunk));
    if (hit) return hit.kind;
  }
  return guard.flush("text")?.kind ?? null;
}

describe("runaway reply detection", () => {
  it("detects endless CRLF pairs", () => {
    assert.equal(detect(ANSWER + "\n\r".repeat(WHITESPACE_RUN_THRESHOLD)), "whitespace_run");
  });

  it("detects endless space and newline runs", () => {
    assert.equal(detect(ANSWER + " \n\n".repeat(WHITESPACE_RUN_THRESHOLD)), "whitespace_run");
  });

  it("detects a sign-off repeated with a long period", () => {
    assert.equal(detect(SIGN_OFF_LOOP), "recurring_lines");
  });

  it("detects whitespace streamed one character at a time", () => {
    assert.equal(detect(" ".repeat(WHITESPACE_RUN_THRESHOLD), 1), "whitespace_run");
  });

  it("ignores whitespace below the threshold", () => {
    assert.equal(detect(`a${"\n".repeat(WHITESPACE_RUN_THRESHOLD - 1)}b`), null);
  });

  it("ignores whitespace inside a code fence", () => {
    assert.equal(detect(`\`\`\`\n${"\n".repeat(WHITESPACE_RUN_THRESHOLD * 2)}`), null);
  });

  it("ignores recurring lines inside a code fence", () => {
    assert.equal(detect(`\`\`\`\n${SIGN_OFF.repeat(60)}\n\`\`\`\n`), null);
  });

  it("ignores a long table", () => {
    const rows = Array.from({ length: 300 }, () => "| yes | done |").join("\n");
    assert.equal(detect(`| a | b |\n| --- | --- |\n${rows}\n`), null);
  });

  it("ignores a long identical checklist", () => {
    assert.equal(detect("- [ ] TODO\n".repeat(RECURRING_WINDOW_LINES * 3)), null);
  });

  it("ignores repeated labels between unique findings", () => {
    const report = Array.from(
      { length: 100 },
      (_, i) => `### Finding ${i}\n\n**Problem:** none\n\n- item ${i}\n\n**Status:** done\n`,
    ).join("\n");
    assert.equal(detect(report), null);
  });
});

describe("trimRunawayContent", () => {
  it("keeps the answer and drops trailing whitespace", () => {
    const content = [{ type: "text", text: ANSWER + "\r\n".repeat(WHITESPACE_RUN_THRESHOLD) }];
    assert.deepEqual(trimRunawayContent(content), [{ type: "text", text: ANSWER }]);
  });

  it("keeps the answer and drops the repeated sign-off", () => {
    const kept = trimRunawayContent([{ type: "text", text: SIGN_OFF_LOOP }]) as Array<{ text: string }>;
    assert.ok(kept[0].text.startsWith(ANSWER));
    assert.ok(kept[0].text.length < ANSWER.length + SIGN_OFF.length);
  });

  it("leaves a reply with tool calls alone", () => {
    const content = [{ type: "text", text: SIGN_OFF_LOOP }, { type: "toolCall", id: "1" }];
    assert.equal(trimRunawayContent(content), null);
  });

  it("leaves a normal long reply alone", () => {
    const text = Array.from({ length: 500 }, (_, i) => `Line ${i}.`).join("\n");
    assert.equal(trimRunawayContent([{ type: "text", text }]), null);
  });
});

function harness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi = {
    on(event: string, handler: any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
  } as any;
  registerStreamLoopGuard(pi);
  const ctx = { mode: "interactive", hasUI: false, abort() {} };
  const emit = async (event: string, payload: any = {}) => {
    let result: any;
    for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
    return result;
  };
  const stream = (delta: string) =>
    emit("message_update", { assistantMessageEvent: { type: "text_delta", delta } });
  const endTurn = (stopReason: string, text: string, pendingMessages: any[] = []) =>
    emit("turn_end", {
      messageEntryId: "a1",
      message: { role: "assistant", stopReason, content: [{ type: "text", text }] },
      entries: [{ type: "custom", customType: "other" }],
      context: { pendingMessages },
    });
  return { pi, sent, emit, stream, endTurn };
}

const RESULT = { customType: "async-agent-result", content: "## Async Agent Result: x", display: true };
const FOLLOW_UP = { triggerTurn: true, deliverAs: "followUp" as const };

describe("runaway reply cleanup hooks", () => {
  it("edits a length-stopped reply and preserves earlier drafts", async () => {
    const h = harness();
    const result = await h.endTurn("length", ANSWER + "\n".repeat(WHITESPACE_RUN_THRESHOLD));
    assert.deepEqual(result.entries, [
      { type: "custom", customType: "other" },
      { type: "context_edit", targetId: "a1", replacement: { content: [{ type: "text", text: ANSWER }] } },
    ]);
  });

  it("omits a length-stopped reply that was only whitespace", async () => {
    const h = harness();
    const result = await h.endTurn("length", "\n".repeat(WHITESPACE_RUN_THRESHOLD));
    assert.equal(result.entries[1].replacement, null);
  });

  it("does not touch a reply that stopped normally", async () => {
    const h = harness();
    assert.equal(await h.endTurn("stop", SIGN_OFF_LOOP), undefined);
  });

  it("carries the real answer of an aborted reply in a hidden note", async () => {
    const h = harness();
    const text = ANSWER + "\n".repeat(WHITESPACE_RUN_THRESHOLD);
    await h.stream(text);
    const result = await h.endTurn("aborted", text);
    assert.equal(result.entries[1].display, false);
    assert.ok(result.entries[1].content.endsWith(ANSWER));
  });

  it("does not touch a reply the user aborted", async () => {
    const h = harness();
    assert.equal(await h.endTurn("aborted", SIGN_OFF_LOOP), undefined);
  });

  it("re-sends a queued async result when the abort cleared Pi's queue", async () => {
    const h = harness();
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP);
    await h.emit("agent_settled");
    assert.deepEqual(h.sent, [
      { message: RESULT, options: FOLLOW_UP },
      { message: RESULT, options: FOLLOW_UP },
    ]);
  });

  it("restarts the queue without duplicates when the abort left it intact", async () => {
    const h = harness();
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP, [{ role: "custom", ...RESULT }]);
    await h.emit("agent_settled");
    assert.deepEqual(h.sent.map((s) => s.message.customType), ["async-agent-result", "stream-loop-guard"]);
  });

  it("does not re-send a result that already reached the transcript", async () => {
    const h = harness();
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.emit("message_start", { message: { role: "custom", ...RESULT } });
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP);
    await h.emit("agent_settled");
    assert.equal(h.sent.length, 1);
  });

  it("does not restart anything after a user abort", async () => {
    const h = harness();
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.endTurn("aborted", "partial");
    await h.emit("agent_settled");
    assert.equal(h.sent.length, 1);
  });
});
