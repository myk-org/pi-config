import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getRemoteMachineBackend,
  getSetting,
  updateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  mintRemoteMachineToken,
  normalizeRemoteMachineEntry,
  redactRemoteMachine,
  resolveEffectiveMachineTransport,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  REX_INSTALL_DOCS_URL,
  assertNoRexSecretEnvFlags,
  buildRexAttachPlan,
  buildRexRecommendation,
  buildRexRunArgs,
  createRexIdentityFileEnv,
  createScopedRexHubProxy,
  executeRexAttach,
  formatRexFailureMessage,
  formatRexSshTarget,
  probeRemoteMachineViaRex,
  probeRexBothEnds,
  provisionRemoteHubConfigViaRex,
  rexBlockProcessStatus,
  rexCaptureBlock,
  rexCloseBlock,
  rexCopyToRemote,
  rexExecScript,
  rexRunBlock,
  startRexForwardShare,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  buildRemoteGitCloneScript,
  buildRemotePodmanLaunchScript,
  killRemoteSupervisedPeer,
  resolveRemoteAttachCommand,
  sanitizeBundledPiConfigSettings,
  spawnRemoteSupervisedPeer,
} from "../../../extensions/coms/coms-peers.ts";
import { formatComsMachinesPlainText } from "../../../extensions/coms/coms-machines-ui.ts";
import { createSessionsHandler } from "../../../scripts/ws-hub/sessions-handler.ts";
import { resolveStartupRexRecommendation } from "../../../extensions/ws-hub/index.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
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
  setTempEnv("PI_REMOTE_MACHINE_BACKEND", undefined);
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

describe("remote_machine_backend setting schema", () => {
  it("defines remote_machine_backend as global-only ssh|rex enum in Remote Machines group", () => {
    const def = SETTINGS_KEYS.remote_machine_backend;
    assert.ok(def);
    assert.deepEqual(def.enum, ["ssh", "rex"]);
    assert.equal(def.default, "ssh");
    assert.equal(def.global_only, true);
    assert.equal(def.env, "PI_REMOTE_MACHINE_BACKEND");
    assert.equal(def.group, "Remote Machines");
  });

  it("defaults remote_machine_backend to ssh", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-schema-default-");
    assert.equal(getSetting(repoDir, "remote_machine_backend"), "ssh");
    assert.equal(getRemoteMachineBackend(repoDir), "ssh");
  });

  it("rejects remote_machine_backend updates in project scope", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-schema-proj-");
    assert.equal(updateSetting(repoDir, "project", "remote_machine_backend", "rex").ok, false);
  });

  it("accepts rex in global scope", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-schema-global-");
    assert.equal(updateSetting(repoDir, "global", "remote_machine_backend", "rex").ok, true);
    clearSettingsCache();
    assert.equal(getRemoteMachineBackend(repoDir), "rex");
  });

  it("rejects unknown backend values", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-schema-invalid-");
    assert.equal(updateSetting(repoDir, "global", "remote_machine_backend", "mosh").ok, false);
  });

  it("includes remote_machine_backend defaulted to ssh in pi-config-settings.example.json", () => {
    const examplePath = path.join(import.meta.dirname, "../../../pi-config-settings.example.json");
    const example = JSON.parse(fs.readFileSync(examplePath, "utf8")) as Record<string, unknown>;
    assert.equal(example.remote_machine_backend, "ssh");
  });
});

describe("per-machine transport override", () => {
  it("accepts optional transport override in normalizeRemoteMachineEntry", () => {
    const m = makeMachine({ transport: "rex" });
    const res = normalizeRemoteMachineEntry(m);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.transport, "rex");
      assert.equal(res.value.backend, "podman");
    }
  });

  it("rejects invalid per-machine transport value", () => {
    const res = normalizeRemoteMachineEntry({ ...makeMachine(), transport: "telnet" });
    assert.equal(res.ok, false);
  });

  it("prefers per-machine transport over global remote_machine_backend", () => {
    assert.equal(resolveEffectiveMachineTransport({ transport: "rex" }, "ssh"), "rex");
    assert.equal(resolveEffectiveMachineTransport({ transport: "ssh" }, "rex"), "ssh");
    assert.equal(resolveEffectiveMachineTransport({}, "rex"), "rex");
    assert.equal(resolveEffectiveMachineTransport({}, "ssh"), "ssh");
  });

  it("preserves transport in redactRemoteMachine while omitting tokenHash", () => {
    const red = redactRemoteMachine(makeMachine({ transport: "rex" }), { remoteCaller: true });
    assert.equal(red.transport, "rex");
    assert.equal("tokenHash" in red, false);
  });
});

