import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import type { RexRunner } from "../../../extensions/shared/rex-remote.ts";

// Before the import: coms-peers.ts keeps the function it finds then. No program is started and no file is touched.
// Not `mock.method`: that keeps `util.promisify.custom` of the real function, which would start the program.
const programs: Array<{ file: string; timeout?: number; signal?: AbortSignal }> = [];
(childProcess as { execFile: unknown }).execFile = (file: string, _args: string[], opts: object, done: (err: Error | null, out: string) => void) => {
  programs.push({ file, ...opts });
  done(null, "");
};
syncBuiltinESMExports();
const { syncHostMountsViaRex } = await import("../../../extensions/coms/coms-peers.ts");

const LIMIT_MS = 10 * 60_000;

it("gives every slow step of the copy the long limit and the cancel signal", async (t) => {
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

  const { signal } = new AbortController();
  const steps: Record<string, { timeoutMs?: number; signal?: AbortSignal }> = {};
  let script = "";
  const runRex: RexRunner = async (_bin, args, opts) => {
    const reply = (value: object) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args.includes("session.list")) return reply({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] });
    if (args.includes("session.new_block")) {
      script = args.at(-1)!;
      return reply({ block_id: "blk-1", revision: 0 });
    }
    if (args.includes("cp")) steps.upload = opts!;
    if (args.includes("wait")) steps[script.includes("tar -xzpf") ? "unpack" : "prepare"] = opts!;
    return reply({ exit_code: 0, last_exit: { exit_code: 0 } });
  };
  let packSignal: AbortSignal | undefined;
  const mounts = await syncHostMountsViaRex(
    { user: "worker", host: "192.0.2.10", port: 22 },
    "/home/worker/.pi/remote-peers/demo",
    "/virtual/agent",
    {
      cwd: "/virtual/project",
      env: {},
      packHost: async (_out, _agent, _cwd, _env, given) => {
        packSignal = given;
        return [{ hostPath: "mounts/0", containerPath: "/x", readOnly: true }];
      },
    },
    { runRex, signal },
  );

  assert.equal(mounts[0]!.hostPath, "/home/worker/.pi/remote-peers/demo/mounts/0");
  assert.equal(packSignal, signal);
  assert.deepEqual(programs.map((p) => [p.file, p.timeout, p.signal === signal]), [["tar", LIMIT_MS, true]]);
  for (const step of ["upload", "unpack"]) {
    assert.ok(steps[step]!.timeoutMs! >= LIMIT_MS, `${step}: ${steps[step]!.timeoutMs} ms`);
    assert.equal(steps[step]!.signal, signal, step);
  }
  assert.deepEqual(removed, ["/virtual/stage"]);
});
