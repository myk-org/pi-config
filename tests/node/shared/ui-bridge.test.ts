/** #968 B — ui-bridge race semantics: browser/TUI first-answer-wins, dismiss, confirm mapping. */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Container } from "@earendil-works/pi-tui";
import {
  QuestionViewport,
  computeQuestionViewportCap,
  createBridgedUi,
  hasInteractiveTui,
  isBrowserDispatch,
  markBrowserDispatch,
  stripPromptCodeFences,
} from "../../../extensions/shared/ui-bridge.ts";
import { evaluateBashPolicy } from "../../../extensions/orchestrator/bash-policy.ts";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.ts";
import { clearSettingsCache, getGlobalSettingsPath, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ambientSupervised = process.env.PI_COMS_SUPERVISED_PEER;
const ambientSubagentChild = process.env.PI_SUBAGENT_CHILD;
before(() => {
  delete process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_SUBAGENT_CHILD;
});
after(() => {
  if (ambientSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = ambientSupervised;
  if (ambientSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = ambientSubagentChild;
});

type Handler = (data: unknown) => void;

function fakePi() {
  const listeners = new Map<string, Handler[]>();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  return {
    events: {
      emit: (channel: string, data: unknown) => { emitted.push({ channel, data }); },
      on: (channel: string, handler: Handler) => {
        if (!listeners.has(channel)) listeners.set(channel, []);
        listeners.get(channel)!.push(handler);
        return () => {
          const arr = listeners.get(channel) ?? [];
          const i = arr.indexOf(handler);
          if (i >= 0) arr.splice(i, 1);
        };
      },
    },
    fire: (channel: string, data: unknown) => {
      for (const h of [...(listeners.get(channel) ?? [])]) h(data);
    },
    emitted,
  };
}

interface CustomCall {
  render: (tui: any, theme: any, kb: any, done: (v: any) => void) => any;
  done: (v: any) => void;
  component: any;
}

function fakeCtx() {
  const calls: CustomCall[] = [];
  return {
    hasUI: true,
    ui: {
      custom: (render: any) =>
        new Promise((resolve) => {
          const call: CustomCall = { render, done: resolve, component: null } as any;
          calls.push(call);
          call.component = render(
            { requestRender: () => {} },
            { fg: (_c: string, s: string) => s },
            {},
            (v: any) => resolve(v),
          );
        }),
    },
    calls,
  };
}

describe("ui-bridge", () => {
  it("emits a browser request on select", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick one", ["a", "b"]);
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request");
    assert.ok(req, "ui-request emitted");
    assert.equal((req!.data as any).method, "select");
    assert.deepEqual((req!.data as any).options, ["a", "b"]);
    assert.equal((req!.data as any).title, "Pick one");
    // Answer from browser
    pi.fire("pidash:ui-response", { id: (req!.data as any).id, value: "a" });
    assert.equal(await p, "a");
  });

  it("browser answer resolves the promise and closes the TUI dialog (first answer wins)", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick", ["x", "y"]);
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request")!;
    pi.fire("pidash:ui-response", { id: (req.data as any).id, value: "x" });
    assert.equal(await p, "x");
    // The TUI dialog's done was invoked — the promise resolved.
    // A late second browser answer must be a no-op.
    pi.fire("pidash:ui-response", { id: (req.data as any).id, value: "y" });
    // And a late TUI answer must not re-resolve (done already consumed).
    ctx.calls[0].done("y");
    // No unhandled rejection; nothing else to assert — the awaited value stays "x".
  });

  it("TUI answer dismisses the browser dialog", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick", ["x", "y"]);
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request")!;
    // TUI answers through the component input pipeline (enter selects the first option)
    ctx.calls[0].component.handleInput("\r");
    assert.equal(await p, "x");
    const dismiss = pi.emitted.find((e) => e.channel === "pidash:ui-dismiss");
    assert.ok(dismiss, "ui-dismiss emitted so browser marks the prompt answered");
    assert.equal((dismiss!.data as any).id, (req.data as any).id);
  });

  it("confirm maps a browser-confirmed answer to true", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.confirm(ctx as any, "Proceed?");
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request")!;
    assert.equal((req.data as any).method, "confirm");
    pi.fire("pidash:ui-response", { id: (req.data as any).id, confirmed: true });
    assert.equal(await p, true);
  });

  it("confirm maps a browser-denied answer to false", async () => {
    const pi2 = fakePi();
    const ctx2 = fakeCtx();
    const bridged2 = createBridgedUi(pi2 as any);
    const p2 = bridged2.confirm(ctx2 as any, "Proceed?");
    const req2 = pi2.emitted.find((e) => e.channel === "pidash:ui-request")!;
    pi2.fire("pidash:ui-response", { id: (req2.data as any).id, confirmed: false });
    assert.equal(await p2, false);
  });

  it("cancelled browser response resolves undefined", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.input(ctx as any, "Name?");
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request")!;
    pi.fire("pidash:ui-response", { id: (req.data as any).id, cancelled: true });
    assert.equal(await p, undefined);
  });

  it("no UI context resolves undefined without emitting", async () => {
    const pi = fakePi();
    const bridged = createBridgedUi(pi as any);
    const v = await bridged.select({ hasUI: false } as any, "T", ["a"]);
    assert.equal(v, undefined);
    assert.equal(pi.emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
  });

  it("responses for other prompt ids are ignored", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick", ["a"]);
    pi.fire("pidash:ui-response", { id: "other-prompt", value: "a" });
    // Not resolved yet — answer with the right id
    const req = pi.emitted.find((e) => e.channel === "pidash:ui-request")!;
    pi.fire("pidash:ui-response", { id: (req.data as any).id, value: "a" });
    assert.equal(await p, "a");
  });

  it("returns undefined immediately without opening dialog for an already-aborted signal", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);

    const value = await bridged.select(ctx as any, "Allow?", ["Yes", "No"], {
      blockedKind: "permission",
      signal: AbortSignal.abort(),
    });

    assert.equal(value, undefined);
    assert.equal(ctx.calls.length, 0);
    assert.equal(pi.emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
  });

  it("settles bridged select to undefined when signal aborts mid-dialog", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const ac = new AbortController();

    const pending = bridged.select(ctx as any, "Allow?", ["Yes", "No"], {
      blockedKind: "permission",
      signal: ac.signal,
    });
    assert.equal(ctx.calls.length, 1);

    ac.abort();
    assert.equal(await pending, undefined);
    assert.equal(pi.emitted.filter((e) => e.channel === "pidash:ui-dismiss").length, 1);
  });
});


