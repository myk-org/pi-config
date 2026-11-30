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
import {
  createIncrementalLogReader,
  watchLogFile,
} from "../../../extensions/orchestrator/async-status-ui.ts";
import { OverlayScrollDetail } from "../../../extensions/orchestrator/overlay-dashboard.ts";
import { fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function textDeltaLine(delta: string): string {
  return JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta },
  });
}

function thinkingDeltaLine(delta: string): string {
  return JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta },
  });
}

function toolStartLine(toolName: string, args?: Record<string, unknown>, toolCallId?: string): string {
  return JSON.stringify({
    type: "tool_execution_start",
    toolName,
    ...(args ? { args } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  });
}

function toolUpdateLine(text: string, toolCallId?: string): string {
  return JSON.stringify({
    type: "tool_execution_update",
    ...(toolCallId ? { toolCallId } : {}),
    partialResult: { content: [{ type: "text", text }] },
  });
}

function toolEndLine(
  content: Array<{ type?: string; text: string }>,
  opts?: { isError?: boolean; toolCallId?: string; fullOutputError?: string },
): string {
  return JSON.stringify({
    type: "tool_execution_end",
    isError: opts?.isError ?? false,
    ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
    result: {
      content,
      ...(opts?.fullOutputError ? { details: { fullOutputError: opts.fullOutputError } } : {}),
    },
  });
}

function makeLiveScrollHarness(initialLines: string[], rows = 14) {
  const dir = makeTempDir("detail-live-");
  tempDirs.push(dir);
  const logPath = join(dir, "output.log");
  writeFileSync(logPath, `${initialLines.join("\n")}\n`);
  const reader = createIncrementalLogReader(logPath);
  let disposed = 0;
  const detail = new OverlayScrollDetail(
    fakeTui({ rows }),
    fakeTheme(),
    {
      followTail: true,
      footerHints: "Esc back",
      tickMs: 60_000,
      pollMs: 60_000,
      onPoll: reader.readNewContent,
      onDispose: () => { disposed++; },
      getHeader: () => "header",
      getBodyLines: () => reader.getLines(),
    },
    () => {},
  );
  return { logPath, detail, getDisposed: () => disposed };
}

describe("parseAsyncOutputLine", () => {
  it("extracts text_delta", () => {
    assert.equal(parseAsyncOutputLine(textDeltaLine("hello")), "hello");
  });

  it("extracts thinking_delta", () => {
    assert.equal(parseAsyncOutputLine(thinkingDeltaLine("pondering")), "pondering");
  });

  it("formats tool_execution_start with rich arguments", () => {
    assert.equal(parseAsyncOutputLine(toolStartLine("bash", { command: "ls" })), "\n→ bash ls");
    assert.equal(
      parseAsyncOutputLine(toolStartLine("read", { path: "src/app.ts", offset: 10, limit: 50 })),
      "\n→ read src/app.ts (offset 10, limit 50)",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("edit", { path: "src/app.ts", edits: [{}, {}] })),
      "\n→ edit src/app.ts (2 edits)",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("trail_find_all", { pattern: "foo", path: "extensions/" })),
      "\n→ trail_find_all foo in extensions/",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("trail_find_code", { query: "live log streaming" })),
      "\n→ trail_find_code live log streaming",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("fetch_content", { url: "https://example.com/docs" })),
      "\n→ fetch_content https://example.com/docs",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("coms_send", { target: "pi-config", prompt: "done" })),
      "\n→ coms_send pi-config done",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("subagent", { agent: "ts-expert", task: "fix parser" })),
      "\n→ subagent ts-expert: fix parser",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("codemode", { code: "// comment\nconst x = await tools.TaskList({});" })),
      "\n→ codemode const x = await tools.TaskList({});",
    );
    assert.equal(
      parseAsyncOutputLine(toolStartLine("daemon_manage", { action: "status", name: "pidash" })),
      "\n→ daemon_manage status pidash",
    );
  });

  it("joins multi-part tool_execution_end text blocks", () => {
    const end = parseAsyncOutputLine(toolEndLine([{ text: "line 1" }, { type: "text", text: "line 2" }]));
    assert.equal(end, "\n✓ line 1\nline 2");
  });

  it("retains tool_execution_end output up to 1000 characters without truncating", () => {
    const medium = "M".repeat(600);
    assert.equal(parseAsyncOutputLine(toolEndLine([{ text: medium }])), `\n✓ ${medium}`);
  });

  it("bounds oversized tool_execution_end output while preserving head and tail markers", () => {
    const huge = `HEAD_MARKER_${"x".repeat(1500)}_TAIL_ERROR_MARKER`;
    const end = parseAsyncOutputLine(toolEndLine([{ text: huge }], { isError: true }));
    assert.ok(end);
    assert.ok(end.startsWith("\n✗ HEAD_MARKER_"));
    assert.ok(end.includes("chars omitted"));
    assert.ok(end.includes("_TAIL_ERROR_MARKER"));
    assert.ok(end.length <= 1005);
  });

  it("rejects toolcall_delta events", () => {
    const toolcallDelta = JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_delta", delta: '{"command":"rm"}' },
    });
    assert.equal(parseAsyncOutputLine(toolcallDelta), null);
  });

  it("returns null for invalid JSON", () => {
    assert.equal(parseAsyncOutputLine("not-json"), null);
  });
});

