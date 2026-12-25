/** Cron pre-check: an unchanged result costs no worker, and no change or problem is lost (#2095). */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { runCronPrecheck, type CronPrecheckResult } from "../../../extensions/orchestrator/cron-precheck.js";
import { registerCron } from "../../../extensions/orchestrator/cron.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

let cwd: string;
let cleanup: Array<() => void> = [];
beforeEach(() => {
  cwd = makeTempDir("cron-precheck-");
  setGlobalSettingsPath(path.join(cwd, "global-settings.json"));
  clearSettingsCache();
});
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
  setGlobalSettingsPath(null);
  clearSettingsCache();
});

const hash = (value: string): CronPrecheckResult => ({ ok: true, hash: value, output: value });

function harness() {
  const handlers = new Map<string, Function>();
  const listeners = new Map<string, Function>();
  const timers: Array<{ fn: Function; cleared?: boolean }> = [];
  const spawned: string[] = [];
  const notices: string[] = [];
  const sent: string[] = [];
  const state = { result: hash("a") as CronPrecheckResult, now: 1_000_000, during: undefined as (() => Promise<unknown>) | undefined };
  const original = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, setInterval: global.setInterval, clearInterval: global.clearInterval, now: Date.now };
  Date.now = () => state.now;
  (global as any).setTimeout = (fn: Function) => { const timer = { fn, unref() {} }; timers.push(timer); return timer; };
  (global as any).clearTimeout = (timer: any) => { if (timer) timer.cleared = true; };
  (global as any).setInterval = () => ({ unref() {} });
  (global as any).clearInterval = () => {};
  let tool: any;
  const pi: any = {
    events: { emit() {}, on: (event: string, fn: Function) => listeners.set(event, fn) },
    on: (event: string, fn: Function) => handlers.set(event, fn),
    registerTool: (spec: any) => { tool = spec; },
    registerCommand() {},
    sendUserMessage() {},
    sendMessage: (message: any) => { sent.push(message.content.split("\n").slice(3).join("|")); },
  };
  let cron!: ReturnType<typeof registerCron>;
  withSubagentChildEnv(undefined, () => {
    cron = registerCron(
      pi,
      (_agent: string, prompt: string) => { spawned.push(prompt); return { id: `run-${spawned.length}` }; },
      { runPrecheck: async () => { await state.during?.(); return state.result; } },
    );
  });
  handlers.get("session_start")!({}, { cwd, mode: "interactive", hasUI: false, ui: { notify: (text: string) => notices.push(text) }, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "precheck" } });
  cleanup.push(() => {
    handlers.get("session_shutdown")!({ reason: "quit" });
    global.setTimeout = original.setTimeout; global.clearTimeout = original.clearTimeout;
    global.setInterval = original.setInterval; global.clearInterval = original.clearInterval;
    Date.now = original.now;
  });
  const exec = async (params: object): Promise<string> => (await tool.execute("call", params)).content[0].text;
  return {
    state,
    spawned,
    notices,
    sent,
    exec,
    task: () => cron.getCronTasks()[0]!,
    add: () => exec({ action: "add", description: "check", task: "Report new PRs", interval_seconds: 60, quiet_on_noop: true, precheck: "list-prs" }),
    async fire() {
      state.now += 60_000;
      await [...timers].reverse().find((timer) => !timer.cleared)!.fn();
    },
    finish(isError = false) {
      const runId = `run-${spawned.length}`;
      listeners.get("cron:run-completed")!({ cronTaskId: cron.getCronTasks()[0]!.id, runId, startedAt: state.now + 1, text: "done", isError });
    },
  };
}

