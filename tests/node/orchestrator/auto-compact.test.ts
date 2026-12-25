/** Earlier auto-compaction through Pi's own check (issue #1486). */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

import {
  clearSettingsCache,
  SETTINGS_KEYS,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { NumberInputSubmenu } from "../../../extensions/orchestrator/settings-tui-submenus.js";
import { registerAutoCompact, resolveReserveTokens } from "../../../extensions/orchestrator/auto-compact.js";

const PI_RESERVE = 16_384;

const HOST = Symbol.for("pi-config.hostSettingsManager");
const LIMITS = { tokens: "PI_AUTO_COMPACT_THRESHOLD_TOKENS", pct: "PI_AUTO_COMPACT_THRESHOLD_PCT" };
const BIG_MODEL = { provider: "p", id: "m", contextWindow: 1_000_000 };

function setLimits(limits: { tokens?: number; pct?: number }): void {
  for (const key of ["tokens", "pct"] as const) {
    if (limits[key] === undefined) delete process.env[LIMITS[key]];
    else process.env[LIMITS[key]] = String(limits[key]);
  }
  clearSettingsCache();
}

/** A stand-in for Pi's class, so no test patches the real one. */
function fakeSettingsManager(): any {
  return class {
    getCompactionReserveTokens(): number {
      return PI_RESERVE;
    }
  };
}

function register(imported: any) {
  const handlers = new Map<string, (event: any, ctx?: any) => void>();
  registerAutoCompact({ on: (name: string, handler: any) => handlers.set(name, handler) } as any, imported);
  return (name: string, event: any = {}) => handlers.get(name)!(event);
}

afterEach(() => {
  setLimits({});
  delete (globalThis as any)[HOST];
});

describe("auto-compaction limit", () => {
  it("compacts at the lower of the token and percent limits, never below the floor", () => {
    const limitFor = (limits: { tokens?: number; pct?: number }, contextWindow: number, api?: string) => {
      setLimits(limits);
      return contextWindow - resolveReserveTokens("/nonexistent", { contextWindow, api }, PI_RESERVE);
    };

    assert.equal(limitFor({}, 1_000_000), 200_000, "default");
    assert.equal(limitFor({ pct: 40 }, 1_000_000), 200_000, "tokens are lower");
    assert.equal(limitFor({ pct: 20, tokens: 300_000 }, 1_000_000), 200_000, "percent is lower");
    assert.equal(limitFor({ pct: 20 }, 200_000), 100_000, "a low percent cannot compact every turn");
    assert.equal(limitFor({}, 128_000), 128_000 - PI_RESERVE, "a small window keeps Pi's own limit");
    assert.equal(limitFor({ tokens: 0 }, 1_000_000), 1_000_000 - PI_RESERVE, "both off");
    assert.equal(limitFor({}, 1_000_000, "pi-virtual"), 1_000_000 - PI_RESERVE, "a routed model");
  });

  it("changes the class of the running Pi, not the imported copy, and only once after a reload", () => {
    const imported = fakeSettingsManager();
    const running = fakeSettingsManager();
    (globalThis as any)[HOST] = running;
    register(imported);
    register(imported);
    assert.equal(new running().getCompactionReserveTokens(BIG_MODEL), 800_000);
    assert.equal(new imported().getCompactionReserveTokens(BIG_MODEL), PI_RESERVE);
  });

  it("does not repeat a failed summary on every turn of the same run", () => {
    const running = fakeSettingsManager();
    const emit = register(running);
    const reserve = () => new running().getCompactionReserveTokens(BIG_MODEL);
    emit("session_compact_failed", { reason: "threshold" });
    assert.equal(reserve(), PI_RESERVE);
    emit("agent_start");
    assert.equal(reserve(), 800_000);
  });

  it("Pi still reads its compaction trigger from the method we wrap", () => {
    const settings = SettingsManager.inMemory();
    settings.getCompactionReserveTokens = () => 800_000;
    assert.equal(settings.getCompactionSettings(BIG_MODEL as any).reserveTokens, 800_000);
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
