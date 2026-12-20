import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { isComsInboundCustomType, loadPitasks, summarizeTaskList } from "../../../extensions/coms/coms-shared.js";
import { publishTaskStore, publishWorkloadSources, publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { createSessionTaskRpcHandlers } from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

interface FakePi {
	tools: Map<string, any>;
	commands: Map<string, any>;
	handlers: Map<string, Function>;
	messages: any[];
	sendMessageCalls: Array<{ msg: any; opts?: any }>;
	activeTools: string[];
	flags: Map<string, any>;
	events: { on: (c: string, fn: (d: unknown) => void) => () => void; emit: (c: string, d?: unknown) => void };
	registerFlag: (n: string, o: any) => void;
	getFlag: (n: string) => any;
	registerTool: (t: any) => void;
	registerCommand: (n: string, d: any) => void;
	registerMessageRenderer: () => void;
	getAllTools: () => any[];
	getActiveTools: () => string[];
	setActiveTools: (tools: string[]) => void;
	appendEntry: () => void;
	on: (e: string, h: Function) => void;
	sendMessage: (msg: any, opts?: any) => void;
	shutdown: () => Promise<void>;
}

function createFakePi(flagOverrides: Record<string, any> = {}): FakePi {
	const tools = new Map<string, any>(), commands = new Map<string, any>(), handlers = new Map<string, Function>();
	const messages: any[] = [], sendMessageCalls: Array<{ msg: any; opts?: any }> = [];
	const flags = new Map<string, any>(Object.entries(flagOverrides));
	let activeTools: string[] = [];
	return {
		tools, commands, handlers, messages, sendMessageCalls, flags,
		get activeTools() { return activeTools; }, set activeTools(v: string[]) { activeTools = v; },
		events: { on: () => () => {}, emit() {} },
		registerFlag(n, o) { if (!flags.has(n) && o && "default" in o) flags.set(n, o.default); },
		getFlag: (n) => flags.get(n),
		registerTool(t) { tools.set(t.name, t); if (t.defaultActive !== false && !activeTools.includes(t.name)) activeTools.push(t.name); },
		registerCommand: (n, d) => commands.set(n, d),
		registerMessageRenderer() {},
		getAllTools: () => [...tools.values()], getActiveTools: () => [...activeTools], setActiveTools: (next) => { activeTools = [...next]; },
		appendEntry() {}, on: (e, h) => handlers.set(e, h),
		sendMessage(msg, opts) { messages.push(msg); sendMessageCalls.push({ msg, opts }); },
		async shutdown() { await handlers.get("session_shutdown")?.(); },
	};
}

const comsEnvRestorers: Array<() => void> = [];
const startedPeers: FakePi[] = [];

function makeWorkspace() {
	const workspace = makeTempDir("coms-wt13-");
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	return { workspace, comsDir };
}

function makeCtx(cwd: string, sessionId: string, assistantText?: () => string, overrides?: { hasUI?: boolean; mode?: string }) {
	return {
		cwd, model: { id: "test-model" }, hasUI: overrides?.hasUI ?? false,
		...(overrides?.mode !== undefined ? { mode: overrides.mode } : {}),
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: {
			getSessionId: () => sessionId, getEntries: () => [],
			getBranch: () => assistantText ? [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: assistantText() }] } }] : [],
		},
	};
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) { if (await pred()) return; await new Promise((r) => setTimeout(r, 10)); }
	throw new Error("Timed out");
}

