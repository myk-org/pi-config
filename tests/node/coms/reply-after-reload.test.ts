/** An answer whose question is not in memory any more (#2398). In memory only: no hub, no files. */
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
	const state = { piTakesMessages: true, onRpc: (_method: string, _params: any): void => {}, answer: (async () => {}) as (msgId: string) => Promise<unknown> };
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
				if (method === "send") sent.push(params);
				state.onRpc(method, params);
				return { ok: true, delivered: true, queue_depth: 0, peers: cards, tasks: [], created: [{ id: "1", subject: "s" }] };
			},
		};
		publishWsHubClient(() => client, ME);
		const answer = (msgId: string, params: object = {}) =>
			rpcs.get("coms.reply")!({ msg_id: msgId, sender_session: WORKER, sender_name: "worker", response: "the full report", ...params });
		state.answer = answer;
		const tools = new Map<string, any>();
		const runtime = createComsPeerRuntime({
			registerFlag: off, getFlag: (name: string) => ({ cname: "asker", project: "p" })[name], registerTool: (tool: any) => tools.set(tool.name, tool),
			registerCommand: off, registerShortcut: off, registerMessageRenderer: off, getAllTools: () => [], getActiveTools: () => [], setActiveTools: off,
			appendEntry: off, on: off, events: { emit: off, on: () => off },
			sendMessage: (msg: any, options: any) => {
				if (msg.customType !== "coms-response") return;
				if (!state.piTakesMessages) throw new Error("stale context");
				shown.push({ ...msg, options });
			},
		} as any, { deferred: true, comsDir: "/coms", sessionId: ME, allowSubagentChild: true, registerSignalHandlers: false });
		runtimes.push(runtime);
		const ctx: any = {
			cwd: "/repo", mode: "print", hasUI: false, model: { id: "m" }, isIdle: () => true,
			ui: { notify: off, setStatus: off, setWidget: off, setTitle: off },
			sessionManager: { getSessionId: () => ME, getEntries: () => [], getBranch: () => [] },
		};
		assert.ok(await runtime.start(ctx, { origin: "tool" }));
		return {
			sent, runtime, answer,
			call: (name: string, params: object) => tools.get(name).execute("call", params, undefined, undefined, ctx),
		};
	}
	return { boot, shown, state, files };
}

async function askAndReload(t: any) {
	const { boot, shown, state, files } = setup(t);
	const before = await boot();
	const { details } = await before.call("coms_send", { target: "worker", prompt: "How is it going?" });
	await before.runtime.stop({ reason: "reload" });
	return { msgId: details.msg_id as string, boot, shown, state, files };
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

it("shows an answer that the hub delivers while the session still starts", async (t) => {
	const { msgId, boot, shown, state } = await askAndReload(t);
	let early: Promise<unknown> | undefined;
	state.onRpc = (method) => { if (method === "register") early ??= state.answer(msgId); };
	await boot();
	await early;
	assert.equal(shown.length, 1);
});

it("lets the hub keep an answer that Pi did not take", async (t) => {
	const { msgId, boot, shown, state } = await askAndReload(t);
	const after = await boot();
	state.piTakesMessages = false;
	await assert.rejects(after.answer(msgId), { code: "peer_offline" });
	state.piTakesMessages = true;
	await after.answer(msgId, { buffered_offline: true });
	assert.equal(shown.length, 1);
});

it("knows the question when the session reloads before the send returns", async (t) => {
	const { boot, state, files } = setup(t);
	const { call } = await boot();
	let recorded = "";
	state.onRpc = (method, params) => { if (method === "send") recorded = files[HISTORY]?.includes(params.msg_id) ? "before the send" : "too late"; };
	await call("coms_send", { target: "worker", prompt: "How is it going?" });
	assert.equal(recorded, "before the send");
	recorded = "";
	await call("coms_tasks_create", { target: "worker", tasks: [{ subject: "s", description: "d" }] });
	assert.equal(recorded, "before the send");
});

it("does not take the record of an answer without its sender for a shown one", async (t) => {
	const { msgId, boot, shown, files } = await askAndReload(t);
	const old = { ts: new Date().toISOString(), owner: ME, direction: "response_in", msg_id: msgId, peer: "worker", preview: "x", status: "error: x" };
	files[HISTORY] += `${JSON.stringify(old)}\n`;
	await (await boot()).answer(msgId);
	assert.equal(shown.length, 1);
});
