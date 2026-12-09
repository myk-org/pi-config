/**
 * Regression tests for COMS inbound FIFO queue drain & followUp starvation (#1226).
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface FakePi {
	tools: Map<string, any>;
	handlers: Map<string, Function>;
	messages: any[];
	runtime: ComsPeerRuntime;
	start: (event: any, ctx: any) => Promise<void>;
	shutdown: () => Promise<void>;
	ctx: any;
	registryFile: string;
	sessionId: string;
	onSendMessage?: (msg: any, opts?: any) => void;
}

const cleanupDirs: string[] = [];
const startedPeers: FakePi[] = [];
const activeServers: net.Server[] = [];
const activeSockets: net.Socket[] = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
	for (const sock of activeSockets.splice(0)) { try { sock.destroy(); } catch { /* ignore */ } }
	for (const srv of activeServers.splice(0)) { try { srv.close(); } catch { /* ignore */ } }
	for (const peer of startedPeers.splice(0)) { try { await peer.shutdown(); } catch { /* ignore */ } }
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`waitUntil timed out after ${timeoutMs}ms`);
}

function makeWorkspace() {
	const workspace = makeTempDir("coms-queue-drain-");
	cleanupDirs.push(workspace);
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	return { workspace, comsDir };
}

function makeCtx(cwd: string, sessionId: string, branchReply = "", extra: { isIdle?: () => boolean; abort?: () => void } = {}) {
	return {
		cwd, model: { id: "test-model" }, hasUI: false,
		ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		...(extra.isIdle ? { isIdle: extra.isIdle } : {}),
		...(extra.abort ? { abort: extra.abort } : {}),
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branchReply ? [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: branchReply }] } }] : [],
		},
	};
}

async function startPeer(opts: {
	name: string; sessionId: string; project: string; cwd: string; comsDir: string;
	isIdle?: () => boolean; abort?: () => void;
}): Promise<FakePi> {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const messages: any[] = [];
	const flags = new Map<string, any>([["cname", opts.name], ["project", opts.project]]);
	let runtime!: ComsPeerRuntime;
	const peer: FakePi = {
		tools, handlers, messages,
		get runtime() { return runtime; },
		start: async () => {}, shutdown: async () => {}, ctx: null, registryFile: "", sessionId: opts.sessionId,
	};
	const fakePi: any = {
		tools, handlers, messages, registerFlag: () => {}, getFlag: (n: string) => flags.get(n),
		registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, registerMessageRenderer: () => {},
		getActiveTools: () => [], getAllTools: () => [], setActiveTools: () => {},
		on: (e: string, h: Function) => handlers.set(e, h),
		sendMessage: (msg: any, sendOpts?: any) => { messages.push(msg); peer.onSendMessage?.(msg, sendOpts); },
		events: { on: () => () => {}, emit: () => {} },
	};
	withSubagentChildEnv(undefined, () => {
		runtime = createComsPeerRuntime(fakePi, { deferred: false, comsDir: opts.comsDir, sessionId: opts.sessionId, registerSignalHandlers: false });
	});
	peer.ctx = makeCtx(opts.cwd, opts.sessionId, "", { isIdle: opts.isIdle, abort: opts.abort });
	peer.start = async (ev: any, c: any) => { await handlers.get("session_start")!(ev, c); };
	peer.shutdown = async () => { await handlers.get("session_shutdown")?.(); };
	startedPeers.push(peer);
	await peer.start({}, peer.ctx);
	const self = runtime.getSelf();
	assert.ok(self?.sessionId);
	peer.registryFile = self.registryFile;
	return peer;
}

const readRegistry = (peer: FakePi): { busy?: boolean; queue_depth?: number; endpoint?: string } => JSON.parse(readFileSync(peer.registryFile, "utf-8"));

async function deliverInbound(peer: FakePi, msgId: string) {
	await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === msgId));
	const msg = [...peer.messages].reverse().find((m) => m?.details?.msg_id === msgId);
	assert.ok(msg);
	await peer.handlers.get("message_start")!({ message: { role: "custom", ...msg } });
	return msg;
}

async function emitTurnEnd(peer: FakePi, opts: { text: string; stopReason?: string; toolResults?: any[]; extraBlocks?: any[]; branchReply?: string }) {
	const message = { role: "assistant", stopReason: opts.stopReason ?? "stop", content: [{ type: "text", text: opts.text }, ...(opts.extraBlocks ?? [])] };
	await peer.handlers.get("turn_end")!({ type: "turn_end", turnIndex: 0, message, toolResults: opts.toolResults ?? [] }, makeCtx(peer.ctx.cwd, peer.sessionId, opts.branchReply ?? ""));
}

