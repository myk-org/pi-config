/**
 * `branchMergedInto`: enforcement refuses commits on a merged branch, and must never refuse a new one.
 * Run with: npx tsx --test tests/node/orchestrator/branch-merged-into.test.ts
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { branchMergedInto, gitVersionTakesTrailers } from "../../../extensions/orchestrator/git-helpers.js";

/** Commits as `id: [first parent, other parents]`: `w` is the branch work, `m` its merge. */
const PARENTS: Record<string, string[]> = { root: [], a: ["root"], w: ["a"], m: ["a", "w"], top: ["m"] };

const ancestors = (id: string): Set<string> => new Set([id, ...PARENTS[id]!.flatMap((parent) => [...ancestors(parent)])]);

/** The few Git commands `branchMergedInto` uses, answered from `PARENTS` and the pushed `refs`. */
function fakeGit(refs: Record<string, string>, originHead = "") {
  const commit = (ref: string) => refs[ref.replace("refs/remotes/origin/", "")];
  const answer = (args: string[]): string | undefined => {
    const [command] = args;
    if (command === "symbolic-ref") return originHead || undefined;
    if (command === "show-ref" || command === "rev-parse") return commit(args.at(-1)!);
    if (command === "merge-base") {
      const [older, newer] = args.slice(-2).map(commit);
      return older && newer && ancestors(newer).has(older) ? "" : undefined;
    }
    const [from, to] = args.at(-1)!.split("..").map((ref) => commit(ref)!);
    const lines: string[] = [];
    for (let id: string | undefined = to; id && !ancestors(from!).has(id); id = PARENTS[id]![0]) lines.push([id, ...PARENTS[id]!].join(" "));
    return lines.join("\n");
  };
  return (args: string[]) => {
    const stdout = answer(args);
    return { stdout: stdout ?? "", code: stdout === undefined ? 1 : 0 };
  };
}

it("finds a merged branch and leaves new ones alone", () => {
  const refs = { work: "w", old: "a", current: "top" };
  const mergedInto = (branch: string, main: string) =>
    branchMergedInto(branch, "/work/demo", fakeGit({ ...refs, trunk: main }, "refs/remotes/origin/trunk"));

  assert.equal(mergedInto("work", "a"), null, "not merged yet");
  assert.equal(mergedInto("work", "m"), "trunk");
  assert.equal(mergedInto("work", "top"), "trunk");
  assert.equal(mergedInto("old", "top"), null, "it has no commits of its own");
  assert.equal(mergedInto("current", "top"), null);
  assert.equal(mergedInto("never-pushed", "top"), null);
  assert.equal(mergedInto("trunk", "top"), null);
  assert.equal(branchMergedInto("work", "/work/demo", fakeGit({ ...refs, trunk: "m" })), null, "the default branch is unknown");
});

it("knows which Git versions have `commit --trailer`", () => {
  for (const [version, expected] of [
    ["git version 2.31.9", false], ["git version 1.8.3.1", false], ["git version 2.32.0", true],
    ["git version 2.39.5 (Apple Git-154)", true], ["git version 3.0.0", true], ["", true],
  ] as const) assert.equal(gitVersionTakesTrailers(version), expected, version);
});
