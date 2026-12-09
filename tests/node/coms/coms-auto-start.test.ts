/**
 * Unit and real-entrypoint subprocess tests for `coms_auto_start` (#1503).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describePeerOrigin } from "../../../extensions/coms/coms-peers.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import {
	deriveAutoStartBaseName,
	registerComs,
	resolveAutoStartName,
	type RegisteredComs,
} from "../../../extensions/coms/coms-wrapper.js";
import { clearSettingsCache, getSetting } from "../../../extensions/orchestrator/project-settings.js";
import { acquireTokenFileLock } from "../../../extensions/shared/file-lock.js";
import { isComsActive, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { isolatedChildEnv, withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

useSupportedPiVersion();

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const cleanupFns: Array<() => Promise<void> | void> = [];
const savedEnv: Record<string, string | undefined> = {};

function setTestEnv(key: string, value: string | undefined): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function resetAmbientComsEnv(): void {
	setTestEnv("PI_SUBAGENT_CHILD", undefined);
	setTestEnv("PI_COMS_SUPERVISED_PEER", undefined);
	setTestEnv("PI_COMS_AUTO_START", undefined);
}

function expectedCwdProject(cwd: string): string {
	return cwd.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
}

afterEach(async () => {
	while (cleanupFns.length > 0) {
		try { await cleanupFns.pop()!(); } catch { /* ignore */ }
	}
	for (const [key, val] of Object.entries(savedEnv)) {
		if (val === undefined) delete process.env[key];
		else process.env[key] = val;
		delete savedEnv[key];
	}
	clearSettingsCache();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

function makeNamedWorkspace(dirName: string, extraSettings: Record<string, unknown> = {}) {
	const root = makeTempDir("ca-");
	cleanupFns.push(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, dirName);
	const comsDir = join(root, "coms");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir, ...extraSettings }));
	cleanupFns.push(withIsolatedComsEnv(comsDir));
	clearSettingsCache();
	return { workspace, comsDir };
}

function createFakePi(flags: Record<string, unknown> = {}) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const customEntries: any[] = [];
	const messages: any[] = [];
	const flagStore = new Map<string, unknown>(Object.entries(flags));
	let activeTools: string[] = ["read", "bash"];
	const pi: any = {
		registerFlag(name: string, opts?: { default?: unknown }) {
			if (!flagStore.has(name) && opts && "default" in opts) flagStore.set(name, opts.default);
		},
		getFlag: (name: string) => flagStore.get(name),
		registerTool(tool: any) {
			tools.set(tool.name, tool);
			if (tool.defaultActive !== false && !activeTools.includes(tool.name)) activeTools.push(tool.name);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => { activeTools = [...next]; },
		on: (event: string, handler: Function) => handlers.set(event, handler),
		appendEntry: (customType: string, data: any) => customEntries.push({ type: "custom", customType, data }),
		sendMessage: (msg: any) => messages.push(msg),
		events: { emit() {}, on: () => () => {} },
	};
	return { pi, tools, handlers, customEntries, messages, getActiveTools: () => [...activeTools] };
}

function makeSessionCtx(cwd: string, sessionId: string, opts: { mode?: string; hasUI?: boolean; entries?: any[] } = {}) {
	return {
		cwd,
		mode: opts.mode ?? "tui",
		hasUI: opts.hasUI ?? true,
		model: { id: "test-model" },
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: { getSessionId: () => sessionId, getEntries: () => opts.entries ?? [], getBranch: () => [] },
	};
}

function registerIsolatedComs(pi: any, comsDir: string, sessionId?: string, extra: Record<string, unknown> = {}): RegisteredComs {
	const reg = registerComs(pi, { comsDir, ...(sessionId ? { sessionId } : {}), registerSignalHandlers: false, ...extra });
	cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));
	return reg;
}

async function startDummyListeningSocket(socketPath: string): Promise<net.Server> {
	return new Promise((res, rej) => {
		const srv = net.createServer((s) => s.end());
		srv.once("error", rej);
		srv.listen(socketPath, () => {
			srv.removeListener("error", rej);
			cleanupFns.push(() => new Promise<void>((r) => { try { srv.close(() => r()); } catch { r(); } }));
			res(srv);
		});
	});
}

