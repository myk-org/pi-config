/**
 * The helper's promise: a test process leaves nothing behind, including when it exits without
 * reaching `after()` (a killed child, a crash). That path is invisible to a normal suite run, so
 * it is exercised by a child process whose test body creates a dir and calls process.exit() —
 * which skips the harness teardown, leaving the exit handler as the only thing that can clean up.
 *
 * The child registers a real `it()` on purpose: with no test registered the harness runs `after()`
 * at exit anyway, and the assertion would pass with or without the exit handler (verified: it did).
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isOversizedTmpDir,
  makeTempDir,
  MAX_SAFE_TMPDIR_BYTES,
  normalizeTmpEnv,
  resolveTestTmpBase,
} from "./temp-dirs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function runChildExpectingSignal(script: string): string {
  try {
    return execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: HERE,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (e: any) {
    // The child kills itself with SIGTERM: a non-zero status is the expected outcome.
    return String(e?.stdout ?? "").trim();
  }
}

it("removes the run root when a process is terminated by SIGTERM", () => {
  // The child records its run root in a marker file: stdout is not flushed before SIGTERM kills
  // it, and the node:test reporter owns stdout anyway.
  const marker = path.join(os.tmpdir(), `pi-temp-dirs-test-${process.pid}.txt`);
  const script = `
    import { writeFileSync } from "node:fs";
    import { it } from "node:test";
    import { makeTempDir, TEST_RUN_ROOT } from "./temp-dirs.ts";
    it("gets terminated", () => {
      makeTempDir("sigterm-exit-");
      writeFileSync(${JSON.stringify(marker)}, TEST_RUN_ROOT);
      process.kill(process.pid, "SIGTERM");
      setTimeout(() => {}, 1000); // stay alive until the signal lands
    });
  `;
  runChildExpectingSignal(script);
  const runRoot = fs.existsSync(marker) ? fs.readFileSync(marker, "utf-8").trim() : "";
  fs.rmSync(marker, { force: true });
  assert.ok(runRoot.includes("run-"), `child reported its run root: ${runRoot}`);
  assert.equal(fs.existsSync(runRoot), false, "run root must not survive SIGTERM");
});

it("removes the run root when a process exits inside a test, before after()", () => {
  const script = `
    import { it } from "node:test";
    import { makeTempDir, TEST_RUN_ROOT } from "./temp-dirs.ts";
    it("exits hard", () => {
      makeTempDir("abrupt-exit-");
      console.log(TEST_RUN_ROOT);
      process.exit(0);
    });
  `;
  const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: HERE,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const runRoot = out.split("\n").pop() ?? "";
  assert.ok(runRoot.includes("run-"), `child reported its run root: ${out}`);
  assert.equal(fs.existsSync(runRoot), false, "run root must not survive an abrupt exit");
});

it("isOversizedTmpDir flags paths exceeding 70 UTF-8 bytes (#1670)", () => {
  const exact70 = "/tmp/" + "a".repeat(MAX_SAFE_TMPDIR_BYTES - 5);
  const over70 = "/tmp/" + "a".repeat(MAX_SAFE_TMPDIR_BYTES - 4);
  // 36 two-byte UTF-8 chars (72 bytes) + "/tmp/" (5 bytes) = 77 bytes, but only 41 JS chars.
  const utf8Over70 = "/tmp/" + "é".repeat(36);

  assert.equal(Buffer.byteLength(exact70, "utf8"), 70);
  assert.equal(isOversizedTmpDir(exact70), false);
  assert.equal(isOversizedTmpDir(over70), true);
  assert.equal(isOversizedTmpDir(utf8Over70), true);
});

it("resolveTestTmpBase falls back to a per-UID directory under /tmp for oversized TMPDIR (#1670)", () => {
  const exact70 = "/tmp/" + "a".repeat(MAX_SAFE_TMPDIR_BYTES - 5);
  const long85 = "/tmp/" + "b".repeat(80);
  const expectedUidBase =
    typeof process.getuid === "function"
      ? path.join("/tmp", `pi-config-tests-${process.getuid()}`)
      : path.join("/tmp", "pi-config-tests");

  assert.equal(resolveTestTmpBase({}, exact70), path.join(exact70, "pi-config-tests"));
  assert.equal(resolveTestTmpBase({}, long85), expectedUidBase);
});

it("resolveTestTmpBase avoids a shared pi-config-tests directory owned by another UID (#1670)", () => {
  // Keep fixture base <= MAX_SAFE_TMPDIR_BYTES so resolveTestTmpBase exercises UID collision, not length fallback.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "uid-"));
  try {
    const shared = path.join(base, "pi-config-tests");
    fs.mkdirSync(shared, { recursive: true });
    const otherUid = (typeof process.getuid === "function" ? process.getuid() : 1000) + 1;
    assert.equal(resolveTestTmpBase({}, base, otherUid), path.join(base, `pi-config-tests-${otherUid}`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

it("normalizeTmpEnv rewrites oversized TMPDIR/TEMP/TMP to /tmp (#1670)", () => {
  const exact70 = "/tmp/" + "a".repeat(MAX_SAFE_TMPDIR_BYTES - 5);
  const long85 = "/tmp/" + "b".repeat(80);

  const env1: NodeJS.ProcessEnv = { TMPDIR: long85, TEMP: long85, TMP: long85 };
  normalizeTmpEnv(env1);
  assert.equal(env1.TMPDIR, "/tmp");
  assert.equal(env1.TEMP, undefined);
  assert.equal(env1.TMP, undefined);

  const env2: NodeJS.ProcessEnv = { TEMP: long85 };
  normalizeTmpEnv(env2);
  assert.equal(env2.TMPDIR, "/tmp");
  assert.equal(env2.TEMP, undefined);

  const env3: NodeJS.ProcessEnv = { TMPDIR: exact70, TMP: long85 };
  normalizeTmpEnv(env3);
  assert.equal(env3.TMPDIR, exact70);
  assert.equal(env3.TMP, undefined);
});

it("importing temp-dirs under node --import tsx normalizes oversized ambient TMPDIR (#1670)", () => {
  const base = makeTempDir("long-tmpdir-import-");
  const longDir = path.join(base, "a".repeat(45), "b".repeat(45));
  const resultFile = path.join(base, "result.json");
  fs.mkdirSync(longDir, { recursive: true });
  assert.ok(Buffer.byteLength(longDir, "utf8") > 80);

  const script = `
    import fs from "node:fs";
    import os from "node:os";
    import { TEST_RUN_ROOT } from "./temp-dirs.ts";
    fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ tmpdirEnv: process.env.TMPDIR, osTmp: os.tmpdir(), runRoot: TEST_RUN_ROOT }));
  `;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: longDir, TEMP: longDir, TMP: longDir };
  delete childEnv.NODE_TEST_CONTEXT;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: HERE,
    encoding: "utf-8",
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(fs.readFileSync(resultFile, "utf-8")) as {
    tmpdirEnv: string;
    osTmp: string;
    runRoot: string;
  };
  const expectedBase =
    typeof process.getuid === "function"
      ? path.join("/tmp", `pi-config-tests-${process.getuid()}`, "run-")
      : path.join("/tmp", "pi-config-tests", "run-");
  assert.equal(parsed.tmpdirEnv, "/tmp");
  assert.equal(parsed.osTmp, "/tmp");
  assert.ok(parsed.runRoot.startsWith(expectedBase), `expected runRoot under ${expectedBase}, got ${parsed.runRoot}`);
});
