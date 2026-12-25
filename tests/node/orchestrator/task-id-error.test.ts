/**
 * Task-id rejection message (issue #1016).
 *
 * `validateTaskId` is the guard for every spawn: reject an id the store does not know,
 * exempt the `-1` read-only sentinel, and stay silent when the id resolves.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { registerSubagentTool, validateTaskId } from "../../../extensions/orchestrator/subagent-tool.ts";
import { publishTaskStore, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

/** A published store with one task; the guard reads it through the same bridge the tool does. */
function storeWith(assignee: string) {
	const task = { id: "7", subject: "Fix the parser", status: "pending", assignee };
	return { get: (id: string) => (id === "7" ? task : undefined), list: () => [task, { ...task, id: "6", status: "completed" }] };
}

describe("validateTaskId owner tasks (#1102)", () => {
	afterEach(() => {
		resetSessionBridge({ all: true });
	});

	it("refuses a task assigned to the owner", async () => {
		// The lifecycle helpers never start or complete an owner task, so a spawn on it did the
		// owner's step and then left the task untouched with no error delivered.
		publishTaskStore(() => storeWith("user"));
		const message = await validateTaskId("7", "/tmp");
		assert.match(message ?? "", /assigned to the user \(assignee="user"\)/);
		assert.match(message ?? "", /agents cannot start or complete it/);
	});

	it("accepts an llm-assigned task", async () => {
		publishTaskStore(() => storeWith("llm"));
		assert.equal(await validateTaskId("7", "/tmp"), null);
	});

	it("reports an unknown id with the tasks an agent can take", async () => {
		publishTaskStore(() => storeWith("llm"));
		assert.equal(await validateTaskId("8", "/tmp"), "Task #8 not found. Open tasks: #7 Fix the parser. Use one of them, or leave taskId out.");
		publishTaskStore(() => storeWith("user"));
		assert.match((await validateTaskId("8", "/tmp")) ?? "", /no open tasks/);
		assert.equal(await validateTaskId("-1", "/tmp"), null);
	});
});

/**
 * The sync entry points (single / parallel / chain) must refuse an owner task too: their lifecycle
 * helpers skip it, so a sync spawn would do the owner's step and leave the task untouched (#1102).
 * `process.argv[1]` points at a script that exits immediately, so a regression that loses the
 * guard finishes fast instead of launching a real agent.
 */
function syncHarness() {
	const cwd = makeTempDir("sync-task-guard-");
	const childScript = join(cwd, "child.cjs");
	writeFileSync(childScript, "process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ran' }] } }) + '\\n');\n");
	const previousArgv1 = process.argv[1];
	process.argv[1] = childScript;

	let tool: any;
	const pi = {
		registerTool(definition: any) {
			tool = definition;
		},
		registerCommand() {},
		on() {},
		sendMessage() {},
		events: { on() {}, emit() {} },
	} as any;
	withSubagentChildEnv(undefined, () => {
		registerSubagentTool(pi, () => ({ id: "async-job" }), () => ({ killed: [], errors: [] }));
	});
	assert.ok(tool, "the subagent tool must register");

	const ctx = {
		cwd,
		hasUI: false,
		model: { id: "claude-sonnet-4-5", provider: "anthropic" },
		ui: { theme: { fg: (_: string, value: string) => value, bold: (value: string) => value }, notify() {}, setWorkingMessage() {}, setStatus() {}, confirm: async () => true },
		sessionManager: { getSessionId: () => "sess-sync-guard" },
	};

	return {
		run: (params: Record<string, unknown>) =>
			tool.execute("call-sync", { confirmProjectAgents: false, ...params }, new AbortController().signal, undefined, ctx),
		restore: () => {
			process.argv[1] = previousArgv1;
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}

describe("sync subagent owner-task guard (#1102)", { concurrency: false }, () => {
	afterEach(() => {
		resetSessionBridge({ all: true });
	});

	it("refuses a sync single call on an owner task", async () => {
		publishTaskStore(() => storeWith("user"), "sess-sync-guard");
		const h = syncHarness();
		try {
			const result = await h.run({ agent: "worker", task: "do the owner step", cwd: process.cwd(), taskId: "7" });
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /assigned to the user/);
		} finally {
			h.restore();
		}
	});

	it("refuses a sync parallel call on an owner task", async () => {
		publishTaskStore(() => storeWith("user"), "sess-sync-guard");
		const h = syncHarness();
		try {
			const result = await h.run({
				tasks: [{ agent: "worker", task: "parallel owner work", cwd: process.cwd(), taskId: "7" }],
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /assigned to the user/);
		} finally {
			h.restore();
		}
	});

	it("refuses a sync chain call on an owner task", async () => {
		publishTaskStore(() => storeWith("user"), "sess-sync-guard");
		const h = syncHarness();
		try {
			const result = await h.run({
				chain: [{ agent: "worker", task: "chain owner work", cwd: process.cwd(), taskId: "7" }],
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /assigned to the user/);
		} finally {
			h.restore();
		}
	});
});
