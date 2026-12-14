/**
 * #1022 — pending-task reminder must respect task age.
 * Imports the REAL production decision helper from extensions/pitasks/reminders.ts
 * (no mirrored logic here), and boots the extension with a captured setInterval so
 * the timer wiring is exercised behaviourally instead of grepped out of the source.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import {
	collectActiveAsyncTaskIds,
	decidePendingReminder,
	oldestPendingAt,
	selectStaleTasks,
	staleReminderContent,
} from "../../../extensions/pitasks/reminders.ts";
import registerPitasks from "../../../extensions/pitasks/index.ts";
import {
	publishWorkloadSources,
	resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();


const MIN = 60_000;
const THRESHOLD = 10 * MIN;
const NOW = Date.parse("2024-01-01T12:00:00.000Z");

function pending(agoMs: number, status: string = "pending") {
	return {
		status,
		createdAt: NOW - agoMs,
		statusHistory: { pending_at: new Date(NOW - agoMs).toISOString() },
	};
}

function decide(tasks: any[], opts: { agentBusy?: boolean; lastReminderAt?: number; now?: number } = {}) {
	return decidePendingReminder({
		tasks,
		agentBusy: opts.agentBusy ?? false,
		lastReminderAt: opts.lastReminderAt ?? 0,
		now: opts.now ?? NOW,
		threshold: THRESHOLD,
	});
}

describe("#1022 pending reminder age gate", () => {
	it("fires only for tasks pending past the interval, with no in-progress work", () => {
		// The reported bug: a task created moments ago must NOT trigger the reminder.
		assert.equal(decide([pending(1 * MIN)]).fire, false);
		assert.equal(decide([pending(THRESHOLD)]).fire, true);
		assert.equal(decide([pending(30 * MIN)]).fire, true);

		// A fresh+old mix — the oldest task wins.
		const mix = decide([pending(1 * MIN), pending(30 * MIN)]);
		assert.equal(mix.fire, true);
		assert.equal(mix.activeCount, 2);

		// A missing timestamp is treated as old; createdAt is the fallback when pending_at
		// is missing or unparseable.
		const undated = decide([{ status: "pending" }]);
		assert.equal(undated.fire, true);
		assert.ok(Number.isNaN(undated.oldestPendingAt));
		assert.equal(decide([{ status: "pending", createdAt: NOW - 30 * MIN }]).fire, true);
		assert.equal(decide([{ status: "pending", createdAt: NOW - 1 * MIN }]).fire, false);
		assert.equal(
			decide([{ status: "pending", createdAt: NOW - 30 * MIN, statusHistory: { pending_at: "not-a-date" } }]).fire,
			true,
		);

		// In-progress work or no active tasks suppress the pending-only reminder.
		assert.equal(decide([pending(30 * MIN, "in_progress"), pending(30 * MIN)]).fire, false);
		assert.equal(decide([pending(30 * MIN, "completed")]).fire, false);
	});

	it("suppresses repeats until the interval elapses again, and a fresh task must not mask an undated one", () => {
		const tasks = [pending(30 * MIN)];
		assert.equal(decide(tasks).fire, true);
		// Next tick, one minute later: still inside the interval.
		assert.equal(decide(tasks, { lastReminderAt: NOW, now: NOW + 1 * MIN }).fire, false);
		// After the interval: fires again.
		assert.equal(decide(tasks, { lastReminderAt: NOW, now: NOW + THRESHOLD }).fire, true);

		assert.ok(Number.isNaN(oldestPendingAt([{ status: "pending" }, pending(1 * MIN)])));
		assert.equal(decide([pending(1 * MIN), { status: "pending" }]).fire, true);
	});

	it("a busy agent suppresses the reminder and it resumes once the agent is idle again", () => {
		const tasks = [pending(30 * MIN)];
		assert.equal(decide(tasks, { agentBusy: true, now: NOW }).fire, false);
		// Same instant, agent idle (turn_end / agent_settled): fires.
		assert.equal(decide(tasks, { agentBusy: false, now: NOW }).fire, true);
	});
});

function pendingTask(
	id: string,
	agoMs: number,
	extra: { status?: string; assignee?: "llm" | "user"; blockedBy?: readonly (string | number)[] } = {},
) {
	return {
		id,
		status: extra.status ?? "pending",
		assignee: extra.assignee ?? "llm",
		blockedBy: extra.blockedBy,
		createdAt: NOW - agoMs,
		statusHistory: { pending_at: new Date(NOW - agoMs).toISOString() },
	};
}

describe("#1767 pending reminder excludes blocked tasks", () => {
	it("suppresses pending reminder when an LLM task is directly blocked by an open user task", () => {
		const decision = decide([
			pendingTask("34", 60 * MIN, { assignee: "user" }),
			pendingTask("24", 30 * MIN, { blockedBy: ["34"] }),
		]);
		assert.equal(decision.fire, false);
		assert.equal(decision.activeCount, 0);
		assert.ok(Number.isNaN(decision.oldestPendingAt));
	});

	it("suppresses pending reminder across a transitive blocker chain ending at an open user task", () => {
		const decision = decide([
			pendingTask("34", 60 * MIN, { assignee: "user" }),
			pendingTask("24", 45 * MIN, { blockedBy: ["34"] }),
			pendingTask("25", 30 * MIN, { blockedBy: ["24"] }),
		]);
		assert.equal(decision.fire, false);
		assert.equal(decision.activeCount, 0);
		assert.ok(Number.isNaN(decision.oldestPendingAt));
	});

	it("counts only unblocked pending tasks when a blocked sibling is present", () => {
		const decision = decide([
			pendingTask("34", 90 * MIN, { assignee: "user" }),
			pendingTask("24", 60 * MIN, { blockedBy: ["34"] }),
			pendingTask("26", 20 * MIN),
		]);
		assert.equal(decision.fire, true);
		assert.equal(decision.activeCount, 1);
	});

	it("computes oldestPendingAt from unblocked pending tasks only", () => {
		const unblockedAt = NOW - 20 * MIN;
		const decision = decide([
			pendingTask("34", 90 * MIN, { assignee: "user" }),
			pendingTask("24", 60 * MIN, { blockedBy: ["34"] }),
			pendingTask("26", 20 * MIN),
		]);
		assert.equal(decision.oldestPendingAt, unblockedAt);
	});

	it("does not let an older blocked task age-qualify a fresh unblocked task", () => {
		const freshAt = NOW - 1 * MIN;
		const decision = decide([
			pendingTask("34", 90 * MIN, { assignee: "user" }),
			pendingTask("24", 60 * MIN, { blockedBy: ["34"] }),
			pendingTask("26", 1 * MIN),
		]);
		assert.equal(decision.fire, false);
		assert.equal(decision.activeCount, 1);
		assert.equal(decision.oldestPendingAt, freshAt);
	});

	it("fires for a pending task whose blocker is completed", () => {
		const decision = decide([
			pendingTask("34", 60 * MIN, { status: "completed", assignee: "user" }),
			pendingTask("24", 30 * MIN, { blockedBy: ["34"] }),
		]);
		assert.equal(decision.fire, true);
		assert.equal(decision.activeCount, 1);
		assert.equal(decision.oldestPendingAt, NOW - 30 * MIN);
	});

	it("fires for a pending task whose blocker has status deleted", () => {
		const decision = decide([
			pendingTask("34", 60 * MIN, { status: "deleted", assignee: "user" }),
			pendingTask("24", 30 * MIN, { blockedBy: ["34"] }),
		]);
		assert.equal(decision.fire, true);
		assert.equal(decision.activeCount, 1);
	});

	it("fires for a pending task whose blocker ID is absent from the store", () => {
		const decision = decide([
			pendingTask("24", 30 * MIN, { blockedBy: ["99"] }),
		]);
		assert.equal(decision.fire, true);
		assert.equal(decision.activeCount, 1);
	});

	it("still suppresses pending reminder when an LLM task is in_progress alongside an unblocked pending task", () => {
		const decision = decide([
			pendingTask("10", 30 * MIN, { status: "in_progress" }),
			pendingTask("11", 30 * MIN),
		]);
		assert.equal(decision.fire, false);
	});

	it("still suppresses pending reminder when a blocked LLM task is in_progress alongside an eligible pending task", () => {
		const decision = decide([
			pendingTask("34", 60 * MIN, { assignee: "user" }),
			pendingTask("10", 30 * MIN, { status: "in_progress", blockedBy: ["34"] }),
			pendingTask("11", 30 * MIN),
		]);
		assert.equal(decision.fire, false);
	});

	it("suppresses the timer nudge end-to-end when the store only has blocked pending LLM tasks", async () => {
		const at = Date.now() - 60 * MIN;
		const h = boot([
			{
				id: "34",
				subject: "Owner step",
				description: "",
				status: "pending",
				assignee: "user",
				blockedBy: [],
				createdAt: at,
				statusHistory: { pending_at: new Date(at).toISOString() },
			},
			{
				id: "24",
				subject: "Waiting on owner",
				description: "",
				status: "pending",
				assignee: "llm",
				blockedBy: ["34"],
				createdAt: at,
				statusHistory: { pending_at: new Date(at).toISOString() },
			},
		]);
		try {
			h.tick();
			assert.equal(h.reminders().length, 0);
		} finally {
			await h.restore();
		}
	});
});

/** A task store entry whose pending_at sits `agoMs` before now. */
function task(agoMs: number, status: string = "pending") {
	const at = Date.now() - agoMs;
	return {
		id: "1",
		subject: "reminder",
		description: "",
		status,
		createdAt: at,
		statusHistory: { pending_at: new Date(at).toISOString() },
	};
}

