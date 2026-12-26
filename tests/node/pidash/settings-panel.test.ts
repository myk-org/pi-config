/**
 * Unit tests for #1473 PiDash SettingsPanel parity: scope isolation,
 * left category sidebar grouping, cross-category search, and Copy button.
 *
 * Run with: npx tsx --test tests/node/pidash/settings-panel.test.ts
 */

import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import {
  applySetting as rawApplySetting,
  buildSettingsPayload,
  extractAvailableDecisionModelsForSettings,
  extractAvailableModelsForSettings,
} from "../../../extensions/pidash/browser-ops.ts";
import { testApplySetting as applySetting } from "../helpers/settings-auth.js";
import {
  CUSTOM_PICKER_OPTION_VALUE,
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

  it("extractAvailableModelsForSettings reads getAvailable models with string or object providers", () => {
    const models = extractAvailableModelsForSettings({
      getAvailable: () => [
        { id: " gpt-4o-mini ", provider: " openai ", name: " GPT-4o Mini " },
        { id: "claude-haiku-4-5", provider: { name: "anthropic" } },
        { id: "", provider: "openai" },
      ],
    });
    assert.deepEqual(models, [
      { id: "gpt-4o-mini", provider: "openai", name: "GPT-4o Mini" },
      { id: "claude-haiku-4-5", provider: "anthropic" },
    ]);
  });

  it("extractAvailableModelsForSettings falls back to getAll when getAvailable is empty or absent", () => {
    const cases = [
      {
        getAvailable: () => [],
        getAll: () => [{ id: "gpt-4o-mini", provider: "openai" }],
      },
      {
        getAll: () => [{ id: "gpt-4o-mini", provider: { name: "openai" } }],
      },
    ];
    for (const reg of cases) {
      assert.deepEqual(extractAvailableModelsForSettings(reg), [
        { id: "gpt-4o-mini", provider: "openai" },
      ]);
    }
  });

  it("extractAvailableModelsForSettings returns undefined on non-array registry return", () => {
    for (const reg of [undefined, { getAvailable: () => "not-an-array" }, { getAvailable: () => null, getAll: () => ({}) }]) {
      assert.equal(extractAvailableModelsForSettings(reg), undefined);
    }
  });

  it("extractAvailableModelsForSettings returns undefined when the registry throws", () => {
    assert.equal(
      extractAvailableModelsForSettings({
        getAvailable: () => {
          throw new Error("registry failure");
        },
      }),
      undefined,
    );
  });

  it("extractAvailableDecisionModelsForSettings returns classifier models plus built-in google/gemini-decision-2", () => {
    const models = extractAvailableDecisionModelsForSettings({
      getAvailable: () => [{ id: "gpt-4o-mini", provider: "openai" }],
      getModelsOfType: (type: string) =>
        type === "classifier"
          ? [
              { id: "clf-openrouter", provider: { name: "openrouter" } },
              { id: "clf-typesafe", provider: "typesafe" },
            ]
          : [],
    });
    assert.deepEqual(models, [
      { id: "gemini-decision-2", provider: "google" },
      { id: "clf-openrouter", provider: "openrouter" },
      { id: "clf-typesafe", provider: "typesafe" },
    ]);
  });

  it("extractAvailableDecisionModelsForSettings excludes ordinary chat models from getAvailable", () => {
    const models = extractAvailableDecisionModelsForSettings({
      getAvailable: () => [
        { id: "gpt-4o-mini", provider: "openai" },
        { id: "gemini-2.5-pro", provider: "google" },
      ],
    });
    assert.deepEqual(models, [{ id: "gemini-decision-2", provider: "google" }]);
  });

  it("extractAvailableDecisionModelsForSettings keeps google/gemini-decision-2 when getModelsOfType throws", () => {
    const models = extractAvailableDecisionModelsForSettings({
      getModelsOfType: () => {
        throw new Error("classifier lookup failed");
      },
    });
    assert.deepEqual(models, [{ id: "gemini-decision-2", provider: "google" }]);
  });

  it("extractAvailableDecisionModelsForSettings returns built-in google/gemini-decision-2 when modelRegistry is absent", () => {
    assert.deepEqual(extractAvailableDecisionModelsForSettings(undefined), [
      { id: "gemini-decision-2", provider: "google" },
    ]);
  });

  it("buildSettingsPayload exposes built-in Google decision metadata when modelRegistry is absent", () => {
    const payload = buildSettingsPayload(
      projectDir,
      "project",
      extractAvailableModelsForSettings(undefined),
      extractAvailableDecisionModelsForSettings(undefined),
    );
    assert.equal(payload.availableProviders, undefined);
    assert.equal(payload.availableModels, undefined);
    assert.deepEqual(payload.availableDecisionProviders, ["google"]);
    assert.deepEqual(payload.availableDecisionModels, [{ id: "gemini-decision-2", provider: "google" }]);
  });

  it("evaluates paired-model clearing against current disk state inside applySetting lock", () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "openai", decision_model_id: "clf-openai" }),
      "utf8",
    );
    // Prime the settings cache with provider="openai"
    buildSettingsPayload(projectDir, "project");

    // Simulate concurrent on-disk update by another writer without clearing cache
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-decision-2" }),
      "utf8",
    );

    const res = applySetting(projectDir, "project", "decision_model_provider", "openai");
    assert.equal(res.ok, true);
    assert.equal(res.clearedPairedKey, "decision_model_id");
    const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(saved.decision_model_provider, "openai");
    assert.equal(saved.decision_model_id, "");
  });

  it("applySetting atomically writes decision_model_provider with pairedValue for decision_model_id", () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-decision-2" }),
      "utf8",
    );
    clearSettingsCache();

    const res = applySetting(projectDir, "project", "decision_model_provider", "openai", {
      pairedValue: "gpt-6-luna",
    });
    assert.equal(res.ok, true);
    assert.equal(res.updatedPairedKey, "decision_model_id");
    assert.equal(res.clearedPairedKey, undefined);

    const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(saved.decision_model_provider, "openai");
    assert.equal(saved.decision_model_id, "gpt-6-luna");
  });

  it("applySetting rejects invalid pairedValue without mutating decision_model_provider on disk", () => {
    const settingsFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ decision_model_provider: "google", decision_model_id: "gemini-decision-2" }),
      "utf8",
    );
    clearSettingsCache();

    const res = applySetting(projectDir, "project", "decision_model_provider", "openai", {
      pairedValue: 123,
    });
    assert.equal(res.ok, false);
    assert.ok(res.error);

    const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.deepEqual(saved, {
      decision_model_provider: "google",
      decision_model_id: "gemini-decision-2",
    });
  });

  it("does not migrate legacy pi-config-settings.jsonc when applySetting rejects missing proof", () => {
    const legacyFile = join(projectDir, ".pi", "pi-config-settings.jsonc");
    const migratedFile = join(projectDir, ".pi", "pi-config-settings.json");
    writeFileSync(legacyFile, '{\n  // legacy comment\n  "dco": true\n}\n', "utf8");
    clearSettingsCache();

    const res = rawApplySetting(projectDir, "project", "decision_model_provider", "openai");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /forbidden|proof/i);
    assert.equal(existsSync(legacyFile), true);
    assert.equal(existsSync(migratedFile), false);
  });
});