describe("coms_auto_start naming, capacity, and stale pruning (#1503)", { concurrency: false }, () => {
	it("sanitizes basenames, describes auto origin, resolves name collisions/exhaustion, and prunes stale entries", async () => {
		assert.equal(deriveAutoStartBaseName("/home/user/git/pi-config"), "pi-config");
		assert.equal(deriveAutoStartBaseName("/tmp/my repo (v2)"), "my-repo-v2");
		assert.equal(deriveAutoStartBaseName("/tmp/.hidden-repo"), "hidden-repo");
		assert.equal(deriveAutoStartBaseName("/tmp/..."), "session");
		assert.deepEqual(
			describePeerOrigin({ project: "p", name: "n", pid: 1, cwd: "/tmp", purpose: "", model: "m", endpoint: "/tmp/s", busy: false, queueDepth: 0, contextUsedPct: null, startedAt: null, heartbeatAt: null, origin: "auto", createdBy: null, piSessionId: null, workload: null }),
			{ by: "auto", via: "coms_auto_start" },
		);

		const { workspace, comsDir } = makeNamedWorkspace("crowded-repo");
		const project = expectedCwdProject(workspace);
		const registry = new ComsRegistry(comsDir);
		registry.ensureProjectDirs(project);
		const liveSock = join(comsDir, "sockets", "live.sock");
		await startDummyListeningSocket(liveSock);

		for (let i = 1; i <= 51; i++) {
			registry.writeEntryAtomic(
				{ coms_session_id: `live-${i}`, name: i === 1 ? "crowded-repo" : `crowded-repo-${i}`, purpose: "", model: "t", color: "#72F1B8", pid: process.pid, endpoint: liveSock, cwd: workspace, started_at: new Date().toISOString(), explicit: false, version: 1 },
				project,
			);
		}
		assert.equal(await resolveAutoStartName(registry, project, "crowded-repo"), "crowded-repo-52");
		assert.equal(await resolveAutoStartName(registry, project, "crowded-repo", undefined, undefined, 3), null);

		// pruneStaleStartup keeps entry with live main socket (no .ping) and unlinks entry with dead socket
		const deadSock = join(comsDir, "sockets", "dead.sock");
		writeFileSync(deadSock, "");
		const liveFile = join(registry.projectsDir(), project, "agents", "live-1.json");
		const deadFile = registry.writeEntryAtomic(
			{ coms_session_id: "dead-1", name: "dead-peer", purpose: "", model: "t", color: "#72F1B8", pid: process.pid, endpoint: deadSock, cwd: workspace, started_at: new Date().toISOString(), explicit: false, version: 1 },
			project,
		);
		await registry.pruneStaleStartup();
		assert.equal(existsSync(liveFile), true);
		assert.equal(existsSync(deadFile), false);
	});
});

