/**
 * Unit tests for bounded sibling-completion coalescing in `deliverJobResult` (#1686).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_DELIVERY_COALESCE_MS,
  registerAsyncAgents,
  renderAsyncAgentResultMessage,
  type AsyncAgentResultDetails,
} from "../../../extensions/orchestrator/async-agents.js";
import { buildCompactCustomSummary } from "../../../extensions/shared/pidash-transcript-reducer.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("async-coalesce-home-"));
  setGlobalSessionId("async-delivery-coalesce-test");
});
after(() => { restoreHome?.(); });

interface SentDelivery {
  message: { customType: string; content: string; display: boolean; details?: AsyncAgentResultDetails };
  options?: { triggerTurn?: boolean; deliverAs?: string };
}

function createHarness(options: { coalesceWindowMs?: number; onCommandFinished?: (run: { command: string; failed: boolean }) => string } = {}) {
  const cwd = makeTempDir("async-coalesce-runtime-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const events = new EventEmitter();
  const sent: SentDelivery[] = [];
  let rejectedSends = 0;
  let poller: (() => void) | undefined;
  const previousSetInterval = global.setInterval;
  global.setInterval = ((fn: () => void) => { poller = fn; return { unref() {}, [Symbol.toPrimitive]: () => 0 }; }) as typeof setInterval;

  const pi = {
    on(event: string, h: (e: unknown, c: any) => void) { handlers.set(event, [...(handlers.get(event) ?? []), h]); },
    registerCommand() {}, registerTool() {}, registerMessageRenderer() {},
    sendMessage(message: any, sendOptions?: any) { if (rejectedSends > 0) { rejectedSends--; throw new Error("temp fail"); } sent.push({ message, options: sendOptions }); },
    events,
  };
  let api!: ReturnType<typeof registerAsyncAgents>;
  const register = () => withSubagentChildEnv(undefined, () => {
    api = registerAsyncAgents(pi as any, () => {}, { spawnProcess: fakeSpawnProcess(), discoverAgents: () => ({ agents: [fakeAgent("worker")] }), coalesceWindowMs: options.coalesceWindowMs, onCommandFinished: options.onCommandFinished });
  });
  register();
  const ctx = {
    cwd, hasUI: true,
    ui: { theme: { fg: (_: string, v: string) => v }, custom: async () => null, notify() {} },
    sessionManager: { getCwd: () => cwd, getSessionId: () => "coalesce-test" },
  };
  handlers.get("session_start")![0]({}, ctx);
  const resultDir = () => join(cwd, ".pi", "tmp", readdirSync(join(cwd, ".pi", "tmp")).find((n) => n.startsWith(`async-results-pid-${process.pid}`))!);
  const triggerPoller = () => { assert.ok(poller); poller(); };
  const spawn = (agent: string, spawnOpts: Parameters<typeof api.spawnAsyncAgent>[4] = {}) => api.spawnAsyncAgent(agent, `task for ${agent}`, cwd, [fakeAgent(agent)], spawnOpts);
  const writeResult = (id: string, agent: string, output: string, opts: { success?: boolean; durationMs?: number; poll?: boolean } = {}) => {
    const success = opts.success ?? true;
    writeFileSync(join(cwd, ".pi", "tmp", id, "status.json"), JSON.stringify({ runId: id, state: "running", pid: process.pid }));
    writeFileSync(join(resultDir(), `${id}.json`), JSON.stringify({ id, agent, task: `task for ${agent}`, success, output, durationMs: opts.durationMs ?? 1200, exitCode: success ? 0 : 1 }));
    if (opts.poll !== false) triggerPoller();
  };
  const readStatus = (id: string): Record<string, unknown> => { const p = join(cwd, ".pi", "tmp", id, "status.json"); return existsSync(p) ? JSON.parse(readFileSync(p, "utf-8")) : {}; };
  const reload = () => {
    handlers.get("session_shutdown")![0]({ reason: "reload" }, ctx);
    handlers.clear();
    register();
    handlers.get("session_start")![0]({ reason: "reload" }, ctx);
  };
  const shutdown = () => handlers.get("session_shutdown")![0]({}, ctx);
  return {
    cwd, ctx, api, events, sent, spawn, writeResult, readStatus, resultDir, triggerPoller, shutdown, reload,
    rejectNextSend: (count = 1) => { rejectedSends += count; },
    restore: () => { try { shutdown(); } finally { global.setInterval = previousSetInterval; rmSync(cwd, { recursive: true, force: true }); } },
  };
}

const fakeTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t, underline: (t: string) => t, strikethrough: (t: string) => t } as unknown as Theme;

async function eventually(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const dl = Date.now() + timeoutMs;
  while (!predicate()) { assert.ok(Date.now() < dl, "timed out"); await new Promise((r) => setTimeout(r, 10)); }
}

describe("async delivery sibling-completion coalescing (#1686)", () => {
  it("delivers solo jobs immediately even when a fireAndForget sibling is running", () => {
    assert.equal(DEFAULT_DELIVERY_COALESCE_MS, 1500);
    const hSolo = createHarness({ coalesceWindowMs: 10_000 });
    try {
      hSolo.spawn("worker-dream", { fireAndForget: true });
      const solo = hSolo.spawn("worker-solo");
      hSolo.writeResult(solo.id, "worker-solo", "solo output");
      assert.equal(hSolo.sent.length, 1);
      assert.equal(hSolo.sent[0].message.details?.coalescedCount, undefined);
      assert.equal(hSolo.readStatus(solo.id).delivered, true);
    } finally { hSolo.restore(); }
  });

  it("coalesces finished siblings with TUI/PiDash metadata, cron events, onComplete hooks, and kill attribution", () => {
    const h = createHarness({ coalesceWindowMs: 30_000 });
    try {
      const hooks: string[] = [];
      const cronEvents: any[] = [];
      h.events.on("cron:run-completed", (ev) => cronEvents.push(ev));
      const a = h.spawn("worker-a", { name: "Alpha", cronTaskId: "cron-a", onComplete: (r) => hooks.push(`a:${r.text}`) });
      const b = h.spawn("worker-b", { name: "Beta", onComplete: (r) => hooks.push(`b:${r.text}`) });

      h.writeResult(a.id, "worker-a", "full alpha output", { durationMs: 2_000 });
      assert.equal(h.sent.length, 0);
      assert.equal(hooks.length, 0);
      assert.equal(cronEvents.length, 0);

      h.writeResult(b.id, "worker-b", "full beta failure", { success: false, durationMs: 4_500 });
      assert.equal(h.sent.length, 1);
      const del = h.sent[0];
      assert.equal(del.message.details?.coalescedCount, 2);
      assert.equal(del.message.details?.summaryLine, "✓ Alpha, ✗ Beta");
      assert.equal(cronEvents.length, 1);
      assert.deepEqual(hooks, ["a:full alpha output", "b:full beta failure"]);

      const tuiLines = renderAsyncAgentResultMessage({ role: "custom", customType: "async-agent-result", content: del.message.content, display: true, details: del.message.details, timestamp: 1 }, { expanded: false, outputPad: 1, keyText: () => "ctrl+o", keyHint: (_a: any, d: string) => `ctrl+o ${d}` }, fakeTheme).render(120);
      assert.match(tuiLines[0], /✗ 2 async agents \(4\.5s\) — ✓ Alpha, ✗ Beta/);
      const pidash = buildCompactCustomSummary("async-agent-result", del.message.content, del.message.details);
      assert.equal(pidash?.label, "2 async agents");
      assert.equal(pidash?.summary, "✓ Alpha, ✗ Beta");

      const c = h.spawn("worker-c", { name: "Gamma" });
      const d = h.spawn("worker-d", { name: "Delta" });
      h.writeResult(c.id, "worker-c", "gamma done");
      h.api.killAsyncAgent(d.id, "user");
      assert.equal(h.sent[1].message.details?.summaryLine, "✓ Gamma, ✗ Delta (Killed by user)");
    } finally { h.restore(); }
  });

  it("starts no turn for a finished middle chain step or a job the parent stopped itself, and one for everything else", () => {
    const h = createHarness({ coalesceWindowMs: 0 });
    try {
      const steps = ["worker-1", "worker-2"].map((agent) => ({ agent, task: "t" }));
      const hooks: string[] = [];
      const step = (index: number) => h.spawn(`worker-${index + 1}`, { onComplete: (r) => hooks.push(r.text), chain: { steps, index, previous: "" } });
      const turns = () => h.sent.map((s) => s.options?.triggerTurn);

      h.writeResult(step(0).id, "worker-1", "first");
      assert.match(h.sent[0].message.content, /first/);
      assert.deepEqual(hooks, ["first"]);
      h.writeResult(step(1).id, "worker-2", "last");
      h.writeResult(step(0).id, "worker-1", "broken", { success: false });
      h.writeResult(h.spawn("worker-solo").id, "worker-solo", "solo");
      h.api.killAsyncAgent(h.spawn("worker-x").id, "orchestrator");
      h.api.killAsyncAgent(h.spawn("worker-y").id, "user");
      assert.deepEqual(turns(), [false, true, true, true, false, true]);
    } finally { h.restore(); }
  });

  it("starts a turn for a combined message only when one of its results needs it", () => {
    const h = createHarness({ coalesceWindowMs: 30_000 });
    try {
      const steps = ["worker-1", "worker-2"].map((agent) => ({ agent, task: "t" }));
      const middle = () => h.spawn("worker-1", { onComplete: () => {}, chain: { steps, index: 0, previous: "" } });
      const [a, b, c] = [middle(), middle(), middle()];
      h.writeResult(a.id, "worker-1", "first", { poll: false });
      h.writeResult(b.id, "worker-1", "second", { poll: false });
      h.writeResult(c.id, "worker-1", "third");
      const solo = h.spawn("worker-solo");
      const last = middle();
      h.writeResult(last.id, "worker-1", "fourth");
      h.writeResult(solo.id, "worker-solo", "solo");
      assert.deepEqual(h.sent.map((s) => [s.message.details?.coalescedCount, s.options?.triggerTurn]), [[3, false], [2, true]]);
    } finally { h.restore(); }
  });

  it("delivers a group that is waited for in one message, together with any message that goes out before", () => {
    const h = createHarness({ coalesceWindowMs: 0 });
    try {
      const counts = () => h.sent.map((s) => s.message.details?.coalescedCount ?? 1);
      const group = { groupId: "g", together: true };
      const [a, b, c] = ["worker-a", "worker-b", "worker-c"].map((agent) => h.spawn(agent, group));
      h.writeResult(a!.id, "worker-a", "a");
      h.writeResult(b!.id, "worker-b", "b", { success: false });
      assert.deepEqual(counts(), []);
      h.writeResult(c!.id, "worker-c", "c");
      assert.deepEqual(counts(), [3]);

      const [d, e] = ["worker-d", "worker-e"].map((agent) => h.spawn(agent, { groupId: "h", together: true }));
      h.writeResult(d!.id, "worker-d", "d");
      h.writeResult(h.spawn("worker-other").id, "worker-other", "other");
      assert.deepEqual(counts(), [3, 2]);
      h.writeResult(e!.id, "worker-e", "e");
      assert.deepEqual(counts(), [3, 2, 1]);
    } finally { h.restore(); }
  });

  it("still delivers a group in one message after a reload", () => {
    const h = createHarness({ coalesceWindowMs: 0 });
    try {
      const [a, b] = ["worker-a", "worker-b"].map((agent) => h.spawn(agent, { groupId: "g", together: true }));
      for (const [job, agent] of [[a!, "worker-a"], [b!, "worker-b"]] as const) {
        writeFileSync(join(h.cwd, ".pi", "tmp", job.id, "status.json"), JSON.stringify({ runId: job.id, agent, state: "running", pid: process.pid, startedAt: Date.now() }));
      }
      h.reload();
      h.writeResult(a!.id, "worker-a", "a");
      assert.equal(h.sent.length, 0);
      h.writeResult(b!.id, "worker-b", "b");
      assert.deepEqual(h.sent.map((s) => s.message.details?.coalescedCount), [2]);
    } finally { h.restore(); }
  });

  it("does not make a single job wait for unrelated ones", () => {
    const h = createHarness({ coalesceWindowMs: 0 });
    try {
      h.spawn("worker-other");
      h.writeResult(h.spawn("worker-a", { together: true }).id, "worker-a", "a");
      assert.equal(h.sent.length, 1);
    } finally { h.restore(); }
  });

  it("does not let a waiting group hold back the short window of another result", async () => {
    const h = createHarness({ coalesceWindowMs: 20 });
    try {
      const [a] = ["worker-a", "worker-b"].map((agent) => h.spawn(agent, { groupId: "g", together: true }));
      h.writeResult(a!.id, "worker-a", "a");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(h.sent.length, 0);
      h.writeResult(h.spawn("worker-other").id, "worker-other", "other");
      await eventually(() => h.sent.length === 1);
    } finally { h.restore(); }
  });

  it("runs the finish step of a background command once, also when its first delivery fails", () => {
    const runs: Array<{ command: string; failed: boolean }> = [];
    const h = createHarness({ coalesceWindowMs: 0, onCommandFinished: ({ command, failed }) => { runs.push({ command, failed }); return "rule note"; } });
    try {
      const job = h.spawn("background-command", { command: "make test" });
      h.rejectNextSend();
      h.writeResult(job.id, "background-command", "Exit code: 1", { success: false });
      h.triggerPoller();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /Exit code: 1\nrule note/);
      assert.deepEqual(runs, [{ command: "task for background-command", failed: true }]);
    } finally { h.restore(); }
  });

  it("flushes on bounded timer expiry, quiet [NOOP] cron completion, and same-tick zombie terminals", async () => {
    // 1. Bounded timer expiry while slow sibling runs
    const hTimer = createHarness({ coalesceWindowMs: 60 });
    try {
      const a = hTimer.spawn("worker-a", { name: "FastA" });
      const b = hTimer.spawn("worker-b", { name: "FastB" });
      const slow = hTimer.spawn("worker-slow", { name: "SlowC" });
      hTimer.writeResult(a.id, "worker-a", "fast A");
      hTimer.writeResult(b.id, "worker-b", "fast B");
      await eventually(() => hTimer.sent.length === 1);
      assert.equal(hTimer.sent[0].message.details?.coalescedCount, 2);
      hTimer.writeResult(slow.id, "worker-slow", "slow C");
      assert.equal(hTimer.sent.length, 2);
      assert.equal(hTimer.sent[1].message.details?.coalescedCount, undefined);
    } finally { hTimer.restore(); }

    // 2. Quiet [NOOP] cron flushes remaining buffered sibling without leaking [NOOP] text; same-tick zombies coalesce
    const hQuiet = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = hQuiet.spawn("worker-a", { name: "Alpha" });
      const quiet = hQuiet.spawn("worker", { name: "Cron", cronTaskId: "cron-1", quietOnNoop: true });
      hQuiet.writeResult(a.id, "worker-a", "alpha output");
      hQuiet.writeResult(quiet.id, "worker", "[NOOP] nothing changed");
      assert.equal(hQuiet.sent.length, 1);
      assert.match(hQuiet.sent[0].message.content, /alpha output/);
      assert.doesNotMatch(hQuiet.sent[0].message.content, /nothing changed/);

      const z1 = hQuiet.spawn("worker-a", { name: "Z1" });
      const z2 = hQuiet.spawn("worker-b", { name: "Z2" });
      writeFileSync(join(hQuiet.cwd, ".pi", "tmp", z1.id, "status.json"), JSON.stringify({ runId: z1.id, state: "running", pid: 999_999_991 }));
      writeFileSync(join(hQuiet.resultDir(), `${z1.id}.json`), JSON.stringify({ id: z1.id, agent: "worker-a", task: "a", success: true, output: "z-alpha", durationMs: 300, exitCode: 0 }));
      writeFileSync(join(hQuiet.cwd, ".pi", "tmp", z2.id, "status.json"), JSON.stringify({ runId: z2.id, state: "running", pid: 999_999_992 }));
      writeFileSync(join(hQuiet.resultDir(), `${z2.id}.json`), JSON.stringify({ id: z2.id, agent: "worker-b", task: "b", success: true, output: "z-beta", durationMs: 400, exitCode: 0 }));
      hQuiet.triggerPoller();
      assert.equal(hQuiet.sent.length, 2);
      assert.equal(hQuiet.sent[1].message.details?.coalescedCount, 2);
    } finally { hQuiet.restore(); }
  });

  it("preserves late-reviewer warning and replaces buffered empty fallback when real result arrives in window", async () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      // 1. Late reviewer coalescing preserves warning
      const lateRev = h.spawn("code-reviewer-quality");
      writeFileSync(join(h.cwd, ".pi", "tmp", lateRev.id, "status.json"), JSON.stringify({ runId: lateRev.id, agent: "code-reviewer-quality", state: "complete", startedAt: Date.now() - 60_000, lastUpdate: Date.now() - 60_000 }));
      h.triggerPoller();
      await eventually(() => h.sent.length === 1);

      const sib1 = h.spawn("worker", { name: "Sib1" });
      writeFileSync(join(h.resultDir(), `${lateRev.id}.json`), JSON.stringify({ id: lateRev.id, agent: "code-reviewer-quality", task: "review", success: true, output: JSON.stringify({ findings: [{ issue: "x" }] }), durationMs: 500, exitCode: 0 }));
      h.triggerPoller();
      h.writeResult(sib1.id, "worker", "sib1 done");
      assert.equal(h.sent[1].message.details?.late, true);
      assert.match(h.sent[1].message.details?.warning ?? "", /late reviewer unapplied/);

      // 2. Buffered empty fallback replaced by late real result file before flush
      const hooks: string[] = [];
      const fb = h.spawn("code-reviewer-quality", { onComplete: (r) => hooks.push(r.text), chain: { steps: [{ agent: "code-reviewer-quality", task: "r" }], index: 0, previous: "" } });
      const sib2 = h.spawn("worker-b", { name: "Sib2" });
      writeFileSync(join(h.cwd, ".pi", "tmp", fb.id, "status.json"), JSON.stringify({ runId: fb.id, agent: "code-reviewer-quality", state: "complete", startedAt: Date.now() - 60_000, lastUpdate: Date.now() - 60_000 }));
      h.triggerPoller();
      await new Promise((r) => setTimeout(r, 2_200));
      writeFileSync(join(h.resultDir(), `${fb.id}.json`), JSON.stringify({ id: fb.id, agent: "code-reviewer-quality", task: "r", success: true, output: "real findings", durationMs: 700, exitCode: 0 }));
      h.triggerPoller();
      h.writeResult(sib2.id, "worker-b", "sib2 ok");
      assert.match(h.sent[2].message.content, /real findings/);
      assert.deepEqual(hooks, ["real findings"]);
    } finally { h.restore(); }
  });

  it("retries cleanly on sendMessage failure and flushes on live shutdown (but not stale-ctx shutdown)", () => {
    // 1. sendMessage failure preserves delivered=false and retries on next poller tick
    const hRetry = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const hooks: string[] = [];
      const a = hRetry.spawn("worker-a", { name: "Alpha", onComplete: (r) => hooks.push(`a:${r.text}`) });
      const b = hRetry.spawn("worker-b", { name: "Beta", onComplete: (r) => hooks.push(`b:${r.text}`) });
      hRetry.writeResult(a.id, "worker-a", "alpha");
      hRetry.rejectNextSend(2);
      hRetry.writeResult(b.id, "worker-b", "beta");
      assert.equal(hRetry.sent.length, 0);
      assert.notEqual(hRetry.readStatus(a.id).delivered, true);

      hRetry.triggerPoller();
      assert.equal(hRetry.sent.length, 1);
      assert.equal(hRetry.readStatus(a.id).delivered, true);
      assert.deepEqual(hooks.sort(), ["a:alpha", "b:beta"]);
    } finally { hRetry.restore(); }

    // 2. Live shutdown flushes buffered deliveries; stale-ctx shutdown preserves delivered=false
    const hLive = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = hLive.spawn("worker-a", { name: "Alpha" });
      hLive.spawn("worker-b", { name: "Still" });
      hLive.writeResult(a.id, "worker-a", "buffered");
      hLive.shutdown();
      assert.equal(hLive.sent.length, 1);
      assert.equal(hLive.readStatus(a.id).delivered, true);
    } finally { hLive.restore(); }

    const hStale = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = hStale.spawn("worker-a", { name: "Alpha" });
      hStale.spawn("worker-b", { name: "Still" });
      hStale.writeResult(a.id, "worker-a", "preserve");
      Object.defineProperty(hStale.ctx, "mode", { get: () => { throw new Error("ctx inactive"); } });
      hStale.shutdown();
      assert.equal(hStale.sent.length, 0);
      assert.notEqual(hStale.readStatus(a.id).delivered, true);
    } finally { hStale.restore(); }
  });
});
