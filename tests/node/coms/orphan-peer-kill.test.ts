/**
 * Single-behavior unit tests for disconnected/orphaned peer discovery, kill planning,
 * COMS-root isolation, and bearer token revocation in `coms_peer_kill` (#1921).
 *
 * Uses isolated temp directories, injected OS/Podman scanners, and an isolated in-process
 * `pi-ws-server` — never touches real `~/.pi/`, host processes, or real Podman containers.
 */

import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { parseSupervisorCommandArgs, planPeerKills } from "../../../extensions/coms/coms-peers.ts";
import {
  discoverOrphanPeers,
  executePeerKillEntry,
  registerComs,
  revokePeerWsTokens,
  scanLiveSupervisorProcesses,
  scanRunningPeerContainers,
  type RegisteredComs,
} from "../../../extensions/coms/coms-wrapper.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { withIsolatedComsEnv } from "../helpers/isolated-env.ts";
import { useSupportedPiVersion } from "../helpers/pi-version-env.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

useSupportedPiVersion();

const cleanupFns: Array<() => Promise<void> | void> = [];
const savedEnv: Record<string, string | undefined> = {};

function clearEnv(key: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  delete process.env[key];
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    try {
      await cleanupFns.pop()!();
    } catch {
      /* ignore */
    }
  }
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
    delete savedEnv[key];
  }
  clearSettingsCache();
  resetSessionBridge({ all: true });
});

function httpJson(
  port: number,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: pathname,
        method,
        agent: false,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createFakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function>();
  const pi: any = {
    registerFlag() {},
    getFlag: () => undefined,
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()],
    setActiveTools() {},
    on: (event: string, handler: Function) => handlers.set(event, handler),
    appendEntry() {},
    sendMessage() {},
    events: { emit() {}, on: () => () => {} },
  };
  return { pi, tools, handlers };
}

