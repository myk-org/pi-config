import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectMagicKeyword,
  registerMagicKeywords,
} from "../../../extensions/orchestrator/magic-keywords.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import { registerSessionRestore } from "../../../extensions/providers/session-restore.ts";
import {
  modelThinkingKey,
  readThinkingLevelState,
  saveModelThinkingLevel,
} from "../../../extensions/providers/last-thinking-level.ts";

type Handler = (event: any, ctx: any) => any;

function createMockPi(initialLevel = "medium") {
  const handlers = new Map<string, Handler[]>();
  const eventBusListeners = new Map<string, Array<(payload: unknown) => void>>();
  let currentLevel = initialLevel;
  const setLevelCalls: string[] = [];
  const emittedEvents: Array<{ name: string; payload: unknown }> = [];
  let failNextSetLevel = false;
  let lastCtx: any = undefined;

  const pi: any = {
    on(name: string, fn: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    events: {
      on(name: string, fn: (payload: unknown) => void) {
        const list = eventBusListeners.get(name) ?? [];
        list.push(fn);
        eventBusListeners.set(name, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(name: string, payload: unknown) {
        emittedEvents.push({ name, payload });
        for (const fn of eventBusListeners.get(name) ?? []) fn(payload);
      },
    },
    getThinkingLevel() {
      return currentLevel;
    },
    setThinkingLevel(level: string) {
      if (failNextSetLevel) {
        failNextSetLevel = false;
        throw new Error("setThinkingLevel boom");
      }
      const previousLevel = currentLevel;
      currentLevel = level;
      setLevelCalls.push(level);
      for (const fn of handlers.get("thinking_level_select") ?? []) {
        fn({ type: "thinking_level_select", level, previousLevel }, lastCtx);
      }
    },
    async setModel(model: any) {
      if (lastCtx) lastCtx.model = model;
      for (const fn of handlers.get("model_select") ?? []) {
        fn({ type: "model_select", model, source: "set" }, lastCtx);
      }
      return true;
    },
  };

  async function fire(name: string, event: any, ctx: any) {
    lastCtx = ctx;
    let lastResult: any;
    for (const fn of handlers.get(name) ?? []) {
      const res = await fn(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  }

  return {
    pi,
    fire,
    getLevel: () => currentLevel,
    setRawLevel: (l: string) => {
      currentLevel = l;
    },
    setFailNextSetLevel: (flag: boolean) => {
      failNextSetLevel = flag;
    },
    setLevelCalls,
    emittedEvents,
  };
}

describe("magic-keywords (#1418)", () => {
  let tmpRoot: string;
  let globalSettingsFile: string;
  let savedSubagentChild: string | undefined;
  let savedEnvMagic: string | undefined;

  const reasoningModel = {
    id: "gemini-pro",
    provider: "google",
    reasoning: true,
    thinkingLevelMap: { max: "max" },
  };

  function makeCtx(sessionId: string, model: any = reasoningModel) {
    return {
      cwd: tmpRoot,
      model,
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [] as any[] },
    };
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "pi-magic-kw-test-"));
    globalSettingsFile = join(tmpRoot, "global-settings.json");
    setGlobalSettingsPath(globalSettingsFile);
    clearSettingsCache();
    savedSubagentChild = process.env.PI_SUBAGENT_CHILD;
    savedEnvMagic = process.env.PI_MAGIC_KEYWORDS;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_MAGIC_KEYWORDS;
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    if (savedSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagentChild;
    if (savedEnvMagic === undefined) delete process.env.PI_MAGIC_KEYWORDS;
    else process.env.PI_MAGIC_KEYWORDS = savedEnvMagic;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("detectMagicKeyword — strict prose-only parser", () => {
    it("matches standalone lowercase keywords in prose", () => {
      assert.equal(detectMagicKeyword("ultrathink")?.keyword, "ultrathink");
      assert.equal(detectMagicKeyword("chillax")?.keyword, "chillax");
      assert.equal(detectMagicKeyword("Please ultrathink about this race condition")?.keyword, "ultrathink");
      assert.equal(detectMagicKeyword("Just chillax and rename the variable.")?.keyword, "chillax");
      assert.equal(detectMagicKeyword("ultrathink: why does this deadlock?")?.keyword, "ultrathink");
      assert.equal(detectMagicKeyword("Can we fix this? ultrathink!")?.keyword, "ultrathink");
      assert.equal(detectMagicKeyword("Let's do a quick pass, chillax, nothing fancy")?.keyword, "chillax");
      assert.equal(detectMagicKeyword("(ultrathink) check all invariants")?.keyword, "ultrathink");
      assert.equal(detectMagicKeyword("Keep it simple [chillax].")?.keyword, "chillax");
    });

    it("ignores fenced code blocks (backticks and tildes)", () => {
      assert.equal(detectMagicKeyword("Look at this:\n```ts\nultrathink\n```\nDone."), null);
      assert.equal(detectMagicKeyword("Example:\n~~~~\nchillax\n~~~~\nThanks."), null);
      assert.equal(detectMagicKeyword("   ```bash\necho ultrathink\n   ```"), null);
      assert.equal(detectMagicKeyword("Code:\n```\nultrathink\nchillax"), null);
    });

    it("ignores HTML/XML tags and comments", () => {
      assert.equal(detectMagicKeyword("<ultrathink>hello</ultrathink>"), null);
      assert.equal(detectMagicKeyword('<div class="chillax">text</div>'), null);
      assert.equal(detectMagicKeyword("<!-- ultrathink --> please check"), null);
      assert.equal(detectMagicKeyword("<config mode='ultrathink' />"), null);
    });

    it("ignores paths, URLs, identifiers, function calls, flags, and quoted literals", () => {
      const nonMatches = [
        "Open ultrathink.ts and check line 10",
        "Inspect extensions/orchestrator/ultrathink/index.ts",
        "Check ./chillax and ../ultrathink",
        "Windows path C:\\tools\\chillax\\run.exe",
        "Call foo::chillax and chillax::bar",
        "Access obj.ultrathink or ultrathink.value",
        "Invoke ultrathink() now",
        "Pass fn(ultrathink) and arr[chillax]",
        "Check my_ultrathink and ultrathink_mode",
        "Pass --ultrathink or ultrathink-mode",
        'Search for "ultrathink" or \'chillax\'',
        "Env $ultrathink or @chillax or #ultrathink",
        "See https://example.com/ultrathink for docs",
        "Check (ultrathink).ts extension",
        "Map key chillax:123",
      ];
      for (const prompt of nonMatches) {
        assert.equal(detectMagicKeyword(prompt), null, `should ignore "${prompt}"`);
      }
    });
  });

  describe("registerMagicKeywords lifecycle", () => {
    function makeStopTurnEnd(turnIndex = 0) {
      return {
        type: "turn_end",
        turnIndex,
        message: { role: "assistant", content: [], stopReason: "stop" },
        toolResults: [],
      };
    }

    function makeAgentEnd() {
      return { type: "agent_end", messages: [] };
    }

    it("restores previous thinking level on agent_end", async () => {
      const { pi, fire, getLevel } = createMockPi("high");
      registerMagicKeywords(pi);
      const ctx = makeCtx("s-agent-end");

      await fire("before_agent_start", { messageType: "user", prompt: "chillax and fix typo" }, ctx);
      assert.equal(getLevel(), "minimal");

      await fire("agent_end", makeAgentEnd(), ctx);
      assert.equal(getLevel(), "high");
    });

    it("suppresses session-restore persistence so last-thinking-level.json is not overwritten", async () => {
      const statePath = join(tmpRoot, "last-thinking-level.json");
      const key = modelThinkingKey(reasoningModel)!;
      saveModelThinkingLevel(key, "medium", statePath);

      const { pi, fire, getLevel } = createMockPi("medium");
      registerSessionRestore(pi, { thinkingStatePath: statePath, argv: [] });
      registerMagicKeywords(pi);

      const ctx = {
        cwd: tmpRoot,
        model: reasoningModel,
        sessionManager: { getSessionId: () => "s-persist", getEntries: () => [{ type: "message" }] },
      };
      await fire("session_start", { reason: "startup" }, ctx);

      await fire("before_agent_start", { messageType: "user", prompt: "ultrathink deeply" }, ctx);
      assert.equal(getLevel(), "max");
      assert.equal(readThinkingLevelState(statePath).models[key], "medium");

      await fire("turn_end", makeStopTurnEnd(0), ctx);
      assert.equal(getLevel(), "max");

      await fire("agent_end", makeAgentEnd(), ctx);
      assert.equal(getLevel(), "medium");
      assert.equal(readThinkingLevelState(statePath).models[key], "medium");
    });
  });
});
