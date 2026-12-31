/**
 * Tests for pitasks exported API functions.
 * Run with: npx tsx --test tests/node/pitasks/*.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import pitasks from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import {
} from "../../../extensions/pitasks/reminders.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const localCreatedBy: Task["createdBy"] = { type: "local", origin: "system", session: "", project: "" };

describe("TaskUpdate/TaskBulkUpdate open-task summary (#1340)", () => {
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
