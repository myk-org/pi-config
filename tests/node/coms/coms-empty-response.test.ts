/**
 * Regression tests for #1442: non-empty COMS response/message guard.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { formatComsResponseBody, formatComsResponseText } from "../../../extensions/coms/coms-shared.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

type Handler = (...args: any[]) => any;
const cleanupDirs: string[] = [];
const startedPeers: Array<{ shutdown: () => Promise<void> }> = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
	for (const p of startedPeers.splice(0)) { try { await p.shutdown(); } catch { /* ignore */ } }
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	resetSessionBridge({ all: true });
	for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function waitUntil(pred: () => boolean, timeoutMs = 4_000) {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) { if (pred()) return; await new Promise((r) => setTimeout(r, 10)); }
	assert.fail("waitUntil timed out");
}

async function startPeer(name: string, sessionId: string, project: string, cwd: string) {
	const tools = new Map<string, any>(), handlers = new Map<string, Handler[]>(), sent: Array<{ msg: any; opts: any }> = [];
	const flags = new Map<string, any>([["cname", name], ["project", project]]);
	const fakePi: any = {
		registerFlag() {}, getFlag: (n: string) => flags.get(n), registerTool: (t: any) => tools.set(t.name, t),
		registerCommand() {}, registerMessageRenderer() {}, getAllTools: () => [...tools.values()],
		getActiveTools: () => [...tools.keys()], setActiveTools() {},
		on: (ev: string, h: Handler) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
		sendMessage: (msg: any, opts?: any) => sent.push({ msg, opts }),
		events: { on: () => () => {}, emit() {} },
	};
	withSubagentChildEnv(undefined, () => { comsP2p(fakePi); });
	(globalThis as any).__piConfigSessionId = sessionId;
	const ctx = { cwd, model: { id: "m" }, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } };
	const emit = async (ev: string, payload?: any) => { for (const h of handlers.get(ev) ?? []) await h(payload, ctx); };
	const shutdown = () => emit("session_shutdown", {});
	startedPeers.push({ shutdown });
	await emit("session_start", {});
	return { tools, sent, emit };
}

describe("COMS empty/whitespace response & inbound guard (#1442)", { concurrency: false }, () => {
	it("normalizes empty, whitespace, nullish, circular, and falsy response values", () => {
		for (const blank of ["", "   \n\t ", null, undefined, { toJSON: () => undefined, toString: () => "  " }, { toJSON: () => { throw new Error("x"); }, toString: () => " \t " }]) {
			assert.equal(formatComsResponseBody(blank, null), "(no response)");
		}
		assert.equal(formatComsResponseBody(null, "  "), "(no response)");
		assert.equal(formatComsResponseBody(null, "timeout"), "Error: timeout");
		assert.equal(formatComsResponseBody("  padded  ", null), "  padded  ");
		assert.equal(formatComsResponseBody(0, null), "0");
		assert.equal(formatComsResponseBody(false, null), "false");

		const circular: Record<string, unknown> = { toString: () => "[circular-reply]" };
		circular.self = circular;
		assert.equal(formatComsResponseBody(circular, null), "[circular-reply]");

		assert.equal(formatComsResponseText("worker", " \n ", null, []), "[coms response from worker] (no response)");
		assert.equal(formatComsResponseText("worker", "task done", null, []), "[coms response from worker] task done");
	});

	it("delivers (no response) for empty or whitespace assistant replies", async () => {
		const workspace = makeTempDir("coms-empty-response-");
		cleanupDirs.push(workspace);
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

		const sender = await startPeer("sender", "s-1442", "p-1442", workspace);
		const receiver = await startPeer("receiver", "r-1442", "p-1442", workspace);

		for (const text of ["", "   \n\t  "]) {
			const msgId = (await sender.tools.get("coms_send").execute("s", { target: "receiver", prompt: "go" })).details.msg_id as string;
			await receiver.emit("agent_start", {});
			await waitUntil(() => receiver.sent.some((s) => s.msg?.details?.msg_id === msgId));
			const inMsg = [...receiver.sent].reverse().find((s) => s.msg?.details?.msg_id === msgId)!.msg;
			await receiver.emit("message_start", { message: { role: "custom", ...inMsg } });
			const asst = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] };
			await receiver.emit("turn_end", { type: "turn_end", turnIndex: 0, message: asst, toolResults: [] });
			await receiver.emit("agent_end", { messages: [asst] });
			await waitUntil(() => sender.sent.some((s) => s.msg?.details?.msg_id === msgId));
			const delivered = sender.sent.find((s) => s.msg?.details?.msg_id === msgId)!;
			assert.equal(delivered.msg.content, "(no response)");
			assert.deepEqual(delivered.opts, { deliverAs: "followUp", triggerTurn: true });
		}
	});

	it("guards empty raw inbound envelopes with (empty message)", async () => {
		const workspace = makeTempDir("coms-empty-inbound-");
		cleanupDirs.push(workspace);
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

		const receiver = await startPeer("receiver", "r-1442-in", "p-1442-in", workspace);
		const endpoint = new ComsRegistry(comsDir).readEntries("p-1442-in").find((e) => e.name === "receiver")!.endpoint;
		await new Promise<void>((res, rej) => {
			const sock = net.createConnection(endpoint, () => sock.write(`${JSON.stringify({ type: "prompt", msg_id: "m-empty-in", sender_session: "", sender_endpoint: "", sender_name: "", sender_cwd: "", hops: 0, timestamp: new Date().toISOString(), prompt: "  \n\t " })}\n`));
			let buf = "";
			sock.on("data", (c) => { buf += c.toString(); if (buf.includes("\n")) { sock.end(); res(); } }).on("error", rej);
		});
		await waitUntil(() => receiver.sent.some((s) => s.msg?.details?.msg_id === "m-empty-in"));
		const guarded = receiver.sent.find((s) => s.msg?.details?.msg_id === "m-empty-in")!;
		assert.equal(guarded.msg.content, "(empty message)");
		assert.deepEqual(guarded.opts, { deliverAs: "followUp", triggerTurn: true });
	});
});
