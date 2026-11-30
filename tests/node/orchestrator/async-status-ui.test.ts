import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  boundToolEndText,
  computeIncrementalDelta,
  createAsyncStreamParser,
  extractAsyncFallbackOutput,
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

describe("parseAsyncOutputLine", () => {
  it("extracts text_delta and thinking_delta", () => {
    assert.equal(parseAsyncOutputLine(textDeltaLine("hello")), "hello");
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

  it("formats tool_execution_end with multi-part blocks and bounded head+tail up to 1000 chars", () => {
    const shortEnd = parseAsyncOutputLine(
      toolEndLine([{ text: "line 1" }, { type: "text", text: "line 2" }]),
    );
    assert.equal(shortEnd, "\n✓ line 1\nline 2");

    const medium = "M".repeat(600);
    const mediumEnd = parseAsyncOutputLine(toolEndLine([{ text: medium }]));
    assert.equal(mediumEnd, `\n✓ ${medium}`);

    const huge = `HEAD_MARKER_${"x".repeat(1500)}_TAIL_ERROR_MARKER`;
    const hugeEnd = parseAsyncOutputLine(toolEndLine([{ text: huge }], { isError: true }));
    assert.ok(hugeEnd);
    assert.ok(hugeEnd.startsWith("\n✗ HEAD_MARKER_"));
    assert.ok(hugeEnd.includes("chars omitted"));
    assert.ok(hugeEnd.includes("_TAIL_ERROR_MARKER"));
    assert.ok(hugeEnd.length <= 1005);
  });

  it("rejects toolcall_delta and invalid JSON", () => {
    const toolcallDelta = JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_delta", delta: '{"command":"rm"}' },
    });
    assert.equal(parseAsyncOutputLine(toolcallDelta), null);
    assert.equal(parseAsyncOutputLine("not-json"), null);
  });
});

describe("formatToolStartArgs & boundToolEndText & computeIncrementalDelta", () => {
  it("handles urls/queries arrays, parallel/chain subagents, and fallback fields", () => {
    assert.equal(formatToolStartArgs("web_search", { queries: ["q1", "q2", "q3"] }), "q1 (+2)");
    assert.equal(formatToolStartArgs("fetch_content", { urls: ["https://a.test", "https://b.test"] }), "https://a.test (+1)");
    assert.equal(formatToolStartArgs("subagent", { tasks: [{}, {}] }), "2 parallel tasks");
    assert.equal(formatToolStartArgs("subagent", { chain: [{}, {}, {}] }), "3 chain steps");
    assert.equal(formatToolStartArgs("TaskUpdate", { taskId: "5", subject: "Finish docs" }), "#5 Finish docs");
    assert.equal(formatToolStartArgs("custom", { branch: "main" }), "branch=main");
  });

  it("deduplicates cumulative, duplicate, rolling-tail, and disjoint tool updates", () => {
    assert.deepEqual(computeIncrementalDelta(undefined, "step 1\n"), { delta: "step 1\n", replaced: false });
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\n"), { delta: "", replaced: false });
    assert.deepEqual(computeIncrementalDelta("step 1\n", "step 1\nstep 2\n"), { delta: "step 2\n", replaced: false });
    assert.deepEqual(computeIncrementalDelta("a\nb\n", "b\nc\n"), { delta: "c\n", replaced: false });

    const longShared = "S".repeat(80);
    assert.deepEqual(
      computeIncrementalDelta(`OLD_${longShared}`, `${longShared}_NEW`),
      { delta: "_NEW", replaced: false },
    );
    assert.deepEqual(computeIncrementalDelta("alpha", "omega"), { delta: "omega", replaced: true });
  });

  it("preserves exact omitted count in boundToolEndText", () => {
    const raw = `START${"a".repeat(1200)}END`;
    const bounded = boundToolEndText(raw, 200);
    assert.ok(bounded.length <= 200);
    assert.ok(bounded.startsWith("START"));
    assert.ok(bounded.endsWith("END"));
    assert.match(bounded, /chars omitted/);
  });
});

