import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv } from "./helpers/isolated-env.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

import {
  checkSource,
  checkTestIsolation,
  RULES,
} from "../../scripts/check-test-isolation.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check-test-isolation.mjs");

const tempDirs: string[] = [];

function createFixtureRoot(files: Record<string, string>): string {
  const dir = makeTempDir("pi-test-iso-checker-");
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const home = createFixtureRoot({});
  const result = spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: isolatedChildEnv(home, { PI_LOG_CHECK_TEST_ISOLATION: "off" }),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("test-isolation static checker (scripts/check-test-isolation.mjs, #1627)", () => {
  it("passes via CLI on the real repository with zero violations", () => {
    const cli = runCli([]);
    assert.equal(cli.status, 0, `expected exit 0, got stderr:\n${cli.stderr}`);
    assert.match(cli.stdout, /^Test isolation checks passed \(\d+ files\)\.$/m);
    assert.equal(cli.stderr, "");
  });

  // ── Rule 1: hardcoded-home-path ─────────────────────────────────────────

  it("flags hardcoded home path literals in TS filesystem operations", () => {
    const src = [
      'fs.writeFileSync("/home/alice/.pi/foo.json", "{}");',
      'fs.readFileSync("/Users/bob/.gitconfig", "utf8");',
      'fs.rmSync("~/.pi/logs/test.log", { force: true });',
      'const p = path.join("/home/alice", ".ssh", "config");',
      'fs.readFileSync(p, "utf8");',
    ].join("\n");
    const violations = checkSource("tests/node/sample.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.HARDCODED_HOME_PATH, line: 1 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 2 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 3 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 5 },
      ],
    );
  });

  it("flags hardcoded home paths in Python operations", () => {
    const src = [
      'p = Path("/home/alice/.pi/settings.json")',
      'open("~/.gitconfig", "w")',
      'os.environ["HOME"] = "/Users/bob"',
      'monkeypatch.setenv("QODO_HOME", "~/.qodo")',
    ].join("\n");
    const violations = checkSource("tests/python/test_bad_home.py", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.HARDCODED_HOME_PATH, line: 1 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 2 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 3 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 4 },
      ],
    );
  });

  it("allows non-I/O home path references in map lookups, comments, or docstrings", () => {
    const tsSrc = [
      "// Never writes to ~/.pi/logs or /home/alice",
      'const content = fs.readFileSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!, "utf8");',
      'fs.writeFileSync(tempSettings, JSON.stringify({ restricted_folders: ["~/.ssh"] }));',
    ].join("\n");
    const pySrc = [
      '"""Never touches ~/.pi or /home/alice."""',
      "# Safe comment referencing ~/.gitconfig",
      'p = tmp_path / "settings.json"',
      'p.write_text("{}")',
    ].join("\n");
    assert.deepEqual(checkSource("tests/node/clean.test.ts", tsSrc), []);
    assert.deepEqual(checkSource("tests/python/test_clean.py", pySrc), []);
  });

  // ── Rule 2: direct-home-io ──────────────────────────────────────────────

  it("flags direct homedir() mutations without HOME isolation in TS", () => {
    const src = [
      'fs.writeFileSync(join(homedir(), ".pi", "x.json"), "{}");',
      'const target = join(os.homedir(), ".pi", "logs");',
      "fs.mkdirSync(target, { recursive: true });",
    ].join("\n");
    const violations = checkSource("tests/node/direct-home.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.DIRECT_HOME_IO, line: 1 },
        { rule: RULES.DIRECT_HOME_IO, line: 3 },
      ],
    );
  });

  it("flags setGlobalSessionId() without HOME isolation in TS", () => {
    const src = 'setGlobalSessionId("unisolated-session");\n';
    const violations = checkSource("tests/node/unisolated-sid.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [{ rule: RULES.DIRECT_HOME_IO, line: 1 }],
    );
  });

  it("flags unisolated Path.home() write in a Python test even when a sibling test isolates Path.home", () => {
    const src = [
      "def test_isolated(tmp_path, monkeypatch):",
      '    monkeypatch.setattr(Path, "home", lambda: tmp_path)',
      '    (Path.home() / ".pi").mkdir()',
      "",
      "def test_unisolated():",
      '    (Path.home() / ".pi").mkdir()',
    ].join("\n");
    const violations = checkSource("tests/python/test_sibling_home.py", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [{ rule: RULES.DIRECT_HOME_IO, line: 6 }],
    );
  });

  it("allows HOME-derived writes when HOME is explicitly isolated", () => {
    const tsSrc = [
      "before(() => {",
      '  restoreHome = withIsolatedHome(makeTempDir("home-"));',
      '  setGlobalSessionId("isolated-session");',
      "});",
      'it("runs", () => {',
      '  setGlobalSessionId("child-session");',
      "});",
    ].join("\n");
    const pySrc = [
      "def test_isolated(tmp_path, monkeypatch):",
      '    monkeypatch.setattr(Path, "home", lambda: tmp_path)',
      '    (Path.home() / ".pi").mkdir()',
    ].join("\n");
    assert.deepEqual(checkSource("tests/node/isolated-home.test.ts", tsSrc), []);
    assert.deepEqual(checkSource("tests/python/test_isolated_home.py", pySrc), []);
  });

  it("flags ModelRuntime.create() without valid isolated authPath/agentDir and allows isolated authPath", () => {
    const bad = [
      'const rt1 = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });',
      'const rt2 = await ModelRuntime.create({ modelsPath: null, authPath: undefined, refreshOnCreate: false });',
      'const rt3 = await ModelRuntime.create({ modelsPath: null, authPath: join(homedir(), ".pi/agent/auth.json") });',
    ].join("\n") + "\n";
    const good = 'const rt = await ModelRuntime.create({ modelsPath: null, authPath: join(dir, "auth.json"), refreshOnCreate: false });\n';
    assert.deepEqual(
      checkSource("packages/pi-sidecar/tests/test_ts/bad-runtime.test.ts", bad).map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.DIRECT_HOME_IO, line: 1 },
        { rule: RULES.DIRECT_HOME_IO, line: 2 },
        { rule: RULES.DIRECT_HOME_IO, line: 3 },
      ],
    );
    assert.deepEqual(checkSource("packages/pi-sidecar/tests/test_ts/good-runtime.test.ts", good), []);
  });

  // ── Rule 3: unisolated-child-home ───────────────────────────────────────

  it("flags process.env spread overriding HOME without XDG or GIT_CONFIG isolation in TS", () => {
    const src = [
      'spawnSync("node", ["-e", "1"], {',
      "  env: { ...process.env, HOME: tmpDir },",
      "});",
      "const badEnv = { ...process.env };",
      "badEnv.HOME = tmpDir;",
    ].join("\n");
    const violations = checkSource("tests/node/child-home.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNISOLATED_CHILD_HOME, line: 2 },
        { rule: RULES.UNISOLATED_CHILD_HOME, line: 4 },
      ],
    );
  });

  it("flags os.environ copy overriding HOME without XDG or GIT_CONFIG isolation in Python", () => {
    const src = [
      'env = {**os.environ, "HOME": str(tmp_path)}',
      "env2 = os.environ.copy()",
      'env2["HOME"] = str(tmp_path)',
    ].join("\n");
    const violations = checkSource("tests/python/test_child_home.py", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNISOLATED_CHILD_HOME, line: 1 },
        { rule: RULES.UNISOLATED_CHILD_HOME, line: 2 },
      ],
    );
  });

  // ── Rule 4: unisolated-git-subprocess ───────────────────────────────────

  it("flags git subprocesses in Node tests without isolatedGitEnv or GIT_CONFIG_GLOBAL", () => {
    const src = [
      'execFileSync("git", ["init", "-q"], { cwd: dir });',
      'const rawEnv = { ...process.env };',
      'spawnSync("git", ["status"], { cwd: dir, env: rawEnv });',
      'spawn("git", ["log"], { cwd: dir });',
      'execSync("git rev-parse HEAD", { cwd: dir });',
    ].join("\n");
    const violations = checkSource("tests/node/bad-git.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 1 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 3 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 4 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 5 },
      ],
    );
  });

  it("rejects pass-through GIT_CONFIG_GLOBAL inheriting process.env", () => {
    const src = [
      "const passThroughEnv = {",
      "  ...process.env,",
      "  HOME: tmpDir,",
      "  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,",
      "};",
      'execFileSync("git", ["status"], { cwd: dir, env: passThroughEnv });',
      'execFileSync("git", ["log"], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL } });',
    ].join("\n");
    const violations = checkSource("tests/node/passthrough-git.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNISOLATED_CHILD_HOME, line: 1 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 6 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 7 },
      ],
    );
  });

  // ── Rule 5: real-repo-write ─────────────────────────────────────────────

  it("flags writes under process.cwd()/.pi or REPO_ROOT in TS", () => {
    const src = [
      'fs.writeFileSync(path.join(process.cwd(), ".pi", "tmp.json"), "{}");',
      'fs.mkdirSync(path.join(REPO_ROOT, "dist"), { recursive: true });',
      'const fixture = path.join(REPO_ROOT, ".pi", "leak.txt");',
      'fs.writeFileSync(fixture, "x");',
    ].join("\n");
    const violations = checkSource("tests/node/bad-repo-write.test.ts", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.REAL_REPO_WRITE, line: 1 },
        { rule: RULES.REAL_REPO_WRITE, line: 2 },
        { rule: RULES.REAL_REPO_WRITE, line: 4 },
      ],
    );
  });

  it("flags writes under REPO_ROOT or Path.cwd()/.pi in Python", () => {
    const src = [
      '(REPO_ROOT / "dist" / "out.html").write_text("x")',
      'target = REPO_ROOT / "leak.txt"',
      'target.write_text("y")',
      '(Path.cwd() / ".pi" / "tmp").mkdir()',
    ].join("\n");
    const violations = checkSource("tests/python/test_bad_repo_write.py", src);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.REAL_REPO_WRITE, line: 1 },
        { rule: RULES.REAL_REPO_WRITE, line: 3 },
        { rule: RULES.REAL_REPO_WRITE, line: 4 },
      ],
    );
  });

  // ── Rule 6: unisolated-coms-dir ─────────────────────────────────────────

  it("flags writing .pi/pi-config-settings.json with coms_dir without COMS isolation", () => {
    const tsSrc = [
      'writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));',
      'const sp = join(workspace, ".pi", "pi-config-settings.json");',
      "writeFileSync(sp, JSON.stringify({ coms_dir: comsDir }));",
    ].join("\n");
    const pySrc = [
      '(tmp_path / ".pi" / "pi-config-settings.json").write_text(\'{"coms_dir": "/tmp/c"}\')',
    ].join("\n");
    assert.deepEqual(
      checkSource("tests/node/bad-coms.test.ts", tsSrc).map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNISOLATED_COMS_DIR, line: 1 },
        { rule: RULES.UNISOLATED_COMS_DIR, line: 3 },
      ],
    );
    assert.deepEqual(
      checkSource("tests/python/test_bad_coms.py", pySrc).map((v) => ({ rule: v.rule, line: v.line })),
      [{ rule: RULES.UNISOLATED_COMS_DIR, line: 1 }],
    );
  });

  // ── Escape hatch behavior ───────────────────────────────────────────────

  it("honors audited test-isolation-ok directives with a non-empty reason", () => {
    const tsSrc = [
      'fs.readFileSync("~/.pi/pi-config-settings.json", "utf8"); // test-isolation-ok: asserts real host file unchanged',
      "// test-isolation-ok: verifies real git guard behavior",
      'execFileSync("git", ["status"], { cwd: dir });',
    ].join("\n");
    const pySrc = [
      'Path("~/.pi/pi-config-settings.json").exists()  # test-isolation-ok: verifies host guard did not touch real file',
      "# test-isolation-ok: verifies host-home refusal path",
      '(Path.home() / ".pi").mkdir()',
    ].join("\n");
    assert.deepEqual(checkSource("tests/node/escaped.test.ts", tsSrc), []);
    assert.deepEqual(checkSource("tests/python/test_escaped.py", pySrc), []);
  });

  it("rejects empty test-isolation-ok directives without suppressing violations", () => {
    const tsSrc = [
      'execFileSync("git", ["init"], { cwd: dir }); // test-isolation-ok:',
      "// test-isolation-ok   ",
      'fs.writeFileSync("/home/alice/x", "1");',
    ].join("\n");
    const pySrc = [
      '(Path.home() / ".pi").mkdir()  # test-isolation-ok:',
    ].join("\n");
    const tsViolations = checkSource("tests/node/bad-escape.test.ts", tsSrc);
    assert.deepEqual(
      tsViolations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.INVALID_ESCAPE_HATCH, line: 1 },
        { rule: RULES.UNISOLATED_GIT_SUBPROCESS, line: 1 },
        { rule: RULES.INVALID_ESCAPE_HATCH, line: 2 },
        { rule: RULES.HARDCODED_HOME_PATH, line: 3 },
      ],
    );
    const pyViolations = checkSource("tests/python/test_bad_escape.py", pySrc);
    assert.deepEqual(
      pyViolations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.DIRECT_HOME_IO, line: 1 },
        { rule: RULES.INVALID_ESCAPE_HATCH, line: 1 },
      ],
    );
  });

  // ── CLI, explicit file args, E2E skip, structured logging ───────────────

  it("scans helper files under tests/ in default discovery mode matching pre-commit", () => {
    const root = createFixtureRoot({
      "tests/node/helpers/bad-helper.ts": 'execFileSync("git", ["init"], { cwd: dir });\n',
      "tests/node/ok.test.ts": "assert.equal(1, 1);\n",
    });
    const fullScan = checkTestIsolation(root);
    const explicitScan = checkTestIsolation(root, ["tests/node/helpers/bad-helper.ts", "tests/node/ok.test.ts"]);
    assert.equal(fullScan.ok, false);
    assert.equal(fullScan.filesScanned, 2);
    assert.deepEqual(fullScan.violations, explicitScan.violations);
    assert.equal(fullScan.violations[0]?.rule, RULES.UNISOLATED_GIT_SUBPROCESS);
  });

  it("flags direct and variable-aliased fs mutations on repo/settings path resolvers (issue #1659)", () => {
    const root = createFixtureRoot({
      "tests/node/bad-direct.test.ts":
        'import { writeFileSync } from "node:fs";\nwriteFileSync(getSettingsPath(dir), "{}");\n',
      "tests/node/bad-var.test.ts":
        'import { mkdirSync, writeFileSync } from "node:fs";\nconst f = getSettingsPath(dir);\nmkdirSync(path.dirname(f), { recursive: true });\nwriteFileSync(f, "{}");\n',
      "tests/node/bad-data-dir.test.ts":
        'import { copyFileSync } from "node:fs";\nconst d = getProjectDataDir(dir);\ncopyFileSync(src, path.join(d, "reviews.db"));\n',
      "tests/node/good-explicit.test.ts":
        'import { readFileSync, writeFileSync } from "node:fs";\nconst f = path.join(dir, ".pi", "pi-config-settings.json");\nwriteFileSync(f, "{}");\nassert.equal(getSettingsPath(dir), f);\nreadFileSync(getSettingsPath(dir), "utf-8");\n',
    });

    const direct = runCli(["--root", root, "tests/node/bad-direct.test.ts"]);
    assert.equal(direct.status, 1);
    assert.match(direct.stderr, /bad-direct\.test\.ts:2: \[real-repo-write\]/);

    const viaVar = runCli(["--root", root, "tests/node/bad-var.test.ts"]);
    assert.equal(viaVar.status, 1);
    assert.match(viaVar.stderr, /bad-var\.test\.ts:3: \[real-repo-write\]/);
    assert.match(viaVar.stderr, /bad-var\.test\.ts:4: \[real-repo-write\]/);

    const dataDir = runCli(["--root", root, "tests/node/bad-data-dir.test.ts"]);
    assert.equal(dataDir.status, 1);
    assert.match(dataDir.stderr, /bad-data-dir\.test\.ts:3: \[real-repo-write\]/);

    const good = runCli(["--root", root, "tests/node/good-explicit.test.ts"]);
    assert.equal(good.status, 0, good.stderr);
  });

  // ── Rule 7: unguarded-process-kill (issue #1916) ────────────────────────

  it("flags literal and variable pkill/killall in JS/TS process APIs", () => {
    const tsBad = [
      'execFileSync("pkill", ["-f", "pi-ws-server"]);',
      'spawn("/usr/bin/killall", ["node"]);',
      'spawnSync("/bin/bash", ["-c", "pkill -f foo"]);',
      'execSync("pkill -f pi-ws-server");',
      'exec("killall node");',
      'execFile("sh", ["-c", `killall ${name}`]);',
      'const killer = "/usr/bin/pkill";',
      'execFileSync(killer, ["-f", "pi-ws-server"]);',
      'const shellCmd = "pkill -f foo";',
      "execSync(shellCmd);",
    ].join("\n");
    const tsViolations = checkSource("tests/node/bad-kill.test.ts", tsBad);
    assert.deepEqual(
      tsViolations.map((v) => ({ rule: v.rule, line: v.line })),
      [1, 2, 3, 4, 5, 6, 8, 10].map((line) => ({ rule: RULES.UNGUARDED_PROCESS_KILL, line })),
    );
  });

  it("flags literal and variable pkill/killall in Python process APIs", () => {
    const pyBad = [
      "def test_bad():",
      '    subprocess.run(["pkill", "-f", "pi-ws-server"])',
      '    subprocess.Popen(["/usr/bin/killall", "node"])',
      '    subprocess.call("pkill -f foo", shell=True)',
      '    subprocess.check_output(["sh", "-c", "killall python"])',
      '    os.system("pkill -f pi-ws")',
      '    os.popen("killall -9 node")',
      '    killer = "/usr/bin/pkill"',
      '    subprocess.run([killer, "-f", "pi-ws-server"])',
      '    cmd = "killall node"',
      "    os.system(cmd)",
    ].join("\n");
    const pyViolations = checkSource("tests/python/test_bad_kill.py", pyBad);
    assert.deepEqual(
      pyViolations.map((v) => ({ rule: v.rule, line: v.line })),
      [2, 3, 4, 5, 6, 7, 9, 11].map((line) => ({ rule: RULES.UNGUARDED_PROCESS_KILL, line })),
    );
  });

  it("allows harmless killall strings, regex.exec, and escaped process kill checks", () => {
    const tsGood = [
      'const tmpRoot = makeTempDir("coms-killall-scope-");',
      'const id = "killall-sess";',
      'const m = /pkill/.exec("pkill -f foo");',
      'execFileSync("pkill", ["-f", "x"]); // test-isolation-ok: asserts refusal',
    ].join("\n");
    const pyGood = [
      'name = "coms-killall-scope-"',
      'subprocess.run(["pkill", "-f", "x"])  # test-isolation-ok: mocked subprocess',
    ].join("\n");
    assert.deepEqual(checkSource("tests/node/good-kill.test.ts", tsGood), []);
    assert.deepEqual(checkSource("tests/python/test_good_kill.py", pyGood), []);
  });

  it("flags unguarded registerWsHub, nested stopProcessFn, late lockfile assignment, and unrelated objects", () => {
    const tsBad = [
      'it("sibling test lacks guard", () => {',
      "  registerWsHub(pi, { reloadDispatchDelayMs: 5 });",
      "  wsHubExtension(pi);",
      "});",
      'it("nested stopProcessFn does not guard top-level opts", () => {',
      "  registerWsHub(pi, { metadata: { stopProcessFn: () => false } });",
      "});",
      'it("lockfile assigned after registration does not guard earlier call", () => {',
      "  registerWsHub(pi, { reloadDispatchDelayMs: 5 });",
      "  process.env.PI_WS_LOCKFILE = lockfilePath;",
      "});",
      'it("unrelated object property PI_WS_LOCKFILE does not guard call", () => {',
      '  const meta = { PI_WS_LOCKFILE: "/tmp/unrelated.lock" };',
      "  registerWsHub(pi);",
      "});",
      'it("null/undefined/empty/home guards do not count", () => {',
      "  process.env.PI_WS_LOCKFILE = undefined;",
      '  withSavedEnv({ PI_WS_LOCKFILE: "" });',
      '  withSavedEnv({ PI_WS_LOCKFILE: "/home/alice/.pi/ws.lock" });',
      "  registerWsHub(pi, { stopProcessFn: undefined });",
      "  registerWsHub(pi, { stopProcessFn: null });",
      "});",
    ].join("\n");
    const violations = checkSource("tests/node/ws-hub-bad.test.ts", tsBad);
    assert.deepEqual(
      violations.map((v) => ({ rule: v.rule, line: v.line })),
      [
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 2 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 3 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 6 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 9 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 14 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 20 },
        { rule: RULES.UNGUARDED_WS_HUB_REGISTER, line: 21 },
      ],
    );
  });

  // ── Rule 9: real-reload-flag-write (issue #1916) ────────────────────────

  it("flags real/relative reload.flag writes in JS/TS without duplicating real-repo-write", () => {
    const tsBad = [
      'fs.writeFileSync(".pi/run/reload.flag", "1");',
      'fs.unlinkSync("./.pi/tmp/reload.flag");',
      'const f = path.join(".pi", "run", "reload.flag");',
      'fs.writeFileSync(f, "1");',
      'fs.writeFileSync(path.join(process.cwd(), ".pi", "run", "reload.flag"), "1");',
      'fs.writeFileSync(path.join(REPO_ROOT, ".pi", "run", "reload.flag"), "1");',
    ].join("\n");
    const tsViolations = checkSource("tests/node/bad-reload.test.ts", tsBad);
    assert.deepEqual(
      tsViolations.map((v) => ({ rule: v.rule, line: v.line })),
      [1, 2, 4, 5, 6].map((line) => ({ rule: RULES.REAL_RELOAD_FLAG_WRITE, line })),
    );
  });
});

