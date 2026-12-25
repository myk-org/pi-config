/**
 * Focused unit tests for content-hashed remote Podman image resolution,
 * probe reporting, automatic remote Containerfile build, and `/api/machines` + RPC exposure (#1930).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildPeerImageTag,
  computePeerImageHash,
  resolveTargetPeerImageAsync,
  type TargetPeerImage,
} from "../../../extensions/shared/podman-image-target.ts";
import {
  mintRemoteMachineToken,
  readRemoteMachineImageStatuses,
  updateRemoteMachineImageStatus,
  type RemoteMachineImageStatus,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  probeRemoteMachineViaRex,
  syncRemotePodmanImageViaRex,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import { spawnRemoteSupervisedPeer } from "../../../extensions/coms/coms-peers.ts";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import { collectMachines } from "../../../scripts/pidash-api.ts";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makePodmanMachine(alias = "build-host"): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias,
    host: "100.64.0.20",
    port: 22,
    user: "peer",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeTarget(tag = "localhost/pi-peer:8f00d03ffecf"): TargetPeerImage {
  const hash = tag.split(":")[1] ?? "8f00d03ffecf";
  return {
    baseImage: "registry.fedoraproject.org/fedora:45",
    piVersion: "1.11.0",
    hash,
    tag,
    containerfilePath: "/repo/Containerfile.peer",
    installPyPath: "/repo/scripts/install.py",
    installSourcesPath: "/repo/scripts/install_sources.py",
  };
}

describe("remote Podman content-hashed image resolution (#1930)", () => {
  it("resolves deterministic content-hashed localhost/pi-peer:<hash> tag", async () => {
    const target = await resolveTargetPeerImageAsync({
      baseImage: "registry.fedoraproject.org/fedora:45",
      piVersion: "1.11.0",
      containerfileContent: "FROM fedora:45\n",
      installPyContent: "print('ok')\n",
      installSourcesContent: "SOURCES = []\n",
    });
    const expectedHash = computePeerImageHash({
      baseImage: "registry.fedoraproject.org/fedora:45",
      piVersion: "1.11.0",
      containerfileContent: "FROM fedora:45\n",
      installPyContent: "print('ok')\n",
      installSourcesContent: "SOURCES = []\n",
    });
    assert.equal(target.hash, expectedHash);
    assert.equal(target.tag, buildPeerImageTag(expectedHash));
    assert.match(target.tag, /^localhost\/pi-peer:[0-9a-f]{12}$/);
  });

  it("probeRemoteMachineViaRex returns ok when remote has exact resolved hash tag", async () => {
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    let capturedScript = "";
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        capturedScript = payload.options?.command?.[2] ?? "";
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-p1", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              content: [
                "REX_OK=1",
                "PODMAN_VER=podman version 5.4.0",
                "PODMAN_IMAGE_OK=1",
                "REMOTE_IMAGES=localhost/pi-peer:8f00d03ffecf,localhost/pi-peer:old000111222",
                "HUB_RC=0",
                'HUB_BODY={"service":"pi-ws-server","ok":true}',
              ].join("\n"),
            }),
            stderr: "",
          };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", {
      podmanImage: target.tag,
      runRex,
    });
    assert.equal(res.ok, true);
    assert.equal(res.backendOk, true);
    assert.equal(res.targetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(res.imagePresent, true);
    assert.deepEqual(res.remoteImages, ["localhost/pi-peer:8f00d03ffecf", "localhost/pi-peer:old000111222"]);
    assert.ok(capturedScript.includes("podman image exists 'localhost/pi-peer:8f00d03ffecf'"));
    assert.ok(!capturedScript.includes(":latest"));
  });

  it("probeRemoteMachineViaRex reports imagePresent false with target tag when absent", async () => {
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-p2", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              content: [
                "REX_OK=1",
                "PODMAN_VER=podman version 5.4.0",
                "PODMAN_IMAGE_OK=0",
                "REMOTE_IMAGES=localhost/pi-peer:stale1112223",
                "HUB_RC=0",
                'HUB_BODY={"service":"pi-ws-server","ok":true}',
              ].join("\n"),
            }),
            stderr: "",
          };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", {
      podmanImage: target.tag,
      runRex,
    });
    assert.equal(res.ok, false);
    assert.equal(res.rexOk, true);
    assert.equal(res.reverseHubOk, true);
    assert.equal(res.backendOk, false);
    assert.equal(res.targetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(res.imagePresent, false);
    assert.deepEqual(res.remoteImages, ["localhost/pi-peer:stale1112223"]);
    assert.ok(res.errors.some((e) => e.includes("localhost/pi-peer:8f00d03ffecf")));
    assert.ok(res.errors.every((e) => !e.includes(":latest")));
  });

  it("syncRemotePodmanImageViaRex rejects floating :latest override without fallback", async () => {
    const machine = makePodmanMachine("build-host");
    let rexCalled = false;
    const res = await syncRemotePodmanImageViaRex(machine, {
      targetImage: "localhost/pi-peer:latest",
      runRex: async () => {
        rexCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(rexCalled, false);
    assert.equal(res.targetImage, null);
    assert.match(res.error, /:latest/i);
  });
});

describe("syncRemotePodmanImageViaRex (#1930)", () => {
  it("returns already_present immediately when remote host has target tag", async () => {
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    let cpCalled = false;
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) {
        cpCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-chk", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: "IMAGE_EXISTS=1" }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await syncRemotePodmanImageViaRex(machine, {
      resolveTargetImage: async () => target,
      runRex,
    });

    assert.equal(res.ok, true);
    assert.equal(res.targetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(res.method, "already_present");
    assert.equal(cpCalled, false);
  });

  it("copies minimal build context via rex cp to build natively on remote host when missing", async () => {
    const fakePkg = makeTmpDir("pi-1930-pkg-");
    fs.writeFileSync(path.join(fakePkg, "Containerfile.peer"), "FROM fedora:45\n");
    fs.mkdirSync(path.join(fakePkg, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(fakePkg, "scripts", "install.py"), "#!/usr/bin/env python3\n");
    fs.writeFileSync(path.join(fakePkg, "scripts", "install_sources.py"), "");
    const machine = makePodmanMachine("build-host");
    const target: TargetPeerImage = {
      ...makeTarget("localhost/pi-peer:8f00d03ffecf"),
      containerfilePath: path.join(fakePkg, "Containerfile.peer"),
      installPyPath: path.join(fakePkg, "scripts", "install.py"),
      installSourcesPath: path.join(fakePkg, "scripts", "install_sources.py"),
    };
    let buildScript = "";
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        if (script.includes("podman build")) buildScript = script;
        return { exitCode: 0, stdout: JSON.stringify({ block_id: script.includes("podman build") ? "blk-bld" : "blk-chk", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-bld" ? "BUILD_OK=1" : "IMAGE_EXISTS=0" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await syncRemotePodmanImageViaRex(machine, {
      packageRoot: fakePkg,
      resolveTargetImage: async () => target,
      runRex,
    });

    assert.equal(res.ok, true);
    assert.equal(res.method, "remote_build");
    assert.match(buildScript, /podman build --format docker -t 'localhost\/pi-peer:8f00d03ffecf'/);
    assert.match(buildScript, /--build-arg BASE_IMAGE='registry\.fedoraproject\.org\/fedora:45'/);
    assert.match(buildScript, /--build-arg PI_VERSION='1\.11\.0'/);
    assert.match(buildScript, /podman image exists 'localhost\/pi-peer:8f00d03ffecf'/);
  });

  it("fails loud with command, exit code, tail stderr on remote build error", async () => {
    const fakePkg = makeTmpDir("pi-1930-pkg-fail-");
    fs.writeFileSync(path.join(fakePkg, "Containerfile.peer"), "FROM fedora:45\n");
    fs.mkdirSync(path.join(fakePkg, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(fakePkg, "scripts", "install.py"), "#!/usr/bin/env python3\n");
    fs.writeFileSync(path.join(fakePkg, "scripts", "install_sources.py"), "");
    const machine = makePodmanMachine("build-host");
    const target: TargetPeerImage = {
      ...makeTarget("localhost/pi-peer:8f00d03ffecf"),
      containerfilePath: path.join(fakePkg, "Containerfile.peer"),
      installPyPath: path.join(fakePkg, "scripts", "install.py"),
      installSourcesPath: path.join(fakePkg, "scripts", "install_sources.py"),
    };
    const tailError = "FATAL_TAIL_ERROR: no space left on device";
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-err", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 125, stdout: JSON.stringify({ exit_code: 125 }), stderr: tailError };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 125 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: tailError }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await syncRemotePodmanImageViaRex(machine, {
      packageRoot: fakePkg,
      resolveTargetImage: async () => target,
      skipRemoteCheck: true,
      runRex,
    });

    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 125);
    assert.match(res.error, /exit 125/);
    assert.match(res.error, /FATAL_TAIL_ERROR: no space left on device/);
  });

  it("stores per-alias image statuses independently without clobbering sibling aliases", () => {
    const statusDir = makeTmpDir("pi-1930-per-alias-");
    updateRemoteMachineImageStatus(
      "box-a",
      { targetImage: "localhost/pi-peer:aaa111222333", imagePresent: true, syncState: "ready" },
      statusDir,
    );
    updateRemoteMachineImageStatus(
      "box-b",
      { targetImage: "localhost/pi-peer:bbb444555666", imagePresent: false, syncState: "missing" },
      statusDir,
    );
    const loaded = readRemoteMachineImageStatuses(statusDir);
    assert.equal(loaded["box-a"]?.syncState, "ready");
    assert.equal(loaded["box-b"]?.syncState, "missing");
  });

  it("does not trust a sync that a stopped process left behind", (t) => {
    const minutesAgo: Record<string, number> = { "box-a.json": 30, "box-b.json": 90 };
    t.mock.method(fs, "readdirSync", () => Object.keys(minutesAgo).map((name) => ({ name, isFile: () => true })));
    t.mock.method(fs, "readFileSync", (file: string) =>
      JSON.stringify({ syncState: "syncing", lastCheckedAt: new Date(Date.now() - minutesAgo[path.basename(file)]! * 60_000).toISOString() }));
    syncBuiltinESMExports();
    try {
      const loaded = readRemoteMachineImageStatuses("/home/dev/.pi/image-status");
      assert.deepEqual([loaded["box-a"]?.syncState, loaded["box-b"]?.syncState], ["syncing", "error"]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

describe("spawnRemoteSupervisedPeer auto-sync (#1930)", () => {
  it("auto-builds missing target Podman image on remote host before container launch", async () => {
    const tmp = makeTmpDir("pi-1930-spawn-sync-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    const rexScripts: string[] = [];
    let syncedTag = "";
    const runRex: RexRunner = async (_bin, args) => {
      if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        rexScripts.push(script);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: script.includes("REMOTE_HOME") ? "blk-home" : "blk-peer", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-home" ? "REMOTE_HOME=/home/peer" : "" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await spawnRemoteSupervisedPeer({
      cname: "worker-sync",
      project: "demo",
      cwd: tmp,
      machineAlias: "build-host",
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir: tmp,
      remoteMachinesEnabled: true,
      deps: {
        resolveTargetImage: async () => target,
        probeRemoteMachine: async () => ({
          ok: false,
          alias: "build-host",
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: true,
          hubProbeUrl: "http://10.0.0.1:19192/api/health",
          versions: { podman: "podman version 5.4.0" },
          targetImage: target.tag,
          imagePresent: false,
          remoteImages: [],
          errors: [`Remote machine "build-host": required image "${target.tag}" was not found.`],
          latencyMs: 12,
        }),
        syncRemotePodmanImage: async (_m, opts) => {
          syncedTag = opts?.targetImage ?? "";
          return {
            ok: true,
            alias: "build-host",
            targetImage: target.tag,
            method: "remote_build",
            durationMs: 420,
          };
        },
        resolveGitSpec: () => ({
          ok: true,
          spec: { httpsUrl: "https://github.com/org/repo.git", branch: "main", headSha: "abc" },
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
        mintToken: async () => ({ tokenId: "tok-sync-1", token: "raw-token" }),
        upsertSupervision: async () => true,
        revokeToken: async () => true,
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
        rexDeps: { runRex },
      },
    });

    assert.equal(res.ok, true, res.message);
    assert.equal(syncedTag, "localhost/pi-peer:8f00d03ffecf");
    const launchScript = rexScripts.find((s) => s.includes("podman run"));
    assert.ok(launchScript, "expected podman run launch call after auto-build");
    assert.ok(launchScript.includes("'localhost/pi-peer:8f00d03ffecf'"));
  });

  it("aborts remote peer spawn loudly when remote build fails", async () => {
    const tmp = makeTmpDir("pi-1930-spawn-fail-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");

    const res = await spawnRemoteSupervisedPeer({
      cname: "worker-fail",
      project: "demo",
      cwd: tmp,
      machineAlias: "build-host",
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir: tmp,
      remoteMachinesEnabled: true,
      deps: {
        resolveTargetImage: async () => target,
        probeRemoteMachine: async () => ({
          ok: false,
          alias: "build-host",
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: true,
          hubProbeUrl: "http://10.0.0.1:19192/api/health",
          versions: { podman: "podman version 5.4.0" },
          targetImage: target.tag,
          imagePresent: false,
          remoteImages: [],
          errors: ["image missing"],
          latencyMs: 10,
        }),
        syncRemotePodmanImage: async () => ({
          ok: false,
          alias: "build-host",
          targetImage: target.tag,
          method: "remote_build",
          exitCode: 125,
          stderr: "dnf failed",
          error: "Remote build failed (exit 125)\nstderr: dnf failed",
          durationMs: 50,
        }),
      },
    });

    assert.equal(res.ok, false);
    assert.match(res.message, /dnf failed/);
  });
});

describe("machines-handler & pidash-api image state exposure (#1930)", () => {
  it("machines.sync_image RPC updates persisted image status exposed by machines.list", async () => {
    const statusDir = makeTmpDir("pi-1930-handler-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");

    const handler = createMachinesHandler({
      loadMachines: () => [machine],
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadHubToken: () => "pihub_test_token",
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      resolveTargetImage: () => target,
      imageStatusPath: statusDir,
      syncImageFn: async () => ({
        ok: true,
        alias: "build-host",
        targetImage: target.tag,
        method: "remote_build",
        durationMs: 120,
      }),
    });

    const rpcCtx = {
      callerRole: "client" as const,
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const syncResult = (await handler.onRpc!(
      rpcCtx,
      { type: "rpc.request", msgId: "1", domain: "machines", method: "machines.sync_image", params: { alias: "build-host" } },
    )) as any;
    assert.equal(syncResult.ok, true);
    assert.equal(syncResult.targetImage, target.tag);

    const listResult = (await handler.onRpc!(
      rpcCtx,
      { type: "rpc.request", msgId: "2", domain: "machines", method: "machines.list", params: {} },
    )) as any;
    assert.equal(listResult.podmanTargetImage, target.tag);
    assert.equal(listResult.machines[0].imageStatus.targetImage, target.tag);
    assert.equal(listResult.machines[0].imageStatus.imagePresent, true);
    assert.equal(listResult.machines[0].imageStatus.syncState, "ready");
    assert.equal(listResult.machines[0].imageStatus.syncMethod, "remote_build");
  });

  it("collectMachines redacts imageStatus error for remote callers", () => {
    const tmp = makeTmpDir("pi-1930-pidash-");
    const machine = makePodmanMachine("build-host");
    clearSettingsCache();
    assert.equal(updateSetting(tmp, "global", "remote_machines", [machine]).ok, true);
    const persisted: Record<string, RemoteMachineImageStatus> = {
      "build-host": {
        targetImage: "localhost/pi-peer:8f00d03ffecf",
        imagePresent: false,
        remoteImages: ["localhost/pi-peer:old111222333"],
        syncState: "error",
        error: "stderr: /home/secret/path failed",
      },
    };
    const deps = {
      getPort: () => 19190,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      homeDir: tmp,
      resolvePodmanTargetImage: () => "localhost/pi-peer:8f00d03ffecf",
      readRemoteMachineImageStatuses: () => persisted,
    };

    const localView = collectMachines(deps, tmp, { remoteCaller: false });
    assert.equal(localView.podmanTargetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(localView.machines.length, 1);
    assert.equal(localView.machines[0]!.imageStatus?.targetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(localView.machines[0]!.imageStatus?.error, "stderr: /home/secret/path failed");

    const remoteView = collectMachines(deps, tmp, { remoteCaller: true });
    assert.equal(remoteView.podmanTargetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal("hubToken" in remoteView, false);
    assert.equal(remoteView.machines[0]!.imageStatus?.targetImage, "localhost/pi-peer:8f00d03ffecf");
    assert.equal(remoteView.machines[0]!.imageStatus?.error, undefined);
  });

  it("late probe does not overwrite a newer completed sync status", async () => {
    const statusDir = makeTmpDir("pi-1930-late-probe-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });

    const handler = createMachinesHandler({
      loadMachines: () => [machine],
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadHubToken: () => "pihub_test_token",
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      resolveTargetImage: () => target,
      imageStatusPath: statusDir,
      probeMachineFn: async () => {
        await probeGate;
        return {
          ok: false,
          alias: "build-host",
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: true,
          hubProbeUrl: "http://10.0.0.1:19192/api/health",
          versions: { podman: "podman version 5.4.0" },
          targetImage: target.tag,
          imagePresent: false,
          remoteImages: [],
          errors: ["image missing"],
          latencyMs: 25,
        };
      },
      syncImageFn: async () => ({
        ok: true,
        alias: "build-host",
        targetImage: target.tag,
        method: "remote_build",
        durationMs: 80,
      }),
    });

    const rpcCtx = {
      callerRole: "client" as const,
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const probePromise = handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "probe-1",
      domain: "machines",
      method: "machines.probe",
      params: { alias: "build-host" },
    });
    await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-1",
      domain: "machines",
      method: "machines.sync_image",
      params: { alias: "build-host" },
    });
    releaseProbe();
    await probePromise;

    const persisted = readRemoteMachineImageStatuses(statusDir);
    assert.equal(persisted["build-host"]?.syncState, "ready");
    assert.equal(persisted["build-host"]?.imagePresent, true);
  });

  it("deduplicates concurrent machines.sync_image calls per alias", async () => {
    const statusDir = makeTmpDir("pi-1930-dedup-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    let syncInvocations = 0;
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((r) => {
      releaseSync = r;
    });

    const handler = createMachinesHandler({
      loadMachines: () => [machine],
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadHubToken: () => "pihub_test_token",
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      resolveTargetImage: () => target,
      imageStatusPath: statusDir,
      syncImageFn: async () => {
        syncInvocations += 1;
        await syncGate;
        return {
          ok: true,
          alias: "build-host",
          targetImage: target.tag,
          method: "remote_build",
          durationMs: 40,
        };
      },
    });

    const rpcCtx = {
      callerRole: "client" as const,
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const p1 = handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "s1",
      domain: "machines",
      method: "machines.sync_image",
      params: { alias: "build-host" },
    });
    const p2 = handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "s2",
      domain: "machines",
      method: "machines.sync_image",
      params: { alias: "build-host" },
    });
    releaseSync();
    const [r1, r2] = (await Promise.all([p1, p2])) as any[];
    assert.equal(syncInvocations, 1);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
  });

  it("machines.list resolves target image tag once per request", async () => {
    const statusDir = makeTmpDir("pi-1930-once-");
    const machine = makePodmanMachine("build-host");
    const target = makeTarget("localhost/pi-peer:8f00d03ffecf");
    let resolveCount = 0;

    const handler = createMachinesHandler({
      loadMachines: () => [machine],
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadHubToken: () => "pihub_test_token",
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      imageStatusPath: statusDir,
      resolveTargetImage: () => {
        resolveCount += 1;
        return target;
      },
    });

    await handler.onRpc!(
      {
        callerRole: "client",
        remoteCaller: false,
        isLoopback: true,
        broadcastEvent: () => {},
        callPeerRpc: async () => { throw new Error("unused"); },
        forwardToPeer: async () => { throw new Error("unused"); },
      },
      { type: "rpc.request", msgId: "list-once", domain: "machines", method: "machines.list", params: {} },
    );
    assert.equal(resolveCount, 1);
  });
});
