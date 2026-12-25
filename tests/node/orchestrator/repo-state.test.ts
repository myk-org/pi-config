import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { collectRepoState, repoIdentityFromRemoteUrl } from "../../../extensions/orchestrator/git-helpers.ts";
import { findNetworkMount, NETWORK_FS_TYPES } from "../../../extensions/shared/network-mounts.ts";
import {
  parseWsHubMessage,
  redactRepoStateForRemote,
  type WsHubSessionUpdateMessage,
} from "../../../extensions/shared/ws-hub-protocol.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
// Also used by tests/python/test_statuspage_remote_repos.py: both sides must give the same identity.
const IDENTITY_CASES = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "tests/python/fixtures/repo_identity_cases.json"), "utf8"),
) as Array<[string, string]>;

const PORCELAIN = [
  "worktree /home/dev/example-repo",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  "worktree /home/dev/example-repo/.worktrees/fix",
  "HEAD 2222222222222222222222222222222222222222",
  "branch refs/heads/fix/one",
  "",
].join("\n");

function fakeGit(answers: { list?: string; listCode?: number; stderr?: string; origin?: string; status?: string; ahead?: string }) {
  return async (args: string[], dir?: string) => {
    if (args.includes("worktree")) {
      return { stdout: answers.list ?? "", stderr: answers.stderr ?? "", code: answers.listCode ?? 0 };
    }
    if (args.includes("remote")) return { stdout: answers.origin ?? "", code: answers.origin ? 0 : 2 };
    if (args.includes("rev-list")) return { stdout: dir?.endsWith("/fix") ? answers.ahead ?? "" : "", code: 0 };
    if (args.includes("status")) return { stdout: answers.status ?? "", code: 0 };
    return { stdout: "", code: 1 };
  };
}
const noMount = () => null;

describe("repo state that a session reports to pi-ws-server", () => {
  for (const [url, identity] of IDENTITY_CASES) {
    it(`reduces the remote ${JSON.stringify(url)}`, () => {
      assert.equal(repoIdentityFromRemoteUrl(url) ?? "", identity);
    });
  }

  it("has the identity without credentials and one entry per worktree", async () => {
    const git = fakeGit({
      list: PORCELAIN,
      origin: "https://user:$TOKEN@github.com/example-org/example-repo.git",
      status: " M a.txt\n?? b.txt",
      ahead: "2222222222222222222222222222222222222222\n",
    });
    const state = await collectRepoState("/home/dev/example-repo", git, noMount);
    assert.equal(state?.origin, "github.com/example-org/example-repo");
    assert.deepEqual(
      state?.worktrees.map((wt) => [wt.path, wt.branch, wt.isMain, wt.changedFiles, wt.unpushed]),
      [
        ["/home/dev/example-repo", "main", true, 2, false],
        ["/home/dev/example-repo/.worktrees/fix", "fix/one", false, 2, true],
      ],
    );
    assert.equal(JSON.stringify(state).includes("$TOKEN"), false);
  });

  it("has no origin when the repo has no remote", async () => {
    const state = await collectRepoState("/home/dev/no-remote", fakeGit({ list: PORCELAIN }), noMount);
    assert.equal(state?.origin, undefined);
    assert.equal(state?.worktrees.length, 2);
  });

  it("is empty outside a Git repo", async () => {
    const git = fakeGit({ listCode: 128, stderr: "fatal: not a git repository" });
    assert.deepEqual(await collectRepoState("/home/dev/plain", git, noMount), { worktrees: [] });
  });

  it("is unknown when Git fails, so the last state is kept", async () => {
    const git = fakeGit({ listCode: 1, stderr: "timed out" });
    assert.equal(await collectRepoState("/home/dev/broken", git, noMount), null);
  });

  it("never runs Git in a folder on a network mount", async () => {
    const git = async () => assert.fail("Git must not run");
    const state = await collectRepoState("/mnt/share/example-repo", git, () => "/mnt/share");
    assert.deepEqual(state, { worktrees: [] });
  });
});

describe("repo state in the hub protocol", () => {
  const update = (repo: unknown) =>
    parseWsHubMessage(JSON.stringify({ type: "session.update", sessionId: "s-1", patch: { repo } })) as WsHubSessionUpdateMessage | null;
  const worktree = { path: "/home/dev/example-repo", branch: "main", head: "1111", isMain: true, changedFiles: 0, unpushed: false };

  it("drops an origin that still has credentials", () => {
    const msg = update({ origin: "user:$TOKEN@github.com/example-org/example-repo", worktrees: [worktree] });
    assert.deepEqual(msg?.patch.repo, { worktrees: [worktree] });
  });

  it("drops worktrees without a path and unknown fields", () => {
    const msg = update({ worktrees: [{ branch: "main" }, { ...worktree, note: "x" }] });
    assert.deepEqual(msg?.patch.repo?.worktrees, [worktree]);
  });

  it("shows only folder names to remote viewers", () => {
    assert.equal(redactRepoStateForRemote({ worktrees: [worktree] }).worktrees[0]?.path, "example-repo");
  });
});

describe("network mounts", () => {
  const TABLE = "/dev/sda1 / ext4 rw 0 0\n192.0.2.10:/ /mnt/my\\040share nfs4 rw 0 0\nC: /mnt/c 9p rw,aname=drvfs 0 0\n";

  it("finds the mount of a path below it", () => {
    assert.equal(findNetworkMount("/mnt/my share/example-repo", TABLE), "/mnt/my share");
  });

  it("does not take a folder whose name only starts the same", () => {
    assert.equal(findNetworkMount("/mnt/my share2/example-repo", TABLE), null);
  });

  it("does not take a local Windows drive under WSL", () => {
    assert.equal(findNetworkMount("/mnt/c/example-repo", TABLE), null);
  });

  it("knows the same filesystem types as the Status Page", () => {
    const python = readFileSync(path.join(REPO_ROOT, "scripts/statuspage/network_mounts.py"), "utf8");
    const block = /NETWORK_FS_TYPES[^{]*\{([^}]*)\}/.exec(python)?.[1] ?? "";
    assert.deepEqual([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), [...NETWORK_FS_TYPES].sort());
  });
});
