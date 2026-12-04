/**
 * #1656 — Widget visibility shortcuts (Alt+T, Alt+C, Alt+W) while ask_user is open.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  cycleWidgetMode,
  dispatchWidgetShortcutInput,
  getWidgetMode,
  isModalSafeWidgetShortcut,
  registerWidgetShortcut,
  resetWidgetVisibilityState,
  setWidgetShortcutActive,
  toggleAllWidgets,
  type WidgetShortcutSettingKey,
} from "../../../extensions/shared/widget-visibility.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ENV_KEYS = [
  "PI_WIDGET_TASKS_SHORTCUT",
  "PI_WIDGET_COMS_SHORTCUT",
  "PI_WIDGET_ALL_SHORTCUT",
  "PI_WIDGETS_DEFAULT_MODE",
  "PI_COMS_SUPERVISED_PEER",
] as const;

function createFakeShortcutPi(): ExtensionAPI {
  return {
    registerShortcut() {},
  } as unknown as ExtensionAPI;
}

interface AskHarness {
  component: any;
  resultPromise: Promise<any>;
  renderCount: () => number;
}

function mountAskUser(
  cwd: string,
  params: { question: string; options?: string[] },
): AskHarness {
  let tool: any;
  const pi = {
    registerTool: (t: any) => {
      tool = t;
    },
    events: {
      emit: () => {},
      on: () => () => {},
    },
  };
  withSubagentChildEnv(undefined, () => {
    registerAskUser(pi as any, () => {});
  });
  assert.ok(tool, "ask_user tool must register");

  let renderRequests = 0;
  const tui = fakeTui({
    rows: 24,
    requestRender: () => {
      renderRequests++;
    },
  });

  let component: any;
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      custom: (factory: any) =>
        new Promise((resolve) => {
          component = factory(tui, fakeTheme(), fakeKeybindings(), (value: string | null) => {
            resolve(value);
          });
        }),
    },
  };

  let resultPromise!: Promise<any>;
  withSubagentChildEnv(undefined, () => {
    resultPromise = tool.execute("call-1", params, undefined, undefined, ctx);
  });
  assert.ok(component, "custom UI component must be created synchronously");

  return {
    component,
    resultPromise,
    renderCount: () => renderRequests,
  };
}

function registerDefaultWidgetShortcuts(cwd: string): void {
  const pi = createFakeShortcutPi();
  registerWidgetShortcut(pi, "widget_tasks_shortcut", cwd, "Toggle tasks widget", (ctx: ExtensionContext) => {
    cycleWidgetMode("tasks", ctx?.cwd || cwd);
  });
  registerWidgetShortcut(pi, "widget_coms_shortcut", cwd, "Toggle coms widget", (ctx: ExtensionContext) => {
    cycleWidgetMode("coms", ctx?.cwd || cwd);
  });
  registerWidgetShortcut(pi, "widget_all_shortcut", cwd, "Toggle all widgets", (ctx: ExtensionContext) => {
    toggleAllWidgets(ctx?.cwd || cwd);
  });
}

describe("dispatchWidgetShortcutInput (#1656)", () => {
  let tempDir: string;
  let globalDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tempDir = makeTempDir("ask-widget-dispatch-proj-");
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("ask-widget-dispatch-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    resetWidgetVisibilityState();
  });

  afterEach(() => {
    resetWidgetVisibilityState();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("dispatches a registered widget shortcut handler when key matches", () => {
    let calledWith: unknown = null;
    const pi = createFakeShortcutPi();
    registerWidgetShortcut(pi, "widget_tasks_shortcut", tempDir, "tasks", (ctx) => {
      calledWith = ctx;
    });
    const fakeCtx = { cwd: tempDir };

    const handled = dispatchWidgetShortcutInput("\x1bt", fakeCtx);
    assert.equal(handled, true);
    assert.equal(calledWith, fakeCtx);
  });

  it("returns false when input does not match any registered widget shortcut", () => {
    registerDefaultWidgetShortcuts(tempDir);
    assert.equal(dispatchWidgetShortcutInput("x", { cwd: tempDir }), false);
    assert.equal(dispatchWidgetShortcutInput("", { cwd: tempDir }), false);
  });

  it("ignores disabled widget shortcuts configured as empty string", () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "" }),
    );
    clearSettingsCache();

    let called = false;
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks", () => {
      called = true;
    });

    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), false);
    assert.equal(called, false);
  });

  it("catches synchronous handler errors without throwing", () => {
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks", () => {
      throw new Error("boom");
    });

    assert.doesNotThrow(() => {
      assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), true);
    });
  });

  it("catches asynchronous handler rejections without unhandled rejection", async () => {
    registerWidgetShortcut(createFakeShortcutPi(), "widget_coms_shortcut", tempDir, "coms", async () => {
      throw new Error("async boom");
    });

    assert.equal(dispatchWidgetShortcutInput("\x1bc", { cwd: tempDir }), true);
    await new Promise((r) => setTimeout(r, 10));
  });

  it("clears stale handler when a shortcut is disabled on reload", () => {
    let calls = 0;
    const pi = createFakeShortcutPi();
    registerWidgetShortcut(pi, "widget_tasks_shortcut", tempDir, "tasks", () => {
      calls++;
    });
    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), true);
    assert.equal(calls, 1);

    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "" }),
    );
    clearSettingsCache();
    registerWidgetShortcut(pi, "widget_tasks_shortcut", tempDir, "tasks", () => {
      calls++;
    });

    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), false);
    assert.equal(calls, 1);
  });

  it("identifies modal-safe vs modal-unsafe shortcut keys via isModalSafeWidgetShortcut", () => {
    assert.equal(isModalSafeWidgetShortcut("alt+t"), true);
    assert.equal(isModalSafeWidgetShortcut("ctrl+shift+c"), true);
    assert.equal(isModalSafeWidgetShortcut("f6"), true);
    assert.equal(isModalSafeWidgetShortcut("c"), false);
    assert.equal(isModalSafeWidgetShortcut("shift+c"), false);
    assert.equal(isModalSafeWidgetShortcut("enter"), false);
    assert.equal(isModalSafeWidgetShortcut("shift+enter"), false);
    assert.equal(isModalSafeWidgetShortcut("escape"), false);
    assert.equal(isModalSafeWidgetShortcut("tab"), false);
    assert.equal(isModalSafeWidgetShortcut("ctrl+m"), false);
    assert.equal(isModalSafeWidgetShortcut("ctrl+c"), false);
    assert.equal(isModalSafeWidgetShortcut("alt+p"), false);
  });

  it("resolves duplicate widget shortcut keys using last-registration-wins order", () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        widget_tasks_shortcut: "alt+x",
        widget_coms_shortcut: "alt+x",
      }),
    );
    clearSettingsCache();

    const invoked: string[] = [];
    const pi = createFakeShortcutPi();
    registerWidgetShortcut(pi, "widget_tasks_shortcut", tempDir, "tasks", () => {
      invoked.push("tasks");
    });
    registerWidgetShortcut(pi, "widget_coms_shortcut", tempDir, "coms", () => {
      invoked.push("coms");
    });

    assert.equal(dispatchWidgetShortcutInput("\x1bx", { cwd: tempDir }), true);
    assert.deepEqual(invoked, ["coms"]);
  });

  it("stops intercepting a widget shortcut when deactivated on extension shutdown", () => {
    let calls = 0;
    const handler = () => {
      calls++;
    };
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks", handler);

    setWidgetShortcutActive("widget_tasks_shortcut", false, handler);
    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), false);
    assert.equal(calls, 0);
  });

  it("restores widget shortcut dispatch when reactivated on session start", () => {
    let calls = 0;
    const handler = () => {
      calls++;
    };
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks", handler);

    setWidgetShortcutActive("widget_tasks_shortcut", false, handler);
    setWidgetShortcutActive("widget_tasks_shortcut", true, handler);
    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), true);
    assert.equal(calls, 1);
  });

  it("preserves a reloaded widget shortcut if an older extension handler deactivates afterward", () => {
    const invoked: string[] = [];
    const oldHandler = () => {
      invoked.push("old");
    };
    const newHandler = () => {
      invoked.push("new");
    };
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks-old", oldHandler);
    registerWidgetShortcut(createFakeShortcutPi(), "widget_tasks_shortcut", tempDir, "tasks-new", newHandler);

    setWidgetShortcutActive("widget_tasks_shortcut", false, oldHandler);
    assert.equal(dispatchWidgetShortcutInput("\x1bt", { cwd: tempDir }), true);
    assert.deepEqual(invoked, ["new"]);
  });
});

describe("ask_user widget shortcut forwarding (#1656)", () => {
  let tempDir: string;
  let globalDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tempDir = makeTempDir("ask-widget-tui-proj-");
    mkdirSync(join(tempDir, ".git"), { recursive: true });
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("ask-widget-tui-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    resetWidgetVisibilityState();
  });

  afterEach(() => {
    resetWidgetVisibilityState();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("toggles tasks widget on Alt+T while ask_user is open in select mode", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    assert.equal(getWidgetMode("tasks", tempDir), "expanded");
    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("toggles coms widget on Alt+C while ask_user is open in select mode", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    assert.equal(getWidgetMode("coms", tempDir), "expanded");
    h.component.handleInput("\x1bc");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("toggles all widgets on Alt+W while ask_user is open in select mode", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    h.component.handleInput("\x1bw");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");

    h.component.handleInput("\x1bw");
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");
    assert.equal(getWidgetMode("coms", tempDir), "expanded");

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("prevents Alt+T from inserting characters into ask_user searchInput", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, {
      question: "Pick option",
      options: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"],
    });

    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    const frame = h.component.render(70).join("\n");
    assert.match(frame, /Alpha/);
    assert.match(frame, /\(1\/7\)/);
    assert.doesNotMatch(frame, /No matches/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Alpha");
  });

  it("prevents Alt+C from inserting characters into ask_user searchInput", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, {
      question: "Pick option",
      options: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"],
    });

    h.component.handleInput("\x1bc");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    const frame = h.component.render(70).join("\n");
    assert.match(frame, /Alpha/);
    assert.match(frame, /\(1\/7\)/);
    assert.doesNotMatch(frame, /No matches/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Alpha");
  });

  it("prevents Alt+W from inserting characters into ask_user searchInput", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, {
      question: "Pick option",
      options: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"],
    });

    h.component.handleInput("\x1bw");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    const frame = h.component.render(70).join("\n");
    assert.match(frame, /Alpha/);
    assert.match(frame, /\(1\/7\)/);
    assert.doesNotMatch(frame, /No matches/);

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Alpha");
  });

  it("requests a TUI rerender when a widget shortcut triggers during ask_user", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });
    const before = h.renderCount();

    h.component.handleInput("\x1bt");
    assert.equal(h.renderCount(), before + 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("toggles tasks widget on Alt+T in free-text input mode without inserting into editor", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Notes?" });

    for (const ch of "hello") h.component.handleInput(ch);
    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "hello");
  });

  it("toggles coms widget on Alt+C in free-text input mode without inserting into editor", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Notes?" });

    for (const ch of "hello") h.component.handleInput(ch);
    h.component.handleInput("\x1bc");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "hello");
  });

  it("toggles all widgets on Alt+W in free-text input mode without inserting into editor", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Notes?" });

    for (const ch of "hello") h.component.handleInput(ch);
    h.component.handleInput("\x1bw");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "hello");
  });

  it("toggles tasks widget on Alt+T while ask_user is minimized", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    h.component.handleInput("\x1bp");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("toggles coms widget on Alt+C while ask_user is minimized", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    h.component.handleInput("\x1bp");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1bc");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("toggles all widgets on Alt+W while ask_user is minimized", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });

    h.component.handleInput("\x1bp");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1bw");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    assert.equal(getWidgetMode("coms", tempDir), "collapsed");
    assert.equal(h.component.render(80).length, 1);

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("keeps Alt+P minimizing ask_user even when a widget shortcut is configured to alt+p", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "alt+p" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });
    h.component.handleInput("\x1bp");
    assert.equal(h.component.render(80).length, 1);
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("honors custom configured widget_tasks_shortcut during ask_user", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "alt+k" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Notes?" });
    for (const ch of "abc") h.component.handleInput(ch);
    h.component.handleInput("\x1bk");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "abc");
  });

  it("ignores default Alt+T when widget_tasks_shortcut is disabled via empty string", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        widget_tasks_shortcut: "",
        widget_coms_shortcut: "",
        widget_all_shortcut: "",
      } satisfies Record<WidgetShortcutSettingKey, string>),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });
    h.component.handleInput("\x1bt");
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");

    h.component.handleInput("\x1b");
    await h.resultPromise;
  });

  it("honors Kitty keyboard protocol Alt+T sequence during ask_user", async () => {
    registerDefaultWidgetShortcuts(tempDir);
    const h = mountAskUser(tempDir, { question: "Notes?" });

    for (const ch of "ok") h.component.handleInput(ch);
    // Kitty protocol CSI u for Alt+t: codepoint 116 ('t'), modifier 3 (1 + 2 for Alt)
    h.component.handleInput("\x1b[116;3u");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "ok");
  });

  it("does not steal unmodified letter shortcuts while typing in ask_user editor", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "c" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Notes?" });
    for (const ch of "cat") h.component.handleInput(ch);
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "cat");
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");
  });

  it("does not steal unmodified letter shortcuts while filtering in ask_user searchInput", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "c" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, {
      question: "Pick option",
      options: ["Alpha", "Beta", "Cedar", "Delta", "Epsilon", "Zeta"],
    });
    h.component.handleInput("c");
    const frame = h.component.render(70).join("\n");
    assert.match(frame, /Cedar/);
    assert.doesNotMatch(frame, /Alpha/);
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");

    h.component.handleInput("\r");
    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Cedar");
  });

  it("does not steal Enter shortcuts so ask_user answers still submit", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "enter" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Proceed?", options: ["Yes", "No"] });
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "Yes");
    assert.equal(getWidgetMode("tasks", tempDir), "expanded");
  });

  it("dispatches function key F6 widget shortcut during ask_user", async () => {
    writeFileSync(
      join(tempDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ widget_tasks_shortcut: "f6" }),
    );
    clearSettingsCache();
    registerDefaultWidgetShortcuts(tempDir);

    const h = mountAskUser(tempDir, { question: "Notes?" });
    for (const ch of "done") h.component.handleInput(ch);
    h.component.handleInput("\x1b[17~");
    assert.equal(getWidgetMode("tasks", tempDir), "collapsed");
    h.component.handleInput("\r");

    const res = await h.resultPromise;
    assert.equal(res.content[0].text, "done");
  });

  it("keeps widget_coms_shortcut inactive when a second session_shutdown arrives during COMS session_start", async () => {
    const lifecycle = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = lifecycle.get(event) ?? [];
        list.push(fn);
        lifecycle.set(event, list);
      },
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      registerFlag() {},
      getFlag() { return undefined; },
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      registerMarkdownTransformer() {},
      registerToolRenderer() {},
      sendMessage() {},
      appendEntry() {},
      getActiveTools() { return []; },
      getAllTools() { return []; },
      setActiveTools() {},
      getCommands() { return []; },
      events: {
        on() { return () => {}; },
        emit() {},
      },
    } as unknown as ExtensionAPI;

    const { runtime } = registerComs(pi, {
      comsDir: join(tempDir, "coms"),
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });

    const origStop = runtime.stop.bind(runtime);
    let releaseFirstStop!: () => void;
    let stopCalls = 0;
    (runtime as any).stop = async (...args: any[]) => {
      stopCalls++;
      if (stopCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstStop = resolve;
        });
      }
      return origStop(...args);
    };

    const fakeCtx = {
      cwd: tempDir,
      hasUI: false,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: { getSessionId: () => "sess-coms-race", getEntries: () => [] },
    };

    try {
      const shutdownHandler = (lifecycle.get("session_shutdown") ?? [])[0];
      const startHandler = (lifecycle.get("session_start") ?? [])[0];
      assert.ok(shutdownHandler);
      assert.ok(startHandler);

      // Start shutdown #1 (suspended on releaseFirstStop), then start session_start (awaits shutdown #1).
      const shutdown1 = shutdownHandler({}, fakeCtx);
      const startPromise = startHandler({ reason: "new" }, fakeCtx);
      // While session_start is suspended awaiting shutdown #1, a later shutdown #2 arrives.
      const shutdown2 = shutdownHandler({}, fakeCtx);

      releaseFirstStop();
      await Promise.all([shutdown1, shutdown2, startPromise]);

      assert.equal(dispatchWidgetShortcutInput("\x1bc", fakeCtx), false);
    } finally {
      await origStop();
    }
  });
});
