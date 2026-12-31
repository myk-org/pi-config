/** #968 B — ui-bridge race semantics: browser/TUI first-answer-wins, dismiss, confirm mapping. */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  createBridgedUi,
  isBrowserDispatch,
  markBrowserDispatch,
} from "../../../extensions/shared/ui-bridge.ts";
import { evaluateBashPolicy } from "../../../extensions/orchestrator/bash-policy.ts";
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
});

describe("browser dispatch marker (#1082)", () => {
  it("does not tag the live context, only the copy", () => {
    const live = { hasUI: true };
    const copy = { ...live };
    markBrowserDispatch(copy);
    assert.equal(isBrowserDispatch(copy), true);
    assert.equal(isBrowserDispatch(live), false, "the session ctx must stay unmarked");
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
  it("cancels confirm mode with false on Kitty Esc", async () => {
    const pi = fakePi();
    const ctx = fakeCtxWithRows(24);
    const bridged = createBridgedUi(pi as any);
    const p = bridged.confirm(ctx as any, "Proceed?");
    const comp = ctx.calls[0].component;

    comp.handleInput("\x1b[27u");
    assert.equal(await p, false);
  });
});

describe("question viewport approval UX (#1931)", () => {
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
});

describe("hasInteractiveTui and ui-bridge non-TUI fail-closed (#1600)", () => {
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
