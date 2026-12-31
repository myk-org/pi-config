/**
 * Review learning (issue #918) — repo lookup and subagent recall tests.
 * Run: npx tsx --test tests/node/orchestrator/review-learning.test.ts
 *
 * No network, no model calls: findings come from a scratch sqlite reviews DB.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseGitHubRepo,
  createReviewLearning,
} from "../../../extensions/orchestrator/review-learning.js";
import { clearAgentsCache } from "../../../extensions/orchestrator/agents.js";
import { parseRemoteRepo } from "../../../extensions/orchestrator/git-helpers.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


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

describe("parseRemoteRepo (#1282)", () => {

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

  it("filters mixed tasks[] entries per item in Surface 3", () => {
    const cwd = cwdWithAgentsAndApiFindings();
    writeProjectAgent(cwd, "custom-ro-1969", "read, bash");
    const { pi, handlers } = mockPi();
    createReviewLearning({ repoInfo: () => REPO }).register(pi as any);
    const toolCall = handlers.get("tool_call")![0]!;

    const parallelInput = {
      tasks: [
        { agent: "ts-expert", task: "Fix src/api.py", cwd },
        { agent: "docs-fetcher", task: "Commit src/api.py and AGENTS.md", cwd },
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
});
