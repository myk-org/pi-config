/**
 * Trail #978 runtime behavior contract: navigation gate, map layout,
 * worktree enablement, "never cold build", unindexedSearch exemptions, and child toolset.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import * as trail from "../../../extensions/orchestrator/trail.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

type TrailRun = (args: readonly string[], opts: { cwd: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string; code: number }>;
type Handler = (event: any, ctx: any) => Promise<any> | any;
type Tool = { name: string; execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }> };
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };

function mockPi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const emitted: Array<{ event: string; data: any }> = [];
  return {
    pi: {
      events: { emit(event: string, data: any) { emitted.push({ event, data }); } },
      on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
      registerTool(tool: Tool) { tools.set(tool.name, tool); },
    },
    handlers, tools, emitted,
  };
}

function runner(results: Array<{ stdout?: string; stderr?: string; code?: number }> = []) {
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const run: TrailRun = async (args, { cwd }) => {
    calls.push({ args, cwd });
    const next = results.shift() ?? {};
    return { stdout: next.stdout ?? "", stderr: next.stderr ?? "", code: next.code ?? 0 };
  };
  return { run, calls };
}

function promptOptions(options: Partial<NormalizedBuildSystemPromptOptions>): NormalizedBuildSystemPromptOptions {
  return {
    selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
    appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [], cwd: "/repo", ...options,
  } as NormalizedBuildSystemPromptOptions;
}
const promptEvent = (prompt: string, options: Partial<NormalizedBuildSystemPromptOptions> = {}) =>
  ({ messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: promptOptions(options) });



function settings(root: string, values: Record<string, unknown>) {
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(join(root, ".pi/pi-config-settings.json"), JSON.stringify(values));
}

const defaultRoot = makeTempDir("trail-behavior-default-");
let defaultSession = 0;
let globalSettingsTmp: string;
function ctx(cwd = defaultRoot, trusted = true, sessionId = `trail-behavior-${++defaultSession}`) {
  const status: Array<{ key: string; text: string | undefined }> = [];
  return { cwd, status, sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => trusted, ui: { setStatus: (key: string, text: string | undefined) => status.push({ key, text }) } };
}

const originalEnv = { child: process.env.PI_SUBAGENT_CHILD, parent: process.env.__PI_PARENT_SESSION_ID, enable: process.env.PI_TRAIL_ENABLE };
beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.__PI_PARENT_SESSION_ID;
  delete process.env.PI_TRAIL_ENABLE;
  globalSettingsTmp = makeTempDir("trail-behavior-global-");
  setGlobalSettingsPath(join(globalSettingsTmp, "pi-config-settings.json"));
  clearSettingsCache();
});
afterEach(() => {
  for (const [k, v] of [["PI_SUBAGENT_CHILD", originalEnv.child], ["__PI_PARENT_SESSION_ID", originalEnv.parent], ["PI_TRAIL_ENABLE", originalEnv.enable]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  rmSync(globalSettingsTmp, { recursive: true, force: true });
});

function register(opts: any = {}) {
  const mock = mockPi();
  const command = runner(opts.results);
  const integration = trail.createTrailIntegration({ enabled: true, executable: async () => true, worktree: () => "/repo", run: command.run, logger: silentLogger, ...opts });
  integration.register(mock.pi as any);
  return { ...mock, ...command, whenReady: integration.whenReady };
}
async function start(r: ReturnType<typeof register>, c = ctx(), reason = "startup") {
  await r.handlers.get("session_start")![0]({ reason }, c);
  await r.whenReady();
  return c;
}

describe("Trail layout, worktree enablement, never cold-builds, fresh build, and production registration", () => {

  it("never cold-builds on session_start, starts one background build on first substantive prompt (failing open), and registers all tools via registerTrail", async () => {
    const fresh = makeTempDir("trail-fresh-");
    const regRoot = makeTempDir("trail-reg-");
    try {
      const r = register();
      const c = await start(r, ctx(fresh));
      assert.equal(r.calls.length, 0);
      await r.handlers.get("before_agent_start")![0](promptEvent("yes"), c);
      assert.equal(r.calls.length, 0);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation"), c);
      await r.handlers.get("before_agent_start")![0](promptEvent("locate the authentication implementation again"), c);
      assert.equal(r.calls.filter((x) => x.args[0] === "build").length, 1);

      execFileSync("git", ["init", "-q", regRoot], { env: isolatedGitEnv() });
      settings(regRoot, { trail_enable: true });
      clearSettingsCache();
      const mock = mockPi();
      trail.registerTrail(mock.pi as any);
      await mock.handlers.get("session_start")![0]({ reason: "startup" }, { ...ctx(regRoot), mode: "print" });
      assert.deepEqual([...mock.tools.keys()].sort(), ["trail_blast_radius", "trail_file_api", "trail_find_all", "trail_find_code", "trail_refresh", "trail_repo_map", "trail_trace_calls"]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(regRoot, { recursive: true, force: true });
    }
  });
});
