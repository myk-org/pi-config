/**
 * Unit tests for bounded sibling-completion coalescing in `deliverJobResult` (#1686).
 * Run with: npx tsx --test tests/node/orchestrator/async-delivery-coalesce.test.ts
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
after(() => {
  restoreHome?.();
});

interface SentDelivery {
  message: {
    customType: string;
    content: string;
    display: boolean;
    details?: AsyncAgentResultDetails;
  };
  options?: { triggerTurn?: boolean; deliverAs?: string };
}

function createHarness(options: { coalesceWindowMs?: number } = {}) {
  const cwd = makeTempDir("async-coalesce-runtime-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const events = new EventEmitter();
  const sent: SentDelivery[] = [];
  let rejectedSends = 0;
  let poller: (() => void) | undefined;
  const previousSetInterval = global.setInterval;
  global.setInterval = ((fn: () => void) => {
    poller = fn;
    return { unref() {}, [Symbol.toPrimitive]: () => 0 };
  }) as typeof setInterval;

  const pi = {
    on(event: string, handler: (event: unknown, ctx: any) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool() {},
    registerMessageRenderer() {},
    sendMessage(message: any, sendOptions?: any) {
      if (rejectedSends-- > 0) throw new Error("temporary delivery failure");
      sent.push({ message, options: sendOptions });
    },
    events,
  };

  let api!: ReturnType<typeof registerAsyncAgents>;
  withSubagentChildEnv(undefined, () => {
    api = registerAsyncAgents(pi as any, () => {}, {
      spawnProcess: fakeSpawnProcess(),
      discoverAgents: () => ({ agents: [fakeAgent("worker")] }),
      coalesceWindowMs: options.coalesceWindowMs,
    });
  });

  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      theme: { fg: (_: string, value: string) => value },
      custom: async () => null,
      notify() {},
    },
    sessionManager: { getCwd: () => cwd, getSessionId: () => "coalesce-test" },
  };
  handlers.get("session_start")![0]({}, ctx);

  const resultDir = () =>
    join(
      cwd,
      ".pi",
      "tmp",
      readdirSync(join(cwd, ".pi", "tmp")).find((n) => n.startsWith(`async-results-pid-${process.pid}`))!,
    );

  const triggerPoller = () => {
    assert.ok(poller, "async poller should be registered");
    poller();
  };

  const spawn = (
    agent: string,
    spawnOpts: Parameters<typeof api.spawnAsyncAgent>[4] = {},
  ) => api.spawnAsyncAgent(agent, `task for ${agent}`, cwd, [fakeAgent(agent)], spawnOpts);

  const writeResult = (
    id: string,
    agent: string,
    output: string,
    opts: { success?: boolean; durationMs?: number; exitCode?: number; poll?: boolean } = {},
  ) => {
    const success = opts.success ?? true;
    const durationMs = opts.durationMs ?? 1200;
    const exitCode = opts.exitCode ?? (success ? 0 : 1);
    writeFileSync(
      join(cwd, ".pi", "tmp", id, "status.json"),
      JSON.stringify({ runId: id, state: "running", pid: process.pid }),
    );
    writeFileSync(
      join(resultDir(), `${id}.json`),
      JSON.stringify({ id, agent, task: `task for ${agent}`, success, output, durationMs, exitCode }),
    );
    if (opts.poll !== false) triggerPoller();
  };

  const readStatus = (id: string): Record<string, unknown> => {
    const p = join(cwd, ".pi", "tmp", id, "status.json");
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf-8")) : {};
  };

  const shutdown = () => {
    handlers.get("session_shutdown")![0]({}, ctx);
  };

  const restore = () => {
    try {
      shutdown();
    } finally {
      global.setInterval = previousSetInterval;
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  return {
    cwd,
    ctx,
    api,
    events,
    sent,
    spawn,
    writeResult,
    readStatus,
    resultDir,
    triggerPoller,
    shutdown,
    rejectNextSend: (count = 1) => {
      rejectedSends += count;
    },
    restore,
  };
}

function createFakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

async function eventually(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition did not settle before deadline");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("async delivery sibling-completion coalescing (#1686)", () => {
  it("exports a 1500ms default coalesce window", () => {
    assert.equal(DEFAULT_DELIVERY_COALESCE_MS, 1500);
  });

  it("delivers a single job immediately with 0ms delay", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const job = h.spawn("worker-solo");
      h.writeResult(job.id, "worker-solo", "solo output");
      assert.equal(h.sent.length, 1);
      assert.equal(h.sent[0].message.customType, "async-agent-result");
      assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
      assert.match(h.sent[0].message.content, /worker-solo/);
      assert.match(h.sent[0].message.content, /solo output/);
      assert.equal(h.sent[0].message.details?.coalescedCount, undefined);
      assert.equal(h.readStatus(job.id).delivered, true);
    } finally {
      h.restore();
    }
  });

  it("delivers immediately when only a fireAndForget sibling is still running", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      h.spawn("worker-dream", { fireAndForget: true });
      const visible = h.spawn("worker-visible");
      h.writeResult(visible.id, "worker-visible", "visible output");
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /visible output/);
    } finally {
      h.restore();
    }
  });

  it("combines siblings completing within the coalesce window into one followUp message", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });

      h.writeResult(a.id, "worker-a", "full alpha output", { durationMs: 2_000 });
      assert.equal(h.sent.length, 0);
      assert.notEqual(h.readStatus(a.id).delivered, true);

      h.writeResult(b.id, "worker-b", "full beta failure", { success: false, durationMs: 4_500 });
      assert.equal(h.sent.length, 1);
      const delivery = h.sent[0];
      assert.equal(delivery.message.customType, "async-agent-result");
      assert.deepEqual(delivery.options, { triggerTurn: true, deliverAs: "followUp" });
      assert.match(delivery.message.content, /## Async Agent Result: Alpha ✅ completed/);
      assert.match(delivery.message.content, /full alpha output/);
      assert.match(delivery.message.content, /\n\n---\n\n/);
      assert.match(delivery.message.content, /## Async Agent Result: Beta ❌ failed/);
      assert.match(delivery.message.content, /full beta failure/);

      assert.equal(delivery.message.details?.displayName, "2 async agents");
      assert.equal(delivery.message.details?.status, "failed");
      assert.equal(delivery.message.details?.durationMs, 4_500);
      assert.equal(delivery.message.details?.coalescedCount, 2);
      assert.equal(delivery.message.details?.summaryLine, "✓ Alpha, ✗ Beta");
      assert.equal(h.readStatus(a.id).delivered, true);
      assert.equal(h.readStatus(b.id).delivered, true);
    } finally {
      h.restore();
    }
  });

  it("renders coalesced async-agent-result details in the compact TUI renderer", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });
      h.writeResult(a.id, "worker-a", "full alpha output", { durationMs: 2_000 });
      h.writeResult(b.id, "worker-b", "full beta failure", { success: false, durationMs: 4_500 });
      assert.equal(h.sent.length, 1);
      const delivery = h.sent[0];

      const tuiLines = renderAsyncAgentResultMessage(
        {
          role: "custom",
          customType: "async-agent-result",
          content: delivery.message.content,
          display: true,
          details: delivery.message.details,
          timestamp: Date.now(),
        },
        {
          expanded: false,
          outputPad: 1,
          keyText: () => "ctrl+o",
          keyHint: (_a: any, d: string) => `ctrl+o ${d}`,
        },
        createFakeTheme(),
      ).render(120);
      assert.equal(tuiLines.length, 1);
      assert.match(tuiLines[0], /✗ 2 async agents \(4\.5s\) — ✓ Alpha, ✗ Beta/);
    } finally {
      h.restore();
    }
  });

  it("builds coalesced async-agent-result metadata in the PiDash compact transcript reducer", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });
      h.writeResult(a.id, "worker-a", "full alpha output", { durationMs: 2_000 });
      h.writeResult(b.id, "worker-b", "full beta failure", { success: false, durationMs: 4_500 });
      assert.equal(h.sent.length, 1);
      const delivery = h.sent[0];

      const pidashSummary = buildCompactCustomSummary(
        "async-agent-result",
        delivery.message.content,
        delivery.message.details,
      );
      assert.equal(pidashSummary?.label, "2 async agents");
      assert.equal(pidashSummary?.icon, "✗");
      assert.equal(pidashSummary?.tone, "error");
      assert.equal(pidashSummary?.metaText, "(4.5s)");
      assert.equal(pidashSummary?.summary, "✓ Alpha, ✗ Beta");
    } finally {
      h.restore();
    }
  });

  it("includes kill origin attribution in coalesced compact summaryLine", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });
      h.writeResult(a.id, "worker-a", "alpha done");
      assert.equal(h.sent.length, 0);

      h.api.killAsyncAgent(b.id, "user");
      assert.equal(h.sent.length, 1);
      assert.equal(h.sent[0].message.details?.summaryLine, "✓ Alpha, ✗ Beta (Killed by user)");
      assert.equal(h.sent[0].message.details?.status, "failed");
    } finally {
      h.restore();
    }
  });

  it("flushes buffered siblings early when the last active sibling finishes", () => {
    const h = createHarness({ coalesceWindowMs: 30_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });
      const startedAt = Date.now();

      h.writeResult(a.id, "worker-a", "alpha done");
      assert.equal(h.sent.length, 0);

      h.writeResult(b.id, "worker-b", "beta done");
      assert.equal(h.sent.length, 1);
      assert.ok(Date.now() - startedAt < 5_000, "last sibling must flush without waiting for coalesceWindowMs");
      assert.match(h.sent[0].message.content, /alpha done/);
      assert.match(h.sent[0].message.content, /beta done/);
    } finally {
      h.restore();
    }
  });

  it("flushes buffered siblings when the bounded coalesce timer expires while a slow sibling keeps running", async () => {
    const h = createHarness({ coalesceWindowMs: 60 });
    try {
      const a = h.spawn("worker-a", { name: "FastA" });
      const b = h.spawn("worker-b", { name: "FastB" });
      const slow = h.spawn("worker-slow", { name: "SlowC" });

      h.writeResult(a.id, "worker-a", "fast A done");
      h.writeResult(b.id, "worker-b", "fast B done");
      assert.equal(h.sent.length, 0);

      await eventually(() => h.sent.length === 1);
      assert.match(h.sent[0].message.content, /fast A done/);
      assert.match(h.sent[0].message.content, /fast B done/);
      assert.doesNotMatch(h.sent[0].message.content, /SlowC/);
      assert.equal(h.sent[0].message.details?.coalescedCount, 2);

      // Slow sibling finishes later alone -> immediate 0ms delivery
      h.writeResult(slow.id, "worker-slow", "slow C done");
      assert.equal(h.sent.length, 2);
      assert.match(h.sent[1].message.content, /slow C done/);
      assert.equal(h.sent[1].message.details?.coalescedCount, undefined);
    } finally {
      h.restore();
    }
  });

  it("flushes buffered siblings early when the last remaining active sibling is a quiet [NOOP] cron", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const quiet = h.spawn("worker", { name: "Cron: Check", cronTaskId: "cron-1", quietOnNoop: true });
      const cronEvents: any[] = [];
      h.events.on("cron:run-completed", (ev) => cronEvents.push(ev));

      h.writeResult(a.id, "worker-a", "alpha output");
      assert.equal(h.sent.length, 0);

      // Quiet [NOOP] completes and suppresses its own followUp -> Alpha flushes immediately
      h.writeResult(quiet.id, "worker", "[NOOP] nothing changed");
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /alpha output/);
      assert.doesNotMatch(h.sent[0].message.content, /nothing changed/);
      assert.equal(cronEvents.length, 1);
      assert.equal(cronEvents[0].cronTaskId, "cron-1");
    } finally {
      h.restore();
    }
  });

  it("preserves late-reviewer warnings when a late result coalesces with a sibling", async () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const lateReviewer = h.spawn("code-reviewer-quality");
      writeFileSync(
        join(h.cwd, ".pi", "tmp", lateReviewer.id, "status.json"),
        JSON.stringify({
          runId: lateReviewer.id,
          agent: "code-reviewer-quality",
          state: "complete",
          startedAt: Date.now() - 60_000,
          lastUpdate: Date.now() - 60_000,
        }),
      );
      h.triggerPoller();
      await eventually(() => h.sent.length === 1);

      const sibling = h.spawn("worker", { name: "Sibling" });
      writeFileSync(
        join(h.resultDir(), `${lateReviewer.id}.json`),
        JSON.stringify({
          id: lateReviewer.id,
          agent: "code-reviewer-quality",
          task: "review",
          success: true,
          output: JSON.stringify({ findings: [{ issue: "x" }] }),
          durationMs: 500,
          exitCode: 0,
        }),
      );
      h.triggerPoller();
      assert.equal(h.sent.length, 1);

      h.writeResult(sibling.id, "worker", "sibling done");
      assert.equal(h.sent.length, 2);
      const combined = h.sent[1].message;
      assert.match(combined.content, /AFTER the delivery timeout/);
      assert.match(combined.content, /sibling done/);
      assert.equal(combined.details?.late, true);
      assert.match(combined.details?.warning ?? "", /late reviewer unapplied/);
    } finally {
      h.restore();
    }
  });

  it("emits cron:run-completed for a cron job delivered in a coalesced batch", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const cronEvents: any[] = [];
      h.events.on("cron:run-completed", (ev) => cronEvents.push(ev));

      const cronJob = h.spawn("worker", { name: "Cron: Audit", cronTaskId: "cron-audit" });
      const sibling = h.spawn("worker-b", { name: "Beta" });

      h.writeResult(cronJob.id, "worker", "audit complete");
      assert.equal(h.sent.length, 0);
      assert.equal(cronEvents.length, 0);

      h.writeResult(sibling.id, "worker-b", "beta complete");
      assert.equal(h.sent.length, 1);
      assert.equal(cronEvents.length, 1);
      assert.equal(cronEvents[0].cronTaskId, "cron-audit");
      assert.equal(cronEvents[0].isError, false);
    } finally {
      h.restore();
    }
  });

  it("fires onComplete hooks for each job after coalesced sendMessage succeeds", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const hooks: string[] = [];
      const a = h.spawn("worker-a", { name: "Alpha", onComplete: (r) => hooks.push(`a:${r.text}`) });
      const b = h.spawn("worker-b", { name: "Beta", onComplete: (r) => hooks.push(`b:${r.text}`) });

      h.writeResult(a.id, "worker-a", "alpha text");
      assert.equal(hooks.length, 0);

      h.writeResult(b.id, "worker-b", "beta text");
      assert.equal(h.sent.length, 1);
      assert.deepEqual(hooks, ["a:alpha text", "b:beta text"]);
    } finally {
      h.restore();
    }
  });

  it("replaces a buffered empty fallback when the real result file arrives during the coalesce window", async () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const hooks: string[] = [];
      const fallbackJob = h.spawn("code-reviewer-quality", {
        onComplete: (r) => hooks.push(r.text),
        chain: { steps: [{ agent: "code-reviewer-quality", task: "review" }], index: 0, previous: "" },
      });
      const sibling = h.spawn("worker-b", { name: "Sibling" });

      // Stale terminal status with no result file exceeds phantom timeout -> buffers empty fallback while sibling runs
      writeFileSync(
        join(h.cwd, ".pi", "tmp", fallbackJob.id, "status.json"),
        JSON.stringify({
          runId: fallbackJob.id,
          agent: "code-reviewer-quality",
          state: "complete",
          startedAt: Date.now() - 60_000,
          lastUpdate: Date.now() - 60_000,
        }),
      );
      h.triggerPoller();
      // Wait for waitForResultFiles(2000ms) inside deliverJobResult to finish buffering the empty fallback
      await new Promise((r) => setTimeout(r, 2_200));
      assert.equal(h.sent.length, 0);
      assert.equal(hooks.length, 0);

      // Real result file arrives during the coalesce window -> must replace the buffered empty fallback
      writeFileSync(
        join(h.resultDir(), `${fallbackJob.id}.json`),
        JSON.stringify({
          id: fallbackJob.id,
          agent: "code-reviewer-quality",
          task: "review",
          success: true,
          output: "real reviewer findings",
          durationMs: 700,
          exitCode: 0,
        }),
      );
      h.triggerPoller();
      assert.equal(h.sent.length, 0);

      // Sibling finishes -> combined flush carries the REAL output (not empty fallback) and fires hook
      h.writeResult(sibling.id, "worker-b", "sibling ok");
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /real reviewer findings/);
      assert.match(h.sent[0].message.content, /sibling ok/);
      assert.equal(h.readStatus(fallbackJob.id).delivered, true);
      assert.equal(h.readStatus(fallbackJob.id).deliveredWithoutResult, undefined);
      assert.deepEqual(hooks, ["real reviewer findings"]);
    } finally {
      h.restore();
    }
  });

  it("coalesces two jobs marked terminal on the same poller tick into one followUp message", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      const b = h.spawn("worker-b", { name: "Beta" });

      // Both processes exit as zombies with result files before a single poller tick runs
      writeFileSync(
        join(h.cwd, ".pi", "tmp", a.id, "status.json"),
        JSON.stringify({ runId: a.id, state: "running", pid: 999_999_991 }),
      );
      writeFileSync(
        join(h.resultDir(), `${a.id}.json`),
        JSON.stringify({ id: a.id, agent: "worker-a", task: "a", success: true, output: "zombie alpha", durationMs: 300, exitCode: 0 }),
      );
      writeFileSync(
        join(h.cwd, ".pi", "tmp", b.id, "status.json"),
        JSON.stringify({ runId: b.id, state: "running", pid: 999_999_992 }),
      );
      writeFileSync(
        join(h.resultDir(), `${b.id}.json`),
        JSON.stringify({ id: b.id, agent: "worker-b", task: "b", success: true, output: "zombie beta", durationMs: 400, exitCode: 0 }),
      );

      h.triggerPoller();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /zombie alpha/);
      assert.match(h.sent[0].message.content, /zombie beta/);
      assert.equal(h.sent[0].message.details?.coalescedCount, 2);
    } finally {
      h.restore();
    }
  });

  it("keeps delivered=false when sendMessage fails so reconciliation retries cleanly", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const hooks: string[] = [];
      const cronEvents: any[] = [];
      h.events.on("cron:run-completed", (ev) => cronEvents.push(ev));

      const a = h.spawn("worker-a", {
        name: "Alpha",
        cronTaskId: "cron-a",
        onComplete: (r) => hooks.push(`a:${r.text}`),
      });
      const b = h.spawn("worker-b", {
        name: "Beta",
        onComplete: (r) => hooks.push(`b:${r.text}`),
      });

      h.writeResult(a.id, "worker-a", "alpha body");
      assert.equal(h.sent.length, 0);

      // Last sibling triggers immediate coalesced flush -> sendMessage throws!
      // Reconciliation sweep in the SAME poller tick retries the coalesced batch once more;
      // reject both attempts so we observe the post-failure state before the next poll succeeds.
      h.rejectNextSend(2);
      h.writeResult(b.id, "worker-b", "beta body");
      assert.equal(h.sent.length, 0);
      assert.notEqual(h.readStatus(a.id).delivered, true);
      assert.notEqual(h.readStatus(b.id).delivered, true);
      assert.equal(hooks.length, 0);
      assert.equal(cronEvents.length, 0);

      // Next poll tick retries both undelivered jobs together in one coalesced followUp
      h.triggerPoller();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /alpha body/);
      assert.match(h.sent[0].message.content, /beta body/);
      assert.equal(h.readStatus(a.id).delivered, true);
      assert.equal(h.readStatus(b.id).delivered, true);
      assert.equal(cronEvents.length, 1);
      assert.equal(cronEvents[0].cronTaskId, "cron-a");
      assert.deepEqual(hooks.sort(), ["a:alpha body", "b:beta body"]);
    } finally {
      h.restore();
    }
  });

  it("flushes buffered deliveries cleanly on session_shutdown before clearing live context", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      h.spawn("worker-b", { name: "StillRunning" });

      h.writeResult(a.id, "worker-a", "buffered before shutdown");
      assert.equal(h.sent.length, 0);
      assert.notEqual(h.readStatus(a.id).delivered, true);

      h.shutdown();
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].message.content, /buffered before shutdown/);
      assert.equal(h.readStatus(a.id).delivered, true);
    } finally {
      h.restore();
    }
  });

  it("does not mark buffered jobs delivered on session_shutdown when context is already stale", () => {
    const h = createHarness({ coalesceWindowMs: 10_000 });
    try {
      const a = h.spawn("worker-a", { name: "Alpha" });
      h.spawn("worker-b", { name: "StillRunning" });

      h.writeResult(a.id, "worker-a", "preserve across reload");
      assert.equal(h.sent.length, 0);

      // Simulate stale ctx before shutdown
      Object.defineProperty(h.ctx, "mode", { get: () => { throw new Error("ctx inactive"); } });
      h.shutdown();
      assert.equal(h.sent.length, 0);
      assert.notEqual(h.readStatus(a.id).delivered, true);
    } finally {
      h.restore();
    }
  });
});
