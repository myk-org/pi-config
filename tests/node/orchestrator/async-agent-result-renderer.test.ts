/**
 * Unit tests for compact 1-line TUI message rendering of `async-agent-result` (#1454).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertToLlm, CustomMessageComponent, getMarkdownTheme, initTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { renderAsyncAgentResultMessage, type AsyncAgentResultDetails } from "../../../extensions/orchestrator/async-agents.js";
import { stripAnsiAndControl, type CompactCustomMessage } from "../../../extensions/shared/compact-message-renderer.js";

const makeMessage = (content: string, details?: AsyncAgentResultDetails): CompactCustomMessage<AsyncAgentResultDetails> => ({
  role: "custom", customType: "async-agent-result", content, display: true, details, timestamp: Date.now(),
});

describe("async-agent-result compact renderer & Pi E2E (#1454)", () => {

  it("renders collapsed/expanded via Pi CustomMessageComponent and preserves exact LLM content through convertToLlm", () => {
    initTheme();
    const content = "## Async Agent Result: worker ✅ completed\n\nTask: check\nDuration: 5.0s\n\n- item one\n- item two";
    const msg = makeMessage(content, { displayName: "worker", agent: "worker", status: "complete", durationMs: 5_000, summaryLine: "item one" });

    const comp = new CustomMessageComponent(msg, renderAsyncAgentResultMessage as MessageRenderer, getMarkdownTheme(), 1);
    const collapsed = comp.render(100).map((l) => stripAnsiAndControl(l).trimEnd()).filter(Boolean);
    assert.equal(collapsed.length, 1);
    assert.match(collapsed[0], /✓ worker \(5\.0s\) — item one  \(ctrl\+o to expand\)/);

    comp.setExpanded(true);
    const expanded = comp.render(100).map((l) => stripAnsiAndControl(l)).join("\n");
    assert.match(expanded, /\[async-agent-result\].*Async Agent Result: worker ✅ completed.*item two/s);
    assert.equal(expanded.includes("## Async Agent Result:"), false);

    const llmBlock = convertToLlm([msg])[0].content;
    assert.equal(Array.isArray(llmBlock) && llmBlock[0]?.type === "text" ? llmBlock[0].text : "", content);
  });
});
