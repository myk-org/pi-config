/**
 * Unit tests for #1748 / #1891: consolidated `coms_peers` project/include_explicit scoping
 * over `pi-ws-server`, traversal rejection, welcome banner wording, aligned schemas, and logging.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { registerComs as registerComsWrapper } from "../../../extensions/coms/coms-wrapper.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useTestComsHub();

describe("coms_peers scoping, schema contract, and logging (#1748/#1891)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];

	afterEach(async () => {
		while (activePeers.length > 0) {
			try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ }
		}
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
	});

	async function bootPeer(opts: {
		name: string;
		sessionId: string;
		project: string;
		cwd: string;
		comsDir: string;
		explicit?: boolean;
		purpose?: string;
	}) {
		comsEnvRestorers.push(withIsolatedComsEnv(opts.comsDir));
		const tools = new Map<string, any>();
		const handlers = new Map<string, Function>();
		const messages: Array<{ msg: any; opts: any }> = [];
		const flags: Record<string, any> = {
			cname: opts.name,
			project: opts.project,
			explicit: opts.explicit ?? false,
			purpose: opts.purpose ?? "",
		};
		const pi: any = {
			registerFlag() {},
			getFlag: (n: string) => flags[n],
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools: () => [...tools.values()],
			getActiveTools: () => [...tools.keys()],
			setActiveTools() {},
			on: (n: string, fn: Function) => handlers.set(n, fn),
			sendMessage: (msg: any, sendOpts: any) => messages.push({ msg, opts: sendOpts }),
			appendEntry() {},
			events: { emit() {}, on: () => () => {} },
		};
		const registered = registerComsWrapper(pi, {
			comsDir: opts.comsDir,
			sessionId: opts.sessionId,
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		const runtime: ComsPeerRuntime = registered.runtime;
		let idle = true;
		const ctx: any = {
			cwd: opts.cwd,
			mode: "tui",
			hasUI: false,
			model: { id: "test-model" },
			isIdle: () => idle,
			ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => opts.sessionId, getEntries: () => [], getBranch: () => [] },
		};
		const shutdown = async (o?: ComsPeerStopOptions) => { await runtime.stop(o); };
		activePeers.push({ shutdown });
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self);
		return { self, tools, messages, runtime, handlers, ctx, setIdle: (v: boolean) => { idle = v; } };
	}

	function setupWorkspace(prefix: string) {
		const root = makeTempDir(prefix);
		const comsDir = join(root, "coms");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const repoA = join(root, "repo-a");
		const repoB = join(root, "repo-b");
		for (const dir of [repoA, repoB]) {
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(join(dir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		}
		return { root, comsDir, repoA, repoB };
	}

	it("reveals explicit peers only when include_explicit is true", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-exp-");
		const sameExp = await bootPeer({ name: "same-explicit", sessionId: "sid-same-exp", project: "proj-a", cwd: repoA, comsDir, explicit: true });
		const otherExp = await bootPeer({ name: "other-explicit", sessionId: "sid-other-exp", project: "proj-b", cwd: repoB, comsDir, explicit: true });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const comsPeers = caller.tools.get("coms_peers");
		assert.deepEqual((await comsPeers.execute("c1", { project: "*" })).details.peers.map((p: any) => p.session_id), [caller.self.sessionId]);

		const sameRes = await comsPeers.execute("c2", { include_explicit: true });
		assert.deepEqual(sameRes.details.peers.map((a: any) => a.session_id).sort(), [caller.self.sessionId, sameExp.self.sessionId].sort());

		const allRes = await comsPeers.execute("c3", { project: "*", include_explicit: true });
		assert.deepEqual(
			allRes.details.peers.map((a: any) => a.session_id).sort(),
			[caller.self.sessionId, sameExp.self.sessionId, otherExp.self.sessionId].sort(),
		);
	});

	it("rejects path-traversal project lookups", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-trav-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		for (const bad of ["../escape", "a/b", "..", "."]) {
			const res = await caller.tools.get("coms_peers").execute("c-trav", { project: bad });
			assert.equal(res.details.peers.length, 0);
		}
	});
});
