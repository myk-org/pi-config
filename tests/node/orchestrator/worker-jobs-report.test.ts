import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import { hubEventLine, reportWorkerJobs, workersConnectToHub, type WorkerJob } from "../../../extensions/orchestrator/worker-jobs-report.ts";
import { resolveWsHubConnection } from "../../../extensions/shared/ws-hub-client.ts";
import { withIsolatedHome } from "../helpers/isolated-env.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

const dir = makeTempDir("worker-jobs-report-");
let restoreHome: (() => void) | undefined;
before(() => { restoreHome = withIsolatedHome(dir); });
after(() => {
  restoreHome?.();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.PI_WS_REMOTE_URL;
  delete process.env.PI_WS_REMOTE_TOKEN;
  clearSettingsCache();
});

const text = (delta: string) => hubEventLine({ type: "message_update", message: { content: "all so far" }, assistantMessageEvent: { type: "text_delta", delta, partial: {} } })!;

function useRemoteHub(): void {
  process.env.PI_WS_REMOTE_URL = "ws://192.0.2.10:19192";
  process.env.PI_WS_REMOTE_TOKEN = "hub-token"; // pragma: allowlist secret
  clearSettingsCache();
}

describe("live output of async jobs for a hub on another machine", () => {
  it("lets the Pi report its jobs: new output once, the end, and everything again for a new connection", () => {
    const sent: string[] = [];
    const report = reportWorkerJobs(({ action, payload }: any) => {
      sent.push([action, payload.id, payload.event?.assistantMessageEvent.delta ?? payload.success ?? payload.name].join(" "));
    });
    const job: WorkerJob = { id: "j1", agent: "worker", name: "build", task: "t", status: "running", workerDir: dir, startedAt: 1 };
    const events = join(dir, "hub-events.jsonl");
    const update = () => { report.update([job]); return sent.splice(0); };

    assert.deepEqual(update(), ["register j1 build"], "known before the worker has written anything");
    const second = text("zwei ✓");
    writeFileSync(events, text("one") + second.slice(0, 20));
    assert.deepEqual(update(), ["event j1 one"], "a line that is still being written waits");
    appendFileSync(events, second.slice(20));
    assert.deepEqual(update(), ["event j1 zwei ✓"]);
    assert.deepEqual(update(), []);

    report.reset();
    assert.deepEqual(update(), ["register j1 build", "event j1 one", "event j1 zwei ✓"]);

    appendFileSync(events, text("last"));
    job.status = "complete";
    assert.deepEqual(update(), ["event j1 last", "complete j1 true"]);
    assert.deepEqual(update(), []);

    job.status = "running";
    update();
    report.update([]);
    assert.deepEqual(sent, ["complete j1 false"], "a job that is gone does not stay on the hub");
  });

  it("sends only what is new in a message, and nothing that could break the connection", () => {
    assert.deepEqual(JSON.parse(text("x")), { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    assert.equal(hubEventLine({ type: "tool_execution_end", result: "x".repeat(300_000) }), null);
  });

  it("lets a worker connect only where the hub accepts one", () => {
    assert.equal(workersConnectToHub(dir, {}), true);
    assert.equal(workersConnectToHub(dir, { PI_WS_URL: "ws://192.0.2.1:19192/ws/peer", PI_WS_TOKEN: "peer" }), false);
    useRemoteHub();
    assert.equal(workersConnectToHub(dir, {}), false);
    assert.equal(workersConnectToHub(dir, { PI_WS_HOST: "127.0.0.1" }), true, "an address in the environment wins");
  });
});

describe("resolveWsHubConnection with a remote hub in the settings", () => {
  it("finds it for a caller that passes nothing, and prefers an address of the caller or the environment", () => {
    const find = (opts: Parameters<typeof resolveWsHubConnection>[0]) => {
      const target = resolveWsHubConnection({ env: {}, ...opts });
      return target && `${target.httpBaseUrl} ${target.token ?? "-"}`;
    };
    const lockfilePath = join(dir, "hub.lock");
    writeFileSync(lockfilePath, JSON.stringify({ pid: 1, port: 19555 }));
    assert.equal(find({ env: { PI_WS_LOCKFILE: lockfilePath } }), "http://127.0.0.1:19555 -");

    useRemoteHub();
    assert.equal(find({}), "http://192.0.2.10:19192 hub-token");
    assert.equal(find({ env: { PI_WS_LOCKFILE: lockfilePath } }), "http://192.0.2.10:19192 hub-token", "never the hub of this machine");
    assert.equal(find({ env: { PI_WS_URL: "ws://192.0.2.1:1", PI_WS_TOKEN: "env" } }), "http://192.0.2.1:1 env");
    assert.equal(find({ wsHubUrl: "ws://192.0.2.2:2" }), "http://192.0.2.2:2 -");
  });
});