describe("formatToolStartArgs", () => {
  it("formats array queries/urls, parallel/chain subagents, tasks, and fallback fields", () => {
    assert.equal(formatToolStartArgs("web_search", { queries: ["q1", "q2", "q3"] }), "q1 (+2)");
    assert.equal(formatToolStartArgs("fetch_content", { urls: ["https://a.test", "https://b.test"] }), "https://a.test (+1)");
    assert.equal(formatToolStartArgs("subagent", { tasks: [{}, {}] }), "2 parallel tasks");
    assert.equal(formatToolStartArgs("subagent", { chain: [{}, {}, {}] }), "3 chain steps");
    assert.equal(formatToolStartArgs("TaskUpdate", { taskId: "5", subject: "Finish docs" }), "#5 Finish docs");
    assert.equal(formatToolStartArgs("custom", { branch: "main" }), "branch=main");
  });
});

describe("boundToolEndText", () => {
  it("keeps opening and closing context within the character budget", () => {
    const raw = `START${"a".repeat(1200)}END`;
    const bounded = boundToolEndText(raw, 200);
    assert.ok(bounded.length <= 200);
    assert.ok(bounded.startsWith("START"));
    assert.ok(bounded.endsWith("END"));
    assert.match(bounded, /chars omitted/);
  });
});

describe("computeIncrementalDelta", () => {
  it("emits only the newly appended suffix for cumulative snapshots", () => {
    assert.deepEqual(computeIncrementalDelta(undefined, "step 1\n"), { delta: "step 1\n", replaced: false });
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\nstep 2\n"), { delta: "step 2\n", replaced: false });
  });

  it("suppresses identical consecutive snapshots", () => {
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\n"), { delta: "", replaced: false });
  });

  it("deduplicates long rolling tails sharing 64+ characters", () => {
    const longShared = "S".repeat(80);
    assert.deepEqual(
      computeIncrementalDelta(`OLD_${longShared}`, `${longShared}_NEW`),
      { delta: "_NEW", replaced: false },
    );
  });

  it("deduplicates short rolling tails (< 64 chars overlap) even when previous buffer is >= 64 chars", () => {
    const longPrefix = "P".repeat(100);
    assert.deepEqual(
      computeIncrementalDelta(`${longPrefix}SHARED_20_CHARS_HERE`, "SHARED_20_CHARS_HERE_NEW"),
      { delta: "_NEW", replaced: false },
    );
    assert.deepEqual(computeIncrementalDelta("a\nb\n", "b\nc\n"), { delta: "c\n", replaced: false });
  });

  it("marks disjoint replacements without eating accidental 1-char overlaps", () => {
    assert.deepEqual(computeIncrementalDelta("alpha", "apricot"), { delta: "apricot", replaced: true });
  });
});

