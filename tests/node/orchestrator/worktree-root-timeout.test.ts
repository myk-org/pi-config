/** A slow `git` must not make the session treat the repository as a plain folder. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { tryResolveWorktreeRoot } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

it("asks git again after a timeout", () => {
  const dir = makeTempDir("slow-git-");
  // A fake git that hangs on the first call only.
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\n[ -e "${dir}/asked" ] || { touch "${dir}/asked"; exec sleep 10; }\necho "${dir}"\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  try {
    assert.equal(tryResolveWorktreeRoot(dir), null);
    assert.equal(tryResolveWorktreeRoot(dir), dir);
  } finally {
    process.env.PATH = savedPath;
  }
});
