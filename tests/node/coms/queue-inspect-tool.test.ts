import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";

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

function createPi(name: string): FakePi {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const messages: any[] = [];
	let start: ((event: any, ctx: any) => Promise<void>) | undefined;
	let shutdown: (() => Promise<void>) | undefined;
	return {
		tools,
		handlers,
		messages,
		get start() {
			if (!start) throw new Error("session_start handler was not registered");
			return start;
		},
		get shutdown() { return shutdown; },
		registerFlag: () => {},
		getFlag: (flag: string) => flag === "cname" ? name : undefined,
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: () => {},
		on: (event: string, handler: any) => {
			handlers.set(event, handler);
			if (event === "session_start") start = handler;
			if (event === "session_shutdown") shutdown = handler;
		},
		sendMessage: (message: any) => messages.push(message),
		events: { on: () => {}, emit: () => {} },
	} as FakePi;
}

async function startPeer(name: string, sessionId: string): Promise<FakePi> {
	const comsDir = join(workspace!, "coms");
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
	const pi = createPi(name);
	peers.push(pi);
	createComsPeerRuntime(pi as any, {
		deferred: false,
		comsDir,
		sessionId,
		allowSubagentChild: true,
		registerSignalHandlers: false,
	});
	await pi.start({}, {
		cwd: workspace,
		model: { id: "test-model" },
		hasUI: false,
		ui: { notify: () => {} },
		sessionManager: { getSessionId: () => sessionId },
	});
	return pi;
}

async function startQueuedPeers() {
	workspace = makeTempDir("coms-queue-inspect-");
	mkdirSync(join(workspace, ".pi"));
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: join(workspace, "coms") }));
	const sender = await startPeer("sender", "sender-session");
	const receiver = await startPeer("receiver", "receiver-session");
	const blocker = await startPeer("blocker", "blocker-session");
	await blocker.tools.get("coms_send").execute("send-blocker", { target: "receiver", prompt: "active inbound body" });
	await sender.tools.get("coms_send").execute("send-1", { target: "receiver", prompt: "secret queued body" });
	return { sender, receiver };
}

