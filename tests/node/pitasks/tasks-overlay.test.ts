import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	TASKS_EMPTY_MESSAGE,
	applyTaskAction,
	bulkTaskCompletionNotice,
	formatTasksPlainText,
	nextTaskStatus,
	planTaskCompose,
	taskComposePrompt,
	tasksOverlayDeps,
	tasksOverlayIntent,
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

describe("start / done task actions", () => {
	const run = (action: "start" | "done", id: string, tasks: Task[]) => {
		const updates: Array<[string, TaskStatus]> = [];
		const outcome = applyTaskAction(action, id, {
			get: (taskId) => tasks.find((t) => t.id === taskId),
			update: (taskId, status) => { updates.push([taskId, status]); },
			onChanged: (taskId) => { updates.push([`changed:${taskId}`, "in_progress"]); },
		});
		return { outcome, updates };
	};

	it("maps every status/action pair and refuses ineligible transitions without writing", () => {
		assert.deepEqual(nextTaskStatus("completed", "done"), { kind: "none" });
		assert.deepEqual(nextTaskStatus("completed", "start"), { kind: "refused" });
		assert.deepEqual(nextTaskStatus("in_progress", "start"), { kind: "none" });
		assert.deepEqual(nextTaskStatus("pending", "start"), { kind: "set", status: "in_progress" });
		assert.deepEqual(nextTaskStatus("pending", "done"), { kind: "set", status: "completed" });

		const blocked = run("start", "3", [task({ status: "pending", blockedBy: ["1"] }), task({ id: "1", status: "pending" })]);
		assert.equal(blocked.outcome, "blocked");
		assert.deepEqual(blocked.updates, []);

		assert.equal(run("start", "3", [task({ status: "pending", blockedBy: ["1"] }), task({ id: "1", status: "completed" })]).outcome, "applied");
		const started = run("start", "3", [task({ id: "3", status: "pending" })]);
		assert.equal(started.outcome, "applied");
		assert.deepEqual(started.updates[0], ["3", "in_progress"]);

		const done = run("done", "3", [task({ id: "3", status: "in_progress" })]);
		assert.equal(done.outcome, "applied");
		assert.deepEqual(done.updates[0], ["3", "completed"]);

		const missing = run("done", "99", [task({ id: "3" })]);
		assert.equal(missing.outcome, "missing");
		assert.deepEqual(missing.updates, []);

		const idempotent = run("done", "3", [task({ id: "3", status: "completed" })]);
		assert.equal(idempotent.outcome, "unchanged");
		assert.deepEqual(idempotent.updates, []);

		const refused = run("start", "3", [task({ id: "3", status: "completed" })]);
		assert.equal(refused.outcome, "refused");
		assert.deepEqual(refused.updates, [], "a refused start must not write");
	});
});

describe("formatTasksPlainText", () => {
	it("renders one line per task with live open-blocker markers, not completed dependencies", () => {
		assert.equal(formatTasksPlainText([]).split("\n")[0], TASKS_EMPTY_MESSAGE);

		const text = formatTasksPlainText([
			task(),
			task({ id: "4", subject: "wait on 3", status: "pending", blockedBy: ["3"] }),
			task({ id: "5", subject: "wait on 4", status: "pending", blockedBy: ["4"] }),
		]);
		assert.deepEqual(text.split("\n"), [
			"◻ #4 [pending] [llm] wait on 3",
			"◻ #5 [pending] [llm] wait on 4 ⛔ blocked",
			"✔ #3 [completed] [llm] wire the overlay",
		]);

		assert.doesNotMatch(
			formatTasksPlainText([task({ blockedBy: ["1"] }), task({ id: "1", status: "completed" })]),
			/⛔/,
		);

		const all = [
			task({ id: "1", status: "pending", assignee: "llm" }),
			task({ id: "2", subject: "merge PR", status: "pending", assignee: "user", blockedBy: ["1"] }),
		];
		const mine = formatTasksPlainText([all[1]], (id) => all.find((t) => t.id === id));
		assert.equal(mine.split("\n")[0], "◻ #2 [pending] [you] merge PR ⛔ blocked");
	});
});

