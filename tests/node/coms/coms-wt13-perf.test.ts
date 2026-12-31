import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { isComsInboundCustomType } from "../../../extensions/coms/coms-shared.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { createSessionTaskRpcHandlers } from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
const testHub = useTestComsHub();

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

async function startP2pPeer(opts: { name: string; sessionId: string; piSessionId?: string; project?: string; cwd: string; piTasks?: string; hasUI?: boolean; mode?: string }): Promise<FakePi> {
	const pi = createFakePi({ cname: opts.name, project: opts.project ?? "default" });
	startedPeers.push(pi);
	const prev = process.env.PI_TASKS;
	if (opts.piTasks !== undefined) process.env.PI_TASKS = opts.piTasks;
	try { withSubagentChildEnv(undefined, () => { comsP2p(pi as any); }); }
	finally { if (prev === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prev; }
	(globalThis as any).__piConfigSessionId = opts.sessionId;
	await pi.handlers.get("session_start")!({}, makeCtx(opts.cwd, opts.piSessionId ?? opts.sessionId, undefined, { hasUI: opts.hasUI, mode: opts.mode }));
	return pi;
}

describe("WT-13 coms & tasks performance/correctness", { concurrency: false }, () => {
	it("delivers across projects by session id and by name", async () => {
		const { workspace } = makeWorkspace();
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

	it("#1246/#1248: coms_task_delete/update enforce creator & in_progress guards", async () => {
		const { workspace } = makeWorkspace();
		const receiverStorePath = join(workspace, "receiver-tasks.json");
		const store = new TaskStore(receiverStorePath);
		const senderCreator = { type: "coms" as const, origin: "sender", session: "sender-1246", project: "" };
		const otherCreator = { type: "coms" as const, origin: "other", session: "other-1246", project: "" };

		const tForeign = store.create("Foreign", "df", otherCreator);
		const tActive = store.create("Active", "da", senderCreator);
		store.update(tActive.id, { status: "in_progress" });

		const wsUrl = testHub.getHub().wsPeerUrl;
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
		let unpublishReceiverWs: (() => void) | undefined;
		try {
			const taskHandlers = createSessionTaskRpcHandlers({ getStore: () => store, getScopeId: () => "receiver-1246" });
			for (const [method, fn] of Object.entries(taskHandlers)) receiverWs.handleRpc("task", method, fn);
			const receiverReady = new Promise<void>((res) => { receiverWs.onWelcome(() => res()); });
			receiverWs.connect();
			await receiverReady;
			unpublishReceiverWs = publishWsHubClient(() => receiverWs, "receiver-1246");

			const senderReady = new Promise<void>((res) => { senderWs.onWelcome(() => res()); });
			senderWs.connect();
			await senderReady;
			unpublishSenderWs = publishWsHubClient(() => senderWs, "sender-1246");

			const sender = await startP2pPeer({ name: "sender", sessionId: "sender-1246", project: "p-1246", cwd: workspace });
			await startP2pPeer({ name: "receiver", sessionId: "receiver-1246", project: "p-1246", cwd: workspace, piTasks: receiverStorePath });

			await assert.rejects(sender.tools.get("coms_task_delete").execute("df", { target: "receiver", task_id: tForeign.id }), /Ownership denied/);
			await assert.rejects(sender.tools.get("coms_task_update").execute("uf", { target: "receiver", task_id: tForeign.id, subject: "x" }), /Ownership denied/);
			assert.deepEqual((await sender.tools.get("coms_task_delete").execute("da", { target: "receiver", task_id: tActive.id })).details, { blocked: true, reason: "in_progress" });
			assert.deepEqual((await sender.tools.get("coms_task_update").execute("ua", { target: "receiver", task_id: tActive.id, subject: "x" })).details, { blocked: true, reason: "in_progress" });
		} finally {
			unpublishSenderWs?.();
			unpublishReceiverWs?.();
			senderWs.close();
			receiverWs.close();
			store.close();
		}
	});
});
