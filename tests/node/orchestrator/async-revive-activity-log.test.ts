/**
 * Unit tests for #1417: `/async` agent revive (`r`) and unified live Activity Log (`1`/`2`).
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatAsyncStatusPlainText, openAsyncStatusOverlay, type AsyncStatusJobView } from "../../../extensions/orchestrator/async-status-ui.js";
import {
  OverlayActivityView,
  activityFilterLabel,
  collectAsyncActivityEvents,
  filterActivityEvents,
  nextActivityFilter,
  type ActivityEvent,
} from "../../../extensions/orchestrator/overlay-activity-log.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { markNeedsReview, recordReviewerResult } from "../../../extensions/orchestrator/pi-config-review-state.js";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const makeJob = (overrides: Partial<AsyncStatusJobView> & { id: string }): AsyncStatusJobView => ({
  agent: "worker", name: `job-${overrides.id}`, task: `do ${overrides.id}`, status: "running", startedAt: 1_700_000_000_000, ...overrides,
});

function makeUiHarness(scripts: string[][], width = 100) {
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  const frames: string[][] = [];
  let opened = 0;
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    const idx = opened++;
    frames[idx] = [];
    return fakeCustom(factory, scripts[idx] ?? ["close"], {
      onOpen: (comp) => frames[idx].push((comp.render?.(width) ?? []).join("\n")),
      onKey: (_k, _d, comp) => frames[idx].push((comp.render?.(width) ?? []).join("\n")),
    });
  }) satisfies ExtensionUIContext["custom"];
  return {
    notifications, frames, openedCount: () => opened,
    ctx: fakeCommandCtx({ notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }), custom }),
  };
}

describe("/async revive & Activity Log (#1417)", () => {
  it("dispatches `r` / Kitty CSI-u revive on finished jobs, refuses active jobs, and filters multi-selection", async () => {
    const revived: string[] = [];
    const h = makeUiHarness([["r", "j", "\x1b[114u", "close"]]);
    await openAsyncStatusOverlay(h.ctx, {
      listJobs: () => [makeJob({ id: "live", status: "running" }), makeJob({ id: "done", status: "failed", durationMs: 1200 })],
      killJob: () => ({ killed: [], errors: [] }),
      reviveJob: (j) => { revived.push(j.id); return { ok: true, id: `new-${j.id}`, message: `Revived ${j.name}` }; },
      formatDuration: (ms) => `${ms}ms`,
    });
    assert.deepEqual(revived, ["done"]);
    assert.equal(h.notifications[0].level, "warning");
    assert.match(h.notifications[1].message, /Revived job-done/);

    // Multi-selection revives only eligible finished jobs
    const multiRev: string[] = [];
    const hMulti = makeUiHarness([[" ", "j", " ", "r", "close"]]);
    await openAsyncStatusOverlay(hMulti.ctx, {
      listJobs: () => [makeJob({ id: "a", status: "running" }), makeJob({ id: "b", status: "failed", durationMs: 1000 })],
      killJob: () => ({ killed: [], errors: [] }),
      reviveJob: (j) => { multiRev.push(j.id); return { ok: true, id: `new-${j.id}` }; },
      formatDuration: (ms) => `${ms}ms`,
    });
    assert.deepEqual(multiRev, ["b"]);
  });

  it("revives non-persisted jobs with output.log context (preventing duplicate/post-restart revives) and resumes persisted session IDs safely", async () => {
    const tmp = makeTempDir("async-revive-");
    tempDirs.push(tmp);
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerCommand() {}, registerTool() {}, registerMessageRenderer() {},
      events: { on: () => () => {}, emit() {} }, sendMessage() {},
    } as unknown as ExtensionAPI;

    const spawnedConfigs: any[] = [];
    const fakeSpawn = ((_cmd: string, args: string[]) => {
      spawnedConfigs.push(JSON.parse(readFileSync(args[args.length - 1], "utf-8")));
      return Object.assign(new EventEmitter(), { pid: 99999, stderr: Object.assign(new EventEmitter(), { pipe() {} }) });
    }) as any;

    const workerAgent = { name: "worker", description: "w", systemPrompt: "", source: "package" as const, filePath: "/fake/worker.md" };
    const reviewerAgent = { name: "code-reviewer-quality", description: "r", systemPrompt: "", source: "package" as const, filePath: "/fake/rev.md" };
    const reg = registerAsyncAgents(pi, () => {}, { spawnProcess: fakeSpawn, discoverAgents: () => ({ agents: [workerAgent, reviewerAgent] }) });

    let activeParentSessionId = "orig-parent-sess";
    const startSession = () => { for (const fn of handlers.get("session_start") ?? []) fn({}, { cwd: tmp, hasUI: false, sessionManager: { getSessionId: () => activeParentSessionId, getCwd: () => tmp } }); };
    startSession();

    // 1. Ephemeral job revive recovers output.log, stays --no-session, and blocks duplicate/post-restart revive
    const first = reg.spawnAsyncAgent("worker", "Fix widget", tmp, [workerAgent], { name: "ui-fixer", taskId: "42", persistSession: false });
    assert.equal((await reg.reviveAsyncJob(first.id)).ok, false);
    const wDir = join(tmp, ".pi", "tmp", first.id);
    mkdirSync(wDir, { recursive: true });
    writeFileSync(join(wDir, "output.log"), `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Inspected overlay.ts" } })}\n`);
    reg.killAsyncAgent(first.id, "user");

    const rev1 = await reg.reviveAsyncJob(first.id);
    assert.equal(rev1.ok, true);
    assert.match(spawnedConfigs[1].task, /Fix widget.*Inspected overlay\.ts/s);
    assert.equal(spawnedConfigs[1].piArgs.includes("--no-session"), true);
    assert.equal((await reg.reviveAsyncJob(first.id)).ok, false);

    if (rev1.ok) reg.killAsyncAgent(rev1.id, "user");
    for (const fn of handlers.get("session_shutdown") ?? []) fn({});
    startSession();
    assert.equal((await reg.reviveAsyncJob(first.id)).ok, false);

    // 2. Persisted session resumes original session ID even after live parent session changes & guards concurrent revives
    const p1 = reg.spawnAsyncAgent("worker", "P1", tmp, [workerAgent], { persistSession: true });
    const p2 = reg.spawnAsyncAgent("worker", "P2", tmp, [workerAgent], { persistSession: true });
    reg.killAsyncAgent(p1.id, "user");
    reg.killAsyncAgent(p2.id, "user");
    activeParentSessionId = "new-parent-sess";

    const rp1 = await reg.reviveAsyncJob(p1.id);
    assert.equal(rp1.ok, true);
    const origSess = spawnedConfigs[2].piArgs[spawnedConfigs[2].piArgs.indexOf("--session-id") + 1];
    const revSess = spawnedConfigs[4].piArgs[spawnedConfigs[4].piArgs.indexOf("--session-id") + 1];
    assert.equal(revSess, origSess);
    assert.equal(spawnedConfigs[4].piArgs.includes("--no-session"), false);
    assert.equal((await reg.reviveAsyncJob(p2.id)).ok, false);

    // 3. Auto-persisted reviewer records persistSession: true in session.json
    markNeedsReview(tmp);
    recordReviewerResult(tmp, "code-reviewer-quality", 2);
    const revJob = reg.spawnAsyncAgent("code-reviewer-quality", "Cycle 2", tmp, [reviewerAgent]);
    assert.equal(JSON.parse(readFileSync(join(tmp, ".pi", "tmp", revJob.id, "session.json"), "utf-8")).persistSession, true);
  });

  it("collects/filters Activity events, switches Roster/Activity tabs, supports search/follow/narrow-width, and falls back to plain text", async () => {
    const dir = makeTempDir("activity-collect-");
    tempDirs.push(dir);
    writeFileSync(join(dir, "output.log"), [
      JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } }),
      JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: true, result: { content: [{ text: "exit 1" }] } }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "All done" }] } }),
      JSON.stringify({ type: "agent_end" }),
    ].join("\n") + "\n");

    const job = makeJob({ id: "j1", status: "complete", workerDir: dir, durationMs: 5000 });
    const events = collectAsyncActivityEvents([job]);
    assert.equal(filterActivityEvents(events, "errors", "").length, 1);
    assert.equal(filterActivityEvents(events, "tools", "").length, 1);
    assert.equal(filterActivityEvents(events, "messages", "").length, 1);
    assert.equal(filterActivityEvents(events, "all", "npm test").length, 1);

    // Roster <-> Activity tabs & detail drilldown
    const h = makeUiHarness([["\x1b[50u"], ["f", "f", "\r"], ["\x1b"], ["\x1b[49u"], ["close"]]);
    await openAsyncStatusOverlay(h.ctx, { listJobs: () => [job], killJob: () => ({ killed: [], errors: [] }), formatDuration: (ms) => `${ms}ms` });
    assert.equal(h.openedCount(), 5);
    assert.match(h.frames[1][0], /\[2\] Activity/);
    assert.match(h.frames[2][0], /job-j1/);
    assert.match(h.frames[3][0], /filter: Tools/);

    // OverlayActivityView search, follow toggle, narrow width, single listEvents call
    const sampleEvents: ActivityEvent[] = [
      { id: "e1", timestamp: 1_700_000_001_000, sourceId: "j1", sourceLabel: "alpha", category: "lifecycle", summary: "started" },
      { id: "e2", timestamp: 1_700_000_003_000, sourceId: "j2", sourceLabel: "beta-long", category: "error", summary: "✗ pytest failed" },
    ];
    let listCalls = 0, result: any = null;
    const followStates: boolean[] = [];
    const view = new OverlayActivityView(fakeTui(), fakeTheme(), fakeKeybindings(), {
      title: "Async", listEvents: () => { listCalls++; return sampleEvents; }, onFollowChange: (f) => followStates.push(f), pollMs: 60_000,
    }, (r) => { result = r; });
    for (const width of [40, 100]) for (const line of view.render(width)) assert.ok(visibleWidth(line) <= width);
    view.handleInput(" "); assert.equal(followStates.at(-1), false);
    view.handleInput(" "); assert.equal(followStates.at(-1), true);
    view.handleInput("k"); assert.equal(followStates.at(-1), false);
    for (const k of ["/", "\x1b[98u", "e", "t", "x", "\x7f", "\r", "\r"]) view.handleInput(k);
    assert.deepEqual(result, { type: "inspect", event: sampleEvents[1] });
    assert.equal(listCalls, 1);
    assert.equal(nextActivityFilter("messages"), "all");
    assert.equal(activityFilterLabel("messages"), "Messages");
    view.dispose();

    // Non-UI plain text fallback
    const plainNotes: string[] = [];
    await openAsyncStatusOverlay(fakeCommandCtx({ notify: (m: string) => plainNotes.push(m) }, { hasUI: false }), { listJobs: () => [job], killJob: () => ({ killed: [], errors: [] }), formatDuration: (ms) => `${ms}ms` });
    assert.equal(/\x1b\[/.test(plainNotes[0]), false);
    assert.equal(formatAsyncStatusPlainText([]), "No async agents running or recently completed.");
  });
});
