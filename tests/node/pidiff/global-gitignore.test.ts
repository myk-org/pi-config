/**
 * Focused single-behavior unit tests for host global gitignore resolution and
 * pidiff hardened git execution (#1566).
 * Run with: npx tsx --test tests/node/pidiff/global-gitignore.test.ts
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSafeGitArgs,
  buildSafeGitArgsAsync,
  buildSafeGitEnv,
  readGitIgnoredDirs,
  resetHostGlobalGitignoreCache,
  resolveHostGlobalGitignore,
  resolveHostGlobalGitignoreAsync,
  setHostGlobalGitignoreOverride,
} from "../../../scripts/pidiff-git-diff.ts";
import { isGitIgnoredRelPath } from "../../../scripts/pidiff-git-ignore.ts";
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

  it("falls back to HOME/.config/git/ignore when XDG_CONFIG_HOME is unset", () => {
    const tmp = makeTempDir("pidiff-gi-home-");
    try {
      const ignoreFile = join(tmp, ".config", "git", "ignore");
      mkdirSync(join(tmp, ".config", "git"), { recursive: true });
      writeFileSync(ignoreFile, ".pi/\n");
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, realpathSync(ignoreFile));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("follows symlinks to a regular readable global gitignore file", () => {
    const tmp = makeTempDir("pidiff-gi-sym-");
    try {
      const realIgnore = join(tmp, "dotfiles-ignore");
      writeFileSync(realIgnore, ".pi/\n");
      const linkDir = join(tmp, ".config", "git");
      mkdirSync(linkDir, { recursive: true });
      symlinkSync(realIgnore, join(linkDir, "ignore"));
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, realpathSync(realIgnore));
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

  it("returns null when configured core.excludesfile points to a directory", () => {
    const tmp = makeTempDir("pidiff-gi-dir-");
    try {
      const dirTarget = join(tmp, "not-a-file");
      mkdirSync(dirTarget, { recursive: true });
      writeFileSync(join(tmp, ".gitconfig"), `[core]\n\texcludesfile = ${dirTarget}\n`);
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null without blocking when configured core.excludesfile points to a FIFO", () => {
    if (process.platform === "win32") return;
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

  it("returns null when no global gitignore file exists", () => {
    const tmp = makeTempDir("pidiff-gi-none-");
    try {
      const resolved = resolveHostGlobalGitignore({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("respects setHostGlobalGitignoreOverride independently of host gitconfig", () => {
    setHostGlobalGitignoreOverride("/tmp/hermetic-override-ignore");
    assert.equal(resolveHostGlobalGitignore(), "/tmp/hermetic-override-ignore");
    setHostGlobalGitignoreOverride(null);
    assert.equal(resolveHostGlobalGitignore(), null);
  });

  it("resolves configured core.excludesfile asynchronously without blocking on a cold cache", async () => {
    const tmp = makeTempDir("pidiff-gi-async-cfg-");
    try {
      const ignoreFile = join(tmp, "async-global-ignore");
      writeFileSync(ignoreFile, ".pi/\n");
      writeFileSync(join(tmp, ".gitconfig"), `[core]\n\texcludesfile = ${ignoreFile}\n`);
      const resolved = await resolveHostGlobalGitignoreAsync({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, realpathSync(ignoreFile));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null asynchronously when configured core.excludesfile points to a directory", async () => {
    const tmp = makeTempDir("pidiff-gi-async-dir-");
    try {
      const dirTarget = join(tmp, "dir-target");
      mkdirSync(dirTarget, { recursive: true });
      writeFileSync(join(tmp, ".gitconfig"), `[core]\n\texcludesfile = ${dirTarget}\n`);
      const resolved = await resolveHostGlobalGitignoreAsync({ env: createIsolatedEnv(tmp) });
      assert.equal(resolved, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves uncached global gitignore asynchronously inside buildSafeGitArgsAsync", async () => {
    const tmp = makeTempDir("pidiff-args-async-cold-");
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL;
    try {
      const repo = join(tmp, "repo");
      const fakeHome = join(tmp, "home");
      const ignoreFile = join(fakeHome, "custom-global-ignore");
      initGitRepo(repo);
      mkdirSync(fakeHome, { recursive: true });
      writeFileSync(ignoreFile, ".pi/\n");
      writeFileSync(join(fakeHome, ".gitconfig"), `[core]\n\texcludesfile = ${ignoreFile}\n`);

      process.env.HOME = fakeHome;
      delete process.env.XDG_CONFIG_HOME;
      delete process.env.GIT_CONFIG_GLOBAL;
      resetHostGlobalGitignoreCache();

      const args = await buildSafeGitArgsAsync("git", repo, ["status", "--porcelain"]);
      const expected = realpathSync(ignoreFile);
      const idx = args.indexOf(`core.excludesFile=${expected}`);
      assert.ok(idx > 0);
      assert.equal(args[idx - 1], "-c");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal;
      resetHostGlobalGitignoreCache();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores stale async lookup completions after resetHostGlobalGitignoreCache", async () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("pidiff-gi-async-race-");
    try {
      const oldIgnore = join(tmp, "old.ignore");
      const newIgnore = join(tmp, "new.ignore");
      const modeFile = join(tmp, "mode");
      const startedFile = join(tmp, "started");
      const releaseFile = join(tmp, "release");
      const fakeGit = join(tmp, "fake-git.sh");
      writeFileSync(oldIgnore, ".old/\n");
      writeFileSync(newIgnore, ".new/\n");
      writeFileSync(modeFile, "wait");
      writeFileSync(
        fakeGit,
        [
          "#!/usr/bin/env bash",
          `MODE=$(cat "${modeFile}")`,
          'if [ "$MODE" = "wait" ]; then',
          `  touch "${startedFile}"`,
          `  while [ ! -f "${releaseFile}" ]; do sleep 0.01; done`,
          `  printf '%s\\n' "${oldIgnore}"`,
          "else",
          `  printf '%s\\n' "${newIgnore}"`,
          "fi",
        ].join("\n") + "\n",
      );
      chmodSync(fakeGit, 0o755);

      const staleLookup = resolveHostGlobalGitignoreAsync({ gitBin: fakeGit });
      const deadline = Date.now() + 2000;
      while (!existsSync(startedFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(existsSync(startedFile), true, "expected stale lookup to start");

      writeFileSync(modeFile, "fast");
      resetHostGlobalGitignoreCache();

      const freshResult = await resolveHostGlobalGitignoreAsync({ gitBin: fakeGit });
      assert.equal(freshResult, realpathSync(newIgnore));

      writeFileSync(releaseFile, "go");
      await staleLookup;

      // Remove fake-git to prove the subsequent call hits the cache with the newer result.
      rmSync(fakeGit, { force: true });
      const cachedAfterStale = await resolveHostGlobalGitignoreAsync({ gitBin: fakeGit });
      assert.equal(cachedAfterStale, realpathSync(newIgnore));
    } finally {
      resetHostGlobalGitignoreCache();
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

  it("appends -c core.excludesFile in buildSafeGitArgs when global gitignore is configured", () => {
    const dir = makeTempDir("pidiff-args-sync-");
    try {
      initGitRepo(dir);
      const ignoreFile = join(dir, "global.ignore");
      writeFileSync(ignoreFile, ".pi/\n");
      setHostGlobalGitignoreOverride(ignoreFile);
      const args = buildSafeGitArgs("git", dir, ["status", "--porcelain"]);
      const idx = args.indexOf(`core.excludesFile=${ignoreFile}`);
      assert.ok(idx > 0);
      assert.equal(args[idx - 1], "-c");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends -c core.excludesFile in buildSafeGitArgsAsync when global gitignore is configured", async () => {
    const dir = makeTempDir("pidiff-args-async-");
    try {
      initGitRepo(dir);
      const ignoreFile = join(dir, "global.ignore");
      writeFileSync(ignoreFile, ".pi/\n");
      setHostGlobalGitignoreOverride(ignoreFile);
      const args = await buildSafeGitArgsAsync("git", dir, ["status", "--porcelain"]);
      const idx = args.indexOf(`core.excludesFile=${ignoreFile}`);
      assert.ok(idx > 0);
      assert.equal(args[idx - 1], "-c");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits -c core.excludesFile when no global gitignore file exists", () => {
    const dir = makeTempDir("pidiff-args-none-");
    try {
      initGitRepo(dir);
      setHostGlobalGitignoreOverride(null);
      const args = buildSafeGitArgs("git", dir, ["status", "--porcelain"]);
      assert.equal(args.some((a) => a.startsWith("core.excludesFile=")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes globally ignored paths from git status while keeping GIT_CONFIG_GLOBAL=/dev/null", () => {
    const tmp = makeTempDir("pidiff-status-");
    try {
      const repo = join(tmp, "repo");
      const ignoreFile = join(tmp, "global.ignore");
      initGitRepo(repo);
      writeFileSync(ignoreFile, ".pi/\n.dev/\n");
      mkdirSync(join(repo, ".pi"), { recursive: true });
      writeFileSync(join(repo, ".pi", "state.json"), "{}\n");
      mkdirSync(join(repo, ".dev"), { recursive: true });
      writeFileSync(join(repo, ".dev", "scratch.txt"), "x\n");
      setHostGlobalGitignoreOverride(ignoreFile);

      const safeEnv = buildSafeGitEnv(createIsolatedEnv(tmp));
      assert.equal(safeEnv.GIT_CONFIG_GLOBAL, "/dev/null");
      const status = execFileSync(
        "git",
        buildSafeGitArgs("git", repo, ["status", "--porcelain", "--ignore-submodules=all"]),
        { cwd: repo, encoding: "utf-8", env: safeEnv },
      ).trim();
      assert.equal(status, "");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces real untracked files in git ls-files while excluding globally ignored files", () => {
    const tmp = makeTempDir("pidiff-lsfiles-");
    try {
      const repo = join(tmp, "repo");
      const ignoreFile = join(tmp, "global.ignore");
      initGitRepo(repo);
      writeFileSync(ignoreFile, ".pi/\n.worktrees/\n");
      mkdirSync(join(repo, ".pi"), { recursive: true });
      writeFileSync(join(repo, ".pi", "cache.json"), "{}\n");
      writeFileSync(join(repo, "real-feature.ts"), "export const x = 1;\n");
      setHostGlobalGitignoreOverride(ignoreFile);

      const untracked = execFileSync(
        "git",
        buildSafeGitArgs("git", repo, ["ls-files", "--others", "--exclude-standard"]),
        { cwd: repo, encoding: "utf-8", env: buildSafeGitEnv(createIsolatedEnv(tmp)) },
      )
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.deepStrictEqual(untracked, ["real-feature.ts"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("includes globally ignored directories in readGitIgnoredDirs for chokidar filtering", () => {
    const tmp = makeTempDir("pidiff-watchdir-");
    try {
      const repo = join(tmp, "repo");
      const ignoreFile = join(tmp, "global.ignore");
      initGitRepo(repo);
      writeFileSync(ignoreFile, ".pi/\n.dev/\n");
      mkdirSync(join(repo, ".pi"), { recursive: true });
      writeFileSync(join(repo, ".pi", "session.json"), "{}\n");
      mkdirSync(join(repo, ".dev"), { recursive: true });
      writeFileSync(join(repo, ".dev", "notes.md"), "hi\n");
      writeFileSync(join(repo, "visible.ts"), "export {};\n");
      setHostGlobalGitignoreOverride(ignoreFile);

      const filter = readGitIgnoredDirs("git", repo, { env: createIsolatedEnv(tmp) });
      assert.equal(isGitIgnoredRelPath(".pi/session.json", filter), true);
      assert.equal(isGitIgnoredRelPath(".dev/notes.md", filter), true);
      assert.equal(isGitIgnoredRelPath("visible.ts", filter), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not mark unignored directories in readGitIgnoredDirs when global gitignore is absent", () => {
    const tmp = makeTempDir("pidiff-watchdir-none-");
    try {
      const repo = join(tmp, "repo");
      initGitRepo(repo);
      mkdirSync(join(repo, ".pi"), { recursive: true });
      writeFileSync(join(repo, ".pi", "session.json"), "{}\n");
      setHostGlobalGitignoreOverride(null);

      const filter = readGitIgnoredDirs("git", repo, { env: createIsolatedEnv(tmp) });
      assert.equal(isGitIgnoredRelPath(".pi/session.json", filter), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
