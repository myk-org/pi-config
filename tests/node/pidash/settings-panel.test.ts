/**
 * Unit tests for #1473 PiDash SettingsPanel parity: scope isolation,
 * left category sidebar grouping, cross-category search, and Copy button.
 *
 * Run with: npx tsx --test tests/node/pidash/settings-panel.test.ts
 */

import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.ts";
import { testApplySetting as applySetting } from "../helpers/settings-auth.js";
import {
  buildSettingsCategories,
  filterSettingsKeys,
  getCopyableSettingValue,
  resolveSettingsPickerOptions,
} from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

describe("PiDash settings payload scope isolation (#1473)", () => {
  let projectDir: string;
  let globalDir: string;
  let savedDesktopNotificationsEnv: string | undefined;

  beforeEach(() => {
    savedDesktopNotificationsEnv = process.env.PI_DESKTOP_NOTIFICATIONS;
    delete process.env.PI_DESKTOP_NOTIFICATIONS;
    projectDir = makeTempDir("pidash-1473-proj-");
    execFileSync("git", ["init", "-q", projectDir], { env: isolatedGitEnv() });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("pidash-1473-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    if (savedDesktopNotificationsEnv === undefined) delete process.env.PI_DESKTOP_NOTIFICATIONS;
    else process.env.PI_DESKTOP_NOTIFICATIONS = savedDesktopNotificationsEnv;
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

  it("groups remote machine schema keys into Remote Machines while keeping hub port/bind in Dashboard", () => {
    const payload = buildSettingsPayload(projectDir, "project");
    const categories = buildSettingsCategories(payload.keys);
    const remoteCat = categories.find((c) => c.name === "Remote Machines");
    assert.ok(remoteCat, "Remote Machines category should exist");
    assert.deepEqual(
      remoteCat.keys.map((k) => k.key),
      [
        "remote_machines_enabled",
        "remote_machines",
        "remote_peer_hub_lease_seconds",
        "pi_ws_hub_token",
        "pi_ws_remote_url",
        "pi_ws_remote_token",
      ],
    );
    const dashboardCat = categories.find((c) => c.name === "Dashboard");
    assert.ok(dashboardCat, "Dashboard category should exist");
    const dashboardKeys = dashboardCat.keys.map((k) => k.key);
    assert.ok(dashboardKeys.includes("pi_ws_port"));
    assert.ok(dashboardKeys.includes("pi_ws_bind"));
  });

  it("filters real schema keys across all categories", () => {
    const payload = buildSettingsPayload(projectDir, "project");
    const sandboxMatches = filterSettingsKeys(payload.keys, "coms_peer_sandbox");
    const keys = sandboxMatches.map((m) => m.key);
    assert.ok(keys.includes("coms_peer_sandbox"));
    assert.ok(keys.includes("coms_peer_sandbox_cpus"));
    assert.equal(sandboxMatches.find((m) => m.key === "coms_peer_sandbox")?.group, "Coms");
    assert.equal(sandboxMatches.find((m) => m.key === "coms_peer_sandbox")?.globalOnly, true);

    const snapMatches = filterSettingsKeys(payload.keys, "turn_snapshots");
    assert.equal(snapMatches.length, 1);
    assert.equal(snapMatches[0].group, "Session");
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

  it("unions global + untracked project outside_cwd_allowlist in project payload while global scope stays isolated (#1866)", () => {
    writeFileSync(
      join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ outside_cwd_allowlist: ["/srv/global-a"] }),
      "utf8",
    );
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ outside_cwd_allowlist: ["/srv/project-x"] }),
      "utf8",
    );
    clearSettingsCache();

    const projPayload = buildSettingsPayload(projectDir, "project");
    const projKey = projPayload.keys.find((k) => k.key === "outside_cwd_allowlist")!;
    assert.equal(projKey.source, "P+G");
    assert.deepEqual(projKey.effective, ["/srv/global-a", "/srv/project-x"]);
    assert.deepEqual(projKey.stored, ["/srv/project-x"], "stored stays strictly scoped to the project file");

    const globalPayload = buildSettingsPayload(projectDir, "global");
    const globKey = globalPayload.keys.find((k) => k.key === "outside_cwd_allowlist")!;
    assert.equal(globKey.source, "G");
    assert.deepEqual(globKey.effective, ["/srv/global-a"]);
    assert.deepEqual(globKey.stored, ["/srv/global-a"]);
  });

  it("surfaces desktop_notifications in UI category with default true (#1731)", () => {
    const initialGlobal = buildSettingsPayload(projectDir, "global");
    const initialKey = initialGlobal.keys.find((k) => k.key === "desktop_notifications");
    assert.ok(initialKey);
    assert.equal(initialKey.group, "UI");
    assert.equal(initialKey.type, "bool");
    assert.equal(initialKey.default, true);
    assert.equal(initialKey.globalOnly, undefined);
    assert.equal("terminalOnly" in initialKey, false);
    assert.equal(initialKey.effective, true);
    assert.equal(initialKey.source, "D");
  });

  it("inherits global desktop_notifications false into project scope (#1731)", () => {
    assert.equal(applySetting(projectDir, "global", "desktop_notifications", false).ok, true);
    const afterGlobalOff = buildSettingsPayload(projectDir, "project").keys.find(
      (k) => k.key === "desktop_notifications",
    )!;
    assert.equal(afterGlobalOff.effective, false);
    assert.equal(afterGlobalOff.source, "G");
  });

  it("isolates project desktop_notifications override from global scope (#1731)", () => {
    assert.equal(applySetting(projectDir, "global", "desktop_notifications", false).ok, true);
    assert.equal(applySetting(projectDir, "project", "desktop_notifications", true).ok, true);

    const projOverride = buildSettingsPayload(projectDir, "project").keys.find(
      (k) => k.key === "desktop_notifications",
    )!;
    assert.equal(projOverride.stored, true);
    assert.equal(projOverride.effective, true);
    assert.equal(projOverride.source, "P");

    const globalIsolated = buildSettingsPayload(projectDir, "global").keys.find(
      (k) => k.key === "desktop_notifications",
    )!;
    assert.equal(globalIsolated.stored, false);
    assert.equal(globalIsolated.effective, false);
    assert.equal(globalIsolated.source, "G");
  });

  it("includes normalized deduplicated model metadata in buildSettingsPayload (#2060)", () => {
    const payload = buildSettingsPayload(projectDir, "project", [
      { provider: " openai ", id: " gpt-4o-mini ", name: " GPT-4o Mini " },
      { provider: "anthropic", id: "claude-haiku-4-5", name: "  " },
      { provider: " openai", id: "gpt-4o-mini", name: "Duplicate" },
      { provider: "", id: "missing-provider" },
      { provider: "google", id: "   " },
      { provider: "anthropic", id: "claude-sonnet-4-5" },
    ]);

    assert.deepEqual(payload.availableProviders, ["anthropic", "openai"]);
    assert.deepEqual(payload.availableModels, [
      { id: "gpt-4o-mini", provider: "openai", name: "GPT-4o Mini" },
      { id: "claude-haiku-4-5", provider: "anthropic" },
      { id: "claude-sonnet-4-5", provider: "anthropic" },
    ]);
  });

  it("atomically clears decision_model_id when decision_model_provider changes (#2060)", () => {
    writeFileSync(
      join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-2.5-flash" }),
      "utf8",
    );
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ decision_model_provider: "anthropic", decision_model_id: "claude-haiku-4-5" }),
      "utf8",
    );
    clearSettingsCache();

    const res = applySetting(projectDir, "project", "decision_model_provider", "openai");
    assert.equal(res.ok, true);
    assert.equal(res.clearedPairedKey, "decision_model_id");

    const projPayload = buildSettingsPayload(projectDir, "project");
    assert.equal(projPayload.keys.find((k) => k.key === "decision_model_provider")?.stored, "openai");
    assert.equal(projPayload.keys.find((k) => k.key === "decision_model_id")?.stored, "");

    const globalPayload = buildSettingsPayload(projectDir, "global");
    assert.equal(globalPayload.keys.find((k) => k.key === "decision_model_id")?.stored, "gemini-2.5-flash");
  });

  it("preserves decision_model_id when saving unchanged trimmed decision_model_provider (#2060)", () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ decision_model_provider: "anthropic", decision_model_id: "claude-haiku-4-5" }),
      "utf8",
    );
    clearSettingsCache();

    const res = applySetting(projectDir, "project", "decision_model_provider", "  anthropic  ");
    assert.equal(res.ok, true);
    assert.equal(res.clearedPairedKey, undefined);

    const projPayload = buildSettingsPayload(projectDir, "project");
    assert.equal(projPayload.keys.find((k) => k.key === "decision_model_id")?.stored, "claude-haiku-4-5");
  });

  it("removes project decision_model_id when clearing decision_model_provider (#2060)", () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ decision_model_provider: "anthropic", decision_model_id: "claude-haiku-4-5" }),
      "utf8",
    );
    clearSettingsCache();

    const res = applySetting(projectDir, "project", "decision_model_provider", null);
    assert.equal(res.ok, true);
    assert.equal(res.clearedPairedKey, "decision_model_id");

    const projPayload = buildSettingsPayload(projectDir, "project");
    assert.equal(projPayload.keys.find((k) => k.key === "decision_model_provider")?.stored, undefined);
    assert.equal(projPayload.keys.find((k) => k.key === "decision_model_id")?.stored, undefined);
  });
});

