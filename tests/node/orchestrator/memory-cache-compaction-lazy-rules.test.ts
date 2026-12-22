/**
 * Regression tests for:
 * - #1414: Prompt-cache-safe memory injection, snapshot mutation/cross-process
 *          notices, transient load retry, full-entry read guard on memory_edit.
 * - #1422: Pre-compaction standing memory context (fail-soft, subagent skip,
 *          real Pi compact() delivery) plus post-compaction snapshot refresh.
 * - #1415: Path/tool-scoped lazy rule injection, layer precedence override,
 *          blocked-call recovery, per-session deduplication, compaction reset.
 */
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  compact,
  createExtensionRuntime,
  DEFAULT_COMPACTION_SETTINGS,
  ExtensionRunner,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { clearRulesCache, registerRules } from "../../../extensions/orchestrator/rules.js";
import { resetSessionBridge, setComsActive } from "../../../extensions/shared/session-bridge.js";
import { createTrailIntegration } from "../../../extensions/orchestrator/trail.js";
import { createReviewLearning } from "../../../extensions/orchestrator/review-learning.js";
import { activateAfk, registerAfkState, resetAllAfkStates } from "../../../extensions/orchestrator/afk-state.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import {
  addMemoryEntry,
  clearMemoryMutationJournal,
  editMemoryEntry,
  pruneExpiredEntries,
  removeMemoryEntry,
} from "../../../extensions/orchestrator/memory-store.js";
import { buildCompactionMemoryContext } from "../../../extensions/orchestrator/situation-report.js";
import { registerMemoryTools } from "../../../extensions/orchestrator/memory-tools.js";
import { entryHash, mutateScores, reinforce } from "../../../extensions/orchestrator/memory-scoring.js";
import { invalidateTopicFileCache } from "../../../extensions/orchestrator/memory-tree.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const originalChild = process.env.PI_SUBAGENT_CHILD;
const originalSupervised = process.env.PI_COMS_SUPERVISED_PEER;

before(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_COMS_SUPERVISED_PEER;
});

after(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
  if (originalSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = originalSupervised;
});

afterEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  resetSessionBridge({ all: true });
  clearRulesCache();
  clearSettingsCache();
  clearMemoryMutationJournal();
});

interface CapturedHandler {
  event: string;
  fn: (event: any, ctx: any) => Promise<any>;
}

function makeMockPi(): { pi: any; handlers: CapturedHandler[]; tools: Map<string, any> } {
  const handlers: CapturedHandler[] = [];
  const tools = new Map<string, any>();
  const pi: any = {
    on: (event: string, fn: any) => handlers.push({ event, fn }),
    registerCommand: () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: () => {},
  };
  return { pi, handlers, tools };
}

function getHandler(handlers: CapturedHandler[], event: string): CapturedHandler {
  const h = handlers.find((x) => x.event === event);
  assert.ok(h, `${event} handler registered`);
  return h;
}

function makeBeforeAgentStartEvent(cwd: string, prompt = "inspect the repo") {
  return {
    type: "before_agent_start",
    messageType: "user" as const,
    prompt,
    systemPrompt: "# base system prompt",
    systemPromptOptions: {
      cwd,
      forceSystemPrompt: undefined,
      sections: {} as Record<string, string>,
      selectedTools: [],
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      promptGuidelines: [],
      appendSystemPrompt: "",
      contextFiles: [],
      skills: [],
    },
  };
}

