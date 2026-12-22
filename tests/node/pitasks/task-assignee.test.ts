/**
 * #1090 — a task belongs to the agent (default) or to the owner.
 *
 * Covers the record (default + round-trip + legacy files), the ONE tag definition consumed by
 * `/tasks` and the widget, the sort order, the reminder exclusion, the `mine` filter, the owner's
 * completion (note dialog, Esc, empty line) and the single message the session receives.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { TaskWidget } from "../../../extensions/pitasks/task-widget.js";
import {
	COMPLETION_NOTE_MAX,
	formatTaskRowLine,
	planTaskCompletion,
	selectTaskRows,
	taskAssigneeTag,
	taskCompletionNotice,
	tasksOverlayDeps,
} from "../../../extensions/pitasks/tasks-view.js";
import {
	decidePendingReminder,
	selectActiveTasks,
	selectStaleTasks,
} from "../../../extensions/pitasks/reminders.js";
import { openTasksOverlay } from "../../../extensions/pitasks/tasks-ui.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory, type FakeOverlayComponent } from "../helpers/fake-extension-ctx.js";

const createdBy = { type: "local" as const, origin: "system", session: "", project: "" };
const theme = { fg: (_color: string, text: string) => text, strikethrough: (text: string) => text };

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

describe("the [you] / [llm] tag has one definition (#1090)", () => {
	function renderer(widget: TaskWidget): () => string[] {
		let render: (() => string[]) | undefined;
		widget.setUICtx({
			setWidget(_name: string, value: any) { if (value) render = value({ terminal: { columns: 200 } }, theme).render; },
		});
		widget.update();
		assert.ok(render);
		return render;
	}

	it("names the tags and renders them in the /tasks row", () => {
		assert.equal(taskAssigneeTag({ assignee: "user" }), "[you]");
		assert.equal(taskAssigneeTag({ assignee: "llm" }), "[llm]");
		assert.equal(taskAssigneeTag({}), "[llm]", "a record without the field is the agent's");
		const owner = task({ id: "1", subject: "run the Discord test", assignee: "user" });
		const agent = task({ id: "2", subject: "polish the drilldown", assignee: "llm" });
		assert.equal(formatTaskRowLine(owner), "◻ #1 [pending] [you] run the Discord test");
		assert.equal(formatTaskRowLine(agent), "◻ #2 [pending] [llm] polish the drilldown");
	});

	it("renders the assignee tag in the widget row and adds `· N yours` only when the owner has open work", () => {
		const store = new TaskStore();
		const widget = new TaskWidget(store);
		try {
			const agent = store.create("polish the drilldown", "", createdBy);
			const render = renderer(widget);
			assert.match(render().join("\n"), new RegExp(`#${agent.id} \\[llm\\] polish the drilldown`));
			assert.doesNotMatch(render()[0], /yours/);
			const owner = store.create("run the Discord test", "", createdBy, undefined, undefined, "user");
			assert.match(render().join("\n"), new RegExp(`#${owner.id} \\[you\\] run the Discord test`));
			store.create("owner step", "", createdBy, undefined, undefined, "user");
			assert.match(render()[0], /· 2 yours/);
		} finally {
			widget.dispose();
		}
	});
});

describe("the owner's tasks sort first within a status group (#1090)", () => {
	const rows = (): Task[] => [
		task({ id: "1", status: "pending" }),
		task({ id: "2", status: "pending" }),
		task({ id: "3", status: "pending", assignee: "user" }),
		task({ id: "4", status: "completed", assignee: "user" }),
		task({ id: "5", status: "in_progress" }),
	];

	it("orders selectTaskRows by status group, then owner first, then id", () => {
		assert.deepEqual(selectTaskRows(rows()).map((t) => t.id), ["3", "1", "2", "5", "4"]);
	});
});

describe("the owner's tasks never nag (#1090)", () => {
	const old = new Date(0).toISOString();

	it("excludes user tasks from active and stale reminder selection while keeping the agent's own stale", () => {
		const tasks = [{ status: "pending", assignee: "user", createdAt: 0, statusHistory: { pending_at: old } }];
		assert.deepEqual(selectActiveTasks(tasks).active, []);
		assert.equal(
			decidePendingReminder({ tasks, agentBusy: false, lastReminderAt: 0, now: 10_000_000, threshold: 1_000 }).fire,
			false,
		);

		const stale = [{ status: "in_progress", assignee: "user", statusHistory: { in_progress_at: old } }];
		assert.deepEqual(selectStaleTasks(stale, 10_000_000, 1_000), []);
		// The agent's own task still is stale: the exclusion is the assignee, not the clock.
		const agentTask = [{ status: "in_progress", assignee: "llm", statusHistory: { in_progress_at: old } }];
		assert.equal(selectStaleTasks(agentTask, 10_000_000, 1_000).length, 1);
	});
});

describe("the mine filter (#1090)", () => {
	it("keeps only the owner's rows, sorting them above the agent's in the unfiltered view", () => {
		const tasks = [
			task({ id: "1" }),
			task({ id: "2", assignee: "user" }),
			task({ id: "3", assignee: "user", status: "completed" }),
		];
		assert.deepEqual(selectTaskRows(tasks, { mine: true }).map((t) => t.id), ["2", "3"]);
		assert.deepEqual(selectTaskRows(tasks).map((t) => t.id), ["2", "1", "3"], "the owner's pending row sorts above the agent's");
	});
});

describe("completing the owner's task (#1090)", () => {
	it("plans Esc as skip, blank input as complete, trimmed notes, and bounds note length", () => {
		assert.deepEqual(planTaskCompletion(undefined), { kind: "skip", reason: "cancelled" });
		assert.deepEqual(planTaskCompletion(""), { kind: "complete" });
		assert.deepEqual(planTaskCompletion("   "), { kind: "complete" });
		assert.deepEqual(planTaskCompletion("  merged #1088  "), { kind: "complete", note: "merged #1088" });
		const plan = planTaskCompletion("x".repeat(COMPLETION_NOTE_MAX + 50));
		assert.equal(plan.kind, "complete");
		assert.equal(plan.kind === "complete" ? plan.note?.length : undefined, COMPLETION_NOTE_MAX);
	});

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

/** The real list overlay + the real input dialog receive the mocked keystrokes; each render is
 *  captured so the rows a surface actually shows are assertable. */