describe("ui-bridge degrade path (no ctx.ui.custom)", () => {
  it("confirm true resolves true instead of always cancelling", async () => {
    const bridged = createBridgedUi(fakePi() as any);
    const ctx = { hasUI: true, ui: { confirm: async () => true } };
    assert.equal(await bridged.confirm(ctx as any, "Run project-local agents?"), true);
  });

  it("confirm false resolves false", async () => {
    const bridged = createBridgedUi(fakePi() as any);
    const ctx = { hasUI: true, ui: { confirm: async () => false } };
    assert.equal(await bridged.confirm(ctx as any, "Run?"), false);
  });

  it("no UI resolves false without calling the prompt", async () => {
    const bridged = createBridgedUi(fakePi() as any);
    let called = false;
    const ctx = { hasUI: false, ui: { confirm: async () => { called = true; return true; } } };
    assert.equal(await bridged.confirm(ctx as any, "Run?"), false);
    assert.equal(called, false);
  });

  it("forwards abort signal with blockedKind permission on degraded select fallback", async () => {
    const bridged = createBridgedUi(fakePi() as any);
    const ac = new AbortController();
    let capturedOpts: any;
    const ctx = {
      hasUI: true,
      ui: {
        select: (_title: string, _options: string[], opts?: any) => {
          capturedOpts = opts;
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          });
        },
      },
    };

    const pending = bridged.select(ctx as any, "Allow?", ["Yes", "No"], {
      blockedKind: "permission",
      signal: ac.signal,
    });
    assert.equal(capturedOpts?.blockedKind, "permission");
    assert.ok(capturedOpts?.signal instanceof AbortSignal);

    ac.abort();
    assert.equal(await pending, undefined);
    assert.equal(capturedOpts.signal.aborted, true);
  });
});

