/**
 * Tests for JSONL state persistence module.
 * Run with: npx tsx --test tests/node/orchestrator/state-jsonl.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import fs from "node:fs";
import path from "node:path";
import { parseLastValidLine, truncateJsonlFile, withFileLock } from "../../../extensions/orchestrator/state-jsonl.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = makeTempDir("state-jsonl-test-");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

it("parseLastValidLine finds the last complete object", () => {
  const pretty = JSON.stringify({ items: [{ a: 1 }, { a: 2 }], count: 2 }, null, 2);
  const cases: Array<[string, unknown]> = [
    ["", null],
    ['{"a":1}\n{"a":2}\n\n\n', { a: 2 }],
    ['{"a":1}\n{"a":2}\n{"a":3\n', { a: 2 }],
    ['"just a string"\n', null],
    ["42\n", null],
    ["null\n", null],
    ["[1, 2, 3]\n", null],
    [`${pretty}\n`, JSON.parse(pretty)],
  ];
  for (const [raw, expected] of cases) assert.deepEqual(parseLastValidLine(raw), expected, raw);
});

// ── 7. JsonlAppendLog ──

import { JsonlAppendLog } from "../../../extensions/orchestrator/state-jsonl.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


interface TestLogEntry {
  event: string;
  count: number;
}

describe("JsonlAppendLog size-based truncation", () => {
  it("truncates when file exceeds maxSizeBytes", () => {
    const filePath = join(tmpDir, "big-log.jsonl");
    // Use a very small maxSizeBytes to trigger truncation easily
    const log = new JsonlAppendLog<TestLogEntry>(filePath, {
      maxSizeBytes: 200,
      keepLines: 3,
    });
    // Each entry is ~60 bytes, so 5 entries > 200 bytes
    for (let i = 0; i < 10; i++) {
      log.append({ event: `event-${i}`, count: i });
    }
    const entries = log.readAll();
    assert.ok(entries.length <= 5, `Expected <= 5 entries after truncation, got ${entries.length}`);
    // Last entry should still be present
    const last = entries[entries.length - 1];
    assert.equal(last.event, "event-9");
  });
});

describe("JsonlAppendLog crash recovery", () => {
  it("skips corrupt lines in readAll", () => {
    const filePath = join(tmpDir, "corrupt-log.jsonl");
    writeFileSync(filePath, [
      '{"seq":1,"ts":"2024-01-01","event":"a","count":1}',
      'corrupt line',
      '{"seq":3,"ts":"2024-01-03","event":"c","count":3}',
    ].join("\n") + "\n");
    const log = new JsonlAppendLog<TestLogEntry>(filePath);
    const entries = log.readAll();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event, "a");
    assert.equal(entries[1].event, "c");
  });
});

describe("JsonlAppendLog seq persistence across instances", () => {
  it("new instance continues seq from existing log", () => {
    const filePath = join(tmpDir, "seq-persist.jsonl");
    const log1 = new JsonlAppendLog<TestLogEntry>(filePath);
    log1.append({ event: "a", count: 1 });
    log1.append({ event: "b", count: 2 });
    log1.append({ event: "c", count: 3 });
    assert.equal(log1.readAll().length, 3);
    assert.equal(log1.readAll()[2].seq, 3);

    // Create a new instance (simulates process restart)
    const log2 = new JsonlAppendLog<TestLogEntry>(filePath);
    log2.append({ event: "d", count: 4 });

    const entries = log2.readAll();
    assert.equal(entries.length, 4);
    // seq should continue from 3, not restart at 1
    assert.equal(entries[3].seq, 4);
    assert.equal(entries[3].event, "d");
  });
});

describe("lazy lineCount & multi-line parseLastValidLine (#1227)", () => {
  it("truncateJsonlFile keeps trailing lines when size exceeds threshold", () => {
    const dir = makeTempDir("jsonl-truncate-");
    try {
      const file = path.join(dir, "log.jsonl");
      fs.writeFileSync(file, '{"i":1}\n{"i":2}\n{"i":3}\n{"i":4}\n');
      assert.equal(truncateJsonlFile(file, 10_000, 2), null);
      assert.equal(truncateJsonlFile(file, 10, 2, 0o600), 2);
      assert.equal(fs.readFileSync(file, "utf-8"), '{"i":3}\n{"i":4}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("withFileLock supports reentrant nesting before releasing the lock file", () => {
    const file = path.join(tmpDir, "locked.jsonl");
    const lockFile = file + ".wlock";
    let lockDuringInner = false;
    const ok = withFileLock(file, () => {
      withFileLock(file, () => {
        lockDuringInner = fs.existsSync(lockFile);
      });
      assert.equal(fs.existsSync(lockFile), true);
    });
    assert.equal(ok, true);
    assert.equal(lockDuringInner, true);
    assert.equal(fs.existsSync(lockFile), false);
  });

});
