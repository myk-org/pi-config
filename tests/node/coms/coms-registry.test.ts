/**
 * Unit and boundary tests for `pi-ws-server`-only ComsRegistry and isolated ComsPeerRuntime instances (#1356).
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
	ComsRegistry,
	isRegistryRowAlive,
	isValidProjectNamespace,
	parseRegistryWorkload,
} from "../../../extensions/coms/coms-registry.js";
import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { startTestComsHub, type TestComsHub } from "../helpers/coms-ws-hub.js";

const cleanupDirs: string[] = [];
const activeHubs: TestComsHub[] = [];
const activeRuntimes: ComsPeerRuntime[] = [];
const comsEnvRestorers: Array<() => void> = [];

function createTempDir(prefix: string): string {
	const dir = makeTempDir(prefix);
	cleanupDirs.push(dir);
	return dir;
}

function makeFakePi(flags: Record<string, unknown> = {}) {
	return {
		registerFlag() {}, getFlag: (n: string) => flags[n], registerTool() {}, registerCommand() {},
		registerMessageRenderer() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
		on() {}, sendMessage() {}, appendEntry() {}, events: { on: () => () => {}, emit() {} },
	};
}

afterEach(async () => {
	for (const rt of activeRuntimes.splice(0)) { try { await rt.stop(); } catch { /* ignore */ } }
	for (const hub of activeHubs.splice(0)) { try { await hub.stop(); } catch { /* ignore */ } }
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	clearSettingsCache();
	for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe("ComsRegistry & runtime isolation (#1356)", () => {
	it("validates namespaces, reloadQueuePath, workloads, and ws-hub-only liveness", () => {
		const dir = createTempDir("coms-reg-val-");
		const reg = new ComsRegistry(dir);

		assert.equal(isValidProjectNamespace("proj-a"), true);
		for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
			assert.equal(isValidProjectNamespace(bad), false);
			assert.throws(() => reg.reloadQueuePath(bad, "s-1"));
		}
		assert.match(reg.reloadQueuePath("proj-a", "sess-1"), /reload-queues/);
		assert.equal(reg.reloadQueuePath("proj-a", "sess-1").includes(`${join(dir, "projects")}`), false);

		assert.equal(parseRegistryWorkload({ agents: 1, tasks: -1, crons: 0 }), null);
		assert.deepEqual(parseRegistryWorkload({ agents: 2, tasks: 3, crons: 1 }), { agents: 2, tasks: 3, crons: 1 });

		const now = Date.now();
		const base = {
			project: "p", name: "peer", pid: process.pid, cwd: dir, purpose: "",
			busy: false, queueDepth: 0, contextUsedPct: null,
			startedAt: new Date(now - 2_000).toISOString(), heartbeatAt: new Date(now - 1_000).toISOString(),
		};
		assert.equal(isRegistryRowAlive({ ...base, endpoint: "ws-hub://live" }, now), true);
		assert.equal(isRegistryRowAlive({ ...base, endpoint: "ws-hub://boot", heartbeatAt: null }, now), true);
		assert.equal(isRegistryRowAlive({ ...base, endpoint: "ws-hub://stale", heartbeatAt: new Date(now - 300_000).toISOString() }, now), false);
		assert.equal(isRegistryRowAlive({ ...base, endpoint: "/tmp/legacy.sock" }, now), false);
	});

	it("fails cleanly without creating legacy .sock or projects/ files when pi-ws-server is unreachable", async () => {
		const ws = createTempDir("coms-no-hub-");
		const comsDir = join(ws, "coms");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

		const rt = createComsPeerRuntime(makeFakePi({ cname: "orphan", project: "p" }) as any, {
			deferred: true, comsDir, sessionId: "s-no-hub", allowSubagentChild: true, registerSignalHandlers: false,
		});
		activeRuntimes.push(rt);
		await assert.rejects(
			rt.start({ cwd: ws, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "s-no-hub" } } as any),
			/pi-ws-server is not running — run \/pi-ws start/,
		);
		assert.equal(existsSync(join(comsDir, "projects")), false);
		assert.equal(existsSync(join(comsDir, "sockets")), false);
	});

	it("fetches live peers from pi-ws-server and isolates concurrent runtimes with zero disk presence files", async () => {
		const hubA = await startTestComsHub();
		const hubB = await startTestComsHub();
		activeHubs.push(hubA, hubB);

		const wsA = createTempDir("coms-rt-a-"), wsB = createTempDir("coms-rt-b-");
		const comsDirA = join(wsA, "coms"), comsDirB = join(wsB, "coms");
		const rtA = createComsPeerRuntime(makeFakePi({ cname: "same", project: "same" }) as any, {
			deferred: true, comsDir: comsDirA, wsHubUrl: hubA.wsPeerUrl, sessionId: "sa", allowSubagentChild: true, registerSignalHandlers: false,
		});
		const rtB = createComsPeerRuntime(makeFakePi({ cname: "same", project: "same" }) as any, {
			deferred: true, comsDir: comsDirB, wsHubUrl: hubB.wsPeerUrl, sessionId: "sb", allowSubagentChild: true, registerSignalHandlers: false,
		});
		activeRuntimes.push(rtA, rtB);

		const [selfA, selfB] = await Promise.all([
			rtA.start({ cwd: wsA, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "sa" } } as any, { origin: "tool" }),
			rtB.start({ cwd: wsB, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "sb" } } as any, { origin: "cli" }),
		]);
		assert.ok(selfA && selfB && selfA.endpoint === "ws-hub://sa" && selfB.endpoint === "ws-hub://sb");
		assert.deepEqual((await new ComsRegistry(comsDirA).fetchLiveRows({ wsHubUrl: hubA.wsPeerUrl })).map((r) => r.comsSessionId), ["sa"]);
		assert.deepEqual((await new ComsRegistry(comsDirB).fetchLiveRows({ wsHubUrl: hubB.wsPeerUrl })).map((r) => r.comsSessionId), ["sb"]);
		assert.equal(existsSync(join(comsDirA, "projects")), false);
		assert.equal(existsSync(join(comsDirA, "sockets")), false);
		for (const k of ["__comsSelf", "__comsSelfOrigin", "__comsUserSend", "__coms_pidash_listener", "__coms_p2p_pidash_listener"]) {
			assert.equal(k in globalThis, false);
		}
	});

	it("fails closed with /pi-ws start and clears stale peer cache when pi-ws-server stops", async () => {
		const hub = await startTestComsHub();
		activeHubs.push(hub);

		const ws = createTempDir("coms-fail-closed-");
		const comsDir = join(ws, "coms");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const flags: Record<string, unknown> = { cname: "alpha", project: "demo" };
		const pi: any = {
			registerFlag() {},
			getFlag: (n: string) => flags[n],
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand: (n: string, c: any) => commands.set(n, c),
			registerShortcut() {},
			registerMessageRenderer() {},
			getActiveTools: () => [...tools.keys()],
			getAllTools: () => [...tools.values()],
			setActiveTools() {},
			on() {},
			sendMessage() {},
			appendEntry() {},
			events: { on: () => () => {}, emit() {} },
		};

		const reg = registerComs(pi, {
			comsDir,
			wsHubUrl: hub.wsPeerUrl,
			sessionId: "s-alpha",
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		activeRuntimes.push(reg.runtime);

		const notices: string[] = [];
		const ctx: any = {
			cwd: ws,
			model: { id: "m" },
			hasUI: false,
			ui: { notify: (msg: string) => notices.push(msg) },
			sessionManager: { getSessionId: () => "s-alpha" },
		};
		await reg.runtime.start(ctx, { origin: "tool", flags: { cname: "alpha", project: "demo" } });
		await hub.registerPeer({ sessionId: "s-beta", name: "beta", project: "demo", cwd: ws });

		// Populate cachedHubRows via wildcard query and verify running-with-0-peers does not throw.
		const allRes = await tools.get("coms_peers").execute("p-all", { project: "*" });
		assert.deepEqual(allRes.details.peers.map((p: any) => p.name).sort(), ["alpha", "beta"]);
		const emptyRes = await tools.get("coms_peers").execute("p-empty", { project: "empty-proj" });
		assert.equal(emptyRes.details.peers.length, 0);
		assert.match(emptyRes.content[0].text, /No peers in project "empty-proj"/);

		// Stop pi-ws-server and wait for the client connection to drop.
		await hub.stop();
		const deadline = Date.now() + 2_000;
		while (reg.runtime.getWsHubClient()?.isConnected() && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(reg.runtime.getWsHubClient()?.isConnected() ?? false, false);

		const expectedErr = /pi-ws-server is not running — run \/pi-ws start/;

		// coms_peers fails closed and clears stale cachedHubRows (verified via /coms non-TUI output).
		await assert.rejects(tools.get("coms_peers").execute("p-down", { project: "demo" }), expectedErr);
		await commands.get("coms").handler("", ctx);
		assert.doesNotMatch(notices[notices.length - 1] ?? "", /\bbeta\b/);

		// Peer messaging, queue, and task tools all fail closed instead of "no live agent matching".
		await assert.rejects(tools.get("coms_send").execute("s1", { target: "beta", prompt: "hi" }), expectedErr);
		await assert.rejects(tools.get("coms_broadcast").execute("b1", { targets: ["*"], prompt: "hi" }), expectedErr);
		await assert.rejects(tools.get("coms_queue_inspect").execute("q1", { target: "beta" }), expectedErr);
		await assert.rejects(tools.get("coms_queue_clear").execute("q2", { target: "beta", preview_id: "p" }), expectedErr);
		await assert.rejects(tools.get("coms_queue_delete").execute("q3", { target: "beta", msg_id: "m", preview_id: "p" }), expectedErr);
		await assert.rejects(tools.get("coms_queue_edit").execute("q4", { target: "beta", msg_id: "m", new_content: "x" }), expectedErr);
		await assert.rejects(tools.get("coms_queue_prioritize").execute("q5", { target: "beta", msg_id: "m" }), expectedErr);
		await assert.rejects(tools.get("coms_tasks_create").execute("t1", { target: "beta", tasks: [{ subject: "s", description: "d" }] }), expectedErr);
		await assert.rejects(tools.get("coms_task_list").execute("t2", { target: "beta" }), expectedErr);
		await assert.rejects(tools.get("coms_task_get").execute("t3", { target: "beta", task_id: "1" }), expectedErr);
		await assert.rejects(tools.get("coms_task_update").execute("t4", { target: "beta", task_id: "1", subject: "s" }), expectedErr);
		await assert.rejects(tools.get("coms_task_delete").execute("t5", { target: "beta", task_id: "1" }), expectedErr);
	});
});
