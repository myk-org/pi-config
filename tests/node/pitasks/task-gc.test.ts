/** #1166 — completed tasks are cleared in one store write. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import registerPitasks from "../../../extensions/pitasks/index.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const MIN = 60_000;

/** Boot the extension with a captured setInterval and a temp task store. */
function boot(tasks: any[], settingsOverrides: Record<string, unknown> = {}) {
	const cwd = makeTempDir("pitasks-gc-");
	const storePath = join(cwd, "tasks.json");
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify(settingsOverrides),
	);

	const ticks: Array<() => void> = [];
	const prevSetInterval = global.setInterval;
	const prevCwd = process.cwd();
	const prevTasks = process.env.PI_TASKS;
	const prevSubagent = process.env.PI_SUBAGENT_CHILD;
	const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
	global.setInterval = ((fn: () => void) => {
		ticks.push(fn);
		return { unref() {} } as any;
	}) as typeof setInterval;
	process.env.PI_TASKS = storePath;
	delete process.env.PI_SUBAGENT_CHILD; // the extension skips register inside subagents
	delete process.env.PI_COMS_SUPERVISED_PEER; // interactive TUI suite must not inherit supervised peer env
	process.chdir(cwd);

	const sent: any[] = [];
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<void>>>();
	const pi = {
		on(name: string, handler: any) {
			(handlers.get(name) ?? handlers.set(name, []).get(name)!).push(handler);
		},
		registerTool() {},
		registerCommand() {},
		sendMessage(message: any) {
			sent.push(message);
		},
		events: new EventEmitter(),
	};
	registerPitasks(pi as any);

	const emit = async (name: string, event: any = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, {});
	};
	return {
		sent,
		storePath,
		emit,
		tick: () => { for (const fn of ticks) fn(); },
		restore: async () => {
			resetSessionBridge({ slot: "workload" });
			await emit("session_shutdown");
			global.setInterval = prevSetInterval;
			process.chdir(prevCwd);
			if (prevTasks === undefined) delete process.env.PI_TASKS;
			else process.env.PI_TASKS = prevTasks;
			if (prevSubagent !== undefined) process.env.PI_SUBAGENT_CHILD = prevSubagent;
			if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
			else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}

describe("#1166 batched task GC deletions", () => {
	it("deletes multiple expired completed tasks in a single store write", async () => {
		const expiredAt = new Date(Date.now() - 120 * MIN).toISOString();
		const freshAt = new Date(Date.now() - 1 * MIN).toISOString();
		const mkCompleted = (id: string, completedAt: string) => ({
			id,
			subject: `Task ${id}`,
			description: "body",
			status: "completed",
			assignee: "llm",
			createdAt: Date.now() - 130 * MIN,
			updatedAt: Date.now() - 130 * MIN,
			blocks: [],
			blockedBy: [],
			metadata: {},
			createdBy: { type: "local", origin: "system", session: "", project: "" },
			statusHistory: {
				pending_at: expiredAt,
				in_progress_at: null,
				completed_at: completedAt,
				deleted_at: null,
			},
		});
		const h = boot(
			[
				mkCompleted("1", expiredAt),
				mkCompleted("2", expiredAt),
				mkCompleted("3", expiredAt),
				mkCompleted("4", freshAt),
			],
			{
				task_auto_clear_enabled: true,
				task_auto_clear_minutes: 30,
			},
		);
		try {
			const inodeBefore = statSync(h.storePath).ino;
			h.tick();
			const remaining = JSON.parse(readFileSync(h.storePath, "utf8")).tasks;

			assert.deepEqual(remaining.map((t: any) => t.id), ["4"]);
			assert.notEqual(statSync(h.storePath).ino, inodeBefore);
		} finally {
			await h.restore();
		}
	});
});
