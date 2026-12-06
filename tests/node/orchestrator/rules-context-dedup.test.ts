/**
 * Regression tests for #1683: per-session deduplication of repeated
 * `# Contextually Relevant Memories` and `# Relevant Past Sessions`
 * injections on `before_agent_start`, plus reset on `session_compact`,
 * `session_start`, and `session_tree`, and accurate retrieval telemetry.
 *
 * Run: npx tsx --test tests/node/orchestrator/rules-context-dedup.test.ts
 */
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { clearRulesCache, registerRules } from "../../../extensions/orchestrator/rules.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { clearSessionScanCache, getProjectSessionsDir } from "../../../extensions/orchestrator/session-search.js";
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
  clearRulesCache();
  clearSettingsCache();
  clearSessionScanCache();
});

interface CapturedHandler {
  event: string;
  fn: (event: any, ctx: any) => Promise<any>;
}

function makeMockPi(): { pi: any; handlers: CapturedHandler[] } {
  const handlers: CapturedHandler[] = [];
  const pi: any = {
    on: (event: string, fn: any) => handlers.push({ event, fn }),
    registerCommand: () => {},
    registerTool: () => {},
    sendMessage: () => {},
  };
  return { pi, handlers };
}

function getHandler(handlers: CapturedHandler[], event: string): CapturedHandler {
  const h = handlers.find((x) => x.event === event);
  assert.ok(h, `${event} handler registered`);
  return h;
}

