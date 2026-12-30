import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { hubEventLine, openHubEventsFile, reportWorkerJobs, workersConnectToHub, type WorkerJob } from "../../../extensions/orchestrator/worker-jobs-report.ts";
import { resolveWsHubConnection } from "../../../extensions/shared/ws-hub-client.ts";
import { stubFileSystem } from "../helpers/stub-file-system.js";

const dir = "/worker";
const path = join(dir, "hub-events.jsonl");
const REMOTE = { PI_WS_REMOTE_URL: "ws://192.0.2.10:19192", PI_WS_REMOTE_TOKEN: "hub-token" }; // pragma: allowlist secret

const text = (delta: string) => hubEventLine({ type: "message_update", message: { content: "all so far" }, assistantMessageEvent: { type: "text_delta", delta, partial: {} } })!;

/** One file in memory, with the calls that the worker and its Pi use. */
function memoryFile() {
  const file = { data: null as Buffer | null, regular: true };
  const files: any = {
    openSync: (name: string, flags: string | number) => {
      assert.equal(name, path);
      if (flags === "ax") {
        if (file.data) throw new Error("EEXIST");
        file.data = Buffer.alloc(0);
      }
      if (!file.data) throw new Error("ENOENT");
      return 3;
    },
    fstatSync: () => ({ size: file.data!.length, isFile: () => file.regular }),
    readSync: (_fd: number, into: Buffer, offset: number, length: number, from: number) => file.data!.copy(into, offset, from, from + length),
    writeSync: (_fd: number, bytes: Buffer) => { file.data = Buffer.concat([file.data!, bytes]); return bytes.length; },
    ftruncateSync: () => { file.data = Buffer.alloc(0); },
    closeSync: () => {},
  };
  return { file, files };
}

function watchJob() {
  const { file, files } = memoryFile();
  const sent: string[] = [];
  const report = reportWorkerJobs(({ action, payload }: any) => {
    sent.push([action, payload.id, payload.event?.assistantMessageEvent.delta ?? payload.success ?? payload.name].join(" "));
  }, files);
  const job: WorkerJob = { id: "j1", agent: "worker", name: "build", task: "t", status: "running", workerDir: dir, startedAt: 1 };
  return { file, files, job, report, update: (jobs = [job]) => { report.update(jobs); return sent.splice(0); } };
}

describe("live output of async jobs for a hub on another machine", () => {
  it("lets the Pi report its jobs: new output once, the end, and everything again for a new connection", () => {
    const { file, files, job, report, update } = watchJob();
    assert.deepEqual(update(), ["register j1 build"], "known before the worker has written anything");

    const events = openHubEventsFile(dir, files);
    events.write(text("one"));
    const second = Buffer.from(text("zwei ✓"));
    file.data = Buffer.concat([file.data!, second.subarray(0, 20)]);
    assert.deepEqual(update(), ["event j1 one"], "a line that is still being written waits");
    file.data = Buffer.concat([file.data!, second.subarray(20)]);
    assert.deepEqual(update(), ["event j1 zwei ✓"]);
    assert.deepEqual(update(), []);

    report.reset();
    assert.deepEqual(update(), ["register j1 build", "event j1 one", "event j1 zwei ✓"]);

    events.write(text("last"));
    job.status = "complete";
    assert.deepEqual(update(), ["event j1 last", "complete j1 true"]);
    assert.deepEqual(update(), []);

    job.status = "running";
    update();
    assert.deepEqual(update([]), ["complete j1 false"], "a job that is gone does not stay on the hub");
  });

  it("stays small for a job with a lot of output, and shows the newest part of it", () => {
    const { file, files, update } = watchJob();
    const events = openHubEventsFile(dir, files);
    events.write(text("first"));
    update();

    const big = "x".repeat(200_000);
    for (let i = 0; i < 20; i++) events.write(text(`${i}-${big}`));
    const shown = update().map((line) => line.slice("event j1 ".length).split("-")[0]);
    assert.deepEqual(shown, ["15", "16", "17", "18", "19"], "whole events of the last megabyte");

    for (let i = 0; i < 70; i++) events.write(text(big));
    assert.ok(file.data!.length < 16 * 1024 * 1024);
    file.data = Buffer.from(text("again"));
    assert.deepEqual(update(), ["event j1 again"], "the worker started the file again");
  });

  it("neither writes over something that is there already nor reads what is not a file", () => {
    const { file, files, update } = watchJob();
    file.data = Buffer.from(text("other"));
    assert.throws(() => openHubEventsFile(dir, files), /EEXIST/);
    file.regular = false;
    assert.deepEqual(update(), ["register j1 build"]);
  });

  it("sends only what is new in a message, and nothing that could break the connection", () => {
    assert.deepEqual(JSON.parse(text("x")), { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    assert.equal(hubEventLine({ type: "tool_execution_end", result: "x".repeat(300_000) }), null);
  });

  it("lets a worker connect only where the hub accepts one", (t) => {
    stubFileSystem(t);
    assert.equal(workersConnectToHub(dir, {}), true);
    assert.equal(workersConnectToHub(dir, { PI_WS_HOST: "127.0.0.1" }), true);
    assert.equal(workersConnectToHub(dir, { PI_WS_URL: "ws://192.0.2.1:19192/ws/peer", PI_WS_TOKEN: "peer" }), false);
    assert.equal(workersConnectToHub(dir, REMOTE), false);
    assert.equal(workersConnectToHub(dir, { ...REMOTE, PI_WS_HOST: "127.0.0.1" }), false, "the session is on the remote hub too");
  });
});

describe("resolveWsHubConnection with a remote hub in the settings", () => {
  it("finds it for a caller that passes nothing else, and prefers an address of the caller or the environment", (t) => {
    stubFileSystem(t);
    const find = (env: NodeJS.ProcessEnv, wsHubUrl?: string) => {
      const target = resolveWsHubConnection({ env, wsHubUrl });
      return target && `${target.httpBaseUrl} ${target.token ?? "-"}`;
    };
    const PI_WS_LOCKFILE = "/no-such-folder/hub.lock";
    assert.equal(find({ PI_WS_LOCKFILE }), null);
    assert.equal(find(REMOTE), "http://192.0.2.10:19192 hub-token");
    assert.equal(find({ ...REMOTE, PI_WS_LOCKFILE }), "http://192.0.2.10:19192 hub-token", "never the hub of this machine");
    assert.equal(find({ ...REMOTE, PI_WS_URL: "ws://192.0.2.1:1", PI_WS_TOKEN: "env" }), "http://192.0.2.1:1 env");
    assert.equal(find(REMOTE, "ws://192.0.2.2:2"), "http://192.0.2.2:2 -");
  });
});
