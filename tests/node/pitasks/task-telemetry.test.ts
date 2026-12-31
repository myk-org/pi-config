/**
 * #1026 — per-turn token telemetry attribution by tool-call task references.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";

import pitasks, {
	setTaskTelemetryActive,
	taskStore,
} from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const createdBy = { type: "local" as const, origin: "system", session: "", project: "" };

function sumTokens(store: TaskStore): { input: number; output: number } {
	let input = 0;
	let output = 0;
	for (const t of store.list()) {
		input += t.telemetry?.inputTokens ?? 0;
		output += t.telemetry?.outputTokens ?? 0;
	}
	return { input, output };
}

function bootTelemetryHarness() {
	const dir = makeTempDir("pitasks-telemetry-");
	const taskPath = join(dir, "tasks.json");
	const prevChild = process.env.PI_SUBAGENT_CHILD;
	const prevPiTasks = process.env.PI_TASKS;
	delete process.env.PI_SUBAGENT_CHILD;
	process.env.PI_TASKS = taskPath;

	const handlers = new Map<string, Function>();
	const tools = new Map<string, any>();
	const api = {
		on(name: string, handler: Function) {
			handlers.set(name, handler);
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		events: { on() { return () => {}; }, emit() {} },
	};
	pitasks(api as any);
	const ctx = {
		ui: { setWidget() {} },
		sessionManager: { getSessionId: () => "telemetry-test" },
	};

	const startInProgress = (subject: string) => {
		const task = taskStore.create(subject, "body", createdBy);
		taskStore.update(task.id, { status: "in_progress" });
		setTaskTelemetryActive(task.id, true);
		return task;
	};

	return {
		ctx,
		startInProgress,
		async sessionStart(reason = "startup") {
			await handlers.get("session_start")!({ reason }, ctx);
		},
		async turnStart() {
			await handlers.get("turn_start")!({}, ctx);
		},
		async toolStart(toolName: string, args: Record<string, unknown>) {
			await handlers.get("tool_execution_start")!({
				type: "tool_execution_start",
				toolCallId: `call-${toolName}`,
				toolName,
				args,
			}, ctx);
		},
		async runTool(toolName: string, args: Record<string, unknown>) {
			const toolCallId = `call-${toolName}`;
			await handlers.get("tool_execution_start")!({
				type: "tool_execution_start",
				toolCallId,
				toolName,
				args,
			}, ctx);
			return tools.get(toolName)!.execute(toolCallId, args);
		},
		async turnEnd(input: number, output: number) {
			await handlers.get("turn_end")!({
				message: { role: "assistant", usage: { input, output } },
			});
		},
		async agentSettled() {
			await handlers.get("agent_settled")!();
		},
		cleanup() {
			handlers.get("session_shutdown")?.();
			if (prevPiTasks === undefined) delete process.env.PI_TASKS;
			else process.env.PI_TASKS = prevPiTasks;
			if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = prevChild;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("#1026 per-turn task token attribution", () => {
	it("splits usage across named in-progress tasks while ignoring ineligible or peer references", async () => {
		const h = bootTelemetryHarness();
		try {
			await h.sessionStart();
			const t1 = h.startInProgress("Task 1");
			const t2 = h.startInProgress("Task 2");
			const t3 = h.startInProgress("Task 3");

			await h.turnStart();
			await h.toolStart("TaskGet", { taskId: t1.id });
			await h.toolStart("subagent", { agent: "worker", task: "run", taskId: t3.id });
			await h.turnEnd(101, 51);

			assert.equal(taskStore.get(t1.id)?.telemetry?.inputTokens, 51);
			assert.equal(taskStore.get(t1.id)?.telemetry?.outputTokens, 26);
			assert.equal(taskStore.get(t2.id)?.telemetry?.inputTokens, 0);
			assert.equal(taskStore.get(t3.id)?.telemetry?.inputTokens, 50);
			assert.equal(taskStore.get(t3.id)?.telemetry?.outputTokens, 25);
			assert.deepEqual(sumTokens(taskStore), { input: 101, output: 51 });
		} finally {
			h.cleanup();
		}

		const h2 = bootTelemetryHarness();
		try {
			await h2.sessionStart();
			const pendingTask = taskStore.create("Pending", "body", createdBy);
			const completedTask = h2.startInProgress("Completed");
			taskStore.update(completedTask.id, { status: "completed" });
			setTaskTelemetryActive(completedTask.id, false);
			const activeA = h2.startInProgress("Active A");
			const activeB = h2.startInProgress("Active B");

			await h2.turnStart();
			await h2.toolStart("TaskGet", { taskId: pendingTask.id });
			await h2.toolStart("TaskGet", { taskId: completedTask.id });
			await h2.toolStart("subagent", { agent: "explorer", task: "inspect", taskId: "-1" });
			await h2.turnEnd(80, 20);

			assert.equal(taskStore.get(pendingTask.id)?.telemetry, undefined);
			assert.equal(taskStore.get(completedTask.id)?.telemetry?.inputTokens, 0);
			assert.equal(taskStore.get(activeA.id)?.telemetry?.inputTokens, 0);
			assert.equal(taskStore.get(activeB.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 0, output: 0 });
		} finally {
			h2.cleanup();
		}

		const h3 = bootTelemetryHarness();
		try {
			await h3.sessionStart();
			const t1 = h3.startInProgress("Task 1");
			const t2 = h3.startInProgress("Task 2");

			await h3.turnStart();
			// Peer snake_case task_id calls must not attribute to local tasks.
			await h3.toolStart("coms_task_update", { target: "peer-worker", task_id: t2.id, status: "completed" });
			await h3.toolStart("coms_task_get", { target: "peer-worker", task_id: t1.id });
			await h3.toolStart("coms_task_delete", { target: "peer-worker", task_id: t2.id });
			await h3.turnEnd(33, 11);

			assert.equal(taskStore.get(t1.id)?.telemetry?.inputTokens, 0);
			assert.equal(taskStore.get(t2.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 0, output: 0 });
		} finally {
			h3.cleanup();
		}
	});

	it("clears task references between turns and on agent_settled after an interrupted turn", async () => {
		const h = bootTelemetryHarness();
		try {
			await h.sessionStart();
			const t1 = h.startInProgress("Task 1");
			const t2 = h.startInProgress("Task 2");

			await h.turnStart();
			await h.toolStart("TaskUpdate", { taskId: t1.id, activeForm: "Step 1" });
			await h.turnEnd(20, 8);

			await h.turnStart();
			await h.toolStart("read", { path: "package.json" });
			await h.turnEnd(50, 12);

			assert.equal(taskStore.get(t1.id)?.telemetry?.inputTokens, 20);
			assert.equal(taskStore.get(t1.id)?.telemetry?.outputTokens, 8);
			assert.equal(taskStore.get(t2.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 20, output: 8 });
		} finally {
			h.cleanup();
		}

		const h2 = bootTelemetryHarness();
		try {
			await h2.sessionStart();
			const t1 = h2.startInProgress("Task 1");
			const t2 = h2.startInProgress("Task 2");

			await h2.turnStart();
			await h2.toolStart("TaskGet", { taskId: t1.id });
			await h2.agentSettled();

			await h2.turnEnd(40, 10);

			assert.equal(taskStore.get(t1.id)?.telemetry?.inputTokens, 0);
			assert.equal(taskStore.get(t2.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 0, output: 0 });
		} finally {
			h2.cleanup();
		}
	});

	it("credits a task completed mid-turn with its endedAt, and does not re-credit it when read later", async () => {
		const h = bootTelemetryHarness();
		try {
			await h.sessionStart();
			const t5 = h.startInProgress("Task 5");
			const t6 = h.startInProgress("Task 6");

			await h.turnStart();
			await h.runTool("TaskUpdate", { taskId: t6.id, status: "completed" });
			await h.turnEnd(90, 30);

			assert.equal(taskStore.get(t6.id)?.status, "completed");
			assert.equal(typeof taskStore.get(t6.id)?.telemetry?.endedAt, "number");
			assert.equal(taskStore.get(t6.id)?.telemetry?.inputTokens, 90);
			assert.equal(taskStore.get(t6.id)?.telemetry?.outputTokens, 30);
			assert.equal(taskStore.get(t5.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 90, output: 30 });

			await h.turnStart();
			await h.runTool("TaskGet", { taskId: t6.id });
			await h.turnEnd(60, 20);

			assert.equal(taskStore.get(t6.id)?.telemetry?.inputTokens, 90);
			assert.equal(taskStore.get(t6.id)?.telemetry?.outputTokens, 30);
			assert.equal(taskStore.get(t5.id)?.telemetry?.inputTokens, 0);
			assert.deepEqual(sumTokens(taskStore), { input: 90, output: 30 });
		} finally {
			h.cleanup();
		}
	});
});
