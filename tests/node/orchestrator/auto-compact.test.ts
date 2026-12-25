/** Earlier auto-compaction through Pi's own check (issue #1486). */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

import {
  clearSettingsCache,
  SETTINGS_KEYS,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { NumberInputSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import { registerAutoCompact, resolveReserveTokens } from "../../../extensions/orchestrator/auto-compact.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const PI_RESERVE = 16_384;

function project(settings: Record<string, unknown> = {}): string {
  const dir = makeTempDir("auto-compact-");
  fs.writeFileSync(path.join(dir, "global-settings.json"), JSON.stringify(settings));
  setGlobalSettingsPath(path.join(dir, "global-settings.json"));
  clearSettingsCache();
  return dir;
}

afterEach(() => {
  setGlobalSettingsPath(null);
  clearSettingsCache();
});

describe("auto-compaction limit", () => {
  it("compacts at the lower of the token and percent limits, never below the floor", () => {
    const limitFor = (settings: Record<string, unknown>, contextWindow: number, api?: string) =>
      contextWindow - resolveReserveTokens(project(settings), { contextWindow, api }, PI_RESERVE);
    const tokens = "auto_compact_threshold_tokens";
    const pct = "auto_compact_threshold_pct";

    assert.equal(limitFor({}, 1_000_000), 200_000, "default");
    assert.equal(limitFor({ [pct]: 40 }, 1_000_000), 200_000, "tokens are lower");
    assert.equal(limitFor({ [pct]: 20, [tokens]: 300_000 }, 1_000_000), 200_000, "percent is lower");
    assert.equal(limitFor({ [pct]: 20 }, 200_000), 100_000, "a low percent cannot compact every turn");
    assert.equal(limitFor({}, 128_000), 128_000 - PI_RESERVE, "a small window keeps Pi's own limit");
    assert.equal(limitFor({ [tokens]: 0 }, 1_000_000), 1_000_000 - PI_RESERVE, "both off");
    assert.equal(limitFor({}, 1_000_000, "pi-virtual"), 1_000_000 - PI_RESERVE, "a routed model");
  });

  it("changes the reserve that Pi reads, and only once after a reload", () => {
    project();
    const proto = SettingsManager.prototype as any;
    const before = proto.getCompactionReserveTokens;
    try {
      registerAutoCompact(SettingsManager);
      registerAutoCompact(SettingsManager);
      const settings = SettingsManager.inMemory().getCompactionSettings({ provider: "p", id: "m", contextWindow: 1_000_000 } as any);
      assert.equal(settings.reserveTokens, 800_000);
      assert.equal(settings.enabled, true);
    } finally {
      proto.getCompactionReserveTokens = before;
      delete proto[Symbol.for("pi-config.autoCompact.originalReserveTokens")];
    }
  });

  it("accepts 0 or a value in range", () => {
    for (const [key, ok, bad] of [
      ["auto_compact_threshold_pct", [0, 20, 99], [1, 19, -1, 100, 50.5]],
      ["auto_compact_threshold_tokens", [0, 100_000], [1, 99_999, -1]],
    ] as const) {
      for (const value of ok) assert.deepEqual(validateSetting(key, value), { ok: true, value }, `${key} ${value}`);
      for (const value of bad) assert.equal(validateSetting(key, value).ok, false, `${key} ${value}`);
    }
  });

  it("the settings menu takes 0 for such a setting and refuses a value below the range", () => {
    const theme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const key = "auto_compact_threshold_pct";
    const submit = (input: string) => {
      let submitted: string | undefined;
      const menu = new NumberInputSubmenu(key, input, SETTINGS_KEYS[key], theme, (value) => { submitted = value; });
      menu.handleInput("\r");
      return { submitted, text: menu.render(80).join("\n") };
    };
    assert.equal(submit("0").submitted, "0");
    const refused = submit("19");
    assert.equal(refused.submitted, undefined);
    assert.match(refused.text, /0 \(disabled\) or 20-99/);
  });
});
