/**
 * Regression tests for #1080 / #1890 — task store path resolution and strict fail-closed
 * `pi-ws-server` task RPC routing (zero local-disk fallback).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import pitasks, {
	createSessionTaskRpcHandlers,
	taskStore,
} from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
const { getHub } = useTestComsHub();

interface FakePeer {
	name: string;
	tools: Map<string, any>;
	handlers: Map<string, any>;
	messages: any[];
	comsSessionId: string;
	endpoint: string;
	cwd: string;
	shutdown: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];
let seq = 0;

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
	resetSessionBridge({ all: true });
});

function createFakePi(name: string, project = "test-proj") {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const messages: any[] = [];
	return {
		tools, handlers, messages,
		registerFlag() {},
		getFlag: (f: string) => (f === "cname" ? name : f === "project" ? project : undefined),
		registerTool: (t: any) => tools.set(t.name, t),
		registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
		getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
		on: (e: string, h: any) => handlers.set(e, h),
		sendMessage: (m: any) => messages.push(m),
		events: { on() {}, emit() {} },
	};
}

function withSavedEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(overrides)) {
		saved[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

async function startComsPeer(opts: {
	name: string; cwd: string; comsDir: string; piSessionId?: string;
	presetGlobalSessionId?: string | null; piTasks?: string; piTaskScope?: string;
}): Promise<FakePeer> {
	mkdirSync(join(opts.cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(opts.cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify({ coms_dir: opts.comsDir }),
	);
	cleanups.push(withIsolatedComsEnv(opts.comsDir));
	clearSettingsCache();

	const fakePi = createFakePi(opts.name);
	const prevGlobalSid = (globalThis as any).__piConfigSessionId;
	if (!opts.presetGlobalSessionId) delete (globalThis as any).__piConfigSessionId;
	else (globalThis as any).__piConfigSessionId = opts.presetGlobalSessionId;

	let self: { sessionId: string; endpoint: string } | null = null;
	let runtime!: ReturnType<typeof createComsPeerRuntime>;
	try {
		await withSavedEnv(
			{ PI_SUBAGENT_CHILD: undefined, PI_ONESHOT: undefined, PI_TASKS: opts.piTasks, PI_TASK_SCOPE: opts.piTaskScope },
			async () => {
				runtime = createComsPeerRuntime(fakePi as any, { deferred: false, comsDir: opts.comsDir, registerSignalHandlers: false });
				const startHandler = fakePi.handlers.get("session_start");
				const shutdownHandler = fakePi.handlers.get("session_shutdown");
				cleanups.push(() => shutdownHandler());
				await startHandler({}, {
					cwd: opts.cwd, model: { id: "test-model" }, hasUI: false, ui: { notify() {} },
					getContextUsage: () => ({ percent: 0 }),
					sessionManager: opts.piSessionId !== undefined ? { getSessionId: () => opts.piSessionId } : undefined,
				});
				self = runtime.getSelf();
			},
		);
	} finally {
		if (prevGlobalSid === undefined) delete (globalThis as any).__piConfigSessionId;
		else (globalThis as any).__piConfigSessionId = prevGlobalSid;
	}

	const liveSelf = self as { sessionId: string; endpoint: string } | null;
	assert.ok(liveSelf?.sessionId);
	return { name: opts.name, tools: fakePi.tools, handlers: fakePi.handlers, messages: fakePi.messages, comsSessionId: liveSelf.sessionId, endpoint: liveSelf.endpoint, cwd: opts.cwd, shutdown: () => runtime.stop() };
}

async function bootPeerPitasks(opts: { cwd: string; piSessionId?: string; piTasks?: string; piTaskScope?: string }): Promise<TaskStore> {
	const handlers = new Map<string, Function>();
	return withSavedEnv(
		{ PI_SUBAGENT_CHILD: undefined, PI_ONESHOT: undefined, PI_TASKS: opts.piTasks, PI_TASK_SCOPE: opts.piTaskScope },
		async () => {
			pitasks({ on: (n: string, fn: Function) => handlers.set(n, fn), registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on: () => () => {}, emit() {} } } as any);
			cleanups.push(() => handlers.get("session_shutdown")?.());
			await handlers.get("session_start")!({ reason: "startup" }, {
				cwd: opts.cwd, ui: { setWidget() {} },
				sessionManager: opts.piSessionId !== undefined ? { getSessionId: () => opts.piSessionId } : undefined,
			});
			return taskStore;
		},
	);
}

async function sendHubTaskManage(root: string, peerSessionId: string, payload: Record<string, any>): Promise<any> {
	let resolveReply!: (v: any) => void;
	const replyP = new Promise<any>((res) => { resolveReply = res; });
	const probeSid = `creator-probe-${++seq}`;
	const probe = await getHub().registerPeer({
		sessionId: probeSid,
		name: `creator-${seq}`,
		project: "test-proj",
		cwd: root,
		rpcHandlers: {
			reply: async (params) => {
				resolveReply(params);
				return { ok: true };
			},
		},
	});
	cleanups.push(() => probe.close());
	await getHub().server.hub.callPeerRpc(peerSessionId, "coms", "task_manage", {
		type: "task_manage",
		msg_id: `tm-${seq}`,
		sender_session: "creator-s",
		sender_endpoint: probe.endpoint,
		sender_name: "creator",
		hops: 0,
		timestamp: new Date().toISOString(),
		...payload,
	});
	return replyP;
}

async function registerCustomHubPeer(opts: {
	sessionId: string;
	name: string;
	cwd: string;
	piSessionId?: string;
	taskStorePath?: string | null;
	onTaskManage?: (params: any, client: ReturnType<typeof createWsHubClient>) => Promise<any> | any;
	onDeliver?: (params: any) => Promise<any> | any;
}) {
	const client = createWsHubClient({
		url: getHub().wsPeerUrl,
		hello: { sessionId: opts.sessionId, project: "test-proj", cwd: opts.cwd, cname: opts.name, capabilities: ["session", "coms"] },
		reconnect: false,
	});
	cleanups.push(() => client.close());
	if (opts.onTaskManage) {
		client.handleRpc("coms", "task_manage", (p) => opts.onTaskManage!(p, client));
	}
	if (opts.onDeliver) {
		client.handleRpc("coms", "deliver", (p) => opts.onDeliver!(p));
	} else {
		client.handleRpc("coms", "deliver", () => ({ ok: true }));
	}
	const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
	client.connect();
	await welcomed;
	const register = async (overrides: { pi_session_id?: string; task_store_path?: string | null } = {}) => {
		await client.rpc("coms", "register", {
			coms_session_id: opts.sessionId,
			name: opts.name,
			project: "test-proj",
			purpose: "",
			model: "m",
			color: "#36F9F6",
			pid: process.pid,
			endpoint: `ws-hub://${opts.sessionId}`,
			cwd: opts.cwd,
			started_at: new Date().toISOString(),
			explicit: false,
			...(overrides.pi_session_id !== undefined
				? { pi_session_id: overrides.pi_session_id }
				: opts.piSessionId !== undefined
					? { pi_session_id: opts.piSessionId }
					: {}),
			...(overrides.task_store_path !== undefined
				? { task_store_path: overrides.task_store_path }
				: opts.taskStorePath !== undefined
					? { task_store_path: opts.taskStorePath }
					: {}),
		});
	};
	await register();
	return { client, register };
}

describe("coms peer task lifecycle regression (#1080 / #1890)", { concurrency: false }, () => {
	it("handles ws-hub task_manage update against live taskStore", async () => {
		const root = makeTempDir("c1080-tm-update-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");

		await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const peer = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });

		const createdReply = await sendHubTaskManage(root, peer.comsSessionId, { action: "create", subject: "RPC task", description: "d" });
		const updatedReply = await sendHubTaskManage(root, peer.comsSessionId, { action: "update", task_id: createdReply.response.id, fields: { subject: "RPC updated" } });
		assert.equal(updatedReply.error, null);
		assert.equal(taskStore.get(createdReply.response.id)?.subject, "RPC updated");
	});

	it("fails closed over connected ws-hub when target peer has no pi_session_id", async () => {
		const root = makeTempDir("c1890-no-pisid-");
		const comsDir = join(root, "coms");
		const senderDir = join(root, "sender");
		const legDir = join(root, "leg");
		mkdirSync(legDir, { recursive: true });

		const senderWs = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: "lead-pi", project: "test-proj", cwd: senderDir, cname: "lead", capabilities: ["session", "task"] },
			reconnect: false,
		});
		cleanups.push(() => senderWs.close());
		const welcomed = new Promise<void>((res) => { senderWs.onWelcome(() => res()); });
		senderWs.connect();
		await welcomed;
		cleanups.push(publishWsHubClient(() => senderWs, "lead-pi"));

		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi" });
		await registerCustomHubPeer({ sessionId: "leg-peer-sid", name: "leg-peer", cwd: legDir, piSessionId: "" });

		await assert.rejects(
			sender.tools.get("coms_tasks_create").execute("f2", { target: "leg-peer", tasks: [{ subject: "x", description: "" }] }),
			/no pi_session_id registered on pi-ws-server/,
		);
		assert.equal(existsSync(join(legDir, ".pi", "tasks")), false);
	});

	it("attaches sender-scoped task reminders over ws-hub on subsequent coms_send", async () => {
		const root = makeTempDir("c1890-reminder-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");
		const senderDir = join(root, "sender");

		const peerLiveStore = await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const workerWs = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: "worker-pi", project: "test-proj", cwd: peerDir, cname: "worker", capabilities: ["session", "task"] },
			reconnect: false,
		});
		cleanups.push(() => workerWs.close());
		const taskHandlers = createSessionTaskRpcHandlers({ getStore: () => peerLiveStore, getScopeId: () => "worker-pi" });
		for (const [method, fn] of Object.entries(taskHandlers)) workerWs.handleRpc("task", method, fn);
		const workerReady = new Promise<void>((res) => { workerWs.onWelcome(() => res()); });
		workerWs.connect();
		await workerReady;

		const senderWs = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: "lead-pi", project: "test-proj", cwd: senderDir, cname: "lead", capabilities: ["session", "task"] },
			reconnect: false,
		});
		cleanups.push(() => senderWs.close());
		const senderReady = new Promise<void>((res) => { senderWs.onWelcome(() => res()); });
		senderWs.connect();
		await senderReady;
		cleanups.push(publishWsHubClient(() => senderWs, "lead-pi"));

		const worker = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });
		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi" });

		await sender.tools.get("coms_send").execute("s1", {
			target: "worker",
			prompt: "Initial work",
			tasks: [{ subject: "Delegated task", description: "d" }],
		});
		assert.equal(peerLiveStore.get("1")?.subject, "Delegated task");

		peerLiveStore.create("Unrelated task", "other", { type: "coms", origin: "other", session: "other-session", project: "test-proj" });

		await sender.tools.get("coms_send").execute("s2", { target: "worker", prompt: "Status check" });

		const firstInbound = worker.messages.find((m) => String(m.content).includes("Initial work"));
		assert.ok(firstInbound);
		await worker.handlers.get("message_start")!({ message: { role: "custom", ...firstInbound } });
		await worker.handlers.get("agent_end")!({}, {
			cwd: peerDir,
			sessionManager: {
				getSessionId: () => "worker-pi",
				getEntries: () => [],
				getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ack" }] } }],
			},
		});

		const secondInbound = worker.messages.find((m) => String(m.content).includes("Status check"));
		assert.ok(secondInbound);
		const secondText = String(secondInbound.content);
		assert.match(secondText, /Status check/);
		assert.match(secondText, /Reminder - Tasks assigned to you by lead:\n#1 \[pending\] Delegated task/);
		assert.doesNotMatch(secondText, /Unrelated task/);
	});
});
