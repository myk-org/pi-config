import assert from "node:assert/strict";
import { posix } from "node:path";
import { describe, it } from "node:test";
import { parentPathsStayInside } from "../../../extensions/orchestrator/parent-paths.js";

const ROOT = "/virtual/project";
const FOLDERS = new Set(["/virtual", ROOT, `${ROOT}/a`, `${ROOT}/a/b`]);
const stays = (command: string, env: NodeJS.ProcessEnv = {}, cwd = ROOT) =>
  parentPathsStayInside(command, {
    cwd,
    env,
    isRealFolder: (path) => FOLDERS.has(path),
    isInside: (path, from) => path === "/dev/null" || `${posix.resolve(from, path)}/`.startsWith(`${ROOT}/`),
  });

describe("commands with `..` that stay inside the project (#2368)", () => {
  for (const command of [
    `cd ${ROOT}/a/b; D=../../a; echo hi > $D/log.txt; cat $D/log.txt`,
    "cat a/../b.txt",
    "cd a && cat ../b.txt 2>/dev/null | head -5",
    'cd a && F=../b.txt && cat "${F}" 2>&1',
    "cd a/b/../../a; cat ../b.txt",
    "cd a/b; cd ..; cat ../b.txt",
    "cd a\ngrep -n 'some $text' ../b.txt; mkdir -p ../c;",
  ]) {
    it(`clears: ${command}`, () => assert.equal(stays(command), true));
  }

  for (const command of [
    "cat ../x",
    "cd a; cat ../../x",
    "cd a; cd ..; cat ../x",
    "cd a; D=../..; cat $D/x",
    "cd a; echo hi > ../../x",
    "cd a; cat < ../../x",
    // The folder or the value is not certain.
    "cd missing; cat ../x",
    "cd missing/../a; cat ../b.txt",
    "cd a/b/../../missing/../a; cat ../b.txt",
    "cd ..; cat project/../project/x",
    "false && cd a; cat ../b.txt",
    "ls x && cd a && cat ../b.txt",
    "ls x && D=a; cat $D/../b.txt",
    "cd a | cat; cat ../b.txt",
    "ls | cd a; cat ../b.txt",
    "cd a || cat ../b.txt",
    "cd a & cat ../b.txt",
    "cd -; cat ../b.txt",
    "cd; cat ../b.txt",
    "cat $D/../b.txt",
    "D=; cat a/..$D/b.txt",
    "D='a /etc'; cat $D/../b.txt",
    "D='a/*/..'; cat $D/b.txt",
    "PWD=a; cat a/../b.txt",
    "D=a cat a/../b.txt",
    '"D=a"; cat a/../b.txt',
    // Can run code, follow or create links, or move folders.
    "node a/../b.js",
    "$(cat a/../b.txt)",
    "cat `cat a/../b.txt`",
    "echo a/../b.txt | xargs cat",
    "echo a/../b.txt | sh",
    "ln -s a/.. l; cat l/x",
    "mv a/b/.. c",
    "rg --pre ./x.sh a a/../b.txt",
    "grep -Rn x a/..",
    "ls -L a/..",
    "grep -rS x a/..",
    "git -C../.. status",
    // A file attached to an option.
    "grep -flink a/../b.txt",
    "rg -nflink a/../b.txt",
    "touch -rlink a/../b.txt",
    // The redirect can fail, so the change may not happen.
    "cd a >&9; cat ../b.txt",
    "cd a > b.txt; cat ../b.txt",
    "D=a 2>&9; cat $D/../b.txt",
    "cat -f../../x",
    // Not plain words.
    "cat a/../*",
    "cat ~/../x a/../b",
    "cat a/../{b,c}",
    'cat "$(cat a/../b)"',
    'cat "a\\"/../b"',
    "cat a/..\\/b",
    "cat <<E\na/../b\nE",
    "(cd a; cat ../b.txt)",
    'cat "$1/../b.txt"',
    'cat "$/../b.txt"',
    'cat "${D:-a}/../b.txt"',
    "cat a/../b.txt >",
    "cat a/../b.txt |",
    "cat 'a/../b.txt",
  ]) {
    it(`does not clear: ${command}`, () => assert.equal(stays(command), false));
  }

  it("does not trust a name or a search path from the environment", () => {
    assert.equal(stays("cd a; D=../a; cat $D/x", { D: "1" }), false);
    assert.equal(stays("cd a; cat ../b.txt", { CDPATH: "/etc" }), false);
  });
});
