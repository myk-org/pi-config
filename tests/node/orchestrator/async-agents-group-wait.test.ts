/**
 * Tests for waitForResultFiles — the shared helper used by deliverJobResult
 * to wait for a job's missing async result file before delivering it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { waitForResultFiles } from "../../../extensions/orchestrator/async-wait.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("waitForResultFiles", () => {
	let tmp: string;

	it("waits for file that appears after a delay", async () => {
		tmp = makeTempDir("async-group-wait-");
		setTimeout(() => {
			writeFileSync(join(tmp, "delayed.json"), "{}");
		}, 300);
		const found = await waitForResultFiles(tmp, ["delayed"], 2000);
		assert.equal(found.size, 1);
		assert.ok(found.has("delayed"));
		rmSync(tmp, { recursive: true, force: true });
	});

	it("returns partial results when deadline expires", async () => {
		tmp = makeTempDir("async-group-wait-");
		writeFileSync(join(tmp, "exists.json"), "{}");
		const found = await waitForResultFiles(tmp, ["exists", "missing"], 500);
		assert.equal(found.size, 1);
		assert.ok(found.has("exists"));
		assert.ok(!found.has("missing"));
		rmSync(tmp, { recursive: true, force: true });
	});
});
