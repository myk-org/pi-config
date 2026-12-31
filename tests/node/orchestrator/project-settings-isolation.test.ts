/**
 * Regression tests for issue #1659: prevent unit tests from escaping temp dirs
 * into an enclosing real git repository's `.pi/pi-config-settings.json` when
 * `TMPDIR` points inside the repository (e.g. `.pi/tmp/commit-tmp`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearSettingsCache,
  getSettingsPath,
  setRepoRootResolverForTests,
  tryResolveMainCheckoutRoot,
} from "../../../extensions/orchestrator/project-settings.js";
import { testWriteSettingsFile as writeSettingsFile } from "../helpers/settings-auth.js";
import {
  buildGuardedEnv,
  collectGuardedSettingsPaths,
  runGuardedTests,
  usesNodeImportTsx,
  findLeftoverProcesses,
  findLeftoverProcessesWithPs,
  supportsPrivateNetwork,
} from "../../../scripts/run-guarded-tests.mjs";
import { failOnUnsentResults } from "../../../scripts/fail-on-unsent-results.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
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
      { cwd: fakeRepo, homeDir: fakeHome, guardedPaths, stderr: captureStderr, stdio: "ignore", privateNetwork: false },
    );
    assert.equal(passCode, 0);
    assert.equal(errOut, "");

    const failCode = runGuardedTests(
      [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(repoSettings)}, "{}")`],
      { cwd: fakeRepo, homeDir: fakeHome, guardedPaths, stderr: captureStderr, stdio: "ignore", privateNetwork: false },
    );
    assert.equal(failCode, 1);
    assert.match(errOut, /mutated real settings file/);
  });

  it("buildGuardedEnv pins TMPDIR to /tmp for oversized ambient temp vars (#1670)", () => {
    const longDir = "/tmp/" + "x".repeat(90);
    const guarded = buildGuardedEnv({
      PATH: process.env.PATH,
      TMPDIR: longDir,
      TEMP: longDir,
      TMP: longDir,
    });
    assert.equal(guarded.TMPDIR, "/tmp");
    assert.equal(guarded.TEMP, undefined);
    assert.equal(guarded.TMP, undefined);
  });

  it("buildGuardedEnv strips PI_AGENT_NAME so subagent policies do not leak into unit tests (#1674)", () => {
    const guarded = buildGuardedEnv({
      PATH: process.env.PATH,
      PI_AGENT_NAME: "docs-fetcher",
      PI_SUBAGENT_CHILD: "1",
      PI_SUBAGENT_NAME: "docs-fetcher",
    });
    assert.equal(guarded.PI_AGENT_NAME, undefined);
    assert.equal(guarded.PI_SUBAGENT_CHILD, undefined);
    assert.equal(guarded.PI_SUBAGENT_NAME, undefined);
  });

  /** Run a fake suite in a checkout without UI dependencies and return the spawned commands. */
  function runWithMissingUiDependencies(ui = "pidash/pidash-ui") {
    const repo = makeTempDir("guarded-ui-deps-");
    const uiDir = path.join(repo, "extensions", ui);
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(path.join(uiDir, "package.json"), "{}");
    const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv; timeout?: number }> = [];
    runGuardedTests(["fake-cmd", "tests/node/**/*.test.ts"], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: "/caller-home", GITHUB_TOKEN: "secret", NPM_CONFIG_USERCONFIG: "/caller-home/.npmrc" },
      guardedPaths: [],
      daemonLockPaths: [],
      spawnSyncFn: (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeout?: number }) => {
        calls.push({ cmd, args, env: opts.env, timeout: opts.timeout });
        return { status: 0 } as any;
      },
    });
    return calls;
  }

  it("runGuardedTests installs missing UI dependencies before the offline run", () => {
    const calls = runWithMissingUiDependencies().map(({ cmd, env }) => ({ cmd, offline: env.NPM_CONFIG_OFFLINE }));
    assert.deepEqual(calls, [{ cmd: "npm", offline: "false" }, { cmd: "fake-cmd", offline: "true" }]);
  });

  it("runGuardedTests leaves the pidiff-ui workspace to the root install", () => {
    assert.deepEqual(runWithMissingUiDependencies("pidiff/pidiff-ui").map(({ cmd }) => cmd), ["fake-cmd"]);
  });

  it("runGuardedTests hides the caller's home from the UI install", () => {
    const [install] = runWithMissingUiDependencies();
    assert.deepEqual(Object.entries(install!.env).filter(([, value]) => value?.includes("/caller-home")), []);
  });

  it("runGuardedTests hides the caller's secrets from the UI install", () => {
    const [install] = runWithMissingUiDependencies();
    assert.equal(install!.env.GITHUB_TOKEN, undefined);
  });

  it("runGuardedTests runs no package scripts in the UI install", () => {
    const [install] = runWithMissingUiDependencies();
    assert.ok(install!.args.includes("--ignore-scripts"));
  });

  it("buildGuardedEnv keeps npm offline", () => {
    const guarded = buildGuardedEnv({ PATH: process.env.PATH });
    assert.equal(guarded.NPM_CONFIG_OFFLINE, "true");
    assert.equal(guarded.NPM_CONFIG_UPDATE_NOTIFIER, "false");
  });

  it("findSettingsFile ignores settings outside the temp tree in tests", () => {
    const inside = makeTempDir("settings-inside-temp-");
    writeFileSync(path.join(inside, "pi-config-settings.json"), "{}");
    // A fixture, because CI keeps the checkout itself under /tmp: only TMPDIR decides here.
    const outside = path.join(REPO_ROOT, "tests", "node", "fixtures", "checkout-settings");
    const moduleUrl = pathToFileURL(path.join(REPO_ROOT, "extensions/orchestrator/project-settings.ts")).href;
    const script = `
      const { findSettingsFile } = await import(${JSON.stringify(moduleUrl)});
      const dirs = ${JSON.stringify([inside, outside])};
      process.stdout.write(JSON.stringify(dirs.map((dir) => findSettingsFile(dir) !== null)));
    `;
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: inside, TMP: inside, TEMP: inside, NODE_TEST_CONTEXT: "child" };
    delete env.PI_TEST_ISOLATED;
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", script], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(result.stdout, "[true,false]", result.stderr);
  });

  it("buildGuardedEnv assigns an isolated temporary PI_AFK_FILE when unset", () => {
    const guarded = buildGuardedEnv({ PATH: process.env.PATH });
    assert.equal(typeof guarded.PI_AFK_FILE, "string");
    assert.match(path.basename(guarded.PI_AFK_FILE!), /^pi-guarded-afk-\d+-[0-9a-f]{8}\.json$/);
  });

  it("buildGuardedEnv replaces a whitespace-only PI_AFK_FILE with an isolated temporary path", () => {
    const guarded = buildGuardedEnv({ PATH: process.env.PATH, PI_AFK_FILE: "   \t\n  " });
    assert.equal(typeof guarded.PI_AFK_FILE, "string");
    assert.match(path.basename(guarded.PI_AFK_FILE!), /^pi-guarded-afk-\d+-[0-9a-f]{8}\.json$/);
  });

  it("buildGuardedEnv preserves an explicit non-empty PI_AFK_FILE", () => {
    const customPath = "/tmp/custom-pi-afk-test.json";
    const guarded = buildGuardedEnv({ PATH: process.env.PATH, PI_AFK_FILE: customPath });
    assert.equal(guarded.PI_AFK_FILE, customPath);
  });

  it("runGuardedTests removes an auto-assigned PI_AFK_FILE after the child finishes", () => {
    let seenAfkPath: string | undefined;
    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH },
      guardedPaths: [],
      spawnSyncFn: (_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        seenAfkPath = opts.env.PI_AFK_FILE;
        assert.ok(seenAfkPath, "expected auto-assigned PI_AFK_FILE");
        writeFileSync(seenAfkPath, JSON.stringify({ active: true }), "utf-8");
        assert.equal(existsSync(seenAfkPath), true);
        return { status: 0 } as any;
      },
    });
    assert.equal(exitCode, 0);
    assert.ok(seenAfkPath);
    assert.equal(existsSync(seenAfkPath), false);
  });

  it("usesNodeImportTsx detects node --import tsx flags (#1670)", () => {
    assert.equal(usesNodeImportTsx("node", ["--import", "tsx", "--test"]), true);
    assert.equal(usesNodeImportTsx("node", ["--import=tsx", "--test"]), true);
    assert.equal(usesNodeImportTsx("/usr/local/bin/node", ["--import", "tsx/esm", "a.ts"]), true);
    assert.equal(usesNodeImportTsx(process.execPath, ["--import", "./preload.mjs", "--import", "tsx"]), true);
    assert.equal(usesNodeImportTsx("node", ["--", "--import", "tsx"]), false);
    assert.equal(usesNodeImportTsx("npx", ["--import", "tsx"]), false);
    assert.equal(usesNodeImportTsx("node", ["--test", "a.mjs"]), false);
  });

  it("runGuardedTests fails fast when node_modules/tsx is missing for node --import tsx (#1670)", () => {
    const base = makeTempDir("issue-1670-missing-node-tsx-");
    const emptyRepo = path.join(base, "no-tsx-repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(emptyRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    let errOut = "";
    const exitCode = runGuardedTests(
      ["node", "--import", "tsx", "--test", "tests/node/**/*.test.ts"],
      {
        cwd: emptyRepo,
        homeDir: fakeHome,
        guardedPaths: [],
        stderr: { write: (s: string) => { errOut += s; return true; } },
        stdio: "ignore",
      },
    );
    assert.equal(exitCode, 1);
    assert.match(errOut, /node_modules\/tsx missing/);
  });

  it("runGuardedTests fails fast when node_modules/.bin/tsx is missing for npx tsx (#1670)", () => {
    const base = makeTempDir("issue-1670-missing-npx-tsx-");
    const emptyRepo = path.join(base, "no-tsx-repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(emptyRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    let errOut = "";
    const exitCode = runGuardedTests(
      ["npx", "tsx", "--test", "tests/node/**/*.test.ts"],
      {
        cwd: emptyRepo,
        homeDir: fakeHome,
        guardedPaths: [],
        stderr: { write: (s: string) => { errOut += s; return true; } },
        stdio: "ignore",
      },
    );
    assert.equal(exitCode, 1);
    assert.match(errOut, /node_modules\/\.bin\/tsx missing/);
  });

  it("runGuardedTests executes node --import tsx under an oversized (>80 byte) ambient TMPDIR (#1670)", () => {
    const base = makeTempDir("issue-1670-guarded-node-tsx-");
    const fakeHome = path.join(base, "home");
    const longTmp = path.join(base, "dir-a-".repeat(8), "dir-b-".repeat(8));
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(longTmp, { recursive: true });
    assert.ok(Buffer.byteLength(longTmp, "utf8") > 80);

    let errOut = "";
    const exitCode = runGuardedTests(
      [process.execPath, "--import", "tsx", "-e", "const n: number = 42; if (n !== 42) process.exit(1);"],
      {
        cwd: REPO_ROOT,
        homeDir: fakeHome,
        env: { ...process.env, TMPDIR: longTmp, TEMP: longTmp, TMP: longTmp },
        guardedPaths: [],
        stderr: { write: (s: string) => { errOut += s; return true; } },
        stdio: "ignore",
      },
    );
    assert.equal(exitCode, 0, `node --import tsx failed under long TMPDIR: ${errOut}`);
  });

  it("runGuardedTests executes tsx CLI under an oversized (>80 byte) ambient TMPDIR (#1670)", () => {
    const base = makeTempDir("issue-1670-guarded-tsx-cli-");
    const fakeHome = path.join(base, "home");
    const longTmp = path.join(base, "dir-a-".repeat(8), "dir-b-".repeat(8));
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(longTmp, { recursive: true });
    assert.ok(Buffer.byteLength(longTmp, "utf8") > 80);

    let errOut = "";
    const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
    const exitCode = runGuardedTests(
      [tsxBin, "-e", "const s: string = 'ok'; if (s !== 'ok') process.exit(1);"],
      {
        cwd: REPO_ROOT,
        homeDir: fakeHome,
        env: { ...process.env, TMPDIR: longTmp, TEMP: longTmp, TMP: longTmp },
        guardedPaths: [],
        stderr: { write: (s: string) => { errOut += s; return true; } },
        stdio: "ignore",
      },
    );
    assert.equal(exitCode, 0, `tsx CLI failed under long TMPDIR: ${errOut}`);
  });

  it("buildGuardedEnv sets PI_TEST_ISOLATED=1 and strips ambient daemon/agent env vars (#1916)", () => {
    const stripped = {
      PI_WS_LOCKFILE: "/tmp/ws.lock",
      PI_WS_TOKEN: "secret-token",
      PI_WS_REMOTE_URL: "ws://10.0.0.2:19192",
      PI_STATUSPAGE_PORT: "8080",
      PI_COMS_PARENT_SESSION_ID: "sess-1",
      PI_COMS_CUSTOM: "custom",
      PI_PEER_CNAME: "pod-peer",
      PI_PEER_PURPOSE: "test-purpose",
      PI_PEER_PROJECT: "proj-1",
      PI_PEER_SESSION: "/tmp/sess.jsonl",
      PI_PIDASH_BRIDGE_URL: "http://127.0.0.1:9999",
      PI_PIDIFF_PORT: "7777",
      PI_AGENT_DIR: "/tmp/agent",
      PI_CODING_AGENT_DIR: "/tmp/coding-agent",
    };
    const guarded = buildGuardedEnv({ PATH: process.env.PATH, ...stripped });
    assert.equal(guarded.PI_TEST_ISOLATED, "1");
    for (const key of Object.keys(stripped)) {
      assert.equal(guarded[key], undefined, `expected ${key} to be stripped`);
    }
  });

  it("buildGuardedEnv scrubs ambient REX_* environment variables (#2000)", () => {
    const stripped = {
      REX_BLOCK: "block:live-host-1",
      REX_SERVER: "ssh://user@live-host",
      REX_SOCKET: "/run/user/1000/rex/server.sock",
      REX_SESSION: "session:live-1",
      REX_STATE_DIR: "/home/user/.local/state/rex",
      REX_CUSTOM_FLAG: "1",
    };
    const guarded = buildGuardedEnv({ PATH: process.env.PATH, ...stripped });
    assert.equal(guarded.PI_TEST_ISOLATED, "1");
    for (const key of Object.keys(stripped)) {
      assert.equal(guarded[key], undefined, `expected ${key} to be stripped`);
    }
  });

  it("buildGuardedEnv strips ambient XDG_RUNTIME_DIR without an isolation workspace (#2000)", () => {
    const guarded = buildGuardedEnv({ PATH: process.env.PATH, XDG_RUNTIME_DIR: "/run/user/1000" });
    assert.equal(guarded.XDG_RUNTIME_DIR, undefined);
  });

  it("runGuardedTests isolates XDG_RUNTIME_DIR with 0o700 permissions (#2000)", () => {
    const base = makeTempDir("issue-2000-xdg-runtime-");
    const fakeRepo = path.join(base, "repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    let runtimeDirDuringRun = "";
    let isoRoot = "";
    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: fakeRepo,
      homeDir: fakeHome,
      env: {
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: "/run/user/99999",
      },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      spawnSyncFn: (_c: string, _a: string[], opts: { env: NodeJS.ProcessEnv }) => {
        isoRoot = path.dirname(String(opts.env.HOME ?? ""));
        runtimeDirDuringRun = String(opts.env.XDG_RUNTIME_DIR ?? "");
        assert.ok(runtimeDirDuringRun.startsWith(`${isoRoot}${path.sep}`), `expected XDG_RUNTIME_DIR inside ${isoRoot}`);
        assert.notEqual(runtimeDirDuringRun, "/run/user/99999");
        assert.equal(existsSync(runtimeDirDuringRun), true);
        assert.equal(statSync(runtimeDirDuringRun).mode & 0o777, 0o700, "XDG_RUNTIME_DIR must be 0o700");
        return { status: 0 } as any;
      },
    });
    assert.equal(exitCode, 0);
    assert.ok(runtimeDirDuringRun);
    assert.equal(existsSync(runtimeDirDuringRun), false, "ephemeral XDG_RUNTIME_DIR must be removed on exit");
  });

  it("runGuardedTests strips ambient REX_* env vars from child processes (#2000)", () => {
    const base = makeTempDir("issue-2000-rex-env-");
    const fakeRepo = path.join(base, "repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: fakeRepo,
      homeDir: fakeHome,
      env: {
        PATH: process.env.PATH,
        REX_BLOCK: "block:live-should-be-scrubbed",
        REX_SERVER: "ssh://user@live-should-be-scrubbed",
        REX_SOCKET: "/run/user/1000/rex/server.sock",
      },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      spawnSyncFn: (_c: string, _a: string[], opts: { env: NodeJS.ProcessEnv }) => {
        assert.equal(opts.env.REX_BLOCK, undefined);
        assert.equal(opts.env.REX_SERVER, undefined);
        assert.equal(opts.env.REX_SOCKET, undefined);
        return { status: 0 } as any;
      },
    });
    assert.equal(exitCode, 0);
  });

  it("runGuardedTests blocks rex with an exit-126 PATH shim (#2000)", () => {
    const base = makeTempDir("issue-2000-rex-shim-");
    const fakeRepo = path.join(base, "repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    let childStderr = "";
    const exitCode = runGuardedTests(["rex", "api", "call", "hosts.list"], {
      cwd: fakeRepo,
      homeDir: fakeHome,
      env: { PATH: process.env.PATH },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      spawnSyncFn: (c: string, a: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
        const res = spawnSync(c, a, { ...opts, stdio: "pipe", encoding: "utf8" });
        childStderr = String(res.stderr ?? "");
        return res;
      },
    });
    assert.equal(exitCode, 126, "rex shim must exit 126");
    assert.match(childStderr, /BLOCKED BY TEST ISOLATION/, "rex shim must emit isolation error on stderr");
  });

  it("runGuardedTests gives child ephemeral HOME/XDG/TMPDIR/PI_CONFIG_DIR and removes workspace on exit (#1916)", () => {
    const base = makeTempDir("issue-1916-iso-workspace-");
    const fakeRepo = path.join(base, "repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    let isoRoot = "";
    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: fakeRepo,
      homeDir: fakeHome,
      env: { PATH: process.env.PATH },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      spawnSyncFn: (_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        const env = opts.env;
        assert.equal(env.PI_TEST_ISOLATED, "1");
        assert.ok(env.HOME && env.HOME !== fakeHome);
        isoRoot = path.dirname(env.HOME);
        assert.equal(existsSync(isoRoot), true);
        assert.equal(env.USERPROFILE, env.HOME);
        assert.equal(env.PI_CONFIG_DIR, path.join(env.HOME, ".pi"));
        for (const key of [
          "HOME",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_CACHE_HOME",
          "PI_CONFIG_DIR",
          "TMPDIR",
        ] as const) {
          const val = env[key];
          assert.ok(val && val.startsWith(`${isoRoot}${path.sep}`), `expected ${key} inside ${isoRoot}, got ${val}`);
          assert.equal(existsSync(val), true, `expected ${key} directory to exist during run`);
        }
        return { status: 0 } as any;
      },
    });
    assert.equal(exitCode, 0);
    assert.ok(isoRoot);
    assert.equal(existsSync(isoRoot), false, "ephemeral workspace must be removed on exit");
  });

  it("runGuardedTests prepends pkill/killall blocker shims to PATH that exit 126 (#1916)", () => {
    const base = makeTempDir("issue-1916-shims-");
    const fakeRepo = path.join(base, "repo");
    const fakeHome = path.join(base, "home");
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    for (const cmd of ["pkill", "killall"] as const) {
      let childStderr = "";
      let firstPathEntry = "";
      const exitCode = runGuardedTests([cmd, "-f", "nonexistent-test-pattern"], {
        cwd: fakeRepo,
        homeDir: fakeHome,
        guardedPaths: [],
        daemonLockPaths: [],
        reloadFlagPaths: [],
        spawnSyncFn: (c: string, a: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
          firstPathEntry = String(opts.env.PATH ?? "").split(path.delimiter)[0] ?? "";
          // test-isolation-ok: tests run-guarded-tests pkill/killall blocker shim
          const res = spawnSync(c, a, { ...opts, stdio: "pipe", encoding: "utf8" });
          childStderr = String(res.stderr ?? "");
          return res;
        },
      });
      assert.ok(firstPathEntry.endsWith(`${path.sep}bin`), `expected shim bin dir first on PATH, got ${firstPathEntry}`);
      assert.equal(exitCode, 126, `${cmd} shim must exit 126`);
      assert.match(childStderr, /BLOCKED BY TEST ISOLATION/, `${cmd} shim must emit isolation error on stderr`);
    }
  });

  it("runGuardedTests fails loudly when a live host daemon PID dies, changes PID, or lockfile content mutates (#1916)", () => {
    const cases = [
      {
        name: "dies",
        expectedReason: /live daemon died/,
        mutate: (alivePids: Set<number>) => {
          alivePids.delete(424242);
        },
      },
      {
        name: "changes PID",
        expectedReason: /live daemon PID changed/,
        mutate: (alivePids: Set<number>, lockPath: string) => {
          alivePids.add(424243);
          writeFileSync(lockPath, JSON.stringify({ pid: 424243 }), "utf-8");
        },
      },
      {
        name: "mutates lockfile metadata",
        expectedReason: /daemon lockfile content mutated/,
        mutate: (_alivePids: Set<number>, lockPath: string) => {
          writeFileSync(lockPath, JSON.stringify({ pid: 424242, port: 19999 }), "utf-8");
        },
      },
    ] as const;

    for (const tc of cases) {
      const base = makeTempDir(`issue-1916-daemon-${tc.name.replace(/\s+/g, "-")}-`);
      const fakeRepo = path.join(base, "repo");
      const fakeHome = path.join(base, "home");
      mkdirSync(fakeRepo, { recursive: true });
      mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });

      const lockPath = path.join(fakeHome, ".pi", "pi-ws-server.lock");
      writeFileSync(lockPath, JSON.stringify({ pid: 424242, port: 19192 }), "utf-8");
      const alivePids = new Set<number>([424242]);

      let errOut = "";
      const exitCode = runGuardedTests(["fake-cmd"], {
        cwd: fakeRepo,
        homeDir: fakeHome,
        guardedPaths: [],
        reloadFlagPaths: [],
        isPidAliveFn: (pid: number) => alivePids.has(pid),
        stderr: { write: (s: string) => { errOut += s; return true; } },
        spawnSyncFn: () => {
          tc.mutate(alivePids, lockPath);
          return { status: 0 } as any;
        },
      });
      assert.equal(exitCode, 1, `expected exit 1 when live daemon ${tc.name}`);
      assert.match(errOut, /affected live host daemon/);
      assert.match(errOut, tc.expectedReason);
    }
  });

  it("runGuardedTests fails loudly when reload.flag is created or modified (#1916)", () => {
    const cases = [
      { name: "created", preCreate: false, nextContent: "created\n" },
      { name: "modified", preCreate: true, nextContent: "modified\n" },
    ] as const;

    for (const tc of cases) {
      const base = makeTempDir(`issue-1916-reload-${tc.name}-`);
      const fakeRepo = path.join(base, "repo");
      const fakeHome = path.join(base, "home");
      mkdirSync(fakeRepo, { recursive: true });
      mkdirSync(fakeHome, { recursive: true });

      const reloadFlag = path.join(fakeRepo, ".pi", "run", "reload.flag");
      if (tc.preCreate) {
        mkdirSync(path.dirname(reloadFlag), { recursive: true });
        writeFileSync(reloadFlag, "initial\n", "utf-8");
      }

      let errOut = "";
      const exitCode = runGuardedTests(["fake-cmd"], {
        cwd: fakeRepo,
        homeDir: fakeHome,
        guardedPaths: [],
        daemonLockPaths: [],
        reloadFlagPaths: [reloadFlag],
        stderr: { write: (s: string) => { errOut += s; return true; } },
        spawnSyncFn: () => {
          mkdirSync(path.dirname(reloadFlag), { recursive: true });
          writeFileSync(reloadFlag, tc.nextContent, "utf-8");
          return { status: 0 } as any;
        },
      });
      assert.equal(exitCode, 1, `expected exit 1 when reload.flag is ${tc.name}`);
      assert.match(errOut, /mutated real \.pi\/run\/reload\.flag/);
    }
  });

  it("runs the command in a private network when the machine supports it", () => {
    const seen: string[][] = [];
    const run = (privateNetwork: boolean) => runGuardedTests(["fake-cmd", "arg"], {
      cwd: makeTempDir("private-net-"),
      env: { PATH: process.env.PATH },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      privateNetwork,
      spawnSyncFn: (c: string, a: string[]) => { seen.push([c, ...a]); return { status: 0 } as any; },
    });
    assert.equal(run(true), 0);
    assert.equal(run(false), 0);
    assert.equal(seen[0]![0], "unshare");
    assert.ok(seen[0]!.includes("--net"));
    assert.deepEqual(seen[0]!.slice(-2), ["fake-cmd", "arg"]);
    assert.deepEqual(seen[1], ["fake-cmd", "arg"]);
  });

  const networkProbe = (status: number | null) => (() => ({ status })) as any;

  it("uses no private network outside Linux", () => {
    assert.equal(supportsPrivateNetwork("darwin", networkProbe(0)), false);
  });

  it("follows the probe result on Linux", () => {
    assert.equal(supportsPrivateNetwork("linux", networkProbe(0)), true);
    assert.equal(supportsPrivateNetwork("linux", networkProbe(1)), false);
    assert.equal(supportsPrivateNetwork("linux", networkProbe(null)), false);
  });

  it("stops a process the tests left behind, then fails the run", () => {
    const killed: Array<[number, string]> = [];
    let errOut = "";
    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: makeTempDir("leftover-"),
      env: { PATH: process.env.PATH },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      stderr: { write: (s: string) => { errOut += s; return true; } },
      spawnSyncFn: () => ({ status: 0 }) as any,
      leftovers: {
        graceMs: 0,
        find: () => [{ pid: 900001, command: "node server.ts" }],
        kill: (pid: number, signal: string) => { killed.push([pid, signal]); },
      },
    });
    assert.equal(exitCode, 1);
    assert.deepEqual(killed, [[900001, "SIGKILL"]]);
    assert.match(errOut, /left process[\s\S]*900001: node server\.ts/);
  });

  it("finds the processes of the test workspace with ps on macOS, without their environment", () => {
    const stdout = [
      "  900001 node stuck.test.ts TMPDIR=/tmp/pi-test-iso-a/tmp TOKEN=secret",
      "  900002 node other.ts TMPDIR=/tmp/pi-test-iso-ab/tmp",
      "  900003 (node)",
      "",
    ].join("\n");
    const ps = (status: number) => (() => ({ status, stdout })) as any;
    assert.deepEqual(findLeftoverProcessesWithPs("/tmp/pi-test-iso-a", ps(0)), [{ pid: 900001, command: "node stuck.test.ts" }]);
    assert.deepEqual(findLeftoverProcessesWithPs("/tmp/pi-test-iso-a", ps(1)), null);
  });

  it("limits the UI install too", () => {
    assert.ok(runWithMissingUiDependencies()[0]!.timeout! > 0);
  });

  it("refuses the option that loses test results (#2389)", () => {
    for (const option of ["--test-force-exit", "--test_force_exit"]) {
      let errOut = "";
      let started = false;
      const exitCode = runGuardedTests(["node", "--test", option, "a.test.ts"], {
        cwd: "/virtual/project",
        env: {},
        stderr: { write: (s: string) => { errOut += s; return true; } },
        spawnSyncFn: () => { started = true; return { status: 0 } as any; },
      });
      assert.equal(exitCode, 2, option);
      assert.equal(started, false, option);
      assert.match(errOut, /--test-force-exit loses test results/);
    }
  });

  it("fails a test file that exits with unsent results (#2389)", () => {
    for (const [unsent, expected] of [[0, undefined], [512, 1]] as const) {
      let exit = () => {};
      let errOut = "";
      const proc = {
        argv: ["node", "a.test.ts"],
        exitCode: undefined as number | undefined,
        stdout: { writableLength: unsent },
        stderr: { write: (s: string) => { errOut += s; } },
        on: (_event: "exit", handler: () => void) => { exit = handler; },
      };
      failOnUnsentResults(proc);
      exit();
      assert.equal(proc.exitCode, expected);
      assert.equal(errOut.includes("a.test.ts: exited with 512 bytes"), unsent > 0);
    }
  });

  function runPastTheLimit(left: Array<{ pid: number; command: string }> | null) {
    let errOut = "";
    let spawnOptions: any;
    const exitCode = runGuardedTests(["fake-cmd"], {
      cwd: "/virtual/project",
      env: { PATH: "/virtual/bin", HOME: "/virtual/home", UV_CACHE_DIR: "/virtual/uv", PI_AFK_FILE: "/virtual/afk.json" },
      isolation: {
        isoRoot: "/virtual/iso", homeDir: "/virtual/iso/home", piConfigDir: "/virtual/iso/home/.pi",
        xdgConfigHome: "/virtual/iso/c", xdgDataHome: "/virtual/iso/d", xdgCacheHome: "/virtual/iso/e",
        xdgRuntimeDir: "/virtual/iso/r", tmpDir: "/virtual/iso/tmp", shimBinDir: "/virtual/iso/bin", cleanup: () => {},
      },
      guardedPaths: [],
      daemonLockPaths: [],
      reloadFlagPaths: [],
      stderr: { write: (s: string) => { errOut += s; return true; } },
      spawnSyncFn: (_c: string, _a: string[], o: any) => {
        spawnOptions = o;
        return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) } as any;
      },
      leftovers: { graceMs: 0, find: () => left, kill: () => {} },
    });
    assert.equal(exitCode, 1);
    assert.ok(spawnOptions.timeout > 0);
    assert.equal(spawnOptions.killSignal, "SIGKILL");
    return errOut;
  }

  it("stops a run that takes too long and names what still ran", () => {
    const errOut = runPastTheLimit([{ pid: 900001, command: `node ${"--option=0 ".repeat(100)}stuck.test.ts` }]);
    assert.match(errOut, /did not finish within 20 minutes[\s\S]*900001: node --option=0 .* \.\.\. .*--option=0 stuck\.test\.ts\n/);
  });

  it("says that processes may still run when it cannot list them", () => {
    assert.match(runPastTheLimit(null), /may still be running/);
  });

  it("finds only live processes that belong to the test workspace", () => {
    const proc = makeTempDir("fake-proc-");
    const add = (pid: string, home: string, cmdline: string) => {
      mkdirSync(path.join(proc, pid));
      writeFileSync(path.join(proc, pid, "environ"), `PATH=/bin\0HOME=${home}\0`);
      writeFileSync(path.join(proc, pid, "cmdline"), cmdline);
    };
    add("900001", "/tmp/pi-test-iso-a/home", "node\0server.ts\0");
    add("900002", "/tmp/pi-test-iso-ab/home", "node\0other-run.ts\0");
    add("900003", "/home/user", "node\0real.ts\0");
    add("900004", "/tmp/pi-test-iso-a/home", "");
    assert.deepEqual(findLeftoverProcesses("/tmp/pi-test-iso-a", proc, "linux"), [{ pid: 900001, command: "node server.ts" }]);
    assert.deepEqual(findLeftoverProcesses("/tmp/pi-test-iso-a", path.join(proc, "missing"), "linux"), null);
  });
});
