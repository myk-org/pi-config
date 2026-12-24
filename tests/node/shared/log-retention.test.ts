/** Limits for ~/.pi/logs: rotation and the daily sweep (issue #2091). */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { clearLogRotationState, getPiLogPath, readLogLimits, setGlobalSessionId, touchLiveLogs, writeFileLogLine } from "../../../extensions/shared/file-logger.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { parseSize } from "../../../extensions/shared/log-limits.js";
import { readLastLogSweep, runDailyLogSweep, sweepLogs } from "../../../extensions/shared/log-retention.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const DAY = 86_400_000;
const NOW = Date.now();
const ENV = ["PI_LOGS_RETENTION_DAYS", "PI_LOGS_MAX_SIZE", "PI_LOG_MAX_FILE_SIZE"];
const saved = new Map(ENV.map((key) => [key, process.env[key]]));
const OFF = { retentionDays: 0, maxBytes: 0, maxFileBytes: 0 };

let dir: string;
beforeEach(() => {
  dir = makeTempDir("log-retention-");
  clearLogRotationState();
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearLogRotationState();
});

function write(name: string, bytes: number, ageDays: number, fill = "x"): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fill.repeat(bytes));
  const time = new Date(NOW - ageDays * DAY);
  fs.utimesSync(file, time, time);
  return file;
}

describe("log limits", () => {
  it("parses sizes", () => {
    assert.equal(parseSize("1.5G"), 1.5 * 1024 ** 3);
  });

  it("treats invalid values as disabled and reports them", () => {
    process.env.PI_LOGS_RETENTION_DAYS = "two weeks";
    process.env.PI_LOGS_MAX_SIZE = "2Q";
    process.env.PI_LOG_MAX_FILE_SIZE = "-1M";
    assert.deepEqual(readLogLimits(), {
      ...OFF,
      invalid: ["logs_retention_days", "logs_max_size", "log_max_file_size"],
    });
  });
});

describe("log limits from the settings file", () => {
  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
  });

  it("treats null as invalid, not as the default", () => {
    for (const key of ENV) delete process.env[key];
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ logs_retention_days: null, logs_max_size: null, log_max_file_size: null }));
    setGlobalSettingsPath(file);
    clearSettingsCache();
    assert.deepEqual(readLogLimits(), {
      ...OFF,
      invalid: ["logs_retention_days", "logs_max_size", "log_max_file_size"],
    });
  });
});

