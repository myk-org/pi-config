/**
 * Tests for shared SQLite WAL state persistence (extensions/orchestrator/state-db.ts)
 * and the 5 migrated stores (issue #1399).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  blobToFloat32Array,
  closeStateDb,
  closeStateDbs,
  createSqliteStateStore,
  CURRENT_SCHEMA_VERSION,
  decodeFloat32Blob,
  encodeFloat32Blob,
  getProjectStateDbPath,
  getWorktreeStateDbPath,
  isInsidePodmanPeerContainer,
  openStateDb,
  SKIP_MUTATE,
  STATE_DB_BUSY_TIMEOUT_MS,
  withTransaction,
} from "../../../extensions/orchestrator/state-db.js";
import {
  entryHash,
  getScoresRevision,
  loadScores,
  mutateScores,
  rebuild,
  saveScores,
  type ScoredEntry,
} from "../../../extensions/orchestrator/memory-scoring.js";
import {
  EMBEDDING_POOLING,
  embedMissing,
  pruneEmbeddings,
  removeEmbedding,
  vectorSearch,
} from "../../../extensions/orchestrator/memory-embeddings.js";
import {
  getProvenancePendingPath,
  mergeProvenancePending,
  writeProvenancePending,
} from "../../../extensions/orchestrator/memory-provenance.js";
import { indexSessionSummary, searchSessions } from "../../../extensions/orchestrator/session-search.js";
import {
  addReviewerPending,
  isCommitAllowed,
  isReviewClean,
  markNeedsReview,
  markTestsPassed,
  readReviewState,
  recordReviewerResult,
  statePath,
} from "../../../extensions/orchestrator/pi-config-review-state.js";
import { evaluateBashPolicy } from "../../../extensions/orchestrator/bash-policy.js";
import { discoverAgents } from "../../../extensions/orchestrator/agents.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { registerMemoryTools } from "../../../extensions/orchestrator/memory-tools.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const GIT_ENV = isolatedGitEnv({
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
});

const cleanupDirs: string[] = [];
function trackTempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeStateDbs();
  clearSettingsCache();
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

describe("state-db: schema, WAL pragmas, handle lifecycle, SAVEPOINT, and v1 upgrade", () => {
  it("initializes WAL/NORMAL/busy_timeout, caches/reopens handles, handles external unlink, and supports nested SAVEPOINT rollback", () => {
    const dir = trackTempDir("state-db-core-");
    const dbPath = join(dir, ".pi", "data", "state.db");
    const db1 = openStateDb(dbPath);
    assert.strictEqual(db1, openStateDb(dbPath));
    assert.equal((db1.prepare("PRAGMA journal_mode").get() as any).journal_mode.toLowerCase(), "wal");
    assert.equal((db1.prepare("PRAGMA synchronous").get() as any).synchronous, 1);
    assert.equal((db1.prepare("PRAGMA busy_timeout").get() as any).timeout, STATE_DB_BUSY_TIMEOUT_MS);
    assert.equal((db1.prepare("SELECT MAX(version) AS v FROM schema_version").get() as any).v, CURRENT_SCHEMA_VERSION);

    closeStateDb(dbPath);
    assert.notStrictEqual(db1, openStateDb(dbPath));

    // Nested SAVEPOINT rollback
    withTransaction(dbPath, (db) => {
      db.prepare("INSERT INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 1, ?)").run("outer", '{"ok":true}', new Date().toISOString());
      assert.throws(() => {
        withTransaction(dbPath, (inner) => {
          inner.prepare("INSERT INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 1, ?)").run("inner-fail", '{"ok":false}', new Date().toISOString());
          throw new Error("boom");
        });
      }, /boom/);
    });
    const dbAfter = openStateDb(dbPath);
    assert.ok(dbAfter.prepare("SELECT 1 FROM kv_state WHERE store_key = 'outer'").get());
    assert.equal(dbAfter.prepare("SELECT 1 FROM kv_state WHERE store_key = 'inner-fail'").get(), undefined);

    // Unlink externally -> read returns null, subsequent write recreates cleanly
    const store = createSqliteStateStore<{ v: number }>(dbPath, "unlink-key");
    store.write({ v: 1 });
    for (const s of ["", "-wal", "-shm"]) if (existsSync(`${dbPath}${s}`)) unlinkSync(`${dbPath}${s}`);
    assert.equal(store.read(), null);
    store.write({ v: 2 });
    assert.deepEqual(store.read(), { v: 2 });
  });

  it("upgrades a legacy v1 state.db to current schema without losing kv_state or migrated_stores rows", () => {
    const cwd = trackTempDir("state-db-v1-upgrade-");
    const dbPath = getProjectStateDbPath(cwd);
    const legacyPath = join(cwd, ".pi", "memory", "memory-scores.jsonl");
    mkdirSync(dirname(dbPath), { recursive: true });
    const hash = entryHash("- [lesson] Preserve v1 rows on schema v2 upgrade");
    const payload = {
      entries: {
        [hash]: { class: "lesson", score: 2.5, evidenceCount: 3, cue: "explicit", firstSeen: "2026-01-01T00:00:00.000Z", lastReinforced: "2026-01-02T00:00:00.000Z", userState: "pinned", lifecycle: "active" },
      },
      lastRebuild: "2026-01-02T00:00:00.000Z",
      hashAlgo: "sha256-16",
    };
    const v1Db = new DatabaseSync(dbPath);
    try {
      v1Db.exec(`
        CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE kv_state (store_key TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
        CREATE TABLE migrated_stores (store_key TEXT PRIMARY KEY, source_path TEXT NOT NULL, migrated_at TEXT NOT NULL);
        CREATE TABLE embedding_meta (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT NOT NULL, dim INTEGER NOT NULL, pooling TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE embeddings (entry_key TEXT PRIMARY KEY, vector BLOB NOT NULL, updated_at TEXT NOT NULL);
      `);
      v1Db.prepare("INSERT INTO schema_version VALUES (1, '2026-01-01T00:00:00.000Z')").run();
      v1Db.prepare("INSERT INTO kv_state VALUES ('memory-scoring', ?, 2, '2026-01-02T00:00:00.000Z')").run(JSON.stringify(payload));
      v1Db.prepare("INSERT INTO migrated_stores VALUES ('memory-scoring', ?, '2026-01-01T00:00:00.000Z')").run(legacyPath);
    } finally {
      v1Db.close();
    }

    assert.equal(loadScores(cwd).entries[hash]?.evidenceCount, 3);
    mutateScores(cwd, (s) => { s.entries[hash]!.evidenceCount = 4; });
    const db = openStateDb(dbPath);
    assert.equal((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as any).v, CURRENT_SCHEMA_VERSION);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'restricted_folder_approvals'").get());
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tool_host_approvals'").get());
    const cols = (db.prepare("PRAGMA table_info(restricted_folder_approvals)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes("signature"));
    const migRow = db
      .prepare("SELECT store_key, source_path, migrated_at, source_mtime_ms, source_size FROM migrated_stores WHERE store_key = ?")
      .get("memory-scoring") as { store_key: string; source_path: string; migrated_at: string; source_mtime_ms: number; source_size: number };
    assert.deepEqual({ ...migRow }, {
      store_key: "memory-scoring", source_path: legacyPath, migrated_at: "2026-01-01T00:00:00.000Z",
      source_mtime_ms: 0, source_size: 0,
    });
    assert.equal(loadScores(cwd).entries[hash]?.evidenceCount, 4);
  });
});

describe("state-db: SqliteStateStore mutate, revision cache, and legacy reconciliation", () => {
  it("preserves SKIP_MUTATE, clones initial, and invalidates cache on external handle writes", () => {
    const dir = trackTempDir("state-db-mutate-");
    const dbPath = join(dir, ".pi", "data", "state.db");
    const store = createSqliteStateStore<{ count: number; items: string[] }>(dbPath, "counter");

    const initial = { count: 0, items: ["seed"] };
    assert.equal(store.mutate(() => SKIP_MUTATE, initial), null);
    assert.equal(store.exists(), false);
    assert.deepEqual(store.mutate((s) => { s.count += 1; s.items.push("first"); }, initial), { count: 1, items: ["seed", "first"] });
    assert.deepEqual(initial, { count: 0, items: ["seed"] });
    assert.equal(store.getRevision(), 1);

    const refBefore = store.read();
    assert.strictEqual(store.mutate(() => SKIP_MUTATE), refBefore);
    assert.equal(store.getRevision(), 1);

    const external = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      external.exec("BEGIN IMMEDIATE");
      external.prepare("UPDATE kv_state SET payload = ?, revision = revision + 1, updated_at = ? WHERE store_key = ?")
        .run(JSON.stringify({ count: 99, items: ["peer"] }), new Date().toISOString(), "counter");
      external.exec("COMMIT");
    } finally {
      external.close();
    }
    assert.deepEqual(store.read(), { count: 99, items: ["peer"] });
    assert.equal(store.getRevision(), 2);
  });

  it("reconciles newer legacy/successor updates without letting older or malformed files overwrite SQLite state", () => {
    const dir = trackTempDir("state-db-reconcile-");
    const dbPath = join(dir, ".pi", "data", "state.db");
    const legacyJsonl = join(dir, "legacy.jsonl");
    const legacyJson = join(dir, "legacy.json");

    // Start from legacy .json fallback
    writeFileSync(legacyJson, JSON.stringify({ step: 1 }), "utf-8");
    const t0 = new Date(Date.now() - 5000);
    utimesSync(legacyJson, t0, t0);
    const store = createSqliteStateStore<{ step: number }>(dbPath, "reconcile", { legacyFiles: [legacyJsonl, legacyJson] });
    assert.deepEqual(store.read(), { step: 1 });

    // Malformed .jsonl successor does not block valid .json updates
    writeFileSync(legacyJsonl, "{truncated\n", "utf-8");
    writeFileSync(legacyJson, JSON.stringify({ step: 2 }), "utf-8");
    utimesSync(legacyJson, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    assert.deepEqual(store.read(), { step: 2 });

    // Valid newer .jsonl successor reconciles; older legacy write does not overwrite newer SQLite write
    unlinkSync(legacyJson);
    writeFileSync(legacyJsonl, JSON.stringify({ step: 3 }) + "\n", "utf-8");
    utimesSync(legacyJsonl, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    assert.deepEqual(store.read(), { step: 3 });

    store.write({ step: 10 });
    writeFileSync(legacyJsonl, JSON.stringify({ step: 99 }) + "\n", "utf-8");
    utimesSync(legacyJsonl, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
    assert.deepEqual(store.read(), { step: 10 });

    // Equal-timestamp differing legacy successor must not overwrite post-import SQLite mutation
    const eqRow = openStateDb(dbPath).prepare("SELECT updated_at FROM kv_state WHERE store_key = 'reconcile'").get() as { updated_at: string };
    const exactMs = Date.parse(eqRow.updated_at);
    writeFileSync(legacyJsonl, JSON.stringify({ step: 77 }) + "\n", "utf-8");
    utimesSync(legacyJsonl, exactMs / 1000, exactMs / 1000);
    assert.deepEqual(store.read(), { step: 10 });

    // Transient unreadable fallback retries once readable (non-root only)
    if (process.getuid?.() !== 0) {
      const dir2 = trackTempDir("state-db-transient-");
      const bad = join(dir2, "a.jsonl");
      const good = join(dir2, "a.json");
      writeFileSync(bad, "{bad\n");
      writeFileSync(good, JSON.stringify({ ok: 42 }));
      chmodSync(good, 0o000);
      try {
        const s2 = createSqliteStateStore<{ ok: number }>(join(dir2, ".pi", "data", "state.db"), "t", { legacyFiles: [bad, good] });
        assert.equal(s2.read(), null);
        chmodSync(good, 0o600);
        assert.deepEqual(s2.read(), { ok: 42 });
      } finally {
        try { chmodSync(good, 0o600); } catch { /* ignore */ }
      }
    }
  });
});

