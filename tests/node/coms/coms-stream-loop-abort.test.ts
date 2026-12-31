/**
 * Integration tests coordinating stream-loop-guard aborts with COMS replies (issue #1374).
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { CONSECUTIVE_LINE_THRESHOLD, registerStreamLoopGuard } from "../../../extensions/orchestrator/stream-loop-guard.js";
import { consumeStreamLoopAborted, markStreamLoopAborted, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
useTestComsHub();

type Handler = (...args: any[]) => any;
const cleanupDirs: string[] = [];
const startedPeers: Array<{ shutdown: () => Promise<void> }> = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
  for (const p of startedPeers.splice(0)) { try { await p.shutdown(); } catch { /* ignore */ } }
  for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
  resetSessionBridge({ all: true });
  for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) { if (await pred()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail("waitUntil timed out");
}

function makeWorkspace() {
  const workspace = makeTempDir("coms-stream-loop-abort-");
  cleanupDirs.push(workspace);
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
  return workspace;
}

async function startPeer(name: string, sessionId: string, project: string, cwd: string, branchReply = "") {
  const tools = new Map<string, any>(), handlers = new Map<string, Handler[]>(), messages: any[] = [];
  const flags = new Map<string, any>([["cname", name], ["project", project]]);
  let abortCalls = 0;
  const fakePi: any = {
    registerFlag() {}, getFlag: (n: string) => flags.get(n), registerTool: (t: any) => tools.set(t.name, t),
    registerCommand() {}, registerMessageRenderer() {}, getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()], setActiveTools() {},
    on: (ev: string, h: Handler) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
    sendMessage: async (m: any) => messages.push(m),
    events: { on: () => () => {}, emit() {} },
  };
  withSubagentChildEnv(undefined, () => { comsP2p(fakePi); registerStreamLoopGuard(fakePi); });
  (globalThis as any).__piConfigSessionId = sessionId;
  const ctx = {
    mode: "interactive", cwd, model: { id: "m" }, hasUI: false, abort: () => { abortCalls++; },
    ui: { notify() {}, setWidget() {}, setStatus() {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branchReply ? [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: branchReply }] } }] : [],
    },
  };
  const emit = async (ev: string, payload: any = {}) => { for (const h of handlers.get(ev) ?? []) await h(payload, ctx); };
  await emit("session_start", {});
  const shutdown = () => emit("session_shutdown", {});
  startedPeers.push({ shutdown });
  return { tools, messages, emit, getAbortCalls: () => abortCalls };
}

describe("stream-loop-guard + COMS abort coordination (#1374)", { concurrency: false }, () => {
  it("isolates abort marks and sends stream_repetition_loop_aborted (never branch text) across stopReason aborted/stop and bundles", async () => {
    markStreamLoopAborted("session-a");
    assert.equal(consumeStreamLoopAborted("session-b"), false);
    assert.equal(consumeStreamLoopAborted("session-a"), true);
    assert.equal(consumeStreamLoopAborted("session-a"), false);

    // 1. Both stopReason "aborted" and racing "stop" after stream-loop abort reply with error
    for (const stopReason of ["aborted", "stop"] as const) {
      const workspace = makeWorkspace();
      const sender = await startPeer("sender", `sla-s-${stopReason}`, `p-${stopReason}`, workspace);
      const receiver = await startPeer("receiver", `sla-r-${stopReason}`, `p-${stopReason}`, workspace, "stale branch");
      const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "work" })).details.msg_id as string;
      await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === msgId));
      await receiver.emit("agent_start", {});
      await receiver.emit("message_start", { message: { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === msgId) } });
      await receiver.emit("message_update", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD) } });
      assert.equal(receiver.getAbortCalls(), 1);
      await receiver.emit("turn_end", { message: { role: "assistant", stopReason, content: [{ type: "text", text: "looping" }] }, toolResults: [] });
      await receiver.emit("agent_end", { messages: [] });
      await waitUntil(async () => (await sender.tools.get("coms_get").execute("g", { msg_id: msgId })).details.status !== "pending");
      const reply = await sender.tools.get("coms_get").execute("g2", { msg_id: msgId });
      assert.equal(reply.details.error, "stream_repetition_loop_aborted");
      assert.equal(reply.details.response, null);
    }

    // 2. Bundled peers all receive stream_repetition_loop_aborted
    const workspace = makeWorkspace();
    const peerA = await startPeer("peer-a", "sla-pa", "p-bnd", workspace);
    const peerB = await startPeer("peer-b", "sla-pb", "p-bnd", workspace);
    const receiver = await startPeer("receiver", "sla-rb", "p-bnd", workspace, "stale");
    const m0 = (await peerA.tools.get("coms_send").execute("s0", { target: "receiver", prompt: "blk" })).details.msg_id as string;
    await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m0));
    await receiver.emit("agent_start", {});
    await receiver.emit("message_start", { message: { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m0) } });

    const b1 = (await peerB.tools.get("coms_send").execute("sb1", { target: "receiver", prompt: "p1" })).details.msg_id as string;
    const b2 = (await peerB.tools.get("coms_send").execute("sb2", { target: "receiver", prompt: "p2" })).details.msg_id as string;
    await receiver.emit("turn_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }, toolResults: [] });
    await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === b1));
    await receiver.emit("message_start", { message: { role: "custom", ...[...receiver.messages].reverse().find((m) => m?.details?.msg_id === b1) } });
    await receiver.emit("message_update", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ".\n".repeat(CONSECUTIVE_LINE_THRESHOLD) } });
    await receiver.emit("turn_end", { message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "." }] }, toolResults: [] });
    await receiver.emit("agent_end", { messages: [] });

    await waitUntil(async () => (await peerB.tools.get("coms_get").execute("g1", { msg_id: b1 })).details.status !== "pending" && (await peerB.tools.get("coms_get").execute("g2", { msg_id: b2 })).details.status !== "pending");
    assert.equal((await peerB.tools.get("coms_get").execute("g1f", { msg_id: b1 })).details.error, "stream_repetition_loop_aborted");
    assert.equal((await peerB.tools.get("coms_get").execute("g2f", { msg_id: b2 })).details.error, "stream_repetition_loop_aborted");
  });
});
