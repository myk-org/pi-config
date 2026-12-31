/** An answer that arrives after the asking session reloaded (#2398). In memory only: no hub, no files. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";

const ME = "asker-session";
const WORKER = "worker-session";
const HISTORY = "/coms/history.jsonl";

function setup(t: any) {
	const files: Record<string, string> = {};
	const runtimes: Array<{ stop(options?: any): Promise<void> }> = [];
	// Before the stubs: hooks run in this order, and the runtime still logs when it stops.
	t.after(async () => {
		for (const runtime of runtimes) await runtime.stop();
		resetSessionBridge({ all: true });
	});
	stubFileSystem(t, {}, files);
	t.mock.method(fs, "appendFileSync", (target: unknown, text: unknown) => {
		if (target === HISTORY) files[HISTORY] = (files[HISTORY] ?? "") + String(text);
	});
	t.mock.method(fs, "rmSync", () => undefined);
	syncBuiltinESMExports();

	const shown: any[] = [];
	/** A new runtime knows nothing of the one before, like after `/reload`. */
	async function boot(peers = [{ name: "worker", session: WORKER, project: "p" }]) {
		const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
		const sent: any[] = [];
		const off = () => {};
		const cards = peers.map((peer) => ({
			coms_session_id: peer.session, pi_session_id: peer.session, name: peer.name, project: peer.project, cwd: "/repo",
			endpoint: `ws-hub://${peer.session}`, purpose: "", model: "m", color: "#ffffff", explicit: false, pid: 1, started_at: new Date().toISOString(),
		}));
		const client: any = {
			connect: off, close: off, isConnected: () => true, getSessionId: () => ME, getCapabilities: () => ["session", "coms", "task"],
			addCapabilities: () => true, send: () => true, emitEvent: () => true, updateSession: () => true,
			onEvent: () => off, onWelcome: () => off, onClose: () => off, onDisconnect: () => off,
			handleRpc: (domain: string, method: string, fn: any) => { rpcs.set(`${domain}.${method}`, fn); return off; },
			rpc: async (_domain: string, method: string, params: any) => {
				if (method === "deliver" || method === "send") sent.push(params);
				return { ok: true, delivered: true, queue_depth: 0, peers: cards, tasks: [], created: [{ id: "1", subject: "s" }] };
			},
		};
		publishWsHubClient(() => client, ME);
		const tools = new Map<string, any>();
		const runtime = createComsPeerRuntime({
			registerFlag: off, getFlag: (name: string) => ({ cname: "asker", project: "p" })[name], registerTool: (tool: any) => tools.set(tool.name, tool),
			registerCommand: off, registerShortcut: off, registerMessageRenderer: off, getAllTools: () => [], getActiveTools: () => [], setActiveTools: off,
			appendEntry: off, on: off, events: { emit: off, on: () => off },
			sendMessage: (msg: any, options: any) => { if (msg.customType === "coms-response") shown.push({ ...msg, options }); },
		} as any, { deferred: true, comsDir: "/coms", sessionId: ME, allowSubagentChild: true, registerSignalHandlers: false });
		runtimes.push(runtime);
		const ctx: any = {
			cwd: "/repo", mode: "print", hasUI: false, model: { id: "m" }, isIdle: () => true,
			ui: { notify: off, setStatus: off, setWidget: off, setTitle: off },
			sessionManager: { getSessionId: () => ME, getEntries: () => [], getBranch: () => [] },
		};
		assert.ok(await runtime.start(ctx, { origin: "tool" }));
		return {
			sent, runtime,
			call: (name: string, params: object) => tools.get(name).execute("call", params, undefined, undefined, ctx),
			answer: (msgId: string, params: object = {}) =>
				rpcs.get("coms.reply")!({ msg_id: msgId, sender_session: WORKER, sender_name: "worker", response: "the full report", ...params }),
		};
	}
	return { boot, shown };
}

async function askAndReload(t: any) {
	const { boot, shown } = setup(t);
	const before = await boot();
	const { details } = await before.call("coms_send", { target: "worker", prompt: "How is it going?" });
	await before.runtime.stop({ reason: "reload" });
	return { msgId: details.msg_id as string, boot, shown };
}

it("shows the answer to a question that was asked before the reload, once", async (t) => {
	const { msgId, boot, shown } = await askAndReload(t);
	await (await boot()).answer(msgId);
	assert.equal(shown.length, 1);
	assert.match(shown[0].content, /^\[coms-response from worker\]\nthe full report$/);
	assert.equal(shown[0].options.triggerTurn, true);

	// The hub sends it again after one more reload.
	await (await boot()).answer(msgId, { buffered_offline: true });
	assert.equal(shown.length, 1);
});

it("shows the answer of a peer that is not connected any more, or in another project", async (t) => {
	const { msgId, boot, shown } = await askAndReload(t);
	await (await boot([])).answer(msgId);
	assert.equal(shown.length, 1);
});

it("shows the answer to the prompt of coms_tasks_create", async (t) => {
	const { boot, shown } = setup(t);
	const before = await boot();
	await before.call("coms_tasks_create", { target: "worker", tasks: [{ subject: "s", description: "d" }] });
	const msgId = before.sent.at(-1).msg_id;
	await before.runtime.stop({ reason: "reload" });
	await (await boot()).answer(msgId);
	assert.equal(shown.length, 1);
});

it("shows nothing that was not asked, comes from another peer, or is an internal code", async (t) => {
	const { msgId, boot, shown } = await askAndReload(t);
	const after = await boot();
	for (const error of ["bundled", "queue_cleared", "steered"]) await after.answer(msgId, { error });
	await after.answer("never-asked");
	await after.answer(msgId, { sender_session: "stranger", sender_name: "worker" });
	assert.equal(shown.length, 0);

	// None of them blocks the real answer.
	await (await boot()).answer(msgId);
	assert.equal(shown.length, 1);
});