async function createHoldableSenderServer(endpoint: string, opts: { holdMsgId?: string; senderSession: string; senderName: string; cwd: string }) {
	const received: any[] = [];
	const heldAcks: Array<() => void> = [];
	const srv = net.createServer((sock) => {
		activeSockets.push(sock);
		let buf = "";
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf-8");
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			const env = JSON.parse(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
			received.push(env);
			const ack = () => { try { sock.write(JSON.stringify({ type: "ack", msg_id: env.msg_id ?? "" }) + "\n"); } catch { /* ignore */ } };
			if (opts.holdMsgId && env.type === "response" && env.msg_id === opts.holdMsgId && env.error !== "session_closed") heldAcks.push(ack);
			else ack();
		});
	});
	activeServers.push(srv);
	await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(endpoint, () => res()); });
	const sendPrompt = (receiverEndpoint: string, msgId: string, prompt: string) =>
		new Promise<any>((res, rej) => {
			const sock = net.createConnection({ path: receiverEndpoint });
			activeSockets.push(sock);
			let buf = "";
			sock.once("error", rej).once("connect", () => sock.write(JSON.stringify({
				type: "prompt", msg_id: msgId, sender_session: opts.senderSession, sender_endpoint: endpoint,
				sender_name: opts.senderName, sender_cwd: opts.cwd, hops: 0, timestamp: new Date().toISOString(), prompt,
			}) + "\n"));
			sock.on("data", (c) => {
				buf += c.toString("utf-8");
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				try { sock.destroy(); } catch { /* ignore */ }
				res(JSON.parse(buf.slice(0, nl)));
			});
		});
	return { endpoint, received, sendPrompt, releaseAll: () => { for (const a of heldAcks.splice(0)) a(); } };
}

