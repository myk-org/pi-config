/** The plan limits a session knows stay over a reload, which loads the extension again in the same process. */
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PlanName } from "../../../extensions/shared/plan-limits.js";
import { createPlanLimitsReporter } from "../../../extensions/shared/plan-limits-reporter.js";

const [A, B] = ["a".repeat(64), "b".repeat(64)];
const window = (percent: number) => ({ percent, resetsAt: 1_800_000_000_000 });
const PROVIDERS = { claude: "claude-sdk", codex: "codex-acp" };

afterEach(() => { delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.keptPlanLimits")]; });

/** Loads the extension once, as Pi does at the start and after every reload. */
function load(plan: PlanName = "claude") {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const reports: any[] = [];
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
    events: { on: () => () => {}, emit: (_name: string, event: { payload: unknown }) => reports.push(event.payload) },
  } as unknown as ExtensionAPI;
  const limits = createPlanLimitsReporter(pi, plan, PROVIDERS[plan]);
  return {
    limits,
    /** What the hub hears first. */
    start: () => {
      handlers.get("session_start")!({}, { model: { provider: PROVIDERS[plan] } });
      return reports.at(-1);
    },
    last: () => reports.at(-1),
    stop: () => handlers.get("session_shutdown")!({}, {}),
  };
}

it("are reported right after a reload, with their age", () => {
  const before = load();
  before.limits.update({ five_hour: window(13) }, A, Date.now() - 60_000);
  before.stop();
  const { ageMs, ...report } = load().start();
  assert.deepEqual(report, { plan: "claude", active: true, account: A, windows: { five_hour: window(13) } });
  assert.ok(ageMs >= 60_000, String(ageMs));
});

it("are kept when the login check names the same account, and dropped for another one", () => {
  for (const [account, windows] of [[A, { five_hour: window(13) }], [B, undefined]] as const) {
    const before = load();
    before.limits.update({ five_hour: window(13) }, A, Date.now());
    before.stop();
    const after = load();
    after.start();
    after.limits.setAccount(account);
    assert.deepEqual([after.last().account, after.last().windows], [account, windows]);
  }
});

it("of one plan never reach the other", () => {
  const claude = load("claude");
  claude.limits.update({ five_hour: window(13) }, A, Date.now());
  claude.stop();
  assert.deepEqual(load("codex").start(), { plan: "codex", active: true, account: undefined });
});
