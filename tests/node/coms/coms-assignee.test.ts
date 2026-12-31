/**
 * #1090 — owner (`assignee: "user"`) tasks are excluded from the agent workload count,
 * tagged `[you]` in drilldowns, and protected against peer `task_manage` tampering.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import pitasks, { taskStore } from "../../../extensions/pitasks/index.js";
import { publishWorkloadSources, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
const { getHub } = useTestComsHub();

describe("coms-p2p peer task boundaries (#1090)", { concurrency: false }, () => {
  let workspace: string | undefined;
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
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
      await runtime.start({ cwd: workspace, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId } } as any);
      return { sessionId };
    } finally {
      if (prevSub === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSub;
      if (prevTasks === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prevTasks;
    }
  }

  async function sendTaskManage(targetSessionId: string, envelope: Record<string, any>): Promise<any> {
    let resolveReply!: (v: any) => void;
    const responseP = new Promise<any>((res) => { resolveReply = res; });
    const probeSid = `probe-tm-${Math.random().toString(36).slice(2, 8)}`;
    const probe = await getHub().registerPeer({
      sessionId: probeSid,
      name: `probe-${probeSid.slice(-4)}`,
      project: "default",
      rpcHandlers: {
        reply: async (params) => {
          resolveReply(params);
          return { ok: true };
        },
      },
    });
    cleanups.push(() => probe.close());
    await getHub().server.hub.callPeerRpc(targetSessionId, "coms", "task_manage", {
      type: "task_manage",
      msg_id: "tm-1",
      sender_endpoint: probe.endpoint,
      sender_name: "attacker",
      hops: 0,
      timestamp: new Date().toISOString(),
      ...envelope,
    });
    return responseP;
  }

  it("blocks local-task hijacking, user-task completion/reassignment, and completedBy/completionNote spoofing", async () => {
    const { sessionId } = await bootLivePeer();

    const localOwner = taskStore.create("owner step", "", { type: "local", origin: "user", session: "", project: "" }, undefined, undefined, "user");
    const comsOwner = taskStore.create("coms owner step", "", { type: "coms", origin: "peer", session: "peer-sid", project: "" }, undefined, undefined, "user");
    const comsAgent = taskStore.create("agent step", "", { type: "coms", origin: "peer", session: "peer-sid", project: "" });

    // Empty-session update/delete against local tasks rejected
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "", action: "update", task_id: localOwner.id, fields: { subject: "hijack" } })).error), /ownership_denied/);
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "", action: "delete", task_id: localOwner.id })).error), /ownership_denied/);

    // Direct & two-step completion/reassignment of user-assigned coms task rejected
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "peer-sid", action: "update", task_id: comsOwner.id, fields: { status: "completed" } })).error), /only the user/);
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "peer-sid", action: "update", task_id: comsOwner.id, fields: { assignee: "llm" } })).error), /only the user/);
    assert.equal(taskStore.get(comsOwner.id)?.assignee, "user");

    // Spoofing completedBy or completionNote on agent task rejected
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "peer-sid", action: "update", task_id: comsAgent.id, fields: { status: "completed", completedBy: "user" } })).error), /only the user/);
    assert.match(String((await sendTaskManage(sessionId, { sender_session: "peer-sid", action: "update", task_id: comsAgent.id, fields: { status: "completed", completionNote: "forged" } })).error), /only the user/);
    assert.equal(taskStore.get(comsAgent.id)?.status, "pending");
  });
});
