/**
 * Unit tests for LLM tool parity interfaces (#1384):
 *   - session_status (extensions/orchestrator/status.ts)
 *   - worktree_status (extensions/orchestrator/worktree.ts)
 *   - skill_adopt (extensions/orchestrator/skill-maintenance.ts)
 *   - memory_dream (extensions/orchestrator/dreaming.ts)
 *   - async_status (extensions/orchestrator/async-agents.ts)
 *
 * Run with: npx tsx --test tests/node/orchestrator/llm-tool-parity.test.ts
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { invalidateSkillMaintenanceCache, registerSkillMaintenance } from "../../../extensions/orchestrator/skill-maintenance.js";
import { registerDreaming } from "../../../extensions/orchestrator/dreaming.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { abortAllSyncAgentRuns, beginSyncAgentRun } from "../../../extensions/orchestrator/sync-agent-runs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function createFakePi(opts: { getCommands?: () => any[] } = {}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const pi = {
    registerTool: (tool: any) => { tools.set(tool.name, tool); },
    registerCommand: (name: string, cmd: any) => { commands.set(name, cmd); },
    registerMessageRenderer: () => {},
    on: (event: string, fn: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendMessage: () => {},
    events: {
      on: (channel: string, fn: (data: unknown) => void) => {
        const list = busListeners.get(channel) ?? [];
        list.push(fn);
        busListeners.set(channel, list);
        return () => {
          const cur = busListeners.get(channel);
          if (!cur) return;
          const idx = cur.indexOf(fn);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      emit: (channel: string, data: unknown) => {
        for (const fn of [...(busListeners.get(channel) ?? [])]) fn(data);
      },
    },
    ...(opts.getCommands ? { getCommands: opts.getCommands } : {}),
  } as unknown as ExtensionAPI;

  const emit = (event: string, ...args: any[]) => {
    for (const fn of handlers.get(event) ?? []) fn(...args);
  };

  return { pi, tools, commands, emit };
}

function textOf(result: any): string {
  return (result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
}

// ── skill_adopt ───────────────────────────────────────────────────────

describe("skill_adopt tool (#1384)", () => {
  const UNMARKED = "---\nname: my-skill\ndescription: Test skill\n---\n\n# My Skill\n";

  function writeSkill(cwd: string, name: string, content: string): string {
    const file = path.join(cwd, ".pi", "skills", name, "SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf-8");
    return file;
  }

  afterEach(() => {
    invalidateSkillMaintenanceCache();
  });

  it("refuses to adopt a shipped package skill", async () => {
    const cwd = makeTempDir("skill-adopt-pkg-");
    const file = writeSkill(cwd, "pkg-skill", UNMARKED);

    const { pi, tools } = createFakePi({
      getCommands: () => [
        { name: "skill:pkg-skill", source: "skill", sourceInfo: { path: file, scope: "user", origin: "package" } },
      ],
    });
    withSubagentChildEnv(undefined, () => {
      registerSkillMaintenance(pi);
    });

    const tool = tools.get("skill_adopt");
    assert.ok(tool);
    const res = await tool.execute("call-5", { action: "adopt", name: "pkg-skill" }, undefined, undefined, { cwd });
    assert.equal(res.details.ok, false);
    assert.match(textOf(res), /package skill/i);
  });
});

// ── memory_dream ──────────────────────────────────────────────────────

describe("memory_dream tool (#1384)", () => {

  it("refuses a concurrent dream while one is already in flight", async () => {
    const cwd = makeTempDir("dream-concurrent-");
    const { pi, tools } = createFakePi();
    let spawns = 0;

    withSubagentChildEnv(undefined, () => {
      registerDreaming(pi, () => {
        spawns++;
        return { id: `dream-${spawns}` };
      });
    });

    const first = await tools.get("memory_dream").execute("call-1", { action: "run" }, undefined, undefined, { cwd });
    const second = await tools.get("memory_dream").execute("call-2", { action: "run" }, undefined, undefined, { cwd });
    assert.equal(first.details.ok, true);
    assert.equal(second.details.ok, false);
    assert.equal(second.details.inFlight, true);
    assert.equal(spawns, 1);
    assert.match(textOf(second), /already running/i);
  });

  it("clears in-flight state when spawn returns an error alongside an id", async () => {
    const cwd = makeTempDir("dream-id-err-");
    const { pi, tools } = createFakePi();
    let attempt = 0;

    withSubagentChildEnv(undefined, () => {
      registerDreaming(pi, () => {
        attempt++;
        if (attempt === 1) return { id: "ghost-id", error: "runner unavailable" };
        return { id: "dream-retry" };
      });
    });

    const first = await tools.get("memory_dream").execute("call-1", { action: "run" }, undefined, undefined, { cwd });
    assert.equal(first.details.ok, false);
    assert.match(textOf(first), /runner unavailable/);

    const status = await tools.get("memory_dream").execute("call-2", { action: "status" }, undefined, undefined, { cwd });
    assert.equal(status.details.inFlight, false);

    const second = await tools.get("memory_dream").execute("call-3", { action: "run" }, undefined, undefined, { cwd });
    assert.equal(second.details.ok, true);
    assert.equal(second.details.id, "dream-retry");
  });
});

// ── async_status ──────────────────────────────────────────────────────

describe("async_status tool (#1384)", () => {
  afterEach(() => {
    abortAllSyncAgentRuns();
  });

  it("reports ambiguous id prefixes when multiple jobs match", async () => {
    const tmpDir = makeTempDir("async-status-ambig-");
    const { pi, tools, emit } = createFakePi();
    withSubagentChildEnv(undefined, () => {
      registerAsyncAgents(pi, () => {});
    });

    const h1 = beginSyncAgentRun({
      agent: "worker",
      task: "First job",
      cwd: tmpDir,
    });
    const h2 = beginSyncAgentRun({
      agent: "worker",
      task: "Second job",
      cwd: tmpDir,
    });

    // Both sync run IDs share the "sync-" prefix
    const res = await tools.get("async_status").execute("call-1", { id: "sync-" });
    assert.equal(res.details.ambiguous, true);
    assert.match(textOf(res), /Ambiguous job id prefix/i);

    h1.end(true);
    h2.end(true);
    emit("session_shutdown");
  });
});