describe("coms_auto_start interactive lifecycle (#1503)", { concurrency: false }, () => {
	it("auto-starts with cwd-derived project, handles --cname, simultaneous collisions, stale reclaim, and double-dot reload queue", async () => {
		resetAmbientComsEnv();
		const { workspace, comsDir } = makeNamedWorkspace("foo..bar");
		const project = expectedCwdProject(workspace);

		// Seed a stale entry with dead PID to verify reclamation
		const regObj = new ComsRegistry(comsDir);
		regObj.ensureProjectDirs(project);
		regObj.writeEntryAtomic(
			{ coms_session_id: "dead-s", name: "foo..bar", purpose: "", model: "t", color: "#72F1B8", pid: 999999, endpoint: join(comsDir, "sockets", "dead-s.sock"), cwd: workspace, started_at: new Date().toISOString(), explicit: false, version: 1 },
			project,
		);

		const w1 = createFakePi();
		const w2 = createFakePi();
		const reg1 = registerIsolatedComs(w1.pi, comsDir, "sess-dot-1");
		const reg2 = registerIsolatedComs(w2.pi, comsDir, "sess-dot-2");
		const ctx1 = makeSessionCtx(workspace, "sess-dot-1", { entries: w1.customEntries });
		const ctx2 = makeSessionCtx(workspace, "sess-dot-2", { entries: w2.customEntries });

		assert.equal(w1.pi.getFlag("project"), "default");
		await Promise.all([
			w1.handlers.get("session_start")!({ reason: "startup" }, ctx1),
			w2.handlers.get("session_start")!({ reason: "startup" }, ctx2),
		]);
		assert.deepEqual([reg1.runtime.getSelf()?.name, reg2.runtime.getSelf()?.name].sort(), ["foo..bar", "foo..bar-2"]);
		assert.equal(reg1.runtime.getSelf()?.project, project);
		assert.equal(reg1.runtime.getSelf()?.origin, "auto");
		assert.equal(isComsActive("sess-dot-1"), true);
		assert.equal(w1.getActiveTools().includes("coms_send"), true);

		// Explicit --cname without --project keeps cwd-derived project
		const named = createFakePi({ cname: "custom-tui" });
		const regNamed = registerIsolatedComs(named.pi, comsDir, "sess-named");
		await named.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(workspace, "sess-named", { entries: named.customEntries }));
		assert.equal(regNamed.runtime.getSelf()?.name, "custom-tui");
		assert.equal(regNamed.runtime.getSelf()?.project, project);

		// Reload preserves queued inbound for double-dot repo name
		const receiver = reg1.runtime.getSelf()?.name === "foo..bar" ? { w: w1, ctx: ctx1, sid: "sess-dot-1" } : { w: w2, ctx: ctx2, sid: "sess-dot-2" };
		const sender = receiver.w === w1 ? w2 : w1;
		const sent = await sender.tools.get("coms_send").execute("send-dd", { target: "foo..bar", prompt: "survive dotdot" });
		const msgId = sent.details.msg_id as string;
		const dl = Date.now() + 4_000;
		while (!receiver.w.messages.some((m) => m?.details?.msg_id === msgId) && Date.now() < dl) await new Promise((r) => setTimeout(r, 10));
		await receiver.w.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, receiver.ctx);

		const wReloaded = createFakePi();
		registerIsolatedComs(wReloaded.pi, comsDir, receiver.sid);
		await wReloaded.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, makeSessionCtx(workspace, receiver.sid, { entries: receiver.w.customEntries }));
		const dl2 = Date.now() + 4_000;
		while (!wReloaded.messages.some((m) => m?.details?.msg_id === msgId) && Date.now() < dl2) await new Promise((r) => setTimeout(r, 10));
		assert.ok(wReloaded.messages.some((m) => m?.details?.msg_id === msgId));
	});

	it("handles /new clean reclaim & shutdown race, /resume, /fork, and respects coms_stop across transitions", async () => {
		resetAmbientComsEnv();
		const { workspace, comsDir } = makeNamedWorkspace("race-new-repo");
		const fake = createFakePi();
		const reg = registerIsolatedComs(fake.pi, comsDir);

		(globalThis as any).__piConfigSessionId = "sess-1";
		const ctx1 = makeSessionCtx(workspace, "sess-1", { entries: fake.customEntries });
		await fake.handlers.get("session_start")!({ reason: "startup" }, ctx1);
		assert.equal(reg.runtime.getSelf()?.name, "race-new-repo");

		// Overlapping shutdown + /new start awaits teardown without colliding to -2
		const shutdownP = fake.handlers.get("session_shutdown")!({ reason: "new" }, ctx1);
		(globalThis as any).__piConfigSessionId = "sess-2";
		const ctx2 = makeSessionCtx(workspace, "sess-2", { entries: [] });
		await Promise.all([shutdownP, fake.handlers.get("session_start")!({ reason: "new" }, ctx2)]);
		assert.equal(reg.runtime.getSelf()?.name, "race-new-repo");
		assert.equal(reg.runtime.getSelf()?.sessionId, "sess-2");

		// Explicit coms_stop persists across /reload, /resume, and /fork
		await fake.tools.get("coms_stop").execute("stop-1", {}, undefined, undefined, ctx2);
		assert.equal(reg.runtime.isActive(), false);
		for (const reason of ["reload", "resume", "fork"] as const) {
			await fake.handlers.get("session_shutdown")!({ reason }, ctx2);
			const next = createFakePi();
			const nextReg = registerIsolatedComs(next.pi, comsDir, `sess-after-${reason}`);
			await next.handlers.get("session_start")!({ reason }, makeSessionCtx(workspace, `sess-after-${reason}`, { entries: fake.customEntries }));
			assert.equal(nextReg.runtime.isActive(), false, `must stay stopped on /${reason}`);
		}

		// Clean /resume and /fork without prior stop auto-start normally
		for (const reason of ["resume", "fork"] as const) {
			const ws = makeNamedWorkspace(`${reason}-clean`);
			const f = createFakePi();
			const r = registerIsolatedComs(f.pi, ws.comsDir, `s-${reason}`);
			await f.handlers.get("session_start")!({ reason }, makeSessionCtx(ws.workspace, `s-${reason}`, { entries: f.customEntries }));
			assert.equal(r.runtime.isActive(), true);
			assert.equal(r.runtime.getSelf()?.name, `${reason}-clean`);
		}
	});

	it("skips auto-start when disabled by settings, env, child/supervised flags, non-TUI modes, or lock contention", async () => {
		resetAmbientComsEnv();
		// Settings disabled + reload stops active auto-started COMS
		const wsDis = makeNamedWorkspace("disabled-repo");
		const w1 = createFakePi();
		const reg1 = registerIsolatedComs(w1.pi, wsDis.comsDir, "s-dis");
		const ctx1 = makeSessionCtx(wsDis.workspace, "s-dis", { entries: w1.customEntries });
		await w1.handlers.get("session_start")!({ reason: "startup" }, ctx1);
		assert.equal(reg1.runtime.isActive(), true);
		await w1.handlers.get("session_shutdown")!({ reason: "reload" }, ctx1);
		writeFileSync(join(wsDis.workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: wsDis.comsDir, coms_auto_start: false }));
		clearSettingsCache();
		const w2 = createFakePi();
		const reg2 = registerIsolatedComs(w2.pi, wsDis.comsDir, "s-dis");
		await w2.handlers.get("session_start")!({ reason: "reload" }, makeSessionCtx(wsDis.workspace, "s-dis", { entries: w1.customEntries }));
		assert.equal(reg2.runtime.isActive(), false);

		// Env / mode skip matrix
		const skipCases: Array<{ label: string; env?: Record<string, string>; mode?: string; hasUI?: boolean; allowSubagentChild?: boolean }> = [
			{ label: "PI_COMS_AUTO_START=0", env: { PI_COMS_AUTO_START: "0" } },
			{ label: "PI_SUBAGENT_CHILD=1", env: { PI_SUBAGENT_CHILD: "1" }, allowSubagentChild: true },
			{ label: "PI_COMS_SUPERVISED_PEER=1", env: { PI_COMS_SUPERVISED_PEER: "1" } },
			{ label: "rpc mode", mode: "rpc", hasUI: true },
			{ label: "print mode", mode: "print", hasUI: false },
			{ label: "json mode", mode: "json", hasUI: false },
		];
		for (const c of skipCases) {
			resetAmbientComsEnv();
			if (c.env) for (const [k, v] of Object.entries(c.env)) setTestEnv(k, v);
			clearSettingsCache();
			const { workspace, comsDir } = makeNamedWorkspace(`skip-${c.label.replace(/[^a-z0-9]/gi, "-")}`);
			if (c.label === "PI_COMS_AUTO_START=0") assert.equal(getSetting(workspace, "coms_auto_start"), false);
			const f = createFakePi();
			const r = registerIsolatedComs(f.pi, comsDir, `s-${c.label}`, c.allowSubagentChild ? { allowSubagentChild: true } : {});
			await f.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(workspace, `s-${c.label}`, { mode: c.mode, hasUI: c.hasUI, entries: f.customEntries }));
			assert.equal(r.runtime.isActive(), false, `expected skip for ${c.label}`);
		}

		// Lock contention skips cleanly without racing
		resetAmbientComsEnv();
		const { workspace, comsDir } = makeNamedWorkspace("locked-repo");
		const proj = expectedCwdProject(workspace);
		const regObj = new ComsRegistry(comsDir);
		regObj.ensureProjectDirs(proj);
		const release = acquireTokenFileLock(join(regObj.projectsDir(), proj, ".autostart.lock"), { attempts: 1, uniqueClaim: true });
		assert.ok(release);
		cleanupFns.push(() => release());
		const fl = createFakePi();
		const rl = registerIsolatedComs(fl.pi, comsDir, "s-lock", { autoStartLockTimeoutMs: 60 });
		const keepAlive = setInterval(() => {}, 1000);
		try {
			await fl.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(workspace, "s-lock", { entries: fl.customEntries }));
		} finally {
			clearInterval(keepAlive);
		}
		assert.equal(rl.runtime.isActive(), false);
	});

	it("preserves cli origin on --coms, discovers cross-repo peers, and works via real entrypoint subprocess", async () => {
		resetAmbientComsEnv();
		const root = makeTempDir("coms-cross-");
		cleanupFns.push(() => rmSync(root, { recursive: true, force: true }));
		const comsDir = join(root, "coms");
		const repoA = join(root, "pi-config");
		const repoB = join(root, "rootcoz");
		for (const r of [repoA, repoB]) {
			mkdirSync(join(r, ".pi"), { recursive: true });
			writeFileSync(join(r, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		}
		cleanupFns.push(withIsolatedComsEnv(comsDir));
		clearSettingsCache();

		const a = createFakePi({ coms: true, cname: "explicit-cli" });
		const b = createFakePi();
		const regA = registerIsolatedComs(a.pi, comsDir, "s-a");
		const regB = registerIsolatedComs(b.pi, comsDir, "s-b");
		await a.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(repoA, "s-a", { entries: a.customEntries }));
		await b.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(repoB, "s-b", { entries: b.customEntries }));
		assert.equal(regA.runtime.getSelf()?.origin, "cli");
		assert.equal(regB.runtime.getSelf()?.origin, "auto");

		const allPeers = await a.tools.get("coms_peers").execute("call-peers", { project: "*" });
		const text = String(allPeers.content?.[0]?.text ?? "");
		assert.match(text, /\bexplicit-cli\b/);
		assert.match(text, /\brootcoz\b/);

		// Real-entrypoint subprocess verification (default ON vs PI_COMS_AUTO_START=0)
		const comsIndexUrl = pathToFileURL(join(REPO_ROOT, "extensions", "coms", "index.ts")).href;
		const piVersionUrl = pathToFileURL(join(REPO_ROOT, "extensions", "shared", "pi-version.ts")).href;
		const regUrl = pathToFileURL(join(REPO_ROOT, "extensions", "coms", "coms-registry.ts")).href;
		const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");

		for (const [envVal, expectedCount] of [[undefined, 1], ["0", 0]] as const) {
			const ws = makeNamedWorkspace(envVal ? "subproc-off" : "subproc-on");
			const script = `
				import { MIN_PI_VERSION, setPiVersionResolverForTests } from ${JSON.stringify(piVersionUrl)};
				setPiVersionResolverForTests(() => MIN_PI_VERSION);
				import comsExt from ${JSON.stringify(comsIndexUrl)};
				import { ComsRegistry } from ${JSON.stringify(regUrl)};
				const handlers = new Map(), flags = new Map();
				const pi = {
					registerFlag(n, o) { if (!flags.has(n) && o && "default" in o) flags.set(n, o.default); },
					getFlag: (n) => flags.get(n),
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
					on: (e, h) => handlers.set(e, h), appendEntry() {}, sendMessage() {}, events: { emit() {}, on: () => () => {} },
				};
				comsExt(pi);
				const ctx = { cwd: ${JSON.stringify(ws.workspace)}, mode: "tui", hasUI: true, model: { id: "m" },
					ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
					sessionManager: { getSessionId: () => "probe-sess", getEntries: () => [], getBranch: () => [] } };
				await handlers.get("session_start")({ reason: "startup" }, ctx);
				const rows = new ComsRegistry(${JSON.stringify(ws.comsDir)}).readRows();
				await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
				process.stdout.write(JSON.stringify({ count: rows.length, names: rows.map((r) => r.name) }));
			`;
			const { stdout } = await execFileAsync(tsxBin, ["--input-type=module", "-e", script], {
				cwd: ws.workspace,
				env: isolatedChildEnv(makeTempDir("ca-probe-"), { PI_COMS_DIR: ws.comsDir, PI_SUBAGENT_CHILD: undefined, PI_COMS_SUPERVISED_PEER: undefined, PI_COMS_AUTO_START: envVal, __PI_CONFIG_SESSION_ID: undefined }),
				timeout: 20_000,
			});
			const parsed = JSON.parse(stdout.trim());
			assert.equal(parsed.count, expectedCount);
			if (expectedCount === 1) assert.deepEqual(parsed.names, ["subproc-on"]);
		}
	});
});
