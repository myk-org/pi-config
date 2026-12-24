/** The provider in a real Pi session. `claude` is scripted: no process, network or login. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { LoginStatus } from "../../../extensions/claude-sdk/environment.js";
import { claudeOptions, createExtension, type Dependencies, PROVIDER } from "../../../extensions/claude-sdk/index.js";
import type { ModelCache } from "../../../extensions/claude-sdk/model-cache.js";
import type { ChatModelConfig } from "../../../extensions/claude-sdk/models.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { createFakeClaude, type Reply } from "./fake-claude.js";

const savedOffline = process.env.PI_OFFLINE;
const cleanup: Array<() => void> = [];
beforeEach(() => {
  process.env.PI_OFFLINE = "1";
  initTheme();
});
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

function memoryCache(models: ChatModelConfig[] = []): ModelCache {
  return { read: () => models, write: (next) => { models = next; }, clear: () => { models = []; } };
}

function dependencies(claude: ReturnType<typeof createFakeClaude>): Partial<Dependencies> {
  return {
    env: {},
    argv: ["node", "pi", "--model", "claude-sdk/claude-opus-5-6"],
    enabled: () => true,
    findClaude: () => "/fake/claude",
    readLoginStatus: async (): Promise<LoginStatus> => ({ ok: true, plan: "pro" }),
    loginMarker: () => "0",
    loginPollMs: 5,
    runtime: { installed: () => true, load: async () => claude.runtime },
    cache: memoryCache(),
  };
}

const PLAIN_START = ["node", "pi"];
const signedOut = async (): Promise<LoginStatus> => ({ ok: false, reason: "not logged in" });
const KNOWN = [{ id: "claude-haiku-5-5" }] as ChatModelConfig[];

/** Loads the extension without Pi. `start` begins a session, `until` waits for a registration or a message. */
async function load(overrides: Partial<Dependencies>, claude = createFakeClaude([])) {
  const registered: string[][] = [];
  const notices: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  await createExtension({ ...dependencies(claude), ...overrides })({
    registerProvider: (name: string, config: { models: ChatModelConfig[] }) => {
      assert.equal(name, PROVIDER);
      registered.push(config.models.map((model) => model.id));
    },
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
  } as unknown as ExtensionAPI);
  const stop = () => handlers.get("session_shutdown")?.({}, {});
  cleanup.push(stop);
  return {
    registered,
    notices,
    stop,
    start: (hasUI = true) => handlers.get("session_start")?.({}, { hasUI, ui: { notify: (text: string) => notices.push(text) } }),
    until: async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i++) await sleep(5);
      assert.ok(done(), "nothing happened in time");
    },
  };
}
const MODEL_IDS = ["claude-haiku-5-5", "claude-opus-5-6"];

