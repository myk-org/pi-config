/**
 * Tests for pitasks exported API functions.
 * Run with: npx tsx --test tests/node/pitasks/*.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pitasks from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import { registerTaskTools } from "../../../extensions/pitasks/task-tools.js";
import {
	pendingReminderContent,
	staleReminderContent,
	shouldFireReminder,
} from "../../../extensions/pitasks/reminders.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const localCreatedBy: Task["createdBy"] = { type: "local", origin: "system", session: "", project: "" };

describe("TaskUpdate/TaskBulkUpdate open-task summary (#1340)", () => {
	function makeTools(store: TaskStore) {
		const tools = new Map<string, any>();
		const pi = { registerTool: (tool: any) => { tools.set(tool.name, tool); } };
		registerTaskTools(pi as any, () => store, { update() {}, setActiveTask() {} } as any);
		return tools;
	}

	it("TaskUpdate appends a 1-line summary of remaining open tasks ordered in_progress then pending", async () => {
		const store = new TaskStore();
		const [t1, t2, t3, t4] = store.createTasks([
			{ subject: "Done step", description: "d", createdBy: localCreatedBy },
			{ subject: "Pending step", description: "d", createdBy: localCreatedBy },
			{ subject: "Active step", description: "d", createdBy: localCreatedBy },
			{ subject: "Owner merge", description: "d", createdBy: localCreatedBy, assignee: "user" },
		]);
		store.update(t3.id, { status: "in_progress" });
		store.update(t2.id, { addBlockedBy: [t3.id] });
		const tools = makeTools(store);

		const res = await tools.get("TaskUpdate").execute("call", { taskId: t1.id, status: "completed" });
		const lines = res.content[0].text.split("\n");
		assert.equal(lines.length, 2);
		assert.equal(lines[0], `Updated task #${t1.id} status`);
		assert.equal(
			lines[1],
			`Open (3): #${t3.id} [in_progress] Active step; #${t2.id} [pending, blocked by #${t3.id}] Pending step; #${t4.id} [pending, you] Owner merge`,
		);
	});

	it("TaskUpdate summary edge cases: completion, deletion, multiline subjects, and the 8-item cap", async () => {
		const store = new TaskStore();
		const t1 = store.create("Only step", "d", localCreatedBy);
		const tools = makeTools(store);
		const res = await tools.get("TaskUpdate").execute("call", { taskId: t1.id, status: "completed" });
		assert.equal(res.content[0].text, `Updated task #${t1.id} status\nAll tasks completed`);

		const store2 = new TaskStore();
		const drop = store2.create("Drop me", "d", localCreatedBy);
		assert.equal(
			(await makeTools(store2).get("TaskUpdate").execute("call", { taskId: drop.id, status: "deleted" })).content[0].text,
			`Updated task #${drop.id} deleted\nNo open tasks`,
		);

		const store3 = new TaskStore();
		const [long, finish] = store3.createTasks([
			{
				subject: "Line one\nline two with a very long subject exceeding forty-eight characters easily",
				description: "d",
				createdBy: localCreatedBy,
			},
			{ subject: "Finish", description: "d", createdBy: localCreatedBy },
		]);
		const lines3 = (await makeTools(store3).get("TaskUpdate").execute("call", { taskId: finish.id, status: "completed" }))
			.content[0].text.split("\n");
		assert.equal(lines3.length, 2);
		assert.equal(lines3[1], `Open (1): #${long.id} [pending] Line one line two with a very long subject exce…`);

		const store4 = new TaskStore();
		const created = store4.createTasks(
			Array.from({ length: 10 }, (_, idx) => ({ subject: `Task ${idx + 1}`, description: "d", createdBy: localCreatedBy })),
		);
		const lines4 = (await makeTools(store4).get("TaskUpdate").execute("call", { taskId: created[9].id, status: "completed" }))
			.content[0].text.split("\n");
		assert.equal(lines4.length, 2);
		assert.match(lines4[1], /^Open \(9\): #1 \[pending\] Task 1; .+; #8 \[pending\] Task 8 \(\+1 more\)$/);
	});

	it("TaskUpdate/TaskBulkUpdate tolerate malformed open tasks with non-string or missing subjects loaded from disk", async () => {
		const dir = makeTempDir("task-summary-malformed-");
		const file = join(dir, "tasks.json");
		writeFileSync(
			file,
			JSON.stringify({
				nextId: 3,
				tasks: [
					{ id: "1", subject: "Normal", description: "d", status: "pending" },
					{ id: "2", subject: 42, description: "d", status: "pending" },
				],
			}),
		);
		const store = new TaskStore(file, { watch: false });
		try {
			const tools = makeTools(store);
			const res = await tools.get("TaskUpdate").execute("call", { taskId: "1", status: "completed" });
			assert.equal(res.content[0].text, "Updated task #1 status\nOpen (1): #2 [pending]");
			const bulk = await tools.get("TaskBulkUpdate").execute("call", { updates: [{ taskId: "1", status: "completed" }] });
			const lines = bulk.content[0].text.split("\n");
			assert.equal(lines[lines.length - 1], "Open (1): #2 [pending]");
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("TaskBulkUpdate appends open-task summary for remaining work and 'All tasks completed' when the batch closes all", async () => {
		const store = new TaskStore();
		const [t1, t2, t3] = store.createTasks([
			{ subject: "First", description: "d", createdBy: localCreatedBy },
			{ subject: "Second", description: "d", createdBy: localCreatedBy },
			{ subject: "Third", description: "d", createdBy: localCreatedBy },
		]);
		const tools = makeTools(store);

		const partial = await tools.get("TaskBulkUpdate").execute("call", {
			updates: [
				{ taskId: t1.id, status: "completed" },
				{ taskId: t2.id, status: "in_progress" },
			],
		});
		const partialLines = partial.content[0].text.split("\n");
		assert.equal(
			partialLines[partialLines.length - 1],
			`Open (2): #${t2.id} [in_progress] Second; #${t3.id} [pending] Third`,
		);

		const done = await tools.get("TaskBulkUpdate").execute("call", {
			updates: [
				{ taskId: t2.id, status: "completed" },
				{ taskId: t3.id, status: "completed" },
			],
		});
		const doneLines = done.content[0].text.split("\n");
		assert.equal(doneLines[doneLines.length - 1], "All tasks completed");
	});

	it("pitasks registers TaskUpdate/TaskBulkUpdate in parent sessions but skips them when PI_SUBAGENT_CHILD=1", () => {
		const parentTools = new Map<string, any>();
		withSubagentChildEnv(undefined, () => {
			pitasks({
				on() {},
				registerTool(tool: any) { parentTools.set(tool.name, tool); },
				registerCommand() {},
				events: { on() { return () => {}; }, emit() {} },
			} as any);
		});
		assert.ok(parentTools.get("TaskUpdate"));
		assert.ok(parentTools.get("TaskBulkUpdate"));

		const childTools = new Map<string, any>();
		withSubagentChildEnv("1", () => {
			pitasks({
				on() {},
				registerTool(tool: any) { childTools.set(tool.name, tool); },
				registerCommand() {},
				events: { on() { return () => {}; }, emit() {} },
			} as any);
		});
		assert.equal(childTools.get("TaskUpdate"), undefined);
		assert.equal(childTools.get("TaskBulkUpdate"), undefined);
	});
});

describe("pitasks exported API pattern", () => {
	it("TaskStore create/get/list/delete round-trips with defaults, unique ids, and metadata merges", () => {
		const store = new TaskStore();
		const t1 = store.create("Task 1", "desc1", localCreatedBy);
		const t2 = store.create("Task 2", "desc2", localCreatedBy);
		assert.equal(t1.subject, "Task 1");
		assert.equal(t1.description, "desc1");
		assert.equal(t1.status, "pending");
		assert.ok(t1.id && t2.id && t1.id !== t2.id);
		assert.equal(store.get(t1.id)?.subject, "Task 1");
		assert.equal(store.list().length, 2);

		const peer = store.create("Peer task", "desc", { type: "coms", origin: "peer-a", session: "sess-1", project: "" });
		assert.equal(peer.createdBy.session, "sess-1");
		assert.equal(peer.createdBy.origin, "peer-a");
		assert.equal(peer.createdBy.type, "coms");

		const meta = store.create("Meta task", "desc", localCreatedBy, undefined, { key1: "a" });
		store.update(meta.id, { metadata: { key2: "b" } });
		assert.equal(store.get(meta.id)?.metadata.key1, "a");
		assert.equal(store.get(meta.id)?.metadata.key2, "b");

		assert.equal(store.delete(t1.id), true);
		assert.equal(store.get(t1.id), undefined);
		assert.equal(store.delete("999"), false);
		const missing = store.update("999", { status: "completed" });
		assert.equal(missing.task, undefined);
		assert.equal(missing.changedFields.length, 0);
	});

	it("TaskStore.update and updateTasks start telemetry for in-progress transitions", () => {
		const store = new TaskStore();
		const task = store.create("Original", "desc", localCreatedBy);
		const pending = store.create("Pending", "desc", localCreatedBy);
		const completed = store.create("Completed", "desc", localCreatedBy);
		const originalNow = Date.now;
		try {
			Date.now = () => 1_000;
			const result = store.update(task.id, { status: "in_progress" });
			assert.equal(result.task?.status, "in_progress");
			assert.deepEqual(result.task?.telemetry, { startedAt: 1_000, inputTokens: 0, outputTokens: 0 });
			assert.ok(result.changedFields.includes("status"));

			store.update(completed.id, { status: "in_progress" });
			Date.now = () => 2_000;
			store.update(completed.id, { status: "completed" });
			Date.now = () => 3_000;
			store.updateTasks([
				{ id: pending.id, fields: { status: "in_progress" } },
				{ id: completed.id, fields: { status: "in_progress" } },
			]);
			assert.deepEqual(store.get(pending.id)?.telemetry, { startedAt: 3_000, inputTokens: 0, outputTokens: 0 });
			assert.deepEqual(store.get(completed.id)?.telemetry, { startedAt: 3_000, inputTokens: 0, outputTokens: 0 });
		} finally {
			Date.now = originalNow;
		}
	});

	it("TaskStore maintains bidirectional blocks links and prunes references on delete/clear (#1173)", () => {
		const store = new TaskStore();
		const [t1, t2, t3] = store.createTasks([
			{ subject: "A", description: "a", createdBy: localCreatedBy },
			{ subject: "B", description: "b", createdBy: localCreatedBy },
			{ subject: "C", description: "c", createdBy: localCreatedBy },
		]);
		store.update(t3.id, { addBlockedBy: [t1.id] });
		assert.deepEqual(store.get(t1.id)?.blocks, [t3.id]);

		const res = store.updateTasks([{ id: t3.id, fields: { blockedBy: [t2.id] } }]);
		assert.equal(res[0].success, true);
		assert.ok(res[0].changedFields?.includes("blockedBy"));
		assert.deepEqual(store.get(t3.id)?.blockedBy, [t2.id]);
		assert.deepEqual(store.get(t1.id)?.blocks, []);
		assert.deepEqual(store.get(t2.id)?.blocks, [t3.id]);

		const delRes = store.updateTasks([
			{ id: t1.id, fields: { status: "deleted" } },
			{ id: "missing", fields: { subject: "nope" } },
		]);
		assert.deepEqual(delRes[0], { id: t1.id, success: true, changedFields: ["deleted"] });
		assert.deepEqual(delRes[1], { id: "missing", success: false });

		const prune = new TaskStore();
		const [p1, p2, p3, p4] = prune.createTasks([
			{ subject: "1", description: "d", createdBy: localCreatedBy },
			{ subject: "2", description: "d", createdBy: localCreatedBy },
			{ subject: "3", description: "d", createdBy: localCreatedBy },
			{ subject: "4", description: "d", createdBy: localCreatedBy },
		]);
		prune.update(p3.id, { addBlockedBy: [p1.id, p2.id] });
		prune.update(p4.id, { addBlockedBy: [p1.id, p3.id] });
		assert.equal(prune.deleteTasks([p1.id, p2.id, "missing"]), 2);
		assert.deepEqual(prune.get(p3.id)?.blockedBy, []);
		assert.deepEqual(prune.get(p4.id)?.blockedBy, [p3.id]);

		const [done, keep] = store.createTasks([
			{ subject: "Done", description: "d", createdBy: localCreatedBy },
			{ subject: "Keep", description: "d", createdBy: localCreatedBy },
		]);
		store.update(keep.id, { blockedBy: [done.id, "missing-id"] });
		store.update(done.id, { status: "completed" });
		assert.equal(store.clearCompleted(), 1);
		assert.deepEqual(store.get(keep.id)?.blockedBy, []);
	});

	it("TaskStore.withLock rolls back in-memory state when an update throws (#1162)", () => {
		const dir = makeTempDir("task-store-rollback-");
		const file = join(dir, "tasks.json");
		const store = new TaskStore(file, { watch: false });
		try {
			const created = store.create("Persisted", "body", localCreatedBy);
			assert.throws(() => {
				store.update(created.id, { status: "in_progress", metadata: null as any });
			}, TypeError);

			assert.equal(store.get(created.id)?.status, "pending");
			const afterFollowUpWrite = store.create("Second", "body", localCreatedBy);
			assert.equal(afterFollowUpWrite.id, "2");
			assert.equal(store.get(created.id)?.status, "pending");
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * Tests for the task-focus reminder logic (Qodo #2, #5).
 *
 * These tests import the REAL exported pure functions from
 * extensions/pitasks/reminders.ts — shouldFireReminder and the content helpers —
 * so production regressions are caught: the agentBusy gate, and GENERIC content
 * that contains the active COUNT but NO task ids or subjects (no leak).
 */
