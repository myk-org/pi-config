import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isOlderVersion } from "../../../extensions/shared/daemon-version.js";

describe("isOlderVersion", () => {
  for (const [server, own, older] of [
    ["8.17.1", "8.18.0", true],
    ["8.9.0", "8.10.0", true],
    [null, "8.18.0", true],
    ["8.18.0", "8.18.0", false],
    ["9.0.0", "8.18.0", false],
    ["8.17.1", undefined, false],
  ] as const) {
    it(`${server} is ${older ? "" : "not "}older than ${own}`, () => assert.equal(isOlderVersion(server, own), older));
  }
});
