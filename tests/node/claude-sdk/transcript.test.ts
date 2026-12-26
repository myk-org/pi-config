import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { continuation, fingerprint } from "../../../extensions/shared/live-transcript.js";
import { openingBlocks, type PromptBlock, updateBlocks } from "../../../extensions/claude-sdk/transcript.js";

const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });
const assistant = (...content: AssistantMessage["content"]) => ({ role: "assistant", content, timestamp: 1 }) as AssistantMessage;
const said = (text: string) => assistant({ type: "text", text });
const result = (toolCallId: string, text: string, isError = false): ToolResultMessage =>
  ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError, timestamp: 1 }) as ToolResultMessage;
const text = (blocks: PromptBlock[]) => blocks.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
const seen = (...messages: Message[]) => messages.map(fingerprint);

describe("continuation", () => {
  const start = [user("hi"), said("hello")];

  it("returns what follows the known messages", () => {
    const next = user("more");
    assert.deepEqual(continuation(seen(...start), [...start, next]), [next]);
  });

  it("ignores the timestamp of a message", () => {
    assert.ok(continuation(seen(...start), [{ ...user("hi"), timestamp: 99 }, start[1]!, user("more")]));
  });

  for (const [name, messages] of [
    ["changed", [user("other"), said("hello"), user("more")]],
    ["shortened", [user("summary"), user("more")]],
    ["unchanged", start],
    ["continued by another model", [...start, user("more"), said("from elsewhere"), user("again")]],
  ] as Array<[string, Message[]]>) {
    it(`refuses a transcript that was ${name}`, () => {
      assert.equal(continuation(seen(...start), messages), undefined);
    });
  }

  it("accepts the empty answer Pi records for an abort", () => {
    assert.equal(continuation(seen(...start), [...start, result("t1", "Command aborted"), assistant(), user("more")])?.length, 3);
  });

  it("refuses when nothing is known", () => {
    assert.equal(continuation([], [user("hi")]), undefined);
  });
});

describe("openingBlocks", () => {
  it("sends a first message as it is", () => {
    assert.deepEqual(openingBlocks([user("hi")]), [{ type: "text", text: "hi" }]);
  });

  it("puts the newest message after the history", () => {
    assert.match(text(openingBlocks([user("hi"), said("hello"), user("more")])), /hi[\s\S]*hello[\s\S]*<\/conversation_history>[\s\S]*more$/);
  });

  it("tells the arguments of earlier tool calls", () => {
    const call = assistant({ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } });
    assert.match(text(openingBlocks([user("hi"), call, result("t1", "body")])), /name="read">\{"path":"a.ts"\}/);
  });

  it("marks earlier tool errors", () => {
    assert.match(text(openingBlocks([user("hi"), said("x"), result("t1", "no such file", true)])), /status="error">\nno such file/);
  });

  it("asks to continue when the history ends with a tool result", () => {
    assert.match(text(openingBlocks([user("hi"), said("x"), result("t1", "body")])), /Continue from where/);
  });

  it("keeps images", () => {
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    assert.equal(openingBlocks([user([image])])[0]?.type, "image");
  });
});

describe("updateBlocks", () => {
  it("leaves out a result that Claude waits for", () => {
    assert.deepEqual(updateBlocks([result("t1", "body")], () => true), []);
  });

  it("tells a result that Claude no longer waits for", () => {
    assert.match(text(updateBlocks([result("t1", "body")], () => false)), /body/);
  });
});
