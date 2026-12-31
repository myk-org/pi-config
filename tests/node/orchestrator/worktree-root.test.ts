/**
 * Worktree resolution — the git probe both consumers depend on.
 *
 * tryResolveWorktreeRoot must distinguish a real worktree from a plain
 * directory, because resolveWorktreeRoot deliberately collapses the two: it
 * returns the cwd either way. Callers that care (Trail's not-a-worktree path)
 * use the try variant, and it had no direct test — the Trail tests inject a
 * replacement, so the real implementation was never exercised.
 *
 * Run with: npx tsx --test tests/node/orchestrator/worktree-root.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tryResolveWorktreeRoot, mainCheckoutRoot } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";


let base: string;

function makeRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], env: isolatedGitEnv() });
  return dir;
}

beforeEach(() => {
  base = makeTempDir("worktree-");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("tryResolveWorktreeRoot", () => {

  it("resolves from a subdirectory to the repo root", () => {
    const repo = makeRepo("sub");
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });
    const real = execFileSync("python3", ["-c", "import os,sys;print(os.path.realpath(sys.argv[1]))", repo], { encoding: "utf-8" }).trim();
    assert.equal(tryResolveWorktreeRoot(nested), real);
  });

  it("returns null for a plain directory that is not a repository", () => {
    const plain = join(base, "not-a-repo");
    mkdirSync(plain, { recursive: true });
    assert.equal(tryResolveWorktreeRoot(plain), null);
  });
});

describe("mainCheckoutRoot", () => {
  it("returns the main checkout for a linked worktree, filesystem only", () => {
    const main = join(base, "main");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    const worktree = join(base, "wt");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    assert.equal(mainCheckoutRoot(worktree), main);
  });

  it("returns null for the main checkout itself and for submodules", () => {
    const repo = makeRepo("plain-repo");
    assert.equal(mainCheckoutRoot(repo), null);
    const submodule = join(base, "sub");
    mkdirSync(join(base, "parent", ".git", "modules", "sub"), { recursive: true });
    mkdirSync(submodule, { recursive: true });
    writeFileSync(join(submodule, ".git"), `gitdir: ${join(base, "parent", ".git", "modules", "sub")}\n`);
    assert.equal(mainCheckoutRoot(submodule), null);
  });
});
