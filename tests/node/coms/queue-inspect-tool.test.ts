import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface FakePi {
	tools: Map<string, any>;
	handlers: Map<string, any>;
	messages: any[];
	start: (event: any, ctx: any) => Promise<void>;
	shutdown?: () => Promise<void>;
}

let workspace: string | undefined;
const peers: FakePi[] = [];
const comsEnvRestorers: Array<() => void> = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) await peer.shutdown?.();
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	if (workspace) rmSync(workspace, { recursive: true, force: true });
	workspace = undefined;
});

function setupWs(prefix: string) {
	workspace = makeTempDir(prefix);
	const comsDir = join(workspace, "coms");
	mkdirSync(join(workspace, ".pi"));
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
}

async function startPeer(name: string, sessionId: string): Promise<FakePi> {
	const comsDir = join(workspace!, "coms");
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	const tools = new Map<string, any>(), handlers = new Map<string, any>(), messages: any[] = [];
	const pi: any = {
		tools, handlers, messages,
		registerFlag() {}, getFlag: (f: string) => (f === "cname" ? name : undefined),
		registerTool: (t: any) => tools.set(t.name, t), registerCommand() {}, registerMessageRenderer() {},
		getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
		on: (e: string, h: any) => handlers.set(e, h), sendMessage: (m: any) => messages.push(m),
		events: { on() {}, emit() {} },
	};
	peers.push(pi);
	createComsPeerRuntime(pi, { deferred: false, comsDir, sessionId, allowSubagentChild: true, registerSignalHandlers: false });
	pi.start = (ev: any, ctx: any) => handlers.get("session_start")(ev, ctx);
	pi.shutdown = () => handlers.get("session_shutdown")?.();
	await pi.start({}, { cwd: workspace, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId } });
	return pi;
}

