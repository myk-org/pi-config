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

  it("rejects shell expansions, traversal segments, and malformed slugs", () => {
    for (const bad of [
      "",
      "   ",
      "only-one-segment",
      "a/b/c",
      "$TARGET",
      "owner/$REPO",
      "../etc/passwd",
      "owner/..",
      "./repo",
      "owner//repo",
      "owner/repo;rm -rf /",
      "https://github.com/owner/repo/issues",
    ]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });
});

describe("extractInspectedIssueRuleRepos (#1776)", () => {
  it("extracts host-qualified repos from visible GET gh api contents checks", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/Other/Repo/contents/.github/ISSUE_TEMPLATE"),
      ["github.com/other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api -H 'Accept: application/vnd.github.raw+json' /repos/Other/Repo/contents/.github/ISSUE_TEMPLATE/bug_report.yml?ref=main",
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

  it("rejects HEAD, --silent, stdout /dev/null redirects, and community/profile endpoints", () => {
    for (const cmd of [
      "gh api -X HEAD repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "gh api --method=HEAD repos/other/repo/contents/CONTRIBUTING.md",
      "gh api --silent repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE >/dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE 1> /dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE &>/dev/null",
      "gh api repos/other/repo/community/profile",
      "gh api repos/other/.github/contents",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });

  it("rejects conditional gh api branches that might not execute", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("false && gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE"),
      [],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("true || gh api repos/other/repo/contents/CONTRIBUTING.md"),
      [],
    );
  });

  it("ignores unrelated endpoints, mutating gh api calls, traversal paths, and non-gh text", () => {
    for (const cmd of [
      "gh api repos/other/repo/issues",
      "gh api repos/other/repo",
      "gh api -X POST repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "gh api --method=PUT repos/other/repo/contents/CONTRIBUTING.md",
      "gh api repos/other/repo/contents/CONTRIBUTING.md -f message=hi",
      "gh api repos/other/repo/contents/CONTRIBUTING.md --input payload.json",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE/../../README.md",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE --help",
      'echo "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE"',
      "# gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });
});

describe("recordCompletedExternalIssueInspection (#1776)", () => {
  beforeEach(() => clearAllExternalIssueRuleInspections());
  afterEach(() => clearAllExternalIssueRuleInspections());

  it("records repos when GET completes with non-empty output", () => {
    const recorded = recordCompletedExternalIssueInspection({
      sessionId: "sess-ok",
      repos: ["github.com/other/repo"],
      isError: false,
      outputText: '[{"name":"bug_report.yml"}]',
    });
    assert.deepEqual(recorded, ["github.com/other/repo"]);
    assert.equal(hasExternalIssueRulesInspection("sess-ok", "other/repo"), true);
  });

  it("records repos when GET fails specifically with GitHub HTTP 404 Not Found", () => {
    const recorded = recordCompletedExternalIssueInspection({
      sessionId: "sess-404",
      repos: ["github.com/other/repo"],
      isError: true,
      outputText: 'gh: Not Found (HTTP 404)\n{"message":"Not Found","status":"404"}',
    });
    assert.deepEqual(recorded, ["github.com/other/repo"]);
    assert.equal(hasExternalIssueRulesInspection("sess-404", "other/repo"), true);
  });

  it("does not record when output is empty or execution fails with auth, rate-limit, or network errors", () => {
    const failures = [
      { isError: false, outputText: "" },
      { isError: false, outputText: "   \n  " },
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

describe("checkExternalIssueRulesGate & evaluateBashPolicy (#1776)", () => {
  let repoDir: string;
  let otherDir: string;
  let gheDir: string;
  let forkDir: string;
  let noOriginDir: string;
  let globalDir: string;
  let savedGhRepo: string | undefined;
  let savedGhHost: string | undefined;
  let savedRoutingEnv: string | undefined;
  let savedSubagentEnv: string | undefined;

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    repoDir = makeTempDir("ext-issue-origin-");
    otherDir = makeTempDir("ext-issue-other-");
    gheDir = makeTempDir("ext-issue-ghe-");
    forkDir = makeTempDir("ext-issue-fork-");
    noOriginDir = makeTempDir("ext-issue-noorigin-");
    globalDir = makeTempDir("ext-issue-global-");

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
    initRepoWithOrigin(noOriginDir);

    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedGhRepo = process.env.GH_REPO;
    savedGhHost = process.env.GH_HOST;
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    savedSubagentEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.GH_REPO;
    delete process.env.GH_HOST;
    delete process.env.PI_SUBAGENT_CHILD;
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
    if (savedRoutingEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedRoutingEnv;
    if (savedSubagentEnv === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagentEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
    rmSync(gheDir, { recursive: true, force: true });
    rmSync(forkDir, { recursive: true, force: true });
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

  it("separates github.com and enterprise hosts for identical owner/repo slugs", () => {
    // Inspecting github.com/myk-org/pi-config must not unlock ghe.corp.com/myk-org/pi-config.
    recordExternalIssueRulesInspection("sess-host", "github.com/myk-org/pi-config");
    const crossHostBlock = checkExternalIssueRulesGate(
      'gh issue create -R ghe.corp.com/myk-org/pi-config --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-host" },
    );
    assert.ok(crossHostBlock && "block" in crossHostBlock);

    // Same owner/repo on a different host than origin is treated as external.
    const originHostMismatch = checkExternalIssueRulesGate(
      'gh issue create -R github.com/myk-org/pi-config --title "Bug" --body "Details"',
      gheDir,
      { sessionId: "sess-host-2" },
    );
    assert.ok(originHostMismatch && "block" in originHostMismatch);

    // Inspecting the exact enterprise host unlocks it.
    recordExternalIssueRulesInspection("sess-host", "ghe.corp.com/myk-org/pi-config");
    const crossHostAllow = checkExternalIssueRulesGate(
      'gh issue create -R ghe.corp.com/myk-org/pi-config --title "Bug" --body "Details"',
      repoDir,
      { sessionId: "sess-host" },
    );
    assert.equal(crossHostAllow, undefined);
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

  it("blocks REST gh api repos/<owner>/<repo>/issues POST targeting an external repo", () => {
    for (const cmd of [
      'gh api repos/other/repo/issues -f title="Bug" -f body="Details"',
      'gh api -X POST repos/other/repo/issues --input issue.json',
      'gh api --hostname ghe.corp.com -X POST repos/myk-org/pi-config/issues -f title="Bug"',
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-rest" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }

    // Read-only GET on issues endpoint stays allowed.
    assert.equal(
      checkExternalIssueRulesGate("gh api repos/other/repo/issues", repoDir, { sessionId: "sess-rest" }),
      undefined,
    );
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

  it("allows same-repo gh issue create variants", async () => {
    for (const command of [
      'gh issue create --title "Bug" --body "Details"',
      'gh issue create -R myk-org/pi-config --title "Bug" --body "Details"',
      'gh issue create --repo=MYK-ORG/PI-CONFIG --title "Bug" --body "Details"',
      'GH_REPO=Myk-Org/Pi-Config gh issue create --title "Bug" --body "Details"',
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
      });
      assert.equal(res.action, "allow", `expected allow for: ${command}`);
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

  it("extracts external targets across exported GH_REPO, inline env, chained commands, and nested shells", () => {
    for (const cmd of [
      'GH_REPO=other/repo gh issue create --title "t" --body "b"',
      'env GH_REPO=Other/Repo gh issue create --title "t" --body "b"',
      'export GH_REPO=other/repo && gh issue create --title "t" --body "b"',
      'GH_REPO=other/repo; export GH_REPO; gh issue create --title "t" --body "b"',
      'set -a; GH_REPO=other/repo; gh issue create --title "t" --body "b"',
      'echo hi && gh issue create -R other/repo --title "t" --body "b"',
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

  it("treats explicit -R as external when checkout has no origin remote while keeping implicit allowed", () => {
    assert.equal(
      checkExternalIssueRulesGate('gh issue create --title "t" --body "b"', noOriginDir, {
        sessionId: "sess-noorigin",
      }),
      undefined,
    );
    const ext = checkExternalIssueRulesGate(
      'gh issue create -R other/repo --title "t" --body "b"',
      noOriginDir,
      { sessionId: "sess-noorigin" },
    );
    assert.ok(ext && "block" in ext);
  });

  it("blocks malformed or dynamic external repo targets fail-closed", () => {
    for (const cmd of [
      'gh issue create -R "$TARGET" --title "t" --body "b"',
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

  it("prevents conditional branches, subshells, pipelines, and trailing cd from spoofing origin or clearing GH_REPO", () => {
    for (const cmd of [
      `gh issue create -R other/repo --title "t" --body "b" && cd "${otherDir}"`,
      `false && cd "${otherDir}"; gh issue create -R other/repo --title "t" --body "b"`,
      `(cd "${otherDir}"); gh issue create -R other/repo --title "t" --body "b"`,
      `cd "${otherDir}" | gh issue create -R other/repo --title "t" --body "b"`,
      'export GH_REPO=other/repo; false && unset GH_REPO; gh issue create --title "t" --body "b"',
      'export GH_REPO=other/repo; (unset GH_REPO); gh issue create --title "t" --body "b"',
    ]) {
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-branch" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }
  });

  it("tracks pushd, popd, wrapped cd, and env --chdir for effective checkout resolution", () => {
    assert.equal(
      checkExternalIssueRulesGate(
        `pushd "${otherDir}" && gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-dir" },
      ),
      undefined,
    );
    assert.equal(
      checkExternalIssueRulesGate(
        `command cd "${otherDir}" && gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-dir" },
      ),
      undefined,
    );
    assert.equal(
      checkExternalIssueRulesGate(
        `env --chdir="${otherDir}" gh issue create -R other/repo --title "t" --body "b"`,
        repoDir,
        { sessionId: "sess-dir" },
      ),
      undefined,
    );
    const afterPopd = checkExternalIssueRulesGate(
      `pushd "${otherDir}"; popd; gh issue create -R other/repo --title "t" --body "b"`,
      repoDir,
      { sessionId: "sess-dir" },
    );
    assert.ok(afterPopd && "block" in afterPopd);
  });

  it("evaluates command substitutions against in-order directory and export state", () => {
    const exportedBeforeSubst = checkExternalIssueRulesGate(
      'export GH_REPO=other/repo && url="$(gh issue create --title "t" --body "b")"',
      repoDir,
      { sessionId: "sess-subst" },
    );
    assert.ok(exportedBeforeSubst && "block" in exportedBeforeSubst);

    const cdBeforeSubst = checkExternalIssueRulesGate(
      `cd "${otherDir}" && url="$(gh issue create -R other/repo --title "t" --body "b")"`,
      repoDir,
      { sessionId: "sess-subst" },
    );
    assert.equal(cdBeforeSubst, undefined);
  });

  it("fails closed when sessionId is null or blank so ID-less contexts never share state", () => {
    assert.equal(recordExternalIssueRulesInspection(null, "other/repo"), false);
    assert.equal(recordExternalIssueRulesInspection("", "other/repo"), false);
    assert.equal(recordExternalIssueRulesInspection("   ", "other/repo"), false);
    assert.equal(hasExternalIssueRulesInspection(null, "other/repo"), false);
    assert.equal(hasExternalIssueRulesInspection("", "other/repo"), false);
  });

  it("isolates inspections across distinct session IDs", () => {
    recordExternalIssueRulesInspection("sess-a", "Other/Repo");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), true);
    assert.equal(hasExternalIssueRulesInspection("sess-b", "other/repo"), false);

    clearExternalIssueRuleInspections("sess-a");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), false);
  });

  it("evicts oldest session buckets past MAX_SESSION_BUCKETS and logs eviction", () => {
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

  it("logs external_issue_rules_blocked for both not-inspected and invalid targets", () => {
    const tmpHome = makeTempDir("ext-issue-log-block-");
    const prevHome = process.env.HOME;
    const prevLog = process.env.PI_LOG_ENFORCEMENT;
    const prevGlobalSid = (globalThis as any).__piConfigSessionId;
    try {
      process.env.HOME = tmpHome;
      process.env.PI_LOG_ENFORCEMENT = "info";
      clearLogLevelCache();
      setLogLevelPin("enforcement", "info");
      setGlobalSessionId("ext-issue-block-test");

      checkExternalIssueRulesGate('gh issue create -R other/repo --title "t" --body "b"', repoDir, {
        sessionId: "sess-log-1",
      });
      checkExternalIssueRulesGate('gh issue create -R "$BAD" --title "t" --body "b"', repoDir, {
        sessionId: "sess-log-1",
      });

      const logPath = getPiLogPath("enforcement");
      assert.ok(logPath);
      const body = readFileSync(logPath, "utf8");
      assert.match(body, /external_issue_rules_blocked.*not_inspected_in_session/);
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
  let savedRoutingEnv: string | undefined;
  let savedSubagentEnv: string | undefined;

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    repoDir = makeTempDir("ext-issue-wire-");
    globalDir = makeTempDir("ext-issue-wire-global-");
    initRepoWithOrigin(repoDir, "https://github.com/myk-org/pi-config.git");
    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    savedSubagentEnv = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_ENFORCE_AGENT_ROUTING = "off";
    delete process.env.PI_SUBAGENT_CHILD;
    clearSettingsCache();
  });

  afterEach(() => {
    clearAllExternalIssueRuleInspections();
    setGlobalSettingsPath(null);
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

  it("records the inspection in tool_result for subagent children on 200 or 404 responses", async () => {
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

describe("agents/github-expert.md and rules/05-issue-first-workflow.md contracts (#1776)", () => {
  it("documents pre-flight inspection, per-file-type org fallback, template precedence, untrusted data, fail closed, and verified labels", () => {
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

  it("declares target-template precedence over the ## Done checklist in rules/05-issue-first-workflow.md", () => {
    const rulePath = resolve(import.meta.dirname, "../../../rules/05-issue-first-workflow.md");
    const content = readFileSync(rulePath, "utf8");

    assert.match(content, /target template takes precedence/i);
    assert.match(content, /External-repo issue rules \*\(enforced\)\*/);
    assert.match(content, /ask_user/);
  });
});
