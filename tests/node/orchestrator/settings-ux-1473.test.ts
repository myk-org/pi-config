/**
 * Unit tests for #1473: strict scope-aware Settings TUI, scrollable left
 * category sidebar, and cross-category search.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  resolveSettingForScope,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import {
  CATEGORIES,
  SettingsOverlay,
  buildCategoryItems,
  computeSidebarWindow,
  filterSettingsAcrossCategories,
  refreshItem,
} from "../../../extensions/orchestrator/settings-tui.js";
import { AgentOverridesSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

initTheme();

const stubTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;
const TAB = "\t";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const DOWN = "\x1b[B";
const ESC = "\x1b";
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const makeFakeTui = (rows = 30) => ({ terminal: { rows }, requestRender: () => {} }) as any;

describe("scope-aware settings display, sidebar, and cross-category search (#1473)", () => {
  let projectDir: string;
  let globalDir: string;

  beforeEach(() => {
    projectDir = makeTempDir("settings-1473-proj-");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-1473-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("isolates project vs global overrides in buildCategoryItems, resolveSettingForScope, refreshItem, and AgentOverridesSubmenu", () => {
    writeFileSync(
      join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        dangerous_command_allowlist: ["cmd-0", "cmd-1"],
        dco: true,
        agent_overrides: { worker: { provider: "proj-prov", model: "proj-model" } },
      }),
      "utf8",
    );
    writeFileSync(
      join(globalDir, "pi-config-settings.json"),
      JSON.stringify({
        comment_signature: true,
        agent_overrides: { scout: { provider: "glob-prov", model: "glob-model" } },
      }),
      "utf8",
    );
    clearSettingsCache();

    const enfIdx = CATEGORIES.findIndex((c) => c.keys.includes("dangerous_command_allowlist"));
    assert.equal(buildCategoryItems(enfIdx, projectDir, "project", stubTheme).find((i) => i.id === "dangerous_command_allowlist")!.label, "P dangerous_command_allowlist");
    assert.equal(buildCategoryItems(enfIdx, projectDir, "global", stubTheme).find((i) => i.id === "dangerous_command_allowlist")!.currentValue, "(empty)");

    // Project scope inherits global when unset in project
    const inherited = resolveSettingForScope(projectDir, "comment_signature", "project");
    assert.equal(inherited?.value, true);
    assert.equal(inherited?.source, "G");

    // refreshItem respects global scope without leaking project overrides
    const item = { id: "dco", label: "P dco", currentValue: "true" };
    refreshItem(item, projectDir, "global", stubTheme);
    assert.equal(item.label, "D dco");
    assert.equal(item.currentValue, "false");

    // AgentOverridesSubmenu reads strictly from active scope and cancels cleanly on Esc
    const provIdx = CATEGORIES.findIndex((c) => c.keys.includes("agent_overrides"));
    const deps = { getProviderModelInfo: () => ({ providers: [], models: [] }), getAvailableAgents: () => ["worker", "scout"] };
    const globRender = stripAnsi(buildCategoryItems(provIdx, projectDir, "global", stubTheme, undefined, deps).find((i) => i.id === "agent_overrides")!.submenu!("", () => {}).render(100).join("\n"));
    assert.match(globRender, /glob-prov/);
    assert.doesNotMatch(globRender, /proj-prov/);

    let submitted: string | undefined = "sentinel";
    const sub = new AgentOverridesSubmenu("Agent overrides", { worker: { model: "m1" } }, ["worker"], stubTheme, (v) => { submitted = v; }, [], []);
    sub.handleInput(ESC);
    assert.equal(submitted, undefined);
  });

  it("refreshes displayed rows on Tab scope toggle and clears search on first Esc before closing on second Esc", () => {
    writeFileSync(join(projectDir, ".pi", "pi-config-settings.json"), JSON.stringify({ dangerous_command_allowlist: ["a", "b"] }), "utf8");
    clearSettingsCache();

    let closed = false;
    const overlay = new SettingsOverlay(makeFakeTui(30), stubTheme, projectDir, undefined, "project", () => { closed = true; }, () => {});
    for (const ch of "dangerous_command_allowlist") overlay.handleInput(ch);
    assert.match(stripAnsi(overlay.render(120).join("\n")), /2 pattern\(s\)/);

    overlay.handleInput(TAB);
    const afterTab = stripAnsi(overlay.render(120).join("\n"));
    assert.match(afterTab, /\[Global\]/);
    assert.doesNotMatch(afterTab, /2 pattern\(s\)/);

    overlay.handleInput(ESC);
    assert.equal(closed, false);
    overlay.handleInput(ESC);
    assert.equal(closed, true);
  });

  it("navigates scrollable left sidebar and searches keys across categories", () => {
    assert.deepEqual(computeSidebarWindow(18, 17, 10), { start: 8, end: 18 });

    const overlay = new SettingsOverlay(makeFakeTui(16), stubTheme, projectDir, undefined, "project", () => {}, () => {});
    overlay.handleInput(LEFT);
    overlay.handleInput(DOWN);
    overlay.handleInput(RIGHT);
    assert.match(stripAnsi(overlay.render(120).join("\n")), /review_loop_enforcement/);

    // Scroll to tail category on short terminal
    const shortOverlay = new SettingsOverlay(makeFakeTui(16), stubTheme, projectDir, undefined, "project", () => {}, () => {});
    shortOverlay.handleInput(LEFT);
    for (let i = 0; i < CATEGORIES.length - 1; i++) shortOverlay.handleInput(DOWN);
    assert.match(stripAnsi(shortOverlay.render(100).join("\n")), /Session/);

    // Cross-category search helper + live typing
    const allItems = Object.entries(SETTINGS_KEYS).map(([id, def]) => ({ id, description: def.description }));
    assert.ok(filterSettingsAcrossCategories(allItems, "trail").some((m) => m.id === "trail_enable"));

    const searchOverlay = new SettingsOverlay(makeFakeTui(30), stubTheme, projectDir, undefined, "project", () => {}, () => {});
    for (const ch of "turn_snapshots") searchOverlay.handleInput(ch);
    assert.match(stripAnsi(searchOverlay.render(120).join("\n")), /turn_snapshots \[Session\]/);
  });

  it("blocks writing global_only key to project scope in updateSetting", () => {
    const res = updateSetting(projectDir, "project", "coms_peer_sandbox", "podman");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /global-only/);
  });
});
