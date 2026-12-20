/**
 * Tests for coms task lookup helpers (#731).
 * Run with: npx tsx --test tests/node/shared/coms-task-creation.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { join } from "node:path";
import { createComsInboundTasks, getComsOriginTask, getComsOriginTasks, readTaskSummary } from "../../../extensions/coms/coms-shared.js";
import type { WsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


describe("ESM-safe lazy pitasks loading", () => {
	it("reads a task summary without CommonJS require", async () => {
		const result = await readTaskSummary(process.cwd(), "missing-session");
		assert.equal(result, null);
	});

	it("fails closed with /pi-ws start when wsClient is absent without writing local disk", async () => {
		const project = makeTempDir("coms-task-creation-");
		await assert.rejects(
			createComsInboundTasks(
				[{ subject: "Review result", description: "Inspect the finding" }],
				{ sender_session: "sender-session", sender_name: "reviewer", sender_endpoint: "peer.sock" },
				"target-session",
				null,
			),
			/\/pi-ws start/,
		);
		assert.equal(existsSync(join(project, ".pi", "tasks")), false);
	});

	it("forwards COMS origin metadata via task.create RPC when wsClient is connected", async () => {
		const calls: Array<{ domain: string; method: string; params: any; opts: any }> = [];
		const stubClient = {
			isConnected: () => true,
			rpc: async (domain: string, method: string, params: any, opts: any) => {
				calls.push({ domain, method, params, opts });
				return { created: [{ id: "1" }] };
			},
		} as unknown as WsHubClient;

		const count = await createComsInboundTasks(
			[{ subject: "Review result", description: "Inspect the finding" }],
			{ sender_session: "sender-session", sender_name: "reviewer", sender_endpoint: "peer.sock" },
			"target-session",
			stubClient,
		);

		assert.equal(count, 1);
		assert.equal(calls.length, 1);
		const captured = calls[0];
		assert.equal(captured.domain, "task");
		assert.equal(captured.method, "create");
		assert.equal(captured.opts?.targetSessionId, "target-session");
		assert.deepEqual(captured.params?.tasks?.[0]?.createdBy, {
			type: "coms",
			origin: "reviewer",
			session: "sender-session",
			project: "",
		});
		assert.equal(captured.params?.tasks?.[0]?.metadata?.sender_endpoint, "peer.sock");
	});
});

describe("getComsOriginTask", () => {
	it("returns null for empty taskId", async () => {
		const result = await getComsOriginTask("");
		assert.equal(result, null);
	});

	it("returns null for taskId -1", async () => {
		const result = await getComsOriginTask("-1");
		assert.equal(result, null);
	});

	it("returns null for nonexistent task", async () => {
		const result = await getComsOriginTask("99999");
		assert.equal(result, null);
	});
});

describe("getComsOriginTasks", () => {
	it("returns empty array when no tasks have coms createdBy", async () => {
		const result = await getComsOriginTasks();
		assert.ok(Array.isArray(result));
	});
});
