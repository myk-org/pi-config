import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { join } from "node:path";
import pitasks, {
	setTaskTelemetryActive,
	taskStore,
} from "../../../extensions/pitasks/index.js";
import {
	publishedTaskStore,
	publishedTaskTelemetryActive,
	resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const createdBy = { type: "local" as const, origin: "system", session: "", project: "" };

describe("pitasks telemetry bridge", () => {
	it("attributes a resumed turn only to the task active before shutdown", async () => {
		const child = process.env.PI_SUBAGENT_CHILD;
		const dir = makeTempDir("pitasks-resume-telemetry-");
		const taskPath = join(dir, "tasks.json");
		const piTasks = process.env.PI_TASKS;
		const handlers = new Map<string, Function>();
		delete process.env.PI_SUBAGENT_CHILD;
		process.env.PI_TASKS = taskPath;
		try {
			const api = { on(name: string, handler: Function) { handlers.set(name, handler); }, registerTool() {}, registerCommand() {}, events: { on() { return () => {}; }, emit() {} } };
			pitasks(api as any);
			const context = { ui: { setWidget() {} }, sessionManager: { getSessionId: () => "widget-test" } };
			await handlers.get("session_start")!({ reason: "startup" }, context);
			const active = taskStore.create("Active", "body", createdBy);
			const other = taskStore.create("Other", "body", createdBy);
			taskStore.updateTasks([{ id: active.id, fields: { status: "in_progress" } }, { id: other.id, fields: { status: "in_progress" } }]);
			setTaskTelemetryActive(active.id);
			handlers.get("session_shutdown")!();
			await handlers.get("session_start")!({ reason: "resume" }, context);
			await handlers.get("turn_end")!({ message: { role: "assistant", usage: { input: 7, output: 11 } } });
			assert.deepEqual(taskStore.get(active.id)?.telemetry?.inputTokens, 7);
			assert.deepEqual(taskStore.get(other.id)?.telemetry?.inputTokens, 0);
		} finally {
			handlers.get("session_shutdown")?.();
			if (piTasks === undefined) delete process.env.PI_TASKS;
			else process.env.PI_TASKS = piTasks;
			if (child === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = child;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rekeys task bridges on before_agent_start when a watched session switches", async () => {
		const child = process.env.PI_SUBAGENT_CHILD;
		const piTasks = process.env.PI_TASKS;
		const handlers = new Map<string, Function>();
		delete process.env.PI_SUBAGENT_CHILD;
		process.env.PI_TASKS = "off";
		try {
			const api = { on(name: string, handler: Function) { handlers.set(name, handler); }, registerTool() {}, registerCommand() {}, events: { on() { return () => {}; }, emit() {} } };
			pitasks(api as any);
			await handlers.get("session_start")!({ reason: "startup" }, { ui: { setWidget() {} }, sessionManager: { getSessionId: () => "sess-old" } });
			assert.ok(publishedTaskStore("sess-old"));
			assert.ok(publishedTaskTelemetryActive("sess-old"));

			await handlers.get("before_agent_start")!({}, { ui: { setWidget() {} }, sessionManager: { getSessionId: () => "sess-switched" } });
			assert.equal(publishedTaskStore("sess-old"), null);
			assert.equal(publishedTaskTelemetryActive("sess-old"), null);
			assert.ok(publishedTaskStore("sess-switched"));
			assert.ok(publishedTaskTelemetryActive("sess-switched"));
		} finally {
			handlers.get("session_shutdown")?.();
			resetSessionBridge({ all: true });
			if (piTasks === undefined) delete process.env.PI_TASKS;
			else process.env.PI_TASKS = piTasks;
			if (child === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = child;
		}
	});

	it("never routes session-keyed telemetry into another session's currentWidget", async () => {
		const child = process.env.PI_SUBAGENT_CHILD;
		const piTasks = process.env.PI_TASKS;
		const handlersB = new Map<string, Function>();
		delete process.env.PI_SUBAGENT_CHILD;
		process.env.PI_TASKS = "off";
		try {
			const apiB = { on(name: string, handler: Function) { handlersB.set(name, handler); }, registerTool() {}, registerCommand() {}, events: { on() { return () => {}; }, emit() {} } };
			pitasks(apiB as any);
			await handlersB.get("session_start")!({ reason: "startup" }, { ui: { setWidget() {} }, sessionManager: { getSessionId: () => "sess-b" } });
			const taskB = taskStore.create("Session B task", "body", createdBy);
			taskStore.update(taskB.id, { status: "in_progress" });

			// Session A has no published telemetry callback; calling with "sess-a" must NOT activate Session B's widget.
			setTaskTelemetryActive(taskB.id, true, "sess-a");
			await handlersB.get("turn_end")!({ message: { role: "assistant", usage: { input: 17, output: 23 } } });
			assert.equal(taskStore.get(taskB.id)?.telemetry?.inputTokens ?? 0, 0);
			assert.equal(taskStore.get(taskB.id)?.telemetry?.outputTokens ?? 0, 0);
		} finally {
			handlersB.get("session_shutdown")?.();
			resetSessionBridge({ all: true });
			if (piTasks === undefined) delete process.env.PI_TASKS;
			else process.env.PI_TASKS = piTasks;
			if (child === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = child;
		}
	});
});