describe("createAsyncStreamParser (#1611)", () => {
  it("excludes thinking_delta and tool_execution_update by default for recovery callers", () => {
    const parser = createAsyncStreamParser();
    assert.equal(parser.parseLine(thinkingDeltaLine("private reasoning")), null);
    assert.equal(parser.parseLine(toolUpdateLine("noisy stdout")), null);
    assert.equal(parser.parseLine(textDeltaLine("final text"))?.text, "final text");
  });

  it("separates thinking_delta from subsequent text_delta with a single newline (no extra blank line)", () => {
    const parser = createAsyncStreamParser({ includeThinking: true, includeToolUpdates: true });
    let out = "";
    for (const line of [thinkingDeltaLine("First "), thinkingDeltaLine("thought."), textDeltaLine("Answer "), textDeltaLine("here.")]) {
      const chunk = parser.parseLine(line);
      if (chunk) out += formatStreamChunkText(chunk, out);
    }
    assert.equal(out, "💭 Thinking:\nFirst thought.\nAnswer here.");
  });

  it("suppresses duplicate tool_execution_update snapshots and emits only new cumulative deltas", () => {
    const parser = createAsyncStreamParser({ includeThinking: true, includeToolUpdates: true });
    assert.equal(parser.parseLine(toolStartLine("bash", { command: "pytest" }, "c1"))?.text, "→ bash pytest");
    assert.deepEqual(parser.parseLine(toolUpdateLine("test 1 ok\n", "c1")), {
      kind: "tool_update",
      text: "test 1 ok\n",
      startNewLine: true,
    });
    assert.equal(parser.parseLine(toolUpdateLine("test 1 ok\n", "c1")), null);
    assert.deepEqual(parser.parseLine(toolUpdateLine("test 1 ok\ntest 2 ok\n", "c1")), {
      kind: "tool_update",
      text: "test 2 ok\n",
      startNewLine: false,
    });
  });

  it("isolates concurrent toolCallId update streams and resets state on tool_execution_end", () => {
    const parser = createAsyncStreamParser({ includeThinking: true, includeToolUpdates: true });
    assert.equal(parser.parseLine(toolUpdateLine("tool one", "c1"))?.text, "tool one");
    assert.deepEqual(parser.parseLine(toolUpdateLine("tool two", "c2")), {
      kind: "tool_update",
      text: "tool two",
      startNewLine: true,
    });
    assert.equal(parser.parseLine(toolEndLine([{ text: "done" }], { toolCallId: "c1" }))?.text, "✓ done");
    assert.deepEqual(parser.parseLine(toolUpdateLine("tool one", "c1")), {
      kind: "tool_update",
      text: "tool one",
      startNewLine: true,
    });
  });
});

describe("extractAsyncFallbackOutput (#1274 & #1611)", () => {
  it("extracts readable text from JSONL tail without raw JSON envelopes", () => {
    const tail = [
      '{"truncated_leading_line":',
      JSON.stringify({ type: "turn_start" }),
      textDeltaLine("Partial "),
      textDeltaLine("answer"),
      toolStartLine("bash", { command: "git status" }),
      toolEndLine([{ text: "clean" }]),
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail);
    assert.equal(out, "Partial answer\n→ bash git status\n✓ clean");
    assert.doesNotMatch(out, /assistantMessageEvent/);
  });

  it("excludes thinking_delta and intermediate tool_execution_update from default crash/kill fallback", () => {
    const tail = [
      thinkingDeltaLine("Internal chain of thought"),
      toolStartLine("bash", { command: "npm test" }, "call-1"),
      toolUpdateLine("noisy live stdout\n", "call-1"),
      toolEndLine([{ text: "done" }], { toolCallId: "call-1" }),
      textDeltaLine("All green"),
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail);
    assert.equal(out, "→ bash npm test\n✓ done\nAll green");
  });

  it("returns empty string without leaking raw envelopes when JSONL has only non-display events", () => {
    const tail = [
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({ type: "message_start" }),
      JSON.stringify({ type: "turn_end" }),
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail);
    assert.equal(out, "");
  });

  it("preserves plain-text crash lines mixed with parsed JSONL events", () => {
    const tail = [
      toolStartLine("bash", { command: "pytest" }),
      "FatalError: heap out of memory",
      "    at allocate (runner.js:42)",
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail);
    assert.match(out, /→ bash pytest/);
    assert.match(out, /FatalError: heap out of memory/);
    assert.match(out, /at allocate \(runner\.js:42\)/);
  });

  it("extracts pure assistant text deltas with textOnly option ignoring thinking and tool annotations", () => {
    const tail = [
      thinkingDeltaLine("Internal reasoning that must not leak into JSON"),
      toolStartLine("bash", { command: "git diff" }, "c1"),
      toolUpdateLine("diff output", "c1"),
      toolEndLine([{ text: "ok" }], { toolCallId: "c1" }),
      textDeltaLine('{"findings":'),
      textDeltaLine("[]}"),
      JSON.stringify({ type: "agent_end" }),
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail, 2000, { textOnly: true });
    assert.equal(out, '{"findings":[]}');
    assert.deepEqual(JSON.parse(out), { findings: [] });
  });

  it("falls back to raw stdoutTail slice for non-JSON crash output", () => {
    const crash = "Fatal: out of memory\nstack line 1\nstack line 2";
    assert.equal(extractAsyncFallbackOutput(crash), crash);
    assert.equal(extractAsyncFallbackOutput(crash, 12), crash.slice(-12));
  });

  it("truncates long extracted output to maxChars keeping the newest tail", () => {
    const tail = [textDeltaLine("A".repeat(80)), textDeltaLine("B".repeat(40))].join("\n");
    const out = extractAsyncFallbackOutput(tail, 50);
    assert.equal(out.length, 50);
    assert.equal(out, "A".repeat(10) + "B".repeat(40));
  });
});

