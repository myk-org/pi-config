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

const RETRY_MS = 5 * 60_000;

/** Asks with a `gh` that fails on the first `failures` calls, at a time the test sets. */
function lookup(cwd: string, failures: number) {
  const state = { clock: 0, calls: 0 };
  const ask = () => [...getProtectedBranches(cwd, {
    now: () => state.clock,
    gh: () => { state.calls++; if (state.calls <= failures) throw new Error("offline"); return "release\n"; },
  })].sort();
  return { state, ask };
}

it("does not ask again within five minutes after a failed lookup", () => {
  const { state, ask } = lookup(repoWithOrigin("https://github.com/acme/tool.git"), 1);
  assert.deepEqual(ask(), ["main", "master"]);
  state.clock = RETRY_MS - 1;
  assert.deepEqual(ask(), ["main", "master"]);
  assert.equal(state.calls, 1);
});

it("asks again five minutes after a failed lookup", () => {
  const { state, ask } = lookup(repoWithOrigin("https://github.com/acme/tool.git"), 1);
  ask();
  state.clock = RETRY_MS;
  assert.deepEqual(ask(), ["main", "master", "release"]);
});

it("keeps a successful answer for the session", () => {
  const { state, ask } = lookup(repoWithOrigin("https://github.com/acme/tool.git"), 0);
  ask();
  state.clock = RETRY_MS * 100;
  assert.deepEqual(ask(), ["main", "master", "release"]);
  assert.equal(state.calls, 1);
});

it("reads the origin again five minutes after git could not give one", () => {
  const cwd = makeTempDir("protected-branches-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: isolatedGitEnv(), stdio: "ignore" });
  git("init", "-q");
  const { state, ask } = lookup(cwd, 0);
  assert.deepEqual(ask(), ["main", "master"]);
  git("remote", "add", "origin", "https://github.com/acme/tool.git");
  state.clock = RETRY_MS;
  assert.deepEqual(ask(), ["main", "master", "release"]);
});