describe("folders whose tests run in memory (#2387)", () => {
  const rules = (source: string, file = "tests/node/statuspage/a.test.ts") => checkSource(file, source).map((v) => `${v.line} ${v.rule}`);
  const RULE = RULES.REAL_RESOURCE_IN_MEMORY_AREA;

  it("refuses real files, programs and ports there", () => {
    for (const load of [
      'import fs from "node:fs";', 'import * as fs from "fs";', 'import { writeFileSync } from "node:fs";', 'import { mkdtemp } from "node:fs/promises";',
      'import {\n  readFileSync,\n  rmSync,\n} from "node:fs";', 'import { spawn } from "node:child_process";', 'const fs = await import("node:fs");', 'const fs = require("fs");',
    ]) assert.deepEqual(rules(load), [`1 ${RULE}`], load);
    assert.deepEqual(rules("useMemoryFileSystem();\nserver.listen(0);"), [`2 ${RULE}`]);
  });

  it("allows the fake file system, reading sources, types, and other folders", () => {
    assert.deepEqual(rules('import fs from "node:fs";\nuseMemoryFileSystem();'), []);
    assert.deepEqual(rules('import { readFileSync, readdirSync } from "node:fs";'), []);
    assert.deepEqual(rules('import type { Stats } from "node:fs";'), []);
    assert.deepEqual(rules('import fs from "node:fs";', "tests/node/coms/a.test.ts"), []);
  });
});