describe("createIncrementalLogReader (#1209 & #1611)", () => {
  it("concatenates streamed text_delta chunks inline across polls including split UTF-8 bytes", () => {
    const dir = makeTempDir("inc-log-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath);

    assert.equal(reader.readNewContent(), false);
    assert.deepEqual(reader.getLines(), []);

    const fullWithEmoji = `${textDeltaLine(" hi 🚀")}\n`;
    const emojiBuf = Buffer.from(fullWithEmoji, "utf8");
    const splitPoint = emojiBuf.indexOf(0xf0) + 2;
    writeFileSync(logPath, `${textDeltaLine("first")}\n`);
    appendFileSync(logPath, emojiBuf.subarray(0, splitPoint));

    assert.equal(reader.readNewContent(), true);
    const initialRef = reader.getLines();
    assert.deepEqual(initialRef, ["first"]);
    assert.equal(reader.readNewContent(), false);

    appendFileSync(logPath, emojiBuf.subarray(splitPoint));
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["first hi 🚀"]);
    assert.equal(reader.getLines(), initialRef);
  });

  it("starts a new line on explicit newlines inside text_delta", () => {
    const dir = makeTempDir("inc-nl-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath);

    writeFileSync(logPath, `${textDeltaLine("line one\nline two")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["line one", "line two"]);
  });

  it("swaps array reference and resets parser state when output.log is truncated", () => {
    const dir = makeTempDir("inc-trunc-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath);

    writeFileSync(
      logPath,
      `${textDeltaLine("longer initial content ".repeat(10))}\n`,
    );
    assert.equal(reader.readNewContent(), true);
    const beforeResetRef = reader.getLines();

    writeFileSync(logPath, `${textDeltaLine("a\nb")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["a", "b"]);
    assert.notEqual(reader.getLines(), beforeResetRef);
  });

  it("renders thinking_delta, deduplicated tool_execution_update, rich tool args, and clean block boundaries", () => {
    const dir = makeTempDir("inc-stream-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath);

    writeFileSync(
      logPath,
      [
        thinkingDeltaLine("Let me "),
        thinkingDeltaLine("inspect "),
        thinkingDeltaLine("the file."),
        textDeltaLine("Reading "),
        textDeltaLine("now.\n"),
        toolStartLine("read", { path: "src/main.ts", offset: 1, limit: 40 }, "t1"),
        toolEndLine([{ text: "export const x = 1;" }], { toolCallId: "t1" }),
        toolStartLine("bash", { command: "npm test" }, "t2"),
        toolUpdateLine("pass 1\n", "t2"),
        toolUpdateLine("pass 1\npass 2\n", "t2"),
        toolUpdateLine("pass 1\npass 2\n", "t2"),
        toolEndLine([{ text: "2 passed" }], { toolCallId: "t2" }),
        textDeltaLine("All "),
        textDeltaLine("done!"),
        JSON.stringify({ type: "agent_end" }),
      ].join("\n") + "\n",
    );

    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), [
      "💭 Thinking:",
      "Let me inspect the file.",
      "Reading now.",
      "→ read src/main.ts (offset 1, limit 40)",
      "✓ export const x = 1;",
      "→ bash npm test",
      "pass 1",
      "pass 2",
      "✓ 2 passed",
      "All done!",
      "--- Agent finished ---",
    ]);
  });

  it("re-styles the full line when inline tokens append onto a styled thinking line", () => {
    const dir = makeTempDir("inc-style-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath, {
      styleLine: (line, kind) => (kind === "thinking" ? `<dim>${line}</dim>` : line),
    });

    writeFileSync(logPath, `${thinkingDeltaLine("Hel")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["<dim>💭 Thinking:</dim>", "<dim>Hel</dim>"]);

    appendFileSync(logPath, `${thinkingDeltaLine("lo")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["<dim>💭 Thinking:</dim>", "<dim>Hello</dim>"]);
  });
});

describe("watchLogFile (#1611)", () => {
  it("notifies when output.log is appended", async () => {
    const dir = makeTempDir("watch-log-notify-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    writeFileSync(logPath, "");

    let calls = 0;
    const stop = watchLogFile(logPath, () => { calls++; }, { debounceMs: 10 });
    try {
      appendFileSync(logPath, `${textDeltaLine("hello")}\n`);
      const deadline = Date.now() + 1500;
      while (calls === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(calls >= 1, "fs.watch should trigger callback when output.log is appended");
    } finally {
      stop();
    }
  });

  it("stops notifying after idempotent dispose", async () => {
    const dir = makeTempDir("watch-log-dispose-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    writeFileSync(logPath, "");

    let calls = 0;
    const stop = watchLogFile(logPath, () => { calls++; }, { debounceMs: 10 });
    stop();
    stop();

    appendFileSync(logPath, `${textDeltaLine("after dispose")}\n`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, 0, "disposed watcher must not fire");
  });

  it("fails softly when parent directory does not exist", () => {
    const stop = watchLogFile("/nonexistent-pi-test-dir-1611/output.log", () => {});
    assert.equal(typeof stop, "function");
    stop();
  });
});

describe("OverlayScrollDetail live streaming integration (#1611)", () => {
  it("renders inline tokens appended onto the active line on pollNow()", () => {
    const h = makeLiveScrollHarness([textDeltaLine("stream: Hel")]);
    try {
      assert.ok(h.detail.render(80).some((l) => l.includes("stream: Hel")));
      appendFileSync(h.logPath, `${textDeltaLine("lo world")}\n`);
      h.detail.pollNow();
      assert.ok(h.detail.render(80).some((l) => l.includes("stream: Hello world")));
    } finally {
      h.detail.dispose();
    }
  });

  it("auto-follows newly streamed lines while pinned to bottom", () => {
    const seed = Array.from({ length: 10 }, (_, i) => textDeltaLine(`line-${i}\n`));
    const h = makeLiveScrollHarness(seed, 14);
    try {
      h.detail.render(80);
      appendFileSync(h.logPath, `${textDeltaLine("newest-tail-line\n")}\n`);
      h.detail.pollNow();
      assert.ok(h.detail.render(80).some((l) => l.includes("newest-tail-line")));
    } finally {
      h.detail.dispose();
    }
  });

  it("preserves manual scroll-up position when new lines stream in", () => {
    const seed = Array.from({ length: 10 }, (_, i) => textDeltaLine(`line-${i}\n`));
    const h = makeLiveScrollHarness(seed, 14);
    try {
      h.detail.render(80);
      h.detail.handleInput("\x1b[H"); // Home
      const atTop = h.detail.render(80);
      assert.ok(atTop.some((l) => l.includes("line-0")));

      appendFileSync(h.logPath, `${textDeltaLine("new-tail-line\n")}\n`);
      h.detail.pollNow();
      const stillAtTop = h.detail.render(80);
      assert.ok(stillAtTop.some((l) => l.includes("line-0")));
      assert.ok(!stillAtTop.some((l) => l.includes("new-tail-line")));
    } finally {
      h.detail.dispose();
    }
  });

  it("re-engages auto-follow when user presses End", () => {
    const seed = Array.from({ length: 10 }, (_, i) => textDeltaLine(`line-${i}\n`));
    const h = makeLiveScrollHarness(seed, 14);
    try {
      h.detail.render(80);
      h.detail.handleInput("\x1b[H"); // Home
      h.detail.render(80);

      appendFileSync(h.logPath, `${textDeltaLine("bottom-line\n")}\n`);
      h.detail.pollNow();
      h.detail.handleInput("\x1b[F"); // End
      assert.ok(h.detail.render(80).some((l) => l.includes("bottom-line")));
    } finally {
      h.detail.dispose();
    }
  });

  it("invokes onDispose exactly once across repeated dispose() calls", () => {
    const h = makeLiveScrollHarness([textDeltaLine("hello")]);
    h.detail.dispose();
    h.detail.dispose();
    assert.equal(h.getDisposed(), 1);
  });
});
