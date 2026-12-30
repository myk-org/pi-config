import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDiffFromFile } from "@pierre/diffs";
import { countChangedLines, toPatch } from "../../../extensions/pidiff/pidiff-ui/src/lib/file-diff.ts";

const diffOf = (before: string, after: string) =>
  parseDiffFromFile({ name: "src/a.ts", contents: before }, { name: "src/a.ts", contents: after });

describe("file diff helpers", () => {
  it("counts lines and writes a patch over separate hunks", () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i}\n`).join("");
    const diff = diffOf(before, before.replace("l3\n", "L3\nnew\n").replace("l25\n", ""));
    assert.deepEqual(countChangedLines(diff), { added: 2, removed: 2 });
    const patch = toPatch(diff, { status: "modified" });
    assert.match(patch, /^--- a\/src\/a\.ts\n\+\+\+ b\/src\/a\.ts\n@@ -1,8 \+1,9 @@\n l0\n/);
    assert.match(patch, /\n-l3\n\+L3\n\+new\n l4\n/);
    assert.match(patch, /\n@@ -22,9 \+23,8 @@\n/);
  });

  it("marks a missing newline at the end of the file", () => {
    assert.equal(
      toPatch(diffOf("a\nb", "a\nc\n"), { status: "modified" }),
      "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n",
    );
  });

  it("says when a file is new, deleted or renamed", () => {
    assert.match(toPatch(diffOf("", "a\n"), { status: "added" }), /^--- \/dev\/null\n\+\+\+ b\/src\/a\.ts\n@@ -0,0 \+1,1 @@\n\+a\n$/);
    assert.match(toPatch(diffOf("a\n", ""), { status: "deleted" }), /^--- a\/src\/a\.ts\n\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-a\n$/);
    const renamed = "diff --git a/old.ts b/src/a.ts\nrename from old.ts\nrename to src/a.ts\n";
    assert.equal(toPatch(diffOf("a\n", "a\n"), { status: "renamed", oldName: "old.ts" }), renamed);
    assert.ok(toPatch(diffOf("a\n", "b\n"), { status: "renamed", oldName: "old.ts" }).startsWith(`${renamed}--- a/old.ts\n+++ b/src/a.ts\n`));
  });
});
