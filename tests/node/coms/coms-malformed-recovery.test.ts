/**
 * Integration tests coordinating malformed-response recovery with COMS agent_end (#1333).
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { registerMalformedResponseRecovery } from "../../../extensions/orchestrator/malformed-response-recovery.js";
import { registerToolArgGuard } from "../../../extensions/orchestrator/tool-arg-guard.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
useTestComsHub();

type Handler = (...args: any[]) => any;
interface PeerHarness {
  tools: Map<string, any>;
  messages: any[];
  emit: (event: string, payload?: any) => Promise<void>;
  shutdown: () => Promise<void>;
}

const cleanupDirs: string[] = [];
const startedPeers: PeerHarness[] = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
  for (const p of startedPeers.splice(0)) { try { await p.shutdown(); } catch { /* ignore */ } }
  for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
  resetSessionBridge({ all: true });
  for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) { if (await pred()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`waitUntil timed out after ${timeoutMs}ms`);
}

function makeWorkspace() {
  const workspace = makeTempDir("coms-malformed-recovery-");
  cleanupDirs.push(workspace);
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
  comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
  return workspace;
}

const malformedAssistant = () => ({ role: "assistant", stopReason: "error", rawStopReason: "MALFORMED_RESPONSE", errorMessage: "Unhandled stop reason: MALFORMED_RESPONSE" });

async function startPeer(opts: {
  name: string; sessionId: string; project: string; cwd: string;
  registerRecoveryOrder?: "orchestrator-first" | "coms-first"; maxRetries?: number;
  withToolArgGuard?: boolean;
  sendMessageImpl?: (msg: any) => Promise<void> | void;
}): Promise<PeerHarness> {
  const tools = new Map<string, any>(), handlers = new Map<string, Handler[]>(), messages: any[] = [];
  const flags = new Map<string, any>([["cname", opts.name], ["project", opts.project]]);
  const fakePi: any = {
    registerFlag() {}, getFlag: (n: string) => flags.get(n), registerTool: (t: any) => tools.set(t.name, t),
    registerCommand() {}, registerMessageRenderer() {}, getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()], setActiveTools() {},
    on: (ev: string, h: Handler) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
    sendMessage: async (m: any) => { messages.push(m); if (opts.sendMessageImpl) await opts.sendMessageImpl(m); },
    events: { on: () => () => {}, emit() {} },
  };
  withSubagentChildEnv(undefined, () => {
    const recOpts = opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : undefined;
    const registerOrchestratorGuards = () => {
      registerMalformedResponseRecovery(fakePi, recOpts);
      if (opts.withToolArgGuard) registerToolArgGuard(fakePi);
    };
    if (opts.registerRecoveryOrder === "orchestrator-first") { registerOrchestratorGuards(); comsP2p(fakePi); }
    else if (opts.registerRecoveryOrder === "coms-first") { comsP2p(fakePi); registerOrchestratorGuards(); }
    else comsP2p(fakePi);
  });
  (globalThis as any).__piConfigSessionId = opts.sessionId;
  const ctx = { cwd: opts.cwd, model: { id: "m" }, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionId: () => opts.sessionId, getBranch: () => [] } };
  const emit = async (ev: string, payload?: any) => { for (const h of handlers.get(ev) ?? []) await h(payload, ctx); };
  const peer: PeerHarness = { tools, messages, emit, shutdown: () => emit("session_shutdown", {}) };
  startedPeers.push(peer);
  await emit("session_start", {});
  return peer;
}

async function deliverInbound(peer: PeerHarness, msgId: string) {
  await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === msgId));
  const msg = [...peer.messages].reverse().find((m) => m?.details?.msg_id === msgId);
  await peer.emit("message_start", { message: { role: "custom", ...msg } });
}

