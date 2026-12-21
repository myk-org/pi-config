/**
 * Regression tests for #1975: hard-capped turn-time contextual AGENTS.md / CLAUDE.md
 * bullet recall for long sessions (>10 turns) and post-compaction turns.
 *
 * Run: node --import tsx --test tests/node/orchestrator/agents-md-recall.test.ts
 */
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  AGENTS_MD_BULLET_MAX_CHARS,
  AGENTS_MD_MAX_FILE_BYTES,
  AGENTS_MD_RECALL_ACTIVATE_AFTER_TURNS,
  AGENTS_MD_RECALL_MAX_BULLETS,
  AGENTS_MD_RECALL_MAX_CHARS,
  clearAgentsMdRecallCache,
  loadProjectInstructionBullets,
  parseAgentsMdBullets,
  recallAgentsMdBullets,
} from "../../../extensions/orchestrator/agents-md-recall.js";
import {
  clearRulesCache,
  CONTEXTUAL_MEMORY_DEDUP_TURNS,
  registerRules,
} from "../../../extensions/orchestrator/rules.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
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
  delete process.env.PI_COMS_SUPERVISED_PEER;
  clearRulesCache();
  clearAgentsMdRecallCache();
  clearSettingsCache();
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

function makeUserBeforeAgentStart(cwd: string, prompt: string) {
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

interface RecallFixture {
  cwd: string;
  pkgRulesDir: string;
  beforeStart: CapturedHandler;
  onCompact: CapturedHandler;
  onStart: CapturedHandler;
  onTree: CapturedHandler;
  cleanup: () => void;
}

function createRecallFixture(
  agentsMdContent: string,
  options?: { claudeMdContent?: string; argv?: string[] },
): RecallFixture {
  const cwd = makeTempDir("agents-md-recall-cwd-");
  const pkgRulesDir = makeTempDir("agents-md-recall-pkg-");
  fs.writeFileSync(path.join(pkgRulesDir, "10-core.md"), "# Core Rule\n");
  if (agentsMdContent) {
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), agentsMdContent);
  }
  if (options?.claudeMdContent) {
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), options.claudeMdContent);
  }

  const { pi, handlers } = makeMockPi();
  registerRules(pi, undefined, {
    packageRulesDir: pkgRulesDir,
    argv: options?.argv ?? ["node", "pi"],
  });

  return {
    cwd,
    pkgRulesDir,
    beforeStart: getHandler(handlers, "before_agent_start"),
    onCompact: getHandler(handlers, "session_compact"),
    onStart: getHandler(handlers, "session_start"),
    onTree: getHandler(handlers, "session_tree"),
    cleanup: () => {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(pkgRulesDir, { recursive: true, force: true });
    },
  };
}

function countBulletLines(block: string): number {
  return block
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .length;
}

