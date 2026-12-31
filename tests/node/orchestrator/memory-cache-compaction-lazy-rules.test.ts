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
  createExtensionRuntime,
  ExtensionRunner,
} from "@earendil-works/pi-coding-agent";
import { clearRulesCache, registerRules } from "../../../extensions/orchestrator/rules.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createTrailIntegration } from "../../../extensions/orchestrator/trail.js";
import { createReviewLearning } from "../../../extensions/orchestrator/review-learning.js";
import { activateAfk, registerAfkState, resetAllAfkStates } from "../../../extensions/orchestrator/afk-state.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import {
  addMemoryEntry,
  clearMemoryMutationJournal,
  editMemoryEntry,
  removeMemoryEntry,
} from "../../../extensions/orchestrator/memory-store.js";
import { buildCompactionMemoryContext } from "../../../extensions/orchestrator/situation-report.js";
import { registerMemoryTools } from "../../../extensions/orchestrator/memory-tools.js";
import { entryHash, mutateScores, reinforce } from "../../../extensions/orchestrator/memory-scoring.js";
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
});

describe("#1422 pre-compaction standing memory context", () => {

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
});

describe("#1415 path/tool-scoped lazy rule injection", () => {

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
});

// ═══════════════════════════════════════════════════════════════════════════
// #1964: Large system prompts (>32KB) keep <project_memory> & mid-session
// memory_add / memory_reinforce surface via # Project Memory Updates
// ═══════════════════════════════════════════════════════════════════════════

describe("#1964 large-prompt memory injection and mid-session add/reinforce notices", () => {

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
});
