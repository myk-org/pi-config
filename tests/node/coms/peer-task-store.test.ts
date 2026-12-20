/**
 * Regression tests for #1080 / #1890 — task store path resolution and strict fail-closed
 * `pi-ws-server` task RPC routing (zero local-disk fallback).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { createComsInboundTasks, resolvePeerTaskStorePath } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import pitasks, {
	createTasksAtStorePath,
	deleteTaskAtStorePath,
	getTaskAtStorePath,
	listTasksAtStorePath,
	resolveStorePath,
	taskStore,
	updateTaskAtStorePath,
} from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { withIsolatedComsEnv, withIsolatedHome } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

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
	presetGlobalSessionId?: string | null; piTasks?: string; piTaskScope?: string; probeTimeoutMs?: number;
}): Promise<FakePeer> {
	mkdirSync(join(opts.cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(opts.cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify({ coms_dir: opts.comsDir, ...(opts.probeTimeoutMs !== undefined ? { coms_probe_timeout_ms: opts.probeTimeoutMs } : {}) }),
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

async function sendSocketTaskManage(root: string, peerEndpoint: string, payload: Record<string, any>): Promise<any> {
	const replySock = join(root, `reply-${++seq}.sock`);
	let server: net.Server | undefined;
	cleanups.push(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));
	const replyP = new Promise<any>((res) => {
		server = net.createServer((sock) => {
			let buf = "";
			sock.on("data", (c) => {
				buf += c.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl < 0) return;
				const parsed = JSON.parse(buf.slice(0, nl));
				sock.end(JSON.stringify({ type: "ack", msg_id: parsed.msg_id }) + "\n");
				res(parsed);
			});
		});
	});
	await new Promise<void>((r) => server!.listen(replySock, () => r()));
	await new Promise<void>((res, rej) => {
		const client = net.createConnection({ path: peerEndpoint }, () =>
			client.write(
				JSON.stringify({
					type: "task_manage",
					msg_id: `tm-${seq}`,
					sender_session: "creator-s",
					sender_endpoint: replySock,
					sender_name: "creator",
					hops: 0,
					timestamp: new Date().toISOString(),
					...payload,
				}) + "\n",
			),
		);
		client.on("data", () => { client.end(); res(); }).once("error", rej);
	});
	return replyP;
}

describe("resolveStorePath, store-path helpers & resolvePeerTaskStorePath (#1080)", () => {
	it("resolves canonical store paths across task scope modes", () => {
		const prev = process.env.PI_TASKS;
		process.env.PI_TASKS = "off";
		try {
			assert.equal(resolveStorePath("pi-sess/01", { cwd: "/work/peer", piTasks: undefined, taskScope: "session" }), "/work/peer/.pi/tasks/tasks-pi-sess_01.json");
			assert.equal(resolveStorePath("", { cwd: "/work/peer", piTasks: undefined, taskScope: "session" }), undefined);
			assert.equal(resolveStorePath(undefined, { cwd: "/work/peer", piTasks: undefined, taskScope: "project" }), "/work/peer/.pi/tasks/tasks.json");
			assert.equal(resolveStorePath("s1", { cwd: "/work/peer", piTasks: "off", taskScope: "session" }), undefined);
			assert.equal(resolveStorePath("s1", { cwd: "/work/peer", piTasks: "./custom/board.json" }), "/work/peer/custom/board.json");
			assert.equal(resolveStorePath("s1", { cwd: "/work/peer", piTasks: "shared-board" }), join(homedir(), ".pi", "tasks", "shared-board.json"));
		} finally {
			if (prev === undefined) delete process.env.PI_TASKS; else process.env.PI_TASKS = prev;
		}
	});

	it("round-trips store-path CRUD helpers", () => {
		const dir = makeTempDir("store-path-ops-");
		const storePath = join(dir, ".pi", "tasks", "tasks-peer.json");
		const created = createTasksAtStorePath(storePath, [{ subject: "first", description: "d", createdBy: { type: "coms", origin: "planner", session: "p", project: "" } }]);
		assert.equal(getTaskAtStorePath(storePath, created[0].id)?.subject, "first");
		updateTaskAtStorePath(storePath, created[0].id, { subject: "renamed" });
		assert.equal(getTaskAtStorePath(storePath, created[0].id)?.subject, "renamed");
		assert.equal(deleteTaskAtStorePath(storePath, created[0].id), true);
		assert.equal(listTasksAtStorePath(storePath).length, 0);
	});

	it("rejects relative paths in createTasksAtStorePath", () => {
		assert.throws(
			() => createTasksAtStorePath("relative.json", [{ subject: "b", description: "", createdBy: { type: "local", origin: "s", session: "", project: "" } }]),
			/Valid absolute task store path required/,
		);
	});

	it("resolves peer task store paths safely without guessing from coms_session_id", async () => {
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: "/w/.pi/tasks/tasks.json" }), "/w/.pi/tasks/tasks.json");
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: null }), undefined);
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: "rel/tasks.json" }), undefined);
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "real-pi" }), "/w/.pi/tasks/tasks-real-pi.json");
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "" }), undefined);

		const emptyDir = makeTempDir("inbound-unres-");
		await assert.rejects(
			createComsInboundTasks([{ subject: "Orphan", description: "" }], { sender_session: "s", sender_name: "p" }, "", null),
			/\/pi-ws start/,
		);
		assert.equal(existsSync(join(emptyDir, ".pi", "tasks")), false);
	});
});

describe("coms peer task lifecycle regression (#1080 / #1890)", { concurrency: false }, () => {
	it("fails closed with actionable error when pi-ws-server task RPC is unavailable (never touches peer disk store)", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1890-fail-closed-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");
		const senderDir = join(root, "sender");

		const peerStorePath = join(peerDir, ".pi", "tasks", "tasks-peer-pi-1890.json");
		const seeded = createTasksAtStorePath(peerStorePath, [
			{ subject: "Existing disk task", description: "must not be read or mutated", createdBy: { type: "coms", origin: "lead", session: "s", project: "" } },
		]);
		const peer = await startComsPeer({ name: "worker-off", cwd: peerDir, comsDir, piSessionId: "peer-pi-1890", presetGlobalSessionId: null });
		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi-1890" });

		await assert.rejects(
			sender.tools.get("coms_tasks_create").execute("c1", { target: "worker-off", tasks: [{ subject: "Blocked", description: "d" }] }),
			/pi-ws-server is not running — run \/pi-ws start/,
		);
		await assert.rejects(
			sender.tools.get("coms_task_list").execute("l1", { target: "worker-off" }),
			/pi-ws-server is not running — run \/pi-ws start/,
		);
		await assert.rejects(
			sender.tools.get("coms_task_get").execute("g1", { target: "worker-off", task_id: seeded[0].id }),
			/pi-ws-server is not running — run \/pi-ws start/,
		);
		await assert.rejects(
			sender.tools.get("coms_task_update").execute("u1", { target: "worker-off", task_id: seeded[0].id, subject: "Mutated" }),
			/pi-ws-server is not running — run \/pi-ws start/,
		);
		await assert.rejects(
			sender.tools.get("coms_task_delete").execute("d1", { target: "worker-off", task_id: seeded[0].id }),
			/pi-ws-server is not running — run \/pi-ws start/,
		);

		const onDisk = listTasksAtStorePath(peerStorePath);
		assert.deepEqual(onDisk.map((task: any) => task.subject), ["Existing disk task"]);
		assert.ok(peer.comsSessionId);
	});

	it("handles socket task_manage create against live taskStore", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-tm-create-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");

		await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const peer = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });

		const createdReply = await sendSocketTaskManage(root, peer.endpoint, { action: "create", subject: "RPC task", description: "d", metadata: { tag: "v1" } });
		assert.equal(createdReply.error, null);
		assert.equal(createdReply.response.createdBy.session, "creator-s");
	});

	it("handles socket task_manage update against live taskStore", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-tm-update-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");

		await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const peer = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });

		const createdReply = await sendSocketTaskManage(root, peer.endpoint, { action: "create", subject: "RPC task", description: "d" });
		const updatedReply = await sendSocketTaskManage(root, peer.endpoint, { action: "update", task_id: createdReply.response.id, fields: { subject: "RPC updated" } });
		assert.equal(updatedReply.error, null);
		assert.equal(taskStore.get(createdReply.response.id)?.subject, "RPC updated");
	});

	it("returns not-found error for socket task_manage update on unknown task id", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-tm-missing-");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");

		await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const peer = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });

		const missingReply = await sendSocketTaskManage(root, peer.endpoint, { action: "update", task_id: "999", fields: { subject: "x" } });
		assert.match(String(missingReply.error), /Task #999 not found/);
	});

	it("logs tasks_auto_create_skipped on coms_send when ws-hub bridge is not connected", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1890-log-");
		const tmpHome = join(root, "home");
		const comsDir = join(root, "coms");
		const peerDir = join(root, "peer");
		const senderDir = join(root, "sender");

		await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });
		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi" });

		const prevGlobalSid = (globalThis as any).__piConfigSessionId;
		const restoreHome = withIsolatedHome(tmpHome);
		try {
			delete process.env.__PI_CONFIG_SESSION_ID;
			setGlobalSessionId("log-err-sid");
			clearLogLevelCache();
			await sender.tools.get("coms_send").execute("s-drop", { target: "worker", prompt: "w", tasks: [{ subject: "Drop", description: "" }] });
			const logContent = readFileSync(getPiLogPath("coms")!, "utf8");
			assert.match(logContent, /\[error\] \[coms\] tasks_auto_create_skipped/);
		} finally {
			restoreHome();
			if (prevGlobalSid === undefined) delete (globalThis as any).__piConfigSessionId; else (globalThis as any).__piConfigSessionId = prevGlobalSid;
			clearLogLevelCache();
		}
	});

	it("fails closed over connected ws-hub when target peer has no pi_session_id", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1890-no-pisid-");
		const comsDir = join(root, "coms");
		const senderDir = join(root, "sender");
		const legDir = join(root, "leg");

		const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
		cleanups.push(() => server.stop());

		const senderWs = createWsHubClient({
			url: `ws://127.0.0.1:${server.port}/ws/peer`,
			hello: { sessionId: "lead-pi", project: "test-proj", cwd: senderDir, cname: "lead", capabilities: ["session", "task"] },
			reconnect: false,
		});
		cleanups.push(() => senderWs.close());
		const welcomed = new Promise<void>((res) => { senderWs.onWelcome(() => res()); });
		senderWs.connect();
		await welcomed;
		cleanups.push(publishWsHubClient(() => senderWs, "lead-pi"));

		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi" });
		const legPeer = await startComsPeer({ name: "leg-peer", cwd: legDir, comsDir, piSessionId: "tmp-sid", presetGlobalSessionId: null });
		const legRegPath = join(comsDir, "projects", "test-proj", "agents", `${legPeer.comsSessionId}.json`);
		const rawLeg = JSON.parse(readFileSync(legRegPath, "utf8"));
		rawLeg.pi_session_id = "";
		delete rawLeg.task_store_path;
		writeFileSync(legRegPath, JSON.stringify(rawLeg, null, 2));

		await assert.rejects(
			sender.tools.get("coms_tasks_create").execute("f2", { target: "leg-peer", tasks: [{ subject: "x", description: "" }] }),
			/no pi_session_id registered on pi-ws-server/,
		);
		assert.equal(existsSync(join(legDir, ".pi", "tasks")), false);
	});
});
