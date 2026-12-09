/**
 * Regression tests for:
 *   - #1429: followUpQueued undelivered inbound recovery on abort / subsequent turns
 *   - #1430: preserving queued & undelivered inbound COMS messages across `/reload`
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { isolatedChildEnv, withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface TestPeer {
	name: string;
	sessionId: string;
	project: string;
	comsDir: string;
	registryFile: string;
	tools: Map<string, any>;
	handlers: Map<string, Function>;
	messages: any[];
	ctx: any;
	runtime: ComsPeerRuntime;
	shutdown: (opts?: ComsPeerStopOptions) => Promise<void>;
}

const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
	while (activePeers.length > 0) {
		try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ }
	}
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

function makeWorkspace() {
	const workspace = makeTempDir("coms-1429-1430-");
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	return { workspace, comsDir };
}

function makeCtx(cwd: string, sessionId: string, opts: { isIdle?: () => boolean; abort?: () => void; entries?: any[] } = {}): any {
	return {
		cwd, mode: "tui", hasUI: false, model: { id: "test-model" },
		...(opts.isIdle ? { isIdle: opts.isIdle } : {}),
		...(opts.abort ? { abort: opts.abort } : {}),
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: { getSessionId: () => sessionId, getEntries: () => opts.entries ?? [], getBranch: () => [] },
	};
}

function createFakePi(flags: Record<string, any> = {}, opts: { onSendMessage?: (msg: any) => void } = {}) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const messages: any[] = [];
	const customEntries: any[] = [];
	const pi: any = {
		registerFlag() {},
		getFlag: (n: string) => flags[n],
		registerTool: (t: any) => tools.set(t.name, t),
		registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...tools.keys()],
		setActiveTools() {},
		on: (n: string, fn: Function) => handlers.set(n, fn),
		sendMessage(msg: any) { opts.onSendMessage?.(msg); messages.push(msg); },
		appendEntry: (customType: string, data: any) => customEntries.push({ type: "custom", customType, data }),
		events: { emit() {}, on: () => () => {} },
	};
	return { pi, tools, handlers, messages, customEntries };
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("waitUntil timed out");
}

function buildReloadChildScript(opts: {
	comsDir: string;
	workspace: string;
	sessionId: string;
	cname: string;
	project: string;
	readyMarker: string;
	goMarker: string;
	registerSignalHandlers?: boolean;
	afterReload: string;
	beforeReload?: string;
	preBody?: string;
}): string {
	return `
import { existsSync, writeFileSync } from "node:fs";
import { createComsPeerRuntime } from "./extensions/coms/coms-p2p.js";
${opts.preBody ?? ""}
const handlers = new Map(), messages = [];
const pi = {
  registerFlag() {}, getFlag() { return undefined; }, registerTool() {}, registerCommand() {},
  registerShortcut() {}, registerMessageRenderer() {}, getActiveTools: () => [], getAllTools: () => [],
  setActiveTools() {}, on: (n, f) => handlers.set(n, f), sendMessage: (m) => messages.push(m),
  events: { emit() {}, on: () => () => {} },
};
const runtime = createComsPeerRuntime(pi, {
  deferred: true, comsDir: ${JSON.stringify(opts.comsDir)}, sessionId: ${JSON.stringify(opts.sessionId)},
  allowSubagentChild: true, registerSignalHandlers: ${JSON.stringify(Boolean(opts.registerSignalHandlers))},
});
const ctx = {
  cwd: ${JSON.stringify(opts.workspace)}, mode: "tui", hasUI: false, model: { id: "test-model" },
  ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
  sessionManager: { getSessionId: () => ${JSON.stringify(opts.sessionId)}, getEntries: () => [], getBranch: () => [] },
};
await runtime.start(ctx, { flags: { cname: ${JSON.stringify(opts.cname)}, project: ${JSON.stringify(opts.project)} } });
writeFileSync(${JSON.stringify(opts.readyMarker)}, "ready");
${opts.beforeReload ?? ""}
while (!existsSync(${JSON.stringify(opts.goMarker)})) await new Promise((r) => setTimeout(r, 15));
${opts.afterReload}
`;
}

function spawnTestChild(workspace: string, comsDir: string, script: string) {
	const proc: ChildProcess = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		cwd: process.cwd(), env: isolatedChildEnv(workspace, { PI_COMS_DIR: comsDir }), stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	proc.stderr?.on("data", (c: Buffer) => { stderr = (stderr + c.toString("utf-8")).slice(-8192); });
	let settled = false;
	let spawnErr: Error | null = null;
	let resolveExit!: (r: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
	const exitP = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((r) => { resolveExit = r; });
	const settle = (r: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
		if (!settled) { settled = true; resolveExit(r); }
	};
	proc.once("error", (err) => { spawnErr = err; settle({ code: null, signal: null, error: err }); });
	proc.once("exit", (code, signal) => settle({ code, signal }));
	const raceWithTimeout = async <T,>(p: Promise<T>, ms: number): Promise<T | null> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([p, new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); })]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
	activePeers.push({
		shutdown: async () => {
			if (!settled) { try { proc.kill("SIGKILL"); } catch { /* ignore */ } await raceWithTimeout(exitP, 1_500); }
			try { proc.stdout?.destroy(); proc.stderr?.destroy(); } catch { /* ignore */ }
		},
	});
	return {
		proc,
		diagnostics: () => [spawnErr ? `spawn error: ${spawnErr.message}` : "", stderr.trim()].filter(Boolean).join("\n") || "[no stderr]",
		async waitForFile(p: string, timeoutMs = 15_000) {
			const dl = Date.now() + timeoutMs;
			while (Date.now() < dl) {
				if (existsSync(p)) return;
				if (settled) throw new Error(`child exited before ${p}: ${spawnErr ? spawnErr.message : stderr}`);
				await new Promise((r) => setTimeout(r, 15));
			}
			if (!existsSync(p)) throw new Error(`timeout waiting for ${p}: ${stderr}`);
		},
		async waitForExit(timeoutMs = 12_000) {
			const res = await raceWithTimeout(exitP, timeoutMs);
			if (!res) { try { proc.kill("SIGKILL"); } catch { /* ignore */ } throw new Error(`child did not exit: ${stderr}`); }
			if (res.error) throw res.error;
			return res;
		},
	};
}