describe("#1975 AGENTS.md / CLAUDE.md parser & anti-bloat scorer", () => {
  it("parses dash, asterisk, and numbered bullets with section heading context", () => {
    const md = [
      "## Database Migrations",
      "- Always generate alembic migrations with autogenerate and review downgrade paths",
      "* Never edit applied alembic migration revisions after merging to main",
      "1. Run pytest against a clean postgresql container before pushing schema changes",
    ].join("\n");

    const bullets = parseAgentsMdBullets(md);
    assert.equal(bullets.length, 3);
    for (const b of bullets) {
      assert.ok(b.text.length <= AGENTS_MD_BULLET_MAX_CHARS);
      assert.equal(b.section, "Database Migrations");
    }
  });

  it("ignores bullets inside backtick and tilde fenced code blocks", () => {
    const md = [
      "```markdown",
      "- Fenced backtick bullet about alembic migrations must be ignored",
      "1. Fenced numbered bullet about docker builds must be ignored",
      "```",
      "",
      "~~~text",
      "* Tilde fenced bullet about alembic migrations must be ignored",
      "~~~",
      "",
      "- Always run alembic upgrade head before starting integration tests",
    ].join("\n");

    const bullets = parseAgentsMdBullets(md);
    assert.equal(bullets.length, 1);
    assert.ok(bullets[0]?.text.includes("alembic upgrade head"));
  });

  it("strips HTML comments even when an unmatched fence marker appears inside the comment", () => {
    const md = [
      "<!--",
      "- Never recall hidden html comment rules about alembic migrations",
      "```bash",
      "-->",
      "",
      "- Always verify alembic downgrade revisions before releasing schema updates",
    ].join("\n");

    const bullets = parseAgentsMdBullets(md);
    assert.equal(bullets.length, 1);
    assert.ok(bullets[0]?.text.includes("alembic downgrade revisions"));
  });

  it("ignores markdown tables and non-bullet prose paragraphs", () => {
    const md = [
      "# Project Rules",
      "",
      "This is a prose paragraph about alembic migrations and docker builds that is not a bullet rule.",
      "",
      "| Column | Value |",
      "| --- | --- |",
      "| alembic | table row ignored |",
      "",
      "- Always run pytest against a clean postgresql container before pushing schema changes",
    ].join("\n");

    const bullets = parseAgentsMdBullets(md);
    assert.equal(bullets.length, 1);
    assert.ok(bullets[0]?.text.includes("postgresql container"));
  });

  it("retains full-bullet tokens and distinct keys for long rules sharing a 160-char prefix", () => {
    const sharedPrefix =
      "Always prepare the isolated sandbox environment cleanly before running verification checks across every workspace package and container build target so dependencies stay deterministic";
    assert.ok(sharedPrefix.length > AGENTS_MD_BULLET_MAX_CHARS);

    const md = [
      `- ${sharedPrefix}, then run quartz-alpha-check for backend migrations.`,
      `- ${sharedPrefix}, then run cobalt-beta-audit for frontend bundles.`,
    ].join("\n");

    const bullets = parseAgentsMdBullets(md);
    assert.equal(bullets.length, 2, "distinct long rules must not collapse onto one clipped key");
    assert.notEqual(bullets[0]?.key, bullets[1]?.key);
    assert.ok(bullets[0]?.tokens.has("quartz"));
    assert.ok(bullets[1]?.tokens.has("cobalt"));
    assert.ok(bullets[0]!.text.length <= AGENTS_MD_BULLET_MAX_CHARS);
    assert.ok(bullets[0]!.text.endsWith("…"));
  });

  it("enforces hard caps (<= 2 bullets, <= 300 chars total) on a 500-line 50-bullet AGENTS.md", () => {
    const cwd = makeTempDir("agents-md-giant-");
    try {
      const lines: string[] = ["# Giant External Repo Rules", ""];
      for (let i = 1; i <= 65; i++) {
        lines.push(`## Section ${i} Deployment Pipeline`);
        lines.push(`Prose paragraph explaining deployment context ${i} in detail without bullet formatting.`);
        lines.push("");
        lines.push(
          `- Rule ${i}: Always verify kubernetes helm deployment manifests, container image digests, rollback hooks, and staging canary metrics before promoting production release ${i} to cluster nodes.`,
        );
        lines.push("```bash");
        lines.push(`- helm upgrade --install fake-fenced-rule-${i} ./charts/app`);
        lines.push("```");
        lines.push("");
      }
      assert.ok(lines.length >= 500, `fixture has ${lines.length} lines (>= 500)`);
      fs.writeFileSync(path.join(cwd, "AGENTS.md"), lines.join("\n"));

      const recall = recallAgentsMdBullets({
        cwd,
        prompt: "Check kubernetes helm deployment manifests and staging canary metrics before release",
      });

      assert.ok(recall.block.length > 0, "matching prompt returns a reminder block");
      assert.ok(
        recall.matched.length <= AGENTS_MD_RECALL_MAX_BULLETS,
        `matched count ${recall.matched.length} <= ${AGENTS_MD_RECALL_MAX_BULLETS}`,
      );
      assert.ok(
        countBulletLines(recall.block) <= AGENTS_MD_RECALL_MAX_BULLETS,
        `rendered bullet lines <= ${AGENTS_MD_RECALL_MAX_BULLETS}`,
      );
      assert.ok(
        recall.block.length <= AGENTS_MD_RECALL_MAX_CHARS,
        `rendered block length ${recall.block.length} <= ${AGENTS_MD_RECALL_MAX_CHARS}`,
      );
      assert.ok(!recall.block.includes("fake-fenced-rule"), "fenced code block lines never recalled");
      assert.equal(fs.existsSync(path.join(cwd, ".pi", "memory")), false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns empty (0 tokens) on unrelated prompts", () => {
    const cwd = makeTempDir("agents-md-unrelated-");
    try {
      fs.writeFileSync(
        path.join(cwd, "AGENTS.md"),
        [
          "## Python & Tests",
          "- Always run pytest via uv run --group tests pytest",
          "- Never commit with --no-verify or git add .",
          "- Keep Podman peer Containerfile tool parity in sync with scripts/install.py",
        ].join("\n"),
      );

      const recall = recallAgentsMdBullets({
        cwd,
        prompt: "Explain how red-black tree rotations preserve logarithmic height bounds",
      });
      assert.equal(recall.block, "");
      assert.equal(recall.matched.length, 0);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns empty (0 tokens) when no AGENTS.md or CLAUDE.md exists", () => {
    const emptyDir = makeTempDir("agents-md-empty-");
    try {
      const emptyRecall = recallAgentsMdBullets({
        cwd: emptyDir,
        prompt: "Run pytest migrations with alembic",
      });
      assert.equal(emptyRecall.block, "");
      assert.equal(emptyRecall.matched.length, 0);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("deduplicates identical bullets across AGENTS.md and CLAUDE.md", () => {
    const dualDir = makeTempDir("agents-md-dual-");
    try {
      const sharedRule = "- Always run pytest via uv run --group tests pytest before opening a pull request";
      fs.writeFileSync(path.join(dualDir, "AGENTS.md"), `## Commands\n${sharedRule}\n`);
      fs.writeFileSync(
        path.join(dualDir, "CLAUDE.md"),
        `## Commands\n${sharedRule}\n- Always run ruff lint checks alongside uv pytest runs\n`,
      );

      const recall = recallAgentsMdBullets({
        cwd: dualDir,
        prompt: "How should I run pytest and ruff checks via uv?",
      });
      assert.equal(recall.matched.length, 2);
      assert.notEqual(recall.matched[0]?.bullet.key, recall.matched[1]?.bullet.key);
    } finally {
      fs.rmSync(dualDir, { recursive: true, force: true });
    }
  });

  it("skips oversized AGENTS.md files above AGENTS_MD_MAX_FILE_BYTES cleanly", () => {
    const oversizedDir = makeTempDir("agents-md-oversized-");
    try {
      const line = "- Always run pytest via uv run --group tests pytest before pushing commits\n";
      const repeats = Math.ceil((AGENTS_MD_MAX_FILE_BYTES + 1024) / line.length);
      fs.writeFileSync(path.join(oversizedDir, "AGENTS.md"), line.repeat(repeats));

      const bullets = loadProjectInstructionBullets(oversizedDir);
      assert.equal(bullets.length, 0);
      const recall = recallAgentsMdBullets({
        cwd: oversizedDir,
        prompt: "Run pytest via uv before pushing commits",
      });
      assert.equal(recall.block, "");
    } finally {
      fs.rmSync(oversizedDir, { recursive: true, force: true });
    }
  });

  it("returns empty without throwing when AGENTS.md is a directory or unreadable", () => {
    const dirCase = makeTempDir("agents-md-dir-");
    const unreadableCase = makeTempDir("agents-md-unreadable-");
    const unreadableFile = path.join(unreadableCase, "AGENTS.md");
    try {
      // Directory at AGENTS.md path
      fs.mkdirSync(path.join(dirCase, "AGENTS.md"));
      assert.equal(loadProjectInstructionBullets(dirCase).length, 0);
      assert.equal(
        recallAgentsMdBullets({ cwd: dirCase, prompt: "Run pytest tests via uv" }).block,
        "",
      );

      // Unreadable file (chmod 0o000 when running non-root)
      fs.writeFileSync(unreadableFile, "- Always run pytest tests via uv run\n");
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        fs.chmodSync(unreadableFile, 0o000);
        assert.equal(loadProjectInstructionBullets(unreadableCase).length, 0);
        assert.equal(
          recallAgentsMdBullets({ cwd: unreadableCase, prompt: "Run pytest tests via uv" }).block,
          "",
        );
      }
    } finally {
      try {
        if (fs.existsSync(unreadableFile)) fs.chmodSync(unreadableFile, 0o644);
      } catch {
        // Ignore cleanup chmod error
      }
      fs.rmSync(dirCase, { recursive: true, force: true });
      fs.rmSync(unreadableCase, { recursive: true, force: true });
    }
  });
});

describe("#1975 rules.ts turn-age gate, compaction, dedup, cache invalidation & scope", () => {
  const sampleAgentsMd = [
    "# Repo Rules",
    "",
    "## Commands",
    "- Always run Python tests via `uv run --group tests pytest` and never invoke bare pip",
    "- Never use `git add .` or `--no-verify`; stage explicit file paths and let prek hooks pass",
    "- Update `docs/features.md` and `README.md` whenever CLI flags or slash commands change",
    "",
    "```bash",
    "- NEVER_MATCH_FENCED_QUARTZ_DEPLOY_TOKEN_ALPHA",
    "```",
  ].join("\n");

  it("stays inactive (0 tokens) on turns 1..10 and activates on turn 11+", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-age" } };
      const prompt = "Run pytest tests using uv and check if bare pip is allowed";

      for (let turn = 1; turn <= AGENTS_MD_RECALL_ACTIVATE_AFTER_TURNS; turn++) {
        const res = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
        assert.equal(res, undefined, `turn ${turn} (<= 10) must inject 0 dynamic tokens`);
      }

      // Turn 11 activates AGENTS.md recall in dynamic orchestrator-turn-context
      const ev11 = makeUserBeforeAgentStart(fx.cwd, prompt);
      const res11 = await fx.beforeStart.fn(ev11, ctx);
      assert.equal(res11?.message?.customType, "orchestrator-turn-context");
      assert.ok(res11?.message?.content.includes("## Project Rules Reminder (AGENTS.md)"));
      assert.ok(res11?.message?.content.includes("uv run --group tests pytest"));
      assert.ok(res11.message.content.length <= AGENTS_MD_RECALL_MAX_CHARS);
      // Must NOT pollute static cached system prompt sections
      assert.ok(!ev11.systemPromptOptions.sections.orchestrator_rules?.includes("Project Rules Reminder"));
      // AGENTS.md remains sole source of truth — never writes topic entries to .pi/memory/
      const topicsDir = path.join(fx.cwd, ".pi", "memory", "topics");
      const topicFiles = fs.existsSync(topicsDir) ? fs.readdirSync(topicsDir) : [];
      assert.equal(topicFiles.length, 0, "AGENTS.md bullets must never be written into .pi/memory/topics");
    } finally {
      fx.cleanup();
    }
  });

  it("activates immediately after session_compact even before turn 10", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-compact" } };
      const prompt = "Should I run git add . or use prek hooks before commit?";

      // Turn 1: fresh session -> inactive
      const res1 = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.equal(res1, undefined);

      // Compaction fires early (e.g., manual /compact on turn 1)
      await fx.onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctx);

      // Very next turn immediately activates AGENTS.md recall
      const resAfterCompact = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.equal(resAfterCompact?.message?.customType, "orchestrator-turn-context");
      assert.ok(resAfterCompact?.message?.content.includes("## Project Rules Reminder (AGENTS.md)"));
      assert.ok(resAfterCompact?.message?.content.includes("prek hooks"));

      // Starting a brand-new session resets post-compaction activation
      await fx.onStart.fn({ type: "session_start" }, ctx);
      const resNewSession = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.equal(resNewSession, undefined, "new session_start resets hasCompacted and turnCount");
    } finally {
      fx.cleanup();
    }
  });

  it("suppresses a recalled bullet for the 6-turn dedup window", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-dedup-win" } };
      const prompt = "Run pytest tests using uv instead of bare pip";

      await fx.onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      const first = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.ok(first?.message?.content.includes("uv run --group tests pytest"));

      for (let i = 1; i < CONTEXTUAL_MEMORY_DEDUP_TURNS; i++) {
        const suppressed = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
        assert.equal(suppressed, undefined, `offset +${i} must be suppressed by 6-turn dedup`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("re-allows a recalled bullet once the 6-turn dedup window elapses", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-dedup-exp" } };
      const prompt = "Run pytest tests using uv instead of bare pip";

      await fx.onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      for (let i = 1; i < CONTEXTUAL_MEMORY_DEDUP_TURNS; i++) {
        await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      }

      const reallowed = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.ok(reallowed?.message?.content.includes("uv run --group tests pytest"));
    } finally {
      fx.cleanup();
    }
  });

  it("clears the AGENTS.md dedup window on session_tree", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-dedup-tree" } };
      const prompt = "Run pytest tests using uv instead of bare pip";

      await fx.onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      const first = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.ok(first?.message?.content.includes("uv run --group tests pytest"));

      const suppressed = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.equal(suppressed, undefined);

      await fx.onTree.fn({ type: "session_tree", oldLeafId: "a", newLeafId: "b" }, ctx);
      const afterTree = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.ok(afterTree?.message?.content.includes("uv run --group tests pytest"));
    } finally {
      fx.cleanup();
    }
  });

  it("returns consistent bullets while unchanged and invalidates cache immediately on edit", async () => {
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-mtime" } };
      await fx.onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctx);

      const firstLoad = loadProjectInstructionBullets(fx.cwd);
      const secondLoad = loadProjectInstructionBullets(fx.cwd);
      assert.deepEqual(
        secondLoad.map((b) => ({ key: b.key, text: b.text })),
        firstLoad.map((b) => ({ key: b.key, text: b.text })),
      );

      const prompt = "How do I run xenon-validator benchmark suite locally?";
      const beforeEdit = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.equal(beforeEdit, undefined);

      // Update AGENTS.md on disk and bump mtime explicitly
      const agentsPath = path.join(fx.cwd, "AGENTS.md");
      const updated = `${sampleAgentsMd}\n- Always run the xenon-validator benchmark suite with --strict-seed before tagging\n`;
      fs.writeFileSync(agentsPath, updated);
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(agentsPath, future, future);

      // Next turn immediately picks up the edited rule without clearing cache manually
      const afterEdit = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
      assert.ok(afterEdit?.message?.content.includes("xenon-validator benchmark suite"));
      const thirdLoad = loadProjectInstructionBullets(fx.cwd);
      assert.ok(
        thirdLoad.some((b) => b.text.includes("xenon-validator benchmark suite")),
        "reloaded bullets reflect the edited AGENTS.md",
      );
    } finally {
      fx.cleanup();
    }
  });

  it("activates on supervised COMS peers (PI_COMS_SUPERVISED_PEER=1, rpc mode)", async () => {
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const fx = createRecallFixture(sampleAgentsMd, { argv: ["node", "pi", "--mode", "rpc"] });
    try {
      const ctx = { cwd: fx.cwd, mode: "rpc", hasUI: true, sessionManager: { getSessionId: () => "sess-coms" } };
      await fx.onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);

      const res = await fx.beforeStart.fn(
        makeUserBeforeAgentStart(fx.cwd, "Run pytest tests via uv without bare pip"),
        ctx,
      );
      assert.equal(res?.message?.customType, "orchestrator-turn-context");
      assert.ok(res?.message?.content.includes("uv run --group tests pytest"));
    } finally {
      fx.cleanup();
    }
  });

  it("skips (0 tokens) when PI_SUBAGENT_CHILD=1 even on turn 11+ or after session_compact", async () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const fx = createRecallFixture(sampleAgentsMd);
    try {
      const ctx = { cwd: fx.cwd, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "sess-sub" } };
      const prompt = "Run pytest tests via uv without bare pip";

      await fx.onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);
      for (let t = 1; t <= 12; t++) {
        const res = await fx.beforeStart.fn(makeUserBeforeAgentStart(fx.cwd, prompt), ctx);
        assert.equal(res, undefined, `subagent turn ${t} must inject 0 tokens`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("skips (0 tokens) on oneshot invocations (pi -p / ctx.mode print or json)", async () => {
    const fxArgv = createRecallFixture(sampleAgentsMd, { argv: ["node", "pi", "-p", "hello"] });
    const fxMode = createRecallFixture(sampleAgentsMd, { argv: ["node", "pi"] });
    try {
      const prompt = "Run pytest tests via uv without bare pip";

      // 1. argv has `-p`
      const ctxArgv = { cwd: fxArgv.cwd, mode: "tui", hasUI: false, sessionManager: { getSessionId: () => "sess-p" } };
      await fxArgv.onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctxArgv);
      const resArgv = await fxArgv.beforeStart.fn(makeUserBeforeAgentStart(fxArgv.cwd, prompt), ctxArgv);
      assert.equal(resArgv, undefined, "oneshot -p must inject 0 dynamic tokens");

      // 2. ctx.mode === "print" and ctx.mode === "json"
      for (const mode of ["print", "json"] as const) {
        const ctxMode = { cwd: fxMode.cwd, mode, hasUI: false, sessionManager: { getSessionId: () => `sess-${mode}` } };
        await fxMode.onCompact.fn({ type: "session_compact", reason: "manual", fromExtension: false }, ctxMode);
        const resMode = await fxMode.beforeStart.fn(makeUserBeforeAgentStart(fxMode.cwd, prompt), ctxMode);
        assert.equal(resMode, undefined, `oneshot mode=${mode} must inject 0 dynamic tokens`);
      }
    } finally {
      fxArgv.cleanup();
      fxMode.cleanup();
    }
  });
});
