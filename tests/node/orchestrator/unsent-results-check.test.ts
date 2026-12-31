/**
 * The guarded run loads `scripts/fail-on-unsent-results.mjs` into every test process (#2389).
 * Do not import that module here: the import would add the handler that the last test looks for.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withUnsentResultsCheck } from "../../../scripts/run-guarded-tests.mjs";

const CHECK = new URL("../../../scripts/fail-on-unsent-results.mjs", import.meta.url).href;

describe("check for unsent test results in the guarded run (#2389)", () => {
  it("is loaded for each way to start a Node test run", () => {
    const rest = ["--test", "a.test.ts"];
    assert.deepEqual(withUnsentResultsCheck("/usr/bin/node", ["--import", "tsx", ...rest]), ["--import", CHECK, "--import", "tsx", ...rest]);
    assert.deepEqual(withUnsentResultsCheck("node_modules/.bin/tsx", rest), ["--import", CHECK, ...rest]);
    assert.deepEqual(withUnsentResultsCheck("npx", ["tsx", ...rest]), ["tsx", "--import", CHECK, ...rest]);
  });

  it("leaves other commands alone", () => {
    assert.deepEqual(withUnsentResultsCheck("node", ["a.mjs"]), ["a.mjs"]);
    assert.deepEqual(withUnsentResultsCheck("npx", ["vitest", "--test"]), ["vitest", "--test"]);
  });

  it("is active in this test process", { skip: process.env.PI_TEST_ISOLATED !== "1" && "not a guarded run" }, () => {
    assert.ok(process.listeners("exit").some((listener) => listener.name === "failOnUnsent"));
  });
});
