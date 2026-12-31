import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearSettingsCache,
} from "../../../extensions/orchestrator/project-settings.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import {
  mintRemoteMachineToken,
  redactRemoteMachine,
  type RemoteMachineRecord,
  type RemoteMachineTeardownTarget,
} from "../../../extensions/shared/remote-machines.ts";
import {
  REX_HOST_MANAGED_BY,
  assertNoRexSecretEnvFlags,
  buildRexNewBlockPayload,
  clearRexHostsCache,
  computePiConfigContentHashAsync,
  createScopedRexHubProxy,
  ensureRexPeersSession,
  formatRexSshTarget,
  probeRemoteMachineViaRex,
  probeRemoteRex,
  probeRexBothEnds,
  syncRemoteRexViaRex,
  removeRexHostEntry,
  resolveRexServerTarget,
  rexBlockProcessStatus,
  rexRunBlock,
  startRexForwardShare,
  syncRemotePiConfigViaRex,
  syncRexHostEntry,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  REMOTE_COMMIT_MISSING_EXIT_CODE,
  buildRemoteGitCloneScript,
  buildRemotePodmanLaunchScript,
  buildSafeRemotePeerSlug,
  killRemoteSupervisedPeer,
  planPeerKills,
  sanitizeBundledPiConfigSettings,
  supervisedPeerKeys,
  validateRemotePeerBaseDir,
  type KillPlanEntry,
} from "../../../extensions/coms/coms-peers.ts";
import type { RegistryRow } from "../../../extensions/coms/coms-registry-core.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import { runRemotePeerKill } from "../../../extensions/coms/coms-wrapper.ts";
import { collectMachines } from "../../../scripts/pidash-api.ts";

const tempDirs: string[] = [];
const prevEnv = new Map<string, string | undefined>();

function setTempEnv(key: string, value: string | undefined): void {
  if (!prevEnv.has(key)) prevEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setupIsolatedSettings(prefix: string): { root: string; repoDir: string; agentDir: string } {
  const root = makeTempDir(prefix);
  const homeDir = path.join(root, "home");
  const agentDir = path.join(homeDir, ".pi", "agent");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  setTempEnv("HOME", homeDir);
  setTempEnv("PI_CODING_AGENT_DIR", agentDir);
  setTempEnv("PI_CONFIG_DIR", path.join(homeDir, ".pi"));
  setTempEnv("PI_REMOTE_MACHINES_ENABLED", undefined);
  setTempEnv("PI_WS_REMOTE_URL", undefined);
  clearSettingsCache();
  return { root, repoDir, agentDir };
}

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias: "gpu-box",
    host: "10.0.0.42",
    port: 22,
    user: "dev",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash,
    createdAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  for (const [k, v] of prevEnv.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  prevEnv.clear();
  clearSettingsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

/** A Rex server with several sessions, where Rex cannot pick one itself. */
const listSessions: RexRunner = async () => ({
  exitCode: 0,
  stdout: JSON.stringify({ sessions: [{ session_id: "session:own", label: "work" }, { session_id: "session:peers", label: "pi-peers" }] }),
  stderr: "",
});

describe("Rex-only remote machine schema", () => {
  it("omits tokenHash in redactRemoteMachine", () => {
    const red = redactRemoteMachine(makeMachine({ identityFile: "/secret/id" }), { remoteCaller: true });
    assert.equal("tokenHash" in red, false);
    assert.equal(red.identityFile, undefined);
  });
});

describe("both-ends Rex detection", () => {
  it("probeRemoteRex parses rex 1.0.1 whoami --json payload", async () => {
    const machine = makeMachine({ user: "dev", host: "10.20.30.44", port: 22 });
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout:
        JSON.stringify(
          {
            account: "dev",
            endpoint: "ssh://dev@10.20.30.44",
            pid: 1302297,
            instance_id: "ee1bab45-db90-4b1a-bc60-860787c57af8",
            host_id: "927fa569-5092-4a63-a96f-767a50cbe3e4",
            rex_version: "1.0.1",
            api_revision: 31,
          },
          null,
          2,
        ) + "\n",
      stderr: "",
    });
    const res = await probeRemoteRex(machine, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.version, "1.0.1");
    assert.equal(res.apiRev, 31);
    assert.equal(res.serverId, "ee1bab45-db90-4b1a-bc60-860787c57af8");
  });

  it("probeRemoteRex supports legacy whoami --json version/api_rev/server_id fields", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ version: "1.0.0", api_rev: 30, server_id: "srv-legacy-1" }),
      stderr: "",
    });
    const res = await probeRemoteRex(machine, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.version, "1.0.0");
    assert.equal(res.apiRev, 30);
    assert.equal(res.serverId, "srv-legacy-1");
  });

  for (const [label, failure] of [
    ["a command timeout", { exitCode: 124, stderr: "Rex command timed out after 12000ms" }],
    ["an SSH connection timeout", { exitCode: 1, stderr: "ssh: connect to host 10.0.0.42 port 22: Connection timed out" }],
    ["a refused SSH connection", { exitCode: 1, stderr: "ssh: connect to host 10.0.0.42 port 22: Connection refused" }],
    ["an unknown host", { exitCode: 1, stderr: "ssh: Could not resolve hostname gpu-box: Name or service not known" }],
    ["an unknown host key", { exitCode: 1, stderr: "Host key verification failed." }],
    ["a rejected SSH login", { exitCode: 1, stderr: "dev@10.0.0.42: Permission denied (publickey)." }],
  ] as const) {
    it(`reports ${label} as an unreachable machine, not as a missing Rex server (#2136)`, async () => {
      const runRex: RexRunner = async (_bin, args) =>
        args[0] === "version" ? { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" } : { stdout: "", ...failure };
      const res = await probeRexBothEnds(makeMachine(), { runRex });
      assert.equal(res.ok, false);
      assert.equal(res.remoteOk, false);
      assert.equal(res.missing, "none");
      assert.match(res.error ?? "", /(?:Could not reach|SSH login failed on) .*ssh:\/\/dev@10\.0\.0\.42/);
      assert.ok(res.error?.includes(failure.stderr));
      assert.doesNotMatch(res.error ?? "", /BOTH ends|rex server install/);

      const sync = await syncRemoteRexViaRex(makeMachine(), {}, { runRex });
      assert.equal(sync.reason, "remote_rex_unreachable");
      assert.doesNotMatch(sync.error ?? "", /BOTH ends|rex server install/);
    });
  }
});