describe("browser dispatch marker (#1082)", () => {
  it("is false for a terminal command", () => {
    assert.equal(isBrowserDispatch({ hasUI: true }), false);
    assert.equal(isBrowserDispatch({ hasUI: false }), false);
  });

  it("is false for an unmarked context", () => {
    assert.equal(isBrowserDispatch(undefined), false);
    assert.equal(isBrowserDispatch(null), false);
  });

  it("marks the context pidash hands a browser-dispatched command", () => {
    const ctx: Record<string, unknown> = { hasUI: true };
    markBrowserDispatch(ctx);
    assert.equal(isBrowserDispatch(ctx), true);
  });

  it("does not tag the live context, only the copy", () => {
    const live = { hasUI: true };
    const copy = { ...live };
    markBrowserDispatch(copy);
    assert.equal(isBrowserDispatch(copy), true);
    assert.equal(isBrowserDispatch(live), false, "the session ctx must stay unmarked");
  });
});

describe("ui-bridge Container & header caching (#1313)", () => {
  it("returns identical lines from the same Container across repeated render calls", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick target", ["alpha", "beta", "gamma"]);
    const comp = ctx.calls[0].component;

    const seenContainers = new Set<Container>();
    const origRender = Container.prototype.render;
    Container.prototype.render = function (this: Container, width: number) {
      seenContainers.add(this);
      return origRender.call(this, width);
    };

    try {
      const f1 = comp.render(60);
      const f2 = comp.render(60);
      const f3 = comp.render(60);
      assert.deepEqual(f1, f2);
      assert.deepEqual(f2, f3);
      assert.equal(seenContainers.size, 1, "same Container reused across renders");
    } finally {
      Container.prototype.render = origRender;
    }

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("reuses the Container while filtering updates visible options", async () => {
    const pi = fakePi();
    const ctx = fakeCtx();
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick target", ["alpha", "beta", "gamma"]);
    const comp = ctx.calls[0].component;

    const seenContainers = new Set<Container>();
    const origRender = Container.prototype.render;
    Container.prototype.render = function (this: Container, width: number) {
      seenContainers.add(this);
      return origRender.call(this, width);
    };

    try {
      const initialFrame = comp.render(60).join("\n");
      assert.match(initialFrame, /Pick target/);
      assert.match(initialFrame, /alpha/);
      assert.match(initialFrame, /gamma/);

      comp.handleInput("/");
      comp.handleInput("g");
      const filteredFrame = comp.render(60).join("\n");
      assert.match(filteredFrame, /Pick target/);
      assert.match(filteredFrame, /gamma/);
      assert.doesNotMatch(filteredFrame, /alpha/);
      assert.equal(seenContainers.size, 1, "Container instance reused after filter update");
    } finally {
      Container.prototype.render = origRender;
    }

    comp.handleInput("\r");
    assert.equal(await p, "gamma");
  });
});

function fakeCtxWithRows(rows: number) {
  const calls: CustomCall[] = [];
  let termRows = rows;
  return {
    hasUI: true,
    ui: {
      custom: (render: any) =>
        new Promise((resolve) => {
          const call: CustomCall = { render, done: resolve, component: null } as any;
          calls.push(call);
          const terminal = { columns: 80 };
          Object.defineProperty(terminal, "rows", { get: () => termRows, configurable: true });
          call.component = render(
            { requestRender: () => {}, terminal },
            { fg: (_c: string, s: string) => s },
            {},
            (v: any) => resolve(v),
          );
        }),
    },
    calls,
    setRows: (next: number) => { termRows = next; },
  };
}

describe("ui-bridge bounded viewport, on-demand filter, peek, and Esc cancel (#1317, #1313)", () => {
  it("bounds a 25-line title in select mode so all options stay visible", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(35);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 25 }, (_, i) => `Line ${i + 1}: rm -rf details`).join("\n");
    const options = ["run once", "this session", "this project", "everywhere", "no"];
    const p = bridged.select(ctx as any, longTitle, options);
    const comp = ctx.calls[0].component;

    const lines = comp.render(80);
    const joined = lines.join("\n");
    assert.match(joined, /lines 1–5 of 25/);
    for (const opt of options) {
      assert.match(joined, new RegExp(opt));
    }
    assert.ok(lines.length <= 16, `expected compact height <= 16 lines, got ${lines.length}`);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("updates the highlighted selection in rendered output on arrow down", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick target", ["alpha", "beta", "gamma"]);
    const comp = ctx.calls[0].component;

    const before = comp.render(60).join("\n");
    assert.match(before, /→ alpha/);
    assert.doesNotMatch(before, /→ beta/);

    comp.handleInput("\x1b[B");
    const after = comp.render(60).join("\n");
    assert.match(after, /→ beta/);
    assert.doesNotMatch(after, /→ alpha/);

    comp.handleInput("\r");
    assert.equal(await p, "beta");
  });

  it("hides filter input for fewer than 6 options until slash is pressed", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    const initial = comp.render(80).join("\n");
    assert.match(initial, /\/ filter/);
    assert.doesNotMatch(initial, /type to filter/);

    // Printable keys are ignored while filter is hidden
    comp.handleInput("n");
    const unchanged = comp.render(80).join("\n");
    assert.match(unchanged, /run once/);
    assert.match(unchanged, /no/);

    comp.handleInput("/");
    assert.match(comp.render(80).join("\n"), /type to filter/);

    comp.handleInput("\x1b"); // close filter
    comp.handleInput("\x1b"); // cancel prompt
    assert.equal(await p, undefined);
  });

  it("shows filter input immediately for 6 or more options", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick", ["one", "two", "three", "four", "five", "six"]);
    const comp = ctx.calls[0].component;

    assert.match(comp.render(80).join("\n"), /type to filter/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("shows tab/alt+p peek chat in the select help footer", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    assert.match(comp.render(80).join("\n"), /tab\/alt\+p peek chat/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("omits ctrl+e expand from the overflow hint in select mode", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(35);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Detail ${i + 1}`).join("\n");
    const p = bridged.select(ctx as any, longTitle, ["run once", "no"]);
    const comp = ctx.calls[0].component;

    const frame = comp.render(80).join("\n");
    assert.match(frame, /lines 1–7 of 20 · shift\+↑↓\/pgup\/pgdn scroll/);
    assert.doesNotMatch(frame, /ctrl\+e/i);

    comp.handleInput("\x05");
    assert.doesNotMatch(comp.render(80).join("\n"), /Detail 20/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("collapses select mode to a 1-line paused bar on Tab", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\t");
    const lines = comp.render(80);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /◷ prompt paused — press tab or alt\+p to resume · esc cancel/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("restores select mode from minimized state preserving highlighted selection", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "this session", "no"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[B"); // highlight "this session"
    comp.handleInput("\t"); // minimize
    assert.equal(comp.render(80).length, 1);

    comp.handleInput("\x1bp"); // restore with Alt+P
    comp.handleInput("\r");
    assert.equal(await p, "this session");
  });

  it("cancels select mode with undefined on legacy Esc", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("cancels select mode with undefined on Kitty Esc", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[27u");
    assert.equal(await p, undefined);
  });

  it("cancels select mode with undefined on Kitty Esc when filter is always shown", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Pick", ["one", "two", "three", "four", "five", "six"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[27u");
    assert.equal(await p, undefined);
  });

  it("cancels confirm mode with false on Kitty Esc", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.confirm(ctx as any, "Proceed?");
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[27u");
    assert.equal(await p, false);
  });

  it("cancels input mode with undefined on Kitty Esc", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.input(ctx as any, "Enter value");
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[27u");
    assert.equal(await p, undefined);
  });

  it("cancels select mode with undefined on Ctrl+C", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.select(ctx as any, "Allow?", ["run once", "no"]);
    const comp = ctx.calls[0].component;

    comp.handleInput("\x03");
    assert.equal(await p, undefined);
  });

  it("refreshes input mode viewport when terminal height changes at the same width", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(35);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const p = bridged.input(ctx as any, longTitle);
    const comp = ctx.calls[0].component;

    assert.match(comp.render(60).join("\n"), /lines 1–7 of 20/);

    ctx.setRows(20);
    assert.match(comp.render(60).join("\n"), /lines 1–4 of 20/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("refreshes select mode viewport when terminal height changes at the same width without changing list rows", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(35);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const p = bridged.select(ctx as any, longTitle, ["Yes", "No"]);
    const comp = ctx.calls[0].component;

    assert.match(comp.render(60).join("\n"), /lines 1–7 of 20/);

    ctx.setRows(20);
    assert.match(comp.render(60).join("\n"), /lines 1–4 of 20/);

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });
});

describe("question viewport approval UX (#1931)", () => {
  it("allocates compact viewport lines across 24 to 35 rows", () => {
    assert.equal(computeQuestionViewportCap(24), 5);
    assert.equal(computeQuestionViewportCap(30), 6);
    assert.equal(computeQuestionViewportCap(35), 7);
  });

  it("shows full subagent dangerous command above the fold at 30 rows", () => {
    const prompt = [
      "[Subagent: docs-fetcher · async · /repo]",
      "⚠️ Dangerous statement (of the full command):",
      "```sh",
      "git -C .worktrees/feat-issue-1895-remote-machines reset --hard HEAD",
      "```",
      "↳ git reset --hard — discards uncommitted changes",
      "  · can be lost: uncommitted edits",
      "  · approval covers: this exact command",
    ].join("\n");
    const viewport = new QuestionViewport(
      prompt,
      () => 30,
      { fg: (_c: string, s: string) => s },
      () => true,
      "accent",
    );
    const joined = viewport.render(80).join("\n");
    assert.ok(joined.includes("git -C .worktrees/feat-issue-1895-remote-machines reset --hard HEAD"));
    assert.ok(joined.includes("--hard HEAD"));
    assert.equal(joined.includes("```"), false);
  });

  it("strips matched shell fences while preserving inner backticks", () => {
    assert.equal(
      stripPromptCodeFences("Header:\n\n```sh\nrm -rf /tmp/x\n```\n\nAllow?"),
      "Header:\nrm -rf /tmp/x\n\nAllow?",
    );
    assert.equal(
      stripPromptCodeFences("Header:\n````sh\n```\nprintf 'hi'\n````\n\nAllow?"),
      "Header:\n```\nprintf 'hi'\n\nAllow?",
    );
    const unclosed = "Header:\n```sh\nrm -rf /tmp/x\nAllow?";
    assert.equal(stripPromptCodeFences(unclosed), unclosed);
  });

  it("keeps 10-row confirm dialog within terminal height", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(10);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const p = bridged.select(ctx as any, longTitle, ["Yes", "No"]);
    const comp = ctx.calls[0].component;

    const lines = comp.render(80);
    const joined = lines.join("\n");
    assert.ok(lines.length <= 10, `expected rendered height <= 10 rows, got ${lines.length}`);
    assert.ok(joined.includes("Yes"));
    assert.ok(joined.includes("No"));
    assert.ok(joined.includes("esc cancel"));

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("keeps 10-row five-option approval dialog within terminal height", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(10);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const options = [
      "Yes — run once",
      "Allow for this session",
      "Always allow (this project)",
      "Always allow (everywhere)",
      "No",
    ];
    const p = bridged.select(ctx as any, longTitle, options);
    const comp = ctx.calls[0].component;

    const lines = comp.render(80);
    const joined = lines.join("\n");
    assert.ok(lines.length <= 10, `expected rendered height <= 10 rows, got ${lines.length}`);
    assert.ok(joined.includes("Yes — run once"));
    assert.ok(joined.includes("esc cancel"));

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("renders real bash-policy subagent command above the fold across 24 to 40 rows", async () => {
    const tmpDir = makeTempDir("pi-ui-bridge-1931-");
    const prevGlobalSettings = getGlobalSettingsPath();
    setGlobalSettingsPath(join(tmpDir, "global-settings.json"));
    clearSettingsCache();
    try {
      let promptTitle = "";
      let options: string[] = [];
      const res = await evaluateBashPolicy({
        command: "git -C .worktrees/feat-issue-1895-remote-machines reset --hard HEAD",
        cwd: tmpDir,
        sessionId: "sess-1936",
        inContainer: false,
        isSubagentChild: true,
        agentName: "docs-fetcher",
        ui: {
          select: async (title, opts) => {
            promptTitle = title;
            options = opts;
            return "No";
          },
          notify: () => {},
        },
      });
      assert.equal(res.action, "block");
      assert.ok(promptTitle.length > 0);
      assert.equal(options.length, 5, `expected 5 options, got ${JSON.stringify(options)}`);

      const subagentTitle = `[Subagent: docs-fetcher · async · /repo]\n${promptTitle}`;
      for (const rows of [24, 30, 40]) {
        const pi = fakePi();
        const ctx = fakeCtxWithRows(rows);
        const bridged = createBridgedUi(pi as any);
        const p = bridged.select(ctx as any, subagentTitle, options);
        const comp = ctx.calls[0].component;

        const lines = comp.render(80);
        const joined = lines.join("\n");
        assert.ok(lines.length <= rows, `rows=${rows}: expected rendered height <= ${rows}, got ${lines.length}`);
        assert.ok(
          joined.includes("git -C .worktrees/feat-issue-1895-remote-machines reset --hard HEAD"),
          `rows=${rows}: missing full command`,
        );
        assert.ok(joined.includes("--hard HEAD"), `rows=${rows}: missing --hard HEAD`);
        assert.equal(joined.includes("```"), false, `rows=${rows}: unexpected fence delimiter`);
        assert.ok(joined.includes("Yes — run once"), `rows=${rows}: missing Yes — run once`);
        assert.ok(joined.includes("Allow for this session"), `rows=${rows}: missing Allow for this session`);
        assert.ok(joined.includes("Always allow (this project)"), `rows=${rows}: missing Always allow (this project)`);
        assert.ok(joined.includes("Always allow (everywhere)"), `rows=${rows}: missing Always allow (everywhere)`);
        assert.ok(joined.includes("  No"), `rows=${rows}: missing No`);
        assert.ok(joined.includes("esc cancel"), `rows=${rows}: missing esc cancel`);

        comp.handleInput("\x1b");
        assert.equal(await p, undefined);
      }
    } finally {
      setGlobalSettingsPath(prevGlobalSettings);
      clearSettingsCache();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps options visible below expanded question viewport on a 24-row terminal", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const longTitle = Array.from({ length: 20 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
    const options = [
      "Yes — run once",
      "Allow for this session",
      "Always allow (this project)",
      "Always allow (everywhere)",
      "No",
    ];
    const p = bridged.select(ctx as any, longTitle, options);
    const comp = ctx.calls[0].component;

    const lines = comp.render(80);
    const joined = lines.join("\n");
    assert.ok(lines.length <= 24, `expected rendered height <= 24 rows, got ${lines.length}`);
    assert.ok(joined.includes("Yes — run once"));
    assert.ok(joined.includes("esc cancel"));

    comp.handleInput("\x1b");
    assert.equal(await p, undefined);
  });

  it("keeps 35-row subagent approval dialog with 5 options within 16 rows", async () => {
    const tmpDir = makeTempDir("pi-ui-bridge-1936-");
    const prevGlobalSettings = getGlobalSettingsPath();
    setGlobalSettingsPath(join(tmpDir, "global-settings.json"));
    clearSettingsCache();
    try {
      const cmd = "git -C .pi/tmp/harmless-approval-preview-does-not-exist reset --hard HEAD";
      let promptTitle = "";
      let options: string[] = [];
      const res = await evaluateBashPolicy({
        command: cmd,
        cwd: tmpDir,
        sessionId: "sess-1936",
        inContainer: false,
        isSubagentChild: true,
        agentName: "docs-fetcher",
        ui: {
          select: async (title, opts) => {
            promptTitle = title;
            options = opts;
            return "No";
          },
          notify: () => {},
        },
      });
      assert.equal(res.action, "block");
      assert.equal(options.length, 5, `expected 5 options, got ${JSON.stringify(options)}`);
      assert.equal(promptTitle.split(cmd).length - 1, 1, promptTitle);

      const subagentTitle = `[Subagent: docs-fetcher · sync · /home/dev/git/pi-config]\n${promptTitle}`;
      for (const width of [80, 100]) {
        const pi = fakePi();
        const ctx = fakeCtxWithRows(35);
        const bridged = createBridgedUi(pi as any);
        const p = bridged.select(ctx as any, subagentTitle, options);
        const comp = ctx.calls[0].component;

        const lines = comp.render(width);
        const joined = lines.join("\n");
        assert.ok(lines.length <= 16, `width=${width}: expected rendered height <= 16, got ${lines.length}`);
        assert.ok(joined.includes(cmd), `width=${width}: missing full command`);
        assert.ok(joined.includes("--hard HEAD"), `width=${width}: missing --hard HEAD`);
        assert.equal(joined.includes("```"), false, `width=${width}: unexpected fence delimiter`);
        for (const optLabel of [
          "Yes — run once",
          "Allow for this session",
          "Always allow (this project)",
          "Always allow (everywhere)",
          "No",
        ]) {
          assert.ok(joined.includes(optLabel), `width=${width}: missing option ${optLabel}`);
        }
        assert.ok(joined.includes("esc cancel"), `width=${width}: missing esc cancel`);

        comp.handleInput("\x1b");
        assert.equal(await p, undefined);
      }
    } finally {
      setGlobalSettingsPath(prevGlobalSettings);
      clearSettingsCache();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ui-bridge blockedKind (OSC 7501)", () => {
  function captureBlockedCtx() {
    const customOpts: Array<any> = [];
    const ctx = {
      hasUI: true,
      ui: {
        custom: (render: any, opts?: any) => {
          customOpts.push(opts);
          return new Promise((resolve) => {
            render({ requestRender: () => {} }, { fg: (_c: string, s: string) => s }, {}, resolve);
            resolve(undefined);
          });
        },
        notify: () => {},
      },
    };
    return { ctx, customOpts };
  }

  it("defaults confirm blocked kind to permission", async () => {
    const { ctx, customOpts } = captureBlockedCtx();
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.confirm(ctx as any, "Allow command?", "Extra body");

    assert.deepEqual(customOpts[0]?.blocked, { kind: "permission", message: "Allow command?" });
  });

  it("defaults select blocked kind to question", async () => {
    const { ctx, customOpts } = captureBlockedCtx();
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.select(ctx as any, "Pick one", ["a", "b"]);

    assert.deepEqual(customOpts[0]?.blocked, { kind: "question", message: "Pick one" });
  });

  it("defaults input blocked kind to question", async () => {
    const { ctx, customOpts } = captureBlockedCtx();
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.input(ctx as any, "Enter name");

    assert.deepEqual(customOpts[0]?.blocked, { kind: "question", message: "Enter name" });
  });

  it("uses the first non-empty title line in the blocked message", async () => {
    const { ctx, customOpts } = captureBlockedCtx();
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.select(ctx as any, "\n  Pick one  \nSecond line\nThird line", ["a", "b"]);

    assert.deepEqual(customOpts[0]?.blocked, { kind: "question", message: "Pick one" });
  });

  it("forwards explicit blockedKind overrides on bridged prompts", async () => {
    const { ctx, customOpts } = captureBlockedCtx();
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.select(ctx as any, "⚠️ Dangerous command", ["Allow", "Block"], {
      blockedKind: "permission",
    });
    await bridged.input(ctx as any, "API key", { blockedKind: "auth" });

    assert.deepEqual(
      customOpts.map((o) => o?.blocked),
      [
        { kind: "permission", message: "⚠️ Dangerous command" },
        { kind: "auth", message: "API key" },
      ],
    );
  });

  it("sets blockedKind to permission on enforcement bash approval prompts", async () => {
    const tmp = makeTempDir("pi-ui-bridge-enforcement-");
    const prevGlobalSettings = getGlobalSettingsPath();
    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    setGlobalSettingsPath(join(tmp, "global-settings.json"));
    clearSettingsCache();
    delete process.env.PI_SUBAGENT_CHILD;

    try {
      const basePi = fakePi();
      const hooks = new Map<string, Function>();
      const enforcementPi = {
        ...basePi,
        on: (name: string, handler: Function) => { hooks.set(name, handler); },
        registerTool: () => {},
        registerCommand: () => {},
      };
      registerEnforcement(enforcementPi as any, false);

      const { ctx, customOpts } = captureBlockedCtx();
      const toolCall = hooks.get("tool_call")!;
      await toolCall(
        { type: "tool_call", toolName: "bash", input: { command: "rm -rf /nonexistent/ui-bridge-blocked-kind-test" } },
        { ...ctx, cwd: tmp },
      );

      assert.equal(customOpts.length, 1);
      assert.equal(customOpts[0]?.blocked?.kind, "permission");
    } finally {
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      setGlobalSettingsPath(prevGlobalSettings);
      clearSettingsCache();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("defaults fallback ctx.ui.confirm blockedKind to permission without explicit opts", async () => {
    const confirmArgs: any[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (...args: any[]) => { confirmArgs.push(args); return true; },
      },
    };
    const bridged = createBridgedUi(fakePi() as any);

    assert.equal(await bridged.confirm(ctx as any, "Sure?", "Body"), true);
    assert.deepEqual(confirmArgs, [["Sure?", "Body", { blockedKind: "permission" }]]);
  });

  it("preserves explicit blockedKind overrides on fallback ctx.ui.confirm", async () => {
    const confirmArgs: any[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (...args: any[]) => { confirmArgs.push(args); return true; },
      },
    };
    const bridged = createBridgedUi(fakePi() as any);

    assert.equal(await bridged.confirm(ctx as any, "Auth?", "Body", { blockedKind: "auth" }), true);
    assert.deepEqual(confirmArgs, [["Auth?", "Body", { blockedKind: "auth" }]]);
  });

  it("forwards blockedKind on fallback ctx.ui.select only when specified", async () => {
    const selectArgs: any[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        select: async (...args: any[]) => { selectArgs.push(args); return args[1][0]; },
      },
    };
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.select(ctx as any, "Pick", ["a"]);
    await bridged.select(ctx as any, "Allow?", ["Yes"], { blockedKind: "permission" });

    assert.deepEqual(selectArgs, [
      ["Pick", ["a"]],
      ["Allow?", ["Yes"], { blockedKind: "permission" }],
    ]);
  });

  it("forwards blockedKind on fallback ctx.ui.input only when specified", async () => {
    const inputArgs: any[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        input: async (...args: any[]) => { inputArgs.push(args); return "ok"; },
      },
    };
    const bridged = createBridgedUi(fakePi() as any);

    await bridged.input(ctx as any, "Name");
    await bridged.input(ctx as any, "Token", { blockedKind: "auth" });

    assert.deepEqual(inputArgs, [
      ["Name"],
      ["Token", undefined, { blockedKind: "auth" }],
    ]);
  });
});

describe("hasInteractiveTui and ui-bridge non-TUI fail-closed (#1600)", () => {
  it("returns true for interactive TUI contexts and false for all headless/non-TUI modes", () => {
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, {}), true);
    assert.equal(hasInteractiveTui({ hasUI: true }, {}), true);
    assert.equal(hasInteractiveTui({ hasUI: false, mode: "tui" }, {}), false);
    assert.equal(hasInteractiveTui(null, {}), false);
    assert.equal(hasInteractiveTui(undefined, {}), false);

    for (const mode of ["rpc", "print", "json", "sdk", ""]) {
      assert.equal(hasInteractiveTui({ hasUI: true, mode }, {}), false, `mode=${mode} must be rejected`);
    }
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true }, { PI_SUBAGENT_CHILD: "1" }), false);

    const staleCtx = {
      get hasUI() { throw new Error("Context is stale after reload"); },
      get mode() { throw new Error("Context is stale after reload"); },
    };
    assert.equal(hasInteractiveTui(staleCtx, {}), false);
  });

  it("refuses to emit pidash:ui-request or invoke ctx.ui.* in non-TUI modes (rpc/print/json/sdk)", async () => {
    for (const mode of ["rpc", "print", "json", "sdk"]) {
      const pi = fakePi();
      let uiCalled = false;
      const ctx = {
        hasUI: true,
        mode,
        ui: {
          custom: () => { uiCalled = true; return Promise.resolve("Yes"); },
          select: () => { uiCalled = true; return Promise.resolve("Yes"); },
          confirm: () => { uiCalled = true; return Promise.resolve(true); },
          input: () => { uiCalled = true; return Promise.resolve("x"); },
        },
      };
      const bridged = createBridgedUi(pi as any);
      assert.equal(await bridged.select(ctx, "Allow?", ["Yes", "No"]), undefined);
      assert.equal(await bridged.confirm(ctx, "Proceed?"), false);
      assert.equal(await bridged.input(ctx, "Enter value"), undefined);
      assert.equal(uiCalled, false, `mode=${mode} must never call ctx.ui.*`);
      assert.equal(
        pi.emitted.filter((e) => e.channel === "pidash:ui-request").length,
        0,
        `mode=${mode} must never emit pidash:ui-request`,
      );
    }
  });

  it("refuses to emit pidash:ui-request or invoke ctx.ui.* when PI_COMS_SUPERVISED_PEER=1", async () => {
    const prev = process.env.PI_COMS_SUPERVISED_PEER;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    try {
      const pi = fakePi();
      let uiCalled = false;
      const ctx = {
        hasUI: true,
        mode: "tui",
        ui: {
          custom: () => { uiCalled = true; return Promise.resolve("Yes"); },
          confirm: () => { uiCalled = true; return Promise.resolve(true); },
        },
      };
      const bridged = createBridgedUi(pi as any);
      assert.equal(await bridged.select(ctx, "Allow?", ["Yes", "No"]), undefined);
      assert.equal(await bridged.confirm(ctx, "Proceed?"), false);
      assert.equal(uiCalled, false);
      assert.equal(pi.emitted.filter((e) => e.channel === "pidash:ui-request").length, 0);
    } finally {
      if (prev === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prev;
    }
  });
});
