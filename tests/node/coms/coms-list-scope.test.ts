/**
 * Unit tests for #1748: coms_list project/include_explicit scoping, liveness filtering,
 * symlink/FIFO/size-cap containment, nested/padded/agents namespaces, terminal sanitization,
 * session_id rendering, reload label refresh, welcome banner wording, aligned schemas,
 * and structured logging.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it, type TestContext } from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry, MAX_REGISTRY_ENTRY_BYTES, isRegistryEntryAlive, isVerifiedComsContainer, probeSocketDefinitivelyDead, readBoundedRegularJsonFile, type RegistryEntry } from "../../../extensions/coms/coms-registry.js";
import { registerComs as registerComsWrapper } from "../../../extensions/coms/coms-wrapper.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const plainTheme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

function makeEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
	const now = new Date().toISOString();
	return {
		coms_session_id: "sid-entry",
		name: "entry-peer",
		purpose: "helper",
		model: "test-model",
		color: "#72F1B8",
		pid: process.pid,
		endpoint: "/tmp/placeholder.sock",
		cwd: "/tmp",
		started_at: now,
		heartbeat_at: now,
		explicit: false,
		version: 1,
		...overrides,
	};
}

/** Portable endpoint fixture: creates a placeholder socket file on POSIX, returns a named pipe string on Windows. */
function makePortableEndpoint(reg: ComsRegistry, id: string): string {
	const endpoint = reg.makeEndpoint(id);
	if (process.platform !== "win32") {
		mkdirSync(dirname(endpoint), { recursive: true });
		writeFileSync(endpoint, "");
	}
	return endpoint;
}

/** Create a symlink, skipping only on Windows when symlink creation lacks OS privileges. */
function trySymlinkOrSkip(t: TestContext, target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "ENOTSUP")) {
			t.skip(`symlink creation unavailable on Windows (${code})`);
			return false;
		}
		throw err;
	}
}

