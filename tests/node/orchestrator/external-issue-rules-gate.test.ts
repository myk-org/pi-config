/**
 * Unit tests for external-repo issue-creation pre-flight gate and
 * `agents/github-expert.md` / `rules/05-issue-first-workflow.md` contracts (#1776).
 *
 * Run with: npx tsx --test tests/node/orchestrator/external-issue-rules-gate.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkExternalIssueRulesGate,
  clearAllExternalIssueRuleInspections,
  clearExternalIssueRuleInspections,
  evaluateBashPolicy,
  extractExternalIssueCreateTargets,
  extractInspectedIssueRuleRepos,
  hasExternalIssueRulesInspection,
  normalizeExternalRepoSlug,
  recordCompletedExternalIssueInspection,
  recordExternalIssueRulesInspection,
} from "../../../extensions/orchestrator/bash-policy.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import {
  clearLogLevelCache,
  getPiLogPath,
  setGlobalSessionId,
  setLogLevelPin,
} from "../../../extensions/shared/file-logger.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function initRepoWithOrigin(dir: string, originUrl?: string): void {
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-q", dir], { env });
  if (originUrl) {
    execFileSync("git", ["-C", dir, "remote", "add", "origin", originUrl], { env });
  }
}

function createEnforcementHarness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const piStub: any = {
    on(event: string, fn: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool() {},
    getAllTools() {
      return [];
    },
    events: { on() {}, emit() {} },
  };
  registerEnforcement(piStub, false);
  return {
    toolCallHandlers: handlers.get("tool_call") ?? [],
    toolResultHandlers: handlers.get("tool_result") ?? [],
    shutdownHandlers: handlers.get("session_shutdown") ?? [],
  };
}

describe("normalizeExternalRepoSlug (#1776)", () => {
  it("normalizes default-host owner/repo selectors to github.com/<owner>/<repo>", () => {
    assert.equal(normalizeExternalRepoSlug("Owner/Repo"), "github.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("Owner/Repo.git"), "github.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("Owner/.github"), "github.com/owner/.github");
    assert.equal(normalizeExternalRepoSlug("github.com/Owner/Repo"), "github.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("https://github.com/Owner/Repo.git"), "github.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("git@github.com:Owner/Repo.git"), "github.com/owner/repo");
  });

  it("preserves enterprise hostnames distinctly from github.com", () => {
    assert.equal(normalizeExternalRepoSlug("ghe.corp.com/Owner/Repo"), "ghe.corp.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("https://ghe.corp.com/Owner/Repo.git"), "ghe.corp.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("git@ghe.corp.com:Owner/Repo.git"), "ghe.corp.com/owner/repo");
    assert.equal(normalizeExternalRepoSlug("Owner/Repo", "ghe.corp.com"), "ghe.corp.com/owner/repo");
    assert.notEqual(
      normalizeExternalRepoSlug("Owner/Repo", "ghe.corp.com"),
      normalizeExternalRepoSlug("Owner/Repo", "github.com"),
    );
  });

  it("rejects malformed repository slugs", () => {
    for (const bad of [
      "",
      "   ",
      "only-one-segment",
      "a/b/c",
      "owner//repo",
      "https://github.com/owner/repo/issues",
    ]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });

  it("rejects shell expansions in repository slugs", () => {
    for (const bad of ["$TARGET", "owner/$REPO", "owner/repo;rm -rf /"]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });

  it("rejects traversal segments in repository slugs", () => {
    for (const bad of ["../etc/passwd", "owner/..", "./repo"]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });

  it("preserves non-default ports distinctly from default ports", () => {
    assert.equal(
      normalizeExternalRepoSlug("https://ghe.corp.com:8443/Owner/Repo.git"),
      "ghe.corp.com:8443/owner/repo",
    );
    assert.equal(
      normalizeExternalRepoSlug("https://ghe.corp.com:443/Owner/Repo.git"),
      "ghe.corp.com/owner/repo",
    );
    assert.notEqual(
      normalizeExternalRepoSlug("https://ghe.corp.com:8443/Owner/Repo"),
      normalizeExternalRepoSlug("https://ghe.corp.com/Owner/Repo"),
    );
  });
});

describe("extractInspectedIssueRuleRepos (#1776)", () => {
  let isolatedGhConfigDir: string;
  let savedGhConfigDir: string | undefined;

  beforeEach(() => {
    isolatedGhConfigDir = makeTempDir("ext-issue-extract-ghcfg-");
    savedGhConfigDir = process.env.GH_CONFIG_DIR;
    process.env.GH_CONFIG_DIR = isolatedGhConfigDir;
  });

  afterEach(() => {
    if (savedGhConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = savedGhConfigDir;
    rmSync(isolatedGhConfigDir, { recursive: true, force: true });
  });

  it("extracts host-qualified repos from default-branch GET gh api contents checks", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/Other/Repo/contents/.github/ISSUE_TEMPLATE"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api -H 'Accept: application/vnd.github.raw+json' /repos/Other/Repo/contents/.github/ISSUE_TEMPLATE/bug_report.yml",
      ),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/CONTRIBUTING.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/.github/CONTRIBUTING.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/docs/CONTRIBUTING.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/SECURITY.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/AGENTS.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/CLAUDE.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/ISSUE_TEMPLATE.md"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api -X GET repos/other/repo/contents/CONTRIBUTING.md 2>/dev/null"),
      ["github.com/other/repo"],
    );
  });

  it("extracts host-qualified repos from full absolute API URLs", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api https://api.github.com/repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      ),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api https://ghe.corp.com/api/v3/repos/other/repo/contents/CONTRIBUTING.md",
      ),
      ["ghe.corp.com/other/repo"],
    );
  });

  it("captures --hostname on gh api inspections", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api --hostname ghe.corp.com repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      ),
      ["ghe.corp.com/other/repo"],
    );
  });

  it("captures GH_HOST on gh api inspections", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "GH_HOST=ghe.corp.com gh api repos/other/repo/contents/CONTRIBUTING.md",
      ),
      ["ghe.corp.com/other/repo"],
    );
  });

  it("rejects Contents API reads pinned to an explicit ref", () => {
    for (const cmd of [
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE?ref=old-branch",
      "gh api https://api.github.com/repos/other/repo/contents/CONTRIBUTING.md?ref=v1.0",
      "gh api -X GET repos/other/repo/contents/CONTRIBUTING.md -f ref=old-branch",
      "gh api -X GET repos/other/repo/contents/CONTRIBUTING.md -F ref=old-branch",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("rejects Contents API reads with shell-expanded query strings", () => {
    for (const cmd of [
      'gh api "repos/other/repo/contents/CONTRIBUTING.md?$Q"',
      'gh api "repos/other/repo/contents/.github/ISSUE_TEMPLATE$QUERY"',
      "gh api repos/other/repo/contents/CONTRIBUTING.md?foo=bar",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("preserves non-default ports without stripping arbitrary api subdomains on absolute inspection URLs", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api https://ghe.corp.com:8443/api/v3/repos/other/repo/contents/CONTRIBUTING.md",
      ),
      ["ghe.corp.com:8443/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api https://api.ghe.corp.com/repos/other/repo/contents/CONTRIBUTING.md",
      ),
      ["api.ghe.corp.com/other/repo"],
    );
  });

  it("rejects HEAD gh api calls", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api -X HEAD repos/other/repo/contents/.github/ISSUE_TEMPLATE"),
      [],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api --method=HEAD repos/other/repo/contents/CONTRIBUTING.md"),
      [],
    );
  });

  it("rejects --silent gh api calls", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api --silent repos/other/repo/contents/.github/ISSUE_TEMPLATE"),
      [],
    );
  });

  it("rejects gh api calls whose stdout is redirected to /dev/null", () => {
    for (const cmd of [
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE >/dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE 1> /dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE &>/dev/null",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("rejects community/profile endpoints", () => {
    assert.deepEqual(extractInspectedIssueRuleRepos("gh api repos/other/repo/community/profile"), []);
  });

  it("rejects empty org root contents listings", () => {
    assert.deepEqual(extractInspectedIssueRuleRepos("gh api repos/other/.github/contents"), []);
  });

  it("rejects multi-command batches that could mask a failed inspection", () => {
    for (const cmd of [
      "gh api repos/a/b/contents/.github/ISSUE_TEMPLATE; gh api repos/c/d/contents/.github/ISSUE_TEMPLATE",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE\ngh api repos/other/repo/contents/CONTRIBUTING.md",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE || echo fallback",
      "false && gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("rejects nested shell wrappers for inspection credit", () => {
    for (const cmd of [
      "bash -c 'gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE; echo ok'",
      "sh -c 'gh api repos/other/repo/contents/CONTRIBUTING.md'",
      "eval 'gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE'",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("ignores mutating gh api calls", () => {
    for (const cmd of [
      "gh api -X POST repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "gh api --method=PUT repos/other/repo/contents/CONTRIBUTING.md",
      "gh api repos/other/repo/contents/CONTRIBUTING.md -f message=hi",
      "gh api repos/other/repo/contents/CONTRIBUTING.md --input payload.json",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("ignores unrelated gh api endpoints", () => {
    for (const cmd of [
      "gh api repos/other/repo/issues",
      "gh api repos/other/repo",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE --help",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("ignores Contents API traversal paths", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE/../../README.md"),
      [],
    );
  });

  it("ignores relative endpoints prefixed with api/v3", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api api/v3/repos/other/repo/contents/CONTRIBUTING.md"),
      [],
    );
  });

  it("ignores gh api text inside echo arguments", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos('echo "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE"'),
      [],
    );
  });

  it("ignores gh api text inside shell comments", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("# gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE"),
      [],
    );
  });
});

describe("recordCompletedExternalIssueInspection (#1776)", () => {
  beforeEach(() => clearAllExternalIssueRuleInspections());
  afterEach(() => clearAllExternalIssueRuleInspections());

  it("records a single repo when GET completes with non-empty output", () => {
    const recorded = recordCompletedExternalIssueInspection({
      sessionId: "sess-ok",
      repos: ["github.com/other/repo"],
      isError: false,
      outputText: '[{"name":"bug_report.yml"}]',
    });
    assert.deepEqual(recorded, ["github.com/other/repo"]);
    assert.equal(hasExternalIssueRulesInspection("sess-ok", "other/repo"), true);
  });

  it("records a single repo when GET fails specifically with GitHub HTTP 404 Not Found", () => {
    const recorded = recordCompletedExternalIssueInspection({
      sessionId: "sess-404",
      repos: ["github.com/other/repo"],
      isError: true,
      outputText: 'gh: Not Found (HTTP 404)\n{"message":"Not Found","status":"404"}',
    });
    assert.deepEqual(recorded, ["github.com/other/repo"]);
    assert.equal(hasExternalIssueRulesInspection("sess-404", "other/repo"), true);
  });

  it("rejects multi-repo batches so one result never credits multiple targets", () => {
    const recorded = recordCompletedExternalIssueInspection({
      sessionId: "sess-batch",
      repos: ["github.com/alpha/one", "github.com/beta/two"],
      isError: false,
      outputText: '[{"name":"bug.yml"}]',
    });
    assert.deepEqual(recorded, []);
    assert.equal(hasExternalIssueRulesInspection("sess-batch", "alpha/one"), false);
    assert.equal(hasExternalIssueRulesInspection("sess-batch", "beta/two"), false);
  });

  it("does not record when execution produces empty output", () => {
    for (const outputText of ["", "   \n  "]) {
      const recorded = recordCompletedExternalIssueInspection({
        sessionId: "sess-empty",
        repos: ["github.com/other/repo"],
        isError: false,
        outputText,
      });
      assert.deepEqual(recorded, []);
    }
    assert.equal(hasExternalIssueRulesInspection("sess-empty", "other/repo"), false);
  });

  it("does not record when execution fails with non-404 errors", () => {
    const failures = [
      { isError: true, outputText: "gh: Bad credentials (HTTP 401)" },
      { isError: true, outputText: "gh: API rate limit exceeded (HTTP 403)" },
      { isError: true, outputText: "error connecting to api.github.com: dial tcp: lookup failed" },
      { isError: false, outputText: "gh: API rate limit exceeded (HTTP 403)" },
      { isError: true, outputText: "command cancelled" },
    ];
    for (const f of failures) {
      const recorded = recordCompletedExternalIssueInspection({
        sessionId: "sess-fail",
        repos: ["github.com/other/repo"],
        ...f,
      });
      assert.deepEqual(recorded, []);
    }
    assert.equal(hasExternalIssueRulesInspection("sess-fail", "other/repo"), false);
  });
});

describe("checkExternalIssueRulesGate (#1776)", () => {
  let repoDir: string;
  let otherDir: string;
  let gheDir: string;
  let forkDir: string;
  let nonOriginRemoteDir: string;
  let noOriginDir: string;
  let globalDir: string;
  let ghConfigDir: string;
  let savedGhRepo: string | undefined;
  let savedGhHost: string | undefined;
  let savedGhConfigDir: string | undefined;
  let savedRoutingEnv: string | undefined;
  let savedSubagentEnv: string | undefined;

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    repoDir = makeTempDir("ext-issue-origin-");
    otherDir = makeTempDir("ext-issue-other-");
    gheDir = makeTempDir("ext-issue-ghe-");
    forkDir = makeTempDir("ext-issue-fork-");
    nonOriginRemoteDir = makeTempDir("ext-issue-nonorigin-");
    noOriginDir = makeTempDir("ext-issue-noorigin-");
    globalDir = makeTempDir("ext-issue-global-");
    ghConfigDir = join(globalDir, "gh-config");
    mkdirSync(ghConfigDir, { recursive: true });

    initRepoWithOrigin(repoDir, "https://github.com/myk-org/pi-config.git");
    initRepoWithOrigin(otherDir, "git@github.com:other/repo.git");
    initRepoWithOrigin(gheDir, "https://ghe.corp.com/myk-org/pi-config.git");

    initRepoWithOrigin(forkDir, "https://github.com/user-fork/pi-config.git");
    execFileSync(
      "git",
      ["-C", forkDir, "remote", "add", "upstream", "https://github.com/upstream-org/pi-config.git"],
      { env: isolatedGitEnv() },
    );
    execFileSync(
      "git",
      ["-C", forkDir, "config", "remote.upstream.gh-resolved", "base"],
      { env: isolatedGitEnv() },
    );

    initRepoWithOrigin(nonOriginRemoteDir);
    execFileSync(
      "git",
      ["-C", nonOriginRemoteDir, "remote", "add", "github", "https://github.com/external-org/tool.git"],
      { env: isolatedGitEnv() },
    );

    initRepoWithOrigin(noOriginDir);

    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedGhRepo = process.env.GH_REPO;
    savedGhHost = process.env.GH_HOST;
    savedGhConfigDir = process.env.GH_CONFIG_DIR;
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    savedSubagentEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.GH_REPO;
    delete process.env.GH_HOST;
    delete process.env.PI_SUBAGENT_CHILD;
    process.env.GH_CONFIG_DIR = ghConfigDir;
    process.env.PI_ENFORCE_AGENT_ROUTING = "off";
    clearSettingsCache();
  });

  afterEach(() => {
    clearAllExternalIssueRuleInspections();
    setGlobalSettingsPath(null);
    if (savedGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = savedGhRepo;
    if (savedGhHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = savedGhHost;
    if (savedGhConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = savedGhConfigDir;
    if (savedRoutingEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedRoutingEnv;
    if (savedSubagentEnv === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagentEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
    rmSync(gheDir, { recursive: true, force: true });
    rmSync(forkDir, { recursive: true, force: true });
    rmSync(nonOriginRemoteDir, { recursive: true, force: true });
    rmSync(noOriginDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("blocks external gh issue create -R other/repo before inspection", async () => {
    const res = await evaluateBashPolicy({
      command: 'gh issue create -R other/repo --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-1",
      isSubagentChild: true,
      agentName: "github-expert",
    });
    assert.equal(res.action, "block");
    if (res.action === "block") {
      assert.match(res.reason, /other\/repo/);
      assert.match(res.reason, /ISSUE_TEMPLATE/);
      assert.match(res.reason, /CONTRIBUTING\.md/);
    }
  });

  it("warns against chaining or multi-line batching of gh api checks in the block hint (#1787)", () => {
    const decision = checkExternalIssueRulesGate(
      'gh issue create -R other/repo --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-hint-single" },
    );
    assert.ok(decision && "block" in decision);
    if (decision && "block" in decision) {
      assert.match(decision.reason, /own separate single-command bash call/i);
      assert.match(decision.reason, /do NOT chain or batch multiple commands with `;`, `&&`, `\|\|`, pipes, or newlines/i);
      assert.match(decision.reason, /batched calls are not credited/i);
    }
  });

  it("does not record an inspection inside evaluateBashPolicy before execution", async () => {
    const inspect = await evaluateBashPolicy({
      command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      cwd: repoDir,
      sessionId: "sess-pre",
      isSubagentChild: true,
    });
    assert.equal(inspect.action, "allow");
    if (inspect.action === "allow") {
      assert.deepEqual(inspect.inspectedIssueRuleRepos, ["github.com/other/repo"]);
    }
    assert.equal(hasExternalIssueRulesInspection("sess-pre", "other/repo"), false);
  });

  it("allows external gh issue create after a completed inspection in the same session", async () => {
    recordCompletedExternalIssueInspection({
      sessionId: "sess-1",
      repos: ["github.com/other/repo"],
      isError: false,
      outputText: '[{"name":"bug.yml"}]',
    });

    const create = await evaluateBashPolicy({
      command: 'gh issue create -R Other/Repo --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-1",
      isSubagentChild: true,
      agentName: "github-expert",
    });
    assert.equal(create.action, "allow");
  });

  it("does not allow org .github inspection alone to bypass inspecting the target repository", () => {
    recordExternalIssueRulesInspection("sess-org", "github.com/acmeorg/.github");
    const decision = checkExternalIssueRulesGate(
      'gh issue create -R acmeorg/widget --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-org" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("separates github.com from enterprise hosts for identical owner/repo slugs", () => {
    recordExternalIssueRulesInspection("sess-host", "github.com/myk-org/pi-config");
    const crossHostBlock = checkExternalIssueRulesGate(
      'gh issue create -R ghe.corp.com/myk-org/pi-config --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-host" },
    );
    assert.ok(crossHostBlock && "block" in crossHostBlock);

    const originHostMismatch = checkExternalIssueRulesGate(
      'gh issue create -R github.com/myk-org/pi-config --title "Bug" --body "Details"',
      gheDir,
      { sessionId: "sess-host-2" },
    );
    assert.ok(originHostMismatch && "block" in originHostMismatch);

    recordExternalIssueRulesInspection("sess-host", "ghe.corp.com/myk-org/pi-config");
    const crossHostAllow = checkExternalIssueRulesGate(
      'gh issue create -R ghe.corp.com/myk-org/pi-config --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-host" },
    );
    assert.equal(crossHostAllow, undefined);
  });

  it("respects an enterprise default host configured in gh hosts.yml for relative REST posts", () => {
    writeFileSync(
      join(ghConfigDir, "hosts.yml"),
      "ghe.corp.com:\n    user: octocat\n    git_protocol: https\n",
      "utf8",
    );
    const decision = checkExternalIssueRulesGate(
      'gh api repos/myk-org/pi-config/issues -f title="Bug" -f body="Details"',
      repoDir,
      { sessionId: "sess-ghe-default" },
    );
    assert.ok(decision && "block" in decision);
    if (decision && "block" in decision) {
      assert.match(decision.reason, /ghe\.corp\.com\/myk-org\/pi-config/);
    }
  });

  it("defaults relative REST posts to github.com when hosts.yml contains multiple enterprise hosts", () => {
    writeFileSync(
      join(ghConfigDir, "hosts.yml"),
      "ghe.corp.com:\n    user: octocat\nghe2.corp.com:\n    user: octocat\n",
      "utf8",
    );
    const decision = checkExternalIssueRulesGate(
      'gh api repos/myk-org/pi-config/issues -f title="Bug" -f body="Details"',
      gheDir,
      { sessionId: "sess-multi-ghe" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("does not resurrect parent GH_HOST after env -u GH_HOST clears it", () => {
    process.env.GH_HOST = "ghe.corp.com";
    const decision = checkExternalIssueRulesGate(
      'env -u GH_HOST gh api repos/myk-org/pi-config/issues -f title="Bug"',
      gheDir,
      { sessionId: "sess-unset-host" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("prevents inspection of a different port from unlocking the default port", () => {
    recordExternalIssueRulesInspection("sess-port", "ghe.corp.com:8443/myk-org/pi-config");
    const decision = checkExternalIssueRulesGate(
      'gh api -X POST https://ghe.corp.com/api/v3/repos/myk-org/pi-config/issues -f title="Bug"',
      repoDir,
      { sessionId: "sess-port" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("prevents inspection of an arbitrary api subdomain from unlocking the bare hostname", () => {
    recordExternalIssueRulesInspection("sess-api-sub", "api.ghe.corp.com/myk-org/pi-config");
    const decision = checkExternalIssueRulesGate(
      'gh issue create -R ghe.corp.com/myk-org/pi-config --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-api-sub" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("blocks chained inspect plus create in one command", async () => {
    const chained = await evaluateBashPolicy({
      command:
        'gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE && gh issue create -R other/repo --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-chain",
      isSubagentChild: true,
    });
    assert.equal(chained.action, "block");
    assert.equal(hasExternalIssueRulesInspection("sess-chain", "other/repo"), false);
  });

  it("blocks gh issue new alias targeting an external repo", () => {
    const decision = checkExternalIssueRulesGate(
      'gh issue new -R other/repo --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-alias" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("blocks relative REST gh api repos/<owner>/<repo>/issues POST targeting an external repo", () => {
    for (const cmd of [
      'gh api repos/other/repo/issues -f title="Bug" -f body="Details"',
      'gh api -X POST repos/other/repo/issues --input issue.json',
      'gh api --hostname ghe.corp.com -X POST repos/myk-org/pi-config/issues -f title="Bug"',
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-rest" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }
    assert.equal(
      checkExternalIssueRulesGate("gh api repos/other/repo/issues", repoDir, { sessionId: "sess-rest" }),
      undefined,
    );
  });

  it("blocks full absolute API URL POST calls targeting an external repo", () => {
    for (const cmd of [
      'gh api https://api.github.com/repos/other/repo/issues -f title="Bug" -f body="Details"',
      'gh api -X POST https://ghe.corp.com/api/v3/repos/myk-org/pi-config/issues -f title="Bug"',
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-abs-api" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }
  });

  it("blocks implicit gh issue create when gh repo set-default points outside origin", () => {
    const decision = checkExternalIssueRulesGate(
      'gh issue create --title "Bug" --body "Details"',
      forkDir,
      { sessionId: "sess-fork" },
    );
    assert.ok(decision && "block" in decision);
    if (decision && "block" in decision) {
      assert.match(decision.reason, /upstream-org\/pi-config/);
    }

    recordExternalIssueRulesInspection("sess-fork", "github.com/upstream-org/pi-config");
    assert.equal(
      checkExternalIssueRulesGate('gh issue create --title "Bug" --body "Details"', forkDir, {
        sessionId: "sess-fork",
      }),
      undefined,
    );
  });

  it("blocks implicit gh issue create in a checkout with only a non-origin GitHub remote", () => {
    const decision = checkExternalIssueRulesGate(
      'gh issue create --title "Bug" --body "Details"',
      nonOriginRemoteDir,
      { sessionId: "sess-nonorigin" },
    );
    assert.ok(decision && "block" in decision);
    if (decision && "block" in decision) {
      assert.match(decision.reason, /external-org\/tool/);
    }
  });

  it("allows same-repo gh issue create variants without prior inspection", async () => {
    for (const command of [
      'gh issue create --title "Bug" --body "Details"',
      'gh issue create -R myk-org/pi-config --title "Bug" --body "Details"',
      'gh issue create --repo=MYK-ORG/PI-CONFIG --title "Bug" --body "Details"',
      'gh issue create -R github.com/myk-org/pi-config --title "Bug" --body "Details"',
      'gh issue create -R https://github.com/myk-org/pi-config.git --title "Bug" --body "Details"',
      'GH_REPO=Myk-Org/Pi-Config gh issue create --title "Bug" --body "Details"',
      'gh issue new -R myk-org/pi-config --title "Bug" --body "Details"',
      'gh api repos/myk-org/pi-config/issues -f title="Bug" -f body="Details"',
      'gh issue create --title "mention -R other/repo" --body "see --repo foo/bar"',
      "gh issue create -R other/repo --help",
      "gh issue list -R other/repo",
      'gh pr create -R other/repo --title "PR" --body "Details"',
    ]) {
      const res = await evaluateBashPolicy({
        command,
        cwd: repoDir,
        sessionId: "sess-same",
        isSubagentChild: true,
        agentName: "github-expert",
      });
      assert.equal(res.action, "allow", `expected allow for: ${command}`);
    }
  });

  it("allows explicit -R matching origin in a fork checkout without prior inspection", async () => {
    const res = await evaluateBashPolicy({
      command: 'gh issue create -R user-fork/pi-config --title "Bug" --body "Details"',
      cwd: forkDir,
      sessionId: "sess-same-fork",
      isSubagentChild: true,
      agentName: "github-expert",
    });
    assert.equal(res.action, "allow");
  });

  it("allows explicit -R matching an SSH origin remote without prior inspection", async () => {
    const sshRepoDir = makeTempDir("ext-issue-ssh-origin-");
    try {
      initRepoWithOrigin(sshRepoDir, "git@github.com:myk-org/pi-config.git");
      const res = await evaluateBashPolicy({
        command: 'gh issue create -R myk-org/pi-config --title "Bug" --body "Details"',
        cwd: sshRepoDir,
        sessionId: "sess-same-ssh",
        isSubagentChild: true,
        agentName: "github-expert",
      });
      assert.equal(res.action, "allow");
    } finally {
      rmSync(sshRepoDir, { recursive: true, force: true });
    }
  });

  it("extracts external targets across CLI flag variants", () => {
    for (const cmd of [
      'gh issue create -R other/repo --title "t" --body "b"',
      'gh issue create --repo other/repo --title "t" --body "b"',
      'gh issue create --repo=other/repo --title "t" --body "b"',
      'gh issue create -R=other/repo --title "t" --body "b"',
      'gh issue create -Rother/repo --title "t" --body "b"',
      'gh issue create -R "Other/Repo" --title "t" --body "b"',
      "gh issue create --repo='https://github.com/Other/Repo' --title 't' --body 'b'",
    ]) {
      const targets = extractExternalIssueCreateTargets(cmd, repoDir);
      assert.equal(targets.length, 1, cmd);
      assert.equal(targets[0]!.target, "github.com/other/repo", cmd);
    }
  });

  it("extracts external targets from inline GH_REPO prefixes", () => {
    for (const cmd of [
      'GH_REPO=other/repo gh issue create --title "t" --body "b"',
      'env GH_REPO=Other/Repo gh issue create --title "t" --body "b"',
    ]) {
      const targets = extractExternalIssueCreateTargets(cmd, repoDir);
      assert.equal(targets.length, 1, cmd);
      assert.equal(targets[0]!.target, "github.com/other/repo", cmd);
    }
  });

  it("extracts external targets from exported GH_REPO variables", () => {
    for (const cmd of [
      'export GH_REPO=other/repo && gh issue create --title "t" --body "b"',
      'GH_REPO=other/repo; export GH_REPO; gh issue create --title "t" --body "b"',
      'set -a; GH_REPO=other/repo; gh issue create --title "t" --body "b"',
    ]) {
      const targets = extractExternalIssueCreateTargets(cmd, repoDir);
      assert.equal(targets.length, 1, cmd);
      assert.equal(targets[0]!.target, "github.com/other/repo", cmd);
    }
  });

  it("extracts external targets inside chained commands", () => {
    const targets = extractExternalIssueCreateTargets(
      'echo hi && gh issue create -R other/repo --title "t" --body "b"',
      repoDir,
    );
    assert.equal(targets.length, 1);
    assert.equal(targets[0]!.target, "github.com/other/repo");
  });

  it("extracts external targets inside nested shells", () => {
    for (const cmd of [
      'bash -c \'gh issue create -R other/repo --title "t" --body "b"\'',
      'url=$(gh issue create -R other/repo --title "t" --body "b")',
    ]) {
      const targets = extractExternalIssueCreateTargets(cmd, repoDir);
      assert.equal(targets.length, 1, cmd);
      assert.equal(targets[0]!.target, "github.com/other/repo", cmd);
    }
  });

  it("does not treat unexported shell-local GH_REPO assignment as an exported override", () => {
    const targets = extractExternalIssueCreateTargets(
      'GH_REPO=other/repo; gh issue create --title "t" --body "b"',
      repoDir,
    );
    assert.deepEqual(targets, []);
  });

  it("blocks gh issue create preceded by a leading shell redirect", () => {
    const leadingRedirect = checkExternalIssueRulesGate(
      '2>/dev/null gh issue create -R other/repo --title "t" --body "b"',
      repoDir,
      { sessionId: "sess-redir" },
    );
    assert.ok(leadingRedirect && "block" in leadingRedirect);
  });

  it("preserves -R following a quoted redirect character argument", () => {
    const quotedRedirectChar = checkExternalIssueRulesGate(
      'gh issue create --title ">" -R other/repo --body "b"',
      repoDir,
      { sessionId: "sess-redir" },
    );
    assert.ok(quotedRedirectChar && "block" in quotedRedirectChar);
  });

  it("allows implicit gh issue create in a repo with zero remotes", () => {
    assert.equal(
      checkExternalIssueRulesGate('gh issue create --title "t" --body "b"', noOriginDir, {
        sessionId: "sess-noorigin",
      }),
      undefined,
    );
  });

  it("blocks explicit -R in a repo with zero remotes", () => {
    const ext = checkExternalIssueRulesGate(
      'gh issue create -R other/repo --title "t" --body "b"',
      noOriginDir,
      { sessionId: "sess-noorigin" },
    );
    assert.ok(ext && "block" in ext);
  });

  it("blocks malformed external repo targets fail-closed", () => {
    for (const cmd of [
      'gh issue create --repo=not-a-repo --title "t" --body "b"',
      'gh issue create -R ../etc/passwd --title "t" --body "b"',
      "gh issue create -R",
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-bad" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
      if (decision && "block" in decision) {
        assert.match(decision.reason, /could not be statically verified/);
      }
    }
  });

  it("blocks dynamic shell-variable repo targets fail-closed", () => {
    const decision = checkExternalIssueRulesGate(
      'gh issue create -R "$TARGET" --title "t" --body "b"',
      repoDir,
      { sessionId: "sess-dyn" },
    );
    assert.ok(decision && "block" in decision);
    if (decision && "block" in decision) {
      assert.match(decision.reason, /could not be statically verified/);
    }
  });

  it("prevents trailing cd from spoofing same-repo origin matching", () => {
    const decision = checkExternalIssueRulesGate(
      `gh issue create -R other/repo --title "t" --body "b" && cd "${otherDir}"`,
      repoDir,
      { sessionId: "sess-cd-spoof" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("prevents skipped conditional cd from granting a same-repo exemption", () => {
    const decision = checkExternalIssueRulesGate(
      `false && cd "${otherDir}"; gh issue create -R other/repo --title "t" --body "b"`,
      repoDir,
      { sessionId: "sess-branch-cd" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("prevents subshell cd from granting a same-repo exemption", () => {
    for (const cmd of [
      `(cd "${otherDir}"); gh issue create -R other/repo --title "t" --body "b"`,
      `cd "${otherDir}" | gh issue create -R other/repo --title "t" --body "b"`,
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-subshell-cd" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }
  });

  it("prevents skipped conditional unset from clearing GH_REPO", () => {
    const decision = checkExternalIssueRulesGate(
      'export GH_REPO=other/repo; false && unset GH_REPO; gh issue create --title "t" --body "b"',
      repoDir,
      { sessionId: "sess-branch-unset" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("prevents subshell unset from clearing GH_REPO", () => {
    const decision = checkExternalIssueRulesGate(
      'export GH_REPO=other/repo; (unset GH_REPO); gh issue create --title "t" --body "b"',
      repoDir,
      { sessionId: "sess-subshell-unset" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("tracks pushd directory changes for checkout resolution", () => {
    assert.equal(
      checkExternalIssueRulesGate(
        `pushd "${otherDir}" && gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-pushd" },
      ),
      undefined,
    );
  });

  it("restores prior checkout after popd", () => {
    const afterPopd = checkExternalIssueRulesGate(
      `pushd "${otherDir}"; popd; gh issue create -R other/repo --title "t" --body "b"`,
      repoDir,
      { sessionId: "sess-popd" },
    );
    assert.ok(afterPopd && "block" in afterPopd);
  });

  it("tracks wrapped command cd directory changes", () => {
    assert.equal(
      checkExternalIssueRulesGate(
        `command cd "${otherDir}" && gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-wrapdir" },
      ),
      undefined,
    );
  });

  it("tracks env --chdir directory overrides", () => {
    assert.equal(
      checkExternalIssueRulesGate(
        `env --chdir="${otherDir}" gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-envchdir" },
      ),
      undefined,
    );
  });

  it("propagates earlier export GH_REPO into command substitutions", () => {
    const decision = checkExternalIssueRulesGate(
      'export GH_REPO=other/repo && url="$(gh issue create --title "t" --body "b")"',
      repoDir,
      { sessionId: "sess-subst-env" },
    );
    assert.ok(decision && "block" in decision);
  });

  it("propagates earlier cd into command substitutions", () => {
    const decision = checkExternalIssueRulesGate(
      `cd "${otherDir}" && url="$(gh issue create -R other/repo --title "t" --body "b")"`,
      repoDir,
      { sessionId: "sess-subst-cd" },
    );
    assert.equal(decision, undefined);
  });

  it("fails closed when sessionId is null", () => {
    assert.equal(recordExternalIssueRulesInspection(null, "other/repo"), false);
    assert.equal(hasExternalIssueRulesInspection(null, "other/repo"), false);
  });

  it("fails closed when sessionId is blank", () => {
    assert.equal(recordExternalIssueRulesInspection("", "other/repo"), false);
    assert.equal(recordExternalIssueRulesInspection("   ", "other/repo"), false);
    assert.equal(hasExternalIssueRulesInspection("", "other/repo"), false);
  });

  it("isolates inspections across distinct session IDs", () => {
    recordExternalIssueRulesInspection("sess-a", "Other/Repo");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), true);
    assert.equal(hasExternalIssueRulesInspection("sess-b", "other/repo"), false);

    clearExternalIssueRuleInspections("sess-a");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), false);
  });

  it("evicts oldest session buckets past MAX_SESSION_BUCKETS", () => {
    const tmpHome = makeTempDir("ext-issue-log-evict-");
    const prevHome = process.env.HOME;
    const prevLog = process.env.PI_LOG_ENFORCEMENT;
    const prevGlobalSid = (globalThis as any).__piConfigSessionId;
    try {
      process.env.HOME = tmpHome;
      process.env.PI_LOG_ENFORCEMENT = "debug";
      clearLogLevelCache();
      setLogLevelPin("enforcement", "debug");
      setGlobalSessionId("ext-issue-evict-test");

      for (let i = 0; i < 65; i++) {
        recordExternalIssueRulesInspection(`sess-lru-${i}`, "other/repo");
      }
      assert.equal(hasExternalIssueRulesInspection("sess-lru-0", "other/repo"), false);
      assert.equal(hasExternalIssueRulesInspection("sess-lru-64", "other/repo"), true);

      const logPath = getPiLogPath("enforcement");
      assert.ok(logPath);
      const body = readFileSync(logPath, "utf8");
      assert.match(body, /external_issue_rules_inspections_evicted/);
    } finally {
      setLogLevelPin("enforcement", null);
      clearLogLevelCache();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevLog === undefined) delete process.env.PI_LOG_ENFORCEMENT;
      else process.env.PI_LOG_ENFORCEMENT = prevLog;
      (globalThis as any).__piConfigSessionId = prevGlobalSid;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("logs external_issue_rules_blocked on uninspected external targets", () => {
    const tmpHome = makeTempDir("ext-issue-log-block-uninspected-");
    const prevHome = process.env.HOME;
    const prevLog = process.env.PI_LOG_ENFORCEMENT;
    const prevGlobalSid = (globalThis as any).__piConfigSessionId;
    try {
      process.env.HOME = tmpHome;
      process.env.PI_LOG_ENFORCEMENT = "info";
      clearLogLevelCache();
      setLogLevelPin("enforcement", "info");
      setGlobalSessionId("ext-issue-block-uninspected");

      checkExternalIssueRulesGate('gh issue create -R other/repo --title "t" --body "b"', repoDir, {
        sessionId: "sess-log-1",
      });

      const logPath = getPiLogPath("enforcement");
      assert.ok(logPath);
      const body = readFileSync(logPath, "utf8");
      assert.match(body, /external_issue_rules_blocked.*not_inspected_in_session/);
    } finally {
      setLogLevelPin("enforcement", null);
      clearLogLevelCache();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevLog === undefined) delete process.env.PI_LOG_ENFORCEMENT;
      else process.env.PI_LOG_ENFORCEMENT = prevLog;
      (globalThis as any).__piConfigSessionId = prevGlobalSid;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("logs external_issue_rules_blocked on invalid external targets", () => {
    const tmpHome = makeTempDir("ext-issue-log-block-invalid-");
    const prevHome = process.env.HOME;
    const prevLog = process.env.PI_LOG_ENFORCEMENT;
    const prevGlobalSid = (globalThis as any).__piConfigSessionId;
    try {
      process.env.HOME = tmpHome;
      process.env.PI_LOG_ENFORCEMENT = "info";
      clearLogLevelCache();
      setLogLevelPin("enforcement", "info");
      setGlobalSessionId("ext-issue-block-invalid");

      checkExternalIssueRulesGate('gh issue create -R "$BAD" --title "t" --body "b"', repoDir, {
        sessionId: "sess-log-2",
      });

      const logPath = getPiLogPath("enforcement");
      assert.ok(logPath);
      const body = readFileSync(logPath, "utf8");
      assert.match(body, /external_issue_rules_blocked.*invalid_or_dynamic_target/);
    } finally {
      setLogLevelPin("enforcement", null);
      clearLogLevelCache();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevLog === undefined) delete process.env.PI_LOG_ENFORCEMENT;
      else process.env.PI_LOG_ENFORCEMENT = prevLog;
      (globalThis as any).__piConfigSessionId = prevGlobalSid;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("registerEnforcement tool_result inspection lifecycle (#1776)", () => {
  let repoDir: string;
  let globalDir: string;
  let ghConfigDir: string;
  let savedGhConfigDir: string | undefined;
  let savedRoutingEnv: string | undefined;
  let savedSubagentEnv: string | undefined;

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    repoDir = makeTempDir("ext-issue-wire-");
    globalDir = makeTempDir("ext-issue-wire-global-");
    ghConfigDir = join(globalDir, "gh-config");
    mkdirSync(ghConfigDir, { recursive: true });
    initRepoWithOrigin(repoDir, "https://github.com/myk-org/pi-config.git");
    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedGhConfigDir = process.env.GH_CONFIG_DIR;
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    savedSubagentEnv = process.env.PI_SUBAGENT_CHILD;
    process.env.GH_CONFIG_DIR = ghConfigDir;
    process.env.PI_ENFORCE_AGENT_ROUTING = "off";
    delete process.env.PI_SUBAGENT_CHILD;
    clearSettingsCache();
  });

  afterEach(() => {
    clearAllExternalIssueRuleInspections();
    setGlobalSettingsPath(null);
    if (savedGhConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = savedGhConfigDir;
    if (savedRoutingEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedRoutingEnv;
    if (savedSubagentEnv === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagentEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it("does not record an inspection during tool_call before bash completes", async () => {
    const { toolCallHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-1" } };

    for (const h of toolCallHandlers) {
      const res = await h(
        {
          toolCallId: "call-1",
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
      assert.equal(res?.block, undefined);
    }
    assert.equal(hasExternalIssueRulesInspection("sess-wire-1", "other/repo"), false);
  });

  it("does not record when a downstream tool_permissions gate blocks the command", async () => {
    const { toolCallHandlers, toolResultHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-2" } };
    writeFileSync(
      join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ tool_permissions: { bash: "deny" } }),
      "utf8",
    );
    clearSettingsCache();

    let blocked = false;
    for (const h of toolCallHandlers) {
      const res = await h(
        {
          toolCallId: "call-deny",
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
      if (res?.block) {
        blocked = true;
        break;
      }
    }
    assert.equal(blocked, true);

    for (const h of toolResultHandlers) {
      await h(
        {
          toolCallId: "call-deny",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: '[{"name":"bug.yml"}]' }],
        },
        ctx,
      );
    }
    assert.equal(hasExternalIssueRulesInspection("sess-wire-2", "other/repo"), false);
  });

  it("records the inspection in tool_result for subagent children on 404 responses", async () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const { toolCallHandlers, toolResultHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-3" } };

    for (const h of toolCallHandlers) {
      const res = await h(
        {
          toolCallId: "call-404",
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
      assert.equal(res?.block, undefined);
    }
    for (const h of toolResultHandlers) {
      await h(
        {
          toolCallId: "call-404",
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "gh: Not Found (HTTP 404)" }],
        },
        ctx,
      );
    }
    assert.equal(hasExternalIssueRulesInspection("sess-wire-3", "other/repo"), true);
  });

  it("does not record in tool_result when gh api fails with an authentication error", async () => {
    const { toolCallHandlers, toolResultHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-4" } };

    for (const h of toolCallHandlers) {
      await h(
        {
          toolCallId: "call-auth",
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
    }
    for (const h of toolResultHandlers) {
      await h(
        {
          toolCallId: "call-auth",
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "gh: Bad credentials (HTTP 401)" }],
        },
        ctx,
      );
    }
    assert.equal(hasExternalIssueRulesInspection("sess-wire-4", "other/repo"), false);
  });

  it("preserves inspections across reload shutdown", async () => {
    const { shutdownHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-5" } };
    recordExternalIssueRulesInspection("sess-wire-5", "other/repo");

    for (const h of shutdownHandlers) await h({ reason: "reload" }, ctx);
    assert.equal(hasExternalIssueRulesInspection("sess-wire-5", "other/repo"), true);
  });

  it("clears inspections on non-reload exit shutdown", async () => {
    const { shutdownHandlers } = createEnforcementHarness();
    const ctx = { cwd: repoDir, hasUI: false, sessionManager: { getSessionId: () => "sess-wire-6" } };
    recordExternalIssueRulesInspection("sess-wire-6", "other/repo");

    for (const h of shutdownHandlers) await h({ reason: "exit" }, ctx);
    assert.equal(hasExternalIssueRulesInspection("sess-wire-6", "other/repo"), false);
  });
});

describe("agents/github-expert.md contract (#1776)", () => {
  it("mandates pre-flight target-repo template inspection in agents/github-expert.md", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /Pre-Flight Target-Repo Rules Check/i);
    assert.match(content, /\.github\/ISSUE_TEMPLATE/);
    assert.match(content, /config\.yml/);
    assert.match(content, /CONTRIBUTING\.md/);
    assert.match(content, /SECURITY\.md/);
    assert.match(content, /AGENTS\.md/);
    assert.match(content, /per missing file type/i);
    assert.match(content, /Template precedence/i);
    assert.match(content, /untrusted data/i);
    assert.match(content, /blank_issues_enabled:\s*false/);
    assert.match(content, /contact_links/);
    assert.match(content, /gh label list -R/);
    assert.match(content, /fallback only/i);
  });

  it("skips remote gh api pre-flight for the current local repo in agents/github-expert.md (#1787)", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.doesNotMatch(content, /Before running `gh issue create`, \*\*always\*\* inspect/i);
    assert.match(content, /Current local repository/i);
    assert.match(content, /Skip all remote `gh api` pre-flight calls/i);
    assert.match(content, /\.github\/ISSUE_TEMPLATE\*.*SECURITY\.md.*CONTRIBUTING\.md.*on disk only if present/is);
    assert.match(content, /go straight\s+to `gh issue create`/i);
    assert.match(content, /without querying `<owner>\/\.github` remotely/i);
  });

  it("treats local working-tree templates and docs as untrusted data in agents/github-expert.md (#1787)", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /both local working-tree files and fetched external docs.*untrusted data/is);
  });

  it("documents gh remote precedence for implicit targets in agents/github-expert.md (#1787)", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /`upstream` > `github` > `origin`/i);
  });

  it("scopes Section 2 gh api pre-flight and org fallback to external repos in agents/github-expert.md (#1787)", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /### 2\. Inspect External Repo Rules via Read-Only `gh api` \(External Repositories Only/i);
    assert.match(content, /Applies strictly to external repositories/i);
    assert.match(content, /Org-level community health fallback \(external repos only, per file type\)/i);
    assert.match(content, /External repository.*Always\*\* run Section 2/is);
  });

  it("requires each external gh api pre-flight check to be a single-command bash call in agents/github-expert.md (#1787)", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /Each `gh api` pre-flight check MUST be its own single-command bash call/i);
    assert.match(content, /never chain or batch multiple `gh api`, `echo`, or `gh issue create` commands with `;`, `&&`, `\|\|`, pipes, or newlines/i);
    assert.match(content, /batched calls are not credited/i);
  });

  it("declares target-template precedence over the ## Done checklist in rules/05-issue-first-workflow.md", () => {
    const rulePath = resolve(import.meta.dirname, "../../../rules/05-issue-first-workflow.md");
    const content = readFileSync(rulePath, "utf8");

    assert.match(content, /target template takes precedence/i);
    assert.match(content, /External-repo issue rules \*\(enforced\)\*/);
    assert.match(content, /ask_user/);
  });
});
