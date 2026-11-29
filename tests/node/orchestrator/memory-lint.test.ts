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
import { closeStateDbs } from "../../../extensions/orchestrator/state-db.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { collectMemory } from "../../../scripts/pidash-api.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

const originalChild = process.env.PI_SUBAGENT_CHILD;
before(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  setGlobalSessionId("memory-lint-test");
});
after(() => {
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
      { category: "lesson", text: "Expired by expires", expires: "2026-11-01", evidenceCount: 3 },
      { category: "decision", text: "Expired by expiresAt", expiresAt: "2026-11-29T11:59:59.000Z", pinned: true },
      { category: "lesson", text: "Still valid", expires: "2026-12-31", evidenceCount: 1, lastReinforced: new Date(NOW - 5 * DAY_MS).toISOString() },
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

  it("archives stale single-evidence non-pinned non-enforced entries older than 60 days", () => {
    assert.equal(DEFAULT_STALE_DAYS, 60);
    const oldIso = new Date(NOW - 61 * DAY_MS).toISOString();
    const freshIso = new Date(NOW - 59 * DAY_MS).toISOString();

    const entries: MemoryLintEntry[] = [
      { category: "lesson", text: "Old single evidence", evidenceCount: 1, lastReinforced: oldIso },
      { category: "lesson", text: "Fresh single evidence", evidenceCount: 1, lastReinforced: freshIso },
      { category: "lesson", text: "Old multi evidence", evidenceCount: 2, lastReinforced: oldIso },
      { category: "preference", text: "Old pinned entry", pinned: true, evidenceCount: 1, lastReinforced: oldIso },
      {
        category: "lesson",
        text: "Old enforced entry",
        enforced: true,
        trigger: "bash_contains git add .",
        action: "block",
        evidenceCount: 1,
        lastReinforced: oldIso,
      },
    ];

    const res = repairMemoryEntries(entries, NOW);
    assert.equal(res.summary.stale, 1);
    assert.equal(res.archived[0]!.entry.text, "Old single evidence");
    assert.equal(res.archived[0]!.reason, "stale");
    assert.deepEqual(
      res.kept.map((k) => k.text),
      ["Fresh single evidence", "Old multi evidence", "Old pinned entry", "Old enforced entry"],
    );

    // Custom staleDays threshold is honored
    const stricter = repairMemoryEntries(entries, NOW, { staleDays: 30 });
    assert.equal(stricter.summary.stale, 2);
  });

  it("deduplicates same-category normalized entries keeping pinned > enforced > evidence > newer and merges metadata", () => {
    assert.equal(normalizeMemoryText("Café naïve — résumé!"), "cafe naive resume");

    const older = new Date(NOW - 20 * DAY_MS).toISOString();
    const newer = new Date(NOW - 2 * DAY_MS).toISOString();

    const entries: MemoryLintEntry[] = [
      // Pinned beats enforced, and absorbs enforcement fields + evidence + provenance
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
});

// ── 2. Disk-backed runMemoryLint + dreaming & consolidate wiring ───────────

describe("runMemoryLint + dreaming/consolidate integration (#1579)", () => {
  it("repairs topic files, writes archive, merges scores, and persists summary before dreaming", async () => {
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
          [entryHash("- [lesson] Expired rule")]: makeScored({ expiresAt: new Date(NOW - DAY_MS).toISOString() }),
          [entryHash("- [lesson] Old stale single evidence")]: makeScored({ firstSeen: oldIso, lastReinforced: oldIso }),
          [entryHash("- [lesson] Always run typecheck!")]: makeScored({ evidenceCount: 2, sourceSession: "s1", informs: ["ci"] }),
          [entryHash("- [lesson] always run typecheck")]: makeScored({ userState: "pinned", evidenceCount: 1, sourceSession: "s2", supportQuote: "always run typecheck", supportVerified: true }),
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

      // Archived entries are written losslessly to .pi/memory/archived.jsonl
      const archivePath = path.join(cwd, ".pi", "memory", "archived.jsonl");
      assert.ok(fs.existsSync(archivePath));
      const archivedRows = fs.readFileSync(archivePath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(archivedRows.length, 2);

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

  it("rejects quotes longer than 400 characters", () => {
    const longMsg = "a".repeat(500);
    assert.equal(verifySupportQuote("a".repeat(400), [longMsg]), true);
    assert.equal(verifySupportQuote("a".repeat(401), [longMsg]), false);
  });

  it("wires input/tool_result hooks so memory_add attaches verified quotes and warns on unverified saves after untrusted tool output", async () => {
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
});

// ── 4. Secret-pattern rejection ────────────────────────────────────────────

describe("memory secret rejection (#1579)", () => {
  it("detects built-in credentials, tokens, URL passwords, and Luhn-valid payment cards without false positives", () => {
    const fakeAnthropic = ["sk-ant-api03-", "A".repeat(28)].join("");
    const fakeGh = ["ghp_", "B".repeat(38)].join("");
    const fakeAws = ["AKIA", "0123456789ABCDEF"].join("");
    const fakeVisa = ["4111", "1111", "1111", "1111"].join("-");
    const fakeAmex = ["3782", "822463", "10005"].join(" ");

    assert.deepEqual(detectMemorySecret(`Use key ${fakeAnthropic}`), { matched: true, label: "ANTHROPICKEY" });
    assert.deepEqual(detectMemorySecret(`Token ${fakeGh}`), { matched: true, label: "GHTOKEN" });
    assert.deepEqual(detectMemorySecret(`AWS ${fakeAws}`), { matched: true, label: "AWSKEY" });
    assert.deepEqual(detectMemorySecret(`https://alice:supersecret99@example.com/db`), { matched: true, label: "URLPASS" });
    assert.deepEqual(detectMemorySecret(`Card ${fakeVisa}`), { matched: true, label: "CARDNUMBER" });
    assert.deepEqual(detectMemorySecret(`Amex ${fakeAmex}`), { matched: true, label: "CARDNUMBER" });

    // Non-secrets must pass cleanly
    assert.deepEqual(detectMemorySecret("Always run npm run typecheck before commit"), { matched: false, label: null });
    assert.deepEqual(detectMemorySecret("Build timestamp 20261129164309 succeeded"), { matched: false, label: null });
    assert.deepEqual(detectMemorySecret("Order ref 1234567890123456 completed"), { matched: false, label: null });
  });

  it("rejects addMemoryEntry and editMemoryEntry with secrets without leaking the secret value", async () => {
    const cwd = makeTempDir("mem-secret-reject-");
    try {
      const secretVal = ["sk-ant-api03-", "SecretLeakCheck1234567890"].join("");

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
      assert.match(addRes.message, /secret_rejected/);

      // Rejects secret in derivedFrom and supportQuote too
      const provRes = await addMemoryEntry(cwd, {
        category: "lesson",
        text: "Always load credentials from vault",
        derivedFrom: `copied from https://user:mySecretPass123@db.internal/app`,
      });
      assert.equal(provRes.status, "rejected");
      assert.equal(provRes.errorCode, "secret_rejected");
      assert.equal(provRes.message.includes("mySecretPass123"), false);

      // editMemoryEntry also rejects secrets without leaking
      await addMemoryEntry(cwd, { category: "lesson", text: "Always use env vars for secrets" });
      const card = ["5555", "5555", "5555", "4444"].join("-");
      const editRes = await editMemoryEntry(cwd, {
        category: "lesson",
        text: "Always use env vars for secrets",
        newText: `Billing card ${card}`,
      });
      assert.equal(editRes.status, "rejected");
      assert.equal(editRes.errorCode, "secret_rejected");
      assert.equal(editRes.secretLabel, "CARDNUMBER");
      assert.equal(editRes.message.includes(card), false);

      // Provenance sidecar merge strips secrets from derivedFrom/supportQuote
      writeProvenancePending(cwd, [
        {
          category: "lesson",
          text: "Always use env vars for secrets",
          sourceSession: "dream-1",
          derivedFrom: `leaked ${secretVal}`,
          supportQuote: `card ${card}`,
        },
      ]);
      const updated = mergeProvenancePending(cwd);
      assert.equal(updated, 1);
      const scored = loadScores(cwd).entries[entryHash("- [lesson] Always use env vars for secrets")]!;
      assert.equal(scored.sourceSession, "dream-1");
      assert.equal(scored.derivedFrom, undefined);
      assert.equal(scored.supportQuote, undefined);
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
