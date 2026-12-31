import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import type { RexRunner } from "../../../extensions/shared/rex-remote.ts";

// Before the import: coms-peers.ts keeps the function it finds then. No program is started and no file is touched.
// Not `mock.method`: that keeps `util.promisify.custom` of the real function, which would start the program.
(childProcess as { execFile: unknown }).execFile = (_file: string, _args: string[], _opts: object, done: (err: Error | null, out: string) => void) => {
  done(null, "");
};
syncBuiltinESMExports();
const { syncHostMountsViaRex } = await import("../../../extensions/coms/coms-peers.ts");

it("removes the local copy of the keys and logins after it is sent", async (t) => {
  const removed: string[] = [];
  t.mock.method(fs, "mkdtempSync", () => "/virtual/stage");
  t.mock.method(fs, "mkdirSync", () => undefined);
  t.mock.method(fs, "chmodSync", () => undefined);
  t.mock.method(fs, "rmSync", (target: string) => void removed.push(target));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const runRex: RexRunner = async (_bin, args) => {
    const reply = (value: object) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args.includes("session.list")) return reply({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] });
    if (args.includes("session.new_block")) return reply({ block_id: "blk-1", revision: 0 });
    return reply({ exit_code: 0, last_exit: { exit_code: 0 } });
  };
  await syncHostMountsViaRex(
    { user: "worker", host: "192.0.2.10", port: 22 },
    "/home/worker/.pi/remote-peers/demo",
    "/virtual/agent",
    {
      cwd: "/virtual/project",
      env: {},
      packHost: async () => [{ hostPath: "mounts/0", containerPath: "/x", readOnly: true }],
    },
    { runRex },
  );

  assert.deepEqual(removed, ["/virtual/stage"]);
});
