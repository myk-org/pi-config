/**
 * Sync runs through the real async wiring (#1121).
 *
 * The registry tests cover the bookkeeping; these drive `registerAsyncAgents` itself so
 * the surfaces that render or stop sync agents — footer slot, pidash emit, the
 * `/async-status` overlay and session shutdown — are exercised, not assumed.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import {
  abortAllSyncAgentRuns,
  beginSyncAgentRun,
  listSyncAgentRuns,
  listSyncAgentRunsWithFinished,
  notifySyncAgentRunsChanged,
  syncAgentRunCount,
} from "../../../extensions/orchestrator/sync-agent-runs.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { fakeCustom } from "../helpers/fake-extension-ctx.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("sync-agent-runs-wiring-home-"));
  setGlobalSessionId("sync-agent-runs-wiring-test");
});
after(() => {
  restoreHome?.();
});

function harness() {
  const cwd = makeTempDir("sync-runs-wiring-");
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const events = new EventEmitter();
  const statuses = new Map<string, string | undefined>();

  const ui = (custom: ExtensionUIContext["custom"]) => ({
    theme: { fg: (_: string, value: string) => value },
    setStatus: (key: string, value: string | undefined) => { statuses.set(key, value); },
    custom,
    notify() {},
  });
  const ctx = {
    cwd,
    mode: "tui",
    hasUI: true,
    ui: ui((<T,>(factory: any) => fakeCustom(factory, ["close"])) satisfies ExtensionUIContext["custom"]),
    sessionManager: { getCwd: () => cwd, getSessionId: () => "test" },
  };

  const pi = {
    on(event: string, handler: (event: unknown, ctx: any) => void) {
      (handlers.get(event) ?? handlers.set(event, []).get(event)!).push(handler);
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) { commands.set(name, command); },
    registerTool() {},
    registerMessageRenderer() {},
    sendMessage() {},
    events,
  };
  withSubagentChildEnv(undefined, () => {
    registerAsyncAgents(pi as any, () => {}, {
      spawnProcess: fakeSpawnProcess(),
      discoverAgents: () => ({ agents: [fakeAgent("worker")] }),
    });
  });
  assert.ok(handlers.get("session_start")?.length);
  handlers.get("session_start")![0]({}, ctx);

  const pidash = () => {
    const seen: any[] = [];
    const listener = (data: unknown) => { seen.push(data); };
    events.on("pidash:async-status", listener);
    // Every registry change repaints; a throwaway run is the cheapest trigger that does
    // not need a real child process. It emits twice (begin, end), so take the last one.
    const probe = beginSyncAgentRun({ agent: "worker", task: "probe", cwd });
    probe.end(true);
    events.off("pidash:async-status", listener);
    return seen[seen.length - 1];
  };

  return {
    cwd,
    events,
    /** The footer slot as last written. */
    footer: () => statuses.get("2-async"),
    shutdown: () => handlers.get("session_shutdown")![0]({}, ctx),
    pidash,
    /**
     * Render the /async-status overlay. `onOpen` sees every component it opens, in order
     * (list first, then the detail when the keys navigate into a row).
     */
    async openAsyncStatus(
      keys: readonly string[] = ["close"],
      onOpen?: (component: any, opened: number) => void,
    ) {
      let frame: string[] = [];
      let opened = 0;
      const capturing = (<T,>(factory: any) =>
        fakeCustom(factory, keys, {
          onOpen: (component: any) => {
            opened += 1;
            if (opened === 1) frame = component.render(160).map((line: string) => line.trimEnd());
            onOpen?.(component, opened);
          },
        })) satisfies ExtensionUIContext["custom"];
      await commands.get("async")!.handler("", { ...ctx, ui: ui(capturing) });
      return frame;
    },
  };
}

