import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	tasksOverlayDeps,
} from "../../../extensions/pitasks/tasks-view.ts";
import type { Task, TaskStatus } from "../../../extensions/pitasks/types.ts";
import { TaskStore } from "../../../extensions/pitasks/task-store.ts";
import { openTasksOverlay } from "../../../extensions/pitasks/tasks-ui.ts";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";

/** The `TaskStore.update` fields these doubles accept (a stand-in store may ignore most of them). */
type StoreUpdateFields = { status?: TaskStatus | "deleted"; subject?: string };

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "3",
		subject: "wire the overlay",
		description: "replace the nested menu",
		status: "completed",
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

describe("openTasksOverlay multi-select (#1087)", () => {
	/** A store whose `status: "deleted"` writes are recorded, so "which ids" is observable. */
	function deleteTracking(initial: Task[]) {
		const deleted: string[] = [];
		const tasks = [...initial];
		return {
			deleted,
			store: {
				list: () => tasks.filter((t) => !deleted.includes(t.id)),
				get: (id: string) => tasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id: string, fields: StoreUpdateFields) => {
					if (fields.status === "deleted") deleted.push(id);
				},
			},
		};
	}

	it("x deletes exactly the selected tasks and notifies once", async () => {
		// Space #1, j, Space #2, j to #3 (not selected), x, then close.
		const { ctx, notifications } = makeTasksCtx([[" ", "j", " ", "j", "x", "close"]]);
		const memory = deleteTracking([
			task({ id: "1", status: "pending" }),
			task({ id: "2", status: "pending" }),
			task({ id: "3", status: "pending" }),
		]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.deepEqual(memory.deleted, ["1", "2"], "the focused-but-unselected #3 is untouched");
		assert.deepEqual(notifications, [{ message: "deleted 2 tasks", level: "info" }]);
	});

	it("names failed deletes and keeps deleting after one throws", async () => {
		const { ctx, notifications } = makeTasksCtx([[" ", "j", " ", "x", "close"]]);
		const deleted: string[] = [];
		const deps = {
			listTasks: () => [task({ id: "1" }), task({ id: "2" })],
			deleteTask: (id: string) => {
				if (id === "1") throw new Error("store is locked");
				deleted.push(id);
				return true;
			},
			createTask: () => "99",
			completeTask: () => true,
			updateTaskSubject: () => true,
		};
		await openTasksOverlay(ctx, deps);
		assert.deepEqual(deleted, ["2"], "the throw did not abort the remaining delete");
		assert.deepEqual(notifications, [
			{ message: "deleted 1 of 2 tasks — failed: #1", level: "warning" },
		]);
	});

	it("d cancels bulk user-task completion on Esc while preserving multi-selection", async () => {
		const { ctx, openedCount, lastFrames, notifications } = makeTasksCtx([
			[" ", "j", " ", "d", "\x1b", "close"],
		]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "owner 1" }),
			task({ id: "2", status: "pending", assignee: "llm", subject: "agent 2" }),
		];
		let writes = 0;
		const deps = tasksOverlayDeps({
			list: () => tasks,
			get: (id) => tasks.find((t) => t.id === id),
			create: () => ({ id: "99" }),
			update: () => { writes++; return undefined; },
		});
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1);
		assert.equal(writes, 0, "Esc cancels without modifying any task");
		assert.deepEqual(notifications, []);
		assert.match(lastFrames[0], /2 selected/, "multi-selection survives Esc cancel");
	});

	it("d reports a concurrently deleted or throwing task as failed instead of completed (#1391)", async () => {
		const { ctx, openedCount, notifications } = makeTasksCtx([["j", " ", "j", " ", "d", "\r", "close"]]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "vanished before lock" }),
			task({ id: "2", status: "pending", assignee: "llm", subject: "still present" }),
		];
		const notifiedBatches: Array<ReadonlyArray<{ id: string; subject: string }>> = [];
		const deps = tasksOverlayDeps(
			{
				list: () => tasks,
				get: (id) => tasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id, fields) => {
					if (id === "1") return { task: undefined, changedFields: [], warnings: [] };
					const target = tasks.find((t) => t.id === id);
					if (target && "status" in fields && fields.status === "completed") target.status = "completed";
					return { task: target, changedFields: ["status"], warnings: [] };
				},
			},
			undefined,
			undefined,
			(batch) => { notifiedBatches.push(batch); return true; },
		);
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1);
		assert.deepEqual(notifiedBatches, [], "deleted user task must not trigger owner notice");
		assert.deepEqual(notifications, [{ message: "completed 1 of 2 tasks — failed: #1", level: "warning" }]);

		const { ctx: throwCtx, openedCount: throwOpened, notifications: throwNotifications } = makeTasksCtx([[" ", "j", " ", "d", "close"]]);
		const throwCompleted: string[] = [];
		await openTasksOverlay(throwCtx, {
			listTasks: () => [task({ id: "1", status: "pending" }), task({ id: "2", status: "pending" })],
			deleteTask: () => true,
			completeTask: (id) => {
				if (id === "1") throw new Error("store locked");
				throwCompleted.push(id);
				return true;
			},
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.equal(throwOpened(), 1);
		assert.deepEqual(throwCompleted, ["2"]);
		assert.deepEqual(throwNotifications, [{ message: "completed 1 of 2 tasks — failed: #1", level: "warning" }]);
	});
});

