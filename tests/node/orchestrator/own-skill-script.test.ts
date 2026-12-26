/** Scripts of the user's own skills run without the "bare shell invocation" question. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { handleDecisionFlaggedDangerousBash } from "../../../extensions/orchestrator/bash-policy.js";
import { runsOwnSkillScript } from "../../../extensions/orchestrator/own-skill-script.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function setup() {
  const dir = makeTempDir("own-skill-script-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const write = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "true\n");
  };
  for (const path of ["skills/theirs/run.sh", "deploy.sh"]) write(join(repo, ".pi", path));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: isolatedGitEnv(), stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  write(join(repo, ".pi/skills/mine/run.sh"));
  write(join(repo, ".pi/skills/theirs/new.sh"));
  write(join(dir, "shared/linked/run.sh"));
  symlinkSync(join(dir, "shared/linked"), join(repo, ".pi/skills/linked"));
  symlinkSync(join(repo, ".pi/skills/theirs"), join(repo, ".pi/skills/alias"));
  write(join(home, ".agents/skills/global/run.sh"));
  write(join(home, "other.sh"));
  write(join(dir, "no-git/.pi/skills/x/run.sh"));
  return { dir, home, repo };
}

describe("runsOwnSkillScript", () => {
  it("accepts global skills and project skills that Git does not track, and nothing else", () => {
    const { dir, home, repo } = setup();
    const isOwn = (command: string, statement = command) => runsOwnSkillScript(statement, command, repo, {}, home);
    const call = "bash .pi/skills/mine/run.sh";
    for (const command of [`${call} cleanup 12`, "bash ./.pi/skills/linked/run.sh", "bash ~/.agents/skills/global/run.sh 'a b'",
      `timeout 60 bash ${repo}/.pi/skills/mine/run.sh`]) assert.equal(isOwn(command), true, command);
    assert.equal(isOwn(`cd ${repo} && ${call}`, call), true);
    for (const command of [
      "bash .pi/skills/theirs/run.sh", // committed, so it may come from someone else
      "bash .pi/skills/theirs/new.sh",
      "bash .pi/skills/alias/run.sh", // the link is untracked, the script is not
      "bash .pi/deploy.sh",
      "bash ~/other.sh",
      "bash ~/.agents/skills/global/../../../other.sh",
      `bash ${dir}/no-git/.pi/skills/x/run.sh`,
      "bash .pi/skills/mine/missing.sh",
      `sudo ${call}`,
      `bash -c .pi/skills/mine/run.sh`,
      `BASH_ENV=x ${call}`,
      `${call} > ~/.bashrc`,
      `${call} "$(cat x)"`,
    ]) assert.equal(isOwn(command), false, command);
    assert.equal(isOwn(`cd ${dir}/no-git && cd . && ${call}`, call), false, "unclear folder");
  });

  it("asks for the rest of the command, also when the decision model flags it", async () => {
    const { repo } = setup();
    const asks = async (command: string) =>
      (await handleDecisionFlaggedDangerousBash({
        command, cwd: repo, sessionId: null, provider: "p", model: "m", probability: 0.9,
      })) !== undefined;
    const call = "bash .pi/skills/mine/run.sh status";
    assert.equal(await asks(`cd ${repo} && ${call} 2>&1 | tail -5`), false);
    assert.equal(await asks("bash .pi/skills/theirs/run.sh"), true);
    assert.equal(await asks(`${call}; rm -rf /srv/data`), true);
    assert.equal(await asks(`${call}; echo x > .git/hooks/pre-commit`), true);
    assert.equal(await asks(`${call}; rg --pre ./run-me x`), true);
    assert.equal(await asks("echo wipe-target --all"), true);
  });
});
