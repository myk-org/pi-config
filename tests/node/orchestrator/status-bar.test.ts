import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiInputListener, TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  getOsc8LinkAtColumn,
  hyperlink,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  SLOTS,
  clearAllSlotTooltips,
  clearSlot,
  clearTwoLineFooter,
  createTwoLineFooterFactory,
  formatExtensionStatusLines,
  formatExtensionStatusLinesWithSpans,
  installTwoLineFooter,
  setSlot,
  setSlotTooltip,
} from "../../../extensions/orchestrator/status-bar.js";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.js";
import { registerStatusLine } from "../../../extensions/orchestrator/status-line.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

function makeTheme() {
  return {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  };
}

function makePlainTheme() {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

function makeFooterData(opts: {
  branch?: string | null;
  statuses?: ReadonlyMap<string, string>;
  providerCount?: number;
} = {}) {
  const listeners = new Set<() => void>();
  return {
    provider: {
      getGitBranch: () => opts.branch ?? null,
      getExtensionStatuses: () => opts.statuses ?? new Map<string, string>(),
      getAvailableProviderCount: () => opts.providerCount ?? 1,
      onBranchChange: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    triggerBranchChange: () => {
      for (const cb of listeners) cb();
    },
    listenerCount: () => listeners.size,
  };
}

function makeFooterCtx(opts: {
  cwd?: string;
  sessionName?: string;
  entries?: any[];
  model?: any;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  thinkingLevel?: string;
  isOAuth?: boolean;
  isSubscription?: boolean;
  mode?: string;
  hasUI?: boolean;
  setFooter?: (factory: any) => void;
} = {}) {
  return {
    hasUI: opts.hasUI ?? true,
    mode: opts.mode ?? "tui",
    cwd: opts.cwd ?? "/tmp/project",
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    getContextUsage: () => opts.contextUsage,
    modelRegistry: {
      isUsingOAuth: () => opts.isOAuth ?? false,
      getProvider: () =>
        opts.isSubscription !== undefined
          ? { auth: { oauth: { isSubscription: opts.isSubscription } } }
          : undefined,
    },
    sessionManager: {
      getCwd: () => opts.cwd ?? "/tmp/project",
      getSessionName: () => opts.sessionName,
      getSessionId: () => "sess-1",
      getLeafId: () => "leaf-1",
      getEntryCount: () => (opts.entries ?? []).length,
      getEntries: () => opts.entries ?? [],
    },
    ui: {
      theme: makePlainTheme(),
      setStatus: () => {},
      setFooter: opts.setFooter ?? (() => {}),
    },
  };
}

describe("status-bar", () => {
  it("setSlot does not throw when ctx is undefined", () => {
    assert.doesNotThrow(() => setSlot("async", "test", undefined));
  });

  it("setSlot does not throw when ctx.ui is undefined", () => {
    assert.doesNotThrow(() => setSlot("async", "test", {}));
  });

  it("clearSlot does not throw when ctx is undefined", () => {
    assert.doesNotThrow(() => clearSlot("async", undefined));
  });

  it("setSlot calls ctx.ui.setStatus when ctx is valid", () => {
    let called = false;
    let calledKey = "";
    let calledValue = "";
    const ctx = {
      ui: {
        setStatus: (key: string, value: string) => {
          called = true;
          calledKey = key;
          calledValue = value;
        },
      },
    };
    setSlot("async", "test-value", ctx);
    assert.equal(called, true);
    assert.equal(calledKey, "2-async");
    assert.equal(calledValue, "test-value");
  });

  it("setSlot survives ctx that throws on ui access (stale session)", () => {
    const staleCtx = {
      get ui(): never {
        throw new Error("This extension ctx is stale after session replacement");
      },
    };
    assert.doesNotThrow(() => setSlot("async", "test", staleCtx));
  });

  it("sorts statuspage slot 9b-statuspage strictly after 9-pidash", () => {
    assert.equal(SLOTS.statuspage, "9b-statuspage");
    const ordered = ["coms", SLOTS.statuspage, "9-pidash", "8-diff"].sort();
    assert.deepEqual(ordered, ["8-diff", "9-pidash", "9b-statuspage", "coms"]);
  });

  it("partitions workspace slots onto Line 1 sorted by key", () => {
    const statuses = new Map<string, string>([
      ["5-review", "rev:1"],
      ["0-afk", "AFK"],
      ["4b-trail", "trail"],
      ["1-time", "12:00"],
      ["7-podman-peer", "podman"],
      ["2-async", "async:1"],
      ["3b-dream", "dream"],
      ["4a-worktrees", "2 wt"],
      ["3-crons", "cron:1"],
      ["4-git", "git"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 160, "...");
    assert.equal(lines.length, 1);
    assert.equal(
      stripTerminalSequences(lines[0]),
      "AFK 12:00 async:1 cron:1 dream git 2 wt trail rev:1 podman",
    );
  });

  it("places daemon links in exact order on Line 2 before coms", () => {
    const statuses = new Map<string, string>([
      ["coms", "coms:peer"],
      ["9b-statuspage", "status"],
      ["8-diff", "pi-diff"],
      ["9-pidash", "pi-dash"],
      ["1-time", "12:00"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 160, "...");
    assert.equal(lines.length, 2);
    assert.equal(stripTerminalSequences(lines[0]), "12:00");
    assert.equal(stripTerminalSequences(lines[1]), "pi-diff pi-dash status coms:peer");
  });

  it("places unknown third-party slots on Line 2 after daemon links", () => {
    const statuses = new Map<string, string>([
      ["0-custom-plugin", "pluginA"],
      ["9-pidash", "pi-dash"],
      ["8-diff", "pi-diff"],
      ["9b-statuspage", "status"],
      ["z-ext", "pluginZ"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 160, "...");
    assert.equal(lines.length, 1);
    assert.equal(stripTerminalSequences(lines[0]), "pi-diff pi-dash status pluginA pluginZ");
  });

  it("collapses Line 2 completely when no Line 2 statuses exist", () => {
    const statuses = new Map<string, string>([
      ["1-time", "12:00"],
      ["4-git", "clean"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 120, "...");
    assert.equal(lines.length, 1);
    assert.equal(stripTerminalSequences(lines[0]), "12:00 clean");
  });

  it("collapses Line 1 completely when only Line 2 statuses exist", () => {
    const statuses = new Map<string, string>([
      ["8-diff", "pi-diff"],
      ["9-pidash", "pi-dash"],
      ["9b-statuspage", "status"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 120, "...");
    assert.equal(lines.length, 1);
    assert.equal(stripTerminalSequences(lines[0]), "pi-diff pi-dash status");
  });

  it("returns zero status lines when extension statuses map is empty", () => {
    assert.deepEqual(formatExtensionStatusLines(new Map(), 120, "..."), []);
  });

  it("overflows narrow Line 1 tail items into Line 2 without clipping daemon links", () => {
    const statuses = new Map<string, string>([
      ["0-afk", "AFK-LONG-BADGE"],
      ["1-time", "12:34 (15m)"],
      ["2-async", "agents: 3 (2 async, 1 sync)"],
      ["4-git", "dirty ~4 +2 -1 ?3 #1557 [wt]"],
      ["4a-worktrees", "4 wt"],
      ["4b-trail", "trail:ready"],
      ["8-diff", "pi-diff"],
      ["9-pidash", "pi-dash"],
      ["9b-statuspage", "status"],
      ["coms", "peer@repo"],
    ]);
    const lines = formatExtensionStatusLines(statuses, 65, "...");
    assert.equal(lines.length, 2);
    assert.ok(visibleWidth(lines[0]) <= 65);
    assert.ok(visibleWidth(lines[1]) <= 65);
    const plainLine1 = stripTerminalSequences(lines[0]);
    const plainLine2 = stripTerminalSequences(lines[1]);
    assert.ok(plainLine1.includes("AFK-LONG-BADGE"));
    assert.ok(!plainLine1.includes("trail:ready"));
    assert.ok(plainLine2.startsWith("pi-diff pi-dash status peer@repo"));
    assert.ok(plainLine2.includes("dirty ~4 +2 -1 ?3 #1557 [wt]"));
  });

  it("wraps priority daemon links intact when terminal width is below 22 columns", () => {
    const diffUrl = "http://localhost:51234";
    const dashUrl = "http://localhost:19190";
    const statusUrl = "http://127.0.0.1:47145/?repo=pi-config";
    const statuses = new Map<string, string>([
      ["8-diff", hyperlink("pi-diff", diffUrl)],
      ["9-pidash", hyperlink("pi-dash", dashUrl)],
      ["9b-statuspage", hyperlink("status", statusUrl)],
    ]);
    const lines = formatExtensionStatusLines(statuses, 20, "...");
    assert.equal(lines.length, 2);
    assert.ok(visibleWidth(lines[0]) <= 20);
    assert.ok(visibleWidth(lines[1]) <= 20);
    assert.equal(stripTerminalSequences(lines[0]), "pi-diff pi-dash");
    assert.equal(stripTerminalSequences(lines[1]), "status");
    assert.equal(getOsc8LinkAtColumn(lines[0], 0), diffUrl);
    assert.equal(getOsc8LinkAtColumn(lines[0], 8), dashUrl);
    assert.equal(getOsc8LinkAtColumn(lines[1], 0), statusUrl);
  });

  it("omits trailing overflow when remaining width cannot fit ellipsis without clipping links", () => {
    const statuses = new Map<string, string>([
      ["8-diff", "pi-diff"],
      ["9-pidash", "pi-dash"],
      ["9b-statuspage", "status"],
      ["z-custom", "extra-plugin-status"],
    ]);
    // "pi-diff pi-dash status" is 22 cols; width 24 leaves only 1 col after space (< ellipsis width 3).
    const lines = formatExtensionStatusLines(statuses, 24, "...");
    assert.equal(lines.length, 1);
    assert.equal(stripTerminalSequences(lines[0]), "pi-diff pi-dash status");
  });

  it("preserves OSC 8 hyperlinks across both status lines", () => {
    const prUrl = "https://github.com/myk-org/pi-config/pull/1557";
    const diffUrl = "http://localhost:51234";
    const dashUrl = "http://localhost:19190";
    const statusUrl = "http://127.0.0.1:47145/?repo=pi-config";
    const statuses = new Map<string, string>([
      ["4-git", hyperlink("#1557", prUrl)],
      ["8-diff", hyperlink("pi-diff", diffUrl)],
      ["9-pidash", hyperlink("pi-dash", dashUrl)],
      ["9b-statuspage", hyperlink("status", statusUrl)],
    ]);
    const lines = formatExtensionStatusLines(statuses, 100, "...");
    assert.equal(lines.length, 2);
    assert.equal(getOsc8LinkAtColumn(lines[0], 0), prUrl);
    assert.equal(getOsc8LinkAtColumn(lines[1], 0), diffUrl);
    assert.equal(getOsc8LinkAtColumn(lines[1], 8), dashUrl);
    assert.equal(getOsc8LinkAtColumn(lines[1], 16), statusUrl);
  });

  it("closes OSC 8 escape sequence cleanly when a long hyperlink truncates", () => {
    const url = "http://127.0.0.1:47145/?repo=very-long-repo-name";
    const statuses = new Map<string, string>([
      ["8-diff", hyperlink("pi-diff-very-long-label", url)],
    ]);
    const lines = formatExtensionStatusLines(statuses, 12, "...");
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0]) <= 12);
    assert.equal(getOsc8LinkAtColumn(lines[0], 0), url);
    assert.equal(getOsc8LinkAtColumn(lines[0], visibleWidth(lines[0]) - 1), undefined);
  });

  it("renders standard pwd line with home tilde, git branch, session name", () => {
    const cwd = path.join(os.homedir(), "work", "pi-config");
    const ctx = makeFooterCtx({ cwd, sessionName: "release-prep" });
    const fd = makeFooterData({ branch: "feat/issue-1557" });
    const factory = createTwoLineFooterFactory({}, ctx);
    const component = factory({ requestRender() {} } as any, makePlainTheme() as any, fd.provider);
    const lines = component.render(120);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `~${path.sep}work${path.sep}pi-config (feat/issue-1557) • release-prep`);
    component.dispose();
  });

  it("renders token stats, cache hit rate, cost, context percent, model thinking", () => {
    const ctx = makeFooterCtx({
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: {
              input: 1500,
              output: 500,
              cacheRead: 4500,
              cacheWrite: 500,
              cost: { total: 0.125 },
            },
          },
        },
      ],
      model: { id: "claude-opus-4-6", provider: "anthropic", contextWindow: 200_000, reasoning: true },
      contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
      thinkingLevel: "high",
    });
    const fd = makeFooterData({ providerCount: 2 });
    const factory = createTwoLineFooterFactory({ getSettings: () => ({ compaction: { enabled: true } }) as any }, ctx);
    const component = factory({ requestRender() {} } as any, makePlainTheme() as any, fd.provider);
    const lines = component.render(120);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].includes("↑1.5k ↓500 R4.5k W500 CH69.2% $0.125 25.0%/200k (auto)"));
    assert.ok(lines[1].includes("(anthropic) claude-opus-4-6 • high"));
    component.dispose();
  });

  it("colorizes context percentage with warning above 70 percent", () => {
    const ctx = makeFooterCtx({
      model: { id: "m1", provider: "p1", contextWindow: 100_000 },
      contextUsage: { tokens: 75_000, contextWindow: 100_000, percent: 75 },
    });
    const fd = makeFooterData();
    const component = createTwoLineFooterFactory({}, ctx)(
      { requestRender() {} } as any,
      makeTheme() as any,
      fd.provider,
    );
    const lines = component.render(100);
    assert.ok(lines[1].includes("<warning>75.0%/100k (auto)</warning>"));
    component.dispose();
  });

  it("colorizes context percentage with error above 90 percent", () => {
    const ctx = makeFooterCtx({
      model: { id: "m1", provider: "p1", contextWindow: 100_000 },
      contextUsage: { tokens: 95_000, contextWindow: 100_000, percent: 95 },
    });
    const fd = makeFooterData();
    const component = createTwoLineFooterFactory({}, ctx)(
      { requestRender() {} } as any,
      makeTheme() as any,
      fd.provider,
    );
    const lines = component.render(100);
    assert.ok(lines[1].includes("<error>95.0%/100k (auto)</error>"));
    component.dispose();
  });

  it("renders question mark context percentage when post-compaction percent is null", () => {
    const ctx = makeFooterCtx({
      model: { id: "m1", provider: "p1", contextWindow: 200_000 },
      contextUsage: { tokens: null, contextWindow: 200_000, percent: null },
    });
    const fd = makeFooterData();
    const component = createTwoLineFooterFactory({}, ctx)(
      { requestRender() {} } as any,
      makePlainTheme() as any,
      fd.provider,
    );
    const lines = component.render(100);
    assert.ok(lines[1].includes("?/200k (auto)"));
    component.dispose();
  });

  it("subscribes to branch changes until dispose unsubscribes", () => {
    let renderRequests = 0;
    const ctx = makeFooterCtx();
    const fd = makeFooterData({ branch: "main" });
    const component = createTwoLineFooterFactory({}, ctx)(
      { requestRender: () => { renderRequests++; } } as any,
      makePlainTheme() as any,
      fd.provider,
    );
    assert.equal(fd.listenerCount(), 1);
    fd.triggerBranchChange();
    assert.equal(renderRequests, 1);
    component.dispose();
    assert.equal(fd.listenerCount(), 0);
    fd.triggerBranchChange();
    assert.equal(renderRequests, 1);
  });

  it("survives stale ctx during footer render", () => {
    const staleCtx = {
      get ui(): never {
        throw new Error("stale ctx");
      },
      get sessionManager(): never {
        throw new Error("stale ctx");
      },
    };
    const fd = makeFooterData({
      branch: "main",
      statuses: new Map([["9b-statuspage", "status"]]),
    });
    const component = createTwoLineFooterFactory({}, staleCtx)(
      { requestRender() {} } as any,
      makePlainTheme() as any,
      fd.provider,
    );
    const lines = component.render(80);
    assert.equal(lines.length, 3);
    assert.equal(stripTerminalSequences(lines[2]), "status");
    component.dispose();
  });

  it("skips installing footer when hasUI is false", () => {
    let calls = 0;
    const ctx = makeFooterCtx({ hasUI: false, setFooter: () => { calls++; } });
    assert.equal(installTwoLineFooter({}, ctx, { argv: ["node", "pi"], env: {} }), null);
    assert.equal(calls, 0);
  });

  it("skips installing footer in rpc mode", () => {
    let calls = 0;
    const ctx = makeFooterCtx({ hasUI: true, mode: "rpc", setFooter: () => { calls++; } });
    assert.equal(installTwoLineFooter({}, ctx, { argv: ["node", "pi"], env: {} }), null);
    assert.equal(calls, 0);
  });

  it("skips installing footer when PI_SUBAGENT_CHILD is 1", () => {
    let calls = 0;
    const ctx = makeFooterCtx({ hasUI: true, mode: "tui", setFooter: () => { calls++; } });
    assert.equal(
      installTwoLineFooter({}, ctx, { argv: ["node", "pi"], env: { PI_SUBAGENT_CHILD: "1" } }),
      null,
    );
    assert.equal(calls, 0);
  });

  it("skips installing footer for oneshot print invocations", () => {
    let calls = 0;
    const ctx = makeFooterCtx({ hasUI: true, mode: "tui", setFooter: () => { calls++; } });
    assert.equal(
      installTwoLineFooter({}, ctx, { argv: ["node", "pi", "-p", "hi"], env: {} }),
      null,
    );
    assert.equal(calls, 0);
  });

  it("preserves replacement footer installed by another extension on session_shutdown", () => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
    const pi = {
      on(event: string, fn: (event: any, ctx: any) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: { on() {}, emit() {} },
    };
    const fd = makeFooterData();
    let activeComponent: { dispose?: () => void; label?: string } | undefined;
    const setFooterCalls: Array<string> = [];

    const setFooter = (factory: any) => {
      activeComponent?.dispose?.();
      if (factory) {
        activeComponent = factory({ requestRender() {} }, makePlainTheme(), fd.provider);
        setFooterCalls.push(activeComponent?.label ?? "two-line");
      } else {
        activeComponent = undefined;
        setFooterCalls.push("default");
      }
    };

    withSubagentChildEnv(undefined, () => {
      registerStatusLine(pi as any, false, () => {}, {
        runGitAsync: async () => ({ stdout: "", code: 128 }),
        hasLinkedWorktreesHint: () => false,
      });
    });

    const ctx = makeFooterCtx({ setFooter });
    for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, ctx);

    // Another extension installs its own replacement footer (Pi disposes ours first).
    ctx.ui.setFooter(() => ({ label: "other-extension", invalidate() {}, render: () => ["other"], dispose() {} }) as any);
    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);

    assert.deepEqual(setFooterCalls, ["two-line", "other-extension"]);
    assert.equal(activeComponent?.label, "other-extension");
  });

  it("installs footer on session_start across reload transitions", () => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
    const pi = {
      on(event: string, fn: (event: any, ctx: any) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: { on() {}, emit() {} },
    };
    const footerCalls: any[] = [];
    withSubagentChildEnv(undefined, () => {
      registerStatusLine(pi as any, false, () => {}, {
        runGitAsync: async () => ({ stdout: "", code: 128 }),
        hasLinkedWorktreesHint: () => false,
      });
    });

    const ctx1 = makeFooterCtx({ setFooter: (f) => footerCalls.push(f) });
    const ctx2 = makeFooterCtx({ setFooter: (f) => footerCalls.push(f) });
    try {
      for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, ctx1);
      for (const fn of handlers.get("session_start") ?? []) fn({ reason: "reload" }, ctx2);
      assert.equal(footerCalls.length, 2);
      assert.equal(typeof footerCalls[0], "function");
      assert.equal(typeof footerCalls[1], "function");
    } finally {
      for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx2);
    }
  });

  it("restores built-in footer on session_shutdown", () => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
    const pi = {
      on(event: string, fn: (event: any, ctx: any) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: { on() {}, emit() {} },
    };
    const footerCalls: any[] = [];
    withSubagentChildEnv(undefined, () => {
      registerStatusLine(pi as any, false, () => {}, {
        runGitAsync: async () => ({ stdout: "", code: 128 }),
        hasLinkedWorktreesHint: () => false,
      });
    });

    const ctx = makeFooterCtx({ setFooter: (f) => footerCalls.push(f) });
    for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, ctx);
    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);

    assert.equal(footerCalls.length, 2);
    assert.equal(typeof footerCalls[0], "function");
    assert.equal(footerCalls[1], undefined);
  });

  it("clearTwoLineFooter ignores stale ctx without throwing", () => {
    const staleCtx = {
      get ui(): never {
        throw new Error("stale");
      },
    };
    assert.doesNotThrow(() => clearTwoLineFooter(staleCtx));
  });

  it("renders SLOTS.remoteHub on Line 1 via formatExtensionStatusLinesWithSpans", () => {
    const statuses = new Map<string, string>([
      [SLOTS.afk, "AFK"],
      [SLOTS.remoteHub, "⇄ hub.local"],
      [SLOTS.time, "12:00"],
      ["9-pidash", "pi-dash"],
    ]);
    const { lines, spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "...");
    assert.equal(lines.length, 2);
    assert.equal(stripTerminalSequences(lines[0]), "AFK ⇄ hub.local 12:00");
    const remoteSpan = spans.find((s) => s.key === SLOTS.remoteHub);
    assert.ok(remoteSpan, "expected remoteHub span");
    assert.equal(remoteSpan.lineIndex, 0);
  });

  function makeFakeTooltipTui() {
    const overlays: Array<{ component: Component; options: OverlayOptions | undefined; hidden: boolean }> = [];
    const listeners = new Set<TuiInputListener>();
    const tui = {
      terminal: { columns: 120, rows: 30 },
      requestRender() {},
      addInputListener(fn: TuiInputListener) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      removeInputListener(fn: TuiInputListener) {
        listeners.delete(fn);
      },
      showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
        const rec = { component, options, hidden: false };
        overlays.push(rec);
        return {
          hide() { rec.hidden = true; },
          setHidden(h: boolean) { rec.hidden = h; },
          isHidden() { return rec.hidden; },
          focus() {},
          unfocus() {},
          isFocused() { return false; },
          getBounds() { return undefined; },
        };
      },
    } as unknown as TUI;
    return {
      tui,
      latestOverlayText: () => {
        const active = overlays.filter((o) => !o.hidden);
        const last = active[active.length - 1];
        return last ? last.component.render(120).join("\n") : "";
      },
    };
  }

  function makeMoveEvent(x: number, y: number): TuiMouseEvent {
    return {
      type: "move",
      button: "none",
      x,
      y,
      screenX: x,
      screenY: 26 + y,
      width: 120,
      height: 30,
      shift: false,
      ctrl: false,
      alt: false,
    };
  }

  it("wires hover tooltip resolution via setSlotTooltip for remoteHub slot", () => {
    const fake = makeFakeTooltipTui();
    const statuses = new Map<string, string>([[SLOTS.remoteHub, "⇄ hub.local"]]);
    const { spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "...");
    const span = spans.find((s) => s.key === SLOTS.remoteHub);
    assert.ok(span);

    const footer = createTwoLineFooterFactory({}, makeFooterCtx())(
      fake.tui,
      makePlainTheme() as any,
      makeFooterData({ branch: "main", statuses }).provider,
    );
    try {
      setSlotTooltip("remoteHub", () => ({ title: "Remote WS Hub", lines: ["Status: connected"] }));
      footer.render(120);
      const hit = (footer as any).handleMouse?.(makeMoveEvent(span.startCol + 1, 2));
      assert.equal(hit?.handled, true);
      const text = fake.latestOverlayText();
      assert.ok(text.includes("Remote WS Hub"));
      assert.ok(text.includes("Status: connected"));
    } finally {
      footer.dispose();
      clearAllSlotTooltips();
      disposeTooltips();
    }
  });

  it("wires hover tooltip resolution via setSlotTooltip for remote-hub alias", () => {
    const fake = makeFakeTooltipTui();
    const statuses = new Map<string, string>([[SLOTS.remoteHub, "⇄ alias.local"]]);
    const { spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "...");
    const span = spans.find((s) => s.key === SLOTS.remoteHub);
    assert.ok(span);

    const footer = createTwoLineFooterFactory({}, makeFooterCtx())(
      fake.tui,
      makePlainTheme() as any,
      makeFooterData({ branch: "main", statuses }).provider,
    );
    try {
      setSlotTooltip("remote-hub", () => ({ title: "Remote Hub Alias", lines: ["URL: ws://alias.local:19192/ws/peer"] }));
      footer.render(120);
      const hit = (footer as any).handleMouse?.(makeMoveEvent(span.startCol + 1, 2));
      assert.equal(hit?.handled, true);
      const text = fake.latestOverlayText();
      assert.ok(text.includes("Remote Hub Alias"));
      assert.ok(text.includes("URL: ws://alias.local:19192/ws/peer"));
    } finally {
      footer.dispose();
      clearAllSlotTooltips();
      disposeTooltips();
    }
  });
});
