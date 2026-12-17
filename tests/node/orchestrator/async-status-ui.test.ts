import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  boundToolEndText,
  computeIncrementalDelta,
  createAsyncStreamParser,
  extractAsyncFallbackOutput,
  formatStreamChunkText,
  formatToolStartArgs,
  parseAsyncOutputLine,
} from "../../../extensions/orchestrator/async-status-parse.ts";
import { createIncrementalLogReader, watchLogFile } from "../../../extensions/orchestrator/async-status-ui.ts";
import { OverlayScrollDetail } from "../../../extensions/orchestrator/overlay-dashboard.ts";
import { fakeTheme, fakeTui } from "../helpers/fake-tui.js";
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

  it("extracts readable fallback output (default, textOnly, mixed crash lines, non-JSON, and maxChars tail)", () => {
    const tail = [
      '{"truncated":', JSON.stringify({ type: "turn_start" }), thinkingDeltaLine("priv"),
      toolStartLine("bash", { command: "npm test" }, "c1"), toolUpdateLine("noisy", "c1"),
      toolEndLine([{ text: "done" }], { toolCallId: "c1" }), textDeltaLine('{"findings":'), textDeltaLine("[]}"),
    ].join("\n");
    assert.equal(extractAsyncFallbackOutput(tail), '→ bash npm test\n✓ done\n{"findings":[]}');
    assert.equal(extractAsyncFallbackOutput(tail, 2000, { textOnly: true }), '{"findings":[]}');
    assert.equal(extractAsyncFallbackOutput([JSON.stringify({ type: "turn_start" })].join("\n")), "");
    assert.match(extractAsyncFallbackOutput([toolStartLine("bash", { command: "pytest" }), "FatalError: OOM"].join("\n")), /FatalError: OOM/);
    assert.equal(extractAsyncFallbackOutput("Fatal: OOM\nstack", 5), "stack");
  });

  it("renders auto_retry_start, failed auto_retry_end, and error/aborted message_end while keeping textOnly clean (#1865)", () => {
    const retryStart = JSON.stringify({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: "502 Bad Gateway",
    });
    const retryEndOk = JSON.stringify({ type: "auto_retry_end", success: true, attempt: 2 });
    const retryEndFail = JSON.stringify({
      type: "auto_retry_end",
      success: false,
      attempt: 3,
      finalError: "502 Bad Gateway",
    });
    const errMsgEnd = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "502 Bad Gateway" },
    });
    const errMsgEndBlank = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error" },
    });
    const abortedMsgEnd = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Stream aborted" },
    });
    const okMsgEnd = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
    });
    const userMsgEnd = JSON.stringify({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "hi" }], stopReason: "error", errorMessage: "ignored" },
    });
    const agentEnd = JSON.stringify({ type: "agent_end", messages: [] });

    assert.equal(parseAsyncOutputLine(retryStart), "\n⟳ Retry 1/3: 502 Bad Gateway");
    assert.equal(parseAsyncOutputLine(retryEndOk), null);
    assert.equal(parseAsyncOutputLine(retryEndFail), "\n✗ Retry failed after 3 attempts: 502 Bad Gateway");
    assert.equal(parseAsyncOutputLine(errMsgEnd), "\n✗ Error: 502 Bad Gateway");
    assert.equal(parseAsyncOutputLine(errMsgEndBlank), "\n✗ Error: Unknown provider error");
    assert.equal(parseAsyncOutputLine(abortedMsgEnd), "\n✗ Aborted: Stream aborted");
    assert.equal(parseAsyncOutputLine(okMsgEnd), null);
    assert.equal(parseAsyncOutputLine(userMsgEnd), null);

    const parser = createAsyncStreamParser();
    assert.deepEqual(parser.parseLine(retryStart), {
      kind: "retry",
      text: "⟳ Retry 1/3: 502 Bad Gateway",
      startNewLine: false,
    });
    assert.equal(parser.parseLine(retryEndOk), null);
    assert.deepEqual(parser.parseLine(errMsgEnd), {
      kind: "error",
      text: "✗ Error: 502 Bad Gateway",
      startNewLine: true,
      isError: true,
    });
    assert.deepEqual(parser.parseLine(retryEndFail), {
      kind: "error",
      text: "✗ Retry failed after 3 attempts: 502 Bad Gateway",
      startNewLine: true,
      isError: true,
    });

    const tail = [retryStart, textDeltaLine('{"findings":[]}'), errMsgEnd, retryEndFail, agentEnd].join("\n");
    assert.equal(
      extractAsyncFallbackOutput(tail),
      [
        "⟳ Retry 1/3: 502 Bad Gateway",
        '{"findings":[]}',
        "✗ Error: 502 Bad Gateway",
        "✗ Retry failed after 3 attempts: 502 Bad Gateway",
        "--- Agent finished ---",
      ].join("\n"),
    );
    // textOnly mode must stay strictly limited to assistant text_delta so reviewer JSON stays valid.
    assert.equal(extractAsyncFallbackOutput(tail, 2000, { textOnly: true }), '{"findings":[]}');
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

  it("watches log appends, disposes idempotently, fails softly on missing dir, and auto-follows/pauses scroll detail", async () => {
    const dir = makeTempDir("watch-scroll-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    writeFileSync(logPath, "");

    // Missing dir fails softly
    watchLogFile("/nonexistent-pi-test-dir-1611/output.log", () => {})();

    let watchCalls = 0;
    const stop = watchLogFile(logPath, () => { watchCalls++; }, { debounceMs: 10 });
    try {
      appendFileSync(logPath, `${textDeltaLine("hello")}\n`);
      const dl = Date.now() + 1500;
      while (watchCalls === 0 && Date.now() < dl) await new Promise((r) => setTimeout(r, 15));
      assert.ok(watchCalls >= 1);
    } finally { stop(); stop(); }
    const countAfterStop = watchCalls;
    appendFileSync(logPath, `${textDeltaLine("after")}\n`);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(watchCalls, countAfterStop);

    // OverlayScrollDetail followTail, manual Home pause, End resume, and idempotent dispose
    const scrollLog = join(dir, "scroll.log");
    writeFileSync(scrollLog, `${Array.from({ length: 10 }, (_, i) => textDeltaLine(`line-${i}\n`)).join("\n")}\n`);
    const reader = createIncrementalLogReader(scrollLog);
    let disposed = 0;
    const detail = new OverlayScrollDetail(
      fakeTui({ rows: 14 }), fakeTheme(),
      { followTail: true, footerHints: "Esc", tickMs: 60_000, pollMs: 60_000, onPoll: reader.readNewContent, onDispose: () => { disposed++; }, getHeader: () => "h", getBodyLines: () => reader.getLines() },
      () => {},
    );
    try {
      detail.render(80);
      appendFileSync(scrollLog, `${textDeltaLine("tail-1\n")}\n`);
      detail.pollNow();
      assert.ok(detail.render(80).some((l) => l.includes("tail-1")));

      // Home pauses auto-follow; End re-engages
      detail.handleInput("\x1b[H");
      assert.ok(detail.render(80).some((l) => l.includes("line-0")));
      appendFileSync(scrollLog, `${textDeltaLine("tail-2\n")}\n`);
      detail.pollNow();
      assert.ok(!detail.render(80).some((l) => l.includes("tail-2")));

      detail.handleInput("\x1b[F");
      assert.ok(detail.render(80).some((l) => l.includes("tail-2")));
    } finally {
      detail.dispose();
      detail.dispose();
    }
    assert.equal(disposed, 1);
  });
});
