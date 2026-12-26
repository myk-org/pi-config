/**
 * `branchMergedInto`: enforcement refuses commits on a merged branch, and must never refuse a new one.
 * Run with: npx tsx --test tests/node/orchestrator/branch-merged-into.test.ts
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { branchMergedInto } from "../../../extensions/orchestrator/git-helpers.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

it("finds a merged branch and leaves new ones alone", () => {
  const repo = makeTempDir("branch-merged-");
  const env = isolatedGitEnv({
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  const push = (branch: string, revision: string): string => git("update-ref", `refs/remotes/origin/${branch}`, revision);

  git("init", "-q", "-b", "trunk");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  const start = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feat/done");
  git("commit", "-q", "--allow-empty", "-m", "work");
  push("feat/done", "HEAD");
  push("feat/new-but-pushed", start);
  assert.equal(branchMergedInto("feat/done", repo), null, "the default branch is unknown");

  push("trunk", start);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.equal(branchMergedInto("feat/done", repo), null, "not merged yet");

  git("checkout", "-q", "trunk");
  git("merge", "-q", "--no-ff", "-m", "merge", "feat/done");
  push("trunk", "HEAD");
  assert.equal(branchMergedInto("feat/done", repo), "trunk");
  assert.equal(branchMergedInto("feat/new-but-pushed", repo), null, "it has no commits of its own");
  assert.equal(branchMergedInto("feat/never-pushed", repo), null);
  assert.equal(branchMergedInto("trunk", repo), null);
});