describe("resolveSettingsPickerOptions (#2060)", () => {
  const sampleModels = [
    { provider: "openai", id: "gpt-4o-mini" },
    { provider: "anthropic", id: "claude-sonnet-4-5" },
    { provider: "anthropic", id: "claude-haiku-4-5" },
  ];

  function makeDecisionKeys(providerStored?: unknown) {
    return [
      {
        key: "decision_model_provider",
        type: "string",
        default: "",
        stored: providerStored,
        effective: providerStored ?? "",
        description: "Decision model provider",
        group: "Memory",
      },
      {
        key: "decision_model_id",
        type: "string",
        default: "",
        stored: undefined,
        effective: "",
        description: "Decision model ID",
        group: "Memory",
      },
    ];
  }

  it("returns sorted provider options with leading default entry for decision_model_provider", () => {
    const options = resolveSettingsPickerOptions("decision_model_provider", "", {
      scope: "project",
      keys: makeDecisionKeys(),
      draft: {},
      availableProviders: ["openai", "anthropic", "openai"],
      availableModels: sampleModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "anthropic", label: "anthropic" },
      { value: "openai", label: "openai" },
    ]);
  });

  it("preserves unknown configured provider value for decision_model_provider", () => {
    const options = resolveSettingsPickerOptions("decision_model_provider", "custom-corp", {
      scope: "project",
      keys: makeDecisionKeys("custom-corp"),
      draft: {},
      availableProviders: ["anthropic", "openai"],
      availableModels: sampleModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "anthropic", label: "anthropic" },
      { value: "openai", label: "openai" },
      { value: "custom-corp", label: "custom-corp (configured)" },
    ]);
  });

  it("filters decision_model_id options by active decision_model_provider", () => {
    const options = resolveSettingsPickerOptions("decision_model_id", "claude-haiku-4-5", {
      scope: "project",
      keys: makeDecisionKeys("anthropic"),
      draft: {},
      availableProviders: ["anthropic", "openai"],
      availableModels: sampleModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "claude-haiku-4-5", label: "claude-haiku-4-5" },
      { value: "claude-sonnet-4-5", label: "claude-sonnet-4-5" },
    ]);
  });

  it("falls back to provider-suffixed decision_model_id options when provider is unset or unmatched", () => {
    for (const activeProvider of ["", "unmatched-provider"]) {
      const options = resolveSettingsPickerOptions("decision_model_id", "", {
        scope: "project",
        keys: makeDecisionKeys(activeProvider || undefined),
        draft: {},
        availableProviders: ["anthropic", "openai"],
        availableModels: sampleModels,
      });
      assert.deepEqual(
        options,
        [
          { value: "", label: "(default)" },
          { value: "claude-haiku-4-5", label: "claude-haiku-4-5 (anthropic)" },
          { value: "claude-sonnet-4-5", label: "claude-sonnet-4-5 (anthropic)" },
          { value: "gpt-4o-mini", label: "gpt-4o-mini (openai)" },
        ],
        `unexpected fallback options for provider=${JSON.stringify(activeProvider)}`,
      );
    }
  });

  it("formats advisor_model options as provider/model-id with inherit session default", () => {
    const options = resolveSettingsPickerOptions("advisor_model", "", {
      scope: "project",
      keys: [],
      draft: {},
      availableModels: sampleModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(inherit session model)" },
      { value: "anthropic/claude-haiku-4-5", label: "anthropic/claude-haiku-4-5" },
      { value: "anthropic/claude-sonnet-4-5", label: "anthropic/claude-sonnet-4-5" },
      { value: "openai/gpt-4o-mini", label: "openai/gpt-4o-mini" },
    ]);
  });

  it("returns null for provider or model picker keys when no metadata is available", () => {
    for (const key of ["decision_model_provider", "decision_model_id", "advisor_model"]) {
      assert.equal(
        resolveSettingsPickerOptions(key, "", {
          scope: "project",
          keys: makeDecisionKeys(),
          draft: {},
        }),
        null,
        `expected null for ${key} with undefined metadata`,
      );
      assert.equal(
        resolveSettingsPickerOptions(key, "", {
          scope: "project",
          keys: makeDecisionKeys(),
          draft: {},
          availableProviders: [],
          availableModels: [],
        }),
        null,
        `expected null for ${key} with empty metadata`,
      );
    }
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

  function securitySettingsPayload(scope: "project" | "global") {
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
        },
        {
          key: "outside_cwd_access",
          type: "string",
          enum: ["allow", "ask", "deny"],
          default: "allow",
          stored: "ask",
          effective: "ask",
          source: scope === "project" ? "P" : "G",
          description: "Control access to paths outside cwd",
          group: "Security",
        },
        {
          key: "restricted_folders",
          type: "string_list",
          default: [],
          stored: ["/etc/secret"],
          effective: ["/etc/secret"],
          source: scope === "project" ? "P" : "G",
          description: "Restricted folders requiring approval",
          group: "Security",
        },
        {
          key: "tool_permissions",
          type: "tool_permissions",
          default: {},
          stored: { "mcp__*": "ask" },
          effective: { "mcp__*": "ask" },
          source: scope === "project" ? "P" : "G",
          description: "Declarative tool permission rules",
          group: "Security",
        },
        {
          key: "agent_overrides",
          type: "agent_overrides",
          default: {},
          stored: { worker: { model: "gemini-2.5-pro" } },
          effective: { worker: { model: "gemini-2.5-pro" } },
          source: scope === "project" ? "P" : "G",
          description: "Per-agent provider/model/thinking overrides",
          group: "Security",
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

  async function mountWithPayload(payload: any, extraProps: Record<string, unknown> = {}) {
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
          ...extraProps,
        }),
      );
    });
    const emit = async (ev: any) => act(async () => { listener?.(ev); });
    await emit(payload);
    return { container, sent, notices, emit };
  }

  function triggerReactChange(el: HTMLElement, val: string) {
    (el as any).value = val;
    const reactPropsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    if (reactPropsKey && typeof (el as any)[reactPropsKey]?.onChange === "function") {
      (el as any)[reactPropsKey].onChange({ target: el, currentTarget: el });
    } else {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  it("toggles untrusted_tool_fencing bool in Project scope (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    assert.equal(view.container.textContent.includes("terminal-only"), false);

    const toggleBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "enabled");
    assert.ok(toggleBtn && !toggleBtn.hasAttribute("disabled"));
    await act(async () => { toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "project", key: "untrusted_tool_fencing", value: false },
    });
  });

  it("keeps Copy button enabled for security settings (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy untrusted_tool_fencing value",
    );
    assert.ok(copyBtn && !copyBtn.hasAttribute("disabled"));
  });

  it("updates outside_cwd_access enum in Project scope (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const enumSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "outside_cwd_access",
    ) as HTMLSelectElement | undefined;
    assert.ok(enumSelect && !enumSelect.hasAttribute("disabled"));
    await act(async () => { triggerReactChange(enumSelect!, "deny"); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "project", key: "outside_cwd_access", value: "deny" },
    });
  });

  it("saves restricted_folders string_list in Project scope (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const rfInput = elements(view.container, "input").find(
      (el) => el.getAttribute("aria-label") === "restricted_folders",
    ) as HTMLInputElement | undefined;
    assert.ok(rfInput && !rfInput.hasAttribute("disabled"));
    await act(async () => { triggerReactChange(rfInput!, "/etc/secret, secrets/prod"); });
    const rfSaveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(rfSaveBtn);
    await act(async () => { rfSaveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "project", key: "restricted_folders", value: ["/etc/secret", "secrets/prod"] },
    });
  });

  it("rejects invalid tool_permissions JSON client-side (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const tpTextarea = elements(view.container, "textarea").find(
      (el) => el.getAttribute("aria-label") === "tool_permissions",
    ) as HTMLTextAreaElement | undefined;
    assert.ok(tpTextarea && !tpTextarea.hasAttribute("disabled"));
    const sentBeforeInvalid = view.sent.length;
    await act(async () => { triggerReactChange(tpTextarea!, '{"mcp__*":"bogus"}'); });
    const tpSaveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(tpSaveBtn);
    await act(async () => { tpSaveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(view.sent.length, sentBeforeInvalid, "invalid tool_permissions must be rejected client-side");
    assert.match(view.container.textContent, /must be "allow", "ask", "deny"/);
  });

  it("saves valid tool_permissions JSON object (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const tpTextarea = elements(view.container, "textarea").find(
      (el) => el.getAttribute("aria-label") === "tool_permissions",
    ) as HTMLTextAreaElement | undefined;
    assert.ok(tpTextarea);
    await act(async () => {
      triggerReactChange(tpTextarea!, '{"fetch_content":{"*":"ask","github.com":"ALLOW"}}');
    });
    const tpSaveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(tpSaveBtn);
    await act(async () => { tpSaveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: {
        scope: "project",
        key: "tool_permissions",
        value: { fetch_content: { "*": "ask", "github.com": "allow" } },
      },
    });
  });

  it("saves agent_overrides JSON object (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const aoTextarea = elements(view.container, "textarea").find(
      (el) => el.getAttribute("aria-label") === "agent_overrides",
    ) as HTMLTextAreaElement | undefined;
    assert.ok(aoTextarea && !aoTextarea.hasAttribute("disabled"));
    await act(async () => { triggerReactChange(aoTextarea!, '{"worker":{"thinking":"high"}}'); });
    const aoSaveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(aoSaveBtn);
    await act(async () => { aoSaveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "project", key: "agent_overrides", value: { worker: { thinking: "high" } } },
    });
  });

  it("clears stored security settings from Project scope (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const clearBtns = elements(view.container, "button").filter((b) => b.textContent.trim() === "clear");
    assert.ok(clearBtns.length >= 5, `expected clear buttons for stored keys, got ${clearBtns.length}`);
    await act(async () => { clearBtns[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "project", key: "untrusted_tool_fencing" },
    });
  });

  it("allows editing security settings in Global scope (#1854)", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const globalBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Global");
    await act(async () => { globalBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await view.emit(securitySettingsPayload("global"));
    const globalToggle = elements(view.container, "button").find((b) => b.textContent.trim() === "enabled");
    assert.ok(globalToggle && !globalToggle.hasAttribute("disabled"));
    await act(async () => { globalToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(view.sent.at(-1), {
      command: "settings-set",
      extra: { scope: "global", key: "untrusted_tool_fencing", value: false },
    });
  });

  it("rolls back optimistic bool draft when settings-error rejects a save", async () => {
    const view = await mountWithPayload(securitySettingsPayload("project"));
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
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const modelInput = elements(view.container, "input").find(
      (el) => el.getAttribute("aria-label") === "advisor_model",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);
    assert.equal(modelInput!.value, "initial-model");

    await act(async () => { triggerReactChange(modelInput!, "rejected-model"); });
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
    const view = await mountWithPayload(securitySettingsPayload("project"));
    const modelInput = elements(view.container, "input").find(
      (el) => el.getAttribute("aria-label") === "advisor_model",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);

    const setInput = async (val: string) => {
      await act(async () => { triggerReactChange(modelInput!, val); });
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

  it("renders enum select options and sends settings-set on change", async () => {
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

  it("preserves unsaved global draft when another tab triggers a read-only global settings-data reply", async () => {
    const globalPayload = (effective = "initial-model") => ({
      type: "settings-data",
      scope: "global",
      keys: [
        {
          key: "advisor_model",
          type: "string",
          default: "",
          stored: effective,
          effective,
          source: "G",
          description: "Background advisor model",
          group: "Review",
        },
      ],
    });

    const view = await mountWithPayload(securitySettingsPayload("project"));
    const globalBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Global");
    assert.ok(globalBtn);
    await act(async () => {
      globalBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit(globalPayload("initial-model"));

    const modelInput = elements(view.container, "input").find(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-label") !== "Search all settings",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);
    await act(async () => {
      (modelInput as any).value = "unsaved-global-draft";
      const reactPropsKey = Object.keys(modelInput!).find((k) => k.startsWith("__reactProps$"));
      (modelInput as any)[reactPropsKey!].onChange({ target: modelInput, currentTarget: modelInput });
    });
    assert.equal(modelInput!.value, "unsaved-global-draft");

    // Another tab triggers a read-only global settings-get reply (no sourceCwd, no settingsPath).
    await view.emit(globalPayload("initial-model"));
    assert.equal(modelInput!.value, "unsaved-global-draft");
  });

  it("preserves unsaved draft and does not settle a pending save when an ancestor refresh reply arrives", async () => {
    const projectPayload = (effective = "initial-model", extra: Record<string, unknown> = {}) => ({
      type: "settings-data",
      scope: "project",
      settingsPath: "/parent/nested/.pi/pi-config-settings.json",
      settingsRoot: "/parent/nested",
      settingsChain: ["/parent/nested", "/parent"],
      keys: [
        {
          key: "advisor_model",
          type: "string",
          default: "",
          stored: effective,
          effective,
          source: "P",
          description: "Background advisor model",
          group: "Review",
        },
      ],
      ...extra,
    });

    const view = await mountWithPayload(projectPayload("initial-model"));
    const modelInput = elements(view.container, "input").find(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-label") !== "Search all settings",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput);

    await act(async () => {
      (modelInput as any).value = "pending-draft-model";
      const reactPropsKey = Object.keys(modelInput!).find((k) => k.startsWith("__reactProps$"));
      (modelInput as any)[reactPropsKey!].onChange({ target: modelInput, currentTarget: modelInput });
    });
    const saveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // An ancestor-triggered refresh arrives while this tab's save is still pending.
    await view.emit(projectPayload("ancestor-model", { refreshReason: "ancestor" }));
    assert.equal(modelInput!.value, "pending-draft-model");
    assert.equal(
      view.notices.some((n) => n.msg.includes("Saved advisor_model")),
      false,
      "ancestor refresh must not falsely confirm a pending save",
    );

    // When the real save broadcast arrives afterward, the still-pending save settles cleanly.
    await view.emit(projectPayload("pending-draft-model", { sourceCwd: "/parent/nested" }));
    assert.equal(
      view.notices.some((n) => n.msg.includes("Saved advisor_model")),
      true,
      "pending save must remain armed across ancestor refresh and settle on real write reply",
    );
  });

  it("renders the P+G badge and effective-union summary in project scope only (#1866)", async () => {
    const unionPayload = (scope: "project" | "global") => ({
      type: "settings-data",
      scope,
      settingsPath: scope === "project" ? "/repo/.pi/pi-config-settings.json" : "/home/.pi/pi-config-settings.json",
      keys: [
        {
          key: "outside_cwd_allowlist",
          type: "string_list",
          default: [],
          stored: scope === "project" ? ["/srv/project-x"] : ["/srv/global-a"],
          effective: scope === "project" ? ["/srv/global-a", "/srv/project-x"] : ["/srv/global-a"],
          source: scope === "project" ? "P+G" : "G",
          description: "Explicit external paths allowed outside cwd",
          group: "Enforcement",
        },
      ],
    });

    const view = await mountWithPayload(unionPayload("project"));
    const badge = elements(view.container, "span").find((el) => el.textContent?.trim() === "P+G");
    assert.ok(badge, "P+G source badge must render");
    assert.equal(badge!.getAttribute("title"), "Unioned project + global setting");
    const summary = elements(view.container, "span").find(
      (el) => el.getAttribute("data-testid") === "effective-union-outside_cwd_allowlist",
    );
    assert.ok(summary, "effective-union summary must render for P+G rows");
    assert.match(summary!.textContent!, /effective \(2\)/);
    assert.match(summary!.textContent!, /\/srv\/global-a, \/srv\/project-x/);

    const globalBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Global");
    assert.ok(globalBtn);
    await act(async () => {
      globalBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit(unionPayload("global"));
    assert.equal(
      elements(view.container, "span").some((el) => el.textContent?.trim() === "P+G"),
      false,
      "global scope must not render the P+G badge",
    );
    assert.equal(
      elements(view.container, "span").some(
        (el) => el.getAttribute("data-testid") === "effective-union-outside_cwd_allowlist",
      ),
      false,
      "global scope must not render the effective-union summary",
    );
  });

  it("requests an ancestor-tagged refresh when an enclosing ancestor settingsRoot broadcast arrives", async () => {
    const view = await mountWithPayload({
      type: "settings-data",
      scope: "project",
      settingsPath: "/parent/nested/.pi/pi-config-settings.json",
      settingsRoot: "/parent/nested",
      settingsChain: ["/parent/nested", "/parent"],
      keys: [
        {
          key: "dco",
          type: "boolean",
          default: false,
          effective: false,
          source: "D",
          description: "DCO signoff",
          group: "Git",
        },
      ],
    });
    const sentBefore = view.sent.length;

    await view.emit({
      type: "settings-data",
      scope: "project",
      sourceCwd: "/symlink-to-parent",
      settingsPath: "/symlink-to-parent/.pi/pi-config-settings.json",
      settingsRoot: "/parent",
      settingsChain: ["/parent"],
      keys: [],
    });

    assert.equal(view.sent.length, sentBefore + 1);
    assert.equal(view.sent.at(-1)?.command, "settings-get");
    assert.deepEqual(view.sent.at(-1)?.extra, { scope: "project", refreshReason: "ancestor" });
  });

  it("renders remote_machines as a concise summary with Copy button and panel action (never raw input or [object Object])", async () => {
    let openedMachines = 0;
    const view = await mountWithPayload(
      {
        type: "settings-data",
        scope: "project",
        keys: [
          {
            key: "remote_machines",
            type: "remote_machines",
            default: [],
            stored: undefined,
            effective: [
              { alias: "gpu-box", host: "100.64.0.12", port: 22, user: "dev", backend: "podman" },
              { alias: "arm-node", host: "100.64.0.13", port: 22, user: "dev", backend: "podman" },
            ],
            source: "G",
            globalOnly: true,
            description: "Remote machine pool",
            group: "Coms",
          },
        ],
      },
      { onOpenRemoteMachines: () => { openedMachines++; } },
    );
    const summaryEl = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "remote-machines-setting-remote_machines",
    );
    assert.ok(summaryEl, "remote_machines summary card must render");
    assert.match(summaryEl!.textContent, /2 configured: gpu-box, arm-node/);
    assert.match(summaryEl!.textContent, /\/coms-machines/);
    const openBtn = elements(summaryEl!, "button").find(
      (el) => el.getAttribute("data-testid") === "settings-open-remote-machines-btn",
    );
    assert.ok(openBtn, "1-click Remote Machines panel button must render");
    await act(async () => {
      openBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(openedMachines, 1);
    assert.doesNotMatch(view.container.textContent ?? "", /\[object Object\]/);
    assert.equal(
      elements(view.container, "input").some((el) => el.getAttribute("aria-label") === "remote_machines"),
      false,
      "remote_machines must not render a raw <input>",
    );
    assert.ok(
      elements(view.container, "button").some((el) => el.getAttribute("aria-label") === "Copy remote_machines value"),
      "Copy button must remain visible for remote_machines",
    );
  });

  it("auto-imports remote Rex machines on open when remote_machines_enabled is true and refreshes Settings (#2007)", async () => {
    const rawSent: any[] = [];
    const view = await mountWithPayload(
      {
        type: "settings-data",
        scope: "project",
        keys: [
          {
            key: "remote_machines_enabled",
            type: "bool",
            default: false,
            effective: true,
            source: "G",
            globalOnly: true,
            description: "Enable remote machines",
            group: "Remote Machines",
          },
        ],
      },
      { sendRaw: (data: object) => rawSent.push(data) },
    );

    assert.equal(rawSent.length, 1);
    assert.equal(rawSent[0].type, "machines-action");
    assert.equal(rawSent[0].action, "import_rex");
    assert.deepEqual(rawSent[0].params, { auto: true });

    const sentBefore = view.sent.length;
    await view.emit({
      type: "machines-action-result",
      requestId: rawSent[0].requestId,
      action: "import_rex",
      ok: true,
      data: {
        ok: true,
        imported: [{ alias: "studio", host: "10.0.0.5", port: 22, user: "alice", enabled: false }],
        skipped: [],
      },
    });

    assert.equal(view.sent.length, sentBefore + 1);
    assert.deepEqual(view.sent.at(-1), { command: "settings-get", extra: { scope: "project" } });
    assert.ok(view.notices.some((n) => /Imported 1 remote Rex machine \(disabled\)/.test(n.msg)));
  });

  it("skips Rex auto-import on open when remote_machines_enabled is false (#2007)", async () => {
    const rawSent: any[] = [];
    await mountWithPayload(
      {
        type: "settings-data",
        scope: "project",
        keys: [
          {
            key: "remote_machines_enabled",
            type: "bool",
            default: false,
            effective: false,
            source: "D",
            globalOnly: true,
            description: "Enable remote machines",
            group: "Remote Machines",
          },
        ],
      },
      { sendRaw: (data: object) => rawSent.push(data) },
    );

    assert.equal(rawSent.length, 0);
  });

  function decisionModelSettingsPayload(opts: {
    provider?: string;
    modelId?: string;
    includeMetadata?: boolean;
    availableProviders?: string[];
    availableModels?: Array<{ id: string; provider: string }>;
    extra?: Record<string, unknown>;
  } = {}) {
    const provider = opts.provider ?? "anthropic";
    const modelId = opts.modelId ?? "claude-haiku-4-5";
    const includeMetadata = opts.includeMetadata ?? true;
    return {
      type: "settings-data",
      scope: "project",
      settingsPath: "/repo/.pi/pi-config-settings.json",
      ...(includeMetadata
        ? {
            availableProviders: opts.availableProviders ?? ["anthropic", "openai"],
            availableModels: opts.availableModels ?? [
              { id: "claude-haiku-4-5", provider: "anthropic" },
              { id: "claude-sonnet-4-5", provider: "anthropic" },
              { id: "gpt-4o-mini", provider: "openai" },
            ],
          }
        : {}),
      keys: [
        {
          key: "decision_model_provider",
          type: "string",
          default: "",
          stored: provider,
          effective: provider,
          source: "P",
          description: "Provider for memory decision model",
          group: "Memory",
        },
        {
          key: "decision_model_id",
          type: "string",
          default: "",
          stored: modelId,
          effective: modelId,
          source: "P",
          description: "Model ID for memory decision model",
          group: "Memory",
        },
      ],
      ...(opts.extra ?? {}),
    };
  }

  function reactSelectValue(select: HTMLSelectElement): string | undefined {
    const reactPropsKey = Object.keys(select).find((k) => k.startsWith("__reactProps$"));
    return reactPropsKey ? (select as any)[reactPropsKey]?.value : undefined;
  }

  it("renders provider-filtered select dropdowns when availableModels are present (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement | undefined;
    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement | undefined;

    assert.ok(providerSelect, "decision_model_provider should render a <select>");
    assert.ok(modelSelect, "decision_model_id should render a <select>");
    assert.deepEqual(
      Array.from(providerSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "anthropic", "openai"],
    );
    assert.deepEqual(
      Array.from(modelSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "claude-haiku-4-5", "claude-sonnet-4-5"],
    );
  });

  it("falls back to text inputs when availableModels are absent or empty (#2060)", async () => {
    const cases = [
      { label: "absent", payload: decisionModelSettingsPayload({ includeMetadata: false }) },
      {
        label: "empty",
        payload: decisionModelSettingsPayload({ availableProviders: [], availableModels: [] }),
      },
    ];

    for (const { label, payload } of cases) {
      const view = await mountWithPayload(payload);
      assert.equal(
        elements(view.container, "select").some((el) => el.getAttribute("aria-label") === "decision_model_provider"),
        false,
        `${label}: decision_model_provider must not render <select>`,
      );
      assert.equal(
        elements(view.container, "select").some((el) => el.getAttribute("aria-label") === "decision_model_id"),
        false,
        `${label}: decision_model_id must not render <select>`,
      );
      assert.ok(
        elements(view.container, "input").some((el) => el.getAttribute("aria-label") === "decision_model_provider"),
        `${label}: decision_model_provider must render <input>`,
      );
      assert.ok(
        elements(view.container, "input").some((el) => el.getAttribute("aria-label") === "decision_model_id"),
        `${label}: decision_model_id must render <input>`,
      );
    }
  });

  it("optimistically clears decision_model_id when selecting a new provider (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    assert.ok(providerSelect);

    await act(async () => {
      triggerReactChange(providerSelect, "openai");
    });

    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.ok(modelSelect);
    assert.equal(reactSelectValue(modelSelect), "");
    assert.deepEqual(
      Array.from(modelSelect.options).map((o) => o.textContent.trim()),
      ["(default)", "gpt-4o-mini"],
    );
  });

  it("sends settings-set when selecting a new decision_model_provider (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    assert.ok(providerSelect);

    await act(async () => {
      triggerReactChange(providerSelect, "openai");
    });

    const saveCmd = view.sent.find((c) => c.command === "settings-set");
    assert.ok(saveCmd);
    assert.deepEqual(saveCmd!.extra, {
      scope: "project",
      key: "decision_model_provider",
      value: "openai",
    });
  });

  it("rolls back cleared decision_model_id draft on decision_model_provider settings-error (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    assert.ok(providerSelect);

    await act(async () => {
      triggerReactChange(providerSelect, "openai");
    });

    const clearedModelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.equal(reactSelectValue(clearedModelSelect), "");

    await view.emit({
      type: "settings-error",
      scope: "project",
      key: "decision_model_provider",
      error: "permission denied",
    });

    const rolledBackProvider = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    const rolledBackModel = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.equal(reactSelectValue(rolledBackProvider), "anthropic");
    assert.equal(reactSelectValue(rolledBackModel), "claude-haiku-4-5");
    assert.deepEqual(
      Array.from(rolledBackModel.options).map((o) => o.textContent.trim()),
      ["(default)", "claude-haiku-4-5", "claude-sonnet-4-5"],
    );
  });

  it("preserves model picker dropdowns when a subsequent settings-data broadcast omits model metadata (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    await view.emit(
      decisionModelSettingsPayload({
        provider: "openai",
        modelId: "gpt-4o-mini",
        includeMetadata: false,
        extra: { sourceCwd: "/repo" },
      }),
    );

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement | undefined;
    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement | undefined;

    assert.ok(providerSelect, "decision_model_provider should remain a <select>");
    assert.ok(modelSelect, "decision_model_id should remain a <select>");
    assert.deepEqual(
      Array.from(providerSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "anthropic", "openai"],
    );
    assert.deepEqual(
      Array.from(modelSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "gpt-4o-mini"],
    );
  });
});
