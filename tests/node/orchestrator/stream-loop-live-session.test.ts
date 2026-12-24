/**
 * Runaway replies in a real Pi session (#2088). The model is a stub server on the loopback
 * interface whose first reply never stops repeating itself.
 */
import assert from "node:assert/strict";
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

import { registerStreamLoopGuard } from "../../../extensions/orchestrator/stream-loop-guard.js";
import { sendTrackedDelivery } from "../../../extensions/shared/queued-deliveries.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const QUEUED = "Async agent finished: all tests pass";
const LOOP_LINE = "Let me check the file again.\n";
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

/** The first request gets an endless loop, the others "Done.". Collects the request bodies. */
async function startLoopingModel(onLoop: () => void) {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(body);
      const send = (content: string, finish: string | null) => response.write(
        `data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`,
      );
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (requests.length > 1) {
        send("Done.", "stop");
        response.end("data: [DONE]\n\n");
        return;
      }
      send("The answer is 42.\n", null);
      onLoop();
      const timer = setInterval(() => send(LOOP_LINE.repeat(20), null), 1);
      response.on("close", () => clearInterval(timer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

/** Prompt once, queue a message during the loop, and return what the model got afterwards. */
async function runLoop(opts: { abortClearsQueue: boolean }): Promise<string[]> {
  const cwd = makeTempDir("stream-loop-live-");
  let pi!: ExtensionAPI;
  const { requests, baseUrl } = await startLoopingModel(() => {
    sendTrackedDelivery(pi, { customType: "async-result", content: QUEUED, display: false }, { deliverAs: "followUp", triggerTurn: true });
  });
  const model = {
    id: "stub", name: "stub", reasoning: false, input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 100_000,
  };
  const agentDir = path.join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    extensionFactories: [(api: ExtensionAPI) => {
      pi = api;
      api.registerProvider("stub", { baseUrl, apiKey: "stub", api: "openai-completions", models: [model] }); // pragma: allowlist secret — fake fixture
      registerStreamLoopGuard(api);
    }],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
    model: { ...model, provider: "stub", api: "openai-completions", baseUrl } as any,
  });
  cleanup.push(() => session.dispose());
  // The interactive TUI clears the queue before it aborts.
  const abortHandler = () => { session.clearQueue(); void session.abort(); };
  await session.bindExtensions({ mode: "tui", ...(opts.abortClearsQueue ? { abortHandler } : {}) });
  await session.prompt("What is the answer?");
  await session.waitForIdle();
  const deadline = Date.now() + 5_000;
  while (requests.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  await session.waitForIdle();
  return requests.slice(1);
}

describe("runaway reply in a real session", () => {
  for (const [name, abortClearsQueue] of [["Pi keeps its queue", false], ["the terminal clears the queue", true]] as const) {
    it(`delivers a queued message once when ${name}`, async () => {
      const after = await runLoop({ abortClearsQueue });
      assert.equal(after.at(-1)?.split(QUEUED).length, 2);
    });
  }

  it("does not send the repeated text back to the model", async () => {
    const [next] = await runLoop({ abortClearsQueue: false });
    assert.ok(next!.split("Let me check the file again.").length < 10);
  });

  it("keeps the real answer for the next turn", async () => {
    const [next] = await runLoop({ abortClearsQueue: false });
    assert.match(next!, /The answer is 42\./);
  });
});
