/**
 * Unit and real pi-tui / SessionManager end-to-end integration tests for /qa
 * human Q&A reader overlay, 1-key section quoting, configurable shortcut
 * (qa_overlay_shortcut), and buried-answer widget (#1453).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  stripTerminalSequences,
  type Terminal,
} from "@earendil-works/pi-tui";
import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  SETTINGS_KEYS,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  CRON_USER_MESSAGE_ENTRY_TYPE,
  QA_HINT_WIDGET_KEY,
  QaListOverlay,
  buildQaDetailLines,
  createDetailBodyLinesGetter,
  extractAnswerSections,
  extractAnswerTitle,
  extractQaFromSession,
  extractQaHistory,
  extractQaTreeHistory,
  filterQaPairs,
  formatQaPlainText,
  isAutomatedUserMessage,
  jumpToQaPair,
  openQaOverlay,
  registerQaOverlay,
  resolveConfiguredQaShortcut,
  type QaListResult,
  type QaSessionEntryInput,
} from "../../../extensions/orchestrator/qa-overlay.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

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

function createFakePi() {
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const eventListeners = new Map<string, Array<(data: unknown) => void>>();
  const sentMessages: any[] = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];

  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    events: {
      on(event: string, fn: (data: unknown) => void) {
        const list = eventListeners.get(event) ?? [];
        list.push(fn);
        eventListeners.set(event, list);
      },
      emit(event: string, data: unknown) {
        for (const fn of eventListeners.get(event) ?? []) {
          fn(data);
        }
      },
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
    },
    registerCommand(name: string, opts: any) {
      commands.set(name, opts);
    },
    registerShortcut(key: string, opts: any) {
      shortcuts.set(key, opts);
    },
    sendMessage(msg: any, opts?: any) {
      sentMessages.push({ msg, opts });
    },
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: any, ctx: any): Promise<void> {
    for (const fn of handlers.get(event) ?? []) {
      await fn(payload, ctx);
    }
  }

  return { pi, commands, shortcuts, handlers, sentMessages, appendedEntries, emit };
}

function createMockCtx(options: {
  cwd: string;
  branch: unknown[];
  hasUI?: boolean;
  sessionId?: string;
  customInputs?: string[][];
  keybindings?: ReturnType<typeof fakeKeybindings>;
}) {
  const notifications: Array<{ msg: string; level?: string }> = [];
  const pasted: string[] = [];
  const widgets = new Map<string, { content: any; options: any }>();
  let customCalls = 0;

  const ctx = {
    cwd: options.cwd,
    hasUI: options.hasUI ?? true,
    sessionManager: {
      getSessionId: () => options.sessionId ?? "sess-qa-test",
      getBranch: () => options.branch,
    },
    ui: {
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      pasteToEditor(text: string) {
        pasted.push(text);
      },
      setWidget(key: string, content: any, opts?: any) {
        if (content === undefined) widgets.delete(key);
        else widgets.set(key, { content, options: opts });
      },
      async custom<T>(factory: any): Promise<T> {
        const inputs = options.customInputs?.[customCalls] ?? ["\x1b"];
        customCalls += 1;
        let resolved: T | undefined;
        let isDone = false;
        const done = (val: T) => {
          resolved = val;
          isDone = true;
        };
        const comp = await factory(
          fakeTui({ rows: 24 }),
          fakeTheme(),
          options.keybindings ?? fakeKeybindings(),
          done,
        );
        comp.render(100);
        for (const seq of inputs) {
          if (isDone) break;
          comp.handleInput?.(seq);
          if (!isDone) comp.render(100);
        }
        comp.dispose?.();
        return resolved as T;
      },
    },
  } as unknown as ExtensionCommandContext;

  return { ctx, notifications, pasted, widgets, getCustomCalls: () => customCalls };
}

/** Fake pi harness with the /qa overlay already registered (parent-session env). */
function createRegisteredHarness(cwd: string) {
  const harness = createFakePi();
  withSubagentChildEnv(undefined, () => {
    registerQaOverlay(harness.pi, { cwd });
    return undefined;
  });
  return harness;
}

/** Answered human pair followed by a background async-agent turn (buries the answer). */
function buriedBranch(): QaSessionEntryInput[] {
  return [
    userEntry("u1", "Which PR should merge first?"),
    assistantEntry("a1", [{ type: "text", text: "PR #1453 first." }]),
    customEntry("c1", "async-agent-result", "## Async Agent Result: ci"),
    assistantEntry("a2", [{ type: "text", text: "CI passed." }]),
  ];
}

