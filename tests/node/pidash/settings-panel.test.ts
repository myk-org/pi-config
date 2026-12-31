/** Settings scope isolation and refused writes of the PiDash settings backend (#1473, #2060). */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  applySetting as rawApplySetting,
  buildSettingsPayload,
} from "../../../extensions/pidash/browser-ops.ts";
import { testApplySetting as applySetting } from "../helpers/settings-auth.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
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
