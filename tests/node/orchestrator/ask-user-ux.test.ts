/**
 * #1317 + #1313 — ask_user TUI UX & Container caching tests.
 *
 * Covers:
 * - Bounded scrollable wrapped question viewport + Shift+Up/Down, PgUp/PgDn
 * - On-demand `/` filter for < 6 options vs always-shown filter for >= 6 options
 * - Dynamic SelectList max visible rows sized to terminal height
 * - Wrapped preview footer for truncated highlighted option labels
 * - Multi-line Editor free-text mode (submit, Shift+Enter/newline, Esc back vs cancel)
 * - executionMode: "sequential"
 * - Container reuse across repeated render(w) calls (#1313)
 * - Preserved pidash events, blocked status, and headless COMS fallback
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Container } from "@earendil-works/pi-tui";
import {
  computeBoxHeightBudget,
  computeOptionPreviewCap,
  computeQuestionViewportCap,
  computeSelectMaxVisible,
  registerAskUser,
} from "../../../extensions/orchestrator/ask-user.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const ambientSupervisedComsPeer = process.env.PI_COMS_SUPERVISED_PEER;

beforeEach(() => {
  delete process.env.PI_COMS_SUPERVISED_PEER;
});

afterEach(() => {
  if (ambientSupervisedComsPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = ambientSupervisedComsPeer;
});

interface AskHarness {
  tool: any;
  component: any;
  resultPromise: Promise<any>;
  events: Array<{ name: string; payload: any }>;
  customOptions: any;
  renderCount: () => number;
  setTermRows: (rows: number) => void;
}

function mountAskUser(
  params: { question: string; options?: string[] },
  opts: { rows?: number } = {},
): AskHarness {
  let tool: any;
  const events: Array<{ name: string; payload: any }> = [];
  const pi = {
    registerTool: (t: any) => {
      tool = t;
    },
    events: {
      emit: (name: string, payload: any) => events.push({ name, payload }),
      on: () => () => {},
    },
  };
  withSubagentChildEnv(undefined, () => {
    registerAskUser(pi as any, () => {});
  });
  assert.ok(tool, "ask_user tool must register");

  let renderRequests = 0;
  let termRows = opts.rows ?? 24;
  const tui = fakeTui({
    rows: termRows,
    requestRender: () => {
      renderRequests++;
    },
  });
  Object.defineProperty(tui.terminal, "rows", {
    get: () => termRows,
    configurable: true,
  });

  let component: any;
  let customOptions: any;

  const ctx = {
    hasUI: true,
    ui: {
      custom: (factory: any, options?: any) => {
        customOptions = options;
        return new Promise((resolve) => {
          component = factory(tui, fakeTheme(), fakeKeybindings(), (value: string | null) => {
            resolve(value);
          });
        });
      },
    },
  };

  const resultPromise = tool.execute("call-1", params, undefined, undefined, ctx);
  assert.ok(component, "custom UI component must be created synchronously");

  return {
    tool,
    component,
    resultPromise,
    events,
    customOptions,
    renderCount: () => renderRequests,
    setTermRows: (rows: number) => {
      termRows = rows;
    },
  };
}

describe("ask_user tool registration & sizing helpers", () => {
  it("registers with executionMode: 'sequential'", () => {
    let tool: any;
    const pi = {
      registerTool: (t: any) => {
        tool = t;
      },
      events: { emit: () => {}, on: () => () => {} },
    };
    withSubagentChildEnv(undefined, () => {
      registerAskUser(pi as any, () => {});
    });
    assert.ok(tool);
    assert.equal(tool.executionMode, "sequential");
  });

  it("caps question viewport to ~40% of terminal height clamped to 6..18", () => {
    assert.equal(computeQuestionViewportCap(10), 6);
    assert.equal(computeQuestionViewportCap(20), 8);
    assert.equal(computeQuestionViewportCap(24), 9);
    assert.equal(computeQuestionViewportCap(30), 12);
    assert.equal(computeQuestionViewportCap(35), 14);
    assert.equal(computeQuestionViewportCap(40), 16);
    assert.equal(computeQuestionViewportCap(50), 18);
    assert.equal(computeQuestionViewportCap(60), 18);
  });

  it("caps total box height budget to ~70% of terminal height with a 12-row floor", () => {
    assert.equal(computeBoxHeightBudget(10), 12);
    assert.equal(computeBoxHeightBudget(20), 14);
    assert.equal(computeBoxHeightBudget(24), 16);
    assert.equal(computeBoxHeightBudget(35), 24);
    assert.equal(computeBoxHeightBudget(50), 35);
  });

  it("sizes SelectList maxVisible dynamically to terminal height", () => {
    assert.equal(computeSelectMaxVisible(0, 24), 0);
    assert.equal(computeSelectMaxVisible(2, 24), 2);
    assert.equal(computeSelectMaxVisible(20, 10), 3);
    assert.equal(computeSelectMaxVisible(20, 20), 5);
    assert.equal(computeSelectMaxVisible(20, 24), 6);
    assert.equal(computeSelectMaxVisible(20, 35), 8);
    assert.equal(computeSelectMaxVisible(20, 40), 10);
  });

  it("shrinks SelectList maxVisible to fit remaining box height budget when reserved rows are given", () => {
    // On 35 rows, boxBudget = 24, byRatio = 8; with 20 reserved rows, remaining = 4
    assert.equal(computeSelectMaxVisible(20, 35, 20), 4);
    // Floor stays at 3 even when reserved rows fill the budget
    assert.equal(computeSelectMaxVisible(20, 35, 24), 3);
  });

  it("preserves headless COMS fallback when ctx.hasUI is false", async () => {
    let tool: any;
    const pi = {
      registerTool: (t: any) => {
        tool = t;
      },
      events: { emit: () => {}, on: () => () => {} },
    };
    withSubagentChildEnv(undefined, () => {
      registerAskUser(pi as any, () => {});
    });
    assert.ok(tool);
    const result = await tool.execute(
      "id",
      { question: "Approve?", options: ["Yes", "No"] },
      undefined,
      undefined,
      { hasUI: false },
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /coms_send/);
  });
});

describe("ask_user question viewport and scrolling (#1317)", () => {
  it("renders short questions inside the box without overflow indicator", async () => {
    const h = mountAskUser({ question: "Deploy to staging?", options: ["Yes", "No"] }, { rows: 24 });
    const lines = h.component.render(60);
    const joined = lines.join("\n");
    assert.match(joined, /Deploy to staging\?/);
    assert.doesNotMatch(joined, /lines \d+–\d+ of \d+/);
    assert.deepStrictEqual(h.customOptions, {
      blocked: { kind: "question", message: "Deploy to staging?" },
    });
    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Yes");
  });

  const makeLongQuestion = () =>
    Array.from({ length: 32 }, (_, i) => `Line ${i + 1}: detail about change`).join("\n");

  it("bounds overflowing questions to the 14-line viewport cap on a 35-row terminal", async () => {
    const h = mountAskUser(
      { question: makeLongQuestion(), options: ["Approve", "Reject"] },
      { rows: 35 },
    );

    // On 35-row terminal, cap = 14 lines
    const initial = h.component.render(60).join("\n");
    assert.match(initial, /Line 1: detail/);
    assert.match(initial, /Line 14: detail/);
    assert.doesNotMatch(initial, /Line 15: detail/);
    assert.match(initial, /lines 1–14 of 32/);

    h.component.handleInput("\x1b");
    const res = await h.resultPromise;
    assert.equal(res.terminate, true);
  });

  it("scrolls an overflowing question line by line with Shift+Down / Shift+Up", async () => {
    const h = mountAskUser(
      { question: makeLongQuestion(), options: ["Approve", "Reject"] },
      { rows: 35 },
    );
    h.component.render(60);

    // Shift+Down scrolls by 1 line
    h.component.handleInput("\x1b[1;2B");
    const afterShiftDown = h.component.render(60).join("\n");
    assert.doesNotMatch(afterShiftDown, /Line 1: detail/);
    assert.match(afterShiftDown, /Line 2: detail/);
    assert.match(afterShiftDown, /Line 15: detail/);
    assert.match(afterShiftDown, /lines 2–15 of 32/);

    // Shift+Up scrolls back up by 1 line
    h.component.handleInput("\x1b[1;2A");
    const afterShiftUp = h.component.render(60).join("\n");
    assert.match(afterShiftUp, /lines 1–14 of 32/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("pages an overflowing question with PgDn / PgUp in select mode", async () => {
    const h = mountAskUser(
      { question: makeLongQuestion(), options: ["Approve", "Reject"] },
      { rows: 35 },
    );
    h.component.render(60);

    // PgDn scrolls by a page (cap - 1 = 13 lines -> lines 14-27)
    h.component.handleInput("\x1b[6~");
    const afterPgDn = h.component.render(60).join("\n");
    assert.match(afterPgDn, /lines 14–27 of 32/);

    // PgUp scrolls back to lines 1-14
    h.component.handleInput("\x1b[5~");
    const afterPgUp = h.component.render(60).join("\n");
    assert.match(afterPgUp, /lines 1–14 of 32/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("keeps the question viewport bounded on Ctrl+E without showing a ctrl+e hint", async () => {
    const h = mountAskUser(
      { question: makeLongQuestion(), options: ["Approve", "Reject"] },
      { rows: 35 },
    );
    const initial = h.component.render(60).join("\n");
    assert.match(initial, /lines 1–14 of 32 · shift\+↑↓\/pgup\/pgdn scroll/);
    assert.doesNotMatch(initial, /ctrl\+e/i);

    h.component.handleInput("\x05");
    const afterCtrlE = h.component.render(60).join("\n");
    assert.doesNotMatch(afterCtrlE, /Line 32: detail/);
    assert.match(afterCtrlE, /lines 1–14 of 32/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });
});

describe("ask_user filter visibility and dynamic list height (#1317)", () => {
  it("hides filter input for < 6 options until `/` is pressed", async () => {
    const h = mountAskUser(
      { question: "Pick env", options: ["Alpha", "Beta", "Gamma"] },
      { rows: 24 },
    );

    const beforeSlash = h.component.render(70).join("\n");
    assert.match(beforeSlash, /\/ filter/);
    assert.doesNotMatch(beforeSlash, /type to filter/);

    // Typing a regular letter when filter is hidden does NOT filter options
    h.component.handleInput("g");
    const afterLetterIgnored = h.component.render(70).join("\n");
    assert.match(afterLetterIgnored, /Alpha/);
    assert.match(afterLetterIgnored, /Gamma/);

    // Pressing `/` opens the filter input and typing narrows the list
    h.component.handleInput("/");
    const afterSlash = h.component.render(70).join("\n");
    assert.match(afterSlash, /type to filter/);

    h.component.handleInput("G");
    h.component.handleInput("a");
    h.component.handleInput("m");
    const filtered = h.component.render(70).join("\n");
    assert.match(filtered, /Gamma/);
    assert.doesNotMatch(filtered, /Alpha/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Gamma");
  });

  it("closes the on-demand filter on first Esc before cancelling on second Esc", async () => {
    const h = mountAskUser(
      { question: "Pick env", options: ["Alpha", "Beta", "Gamma"] },
      { rows: 24 },
    );

    h.component.handleInput("/");
    h.component.handleInput("G");
    h.component.handleInput("a");
    h.component.handleInput("m");
    assert.doesNotMatch(h.component.render(70).join("\n"), /Alpha/);

    // First Esc closes the on-demand filter and restores all options (does NOT cancel dialog)
    h.component.handleInput("\x1b");
    const restored = h.component.render(70).join("\n");
    assert.match(restored, /\/ filter/);
    assert.match(restored, /Alpha/);
    assert.match(restored, /Gamma/);

    // Second Esc cancels dialog
    h.component.handleInput("\x1b");
    const res = await h.resultPromise;
    assert.equal(res.terminate, true);
  });

  it("shows filter input immediately for >= 6 options", async () => {
    const options = ["One", "Two", "Three", "Four", "Five", "Six"];
    const h = mountAskUser({ question: "Pick number", options }, { rows: 24 });

    const initial = h.component.render(70).join("\n");
    assert.match(initial, /type to filter/);

    // Typing immediately filters
    h.component.handleInput("S");
    h.component.handleInput("i");
    h.component.handleInput("x");
    const filtered = h.component.render(70).join("\n");
    assert.match(filtered, /Six/);
    assert.doesNotMatch(filtered, /One/);

    // Enter selects the filtered item
    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Six");
  });

  it("sizes SelectList rows dynamically as terminal height changes", async () => {
    const options = Array.from({ length: 18 }, (_, i) => `Option ${i + 1}`);
    const h = mountAskUser({ question: "Many choices", options }, { rows: 35 });

    // 35 rows -> boxBudget = 24, reservedRows = 6 (2 borders + 2 question + 1 filter + 1 help) -> byRatio = 8 -> maxVisible = 8
    const lines = h.component.render(70);
    const optionLines = lines.filter((line: string) => /Option \d+/.test(line));
    assert.equal(optionLines.length, 8);
    assert.match(lines.join("\n"), /\(1\/19\)/);

    // Resize terminal to 20 rows -> boxBudget = 14, reservedRows = 6 -> remaining = 8, byRatio = 5 -> maxVisible = 5
    h.setTermRows(20);
    const mediumLines = h.component.render(70);
    const mediumOptionLines = mediumLines.filter((line: string) => /Option \d+/.test(line));
    assert.equal(mediumOptionLines.length, 5);

    // Resize terminal to 12 rows -> byRatio = 3 -> maxVisible = 3
    h.setTermRows(12);
    const smallLines = h.component.render(70);
    const smallOptionLines = smallLines.filter((line: string) => /Option \d+/.test(line));
    assert.equal(smallOptionLines.length, 3);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("keeps total rendered height compact on a 35-row terminal with a long question", async () => {
    const longQuestion = Array.from({ length: 20 }, (_, i) => `Detail line ${i + 1}`).join("\n");
    const options = Array.from({ length: 12 }, (_, i) => `Choice ${i + 1}`);
    const h = mountAskUser({ question: longQuestion, options }, { rows: 35 });

    const lines = h.component.render(70);
    // 14 question + 1 indicator + 1 blank + 1 filter + 4 list + 1 scroll info + 1 help + 2 borders = 25 lines
    assert.ok(lines.length <= 25, `expected <= 25 lines on 35-row terminal, got ${lines.length}`);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });
});

describe("ask_user truncated option preview (#1317)", () => {
  it("renders wrapped full text below the list when highlighted option overflows 1 line", async () => {
    const longOpt =
      "Deploy to production with canary rollout enabled and automatic rollback on elevated error rate";
    const shortOpt = "Cancel";
    const h = mountAskUser(
      { question: "Proceed?", options: [longOpt, shortOpt] },
      { rows: 24 },
    );

    const width = 44;
    const firstFrame = h.component.render(width).join("\n");
    // Preview prefix + wrapped tail that would have been truncated in the 1-line SelectList
    assert.match(firstFrame, /↳ /);
    assert.match(firstFrame, /automatic rollback/);
    assert.match(firstFrame, /error rate/);

    // Move selection to short option -> preview disappears
    h.component.handleInput("\x1b[B");
    const secondFrame = h.component.render(width).join("\n");
    assert.doesNotMatch(secondFrame, /↳ /);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Cancel");
  });

  it("bounds an arbitrarily long option preview to the preview line cap with an ellipsis", async () => {
    const hugeOpt = Array.from({ length: 30 }, (_, i) => `segment-${i + 1}-extra-words`).join(" ");
    const h = mountAskUser(
      { question: "Pick?", options: [hugeOpt, "Short"] },
      { rows: 24 },
    );

    const lines = h.component.render(50);
    const previewStart = lines.findIndex((line: string) => line.includes("↳ "));
    assert.ok(previewStart >= 0, "preview line must render");
    const helpIdx = lines.findIndex((line: string) => line.includes("tab/alt+p peek chat"));
    const previewCount = helpIdx - previewStart;
    assert.equal(previewCount, computeOptionPreviewCap(24));
    assert.match(lines[helpIdx - 1], /…$/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("reserves OptionPreview height when allocating SelectList rows for a long highlighted option", async () => {
    const question = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join("\n");
    const longOpt = Array.from({ length: 12 }, (_, i) => `detail-word-${i + 1}`).join(" ");
    const shortOpts = Array.from({ length: 10 }, (_, i) => `Opt ${i + 1}`);
    const h = mountAskUser(
      { question, options: [longOpt, ...shortOpts] },
      { rows: 35 },
    );

    // Highlighted longOpt wraps into 4 preview lines on 35-row terminal -> SelectList shrinks (8 -> 5) to stay within budget
    const withPreview = h.component.render(50);
    const listRowsWithPreview = withPreview.filter((l: string) => /^\s*(→ )?(detail-word-|Opt |✎)/.test(l)).length;
    assert.ok(withPreview.length <= 26, `expected compact height <= 26 with preview, got ${withPreview.length}`);

    // Move to a short option -> preview disappears and SelectList grows to use reclaimed rows
    h.component.handleInput("\x1b[B");
    const withoutPreview = h.component.render(50);
    const listRowsWithoutPreview = withoutPreview.filter((l: string) => /^\s*(→ )?(detail-word-|Opt |✎)/.test(l)).length;
    assert.ok(
      listRowsWithoutPreview > listRowsWithPreview,
      `expected more visible list rows without preview (${listRowsWithoutPreview}) than with preview (${listRowsWithPreview})`,
    );

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("refreshes input mode viewport when terminal height changes at the same width", async () => {
    const longQuestion = Array.from({ length: 20 }, (_, i) => `Q line ${i + 1}`).join("\n");
    const h = mountAskUser({ question: longQuestion }, { rows: 35 });

    assert.match(h.component.render(60).join("\n"), /lines 1–14 of 20/);

    // Height-only resize at identical width 60: cap drops from 14 to 8
    h.setTermRows(20);
    assert.match(h.component.render(60).join("\n"), /lines 1–8 of 20/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("refreshes select mode viewport when terminal height changes at the same width without changing list rows", async () => {
    const longQuestion = Array.from({ length: 20 }, (_, i) => `Q line ${i + 1}`).join("\n");
    // Only 2 options (+ Other = 3 items), so SelectList maxVisible stays 3 across both heights
    const h = mountAskUser({ question: longQuestion, options: ["Yes", "No"] }, { rows: 35 });

    assert.match(h.component.render(60).join("\n"), /lines 1–14 of 20/);

    h.setTermRows(20);
    assert.match(h.component.render(60).join("\n"), /lines 1–8 of 20/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });
});

describe("ask_user multi-line Editor free-text mode (#1317)", () => {
  it("returns from Editor to options on Esc after selecting Other", async () => {
    const h = mountAskUser({ question: "Explain?", options: ["Keep"] }, { rows: 24 });

    // Move down to "✎  Other (type custom answer)" and press Enter
    h.component.handleInput("\x1b[B");
    h.component.handleInput("\r");
    const inEditor = h.component.render(60).join("\n");
    assert.match(inEditor, /shift\+enter newline/);
    assert.match(inEditor, /esc back/);

    // Esc returns to options mode
    h.component.handleInput("\x1b");
    const backInSelect = h.component.render(60).join("\n");
    assert.match(backInSelect, /\/ filter/);

    h.component.handleInput("\x1b");
    const res = await h.resultPromise;
    assert.equal(res.terminate, true);
  });

  it("submits multi-line text entered via Other", async () => {
    const h = mountAskUser({ question: "Explain?", options: ["Keep"] }, { rows: 24 });

    h.component.handleInput("\x1b[B");
    h.component.handleInput("\r");
    for (const ch of "first line") h.component.handleInput(ch);
    h.component.handleInput("\n"); // newline in Editor
    for (const ch of "second line") h.component.handleInput(ch);
    h.component.handleInput("\r"); // submit

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "first line\nsecond line");
  });

  it("cancels on Esc in free-text-only mode", async () => {
    const h = mountAskUser({ question: "Notes?" }, { rows: 24 });
    const frame = h.component.render(60).join("\n");
    assert.match(frame, /Notes\?/);
    assert.match(frame, /esc cancel/);
    h.component.handleInput("\x1b");
    const cancelled = await h.resultPromise;
    assert.equal(cancelled.terminate, true);
  });

  it("submits multi-line input in free-text-only mode", async () => {
    const h = mountAskUser({ question: "Notes?", options: [] }, { rows: 24 });
    for (const ch of "line A") h.component.handleInput(ch);
    h.component.handleInput("\n");
    for (const ch of "line B") h.component.handleInput(ch);
    h.component.handleInput("\r");
    const submitted = await h.resultPromise;
    assert.equal(submitted.content[0].text, "line A\nline B");
  });

  it("routes Ctrl+E to Editor line-end cursor movement when the question overflows", async () => {
    const longQuestion = Array.from({ length: 16 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const h = mountAskUser({ question: longQuestion }, { rows: 35 });
    h.component.render(60);

    for (const ch of "hello world") h.component.handleInput(ch);
    h.component.handleInput("\x01"); // Ctrl+A: move cursor to start of line
    h.component.handleInput("\x05"); // Ctrl+E: move cursor to end of line (must not expand question)
    h.component.handleInput("!");

    const frame = h.component.render(60).join("\n");
    assert.match(frame, /lines 1–14 of 16/);
    assert.doesNotMatch(frame, /\(expanded\)/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "hello world!");
  });

  it("routes PageUp / PageDown to Editor cursor paging when the question overflows", async () => {
    const longQuestion = Array.from({ length: 16 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const h = mountAskUser({ question: longQuestion }, { rows: 20 });

    for (let i = 1; i <= 8; i++) {
      for (const ch of `L${i}`) h.component.handleInput(ch);
      if (i < 8) h.component.handleInput("\n");
    }
    h.component.render(60);

    // On 20-row terminal, Editor pageSize = 6 -> PageUp from L8 (index 7) lands on L2 (index 1)
    h.component.handleInput("\x1b[5~");
    h.component.handleInput("*");
    const afterPgUp = h.component.render(60).join("\n");
    assert.match(afterPgUp, /lines 1–8 of 16/);

    // PageDown moves cursor back down 6 lines to L8 (index 7) without scrolling the question
    h.component.handleInput("\x1b[6~");
    h.component.handleInput("#");
    const afterPgDn = h.component.render(60).join("\n");
    assert.match(afterPgDn, /lines 1–8 of 16/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "L1\nL2*\nL3\nL4\nL5\nL6\nL7\nL8#");
  });
});

describe("ask_user chat-peek minimize toggle (#1317)", () => {
  it("shows the peek shortcut in the select help footer", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    const frame = h.component.render(80).join("\n");
    assert.match(frame, /tab\/alt\+p peek chat/);
    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("shows the peek shortcut in the free-text input footer", async () => {
    const h = mountAskUser({ question: "Notes?" }, { rows: 24 });
    const frame = h.component.render(80).join("\n");
    assert.match(frame, /alt\+p peek chat/);
    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("collapses select mode to a 1-line paused bar on Tab", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    assert.ok(h.component.render(80).length > 1);

    h.component.handleInput("\t");
    const minimizedLines = h.component.render(80);
    assert.equal(minimizedLines.length, 1);
    assert.match(
      minimizedLines[0],
      /◷ ask_user paused — press tab or alt\+p to resume · esc cancel/,
    );

    // Narrow width still truncates to a single line
    assert.equal(h.component.render(32).length, 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("restores select mode from minimized state while preserving highlighted selection", async () => {
    const h = mountAskUser(
      { question: "Pick env", options: ["Alpha", "Beta", "Gamma"] },
      { rows: 24 },
    );

    h.component.handleInput("\x1b[B"); // highlight Beta
    h.component.handleInput("\t"); // minimize
    assert.equal(h.component.render(80).length, 1);

    // Keys other than toggle/cancel are ignored while minimized
    h.component.handleInput("\x1b[B");
    h.component.handleInput("\r");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\t"); // restore
    h.component.handleInput("\r"); // submit preserved selection
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Beta");
  });

  it("restores select mode from minimized state while preserving active filter query", async () => {
    const h = mountAskUser(
      { question: "Pick env", options: ["Alpha", "Beta", "Gamma"] },
      { rows: 24 },
    );

    h.component.handleInput("/");
    h.component.handleInput("G");
    h.component.handleInput("a");
    h.component.handleInput("m");

    h.component.handleInput("\t"); // minimize
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1bp"); // Alt+P restores
    const restored = h.component.render(80).join("\n");
    assert.match(restored, /type to filter/);
    assert.match(restored, /Gamma/);
    assert.doesNotMatch(restored, /Alpha/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Gamma");
  });

  it("keeps Tab free for editing in free-text input mode", async () => {
    const h = mountAskUser({ question: "Explain?" }, { rows: 24 });
    for (const ch of "draft") h.component.handleInput(ch);

    h.component.handleInput("\t");
    assert.ok(h.component.render(80).length > 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("collapses input mode on Alt+P to a 1-line paused bar", async () => {
    const h = mountAskUser({ question: "Explain?" }, { rows: 24 });
    for (const ch of "draft answer") h.component.handleInput(ch);

    h.component.handleInput("\x1bp");
    const minimizedLines = h.component.render(80);
    assert.equal(minimizedLines.length, 1);
    assert.match(minimizedLines[0], /◷ ask_user paused/);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("restores input mode from minimized state with draft text intact", async () => {
    const h = mountAskUser({ question: "Explain?" }, { rows: 24 });
    for (const ch of "draft answer") h.component.handleInput(ch);

    h.component.handleInput("\x1bp");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\t");
    for (const ch of "!") h.component.handleInput(ch);
    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "draft answer!");
  });

  it("cancels the prompt on Esc while minimized", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    h.component.handleInput("\t");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1b");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.equal(res.terminate, true);
    assert.match(res.content[0].text, /User cancelled/);
  });

  it("cancels select mode with isError on Kitty Esc", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    h.component.handleInput("\x1b[27u");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.equal(res.terminate, true);
    assert.match(res.content[0].text, /User cancelled/);
    assert.doesNotMatch(res.content[0].text, /^Yes$/);
  });

  it("cancels select mode with isError on Kitty Esc when filter is always shown", async () => {
    const options = ["One", "Two", "Three", "Four", "Five", "Six"];
    const h = mountAskUser({ question: "Pick?", options }, { rows: 24 });
    h.component.handleInput("\x1b[27u");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /User cancelled/);
  });

  it("cancels free-text-only mode with isError on Kitty Esc", async () => {
    const h = mountAskUser({ question: "Notes?" }, { rows: 24 });
    h.component.handleInput("\x1b[27u");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /User cancelled/);
  });

  it("cancels minimized prompt with isError on Kitty Esc", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    h.component.handleInput("\t");
    h.component.handleInput("\x1b[27u");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /User cancelled/);
  });

  it("cancels prompt with isError on Ctrl+C", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    h.component.handleInput("\x03");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /User cancelled/);
  });

  it("updates the highlighted option in rendered output on arrow down", async () => {
    const h = mountAskUser({ question: "Pick env", options: ["Alpha", "Beta", "Gamma"] }, { rows: 24 });
    const before = h.component.render(60).join("\n");
    assert.match(before, /→ Alpha/);
    assert.doesNotMatch(before, /→ Beta/);

    h.component.handleInput("\x1b[B");
    const after = h.component.render(60).join("\n");
    assert.match(after, /→ Beta/);
    assert.doesNotMatch(after, /→ Alpha/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Beta");
  });
});

describe("ask_user Container reuse across redraws (#1313)", () => {
  it("returns identical lines from the same Container across repeated render calls", async () => {
    const h = mountAskUser({ question: "Choose", options: ["A", "B", "C"] }, { rows: 24 });

    const seenContainers = new Set<Container>();
    const origRender = Container.prototype.render;
    Container.prototype.render = function (this: Container, width: number) {
      seenContainers.add(this);
      return origRender.call(this, width);
    };

    try {
      const r1 = h.component.render(60);
      const r2 = h.component.render(60);
      const r3 = h.component.render(60);
      assert.deepStrictEqual(r1, r2);
      assert.deepStrictEqual(r2, r3);
      assert.equal(seenContainers.size, 1, "same Container instance reused across renders");
    } finally {
      Container.prototype.render = origRender;
    }

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("reuses the same Container when filter toggles update rendered output", async () => {
    const h = mountAskUser({ question: "Choose", options: ["Alpha", "Beta", "Gamma"] }, { rows: 24 });

    const seenContainers = new Set<Container>();
    const origRender = Container.prototype.render;
    Container.prototype.render = function (this: Container, width: number) {
      seenContainers.add(this);
      return origRender.call(this, width);
    };

    try {
      const initial = h.component.render(60).join("\n");
      assert.match(initial, /\/ filter/);
      assert.match(initial, /Alpha/);
      assert.match(initial, /Gamma/);

      h.component.handleInput("/");
      h.component.handleInput("G");
      h.component.handleInput("a");
      h.component.handleInput("m");
      const filtered = h.component.render(60).join("\n");
      assert.match(filtered, /type to filter/);
      assert.match(filtered, /Gamma/);
      assert.doesNotMatch(filtered, /Alpha/);

      h.component.handleInput("\x1b");
      const restored = h.component.render(60).join("\n");
      assert.match(restored, /\/ filter/);
      assert.match(restored, /Alpha/);
      assert.match(restored, /Gamma/);

      assert.equal(seenContainers.size, 1, "same Container instance reused across state changes");
    } finally {
      Container.prototype.render = origRender;
    }

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });
});
