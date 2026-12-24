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
import {
  MAX_TRACKED_DELIVERIES,
  clearDeliveries,
  pendingDeliveries,
  sendTrackedDelivery,
} from "../../../extensions/shared/queued-deliveries.js";
import { sendSystemNote } from "../../../extensions/shared/system-note.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";

afterEach(() => {
  resetSessionBridge({ all: true });
  clearDeliveries("test");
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

  it("detects endless mixed whitespace", () => {
    assert.equal(detect(ANSWER + " \n\n".repeat(WHITESPACE_RUN_THRESHOLD)), "whitespace_run");
  });

  it("detects a sign-off repeated with a long period", () => {
    assert.equal(detect(SIGN_OFF_LOOP), "recurring_lines");
  });

  it("detects a repeated oversized line", () => {
    assert.equal(detect(`${"x".repeat(600)} same\n`.repeat(RECURRING_WINDOW_LINES + 1)), "recurring_lines");
  });

  it("ignores different oversized lines that share a prefix", () => {
    const lines = Array.from({ length: RECURRING_WINDOW_LINES * 2 }, (_, i) => `${"x".repeat(600)} item ${i}\n`);
    assert.equal(detect(lines.join("")), null);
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
  it("drops trailing whitespace after the answer", () => {
    const content = [{ type: "text", text: ANSWER + "\r\n".repeat(WHITESPACE_RUN_THRESHOLD) }];
    assert.deepEqual(trimRunawayContent(content), [{ type: "text", text: ANSWER }]);
  });

  const trimText = (text: string) =>
    (trimRunawayContent([{ type: "text", text }]) as Array<{ text: string }> | null)?.[0].text;

  it("keeps one copy of a repeated sign-off", () => {
    assert.equal(trimText(SIGN_OFF_LOOP), `${ANSWER}\n\n\f\nEnd cleanly!\nActually end cleanly!\n\n\n\nPlain text only!Fixed the parser.`);
  });

  it("does not cut at a line the answer itself repeats", () => {
    const answer = "---\nPart one\n---\nPart two\n---\nPart three";
    const loop = "\n---\nDone.\nBye.".repeat(60);
    assert.equal(trimText(answer + loop), `${answer}\n---\nDone.\nBye.`);
  });

  it("cuts at the start of a loop whose wording drifts", () => {
    const pass = (state: string) => `\nEnd cleanly!\nStop now!\nPlain text!\nSkipped: docs.\n${state}`;
    const text = ANSWER + pass("Waiting for a.").repeat(10) + pass("Waiting for b.").repeat(60);
    assert.equal(trimText(text), ANSWER + pass("Waiting for a."));
  });

  it("leaves a reply alone when other text follows the loop", () => {
    assert.equal(trimText(`${SIGN_OFF_LOOP}\n\nThe real conclusion.\nSee the log.`), undefined);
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

function harness(logger?: any) {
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
  registerStreamLoopGuard(pi, { logger });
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
  it("adds an edit for a length-stopped reply to earlier drafts", async () => {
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

  it("re-sends a system note that another extension queued", async () => {
    const h = harness();
    const other: any[] = [];
    await sendSystemNote({ sendMessage: (m: any) => other.push(m.customType) } as any, "note", {
      customType: "subagent-taskid-error",
      deliverAs: "followUp",
    });
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP);
    await h.emit("agent_settled");
    assert.deepEqual(other, ["subagent-taskid-error", "subagent-taskid-error"]);
  });

  it("does not re-send a result that Pi delivered after the loop was detected", async () => {
    const h = harness();
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP);
    await h.emit("message_start", { message: { role: "custom", ...RESULT } });
    await h.emit("agent_settled");
    assert.equal(h.sent.length, 1);
  });

  it("tracks only the newest deliveries once the ledger is full", () => {
    const h = harness();
    for (let i = 0; i <= MAX_TRACKED_DELIVERIES; i++) {
      sendTrackedDelivery(h.pi, { ...RESULT, content: String(i) }, FOLLOW_UP);
    }
    assert.deepEqual(
      pendingDeliveries().map((item) => item.message.content),
      Array.from({ length: MAX_TRACKED_DELIVERIES }, (_, i) => String(i + 1)),
    );
  });

  it("logs a failed re-send", async () => {
    const errors: string[] = [];
    const noop = () => {};
    const h = harness({ debug: noop, info: noop, warn: noop, error: (name: string) => errors.push(name) });
    sendTrackedDelivery(h.pi, RESULT, FOLLOW_UP);
    await h.stream(SIGN_OFF_LOOP);
    await h.endTurn("aborted", SIGN_OFF_LOOP);
    h.pi.sendMessage = () => { throw new Error("stale"); };
    await h.emit("agent_settled");
    assert.deepEqual(errors, ["stream_loop_guard_restart_failed"]);
  });
});
