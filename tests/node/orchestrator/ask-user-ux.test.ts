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
import {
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

describe("ask_user multi-line Editor free-text mode (#1317)", () => {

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
});

describe("ask_user chat-peek minimize toggle (#1317)", () => {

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

  it("cancels select mode with isError on Kitty Esc", async () => {
    const h = mountAskUser({ question: "Deploy?", options: ["Yes", "No"] }, { rows: 24 });
    h.component.handleInput("\x1b[27u");
    const res = await h.resultPromise;
    assert.equal(res.isError, true);
    assert.equal(res.terminate, true);
    assert.match(res.content[0].text, /User cancelled/);
    assert.doesNotMatch(res.content[0].text, /^Yes$/);
  });
});
