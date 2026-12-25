import assert from "node:assert/strict";
import { it } from "node:test";
import { runnerSpawnOptions } from "../../../extensions/orchestrator/async-agents.js";

it("gives only dream workers their own process group, so they outlive the terminal (#2162)", () => {
  assert.equal(runnerSpawnOptions("/repo", {}, "dream").detached, true);
  for (const kind of ["subagent", "cron", undefined] as const) {
    assert.equal(runnerSpawnOptions("/repo", {}, kind).detached, false);
  }
});