describe("Rex-only enforcement", () => {
  it("tears down remote peer strictly via rex send-key then block close", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      rexCalls.push([...args]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const stopped = await killRemoteSupervisedPeer(
      {
        name: "worker-1",
        project: "proj",
        signalPid: null,
        remote: true,
        machine: machine.alias,
        rexBlockId: "blk-99",
        reason: "remote",
      },
      machine,
      { rexDeps: { runRex } },
    );
    assert.equal(stopped, true);
    assert.deepEqual(rexCalls, [
      ["-S", "ssh://dev@10.0.0.42", "send-key", "-b", "blk-99", "ctrl+c"],
      ["-S", "ssh://dev@10.0.0.42", "block", "close", "blk-99"],
    ]);
  });
});

describe("Rex transport operations", () => {
  it("refuses any --env flag to prevent secret persistence", () => {
    assert.throws(() => assertNoRexSecretEnvFlags(["-S", "ssh://dev@h", "run", "--env", "PI_WS_TOKEN=secret", "--", "id"]));
    assert.throws(() => buildRexNewBlockPayload("session:1", ["id"], { extraFlags: ["--env=PI_WS_TOKEN=secret"] }));
  });

  it("rexRunBlock parses pretty-printed multi-line session.new_block JSON output", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers-2", label: "pi-peers" }] }), stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: [
          "{",
          '  "block_id": "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc",',
          '  "revision": 0',
          "}",
          "",
        ].join("\n"),
        stderr: "",
      };
    };
    const res = await rexRunBlock(machine, ["echo", "hi"], { label: "peer-a" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.blockId, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc");
      assert.equal(res.sessionId, "session:pi-peers-2");
      assert.equal(res.windowId, null);
    }
  });

  it("rexBlockProcessStatus parses running rex 1.0.1 process with null last_exit and child pid", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        last_exit: null,
        child: { pid: 3988991, name: "sleep" },
        foreground: { pid: 3988991 },
        home: "/home/dev",
      }),
      stderr: "",
    });
    const res = await rexBlockProcessStatus(machine, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc", { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.running, true);
      assert.equal(res.lastExit, null);
      assert.equal(res.pid, 3988991);
    }
  });

  it("rexBlockProcessStatus parses signal-interrupted rex 1.0.1 process with exit_code -1", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        last_exit: { exit_code: -1, error: "signal: interrupt" },
        home: "/home/dev",
      }),
      stderr: "",
    });
    const res = await rexBlockProcessStatus(machine, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc", { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.running, false);
      assert.equal(res.lastExit, -1);
      assert.equal(res.pid, null);
    }
  });

  it("rexBlockProcessStatus returns structured error on exit 0 with unparseable stdout", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: "not-json\n",
      stderr: "",
    });
    const res = await rexBlockProcessStatus(machine, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc", { runRex });
    assert.equal(res.ok, false);
    assert.equal("running" in res, false);
    if (!res.ok) {
      assert.equal(res.exitCode, 1);
      assert.match(res.stderr, /Invalid JSON from rex block call process/);
      assert.match(res.error, /Invalid JSON from rex block call process/);
    }
  });

  it("does not open a forward when the remote sessions cannot be listed", async () => {
    let spawned = false;
    const forward = startRexForwardShare(makeMachine({ backend: "podman" }), 19192, {
      spawnForward: () => {
        spawned = true;
        throw new Error("not expected");
      },
    }, { runRex: async () => ({ exitCode: 1, stdout: "", stderr: "no route to host" }) });
    await assert.rejects(forward, /no route to host/);
    assert.equal(spawned, false);
  });

  it("strips host-only remote pool keys in sanitizeBundledPiConfigSettings", () => {
    const out = JSON.parse(
      sanitizeBundledPiConfigSettings(
        JSON.stringify({ remote_machines_enabled: true, pi_ws_hub_token: "secret", dco: true }),
      ),
    );
    assert.equal("remote_machines_enabled" in out, false);
    assert.equal("pi_ws_hub_token" in out, false);
    assert.equal(out.dco, true);
  });
});

describe("PiDash /api/machines schema", () => {
  it("omits hubToken, inRex, identityFile for remote callers", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-api-remote-");
    const m = makeMachine({ identityFile: "/home/dev/.ssh/id_ed25519" });
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [m]).ok, true);
    clearSettingsCache();

    const snap = collectMachines(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        env: { REX_BLOCK: "blk-local-1" },
      },
      repoDir,
      { remoteCaller: true },
    );
    assert.equal("hubToken" in snap, false);
    assert.equal("inRex" in snap, false);
    assert.equal(snap.machines[0]?.identityFile, undefined);
    assert.match(snap.machines[0]?.rexCommand ?? "", /^rex -S ssh:\/\/dev@10\.0\.0\.42 /);
  });

  function setupRexApiSnapshotFixture(prefix: string) {
    const { repoDir } = setupIsolatedSettings(prefix);
    const m = makeMachine();
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [m]).ok, true);
    clearSettingsCache();

    const deps = {
      getPort: () => 19190,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getSupervisionRecords: () => [
        {
          cname: "w1",
          project: "demo",
          remote: true,
          machine: m.alias,
          rexBlockId: "blk-live-7",
          container: "pi-peer-demo-w1",
        },
      ],
      getLivePeers: () => [
        {
          name: "w1",
          project: "demo",
          endpoint: "ws-hub://s1",
          cwd: "/ws",
          purpose: "",
          busy: false,
          queueDepth: 0,
          contextUsedPct: 0,
          startedAt: new Date().toISOString(),
          pid: null,
          container: "pi-peer-demo-w1",
          remote: true,
          machine: m.alias,
          heartbeatAt: new Date().toISOString(),
        },
      ],
      getRexStatus: () => ({
        local: { ok: true, version: "rex 1.0.2" },
        machines: {
          [m.alias]: {
            ok: true,
            target: formatRexSshTarget(m),
            localOk: true,
            remoteOk: true,
            missing: "none" as const,
            localVersion: "rex 1.0.2",
            remoteVersion: "1.0.2",
            apiRev: 31,
            error: null,
          },
        },
      }),
      getRexPeerLogs: () => ({
        [`${m.alias}::blk-live-7`]: {
          scrollbackTail: "peer ready\n",
          exitStatus: { running: true, lastExit: null, pid: 1234 },
        },
      }),
    };
    return { repoDir, deps };
  }

  it("redacts localRex, rexStatus, rexBlockId, scrollbackTail, exitStatus for remote callers", () => {
    const { repoDir, deps } = setupRexApiSnapshotFixture("pi-rex-api-remote-");
    const remoteSnap = collectMachines(deps, repoDir, { remoteCaller: true });
    assert.equal("localRex" in remoteSnap, false);
    assert.equal(remoteSnap.machines[0]?.rexStatus, undefined);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.rexBlockId, null);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.scrollbackTail, undefined);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.exitStatus, undefined);
  });
});