describe("COMS malformed-response recovery coordination (#1333)", { concurrency: false }, () => {
  it("defers COMS finalization in both hook registration orders and isolates concurrent sessions", async () => {
    for (const order of ["orchestrator-first", "coms-first"] as const) {
      const workspace = makeWorkspace();
      const sender = await startPeer({ name: "sender", sessionId: `s-${order}`, project: `p-${order}`, cwd: workspace });
      const sibling = await startPeer({ name: "sibling", sessionId: `sib-${order}`, project: `p-${order}`, cwd: workspace, registerRecoveryOrder: order, maxRetries: 2 });
      const receiver = await startPeer({ name: "receiver", sessionId: `r-${order}`, project: `p-${order}`, cwd: workspace, registerRecoveryOrder: order, maxRetries: 2 });

      const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "status?" })).details.msg_id as string;
      await receiver.emit("agent_start", {});
      await deliverInbound(receiver, msgId);
      await sibling.shutdown();

      const errMsg = malformedAssistant();
      await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: errMsg, toolResults: [] });
      await receiver.emit("agent_end", { messages: [errMsg] });
      assert.equal(receiver.messages.filter((m) => m?.customType === "malformed-response-recovery").length, 1);
      assert.equal((await sender.tools.get("coms_get").execute("gm", { msg_id: msgId })).details.status, "pending");

      const okMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `recovered-${order}` }] };
      await receiver.emit("agent_start", {});
      await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: okMsg, toolResults: [] });
      await receiver.emit("agent_end", { messages: [okMsg] });
      await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
      assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, `recovered-${order}`);
    }
  });

  it("finalizes immediately when recovery sendSystemNote rejects or retry limit is exhausted", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-term", project: "p-term", cwd: workspace });

    // 1. sendSystemNote rejects -> finalizes cleanly
    const rReject = await startPeer({
      name: "r-rej", sessionId: "r-rej", project: "p-term", cwd: workspace, registerRecoveryOrder: "coms-first", maxRetries: 2,
      sendMessageImpl: async (m) => { if (m?.customType === "malformed-response-recovery") throw new Error("transport closed"); },
    });
    const mRej = (await sender.tools.get("coms_send").execute("sr", { target: "r-rej", prompt: "q" })).details.msg_id as string;
    await rReject.emit("agent_start", {});
    await deliverInbound(rReject, mRej);
    await rReject.emit("agent_end", { messages: [malformedAssistant()] });
    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gr", { msg_id: mRej })).details.status === "complete");

    // 2. Retry limit exhausted -> finalizes on second malformed turn
    const rExh = await startPeer({ name: "r-exh", sessionId: "r-exh", project: "p-term", cwd: workspace, registerRecoveryOrder: "coms-first", maxRetries: 1 });
    const mExh = (await sender.tools.get("coms_send").execute("se", { target: "r-exh", prompt: "q" })).details.msg_id as string;
    await rExh.emit("agent_start", {});
    await deliverInbound(rExh, mExh);
    await rExh.emit("agent_end", { messages: [malformedAssistant()] });
    assert.equal((await sender.tools.get("coms_get").execute("gem", { msg_id: mExh })).details.status, "pending");
    await rExh.emit("agent_start", {});
    await rExh.emit("agent_end", { messages: [malformedAssistant()] });
    await waitUntil(async () => (await sender.tools.get("coms_get").execute("ge", { msg_id: mExh })).details.status === "complete");
    assert.equal(rExh.messages.filter((m) => m?.customType === "malformed-response-recovery").length, 1);
  });

  it("defers COMS finalization until tool-arg-guard retry completes in coms-first order (#1988)", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-arg-cf", project: "p-arg-cf", cwd: workspace });
    const receiver = await startPeer({
      name: "receiver",
      sessionId: "r-arg-cf",
      project: "p-arg-cf",
      cwd: workspace,
      registerRecoveryOrder: "coms-first",
      withToolArgGuard: true,
    });

    const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "run cmd" })).details.msg_id as string;
    await receiver.emit("agent_start", {});
    await deliverInbound(receiver, msgId);

    await receiver.emit("tool_execution_end", {
      toolName: "bash",
      toolCallId: "call-1",
      isError: true,
      result: 'Validation failed for tool "bash":\n  - command: missing',
    });
    const firstMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "premature" }] };
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: firstMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [firstMsg] });

    assert.equal(receiver.messages.filter((m) => m?.customType === "tool-arg-rejected").length, 1);
    assert.equal((await sender.tools.get("coms_get").execute("gp", { msg_id: msgId })).details.status, "pending");

    const retriedMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "retried-ok" }] };
    await receiver.emit("agent_start", {});
    await receiver.emit("tool_execution_end", { toolName: "bash", toolCallId: "call-2", isError: false, durationMs: 5, result: "ok" });
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: retriedMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [retriedMsg] });

    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
    assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, "retried-ok");
  });

  it("defers COMS finalization until tool-arg-guard retry completes in orchestrator-first order (#1988)", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-arg-of", project: "p-arg-of", cwd: workspace });
    const receiver = await startPeer({
      name: "receiver",
      sessionId: "r-arg-of",
      project: "p-arg-of",
      cwd: workspace,
      registerRecoveryOrder: "orchestrator-first",
      withToolArgGuard: true,
    });

    const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "run cmd" })).details.msg_id as string;
    await receiver.emit("agent_start", {});
    await deliverInbound(receiver, msgId);

    await receiver.emit("tool_execution_end", {
      toolName: "bash",
      toolCallId: "call-1",
      isError: true,
      result: 'Validation failed for tool "bash":\n  - command: missing',
    });
    const firstMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "premature" }] };
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: firstMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [firstMsg] });

    assert.equal(receiver.messages.filter((m) => m?.customType === "tool-arg-rejected").length, 1);
    assert.equal((await sender.tools.get("coms_get").execute("gp", { msg_id: msgId })).details.status, "pending");

    const retriedMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "retried-of" }] };
    await receiver.emit("agent_start", {});
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: retriedMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [retriedMsg] });

    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
    assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, "retried-of");
  });

  it("finalizes deferred COMS inbound when tool-arg-guard sendSystemNote rejects (#1988)", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-arg-err", project: "p-arg-err", cwd: workspace });
    const receiver = await startPeer({
      name: "receiver",
      sessionId: "r-arg-err",
      project: "p-arg-err",
      cwd: workspace,
      registerRecoveryOrder: "coms-first",
      withToolArgGuard: true,
      sendMessageImpl: async (m) => {
        if (m?.customType === "tool-arg-rejected") throw new Error("transport closed");
      },
    });

    const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "run cmd" })).details.msg_id as string;
    await receiver.emit("agent_start", {});
    await deliverInbound(receiver, msgId);

    await receiver.emit("tool_execution_end", {
      toolName: "bash",
      toolCallId: "call-1",
      isError: true,
      result: 'Validation failed for tool "bash":\n  - command: missing',
    });
    const firstMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fallback-reply" }] };
    await receiver.emit("agent_end", { messages: [firstMsg] });

    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
    assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, "fallback-reply");
  });

  it("keeps COMS inbound deferred when one recovery guard fails to send while the other guard still retries (#1988)", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-both", project: "p-both", cwd: workspace });
    const receiver = await startPeer({
      name: "receiver",
      sessionId: "r-both",
      project: "p-both",
      cwd: workspace,
      registerRecoveryOrder: "coms-first",
      withToolArgGuard: true,
      maxRetries: 2,
      sendMessageImpl: async (m) => {
        // Malformed-response recovery fails to send, but tool-arg-guard succeeds.
        if (m?.customType === "malformed-response-recovery") throw new Error("malformed send failed");
      },
    });

    const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "do work" })).details.msg_id as string;
    await receiver.emit("agent_start", {});
    await deliverInbound(receiver, msgId);

    await receiver.emit("tool_execution_end", {
      toolName: "bash",
      toolCallId: "call-1",
      isError: true,
      result: 'Validation failed for tool "bash":\n  - command: missing',
    });
    const errMsg = malformedAssistant();
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: errMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [errMsg] });

    assert.equal(receiver.messages.filter((m) => m?.customType === "tool-arg-rejected").length, 1);
    assert.equal((await sender.tools.get("coms_get").execute("gp", { msg_id: msgId })).details.status, "pending");

    const okMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "survived-retry" }] };
    await receiver.emit("agent_start", {});
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: okMsg, toolResults: [] });
    await receiver.emit("agent_end", { messages: [okMsg] });

    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
    assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, "survived-retry");
  });

  it("finalizes COMS inbound on a subsequent zero-tool turn_end without waiting for agent_end after flushing rejection (#1988)", async () => {
    const workspace = makeWorkspace();
    const sender = await startPeer({ name: "sender", sessionId: "s-bound", project: "p-bound", cwd: workspace });
    const receiver = await startPeer({
      name: "receiver",
      sessionId: "r-bound",
      project: "p-bound",
      cwd: workspace,
      registerRecoveryOrder: "coms-first",
      withToolArgGuard: true,
    });

    const msgId = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "check" })).details.msg_id as string;
    await receiver.emit("agent_start", {});
    await deliverInbound(receiver, msgId);

    // Rejected tool call, followed by zero-tool turn_end (defers once and commits the retry followUp)
    await receiver.emit("tool_execution_end", {
      toolName: "bash",
      toolCallId: "call-1",
      isError: true,
      result: 'Validation failed for tool "bash":\n  - command: missing',
    });
    const firstMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "premature" }] };
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: firstMsg, toolResults: [] });
    assert.equal(receiver.messages.filter((m) => m?.customType === "tool-arg-rejected").length, 1);
    assert.equal((await sender.tools.get("coms_get").execute("gp", { msg_id: msgId })).details.status, "pending");

    // Next turn runs inside the same agent loop (no agent_end yet, e.g. queued follow-up delivered)
    // and completes with zero tool calls -> must finalize at turn_end without starvation.
    const nextMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "bounded-final" }] };
    await receiver.emit("turn_start", {});
    await receiver.emit("turn_end", { type: "turn_end", turnIndex: 1, message: nextMsg, toolResults: [] });

    await waitUntil(async () => (await sender.tools.get("coms_get").execute("gw", { msg_id: msgId })).details.status === "complete");
    assert.equal((await sender.tools.get("coms_get").execute("gd", { msg_id: msgId })).details.response, "bounded-final");
  });
});