async function createTrackedServer(socketPath: string, onConnection: (sock: net.Socket) => void): Promise<net.Server> {
	const open = new Set<net.Socket>();
	const server = net.createServer((sock) => {
		open.add(sock);
		sock.once("close", () => open.delete(sock)).once("error", () => { try { sock.destroy(); } catch { /* ignore */ } });
		onConnection(sock);
	});
	await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(socketPath, () => { server.removeListener("error", rej); res(); }); });
	activePeers.push({
		shutdown: async () => {
			for (const s of open) { try { s.destroy(); } catch { /* ignore */ } }
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					new Promise<void>((r) => server.close(() => r())),
					new Promise<void>((r) => { timer = setTimeout(r, 1_500); }),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
			server.unref();
		},
	});
	return server;
}

async function sendRawEnvelope(socketPath: string, payload: Record<string, unknown>): Promise<void> {
	await new Promise<void>((res, rej) => {
		let done = false;
		const finish = (err?: Error) => { if (done) return; done = true; clearTimeout(t); s.destroy(); err ? rej(err) : res(); };
		const s = net.createConnection({ path: socketPath }, () => s.write(JSON.stringify(payload) + "\n"));
		const t = setTimeout(() => finish(new Error("sendRawEnvelope timeout")), 5_000);
		s.once("data", () => finish());
		s.once("error", (e) => finish(e));
		s.once("end", () => finish(new Error("sendRawEnvelope socket ended without ack")));
		s.once("close", () => finish(new Error("sendRawEnvelope socket closed without ack")));
	});
}

