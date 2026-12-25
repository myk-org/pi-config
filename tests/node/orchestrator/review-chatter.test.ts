/**
 * Review replies ("Thanks for the update…") must never be shown as review findings (issue #1974).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { collectPathFindings, firstSentence, isReviewChatter } from "../../../extensions/orchestrator/review-learning.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

function createRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createReviewsDb(cwd: string): DatabaseSync {
  const dataDir = path.join(cwd, ".pi", "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "reviews.db"));
  db.exec(`
    CREATE TABLE reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_number INTEGER, owner TEXT, repo TEXT, commit_sha TEXT, created_at TEXT);
    CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, review_id INTEGER, source TEXT, path TEXT, line INTEGER, body TEXT, priority TEXT, status TEXT, title TEXT);
  `);
  db.prepare(
    "INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) VALUES (1, 'myk-org', 'demo', 'abc', '2026-01-01T00:00:00Z')",
  ).run();
  return db;
}

const CHATTER_SAMPLES = [
    "Thanks for the update. The change addresses finding 1 cleanly.",
    "Thank you for addressing the feedback!",
    "Finding 1 is addressed in the latest commit.",
    "Findings 1 and 2 are addressed.",
    "The reported changes address the locking race.",
    "The changes address the previous concern.",
    "The extraction improves testability, but it does not fully address either active finding:",
    "This revision only partially addressed the race condition.",
    "Finding 2 still needs direct tests before merge.",
    "Looks good to me after the latest revision.",
    "No remaining findings in this PR.",
    "src/api.ts: Thanks for the update. The change addresses finding 1.",
  ];

describe("conversational review-chatter filter in TS (#1974)", () => {
  it("drops conversational chatter and keeps actionable findings", () => {
    for (const sample of CHATTER_SAMPLES) {
      assert.equal(isReviewChatter(sample), true, `expected chatter: ${sample}`);
      assert.equal(firstSentence(sample), "", `firstSentence must drop chatter: ${sample}`);
    }
    for (const title of [
      "Missing null guard on user payload",
      "New parser still needs direct tests for malformed input",
      "Partially addressed locking still leaves a race under concurrent rotation",
      "Retry handler does not address findings from timeout telemetry",
    ]) {
      assert.equal(isReviewChatter(title), false, `must not drop actionable finding: ${title}`);
      assert.equal(firstSentence(title), title);
    }
    // Chatter only in a later paragraph must not reject an actionable title.
    assert.equal(
      firstSentence("Validate auth header on webhook requests\n\nNote: this update partially addressed an earlier note."),
      "Validate auth header on webhook requests",
    );
  });

  it("filters legacy noisy chatter rows while keeping actionable findings at <review-lessons> recall time", () => {
    const cwd = createRepo("review-chatter-recall-");
    const db = createReviewsDb(cwd);
    const ins = db.prepare(
      "INSERT INTO comments (review_id, source, path, line, body, priority, status, title) VALUES (1, 'qodo', 'src/api.ts', ?, ?, 'high', 'addressed', ?)",
    );
    ins.run(1, "Thanks for the update. The change addresses finding 1.", "Thanks for the update. The change addresses finding 1.");
    ins.run(2, "The extraction improves testability, but it does not fully address either active finding:\nDetails", null);
    ins.run(3, "New parser still needs direct tests for malformed input", "New parser still needs direct tests for malformed input");
    ins.run(
      4,
      "Validate auth header on webhook requests\n\nThis update partially addressed the previous issue.",
      "Validate auth header on webhook requests",
    );
    db.close();

    const recalled = collectPathFindings(cwd, ["src/api.ts"], () => ({ owner: "myk-org", repo: "demo" }));
    assert.deepEqual(
      recalled.map((r) => r.text).sort(),
      [
        "New parser still needs direct tests for malformed input",
        "Validate auth header on webhook requests",
      ],
    );
  });
});