function makeUserBeforeAgentStart(cwd: string, prompt: string, forced?: string) {
  return {
    type: "before_agent_start",
    messageType: "user" as const,
    prompt,
    systemPrompt: forced ?? "# base system prompt",
    systemPromptOptions: {
      cwd,
      forceSystemPrompt: forced,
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

function readTelemetryEvents(cwd: string): Array<Record<string, any>> {
  const filePath = path.join(cwd, ".pi", "data", "memory-telemetry.jsonl");
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writePastSessionJsonl(sessionsDir: string, cwd: string, filePrefix: string, sessionId: string, content: string): void {
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, `${filePrefix}_${sessionId}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: `${filePrefix.slice(0, 10)}T18:00:00.000Z`, cwd }),
      JSON.stringify({
        type: "message",
        timestamp: `${filePrefix.slice(0, 10)}T18:01:00.000Z`,
        message: { role: "user", content },
      }),
    ].join("\n") + "\n",
  );
}

describe("#1683 per-session deduplication of past sessions", () => {
  it("injects matching past sessions once, skips duplicates, and still injects newly matched sessions", async () => {
    const cwd = makeTempDir("rules-dedup-sess-cwd-");
    const pkgRulesDir = makeTempDir("rules-dedup-sess-pkg-");
    const agentDir = makeTempDir("rules-dedup-sess-agent-");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const sessionsDir = getProjectSessionsDir(cwd);
      const pastSidA = "past-alpha-11111111";
      const pastSidB = "past-bravo-22222222";
      writePastSessionJsonl(
        sessionsDir,
        cwd,
        "2026-11-20T18-00-00-000Z",
        pastSidA,
        "Discussed xylophone-cache-tokenization pipeline setup",
      );
      writePastSessionJsonl(
        sessionsDir,
        cwd,
        "2026-11-21T18-00-00-000Z",
        pastSidB,
        "Investigated xylophone-cache-tokenization plus quartz-sharding retries",
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd, sessionManager: { getSessionId: () => "active-sess-dedup-1" } };

      // Turn 1: prompt matches only pastSidA? No, prompt matches quartz-sharding -> only pastSidB
      const r1 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, "Explain quartz-sharding retries"), ctx);
      assert.equal(r1?.message?.customType, "orchestrator-turn-context");
      assert.ok(r1?.message?.content.includes("# Relevant Past Sessions"));
      assert.ok(r1?.message?.content.includes(pastSidB.slice(0, 8)));
      assert.ok(!r1?.message?.content.includes(pastSidA.slice(0, 8)));

      // Turn 2: identical prompt -> duplicate skipped, empty section omitted completely
      const r2 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, "Explain quartz-sharding retries"), ctx);
      assert.equal(r2, undefined, "duplicate past session must be skipped with no empty wrapper");

      // Turn 3: prompt matches both pastSidB (already injected) and pastSidA (new) -> only pastSidA injected
      const r3 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, "Review xylophone-cache-tokenization details"), ctx);
      assert.equal(r3?.message?.customType, "orchestrator-turn-context");
      assert.ok(r3?.message?.content.includes(pastSidA.slice(0, 8)), "newly matched past session is injected");
      assert.ok(!r3?.message?.content.includes(pastSidB.slice(0, 8)), "already-injected past session is skipped");

      // Telemetry records only the actually injected counts (1 on turn 1, 0 on turn 2, 1 on turn 3)
      const sessionInjectEvents = readTelemetryEvents(cwd).filter((e) => e.event === "session-inject");
      assert.equal(sessionInjectEvents.length, 2);
      assert.equal(sessionInjectEvents[0]?.sessionCount, 1);
      assert.equal(sessionInjectEvents[1]?.sessionCount, 1);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("resets past-session dedup state on session_compact, session_start, and session_tree", async () => {
    const cwd = makeTempDir("rules-dedup-reset-cwd-");
    const pkgRulesDir = makeTempDir("rules-dedup-reset-pkg-");
    const agentDir = makeTempDir("rules-dedup-reset-agent-");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const sessionsDir = getProjectSessionsDir(cwd);
      const pastSid = "past-reset-33333333";
      writePastSessionJsonl(
        sessionsDir,
        cwd,
        "2026-11-22T18-00-00-000Z",
        pastSid,
        "Notes about obsidian-compaction-marker recovery steps",
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onCompact = getHandler(handlers, "session_compact");
      const onStart = getHandler(handlers, "session_start");
      const onTree = getHandler(handlers, "session_tree");
      const ctx = { cwd, sessionManager: { getSessionId: () => "active-sess-reset-1" } };
      const prompt = "Check obsidian-compaction-marker recovery";

      // Initial injection + duplicate skip
      const r1 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx);
      assert.ok(r1?.message?.content.includes(pastSid.slice(0, 8)));
      assert.equal(await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx), undefined);

      // session_compact resets dedup state
      await onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      const rAfterCompact = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx);
      assert.ok(rAfterCompact?.message?.content.includes(pastSid.slice(0, 8)), "recall resumes after session_compact");
      assert.equal(await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx), undefined);

      // session_start (including new/resume/fork switches) resets dedup state
      await onStart.fn({ type: "session_start", reason: "resume" }, ctx);
      const rAfterStart = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx);
      assert.ok(rAfterStart?.message?.content.includes(pastSid.slice(0, 8)), "recall resumes after session_start");
      assert.equal(await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx), undefined);

      // session_tree resets dedup state
      await onTree.fn({ type: "session_tree", oldLeafId: "leaf-2", newLeafId: "leaf-1" }, ctx);
      const rAfterTree = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctx);
      assert.ok(rAfterTree?.message?.content.includes(pastSid.slice(0, 8)), "recall resumes after session_tree");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("isolates past-session dedup sets across different session IDs and ignores ephemeral forced-prompt turns", async () => {
    const cwd = makeTempDir("rules-dedup-iso-cwd-");
    const pkgRulesDir = makeTempDir("rules-dedup-iso-pkg-");
    const agentDir = makeTempDir("rules-dedup-iso-agent-");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const sessionsDir = getProjectSessionsDir(cwd);
      const pastSid = "past-iso-44444444";
      writePastSessionJsonl(
        sessionsDir,
        cwd,
        "2026-11-23T18-00-00-000Z",
        pastSid,
        "Details on cobalt-isolation-token routing",
      );

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctxA = { cwd, sessionManager: { getSessionId: () => "session-A" } };
      const ctxB = { cwd, sessionManager: { getSessionId: () => "session-B" } };
      const prompt = "Review cobalt-isolation-token routing";

      // Forced-prompt fallback is ephemeral (not persisted in transcript) so it must not poison dedup
      const forcedRes = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt, "FORCED PROMPT"), ctxA);
      assert.ok(forcedRes?.systemPrompt?.includes(pastSid.slice(0, 8)));

      // First normal turn in session A still injects pastSid into the transcript
      const rA1 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctxA);
      assert.ok(rA1?.message?.content.includes(pastSid.slice(0, 8)));
      // Second normal turn in session A skips duplicate
      assert.equal(await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctxA), undefined);

      // Distinct session B still gets pastSid on its first turn
      const rB1 = await beforeStart.fn(makeUserBeforeAgentStart(cwd, prompt), ctxB);
      assert.ok(rB1?.message?.content.includes(pastSid.slice(0, 8)), "dedup state must not leak across sessions");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("#1683 per-session deduplication of contextual memories", () => {
  it("deduplicates repeated contextual memories across turns, injects newly matched ones, preserves telemetry, and resets on compaction/start/tree", async () => {
    const cwd = makeTempDir("rules-dedup-mem-cwd-");
    const pkgRulesDir = makeTempDir("rules-dedup-mem-pkg-");
    try {
      const { isVectorSearchAvailable, embedEntry } = await import(
        "../../../extensions/orchestrator/memory-embeddings.js"
      );
      if (!(await isVectorSearchAvailable())) return;

      fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
      const topicsDir = path.join(cwd, ".pi", "memory", "topics");
      fs.mkdirSync(topicsDir, { recursive: true });

      const pinnedFillerA = "Always keep commit messages concise and follow conventional commits format";
      const pinnedFillerB = "Never force push to protected release branches without approval";
      const memA = "Configure podman rootless slirp4netns networking for isolated containers";
      const memB = "Enable SQLite WAL journal mode with busy timeout for concurrent readers";

      fs.writeFileSync(
        path.join(topicsDir, "lessons.md"),
        [
          "# Lessons",
          "",
          `- [lesson] ${pinnedFillerA} *(pinned)*`,
          `- [lesson] ${pinnedFillerB} *(pinned)*`,
          `- [lesson] ${memA}`,
          `- [lesson] ${memB}`,
          "",
        ].join("\n"),
      );
      // Tighten memory_token_budget so pinned entries occupy # Project Memory
      // while memA and memB remain eligible for contextual vector recall.
      fs.writeFileSync(
        path.join(cwd, ".pi", "pi-config-settings.json"),
        JSON.stringify({ memory_token_budget: 75 }),
      );

      await embedEntry(cwd, pinnedFillerA, "lesson");
      await embedEntry(cwd, pinnedFillerB, "lesson");
      await embedEntry(cwd, memA, "lesson");
      await embedEntry(cwd, memB, "lesson");

      const { pi, handlers } = makeMockPi();
      registerRules(pi, undefined, { packageRulesDir: pkgRulesDir });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const turnEnd = getHandler(handlers, "turn_end");
      const onCompact = getHandler(handlers, "session_compact");
      const onStart = getHandler(handlers, "session_start");
      const onTree = getHandler(handlers, "session_tree");
      const ctx = { cwd, sessionManager: { getSessionId: () => "sess-mem-dedup-1" } };

      // Turn 1: injects memA
      const e1 = makeUserBeforeAgentStart(cwd, "How should I configure podman rootless slirp4netns networking for isolated containers?");
      const r1 = await beforeStart.fn(e1, ctx);
      assert.ok(!e1.systemPromptOptions.sections.project_memory?.includes(memA), "memA omitted from pinned snapshot");
      assert.ok(!e1.systemPromptOptions.sections.project_memory?.includes(memB), "memB omitted from pinned snapshot");
      assert.equal(r1?.message?.customType, "orchestrator-turn-context");
      assert.ok(r1?.message?.content.includes("# Contextually Relevant Memories"));
      assert.ok(r1?.message?.content.includes(memA));

      // Turn 2: identical prompt -> memA already injected -> skipped completely (no empty section)
      const r2 = await beforeStart.fn(
        makeUserBeforeAgentStart(cwd, "How should I configure podman rootless slirp4netns networking for isolated containers?"),
        ctx,
      );
      assert.equal(r2, undefined, "repeated contextual memory must be skipped with no empty wrapper");

      // turn_end after Turn 2 must NOT attribute Turn 1's memory as unused/used for Turn 2
      await turnEnd.fn(
        {
          response: "Here is a detailed response longer than fifty characters discussing unrelated deployment steps.",
          toolResults: [],
        },
        ctx,
      );
      const usageAfterSkippedTurn = readTelemetryEvents(cwd).filter((e) => e.event === "usage");
      assert.equal(usageAfterSkippedTurn.length, 0, "skipped turn must not emit stale usage telemetry");

      // Turn 3: new topic matches memB -> memB injected (and memA stays excluded)
      const r3 = await beforeStart.fn(
        makeUserBeforeAgentStart(cwd, "Should I enable SQLite WAL journal mode with busy timeout for concurrent readers?"),
        ctx,
      );
      assert.equal(r3?.message?.customType, "orchestrator-turn-context");
      assert.ok(r3?.message?.content.includes(memB), "newly matched memory is injected");
      assert.ok(!r3?.message?.content.includes(memA), "previously injected memory is not repeated");

      // Retrieval telemetry logged exactly two inject events (Turn 1 for memA, Turn 3 for memB)
      const injectEvents = readTelemetryEvents(cwd).filter((e) => e.event === "inject");
      assert.equal(injectEvents.length, 2);
      assert.ok(injectEvents[0]?.injected.some((m: any) => m.text.includes("podman rootless")));
      assert.ok(injectEvents[1]?.injected.some((m: any) => m.text.includes("SQLite WAL")));

      // session_compact resets dedup state -> memA is injected again
      await onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      const rAfterCompact = await beforeStart.fn(
        makeUserBeforeAgentStart(cwd, "How should I configure podman rootless slirp4netns networking for isolated containers?"),
        ctx,
      );
      assert.ok(rAfterCompact?.message?.content.includes(memA), "memA recalled again after session_compact");

      // session_start resets dedup state -> memA is injected again
      await onStart.fn({ type: "session_start", reason: "new" }, ctx);
      const rAfterStart = await beforeStart.fn(
        makeUserBeforeAgentStart(cwd, "How should I configure podman rootless slirp4netns networking for isolated containers?"),
        ctx,
      );
      assert.ok(rAfterStart?.message?.content.includes(memA), "memA recalled again after session_start");

      // session_tree resets dedup state -> memA is injected again
      await onTree.fn({ type: "session_tree", oldLeafId: "leaf-2", newLeafId: "leaf-1" }, ctx);
      const rAfterTree = await beforeStart.fn(
        makeUserBeforeAgentStart(cwd, "How should I configure podman rootless slirp4netns networking for isolated containers?"),
        ctx,
      );
      assert.ok(rAfterTree?.message?.content.includes(memA), "memA recalled again after session_tree");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    }
  });
});
