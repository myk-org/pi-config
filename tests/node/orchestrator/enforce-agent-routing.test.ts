/**
 * Unit tests for enforce_agent_routing specialist bash delegation gate (#1648).
 * Run with: npx tsx --test tests/node/orchestrator/enforce-agent-routing.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import {
  checkSpecialistDelegationBlock,
  evaluateBashPolicy,
} from "../../../extensions/orchestrator/bash-policy.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { executeAction } from "../../../extensions/orchestrator/enforcement-rules.js";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { PROTECTED_SETTING_KEYS } from "../../../extensions/orchestrator/settings-tools.js";
import { buildSettingBreakdown } from "../../../extensions/orchestrator/settings-tui-helpers.js";
import { createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("enforce_agent_routing settings schema (#1648)", () => {
  let repoDir: string;
  let globalDir: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    repoDir = makeTempDir("enforce-routing-schema-");
    execFileSync("git", ["init", "-q", repoDir], { env: isolatedGitEnv() });
    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("enforce-routing-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    delete process.env.PI_ENFORCE_AGENT_ROUTING;
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    if (savedEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("declares metadata, validates enum values, resolves env with fallback, and marks key protected", () => {
    const def = SETTINGS_KEYS.enforce_agent_routing;
    assert.ok(def);
    assert.equal(def.group, "Enforcement");
    assert.equal(def.type, "string");
    assert.equal(def.env, "PI_ENFORCE_AGENT_ROUTING");
    assert.equal(def.default, "overrides");
    assert.deepEqual(def.enum, ["off", "overrides", "all"]);
    assert.equal(PROTECTED_SETTING_KEYS.has("enforce_agent_routing"), true);

    for (const val of ["off", "overrides", "all"]) {
      const res = validateSetting("enforce_agent_routing", val);
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.value, val);
    }
    assert.equal(validateSetting("enforce_agent_routing", "strict").ok, false);

    process.env.PI_ENFORCE_AGENT_ROUTING = "all";
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "enforce_agent_routing"), "all");

    process.env.PI_ENFORCE_AGENT_ROUTING = "invalid-mode";
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "enforce_agent_routing"), "overrides");

    const breakdown = buildSettingBreakdown(repoDir, "enforce_agent_routing");
    assert.ok(breakdown);
    assert.equal(breakdown.category, "Enforcement");
    assert.equal(breakdown.effective, "overrides");
    assert.deepEqual(breakdown.enum, ["off", "overrides", "all"]);
  });
});

describe("checkSpecialistDelegationBlock (#1648)", () => {
  let repoDir: string;
  let globalDir: string;
  let savedSubagent: string | undefined;
  let savedRoutingEnv: string | undefined;
  let savedAllowedEnv: string | undefined;

  function writeProjectSettings(settings: Record<string, unknown>): void {
    writeFileSync(join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify(settings, null, 2), "utf8");
    clearSettingsCache();
  }

  beforeEach(() => {
    repoDir = makeTempDir("enforce-routing-gate-");
    execFileSync("git", ["init", "-q", repoDir], { env: isolatedGitEnv() });
    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("enforce-routing-gate-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedSubagent = process.env.PI_SUBAGENT_CHILD;
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    savedAllowedEnv = process.env.PI_ENFORCEMENT_ALLOWED_COMMANDS;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_ENFORCE_AGENT_ROUTING;
    delete process.env.PI_ENFORCEMENT_ALLOWED_COMMANDS;
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    if (savedSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagent;
    if (savedRoutingEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedRoutingEnv;
    if (savedAllowedEnv === undefined) delete process.env.PI_ENFORCEMENT_ALLOWED_COMMANDS;
    else process.env.PI_ENFORCEMENT_ALLOWED_COMMANDS = savedAllowedEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  function assertBlocked(
    res: ReturnType<typeof checkSpecialistDelegationBlock>,
    pattern: RegExp,
    label: string,
  ): void {
    assert.ok(res && "block" in res, `expected block for: ${label}`);
    assert.match(res.reason, pattern, label);
  }

  it("enforces off, overrides (per specialist/provider/null/agent_model), and all modes", () => {
    writeProjectSettings({
      enforce_agent_routing: "off",
      agent_model: "gemini-2.5-flash",
      agent_overrides: { "test-runner": { model: "fast" }, "github-expert": { model: "fast" }, "git-expert": { model: "fast" } },
    });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git checkout -b feat/x", repoDir), undefined);

    writeProjectSettings({ enforce_agent_routing: "overrides" });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);

    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: { "test-runner": { model: "fast-model" }, "github-expert": { provider: "google" }, "git-expert": { model: "fast-model" } },
    });
    assertBlocked(checkSpecialistDelegationBlock("pytest -q", repoDir), /subagent\(agent="test-runner"/, "overrides test-runner");
    // Short git and gh commands run directly, whatever their agents are configured to use
    assert.equal(checkSpecialistDelegationBlock("gh issue view 1648", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git add foo.ts", repoDir), undefined);

    // Null-only override does not trigger blocking
    writeProjectSettings({ enforce_agent_routing: "overrides", agent_overrides: { "test-runner": { provider: null, model: null } } });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);

    writeProjectSettings({ enforce_agent_routing: "overrides", agent_model: "gemini-2.5-flash" });
    assertBlocked(checkSpecialistDelegationBlock("pytest", repoDir), /test-runner/, "agent_model");

    writeProjectSettings({ enforce_agent_routing: "overrides", low_tier_models: ["p/cheap"] });
    assertBlocked(checkSpecialistDelegationBlock("pytest", repoDir), /test-runner/, "a tier list");
    assert.equal(checkSpecialistDelegationBlock("git fetch origin", repoDir), undefined);

    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of ["pytest", "gh pr list", "git fetch origin"]) {
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, cmd);
    }
  });

  it("bypasses delegation checks for subagent children via option or PI_SUBAGENT_CHILD", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir, { isSubagentChild: true }), undefined);
    process.env.PI_SUBAGENT_CHILD = "1";
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr create", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git commit -m 'x'", repoDir), undefined);
  });

  it("honors enforcement_allowed_commands prefixes per segment without exempting siblings", () => {
    writeProjectSettings({ enforce_agent_routing: "all", enforcement_allowed_commands: "pytest, gh pr view" });
    assert.equal(checkSpecialistDelegationBlock("pytest tests/a.py", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("uv run --group tests pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr view 1648", repoDir), undefined);

    assertBlocked(checkSpecialistDelegationBlock("gh pr create --title test", repoDir), /github-expert/, "non-exempt sibling");
    assertBlocked(checkSpecialistDelegationBlock("pytest -q && gh pr create --title x", repoDir), /github-expert/, "compound second segment");

    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("pytest -q", repoDir);
    assertBlocked(res, /enforce_agent_routing/, "guidance steers to enforce_agent_routing");
    assert.doesNotMatch(res!.reason, /enforcement_allowed_commands/);
  });

  it("accepts comma-separated enforcement_allowed_commands in executeAction", () => {
    writeProjectSettings({ enforcement_allowed_commands: "pytest, echo allowlist-ok" });
    const execRes = executeAction("echo allowlist-ok", repoDir);
    assert.equal(execRes.success, true);
    assert.match(execRes.output, /allowlist-ok/);
  });

  it("blocks test-runner command family", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      "pytest",
      "pytest tests/python/test_settings.py -q",
      "uv run --group tests pytest",
      "python3 -m pytest tests/",
      "tox",
      "prek run --all-files",
      "pre-commit run --all-files",
      "npm test",
      "npm run test",
      "npm --prefix extensions/pidash/pidash-ui run test:unit",
      "npx tsx --test tests/node/orchestrator/enforcement.test.ts",
      "node --test tests/sample.test.mjs",
      "vitest run",
      "npx vitest",
      "jest",
      "npx jest --watchAll=false",
      "go test ./...",
      "cargo test",
      "mvn test",
      "mvn -B -f pom.xml test",
      "gradle test",
      "./gradlew :app:test",
    ]) {
      assertBlocked(checkSpecialistDelegationBlock(cmd, repoDir), /subagent\(agent="test-runner"/, cmd);
    }
  });

  it("allows non-test build and check commands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      "npm run typecheck",
      "npm run check:arch",
      "npx tsx scripts/check-architecture.mjs",
      "node scripts/check-test-isolation.mjs",
      "go build ./...",
      "cargo build",
      "pytest --version",
    ]) {
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined, `expected allow: ${cmd}`);
    }
  });

  it("blocks github-expert command family", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      "gh pr list",
      "gh issue view 1648",
      "gh pr create --title feat --body body",
      "gh api repos/myk-org/pi-config",
    ]) {
      assertBlocked(checkSpecialistDelegationBlock(cmd, repoDir), /subagent\(agent="github-expert"/, cmd);
    }
  });

  it("blocks mutating git subcommands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      "git commit -m 'feat: test'",
      "git push origin feat/x",
      "git pull origin main",
      "git fetch origin",
      "git checkout feat/x",
      "git switch -c feat/x",
      "git branch feat/new-branch",
      "git branch -d feat/old",
      "git branch -D feat/old",
      "git branch -a -D feat/old",
      "git branch -m old new",
      "git merge origin/main",
      "git rebase origin/main",
      "git worktree add ../wt feat/x",
      "git worktree remove ../wt",
      "git worktree prune",
      "git add extensions/orchestrator/bash-policy.ts",
      "git reset --soft HEAD~1",
      "git cherry-pick abc1234",
      "git rm foo.ts",
      "git restore foo.ts",
      "git revert HEAD",
      "git update-index --assume-unchanged foo.ts",
      "git mv a.ts b.ts",
      "git am patch.mbox",
      "git clean -fd",
      "git tag v1.0.0",
      "git tag -a v1.0.0 -m 'release'",
      "git tag -d v1.0.0",
      "git stash",
      "git stash push -m wip",
      "git stash pop",
      "git stash drop",
      "git -C /tmp/other-repo add foo.ts",
    ]) {
      assertBlocked(checkSpecialistDelegationBlock(cmd, repoDir), /subagent\(agent="git-expert"/, cmd);
    }
  });

  it("allows read-only git subcommands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      "git status",
      "git status --short",
      "git diff",
      "git diff --stat main...HEAD",
      "git log -n 5 --oneline",
      "git rev-parse --show-toplevel",
      "git show HEAD --stat",
      "git ls-files",
      "git branch",
      "git branch --show-current",
      "git branch -a",
      "git branch -l",
      "git branch --list",
      "git branch -vv",
      "git worktree list",
      "git worktree list --porcelain",
      "git tag",
      "git tag -l",
      "git tag --list 'v*'",
      "git stash list",
      "git stash show -p",
      "git --no-pager diff",
    ]) {
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined, `expected allow: ${cmd}`);
    }
  });

  it("blocks wrapped, chained, nested, and substitution-hidden specialist commands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const cases: [string, RegExp][] = [
      ["cd packages/pi-sidecar && pytest -q", /test-runner/],
      ['FOO=1 BAR="hello world" pytest -q', /test-runner/],
      ["env -u CI FOO=1 gh pr list", /github-expert/],
      ["rtk pytest -q", /test-runner/],
      ["rtk git add file.ts", /git-expert/],
      ["/usr/local/bin/rtk proxy git add file.ts", /git-expert/],
      ['echo "$(printf \')\'; git add file.ts)"', /git-expert/],
      ["eval eval eval eval pytest -q", /test-runner/],
      ['bash -c "bash -c \\"bash -c \'bash -c pytest\'\\""', /test-runner/],
      ["python -m pytest /tmp/statuspage.py", /test-runner/],
      ["uv run pytest scripts/statuspage/statuspage.py", /test-runner/],
      ["git status && git add foo.ts", /git-expert/],
      ['echo "$(gh issue view 1648)"', /github-expert/],
      ["echo $(pytest -q)", /test-runner/],
      ["cat <(pytest -q)", /test-runner/],
      ["echo $(git add file.ts)", /git-expert/],
      ['bash -c "pytest -q"', /test-runner/],
      ["git add development/deploy-all.sh", /git-expert/],
      ["git add scripts/statuspage/statuspage.py", /git-expert/],
    ];
    for (const [cmd, pat] of cases) {
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, `expected block: ${cmd}`);
      assert.match(res.reason, pat, cmd);
    }
  });

  it("ignores quoted/heredoc/comment mentions and exempts myk-pi-tools, statuspage.py, and deploy scripts", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    for (const cmd of [
      'echo "\\$(git add file.ts)"',
      'echo "\\`pytest -q\\`"',
      "echo 'pytest && gh pr create && git push'",
      'echo "pytest && gh pr create && git commit"',
      'rg "pytest" tests/',
      "cat <<'EOF'\npytest -q\ngh pr create\ngit push origin main\nEOF",
      "# pytest -q\necho done",
      "uv run myk-pi-tools reviews poll --source qodo",
      "uvx myk-pi-tools@latest reviews poll --source qodo",
      "uv run python3 scripts/statuspage/statuspage.py",
      "bash .dev/deploy-local.sh",
      ".dev/deploy-local.sh",
      "development/deploy-all.sh",
      "./development/deploy-extensions.sh",
      "bash development/deploy-all.sh",
      "bash ./development/deploy-python.sh",
    ]) {
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined, `expected allow: ${cmd}`);
    }
  });

  it("wires delegation blocking through evaluateBashPolicy and registerEnforcement", async () => {
    writeProjectSettings({
      enforce_agent_routing: "all",
    });

    const policyDecision = await evaluateBashPolicy({ command: "pytest -q", cwd: repoDir, isSubagentChild: false });
    assert.equal(policyDecision.action, "block");
    assert.match(policyDecision.reason, /subagent\(agent="test-runner"/);

    const hooks = new Map<string, Function>();
    registerEnforcement({
      on: (name: string, fn: Function) => { if (!hooks.has(name)) hooks.set(name, fn); },
      registerTool: () => {},
      registerCommand: () => {},
      getAllTools: () => [],
    } as any);
    const hookRes = await hooks.get("tool_call")!(
      { toolName: "bash", input: { command: "gh pr list" } },
      { cwd: repoDir, hasUI: false },
    );
    assert.equal(hookRes?.block, true);
    assert.match(hookRes?.reason ?? "", /subagent\(agent="github-expert"/);
  });

  it("serves enforce_agent_routing over live loopback HTTP /api/settings", async () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    let port = 0;
    const router = createPidashApiRouter({
      getPort: () => port,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (!router(url, req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/settings?cwd=${encodeURIComponent(repoDir)}&category=Enforcement`);
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { settings: Array<Record<string, unknown>> };
      const entry = body.settings.find((s) => s.key === "enforce_agent_routing");
      assert.ok(entry);
      assert.equal(entry.effective, "all");
      assert.equal(entry.source, "P");
      assert.deepEqual(entry.enum, ["off", "overrides", "all"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
