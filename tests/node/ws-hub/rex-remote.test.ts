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
  normalizeRemoteMachineEntry,
  redactRemoteMachine,
  type RemoteMachineRecord,
  type RemoteMachineTeardownTarget,
} from "../../../extensions/shared/remote-machines.ts";
import {
  REX_HOST_MANAGED_BY,
  REX_INSTALL_DOCS_URL,
  REX_PEERS_SESSION_LABEL,
  REX_TERMINAL_SHELL_FLAVOR,
  assertNoRexSecretEnvFlags,
  buildRexAttachPlan,
  buildRexMachineConnectCommand,
  buildRexNewBlockPayload,
  clearRexHostsCache,
  clearRexPeersSessionCache,
  collectPiConfigRuntimeFilesAsync,
  computePiConfigContentHashAsync,
  createRexIdentityFileEnv,
  createScopedRexHubProxy,
  ensureRexPeersSession,
  executeRexAttach,
  extractRexBlockId,
  formatRexFailureMessage,
  formatRexSshTarget,
  listRexHosts,
  probeLocalRex,
  probeRemoteMachineViaRex,
  probeRemoteRex,
  probeRexBothEnds,
  syncRemoteRexViaRex,
  provisionRemoteHubConfigViaRex,
  removeRexHostEntry,
  resolveRexServerTarget,
  rexBlockProcessStatus,
  rexCaptureBlock,
  rexCloseBlock,
  rexCopyToRemote,
  rexExecScript,
  rexRunBlock,
  startRexForwardShare,
  syncRemotePiConfigViaRex,
  syncRemotePodmanImageViaRex,
  syncRexHostEntry,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  REMOTE_COMMIT_MISSING_EXIT_CODE,
  buildRemoteGitCloneScript,
  buildRemotePodmanLaunchScript,
  buildSafeRemotePeerSlug,
  inspectRemotePeerViaRex,
  killRemoteSupervisedPeer,
  planPeerKills,
  resolveRemoteAttachCommand,
  sanitizeBundledPiConfigSettings,
  spawnRemoteSupervisedPeer,
  supervisedPeerKeys,
  validateRemotePeerBaseDir,
  type KillPlanEntry,
} from "../../../extensions/coms/coms-peers.ts";
import type { RegistryRow } from "../../../extensions/coms/coms-registry-core.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import { inspectRexPeersForMachine, runRemotePeerKill } from "../../../extensions/coms/coms-wrapper.ts";
import { formatComsMachinesPlainText } from "../../../extensions/coms/coms-machines-ui.ts";
import { createSessionsHandler } from "../../../scripts/ws-hub/sessions-handler.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import { collectMachines } from "../../../scripts/pidash-api.ts";
import { createRexPeerLogsRefresher, type RexPeerLogsCacheEntry } from "../../../scripts/pidash-server.ts";
import { checkArchitecture } from "../../../scripts/check-architecture.mjs";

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
  it("normalizes remote machine record without transport field", () => {
    const res = normalizeRemoteMachineEntry(makeMachine());
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.backend, "podman");
      assert.equal("transport" in res.value, false);
    }
  });

  it("omits tokenHash in redactRemoteMachine", () => {
    const red = redactRemoteMachine(makeMachine({ identityFile: "/secret/id" }), { remoteCaller: true });
    assert.equal("tokenHash" in red, false);
    assert.equal(red.identityFile, undefined);
  });
});

describe("both-ends Rex detection", () => {
  it("reports ok when local CLI is present alongside reachable remote rex server", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31, instance_id: "srv-1" }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.localOk, true);
    assert.equal(res.remoteOk, true);
    assert.equal(res.missing, "none");
    assert.equal(res.apiRev, 31);
    assert.deepEqual(calls, [["version"], ["-S", "ssh://dev@10.0.0.42", "whoami", "--json"]]);
  });

  it("probeLocalRex invokes version subcommand and parses multi-line rex 1.0.1 output", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      return {
        exitCode: 0,
        stdout: [
          "rex 1.0.1",
          "commit: fd6318a2a8b1aeb29f554dc25d55aaaa8febbdb0", // pragma: allowlist secret
          "built: 2026-12-03T16:21:45Z",
          "api: revision 31 (supports 0 to 31)",
          "",
        ].join("\n"),
        stderr: "",
      };
    };
    const res = await probeLocalRex({ runRex });
    assert.deepEqual(calls, [["version"]]);
    assert.equal(res.ok, true);
    assert.equal(res.version, "rex 1.0.1");
    assert.equal(res.command, "rex version");
    assert.equal(res.notFound, false);
  });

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

  it("reports local missing with both-ends install instructions when local rex binary is ENOENT", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({ exitCode: 127, stdout: "", stderr: "spawn rex ENOENT", notFound: true });
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.localOk, false);
    assert.equal(res.missing, "local");
    assert.match(res.error ?? "", /LOCAL hub/);
    assert.match(res.error ?? "", new RegExp(REX_INSTALL_DOCS_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(res.error ?? "", /rex server install ssh:\/\/dev@10\.0\.0\.42/);
  });

  it("reports local missing without probing remote whoami when local rex is an unrelated binary", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: "(R)?ex 1.14.3\n", stderr: "" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.localOk, false);
    assert.equal(res.missing, "local");
    assert.deepEqual(calls, [["version"]]);
    assert.match(res.error ?? "", /Unrecognized 'rex' binary/);
  });

  it("reports remote missing when local rex succeeds while remote whoami fails", async () => {
    const machine = makeMachine({ port: 2222 });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "rex: remote command not found" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.localOk, true);
    assert.equal(res.remoteOk, false);
    assert.equal(res.missing, "remote");
    assert.match(res.error ?? "", /REMOTE machine/);
    assert.match(res.error ?? "", /exit 1/);
    assert.match(res.error ?? "", /remote command not found/);
    assert.match(res.error ?? "", /rex server install ssh:\/\/dev@10\.0\.0\.42:2222/);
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

  it("reports both missing when neither local CLI nor remote server is available", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({ exitCode: 127, stdout: "", stderr: "spawn rex ENOENT", notFound: true });
    const res = await probeRexBothEnds(machine, {
      runRex,
      checkRemoteWhenLocalMissing: async () => false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.localOk, false);
    assert.equal(res.remoteOk, false);
    assert.equal(res.missing, "both");
    assert.match(res.error ?? "", /BOTH ends/);
  });
});

describe("Rex-only enforcement", () => {
  it("fails loud in probeRemoteMachineViaRex when rex is missing", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({ exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true });
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.rexOk, false);
    assert.match(res.errors[0] ?? "", /rex server.*required on BOTH ends/);
    assert.match(res.errors[0] ?? "", /rex version/);
  });

  it("resolves content-hashed podman image tag in machines.probe via Rex without falling back to latest", async () => {
    const machine = makeMachine({ backend: "podman" });
    const seenArgs: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs.push([...args]);
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-probe-1", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              content: 'REX_OK=1\nPODMAN_VER=podman 5.4.0\nPODMAN_IMAGE_OK=1\nHUB_RC=0\nHUB_BODY={"ok":true}',
            }),
            stderr: "",
          };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [machine],
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      rexDeps: { runRex },
      resolveTargetPeerImage: async () => ({
        baseImage: "fedora:45",
        piVersion: "1.8.0",
        hash: "cafe12345678", // pragma: allowlist secret
        tag: "localhost/pi-peer:cafe12345678",
        containerfilePath: "",
        installPyPath: "",
        installSourcesPath: "",
      }),
    });
    const out = (await handler.onRpc!(
      {
        callerRole: "client",
        remoteCaller: false,
        isLoopback: true,
        token: null,
        remoteMachine: null,
        broadcastEvent: () => {},
        callPeerRpc: (async () => ({})) as any,
        forwardToPeer: (async () => ({})) as any,
      },
      { type: "rpc.request", msgId: "2", domain: "machines", method: "probe", params: { alias: "gpu-box" } },
    )) as any;
    assert.equal(out.ok, true);
    assert.equal(out.targetImage, "localhost/pi-peer:cafe12345678");
    const joined = seenArgs.map((a) => a.join(" ")).join("\n");
    assert.equal(joined.includes("localhost/pi-peer:cafe12345678"), true);
    assert.equal(joined.includes("localhost/pi-peer:latest"), false);
  });

  it("rejects missing podmanImage in probeRemoteMachineViaRex without falling back to latest", async () => {
    const machine = makeMachine({ backend: "podman" });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      throw new Error("Should not execute remote probe without content-hashed podmanImage");
    };
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", { runRex });
    assert.equal(res.ok, false);
    assert.match(res.errors[0] ?? "", /localhost\/pi-peer:<hash>/);
  });

  it("fails loud in spawnRemoteSupervisedPeer when rex server refuses connection", async () => {
    const { repoDir, agentDir } = setupIsolatedSettings("pi-rex-no-fallback-spawn-");
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 2,
      stdout: "",
      stderr: "rex server refused connection",
    });
    const res = await spawnRemoteSupervisedPeer({
      cname: "worker-1",
      project: "proj",
      cwd: repoDir,
      machineAlias: machine.alias,
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir,
      remoteMachinesEnabled: true,
      deps: {
        resolveTargetPeerImage: async () => ({
          baseImage: "fedora:45",
          piVersion: "1.8.0",
          hash: "abc123def456", // pragma: allowlist secret
          tag: "localhost/pi-peer:abc123def456",
          containerfilePath: "",
          installPyPath: "",
          installSourcesPath: "",
        }),
        rexDeps: { runRex },
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /rex server.*required on BOTH ends/);
    assert.match(res.message, /rex server refused connection/);
  });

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

  it("forbids raw ssh subprocess spawns in remote-machine modules via checkArchitecture", () => {
    const fakeRoot = makeTempDir("pi-arch-no-ssh-");
    const targetFile = path.join(fakeRoot, "extensions", "shared", "remote-machines.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(
      targetFile,
      'import { spawn } from "node:child_process";\nspawn("ssh", ["-F", "/dev/null", "user@host"]);\n',
    );
    const res = checkArchitecture(fakeRoot);
    assert.equal(res.ok, false);
    assert.equal(res.violations.some((v: any) => v.rule === "remote-machines-no-ssh-spawn"), true);
  });
});

