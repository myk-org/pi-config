/**
 * Unit tests for #1473 PiDash SettingsPanel parity: scope isolation,
 * left category sidebar grouping, cross-category search, and Copy button.
 *
 * Run with: npx tsx --test tests/node/pidash/settings-panel.test.ts
 */

import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.ts";
import {
  buildSettingsCategories,
  filterSettingsKeys,
  getCopyableSettingValue,
} from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

describe("PiDash settings payload scope isolation (#1473)", () => {
  let projectDir: string;
  let globalDir: string;

  beforeEach(() => {
    projectDir = makeTempDir("pidash-1473-proj-");
    execFileSync("git", ["init", "-q", projectDir], { env: isolatedGitEnv() });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("pidash-1473-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("isolates global payload from project dangerous_command_allowlist overrides", () => {
    const tenPatterns = Array.from({ length: 10 }, (_, i) => `cmd-${i}`);
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ dangerous_command_allowlist: tenPatterns }),
      "utf8",
    );
    clearSettingsCache();

    const globalPayload = buildSettingsPayload(projectDir, "global");
    const allowlist = globalPayload.keys.find((k) => k.key === "dangerous_command_allowlist");
    assert.ok(allowlist);
    assert.equal(allowlist.stored, undefined);
    assert.deepEqual(allowlist.effective, []);
    assert.equal(allowlist.source, "D");

    const projectPayload = buildSettingsPayload(projectDir, "project");
    const projAllowlist = projectPayload.keys.find((k) => k.key === "dangerous_command_allowlist");
    assert.ok(projAllowlist);
    assert.equal((projAllowlist.stored as string[]).length, 10);
    assert.equal(projAllowlist.source, "P");
  });

  it("groups real schema keys into sidebar categories preserving tail Session category", () => {
    const payload = buildSettingsPayload(projectDir, "project");
    const categories = buildSettingsCategories(payload.keys);
    assert.ok(categories.length >= 17);
    assert.equal(categories[0].name, "Git");
    assert.equal(categories[categories.length - 1].name, "Session");
  });

  it("filters real schema keys across all categories when searching for coms_peer_sandbox", () => {
    const payload = buildSettingsPayload(projectDir, "project");
    const matches = filterSettingsKeys(payload.keys, "coms_peer_sandbox");
    const keys = matches.map((m) => m.key);
    assert.ok(keys.includes("coms_peer_sandbox"));
    assert.ok(keys.includes("coms_peer_sandbox_cpus"));
    assert.equal(matches.find((m) => m.key === "coms_peer_sandbox")?.group, "Coms");
    assert.equal(matches.find((m) => m.key === "coms_peer_sandbox")?.globalOnly, true);
  });

  it("filters real schema keys across all categories when searching for turn_snapshots", () => {
    const payload = buildSettingsPayload(projectDir, "project");
    const matches = filterSettingsKeys(payload.keys, "turn_snapshots");
    assert.equal(matches.length, 1);
    assert.equal(matches[0].key, "turn_snapshots");
    assert.equal(matches[0].group, "Session");
  });

  it("resolves copyable value from draft, stored, effective, then default", () => {
    writeFileSync(join(globalDir, "pi-config-settings.json"), JSON.stringify({ agent_provider: "google" }), "utf8");
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }), "utf8");
    clearSettingsCache();

    const payload = buildSettingsPayload(projectDir, "project");
    const dcoKey = payload.keys.find((k) => k.key === "dco")!;
    const provKey = payload.keys.find((k) => k.key === "agent_provider")!;
    const snapKey = payload.keys.find((k) => k.key === "turn_snapshots")!;

    assert.equal(getCopyableSettingValue(dcoKey, true, "false"), "false");
    assert.equal(getCopyableSettingValue(dcoKey, false), "true");
    assert.equal(getCopyableSettingValue(provKey, false), "google");
    assert.equal(getCopyableSettingValue(snapKey, false), "true");
  });
});