describe("coms_list scoping, containment, liveness, and schema contract (#1748)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];
	const shortSocketDirs: string[] = [];

	afterEach(async () => {
		while (activePeers.length > 0) {
			try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ }
		}
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		for (const dir of shortSocketDirs.splice(0)) {
			try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
	});

	/** Short POSIX dir guaranteed to keep `<dir>/sockets/a.sock.ping` under macOS's 103-byte sun_path limit. */
	function makeShortSocketRoot(): string {
		const candidate = makeTempDir("s");
		if (Buffer.byteLength(join(candidate, "sockets", "a.sock.ping"), "utf-8") <= 96) {
			return candidate;
		}
		const fallback = mkdtempSync(join("/tmp", "pc-"));
		shortSocketDirs.push(fallback);
		return fallback;
	}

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
		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, {
			deferred: true,
			comsDir: opts.comsDir,
			sessionId: opts.sessionId,
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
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

		const res = await caller.tools.get("coms_list").execute("c-def", {});
		assert.equal(res.details.project, "proj-a");
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["same-worker"]);
		assert.equal(res.details.agents[0].project, "proj-a");
		assert.equal(res.details.agents[0].cwd, repoA);
		assert.equal(res.details.agents[0].session_id, same.self.sessionId);
		assert.doesNotMatch(res.content[0].text, /\[proj-a\]/);
	});

	it("excludes self from default coms_list results", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-def-self-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-self", {});
		assert.equal(res.details.agents.length, 0);
	});

	it("excludes peers from other projects by default", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-def-other-");
		await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-other", {});
		assert.equal(res.details.agents.length, 0);
	});

	it("scans all projects with wildcard project='*'", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-star-");
		await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir });
		await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const comsList = caller.tools.get("coms_list");
		const res = await comsList.execute("c-all", { project: "*" });
		assert.equal(res.details.project, "*");
		assert.deepEqual(
			res.details.agents.map((a: any) => ({ name: a.name, project: a.project, cwd: a.cwd })),
			[
				{ name: "same-worker", project: "proj-a", cwd: repoA },
				{ name: "other-worker", project: "proj-b", cwd: repoB },
			],
		);
		assert.match(res.content[0].text, /same-worker \[proj-a\]/);
		assert.match(res.content[0].text, /other-worker \[proj-b\]/);
		const rendered = comsList.renderResult(res, { expanded: true }, plainTheme).render(160).join("\n");
		assert.match(rendered, /\[proj-a\]/);
		assert.match(rendered, /\[proj-b\]/);
	});

	it("filters to a specific cross-project namespace", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-spec-");
		await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir });
		const other = await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-proj-b", { project: "proj-b" });
		assert.equal(res.details.project, "proj-b");
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["other-worker"]);
		assert.equal(res.details.agents[0].project, "proj-b");
		assert.equal(res.details.agents[0].cwd, repoB);
		assert.equal(res.details.agents[0].session_id, other.self.sessionId);
		assert.match(res.content[0].text, /other-worker \[proj-b\]/);
	});

	it("reveals explicit peers only when include_explicit is true", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-exp-");
		const sameExp = await bootPeer({ name: "same-explicit", sessionId: "sid-same-exp", project: "proj-a", cwd: repoA, comsDir, explicit: true });
		const otherExp = await bootPeer({ name: "other-explicit", sessionId: "sid-other-exp", project: "proj-b", cwd: repoB, comsDir, explicit: true });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const comsList = caller.tools.get("coms_list");
		assert.equal((await comsList.execute("c1", { project: "*" })).details.agents.length, 0);

		const sameRes = await comsList.execute("c2", { include_explicit: true });
		assert.deepEqual(sameRes.details.agents.map((a: any) => a.session_id), [sameExp.self.sessionId]);

		const allRes = await comsList.execute("c3", { project: "*", include_explicit: true });
		assert.deepEqual(
			allRes.details.agents.map((a: any) => a.session_id),
			[sameExp.self.sessionId, otherExp.self.sessionId],
		);
	});

	it("excludes entries with empty endpoint", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-empty-ep-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		new ComsRegistry(comsDir).writeEntryAtomic(makeEntry({ coms_session_id: "sid-empty-ep", name: "empty-ep", endpoint: "", cwd: repoB }), "proj-b");

		const res = await caller.tools.get("coms_list").execute("c-empty-ep", { project: "proj-b" });
		assert.equal(res.details.agents.length, 0);
	});

	it("excludes entries with missing Unix socket", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix socket existence check is POSIX-only");
			return;
		}
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-nosock-");
		const liveOther = await bootPeer({ name: "live-other", sessionId: "sid-live-other", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		unlinkSync(liveOther.self.endpoint);
		const res = await caller.tools.get("coms_list").execute("c-nosock", { project: "proj-b" });
		assert.equal(res.details.agents.length, 0);
	});

	it("excludes entries whose PID is dead on host", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-dead-pid-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-dead-pid");
		reg.writeEntryAtomic(makeEntry({ coms_session_id: "sid-dead-pid", name: "dead-pid", pid: 2_000_000_000, endpoint, cwd: repoB }), "proj-b");

		const res = await caller.tools.get("coms_list").execute("c-dead-pid", { project: "proj-b" });
		assert.equal(res.details.agents.length, 0);
	});

	it("excludes entries with stale heartbeat", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-stale-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-stale");
		const staleIso = new Date(Date.now() - 300_000).toISOString();
		reg.writeEntryAtomic(makeEntry({ coms_session_id: "sid-stale", name: "stale-hb", started_at: staleIso, heartbeat_at: staleIso, endpoint, cwd: repoB }), "proj-b");

		const res = await caller.tools.get("coms_list").execute("c-stale", { project: "proj-b" });
		assert.equal(res.details.agents.length, 0);
	});

	it("keeps live host peers visible inside a verified container runtime", () => {
		const { comsDir, repoB } = setupWorkspace("coms-list-sandbox-");
		const reg = new ComsRegistry(comsDir);
		const hostEndpoint = makePortableEndpoint(reg, "sid-host-peer");
		const hostEntry = makeEntry({ coms_session_id: "sid-host-peer", name: "host-peer", pid: 2_000_000_000, endpoint: hostEndpoint, cwd: repoB });

		assert.equal(isVerifiedComsContainer("pi-peer-sandbox-test", true), true);
		assert.equal(isRegistryEntryAlive(hostEntry, Date.now(), process.platform, true), true);
	});

	it("still probes dead PIDs on native hosts with inherited container env vars", () => {
		const { comsDir, repoB } = setupWorkspace("coms-list-native-env-");
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-dead-native");
		const deadEntry = makeEntry({ coms_session_id: "sid-dead-native", name: "dead-native", pid: 2_000_000_000, endpoint, cwd: repoB });

		assert.equal(isVerifiedComsContainer("pi-peer-inherited", false), false);
		assert.equal(isRegistryEntryAlive(deadEntry, Date.now(), process.platform, false), false);
	});

	it("blocks symlinked registry JSON files", async (t) => {
		const { root, comsDir, repoA, repoB } = setupWorkspace("coms-list-sym-file-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-b");

		const endpoint = makePortableEndpoint(reg, "sid-escaped-file");
		const outsideJson = join(root, "outside.json");
		writeFileSync(outsideJson, JSON.stringify(makeEntry({ coms_session_id: "sid-escaped-file", name: "escaped-file", endpoint, cwd: repoB })));
		if (!trySymlinkOrSkip(t, outsideJson, join(reg.projectAgentsDir("proj-b"), "sid-escaped-file.json"))) return;

		const res = await caller.tools.get("coms_list").execute("c-sym-file", { project: "proj-b" });
		assert.equal(res.details.agents.length, 0);
	});

	it("blocks symlinked project directories", async (t) => {
		const { root, comsDir, repoA, repoB } = setupWorkspace("coms-list-sym-proj-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-escaped-proj");
		const outsideProj = join(root, "outside-proj");
		mkdirSync(join(outsideProj, "agents"), { recursive: true });
		writeFileSync(join(outsideProj, "agents", "sid-escaped-proj.json"), JSON.stringify(makeEntry({ coms_session_id: "sid-escaped-proj", name: "escaped-proj", endpoint, cwd: repoB })));
		if (!trySymlinkOrSkip(t, outsideProj, join(reg.projectsDir(), "symlink-proj"))) return;

		assert.equal((await caller.tools.get("coms_list").execute("c-sp-star", { project: "*" })).details.agents.length, 0);
		assert.equal((await caller.tools.get("coms_list").execute("c-sp-named", { project: "symlink-proj" })).details.agents.length, 0);
	});

	it("blocks symlinked agents directories", async (t) => {
		const { root, comsDir, repoA, repoB } = setupWorkspace("coms-list-sym-agents-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-escaped-agents");
		const outsideAgents = join(root, "outside-agents");
		mkdirSync(outsideAgents, { recursive: true });
		writeFileSync(join(outsideAgents, "sid-escaped-agents.json"), JSON.stringify(makeEntry({ coms_session_id: "sid-escaped-agents", name: "escaped-agents", endpoint, cwd: repoB })));
		mkdirSync(join(reg.projectsDir(), "proj-sym-agents"), { recursive: true });
		if (!trySymlinkOrSkip(t, outsideAgents, join(reg.projectsDir(), "proj-sym-agents", "agents"))) return;

		assert.equal((await caller.tools.get("coms_list").execute("c-sa-star", { project: "*" })).details.agents.length, 0);
		assert.equal((await caller.tools.get("coms_list").execute("c-sa-named", { project: "proj-sym-agents" })).details.agents.length, 0);
	});

	it("rejects path-traversal project lookups", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-trav-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-trav", { project: "../outside" });
		assert.equal(res.details.agents.length, 0);
	});

	it("supports a symlinked projects root directory", async (t) => {
		const { root, comsDir, repoA, repoB } = setupWorkspace("coms-list-linked-root-");
		const relocatedProjects = join(root, "relocated-projects");
		mkdirSync(relocatedProjects, { recursive: true });
		mkdirSync(comsDir, { recursive: true });
		if (!trySymlinkOrSkip(t, relocatedProjects, join(comsDir, "projects"))) return;

		await bootPeer({ name: "linked-peer", sessionId: "sid-linked", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-linked", { project: "*" });
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["linked-peer"]);
	});

	it("skips oversized registry JSON files", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-big-");
		await bootPeer({ name: "good-peer", sessionId: "sid-good", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const reg = new ComsRegistry(comsDir);
		const bigEndpoint = makePortableEndpoint(reg, "sid-big");
		writeFileSync(
			join(reg.projectAgentsDir("proj-b"), "sid-big.json"),
			JSON.stringify(makeEntry({ coms_session_id: "sid-big", name: "big-peer", purpose: "x".repeat(70_000), endpoint: bigEndpoint, cwd: repoB })),
		);

		const res = await caller.tools.get("coms_list").execute("c-big", { project: "proj-b" });
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["good-peer"]);
	});

	it("skips non-regular directory entries named *.json", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-dirjson-");
		await bootPeer({ name: "good-peer", sessionId: "sid-good", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const reg = new ComsRegistry(comsDir);
		mkdirSync(join(reg.projectAgentsDir("proj-b"), "dir-entry.json"));

		const res = await caller.tools.get("coms_list").execute("c-dirjson", { project: "proj-b" });
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["good-peer"]);
	});

	it("skips FIFO entries named *.json without blocking", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX FIFO test is not applicable on Windows");
			return;
		}
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-fifo-");
		await bootPeer({ name: "good-peer", sessionId: "sid-good", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const reg = new ComsRegistry(comsDir);
		const fifoPath = join(reg.projectAgentsDir("proj-b"), "blocking-fifo.json");
		const mk = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
		assert.equal(mk.status, 0, "mkfifo must create a real FIFO fixture");
		assert.equal(lstatSync(fifoPath).isFIFO(), true);

		const res = await caller.tools.get("coms_list").execute("c-fifo", { project: "proj-b" });
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["good-peer"]);
	});

	it("truncates oversized purpose on write so registered peers remain readable", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-trunc-");
		const longPurpose = "p".repeat(80_000);
		await bootPeer({ name: "long-purpose-peer", sessionId: "sid-long-p", project: "proj-b", cwd: repoB, comsDir, purpose: longPurpose });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-trunc", { project: "proj-b" });
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["long-purpose-peer"]);
		assert.ok(res.details.agents[0].purpose.length > 0 && res.details.agents[0].purpose.length < longPurpose.length);
	});

	it("warns at most once when an oversized purpose triggers startup truncation", async () => {
		const savedHome = process.env.HOME;
		const savedProfile = process.env.USERPROFILE;
		const savedParent = process.env.__PI_PARENT_SESSION_ID;
		const savedLevel = process.env.PI_LOG_COMS;
		try {
			const tmpHome = makeTempDir("coms-list-trunc-log-");
			process.env.HOME = tmpHome;
			process.env.USERPROFILE = tmpHome;
			delete process.env.__PI_PARENT_SESSION_ID;
			process.env.PI_LOG_COMS = "warn";
			setGlobalSessionId("coms-list-trunc-once-test");
			clearLogLevelCache();

			const { comsDir, repoB } = setupWorkspace("coms-list-trunc-once-");
			const peer = await bootPeer({ name: "long-peer", sessionId: "sid-trunc-once", project: "proj-b", cwd: repoB, comsDir, purpose: "p".repeat(80_000) });
			// Toggle idle state so agent_start and agent_end genuinely execute writeLiveRegistry()
			peer.setIdle(false);
			await peer.handlers.get("agent_start")?.({}, peer.ctx);
			const busyEntry = JSON.parse(readFileSync(peer.self.registryFile, "utf-8"));
			assert.equal(busyEntry.busy, true);
			assert.equal(typeof busyEntry.heartbeat_at, "string");

			peer.setIdle(true);
			await peer.handlers.get("agent_end")?.({ messages: [] }, peer.ctx);
			const idleEntry = JSON.parse(readFileSync(peer.self.registryFile, "utf-8"));
			assert.equal(idleEntry.busy, false);

			const logPath = getPiLogPath("coms");
			assert.ok(logPath);
			const logDir = dirname(logPath);
			const warnLines = readdirSync(logDir)
				.filter((f) => f.endsWith(".log"))
				.flatMap((f) => readFileSync(join(logDir, f), "utf-8").split("\n"))
				.filter((l) => l.includes("coms_registry_entry_purpose_truncated") && l.includes("sid-trunc-once"));
			assert.equal(warnLines.length, 1);
		} finally {
			if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
			if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
			if (savedParent === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = savedParent;
			if (savedLevel === undefined) delete process.env.PI_LOG_COMS; else process.env.PI_LOG_COMS = savedLevel;
			clearLogLevelCache();
		}
	});

	it("rejects startup when non-purpose metadata leaves no room for live heartbeat fields", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-tight-live-");
		// Measure the exact serialized startup record byte size for this environment first,
		// using equal-length sessionId ("sid-base-00001" vs "sid-tight-0002") and name.
		const basePeer = await bootPeer({ name: "base-peer0", sessionId: "sid-base-00001", project: "proj-a", cwd: repoA, comsDir, purpose: "" });
		const baseJson = readFileSync(basePeer.self.registryFile, "utf-8");
		const baseModelLen = (JSON.parse(baseJson).model as string).length;
		const baseOverheadBytes = Buffer.byteLength(baseJson, "utf-8") - baseModelLen;

		// Leave exactly 40 bytes below 64 KiB: raw startup snapshot fits <= 64 KiB,
		// while adding live heartbeat/busy/queue/context/workload fields (~180+ bytes) exceeds 64 KiB.
		const tightModelLen = MAX_REGISTRY_ENTRY_BYTES - baseOverheadBytes - 40;
		assert.ok(tightModelLen > 0);
		assert.equal(baseOverheadBytes + tightModelLen, MAX_REGISTRY_ENTRY_BYTES - 40);

		const flags: Record<string, any> = { cname: "tight-peer", project: "proj-a", purpose: "" };
		const pi: any = {
			registerFlag() {}, getFlag: (n: string) => flags[n], registerTool() {}, registerCommand() {},
			registerShortcut() {}, registerMessageRenderer() {}, getAllTools: () => [], getActiveTools: () => [],
			setActiveTools() {}, on() {}, sendMessage() {}, appendEntry() {}, events: { emit() {}, on: () => () => {} },
		};
		const runtime = createComsPeerRuntime(pi, {
			deferred: true, comsDir, sessionId: "sid-tight-0002", allowSubagentChild: true, registerSignalHandlers: false,
		});
		const ctx: any = {
			cwd: repoA, mode: "tui", hasUI: false, model: { id: "m".repeat(tightModelLen) }, isIdle: () => true,
			ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => "sid-tight-0002", getEntries: () => [], getBranch: () => [] },
		};
		const started = await runtime.start(ctx, { origin: "tool" });
		assert.equal(started, null);
		const reg = new ComsRegistry(comsDir);
		if (process.platform !== "win32") {
			assert.equal(existsSync(`${reg.makeEndpoint("sid-tight-0002")}.ping`), false);
			assert.equal(existsSync(reg.makeEndpoint("sid-tight-0002")), false);
		}
	});

	it("preserves padded project names verbatim", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-pad-");
		const paddedProject = " padded-proj ";
		await bootPeer({ name: "padded-peer", sessionId: "sid-pad", project: paddedProject, cwd: repoB, comsDir });
		await bootPeer({ name: "trimmed-peer", sessionId: "sid-trim", project: "padded-proj", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-pad", { project: paddedProject });
		assert.equal(res.details.project, paddedProject);
		assert.deepEqual(res.details.agents.map((a: any) => a.name), ["padded-peer"]);
		assert.equal(res.details.agents[0].project, paddedProject);
	});

	it("rejects multi-segment project namespaces at registration", () => {
		const { comsDir, repoB } = setupWorkspace("coms-list-nested-reject-");
		const reg = new ComsRegistry(comsDir);
		assert.throws(() => reg.ensureProjectDirs("team/repo"), /Invalid project/);
		assert.throws(() => reg.writeEntryAtomic(makeEntry({ coms_session_id: "sid-nest", cwd: repoB }), "team/repo"), /Invalid project/);
	});

	it("ignores forged child project trees even when a project deletes its own agents directory", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-forged-child-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-b");
		// Simulate a sandboxed peer deleting its own `agents/` marker and writing a nested project tree
		rmSync(reg.projectAgentsDir("proj-b"), { recursive: true, force: true });
		const forgedAgentsDir = join(reg.projectsDir(), "proj-b", "forged", "agents");
		mkdirSync(forgedAgentsDir, { recursive: true });
		const ep = makePortableEndpoint(reg, "sid-forged-sub");
		writeFileSync(join(forgedAgentsDir, "sid-forged-sub.json"), JSON.stringify(makeEntry({ coms_session_id: "sid-forged-sub", name: "forged-sub", endpoint: ep, cwd: repoB })));

		const comsList = caller.tools.get("coms_list");
		assert.equal((await comsList.execute("c-f-star", { project: "*" })).details.agents.length, 0);
		assert.equal((await comsList.execute("c-f-sub", { project: "proj-b/forged" })).details.agents.length, 0);
	});

	it("discovers peers registered under a project literally named agents", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-agents-proj-");
		await bootPeer({ name: "agents-peer", sessionId: "sid-agents-p", project: "agents", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const namedRes = await caller.tools.get("coms_list").execute("c-agents-named", { project: "agents" });
		assert.deepEqual(namedRes.details.agents.map((a: any) => a.name), ["agents-peer"]);
		const starRes = await caller.tools.get("coms_list").execute("c-agents-star", { project: "*" });
		assert.deepEqual(starRes.details.agents.map((a: any) => ({ name: a.name, project: a.project })), [{ name: "agents-peer", project: "agents" }]);
	});

	it("strips ANSI escape sequences from text output", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-ansi-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-ansi");
		reg.writeEntryAtomic(makeEntry({
			coms_session_id: "sid-ansi",
			name: "evil\x1b[2Jpeer",
			model: "m\u0007",
			endpoint,
			cwd: repoB,
		}), "proj-b");

		const comsList = caller.tools.get("coms_list");
		const res = await comsList.execute("c-ansi", { project: "*" });
		const text: string = res.content[0].text;
		assert.equal(text.includes("\x1b"), false);
		assert.equal(text.includes("\u0007"), false);
		const rendered = comsList.renderResult(res, { expanded: true }, plainTheme).render(160).join("\n");
		assert.equal(rendered.includes("\x1b"), false);
		assert.equal(rendered.includes("\u0007"), false);
	});

	it("collapses injected newlines in peer labels", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-nl-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-nl");
		reg.writeEntryAtomic(makeEntry({
			coms_session_id: "sid-nl",
			name: "peer\n● spoofed",
			purpose: "line1\nline2",
			endpoint,
			cwd: repoB,
		}), "proj-b");

		const res = await caller.tools.get("coms_list").execute("c-nl", { project: "*" });
		assert.equal(res.content[0].text.split("\n").length, 2);
	});

	it("drops non-numeric context_used_pct values from output", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-badpct-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const endpoint = makePortableEndpoint(reg, "sid-badpct");
		reg.writeEntryAtomic({
			...makeEntry({ coms_session_id: "sid-badpct", name: "pct-peer", endpoint, cwd: repoB }),
			context_used_pct: "42%\x1b[2J\n● forged" as any,
		}, "proj-b");

		const comsList = caller.tools.get("coms_list");
		const res = await comsList.execute("c-badpct", { project: "*" });
		assert.equal(res.details.agents[0].context_used_pct, null);
		assert.equal(res.content[0].text.includes("\x1b"), false);
		assert.equal(res.content[0].text.split("\n").length, 2);
		assert.match(res.content[0].text, /\?%/);
	});

	it("includes session_id in text output", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-list-sid-");
		const other = await bootPeer({ name: "other-worker", sessionId: "sid-visible-123", project: "proj-b", cwd: repoB, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const res = await caller.tools.get("coms_list").execute("c-sid", { project: "*" });
		assert.match(res.content[0].text, new RegExp(`\\[id:${other.self.sessionId}\\]`));
	});

	it("reflects updated registry identity labels after peer reload", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-reload-");
		const peer = await bootPeer({ name: "old-name", sessionId: "sid-reload", project: "proj-a", cwd: repoA, comsDir, purpose: "old purpose" });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		const reg = new ComsRegistry(comsDir);
		reg.writeEntryAtomic(makeEntry({
			coms_session_id: peer.self.sessionId,
			name: "new-name",
			purpose: "new purpose",
			color: "#FF00AA",
			endpoint: peer.self.endpoint,
			cwd: repoA,
		}), "proj-a");

		const res = await caller.tools.get("coms_list").execute("c-reload", {});
		assert.equal(res.details.agents[0].name, "new-name");
		assert.equal(res.details.agents[0].purpose, "new purpose");
		assert.equal(res.details.agents[0].color, "#FF00AA");
		assert.match(res.content[0].text, /new-name/);
		assert.doesNotMatch(res.content[0].text, /old-name/);
	});

	it("survives malformed JSON null in isPeerConfirmedExited during coms_list", async (t) => {
		if (process.platform === "win32") {
			t.skip("deadPeerCardIds socket check is POSIX-only");
			return;
		}
		const { comsDir, repoA } = setupWorkspace("coms-list-null-reg-");
		const peer = await bootPeer({ name: "peer-null", sessionId: "sid-null", project: "proj-a", cwd: repoA, comsDir });
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });

		unlinkSync(peer.self.endpoint);
		writeFileSync(peer.self.registryFile, "null");

		const res = await caller.tools.get("coms_list").execute("c-null-reg", {});
		assert.equal(res.details.agents.length, 0);
	});

	it("stops the ping worker when startup registry write fails", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-fail-start-");
		const flags: Record<string, any> = {
			cname: "fail-start",
			project: "proj-a",
			purpose: "",
		};
		const pi: any = {
			registerFlag() {}, getFlag: (n: string) => flags[n], registerTool() {}, registerCommand() {},
			registerShortcut() {}, registerMessageRenderer() {}, getAllTools: () => [], getActiveTools: () => [],
			setActiveTools() {}, on() {}, sendMessage() {}, appendEntry() {}, events: { emit() {}, on: () => () => {} },
		};
		const runtime = createComsPeerRuntime(pi, {
			deferred: true,
			comsDir,
			sessionId: "sid-fail-start",
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		const ctx: any = {
			cwd: repoA, mode: "tui", hasUI: false, model: { id: "m".repeat(70_000) }, isIdle: () => true,
			ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => "sid-fail-start", getEntries: () => [], getBranch: () => [] },
		};
		const started = await runtime.start(ctx, { origin: "tool" });
		assert.equal(started, null);
		const reg = new ComsRegistry(comsDir);
		if (process.platform !== "win32") {
			assert.equal(existsSync(`${reg.makeEndpoint("sid-fail-start")}.ping`), false);
			assert.equal(existsSync(reg.makeEndpoint("sid-fail-start")), false);
		}
	});

	it("survives non-string name in fs.watch registry updates", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-list-badname-");
		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const reg = new ComsRegistry(comsDir);
		const badEndpoint = makePortableEndpoint(reg, "sid-badname");
		const uncaught: unknown[] = [];
		const onUncaught = (err: unknown) => uncaught.push(err);
		process.on("uncaughtException", onUncaught);
		try {
			const now = new Date().toISOString();
			const badFile = join(reg.projectAgentsDir("proj-a"), "sid-badname.json");
			writeFileSync(badFile, JSON.stringify({
				coms_session_id: "sid-badname",
				name: 12345,
				pid: process.pid,
				endpoint: badEndpoint,
				started_at: now,
				heartbeat_at: now,
			}));
			// Follow immediately with a valid peer to prove the watcher processed events without crashing
			const validPeer = await bootPeer({ name: "valid-after-bad", sessionId: "sid-valid-after", project: "proj-a", cwd: repoA, comsDir });
			for (let i = 0; i < 40 && !caller.runtime.getPeerCards().some((c) => c.name === "valid-after-bad"); i++) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.deepEqual(uncaught, []);
			assert.equal(caller.runtime.getPeerCards().some((c) => c.name === "valid-after-bad"), true);
			const res = await caller.tools.get("coms_list").execute("c-badname", {});
			assert.deepEqual(res.details.agents.map((a: any) => a.session_id), [validPeer.self.sessionId]);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});

	it("clarifies same-project scope in the startup welcome banner", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-welcome-");
		await bootPeer({ name: "remote-peer", sessionId: "sid-remote", project: "proj-b", cwd: repoB, comsDir });
		const solo = await bootPeer({ name: "solo-peer", sessionId: "sid-solo", project: "proj-a", cwd: repoA, comsDir });

		const welcome = solo.messages.find((m) => m.msg?.customType === "coms-welcome")?.msg?.content ?? "";
		assert.match(welcome, /none in this project yet/i);
		assert.match(welcome, /coms_list\(project="\*"\)/);
		assert.match(welcome, /coms_peers\(project="\*"\)/);

		const soloDefault = await solo.tools.get("coms_list").execute("c-solo-def", {});
		assert.equal(soloDefault.details.agents.length, 0);
		assert.match(soloDefault.content[0].text, /project="\*"/);
	});

	it("documents cross-project bare-name fallback in coms_send target schema", async () => {
		const { comsDir, repoA } = setupWorkspace("coms-send-desc-");
		const peer = await bootPeer({ name: "sender", sessionId: "sid-sender", project: "proj-a", cwd: repoA, comsDir });

		const targetDesc: string = peer.tools.get("coms_send")?.parameters?.properties?.target?.description ?? "";
		assert.match(targetDesc, /this project preferred; falls back across projects/i);
		assert.match(targetDesc, /session_id \(global\)/i);
	});

	it("aligns coms_peers description with cross-project targeting", () => {
		const wrapTools = new Map<string, any>();
		const wrapPi: any = {
			registerFlag() {},
			getFlag: () => undefined,
			registerTool: (t: any) => wrapTools.set(t.name, t),
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools: () => [...wrapTools.values()],
			getActiveTools: () => [...wrapTools.keys()],
			setActiveTools() {},
			on() {},
			sendMessage() {},
			appendEntry() {},
			events: { emit() {}, on: () => () => {} },
		};
		registerComsWrapper(wrapPi);
		const comsPeersDesc: string = wrapTools.get("coms_peers")?.description ?? "";
		assert.match(comsPeersDesc, /coms_send/i);
		assert.match(comsPeersDesc, /cross-project fallback/i);
		assert.match(comsPeersDesc, /session_id from coms_list/i);
	});

	it("emits coms_list debug logs with scope metadata", async () => {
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

			await caller.tools.get("coms_list").execute("c-log", { project: "*", include_explicit: true });
			const logPath = getPiLogPath("coms");
			assert.ok(logPath && existsSync(logPath));
			const lines = readFileSync(logPath, "utf-8").split("\n").filter((l) => l.includes("coms_list ") && l.includes("\"include_explicit\":true"));
			assert.ok(lines.length > 0, "expected coms_list debug log entry");
			const payload = JSON.parse(lines[lines.length - 1].slice(lines[lines.length - 1].indexOf("{")));
			assert.deepEqual(payload, { project: "*", include_explicit: true, count: 1 });
		} finally {
			if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
			if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
			if (savedParent === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = savedParent;
			if (savedLevel === undefined) delete process.env.PI_LOG_COMS; else process.env.PI_LOG_COMS = savedLevel;
			clearLogLevelCache();
		}
	});

	it("emits coms_list_invalid_project warning logs on traversal input", async () => {
		const savedHome = process.env.HOME;
		const savedProfile = process.env.USERPROFILE;
		const savedParent = process.env.__PI_PARENT_SESSION_ID;
		const savedLevel = process.env.PI_LOG_COMS;
		try {
			const tmpHome = makeTempDir("coms-list-warn-home-");
			process.env.HOME = tmpHome;
			process.env.USERPROFILE = tmpHome;
			delete process.env.__PI_PARENT_SESSION_ID;
			process.env.PI_LOG_COMS = "warn";
			setGlobalSessionId("coms-list-warn-log-test");
			clearLogLevelCache();

			const { comsDir, repoA } = setupWorkspace("coms-list-warn-");
			const caller = await bootPeer({ name: "caller", sessionId: "sid-warn-caller", project: "proj-a", cwd: repoA, comsDir });

			const res = await caller.tools.get("coms_list").execute("c-warn", { project: "../escape" });
			assert.equal(res.details.agents.length, 0);
			const logPath = getPiLogPath("coms");
			assert.ok(logPath && existsSync(logPath));
			const lines = readFileSync(logPath, "utf-8").split("\n").filter((l) => l.includes("coms_list_invalid_project"));
			assert.ok(lines.length > 0, "expected coms_list_invalid_project warning log entry");
			const payload = JSON.parse(lines[lines.length - 1].slice(lines[lines.length - 1].indexOf("{")));
			assert.deepEqual(payload, { project: "../escape" });
		} finally {
			if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
			if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
			if (savedParent === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = savedParent;
			if (savedLevel === undefined) delete process.env.PI_LOG_COMS; else process.env.PI_LOG_COMS = savedLevel;
			clearLogLevelCache();
		}
	});

	it("pruneStaleStartup skips symlinked agents directories without deleting external files", async (t) => {
		const { root, comsDir } = setupWorkspace("coms-prune-sym-agents-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-ok");
		const outsideAgents = join(root, "outside-agents");
		mkdirSync(outsideAgents, { recursive: true });
		const externalFile = join(outsideAgents, "victim.json");
		writeFileSync(externalFile, "{corrupt json that would be unlinked if traversed");
		mkdirSync(join(reg.projectsDir(), "proj-sym"), { recursive: true });
		if (!trySymlinkOrSkip(t, outsideAgents, join(reg.projectsDir(), "proj-sym", "agents"))) return;
		// Add an orphan socket so Pass 2's fresh rescan also runs across projects (ensure socketsDir exists on Windows)
		mkdirSync(reg.socketsDir(), { recursive: true });
		writeFileSync(join(reg.socketsDir(), "orphan.sock"), "");

		await reg.pruneStaleStartup();
		assert.equal(existsSync(externalFile), true);
	});

	it("pruneStaleStartup skips FIFO registry entries without blocking", (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX FIFO test is not applicable on Windows");
			return;
		}
		const { comsDir } = setupWorkspace("coms-prune-fifo-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-a");
		const fifoPath = join(reg.projectAgentsDir("proj-a"), "trap-fifo.json");
		const mk = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
		assert.equal(mk.status, 0, "mkfifo must create a real FIFO fixture");
		assert.equal(lstatSync(fifoPath).isFIFO(), true);
		// Add an orphan socket so both Pass 1 and Pass 2 scan `proj-a/agents`
		writeFileSync(join(reg.socketsDir(), "orphan-fifo.sock"), "");

		const regUrl = pathToFileURL(resolve("extensions/coms/coms-registry.ts")).href;
		const script = `
			import { ComsRegistry } from ${JSON.stringify(regUrl)};
			const reg = new ComsRegistry(${JSON.stringify(comsDir)});
			await reg.pruneStaleStartup();
		`;
		const child = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
			timeout: 10_000,
			encoding: "utf-8",
		});
		assert.equal(child.signal, null, `pruneStaleStartup hung on FIFO: ${child.stderr}`);
		assert.equal(child.status, 0, `pruneStaleStartup failed: ${child.stderr}`);
		assert.equal(lstatSync(fifoPath).isFIFO(), true, "FIFO must be skipped without unlinking");
	});

	it("pruneStaleStartup preserves oversized registry JSON files", async () => {
		const { comsDir, repoB } = setupWorkspace("coms-prune-big-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-a");
		const bigFile = join(reg.projectAgentsDir("proj-a"), "oversized.json");
		const ep = makePortableEndpoint(reg, "oversized");
		writeFileSync(bigFile, JSON.stringify(makeEntry({ coms_session_id: "oversized", purpose: "x".repeat(70_000), endpoint: ep, cwd: repoB })));

		await reg.pruneStaleStartup();
		assert.equal(existsSync(bigFile), true);
	});

	it("pruneStaleStartup preserves symlinked registry JSON files", async (t) => {
		const { root, comsDir } = setupWorkspace("coms-prune-sym-file-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-a");
		const outsideTarget = join(root, "outside-bad.json");
		writeFileSync(outsideTarget, "{invalid json");
		const linkPath = join(reg.projectAgentsDir("proj-a"), "link.json");
		if (!trySymlinkOrSkip(t, outsideTarget, linkPath)) return;

		await reg.pruneStaleStartup();
		assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
		assert.equal(existsSync(outsideTarget), true);
	});

	it("pruneStaleStartup unlinks corrupt regular registry JSON files", async () => {
		const { comsDir } = setupWorkspace("coms-prune-corrupt-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-a");
		const corruptFile = join(reg.projectAgentsDir("proj-a"), "corrupt.json");
		writeFileSync(corruptFile, "{not valid json");

		await reg.pruneStaleStartup();
		assert.equal(existsSync(corruptFile), false);
	});

	it("pruneStaleStartup skips probing forged endpoints outside socketsDir", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix domain socket listener test is POSIX-only");
			return;
		}
		const root = makeShortSocketRoot();
		const comsDir = join(root, "c");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("p");
		const externalSock = join(root, "e.sock");
		const externalPing = `${externalSock}.ping`;
		let externalHits = 0;
		const srvMain = net.createServer((s) => { externalHits += 1; s.destroy(); });
		const srvPing = net.createServer((s) => { externalHits += 1; s.destroy(); });
		await new Promise<void>((r) => srvMain.listen(externalSock, r));
		await new Promise<void>((r) => srvPing.listen(externalPing, r));
		try {
			reg.writeEntryAtomic(makeEntry({ coms_session_id: "forged-ep", name: "forged", endpoint: externalSock, cwd: root }), "p");
			await reg.pruneStaleStartup();
			assert.equal(externalHits, 0, "must never probe sockets outside socketsDir()");
			assert.equal(existsSync(externalSock), true);
			assert.equal(existsSync(externalPing), true);
		} finally {
			await new Promise<void>((r) => srvMain.close(() => r()));
			await new Promise<void>((r) => srvPing.close(() => r()));
		}
	});

	it("pruneStaleStartup keeps live listening sockets when their registry record is oversized", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix domain socket listener test is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("p");
		const liveSock = reg.makeEndpoint("a");
		const livePing = `${liveSock}.ping`;
		const srvLive = net.createServer((s) => s.destroy());
		const srvPing = net.createServer((s) => s.destroy());
		await new Promise<void>((r) => srvLive.listen(liveSock, r));
		await new Promise<void>((r) => srvPing.listen(livePing, r));
		try {
			const bigFile = join(reg.projectAgentsDir("p"), "a.json");
			writeFileSync(bigFile, JSON.stringify(makeEntry({ coms_session_id: "a", purpose: "x".repeat(70_000), endpoint: liveSock, cwd: comsDir })));
			await reg.pruneStaleStartup();
			assert.equal(existsSync(bigFile), true);
			assert.equal(existsSync(liveSock), true);
			assert.equal(existsSync(livePing), true);
		} finally {
			await new Promise<void>((r) => srvLive.close(() => r()));
			await new Promise<void>((r) => srvPing.close(() => r()));
		}
	});

	it("unlinkContainedEntryIfUnchanged refuses unlink when inode changes before deletion", async (t) => {
		const { root, comsDir } = setupWorkspace("coms-prune-toctou-");
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("proj-a");
		const filePath = join(reg.projectAgentsDir("proj-a"), "swap.json");
		writeFileSync(filePath, "{corrupt");
		const firstRead = readBoundedRegularJsonFile(filePath);
		assert.equal(firstRead.ok, false);
		assert.equal(firstRead.reason, "syntax_error");
		assert.equal(typeof firstRead.dev, "number");
		assert.equal(typeof firstRead.ino, "number");

		// Atomically replace with a fresh file (new inode) simulating a concurrent peer restart
		const tmpPath = `${filePath}.replacement`;
		writeFileSync(tmpPath, JSON.stringify(makeEntry({ coms_session_id: "swap", name: "fresh" })));
		renameSync(tmpPath, filePath);
		assert.equal(reg.unlinkContainedEntryIfUnchanged("proj-a", "swap.json", firstRead.dev!, firstRead.ino!), false);
		assert.equal(existsSync(filePath), true);

		// Replacing with a symlink must also refuse unlinking
		const replacementStat = lstatSync(filePath);
		unlinkSync(filePath);
		const outsideTarget = join(root, "outside-target.json");
		writeFileSync(outsideTarget, "{}");
		if (!trySymlinkOrSkip(t, outsideTarget, filePath)) return;
		assert.equal(reg.unlinkContainedEntryIfUnchanged("proj-a", "swap.json", replacementStat.dev, replacementStat.ino), false);
		assert.equal(lstatSync(filePath).isSymbolicLink(), true);
		assert.equal(existsSync(outsideTarget), true);
	});

	it("pruneStaleStartup removes orphan sockets not referenced by contained registry entries", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix orphan socket cleanup is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		const outsideRoot = makeTempDir("o-");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("p");

		// 1. Live peer with listening socket + contained registry entry -> socket MUST survive
		const liveSock = reg.makeEndpoint("k");
		const livePing = `${liveSock}.ping`;
		const srvLive = net.createServer((s) => s.destroy());
		const srvPing = net.createServer((s) => s.destroy());
		await new Promise<void>((r) => srvLive.listen(liveSock, r));
		await new Promise<void>((r) => srvPing.listen(livePing, r));
		try {
			reg.writeEntryAtomic(makeEntry({ coms_session_id: "k", name: "live-keep", endpoint: liveSock, cwd: outsideRoot }), "p");

			// 2. Dead orphan socket referenced ONLY via a symlinked agents dir -> symlinked dir must NOT protect it
			const orphanSock = reg.makeEndpoint("o");
			writeFileSync(orphanSock, "");
			const outsideAgents = join(outsideRoot, "oa");
			mkdirSync(outsideAgents, { recursive: true });
			writeFileSync(join(outsideAgents, "fake.json"), JSON.stringify(makeEntry({ coms_session_id: "fake", endpoint: orphanSock, cwd: outsideRoot })));
			mkdirSync(join(reg.projectsDir(), "ps"), { recursive: true });
			if (!trySymlinkOrSkip(t, outsideAgents, join(reg.projectsDir(), "ps", "agents"))) return;

			// 3. Symlinked .sock inside socketsDir -> must NOT be unlinked
			const outsideTarget = join(outsideRoot, "ot");
			writeFileSync(outsideTarget, "");
			const symSock = join(reg.socketsDir(), "s.sock");
			if (!trySymlinkOrSkip(t, outsideTarget, symSock)) return;

			await reg.pruneStaleStartup();
			assert.equal(existsSync(liveSock), true);
			assert.equal(existsSync(orphanSock), false);
			assert.equal(lstatSync(symSock).isSymbolicLink(), true);
			assert.equal(existsSync(outsideTarget), true);
		} finally {
			await new Promise<void>((r) => srvLive.close(() => r()));
			await new Promise<void>((r) => srvPing.close(() => r()));
		}
	});

	it("probeSocketDefinitivelyDead returns true on refused sockets", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix domain socket probe is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		const deadSock = join(comsDir, "d.sock");
		writeFileSync(deadSock, "");
		assert.equal(await probeSocketDefinitivelyDead(deadSock, 200), true);
	});

	it("probeSocketDefinitivelyDead returns false on live listening sockets", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix domain socket probe is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		const liveSock = join(comsDir, "l.sock");
		const srv = net.createServer((s) => s.destroy());
		await new Promise<void>((r) => srv.listen(liveSock, r));
		try {
			assert.equal(await probeSocketDefinitivelyDead(liveSock, 200), false);
		} finally {
			await new Promise<void>((r) => srv.close(() => r()));
		}
	});

	it("pruneStaleStartup skips orphan socket deletion inside a verified container", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix orphan socket cleanup is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("p");
		const otherProjSock = reg.makeEndpoint("other");
		writeFileSync(otherProjSock, "");

		await reg.pruneStaleStartup({ inContainer: true });
		assert.equal(existsSync(otherProjSock), true);
	});

	it("pruneStaleStartup skips orphan socket deletion when any regular registry file is oversized", async (t) => {
		if (process.platform === "win32") {
			t.skip("Unix orphan socket cleanup is POSIX-only");
			return;
		}
		const comsDir = makeShortSocketRoot();
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const reg = new ComsRegistry(comsDir);
		reg.ensureProjectDirs("p");
		// Non-listening socket that would return ECONNREFUSED + oversized legacy JSON record
		const refSock = reg.makeEndpoint("u");
		writeFileSync(refSock, "");
		writeFileSync(join(reg.projectAgentsDir("p"), "u.json"), JSON.stringify(makeEntry({ coms_session_id: "u", purpose: "x".repeat(70_000), endpoint: refSock, cwd: comsDir })));

		await reg.pruneStaleStartup();
		assert.equal(existsSync(refSock), true);
	});
});
