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
  clearAgentsMdRecallCache,
  parseAgentsMdBullets,
} from "../../../extensions/orchestrator/agents-md-recall.js";
import {
  clearRulesCache,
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

describe("#1975 AGENTS.md / CLAUDE.md parser & anti-bloat scorer", () => {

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
});
