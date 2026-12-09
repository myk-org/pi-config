/**
 * Tests for memory promotion scan + safe apply.
 * Run with: npx tsx --test tests/node/orchestrator/memory-promotion.test.ts
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySafePromotions,
  inferMechanicalEnforcement,
  markTopicEntryEnforced,
  maybePromoteAfterReinforce,
  runPromotionPass,
  scanPromotionCandidates,
  EVIDENCE_ENFORCEMENT,
} from "../../../extensions/orchestrator/memory-promotion.js";
import {
  entryHash,
  getScoresRevision,
  loadScores,
  reinforce,
  saveScores,
  type ScoredEntry,
} from "../../../extensions/orchestrator/memory-scoring.js";
import {
  loadEnforcedEntries,
  matchBashCommand,
} from "../../../extensions/orchestrator/enforcement-rules.js";
import { buildSituationReport } from "../../../extensions/orchestrator/situation-report.js";
import {
  appendPromotions,
  loadPromotions,
  promotionId,
} from "../../../extensions/orchestrator/promotion-queue.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


function seedMemory(
  cwd: string,
  text: string,
  category: "lesson" | "mistake" | "preference" | "pattern" = "lesson",
  evidenceCount: number,
): void {
  const topicsDir = path.join(cwd, ".pi", "memory", "topics");
  fs.mkdirSync(topicsDir, { recursive: true });
  const topic =
    category === "lesson"
      ? "lessons"
      : category === "mistake"
        ? "mistakes"
        : category === "preference"
          ? "preferences"
          : "patterns";
  const topicPath = path.join(topicsDir, `${topic}.md`);
  const header = `# ${topic}\n\n`;
  const prev = fs.existsSync(topicPath) ? fs.readFileSync(topicPath, "utf-8") : header;
  fs.writeFileSync(topicPath, prev.trimEnd() + `\n- [${category}] ${text}\n`, "utf-8");

  const scores = loadScores(cwd);
  const hash = entryHash(`- [${category}] ${text}`);
  const entry: ScoredEntry = {
    class: category,
    score: 2.0,
    evidenceCount,
    cue: "explicit",
    firstSeen: new Date().toISOString(),
    lastReinforced: new Date().toISOString(),
    userState: "auto",
    lifecycle: "active",
  };
  scores.entries[hash] = entry;
  saveScores(cwd, scores);
}

describe("inferMechanicalEnforcement", () => {
  it("extracts bash_contains for never use `git add .`", () => {
    const inf = inferMechanicalEnforcement('Never use `git add .`');
    assert.ok(inf);
    assert.equal(inf!.trigger, "bash_contains git add .");
    assert.equal(inf!.action, "block");
    assert.equal(inf!.confidence, "high");
  });

  it("extracts git add . without backticks", () => {
    const inf = inferMechanicalEnforcement("Never run git add . in this repo");
    assert.ok(inf);
    assert.equal(inf!.trigger, "bash_contains git add .");
  });

  it("extracts ask_user as an ORDERING rule: verifier only, no blanket trigger", () => {
    const inf = inferMechanicalEnforcement("Always ask_user before gh pr merge");
    assert.ok(inf);
    assert.equal(inf!.verifier, "tool_called ask_user before gh pr merge");
    // A trigger here would fire on the command itself, including the compliant
    // "ask_user then run it" case; the ordering check is the enforcement.
    assert.equal(inf!.trigger, undefined, "no unconditional trigger");
    assert.equal(inf!.action, undefined, "no unconditional warn");
  });

  it("returns null for non-mechanical knowledge", () => {
    assert.equal(
      inferMechanicalEnforcement("buildah chown breaks cache mounts"),
      null,
    );
  });

  it("treats plain file_modified patterns as high confidence", () => {
    const inf = inferMechanicalEnforcement("warn when modifying Dockerfile");
    assert.ok(inf);
    assert.equal(inf!.trigger, "file_modified Dockerfile");
    assert.equal(inf!.confidence, "high");
  });

  it("rejects glob file_modified patterns as non-inferable", () => {
    assert.equal(
      inferMechanicalEnforcement("warn when modifying src/**/*.py"),
      null,
    );
  });
});

