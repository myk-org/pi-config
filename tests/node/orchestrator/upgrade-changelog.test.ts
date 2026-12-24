/** The "pi-config updated" notice after an update. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, it } from "node:test";
import { checkUpgradeChangelog } from "../../../extensions/orchestrator/session-validation.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
afterEach(() => {
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
});

it("shows the release notes once, from the release that publishing really creates", async () => {
  const { version } = JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string };
  const home = makeTempDir("upgrade-notice-");
  const versionFile = path.join(home, ".pi", "pi-config-last-version");
  fs.mkdirSync(path.dirname(versionFile));
  fs.writeFileSync(versionFile, "0.0.1");
  // A fake gh that, like GitHub, only knows the scoped tag from release-map.toml.
  const gh = path.join(home, "gh");
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$*" in *"pi-orchestrator-config@${version}"*) echo "New things";; *) exit 1;; esac\n`, { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${home}${path.delimiter}${saved.PATH}`;

  const notices: string[] = [];
  const ctx = { ui: { notify: (text: string) => notices.push(text) } };
  await checkUpgradeChangelog(ctx);
  await checkUpgradeChangelog(ctx);

  assert.equal(notices.length, 1);
  assert.match(notices[0]!, new RegExp(`0\\.0\\.1 → ${version.replaceAll(".", "\\.")}[\\s\\S]*New things`));
  assert.equal(fs.readFileSync(versionFile, "utf8"), version);
});