describe("orphan peer discovery and coms_peer_kill cleanup (#1921)", () => {
  it("parses Podman supervisor argv into deterministic container name", () => {
    const parsed = parseSupervisorCommandArgs([
      "/usr/bin/node",
      "/opt/pi-config/scripts/coms-peer-supervisor.mjs",
      "ws-1",
      "--project",
      "my-proj",
      "--purpose",
      "--project fake-proj",
      "--sandbox",
      "podman",
    ]);
    assert.deepEqual(parsed, {
      name: "ws-1",
      project: "my-proj",
      sandbox: "podman",
      container: buildPeerContainerName("my-proj", "ws-1"),
    });
  });

  it("parses native supervisor argv without container name", () => {
    const parsed = parseSupervisorCommandArgs([
      "node",
      "/opt/pi-config/scripts/coms-peer-supervisor.mjs",
      "worker",
      "--project",
      "my-proj",
    ]);
    assert.deepEqual(parsed, {
      name: "worker",
      project: "my-proj",
      sandbox: "off",
      container: null,
    });
  });

  it("rejects lookalike non-node or inline-eval command lines referencing coms-peer-supervisor.mjs", () => {
    assert.equal(
      parseSupervisorCommandArgs(["grep", "coms-peer-supervisor.mjs", "ws-1", "--project", "p1"]),
      null,
    );
    assert.equal(
      parseSupervisorCommandArgs(["vim", "/opt/scripts/coms-peer-supervisor.mjs", "ws-1"]),
      null,
    );
    assert.equal(
      parseSupervisorCommandArgs(["node", "-e", "console.log('coms-peer-supervisor.mjs')", "ws-1"]),
      null,
    );
    assert.equal(
      parseSupervisorCommandArgs(["node", "other-script.mjs", "/opt/scripts/coms-peer-supervisor.mjs", "ws-1"]),
      null,
    );
  });

  it("plans kill for a name-scoped disconnected orphan supervisor", () => {
    const orphanContainer = buildPeerContainerName("p1", "ws-1");
    const otherContainer = buildPeerContainerName("p2", "ws-1");
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { name: "ws-1", project: "p1" },
      isAlive: () => false,
      orphans: [
        { name: "ws-1", project: "p1", supervisorPid: 4242, container: orphanContainer },
        { name: "ws-1", project: "p2", supervisorPid: null, container: otherContainer },
      ],
    });
    assert.deepEqual(plan, [
      { name: "ws-1", project: "p1", signalPid: 4242, container: orphanContainer, reason: "supervisor" },
    ]);
  });

  it("refuses ambiguous orphan peer name spanning multiple projects", () => {
    const p1Ctr = buildPeerContainerName("p1", "ws-1");
    const p2Ctr = buildPeerContainerName("p2", "ws-1");
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { name: "ws-1" },
      isAlive: () => false,
      orphans: [
        { name: "ws-1", project: "p1", supervisorPid: 4242, container: p1Ctr },
        { name: "ws-1", project: "p2", supervisorPid: null, container: p2Ctr },
      ],
    });
    assert.deepEqual(
      plan.map((e) => [e.project, e.reason]).sort(),
      [
        ["p1", "ambiguous"],
        ["p2", "ambiguous"],
      ],
    );
  });

  it("plans kill for a project-scoped headless container", () => {
    const validCtr = buildPeerContainerName("p2", "ws-1");
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { all: true, project: "p2" },
      isAlive: () => false,
      orphans: [{ name: "ws-1", project: "p2", supervisorPid: null, container: validCtr }],
    });
    assert.deepEqual(plan, [
      { name: "ws-1", project: "p2", signalPid: null, container: validCtr, reason: "peer" },
    ]);
  });

  it("ignores unverified container hashes in orphan kill plan", () => {
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { all: true, project: "p2" },
      isAlive: () => false,
      orphans: [{ name: "tampered", project: "p2", supervisorPid: null, container: "pi-peer-p2-tampered-00000000" }],
    });
    assert.deepEqual(plan, []);
  });

  it("refuses signalling a native supervisor entry when PID fails supervisor identity verification", () => {
    const signalled: Array<[number, string]> = [];
    const ok = executePeerKillEntry(
      { name: "native-peer", project: "p1", signalPid: 9999, reason: "supervisor" },
      {
        killPid: (pid, sig) => signalled.push([pid, sig]),
        isSupervisorProcess: () => false,
      },
    );
    assert.equal(ok, false);
    assert.deepEqual(signalled, []);
  });

  it("scans Linux /proc supervisors strictly scoped to the requested comsDir", async () => {
    const validCtr = buildPeerContainerName("proj-a", "orphan-a");
    const supervisors = await scanLiveSupervisorProcesses(
      { comsDir: "/tmp/coms-root-a", defaultComsDir: "/home/user/.pi/coms" },
      {
        platform: "linux",
        selfPid: 100,
        readProcDir: () => ["100", "200", "201", "300", "self"],
        readProcCmdline: (pid) => {
          if (pid === 200) {
            return ["node", "/opt/scripts/coms-peer-supervisor.mjs", "orphan-a", "--project", "proj-a", "--sandbox", "podman"].join("\0");
          }
          if (pid === 201) {
            return ["node", "/opt/scripts/coms-peer-supervisor.mjs", "orphan-b", "--project", "proj-a", "--sandbox", "podman"].join("\0");
          }
          return ["grep", "coms-peer-supervisor.mjs", "orphan-c"].join("\0");
        },
        readProcEnviron: (pid) => {
          if (pid === 200) return ["PATH=/usr/bin", "PI_COMS_DIR=/tmp/coms-root-a"].join("\0");
          return ["PATH=/usr/bin", "PI_COMS_DIR=/tmp/coms-root-b"].join("\0");
        },
      },
    );
    assert.deepEqual(supervisors, [
      { name: "orphan-a", project: "proj-a", supervisorPid: 200, container: validCtr },
    ]);
  });

  it("verifies non-Linux supervisors against active supervision records without whitespace flag splitting", async () => {
    const ctr = buildPeerContainerName("my project", "ws-1");
    const supervisors = await scanLiveSupervisorProcesses(
      {
        comsDir: "/tmp/coms-mac",
        records: [
          { cname: "ws-1", project: "my project", pid: 400, container: ctr },
          { cname: "retired", project: "my project", pid: 401, exitedAt: "2026-12-20T00:00:00.000Z" },
        ],
      },
      {
        platform: "darwin",
        selfPid: 100,
        runPsForPids: (pids) => {
          assert.deepEqual(pids, [400]);
          return "400 /usr/local/bin/node /Users/dev/My Dir/scripts/coms-peer-supervisor.mjs ws-1 --project my project --purpose fix spaces\n";
        },
      },
    );
    assert.deepEqual(supervisors, [
      { name: "ws-1", project: "my project", supervisorPid: 400, container: ctr },
    ]);
  });

  it("discovers running Podman containers matching the requested comsDir", async () => {
    const validCtr = buildPeerContainerName("proj-a", "orphan-a");
    const containers = await scanRunningPeerContainers(
      { comsDir: "/tmp/coms-root-a" },
      {
        listContainers: () => [validCtr, "postgres"],
        inspectContainers: (names) => {
          assert.deepEqual(names, [validCtr]);
          return [{ container: validCtr, name: "orphan-a", project: "proj-a", comsDir: "/tmp/coms-root-a" }];
        },
      },
    );
    assert.deepEqual(containers, [
      { name: "orphan-a", project: "proj-a", supervisorPid: null, container: validCtr },
    ]);
  });

  it("excludes running Podman containers with mismatched hash or foreign comsDir", async () => {
    const otherRootCtr = buildPeerContainerName("proj-a", "other-root");
    const containers = await scanRunningPeerContainers(
      { comsDir: "/tmp/coms-root-a" },
      {
        listContainers: () => [otherRootCtr, "pi-peer-proj-a-forged-deadbeef"],
        inspectContainers: () => [
          { container: otherRootCtr, name: "other-root", project: "proj-a", comsDir: "/tmp/coms-root-b" },
          { container: "pi-peer-proj-a-forged-deadbeef", name: "forged", project: "proj-a", comsDir: "/tmp/coms-root-a" },
        ],
      },
    );
    assert.deepEqual(containers, []);
  });

  it("deduplicates matching supervisor with running container into one orphan entry", async () => {
    const ctrShared = buildPeerContainerName("proj-a", "shared");
    const ctrOnly = buildPeerContainerName("proj-a", "headless");
    const merged = await discoverOrphanPeers(
      { records: [], comsDir: "/tmp/coms-merge" },
      {
        scanSupervisors: async () => [
          { name: "shared", project: "proj-a", supervisorPid: 700, container: null },
        ],
        containerDeps: {
          listContainers: () => [ctrShared, ctrOnly],
          inspectContainers: () => [
            { container: ctrShared, name: "shared", project: "proj-a", comsDir: "/tmp/coms-merge" },
            { container: ctrOnly, name: "headless", project: "proj-a", comsDir: "/tmp/coms-merge" },
          ],
        },
      },
    );
    assert.deepEqual(merged, [
      { name: "shared", project: "proj-a", supervisorPid: 700, container: ctrShared },
      { name: "headless", project: "proj-a", supervisorPid: null, container: ctrOnly },
    ]);
  });

  it("revokes killed peer tokens over loopback when wsHubUrl uses a non-loopback host", async () => {
    const tmp = makeTempDir("coms-revoke-remote-url-");
    cleanupFns.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const tokenStorePath = path.join(tmp, "pi-ws-tokens.json");

    const server: PiWsServerHandle = await startPiWsServer({
      port: 0,
      bind: "0.0.0.0",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath: null,
    });
    cleanupFns.push(() => server.stop());

    const ctr = buildPeerContainerName("demo-proj", "lan-peer");
    const minted = await httpJson(server.port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:lan-peer@demo-proj", machine: ctr },
    });
    assert.equal(minted.status, 201);

    const revokedCount = await revokePeerWsTokens(
      [{ name: "lan-peer", project: "demo-proj", container: ctr }],
      { wsHubUrl: `ws://0.0.0.0:${server.port}/ws/peer` },
    );
    assert.equal(revokedCount, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenStorePath, "utf8")).tokens, []);
  });

  it("coms_peer_kill stops an orphaned Podman container absent from pi-ws-server", async () => {
    clearEnv("PI_COMS_SUPERVISED_PEER");
    clearEnv("PI_SUBAGENT_CHILD");
    const tmp = makeTempDir("coms-orphan-stop-");
    cleanupFns.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const comsDir = path.join(tmp, "coms");
    cleanupFns.push(withIsolatedComsEnv(comsDir));

    const server: PiWsServerHandle = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath: null,
      comsQueuePath: null,
    });
    cleanupFns.push(() => server.stop());

    const orphanContainer = buildPeerContainerName("demo-proj", "ws-orphan");
    const removedContainers: string[] = [];
    const signalledPids: Array<[number, string]> = [];
    const { pi, tools } = createFakePi();
    const reg: RegisteredComs = registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      wsHubUrl: `ws://127.0.0.1:${server.port}/ws/peer`,
      discoverOrphanPeers: async ({ comsDir: passedDir }) => {
        assert.equal(path.resolve(passedDir), path.resolve(comsDir));
        return [{ name: "ws-orphan", project: "demo-proj", supervisorPid: null, container: orphanContainer }];
      },
      killDeps: {
        killPid: (pid, sig) => signalledPids.push([pid, sig]),
        removeContainer: (ctr) => removedContainers.push(ctr),
        isSupervisorProcess: () => false,
      },
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const res = await tools.get("coms_peer_kill").execute("call-1", { name: "ws-orphan", project: "demo-proj" });
    assert.equal(res.details.ok, true);
    assert.equal(res.details.killed, 1);
    assert.deepEqual(signalledPids, []);
    assert.deepEqual(removedContainers, [orphanContainer]);
    assert.match(res.content[0].text, /Stopped: ws-orphan·demo-proj/);
  });

  it("coms_peer_kill revokes the killed orphan peer token across pi-ws-server restart", async () => {
    clearEnv("PI_COMS_SUPERVISED_PEER");
    clearEnv("PI_SUBAGENT_CHILD");
    const tmp = makeTempDir("coms-orphan-revoke-");
    cleanupFns.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const comsDir = path.join(tmp, "coms");
    const tokenStorePath = path.join(tmp, "pi-ws-tokens.json");
    cleanupFns.push(withIsolatedComsEnv(comsDir));

    const firstServer: PiWsServerHandle = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath: null,
    });
    cleanupFns.push(() => firstServer.stop());
    const port = firstServer.port;

    const orphanContainer = buildPeerContainerName("demo-proj", "ws-orphan");
    const minted = await httpJson(port, "POST", "/api/tokens", {
      body: { role: "peer", label: "podman:ws-orphan@demo-proj", machine: orphanContainer },
    });
    assert.equal(minted.status, 201);

    const { pi, tools } = createFakePi();
    const reg: RegisteredComs = registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      wsHubUrl: `ws://127.0.0.1:${port}/ws/peer`,
      discoverOrphanPeers: () => [
        { name: "ws-orphan", project: "demo-proj", supervisorPid: null, container: orphanContainer },
      ],
      killDeps: {
        killPid: () => {},
        removeContainer: () => {},
        isSupervisorProcess: () => false,
      },
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    await tools.get("coms_peer_kill").execute("call-2", { name: "ws-orphan", project: "demo-proj" });

    await firstServer.stop();
    const restarted = await startPiWsServer({
      port,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath: null,
      isLocalClient: () => false,
    });
    cleanupFns.push(() => restarted.stop());

    const afterRestart = await httpJson(restarted.port, "GET", "/api/sessions", {
      headers: { Authorization: `Bearer ${minted.body.token}` },
    });
    assert.equal(afterRestart.status, 401);
  });
});