function makeTasksCtx(opens: string[][]) {
	let opened = 0;
	const screens: string[] = [];
	const screen = (component: FakeOverlayComponent): void => { screens.push(component.render?.(100).join("\n") ?? ""); };
	const custom = (<T,>(factory: FakeCustomFactory<T>) => {
		const keys = opens[opened];
		opened += 1;
		if (!keys) return Promise.resolve(null as never);
		// A frame per key: the surfaces are asserted through what they draw.
		return fakeCustom(factory, keys, { onOpen: screen, onKey: (_key, _delivered, component) => screen(component) });
	}) satisfies ExtensionUIContext["custom"];
	const ctx = fakeCommandCtx({ notify: () => {}, input: async () => undefined, custom });
	return { ctx, openedCount: () => opened, screens };
}

function completionDeps(assignee: "llm" | "user", onUserCompleted?: (task: any) => void) {
	const writes: Array<[string, any]> = [];
	const tasks = [task({ id: "5", subject: "run the Discord test", assignee })];
	const deps = tasksOverlayDeps(
		{
			list: () => tasks,
			get: (id) => tasks.find((t) => t.id === id),
			create: () => ({ id: "6" }),
			update: (id, fields) => { writes.push([id, fields]); },
		},
		undefined,
		onUserCompleted,
	);
	return { deps, writes, tasks };
}

