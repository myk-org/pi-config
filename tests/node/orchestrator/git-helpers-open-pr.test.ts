/**
 * Tests for open-PR parsing / cache helpers used by the status line.
 * Run with: npx tsx --test tests/node/orchestrator/git-helpers-open-pr.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  parseOpenPrJson,
} from "../../../extensions/orchestrator/git-helpers.js";

function openPrJson(
  number: number,
  url = `https://github.com/org/repo/pull/${number}`,
  state = "OPEN",
): string {
  return JSON.stringify({ number, url, state });
}

describe("parseOpenPrJson", () => {

  it("returns null for closed or merged state", () => {
    assert.equal(
      parseOpenPrJson(openPrJson(1, "https://github.com/org/repo/pull/1", "CLOSED")),
      null,
    );
    assert.equal(
      parseOpenPrJson(openPrJson(1, "https://github.com/org/repo/pull/1", "MERGED")),
      null,
    );
  });

  it("returns null for unsafe url or non-integer number", () => {
    assert.equal(
      parseOpenPrJson(
        JSON.stringify({ number: 1.5, url: "https://github.com/o/r/pull/1", state: "OPEN" }),
      ),
      null,
    );
    assert.equal(
      parseOpenPrJson(
        JSON.stringify({ number: 1, url: "javascript:alert(1)", state: "OPEN" }),
      ),
      null,
    );
  });
});