describe("Rex transport operations", () => {
  it("refuses any --env flag to prevent secret persistence", () => {
    assert.throws(() => assertNoRexSecretEnvFlags(["-S", "ssh://dev@h", "run", "--env", "PI_WS_TOKEN=secret", "--", "id"]));
    assert.throws(() => buildRexNewBlockPayload("session:1", ["id"], { extraFlags: ["--env=PI_WS_TOKEN=secret"] }));
  });

  it("launches persistent detached block via session.new_block in 0-window pi-peers (zero rex run tabs)", async () => {
    const machine = makeMachine();
    const seenCalls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenCalls.push([...args]);
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers-1", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-101", revision: 0 }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await rexRunBlock(machine, ["echo", "hi"], { label: "peer-a", idempotencyKey: "idem-1" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.blockId, "blk-101");
      assert.equal(res.sessionId, "session:pi-peers-1");
      assert.equal(res.windowId, null);
    }
    assert.equal(seenCalls.some((c) => c.includes("run")), false);
    const newBlockCall = seenCalls.find((c) => c.includes("session.new_block"))!;
    assert.deepEqual(newBlockCall.slice(0, 5), ["-S", "ssh://dev@10.0.0.42", "api", "call", "session.new_block"]);
    const payload = JSON.parse(newBlockCall[5]!);
    assert.deepEqual(payload, {
      session_id: "session:pi-peers-1",
      flavor: REX_TERMINAL_SHELL_FLAVOR,
      label: "peer-a",
      idempotency_key: "idem-1",
      options: {
        command: ["echo", "hi"],
        exit: { on_completion: false },
      },
    });
  });

  it("extractRexBlockId extracts first entry from rex 1.0.1 block_ids array", () => {
    const blockId = extractRexBlockId({
      block_ids: ["block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc"],
      window_id: "window:01a29645-8d92-748c-a4e6-1b4a19f5314a",
    });
    assert.equal(blockId, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc");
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

  it("captures trimmed scrollback tail via rex capture", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({ exitCode: 0, stdout: "line1\nline2\nline3\n", stderr: "" });
    const res = await rexCaptureBlock(machine, "blk-101", { tailLines: 2 }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.lines, ["line2", "line3"]);
      assert.equal(res.text, "line2\nline3");
    }
  });

  it("parses last_exit from rex block call process", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ running: false, last_exit: 75, pid: 4321 }),
      stderr: "",
    });
    const res = await rexBlockProcessStatus(machine, "blk-101", { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.running, false);
      assert.equal(res.lastExit, 75);
      assert.equal(res.pid, 4321);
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

  it("rexBlockProcessStatus parses cleanly exited rex 1.0.1 process with exit_code 0", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        last_exit: { exit_code: 0 },
        home: "/home/dev",
      }),
      stderr: "",
    });
    const res = await rexBlockProcessStatus(machine, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc", { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.running, false);
      assert.equal(res.lastExit, 0);
      assert.equal(res.pid, null);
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

  it("copies files via rex cp with colon-prefixed remote path", async () => {
    const machine = makeMachine();
    let seenArgs: string[] = [];
    let seenSignal: AbortSignal | undefined;
    const runRex: RexRunner = async (_bin, args, opts) => {
      seenArgs = [...args];
      seenSignal = opts?.signal;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const { signal } = new AbortController();
    const res = await rexCopyToRemote(machine, ["/tmp/a", "/tmp/b"], "/home/dev/ws", { recursive: true }, { runRex, signal });
    assert.equal(res.ok, true);
    assert.equal(seenSignal, signal, "a cancelled spawn ends the copy");
    assert.deepEqual(seenArgs, ["-S", "ssh://dev@10.0.0.42", "cp", "-r", "/tmp/a", "/tmp/b", ":/home/dev/ws"]);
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

  it("opens parallel forwards on one session and looks it up again later", async () => {
    let sessionId: string | null = null;
    let created = 0;
    const runRex: RexRunner = async (_bin, args) => {
      await new Promise((r) => setTimeout(r, 5));
      if (args.includes("session.create")) sessionId = `session:${++created}`;
      const stdout = args.includes("session.create")
        ? { session_id: sessionId }
        : { sessions: sessionId ? [{ session_id: sessionId, label: "pi-peers" }] : [] };
      return { exitCode: 0, stdout: JSON.stringify(stdout), stderr: "" };
    };
    const used: string[] = [];
    const start = () =>
      startRexForwardShare(makeMachine({ backend: "podman" }), 19192, {
        spawnForward: (_bin, args) => {
          used.push(args[args.indexOf("--session") + 1]);
          throw new Error("stop here");
        },
      }, { runRex }).catch(() => {});
    await Promise.all([start(), start()]);
    assert.deepEqual(used, ["session:1", "session:1"]);

    sessionId = null; // closed on the remote machine; the cached id is stale
    await start();
    assert.equal(used[2], "session:2");
  });

  it("starts rex forward share producing direct plus container host-gateway URLs", async () => {
    const machine = makeMachine({ backend: "podman" });
    let killed = false;
    let seenArgs: string[] = [];
    const handle = await startRexForwardShare(machine, 19192, {
      spawnForward: (_bin, args) => {
        seenArgs = [...args];
        const child = new EventEmitter() as any;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          killed = true;
        };
        queueMicrotask(() => {
          child.stdout.emit("data", "http://10.0.0.42:45123\n");
        });
        return child;
      },
    }, { runRex: listSessions });
    assert.deepEqual(seenArgs, [
      "-S", "ssh://dev@10.0.0.42", "forward", "share", "--session", "session:peers", "--bind", "*", "http://127.0.0.1:19192",
    ]);
    assert.equal(handle.wsPeerUrl, "ws://10.0.0.42:45123/ws/peer");
    assert.equal(handle.containerWsPeerUrl, "ws://host.containers.internal:45123/ws/peer");
    assert.equal(handle.containerProbeUrl, "http://host.containers.internal:45123/api/health");
    handle.close();
    assert.equal(killed, true);
  });

  it("builds pure Rex split attach plan without raw ssh when REX_BLOCK is present", async () => {
    const machine = makeMachine({ backend: "podman" });
    const plan = buildRexAttachPlan(machine, {
      containerName: "pi-peer-proj-w1",
      env: { REX_BLOCK: "blk-parent" },
    });
    assert.equal(plan.mode, "rex_split");
    assert.equal(plan.inRex, true);
    assert.equal(plan.args[0], "split");
    assert.equal(plan.args[2], "blk-parent");
    assert.equal(plan.args[4], "rex");
    assert.equal(plan.command.includes("ssh -F"), false);
    assert.equal(plan.command.includes("ssh -t"), false);
    let executedArgs: string[] = [];
    const execRes = await executeRexAttach(plan, {
      runRex: async (_bin, args) => {
        executedArgs = [...args];
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(execRes.ok, true);
    assert.deepEqual(executedArgs, plan.args);
  });

  it("builds pure rex -S attach command with zero ssh fallback when REX_BLOCK is absent", async () => {
    const machine = makeMachine({ backend: "podman", identityFile: "/secret/id_ed25519" });
    const plan = buildRexAttachPlan(machine, {
      containerName: "pi-peer-proj-w1",
      remoteCaller: true,
      env: {},
    });
    assert.equal(plan.mode, "rex_remote");
    assert.equal(plan.inRex, false);
    assert.equal(plan.command.startsWith("rex -S ssh://dev@10.0.0.42 run --focus=true"), true);
    assert.equal(plan.command.includes("ssh -F"), false);
    assert.equal(plan.command.includes("ssh -t"), false);
    assert.equal(plan.command.includes("/secret/id_ed25519"), false);
    assert.match(plan.command, /podman exec -it pi-peer-proj-w1 bash/);
    const execRes = await executeRexAttach(plan);
    assert.equal(execRes.ok, false);
    if (!execRes.ok) {
      assert.match(execRes.error, /rex -S ssh:\/\/dev@10\.0\.0\.42/);
    }
  });

  it("returns pure rex attach command from resolveRemoteAttachCommand", () => {
    const machine = makeMachine({ backend: "podman" });
    const cmd = resolveRemoteAttachCommand(
      { remote: true, machine: machine.alias, container: "pi-peer-proj-w1", cwd: "/ws" },
      [machine],
    );
    assert.ok(cmd);
    assert.equal(cmd.includes("ssh -F"), false);
    assert.equal(cmd.includes("ssh -t"), false);
    assert.match(cmd, /^rex /);
  });

  it("uses content-hashed podman image via resolveTargetPeerImageAsync without rex --env secrets", async () => {
    const { repoDir, agentDir } = setupIsolatedSettings("pi-rex-podman-hash-");
    const machine = makeMachine({ backend: "podman" });
    const seenRexArgs: string[][] = [];
    const blockScripts = new Map<string, string>();
    let blockSeq = 0;
    const runRex: RexRunner = async (_bin, args) => {
      seenRexArgs.push([...args]);
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] }; idempotency_key?: string };
        const script = payload.options?.command?.[2] ?? "";
        const bid = script.includes("podman run") ? "blk-peer-42" : `blk-op-${++blockSeq}`;
        blockScripts.set(bid, script);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: bid, revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") {
          return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        }
        if (payload.method === "format") {
          const script = blockScripts.get(payload.block_id ?? "") ?? "";
          if (script.includes("PODMAN_VER")) {
            return { exitCode: 0, stdout: JSON.stringify({ content: 'REX_OK=1\nPODMAN_VER=podman 5.4.0\nPODMAN_IMAGE_OK=1\nHUB_RC=0\nHUB_BODY={"ok":true}' }), stderr: "" };
          }
          if (script.includes("REMOTE_HOME")) {
            return { exitCode: 0, stdout: JSON.stringify({ content: "REMOTE_HOME=/home/dev" }), stderr: "" };
          }
          return { exitCode: 0, stdout: JSON.stringify({ content: "" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await spawnRemoteSupervisedPeer({
      cname: "rex-pod",
      project: "demo",
      cwd: repoDir,
      machineAlias: machine.alias,
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir,
      remoteMachinesEnabled: true,
      deps: {
        resolveTargetPeerImage: async () => ({
          baseImage: "fedora:45",
          piVersion: "1.8.0",
          hash: "deadbeef1234", // pragma: allowlist secret
          tag: "localhost/pi-peer:deadbeef1234",
          containerfilePath: "",
          installPyPath: "",
          installSourcesPath: "",
        }),
        resolveGitSpec: () => ({
          ok: true,
          spec: { httpsUrl: "https://github.com/myk-org/pi-config.git", branch: "dev", headSha: "abcdef123456" }, // pragma: allowlist secret
        }),
        resolveGithubToken: () => "ghp_super_secret_token",
        syncPiConfig: async (_m, remoteHome) => ({
          ok: true,
          remoteDir: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef`,
          entrypointPath: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh`,
          hash: "0123456789abcdef",
          cached: true,
          fileCount: 42,
        }),
        mintToken: async () => ({ tokenId: "tok-1", token: "pirm_secret_ws_token" }),
        packHost: async () => [],
        upsertSupervision: async () => true,
        rexDeps: { runRex, env: {} },
      },
    });
    assert.equal(res.ok, true, res.message);
    if (res.ok) {
      assert.equal(res.rexBlockId, "blk-peer-42");
    }
    // Zero `rex run` calls (all detached via session.new_block)
    assert.equal(seenRexArgs.some((argv) => argv.includes("run")), false);
    const peerLaunchCall = seenRexArgs.find(
      (argv) => argv.includes("session.new_block") && (argv[argv.length - 1] ?? "").includes("podman run"),
    );
    assert.ok(peerLaunchCall);
    const peerLaunchPayload = JSON.parse(peerLaunchCall![peerLaunchCall!.length - 1]!);
    assert.match(peerLaunchPayload.idempotency_key ?? "", /^pi-peer:/);
    assert.equal("env" in (peerLaunchPayload.options ?? {}), false);
    for (const argv of seenRexArgs) {
      const dd = argv.indexOf("--");
      const rexFlags = dd >= 0 ? argv.slice(0, dd) : argv;
      assert.equal(rexFlags.some((f) => f === "--env" || f.startsWith("--env=") || f === "-e"), false);
    }
    const allJoined = seenRexArgs.map((a) => a.join(" ")).join("\n");
    assert.equal(allJoined.includes("pirm_secret_ws_token"), false);
    assert.equal(allJoined.includes("ghp_super_secret_token"), false);
    assert.equal(allJoined.includes("localhost/pi-peer:deadbeef1234"), true);
    assert.equal(allJoined.includes("localhost/pi-peer:latest"), false);
  });

  it("builds missing Podman image natively on remote via syncRemotePodmanImageViaRex", async () => {
    const fakePkg = makeTempDir("pi-rex-sync-pkg-");
    fs.writeFileSync(path.join(fakePkg, "Containerfile.peer"), "FROM fedora:45\n");
    fs.mkdirSync(path.join(fakePkg, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(fakePkg, "scripts", "install.py"), "#!/usr/bin/env python3\n");
    fs.writeFileSync(path.join(fakePkg, "scripts", "install_sources.py"), "");
    const machine = makeMachine({ backend: "podman" });
    const seenArgs: string[][] = [];
    const blockScripts = new Map<string, string>();
    let seq = 0;
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs.push([...args]);
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const bid = `blk-bld-${++seq}`;
        blockScripts.set(bid, payload.options?.command?.[2] ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ block_id: bid, revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          const script = blockScripts.get(payload.block_id ?? "") ?? "";
          if (script.includes("IMAGE_EXISTS")) return { exitCode: 0, stdout: JSON.stringify({ content: "IMAGE_EXISTS=0" }), stderr: "" };
          if (script.includes("podman build")) return { exitCode: 0, stdout: JSON.stringify({ content: "BUILD_OK=1" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await syncRemotePodmanImageViaRex(machine, {
      runRex,
      packageRoot: fakePkg,
      resolveTargetImage: async () => ({
        baseImage: "fedora:45",
        piVersion: "1.8.0",
        hash: "f00dbabe1234", // pragma: allowlist secret
        tag: "localhost/pi-peer:f00dbabe1234",
        containerfilePath: path.join(fakePkg, "Containerfile.peer"),
        installPyPath: path.join(fakePkg, "scripts", "install.py"),
        installSourcesPath: path.join(fakePkg, "scripts", "install_sources.py"),
      }),
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.method, "remote_build");
      assert.equal(res.targetImage, "localhost/pi-peer:f00dbabe1234");
    }
    const allJoined = seenArgs.map((a) => a.join(" ")).join("\n");
    assert.equal(allJoined.includes("cp -r"), true);
    assert.equal(allJoined.includes("podman build"), true);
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
  it("exposes Rex fields and inRex to loopback callers", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-api-local-");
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
      { remoteCaller: false },
    );
    assert.equal(snap.enabled, true);
    assert.equal(snap.inRex, true);
    assert.equal(snap.machines[0]?.rexTarget, formatRexSshTarget(m));
    assert.equal(snap.machines[0]?.rexCommand, buildRexMachineConnectCommand(m));
    assert.equal(snap.machines[0]?.identityFile, "/home/dev/.ssh/id_ed25519");
  });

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

  it("exposes rexStatus, scrollbackTail, exitStatus to loopback callers", () => {
    const { repoDir, deps } = setupRexApiSnapshotFixture("pi-rex-api-local-");
    const localSnap = collectMachines(deps, repoDir, { remoteCaller: false });
    assert.equal(localSnap.localRex?.ok, true);
    assert.equal(localSnap.machines[0]?.rexStatus?.ok, true);
    assert.equal(localSnap.machines[0]?.livePeers[0]?.scrollbackTail, "peer ready\n");
    assert.equal(localSnap.machines[0]?.livePeers[0]?.exitStatus?.running, true);
  });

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

describe("inspectRexPeersForMachine", () => {
  it("inspects up to 6 active peers via hub machines.peer_logs RPC", async () => {
    const m = makeMachine({ alias: "gpu-box" });
    const rpcCalls: Array<{ domain: string; action: string; params: Record<string, unknown> }> = [];
    const records = [
      { cname: "stopped", project: "p", remote: true, machine: "gpu-box", rexBlockId: "blk-stop", stoppedAt: "2026-01-01T00:00:00Z" },
      { cname: "other-host", project: "p", remote: true, machine: "other", rexBlockId: "blk-other" },
      { cname: "no-block", project: "p", remote: true, machine: "gpu-box", rexBlockId: "   " },
      ...Array.from({ length: 8 }, (_, idx) => ({
        cname: `peer-${idx + 1}`,
        project: idx === 0 ? "" : "demo",
        remote: true,
        machine: "gpu-box",
        rexBlockId: `blk-${idx + 1}`,
      })),
    ];

    const inspected = await inspectRexPeersForMachine({
      alias: "gpu-box",
      records,
      findMachine: () => m,
      hubRpc: async <T>(domain: string, action: string, params: Record<string, unknown>) => {
        rpcCalls.push({ domain, action, params });
        return {
          ok: true,
          capture: { ok: true, text: `out:${String(params.blockId)}` },
          process: { ok: true, running: true, lastExit: 0 },
        } as T;
      },
      inspectDirect: async () => {
        throw new Error("should not fall back when hub RPC succeeds");
      },
    });

    assert.equal(inspected.length, 6);
    assert.equal(rpcCalls.length, 6);
    assert.equal(rpcCalls[0]?.domain, "machines");
    assert.equal(rpcCalls[0]?.action, "peer_logs");
    assert.equal(inspected[0]?.name, "peer-1");
    assert.equal(inspected[0]?.project, "default");
    assert.equal(inspected[0]?.running, true);
    assert.equal(inspected[0]?.lastExit, 0);
    assert.equal(inspected[0]?.scrollbackTail, "out:blk-1");
    assert.equal(inspected[0]?.error, null);
  });

  it("falls back to direct Rex inspection with warning when hub RPC fails", async () => {
    const m = makeMachine({ alias: "gpu-box" });
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const directCalls: string[] = [];

    const inspected = await inspectRexPeersForMachine({
      alias: "gpu-box",
      records: [{ cname: "w1", project: "demo", remote: true, machine: "gpu-box", rexBlockId: "blk-fallback" }],
      findMachine: (alias) => (alias === "gpu-box" ? m : undefined),
      hubRpc: async () => {
        throw new Error("hub disconnected");
      },
      inspectDirect: async (_machine, blockId) => {
        directCalls.push(blockId);
        return {
          capture: { ok: true, text: "direct-tail\n", lines: ["direct-tail"], command: "rex capture" },
          process: { ok: true, running: false, lastExit: 137, pid: null, raw: {}, command: "rex block call process" },
        };
      },
      logger: {
        warn: (event, data) => {
          warnings.push({ event, data });
        },
      },
    });

    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.event, "coms_rex_peer_inspect_hub_rpc_failed");
    assert.deepEqual(directCalls, ["blk-fallback"]);
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0]?.running, false);
    assert.equal(inspected[0]?.lastExit, 137);
    assert.equal(inspected[0]?.scrollbackTail, "direct-tail\n");
    assert.equal(inspected[0]?.error, null);
  });

  it("inspectRemotePeerViaRex runs capture and block call process strictly via Rex", async () => {
    const m = makeMachine({ alias: "gpu-box" });
    const calls: Array<{ bin: string; args: string[] }> = [];
    const runRex: RexRunner = async (bin, args) => {
      calls.push({ bin, args: [...args] });
      if (args.includes("capture")) {
        return { exitCode: 0, stdout: "line1\nline2\nline3\n", stderr: "" };
      }
      if (args.includes("block") && args.includes("process")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ last_exit: { exit_code: 42 }, home: "/home/dev" }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const res = await inspectRemotePeerViaRex(m, "blk-inspect-1", { tailLines: 2 }, { runRex });
    assert.equal(calls.length, 2);
    assert.equal(calls.every((c) => c.bin === "rex"), true);
    assert.deepEqual(
      calls.map((c) => c.args),
      [
        ["-S", "ssh://dev@10.0.0.42", "capture", "-b", "blk-inspect-1", "--trim"],
        ["-S", "ssh://dev@10.0.0.42", "block", "call", "-b", "blk-inspect-1", "process"],
      ],
    );
    assert.equal(res.capture.ok, true);
    if (res.capture.ok) {
      assert.equal(res.capture.text, "line2\nline3");
      assert.deepEqual(res.capture.lines, ["line2", "line3"]);
    }
    assert.equal(res.process.ok, true);
    if (res.process.ok) {
      assert.equal(res.process.running, false);
      assert.equal(res.process.lastExit, 42);
      assert.equal(res.process.pid, null);
    }
  });
});

describe("createRexPeerLogsRefresher", () => {
  type PeerLogsResult = {
    capture?: { ok?: boolean; text?: string };
    process?: { ok?: boolean; running?: boolean; lastExit?: number | null; pid?: number | null };
  } | null;

  it("populates cache for newly supervised active remote Rex peers", async () => {
    const cache: Record<string, RexPeerLogsCacheEntry> = {};
    const calls: Array<[string, string]> = [];
    const records = [
      { remote: false, machine: "gpu-box", rexBlockId: "blk-local" },
      { remote: true, machine: "gpu-box", rexBlockId: "blk-stopped", stoppedAt: "2026-01-01T00:00:00Z" },
      { remote: true, machine: "gpu-box", rexBlockId: null },
      { remote: true, machine: "gpu-box", rexBlockId: "blk-live-1" },
    ];
    const refresh = createRexPeerLogsRefresher({
      isConnected: () => true,
      getSupervisionRecords: () => records,
      cache,
      fetchPeerLogs: async (alias, blockId) => {
        calls.push([alias, blockId]);
        return {
          capture: { ok: true, text: "peer ready\n" },
          process: { ok: true, running: true, lastExit: null, pid: 4321 },
        };
      },
    });

    await refresh();
    assert.deepEqual(calls, [["gpu-box", "blk-live-1"]]);
    assert.deepEqual(Object.keys(cache), ["gpu-box::blk-live-1"]);
    assert.deepEqual(cache["gpu-box::blk-live-1"], {
      scrollbackTail: "peer ready\n",
      exitStatus: { running: true, lastExit: null, pid: 4321 },
    });
  });

  it("prunes stopped peers and does not re-insert a peer stopped mid-flight", async () => {
    const cache: Record<string, RexPeerLogsCacheEntry> = {
      "gpu-box::blk-stale": { scrollbackTail: "old", exitStatus: null },
    };
    const records: Array<{
      remote?: boolean;
      machine?: string | null;
      rexBlockId?: string | null;
      stoppedAt?: string | null;
    }> = [{ remote: true, machine: "gpu-box", rexBlockId: "blk-mid" }];
    let resolveFetch!: (val: PeerLogsResult) => void;
    const refresh = createRexPeerLogsRefresher({
      isConnected: () => true,
      getSupervisionRecords: () => records,
      cache,
      fetchPeerLogs: () =>
        new Promise<PeerLogsResult>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const inFlight = refresh();
    records[0] = { ...records[0], stoppedAt: "2026-01-01T00:00:01Z" };
    resolveFetch({
      capture: { ok: true, text: "late output" },
      process: { ok: true, running: false, lastExit: 0, pid: 100 },
    });
    await inFlight;

    assert.equal(cache["gpu-box::blk-mid"], undefined);
    assert.equal(cache["gpu-box::blk-stale"], undefined);
    assert.deepEqual(Object.keys(cache), []);
  });

  it("coalesces overlapping refresh triggers into a single follow-up pass", async () => {
    const cache: Record<string, RexPeerLogsCacheEntry> = {};
    const calls: Array<[string, string]> = [];
    const records: Array<{
      remote?: boolean;
      machine?: string | null;
      rexBlockId?: string | null;
      stoppedAt?: string | null;
    }> = [{ remote: true, machine: "gpu-box", rexBlockId: "blk-1" }];
    let resolveFirst!: (val: PeerLogsResult) => void;
    let firstCall = true;
    const refresh = createRexPeerLogsRefresher({
      isConnected: () => true,
      getSupervisionRecords: () => records,
      cache,
      fetchPeerLogs: (alias, blockId) => {
        calls.push([alias, blockId]);
        if (firstCall) {
          firstCall = false;
          return new Promise<PeerLogsResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          capture: { ok: true, text: `out:${blockId}` },
          process: { ok: true, running: true, lastExit: null, pid: null },
        });
      },
    });

    const firstPass = refresh();
    records.push({ remote: true, machine: "gpu-box", rexBlockId: "blk-2" });
    await Promise.all([refresh(), refresh()]);
    assert.deepEqual(calls, [["gpu-box", "blk-1"]]);

    resolveFirst({
      capture: { ok: true, text: "out:blk-1" },
      process: { ok: true, running: true, lastExit: null, pid: null },
    });
    await firstPass;

    assert.deepEqual(calls, [
      ["gpu-box", "blk-1"],
      ["gpu-box", "blk-1"],
      ["gpu-box", "blk-2"],
    ]);
    assert.equal(cache["gpu-box::blk-1"]?.scrollbackTail, "out:blk-1");
    assert.equal(cache["gpu-box::blk-2"]?.scrollbackTail, "out:blk-2");
  });
});

describe("Rex hardening helpers", () => {
  it("formats loud failure diagnostics in formatRexFailureMessage", () => {
    const msg = formatRexFailureMessage({
      action: "run",
      target: "ssh://dev@10.0.0.42",
      command: "rex -S ssh://dev@10.0.0.42 run -- id",
      exitCode: 127,
      stderr: "rex: not found",
      missing: "both",
    });
    assert.match(msg, /exit 127/);
    assert.match(msg, /rex: not found/);
    assert.match(msg, /BOTH ends/);
    assert.match(msg, /rex server install ssh:\/\/dev@10\.0\.0\.42/);
  });

  it("captures stdout via rexExecScript closing its ephemeral detached block", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-ephem-1", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "HELLO=world" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo HELLO=world", { label: "test" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.stdout, "HELLO=world");
      assert.equal(res.blockId, "blk-ephem-1");
    }
    assert.equal(calls.some((c) => c.includes("run")), false);
    assert.equal(calls.some((c) => c.includes("block.close")), true);
  });

  it("rexExecScript extracts block_id from pretty-printed multi-line JSON with trailing text", async () => {
    const machine = makeMachine();
    const prettyOutputWithTrailing = [
      "{",
      '  "block_id": "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc",',
      '  "revision": 0',
      "}",
      "warning: trailing diagnostic text",
      "",
    ].join("\n");
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: prettyOutputWithTrailing, stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "REX_OK=1" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo REX_OK=1", { label: "probe" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.blockId, "block:01a29645-8d7c-713e-846b-b0fc3e3e9dfc");
      assert.equal(res.stdout, "REX_OK=1");
    }
  });

  it("rexExecScript captures unwrapped output via block.method format", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "block:fmt-1", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "REX_OK=1" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo REX_OK=1", { label: "probe" }, { runRex });
    assert.equal(res.ok, true);
    const formatCall = calls.find((c) => c.includes("block.method") && (c[c.length - 1] ?? "").includes('"format"'));
    assert.ok(formatCall);
    assert.deepEqual(JSON.parse(formatCall![formatCall!.length - 1]!), {
      session_id: "session:pi-peers",
      block_id: "block:fmt-1",
      method: "format",
      args: { format: "text", trim: true, unwrap: true },
    });
  });

  it("rexExecScript closes the exact detached block ID via block.close", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "block:close-99", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "OK" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo OK", { label: "probe" }, { runRex });
    assert.equal(res.ok, true);
    const closeCall = calls.find((c) => c.includes("block.close"));
    assert.ok(closeCall);
    assert.deepEqual(JSON.parse(closeCall![closeCall!.length - 1]!), {
      session_id: "session:pi-peers",
      block_id: "block:close-99",
    });
  });

  it("fails loud in rexExecScript when session.new_block omits block_id", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo ok", {}, { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /Missing block_id/);
  });

  it("fails loud in rexExecScript when capture fails (after format + capture fallback)", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-cap-err", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 1, stdout: "", stderr: "format refused" };
      }
      if (args.includes("capture")) return { exitCode: 1, stdout: "", stderr: "capture refused" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo ok", {}, { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /capture refused/);
  });

  it("provisions remote hub config via provisionRemoteHubConfigViaRex when REMOTE_SETTINGS_PATH is confirmed", async () => {
    const machine = makeMachine();
    const seenArgs: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs.push([...args]);
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-sync-1", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "REMOTE_SETTINGS_PATH=/home/dev/.pi/pi-config-settings.json" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await provisionRemoteHubConfigViaRex(machine, "ws://10.0.0.1:19192", "pihub_tok_123", { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.remoteSettingsPath, "/home/dev/.pi/pi-config-settings.json");
    }
    const allJoined = seenArgs.map((a) => a.join(" ")).join("\n");
    assert.equal(allJoined.includes("pihub_tok_123"), false);
  });

  it("fails loud in provisionRemoteHubConfigViaRex when REMOTE_SETTINGS_PATH marker is missing", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-sync-2", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await provisionRemoteHubConfigViaRex(machine, "ws://10.0.0.1:19192", "pihub_tok_123", { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /REMOTE_SETTINGS_PATH/);
  });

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

  it("injects 0o700 ssh identity shim in createRexIdentityFileEnv", () => {
    const { env, cleanup } = createRexIdentityFileEnv({ identityFile: "/home/dev/.ssh/custom_key" }, { PATH: "/usr/bin:/bin" });
    try {
      const shimDir = env.PATH!.split(path.delimiter)[0]!;
      const shimPath = path.join(shimDir, "ssh");
      const content = fs.readFileSync(shimPath, "utf8");
      assert.match(content, /-i .*custom_key/);
    } finally {
      cleanup();
    }
  });

  it("emits /opt/entrypoint.sh and full local Podman parity mounts via buildPodmanRunArgs", () => {
    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-w1",
      podmanImage: "localhost/pi-peer:abc123456789", // pragma: allowlist secret
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      envFile: "/tmp/peer.env",
      workspaceDir: "/tmp/ws",
      agentDir: "/tmp/agent",
      piConfigDir: "/home/dev/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef",
      entrypointPath: "/home/dev/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh",
      gitconfigSeedPath: "/tmp/gitconfig.seed",
      globalGitignorePath: "/tmp/gitignore.global",
      hostQodoDir: "/tmp/host-qodo",
      probeUrl: "http://10.0.0.42:45123/api/health",
      hubLeaseMs: 60_000,
    });
    assert.match(script, /podman run -d "\$@" '--name' 'pi-peer-demo-w1' '--init' '--cpus' '2' '--memory' '2g' '--pids-limit' '256'/);
    assert.ok(!script.includes('mkfifo "$FIFO"'), "must not use stripped-down FIFO /bin/sh wrapper");
    assert.ok(!script.includes("/bin/sh -c 'FIFO="), "must not override entrypoint with bespoke /bin/sh wrapper");
    assert.ok(script.includes("'--env-file' '/tmp/peer.env'"));
    assert.ok(script.includes("rm -f -- \"$ENV_FILE\""));
    assert.ok(script.includes("/home/dev/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef:/opt/pi-config:ro"));
    assert.ok(script.includes("/home/dev/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh:/opt/entrypoint.sh:ro"));
    assert.ok(script.includes("/tmp/gitconfig.seed:/opt/gitconfig.seed:ro"));
    assert.ok(script.includes("/tmp/gitignore.global:/opt/gitignore.global:ro"));
    assert.ok(script.includes("/tmp/host-qodo:/opt/host-qodo:ro"));
    assert.ok(script.includes("/tmp/ws:/workspace:rw"));
    assert.ok(script.includes("/tmp/agent:/home/peer/.pi/agent:rw"));
    assert.match(script, /'-w' '\/workspace' '--env-file' '\/tmp\/peer\.env' 'localhost\/pi-peer:abc123456789' '\/opt\/entrypoint\.sh'\)/);
    assert.ok(script.includes("chown -hR 1000:1000 -- '/tmp/agent' '/tmp/ws' '/tmp/gitconfig.seed' '/tmp/gitignore.global' '/tmp/host-qodo'"));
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

  it("collectPiConfigRuntimeFilesAsync computes deterministic hashes excluding .git, node_modules, and symlinks", async () => {
    const pkgRoot = makeTempDir("pi-rex-piconfig-hash-");
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", version: "8.11.0" }));
    fs.writeFileSync(path.join(pkgRoot, "settings-keys.json"), "{}\n");
    fs.mkdirSync(path.join(pkgRoot, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "scripts", "podman-peer-entrypoint.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
    fs.mkdirSync(path.join(pkgRoot, "extensions", "coms"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "extensions", "coms", "index.ts"), "export const ok = true;\n");
    fs.mkdirSync(path.join(pkgRoot, ".git"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(pkgRoot, "extensions", "node_modules", "ignored-pkg"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "extensions", "node_modules", "ignored-pkg", "index.js"), "ignored\n");
    fs.symlinkSync(path.join(pkgRoot, "package.json"), path.join(pkgRoot, "scripts", "link.json"));

    const relPaths = (await collectPiConfigRuntimeFilesAsync(pkgRoot)).map((f) => f.relPath);
    assert.deepEqual(relPaths, [
      "extensions/coms/index.ts",
      "package.json",
      "scripts/podman-peer-entrypoint.sh",
      "settings-keys.json",
    ]);

    const h1 = (await computePiConfigContentHashAsync(pkgRoot)).hash;
    assert.match(h1, /^[a-f0-9]{16}$/);
    assert.equal((await computePiConfigContentHashAsync(pkgRoot)).hash, h1);

    fs.writeFileSync(path.join(pkgRoot, "extensions", "coms", "index.ts"), "export const ok = false;\n");
    assert.notEqual((await computePiConfigContentHashAsync(pkgRoot)).hash, h1);
  });

  it("syncRemotePiConfigViaRex skips tarball transfer on remote cache hit", async () => {
    const pkgRoot = makeTempDir("pi-rex-piconfig-hit-");
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", version: "8.11.0" }));
    fs.mkdirSync(path.join(pkgRoot, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "scripts", "podman-peer-entrypoint.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
    const h1 = (await computePiConfigContentHashAsync(pkgRoot)).hash;

    const machine = makeMachine({ alias: "build-host", backend: "podman" });
    const hitCpCalls: string[][] = [];
    const hitRunScripts: string[] = [];
    const hitRunner: RexRunner = async (_bin, args) => {
      if (args.includes("cp")) {
        hitCpCalls.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        hitRunScripts.push(payload.options?.command?.[2] ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-chk", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "PI_CONFIG_CACHED=1\n" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const hitRes = await syncRemotePiConfigViaRex(machine, "/home/worker", { piConfigDir: pkgRoot }, { runRex: hitRunner });
    assert.equal(hitRes.ok, true);
    assert.equal(hitRes.cached, true);
    assert.equal(hitRes.hash, h1);
    assert.equal(hitRes.remoteDir, `/home/worker/.pi/remote-runtime/pi-orchestrator-config-${h1}`);
    assert.equal(hitRes.entrypointPath, `/home/worker/.pi/remote-runtime/pi-orchestrator-config-${h1}/scripts/podman-peer-entrypoint.sh`);
    assert.equal(hitCpCalls.length, 0, "cache hit must perform 0 rex cp transfers");
    assert.equal(hitRunScripts.length, 1, "cache hit must only run cache-check script");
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

  it("uses host-reachable forwardHandle.probeUrl for remote Podman watchdog instead of host.containers.internal", async () => {
    const { repoDir, agentDir } = setupIsolatedSettings("pi-rex-fwd-watch-");
    const machine = makeMachine({ backend: "podman" });
    const runScripts: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const s = payload.options?.command?.[2] ?? "";
        runScripts.push(s);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: s.includes("REMOTE_HOME") ? "blk-h" : "blk-p", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-h" ? "REMOTE_HOME=/home/dev" : "" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await spawnRemoteSupervisedPeer({
      cname: "fwd-pod",
      project: "demo",
      cwd: repoDir,
      machineAlias: machine.alias,
      machines: [machine],
      activeHubRows: [],
      hubBind: "127.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir,
      podmanImage: "localhost/pi-peer:deadbeef1234",
      hubLeaseMs: 60_000,
      remoteMachinesEnabled: true,
      deps: {
        probeRemoteMachine: async () => ({
          ok: true,
          alias: machine.alias,
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl: "http://127.0.0.1:19192/api/health",
          versions: { podman: "5.4.0" },
          errors: [],
          latencyMs: 5,
        }),
        startRexForward: async () => ({
          sharedUrl: "http://10.0.0.42:45123",
          host: "10.0.0.42",
          port: 45123,
          wsPeerUrl: "ws://10.0.0.42:45123/ws/peer",
          probeUrl: "http://10.0.0.42:45123/api/health",
          containerWsPeerUrl: "ws://host.containers.internal:45123/ws/peer",
          containerProbeUrl: "http://host.containers.internal:45123/api/health",
          command: "rex forward share",
          close: () => {},
        }),
        resolveGitSpec: () => ({
          ok: true,
          spec: { httpsUrl: "https://github.com/myk-org/pi-config.git", branch: "dev", headSha: "abcdef123456" }, // pragma: allowlist secret
        }),
        resolveGithubToken: () => "",
        syncPiConfig: async (_m, remoteHome) => ({
          ok: true,
          remoteDir: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef`,
          entrypointPath: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh`,
          hash: "0123456789abcdef",
          cached: true,
          fileCount: 42,
        }),
        mintToken: async () => ({ tokenId: "tok-f1", token: "pirm_fwd_tok" }),
        packHost: async () => [],
        upsertSupervision: async () => true,
        rexDeps: { runRex, env: {} },
      },
    });
    assert.equal(res.ok, true, res.message);
    const launchScript = runScripts.find((s) => s.includes("WATCH_URL=")) ?? "";
    assert.match(launchScript, /WATCH_URL='http:\/\/10\.0\.0\.42:45123\/api\/health'/);
    assert.equal(launchScript.includes("WATCH_URL='http://host.containers.internal"), false);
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

  it("formats Rex plain-text summary in formatComsMachinesPlainText", () => {
    const view = { ...redactRemoteMachine(makeMachine()), activePeers: 0 };
    const text = formatComsMachinesPlainText([view], "", null, "localhost/pi-peer:abc123");
    assert.match(text, /gpu-box.*rex/);
    assert.match(text, /localhost\/pi-peer:abc123/);
  });

  it("uses caller session rexBlock in machines.attach instead of detached daemon env", async () => {
    const sessionsHandler = createSessionsHandler();
    sessionsHandler.onPeerHello!({
      sessionId: "sess-interactive-1",
      project: "demo",
      cwd: "/tmp/demo",
      machine: "local",
      backend: "native",
      supervised: false,
      rexBlock: "blk-caller-live",
      status: "idle",
      capabilities: ["session"],
      connectedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });
    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadMachines: () => [makeMachine()],
      sessionsHandler,
    });
    const out = (await handler.onRpc!(
      {
        callerRole: "client",
        callerSessionId: "sess-interactive-1",
        remoteCaller: false,
        isLoopback: true,
        token: null,
        remoteMachine: null,
        broadcastEvent: () => {},
        callPeerRpc: (async () => ({})) as any,
        forwardToPeer: (async () => ({})) as any,
      },
      {
        type: "rpc.request",
        msgId: "attach-1",
        domain: "machines",
        method: "attach",
        params: { alias: "gpu-box", containerName: "pi-peer-demo-w1" },
      },
    )) as any;
    assert.equal(out.ok, true);
    assert.equal(out.plan.mode, "rex_split");
    assert.equal(out.plan.rexBlock, "blk-caller-live");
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

  it("supervisedPeerKeys includes remote Rex supervision records with pid 0", () => {
    const keys = supervisedPeerKeys([
      { cname: "e2e-rex-1937", project: "demo", pid: 0, remote: true, machine: "build-host" },
    ]);
    assert.equal(keys.has("demo::e2e-rex-1937"), true);
  });

  it("supervisedPeerKeys excludes local supervision records with pid 0", () => {
    const keys = supervisedPeerKeys([
      { cname: "local-dead", project: "demo", pid: 0 },
      { cname: "remote-no-machine", project: "demo", pid: 0, remote: true, machine: "  " },
    ]);
    assert.equal(keys.has("demo::local-dead"), false);
    assert.equal(keys.has("demo::remote-no-machine"), false);
  });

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

  it("probeRemoteMachineViaRex omits host node/pi/git/uv checks from its remote probe script", async () => {
    const scripts: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 0.9.0\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: '{"api_rev":1,"version":"0.9.0"}\n', stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: '{"sessions":[{"session_id":"session:pi-peers","label":"pi-peers"}]}\n', stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        if (typeof payload.options?.command?.[2] === "string") {
          scripts.push(payload.options.command[2]!);
        }
        return { exitCode: 0, stdout: '{"block_id":"blk-probe","revision":0}\n', stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: '{"exit_code":0}\n', stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: '{"last_exit":{"exit_code":0}}\n', stderr: "" };
        if (payload.method === "format") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              content:
                "REX_OK=1\nPODMAN_VER=podman version 5.2.0\nPODMAN_IMAGE_OK=1\nREMOTE_IMAGES=localhost/pi-peer:abc123\nHUB_RC=0\nHUB_BODY={\"ok\":true}",
            }),
            stderr: "",
          };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await probeRemoteMachineViaRex(makeMachine(), "http://127.0.0.1:19192/api/health", {
      podmanImage: "localhost/pi-peer:abc123",
      runRex,
    });
    assert.equal(res.ok, true);
    assert.equal(res.versions.podman, "podman version 5.2.0");
    assert.equal(scripts.length, 1);
    assert.match(scripts[0]!, /PODMAN_VER=/);
    assert.doesNotMatch(scripts[0]!, /NODE_VER=|PI_VER=|GIT_VER=|UV_VER=/);
  });

  it("rejects backend: 'native' in startRexForwardShare naming the machine alias", async () => {
    const legacyNative = {
      ...makeMachine({ alias: "legacy-native" }),
      backend: "native" as unknown as "podman",
    };
    await assert.rejects(
      () => startRexForwardShare(legacyNative, 19192, { allowedBearerToken: "tok" }),
      /Machine "legacy-native": unsandboxed remote backend "native" is disabled.*podman/i,
    );
  });

  it("rejects backend: 'native' in buildRexAttachPlan naming the machine alias", () => {
    const legacyNative = {
      ...makeMachine({ alias: "legacy-native" }),
      backend: "native" as unknown as "podman",
    };
    assert.throws(
      () => buildRexAttachPlan(legacyNative, { containerName: "pi-peer-demo-w1", env: {} }),
      /Machine "legacy-native": unsandboxed remote backend "native" is disabled.*podman/i,
    );
  });
});

describe("Rex native detached blocks, 0-window pi-peers session, hosts registry (#1979)", () => {
  it("ensureRexPeersSession lazily creates a 0-window pi-peers session omitting initial_windows", async () => {
    const machine = makeMachine();
    let createPayload: Record<string, unknown> | null = null;
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:general", label: "General" }] }), stderr: "" };
      }
      if (args.includes("session.create")) {
        createPayload = JSON.parse(args[args.length - 1] ?? "{}");
        return { exitCode: 0, stdout: JSON.stringify({ session_id: "session:pi-peers-new" }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` };
    };

    const res = await ensureRexPeersSession(machine, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.sessionId, "session:pi-peers-new");
      assert.equal(res.created, true);
    }
    assert.ok(createPayload);
    assert.equal(createPayload!["label"], REX_PEERS_SESSION_LABEL);
    assert.equal("initial_windows" in createPayload!, false);
    assert.equal(createPayload!["idempotency_key"], "pi-config:session:pi-peers:ssh://dev@10.0.0.42");
    clearRexPeersSessionCache({ runRex });
  });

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

  it("ensureRexPeersSession mints a fresh idempotency_key on forceRefresh recovery", async () => {
    const machine = makeMachine();
    const keys: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
      if (args.includes("session.create")) {
        const body = JSON.parse(args[args.length - 1] ?? "{}") as { idempotency_key?: string };
        keys.push(body.idempotency_key ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ session_id: `session:s-${keys.length}` }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    await ensureRexPeersSession(machine, { runRex });
    await ensureRexPeersSession(machine, { runRex, forceRefresh: true });
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    assert.match(keys[1]!, /^pi-config:session:pi-peers:/);
  });

  it("ensureRexPeersSession caches the resolved pi-peers session on subsequent calls", async () => {
    const machine = makeMachine();
    let listCalls = 0;
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        listCalls++;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            sessions: [
              { session_id: "session:pi-peers-oldest", label: "pi-peers" },
              { session_id: "session:pi-peers-newer", label: "pi-peers" },
            ],
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const r1 = await ensureRexPeersSession(machine, { runRex });
    const r2 = await ensureRexPeersSession(machine, { runRex });
    assert.equal(r1.ok && r2.ok, true);
    if (r1.ok && r2.ok) {
      assert.equal(r1.sessionId, "session:pi-peers-oldest");
      assert.equal(r2.sessionId, "session:pi-peers-oldest");
      assert.equal(r2.created, false);
    }
    assert.equal(listCalls, 1);
    clearRexPeersSessionCache({ runRex });
  });

  it("ensureRexPeersSession coalesces concurrent callers into one session.list invocation", async () => {
    const machine = makeMachine();
    let listCalls = 0;
    let createCalls = 0;
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => {
      releaseList = r;
    });

    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        listCalls++;
        await listGate;
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
      }
      if (args.includes("session.create")) {
        createCalls++;
        return { exitCode: 0, stdout: JSON.stringify({ session_id: "session:coalesced" }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const p1 = ensureRexPeersSession(machine, { runRex });
    const p2 = ensureRexPeersSession(machine, { runRex });
    const p3 = ensureRexPeersSession(machine, { runRex });
    releaseList();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.ok && r2.ok && r3.ok, true);
    if (r1.ok && r2.ok && r3.ok) {
      assert.equal(r1.sessionId, "session:coalesced");
      assert.equal(r2.sessionId, "session:coalesced");
      assert.equal(r3.sessionId, "session:coalesced");
    }
    assert.equal(listCalls, 1);
    assert.equal(createCalls, 1);
    clearRexPeersSessionCache({ runRex });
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

  it("buildRexNewBlockPayload maps keepOpen to exit.on_completion", () => {
    const keepOpenPayload = buildRexNewBlockPayload("session:1", ["echo", "a"], {
      label: "op-1",
      cwd: "/tmp",
      shell: "none",
      idempotencyKey: "key-1",
      keepOpen: true,
    });
    assert.deepEqual(keepOpenPayload, {
      session_id: "session:1",
      flavor: REX_TERMINAL_SHELL_FLAVOR,
      label: "op-1",
      idempotency_key: "key-1",
      options: {
        command: ["echo", "a"],
        shell: "none",
        cwd: "/tmp",
        exit: { on_completion: false },
      },
    });

    const autoClosePayload = buildRexNewBlockPayload("session:1", ["true"], { keepOpen: false });
    assert.equal(autoClosePayload.options.exit.on_completion, true);
    assert.equal("env" in autoClosePayload.options, false);
  });

  it("buildRexNewBlockPayload rejects --env secret flags", () => {
    assert.throws(() =>
      buildRexNewBlockPayload("session:1", ["id"], { extraFlags: ["--env", "PI_WS_TOKEN=secret"] }),
    );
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

  it("rexRunBlock retries once with a fresh session after stale session_not_found", async () => {
    const machine = makeMachine();
    let newBlockAttempts = 0;
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("session.list")) {
        const sid = newBlockAttempts === 0 ? "session:stale" : "session:fresh";
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: sid, label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        newBlockAttempts++;
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { session_id?: string };
        if (payload.session_id === "session:stale") {
          return { exitCode: 3, stdout: "", stderr: "session_not_found: session disappeared after server restart" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "block:recovered", revision: 0 }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await rexRunBlock(machine, ["echo", "ok"], { label: "retry-op" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.blockId, "block:recovered");
      assert.equal(res.sessionId, "session:fresh");
    }
    assert.equal(newBlockAttempts, 2);
  });

  it("rexCaptureBlock falls back to rex capture when block.method format fails", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("block.method")) {
        return { exitCode: 1, stdout: "", stderr: "too_large" };
      }
      if (args.includes("capture")) {
        return { exitCode: 0, stdout: "fallback-line-1\nfallback-line-2\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await rexCaptureBlock(machine, "blk-fb", { sessionId: "session:pi-peers", tailLines: 1 }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.text, "fallback-line-2");
    }
    assert.equal(calls.some((c) => c.includes("block.method")), true);
    assert.equal(calls.some((c) => c.includes("capture")), true);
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

  it("syncRexHostEntry creates a pi-config managed host via hosts.put", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const { runRex } = makeHostRegistryFixture();
    const res = await syncRexHostEntry(machine, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, true);
      assert.equal(res.host.label, "build-host");
      assert.equal(res.host["managed_by"], REX_HOST_MANAGED_BY);
      assert.deepEqual(res.host.endpoints, ["ssh://dev@10.20.30.44"]);
    }
    clearRexHostsCache({ runRex });
  });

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

  it("resolveRexServerTarget routes via synced native host label when endpoint matches", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const { seenTargets, runRex } = makeHostRegistryFixture([
      {
        id: "host:id-1",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);
    assert.equal(await resolveRexServerTarget(machine, { runRex, refresh: true }), "build-host");
    const runRes = await rexRunBlock(machine, ["echo", "routed"], { label: "routed-op" }, { runRex });
    assert.equal(runRes.ok, true);
    assert.equal(seenTargets.includes("build-host"), true);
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

  it("listRexHosts returns stored local Rex hosts", async () => {
    const { runRex } = makeHostRegistryFixture([
      { id: "host:id-1", label: "build-host", endpoints: ["ssh://dev@10.20.30.44"], managed_by: REX_HOST_MANAGED_BY },
    ]);
    const listed = await listRexHosts({ runRex });
    assert.equal(listed.ok, true);
    assert.equal(listed.hosts.length, 1);
    assert.equal(listed.hosts[0]?.label, "build-host");
    clearRexHostsCache({ runRex });
  });

  it("removeRexHostEntry removes a pi-config managed host by id", async () => {
    const machine = makeMachine({ alias: "build-host", user: "dev", host: "10.20.30.44", port: 22 });
    const { stored, runRex } = makeHostRegistryFixture([
      { id: "host:id-1", label: "build-host", endpoints: ["ssh://dev@10.20.30.44"], managed_by: REX_HOST_MANAGED_BY },
    ]);
    const rmRes = await removeRexHostEntry("build-host", { runRex });
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.removed, true);
    assert.equal(stored.length, 0);
    assert.equal(await resolveRexServerTarget(machine, { runRex, refresh: true }), "ssh://dev@10.20.30.44");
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

  it("syncRexHostEntry reuses existing id on in-place rename (#2006)", async () => {
    const { renamedMachine, runRex } = makeInPlaceRenameFixture();
    const res = await syncRexHostEntry(renamedMachine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, false);
      assert.equal(res.renamedInPlace, true);
      assert.equal(res.host.id, "host:uuid-1");
      assert.equal(res.host.label, "storage-box");
      assert.equal(res.host["custom_meta"], "keep-me");
    }
    clearRexHostsCache({ runRex });
  });

  it("syncRexHostEntry updates stored host registry with a single hosts.put on in-place rename (#2006)", async () => {
    const { renamedMachine, stored, seenMethods, runRex } = makeInPlaceRenameFixture();
    const res = await syncRexHostEntry(renamedMachine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    assert.equal(seenMethods.filter((m) => m === "hosts.put").length, 1);
    assert.equal(seenMethods.filter((m) => m === "hosts.remove").length, 0);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.["id"], "host:uuid-1");
    assert.equal(stored[0]?.["label"], "storage-box");
    clearRexHostsCache({ runRex });
  });

  it("syncRexHostEntry refreshes resolveRexServerTarget cache after in-place rename (#2006)", async () => {
    const { oldMachine, renamedMachine, runRex } = makeInPlaceRenameFixture();
    assert.equal(await resolveRexServerTarget(oldMachine, { runRex, refresh: true }), "build-host");
    const res = await syncRexHostEntry(renamedMachine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    assert.equal(await resolveRexServerTarget(renamedMachine, { runRex }), "storage-box");
    assert.equal(await resolveRexServerTarget(oldMachine, { runRex }), "ssh://dev@10.20.30.44");
    clearRexHostsCache({ runRex });
  });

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

  it("syncRexHostEntry performs case-only rename in place preserving id (#2006)", async () => {
    const machine = makeMachine({ alias: "Build-Host", user: "dev", host: "10.20.30.44", port: 22 });
    const { seenMethods, runRex } = makeHostRegistryFixture([
      {
        id: "host:uuid-case",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, false);
      assert.equal(res.renamedInPlace, true);
      assert.equal(res.host.id, "host:uuid-case");
      assert.equal(res.host.label, "Build-Host");
    }
    assert.equal(seenMethods.filter((m) => m === "hosts.put").length, 1);
    assert.equal(seenMethods.filter((m) => m === "hosts.remove").length, 0);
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

  it("syncRexHostEntry updates existing managed target entry when target alias already exists (#2006)", async () => {
    const machine = makeMachine({ alias: "storage-box", user: "dev", host: "10.20.30.44", port: 22 });
    const { runRex } = makeHostRegistryFixture([
      {
        id: "host:old-1",
        label: "build-host",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
      {
        id: "host:target-2",
        label: "storage-box",
        endpoints: ["ssh://dev@10.20.30.99"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);
    const res = await syncRexHostEntry(machine, { runRex, previousAlias: "build-host" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.created, false);
      assert.equal(res.renamedInPlace, false);
      assert.equal(res.host.id, "host:target-2");
    }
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

  it("buildRemotePodmanLaunchScript invokes cleanup_remote_peer_dir on early image or podman run failure", () => {
    const script = buildRemotePodmanLaunchScript({ ...baseLaunchOpts, hubLeaseMs: 0 });
    assert.match(script, /if ! podman image exists[\s\S]*?cleanup_remote_peer_dir\n  exit 1\nfi/);
    assert.match(script, /if ! CID=\$\(podman run -d[\s\S]*?cleanup_remote_peer_dir\n  exit 1\nfi/);
  });

  it("buildRemotePodmanLaunchScript invokes cleanup_remote_peer_dir when hubLeaseMs is positive", () => {
    const script = buildRemotePodmanLaunchScript({ ...baseLaunchOpts, hubLeaseMs: 60_000 });
    const trapLine = script.split("\n").find((line) => line.startsWith("cleanup_rex_podman()"));
    assert.ok(trapLine && trapLine.includes("cleanup_remote_peer_dir"));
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

  it("probeRemoteMachineViaRex reports automatic rex forward share fallback on direct reverse hub probe failure (#2017)", async () => {
    const machine = makeMachine({ alias: "e2e-fedora-vm", backend: "podman" });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") {
        return { exitCode: 0, stdout: "rex 1.0.1\napi: revision 1 (supports 1 to 1)\n", stderr: "" };
      }
      if (args.includes("whoami")) {
        return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.1", api_revision: 1 }), stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-probe-2017", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") {
          return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            content: [
              "REX_OK=1",
              "PODMAN_VER=podman version 6.1.3",
              "PODMAN_IMAGE_OK=1",
              "REMOTE_IMAGES=localhost/pi-peer:8f00d03ffecf",
              "HUB_RC=7",
              "HUB_BODY=",
            ].join("\n"),
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await probeRemoteMachineViaRex(machine, "http://10.20.30.198:19192/api/health", {
      podmanImage: "localhost/pi-peer:8f00d03ffecf",
      runRex,
    });
    assert.equal(res.ok, false);
    assert.equal(res.rexOk, true);
    assert.equal(res.backendOk, true);
    assert.equal(res.reverseHubOk, false);
    assert.equal(res.imagePresent, true);
    assert.deepEqual(res.errors, [
      'Direct reverse hub probe from "e2e-fedora-vm" to http://10.20.30.198:19192/api/health failed (rc=7); peer spawns automatically fall back to a scoped `rex forward share` reverse tunnel.',
    ]);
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