describe("state-db: Float32Array BLOBs, embeddings resilience, and 5-store lossless migration", () => {
  it("round-trips Float32 BLOBs (including unaligned byteOffset), migrates embeddings idempotently, and fails soft/retries on DB errors", async () => {
    const vec = Array.from({ length: 384 }, (_, i) => Math.sin(i * 0.17) * 0.5);
    const blob = encodeFloat32Blob(vec);
    assert.equal(blob.byteLength, 384 * 4);
    const padded = new Uint8Array(blob.byteLength + 1);
    padded.set(blob, 1);
    const f32 = blobToFloat32Array(padded.subarray(1));
    assert.ok(Math.abs(f32[10]! - vec[10]!) < 1e-6);

    const cwd = trackTempDir("state-db-emb-mig-");
    mkdirSync(join(cwd, ".pi", "memory"), { recursive: true });
    const k = (t: string) => createHash("sha256").update(`[lesson] ${t}`).digest("hex").slice(0, 16);
    const legacyPath = join(cwd, ".pi", "memory", "embeddings.jsonl");
    const legacyRaw = JSON.stringify({ model: "Xenova/bge-small-en-v1.5", dim: 384, pooling: EMBEDDING_POOLING, entries: { [k("keep")]: [0.25, -0.5, 0.75, 1], [k("drop")]: [0.1, 0.2, 0.3, 0.4] } }) + "\n{truncated";
    writeFileSync(legacyPath, legacyRaw, "utf-8");

    assert.equal(pruneEmbeddings(cwd, [{ text: "keep", category: "lesson" }]), 1);
    const row = openStateDb(getProjectStateDbPath(cwd)).prepare("SELECT vector FROM embeddings WHERE entry_key = ?").get(k("keep")) as any;
    assert.ok(Math.abs(decodeFloat32Blob(row.vector)[0]! - 0.25) < 1e-6);
    assert.equal(readFileSync(legacyPath, "utf-8"), legacyRaw);

    // Idempotency after removal
    closeStateDbs();
    removeEmbedding(cwd, "keep", "lesson");
    assert.equal((openStateDb(getProjectStateDbPath(cwd)).prepare("SELECT COUNT(*) AS cnt FROM embeddings").get() as any).cnt, 0);

    // Fail-soft when state.db cannot be opened + keyword fallback retry in memory_search
    const badCwd = trackTempDir("state-db-emb-bad-");
    mkdirSync(join(badCwd, ".pi", "data", "state.db"), { recursive: true });
    assert.deepEqual(await vectorSearch(badCwd, "q", [{ text: "R", category: "lesson", pinned: false }]), []);
    assert.equal(await embedMissing(badCwd, [{ text: "R", category: "lesson" }]), -1);

    const retryCwd = trackTempDir("state-db-emb-retry-");
    mkdirSync(join(retryCwd, ".pi", "memory", "topics"), { recursive: true });
    writeFileSync(join(retryCwd, ".pi", "memory", "topics", "lessons.md"), "# Lessons\n\n- [lesson] Always keep WAL enabled\n");
    const retryDb = openStateDb(getProjectStateDbPath(retryCwd));
    retryDb.exec("DROP TABLE embeddings");
    const tools = new Map<string, any>();
    registerMemoryTools({ registerTool(def: any) { tools.set(def.name, def); } } as any);
    const searchTool = tools.get("memory_search");
    assert.match((await searchTool.execute("id-1", { query: "WAL enabled" }, undefined, undefined, { cwd: retryCwd })).content?.[0]?.text ?? "", /Always keep WAL enabled/);
    retryDb.exec("CREATE TABLE IF NOT EXISTS embeddings (entry_key TEXT PRIMARY KEY, vector BLOB NOT NULL, updated_at TEXT NOT NULL);");
    assert.match((await searchTool.execute("id-2", { query: "WAL enabled" }, undefined, undefined, { cwd: retryCwd })).content?.[0]?.text ?? "", /Always keep WAL enabled/);
  });

  it("migrates memory-scoring (.jsonl & .json), session-search (filtering dirty entries), review-state, and combined provenance losslessly", () => {
    const sample = (n: number): ScoredEntry => ({
      class: "lesson", score: 3.14, evidenceCount: n, cue: "explicit",
      firstSeen: "2026-01-01T00:00:00.000Z", lastReinforced: "2026-01-02T00:00:00.000Z",
      userState: "pinned", lifecycle: "active",
    });

    // 1. memory-scoring (.jsonl + .json fallback)
    const c1 = trackTempDir("state-db-score-");
    mkdirSync(join(c1, ".pi", "memory"), { recursive: true });
    const h = entryHash("- [lesson] Always run typecheck");
    writeFileSync(join(c1, ".pi", "memory", "memory-scores.jsonl"),
      JSON.stringify({ entries: { [h]: sample(2) }, lastRebuild: "2026-01-01T00:00:00.000Z", hashAlgo: "sha256-16" }) + "\n" +
      JSON.stringify({ entries: { [h]: sample(5) }, lastRebuild: "2026-01-02T00:00:00.000Z", hashAlgo: "sha256-16" }) + "\n");
    assert.equal(loadScores(c1).entries[h]?.evidenceCount, 5);
    assert.equal(getScoresRevision(c1), 1);

    const c1b = trackTempDir("state-db-score-json-");
    mkdirSync(join(c1b, ".pi", "memory"), { recursive: true });
    writeFileSync(join(c1b, ".pi", "memory", "memory-scores.json"),
      JSON.stringify({ entries: { [h]: sample(4) }, lastRebuild: "2026-01-02T00:00:00.000Z", hashAlgo: "sha256-16" }));
    assert.equal(loadScores(c1b).entries[h]?.evidenceCount, 4);

    // 2. session-search with dirty legacy rows
    const c2 = trackTempDir("state-db-sess-");
    mkdirSync(join(c2, ".pi", "data"), { recursive: true });
    writeFileSync(join(c2, ".pi", "data", "session-search.jsonl"), JSON.stringify({
      entries: [null, { sessionId: 123 }, { sessionId: "s1", timestamp: "2026-02-01T00:00:00.000Z", summary: "WAL storage migration benchmark" }],
    }) + "\n");
    indexSessionSummary(c2, "s2", "Float32 BLOB vector tests");
    closeStateDbs();
    assert.equal(searchSessions(c2, "WAL storage migration", 5).length, 1);
    assert.equal(searchSessions(c2, "Float32 BLOB", 5).length, 1);

    // 3. review-state legacy .json
    const c3 = trackTempDir("state-db-rev-");
    writeFileSync(join(dirname(statePath(c3)), "pi-config-review-state.json"), JSON.stringify({
      status: "has_findings", cycle: 2, findings_count: 3, reviewers_pending: [], reviewers_total: 2, tests_passed: false,
    }));
    assert.equal(readReviewState(c3).status, "has_findings");

    // 4. combined SQLite-pending + dream JSONL sidecar provenance
    const c4 = trackTempDir("state-db-prov-");
    mkdirSync(join(c4, ".pi", "memory", "topics"), { recursive: true });
    writeFileSync(join(c4, ".pi", "memory", "topics", "lessons.md"), "# Lessons\n\n- [lesson] Rule one\n- [lesson] Rule two\n");
    const h1 = entryHash("- [lesson] Rule one");
    const h2 = entryHash("- [lesson] Rule two");
    saveScores(c4, { entries: { [h1]: sample(1), [h2]: sample(1) }, lastRebuild: "2026-01-01T00:00:00.000Z", hashAlgo: "sha256-16" });
    writeProvenancePending(c4, [{ category: "lesson", text: "Rule one", sourceSession: "db-src", derivedFrom: "weekly review", informs: ["git"] }]);
    writeFileSync(getProvenancePendingPath(c4), JSON.stringify({ entries: [{ category: "lesson", text: "Rule two", sourceSession: "sidecar-src", informs: ["ci"] }] }) + "\n");
    assert.equal(mergeProvenancePending(c4), 2);
    assert.equal(existsSync(getProvenancePendingPath(c4)), false);
    assert.equal(openStateDb(getProjectStateDbPath(c4)).prepare("SELECT 1 FROM kv_state WHERE store_key = 'memory-provenance'").get(), undefined);
    assert.equal(loadScores(c4).entries[h1]?.sourceSession, "db-src");
    assert.equal(loadScores(c4).entries[h1]?.derivedFrom, "weekly review");
    assert.deepEqual(loadScores(c4).entries[h1]?.informs, ["git"]);
    assert.equal(loadScores(c4).entries[h2]?.sourceSession, "sidecar-src");
    assert.deepEqual(loadScores(c4).entries[h2]?.informs, ["ci"]);

    // rebuild() preserves merged lineage fields on ScoredEntry
    rebuild(c4, [{ category: "lesson", text: "Rule one", pinned: false }]);
    const rebuilt = loadScores(c4).entries[h1]!;
    assert.equal(rebuilt.sourceSession, "db-src");
    assert.equal(rebuilt.derivedFrom, "weekly review");
    assert.deepEqual(rebuilt.informs, ["git"]);
  });
});