describe("Rex hardening helpers", () => {
  it("lets only the peer's own hub routes through createScopedRexHubProxy, with its token", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      req.on("data", (chunk) => res.write(chunk));
      req.on("end", () => res.end(req.headers.authorization));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as any).port as number;
    const proxy = await createScopedRexHubProxy({
      targetPort: upPort,
      allowedBearerToken: "pirm_expected_token_xyz", // pragma: allowlist secret
    });
    try {
      const healthRes = await fetch(`http://127.0.0.1:${proxy.port}/api/health`);
      assert.equal(healthRes.status, 200);
      const machinesRes = await fetch(`http://127.0.0.1:${proxy.port}/api/machines`);
      assert.equal(machinesRes.status, 403);
      const tokensRes = await fetch(`http://127.0.0.1:${proxy.port}/api/tokens`, { method: "POST" });
      assert.equal(tokensRes.status, 403);
      const memory = (token: string) =>
        fetch(`http://127.0.0.1:${proxy.port}/api/coms/memory`, { method: "POST", body: "change;", headers: { Authorization: `Bearer ${token}` } });
      assert.equal(await (await memory("pirm_expected_token_xyz")).text(), "change;Bearer pirm_expected_token_xyz");
      assert.equal((await memory("other")).status, 403);
    } finally {
      proxy.close();
      upstream.close();
    }
  });

  it("wires hub-lease watchdog and removes staged host-qodo credentials on exit or signal", () => {
    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-w1",
      podmanImage: "localhost/pi-peer:abc123456789", // pragma: allowlist secret
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      envFile: "/tmp/peer.env",
      workspaceDir: "/tmp/ws",
      agentDir: "/tmp/agent",
      hostQodoDir: "/tmp/host-qodo",
      probeUrl: "http://10.0.0.42:45123/api/health",
      hubLeaseMs: 60_000,
    });
    assert.match(script, /WATCH_URL='http:\/\/10\.0\.0\.42:45123\/api\/health'/);
    assert.match(script, /WATCH_PID=\$!/);
    assert.match(script, /trap 'cleanup_rex_podman; exit 130' INT TERM HUP/);
    assert.ok(script.includes("rm -rf -- '/tmp/host-qodo'"), "must clean up staged host-qodo credentials on container exit/teardown");
  });

  it("syncRemotePiConfigViaRex extracts atomically under lock without removing completed targets and prunes stale caches", async () => {
    const pkgRoot = makeTempDir("pi-rex-piconfig-miss-");
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", version: "8.11.0" }));
    fs.mkdirSync(path.join(pkgRoot, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "scripts", "podman-peer-entrypoint.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
    fs.mkdirSync(path.join(pkgRoot, "extensions", "coms"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "extensions", "coms", "index.ts"), "export const ok = true;\n");
    const h1 = (await computePiConfigContentHashAsync(pkgRoot)).hash;

    const machine = makeMachine({ alias: "build-host", backend: "podman" });
    const simulatedRemoteHome = makeTempDir("pi-rex-remote-home-");
    const runtimeRoot = path.join(simulatedRemoteHome, ".pi", "remote-runtime");
    fs.mkdirSync(runtimeRoot, { recursive: true });
    // Pre-populate 2 older stale cached hashes; with maxCachedVersions=2, oldest must be pruned after sync.
    const oldA = path.join(runtimeRoot, "pi-orchestrator-config-0000000000000001");
    const oldB = path.join(runtimeRoot, "pi-orchestrator-config-0000000000000002");
    fs.mkdirSync(oldA, { recursive: true });
    fs.mkdirSync(oldB, { recursive: true });
    fs.utimesSync(oldA, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
    fs.utimesSync(oldB, new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));

    let copiedTarballDest = "";
    let lastExtractScript = "";
    const missRunner: RexRunner = async (_bin, args) => {
      if (args.includes("cp")) {
        const src = args[args.length - 2] ?? "";
        const dest = (args[args.length - 1] ?? "").replace(/^:/, "");
        copiedTarballDest = dest;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        if (script.includes("LOCK=")) lastExtractScript = script;
        const out = execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
        const blockId = script.includes("PI_CONFIG_CACHED") ? "blk-chk" : "blk-ext";
        if (blockId === "blk-chk") {
          assert.match(out, /PI_CONFIG_CACHED=0/);
        }
        return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-chk" ? "PI_CONFIG_CACHED=0\n" : "" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const missRes = await syncRemotePiConfigViaRex(
      machine,
      simulatedRemoteHome,
      { piConfigDir: pkgRoot, maxCachedVersions: 2 },
      { runRex: missRunner },
    );
    assert.equal(missRes.ok, true);
    assert.equal(missRes.cached, false);
    assert.equal(missRes.hash, h1);
    assert.ok(copiedTarballDest.includes(`.pi/remote-runtime/.pi-config-${h1}-`));
    assert.equal(fs.existsSync(copiedTarballDest), false, "remote tarball must be deleted by extract trap");
    assert.equal(fs.existsSync(path.join(missRes.remoteDir, ".pi-sync-complete")), true);
    assert.equal(fs.readFileSync(path.join(missRes.remoteDir, ".pi-sync-complete"), "utf8").trim(), h1);
    assert.equal(fs.existsSync(path.join(missRes.remoteDir, "extensions", "coms", "index.ts")), true);
    assert.ok((fs.statSync(missRes.entrypointPath).mode & 0o111) !== 0, "extracted podman-peer-entrypoint.sh must be executable");
    assert.equal(fs.existsSync(oldA), false, "oldest stale pi-config cache dir must be pruned");
    assert.equal(fs.existsSync(oldB), true, "second-newest cache dir within maxCachedVersions must remain");
    assert.equal(fs.existsSync(`${missRes.remoteDir}.lock`), false, "sync lockdir must be released");

    // Simulate concurrent second miss: target already completed before extract runs -> must preserve existing target inode!
    const sentinelPath = path.join(missRes.remoteDir, ".concurrent-sentinel");
    fs.writeFileSync(sentinelPath, "preserved\n");
    fs.writeFileSync(copiedTarballDest, "");
    execFileSync("tar", ["-czf", copiedTarballDest, "-C", pkgRoot, "package.json", "scripts/podman-peer-entrypoint.sh"]);
    execFileSync("/bin/sh", ["-c", lastExtractScript]);
    assert.equal(fs.existsSync(sentinelPath), true, "concurrent extract must never remove an already-completed target directory");
  });

  it("clones default branch creating local unpushed branch in buildRemoteGitCloneScript", () => {
    const root = makeTempDir("pi-rex-unpushed-branch-");
    const bare = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    const ws = path.join(root, "ws");
    const envFile = path.join(root, "peer.env");
    const askpass = path.join(root, "askpass.sh");
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    fs.writeFileSync(envFile, "PI_PEER_CNAME=test\n", { mode: 0o600 });
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore", env: gitEnv });
    execFileSync("git", ["clone", bare, seed], { stdio: "ignore", env: gitEnv });
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"], { stdio: "ignore", env: gitEnv });
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"], { stdio: "ignore", env: gitEnv });
    fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
    execFileSync("git", ["-C", seed, "add", "README.md"], { stdio: "ignore", env: gitEnv });
    execFileSync("git", ["-C", seed, "commit", "-m", "init"], { stdio: "ignore", env: gitEnv });
    execFileSync("git", ["-C", seed, "push", "origin", "HEAD"], { stdio: "ignore", env: gitEnv });

    const script = buildRemoteGitCloneScript({
      envFile,
      workspaceDir: ws,
      askpassPath: askpass,
      httpsUrl: bare,
      branch: "stage-unpushed-local",
      chmodEnvFile: true,
    });
    execFileSync("/bin/sh", ["-c", script], { stdio: "pipe", env: gitEnv });
    assert.equal(execFileSync("git", ["-C", ws, "branch", "--show-current"], { encoding: "utf8", env: gitEnv }).trim(), "stage-unpushed-local");
    execFileSync("/bin/sh", ["-c", script], { stdio: "pipe", env: gitEnv });
    assert.equal(execFileSync("git", ["-C", ws, "branch", "--show-current"], { encoding: "utf8", env: gitEnv }).trim(), "stage-unpushed-local");
  });

  it("moves the remote workspace to the worktree commit, or exits with its own code (#2136)", () => {
    const base = { envFile: "/tmp/peer.env", workspaceDir: "/tmp/ws", askpassPath: "/tmp/askpass.sh", httpsUrl: "https://github.com/example-org/example-repo.git" };
    const headSha = "deadbeef";
    const onBranch = buildRemoteGitCloneScript({ ...base, branch: "feature", headSha });
    const pin = onBranch.slice(onBranch.lastIndexOf("git clone"));
    assert.match(pin, /fetch origin 'deadbeef'/, "the commit is set after the clone");
    assert.match(pin, new RegExp(`"not our ref".*exit ${REMOTE_COMMIT_MISSING_EXIT_CODE}`));
    assert.match(pin, /checkout -f -B 'feature' 'deadbeef'$/m);

    assert.match(buildRemoteGitCloneScript({ ...base, branch: null, headSha }), /checkout -f --detach 'deadbeef'$/m);
    assert.doesNotMatch(buildRemoteGitCloneScript({ ...base, branch: "feature" }), /deadbeef|exit 65/);
  });
});

describe("remote Rex peer kill planning", () => {
  function makeLiveRemoteRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
    return {
      project: "demo",
      name: "e2e-rex-1937",
      pid: 1,
      cwd: "/workspace",
      purpose: "test",
      endpoint: "ws-hub://sess-rex-live",
      busy: false,
      queueDepth: 0,
      contextUsedPct: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      heartbeatAt: "2026-01-01T00:00:05.000Z",
      remote: true,
      machine: "build-host",
      ...overrides,
    };
  }

  it("planPeerKills returns reason remote for a live remote Rex peer via supervisedPeerKeys", () => {
    const container = buildPeerContainerName("demo", "e2e-rex-1937");
    const rexBlockId = "block:01a296a5-e2aa-7ec0-a97f-d5166362dff4";
    const records = [
      {
        cname: "e2e-rex-1937",
        project: "demo",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId,
        container,
        wsTokenId: "tok_live",
      },
    ];
    const supervisedKeys = supervisedPeerKeys(records);
    const plan = planPeerKills({
      rows: [makeLiveRemoteRow()],
      supervisedKeys,
      records,
      request: { name: "e2e-rex-1937", project: "demo" },
      isAlive: () => true,
    });
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0], {
      name: "e2e-rex-1937",
      project: "demo",
      signalPid: null,
      remote: true,
      machine: "build-host",
      rexBlockId,
      remotePid: null,
      container,
      wsTokenId: "tok_live",
      reason: "remote",
    });
  });

  it("planPeerKills returns reason remote for a booting remote Rex record absent from hub rows", () => {
    const container = buildPeerContainerName("demo", "booting-rex");
    const records = [
      {
        cname: "booting-rex",
        project: "demo",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId: "block:booting-1",
        container,
        wsTokenId: "tok_boot",
      },
    ];
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: supervisedPeerKeys(records),
      records,
      request: { name: "booting-rex", project: "demo" },
      isAlive: () => true,
    });
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0], {
      name: "booting-rex",
      project: "demo",
      signalPid: null,
      remote: true,
      machine: "build-host",
      rexBlockId: "block:booting-1",
      remotePid: null,
      container,
      wsTokenId: "tok_boot",
      reason: "remote",
    });
  });

  it("planPeerKills reports ambiguous when active remote records share a name across projects", () => {
    const records = [
      {
        cname: "dup-rex",
        project: "proj-a",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId: "block:dup-a",
      },
      {
        cname: "dup-rex",
        project: "proj-b",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId: "block:dup-b",
      },
    ];
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: supervisedPeerKeys(records),
      records,
      request: { name: "dup-rex" },
      isAlive: () => true,
    });
    assert.equal(plan.length, 2);
    assert.deepEqual(plan, [
      { name: "dup-rex", project: "proj-a", signalPid: null, reason: "ambiguous" },
      { name: "dup-rex", project: "proj-b", signalPid: null, reason: "ambiguous" },
    ]);
  });

  it("supervisedPeerKeys excludes retired remote supervision records", () => {
    const keys = supervisedPeerKeys([
      { cname: "stopped-rex", project: "demo", pid: 0, remote: true, machine: "build-host", stoppedAt: "2026-01-01T01:00:00.000Z" },
      { cname: "exited-rex", project: "demo", pid: 0, remote: true, machine: "build-host", exitedAt: "2026-01-01T01:00:00.000Z" },
      { cname: "failed-rex", project: "demo", pid: 0, remote: true, machine: "build-host", failedAt: "2026-01-01T01:00:00.000Z" },
    ]);
    assert.equal(keys.size, 0);
  });

  it("planPeerKills refuses to signal a local human peer matching a remote supervision record", () => {
    const records = [
      {
        cname: "e2e-rex-1937",
        project: "demo",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId: "block:remote-only",
      },
    ];
    const plan = planPeerKills({
      rows: [makeLiveRemoteRow({ remote: undefined, machine: undefined, pid: 77777 })],
      supervisedKeys: supervisedPeerKeys(records),
      records,
      request: { name: "e2e-rex-1937", project: "demo" },
      isAlive: () => true,
    });
    assert.deepEqual(plan, [
      { name: "e2e-rex-1937", project: "demo", signalPid: null, reason: "not-supervised" },
    ]);
  });

  it("planPeerKills skips active remote records listed in skipKeys", () => {
    const records = [
      {
        cname: "e2e-rex-1937",
        project: "demo",
        pid: 0,
        remote: true,
        machine: "build-host",
        rexBlockId: "block:skip-1",
      },
    ];
    const plan = planPeerKills({
      rows: [],
      supervisedKeys: supervisedPeerKeys(records),
      records,
      request: { all: true, project: "demo" },
      isAlive: () => true,
      skipKeys: new Set(["demo::e2e-rex-1937"]),
    });
    assert.deepEqual(plan, []);
  });

  it("runRemotePeerKill logs debug warning then falls back to Rex kill when WS shutdown RPC fails", async () => {
    const entry: KillPlanEntry = {
      name: "e2e-rex-1937",
      project: "demo",
      signalPid: null,
      remote: true,
      machine: "build-host",
      rexBlockId: "block:ws-fail-1",
      remotePid: null,
      wsTokenId: "tok_fail",
      reason: "remote",
    };
    const machineRec = makeMachine({ alias: "build-host" });
    const localHubHttpBaseUrl = "http://127.0.0.1:19192";
    const debugEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const killCalls: Array<{
      entry: KillPlanEntry;
      machine: RemoteMachineTeardownTarget | undefined;
      opts: Parameters<typeof killRemoteSupervisedPeer>[2];
    }> = [];

    await runRemotePeerKill({
      entry,
      machineRec,
      liveRow: { comsSessionId: "sess-rex-live" },
      activeHub: {
        isConnected: () => true,
        rpc: async () => {
          throw new Error("ws shutdown timed out");
        },
      },
      localHubHttpBaseUrl,
      logger: {
        debug: (event, data) => {
          debugEvents.push({ event, data });
        },
      },
      killRemote: async (calledEntry, calledMachine, calledOpts) => {
        killCalls.push({ entry: calledEntry, machine: calledMachine, opts: calledOpts });
        return true;
      },
    });

    assert.deepEqual(debugEvents, [
      {
        event: "coms_peer_kill_remote_ws_shutdown_failed",
        data: { name: "e2e-rex-1937", project: "demo", error: "ws shutdown timed out" },
      },
    ]);
    assert.equal(killCalls.length, 1);
    assert.equal(killCalls[0]!.entry, entry);
    assert.equal(killCalls[0]!.machine, machineRec);
    assert.equal(killCalls[0]!.opts?.localHubHttpBaseUrl, localHubHttpBaseUrl);
    assert.equal(typeof killCalls[0]!.opts?.markStoppedFn, "function");
  });
});

