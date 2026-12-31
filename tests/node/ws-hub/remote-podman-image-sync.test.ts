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
  mintRemoteMachineToken,
  readRemoteMachineImageStatuses,
  updateRemoteMachineImageStatus,
  type RemoteMachineImageStatus,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  syncRemotePodmanImageViaRex,
} from "../../../extensions/shared/rex-remote.ts";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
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

describe("remote Podman content-hashed image resolution (#1930)", () => {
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

describe("machines-handler & pidash-api image state exposure (#1930)", () => {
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
});
