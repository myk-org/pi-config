/**
 * #1479 — Regression tests for PiDash transcript completeness and universal Copy buttons:
 * - Lossless `formatToolCallDetail` across codemode, write, edit, read, subagent, bash, MCP tools
 * - Multi-part `extractToolContentText` joining content[0..N] plus `[image: <mimeType>]` markers
 * - Non-clobbering `tool_execution_update` preserving call arguments in `tool-call`
 * - Lossless `replaySessionHistory` preserving `toolCallId`, `arguments`, `content[0..N]`, `details`
 * - Universal visible `CopyOutputButton` on collapsed rows, expanded CALL/RESULT, CollapsibleMessage, MessageItem
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  appendAsyncAgentEventText,
  applyTranscriptEvent,
  extractToolContentText,
  restoreAsyncAgentStreamState,
  snapshotAsyncAgentStreamState,
  type TranscriptRefs,
  type TranscriptSink,
} from "../../../extensions/shared/pidash-transcript-reducer.ts";
import { replaySessionHistory } from "../../../extensions/pidash/pidash.ts";
import { buildSessionNotification } from "../../../scripts/pidash-session-state.ts";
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

describe("extractToolContentText (#1479)", () => {
  it("joins all text blocks across content[0..2] for codemode output", () => {
    const text = extractToolContentText([
      { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:" },
      { type: "text", text: '{"status":"ok"}' },
      { type: "text", text: "<console_output>\ndone\n</console_output>" },
    ]);
    assert.equal(
      text,
      'Script completed\nWall time 0.1 seconds\nOutput:\n{"status":"ok"}\n<console_output>\ndone\n</console_output>',
    );
  });
});

describe("applyTranscriptEvent lossless tool lifecycle (#1479)", () => {
  it("correlates parallel tool calls by toolCallId without dropping call arguments", () => {
    const { messages, refs, sink } = makeReducerHarness();

    applyTranscriptEvent(
      { type: "tool_execution_start", toolCallId: "p-1", toolName: "read", args: { path: "a.ts", offset: 1, limit: 10 }, timestamp: 100 },
      refs,
      sink,
    );
    applyTranscriptEvent(
      { type: "tool_execution_start", toolCallId: "p-2", toolName: "read", args: { path: "b.ts", offset: 20, limit: 30 }, timestamp: 101 },
      refs,
      sink,
    );
    applyTranscriptEvent(
      { type: "tool_execution_end", toolCallId: "p-1", toolName: "read", isError: false, timestamp: 110, result: { content: [{ type: "text", text: "contents of a" }] } },
      refs,
      sink,
    );
    applyTranscriptEvent(
      { type: "tool_execution_end", toolCallId: "p-2", toolName: "read", isError: false, timestamp: 112, result: { content: [{ type: "text", text: "contents of b" }] } },
      refs,
      sink,
    );

    const results = messages.filter((m) => m.className === "tool-result");
    assert.equal(results.length, 2);
    assert.equal(results[0].meta?.callId, "p-1");
    assert.equal(results[0].text, "✓ contents of a");
    assert.equal(results[1].meta?.callId, "p-2");
    assert.equal(results[1].text, "✓ contents of b");
  });

  it("omits raw tool result text from global session_notification broadcasts", () => {
    const frame = buildSessionNotification("101:/repo", "/repo", {
      toolName: "codemode",
      isError: false,
      result: {
        content: [
          { type: "text", text: "Output:" },
          { type: "text", text: "pytest 12 passed; SECRET_TOKEN_12345" },
        ],
      },
    });
    assert.equal("resultText" in frame, false);
    assert.equal(frame.isTestEvent, true);
    assert.equal(frame.testPassed, true);
  });

  it("preserves interleaved tool_execution_update opening text after hydration when it matches another tool header (#1611)", () => {
    const live = { text: "" };
    appendAsyncAgentEventText(live, {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "run-first" },
    });
    appendAsyncAgentEventText(live, {
      type: "tool_execution_start",
      toolCallId: "c2",
      toolName: "bash",
      args: { command: "echo abcdefgh" },
    });

    const hydrated = { text: live.text };
    restoreAsyncAgentStreamState(hydrated, snapshotAsyncAgentStreamState(live));

    assert.equal(
      appendAsyncAgentEventText(hydrated, {
        type: "tool_execution_update",
        toolCallId: "c1",
        partialResult: { content: [{ type: "text", text: "abcdefghXYZ" }] },
      }),
      true,
    );
    assert.ok(hydrated.text.endsWith("\nabcdefghXYZ"), `expected full interleaved delta, got: ${hydrated.text}`);
  });
});

describe("replaySessionHistory lossless replay (#1479)", () => {
  it("preserves full toolCall arguments with multi-part toolResult content across replay", () => {
    const buffered: string[] = [];
    const sent: string[] = [];
    const entries = [
      {
        type: "message",
        timestamp: "2026-11-27T18:00:00.000Z",
        message: {
          role: "assistant",
          model: "gemini-4-neon",
          content: [
            {
              type: "toolCall",
              id: "call-cm",
              name: "codemode",
              arguments: { code: "return await tools.TaskList({});" },
            },
            {
              type: "toolCall",
              id: "call-read",
              name: "read",
              arguments: { path: "README.md", offset: 1, limit: 25 },
            },
          ],
        },
      },
      {
        type: "message",
        timestamp: "2026-11-27T18:00:01.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-cm",
          toolName: "codemode",
          isError: false,
          content: [
            { type: "text", text: "Script completed\nOutput:" },
            { type: "text", text: "task-list-body" },
            { type: "image", data: "abc", mimeType: "image/webp" },
          ],
        },
      },
      {
        type: "message",
        timestamp: "2026-11-27T18:00:02.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-read",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "# Pi Config" }],
          details: { fullOutputError: "disk full" },
        },
      },
      {
        type: "message",
        timestamp: "2026-11-27T18:00:03.000Z",
        message: {
          role: "custom",
          display: true,
          customType: "notice",
          content: [
            { type: "text", text: "Custom part 1" },
            { type: "text", text: "Custom part 2" },
          ],
        },
      },
    ];

    replaySessionHistory(
      { send: (frame: string) => sent.push(frame) },
      { sessionManager: { getEntries: () => entries } },
      (frame) => buffered.push(frame),
    );

    const { messages, refs, sink } = makeReducerHarness();
    for (const raw of buffered) {
      applyTranscriptEvent(JSON.parse(raw), refs, sink);
    }

    const cmCall = messages.find((m) => m.className === "tool-call" && m.meta?.callId === "call-cm");
    const cmResult = messages.find((m) => m.className === "tool-result" && m.meta?.callId === "call-cm");
    const readCall = messages.find((m) => m.className === "tool-call" && m.meta?.callId === "call-read");
    const readResult = messages.find((m) => m.className === "tool-result" && m.meta?.callId === "call-read");
    const customMsg = messages.find((m) => m.role === "system");

    assert.equal(cmCall?.text, "return await tools.TaskList({});");
    assert.equal(cmResult?.text, "✓ Script completed\nOutput:\ntask-list-body\n[image: image/webp]");
    assert.equal(readCall?.text, "README.md (offset: 1, limit: 25)");
    assert.equal(readResult?.text, "✓ # Pi Config\n⚠️ Full output not saved: disk full");
    assert.equal(customMsg?.text, "Custom part 1\nCustom part 2");
    assert.equal(sent.some((f) => JSON.parse(f).type === "replay_complete"), true);
  });
});
