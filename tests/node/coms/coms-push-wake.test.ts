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
import { hasBusyComsPeers, publishTaskStore, publishWorkloadSources, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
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

const writeTaskStore = (storePath: string, tasks: Array<Record<string, unknown>>) =>
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));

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
		sid: string; name: string; project: string; cwd: string; taskStorePath: string;
		busy?: boolean; queue_depth?: number; agents?: number;
	}) {
		const client = createWsHubClient({
			url: getHub().wsPeerUrl,
			hello: { sessionId: o.sid, project: o.project, cwd: o.cwd, cname: o.name, capabilities: ["session", "coms"] },
			reconnect: false,
		});
		simClients.push(client);
		const welcomed = new Promise<void>((res) => { client.onWelcome(() => res()); });
		client.connect();
		await welcomed;
		const reg = async (patch: { busy?: boolean; queue_depth?: number; agents?: number } = {}) => {
			await client.rpc("coms", "register", {
				coms_session_id: o.sid, name: o.name, purpose: "worker", color: "#00ffaa", project: o.project, explicit: false,
				cwd: o.cwd, model: "test-model", endpoint: `ws-hub://${o.sid}`, pid: process.pid,
				started_at: new Date().toISOString(), pi_session_id: o.sid, task_store_path: o.taskStorePath,
				workload: { agents: patch.agents ?? o.agents ?? 0, tasks: 1, crons: 0 },
			});
			await client.rpc("coms", "heartbeat", {
				busy: patch.busy ?? o.busy ?? false,
				queue_depth: patch.queue_depth ?? o.queue_depth ?? 0,
				workload: { agents: patch.agents ?? o.agents ?? 0, tasks: 1, crons: 0 },
			});
		};
		await reg();
		return {
			client,
			heartbeat: async (patch: { busy?: boolean; queue_depth?: number; agents?: number }) => {
				await client.rpc("coms", "heartbeat", {
					busy: patch.busy ?? false,
					queue_depth: patch.queue_depth ?? 0,
					workload: { agents: patch.agents ?? 0, tasks: 1, crons: 0 },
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

	it("evaluates isPeerCardActive and countUnfinishedComsOriginTasks accurately", () => {
		assert.equal(isPeerCardActive({ busy: true, queue_depth: 0, workload: { agents: 0 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 0, workload: { agents: 2 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 1, workload: { agents: 0 } }), true);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: -1, workload: { agents: Number.NaN } }), false);
		assert.equal(isPeerCardActive(null), false);

		const dir = makeTempDir("coms-count-");
		tempDirs.push(dir);
		const storePath = join(dir, "tasks.json");
		writeTaskStore(storePath, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "2", status: "in_progress", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "3", status: "completed", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
			{ id: "4", status: "pending", createdBy: { type: "coms", session: "other-sid", origin: "other" } },
			{ id: "5", status: "pending", metadata: { coms_origin: { sender_session: "self-sid" } } },
		]);
		assert.equal(countUnfinishedComsOriginTasks(storePath, "self-sid"), 3);
		assert.equal(countUnfinishedComsOriginTasks(storePath, "other-sid"), 1);
		assert.equal(countUnfinishedComsOriginTasks(dir, "self-sid"), 0);
		const huge = join(dir, "huge.json");
		writeFileSync(huge, " ".repeat(2 * 1024 * 1024 + 64));
		assert.equal(countUnfinishedComsOriginTasks(huge, "self-sid"), null);
	});

	it("fires stalled-idle wake once per idle episode, re-arms on busy->idle, retries send error, and skips 0-task peers", async () => {
		const { workspace, comsDir, project } = setupWorkspace("oneshot");
		const parentSid = "sess-parent-oneshot", workerSid = "sess-worker-oneshot", emptySid = "sess-worker-empty";
		const workerStore = join(workspace, "worker-tasks.json");
		const emptyStore = join(workspace, "empty-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
			{ id: "2", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);
		writeTaskStore(emptyStore, [{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);

		let failFirst = true;
		const parent = await bootPeer({
			name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 80,
			onSendMessage: (msg) => { if (msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE && failFirst) { failFirst = false; throw new Error("transient"); } },
		});

		await simPeer({ sid: emptySid, name: "worker-empty", project, cwd: workspace, taskStorePath: emptyStore, busy: false });
		const worker = await simPeer({ sid: workerSid, name: "worker-a", project, cwd: workspace, taskStorePath: workerStore, busy: false });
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

	it("cancels stalled-idle timer on busy, agents>0, queue_depth>0, task completion, or normal COMS reply (but not old mid-work prompt)", async () => {
		const { workspace, comsDir, project } = setupWorkspace("cancel");
		const parentSid = "sess-parent-c";
		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 220 });

		// Cancel via busy, workload.agents > 0, queue_depth > 0, and task completion
		const cases = [
			{ sid: "w-busy", patch: { busy: true } },
			{ sid: "w-agents", patch: { agents: 1 } },
			{ sid: "w-queue", patch: { queue_depth: 2 } },
			{ sid: "w-done", completeTask: true },
		];
		for (const c of cases) {
			const store = join(workspace, `${c.sid}.json`);
			writeTaskStore(store, [{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
			const w = await simPeer({ sid: c.sid, name: c.sid, project, cwd: workspace, taskStorePath: store, busy: false });
			await waitFor(() => parent.runtime.getPeerCards().some((p) => p.name === c.sid));
			if (c.completeTask) writeTaskStore(store, [{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
			else await w.heartbeat(c.patch!);
		}
		await sleep(300);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);

		// Normal COMS reply suppresses stalled-idle wake (pre-warm pitasks dynamic import so tsx compile never races the 220ms timer)
		await loadPitasks();
		const replySid = "sess-worker-reply", replyStore = join(workspace, "reply.json");
		writeTaskStore(replyStore, [{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
		publishTaskStore(() => ({ list: () => [], filePath: replyStore }), replySid);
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

		// Earlier mid-work prompt outside grace window still allows stalled-idle wake
		const mwSid = "w-mw", mwStore = join(workspace, "mw.json");
		writeTaskStore(mwStore, [{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
		const mw = await simPeer({ sid: mwSid, name: "worker-mw", project, cwd: workspace, taskStorePath: mwStore, busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-mw" && c.busy));
		await mw.client.rpc("coms", "send", {
			type: "prompt", msg_id: "mw-1", sender_session: mwSid, sender_endpoint: `ws-hub://${mwSid}`,
			sender_name: "worker-mw", sender_cwd: workspace, hops: 0, timestamp: new Date().toISOString(), prompt: "note",
			targetSessionId: parentSid,
		}, { targetSessionId: parentSid, msgId: "mw-1" });
		await sleep(260);
		await mw.heartbeat({ busy: false });
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE));
	});

	it("wakes on unexpected Peer left (disconnect, oversized store) while ignoring explicit kill, reload, and clean exit", async () => {
		const { workspace, comsDir, project } = setupWorkspace("left");
		const parentSid = "sess-parent-left";
		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir, stalledIdleWakeMs: 120 });

		const mkStore = (name: string, status: "in_progress" | "completed" = "in_progress") => {
			const p = join(workspace, `${name}.json`);
			writeTaskStore(p, [{ id: "1", status, createdBy: { type: "coms", session: parentSid, origin: "parent" } }]);
			return p;
		};

		// 1. Disconnect with unfinished tasks wakes & cancels idle timer
		const dropPeer = await simPeer({ sid: "drop-1", name: "drop-w", project, cwd: workspace, taskStorePath: mkStore("drop-1"), busy: false });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "drop-w"));
		dropPeer.disconnect();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("drop-w")));
		assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("drop-w"))!.opts, { deliverAs: "followUp", triggerTurn: true });

		// 2. Oversized >2 MiB delegated task store wakes conservatively on crash
		const bigStore = mkStore("big");
		const bigPeer = await simPeer({ sid: "big-s", name: "big-w", project, cwd: workspace, taskStorePath: bigStore, busy: false });
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE && s.msg.content.includes("big-w")));
		writeFileSync(bigStore, " ".repeat(2 * 1024 * 1024 + 64));
		bigPeer.disconnect();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("big-w")));
		assert.match(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("big-w"))!.msg.content, /exceeds size limit/);

		// 3. Silent departures: explicit markPeerKilled, /reload unregister, completed tasks
		const killPeer = await simPeer({ sid: "kill-s", name: "killed-w", project, cwd: workspace, taskStorePath: mkStore("kill-s"), busy: true });
		const cleanPeer = await simPeer({ sid: "clean-s", name: "clean-w", project, cwd: workspace, taskStorePath: mkStore("clean-s", "completed"), busy: false });
		const rlPeer = await simPeer({ sid: "rl-s", name: "reload-w", project, cwd: workspace, taskStorePath: mkStore("rl-s"), busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reload-w"));

		parent.runtime.markPeerKilled({ name: "killed-w", project });
		killPeer.disconnect();
		cleanPeer.disconnect();
		await rlPeer.unregister("reload");
		for (const n of ["killed-w", "clean-w", "reload-w"]) {
			await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes(n)));
			assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes(n))!.opts, { triggerTurn: false });
		}

		// Replacement peer invalidates stale pre-registration kill marker
		parent.runtime.markPeerKilled({ name: "reborn-w", project });
		const rebornPeer = await simPeer({ sid: "reborn-s", name: "reborn-w", project, cwd: workspace, taskStorePath: mkStore("reborn-s"), busy: true });
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reborn-w"));
		rebornPeer.disconnect();
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("reborn-w")));
		assert.deepEqual(parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE && s.msg.content.includes("reborn-w"))!.opts, { deliverAs: "followUp", triggerTurn: true });
	});

	it("publishes live hasBusyComsPeers across busy/agents/queue transitions and clears on stop", async () => {
		const { workspace, comsDir, project } = setupWorkspace("bridge");
		const parentSid = "sess-parent-br", workerSid = "sess-worker-br";
		const store = join(workspace, "tasks.json");
		writeTaskStore(store, []);

		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		assert.equal(hasBusyComsPeers(parentSid), false);

		const w1 = await simPeer({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: store, busy: false });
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
});
