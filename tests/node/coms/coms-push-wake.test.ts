/**
 * Focused single-behavior unit tests for #1682:
 * - Debounced stalled-idle push-wake (one-shot per idle episode, re-armed on active transition)
 * - Cancellation on busy, workload.agents > 0, queue_depth > 0, COMS reply, task completion, disconnect
 * - Unexpected Peer left wake (unlink + coms_list dead socket + same-name peer) vs explicit kill, reload, and clean completion
 * - Live `hasBusyComsPeers` bridge publication and cleanup
 * - Expanded COMS widget top border peer count badge
 *
 * Run with: npx tsx --test --test-concurrency=4 tests/node/coms/coms-push-wake.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";

import {
	COMS_PEER_LEFT_CUSTOM_TYPE,
	COMS_PEER_STALLED_CUSTOM_TYPE,
	COMS_RESPONSE_CUSTOM_TYPE,
	countUnfinishedComsOriginTasks,
	isPeerCardActive,
} from "../../../extensions/coms/coms-shared.js";
import {
	createComsPeerRuntime,
	type ComsPeerRuntime,
	type ComsPeerStopOptions,
} from "../../../extensions/coms/coms-p2p.js";
import {
	hasBusyComsPeers,
	publishTaskStore,
	publishWorkloadSources,
	resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2500, stepMs = 15): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(stepMs);
	}
	assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

function writeTaskStore(storePath: string, tasks: Array<Record<string, unknown>>): void {
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));
}

function writeRegistryAtomic(agentsDir: string, sid: string, entry: Record<string, unknown>): string {
	mkdirSync(agentsDir, { recursive: true });
	const finalPath = join(agentsDir, `${sid}.json`);
	const tmpPath = join(agentsDir, `${sid}.json.tmp`);
	writeFileSync(tmpPath, JSON.stringify(entry));
	renameSync(tmpPath, finalPath);
	return finalPath;
}

function sendRawEnvelope(endpoint: string, envelope: Record<string, unknown>): Promise<void> {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(endpoint, () => {
			sock.write(`${JSON.stringify(envelope)}\n`);
		});
		let buf = "";
		sock.on("data", (chunk) => {
			buf += chunk.toString();
			if (buf.includes("\n")) {
				sock.end();
				resolve();
			}
		});
		sock.on("error", reject);
		sock.setTimeout(2_000, () => {
			sock.destroy();
			reject(new Error("raw envelope timed out"));
		});
	});
}

describe("isPeerCardActive (#1682)", () => {
	it("treats busy true as active", () => {
		assert.equal(isPeerCardActive({ busy: true, queue_depth: 0, workload: { agents: 0 } }), true);
	});

	it("treats positive workload.agents as active", () => {
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 0, workload: { agents: 2 } }), true);
	});

	it("treats positive queue_depth as active", () => {
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 1, workload: { agents: 0 } }), true);
	});

	it("treats zero busy, agents, queue, null, or invalid values as idle", () => {
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 0, workload: { agents: 0 } }), false);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: 0, workload: null }), false);
		assert.equal(isPeerCardActive({ busy: false, queue_depth: -1, workload: { agents: Number.NaN } }), false);
		assert.equal(isPeerCardActive(null), false);
	});
});

describe("countUnfinishedComsOriginTasks (#1682)", () => {
	it("counts only pending and in_progress tasks created by senderSession", () => {
		const dir = makeTempDir("coms-count-tasks-");
		try {
			const storePath = join(dir, "tasks.json");
			writeTaskStore(storePath, [
				{ id: "1", status: "pending", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
				{ id: "2", status: "in_progress", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
				{ id: "3", status: "completed", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
				{ id: "4", status: "deleted", createdBy: { type: "coms", session: "self-sid", origin: "main" } },
				{ id: "5", status: "pending", createdBy: { type: "coms", session: "other-sid", origin: "other" } },
				{ id: "6", status: "in_progress", createdBy: { type: "local", session: "", origin: "system" } },
				{ id: "7", status: "pending", metadata: { coms_origin: { sender_session: "self-sid" } } },
			]);
			assert.equal(countUnfinishedComsOriginTasks(storePath, "self-sid"), 3);
			assert.equal(countUnfinishedComsOriginTasks(storePath, "other-sid"), 1);
			assert.equal(countUnfinishedComsOriginTasks(join(dir, "missing.json"), "self-sid"), 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns 0 for non-regular files and null for oversized regular task stores", () => {
		const dir = makeTempDir("coms-count-reject-");
		try {
			assert.equal(countUnfinishedComsOriginTasks(dir, "self-sid"), 0);
			const hugePath = join(dir, "huge.json");
			writeFileSync(hugePath, " ".repeat(2 * 1024 * 1024 + 64));
			assert.equal(countUnfinishedComsOriginTasks(hugePath, "self-sid"), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("COMS push-wake & hasBusyComsPeers runtime (#1682)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (activePeers.length > 0) {
			const peer = activePeers.pop()!;
			try { await peer.shutdown(); } catch { /* ignore */ }
		}
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
		while (tempDirs.length > 0) {
			try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	});

	async function bootPeer(opts: {
		name: string;
		sessionId: string;
		project: string;
		cwd: string;
		comsDir: string;
		stalledIdleWakeMs?: number;
		hasUI?: boolean;
		onWidget?: (id: string, factory: any) => void;
		onSendMessage?: (msg: any, sendOpts?: any) => void;
	}) {
		comsEnvRestorers.push(withIsolatedComsEnv(opts.comsDir));
		const tools = new Map<string, any>();
		const handlers = new Map<string, Function[]>();
		const sent: Array<{ msg: any; opts: any }> = [];
		const flags: Record<string, any> = { cname: opts.name, project: opts.project };
		const listeners = new Map<string, Set<(data?: any) => void>>();
		const pi: any = {
			registerFlag() {},
			getFlag(name: string) { return flags[name]; },
			registerTool(tool: any) { tools.set(tool.name, tool); },
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools() { return [...tools.values()]; },
			on(name: string, fn: Function) {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			sendMessage(msg: any, sendOpts?: any) {
				opts.onSendMessage?.(msg, sendOpts);
				sent.push({ msg, opts: sendOpts });
			},
			appendEntry() {},
			getActiveTools() { return [...tools.keys()]; },
			setActiveTools() {},
			events: {
				emit(event: string, data?: any) {
					for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
				},
				on(event: string, fn: (data?: any) => void) {
					if (!listeners.has(event)) listeners.set(event, new Set());
					listeners.get(event)!.add(fn);
					return () => { listeners.get(event)?.delete(fn); };
				},
			},
		};

		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, {
			deferred: true,
			comsDir: opts.comsDir,
			sessionId: opts.sessionId,
			allowSubagentChild: true,
			registerSignalHandlers: false,
			stalledIdleWakeMs: opts.stalledIdleWakeMs,
		});
		let idle = true;
		const ctx: any = {
			cwd: opts.cwd,
			mode: "tui",
			hasUI: opts.hasUI ?? false,
			model: { id: "test-model" },
			isIdle: () => idle,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: (id: string, factory: any) => { opts.onWidget?.(id, factory); },
				setTheme: () => ({ success: true }),
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => opts.sessionId,
				getEntries: () => [],
				getBranch: () => [],
			},
		};
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self, `peer ${opts.name} must start`);
		const shutdown = async (stopOpts?: ComsPeerStopOptions) => { await runtime.stop(stopOpts); };
		activePeers.push({ shutdown });
		const setIdle = (next: boolean) => { idle = next; };
		const emit = async (name: string, event: any = {}) => {
			for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
		};
		return { self, tools, handlers, emit, runtime, ctx, sent, setIdle };
	}

	function setupWorkspace(tag: string) {
		const workspace = makeTempDir(`coms-wake-1682-${tag}-`);
		tempDirs.push(workspace);
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const project = `p1682-${tag}`;
		const agentsDir = join(comsDir, "projects", project, "agents");
		return { workspace, comsDir, project, agentsDir };
	}

	function peerEntry(overrides: {
		sid: string;
		name: string;
		project: string;
		cwd: string;
		taskStorePath: string;
		busy?: boolean;
		queue_depth?: number;
		agents?: number;
		endpoint?: string;
		pid?: number;
		heartbeat_at?: string;
	}) {
		return {
			coms_session_id: overrides.sid,
			name: overrides.name,
			purpose: "worker",
			color: "#00ffaa",
			project: overrides.project,
			explicit: false,
			cwd: overrides.cwd,
			model: "test-model",
			endpoint: overrides.endpoint ?? join(overrides.cwd, `${overrides.sid}.sock`),
			pid: overrides.pid ?? process.pid,
			context_used_pct: 10,
			queue_depth: overrides.queue_depth ?? 0,
			busy: overrides.busy ?? false,
			started_at: new Date().toISOString(),
			heartbeat_at: overrides.heartbeat_at ?? new Date().toISOString(),
			pi_session_id: overrides.sid,
			task_store_path: overrides.taskStorePath,
			workload: { agents: overrides.agents ?? 0, tasks: 1, crons: 0 },
		};
	}

	it("fires one debounced stalled-idle wake per idle episode when unfinished coms_origin tasks remain", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("oneshot");
		const parentSid = "sess-parent-oneshot";
		const workerSid = "sess-worker-oneshot";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
			{ id: "2", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-a", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-a" && c.busy));

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-a", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE));

		const stalledMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE);
		assert.equal(stalledMsgs.length, 1);
		assert.deepEqual(stalledMsgs[0].opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(stalledMsgs[0].msg.content, /worker-a/);
		assert.match(stalledMsgs[0].msg.content, /2 unfinished tasks/);

		// Subsequent idle heartbeat must not fire a second wake in the same idle episode.
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-a", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await sleep(160);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 1);
	});

	it("re-arms stalled-idle wake after peer transitions back to busy and idle again", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("rearm");
		const parentSid = "sess-parent-rearm";
		const workerSid = "sess-worker-rearm";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-r", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length === 1);

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-r", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-r" && c.busy));

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-r", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length === 2);
	});

	it("retries stalled-idle wake on next idle evaluation if sendTurnMessage throws", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("retry-throw");
		const parentSid = "sess-parent-retry";
		const workerSid = "sess-worker-retry";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		let failNextStallSend = true;
		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
			onSendMessage: (msg) => {
				if (msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE && failNextStallSend) {
					failNextStallSend = false;
					throw new Error("transient delivery failure");
				}
			},
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-retry", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => failNextStallSend === false);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);

		// Next idle heartbeat re-arms and delivers once transient failure clears.
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-retry", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length === 1);
	});

	it("cancels stalled-idle timer when peer becomes busy before delay expires", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("cancel-busy");
		const parentSid = "sess-parent-cb";
		const workerSid = "sess-worker-cb";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 350,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-cb", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-cb"));

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-cb", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-cb" && c.busy));
		await sleep(450);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("cancels stalled-idle timer when peer gains workload.agents > 0 before delay expires", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("cancel-agents");
		const parentSid = "sess-parent-ca";
		const workerSid = "sess-worker-ca";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 350,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-ca", project, cwd: workspace, taskStorePath: workerStore, busy: false, agents: 0 }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-ca"));

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-ca", project, cwd: workspace, taskStorePath: workerStore, busy: false, agents: 1 }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-ca" && c.workload?.agents === 1));
		await sleep(450);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("cancels stalled-idle timer when peer gains queue_depth > 0 before delay expires", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("cancel-queue");
		const parentSid = "sess-parent-cq";
		const workerSid = "sess-worker-cq";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 350,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-cq", project, cwd: workspace, taskStorePath: workerStore, busy: false, queue_depth: 0 }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-cq"));

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-cq", project, cwd: workspace, taskStorePath: workerStore, busy: false, queue_depth: 2 }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-cq" && c.queue_depth === 2));
		await sleep(450);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("does not fire stalled-idle wake when tasks are completed before delay expires", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("cancel-done");
		const parentSid = "sess-parent-cd";
		const workerSid = "sess-worker-cd";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 250,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-cd", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-cd"));

		writeTaskStore(workerStore, [
			{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);
		await sleep(350);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("does not wake when peer has 0 unfinished coms_origin tasks", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("no-tasks");
		const parentSid = "sess-parent-notasks";
		const workerSid = "sess-worker-notasks";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "pending", createdBy: { type: "coms", session: "someone-else", origin: "other" } },
			{ id: "2", status: "in_progress", createdBy: { type: "local", session: "", origin: "system" } },
			{ id: "3", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
		});
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-idle", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-idle"));
		await sleep(160);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("suppresses stalled-idle wake when peer sends a COMS reply (no double wake)", async () => {
		const { workspace, comsDir, project } = setupWorkspace("reply-suppress");
		const parentSid = "sess-parent-reply";
		const workerSid = "sess-worker-reply";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		publishTaskStore(() => ({ list: () => [], filePath: workerStore }), workerSid);
		publishWorkloadSources({ agents: () => [], crons: () => [] }, workerSid);
		const worker = await bootPeer({
			name: "worker-reply",
			sessionId: workerSid,
			project,
			cwd: workspace,
			comsDir,
		});
		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 250,
		});

		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-reply"));

		await parent.tools.get("coms_send").execute("c1", { target: "worker-reply", prompt: "status?" });
		await waitFor(() => worker.sent.some((s) => s.msg.customType === "coms-inbound"));
		const inboundMsg = worker.sent.find((s) => s.msg.customType === "coms-inbound")!.msg;
		worker.setIdle(false);
		await worker.emit("agent_start", {});
		await worker.emit("message_start", {
			message: {
				role: "custom",
				customType: inboundMsg.customType,
				content: inboundMsg.content,
				details: inboundMsg.details,
			},
		});
		const replyMsg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it" }] };
		await worker.emit("turn_end", { type: "turn_end", turnIndex: 0, message: replyMsg, toolResults: [] });
		worker.setIdle(true);
		await worker.emit("agent_end", { messages: [replyMsg] });

		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_RESPONSE_CUSTOM_TYPE));
		await sleep(350);

		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_RESPONSE_CUSTOM_TYPE).length, 1);
		assert.equal(
			parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length,
			0,
			"normal COMS reply must suppress stalled-idle wake for the same idle episode",
		);
	});

	it("still fires stalled-idle wake when a busy peer sent an earlier mid-work message outside grace window", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("midwork-msg");
		const parentSid = "sess-parent-mw";
		const workerSid = "sess-worker-mw";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-mw", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "worker-mw" && c.busy));

		// Peer sends a mid-work prompt while staying busy, continues working past grace window (100ms), then stalls idle.
		await sendRawEnvelope(parent.self.endpoint, {
			type: "prompt",
			msg_id: "mw-question-1",
			sender_session: workerSid,
			sender_endpoint: join(workspace, `${workerSid}.sock`),
			sender_name: "worker-mw",
			sender_cwd: workspace,
			hops: 0,
			timestamp: new Date().toISOString(),
			prompt: "Quick progress note",
		});
		await sleep(140);

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "worker-mw", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE));
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 1);
	});

	it("wakes on unexpected Peer left when unfinished coms_origin tasks remain and cancels idle timer", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("peer-left-wake");
		const parentSid = "sess-parent-left";
		const workerSid = "sess-worker-left";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
			{ id: "2", status: "pending", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 250,
		});

		const regPath = writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "crash-worker", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "crash-worker"));

		unlinkSync(regPath);
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		await sleep(320);

		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(leftMsgs[0].msg.content, /crash-worker/);
		assert.match(leftMsgs[0].msg.content, /2 unfinished tasks/);
		assert.equal(leftMsgs[0].msg.details?.unfinishedTasks, 2);
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE).length, 0);
	});

	it("wakes via announcePeerLeft when coms_list drops a confirmed-exited peer whose socket disappeared", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("dead-sock");
		const parentSid = "sess-parent-ds";
		const workerSid = "sess-worker-ds";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 500,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({
			sid: workerSid,
			name: "dead-sock-worker",
			project,
			cwd: workspace,
			taskStorePath: workerStore,
			busy: true,
			endpoint: join(workspace, "nonexistent.sock"),
			heartbeat_at: new Date(Date.now() - 120_000).toISOString(),
		}));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "dead-sock-worker"));

		await parent.tools.get("coms_list").execute("c1", {});
		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(leftMsgs[0].msg.content, /dead-sock-worker/);
		assert.match(leftMsgs[0].msg.content, /1 unfinished task/);
	});

	it("does not fire a false departure wake in coms_list when a live peer transiently lacks its socket", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("live-rebind");
		const parentSid = "sess-parent-lr";
		const workerSid = "sess-worker-lr";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({
			sid: workerSid,
			name: "rebinding-worker",
			project,
			cwd: workspace,
			taskStorePath: workerStore,
			busy: true,
			endpoint: join(workspace, "transiently-missing.sock"),
			pid: process.pid,
			heartbeat_at: new Date().toISOString(),
		}));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "rebinding-worker"));

		await parent.tools.get("coms_list").execute("c1", {});
		assert.equal(parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE).length, 0);
	});

	it("still wakes conservatively when a previously delegated peer's task store exceeds 2 MiB", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("oversized-store");
		const parentSid = "sess-parent-os";
		const workerSid = "sess-worker-os";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
			stalledIdleWakeMs: 80,
		});

		// Peer starts idle with a visible delegated task (marks delegatedPeerSessions), then grows oversized and crashes.
		const reg = writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "big-worker", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "big-worker"));
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "big-worker", project, cwd: workspace, taskStorePath: workerStore, busy: false }));
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_STALLED_CUSTOM_TYPE));

		// Now store crosses 2 MiB and peer crashes unexpectedly — must still wake with size-limit note.
		writeFileSync(workerStore, " ".repeat(2 * 1024 * 1024 + 64));
		unlinkSync(reg);
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		const leftMsg = parent.sent.find((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE)!;
		assert.deepEqual(leftMsg.opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(leftMsg.msg.content, /exceeds size limit/);
	});

	it("still wakes on unexpected Peer left when another session shares the same peer name", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("same-name");
		const parentSid = "sess-parent-sn";
		const deadSid = "sess-worker-sn-1";
		const aliveSid = "sess-worker-sn-2";
		const deadStore = join(workspace, "dead-tasks.json");
		const aliveStore = join(workspace, "alive-tasks.json");
		writeTaskStore(deadStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);
		writeTaskStore(aliveStore, []);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		const deadReg = writeRegistryAtomic(agentsDir, deadSid, peerEntry({ sid: deadSid, name: "twin-worker", project, cwd: workspace, taskStorePath: deadStore, busy: true }));
		writeRegistryAtomic(agentsDir, aliveSid, peerEntry({ sid: aliveSid, name: "twin-worker", project, cwd: workspace, taskStorePath: aliveStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().length === 2);

		unlinkSync(deadReg);
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));

		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { deliverAs: "followUp", triggerTurn: true });
		assert.match(leftMsgs[0].msg.content, /1 unfinished task/);
	});

	it("keeps Peer left silent after explicit markPeerKilled even with unfinished tasks", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("explicit-kill");
		const parentSid = "sess-parent-ek";
		const killedSid = "sess-worker-ek";
		const killedStore = join(workspace, "killed-tasks.json");
		writeTaskStore(killedStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		const killedReg = writeRegistryAtomic(agentsDir, killedSid, peerEntry({ sid: killedSid, name: "killed-worker", project, cwd: workspace, taskStorePath: killedStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "killed-worker"));

		parent.runtime.markPeerKilled({ name: "killed-worker", project });
		unlinkSync(killedReg);

		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { triggerTurn: false });
	});

	it("invalidates stale markPeerKilled marker when a replacement peer registers with the same name", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("replace-kill");
		const parentSid = "sess-parent-rk";
		const replacementSid = "sess-worker-rk-2";
		const store = join(workspace, "rk-tasks.json");
		writeTaskStore(store, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		// Fallback name marker stored while no card exists yet, then a replacement registers and later crashes.
		parent.runtime.markPeerKilled({ name: "reborn-worker", project });
		const reg = writeRegistryAtomic(agentsDir, replacementSid, peerEntry({ sid: replacementSid, name: "reborn-worker", project, cwd: workspace, taskStorePath: store, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reborn-worker"));

		unlinkSync(reg);
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { deliverAs: "followUp", triggerTurn: true });
	});

	it("keeps Peer left silent when a peer leaves cleanly during /reload", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("reload-leave");
		const parentSid = "sess-parent-rl";
		const workerSid = "sess-worker-rl";
		const workerStore = join(workspace, "rl-tasks.json");
		writeTaskStore(workerStore, [
			{ id: "1", status: "in_progress", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "reloading-worker", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "reloading-worker"));

		await sendRawEnvelope(parent.self.endpoint, {
			type: "presence",
			status: "leaving",
			reason: "reload",
			msg_id: "leave-reload-1",
			sender_session: workerSid,
			sender_endpoint: join(workspace, `${workerSid}.sock`),
			sender_name: "reloading-worker",
			hops: 0,
			timestamp: new Date().toISOString(),
		});

		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { triggerTurn: false });
	});

	it("keeps Peer left silent when all coms_origin tasks are already completed", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("clean-leave");
		const parentSid = "sess-parent-cl";
		const cleanSid = "sess-worker-cl";
		const cleanStore = join(workspace, "clean-tasks.json");
		writeTaskStore(cleanStore, [
			{ id: "1", status: "completed", createdBy: { type: "coms", session: parentSid, origin: "parent" } },
		]);

		const parent = await bootPeer({
			name: "parent",
			sessionId: parentSid,
			project,
			cwd: workspace,
			comsDir,
		});

		const cleanReg = writeRegistryAtomic(agentsDir, cleanSid, peerEntry({ sid: cleanSid, name: "clean-worker", project, cwd: workspace, taskStorePath: cleanStore, busy: false }));
		await waitFor(() => parent.runtime.getPeerCards().some((c) => c.name === "clean-worker"));

		unlinkSync(cleanReg);
		await waitFor(() => parent.sent.some((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE));
		const leftMsgs = parent.sent.filter((s) => s.msg.customType === COMS_PEER_LEFT_CUSTOM_TYPE);
		assert.equal(leftMsgs.length, 1);
		assert.deepEqual(leftMsgs[0].opts, { triggerTurn: false });
	});

	it("publishes hasBusyComsPeers true for a busy peer and false when truly idle", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("bridge-busy");
		const parentSid = "sess-parent-bb";
		const workerSid = "sess-worker-bb";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, []);

		await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		assert.equal(hasBusyComsPeers(parentSid), false);

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => hasBusyComsPeers(parentSid) === true);

		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: workerStore, busy: false, agents: 0, queue_depth: 0 }));
		await waitFor(() => hasBusyComsPeers(parentSid) === false);
	});

	it("publishes hasBusyComsPeers true when a peer has workload.agents > 0", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("bridge-agents");
		const parentSid = "sess-parent-ba";
		const workerSid = "sess-worker-ba";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, []);

		await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: workerStore, busy: false, agents: 1, queue_depth: 0 }));
		await waitFor(() => hasBusyComsPeers(parentSid) === true);
	});

	it("publishes hasBusyComsPeers true when a peer has queue_depth > 0", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("bridge-queue");
		const parentSid = "sess-parent-bq";
		const workerSid = "sess-worker-bq";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, []);

		await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: workerStore, busy: false, agents: 0, queue_depth: 1 }));
		await waitFor(() => hasBusyComsPeers(parentSid) === true);
	});

	it("unregisters hasBusyComsPeers predicate when runtime stops", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("bridge-stop");
		const parentSid = "sess-parent-bs";
		const workerSid = "sess-worker-bs";
		const workerStore = join(workspace, "worker-tasks.json");
		writeTaskStore(workerStore, []);

		const parent = await bootPeer({ name: "parent", sessionId: parentSid, project, cwd: workspace, comsDir });
		writeRegistryAtomic(agentsDir, workerSid, peerEntry({ sid: workerSid, name: "w1", project, cwd: workspace, taskStorePath: workerStore, busy: true }));
		await waitFor(() => hasBusyComsPeers(parentSid) === true);

		await parent.runtime.stop({ reason: "stop" });
		assert.equal(hasBusyComsPeers(parentSid), false);
	});

	it("renders [0 peers], [1 peer], and [2 peers] in the expanded coms-pool top border", async () => {
		const { workspace, comsDir, project, agentsDir } = setupWorkspace("expanded-border");
		writeFileSync(
			join(workspace, ".pi", "pi-config-settings.json"),
			JSON.stringify({ coms_dir: comsDir, widgets_default_mode: "expanded" }),
		);
		const plainTheme = {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		};
		let widgetFactory: any = null;
		const parent = await bootPeer({
			name: "parent",
			sessionId: "sess-parent-border",
			project,
			cwd: workspace,
			comsDir,
			hasUI: true,
			onWidget: (id, factory) => {
				if (id === "coms-pool") widgetFactory = factory;
			},
		});
		assert.ok(typeof widgetFactory === "function", "coms-pool widget factory must be installed");
		const renderTop = () => widgetFactory(null, plainTheme).render(100)[0] as string;

		assert.match(renderTop(), /\[0 peers\]/);

		const store1 = join(workspace, "w1.json");
		writeTaskStore(store1, []);
		writeRegistryAtomic(agentsDir, "sess-b-1", peerEntry({ sid: "sess-b-1", name: "w1", project, cwd: workspace, taskStorePath: store1 }));
		await waitFor(() => parent.runtime.getPeerCards().length === 1);
		assert.match(renderTop(), /\[1 peer\]/);

		const store2 = join(workspace, "w2.json");
		writeTaskStore(store2, []);
		writeRegistryAtomic(agentsDir, "sess-b-2", peerEntry({ sid: "sess-b-2", name: "w2", project, cwd: workspace, taskStorePath: store2 }));
		await waitFor(() => parent.runtime.getPeerCards().length === 2);
		assert.match(renderTop(), /\[2 peers\]/);
	});
});
