/**
 * Guards the cached prompt prefix (#2093): scripted turns of a real Pi session, including a reload,
 * must only append to the previous provider request. A failure names the section or message that
 * changed. The model is a stub server on the loopback interface.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { clearRulesCache, registerRules } from "../../../extensions/orchestrator/rules.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { createTrailIntegration } from "../../../extensions/orchestrator/trail.js";
import { firstDifference, snapshotRequest, type RequestSnapshot } from "../../../extensions/shared/cache-miss.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const silent = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };
const ENV = ["PI_SUBAGENT_CHILD", "PI_COMS_SUPERVISED_PEER", "__PI_PARENT_SESSION_ID", "PI_OFFLINE"];
const saved = new Map(ENV.map((key) => [key, process.env[key]]));
const cleanup: Array<() => void> = [];

/** Pi reports a throwing extension and goes on, which would leave an injector out unnoticed. */
const extensionErrors: string[] = [];

let cwd: string;
beforeEach(() => {
  initTheme();
  extensionErrors.length = 0;
  for (const key of ENV) delete process.env[key];
  process.env.PI_OFFLINE = "1";
  cwd = makeTempDir("prefix-stability-");
  const topics = path.join(cwd, ".pi", "memory", "topics");
  fs.mkdirSync(topics, { recursive: true });
  fs.writeFileSync(path.join(topics, "preferences.md"), "# Preferences\n\n- [preference] Always show file paths in responses\n");
  setGlobalSettingsPath(path.join(cwd, "global-settings.json"));
  clearSettingsCache();
  clearRulesCache();
});
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  clearRulesCache();
  resetSessionBridge({ all: true });
});

/** An OpenAI-compatible server that answers every request with "Done.". */
async function startStubModel(): Promise<string> {
  const chunk = { id: "stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] };
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** A Pi session with the prompt injectors; `reload` loads them again over the same transcript. */
async function startSession() {
  const baseUrl = await startStubModel();
  const requests: RequestSnapshot[] = [];
  const prompts: string[] = [];
  let trailStart: Promise<void> = Promise.resolve();
  let trail!: ReturnType<typeof createTrailIntegration>;
  const model = {
    id: "stub", name: "stub", reasoning: false, input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1_000,
  };
  const injectors = (pi: ExtensionAPI) => {
    pi.registerProvider("stub", { baseUrl, apiKey: "stub", api: "openai-completions", models: [model] }); // pragma: allowlist secret — fake fixture
    registerRules(pi);
    trail = createTrailIntegration({
      enabled: true,
      executable: async () => { await trailStart; return true; },
      worktree: () => cwd,
      graph: () => "fresh" as const,
      run: async () => ({
        stdout: JSON.stringify({ coverage: 0.9, hits: [{ title: "auth", pointer: "src/auth.ts:12" }] }),
        stderr: "",
        code: 0,
      }),
      logger: silent,
    });
    trail.register(pi);
    pi.on("before_provider_request", (event) => {
      prompts.push(JSON.stringify((event.payload as { messages: unknown[] }).messages[0]));
      requests.push(snapshotRequest(event.payload, "stub/stub", 0)!);
    });
  };
  const agentDir = path.join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, extensionFactories: [injectors],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
    model: { ...model, provider: "stub", api: "openai-completions", baseUrl } as any,
  });
  cleanup.push(() => session.dispose());
  await session.bindExtensions({ mode: "tui", onError: (error) => { extensionErrors.push(`${error.event}: ${error.error}`); } });
  await trail.whenReady();
  return {
    requests,
    prompts,
    prompt: (text: string) => session.prompt(text),
    async reload() {
      await session.reload();
      await trail.whenReady();
    },
    /** Reload, but let Trail finish starting only when the returned function is called. */
    async reloadWithSlowTrail() {
      let release!: () => void;
      trailStart = new Promise((resolve) => { release = resolve; });
      await session.reload();
      return async () => { release(); await trail.whenReady(); };
    },
  };
}

/** The first change of each request against the one before it. */
function differences(requests: RequestSnapshot[]): Array<string | null> {
  assert.deepEqual(extensionErrors, []);
  return requests.slice(1).map((request, i) => firstDifference(requests[i]!, request));
}

describe("prompt prefix stability", () => {
  it("only appends to the request across turns", async () => {
    const session = await startSession();
    await session.prompt("Where is authentication handled in this project?");
    await session.prompt("Please review the file paths it uses");
    assert.deepEqual(differences(session.requests), [null]);
  });

  it("only appends to the request after a reload", async () => {
    const session = await startSession();
    await session.prompt("Where is authentication handled in this project?");
    await session.reload();
    await session.prompt("Please review the file paths it uses");
    assert.deepEqual(differences(session.requests), [null]);
  });

  it("only appends to the request while Trail still starts after a reload", { todo: "fixed by #2098" }, async () => {
    const session = await startSession();
    await session.prompt("Where is authentication handled in this project?");
    const finishTrailStart = await session.reloadWithSlowTrail();
    await session.prompt("Please review the file paths it uses");
    await finishTrailStart();
    await session.prompt("ok");
    assert.deepEqual(differences(session.requests), [null, null]);
  });

  it("covers the orchestrator rules", async () => {
    const session = await startSession();
    await session.prompt("Where is authentication handled in this project?");
    assert.ok(session.requests[0]!.sections.has("orchestrator_rules"));
  });

  it("covers the Trail rule", async () => {
    const session = await startSession();
    await session.prompt("Where is authentication handled in this project?");
    assert.match(session.prompts[0]!, /This project has a Trail code map/);
  });
});
