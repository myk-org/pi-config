/**
 * Unit tests for enforce_agent_routing specialist bash delegation gate (#1648).
 * Run with: npx tsx --test tests/node/orchestrator/enforce-agent-routing.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkSpecialistDelegationBlock,
} from "../../../extensions/orchestrator/bash-policy.js";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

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
      agent_overrides: { "test-runner": { model: "fast" } },
    });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("git checkout -b feat/x", repoDir), undefined);

    writeProjectSettings({ enforce_agent_routing: "overrides" });
    assert.equal(checkSpecialistDelegationBlock("pytest -q", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("gh pr list", repoDir), undefined);

    writeProjectSettings({
      enforce_agent_routing: "overrides",
      agent_overrides: { "test-runner": { model: "fast-model" } },
    });
    assertBlocked(checkSpecialistDelegationBlock("pytest -q", repoDir), /subagent\(agent="test-runner"/, "overrides test-runner");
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
    assertBlocked(checkSpecialistDelegationBlock("pytest", repoDir), /test-runner/, "all");
    // git and gh have no agent, so no mode blocks them
    for (const cmd of ["gh pr create --title x", "git fetch origin", "git commit -m 'x'", "git -C /tmp/other add a.ts"]) {
      assert.equal(checkSpecialistDelegationBlock(cmd, repoDir), undefined, cmd);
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
    writeProjectSettings({ enforce_agent_routing: "all", enforcement_allowed_commands: "pytest, npm run lint" });
    assert.equal(checkSpecialistDelegationBlock("pytest tests/a.py", repoDir), undefined);
    assert.equal(checkSpecialistDelegationBlock("uv run --group tests pytest -q", repoDir), undefined);

    assertBlocked(checkSpecialistDelegationBlock("tox", repoDir), /test-runner/, "non-exempt sibling");
    assertBlocked(checkSpecialistDelegationBlock("pytest -q && tox", repoDir), /test-runner/, "compound second segment");

    writeProjectSettings({ enforce_agent_routing: "all" });
    const res = checkSpecialistDelegationBlock("pytest -q", repoDir);
    assertBlocked(res, /enforce_agent_routing/, "guidance steers to enforce_agent_routing");
    assert.doesNotMatch(res!.reason, /enforcement_allowed_commands/);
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

  it("blocks wrapped, chained, nested, and substitution-hidden specialist commands", () => {
    writeProjectSettings({ enforce_agent_routing: "all" });
    const cases: [string, RegExp][] = [
      ["cd packages/pi-sidecar && pytest -q", /test-runner/],
      ['FOO=1 BAR="hello world" pytest -q', /test-runner/],
      ["rtk pytest -q", /test-runner/],
      ['echo "$(printf \')\'; pytest -q)"', /test-runner/],
      ["git status && pytest -q", /test-runner/],
      ["eval eval eval eval pytest -q", /test-runner/],
      ['bash -c "bash -c \\"bash -c \'bash -c pytest\'\\""', /test-runner/],
      ["python -m pytest /tmp/statuspage.py", /test-runner/],
      ["uv run pytest scripts/statuspage/statuspage.py", /test-runner/],
      ["echo $(pytest -q)", /test-runner/],
      ["cat <(pytest -q)", /test-runner/],
      ['bash -c "pytest -q"', /test-runner/],
    ];
    for (const [cmd, pat] of cases) {
      const res = checkSpecialistDelegationBlock(cmd, repoDir);
      assert.ok(res && "block" in res, `expected block: ${cmd}`);
      assert.match(res.reason, pat, cmd);
    }
  });
});