/**
 * An empty board has no row to press `n` on: `openTasksOverlay` pushes the Add form directly
 * inside the single overlay session (#1089). `ctx.ui.custom` is mocked so the real list overlay
 * and stacked views receive the keystrokes.
 */
function makeTasksCtx(opens: string[][]) {
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	/** Rendered frame of every list that opened — the footer is asserted through what is drawn. */
	const frames: Array<readonly string[]> = [];
	/** Every rendered frame captured across the session (onOpen and before each key). */
	const frameLog: string[] = [];
	/** Last rendered frame of each open before close — captures inline feedback banners. */
	const lastFrames: string[] = [];
	/** How many keys each open had received when it closed — tells a key that closed the list
	 *  in place from one that only redrew it. */
	const closeAfterKeys: number[] = [];
	let opened = 0;
	const custom = (<T,>(factory: FakeCustomFactory<T>) => {
		const idx = opened;
		const keys = opens[idx];
		opened += 1;
		if (!keys) return Promise.resolve(null as never); // a further open: close it
		return fakeCustom(factory, keys, {
			onOpen: (component) => {
				const rendered = component.render?.(100) ?? [];
				frames.push(rendered);
				const joined = rendered.join("\n");
				lastFrames[idx] = joined;
				frameLog.push(joined);
			},
			onKey: (_key, _delivered, component) => {
				const joined = (component.render?.(100) ?? []).join("\n");
				lastFrames[idx] = joined;
				frameLog.push(joined);
			},
			onClose: (delivered) => { closeAfterKeys.push(delivered); },
		});
	}) satisfies ExtensionUIContext["custom"];
	const ctx = fakeCommandCtx({
		notify: (message: string, level?: "info" | "warning" | "error") => { notifications.push({ message, level }); },
		input: async () => undefined,
		custom,
	});
	return { ctx, notifications, openedCount: () => opened, frames, frameLog, lastFrames, closeAfterKeys };
}

describe("openTasksOverlay reopen key u (#1391)", () => {
	const localCreator = { type: "local" as const, origin: "user", session: "", project: "" };

	it("reopens a completed task clearing completion metadata, and an in_progress task back to pending", async () => {
		const store = new TaskStore();
		const created = store.create("owner step", "", localCreator, undefined, undefined, "user");
		store.update(created.id, { status: "completed", completedBy: "user", completionNote: "done earlier" });
		const before = store.get(created.id)!;
		assert.equal(before.completedBy, "user");
		assert.equal(before.completionNote, "done earlier");
		assert.ok(before.statusHistory.completed_at !== null);

		const { ctx, notifications, lastFrames } = makeTasksCtx([["u", "close"]]);
		await openTasksOverlay(ctx, tasksOverlayDeps(store));

		const reopened = store.get(created.id)!;
		assert.equal(reopened.status, "pending");
		assert.equal(reopened.completedBy, undefined);
		assert.equal(reopened.completionNote, undefined);
		assert.equal(reopened.statusHistory.completed_at, null);
		assert.ok(reopened.updatedAt >= before.updatedAt);
		assert.deepEqual(notifications, [{ message: `Reopened #${created.id}.`, level: "info" }]);
		assert.match(lastFrames[0], new RegExp(`ℹ Reopened #${created.id}\\.`));

		const activeStore = new TaskStore();
		const active = activeStore.create("active step", "", localCreator);
		activeStore.update(active.id, { status: "in_progress" });
		const deactivated: string[] = [];
		const { ctx: activeCtx } = makeTasksCtx([["u", "close"]]);
		await openTasksOverlay(activeCtx, tasksOverlayDeps(activeStore, (id) => deactivated.push(id)));
		assert.equal(activeStore.get(active.id)?.status, "pending");
		assert.deepEqual(deactivated, [active.id]);
	});

	it("isolates failures during bulk u while reopening remaining tasks", async () => {
		const reopened: string[] = [];
		const { ctx, notifications } = makeTasksCtx([[" ", "j", " ", "u", "close"]]);
		const tasks = [
			task({ id: "1", status: "completed" }),
			task({ id: "2", status: "completed" }),
		];
		await openTasksOverlay(ctx, {
			listTasks: () => tasks,
			deleteTask: () => true,
			completeTask: () => true,
			reopenTask: (id) => {
				if (id === "1") throw new Error("store locked");
				reopened.push(id);
				return "applied";
			},
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.deepEqual(reopened, ["2"]);
		assert.deepEqual(notifications, [{ message: "reopened 1 of 2 tasks — failed: #1", level: "warning" }]);

		const { ctx: allFailCtx, notifications: allFailNotifications, lastFrames: allFailFrames } = makeTasksCtx([[" ", "j", " ", "u", "close"]]);
		await openTasksOverlay(allFailCtx, {
			listTasks: () => [task({ id: "1", status: "completed" }), task({ id: "2", status: "completed" })],
			deleteTask: () => true,
			completeTask: () => true,
			reopenTask: (id) => {
				if (id === "1") throw new Error("store locked");
				return "missing";
			},
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.deepEqual(allFailNotifications, [{ message: "reopened 0 of 2 tasks — failed: #1, #2", level: "warning" }]);
		assert.match(allFailFrames[0], /2 selected/, "keeps selection when zero tasks reopened");
	});
});
