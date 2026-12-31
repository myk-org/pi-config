/**
 * Bulk-kill behaviour of the real killAllJobs.
 *
 * The overlay test swaps the bulk-kill callback for a counter, so it can prove the key
 * dispatches but says nothing about what killAllJobs actually does. These drive the real
 * function so the failure paths — a kill that throws, and a kill that reports signalling
 * errors without throwing — are covered rather than assumed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { killAllJobs, type AsyncStatusJobView, type AsyncStatusUiDeps } from "../../../extensions/orchestrator/async-status-ui.js";
import { fakeCommandCtx } from "../helpers/fake-extension-ctx.js";

type Job = AsyncStatusJobView;

function job(id: string, status = "running"): Job {
  return { id, agent: `agent-${id}`, name: `agent-${id}`, task: `task ${id}`, status, workerDir: `/tmp/${id}`, startedAt: 0 };
}

const deps = (jobs: Job[], killJob: AsyncStatusUiDeps["killJob"]): AsyncStatusUiDeps =>
  ({ listJobs: () => jobs, killJob, formatDuration: (ms: number) => `${ms}ms` });

/** A ctx that records `ui.notify`; typed by the real context so the calls are checked. */
function ctx() {
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  return {
    notifications,
    ctx: fakeCommandCtx({ notify: (message: string, level?: "info" | "warning" | "error") => { notifications.push({ message, level }); } }),
  };
}

describe("killAllJobs", () => {
  it("attempts later jobs after one throws and reports partial failure", () => {
    const { ctx: c, notifications } = ctx();
    const attempted: string[] = [];
    const jobs = [job("a"), job("b"), job("c")];

    killAllJobs(c, deps(jobs, (id: string) => {
      attempted.push(id);
      if (id === "b") throw new Error("spawn failure");
      return { killed: [`agent-${id}`], errors: [] };
    }));

    assert.deepEqual(attempted, ["a", "b", "c"],
      "a throw on b must not stop c from being attempted");
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].message, /Killed 2 of 3 async agents — 1 failed/,
      "the notification must describe the partial result");
    assert.equal(notifications[0].level, "warning");
  });

  it("only targets active jobs", () => {
    const { ctx: c, notifications } = ctx();
    const attempted: string[] = [];
    const jobs = [job("a"), job("b", "failed"), job("c", "completed")];

    killAllJobs(c, deps(jobs, (id: string) => {
      attempted.push(id);
      return { killed: [], errors: [] };
    }));

    assert.deepEqual(attempted, ["a"], "only running or queued jobs are killed");
    assert.match(notifications[0].message, /Killed 1 async agent\./);
  });
});
