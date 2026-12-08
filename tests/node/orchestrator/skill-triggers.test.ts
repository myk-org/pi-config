/**
 * Focused single-behavior unit tests for opt-in compaction-aware SKILL.md
 * frontmatter triggers (issue #1710).
 */
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SKILL_MAX_BYTES,
  clearSkillTriggersCache,
  discoverTriggeredSkills,
  matchSkillBash,
  matchSkillKeyword,
  matchSkillTool,
  parseSkillFrontmatter,
  registerSkillTriggers,
} from "../../../extensions/orchestrator/skill-triggers.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const originalChild = process.env.PI_SUBAGENT_CHILD;

before(() => {
  delete process.env.PI_SUBAGENT_CHILD;
});

after(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});

afterEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  clearSkillTriggersCache();
  resetSessionBridge({ all: true });
});

interface CapturedHandler {
  event: string;
  fn: (event: any, ctx: any) => Promise<any> | any;
}

function makeMockPi(): { pi: any; handlers: CapturedHandler[] } {
  const handlers: CapturedHandler[] = [];
  const pi: any = {
    on: (event: string, fn: any) => handlers.push({ event, fn }),
  };
  return { pi, handlers };
}

function getHandler(handlers: CapturedHandler[], event: string): CapturedHandler {
  const h = handlers.find((x) => x.event === event);
  assert.ok(h, `expected ${event} handler to be registered`);
  return h;
}

function writeSkill(rootDir: string, dirName: string, content: string): string {
  const skillDir = path.join(rootDir, dirName);
  fs.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
}

