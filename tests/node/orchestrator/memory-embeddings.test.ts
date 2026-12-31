/**
 * Tests for memory embedding dedup behavior.
 * Run with: npx tsx --test tests/node/orchestrator/memory-embeddings.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  closeStateDbs,
  getProjectStateDbPath,
  openStateDb,
} from "../../../extensions/orchestrator/state-db.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function readSqliteEmbeddings(cwd: string): { pooling: string | null; keys: string[] } {
  const db = openStateDb(getProjectStateDbPath(cwd));
  const meta = db
    .prepare("SELECT pooling FROM embedding_meta WHERE id = 1")
    .get() as { pooling?: string } | undefined;
  const rows = db
    .prepare("SELECT entry_key FROM embeddings ORDER BY entry_key")
    .all() as Array<{ entry_key: string }>;
  return {
    pooling: meta?.pooling ?? null,
    keys: rows.map((r) => r.entry_key),
  };
}

// Hardcoded to match NEAR_DUPLICATE_THRESHOLD in memory-tools.ts (0.90).
// Can't import directly because memory-tools.ts pulls in typebox/pi-agent deps.
// Hardcoding is intentional for regression tests — the test should fail if the
// threshold is lowered, alerting to a potential regression.

// ── Orphan pruning, expiry cleanup, and snapshot compaction (#1202) ──

describe("embedding pruning and compaction (#1202)", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = makeTempDir("embed-prune-");
    mkdirSync(join(cwd, ".pi", "memory", "topics"), { recursive: true });
  });

  afterEach(() => {
    closeStateDbs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("pruneExpiredEntries removes expired entry embeddings", async () => {
    const { createHash } = await import("node:crypto");
    const key = (text: string, cat: string) =>
      createHash("sha256").update(`[${cat}] ${text}`).digest("hex").slice(0, 16);

    const liveText = "Live rule";
    const expiredText = "Expired session rule";
    const liveKey = key(liveText, "lesson");
    const expiredKey = key(expiredText, "lesson");

    writeFileSync(
      join(cwd, ".pi", "memory", "topics", "lessons.md"),
      `# Lessons\n\n- [lesson] ${liveText}\n- [lesson] ${expiredText}\n`,
      "utf-8",
    );

    const { entryHash, saveScores } = await import("../../../extensions/orchestrator/memory-scoring.js");
    saveScores(cwd, {
      entries: {
        [entryHash(`- [lesson] ${liveText}`)]: {
          class: "lesson",
          score: 1,
          evidenceCount: 1,
          cue: "explicit",
          firstSeen: new Date().toISOString(),
          lastReinforced: new Date().toISOString(),
          userState: "auto",
          lifecycle: "active",
        },
        [entryHash(`- [lesson] ${expiredText}`)]: {
          class: "lesson",
          score: 1,
          evidenceCount: 1,
          cue: "explicit",
          firstSeen: new Date().toISOString(),
          lastReinforced: new Date().toISOString(),
          userState: "auto",
          lifecycle: "active",
          scope: "session",
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
      lastRebuild: new Date().toISOString(),
    });

    const storePath = join(cwd, ".pi", "memory", "embeddings.jsonl");
    writeFileSync(
      storePath,
      JSON.stringify({
        model: "Xenova/bge-small-en-v1.5",
        dim: 384,
        pooling: "mean",
        entries: {
          [liveKey]: [1, 0],
          [expiredKey]: [0, 1],
        },
      }) + "\n",
      "utf-8",
    );

    const { pruneExpiredEntries } = await import("../../../extensions/orchestrator/memory-store.js");
    assert.equal(pruneExpiredEntries(cwd), 1);

    assert.deepEqual(readSqliteEmbeddings(cwd).keys, [liveKey]);
  });

  it("rebuildAndOrganize preserves embeddings when topics directory is empty", async () => {
    const storePath = join(cwd, ".pi", "memory", "embeddings.jsonl");
    writeFileSync(
      storePath,
      JSON.stringify({
        model: "Xenova/bge-small-en-v1.5",
        dim: 384,
        pooling: "mean",
        entries: { existing_key: [1, 0] },
      }) + "\n",
      "utf-8",
    );

    const { rebuildAndOrganize } = await import("../../../extensions/orchestrator/situation-report.js");
    rebuildAndOrganize(cwd);

    // Ensure migration ran or preserves legacy untouched until accessed
    const { pruneEmbeddings } = await import("../../../extensions/orchestrator/memory-embeddings.js");
    assert.equal(pruneEmbeddings(cwd, []), 0);
    const raw = readFileSync(storePath, "utf-8").trim().split("\n");
    const latest = JSON.parse(raw[raw.length - 1]!);
    assert.deepEqual(Object.keys(latest.entries), ["existing_key"]);
  });

  it("pruneEmbeddings revalidates live entries inside lock via getFreshLiveEntries", async () => {
    const { createHash } = await import("node:crypto");
    const key = (text: string, cat: string) =>
      createHash("sha256").update(`[${cat}] ${text}`).digest("hex").slice(0, 16);

    const liveKey = key("Initial rule", "lesson");
    const concurrentKey = key("Concurrent add", "lesson");
    const storePath = join(cwd, ".pi", "memory", "embeddings.jsonl");
    writeFileSync(
      storePath,
      JSON.stringify({
        model: "Xenova/bge-small-en-v1.5",
        dim: 384,
        pooling: "mean",
        entries: {
          [liveKey]: [1, 0],
          [concurrentKey]: [0, 1],
          stale_orphan: [1, 1],
        },
      }) + "\n",
      "utf-8",
    );

    const { pruneEmbeddings } = await import("../../../extensions/orchestrator/memory-embeddings.js");
    const pruned = pruneEmbeddings(
      cwd,
      [{ text: "Initial rule", category: "lesson" }],
      () => [
        { text: "Initial rule", category: "lesson" },
        { text: "Concurrent add", category: "lesson" },
      ],
    );
    assert.equal(pruned, 1);

    assert.deepEqual(readSqliteEmbeddings(cwd).keys.sort(), [concurrentKey, liveKey].sort());
  });
});
