/**
 * Unit tests for #1417: `/async` agent revive (`r`) and unified live Activity Log (`1`/`2`).
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { markNeedsReview, recordReviewerResult } from "../../../extensions/orchestrator/pi-config-review-state.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("/async revive & Activity Log (#1417)", () => {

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
});