describe("Rex remote Podman-only fail-closed (#1962)", () => {
  it("rejects backend: 'native' in probeRemoteMachineViaRex without invoking rex", async () => {
    let rexCalled = false;
    const legacyNative = {
      ...makeMachine({ alias: "legacy-native" }),
      backend: "native" as unknown as "podman",
    };
    const res = await probeRemoteMachineViaRex(legacyNative, "http://127.0.0.1:19192/api/health", {
      podmanImage: "localhost/pi-peer:abc123",
      runRex: async () => {
        rexCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.backendOk, false);
    assert.equal(rexCalled, false);
    assert.match(res.errors[0] ?? "", /Machine "legacy-native": unsandboxed remote backend "native" is disabled.*podman/i);
  });
});

describe("Rex native detached blocks, 0-window pi-peers session, hosts registry (#1979)", () => {
  it("ensureRexPeersSession uses identical cross-process idempotency_key across independent runners", async () => {
    const machine = makeMachine();
    const keys: string[] = [];
    const makeRunner = (): RexRunner => async (_bin, args) => {
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
      if (args.includes("session.create")) {
        const body = JSON.parse(args[args.length - 1] ?? "{}") as { idempotency_key?: string };
        keys.push(body.idempotency_key ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ session_id: "session:shared-dedup" }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const r1 = await ensureRexPeersSession(machine, { runRex: makeRunner() });
    const r2 = await ensureRexPeersSession(machine, { runRex: makeRunner() });
    assert.equal(r1.ok && r2.ok, true);
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.equal(keys[0], "pi-config:session:pi-peers:ssh://dev@10.0.0.42");
  });

  it("ensureRexPeersSession recovers cleanly from session.create conflict by re-listing", async () => {
    const machine = makeMachine();
    let listCount = 0;
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        listCount++;
        const sessions =
          listCount === 1 ? [] : [{ session_id: "session:raced-pi-peers", label: "pi-peers" }];
        return { exitCode: 0, stdout: JSON.stringify({ sessions }), stderr: "" };
      }
      if (args.includes("session.create")) {
        return { exitCode: 1, stdout: "", stderr: "conflict: session already exists" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await ensureRexPeersSession(machine, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.sessionId, "session:raced-pi-peers");
      assert.equal(res.created, false);
    }
    assert.equal(listCount, 2);
  });

  it("rexRunBlock with opts.wait propagates exact non-zero exit code via native rex wait", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:live", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "block:wait-42", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 42, stdout: JSON.stringify({ exit_code: 42, error: "exit status 42" }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") {
          return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 42, error: "exit status 42" } }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await rexRunBlock(
      machine,
      ["/bin/sh", "-c", "exit 42"],
      { wait: true, label: "fail-42", idempotencyKey: "wait-idem-42", timeoutMs: 15_000 },
      { runRex },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.exitCode, 42);
      assert.equal(res.blockId, "block:wait-42");
      assert.equal(res.sessionId, "session:live");
    }
    assert.equal(calls.some((c) => c.includes("run")), false);
    assert.deepEqual(
      calls.find((c) => c.includes("wait")),
      ["-S", "ssh://dev@10.0.0.42", "wait", "-s", "session:live", "block:wait-42", "--for", "15s", "--json"],
    );
    assert.ok(calls.find((c) => c.includes("block.method") && (c[c.length - 1] ?? "").includes('"process"')));
  });

  function makeHostRegistryFixture(initialHosts: Array<Record<string, unknown>> = []) {
    const stored: Array<Record<string, unknown>> = initialHosts.map((h) => ({ ...h }));
    const seenTargets: string[] = [];
    const seenMethods: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "-S") seenTargets.push(args[1] ?? "");
      if (args[0] === "api" && args[1] === "call") {
        const method = args[2] ?? "";
        seenMethods.push(method);
        if (method === "hosts.list") {
          return { exitCode: 0, stdout: JSON.stringify({ hosts: stored, hash: "hash-1" }), stderr: "" };
        }
        if (method === "hosts.put") {
          const body = JSON.parse(args[3] ?? "{}") as { host: Record<string, unknown> };
          const id = typeof body.host.id === "string" ? body.host.id : `host:id-${stored.length + 1}`;
          const rec = { ...body.host, id, updated_at: "2026-12-21T00:00:00Z" };
          const idx = stored.findIndex((h) => h.id === id);
          if (idx >= 0) stored[idx] = rec;
          else stored.push(rec);
          return { exitCode: 0, stdout: JSON.stringify({ host: rec, hash: "hash-2" }), stderr: "" };
        }
        if (method === "hosts.remove") {
          const body = JSON.parse(args[3] ?? "{}") as { id?: string };
          const idx = stored.findIndex((h) => h.id === body.id);
          const removed = idx >= 0;
          if (idx >= 0) stored.splice(idx, 1);
          return { exitCode: 0, stdout: JSON.stringify({ removed, hash: "hash-3" }), stderr: "" };
        }
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-routed", revision: 0 }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    return { stored, seenTargets, seenMethods, runRex };
  }

  it("syncRexHostEntry preserves existing id with unknown fields on managed re-sync", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const { runRex } = makeHostRegistryFixture([
      {
        id: "host:id-1",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
        custom_meta: "keep-me",
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex, hostId: "remote-host-42" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, false);
      assert.equal(res.host.id, "host:id-1");
      assert.equal(res.host.host_id, "remote-host-42");
      assert.equal(res.host["custom_meta"], "keep-me");
    }
    clearRexHostsCache({ runRex });
  });

  it("syncRexHostEntry refuses to overwrite an unowned user Rex host colliding on label", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const { stored, seenMethods, runRex } = makeHostRegistryFixture([
      {
        id: "host:user-owned-1",
        label: "build-host",
        endpoints: ["build-host.tail1234.ts.net"],
        added_from: "rex-app",
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.error, /user-managed Rex host/i);
    }
    assert.equal(seenMethods.includes("hosts.put"), false);
    assert.deepEqual(stored[0]?.["endpoints"], ["build-host.tail1234.ts.net"]);
    clearRexHostsCache({ runRex });
  });

  it("resolveRexServerTarget falls back to ssh target when identityFile is set", async () => {
    const machine = makeMachine({
      alias: "build-host",
      user: "dev",
      host: "10.20.30.44",
      port: 22,
      identityFile: "/home/dev/.ssh/custom_ed25519",
    });
    const { runRex } = makeHostRegistryFixture([
      { id: "host:id-1", label: "build-host", endpoints: ["ssh://dev@10.20.30.44"], managed_by: REX_HOST_MANAGED_BY },
    ]);
    assert.equal(await resolveRexServerTarget(machine, { runRex, refresh: true }), "ssh://dev@10.20.30.44");
    clearRexHostsCache({ runRex });
  });

  it("resolveRexServerTarget falls back to ssh target when machine port mismatches synced endpoint", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 2222 });
    const { runRex } = makeHostRegistryFixture([
      { id: "host:id-1", label: "build-host", endpoints: ["ssh://dev@10.20.30.44"], managed_by: REX_HOST_MANAGED_BY },
    ]);
    assert.equal(await resolveRexServerTarget(machine, { runRex, refresh: true }), "ssh://dev@10.20.30.44:2222");
    clearRexHostsCache({ runRex });
  });

  it("removeRexHostEntry skips deleting an unowned user Rex host colliding on alias", async () => {
    const { stored, seenMethods, runRex } = makeHostRegistryFixture([
      { id: "host:user-owned-2", label: "build-host", endpoints: ["build-host.tail1234.ts.net"] },
    ]);
    const rmRes = await removeRexHostEntry("build-host", { runRex });
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.removed, false);
    assert.equal(seenMethods.includes("hosts.remove"), false);
    assert.equal(stored.length, 1);
    clearRexHostsCache({ runRex });
  });

  function makeInPlaceRenameFixture() {
    const oldMachine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const renamedMachine = makeMachine({ alias: "storage-box", user: "dev", host: "10.20.30.44", port: 22 });
    const registry = makeHostRegistryFixture([
      {
        id: "host:uuid-1",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
        custom_meta: "keep-me",
      },
    ]);
    return { oldMachine, renamedMachine, ...registry };
  }

  it("syncRexHostEntry routes rexRunBlock via renamed alias after in-place rename (#2006)", async () => {
    const { oldMachine, renamedMachine, seenTargets, runRex } = makeInPlaceRenameFixture();
    assert.equal(await resolveRexServerTarget(oldMachine, { runRex, refresh: true }), "build-host");
    const res = await syncRexHostEntry(renamedMachine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    seenTargets.length = 0;
    const renamedRun = await rexRunBlock(renamedMachine, ["echo", "renamed"], { label: "renamed-op" }, { runRex });
    const oldRun = await rexRunBlock(oldMachine, ["echo", "old"], { label: "old-op" }, { runRex });
    assert.equal(renamedRun.ok, true);
    assert.equal(oldRun.ok, true);
    assert.equal(seenTargets.includes("storage-box"), true);
    assert.equal(seenTargets.includes("ssh://dev@10.20.30.44"), true);
    assert.equal(seenTargets.includes("build-host"), false);
    clearRexHostsCache({ runRex });
  });

  it("syncRexHostEntry refuses to overwrite a user-owned Rex host at target label even when previousAlias is managed (#2006)", async () => {
    const machine = makeMachine({ alias: "storage-box", user: "dev", host: "10.20.30.44", port: 22 });
    const { stored, seenMethods, runRex } = makeHostRegistryFixture([
      {
        id: "host:managed-1",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
      {
        id: "host:user-1",
        label: "storage-box",
        endpoints: ["storage-box.tail1234.ts.net"],
        added_from: "rex-app",
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.error, /user-managed Rex host/i);
    }
    assert.equal(seenMethods.filter((m) => m === "hosts.put").length, 0);
    assert.equal(seenMethods.filter((m) => m === "hosts.remove").length, 0);
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], {
      id: "host:managed-1",
      label: "build-host",
      endpoints: ["ssh://dev@10.20.30.44"],
      managed_by: REX_HOST_MANAGED_BY,
    });
    assert.deepEqual(stored[1], {
      id: "host:user-1",
      label: "storage-box",
      endpoints: ["storage-box.tail1234.ts.net"],
      added_from: "rex-app",
    });
    clearRexHostsCache({ runRex });
  });

  it("syncRexHostEntry refuses to hijack a user-owned Rex host at previousAlias (#2006)", async () => {
    const machine = makeMachine({ alias: "storage-box", user: "dev", host: "10.20.30.44", port: 22 });
    const { stored, runRex } = makeHostRegistryFixture([
      {
        id: "host:user-prev",
        label: "build-host",
        endpoints: ["build-host.tail1234.ts.net"],
        added_from: "rex-app",
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, true);
      assert.equal(res.renamedInPlace, false);
      assert.notEqual(res.host.id, "host:user-prev");
      assert.equal(res.host.label, "storage-box");
    }
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], {
      id: "host:user-prev",
      label: "build-host",
      endpoints: ["build-host.tail1234.ts.net"],
      added_from: "rex-app",
    });
    clearRexHostsCache({ runRex });
  });
});