describe("cron pre-check scheduling", () => {
  it("starts the worker only when the output changed", async () => {
    const h = harness();
    await h.add();
    await h.fire();
    h.finish();
    await h.fire();
    assert.equal(h.spawned.length, 1);
    assert.equal(h.task().lastOutcome, "noop");

    h.state.result = hash("b");
    await h.fire();
    assert.equal(h.spawned.length, 2);
  });

  it("runs again when the last worker failed or never finished", async () => {
    const h = harness();
    await h.add();
    await h.fire();
    await h.fire();
    assert.equal(h.spawned.length, 2, "no result was reported for the first run");
    h.finish(true);
    await h.fire();
    assert.equal(h.spawned.length, 3, "the second run failed");
  });

  it("starts the worker and asks it to report a failing pre-check", async () => {
    const h = harness();
    await h.add();
    h.state.result = { ok: false, reason: "exit code 2" };
    await h.fire();
    h.finish();
    await h.fire();
    assert.equal(h.spawned.length, 2);
    assert.match(h.spawned[0]!, /exit code 2/);
    assert.doesNotMatch(h.spawned[0]!, /\[NOOP\]/);
  });

  it("runs once more after the task text changed", async () => {
    const h = harness();
    await h.add();
    await h.fire();
    h.finish();
    await h.exec({ action: "edit", id: `session:${h.task().id}`, task: "Report closed PRs" });
    await h.fire();
    assert.equal(h.spawned.length, 2);
  });

  it("does not reuse a result that was checked before an edit", async () => {
    const h = harness();
    await h.add();
    h.state.during = async () => {
      h.state.during = undefined;
      await h.exec({ action: "edit", id: `session:${h.task().id}`, precheck: "list-issues" });
    };
    await h.fire();
    assert.equal(h.task().precheckState, undefined);
  });

  it("rejects a pre-check on a slash command", async () => {
    const h = harness();
    await h.exec({ action: "add", description: "check", task: "/report", interval_seconds: 60, precheck: "list-prs" }).catch(() => "");
    assert.equal(h.task(), undefined);
  });

  it("rejects turning a task with a pre-check into a slash command", async () => {
    const h = harness();
    await h.add();
    await h.exec({ action: "edit", id: `session:${h.task().id}`, task: "/report" }).catch(() => "");
    assert.equal(h.task().task, "Report new PRs");
  });

  it("rejects a pre-check that is too long", async () => {
    const h = harness();
    await h.add();
    await h.exec({ action: "edit", id: `session:${h.task().id}`, precheck: "x".repeat(4_001) }).catch(() => "");
    assert.equal(h.task().precheck, "list-prs");
  });

  it("removes the pre-check when edited to an empty string", async () => {
    const h = harness();
    await h.add();
    await h.exec({ action: "edit", id: `session:${h.task().id}`, precheck: "" });
    assert.equal(h.task().precheck, undefined);
  });
});

describe("cron without a task", () => {
  const command = { action: "add", description: "PRs", interval_seconds: 60, precheck: "list-actions" };

  it("sends each new line once, without a worker", async () => {
    const h = harness();
    await h.exec(command);
    const seen: Array<string | undefined> = [];
    for (const output of ["ready: #1\n", "ready: #1\nfailing: #2\n", "failing: #2\n", "", "ready: #1\n"]) {
      h.state.result = hash(output);
      await h.fire();
      seen.push(h.sent.pop());
      assert.equal(h.task().lastOutcome, seen.at(-1) === undefined ? "noop" : "delivered");
    }
    assert.deepEqual(seen, ["ready: #1", "failing: #2", undefined, undefined, "ready: #1"]);
    h.state.result = hash("[NOOP] is a normal line here");
    await h.fire();
    assert.equal(h.task().lastOutcome, "delivered");
    assert.deepEqual(h.spawned, []);
  });

  it("sends lines over the size limit with the next run", async () => {
    const h = harness();
    await h.exec(command);
    const lines = ["a", "b", "c"].map((letter) => letter.repeat(1900));
    h.state.result = hash([...lines, "d".repeat(5000)].join("\n"));
    for (let i = 0; i < 4; i++) await h.fire();
    assert.deepEqual(h.sent, [
      `${lines[0]}|${lines[1]}|(2 more new lines follow with the next run)`,
      `${lines[2]}|(1 more new lines follow with the next run)`,
      `${"d".repeat(4000)}|(this line is cut: 1000 more characters)`,
    ]);
  });

  it("sends nothing when the cron is paused while its command runs", async () => {
    const h = harness();
    await h.exec(command);
    h.state.during = () => h.exec({ action: "pause", id: `session:${h.task().id}` });
    await h.fire();
    assert.deepEqual(h.sent, []);
  });

  it("reports a failure once and does not repeat old lines after it", async () => {
    const h = harness();
    await h.exec(command);
    const seen: string[][] = [];
    const failed = (stderr: string): CronPrecheckResult => ({ ok: false, reason: "exit code 1", stderr });
    for (const result of [hash("ready: #1"), failed("at 10:00"), failed("at 10:10"), hash("ready: #1"), failed("at 10:30")]) {
      h.state.result = result;
      await h.fire();
      seen.push(h.sent.splice(0));
    }
    assert.deepEqual(seen, [["ready: #1"], ["The command failed: exit code 1|at 10:00"], [], [], ["The command failed: exit code 1|at 10:30"]]);
  });

  it("needs a command, also after an edit", async () => {
    const h = harness();
    assert.match(await h.exec({ action: "add", description: "nothing", interval_seconds: 60 }), /^Error: /);
    await h.exec(command);
    assert.match(await h.exec({ action: "edit", id: `session:${h.task().id}`, precheck: "" }), /^Error: /);
    assert.equal(h.task().precheck, "list-actions");
  });
});

