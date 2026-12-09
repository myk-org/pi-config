/**
 * Regression tests for #1080 — coms peer task operations must resolve the exact TaskStore
 * file the target peer reads, never guess from `coms_session_id`, and fail explicitly when
 * the write cannot be verified through the read path.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { createComsInboundTasks, resolvePeerTaskStorePath } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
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

async function startAckServer(sockPath: string, onConnect?: (sock: net.Socket) => void): Promise<net.Server> {
	const server = net.createServer((sock) => {
		onConnect?.(sock);
		sock.on("data", (chunk) => {
			const nl = chunk.toString("utf8").indexOf("\n");
			if (nl < 0) return;
			const parsed = JSON.parse(chunk.toString("utf8").slice(0, nl));
			sock.write(JSON.stringify({ type: "ack", msg_id: parsed.msg_id ?? "" }) + "\n");
			sock.end();
		});
		sock.once("error", () => sock.destroy());
	});
	cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
	await new Promise<void>((r) => server.listen(sockPath, () => r()));
	return server;
}

describe("resolveStorePath, store-path helpers & resolvePeerTaskStorePath (#1080)", () => {
	it("resolves canonical store paths across session/project/PI_TASKS modes and round-trips CRUD", async () => {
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

		const dir = makeTempDir("store-path-ops-");
		const storePath = join(dir, ".pi", "tasks", "tasks-peer.json");
		const created = createTasksAtStorePath(storePath, [{ subject: "first", description: "d", createdBy: { type: "coms", origin: "planner", session: "p", project: "" } }]);
		assert.equal(getTaskAtStorePath(storePath, created[0].id)?.subject, "first");
		updateTaskAtStorePath(storePath, created[0].id, { subject: "renamed" });
		assert.equal(getTaskAtStorePath(storePath, created[0].id)?.subject, "renamed");
		assert.equal(deleteTaskAtStorePath(storePath, created[0].id), true);
		assert.equal(listTasksAtStorePath(storePath).length, 0);
		assert.throws(() => createTasksAtStorePath("relative.json", [{ subject: "b", description: "", createdBy: { type: "local", origin: "s", session: "", project: "" } }]), /Valid absolute task store path required/);

		// resolvePeerTaskStorePath & createComsInboundTasks safety
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: "/w/.pi/tasks/tasks.json" }), "/w/.pi/tasks/tasks.json");
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: null }), undefined);
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "p1", task_store_path: "rel/tasks.json" }), undefined);
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "real-pi" }), "/w/.pi/tasks/tasks-real-pi.json");
		assert.equal(resolvePeerTaskStorePath({ name: "i", cwd: "/w", coms_session_id: "u1", pi_session_id: "" }), undefined);

		const emptyDir = makeTempDir("inbound-unres-");
		assert.equal(await createComsInboundTasks([{ subject: "Orphan", description: "" }], { sender_session: "s", sender_name: "p" }, "", emptyDir), 0);
		assert.equal(existsSync(join(emptyDir, ".pi", "tasks")), false);
	});
});

describe("coms peer task lifecycle regression (#1080)", { concurrency: false }, () => {
	it("routes CRUD to pi_session_id store (not coms ULID), ignores mid-session PI_TASKS mutation, and rejects deleted-task update race", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-crud-");
		const comsDir = join(root, "coms"), peerDir = join(root, "peer"), senderDir = join(root, "sender");

		const peerLiveStore = await bootPeerPitasks({ cwd: peerDir, piSessionId: "real-pi-uuid-1077" });
		const peer = await startComsPeer({ name: "impl-1077", cwd: peerDir, comsDir, piSessionId: "real-pi-uuid-1077", presetGlobalSessionId: null });
		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi-uuid" });
		assert.notEqual(peer.comsSessionId, "real-pi-uuid-1077");

		const created = await sender.tools.get("coms_tasks_create").execute("c1", {
			target: "impl-1077",
			tasks: [{ subject: "First task", description: "d1" }, { subject: "Second task", description: "d2" }],
		});
		assert.deepEqual(created.details.taskIds, ["1", "2"]);
		assert.equal(created.details.storePath, peerLiveStore.filePath);
		assert.equal(existsSync(join(peerDir, ".pi", "tasks", `tasks-${peer.comsSessionId}.json`)), false);

		assert.match((await sender.tools.get("coms_task_get").execute("g1", { target: "impl-1077", task_id: "1" })).content[0].text, /Task #1: First task/);
		await sender.tools.get("coms_task_update").execute("u1", { target: "impl-1077", task_id: "1", subject: "First updated" });
		await sender.tools.get("coms_task_delete").execute("d2", { target: "impl-1077", task_id: "2" });
		const listed = await sender.tools.get("coms_task_list").execute("l1", { target: "impl-1077" });
		assert.match(listed.content[0].text, /#1 \[pending\] First updated/);
		assert.doesNotMatch(listed.content[0].text, /Second task/);

		// Mid-session PI_TASKS env mutation must not misroute live advertised store
		await withSavedEnv({ PI_TASKS: join(root, "misrouted.json"), PI_TASK_SCOPE: "project" }, async () => {
			await sender.tools.get("coms_send").execute("s-busy", { target: "impl-1077", prompt: "refresh" });
			const reg = JSON.parse(readFileSync(join(comsDir, "projects", "test-proj", "agents", `${peer.comsSessionId}.json`), "utf8"));
			assert.equal(reg.task_store_path, peerLiveStore.filePath);
			assert.equal(existsSync(join(root, "misrouted.json")), false);
		});

		// Concurrent deletion before store write rejects coms_task_update
		const racingParams: Record<string, any> = { target: "impl-1077", task_id: "1" };
		Object.defineProperty(racingParams, "subject", {
			enumerable: true,
			get() { deleteTaskAtStorePath(peerLiveStore.filePath!, "1"); return "Late"; },
		});
		await assert.rejects(sender.tools.get("coms_task_update").execute("u-race", racingParams), /Task #1 not found on impl-1077/);
	});

	it("supports PI_TASK_SCOPE=project, coms_send task reminders, and socket task_manage create/update/not-found", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-proj-");
		const comsDir = join(root, "coms"), peerDir = join(root, "peer"), senderDir = join(root, "sender");

		const peerLiveStore = await bootPeerPitasks({ cwd: peerDir, piSessionId: "worker-pi", piTaskScope: "project" });
		const peer = await startComsPeer({ name: "worker", cwd: peerDir, comsDir, piSessionId: "worker-pi", presetGlobalSessionId: null, piTaskScope: "project" });
		const sender = await startComsPeer({ name: "lead", cwd: senderDir, comsDir, piSessionId: "lead-pi" });

		await sender.tools.get("coms_send").execute("s1", { target: "worker", prompt: "Delegation", tasks: [{ subject: "Delegated task", description: "d" }] });
		assert.deepEqual(readdirSync(join(peerDir, ".pi", "tasks")), ["tasks.json"]);
		assert.equal(peerLiveStore.filePath, join(peerDir, ".pi", "tasks", "tasks.json"));

		await sender.tools.get("coms_send").execute("s2", { target: "worker", prompt: "Status check" });
		const firstInbound = peer.messages.find((m) => m?.details?.msg_id);
		await peer.handlers.get("message_start")({ message: { role: "custom", ...firstInbound } });
		await peer.handlers.get("agent_end")({ messages: [] }, { cwd: peerDir, hasUI: false, ui: { notify() {} }, sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: "ack 1" } }] } });
		assert.match(peer.messages.map((m) => String(m?.content ?? "")).join("\n"), /Reminder - Tasks assigned to you by lead:\n#1 \[pending\] Delegated task/);

		// Socket task_manage create, update, and not-found
		const sendTaskManage = async (payload: Record<string, any>) => {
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
				const client = net.createConnection({ path: peer.endpoint }, () => client.write(JSON.stringify({ type: "task_manage", msg_id: `tm-${seq}`, sender_session: "creator-s", sender_endpoint: replySock, sender_name: "creator", hops: 0, timestamp: new Date().toISOString(), ...payload }) + "\n"));
				client.on("data", () => { client.end(); res(); }).once("error", rej);
			});
			return replyP;
		};
		const createdReply = await sendTaskManage({ action: "create", subject: "RPC task", description: "d", metadata: { tag: "v1" } });
		assert.equal(createdReply.error, null);
		assert.equal(createdReply.response.createdBy.session, "creator-s");
		const updatedReply = await sendTaskManage({ action: "update", task_id: createdReply.response.id, fields: { subject: "RPC updated" } });
		assert.equal(updatedReply.error, null);
		assert.equal(taskStore.get(createdReply.response.id)?.subject, "RPC updated");
		assert.match(String((await sendTaskManage({ action: "update", task_id: "999", fields: { subject: "x" } })).error), /Task #999 not found/);
	});

	it("fails closed on PI_TASKS=off, legacy missing pi_session_id, unwritable fs, and logs skipped/failed task writes", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-fail-");
		const tmpHome = join(root, "home"), comsDir = join(root, "coms");
		const sender = await startComsPeer({ name: "sender", cwd: join(root, "sender"), comsDir, piSessionId: "sender-sid" });

		// 1. PI_TASKS=off
		await startComsPeer({ name: "off-peer", cwd: join(root, "off"), comsDir, piSessionId: "off-sid", piTasks: "off" });
		await assert.rejects(sender.tools.get("coms_tasks_create").execute("f1", { target: "off-peer", tasks: [{ subject: "x", description: "" }] }), /no addressable task store/);

		// 2. Legacy registry lacking pi_session_id & task_store_path
		const legDir = join(root, "leg");
		const legPeer = await startComsPeer({ name: "leg-peer", cwd: legDir, comsDir, piSessionId: "tmp-sid", presetGlobalSessionId: null });
		const legRegPath = join(comsDir, "projects", "test-proj", "agents", `${legPeer.comsSessionId}.json`);
		const rawLeg = JSON.parse(readFileSync(legRegPath, "utf8"));
		rawLeg.pi_session_id = "";
		delete rawLeg.task_store_path;
		writeFileSync(legRegPath, JSON.stringify(rawLeg, null, 2));
		await assert.rejects(sender.tools.get("coms_tasks_create").execute("f2", { target: "leg-peer", tasks: [{ subject: "x", description: "" }] }), /no addressable task store/);
		assert.equal(existsSync(join(legDir, ".pi", "tasks")), false);

		// 3. Unwritable .pi/tasks + error logging verification
		const fsDir = join(root, "fs-fail");
		await startComsPeer({ name: "fs-peer", cwd: fsDir, comsDir, piSessionId: "fs-sid", presetGlobalSessionId: null });
		writeFileSync(join(fsDir, ".pi", "tasks"), "not-a-dir");
		await assert.rejects(sender.tools.get("coms_tasks_create").execute("f3", { target: "fs-peer", tasks: [{ subject: "x", description: "" }] }), /Failed to create tasks on fs-peer/);

		const prevGlobalSid = (globalThis as any).__piConfigSessionId;
		const restoreHome = withIsolatedHome(tmpHome);
		try {
			delete process.env.__PI_CONFIG_SESSION_ID;
			setGlobalSessionId("log-err-sid");
			clearLogLevelCache();
			assert.equal(await createComsInboundTasks([{ subject: "Lost", description: "" }], { sender_session: "s", sender_name: "p" }, "fs-sid", fsDir), 0);
			await sender.tools.get("coms_send").execute("s-drop", { target: "off-peer", prompt: "w", tasks: [{ subject: "Drop", description: "" }] });
			const logContent = readFileSync(getPiLogPath("coms")!, "utf8");
			assert.match(logContent, /\[error\] \[coms\] create_coms_inbound_tasks_failed/);
			assert.match(logContent, /\[error\] \[coms\] tasks_auto_create_skipped/);
		} finally {
			restoreHome();
			if (prevGlobalSid === undefined) delete (globalThis as any).__piConfigSessionId; else (globalThis as any).__piConfigSessionId = prevGlobalSid;
			clearLogLevelCache();
		}
	});

	it("verifies legacy peers via live task_manage (succeeds when visible; fails closed on mismatch, nack, or timeout)", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-leg-");
		const comsDir = join(root, "coms");
		const sender = await startComsPeer({ name: "sender", cwd: join(root, "sender"), comsDir, piSessionId: "sender-sid", probeTimeoutMs: 100 });
		const agentsDir = join(comsDir, "projects", "test-proj", "agents");
		mkdirSync(agentsDir, { recursive: true });

		// 1. Legacy peer on default store -> task_manage list confirms visibility
		const okDir = join(root, "leg-ok");
		const okStore = await bootPeerPitasks({ cwd: okDir, piSessionId: "leg-ok-sid" });
		const okPeer = await startComsPeer({ name: "leg-ok", cwd: okDir, comsDir, piSessionId: "leg-ok-sid", presetGlobalSessionId: null });
		const okReg = join(agentsDir, `${okPeer.comsSessionId}.json`);
		const rawOk = JSON.parse(readFileSync(okReg, "utf8"));
		delete rawOk.task_store_path;
		writeFileSync(okReg, JSON.stringify(rawOk, null, 2));
		assert.match((await sender.tools.get("coms_tasks_create").execute("c-ok", { target: "leg-ok", tasks: [{ subject: "Confirmed", description: "" }] })).content[0].text, /Created 1 tasks on leg-ok/);
		assert.equal(okStore.list().some((x) => x.subject === "Confirmed"), true);

		// 2. Legacy peer on custom PI_TASKS board -> verification rejects & rolls back guessed file
		const custDir = join(root, "leg-cust");
		const customBoard = join(root, "custom-board.json");
		const custStore = await bootPeerPitasks({ cwd: custDir, piSessionId: "leg-cust-sid", piTasks: customBoard });
		custStore.create("Unrelated", "", { type: "local", origin: "user", session: "", project: custDir });
		const custPeer = await startComsPeer({ name: "leg-cust", cwd: custDir, comsDir, piSessionId: "leg-cust-sid", presetGlobalSessionId: null, piTasks: customBoard });
		const custReg = join(agentsDir, `${custPeer.comsSessionId}.json`);
		const rawCust = JSON.parse(readFileSync(custReg, "utf8"));
		delete rawCust.task_store_path;
		writeFileSync(custReg, JSON.stringify(rawCust, null, 2));
		await assert.rejects(sender.tools.get("coms_tasks_create").execute("c-cust", { target: "leg-cust", tasks: [{ subject: "Missed", description: "" }] }), /Failed to create tasks on leg-cust/);
		assert.equal(existsSync(join(custDir, ".pi", "tasks", "tasks-leg-cust-sid.json")), false);

		// 3. Legacy peer nack & timeout -> fail closed without leaving guessed file
		for (const [kind, delayMs] of [["nack", 0], ["timeout", 400]] as const) {
			const peerDir = join(root, `leg-${kind}`);
			const sockPath = join(root, `leg-${kind}.sock`);
			const srv = net.createServer((sock) => {
				sock.on("data", (c) => {
					const nl = c.toString("utf8").indexOf("\n");
					if (nl < 0) return;
					const parsed = JSON.parse(c.toString("utf8").slice(0, nl));
					if (kind === "nack") sock.end(JSON.stringify({ type: "nack", msg_id: parsed.msg_id ?? "", error: "unsupported" }) + "\n");
					else setTimeout(() => { if (!sock.destroyed) sock.end(JSON.stringify({ type: "ack", msg_id: parsed.msg_id ?? "" }) + "\n"); }, delayMs);
				});
				sock.once("error", () => sock.destroy());
			});
			cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
			await new Promise<void>((r) => srv.listen(sockPath, () => r()));
			writeFileSync(join(agentsDir, `leg-${kind}.json`), JSON.stringify({
				coms_session_id: `leg-${kind}`, name: `leg-${kind}`, purpose: "", model: "m", color: "#36F9F6",
				pid: process.pid, endpoint: sockPath, cwd: peerDir, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
				explicit: false, version: 1, pi_session_id: `leg-${kind}-pi`,
			}));
			await assert.rejects(
				sender.tools.get("coms_tasks_create").execute(`c-${kind}`, { target: `leg-${kind}`, tasks: [{ subject: "Fail", description: "" }] }),
				kind === "timeout" ? /timed out waiting for task_manage list/ : /Failed to create tasks/,
			);
			assert.equal(existsSync(join(peerDir, ".pi", "tasks", `tasks-leg-${kind}-pi.json`)), false);
		}
	});

	it("rolls back created tasks & report blockers on verification failure while preserving concurrent blockers", async (t) => {
		if (process.platform === "win32") return t.skip("unix sockets only");
		const root = makeTempDir("c1080-rb-");
		const comsDir = join(root, "coms"), peerDir = join(root, "peer");
		const sender = await startComsPeer({ name: "sender", cwd: join(root, "sender"), comsDir, piSessionId: "sender-sid" });
		const agentsDir = join(comsDir, "projects", "test-proj", "agents");

		const writeEntry = (name: string, sockPath: string, storePath: string, ts: string) => {
			writeFileSync(join(agentsDir, `${name}-sid.json`), JSON.stringify({
				coms_session_id: `${name}-sid`, name, purpose: "", model: "m", color: "#36F9F6", pid: process.pid,
				endpoint: sockPath, cwd: peerDir, started_at: ts, heartbeat_at: ts, explicit: false, version: 1,
				pi_session_id: `${name}-pi`, task_store_path: storePath,
			}));
		};

		// 1. Fresh store swap -> deletes newly created storeA completely
		const sockNew = join(root, "swap-new.sock");
		const storeNewA = join(peerDir, ".pi", "tasks", "tasks-new-a.json");
		const storeNewB = join(peerDir, ".pi", "tasks", "tasks-new-b.json");
		let conns = 0;
		await startAckServer(sockNew, () => { if (++conns === 1) writeEntry("swap-new", sockNew, storeNewB, new Date().toISOString()); });
		writeEntry("swap-new", sockNew, storeNewA, new Date(Date.now() - 60_000).toISOString());
		await assert.rejects(sender.tools.get("coms_tasks_create").execute("rb-1", { target: "swap-new", tasks: [{ subject: "Transient", description: "" }] }), /disagreed with read store/);
		assert.equal(existsSync(storeNewA), false);

		// 2. Subsequent batch rollback preserves concurrent blocker added inside rollback read window
		const sockWin = join(root, "swap-win.sock");
		const storeWin = join(peerDir, ".pi", "tasks", "tasks-win.json");
		await startAckServer(sockWin);
		writeEntry("swap-win", sockWin, storeWin, new Date().toISOString());
		await sender.tools.get("coms_tasks_create").execute("rb-w1", { target: "swap-win", tasks: [{ subject: "Initial task", description: "" }] });

		let phase: "create" | "rollback" | "done" = "create";
		const origUpdate = TaskStore.prototype.update, origGet = TaskStore.prototype.get;
		TaskStore.prototype.update = function (this: TaskStore, id: string, fields: any) {
			const result = origUpdate.call(this, id, fields);
			if (phase === "create" && this.filePath === storeWin && Array.isArray(fields?.blockedBy) && fields.blockedBy.includes("3")) {
				phase = "rollback";
				deleteTaskAtStorePath(storeWin, "3");
			}
			return result;
		};
		TaskStore.prototype.get = function (this: TaskStore, id: string) {
			const task = origGet.call(this, id);
			if (phase === "rollback" && this.filePath === storeWin && task?.subject === "Report completion to sender") {
				phase = "done";
				const w = new TaskStore(storeWin);
				try { w.update(id, { blockedBy: [...(task.blockedBy ?? []), "999"] }); } finally { w.close(); }
			}
			return task;
		};
		cleanups.push(() => { TaskStore.prototype.update = origUpdate; TaskStore.prototype.get = origGet; });

		await assert.rejects(sender.tools.get("coms_tasks_create").execute("rb-w2", { target: "swap-win", tasks: [{ subject: "Rolled back", description: "" }] }), /verification failed/);
		const after = listTasksAtStorePath(storeWin);
		assert.deepEqual(after.map((x: any) => x.subject), ["Initial task", "Report completion to sender"]);
		assert.deepEqual(after.find((x: any) => x.subject === "Report completion to sender")?.blockedBy, ["1", "999"]);
	});
});
