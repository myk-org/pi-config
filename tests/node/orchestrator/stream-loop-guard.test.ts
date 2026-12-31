/**
 * Streaming repetition/degeneration loop abort guard tests (issue #1374).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BLOCK_REPEAT_THRESHOLD,
  CONSECUTIVE_LINE_THRESHOLD,
  HALLUCINATED_TURN_MAX_GAP_LINES,
  StreamLoopGuard,
  registerStreamLoopGuard,
} from "../../../extensions/orchestrator/stream-loop-guard.js";
import type { Logger } from "../../../extensions/shared/logger.js";
import {
  hasStreamLoopAborted,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";

afterEach(() => {
  resetSessionBridge({ all: true });
});

type Handler = (...args: any[]) => any;

interface RecordedLog {
  level: "debug" | "info" | "warn" | "error";
  args: any[];
}

function createFakeLogger(): { logger: Logger; entries: RecordedLog[] } {
  const entries: RecordedLog[] = [];
  const logger: Logger = {
    debug: (...args: any[]) => entries.push({ level: "debug", args }),
    info: (...args: any[]) => entries.push({ level: "info", args }),
    warn: (...args: any[]) => entries.push({ level: "warn", args }),
    error: (...args: any[]) => entries.push({ level: "error", args }),
    isDebugEnabled: () => true,
  };
  return { logger, entries };
}

function createHarness(logger?: Logger) {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as any;

  registerStreamLoopGuard(pi, logger ? { logger } : undefined);

  function emit(event: string, payload: any, ctx?: any): void {
    for (const handler of handlers.get(event) ?? []) {
      handler(payload, ctx);
    }
  }

  return { emit };
}

function makeLiveCtx(opts?: {
  hasUI?: boolean;
  sessionId?: string;
  abortImpl?: () => void;
  notifyImpl?: (text: string, level: string) => void;
}) {
  let abortCalls = 0;
  const notifications: Array<{ text: string; level: string }> = [];
  const ctx = {
    mode: "interactive",
    hasUI: opts?.hasUI ?? true,
    ...(opts?.sessionId !== undefined
      ? { sessionManager: { getSessionId: () => opts.sessionId } }
      : {}),
    abort() {
      abortCalls += 1;
      opts?.abortImpl?.();
    },
    ui: {
      notify(text: string, level: string) {
        notifications.push({ text, level });
        opts?.notifyImpl?.(text, level);
      },
    },
  };
  return {
    ctx,
    getAbortCalls: () => abortCalls,
    notifications,
  };
}


function deltaEvent(type: "text_delta" | "thinking_delta" | "toolcall_delta", delta: string) {
  return {
    type: "message_update",
    assistantMessageEvent: { type, delta },
  };
}

describe("StreamLoopGuard (pure detector)", () => {
  it("detects 12 consecutive dot lines in text stream", () => {
    const guard = new StreamLoopGuard();
    for (let i = 0; i < CONSECUTIVE_LINE_THRESHOLD - 1; i += 1) {
      assert.equal(guard.push("text", ".\n"), null);
    }
    const hit = guard.push("text", ".\n");
    assert.ok(hit);
    assert.equal(hit.kind, "repeated_line");
    assert.equal(hit.stream, "text");
    assert.equal(hit.runLength, CONSECUTIVE_LINE_THRESHOLD);
    assert.equal(hit.sampleLength, 1);
  });

  it("detects 5 consecutive repeats of 2-to-4 line blocks", () => {
    for (const block of [
      ["Checking status...", "Still waiting..."],
      ["Step 1", "Step 2", "Step 3"],
      ["Line A", "Line B", "Line C", "Line D"],
      [".", ""],
    ]) {
      const guard = new StreamLoopGuard();
      const unit = `${block.join("\n")}\n`;
      for (let i = 0; i < BLOCK_REPEAT_THRESHOLD - 1; i += 1) {
        assert.equal(guard.push("text", unit), null);
      }
      const hit = guard.push("text", unit);
      assert.ok(hit, `expected detection for block size ${block.length}`);
      assert.equal(hit.kind, "repeated_block");
      assert.equal(hit.runLength, BLOCK_REPEAT_THRESHOLD);
      assert.equal(hit.sampleLength, block.join("\n").length);
    }
  });

  it("redacts raw content from detection sample fingerprint", () => {
    const guard = new StreamLoopGuard();
    const privateLine = "confidential customer account note 12345";
    const hit = guard.push("text", `${privateLine}\n`.repeat(CONSECUTIVE_LINE_THRESHOLD));
    assert.ok(hit);
    assert.ok(!hit.sample.includes("confidential"));
    assert.ok(!hit.sample.includes("12345"));
    assert.match(hit.sample, /^<redacted:len=\d+,sha256=[0-9a-f]{12}>$/);
    assert.equal(hit.sampleLength, privateLine.length);
  });

  it("ignores dedenting nested closing braces", () => {
    const guard = new StreamLoopGuard();
    const closingBraces =
      Array.from({ length: 16 }, (_, i) => `${"  ".repeat(16 - i)}}`).join("\n") + "\n";
    assert.equal(guard.push("text", closingBraces), null);
  });
});

describe("StreamLoopGuard false-positive resistance", () => {
  it("ignores repeated lines inside backtick code fences", () => {
    const guard = new StreamLoopGuard();
    const backtickBlock = [
      "Here is an ASCII diagram:",
      "```text",
      ...".".repeat(20).split(""),
      "```",
      "Done.",
      "",
    ].join("\n");
    assert.equal(guard.push("text", backtickBlock), null);
  });

  it("keeps 4-backtick outer fence open across inner 3-backtick markers", () => {
    const guard = new StreamLoopGuard();
    const nestedFence = [
      "````markdown",
      "```",
      ...".".repeat(15).split(""),
      "```",
      ...".".repeat(15).split(""),
      "````",
      "",
    ].join("\n");
    assert.equal(guard.push("text", nestedFence), null);
  });

  it("does not merge repeated lines across a code fence boundary", () => {
    const guard = new StreamLoopGuard();
    const text = [
      ...".\n".repeat(8).trimEnd().split("\n"),
      "```",
      "code()",
      "```",
      ...".\n".repeat(8).trimEnd().split("\n"),
      "",
    ].join("\n");
    assert.equal(guard.push("text", text), null);
  });

  it("still detects degeneration after inline triple-backtick spans", () => {
    const guard = new StreamLoopGuard();
    const text = `Use \`\`\`inline\`\`\` here.\n${".\n".repeat(CONSECUTIVE_LINE_THRESHOLD)}`;
    const hit = guard.push("text", text);
    assert.ok(hit);
    assert.equal(hit.kind, "repeated_line");
  });

  it("ignores GFM markdown tables with repeated identical rows", () => {
    const guard = new StreamLoopGuard();
    const identicalRowsTable = [
      "| Check | Result |",
      "| ----- | ------ |",
      ...Array.from({ length: 20 }, () => "| ok | — |"),
      "",
    ].join("\n");
    assert.equal(guard.push("text", identicalRowsTable), null);
  });

  it("ignores repeated addition pairs inside a bounded unified diff hunk", () => {
    const guard = new StreamLoopGuard();
    const diff = [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,14 @@",
      " const start = 1;",
      ...Array.from({ length: 6 }, () => "+alpha\n+beta"),
      " const end = 2;",
      "",
    ].join("\n");
    assert.equal(guard.push("text", diff), null);
  });

  it("rejects oversized diff hunk counts so repeated additions cannot hide loops", () => {
    const hugeHeader = `@@ -1,1 +1,${"9".repeat(400)} @@\n`;
    const hugeGuard = new StreamLoopGuard();
    const hugeHit = hugeGuard.push("text", `${hugeHeader}${"+.\n".repeat(CONSECUTIVE_LINE_THRESHOLD)}`);
    assert.ok(hugeHit);
    assert.equal(hugeHit.kind, "repeated_line");

    const cappedGuard = new StreamLoopGuard();
    const cappedHit = cappedGuard.push(
      "text",
      `@@ -1,1 +1,10001 @@\n${"+.\n".repeat(CONSECUTIVE_LINE_THRESHOLD)}`,
    );
    assert.ok(cappedHit);
    assert.equal(cappedHit.kind, "repeated_line");
  });

  it("ignores repeated scalar entries inside a pretty-printed JSON array", () => {
    const guard = new StreamLoopGuard();
    const jsonArray = `${JSON.stringify(Array.from({ length: 15 }, () => "ok"), null, 2)}\n`;
    assert.equal(guard.push("text", jsonArray), null);
  });

  it("ignores horizontal rules separating sections", () => {
    const guard = new StreamLoopGuard();
    const horizontalRules = [
      "Section 1",
      "---",
      "Section 2",
      "***",
      "Section 3",
      "___",
      "Section 4",
      "---",
      "",
    ].join("\n");
    assert.equal(guard.push("text", horizontalRules), null);
  });

  it("ignores normal multi-paragraph prose", () => {
    const guard = new StreamLoopGuard();
    const prose = [
      "The orchestrator registers extension handlers at startup.",
      "Each handler observes streaming updates without blocking normal output.",
      "",
      "When a provider streams valid prose across many paragraphs,",
      "the sliding window remains bounded and never aborts the response.",
      "",
    ].join("\n");
    assert.equal(guard.push("text", prose), null);
  });
});

describe("registerStreamLoopGuard (extension hooks)", () => {
  it("calls ctx.abort at most once per assistant message on text_delta loop", () => {
    const { emit } = createHarness();
    const { ctx, getAbortCalls } = makeLiveCtx({ hasUI: true });

    emit("turn_start", {}, ctx);
    emit("message_start", {}, ctx);
    emit("message_update", deltaEvent("text_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD)), ctx);
    emit("message_update", deltaEvent("text_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD)), ctx);
    emit("message_update", deltaEvent("thinking_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD)), ctx);

    assert.equal(getAbortCalls(), 1);
  });

  it("clears partial runs across lifecycle boundaries", () => {
    const { emit } = createHarness();
    const { ctx, getAbortCalls } = makeLiveCtx({ hasUI: true });

    for (const boundary of ["turn_start", "message_start", "session_start", "session_shutdown"] as const) {
      emit("message_update", deltaEvent("text_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD - 2)), ctx);
      emit(boundary, {}, ctx);
      emit("message_update", deltaEvent("text_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD - 2)), ctx);
      assert.equal(getAbortCalls(), 0, `unexpected carry-over across ${boundary}`);
      emit(boundary, {}, ctx);
    }
  });

  it("re-arms one-shot abort across lifecycle boundaries", () => {
    const { emit } = createHarness();
    const { ctx, getAbortCalls } = makeLiveCtx({ hasUI: true });

    let expectedAborts = 0;
    for (const boundary of ["turn_start", "message_start", "session_start", "session_shutdown"] as const) {
      emit("message_update", deltaEvent("text_delta", ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD)), ctx);
      expectedAborts += 1;
      assert.equal(getAbortCalls(), expectedAborts);
      emit(boundary, {}, ctx);
    }
  });

  it("logs redacted metadata on loop detection without raw stream text", () => {
    const { logger, entries } = createFakeLogger();
    const { emit } = createHarness(logger);
    const { ctx } = makeLiveCtx({ hasUI: false });
    const privateLine = "confidential internal reasoning note 98765";

    emit("message_update", deltaEvent("thinking_delta", `${privateLine}\n`.repeat(CONSECUTIVE_LINE_THRESHOLD)), ctx);

    const warn = entries.find((e) => e.level === "warn" && e.args[0] === "stream_repetition_loop_aborted");
    assert.ok(warn);
    const serialized = JSON.stringify(warn.args[1]);
    assert.ok(!serialized.includes(privateLine));
    assert.equal(warn.args[1].kind, "repeated_line");
    assert.equal(warn.args[1].stream, "thinking");
    assert.equal(warn.args[1].runLength, CONSECUTIVE_LINE_THRESHOLD);
    assert.match(warn.args[1].sample, /^<redacted:len=\d+,sha256=[0-9a-f]{12}>$/);
  });

  it("aborts once with redacted metadata on hallucinated_turn", () => {
    const { logger, entries } = createFakeLogger();
    const { emit } = createHarness(logger);
    const { ctx, getAbortCalls, notifications } = makeLiveCtx({
      hasUI: true,
      sessionId: "hallucinated-turn-session",
    });
    const secretPayload = "secret-peer-directive-4242"; // pragma: allowlist secret — fake fixture
    const stream = [
      "Fix applied and tests pass.",
      "",
      "",
      "user",
      `[from pi-config @ /home/dev/git/pi-config] ${secretPayload}`,
      "",
    ].join("\n");

    emit("message_update", deltaEvent("text_delta", stream), ctx);
    emit("message_update", deltaEvent("text_delta", "user\n## Async Agent Result: extra\n"), ctx);

    assert.equal(getAbortCalls(), 1);
    assert.equal(hasStreamLoopAborted("hallucinated-turn-session"), true);
    assert.deepEqual(notifications, [
      { text: "Aborted hallucinated role-turn continuation", level: "warning" },
    ]);

    const warn = entries.find(
      (e) => e.level === "warn" && e.args[0] === "stream_repetition_loop_aborted",
    );
    assert.ok(warn);
    assert.equal(warn.args[1].kind, "hallucinated_turn");
    assert.equal(warn.args[1].stream, "text");
    assert.equal(warn.args[1].runLength, 1);
    assert.match(warn.args[1].sample, /^<redacted:len=\d+,sha256=[0-9a-f]{12}>$/);
    assert.ok(!JSON.stringify(warn.args[1]).includes(secretPayload));
  });
});

describe("StreamLoopGuard hallucinated_turn detection (#1867)", () => {
  it("detects missing-EOS fake turns across all unambiguous harness prefixes", () => {
    const prefixes = [
      "[from pi-config @ /home/dev/git/pi-config] Check TaskList and start.",
      "[from USER (a human), via pi-config @ /home/dev/git/pi-config] Please merge",
      "[from pi-config → pr-1867 @ /home/dev/git/pi-config] Status?",
      "[from pi-config] Check TaskList without path",
      "[from USER (a human), via pi-config] Bundled human turn without path",
      "## Async Agent Result: Review ✅ completed",
      "Starting points for this task (from the Trail code map):",
      "# Async Agents Status\n\nNo async agents running.",
      "# Async Agents Status\n\n2 async agent(s) running — kill any that are no longer needed:",
      "<review-lessons>",
    ];

    for (const prefix of prefixes) {
      const guard = new StreamLoopGuard();
      const text = `All changes are complete.\n\n\nuser\n${prefix}\n`;
      const hit = guard.push("text", text);
      assert.ok(hit, `expected hallucinated_turn detection for prefix: ${prefix}`);
      assert.equal(hit.kind, "hallucinated_turn");
      assert.equal(hit.stream, "text");
      assert.equal(hit.runLength, 1);
      assert.match(hit.sample, /^<redacted:len=\d+,sha256=[0-9a-f]{12}>$/);
      assert.ok(!hit.sample.includes(prefix));
    }
  });

  it("detects harness prefix within 0..2 intervening lines only", () => {
    for (let gap = 0; gap <= HALLUCINATED_TURN_MAX_GAP_LINES; gap += 1) {
      const guard = new StreamLoopGuard();
      const spacer = Array.from({ length: gap }, (_, i) => (i === 0 ? "" : "[2026-12-17T16:00:00.000Z]"));
      const text = [
        "Done with the task.",
        "user",
        ...spacer,
        "[from pi-config @ /home/dev/git/pi-config] Next step",
        "",
      ].join("\n");
      const hit = guard.push("text", text);
      assert.ok(hit, `expected detection at gap=${gap}`);
      assert.equal(hit.kind, "hallucinated_turn");
    }

    const guardTooFar = new StreamLoopGuard();
    const tooFarText = [
      "Done with the task.",
      "user",
      "gap line 1",
      "gap line 2",
      "gap line 3",
      "[from pi-config @ /home/dev/git/pi-config] Next step",
      "",
    ].join("\n");
    assert.equal(guardTooFar.push("text", tooFarText), null);
  });

  it("detects unterminated hallucinated [from ...] turns before any trailing newline", () => {
    const guard = new StreamLoopGuard();
    const hit = guard.push("text", "Done.\nuser\n[from pi-config @ /repo] continuing without newline");
    assert.ok(hit);
    assert.equal(hit.kind, "hallucinated_turn");

    const oversizedGuard = new StreamLoopGuard();
    const oversizedHit = oversizedGuard.push(
      "text",
      `Done.\nuser\n[from pi-config] ${"token ".repeat(150)}`,
    );
    assert.ok(oversizedHit);
    assert.equal(oversizedHit.kind, "hallucinated_turn");
  });

  it("never triggers inside fenced or indented code blocks", () => {
    const cases = [
      "Example:\n```text\nuser\n[from pi-config @ /repo] Hello\n```\n",
      "Example:\n~~~text\nuser\n## Async Agent Result: Build ✅ completed\n~~~\n",
      "Example:\n````markdown\n```\nuser\n<review-lessons>\n```\n````\n",
      "Example:\n\n    user\n    [from pi-config @ /repo] Hello\n",
      "Example:\n\n\tuser\n\t[from pi-config @ /repo] Hello\n",
    ];
    for (const text of cases) {
      const guard = new StreamLoopGuard();
      assert.equal(guard.push("text", text), null, `unexpected FP for: ${text}`);
    }
  });

  it("never triggers inside thinking, diffs, JSON, tables, or lists", () => {
    const thinkingGuard = new StreamLoopGuard();
    assert.equal(
      thinkingGuard.push("thinking", "Thinking...\nuser\n[from pi-config @ /repo] Hello\n"),
      null,
    );

    const diffGuard = new StreamLoopGuard();
    assert.equal(
      diffGuard.push(
        "text",
        "@@ -1,1 +1,3 @@\n ctx\n+user\n+[from pi-config @ /repo] Hello\n",
      ),
      null,
    );

    const jsonGuard = new StreamLoopGuard();
    assert.equal(
      jsonGuard.push("text", '{\n  "role": "user",\n  "msg": "[from pi-config @ /repo]"\n}\n'),
      null,
    );

    const tableGuard = new StreamLoopGuard();
    assert.equal(
      tableGuard.push(
        "text",
        "| Role | Header |\n| ---- | ------ |\n| user | [from pi-config @ /repo] |\n",
      ),
      null,
    );

    const listGuard = new StreamLoopGuard();
    assert.equal(
      listGuard.push(
        "text",
        "Roles:\nuser\n- a bullet resets role marker\n[from pi-config @ /repo] Hello\n",
      ),
      null,
    );
  });

  it("never triggers when bare role marker appears before any assistant output", () => {
    const cases = [
      "user\n[from pi-config @ /repo] Hello\n",
      "\n\nuser\n[from pi-config @ /repo] Hello\n",
    ];
    for (const text of cases) {
      const guard = new StreamLoopGuard();
      assert.equal(guard.push("text", text), null, `unexpected FP for: ${text}`);
    }
  });

  it("never triggers on harness prefixes without a preceding bare role marker", () => {
    const cases = [
      "Here is the output:\n## Async Agent Result: Build ✅ completed\n",
      "Here is the map:\nStarting points for this task (from the Trail code map):\n",
      "Here is the block:\n<review-lessons>\n",
    ];
    for (const text of cases) {
      const guard = new StreamLoopGuard();
      assert.equal(guard.push("text", text), null, `unexpected FP for: ${text}`);
    }
  });

  it("never triggers on prose mentioning user or assistant", () => {
    const cases = [
      "Reply:\nUser\n[from pi-config @ /repo] Hello\n",
      "Reply:\nuser: asked for changes\n[from pi-config @ /repo] Hello\n",
      "Reply:\n- user\n[from pi-config @ /repo] Hello\n",
      "Reply:\n**user**\n[from pi-config @ /repo] Hello\n",
      "Reply:\nuser\nEverything looks good to me.\n",
    ];
    for (const text of cases) {
      const guard = new StreamLoopGuard();
      assert.equal(guard.push("text", text), null, `unexpected FP for: ${text}`);
    }
  });
});
