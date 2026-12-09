/**
 * #1090 — owner (`assignee: "user"`) tasks are excluded from the agent workload count,
 * tagged `[you]` in drilldowns, and protected against peer `task_manage` tampering.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { collectWorkload, toDescribeDetail, workloadSectionLines, type PeerWorkloadDetail, type WorkloadTask } from "../../../extensions/coms/coms-workload.js";
import { isPeerTaskCreator } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { requestDescribe, validateDetail } from "../../../extensions/coms/coms-describe.js";
import { buildDrilldownRows } from "../../../extensions/coms/coms-drilldown.js";
import pitasks, { taskStore } from "../../../extensions/pitasks/index.js";
import { publishWorkloadSources, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const peerTask = (over: Partial<WorkloadTask> = {}): WorkloadTask => ({ id: "1", status: "pending", subject: "do it", blockedBy: [], ...over });
const detail = (over: Partial<PeerWorkloadDetail> = {}): PeerWorkloadDetail => ({ agents: [], tasks: [], crons: [], ...over });

describe("peer assignee projection & drilldown (#1090)", () => {
  it("excludes owner tasks from agent count while tagging them [you] through describe & drilldown", () => {
    const { counts, active } = collectWorkload([], [peerTask({ id: "1" }), peerTask({ id: "2", assignee: "user" })], []);
    assert.equal(counts.tasks, 1);
    assert.deepEqual(active.tasks.map((t) => t.id), ["1", "2"]);
    assert.equal(collectWorkload([], [peerTask({ id: "2", assignee: "user" })], []).counts.tasks, 0);
    assert.equal(toDescribeDetail({ agents: [], tasks: [peerTask({ id: "2", assignee: "user" })], crons: [] }).tasks[0].assignee, "user");

    assert.match(workloadSectionLines(detail({ tasks: [{ id: "2", status: "pending", subject: "owner step", blockedBy: [], assignee: "user" }] }))[1], /\[you\] owner step/);
    const rows = buildDrilldownRows({
      ok: true,
      detail: detail({ tasks: [{ id: "2", status: "pending", subject: "owner step", blockedBy: [], assignee: "user" }, { id: "3", status: "pending", subject: "agent step", blockedBy: [] }] }),
      truncated: {},
    });
    const items = rows.find((r) => r.section === "tasks")!.items;
    assert.match(items[0].row, /\[you\] owner step/);
    assert.match(items[1].row, /\[llm\] agent step/);

    const validated = validateDetail({ tasks: [{ id: "2", status: "pending", subject: "o", blockedBy: [], assignee: "user" }, { id: "3", status: "pending", subject: "l", blockedBy: [] }] });
    assert.equal(validated.detail.tasks[0]?.assignee, "user");
    assert.equal(validated.detail.tasks[1]?.assignee, undefined);
    assert.equal(isPeerTaskCreator({ type: "coms", session: "peer-1" }, "peer-1"), true);
    assert.equal(isPeerTaskCreator({ type: "local", session: "" }, ""), false);
  });
});

describe("coms-p2p peer task boundaries (#1090)", { concurrency: false }, () => {
  let workspace: string | undefined;
  let replyServer: net.Server | undefined;
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    if (replyServer) { await new Promise<void>((r) => replyServer!.close(() => r())).catch(() => {}); replyServer = undefined; }
    resetSessionBridge({ all: true });
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    workspace = undefined;
  });

  async function bootLivePeer() {
    workspace = makeTempDir("coms-assignee-");
    const comsDir = join(workspace, "coms");
    mkdirSync(join(workspace, ".pi"));
    writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
    cleanups.push(withIsolatedComsEnv(comsDir));

    const prevSub = process.env.PI_SUBAGENT_CHILD, prevTasks = process.env.PI_TASKS;
    process.env.PI_SUBAGENT_CHILD = "0";
    process.env.PI_TASKS = "off";
    try {
      const sessionId = "peer-assignee";
      const pitasksHandlers = new Map<string, Function>();
      pitasks({ on: (n: string, fn: Function) => pitasksHandlers.set(n, fn), registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on: () => () => {}, emit() {} } } as any);
      cleanups.push(() => pitasksHandlers.get("session_shutdown")?.());
      await pitasksHandlers.get("session_start")!({ reason: "new" }, { ui: { setWidget() {} }, sessionManager: { getSessionId: () => sessionId } });
      publishWorkloadSources({ agents: () => [], crons: () => [] }, sessionId);

      const runtime = createComsPeerRuntime(
        { registerFlag() {}, getFlag: (f: string) => (f === "cname" ? "peer-a" : undefined), registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {}, on() {}, sendMessage() {}, events: { on() {}, emit() {} } } as any,
        { deferred: true, comsDir, sessionId, allowSubagentChild: true, registerSignalHandlers: false },
      );
      cleanups.push(() => { resetSessionBridge({ sessionKey: sessionId, slot: "workload" }); return runtime.stop(); });
      const self = await runtime.start({ cwd: workspace, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId } } as any);
      return { endpoint: self!.endpoint as string, workspace };
    } finally {
      if (prevSub === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSub;
      if (prevTasks === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prevTasks;
    }
  }

  async function sendTaskManage(targetEndpoint: string, dir: string, envelope: Record<string, any>): Promise<any> {
    if (replyServer) { await new Promise<void>((r) => replyServer!.close(() => r())).catch(() => {}); replyServer = undefined; }
    const replySock = join(dir, `reply-${Math.random().toString(36).slice(2, 8)}.sock`);
    const responseP = new Promise<any>((res) => {
      replyServer = net.createServer((sock) => {
        let buf = "";
        sock.on("data", (c) => {
          buf += c.toString("utf-8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const parsed = JSON.parse(buf.slice(0, nl));
          sock.end(JSON.stringify({ type: "ack", msg_id: parsed.msg_id, status: "ok" }) + "\n");
          res(parsed);
        });
      });
    });
    await new Promise<void>((r) => replyServer!.listen(replySock, () => r()));
    await new Promise<void>((res, rej) => {
      const client = net.createConnection({ path: targetEndpoint }, () => client.write(JSON.stringify({ type: "task_manage", msg_id: "tm-1", sender_endpoint: replySock, sender_name: "attacker", hops: 0, timestamp: new Date().toISOString(), ...envelope }) + "\n"));
      client.on("data", () => { client.end(); res(); }).once("error", rej);
    });
    return responseP;
  }

  it("projects assignee on describe and blocks local-task hijacking, user-task completion/reassignment, and completedBy/completionNote spoofing", async (t) => {
    if (process.platform === "win32") return t.skip("unix sockets only");
    const { endpoint, workspace: dir } = await bootLivePeer();

    const localOwner = taskStore.create("owner step", "", { type: "local", origin: "user", session: "", project: "" }, undefined, undefined, "user");
    const comsOwner = taskStore.create("coms owner step", "", { type: "coms", origin: "peer", session: "peer-sid", project: "" }, undefined, undefined, "user");
    const comsAgent = taskStore.create("agent step", "", { type: "coms", origin: "peer", session: "peer-sid", project: "" });

    // Live describe projects assignee
    const desc = await requestDescribe(endpoint, { timeoutMs: 1_500 });
    assert.equal(desc.ok, true);
    if (desc.ok) {
      assert.deepEqual(desc.detail.tasks.map((x) => [x.subject, x.assignee]), [["owner step", "user"], ["coms owner step", "user"], ["agent step", "llm"]]);
    }

    // Empty-session update/delete against local tasks rejected
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "", action: "update", task_id: localOwner.id, fields: { subject: "hijack" } })).error), /ownership_denied/);
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "", action: "delete", task_id: localOwner.id })).error), /ownership_denied/);

    // Direct & two-step completion/reassignment of user-assigned coms task rejected
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "peer-sid", action: "update", task_id: comsOwner.id, fields: { status: "completed" } })).error), /only the user/);
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "peer-sid", action: "update", task_id: comsOwner.id, fields: { assignee: "llm" } })).error), /only the user/);
    assert.equal(taskStore.get(comsOwner.id)?.assignee, "user");

    // Spoofing completedBy or completionNote on agent task rejected
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "peer-sid", action: "update", task_id: comsAgent.id, fields: { status: "completed", completedBy: "user" } })).error), /only the user/);
    assert.match(String((await sendTaskManage(endpoint, dir, { sender_session: "peer-sid", action: "update", task_id: comsAgent.id, fields: { status: "completed", completionNote: "forged" } })).error), /only the user/);
    assert.equal(taskStore.get(comsAgent.id)?.status, "pending");
  });
});
