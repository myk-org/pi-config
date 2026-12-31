import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  markNeedsReview,
  readReviewState,
  addReviewerPending,
  type ReviewSubject,
} from "../../../extensions/orchestrator/pi-config-review-state.js";
import { registerReviewUI, type AsyncGitStatusRunner } from "../../../extensions/orchestrator/review-ui.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

/** Every round must name what it reviews; these suites review one local commit. */
const SUBJECT: ReviewSubject = { kind: "local", head_sha: "0123456789abcdef0123456789abcdef01234567" }; // pragma: allowlist secret

describe("gitDirtyPoller async behavior (#1264)", () => {
  function setupPollerHarness() {
    const tmp = makeTempDir("poller-async-");
    fs.mkdirSync(path.join(tmp, ".pi", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".pi", "pi-config-settings.json"),
      JSON.stringify({ review_loop_enforcement: true, review_loop_max_cycles: 3 }),
    );
    const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
    const pi = {
      registerEntryRenderer() {},
      on(event: string, fn: (event: any, ctx: any) => void) {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      },
      appendEntry() {},
    };
    let activeCalls = 0;
    let maxConcurrent = 0;
    let totalCalls = 0;
    const pending: Array<(res: { stdout: string; code: number }) => void> = [];
    const waiters: Array<() => void> = [];
    const gitStatusAsync: AsyncGitStatusRunner = (_cwd, cb) => {
      activeCalls += 1;
      totalCalls += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      pending.push((res) => {
        activeCalls -= 1;
        cb(res);
      });
      while (waiters.length > 0) waiters.shift()!();
    };
    registerReviewUI(pi as any, { gitStatusAsync, gitPollIntervalMs: 15 });
    const ctx = {
      cwd: tmp,
      hasUI: false,
      mode: "interactive",
      ui: { theme: { fg: (_c: string, s: string) => s } },
    };
    for (const h of handlers.get("session_start") ?? []) h({}, ctx);
    const nextCallback = async (timeoutMs = 5000): Promise<(res: { stdout: string; code: number }) => void> => {
      if (pending.length === 0) {
        // Bounded ref'd timer both keeps Node 22's event loop alive while awaiting
        // the .unref()'d poller tick and rejects cleanly if a regression stalls polling.
        await new Promise<void>((resolve, reject) => {
          const onReady = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(onReady);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`Timed out after ${timeoutMs}ms waiting for gitDirtyPoller callback`));
          }, timeoutMs);
          waiters.push(onReady);
        });
      }
      return pending.shift()!;
    };
    const resolveNext = async (res: { stdout: string; code: number }) => {
      const cb = await nextCallback();
      cb(res);
    };
    const shutdown = () => {
      for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
    };
    const cleanup = () => {
      shutdown();
      fs.rmSync(tmp, { recursive: true, force: true });
    };
    return {
      tmp,
      nextCallback,
      resolveNext,
      shutdown,
      cleanup,
      getTotalCalls: () => totalCalls,
      getMaxConcurrent: () => maxConcurrent,
    };
  }

  it("resets review state to none after revalidating a clean tree", async () => {
    const h = setupPollerHarness();
    try {
      await h.resolveNext({ stdout: " M foo.ts", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");

      // First clean poll keeps needs_review until confirmation resolves clean
      await h.resolveNext({ stdout: "", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");
      await h.resolveNext({ stdout: "", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "none");
    } finally {
      h.cleanup();
    }
  });

  it("does not clear needs_review when an edit lands while a clean poll is in flight", async () => {
    const h = setupPollerHarness();
    try {
      await h.resolveNext({ stdout: " M foo.ts", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");

      // Next poll starts while tree was transiently clean
      const staleCleanCallback = await h.nextCallback();

      // Intervening edit occurs before the clean callback completes
      markNeedsReview(h.tmp);
      staleCleanCallback({ stdout: "", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");
    } finally {
      h.cleanup();
    }
  });

  it("revalidates a clean poll during in_progress so an edit before confirmation sets edited_during_cycle", async () => {
    const h = setupPollerHarness();
    try {
      await h.resolveNext({ stdout: " M foo.ts", code: 0 });
      addReviewerPending(h.tmp, "reviewer-a", SUBJECT);
      assert.equal(readReviewState(h.tmp).status, "in_progress");
      assert.equal(readReviewState(h.tmp).edited_during_cycle, false);

      await new Promise((r) => setTimeout(r, 20));
      // Clean poll during in_progress stays in_progress without flagging an edit yet
      await h.resolveNext({ stdout: "", code: 0 });
      assert.equal(readReviewState(h.tmp).edited_during_cycle, false);

      // Edit lands before confirmation completes
      await h.resolveNext({ stdout: " M foo.ts", code: 0 });
      const state = readReviewState(h.tmp);
      assert.equal(state.status, "in_progress");
      assert.equal(state.edited_during_cycle, true);
    } finally {
      h.cleanup();
    }
  });

  it("keeps needs_review when two edits share the same millisecond timestamp during clean revalidation", async () => {
    const h = setupPollerHarness();
    const origToIso = Date.prototype.toISOString;
    Date.prototype.toISOString = () => "2026-11-20T12:00:00.000Z";
    try {
      await h.resolveNext({ stdout: " M foo.ts", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");

      await h.resolveNext({ stdout: "", code: 0 });
      const confirmCallback = await h.nextCallback();

      // Repeated edit while already needs_review produces the exact same ISO timestamp
      // and fires no transition notification; monotonic edit_seq still blocks reset.
      markNeedsReview(h.tmp);
      confirmCallback({ stdout: "", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "needs_review");
    } finally {
      Date.prototype.toISOString = origToIso;
      h.cleanup();
    }
  });

  it("ignores late-resolving poll callbacks after session_shutdown", async () => {
    const h = setupPollerHarness();
    try {
      const inFlight = await h.nextCallback();
      h.shutdown();
      inFlight({ stdout: " M late.ts", code: 0 });
      assert.equal(readReviewState(h.tmp).status, "none");
    } finally {
      h.cleanup();
    }
  });
});
