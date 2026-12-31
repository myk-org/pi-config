/**
 * Unit tests for #1682: stalled-idle push-wake, unexpected Peer left wake.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	COMS_PEER_LEFT_CUSTOM_TYPE,
	COMS_PEER_STALLED_CUSTOM_TYPE,
} from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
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
	}) {
		const currentTasks: Array<Record<string, unknown>> = [...(o.tasks ?? [])];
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
		client.emitEvent("task", "task.changed", { sessionId: o.sid, action: "snapshot", tasks: currentTasks }, o.sid);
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
