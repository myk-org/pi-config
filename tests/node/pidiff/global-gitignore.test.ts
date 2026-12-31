/**
 * Focused single-behavior unit tests for host global gitignore resolution and
 * pidiff hardened git execution (#1566).
 * Run with: npx tsx --test tests/node/pidiff/global-gitignore.test.ts
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSafeGitEnv, executeDiffChanges } from "../../../extensions/pidiff/diff-ops.ts";
import {
  resetHostGlobalGitignoreCache,
  resolveHostGlobalGitignore,
  setHostGlobalGitignoreOverride,
} from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
}

function createIsolatedEnv(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: homeDir,
    ...extra,
  };
}

describe("resolveHostGlobalGitignore (#1566)", () => {
  afterEach(() => {
    resetHostGlobalGitignoreCache();
  });

  it("resolves configured core.excludesfile from an isolated HOME gitconfig", () => {
    const tmp = makeTempDir("pidiff-gi-cfg-");
    try {
      const ignoreFile = join(tmp, "my-global-ignore");
      writeFileSync(ignoreFile, ".pi/\n.dev/\n");
      writeFileSync(join(tmp, ".gitconfig"), `[core]\n\texcludesfile = ${ignoreFile}\n`);
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, realpathSync(ignoreFile));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to XDG_CONFIG_HOME/git/ignore when core.excludesfile is unset", () => {
    const tmp = makeTempDir("pidiff-gi-xdg-");
    try {
      const xdgDir = join(tmp, "xdg-cfg");
      const ignoreFile = join(xdgDir, "git", "ignore");
      mkdirSync(join(xdgDir, "git"), { recursive: true });
      writeFileSync(ignoreFile, ".pi/\n");
      const resolved = resolveHostGlobalGitignore({
        env: createIsolatedEnv(tmp, { XDG_CONFIG_HOME: xdgDir }),
      });
      assert.equal(resolved, realpathSync(ignoreFile));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when core.excludesfile is explicitly set to empty string", () => {
    const tmp = makeTempDir("pidiff-gi-empty-");
    try {
      mkdirSync(join(tmp, ".config", "git"), { recursive: true });
      writeFileSync(join(tmp, ".config", "git", "ignore"), ".pi/\n");
      writeFileSync(join(tmp, ".gitconfig"), "[core]\n\texcludesfile =\n");
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null without blocking when configured core.excludesfile points to a FIFO", () => {
    const tmp = makeTempDir("pidiff-gi-fifo-");
    try {
      const fifoPath = join(tmp, "ignore.fifo");
      execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
      writeFileSync(join(tmp, ".gitconfig"), `[core]\n\texcludesfile = ${fifoPath}\n`);
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("pidiff safe git args with global gitignore (#1566)", () => {
  afterEach(() => {
    resetHostGlobalGitignoreCache();
  });

  it("keeps GIT_CONFIG_GLOBAL isolated to /dev/null and strips ambient GIT_CONFIG_* overrides in buildSafeGitEnv", () => {
    const env = buildSafeGitEnv({
      PATH: process.env.PATH,
      HOME: "/tmp/fake-home",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "log.abbrevCommit",
      GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
    });
    assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(env.GIT_CONFIG_SYSTEM, "/dev/null");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_ATTR_NOSYSTEM, "1");
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, undefined);
    assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  });

  it("shows changed and new files with any name, from a subfolder too, except globally ignored ones", async () => {
    const tmp = makeTempDir("pidiff-untracked-");
    try {
      const repo = join(tmp, "repo ");
      const ignoreFile = join(tmp, "global.ignore");
      initGitRepo(repo);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
      git("checkout", "-b", "feature");
      writeFileSync(join(repo, "café.txt"), "old\n");
      writeFileSync(join(repo, "naïve.txt"), "old\n");
      git("add", ".");
      git("commit", "-m", "accents");
      writeFileSync(join(repo, "café.txt"), "worktree\n");
      writeFileSync(join(repo, "naïve.txt"), "index\n");
      git("add", "naïve.txt");
      writeFileSync(ignoreFile, ".dev/\n");
      mkdirSync(join(repo, ".dev"));
      writeFileSync(join(repo, ".dev", "scratch.txt"), "x\n");
      mkdirSync(join(repo, "sub"));
      writeFileSync(join(repo, "sub", "né w.ts"), "new\n");
      writeFileSync(join(repo, "README.md"), "changed\n");
      setHostGlobalGitignoreOverride(ignoreFile);

      for (const cwd of [repo, join(repo, "sub")]) {
        const { committed, staged, unstaged } = await executeDiffChanges(cwd);
        assert.deepEqual(committed.map((f) => [f.name, f.newContents]), [["café.txt", "old\n"], ["naïve.txt", "old\n"]]);
        assert.deepEqual(staged.map((f) => [f.name, f.oldContents, f.newContents]), [["naïve.txt", "old\n", "index\n"]]);
        assert.deepEqual(unstaged.map((f) => [f.name, f.oldContents, f.newContents]), [
          ["README.md", "hello\n", "changed\n"],
          ["café.txt", "old\n", "worktree\n"],
          ["sub/né w.ts", "", "new\n"],
        ]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
