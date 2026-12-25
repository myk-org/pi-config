/**
 * Unit tests for PiDash/Discord memory search & forget event bridge (#1843):
 * - Preserves topic `{#id}` when score metadata is absent
 * - Refuses to delete on loose substring fragments, returning candidate IDs instead
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import registerOrchestrator from "../../../extensions/orchestrator/index.ts";
import { useSupportedPiVersion } from "../helpers/pi-version-env.ts";

function createFakeOrchestratorPi() {
  const eventHandlers = new Map<string, Array<(data: unknown) => unknown>>();
  const lifecycleHandlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const emitted: Array<{ channel: string; data: any }> = [];
  const pi: any = {
    on: (event: string, fn: (...args: any[]) => unknown) => {
      const list = lifecycleHandlers.get(event) ?? [];
      list.push(fn);
      lifecycleHandlers.set(event, list);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerToolRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    getCommands: () => [],
    getAllTools: () => [],
    getActiveTools: () => [],
    setActiveTools: () => {},
    getSettings: () => ({}),
    sendMessage: () => {},
    sendUserMessage: () => {},
    appendEntry: () => {},
    events: {
      on(channel: string, handler: (data: unknown) => unknown) {
        const list = eventHandlers.get(channel) ?? [];
        list.push(handler);
        eventHandlers.set(channel, list);
        return () => {
          const cur = eventHandlers.get(channel) ?? [];
          const idx = cur.indexOf(handler);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      emit(channel: string, data: unknown) {
        emitted.push({ channel, data });
        for (const h of eventHandlers.get(channel) ?? []) {
          void h(data);
        }
      },
    },
  };
  registerOrchestrator(pi);
  return {
    emitted,
    async dispatch(channel: string, data: unknown) {
      const handlers = eventHandlers.get(channel) ?? [];
      for (const h of handlers) {
        await h(data);
      }
    },
    async shutdown() {
      for (const fn of lifecycleHandlers.get("session_shutdown") ?? []) {
        await fn({ reason: "quit" }, {});
      }
    },
  };
}

function seedTopicFile(cwd: string, filename: string, lines: string[]): string {
  const topicsDir = path.join(cwd, ".pi", "memory", "topics");
  fs.mkdirSync(topicsDir, { recursive: true });
  const filePath = path.join(topicsDir, filename);
  fs.writeFileSync(filePath, `# Lessons\n\n${lines.join("\n")}\n`, "utf8");
  return filePath;
}

describe("orchestrator pidash memory bridge (#1843)", () => {
  useSupportedPiVersion();

  it("preserves topic line {#id} in pidash:memory-search-request when score metadata is absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-bridge-search-"));
    const fake = createFakeOrchestratorPi();
    try {
      seedTopicFile(dir, "lessons.md", ["- [lesson] Always use explicit git add paths {#a1b2c3d4}"]);
      await fake.dispatch("pidash:memory-search-request", { cwd: dir, query: "git add", requestId: "s-1" });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:memory-search-result");
      assert.ok(evt);
      assert.equal(evt!.data.ok, true);
      assert.equal(evt!.data.requestId, "s-1");
      assert.equal(evt!.data.results[0]?.id, "a1b2c3d4");
    } finally {
      await fake.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forgets a memory entry by topic line {#id} even when score metadata is absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-bridge-forget-id-"));
    const fake = createFakeOrchestratorPi();
    try {
      const filePath = seedTopicFile(dir, "lessons.md", ["- [lesson] Keep commits signed off {#deadbeef}"]);
      await fake.dispatch("pidash:memory-forget-request", { cwd: dir, query: "deadbeef", requestId: "f-1" });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:memory-forget-result");
      assert.ok(evt);
      assert.equal(evt!.data.ok, true);
      assert.equal(evt!.data.id, "deadbeef");
      assert.doesNotMatch(fs.readFileSync(filePath, "utf8"), /Keep commits signed off/);
    } finally {
      await fake.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to auto-delete on a loose substring fragment by returning candidate IDs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-bridge-forget-loose-"));
    const fake = createFakeOrchestratorPi();
    try {
      const filePath = seedTopicFile(dir, "lessons.md", ["- [lesson] Never force push to main {#cafebabe}"]);
      await fake.dispatch("pidash:memory-forget-request", { cwd: dir, query: "force", requestId: "f-2" });

      const evt = [...fake.emitted].reverse().find((e) => e.channel === "pidash:memory-forget-result");
      assert.ok(evt);
      assert.equal(evt!.data.ok, false);
      assert.equal(evt!.data.ambiguous, true);
      assert.equal(evt!.data.candidates?.[0]?.id, "cafebabe");
      assert.match(fs.readFileSync(filePath, "utf8"), /Never force push to main/, "entry must remain intact");
    } finally {
      await fake.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