/** Boot the extension with a captured setInterval and a temp task store. */
function boot(tasks: any[], settingsOverrides: Record<string, unknown> = {}) {
	const cwd = makeTempDir("pitasks-reminder-");
	const storePath = join(cwd, "tasks.json");
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify({
			task_reminder_enabled: true,
			task_reminder_interval_minutes: 10,
			task_stale_in_progress_enabled: false,
			...settingsOverrides,
		}),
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
		reminders: () => sent.filter(m => m.customType === "task-focus-reminder"),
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

describe("#1022 reminder timer wiring", () => {
	it("a freshly created task does not trigger the reminder, a past-interval task does", async () => {
		const fresh = boot([task(1 * MIN)]);
		try {
			fresh.tick();
			assert.equal(fresh.reminders().length, 0);
		} finally {
			await fresh.restore();
		}
		const old = boot([task(60 * MIN)]);
		try {
			old.tick();
			assert.equal(old.reminders().length, 1);
		} finally {
			await old.restore();
		}
	});

	it("does not fire while the agent is busy, then fires on turn_end", async () => {
		const h = boot([task(60 * MIN)]);
		try {
			await h.emit("turn_start");
			h.tick();
			assert.equal(h.reminders().length, 0, "busy agent must suppress the reminder");
			await h.emit("turn_end", { message: { role: "assistant" } });
			h.tick();
			assert.equal(h.reminders().length, 1);
		} finally {
			await h.restore();
		}
	});
});

function inProgressTask(id: string, agoMs: number, assignee: "llm" | "user" = "llm") {
	const at = Date.now() - agoMs;
	return {
		id,
		subject: `Secret task ${id}`,
		description: "",
		status: "in_progress",
		assignee,
		createdAt: at,
		statusHistory: {
			pending_at: new Date(at).toISOString(),
			in_progress_at: new Date(at).toISOString(),
		},
	};
}

describe("#1104 stale in-progress reminder", () => {
	const STALE_MIN = 30;
	const STALE_MS = STALE_MIN * MIN;
	const candidate = { id: "590", status: "in_progress", assignee: "llm", statusHistory: { in_progress_at: new Date(NOW - 33 * MIN).toISOString() } };

	it("selectStaleTasks excludes async-backed, fresh, boundary, and user-assigned tasks; nags finished-job tasks with ids", () => {
		assert.deepEqual(selectStaleTasks([candidate], NOW, STALE_MS, collectActiveAsyncTaskIds([{ status: "running", taskId: "590" }])), []);
		assert.deepEqual(selectStaleTasks([candidate], NOW, STALE_MS, collectActiveAsyncTaskIds([{ status: "queued", taskId: "590" }])), []);

		const finishedIds = collectActiveAsyncTaskIds([
			{ status: "complete", taskId: "590" },
			{ status: "failed", taskId: "590" },
			{ status: "running", taskId: "-1" },
		]);
		const stale = selectStaleTasks([candidate], NOW, STALE_MS, finishedIds);
		assert.equal(stale.length, 1);
		assert.equal(
			staleReminderContent(stale, STALE_MIN),
			"⚠️ You have 1 task(s) stuck in progress (>30m, no running async agent: #590). Check your TaskList and update their status.",
		);

		const freshA = { id: "592", status: "in_progress", assignee: "llm", statusHistory: { in_progress_at: new Date(NOW - 1 * MIN).toISOString() } };
		const boundary = { id: "593", status: "in_progress", assignee: "llm", statusHistory: { in_progress_at: new Date(NOW - STALE_MS).toISOString() } };
		const ownerTask = { id: "594", status: "in_progress", assignee: "user", statusHistory: { in_progress_at: new Date(NOW - 90 * MIN).toISOString() } };
		assert.deepEqual(selectStaleTasks([freshA, boundary, ownerTask], NOW, STALE_MS, new Set()), []);
	});

	it("suppresses the timer nudge while a linked async job runs, then nags with ids once it finishes", async () => {
		const h = boot(
			[inProgressTask("590", 33 * MIN), inProgressTask("592", 1 * MIN)],
			{
				task_reminder_enabled: false,
				task_stale_in_progress_enabled: true,
				task_stale_in_progress_minutes: 30,
			},
		);
		try {
			publishWorkloadSources({
				agents: () => [{ id: "e2e-1", agent: "worker", task: "run e2e", status: "running", startedAt: Date.now() - 33 * MIN, taskId: "590" }],
				crons: () => [],
			});
			h.tick();
			assert.equal(h.reminders().length, 0);
		} finally {
			await h.restore();
		}

		const h2 = boot(
			[
				inProgressTask("590", 33 * MIN, "llm"),
				inProgressTask("592", 1 * MIN, "llm"),
				inProgressTask("593", 45 * MIN, "user"),
			],
			{
				task_reminder_enabled: false,
				task_stale_in_progress_enabled: true,
				task_stale_in_progress_minutes: 30,
			},
		);
		try {
			publishWorkloadSources({
				agents: () => [{ id: "done-1", agent: "worker", task: "finished", status: "complete", startedAt: Date.now() - 33 * MIN, taskId: "590" }],
				crons: () => [],
			});
			h2.tick();
			assert.equal(h2.reminders().length, 1);
			assert.equal(
				h2.reminders()[0].content,
				"⚠️ You have 1 task(s) stuck in progress (>30m, no running async agent: #590). Check your TaskList and update their status.",
			);
			assert.equal(h2.reminders()[0].content.includes("Secret task"), false);
		} finally {
			await h2.restore();
		}
	});
});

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
				task_reminder_enabled: false,
				task_stale_in_progress_enabled: false,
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