describe("both-ends Rex detection", () => {
  it("reports ok when local CLI is present alongside reachable remote rex server", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) {
        return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31, server_id: "srv-1" }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.localOk, true);
    assert.equal(res.remoteOk, true);
    assert.equal(res.missing, "none");
    assert.equal(res.apiRev, 31);
    assert.deepEqual(calls, [["--version"], ["-S", "ssh://dev@10.0.0.42", "whoami", "--json"]]);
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

  it("reports remote missing when local rex succeeds while remote whoami fails", async () => {
    const machine = makeMachine({ port: 2222 });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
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

describe("strict zero silent fallback", () => {
  it("fails loud in probeRemoteMachineViaRex without touching SSH when rex is missing", async () => {
    const machine = makeMachine({ transport: "rex" });
    const runRex: RexRunner = async () => ({ exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true });
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.transport, "rex");
    assert.equal(res.sshOk, false);
    assert.match(res.errors[0] ?? "", /No automatic fallback to SSH/);
    assert.match(res.errors[0] ?? "", /rex --version/);
  });

  it("never calls SSH probe in machines.probe RPC when global backend is rex", async () => {
    const machine = makeMachine();
    let sshCalled = false;
    let rexCalled = false;
    const handler = createMachinesHandler({
      isEnabled: () => true,
      getBackend: () => "rex",
      loadMachines: () => [machine],
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      probeMachineFn: async () => {
        sshCalled = true;
        throw new Error("SSH must not be called when backend is rex");
      },
      probeRexMachineFn: async (m, url) => {
        rexCalled = true;
        return {
          ok: false,
          alias: m.alias,
          backend: m.backend,
          transport: "rex",
          sshOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl: url,
          versions: {},
          errors: ["Rex failed loud"],
          latencyMs: 5,
        };
      },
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
      { type: "rpc.request", msgId: "1", domain: "machines", method: "probe", params: { alias: "gpu-box" } },
    )) as any;
    assert.equal(rexCalled, true);
    assert.equal(sshCalled, false);
    assert.equal(out.ok, false);
  });

  it("resolves content-hashed podman image tag in machines.probe via Rex without falling back to latest", async () => {
    const machine = makeMachine({ backend: "podman", transport: "rex" });
    const seenArgs: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs.push([...args]);
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31 }), stderr: "" };
      if (args.includes("run")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-probe-1" }), stderr: "" };
      if (args.includes("capture")) {
        return {
          exitCode: 0,
          stdout: 'REX_OK=1\nPODMAN_VER=podman 5.4.0\nPODMAN_IMAGE_OK=1\nHUB_RC=0\nHUB_BODY={"ok":true}\n',
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const handler = createMachinesHandler({
      isEnabled: () => true,
      getBackend: () => "rex",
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
    const joined = seenArgs.map((a) => a.join(" ")).join("\n");
    assert.equal(joined.includes("localhost/pi-peer:cafe12345678"), true);
    assert.equal(joined.includes("localhost/pi-peer:latest"), false);
  });

  it("rejects missing podmanImage in probeRemoteMachineViaRex without falling back to latest", async () => {
    const machine = makeMachine({ backend: "podman", transport: "rex" });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31 }), stderr: "" };
      throw new Error("Should not execute remote probe without content-hashed podmanImage");
    };
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", { runRex });
    assert.equal(res.ok, false);
    assert.match(res.errors[0] ?? "", /localhost\/pi-peer:<hash>/);
  });

  it("fails loud in spawnRemoteSupervisedPeer without invoking SSH when rex is selected", async () => {
    const { repoDir, agentDir } = setupIsolatedSettings("pi-rex-no-fallback-spawn-");
    const peersDir = path.join(repoDir, "peers");
    const machine = makeMachine({ transport: "rex" });
    let sshCalled = false;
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
      peersDir,
      remoteMachinesEnabled: true,
      remoteBackendTransport: "ssh",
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
        runSsh: async () => {
          sshCalled = true;
          return { stdout: "", stderr: "" };
        },
        rexDeps: { runRex },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(sshCalled, false);
    assert.match(res.message, /No automatic fallback to SSH/);
    assert.match(res.message, /rex server refused connection/);
  });

  it("tears down Rex peer strictly via rex send-key then block close without SSH", async () => {
    const machine = makeMachine({ backend: "native", transport: "rex" });
    const rexCalls: string[][] = [];
    let sshCalled = false;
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
        remoteTransport: "rex",
        rexBlockId: "blk-99",
        reason: "remote",
      },
      machine,
      {
        rexDeps: { runRex },
        execFileFn: async () => {
          sshCalled = true;
        },
      },
    );
    assert.equal(stopped, true);
    assert.equal(sshCalled, false);
    assert.deepEqual(rexCalls, [
      ["-S", "ssh://dev@10.0.0.42", "send-key", "-b", "blk-99", "ctrl+c"],
      ["-S", "ssh://dev@10.0.0.42", "block", "close", "blk-99"],
    ]);
  });
});

