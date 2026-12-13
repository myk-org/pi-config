/**
 * Unit tests for compaction input-budget guard (`session_before_compact`, issue #1762).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import {
  COMPACTION_CHARS_PER_TOKEN,
  computeCompactionConversationBudget,
  estimateSerializedConversationTokens,
  guardCompactionMessages,
  guardCompactionPreparation,
  registerCompactionGuard,
} from "../../../extensions/orchestrator/compaction-guard.js";
import type { Logger } from "../../../extensions/shared/logger.js";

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

function makeUser(text: string): any {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function makeAssistant(opts: {
  text?: string;
  thinking?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): any {
  const content: any[] = [];
  if (opts.thinking !== undefined) {
    content.push({ type: "thinking", thinking: opts.thinking, thinkingSignature: "sig" });
  }
  if (opts.text !== undefined) {
    content.push({ type: "text", text: opts.text });
  }
  for (const tc of opts.toolCalls ?? []) {
    content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
  }
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.toolCalls?.length ? "toolUse" : "stop",
    timestamp: 2,
  };
}

function makeToolResult(toolCallId: string, text: string, toolName = "bash"): any {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  };
}

function makeStandingMemory(text: string): any {
  return {
    role: "custom",
    customType: "standing-project-memory",
    content: text,
    display: false,
    timestamp: 0,
  };
}

function makeBashExecution(command: string, output: string): any {
  return {
    role: "bashExecution",
    command,
    output,
    exitCode: 0,
    cancelled: false,
    truncated: false,
    timestamp: 4,
  };
}

/** Mirror `@earendil-works/pi-ai` `clampMaxTokensToContext` to verify output headroom. */
function piClampMaxTokensToContext(contextWindow: number, promptChars: number, maxTokens: number): number {
  const input = Math.ceil(promptChars / COMPACTION_CHARS_PER_TOKEN);
  const margin = Math.max(4_096, Math.ceil(input * 0.15));
  let room = contextWindow - input - margin;
  if (room < 32_768) {
    room = Math.min(32_768, contextWindow - input - 4_096);
  }
  return Math.min(maxTokens, Math.max(1, room));
}