describe("Remote Podman peer directory teardown cleanup (#2004)", () => {
  const baseLaunchOpts = {
    containerName: "pi-peer-demo-w1-deadbeef",
    podmanImage: "localhost/pi-peer:abc123456789", // pragma: allowlist secret
    cpus: 2,
    memory: "2g",
    pidsLimit: 256,
    envFile: "/home/worker/.pi/remote-peers/w1@demo/peer.env",
    workspaceDir: "/home/worker/.pi/remote-peers/w1@demo/workspace",
    agentDir: "/home/worker/.pi/remote-peers/w1@demo/agent",
    hostQodoDir: "/home/worker/.pi/remote-peers/w1@demo/host-qodo",
    peerBaseDir: "/home/worker/.pi/remote-peers/w1@demo",
    instanceId: "inst-2004-aaa",
    probeUrl: "http://10.0.0.42:45123/api/health",
  };

  it("buildSafeRemotePeerSlug preserves lossless slugs including interior consecutive dots", () => {
    assert.equal(buildSafeRemotePeerSlug("worker-1", "demo"), "worker-1@demo");
    assert.equal(buildSafeRemotePeerSlug("agent..blue", "demo"), "agent..blue@demo");
  });

  it("buildSafeRemotePeerSlug disambiguates colliding sanitized project identities with a deterministic hash", () => {
    const plain = buildSafeRemotePeerSlug("w1", "a_b");
    const qmark = buildSafeRemotePeerSlug("w1", "a?b");
    const bang = buildSafeRemotePeerSlug("w1", "a!b");
    assert.equal(plain, "w1@a_b");
    assert.ok(qmark && qmark.includes("@@"));
    assert.ok(bang && bang.includes("@@"));
    assert.notEqual(qmark, plain);
    assert.notEqual(qmark, bang);
    assert.equal(buildSafeRemotePeerSlug("w1", "a?b"), qmark);
  });

  it("buildSafeRemotePeerSlug rejects traversal components or path separators", () => {
    assert.equal(buildSafeRemotePeerSlug("..", "demo"), null);
    assert.equal(buildSafeRemotePeerSlug(".", "demo"), null);
    assert.equal(buildSafeRemotePeerSlug("worker", ".."), null);
    assert.equal(buildSafeRemotePeerSlug("a/b", "demo"), null);
    assert.equal(buildSafeRemotePeerSlug("worker", "a\\b"), null);
    assert.equal(buildSafeRemotePeerSlug("", "demo"), null);
  });

  it("validateRemotePeerBaseDir accepts valid direct children under .pi/remote-peers", () => {
    assert.equal(
      validateRemotePeerBaseDir("/home/worker/.pi/remote-peers/worker-1@demo"),
      "/home/worker/.pi/remote-peers/worker-1@demo",
    );
    assert.equal(
      validateRemotePeerBaseDir("/home/worker/.pi/remote-peers/agent..blue@demo"),
      "/home/worker/.pi/remote-peers/agent..blue@demo",
    );
    const hashed = buildSafeRemotePeerSlug("w1", "a?b")!;
    assert.equal(
      validateRemotePeerBaseDir(`/home/worker/.pi/remote-peers/${hashed}`),
      `/home/worker/.pi/remote-peers/${hashed}`,
    );
  });

  it("validateRemotePeerBaseDir rejects traversal, nested, or outside paths", () => {
    assert.equal(validateRemotePeerBaseDir("/home/worker/.pi/remote-peers/.."), null);
    assert.equal(validateRemotePeerBaseDir("/home/worker/.pi/remote-peers/."), null);
    assert.equal(validateRemotePeerBaseDir("/home/worker/.pi/remote-peers/a/b"), null);
    assert.equal(validateRemotePeerBaseDir("/home/worker/.pi/remote-peers"), null);
    assert.equal(validateRemotePeerBaseDir("/.pi/remote-peers/worker@demo"), null);
    assert.equal(validateRemotePeerBaseDir("/tmp/worker@demo"), null);
  });

  it("buildRemotePodmanLaunchScript gates peer dir cleanup on container absence and owner marker when hubLeaseMs is 0", () => {
    const script = buildRemotePodmanLaunchScript({ ...baseLaunchOpts, hubLeaseMs: 0 });
    const expectedRm =
      "rm -rf -- '/home/worker/.pi/remote-peers/w1@demo' 2>/dev/null || podman unshare rm -rf -- '/home/worker/.pi/remote-peers/w1@demo' >/dev/null 2>&1 || true";
    const helperLine = script.split("\n").find((line) => line.startsWith("cleanup_remote_peer_dir()"));
    assert.ok(helperLine, "expected cleanup_remote_peer_dir helper");
    assert.ok(helperLine.includes(`if podman container exists 'pi-peer-demo-w1-deadbeef' >/dev/null 2>&1; then return 0; fi`));
    assert.ok(helperLine.includes(`'/home/worker/.pi/remote-peers/w1@demo/.peer-owner'`));
    assert.ok(helperLine.includes(`'inst-2004-aaa'`));
    assert.ok(helperLine.includes(expectedRm));

    const trapLine = script.split("\n").find((line) => line.startsWith("cleanup_rex_podman()"));
    assert.ok(trapLine && trapLine.includes("podman rm -f -- 'pi-peer-demo-w1-deadbeef'"));
    assert.ok(trapLine.indexOf("podman rm -f -- 'pi-peer-demo-w1-deadbeef'") < trapLine.indexOf("cleanup_remote_peer_dir"));
    const exitTail = script.slice(script.indexOf('RC=$(podman wait "$CID"'));
    assert.ok(exitTail.includes("cleanup_remote_peer_dir"));
  });

  it("buildRemotePodmanLaunchScript refuses to emit peer directory deletion for invalid or outside peerBaseDir", () => {
    for (const badDir of ["/home/worker/.pi/remote-peers/..", "/home/worker/.pi/remote-peers/a/b", "/tmp/unrelated"]) {
      const script = buildRemotePodmanLaunchScript({
        ...baseLaunchOpts,
        hostQodoDir: null,
        peerBaseDir: badDir,
        hubLeaseMs: 0,
      });
      assert.equal(script.includes(`rm -rf -- '${badDir}'`), false, `must reject unsafe peerBaseDir ${badDir}`);
      assert.equal(script.includes("podman unshare rm -rf"), false);
    }
  });

  it("killRemoteSupervisedPeer gates peer directory cleanup on container removal with podman unshare fallback", async () => {
    const machine = makeMachine({ backend: "podman" });
    const execScripts: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        execScripts.push(payload.options?.command?.[2] ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-kill", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const container = buildPeerContainerName("proj", "worker-1");
    const stopped = await killRemoteSupervisedPeer(
      {
        name: "worker-1",
        project: "proj",
        signalPid: null,
        remote: true,
        machine: machine.alias,
        container,
        reason: "remote",
      },
      machine,
      { rexDeps: { runRex } },
    );
    assert.equal(stopped, true);
    const killScript = execScripts.find((s) => s.includes(`podman rm -f -- '${container}'`)) ?? "";
    assert.ok(killScript, "expected podman rm -f command");
    const expectedRm =
      'rm -rf -- "$HOME/.pi/remote-peers/worker-1@proj" 2>/dev/null || podman unshare rm -rf -- "$HOME/.pi/remote-peers/worker-1@proj" >/dev/null 2>&1 || true';
    assert.ok(killScript.includes(`if [ "$_rc" -eq 0 ] || ! podman container exists '${container}' >/dev/null 2>&1; then`));
    assert.ok(killScript.includes('[ -n "${HOME:-}" ] && [ "$HOME" != "/" ]'));
    assert.ok(killScript.includes(expectedRm));
    assert.ok(killScript.indexOf(`podman rm -f -- '${container}'`) < killScript.indexOf(expectedRm));
    assert.ok(killScript.endsWith("exit $_rc"));
  });

  it("killRemoteSupervisedPeer skips remote peer directory removal when slug contains path traversal", async () => {
    const machine = makeMachine({ backend: "podman" });
    const execScripts: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        execScripts.push(payload.options?.command?.[2] ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-kill-bad", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const container = buildPeerContainerName("proj", "worker-1");
    await killRemoteSupervisedPeer(
      {
        name: "..",
        project: "proj",
        signalPid: null,
        remote: true,
        machine: machine.alias,
        container,
        reason: "remote",
      },
      machine,
      { rexDeps: { runRex } },
    );
    const killScript = execScripts.find((s) => s.includes(`podman rm -f -- '${container}'`)) ?? "";
    assert.ok(killScript);
    assert.equal(killScript.includes("remote-peers"), false, "must never delete remote-peers path for unsafe slug");
  });

  it("startRexForwardShare targets 127.0.0.1 scoped proxy port even when localHubHost is a non-loopback IP", async () => {
    const machine = makeMachine({ backend: "podman" });
    let seenArgs: string[] = [];
    const handle = await startRexForwardShare(machine, 19192, {
      bindAddress: "*",
      localHubHost: "10.20.30.198",
      allowedBearerToken: "piws_scoped_tok",
      spawnForward: (_bin, args) => {
        seenArgs = [...args];
        const child = new EventEmitter() as any;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => {
          child.stdout.emit("data", "http://192.168.122.65:45200\n");
        });
        return child;
      },
    }, { runRex: listSessions });
    try {
      const targetUrl = seenArgs[seenArgs.length - 1] ?? "";
      assert.match(targetUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.notEqual(targetUrl, "http://127.0.0.1:19192");
    } finally {
      handle.close();
    }
  });
});