describe("task-focus reminder timer (Qodo #2)", () => {
	it("reminder fires only when the agent is idle with active tasks", () => {
		assert.equal(shouldFireReminder(true, 3), false);
		assert.equal(shouldFireReminder(false, 3), true);
		assert.equal(shouldFireReminder(false, 0), false);
	});

	it("pending and stale reminder contents include the COUNT but stay GENERIC — no subject/id leaked", () => {
		const store = new TaskStore();
		const by = { type: "local" as const, origin: "", session: "s", project: "" };
		store.create("Secret subject ALPHA", "desc", by);
		store.create("Confidential BETA", "desc", by);
		const active = store.list().filter(t => t.status === "pending" || t.status === "in_progress");
		const content = pendingReminderContent(active.length);
		assert.ok(content.includes("2 active task(s)"));
		assert.equal(content.includes("Secret subject ALPHA"), false);
		assert.equal(content.includes("Confidential BETA"), false);
		assert.equal(content.includes("ALPHA"), false);
		assert.equal(content.includes("BETA"), false);

		const stale = staleReminderContent(1);
		assert.ok(stale.includes("1 task(s) stuck in progress"));
		assert.equal(stale.includes("Stuck subject GAMMA"), false);
		assert.equal(stale.includes("GAMMA"), false);
	});
});