describe("coms_queue_inspect execute result", () => {
	async function startShutdownPeer() {
		workspace = makeTempDir("coms-queue-inspect-");
		mkdirSync(join(workspace, ".pi"));
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: join(workspace, "coms") }));
		const peer = await startPeer("shutdown", "shutdown-session");
		const sockets = join(workspace, "coms", "sockets");
		for (let attempt = 0; attempt < 20 && !readdirSync(sockets).some((file) => file.endsWith(".ping")); attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
		assert.ok(readdirSync(sockets).some((file) => file.endsWith(".ping")));
		return { peer, sockets };
	}

	it("waits for ping worker graceful shutdown", async () => {
		const { peer } = await startShutdownPeer();
		let finished = false;
		const shutdown = peer.shutdown?.().then(() => { finished = true; });
		await Promise.resolve();
		assert.equal(finished, false, "shutdown waits for the worker exit");
		await shutdown;
		assert.equal(finished, true);
	});

	it("removes the ping socket during graceful shutdown", async () => {
		const { peer, sockets } = await startShutdownPeer();
		await peer.shutdown?.();
		assert.equal(readdirSync(sockets).some((file) => file.endsWith(".ping")), false);
	});

	it("cleans failed sends without an unhandled rejection or pending outbound entry", async () => {
		workspace = makeTempDir("coms-send-failure-");
		mkdirSync(join(workspace, ".pi"));
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: join(workspace, "coms") }));
		const sender = await startPeer("sender", "failure-sender");
		await startPeer("receiver", "failure-receiver");
		const projects = join(workspace, "coms", "projects");
		const registry = join(projects, readdirSync(projects)[0], "agents", "failure-receiver.json");
		const receiverEntry = JSON.parse((await import("node:fs")).readFileSync(registry, "utf8"));
		receiverEntry.endpoint = join(workspace, "missing.sock");
		writeFileSync(registry, JSON.stringify(receiverEntry));
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		try {
			await assert.rejects(sender.tools.get("coms_send").execute("failed-send", { target: "receiver", prompt: "fail" }));
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(unhandled, []);
			const list = await sender.tools.get("coms_list").execute("list", {});
			assert.doesNotMatch(JSON.stringify(list), /pending/);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("captures a response that arrives while task creation is suspended", async () => {
		workspace = makeTempDir("coms-fast-reply-");
		mkdirSync(join(workspace, ".pi"));
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: join(workspace, "coms") }));
		const sender = await startPeer("sender", "fast-sender");
		const receiver = await startPeer("receiver", "fast-receiver");
		(receiver as any).sendMessage = (message: any) => {
			queueMicrotask(async () => {
				await receiver.handlers.get("message_start")?.({ message: { role: "custom", ...message } });
				await receiver.handlers.get("agent_end")(
					{ messages: [{ role: "assistant", content: [{ type: "text", text: "fast" }] }] },
					{
						cwd: workspace, hasUI: false, ui: { notify: () => {} },
						sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "fast" }] } }] },
					},
				);
			});
		};
		const result = await sender.tools.get("coms_send").execute("fast-send", {
			target: "receiver", prompt: "reply now", tasks: [{ subject: "task", description: "task" }],
		});
		assert.equal(result.details.msg_id.length > 0, true);
		// Poll for the reply instead of waiting a fixed 25 ms: under full-suite load the microtask
		// reply arrives later and the assertion failed in the pre-commit hook (test-only flake).
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline && !sender.messages.some((message) => /fast/.test(message.content))) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.match(sender.messages.map((message) => message.content).join("\n"), /fast/);
	});

	it("shuts down after task creation leaves a metadata-only reply", async () => {
		workspace = makeTempDir("coms-queue-inspect-");
		mkdirSync(join(workspace, ".pi"));
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: join(workspace, "coms") }));
		const sender = await startPeer("sender", "metadata-sender");
		await startPeer("receiver", "metadata-receiver");
		await sender.tools.get("coms_tasks_create").execute("create-task", { target: "receiver", tasks: [{ subject: "task", description: "task" }] });
		const shuttingDown = sender.shutdown?.();
		assert.ok(shuttingDown, "the peer harness exposes a shutdown");
		await assert.doesNotReject(shuttingDown);
	});

	it("renders body-free preview metadata", async () => {
		const { sender } = await startQueuedPeers();
		const inspect = await sender.tools.get("coms_queue_inspect").execute("inspect-1", { target: "receiver" });
		const text = inspect.content[0].text;
		assert.match(text, /preview_id:/);
		assert.match(text, /id:/);
		assert.match(text, /sender:/);
		assert.match(text, /target:/);
		assert.match(text, /age_ms:/);
		assert.match(text, /position:/);
		assert.match(text, /delivery_state:/);
		assert.equal(text.includes("secret queued body"), false);
		assert.equal(JSON.stringify(inspect.details).includes("secret queued body"), false);
	});

	it("clears messages selected by an inspect preview", async () => {
		const { sender } = await startQueuedPeers();
		const inspect = await sender.tools.get("coms_queue_inspect").execute("inspect-1", { target: "receiver" });
		const clear = await sender.tools.get("coms_queue_clear").execute("clear-1", { target: "receiver", preview_id: inspect.details.previewId });
		assert.match(clear.content[0].text, /cleared: 1/);
	});

	it("rejects an invalid inspect preview", async () => {
		const { sender } = await startQueuedPeers();
		await assert.rejects(
			sender.tools.get("coms_queue_clear").execute("clear-invalid", { target: "receiver", preview_id: "not-a-preview" }),
			/invalid_preview/,
		);
	});

	it("rejects clearPrevious without clearing queued messages", async () => {
		const { sender } = await startQueuedPeers();
		await assert.rejects(
			sender.tools.get("coms_send").execute("send-rejected", { target: "receiver", prompt: "must not deliver", clearPrevious: true }),
			/clearPrevious is no longer allowed/,
		);
		const inspect = await sender.tools.get("coms_queue_inspect").execute("inspect-after-rejection", { target: "receiver" });
		assert.equal(inspect.details.items.length, 1);
	});

	it("leaves queued messages intact when a clear preview is stale", async () => {
		const { sender } = await startQueuedPeers();
		const stalePreview = await sender.tools.get("coms_queue_inspect").execute("inspect-stale", { target: "receiver" });
		await sender.tools.get("coms_send").execute("send-second", { target: "receiver", prompt: "second queued body" });
		const currentPreview = await sender.tools.get("coms_queue_inspect").execute("inspect-current", { target: "receiver" });
		await sender.tools.get("coms_queue_delete").execute("delete-first", { target: "receiver", msg_id: stalePreview.details.items[0].id, preview_id: currentPreview.details.previewId });
		await assert.rejects(
			sender.tools.get("coms_queue_clear").execute("clear-stale", { target: "receiver", preview_id: stalePreview.details.previewId }),
			/preview_stale/,
		);
		const remaining = await sender.tools.get("coms_queue_inspect").execute("inspect-remaining", { target: "receiver" });
		assert.equal(remaining.details.items.length, 1);
	});

	it("rejects a preview after its expiry", async () => {
		const { sender } = await startQueuedPeers();
		const originalNow = Date.now;
		try {
			const inspect = await sender.tools.get("coms_queue_inspect").execute("inspect-expiring", { target: "receiver" });
			Date.now = () => originalNow() + 5 * 60 * 1000 + 1;
			await assert.rejects(
				sender.tools.get("coms_queue_clear").execute("clear-expired", { target: "receiver", preview_id: inspect.details.previewId }),
				/invalid_preview/,
			);
		} finally {
			Date.now = originalNow;
		}
	});

	it("expires the oldest preview after reaching the session limit", async () => {
		const { sender } = await startQueuedPeers();
		const previews = [];
		for (let index = 0; index < 21; index++) {
			previews.push(await sender.tools.get("coms_queue_inspect").execute(`inspect-${index}`, { target: "receiver" }));
		}
		await assert.rejects(
			sender.tools.get("coms_queue_clear").execute("clear-expired", { target: "receiver", preview_id: previews[0].details.previewId }),
			/invalid_preview/,
		);
	});
});