describe("COMS inbound FIFO queue drain & followUp starvation (#1226)", () => {
	it("drains FIFO at turn_end without agent_end, skips tool/intervening turns, and ignores stale branch text", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "sa-1226", project: "p-1226", cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "sb-1226", project: "p-1226", cwd: workspace, comsDir });
		const peerC = await startPeer({ name: "peer-c", sessionId: "sc-1226", project: "p-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "sr-1226", project: "p-1226", cwd: workspace, comsDir });

		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "first" })).details.msg_id as string;
		const m2 = (await peerB.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "second" })).details.msg_id as string;
		const m3 = (await peerC.tools.get("coms_send").execute("s3", { target: "receiver", prompt: "third" })).details.msg_id as string;

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await deliverInbound(receiver, m1);

		// Intermediate tool-result & toolCall turns must not finalize m1 or drain m2
		await emitTurnEnd(receiver, { text: "step 1", stopReason: "toolUse", toolResults: [{ role: "toolResult", toolCallId: "tc-1", content: [] }], branchReply: "stale" });
		await emitTurnEnd(receiver, { text: "step 2", stopReason: "toolUse", toolResults: [], extraBlocks: [{ type: "toolCall", id: "t2", name: "read", arguments: {} }], branchReply: "stale" });
		assert.equal((await peerA.tools.get("coms_get").execute("g1-mid", { msg_id: m1 })).details.status, "pending");
		assert.equal(receiver.messages.some((m) => m?.details?.msg_id === m2), false);

		// Final turn for m1 ignores stale branchReply and drains m2
		await emitTurnEnd(receiver, { text: "reply-1", stopReason: "stop", toolResults: [], branchReply: "stale branch" });
		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "reply-1");
		assert.ok(receiver.messages.some((m) => m?.details?.msg_id === m2));
		assert.equal(readRegistry(receiver).queue_depth, 1);

		// Intervening async-agent-result turn before m2 delivery must not misattribute reply to m2
		await receiver.handlers.get("message_start")!({ message: { role: "custom", customType: "async-agent-result", details: { jobId: "async-42" }, content: "done" } });
		await emitTurnEnd(receiver, { text: "async ack", stopReason: "stop", toolResults: [] });
		assert.equal((await peerB.tools.get("coms_get").execute("g2-pre", { msg_id: m2 })).details.status, "pending");

		// Deliver and complete m2 -> drains m3 -> complete m3
		await deliverInbound(receiver, m2);
		await emitTurnEnd(receiver, { text: "reply-2", stopReason: "stop", toolResults: [] });
		await deliverInbound(receiver, m3);
		await emitTurnEnd(receiver, { text: "reply-3", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await peerC.tools.get("coms_get").execute("g3", { msg_id: m3 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "reply-2");
		assert.equal((await peerC.tools.get("coms_get").execute("g3c", { msg_id: m3 })).details.response, "reply-3");
		assert.equal(readRegistry(receiver).busy, true, "busy stays true before agent_end");
		assert.equal(readRegistry(receiver).queue_depth, 0);
	});

	it("handles user-interrupted turns (coms_send unblock + hasMixedTurn precedence) and mid-user-turn inbound arrival", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const sender = await startPeer({ name: "sender", sessionId: "su-1", project: "pu-1", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "ru-1", project: "pu-1", cwd: workspace, comsDir });

		// 1. Mid-user-turn inbound arrival does not prematurely block or falsely re-inject
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await receiver.handlers.get("message_start")!({ message: { role: "user", content: "user task" } });
		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "when free" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));
		assert.equal(Boolean((await receiver.tools.get("coms_send").execute("mid-s", { target: "sender", prompt: "ping" })).details.blocked), false);
		await receiver.handlers.get("message_start")!({ message: { role: "user", content: "user follow-up" } });
		await emitTurnEnd(receiver, { text: "user answer", stopReason: "stop", toolResults: [] });
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m1).length, 1);

		// 2. Once delivered, coms_send/broadcast block; user message unblocks & triggers hasMixedTurn re-injection
		await deliverInbound(receiver, m1);
		assert.equal((await receiver.tools.get("coms_send").execute("blk", { target: "sender", prompt: "dup" })).details.blocked, true);
		assert.equal((await receiver.tools.get("coms_broadcast").execute("blk-b", { targets: ["sender"], prompt: "dup" })).details.failed, 1);

		await receiver.handlers.get("message_start")!({ message: { role: "user", content: "hey, ping sender" } });
		const allowed = await receiver.tools.get("coms_send").execute("allow", { target: "sender", prompt: "about X" });
		assert.equal(Boolean(allowed.details.blocked), false);

		await emitTurnEnd(receiver, { text: "mixed turn", stopReason: "stop", toolResults: [] });
		assert.equal((await sender.tools.get("coms_get").execute("g-mid", { msg_id: m1 })).details.status, "pending");
		assert.ok(receiver.messages.some((m) => m?.details?.msg_id === m1 && String(m.content).includes("re-injection")));

		await deliverInbound(receiver, m1);
		await emitTurnEnd(receiver, { text: "dedicated reply", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "dedicated reply");
	});

	it("handles direct-run pre-delivery abort exhaustion + FIFO drain, and defers delivered aborts to agent_end", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "sde-a", project: "pde-1226", cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "sde-b", project: "pde-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "rde-1226", project: "pde-1226", cwd: workspace, comsDir });

		// 1. Direct-run pre-delivery abort retries once then replies aborted and drains m2
		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "A" })).details.msg_id as string;
		const m2 = (await peerB.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "B" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await receiver.handlers.get("agent_end")!({}, makeCtx(workspace, "rde-1226", "aborted 1"));
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m1).length, 2);
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await receiver.handlers.get("agent_end")!({}, makeCtx(workspace, "rde-1226", "aborted 2"));

		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.error, "aborted");

		// 2. Delivered turn abort defers from turn_end to agent_end safety net
		await deliverInbound(receiver, m2);
		await emitTurnEnd(receiver, { text: "partial B", stopReason: "aborted", toolResults: [] });
		assert.equal((await peerB.tools.get("coms_get").execute("g2-pre", { msg_id: m2 })).details.status, "pending");
		await receiver.handlers.get("agent_end")!({}, makeCtx(workspace, "rde-1226", "partial B"));
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "partial B");
		assert.equal(readRegistry(receiver).busy, false);
	});

	it("defers turn_end while mid-turn followUp steer is pending and delivers bundled same-sender replies directly", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const sender = await startPeer({ name: "sender", sessionId: "sac-s", project: "pac-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "sac-r", project: "pac-1226", cwd: workspace, comsDir });

		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "P1-BASE" })).details.msg_id as string;
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await deliverInbound(receiver, m1);

		const steerId = (await sender.tools.get("coms_send").execute("st1", { target: "receiver", prompt: "STEER-OK", steer: true })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.steer === true && m?.details?.msg_id === steerId));
		const steerMsg = receiver.messages.find((m) => m?.details?.steer === true && m?.details?.msg_id === steerId);
		assert.equal(steerMsg.details.target_msg_id, m1);

		const m2 = (await sender.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "P2" })).details.msg_id as string;
		const m3 = (await sender.tools.get("coms_send").execute("s3", { target: "receiver", prompt: "P3" })).details.msg_id as string;
		assert.equal(readRegistry(receiver).queue_depth, 2);

		// Pre-steer turn_end defers until steer delivery
		await emitTurnEnd(receiver, { text: "pre-steer draft", stopReason: "stop", toolResults: [] });
		assert.equal((await sender.tools.get("coms_get").execute("g1-pre", { msg_id: m1 })).details.status, "pending");

		await receiver.handlers.get("message_start")!({ message: { role: "custom", ...steerMsg } });
		await emitTurnEnd(receiver, { text: "P1-BASE STEER-OK", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "P1-BASE STEER-OK");

		const bundledMsg = await deliverInbound(receiver, m2);
		assert.deepEqual(bundledMsg.details.bundled_msg_ids, [m2, m3]);
		await emitTurnEnd(receiver, { text: "BUNDLE-OK", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete" && (await sender.tools.get("coms_get").execute("g3", { msg_id: m3 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "BUNDLE-OK");
		assert.equal((await sender.tools.get("coms_get").execute("g3c", { msg_id: m3 })).details.error, "bundled");
		await receiver.handlers.get("agent_end")!({ messages: [] }, receiver.ctx);
		assert.equal(readRegistry(receiver).busy, false);
	});

	it("sends bundled envelopes in sentDirectlyToSender path without losing prior or subsequent replies", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "sbn-a", project: "pbn-1226", cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "sbn-b", project: "pbn-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "rbn-1226", project: "pbn-1226", cwd: workspace, comsDir });

		const m0 = (await peerA.tools.get("coms_send").execute("s0", { target: "receiver", prompt: "blk" })).details.msg_id as string;
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await deliverInbound(receiver, m0);
		const b1 = (await peerB.tools.get("coms_send").execute("sb1", { target: "receiver", prompt: "p1" })).details.msg_id as string;
		const b2 = (await peerB.tools.get("coms_send").execute("sb2", { target: "receiver", prompt: "p2" })).details.msg_id as string;
		await emitTurnEnd(receiver, { text: "done m0", stopReason: "stop", toolResults: [] });
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === b1));
		const b1Msg = [...receiver.messages].reverse().find((m) => m?.details?.msg_id === b1);

		let delivered = false;
		peerB.onSendMessage = () => {
			if (delivered) return;
			delivered = true;
			receiver.handlers.get("message_start")!({ message: { role: "custom", ...b1Msg } });
		};
		await receiver.tools.get("coms_send").execute("direct-b", { target: "peer-b", prompt: "direct reply" });
		await emitTurnEnd(receiver, { text: "sent directly", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("gb2", { msg_id: b2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("gb2c", { msg_id: b2 })).details.error, "bundled");
		await receiver.handlers.get("agent_end")!({ messages: [] }, receiver.ctx);

		// Subsequent unrelated prompt receives only its own reply
		const m3 = (await peerB.tools.get("coms_send").execute("s3", { target: "receiver", prompt: "fresh" })).details.msg_id as string;
		await deliverInbound(receiver, m3);
		await emitTurnEnd(receiver, { text: "reply-3", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("g3", { msg_id: m3 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("g3c", { msg_id: m3 })).details.response, "reply-3");
	});

	it("notifies waiting senders on cleanShutdown(), resets state on restart, and isolates in-flight/stale finalizers", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerB = await startPeer({ name: "peer-b", sessionId: "sgen-b", project: "pgen-1226", cwd: workspace, comsDir });
		const peerC = await startPeer({ name: "peer-c", sessionId: "sgen-c", project: "pgen-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "rgen-1226", project: "pgen-1226", cwd: workspace, comsDir });
		const senderA = await createHoldableSenderServer(join(workspace, "hold-a.sock"), { holdMsgId: "msg-old-1", senderSession: "fake-a", senderName: "fake-a", cwd: workspace });

		await senderA.sendPrompt(readRegistry(receiver).endpoint!, "msg-old-1", "old work");
		const mQueued = (await peerB.tools.get("coms_send").execute("sq", { target: "receiver", prompt: "queued" })).details.msg_id as string;
		await deliverInbound(receiver, "msg-old-1");

		const oldFinalize = emitTurnEnd(receiver, { text: "old reply", stopReason: "stop", toolResults: [] });
		await waitUntil(() => senderA.received.some((e) => e.type === "response" && e.msg_id === "msg-old-1"));

		// Shut down while oldFinalize is in flight: mQueued gets session_closed, msg-old-1 does NOT
		await receiver.shutdown();
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("gq", { msg_id: mQueued })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("gqc", { msg_id: mQueued })).details.error, "session_closed");

		// Restart same closure before oldFinalize resolves
		await receiver.start({}, receiver.ctx);
		receiver.registryFile = receiver.runtime.getSelf()!.registryFile;
		assert.equal(Boolean(readRegistry(receiver).busy), false);
		assert.equal(readRegistry(receiver).queue_depth ?? 0, 0);

		const n1 = (await peerB.tools.get("coms_send").execute("sn1", { target: "receiver", prompt: "new 1" })).details.msg_id as string;
		const n2 = (await peerC.tools.get("coms_send").execute("sn2", { target: "receiver", prompt: "new 2" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === n1));

		// Release old finalizer: must neither send duplicate session_closed nor drain n2 in new session
		senderA.releaseAll();
		await oldFinalize;
		assert.equal(senderA.received.filter((e) => e.type === "response" && e.msg_id === "msg-old-1").length, 1);
		assert.equal(receiver.messages.some((m) => m?.details?.msg_id === n2), false);

		await deliverInbound(receiver, n1);
		await emitTurnEnd(receiver, { text: "new reply 1", stopReason: "stop", toolResults: [] });
		await deliverInbound(receiver, n2);
		await emitTurnEnd(receiver, { text: "new reply 2", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await peerC.tools.get("coms_get").execute("gn2", { msg_id: n2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("gn1c", { msg_id: n1 })).details.response, "new reply 1");
		assert.equal((await peerC.tools.get("coms_get").execute("gn2c", { msg_id: n2 })).details.response, "new reply 2");
	});

	it("returns session_closed to an active request sender that has not started replying on cleanShutdown()", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "sact-a", project: "pact-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "ract-1226", project: "pact-1226", cwd: workspace, comsDir });

		const activeId = (await peerA.tools.get("coms_send").execute("sa", { target: "receiver", prompt: "in-flight" })).details.msg_id as string;
		await deliverInbound(receiver, activeId);
		// Shut down before receiver emits turn_end/agent_end (no reply started yet)
		await receiver.shutdown();
		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("ga", { msg_id: activeId })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("gac", { msg_id: activeId })).details.error, "session_closed");
	});

	it("suppresses closed queued follow-ups (standalone abort, or stripped alongside fresh work after restart)", async () => {
		const { workspace, comsDir } = makeWorkspace();
		let abortCalls = 0;
		const peerA = await startPeer({ name: "peer-a", sessionId: "scl-a", project: "pcl-1226", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "rcl-1226", project: "pcl-1226", cwd: workspace, comsDir, abort: () => { abortCalls++; } });

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "stale" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));
		const staleMsg = { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m1) };
		await receiver.shutdown();
		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");

		// 1. Standalone closed follow-up stripped + aborts turn
		const priorAssistant = { role: "assistant", content: [{ type: "text", text: "earlier" }] };
		await receiver.handlers.get("message_start")!({ message: staleMsg });
		assert.deepEqual(receiver.handlers.get("context")!({ type: "context", messages: [priorAssistant, staleMsg] }, receiver.ctx)?.messages, [priorAssistant]);
		assert.equal(abortCalls, 1);

		// 2. Restarted closure carrying stale + fresh prompt strips stale without aborting live prompt
		await receiver.start({}, receiver.ctx);
		receiver.registryFile = receiver.runtime.getSelf()!.registryFile;
		const m2 = (await peerA.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "fresh" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m2));
		const freshMsg = { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m2) };
		await receiver.handlers.get("message_start")!({ message: staleMsg });
		await receiver.handlers.get("message_start")!({ message: freshMsg });
		assert.deepEqual(receiver.handlers.get("context")!({ type: "context", messages: [priorAssistant, staleMsg, freshMsg] }, receiver.ctx)?.messages, [priorAssistant, freshMsg]);
		assert.equal(abortCalls, 1);

		await emitTurnEnd(receiver, { text: "fresh reply", stopReason: "stop", toolResults: [] });
		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "fresh reply");
	});
});
