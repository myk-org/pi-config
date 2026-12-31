import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deliverOutboundAttachment,
  planOutboundResponse,
  truncateUtf8ToByteLimit,
} from "../../../extensions/pidash/discord-outbound-files.ts";
import { NO_MENTIONS } from "../../../extensions/pidash/discord-format.ts";

describe("discord-outbound-files planning", () => {
  it("truncates oversized attachments at maxBytes without splitting UTF-8 code points", () => {
    const emojiLine = "🚀".repeat(50);
    const result = truncateUtf8ToByteLimit(emojiLine, 100);
    assert.equal(result.truncated, true);
    assert.ok(result.buffer.length <= 100);
    const decoded = result.buffer.toString("utf-8");
    assert.ok(!decoded.includes("\uFFFD"), "truncated UTF-8 must not contain replacement chars");
    assert.ok(decoded.includes("truncated"));
  });
});

describe("discord-outbound-files delivery", () => {
  const samplePlan = planOutboundResponse(`# Report\n${"line\n".repeat(1000)}`);
  if (samplePlan.kind !== "attachment") throw new Error("expected attachment plan");

  it("falls back to channel.send when editing the live message fails", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
      messages: {
        fetch: async () => {
          throw new Error("Unknown Message");
        },
      },
    };

    const ok = await deliverOutboundAttachment(channel, samplePlan, "msg-deleted");
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.allowedMentions, NO_MENTIONS.allowedMentions);
  });
});
