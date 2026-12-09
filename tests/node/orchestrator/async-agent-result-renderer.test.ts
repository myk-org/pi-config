/**
 * Unit tests for compact 1-line TUI message rendering of `async-agent-result` (#1454).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertToLlm, CustomMessageComponent, getMarkdownTheme, initTheme, type MessageRenderer, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { registerAsyncAgents, renderAsyncAgentResultMessage, type AsyncAgentResultDetails } from "../../../extensions/orchestrator/async-agents.js";
import { extractSummaryLine, stripAnsiAndControl, type CompactCustomMessage, type CompactMessageRenderOptions } from "../../../extensions/shared/compact-message-renderer.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t, underline: (t: string) => t, strikethrough: (t: string) => t } as unknown as Theme;
const makeOptions = (overrides: Partial<CompactMessageRenderOptions> = {}): CompactMessageRenderOptions => ({
  expanded: false, outputPad: 1, keyText: () => "ctrl+o", keyHint: (_a: any, desc: string) => `ctrl+o ${desc}`, ...overrides,
});
const makeMessage = (content: string, details?: AsyncAgentResultDetails): CompactCustomMessage<AsyncAgentResultDetails> => ({
  role: "custom", customType: "async-agent-result", content, display: true, details, timestamp: Date.now(),
});

describe("async-agent-result compact renderer & Pi E2E (#1454)", () => {
  it("extracts sanitized/capped summaries, registers renderer, and renders collapsed/expanded/legacy/warning states within width", () => {
    assert.equal(extractSummaryLine("\n---\n```\n##   open=1 approved=1\nline2"), "open=1 approved=1");
    assert.equal(extractSummaryLine("\x1b[31m\x1b]0;title\x07Error:\x1b[0m build\x07 failed"), "Error: build failed");
    const capped = extractSummaryLine("a".repeat(200), 40);
    assert.equal(capped.length === 40 && capped.endsWith("…"), true);

    const registered = new Map<string, unknown>();
    withSubagentChildEnv(undefined, () => {
      registerAsyncAgents({ on() {}, registerCommand() {}, registerTool() {}, registerMessageRenderer: (ct: string, r: unknown) => registered.set(ct, r), sendMessage() {}, events: { on: () => () => {}, emit() {} } } as any, () => {});
    });
    assert.equal(registered.get("async-agent-result"), renderAsyncAgentResultMessage);

    // Collapsed width clamping, warning/late badges, custom keyHint, and legacy fallback without details
    const longMsg = makeMessage("body", { displayName: "Cron: Refresh", agent: "worker", status: "complete", durationMs: 37_000, summaryLine: "very long summary output line that definitely exceeds eighty columns easily", warning: "task auto-complete failed", late: true });
    const collapsed = renderAsyncAgentResultMessage(longMsg, makeOptions({ keyHint: (_a: any, d: string) => `alt+e ${d}` }), theme).render(80);
    assert.equal(collapsed.length, 1);
    assert.ok(visibleWidth(collapsed[0]) <= 80);
    assert.match(collapsed[0], /\(alt\+e to expand\)/);

    const legacyMsg = makeMessage("## Async Agent Result: legacy ❌ failed\n\n_(late result — it arrived after the timeout fallback already delivered an empty one)_\n\nTask: c\nDuration: 9s\n\nCrash stack\n\n⚠️ Failed to auto-complete task #4: boom");
    const legLine = renderAsyncAgentResultMessage(legacyMsg, makeOptions(), theme).render(140)[0];
    assert.match(legLine, /✗ legacy \(9s\).*⚠ task auto-complete failed; late/);
  });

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
