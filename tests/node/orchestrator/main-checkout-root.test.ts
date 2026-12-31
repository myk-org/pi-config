/**
 * Main-checkout resolution for shared project dirs (issue #918).
 *
 * .pi/memory and .pi/data are gitignored, so sessions running inside
 * .worktrees/<name> would otherwise see empty stores and both
 * review-learning parts would silently no-op. getProjectMemoryDir and
 * getProjectDataDir must resolve through the main checkout (like the Python
 * get_project_root()) so the TS and Python sides agree on one shared store.
 *
 * Run with: npx tsx --test tests/node/orchestrator/main-checkout-root.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  tryResolveMainCheckoutRoot,
  getProjectMemoryDir,
  getProjectDataDir,
} from "../../../extensions/orchestrator/utils.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

let base: string;

const GIT_ENV = isolatedGitEnv({
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
}

/** Resolve to the real path: macOS temp dirs are symlinked (/var -> /private/var). */
function realpath(p: string): string {
  return execFileSync("python3", ["-c", "import os,sys;print(os.path.realpath(sys.argv[1]))", p], { encoding: "utf8" }).trim();
}

function makeRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(["init", "-q"], dir);
  return dir;
}

function makeRepoWithWorktree(repoName: string, wtName: string): { repo: string; worktree: string } {
  const repo = makeRepo(repoName);
  // worktree add requires at least one commit
  mkdirSync(join(repo, "file.txt").replace(/file\.txt$/, ""), { recursive: true });
  execFileSync("sh", ["-c", "echo hi > file.txt"], { cwd: repo });
  git(["add", "file.txt"], repo);
  git(["commit", "-q", "-m", "init"], repo);
  const worktree = join(base, wtName);
  git(["worktree", "add", "-q", worktree, "-b", "wt"], repo);
  return { repo, worktree };
}

beforeEach(() => {
  base = makeTempDir("main-checkout-");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("tryResolveMainCheckoutRoot", () => {

  it("returns the MAIN checkout root from inside a worktree", () => {
    const { repo, worktree } = makeRepoWithWorktree("main", "wt");
    assert.equal(tryResolveMainCheckoutRoot(worktree), realpath(repo));
    // and it must differ from the worktree root itself
    assert.notEqual(tryResolveMainCheckoutRoot(worktree), realpath(worktree));
  });
});

describe("getProjectMemoryDir", () => {

  it("resolves to the MAIN checkout from a worktree, not the worktree", () => {
    const { repo, worktree } = makeRepoWithWorktree("mem-main", "mem-wt");
    const dir = getProjectMemoryDir(worktree);
    assert.equal(dir, join(realpath(repo), ".pi", "memory"));
    assert.notEqual(dir, join(realpath(worktree), ".pi", "memory"));
  });
});

describe("getProjectDataDir", () => {

  it("resolves to the MAIN checkout from a worktree, not the worktree", () => {
    const { repo, worktree } = makeRepoWithWorktree("data-main", "data-wt");
    const dir = getProjectDataDir(worktree);
    assert.equal(dir, join(realpath(repo), ".pi", "data"));
    assert.notEqual(dir, join(realpath(worktree), ".pi", "data"));
  });
});