describe("coms_queue_inspect, clear, shutdown & fast-reply lifecycle", () => {
	it("waits for ping worker shutdown removing .ping socket, cleans failed sends without unhandled rejection, and captures fast replies during task creation", async () => {
		// 1. Ping worker graceful shutdown & socket removal
		setupWs("coms-qi-shut-");
		const shutPeer = await startPeer("shutdown", "shutdown-session");
		const sockets = join(workspace!, "coms", "sockets");
		for (let i = 0; i < 20 && !readdirSync(sockets).some((f) => f.endsWith(".ping")); i++) await new Promise((r) => setTimeout(r, 25));
		assert.ok(readdirSync(sockets).some((f) => f.endsWith(".ping")));
		let finished = false;
		const p = shutPeer.shutdown?.().then(() => { finished = true; });
		await Promise.resolve();
		assert.equal(finished, false);
		await p;
		assert.equal(readdirSync(sockets).some((f) => f.endsWith(".ping")), false);

		// 2. Failed send cleans pending outbound without unhandledRejection
		const sender = await startPeer("sender", "fail-sender");
		const receiver = await startPeer("receiver", "fail-receiver");
		const projects = join(workspace!, "coms", "projects");
		const regPath = join(projects, readdirSync(projects)[0], "agents", "fail-receiver.json");
		const entry = JSON.parse(readFileSync(regPath, "utf8"));
		entry.endpoint = join(workspace!, "missing.sock");
		writeFileSync(regPath, JSON.stringify(entry));
		const unhandled: unknown[] = [];
		const onU = (e: unknown) => unhandled.push(e);
		process.on("unhandledRejection", onU);
		try {
			await assert.rejects(sender.tools.get("coms_send").execute("f1", { target: "receiver", prompt: "fail" }));
			await new Promise((r) => setImmediate(r));
			assert.deepEqual(unhandled, []);
			assert.doesNotMatch(JSON.stringify(await sender.tools.get("coms_list").execute("l1", {})), /pending/);
		} finally { process.off("unhandledRejection", onU); }

		// 3. Fast reply arriving while task creation is suspended is captured cleanly
		await receiver.shutdown?.();
		const fastRecv = await startPeer("fast-recv", "fast-receiver");
		(fastRecv as any).sendMessage = (message: any) => {
			queueMicrotask(async () => {
				await fastRecv.handlers.get("message_start")?.({ message: { role: "custom", ...message } });
				await fastRecv.handlers.get("agent_end")(
					{ messages: [{ role: "assistant", content: [{ type: "text", text: "fast" }] }] },
					{ cwd: workspace, hasUI: false, ui: { notify() {} }, sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "fast" }] } }] } },
				);
			});
		};
		await sender.tools.get("coms_send").execute("fs", { target: "fast-recv", prompt: "reply now", tasks: [{ subject: "t", description: "t" }] });
		const dl = Date.now() + 2_000;
		while (Date.now() < dl && !sender.messages.some((m) => /fast/.test(m.content))) await new Promise((r) => setTimeout(r, 10));
		assert.match(sender.messages.map((m) => m.content).join("\n"), /fast/);
		await assert.doesNotReject(sender.shutdown!());
	});

	it("renders body-free preview metadata and enforces preview validation, staleness, expiry, eviction, and clear", async () => {
		setupWs("coms-qi-ops-");
		const sender = await startPeer("sender", "sender-session");
		await startPeer("receiver", "receiver-session");
		const blocker = await startPeer("blocker", "blocker-session");
		await blocker.tools.get("coms_send").execute("sb", { target: "receiver", prompt: "active body" });
		await sender.tools.get("coms_send").execute("s1", { target: "receiver", prompt: "secret queued body" });

		// Body-free preview metadata & invalid preview / clearPrevious rejection
		const inspect1 = await sender.tools.get("coms_queue_inspect").execute("i1", { target: "receiver" });
		assert.equal(inspect1.content[0].text.includes("secret queued body"), false);
		assert.equal(JSON.stringify(inspect1.details).includes("secret queued body"), false);
		await assert.rejects(sender.tools.get("coms_queue_clear").execute("ci", { target: "receiver", preview_id: "bad" }), /invalid_preview/);
		await assert.rejects(sender.tools.get("coms_send").execute("cr", { target: "receiver", prompt: "x", clearPrevious: true }), /clearPrevious is no longer allowed/);

		// Stale preview rejected after queue mutation
		await sender.tools.get("coms_send").execute("s2", { target: "receiver", prompt: "second body" });
		const inspect2 = await sender.tools.get("coms_queue_inspect").execute("i2", { target: "receiver" });
		await sender.tools.get("coms_queue_delete").execute("d1", { target: "receiver", msg_id: inspect1.details.items[0].id, preview_id: inspect2.details.previewId });
		await assert.rejects(sender.tools.get("coms_queue_clear").execute("cs", { target: "receiver", preview_id: inspect1.details.previewId }), /preview_stale/);

		// Expiry and session eviction (21 previews)
		const origNow = Date.now;
		try {
			const expiring = await sender.tools.get("coms_queue_inspect").execute("ie", { target: "receiver" });
			Date.now = () => origNow() + 5 * 60 * 1000 + 1;
			await assert.rejects(sender.tools.get("coms_queue_clear").execute("ce", { target: "receiver", preview_id: expiring.details.previewId }), /invalid_preview/);
		} finally { Date.now = origNow; }

		const previews = [];
		for (let i = 0; i < 21; i++) previews.push(await sender.tools.get("coms_queue_inspect").execute(`il-${i}`, { target: "receiver" }));
		await assert.rejects(sender.tools.get("coms_queue_clear").execute("cev", { target: "receiver", preview_id: previews[0].details.previewId }), /invalid_preview/);

		// Valid clear succeeds
		const cleared = await sender.tools.get("coms_queue_clear").execute("cok", { target: "receiver", preview_id: previews[20].details.previewId });
		assert.match(cleared.content[0].text, /cleared: 1/);
	});
});