describe("sweepLogs", () => {
  it("deletes files past the retention age and their empty directories", async () => {
    write("a/old/main.log", 10, 15);
    const recent = write("a/new/main.log", 10, 13);
    await sweepLogs(dir, { ...OFF, retentionDays: 14 }, NOW);
    assert.deepEqual([fs.existsSync(path.join(dir, "a/old")), fs.existsSync(recent)], [false, true]);
  });

  it("keeps an empty logger directory that a daemon created once", async () => {
    write("coms-peers/old.log", 10, 15);
    await sweepLogs(dir, { ...OFF, retentionDays: 14 }, NOW);
    assert.deepEqual(fs.readdirSync(path.join(dir, "coms-peers")), []);
  });

  it("deletes oldest first until the total fits", async () => {
    const oldest = write("a/1.log", 100, 5);
    const middle = write("a/2.log", 100, 4);
    const newest = write("a/3.log", 100, 3);
    await sweepLogs(dir, { ...OFF, maxBytes: 200 }, NOW);
    assert.deepEqual([oldest, middle, newest].map((file) => fs.existsSync(file)), [false, true, true]);
  });

  it("keeps a recently written log and reports the total as over the limit", async () => {
    const live = write("a/live.log", 100, 0);
    const result = await sweepLogs(dir, { ...OFF, maxBytes: 50 }, NOW);
    assert.deepEqual([fs.existsSync(live), result.overLimit], [true, true]);
  });

  it("deletes a recent rotated copy when over the limit", async () => {
    const rotated = write("a/live.log.1", 100, 0);
    await sweepLogs(dir, { ...OFF, maxBytes: 50 }, NOW);
    assert.equal(fs.existsSync(rotated), false);
  });

  it("trims an oversized file in place so an open handle keeps working", async () => {
    const file = write("a/daemon.log", 100, 0);
    const handle = fs.openSync(file, "a");
    try {
      await sweepLogs(dir, { ...OFF, maxFileBytes: 60 }, NOW);
      fs.writeSync(handle, "next");
    } finally {
      fs.closeSync(handle);
    }
    assert.deepEqual([fs.readFileSync(file, "utf-8"), fs.statSync(`${file}.1`).size], ["next", 60]);
  });

  it("loses no line written while a file is trimmed", async () => {
    const file = write("a/daemon.log", 8 * 1024 * 1024, 0);
    const handle = fs.openSync(file, "a");
    let running = true;
    let written = 0;
    const writer = (async () => {
      while (running) {
        fs.writeSync(handle, `line ${written++}\n`);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      await sweepLogs(dir, { ...OFF, maxFileBytes: 4 * 1024 * 1024 }, NOW);
    } finally {
      running = false;
      await writer;
      fs.closeSync(handle);
    }
    const text = fs.readFileSync(`${file}.1`, "utf-8") + fs.readFileSync(file, "utf-8");
    assert.equal(text.replace(/^x+/, ""), Array.from({ length: written }, (_, i) => `line ${i}\n`).join(""));
  });

  it("never follows a symlink out of the directory", async () => {
    const outside = path.join(makeTempDir("log-outside-"), "keep.log");
    fs.writeFileSync(outside, "keep");
    fs.utimesSync(outside, new Date(0), new Date(0));
    fs.symlinkSync(path.dirname(outside), path.join(dir, "linked"));
    fs.symlinkSync(outside, path.join(dir, "linked.log"));
    await sweepLogs(dir, { retentionDays: 1, maxBytes: 1, maxFileBytes: 1 }, NOW);
    assert.equal(fs.readFileSync(outside, "utf-8"), "keep");
  });

  it("leaves files that are not logs alone", async () => {
    const other = write("notes.txt", 10, 100);
    await sweepLogs(dir, { ...OFF, retentionDays: 1 }, NOW);
    assert.equal(fs.existsSync(other), true);
  });
});

describe("runDailyLogSweep", () => {
  it("runs once a day and records the result", async () => {
    write("a/old.log", 10, 100);
    const first = await runDailyLogSweep({ logsDir: dir, now: NOW });
    const second = await runDailyLogSweep({ logsDir: dir, now: NOW + DAY - 1 });
    const third = await runDailyLogSweep({ logsDir: dir, now: NOW + DAY });
    assert.deepEqual([first.status, second.status, third.status], ["swept", "skipped", "swept"]);
    assert.equal((await readLastLogSweep(dir))?.at, NOW + DAY);
  });

  it("does not write its state through a symlink", async () => {
    const outside = path.join(makeTempDir("log-state-"), "keep.json");
    fs.writeFileSync(outside, "keep");
    fs.symlinkSync(outside, path.join(dir, ".sweep.json"));
    write("a/old.log", 10, 100);
    await runDailyLogSweep({ logsDir: dir, now: NOW });
    assert.equal(fs.readFileSync(outside, "utf-8"), "keep");
  });

  it("deletes nothing when every value is invalid", async () => {
    for (const key of ENV) process.env[key] = "oops";
    const old = write("a/old.log", 10, 1000);
    assert.deepEqual(await runDailyLogSweep({ logsDir: dir, now: NOW }), { status: "skipped", reason: "disabled" });
    assert.equal(fs.existsSync(old), true);
  });

  it("refuses a logs directory that is a symlink", async () => {
    const old = write("a/old.log", 10, 1000);
    const link = path.join(makeTempDir("log-link-"), "logs");
    fs.symlinkSync(dir, link);
    await runDailyLogSweep({ logsDir: link, now: NOW });
    assert.equal(fs.existsSync(old), true);
  });
});

describe("log rotation", () => {
  const savedHome = process.env.HOME;
  beforeEach(() => { process.env.HOME = makeTempDir("log-home-"); });
  afterEach(() => { process.env.HOME = savedHome; });

  function writeLines(count: number): string {
    setGlobalSessionId("rotation-test");
    for (let i = 0; i < count; i += 1) writeFileLogLine("rotation-test", `${"y".repeat(99)}\n`);
    return getPiLogPath("rotation-test")!;
  }

  it("keeps the live file under the limit with one old copy", () => {
    process.env.PI_LOG_MAX_FILE_SIZE = "1k";
    const file = writeLines(35);
    assert.ok(fs.statSync(file).size <= 1024);
    assert.ok(fs.statSync(`${file}.1`).size <= 1024);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["main.log", "main.log.1"]);
  });

  it("keeps the log of a live session that has been idle for weeks", async () => {
    const file = writeLines(1);
    fs.utimesSync(file, new Date(0), new Date(0));
    touchLiveLogs();
    await sweepLogs(path.dirname(path.dirname(path.dirname(file))), { retentionDays: 14, maxBytes: 1, maxFileBytes: 0 });
    assert.equal(fs.existsSync(file), true);
  });

  /** A full log with an old copy, while another process holds the rotation claim. */
  function claimedLog(claimedAt: Date): string {
    process.env.PI_LOG_MAX_FILE_SIZE = "1k";
    clearLogRotationState();
    const file = writeLines(10);
    fs.writeFileSync(`${file}.1`, "history");
    fs.writeFileSync(`${file}.rotate`, "");
    fs.utimesSync(`${file}.rotate`, claimedAt, claimedAt);
    return file;
  }

  it("keeps the old copy while another process is rotating", () => {
    const file = claimedLog(new Date());
    writeLines(5);
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "history");
  });

  it("rotates again after a rotating process died", () => {
    const file = claimedLog(new Date(0));
    writeLines(5);
    assert.notEqual(fs.readFileSync(`${file}.1`, "utf-8"), "history");
  });

  it("does not rotate when disabled", () => {
    process.env.PI_LOG_MAX_FILE_SIZE = "0";
    const file = writeLines(35);
    assert.equal(fs.statSync(file).size, 3500);
  });
});
