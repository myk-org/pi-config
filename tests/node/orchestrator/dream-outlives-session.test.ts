import assert from "node:assert/strict";
import { it } from "node:test";
import { runnerSpawnOptions } from "../../../extensions/orchestrator/async-agents.js";
import { isDreamOver } from "../../../extensions/orchestrator/dream-finish.js";

it("gives only dream workers their own process group, so they outlive the terminal (#2162)", () => {
  assert.equal(runnerSpawnOptions("/repo", {}, "dream").detached, true);
  for (const kind of ["subagent", "cron", undefined] as const) {
    assert.equal(runnerSpawnOptions("/repo", {}, kind).detached, false);
  }
});

it("finishes a dream of a closed session only after its worker is done", () => {
  const started = 1_000_000;
  const minute = 60_000;
  assert.equal(isDreamOver(started, started - 1, started + minute), false, "an older watermark is from another dream");
  assert.equal(isDreamOver(started, started + minute, started + 2 * minute), true);
  assert.equal(isDreamOver(started, 0, started + 31 * minute), true, "a worker that died never writes the watermark");
});