describe("resolveSettingsPickerOptions (#2060)", () => {
  const sampleChatModels = [
    { provider: "openai", id: "gpt-4o-mini" },
    { provider: "anthropic", id: "claude-sonnet-4-5" },
    { provider: "anthropic", id: "claude-haiku-4-5" },
  ];
  const sampleDecisionModels = [
    { provider: "google", id: "gemini-decision-2" },
    { provider: "openrouter", id: "clf-openrouter-a" },
    { provider: "openrouter", id: "clf-openrouter-b" },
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
      availableDecisionProviders: ["openrouter", "google", "openrouter"],
      availableDecisionModels: sampleDecisionModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "google", label: "google" },
      { value: "openrouter", label: "openrouter" },
      { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom provider…", isCustom: true },
    ]);
  });

  it("offers google with custom provider option for decision_model_provider when chat models omit google", () => {
    const options = resolveSettingsPickerOptions("decision_model_provider", "", {
      scope: "project",
      keys: makeDecisionKeys(),
      draft: {},
      availableProviders: ["openai", "anthropic"],
      availableModels: sampleChatModels,
      availableDecisionProviders: [],
      availableDecisionModels: [],
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "google", label: "google" },
      { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom provider…", isCustom: true },
    ]);
  });

  it("preserves unknown configured provider value for decision_model_provider", () => {
    const options = resolveSettingsPickerOptions("decision_model_provider", "custom-corp", {
      scope: "project",
      keys: makeDecisionKeys("custom-corp"),
      draft: {},
      availableDecisionProviders: ["google", "openrouter"],
      availableDecisionModels: sampleDecisionModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "google", label: "google" },
      { value: "openrouter", label: "openrouter" },
      { value: "custom-corp", label: "custom-corp (configured)" },
      { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom provider…", isCustom: true },
    ]);
  });

  it("filters decision_model_id options by active decision_model_provider", () => {
    const options = resolveSettingsPickerOptions("decision_model_id", "clf-openrouter-a", {
      scope: "project",
      keys: makeDecisionKeys("openrouter"),
      draft: {},
      availableDecisionProviders: ["google", "openrouter"],
      availableDecisionModels: sampleDecisionModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      { value: "clf-openrouter-a", label: "clf-openrouter-a" },
      { value: "clf-openrouter-b", label: "clf-openrouter-b" },
    ]);
  });

  it("returns null for non-Google decision_model_id with no matching classifier models", () => {
    const options = resolveSettingsPickerOptions("decision_model_id", "", {
      scope: "project",
      keys: makeDecisionKeys("unmatched-provider"),
      draft: {},
      availableDecisionProviders: ["google", "openrouter"],
      availableDecisionModels: sampleDecisionModels,
    });
    assert.equal(options, null);
  });

  it("ignores chat availableModels for decision_model_id", () => {
    const options = resolveSettingsPickerOptions("decision_model_id", "", {
      scope: "project",
      keys: makeDecisionKeys("openai"),
      draft: {},
      availableProviders: ["openai"],
      availableModels: sampleChatModels,
      availableDecisionProviders: ["google"],
      availableDecisionModels: [{ provider: "google", id: "gemini-decision-2" }],
    });
    assert.equal(options, null);
  });

  it("falls back to unfiltered provider-pair decision_model_id options when provider is unset", () => {
    const options = resolveSettingsPickerOptions("decision_model_id", "", {
      scope: "project",
      keys: makeDecisionKeys(),
      draft: {},
      availableDecisionProviders: ["google", "openrouter"],
      availableDecisionModels: sampleDecisionModels,
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      {
        value: "openrouter\u0000clf-openrouter-a",
        label: "clf-openrouter-a (openrouter)",
        modelValue: "clf-openrouter-a",
        impliedProvider: "openrouter",
      },
      {
        value: "openrouter\u0000clf-openrouter-b",
        label: "clf-openrouter-b (openrouter)",
        modelValue: "clf-openrouter-b",
        impliedProvider: "openrouter",
      },
      {
        value: "google\u0000gemini-decision-2",
        label: "gemini-decision-2 (google)",
        modelValue: "gemini-decision-2",
        impliedProvider: "google",
      },
      { value: CUSTOM_PICKER_OPTION_VALUE, label: "Custom model ID…", isCustom: true },
    ]);
  });

  it("preserves both providers when two providers expose the same model ID in unfiltered fallback", () => {
    const options = resolveSettingsPickerOptions("agent_model", "", {
      scope: "project",
      keys: [],
      draft: {},
      availableModels: [
        { provider: "openrouter", id: "shared-model" },
        { provider: "openai", id: "shared-model" },
      ],
    });
    assert.deepEqual(options, [
      { value: "", label: "(default)" },
      {
        value: "openai\u0000shared-model",
        label: "shared-model (openai)",
        modelValue: "shared-model",
        impliedProvider: "openai",
      },
      {
        value: "openrouter\u0000shared-model",
        label: "shared-model (openrouter)",
        modelValue: "shared-model",
        impliedProvider: "openrouter",
      },
    ]);
  });

  it("formats advisor_model options as provider/model-id with inherit session default", () => {
    const options = resolveSettingsPickerOptions("advisor_model", "", {
      scope: "project",
      keys: [],
      draft: {},
      availableModels: sampleChatModels,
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
    }
    for (const key of ["agent_provider", "agent_model", "advisor_model"]) {
      assert.equal(
        resolveSettingsPickerOptions(key, "", {
          scope: "project",
          keys: [],
          draft: {},
          availableProviders: [],
          availableModels: [],
        }),
        null,
        `expected null for ${key} with empty chat metadata`,
      );
    }
  });
});

