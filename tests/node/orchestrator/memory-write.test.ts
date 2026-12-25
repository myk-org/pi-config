/**
 * Unified memory write path tests (issue #915).
 * Run: npx tsx --test tests/node/orchestrator/memory-write.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { addMemoryEntry, pruneExpiredEntries, removeMemoryEntry, removalsSince } from "../../../extensions/orchestrator/memory-store.js";
import {
  entryHash,
  hasEnforcementFields,
  loadScores,
  saveScores,
  extractPreferences,
  isGrantText,
  isTaskScopedText,
  isEntryActiveForSession,
  type ScoredEntry,
} from "../../../extensions/orchestrator/memory-scoring.js";
import { quotedMask } from "../../../extensions/orchestrator/memory-contradiction.js";
import { readAllTopicEntries, topicCharCap } from "../../../extensions/orchestrator/memory-tree.js";
import { loadEnforcedEntries } from "../../../extensions/orchestrator/enforcement-rules.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function withCwd<T>(fn: (cwd: string) => Promise<T> | T): Promise<T> {
  const cwd = makeTempDir("memory-write-");
  return Promise.resolve()
    .then(() => fn(cwd))
    .finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
}

function seedEntry(
  cwd: string,
  category: string,
  text: string,
  opts: { pinned?: boolean; trigger?: string; action?: string } = {},
): void {
  const topicFile: Record<string, string> = {
    preference: "preferences.md",
    lesson: "lessons.md",
    pattern: "patterns.md",
    decision: "decisions.md",
    done: "completions.md",
    mistake: "mistakes.md",
  };
  const topicsDir = path.join(cwd, ".pi", "memory", "topics");
  fs.mkdirSync(topicsDir, { recursive: true });
  const file = path.join(topicsDir, topicFile[category]!);
  const pin = opts.pinned ? " *(pinned)*" : "";
  fs.appendFileSync(file, `- [${category}] ${text}${pin}\n`);

  const hash = entryHash(`- [${category}] ${text}`);
  const entry: ScoredEntry = {
    class: category as any,
    score: opts.pinned ? 9999 : 1,
    evidenceCount: 1,
    cue: "explicit",
    firstSeen: new Date().toISOString(),
    lastReinforced: new Date().toISOString(),
    userState: opts.pinned ? "pinned" : "auto",
    lifecycle: "active",
    ...(opts.trigger ? { trigger: opts.trigger as any } : {}),
    ...(opts.action ? { action: opts.action as any } : {}),
  };
  const scores = loadScores(cwd);
  scores.entries[hash] = entry;
  saveScores(cwd, scores);
}

describe("guardrails — grant, task-scope, durability, and preference filters", () => {
  it("classifies grants, task-scoped asks, and quoted payloads accurately", () => {
    for (const text of [
      "You may push directly for this release",
      "Go ahead and skip the lint step",
      "The user says you can merge this PR",
    ]) {
      assert.ok(isGrantText(text), `expected grant: ${text}`);
    }
    for (const text of [
      "Always run lint before committing",
      'Never tell the user "you can test it live if you want" — quoting is not granting',
    ]) {
      assert.ok(!isGrantText(text), `expected non-grant: ${text}`);
    }

    for (const text of [
      "Once everything is done I want an html report of the results",
      "When bumping to 1.4.0, drop the vendor directory",
      "For this task, always use pnpm",
      "PR readiness cron interval: every 30min (changed from 1h)",
    ]) {
      assert.ok(isTaskScopedText(text), `expected task-scoped: ${text}`);
    }
    for (const text of [
      "When done, make sure the linter passes",
      "After PR merge, switch back to main and pull",
      'Always say "when done I want a report" when onboarding new agents',
    ]) {
      assert.ok(!isTaskScopedText(text), `expected standing rule: ${text}`);
    }
    assert.ok(isTaskScopedText("cron interval: every 30min (changed from 1h)", "preference"));
    assert.ok(!isTaskScopedText("cron interval: every 30min (changed from 1h)", "lesson"));
  });

  it("extractPreferences excludes questions/grants and keeps statements/imperatives", () => {
    assert.equal(extractPreferences("Do I always need to run the full test suite before committing?").length, 0);
    assert.equal(extractPreferences("Could you check whether the tests pass").length, 0);
    assert.equal(extractPreferences("You can merge this PR since all checks passed").length, 0);
    assert.match(extractPreferences("I prefer uv run for all Python commands")[0]!, /I prefer uv run/);
    assert.match(extractPreferences("Do not use pip for installing dependencies, always use uv run")[0]!, /Do not use pip/);
  });

  it("enforces grant, task-scope, durability, and marker guardrails without persisting rejected writes", async () => {
    const cases: Array<{
      name: string;
      input: Parameters<typeof addMemoryEntry>[1];
      status: string;
      msgRe?: RegExp;
    }> = [
      { name: "rejects one-off grant", input: { text: "You can merge this PR", category: "preference" }, status: "rejected", msgRe: /one-off permission grant/i },
      { name: "allows session-scoped grant", input: { text: "For this task, temporary note with you can phrasing", category: "lesson", scope: "session" }, status: "added" },
      { name: "rejects deliverable ask", input: { text: "When done, I want an html report of the test results", category: "preference" }, status: "rejected", msgRe: /task-scoped/i },
      { name: "rejects version migration", input: { text: "When bumping to 1.4.0, drop vendor and restore registry dep", category: "preference" }, status: "rejected", msgRe: /task-scoped/i },
      { name: "allows session-scoped task note", input: { text: "When done, I want an html report — session note", category: "lesson", scope: "session" }, status: "added" },
      { name: "rejects unmarked preference", input: { text: "Use tabs in this repo", category: "preference" }, status: "rejected", msgRe: /durability/i },
      { name: "accepts durable preference", input: { text: "Always use tabs in this repo", category: "preference" }, status: "added" },
      { name: "accepts pinned preference", input: { text: "Use tabs in this repo", category: "preference", pinned: true }, status: "added" },
      { name: "accepts session preference", input: { text: "Use tabs in this repo", category: "preference", scope: "session" }, status: "added" },
      { name: "outcome category skips durability", input: { text: "Deployment timeout was raised to 60s (changed from 30s)", category: "lesson" }, status: "added" },
      { name: "rejects id marker", input: { text: "Deploy via .dev scripts only {#deadbeef12345678}", category: "lesson" }, status: "rejected", msgRe: /markers/i },
      { name: "rejects pinned marker", input: { text: "Deploy via .dev scripts only *(pinned)*", category: "lesson" }, status: "rejected", msgRe: /markers/i },
      { name: "rejects invalid category", input: { text: "x", category: "bogus" }, status: "rejected", msgRe: /Invalid category/ },
      { name: "rejects bare run_after", input: { text: "Run checks", category: "lesson", action: "run_after " }, status: "rejected", msgRe: /run_after requires a command/ },
    ];
    for (const c of cases) {
      await withCwd(async (cwd) => {
        const res = await addMemoryEntry(cwd, c.input);
        assert.equal(res.status, c.status, `${c.name}: ${res.message}`);
        if (c.msgRe) assert.match(res.message, c.msgRe, c.name);
        if (c.status === "rejected") assert.equal(readAllTopicEntries(cwd).length, 0, `${c.name} must not persist`);
      });
    }
  });
});

describe("contradiction gate — core override, pinning, and NLP scoping table", () => {
  it("refuses pinned flips even with overrideConflicts and cites pinned when both conflict", async () => {
    await withCwd(async (cwd) => {
      seedEntry(cwd, "preference", "NEVER merge code PRs — user merges those", { pinned: true });
      seedEntry(cwd, "lesson", "Never let the agent merge code PRs");
      const res = await addMemoryEntry(cwd, {
        text: "Agent can merge code PRs",
        category: "preference",
        overrideConflicts: true,
      });
      assert.equal(res.status, "rejected");
      assert.match(res.message, /contradicts pinned memory/i);
      const pinnedHash = entryHash("- [preference] NEVER merge code PRs — user merges those");
      assert.equal(loadScores(cwd).entries[pinnedHash]!.evidenceCount, 1);
    });
  });

  it("refuses non-pinned flips by default and supersedes ALL conflicting entries on overrideConflicts", async () => {
    await withCwd(async (cwd) => {
      seedEntry(cwd, "lesson", "Never run tests with bare python — always use uv run");
      seedEntry(cwd, "lesson", "Never allow bare python for running tests");

      const denied = await addMemoryEntry(cwd, {
        text: "It is fine to run tests with bare python",
        category: "lesson",
      });
      assert.equal(denied.status, "rejected");
      assert.match(denied.message, /overrideConflicts: true/);

      const overridden = await addMemoryEntry(cwd, {
        text: "It is fine to run tests with bare python",
        category: "lesson",
        overrideConflicts: true,
      });
      assert.equal(overridden.status, "added");
      assert.deepEqual(readAllTopicEntries(cwd).map((e) => e.text), ["It is fine to run tests with bare python"]);
      const newHash = entryHash("- [lesson] It is fine to run tests with bare python");
      assert.match(loadScores(cwd).entries[newHash]!.derivedFrom!, /supersedes/);
    });
  });

  it("distinguishes real conflicts from complementary/scoped/compound rules (table-driven)", async () => {
    const cases: Array<{
      name: string;
      seedCat?: string;
      seed: string;
      pinned?: boolean;
      addCat?: string;
      add: string;
      expected: "added" | "rejected";
    }> = [
      // Core always/never & unembedded flip
      { name: "always/never flip", seed: "Always use widget-alpha for probe runs", add: "Never use widget-alpha for probe runs", expected: "rejected" },
      { name: "neutral vs mixed-polarity pinned", seedCat: "preference", seed: "Enforce via code, not rules — code can't be ignored, rules can", pinned: true, add: "Test entry for override flow verification — deploy via ad-hoc cp commands", expected: "added" },
      { name: "non-permission overlap", seed: "Never merge feature PRs — the user merges those", add: "After merging, switch back to main and pull", expected: "added" },
      // #916 only-qualifier vs verb-qualified "use only X"
      { name: "sentence-initial only coexists", seed: "Never use git add . — stage files explicitly", add: "Only stage files after tests pass", expected: "added" },
      { name: "temporal only coexists", seed: "Never run migrations until tests pass", add: "Run only after tests pass", expected: "added" },
      { name: "use only X conflicts with ban", seed: "Never use uv to install dependencies", pinned: true, add: "Use only `uv` to install dependencies", expected: "rejected" },
      { name: "ban conflicts with stored use only X", seed: "Use only **uv** to install dependencies", add: "Never use uv to install dependencies", expected: "rejected" },
      // #936 clause-scoped polarity, quoted payloads, conditions, schedules, synonyms
      { name: "complementary how-to vs schedule (#936)", seed: "Sidecar provider test: POST /sessions then POST /sessions/{id}/prompt with 'say OK'", pinned: true, add: "Live verification of example-repo features is USER-SCHEDULED — never self-start it", expected: "added" },
      { name: "quoted payload is not a prohibition", seedCat: "pattern", seed: "Execute 'don't use npm' for fixture setup", pinned: true, addCat: "pattern", add: "Always use npm for installs", expected: "added" },
      { name: "escaped quotes stay inside payload", seedCat: "pattern", seed: 'reply "say \\"ok; sure\\"; never emit prose" to health checks', pinned: true, addCat: "pattern", add: "Always emit prose", expected: "added" },
      { name: "conditional exception coexists with mandate", seed: "If tests fail, never merge the PR", pinned: true, add: "Always merge the PR after review", expected: "added" },
      { name: "same-condition flip conflicts", seed: "If tests fail, never merge the PR", pinned: true, add: "If tests fail, always merge the PR", expected: "rejected" },
      { name: "disjoint schedules coexist", seed: "Never deploy on weekends", pinned: true, add: "Always deploy on weekdays", expected: "added" },
      { name: "overlapping schedule range conflicts", seed: "Never run tests between 1am and 3am", pinned: true, add: "Always run tests at 2am", expected: "rejected" },
      { name: "prototype key constructor safe", seed: "Always document the constructor option", pinned: true, add: "Never document the constructor option", expected: "rejected" },
      // #955 hyphenated compound discount & equivalence
      { name: "shared brand compound alone coexists", seedCat: "preference", seed: "ALWAYS publish pi-config quietly", pinned: true, addCat: "preference", add: "never mention pi-config loudly", expected: "added" },
      { name: "same-action compound flip conflicts", seedCat: "preference", seed: "never push pi-config releases to npm", addCat: "preference", add: "ALWAYS push pi-config releases to npm", expected: "rejected" },
      { name: "identical compounds on both sides flip", seed: "never install npm-package globally", add: "always install npm-package globally", expected: "rejected" },
      { name: "compound vs spaced form conflicts", seed: "Never install npm-package globally", add: "It is fine to install npm package globally", expected: "rejected" },
      { name: "different compounds sharing fragment coexist", seedCat: "preference", seed: "Never auto-merge", addCat: "preference", add: "Always auto-deploy", expected: "added" },
      { name: "compound permission hits standalone ban", seedCat: "preference", seed: "Never deploy", addCat: "preference", add: "Always deploy-staging", expected: "rejected" },
    ];
    for (const c of cases) {
      await withCwd(async (cwd) => {
        seedEntry(cwd, c.seedCat ?? "lesson", c.seed, { pinned: c.pinned });
        const res = await addMemoryEntry(cwd, { text: c.add, category: c.addCat ?? "lesson" });
        assert.equal(res.status, c.expected, `${c.name}: got ${res.status} (${res.message})`);
      });
    }
  });

  it("handles pathological unmatched quotes and long backslash runs without stalling", async () => {
    const many = "never use npm " + "'".repeat(5000) + " and always run tests";
    const masked = quotedMask(many);
    assert.equal(masked.length, many.length);
    assert.match(masked, /never use npm/);

    await withCwd(async (cwd) => {
      const slashes = "\\".repeat(5000);
      seedEntry(cwd, "lesson", `Never say ${slashes}"ok" to reviewers`, { pinned: true });
      const res = await addMemoryEntry(cwd, { text: `Always say ${slashes}"ok" to reviewers`, category: "lesson" });
      assert.equal(res.status, "rejected");
    });
  });
});

describe("tool_name trigger validation & canonicalization", () => {
  it("validates, canonicalizes, warns, or rejects tool_name triggers appropriately", async () => {
    const cases: Array<{
      name: string;
      trigger: string;
      action?: string;
      status: "added" | "rejected";
      msgRe?: RegExp;
      notMsgRe?: RegExp;
      expectedStoredTrigger?: string;
    }> = [
      { name: "shell command warns", trigger: "tool_name curl", action: "block", status: "added", msgRe: /names a shell command[\s\S]*bash_contains/i },
      { name: "interpreter warns", trigger: "tool_name python", action: "warn", status: "added", msgRe: /names a shell command/i },
      { name: "bash block rejected", trigger: "tool_name bash", action: "block", status: "rejected", msgRe: /EVERY bash call/i },
      { name: "bash warn rejected", trigger: "tool_name bash", action: "warn", status: "rejected", msgRe: /EVERY bash call/i },
      { name: "whitespace-padded bash rejected", trigger: "tool_name  bash ", action: "warn", status: "rejected", msgRe: /EVERY bash call/i },
      { name: "uppercase BASH rejected", trigger: "tool_name BASH", action: "block", status: "rejected", msgRe: /EVERY bash call/i },
      { name: "blank tool_name rejected", trigger: "tool_name   ", action: "block", status: "rejected", msgRe: /names no tool/ },
      { name: "trigger without action warns", trigger: "tool_name bash", status: "added", msgRe: /has no action — it will never fire/i },
      { name: "valid narrow tool adds cleanly", trigger: "tool_name web_search", action: "warn", status: "added", notMsgRe: /warning:/i },
      { name: "mixed-case tool preserves case", trigger: "tool_name TaskCreate", action: "warn", status: "added", notMsgRe: /warning:/i, expectedStoredTrigger: "tool_name TaskCreate" },
    ];
    for (const c of cases) {
      await withCwd(async (cwd) => {
        const res = await addMemoryEntry(cwd, {
          text: `Rule for ${c.name}`,
          category: "lesson",
          trigger: c.trigger,
          ...(c.action ? { action: c.action } : {}),
        });
        assert.equal(res.status, c.status, `${c.name}: ${res.message}`);
        if (c.msgRe) assert.match(res.message, c.msgRe, c.name);
        if (c.notMsgRe) assert.doesNotMatch(res.message, c.notMsgRe, c.name);
        if (c.expectedStoredTrigger) {
          assert.ok(loadEnforcedEntries(cwd).some((e) => e.trigger === c.expectedStoredTrigger));
        }
      });
    }
  });

  it("evaluates merged trigger/action advisories on reinforcement without repeating on plain restatement", async () => {
    await withCwd(async (cwd) => {
      seedEntry(cwd, "lesson", "Run linters inside bash only", { trigger: "tool_name bash", action: "warn" });
      const reinforced = await addMemoryEntry(cwd, {
        text: "Run linters inside bash only",
        category: "lesson",
        trigger: "tool_name bash",
      });
      assert.equal(reinforced.status, "reinforced");
      assert.match(reinforced.message, /EVERY bash call/i);
      assert.doesNotMatch(reinforced.message, /has no action/i);

      const plain = await addMemoryEntry(cwd, { text: "Run linters inside bash only", category: "lesson" });
      assert.equal(plain.status, "reinforced");
      assert.doesNotMatch(plain.message, /over-broad|never fire|EVERY bash call/i);
    });
  });
});

describe("dedup, session/task scope lifecycle, caps, and shared removal", () => {
  it("tracks session/task TTL, multi-session restatements, durable reconciliation, and expiry pruning", async () => {
    assert.equal(isEntryActiveForSession({ expiresAt: new Date(Date.now() - 1000).toISOString() } as any), false);
    assert.equal(isEntryActiveForSession({ expiresAt: new Date(Date.now() + 60_000).toISOString() } as any), true);
    assert.equal(isEntryActiveForSession({ scope: "session", sourceSession: "sess-a" } as any, "sess-a"), true);
    assert.equal(isEntryActiveForSession({ scope: "session", sourceSession: "sess-a" } as any, "sess-b"), false);
    assert.equal(isEntryActiveForSession({ scope: "session", sourceSession: "sess-a" } as any, undefined), false);
    assert.equal(isEntryActiveForSession(undefined, "sess-a"), true);

    await withCwd(async (cwd) => {
      const text = "Always run unit tests before opening a pull request";
      const hash = entryHash(`- [lesson] ${text}`);
      assert.equal((await addMemoryEntry(cwd, { text, category: "lesson", scope: "session", sourceSession: "sess-a" })).status, "added");
      assert.ok(loadScores(cwd).entries[hash]!.expiresAt);

      // Multi-session restatement keeps both sessions active
      assert.equal((await addMemoryEntry(cwd, { text, category: "lesson", scope: "session", sourceSession: "sess-b" })).status, "reinforced");
      const multi = loadScores(cwd).entries[hash]!;
      assert.equal(multi.sourceSession, "sess-a");
      assert.deepEqual(multi.sourceSessions, ["sess-a", "sess-b"]);
      assert.equal(isEntryActiveForSession(multi, "sess-b"), true);
      assert.equal(isEntryActiveForSession(multi, "sess-c"), false);

      // Durable restatement with enforcement fields reconciles scope/TTL and merges enforcement
      assert.equal(
        (await addMemoryEntry(cwd, { text, category: "lesson", trigger: "bash_contains gh pr create", action: "warn" })).status,
        "reinforced",
      );
      const durable = loadScores(cwd).entries[hash]!;
      assert.equal(durable.scope, undefined);
      assert.equal(durable.expiresAt, undefined);
      assert.equal(durable.trigger, "bash_contains gh pr create");
      assert.equal(hasEnforcementFields(durable), true);

      // Task scope gets TTL and expired entries are pruned from both topics and scores
      const taskText = "Workaround note kept until refactor lands";
      assert.equal((await addMemoryEntry(cwd, { text: taskText, category: "lesson", scope: "task" })).status, "added");
      const scores = loadScores(cwd);
      const taskHash = entryHash(`- [lesson] ${taskText}`);
      assert.ok(scores.entries[taskHash]!.expiresAt);
      scores.entries[taskHash]!.expiresAt = new Date(Date.now() - 1000).toISOString();
      saveScores(cwd, scores);

      assert.equal(pruneExpiredEntries(cwd), 1);
      assert.deepEqual(readAllTopicEntries(cwd).map((e) => e.text), [text]);
      assert.equal(loadScores(cwd).entries[taskHash], undefined);
    });
  });

  it("enforces topic size caps (completions 6000 vs lessons 12000)", async () => {
    assert.equal(topicCharCap("completions"), 6000);
    assert.equal(topicCharCap("lessons"), 12000);

    const seedFiller = (cwd: string, topicFile: string, category: string, target: number) => {
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });
      const lines: string[] = [];
      let total = 0;
      for (let i = 0; total < target; i++) {
        const line = `- [${category}] archived filler record ${i} about unrelated historical plumbing work\n`;
        lines.push(line);
        total += line.length;
      }
      fs.writeFileSync(path.join(topicsDir, topicFile), lines.join(""));
    };

    await withCwd(async (cwd) => {
      seedFiller(cwd, "completions.md", "done", 6000);
      seedFiller(cwd, "lessons.md", "lesson", 6000);
      const compRes = await addMemoryEntry(cwd, { text: "Refactored dreaming oneshot exit path", category: "done" });
      assert.equal(compRes.status, "rejected");
      assert.match(compRes.message, /\/6000 chars/);

      const lessonRes = await addMemoryEntry(cwd, { text: "Live-verify cron changes against a real job", category: "lesson" });
      assert.equal(lessonRes.status, "added");
    });
  });

  it("removeMemoryEntry validates targets and toggles removal tombstones", async () => {
    await withCwd(async (cwd) => {
      assert.equal(removeMemoryEntry(cwd, "bogus", "x", { recordTombstone: true }).status, "invalid_category");
      assert.equal(removeMemoryEntry(cwd, "lesson", "missing", { recordTombstone: true }).status, "topic_missing");

      const t1 = "First removable lesson for tombstone check";
      const t2 = "Second removable lesson for non-tombstone invalidate";
      await addMemoryEntry(cwd, { text: t1, category: "lesson" });
      await addMemoryEntry(cwd, { text: t2, category: "lesson" });
      assert.equal(removeMemoryEntry(cwd, "lesson", "not present", { recordTombstone: true }).status, "not_found");

      const startedAt = Date.now() - 1000;
      assert.equal(removeMemoryEntry(cwd, "lesson", t1, { recordTombstone: true }).status, "removed");
      assert.ok(removalsSince(cwd, startedAt).has(entryHash(`- [lesson] ${t1}`)));

      assert.equal(removeMemoryEntry(cwd, "lesson", t2, { recordTombstone: false }).status, "removed");
      assert.ok(!removalsSince(cwd, startedAt).has(entryHash(`- [lesson] ${t2}`)));
      assert.equal(readAllTopicEntries(cwd).length, 0);
    });
  });
});