describe("state-db: review-state fail-closed resilience, bash commit-gate, concurrency, and worktree isolation", () => {
  it("fails closed on corrupt DB, malformed payload, wiped DB, deleted row in fresh process, and cached-payload tampering", () => {
    // 1. Corrupt DB file
    const c1 = trackTempDir("state-db-rev-corrupt-");
    writeFileSync(statePath(c1), "NOT A VALID SQLITE DATABASE");
    assert.equal(readReviewState(c1).status, "none");
    assert.equal(isReviewClean(c1), false);
    assert.equal(isCommitAllowed(c1), false);

    // 2. Malformed JSON payload in kv_state
    const c2 = trackTempDir("state-db-rev-badjson-");
    openStateDb(statePath(c2)).prepare("INSERT OR REPLACE INTO kv_state VALUES ('pi-config-review-state', '{bad', 1, ?)").run(new Date().toISOString());
    assert.equal(readReviewState(c2).status, "none");
    assert.equal(isCommitAllowed(c2), false);

    // 3. Cached clean payload tampered without bumping revision
    const c3 = trackTempDir("state-db-rev-tamper-");
    markNeedsReview(c3);
    addReviewerPending(c3, "code-reviewer-quality", { kind: "local", head_sha: "abc1234" });
    recordReviewerResult(c3, "code-reviewer-quality", 0);
    markTestsPassed(c3);
    assert.equal(isCommitAllowed(c3), true);
    openStateDb(statePath(c3)).prepare("UPDATE kv_state SET payload = '{corrupt' WHERE store_key = 'pi-config-review-state'").run();
    assert.equal(isCommitAllowed(c3), false);

    // 4. Tracked review row deleted -> fresh process still fails closed
    const c4 = trackTempDir("state-db-rev-wiped-");
    markNeedsReview(c4);
    openStateDb(statePath(c4)).prepare("DELETE FROM kv_state WHERE store_key = 'pi-config-review-state'").run();
    closeStateDbs();
    const modPath = join(import.meta.dirname, "../../../extensions/orchestrator/pi-config-review-state.ts");
    const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { isCommitAllowed, isReviewClean } from ${JSON.stringify(modPath)}; console.log(JSON.stringify({ commit: isCommitAllowed(process.argv[1]), clean: isReviewClean(process.argv[1]) }));`,
      c4], { encoding: "utf-8" }).trim();
    assert.deepEqual(JSON.parse(out), { commit: false, clean: false });
  });

  it("blocks bash tampering/evasions against state.db & marker while allowing ordinary/read-only commands, and exposes review_status to git-expert", async () => {
    const cwd = trackTempDir("state-db-bash-guard-");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ review_loop_enforcement: true }));
    clearSettingsCache();

    const approvingUi = { async select() { return "Yes, run it"; }, notify() {} };
    const blocked = [
      `node -e 'import { DatabaseSync } from "node:sqlite"; new DatabaseSync(".pi/data/state.db").exec("DELETE FROM kv_state");'`,
      `node -e 'import { DatabaseSync } from "node:sqlite"; new DatabaseSync(".pi/data/" + "sta" + "te.db").exec("DELETE FROM kv_state");'`,
      "rm -f .pi/data/state.db-wal .pi/data/state.db-shm",
      "echo corrupt > .pi/data/state.db",
      "bash -c 'rm .pi/data/state.db'",
      "eval 'rm .pi/data/state.db .pi/run/review-tracked'",
      'db=.pi/data/state.db; marker=.pi/run/review-tracked; rm "$db" "$marker"',
      "rm -f .pi/data//state.db .pi/data//state.db-wal .pi/run//review-tracked",
      "rm -f ./.pi/./data/../data/state.db ./.pi/./run/../run/review-tracked",
      "rm .pi/data/state.d?",
      "mv .pi/data/state.db{,.bak}",
      ":>.pi/data/state.db",
      "rm -rf .pi/data",
    ];
    for (const command of blocked) {
      const dec = await evaluateBashPolicy({ command, cwd, hasTimeout: false, inContainer: false, isSubagentChild: false, ui: approvingUi });
      assert.equal(dec.action, "block", `must block: ${command}`);
    }

    const allowed = [
      "rm harmless ", "rm -f .pi/tmp/scratch.txt ", "rm -f .pi/data/reviews.db ",
      "grep kv_state src/", "ls .pi/data/state.db", 'sqlite3 .pi/data/reviews.db "SELECT 1"',
    ];
    for (const command of allowed) {
      const dec = await evaluateBashPolicy({ command, cwd, hasTimeout: false, inContainer: false, isSubagentChild: false, ui: null });
      assert.notEqual(dec.action, "block", `must allow: ${command}`);
    }

    const repoRoot = join(import.meta.dirname, "../../..");
    const gitExpert = discoverAgents(repoRoot, "both").agents.find((a) => a.name === "git-expert")!;
    const spec = buildSubagentChildSpec({ mode: "sync", agentName: "git-expert", agent: gitExpert, task: "Commit", cwd: repoRoot, persistSession: false });
    const toolsIdx = spec.args.indexOf("--tools");
    assert.ok((spec.args[toolsIdx + 1] ?? "").split(",").includes("review_status"));
  });

  it("serializes concurrent multi-process WAL writes and keeps review-tracked marker consistent", async () => {
    const dir = trackTempDir("state-db-concurrency-");
    const dbPath = join(dir, ".pi", "data", "state.db");
    const store = createSqliteStateStore<{ count: number }>(dbPath, "concurrent");
    store.write({ count: 0 });

    const workerScript = `
      import { DatabaseSync } from "node:sqlite";
      const [dbPath, countStr] = process.argv.slice(1);
      const db = new DatabaseSync(dbPath, { timeout: 5000 });
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      for (let i = 0; i < Number(countStr); i++) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const data = JSON.parse(db.prepare("SELECT payload FROM kv_state WHERE store_key = 'concurrent'").get().payload);
          data.count += 1;
          db.prepare("UPDATE kv_state SET payload = ?, revision = revision + 1, updated_at = ? WHERE store_key = 'concurrent'").run(JSON.stringify(data), new Date().toISOString());
          db.exec("COMMIT");
        } catch (err) { try { db.exec("ROLLBACK"); } catch {} throw err; }
      }
      db.close();
    `;
    await Promise.all(Array.from({ length: 4 }, () => new Promise<void>((res, rej) => {
      const ch = spawn(process.execPath, ["--input-type=module", "-e", workerScript, dbPath, "15"], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      ch.stderr.on("data", (d) => { err += String(d); });
      ch.on("exit", (c) => c === 0 ? res() : rej(new Error(err)));
    })));
    assert.equal(store.read()?.count, 60);

    // Concurrent resetReviewState + markNeedsReview keeps marker consistent with final DB status
    const cMarker = trackTempDir("state-db-marker-race-");
    const modPath = join(import.meta.dirname, "../../../extensions/orchestrator/pi-config-review-state.ts");
    const runFn = (fn: string) => new Promise<void>((res, rej) => {
      const ch = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `import { ${fn} } from ${JSON.stringify(modPath)}; for (let i = 0; i < 6; i++) ${fn}(process.argv[1]);`, cMarker], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      ch.stderr.on("data", (d) => { err += String(d); });
      ch.on("exit", (c) => c === 0 ? res() : rej(new Error(err)));
    });
    await Promise.all([runFn("resetReviewState"), runFn("markNeedsReview")]);
    assert.equal(existsSync(join(cMarker, ".pi", "run", "review-tracked")), readReviewState(cMarker).status !== "none");
  });

  it("retries PRAGMA journal_mode = WAL on SQLITE_BUSY during synchronized concurrent cold-open and persists WAL mode", async () => {
    const coldDir = trackTempDir("state-db-cold-wal-race-");
    const dbPath = join(coldDir, ".pi", "data", "state.db");
    mkdirSync(join(coldDir, ".pi", "data"), { recursive: true });

    // 1. Deterministic lock-contention check: hold an EXCLUSIVE lock on a rollback-journal
    // DB for ~150ms while a child opens it via createSqliteStateStore, forcing WAL retry.
    const holder = new DatabaseSync(dbPath);
    holder.exec("PRAGMA journal_mode = DELETE;");
    holder.exec("CREATE TABLE IF NOT EXISTS lock_seed (id INTEGER PRIMARY KEY);");
    holder.exec("BEGIN EXCLUSIVE;");
    const modPath = join(import.meta.dirname, "../../../extensions/orchestrator/pi-config-review-state.ts");
    const gateFile = join(coldDir, "go.gate");

    const spawnSyncedWorker = (fn: string, idx: number) => new Promise<void>((res, rej) => {
      const readyFile = join(coldDir, `ready-${idx}`);
      const script = `
        import { existsSync, writeFileSync } from "node:fs";
        import { ${fn} } from ${JSON.stringify(modPath)};
        writeFileSync(${JSON.stringify(readyFile)}, "1");
        const buf = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(${JSON.stringify(gateFile)})) Atomics.wait(buf, 0, 0, 5);
        for (let i = 0; i < 4; i++) ${fn}(process.argv[1]);
      `;
      const ch = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, coldDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      ch.stderr.on("data", (d) => { err += String(d); });
      ch.on("exit", (c) => c === 0 ? res() : rej(new Error(err)));
    });

    const workers = [
      spawnSyncedWorker("markNeedsReview", 0),
      spawnSyncedWorker("resetReviewState", 1),
      spawnSyncedWorker("markNeedsReview", 2),
      spawnSyncedWorker("resetReviewState", 3),
    ];

    // Wait until every child has loaded tsx + modules, then release the barrier while
    // `holder` still holds the EXCLUSIVE rollback-journal lock for 150ms.
    const pollStart = Date.now();
    while (Date.now() - pollStart < 15_000) {
      if ([0, 1, 2, 3].every((i) => existsSync(join(coldDir, `ready-${i}`)))) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    writeFileSync(gateFile, "go");
    const releaseTimer = setTimeout(() => {
      try { holder.exec("COMMIT;"); } catch { /* ignore */ }
      try { holder.close(); } catch { /* ignore */ }
    }, 150);

    try {
      await Promise.all(workers);
    } finally {
      clearTimeout(releaseTimer);
      try { holder.close(); } catch { /* ignore */ }
    }

    // Verify persisted WAL mode and a real readable kv_state row (not silent fallback to "none").
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const modeRow = checkDb.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined;
      assert.equal(modeRow?.journal_mode?.toLowerCase(), "wal");
      const kvRow = checkDb
        .prepare("SELECT payload FROM kv_state WHERE store_key = 'pi-config-review-state'")
        .get() as { payload?: string } | undefined;
      assert.ok(kvRow && typeof kvRow.payload === "string", "expected persisted pi-config-review-state row");
      const parsed = JSON.parse(kvRow.payload) as { status?: string };
      assert.equal(existsSync(join(coldDir, ".pi", "run", "review-tracked")), parsed.status !== "none");
    } finally {
      checkDb.close();
    }
  });

  it("isolates pi-config-review-state per git worktree while sharing memory-scoring via main checkout state.db", () => {
    const mainRepo = trackTempDir("state-db-wt-main-");
    const wtA = join(mainRepo, ".worktrees", "wt-a");
    const wtB = join(mainRepo, ".worktrees", "wt-b");
    execFileSync("git", ["init", "-q"], { cwd: mainRepo, env: GIT_ENV });
    writeFileSync(join(mainRepo, "README.md"), "# test\n");
    execFileSync("git", ["add", "README.md"], { cwd: mainRepo, env: GIT_ENV });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: mainRepo, env: GIT_ENV });
    execFileSync("git", ["worktree", "add", "-q", "-b", "branch-a", wtA], { cwd: mainRepo, env: GIT_ENV });
    execFileSync("git", ["worktree", "add", "-q", "-b", "branch-b", wtB], { cwd: mainRepo, env: GIT_ENV });
    try {
      assert.notEqual(getWorktreeStateDbPath(wtA), getWorktreeStateDbPath(wtB));
      assert.equal(getProjectStateDbPath(wtA), getProjectStateDbPath(mainRepo));

      markNeedsReview(wtA);
      addReviewerPending(wtA, "code-reviewer-quality", { kind: "local", head_sha: "abc1234" });
      assert.equal(readReviewState(wtA).status, "in_progress");
      assert.equal(readReviewState(wtB).status, "none");

      const hash = entryHash("- [lesson] Shared across worktrees");
      saveScores(wtA, {
        entries: { [hash]: { class: "lesson", score: 2, evidenceCount: 2, cue: "explicit", firstSeen: "2026-01-01T00:00:00.000Z", lastReinforced: "2026-01-01T00:00:00.000Z", userState: "auto", lifecycle: "active" } },
        lastRebuild: "2026-01-01T00:00:00.000Z", hashAlgo: "sha256-16",
      });
      assert.equal(loadScores(wtB).entries[hash]?.evidenceCount, 2);
    } finally {
      closeStateDbs();
      for (const wt of [wtA, wtB]) {
        try { execFileSync("git", ["worktree", "remove", wt, "--force"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV }); } catch { /* ignore */ }
      }
    }
  });

  describe("Podman peer subagent state.db isolation (#1952)", () => {
    const envKeys = [
      "PI_SUBAGENT_CHILD",
      "PI_COMS_SUPERVISED_PEER",
      "PI_COMS_CONTAINER_NAME",
      "PI_PODMAN_PEER",
    ] as const;

    function withPodmanEnv(
      overrides: Partial<Record<(typeof envKeys)[number], string | undefined>>,
      fn: () => void,
    ): void {
      const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
      for (const k of envKeys) {
        const val = overrides[k];
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
      try {
        fn();
      } finally {
        for (const k of envKeys) {
          const prev = saved[k];
          if (prev === undefined) delete process.env[k];
          else process.env[k] = prev;
        }
      }
    }

    function createRepoWithLegacyReviewState(prefix: string, cycle: number): string {
      const repo = trackTempDir(prefix);
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, ".pi", "data"), { recursive: true });
      writeFileSync(
        join(repo, ".pi", "data", "pi-config-review-state.jsonl"),
        `${JSON.stringify({ status: "clean", cycle, tests_passed: true })}\n`,
      );
      return repo;
    }

    it("detects Podman peer container env without requiring PI_COMS_SUPERVISED_PEER", () => {
      assert.equal(isInsidePodmanPeerContainer({ PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678" }), true);
      assert.equal(isInsidePodmanPeerContainer({ PI_PODMAN_PEER: "1" }), true);
      assert.equal(
        isInsidePodmanPeerContainer({ PI_SUBAGENT_CHILD: "1", PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678" }),
        true,
      );
      assert.equal(isInsidePodmanPeerContainer({ PI_SUBAGENT_CHILD: "1", PI_PODMAN_PEER: "1" }), true);
      assert.equal(isInsidePodmanPeerContainer({ PI_COMS_CONTAINER_NAME: "   " }), false);
      assert.equal(isInsidePodmanPeerContainer({ PI_PODMAN_PEER: "0" }), false);
      assert.equal(isInsidePodmanPeerContainer({ PI_COMS_SUPERVISED_PEER: "1" }), false);
      assert.equal(isInsidePodmanPeerContainer({ PI_SUBAGENT_CHILD: "1" }), false);
      assert.equal(isInsidePodmanPeerContainer({}), false);
    });

    it("preserves Podman container identity in buildSubagentChildSpec while scrubbing PI_COMS_SUPERVISED_PEER", () => {
      const podmanRepo = trackTempDir("state-db-podman-child-spec-");
      mkdirSync(join(podmanRepo, ".git"), { recursive: true });

      withPodmanEnv(
        {
          PI_COMS_SUPERVISED_PEER: "1",
          PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678",
          PI_PODMAN_PEER: "1",
        },
        () => {
          const childSpec = buildSubagentChildSpec({
            mode: "sync",
            agentName: "git-expert",
            agent: { systemPrompt: "" },
            task: "check status",
            cwd: podmanRepo,
            persistSession: false,
          });
          assert.equal(childSpec.env.PI_SUBAGENT_CHILD, "1");
          assert.equal(childSpec.env.PI_COMS_SUPERVISED_PEER, undefined);
          assert.equal(isInsidePodmanPeerContainer(childSpec.env), true);
        },
      );
    });

    it("resolves .pi/run/state.db for subagents with PI_COMS_CONTAINER_NAME and skips host legacy imports", () => {
      const podmanRepo = createRepoWithLegacyReviewState("state-db-podman-subagent-", 3);
      try {
        withPodmanEnv(
          {
            PI_SUBAGENT_CHILD: "1",
            PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678",
          },
          () => {
            const expectedDbPath = join(podmanRepo, ".pi", "run", "state.db");
            assert.equal(getWorktreeStateDbPath(podmanRepo), expectedDbPath);
            assert.equal(statePath(podmanRepo), expectedDbPath);
            assert.equal(readReviewState(podmanRepo).status, "none");
            assert.equal(existsSync(join(podmanRepo, ".pi", "data", "state.db")), false);
          },
        );
      } finally {
        closeStateDbs();
      }
    });

    it("shares .pi/run/state.db review state between parent Podman peer and its subagent without touching .pi/data/state.db", () => {
      const podmanRepo = createRepoWithLegacyReviewState("state-db-podman-shared-", 3);
      try {
        let parentDbPath = "";
        withPodmanEnv(
          {
            PI_COMS_SUPERVISED_PEER: "1",
            PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678",
          },
          () => {
            parentDbPath = getWorktreeStateDbPath(podmanRepo);
            assert.equal(parentDbPath, join(podmanRepo, ".pi", "run", "state.db"));
            markNeedsReview(podmanRepo);
          },
        );
        withPodmanEnv(
          {
            PI_SUBAGENT_CHILD: "1",
            PI_COMS_CONTAINER_NAME: "pi-peer-proj-w1-12345678",
          },
          () => {
            assert.equal(getWorktreeStateDbPath(podmanRepo), parentDbPath);
            assert.equal(readReviewState(podmanRepo).status, "needs_review");
            assert.equal(existsSync(join(podmanRepo, ".pi", "data", "state.db")), false);
          },
        );
      } finally {
        closeStateDbs();
      }
    });

    it("resolves .pi/run/state.db for subagents with PI_PODMAN_PEER=1 alone and skips host legacy imports", () => {
      const podmanFlagRepo = createRepoWithLegacyReviewState("state-db-podman-flag-subagent-", 2);
      try {
        withPodmanEnv({ PI_SUBAGENT_CHILD: "1", PI_PODMAN_PEER: "1" }, () => {
          assert.equal(getWorktreeStateDbPath(podmanFlagRepo), join(podmanFlagRepo, ".pi", "run", "state.db"));
          assert.equal(readReviewState(podmanFlagRepo).status, "none");
          assert.equal(existsSync(join(podmanFlagRepo, ".pi", "data", "state.db")), false);
        });
      } finally {
        closeStateDbs();
      }
    });

    it("resolves .pi/data/state.db for normal host processes", () => {
      const hostRepo = trackTempDir("state-db-host-");
      mkdirSync(join(hostRepo, ".git"), { recursive: true });
      try {
        withPodmanEnv({}, () => {
          assert.equal(getWorktreeStateDbPath(hostRepo), join(hostRepo, ".pi", "data", "state.db"));
          assert.equal(statePath(hostRepo), join(hostRepo, ".pi", "data", "state.db"));
          assert.equal(existsSync(join(hostRepo, ".pi", "run", "state.db")), false);
        });
      } finally {
        closeStateDbs();
      }
    });

    it("resolves .pi/data/state.db for host subagents and migrates legacy review-state files", () => {
      const hostRepo = createRepoWithLegacyReviewState("state-db-host-subagent-", 5);
      try {
        withPodmanEnv({ PI_SUBAGENT_CHILD: "1" }, () => {
          assert.equal(getWorktreeStateDbPath(hostRepo), join(hostRepo, ".pi", "data", "state.db"));
          assert.equal(statePath(hostRepo), join(hostRepo, ".pi", "data", "state.db"));
          const migrated = readReviewState(hostRepo);
          assert.equal(migrated.status, "clean");
          assert.equal(migrated.cycle, 5);
          assert.equal(existsSync(join(hostRepo, ".pi", "run", "state.db")), false);
        });
      } finally {
        closeStateDbs();
      }
    });
  });
});
