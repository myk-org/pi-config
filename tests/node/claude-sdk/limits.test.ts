/** The plan limits at the edge of each source: units, bad data, the account, and the request without a prompt. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { accountKey, readPlanUsage, windowsFromEvent, windowsFromUsage } from "../../../extensions/claude-sdk/limits.js";
import { ClaudeSessions } from "../../../extensions/claude-sdk/stream.js";
import { planLimitDetails } from "../../../extensions/shared/plan-limits.js";
import { createFakeClaude } from "./fake-claude.js";

const RESET = 1_800_000_000;
const RESET_ISO = new Date(RESET * 1000).toISOString();
const EVENT = { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: RESET }, seven_day: { utilization: 1, resetsAt: RESET } } };

describe("units", () => {
  it("reads fractions and Unix seconds from an answer", () => {
    assert.deepEqual(windowsFromEvent(EVENT), {
      five_hour: { percent: 4, resetsAt: RESET * 1000 },
      seven_day: { percent: 100, resetsAt: RESET * 1000 },
    });
  });

  it("reads percentages and ISO times from the usage request, also at 1% and below", () => {
    assert.deepEqual(windowsFromUsage({ five_hour: { utilization: 1, resets_at: RESET_ISO }, seven_day: { utilization: 0.6, resets_at: RESET_ISO } }), {
      five_hour: { percent: 1, resetsAt: RESET * 1000 },
      seven_day: { percent: 1, resetsAt: RESET * 1000 },
    });
  });
});

it("the details name each window, its use and its reset time", () => {
  const window = { percent: 4, resetsAt: RESET * 1000 };
  const [session, week, ...rest] = planLimitDetails({ five_hour: window, seven_day: { ...window, percent: 0 }, plan: "claude", warning: false });
  assert.match(session!, /^5-hour limit: 4% used, resets .*\d/);
  assert.match(week!, /^Weekly limit: 0% used, resets .*\d/);
  assert.deepEqual(rest, []);
});

describe("bad data", () => {
  for (const [name, info] of [
    ["no info", undefined],
    ["no unifiedWindows", { status: "allowed", utilization: 0.5, resetsAt: RESET }],
    ["a text", { unifiedWindows: "five_hour" }],
    ["null windows", { unifiedWindows: { five_hour: null } }],
    ["a text as utilization", { unifiedWindows: { five_hour: { utilization: "0.04", resetsAt: RESET } } }],
    ["a negative utilization", { unifiedWindows: { five_hour: { utilization: -1, resetsAt: RESET } } }],
    ["no reset time", { unifiedWindows: { five_hour: { utilization: 0.04 } } }],
  ] as const) {
    it(`gives nothing for ${name}`, () => assert.equal(windowsFromEvent(info), undefined));
  }

  it("keeps the good window next to a bad one", () => {
    assert.deepEqual(Object.keys(windowsFromEvent({ unifiedWindows: { ...EVENT.unifiedWindows, five_hour: {} } })!), ["seven_day"]);
  });

  it("gives nothing for a usage window that has not started", () => {
    assert.equal(windowsFromUsage({ five_hour: { utilization: 0, resets_at: null } }), undefined);
  });
});

describe("the account", () => {
  it("is the same for the same login and different for another organization", () => {
    const key = accountKey({ email: "a@example.com", organization: "A" });
    assert.equal(key, accountKey({ email: "a@example.com", organization: "A" }));
    assert.notEqual(key, accountKey({ email: "a@example.com", organization: "B" }));
    assert.doesNotMatch(key!, /example/);
  });

  it("is unknown with a token", () => {
    assert.equal(accountKey({ tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" }), undefined);
  });
});

describe("the usage request", () => {
  it("sends no prompt and closes the process", async () => {
    const claude = createFakeClaude([]);
    claude.login.account = { email: "a@example.com" };
    claude.login.usage = async () => ({ rate_limits: { five_hour: { utilization: 5, resets_at: RESET_ISO } } });
    const usage = await readPlanUsage(claude.query, {});
    assert.deepEqual(usage, { account: accountKey({ email: "a@example.com" }), windows: { five_hour: { percent: 5, resetsAt: RESET * 1000 } } });
    assert.deepEqual([claude.processes[0]!.prompts, claude.processes[0]!.closed], [[], true]);
  });

  it("closes the process when the request fails or is cancelled", async () => {
    const claude = createFakeClaude([]);
    claude.login.usage = async () => { throw new Error("gone"); };
    await assert.rejects(readPlanUsage(claude.query, {}), /gone/);
    claude.login.usage = () => new Promise(() => {});
    const abort = new AbortController();
    const cancelled = assert.rejects(readPlanUsage(claude.query, {}, abort.signal), /cancelled/);
    abort.abort();
    await cancelled;
    assert.deepEqual(claude.processes.map((process) => process.closed), [true, true]);
  });
});

it("an answer reports its limits together with the account of its process", async () => {
  const claude = createFakeClaude([{ text: "hello", limits: EVENT }, { text: "again", limits: {} }]);
  claude.login.account = { email: "a@example.com" };
  const reports: unknown[] = [];
  const sessions = new ClaudeSessions(async () => claude.runtime, {}, { update: (windows, account) => reports.push([windows, account]), reached() {} });
  try {
    const model = { id: "claude-opus-5-6", api: "claude-agent-sdk", provider: "claude-sdk", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<Api>;
    for (const content of ["one", "two"]) {
      const answer = await sessions.stream(model, { messages: [{ role: "user", content, timestamp: 1 }] }).result();
      assert.equal(answer.stopReason, "stop");
    }
    assert.deepEqual(reports, [[windowsFromEvent(EVENT), accountKey(claude.login.account)]]);
  } finally {
    sessions.closeAll();
  }
});
