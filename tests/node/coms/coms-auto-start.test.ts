/**
 * Unit and real-entrypoint subprocess tests for `coms_auto_start` (#1503).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { acquireWsHubAutostartLease, releaseWsHubAutostartLease } from "../../../extensions/coms/coms-registry.js";
import {
	registerComs,
	type RegisteredComs,
} from "../../../extensions/coms/coms-wrapper.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useSupportedPiVersion();
const { getHub } = useTestComsHub();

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

describe("coms_auto_start interactive lifecycle (#1503)", { concurrency: false }, () => {
	it("auto-starts with cwd-derived project, handles simultaneous collisions, and keeps the queue of a double-dot repo across reload", async () => {
		resetAmbientComsEnv();
		const { workspace, comsDir } = makeNamedWorkspace("foo..bar");
		const project = expectedCwdProject(workspace);

		const w1 = createFakePi();
		const w2 = createFakePi();
		const reg1 = registerIsolatedComs(w1.pi, comsDir, "sess-dot-1");
		const reg2 = registerIsolatedComs(w2.pi, comsDir, "sess-dot-2");
		const ctx1 = makeSessionCtx(workspace, "sess-dot-1", { entries: w1.customEntries });
		const ctx2 = makeSessionCtx(workspace, "sess-dot-2", { entries: w2.customEntries });

		await Promise.all([
			w1.handlers.get("session_start")!({ reason: "startup" }, ctx1),
			w2.handlers.get("session_start")!({ reason: "startup" }, ctx2),
		]);
		assert.deepEqual([reg1.runtime.getSelf()?.name, reg2.runtime.getSelf()?.name].sort(), ["foo..bar", "foo..bar-2"]);
		assert.equal(reg1.runtime.getSelf()?.project, project);
		assert.equal(reg1.runtime.getSelf()?.origin, "auto");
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

	it("handles the /new shutdown race and respects coms_stop across transitions", async () => {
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
	});

	it("skips auto-start when disabled by env, child/supervised flags, non-TUI modes, or lock contention", async () => {
		resetAmbientComsEnv();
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
			const f = createFakePi();
			const r = registerIsolatedComs(f.pi, comsDir, `s-${c.label}`, c.allowSubagentChild ? { allowSubagentChild: true } : {});
			await f.handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx(workspace, `s-${c.label}`, { mode: c.mode, hasUI: c.hasUI, entries: f.customEntries }));
			assert.equal(r.runtime.isActive(), false, `expected skip for ${c.label}`);
		}

		// Lock contention skips cleanly without racing (via pi-ws-server autostart lease)
		resetAmbientComsEnv();
		const { workspace, comsDir } = makeNamedWorkspace("locked-repo");
		const proj = expectedCwdProject(workspace);
		const lease = await acquireWsHubAutostartLease(
			{ project: proj, ownerPid: process.pid, ttlMs: 10_000 },
			{ wsHubUrl: getHub().wsPeerUrl },
		);
		assert.equal(lease?.acquired, true);
		assert.ok(lease?.token);
		cleanupFns.push(async () => {
			await releaseWsHubAutostartLease({ project: proj, token: lease!.token! }, { wsHubUrl: getHub().wsPeerUrl });
		});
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
});