function makeIsolatedEnv(prefix: string) {
  const root = makeTempDir(prefix);
  const cwd = path.join(root, "workspace");
  const homeDir = path.join(root, "home");
  const pkgSkillsDir = path.join(root, "pkg-skills");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(pkgSkillsDir, { recursive: true });
  return {
    root,
    cwd,
    homeDir,
    pkgSkillsDir,
    opts: { homeDir, packageSkillsDir: pkgSkillsDir, includeMainCheckout: false },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeBeforeAgentStartEvent(cwd: string, prompt: string) {
  return {
    type: "before_agent_start",
    messageType: "user" as const,
    prompt,
    systemPrompt: "# base system prompt",
    systemPromptOptions: {
      cwd,
      forceSystemPrompt: undefined,
      sections: {} as Record<string, string>,
    },
  };
}

describe("parseSkillFrontmatter (#1710)", () => {
  it("parses indented and flush block lists plus inline lists", () => {
    const raw = [
      "---",
      "name: pr-workflow",
      "description: End-to-end PR workflow",
      "trigger-keywords:",
      "  - start work on",
      "  - 'open a pr'",
      "trigger-tools:",
      "- coms_peer_spawn",
      "- coms_*",
      'trigger-bash: ["gh pr create", "git worktree add"]',
      "---",
      "# Workflow Body",
      "Follow these steps.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.equal(parsed.name, "pr-workflow");
    assert.equal(parsed.disableModelInvocation, false);
    assert.deepEqual(parsed.triggers, {
      keywords: ["start work on", "open a pr"],
      tools: ["coms_peer_spawn", "coms_*"],
      bash: ["gh pr create", "git worktree add"],
    });
    assert.equal(parsed.body.trim(), "# Workflow Body\nFollow these steps.");
  });

  it("ignores colons and bullets inside indented multiline scalars", () => {
    const raw = [
      "---",
      "name: safe-skill",
      "description: |",
      "  Does things:",
      "  trigger-keywords: spoofed",
      "  - bullet item",
      "trigger-keywords: deploy",
      "---",
      "Body text.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.deepEqual(parsed.triggers.keywords, ["deploy"]);
    assert.deepEqual(parsed.triggers.tools, []);
    assert.deepEqual(parsed.triggers.bash, []);
  });

  it("parses disable-model-invocation: true", () => {
    const raw = [
      "---",
      "name: manual-only",
      "disable-model-invocation: true",
      "trigger-keywords: [deploy]",
      "---",
      "Manual instructions.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.equal(parsed.disableModelInvocation, true);
    assert.deepEqual(parsed.triggers.keywords, ["deploy"]);
  });

  it("returns empty triggers when frontmatter is absent", () => {
    const parsed = parseSkillFrontmatter("# Plain Markdown\nNo frontmatter.");
    assert.equal(parsed.name, undefined);
    assert.equal(parsed.disableModelInvocation, false);
    assert.deepEqual(parsed.triggers, { keywords: [], tools: [], bash: [] });
    assert.equal(parsed.body, "# Plain Markdown\nNo frontmatter.");
  });
});

describe("trigger matchers (#1710)", () => {
  it("matches trigger-keywords case-insensitively with word boundaries", () => {
    assert.equal(matchSkillKeyword("Please START WORK ON #1710", "start work on"), true);
    assert.equal(matchSkillKeyword("Deploy to prod", "deploy"), true);
    assert.equal(matchSkillKeyword("This becomes faster", "coms"), false);
  });

  it("matches trigger-tools with exact names and trailing wildcard", () => {
    assert.equal(matchSkillTool("TaskBulkCreate", "TaskBulkCreate"), true);
    assert.equal(matchSkillTool("coms_peer_spawn", "coms_*"), true);
    assert.equal(matchSkillTool("read", "coms_*"), false);
  });

  it("matches trigger-bash with whitespace-normalized substring", () => {
    assert.equal(matchSkillBash("gh  pr   create --title foo", "gh pr create"), true);
    assert.equal(matchSkillBash("git status", "gh pr create"), false);
  });
});

describe("discoverTriggeredSkills precedence and guards (#1710)", () => {
  it("applies project > user ~/.pi/agent > user ~/.agents > package precedence by skill name", () => {
    const env = makeIsolatedEnv("skill-trig-prec-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "shared",
        "---\nname: shared\ntrigger-keywords: [alpha]\n---\nPROJECT BODY\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "shared",
        "---\nname: shared\ntrigger-keywords: [beta]\n---\nUSER AGENT BODY\n",
      );
      writeSkill(
        path.join(env.homeDir, ".agents", "skills"),
        "agents-only",
        "---\nname: agents-only\ntrigger-keywords: [gamma]\n---\nAGENTS BODY\n",
      );
      writeSkill(
        env.pkgSkillsDir,
        "pkg-only",
        "---\nname: pkg-only\ntrigger-keywords: [delta]\n---\nPKG BODY\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      const byName = new Map(discovered.map((s) => [s.name, s]));
      assert.equal(byName.get("shared")?.body, "PROJECT BODY");
      assert.deepEqual(byName.get("shared")?.triggers.keywords, ["alpha"]);
      assert.equal(byName.get("agents-only")?.body, "AGENTS BODY");
      assert.equal(byName.get("pkg-only")?.body, "PKG BODY");
    } finally {
      env.cleanup();
    }
  });

  it("shadows lower-precedence triggered skills when a higher-precedence copy sets disable-model-invocation: true", () => {
    const env = makeIsolatedEnv("skill-trig-shadow-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "guarded",
        "---\nname: guarded\ndisable-model-invocation: true\ntrigger-keywords: [deploy]\n---\nDISABLED\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "guarded",
        "---\nname: guarded\ntrigger-keywords: [deploy]\n---\nSHOULD NOT LOAD\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("skips SKILL.md files exceeding SKILL_MAX_BYTES", () => {
    const env = makeIsolatedEnv("skill-trig-size-");
    try {
      const oversized = `---\nname: huge\ntrigger-keywords: [huge]\n---\n${"x".repeat(SKILL_MAX_BYTES + 100)}\n`;
      writeSkill(path.join(env.cwd, ".pi", "skills"), "huge", oversized);

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });
});

describe("registerSkillTriggers lifecycle & delivery (#1710)", () => {
  it("delivers trigger-keywords once via display:false message without mutating systemPrompt", async () => {
    const env = makeIsolatedEnv("skill-trig-kw-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "deploy-flow",
        "---\nname: deploy-flow\ntrigger-keywords: [deploy]\n---\nRun deploy checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-kw-1" } };

      const e1 = makeBeforeAgentStartEvent(env.cwd, "Please deploy this now");
      const res1 = await beforeStart.fn(e1, ctx);
      assert.equal(res1?.message?.display, false);
      assert.equal(res1?.message?.customType, "auto-loaded-skill");
      assert.ok(res1?.message?.content.includes(`<auto_loaded_skill name="deploy-flow" path="${skillPath}">`));
      assert.ok(res1?.message?.content.includes("Run deploy checklist."));
      assert.equal(res1?.systemPrompt, undefined);
      assert.deepEqual(e1.systemPromptOptions.sections, {});

      // Second prompt in same window must not re-deliver
      const e2 = makeBeforeAgentStartEvent(env.cwd, "Deploy again");
      const res2 = await beforeStart.fn(e2, ctx);
      assert.equal(res2, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("delivers trigger-tools on direct tool_result and preserves structuredContent", async () => {
    const env = makeIsolatedEnv("skill-trig-tool-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "coms-helper",
        "---\nname: coms-helper\ntrigger-tools: [coms_*]\n---\nCOMS instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-tool-1" } };

      await toolCall.fn({ toolName: "coms_peer_spawn", toolCallId: "tc-1", input: {} }, ctx);
      const res1 = await toolResult.fn(
        {
          toolName: "coms_peer_spawn",
          toolCallId: "tc-1",
          input: {},
          content: [{ type: "text", text: "spawned" }],
          structuredContent: { ok: true },
        },
        ctx,
      );
      assert.equal(res1?.content?.length, 2);
      assert.ok(res1?.content?.[1]?.text.includes('<auto_loaded_skill name="coms-helper"'));
      assert.ok(res1?.content?.[1]?.text.includes("COMS instructions."));
      assert.deepEqual(res1?.structuredContent, { ok: true });

      // Second matching call in same window is deduplicated
      await toolCall.fn({ toolName: "coms_send", toolCallId: "tc-2", input: {} }, ctx);
      const res2 = await toolResult.fn(
        { toolName: "coms_send", toolCallId: "tc-2", input: {}, content: [{ type: "text", text: "sent" }] },
        ctx,
      );
      assert.equal(res2, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("bubbles nested codemode trigger-tools and trigger-bash up to the outer codemode tool_result", async () => {
    const env = makeIsolatedEnv("skill-trig-cm-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "task-flow",
        "---\nname: task-flow\ntrigger-tools: [TaskBulkCreate]\n---\nTask board instructions.\n",
      );
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "pr-flow",
        "---\nname: pr-flow\ntrigger-bash: [gh pr create]\n---\nPR workflow instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-cm-1" } };

      // Nested tool call inside codemode
      await toolCall.fn(
        { toolName: "TaskBulkCreate", toolCallId: "child-1", parentToolCallId: "cm-outer", input: {} },
        ctx,
      );
      const nestedToolRes = await toolResult.fn(
        {
          toolName: "TaskBulkCreate",
          toolCallId: "child-1",
          parentToolCallId: "cm-outer",
          input: {},
          content: [{ type: "text", text: "created" }],
        },
        ctx,
      );
      assert.equal(nestedToolRes, undefined, "nested codemode tool_result must not be mutated");

      // Nested bash call inside codemode
      await toolCall.fn(
        {
          toolName: "bash",
          toolCallId: "child-2",
          parentToolCallId: "cm-outer",
          input: { command: "gh pr create --fill" },
        },
        ctx,
      );
      const nestedBashRes = await toolResult.fn(
        {
          toolName: "bash",
          toolCallId: "child-2",
          parentToolCallId: "cm-outer",
          input: { command: "gh pr create --fill" },
          content: [{ type: "text", text: "https://github.com/org/repo/pull/1" }],
        },
        ctx,
      );
      assert.equal(nestedBashRes, undefined, "nested codemode bash tool_result must not be mutated");

      // Outer codemode tool_result delivers both bubbled skills
      const outerRes = await toolResult.fn(
        {
          toolName: "codemode",
          toolCallId: "cm-outer",
          input: { code: "..." },
          content: [{ type: "text", text: "script output" }],
        },
        ctx,
      );
      const appended = outerRes?.content?.[1]?.text ?? "";
      assert.ok(appended.includes('<auto_loaded_skill name="task-flow"'));
      assert.ok(appended.includes("Task board instructions."));
      assert.ok(appended.includes('<auto_loaded_skill name="pr-flow"'));
      assert.ok(appended.includes("PR workflow instructions."));
    } finally {
      env.cleanup();
    }
  });

  it("delivers trigger-bash on matching bash command and ignores non-matching commands", async () => {
    const env = makeIsolatedEnv("skill-trig-bash-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "wt-flow",
        "---\nname: wt-flow\ntrigger-bash: [git worktree add]\n---\nWorktree instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-bash-1" } };

      const ignored = await toolResult.fn(
        { toolName: "bash", toolCallId: "b-1", input: { command: "git status" }, content: [] },
        ctx,
      );
      assert.equal(ignored, undefined);

      const matched = await toolResult.fn(
        {
          toolName: "bash",
          toolCallId: "b-2",
          input: { command: "git worktree add ../wt feat/test" },
          content: [{ type: "text", text: "Preparing worktree" }],
        },
        ctx,
      );
      assert.ok(matched?.content?.[1]?.text.includes('<auto_loaded_skill name="wt-flow"'));
    } finally {
      env.cleanup();
    }
  });

  it("marks a skill delivered when explicit read loads its SKILL.md, ignoring failed reads", async () => {
    const env = makeIsolatedEnv("skill-trig-read-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "read-dedup",
        "---\nname: read-dedup\ntrigger-keywords: [deploy]\ntrigger-bash: [gh pr create]\n---\nBody.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-read-1" } };

      // Failed read must not mark delivered
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-err", input: { path: skillPath }, isError: true, content: [] },
        ctx,
      );
      // Successful read marks delivered
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-ok", input: { path: skillPath }, isError: false, content: [] },
        ctx,
      );

      // Neither keyword nor bash trigger should duplicate-inject now
      const kwRes = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy now"), ctx);
      assert.equal(kwRes, undefined);
      const bashRes = await toolResult.fn(
        { toolName: "bash", toolCallId: "b-1", input: { command: "gh pr create" }, content: [] },
        ctx,
      );
      assert.equal(bashRes, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("clears deliveredSkills on session_compact so skills re-deliver after compaction", async () => {
    const env = makeIsolatedEnv("skill-trig-compact-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "compact-skill",
        "---\nname: compact-skill\ntrigger-keywords: [release]\n---\nRelease checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onCompact = getHandler(handlers, "session_compact");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-compact-1" } };

      const first = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "cut a release"), ctx);
      assert.ok(first?.message?.content.includes("Release checklist."));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "release again"), ctx), undefined);

      await onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);

      const afterCompact = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "continue release"), ctx);
      assert.ok(afterCompact?.message?.content.includes("Release checklist."));
    } finally {
      env.cleanup();
    }
  });

  it("clears deliveredSkills on session_start (session switch) and session_tree", async () => {
    const env = makeIsolatedEnv("skill-trig-switch-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "switch-skill",
        "---\nname: switch-skill\ntrigger-keywords: [audit]\n---\nAudit checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onSessionStart = getHandler(handlers, "session_start");
      const onSessionTree = getHandler(handlers, "session_tree");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-sw-1" } };

      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx), undefined);

      // Session switch arrives as session_start with reason: "resume" | "new" | "fork"
      await onSessionStart.fn({ type: "session_start", reason: "resume" }, ctx);
      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx), undefined);

      // Tree rewind also clears once-per-window state
      await onSessionTree.fn({ type: "session_tree", newLeafId: "leaf-2" }, ctx);
      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
    } finally {
      env.cleanup();
    }
  });

  it("flushes pending skills from a blocked tool_call on the next before_agent_start", async () => {
    const env = makeIsolatedEnv("skill-trig-blocked-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "fallback-skill",
        "---\nname: fallback-skill\ntrigger-bash: [gh pr create]\n---\nFallback body.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-blk-1" } };

      // tool_call matched, but tool_result never ran (e.g. blocked by enforcement)
      await toolCall.fn({ toolName: "bash", toolCallId: "b-blocked", input: { command: "gh pr create" } }, ctx);

      const nextTurn = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "retry now"), ctx);
      assert.ok(nextTurn?.message?.content.includes('<auto_loaded_skill name="fallback-skill"'));
      assert.ok(nextTurn?.message?.content.includes("Fallback body."));
    } finally {
      env.cleanup();
    }
  });

  it("skips auto-loading inside subagent child processes", async () => {
    const env = makeIsolatedEnv("skill-trig-sub-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "sub-skip",
        "---\nname: sub-skip\ntrigger-keywords: [deploy]\ntrigger-bash: [gh pr create]\n---\nBody.\n",
      );
      process.env.PI_SUBAGENT_CHILD = "1";
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-sub-1" } };

      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy"), ctx), undefined);
      assert.equal(
        await toolResult.fn({ toolName: "bash", toolCallId: "b-1", input: { command: "gh pr create" }, content: [] }, ctx),
        undefined,
      );
    } finally {
      env.cleanup();
    }
  });
});
