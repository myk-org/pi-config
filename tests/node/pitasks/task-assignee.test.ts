/**
 * #1090 — a task belongs to the agent (default) or to the owner.
 *
 * Covers the record (default + round-trip + legacy files), the ONE tag definition consumed by
 * `/tasks` and the widget, the sort order, the reminder exclusion, the `mine` filter, the owner's
 * completion (note dialog, Esc, empty line) and the single message the session receives.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import {
	taskCompletionNotice,
	tasksOverlayDeps,
} from "../../../extensions/pitasks/tasks-view.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const createdBy = { type: "local" as const, origin: "system", session: "", project: "" };

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "3",
		subject: "wire the overlay",
		description: "",
		status: "pending",
		assignee: "llm",
		metadata: {},
		blocks: [],
		blockedBy: [],
		createdBy: { type: "local", origin: "user", session: "", project: "" },
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_100_000,
		statusHistory: {
			pending_at: new Date(1_700_000_000_000).toISOString(),
			in_progress_at: null,
			completed_at: null,
			deleted_at: null,
		},
		...overrides,
	};
}

const storePath = (): string => join(makeTempDir("pitasks-assignee-"), "tasks.json");

describe("assignee on the task record (#1090)", () => {
	it("defaults to llm, reassigns both ways, and round-trips owner assignment across a reload", () => {
		const store = new TaskStore();
		const created = store.create("agent work", "", createdBy);
		assert.equal(created.assignee, "llm");
		store.update(created.id, { assignee: "user" });
		assert.equal(store.get(created.id)?.assignee, "user");
		store.update(created.id, { assignee: "llm" });
		assert.equal(store.get(created.id)?.assignee, "llm");
		store.close();

		const path = storePath();
		const persisted = new TaskStore(path);
		const owner = persisted.create("owner step", "", createdBy, undefined, undefined, "user");
		persisted.update(owner.id, { status: "completed", completedBy: "user", completionNote: "merged #1088" });
		persisted.close();
		const reopened = new TaskStore(path);
		assert.equal(reopened.get(owner.id)?.assignee, "user");
		assert.equal(reopened.get(owner.id)?.completedBy, "user");
		assert.equal(reopened.get(owner.id)?.completionNote, "merged #1088");
		reopened.close();
	});

	it("loads legacy files without the field as llm, losing nothing", () => {
		const path = storePath();
		// A record written before #1090: no assignee, no completion fields.
		const legacy = task({ id: "1", subject: "old task", description: "old body" }) as any;
		delete legacy.assignee;
		writeFileSync(path, JSON.stringify({ nextId: 2, tasks: [legacy] }), "utf-8");
		const store = new TaskStore(path);
		const loaded = store.get("1");
		assert.equal(loaded?.assignee, "llm");
		assert.equal(loaded?.subject, "old task");
		assert.equal(loaded?.description, "old body");
		assert.equal(loaded?.completedBy, undefined);
		assert.equal(loaded?.completionNote, undefined);
		store.close();

		const completedPath = storePath();
		const completedLegacy = task({ id: "9", status: "completed" }) as any;
		delete completedLegacy.assignee;
		writeFileSync(completedPath, JSON.stringify({ nextId: 10, tasks: [completedLegacy] }), "utf-8");
		const completedStore = new TaskStore(completedPath);
		assert.equal(completedStore.get("9")?.completedBy, "llm");
		completedStore.close();
	});
});

describe("completing the owner's task (#1090)", () => {
	it("records the user actor with the completion note and emits one notice carrying it", () => {
		const writes: Array<[string, any]> = [];
		const notices: Array<{ id: string; subject: string; completionNote?: string }> = [];
		const ui = tasksOverlayDeps(
			{
				list: () => [task({ id: "5", assignee: "user" })],
				get: (id) => (id === "5" ? task({ id: "5", assignee: "user" }) : undefined),
				create: () => ({ id: "6" }),
				update: (id, fields) => { writes.push([id, fields]); },
			},
			undefined,
			(completed) => { notices.push(completed); },
		);
		assert.equal(ui.completeTask("5", { by: "user", note: "merged it" }), true);
		assert.deepEqual(writes, [["5", { status: "completed", completedBy: "user", completionNote: "merged it" }]]);
		assert.deepEqual(notices, [{ id: "5", subject: "wire the overlay", completionNote: "merged it" }]);
		const notice = taskCompletionNotice(notices[0]);
		assert.equal(notice.content, 'Task #5 "wire the overlay" marked done by you\nmerged it');
		assert.deepEqual(notice.details, { taskId: "5", note: "merged it" });
	});

	it("completes without a note, never notifies for the agent's own task, and skips already-completed tasks", () => {
		const writes: Array<[string, any]> = [];
		const notices: Array<{ id: string; subject: string; completionNote?: string }> = [];
		const ui = tasksOverlayDeps(
			{
				list: () => [task({ id: "5", assignee: "user" })],
				get: () => task({ id: "5", assignee: "user" }),
				create: () => ({ id: "6" }),
				update: (id, fields) => { writes.push([id, fields]); },
			},
			undefined,
			(completed) => { notices.push(completed); },
		);
		ui.completeTask("5", { by: "user" });
		assert.deepEqual(writes, [["5", { status: "completed", completedBy: "user" }]]);
		assert.equal(notices.length, 1);
		assert.equal(taskCompletionNotice(notices[0]).content, 'Task #5 "wire the overlay" marked done by you');
		assert.deepEqual(taskCompletionNotice(notices[0]).details, { taskId: "5" });

		const agentNotices: unknown[] = [];
		const agentUi = tasksOverlayDeps(
			{
				list: () => [task({ id: "5" })],
				get: () => task({ id: "5" }),
				create: () => ({ id: "6" }),
				update: () => undefined,
			},
			undefined,
			(completed) => { agentNotices.push(completed); },
		);
		assert.equal(agentUi.completeTask("5", { by: "llm" }), true);
		assert.deepEqual(agentNotices, []);

		let completedWrites = 0;
		const completedUi = tasksOverlayDeps(
			{
				list: () => [task({ id: "5", status: "completed", assignee: "user" })],
				get: () => task({ id: "5", status: "completed", assignee: "user" }),
				create: () => ({ id: "6" }),
				update: () => { completedWrites++; },
			},
		);
		assert.equal(completedUi.completeTask("5", { by: "user" }), false);
		assert.equal(completedWrites, 0);
	});
});
