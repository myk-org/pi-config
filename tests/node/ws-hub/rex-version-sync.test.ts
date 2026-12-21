import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.ts";
import {
  mintRemoteMachineToken,
  type RemoteMachineRecord,
  type RemoteMachineRexStatus,
  type SyncRemoteRexResult,
} from "../../../extensions/shared/remote-machines.ts";
import {
  inferRexReleaseChannel,
  normalizeRexVersion,
  probeRexBothEnds,
  syncRemoteRexViaRex,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import { WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT } from "../../../extensions/shared/ws-hub-protocol.ts";
import { formatComsMachinesPlainText } from "../../../extensions/coms/coms-machines-ui.ts";
import { createSessionsHandler } from "../../../scripts/ws-hub/sessions-handler.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import type { WsHubEventInput, WsHubRpcContext } from "../../../scripts/ws-hub/hub.ts";
import { collectMachines } from "../../../scripts/pidash-api.ts";
import { checkArchitecture } from "../../../scripts/check-architecture.mjs";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";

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

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias: "mediaserver",
    host: "192.168.10.44",
    port: 22,
    user: "myakove",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash,
    createdAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeRpcCtx(
  overrides: Partial<WsHubRpcContext> = {},
  broadcasts: WsHubEventInput[] = [],
): WsHubRpcContext {
  return {
    callerRole: "client",
    remoteCaller: false,
    isLoopback: true,
    token: null,
    remoteMachine: null,
    broadcastEvent: (ev) => broadcasts.push(ev),
    callPeerRpc: async () => {
      throw new Error("not implemented");
    },
    forwardToPeer: async () => {
      throw new Error("not implemented");
    },
    ...overrides,
  };
}

/**
 * Helper to create a scripted mock RexRunner for `syncRemoteRexViaRex()` tests.
 * Captures every executed remote `/bin/sh -c <script>` and supports staged `whoami` responses.
 */
function createScriptedRexRunner(cfg: {
  localVersionStdout?: string;
  localNotFound?: boolean;
  whoamiQueue: Array<{ ok: boolean; version?: string; apiRev?: number; stderr?: string }>;
  inspectOutput?: string;
  upgradeHandler?: (script: string) => { exitCode: number; captureStdout: string; stderr?: string };
  restartHandler?: (script: string) => { exitCode: number; stderr?: string };
}): { runRex: RexRunner; scripts: Array<{ label: string; script: string }> } {
  const scripts: Array<{ label: string; script: string }> = [];
  const blockOutputs = new Map<string, string>();
  let whoamiIdx = 0;
  let blockSeq = 0;

  const runRex: RexRunner = async (_bin, args) => {
    if (args[0] === "version") {
      if (cfg.localNotFound) {
        return { exitCode: 127, stdout: "", stderr: "spawn rex ENOENT", notFound: true };
      }
      return { exitCode: 0, stdout: cfg.localVersionStdout ?? "rex 1.1.0-preview.1\n", stderr: "" };
    }
    if (args.includes("whoami")) {
      const item = cfg.whoamiQueue[Math.min(whoamiIdx, cfg.whoamiQueue.length - 1)]!;
      whoamiIdx++;
      if (!item.ok) {
        return { exitCode: 1, stdout: "", stderr: item.stderr ?? "remote rex unreachable" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          rex_version: item.version ?? "1.0.1",
          api_revision: item.apiRev ?? 31,
          instance_id: "srv-1",
        }),
        stderr: "",
      };
    }
    if (args.includes("run")) {
      const labelIdx = args.indexOf("--label");
      const label = labelIdx >= 0 ? (args[labelIdx + 1] ?? "") : "";
      const dashDashIdx = args.indexOf("--");
      const script = dashDashIdx >= 0 ? (args[dashDashIdx + 3] ?? "") : "";
      scripts.push({ label, script });
      const blockId = `block:${++blockSeq}`;
      if (label.startsWith("rex-inspect-")) {
        blockOutputs.set(blockId, cfg.inspectOutput ?? "");
        return { exitCode: 0, stdout: JSON.stringify({ block_ids: [blockId] }), stderr: "" };
      }
      if (label.startsWith("rex-upgrade-")) {
        const up = cfg.upgradeHandler
          ? cfg.upgradeHandler(script)
          : { exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" };
        blockOutputs.set(blockId, up.captureStdout);
        return {
          exitCode: up.exitCode,
          stdout: JSON.stringify({ block_ids: [blockId] }),
          stderr: up.stderr ?? "",
        };
      }
      if (label.startsWith("rex-restart-")) {
        const rs = cfg.restartHandler ? cfg.restartHandler(script) : { exitCode: 0 };
        return {
          exitCode: rs.exitCode,
          stdout: JSON.stringify({ block_ids: [blockId] }),
          stderr: rs.stderr ?? "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ block_ids: [blockId] }), stderr: "" };
    }
    if (args.includes("capture")) {
      const bIdx = args.indexOf("-b");
      const blockId = bIdx >= 0 ? (args[bIdx + 1] ?? "") : "";
      return { exitCode: 0, stdout: blockOutputs.get(blockId) ?? "", stderr: "" };
    }
    if (args.includes("block") && args.includes("close")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected args: ${args.join(" ")}` };
  };

  return { runRex, scripts };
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

describe("normalizeRexVersion & inferRexReleaseChannel", () => {
  it("strips leading 'rex ' prefix, trims whitespace, and handles multi-line output", () => {
    assert.equal(normalizeRexVersion("rex 1.0.1"), "1.0.1");
    assert.equal(normalizeRexVersion("  REX   1.1.0-preview.1 \ncommit: abc123 "), "1.1.0-preview.1");
    assert.equal(normalizeRexVersion("1.2.0-snapshot.20261221"), "1.2.0-snapshot.20261221");
    assert.equal(normalizeRexVersion(""), null);
    assert.equal(normalizeRexVersion("   "), null);
    assert.equal(normalizeRexVersion("rex   "), null);
    assert.equal(normalizeRexVersion(null), null);
    assert.equal(normalizeRexVersion(undefined), null);
  });

  it("infers stable, preview, and snapshot release channels accurately", () => {
    assert.equal(inferRexReleaseChannel("rex 1.1.0-preview.1"), "preview");
    assert.equal(inferRexReleaseChannel("1.2.0-snapshot.42"), "snapshot");
    assert.equal(inferRexReleaseChannel("rex 1.0.1"), "stable");
    assert.equal(inferRexReleaseChannel(null), "stable");
    assert.equal(inferRexReleaseChannel(undefined), "stable");
  });
});

describe("probeRexBothEnds version mismatch detection", () => {
  it("marks ok: false with versionMismatch: true, channel, and structured userAction when local and remote versions differ", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.1.0-preview.1\n", stderr: "" };
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.localOk, true);
    assert.equal(res.remoteOk, true);
    assert.equal(res.missing, "none");
    assert.equal(res.versionMismatch, true);
    assert.equal(res.localNormalizedVersion, "1.1.0-preview.1");
    assert.equal(res.remoteNormalizedVersion, "1.0.1");
    assert.equal(res.channel, "preview");
    assert.match(res.error ?? "", /1\.1\.0-preview\.1/);
    assert.match(res.error ?? "", /1\.0\.1/);
    assert.ok(res.userAction);
    assert.equal(res.userAction!.reason, "version_mismatch");
    assert.ok(res.userAction!.steps.length >= 2);
    assert.match(res.userAction!.command, /rex server install --channel preview ssh:\/\/myakove@192\.168\.10\.44/);
  });

  it("marks ok: true with versionMismatch: false when normalized versions match", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.1.0-preview.1\n", stderr: "" };
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ rex_version: "1.1.0-preview.1", api_revision: 57 }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.versionMismatch, false);
    assert.equal(res.localNormalizedVersion, "1.1.0-preview.1");
    assert.equal(res.remoteNormalizedVersion, "1.1.0-preview.1");
    assert.equal(res.channel, "preview");
    assert.equal(res.userAction, null);
    assert.equal(res.error, null);
  });
});

describe("syncRemoteRexViaRex outcomes", () => {
  it("returns up_to_date immediately when versions already match (even with active peers)", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.1.0-preview.1", apiRev: 57 }],
    });
    const res = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: ["worker-1"], pollIntervalMs: 0 },
      { runRex },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, "up_to_date");
    assert.equal(res.reason, "up_to_date");
    assert.equal(res.restarted, false);
    assert.equal(scripts.length, 0);
  });

  it("upgrades user-local ~/.local/bin/rex via mktemp installer (no curl|bash), restarts rex.service, and polls until match", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: false, stderr: "restarting" },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/home/myakove/.local/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=1",
        "PKG_KIND=none",
        "PKG_MGR=dnf",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" }),
    });

    const res = await syncRemoteRexViaRex(
      machine,
      { pollIntervalMs: 0, restartPollTimeoutMs: 5_000 },
      { runRex },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.reason, "synced");
    assert.equal(res.installKind, "user_local");
    assert.equal(res.restarted, true);
    assert.equal(res.remoteVersionBefore, "1.0.1");
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.1");
    assert.equal(res.channel, "preview");

    const upgradeScript = scripts.find((s) => s.label.startsWith("rex-upgrade-"))?.script ?? "";
    assert.match(upgradeScript, /mktemp/);
    assert.match(upgradeScript, /rm -f -- "\$TMP"/);
    assert.match(upgradeScript, /sh "\$TMP" --user --channel 'preview'/);
    assert.equal(/curl[^;\n]*\|\s*(?:ba)?sh/.test(upgradeScript), false, "must never pipe curl to sh/bash");

    const restartScript = scripts.find((s) => s.label.startsWith("rex-restart-"))?.script ?? "";
    assert.equal(restartScript, "systemctl --user restart --no-block rex.service");
  });

  it("upgrades RPM system package via passwordless sudo dnf (same channel) and restarts rex.service", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.2", apiRev: 32 },
      ],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/usr/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=0",
        "PKG_KIND=rpm",
        "PKG_MGR=dnf",
        "IS_ROOT=0",
        "SUDO_NOPASS=1",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.2\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "rpm");
    assert.equal(res.restarted, true);
    assert.equal(res.remoteVersionAfter, "1.0.2");

    const upgradeScript = scripts.find((s) => s.label.startsWith("rex-upgrade-"))?.script ?? "";
    assert.match(upgradeScript, /sudo -n dnf upgrade -y --refresh rex/);
    const restartScript = scripts.find((s) => s.label.startsWith("rex-restart-"))?.script ?? "";
    assert.equal(restartScript, "systemctl --user restart --no-block rex.service");
  });

  it("upgrades RPM system package across channels (stable -> preview) via mktemp installer + sudo -n sh when passwordless sudo succeeds", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/usr/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=0",
        "PKG_KIND=rpm",
        "PKG_MGR=dnf",
        "IS_ROOT=0",
        "SUDO_NOPASS=1",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "rpm");
    assert.equal(res.channel, "preview");

    const upgradeScript = scripts.find((s) => s.label.startsWith("rex-upgrade-"))?.script ?? "";
    assert.match(upgradeScript, /mktemp/);
    assert.match(upgradeScript, /sudo -n sh "\$TMP" --channel 'preview'/);
    assert.equal(/curl[^;\n]*\|\s*(?:ba)?sh/.test(upgradeScript), false);
  });

  it("upgrades DEB system package via passwordless sudo apt-get and falls back to systemd-run --user --no-block when rex.service is inactive", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.2", apiRev: 32 },
      ],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/usr/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=0",
        "PKG_KIND=deb",
        "PKG_MGR=apt-get",
        "IS_ROOT=0",
        "SUDO_NOPASS=1",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=0",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.2\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "deb");
    assert.equal(res.restarted, true);

    const upgradeScript = scripts.find((s) => s.label.startsWith("rex-upgrade-"))?.script ?? "";
    assert.match(upgradeScript, /sudo -n apt-get update/);
    assert.match(upgradeScript, /sudo -n apt-get install -y rex/);
    const restartScript = scripts.find((s) => s.label.startsWith("rex-restart-"))?.script ?? "";
    assert.equal(restartScript, "systemd-run --user --no-block sh -c 'rex server stop && rex server start'");
  });

  it("returns user_action_required (sudo_password_required) when system RPM package lacks passwordless sudo", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/usr/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=0",
        "PKG_KIND=rpm",
        "PKG_MGR=dnf",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "sudo_password_required");
    assert.equal(res.installKind, "rpm");
    assert.equal(res.restarted, false);
    assert.ok(res.userAction);
    assert.equal(res.userAction!.reason, "sudo_password_required");
    assert.ok(res.userAction!.steps.length >= 3);
    assert.equal(
      res.userAction!.command,
      "sudo dnf upgrade -y --refresh rex && systemctl --user restart --no-block rex.service",
    );
    assert.equal(scripts.filter((s) => s.label.startsWith("rex-upgrade-")).length, 0);
  });

  it("blocks with restart_required (active_peers) listing peer names when forceRestart is false, and succeeds when forceRestart: true", async () => {
    const machine = makeMachine();
    const firstRun = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
    });

    const blocked = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: ["peer-alpha", "peer-beta"], forceRestart: false, pollIntervalMs: 0 },
      { runRex: firstRun.runRex },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "restart_required");
    assert.equal(blocked.reason, "active_peers");
    assert.deepEqual(blocked.activePeers, ["peer-alpha", "peer-beta"]);
    assert.equal(blocked.restarted, false);
    assert.equal(firstRun.scripts.length, 0, "must not mutate remote host when blocked by active peers");
    assert.ok(blocked.userAction);
    assert.match(blocked.userAction!.summary, /peer-alpha, peer-beta/);
    assert.match(blocked.userAction!.summary, /cleanup_rex_podman/);

    const forcedRun = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/home/myakove/.local/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=1",
        "PKG_KIND=none",
        "PKG_MGR=none",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" }),
    });

    const forced = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: ["peer-alpha", "peer-beta"], forceRestart: true, pollIntervalMs: 0 },
      { runRex: forcedRun.runRex },
    );
    assert.equal(forced.ok, true);
    assert.equal(forced.status, "synced");
    assert.equal(forced.restarted, true);
  });

  it("returns restart_required (manual_restart_required) on non-systemd host after binary upgraded on disk", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/home/myakove/.local/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=1",
        "PKG_KIND=none",
        "PKG_MGR=none",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=0",
        "REX_SERVICE_ACTIVE=0",
        "HAS_SYSTEMD_RUN=0",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "restart_required");
    assert.equal(res.reason, "manual_restart_required");
    assert.equal(res.restarted, false);
    assert.ok(res.userAction);
    assert.equal(res.userAction!.command, "rex server stop && rex server start");
    assert.equal(scripts.filter((s) => s.label.startsWith("rex-restart-")).length, 0);
  });

  it("aborts before restarting when post-upgrade on-disk rex version still mismatches local version", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/home/myakove/.local/bin/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=1",
        "PKG_KIND=none",
        "PKG_MGR=none",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=1",
        "REX_SERVICE_ACTIVE=1",
        "HAS_SYSTEMD_RUN=1",
        "HAS_DOWNLOADER=curl",
      ].join("\n"),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.1\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "version_still_mismatched");
    assert.equal(res.restarted, false);
    assert.equal(scripts.filter((s) => s.label.startsWith("rex-restart-")).length, 0);
  });

  it("returns user_action_required (unsupported_platform) when install kind is unknown", async () => {
    const machine = makeMachine();
    const { runRex, scripts } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: [
        "OS=Linux",
        "ARCH=x86_64",
        "REX_BIN=/opt/custom/rex",
        "REX_DISK_VER=rex 1.0.1",
        "IS_USER_LOCAL=0",
        "PKG_KIND=none",
        "PKG_MGR=none",
        "IS_ROOT=0",
        "SUDO_NOPASS=0",
        "HAS_SYSTEMCTL=0",
        "REX_SERVICE_ACTIVE=0",
        "HAS_SYSTEMD_RUN=0",
        "HAS_DOWNLOADER=none",
      ].join("\n"),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "unsupported_platform");
    assert.ok(res.userAction);
    assert.equal(res.userAction!.reason, "unsupported_platform");
    assert.equal(scripts.filter((s) => s.label.startsWith("rex-upgrade-")).length, 0);
  });
});

describe("ws-hub machines.sync_rex RPC", () => {
  it("enforces remote_machines_enabled and trusted caller, passes active supervised peers, refreshes cache, and broadcasts event", async () => {
    const machine = makeMachine({ alias: "mediaserver" });
    const sessionsHandler = createSessionsHandler();
    const nowIso = new Date().toISOString();
    // Register one active supervised remote peer on mediaserver, one unsupervised remote session, and one supervised peer on another machine
    sessionsHandler.onPeerHello!({
      sessionId: "sid-sup-1",
      project: "proj",
      cwd: "/tmp/proj",
      cname: "feat-worker-1",
      machine: "mediaserver",
      remote: true,
      backend: "podman",
      supervised: true,
      status: "idle",
      capabilities: ["session", "coms"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
    });
    sessionsHandler.onPeerHello!({
      sessionId: "sid-interactive-remote",
      project: "proj",
      cwd: "/tmp/proj",
      cname: "interactive-user",
      machine: "mediaserver",
      remote: true,
      backend: "podman",
      supervised: false,
      status: "idle",
      capabilities: ["session", "coms"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
    });
    sessionsHandler.onPeerHello!({
      sessionId: "sid-other-machine",
      project: "proj",
      cwd: "/tmp/proj",
      cname: "other-peer",
      machine: "gpu-box",
      remote: true,
      backend: "podman",
      supervised: true,
      status: "idle",
      capabilities: ["session", "coms"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
    });

    let enabled = false;
    const receivedSyncCalls: Array<{ alias: string; activePeerNames?: readonly string[]; forceRestart?: boolean }> = [];
    const handler = createMachinesHandler({
      sessionsHandler,
      loadMachines: () => [machine],
      isEnabled: () => enabled,
      syncRexFn: async (m, syncOpts): Promise<SyncRemoteRexResult> => {
        receivedSyncCalls.push({
          alias: m.alias,
          activePeerNames: syncOpts?.activePeerNames,
          forceRestart: syncOpts?.forceRestart,
        });
        if ((syncOpts?.activePeerNames?.length ?? 0) > 0 && !syncOpts?.forceRestart) {
          return {
            ok: false,
            alias: m.alias,
            target: `ssh://${m.user}@${m.host}`,
            status: "restart_required",
            reason: "active_peers",
            localVersion: "1.1.0-preview.1",
            remoteVersionBefore: "1.0.1",
            remoteVersionAfter: "1.0.1",
            channel: "preview",
            restarted: false,
            activePeers: [...(syncOpts?.activePeerNames ?? [])],
            userAction: {
              title: "Active supervised peers",
              reason: "active_peers",
              summary: "Stop peers or force restart",
              steps: ["Stop feat-worker-1"],
              command: "rex server install --channel preview ssh://myakove@192.168.10.44",
            },
            error: "Active supervised peers running",
            durationMs: 12,
          };
        }
        return {
          ok: true,
          alias: m.alias,
          target: `ssh://${m.user}@${m.host}`,
          status: "synced",
          reason: "synced",
          localVersion: "1.1.0-preview.1",
          remoteVersionBefore: "1.0.1",
          remoteVersionAfter: "1.1.0-preview.1",
          channel: "preview",
          restarted: true,
          userAction: null,
          error: null,
          durationMs: 25,
        };
      },
    });

    // Disabled check
    await assert.rejects(
      async () =>
        await handler.onRpc!(makeRpcCtx(), {
          type: "rpc.request",
          msgId: "1",
          domain: "machines",
          method: "machines.sync_rex",
          params: { alias: "mediaserver" },
        }),
      (err: any) => err?.code === "disabled",
    );

    enabled = true;

    // Untrusted remote machine caller check
    await assert.rejects(
      async () =>
        await handler.onRpc!(
          makeRpcCtx({
            callerRole: "peer",
            remoteCaller: true,
            isLoopback: false,
            remoteMachine: { alias: "mediaserver", host: machine.host, backend: "podman" },
          }),
          {
            type: "rpc.request",
            msgId: "2",
            domain: "machines",
            method: "machines.sync_rex",
            params: { alias: "mediaserver" },
          },
        ),
      (err: any) => err?.code === "forbidden",
    );

    // Trusted caller without forceRestart -> receives ONLY supervised peer on mediaserver ("feat-worker-1")
    const broadcasts1: WsHubEventInput[] = [];
    const res1 = (await handler.onRpc!(makeRpcCtx({}, broadcasts1), {
      type: "rpc.request",
      msgId: "3",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver" },
    })) as SyncRemoteRexResult;
    assert.equal(res1.status, "restart_required");
    assert.equal(res1.reason, "active_peers");
    assert.deepEqual(receivedSyncCalls[0]?.activePeerNames, ["feat-worker-1"]);
    assert.equal(receivedSyncCalls[0]?.forceRestart, false);
    assert.equal(broadcasts1.length, 1);
    assert.equal(broadcasts1[0]!.event, WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT);
    assert.equal(broadcasts1[0]!.filterForClient?.({ remoteCaller: true, isLoopback: false }), "drop");
    assert.equal(broadcasts1[0]!.filterForClient?.({ remoteCaller: false, isLoopback: true }), "full");

    // Trusted caller with forceRestart: true -> succeeds and updates cached rexStatus in machines.list
    const broadcasts2: WsHubEventInput[] = [];
    const res2 = (await handler.onRpc!(makeRpcCtx({}, broadcasts2), {
      type: "rpc.request",
      msgId: "4",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver", forceRestart: true },
    })) as SyncRemoteRexResult;
    assert.equal(res2.ok, true);
    assert.equal(res2.status, "synced");
    assert.equal(receivedSyncCalls[1]?.forceRestart, true);
    assert.equal(broadcasts2.length, 1);

    const localList = handler.listMachines({ remoteCaller: false });
    assert.equal(localList[0]?.rexStatus?.ok, true);
    assert.equal(localList[0]?.rexStatus?.versionMismatch, false);

    const remoteList = handler.listMachines({ remoteCaller: true });
    assert.equal(remoteList[0]?.rexStatus, undefined);
  });
});

