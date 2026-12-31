/**
 * Situation report query-class budget / ordering shifts.
 * Run: npx tsx --test tests/node/orchestrator/situation-report-query-class.test.ts
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildSituationReport, estimateMemoryBudget } from "../../../extensions/orchestrator/situation-report.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import {
  entryHash,
  saveScores,
} from "../../../extensions/orchestrator/memory-scoring.js";
import { makeTempDir } from "../helpers/temp-dirs.js";



describe("getMemoryTokenBudget — 0 disables the report (Qodo #15 PR #916)", () => {
  it("honors an explicit 0 budget instead of falling back to the default", async () => {
    const { getMemoryTokenBudget, buildSituationReport } = await import(
      "../../../extensions/orchestrator/situation-report.js"
    );
    const cwd = makeTempDir("situation-budget-");
    try {
      fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".pi", "pi-config-settings.json"),
        JSON.stringify({ memory_token_budget: 0 }),
      );
      assert.equal(getMemoryTokenBudget(cwd), 0);
      // A 0 budget produces no report at all
      assert.equal(buildSituationReport(cwd, 0), "");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("situation report truncation, emittedKeys, and warning guards (#1199, #1204)", () => {
  it("populates emittedKeys only for emitted entries", () => {
    const cwd = makeTempDir("sitrep-emitted-keys-");
    try {
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });
      const p1 = "Always preserve pinned rules across turns";
      const omitted = "Low-priority non-pinned entry that does not fit the tight budget";
      fs.writeFileSync(
        path.join(topicsDir, "preferences.md"),
        `# Preferences\n\n- [preference] ${p1} *(pinned)*\n- [preference] ${omitted}\n`,
      );
      const now = new Date().toISOString();
      saveScores(cwd, {
        entries: {
          [entryHash(`- [preference] ${p1}`)]: {
            class: "preference",
            score: 100,
            evidenceCount: 1,
            cue: "explicit",
            firstSeen: now,
            lastReinforced: now,
            userState: "pinned",
            lifecycle: "active",
          },
          [entryHash(`- [preference] ${omitted}`)]: {
            class: "preference",
            score: 1,
            evidenceCount: 1,
            cue: "explicit",
            firstSeen: now,
            lastReinforced: now,
            userState: "auto",
            lifecycle: "active",
          },
        },
        lastRebuild: now,
      });

      const emittedKeys = new Set<string>();
      buildSituationReport(cwd, 75, { emittedKeys });
      assert.equal(emittedKeys.has(`- [preference] ${p1}`), true);
      assert.equal(emittedKeys.has(`- [preference] ${omitted}`), false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("#1964 estimateMemoryBudget on large system prompts", () => {
  afterEach(() => {
    clearSettingsCache();
  });

  it("returns positive default budget on a 45KB system prompt", () => {
    assert.equal(estimateMemoryBudget(45_000), 1700);
  });
});
