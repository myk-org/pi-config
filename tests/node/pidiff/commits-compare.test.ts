/**
 * Focused unit tests for pidiff Commits log parsing, ref sanitization, and commit-range diffs (#1544).
 * Run with: npx tsx --test tests/node/pidiff/commits-compare.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  executeDiffChanges,
  executeDiffCommits,
  parseGitLog,
  sanitizeCommitRef,
} from "../../../extensions/pidiff/diff-ops.ts";
import { parseCommitRefs, resolveRequestDiffsParams } from "../../../scripts/pidiff-git-diff.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_3 = "3333333333333333333333333333333333333333";

function initMultiCommitRepo(dir: string): void {
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: isolatedGitEnv() });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test User"]);

  writeFileSync(join(dir, "file.ts"), "export const v = 1;\n", "utf-8");
  git(["add", "file.ts"]);
  git(["commit", "-m", "feat: first commit"]);

  writeFileSync(join(dir, "file.ts"), "export const v = 2;\n", "utf-8");
  git(["add", "file.ts"]);
  git(["commit", "-m", "feat: second commit"]);

  writeFileSync(join(dir, "file.ts"), "export const v = 3;\n", "utf-8");
  writeFileSync(join(dir, "added.ts"), "export const added = true;\n", "utf-8");
  git(["add", "file.ts", "added.ts"]);
  git(["commit", "-m", "feat: third commit"]);
}

/** All commits: an empty base means no `base..HEAD` range. */
const readCommits = async (dir: string) => (await executeDiffCommits(dir, { defaultBranch: "" })).commits;

describe("parseGitLog (#1544)", () => {
  it("parses NUL-delimited multi-commit log records into 40-char hex hashes", () => {
    const raw = [
      `${SHA_1}\x011111111\x01third\x012026-11-28 12:00:00 +0000`,
      `${SHA_2}\x012222222\x01second\x012026-11-28 11:00:00 +0000`,
      `${SHA_3}\x013333333\x01first\x012026-11-28 10:00:00 +0000`,
      "",
    ].join("\0");

    const parsed = parseGitLog(raw);
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed.map((c) => c.hash), [SHA_1, SHA_2, SHA_3]);
    assert.deepEqual(parsed.map((c) => c.short), ["1111111", "2222222", "3333333"]);
  });

  it("strips leading newlines left by legacy NUL+LF record separators", () => {
    const raw =
      `${SHA_1}\x011111111\x01third\x012026-11-28 12:00:00 +0000\0\n` +
      `${SHA_2}\x012222222\x01second\x012026-11-28 11:00:00 +0000\0\n` +
      `${SHA_3}\x013333333\x01first\x012026-11-28 10:00:00 +0000\0\n`;

    const parsed = parseGitLog(raw);
    assert.equal(parsed.length, 3);
    for (const commit of parsed) {
      assert.match(commit.hash, /^[0-9a-f]{40}$/);
      assert.equal(commit.hash.startsWith("\n"), false);
    }
  });

  it("returns empty array for empty log output", () => {
    assert.deepEqual(parseGitLog(""), []);
  });
});

