/**
 * Tests for compact pidiff review formatting and shared field hoisting (#1293).
 * Run with: npx tsx --test tests/node/pidiff/review-format.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatReviewMessage } from "../../../extensions/pidiff/pidiff.js";

function extractJsonBlock(msg: string): string {
  const match = msg.match(/```json\n([\s\S]+?)\n```/);
  assert.ok(match, "expected markdown json block");
  return match[1];
}

describe("formatReviewMessage (#1293)", () => {
  it("keeps per-comment branch and worktreePath when comments differ across worktrees", () => {
    const msg = formatReviewMessage({
      comments: [
        { file: "a.ts", line: 1, side: "new", body: "One", branch: "feat/a", worktreePath: "/repo/wt-a" },
        { file: "b.ts", line: 2, side: "new", body: "Two", branch: "feat/b", worktreePath: "/repo/wt-b" },
      ],
    });

    const parsed = JSON.parse(extractJsonBlock(msg));
    assert.equal("branch" in parsed, false);
    assert.equal("worktreePath" in parsed, false);
    assert.equal(parsed.comments[0].branch, "feat/a");
    assert.equal(parsed.comments[0].worktreePath, "/repo/wt-a");
    assert.equal(parsed.comments[1].branch, "feat/b");
    assert.equal(parsed.comments[1].worktreePath, "/repo/wt-b");
  });
});
