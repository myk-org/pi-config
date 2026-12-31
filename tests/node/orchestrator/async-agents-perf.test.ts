import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	clearAsyncAgentCachesForTests,
	registerAsyncAgents,
	setPrBaseRunnerForTests,
} from "../../../extensions/orchestrator/async-agents.js";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

afterEach(() => {
	setPrBaseRunnerForTests(null);
	clearAsyncAgentCachesForTests();
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

function createHarness() {
	const cwd = makeTempDir("async-perf-");
	tempDirs.push(cwd);
	const handlers = new Map<string, Array<(event: unknown, ctx: any) => void>>();
	const commands = new Map<string, unknown>();
	const spawnCalls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
	const previousSetInterval = global.setInterval;
	global.setInterval = (() => ({ unref() {}, [Symbol.toPrimitive]: () => 0 })) as unknown as typeof setInterval;

	const pi = {
		on(event: string, handler: (event: unknown, ctx: any) => void) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand(name: string, def: unknown) {
			commands.set(name, def);
		},
		registerTool() {},
		registerMessageRenderer() {},
		sendMessage() {},
		events: new EventEmitter(),
	};

	const fakeSpawn = fakeSpawnProcess();
	let api!: ReturnType<typeof registerAsyncAgents>;
	withSubagentChildEnv(undefined, () => {
		api = registerAsyncAgents(pi as any, () => {}, {
			spawnProcess: ((command: string, args: string[], options: any) => {
				spawnCalls.push({ command, args, env: options.env });
				return fakeSpawn(command, args, options);
			}) as any,
			discoverAgents: () => ({ agents: [fakeAgent("worker")] }),
		});
	});
	assert.ok(handlers.get("session_start")?.length);

	const ctx = {
		cwd,
		hasUI: false,
		ui: { theme: { fg: (_: string, s: string) => s }, notify() {}, setStatus() {} },
		sessionManager: { getCwd: () => cwd, getSessionId: () => "perf-test" },
	};

	return {
		cwd,
		api,
		handlers,
		commands,
		spawnCalls,
		startSession: () => {
			for (const h of handlers.get("session_start") ?? []) h({}, ctx);
		},
		shutdown: () => {
			for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
			global.setInterval = previousSetInterval;
		},
	};
}

describe("async-agents optimizations (#1206)", () => {

	it("performs zombie cleanup, stale result dir cleanup, delivered scan, and job restore in single session_start pass", () => {
		const h = createHarness();
		const tmpDir = join(h.cwd, ".pi", "tmp");
		mkdirSync(tmpDir, { recursive: true });

		// 1. Dead-parent zombie dir
		const zombieDir = join(tmpDir, "worker-zombie");
		mkdirSync(zombieDir, { recursive: true });
		writeFileSync(
			join(zombieDir, "session.json"),
			JSON.stringify({ resultsDir: join(tmpDir, "async-results-pid-99999999-1"), parentPid: 99999999, parentStartTime: "1" }),
		);

		// 2. Stale async-results-pid dir for dead PID
		const staleResultsDir = join(tmpDir, "async-results-pid-99999999-1");
		mkdirSync(staleResultsDir, { recursive: true });
		writeFileSync(join(staleResultsDir, "old.json"), "{}");

		// 3. Delivered worker dir for current session (should be cleaned and runId tracked)
		let procStart = "";
		try {
			const stat = readFileSync(`/proc/${process.pid}/stat`, "utf-8");
			const rp = stat.lastIndexOf(")");
			procStart = stat.slice(rp + 2).trim().split(/\s+/)[19] || "";
		} catch {}
		const ownResultsDir = join(
			tmpDir,
			procStart ? `async-results-pid-${process.pid}-${procStart}` : `async-results-pid-${process.pid}`,
		);
		const deliveredDir = join(tmpDir, "worker-delivered");
		mkdirSync(deliveredDir, { recursive: true });
		writeFileSync(join(deliveredDir, "session.json"), JSON.stringify({ resultsDir: ownResultsDir }));
		writeFileSync(
			join(deliveredDir, "status.json"),
			JSON.stringify({ runId: "worker-delivered", state: "complete", delivered: true, agent: "worker" }),
		);

		// 4. Undelivered job for current session (should be restored)
		const pendingDir = join(tmpDir, "worker-pending");
		mkdirSync(pendingDir, { recursive: true });
		writeFileSync(join(pendingDir, "session.json"), JSON.stringify({ resultsDir: ownResultsDir, cwd: h.cwd }));
		writeFileSync(
			join(pendingDir, "status.json"),
			JSON.stringify({ runId: "worker-pending", state: "running", pid: process.pid, agent: "worker", task: "running task" }),
		);

		try {
			h.startSession();
			assert.equal(existsSync(zombieDir), false);
			assert.equal(existsSync(staleResultsDir), false);
			assert.equal(existsSync(deliveredDir), false);
			assert.equal(existsSync(pendingDir), true);
			const restored = h.api.getAsyncJobs();
			assert.equal(restored.length, 1);
			assert.equal(restored[0].id, "worker-pending");
		} finally {
			h.shutdown();
		}
	});
});