describe("#1414 prompt-cache-safe memory injection", () => {
  it("keeps project_memory byte-identical across query-class shifts plus mid-session writes", async () => {
    const cwd = makeTempDir("mem-cache-prefix-");
    const pkgRulesDir = makeTempDir("mem-cache-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\nAlways be concise.\n");
      await addMemoryEntry(cwd, {
        text: "Always run npm run typecheck before opening a PR",
        category: "preference",
        pinned: true,
      });
      await addMemoryEntry(cwd, {
        text: "Debug failing tests with minimal repros first",
        category: "lesson",
      });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-stable" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Tell me about the architecture");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;
      const rules1 = e1.systemPromptOptions.sections.orchestrator_rules;
      assert.ok(pm1?.includes("Always run npm run typecheck before opening a PR"));

      await addMemoryEntry(cwd, {
        text: "Prefer WAL mode for concurrent SQLite readers",
        category: "pattern",
      });
      reinforce(cwd, "- [lesson] Debug failing tests with minimal repros first");

      const e2 = makeBeforeAgentStartEvent(cwd, "Please review PR #42 for regressions");
      await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.project_memory, pm1);
      assert.equal(e2.systemPromptOptions.sections.orchestrator_rules, rules1);
      assert.equal(e2.systemPromptOptions.sections.contextual_memories, undefined);
      assert.equal(e2.systemPromptOptions.sections.past_sessions, undefined);
      assert.equal(e2.systemPromptOptions.sections.async_agents_status, undefined);

      const e3 = makeBeforeAgentStartEvent(cwd, "Debug this crash stack trace in worker.ts");
      await beforeStart.fn(e3, ctx);
      assert.equal(e3.systemPromptOptions.sections.project_memory, pm1);
      assert.equal(e3.systemPromptOptions.sections.orchestrator_rules, rules1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("delivers a one-time notice outside sections when a pinned snapshot memory changes", async () => {
    const cwd = makeTempDir("mem-cache-notice-");
    const pkgRulesDir = makeTempDir("mem-cache-notice-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const origRule = "Always run unit tests via npx tsx before committing";
      const updatedRule = "Always run full tox plus npm run typecheck before committing";
      await addMemoryEntry(cwd, { text: origRule, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-notice" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;
      assert.ok(pm1?.includes(origRule));

      const editRes = await editMemoryEntry(cwd, {
        category: "preference",
        text: origRule,
        newText: updatedRule,
      });
      assert.equal(editRes.status, "updated");

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.project_memory, pm1);
      assert.equal(res2?.message?.customType, "orchestrator-turn-context");
      assert.equal(res2?.message?.display, false);
      assert.ok(res2?.message?.content.includes("# Project Memory Updates"));
      assert.ok(res2?.message?.content.includes(updatedRule));

      const e3 = makeBeforeAgentStartEvent(cwd, "ok");
      const res3 = await beforeStart.fn(e3, ctx);
      assert.equal(res3, undefined, "invalidation notice delivered only once");

      const remRes = removeMemoryEntry(cwd, "preference", updatedRule, { recordTombstone: true });
      assert.equal(remRes.status, "removed");
      const e4 = makeBeforeAgentStartEvent(cwd, "ok");
      const res4 = await beforeStart.fn(e4, ctx);
      assert.equal(e4.systemPromptOptions.sections.project_memory, pm1);
      assert.ok(res4?.message?.content.includes("[removed]"));
      assert.ok(res4?.message?.content.includes(updatedRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("keeps replacement text of an edited pinned memory eligible for vector recall", async () => {
    const cwd = makeTempDir("mem-cache-edit-recall-");
    const pkgRulesDir = makeTempDir("mem-cache-edit-recall-pkg-");
    try {
      const { isVectorSearchAvailable } = await import("../../../extensions/orchestrator/memory-embeddings.js");
      if (!(await isVectorSearchAvailable())) return;

      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const origRule = "Always build containers with docker buildx";
      const updatedRule = "Always use podman build with rootless storage for containers";
      await addMemoryEntry(cwd, { text: origRule, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-recall" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);

      await editMemoryEntry(cwd, { category: "preference", text: origRule, newText: updatedRule });

      // Turn 2 consumes the one-time notice
      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e2, ctx);

      // Turn 3 queries for the replacement topic: must still surface via contextual vector recall
      const e3 = makeBeforeAgentStartEvent(cwd, "How should I run podman build with rootless storage for containers?");
      const res3 = await beforeStart.fn(e3, ctx);
      assert.ok(
        res3?.message?.content?.includes(updatedRule),
        "edited replacement text must remain recallable since pinned snapshot still shows old text",
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("retries pinning memory snapshot after a transient load failure on turn 1", async () => {
    const cwd = makeTempDir("mem-cache-retry-");
    const pkgRulesDir = makeTempDir("mem-cache-retry-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const ruleText = "Recover cleanly after transient store error";
      const memDir = path.join(cwd, ".pi", "memory");
      fs.mkdirSync(path.join(memDir, "topics"), { recursive: true });
      fs.writeFileSync(
        path.join(memDir, "topics", "lessons.md"),
        `# Lessons\n\n- [lesson] ${ruleText} *(pinned)*\n`,
      );
      // Place a directory at .pi/data/state.db so SQLite open fails transiently on turn 1
      const stateDbPath = path.join(cwd, ".pi", "data", "state.db");
      fs.mkdirSync(stateDbPath, { recursive: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-retry" } };

      // Turn 1 fails to load due to unusable state.db -> empty memory, NOT pinned
      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      assert.equal(e1.systemPromptOptions.sections.project_memory, undefined);

      // Remove obstruction and initialize scores -> Turn 2 loads cleanly and pins memory
      fs.rmSync(stateDbPath, { recursive: true, force: true });
      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e2, ctx);
      assert.ok(e2.systemPromptOptions.sections.project_memory?.includes(ruleText));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("emits a removal notice when pruneExpiredEntries deletes a pinned snapshot entry", async () => {
    const cwd = makeTempDir("mem-cache-expire-");
    const pkgRulesDir = makeTempDir("mem-cache-expire-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const taskRule = "Keep feature flag enabled during rollout";
      const addRes = await addMemoryEntry(cwd, { text: taskRule, category: "lesson", pinned: true });
      assert.equal(addRes.status, "added");

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-expire" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      assert.ok(e1.systemPromptOptions.sections.project_memory?.includes(taskRule));

      // Expire the entry and prune via store maintenance
      const hash = entryHash(`- [lesson] ${taskRule}`);
      mutateScores(cwd, (s) => {
        if (s.entries[hash]) s.entries[hash].expiresAt = new Date(Date.now() - 60_000).toISOString();
      });
      assert.equal(pruneExpiredEntries(cwd), 1);

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.ok(res2?.message?.content.includes("[removed]"));
      assert.ok(res2?.message?.content.includes(taskRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("reconciles snapshot notices when more than 200 mutations overflow the bounded journal", async () => {
    const cwd = makeTempDir("mem-cache-overflow-");
    const pkgRulesDir = makeTempDir("mem-cache-overflow-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const watchedRule = "Always run database migrations in a transaction";
      await addMemoryEntry(cwd, { text: watchedRule, category: "lesson", pinned: true });
      await addMemoryEntry(cwd, { text: "Chatter rule iteration 0", category: "pattern" });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-overflow" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      assert.ok(e1.systemPromptOptions.sections.project_memory?.includes(watchedRule));

      // Remove watchedRule first, then push >200 unrelated edits so watchedRule is evicted from the journal
      removeMemoryEntry(cwd, "lesson", watchedRule, { recordTombstone: true });
      let current = "Chatter rule iteration 0";
      for (let i = 1; i <= 205; i++) {
        const next = `Chatter rule iteration ${i}`;
        const res = await editMemoryEntry(cwd, { category: "pattern", text: current, newText: next });
        assert.equal(res.status, "updated");
        current = next;
      }

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.ok(res2?.message?.content.includes("[removed]"));
      assert.ok(res2?.message?.content.includes(watchedRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("detects cross-process topic file removals without in-process journal events", async () => {
    const cwd = makeTempDir("mem-cache-xproc-");
    const pkgRulesDir = makeTempDir("mem-cache-xproc-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const sharedRule = "Never push force to release branches";
      await addMemoryEntry(cwd, { text: sharedRule, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1414-xproc" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      assert.ok(e1.systemPromptOptions.sections.project_memory?.includes(sharedRule));

      // Simulate another process editing the topic markdown directly (no in-process journal record)
      const topicPath = path.join(cwd, ".pi", "memory", "topics", "preferences.md");
      fs.writeFileSync(topicPath, "# Preferences\n\n");
      invalidateTopicFileCache(topicPath);

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.ok(res2?.message?.content.includes("[removed]"));
      assert.ok(res2?.message?.content.includes(sharedRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("rejects truncated-preview overwrites in memory_edit", async () => {
    const cwd = makeTempDir("mem-edit-trunc-");
    try {
      const fullText = "Always run prek run --all-files plus npm run typecheck before pushing";
      await addMemoryEntry(cwd, { text: fullText, category: "lesson" });

      const { pi, tools } = makeMockPi();
      registerMemoryTools(pi);

      const truncRes = await tools.get("memory_edit").execute(
        "c1",
        {
          op: "update",
          category: "lesson",
          text: fullText,
          newText: "Always run prek run --all-files...",
        },
        undefined,
        undefined,
        { cwd },
      );
      assert.match(truncRes.content[0].text, /truncated preview/i);
      assert.ok(truncRes.content[0].text.includes(fullText));

      const topicContent = fs.readFileSync(path.join(cwd, ".pi", "memory", "topics", "lessons.md"), "utf-8");
      assert.ok(topicContent.includes(fullText));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns matching full unclipped text on clipped lookup misses", async () => {
    const cwd = makeTempDir("mem-edit-lookup-");
    try {
      const fullText = "Always run prek run --all-files plus npm run typecheck before pushing";
      await addMemoryEntry(cwd, { text: fullText, category: "lesson" });

      const { pi, tools } = makeMockPi();
      registerMemoryTools(pi);

      const clippedLookup = await tools.get("memory_edit").execute(
        "c2",
        {
          op: "update",
          category: "lesson",
          text: "Always run prek run --all-files...",
          newText: "Always run full verification gates before pushing",
        },
        undefined,
        undefined,
        { cwd },
      );
      assert.match(clippedLookup.content[0].text, /Memory not found/);
      assert.ok(clippedLookup.content[0].text.includes(fullText));

      const clippedRemove = await tools.get("memory_remove").execute(
        "c3",
        {
          category: "lesson",
          text: "Always run prek run --all-files…",
        },
        undefined,
        undefined,
        { cwd },
      );
      assert.match(clippedRemove.content[0].text, /Memory not found/);
      assert.ok(clippedRemove.content[0].text.includes(fullText));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("#1422 pre-compaction standing memory context", () => {
  it("prioritizes pinned entries over unpinned entries while excluding session-scoped items", async () => {
    const cwd = makeTempDir("mem-compact-ctx-");
    try {
      await addMemoryEntry(cwd, {
        text: "Never commit directly to main branch",
        category: "preference",
        pinned: true,
      });
      await addMemoryEntry(cwd, {
        text: "Use WAL SQLite store for concurrent state writes",
        category: "decision",
      });
      await addMemoryEntry(cwd, {
        text: "Transient note for this session only",
        category: "lesson",
        scope: "session",
      });

      const ctxText = buildCompactionMemoryContext(cwd, 400);
      assert.ok(ctxText.includes("# Standing Project Memory"));
      assert.ok(ctxText.includes("Never commit directly to main branch"));
      assert.ok(ctxText.includes("Use WAL SQLite store for concurrent state writes"));
      assert.ok(!ctxText.includes("Transient note for this session only"));
      assert.ok(ctxText.indexOf("Never commit directly to main branch") < ctxText.indexOf("Use WAL SQLite store"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("disables compaction memory context when memory_token_budget is zero", async () => {
    const cwd = makeTempDir("mem-compact-zero-");
    try {
      await addMemoryEntry(cwd, { text: "Keep commits atomic", category: "preference", pinned: true });
      fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ memory_token_budget: 0 }));
      clearSettingsCache();
      assert.equal(buildCompactionMemoryContext(cwd, 400), "");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("excludes expired task-scoped entries from compaction memory context", async () => {
    const cwd = makeTempDir("mem-compact-expired-");
    try {
      const expiredText = "Temporary migration cutoff rule from last week";
      const activeText = "Always run npm run typecheck before commit";
      await addMemoryEntry(cwd, { text: expiredText, category: "decision", scope: "task" });
      await addMemoryEntry(cwd, { text: activeText, category: "preference", pinned: true });

      const hash = entryHash(`- [decision] ${expiredText}`);
      mutateScores(cwd, (s) => {
        if (s.entries[hash]) s.entries[hash].expiresAt = new Date(Date.now() - 60_000).toISOString();
      });

      const ctxText = buildCompactionMemoryContext(cwd, 400);
      assert.ok(ctxText.includes(activeText));
      assert.ok(!ctxText.includes(expiredText), "expired task-scoped entry must be excluded");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("skips an oversized pinned entry so shorter standing rules still fit", async () => {
    const cwd = makeTempDir("mem-compact-oversized-");
    try {
      const oversizedPinned = "Very long pinned constraint " + "x".repeat(300);
      const shortRule = "Use uv run for Python";
      await addMemoryEntry(cwd, { text: oversizedPinned, category: "preference", pinned: true });
      await addMemoryEntry(cwd, { text: shortRule, category: "lesson" });

      // Budget of 70 tokens = 280 chars: header (~180 chars) leaves ~100 chars,
      // enough for shortRule but not for oversizedPinned.
      const ctxText = buildCompactionMemoryContext(cwd, 70);
      assert.ok(!ctxText.includes(oversizedPinned));
      assert.ok(ctxText.includes(shortRule), "shorter rule must still be included");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("prepends standing memory in session_before_compact idempotently", async () => {
    const cwd = makeTempDir("mem-compact-normal-");
    try {
      await addMemoryEntry(cwd, {
        text: "Always preserve API backwards compatibility",
        category: "decision",
        pinned: true,
      });

      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = getHandler(handlers, "session_before_compact");

      const prep: any = {
        firstKeptEntryId: "e5",
        messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 1000,
      };
      const r1 = await beforeCompact.fn({ type: "session_before_compact", preparation: prep, reason: "manual" }, { cwd });
      assert.equal(r1, undefined);
      assert.equal(prep.messagesToSummarize.length, 2);
      assert.equal(prep.messagesToSummarize[0].customType, "standing-project-memory");
      assert.ok(prep.messagesToSummarize[0].content.includes("Always preserve API backwards compatibility"));

      await beforeCompact.fn({ type: "session_before_compact", preparation: prep, reason: "manual" }, { cwd });
      assert.equal(prep.messagesToSummarize.length, 2);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("targets turnPrefixMessages on split turns when messagesToSummarize is empty", async () => {
    const cwd = makeTempDir("mem-compact-split-");
    try {
      await addMemoryEntry(cwd, {
        text: "Always preserve API backwards compatibility",
        category: "decision",
        pinned: true,
      });

      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = getHandler(handlers, "session_before_compact");

      const prepSplit: any = {
        firstKeptEntryId: "e9",
        messagesToSummarize: [],
        turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "split" }], timestamp: 2 }],
        isSplitTurn: true,
        tokensBefore: 2000,
      };
      await beforeCompact.fn({ type: "session_before_compact", preparation: prepSplit, reason: "threshold" }, { cwd });
      assert.equal(prepSplit.turnPrefixMessages.length, 2);
      assert.equal(prepSplit.turnPrefixMessages[0].customType, "standing-project-memory");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("stays fail-soft when memory store throws during session_before_compact", async () => {
    const lockedCwd = makeTempDir("mem-compact-lock-");
    try {
      const memDir = path.join(lockedCwd, ".pi", "memory");
      fs.mkdirSync(path.join(memDir, "topics"), { recursive: true });
      fs.writeFileSync(path.join(memDir, "topics", "lessons.md"), "# Lessons\n\n- [lesson] Keep calm\n");
      fs.writeFileSync(
        path.join(memDir, "memory-scores.jsonl"),
        JSON.stringify({ entries: { bad: { class: "lesson", score: 1 } }, lastRebuild: new Date().toISOString() }) + "\n",
      );
      fs.writeFileSync(path.join(memDir, "memory-scores.jsonl.wlock"), String(process.ppid));

      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = getHandler(handlers, "session_before_compact");

      const prepLock: any = {
        messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "x" }], timestamp: 3 }],
        turnPrefixMessages: [],
        isSplitTurn: false,
      };
      const rLock = await beforeCompact.fn(
        { type: "session_before_compact", preparation: prepLock, reason: "overflow" },
        { cwd: lockedCwd },
      );
      assert.equal(rLock, undefined);
      assert.equal(prepLock.messagesToSummarize.length, 1);
    } finally {
      fs.rmSync(lockedCwd, { recursive: true, force: true });
    }
  });

  it("skips pre-compaction standing memory injection for subagents", async () => {
    const cwd = makeTempDir("mem-compact-sub-");
    try {
      await addMemoryEntry(cwd, { text: "Keep subagents stateless", category: "preference", pinned: true });
      process.env.PI_SUBAGENT_CHILD = "1";
      const sub = makeMockPi();
      registerRules(sub.pi);
      const subBeforeCompact = getHandler(sub.handlers, "session_before_compact");

      const prepSub: any = {
        messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "sub" }], timestamp: 4 }],
        turnPrefixMessages: [],
        isSplitTurn: false,
      };
      await subBeforeCompact.fn({ type: "session_before_compact", preparation: prepSub, reason: "manual" }, { cwd });
      assert.equal(prepSub.messagesToSummarize.length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("delivers prepended standing memory into Pi compact() summarizer prompt", async () => {
    const cwd = makeTempDir("mem-compact-pi-int-");
    try {
      const standingRule = "Never disable strict TypeScript compilation checks";
      await addMemoryEntry(cwd, { text: standingRule, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = getHandler(handlers, "session_before_compact");

      const preparation: any = {
        firstKeptEntryId: "entry-2",
        messagesToSummarize: [
          { role: "user", content: [{ type: "text", text: "Please refactor the parser" }], timestamp: 100 },
        ],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 1200,
        previousSummary: undefined,
        fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
        settings: DEFAULT_COMPACTION_SETTINGS,
      };

      await beforeCompact.fn({ type: "session_before_compact", preparation, reason: "manual" }, { cwd });

      let capturedPrompt = "";
      const fakeModel: any = {
        id: "mock-model",
        name: "Mock Model",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "http://127.0.0.1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      };
      const mockStreamFn: any = (_model: any, context: any) => {
        for (const m of context.messages ?? []) {
          if (Array.isArray(m.content)) {
            for (const block of m.content) {
              if (block?.type === "text") capturedPrompt += block.text;
            }
          }
        }
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({
            type: "done",
            reason: "stop",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "## Goal\nRefactor parser keeping strict TS checks." }],
              api: "anthropic-messages",
              provider: "anthropic",
              model: "mock-model",
              usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop",
              timestamp: Date.now(),
            },
          });
          stream.end();
        });
        return stream;
      };

      const result = await compact(
        preparation,
        fakeModel,
        "test-key",
        undefined,
        undefined,
        undefined,
        undefined,
        mockStreamFn,
      );
      assert.ok(capturedPrompt.includes("# Standing Project Memory"), "real Pi compact() received standing memory header");
      assert.ok(capturedPrompt.includes(standingRule), "real Pi compact() received standing rule text");
      assert.ok(result.summary.includes("Refactor parser"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refreshes the pinned startup memory snapshot on session_compact", async () => {
    const cwd = makeTempDir("mem-compact-refresh-");
    const pkgRulesDir = makeTempDir("mem-compact-refresh-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core\n");
      const initialEntry = "Always stage explicit paths instead of git add dot";
      const updatedEntry = "Always stage explicit file paths before commit";
      const addedLater = "Never mutate cached system prompt sections mid-session";
      await addMemoryEntry(cwd, { text: initialEntry, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onCompact = getHandler(handlers, "session_compact");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1422-refresh" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;
      assert.ok(pm1?.includes(initialEntry));
      assert.ok(!pm1?.includes(addedLater));

      await editMemoryEntry(cwd, { category: "preference", text: initialEntry, newText: updatedEntry });
      await addMemoryEntry(cwd, { text: addedLater, category: "lesson", pinned: true });

      await onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctx);

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      const pm2 = e2.systemPromptOptions.sections.project_memory;
      assert.ok(pm2?.includes(updatedEntry));
      assert.ok(pm2?.includes(addedLater));
      assert.ok(!pm2?.includes(initialEntry));
      assert.equal(res2, undefined);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });
});

describe("#1415 path/tool-scoped lazy rule injection", () => {
  it("excludes lazy rules from base orchestrator_rules section", async () => {
    const cwd = makeTempDir("lazy-rules-base-");
    const pkgRulesDir = makeTempDir("lazy-rules-base-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-base.md"), "# Always Rule\nBase instructions.\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "20-python.md"),
        '---\nalwaysApply: false\nglobs: ["**/*.py"]\ntools: ["edit", "write"]\n---\n# Python Edit Rule\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-base" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Help me check the repo");
      const res1 = await beforeStart.fn(e1, ctx);
      const base1 = e1.systemPromptOptions.sections.orchestrator_rules;
      assert.ok(base1.includes("# Always Rule"));
      assert.ok(!base1.includes("# Python Edit Rule"));
      assert.equal(res1, undefined);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("injects matching lazy rules once per session on tool_result while preserving structuredContent", async () => {
    const cwd = makeTempDir("lazy-rules-tool-");
    const pkgRulesDir = makeTempDir("lazy-rules-tool-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-base.md"), "# Always Rule\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "20-python.md"),
        '---\nalwaysApply: false\nglobs: ["**/*.py"]\ntools: ["edit", "write"]\n---\n# Python Edit Rule\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const onToolCall = getHandler(handlers, "tool_call");
      const onToolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-tool" } };

      await onToolCall.fn({ type: "tool_call", toolCallId: "tc1", toolName: "read", input: { path: "src/app.py" } }, ctx);
      const tr1 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc1", toolName: "read", input: { path: "src/app.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.equal(tr1, undefined);

      await onToolCall.fn({ type: "tool_call", toolCallId: "tc2", toolName: "edit", input: { path: "src/app.py" } }, ctx);
      const tr2 = await onToolResult.fn(
        {
          type: "tool_result",
          toolCallId: "tc2",
          toolName: "edit",
          input: { path: "src/app.py" },
          content: [{ type: "text", text: "edited" }],
          structuredContent: { ok: true },
        },
        ctx,
      );
      assert.ok(tr2);
      assert.equal(tr2.content.length, 2);
      assert.ok(tr2.content[1].text.includes("# Python Edit Rule"));
      assert.deepEqual(tr2.structuredContent, { ok: true });

      await onToolCall.fn({ type: "tool_call", toolCallId: "tc3", toolName: "edit", input: { path: "src/other.py" } }, ctx);
      const tr3 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc3", toolName: "edit", input: { path: "src/other.py" }, content: [{ type: "text", text: "edited" }] },
        ctx,
      );
      assert.equal(tr3, undefined);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("allows a later matching tool_result to deliver a lazy rule after an earlier tool_call was blocked", async () => {
    const cwd = makeTempDir("lazy-rules-blocked-");
    const pkgRulesDir = makeTempDir("lazy-rules-blocked-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-base.md"), "# Always Rule\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "20-python.md"),
        '---\nalwaysApply: false\nglobs: ["**/*.py"]\ntools: ["edit", "write"]\n---\n# Python Edit Rule\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onToolCall = getHandler(handlers, "tool_call");
      const onToolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-blocked" } };

      // First call matches tool_call, then is blocked (no tool_result fires for tc-blocked)
      await onToolCall.fn({ type: "tool_call", toolCallId: "tc-blocked", toolName: "edit", input: { path: "src/a.py" } }, ctx);

      // Second call in the same turn succeeds -> MUST deliver the rule immediately on its tool_result
      await onToolCall.fn({ type: "tool_call", toolCallId: "tc-ok", toolName: "edit", input: { path: "src/b.py" } }, ctx);
      const trOk = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc-ok", toolName: "edit", input: { path: "src/b.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.ok(trOk?.content[1]?.text.includes("# Python Edit Rule"), "second tool result must deliver pending rule");

      // Next before_agent_start must NOT re-emit the already-delivered rule
      const eNext = makeBeforeAgentStartEvent(cwd, "ok");
      const resNext = await beforeStart.fn(eNext, ctx);
      assert.equal(resNext, undefined);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("injects glob-only lazy rules once on matching prompt paths without mutating base sections", async () => {
    const cwd = makeTempDir("lazy-rules-prompt-");
    const pkgRulesDir = makeTempDir("lazy-rules-prompt-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-base.md"), "# Always Rule\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "30-docker.md"),
        '---\nglobs:\n  - "Dockerfile*"\n---\n# Docker Rule\nPin base image digests.\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-prompt" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Check repo layout");
      await beforeStart.fn(e1, ctx);
      const base1 = e1.systemPromptOptions.sections.orchestrator_rules;

      const e2 = makeBeforeAgentStartEvent(cwd, "Please inspect docker/Dockerfile.prod");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.orchestrator_rules, base1);
      assert.ok(res2?.message?.content.includes("# Docker Rule"));

      const e3 = makeBeforeAgentStartEvent(cwd, "Check Dockerfile again");
      const res3 = await beforeStart.fn(e3, ctx);
      assert.equal(res3, undefined);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("resets lazy rule deduplication on session_compact", async () => {
    const cwd = makeTempDir("lazy-rules-compact-");
    const pkgRulesDir = makeTempDir("lazy-rules-compact-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-base.md"), "# Always Rule\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "20-python.md"),
        '---\nalwaysApply: false\nglobs: ["**/*.py"]\ntools: ["write"]\n---\n# Python Write Rule\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const onToolResult = getHandler(handlers, "tool_result");
      const onCompact = getHandler(handlers, "session_compact");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-compact" } };

      const tr1 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc1", toolName: "write", input: { path: "a.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.ok(tr1?.content[1]?.text.includes("# Python Write Rule"));

      await onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctx);

      const tr2 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc2", toolName: "write", input: { path: "b.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.ok(tr2?.content[1]?.text.includes("# Python Write Rule"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("resets lazy rule deduplication on session_tree rewind", async () => {
    const cwd = makeTempDir("lazy-rules-tree-");
    const pkgRulesDir = makeTempDir("lazy-rules-tree-pkg-");
    try {
      fs.writeFileSync(
        path.join(pkgRulesDir, "10-py.md"),
        '---\nalwaysApply: false\nglobs: ["*.py"]\n---\n# Python Tree Rule\n',
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const onToolResult = getHandler(handlers, "tool_result");
      const onTree = getHandler(handlers, "session_tree");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1874-tree" } };

      const tr1 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc1", toolName: "write", input: { path: "a.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.ok(tr1?.content[1]?.text.includes("# Python Tree Rule"));

      const trDedup = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc2", toolName: "write", input: { path: "b.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.equal(trDedup, undefined);

      await onTree.fn({ type: "session_tree", newLeafId: "leaf-old", oldLeafId: "leaf-new" }, ctx);

      const tr3 = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc3", toolName: "write", input: { path: "c.py" }, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.ok(tr3?.content[1]?.text.includes("# Python Tree Rule"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("preserves project > package override precedence for lazy scoping", async () => {
    const cwd = makeTempDir("lazy-rules-prec-");
    const pkgRulesDir = makeTempDir("lazy-rules-prec-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-keep.md"), "# Keep Base\n");
      fs.writeFileSync(path.join(pkgRulesDir, "20-override.md"), "# Package Always\n");
      fs.writeFileSync(path.join(pkgRulesDir, "30-disable.md"), "# Package To Disable\n");

      const projectRulesDir = path.join(cwd, ".pi", "rules");
      fs.mkdirSync(projectRulesDir, { recursive: true });
      fs.writeFileSync(
        path.join(projectRulesDir, "20-override.md"),
        '---\nalwaysApply: false\ntools: ["bash"]\n---\n# Project Lazy Bash Rule\n',
      );
      fs.writeFileSync(
        path.join(projectRulesDir, "30-disable.md"),
        "---\nenabled: false\n---\n# Disabled By Project\n",
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onToolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1415-prec" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const base = e1.systemPromptOptions.sections.orchestrator_rules;
      assert.ok(base.includes("# Keep Base"));
      assert.ok(!base.includes("# Package Always"));
      assert.ok(!base.includes("# Package To Disable"));

      const tr = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc-bash", toolName: "bash", input: { command: "ls" }, content: [{ type: "text", text: "files" }] },
        ctx,
      );
      assert.ok(tr?.content[1]?.text.includes("# Project Lazy Bash Rule"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });
});

describe("#1684 COMS core/lazy-reference split", () => {
  it("gates rules/56-coms-reference.md on coms_active and lazy-loads on prompt/direct-tool without mutating base rules", async () => {
    const cwd = makeTempDir("coms-lazy-gate-");
    try {
      // Inactive COMS session skips detailed reference
      setComsActive(false, "sess-1684-inactive");
      const { pi: piOff, handlers: hOff } = makeMockPi();
      registerRules(piOff);
      const offStart = getHandler(hOff, "before_agent_start");
      const offCtx = { cwd, sessionManager: { getSessionId: () => "sess-1684-inactive" } };
      assert.equal(await offStart.fn(makeBeforeAgentStartEvent(cwd, "Spawn subagents for peer review"), offCtx), undefined);

      // Active COMS session omits detailed ref from base, lazy-loads once on prompt mention, and keeps base byte-identical
      setComsActive(true, "sess-1684-active");
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1684-active" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Check git status and summarize recent commits");
      assert.equal(await beforeStart.fn(e1, ctx), undefined);
      const base1 = e1.systemPromptOptions.sections.orchestrator_rules;
      assert.ok(base1.includes("# Coms Protocol — Core"));
      assert.ok(!base1.includes("# Coms Protocol — Detailed Reference"));

      const e2 = makeBeforeAgentStartEvent(cwd, "Spawn a peer to handle issue #1684");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.orchestrator_rules, base1);
      assert.ok(res2?.message?.content.includes("# Coms Protocol — Detailed Reference"));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "List all COMS peers again"), ctx), undefined);

      // Direct standalone coms_* tool invocation also attaches the detailed reference
      setComsActive(true, "sess-1684-direct");
      const { pi: piDirect, handlers: hDirect } = makeMockPi();
      registerRules(piDirect);
      const directCtx = { cwd, sessionManager: { getSessionId: () => "sess-1684-direct" } };
      await getHandler(hDirect, "tool_call").fn({ type: "tool_call", toolCallId: "tc-coms-1", toolName: "coms_peers", input: {} }, directCtx);
      const directRes = await getHandler(hDirect, "tool_result").fn(
        { type: "tool_result", toolCallId: "tc-coms-1", toolName: "coms_peers", input: {}, content: [{ type: "text", text: "no peers" }] },
        directCtx,
      );
      assert.ok(directRes?.content[1]?.text.includes("# Coms Protocol — Detailed Reference"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("bubbles nested codemode coms_* lazy rules to parent tool_result while leaving nested result unmutated and deduplicating", async () => {
    const cwd = makeTempDir("coms-lazy-codemode-");
    try {
      setComsActive(true, "sess-1684-codemode");
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const onToolCall = getHandler(handlers, "tool_call");
      const onToolResult = getHandler(handlers, "tool_result");
      const cmCtx = { cwd, sessionManager: { getSessionId: () => "sess-1684-codemode" } };

      await onToolCall.fn(
        { type: "tool_call", toolCallId: "cm-1/1", parentToolCallId: "cm-1", toolName: "coms_peer_spawn", input: { cname: "w1" } },
        cmCtx,
      );
      const nestedRes = await onToolResult.fn(
        {
          type: "tool_result",
          toolCallId: "cm-1/1",
          parentToolCallId: "cm-1",
          toolName: "coms_peer_spawn",
          input: { cname: "w1" },
          content: [{ type: "text", text: '{"ok":true}' }],
        },
        cmCtx,
      );
      assert.equal(nestedRes, undefined, "nested tool_result must remain unmutated for QuickJS callers");

      const outerRes = await onToolResult.fn(
        {
          type: "tool_result",
          toolCallId: "cm-1",
          toolName: "codemode",
          input: { code: "await tools.coms_peer_spawn({ cname: 'w1' })" },
          content: [{ type: "text", text: "Script completed" }],
        },
        cmCtx,
      );
      assert.ok(outerRes?.content[1]?.text.includes("# Coms Protocol — Detailed Reference"));

      await onToolCall.fn(
        { type: "tool_call", toolCallId: "cm-2/1", parentToolCallId: "cm-2", toolName: "coms_send", input: { target: "w1" } },
        cmCtx,
      );
      await onToolResult.fn(
        {
          type: "tool_result",
          toolCallId: "cm-2/1",
          parentToolCallId: "cm-2",
          toolName: "coms_send",
          input: { target: "w1" },
          content: [{ type: "text", text: "sent" }],
        },
        cmCtx,
      );
      const outerRes2 = await onToolResult.fn(
        {
          type: "tool_result",
          toolCallId: "cm-2",
          toolName: "codemode",
          input: { code: "await tools.coms_send({ target: 'w1' })" },
          content: [{ type: "text", text: "Script completed" }],
        },
        cmCtx,
      );
      assert.equal(outerRes2, undefined, "already-delivered lazy rule must not re-inject");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #1874: Newly lazy-loaded package rules stay out of the cached base prompt
// until a matching trigger delivers them via the #1415 scoped-lazy machinery.
// ═══════════════════════════════════════════════════════════════════════════

describe("#1874 newly lazy package rules", () => {
  const lazyPackageRules = [
    { file: "36-memory-reference.md", heading: "# Project Memory — Reference" },
    { file: "45-file-preview.md", heading: "# File Preview" },
    { file: "46-external-security-audit.md", heading: "# External Code Security Audit" },
    { file: "47-cron-manage.md", heading: "# Scheduled Tasks (`cron_manage`)" },
  ];

  for (const { file, heading } of lazyPackageRules) {
    it(`omits rules/${file} from orchestrator_rules on a neutral prompt (0 idle tokens)`, async () => {
      const cwd = makeTempDir("lazy-pkg-neutral-");
      try {
        const { pi, handlers } = makeMockPi();
        registerRules(pi);
        const beforeStart = getHandler(handlers, "before_agent_start");
        const ctx = { cwd, sessionManager: { getSessionId: () => `sess-1874-neutral-${file}` } };

        const e = makeBeforeAgentStartEvent(cwd, "Check git status and summarize recent commits");
        const res = await beforeStart.fn(e, ctx);
        assert.ok(
          !e.systemPromptOptions.sections.orchestrator_rules.includes(heading),
          `rules/${file} must not be in the cached base rules on a neutral prompt`,
        );
        assert.equal(res, undefined, "neutral prompt must inject zero dynamic content");
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  it("lazy-loads rules/36-memory-reference.md on a memory_* tool call without mutating base rules", async () => {
    const cwd = makeTempDir("lazy-pkg-memory-");
    try {
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const onToolCall = getHandler(handlers, "tool_call");
      const onToolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1874-memory-tool" } };

      const input = { text: "Always run typecheck", category: "preference" };
      await onToolCall.fn({ type: "tool_call", toolCallId: "tc-mem-1", toolName: "memory_add", input }, ctx);
      const tr = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc-mem-1", toolName: "memory_add", input, content: [{ type: "text", text: "stored" }] },
        ctx,
      );
      assert.ok(
        tr?.content[1]?.text.includes("# Project Memory — Reference"),
        "memory_add tool result must deliver the memory reference rule",
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("lazy-loads rules/47-cron-manage.md on a cron_manage tool call without mutating base rules", async () => {
    const cwd = makeTempDir("lazy-pkg-cron-");
    try {
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const onToolCall = getHandler(handlers, "tool_call");
      const onToolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1874-cron-tool" } };

      const input = { action: "list" };
      await onToolCall.fn({ type: "tool_call", toolCallId: "tc-cron-1", toolName: "cron_manage", input }, ctx);
      const tr = await onToolResult.fn(
        { type: "tool_result", toolCallId: "tc-cron-1", toolName: "cron_manage", input, content: [{ type: "text", text: "no crons" }] },
        ctx,
      );
      assert.ok(
        tr?.content[1]?.text.includes("# Scheduled Tasks (`cron_manage`)"),
        "cron_manage tool result must deliver the cron rule",
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("lazy-loads rules/45-file-preview.md on an HTML/preview keyword prompt without mutating base rules", async () => {
    const cwd = makeTempDir("lazy-pkg-preview-");
    try {
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1874-preview" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Check git status and summarize recent commits");
      await beforeStart.fn(e1, ctx);
      const base1 = e1.systemPromptOptions.sections.orchestrator_rules;

      const e2 = makeBeforeAgentStartEvent(cwd, "Create an HTML preview page for the new dashboard");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.orchestrator_rules, base1);
      assert.ok(res2?.message?.content.includes("# File Preview"), "preview keyword prompt must deliver the file preview rule");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("lazy-loads rules/46-external-security-audit.md on an external adopt keyword prompt without mutating base rules", async () => {
    const cwd = makeTempDir("lazy-pkg-adopt-");
    try {
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1874-adopt" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "Check git status and summarize recent commits");
      await beforeStart.fn(e1, ctx);
      const base1 = e1.systemPromptOptions.sections.orchestrator_rules;

      const e2 = makeBeforeAgentStartEvent(cwd, "Adopt an external MCP server from pypi");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.orchestrator_rules, base1);
      assert.ok(
        res2?.message?.content.includes("# External Code Security Audit"),
        "external adopt keyword prompt must deliver the security audit rule",
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #1685: Multi-handler before_agent_start composition & prompt-cache stability
// ═══════════════════════════════════════════════════════════════════════════

describe("#1685: Multi-handler before_agent_start composition & prompt-cache stability", () => {
  const silentLogger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    isDebugEnabled: () => false,
  };

  function seedReviewsDb(cwd: string, items: Array<{ path: string; body: string }>): void {
    const dataDir = path.join(cwd, ".pi", "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, "reviews.db"));
    try {
      db.exec(`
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
      `);
      db.prepare("INSERT INTO reviews (pr_number, owner, repo, commit_sha, created_at) VALUES (1, 'myk-org', 'demo', 'abc', '2026-01-01T00:00:00Z')").run();
      const insert = db.prepare(
        "INSERT INTO comments (review_id, source, path, body, status) VALUES (1, 'qodo', ?, ?, 'addressed')",
      );
      for (const item of items) insert.run(item.path, item.body);
    } finally {
      db.close();
    }
  }

  function makeExtensionRunnerHost(cwd: string, sessionId: string) {
    const extHandlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const pi: any = {
      on(event: string, fn: (event: any, ctx: any) => any) {
        const list = extHandlers.get(event) ?? [];
        list.push(fn);
        extHandlers.set(event, list);
      },
      registerTool() {},
      registerPendingNamespace() {},
      registerCommand() {},
      registerMessageRenderer() {},
      sendMessage() {},
      appendEntry() {},
      events: { emit() {}, on() { return () => {}; } },
    };
    const extension: any = {
      path: "orchestrator-multi-handler-test",
      resolvedPath: "orchestrator-multi-handler-test",
      handlers: extHandlers,
      tools: new Map(),
      messageRenderers: new Map(),
      commands: new Map(),
      flags: new Map(),
      shortcuts: new Map(),
    };
    const sessionManager: any = {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getEntries: () => [],
    };
    const runner = new ExtensionRunner(
      [extension],
      createExtensionRuntime(),
      cwd,
      sessionManager,
      {} as any,
    );
    const errors: any[] = [];
    runner.onError((err) => errors.push(err));
    runner.setUIContext(
      {
        setStatus() {},
        setWidget() {},
        notify() {},
        theme: { fg: (_c: string, v: string) => v },
      } as any,
      "tui",
    );
    const startCtx = {
      cwd,
      sessionManager,
      isProjectTrusted: () => true,
      ui: { setStatus() {}, theme: { fg: (_c: string, v: string) => v } },
    };
    return { pi, extHandlers, runner, startCtx, errors };
  }

  const prevAfkFile = process.env.PI_AFK_FILE;

  afterEach(() => {
    resetAllAfkStates();
    if (prevAfkFile === undefined) delete process.env.PI_AFK_FILE;
    else process.env.PI_AFK_FILE = prevAfkFile;
  });

  it("collects messages from rules, trail, review-learning, and afk-state via Pi ExtensionRunner without overwriting", async () => {
    const cwd = makeTempDir("multi-before-start-");
    const pkgRulesDir = makeTempDir("multi-before-start-pkg-");
    process.env.PI_AFK_FILE = path.join(cwd, "afk.json");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      fs.writeFileSync(
        path.join(pkgRulesDir, "50-py-lazy.md"),
        '---\nalwaysApply: false\nglobs: ["**/*.py"]\n---\n# Python Scoped Rule\n',
      );
      fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "src", "api.py"), "x = 1\n");
      seedReviewsDb(cwd, [{ path: "src/api.py", body: "Missing redaction on endpoint" }]);

      const { pi, extHandlers, runner, startCtx, errors } = makeExtensionRunnerHost(cwd, "sess-1685-compose");
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      createTrailIntegration({
        enabled: true,
        worktree: () => cwd,
        executable: async () => true,
        graph: async () => "fresh" as const,
        retrieve: async () => ({ pointers: ["src/auth.ts:12"] }),
        logger: silentLogger,
      }).register(pi);
      createReviewLearning({
        repoInfo: () => ({ owner: "myk-org", repo: "demo" }),
        diffPaths: () => [],
      }).register(pi);
      registerAfkState(pi);

      for (const h of extHandlers.get("session_start") ?? []) {
        await h({ reason: "startup" }, startCtx);
      }
      activateAfk(pi, startCtx, "manual");

      const combined = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "Fix src/api.py authentication" },
        { cwd, sections: {} },
      );

      assert.deepEqual(errors, [], "no before_agent_start handler errors");
      assert.deepEqual(
        combined.messages.map((m) => m.customType),
        [
          "orchestrator-turn-context",
          "trail-turn-context",
          "review-lessons-turn-context",
          "afk-active-reminder",
        ],
        "Pi ExtensionRunner must collect every handler's returned message in order",
      );
      for (const msg of combined.messages) {
        assert.equal(msg.display, false, `${msg.customType} must be non-displayed`);
      }
      assert.equal(combined.systemPromptOptions.sections.trail, undefined);
      assert.equal(combined.systemPromptOptions.sections.review_lessons, undefined);
      assert.ok(combined.systemPromptOptions.sections.orchestrator_rules?.includes("# Core Rule"));
      assert.ok(
        combined.systemPromptOptions.promptGuidelines.some((g) => g.includes("trail_find_code")),
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("keeps systemPromptOptions.sections and promptGuidelines byte-identical across turns with varying trail hits and review-lesson paths", async () => {
    const cwd = makeTempDir("multi-cache-stable-");
    const pkgRulesDir = makeTempDir("multi-cache-stable-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "src", "api.py"), "x = 1\n");
      fs.writeFileSync(path.join(cwd, "src", "worker.py"), "y = 2\n");
      seedReviewsDb(cwd, [
        { path: "src/api.py", body: "Missing redaction on endpoint" },
        { path: "src/worker.py", body: "Retry loop lacks jitter" },
      ]);

      let turn = 0;
      const trailHits = [["src/auth.ts:12"], ["src/billing.ts:44"]];
      const { pi, extHandlers, runner, startCtx, errors } = makeExtensionRunnerHost(cwd, "sess-1685-stable");
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      createTrailIntegration({
        enabled: true,
        worktree: () => cwd,
        executable: async () => true,
        graph: async () => "fresh" as const,
        retrieve: async () => ({ pointers: trailHits[turn++] ?? [] }),
        logger: silentLogger,
      }).register(pi);
      createReviewLearning({
        repoInfo: () => ({ owner: "myk-org", repo: "demo" }),
        diffPaths: () => [],
      }).register(pi);

      for (const h of extHandlers.get("session_start") ?? []) {
        await h({ reason: "startup" }, startCtx);
      }

      const turn1 = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "Fix src/api.py authentication" },
        { cwd, sections: {} },
      );
      const turn2 = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "Fix src/worker.py billing" },
        { cwd, sections: {} },
      );

      assert.deepEqual(errors, [], "no before_agent_start handler errors");

      assert.deepEqual(
        turn2.systemPromptOptions.sections,
        turn1.systemPromptOptions.sections,
        "systemPromptOptions.sections must stay byte-identical across turns",
      );
      assert.deepEqual(
        turn2.systemPromptOptions.promptGuidelines,
        turn1.systemPromptOptions.promptGuidelines,
        "promptGuidelines must stay byte-identical across turns",
      );
      assert.equal(turn1.systemPromptOptions.sections.trail, undefined);
      assert.equal(turn1.systemPromptOptions.sections.review_lessons, undefined);

      const t1Trail = turn1.messages.find((m) => m.customType === "trail-turn-context");
      const t2Trail = turn2.messages.find((m) => m.customType === "trail-turn-context");
      const t1Lessons = turn1.messages.find((m) => m.customType === "review-lessons-turn-context");
      const t2Lessons = turn2.messages.find((m) => m.customType === "review-lessons-turn-context");

      assert.match(String(t1Trail?.content ?? ""), /src\/auth\.ts:12/);
      assert.match(String(t2Trail?.content ?? ""), /src\/billing\.ts:44/);
      assert.match(String(t1Lessons?.content ?? ""), /src\/api\.py \(1×\)/);
      assert.match(String(t2Lessons?.content ?? ""), /src\/worker\.py \(1×\)/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #1964: Large system prompts (>32KB) keep <project_memory> & mid-session
// memory_add / memory_reinforce surface via # Project Memory Updates
// ═══════════════════════════════════════════════════════════════════════════

describe("#1964 large-prompt memory injection and mid-session add/reinforce notices", () => {
  it("injects project_memory even when base systemPrompt exceeds 32KB (50KB prompt)", async () => {
    const cwd = makeTempDir("mem-large-prompt-");
    const pkgRulesDir = makeTempDir("mem-large-prompt-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const pinnedRule = "When you find a bug, fix it immediately";
      await addMemoryEntry(cwd, { text: pinnedRule, category: "lesson", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-large" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      e1.systemPrompt = "x".repeat(50_000);
      await beforeStart.fn(e1, ctx);
      assert.ok(
        e1.systemPromptOptions.sections.project_memory?.includes(pinnedRule),
        "pinned memory must be injected even on >32KB system prompts",
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("emits [added] notice once on the next turn for standing mid-session additions without busting prefix cache", async () => {
    const cwd = makeTempDir("mem-mid-session-add-");
    const pkgRulesDir = makeTempDir("mem-mid-session-add-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const existingRule = "Always run npm run typecheck before pushing";
      const addedRule = "Use explicit file paths when staging git commits";
      await addMemoryEntry(cwd, { text: existingRule, category: "preference", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-add" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;

      const addRes = await addMemoryEntry(cwd, { text: addedRule, category: "lesson" });
      assert.equal(addRes.status, "added");

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.project_memory, pm1);
      assert.equal(res2?.message?.customType, "orchestrator-turn-context");
      assert.ok(res2?.message?.content.includes("# Project Memory Updates"));
      assert.ok(res2?.message?.content.includes("[added]"));
      assert.ok(res2?.message?.content.includes(addedRule));

      const e3 = makeBeforeAgentStartEvent(cwd, "ok");
      assert.equal(await beforeStart.fn(e3, ctx), undefined, "add notice delivered only once");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("skips [added] notices for transient done completions", async () => {
    const cwd = makeTempDir("mem-mid-session-done-");
    const pkgRulesDir = makeTempDir("mem-mid-session-done-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-done" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      await addMemoryEntry(cwd, { text: "Finished migration step 1", category: "done" });

      const res2 = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      assert.equal(res2, undefined, "done completions must not emit # Project Memory Updates");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("emits [reinforced] notice on the next turn after memory_reinforce tool call", async () => {
    const cwd = makeTempDir("mem-mid-session-reinf-tool-");
    const pkgRulesDir = makeTempDir("mem-mid-session-reinf-tool-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const existingRule = "Always run npm run typecheck before pushing";
      await addMemoryEntry(cwd, { text: existingRule, category: "preference", pinned: true });

      const { pi, handlers, tools } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      registerMemoryTools(pi);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-reinf-tool" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;

      const reinforceRes = await tools.get("memory_reinforce").execute(
        "c-reinf-1",
        { category: "preference", entryText: existingRule },
        undefined,
        undefined,
        ctx,
      );
      assert.match(reinforceRes.content[0].text, /Reinforced:/);

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.project_memory, pm1);
      assert.ok(res2?.message?.content.includes("# Project Memory Updates"));
      assert.ok(res2?.message?.content.includes("[reinforced]"));
      assert.ok(res2?.message?.content.includes(existingRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("tracks mid-session-added entries so a subsequent memory_edit emits [updated]", async () => {
    const cwd = makeTempDir("mem-mid-session-add-edit-");
    const pkgRulesDir = makeTempDir("mem-mid-session-add-edit-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const addedRule = "Use explicit file paths when staging git commits";
      const editedRule = "Always stage explicit file paths before git commit";

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-add-edit" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      await addMemoryEntry(cwd, { text: addedRule, category: "lesson" });
      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);

      const editRes = await editMemoryEntry(cwd, {
        category: "lesson",
        text: addedRule,
        newText: editedRule,
      });
      assert.equal(editRes.status, "updated");

      const res3 = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      assert.ok(res3?.message?.content.includes("[updated]"));
      assert.ok(res3?.message?.content.includes(editedRule));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("does not announce forgotten (dropped) or expired entries as active on reinforce", async () => {
    const cwd = makeTempDir("mem-mid-session-inactive-reinf-");
    const pkgRulesDir = makeTempDir("mem-mid-session-inactive-reinf-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const forgottenRule = "Deprecated workaround rule that user forgot";
      const expiredRule = "Temporary release freeze rule from last sprint";
      await addMemoryEntry(cwd, { text: forgottenRule, category: "lesson" });
      await addMemoryEntry(cwd, { text: expiredRule, category: "lesson", scope: "task" });

      mutateScores(cwd, (s) => {
        const f = s.entries[entryHash(`- [lesson] ${forgottenRule}`)];
        if (f) {
          f.userState = "forgotten";
          f.lifecycle = "dropped";
        }
        const e = s.entries[entryHash(`- [lesson] ${expiredRule}`)];
        if (e) {
          e.expiresAt = new Date(Date.now() - 60_000).toISOString();
        }
      });

      const { pi, handlers, tools } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      registerMemoryTools(pi);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-inactive" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);

      await tools.get("memory_reinforce").execute(
        "c-reinf-forgotten",
        { category: "lesson", entryText: forgottenRule },
        undefined,
        undefined,
        ctx,
      );
      await tools.get("memory_reinforce").execute(
        "c-reinf-expired",
        { category: "lesson", entryText: expiredRule },
        undefined,
        undefined,
        ctx,
      );

      const res2 = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      assert.equal(res2, undefined, "dropped or expired entries must not emit active [reinforced] notices");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("caps mid-session add/reinforce notices per turn and summarizes overflow", async () => {
    const cwd = makeTempDir("mem-mid-session-cap-");
    const pkgRulesDir = makeTempDir("mem-mid-session-cap-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-cap" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);

      const distinctRules = [
        "Always run podman rootless healthchecks before deploying containers",
        "Keep PostgreSQL migration scripts idempotent with IF NOT EXISTS",
        "Prefer structured JSON logs over printf debugging in Go services",
        "Pin GitHub Actions to full 40-character commit SHAs for supply chain safety",
        "Validate TLS client certificates at the ingress gateway boundary",
        "Configure SQLite busy_timeout to avoid transient SQLITE_BUSY errors",
        "Use exponential backoff with jitter on upstream HTTP 429 retries",
        "Rotate JWT signing keys via JWKS with overlapping grace windows",
        "Avoid bare wildcard imports in Python utility modules",
        "Keep Kubernetes readiness probes separate from liveness probes",
        "Compress static WebAssembly artifacts with brotli at build time",
        "Enforce strict Content-Security-Policy headers on admin dashboards",
      ];
      for (const text of distinctRules) {
        const res = await addMemoryEntry(cwd, { text, category: "lesson" });
        assert.equal(res.status, "added", `expected distinct entry to be added: ${text}`);
      }

      const res2 = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctx);
      const content = res2?.message?.content ?? "";
      assert.ok(content.includes("# Project Memory Updates"));
      const addedLines = content.split("\n").filter((l: string) => l.startsWith("- [added]"));
      assert.ok(addedLines.length <= 10, `expected <= 10 added notices, got ${addedLines.length}`);
      assert.match(content, /\+\d+ more mid-session memory updates? omitted/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("emits [reinforced] when addMemoryEntry deduplicates an exact existing entry", async () => {
    const cwd = makeTempDir("mem-mid-session-dedup-reinf-");
    const pkgRulesDir = makeTempDir("mem-mid-session-dedup-reinf-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const ruleText = "Always verify Podman entrypoint parity on remote peers";
      await addMemoryEntry(cwd, { text: ruleText, category: "lesson", pinned: true });

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-1964-dedup-reinf" } };

      const e1 = makeBeforeAgentStartEvent(cwd, "ok");
      await beforeStart.fn(e1, ctx);
      const pm1 = e1.systemPromptOptions.sections.project_memory;

      const dupRes = await addMemoryEntry(cwd, { text: ruleText, category: "lesson" });
      assert.equal(dupRes.status, "reinforced");

      const e2 = makeBeforeAgentStartEvent(cwd, "ok");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(e2.systemPromptOptions.sections.project_memory, pm1);
      assert.ok(res2?.message?.content.includes("# Project Memory Updates"));
      assert.ok(res2?.message?.content.includes("[reinforced]"));
      assert.ok(res2?.message?.content.includes(ruleText));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("isolates session-scoped mid-session additions to the owning session", async () => {
    const cwd = makeTempDir("mem-mid-session-iso-");
    const pkgRulesDir = makeTempDir("mem-mid-session-iso-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctxA = { cwd, sessionManager: { getSessionId: () => "sess-1964-A" } };
      const ctxB = { cwd, sessionManager: { getSessionId: () => "sess-1964-B" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctxA);
      await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctxB);

      const addRes = await addMemoryEntry(cwd, {
        text: "Only run targeted podman smoke tests during this investigation",
        category: "lesson",
        scope: "session",
        sourceSession: "sess-1964-A",
      });
      assert.equal(addRes.status, "added");

      const resB = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctxB);
      assert.equal(resB, undefined, "other session must not receive another session's session-scoped memory");

      const resA = await beforeStart.fn(makeBeforeAgentStartEvent(cwd, "ok"), ctxA);
      assert.ok(resA?.message?.content.includes("[added]"));
      assert.ok(resA?.message?.content.includes("Only run targeted podman smoke tests"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });

  it("suppresses mid-session update notices when memory_token_budget is 0", async () => {
    const cwdDisabled = makeTempDir("mem-mid-session-disabled-");
    const pkgRulesDir = makeTempDir("mem-mid-session-disabled-pkg-");
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      fs.mkdirSync(path.join(cwdDisabled, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(cwdDisabled, ".pi", "pi-config-settings.json"),
        JSON.stringify({ memory_token_budget: 0 }),
      );
      clearSettingsCache();

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctxDisabled = { cwd: cwdDisabled, sessionManager: { getSessionId: () => "sess-1964-zero" } };

      await beforeStart.fn(makeBeforeAgentStartEvent(cwdDisabled, "ok"), ctxDisabled);
      await addMemoryEntry(cwdDisabled, { text: "Never ignore typecheck errors", category: "lesson" });
      const resDisabled = await beforeStart.fn(makeBeforeAgentStartEvent(cwdDisabled, "ok"), ctxDisabled);
      assert.equal(resDisabled, undefined, "memory_token_budget === 0 disables mid-session memory updates");
    } finally {
      fs.rmSync(cwdDisabled, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });
});
