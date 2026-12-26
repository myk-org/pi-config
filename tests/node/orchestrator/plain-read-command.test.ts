/** Commands that skip the decision model. A wrong "yes" here removes a safety check. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPlainReadCommand } from "../../../extensions/orchestrator/plain-read-command.js";

const ROOT = "/home/dev/project";

describe("isPlainReadCommand", () => {
  it("accepts literal reads inside the project", () => {
    for (const cmd of [
      "git status --short --branch",
      `cd ${ROOT} && git log --oneline -5 -- src/a.ts 2>/dev/null | head -3`,
      `cat ${ROOT}/src/a.ts`,
      "rtk ls -la src; pwd",
      "rg -n 'foo$|a\\.b' src --glob '*.ts' 2>&1 | wc -l",
      "sed -n '10,20p' src/a.ts",
      "find src -name '*.ts' -type f | sort -u",
      "git branch --show-current", "git log --pretty=oneline -3",
    ]) assert.equal(isPlainReadCommand(cmd, ROOT), true, cmd);
  });

  it("does not trust a command that may follow a link out of the project", () => {
    const links = [`${ROOT}/docs/shared`];
    for (const cmd of ["cat docs/readme.md", "rg -n foo src"]) assert.equal(isPlainReadCommand(cmd, ROOT, links), true, cmd);
    for (const cmd of ["cat docs/shared/a", "cat docs/*/a", "grep -rR foo docs", "rg --follow foo", "ls -lL docs"])
      assert.equal(isPlainReadCommand(cmd, ROOT, links), false, cmd);
  });

  it("leaves everything else to the normal checks", () => {
    for (const cmd of [
      // Outside of the project.
      "cat /etc/passwd", "cat ../other/a", "cat ~/.ssh/id_rsa", "grep -f/etc/shadow a", "rg x --ignore-file=/etc/x",
      `cat ${ROOT}-other/a`, `cat /mnt${ROOT}/a`, "cat '/etc/passwd'", "cd && cat a", "cd - && ls", "ls {a,/etc}",
      // Expansion, redirection, background, subshells.
      "cat $FILE", "echo `id`", 'echo "$(id)"', "echo a > b", "cat < a", "ls & rm a", "(rm -r a)", "cat \\/etc/passwd",
      "cat \"a\"'b", "cat <<EOF\nx\nEOF",
      // Programs that run or write something.
      "rm a", "node a.js", "git push", "git -c core.pager=x log", "git diff --output=a", "git diff --ext-diff",
      "PAGER=./x git log", "rg --pre ./x a", "find . -delete", "find . -exec rm a ;", "sort -o a b", "sort --output=a b",
      "sed -n 'w a' b", "sed -n 1p -i a", "sed -i s/a/b/ a", "ls | xargs rm", "cat a | sh", "ls\nrm a", "git branch -D a",
      "env ls", "", "# nothing",
      "git cat-file --filters HEAD:a", "git cat-file --filt HEAD:a", "git log --textc",
      // The paths to open come from a file.
      "wc --files0-from=paths", "du --files0 paths", "find -files0-from paths", "md5sum -c sums", "sha256sum --check sums",
    ]) assert.equal(isPlainReadCommand(cmd, ROOT), false, cmd);
  });
});
