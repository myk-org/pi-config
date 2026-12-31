/**
 * Regression tests for coms-p2p stale-ctx reload safety and cleanup timers (#1404).
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import comsP2p, { PENDING_REPLY_CLEANUP_DELAY_MS } from "../../../extensions/coms/coms-p2p.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
useTestComsHub();

const STALE_CTX_ERROR = "This extension ctx is stale after session replacement or reload";
const comsEnvRestorers: Array<() => void> = [];
const startedPeers: Array<{ shutdown: () => Promise<void> }> = [];

afterEach(async () => {
	for (const p of startedPeers.splice(0)) await p.shutdown();
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

function makeWorkspace(): string {
	const workspace = makeTempDir("coms-stale-ctx-");
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	return workspace;
}

function makeSwitchableCtx(cwd: string, sessionId: string, assistantText?: () => string) {
	let stale = false;
	const ctx: any = {
		cwd, model: { id: "m" },
		get mode() { if (stale) throw new Error(STALE_CTX_ERROR); return "tui"; },
		get hasUI() { if (stale) throw new Error(STALE_CTX_ERROR); return true; },
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: {
			getSessionId: () => sessionId, getEntries: () => [],
			getBranch: () => assistantText ? [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: assistantText() }] } }] : [],
		},
	};
	return { ctx, makeStale: () => { stale = true; } };
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000) {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) { if (pred()) return; await new Promise<void>((r) => setImmediate(r)); }
	throw new Error("Timed out");
}

async function startPeer(name: string, sessionId: string, project: string, ctx: any) {
	const tools = new Map<string, any>(), handlers = new Map<string, Function>(), messages: any[] = [];
	const listeners = new Map<string, Set<(d?: any) => void>>();
	const events = {
		emit(ev: string, d?: any) { for (const fn of [...(listeners.get(ev) ?? [])]) fn(d); },
		on(ev: string, fn: (d?: any) => void) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev)!.add(fn); return () => listeners.get(ev)?.delete(fn); },
	};
	const pi: any = {
		registerFlag() {}, getFlag: (n: string) => (n === "cname" ? name : n === "project" ? project : undefined),
		registerTool: (t: any) => tools.set(t.name, t), registerCommand() {}, registerMessageRenderer() {},
		getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
		on: (n: string, fn: Function) => handlers.set(n, fn), sendMessage: (m: any) => messages.push(m), events,
	};
	const shutdown = async () => { await handlers.get("session_shutdown")?.(); };
	startedPeers.push({ shutdown });
	withSubagentChildEnv(undefined, () => { comsP2p(pi); });
	(globalThis as any).__piConfigSessionId = sessionId;
	await handlers.get("session_start")!({}, ctx);
	return { tools, handlers, messages, events, shutdown };
}

describe("coms-p2p stale-ctx reload safety and cleanup timers (#1404)", { concurrency: false }, () => {
	it("cancels pending reply cleanup timers on cleanShutdown and tolerates stale ctx on timer fire", async (t) => {
		const workspace = makeWorkspace();
		const s1Ctx = makeSwitchableCtx(workspace, "s-clr"), r1Ctx = makeSwitchableCtx(workspace, "r-clr", () => "done");
		const s2Ctx = makeSwitchableCtx(workspace, "s-stale"), r2Ctx = makeSwitchableCtx(workspace, "r-stale", () => "ok");

		const sender1 = await startPeer("s1", "s-clr", "p-1", s1Ctx.ctx);
		const receiver1 = await startPeer("r1", "r-clr", "p-1", r1Ctx.ctx);
		const sender2 = await startPeer("s2", "s-stale", "p-2", s2Ctx.ctx);
		const receiver2 = await startPeer("r2", "r-stale", "p-2", r2Ctx.ctx);

		t.mock.timers.enable({ apis: ["setTimeout"] });
		try {
			for (const [s, r, rCtx, target] of [[sender1, receiver1, r1Ctx.ctx, "r1"], [sender2, receiver2, r2Ctx.ctx, "r2"]] as const) {
				const msgId = (await s.tools.get("coms_send").execute("s", { target, prompt: "ping" })).details.msg_id as string;
				await waitUntil(() => r.messages.some((m) => m.details?.msg_id === msgId));
				await r.handlers.get("message_start")!({ message: { role: "custom", details: { msg_id: msgId } } });
				await r.handlers.get("agent_end")!({}, rCtx);
				await waitUntil(() => s.messages.some((m) => m.details?.msg_id === msgId));
			}

			// sender1 shuts down -> timer cleared; sender2 ctx turns stale -> timer does not throw
			await sender1.shutdown();
			let postShutdownCalls = 0;
			s1Ctx.ctx.ui.setWidget = () => { postShutdownCalls++; };
			sender1.events.on("pidash:coms-peers", () => { postShutdownCalls++; });
			s2Ctx.makeStale();

			assert.doesNotThrow(() => t.mock.timers.tick(PENDING_REPLY_CLEANUP_DELAY_MS + 1_000));
			assert.equal(postShutdownCalls, 0);
		} finally {
			t.mock.timers.reset();
		}
	});

	it("skips installPoolWidget and cleanShutdown cleanly when ctx is stale", async () => {
		const workspace = makeWorkspace();
		const probe = makeSwitchableCtx(workspace, "stale-probe");
		let setWidgetCalls = 0;
		probe.ctx.ui.setStatus = () => probe.makeStale();
		probe.ctx.ui.setWidget = () => { setWidgetCalls++; };

		await assert.doesNotReject(() => startPeer("probe", "stale-probe", "p-install", probe.ctx));
		assert.equal(setWidgetCalls, 0);

		const shutdownCtx = makeSwitchableCtx(workspace, "stale-shut");
		const peer = await startPeer("shut", "stale-shut", "p-shut", shutdownCtx.ctx);
		shutdownCtx.makeStale();
		await assert.doesNotReject(() => peer.shutdown());
	});
});
