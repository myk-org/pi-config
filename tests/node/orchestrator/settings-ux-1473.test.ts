/**
 * Unit tests for #1473: strict scope-aware Settings TUI, scrollable left
 * category sidebar, and cross-category search.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

initTheme();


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

  it("blocks writing global_only key to project scope in updateSetting", () => {
    const res = updateSetting(projectDir, "project", "coms_peer_sandbox", "podman");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /global-only/);
  });
});
