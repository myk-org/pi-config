/** Which branches GitHub protects, and what is remembered when asking fails. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { getProtectedBranches } from "../../../extensions/orchestrator/git-helpers.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function repoWithOrigin(url: string): string {
  const cwd = makeTempDir("protected-branches-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: isolatedGitEnv(), stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", url);
  return cwd;
}

it("asks about the full repository name when it contains a dot", () => {
  const asked: string[] = [];
  const cwd = repoWithOrigin("git@github.com:acme/site.io.git");
  const branches = getProtectedBranches(cwd, { gh: (args) => { asked.push(args[1]!); return "release\n"; } });
  assert.deepEqual(asked, ["repos/acme/site.io/branches"]);
  assert.deepEqual([...branches].sort(), ["main", "master", "release"]);
});

it("asks again five minutes after a failed lookup, then keeps the answer", () => {
  let clock = 0;
  let calls = 0;
  const cwd = repoWithOrigin("https://github.com/acme/tool.git");
  const ask = () => [...getProtectedBranches(cwd, {
    now: () => clock,
    gh: () => { calls++; if (calls === 1) throw new Error("offline"); return "release\n"; },
  })].sort();
  assert.deepEqual(ask(), ["main", "master"]);
  assert.deepEqual(ask(), ["main", "master"]);
  assert.equal(calls, 1);
  clock = 5 * 60_000;
  assert.deepEqual(ask(), ["main", "master", "release"]);
  clock *= 100;
  ask();
  assert.equal(calls, 2);
});