describe("createAsyncStreamParser (#1611)", () => {
  it("streams thinking_delta with header on transition and separates thinking -> text cleanly", () => {
    const parser = createAsyncStreamParser();
    assert.deepEqual(parser.parseLine(thinkingDeltaLine("First ")), {
      kind: "thinking",
      text: "💭 Thinking:\nFirst ",
      startNewLine: false,
    });
    assert.deepEqual(parser.parseLine(thinkingDeltaLine("thought.")), {
      kind: "thinking",
      text: "thought.",
      startNewLine: false,
    });
    assert.deepEqual(parser.parseLine(textDeltaLine("Answer ")), {
      kind: "text",
      text: "\nAnswer ",
      startNewLine: true,
    });
    assert.deepEqual(parser.parseLine(textDeltaLine("here.")), {
      kind: "text",
      text: "here.",
      startNewLine: false,
    });
  });

  it("deduplicates cumulative tool_execution_update chunks per toolCallId and resets on tool_execution_end", () => {
    const parser = createAsyncStreamParser();
    assert.equal(parser.parseLine(toolStartLine("bash", { command: "pytest" }, "c1"))?.text, "→ bash pytest");
    assert.deepEqual(parser.parseLine(toolUpdateLine("test 1 ok\n", "c1")), {
      kind: "tool_update",
      text: "test 1 ok\n",
      startNewLine: true,
    });
    // Exact duplicate is suppressed
    assert.equal(parser.parseLine(toolUpdateLine("test 1 ok\n", "c1")), null);
    // Cumulative update emits ONLY the newly appended delta inline
    assert.deepEqual(parser.parseLine(toolUpdateLine("test 1 ok\ntest 2 ok\n", "c1")), {
      kind: "tool_update",
      text: "test 2 ok\n",
      startNewLine: false,
    });
    // Separate toolCallId starts its own stream cleanly
    assert.deepEqual(parser.parseLine(toolUpdateLine("other tool", "c2")), {
      kind: "tool_update",
      text: "other tool",
      startNewLine: true,
    });
    assert.equal(parser.parseLine(toolEndLine([{ text: "2 passed" }], { toolCallId: "c1" }))?.text, "✓ 2 passed");
    // After tool_execution_end cleared c1 state, a later c1 update emits fresh
    assert.deepEqual(parser.parseLine(toolUpdateLine("test 1 ok\n", "c1")), {
      kind: "tool_update",
      text: "test 1 ok\n",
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

  it("deduplicates cumulative tool_execution_update and labels thinking_delta in default mode", () => {
    const tail = [
      thinkingDeltaLine("Check "),
      thinkingDeltaLine("tests."),
      toolStartLine("bash", { command: "npm test" }, "call-1"),
      toolUpdateLine("run 1\n", "call-1"),
      toolUpdateLine("run 1\nrun 2\n", "call-1"),
      toolEndLine([{ text: "done" }], { toolCallId: "call-1" }),
      textDeltaLine("All green"),
    ].join("\n");

    const out = extractAsyncFallbackOutput(tail);
    assert.equal(out.match(/run 1/g)?.length, 1, "cumulative update must not repeat earlier chunks");
    assert.ok(out.includes("💭 Thinking:\nCheck tests."));
    assert.ok(out.includes("run 2"));
    assert.ok(out.includes("All green"));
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
  it("concatenates streamed text_delta tokens inline without 1-token-per-line splitting and handles split UTF-8 + truncation", () => {
    const dir = makeTempDir("inc-log-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");
    const reader = createIncrementalLogReader(logPath);

    // Missing file returns false without throwing
    assert.equal(reader.readNewContent(), false);
    assert.deepEqual(reader.getLines(), []);

    // First write: complete line + partial UTF-8 sequence split mid-character
    const fullWithEmoji = `${textDeltaLine(" hi 🚀")}\n`;
    const emojiBuf = Buffer.from(fullWithEmoji, "utf8");
    const splitPoint = emojiBuf.indexOf(0xf0) + 2; // middle of 4-byte UTF-8 rocket
    writeFileSync(logPath, `${textDeltaLine("first")}\n`);
    appendFileSync(logPath, emojiBuf.subarray(0, splitPoint));

    assert.equal(reader.readNewContent(), true);
    const beforeResetRef = reader.getLines();
    assert.deepEqual(beforeResetRef, ["first"]);

    // Unchanged size returns false
    assert.equal(reader.readNewContent(), false);

    // Append remaining UTF-8 bytes — concatenates inline onto the current line
    appendFileSync(logPath, emojiBuf.subarray(splitPoint));
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["first hi 🚀"]);
    assert.equal(reader.getLines(), beforeResetRef);

    // Explicit newline inside text_delta starts a new line cleanly
    appendFileSync(logPath, `${textDeltaLine("!\nsecond line")}\n`);
    assert.equal(reader.readNewContent(), true);
    assert.deepEqual(reader.getLines(), ["first hi 🚀!", "second line"]);

    // Truncation/rewrite swaps in a new array reference and resets parser state
    writeFileSync(logPath, `${textDeltaLine("a\n")}\n${textDeltaLine("b")}\n`);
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
      "",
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
  it("notifies on log append and stops cleanly on dispose with no leaked events", async () => {
    const dir = makeTempDir("watch-log-");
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
      stop(); // idempotent
    }

    const callsAfterDispose = calls;
    appendFileSync(logPath, `${textDeltaLine("after dispose")}\n`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, callsAfterDispose, "disposed watcher must not fire again");
  });

  it("fails softly when parent directory does not exist", () => {
    const stop = watchLogFile("/nonexistent-pi-test-dir-1611/output.log", () => {});
    assert.equal(typeof stop, "function");
    stop();
  });
});

describe("OverlayScrollDetail live streaming integration (#1611)", () => {
  it("updates wrapped inline tokens, follows tail at bottom, preserves manual scroll-up, and runs onDispose", () => {
    const dir = makeTempDir("detail-live-");
    tempDirs.push(dir);
    const logPath = join(dir, "output.log");

    // Seed enough lines to exceed a 14-row terminal viewHeight (14 - 8 = 6 visible rows)
    const initial = Array.from({ length: 10 }, (_, i) => textDeltaLine(`line-${i}\n`)).join("\n");
    writeFileSync(logPath, `${initial}\n${textDeltaLine("stream: Hel")}\n`);

    const reader = createIncrementalLogReader(logPath);
    const tui = fakeTui({ rows: 14 });
    const theme = fakeTheme();
    let disposed = 0;
    const detail = new OverlayScrollDetail(
      tui,
      theme,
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

    try {
      const frame1 = detail.render(80);
      assert.ok(frame1.some((l) => l.includes("stream: Hel")));

      // Inline token appended onto the same last line updates immediately via pollNow()
      appendFileSync(logPath, `${textDeltaLine("lo world")}\n`);
      detail.pollNow();
      const frame2 = detail.render(80);
      assert.ok(frame2.some((l) => l.includes("stream: Hello world")));

      // User scrolls up to top — subsequent streamed lines must NOT yank viewport back to bottom
      detail.handleInput("\x1b[H"); // Home
      const scrolledTop = detail.render(80);
      assert.ok(scrolledTop.some((l) => l.includes("line-0")));
      assert.ok(!scrolledTop.some((l) => l.includes("stream: Hello world")));

      appendFileSync(logPath, `${textDeltaLine("\nnew-tail-line")}\n`);
      detail.pollNow();
      const stillAtTop = detail.render(80);
      assert.ok(stillAtTop.some((l) => l.includes("line-0")), "scroll position must stay anchored when user scrolled up");
      assert.ok(!stillAtTop.some((l) => l.includes("new-tail-line")));

      // Pressing End re-engages auto-follow
      detail.handleInput("\x1b[F"); // End
      const backAtBottom = detail.render(80);
      assert.ok(backAtBottom.some((l) => l.includes("new-tail-line")));
    } finally {
      detail.dispose();
      detail.dispose(); // idempotent
    }

    assert.equal(disposed, 1, "onDispose must run exactly once");
  });
});