describe("d in /tasks closes the focused task (#1090)", () => {
	it("keeps an empty mine view navigable back to all rows", async () => {
		const { ctx, screens } = makeTasksCtx([["f", "close"]]);
		const { deps } = completionDeps("llm");
		await openTasksOverlay(ctx, deps, { mine: true });
		assert.match(screens[0], /No tasks assigned to you/);
		assert.match(screens.at(-1) ?? "", /run the Discord test/);
	});

	it("creates a user-assigned task via the in-overlay Add form", async () => {
		// mine: true defaults Assignee to "user".
		const { ctx, openedCount } = makeTasksCtx([["n", "\r", "new owner step", "\r", "\x13", "close"]]);
		const store = new TaskStore();
		store.create("agent step", "", createdBy);
		await openTasksOverlay(ctx, tasksOverlayDeps(store), { mine: true });
		assert.equal(openedCount(), 1);
		assert.equal(store.list().find((t) => t.subject === "new owner step")?.assignee, "user");

		// mine: false defaults Assignee to "llm"; toggling Field 1 switches to "user" ("you").
		const { ctx: toggleCtx, openedCount: toggleOpened } = makeTasksCtx([
			["n", "\r", "toggled owner step", "\r", "j", " ", "\x13", "close"],
		]);
		const toggleStore = new TaskStore();
		toggleStore.create("agent step", "", createdBy);
		await openTasksOverlay(toggleCtx, tasksOverlayDeps(toggleStore));
		assert.equal(toggleOpened(), 1);
		assert.equal(toggleStore.list().find((t) => t.subject === "toggled owner step")?.assignee, "user");
	});

	it("discards Add form on Esc without creating a task", async () => {
		// Esc in nav mode discards the form without creating a task.
		const { ctx: cancelCtx, openedCount: cancelOpened } = makeTasksCtx([["n", "\r", "new step", "\r", "\x1b", "close"]]);
		const cancelStore = new TaskStore();
		cancelStore.create("existing", "", createdBy);
		await openTasksOverlay(cancelCtx, tasksOverlayDeps(cancelStore));
		assert.equal(cancelOpened(), 1);
		assert.equal(cancelStore.list().length, 1);
	});

	it("persists the optional note, completes without one on an empty line, and writes nothing on Esc", async () => {
		const { ctx, openedCount } = makeTasksCtx([["d", "merged #1088", "\r", "close"]]);
		const { deps, writes } = completionDeps("user");
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1, "the note input runs inside the single overlay session");
		assert.deepEqual(writes, [["5", { status: "completed", completedBy: "user", completionNote: "merged #1088" }]]);

		const { ctx: blankCtx, openedCount: blankOpened } = makeTasksCtx([["d", "\r", "close"]]);
		const blank = completionDeps("user");
		await openTasksOverlay(blankCtx, blank.deps);
		assert.equal(blankOpened(), 1);
		assert.deepEqual(blank.writes, [["5", { status: "completed", completedBy: "user" }]]);

		const { ctx: escCtx, openedCount: escOpened } = makeTasksCtx([["d", "\x1b", "close"]]);
		const esc = completionDeps("user");
		await openTasksOverlay(escCtx, esc.deps);
		assert.equal(escOpened(), 1);
		assert.deepEqual(esc.writes, []);
	});

	it("closes the agent's task without a dialog", async () => {
		const { ctx, openedCount } = makeTasksCtx([["d", "close"]]);
		const { deps, writes } = completionDeps("llm");
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1, "no note dialog for the agent's own task");
		assert.deepEqual(writes, [["5", { status: "completed", completedBy: "user" }]]);
	});

	it("shows only the owner's rows when the mine filter is on and restores agent rows when f toggles it off", async () => {
		const tasks = [task({ id: "1", subject: "agent row" }), task({ id: "2", assignee: "user", subject: "owner row" })];
		const deps = {
			listTasks: () => tasks,
			deleteTask: () => true,
			createTask: () => "9",
			updateTaskSubject: () => true,
			completeTask: () => true,
		};
		const { ctx, screens } = makeTasksCtx([["close"]]);
		await openTasksOverlay(ctx, deps, { mine: true });
		assert.match(screens[0], /#2 \[pending\] \[you\] owner row/);
		assert.doesNotMatch(screens[0], /agent row/, "mine hides the agent's rows");

		const { ctx: toggleCtx, screens: toggleScreens } = makeTasksCtx([["f", "close"]]);
		await openTasksOverlay(toggleCtx, deps, { mine: true });
		assert.match(toggleScreens.at(-1) ?? "", /agent row/, "f toggles the filter back to all");
	});

	it("prunes invisible selections when f switches to mine so x deletes the focused row", async () => {
		const deleted: string[] = [];
		let tasks = [
			task({ id: "1", subject: "agent row", assignee: "llm" }),
			task({ id: "2", subject: "owner row", assignee: "user" }),
		];
		const deps = {
			listTasks: () => tasks,
			deleteTask: (id: string) => {
				deleted.push(id);
				tasks = tasks.filter((t) => t.id !== id);
				return true;
			},
			createTask: () => "9",
			updateTaskSubject: () => true,
			completeTask: () => true,
		};
		// Row 0 is #2 ([you]), row 1 is #1 ([llm]); move to #1, Space-select it, press f (mine), then press x.
		const { ctx } = makeTasksCtx([["j", " ", "f", "x", "close"]]);
		await openTasksOverlay(ctx, deps);
		assert.deepEqual(deleted, ["2"]);
	});

	it("shows the unfiltered empty message when all tasks disappear in the all view", async () => {
		let tasks = [task({ id: "1", subject: "last row", assignee: "llm" })];
		const deps = {
			listTasks: () => tasks,
			deleteTask: (id: string) => {
				tasks = tasks.filter((t) => t.id !== id);
				return true;
			},
			createTask: () => "9",
			updateTaskSubject: () => true,
			completeTask: () => true,
		};
		// Enter detail pane, press x to delete the only task (pops back to empty unfiltered list), then close.
		const { ctx, openedCount, screens } = makeTasksCtx([["\r", "x", "close"]]);
		await openTasksOverlay(ctx, deps);
		assert.equal(openedCount(), 1);
		const emptyUnfiltered = screens.at(-1) ?? "";
		assert.match(emptyUnfiltered, /No tasks\. Press n to add\./);
		assert.doesNotMatch(emptyUnfiltered, /assigned to you/);
	});
});

