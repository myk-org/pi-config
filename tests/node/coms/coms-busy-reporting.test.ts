/**
 * Unit tests for #1466: accurate COMS busy reporting during non-inbound agent turns
 * across registry entries and agent cards.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface TestPeer {
	name: string; sessionId: string; endpoint: string; registryFile: string;
	tools: Map<string, any>; handlers: Map<string, Function>; messages: any[]; ctx: any;
	runtime: ComsPeerRuntime; shutdown: (opts?: ComsPeerStopOptions) => Promise<void>;
}

const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
	while (activePeers.length > 0) { try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ } }
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

function makeWorkspace() {
	const workspace = makeTempDir("coms-busy-1466-");
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	return { workspace, comsDir };
}

async function startPeer(opts: { name: string; sessionId: string; project: string; cwd: string; comsDir: string; isIdle?: () => boolean }): Promise<TestPeer> {
	const tools = new Map<string, any>(), handlers = new Map<string, Function>(), messages: any[] = [];
	const flags: Record<string, any> = { cname: opts.name, project: opts.project };
	const pi: any = {
		registerFlag() {}, getFlag: (n: string) => flags[n], registerTool: (t: any) => tools.set(t.name, t),
		registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
		getAllTools: () => [...tools.values()], getActiveTools: () => [...tools.keys()], setActiveTools() {},
		on: (n: string, fn: Function) => handlers.set(n, fn), sendMessage: (m: any) => messages.push(m), appendEntry() {},
		events: { emit() {}, on: () => () => {} },
	};
	const runtime = createComsPeerRuntime(pi, { deferred: true, comsDir: opts.comsDir, sessionId: opts.sessionId, allowSubagentChild: true, registerSignalHandlers: false });
	const ctx: any = {
		cwd: opts.cwd, mode: "tui", hasUI: false, model: { id: "test-model" },
		...(opts.isIdle ? { isIdle: opts.isIdle } : {}),
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: { getSessionId: () => opts.sessionId, getEntries: () => [], getBranch: () => [] },
	};
	const self = await runtime.start(ctx, { origin: "tool" });
	assert.ok(self);
	const shutdown = async (stopOpts?: ComsPeerStopOptions) => { await runtime.stop(stopOpts); };
	activePeers.push({ shutdown });
	return { name: opts.name, sessionId: opts.sessionId, endpoint: self.endpoint, registryFile: self.registryFile, tools, handlers, messages, ctx, runtime, shutdown };
}

const readRegistry = (peer: TestPeer): { busy?: boolean; queue_depth?: number } => JSON.parse(readFileSync(peer.registryFile, "utf-8"));

function pingAgentCard(endpoint: string): Promise<{ busy: boolean; queue_depth: number }> {
	return new Promise((res, rej) => {
		const sock = net.createConnection({ path: endpoint });
		let buf = "";
		const timer = setTimeout(() => { sock.destroy(); rej(new Error(`ping timeout ${endpoint}`)); }, 10_000);
		sock.on("connect", () => sock.write(JSON.stringify({ type: "ping", msg_id: "p", sender_session: "probe", sender_endpoint: "", hops: 0, timestamp: new Date().toISOString() }) + "\n"));
		sock.on("data", (c) => { buf += c.toString("utf-8"); const nl = buf.indexOf("\n"); if (nl >= 0) { clearTimeout(timer); sock.destroy(); res(JSON.parse(buf.slice(0, nl)).agent_card); } });
		sock.on("error", (e) => { clearTimeout(timer); rej(e); });
	});
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) { if (await pred()) return; await new Promise((r) => setTimeout(r, 10)); }
	assert.fail("waitUntil timed out");
}

describe("COMS busy reporting during non-inbound agent turns (#1466)", () => {
	it("tracks busy across before_agent_start, agent_start, agent_end, agent_settled, self-heals on isIdle, and resets on stop/restart", async () => {
		const { workspace, comsDir } = makeWorkspace();
		let idle = true;
		const peer = await startPeer({ name: "worker", sessionId: "s-busy-1466", project: "p-1466", cwd: workspace, comsDir, isIdle: () => idle });

		assert.equal(Boolean(readRegistry(peer).busy), false);
		assert.equal((await pingAgentCard(peer.endpoint)).busy, false);

		// before_agent_start marks registry, main card, and .ping worker card busy
		idle = false;
		await peer.handlers.get("before_agent_start")!({}, peer.ctx);
		assert.equal(readRegistry(peer).busy, true);
		assert.equal((await pingAgentCard(peer.endpoint)).busy, true);
		await waitUntil(async () => { try { return (await pingAgentCard(`${peer.endpoint}.ping`)).busy === true; } catch { return false; } });

		// agent_end while isIdle() === false stays busy until agent_settled clears it
		await peer.handlers.get("agent_start")!({}, peer.ctx);
		await peer.handlers.get("agent_end")!({ messages: [] }, peer.ctx);
		assert.equal(readRegistry(peer).busy, true);
		assert.equal((await pingAgentCard(peer.endpoint)).busy, true);

		idle = true;
		await peer.handlers.get("agent_settled")!({}, peer.ctx);
		assert.equal(readRegistry(peer).busy, false);
		assert.equal((await pingAgentCard(peer.endpoint)).busy, false);
		await waitUntil(async () => { try { return (await pingAgentCard(`${peer.endpoint}.ping`)).busy === false; } catch { return false; } });

		// Self-heals when live ctx.isIdle reports true after a missed agent_end
		idle = false;
		await peer.handlers.get("agent_start")!({}, peer.ctx);
		assert.equal((await pingAgentCard(peer.endpoint)).busy, true);
		idle = true;
		assert.equal((await pingAgentCard(peer.endpoint)).busy, false);

		// Stop + restart resets busy to false
		idle = false;
		await peer.handlers.get("agent_start")!({}, peer.ctx);
		await peer.shutdown();
		const restarted = await peer.runtime.start(peer.ctx, { origin: "tool" });
		assert.ok(restarted);
		peer.registryFile = restarted.registryFile;
		peer.endpoint = restarted.endpoint;
		assert.equal(Boolean(readRegistry(peer).busy), false);
	});

	it("preserves inbound reply capture and FIFO drain while non-inbound busy tracking toggles", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "s-a-1466", project: "p-ov", cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "s-b-1466", project: "p-ov", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "s-r-1466", project: "p-ov", cwd: workspace, comsDir });

		// Non-inbound turn starts first; inbound m1 arrives as followUp, m2 queues behind it
		await receiver.handlers.get("before_agent_start")!({}, receiver.ctx);
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "first" })).details.msg_id as string;
		const m2 = (await peerB.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "second" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));

		// Non-inbound turn_end must not misattribute reply to undelivered m1
		await receiver.handlers.get("turn_end")!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reminder" }] }, toolResults: [] }, receiver.ctx);
		assert.equal((await peerA.tools.get("coms_get").execute("g1-pre", { msg_id: m1 })).details.status, "pending");

		// Deliver m1 -> replies and drains m2 -> replies and resets idle
		await receiver.handlers.get("message_start")!({ message: { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m1) } });
		await receiver.handlers.get("turn_end")!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reply-1" }] }, toolResults: [] }, receiver.ctx);
		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "reply-1");

		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m2));
		await receiver.handlers.get("message_start")!({ message: { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m2) } });
		await receiver.handlers.get("turn_end")!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reply-2" }] }, toolResults: [] }, receiver.ctx);
		await receiver.handlers.get("agent_end")!({ messages: [] }, receiver.ctx);
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "reply-2");
		assert.equal(readRegistry(receiver).busy, false);
		assert.equal(readRegistry(receiver).queue_depth, 0);
	});
});