describe("tasksOverlayDeps", () => {
	function deps(store: { list?: () => Task[]; get?: (id: string) => Task | undefined } = {}) {
		const created: string[] = [];
		const updated: Array<[string, string]> = [];
		const ui = tasksOverlayDeps({
			list: store.list ?? (() => []),
			get: store.get ?? (() => undefined),
			create: (subject) => { created.push(subject); return { id: String(created.length) }; },
			update: (id, fields) => { if ("subject" in fields) updated.push([id, fields.subject]); },
		});
		return { ui, created, updated };
	}

	it("maps keys — including Kitty CSI-u — to intents and ignores every other key", () => {
		assert.equal(tasksOverlayIntent("n"), "add");
		assert.equal(tasksOverlayIntent("e"), "edit");
		assert.equal(tasksOverlayIntent("s"), "start");
		assert.equal(tasksOverlayIntent("d"), "done");
		assert.equal(tasksOverlayIntent("u"), "reopen");
		assert.equal(tasksOverlayIntent("\x1b[110;129u"), "add");
		assert.equal(tasksOverlayIntent("\x1b[101u"), "edit");
		assert.equal(tasksOverlayIntent("\x1b[1490::100u"), "done");
		assert.equal(tasksOverlayIntent("\x1b[117u"), "reopen");
		assert.equal(tasksOverlayIntent("\x1b[117;129u"), "reopen");
		assert.equal(tasksOverlayIntent("\x1b[1493::117u"), "reopen");
		for (const key of ["x", "j", "k", "m", "N", "", "U", "\x1b[100;1:3u", "\x1b[117;1:3u"]) {
			assert.equal(tasksOverlayIntent(key), undefined, key);
		}
	});

	it("plans compose input from the prompt prefill: create, rename, and every skip reason", () => {
		assert.deepEqual(taskComposePrompt(), { title: "New task subject", initialValue: "" });
		assert.deepEqual(taskComposePrompt({ id: "3", subject: "wire the overlay" }), {
			title: "Edit #3 subject",
			initialValue: "wire the overlay",
		});

		const { ui, created, updated } = deps({ get: () => task({ id: "3", subject: "wire the overlay" }) });
		const create = planTaskCompose("  ship the overlay  ");
		assert.deepEqual(create, { kind: "create", subject: "ship the overlay" });
		if (create.kind === "create") ui.createTask(create.subject);
		assert.deepEqual(created, ["ship the overlay"]);

		const rename = planTaskCompose("new subject", { id: "3", subject: "old subject" });
		assert.deepEqual(rename, { kind: "rename", id: "3", subject: "new subject" });
		if (rename.kind === "rename") ui.updateTaskSubject(rename.id, rename.subject);
		assert.deepEqual(updated, [["3", "new subject"]]);

		const current = { id: "3", subject: "wire the overlay" };
		assert.deepEqual(planTaskCompose(taskComposePrompt(current).initialValue, current), {
			kind: "skip",
			reason: "unchanged",
		});
		assert.deepEqual(planTaskCompose(undefined), { kind: "skip", reason: "cancelled" });
		assert.deepEqual(planTaskCompose("   ", { id: "3", subject: "old" }), { kind: "skip", reason: "blank" });
		assert.deepEqual(planTaskCompose(" same ", { id: "3", subject: "same" }), { kind: "skip", reason: "unchanged" });
		assert.equal(deps().ui.updateTaskSubject("99", "anything"), false, "a vanished task must not be written");
	});

	it("reads the live store on every call, deletes through the store, and reports unknown ids", () => {
		let tasks = [task({ id: "1" })];
		const live = tasksOverlayDeps({ list: () => tasks, get: () => undefined, create: () => ({ id: "1" }), update: () => undefined });
		assert.equal(live.listTasks().length, 1);
		tasks = [task({ id: "1" }), task({ id: "2" })];
		assert.equal(live.listTasks().length, 2);

		const updates: Array<[string, string]> = [];
		const deleted: string[] = [];
		const del = tasksOverlayDeps(
			{
				list: () => [task({ id: "3" })],
				get: (id) => (id === "3" ? task({ id: "3" }) : undefined),
				create: () => ({ id: "4" }),
				update: (id, fields) => { updates.push([id, "status" in fields ? fields.status : fields.subject]); },
			},
			(id) => { deleted.push(id); },
		);
		assert.equal(del.deleteTask("3"), true);
		assert.deepEqual(updates, [["3", "deleted"]]);
		assert.deepEqual(deleted, ["3"]);

		let writes = 0;
		const unknown = tasksOverlayDeps({ list: () => [], get: () => undefined, create: () => ({ id: "1" }), update: () => { writes++; } });
		assert.equal(unknown.deleteTask("99"), false);
		assert.equal(writes, 0);
	});
});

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

	it("refuses n and e while a selection exists, without opening a dialog", async () => {
		for (const key of ["n", "e"]) {
			const { ctx, notifications, openedCount } = makeTasksCtx([[" ", key, "close"]]);
			const memory = inMemoryStore([task({ id: "3", subject: "wire the overlay" })]);
			await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
			assert.equal(openedCount(), 1, "the list is not re-opened: no dialog ran");
			assert.deepEqual(memory.created, []);
			assert.equal(notifications.length, 1);
			assert.equal(notifications[0].level, "warning");
			assert.match(notifications[0].message, /clear the selection \(Esc\)/);
		}
	});

	it("d bulk-completes LLM-only selection in place with an inline count, without a note dialog", async () => {
		const { ctx, openedCount, notifications, lastFrames } = makeTasksCtx([[" ", "j", " ", "d", "close"]]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "llm", subject: "agent work 1" }),
			task({ id: "2", status: "pending", assignee: "llm", subject: "agent work 2" }),
			task({ id: "3", status: "pending", assignee: "llm", subject: "unselected" }),
		];
		const completed: Array<{ id: string; by: string; note?: string }> = [];
		const deps = tasksOverlayDeps({
			list: () => tasks,
			get: (id) => tasks.find((t) => t.id === id),
			create: () => ({ id: "99" }),
			update: (id, fields) => {
				if ("status" in fields && fields.status === "completed") {
					completed.push({ id, by: fields.completedBy, note: fields.completionNote });
					const target = tasks.find((t) => t.id === id);
					if (target) target.status = "completed";
				}
			},
		});
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1, "LLM-only bulk d completes in place without any prompt dialog");
		assert.deepEqual(completed, [
			{ id: "1", by: "user", note: undefined },
			{ id: "2", by: "user", note: undefined },
		]);
		assert.deepEqual(notifications, [{ message: "completed 2 tasks", level: "info" }]);
		assert.match(lastFrames[0], /ℹ completed 2 tasks/, "inline feedback banner rendered inside overlay");
		assert.doesNotMatch(lastFrames[0], /2 selected/, "bulk d clears multi-selection");
	});

	it("d opens one shared note dialog applying the note to selected user tasks, or completes without one on blank Enter", async () => {
		// Row order from sortTaskRows: #1 (pending, user), #2 (pending, llm), #3 (pending, llm).
		const { ctx, openedCount, notifications, lastFrames } = makeTasksCtx([
			[" ", "j", " ", "d", "verified live in Kitty", "\r", "close"],
		]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "owner work" }),
			task({ id: "2", status: "pending", assignee: "llm", subject: "agent work" }),
			task({ id: "3", status: "pending", assignee: "llm", subject: "unselected" }),
		];
		const completed: Array<{ id: string; by: string; note?: string }> = [];
		const bulkNotices: Array<{ tasks: ReadonlyArray<{ id: string; subject: string }>; note?: string }> = [];
		const deps = tasksOverlayDeps(
			{
				list: () => tasks,
				get: (id) => tasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id, fields) => {
					if ("status" in fields && fields.status === "completed") {
						completed.push({ id, by: fields.completedBy, note: fields.completionNote });
						const target = tasks.find((t) => t.id === id);
						if (target) target.status = "completed";
						return { task: target, changedFields: ["status"], warnings: [] };
					}
					return undefined;
				},
			},
			undefined,
			undefined,
			(batch, note) => { bulkNotices.push({ tasks: batch, note }); return true; },
		);
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1, "list -> in-overlay note input -> back to list in one session");
		assert.deepEqual(completed, [
			{ id: "1", by: "user", note: "verified live in Kitty" },
			{ id: "2", by: "user", note: undefined },
		]);
		assert.deepEqual(bulkNotices, [{ tasks: [{ id: "1", subject: "owner work" }], note: "verified live in Kitty" }]);
		assert.deepEqual(notifications, [{ message: "completed 2 tasks", level: "info" }]);
		assert.match(lastFrames[0], /ℹ completed 2 tasks/, "list shows inline completion banner after note submit");
		assert.doesNotMatch(lastFrames[0], /2 selected/, "list clears selection after completion");

		const { ctx: blankCtx, openedCount: blankOpened } = makeTasksCtx([
			[" ", "j", " ", "d", "\r", "close"],
		]);
		const blankTasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "owner 1" }),
			task({ id: "2", status: "pending", assignee: "user", subject: "owner 2" }),
		];
		const blankCompleted: Array<{ id: string; note?: string }> = [];
		const blankNotices: Array<{ ids: string[]; note?: string }> = [];
		const blankDeps = tasksOverlayDeps(
			{
				list: () => blankTasks,
				get: (id) => blankTasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id, fields) => {
					if ("status" in fields && fields.status === "completed") {
						blankCompleted.push({ id, note: fields.completionNote });
						const target = blankTasks.find((t) => t.id === id);
						if (target) target.status = "completed";
						return { task: target, changedFields: ["status"], warnings: [] };
					}
					return undefined;
				},
			},
			undefined,
			undefined,
			(batch, note) => { blankNotices.push({ ids: batch.map((t) => t.id), note }); return true; },
		);
		await openTasksOverlay(blankCtx, blankDeps);
		assert.equal(blankOpened(), 1);
		assert.deepEqual(blankCompleted, [{ id: "1", note: undefined }, { id: "2", note: undefined }]);
		assert.deepEqual(blankNotices, [{ ids: ["1", "2"], note: undefined }]);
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

	it("bulkTaskCompletionNotice appends a shared note to the combined owner report", () => {
		const combined = bulkTaskCompletionNotice(
			[
				{ id: "1", subject: "first owner step" },
				{ id: "2", subject: "second owner step" },
			],
			"all verified",
		);
		assert.equal(combined.customType, "task-completed-by-user");
		assert.equal(
			combined.content,
			'2 tasks marked done by you:\n- #1 "first owner step"\n- #2 "second owner step"\nall verified',
		);
		assert.deepEqual(combined.details, { taskIds: ["1", "2"], note: "all verified" });
	});

	it("d sends one combined owner notice for multiple selected user tasks (#1391)", async () => {
		const { ctx, openedCount } = makeTasksCtx([[" ", "j", " ", "d", "\r", "close"]]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "first owner step" }),
			task({ id: "2", status: "pending", assignee: "user", subject: "second owner step" }),
		];
		const singleNotices: string[] = [];
		const bulkNotices: Array<ReadonlyArray<{ id: string; subject: string }>> = [];
		const deps = tasksOverlayDeps(
			{
				list: () => tasks,
				get: (id) => tasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id, fields) => {
					const target = tasks.find((t) => t.id === id);
					if (target && "status" in fields && fields.status === "completed") target.status = "completed";
					return { task: target, changedFields: ["status"], warnings: [] };
				},
			},
			undefined,
			(t) => { singleNotices.push(t.id); },
			(batch) => { bulkNotices.push(batch); return true; },
		);
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1);
		assert.deepEqual(singleNotices, [], "bulk d must not fire per-task notices");
		assert.deepEqual(bulkNotices, [[
			{ id: "1", subject: "first owner step" },
			{ id: "2", subject: "second owner step" },
		]]);
		const combined = bulkTaskCompletionNotice(bulkNotices[0]);
		assert.equal(combined.customType, "task-completed-by-user");
		assert.match(combined.content, /2 tasks marked done by you:/);
		assert.match(combined.content, /#1 "first owner step"/);
		assert.match(combined.content, /#2 "second owner step"/);
	});

	it("d surfaces owner-notice submission failure in the inline banner (#1391)", async () => {
		const { ctx, openedCount, notifications, lastFrames } = makeTasksCtx([[" ", "j", " ", "d", "\r", "close"]]);
		const tasks = [
			task({ id: "1", status: "pending", assignee: "user", subject: "owner step" }),
			task({ id: "2", status: "pending", assignee: "llm", subject: "agent step" }),
		];
		const deps = tasksOverlayDeps(
			{
				list: () => tasks,
				get: (id) => tasks.find((t) => t.id === id),
				create: () => ({ id: "99" }),
				update: (id, fields) => {
					const target = tasks.find((t) => t.id === id);
					if (target && "status" in fields && fields.status === "completed") target.status = "completed";
					return { task: target, changedFields: ["status"], warnings: [] };
				},
			},
			undefined,
			undefined,
			() => false,
		);
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].level, "warning");
		assert.match(notifications[0].message, /completed 2 tasks — owner notice failed to submit/);
		assert.match(lastFrames[0], /⚠ completed 2 tasks — owner notice failed to submit/);
	});

	it("d reports a concurrently deleted or throwing task as failed instead of completed (#1391)", async () => {
		const { ctx, openedCount, notifications } = makeTasksCtx([[" ", "j", " ", "d", "\r", "close"]]);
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

	it("d skips already-completed tasks in a mixed selection and no-ops when all are completed", async () => {
		const { ctx, notifications, lastFrames } = makeTasksCtx([[" ", "j", " ", "d", "close"]]);
		const tasks = [
			task({ id: "1", status: "pending" }),
			task({ id: "2", status: "completed" }),
		];
		const completed: string[] = [];
		await openTasksOverlay(ctx, {
			listTasks: () => tasks,
			deleteTask: () => true,
			completeTask: (id) => {
				completed.push(id);
				const target = tasks.find((t) => t.id === id);
				if (target) target.status = "completed";
				return true;
			},
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.deepEqual(completed, ["1"]);
		assert.deepEqual(notifications, [{ message: "completed 1 task (1 already completed)", level: "info" }]);
		assert.match(lastFrames[0], /completed 1 task \(1 already completed\)/);

		const { ctx: allCtx, notifications: allNotifications, lastFrames: allFrames } = makeTasksCtx([[" ", "j", " ", "d", "close"]]);
		let writes = 0;
		await openTasksOverlay(allCtx, {
			listTasks: () => [task({ id: "1", status: "completed" }), task({ id: "2", status: "completed" })],
			deleteTask: () => true,
			completeTask: () => { writes++; return true; },
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.equal(writes, 0);
		assert.deepEqual(allNotifications, [{ message: "All 2 selected tasks are already completed.", level: "info" }]);
		assert.match(allFrames[0], /All 2 selected tasks are already completed\./);
		assert.match(allFrames[0], /2 selected/, "no-op bulk d keeps selection intact");
	});

	it("preserves multi-selection across Enter -> detail -> Esc in openTasksOverlay", async () => {
		const { ctx, openedCount, notifications } = makeTasksCtx([
			[" ", "j", " ", "\r", "\x1b", "d", "close"],
		]);
		const completed: string[] = [];
		await openTasksOverlay(ctx, {
			listTasks: () => [
				task({ id: "1", status: "pending" }),
				task({ id: "2", status: "pending" }),
			],
			deleteTask: () => true,
			completeTask: (id) => { completed.push(id); return true; },
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.equal(openedCount(), 1);
		assert.deepEqual(completed, ["1", "2"]);
		assert.deepEqual(notifications, [{ message: "completed 2 tasks", level: "info" }]);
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

function inMemoryStore(initial: Task[] = []) {
	const tasks = [...initial];
	const created: string[] = [];
	return {
		tasks,
		created,
		store: {
			list: () => tasks,
			get: (id: string) => tasks.find((t) => t.id === id),
			create: (
				subject: string,
				_description?: string,
				_createdBy?: Task["createdBy"],
				_activeForm?: string,
				_metadata?: Record<string, any>,
				assignee: Task["assignee"] = "llm",
			) => {
				created.push(subject);
				const next = task({ id: String(tasks.length + 1), subject, status: "pending", assignee });
				tasks.push(next);
				return { id: next.id };
			},
			update: (id: string, fields: StoreUpdateFields) => {
				const current = tasks.find((t) => t.id === id);
				if (current && fields.status && fields.status !== "deleted") current.status = fields.status;
				if (current && fields.subject) current.subject = fields.subject;
			},
		},
	};
}

describe("openTasksOverlay first task (#1089)", () => {
	it("creates the first task when the board is empty, and a cancel or blank save creates nothing", async () => {
		const { ctx, openedCount, lastFrames } = makeTasksCtx([["\r", "first task", "\r", "\x13", "close"]]);
		const memory = inMemoryStore();
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.deepEqual(memory.created, ["first task"]);
		assert.equal(memory.tasks.length, 1, "the created task is visible on the popped list");
		assert.equal(memory.tasks[0].assignee, "llm");
		assert.equal(openedCount(), 1, "empty-board form and list run in one overlay session");
		assert.match(lastFrames[0], /first task/);

		const { ctx: cancelCtx, openedCount: cancelOpened } = makeTasksCtx([["\x1b"]]);
		const cancelled = inMemoryStore();
		await openTasksOverlay(cancelCtx, tasksOverlayDeps(cancelled.store));
		assert.deepEqual(cancelled.created, []);
		assert.equal(cancelled.tasks.length, 0);
		assert.equal(cancelOpened(), 1, "a cancel closes cleanly and must not loop");

		const { ctx: blankCtx, openedCount: blankOpened, frameLog: blankFrames } = makeTasksCtx([["\x13", "\x1b"]]);
		const blank = inMemoryStore();
		await openTasksOverlay(blankCtx, tasksOverlayDeps(blank.store));
		assert.deepEqual(blank.created, []);
		assert.equal(blankOpened(), 1);
		assert.ok(blankFrames.some((f) => /⚠ Required/.test(f)), "blank Ctrl+S shows inline required error");
	});
});

describe("openTasksOverlay Add form (InOverlayFormView)", () => {
	it("blocks Ctrl+S on blank Subject with ⚠ Required", async () => {
		const { ctx, openedCount, frameLog } = makeTasksCtx([["n", "\x13", "\x1b", "close"]]);
		const memory = inMemoryStore([task({ id: "1", subject: "existing" })]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(openedCount(), 1);
		assert.ok(frameLog.some((f) => /⚠ Required/.test(f)), "blank Subject blocks Ctrl+S with ⚠ Required");
		assert.deepEqual(memory.created, []);
		assert.equal(memory.tasks.length, 1);
	});

	it("creates task after fixing a blank Subject validation error", async () => {
		const { ctx, openedCount, lastFrames, notifications } = makeTasksCtx([
			["n", "\x13", "\r", "ship overlay form", "\r", "\x13", "close"],
		]);
		const memory = inMemoryStore([task({ id: "1", subject: "existing" })]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(openedCount(), 1);
		const created = memory.tasks.find((t) => t.subject === "ship overlay form");
		assert.ok(created, "task created after fixing Subject and pressing Ctrl+S");
		assert.equal(created.assignee, "llm");
		assert.ok(notifications.some((n) => n.message === `Created task #${created.id}.`));
		assert.match(lastFrames[0], /ship overlay form/);

		// With mine: true, default Assignee is "user".
		const { ctx: mineCtx, openedCount: mineOpened } = makeTasksCtx([
			["n", "\x13", "\r", "owner follow-up", "\r", "\x13", "close"],
		]);
		const mineMemory = inMemoryStore([task({ id: "1", subject: "existing", assignee: "user" })]);
		await openTasksOverlay(mineCtx, tasksOverlayDeps(mineMemory.store), { mine: true });
		assert.equal(mineOpened(), 1);
		assert.equal(mineMemory.tasks.find((t) => t.subject === "owner follow-up")?.assignee, "user");
	});

	it("discards typed Subject on Esc without creating a task and returns to the list", async () => {
		const { ctx, openedCount, lastFrames } = makeTasksCtx([
			["n", "\r", "discarded draft", "\r", "\x1b", "close"],
		]);
		const memory = inMemoryStore([task({ id: "1", subject: "keep me" })]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(openedCount(), 1);
		assert.deepEqual(memory.created, []);
		assert.equal(memory.tasks.length, 1);
		assert.match(lastFrames[0], /keep me/);
		assert.doesNotMatch(lastFrames[0], /discarded draft/);
	});

	it("switches Assignee from llm to user (you) and saves via [ Create Task ] row", async () => {
		// Field 0: Subject -> edit & commit; j -> Field 1: Assignee -> Space toggles llm -> user (you);
		// j -> [ Create Task ] action row -> Enter saves and pops back to the list.
		const { ctx, openedCount, frameLog, lastFrames } = makeTasksCtx([
			["n", "\r", "review PR live", "\r", "j", " ", "j", "\r", "close"],
		]);
		const memory = inMemoryStore([task({ id: "1", subject: "agent work", assignee: "llm" })]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(openedCount(), 1);
		assert.ok(frameLog.some((f) => /‹ you ›/.test(f)), "Assignee select shows toggled label `you`");
		assert.ok(frameLog.some((f) => /\[ Create Task \]/.test(f)), "explicit save row rendered");
		const created = memory.tasks.find((t) => t.subject === "review PR live");
		assert.ok(created);
		assert.equal(created.assignee, "user");
		assert.match(lastFrames[0], /\[you\] review PR live/);
	});
});

describe("openTasksOverlay edit prefill (#1089)", () => {
	it("opens the edit input on the current subject, writes nothing when unchanged, and acts on the focused row when nothing is selected", async () => {
		// `e` pushes InOverlayInputView prefilled with the current subject; typing appends to it.
		const { ctx, openedCount } = makeTasksCtx([["e", " x", "\r", "close"]]);
		const memory = inMemoryStore([task({ id: "3", subject: "wire the overlay" })]);
		const updates: Array<[string, string]> = [];
		await openTasksOverlay(ctx, tasksOverlayDeps({
			...memory.store,
			update: (id, fields) => { if ("subject" in fields) updates.push([id, fields.subject]); },
		}));
		assert.equal(openedCount(), 1);
		assert.deepEqual(updates, [["3", "wire the overlay x"]]);

		const { ctx: unchangedCtx, openedCount: unchangedOpened } = makeTasksCtx([["e", "\r", "close"]]);
		const unchanged = inMemoryStore([task({ id: "3", subject: "wire the overlay" })]);
		let writes = 0;
		await openTasksOverlay(unchangedCtx, tasksOverlayDeps({
			...unchanged.store,
			update: () => { writes++; },
		}));
		assert.equal(unchangedOpened(), 1);
		assert.equal(writes, 0);

		const { ctx: focusedCtx, openedCount: focusedOpened, frameLog: focusedFrames } = makeTasksCtx([["e", "\r", "close"]]);
		const focused = inMemoryStore([task({ id: "3", subject: "wire the overlay" })]);
		await openTasksOverlay(focusedCtx, tasksOverlayDeps(focused.store));
		assert.equal(focusedOpened(), 1, "edit view and list stay in one overlay session");
		assert.ok(focusedFrames.some((f) => /Edit #3 subject/.test(f)), "edit input opened for focused row #3");
	});

	it("shows inline error ⚠ Subject cannot be empty on blank submit and cancels on Esc without modifying task", async () => {
		// `e` opens prefilled input -> Ctrl+U clears -> Enter triggers inline validation -> Esc pops back.
		const { ctx, openedCount, frameLog } = makeTasksCtx([["e", "\x15", "\r", "\x1b", "close"]]);
		const memory = inMemoryStore([task({ id: "3", subject: "wire the overlay" })]);
		let writes = 0;
		await openTasksOverlay(ctx, tasksOverlayDeps({
			...memory.store,
			update: () => { writes++; },
		}));
		assert.equal(openedCount(), 1);
		assert.ok(
			frameLog.some((f) => /⚠ Subject cannot be empty/.test(f)),
			"blank subject submit renders inline validation error",
		);
		assert.equal(writes, 0, "Esc cancels without writing");
		assert.equal(memory.tasks[0].subject, "wire the overlay");
	});
});

describe("openTasksOverlay owner completion (#1102)", () => {
	it("reports an already-completed owner task instead of prompting for a note", async () => {
		// `completeTask` returns false for a completed task, so the note the owner typed was dropped.
		const { ctx, notifications, openedCount } = makeTasksCtx([["d", "close"]]);
		const completed: string[] = [];
		await openTasksOverlay(ctx, {
			listTasks: () => [task({ id: "7", status: "completed", assignee: "user" })],
			deleteTask: () => true,
			completeTask: (id) => { completed.push(id); return true; },
			createTask: () => "99",
			updateTaskSubject: () => true,
		});
		assert.equal(openedCount(), 1, "the note dialog must not open");
		assert.deepEqual(completed, []);
		assert.deepEqual(notifications, [{ message: "Task #7 is already completed.", level: "info" }]);
	});
});

/** One owner row and one llm row: deleting the owner's last row empties the `mine` filter only. */
function ownerAndLlmStore() {
	const tasks = [
		task({ id: "1", status: "pending", assignee: "user" }),
		task({ id: "2", status: "pending", assignee: "llm" }),
	];
	const created: string[] = [];
	const deleted: string[] = [];
	const completed: string[] = [];
	const store = {
		list: () => tasks.filter((t) => !deleted.includes(t.id)),
		get: (id: string) => tasks.find((t) => t.id === id),
		create: (subject: string) => { created.push(subject); return { id: "9" }; },
		update: (id: string, fields: StoreUpdateFields) => {
			if (fields.status === "deleted") deleted.push(id);
			if (fields.status === "completed") completed.push(id);
			const current = tasks.find((t) => t.id === id);
			if (current && fields.status && fields.status !== "deleted") current.status = fields.status;
		},
	};
	return { created, deleted, completed, store };
}

describe("openTasksOverlay emptied mine filter (#1102)", () => {
	it("keeps the mine view open after the last owned row is deleted", async () => {
		// Other tasks remain, so the list must stay in its empty filtered state where f and n
		// work; closing it took the terminal back and dropped those keys.
		const { ctx, closeAfterKeys } = makeTasksCtx([["x", "close"]]);
		const memory = ownerAndLlmStore();
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store), { mine: true });
		assert.deepEqual(memory.deleted, ["1"]);
		assert.deepEqual(closeAfterKeys, [2], "the explicit close ended the list, not the delete");
	});
});

describe("openTasksOverlay multi-select start and done (#1392)", () => {
	it("starts the focused and Space-selected pending tasks on s, reporting open blockers", async () => {
		const { ctx, notifications } = makeTasksCtx([[" ", "j", " ", "s", "close"]]);
		const memory = inMemoryStore([
			task({ id: "1", status: "pending" }),
			task({ id: "2", status: "pending" }),
			task({ id: "3", status: "pending" }),
		]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(memory.tasks[0].status, "in_progress");
		assert.equal(memory.tasks[1].status, "in_progress");
		assert.equal(memory.tasks[2].status, "pending");
		assert.match(notifications.at(-1)?.message ?? "", /started 2 tasks/i);

		const { ctx: singleCtx } = makeTasksCtx([["s", "close"]]);
		const single = inMemoryStore([task({ id: "1", status: "pending" })]);
		await openTasksOverlay(singleCtx, tasksOverlayDeps(single.store));
		assert.equal(single.tasks[0].status, "in_progress");

		const { ctx: blockedCtx, notifications: blockedNotifications } = makeTasksCtx([["j", "s", "close"]]);
		const blocked = inMemoryStore([
			task({ id: "1", status: "pending" }),
			task({ id: "2", status: "pending", blockedBy: ["1"] }),
		]);
		await openTasksOverlay(blockedCtx, tasksOverlayDeps(blocked.store));
		assert.equal(blocked.tasks[1].status, "pending");
		assert.match(blockedNotifications.at(-1)?.message ?? "", /open blockers/i);
	});

	it("completes all Space-selected tasks on d, opening one shared note input for user-assigned rows", async () => {
		// selectTaskRows sorts pending rows (#1 user, #3 llm) above in_progress (#2 llm);
		// including a user-assigned task pushes one shared optional-note input (blank Enter skips note).
		const { ctx, openedCount, notifications } = makeTasksCtx([[" ", "j", " ", "d", "\r", "close"]]);
		const memory = inMemoryStore([
			task({ id: "1", status: "pending", assignee: "user" }),
			task({ id: "2", status: "in_progress", assignee: "llm" }),
			task({ id: "3", status: "pending", assignee: "llm" }),
		]);
		await openTasksOverlay(ctx, tasksOverlayDeps(memory.store));
		assert.equal(openedCount(), 1);
		assert.equal(memory.tasks[0].status, "completed");
		assert.equal(memory.tasks[2].status, "completed");
		assert.equal(memory.tasks[1].status, "in_progress");
		assert.match(notifications.at(-1)?.message ?? "", /completed 2 tasks/i);
	});
});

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

	it("bulk-reopens selected non-pending tasks in place, skipping and counting already-pending ones", async () => {
		const store = new TaskStore();
		const t1 = store.create("first", "", localCreator, undefined, undefined, "user");
		const t2 = store.create("second", "", localCreator);
		store.update(t1.id, { status: "in_progress" });
		store.update(t2.id, { status: "completed", completedBy: "user", completionNote: "oops" });

		const { ctx, notifications, lastFrames } = makeTasksCtx([[" ", "j", " ", "u", "close"]]);
		await openTasksOverlay(ctx, tasksOverlayDeps(store));

		assert.equal(store.get(t1.id)?.status, "pending");
		assert.equal(store.get(t2.id)?.status, "pending");
		assert.equal(store.get(t2.id)?.completedBy, undefined);
		assert.equal(store.get(t2.id)?.completionNote, undefined);
		assert.deepEqual(notifications, [{ message: "reopened 2 tasks", level: "info" }]);
		assert.match(lastFrames[0], /ℹ reopened 2 tasks/);
		assert.doesNotMatch(lastFrames[0], /2 selected/, "bulk u clears selection when tasks reopened");

		const mixedStore = new TaskStore();
		const pending = mixedStore.create("already open", "", localCreator);
		const finished = mixedStore.create("finished", "", localCreator);
		mixedStore.update(finished.id, { status: "completed", completedBy: "user" });

		const { ctx: mixedCtx, notifications: mixedNotifications, lastFrames: mixedFrames } = makeTasksCtx([[" ", "j", " ", "u", "close"]]);
		await openTasksOverlay(mixedCtx, tasksOverlayDeps(mixedStore));
		assert.equal(mixedStore.get(pending.id)?.status, "pending");
		assert.equal(mixedStore.get(finished.id)?.status, "pending");
		assert.deepEqual(mixedNotifications, [{ message: "reopened 1 task (1 already pending)", level: "info" }]);
		assert.match(mixedFrames[0], /ℹ reopened 1 task \(1 already pending\)/);
	});

	it("reports unchanged pending tasks without writing, and keeps selection when nothing reopened", async () => {
		let writes = 0;
		const tasks = [task({ id: "4", status: "pending" })];
		const { ctx, notifications, lastFrames } = makeTasksCtx([["u", "close"]]);
		await openTasksOverlay(ctx, tasksOverlayDeps({
			list: () => tasks,
			get: (id) => tasks.find((t) => t.id === id),
			create: () => ({ id: "9" }),
			update: () => { writes++; return undefined; },
		}));
		assert.equal(writes, 0);
		assert.deepEqual(notifications, [{ message: "Task #4 is already pending.", level: "info" }]);
		assert.match(lastFrames[0], /ℹ Task #4 is already pending\./);

		let selectedWrites = 0;
		const selected = [
			task({ id: "1", status: "pending" }),
			task({ id: "2", status: "pending" }),
		];
		const { ctx: selectedCtx, notifications: selectedNotifications, lastFrames: selectedFrames } = makeTasksCtx([[" ", "j", " ", "u", "close"]]);
		await openTasksOverlay(selectedCtx, tasksOverlayDeps({
			list: () => selected,
			get: (id) => selected.find((t) => t.id === id),
			create: () => ({ id: "9" }),
			update: () => { selectedWrites++; return undefined; },
		}));
		assert.equal(selectedWrites, 0);
		assert.deepEqual(selectedNotifications, [{ message: "All 2 selected tasks are already pending.", level: "info" }]);
		assert.match(selectedFrames[0], /2 selected/);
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
