/** The provider in a real Pi session. `claude` is scripted: no process, network or login. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { LoginStatus } from "../../../packages/pi-claude-sdk/environment.js";
import { claudeOptions, createExtension, type Dependencies, PROVIDER } from "../../../packages/pi-claude-sdk/index.js";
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

function dependencies(claude: ReturnType<typeof createFakeClaude>): Dependencies {
  return {
    env: {},
    findClaude: () => "/fake/claude",
    readLoginStatus: async (): Promise<LoginStatus> => ({ ok: true, plan: "pro" }),
    loadQuery: async () => claude.query,
  };
}

describe("registration", () => {
  async function register(overrides: Partial<Dependencies>): Promise<string[]> {
    const names: string[] = [];
    const pi = { registerProvider: (name: string) => names.push(name), on: () => {} } as unknown as ExtensionAPI;
    await createExtension({ ...dependencies(createFakeClaude([])), ...overrides })(pi);
    return names;
  }

  it("adds the provider when claude is installed with a plan login", async () => {
    assert.deepEqual(await register({}), [PROVIDER]);
  });

  for (const [name, overrides] of [
    ["claude is not installed", { findClaude: () => undefined }],
    ["claude is logged out", { readLoginStatus: async () => ({ ok: false as const, reason: "not logged in" }) }],
    ["the SDK does not load", { loadQuery: async () => { throw new Error("missing"); } }],
    ["the plan has no models", { loadQuery: async () => createFakeClaude([], []).query }],
  ] as Array<[string, Partial<Dependencies>]>) {
    it(`adds nothing when ${name}`, async () => {
      assert.deepEqual(await register(overrides), []);
    });
  }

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
