import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOutboundPreview,
  deliverOutboundAttachment,
  detectOutboundAttachment,
  OUTBOUND_FILE_THRESHOLD_CHARS,
  OUTBOUND_LARGE_DIFF_THRESHOLD_CHARS,
  planOutboundResponse,
  truncateUtf8ToByteLimit,
} from "../../../extensions/pidash/discord-outbound-files.ts";
import { DISCORD_TEXT_LIMIT, NO_MENTIONS } from "../../../extensions/pidash/discord-format.ts";

describe("discord-outbound-files planning", () => {
  it("keeps short replies inline at or below the character threshold", () => {
    const plan = planOutboundResponse("a".repeat(OUTBOUND_FILE_THRESHOLD_CHARS));
    assert.equal(plan.kind, "inline");
  });

  it("uploads long markdown replies as response.md", () => {
    const body = `# Summary\n\n**Done:**\n- ${"item detail ".repeat(350)}`;
    const plan = planOutboundResponse(body);
    assert.equal(plan.kind, "attachment");
    if (plan.kind !== "attachment") return;
    assert.equal(plan.filename, "response.md");
    assert.equal(plan.content.toString("utf-8"), body);
    assert.equal(plan.truncated, false);
  });

  it("uploads long plain-text output as output.txt", () => {
    const body = Array.from({ length: 120 }, (_, i) => `log line ${i}: ${"x".repeat(35)}`).join("\n");
    const plan = planOutboundResponse(body);
    assert.equal(plan.kind, "attachment");
    if (plan.kind !== "attachment") return;
    assert.equal(plan.filename, "output.txt");
    assert.equal(plan.content.toString("utf-8"), body);
  });

  it("uploads large raw unified diff output as changes.diff", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,3 +1,50 @@",
      ...Array.from({ length: 60 }, (_, i) => `+export const line${i} = "${"v".repeat(30)}";`),
    ].join("\n");
    assert.ok(diff.length > OUTBOUND_LARGE_DIFF_THRESHOLD_CHARS);
    assert.ok(diff.length <= OUTBOUND_FILE_THRESHOLD_CHARS);

    const plan = planOutboundResponse(diff);
    assert.equal(plan.kind, "attachment");
    if (plan.kind !== "attachment") return;
    assert.equal(plan.filename, "changes.diff");
    assert.equal(plan.content.toString("utf-8"), diff);
  });

  it("unwraps a pure single fenced diff block when uploading changes.diff", () => {
    const rawDiff = [
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -1,1 +1,40 @@",
      ...Array.from({ length: 50 }, (_, i) => `+const x${i} = "${"a".repeat(35)}";`),
    ].join("\n");
    const fenced = `\`\`\`diff\n${rawDiff}\n\`\`\``;
    const detected = detectOutboundAttachment(fenced);
    assert.equal(detected.filename, "changes.diff");
    assert.equal(detected.body, `${rawDiff}\n`);
  });

  it("preserves surrounding instructions in response.md when prose accompanies a fenced diff", () => {
    const rawDiff = [
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -1,1 +1,40 @@",
      ...Array.from({ length: 60 }, (_, i) => `+const x${i} = "${"a".repeat(35)}";`),
    ].join("\n");
    const withConclusion = `Here is the patch:\n\`\`\`diff\n${rawDiff}\n\`\`\`\nRun db migrate before restarting.`;
    const plan = planOutboundResponse(withConclusion);
    assert.equal(plan.kind, "attachment");
    if (plan.kind !== "attachment") return;
    assert.equal(plan.filename, "response.md");
    assert.equal(plan.content.toString("utf-8"), withConclusion);
    assert.ok(plan.content.toString("utf-8").includes("Run db migrate before restarting."));
  });

  it("keeps outbound preview within Discord's 2000-character limit", () => {
    const preview = buildOutboundPreview("x".repeat(10_000), {
      label: "PI",
      filename: "output.txt",
      bytes: 10_000,
      lines: 1,
      truncated: false,
      maxBytes: 8 * 1024 * 1024,
    });
    assert.ok(preview.length <= DISCORD_TEXT_LIMIT);
    assert.ok(preview.includes("output.txt"));
  });

  it("closes an unclosed code fence in the preview excerpt", () => {
    const text = `Intro\n\`\`\`ts\n${"const a = 1;\n".repeat(400)}\`\`\``;
    const plan = planOutboundResponse(text, { previewMaxChars: 300 });
    assert.equal(plan.kind, "attachment");
    if (plan.kind !== "attachment") return;
    const fenceCount = (plan.preview.match(/```/g) ?? []).length;
    assert.equal(fenceCount % 2, 0);
  });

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

  it("edits the live streaming message in place with the file attachment", async () => {
    const edited: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
      messages: {
        fetch: async (_id: string) => ({
          edit: async (payload: Record<string, unknown>) => {
            edited.push(payload);
          },
        }),
      },
    };

    const ok = await deliverOutboundAttachment(channel, samplePlan, "msg-live-1");
    assert.equal(ok, true);
    assert.equal(edited.length, 1);
    assert.equal(sent.length, 0);
    assert.deepEqual(edited[0]?.allowedMentions, NO_MENTIONS.allowedMentions);
    const files = edited[0]?.files as Array<{ name: string; attachment: Buffer }>;
    assert.equal(files[0]?.name, "response.md");
  });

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

  it("deletes the stale live streaming message after falling back to channel.send", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let deleted = false;
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
      messages: {
        fetch: async () => ({
          edit: async () => {
            throw new Error("Cannot attach files on edit");
          },
          delete: async () => {
            deleted = true;
          },
        }),
      },
    };

    const ok = await deliverOutboundAttachment(channel, samplePlan, "msg-partial-1");
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(deleted, true);
  });

  it("returns false when channel.send rejects attachment upload", async () => {
    const channel = {
      send: async () => {
        throw new Error("Missing Permissions: Attach Files");
      },
    };

    const ok = await deliverOutboundAttachment(channel, samplePlan, null);
    assert.equal(ok, false);
  });
});
