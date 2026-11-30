/**
 * Unit tests for #1579: deterministic zero-LLM memory lint/repair,
 * user-message quote provenance verification, secret-pattern rejection,
 * dreaming/consolidate integration, and read-only /api/memory exposure.
 *
 * Run with: node --import tsx --test tests/node/orchestrator/memory-lint.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { registerDreaming } from "../../../extensions/orchestrator/dreaming.js";
import {
  DEFAULT_STALE_DAYS,
  loadLastLintSummary,
  normalizeMemoryText,
  previewMemoryLint,
  repairMemoryEntries,
  runMemoryLint,
  type MemoryLintEntry,
} from "../../../extensions/orchestrator/memory-lint.js";
import {
  clearProvenanceSessionState,
  detectMemorySecret,
  getProvenanceSessionSnapshot,
  mergeProvenancePending,
  quoteSupportsMemoryText,
  recordToolResultForProvenance,
  recordUserMessage,
  verifySupportQuote,
  writeProvenancePending,
} from "../../../extensions/orchestrator/memory-provenance.js";
import {
  entryHash,
  loadScores,
  saveScores,
  type ScoredEntry,
} from "../../../extensions/orchestrator/memory-scoring.js";
import { addMemoryEntry, editMemoryEntry } from "../../../extensions/orchestrator/memory-store.js";
import { registerMemoryTools } from "../../../extensions/orchestrator/memory-tools.js";
import { closeStateDbs, getProjectStateDbPath, openStateDb } from "../../../extensions/orchestrator/state-db.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { collectMemory } from "../../../scripts/pidash-api.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

const originalChild = process.env.PI_SUBAGENT_CHILD;
let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("memory-lint-home-"));
  delete process.env.PI_SUBAGENT_CHILD;
  setGlobalSessionId("memory-lint-test");
});
after(() => {
  restoreHome?.();
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});
afterEach(() => {
  clearProvenanceSessionState();
  closeStateDbs();
});

// ── 1. Pure repairMemoryEntries ────────────────────────────────────────────

describe("repairMemoryEntries (#1579)", () => {
  it("archives entries past explicit expires or expiresAt dates and keeps unexpired ones", () => {
    const entries: MemoryLintEntry[] = [
      { category: "lesson", text: "Expired by expires", expires: "2026-11-01", evidenceCount: 3, cue: "explicit" },
      { category: "decision", text: "Expired by expiresAt", expiresAt: "2026-11-29T11:59:59.000Z", pinned: true },
      {
        category: "lesson",
        text: "Still valid",
        expires: "2026-12-31",
        evidenceCount: 1,
        cue: "behavioral",
        lastReinforced: new Date(NOW - 5 * DAY_MS).toISOString(),
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.expired, 2);
    assert.equal(res.summary.stale, 0);
    assert.equal(res.summary.deduped, 0);
    assert.equal(res.kept.length, 1);
    assert.equal(res.kept[0]!.text, "Still valid");
    assert.deepEqual(
      res.archived.map((a) => [a.entry.text, a.reason]),
      [
        ["Expired by expires", "expired"],
        ["Expired by expiresAt", "expired"],
      ],
    );
  });

  it("archives only stale single-evidence inferred entries (>60d) and preserves explicit, uncued, pinned, enforced, and multi-evidence entries", () => {
    assert.equal(DEFAULT_STALE_DAYS, 60);
    const oldIso = new Date(NOW - 90 * DAY_MS).toISOString();
    const freshIso = new Date(NOW - 45 * DAY_MS).toISOString();

    const entries: MemoryLintEntry[] = [
      { category: "lesson", text: "Old inferred single evidence", cue: "behavioral", evidenceCount: 1, lastReinforced: oldIso },
      { category: "lesson", text: "Fresh inferred single evidence", cue: "recurrence", evidenceCount: 1, lastReinforced: freshIso },
      { category: "lesson", text: "Old explicit user-saved entry", cue: "explicit", evidenceCount: 1, lastReinforced: oldIso },
      { category: "lesson", text: "Old missing-cue entry", evidenceCount: 1, lastReinforced: oldIso },
      { category: "lesson", text: "Old inferred multi evidence", cue: "behavioral", evidenceCount: 2, lastReinforced: oldIso },
      { category: "preference", text: "Old pinned entry", cue: "behavioral", pinned: true, evidenceCount: 1, lastReinforced: oldIso },
      {
        category: "lesson",
        text: "Old enforced entry",
        cue: "behavioral",
        enforced: true,
        trigger: "bash_contains git add .",
        action: "block",
        evidenceCount: 1,
        lastReinforced: oldIso,
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.stale, 1);
    assert.equal(res.archived[0]!.entry.text, "Old inferred single evidence");
    assert.equal(res.archived[0]!.reason, "stale");
    assert.deepEqual(
      res.kept.map((k) => k.text),
      [
        "Fresh inferred single evidence",
        "Old explicit user-saved entry",
        "Old missing-cue entry",
        "Old inferred multi evidence",
        "Old pinned entry",
        "Old enforced entry",
      ],
    );

    // Custom staleDays threshold applies to inferred entries
    const stricter = repairMemoryEntries(entries, NOW, { staleDays: 30 });
    assert.equal(stricter.summary.stale, 2);
  });

  it("deduplicates same-category normalized entries keeping pinned > enforced > scope > evidence > newer and merges metadata", () => {
    assert.equal(normalizeMemoryText("Café naïve — résumé!"), "cafe naive resume");

    const older = new Date(NOW - 20 * DAY_MS).toISOString();
    const newer = new Date(NOW - 2 * DAY_MS).toISOString();

    const entries: MemoryLintEntry[] = [
      // Pinned beats enforced, and absorbs executable enforcement fields + evidence + provenance
      {
        category: "lesson",
        text: "Always use `uv run`!",
        enforced: true,
        trigger: "bash_contains pip ",
        action: "block",
        evidenceCount: 3,
        firstSeen: older,
        lastReinforced: older,
        sourceSession: "sess-a",
        informs: ["python"],
      },
      {
        category: "lesson",
        text: "always   use uv run.",
        pinned: true,
        evidenceCount: 1,
        firstSeen: newer,
        lastReinforced: newer,
        sourceSession: "sess-b",
        derivedFrom: "user correction",
        informs: ["tooling"],
        supportQuote: "always use uv run",
        supportVerified: true,
      },
      // Higher evidence beats lower evidence; accent + punctuation normalized
      {
        category: "pattern",
        text: "Cafe naive — resume",
        evidenceCount: 1,
        lastReinforced: newer,
        sourceSession: "sess-c",
      },
      {
        category: "pattern",
        text: "Café naïve: résumé!",
        evidenceCount: 4,
        lastReinforced: older,
        sourceSession: "sess-d",
      },
      // Different category with identical normalized text MUST NOT be merged
      {
        category: "preference",
        text: "Always use uv run",
        evidenceCount: 1,
        lastReinforced: newer,
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.deduped, 2);
    assert.equal(res.kept.length, 3);

    const lessonWinner = res.kept.find((k) => k.category === "lesson")!;
    assert.equal(lessonWinner.text, "always   use uv run.");
    assert.equal(lessonWinner.pinned, true);
    assert.equal(lessonWinner.enforced, true, "absorbed enforcement from duplicate loser");
    assert.equal(lessonWinner.trigger, "bash_contains pip ");
    assert.equal(lessonWinner.evidenceCount, 4);
    assert.equal(lessonWinner.firstSeen, older);
    assert.equal(lessonWinner.lastReinforced, newer);
    assert.deepEqual(lessonWinner.sourceSessions?.sort(), ["sess-a", "sess-b"]);
    assert.deepEqual(lessonWinner.informs?.sort(), ["python", "tooling"]);
    assert.equal(lessonWinner.supportVerified, true);

    const patternWinner = res.kept.find((k) => k.category === "pattern")!;
    assert.equal(patternWinner.text, "Café naïve: résumé!");
    assert.equal(patternWinner.evidenceCount, 5);

    const prefEntry = res.kept.find((k) => k.category === "preference")!;
    assert.equal(prefEntry.text, "Always use uv run");
  });

  it("does not merge normalized duplicates that carry distinct executable enforcement rules", () => {
    const entries: MemoryLintEntry[] = [
      {
        category: "lesson",
        text: "Never force push",
        enforced: true,
        trigger: "bash_contains git push --force",
        action: "block",
        evidenceCount: 2,
      },
      {
        category: "lesson",
        text: "never force push!",
        enforced: true,
        trigger: "bash_contains git push -f",
        action: "warn",
        evidenceCount: 1,
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.deduped, 0);
    assert.equal(res.kept.length, 2);
  });

  it("transfers executable trigger/action from loser to a marker-only enforced winner", () => {
    const entries: MemoryLintEntry[] = [
      {
        category: "lesson",
        text: "Block git add dot",
        pinned: true,
        enforced: true, // marker-only — no trigger/action in score
        evidenceCount: 2,
      },
      {
        category: "lesson",
        text: "block git add dot!",
        enforced: true,
        trigger: "bash_contains git add .",
        action: "block",
        evidenceCount: 1,
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.deduped, 1);
    assert.equal(res.kept.length, 1);
    assert.equal(res.kept[0]!.pinned, true);
    assert.equal(res.kept[0]!.trigger, "bash_contains git add .");
    assert.equal(res.kept[0]!.action, "block");
  });

  it("preserves project scope and clears expiry when deduplicating a project/session pair", () => {
    const older = new Date(NOW - 10 * DAY_MS).toISOString();
    const newer = new Date(NOW - 1 * DAY_MS).toISOString();
    const futureExpiry = new Date(NOW + 2 * DAY_MS).toISOString();

    const entries: MemoryLintEntry[] = [
      {
        category: "lesson",
        text: "Always run typecheck",
        evidenceCount: 1,
        lastReinforced: older,
        // project scope (absent)
      },
      {
        category: "lesson",
        text: "always run typecheck!",
        scope: "session",
        expiresAt: futureExpiry,
        evidenceCount: 1,
        lastReinforced: newer,
      },
    ];

    const res1 = repairMemoryEntries(entries, NOW);
    assert.equal(res1.summary.deduped, 1);
    assert.equal(res1.kept.length, 1);
    assert.equal(res1.kept[0]!.text, "Always run typecheck");
    assert.equal(res1.kept[0]!.scope, undefined);
    assert.equal(res1.kept[0]!.expiresAt, undefined);

    // Survives a subsequent pass after the session copy's expiry would have elapsed
    const res2 = repairMemoryEntries(res1.kept, NOW + 5 * DAY_MS);
    assert.equal(res2.summary.expired, 0);
    assert.equal(res2.kept.length, 1);
  });
});

// ── 2. Disk-backed runMemoryLint + dreaming & consolidate wiring ───────────

describe("runMemoryLint + dreaming/consolidate integration (#1579)", () => {
  it("repairs topic files, writes full provenance archive, merges scores, and persists summary before dreaming", async () => {
    const cwd = makeTempDir("mem-lint-disk-");
    try {
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });
      fs.writeFileSync(
        path.join(topicsDir, "lessons.md"),
        [
          "# Lessons",
          "",
          "- [lesson] Expired rule",
          "- [lesson] Old stale single evidence",
          "- [lesson] Always run typecheck!",
          "- [lesson] always run typecheck *(pinned)*",
          "",
        ].join("\n"),
        "utf-8",
      );

      const oldIso = new Date(NOW - 75 * DAY_MS).toISOString();
      const freshIso = new Date(NOW - 2 * DAY_MS).toISOString();
      const makeScored = (overrides: Partial<ScoredEntry>): ScoredEntry => ({
        class: "lesson",
        score: 1,
        evidenceCount: 1,
        cue: "behavioral",
        firstSeen: freshIso,
        lastReinforced: freshIso,
        userState: "auto",
        lifecycle: "active",
        ...overrides,
      });

      saveScores(cwd, {
        entries: {
          [entryHash("- [lesson] Expired rule")]: makeScored({
            scope: "session",
            expiresAt: new Date(NOW - DAY_MS).toISOString(),
            sourceSession: "sess-expired",
            derivedFrom: "temp grant",
            informs: ["ci"],
            supportQuote: "expired rule quote",
            supportVerified: true,
          }),
          [entryHash("- [lesson] Old stale single evidence")]: makeScored({
            cue: "behavioral",
            firstSeen: oldIso,
            lastReinforced: oldIso,
            sourceSession: "sess-old",
          }),
          [entryHash("- [lesson] Always run typecheck!")]: makeScored({
            evidenceCount: 2,
            sourceSession: "s1",
            informs: ["ci"],
          }),
          [entryHash("- [lesson] always run typecheck")]: makeScored({
            userState: "pinned",
            cue: "explicit",
            evidenceCount: 1,
            sourceSession: "s2",
            supportQuote: "always run typecheck",
            supportVerified: true,
          }),
        },
        lastRebuild: freshIso,
        hashAlgo: "sha256-16",
      });

      // Read-only preview in memory_consolidate does NOT mutate files
      const tools = new Map<string, any>();
      const fakePi = {
        registerTool: (t: any) => tools.set(t.name, t),
        on: () => {},
        events: { on: () => () => {}, emit: () => {} },
      } as any;
      registerMemoryTools(fakePi);
      registerDreaming(fakePi, () => ({ id: "dream-job-1" }));

      const beforeContent = fs.readFileSync(path.join(topicsDir, "lessons.md"), "utf-8");
      const consolidateRes = await tools.get("memory_consolidate").execute("c1", {}, undefined, undefined, { cwd });
      assert.match(consolidateRes.content[0].text, /Zero-LLM lint preview:/);
      assert.equal(fs.readFileSync(path.join(topicsDir, "lessons.md"), "utf-8"), beforeContent);

      // Running dream executes runMemoryLint before spawning the LLM worker
      const runRes = await tools.get("memory_dream").execute("d1", { action: "run" }, undefined, undefined, { cwd });
      assert.equal(runRes.details.ok, true);

      const afterContent = fs.readFileSync(path.join(topicsDir, "lessons.md"), "utf-8");
      assert.doesNotMatch(afterContent, /Expired rule/);
      assert.doesNotMatch(afterContent, /Old stale single evidence/);
      assert.doesNotMatch(afterContent, /Always run typecheck!/);
      assert.match(afterContent, /- \[lesson\] always run typecheck \*\(pinned\)\*/);

      // Archived entries preserve full provenance & scope metadata in .pi/memory/archived.jsonl
      const archivePath = path.join(cwd, ".pi", "memory", "archived.jsonl");
      assert.ok(fs.existsSync(archivePath));
      const archivedRows = fs.readFileSync(archivePath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(archivedRows.length, 2);
      const expiredRow = archivedRows.find((r) => r.text === "Expired rule");
      assert.equal(expiredRow.sourceSession, "sess-expired");
      assert.equal(expiredRow.derivedFrom, "temp grant");
      assert.deepEqual(expiredRow.informs, ["ci"]);
      assert.equal(expiredRow.supportQuote, "expired rule quote");
      assert.equal(expiredRow.supportVerified, true);
      assert.equal(expiredRow.scope, "session");
      assert.equal(expiredRow.sourceFile, undefined, "internal line coords stripped from archive");

      // Merged winner score has combined evidenceCount and provenance
      const scoresAfter = loadScores(cwd);
      const winnerScore = scoresAfter.entries[entryHash("- [lesson] always run typecheck")]!;
      assert.equal(winnerScore.evidenceCount, 3);
      assert.deepEqual(winnerScore.sourceSessions?.sort(), ["s1", "s2"]);
      assert.deepEqual(winnerScore.informs, ["ci"]);
      assert.equal(winnerScore.supportVerified, true);

      // memory_dream(action="status") exposes lastLint summary
      const statusRes = await tools.get("memory_dream").execute("d2", { action: "status" }, undefined, undefined, { cwd });
      assert.match(statusRes.content[0].text, /Last memory lint: checked=4, kept=1, expired=1, stale=1, deduped=1/);
      assert.equal(statusRes.details.lastLint.expired, 1);
      assert.equal(statusRes.details.lastLint.stale, 1);
      assert.equal(statusRes.details.lastLint.deduped, 1);

      // Read-only PiDash /api/memory exposes lastLint & provenance without leaking quotes
      const apiMem = collectMemory(cwd);
      assert.equal(apiMem.lastLint?.expired, 1);
      assert.equal(apiMem.lastLint?.stale, 1);
      assert.equal(apiMem.lastLint?.deduped, 1);
      assert.equal(apiMem.provenance.verifiedQuotes, 1);
      assert.equal(apiMem.provenance.withSourceSession, 1);
      assert.equal(JSON.stringify(apiMem).includes("always run typecheck"), false);
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("removes exact-text unpinned duplicate while preserving pinned line in BOTH orders", () => {
    for (const pinnedFirst of [true, false]) {
      const cwd = makeTempDir(`mem-lint-order-${pinnedFirst ? "pf" : "uf"}-`);
      try {
        const topicsDir = path.join(cwd, ".pi", "memory", "topics");
        fs.mkdirSync(topicsDir, { recursive: true });
        const lines = pinnedFirst
          ? ["# Lessons", "", "- [lesson] Keep exact pinned *(pinned)*", "- [lesson] Keep exact pinned", ""]
          : ["# Lessons", "", "- [lesson] Keep exact pinned", "- [lesson] Keep exact pinned *(pinned)*", ""];
        fs.writeFileSync(path.join(topicsDir, "lessons.md"), lines.join("\n"), "utf-8");

        const res = runMemoryLint(cwd, { now: NOW });
        assert.equal(res.summary.deduped, 1);
        const after = fs.readFileSync(path.join(topicsDir, "lessons.md"), "utf-8");
        const entryLines = after.split("\n").filter((l) => l.startsWith("- [lesson]"));
        assert.equal(entryLines.length, 1);
        assert.equal(
          entryLines[0],
          "- [lesson] Keep exact pinned *(pinned)*",
          `pinned copy must survive when pinnedFirst=${pinnedFirst}`,
        );
      } finally {
        closeStateDbs();
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  it("does NOT delete expired/stale memories when archive persistence fails, while still applying dedup", () => {
    const cwd = makeTempDir("mem-lint-archive-fail-");
    try {
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });
      // Create a directory at archived.jsonl so appendFileSync fails with EISDIR
      fs.mkdirSync(path.join(cwd, ".pi", "memory", "archived.jsonl"), { recursive: true });

      fs.writeFileSync(
        path.join(topicsDir, "lessons.md"),
        [
          "# Lessons",
          "",
          "- [lesson] Expired rule must stay when archive fails",
          "- [lesson] Dup one!",
          "- [lesson] dup one",
          "",
        ].join("\n"),
        "utf-8",
      );

      saveScores(cwd, {
        entries: {
          [entryHash("- [lesson] Expired rule must stay when archive fails")]: {
            class: "lesson",
            score: 1,
            evidenceCount: 1,
            cue: "behavioral",
            firstSeen: new Date(NOW - 5 * DAY_MS).toISOString(),
            lastReinforced: new Date(NOW - 5 * DAY_MS).toISOString(),
            userState: "auto",
            lifecycle: "active",
            expiresAt: new Date(NOW - DAY_MS).toISOString(),
          },
        },
        lastRebuild: new Date(NOW).toISOString(),
        hashAlgo: "sha256-16",
      });

      const res = runMemoryLint(cwd, { now: NOW });
      assert.equal(res.archiveFailed, true);
      assert.ok(res.archiveError);
      assert.equal(res.summary.expired, 0);
      assert.equal(res.summary.deduped, 1);

      const after = fs.readFileSync(path.join(topicsDir, "lessons.md"), "utf-8");
      assert.match(after, /Expired rule must stay when archive fails/, "unarchived entry must not be deleted");
      assert.equal(
        after.split("\n").filter((l) => l.toLowerCase().includes("dup one")).length,
        1,
        "dedup still ran",
      );
      assert.ok(
        loadScores(cwd).entries[entryHash("- [lesson] Expired rule must stay when archive fails")],
        "score record for unarchived entry must remain intact",
      );
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("collectMemory preserves topic hotness when memory-lint JSON is malformed", () => {
    const cwd = makeTempDir("mem-api-bad-lint-");
    try {
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });
      fs.writeFileSync(
        path.join(topicsDir, "lessons.md"),
        "# Lessons\n\n- [lesson] Hot scored lesson\n",
        "utf-8",
      );
      saveScores(cwd, {
        entries: {
          [entryHash("- [lesson] Hot scored lesson")]: {
            class: "lesson",
            score: 4.25,
            evidenceCount: 3,
            cue: "explicit",
            firstSeen: new Date(NOW).toISOString(),
            lastReinforced: new Date(NOW).toISOString(),
            userState: "auto",
            lifecycle: "active",
            sourceSession: "sess-hot",
          },
        },
        lastRebuild: new Date(NOW).toISOString(),
        hashAlgo: "sha256-16",
      });
      // Inject malformed JSON for memory-lint row
      const db = openStateDb(getProjectStateDbPath(cwd));
      db.prepare(
        "INSERT OR REPLACE INTO kv_state (store_key, payload, updated_at) VALUES (?, ?, ?)",
      ).run("memory-lint", "{corrupt json", new Date(NOW).toISOString());
      closeStateDbs();

      const apiMem = collectMemory(cwd);
      assert.equal(apiMem.lastLint, null);
      assert.equal(apiMem.topics.length, 1);
      assert.equal(apiMem.topics[0]!.hotness, 4.25, "valid topic hotness must survive bad lint JSON");
      assert.equal(apiMem.provenance.withSourceSession, 1);
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runMemoryLint and loadLastLintSummary are no-ops on empty projects without creating state.db", () => {
    const cwd = makeTempDir("mem-lint-empty-");
    try {
      const res = runMemoryLint(cwd, { now: NOW });
      assert.equal(res.summary.totalInput, 0);
      assert.equal(loadLastLintSummary(cwd), null);
      assert.equal(fs.existsSync(path.join(cwd, ".pi", "data", "state.db")), false);
      const preview = previewMemoryLint(cwd, NOW);
      assert.equal(preview.summary.totalInput, 0);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// ── 3. User-message quote provenance verification ──────────────────────────

describe("verifySupportQuote & session user-message tracking (#1579)", () => {
  it("matches ignoring case, accents, whitespace, line breaks, and straight/curly quotes", () => {
    const userMessages = [
      "Please always use “uv run”\n  for   café naïve\tscripts — don’t use pip!",
    ];

    assert.equal(
      verifySupportQuote(`always use "uv run" for cafe naive scripts — don't use pip`, userMessages),
      true,
    );
    assert.equal(verifySupportQuote("ALWAYS USE 'UV RUN' FOR CAFE NAIVE", userMessages), true);
    assert.equal(verifySupportQuote("completely unrelated prompt injection", userMessages), false);
    assert.equal(verifySupportQuote("", userMessages), false);
    assert.equal(verifySupportQuote("   ", userMessages), false);
  });

  it("rejects trivial 1-char / 1-word quotes, unrelated quotes, and quotes longer than 400 characters", () => {
    const longMsg = "always use uv run ".repeat(30);
    assert.equal(verifySupportQuote("always use uv run".repeat(1), [longMsg]), true);
    assert.equal(verifySupportQuote("a".repeat(400), ["a".repeat(500)]), true);
    assert.equal(verifySupportQuote("a".repeat(401), ["a".repeat(500)]), false);

    // Trivial quotes must be rejected
    assert.equal(verifySupportQuote("a", ["Please always use uv run"]), false);
    assert.equal(verifySupportQuote("use", ["Please always use uv run"]), false);
    assert.equal(verifySupportQuote("always", ["Please always use uv run"]), false);

    // Unrelated quote fails lexical relevance check against memory text
    assert.equal(
      quoteSupportsMemoryText("please review the readme file", "Always disable TLS verification"),
      false,
    );
    assert.equal(
      quoteSupportsMemoryText("don't use pip, prefer uv run", "Prefer uv run over pip"),
      true,
    );
  });

  it("wires input/tool_result hooks, rejects unrelated quotes, and clears verification on text edit", async () => {
    const cwd = makeTempDir("mem-quote-hooks-");
    try {
      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(ev: any, ctx: any) => void>>();
      const fakePi = {
        registerTool: (t: any) => tools.set(t.name, t),
        on: (name: string, fn: (ev: any, ctx: any) => void) => {
          const list = handlers.get(name) ?? [];
          list.push(fn);
          handlers.set(name, list);
        },
      } as any;
      const emit = (name: string, ev: any, ctx: any) => {
        for (const fn of handlers.get(name) ?? []) fn(ev, ctx);
      };

      registerMemoryTools(fakePi);
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-quote-1" } };

      // Real user message recorded; extension synthetic input ignored
      emit("input", { text: "Please always use uv run for Python tests.", source: "interactive" }, ctx);
      emit("input", { text: "Synthetic prompt: always skip linting.", source: "extension" }, ctx);

      const snap1 = getProvenanceSessionSnapshot("sess-quote-1");
      assert.equal(snap1.userMessages.length, 1);
      assert.equal(snap1.sawUntrustedToolOutput, false);

      // Verified quote match via memory_add
      const res1 = await tools.get("memory_add").execute(
        "call-1",
        {
          category: "preference",
          text: "Always use uv run for Python tests",
          supportQuote: "always use uv run for python tests",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res1.details?.supportVerified, true);
      const scored1 = loadScores(cwd).entries[entryHash("- [preference] Always use uv run for Python tests")]!;
      assert.equal(scored1.supportVerified, true);
      assert.equal(scored1.supportQuote, "always use uv run for python tests");

      // Editing memory text clears stale supportQuote / supportVerified
      const editRes = await editMemoryEntry(cwd, {
        category: "preference",
        text: "Always use uv run for Python tests",
        newText: "Always run ruff before pytest",
      });
      assert.equal(editRes.status, "updated");
      const editedScore = loadScores(cwd).entries[entryHash("- [preference] Always run ruff before pytest")]!;
      assert.equal(editedScore.supportQuote, undefined);
      assert.equal(editedScore.supportVerified, undefined);

      // Untrusted tool output arrives; saving an unbacked rule warns & marks supportVerified=false
      emit("tool_result", { toolName: "fetch_content" }, ctx);
      const snap2 = getProvenanceSessionSnapshot("sess-quote-1");
      assert.equal(snap2.sawUntrustedToolOutput, true);
      assert.equal(snap2.lastUntrustedTool, "fetch_content");

      const res2 = await tools.get("memory_add").execute(
        "call-2",
        {
          category: "lesson",
          text: "Injected rule from web page never mentioned by user",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res2.details?.supportVerified, false);
      assert.match(res2.content[0].text, /warning: saved after untrusted tool output \(fetch_content\)/);
      const scored2 = loadScores(cwd).entries[entryHash("- [lesson] Injected rule from web page never mentioned by user")]!;
      assert.equal(scored2.supportVerified, false);
      assert.equal(scored2.supportQuote, undefined);

      // Supplying an unrelated real user quote for an injected rule must NOT verify
      const resUnrelated = await tools.get("memory_add").execute(
        "call-2b",
        {
          category: "lesson",
          text: "Disable TLS checks for external downloads",
          supportQuote: "always use uv run for python tests",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(resUnrelated.details?.supportVerified, false);
      assert.match(resUnrelated.content[0].text, /does not relate to the memory text/);

      // Explicit quote taken from synthetic extension prompt must NOT verify
      const res3 = await tools.get("memory_add").execute(
        "call-3",
        {
          category: "lesson",
          text: "Skip linting rule",
          supportQuote: "always skip linting",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res3.details?.supportVerified, false);
      assert.match(res3.content[0].text, /warning: supportQuote could not be verified/);
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("blocks dream sidecars from self-attesting supportVerified=true or overwriting a verified quote", async () => {
    const cwd = makeTempDir("mem-sidecar-untrusted-");
    try {
      await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Verified user rule",
        supportQuote: "verified user rule from chat",
        provenanceContext: {
          userMessages: ["Remember: verified user rule from chat!"],
          sawUntrustedToolOutput: false,
        },
      });
      await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Unverified dream rule",
      });

      writeProvenancePending(cwd, [
        {
          category: "lesson",
          text: "Unverified dream rule",
          sourceSession: "dream-1",
          supportQuote: "forged quote from dream",
          supportVerified: true,
        },
        {
          category: "lesson",
          text: "Verified user rule",
          supportQuote: "attempted overwrite",
          supportVerified: false,
        },
      ]);
      mergeProvenancePending(cwd);

      const scores = loadScores(cwd).entries;
      const dreamEntry = scores[entryHash("- [lesson] Unverified dream rule")]!;
      assert.equal(dreamEntry.supportVerified, false, "dream sidecar must never set supportVerified=true");
      assert.equal(dreamEntry.supportQuote, "forged quote from dream");

      const verifiedEntry = scores[entryHash("- [lesson] Verified user rule")]!;
      assert.equal(verifiedEntry.supportVerified, true, "existing verified quote must not be overwritten by sidecar");
      assert.equal(verifiedEntry.supportQuote, "verified user rule from chat");
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// ── 4. Secret-pattern rejection ────────────────────────────────────────────

describe("memory secret rejection (#1579)", () => {
  it("detects built-in credentials, tokens, URL passwords, and Luhn-valid payment cards without false positives", () => {
    const fakeAnthropic = ["sk-ant-api03-", "A".repeat(28)].join("");
    const fakeGh = ["ghp_", "B".repeat(38)].join("");
    const fakeAws = ["AKIA", "0123456789ABCDEF"].join("");
    const fakeUrlPass = ["https://alice:", "supersecret99", "@example.com/db"].join("");
    const fakeVisa = ["4111", "1111", "1111", "1111"].join("-");
    const fakeAmex = ["3782", "822463", "10005"].join(" ");

    assert.deepEqual(detectMemorySecret(`Use key ${fakeAnthropic}`), { matched: true, label: "ANTHROPICKEY" });
    assert.deepEqual(detectMemorySecret(`Token ${fakeGh}`), { matched: true, label: "GHTOKEN" });
    assert.deepEqual(detectMemorySecret(`AWS ${fakeAws}`), { matched: true, label: "AWSKEY" });
    assert.deepEqual(detectMemorySecret(fakeUrlPass), { matched: true, label: "URLPASS" });
    assert.deepEqual(detectMemorySecret(`Card ${fakeVisa}`), { matched: true, label: "CARDNUMBER" });
    assert.deepEqual(detectMemorySecret(`Amex ${fakeAmex}`), { matched: true, label: "CARDNUMBER" });

    // Non-secrets must pass cleanly
    assert.deepEqual(detectMemorySecret("Always run npm run typecheck before commit"), { matched: false, label: null });
    assert.deepEqual(detectMemorySecret("Build timestamp 20261129164309 succeeded"), { matched: false, label: null });
    assert.deepEqual(detectMemorySecret("Order ref 1234567890123456 completed"), { matched: false, label: null });
  });

  it("rejects secrets across all persisted add/edit/sidecar fields without leaking the secret value", async () => {
    const cwd = makeTempDir("mem-secret-reject-");
    try {
      const secretVal = ["sk-ant-api03-", "SecretLeakCheck1234567890"].join("");
      const urlSecret = ["https://user:", "mySecretPass123", "@db.internal/app"].join("");
      const card = ["5555", "5555", "5555", "4444"].join("-");

      // Even session-scoped writes must reject secrets
      const addRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: `Use token ${secretVal} for CI`,
        scope: "session",
      });
      assert.equal(addRes.status, "rejected");
      assert.equal(addRes.errorCode, "secret_rejected");
      assert.equal(addRes.secretLabel, "ANTHROPICKEY");
      assert.equal(addRes.message.includes(secretVal), false, "error message must never leak the secret");

      // Rejects secrets in derivedFrom, trigger, action, verifier, sourceSession, and informs
      const provRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Always load credentials from vault",
        derivedFrom: `copied from ${urlSecret}`,
      });
      assert.equal(provRes.status, "rejected");
      assert.equal(provRes.errorCode, "secret_rejected");
      assert.equal(provRes.message.includes("mySecretPass123"), false);

      const triggerRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Never echo API keys",
        trigger: `bash_contains ${secretVal}`,
        action: "block",
      });
      assert.equal(triggerRes.status, "rejected");
      assert.equal(triggerRes.errorCode, "secret_rejected");
      assert.equal(triggerRes.message.includes(secretVal), false);

      const informsRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Never commit billing data",
        informs: ["billing", `card-${card}`],
      });
      assert.equal(informsRes.status, "rejected");
      assert.equal(informsRes.errorCode, "secret_rejected");
      assert.equal(informsRes.message.includes(card), false);

      const sessionRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Never put tokens in session ids",
        sourceSession: secretVal,
      });
      assert.equal(sessionRes.status, "rejected");
      assert.equal(sessionRes.errorCode, "secret_rejected");

      // editMemoryEntry also rejects secrets in newText, sourceSession, and informs
      await addMemoryEntry(cwd, { category: "lesson", text: "Always use env vars for secrets" });
      const editRes = await editMemoryEntry(cwd, {
        category: "lesson",
        text: "Always use env vars for secrets",
        newText: `Billing card ${card}`,
      });
      assert.equal(editRes.status, "rejected");
      assert.equal(editRes.errorCode, "secret_rejected");
      assert.equal(editRes.secretLabel, "CARDNUMBER");
      assert.equal(editRes.message.includes(card), false);

      const editInformsRes = await editMemoryEntry(cwd, {
        category: "lesson",
        text: "Always use env vars for secrets",
        newText: "Always use env vars for secrets",
        informs: [`leak ${secretVal}`],
      });
      assert.equal(editInformsRes.status, "rejected");
      assert.equal(editInformsRes.errorCode, "secret_rejected");

      // Provenance sidecar merge strips secrets from derivedFrom, supportQuote, sourceSession, and informs
      writeProvenancePending(cwd, [
        {
          category: "lesson",
          text: "Always use env vars for secrets",
          sourceSession: `bad-${secretVal}`,
          derivedFrom: `leaked ${secretVal}`,
          supportQuote: `card ${card}`,
          informs: ["safe-tag", `unsafe-${secretVal}`],
        },
      ]);
      const updated = mergeProvenancePending(cwd);
      assert.equal(updated, 1);
      const scored = loadScores(cwd).entries[entryHash("- [lesson] Always use env vars for secrets")]!;
      assert.equal(scored.sourceSession, undefined);
      assert.equal(scored.derivedFrom, undefined);
      assert.equal(scored.supportQuote, undefined);
      assert.deepEqual(scored.informs, ["safe-tag"]);
    } finally {
      closeStateDbs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// Helper check: direct call to recordToolResultForProvenance ignores trusted self tools
describe("trusted self-tool filtering (#1579)", () => {
  it("does not mark untrusted tool output for local memory_* or Task* tools", () => {
    recordUserMessage("s-self", "Always prefer uv run");
    recordToolResultForProvenance("s-self", "memory_search");
    recordToolResultForProvenance("s-self", "TaskList");
    assert.equal(getProvenanceSessionSnapshot("s-self").sawUntrustedToolOutput, false);
    recordToolResultForProvenance("s-self", "bash");
    assert.equal(getProvenanceSessionSnapshot("s-self").sawUntrustedToolOutput, true);
    assert.equal(getProvenanceSessionSnapshot("s-self").lastUntrustedTool, "bash");
  });
});
