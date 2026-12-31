/**
 * Unit and real pi-tui / SessionManager end-to-end integration tests for /qa
 * human Q&A reader overlay, 1-key section quoting, configurable shortcut
 * (qa_overlay_shortcut), and buried-answer widget (#1453).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SessionManager,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  extractQaFromSession,
  extractQaHistory,
  extractQaTreeHistory,
  isAutomatedUserMessage,
  jumpToQaPair,
  type QaSessionEntryInput,
} from "../../../extensions/orchestrator/qa-overlay.js";

function userEntry(id: string, content: unknown, timestamp = "2026-11-27T10:00:00.000Z"): QaSessionEntryInput {
  return {
    type: "message",
    id,
    timestamp,
    message: { role: "user", content },
  };
}

function assistantEntry(id: string, content: unknown, timestamp = "2026-11-27T10:00:05.000Z"): QaSessionEntryInput {
  return {
    type: "message",
    id,
    timestamp,
    message: { role: "assistant", content },
  };
}

function customEntry(
  id: string,
  customType: string,
  content: string,
  display = true,
  timestamp = "2026-11-27T10:01:00.000Z",
  details?: Record<string, unknown>,
): QaSessionEntryInput {
  return {
    type: "custom_message",
    id,
    timestamp,
    customType,
    content,
    display,
    ...(details ? { details } : {}),
  };
}






describe("extractQaHistory", () => {
  it("extracts human Q&A pairs newest-first with core edge cases", () => {
    const cases: Array<{
      name: string;
      branch: QaSessionEntryInput[];
      expected: Array<{ question: string; answer: string; answerEntryId: string }>;
    }> = [
      {
        name: "newest-first, skipping unanswered prompts",
        branch: [
          userEntry("u1", "First question"),
          assistantEntry("a1", [{ type: "text", text: "First answer" }]),
          userEntry("u2", "Second question"),
          assistantEntry("a2", [{ type: "text", text: "Second answer" }]),
          userEntry("u3", "Still waiting"),
        ],
        expected: [
          { question: "Second question", answer: "Second answer", answerEntryId: "a2" },
          { question: "First question", answer: "First answer", answerEntryId: "a1" },
        ],
      },
      {
        name: "keeps final assistant text across multi-tool turns, ignoring thinking blocks",
        branch: [
          userEntry("u1", "Fix parser"),
          assistantEntry("a1", [
            { type: "text", text: "Let me inspect parser.ts." },
            { type: "toolCall", id: "tc1", name: "read", arguments: {} },
          ]),
          { type: "message", id: "tr1", message: { role: "toolResult", content: [{ type: "text", text: "file" }] } },
          assistantEntry("a2", [
            { type: "thinking", thinking: "Internal scratchpad" },
            { type: "text", text: "### Summary\n1. Fixed null handling" },
          ]),
        ],
        expected: [{ question: "Fix parser", answer: "### Summary\n1. Fixed null handling", answerEntryId: "a2" }],
      },
      {
        name: "uses [Image] placeholder for image-only human prompts",
        branch: [
          userEntry("u1", [{ type: "image", data: "abc", mimeType: "image/png" }]),
          assistantEntry("a1", [{ type: "text", text: "That screenshot shows a CSS flex wrap issue." }]),
        ],
        expected: [
          { question: "[Image]", answer: "That screenshot shows a CSS flex wrap issue.", answerEntryId: "a1" },
        ],
      },
    ];

    for (const { name, branch, expected } of cases) {
      const history = extractQaHistory(branch);
      assert.deepEqual(
        history.pairs.map((p) => ({ question: p.question, answer: p.answer, answerEntryId: p.answerEntryId })),
        expected,
        name,
      );
      assert.equal(history.buriedLatest, null, name);
      assert.equal(history.backgroundTurnsAfterLatest, 0, name);
    }
  });

  it("excludes background turns from human pairs and marks the latest answer buried", () => {
    const cases: Array<{ name: string; background: QaSessionEntryInput[]; backgroundTurns?: number }> = [
      {
        name: "async-agent-result background replies",
        background: [
          customEntry("c1", "async-agent-result", "## Async Agent Result: tests ✅"),
          assistantEntry("a2", [{ type: "text", text: "Async test run passed." }]),
        ],
        backgroundTurns: 1,
      },
      {
        name: "COMS inbound turns",
        background: [
          customEntry("c1", "from peer-1 @ /repo", "[from peer-1 @ /repo] Done!"),
          assistantEntry("a2", [{ type: "text", text: "Thanks peer-1." }]),
        ],
      },
      {
        name: "task-focus-reminder background turns",
        background: [
          customEntry("c1", "task-focus-reminder", "[Task Focus Reminder] Resume #2"),
          assistantEntry("a2", [{ type: "text", text: "Resuming task #2." }]),
        ],
      },
      {
        name: "reload-flag-done background turns",
        background: [
          customEntry("c1", "reload-flag-done", "Reload finished"),
          assistantEntry("a2", [{ type: "text", text: "Reloaded." }]),
        ],
      },
      {
        name: "idle subagent-chain-error recovery with separateTurn detail",
        background: [
          customEntry(
            "c1",
            "subagent-chain-error",
            "[system message — not written by the user]\nChain stopped",
            true,
            "2026-11-27T10:02:00.000Z",
            { separateTurn: true },
          ),
          assistantEntry("a2", [{ type: "text", text: "Chain recovery acknowledged." }]),
        ],
      },
      {
        name: "post-answer subagent-chain-error without details",
        background: [
          customEntry("c1", "subagent-chain-error", "[system message — not written by the user]\nChain stalled"),
          assistantEntry("a2", [{ type: "text", text: "Recovered stalled chain." }]),
        ],
      },
    ];

    for (const { name, background, backgroundTurns } of cases) {
      const history = extractQaHistory([
        userEntry("u1", "Question"),
        assistantEntry("a1", [{ type: "text", text: "Human answer." }]),
        ...background,
      ]);
      assert.equal(history.pairs.length, 1, name);
      assert.equal(history.pairs[0].answer, "Human answer.", name);
      assert.equal(history.buriedLatest?.answerEntryId, "a1", name);
      if (backgroundTurns !== undefined) assert.equal(history.backgroundTurnsAfterLatest, backgroundTurns, name);
    }
  });

  it("excludes automated user-role prompts from human pairs", () => {
    for (const [text, expected] of [
      ["[system message — not written by the user]\nBlocked", true],
      ["/reload-flag", true],
      ["[from peer-2 @ /tmp] ping", true],
      ["## Async Agent Result: build", true],
      ["[Task Focus Reminder] continue", true],
      ["How do I run tests?", false],
    ] as Array<[string, boolean]>) {
      assert.equal(isAutomatedUserMessage(text), expected, text);
    }

    const history = extractQaHistory([
      userEntry("u0", "/reload-flag"),
      assistantEntry("a0", [{ type: "text", text: "Reloading..." }]),
      userEntry("u1", "How do I run tests?"),
      assistantEntry("a1", [{ type: "text", text: "Run tox." }]),
      userEntry("u2", "[Cron: monitor] check CI"),
      assistantEntry("a2", [{ type: "text", text: "CI green." }]),
    ]);
    assert.equal(history.pairs.length, 1);
    assert.equal(history.pairs[0].question, "How do I run tests?");
    assert.equal(history.buriedLatest?.answerEntryId, "a1");
  });
});

describe("later replies of background turns (#2383)", () => {
  const text = (value: string) => [{ type: "text", text: value }];
  // A question that arrives while the agent deploys: that turn ends with the deploy report, a background turn answers.
  const question = [
    userEntry("u0", "Deploy it"),
    assistantEntry("t0", [{ type: "toolCall", id: "tc0", name: "bash", arguments: {} }]),
    userEntry("u1", "Which port does the hub use?"),
    assistantEntry("a1", text("Deployed without errors.")),
  ];
  const answered = [
    ...question,
    customEntry("c1", "async-agent-result", "## Async Agent Result: tests"),
    assistantEntry("p1", [...text("Let me look."), { type: "toolCall", id: "tc1", name: "read", arguments: {} }]),
    assistantEntry("a2", text("### Hub port\nThe hub uses the default port.\n1. Change it in the settings"), "2026-11-27T10:05:00.000Z"),
    customEntry("c2", "from peer-1", "[from peer-1 @ /repo] Done"),
    assistantEntry("a3", text("Thanks, peer.")),
  ];

  it("keeps only the final reply of each background turn, until the next message of the user", () => {
    const { pairs, buriedLatest } = extractQaHistory([
      ...answered,
      userEntry("u2", "Next question"),
      assistantEntry("a4", text("Next answer")),
    ]);
    assert.deepEqual(pairs.map((p) => [p.answerEntryId, p.laterReplies?.map((r) => r.entryId)]), [
      ["a4", undefined],
      ["a1", ["a2", "a3"]],
    ]);
    assert.equal(pairs[1].laterReplies?.[0].timestamp, "2026-11-27T10:05:00.000Z");
    assert.equal(buriedLatest, null);
  });

  it("keeps the replies of the active branch when the tree forks after the answer", () => {
    const node = (entry: QaSessionEntryInput, children: unknown[] = []) => ({ entry, children });
    const background = (id: string) =>
      node(customEntry(`c-${id}`, "async-agent-result", "## Async Agent Result: x"), [
        node(assistantEntry(id, text(`Reply ${id}`))),
      ]);
    const roots = [
      node(userEntry("u1", "Question"), [
        node(assistantEntry("a1", text("Answer")), [
          background("other"),
          background("active"),
          node(userEntry("u2", "Sibling question"), [node(assistantEntry("a2", text("Sibling answer")))]),
        ]),
      ]),
    ];
    const history = extractQaTreeHistory(roots as never, "active");
    assert.equal(history.hasOtherBranches, true);
    for (const pairs of [history.active.pairs, history.allPairs]) {
      assert.deepEqual(
        pairs.find((p) => p.id === "a1")?.laterReplies?.map((r) => r.entryId),
        ["active"],
      );
    }
  });
});

describe("Pi native SessionManager.getTree(), labels, all-branches toggle, and ctx.navigateTree() (#1597)", () => {
  const usage = {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  function appendUser(sm: SessionManager, text: string, timestamp: number): string {
    return sm.appendMessage({
      role: "user",
      content: [{ type: "text", text }],
      timestamp,
    });
  }


  function appendToolCallTurn(
    sm: SessionManager,
    text: string,
    toolCallId: string,
    toolName: string,
    timestamp: number,
  ): string {
    return sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }, { type: "toolCall", id: toolCallId, name: toolName, arguments: {} }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage,
      stopReason: "toolUse",
      timestamp,
    });
  }

  function appendToolResult(
    sm: SessionManager,
    toolCallId: string,
    toolName: string,
    text: string,
    timestamp: number,
  ): string {
    return sm.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp,
    });
  }



  it("targets completing toolResult entries and blocks jumps on unfinished tool calls", async () => {
    const sm = SessionManager.inMemory("/tmp/qa-tool-result-jump");
    appendUser(sm, "Inspect config", 1_795_788_000_000);
    const a1 = appendToolCallTurn(sm, "Reading config file now.", "tc-1", "read", 1_795_788_005_000);
    const tr1 = appendToolResult(sm, "tc-1", "read", "{}", 1_795_788_006_000);

    const pair = extractQaFromSession({ sessionManager: sm }).active.pairs[0];
    assert.equal(pair.answerEntryId, a1);
    assert.equal(pair.jumpTargetEntryId, tr1);
    assert.equal(pair.hasUnfinishedToolCall, undefined);

    const navTargets: string[] = [];
    const okCtx = {
      cwd: "/tmp/qa-tool-result-jump",
      hasUI: true,
      sessionManager: sm,
      isIdle: () => true,
      navigateTree: async (targetId: string) => {
        navTargets.push(targetId);
        return { cancelled: false };
      },
      ui: { notify() {} },
    } as unknown as ExtensionCommandContext;
    assert.equal((await jumpToQaPair(okCtx, pair)).jumped, true);
    assert.deepEqual(navTargets, [tr1]);

    // Turns that end with an unfinished tool call never jump
    for (const { name, withMismatchedResult } of [
      { name: "open tool call with no result", withMismatchedResult: false },
      { name: "toolResult carrying a different toolCallId", withMismatchedResult: true },
    ]) {
      const blocked = SessionManager.inMemory(withMismatchedResult ? "/tmp/qa-mismatched-tc" : "/tmp/qa-unfinished-tc");
      appendUser(blocked, "Run build", 1_795_788_000_000);
      appendToolCallTurn(blocked, "Starting build...", "tc-open", "bash", 1_795_788_005_000);
      if (withMismatchedResult) {
        appendToolResult(blocked, "tc-unrelated", "read", "wrong result", 1_795_788_006_000);
      }

      const blockedPair = extractQaFromSession({ sessionManager: blocked }).active.pairs[0];
      assert.equal(blockedPair.hasUnfinishedToolCall, true, name);
      assert.equal(blockedPair.jumpTargetEntryId, undefined, name);

      const notifications: Array<{ msg: string; level?: string }> = [];
      let navCalled = false;
      const blockCtx = {
        cwd: "/tmp/qa-blocked-jump",
        hasUI: true,
        sessionManager: blocked,
        isIdle: () => true,
        navigateTree: async () => {
          navCalled = true;
          return { cancelled: false };
        },
        ui: { notify: (msg: string, level?: string) => notifications.push({ msg, level }) },
      } as unknown as ExtensionCommandContext;

      const res = await jumpToQaPair(blockCtx, blockedPair);
      assert.equal(res.jumped, false, name);
      assert.equal(res.reason, "unfinished-tool-call", name);
      assert.equal(navCalled, false, name);
      assert.ok(notifications.some((n) => n.level === "warning" && /unfinished tool call/.test(n.msg)), name);
    }
  });
});
