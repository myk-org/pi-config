/**
 * Focused single-behavior unit tests for #1682:
 * Suppress pitasks stale in_progress reminders and pending-only reminders while
 * `hasBusyComsPeers()` on `extensions/shared/session-bridge.ts` returns true,
 * and resume firing normally once `hasBusyComsPeers()` returns false.
 *
 * Run with: npx tsx --test --test-concurrency=4 tests/node/pitasks/coms-busy-reminder-suppression.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	decidePendingReminder,
	shouldFireReminder,
} from "../../../extensions/pitasks/reminders.ts";
import registerPitasks from "../../../extensions/pitasks/index.ts";
import {
	hasBusyComsPeers,
	publishHasBusyComsPeers,
	resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const MIN = 60_000;
const NOW = Date.parse("2026-01-01T12:00:00.000Z");

describe("session-bridge hasBusyComsPeers (#1682)", () => {
	afterEach(() => {
		resetSessionBridge({ all: true });
	});

	it("is strictly session-scoped, fail-soft on error, and cleans up on unregister", () => {
		assert.equal(hasBusyComsPeers("sess-a"), false);
		let busy = true;
		const unreg = publishHasBusyComsPeers(() => busy, "sess-a");
		assert.equal(hasBusyComsPeers("sess-a"), true);
		assert.equal(hasBusyComsPeers("sess-b"), false);

		busy = false;
		assert.equal(hasBusyComsPeers("sess-a"), false);

		unreg();
		assert.equal(hasBusyComsPeers("sess-a"), false);

		publishHasBusyComsPeers(() => {
			throw new Error("boom");
		}, "sess-a");
		assert.equal(hasBusyComsPeers("sess-a"), false);
	});
});

describe("pitasks reminder helpers with busyComsPeers (#1682)", () => {
	it("suppresses decidePendingReminder while busyComsPeers is true", () => {
		const tasks = [{
			status: "pending",
			createdAt: NOW - 30 * MIN,
			statusHistory: { pending_at: new Date(NOW - 30 * MIN).toISOString() },
		}];
		assert.equal(
			decidePendingReminder({
				tasks,
				agentBusy: false,
				busyComsPeers: true,
				lastReminderAt: 0,
				now: NOW,
				threshold: 10 * MIN,
			}).fire,
			false,
		);
		assert.equal(
			decidePendingReminder({
				tasks,
				agentBusy: false,
				busyComsPeers: false,
				lastReminderAt: 0,
				now: NOW,
				threshold: 10 * MIN,
			}).fire,
			true,
		);
	});

	it("suppresses shouldFireReminder while busyComsPeers is true", () => {
		assert.equal(shouldFireReminder(false, 2, true), false);
		assert.equal(shouldFireReminder(false, 2, false), true);
	});
});

function bootPitasks(tasks: any[], settingsOverrides: Record<string, unknown>, sessionId?: string) {
	const cwd = makeTempDir("pitasks-coms-busy-1682-");
	const storePath = join(cwd, "tasks.json");
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify({
			task_reminder_enabled: false,
			task_reminder_interval_minutes: 10,
			task_stale_in_progress_enabled: false,
			task_stale_in_progress_minutes: 30,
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
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_COMS_SUPERVISED_PEER;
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

	const ui = { setWidget() {}, setStatus() {}, notify() {} };
	const ctx = sessionId
		? { cwd, sessionManager: { getSessionId: () => sessionId }, ui }
		: { cwd, ui };
	const emit = async (name: string, event: any = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};

	return {
		emit,
		tick: () => { for (const fn of ticks) fn(); },
		reminders: () => sent.filter((m) => m.customType === "task-focus-reminder"),
		restore: async () => {
			resetSessionBridge({ all: true });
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

describe("pitasks timer suppression while COMS peers are busy (#1682)", () => {
	it("suppresses stale in_progress reminder while hasBusyComsPeers() is true and fires once false", async () => {
		const at = Date.now() - 45 * MIN;
		const sessionId = "sess-stale-1682";
		const h = bootPitasks(
			[{
				id: "1",
				subject: "Track delegated PR",
				description: "",
				status: "in_progress",
				assignee: "llm",
				createdAt: at,
				statusHistory: { pending_at: new Date(at).toISOString(), in_progress_at: new Date(at).toISOString() },
			}],
			{ task_stale_in_progress_enabled: true, task_stale_in_progress_minutes: 30 },
			sessionId,
		);
		try {
			await h.emit("session_start");
			let peersBusy = true;
			publishHasBusyComsPeers(() => peersBusy, sessionId);

			h.tick();
			assert.equal(h.reminders().length, 0, "stale reminder must be suppressed while COMS peers are busy");

			peersBusy = false;
			h.tick();
			assert.equal(h.reminders().length, 1, "stale reminder must fire once COMS peers are no longer busy");
			assert.match(h.reminders()[0].content, /stuck in progress/);
		} finally {
			await h.restore();
		}
	});

	it("suppresses pending-only reminder while hasBusyComsPeers() is true and fires once false", async () => {
		const at = Date.now() - 30 * MIN;
		const sessionId = "sess-pending-1682";
		const h = bootPitasks(
			[{
				id: "1",
				subject: "Follow up after peers finish",
				description: "",
				status: "pending",
				assignee: "llm",
				createdAt: at,
				statusHistory: { pending_at: new Date(at).toISOString() },
			}],
			{ task_reminder_enabled: true, task_reminder_interval_minutes: 10 },
			sessionId,
		);
		try {
			await h.emit("session_start");
			let peersBusy = true;
			publishHasBusyComsPeers(() => peersBusy, sessionId);

			h.tick();
			assert.equal(h.reminders().length, 0, "pending reminder must be suppressed while COMS peers are busy");

			peersBusy = false;
			h.tick();
			assert.equal(h.reminders().length, 1, "pending reminder must fire once COMS peers are no longer busy");
			assert.match(h.reminders()[0].content, /none are in progress/);
		} finally {
			await h.restore();
		}
	});
});