afterEach(async () => {
	for (const peer of startedPeers.splice(0)) await peer.shutdown();
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

async function startP2pPeer(opts: { name: string; sessionId: string; project?: string; cwd: string; piTasks?: string; hasUI?: boolean; mode?: string }): Promise<FakePi> {
	const pi = createFakePi({ cname: opts.name, project: opts.project ?? "default" });
	startedPeers.push(pi);
	const prev = process.env.PI_TASKS;
	if (opts.piTasks !== undefined) process.env.PI_TASKS = opts.piTasks;
	try { withSubagentChildEnv(undefined, () => { comsP2p(pi as any); }); }
	finally { if (prev === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prev; }
	(globalThis as any).__piConfigSessionId = opts.sessionId;
	await pi.handlers.get("session_start")!({}, makeCtx(opts.cwd, opts.sessionId, undefined, { hasUI: opts.hasUI, mode: opts.mode }));
	return pi;
}

describe("WT-13 coms & tasks performance/correctness", { concurrency: false }, () => {
	it("#1239: staleCheckTimer does not leak intervals across stop/start and resolveTarget works cross-project", async () => {
		const { workspace } = makeWorkspace();
		const pi = createFakePi();
		startedPeers.push(pi);
		withSubagentChildEnv(undefined, () => { registerComs(pi as any); });

		const origSet = globalThis.setInterval, origClr = globalThis.clearInterval;
		const active60s = new Set<any>();
		(globalThis as any).setInterval = (fn: any, ms?: number, ...args: any[]) => {
			const h = origSet(fn, ms, ...args);
			if (ms === 60_000 && typeof fn === "function" && fn.toString().includes("stale_check")) active60s.add(h);
			return h;
		};
		(globalThis as any).clearInterval = (h: any) => { active60s.delete(h); return origClr(h); };
		try {
			const ctx = makeCtx(workspace, "wrapper-timer-session");
			await pi.handlers.get("session_start")!({ reason: "startup" }, ctx);
			for (let i = 1; i <= 2; i++) {
				await pi.tools.get("coms_start").execute(`s-${i}`, { cname: "timer-peer", project: "timer-proj" }, undefined, undefined, ctx);
				assert.equal(active60s.size, 1);
				await pi.tools.get("coms_stop").execute(`e-${i}`, {}, undefined, undefined, ctx);
				assert.equal(active60s.size, 0);
			}
		} finally {
			for (const h of active60s) origClr(h);
			globalThis.setInterval = origSet;
			globalThis.clearInterval = origClr;
		}

		// Cross-project resolveTarget by session ID and name
		const alpha = await startP2pPeer({ name: "alpha", sessionId: "sess-alpha", project: "proj-a", cwd: workspace });
		const beta = await startP2pPeer({ name: "beta", sessionId: "sess-beta-other", project: "proj-b", cwd: workspace });
		const byId = await alpha.tools.get("coms_send").execute("s1", { target: "sess-beta-other", prompt: "ping-by-id" });
		assert.equal(byId.details.target_session, "sess-beta-other");
		await waitUntil(() => beta.messages.some((m) => String(m.content).includes("ping-by-id")));
		const firstIn = beta.messages.find((m) => String(m.content).includes("ping-by-id"));
		await beta.handlers.get("message_start")!({ message: { role: "custom", ...firstIn } });
		await beta.handlers.get("agent_end")!({}, makeCtx(workspace, "sess-beta-other", () => "ack"));
		const byName = await alpha.tools.get("coms_send").execute("s2", { target: "beta", prompt: "ping-by-name" });
		assert.equal(byName.details.target_session, "sess-beta-other");
		await waitUntil(() => beta.messages.filter((m) => isComsInboundCustomType(m.customType)).length >= 2);
	});

	it("#1241/#1351: enforces tool gating, PI_SUBAGENT_CHILD skip, clearPrevious rejection, and non-waking coms-welcome", async () => {
		const subPi = createFakePi();
		withSubagentChildEnv("1", () => { comsP2p(subPi as any); assert.equal(subPi.tools.size, 0); });

		const wrapPi = createFakePi();
		withSubagentChildEnv(undefined, () => {
			registerComs(wrapPi as any);
			for (const name of ["coms_start", "coms_peers", "coms_peer_spawn", "coms_peer_kill"]) assert.ok(wrapPi.activeTools.includes(name));
			for (const gated of ["coms_send", "coms_stop"]) assert.equal(wrapPi.tools.get(gated)?.defaultActive, false);
		});

		const { workspace } = makeWorkspace();
		const sender = await startP2pPeer({ name: "sender", sessionId: "s-1241", project: "p-1241", cwd: workspace });
		const receiver = await startP2pPeer({ name: "receiver", sessionId: "r-1241", project: "p-1241", cwd: workspace });

		assert.deepEqual(sender.sendMessageCalls.find((c) => c.msg?.customType === "coms-welcome")?.opts, { triggerTurn: false });
		assert.deepEqual(receiver.sendMessageCalls.find((c) => c.msg?.customType === "coms-welcome")?.opts, { triggerTurn: false });

		const comsSend = sender.tools.get("coms_send");
		assert.equal("clearPrevious" in comsSend.parameters.properties, false);
		await assert.rejects(comsSend.execute("rej", { target: "receiver", prompt: "hi", clearPrevious: true }), /clearPrevious is no longer allowed/);

		await comsSend.execute("first", { target: "receiver", prompt: "p1" });
		const second = await comsSend.execute("second", { target: "receiver", prompt: "p2" });
		assert.match(second.content[0].text, /coms_queue_inspect/);
		assert.doesNotMatch(second.content[0].text, /clearPrevious/);
	});

	it("#1245: reads publishedTaskStore.list() once per writeLiveRegistry and prunes orphan sockets", async () => {
		assert.equal(summarizeTaskList([]), null);
		assert.deepEqual(summarizeTaskList([{ status: "pending" }, { status: "in_progress" }, { status: "completed" }]), { total: 3, completed: 1, in_progress: 1 });
		assert.strictEqual(loadPitasks(), loadPitasks());

		const { workspace } = makeWorkspace();
		let listCalls = 0;
		const mockStore = { filePath: join(workspace, "tasks.json"), list: () => { listCalls++; return [{ id: "1", status: "pending", subject: "T", blockedBy: [], assignee: "llm" }]; } };
		for (const sid of ["cp-1", "sp-1"]) {
			publishWorkloadSources({ agents: () => [], crons: () => [] }, sid);
			publishTaskStore(() => mockStore, sid);
		}
		const peer = await startP2pPeer({ name: "card-peer", sessionId: "cp-1", project: "p-1245", cwd: workspace });
		const sender = await startP2pPeer({ name: "sender-peer", sessionId: "sp-1", project: "p-1245", cwd: workspace });
		await waitUntil(() => listCalls >= 2);
		await new Promise((r) => setTimeout(r, 30));
		listCalls = 0;

		await peer.handlers.get("before_agent_start")!({}, makeCtx(workspace, "changed-pi-sid"));
		assert.equal(listCalls, 0);
		publishWorkloadSources({ agents: () => [], crons: () => [] }, "changed-pi-sid");
		publishTaskStore(() => mockStore, "changed-pi-sid");
		await peer.handlers.get("agent_start")!({}, makeCtx(workspace, "changed-pi-sid"));
		assert.equal(listCalls, 1);

		listCalls = 0;
		await sender.tools.get("coms_send").execute("busy", { target: "card-peer", prompt: "hi" });
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listCalls, 1);

		// Orphan socket pruning
		const comsDir = makeTempDir("coms-prune-");
		const socketsDir = join(comsDir, "sockets"), agentsDir = join(comsDir, "projects", "proj-p", "agents");
		mkdirSync(socketsDir, { recursive: true }); mkdirSync(agentsDir, { recursive: true });
		const aliveSock = join(socketsDir, "alive.sock"), orphanSock = join(socketsDir, "orphan.sock");
		writeFileSync(aliveSock, ""); writeFileSync(orphanSock, ""); writeFileSync(`${orphanSock}.ping`, "");
		const pingSrv = net.createServer((s) => s.destroy());
		await new Promise<void>((r) => pingSrv.listen(`${aliveSock}.ping`, r));
		writeFileSync(join(agentsDir, "alive-sess.json"), JSON.stringify({ coms_session_id: "alive-sess", name: "alive", pid: process.pid, endpoint: aliveSock }));
		try {
			await new ComsRegistry(comsDir).pruneStaleStartup();
			assert.equal(existsSync(orphanSock), false);
			assert.equal(existsSync(`${orphanSock}.ping`), false);
			assert.equal(existsSync(aliveSock), true);
		} finally {
			await new Promise<void>((r) => pingSrv.close(() => r()));
		}
	});

	it("#1246/#1248: coms_task_list/get filter completed blockers and delete/update enforce creator & in_progress guards", async () => {
		const { workspace } = makeWorkspace();
		const receiverStorePath = join(workspace, "receiver-tasks.json");
		const store = new TaskStore(receiverStorePath);
		const senderCreator = { type: "coms" as const, origin: "sender", session: "sender-1246", project: "" };
		const otherCreator = { type: "coms" as const, origin: "other", session: "other-1246", project: "" };

		const t1 = store.create("Done blocker", "d1", senderCreator);
		store.update(t1.id, { status: "completed" });
		const t2 = store.create("Open blocker", "d2", senderCreator);
		const t3 = store.create("Blocked task", "d3", senderCreator);
		const t4 = store.create("Downstream", "d4", senderCreator);
		store.update(t3.id, { addBlockedBy: [t1.id, t2.id], addBlocks: [t4.id] });
		const tForeign = store.create("Foreign", "df", otherCreator);
		const tUser = store.create("User", "du", senderCreator, undefined, undefined, "user");
		const tActive = store.create("Active", "da", senderCreator);
		store.update(tActive.id, { status: "in_progress" });

		const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
		const wsUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
		const receiverWs = createWsHubClient({
			url: wsUrl,
			hello: { sessionId: "receiver-1246", project: "p-1246", cwd: workspace, cname: "receiver", capabilities: ["session", "task"] },
			reconnect: false,
		});
		const senderWs = createWsHubClient({
			url: wsUrl,
			hello: { sessionId: "sender-1246", project: "p-1246", cwd: workspace, cname: "sender", capabilities: ["session", "task"] },
			reconnect: false,
		});
		let unpublishSenderWs: (() => void) | undefined;
		try {
			const taskHandlers = createSessionTaskRpcHandlers({ getStore: () => store, getScopeId: () => "receiver-1246" });
			for (const [method, fn] of Object.entries(taskHandlers)) receiverWs.handleRpc("task", method, fn);
			const receiverReady = new Promise<void>((res) => { receiverWs.onWelcome(() => res()); });
			receiverWs.connect();
			await receiverReady;

			const senderReady = new Promise<void>((res) => { senderWs.onWelcome(() => res()); });
			senderWs.connect();
			await senderReady;
			unpublishSenderWs = publishWsHubClient(() => senderWs, "sender-1246");

			const sender = await startP2pPeer({ name: "sender", sessionId: "sender-1246", project: "p-1246", cwd: workspace });
			await startP2pPeer({ name: "receiver", sessionId: "receiver-1246", project: "p-1246", cwd: workspace, piTasks: receiverStorePath });

			const listRes = await sender.tools.get("coms_task_list").execute("list", { target: "receiver" });
			const t3Line = String(listRes.content[0].text).split("\n").find((l) => l.startsWith(`#${t3.id} `))!;
			assert.match(t3Line, new RegExp(`\\[blocked by #${t2.id}\\]`));
			assert.doesNotMatch(t3Line, new RegExp(`#${t1.id}\\b`));
			assert.deepEqual(listRes.details.taskIds, [t2.id, t3.id, t4.id, tForeign.id, tUser.id, tActive.id, t1.id]);

			const getText = String((await sender.tools.get("coms_task_get").execute("get", { target: "receiver", task_id: t3.id })).content[0].text);
			assert.match(getText, new RegExp(`Blocked by: #${t2.id}\\n`));
			assert.doesNotMatch(getText, new RegExp(`Blocked by:.*#${t1.id}\\b`));

			await assert.rejects(sender.tools.get("coms_task_delete").execute("df", { target: "receiver", task_id: tForeign.id }), /Ownership denied/);
			await assert.rejects(sender.tools.get("coms_task_update").execute("uf", { target: "receiver", task_id: tForeign.id, subject: "x" }), /Ownership denied/);
			assert.deepEqual((await sender.tools.get("coms_task_delete").execute("da", { target: "receiver", task_id: tActive.id })).details, { blocked: true, reason: "in_progress" });
			assert.deepEqual((await sender.tools.get("coms_task_update").execute("ua", { target: "receiver", task_id: tActive.id, subject: "x" })).details, { blocked: true, reason: "in_progress" });
		} finally {
			unpublishSenderWs?.();
			senderWs.close();
			receiverWs.close();
			store.close();
			await server.stop();
		}
	});

	it("#1403: injects ask_user-blocked guidance for RPC and supervised peers, but never interactive TUI peers", async () => {
		const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
		try {
			const { workspace } = makeWorkspace();
			const cases = [
				{ name: "rpc-p", sid: "rpc-1403", mode: "rpc", envSup: undefined, expectGuidance: true },
				{ name: "tui-p", sid: "tui-1403", mode: "tui", envSup: undefined, expectGuidance: false },
				{ name: "sup-p", sid: "sup-1403", mode: "tui", envSup: "1", expectGuidance: true },
			] as const;

			for (const c of cases) {
				if (c.envSup) process.env.PI_COMS_SUPERVISED_PEER = c.envSup;
				else delete process.env.PI_COMS_SUPERVISED_PEER;
				const peer = await startP2pPeer({ name: c.name, sessionId: c.sid, project: `p-${c.sid}`, cwd: workspace, hasUI: true, mode: c.mode });
				const welcome = peer.messages.find((m) => m.customType === "coms-welcome")!;
				const sections: Record<string, string> = {};
				const res = await peer.handlers.get("before_agent_start")!({ systemPrompt: "BASE", systemPromptOptions: { sections } }, makeCtx(workspace, c.sid, undefined, { hasUI: true, mode: c.mode }));
				assert.equal(res, undefined);
				if (c.expectGuidance) {
					assert.match(welcome.content, /ask_user.*coms_send/s);
					assert.match(sections.coms_headless_peer ?? "", /ask_user.*coms_send/s);
				} else {
					assert.doesNotMatch(welcome.content, /ask_user is blocked/);
					assert.equal(sections.coms_headless_peer, undefined);
				}
			}
		} finally {
			if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
			else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
		}
	});
});
