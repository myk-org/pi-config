/**
 * #1534 — Regression tests for trimming trailing blank lines on user/assistant
 * message cards in PiDash while preserving internal newlines, indentation,
 * and verbatim tool outputs.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyTranscriptEvent,
  trimMessageDisplayText,
  type TranscriptRefs,
  type TranscriptSink,
} from "../../../extensions/shared/pidash-transcript-reducer.ts";
import type { ChatMessage } from "../../../extensions/shared/types.ts";

function makeReducerHarness() {
  const messages: ChatMessage[] = [];
  let seq = 0;
  const refs: TranscriptRefs = {
    think: { id: "", text: "", startTs: 0 },
    assist: { id: "", text: "" },
    tool: { id: "", name: "", startTs: 0, callId: "" },
    asyncMsgs: new Map(),
    lastUserText: "",
    pendingLocalUserTexts: [],
  };
  const sink: TranscriptSink = {
    add(role, text, className, meta, options) {
      const id = options?.explicitId ?? `m-${++seq}`;
      messages.push({ id, role, text, className, meta, timestamp: options?.timestamp ?? 1000 });
      return id;
    },
    patch(id, fn) {
      const idx = messages.findIndex((m) => m.id === id);
      if (idx !== -1) messages[idx] = fn(messages[idx]);
    },
    findLast(pred) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (pred(messages[i])) return messages[i];
      }
      return undefined;
    },
    dismissAsk() {},
    nextId: () => `id-${++seq}`,
  };
  return { messages, refs, sink };
}

describe("pidash-transcript-reducer trailing whitespace trimming (#1534)", () => {
  it("deduplicates local user prompt echo when user text has trailing blank lines", () => {
    const { messages, refs, sink } = makeReducerHarness();
    refs.pendingLocalUserTexts!.push(trimMessageDisplayText("Ship it\n\n\n"));
    applyTranscriptEvent(
      { type: "message_start", message: { role: "user", content: "Ship it\n\n\n" }, timestamp: 1002 },
      refs,
      sink,
    );
    assert.equal(messages.length, 0);
    assert.equal(refs.pendingLocalUserTexts!.length, 0);
  });

  it("preserves spaces across streaming text_delta chunks before message_end", () => {
    const { messages, refs, sink } = makeReducerHarness();
    applyTranscriptEvent({ type: "message_start", message: { role: "assistant" }, timestamp: 1000 }, refs, sink);
    applyTranscriptEvent(
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello " }, timestamp: 1001 },
      refs,
      sink,
    );
    applyTranscriptEvent(
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world\n\n\n\n\n" }, timestamp: 1002 },
      refs,
      sink,
    );
    applyTranscriptEvent(
      { type: "message_end", message: { role: "assistant" }, timestamp: 1003 },
      refs,
      sink,
    );
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.text, "hello world");
    assert.equal(messages[0]?.className, undefined);
  });
});
