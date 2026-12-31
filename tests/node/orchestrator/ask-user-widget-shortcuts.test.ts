/**
 * #1656 — Widget visibility shortcuts (Alt+T, Alt+C, Alt+W) while ask_user is open.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  cycleWidgetMode,
  dispatchWidgetShortcutInput,
  getWidgetMode,
  registerWidgetShortcut,
  resetWidgetVisibilityState,
  setWidgetShortcutActive,
  toggleAllWidgets,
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
});
