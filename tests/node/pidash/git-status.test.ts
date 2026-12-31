/**
 * Tests for async porcelain=v1 -b git status parsing and equality check (#1168).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getGitStatus,
  parseGitStatusPorcelainB,
} from "../../../extensions/pidash/pidash.ts";

describe("parseGitStatusPorcelainB", () => {
  it("parses dirty branch with ahead/behind metadata", () => {
    assert.deepEqual(
      parseGitStatusPorcelainB("## perf/wt6...origin/perf/wt6 [ahead 1, behind 2]\n M a.ts\n?? b.ts\n"),
      { branch: "perf/wt6", dirty: true, changes: 2 },
    );
  });

  it("parses unborn branch header", () => {
    assert.deepEqual(parseGitStatusPorcelainB("## No commits yet on main\nA  init.ts\n"), {
      branch: "main",
      dirty: true,
      changes: 1,
    });
  });

  it("returns empty branch for detached HEAD", () => {
    assert.deepEqual(parseGitStatusPorcelainB("## HEAD (no branch)\n M foo.ts\n"), {
      branch: "",
      dirty: true,
      changes: 1,
    });
  });
});

describe("getGitStatus", () => {
  it("reports nothing when git takes too long, and an empty status for another failure", async () => {
    const read = (answer: string | Error) => getGitStatus("/work/repo", async () => {
      if (typeof answer !== "string") throw answer;
      return { stdout: answer };
    });
    assert.equal(await read(Object.assign(new Error("timeout"), { killed: true })), null);
    assert.deepEqual(await read("## main...origin/main\n M a.txt\n"), { branch: "main", dirty: true, changes: 1 });
    assert.deepEqual(await read(new Error("not a git repository")), { branch: "", dirty: false, changes: 0 });
  });
});