describe("PiDash SettingsPanel parity wiring (#1473)", () => {
  it("renders left category sidebar container in SettingsPanel.tsx", () => {
    const source = readFileSync(
      join(process.cwd(), "extensions/pidash/pidash-ui/src/components/SettingsPanel.tsx"),
      "utf8",
    );
    assert.match(source, /data-testid="settings-category-sidebar"/);
  });

  it("renders cross-category search input in SettingsPanel.tsx", () => {
    const source = readFileSync(
      join(process.cwd(), "extensions/pidash/pidash-ui/src/components/SettingsPanel.tsx"),
      "utf8",
    );
    assert.match(source, /aria-label="Search all settings"/);
  });

  it("renders value Copy button wired to copyTextInBrowser in SettingsPanel.tsx", () => {
    const source = readFileSync(
      join(process.cwd(), "extensions/pidash/pidash-ui/src/components/SettingsPanel.tsx"),
      "utf8",
    );
    assert.match(source, /aria-label=\{`Copy \$\{def\.key\} value`\}/);
    assert.match(source, /copyTextInBrowser/);
  });
});

describe("PiDash SettingsPanel global_only parity (#1491)", () => {
  let vite: ViteDevServer;
  let SettingsPanel: any;
  const mounted: Root[] = [];

  before(async () => {
    const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    for (const key of ["H", "A", "T"]) {
      Object.defineProperty(rootInternals, key, {
        configurable: true,
        get: () => pidashInternals[key],
        set: (value) => { pidashInternals[key] = value; },
      });
    }
    vite = await createServer({
      root: path.resolve("extensions/pidash/pidash-ui"),
      server: { middlewareMode: true },
      appType: "custom",
    });
    ({ SettingsPanel } = await vite.ssrLoadModule("/src/components/SettingsPanel.tsx"));
  });

  after(() => vite.close());

  afterEach(async () => {
    while (mounted.length) await act(async () => mounted.pop()!.unmount());
  });

  function samplePayload(scope: "project" | "global") {
    return {
      type: "settings-data",
      scope,
      settingsPath: scope === "project" ? "/repo/.pi/pi-config-settings.json" : "/home/.pi/pi-config-settings.json",
      keys: [
        {
          key: "sample_global_bool",
          type: "bool",
          default: false,
          effective: false,
          source: "D",
          description: "Sample global-only boolean setting",
          group: "Coms",
          globalOnly: true,
        },
        {
          key: "coms_peer_sandbox_memory",
          type: "string",
          default: "4g",
          effective: "4g",
          source: "D",
          description: "Memory limit for Podman peer containers",
          group: "Coms",
          globalOnly: true,
        },
      ],
    };
  }

  async function mountSettingsPanel() {
    const { container } = installReactDomShim();
    const sent: Array<{ command: string; extra?: Record<string, unknown> }> = [];
    let listener: ((ev: any) => void) | null = null;
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          cwd: "/repo",
          sendCmd: (command: string, extra?: Record<string, unknown>) => sent.push({ command, extra }),
          onMessage: (handler: (ev: any) => void) => {
            listener = handler;
            return () => { listener = null; };
          },
          notify: () => {},
        }),
      );
    });
    const emit = async (ev: any) => act(async () => { listener?.(ev); });
    await emit(samplePayload("project"));
    return { container, sent, emit };
  }

  it("marks global_only rows as blocked on the Project tab", async () => {
    const view = await mountSettingsPanel();
    const blockedRows = elements(view.container, "div").filter(
      (el) => el.getAttribute("data-global-only-blocked") === "true",
    );
    assert.equal(blockedRows.length, 2);
    assert.match(blockedRows[0].textContent, /global-only/);
  });

  it("shows inline warning when clicking a global_only bool control on the Project tab", async () => {
    const view = await mountSettingsPanel();
    const toggleBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "disabled");
    assert.ok(toggleBtn);

    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const warning = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "global-only-warning-sample_global_bool",
    );
    assert.ok(warning);
    assert.match(warning!.textContent, /Global-only setting — switch to Global scope to edit/);
    assert.equal(view.sent.filter((c) => c.command === "settings-set").length, 0);
  });

  it("shows inline warning when interacting with a global_only text input on the Project tab", async () => {
    const view = await mountSettingsPanel();
    const textInput = elements(view.container, "input").find(
      (el) => el.getAttribute("aria-disabled") === "true",
    );
    assert.ok(textInput);

    await act(async () => {
      textInput!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const warning = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "global-only-warning-coms_peer_sandbox_memory",
    );
    assert.ok(warning);
    assert.match(warning!.textContent, /Global-only setting — switch to Global scope to edit/);
  });

  it("switches to Global scope from the inline global_only warning link", async () => {
    const view = await mountSettingsPanel();
    const toggleBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "disabled");
    assert.ok(toggleBtn);
    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const switchBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Switch to Global");
    assert.ok(switchBtn);
    await act(async () => {
      switchBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    assert.equal(view.sent.at(-1)?.command, "settings-get");
    assert.equal(view.sent.at(-1)?.extra?.scope, "global");

    await view.emit(samplePayload("global"));
    const blockedRows = elements(view.container, "div").filter(
      (el) => el.getAttribute("data-global-only-blocked") === "true",
    );
    assert.equal(blockedRows.length, 0);
  });

  async function withPidashDebugLogs(fn: (logs: () => Array<{ name: string; level: string; msg: string }>) => Promise<void>) {
    const state = globalThis as Record<string, unknown>;
    const prevDebug = state.__PIDASH_DEBUG;
    const prevLogs = state.__pidashUiLogs;
    state.__PIDASH_DEBUG = true;
    state.__pidashUiLogs = [];
    try {
      await fn(() => (state.__pidashUiLogs as Array<{ name: string; level: string; msg: string }>) ?? []);
    } finally {
      if (prevDebug === undefined) delete state.__PIDASH_DEBUG;
      else state.__PIDASH_DEBUG = prevDebug;
      if (prevLogs === undefined) delete state.__pidashUiLogs;
      else state.__pidashUiLogs = prevLogs;
    }
  }

  it("logs debug event when clicking a blocked global_only bool control", async () => {
    await withPidashDebugLogs(async (getLogs) => {
      const view = await mountSettingsPanel();
      const toggleBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "disabled");
      assert.ok(toggleBtn);
      await act(async () => {
        toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.ok(
        getLogs().some(
          (e) =>
            e.name === "SettingsPanel" &&
            e.level === "debug" &&
            e.msg.includes("global_only bool blocked in project scope") &&
            e.msg.includes("sample_global_bool"),
        ),
      );
    });
  });

  it("logs debug event when clicking a blocked global_only input", async () => {
    await withPidashDebugLogs(async (getLogs) => {
      const view = await mountSettingsPanel();
      const textInput = elements(view.container, "input").find((el) => el.getAttribute("aria-disabled") === "true");
      assert.ok(textInput);
      await act(async () => {
        textInput!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.ok(
        getLogs().some(
          (e) =>
            e.name === "SettingsPanel" &&
            e.level === "debug" &&
            e.msg.includes("global_only input clicked in project scope") &&
            e.msg.includes("coms_peer_sandbox_memory"),
        ),
      );
    });
  });

  it("logs debug event when clicking a blocked global_only row container", async () => {
    await withPidashDebugLogs(async (getLogs) => {
      const view = await mountSettingsPanel();
      const blockedRow = elements(view.container, "div").find(
        (el) => el.getAttribute("data-global-only-blocked") === "true",
      );
      assert.ok(blockedRow);
      await act(async () => {
        blockedRow!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.ok(
        getLogs().some(
          (e) =>
            e.name === "SettingsPanel" &&
            e.level === "debug" &&
            e.msg.includes("global_only setting row clicked in project scope") &&
            e.msg.includes("sample_global_bool"),
        ),
      );
    });
  });

  it("logs debug event on blocked keydown in a global_only input", async () => {
    await withPidashDebugLogs(async (getLogs) => {
      const view = await mountSettingsPanel();
      const textInput = elements(view.container, "input").find((el) => el.getAttribute("aria-disabled") === "true");
      assert.ok(textInput);
      await act(async () => {
        textInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      });
      assert.ok(
        getLogs().some(
          (e) =>
            e.name === "SettingsPanel" &&
            e.level === "debug" &&
            e.msg.includes("global_only input keydown blocked in project scope") &&
            e.msg.includes("coms_peer_sandbox_memory"),
        ),
      );
    });
  });

  function terminalOnlyPayload(scope: "project" | "global") {
    return {
      type: "settings-data",
      scope,
      settingsPath: scope === "project" ? "/repo/.pi/pi-config-settings.json" : "/home/.pi/pi-config-settings.json",
      keys: [
        {
          key: "untrusted_tool_fencing",
          type: "bool",
          default: true,
          stored: true,
          effective: true,
          source: scope === "project" ? "P" : "G",
          description: "Wrap untrusted tool results in data fences",
          group: "Security",
          terminalOnly: true,
        },
        {
          key: "restricted_folders",
          type: "string_list",
          default: [],
          stored: ["/etc/secret"],
          effective: ["/etc/secret"],
          source: scope === "project" ? "P" : "G",
          description: "Restricted folders requiring terminal approval",
          group: "Security",
          terminalOnly: true,
        },
        {
          key: "dco",
          type: "bool",
          default: false,
          effective: false,
          source: "D",
          description: "Auto-inject --signoff flag",
          group: "Security",
        },
        {
          key: "advisor_model",
          type: "string",
          default: "",
          stored: "initial-model",
          effective: "initial-model",
          source: scope === "project" ? "P" : "G",
          description: "Advisor model override",
          group: "Security",
        },
      ],
    };
  }

  async function mountWithPayload(payload: any) {
    const { container } = installReactDomShim();
    const sent: Array<{ command: string; extra?: Record<string, unknown> }> = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    let listener: ((ev: any) => void) | null = null;
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          cwd: "/repo",
          sendCmd: (command: string, extra?: Record<string, unknown>) => sent.push({ command, extra }),
          onMessage: (handler: (ev: any) => void) => {
            listener = handler;
            return () => { listener = null; };
          },
          notify: (msg: string, level?: string) => notices.push({ msg, level }),
        }),
      );
    });
    const emit = async (ev: any) => act(async () => { listener?.(ev); });
    await emit(payload);
    return { container, sent, notices, emit };
  }

  it("marks terminalOnly rows as disabled in Project scope", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const terminalRows = elements(view.container, "div").filter(
      (el) => el.getAttribute("data-terminal-only") === "true",
    );
    assert.equal(terminalRows.length, 2);
    const badge = elements(view.container, "span").find(
      (el) => el.getAttribute("data-testid") === "terminal-only-badge-untrusted_tool_fencing",
    );
    assert.ok(badge);
    assert.equal(badge!.textContent.trim(), "terminal-only");
  });

  it("keeps terminalOnly rows disabled in Global scope", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const globalBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Global");
    assert.ok(globalBtn);
    await act(async () => {
      globalBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit(terminalOnlyPayload("global"));
    const terminalRows = elements(view.container, "div").filter(
      (el) => el.getAttribute("data-terminal-only") === "true",
    );
    assert.equal(terminalRows.length, 2);
  });

  it("disables terminalOnly bool toggle without sending settings-set", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const fencingRow = elements(view.container, "div").find(
      (el) => el.getAttribute("data-terminal-only") === "true" && el.textContent.includes("untrusted_tool_fencing"),
    );
    assert.ok(fencingRow);
    const toggleBtn = elements(fencingRow!, "button").find((b) => b.textContent.trim() === "enabled");
    assert.ok(toggleBtn);
    assert.equal(toggleBtn!.hasAttribute("disabled"), true);
    assert.equal(toggleBtn!.getAttribute("aria-disabled"), "true");

    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.filter((c) => c.command === "settings-set").length, 0);
    assert.equal(toggleBtn!.textContent.trim(), "enabled");
  });

  it("disables terminalOnly text input without sending settings-set", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const restrictedRow = elements(view.container, "div").find(
      (el) => el.getAttribute("data-terminal-only") === "true" && el.textContent.includes("restricted_folders"),
    );
    assert.ok(restrictedRow);
    const input = elements(restrictedRow!, "input")[0];
    assert.ok(input);
    assert.equal(input.hasAttribute("disabled"), true);
    assert.equal(input.getAttribute("aria-disabled"), "true");
    assert.equal(view.sent.filter((c) => c.command === "settings-set").length, 0);
  });

  it("hides clear action on stored terminalOnly rows", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const fencingRow = elements(view.container, "div").find(
      (el) => el.getAttribute("data-terminal-only") === "true" && el.textContent.includes("untrusted_tool_fencing"),
    );
    assert.ok(fencingRow);
    const clearBtn = elements(fencingRow!, "button").find((b) => b.textContent.trim() === "clear");
    assert.equal(clearBtn, undefined);
  });

  it("keeps Copy button enabled on terminalOnly rows", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy untrusted_tool_fencing value",
    );
    assert.ok(copyBtn);
    assert.equal(copyBtn!.hasAttribute("disabled"), false);
  });

  it("rolls back optimistic bool draft when settings-error rejects a save", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const dcoToggle = elements(view.container, "button").find((b) => b.textContent.trim() === "disabled");
    assert.ok(dcoToggle);

    await act(async () => {
      dcoToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(dcoToggle!.textContent.trim(), "enabled");
    assert.equal(view.sent.at(-1)?.command, "settings-set");

    await view.emit({
      type: "settings-error",
      scope: "project",
      key: "dco",
      error: "write refused",
    });

    assert.equal(dcoToggle!.textContent.trim(), "disabled");
    assert.ok(view.notices.some((n) => n.level === "error" && n.msg.includes("Failed to save dco")));
  });

  it("rolls back text input draft when settings-error rejects a save", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const modelInput = elements(view.container, "input").find(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-label") !== "Search all settings",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);
    assert.equal(modelInput!.value, "initial-model");

    await act(async () => {
      (modelInput as any).value = "rejected-model";
      const reactPropsKey = Object.keys(modelInput!).find((k) => k.startsWith("__reactProps$"));
      if (reactPropsKey && typeof (modelInput as any)[reactPropsKey]?.onChange === "function") {
        (modelInput as any)[reactPropsKey].onChange({ target: modelInput, currentTarget: modelInput });
      } else {
        modelInput!.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    assert.equal(modelInput!.value, "rejected-model");

    const saveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await view.emit({
      type: "settings-error",
      scope: "project",
      key: "advisor_model",
      error: "write refused",
    });

    assert.equal(modelInput!.value, "initial-model");
    assert.ok(view.notices.some((n) => n.level === "error" && n.msg.includes("Failed to save advisor_model")));
  });

  it("preserves newer unsaved text edits when an earlier pending save fails", async () => {
    const view = await mountWithPayload(terminalOnlyPayload("project"));
    const modelInput = elements(view.container, "input").find(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-label") !== "Search all settings",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);

    const setInput = async (val: string) => {
      await act(async () => {
        (modelInput as any).value = val;
        const reactPropsKey = Object.keys(modelInput!).find((k) => k.startsWith("__reactProps$"));
        if (reactPropsKey && typeof (modelInput as any)[reactPropsKey]?.onChange === "function") {
          (modelInput as any)[reactPropsKey].onChange({ target: modelInput, currentTarget: modelInput });
        } else {
          modelInput!.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });
    };

    await setInput("first-rejected");
    const saveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // User types a newer edit before the server error for the earlier save arrives.
    await setInput("newer-unsaved-edit");
    assert.equal(modelInput!.value, "newer-unsaved-edit");

    await view.emit({
      type: "settings-error",
      scope: "project",
      key: "advisor_model",
      error: "write refused",
    });

    assert.equal(modelInput!.value, "newer-unsaved-edit");
    assert.ok(view.notices.some((n) => n.level === "error" && n.msg.includes("Failed to save advisor_model")));
  });

  it("renders select dropdown options for enum settings", async () => {
    const view = await mountWithPayload({
      type: "settings-data",
      scope: "project",
      settingsPath: "/repo/.pi/pi-config-settings.json",
      keys: [
        {
          key: "enforce_agent_routing",
          type: "string",
          enum: ["off", "overrides", "all"],
          default: "overrides",
          effective: "overrides",
          source: "D",
          description: "Enforce specialist delegation for mapped CLI commands",
          group: "Enforcement",
        },
      ],
    });
    const select = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "enforce_agent_routing",
    ) as HTMLSelectElement | undefined;
    assert.ok(select);
    assert.deepEqual(
      Array.from(select!.options).map((o) => o.textContent.trim()),
      ["off", "overrides", "all"],
    );
  });

  it("sends settings-set when enum select changes", async () => {
    const view = await mountWithPayload({
      type: "settings-data",
      scope: "project",
      settingsPath: "/repo/.pi/pi-config-settings.json",
      keys: [
        {
          key: "enforce_agent_routing",
          type: "string",
          enum: ["off", "overrides", "all"],
          default: "overrides",
          effective: "overrides",
          source: "D",
          description: "Enforce specialist delegation for mapped CLI commands",
          group: "Enforcement",
        },
      ],
    });
    const select = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "enforce_agent_routing",
    ) as HTMLSelectElement | undefined;
    assert.ok(select);

    await act(async () => {
      (select as any).value = "all";
      const reactPropsKey = Object.keys(select!).find((k) => k.startsWith("__reactProps$"));
      if (reactPropsKey && typeof (select as any)[reactPropsKey]?.onChange === "function") {
        (select as any)[reactPropsKey].onChange({ target: select, currentTarget: select });
      }
    });

    const saveCmd = view.sent.find((c) => c.command === "settings-set");
    assert.ok(saveCmd);
    assert.deepEqual(saveCmd!.extra, { scope: "project", key: "enforce_agent_routing", value: "all" });
  });
});