describe("registration", () => {
  it("has the models before Pi looks for the model of the command line", async () => {
    assert.deepEqual((await load({})).registered, [MODEL_IDS]);
  });

  for (const [name, overrides] of [
    ["the setting is off", { enabled: () => false }],
    ["claude is not installed", { findClaude: () => undefined }],
    ["claude is logged out", { readLoginStatus: signedOut }],
    ["the SDK does not load", { runtime: { installed: () => false, load: async () => { throw new Error("offline"); } } }],
    ["the plan has no models", { runtime: { installed: () => true, load: async () => createFakeClaude([], []).runtime } }],
  ] as Array<[string, Partial<Dependencies>]>) {
    it(`adds nothing when ${name}`, async () => {
      assert.deepEqual((await load(overrides)).registered, []);
    });
  }

  it("does not hold up a start that does not ask for it", async () => {
    let loads = 0;
    const pi = await load({ argv: PLAIN_START, runtime: { installed: () => false, load: async () => { loads++; throw new Error(); } } });
    assert.deepEqual([loads, pi.registered], [0, []]);
  });

  it("offers the models of the last start at once", async () => {
    assert.deepEqual((await load({ argv: PLAIN_START, cache: memoryCache(KNOWN) })).registered, [["claude-haiku-5-5"]]);
  });

  it("adds the models to a running session after the first download", async () => {
    const pi = await load({ argv: PLAIN_START });
    pi.start();
    await pi.until(() => pi.notices.length > 0);
    assert.deepEqual(pi.registered, [MODEL_IDS]);
    assert.match(pi.notices[0]!, /ready/);
  });

  it("updates a changed list without a message", async () => {
    const pi = await load({ argv: PLAIN_START, cache: memoryCache(KNOWN) });
    pi.start();
    await pi.until(() => pi.registered.length === 2);
    assert.deepEqual([pi.registered[1], pi.notices], [MODEL_IDS, []]);
  });

  it("adds the models when the user signs in while Pi runs", async () => {
    let login = signedOut;
    let marker = "0";
    let checks = 0;
    const pi = await load({
      argv: PLAIN_START,
      loginMarker: () => marker,
      readLoginStatus: async () => { checks++; return login(); },
    });
    pi.start();
    await sleep(40);
    assert.deepEqual([checks, pi.registered], [1, []], "claude is not asked again before something changed");
    login = async () => ({ ok: true, plan: "pro" });
    marker = "1";
    await pi.until(() => pi.notices.length > 0);
    assert.deepEqual(pi.registered, [MODEL_IDS]);
  });

  it("keeps looking for a sign-in after a check that failed", async () => {
    const answers: LoginStatus[] = [{ ok: false, reason: "busy", failed: true }, { ok: true, plan: "pro" }];
    let checks = 0;
    const pi = await load({
      argv: PLAIN_START,
      loginMarker: () => String(checks),
      readLoginStatus: async () => answers[checks++]!,
    });
    pi.start();
    await pi.until(() => pi.notices.length > 0);
    assert.deepEqual(pi.registered, [MODEL_IDS]);
  });

  it("forgets the models after a sign-out", async () => {
    const cache = memoryCache(KNOWN);
    const pi = await load({ argv: PLAIN_START, cache, readLoginStatus: signedOut });
    pi.start();
    await pi.until(() => cache.read().length === 0);
  });

  it("keeps the models when claude cannot say whether it is signed in", async () => {
    const cache = memoryCache(KNOWN);
    const pi = await load({ argv: PLAIN_START, cache, readLoginStatus: async () => ({ ok: false, reason: "timeout", failed: true }) });
    pi.start();
    await sleep(20);
    assert.equal(cache.read().length, 1);
  });

  for (const [name, env, hasUI] of [["an agent", { PI_SUBAGENT_CHILD: "1" }, true], ["a one-off prompt", {}, false]] as const) {
    it(`starts nothing in the background for ${name}`, async () => {
      const claude = createFakeClaude([]);
      const pi = await load({ argv: PLAIN_START, env }, claude);
      pi.start(hasUI);
      await sleep(20);
      assert.equal(claude.processes.length, 0);
    });
  }

  it("adds nothing to a session that has ended", async () => {
    let finish = (_status: LoginStatus) => {};
    const pi = await load({ argv: PLAIN_START, readLoginStatus: () => new Promise((resolve) => { finish = resolve; }) });
    pi.start();
    pi.stop();
    finish({ ok: true, plan: "pro" });
    await sleep(20);
    assert.deepEqual([pi.registered, pi.notices], [[], []]);
  });

  it("runs the user's own binary without Claude Code's tools", () => {
    const options = claudeOptions("/fake/claude", {});
    assert.deepEqual([options.pathToClaudeCodeExecutable, options.tools, options.settingSources], ["/fake/claude", [], []]);
  });
});

describe("in a Pi session", () => {
  async function startPi(replies: Reply[]) {
    const claude = createFakeClaude(replies);
    const cwd = makeTempDir("claude-sdk-live-");
    const agentDir = path.join(cwd, "agent");
    const settingsManager = SettingsManager.inMemory();
    const toolRuns: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      extensionFactories: [createExtension(dependencies(claude)), (pi: ExtensionAPI) => {
        pi.registerTool({
          name: "lookup", label: "Lookup", description: "Looks a word up",
          parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } as any,
          execute: async (_id: string, params: any) => {
            toolRuns.push(params.word);
            return { content: [{ type: "text", text: `${params.word} is a fruit` }], details: undefined };
          },
        });
      }],
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd), noTools: "builtin",
    });
    cleanup.push(() => session.dispose());
    await session.bindExtensions({ mode: "tui" });
    const model = session.modelRuntime.getModel(PROVIDER, "claude-opus-5-6");
    assert.ok(model, "the model is registered");
    await session.setModel(model);
    const chat = claude.processes.length;
    return { session, toolRuns, processes: () => claude.processes.slice(chat) };
  }

  const lookup: Reply = { tools: [{ id: "t1", name: "lookup", args: { word: "mango" } }] };

  it("runs the tool in Pi", async () => {
    const pi = await startPi([lookup, { text: "It is a fruit." }]);
    await pi.session.prompt("What is a mango?");
    assert.deepEqual(pi.toolRuns, ["mango"]);
  });

  it("shows the final answer", async () => {
    const pi = await startPi([lookup, { text: "It is a fruit." }]);
    await pi.session.prompt("What is a mango?");
    assert.equal(pi.session.getLastAssistantText(), "It is a fruit.");
  });

  it("uses one process for the whole conversation", async () => {
    const pi = await startPi([lookup, { text: "It is a fruit." }, { text: "Yes." }]);
    await pi.session.prompt("What is a mango?");
    await pi.session.prompt("Sure?");
    assert.deepEqual(pi.processes().map((entry) => entry.prompts), [["What is a mango?", "Sure?"]]);
  });

  it("continues in the same process after an abort", async () => {
    const pi = await startPi([{ text: "It is", hangs: true }, { text: "Yes." }]);
    const stop = pi.session.subscribe((event: any) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") { stop(); void pi.session.abort(); }
    });
    await pi.session.prompt("What is a mango?");
    await pi.session.prompt("Sure?");
    assert.deepEqual([pi.processes().length, pi.session.getLastAssistantText()], [1, "Yes."]);
  });
});
