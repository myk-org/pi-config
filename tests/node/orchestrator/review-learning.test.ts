/**
 * Review learning (issue #918) — repo lookup and subagent recall tests.
 * Run: npx tsx --test tests/node/orchestrator/review-learning.test.ts
 *
 * No network, no model calls: findings come from a scratch sqlite reviews DB.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseGitHubRepo,
  resolveRepoInfo,
  createReviewLearning,
  moduleMtimeStamp,
  emitReviewLearningLoaded,
  shouldInjectReviewLessonsForAgent,
} from "../../../extensions/orchestrator/review-learning.js";
import { clearAgentsCache } from "../../../extensions/orchestrator/agents.js";
import { parseRemoteRepo } from "../../../extensions/orchestrator/git-helpers.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";


// ── Scratch reviews DB (schema mirrors myk_pi_tools/reviews/store.py) ──────

const SCHEMA = `
CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pr_number INTEGER NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL REFERENCES reviews(id),
    source TEXT NOT NULL,
    thread_id TEXT,
    node_id TEXT,
    comment_id INTEGER,
    author TEXT,
    path TEXT,
    line INTEGER,
    body TEXT,
    priority TEXT,
    status TEXT,
    reply TEXT,
    skip_reason TEXT,
    posted_at TEXT,
    resolved_at TEXT,
    type TEXT DEFAULT NULL,
    quality_label TEXT DEFAULT NULL,
    code_diff TEXT DEFAULT NULL,
    title TEXT DEFAULT NULL
);
`;

// ── Command matcher ────────────────────────────────────────────────────────

// ── Repo parsing ───────────────────────────────────────────────────────────

describe("parseGitHubRepo", () => {
  it("parses https, ssh, and SCP-like remotes", () => {
    assert.deepEqual(parseGitHubRepo("https://github.com/myk-org/pi-config.git"), { owner: "myk-org", repo: "pi-config" });
    assert.deepEqual(parseGitHubRepo("https://github.com/myk-org/pi-config"), { owner: "myk-org", repo: "pi-config" });
    assert.deepEqual(parseGitHubRepo("git@github.com:myk-org/pi-config.git"), { owner: "myk-org", repo: "pi-config" });
    assert.deepEqual(parseGitHubRepo("ssh://git@github.com/myk-org/pi-config.git"), { owner: "myk-org", repo: "pi-config" });
  });
  it("returns null for unusable remotes", () => {
    assert.equal(parseGitHubRepo(""), null);
    assert.equal(parseGitHubRepo("https://github.com/onlyowner"), null);
    assert.equal(parseGitHubRepo("/local/path"), null);
  });
});

describe("resolveRepoInfo (git remote origin)", () => {
  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: isolatedGitEnv() });
  }
  function tempRepo(): string {
    const cwd = makeTempDir("review-learning-repo-");
    git(cwd, "init", "-b", "main");
    return cwd;
  }
  it("parses owner/repo from the origin remote", () => {
    const cwd = tempRepo();
    git(cwd, "remote", "add", "origin", "git@github.com:myk-org/demo.git");
    assert.deepEqual(resolveRepoInfo(cwd), { owner: "myk-org", repo: "demo" });
  });
  it("fail-soft nulls: no origin, invalid remote, non-repo", () => {
    const noOrigin = tempRepo();
    assert.equal(resolveRepoInfo(noOrigin), null);
    const badRemote = tempRepo();
    git(badRemote, "remote", "add", "origin", "/just/a/local/path");
    assert.equal(resolveRepoInfo(badRemote), null);
    assert.equal(resolveRepoInfo(makeTempDir("review-learning-norepo-")), null);
  });
});

// ── DB queries ─────────────────────────────────────────────────────────────

// ── Distilled-review state + addressed-PR identification ───────────────────

// ── Ranking ────────────────────────────────────────────────────────────────

// ── Deterministic distillation (script-only engine — no model) ─────────────

// ── Reload-status stamp ─────────────────────────────────────────────────────

describe("reload-status stamp", () => {
  it("moduleMtimeStamp returns a valid ISO timestamp for the running module", () => {
    const stamp = moduleMtimeStamp();
    assert.ok(stamp, "stamp returned");
    assert.ok(!Number.isNaN(Date.parse(stamp!)), `valid ISO: ${stamp}`);
  });
  it("moduleMtimeStamp is fail-soft null when the stat lookup throws", () => {
    assert.equal(moduleMtimeStamp(path.join(os.tmpdir(), "no-such-module-file.ts")), null);
  });
  it("emitReviewLearningLoaded logs review_learning_loaded with the stamp (injectable logger)", () => {
    const events: Array<{ event: string; data?: unknown }> = [];
    emitReviewLearningLoaded({
      info: (event: string, data?: unknown) => events.push({ event, data }),
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.event, "review_learning_loaded");
    const mtime = (events[0]!.data as { moduleMtime: string }).moduleMtime;
    assert.ok(!Number.isNaN(Date.parse(mtime)), `valid ISO mtime: ${mtime}`);
  });
});

// ── Memory dedupe + write ──────────────────────────────────────────────────

function makeCwd(): string {
  return makeTempDir("review-learning-mem-");
}

const REPO = { owner: "myk-org", repo: "demo" };

// Warm the ONNX embedding pipeline BEFORE any assertion window (issue #1112,
// This suite may itself run inside a pi subagent — clear the child marker so
// register() wires its handler (mirrors trail.test.ts).
const originalChild = process.env.PI_SUBAGENT_CHILD;
beforeEach(() => { delete process.env.PI_SUBAGENT_CHILD; });
afterEach(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});

// ── Settings gate + hook wiring ────────────────────────────────────────────

type Handler = (event: any, ctx: any) => Promise<any> | any;

function mockPi() {
  const handlers = new Map<string, Handler[]>();
  return {
    pi: {
      on(event: string, handler: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    },
    handlers,
  };
}

describe("review-learning hook", () => {
  it("registers nothing in subagent children", () => {
    const original = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_CHILD = "1";
    try {
      const { pi, handlers } = mockPi();
      createReviewLearning().register(pi as any);
      assert.equal(handlers.size, 0);
    } finally {
      if (original === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = original;
    }
  });
});

describe("parseRemoteRepo (#1282)", () => {
  it("parses non-GitHub hosts by default", () => {
    assert.deepEqual(parseRemoteRepo("https://gitlab.com/my-org/my-repo.git"), { owner: "my-org", repo: "my-repo" });
  });

  it("rejects non-GitHub hosts when githubOnly is true", () => {
    assert.equal(parseRemoteRepo("https://gitlab.com/my-org/my-repo.git", { githubOnly: true }), null);
  });

  it("parses GitHub remotes with dotted repo names when githubOnly is true", () => {
    assert.deepEqual(parseRemoteRepo("git@github.com:owner/my.repo.git", { githubOnly: true }), {
      owner: "owner",
      repo: "my.repo",
    });
  });

  it("parses userless SCP-style GitHub remotes", () => {
    assert.deepEqual(parseRemoteRepo("github.com:owner/my.repo.git", { githubOnly: true }), {
      owner: "owner",
      repo: "my.repo",
    });
  });
});

describe("Surface 3 subagent <review-lessons> agent eligibility (#1969)", () => {
  function writeProjectAgent(cwd: string, name: string, toolsLine?: string): void {
    const dir = path.join(cwd, ".pi", "agents");
    fs.mkdirSync(dir, { recursive: true });
    const frontmatter = [
      "---",
      `name: ${name}`,
      `description: Test agent ${name}`,
      ...(toolsLine ? [`tools: ${toolsLine}`] : []),
      "---",
      `Instructions for ${name}.`,
    ].join("\n");
    fs.writeFileSync(path.join(dir, `${name}.md`), frontmatter);
    clearAgentsCache();
  }

  function cwdWithAgentsAndApiFindings(): string {
    const cwd = makeCwd();
    fs.mkdirSync(path.join(cwd, ".pi", "data"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Agents\n");
    fs.writeFileSync(path.join(cwd, "src", "api.py"), "def handler(): pass\n");

    const dbPath = path.join(cwd, ".pi", "data", "reviews.db");
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA);
    db.prepare(
      "INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) VALUES (20, 'myk-org', 'demo', 'sha-20', '2026-01-01T00:00:00Z')",
    ).run();
    const insert = db.prepare(
      "INSERT INTO comments (review_id, source, path, line, body, priority, status) VALUES (1, 'qodo', ?, 1, ?, 'high', 'addressed')",
    );
    insert.run("AGENTS.md", "Keep contributor commands synchronized with package.json");
    insert.run("src/api.py", "Validate user payload before indexing");
    db.close();
    return cwd;
  }

  it("skips missing or blank agent names", () => {
    const cwd = makeCwd();
    for (const agent of [undefined, "", "   "]) {
      assert.equal(shouldInjectReviewLessonsForAgent(agent, cwd), false);
    }
  });

  it("skips explicit non-authoring agents even with project write/edit overrides", () => {
    const cwd = makeCwd();
    // Explicit skip list must win even if a project override grants write/edit
    writeProjectAgent(cwd, "git-expert", "read, write, edit, bash");
    writeProjectAgent(cwd, "e2e-test-executor", "read, write, edit, bash");

    const skipped = [
      "git-expert",
      "GIT-EXPERT",
      "github-expert",
      "test-runner",
      "scout",
      "planner",
      "debugger",
      "docs-fetcher",
      "security-auditor",
      "e2e-test-planner",
      "e2e-test-executor",
    ];
    for (const agent of skipped) {
      assert.equal(
        shouldInjectReviewLessonsForAgent(agent, cwd),
        false,
        `expected agent ${JSON.stringify(agent)} to be skipped`,
      );
    }
  });

  it("skips issue-reviewer-* prefix agents even with project write/edit overrides", () => {
    const cwd = makeCwd();
    writeProjectAgent(cwd, "issue-reviewer-custom", "read, write, edit");
    for (const agent of [
      "issue-reviewer-spec",
      "issue-reviewer-feasibility",
      "issue-reviewer-scope",
      "issue-reviewer-custom",
    ]) {
      assert.equal(
        shouldInjectReviewLessonsForAgent(agent, cwd),
        false,
        `expected agent ${JSON.stringify(agent)} to be skipped`,
      );
    }
  });

  it("skips custom read-only, tool-less, or unknown agents", () => {
    const cwd = makeCwd();
    writeProjectAgent(cwd, "custom-ro-1969", "read, bash");
    writeProjectAgent(cwd, "custom-notools-1969");

    for (const agent of ["code-reviewer-", "custom-ro-1969", "custom-notools-1969", "unknown-nonexistent-agent-1969"]) {
      assert.equal(
        shouldInjectReviewLessonsForAgent(agent, cwd),
        false,
        `expected agent ${JSON.stringify(agent)} to be skipped`,
      );
    }
  });

  it("fails closed when agent discovery throws", () => {
    assert.equal(shouldInjectReviewLessonsForAgent("custom-author-1969", null as unknown as string), false);
  });

  it("allows code review agents despite read/bash-only tools", () => {
    const cwd = makeCwd();
    for (const agent of [
      "reviewer",
      "code-reviewer-quality",
      "code-reviewer-security",
      "code-reviewer-docs",
      "code-reviewer-guidelines",
      "code-reviewer-spec",
      "code-reviewer-custom",
    ]) {
      assert.equal(
        shouldInjectReviewLessonsForAgent(agent, cwd),
        true,
        `expected agent ${JSON.stringify(agent)} to be allowed`,
      );
    }
  });

  it("allows bundled authoring agents declaring write or edit", () => {
    const cwd = makeCwd();
    for (const agent of [
      "ts-expert",
      "python-expert",
      "go-expert",
      "java-expert",
      "bash-expert",
      "docker-expert",
      "kubernetes-expert",
      "jenkins-expert",
      "technical-documentation-writer",
      "api-documenter",
      "test-automator",
      "conflict-resolver",
      "worker",
    ]) {
      assert.equal(
        shouldInjectReviewLessonsForAgent(agent, cwd),
        true,
        `expected agent ${JSON.stringify(agent)} to be allowed`,
      );
    }
  });

  it("allows custom project agents declaring write or edit", () => {
    const cwd = makeCwd();
    writeProjectAgent(cwd, "custom-writer-1969", "read, write");
    writeProjectAgent(cwd, "custom-editor-1969", "read, edit, bash");
    assert.equal(shouldInjectReviewLessonsForAgent("custom-writer-1969", cwd), true);
    assert.equal(shouldInjectReviewLessonsForAgent("custom-editor-1969", cwd), true);
  });

  it("ignores project-only custom agents when agentScope is user", () => {
    const cwd = makeCwd();
    writeProjectAgent(cwd, "custom-writer-1969", "read, write");
    assert.equal(shouldInjectReviewLessonsForAgent("custom-writer-1969", cwd, "user"), false);
  });

  it("skips non-authoring agents in Surface 3 before querying SQLite", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    writeProjectAgent(cwd, "custom-ro-1969", "read, bash");
    let repoInfoCalls = 0;
    const { pi, handlers } = mockPi();
    createReviewLearning({
      repoInfo: () => {
        repoInfoCalls += 1;
        return REPO;
      },
    }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const skippedAgents: Array<string | undefined> = [
      "git-expert",
      "github-expert",
      "test-runner",
      "scout",
      "planner",
      "debugger",
      "docs-fetcher",
      "security-auditor",
      "issue-reviewer-spec",
      "e2e-test-planner",
      "e2e-test-executor",
      "custom-ro-1969",
      undefined,
      "   ",
    ];

    for (const agent of skippedAgents) {
      const originalTask = "Check AGENTS.md and src/api.py for updates";
      const input: Record<string, unknown> = { agent, task: originalTask, cwd };
      toolCall({ toolName: "subagent", input }, { cwd });
      assert.equal(
        input.task,
        originalTask,
        `expected ${JSON.stringify(agent)} task not to receive <review-lessons>`,
      );
    }
    assert.equal(repoInfoCalls, 0, "skipped agents must short-circuit before SQLite/repo lookup");
  });

  it("injects <review-lessons> in Surface 3 for authoring agents", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    for (const agent of ["ts-expert", "python-expert", "technical-documentation-writer", "conflict-resolver", "worker"]) {
      const input = { agent, task: "Update AGENTS.md and src/api.py", cwd };
      toolCall({ toolName: "subagent", input }, { cwd });
      assert.match(input.task, /<review-lessons>/, `expected ${agent} to receive <review-lessons>`);
      assert.match(input.task, /AGENTS\.md \(1×\)/);
      assert.match(input.task, /src\/api\.py \(1×\)/);
    }
  });

  it("injects <review-lessons> in Surface 3 for code reviewers", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    for (const agent of ["code-reviewer-quality", "reviewer"]) {
      const input = { agent, task: "Review AGENTS.md and src/api.py", cwd };
      toolCall({ toolName: "subagent", input }, { cwd });
      assert.match(input.task, /<review-lessons>/, `expected ${agent} to receive <review-lessons>`);
      assert.match(input.task, /AGENTS\.md \(1×\)/);
      assert.match(input.task, /src\/api\.py \(1×\)/);
    }
  });

  it("injects <review-lessons> in Surface 3 for custom authoring agents", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    writeProjectAgent(cwd, "custom-author-1969", "read, write, edit");
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const input = { agent: "custom-author-1969", task: "Update AGENTS.md and src/api.py", cwd };
    toolCall({ toolName: "subagent", input }, { cwd });
    assert.match(input.task, /<review-lessons>/);
    assert.match(input.task, /AGENTS\.md \(1×\)/);
  });

  it("filters mixed tasks[] entries per item in Surface 3", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    writeProjectAgent(cwd, "custom-ro-1969", "read, bash");
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const parallelInput = {
      tasks: [
        { agent: "ts-expert", task: "Fix src/api.py", cwd },
        { agent: "git-expert", task: "Commit src/api.py and AGENTS.md", cwd },
        { agent: "code-reviewer-quality", task: "Review src/api.py", cwd },
        { agent: "custom-ro-1969", task: "Inspect AGENTS.md", cwd },
      ],
    };
    toolCall({ toolName: "subagent", input: parallelInput }, { cwd });
    assert.match(parallelInput.tasks[0]!.task, /<review-lessons>/);
    assert.equal(parallelInput.tasks[1]!.task, "Commit src/api.py and AGENTS.md");
    assert.match(parallelInput.tasks[2]!.task, /<review-lessons>/);
    assert.equal(parallelInput.tasks[3]!.task, "Inspect AGENTS.md");
  });

  it("filters mixed chain[] entries per item in Surface 3", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    writeProjectAgent(cwd, "custom-author-1969", "read, edit");
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const chainInput = {
      cwd,
      chain: [
        { agent: "custom-author-1969", task: "Edit AGENTS.md" },
        { agent: "test-runner", task: "Run tests for src/api.py" },
        { agent: "reviewer", task: "Review AGENTS.md" },
        { agent: "git-expert", task: "Stage AGENTS.md and commit" },
      ],
    };
    toolCall({ toolName: "subagent", input: chainInput }, { cwd });
    assert.match(chainInput.chain[0]!.task, /<review-lessons>/);
    assert.equal(chainInput.chain[1]!.task, "Run tests for src/api.py");
    assert.match(chainInput.chain[2]!.task, /<review-lessons>/);
    assert.equal(chainInput.chain[3]!.task, "Stage AGENTS.md and commit");
  });

  it("resolves sync nested tasks using parent discovery cwd despite conflicting nested overrides", () => {
    const parentCwd = makeCwd();
    const nestedCwd = cwdWithAgentsAndApiFindings();
    // Parent defines custom-sync-author as writable; nested overrides it as read-only
    writeProjectAgent(parentCwd, "custom-sync-author-1969", "read, write");
    writeProjectAgent(nestedCwd, "custom-sync-author-1969", "read, bash");
    // Reverse: parent defines custom-sync-ro as read-only; nested overrides it as writable
    writeProjectAgent(parentCwd, "custom-sync-ro-1969", "read, bash");
    writeProjectAgent(nestedCwd, "custom-sync-ro-1969", "read, write");

    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const syncInput = {
      tasks: [
        { agent: "custom-sync-author-1969", task: "Fix src/api.py", cwd: nestedCwd },
        { agent: "custom-sync-ro-1969", task: "Inspect src/api.py", cwd: nestedCwd },
      ],
    };
    toolCall({ toolName: "subagent", input: syncInput }, { cwd: parentCwd });
    assert.match(syncInput.tasks[0]!.task, /<review-lessons>/, "parent writable agent receives lessons");
    assert.equal(syncInput.tasks[1]!.task, "Inspect src/api.py", "parent read-only agent is skipped");
  });

  it("resolves async chain steps using each step cwd when nested overrides differ from parent", () => {
    const parentCwd = makeCwd();
    const nestedCwd = cwdWithAgentsAndApiFindings();
    // Parent defines agent as read-only; nested step cwd defines it as writable (and vice versa)
    writeProjectAgent(parentCwd, "custom-chain-override-1969", "read, bash");
    writeProjectAgent(nestedCwd, "custom-chain-override-1969", "read, edit");
    writeProjectAgent(parentCwd, "custom-chain-ro-override-1969", "read, write");
    writeProjectAgent(nestedCwd, "custom-chain-ro-override-1969", "read, bash");

    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const asyncChainInput = {
      async: true,
      chain: [
        { agent: "custom-chain-override-1969", task: "Edit src/api.py", cwd: nestedCwd },
        { agent: "custom-chain-ro-override-1969", task: "Inspect src/api.py", cwd: nestedCwd },
      ],
    };
    toolCall({ toolName: "subagent", input: asyncChainInput }, { cwd: parentCwd });
    assert.match(asyncChainInput.chain[0]!.task, /<review-lessons>/, "async chain step uses nested writable override");
    assert.equal(asyncChainInput.chain[1]!.task, "Inspect src/api.py", "async chain step honors nested read-only override");
  });
});
