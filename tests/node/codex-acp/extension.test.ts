/** The provider in a real Pi session. `codex` is scripted: no process, network or login. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, initTheme, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { childEnvironment, findCodex, loginMarker } from "../../../extensions/codex-acp/environment.js";
import { createExtension, type Dependencies, PROVIDER } from "../../../extensions/codex-acp/index.js";
import { LONG_CONTEXT_WINDOW, toProviderModels } from "../../../extensions/codex-acp/models.js";
import type { ChatModelConfig } from "../../../extensions/shared/plan-provider.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import { createFakeCodex, MODELS, type Reply } from "./fake-codex.js";

useMemoryFileSystem();

const savedOffline = process.env.PI_OFFLINE;
const cleanup: Array<() => void> = [];
beforeEach(() => {
  process.env.PI_OFFLINE = "1";
  initTheme();
});
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.keptPlanLimits")];
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

function dependencies(codex: ReturnType<typeof createFakeCodex>): Partial<Dependencies> {
  let models: ChatModelConfig[] = [];
  return {
    env: {},
    argv: ["node", "pi", "--model", "codex-acp/gpt-6-luna"],
    enabled: () => true,
    longContext: () => false,
    findCodex: () => "/fake/codex",
    connect: () => codex.connect,
    loginMarker: () => "0",
    loginPollMs: 5,
    cache: { read: () => models, write: (next) => { models = next; }, clear: () => { models = []; } },
  };
}

describe("registration", () => {
  async function registered(overrides: Partial<Dependencies> = {}, codex = createFakeCodex([])) {
    const models: string[][] = [];
    await createExtension({ ...dependencies(codex), ...overrides })({
      registerProvider: (name: string, config: { models: ChatModelConfig[] }) => {
        assert.equal(name, PROVIDER);
        models.push(config.models.map((model) => model.id));
      },
      on: () => {},
      events: { on: () => () => {}, emit: () => {} },
    } as unknown as ExtensionAPI);
    return { models, codex };
  }

  it("offers a saved model with the window of the current setting", async () => {
    const cache = { ...dependencies(createFakeCodex([])).cache!, read: () => [{ ...toProviderModels(MODELS, [])[0]! }] };
    const windows: number[] = [];
    for (const longContext of [true, false]) {
      await createExtension({ ...dependencies(createFakeCodex([])), cache, longContext: () => longContext })({
        registerProvider: (_name: string, config: { models: ChatModelConfig[] }) => windows.push(config.models[0]!.contextWindow),
        on: () => {},
        events: { on: () => () => {}, emit: () => {} },
      } as unknown as ExtensionAPI);
    }
    assert.deepEqual(windows, [LONG_CONTEXT_WINDOW, 272_000]);
  });

  it("offers the visible models of the plan and stops the process", async () => {
    const { models, codex } = await registered();
    assert.deepEqual([models, codex.state.running], [[["gpt-6-luna"]], 0]);
  });

  it("adds nothing without a ChatGPT login, because an API key would be billed", async () => {
    const codex = createFakeCodex([]);
    codex.state.account = { type: "apiKey" };
    assert.deepEqual((await registered({}, codex)).models, []);
  });

  it("drops the limits kept over a reload when codex is signed out by then", async () => {
    (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.keptPlanLimits")] = {
      codex: { account: "a".repeat(64), accountSince: 0, known: { five_hour: { window: { percent: 13, resetsAt: 1 }, at: 1 } } },
    };
    const codex = createFakeCodex([]);
    codex.state.account = null;
    const reports: any[] = [];
    await createExtension(dependencies(codex))({
      registerProvider: () => {},
      on: () => {},
      events: { on: () => () => {}, emit: (_name: string, event: { payload: unknown }) => reports.push(event.payload) },
    } as unknown as ExtensionAPI);
    assert.deepEqual([reports.length, reports[0].account, reports[0].windows], [1, undefined, undefined]);
  });

  it("starts nothing when the setting is off or codex is not installed", async () => {
    for (const overrides of [{ enabled: () => false }, { findCodex: () => undefined }]) {
      const kept = { claude: {}, codex: {} };
      (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.keptPlanLimits")] = kept;
      assert.equal((await registered(overrides)).codex.state.processes, 0);
      assert.deepEqual(kept, { claude: {} }, "limits kept over a reload are dropped");
    }
  });
});

describe("models", () => {
  it("takes the limits and prices from Pi's catalog", () => {
    const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
    const [model] = toProviderModels(MODELS, [{ id: "gpt-6-luna", name: "GPT-6-Luna", cost, contextWindow: 500_000, maxTokens: 9 }]);
    assert.deepEqual([model!.name, model!.contextWindow, model!.maxTokens, model!.cost], ["GPT-6-Luna (ChatGPT plan)", 500_000, 9, cost]);
  });

  it("offers the plan's largest window when asked to", () => {
    assert.equal(toProviderModels(MODELS, [], true)[0]!.contextWindow, LONG_CONTEXT_WINDOW);
  });

  it("offers only the thinking levels the model has", () => {
    const [model] = toProviderModels(MODELS, []);
    assert.deepEqual(model!.thinkingLevelMap, { off: null, minimal: "low", low: "low", medium: null, high: "high", xhigh: null, max: null });
  });
});

describe("environment", () => {
  it("does not pass on API keys or the session Pi was started from", () => {
    assert.deepEqual(childEnvironment({ OPENAI_API_KEY: "x", OPENAI_BASE_URL: "x", CODEX_API_KEY: "x", CODEX_THREAD_ID: "x", CODEX_HOME: "/h", PATH: "/bin" }), { CODEX_HOME: "/h", PATH: "/bin" });
  });

  it("finds the codex named by PI_CODEX_BINARY", () => {
    const file = "/opt/codex/other";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", { mode: 0o755 });
    assert.equal(findCodex({ PATH: "", PI_CODEX_BINARY: file }), file);
  });

  it("notices a sign-in", () => {
    const home = "/srv/dev";
    const before = loginMarker({}, home);
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
    assert.notEqual(loginMarker({}, home), before);
  });
});

describe("in a Pi session", () => {
  async function startPi(replies: Reply[]) {
    const codex = createFakeCodex(replies);
    const cwd = "/home/dev/project";
    const agentDir = path.join(cwd, "agent");
    const settingsManager = SettingsManager.inMemory();
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, authPath: path.join(agentDir, "auth.json"),
    });
    const toolRuns: string[] = [];
    const reports: any[] = [];
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      extensionFactories: [createExtension(dependencies(codex)), (pi: ExtensionAPI) => {
        pi.events.on("ws-hub:emit-event", (event) => reports.push((event as { payload: unknown }).payload));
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
    const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, settingsManager, modelRuntime, sessionManager: SessionManager.inMemory(cwd), noTools: "builtin" });
    cleanup.push(() => session.dispose());
    await session.bindExtensions({ mode: "tui" });
    const model = session.modelRuntime.getModel(PROVIDER, "gpt-6-luna");
    assert.ok(model, "the model is registered");
    await session.setModel(model);
    return { session, toolRuns, reports, codex };
  }

  it("runs the tool in Pi and answers in one thread", async () => {
    const pi = await startPi([{ tools: [{ id: "t1", name: "lookup", args: { word: "mango" } }] }, { text: "It is a fruit." }, { text: "Yes." }]);
    await pi.session.prompt("What is a mango?");
    assert.deepEqual([pi.toolRuns, pi.session.getLastAssistantText()], [["mango"], "It is a fruit."]);
    await pi.session.prompt("Sure?");
    assert.deepEqual(pi.codex.prompts(), [["What is a mango?", "Sure?"]]);
  });

  it("reports the plan limits that come with an answer, for the signed-in account", async () => {
    const pi = await startPi([{ text: "one" }, { text: "two" }, { text: "three" }]);
    const used = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: 1_800_000_000 });
    pi.codex.state.rateLimits = { limitId: "codex", primary: used(7) };
    await pi.session.prompt("Hi");
    const { plan, active, account, windows } = pi.reports.at(-1);
    assert.deepEqual([plan, active, windows], ["codex", true, { five_hour: { percent: 7, resetsAt: 1_800_000_000_000 } }]);
    assert.match(account, /^[0-9a-f]{64}$/);
    pi.codex.state.rateLimits = { limitId: "one-model", primary: used(99) };
    await pi.session.prompt("Again");
    assert.equal(pi.reports.at(-1).windows.five_hour.percent, 7, "the limit of a single model is not the one of the plan");
    pi.codex.state.rateLimits = { limitId: "codex", secondary: { ...used(3), windowDurationMins: 10_080 } };
    await pi.session.prompt("More");
    assert.deepEqual(pi.reports.slice(-2).map((report) => Object.keys(report.windows)), [["five_hour"], ["seven_day"]], "a window that did not come again is kept");
  });
});
