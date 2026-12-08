/**
 * Unit tests for enforce_agent_routing specialist bash delegation gate (#1648).
 *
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

  it("declares enforce_agent_routing in settings-keys.json with expected metadata", () => {
    const def = SETTINGS_KEYS.enforce_agent_routing;
    assert.ok(def);
    assert.equal(def.group, "Enforcement");
    assert.equal(def.type, "string");
    assert.equal(def.env, "PI_ENFORCE_AGENT_ROUTING");
    assert.equal(def.default, "overrides");
    assert.deepEqual(def.enum, ["off", "overrides", "all"]);
  });

  it("validates allowed enum values for enforce_agent_routing", () => {
    for (const val of ["off", "overrides", "all"]) {
      const res = validateSetting("enforce_agent_routing", val);
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.value, val);
    }
  });

  it("rejects invalid values for enforce_agent_routing", () => {
    const res = validateSetting("enforce_agent_routing", "strict");
    assert.equal(res.ok, false);
  });

  it("resolves PI_ENFORCE_AGENT_ROUTING environment variable", () => {
    process.env.PI_ENFORCE_AGENT_ROUTING = "all";
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "enforce_agent_routing"), "all");
  });

  it("falls back to default when PI_ENFORCE_AGENT_ROUTING has invalid value", () => {
    process.env.PI_ENFORCE_AGENT_ROUTING = "invalid-mode";
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "enforce_agent_routing"), "overrides");
  });

  it("lists enforce_agent_routing in PROTECTED_SETTING_KEYS", () => {
    assert.equal(PROTECTED_SETTING_KEYS.has("enforce_agent_routing"), true);
  });

  it("exposes enum options in buildSettingBreakdown", () => {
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
    writeFileSync(
      join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify(settings, null, 2),
      "utf8",
    );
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

  // ── Mode selection ─────────────────────────────────────────────────

  it("allows specialist commands when mode is off", () => {
    writeProjectSettings({
      enforce_agent_routing: "off",
      agent_model: "gemini-2.5-flash",
      agent_overrides: {
        "test-runner": { model: "fast-model" },
        "github-expert": { model: "fast-model" },
        "git-expert": { model: "fast-model" },
      },
    });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git checkout -b feat/x", repoDir), undefined);
  });

  it("allows specialist commands in overrides mode when no overrides or agent_model exist", () => {
    writeProjectSettings({ enforce_agent_routing: "overrides" });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git checkout -b feat/x", repoDir), undefined);
  });

  it("blocks configured test-runner specialist in overrides mode", () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: {
        "test-runner": { model: "DeepSeek-V4.1-Flash-1017" },
      },
    });
    const res = checkSpecialistDelegationBlock("pytest -q", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /subagent\(agent="test-runner"/);
  });

  it("blocks specialist configured with provider override in overrides mode", () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: {
        "github-expert": { provider: "google" },
      },
    });
    const res = checkSpecialistDelegationBlock("gh issue view 1648", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /subagent\(agent="github-expert"/);
  });

  it("allows unconfigured specialist in overrides mode when another specialist is overridden", () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: {
        "test-runner": { model: "fast-model" },
      },
    });
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git add foo.ts", repoDir), undefined);
  });

  it("allows specialist in overrides mode when its override entry has only null fields", () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: {
        "test-runner": { provider: null, model: null },
      },
    });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
  });

  it("blocks all mapped specialists in overrides mode when agent_model is configured", () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_model: "gemini-2.5-flash",
    });
    const testRes = checkSpecialistDelegationBlock("pytest", repoDir);
    const ghRes = checkSpecialistDelegationBlock("gh pr view 1", repoDir);
    const gitRes = checkSpecialistDelegationBlock("git add a.ts", repoDir);
    assert.ok(testRes && "block" in testRes);
    assert.ok(ghRes && "block" in ghRes);
    assert.ok(gitRes && "block" in gitRes);
  });

  it("blocks all mapped specialists in all mode without agent_overrides", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const testRes = checkSpecialistDelegationBlock("pytest", repoDir);
    const ghRes = checkSpecialistDelegationBlock("gh pr list", repoDir);
    const gitRes = checkSpecialistDelegationBlock("git fetch origin", repoDir);
    assert.ok(testRes && "block" in testRes);
    assert.ok(ghRes && "block" in ghRes);
    assert.ok(gitRes && "block" in gitRes);
  });

  // ── Subagent bypass ────────────────────────────────────────────────

  it("allows all commands when PI_SUBAGENT_CHILD is 1", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    process.env.PI_SUBAGENT_CHILD = "1";
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr create", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git commit -m 'x'", repoDir), undefined);
  });

  it("allows all commands when options.isSubagentChild is true", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(
      checkSpecialistDelegationBlock("pytest -q", repoDir, { isSubagentChild: true }),
      undefined,
    );
  });

  // ── enforcement_allowed_commands escape hatch ──────────────────────

  it("exempts commands matching enforcement_allowed_commands prefix", () => {
    writeProjectSettings({
      enforce_agent_routing: "all",
      enforcement_allowed_commands: "pytest, gh pr view",
    });
    assert.equal(checkSpecialistDelegationBlock("pytest tests/a.py", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("uv run --group tests pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr view 1648", repoDir), undefined);
  });

  it("keeps non-exempt sibling commands blocked when enforcement_allowed_commands is narrow", () => {
    writeProjectSettings({
      enforce_agent_routing: "all",
      enforcement_allowed_commands: "gh pr view",
    });
    const res = checkSpecialistDelegationBlock("gh pr create --title test", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /github-expert/);
  });

  it("blocks compound command when second segment is not exempted by enforcement_allowed_commands", () => {
    writeProjectSettings({
      enforce_agent_routing: "all",
      enforcement_allowed_commands: "pytest",
    });
    const res = checkSpecialistDelegationBlock("pytest -q && gh pr create --title x", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /github-expert/);
  });

  // ── test-runner command family ─────────────────────────────────────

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
    it(`blocks test-runner command: ${cmd}`, () => {
      writeProjectSettings({ enforce_agent_routing: "all" });
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, `expected block for: ${cmd}`);
      assert.match(res.reason, /subagent\(agent="test-runner"/);
    });
  }

  for (const cmd of [
    "npm run typecheck",
    "npm run check:arch",
    "npx tsx scripts/check-architecture.mjs",
    "node scripts/check-test-isolation.mjs",
    "go build ./...",
    "cargo build",
    "pytest --version",
  ]) {
    it(`allows non-test command: ${cmd}`, () => {
      writeProjectSettings({ enforce_agent_routing: "all" });
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined);
    });
  }

  // ── github-expert command family ───────────────────────────────────

  for (const cmd of [
    "gh pr list",
    "gh issue view 1648",
    "gh pr create --title feat --body body",
    "gh api repos/myk-org/pi-config",
  ]) {
    it(`blocks github-expert command: ${cmd}`, () => {
      writeProjectSettings({ enforce_agent_routing: "all" });
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, `expected block for: ${cmd}`);
      assert.match(res.reason, /subagent\(agent="github-expert"/);
    });
  }

  // ── git-expert mutating vs read-only subcommands ───────────────────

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
    it(`blocks mutating git command: ${cmd}`, () => {
      writeProjectSettings({ enforce_agent_routing: "all" });
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, `expected block for: ${cmd}`);
      assert.match(res.reason, /subagent\(agent="git-expert"/);
    });
  }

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
    it(`allows read-only git command: ${cmd}`, () => {
      writeProjectSettings({ enforce_agent_routing: "all" });
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined);
    });
  }

  // ── Compound chains, env prefixes, wrappers, subshells ─────────────

  it("blocks test-runner inside compound cd chain", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("cd packages/pi-sidecar && pytest -q", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks specialist command preceded by inline env assignments", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock('FOO=1 BAR="hello world" pytest -q', repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks specialist command preceded by env wrapper flags", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("env -u CI FOO=1 gh pr list", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /github-expert/);
  });

  it("blocks specialist command preceded by rtk prefix", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("rtk pytest -q", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks git staging wrapped with rtk", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("rtk git add file.ts", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("blocks git staging wrapped with path-qualified rtk", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("/usr/local/bin/rtk proxy git add file.ts", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("blocks git staging hidden after quoted closing paren inside substitution", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock('echo "$(printf \')\'; git add file.ts)"', repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("allows escaped dollar substitution inside double quotes", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock('echo "\\$(git add file.ts)"', repoDir), undefined);
  });

  it("allows escaped backtick substitution inside double quotes", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock('echo "\\`pytest -q\\`"', repoDir), undefined);
  });

  it("blocks deeply chained eval test invocations", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("eval eval eval eval pytest -q", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks deeply nested bash -c test invocations", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock(
      'bash -c "bash -c \\"bash -c \'bash -c pytest\'\\""',
      repoDir,
    );
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks python -m pytest even when an argument names statuspage.py", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("python -m pytest /tmp/statuspage.py", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks uv run pytest even when an argument names statuspage.py", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("uv run pytest scripts/statuspage/statuspage.py", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("accepts comma-separated enforcement_allowed_commands in executeAction", () => {
    writeProjectSettings({
      enforcement_allowed_commands: "pytest, echo allowlist-ok",
    });
    const res = executeAction("echo allowlist-ok", repoDir);
    assert.equal(res.success, true);
    assert.match(res.output, /allowlist-ok/);
  });

  it("steers block reason to enforce_agent_routing rather than enforcement_allowed_commands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("pytest -q", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /enforce_agent_routing/);
    assert.doesNotMatch(res.reason, /enforcement_allowed_commands/);
  });

  it("blocks mutating git chained after read-only git status", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("git status && git add foo.ts", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("blocks specialist command inside command substitution", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock('echo "$(gh issue view 1648)"', repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /github-expert/);
  });

  it("blocks test-runner inside unquoted command substitution", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("echo $(pytest -q)", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks test-runner inside unquoted process substitution", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("cat <(pytest -q)", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  it("blocks git mutation inside unquoted command substitution", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("echo $(git add file.ts)", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("blocks specialist command inside bash -c script", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock('bash -c "pytest -q"', repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /test-runner/);
  });

  // ── Non-false-positives and safe helper exemptions ─────────────────

  it("ignores specialist keywords inside single-quoted echo string", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("echo 'pytest && gh pr create && git push'", repoDir), undefined);
  });

  it("ignores specialist keywords inside double-quoted echo string", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock('echo "pytest && gh pr create && git commit"', repoDir), undefined);
  });

  it("ignores specialist keywords inside ripgrep search arguments", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock('rg "pytest" tests/', repoDir), undefined);
  });

  it("ignores specialist keywords inside heredoc body", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const cmd = "cat <<'EOF'\npytest -q\ngh pr create\ngit push origin main\nEOF";
    assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined);
  });

  it("ignores specialist keywords inside shell comment lines", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("# pytest -q\necho done", repoDir), undefined);
  });

  it("never blocks myk-pi-tools invocations", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("uv run myk-pi-tools reviews poll --source qodo", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("uvx myk-pi-tools@latest reviews poll --source qodo", repoDir), undefined);
  });

  it("never blocks statuspage.py helper script", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("uv run python3 scripts/statuspage/statuspage.py", repoDir), undefined);
  });

  it("never blocks .dev/deploy-*.sh deploy scripts", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("bash .dev/deploy-local.sh", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock(".dev/deploy-local.sh", repoDir), undefined);
  });

  it("never blocks direct development/deploy-*.sh invocations", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("development/deploy-all.sh", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("./development/deploy-extensions.sh", repoDir), undefined);
  });

  it("never blocks bash development/deploy-*.sh shell invocations", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    assert.equal(checkSpecialistDelegationBlock("bash development/deploy-all.sh", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("bash ./development/deploy-python.sh", repoDir), undefined);
  });

  it("still blocks git add when targeting development/deploy-*.sh", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("git add development/deploy-all.sh", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  it("still blocks git add when targeting statuspage.py", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("git add scripts/statuspage/statuspage.py", repoDir);
    assert.ok(res && "block" in res);
    assert.match(res.reason, /git-expert/);
  });

  // ── Wiring through evaluateBashPolicy & registerEnforcement ────────

  it("blocks through evaluateBashPolicy for top-level orchestrator", async () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: { "test-runner": { model: "fast-model" } },
    });
    const decision = await evaluateBashPolicy({
      command: "pytest -q",
      cwd: repoDir,
      isSubagentChild: false,
    });
    assert.equal(decision.action, "block");
    if (decision.action === "block") {
      assert.match(decision.reason, /subagent\(agent="test-runner"/);
    }
  });

  it("blocks through registerEnforcement tool_call hook", async () => {
    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: { "github-expert": { model: "fast-model" } },
    });
    const hooks = new Map<string, Function>();
    registerEnforcement({
      on: (name: string, fn: Function) => {
        if (!hooks.has(name)) hooks.set(name, fn);
      },
      registerTool: () => {},
      registerCommand: () => {},
      getAllTools: () => [],
    } as any);
    const toolCall = hooks.get("tool_call");
    assert.ok(toolCall);
    const result = await toolCall!(
      { toolName: "bash", input: { command: "gh pr list" } },
      { cwd: repoDir, hasUI: false },
    );
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /subagent\(agent="github-expert"/);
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
      const resp = await fetch(
        `http://127.0.0.1:${port}/api/settings?cwd=${encodeURIComponent(repoDir)}&category=Enforcement`,
      );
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