describe("compaction-guard", () => {
  it("is a complete zero-mutation no-op when messages are within budget", () => {
    const userMsg = makeUser("Implement feature X in src/app.ts");
    const assistantMsg = makeAssistant({
      text: "Done editing src/app.ts",
      thinking: "A".repeat(800),
      toolCalls: [{ id: "tc-1", name: "edit", arguments: { path: "src/app.ts", oldText: "a", newText: "b" } }],
    });
    const toolResultMsg = makeToolResult("tc-1", "Successfully edited src/app.ts");
    const messages = [userMsg, assistantMsg, toolResultMsg];
    const snapshot = JSON.stringify(messages);

    const { logger, entries } = createFakeLogger();
    const prep = {
      messagesToSummarize: messages,
      turnPrefixMessages: [],
      isSplitTurn: false,
      previousSummary: "## Goal\nShort summary",
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 200_000,
      reason: "threshold",
      log: logger,
    });

    assert.equal(res.guarded, true);
    assert.equal(res.trimmed, false);
    assert.equal(res.messagesToSummarize?.stage, 0);
    assert.equal(prep.messagesToSummarize[0], userMsg, "must preserve exact object references");
    assert.equal(prep.messagesToSummarize[1], assistantMsg);
    assert.equal(prep.messagesToSummarize[2], toolResultMsg);
    assert.equal(JSON.stringify(prep.messagesToSummarize), snapshot);
    assert.ok(entries.some((e) => e.level === "debug" && e.args[0] === "compaction_guard_within_budget"));
  });

  it("Stage 1 mechanically elides bulky toolResult, toolCall args, thinking, and bashExecution without mutating original objects", () => {
    const hugeFileBody = `HEAD_MARKER_${"x".repeat(6_000)}_TAIL_MARKER`;
    const hugeToolOutput = `OUT_HEAD_${"y".repeat(5_000)}_OUT_TAIL`;
    const hugeThinking = "T".repeat(4_000);
    const hugeBashOut = `BASH_HEAD_${"z".repeat(4_000)}_BASH_TAIL`;

    const origUser = makeUser("Update extensions/orchestrator/utils.ts and run tests");
    const origAssistant = makeAssistant({
      text: "Writing the file now.",
      thinking: hugeThinking,
      toolCalls: [
        {
          id: "tc-write",
          name: "write",
          arguments: {
            path: "extensions/orchestrator/utils.ts",
            content: hugeFileBody,
            metadata: { blob: "m".repeat(1_000) },
          },
        },
      ],
    });
    const origToolResult = makeToolResult("tc-write", hugeToolOutput, "write");
    const origShortToolResult = makeToolResult("tc-ok", "OK: 12 passed", "bash");
    const origBash = makeBashExecution("npm test", hugeBashOut);

    const origAssistantSnapshot = JSON.stringify(origAssistant);
    const origToolResultSnapshot = JSON.stringify(origToolResult);

    const messages = [origUser, origAssistant, origToolResult, origShortToolResult, origBash];
    const beforeTokens = estimateSerializedConversationTokens(messages);
    assert.ok(beforeTokens > 2_000);

    const res = guardCompactionMessages(messages, 1_000);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1, "Stage 1 elision alone should bring this payload within budget");
    assert.equal(res.trimmedMessages, 0, "Stage 1 must not drop any messages");
    assert.ok(res.elidedBlocks >= 4);
    assert.ok(res.afterTokens <= 1_000, `afterTokens (${res.afterTokens}) must be <= budget (1000)`);

    // Copy-on-write: original message objects held by SessionManager must never be mutated.
    assert.equal(JSON.stringify(origAssistant), origAssistantSnapshot);
    assert.equal(JSON.stringify(origToolResult), origToolResultSnapshot);

    // User prose and assistant prose preserved intact.
    assert.equal(messages[0].content[0].text, "Update extensions/orchestrator/utils.ts and run tests");
    const nextAssistant: any = messages[1];
    assert.equal(nextAssistant.content.find((b: any) => b.type === "text").text, "Writing the file now.");

    // Thinking block elided cleanly.
    const nextThinking = nextAssistant.content.find((b: any) => b.type === "thinking").thinking;
    assert.match(nextThinking, /thinking elided for compaction: 4000 chars/);

    // toolCall preserves short path arg while eliding oversized content & nested object.
    const nextToolCall = nextAssistant.content.find((b: any) => b.type === "toolCall");
    assert.equal(nextToolCall.arguments.path, "extensions/orchestrator/utils.ts");
    assert.match(nextToolCall.arguments.content, /^HEAD_MARKER_/);
    assert.match(nextToolCall.arguments.content, /chars elided/);
    assert.match(nextToolCall.arguments.content, /_TAIL_MARKER$/);
    assert.equal(typeof nextToolCall.arguments.metadata, "string");
    assert.match(nextToolCall.arguments.metadata, /chars elided/);

    // Bulky toolResult elided with head+tail; short toolResult untouched.
    const nextToolText: string = messages[2].content[0].text;
    assert.match(nextToolText, /^OUT_HEAD_/);
    assert.match(nextToolText, /chars elided for compaction/);
    assert.match(nextToolText, /_OUT_TAIL$/);
    assert.equal(messages[3], origShortToolResult);

    // bashExecution preserves command and elides bulky output.
    const nextBash: any = messages[4];
    assert.equal(nextBash.command, "npm test");
    assert.match(nextBash.output, /^BASH_HEAD_/);
    assert.match(nextBash.output, /chars elided for compaction/);
    assert.match(nextBash.output, /_BASH_TAIL$/);
  });

  it("Stage 2 caps giant single user/assistant blocks without dropping other messages when capping fits budget", () => {
    const standing = makeStandingMemory("## Standing Project Memory\n- Always run pytest.");
    const messages = [
      standing,
      makeUser(`LOG_START_${"A".repeat(25_000)}_LOG_END`),
      makeAssistant({ text: "Analyzed the pasted log and identified the root cause in parser.ts." }),
    ];

    const res = guardCompactionMessages(messages, 1_500);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.equal(res.trimmedMessages, 0);
    assert.ok(res.cappedBlocks >= 1);
    assert.ok(res.afterTokens <= 1_500);
    assert.equal(messages[0], standing, "standing-project-memory must stay untouched");
    assert.match(messages[1].content[0].text, /^LOG_START_/);
    assert.match(messages[1].content[0].text, /chars truncated for compaction/);
    assert.match(messages[1].content[0].text, /_LOG_END$/);
    assert.equal(messages[2].content[0].text, "Analyzed the pasted log and identified the root cause in parser.ts.");
  });

  it("Stage 2 head-trims oldest messages with a compact omission notice while preserving standing-project-memory and newest turns", () => {
    const standing = makeStandingMemory("## Standing Memory\n- Rule 1: keep cache stable.");
    const messages: any[] = [standing];
    for (let i = 0; i < 80; i++) {
      messages.push(makeUser(`Turn ${i}: investigate module_${i}.ts with detailed context ${"u".repeat(300)}`));
      messages.push(makeAssistant({ text: `Reply ${i}: updated module_${i}.ts and verified checks ${"a".repeat(300)}` }));
    }

    const res = guardCompactionMessages(messages, 1_200);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.ok(res.trimmedMessages > 100, `expected oldest messages trimmed, got ${res.trimmedMessages}`);
    assert.ok(res.afterTokens <= 1_200, `afterTokens (${res.afterTokens}) must be <= 1200`);

    // Leading standing-project-memory preserved at index 0.
    assert.equal(messages[0], standing);
    // Compact omission notice inserted immediately after standing memory.
    assert.equal(messages[1].role, "custom");
    assert.equal(messages[1].customType, "compaction-guard-notice");
    assert.match(messages[1].content, /Compaction guard: \d+ earlier messages? \(~\d+ tokens\) omitted/);
    // Newest turn preserved at the tail.
    const lastText = messages[messages.length - 1].content[0].text;
    assert.match(lastText, /Reply 79:/);
  });

  it("Stage 2c enforces strict budget even when a single remaining message has many blocks", () => {
    const messages: any[] = [
      makeAssistant({
        text: "Final summary ".repeat(400),
        toolCalls: Array.from({ length: 12 }, (_, i) => ({
          id: `tc-${i}`,
          name: "codemode",
          arguments: { code: `const x${i} = "${"v".repeat(2_000)}";` },
        })),
      }),
    ];

    const res = guardCompactionMessages(messages, 300);
    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.ok(res.afterTokens <= 300, `afterTokens (${res.afterTokens}) must fit strict budget 300`);
  });

  it("guards both messagesToSummarize and split-turn turnPrefixMessages independently", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: true,
      previousSummary: "## Goal\nExisting summary",
      messagesToSummarize: Array.from({ length: 40 }, (_, i) =>
        makeUser(`History turn ${i}: ${"h".repeat(1_500)}`),
      ),
      turnPrefixMessages: Array.from({ length: 40 }, (_, i) =>
        makeAssistant({
          text: `Prefix step ${i}: ${"p".repeat(1_500)}`,
          toolCalls: [{ id: `tp-${i}`, name: "write", arguments: { path: `f${i}.ts`, content: "c".repeat(4_000) } }],
        }),
      ),
    };

    const contextWindow = 16_384;
    const res = guardCompactionPreparation(prep, {
      contextWindow,
      reason: "overflow",
      log: logger,
    });

    assert.equal(res.guarded, true);
    assert.equal(res.trimmed, true);
    assert.ok(res.messagesToSummarize?.trimmed);
    assert.ok(res.turnPrefixMessages?.trimmed);
    assert.ok(res.messagesToSummarize!.afterTokens <= res.messagesToSummarize!.budgetTokens);
    assert.ok(res.turnPrefixMessages!.afterTokens <= res.turnPrefixMessages!.budgetTokens);

    const trimLogs = entries.filter((e) => e.level === "info" && e.args[0] === "compaction_guard_trimmed");
    assert.equal(trimLogs.length, 2);
    assert.ok(trimLogs.some((e) => e.args[1]?.target === "messagesToSummarize"));
    assert.ok(trimLogs.some((e) => e.args[1]?.target === "turnPrefixMessages"));
  });

  it("caps abnormally oversized previousSummary so it cannot starve summarization budget", () => {
    const prep = {
      isSplitTurn: false,
      previousSummary: "S".repeat(100_000),
      messagesToSummarize: [makeUser("Recent work"), makeAssistant({ text: "Done." })],
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 32_768,
      reason: "manual",
    });

    assert.equal(res.previousSummaryTrimmed, true);
    assert.ok(prep.previousSummary.length < 40_000);
    assert.match(prep.previousSummary, /truncated/);
  });

  it("keeps real Pi serializeConversation(convertToLlm(...)) well below clampMaxTokensToContext starvation on a 250% overflow transcript", () => {
    const contextWindow = 64_000;
    const maxOutputTokens = 16_384;
    // Simulate a runaway session at ~250% of contextWindow (~160k tokens ≈ 560k chars).
    const messagesToSummarize: any[] = [];
    for (let i = 0; i < 120; i++) {
      messagesToSummarize.push(makeUser(`Peer msg ${i}: ${"u".repeat(800)}`));
      messagesToSummarize.push(
        makeAssistant({
          text: `Step ${i}: ${"a".repeat(600)}`,
          toolCalls: [{ id: `tc-${i}`, name: "write", arguments: { path: `src/f${i}.ts`, content: "w".repeat(3_500) } }],
        }),
      );
      messagesToSummarize.push(makeToolResult(`tc-${i}`, "r".repeat(6_000), "bash"));
    }

    const beforeSerialized = serializeConversation(convertToLlm(messagesToSummarize));
    const beforeRoom = piClampMaxTokensToContext(contextWindow, beforeSerialized.length + 3_000, maxOutputTokens);
    assert.equal(beforeRoom, 1, "without guard, Pi clampMaxTokensToContext clamps maxOutputTokens to 1");

    const prep = {
      isSplitTurn: false,
      messagesToSummarize,
      turnPrefixMessages: [],
      previousSummary: "## Goal\nLong COMS run",
    };

    const res = guardCompactionPreparation(prep, { contextWindow, reason: "overflow" });
    assert.equal(res.trimmed, true);

    const afterSerialized = serializeConversation(convertToLlm(prep.messagesToSummarize));
    const afterPromptChars = afterSerialized.length + 3_000 + prep.previousSummary.length;
    const afterRoom = piClampMaxTokensToContext(contextWindow, afterPromptChars, maxOutputTokens);
    assert.equal(
      afterRoom,
      maxOutputTokens,
      `after guard, Pi must retain full maxOutputTokens (${maxOutputTokens}), got ${afterRoom}`,
    );
  });

  it("hooks session_before_compact across manual/threshold/overflow triggers and fails soft on errors", () => {
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    } as any;

    const { logger, entries } = createFakeLogger();
    registerCompactionGuard(pi, { log: logger });

    const emitBeforeCompact = (event: any, ctx: any) => {
      let result: any;
      for (const h of handlers.get("session_before_compact") ?? []) {
        const r = h(event, ctx);
        if (r !== undefined) result = r;
      }
      return result;
    };

    // Works for manual, threshold, and overflow triggers.
    for (const reason of ["manual", "threshold", "overflow"] as const) {
      const prep = {
        isSplitTurn: false,
        messagesToSummarize: Array.from({ length: 30 }, (_, i) => makeUser(`M${i}: ${"x".repeat(2_000)}`)),
        turnPrefixMessages: [],
      };
      const ret = emitBeforeCompact({ type: "session_before_compact", reason, preparation: prep }, { model: { contextWindow: 16_384 } });
      assert.equal(ret, undefined, "guard must never cancel compaction");
      const budget = computeCompactionConversationBudget(16_384, 3_000).conversationBudgetTokens;
      assert.ok(estimateSerializedConversationTokens(prep.messagesToSummarize) <= budget);
    }

    // Skips cleanly when contextWindow is missing.
    const retMissingModel = emitBeforeCompact(
      { type: "session_before_compact", reason: "manual", preparation: { messagesToSummarize: [makeUser("hi")] } },
      {},
    );
    assert.equal(retMissingModel, undefined);
    assert.ok(entries.some((e) => e.level === "debug" && e.args[0] === "compaction_guard_skipped_no_context_window"));

    // Fail-soft: throwing getter on ctx.model never throws or cancels compaction.
    const throwingCtx: any = {};
    Object.defineProperty(throwingCtx, "model", {
      get() {
        throw new Error("boom reading model");
      },
    });
    assert.doesNotThrow(() => {
      const ret = emitBeforeCompact(
        { type: "session_before_compact", reason: "overflow", preparation: { messagesToSummarize: [makeUser("hi")] } },
        throwingCtx,
      );
      assert.equal(ret, undefined);
    });
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "compaction_guard_failed"));
  });
});
