import "../helpers/memory-machine.js";
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HISTORY_MAX_FILE_BYTES,
	HISTORY_PREVIEW_MAX,
	appendHistoryRecord,
	queryHistoryRecords,
	truncatePreview,
	type HistoryRecord,
} from "../../../extensions/coms/coms-history.js";

let dir: string;
let file: string;

const rec = (over: Partial<HistoryRecord> = {}): HistoryRecord => ({
	ts: "2026-04-12T10:00:00.000Z", msg_id: "m1", direction: "out", peer: "alpha", preview: "hello", ...over,
});

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "coms-hist-")); file = join(dir, "history.jsonl"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("coms-history append, query & rotation", () => {
	it("truncates previews, appends fail-soft, filters records (skipping malformed lines), and applies newest-last limits", () => {
		assert.equal(truncatePreview("a\n\tb   c"), "a b c");
		const cappedDefault = truncatePreview("x".repeat(500));
		assert.ok(cappedDefault.endsWith("…") && cappedDefault.length <= HISTORY_PREVIEW_MAX);
		const cappedCustom = truncatePreview("x".repeat(500), 100);
		assert.ok(cappedCustom.endsWith("…") && cappedCustom.length <= 100);
		assert.deepEqual(queryHistoryRecords(join(dir, "nope.jsonl")), []);

		const blocked = join(dir, "not-a-dir");
		writeFileSync(blocked, "x");
		assert.equal(appendHistoryRecord(join(blocked, "h.jsonl"), rec()), false);

		const nested = join(dir, "sub", "history.jsonl");
		assert.equal(appendHistoryRecord(nested, rec({ msg_id: "n1" })), true);

		appendHistoryRecord(file, rec({ msg_id: "m1", peer: "alpha", direction: "out", ts: "2026-01-01T00:00:00.000Z", status: "QUEUED (PRIORITY)", owner: "s-a" }));
		appendFileSync(file, "{broken json\nnull\n123\n[]\n{}\n", "utf-8");
		appendHistoryRecord(file, rec({ msg_id: "m2", peer: "beta", direction: "in", ts: "2026-06-01T00:00:00.000Z", status: "replied", owner: "s-b" }));
		appendHistoryRecord(file, rec({ msg_id: "m3", peer: "alpha", direction: "out", ts: "2026-06-02T00:00:00.000Z", status: "queued (urgent)", owner: "s-a" }));
		appendHistoryRecord(file, rec({ msg_id: "m4", peer: "alpha", direction: "out", ts: "2026-06-03T00:00:00.000Z", status: "Priority QUEUED", owner: "s-a" }));

		assert.deepEqual(queryHistoryRecords(file, { peer: "beta" }).map((r) => r.msg_id), ["m2"]);
		assert.deepEqual(queryHistoryRecords(file, { direction: "in" }).map((r) => r.msg_id), ["m2"]);
		assert.deepEqual(queryHistoryRecords(file, { msg_id: "m3" }).map((r) => r.msg_id), ["m3"]);
		assert.deepEqual(queryHistoryRecords(file, { since: "2026-06-02T00:00:00.000Z" }).map((r) => r.msg_id), ["m3", "m4"]);
		assert.deepEqual(queryHistoryRecords(file, { owner: "s-b" }).map((r) => r.msg_id), ["m2"]);
		assert.deepEqual(queryHistoryRecords(file, { status: "QuEuEd", limit: 2.7 }).map((r) => r.msg_id), ["m3", "m4"]);
	});

	it("rotates over-large history files keeping newest complete lines", () => {
		const big = "x".repeat(2000);
		let seedCount = 0;
		while (!statSync(file, { throwIfNoEntry: false }) || statSync(file).size <= HISTORY_MAX_FILE_BYTES) {
			appendFileSync(file, `${JSON.stringify(rec({ msg_id: `seed-${seedCount++}`, preview: big }))}\n`, "utf-8");
		}
		const sizeBefore = statSync(file).size;
		assert.equal(appendHistoryRecord(file, rec({ msg_id: "after-rotate" })), true);
		const ids = queryHistoryRecords(file, { limit: HISTORY_MAX_FILE_BYTES }).map((r) => r.msg_id);
		assert.ok(ids.includes("after-rotate") && ids.includes(`seed-${seedCount - 1}`) && !ids.includes("seed-0"));
		assert.ok(statSync(file).size < sizeBefore);
	});
});
