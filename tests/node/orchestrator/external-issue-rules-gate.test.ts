/**
 * Unit tests for external-repo `gh issue create` pre-flight gate and
 * `agents/github-expert.md` issue-rules contract (#1776).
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

describe("normalizeExternalRepoSlug (#1776)", () => {
  it("normalizes owner/repo, host/owner/repo, HTTPS, and SSH URLs to lowercase", () => {
    assert.equal(normalizeExternalRepoSlug("Owner/Repo"), "owner/repo");
    assert.equal(normalizeExternalRepoSlug("Owner/Repo.git"), "owner/repo");
    assert.equal(normalizeExternalRepoSlug("Owner/.github"), "owner/.github");
    assert.equal(normalizeExternalRepoSlug("github.com/Owner/Repo"), "owner/repo");
    assert.equal(normalizeExternalRepoSlug("https://github.com/Owner/Repo.git"), "owner/repo");
    assert.equal(normalizeExternalRepoSlug("git@github.com:Owner/Repo.git"), "owner/repo");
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
    ]) {
      assert.equal(normalizeExternalRepoSlug(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });
});

describe("extractInspectedIssueRuleRepos (#1776)", () => {
  it("extracts normalized repos from read-only gh api issue-rule and org .github checks", () => {
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/Other/Repo/contents/.github/ISSUE_TEMPLATE"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos(
        "gh api -H 'Accept: application/vnd.github.raw+json' /repos/Other/Repo/contents/.github/ISSUE_TEMPLATE/bug_report.yml?ref=main",
      ),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/CONTRIBUTING.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/.github/CONTRIBUTING.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/docs/CONTRIBUTING.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/SECURITY.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/AGENTS.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/CLAUDE.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/contents/ISSUE_TEMPLATE.md"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/other/repo/community/profile"),
      ["other/repo"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/OtherOrg/.github/contents/.github/ISSUE_TEMPLATE"),
      ["otherorg/.github"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api repos/OtherOrg/.github/contents"),
      ["otherorg/.github"],
    );
    assert.deepEqual(
      extractInspectedIssueRuleRepos("gh api -X GET repos/other/repo/contents/CONTRIBUTING.md 2>/dev/null"),
      ["other/repo"],
    );
  });

  it("ignores unrelated endpoints, mutating gh api calls, traversal paths, comments, and echo spoofing", () => {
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

describe("checkExternalIssueRulesGate & evaluateBashPolicy (#1776)", () => {
  let repoDir: string;
  let otherDir: string;
  let noOriginDir: string;
  let globalDir: string;
  let savedGhRepo: string | undefined;
  let savedRoutingEnv: string | undefined;

  beforeEach(() => {
    clearAllExternalIssueRuleInspections();
    repoDir = makeTempDir("ext-issue-origin-");
    otherDir = makeTempDir("ext-issue-other-");
    noOriginDir = makeTempDir("ext-issue-noorigin-");
    globalDir = makeTempDir("ext-issue-global-");
    initRepoWithOrigin(repoDir, "https://github.com/myk-org/pi-config.git");
    initRepoWithOrigin(otherDir, "git@github.com:other/repo.git");
    initRepoWithOrigin(noOriginDir);
    mkdirSync(join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    savedGhRepo = process.env.GH_REPO;
    savedRoutingEnv = process.env.PI_ENFORCE_AGENT_ROUTING;
    delete process.env.GH_REPO;
    process.env.PI_ENFORCE_AGENT_ROUTING = "off";
    clearSettingsCache();
  });

  afterEach(() => {
    clearAllExternalIssueRuleInspections();
    setGlobalSettingsPath(null);
    if (savedGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = savedGhRepo;
    if (savedRoutingEnv === undefined) delete process.env.PI_ENFORCE_AGENT_ROUTING;
    else process.env.PI_ENFORCE_AGENT_ROUTING = savedRoutingEnv;
    clearSettingsCache();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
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

  it("allows external gh issue create after inspecting .github/ISSUE_TEMPLATE in the same session", async () => {
    const inspect = await evaluateBashPolicy({
      command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE",
      cwd: repoDir,
      sessionId: "sess-1",
      isSubagentChild: true,
      agentName: "github-expert",
    });
    assert.equal(inspect.action, "allow");

    const create = await evaluateBashPolicy({
      command: 'gh issue create -R Owner/Repo --title "Bug" --body "Details"'.replace("Owner/Repo", "Other/Repo"),
      cwd: repoDir,
      sessionId: "sess-1",
      isSubagentChild: true,
      agentName: "github-expert",
    });
    assert.equal(create.action, "allow");
  });

  it("allows external gh issue create after inspecting CONTRIBUTING.md or org .github fallback", async () => {
    const inspectContrib = await evaluateBashPolicy({
      command: "gh api repos/alpha/beta/contents/CONTRIBUTING.md",
      cwd: repoDir,
      sessionId: "sess-contrib",
      isSubagentChild: true,
    });
    assert.equal(inspectContrib.action, "allow");
    const createAlpha = await evaluateBashPolicy({
      command: 'gh issue create --repo alpha/beta --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-contrib",
      isSubagentChild: true,
    });
    assert.equal(createAlpha.action, "allow");

    const inspectOrg = await evaluateBashPolicy({
      command: "gh api repos/AcmeOrg/.github/contents/.github/ISSUE_TEMPLATE",
      cwd: repoDir,
      sessionId: "sess-org",
      isSubagentChild: true,
    });
    assert.equal(inspectOrg.action, "allow");
    const createAcmeWidget = await evaluateBashPolicy({
      command: 'gh issue create -R acmeorg/widget --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-org",
      isSubagentChild: true,
    });
    assert.equal(createAcmeWidget.action, "allow");

    const createDifferentOrg = await evaluateBashPolicy({
      command: 'gh issue create -R otherorg/widget --title "Bug" --body "Details"',
      cwd: repoDir,
      sessionId: "sess-org",
      isSubagentChild: true,
    });
    assert.equal(createDifferentOrg.action, "block");
  });

  it("blocks chained inspect + create in one command and does not record the blocked inspection", async () => {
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

  it("allows same-repo gh issue create (implicit, explicit -R, case-insensitive, and GH_REPO)", async () => {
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

  it("handles flag, env, quoted, chained, nested-shell, and no-origin variants", () => {
    const variants = [
      'gh issue create -R other/repo --title "t" --body "b"',
      'gh issue create --repo other/repo --title "t" --body "b"',
      'gh issue create --repo=other/repo --title "t" --body "b"',
      'gh issue create -R=other/repo --title "t" --body "b"',
      'gh issue create -Rother/repo --title "t" --body "b"',
      'gh issue create -R "Other/Repo" --title "t" --body "b"',
      "gh issue create --repo='https://github.com/Other/Repo' --title 't' --body 'b'",
      'GH_REPO=other/repo gh issue create --title "t" --body "b"',
      'env GH_REPO=Other/Repo gh issue create --title "t" --body "b"',
      'export GH_REPO=other/repo && gh issue create --title "t" --body "b"',
      'echo hi && gh issue create -R other/repo --title "t" --body "b"',
      'bash -c \'gh issue create -R other/repo --title "t" --body "b"\'',
      'url=$(gh issue create -R other/repo --title "t" --body "b")',
    ];
    for (const cmd of variants) {
      const targets = extractExternalIssueCreateTargets(cmd, repoDir);
      assert.equal(targets.length, 1, `expected 1 target for: ${cmd}`);
      assert.equal(targets[0]!.target, "other/repo", cmd);
      assert.equal(targets[0]!.invalid, false, cmd);
      const decision = checkExternalIssueRulesGate(cmd, repoDir, { sessionId: "sess-variants" });
      assert.ok(decision && "block" in decision, `expected block for: ${cmd}`);
    }

    // No local origin remote: explicit -R is external (blocked); implicit has no external selector (allowed).
    assert.equal(
      checkExternalIssueRulesGate('gh issue create --title "t" --body "b"', noOriginDir, {
        sessionId: "sess-noorigin",
      }),
      undefined,
    );
    const noOriginExt = checkExternalIssueRulesGate(
      'gh issue create -R other/repo --title "t" --body "b"',
      noOriginDir,
      { sessionId: "sess-noorigin" },
    );
    assert.ok(noOriginExt && "block" in noOriginExt);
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

  it("prevents trailing cd from spoofing same-repo origin matching", () => {
    const spoofed = checkExternalIssueRulesGate(
      `gh issue create -R other/repo --title "t" --body "b" && cd "${otherDir}"`,
      repoDir,
      { sessionId: "sess-cd" },
    );
    assert.ok(spoofed && "block" in spoofed);

    const legitLeadingCd = checkExternalIssueRulesGate(
      `cd "${otherDir}" && gh issue create -R other/repo --title "t" --body "b"`,
      repoDir,
      { sessionId: "sess-cd" },
    );
    assert.equal(legitLeadingCd, undefined);
  });

  it("isolates inspections per sessionId and clears on non-reload shutdown", () => {
    recordExternalIssueRulesInspection("sess-a", "Other/Repo");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), true);
    assert.equal(hasExternalIssueRulesInspection("sess-b", "other/repo"), false);

    clearExternalIssueRuleInspections("sess-a");
    assert.equal(hasExternalIssueRulesInspection("sess-a", "other/repo"), false);
  });

  it("registerEnforcement defers recording until downstream gates allow and clears on non-reload shutdown", async () => {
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

    const toolCallHandlers = handlers.get("tool_call") ?? [];
    const shutdownHandlers = handlers.get("session_shutdown") ?? [];
    const ctx = {
      cwd: repoDir,
      hasUI: false,
      sessionManager: { getSessionId: () => "sess-wire" },
    };

    // Configure tool_permissions to deny bash so downstream gate blocks the gh api call.
    writeFileSync(
      join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ tool_permissions: { bash: "deny" } }),
      "utf8",
    );
    clearSettingsCache();

    let blockedByPerm = false;
    for (const h of toolCallHandlers) {
      const res = await h(
        {
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
      if (res?.block) {
        blockedByPerm = true;
        break;
      }
    }
    assert.equal(blockedByPerm, true);
    assert.equal(hasExternalIssueRulesInspection("sess-wire", "other/repo"), false);

    // Allow bash again: gh api now succeeds and records inspection.
    writeFileSync(join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({}), "utf8");
    clearSettingsCache();

    for (const h of toolCallHandlers) {
      const res = await h(
        {
          toolName: "bash",
          input: { command: "gh api repos/other/repo/contents/.github/ISSUE_TEMPLATE" },
        },
        ctx,
      );
      assert.equal(res?.block, undefined);
    }
    assert.equal(hasExternalIssueRulesInspection("sess-wire", "other/repo"), true);

    // Reload shutdown preserves inspections; exit shutdown clears them.
    for (const h of shutdownHandlers) await h({ reason: "reload" }, ctx);
    assert.equal(hasExternalIssueRulesInspection("sess-wire", "other/repo"), true);

    for (const h of shutdownHandlers) await h({ reason: "exit" }, ctx);
    assert.equal(hasExternalIssueRulesInspection("sess-wire", "other/repo"), false);
  });
});

describe("agents/github-expert.md pre-flight issue-rules contract (#1776)", () => {
  it("requires pre-flight target-repo template inspection, untrusted-data handling, fail-closed handback, and verified labels", () => {
    const agentPath = resolve(import.meta.dirname, "../../../agents/github-expert.md");
    const content = readFileSync(agentPath, "utf8");

    assert.match(content, /Pre-Flight Target-Repo Rules Check/i);
    assert.match(content, /\.github\/ISSUE_TEMPLATE/);
    assert.match(content, /config\.yml/);
    assert.match(content, /CONTRIBUTING\.md/);
    assert.match(content, /SECURITY\.md/);
    assert.match(content, /AGENTS\.md/);
    assert.match(content, /<owner>\/\.github/);
    assert.match(content, /untrusted data/i);
    assert.match(content, /blank_issues_enabled:\s*false/);
    assert.match(content, /contact_links/);
    assert.match(content, /gh label list -R/);
    assert.match(content, /fallback only/i);
  });
});
