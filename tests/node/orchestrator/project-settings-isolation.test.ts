/**
 * Regression tests for issue #1659: prevent unit tests from escaping temp dirs
 * into an enclosing real git repository's `.pi/pi-config-settings.json` when
 * `TMPDIR` points inside the repository (e.g. `.pi/tmp/commit-tmp`).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearSettingsCache,
  getSettingsPath,
  setRepoRootResolverForTests,
  tryResolveMainCheckoutRoot,
  writeSettingsFile,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  collectGuardedSettingsPaths,
  runGuardedTests,
} from "../../../scripts/run-guarded-tests.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { isInsideGitRepo, makeTempDir, resolveTestTmpBase } from "../helpers/temp-dirs.js";

describe("test temp-tree repo-root ceiling (issue #1659)", () => {
  it("blocks tryResolveMainCheckoutRoot and getSettingsPath from escaping a repo-internal TMPDIR into the enclosing checkout", () => {
    const outer = makeTempDir("issue-1659-outer-");
    const fakeRepo = path.join(outer, "enclosing-repo");
    mkdirSync(fakeRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo, env: isolatedGitEnv() });

    const realSettingsDir = path.join(fakeRepo, ".pi");
    const realSettingsFile = path.join(realSettingsDir, "pi-config-settings.json");
    const sentinel = JSON.stringify({ sentinel: "keep-me", dco: true }, null, 2);
    mkdirSync(realSettingsDir, { recursive: true });
    writeFileSync(realSettingsFile, sentinel, "utf-8");

    const nestedTmpDir = path.join(fakeRepo, ".pi", "tmp", "commit-tmp");
    const testCwd = path.join(nestedTmpDir, "pi-config-tests", "run-1", "rl-allow-xyz");
    mkdirSync(testCwd, { recursive: true });

    const prevTmpdir = process.env.TMPDIR;
    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.TMPDIR = nestedTmpDir;
      delete process.env.GIT_CEILING_DIRECTORIES;
      setRepoRootResolverForTests(null);
      clearSettingsCache();

      assert.equal(
        tryResolveMainCheckoutRoot(testCwd),
        null,
        "non-git temp cwd under repo-internal TMPDIR must never resolve to enclosing repo",
      );
      assert.equal(
        getSettingsPath(testCwd),
        path.join(testCwd, ".pi", "pi-config-settings.json"),
        "getSettingsPath must stay inside testCwd, never enclosing repo",
      );
      assert.equal(readFileSync(realSettingsFile, "utf-8"), sentinel, "enclosing repo settings remain untouched");
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      setRepoRootResolverForTests(null);
      clearSettingsCache();
    }
  });

  it("still resolves git repos and linked worktrees created inside the temp tree", () => {
    const base = makeTempDir("issue-1659-wt-");
    const repo = path.join(base, "repo");
    const wt = path.join(base, "wt");
    mkdirSync(repo, { recursive: true });
    const env = isolatedGitEnv();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
    writeFileSync(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, env });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, env });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat", wt], { cwd: repo, env });

    const nested = path.join(wt, "sub");
    mkdirSync(nested, { recursive: true });
    assert.equal(realpathSync(tryResolveMainCheckoutRoot(nested)!), realpathSync(repo));
    assert.equal(realpathSync(path.dirname(path.dirname(getSettingsPath(nested)))), realpathSync(repo));
  });

  it("resolveTestTmpBase refuses a TMPDIR inside a git repository and falls back outside", () => {
    const outer = makeTempDir("issue-1659-base-");
    const fakeRepo = path.join(outer, "repo");
    const repoTmp = path.join(fakeRepo, ".pi", "tmp", "commit-tmp");
    mkdirSync(repoTmp, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo, env: isolatedGitEnv() });

    assert.equal(isInsideGitRepo(repoTmp), true);
    const resolved = resolveTestTmpBase({}, repoTmp);
    assert.equal(isInsideGitRepo(resolved), false, `expected non-repo temp base, got ${resolved}`);
    assert.ok(!resolved.startsWith(fakeRepo), `must not reside under enclosing repo: ${resolved}`);
  });

  it("isInsideGitRepo detects symlinked temp directories pointing inside a git checkout", () => {
    const outer = makeTempDir("issue-1659-symlink-");
    const fakeRepo = path.join(outer, "repo");
    const repoTmp = path.join(fakeRepo, ".pi", "tmp");
    const linkTmp = path.join(outer, "tmp-link");
    mkdirSync(repoTmp, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo, env: isolatedGitEnv() });
    symlinkSync(repoTmp, linkTmp);

    assert.equal(isInsideGitRepo(linkTmp), true, "symlink targeting inside git repo must be detected");
    const resolved = resolveTestTmpBase({}, linkTmp);
    assert.equal(isInsideGitRepo(resolved), false, `expected non-repo fallback, got ${resolved}`);
    assert.ok(!resolved.startsWith(linkTmp), `must not place TEST_TMP_BASE under symlinked repo dir: ${resolved}`);
  });

  it("writeSettingsFile still works for makeTempDir fixtures when TMPDIR is overridden inside a repo", () => {
    const outer = makeTempDir("issue-1659-write-");
    const fakeRepo = path.join(outer, "repo");
    const repoTmp = path.join(fakeRepo, ".pi", "tmp", "commit-tmp");
    const fixtureDir = makeTempDir("issue-1659-fixture-");
    mkdirSync(repoTmp, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo, env: isolatedGitEnv() });

    const prevTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = repoTmp;
      const fixtureSettings = path.join(fixtureDir, ".pi", "pi-config-settings.json");
      writeSettingsFile(fixtureSettings, { dco: true });
      assert.equal(JSON.parse(readFileSync(fixtureSettings, "utf-8")).dco, true);

      const outsideTempSettings = path.join(
        path.parse(process.cwd()).root,
        "nonexistent-issue-1659-outside-temp",
        ".pi",
        "pi-config-settings.json",
      );
      assert.throws(
        () => writeSettingsFile(outsideTempSettings, { dco: false }),
        /refused to write settings outside the temp tree/,
      );
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
    }
  });

  it("runGuardedTests passes when real settings are untouched and fails if a child mutates them", () => {
    const base = makeTempDir("issue-1659-guard-runner-");
    const fakeHome = path.join(base, "home");
    const fakeRepo = path.join(base, "repo");
    mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
    mkdirSync(path.join(fakeRepo, ".pi"), { recursive: true });
    const repoSettings = path.join(fakeRepo, ".pi", "pi-config-settings.json");
    writeFileSync(repoSettings, JSON.stringify({ dco: true }), "utf-8");

    const guardedPaths = collectGuardedSettingsPaths(fakeRepo, fakeHome);
    assert.ok(guardedPaths.includes(repoSettings));
    assert.ok(guardedPaths.includes(path.join(fakeRepo, ".pi", "pi-config-settings.jsonc")));

    let errOut = "";
    const captureStderr = { write: (s: string) => { errOut += s; return true; } };
    const passCode = runGuardedTests(
      [process.execPath, "-e", "process.exit(0)"],
      { cwd: fakeRepo, homeDir: fakeHome, guardedPaths, stderr: captureStderr, stdio: "ignore" },
    );
    assert.equal(passCode, 0);
    assert.equal(errOut, "");

    const failCode = runGuardedTests(
      [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(repoSettings)}, "{}")`],
      { cwd: fakeRepo, homeDir: fakeHome, guardedPaths, stderr: captureStderr, stdio: "ignore" },
    );
    assert.equal(failCode, 1);
    assert.match(errOut, /mutated real settings file/);
  });
});