describe("startup recommendation message", () => {
  it("returns null when remote_machines_enabled is false", () => {
    assert.equal(buildRexRecommendation({ enabled: false, backend: "ssh" }), null);
  });

  it("returns null when remote_machine_backend is rex", () => {
    assert.equal(buildRexRecommendation({ enabled: true, backend: "rex" }), null);
  });

  it("emits both-ends install instructions when enabled on ssh", () => {
    const rec = buildRexRecommendation({ enabled: true, backend: "ssh", target: "ssh://dev@gpu.local" });
    assert.ok(rec);
    assert.equal(rec.localInstallUrl, REX_INSTALL_DOCS_URL);
    assert.equal(rec.remoteInstallCommand, "rex server install ssh://dev@gpu.local");
    assert.match(rec.message, /superlogical\.com\/rex\/docs\/installation/);
    assert.match(rec.message, /rex server install ssh:\/\/dev@gpu\.local/);
    assert.match(rec.message, /remote_machine_backend/);
    assert.match(rec.message, /ask Pi/);
  });

  it("resolves startup recommendation from global settings only when enabled on ssh", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-startup-rec-");
    assert.equal(resolveStartupRexRecommendation(repoDir), null);
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    clearSettingsCache();
    const rec = resolveStartupRexRecommendation(repoDir);
    assert.ok(rec);
    assert.equal(rec.activeBackend, "ssh");
    assert.equal(updateSetting(repoDir, "global", "remote_machine_backend", "rex").ok, true);
    clearSettingsCache();
    assert.equal(resolveStartupRexRecommendation(repoDir), null);
  });
});