/**
 * The completion event names the task in the log; the owner's note never reaches the sink,
 * because it is their free text and the log is not the place for it.
 */
describe("the completion log carries the id only (#1090)", () => {
	const saved: { home?: string; userProfile?: string; level?: string } = {};
	const secret = "SECRET-OWNER-NOTE-1090"; // pragma: allowlist secret
	let tmpHome: string;

	before(() => {
		saved.home = process.env.HOME;
		saved.userProfile = process.env.USERPROFILE;
		saved.level = process.env.PI_LOG_PITASKS;
		tmpHome = makeTempDir("pitasks-assignee-logs-");
		process.env.HOME = tmpHome;
		process.env.USERPROFILE = tmpHome;
		process.env.PI_LOG_PITASKS = "info";
		setGlobalSessionId("task-assignee-test");
		clearLogLevelCache();
	});

	after(() => {
		if (saved.home === undefined) delete process.env.HOME;
		else process.env.HOME = saved.home;
		if (saved.userProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = saved.userProfile;
		if (saved.level === undefined) delete process.env.PI_LOG_PITASKS;
		else process.env.PI_LOG_PITASKS = saved.level;
		clearLogLevelCache();
	});

	it("logs the completed task id and omits the completion note", () => {
		const { deps } = completionDeps("user");
		deps.completeTask("5", { by: "user", note: secret });
		const path = getPiLogPath("pitasks");
		assert.ok(path, "the pitasks log path must resolve");
		assert.ok(existsSync(path), "the completion must be logged");
		const body = readFileSync(path, "utf-8");
		const line = body.split("\n").find((candidate) => candidate.includes("task_completed"));
		assert.ok(line, "task_completed must be logged");
		const payload = JSON.parse(line.slice(line.indexOf("task_completed") + "task_completed ".length));
		assert.deepEqual(payload, { id: "5" });
		assert.equal(body.includes(secret), false, "the note must never reach the log");
	});
});
