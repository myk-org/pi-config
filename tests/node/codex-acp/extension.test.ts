/** The provider in a real Pi session. `codex` is scripted: no process, network or login. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, initTheme, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { childEnvironment } from "../../../extensions/codex-acp/environment.js";
import { createExtension, type Dependencies, PROVIDER } from "../../../extensions/codex-acp/index.js";
import type { ChatModelConfig } from "../../../extensions/shared/plan-provider.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import { createFakeCodex, type Reply } from "./fake-codex.js";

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

describe("environment", () => {
  it("does not pass on API keys or the session Pi was started from", () => {
    assert.deepEqual(childEnvironment({ OPENAI_API_KEY: "x", OPENAI_BASE_URL: "x", CODEX_API_KEY: "x", CODEX_THREAD_ID: "x", CODEX_HOME: "/h", PATH: "/bin" }), { CODEX_HOME: "/h", PATH: "/bin" });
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
