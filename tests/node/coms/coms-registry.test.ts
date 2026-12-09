/**
 * Unit and boundary tests for ComsRegistry and isolated ComsPeerRuntime instances (#1356).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
	ComsRegistry,
	isRegistryRowAlive,
	parseRegistryWorkload,
	probeAlive,
	type RegistryEntry,
} from "../../../extensions/coms/coms-registry.js";
import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const cleanupDirs: string[] = [];
const activeServers: net.Server[] = [];
const activeRuntimes: ComsPeerRuntime[] = [];
const comsEnvRestorers: Array<() => void> = [];

function createTempDir(prefix: string): string {
	const dir = makeTempDir(prefix);
	cleanupDirs.push(dir);
	return dir;
}

async function listenSocket(socketPath: string): Promise<net.Server> {
	const srv = net.createServer((sock) => sock.destroy());
	await new Promise<void>((resolve) => srv.listen(socketPath, resolve));
	activeServers.push(srv);
	return srv;
}

function makeEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
	return {
		coms_session_id: "sess-1", name: "alpha", purpose: "test", model: "m", color: "#72F1B8",
		pid: process.pid, endpoint: "/tmp/nonexistent.sock", cwd: "/tmp",
		started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), explicit: false, version: 1,
		...overrides,
	};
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
	for (const srv of activeServers.splice(0)) await new Promise<void>((r) => srv.close(() => r())).catch(() => {});
	for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
	clearSettingsCache();
	for (const dir of cleanupDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe("ComsRegistry & runtime isolation (#1356)", () => {
	it("writes atomically, isolates instances, and rejects traversal session IDs", () => {
		const dirA = createTempDir("coms-reg-a-"), dirB = createTempDir("coms-reg-b-");
		const regA = new ComsRegistry(dirA), regB = new ComsRegistry(dirB);
		regA.ensureProjectDirs("proj"); regB.ensureProjectDirs("proj");

		const filePath = regA.writeEntryAtomic(makeEntry({ coms_session_id: "s-a", name: "peer-a" }), "proj");
		assert.equal(existsSync(filePath), true);
		assert.equal(existsSync(`${filePath}.tmp`), false);
		regB.writeEntryAtomic(makeEntry({ coms_session_id: "s-b", name: "peer-b" }), "proj");
		assert.deepEqual(regA.readEntries("proj").map((e) => e.name), ["peer-a"]);
		assert.deepEqual(regB.readEntries("proj").map((e) => e.name), ["peer-b"]);

		for (const bad of ["../escape", "a/b", "a\\b"]) {
			assert.throws(() => regA.registryFilePath("proj", bad), /Invalid session_id/);
		}
	});

	it("validates workloads and filters stale heartbeats, missing sockets, and dead PIDs in readLiveRows", () => {
		const dirA = createTempDir("coms-reg-live-");
		const regA = new ComsRegistry(dirA);
		regA.ensureProjectDirs("proj");

		assert.equal(parseRegistryWorkload({ agents: 1, tasks: -1, crons: 0 }), null);
		assert.deepEqual(parseRegistryWorkload({ agents: 2, tasks: 3, crons: 1 }), { agents: 2, tasks: 3, crons: 1 });

		const liveSock = regA.makeEndpoint("live-sid"), staleSock = regA.makeEndpoint("stale-sid"), deadPidSock = regA.makeEndpoint("dead-pid");
		writeFileSync(liveSock, ""); writeFileSync(staleSock, ""); writeFileSync(deadPidSock, "");
		const now = Date.now();
		regA.writeEntryAtomic(makeEntry({ coms_session_id: "live-sid", name: "live", endpoint: liveSock, heartbeat_at: new Date(now - 5_000).toISOString(), workload: { agents: 1, tasks: 2, crons: 0 } }), "proj");
		regA.writeEntryAtomic(makeEntry({ coms_session_id: "stale-sid", name: "stale", endpoint: staleSock, heartbeat_at: new Date(now - 300_000).toISOString() }), "proj");
		regA.writeEntryAtomic(makeEntry({ coms_session_id: "nosock-sid", name: "nosock", endpoint: regA.makeEndpoint("missing"), heartbeat_at: new Date(now - 1_000).toISOString() }), "proj");
		regA.writeEntryAtomic(makeEntry({ coms_session_id: "dead-pid", name: "deadpid", pid: 2_000_000_000, endpoint: deadPidSock, heartbeat_at: new Date(now - 1_000).toISOString() }), "proj");
		assert.deepEqual(regA.readLiveRows(now).map((r) => r.name), ["live"]);

		assert.equal(isRegistryRowAlive({
			project: "p", name: "boot", pid: process.pid, cwd: dirA, purpose: "", endpoint: liveSock,
			busy: false, queueDepth: 0, contextUsedPct: null, startedAt: new Date(now - 2_000).toISOString(), heartbeatAt: null,
		}, now), true);
	});

	it("probes live sockets, prunes dead entries without deleting sockets, and runs pruneStaleStartup per instance", async () => {
		const workspace = createTempDir("coms-reg-prune-");
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir, coms_entry_grace_period_ms: 0, coms_probe_timeout_ms: 150 }));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		clearSettingsCache();

		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-p");
		const liveSock = reg.makeEndpoint("live-probe"), deadSock = reg.makeEndpoint("dead-probe");
		await listenSocket(liveSock);
		writeFileSync(deadSock, "");
		assert.equal(await probeAlive(liveSock, 200), true);
		assert.equal(await probeAlive(join(comsDir, "missing.sock"), 200), false);

		const oldIso = new Date(Date.now() - 60_000).toISOString();
		reg.writeEntryAtomic(makeEntry({ coms_session_id: "live-probe", name: "alive", endpoint: liveSock, started_at: oldIso, heartbeat_at: oldIso }), "proj-p");
		reg.writeEntryAtomic(makeEntry({ coms_session_id: "dead-probe", name: "dead", endpoint: deadSock, started_at: oldIso, heartbeat_at: oldIso }), "proj-p");

		const survivors = await reg.pruneDeadEntries("proj-p", workspace);
		assert.deepEqual(survivors.map((e) => e.name), ["alive"]);
		assert.equal(existsSync(deadSock), true, "pruneDeadEntries keeps socket files");

		// Independent pruneStaleStartup across separate roots
		const regB = new ComsRegistry(createTempDir("coms-startup-b-"));
		regB.ensureProjectDirs("proj-p");
		const orphanB = join(regB.socketsDir(), "orphan-b.sock");
		writeFileSync(orphanB, "");
		await reg.pruneStaleStartup();
		assert.equal(existsSync(orphanB), true);
		await regB.pruneStaleStartup();
		assert.equal(existsSync(orphanB), false);
	});

	it("runs concurrent runtimes in separate comsDir roots cleanly without globalThis.__coms* side channels", async () => {
		const wsA = createTempDir("coms-rt-a-"), wsB = createTempDir("coms-rt-b-");
		const comsDirA = join(wsA, "coms"), comsDirB = join(wsB, "coms");
		const rtA = createComsPeerRuntime(makeFakePi({ cname: "same", project: "same" }) as any, { deferred: true, comsDir: comsDirA, sessionId: "sa", allowSubagentChild: true, registerSignalHandlers: false });
		const rtB = createComsPeerRuntime(makeFakePi({ cname: "same", project: "same" }) as any, { deferred: true, comsDir: comsDirB, sessionId: "sb", allowSubagentChild: true, registerSignalHandlers: false });
		activeRuntimes.push(rtA, rtB);

		const [selfA, selfB] = await Promise.all([
			rtA.start({ cwd: wsA, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "sa" } } as any, { origin: "tool" }),
			rtB.start({ cwd: wsB, model: { id: "m" }, hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "sb" } } as any, { origin: "cli" }),
		]);
		assert.ok(selfA && selfB && selfA.endpoint !== selfB.endpoint);
		assert.equal(new ComsRegistry(comsDirA).readEntries("same").length, 1);
		assert.equal(new ComsRegistry(comsDirB).readEntries("same").length, 1);
		for (const k of ["__comsSelf", "__comsSelfOrigin", "__comsUserSend", "__coms_pidash_listener", "__coms_p2p_pidash_listener"]) {
			assert.equal(k in globalThis, false);
		}
	});
});
