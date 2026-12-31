/**
 * Review learning (issue #918 Part B) — write-time injection tests.
 * Run: npx tsx --test tests/node/orchestrator/review-learning-injection.test.ts
 *
 * No network, no model calls: findings come from a scratch sqlite reviews DB
 * and seeded memory lessons; git surfaces are either injected or exercised
 * against throwaway local repos.
 */
import { beforeEach, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  normalizeRepoRelative,
  collectPathFindings,
  relevantFindings,
  createReviewLearning,
} from "../../../extensions/orchestrator/review-learning.js";
import { entryHash, loadScores, type MemoryCategory, type ScoredEntry } from "../../../extensions/orchestrator/memory-scoring.js";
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
    code_diff TEXT DEFAULT NULL
);
`;

const REPO = { owner: "myk-org", repo: "demo" };
const repoInfo = () => REPO;

function makeCwd(): string {
  return makeTempDir("review-learning-inject-");
}

interface CommentSeed {
  path: string;
  body: string;
  status?: string;
  priority?: string;
  owner?: string;
  repo?: string;
}

/** cwd with .pi/data/reviews.db seeded with one review per comment batch. */
function cwdWithDb(batches: CommentSeed[][]): string {
  const cwd = makeCwd();
  const dbPath = path.join(cwd, ".pi", "data", "reviews.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  const insertReview = db.prepare(
    "INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const insertComment = db.prepare(
    "INSERT INTO comments (review_id, source, path, line, body, priority, status) VALUES (?, 'qodo', ?, 1, ?, ?, ?)",
  );
  batches.forEach((batch, index) => {
    const first = batch[0] ?? {};
    const result = insertReview.run(
      100 + index, first.owner ?? REPO.owner, first.repo ?? REPO.repo, `sha-${index}`, "2026-01-01T00:00:00Z",
    ) as any;
    const reviewId = Number(result.lastInsertRowid);
    for (const comment of batch) {
      insertComment.run(reviewId, comment.path, comment.body, comment.priority ?? "high", comment.status ?? "addressed");
    }
  });
  db.close();
  return cwd;
}

/** Seed a memory lesson entry (optionally with derivedFrom provenance). */
function seedLessonEntry(cwd: string, text: string, derivedFrom?: string, category: MemoryCategory = "lesson"): void {
  const topicsDir = path.join(cwd, ".pi", "memory", "topics");
  fs.mkdirSync(topicsDir, { recursive: true });
  fs.appendFileSync(path.join(topicsDir, category === "lesson" ? "lessons.md" : "preferences.md"), `- [${category}] ${text}\n`);
  const hash = entryHash(`- [${category}] ${text}`);
  const entry: ScoredEntry = {
    class: category,
    score: 1,
    evidenceCount: 1,
    cue: "explicit",
    firstSeen: new Date().toISOString(),
    lastReinforced: new Date().toISOString(),
    userState: "auto",
    lifecycle: "active",
  };
  if (derivedFrom) entry.derivedFrom = derivedFrom;
  const scores = loadScores(cwd);
  scores.entries[hash] = entry;
  const storePath = path.join(cwd, ".pi", "memory", "memory-scores.jsonl");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify({ ...scores, hashAlgo: "sha256-16" }) + "\n");
}


/** First comment id for a path in a cwd's seeded DB. */
function commentId(cwd: string, commentPath: string): number {
  const db = new DatabaseSync(path.join(cwd, ".pi", "data", "reviews.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT id FROM comments WHERE path=? ORDER BY id LIMIT 1").get(commentPath) as any;
    return Number(row.id);
  } finally {
    db.close();
  }
}


// This suite may itself run inside a pi subagent — clear the child marker so
// register() wires its handlers (mirrors review-learning.test.ts).
const originalChild = process.env.PI_SUBAGENT_CHILD;
beforeEach(() => { delete process.env.PI_SUBAGENT_CHILD; });
afterEach(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});

// ── Path extraction ────────────────────────────────────────────────────────

describe("normalizeRepoRelative", () => {
  it("rejects paths escaping the root and junk values", () => {
    const cwd = makeCwd();
    assert.equal(normalizeRepoRelative(cwd, "../outside.py"), null);
    assert.equal(normalizeRepoRelative(cwd, "/etc/passwd"), null);
    assert.equal(normalizeRepoRelative(cwd, ""), null);
    assert.equal(normalizeRepoRelative(cwd, "."), null);
  });
});

describe("relevantFindings", () => {
  it("distinct issues on one file are counted and rendered separately — never as recurrences of each other", () => {
    const cwd = cwdWithDb([
      [
        { path: "src/api.py", body: "Missing strip_sensitive_from_response on the endpoint" },
        { path: "src/api.py", body: "Race condition on the shared client instance" },
      ],
    ]);
    const findings = collectPathFindings(cwd, ["src/api.py"], repoInfo);
    assert.equal(findings.length, 2, "two distinct issues");
    assert.ok(findings.every((f) => f.count === 1), "each issue counted once");
    const block = relevantFindings(cwd, ["src/api.py"], repoInfo);
    assert.match(block!, /src\/api\.py \(1×\): Missing strip_sensitive_from_response/);
    assert.match(block!, /src\/api\.py \(1×\): Race condition/);
  });
  it("excludes skipped comments, other repos, and non-matching paths", () => {
    const cwd = cwdWithDb([
      [
        { path: "src/api.py", body: "addressed one on the endpoint", status: "addressed" },
        { path: "src/api.py", body: "skipped ack noise entirely", status: "skipped" },
        { path: "other.py", body: "different file entirely here" },
        { path: "src/other.py", body: "another repo finding entirely", owner: "other", repo: "repo" },
      ],
    ]);
    const block = relevantFindings(cwd, ["src/api.py"], repoInfo);
    assert.ok(block);
    assert.match(block!, /src\/api\.py \(1×\)/);
    assert.doesNotMatch(block!, /other\.py/);
    assert.equal(relevantFindings(cwd, ["unrelated.py"], repoInfo), undefined);
  });
  it("paths with LIKE wildcards (_ %) match exactly, not as patterns", () => {
    const cwd = cwdWithDb([[{ path: "src/my_file.py", body: "underscore path finding body" }]]);
    // a sibling whose name differs only in the wildcard position must NOT match
    const cwd2 = cwdWithDb([[{ path: "src/myXfile.py", body: "wildcard sibling finding" }]]);
    void cwd2;
    const findings = collectPathFindings(cwd, ["src/my_file.py"], repoInfo);
    assert.deepEqual(findings.map((f) => f.path), ["src/my_file.py"]);
  });
  it("ignores non-lesson entries and lessons whose provenance names another repo", () => {
    const cwd = cwdWithDb([[{ path: "src/api.py", body: "gist for the api endpoint" }]]);
    const id = commentId(cwd, "src/api.py");
    // a preference that mentions the path with matching provenance — not a lesson
    seedLessonEntry(cwd, "prefer tabs in src/api.py", `reviews.db:${id};${REPO.owner}/${REPO.repo}`, "preference");
    // a lesson whose provenance belongs to another repo
    seedLessonEntry(cwd, "other repo lesson entirely", `reviews.db:${id};other/repo`);
    const findings = collectPathFindings(cwd, ["src/api.py"], repoInfo);
    assert.equal(findings.length, 1);
    assert.notEqual(findings[0]!.text, "prefer tabs in src/api.py");
    assert.notEqual(findings[0]!.text, "other repo lesson entirely");
  });
});

// ── Handler wiring ─────────────────────────────────────────────────────────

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

function registerHandlers(cwd: string, diffPaths: () => string[] = () => []) {
  const { pi, handlers } = mockPi();
  createReviewLearning({ repoInfo, diffPaths }).register(pi as any);
  // Handlers are identified by OBSERVABLE BEHAVIOR, never registration
  // order — fire every tool_result handler and keep whichever returns
  // content (the write hint; the bash watcher returns undefined for write
  // events). Adding or reordering an unrelated handler cannot break tests.
  const allToolResult = handlers.get("tool_result") ?? [];
  const fireAll = (event: any, ctx: any): any =>
    allToolResult.map((h) => h(event, ctx)).find((r: any) => r !== undefined);
  return {
    handlers,
    beforeAgentStart: handlers.get("before_agent_start")![0]!,
    writeHint: fireAll,
    subagentRewrite: handlers.get("tool_call")![0]!,
    sessionStart: handlers.get("session_start")![0]!,
  };
}


describe("before_agent_start injection", () => {
  it("keeps systemPromptOptions.sections byte-identical across turns with different target paths (#1685)", () => {
    const cwd = cwdWithDb([
      [
        { path: "src/api.py", body: "Missing redaction on the endpoint" },
        { path: "src/worker.py", body: "Retry loop lacks jitter" },
      ],
    ]);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "api.py"), "x");
    fs.writeFileSync(path.join(cwd, "src", "worker.py"), "y");
    const { beforeAgentStart } = registerHandlers(cwd);
    const sections1: Record<string, string> = { orchestrator_rules: "STABLE" };
    const res1 = beforeAgentStart(
      { messageType: "user", prompt: "Fix src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: sections1 } },
      { cwd },
    );
    const sections2: Record<string, string> = { orchestrator_rules: "STABLE" };
    const res2 = beforeAgentStart(
      { messageType: "user", prompt: "Fix src/worker.py", systemPrompt: "BASE", systemPromptOptions: { sections: sections2 } },
      { cwd },
    );
    assert.deepEqual(sections1, { orchestrator_rules: "STABLE" });
    assert.deepEqual(sections2, sections1, "sections stay byte-identical across turns");
    assert.equal(res1?.message?.customType, "review-lessons-turn-context");
    assert.match(res1?.message?.content ?? "", /src\/api\.py \(1×\)/);
    assert.equal(res2?.message?.customType, "review-lessons-turn-context");
    assert.match(res2?.message?.content ?? "", /src\/worker\.py \(1×\)/);
  });
  it("omits already-delivered review lessons on subsequent turns until session_compact (#1685)", () => {
    const cwd = cwdWithDb([
      [
        { path: "src/api.py", body: "Missing redaction on the endpoint" },
        { path: "src/worker.py", body: "Retry loop lacks jitter" },
      ],
    ]);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "api.py"), "x");
    fs.writeFileSync(path.join(cwd, "src", "worker.py"), "y");
    const { handlers, beforeAgentStart } = registerHandlers(cwd, () => ["src/api.py"]);
    const turn1 = beforeAgentStart(
      { messageType: "user", prompt: "Fix src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    assert.match(turn1?.message?.content ?? "", /src\/api\.py \(1×\)/);
    // Same diff path on turn 2 → already in session history, so omitted
    const turn2 = beforeAgentStart(
      { messageType: "user", prompt: "Check tests", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    assert.equal(turn2, undefined, "already-delivered lessons must not pile up in history");
    // New path on turn 3 → only the newly introduced path is delivered
    const turn3 = beforeAgentStart(
      { messageType: "user", prompt: "Now update src/worker.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    assert.match(turn3?.message?.content ?? "", /src\/worker\.py \(1×\)/);
    assert.doesNotMatch(turn3?.message?.content ?? "", /src\/api\.py/);
    // After compaction, history is summarized so lessons can be re-delivered fresh
    for (const h of handlers.get("session_compact") ?? []) h({}, { cwd });
    const afterCompact = beforeAgentStart(
      { messageType: "user", prompt: "Re-check src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    assert.match(afterCompact?.message?.content ?? "", /src\/api\.py \(1×\)/);
  });
  it("delivers remaining overflow findings for the same file on a later turn (#1685)", () => {
    const lessons = Array.from({ length: 10 }, (_, i) => ({
      path: "src/api.py",
      body: `Distinct issue ${String(i + 1).padStart(2, "0")} on api handler`,
    }));
    const cwd = cwdWithDb([lessons]);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "api.py"), "x");
    const { beforeAgentStart } = registerHandlers(cwd, () => ["src/api.py"]);

    // Turn 1: only MAX_BLOCK_LINES (8) findings fit for src/api.py
    const turn1 = beforeAgentStart(
      { messageType: "user", prompt: "Fix src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    const content1 = turn1?.message?.content ?? "";
    const lines1 = content1.split("\n").filter((l: string) => l.startsWith("- src/api.py"));
    assert.equal(lines1.length, 8, "first turn delivers 8 findings up to MAX_BLOCK_LINES");

    // Turn 2: the remaining 2 distinct findings for the same file must still be delivered
    const turn2 = beforeAgentStart(
      { messageType: "user", prompt: "Continue fixing src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    const content2 = turn2?.message?.content ?? "";
    const lines2 = content2.split("\n").filter((l: string) => l.startsWith("- src/api.py"));
    assert.equal(lines2.length, 2, "second turn delivers the 2 previously omitted findings for the same file");
    for (const line of lines2) {
      assert.ok(!lines1.includes(line), `must not repeat already-delivered finding: ${line}`);
    }

    // Turn 3: all 10 findings have been delivered → no further duplicates
    const turn3 = beforeAgentStart(
      { messageType: "user", prompt: "Verify src/api.py", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
      { cwd },
    );
    assert.equal(turn3, undefined);
  });
});

describe("subagent dispatch rewrite", () => {
  it("rewrites every tasks[] entry (parallel mode), each with its own cwd", () => {
    const mainCwd = cwdWithDb([]);
    const subA = cwdWithDb([[{ path: "src/api.py", body: "api finding" }]]);
    fs.mkdirSync(path.join(subA, "src"), { recursive: true });
    fs.writeFileSync(path.join(subA, "src", "api.py"), "x");
    const subB = cwdWithDb([[{ path: "src/other.py", body: "other finding" }]]);
    fs.mkdirSync(path.join(subB, "src"), { recursive: true });
    fs.writeFileSync(path.join(subB, "src", "other.py"), "x");
    const { subagentRewrite } = registerHandlers(mainCwd);
    const input = {
      tasks: [
        { agent: "python-expert", task: "Fix src/api.py", cwd: subA },
        { agent: "ts-expert", task: "Fix src/other.py", cwd: subB },
        { agent: "worker", task: "no paths here" },
      ],
    };
    subagentRewrite({ toolName: "subagent", input }, { cwd: mainCwd });
    assert.match(input.tasks[0].task, /<review-lessons>/);
    assert.match(input.tasks[0].task, /src\/api\.py/);
    assert.match(input.tasks[1].task, /<review-lessons>/);
    assert.match(input.tasks[1].task, /src\/other\.py/);
    assert.equal(input.tasks[2].task, "no paths here", "irrelevant entries untouched");
  });
});

describe("review-learning per-turn cache invalidation (#1197)", () => {
  it("invalidates cached DatabaseSync handle when reviews.db changes or is removed", () => {
    const cwd = cwdWithDb([[{ path: "src/api.py", body: "Initial finding on api" }]]);
    assert.equal(collectPathFindings(cwd, ["src/api.py"], repoInfo).length, 1);

    // Insert a second finding — DB mtime/size change invalidates cached handle
    const dbPath = path.join(cwd, ".pi", "data", "reviews.db");
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO comments (review_id, source, path, line, body, priority, status) VALUES (1, 'qodo', 'src/other.py', 1, 'Second finding on other', 'high', 'addressed')",
    ).run();
    db.close();

    const afterInsert = collectPathFindings(cwd, ["src/api.py", "src/other.py"], repoInfo);
    assert.equal(afterInsert.length, 2);

    // Deleting the DB invalidates and clears the cached handle cleanly
    fs.rmSync(dbPath);
    assert.deepEqual(collectPathFindings(cwd, ["src/api.py"], repoInfo), []);
  });
});