describe("PiDash SettingsPanel global_only parity (#1491)", () => {
  let vite: ViteDevServer;
  let SettingsPanel: any;
  let createRoot: typeof import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js").createRoot;
  const mounted: Root[] = [];

  before(async () => {
    installReactDomShim();
    ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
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
      server: { middlewareMode: true, hmr: false },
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

  it("shows which scope is open", async () => {
    const view = await mountSettingsPanel();
    const pressed = () => elements(view.container, "button").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);
    assert.deepEqual(pressed(), ["Project"]);
    await act(async () => { elements(view.container, "button").find((b) => b.textContent === "Global")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await view.emit(samplePayload("global"));
    assert.deepEqual(pressed(), ["Global"]);
  });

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
    const eventType = el.tagName === "SELECT" ? "change" : "input";
    el.dispatchEvent(new Event(eventType, { bubbles: true }));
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
      triggerReactChange(select!, "all");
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
      triggerReactChange(modelInput!, "unsaved-global-draft");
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
      triggerReactChange(modelInput!, "pending-draft-model");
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
    const badge = elements(view.container, "span").find((el) => el.textContent?.trim() === "project + global");
    assert.ok(badge, "the source badge must render");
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
      elements(view.container, "span").some((el) => el.textContent?.trim() === "project + global"),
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
    availableDecisionProviders?: string[];
    availableDecisionModels?: Array<{ id: string; provider: string }>;
    availableProviders?: string[];
    availableModels?: Array<{ id: string; provider: string }>;
    extra?: Record<string, unknown>;
  } = {}) {
    const provider = opts.provider ?? "openrouter";
    const modelId = opts.modelId ?? "clf-openrouter-a";
    const includeMetadata = opts.includeMetadata ?? true;
    return {
      type: "settings-data",
      scope: "project",
      settingsPath: "/repo/.pi/pi-config-settings.json",
      ...(includeMetadata
        ? {
            availableDecisionProviders: opts.availableDecisionProviders ?? ["google", "openrouter"],
            availableDecisionModels: opts.availableDecisionModels ?? [
              { id: "gemini-decision-2", provider: "google" },
              { id: "clf-openrouter-a", provider: "openrouter" },
              { id: "clf-openrouter-b", provider: "openrouter" },
            ],
          }
        : {}),
      ...(opts.availableProviders !== undefined ? { availableProviders: opts.availableProviders } : {}),
      ...(opts.availableModels !== undefined ? { availableModels: opts.availableModels } : {}),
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

  it("renders provider-filtered select dropdowns when decision model metadata is present (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement | undefined;
    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement | undefined;

    assert.ok(providerSelect, "decision_model_provider should render a <select>");
    assert.ok(modelSelect, "decision_model_id should render a <select>");
    assert.equal(providerSelect!.value, "openrouter");
    assert.equal(modelSelect!.value, "clf-openrouter-a");
    assert.deepEqual(
      Array.from(providerSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "google", "openrouter", "Custom provider…"],
    );
    assert.deepEqual(
      Array.from(modelSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "clf-openrouter-a", "clf-openrouter-b"],
    );
  });

  it("falls back to text inputs when decision model metadata is absent (#2060)", async () => {
    const view = await mountWithPayload(
      decisionModelSettingsPayload({
        includeMetadata: false,
        availableProviders: ["openai"],
        availableModels: [{ id: "gpt-4o-mini", provider: "openai" }],
      }),
    );
    assert.equal(
      elements(view.container, "select").some((el) => el.getAttribute("aria-label") === "decision_model_provider"),
      false,
      "decision_model_provider must not render <select>",
    );
    assert.equal(
      elements(view.container, "select").some((el) => el.getAttribute("aria-label") === "decision_model_id"),
      false,
      "decision_model_id must not render <select>",
    );
    assert.ok(
      elements(view.container, "input").some((el) => el.getAttribute("aria-label") === "decision_model_provider"),
      "decision_model_provider must render <input>",
    );
    assert.ok(
      elements(view.container, "input").some((el) => el.getAttribute("aria-label") === "decision_model_id"),
      "decision_model_id must render <input>",
    );
  });

  it("renders Google decision select pickers when chat availableModels is absent", async () => {
    const base = decisionModelSettingsPayload({
      provider: "google",
      modelId: "gemini-decision-2",
      availableDecisionProviders: ["google"],
      availableDecisionModels: [{ id: "gemini-decision-2", provider: "google" }],
    });
    const view = await mountWithPayload({
      ...base,
      keys: [
        ...base.keys,
        {
          key: "agent_provider",
          type: "string",
          default: "",
          stored: "",
          effective: "",
          source: "D",
          description: "Default agent provider",
          group: "Memory",
        },
        {
          key: "agent_model",
          type: "string",
          default: "",
          stored: "",
          effective: "",
          source: "D",
          description: "Default agent model",
          group: "Memory",
        },
      ],
    });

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
      ["(default)", "google", "Custom provider…"],
    );
    assert.deepEqual(
      Array.from(modelSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "gemini-decision-2", "Custom model ID…"],
    );

    for (const chatKey of ["agent_provider", "agent_model"] as const) {
      assert.equal(
        elements(view.container, "select").some((el) => el.getAttribute("aria-label") === chatKey),
        false,
        `${chatKey} must not render <select> without chat availableModels`,
      );
      assert.ok(
        elements(view.container, "input").some((el) => el.getAttribute("aria-label") === chatKey),
        `${chatKey} must fall back to <input>`,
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
      triggerReactChange(providerSelect, "google");
    });

    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.ok(modelSelect);
    assert.equal(modelSelect.value, "");
    assert.deepEqual(
      Array.from(modelSelect.options).map((o) => o.textContent.trim()),
      ["(default)", "gemini-decision-2", "Custom model ID…"],
    );
  });

  it("sends settings-set when selecting a new decision_model_provider (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    assert.ok(providerSelect);

    await act(async () => {
      triggerReactChange(providerSelect, "google");
    });

    const saveCmd = view.sent.find((c) => c.command === "settings-set");
    assert.ok(saveCmd);
    assert.deepEqual(saveCmd!.extra, {
      scope: "project",
      key: "decision_model_provider",
      value: "google",
    });
  });

  it("rolls back cleared decision_model_id draft on decision_model_provider settings-error (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    const providerSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    assert.ok(providerSelect);

    await act(async () => {
      triggerReactChange(providerSelect, "google");
    });

    const clearedModelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.equal(clearedModelSelect.value, "");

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
    assert.equal(rolledBackProvider.value, "openrouter");
    assert.equal(rolledBackModel.value, "clf-openrouter-a");
    assert.deepEqual(
      Array.from(rolledBackModel.options).map((o) => o.textContent.trim()),
      ["(default)", "clf-openrouter-a", "clf-openrouter-b"],
    );
  });

  it("preserves model picker dropdowns when a subsequent settings-data broadcast omits model metadata (#2060)", async () => {
    const view = await mountWithPayload(decisionModelSettingsPayload());

    await view.emit(
      decisionModelSettingsPayload({
        provider: "google",
        modelId: "gemini-decision-2",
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
    assert.equal(providerSelect!.value, "google");
    assert.equal(modelSelect!.value, "gemini-decision-2");
    assert.deepEqual(
      Array.from(providerSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "google", "openrouter", "Custom provider…"],
    );
    assert.deepEqual(
      Array.from(modelSelect!.options).map((o) => o.textContent.trim()),
      ["(default)", "gemini-decision-2", "Custom model ID…"],
    );
  });

  it("switches decision_model_id to text input on Custom model ID selection to save a custom Google model", async () => {
    const view = await mountWithPayload(
      decisionModelSettingsPayload({
        provider: "google",
        modelId: "gemini-decision-2",
        availableDecisionProviders: ["google"],
        availableDecisionModels: [{ id: "gemini-decision-2", provider: "google" }],
      }),
    );

    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.ok(modelSelect);

    await act(async () => {
      triggerReactChange(modelSelect, CUSTOM_PICKER_OPTION_VALUE);
    });

    assert.equal(
      elements(view.container, "select").some((el) => el.getAttribute("aria-label") === "decision_model_id"),
      false,
    );
    const modelInput = elements(view.container, "input").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLInputElement | undefined;
    assert.ok(modelInput, "decision_model_id should switch to an <input>");

    await act(async () => {
      triggerReactChange(modelInput!, "gemini-decision-3");
    });

    const saveBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Save");
    assert.ok(saveBtn, "Save button should appear for dirty custom model ID");
    await act(async () => {
      saveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const saveCmd = view.sent.find((c) => c.command === "settings-set");
    assert.deepEqual(saveCmd?.extra, {
      scope: "project",
      key: "decision_model_id",
      value: "gemini-decision-3",
    });
  });

  it("sends one atomic settings-set with pairedValue when picking an unfiltered fallback model", async () => {
    const view = await mountWithPayload(
      decisionModelSettingsPayload({
        provider: "",
        modelId: "",
        availableDecisionProviders: ["google", "openrouter"],
        availableDecisionModels: [
          { id: "gemini-decision-2", provider: "google" },
          { id: "shared-classifier", provider: "google" },
          { id: "shared-classifier", provider: "openrouter" },
        ],
      }),
    );

    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.ok(modelSelect);

    await act(async () => {
      triggerReactChange(modelSelect, "openrouter\u0000shared-classifier");
    });

    const setCallsBeforeAck = view.sent.filter((c) => c.command === "settings-set");
    assert.equal(setCallsBeforeAck.length, 1);
    assert.deepEqual(setCallsBeforeAck[0].extra, {
      scope: "project",
      key: "decision_model_provider",
      value: "openrouter",
      pairedValue: "shared-classifier",
    });

    await view.emit(
      decisionModelSettingsPayload({
        provider: "openrouter",
        modelId: "shared-classifier",
        extra: { sourceCwd: "/repo" },
      }),
    );

    const setCallsAfterAck = view.sent.filter((c) => c.command === "settings-set");
    assert.equal(setCallsAfterAck.length, 1);
  });

  it("rolls back paired decision drafts when atomic pairedValue settings-set fails", async () => {
    const view = await mountWithPayload(
      decisionModelSettingsPayload({
        provider: "",
        modelId: "",
        availableDecisionProviders: ["google", "openrouter"],
        availableDecisionModels: [
          { id: "gemini-decision-2", provider: "google" },
          { id: "shared-classifier", provider: "openrouter" },
        ],
      }),
    );

    const modelSelect = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.ok(modelSelect);

    await act(async () => {
      triggerReactChange(modelSelect, "openrouter\u0000shared-classifier");
    });

    const optimisticProvider = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    const optimisticModel = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.equal(optimisticProvider.value, "openrouter");
    assert.equal(optimisticModel.value, "shared-classifier");

    await view.emit({
      type: "settings-error",
      scope: "project",
      key: "decision_model_provider",
      error: "lock held",
    });

    const rolledBackProvider = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_provider",
    ) as HTMLSelectElement;
    const rolledBackModel = elements(view.container, "select").find(
      (el) => el.getAttribute("aria-label") === "decision_model_id",
    ) as HTMLSelectElement;
    assert.equal(rolledBackProvider.value, "");
    assert.equal(rolledBackModel.value, "");
  });

  it("omits value in settings-set when selecting default option in decision model pickers", async () => {
    for (const key of ["decision_model_provider", "decision_model_id"] as const) {
      const view = await mountWithPayload(decisionModelSettingsPayload());
      const select = elements(view.container, "select").find(
        (el) => el.getAttribute("aria-label") === key,
      ) as HTMLSelectElement;
      assert.ok(select, `${key} should render a <select>`);

      await act(async () => {
        triggerReactChange(select, "");
      });

      const saveCmd = view.sent.find((c) => c.command === "settings-set");
      assert.ok(saveCmd, `${key}: expected settings-set command`);
      assert.deepEqual(saveCmd!.extra, { scope: "project", key });
      assert.equal("value" in (saveCmd!.extra ?? {}), false, `${key}: must omit value to clear override`);
    }
  });
});
