/**
 * Regression tests for #1442: non-empty COMS response/message guard.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import comsP2p from "../../../extensions/coms/coms-p2p.js";
import { formatComsResponseContent } from "../../../extensions/coms/coms-shared.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
useTestComsHub();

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
			assert.equal(delivered.msg.content, formatComsResponseContent("receiver", "(no response)"));
			assert.equal(delivered.msg.details?.summaryLine, "(no response)");
			assert.deepEqual(delivered.opts, { deliverAs: "followUp", triggerTurn: true });
		}
	});
});
