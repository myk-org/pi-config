import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  boundToolEndText,
  computeIncrementalDelta,
  createAsyncStreamParser,
  formatStreamChunkText,
  formatToolStartArgs,
  parseAsyncOutputLine,
} from "../../../extensions/orchestrator/async-status-parse.ts";
import { createIncrementalLogReader } from "../../../extensions/orchestrator/async-status-ui.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const textDeltaLine = (delta: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
const thinkingDeltaLine = (delta: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } });
const toolStartLine = (toolName: string, args?: Record<string, unknown>, toolCallId?: string) => JSON.stringify({ type: "tool_execution_start", toolName, ...(args ? { args } : {}), ...(toolCallId ? { toolCallId } : {}) });
const toolUpdateLine = (text: string, toolCallId?: string) => JSON.stringify({ type: "tool_execution_update", ...(toolCallId ? { toolCallId } : {}), partialResult: { content: [{ type: "text", text }] } });
const toolEndLine = (content: Array<{ type?: string; text: string }>, opts?: { isError?: boolean; toolCallId?: string }) => JSON.stringify({ type: "tool_execution_end", isError: opts?.isError ?? false, ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}), result: { content } });

describe("async status parsing, stream deduplication & fallback extraction (#1274, #1611)", () => {
  it("parses JSONL events, formats tool args, bounds oversized tool output, and ignores invalid/toolcall_delta lines", () => {
    assert.equal(parseAsyncOutputLine(textDeltaLine("hello")), "hello");
    assert.equal(parseAsyncOutputLine(thinkingDeltaLine("ponder")), "ponder");
    assert.equal(parseAsyncOutputLine("not-json"), null);
    assert.equal(parseAsyncOutputLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{}" } })), null);

    assert.equal(parseAsyncOutputLine(toolStartLine("bash", { command: "ls" })), "\n→ bash ls");
    assert.equal(parseAsyncOutputLine(toolStartLine("read", { path: "src/app.ts", offset: 10, limit: 50 })), "\n→ read src/app.ts (offset 10, limit 50)");
    assert.equal(parseAsyncOutputLine(toolStartLine("edit", { path: "src/app.ts", edits: [{}, {}] })), "\n→ edit src/app.ts (2 edits)");
    assert.equal(formatToolStartArgs("web_search", { queries: ["q1", "q2", "q3"] }), "q1 (+2)");
    assert.equal(formatToolStartArgs("subagent", { tasks: [{}, {}] }), "2 parallel tasks");
    assert.equal(formatToolStartArgs("subagent", { chain: [{}, {}, {}] }), "3 chain steps");

    assert.equal(parseAsyncOutputLine(toolEndLine([{ text: "l1" }, { text: "l2" }])), "\n✓ l1\nl2");
    const huge = `HEAD_${"x".repeat(1500)}_TAIL_ERR`;
    const boundedEnd = parseAsyncOutputLine(toolEndLine([{ text: huge }], { isError: true }))!;
    assert.ok(boundedEnd.startsWith("\n✗ HEAD_") && boundedEnd.includes("chars omitted") && boundedEnd.includes("_TAIL_ERR") && boundedEnd.length <= 1005);
    assert.ok(boundToolEndText(`START${"a".repeat(1200)}END`, 200).length <= 200);
  });

  it("computes cumulative/rolling deltas and parses concurrent toolCallId streams with thinking separation", () => {
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\nstep 2\n"), { delta: "step 2\n", replaced: false });
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\n"), { delta: "", replaced: false });
    const shared = "S".repeat(80);
    assert.deepEqual(computeIncrementalDelta(`OLD_${shared}`, `${shared}_NEW`), { delta: "_NEW", replaced: false });
    assert.deepEqual(computeIncrementalDelta(`${"P".repeat(100)}SHARED_20_CHARS_HERE`, "SHARED_20_CHARS_HERE_NEW"), { delta: "_NEW", replaced: false });
    assert.deepEqual(computeIncrementalDelta("alpha", "apricot"), { delta: "apricot", replaced: true });

    // Default recovery parser excludes thinking & tool updates
    const recovery = createAsyncStreamParser();
    assert.equal(recovery.parseLine(thinkingDeltaLine("priv")), null);
    assert.equal(recovery.parseLine(toolUpdateLine("stdout")), null);
    assert.equal(recovery.parseLine(textDeltaLine("final"))?.text, "final");

    // Live parser separates thinking -> text cleanly and isolates concurrent toolCallIds
    const live = createAsyncStreamParser({ includeThinking: true, includeToolUpdates: true });
    let out = "";
    for (const l of [thinkingDeltaLine("First "), thinkingDeltaLine("thought."), textDeltaLine("Answer")]) {
      const c = live.parseLine(l); if (c) out += formatStreamChunkText(c, out);
    }
    assert.equal(out, "💭 Thinking:\nFirst thought.\nAnswer");

    assert.equal(live.parseLine(toolUpdateLine("t1\n", "c1"))?.text, "t1\n");
    assert.equal(live.parseLine(toolUpdateLine("t1\n", "c1")), null);
    assert.equal(live.parseLine(toolUpdateLine("t1\nt2\n", "c1"))?.text, "t2\n");
    assert.equal(live.parseLine(toolUpdateLine("other", "c2"))?.text, "other");
    assert.equal(live.parseLine(toolEndLine([{ text: "done" }], { toolCallId: "c1" }))?.text, "✓ done");
    assert.equal(live.parseLine(toolUpdateLine("t1\n", "c1"))?.text, "t1\n");
  });
});

describe("incremental log reader, watcher & OverlayScrollDetail live streaming (#1209, #1611)", () => {
  it("handles split UTF-8 bytes, truncation reset, styling, and deduplicated tool updates", () => {
    const dir = makeTempDir("inc-log-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath, { styleLine: (l, k) => (k === "thinking" ? `<dim>${l}</dim>` : l) });
    assert.equal(reader.readNewContent(), false);

    // Split UTF-8 emoji across two reads
    const emojiBuf = Buffer.from(`${textDeltaLine(" hi 🚀")}\n`, "utf8");
    const split = emojiBuf.indexOf(0xf0) + 2;
    writeFileSync(logPath, `${thinkingDeltaLine("Think")}\n${textDeltaLine("first")}\n`);
    appendFileSync(logPath, emojiBuf.subarray(0, split));
    assert.equal(reader.readNewContent(), true);
    const initialRef = reader.getLines();
    assert.deepEqual(initialRef, ["<dim>💭 Thinking:</dim>", "<dim>Think</dim>", "first"]);

    appendFileSync(logPath, emojiBuf.subarray(split));
    assert.equal(reader.readNewContent(), true);
    assert.equal(reader.getLines().at(-1), "first hi 🚀");
    assert.equal(reader.getLines(), initialRef);

    // Truncation swaps reference & resets parser
    writeFileSync(logPath, `${textDeltaLine("a\nb")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["a", "b"]);
    assert.notEqual(reader.getLines(), initialRef);
  });
});