describe("scanPromotionCandidates + applySafePromotions", () => {
  it("auto-applies high-confidence enforcement without writing rules/", () => {
    const cwd = makeTempDir("promo-m-");
    try {
      seedMemory(cwd, 'Never use `git add .`', "lesson", EVIDENCE_ENFORCEMENT);
      seedMemory(
        cwd,
        "Always follow the project release convention",
        "preference",
        5,
      );

      const scanned = scanPromotionCandidates(cwd);
      assert.ok(scanned.some((c) => c.destination === "enforcement"));
      assert.ok(scanned.some((c) => c.destination === "project_rule"));

      const result = applySafePromotions(cwd);
      assert.ok(result.applied >= 1);

      const scores = loadScores(cwd);
      const hash = entryHash("- [lesson] Never use `git add .`");
      assert.equal(scores.entries[hash]?.trigger, "bash_contains git add .");
      assert.equal(scores.entries[hash]?.action, "block");

      const lessons = fs.readFileSync(
        path.join(cwd, ".pi", "memory", "topics", "lessons.md"),
        "utf-8",
      );
      assert.match(lessons, /\*\(enforced\)\*/);

      assert.equal(fs.existsSync(path.join(cwd, "rules")), false);
      assert.equal(fs.existsSync(path.join(cwd, ".pi", "rules")), false);

      const queue = loadPromotions(cwd);
      const enforced = queue.find((c) => c.text.includes("git add"));
      assert.equal(enforced?.status, "applied");
      const rule = queue.find((c) => c.destination === "project_rule");
      assert.equal(rule?.status, "proposed");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("markTopicEntryEnforced is idempotent", () => {
    const cwd = makeTempDir("promo-mark-");
    try {
      seedMemory(cwd, "Never use `npm publish`", "lesson", 1);
      assert.equal(markTopicEntryEnforced(cwd, "lesson", "Never use `npm publish`"), true);
      assert.equal(markTopicEntryEnforced(cwd, "lesson", "Never use `npm publish`"), true);
      const content = fs.readFileSync(
        path.join(cwd, ".pi", "memory", "topics", "lessons.md"),
        "utf-8",
      );
      assert.equal((content.match(/\*\(enforced\)\*/g) || []).length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  function seedMergeFixture(cwd: string): { rejectedText: string; lesson: string } {
    const rejectedText = "Always follow the project release convention";
    const lesson = "Never use `git add .`";
    seedMemory(cwd, lesson, "lesson", EVIDENCE_ENFORCEMENT);
    seedMemory(cwd, rejectedText, "preference", 5);

    appendPromotions(cwd, [
      {
        id: promotionId("project_rule", "preference", rejectedText),
        destination: "project_rule",
        status: "rejected",
        category: "preference",
        text: rejectedText,
        reason: "user rejected",
        createdAt: "2026-07-01T00:00:00.000Z",
      },
      {
        id: promotionId("enforcement", "lesson", lesson),
        destination: "enforcement",
        status: "applied",
        category: "lesson",
        text: lesson,
        reason: "already applied",
        createdAt: "2026-07-01T00:00:00.000Z",
        trigger: "bash_contains git add .",
        action: "block",
      },
    ]);

    const scores = loadScores(cwd);
    const hash = entryHash(`- [lesson] ${lesson}`);
    scores.entries[hash]!.trigger = "bash_contains git add ." as any;
    scores.entries[hash]!.action = "block";
    saveScores(cwd, scores);
    return { rejectedText, lesson };
  }

  it("keeps rejected project_rule status after promotion pass", () => {
    const cwd = makeTempDir("promo-rej-");
    try {
      const { rejectedText } = seedMergeFixture(cwd);
      applySafePromotions(cwd);
      const rejected = loadPromotions(cwd).find(
        (c) => c.text === rejectedText && c.destination === "project_rule",
      );
      assert.equal(rejected?.status, "rejected");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps applied enforcement status after promotion pass", () => {
    const cwd = makeTempDir("promo-app-");
    try {
      seedMergeFixture(cwd);
      applySafePromotions(cwd);
      const applied = loadPromotions(cwd).find(
        (c) => c.text.includes("git add") && c.destination === "enforcement",
      );
      assert.equal(applied?.status, "applied");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not reopen rejected project_rule as proposed", () => {
    const cwd = makeTempDir("promo-noreopen-");
    try {
      const { rejectedText } = seedMergeFixture(cwd);
      applySafePromotions(cwd);
      assert.equal(
        loadPromotions(cwd).filter(
          (c) =>
            c.text === rejectedText &&
            c.destination === "project_rule" &&
            c.status === "proposed",
        ).length,
        0,
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("merges trigger metadata when upgrading proposed to applied", () => {
    const cwd = makeTempDir("promo-meta-");
    try {
      const lesson = "Never use `git add .`";
      seedMemory(cwd, lesson, "lesson", EVIDENCE_ENFORCEMENT);
      appendPromotions(cwd, [
        {
          id: promotionId("enforcement", "lesson", lesson),
          destination: "enforcement",
          status: "proposed",
          category: "lesson",
          text: lesson,
          reason: "needs apply",
          createdAt: "2026-07-01T00:00:00.000Z",
        },
      ]);
      applySafePromotions(cwd);
      const entry = loadPromotions(cwd).find((c) => c.text === lesson);
      assert.equal(entry?.status, "applied");
      assert.equal(entry?.trigger, "bash_contains git add .");
      assert.equal(entry?.action, "block");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("preserves original createdAt when upgrading proposed to applied", () => {
    const cwd = makeTempDir("promo-created-");
    try {
      const lesson = "Never use `git add .`";
      seedMemory(cwd, lesson, "lesson", EVIDENCE_ENFORCEMENT);
      appendPromotions(cwd, [
        {
          id: promotionId("enforcement", "lesson", lesson),
          destination: "enforcement",
          status: "proposed",
          category: "lesson",
          text: lesson,
          reason: "needs apply",
          createdAt: "2026-07-01T00:00:00.000Z",
        },
      ]);
      applySafePromotions(cwd);
      const entry = loadPromotions(cwd).find((c) => c.text === lesson);
      assert.equal(entry?.status, "applied");
      assert.equal(entry?.createdAt, "2026-07-01T00:00:00.000Z");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps existing verifier when upgrade patch omits it", () => {
    const cwd = makeTempDir("promo-verifier-");
    try {
      const lesson = "Never use `git add .`";
      seedMemory(cwd, lesson, "lesson", EVIDENCE_ENFORCEMENT);
      appendPromotions(cwd, [
        {
          id: promotionId("enforcement", "lesson", lesson),
          destination: "enforcement",
          status: "proposed",
          category: "lesson",
          text: lesson,
          reason: "needs apply",
          createdAt: "2026-07-01T00:00:00.000Z",
          verifier: "git status --porcelain",
        },
      ]);
      applySafePromotions(cwd);
      const entry = loadPromotions(cwd).find((c) => c.text === lesson);
      assert.equal(entry?.status, "applied");
      assert.equal(entry?.verifier, "git status --porcelain");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not bump memory-scoring revision when nothing is auto-applied (#1262)", () => {
    const cwd = makeTempDir("promo-noop-");
    try {
      seedMemory(cwd, "Always prefer concise commit messages", "preference", EVIDENCE_ENFORCEMENT);
      // Run one-time hashAlgo migration before measuring promotion writes
      loadScores(cwd);
      const revBefore = getScoresRevision(cwd);

      const res = applySafePromotions(cwd);
      assert.equal(res.applied, 0);
      const revAfter = getScoresRevision(cwd);
      assert.equal(revAfter, revBefore, "no-op promotion pass must not write to memory-scoring store");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("promotes end-to-end via maybePromoteAfterReinforce, runPromotionPass, command matcher, and situation report", () => {
    const cwd = makeTempDir("promo-e2e-");
    try {
      const lesson = "Never use `git add .`";
      const convention = "Always follow the project release convention in this repo";
      const pattern = "Deploy workflow: build -> test -> tag -> push";
      seedMemory(cwd, lesson, "lesson", 1);
      seedMemory(cwd, convention, "preference", 1);
      seedMemory(cwd, pattern, "pattern", 1);

      const lessonLine = `- [lesson] ${lesson}`;
      assert.equal(reinforce(cwd, lessonLine), true);
      assert.equal(reinforce(cwd, lessonLine), true);
      const promoted = maybePromoteAfterReinforce(cwd, lessonLine);
      assert.ok(promoted && promoted.applied >= 1);
      assert.match(fs.readFileSync(path.join(cwd, ".pi", "memory", "topics", "lessons.md"), "utf-8"), /\*\(enforced\)\*/);

      const enforced = loadEnforcedEntries(cwd);
      assert.equal(matchBashCommand(enforced, "git add . && git commit -m x").length, 1);
      assert.equal(matchBashCommand(enforced, "git add src/foo.ts").length, 0);

      for (let i = 0; i < 4; i++) assert.equal(reinforce(cwd, `- [preference] ${convention}`), true);
      for (let i = 0; i < 3; i++) assert.equal(reinforce(cwd, `- [pattern] ${pattern}`), true);
      runPromotionPass(cwd);
      const queue = loadPromotions(cwd);
      assert.equal(queue.find((c) => c.destination === "project_rule")?.status, "proposed");
      assert.equal(queue.find((c) => c.destination === "skill")?.status, "proposed");
      assert.equal(fs.existsSync(path.join(cwd, "rules")), false);
      assert.equal(fs.existsSync(path.join(cwd, ".pi", "rules")), false);

      const report = buildSituationReport(cwd, 1700, { queryClass: "git_release" });
      assert.match(report, /Promotion Candidates/);
      assert.match(report, /Query class: `git_release`/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