describe("PiDash GET /api/machines exposure & /coms-machines plain text", () => {
  it("exposes versionMismatch, channel, and userAction for local callers and omits them for remote callers", () => {
    const root = makeTempDir("pi-1956-api-");
    const homeDir = path.join(root, "home");
    const agentDir = path.join(homeDir, ".pi", "agent");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    setTempEnv("HOME", homeDir);
    setTempEnv("PI_CODING_AGENT_DIR", agentDir);
    setTempEnv("PI_CONFIG_DIR", path.join(homeDir, ".pi"));
    clearSettingsCache();

    const machine = makeMachine({ alias: "mediaserver" });
    updateSetting(repoDir, "global", "remote_machines_enabled", true);
    updateSetting(repoDir, "global", "remote_machines", [machine]);

    const mismatchStatus: RemoteMachineRexStatus = {
      ok: false,
      target: "ssh://myakove@192.168.10.44",
      localOk: true,
      remoteOk: true,
      missing: "none",
      localVersion: "rex 1.1.0-preview.1",
      remoteVersion: "1.0.1",
      localNormalizedVersion: "1.1.0-preview.1",
      remoteNormalizedVersion: "1.0.1",
      versionMismatch: true,
      channel: "preview",
      userAction: {
        title: "Rex version mismatch (local 1.1.0-preview.1 vs remote 1.0.1)",
        reason: "version_mismatch",
        summary: "Upgrade remote Rex.",
        steps: ["Click Sync Rex", "Verify with whoami --json"],
        command: "rex server install --channel preview ssh://myakove@192.168.10.44",
      },
      apiRev: 31,
      error: "Rex version mismatch",
    };

    const deps = {
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getLiveCrons: () => [],
      getRexStatus: () => ({
        local: { ok: true, version: "rex 1.1.0-preview.1" },
        machines: { mediaserver: mismatchStatus },
      }),
      homeDir,
    };

    const localView = collectMachines(deps, repoDir, { remoteCaller: false });
    assert.equal(localView.machines.length, 1);
    const localM = localView.machines[0]!;
    assert.equal(localM.versionMismatch, true);
    assert.equal(localM.channel, "preview");
    assert.equal(localM.userAction?.command, "rex server install --channel preview ssh://myakove@192.168.10.44");
    assert.equal(localM.rexStatus?.versionMismatch, true);

    const remoteView = collectMachines(deps, repoDir, { remoteCaller: true });
    assert.equal(remoteView.machines.length, 1);
    const remoteM = remoteView.machines[0]!;
    assert.equal(remoteM.versionMismatch, undefined);
    assert.equal(remoteM.channel, undefined);
    assert.equal(remoteM.userAction, undefined);
    assert.equal(remoteM.rexStatus, undefined);

    const plainText = formatComsMachinesPlainText([
      { ...localM, rexStatus: mismatchStatus },
    ]);
    assert.match(plainText, /rex:mismatch \(1\.1\.0-preview\.1!=1\.0\.1\)/);
    assert.match(plainText, /rex server install --channel preview ssh:\/\/myakove@192\.168\.10\.44/);
  });

  it("passes architecture boundary check with zero remote-machines-no-ssh-spawn violations", () => {
    const res = checkArchitecture(process.cwd());
    assert.equal(
      res.violations.some((v: any) => v.rule === "remote-machines-no-ssh-spawn"),
      false,
      `Unexpected remote-machines-no-ssh-spawn violations: ${JSON.stringify(res.violations)}`,
    );
  });
});