describe("Rex transport operations", () => {
  it("refuses any --env flag to prevent secret persistence", () => {
    assert.throws(() => assertNoRexSecretEnvFlags(["-S", "ssh://dev@h", "run", "--env", "PI_WS_TOKEN=secret", "--", "id"]));
    assert.throws(() =>
      buildRexRunArgs(makeMachine(), ["id"], { extraFlags: ["--env=PI_WS_TOKEN=secret"] }),
    );
  });

  it("launches persistent block via rex run --focus=false --keep-open --json", async () => {
    const machine = makeMachine();
    let seenArgs: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs = [...args];
      return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-101", session_id: "s-1" }), stderr: "" };
    };
    const res = await rexRunBlock(machine, ["echo", "hi"], { label: "peer-a" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.blockId, "blk-101");
    assert.deepEqual(seenArgs, [
      "-S",
      "ssh://dev@10.0.0.42",
      "run",
      "--focus=false",
      "--keep-open",
      "--label",
      "peer-a",
      "--json",
      "--",
      "echo",
      "hi",
    ]);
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

  it("copies files via rex cp with colon-prefixed remote path", async () => {
    const machine = makeMachine();
    let seenArgs: string[] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenArgs = [...args];
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexCopyToRemote(machine, ["/tmp/a", "/tmp/b"], "/home/dev/ws", { recursive: true }, { runRex });
    assert.equal(res.ok, true);
    assert.deepEqual(seenArgs, ["-S", "ssh://dev@10.0.0.42", "cp", "-r", "/tmp/a", "/tmp/b", ":/home/dev/ws"]);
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
    });
    assert.deepEqual(seenArgs, ["-S", "ssh://dev@10.0.0.42", "forward", "share", "--bind", "*", "http://127.0.0.1:19192"]);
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
      assert.match(execRes.error, /No automatic fallback to raw SSH/);
      assert.match(execRes.error, /rex -S ssh:\/\/dev@10\.0\.0\.42/);
    }
  });

  it("returns pure rex attach command from resolveRemoteAttachCommand when transport is rex", () => {
    const rexMachine = makeMachine({ backend: "podman", transport: "rex" });
    const cmd = resolveRemoteAttachCommand(
      { remote: true, machine: rexMachine.alias, container: "pi-peer-proj-w1", cwd: "/ws" },
      [rexMachine],
      "ssh",
    );
    assert.ok(cmd);
    assert.equal(cmd.includes("ssh -F"), false);
    assert.equal(cmd.includes("ssh -t"), false);
    assert.match(cmd, /^rex /);
  });

  it("returns ssh attach command from resolveRemoteAttachCommand only when transport is ssh", () => {
    const sshMachine = makeMachine({ backend: "podman", transport: "ssh" });
    const cmd = resolveRemoteAttachCommand(
      { remote: true, machine: sshMachine.alias, container: "pi-peer-proj-w1", cwd: "/ws" },
      [sshMachine],
      "rex",
    );
    assert.ok(cmd);
    assert.match(cmd, /^ssh -F \/dev\/null /);
  });

  it("uses content-hashed podman image via resolveTargetPeerImageAsync without rex --env secrets", async () => {
    const { repoDir, agentDir } = setupIsolatedSettings("pi-rex-podman-hash-");
    const peersDir = path.join(repoDir, "peers");
    const machine = makeMachine({ backend: "podman", transport: "rex" });
    const seenRexArgs: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      seenRexArgs.push([...args]);
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("block") && args.includes("close")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("capture")) {
        const prev = seenRexArgs[seenRexArgs.length - 2] ?? [];
        const script = prev[prev.length - 1] ?? "";
        if (script.includes("PODMAN_VER")) {
          return { exitCode: 0, stdout: 'REX_OK=1\nPODMAN_VER=podman 5.4.0\nPODMAN_IMAGE_OK=1\nHUB_RC=0\nHUB_BODY={"ok":true}\n', stderr: "" };
        }
        if (script.includes("REMOTE_HOME")) {
          return { exitCode: 0, stdout: "REMOTE_HOME=/home/dev\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("run")) {
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-peer-42" }), stderr: "" };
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
      peersDir,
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
        mintToken: async () => ({ tokenId: "tok-1", token: "pirm_secret_ws_token" }),
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
        rexDeps: { runRex, env: {} },
      },
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.transport, "rex");
      assert.equal(res.rexBlockId, "blk-peer-42");
    }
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

  it("strips remote_machine_backend in sanitizeBundledPiConfigSettings", () => {
    const out = JSON.parse(
      sanitizeBundledPiConfigSettings(
        JSON.stringify({ remote_machine_backend: "rex", remote_machines_enabled: true, dco: true }),
      ),
    );
    assert.equal("remote_machine_backend" in out, false);
    assert.equal(out.dco, true);
  });
});

describe("PiDash /api/machines schema", () => {
  it("exposes backend, rexRecommendation, inRex to loopback callers", () => {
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
    assert.equal(snap.backend, "ssh");
    assert.ok(snap.rexRecommendation);
    assert.equal(snap.inRex, true);
    assert.equal(snap.machines[0]?.effectiveTransport, "ssh");
    assert.equal(snap.machines[0]?.rexTarget, formatRexSshTarget(m));
    assert.equal(snap.machines[0]?.identityFile, "/home/dev/.ssh/id_ed25519");
  });

  it("omits hubToken, inRex, identityFile for remote callers", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-api-remote-");
    const m = makeMachine({ identityFile: "/home/dev/.ssh/id_ed25519", transport: "rex" });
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
    assert.equal(snap.machines[0]?.effectiveTransport, "rex");
    assert.equal(snap.machines[0]?.sshCommand, undefined);
    assert.match(snap.machines[0]?.rexCommand ?? "", /^rex -S ssh:\/\/dev@10\.0\.0\.42 /);
  });

  it("exposes rexStatus, scrollbackTail, exitStatus to loopback callers while hiding them from remote callers", () => {
    const { repoDir } = setupIsolatedSettings("pi-rex-api-logs-");
    const m = makeMachine({ transport: "rex" });
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [m]).ok, true);
    clearSettingsCache();

    const comsDir = makeTempDir("pi-rex-coms-dir-");
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    fs.writeFileSync(
      path.join(peersDir, "w1@demo.json"),
      JSON.stringify({
        cname: "w1",
        project: "demo",
        remote: true,
        machine: m.alias,
        remoteTransport: "rex",
        rexBlockId: "blk-live-7",
        container: "pi-peer-demo-w1",
      }),
    );

    const deps = {
      getPort: () => 19190,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      comsDir,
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

    const localSnap = collectMachines(deps, repoDir, { remoteCaller: false });
    assert.equal(localSnap.localRex?.ok, true);
    assert.equal(localSnap.machines[0]?.rexStatus?.ok, true);
    assert.equal(localSnap.machines[0]?.livePeers[0]?.scrollbackTail, "peer ready\n");
    assert.equal(localSnap.machines[0]?.livePeers[0]?.exitStatus?.running, true);

    const remoteSnap = collectMachines(deps, repoDir, { remoteCaller: true });
    assert.equal("localRex" in remoteSnap, false);
    assert.equal(remoteSnap.machines[0]?.rexStatus, undefined);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.rexBlockId, null);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.scrollbackTail, undefined);
    assert.equal(remoteSnap.machines[0]?.livePeers[0]?.exitStatus, undefined);
  });
});