describe("sync runs in the async surfaces", () => {

  it("a pidash kill never reaches a sync run — the browser has no sync kill button", () => {
    const h = harness();
    const run = beginSyncAgentRun({ agent: "code-reviewer-wiring", task: "t", cwd: h.cwd });
    let aborts = 0;
    run.setAbort(() => { aborts++; });

    h.events.emit("pidash:async-kill", run.id);
    h.events.emit("pidash:async-kill", "code-reviewer-wiring");
    assert.equal(aborts, 0, "an async-name kill must not stop a sync child");
    assert.equal(syncAgentRunCount(), 1);
    abortAllSyncAgentRuns();
  });

  it("an agent moved to the background is an async agent for the footer and pidash, with its live output", () => {
    const h = harness();
    const reports: string[] = [];
    h.events.on("pidash:moved-agent", ({ action, payload }: any) => {
      reports.push([action, payload.id, payload.event?.assistantMessageEvent?.delta ?? payload.event?.type ?? payload.success ?? payload.agent].join(" "));
    });
    let moved = false;
    const waited = beginSyncAgentRun({ agent: "waited", task: "t", cwd: h.cwd });
    const run = beginSyncAgentRun({ agent: "worker", task: "t", cwd: h.cwd, isMoved: () => moved });
    const stopped: string[] = [];
    waited.setAbort(() => { stopped.push("waited"); });
    run.setAbort(() => { stopped.push("worker"); });
    run.appendOutput("before");
    run.emitEvent({ type: "tool_execution_start" });
    assert.deepEqual(reports, [], "an agent that the turn waits for is not reported");

    moved = true;
    notifySyncAgentRunsChanged();
    run.emitEvent({ type: "tool_execution_end" });
    run.setOutput("before and after");
    assert.equal(h.footer(), "⏳ 2 agents (1 async)");
    assert.deepEqual(h.pidash().jobs.map((job: any) => `${job.name} ${job.mode}`), ["waited sync", "worker async"]);

    // A new connection to the hub starts from nothing.
    h.events.emit("pidash:request-async-status");
    h.events.emit("pidash:async-kill", run.id.slice(0, -1));
    assert.deepEqual(stopped, [], "the start of an id is not the id");
    h.events.emit("pidash:async-kill", "all");
    assert.deepEqual(stopped, ["worker"]);
    assert.equal(reports.at(-1), `event ${run.id} before and after`, "it runs until its process is gone");
    run.end(false);
    assert.deepEqual(reports, [
      `register ${run.id} worker`, `event ${run.id} before`, `event ${run.id} tool_execution_end`, `event ${run.id}  and after`,
      `register ${run.id} worker`, `event ${run.id} before and after`, `complete ${run.id} false`,
    ]);
    abortAllSyncAgentRuns();
  });

  it("the overlay kill stops the selected sync row by id and keeps the row until exit", async () => {
    const h = harness();
    const run = beginSyncAgentRun({ agent: "worker", task: "stop me", cwd: h.cwd });
    let aborts = 0;
    run.setAbort(() => { aborts++; });

    await h.openAsyncStatus(["x", "close"]);
    assert.equal(aborts, 1, "x must reach the sync abort handle");
    assert.equal(syncAgentRunCount(), 0);
    // The child is still alive, so the row stays — and end() takes it away.
    assert.deepEqual(listSyncAgentRuns().map((r) => `${r.id}:${r.status}`), [`${run.id}:failed`]);
    run.end(false);
    assert.deepEqual(listSyncAgentRuns(), []);
    abortAllSyncAgentRuns();
  });

  it("session shutdown stops live sync runs before clearing them", () => {
    const h = harness();
    const run = beginSyncAgentRun({ agent: "worker", task: "t", cwd: h.cwd });
    let aborts = 0;
    run.setAbort(() => { aborts++; });

    h.shutdown();
    assert.equal(aborts, 1, "a sync child must not outlive the session");
    assert.deepEqual(listSyncAgentRuns(), []);
    assert.deepEqual(listSyncAgentRunsWithFinished(), []);
  });
});