async function startPeer(opts: {
	name: string; sessionId: string; project: string; cwd: string; comsDir: string;
	isIdle?: () => boolean; abort?: () => void; reload?: boolean; reloadQueueTtlMs?: number; onSendMessage?: (msg: any) => void;
}): Promise<TestPeer> {
	const { pi, tools, handlers, messages } = createFakePi({ cname: opts.name, project: opts.project }, { onSendMessage: opts.onSendMessage });
	const runtime = createComsPeerRuntime(pi, { deferred: true, comsDir: opts.comsDir, sessionId: opts.sessionId, allowSubagentChild: true, registerSignalHandlers: false, reloadQueueTtlMs: opts.reloadQueueTtlMs });
	const ctx = makeCtx(opts.cwd, opts.sessionId, { isIdle: opts.isIdle, abort: opts.abort });
	const self = await runtime.start(ctx, { flags: { cname: opts.name, project: opts.project }, reload: opts.reload });
	assert.ok(self, `peer ${opts.name} failed to start`);
	activePeers.push({ shutdown: () => runtime.stop({ reason: "test_cleanup" }) });
	if (process.platform !== "win32") await waitUntil(() => existsSync(`${self.endpoint}.ping`), 15_000);
	const peer: TestPeer = {
		name: opts.name, sessionId: opts.sessionId, project: opts.project, comsDir: opts.comsDir, registryFile: self.registryFile,
		tools, handlers, messages, ctx, runtime, shutdown: (stopOpts) => runtime.stop(stopOpts),
	};
	return peer;
}

const readRegistry = (peer: TestPeer): { busy?: boolean; queue_depth?: number } => JSON.parse(readFileSync(peer.registryFile, "utf-8"));

async function deliverLatestInbound(peer: TestPeer, msgId: string) {
	await waitUntil(() => peer.messages.some((m) => m?.details?.msg_id === msgId));
	const msg = [...peer.messages].reverse().find((m) => m?.details?.msg_id === msgId);
	await peer.handlers.get("message_start")!({ message: { role: "custom", ...msg } });
	return msg;
}

async function emitTurnEnd(peer: TestPeer, text: string, stopReason = "stop") {
	await peer.handlers.get("turn_end")!({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason }, toolResults: [] }, peer.ctx);
}

describe("COMS abort followUp wedge recovery (#1429)", () => {
	it("delivers normal & auto-retried followUp inbounds with zero duplicate injections", async () => {
		const { workspace, comsDir } = makeWorkspace();
		let idle = false;
		const sender = await startPeer({ name: "sender", sessionId: "s-ok", project: "p-1429-ok", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "r-ok", project: "p-1429-ok", cwd: workspace, comsDir, isIdle: () => idle });

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "normal" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));
		await emitTurnEnd(receiver, "user turn done", "stop");
		await deliverLatestInbound(receiver, m1);
		await emitTurnEnd(receiver, "clean reply", "stop");
		await receiver.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] }, receiver.ctx);
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m1).length, 1);
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "clean reply");

		// Auto-retry delivery cancels deferred agent_settled re-injection
		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m2 = (await sender.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "auto retry" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m2));
		await receiver.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error" }] }, receiver.ctx);
		await deliverLatestInbound(receiver, m2);
		await emitTurnEnd(receiver, "delivered via auto-retry", "stop");
		idle = true;
		await receiver.handlers.get("agent_settled")!({ aborted: false }, receiver.ctx);
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete");
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m2).length, 1);
		assert.equal((await sender.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "delivered via auto-retry");
	});

	it("replies aborted on retry exhaustion and drains the next FIFO message", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const peerA = await startPeer({ name: "peer-a", sessionId: "s-drn-a", project: "p-1429-drn", cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "s-drn-b", project: "p-1429-drn", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "r-drn", project: "p-1429-drn", cwd: workspace, comsDir });

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "dropped head" })).details.msg_id as string;
		const m2 = (await peerB.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "queued behind" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));

		await emitTurnEnd(receiver, "aborted", "aborted");
		await receiver.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "aborted" }] }, receiver.ctx);
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m1).length, 2);

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		await emitTurnEnd(receiver, "normal turn", "stop");
		await receiver.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] }, receiver.ctx);

		await waitUntil(async () => (await peerA.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.error, "aborted");

		await deliverLatestInbound(receiver, m2);
		await emitTurnEnd(receiver, "reply to m2", "stop");
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("g2", { msg_id: m2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("g2c", { msg_id: m2 })).details.response, "reply to m2");
		assert.equal(readRegistry(receiver).busy, false);
		assert.equal(readRegistry(receiver).queue_depth, 0);
	});

	it("defers re-injection until agent_settled and strips superseded attempt-0 from context", async () => {
		const { workspace, comsDir } = makeWorkspace();
		let idle = false, abortCalls = 0;
		const sender = await startPeer({ name: "sender", sessionId: "s-sup", project: "p-1429-sup", cwd: workspace, comsDir });
		const receiver = await startPeer({ name: "receiver", sessionId: "r-sup", project: "p-1429-sup", cwd: workspace, comsDir, isIdle: () => idle, abort: () => { abortCalls++; } });

		await receiver.handlers.get("agent_start")!({}, receiver.ctx);
		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "superseded" })).details.msg_id as string;
		await waitUntil(() => receiver.messages.some((m) => m?.details?.msg_id === m1));
		const attempt0Msg = { role: "custom", ...receiver.messages.find((m) => m?.details?.msg_id === m1) };

		await emitTurnEnd(receiver, "aborted", "aborted");
		await receiver.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "aborted" }] }, receiver.ctx);
		assert.equal(receiver.messages.filter((m) => m?.details?.msg_id === m1).length, 1);

		idle = true;
		await receiver.handlers.get("agent_settled")!({ aborted: true }, receiver.ctx);
		const copies = receiver.messages.filter((m) => m?.details?.msg_id === m1);
		assert.equal(copies.length, 2);
		assert.equal(copies[1]?.details?.inject_attempt, 1);

		await receiver.handlers.get("message_start")!({ message: attempt0Msg });
		const priorAssistant = { role: "assistant", content: [{ type: "text", text: "earlier" }] };
		assert.deepEqual(receiver.handlers.get("context")!({ type: "context", messages: [priorAssistant, attempt0Msg] }, receiver.ctx)?.messages, [priorAssistant]);
		assert.equal(abortCalls, 1);

		await deliverLatestInbound(receiver, m1);
		await emitTurnEnd(receiver, "attempt-1 reply", "stop");
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "attempt-1 reply");
	});
});

