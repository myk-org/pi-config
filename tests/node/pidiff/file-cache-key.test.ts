/**
 * Pierre cache keys must include contents, not just path.
 * Run with: npx tsx --test tests/node/pidiff/file-cache-key.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pierreFileCacheKey } from "../../../extensions/pidiff/pidiff-ui/src/lib/file-cache-key.ts";

describe("pierreFileCacheKey", () => {
  it("changes when the path changes", () => {
    const a = pierreFileCacheKey("a.ts", "same");
    const b = pierreFileCacheKey("b.ts", "same");
    assert.notEqual(a, b);
  });

  it("does not collide on djb2 pairs such as Aa vs BB", () => {
    assert.notEqual(pierreFileCacheKey("f.ts", "Aa"), pierreFileCacheKey("f.ts", "BB"));
  });
});