describe("Qodo review hardening helpers", () => {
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
    assert.match(msg, /No automatic fallback to SSH/);
  });

  it("captures stdout via rexExecScript closing its ephemeral block", async () => {
    const machine = makeMachine();
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args.includes("run")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-ephem-1" }), stderr: "" };
      if (args.includes("capture")) return { exitCode: 0, stdout: "HELLO=world\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await rexExecScript(machine, "echo HELLO=world", { label: "test" }, { runRex });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.stdout, "HELLO=world");
      assert.equal(res.blockId, "blk-ephem-1");
    }
    assert.equal(calls.some((c) => c.includes("block") && c.includes("close")), true);
  });

  it("fails loud in rexExecScript when rex run omits block_id", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async () => ({ exitCode: 0, stdout: "{}", stderr: "" });
    const res = await rexExecScript(machine, "echo ok", {}, { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /Missing or invalid block_id/);
  });

  it("fails loud in rexExecScript when rex capture fails", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("run")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-cap-err" }), stderr: "" };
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
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("run")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-sync-1" }), stderr: "" };
      if (args.includes("capture")) return { exitCode: 0, stdout: "REMOTE_SETTINGS_PATH=/home/dev/.pi/pi-config-settings.json\n", stderr: "" };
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
      if (args[0] === "--version") return { exitCode: 0, stdout: "rex 1.0.2\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ version: "1.0.2", api_rev: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("run")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-sync-2" }), stderr: "" };
      if (args.includes("capture")) return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await provisionRemoteHubConfigViaRex(machine, "ws://10.0.0.1:19192", "pihub_tok_123", { runRex });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /REMOTE_SETTINGS_PATH/);
  });

  it("blocks admin hub HTTP routes through createScopedRexHubProxy while allowing GET /api/health", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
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

  it("arms hub-lease watchdog in buildRemotePodmanLaunchScript for foregroundForRex", () => {
    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-w1",
      podmanImage: "localhost/pi-peer:abc123456789", // pragma: allowlist secret
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      envFile: "/tmp/peer.env",
      workspaceDir: "/tmp/ws",
      agentDir: "/tmp/agent",
      piArgs: ["--mode", "rpc"],
      probeUrl: "http://host.containers.internal:45123/api/health",
      hubLeaseMs: 60_000,
      foregroundForRex: true,
    });
    assert.match(script, /podman run -d -i /);
    assert.match(script, /tail -f \/dev\/null \| exec pi "\$@"/);
    assert.match(script, /WATCH_URL=/);
    assert.match(script, /WATCH_PID=\$!/);
    assert.match(script, /trap 'cleanup_rex_podman; exit 130' INT TERM HUP/);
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

  it("suppresses Rex recommendation in formatComsMachinesPlainText when pool is disabled", () => {
    const view = { ...redactRemoteMachine(makeMachine()), activePeers: 0 };
    const text = formatComsMachinesPlainText([view], "", null, "ssh", false);
    assert.equal(text.includes("superlogical.com/rex/docs/installation"), false);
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
      getBackend: () => "rex",
      loadMachines: () => [makeMachine({ transport: "rex" })],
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