describe("COMS reload queue persistence (#1430)", () => {
	it("persists 0600 handoff with metadata & priority order, strips ghost copy, drains in order, and resets idle", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const project = "p-1430-full", receiverSessionId = "r-full-1430";
		const peerA = await startPeer({ name: "peer-a", sessionId: "s-a", project, cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "s-b", project, cwd: workspace, comsDir });
		const peerC = await startPeer({ name: "peer-c", sessionId: "s-c", project, cwd: workspace, comsDir });
		const receiver1 = await startPeer({ name: "receiver", sessionId: receiverSessionId, project, cwd: workspace, comsDir });

		const m1 = (await peerA.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "first", conversation_id: "conv-1", tasks: [{ subject: "T1", description: "Do T1" }] })).details.msg_id as string;
		await waitUntil(() => receiver1.messages.some((m) => m?.details?.msg_id === m1));
		const m2 = (await peerB.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "normal second" })).details.msg_id as string;
		const m3 = (await peerC.tools.get("coms_send").execute("s3", { target: "receiver", prompt: "urgent", priority: true })).details.msg_id as string;

		await receiver1.shutdown({ reason: "reload" });
		const handoffPath = new ComsRegistry(comsDir).reloadQueuePath(project, receiverSessionId);
		assert.equal(existsSync(handoffPath), true);
		if (process.platform !== "win32") assert.equal(statSync(handoffPath).mode & 0o777, 0o600);
		const persisted = JSON.parse(readFileSync(handoffPath, "utf-8"));
		assert.deepEqual(persisted.items.map((i: any) => i.msg_id), [m1, m3, m2]);
		assert.equal(persisted.items[0].conversation_id, "conv-1");
		assert.deepEqual(persisted.items[0].tasks, [{ subject: "T1", description: "Do T1" }]);
		assert.equal((await peerA.tools.get("coms_get").execute("ga-pre", { msg_id: m1 })).details.status, "pending");

		let abortCalls = 0;
		const receiver2 = await startPeer({ name: "receiver", sessionId: receiverSessionId, project, cwd: workspace, comsDir, reload: true, abort: () => { abortCalls++; } });
		assert.equal(existsSync(handoffPath), false);

		const ghostM1 = { role: "custom", ...receiver1.messages.find((m) => m?.details?.msg_id === m1) };
		assert.equal(receiver2.handlers.get("context")!({ type: "context", messages: [{ role: "assistant", content: [{ type: "text", text: "old" }] }, ghostM1] }, receiver2.ctx)?.messages.length, 1);
		assert.equal(abortCalls, 1);

		// Drain m1 -> m3 (priority) -> m2 (normal)
		const m1Restored = await deliverLatestInbound(receiver2, m1);
		assert.equal(m1Restored.details.inject_attempt, 1);
		await emitTurnEnd(receiver2, "reply-m1", "stop");
		await deliverLatestInbound(receiver2, m3);
		assert.equal(receiver2.messages.some((m) => m?.details?.msg_id === m2), false);
		await emitTurnEnd(receiver2, "reply-m3", "stop");
		await deliverLatestInbound(receiver2, m2);
		await emitTurnEnd(receiver2, "reply-m2", "stop");

		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("gb", { msg_id: m2 })).details.status === "complete");
		assert.equal((await peerA.tools.get("coms_get").execute("gac", { msg_id: m1 })).details.response, "reply-m1");
		assert.equal((await peerC.tools.get("coms_get").execute("gcc", { msg_id: m3 })).details.response, "reply-m3");
		assert.equal((await peerB.tools.get("coms_get").execute("gbc", { msg_id: m2 })).details.response, "reply-m2");
		await waitUntil(() => readRegistry(receiver2).busy === false);
		assert.equal(readRegistry(receiver2).queue_depth, 0);
	});

	it("preserves queued inbounds across coms-wrapper reload even when global session ID changes post-start", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const project = "p-1430-early";
		const sender = await startPeer({ name: "sender", sessionId: "s-early", project, cwd: workspace, comsDir });

		delete (globalThis as any).__piConfigSessionId;
		const w1 = createFakePi();
		const reg1 = registerComs(w1.pi, { comsDir, allowSubagentChild: true, registerSignalHandlers: false });
		activePeers.push({ shutdown: () => reg1.runtime.stop({ reason: "test_cleanup" }) });
		const ctx1 = makeCtx(workspace, "pi-sid-early", { entries: w1.customEntries });
		await w1.handlers.get("session_start")!({ reason: "startup" }, ctx1);
		await w1.tools.get("coms_start").execute("cs1", { cname: "early-recv", project }, undefined, undefined, ctx1);
		const initialComsId = reg1.runtime.getSelf()?.sessionId;
		assert.ok(initialComsId);

		(globalThis as any).__piConfigSessionId = "later-orchestrator-sid";
		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "early-recv", prompt: "early msg" })).details.msg_id as string;
		await waitUntil(() => w1.messages.some((m) => m?.details?.msg_id === m1));
		await w1.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctx1);

		const w2 = createFakePi();
		const reg2 = registerComs(w2.pi, { comsDir, allowSubagentChild: true, registerSignalHandlers: false });
		activePeers.push({ shutdown: () => reg2.runtime.stop({ reason: "test_cleanup" }) });
		const ctx2 = makeCtx(workspace, "pi-sid-early", { entries: w1.customEntries });
		await w2.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, ctx2);
		assert.equal(reg2.runtime.getSelf()?.sessionId, initialComsId);
		await waitUntil(() => w2.messages.some((m) => m?.details?.msg_id === m1));
		const restoredMsg = [...w2.messages].reverse().find((m) => m?.details?.msg_id === m1);
		await w2.handlers.get("message_start")!({ message: { role: "custom", ...restoredMsg } });
		await w2.handlers.get("turn_end")!({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "early reply" }], stopReason: "stop" }, toolResults: [] }, ctx2);
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.response, "early reply");
	});

	it("replies session_closed without persisting on coms_stop, quit, overlapped stop, and expired reload TTL", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const sender = await startPeer({ name: "sender", sessionId: "s-close", project: "p-1430-close", cwd: workspace, comsDir });

		// 1. Quit & overlapped stop
		for (const mode of ["quit", "overlap"] as const) {
			const sid = `r-${mode}`;
			const r = await startPeer({ name: `recv-${mode}`, sessionId: sid, project: "p-1430-close", cwd: workspace, comsDir });
			const m = (await sender.tools.get("coms_send").execute(`s-${mode}`, { target: `recv-${mode}`, prompt: mode })).details.msg_id as string;
			await waitUntil(() => r.messages.some((x) => x?.details?.msg_id === m));
			if (mode === "quit") await r.shutdown({ reason: "quit" });
			else await Promise.all([r.shutdown({ reason: "reload" }), r.shutdown({ reason: "stop" })]);
			await waitUntil(async () => (await sender.tools.get("coms_get").execute(`g-${mode}`, { msg_id: m })).details.status === "complete");
			assert.equal((await sender.tools.get("coms_get").execute(`gc-${mode}`, { msg_id: m })).details.error, "session_closed");
			assert.equal(existsSync(new ComsRegistry(comsDir).reloadQueuePath("p-1430-close", sid)), false);
		}

		// 2. TTL expiry & pre-existing expired handoff file on startup
		const rTtl = await startPeer({ name: "recv-ttl", sessionId: "r-ttl", project: "p-1430-close", cwd: workspace, comsDir, reloadQueueTtlMs: 60 });
		const mTtl = (await sender.tools.get("coms_send").execute("s-ttl", { target: "recv-ttl", prompt: "ttl" })).details.msg_id as string;
		await waitUntil(() => rTtl.messages.some((x) => x?.details?.msg_id === mTtl));
		await rTtl.shutdown({ reason: "reload" });
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g-ttl", { msg_id: mTtl })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("gc-ttl", { msg_id: mTtl })).details.error, "session_closed");
		assert.equal(existsSync(new ComsRegistry(comsDir).reloadQueuePath("p-1430-close", "r-ttl")), false);

		const rStale = await startPeer({ name: "recv-stale", sessionId: "r-stale", project: "p-1430-close", cwd: workspace, comsDir });
		const mStale = (await sender.tools.get("coms_send").execute("s-st", { target: "recv-stale", prompt: "stale" })).details.msg_id as string;
		await waitUntil(() => rStale.messages.some((x) => x?.details?.msg_id === mStale));
		await rStale.shutdown({ reason: "reload" });
		const stalePath = new ComsRegistry(comsDir).reloadQueuePath("p-1430-close", "r-stale");
		const payload = JSON.parse(readFileSync(stalePath, "utf-8"));
		payload.expires_at_ms = Date.now() - 1_000;
		writeFileSync(stalePath, JSON.stringify(payload), { mode: 0o600 });
		const rStale2 = await startPeer({ name: "recv-stale", sessionId: "r-stale", project: "p-1430-close", cwd: workspace, comsDir, reload: true });
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g-st", { msg_id: mStale })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("gc-st", { msg_id: mStale })).details.error, "session_closed");
		assert.equal(rStale2.messages.some((x) => x?.details?.msg_id === mStale), false);
	});

	it("handles undelivered bundles, delivered bundle closing, and injection_failed fail_orphans across reload", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const project = "p-1430-bnd";
		const peerA = await startPeer({ name: "peer-a", sessionId: "s-ba", project, cwd: workspace, comsDir });
		const peerB = await startPeer({ name: "peer-b", sessionId: "s-bb", project, cwd: workspace, comsDir });
		const peerC = await startPeer({ name: "peer-c", sessionId: "s-bc", project, cwd: workspace, comsDir });

		// 1. Undelivered bundle preserved across reload
		const r1 = await startPeer({ name: "recv1", sessionId: "r-bnd-1", project, cwd: workspace, comsDir });
		const m0 = (await peerA.tools.get("coms_send").execute("s0", { target: "recv1", prompt: "blk" })).details.msg_id as string;
		await deliverLatestInbound(r1, m0);
		const b1 = (await peerB.tools.get("coms_send").execute("sb1", { target: "recv1", prompt: "p1" })).details.msg_id as string;
		const b2 = (await peerB.tools.get("coms_send").execute("sb2", { target: "recv1", prompt: "p2" })).details.msg_id as string;
		await emitTurnEnd(r1, "done", "stop");
		await waitUntil(() => r1.messages.some((m) => m?.details?.msg_id === b1));
		await r1.shutdown({ reason: "reload" });

		const r1Next = await startPeer({ name: "recv1", sessionId: "r-bnd-1", project, cwd: workspace, comsDir, reload: true });
		const restored = await deliverLatestInbound(r1Next, b1);
		assert.deepEqual(restored.details.bundled_msg_ids, [b1, b2]);
		await emitTurnEnd(r1Next, "bundle reply", "stop");
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("gb1", { msg_id: b1 })).details.status === "complete" && (await peerB.tools.get("coms_get").execute("gb2", { msg_id: b2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("gb1c", { msg_id: b1 })).details.response, "bundle reply");
		assert.equal((await peerB.tools.get("coms_get").execute("gb2c", { msg_id: b2 })).details.error, "bundled");

		// 2. Delivered bundle gets session_closed while later queued item survives; injection failure settles all with injection_failed
		const r2 = await startPeer({ name: "recv2", sessionId: "r-bnd-2", project, cwd: workspace, comsDir });
		const d0 = (await peerA.tools.get("coms_send").execute("d0", { target: "recv2", prompt: "blk" })).details.msg_id as string;
		await deliverLatestInbound(r2, d0);
		const d1 = (await peerB.tools.get("coms_send").execute("d1", { target: "recv2", prompt: "b1" })).details.msg_id as string;
		const d2 = (await peerB.tools.get("coms_send").execute("d2", { target: "recv2", prompt: "b2" })).details.msg_id as string;
		await emitTurnEnd(r2, "done", "stop");
		await deliverLatestInbound(r2, d1);
		const c1 = (await peerC.tools.get("coms_send").execute("c1", { target: "recv2", prompt: "after" })).details.msg_id as string;
		await r2.shutdown({ reason: "reload" });
		await waitUntil(async () => (await peerB.tools.get("coms_get").execute("gd1", { msg_id: d1 })).details.status === "complete" && (await peerB.tools.get("coms_get").execute("gd2", { msg_id: d2 })).details.status === "complete");
		assert.equal((await peerB.tools.get("coms_get").execute("gd1c", { msg_id: d1 })).details.error, "session_closed");
		assert.equal((await peerB.tools.get("coms_get").execute("gd2c", { msg_id: d2 })).details.error, "session_closed");

		const r2Fail = await startPeer({ name: "recv2", sessionId: "r-bnd-2", project, cwd: workspace, comsDir, reload: true, onSendMessage: (m) => { if (m?.details?.msg_id) throw new Error("boom"); } });
		await waitUntil(async () => (await peerC.tools.get("coms_get").execute("gc1", { msg_id: c1 })).details.status === "complete");
		assert.equal((await peerC.tools.get("coms_get").execute("gc1c", { msg_id: c1 })).details.error, "injection_failed");
		assert.equal(readRegistry(r2Fail).busy, false);
	});

	it("handles process.exit mid-reload (notifying senders or retaining handoff on silent sender)", async () => {
		const { workspace, comsDir } = makeWorkspace();
		const project = "p-1430-exit";
		const sender = await startPeer({ name: "sender", sessionId: "s-exit", project, cwd: workspace, comsDir });

		// 1. Live sender gets session_closed on process.exit mid-reload
		const ready1 = join(workspace, "r1"), go1 = join(workspace, "g1");
		const c1 = spawnTestChild(workspace, comsDir, buildReloadChildScript({
			comsDir, workspace, sessionId: "r-exit-1", cname: "exit-recv", project, readyMarker: ready1, goMarker: go1,
			afterReload: `await runtime.stop({ reason: "reload" }); process.exit(0);`,
		}));
		await c1.waitForFile(ready1);
		const m1 = (await sender.tools.get("coms_send").execute("s1", { target: "exit-recv", prompt: "exit" })).details.msg_id as string;
		writeFileSync(go1, "go");
		assert.equal((await c1.waitForExit()).code, 0, c1.diagnostics());
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g1", { msg_id: m1 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("g1c", { msg_id: m1 })).details.error, "session_closed");
		assert.equal(existsSync(new ComsRegistry(comsDir).reloadQueuePath(project, "r-exit-1")), false);

		// 2. Silent sender closes without ack -> handoff file retained
		const silentSock = join(workspace, "silent.sock");
		await createTrackedServer(silentSock, (s) => s.once("data", () => s.end()));
		const ready2 = join(workspace, "r2"), go2 = join(workspace, "g2");
		const c2 = spawnTestChild(workspace, comsDir, buildReloadChildScript({
			comsDir, workspace, sessionId: "r-exit-2", cname: "noack-recv", project, readyMarker: ready2, goMarker: go2,
			afterReload: `await runtime.stop({ reason: "reload" }); process.exit(0);`,
		}));
		await c2.waitForFile(ready2);
		await sendRawEnvelope(new ComsRegistry(comsDir).makeEndpoint("r-exit-2"), {
			type: "prompt", msg_id: "msg-noack-1", sender_session: "silent", sender_endpoint: silentSock,
			sender_name: "silent", sender_cwd: workspace, hops: 0, timestamp: new Date().toISOString(), prompt: "noack",
		});
		writeFileSync(go2, "go");
		assert.equal((await c2.waitForExit()).code, 0, c2.diagnostics());
		assert.equal(existsSync(new ComsRegistry(comsDir).reloadQueuePath(project, "r-exit-2")), true);
	});

	it("terminates on SIGTERM during reload handoff (incl. unresponsive sender) and defers to external SIGTERM listener", async () => {
		if (process.platform === "win32") return;
		const { workspace, comsDir } = makeWorkspace();
		const project = "p-1430-sigterm";
		const sender = await startPeer({ name: "sender", sessionId: "s-sig", project, cwd: workspace, comsDir });

		// 1. SIGTERM with stalled unresponsive sender hits bounded timeout and cleans handoff
		const stalledSock = join(workspace, "stalled.sock");
		await createTrackedServer(stalledSock, () => {});
		const r1 = join(workspace, "st-r1"), g1 = join(workspace, "st-g1"), p1 = join(workspace, "st-p1");
		const hp1 = new ComsRegistry(comsDir).reloadQueuePath(project, "r-sig-1");
		const c1 = spawnTestChild(workspace, comsDir, buildReloadChildScript({
			comsDir, workspace, sessionId: "r-sig-1", cname: "sig-stall", project, readyMarker: r1, goMarker: g1, registerSignalHandlers: true,
			afterReload: `await runtime.stop({ reason: "reload" }); writeFileSync(${JSON.stringify(p1)}, "1"); setInterval(() => {}, 1000);`,
		}));
		await c1.waitForFile(r1);
		await sendRawEnvelope(new ComsRegistry(comsDir).makeEndpoint("r-sig-1"), {
			type: "prompt", msg_id: "m-stalled", sender_session: "stalled", sender_endpoint: stalledSock,
			sender_name: "stalled", sender_cwd: workspace, hops: 0, timestamp: new Date().toISOString(), prompt: "stalled",
		});
		writeFileSync(g1, "go");
		await c1.waitForFile(p1);
		c1.proc.kill("SIGTERM");
		assert.equal((await c1.waitForExit()).signal, "SIGTERM", c1.diagnostics());
		assert.equal(existsSync(hp1), false);

		// 2. External SIGTERM listener stays in control after reload guard notifies senders
		const r2 = join(workspace, "ext-r2"), g2 = join(workspace, "ext-g2"), p2 = join(workspace, "ext-p2");
		const rel2 = join(workspace, "ext-rel2"), cnt2 = join(workspace, "ext-cnt2");
		const hp2 = new ComsRegistry(comsDir).reloadQueuePath(project, "r-sig-2");
		const c2 = spawnTestChild(workspace, comsDir, buildReloadChildScript({
			comsDir, workspace, sessionId: "r-sig-2", cname: "sig-ext", project, readyMarker: r2, goMarker: g2, registerSignalHandlers: true,
			preBody: `let hits = 0; process.on("SIGTERM", () => { hits++; writeFileSync(${JSON.stringify(cnt2)}, String(hits)); const poll = setInterval(() => { if (existsSync(${JSON.stringify(rel2)})) { clearInterval(poll); process.exit(42); } }, 15); });`,
			afterReload: `await runtime.stop({ reason: "reload" }); writeFileSync(${JSON.stringify(p2)}, "1"); setInterval(() => {}, 1000);`,
		}));
		await c2.waitForFile(r2);
		const m2 = (await sender.tools.get("coms_send").execute("s-ext", { target: "sig-ext", prompt: "ext" })).details.msg_id as string;
		writeFileSync(g2, "go");
		await c2.waitForFile(p2);
		c2.proc.kill("SIGTERM");
		await c2.waitForFile(cnt2);
		await waitUntil(async () => (await sender.tools.get("coms_get").execute("g-ext", { msg_id: m2 })).details.status === "complete");
		assert.equal((await sender.tools.get("coms_get").execute("gc-ext", { msg_id: m2 })).details.error, "session_closed");
		assert.equal(existsSync(hp2), false);
		assert.equal(c2.proc.exitCode, null);
		writeFileSync(rel2, "exit");
		assert.equal((await c2.waitForExit()).code, 42, c2.diagnostics());
		assert.equal(readFileSync(cnt2, "utf-8"), "1");
	});
});