describe("diff.commits (#1544)", () => {
  it("returns clean 40-char hex hashes for every commit in a multi-commit repo", async () => {
    const dir = makeTempDir("pidiff-gitlog-");
    try {
      initMultiCommitRepo(dir);
      const commits = await readCommits(dir);

      assert.equal(commits.length, 3);
      for (const commit of commits) {
        assert.match(commit.hash, /^[0-9a-f]{40}$/);
        assert.equal(commit.hash.startsWith("\n"), false);
      }
      assert.equal(commits[0].subject, "feat: third commit");
      assert.equal(commits[1].subject, "feat: second commit");
      assert.equal(commits[2].subject, "feat: first commit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("diff.changes between commits (#1544)", () => {
  it("returns changed files between commits[1]..commits[0]", async () => {
    const dir = makeTempDir("pidiff-commits-diff-");
    try {
      initMultiCommitRepo(dir);
      const commits = await readCommits(dir);
      const payload = await executeDiffChanges(dir, {
        mode: "commits",
        fromRef: commits[1].hash,
        toRef: commits[0].hash,
      });

      assert.equal(payload.mode, "commits");
      assert.equal(payload.fromRef, commits[1].hash);
      assert.equal(payload.toRef, commits[0].hash);
      assert.deepEqual(
        payload.committed.map((f) => ({ name: f.name, status: f.status })),
        [
          { name: "added.ts", status: "added" },
          { name: "file.ts", status: "modified" },
        ],
      );
      const modified = payload.committed.find((f) => f.name === "file.ts");
      assert.equal(modified?.oldContents, "export const v = 2;\n");
      assert.equal(modified?.newContents, "export const v = 3;\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims outer spaces around valid commit refs", async () => {
    const dir = makeTempDir("pidiff-commits-trim-");
    try {
      initMultiCommitRepo(dir);
      const commits = await readCommits(dir);
      const payload = await executeDiffChanges(dir, {
        mode: "commits",
        fromRef: `  ${commits[1].hash}  `,
        toRef: ` ${commits[0].hash} `,
      });

      assert.equal(payload.fromRef, commits[1].hash);
      assert.equal(payload.toRef, commits[0].hash);
      assert.equal(payload.committed.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects commit refs containing leading newlines", async () => {
    const dir = makeTempDir("pidiff-commits-bad-nl-");
    try {
      initMultiCommitRepo(dir);
      const commits = await readCommits(dir);
      const payload = await executeDiffChanges(dir, {
        mode: "commits",
        fromRef: `\n${commits[1].hash}`,
        toRef: commits[0].hash,
      });

      assert.deepEqual(payload.committed, []);
      assert.equal(payload.fromRef, undefined);
      assert.equal(payload.toRef, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects commit refs starting with a leading dash", async () => {
    const dir = makeTempDir("pidiff-commits-bad-dash-");
    try {
      initMultiCommitRepo(dir);
      const commits = await readCommits(dir);
      const payload = await executeDiffChanges(dir, {
        mode: "commits",
        fromRef: "--stat",
        toRef: commits[0].hash,
      });

      assert.deepEqual(payload.committed, []);
      assert.equal(payload.fromRef, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sanitizeCommitRef (#1544)", () => {
  it("accepts valid git rev specs including parent suffix", () => {
    assert.equal(sanitizeCommitRef(SHA_1), SHA_1);
    assert.equal(sanitizeCommitRef("HEAD~1"), "HEAD~1");
    assert.equal(sanitizeCommitRef("origin/main"), "origin/main");
  });

  it("rejects commit refs containing embedded newlines", () => {
    assert.equal(sanitizeCommitRef(`${SHA_1}\nHEAD`), null);
  });

  it("rejects commit refs containing spaces", () => {
    assert.equal(sanitizeCommitRef("HEAD main"), null);
  });

  it("rejects commit refs containing NUL control bytes", () => {
    assert.equal(sanitizeCommitRef(`${SHA_1}\0`), null);
  });

  it("returns null when either ref in a pair is invalid", () => {
    assert.equal(parseCommitRefs(SHA_1, "-p"), null);
    assert.equal(parseCommitRefs("\nHEAD", SHA_2), null);
  });
});

describe("resolveRequestDiffsParams (#1544)", () => {
  it("returns sanitized refs for a valid commits request", () => {
    assert.deepEqual(
      resolveRequestDiffsParams({ mode: "commits", fromRef: ` ${SHA_2} `, toRef: SHA_1 }),
      { mode: "commits", refs: { from: SHA_2, to: SHA_1 } },
    );
  });

  it("marks commits request rejected when a ref contains a newline", () => {
    assert.deepEqual(
      resolveRequestDiffsParams({ mode: "commits", fromRef: `\n${SHA_2}`, toRef: SHA_1 }),
      { mode: "commits", rejected: true },
    );
  });

  it("marks commits request rejected when a ref starts with a dash", () => {
    assert.deepEqual(
      resolveRequestDiffsParams({ mode: "commits", fromRef: "--stat", toRef: SHA_1 }),
      { mode: "commits", rejected: true },
    );
  });

  it("defaults to branch mode without refs for non-commits requests", () => {
    assert.deepEqual(resolveRequestDiffsParams({ mode: "branch", fromRef: SHA_2, toRef: SHA_1 }), {
      mode: "branch",
    });
  });
});
