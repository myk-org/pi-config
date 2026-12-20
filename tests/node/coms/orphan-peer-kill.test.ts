/**
 * Unit tests for disconnected/orphaned peer discovery, cleanup, and token revocation in
 * `coms_peer_kill` (#1921).
 *
 * Uses isolated temp directories, injected OS/Podman scanners, and an isolated in-process
 * `pi-ws-server` — never touches real `~/.pi/`, host processes, or real Podman containers.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { parseSupervisorCommandArgs, planPeerKills } from "../../../extensions/coms/coms-peers.ts";
import {
  registerComs,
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
  it("parses supervisor argv into name, project, and deterministic Podman container name", () => {
    const podman = parseSupervisorCommandArgs([
      "node",
      "/opt/pi-config/scripts/coms-peer-supervisor.mjs",
      "ws-1",
      "--project",
      "my-proj",
      "--purpose",
      "--project fake-proj",
      "--sandbox",
      "podman",
    ]);
    assert.deepEqual(podman, {
      name: "ws-1",
      project: "my-proj",
      sandbox: "podman",
      container: buildPeerContainerName("my-proj", "ws-1"),
    });

    const native = parseSupervisorCommandArgs([
      "node",
      "/opt/pi-config/scripts/coms-peer-supervisor.mjs",
      "worker",
      "--project",
      "my-proj",
    ]);
    assert.deepEqual(native, {
      name: "worker",
      project: "my-proj",
      sandbox: "off",
      container: null,
    });
  });

  it("plans kills for disconnected orphan supervisors and headless containers with scope and ambiguity guards", () => {
    const orphanContainer = buildPeerContainerName("p1", "ws-1");
    const otherContainer = buildPeerContainerName("p2", "ws-1");

    const byName = planPeerKills({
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
    assert.deepEqual(byName, [
      { name: "ws-1", project: "p1", signalPid: 4242, container: orphanContainer, reason: "supervisor" },
    ]);

    const ambiguous = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { name: "ws-1" },
      isAlive: () => false,
      orphans: [
        { name: "ws-1", project: "p1", supervisorPid: 4242, container: orphanContainer },
        { name: "ws-1", project: "p2", supervisorPid: null, container: otherContainer },
      ],
    });
    assert.deepEqual(
      ambiguous.map((e) => [e.project, e.reason]).sort(),
      [
        ["p1", "ambiguous"],
        ["p2", "ambiguous"],
      ],
    );

    const headlessContainer = planPeerKills({
      rows: [],
      supervisedKeys: new Set(),
      records: [],
      request: { all: true, project: "p2" },
      isAlive: () => false,
      orphans: [
        { name: "ws-1", project: "p2", supervisorPid: null, container: otherContainer },
        { name: "tampered", project: "p2", supervisorPid: null, container: "pi-peer-p2-tampered-00000000" },
      ],
    });
    assert.deepEqual(headlessContainer, [
      { name: "ws-1", project: "p2", signalPid: null, container: otherContainer, reason: "peer" },
    ]);
  });

  it("scans /proc supervisors and verifies unrecorded Podman containers against deterministic hashes", () => {
    const validCtr = buildPeerContainerName("proj-a", "orphan-a");
    const supervisors = scanLiveSupervisorProcesses({
      platform: "linux",
      selfPid: 100,
      readProcDir: () => ["100", "200", "300", "self"],
      readProcCmdline: (pid) => {
        if (pid === 200) {
          return ["node", "/opt/scripts/coms-peer-supervisor.mjs", "orphan-a", "--project", "proj-a", "--sandbox", "podman"].join("\0");
        }
        return ["node", "/usr/bin/other-app"].join("\0");
      },
    });
    assert.deepEqual(supervisors, [
      { name: "orphan-a", project: "proj-a", supervisorPid: 200, container: validCtr },
    ]);

    const containers = scanRunningPeerContainers(
      { knownPeers: [] },
      {
        listContainers: () => [validCtr, "pi-peer-proj-a-forged-deadbeef", "postgres"],
        inspectContainers: (names) => {
          assert.deepEqual(names, [validCtr, "pi-peer-proj-a-forged-deadbeef"]);
          return [
            { container: validCtr, name: "orphan-a", project: "proj-a" },
            { container: "pi-peer-proj-a-forged-deadbeef", name: "forged", project: "proj-a" },
          ];
        },
      },
    );
    assert.deepEqual(containers, [
      { name: "orphan-a", project: "proj-a", supervisorPid: null, container: validCtr },
    ]);
  });

  it("coms_peer_kill stops an orphaned Podman container absent from pi-ws-server and revokes its persisted token", async () => {
    clearEnv("PI_COMS_SUPERVISED_PEER");
    clearEnv("PI_SUBAGENT_CHILD");
    const tmp = makeTempDir("coms-orphan-kill-");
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

    const removedContainers: string[] = [];
    const signalledPids: Array<[number, string]> = [];
    const { pi, tools } = createFakePi();
    const reg: RegisteredComs = registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      wsHubUrl: `ws://127.0.0.1:${port}/ws/peer`,
      discoverOrphanPeers: () => [
        { name: "ws-orphan", project: "demo-proj", supervisorPid: null, container: orphanContainer },
      ],
      killDeps: {
        killPid: (pid, sig) => signalledPids.push([pid, sig]),
        removeContainer: (ctr) => removedContainers.push(ctr),
        isSupervisorProcess: () => false,
      },
    });
    cleanupFns.push(() => reg.runtime.stop({ reason: "test_cleanup" }));

    const killTool = tools.get("coms_peer_kill");
    assert.ok(killTool, "coms_peer_kill tool must be registered");

    const res = await killTool.execute("call-1", { name: "ws-orphan", project: "demo-proj" });
    assert.equal(res.details.ok, true);
    assert.equal(res.details.killed, 1);
    assert.deepEqual(signalledPids, []);
    assert.deepEqual(removedContainers, [orphanContainer]);
    assert.match(res.content[0].text, /Stopped: ws-orphan·demo-proj/);

    // Restart pi-ws-server against the same tokenStorePath and verify the revoked token does not come back.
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
