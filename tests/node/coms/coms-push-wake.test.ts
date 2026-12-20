/**
 * Unit tests for #1682: stalled-idle push-wake, unexpected Peer left wake,
 * and live `hasBusyComsPeers` bridge publication.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	COMS_PEER_LEFT_CUSTOM_TYPE,
	COMS_PEER_STALLED_CUSTOM_TYPE,
	COMS_RESPONSE_CUSTOM_TYPE,
	countUnfinishedComsOriginTasks,
	isPeerCardActive,
	loadPitasks,
} from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { hasBusyComsPeers, publishTaskStore, publishWorkloadSources, publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

const { getHub } = useTestComsHub();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2500, stepMs = 15): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(stepMs);
	}
	assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

describe("COMS push-wake helpers & runtime (#1682)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const simClients: WsHubClient[] = [];
	const comsEnvRestorers: Array<() => void> = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const c of simClients.splice(0)) { try { c.close(); } catch { /* ignore */ } }
		while (activePeers.length > 0) { try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ } }
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
		while (tempDirs.length > 0) { try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
	});

	async function simPeer(o: {
		sid: string; name: string; project: string; cwd: string;
		tasks?: Array<Record<string, unknown>>;
		busy?: boolean; queue_depth?: number; agents?: number;
		emitTaskChanged?: boolean;
	}) {
		let currentTasks: Array<Record<string, unknown>> = [...(o.tasks ?? [])];
		const client = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: o.sid, project: o.project, cwd: o.cwd, cname: o.name, capabilities: ["session", "coms", "task"] },
			reconnect: false,
		});
		simClients.push(client);
		client.handleRpc("task", "list", () => ({ tasks: currentTasks }));
		const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
		client.connect();
		await welcomed;
		if (o.emitTaskChanged !== false) {
			client.emitEvent("task", "task.changed", { sessionId: o.sid, action: "snapshot", tasks: currentTasks }, o.sid);
		}
		const reg = async (patch: { busy?: boolean; queue_depth?: number; agents?: number } = {}) => {
			await client.rpc("coms", "register", {
				coms_session_id: o.sid, name: o.name, purpose: "worker", color: "#00ffaa", project: o.project, explicit: false,
				cwd: o.cwd, model: "test-model", endpoint: `ws-hub://${o.sid}`, pid: process.pid,
				started_at: new Date().toISOString(), pi_session_id: o.sid,
				workload: { agents: patch.agents ?? o.agents ?? 0, tasks: currentTasks.filter((t) => t.status !== "completed").length, crons: 0 },
			});
			await client.rpc("coms", "heartbeat", {
				busy: patch.busy ?? o.busy ?? false,
				queue_depth: patch.queue_depth ?? o.queue_depth ?? 0,
				workload: { agents: patch.agents ?? o.agents ?? 0, tasks: currentTasks.filter((t) => t.status !== "completed").length, crons: 0 },
			});
		};
		await reg();
		return {
			client,
			setTasks: (next: Array<Record<string, unknown>>, emit = true) => {
				currentTasks = [...next];
				if (emit) {
					client.emitEvent("task", "task.changed", { sessionId: o.sid, action: "sync", tasks: currentTasks }, o.sid);
				}
			},
			heartbeat: async (patch: { busy?: boolean; queue_depth?: number; agents?: number }) => {
				await client.rpc("coms", "heartbeat", {
					busy: patch.busy ?? false,
					queue_depth: patch.queue_depth ?? 0,
					workload: { agents: patch.agents ?? 0, tasks: currentTasks.filter((t) => t.status !== "completed").length, crons: 0 },
				});
			},
			unregister: async (reason: string) => {
				await client.rpc("coms", "unregister", { reason });
				client.close();
			},
			disconnect: () => client.close(),
		};
	}

	async function bootPeer(opts: {
		name: string; sessionId: string; project: string; cwd: string; comsDir: string;
		stalledIdleWakeMs?: number; onSendMessage?: (msg: any, sendOpts?: any) => void;
	}) {
		comsEnvRestorers.push(withIsolatedComsEnv(opts.comsDir));
		const tools = new Map<string, any>();
		const handlers = new Map<string, Function[]>();
		const sent: Array<{ msg: any; opts: any }> = [];
		const flags: Record<string, any> = { cname: opts.name, project: opts.project };
		const pi: any = {
			registerFlag() {}, getFlag: (n: string) => flags[n],
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
			getAllTools: () => [...tools.values()], getActiveTools: () => [...tools.keys()], setActiveTools() {}, appendEntry() {},
			on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
			sendMessage(msg: any, sendOpts?: any) { opts.onSendMessage?.(msg, sendOpts); sent.push({ msg, opts: sendOpts }); },
			events: { emit() {}, on: () => () => {} },
		};
		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, {
			deferred: true, comsDir: opts.comsDir, sessionId: opts.sessionId,
			allowSubagentChild: true, registerSignalHandlers: false, stalledIdleWakeMs: opts.stalledIdleWakeMs,
		});
		let idle = true;
		const ctx: any = {
			cwd: opts.cwd, mode: "tui", hasUI: false, model: { id: "test-model" }, isIdle: () => idle,
			ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => opts.sessionId, getEntries: () => [], getBranch: () => [] },
		};
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self);
		const shutdown = async (stopOpts?: ComsPeerStopOptions) => { await runtime.stop(stopOpts); };
		activePeers.push({ shutdown });
		return {
			self, tools, runtime, ctx, sent,
			setIdle: (next: boolean) => { idle = next; },
			emit: async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); },
		};
	}

	function setupWorkspace(tag: string) {
		const workspace = makeTempDir(`coms-wake-1682-${tag}-`);
		tempDirs.push(workspace);
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const project = `p1682-${tag}`;
		return { workspace, comsDir, project };
	}

	it("evaluates isPeerCardActive across busy, agents, queue, null states", () => {
		assert.equal(isPeerCardActive({ busy: true, queue_depth: 0, workload: { agents: 0 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 0, workload: { agents: 2 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 1, workload: { agents: 0 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: -1, workload: { agents: Number.NaN } }), false);
		assert.equal(isPeerCardActive(null), false);
	});

	it("counts unfinished COMS-origin tasks from in-memory pi-ws-server snapshots", () => {
		const tasks = [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "2", status: "in_progress", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "3", status: "completed", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "4", status: "pending", createdBy: { type: "coms", session: "other-sid", origin: "other" } },
			{ id: "5", status: "pending", metadata: { coms_origin: { sender_session: "self-sid" } } },
		];
		assert.equal(countUnfinishedComsOriginTasks(tasks, "self-sid"), 3);
		assert.equal(countUnfinishedComsOriginTasks(tasks, "other-sid"), 1);
		assert.equal(countUnfinishedComsOriginTasks([], "self-sid"), 0);
		assert.equal(countUnfinishedComsOriginTasks(null, "self-sid"), 0);
	});

	it("fires stalled-idle wake over pi-ws-server with zero disk files for remote peers", async () => {
		const { workspace, comsDir, project } = setupWorkspace("oneshot");
		const parentSid = "sess-parent-oneshot", workerSid = "sess-worker-oneshot", emptySid = "sess-worker-empty";
		const remoteNonExistentCwd = "/remote-host-no-local-disk/repo";

		let failFirst = true;
		const parent = await bootPeer({
			name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 80,
			onSendMessage: (msg) => { if (msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE && failFirst) { failFirst = false; throw new Error("transient"); } },
		});

		await simPeer({
			sid: emptySid, name: "worker-empty", project, cwd: remoteNonExistentCwd, busy: false,
			tasks: [{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
		});
		const worker = await simPeer({
			sid: workerSid, name: "worker-a", project, cwd: remoteNonExistentCwd, busy: false,
			tasks: [
				{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
				{ id: "2", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
			],
		});
		await waitFor(() => !failFirst);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);

		// Retry delivers once on next idle heartbeat
		await worker.heartbeat({ busy: false });
		await waitFor(() => parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length === 1);
		const first = parent.sent.find((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE)!;
		assert.deepEqual(first.opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(first.msg.content, /worker-a.*2 unfinished tasks/s);

		// Duplicate idle heartbeat stays silent; busy -> idle re-arms
		await worker.heartbeat({ busy: false });
		await sleep(140);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 1);

		await worker.heartbeat({ busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-a" && c.busy));
		await worker.heartbeat({ busy: false });
		await waitFor(() => parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length === 2);
	});

	it("cancels stalled-idle timer on activity, pi-ws-server task completion, or COMS reply", async () => {
		const { workspace, comsDir, project } = setupWorkspace("cancel");
		const parentSid = "sess-parent-c";
		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 220 });

		// Cancel via busy, workload.agents > 0, queue_depth > 0, and pi-ws-server task completion (zero disk files)
		const cases = [
			{ sid: "w-busy", patch: { busy: true } },
			{ sid: "w-agents", patch: { agents: 1 } },
			{ sid: "w-queue", patch: { queue_depth: 2 } },
			{ sid: "w-done", completeTask: true },
		];
		for (const c of cases) {
			const w = await simPeer({
				sid: c.sid, name: c.sid, project, cwd: "/remote-box/project", busy: false,
				tasks: [{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
			});
			await waitFor(() => parent.runtime.getPeerCards().some((p) => p.name === c.sid));
			if (c.completeTask) w.setTasks([{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
			else await w.heartbeat(c.patch!);
		}
		await sleep(300);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);

		// Normal COMS reply suppresses stalled-idle wake (pre-warm pitasks dynamic import so tsx compile never races the 220ms timer)
		await loadPitasks();
		const replySid = "sess-worker-reply";
		publishTaskStore(() => ({ list: () => [] }), replySid);
		publishWorkloadSources({ agents: () => [], crons: () => [] }, replySid);
		const worker = await bootPeer({ name: "worker-reply", sessionId: replySid, project, cwd: workspace, comsDir });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-reply"));

		await parent.tools.get("coms_send").execute("c1", { target: "worker-reply", prompt: "status?" });
		await waitFor(() => worker.sent.some((s) => s.msg.customType === "coms-inbound"));
		const inboundMsg = worker.sent.find((s) => s.msg.customType === "coms-inbound")!.msg;
		worker.setIdle(false);
		await worker.emit("agent_start", {});
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-reply" && c.busy));
		await worker.emit("message_start", { message: { role: "custom", ...inboundMsg } });
		const replyMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working" }] };
		await worker.emit("turn_end", { type: "turn_end", turnIndex: 0, message: replyMsg, toolResults: [] });
		worker.setIdle(true);
		await worker.emit("agent_end", { messages: [replyMsg] });
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_RESPONSE_CUSTOM_TYPE));
		await sleep(300);
		assert.deepEqual(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).map((s) => s.msg.content), []);

		// Earlier mid-work prompt outside grace window still allows stalled-idle wake (zero disk files)
		const mwSid = "w-mw";
		const mw = await simPeer({
			sid: mwSid, name: "worker-mw", project, cwd: "/remote-box/mw", busy: true,
			tasks: [{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
		});
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-mw" && c.busy));
		await mw.client.rpc("coms", "send", {
			type: "prompt", msg_id: "mw-1", sender_session: mwSid, sender_endpoint: `ws-hub://${mwSid}`,
			sender_name: "worker-mw", sender_cwd: "/remote-box/mw", hops: 0, timestamp: new Date().toISOString(), prompt: "note",
			targetSessionId: parentSid,
		}, { targetSessionId: parentSid, msgId: "mw-1" });
		await sleep(260);
		await mw.heartbeat({ busy: false });
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE));
	});

	it("wakes on unexpected Peer left using pi-ws-server task snapshots with zero disk files", async () => {
		const { workspace, comsDir, project } = setupWorkspace("left");
		const parentSid = "sess-parent-left";
		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 120 });

		const mkTasks = (status: "in_progress" | "completed" = "in_progress") => [
			{ id: "1", status, createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		];

		// 1. Remote peer disconnect with unfinished tasks wakes & cancels idle timer (zero local disk files)
		const dropPeer = await simPeer({ sid: "drop-1", name: "drop-w", project, cwd: "/remote-box/drop", tasks: mkTasks(), busy: false });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "drop-w"));
		await sleep(40);
		dropPeer.disconnect();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("drop-w")));
		assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("drop-w"))!.opts, { deliverAs: "followUp", triggerTurn: true });

		// 2. Silent departures: explicit markPeerKilled, /reload unregister, completed tasks
		const killPeer = await simPeer({ sid: "kill-s", name: "killed-w", project, cwd: "/remote-box/kill", tasks: mkTasks(), busy: true });
		const cleanPeer = await simPeer({ sid: "clean-s", name: "clean-w", project, cwd: "/remote-box/clean", tasks: mkTasks("completed"), busy: false });
		const rlPeer = await simPeer({ sid: "rl-s", name: "reload-w", project, cwd: "/remote-box/rl", tasks: mkTasks(), busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reload-w"));

		parent.runtime.markPeerKilled({ name: "killed-w", project });
		killPeer.disconnect();
		cleanPeer.disconnect();
		await rlPeer.unregister("reload");
		for (const n of ["killed-w", "clean-w", "reload-w"]) {
			await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes(n)));
			assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes(n))!.opts, { triggerTurn: false });
		}

		// 3. Replacement peer invalidates stale pre-registration kill marker (hydrates snapshot even while busy)
		parent.runtime.markPeerKilled({ name: "reborn-w", project });
		const rebornPeer = await simPeer({ sid: "reborn-s", name: "reborn-w", project, cwd: "/remote-box/reborn", tasks: mkTasks(), busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reborn-w"));
		await sleep(40);
		rebornPeer.disconnect();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("reborn-w")));
		assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("reborn-w"))!.opts, { deliverAs: "followUp", triggerTurn: true });
	});

	it("publishes live hasBusyComsPeers across busy transitions until stop", async () => {
		const { workspace, comsDir, project } = setupWorkspace("bridge");
		const parentSid = "sess-parent-br", workerSid = "sess-worker-br";

		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		assert.equal(hasBusyComsPeers(parentSid), false);

		const w1 = await simPeer({ sid: workerSid, name: "w1", project, cwd: workspace, tasks: [], busy: false });
		for (const patch of [{ busy: true }, { agents: 1 }, { queue_depth: 1 }]) {
			await w1.heartbeat({ busy: false, agents: 0, queue_depth: 0, ...patch });
			await waitFor(() => hasBusyComsPeers(parentSid) === true);
			await w1.heartbeat({ busy: false, agents: 0, queue_depth: 0 });
			await waitFor(() => hasBusyComsPeers(parentSid) === false);
		}

		await w1.heartbeat({ busy: true });
		await waitFor(() => hasBusyComsPeers(parentSid) === true);
		await parent.runtime.stop({ reason: "stop" });
		assert.equal(hasBusyComsPeers(parentSid), false);
	});

	it("discards stale task.list RPC response when newer task.changed event arrives in flight", async () => {
		const { workspace, comsDir, project } = setupWorkspace("stale-rpc");
		const parentSid = "sess-parent-stale", workerSid = "sess-worker-stale";
		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 120 });

		let resolveSlowList: ((res: { tasks: Array<Record<string, unknown>> }) => void) | null = null;
		let listCallCount = 0;
		const client = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: workerSid, project, cwd: "/remote/stale", cname: "worker-stale", capabilities: ["session", "coms", "task"] },
			reconnect: false,
		});
		simClients.push(client);
		client.handleRpc("task", "list", () => {
			listCallCount++;
			if (listCallCount === 1) {
				return new Promise((resolve) => { resolveSlowList = resolve; });
			}
			return { tasks: [{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }] };
		});
		const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
		client.connect();
		await welcomed;
		await client.rpc("coms", "register", {
			coms_session_id: workerSid, name: "worker-stale", purpose: "worker", color: "#00ffaa", project, explicit: false,
			cwd: "/remote/stale", model: "test-model", endpoint: `ws-hub://${workerSid}`, pid: process.pid,
			started_at: new Date().toISOString(), pi_session_id: workerSid,
		});
		await client.rpc("coms", "heartbeat", { busy: false, queue_depth: 0, workload: { agents: 0, tasks: 1, crons: 0 } });
		await waitFor(() => resolveSlowList !== null);

		// Newer task.changed completion arrives BEFORE the slow task.list RPC resolves with stale pending task.
		client.emitEvent("task", "task.changed", {
			sessionId: workerSid,
			action: "sync",
			tasks: [{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
		}, workerSid);
		await sleep(30);
		resolveSlowList!({ tasks: [{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } }] });

		await sleep(220);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("aborts stalled-idle wake when live task verification RPC fails", async () => {
		const { workspace, comsDir, project } = setupWorkspace("rpc-fail");
		const parentSid = "sess-parent-fail", workerSid = "sess-worker-fail";
		const sharedParentClient = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: parentSid, project, cwd: workspace, cname: "parent", capabilities: ["session", "coms"] },
			reconnect: false,
		});
		simClients.push(sharedParentClient);
		const parentWelcomed = new Promise<void>((res) => { sharedParentClient.onWelcome(() => res()); });
		sharedParentClient.connect();
		await parentWelcomed;
		const origRpc = sharedParentClient.rpc.bind(sharedParentClient);
		let failTaskList = false;
		let failedTaskListCalls = 0;
		(sharedParentClient as any).rpc = (domain: string, method: string, params?: any, opts?: any) => {
			if (failTaskList && domain === "task" && method === "list") {
				failedTaskListCalls++;
				return Promise.reject(new Error("simulated hub task.list failure"));
			}
			return origRpc(domain as any, method, params, opts);
		};
		publishWsHubClient(() => sharedParentClient, parentSid);

		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 90 });

		const client = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: workerSid, project, cwd: "/remote/fail", cname: "worker-fail", capabilities: ["session", "coms", "task"] },
			reconnect: false,
		});
		simClients.push(client);
		client.handleRpc("task", "list", () => ({
			tasks: [{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
		}));
		const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
		client.connect();
		await welcomed;
		await client.rpc("coms", "register", {
			coms_session_id: workerSid, name: "worker-fail", purpose: "worker", color: "#00ffaa", project, explicit: false,
			cwd: "/remote/fail", model: "test-model", endpoint: `ws-hub://${workerSid}`, pid: process.pid,
			started_at: new Date().toISOString(), pi_session_id: workerSid,
		});
		// Push initial snapshot so timer arms, then fail subsequent task.list verification when timer fires.
		client.emitEvent("task", "task.changed", {
			sessionId: workerSid,
			action: "snapshot",
			tasks: [{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } }],
		}, workerSid);
		await client.rpc("coms", "heartbeat", { busy: false, queue_depth: 0, workload: { agents: 0, tasks: 1, crons: 0 } });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-fail"));
		failTaskList = true;

		await waitFor(() => failedTaskListCalls >= 1);
		await sleep(80);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("wakes on unexpected Peer left when tasks were delegated before first snapshot arrives", async () => {
		const { workspace, comsDir, project } = setupWorkspace("delegated-early-drop");
		const parentSid = "sess-parent-deleg", workerSid = "sess-worker-deleg";
		const sharedParentClient = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: parentSid, project, cwd: workspace, cname: "parent", capabilities: ["session", "coms"] },
			reconnect: false,
		});
		simClients.push(sharedParentClient);
		const parentWelcomed = new Promise<void>((res) => { sharedParentClient.onWelcome(() => res()); });
		sharedParentClient.connect();
		await parentWelcomed;
		publishWsHubClient(() => sharedParentClient, parentSid);

		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 250 });

		const client = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: workerSid, project, cwd: "/remote/deleg", cname: "worker-deleg", capabilities: ["session", "coms", "task"] },
			reconnect: false,
		});
		simClients.push(client);
		// Block task.list indefinitely so peerTaskSnapshots stays unpopulated on parent; return task.create without tasks[].
		client.handleRpc("task", "list", () => new Promise(() => {}));
		client.handleRpc("task", "create", () => ({ created: [{ id: "1", subject: "Early drop work", status: "pending" }] }));
		client.handleRpc("coms", "deliver", () => ({ ok: true, queue_depth: 1 }));
		const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
		client.connect();
		await welcomed;
		await client.rpc("coms", "register", {
			coms_session_id: workerSid, name: "worker-deleg", purpose: "worker", color: "#00ffaa", project, explicit: false,
			cwd: "/remote/deleg", model: "test-model", endpoint: `ws-hub://${workerSid}`, pid: process.pid,
			started_at: new Date().toISOString(), pi_session_id: workerSid,
		});
		await client.rpc("coms", "heartbeat", { busy: true, queue_depth: 0, workload: { agents: 0, tasks: 0, crons: 0 } });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-deleg"));

		await parent.tools.get("coms_send").execute("c-early", {
			target: "worker-deleg",
			prompt: "Start work",
			tasks: [{ subject: "Early drop work", description: "must wake on crash" }],
		});
		client.close();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("worker-deleg")));
		const leftEv = parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("worker-deleg"))!;
		assert.deepEqual(leftEv.opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(leftEv.msg.content, /1 unfinished task/);
	});
});