/** Isolated temp dir + global settings path per test, restoring env afterwards. */
function useQaSettingsDir(prefix: string): () => string {
  let tempDir = "";
  let prevEnv: string | undefined;
  beforeEach(() => {
    tempDir = makeTempDir(prefix);
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(tempDir, "global-settings.json"));
    prevEnv = process.env.PI_QA_OVERLAY_SHORTCUT;
    delete process.env.PI_QA_OVERLAY_SHORTCUT;
    clearSettingsCache();
  });
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.PI_QA_OVERLAY_SHORTCUT;
    else process.env.PI_QA_OVERLAY_SHORTCUT = prevEnv;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(tempDir, { recursive: true, force: true });
  });
  return () => tempDir;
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

  it("treats passive notices as non-burying and preserves human pairing", () => {
    const cases: Array<{ name: string; branch: QaSessionEntryInput[]; answer: string }> = [
      {
        name: "passive coms-peer-joined notices",
        answer: "Widgets render above or below the editor.",
        branch: [
          userEntry("u1", "Explain widgets"),
          customEntry("c1", "coms-peer-joined", "📡 Peer joined: worker-1", true),
          assistantEntry("a1", [{ type: "text", text: "Widgets render above or below the editor." }]),
        ],
      },
      {
        name: "hidden mid-turn context injections",
        answer: "Settings look valid.",
        branch: [
          userEntry("u1", "Check settings"),
          customEntry("c1", "orchestrator-turn-context", "Rules...", false),
          customEntry("c1b", "trail-turn-context", "Starting points...", false),
          customEntry("c1c", "review-lessons-turn-context", "<review-lessons>...</review-lessons>", false),
          customEntry("c2", "tool-arg-rejected", "[system message — not written by the user]\nRetry", true),
          assistantEntry("a1", [{ type: "text", text: "Settings look valid." }]),
        ],
      },
      {
        name: "passive memory-reminder after the answer",
        answer: "Updated README.md.",
        branch: [
          userEntry("u1", "Update docs"),
          assistantEntry("a1", [{ type: "text", text: "Updated README.md." }]),
          customEntry("c1", "memory-reminder", "📝 Memory reminder", true),
        ],
      },
      {
        name: "headless qa-overlay output after the answer",
        answer: "Added /qa overlay.",
        branch: [
          userEntry("u1", "Summarize changes"),
          assistantEntry("a1", [{ type: "text", text: "Added /qa overlay." }]),
          customEntry("c1", "qa-overlay", "Human Q&A (1):\n1. Q: Summarize changes", true),
        ],
      },
    ];

    for (const { name, branch, answer } of cases) {
      const history = extractQaHistory(branch);
      assert.equal(history.pairs.length, 1, name);
      assert.equal(history.pairs[0].answer, answer, name);
      assert.equal(history.buriedLatest, null, name);
      assert.equal(history.backgroundTurnsAfterLatest, 0, name);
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

  it("preserves human pairing across mid-turn background retries", () => {
    const cases: Array<{ name: string; branch: QaSessionEntryInput[]; answer: string }> = [
      {
        name: "subagent-chain-error retry after an open tool call",
        branch: [
          userEntry("u1", "Run build chain"),
          assistantEntry("a1", [
            { type: "text", text: "Spawning chain." },
            { type: "toolCall", id: "tc1", name: "subagent", arguments: {} },
          ]),
          customEntry("c1", "subagent-chain-error", "[system message — not written by the user]\nMissing taskId"),
          assistantEntry("a2", [{ type: "text", text: "Chain spawned after retry." }]),
        ],
        answer: "Chain spawned after retry.",
      },
      {
        name: "skill-maintenance-nudge steer after a tool result",
        branch: [
          userEntry("u1", "Check PR review status"),
          assistantEntry("a1", [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }]),
          { type: "message", id: "tr1", message: { role: "toolResult", content: [{ type: "text", text: "failed" }] } },
          customEntry(
            "c1",
            "skill-maintenance-nudge",
            "The guidance from skill `qodo-review` just failed. Fix the skill now.",
            true,
          ),
          assistantEntry("a2", [{ type: "text", text: "Fixed the command; PR #1475 is clean." }]),
        ],
        answer: "Fixed the command; PR #1475 is clean.",
      },
    ];

    for (const { name, branch, answer } of cases) {
      const history = extractQaHistory(branch);
      assert.equal(history.pairs.length, 1, name);
      assert.equal(history.pairs[0].answer, answer, name);
      assert.equal(history.buriedLatest, null, name);
    }
  });

  it("clears buried state on newer human prompts and never restores it for older pairs", () => {
    const newerFollows = extractQaHistory([
      userEntry("u1", "Old question"),
      assistantEntry("a1", [{ type: "text", text: "Old answer" }]),
      customEntry("c1", "async-agent-result", "## Async Agent Result: job"),
      assistantEntry("a2", [{ type: "text", text: "Job finished" }]),
      userEntry("u2", "New question"),
      assistantEntry("a3", [{ type: "text", text: "New answer" }]),
    ]);
    assert.equal(newerFollows.pairs.length, 2);
    assert.equal(newerFollows.buriedLatest, null);
    assert.equal(newerFollows.backgroundTurnsAfterLatest, 0);

    // The newer question takes the background reply as its answer (#2383); the older pair does not get it.
    const newerSilent = extractQaHistory([
      userEntry("u1", "Old question"),
      assistantEntry("a1", [{ type: "text", text: "Old answer" }]),
      userEntry("u2", "Newer question without a reply in its own turn"),
      customEntry("c1", "async-agent-result", "## Async Agent Result: job"),
      assistantEntry("a2", [{ type: "text", text: "Async job completed." }]),
    ]);
    assert.deepEqual(newerSilent.pairs.map((p) => [p.answerEntryId, p.laterReplies]), [
      ["a2", undefined],
      ["a1", undefined],
    ]);
    assert.equal(newerSilent.buriedLatest, null);
    assert.equal(newerSilent.backgroundTurnsAfterLatest, 0);
  });

  it("excludes cron-dispatched slash commands recorded via cron-user-message", () => {
    const branch: QaSessionEntryInput[] = [
      userEntry("u1", "What should I deploy?"),
      assistantEntry("a1", [{ type: "text", text: "Deploy PR #1475." }]),
      { type: "custom", id: "cm1", customType: CRON_USER_MESSAGE_ENTRY_TYPE, data: { command: "/review-local" } },
      userEntry("u2", "/review-local"),
      assistantEntry("a2", [{ type: "text", text: "Local review clean." }]),
    ];

    const history = extractQaHistory(branch);
    assert.equal(history.pairs.length, 1);
    assert.equal(history.pairs[0].question, "What should I deploy?");
    assert.equal(history.pairs[0].answer, "Deploy PR #1475.");
    assert.equal(history.buriedLatest?.answerEntryId, "a1");
    assert.equal(history.backgroundTurnsAfterLatest, 1);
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

  it("shows, finds and numbers the later replies", () => {
    const { pairs } = extractQaHistory(answered);
    assert.equal(filterQaPairs(pairs, "default port").length, 1);
    assert.match(formatQaPlainText(pairs), /Deployed without errors\. \(\+2 later\)/);
    assert.deepEqual(pairs[0].sections.map((s) => [s.index, s.kind, s.label, s.replyIndex]), [
      [1, "reply", "Hub port", 0],
      [2, "item", "Change it in the settings", 0],
      [3, "reply", "Thanks, peer.", 1],
    ]);
    const lines = buildQaDetailLines(pairs[0], fakeTheme()).map(stripTerminalSequences);
    const first = lines.findIndex((line) => /^\[1\] Later reply · \d\d:\d\d$/.test(line));
    assert.ok(first > lines.indexOf("Deployed without errors."), lines.join("\n"));
    assert.ok(lines.includes("[2] 1. Change it in the settings"), lines.join("\n"));

    const list = new QaListOverlay(fakeTui(), fakeTheme(), pairs, { index: 0, id: pairs[0].id }, () => {});
    assert.match(list.render(120).map(stripTerminalSequences).join("\n"), /\+2 later/);
  });

  it("uses the first later reply as the answer when the turn of the question ended without text", () => {
    const silent = [
      userEntry("u1", "Which port does the hub use?"),
      assistantEntry("t1", [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }]),
      customEntry("c1", "async-agent-result", "## Async Agent Result: x"),
    ];
    assert.deepEqual(extractQaHistory(silent).pairs, []);

    const answered = [...silent, assistantEntry("a1", text("The default port."), "2026-11-27T10:05:00.000Z")];
    const history = extractQaHistory(answered);
    const [pair] = history.pairs;
    assert.equal(pair.answer, "The default port.");
    assert.equal(pair.timestamp, "2026-11-27T10:05:00.000Z");
    assert.equal(pair.jumpTargetEntryId, "a1");
    assert.equal(pair.laterReplies, undefined);
    assert.equal(history.buriedLatest, null);

    const buried = extractQaHistory([
      ...answered,
      customEntry("c2", "async-agent-result", "## Async Agent Result: y"),
      assistantEntry("a2", text("Tests passed.")),
    ]);
    assert.equal(buried.buriedLatest?.answerEntryId, "a1");
    assert.equal(buried.backgroundTurnsAfterLatest, 1);
    assert.deepEqual(buried.pairs[0].laterReplies?.map((r) => r.entryId), ["a2"]);
  });

  it("leaves out cancelled and failed responses", () => {
    const stopped = (id: string, stopReason: string): QaSessionEntryInput =>
      ({ type: "message", id, message: { role: "assistant", content: text("Partial"), stopReason } }) as QaSessionEntryInput;
    const { pairs } = extractQaHistory([
      ...question,
      customEntry("c1", "async-agent-result", "## Async Agent Result: x"),
      stopped("a2", "aborted"),
      customEntry("c2", "async-agent-result", "## Async Agent Result: y"),
      stopped("a3", "error"),
      customEntry("c3", "async-agent-result", "## Async Agent Result: z"),
      stopped("a4", "stop"),
    ]);
    assert.deepEqual(pairs[0].laterReplies?.map((r) => r.entryId), ["a4"]);
  });

  it("does not count a recovery message inside a background turn as another turn", () => {
    const history = extractQaHistory([
      ...question,
      customEntry("c1", "async-agent-result", "## Async Agent Result: x"),
      assistantEntry("a2", text("Malformed")),
      customEntry("c2", "malformed-response-recovery", "Try again"),
      assistantEntry("a3", text("Recovered")),
    ]);
    assert.equal(history.backgroundTurnsAfterLatest, 1);
    assert.deepEqual(history.pairs[0].laterReplies?.map((r) => r.entryId), ["a3"]);
  });

  it("gives replies that are only code different quote labels", () => {
    const code = text("```\nmake\n```");
    const { pairs } = extractQaHistory([
      ...question,
      customEntry("c1", "async-agent-result", "## Async Agent Result: x"),
      assistantEntry("a2", code),
      customEntry("c2", "async-agent-result", "## Async Agent Result: y"),
      assistantEntry("a3", code),
    ]);
    assert.deepEqual(pairs[0].sections.map((s) => s.label), ["later reply 1", "later reply 2"]);
  });

  it("leaves digits for later replies when the answer has many sections", () => {
    const numbered = Array.from({ length: 12 }, (_, i) => `${i + 1}. Item ${i + 1}`).join("\n");
    const { pairs } = extractQaHistory([
      userEntry("u1", "List them"),
      assistantEntry("a1", text(numbered)),
      ...Array.from({ length: 6 }, (_, i) => [
        customEntry(`c${i}`, "async-agent-result", "## Async Agent Result: x"),
        assistantEntry(`r${i}`, text(`Reply ${i}`)),
      ]).flat(),
    ]);
    assert.deepEqual(pairs[0].sections.map((s) => s.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(pairs[0].sections.map((s) => s.replyIndex), [
      undefined, undefined, undefined, undefined, undefined, 0, 1, 2, 3,
    ]);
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

describe("extractAnswerSections", () => {
  it("extracts headings and numbered items in document order", () => {
    const cases: Array<{ name: string; md: string; expected: string[] }> = [
      {
        name: "Markdown headings",
        md: "## Overview\nSome prose\n### Recommendation for Issue #2\nDetails",
        expected: ["1:heading:Overview@0", "2:heading:Recommendation for Issue #2@2"],
      },
      {
        name: "numbered list items with dots or parentheses",
        md: "Options:\n1. **Use SQLite** — fast\n2) Keep `qa_overlay_shortcut` configurable",
        expected: ["1:item:Use SQLite — fast@1", "2:item:Keep qa_overlay_shortcut configurable@2"],
      },
      {
        name: "mixed headings and numbered items preserve document order",
        md: "### Plan\n1. Add setting\n2. Add overlay\n### Risks\nNone",
        expected: ["1:heading:Plan@0", "2:item:Add setting@1", "3:item:Add overlay@2", "4:heading:Risks@3"],
      },
      {
        name: "caps extracted sections at nine slots",
        md: Array.from({ length: 12 }, (_, i) => `${i + 1}. Item ${i + 1}`).join("\n"),
        expected: Array.from({ length: 9 }, (_, i) => `${i + 1}:item:Item ${i + 1}@${i}`),
      },
      {
        name: "ignores headings inside fenced code blocks",
        md: [
          "### Real Heading",
          "```bash",
          "# Shell comment inside fence",
          "1. Not a list item",
          "```",
          "1. Real item",
        ].join("\n"),
        expected: ["1:heading:Real Heading@0", "2:item:Real item@5"],
      },
    ];

    for (const { name, md, expected } of cases) {
      assert.deepEqual(
        extractAnswerSections(md).map((s) => `${s.index}:${s.kind}:${s.label}@${s.lineIndex}`),
        expected,
        name,
      );
    }
  });

  it("selects first meaningful prose line as answer title when skipping code fences", () => {
    const md = "```ts\nconst x = 1;\n```\n\n---\n### Actual Title\nBody";
    assert.equal(extractAnswerTitle(md), "Actual Title");
  });
});

describe("filtering helpers", () => {
  it("filters Q&A pairs across multiple case-insensitive tokens", () => {
    const pairs = extractQaHistory([
      userEntry("u1", "How does auth work?"),
      assistantEntry("a1", [{ type: "text", text: "JWT tokens with refresh." }]),
      userEntry("u2", "How does SQLite lock?"),
      assistantEntry("a2", [{ type: "text", text: "WAL mode with busy timeout." }]),
    ]).pairs;

    const matched = filterQaPairs(pairs, "sqlite wal");
    assert.equal(matched.length, 1);
    assert.equal(matched[0].question, "How does SQLite lock?");
  });
});

describe("QaListOverlay & openQaOverlay", () => {
  const sampleBranch = [
    userEntry("u1", "Explain caching"),
    assistantEntry("a1", [{ type: "text", text: "### Cache Design\n1. Use LRU\n2. Cap entries" }]),
    userEntry("u2", "Recommendation for Issue #2"),
    assistantEntry("a2", [{ type: "text", text: "### Recommendation for Issue #2\n1. Add shortcut\n2. Add hint" }]),
  ];

  it("navigates, filters, and clears the filter in the list overlay", () => {
    const cases: Array<{
      name: string;
      keys: string[];
      frameIndex?: number;
      frameChecks?: RegExp[];
      openQuestion?: string;
      closeResult?: boolean;
    }> = [
      { name: "navigates list rows with down arrow", keys: ["\x1b[B", "\r"], openQuestion: "Explain caching" },
      {
        name: "filters list rows live after pressing slash",
        keys: ["/", "l", "r", "u", "\r"],
        frameIndex: 3,
        frameChecks: [/answers › \/lru/, /1\/2 matching/],
        openQuestion: "Explain caching",
      },
      {
        name: "clears active filter on Escape before closing overlay",
        keys: ["/", "z", "\x1b", "\x1b"],
        frameIndex: 2,
        frameChecks: [/2 answers/],
        closeResult: true,
      },
    ];

    for (const { name, keys, frameIndex, frameChecks, openQuestion, closeResult } of cases) {
      const pairs = extractQaHistory(sampleBranch).pairs;
      const results: QaListResult[] = [];
      const overlay = new QaListOverlay(fakeTui(), fakeTheme(), pairs, { index: 0, id: pairs[0].id }, (r) => {
        results.push(r);
      });

      const frames: string[] = [];
      for (const key of keys) {
        overlay.handleInput(key);
        if (results.length === 0) frames.push(overlay.render(100).join("\n"));
      }
      for (const check of frameChecks ?? []) assert.match(frames[frameIndex!], check, name);
      if (openQuestion !== undefined) {
        assert.equal(results[0]?.action, "open", name);
        if (results[0]?.action === "open") assert.equal(results[0].pair.question, openQuestion, name);
      }
      if (closeResult) assert.deepEqual(results, [{ action: "close" }], name);
    }
  });

  it("pastes quote prefixes from list and detail reader key presses", async () => {
    const cases: Array<{ name: string; customInputs: string[][]; pasted: string | null; customCalls?: number }> = [
      { name: "r in list view", customInputs: [["r"]], pasted: 'Re: "Recommendation for Issue #2" — ' },
      { name: "r in detail reader", customInputs: [["\r"], ["r"]], pasted: 'Re: "Recommendation for Issue #2" — ' },
      { name: "digit 2 in detail reader", customInputs: [["\r"], ["2"]], pasted: 'Re: "Add shortcut" — ' },
      {
        name: "out-of-range digit in detail reader returns to list then closes",
        customInputs: [["\r"], ["9", "\x1b"], ["\x1b"]],
        pasted: null,
        customCalls: 3,
      },
    ];

    for (const { name, customInputs, pasted, customCalls } of cases) {
      const mock = createMockCtx({ cwd: process.cwd(), branch: sampleBranch, customInputs });
      assert.equal(await openQaOverlay(mock.ctx), pasted, name);
      assert.deepEqual(mock.pasted, pasted === null ? [] : [pasted], name);
      if (customCalls !== undefined) assert.equal(mock.getCustomCalls(), customCalls, name);
    }
  });

  it("notifies user when opening /qa with empty Q&A history", async () => {
    const mock = createMockCtx({ cwd: process.cwd(), branch: [] });

    const pasted = await openQaOverlay(mock.ctx);
    assert.equal(pasted, null);
    assert.equal(mock.notifications.length, 1);
    assert.match(mock.notifications[0].msg, /No human Q&A pairs/);
  });

  it("honors remapped tui.select keybindings", async () => {
    const pairs = extractQaHistory(sampleBranch).pairs;
    const results: QaListResult[] = [];
    const navKb = fakeKeybindings((data, action) => {
      if (action === "tui.select.down") return data === "n";
      if (action === "tui.select.confirm") return data === "o";
      return false;
    });
    const overlay = new QaListOverlay(
      fakeTui(),
      fakeTheme(),
      pairs,
      { index: 0, id: pairs[0].id },
      (r) => results.push(r),
      "",
      navKb,
    );
    overlay.handleInput("n");
    overlay.handleInput("o");
    assert.equal(results[0]?.action, "open");
    if (results[0]?.action === "open") assert.equal(results[0].pair.question, "Explain caching");

    const confirmKb = fakeKeybindings((data, action) => {
      if (action === "tui.select.confirm") return data === "o";
      if (action === "tui.select.cancel") return data === "q";
      return false;
    });
    const mock = createMockCtx({
      cwd: process.cwd(),
      branch: sampleBranch,
      keybindings: confirmKb,
      customInputs: [["o"], ["1"]],
    });
    assert.equal(await openQaOverlay(mock.ctx), 'Re: "Recommendation for Issue #2" — ');
  });

  it("returns identical body lines array across repeated calls with the same theme", () => {
    const pair = extractQaHistory(sampleBranch).pairs[0];
    const getBodyLines = createDetailBodyLinesGetter(pair);
    const themeA = fakeTheme();
    const themeB = fakeTheme();

    const first = getBodyLines(themeA);
    const second = getBodyLines(themeA);
    assert.strictEqual(first, second);

    const refreshed = getBodyLines(themeB);
    assert.notStrictEqual(refreshed, first);
    assert.deepEqual(refreshed, first);
  });

  it("reveals later lines when scrolling a long answer in detail reader", async () => {
    const longAnswer = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: detail paragraph text`).join("\n");
    const longBranch = [
      userEntry("u1", "Give me a long answer"),
      assistantEntry("a1", [{ type: "text", text: longAnswer }]),
    ];

    let callNum = 0;
    let initialFrame = "";
    let scrolledFrame = "";
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      sessionManager: { getBranch: () => longBranch },
      ui: {
        notify() {},
        pasteToEditor() {},
        async custom(factory: any) {
          callNum += 1;
          let doneVal: any;
          let closed = false;
          const comp = await factory(fakeTui({ rows: 14 }), fakeTheme(), fakeKeybindings(), (v: any) => {
            doneVal = v;
            closed = true;
          });
          if (callNum === 1) {
            comp.render(80);
            comp.handleInput("\r");
          } else if (callNum === 2) {
            initialFrame = comp.render(80).join("\n");
            for (let i = 0; i < 12; i++) {
              comp.handleInput("j");
            }
            scrolledFrame = comp.render(80).join("\n");
            comp.handleInput("\x1b");
          } else if (!closed) {
            comp.handleInput("\x1b");
          }
          comp.dispose?.();
          return doneVal;
        },
      },
    } as unknown as ExtensionCommandContext;

    await openQaOverlay(ctx);
    assert.match(initialFrame, /Line 1: detail paragraph text/);
    assert.doesNotMatch(initialFrame, /Line 14: detail paragraph text/);
    assert.match(scrolledFrame, /Line 14: detail paragraph text/);
  });
});

describe("qa_overlay_shortcut & buried-answer widget lifecycle", () => {
  const getTempDir = useQaSettingsDir("qa-overlay-");

  it("registers /qa command with alt+q shortcut by default", () => {
    const tempDir = getTempDir();
    assert.equal(SETTINGS_KEYS.qa_overlay_shortcut?.default, "alt+q");
    assert.equal(getSetting(tempDir, "qa_overlay_shortcut"), "alt+q");
    assert.equal(resolveConfiguredQaShortcut(tempDir), "alt+q");

    const harness = createRegisteredHarness(tempDir);
    assert.equal(harness.commands.has("qa"), true);
    assert.equal(harness.shortcuts.has("alt+q"), true);
  });

  it("disables shortcut registration on empty or invalid shortcut", () => {
    const tempDir = getTempDir();
    for (const value of ["", "not-a-valid-key"]) {
      writeFileSync(join(tempDir, ".pi", "pi-config-settings.json"), JSON.stringify({ qa_overlay_shortcut: value }));
      clearSettingsCache();
      assert.equal(resolveConfiguredQaShortcut(tempDir), null, value);

      const harness = createRegisteredHarness(tempDir);
      assert.equal(harness.shortcuts.size, 0, value);
      assert.equal(harness.commands.has("qa"), true, value);
    }
  });

  it("skips registration when PI_SUBAGENT_CHILD=1", () => {
    const tempDir = getTempDir();
    const harness = createFakePi();
    withSubagentChildEnv("1", () => {
      registerQaOverlay(harness.pi, { cwd: tempDir });
      return undefined;
    });
    assert.equal(harness.commands.size, 0);
    assert.equal(harness.shortcuts.size, 0);
  });

  it("shows 1-line dim buried-answer widget above editor after a background turn", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const mock = createMockCtx({ cwd: tempDir, branch: buriedBranch() });

    await harness.emit("agent_end", {}, mock.ctx);
    const widget = mock.widgets.get(QA_HINT_WIDGET_KEY);
    assert.ok(widget);
    assert.deepEqual(widget.options, { placement: "aboveEditor" });
    const comp = widget.content(fakeTui(), fakeTheme());
    const lines = comp.render(120);
    assert.equal(lines.length, 1);
    assert.equal(
      lines[0],
      '💬 Answer ready for "Which PR should merge first?" — Alt+Q to read',
    );
  });

  it("clears buried-answer widget when /qa opens and keeps it dismissed for the same answer", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const branch: unknown[] = buriedBranch();
    const mock = createMockCtx({ cwd: tempDir, branch, customInputs: [["\x1b"]] });

    await harness.emit("agent_end", {}, mock.ctx);
    assert.equal(mock.widgets.has(QA_HINT_WIDGET_KEY), true);

    await harness.commands.get("qa").handler("", mock.ctx);
    assert.equal(mock.widgets.has(QA_HINT_WIDGET_KEY), false);

    branch.push(
      customEntry("c2", "async-agent-result", "## Async Agent Result: job2"),
      assistantEntry("a3", [{ type: "text", text: "Job2 done." }]),
    );
    await harness.emit("agent_end", {}, mock.ctx);
    assert.equal(mock.widgets.has(QA_HINT_WIDGET_KEY), false);
  });

  it("clears buried-answer widget on next human interaction", async () => {
    const tempDir = getTempDir();
    const triggers: Array<{ name: string; event: string; payload: any }> = [
      { name: "interactive input", event: "input", payload: { source: "interactive", text: "Looks good, ship it" } },
      { name: "before_agent_start for a human prompt", event: "before_agent_start", payload: { messageType: "user", prompt: "Next step?" } },
    ];

    for (const { name, event, payload } of triggers) {
      const harness = createRegisteredHarness(tempDir);
      const mock = createMockCtx({ cwd: tempDir, branch: buriedBranch() });

      await harness.emit("agent_end", {}, mock.ctx);
      assert.equal(mock.widgets.has(QA_HINT_WIDGET_KEY), true, name);
      await harness.emit(event, payload, mock.ctx);
      assert.equal(mock.widgets.has(QA_HINT_WIDGET_KEY), false, name);
    }
  });

  it("outputs plain-text summary when /qa runs without UI", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const branch = [
      userEntry("u1", "What changed?"),
      assistantEntry("a1", [{ type: "text", text: "Added /qa overlay." }]),
    ];
    const mock = createMockCtx({ cwd: tempDir, branch, hasUI: false });

    await harness.commands.get("qa").handler("", mock.ctx);
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0].msg.customType, "qa-overlay");
    assert.match(harness.sentMessages[0].msg.content, /What changed\?/);
    assert.equal(
      formatQaPlainText(extractQaHistory(branch).pairs),
      harness.sentMessages[0].msg.content,
    );
  });

  it("tolerates stale contexts with throwing getters during session_start", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);

    const staleCtx = {
      get mode() {
        throw new Error("stale context: mode");
      },
      get hasUI() {
        throw new Error("stale context: hasUI");
      },
      get sessionManager() {
        throw new Error("stale context: sessionManager");
      },
    };

    await assert.doesNotReject(async () => {
      await harness.emit("session_start", {}, staleCtx);
      await harness.emit("agent_end", {}, staleCtx);
      await harness.emit("session_shutdown", {}, staleCtx);
    });
  });

  it("records expanded cron prompt provenance for queued commands", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const mock = createMockCtx({ cwd: tempDir, branch: [], sessionId: "sess-queue" });

    harness.pi.events.emit("cron:dispatch-command", { command: "/review-local" });
    harness.pi.events.emit("cron:dispatch-command", { command: "/retro" });
    await harness.emit("input", { source: "extension", text: "/review-local" }, mock.ctx);
    await harness.emit("input", { source: "extension", text: "/retro" }, mock.ctx);
    await harness.emit(
      "before_agent_start",
      { messageType: "user", prompt: "Transformed review prompt 1" },
      mock.ctx,
    );
    await harness.emit(
      "before_agent_start",
      { messageType: "user", prompt: "Transformed retro prompt 2" },
      mock.ctx,
    );

    assert.deepEqual(harness.appendedEntries, [
      { customType: CRON_USER_MESSAGE_ENTRY_TYPE, data: { command: "Transformed review prompt 1" } },
      { customType: CRON_USER_MESSAGE_ENTRY_TYPE, data: { command: "Transformed retro prompt 2" } },
    ]);
  });

  it("isolates queued cron provenance across sessions without letting unrelated prompts steal it", async () => {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const sessA = createMockCtx({ cwd: tempDir, branch: [], sessionId: "sess-a" });
    const sessB = createMockCtx({ cwd: tempDir, branch: [], sessionId: "sess-b" });

    harness.pi.events.emit("cron:dispatch-command", { command: "/review-local" });
    await harness.emit("input", { source: "extension", text: "/review-local" }, sessA.ctx);
    await harness.emit("input", { source: "interactive", text: "Human prompt in session B" }, sessB.ctx);
    await harness.emit(
      "before_agent_start",
      { messageType: "user", prompt: "Human prompt in session B" },
      sessB.ctx,
    );
    assert.equal(harness.appendedEntries.length, 0);

    await harness.emit(
      "before_agent_start",
      { messageType: "user", prompt: "Expanded review prompt in session A" },
      sessA.ctx,
    );
    assert.deepEqual(harness.appendedEntries, [
      { customType: CRON_USER_MESSAGE_ENTRY_TYPE, data: { command: "Expanded review prompt in session A" } },
    ]);
  });
});

describe("real pi-tui & SessionManager end-to-end integration", () => {
  const getTempDir = useQaSettingsDir("qa-real-tui-");

  function createVirtualTerminal(cols = 120, rows = 30) {
    let onInput: ((data: string) => void) | undefined;
    let output = "";
    const terminal: Terminal = {
      start(inputCb) {
        onInput = inputCb;
      },
      stop() {
        onInput = undefined;
      },
      async drainInput() {},
      write(data: string) {
        output += data;
      },
      get columns() {
        return cols;
      },
      get rows() {
        return rows;
      },
      get kittyProtocolActive() {
        return false;
      },
      moveBy() {},
      hideCursor() {},
      showCursor() {},
      clearLine() {},
      clearFromCursor() {},
      clearScreen() {},
      setTitle() {},
      setProgress() {},
      setProgramStatus() {},
    };
    return {
      terminal,
      send(seq: string) {
        onInput?.(seq);
      },
      readPlain() {
        return stripTerminalSequences(output);
      },
      clearOutput() {
        output = "";
      },
    };
  }

  function createSeededSession(cwd: string): SessionManager {
    const sm = SessionManager.inMemory(cwd);
    const usage = {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const seedUser = (text: string, timestamp: number) =>
      sm.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp });
    const seedAssistant = (text: string, timestamp: number) =>
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-responses",
        provider: "test",
        model: "test",
        usage,
        stopReason: "stop",
        timestamp,
      });

    seedUser("Explain caching strategy", 1_795_788_060_000);
    seedAssistant("### Cache Architecture\n1. Use LRU map\n2. Cap entries at 512", 1_795_788_065_000);
    seedUser("Recommendation for Issue #2", 1_795_788_120_000);
    seedAssistant("### Recommendation for Issue #2\n1. Add shortcut\n2. Add buried hint", 1_795_788_125_000);
    sm.appendCustomMessageEntry("async-agent-result", "## Async Agent Result: test-runner passed", true);
    seedAssistant("Background test-runner completed cleanly.", 1_795_788_185_000);
    return sm;
  }

  function createRealTuiHarness(cwd: string) {
    const vt = createVirtualTerminal(120, 30);
    const tui = new TuiAltScreen(vt.terminal, false);
    const kb = new KeybindingsManager(TUI_KEYBINDINGS);
    const theme = fakeTheme();
    const editor = new Editor(tui, {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    });
    tui.addChild(editor);
    const sm = createSeededSession(cwd);
    const mountedWidgets = new Map<string, any>();

    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      sessionManager: sm,
      ui: {
        notify() {},
        pasteToEditor(text: string) {
          editor.handleInput(`\x1b[200~${text}\x1b[201~`);
          tui.requestRender(true);
        },
        setWidget(key: string, content: any) {
          const prev = mountedWidgets.get(key);
          if (prev) {
            tui.removeChild(prev);
            mountedWidgets.delete(key);
          }
          if (typeof content === "function") {
            const comp = content(tui, theme);
            mountedWidgets.set(key, comp);
            tui.addChild(comp);
          }
          tui.requestRender(true);
        },
        custom<T>(factory: any, opts?: any): Promise<T> {
          return new Promise<T>((resolve) => {
            let overlayHandle: { hide(): void } | undefined;
            let comp: any;
            const done = (val: T) => {
              overlayHandle?.hide();
              comp?.dispose?.();
              tui.requestRender(true);
              resolve(val);
            };
            Promise.resolve(factory(tui, theme, kb, done)).then((created) => {
              comp = created;
              overlayHandle = tui.showOverlay(comp, opts?.overlayOptions);
              tui.requestRender(true);
            });
          });
        },
      },
    } as unknown as ExtensionCommandContext;

    tui.start();
    return {
      vt,
      tui,
      editor,
      ctx,
      mountedWidgets,
      stop() {
        tui.stop();
      },
    };
  }

  async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
  }

  async function awaitWithTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 2_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function openQaFromHintInRealTui(
    ui: ReturnType<typeof createRealTuiHarness>,
    harness: ReturnType<typeof createFakePi>,
  ): Promise<{ overlayDone: Promise<void> }> {
    await harness.emit("agent_end", {}, ui.ctx);
    const overlayDone = harness.shortcuts.get("alt+q").handler(ui.ctx) as Promise<void>;
    await waitForCondition(() => /Questions and answers/.test(ui.vt.readPlain()), "Human Q&A list frame");
    return { overlayDone };
  }

  async function withRealTui(
    fn: (ui: ReturnType<typeof createRealTuiHarness>, harness: ReturnType<typeof createFakePi>) => Promise<void>,
  ): Promise<void> {
    const tempDir = getTempDir();
    const harness = createRegisteredHarness(tempDir);
    const ui = createRealTuiHarness(tempDir);
    try {
      await fn(ui, harness);
    } finally {
      ui.stop();
    }
  }

  it("renders buried-answer hint in real TuiAltScreen and clears it when Alt+Q opens the overlay", async () => {
    await withRealTui(async (ui, harness) => {
      await harness.emit("agent_end", {}, ui.ctx);
      await waitForCondition(
        () => /Answer ready for "Recommendation for Issue #2" — Alt\+Q to read/.test(ui.vt.readPlain()),
        "buried-answer hint frame",
      );
      assert.equal(ui.mountedWidgets.has(QA_HINT_WIDGET_KEY), true);

      const { overlayDone } = await openQaFromHintInRealTui(ui, harness);
      assert.equal(ui.mountedWidgets.has(QA_HINT_WIDGET_KEY), false);

      ui.vt.send("\x03");
      await awaitWithTimeout(overlayDone, "Ctrl+C closing Alt+Q list overlay");
    });
  });

  it("filters rows, opens answer on Enter, and returns to list in real TuiAltScreen", async () => {
    await withRealTui(async (ui, harness) => {
      const { overlayDone } = await openQaFromHintInRealTui(ui, harness);
      for (const seq of ["/", "l", "r", "u"]) {
        ui.vt.send(seq);
      }
      await waitForCondition(() => /1\/2 matching/.test(ui.vt.readPlain()), "filtered match frame");
      assert.match(ui.vt.readPlain(), /Explain caching strategy/);

      ui.vt.send("\r");
      await waitForCondition(() => /answers › [^/]/.test(ui.vt.readPlain()), "answer detail frame");
      assert.match(ui.vt.readPlain(), /\[2\] 1\. Use LRU map/);

      ui.vt.clearOutput();
      ui.vt.send("\x03");
      await waitForCondition(() => /Questions and answers/.test(ui.vt.readPlain()), "return to list frame");
      ui.vt.send("\x03");
      await awaitWithTimeout(overlayDone, "Ctrl+C closing overlay after reader");
    });
  });

  it("pastes section quote into real Editor on digit 2 in real TuiAltScreen", async () => {
    await withRealTui(async (ui, harness) => {
      const { overlayDone } = await openQaFromHintInRealTui(ui, harness);
      for (const seq of ["/", "l", "r", "u"]) {
        ui.vt.send(seq);
      }
      await waitForCondition(() => /1\/2 matching/.test(ui.vt.readPlain()), "filtered match frame");

      ui.vt.send("\r");
      await waitForCondition(() => /answers › [^/]/.test(ui.vt.readPlain()), "answer detail frame");

      ui.vt.send("2");
      await awaitWithTimeout(overlayDone, "digit-2 section quote closing overlay");
      assert.equal(ui.editor.getText(), 'Re: "Use LRU map" — ');
    });
  });

  it("pastes whole-answer quote via /qa command in real TuiAltScreen", async () => {
    await withRealTui(async (ui, harness) => {
      const overlayDone = harness.commands.get("qa").handler("", ui.ctx) as Promise<void>;
      await waitForCondition(() => /Questions and answers/.test(ui.vt.readPlain()), "Human Q&A list frame");

      ui.vt.send("r");
      await awaitWithTimeout(overlayDone, "r whole-answer quote closing overlay");
      assert.equal(ui.editor.getText(), 'Re: "Recommendation for Issue #2" — ');
    });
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

  function appendAssistant(sm: SessionManager, text: string, timestamp: number): string {
    return sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage,
      stopReason: "stop",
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

  function createBranchedSession(): {
    sm: SessionManager;
    u1: string;
    a1: string;
    u2a: string;
    a2a: string;
    u2b: string;
    a2b: string;
  } {
    const sm = SessionManager.inMemory("/tmp/qa-tree-test");
    const u1 = appendUser(sm, "Design auth strategy", 1_795_788_000_000);
    const a1 = appendAssistant(sm, "### Auth Baseline\n1. Use signed JWT", 1_795_788_010_000);
    sm.appendLabelChange(a1, "jwt-base");

    const u2a = appendUser(sm, "Add refresh token rotation", 1_795_788_020_000);
    const a2a = appendAssistant(sm, "### Refresh Rotation\n1. Store hash in DB", 1_795_788_030_000);
    sm.appendLabelChange(a2a, "branch-a");

    // Branch from a1 to create a sibling branch (now active leaf)
    sm.branch(a1);
    const u2b = appendUser(sm, "Use HttpOnly session cookies", 1_795_788_040_000);
    const a2b = appendAssistant(sm, "### Cookie Sessions\n1. Set SameSite=Lax", 1_795_788_050_000);
    sm.appendLabelChange(u2b, "cookies-alt");

    return { sm, u1, a1, u2a, a2a, u2b, a2b };
  }

  /** Command ctx whose ui.custom plays a scripted input sequence per overlay view. */
  function scriptedOverlayCtx(options: {
    sm: SessionManager;
    cwd: string;
    isIdle?: boolean;
    navigateTree?: (targetId: string, opts?: unknown) => Promise<any>;
    scripts: string[][];
    renderWidth?: number;
  }) {
    const notifications: Array<{ msg: string; level?: string }> = [];
    const frames: string[] = [];
    let call = 0;
    const ctx = {
      cwd: options.cwd,
      hasUI: true,
      sessionManager: options.sm,
      ...(options.isIdle === undefined ? {} : { isIdle: () => options.isIdle }),
      ...(options.navigateTree ? { navigateTree: options.navigateTree } : {}),
      ui: {
        notify(msg: string, level?: string) {
          notifications.push({ msg, level });
        },
        pasteToEditor() {},
        async custom(factory: any) {
          let resolved: any;
          let isDone = false;
          const comp = await factory(fakeTui({ rows: 24 }), fakeTheme(), fakeKeybindings(), (v: any) => {
            resolved = v;
            isDone = true;
          });
          frames.push(comp.render(options.renderWidth ?? 100).join("\n"));
          for (const seq of options.scripts[call] ?? ["\x1b"]) {
            if (isDone) break;
            comp.handleInput(seq);
            if (!isDone) frames.push(comp.render(options.renderWidth ?? 100).join("\n"));
          }
          call += 1;
          comp.dispose?.();
          return resolved;
        },
      },
    } as unknown as ExtensionCommandContext;
    return { ctx, notifications, frames };
  }

  it("resolves Pi SessionTreeNode labels without treating them as burying background turns", () => {
    const { sm, a1, a2b } = createBranchedSession();
    const treeHistory = extractQaTreeHistory(sm.getTree(), sm.getLeafId());
    for (const [answerId, expected] of [
      [a1, "jwt-base"],
      [a2b, "cookies-alt"],
    ] as Array<[string, string]>) {
      const pair = treeHistory.active.pairs.find((p) => p.answerEntryId === answerId);
      assert.ok(pair);
      assert.equal(pair.label, expected);
      assert.equal(pair.onActiveBranch, true);
    }

    const labeled = SessionManager.inMemory("/tmp/qa-label-test");
    appendUser(labeled, "How do labels work?", 1_795_788_000_000);
    const la = appendAssistant(labeled, "Labels bookmark tree nodes.", 1_795_788_005_000);
    labeled.appendLabelChange(la, "bookmark");
    const labeledHistory = extractQaFromSession({ sessionManager: labeled });
    assert.equal(labeledHistory.active.pairs.length, 1);
    assert.equal(labeledHistory.active.pairs[0].label, "bookmark");
    assert.equal(labeledHistory.active.buriedLatest, null);
    assert.equal(labeledHistory.active.backgroundTurnsAfterLatest, 0);
  });

  it("separates active-branch pairs from other branches across tree shapes", () => {
    const branched = createBranchedSession();
    const branchedHistory = extractQaFromSession({ sessionManager: branched.sm });
    assert.deepEqual(
      branchedHistory.active.pairs.map((p) => p.answerEntryId),
      [branched.a2b, branched.a1],
    );
    assert.equal(branchedHistory.hasOtherBranches, true);
    assert.equal(branchedHistory.otherBranchPairCount, 1);
    assert.equal(branchedHistory.allPairs.length, 3);
    const sibling = branchedHistory.allPairs.find((p) => p.answerEntryId === branched.a2a);
    assert.ok(sibling);
    assert.equal(sibling.onActiveBranch, false);
    assert.equal(sibling.label, "branch-a");

    const activeOnly = extractQaFromSession({ sessionManager: branched.sm }, { activeOnly: true });
    assert.deepEqual(
      activeOnly.active.pairs.map((p) => p.answerEntryId),
      [branched.a2b, branched.a1],
    );
    assert.deepEqual(
      activeOnly.allPairs.map((p) => p.answerEntryId),
      [branched.a2b, branched.a1],
    );
    assert.equal(activeOnly.hasOtherBranches, false);
    assert.equal(activeOnly.otherBranchPairCount, 0);
    assert.equal(activeOnly.active.pairs.find((p) => p.answerEntryId === branched.a1)?.label, "jwt-base");
    assert.equal(activeOnly.active.pairs.find((p) => p.answerEntryId === branched.a2b)?.label, "cookies-alt");

    // Buried-answer detection stays isolated to the active branch
    const isolated = SessionManager.inMemory("/tmp/qa-buried-branch");
    appendUser(isolated, "Root Q", 1_795_788_000_000);
    const ia1 = appendAssistant(isolated, "Root A", 1_795_788_005_000);
    isolated.appendCustomMessageEntry("async-agent-result", "## Async Agent Result: job", true);
    appendAssistant(isolated, "Background finished.", 1_795_788_010_000);
    isolated.branch(ia1);
    appendUser(isolated, "Clean active Q", 1_795_788_020_000);
    appendAssistant(isolated, "Clean active A", 1_795_788_025_000);
    const isolatedHistory = extractQaFromSession({ sessionManager: isolated });
    assert.equal(isolatedHistory.active.buriedLatest, null);
    assert.equal(isolatedHistory.active.backgroundTurnsAfterLatest, 0);

    // Multi-root trees after resetLeaf()
    const multiRoot = SessionManager.inMemory("/tmp/qa-multi-root");
    appendUser(multiRoot, "First root question", 1_795_788_000_000);
    const ma1 = appendAssistant(multiRoot, "First root answer", 1_795_788_005_000);
    multiRoot.resetLeaf();
    appendUser(multiRoot, "Second root question", 1_795_788_010_000);
    const ma2 = appendAssistant(multiRoot, "Second root answer", 1_795_788_015_000);
    const multiRootHistory = extractQaFromSession({ sessionManager: multiRoot });
    assert.deepEqual(multiRootHistory.active.pairs.map((p) => p.answerEntryId), [ma2]);
    assert.equal(multiRootHistory.hasOtherBranches, true);
    assert.equal(multiRootHistory.allPairs.length, 2);
    assert.equal(multiRootHistory.allPairs.find((p) => p.answerEntryId === ma1)?.onActiveBranch, false);
  });

  it("surfaces Pi labels in filtering, plain text, and detail lines", () => {
    const { sm, a1, a2a } = createBranchedSession();
    const { active, allPairs } = extractQaFromSession({ sessionManager: sm });

    assert.deepEqual(filterQaPairs(allPairs, "branch-a").map((p) => p.question), ["Add refresh token rotation"]);

    const basePair = active.pairs.find((p) => p.answerEntryId === a1)!;
    assert.match(formatQaPlainText([basePair]), /\[jwt-base\] Q: Design auth strategy/);
    assert.ok(buildQaDetailLines(basePair, fakeTheme()).some((line) => line.includes("[jwt-base]")));

    const sibling = allPairs.find((p) => p.answerEntryId === a2a)!;
    assert.match(formatQaPlainText([sibling]), /\[branch\] Q: Add refresh token rotation/);
    assert.ok(buildQaDetailLines(sibling, fakeTheme()).some((line) => line.includes("(other branch)")));
  });

  it("toggles active vs all branches on pressing b in QaListOverlay", () => {
    const { sm } = createBranchedSession();
    const treeHistory = extractQaFromSession({ sessionManager: sm });
    const selection = { index: 0, id: treeHistory.active.pairs[0]?.id };
    const overlay = new QaListOverlay(
      fakeTui(),
      fakeTheme(),
      treeHistory.active.pairs,
      selection,
      () => {},
      "",
      undefined,
      { allBranchPairs: treeHistory.allPairs, canNavigateTree: true },
    );

    const activeFrame = overlay.render(120).join("\n");
    assert.doesNotMatch(activeFrame, /› all branches/);
    assert.match(activeFrame, /\+1 other branch/);
    assert.match(activeFrame, /b all branches/);
    assert.match(activeFrame, /g jump/);
    assert.doesNotMatch(activeFrame, /Add refresh token rotation/);

    overlay.handleInput("b");
    const allFrame = overlay.render(120).join("\n");
    assert.match(allFrame, /Questions and answers › all branches/);
    assert.match(allFrame, /3 answers \(all branches\)/);
    assert.match(allFrame, /\[branch-a\]/);
    assert.match(allFrame, /Add refresh token rotation/);
    assert.match(allFrame, /\[branch\]/);

    overlay.handleInput("b");
    const backFrame = overlay.render(120).join("\n");
    assert.doesNotMatch(backFrame, /› all branches/);
    assert.doesNotMatch(backFrame, /Add refresh token rotation/);
  });

  it("does not trigger branch toggle or jump while typing b or g in filter mode", () => {
    const { sm } = createBranchedSession();
    const treeHistory = extractQaFromSession({ sessionManager: sm });
    const results: QaListResult[] = [];
    const selection = { index: 0, id: treeHistory.active.pairs[0]?.id };
    const overlay = new QaListOverlay(
      fakeTui(),
      fakeTheme(),
      treeHistory.active.pairs,
      selection,
      (r) => results.push(r),
      "",
      undefined,
      { allBranchPairs: treeHistory.allPairs, canNavigateTree: true },
    );

    overlay.handleInput("/");
    overlay.handleInput("b");
    overlay.handleInput("g");
    assert.equal(results.length, 0);
    assert.match(overlay.render(100).join("\n"), /answers › \/bg/);
  });

  it("opens in all-branches view when active branch is empty after resetLeaf()", async () => {
    const sm = SessionManager.inMemory("/tmp/qa-empty-active");
    appendUser(sm, "Archived branch Q", 1_795_788_000_000);
    appendAssistant(sm, "Archived branch A", 1_795_788_005_000);
    sm.resetLeaf();

    const { ctx, frames } = scriptedOverlayCtx({ sm, cwd: "/tmp/qa-empty-active", scripts: [["\x1b"]] });
    await openQaOverlay(ctx);
    assert.match(frames[0], /Questions and answers › all branches/);
    assert.match(frames[0], /Archived branch Q/);
  });

  it("navigates via ctx.navigateTree(answerEntryId, { summarize: false }) when pressing g", async () => {
    for (const { name, scripts } of [
      { name: "in list view", scripts: [["g"]] },
      { name: "in detail reader", scripts: [["\r"], ["g"]] },
    ] as Array<{ name: string; scripts: string[][] }>) {
      const { sm, a2b } = createBranchedSession();
      const navCalls: Array<{ targetId: string; options: unknown }> = [];
      const { ctx, notifications } = scriptedOverlayCtx({
        sm,
        cwd: "/tmp/qa-nav",
        isIdle: true,
        navigateTree: async (targetId: string, options?: unknown) => {
          navCalls.push({ targetId, options });
          return { cancelled: false };
        },
        scripts,
      });

      assert.equal(await openQaOverlay(ctx), null, name);
      assert.deepEqual(navCalls, [{ targetId: a2b, options: { summarize: false } }], name);
      if (name === "in list view") {
        assert.ok(notifications.some((n) => n.msg.includes('Jumped to "Use HttpOnly session cookies"')), name);
      }
    }
  });

  it("navigates to a sibling-branch Q&A entry via ctx.navigateTree() after pressing b then g", async () => {
    const { sm, a2a } = createBranchedSession();
    const navCalls: string[] = [];
    const { ctx } = scriptedOverlayCtx({
      sm,
      cwd: "/tmp/qa-nav-sibling",
      isIdle: true,
      navigateTree: async (targetId: string) => {
        navCalls.push(targetId);
        sm.branch(targetId);
        return { cancelled: false };
      },
      scripts: [["b", "j", "g"]],
      renderWidth: 120,
    });

    await openQaOverlay(ctx);
    assert.deepEqual(navCalls, [a2a]);
    assert.equal(sm.getLeafId(), a2a);
  });

  it("blocks tree jumps gracefully with reason-specific notifications", async () => {
    const { sm } = createBranchedSession();
    const pair = extractQaFromSession({ sessionManager: sm }).active.pairs[0];

    const cases: Array<{
      name: string;
      isIdle?: boolean;
      navigateTree?: (targetId: string) => Promise<any>;
      reason: string;
      cancelled?: boolean;
      navCalled?: boolean;
      notifyLevel?: string;
      notifyMatch: RegExp;
    }> = [
      {
        name: "agent busy",
        isIdle: false,
        navigateTree: async () => ({ cancelled: false }),
        reason: "busy",
        navCalled: false,
        notifyLevel: "warning",
        notifyMatch: /Agent is busy/,
      },
      {
        name: "outside command context",
        reason: "non-command",
        navCalled: false,
        notifyMatch: /requires running \/qa as a command/,
      },
      {
        name: "cancelled navigateTree response",
        isIdle: true,
        navigateTree: async () => ({ cancelled: true }),
        reason: "cancelled",
        cancelled: true,
        notifyMatch: /cancelled/i,
      },
      {
        name: "throwing navigateTree",
        isIdle: true,
        navigateTree: async () => {
          throw new Error("compaction active");
        },
        reason: "error",
        notifyLevel: "error",
        notifyMatch: /compaction active/,
      },
    ];

    for (const { name, isIdle, navigateTree, reason, cancelled, navCalled, notifyLevel, notifyMatch } of cases) {
      const notifications: Array<{ msg: string; level?: string }> = [];
      let navCount = 0;
      const ctx = {
        cwd: `/tmp/qa-jump-${name.replace(/\W+/g, "-")}`,
        hasUI: true,
        sessionManager: sm,
        ...(isIdle === undefined ? {} : { isIdle: () => isIdle }),
        ...(navigateTree
          ? {
              navigateTree: async (targetId: string) => {
                navCount += 1;
                return navigateTree(targetId);
              },
            }
          : {}),
        ui: { notify: (msg: string, level?: string) => notifications.push({ msg, level }) },
      } as unknown as ExtensionCommandContext;

      const res = await jumpToQaPair(ctx, pair);
      assert.equal(res.jumped, false, name);
      assert.equal(res.reason, reason, name);
      if (cancelled !== undefined) assert.equal(res.cancelled, cancelled, name);
      if (navCalled === false) assert.equal(navCount, 0, name);
      assert.ok(
        notifications.some((n) => notifyMatch.test(n.msg) && (!notifyLevel || n.level === notifyLevel)),
        name,
      );
    }
  });

  it("ignores g without closing overlay or losing filter when opened outside command context", async () => {
    const { sm } = createBranchedSession();
    const { ctx, notifications, frames } = scriptedOverlayCtx({
      sm,
      cwd: "/tmp/qa-nav-shortcut",
      scripts: [["/", "j", "w", "t", "\x1b", "b", "g", "\x1b"]],
      renderWidth: 120,
    });

    await openQaOverlay(ctx);
    assert.doesNotMatch(frames[0], /g jump/);
    assert.match(frames[7], /Questions and answers › all branches/);
    assert.equal(notifications.length, 0);
  });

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

  it("re-syncs buried-answer widget when session_tree fires after branching", async () => {
    const tempDir = makeTempDir("qa-session-tree-");
    try {
      const sm = SessionManager.inMemory(tempDir);
      appendUser(sm, "Buried question", 1_795_788_000_000);
      const a1 = appendAssistant(sm, "Buried answer", 1_795_788_005_000);
      sm.appendCustomMessageEntry("async-agent-result", "## Async Agent Result: done", true);
      appendAssistant(sm, "Async done.", 1_795_788_010_000);

      const harness = createRegisteredHarness(tempDir);

      const widgets = new Map<string, unknown>();
      const ctx = {
        cwd: tempDir,
        hasUI: true,
        sessionManager: sm,
        ui: {
          notify() {},
          pasteToEditor() {},
          setWidget(key: string, content: unknown) {
            if (content === undefined) widgets.delete(key);
            else widgets.set(key, content);
          },
        },
      } as unknown as ExtensionCommandContext;

      await harness.emit("agent_end", {}, ctx);
      assert.equal(widgets.has(QA_HINT_WIDGET_KEY), true);

      // Navigate back to a1 (before the background turn) -> buried hint should clear on session_tree
      sm.branch(a1);
      await harness.emit("session_tree", {}, ctx);
      assert.equal(widgets.has(QA_HINT_WIDGET_KEY), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
