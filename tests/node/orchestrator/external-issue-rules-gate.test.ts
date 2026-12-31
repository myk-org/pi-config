/**
 * Unit tests for external-repo issue-creation pre-flight gate and
 * `rules/05-issue-first-workflow.md` contracts (#1776).
 *
 * Run with: npx tsx --test tests/node/orchestrator/external-issue-rules-gate.test.ts
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  checkExternalIssueRulesGate,
  clearAllExternalIssueRuleInspections,
  clearExternalIssueRuleInspections,
  evaluateBashPolicy,
  extractInspectedIssueRuleRepos,
  hasExternalIssueRulesInspection,
  normalizeExternalRepoSlug,
  recordCompletedExternalIssueInspection,
  recordExternalIssueRulesInspection,
} from "../../../extensions/orchestrator/bash-policy.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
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
      "$TARGET",
      "owner/$REPO",
      "owner/repo;rm -rf /",
      "../etc/passwd",
      "owner/..",
      "./repo",
    ]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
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

  it("gives no credit for a call that does not show the rules", () => {
    for (const cmd of [
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE?ref=old-branch",
      "gh api https://api.github.com/repos/other/repo/contents/CONTRIBUTING.md?ref=v1.0",
      "gh api -X GET repos/other/repo/contents/CONTRIBUTING.md -f ref=old-branch",
      "gh api -X GET repos/other/repo/contents/CONTRIBUTING.md -F ref=old-branch",
      'gh api "repos/other/repo/contents/CONTRIBUTING.md?$Q"',
      'gh api "repos/other/repo/contents/.github/ISSUE_TEMPLATE$QUERY"',
      "gh api repos/other/repo/contents/CONTRIBUTING.md?foo=bar",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE >/dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE 1> /dev/null",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE &>/dev/null",
      "gh api repos/a/b/contents/.github/ISSUE_TEMPLATE; gh api repos/c/d/contents/.github/ISSUE_TEMPLATE",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE\ngh api repos/other/repo/contents/CONTRIBUTING.md",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE || echo fallback",
      "false && gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "bash -c 'gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE; echo ok'",
      "sh -c 'gh api repos/other/repo/contents/CONTRIBUTING.md'",
      "eval 'gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE'",
      "gh api -X POST repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      "gh api --method=PUT repos/other/repo/contents/CONTRIBUTING.md",
      "gh api repos/other/repo/contents/CONTRIBUTING.md -f message=hi",
      "gh api repos/other/repo/contents/CONTRIBUTING.md --input payload.json",
      "gh api repos/other/repo/issues",
      "gh api repos/other/repo",
      "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE --help",
    ]) {
      assert.deepEqual(extractInspectedIssueRuleRepos(cmd), [], `expected empty for: ${cmd}`);
    }
  });
});

describe("recordCompletedExternalIssueInspection (#1776)", () => {
  beforeEach(() => clearAllExternalIssueRuleInspections());
  afterEach(() => clearAllExternalIssueRuleInspections());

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

  // The checkouts are only read, so one set serves all tests.
  before(() => {
    repoDir = makeTempDir("ext-issue-origin-");
    otherDir = makeTempDir("ext-issue-other-");
    gheDir = makeTempDir("ext-issue-ghe-");
    forkDir = makeTempDir("ext-issue-fork-");
    nonOriginRemoteDir = makeTempDir("ext-issue-nonorigin-");
    noOriginDir = makeTempDir("ext-issue-noorigin-");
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
  });

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    globalDir = makeTempDir("ext-issue-global-");
    ghConfigDir = join(globalDir, "gh-config");
    mkdirSync(ghConfigDir, { recursive: true });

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
    rmSync(globalDir, { recursive: true, force: true });
  });

  after(() => {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
    rmSync(gheDir, { recursive: true, force: true });
    rmSync(forkDir, { recursive: true, force: true });
    rmSync(nonOriginRemoteDir, { recursive: true, force: true });
    rmSync(noOriginDir, { recursive: true, force: true });
  });

  it("blocks external gh issue create -R other/repo before inspection", async () => {
    const res = await evaluateBashPolicy({
      command: 'gh issue create -R other/repo --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-1",
      isSubagentChild: true,
      agentName: "worker",
    });
    assert.equal(res.action, "block");
    if (res.action === "block") {
      assert.match(res.reason, /other\/repo/);
      assert.match(res.reason, /ISSUE_TEMPLATE/);
      assert.match(res.reason, /CONTRIBUTING\.md/);
    }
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
      agentName: "worker",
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
        agentName: "worker",
      });
      assert.equal(res.action, "allow", `expected allow for: ${command}`);
    }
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

  it("isolates inspections across distinct session IDs", () => {
    recordExternalIssueRulesInspection("sess-a", "Other/Repo");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), true);
    assert.equal(hasExternalIssueRulesInspection("sess-b", "other/repo"), false);

    clearExternalIssueRuleInspections("sess-a");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), false);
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
});