describe("runCronPrecheck", () => {
  const ctx = { isProjectTrusted: () => true };

  it("gives equal hashes for equal output only", async () => {
    const [first, same, other] = await Promise.all(["echo a", "echo a", "echo b"].map((command) => runCronPrecheck(command, cwd, ctx)));
    assert.equal(first!.ok, true);
    assert.deepEqual(first, same);
    assert.notDeepEqual(first, other);
  });

  it("reports a non-zero exit code", async () => {
    assert.deepEqual(await runCronPrecheck("echo a; echo why >&2; exit 3", cwd, ctx), { ok: false, reason: "exit code 3", stderr: "why" });
  });

  it("does not run a command that bash enforcement blocks", async () => {
    const marker = path.join(cwd, "ran");
    const result = await runCronPrecheck(`touch ${marker}; git commit --no-verify -m x`, cwd, ctx);
    assert.match(result.ok ? "" : result.reason, /^blocked: /);
    assert.equal(fs.existsSync(marker), false);
  });

  it("does not run a command that a user's block rule matches", async () => {
    const now = new Date().toISOString();
    const memory = path.join(cwd, ".pi", "memory");
    fs.mkdirSync(path.join(memory, "topics"), { recursive: true });
    const entry = {
      class: "lesson", score: 1, evidenceCount: 1, cue: "explicit", firstSeen: now, lastReinforced: now,
      userState: "auto", lifecycle: "active", trigger: "bash_contains touch", action: "block",
    };
    fs.writeFileSync(path.join(memory, "memory-scores.jsonl"), `${JSON.stringify({ version: 1, entries: { abc: entry }, lastRebuild: now })}\n`);
    const marker = path.join(cwd, "ran");
    const result = await runCronPrecheck(`touch ${marker}`, cwd, ctx);
    assert.match(result.ok ? "" : result.reason, /^blocked: /);
    assert.equal(fs.existsSync(marker), false);
  });

  it("stops a command that takes too long", async () => {
    const result = await runCronPrecheck("sleep 30", cwd, ctx, { timeoutMs: 50, maxOutputBytes: 100 });
    assert.deepEqual(result, { ok: false, reason: "no result after 0.05 seconds" });
  });

  it("stops a command that prints too much", async () => {
    const result = await runCronPrecheck("echo 12345678901", cwd, ctx, { timeoutMs: 10_000, maxOutputBytes: 10 });
    assert.deepEqual(result, { ok: false, reason: "more than 10 bytes of output" });
  });

  it("does not run in an untrusted project", async () => {
    const marker = path.join(cwd, "ran");
    assert.deepEqual(await runCronPrecheck(`touch ${marker}`, cwd, { isProjectTrusted: () => false }), { ok: false, reason: "project is not trusted" });
    assert.equal(fs.existsSync(marker), false);
  });
});
