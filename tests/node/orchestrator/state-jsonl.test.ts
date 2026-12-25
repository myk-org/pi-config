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

// ── 1. Basic read/write ──

// ── 2. Crash recovery ──

// ── 3. Compaction ──

// ── 4. Directory creation ──

// ── 5. parseLastValidLine standalone ──

describe("parseLastValidLine", () => {
  it("returns null for empty string", () => {
    assert.equal(parseLastValidLine(""), null);
  });

  it("parses single valid line", () => {
    assert.deepEqual(parseLastValidLine('{"a":1}\n'), { a: 1 });
  });

  it("returns last valid line when multiple exist", () => {
    const raw = '{"a":1}\n{"a":2}\n{"a":3}\n';
    assert.deepEqual(parseLastValidLine(raw), { a: 3 });
  });

  it("skips trailing empty lines", () => {
    const raw = '{"a":1}\n\n\n';
    assert.deepEqual(parseLastValidLine(raw), { a: 1 });
  });

  it("falls back past truncated last line", () => {
    const raw = '{"a":1}\n{"a":2}\n{"a":3\n';
    assert.deepEqual(parseLastValidLine(raw), { a: 2 });
  });

  it("skips JSON primitives", () => {
    assert.equal(parseLastValidLine('"just a string"\n'), null);
    assert.equal(parseLastValidLine('42\n'), null);
    assert.equal(parseLastValidLine('true\n'), null);
    assert.equal(parseLastValidLine('null\n'), null);
  });

  it("skips JSON arrays", () => {
    assert.equal(parseLastValidLine('[1, 2, 3]\n'), null);
    assert.equal(parseLastValidLine('["a", "b"]\n'), null);
  });

  it("handles multi-line pretty-printed JSON as fallback", () => {
    // Multi-line JSON where NO individual line is valid JSON on its own —
    // only the full content parses. This is what happens when an LLM pretty-prints.
    const raw = '{\n  "entries": [\n    {\n      "category": "lesson",\n      "text": "test"\n    }\n  ]\n}\n';
    const result = parseLastValidLine<{ entries: Array<{ category: string; text: string }> }>(raw);
    assert.ok(result, "Should parse multi-line JSON");
    assert.equal(result!.entries.length, 1);
    assert.equal(result!.entries[0].text, "test");
  });
});

// ── 6. Multiple store instances for same file ──

// ── 7. JsonlAppendLog ──

import { JsonlAppendLog } from "../../../extensions/orchestrator/state-jsonl.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


interface TestLogEntry {
  event: string;
  count: number;
}

describe("JsonlAppendLog basic operations", () => {
  it("readAll returns empty array when file does not exist", () => {
    const log = new JsonlAppendLog<TestLogEntry>(join(tmpDir, "log.jsonl"));
    assert.deepEqual(log.readAll(), []);
  });

  it("append creates file and adds entry with seq and ts", () => {
    const log = new JsonlAppendLog<TestLogEntry>(join(tmpDir, "log.jsonl"));
    log.append({ event: "test", count: 1 });
    const entries = log.readAll();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, "test");
    assert.equal(entries[0].count, 1);
    assert.equal(entries[0].seq, 1);
    assert.ok(entries[0].ts);
  });

  it("multiple appends increment seq", () => {
    const log = new JsonlAppendLog<TestLogEntry>(join(tmpDir, "log.jsonl"));
    log.append({ event: "a", count: 1 });
    log.append({ event: "b", count: 2 });
    log.append({ event: "c", count: 3 });
    const entries = log.readAll();
    assert.equal(entries.length, 3);
    assert.equal(entries[0].seq, 1);
    assert.equal(entries[1].seq, 2);
    assert.equal(entries[2].seq, 3);
    assert.equal(entries[2].event, "c");
  });

  it("exists returns false before write, true after", () => {
    const log = new JsonlAppendLog<TestLogEntry>(join(tmpDir, "log.jsonl"));
    assert.equal(log.exists(), false);
    log.append({ event: "x", count: 0 });
    assert.equal(log.exists(), true);
  });

  it("path getter returns the file path", () => {
    const filePath = join(tmpDir, "my-log.jsonl");
    const log = new JsonlAppendLog<TestLogEntry>(filePath);
    assert.equal(log.path, filePath);
  });
});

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

  it("handles empty file gracefully", () => {
    const filePath = join(tmpDir, "seq-empty.jsonl");
    writeFileSync(filePath, "");
    const log = new JsonlAppendLog<TestLogEntry>(filePath);
    log.append({ event: "first", count: 1 });
    assert.equal(log.readAll()[0].seq, 1);
  });
});

describe("lazy lineCount & multi-line parseLastValidLine (#1227)", () => {
  it("parses pretty-printed JSON with nested object lines via whole-file fallback", () => {
    const pretty = JSON.stringify({ items: [{ a: 1 }], count: 2 }, null, 2);
    assert.deepEqual(parseLastValidLine<{ items: Array<{ a: number }>; count: number }>(pretty), {
      items: [{ a: 1 }],
      count: 2,
    });
  });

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

  it("truncateJsonlFile invokes onError when target cannot be read or written", () => {
    const errors: unknown[] = [];
    const res = truncateJsonlFile(path.join(tmpDir, "missing.jsonl"), 1, 1, 0o600, (err) => errors.push(err));
    assert.equal(res, null);
    assert.equal(errors.length, 1);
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
