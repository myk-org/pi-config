/** What the bash guards may conclude from the text of a command: a `mktemp` path and a plain `rm` target. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateBashPolicy, withAbsoluteRmTargets, withMktempPaths } from "../../../extensions/orchestrator/bash-policy.ts";
import { scanBashOutsideCwdTargets } from "../../../extensions/orchestrator/cwd-boundary.ts";

const CWD = "/work/demo";
const TEMP = "T=$(mktemp -d .pi/tmp/r-XXXXXX)";
const SETTINGS = ".pi/pi-config-settings.json";

async function isBlocked(command: string): Promise<boolean> {
  const policy = await evaluateBashPolicy({ command, cwd: CWD });
  if (policy.action === "block") return true;
  const scan = scanBashOutsideCwdTargets(command, CWD, CWD, "/home/dev", {});
  return scan.unresolved.length > 0 || scan.targets.some((t) => !t.path.startsWith(`${CWD}/`));
}

describe("a path made by mktemp", () => {
  it("may be written to", async () => {
    for (const command of [
      `T=$(mktemp .pi/tmp/r-XXXXXX.md)\ncat > "$T" << 'EOF'\nread this\nEOF`,
      `T="$(mktemp -d .pi/tmp/r-XXXXXX)"\necho a > "$T/a.md"\nuvx tool read-hook`,
    ]) assert.equal(await isBlocked(command), false, command);
  });

  it("is not trusted when something else can decide where the write goes", async () => {
    for (const command of [
      `T=$(mktemp .pi/tmp/r-XXXXXX)/../../pi-config-settings.json\necho a > "$T"`,
      `${TEMP}\necho a > "$T/../../pi-config-settings.json"`,
      `${TEMP}\nT=${SETTINGS}\necho a > "$T"`,
      `${TEMP}\nread T <<< ${SETTINGS}\necho a > "$T"`,
      `${TEMP}\nprintf -v T /etc/x\necho a > "$T"`,
      `${TEMP}\nfor T in /etc/x; do :; done\necho a > "$T"`,
      `mktemp() { echo ${SETTINGS}; }\n${TEMP}\necho a > "$T"`,
      `alias mktemp='echo /etc/x'\n${TEMP}\necho a > "$T"`,
      `PATH=./bin:$PATH\n${TEMP}\necho a > "$T"`,
      `false && ${TEMP}\necho a > "$T"`,
      `${TEMP}\n. /dev/stdin <<'EOF'\nT=${SETTINGS}\nEOF\necho a > "$T"`,
      `${TEMP}\nrm -rf "$T"/*`, // a failed mktemp makes this `rm -rf /*`
    ]) assert.equal(await isBlocked(command), true, command);
  });
});

describe("withMktempPaths", () => {
  it("names the folder that a cleanup removes, only when mktemp certainly made it", () => {
    assert.equal(withMktempPaths(`${TEMP}\ntrap 'rm -rf "$T"' EXIT\nls`, CWD), `${TEMP}\nrm -rf /work/demo/.pi/tmp/r-XXXXXX\nls`);
    for (const command of [
      `rm -rf "$T"\n${TEMP}`,
      `false && ${TEMP}\nrm -rf "$T"`,
      `if false; then\n${TEMP}\nfi\nrm -rf "$T"`,
      `${TEMP}\nT=/etc\nrm -rf "$T"`,
      `${TEMP}\nrm -rf "$T" /etc`,
      `${TEMP}\nrm -rf "$T"/*`,
      `${TEMP}\nssh host 'rm -rf "$T"'`,
    ]) assert.equal(withMktempPaths(command, CWD), command);
  });
});

describe("withAbsoluteRmTargets", () => {
  it("writes out the full path of a plain target", () => {
    for (const [command, expected] of [
      ["rm -rf ./build dist/ && ls", "rm -rf /work/demo/build /work/demo/dist/ && ls"],
      ["ls; rm -fr '.venv' /work/x 2>/dev/null", "ls; rm -fr /work/demo/.venv /work/x 2>/dev/null"],
    ]) assert.equal(withAbsoluteRmTargets(command!, CWD), expected);
  });

  it("leaves a command alone when the folder or the target is not certain", () => {
    for (const command of [
      "rm -rf ./", "rm -rf .//", "rm -rf a/..", "rm -rf ../x", "rm -rf *", "rm -rf $X", "rm -rf ~/x y", "rm -rf x > x",
      "cd /etc && rm -rf x", "ssh host 'rm -rf x'", "ssh host <<'EOF'\nrm -rf x\nEOF", "echo \"$(rm -rf x)\"", "sudo rm -rf x",
    ]) assert.equal(withAbsoluteRmTargets(command, CWD), command);
  });

  it("asks for the full path, so an approval binds to one folder", async () => {
    const asked: string[] = [];
    const ui = { select: async (title: string) => { asked.push(title); return undefined; }, notify() {} };
    const res = await evaluateBashPolicy({ command: "rm -rf build", cwd: CWD, ui: ui as any });
    assert.equal(res.action, "block");
    assert.match(asked.join("\n"), /rm -rf \/work\/demo\/build/);
  });
});
