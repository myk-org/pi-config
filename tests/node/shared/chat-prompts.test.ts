/**
 * #1601 — Focused single-behavior unit tests for `renderPrompt` in
 * `extensions/shared/chat/chat-prompts.ts`.
 * Run with: npx tsx --test tests/node/shared/chat-prompts.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderPrompt, type PendingPrompt } from "../../../extensions/shared/chat/chat-prompts.ts";

const basePrompt: PendingPrompt = {
  id: "q1",
  sessionId: "s1",
  method: "select",
  options: ["Yes — run once", "No"],
  createdAt: 1_000,
};

describe("renderPrompt (#1601)", () => {
  it("bolds a single-line title identically to existing behavior", () => {
    const rendered = renderPrompt({ ...basePrompt, method: "confirm", options: ["Yes", "No"] }, "Run rm -rf?");
    assert.ok(rendered.startsWith("**Run rm -rf?**\n\n"));
  });

  it("bolds only the first header line and leaves multi-line fenced blocks untouched", () => {
    const title = [
      "pi-config (#1234)",
      "⚠️ Dangerous statement (of the full command):",
      "",
      "```sh",
      "rm -rf /var/lib/old-data",
      "```",
      "",
      "  rm -rf /var/lib/old-data",
      "    ↳ recursive delete — removes a directory tree",
      "",
      "Allow?",
    ].join("\n");

    const rendered = renderPrompt(basePrompt, title);
    const lines = rendered.split("\n");
    assert.equal(lines[0], "**pi-config (#1234)**");
    assert.equal(lines[1], "⚠️ Dangerous statement (of the full command):");
    assert.ok(rendered.includes("```sh\nrm -rf /var/lib/old-data\n```"));
    assert.ok(!rendered.includes("Allow?**"), "closing bold must not wrap the multi-line body");
    assert.ok(rendered.includes("**1.** Yes — run once"));
    assert.ok(rendered.includes("**2.** No"));
  });

  it("normalizes CRLF line endings without leaving stray carriage returns inside bold markers", () => {
    const rendered = renderPrompt(basePrompt, "pi-config (#42)\r\nLine two\r\nLine three");
    assert.ok(rendered.startsWith("**pi-config (#42)**\nLine two\nLine three\n\n"));
    assert.ok(!rendered.includes("\r"));
  });

  it("falls back to default bold header when title is empty or whitespace", () => {
    const rendered = renderPrompt(basePrompt, "   \n  ");
    assert.ok(rendered.startsWith("**The agent is asking**\n\n"));
  });

  it("preserves long multi-line dangerous-command prompts over 500 chars verbatim", () => {
    const longCommand = `rm -rf /var/backups/${"segment-".repeat(80)}end`;
    assert.ok(longCommand.length > 600);
    const title = `pi-config (#99)\n⚠️ Dangerous statement (of the full command):\n\n\`\`\`sh\n${longCommand}\n\`\`\`\n\nAllow?`;
    const rendered = renderPrompt(basePrompt, title);
    assert.ok(rendered.includes(longCommand), "full command must survive renderPrompt verbatim");
    assert.equal(rendered.split("\n")[0], "**pi-config (#99)**");
  });
});
