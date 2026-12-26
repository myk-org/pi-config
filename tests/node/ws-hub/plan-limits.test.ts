/** The hub's plan limits: newest value, expiry, plans, accounts, polling, and the way to TUI and PiDash. No real claude or codex. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { PlanLimits, PlanUsage } from "../../../extensions/shared/plan-limits.ts";
import { createPlanLimits, PLAN_POLL_MS, type PlanPolls, pollClaudeUsage, pollCodexUsage, type PollPlanUsage } from "../../../scripts/ws-hub/plan-limits.ts";
import type { WsHubEventInput } from "../../../scripts/ws-hub/hub.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";
import { createFakeClaude } from "../claude-sdk/fake-claude.js";
import { createFakeCodex } from "../codex-acp/fake-codex.js";

const START = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const [A, B] = ["a".repeat(64), "b".repeat(64)];
const at = (percent: number, resetsIn = HOUR) => ({ percent, resetsAt: START + resetsIn });
const closers: Array<() => void> = [];

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: START }));
afterEach(() => {
  for (const close of closers.splice(0)) close();
  mock.timers.reset();
});

/** Lets a poll that is under way finish. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(poll?: PollPlanUsage, polls: PlanPolls = poll ? { claude: poll } : {}) {
  const published: Array<[string, PlanLimits | null]> = [];
  const limits = createPlanLimits({ publish: (id, value) => published.push([id, value]), polls });
  closers.push(limits.close);
  return { ...limits, published };
}

describe("the value", () => {
  it("goes to every session of the account, and only when it changed", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, account: A });
    hub.report("s2", { plan: "claude", active: true, account: A, windows: { five_hour: at(4) } });
    hub.report("s2", { plan: "claude", active: true, account: A, windows: { five_hour: at(4) } });
    const value = { plan: "claude", warning: false, five_hour: at(4) };
    assert.deepEqual(hub.published, [["s1", value], ["s2", value]]);
  });

  it("is the newest one, per window", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(10) } });
    hub.report("s2", { plan: "claude", active: true, account: A, windows: { five_hour: at(5), seven_day: at(3) }, ageMs: 1000 });
    assert.deepEqual(hub.get("s1"), { plan: "claude", warning: false, five_hour: at(10), seven_day: at(3) });
  });

  it("disappears at the reset time, without a new report", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(4), seven_day: at(1, 2 * HOUR) } });
    mock.timers.tick(HOUR);
    assert.deepEqual(hub.published.at(-1), ["s1", { plan: "claude", warning: false, seven_day: at(1, 2 * HOUR) }]);
    mock.timers.tick(HOUR);
    assert.deepEqual(hub.published.at(-1), ["s1", null]);
  });

  it("warns from 80%", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, windows: { five_hour: at(79) } });
    assert.equal(hub.get("s1")!.warning, false);
    hub.report("s1", { plan: "claude", active: true, windows: { five_hour: at(80) } });
    assert.equal(hub.get("s1")!.warning, true);
  });

  it("is hidden when the session changes to another provider or leaves", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(4) } });
    hub.report("s1", { plan: "claude", active: false, account: A });
    assert.deepEqual([hub.published.at(-1), hub.get("s1")], [["s1", null], null]);
    hub.report("s1", { plan: "claude", active: true, account: A });
    assert.equal(hub.get("s1")!.five_hour!.percent, 4);
    hub.forget("s1");
    assert.deepEqual(hub.published.at(-1), ["s1", null]);
  });

  it("ignores a report that makes no sense", () => {
    const hub = setup();
    for (const payload of [undefined, null, "x", { plan: "claude", active: true, account: 5, windows: { five_hour: { percent: "4" } } }]) hub.report("s1", payload);
    assert.equal(hub.get("s1"), null);
  });
});

describe("accounts", () => {
  it("are kept apart", () => {
    const hub = setup();
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(4) } });
    hub.report("s2", { plan: "claude", active: true, account: B, windows: { five_hour: at(50) } });
    assert.deepEqual([hub.get("s1")!.five_hour!.percent, hub.get("s2")!.five_hour!.percent], [4, 50]);
  });

  it("are kept apart when they are unknown, also from the login of this machine", async () => {
    const hub = setup(async () => ({ account: A, windows: { five_hour: at(70) } }));
    hub.report("token1", { plan: "claude", active: true, windows: { five_hour: at(4) } });
    hub.report("token2", { plan: "claude", active: true });
    hub.report("login", { plan: "claude", active: true, account: A });
    mock.timers.tick(0);
    await settle();
    assert.deepEqual(["token1", "token2", "login"].map((id) => hub.get(id)?.five_hour?.percent), [4, undefined, 70]);
  });
});

describe("plans", () => {
  it("are kept apart, in whatever order the two providers report a change of the model", () => {
    const hub = setup();
    const claude = (active: boolean) => hub.report("s1", { plan: "claude", active, account: A, windows: { five_hour: at(4) } });
    const codex = (active: boolean) => hub.report("s1", { plan: "codex", active, account: A, windows: { five_hour: at(60) } });
    const shown = () => { const limits = hub.get("s1"); return limits && [limits.plan, limits.five_hour!.percent]; };
    claude(true); codex(false);
    assert.deepEqual(shown(), ["claude", 4]);
    codex(true); claude(false);
    assert.deepEqual(shown(), ["codex", 60]);
    codex(false); claude(true);
    assert.deepEqual(shown(), ["claude", 4]);
  });

  it("are asked only for sessions that use them", async () => {
    const asked: string[] = [];
    const hub = setup(undefined, {
      claude: async () => { asked.push("claude"); return undefined; },
      codex: async () => { asked.push("codex"); return { account: A, windows: { seven_day: at(9) } }; },
    });
    hub.report("s1", { plan: "claude", active: false, account: A });
    hub.report("s1", { plan: "codex", active: true, account: A });
    mock.timers.tick(0);
    await settle();
    assert.deepEqual([asked, hub.get("s1")], [["codex"], { plan: "codex", warning: false, seven_day: at(9) }]);
  });
});

it("the limits of an unknown account are forgotten with its session", () => {
  const hub = setup();
  hub.report("s1", { plan: "claude", active: true, windows: { five_hour: at(40) } });
  hub.forget("s1");
  hub.report("s1", { plan: "claude", active: true });
  assert.equal(hub.get("s1"), null);
});

describe("the request every 5 minutes", () => {
  function counted(answer: () => Promise<PlanUsage | undefined> = async () => undefined) {
    const calls: AbortSignal[] = [];
    return { calls, ...setup((signal) => { calls.push(signal); return answer(); }) };
  }
  const pass = async (ms: number) => { mock.timers.tick(ms); await settle(); };

  it("runs once for all sessions, and only while there is one", async () => {
    const hub = counted();
    hub.report("s1", { plan: "claude", active: false });
    await pass(PLAN_POLL_MS);
    assert.equal(hub.calls.length, 0);
    hub.report("s1", { plan: "claude", active: true });
    hub.report("s2", { plan: "claude", active: true });
    await pass(0);
    assert.equal(hub.calls.length, 1);
    await pass(PLAN_POLL_MS);
    assert.equal(hub.calls.length, 2);
    hub.forget("s1");
    hub.report("s2", { plan: "claude", active: false });
    await pass(3 * PLAN_POLL_MS);
    assert.equal(hub.calls.length, 2);
  });

  it("does not run sooner when a session reconnects", async () => {
    const hub = counted();
    hub.report("s1", { plan: "claude", active: true });
    await pass(0);
    hub.forget("s1");
    hub.report("s1", { plan: "claude", active: true });
    await pass(PLAN_POLL_MS - 1);
    assert.equal(hub.calls.length, 1);
  });

  it("does not overlap, and is cancelled when the hub stops", async () => {
    const hub = counted(() => new Promise(() => {}));
    hub.report("s1", { plan: "claude", active: true });
    await pass(0);
    await pass(3 * PLAN_POLL_MS);
    assert.equal(hub.calls.length, 1);
    hub.close();
    assert.equal(hub.calls[0]!.aborted, true);
  });

  it("keeps the values from answers when it fails, and tries again", async () => {
    const hub = counted(async () => { throw new Error("gone"); });
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(4) } });
    await pass(0);
    await pass(PLAN_POLL_MS);
    assert.equal(hub.calls.length, 2);
    assert.equal(hub.get("s1")!.five_hour!.percent, 4);
  });

  it("does not replace an answer that arrived while it ran", async () => {
    let finish = (_usage: PlanUsage) => {};
    const hub = counted(() => new Promise((resolve) => { finish = resolve; }));
    hub.report("s1", { plan: "claude", active: true, account: A });
    await pass(0);
    await pass(500);
    hub.report("s1", { plan: "claude", active: true, account: A, windows: { five_hour: at(6) } });
    finish({ account: A, windows: { five_hour: at(5) } });
    await settle();
    assert.equal(hub.get("s1")!.five_hour!.percent, 6);
  });
});

describe("the request itself", () => {
  const find = () => "/fake/claude";

  it("uses the normal login, not the token", async () => {
    const claude = createFakeClaude([]);
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "fake-token", HOME: "/fake" }; // pragma: allowlist secret
    await pollClaudeUsage(new AbortController().signal, env, { installed: () => true, load: async () => claude.runtime }, find);
    const used = claude.processes[0]!.options.env!;
    assert.deepEqual(["CLAUDE_CODE_OAUTH_TOKEN" in used, used.HOME], [false, "/fake"]);
  });

  it("never downloads the SDK", async () => {
    const sdk = { installed: () => false, load: () => assert.fail("downloaded") };
    assert.equal(await pollClaudeUsage(new AbortController().signal, {}, sdk, find), undefined);
  });
});

describe("the request to codex", () => {
  it("reads the account and both windows without a prompt, and ends the process", async () => {
    const codex = createFakeCodex([]);
    codex.state.rateLimits = { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: START / 1000 }, secondary: { usedPercent: 3.4, windowDurationMins: 10_080, resetsAt: START / 1000 } };
    mock.timers.reset();
    const usage = await pollCodexUsage(new AbortController().signal, {}, () => "/fake/codex", () => codex.connect);
    assert.deepEqual(usage!.windows, { five_hour: at(12, 0), seven_day: at(3, 0) });
    assert.match(usage!.account, /^[0-9a-f]{64}$/);
    assert.deepEqual([codex.threads.length, codex.state.running], [0, 0]);
  });

  it("does nothing without codex", async () => {
    assert.equal(await pollCodexUsage(new AbortController().signal, {}, () => undefined, () => assert.fail("started")), undefined);
  });

  it("ends a codex that is still starting when the hub stops", async () => {
    const codex = createFakeCodex([]);
    const hub = new AbortController();
    const usage = pollCodexUsage(hub.signal, {}, () => "/fake/codex", () => codex.connect);
    hub.abort();
    await assert.rejects(usage);
    assert.equal(codex.state.running, 0);
  });
});

describe("the runtime handler", () => {
  function start() {
    const toClients: WsHubEventInput[] = [];
    const toPeer: unknown[] = [];
    const handler = createRuntimeHandler({
      broadcastEvent: (ev) => toClients.push(ev),
      sendEventToPeer: (id, ev) => toPeer.push([id, ev.event, ev.payload]) > 0,
    });
    closers.push(() => handler.close!());
    const ctx = { callerRole: "peer" as const, callerSessionId: "peer1", callerConnId: "c1", remoteCaller: false };
    const send = (event: string, payload: unknown) => handler.onEvent!(ctx, { type: "event", domain: "runtime", event, payload, ts: "" });
    const register = () => send("pi.frame", { type: "register", sessionId: "run1", pid: 1, cwd: "/repo", model: "Opus" });
    const report = (active: boolean) => send("plan.limits_report", { plan: "claude", active, account: A, ...(active ? { windows: { five_hour: at(4) } } : {}) });
    return { handler, toClients, toPeer, send, register, report, session: () => handler.getPiClients().get("run1")!.session };
  }
  const value = { plan: "claude", warning: false, five_hour: at(4) };

  it("sends the value to the TUI", () => {
    const hub = start();
    hub.report(true);
    assert.deepEqual(hub.toPeer, [["peer1", "plan.limits", { limits: value }]]);
  });

  it("does not pass on the report of an older version, which names the account", () => {
    assert.equal(start().send("claude.limits_report", { active: true, account: A }), true);
  });

  it("gives PiDash a value that was known before the session registered", () => {
    const hub = start();
    hub.report(true);
    hub.register();
    assert.deepEqual(hub.session().planLimits, value);
  });

  it("removes the value everywhere when the provider changes", () => {
    const hub = start();
    hub.register();
    hub.report(true);
    hub.report(false);
    assert.equal(hub.session().planLimits, undefined);
    assert.equal((hub.toClients.at(-1)!.payload as any).session.planLimits, null);
    assert.deepEqual(hub.toPeer.at(-1), ["peer1", "plan.limits", { limits: null }]);
  });

  it("never shows the account", () => {
    const hub = start();
    hub.register();
    assert.equal(hub.report(true), true, "handled here, not passed on");
    assert.doesNotMatch(JSON.stringify([hub.toClients, hub.toPeer, hub.handler.getStatusSnapshot!({ remoteCaller: false })]), new RegExp(A));
  });
});
