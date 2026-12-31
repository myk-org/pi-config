/**
 * Unit tests for compaction input-budget guard (`session_before_compact`, issue #1762).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import {
  COMPACTION_CHARS_PER_TOKEN,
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
