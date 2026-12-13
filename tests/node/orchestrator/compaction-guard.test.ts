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

function createGuardHarness(logger?: Logger) {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as any;
  registerCompactionGuard(pi, logger ? { log: logger } : undefined);
  return {
    emitBeforeCompact(event: any, ctx: any) {
      let result: any;
      for (const h of handlers.get("session_before_compact") ?? []) {
        const r = h(event, ctx);
        if (r !== undefined) result = r;
      }
      return result;
    },
  };
}

describe("compaction-guard", () => {
  it("leaves messages untouched when within budget", () => {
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

  it("Stage 1 elides bulky toolResult blocks while preserving short tool results", () => {
    const hugeToolOutput = `OUT_HEAD_${"y".repeat(5_000)}_OUT_TAIL`;
    const origBulky = makeToolResult("tc-1", hugeToolOutput, "bash");
    const origShort = makeToolResult("tc-2", "OK: 12 passed", "bash");
    const origSnapshot = JSON.stringify(origBulky);

    const messages = [makeUser("Run checks"), origBulky, origShort];
    const res = guardCompactionMessages(messages, 300);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1);
    assert.equal(res.trimmedMessages, 0);
    assert.ok(res.afterTokens <= 300);
    assert.equal(JSON.stringify(origBulky), origSnapshot, "original message object must stay immutable");

    const nextText: string = messages[1].content[0].text;
    assert.match(nextText, /^OUT_HEAD_/);
    assert.match(nextText, /chars elided for compaction/);
    assert.match(nextText, /_OUT_TAIL$/);
    assert.equal(messages[2], origShort);
  });

  it("Stage 1 elides bulky toolCall string arguments with head/tail excerpts", () => {
    const hugeFileBody = `HEAD_MARKER_${"x".repeat(6_000)}_TAIL_MARKER`;
    const origAssistant = makeAssistant({
      text: "Writing the file now.",
      toolCalls: [
        {
          id: "tc-write",
          name: "write",
          arguments: {
            path: "extensions/orchestrator/utils.ts",
            content: hugeFileBody,
          },
        },
      ],
    });
    const origSnapshot = JSON.stringify(origAssistant);

    const messages = [makeUser("Update utils.ts"), origAssistant];
    const res = guardCompactionMessages(messages, 500);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1);
    assert.equal(JSON.stringify(origAssistant), origSnapshot, "copy-on-write must not mutate original assistant message");

    const nextAssistant: any = messages[1];
    assert.equal(nextAssistant.content.find((b: any) => b.type === "text").text, "Writing the file now.");
    const nextToolCall = nextAssistant.content.find((b: any) => b.type === "toolCall");
    assert.equal(nextToolCall.arguments.path, "extensions/orchestrator/utils.ts");
    assert.match(nextToolCall.arguments.content, /^HEAD_MARKER_/);
    assert.match(nextToolCall.arguments.content, /chars elided/);
    assert.match(nextToolCall.arguments.content, /_TAIL_MARKER$/);
  });

  it("Stage 1 elides bulky toolCall object arguments with head/tail excerpts", () => {
    const hugeObj = { prefix: "OBJ_HEAD", blob: "m".repeat(1_000), suffix: "OBJ_TAIL" };
    const origAssistant = makeAssistant({
      toolCalls: [
        {
          id: "tc-meta",
          name: "write",
          arguments: {
            path: "extensions/orchestrator/utils.ts",
            metadata: hugeObj,
          },
        },
      ],
    });

    const messages = [makeUser("Update metadata"), origAssistant];
    const res = guardCompactionMessages(messages, 200);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1);
    const nextToolCall = (messages[1] as any).content.find((b: any) => b.type === "toolCall");
    assert.equal(nextToolCall.arguments.path, "extensions/orchestrator/utils.ts");
    assert.equal(typeof nextToolCall.arguments.metadata, "string");
    assert.match(nextToolCall.arguments.metadata, /OBJ_HEAD/);
    assert.match(nextToolCall.arguments.metadata, /chars elided/);
    assert.match(nextToolCall.arguments.metadata, /OBJ_TAIL/);
  });

  it("includes thinking blocks in conservative serialized token estimates", () => {
    const hugeThinking = `THINK_HEAD_${"T".repeat(8_000)}_THINK_TAIL`;
    const messages = [
      makeUser("Explain the bug"),
      makeAssistant({ text: "Short answer.", thinking: hugeThinking }),
    ];

    const beforeTokens = estimateSerializedConversationTokens(messages);
    assert.ok(beforeTokens > 2_000, "thinking blocks must contribute to the conservative token estimate");
  });

  it("Stage 1 elides bulky thinking blocks with head/tail excerpts", () => {
    const hugeThinking = `THINK_HEAD_${"T".repeat(8_000)}_THINK_TAIL`;
    const messages = [
      makeUser("Explain the bug"),
      makeAssistant({ text: "Short answer.", thinking: hugeThinking }),
    ];

    const res = guardCompactionMessages(messages, 500);
    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1);
    assert.ok(res.afterTokens <= 500);

    const nextThinking: string = (messages[1] as any).content.find((b: any) => b.type === "thinking").thinking;
    assert.match(nextThinking, /^THINK_HEAD_/);
    assert.match(nextThinking, /chars elided/);
    assert.match(nextThinking, /_THINK_TAIL$/);
    assert.equal((messages[1] as any).content.find((b: any) => b.type === "text").text, "Short answer.");
  });

  it("Stage 1 elides bulky bashExecution output while preserving command", () => {
    const hugeBashOut = `BASH_HEAD_${"z".repeat(4_000)}_BASH_TAIL`;
    const messages = [makeBashExecution("npm test", hugeBashOut)];

    const res = guardCompactionMessages(messages, 300);
    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 1);
    assert.equal((messages[0] as any).command, "npm test");
    assert.match((messages[0] as any).output, /^BASH_HEAD_/);
    assert.match((messages[0] as any).output, /chars elided for compaction/);
    assert.match((messages[0] as any).output, /_BASH_TAIL$/);
  });

  it("Stage 2 caps giant single user blocks without dropping other messages", () => {
    const standing = makeStandingMemory("## Standing Project Memory\n- Always run pytest.");
    const messages = [
      standing,
      makeUser(`LOG_START_${"A".repeat(25_000)}_LOG_END`),
      makeAssistant({ text: "Analyzed the pasted log in parser.ts." }),
    ];

    const res = guardCompactionMessages(messages, 1_500);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.equal(res.trimmedMessages, 0);
    assert.ok(res.cappedBlocks >= 1);
    assert.ok(res.afterTokens <= 1_500);
    assert.equal(messages[0], standing);
    assert.match(messages[1].content[0].text, /^LOG_START_/);
    assert.match(messages[1].content[0].text, /chars truncated for compaction/);
    assert.match(messages[1].content[0].text, /_LOG_END$/);
    assert.equal(messages[2].content[0].text, "Analyzed the pasted log in parser.ts.");
  });

  it("Stage 2 head-trims oldest messages with a compact omission notice", () => {
    const standing = makeStandingMemory("## Standing Memory\n- Rule 1: keep cache stable.");
    const messages: any[] = [standing];
    for (let i = 0; i < 80; i++) {
      messages.push(makeUser(`Turn ${i}: investigate module_${i}.ts with detailed context ${"u".repeat(300)}`));
      messages.push(makeAssistant({ text: `Reply ${i}: updated module_${i}.ts ${"a".repeat(300)}` }));
    }

    const res = guardCompactionMessages(messages, 1_200);

    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.ok(res.trimmedMessages > 100);
    assert.ok(res.afterTokens <= 1_200);
    assert.equal(messages[0], standing);
    assert.equal(messages[1].role, "custom");
    assert.equal(messages[1].customType, "compaction-guard-notice");
    assert.match(messages[1].content, /Compaction guard: \d+ earlier messages? \(~\d+ tokens\) omitted/);
    assert.match(messages[messages.length - 1].content[0].text, /Reply 79:/);
  });

  it("Stage 2c strictly enforces budget on an oversized multi-block assistant message", () => {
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

  it("Stage 2c strictly enforces budget when the final kept message is a huge bashExecution", () => {
    const standing = makeStandingMemory("S".repeat(600));
    const messages: any[] = [
      standing,
      makeUser("older turn ".repeat(200)),
      makeBashExecution("long_cmd ".repeat(300), "out_line ".repeat(400)),
    ];

    const res = guardCompactionMessages(messages, 120);
    assert.equal(res.trimmed, true);
    assert.equal(res.stage, 2);
    assert.ok(res.afterTokens <= 120, `afterTokens (${res.afterTokens}) must be <= 120`);
    assert.ok(estimateSerializedConversationTokens(messages) <= 120);
  });

  it("preserves the turn-opening user request when trimming split-turn turnPrefixMessages", () => {
    const { logger, entries } = createFakeLogger();
    const openingRequest = makeUser("ORIGINAL_REQUEST: refactor compaction-guard.ts for split turns");
    const prep = {
      isSplitTurn: true,
      previousSummary: "## Goal\nExisting summary",
      messagesToSummarize: Array.from({ length: 40 }, (_, i) =>
        makeUser(`History turn ${i}: ${"h".repeat(1_500)}`),
      ),
      turnPrefixMessages: [
        openingRequest,
        ...Array.from({ length: 40 }, (_, i) =>
          makeAssistant({
            text: `Prefix step ${i}: ${"p".repeat(1_500)}`,
            toolCalls: [{ id: `tp-${i}`, name: "write", arguments: { path: `f${i}.ts`, content: "c".repeat(4_000) } }],
          }),
        ),
      ],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 16_384,
      reason: "overflow",
      log: logger,
    });

    assert.equal(res.guarded, true);
    assert.equal(res.trimmed, true);
    assert.ok(res.messagesToSummarize?.trimmed);
    assert.ok(res.turnPrefixMessages?.trimmed);
    assert.ok(res.messagesToSummarize!.afterTokens <= res.messagesToSummarize!.budgetTokens);
    assert.ok(res.turnPrefixMessages!.afterTokens <= res.turnPrefixMessages!.budgetTokens);

    // Original user request stays at the head of turnPrefixMessages so Pi's split-turn
    // summarizer can populate `## Original Request`.
    assert.match(prep.turnPrefixMessages[0].content[0].text, /ORIGINAL_REQUEST:/);

    const trimLogs = entries.filter((e) => e.level === "info" && e.args[0] === "compaction_guard_trimmed");
    assert.equal(trimLogs.length, 2);
    assert.ok(trimLogs.some((e) => e.args[1]?.target === "messagesToSummarize"));
    assert.ok(trimLogs.some((e) => e.args[1]?.target === "turnPrefixMessages"));
  });

  it("logs previousSummary trimming when only previousSummary exceeds budget", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: false,
      previousSummary: "S".repeat(100_000),
      messagesToSummarize: [makeUser("Recent work"), makeAssistant({ text: "Done." })],
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 32_768,
      reason: "manual",
      log: logger,
    });

    assert.equal(res.previousSummaryTrimmed, true);
    assert.equal(res.messagesToSummarize?.trimmed, false);
    assert.ok(prep.previousSummary.length < 100_000);
    assert.match(prep.previousSummary, /truncated/);

    const summaryLog = entries.find(
      (e) => e.level === "info" && e.args[0] === "compaction_guard_trimmed" && e.args[1]?.target === "previousSummary",
    );
    assert.ok(summaryLog, "previousSummary-only trim must emit compaction_guard_trimmed info log");
    assert.ok(summaryLog.args[1].beforeTokens > summaryLog.args[1].afterTokens);
  });

  it("preserves previousSummary intact when summary plus new messages fit the post-overhead budget", () => {
    const originalSummary = "P".repeat(3_150); // ~900 tokens (> half of 1,190 post-overhead budget on 8,192 window)
    const prep = {
      isSplitTurn: false,
      previousSummary: originalSummary,
      messagesToSummarize: [makeUser("Short update: " + "m".repeat(650))], // ~200 tokens -> 900 + 200 <= 1,190
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 8_192,
      reason: "threshold",
    });

    assert.equal(res.previousSummaryTrimmed, false);
    assert.equal(res.trimmed, false);
    assert.equal(prep.previousSummary, originalSummary);
  });

  it("leaves previousSummary untouched on a split turn with empty messagesToSummarize", () => {
    const originalSummary = "P".repeat(100_000);
    const prep = {
      isSplitTurn: true,
      previousSummary: originalSummary,
      messagesToSummarize: [],
      turnPrefixMessages: [makeUser("Short split-turn request"), makeAssistant({ text: "Step 1" })],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 32_768,
      reason: "threshold",
    });

    assert.equal(res.previousSummaryTrimmed, false);
    assert.equal(prep.previousSummary, originalSummary);
  });

  it("preserves output headroom on small 8192-token context windows", () => {
    const contextWindow = 8_192;
    const maxOutputTokens = 4_096;
    const messagesToSummarize = Array.from({ length: 30 }, (_, i) => makeUser(`Small-window msg ${i}: ${"x".repeat(800)}`));
    const prep = {
      isSplitTurn: false,
      messagesToSummarize,
      turnPrefixMessages: [],
      previousSummary: "",
    };

    const res = guardCompactionPreparation(prep, { contextWindow, reason: "overflow" });
    assert.equal(res.trimmed, true);

    const afterSerialized = serializeConversation(convertToLlm(prep.messagesToSummarize));
    const room = piClampMaxTokensToContext(contextWindow, afterSerialized.length + 3_000, maxOutputTokens);
    assert.ok(room >= 2_000, `small 8192-token model must keep >= 2000 output tokens, got ${room}`);
  });

  it("keeps non-empty messagesToSummarize on a small-window split turn with large previousSummary plus customInstructions", () => {
    const contextWindow = 8_192;
    const maxOutputTokens = 4_096;
    const customInstructions = "Focus on exact file paths and test commands. ".repeat(32); // ~1440 chars
    const prep = {
      isSplitTurn: true,
      previousSummary: "S".repeat(12_250), // ~3500 tokens
      messagesToSummarize: [
        makeUser("History work 1: " + "h".repeat(2_000)),
        makeAssistant({ text: "Completed step 1 in compaction-guard.ts" }),
      ],
      turnPrefixMessages: [
        makeUser("Original split-turn request"),
        makeAssistant({ text: "Turn prefix progress" }),
      ],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow,
      customInstructions,
      reason: "threshold",
    });

    assert.equal(res.previousSummaryTrimmed, true);
    assert.ok(
      prep.messagesToSummarize.length > 0,
      "must never empty messagesToSummarize so Pi never skips history summarization on split turns",
    );
    assert.ok(res.messagesToSummarize!.afterTokens <= res.messagesToSummarize!.budgetTokens);

    const afterSerialized = serializeConversation(convertToLlm(prep.messagesToSummarize));
    const totalChars = afterSerialized.length + 3_000 + prep.previousSummary.length + customInstructions.length;
    const room = piClampMaxTokensToContext(contextWindow, totalChars, maxOutputTokens);
    assert.ok(room >= 2_000, `small split-turn model must retain >= 2000 output tokens, got ${room}`);
  });

  it("caps previousSummary even when only 16 to 31 tokens remain after fixed overhead", () => {
    const contextWindow = 8_192;
    const maxOutputTokens = 4_096;
    const customInstructions = "C".repeat(4_080); // 3000 + 4080 = 7080 chars -> 2023 tokens -> 25 remaining
    const prep = {
      isSplitTurn: false,
      previousSummary: "S".repeat(12_250), // ~3500 tokens
      messagesToSummarize: [makeUser("Manual /compact work: " + "w".repeat(2_000))],
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow,
      customInstructions,
      reason: "manual",
    });

    assert.equal(res.previousSummaryTrimmed, true);
    assert.equal(res.messagesToSummarize?.trimmed, true);
    assert.ok(prep.messagesToSummarize.length > 0);
    assert.ok(res.messagesToSummarize!.afterTokens <= res.messagesToSummarize!.budgetTokens);

    const afterSerialized = serializeConversation(convertToLlm(prep.messagesToSummarize));
    const totalChars = afterSerialized.length + 3_000 + customInstructions.length + prep.previousSummary.length;
    const room = piClampMaxTokensToContext(contextWindow, totalChars, maxOutputTokens);
    assert.ok(room >= 2_000, `manual compaction must retain >= 2000 output tokens, got ${room}`);
  });

  it("never empties messagesToSummarize when customInstructions alone exhausts the prompt budget", () => {
    const prep = {
      isSplitTurn: true,
      previousSummary: "Short summary",
      messagesToSummarize: [makeUser("Important unsummarized work")],
      turnPrefixMessages: [makeUser("Split turn request")],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 8_192,
      customInstructions: "I".repeat(20_000),
      reason: "manual",
    });

    assert.equal(prep.messagesToSummarize.length, 1, "must never wipe messagesToSummarize to empty array");
    assert.equal(res.messagesToSummarize?.trimmed, false);
  });

  it("logs budget-exhausted pass-through warn for messagesToSummarize without within-budget debug", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: false,
      previousSummary: "Short summary",
      messagesToSummarize: [makeUser("Important unsummarized work")],
      turnPrefixMessages: [],
    };

    guardCompactionPreparation(prep, {
      contextWindow: 8_192,
      customInstructions: "I".repeat(20_000),
      reason: "manual",
      log: logger,
    });

    const warnEntry = entries.find(
      (e) =>
        e.level === "warn" &&
        e.args[0] === "compaction_guard_budget_exhausted_by_overhead" &&
        e.args[1]?.target === "messagesToSummarize",
    );
    assert.ok(warnEntry);
    assert.equal(warnEntry.args[1].action, "pass_through");
    assert.ok(
      entries.some(
        (e) =>
          e.level === "debug" &&
          e.args[0] === "compaction_guard_skipped_budget_exhausted" &&
          e.args[1]?.target === "messagesToSummarize" &&
          e.args[1]?.action === "pass_through",
      ),
    );
    assert.equal(
      entries.some((e) => e.args[0] === "compaction_guard_within_budget"),
      false,
    );
  });

  it("still applies Stage 1 elision when overhead exhausts budget on bulky payloads", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: false,
      previousSummary: "",
      messagesToSummarize: [
        makeUser("Inspect huge tool output"),
        makeToolResult("tc-huge", `HEAD_${"z".repeat(6_000)}_TAIL`, "bash"),
      ],
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 8_192,
      customInstructions: "I".repeat(20_000),
      reason: "manual",
      log: logger,
    });

    assert.equal(res.messagesToSummarize?.trimmed, true);
    assert.equal(res.messagesToSummarize?.stage, 1);
    assert.equal(prep.messagesToSummarize.length, 2, "Stage 1 must never drop messages");
    assert.match(prep.messagesToSummarize[1].content[0].text, /chars elided for compaction/);
    assert.ok(
      entries.some(
        (e) =>
          e.level === "warn" &&
          e.args[0] === "compaction_guard_budget_exhausted_by_overhead" &&
          e.args[1]?.action === "stage1_only",
      ),
    );
    assert.equal(
      entries.some((e) => e.args[0] === "compaction_guard_within_budget"),
      false,
    );
  });

  it("logs within-budget debug when a tiny target fits under a sub-16 token allowance", () => {
    const { logger, entries } = createFakeLogger();
    // 8192 window -> 2048 maxPromptTokens; 3000 fixed + 4130 custom = 7130 chars -> 2038 overhead -> 10 tokens left.
    const prep = {
      isSplitTurn: false,
      previousSummary: "",
      messagesToSummarize: [makeUser("Hi")], // ~3 tokens <= 10 tokens
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 8_192,
      customInstructions: "C".repeat(4_130),
      reason: "manual",
      log: logger,
    });

    assert.equal(res.trimmed, false);
    const withinEntry = entries.find((e) => e.level === "debug" && e.args[0] === "compaction_guard_within_budget");
    assert.ok(withinEntry);
    assert.ok(withinEntry.args[1].estimatedTokens <= withinEntry.args[1].budgetTokens);
    assert.equal(
      entries.some((e) => e.args[0] === "compaction_guard_budget_exhausted_by_overhead"),
      false,
    );
  });

  it("keeps turnPrefixMessages non-empty when overhead exhausts prefix budget", () => {
    const prep = {
      isSplitTurn: true,
      previousSummary: "",
      messagesToSummarize: [],
      turnPrefixMessages: [makeUser("Split turn request: " + "r".repeat(500))],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 16_384,
      customInstructions: "I".repeat(40_000),
      reason: "manual",
    });

    assert.equal(prep.turnPrefixMessages.length, 1);
    assert.equal(res.turnPrefixMessages?.trimmed, false);
  });

  it("logs budget-exhausted pass-through diagnostics for turnPrefixMessages without within-budget debug", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: true,
      previousSummary: "",
      messagesToSummarize: [],
      turnPrefixMessages: [makeUser("Split turn request: " + "r".repeat(500))],
    };

    guardCompactionPreparation(prep, {
      contextWindow: 16_384,
      customInstructions: "I".repeat(40_000),
      reason: "manual",
      log: logger,
    });

    const warnEntry = entries.find(
      (e) =>
        e.level === "warn" &&
        e.args[0] === "compaction_guard_budget_exhausted_by_overhead" &&
        e.args[1]?.target === "turnPrefixMessages",
    );
    assert.ok(warnEntry);
    assert.equal(warnEntry.args[1].action, "pass_through");
    assert.ok(
      entries.some(
        (e) =>
          e.level === "debug" &&
          e.args[0] === "compaction_guard_skipped_budget_exhausted" &&
          e.args[1]?.target === "turnPrefixMessages" &&
          e.args[1]?.action === "pass_through",
      ),
    );
    assert.equal(
      entries.some((e) => e.args[0] === "compaction_guard_within_budget"),
      false,
    );
  });

  it("does not emit compaction_guard_within_budget when target arrays are empty", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: true,
      previousSummary: "Existing summary",
      messagesToSummarize: [],
      turnPrefixMessages: [],
    };

    const res = guardCompactionPreparation(prep, {
      contextWindow: 64_000,
      reason: "manual",
      log: logger,
    });

    assert.equal(res.guarded, true);
    assert.equal(res.trimmed, false);
    assert.equal(
      entries.some((e) => e.args[0] === "compaction_guard_within_budget"),
      false,
    );
  });

  it("reports shared previousSummaryTrimmed consistently across split-turn trim logs", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: true,
      previousSummary: "S".repeat(60_000),
      messagesToSummarize: Array.from({ length: 30 }, (_, i) => makeUser(`History ${i}: ${"h".repeat(1_500)}`)),
      turnPrefixMessages: [
        makeUser("Opening request"),
        ...Array.from({ length: 30 }, (_, i) => makeAssistant({ text: `Step ${i}: ${"p".repeat(1_500)}` })),
      ],
    };

    guardCompactionPreparation(prep, {
      contextWindow: 16_384,
      reason: "overflow",
      log: logger,
    });

    const msgLog = entries.find(
      (e) => e.level === "info" && e.args[0] === "compaction_guard_trimmed" && e.args[1]?.target === "messagesToSummarize",
    );
    const prefixLog = entries.find(
      (e) => e.level === "info" && e.args[0] === "compaction_guard_trimmed" && e.args[1]?.target === "turnPrefixMessages",
    );
    assert.ok(msgLog);
    assert.ok(prefixLog);
    assert.equal(msgLog.args[1].previousSummaryTrimmed, true);
    assert.equal(prefixLog.args[1].previousSummaryTrimmed, true);
    assert.deepEqual(Object.keys(prefixLog.args[1]).sort(), Object.keys(msgLog.args[1]).sort());
  });

  it("satisfies estimatedTokens <= budgetTokens whenever compaction_guard_within_budget is logged", () => {
    const { logger, entries } = createFakeLogger();
    const prep = {
      isSplitTurn: true,
      previousSummary: "## Goal\nShort",
      messagesToSummarize: [makeUser("Small history")],
      turnPrefixMessages: [makeUser("Small split turn")],
    };

    guardCompactionPreparation(prep, {
      contextWindow: 64_000,
      reason: "threshold",
      log: logger,
    });

    const withinLogs = entries.filter((e) => e.level === "debug" && e.args[0] === "compaction_guard_within_budget");
    assert.equal(withinLogs.length, 2);
    for (const entry of withinLogs) {
      assert.ok(
        entry.args[1].estimatedTokens <= entry.args[1].budgetTokens,
        `expected estimatedTokens (${entry.args[1].estimatedTokens}) <= budgetTokens (${entry.args[1].budgetTokens})`,
      );
    }
  });

  it("prevents clampMaxTokensToContext starvation on a 250% overflow transcript", () => {
    const contextWindow = 64_000;
    const maxOutputTokens = 16_384;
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
    assert.equal(afterRoom, maxOutputTokens);
  });

  it("guards session_before_compact for every compaction trigger reason", () => {
    const { emitBeforeCompact } = createGuardHarness();

    for (const reason of ["manual", "threshold", "overflow"] as const) {
      const prep = {
        isSplitTurn: false,
        messagesToSummarize: Array.from({ length: 30 }, (_, i) => makeUser(`M${i}: ${"x".repeat(2_000)}`)),
        turnPrefixMessages: [],
      };
      const ret = emitBeforeCompact(
        { type: "session_before_compact", reason, preparation: prep },
        { model: { contextWindow: 16_384 } },
      );
      assert.equal(ret, undefined, "guard must never cancel compaction");
      const budget = computeCompactionConversationBudget(16_384, 3_000).conversationBudgetTokens;
      assert.ok(estimateSerializedConversationTokens(prep.messagesToSummarize) <= budget);
    }
  });

  it("skips cleanly when ctx.model.contextWindow is missing", () => {
    const { logger, entries } = createFakeLogger();
    const { emitBeforeCompact } = createGuardHarness(logger);

    const ret = emitBeforeCompact(
      { type: "session_before_compact", reason: "manual", preparation: { messagesToSummarize: [makeUser("hi")] } },
      {},
    );
    assert.equal(ret, undefined);
    assert.ok(entries.some((e) => e.level === "debug" && e.args[0] === "compaction_guard_skipped_no_context_window"));
  });

  it("fails soft without cancelling compaction when reading ctx.model throws", () => {
    const { logger, entries } = createFakeLogger();
    const { emitBeforeCompact } = createGuardHarness(logger);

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
