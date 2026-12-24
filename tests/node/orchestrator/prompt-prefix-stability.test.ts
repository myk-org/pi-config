/**
 * Guards the cached prompt prefix (#2093): scripted turns, including a reload, must only append to
 * the previous request. A failure names the section or message that changed.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { clearRulesCache, registerRules } from "../../../extensions/orchestrator/rules.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { createTrailIntegration } from "../../../extensions/orchestrator/trail.js";
import { firstDifference, snapshotRequest, type RequestSnapshot } from "../../../extensions/shared/cache-miss.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const silent = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };
const ENV = ["PI_SUBAGENT_CHILD", "PI_COMS_SUPERVISED_PEER", "__PI_PARENT_SESSION_ID"];
const saved = new Map(ENV.map((key) => [key, process.env[key]]));

let cwd: string;
beforeEach(() => {
  for (const key of ENV) delete process.env[key];
  cwd = makeTempDir("prefix-stability-");
  setGlobalSettingsPath(path.join(cwd, "global-settings.json"));
  clearSettingsCache();
  clearRulesCache();
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  clearRulesCache();
  resetSessionBridge({ all: true });
});

/** The prompt injectors of one runtime; `/reload` creates a new set over the same transcript. */
async function loadRuntime(reason: string, ctx: any) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi: any = {
    events: { emit() {}, on: () => () => {} },
    on: (event: string, fn: any) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    registerCommand() {},
    registerTool() {},
    sendMessage() {},
  };
  registerRules(pi);
  const trail = createTrailIntegration({
    enabled: true,
    executable: async () => true,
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
  const emit = async (event: string, payload: any) => {
    const results: any[] = [];
    for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, ctx));
    return results;
  };
  await emit("session_start", { reason });
  await trail.whenReady();
  return emit;
}

describe("prompt prefix stability", () => {
  it("only appends to the request across turns and a reload", async () => {
    const topics = path.join(cwd, ".pi", "memory", "topics");
    fs.mkdirSync(topics, { recursive: true });
    fs.writeFileSync(path.join(topics, "preferences.md"), "# Preferences\n\n- [preference] Always show file paths in responses\n");

    const messages: any[] = [];
    const ctx: any = {
      cwd,
      hasUI: false,
      mode: "tui",
      isProjectTrusted: () => true,
      ui: { setStatus() {} },
      sessionManager: { getSessionId: () => "prefix", buildSessionProjection: () => ({ messages }) },
    };
    let previous: RequestSnapshot | undefined;
    const turn = async (emit: Awaited<ReturnType<typeof loadRuntime>>, prompt: string) => {
      const options: any = {
        cwd, sections: {}, selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
        promptGuidelines: [], appendSystemPrompt: "", contextFiles: [], skills: [],
      };
      const results = await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: options });
      messages.push({ role: "user", content: prompt });
      for (const result of results) if (result?.message) messages.push({ role: "custom", ...result.message });
      const sections = { rules: options.promptGuidelines.join("\n"), ...options.sections };
      const system = Object.entries(sections).map(([name, text]) => `<${name}>\n${text}\n</${name}>`).join("\n\n");
      const next = snapshotRequest({ system, messages: [...messages] }, "p/m", 0)!;
      if (previous) assert.equal(firstDifference(previous, next), null, `prefix changed at "${prompt}"`);
      previous = next;
      messages.push({ role: "assistant", content: "Done." });
    };

    const first = await loadRuntime("startup", ctx);
    await turn(first, "Where is authentication handled in this project?");
    await turn(first, "Please review the file paths it uses");
    await first("session_shutdown", { reason: "reload" });
    const second = await loadRuntime("reload", ctx);
    await turn(second, "Where is authentication handled in this project?");
    await turn(second, "ok");
    assert.ok([...previous!.sections.keys()].includes("orchestrator_rules"), "the injectors must have run");
  });
});
