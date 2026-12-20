/**
 * Unit tests for #1748 / #1891: consolidated `coms_peers` project/include_explicit scoping
 * over `pi-ws-server`, traversal rejection, welcome banner wording, aligned schemas, and logging.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { isVerifiedComsContainer } from "../../../extensions/coms/coms-registry.js";
import { registerComs as registerComsWrapper } from "../../../extensions/coms/coms-wrapper.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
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

	it("returns same-project peers with accurate project metadata by default", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-def-same-");
		const same = await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir, purpose: "local helper" });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		assert.equal(caller.tools.has("coms_list"), false);
		const res = await caller.tools.get("coms_peers").execute("c-def", {});
		assert.equal(res.details.project, "proj-a");
		const samePeer = res.details.peers.find((a: any) => a.name === "same-worker");
		assert.ok(samePeer);
		assert.equal(samePeer.project, "proj-a");
		assert.equal(samePeer.cwd, repoA);
		assert.equal(samePeer.session_id, same.self.sessionId);
		assert.equal(samePeer.purpose, "local helper");
	});

	it("excludes peers from other projects by default", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-def-other-");
		await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_peers").execute("c-other", {});
		assert.deepEqual(res.details.peers.map((a: any) => a.name), ["caller"]);
	});

	it("scans all projects with wildcard project='*'", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-star-");
		await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir });
		await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_peers").execute("c-all", { project: "*" });
		assert.equal(res.details.project, "*");
		assert.deepEqual(
			res.details.peers.map((a: any) => ({ name: a.name, project: a.project, cwd: a.cwd })),
			[
				{ name: "caller", project: "proj-a", cwd: repoA },
				{ name: "same-worker", project: "proj-a", cwd: repoA },
				{ name: "other-worker", project: "proj-b", cwd: repoB },
			],
		);
		assert.match(res.content[0].text, /same-worker · proj-a/);
		assert.match(res.content[0].text, /other-worker · proj-b/);
	});

	it("filters to a specific cross-project namespace", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-spec-");
		await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir });
		const other = await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_peers").execute("c-proj-b", { project: "proj-b" });
		assert.equal(res.details.project, "proj-b");
		assert.deepEqual(res.details.peers.map((a: any) => a.name), ["other-worker"]);
		assert.equal(res.details.peers[0].project, "proj-b");
		assert.equal(res.details.peers[0].cwd, repoB);
		assert.equal(res.details.peers[0].session_id, other.self.sessionId);
		assert.match(res.content[0].text, /other-worker · proj-b/);
	});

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

	it("verifies container marker checks and rejects path-traversal project lookups", async () => {
		assert.equal(isVerifiedComsContainer("pi-peer-box", true), true);
		assert.equal(isVerifiedComsContainer("pi-peer-box", false), false);
		assert.equal(isVerifiedComsContainer("", true), false);

		const { comsDir, repoA } = setupWorkspace("coms-list-trav-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		for (const bad of ["../escape", "a/b", "..", "."]) {
			const res = await caller.tools.get("coms_peers").execute("c-trav", { project: bad });
			assert.equal(res.details.peers.length, 0);
		}
	});

	it("clarifies same-project scope in the startup welcome banner", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-welcome-");
		await bootPeer({ name: "remote-peer", sessionId: "sid-remote", project: "proj-b", cwd: repoB, comsDir });
		const solo = await bootPeer({ name: "solo-peer", sessionId: "sid-solo", project: "proj-a", cwd: repoA, comsDir });

		const welcome = solo.messages.find((m) => m.msg?.customType === "coms-welcome")?.msg?.content ?? "";
		assert.match(welcome, /none in this project yet/i);
		assert.doesNotMatch(welcome, /coms_list/);
		assert.match(welcome, /coms_peers\(project="\*"\)/);

		const soloDefault = await solo.tools.get("coms_peers").execute("c-solo-def", {});
		assert.deepEqual(soloDefault.details.peers.map((p: any) => p.name), ["solo-peer"]);
	});

	it("documents cross-project bare-name fallback in coms_send and aligns coms_peers schema", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-send-desc-");
		const peer = await bootPeer({ name: "sender", sessionId: "sid-sender", project: "proj-a", cwd: repoA, comsDir });

		const targetDesc: string = peer.tools.get("coms_send")?.parameters?.properties?.target?.description ?? "";
		assert.match(targetDesc, /this project preferred; falls back across projects/i);
		assert.match(targetDesc, /session_id \(global\)/i);

		assert.equal(peer.tools.has("coms_list"), false);
		const comsPeersDesc: string = peer.tools.get("coms_peers")?.description ?? "";
		assert.match(comsPeersDesc, /coms_send/i);
		assert.match(comsPeersDesc, /cross-project fallback/i);
		assert.match(comsPeersDesc, /session_id/i);
		assert.match(comsPeersDesc, /include_explicit/i);
	});

	it("emits coms_peers debug logs with scope metadata and warns on traversal input", async () => {
		const savedHome = process.env.HOME;
		const savedProfile = process.env.USERPROFILE;
		const savedParent = process.env.__PI_PARENT_SESSION_ID;
		const savedLevel = process.env.PI_LOG_COMS;
		try {
			const tmpHome = makeTempDir("coms-list-log-home-");
			process.env.HOME = tmpHome;
			process.env.USERPROFILE = tmpHome;
			delete process.env.__PI_PARENT_SESSION_ID;
			process.env.PI_LOG_COMS = "debug";
			setGlobalSessionId("coms-list-debug-log-test");
			clearLogLevelCache();

			const { comsDir, repoA, repoB } = setupWorkspace("coms-list-log-");
			await bootPeer({ name: "other-worker", sessionId: "sid-log-other", project: "proj-b", cwd: repoB, comsDir });
			const caller = await bootPeer({ name: "caller", sessionId: "sid-log-caller", project: "proj-a", cwd: repoA, comsDir });

			await caller.tools.get("coms_peers").execute("c-log", { project: "*", include_explicit: true });
			const badRes = await caller.tools.get("coms_peers").execute("c-warn", { project: "../escape" });
			assert.equal(badRes.details.peers.length, 0);

			const logPath = getPiLogPath("coms");
			assert.ok(logPath && existsSync(logPath));
			const content = readFileSync(logPath, "utf-8");
			const debugLines = content.split("\n").filter((l) => l.includes("coms_peers ") && l.includes("\"include_explicit\":true"));
			assert.ok(debugLines.length > 0, "expected coms_peers debug log entry");
			const payload = JSON.parse(debugLines[debugLines.length - 1].slice(debugLines[debugLines.length - 1].indexOf("{")));
			assert.deepEqual(payload, { project: "*", name: null, include_explicit: true, count: 2 });

			const warnLines = content.split("\n").filter((l) => l.includes("coms_peers_invalid_project"));
			assert.ok(warnLines.length > 0, "expected coms_peers_invalid_project warning log entry");
			const warnPayload = JSON.parse(warnLines[warnLines.length - 1].slice(warnLines[warnLines.length - 1].indexOf("{")));
			assert.deepEqual(warnPayload, { project: "../escape" });
		} finally {
			if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
			if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
			if (savedParent === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = savedParent;
			if (savedLevel === undefined) delete process.env.PI_LOG_COMS; else process.env.PI_LOG_COMS = savedLevel;
			clearLogLevelCache();
		}
	});
});
