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
  DEFAULT_REX_SYNC_RPC_TIMEOUT_MS,
  evaluateRexApiCompatibility,
  inferRexReleaseChannel,
  normalizeRexVersion,
  parseRexVersionOutput,
  probeLocalRex,
  probeRexBothEnds,
  syncRemoteRexViaRex,
  type RexBothEndsProbeResult,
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

function makeInspectOutput(overrides: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    OS: "Linux",
    ARCH: "x86_64",
    REX_BIN: "/home/myakove/.local/bin/rex",
    REX_REAL_BIN: "/home/myakove/.local/bin/rex",
    REX_DISK_VER: "rex 1.0.1",
    IS_USER_LOCAL: "1",
    PKG_KIND: "none",
    PKG_MGR: "dnf",
    IS_ROOT: "0",
    SUDO_NOPASS: "0",
    HAS_SYSTEMCTL: "1",
    REX_SERVICE_ACTIVE: "1",
    HAS_SYSTEMD_RUN: "1",
    HAS_DOWNLOADER: "curl",
    ...overrides,
  };
  return Object.entries(base)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/**
 * Helper to simulate a remote Rex host for `syncRemoteRexViaRex()` tests.
 * Tracks observable host mutations (upgraded / restarted) and executed scripts.
 */
function createScriptedRexRunner(cfg: {
  localVersionStdout?: string;
  localNotFound?: boolean;
  whoamiQueue: Array<{
    ok: boolean;
    version?: string;
    apiRev?: number;
    sessionCount?: number;
    stderr?: string;
  }>;
  inspectOutput?: string;
  upgradeHandler?: (script: string) => { exitCode: number; captureStdout: string; stderr?: string };
  restartHandler?: (script: string) => { exitCode: number; stderr?: string };
}): {
  runRex: RexRunner;
  state: {
    inspectRan: boolean;
    upgradeRan: boolean;
    restartRan: boolean;
    upgradeScript: string;
    restartScript: string;
  };
} {
  const state = {
    inspectRan: false,
    upgradeRan: false,
    restartRan: false,
    upgradeScript: "",
    restartScript: "",
  };
  const blockOutputs = new Map<string, string>();
  const blockExitCodes = new Map<string, number>();
  const blockStderrs = new Map<string, string>();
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
          ...(item.sessionCount !== undefined ? { session_count: item.sessionCount } : {}),
        }),
        stderr: "",
      };
    }
    if (args.includes("session.list")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }),
        stderr: "",
      };
    }
    if (args.includes("session.new_block")) {
      const payload = JSON.parse(args[args.length - 1] ?? "{}") as {
        label?: string;
        options?: { command?: string[] };
      };
      const label = payload.label ?? "";
      const script = payload.options?.command?.[2] ?? "";
      const blockId = `block:${++blockSeq}`;
      if (label.startsWith("rex-inspect-")) {
        state.inspectRan = true;
        blockOutputs.set(blockId, cfg.inspectOutput ?? makeInspectOutput());
        blockExitCodes.set(blockId, 0);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
      }
      if (label.startsWith("rex-upgrade-")) {
        state.upgradeRan = true;
        state.upgradeScript = script;
        const up = cfg.upgradeHandler
          ? cfg.upgradeHandler(script)
          : { exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\n" };
        blockOutputs.set(blockId, up.captureStdout);
        blockExitCodes.set(blockId, up.exitCode);
        if (up.stderr) blockStderrs.set(blockId, up.stderr);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
      }
      if (label.startsWith("rex-restart-")) {
        state.restartRan = true;
        state.restartScript = script;
        const rs = cfg.restartHandler ? cfg.restartHandler(script) : { exitCode: 0 };
        blockExitCodes.set(blockId, rs.exitCode);
        if (rs.stderr) blockStderrs.set(blockId, rs.stderr);
        return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
      }
      blockExitCodes.set(blockId, 0);
      return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
    }
    if (args.includes("wait")) {
      const waitIdx = args.indexOf("wait");
      const blockId = args[waitIdx + 1] === "-s" ? (args[waitIdx + 3] ?? "") : (args[waitIdx + 1] ?? "");
      const code = blockExitCodes.get(blockId) ?? 0;
      const err = blockStderrs.get(blockId) ?? "";
      return { exitCode: code, stdout: JSON.stringify({ exit_code: code }), stderr: err };
    }
    if (args.includes("block.method")) {
      const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
      const blockId = payload.block_id ?? "";
      if (payload.method === "process") {
        const code = blockExitCodes.get(blockId) ?? 0;
        return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: code } }), stderr: "" };
      }
      if (payload.method === "format") {
        return { exitCode: 0, stdout: JSON.stringify({ content: blockOutputs.get(blockId) ?? "" }), stderr: "" };
      }
    }
    if (args.includes("block.close")) {
      return { exitCode: 0, stdout: JSON.stringify({ block_id: "block:0", revision: 0 }), stderr: "" };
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

  return { runRex, state };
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

describe("normalizeRexVersion", () => {
  it("strips leading 'rex ' prefix, trims whitespace, and parses first line only", () => {
    assert.equal(normalizeRexVersion("rex 1.0.1"), "1.0.1");
    assert.equal(normalizeRexVersion("  REX   1.1.0-preview.1 \ncommit: abc123 "), "1.1.0-preview.1");
    assert.equal(normalizeRexVersion("1.2.0-snapshot.20261221"), "1.2.0-snapshot.20261221");
  });

  it("returns null for empty, whitespace-only, or prefix-only values", () => {
    assert.equal(normalizeRexVersion(""), null);
    assert.equal(normalizeRexVersion("   "), null);
    assert.equal(normalizeRexVersion("rex   "), null);
    assert.equal(normalizeRexVersion(null), null);
    assert.equal(normalizeRexVersion(undefined), null);
  });
});

describe("inferRexReleaseChannel", () => {
  it("classifies preview, snapshot, and stable versions", () => {
    assert.equal(inferRexReleaseChannel("rex 1.1.0-preview.1"), "preview");
    assert.equal(inferRexReleaseChannel("1.2.0-snapshot.42"), "snapshot");
    assert.equal(inferRexReleaseChannel("rex 1.0.1"), "stable");
    assert.equal(inferRexReleaseChannel(null), "stable");
    assert.equal(inferRexReleaseChannel(undefined), "stable");
  });
});

describe("parseRexVersionOutput", () => {
  it("parses live rex 1.1.0-preview.1 version metadata", () => {
    const stdout = [
      "rex 1.1.0-preview.1",
      "commit: 02a71f8d80f447056db11c4e078819b9c95f2077", // pragma: allowlist secret
      "built: 2026-12-18T21:05:53Z",
      "api: revision 57 (supports 0 to 57)",
      "",
    ].join("\n");
    assert.deepEqual(parseRexVersionOutput(stdout), {
      version: "rex 1.1.0-preview.1",
      normalizedVersion: "1.1.0-preview.1",
      apiRev: 57,
      supportedApiMin: 0,
      supportedApiMax: 57,
    });
  });

  it("parses live rex 1.1.0-preview.2 version metadata", () => {
    const stdout = [
      "rex 1.1.0-preview.2",
      "commit: be7e4dfeaaa349aba882553a7f6ea50d7ee983e2", // pragma: allowlist secret
      "built: 2026-12-21T20:13:02Z",
      "api: revision 64 (supports 0 to 64)",
      "",
    ].join("\n");
    assert.deepEqual(parseRexVersionOutput(stdout), {
      version: "rex 1.1.0-preview.2",
      normalizedVersion: "1.1.0-preview.2",
      apiRev: 64,
      supportedApiMin: 0,
      supportedApiMax: 64,
    });
  });

  it("returns null API fields when the api line is omitted", () => {
    assert.deepEqual(parseRexVersionOutput("rex 1.0.1\n"), {
      version: "rex 1.0.1",
      normalizedVersion: "1.0.1",
      apiRev: null,
      supportedApiMin: null,
      supportedApiMax: null,
    });
  });

  it("ignores inverted supported API ranges", () => {
    const inverted = parseRexVersionOutput("rex 1.1.0-preview.1\napi: revision 57 (supports 60 to 10)\n");
    assert.equal(inverted.version, "rex 1.1.0-preview.1");
    assert.equal(inverted.normalizedVersion, "1.1.0-preview.1");
    assert.equal(inverted.apiRev, 57);
    assert.equal(inverted.supportedApiMin, null);
    assert.equal(inverted.supportedApiMax, null);
  });
});

describe("evaluateRexApiCompatibility", () => {
  it("classifies remote API revisions against local supported bounds", () => {
    const cases: Array<
      [{ supportedApiMin: number | null; supportedApiMax: number | null }, number | null | undefined, string]
    > = [
      [{ supportedApiMin: 0, supportedApiMax: 57 }, 31, "compatible"],
      [{ supportedApiMin: 0, supportedApiMax: 57 }, 57, "compatible"],
      [{ supportedApiMin: 0, supportedApiMax: 57 }, 64, "local_outdated"],
      [{ supportedApiMin: 20, supportedApiMax: 57 }, 5, "remote_outdated"],
      [{ supportedApiMin: null, supportedApiMax: null }, 57, "unknown"],
      [{ supportedApiMin: 60, supportedApiMax: 10 }, 57, "unknown"],
      [{ supportedApiMin: 0, supportedApiMax: 57 }, null, "unknown"],
    ];
    for (const [local, remoteApiRev, expected] of cases) {
      assert.equal(evaluateRexApiCompatibility(local, remoteApiRev), expected);
    }
  });
});

describe("probeLocalRex", () => {
  it("exposes parsed API range metadata alongside line-1 version", async () => {
    const runRex: RexRunner = async () => ({
      exitCode: 0,
      stdout: [
        "rex 1.1.0-preview.1",
        "commit: 02a71f8d80f447056db11c4e078819b9c95f2077", // pragma: allowlist secret
        "built: 2026-12-18T21:05:53Z",
        "api: revision 57 (supports 0 to 57)",
        "",
      ].join("\n"),
      stderr: "",
    });
    const res = await probeLocalRex({ runRex });
    assert.equal(res.ok, true);
    assert.equal(res.version, "rex 1.1.0-preview.1");
    assert.equal(res.apiRev, 57);
    assert.equal(res.supportedApiMin, 0);
    assert.equal(res.supportedApiMax, 57);
  });
});

describe("probeRexBothEnds version comparison", () => {
  it("reports versionMismatch with actionable userAction when versions differ", async () => {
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
    assert.equal(res.userAction?.reason, "version_mismatch");
    assert.ok((res.userAction?.steps.length ?? 0) >= 2);
    assert.match(res.userAction?.command ?? "", /rex server install --channel preview ssh:\/\/myakove@192\.168\.10\.44/);
  });

  it("reports ok when normalized local and remote versions match", async () => {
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
    assert.equal(res.channel, "preview");
    assert.equal(res.userAction, null);
    assert.equal(res.error, null);
  });

  it("reports ok when remote apiRev is within local supported range despite differing version strings", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") {
        return { exitCode: 0, stdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 0 to 57)\n", stderr: "" };
      }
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
    assert.equal(res.ok, true);
    assert.equal(res.versionMismatch, false);
    assert.equal(res.userAction, null);
    assert.equal(res.error, null);
    assert.equal(res.localNormalizedVersion, "1.1.0-preview.1");
    assert.equal(res.remoteNormalizedVersion, "1.0.1");
    assert.equal(res.apiRev, 31);
    assert.equal(res.localApiRev, 57);
    assert.equal(res.localSupportedApiMin, 0);
    assert.equal(res.localSupportedApiMax, 57);
  });

  it("reports local_outdated when remote apiRev exceeds local supportedApiMax", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") {
        return { exitCode: 0, stdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 0 to 57)\n", stderr: "" };
      }
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ rex_version: "1.1.0-preview.2", api_revision: 64 }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.versionMismatch, true);
    assert.equal(res.userAction?.reason, "local_outdated");
    assert.equal(res.apiRev, 64);
    assert.equal(res.localApiRev, 57);
    assert.equal(res.localSupportedApiMin, 0);
    assert.equal(res.localSupportedApiMax, 57);
    assert.ok(res.userAction?.command && res.userAction.command.trim().length > 0);
    assert.equal(
      /curl[^;\n]*\|\s*(?:ba)?sh/.test(res.userAction!.command!),
      false,
      "userAction.command must never pipe curl to sh/bash",
    );
    const allCopy = [
      res.userAction!.title,
      res.userAction!.summary,
      ...res.userAction!.steps,
      res.userAction!.command ?? "",
      res.error ?? "",
    ].join("\n");
    const bannedHostWordRe = new RegExp(`\\b${"lap"}${"top"}\\b`, "i");
    assert.equal(bannedHostWordRe.test(allCopy), false, "local_outdated copy must use hub host terminology");
  });

  it("reports version_mismatch when remote apiRev is below local supportedApiMin", async () => {
    const machine = makeMachine();
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") {
        return { exitCode: 0, stdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 20 to 57)\n", stderr: "" };
      }
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ rex_version: "0.9.0", api_revision: 5 }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const res = await probeRexBothEnds(machine, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.versionMismatch, true);
    assert.equal(res.userAction?.reason, "version_mismatch");
    assert.equal(res.apiRev, 5);
    assert.equal(res.localApiRev, 57);
    assert.equal(res.localSupportedApiMin, 20);
    assert.equal(res.localSupportedApiMax, 57);
  });
});

describe("syncRemoteRexViaRex outcomes", () => {
  it("exports RPC timeout ceiling exceeding worst-case syncRemoteRexViaRex runtime", () => {
    assert.ok(DEFAULT_REX_SYNC_RPC_TIMEOUT_MS >= 240_000);
  });

  it("returns up_to_date without mutating host when versions already match", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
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
    assert.equal(state.inspectRan, false);
    assert.equal(state.upgradeRan, false);
    assert.equal(state.restartRan, false);
  });

  it("restarts automatically when ordinary non-supervised Rex sessions exist (session_count > 0)", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31, sessionCount: 3 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57, sessionCount: 3 },
      ],
      inspectOutput: makeInspectOutput(),
    });
    const res = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: [], pollIntervalMs: 0 },
      { runRex },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.restarted, true);
    assert.equal(state.restartRan, true);
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.1");
  });

  it("upgrades user-local ~/.local/bin/rex via temp file (no curl|sh), restarts rex.service, and polls until match", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: false, stderr: "restarting" },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: makeInspectOutput(),
    });

    const res = await syncRemoteRexViaRex(
      machine,
      { pollIntervalMs: 0, restartPollTimeoutMs: 5_000 },
      { runRex },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "user_local");
    assert.equal(res.restarted, true);
    assert.equal(res.remoteVersionBefore, "1.0.1");
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.1");
    assert.equal(res.channel, "preview");
    assert.equal(state.upgradeRan, true);
    assert.equal(state.restartRan, true);
    assert.match(state.upgradeScript, /mktemp/);
    assert.match(state.upgradeScript, /--user/);
    assert.match(state.upgradeScript, /--channel\s+'preview'/);
    assert.equal(/curl[^;\n]*\|\s*(?:ba)?sh/.test(state.upgradeScript), false, "must never pipe curl to sh/bash");
    assert.match(state.restartScript, /systemctl --user restart --no-block rex\.service/);
  });

  it("upgrades RPM system package via passwordless sudo dnf on matching channel", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.2", apiRev: 32 },
      ],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/usr/bin/rex",
        REX_REAL_BIN: "/usr/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "rpm",
        PKG_MGR: "dnf",
        SUDO_NOPASS: "1",
      }),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.2\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "rpm");
    assert.equal(res.restarted, true);
    assert.equal(res.remoteVersionAfter, "1.0.2");
    assert.match(state.upgradeScript, /sudo -n dnf upgrade -y --refresh rex/);
  });

  it("upgrades symlinked RPM package (/usr/local/bin/rex -> /usr/bin/rex) when real path is package-owned", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.2", apiRev: 32 },
      ],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/usr/local/bin/rex",
        REX_REAL_BIN: "/usr/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "rpm",
        PKG_MGR: "dnf",
        SUDO_NOPASS: "1",
      }),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.2\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "rpm");
    assert.equal(state.upgradeRan, true);
  });

  it("switches RPM repo channel via temp installer + sudo -n sh when channels differ", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/usr/bin/rex",
        REX_REAL_BIN: "/usr/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "rpm",
        PKG_MGR: "dnf",
        SUDO_NOPASS: "1",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "rpm");
    assert.equal(res.channel, "preview");
    assert.match(state.upgradeScript, /mktemp/);
    assert.match(state.upgradeScript, /sudo -n sh/);
    assert.match(state.upgradeScript, /--channel\s+'preview'/);
    assert.equal(/curl[^;\n]*\|\s*(?:ba)?sh/.test(state.upgradeScript), false);
  });

  it("uses KillMode=process and resolved binary path for systemd-run fallback when rex.service is inactive", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.2", apiRev: 32 },
      ],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/usr/bin/rex",
        REX_REAL_BIN: "/usr/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "deb",
        PKG_MGR: "apt-get",
        SUDO_NOPASS: "1",
        REX_SERVICE_ACTIVE: "0",
        HAS_SYSTEMD_RUN: "1",
      }),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.2\n" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.installKind, "deb");
    assert.equal(res.restarted, true);
    assert.match(state.upgradeScript, /apt-get install -y rex/);
    assert.match(state.restartScript, /systemd-run --user --no-block --property=KillMode=process/);
    assert.match(state.restartScript, /\/usr\/bin\/rex/);
  });

  it("returns sudo_password_required userAction when system package lacks passwordless sudo", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.0.2\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/usr/bin/rex",
        REX_REAL_BIN: "/usr/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "rpm",
        PKG_MGR: "dnf",
        SUDO_NOPASS: "0",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "sudo_password_required");
    assert.equal(res.restarted, false);
    assert.equal(state.upgradeRan, false);
    assert.equal(res.userAction?.reason, "sudo_password_required");
    assert.ok((res.userAction?.steps.length ?? 0) >= 3);
    assert.equal(
      res.userAction?.command,
      "sudo dnf upgrade -y --refresh rex && systemctl --user restart --no-block rex.service",
    );
  });

  it("returns restart_required (active_peers) without mutating remote host when forceRestart is false", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
    });

    const blocked = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: ["peer-alpha", "peer-beta"], forceRestart: false, pollIntervalMs: 0 },
      { runRex },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "restart_required");
    assert.equal(blocked.reason, "active_peers");
    assert.deepEqual(blocked.activePeers, ["peer-alpha", "peer-beta"]);
    assert.equal(state.inspectRan, false);
    assert.equal(state.upgradeRan, false);
    assert.match(blocked.userAction?.summary ?? "", /peer-alpha, peer-beta/);
    assert.match(blocked.userAction?.summary ?? "", /cleanup_rex_podman/);
  });

  it("proceeds with upgrade and restart when forceRestart: true overrides active supervised peers", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: makeInspectOutput(),
    });

    const forced = await syncRemoteRexViaRex(
      machine,
      { activePeerNames: ["peer-alpha", "peer-beta"], forceRestart: true, pollIntervalMs: 0 },
      { runRex },
    );
    assert.equal(forced.ok, true);
    assert.equal(forced.status, "synced");
    assert.equal(forced.restarted, true);
    assert.equal(state.restartRan, true);
  });

  it("returns manual_restart_required on non-systemd host after upgrading binary on disk", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput({
        HAS_SYSTEMCTL: "0",
        REX_SERVICE_ACTIVE: "0",
        HAS_SYSTEMD_RUN: "0",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "restart_required");
    assert.equal(res.reason, "manual_restart_required");
    assert.equal(res.restarted, false);
    assert.equal(state.upgradeRan, true);
    assert.equal(state.restartRan, false);
    assert.equal(res.userAction?.command, "rex server stop && rex server start");
  });

  it("returns unsupported_platform on macOS (Darwin) instead of running Linux/FreeBSD installer", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput({ OS: "Darwin", ARCH: "arm64" }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "unsupported_platform");
    assert.equal(state.upgradeRan, false);
  });

  it("returns unsupported_platform for custom $HOME/custom/bin/rex path instead of shadowing ~/.local/bin", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput({
        REX_BIN: "/home/myakove/custom/bin/rex",
        REX_REAL_BIN: "/home/myakove/custom/bin/rex",
        IS_USER_LOCAL: "0",
        PKG_KIND: "none",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "unsupported_platform");
    assert.equal(state.upgradeRan, false);
  });

  it("returns local_rex_missing when local rex binary is not found", async () => {
    const machine = makeMachine();
    const { runRex } = createScriptedRexRunner({
      localNotFound: true,
      whoamiQueue: [{ ok: true, version: "1.0.1" }],
    });
    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "local_rex_missing");
  });

  it("returns remote_rex_unreachable when remote whoami fails", async () => {
    const machine = makeMachine();
    const { runRex } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: false, stderr: "connection refused" }],
    });
    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "remote_rex_unreachable");
  });

  it("returns upgrade_failed when remote upgrade script exits non-zero", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1" }],
      inspectOutput: makeInspectOutput(),
      upgradeHandler: () => ({ exitCode: 1, captureStdout: "", stderr: "installer download error" }),
    });
    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "upgrade_failed");
    assert.equal(state.restartRan, false);
  });

  it("returns version_still_mismatched without restarting when on-disk version stays stale", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput(),
      upgradeHandler: () => ({ exitCode: 0, captureStdout: "NEW_REX_VER=rex 1.0.1\n" }),
    });
    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "version_still_mismatched");
    assert.equal(res.restarted, false);
    assert.equal(state.restartRan, false);
  });

  it("returns restart_failed with userAction when post-restart whoami poll times out", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.0.1", apiRev: 31 },
      ],
      inspectOutput: makeInspectOutput(),
    });
    const res = await syncRemoteRexViaRex(
      machine,
      { pollIntervalMs: 0, restartPollTimeoutMs: 0 },
      { runRex },
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "restart_failed");
    assert.equal(res.restarted, true);
    assert.equal(state.restartRan, true);
    assert.equal(res.userAction?.reason, "restart_failed");
    assert.match(res.userAction?.command ?? "", /systemctl --user restart --no-block rex\.service/);
  });

  it("returns up_to_date without mutating remote when remote apiRev is already within local range", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 0 to 57)\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "up_to_date");
    assert.equal(res.reason, "up_to_date");
    assert.equal(res.restarted, false);
    assert.equal(state.inspectRan, false);
    assert.equal(state.upgradeRan, false);
    assert.equal(state.restartRan, false);
  });

  it("emits NEW_REX_VER and NEW_REX_API probes in the upgrade script", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 35 to 57)\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1-patch", apiRev: 55 },
      ],
      inspectOutput: makeInspectOutput(),
      upgradeHandler: () => ({
        exitCode: 0,
        captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1-patch\nNEW_REX_API=api: revision 55 (supports 0 to 55)\n",
      }),
    });

    await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.match(state.upgradeScript, /NEW_REX_VER=/);
    assert.match(state.upgradeScript, /NEW_REX_API=/);
  });

  it("syncs into a compatible upgraded disk binary whose version string differs from local", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 35 to 57)\n",
      whoamiQueue: [
        { ok: true, version: "1.0.1", apiRev: 31 },
        { ok: true, version: "1.1.0-preview.1-patch", apiRev: 55 },
      ],
      inspectOutput: makeInspectOutput(),
      upgradeHandler: () => ({
        exitCode: 0,
        captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1-patch\nNEW_REX_API=api: revision 55 (supports 0 to 55)\n",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(res.reason, "synced");
    assert.equal(res.restarted, true);
    assert.equal(state.restartRan, true);
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.1-patch");
  });

  it("does not downgrade into an older compatible binary left on disk", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 35 to 57)\n",
      whoamiQueue: [
        { ok: true, version: "1.0.5", apiRev: 34 },
        { ok: true, version: "1.1.0-preview.1", apiRev: 57 },
      ],
      inspectOutput: makeInspectOutput({
        REX_DISK_VER: "rex 1.0.1",
        REX_DISK_API: "api: revision 31 (supports 0 to 31)",
      }),
      upgradeHandler: () => ({
        exitCode: 0,
        captureStdout: "NEW_REX_VER=rex 1.1.0-preview.1\nNEW_REX_API=api: revision 57 (supports 0 to 57)\n",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(state.upgradeRan, true);
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.1");
  });

  it("skips restart with local_outdated when upstream installs an above-range API revision", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 35 to 57)\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput(),
      upgradeHandler: () => ({
        exitCode: 0,
        captureStdout: "NEW_REX_VER=rex 1.1.0-preview.2\nNEW_REX_API=api: revision 64 (supports 0 to 64)\n",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "local_outdated");
    assert.equal(res.restarted, false);
    assert.equal(state.upgradeRan, true);
    assert.equal(state.restartRan, false);
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.2");
    assert.equal(res.userAction?.reason, "local_outdated");
    assert.ok(res.userAction?.command && res.userAction.command.trim().length > 0);
  });

  it("skips reinstalling when inspect finds an above-range binary already on disk", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 35 to 57)\n",
      whoamiQueue: [{ ok: true, version: "1.0.1", apiRev: 31 }],
      inspectOutput: makeInspectOutput({
        REX_DISK_VER: "rex 1.1.0-preview.2",
        REX_DISK_API: "api: revision 64 (supports 0 to 64)",
      }),
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "local_outdated");
    assert.equal(res.restarted, false);
    assert.equal(state.inspectRan, true);
    assert.equal(state.upgradeRan, false);
    assert.equal(state.restartRan, false);
    assert.equal(res.remoteVersionAfter, "1.1.0-preview.2");
  });

  it("returns local_outdated immediately when the running remote API is already ahead", async () => {
    const machine = makeMachine();
    const { runRex, state } = createScriptedRexRunner({
      localVersionStdout: "rex 1.1.0-preview.1\napi: revision 57 (supports 0 to 57)\n",
      whoamiQueue: [{ ok: true, version: "1.1.0-preview.2", apiRev: 64 }],
    });

    const res = await syncRemoteRexViaRex(machine, { pollIntervalMs: 0 }, { runRex });
    assert.equal(res.ok, false);
    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "local_outdated");
    assert.equal(res.restarted, false);
    assert.equal(state.inspectRan, false);
    assert.equal(state.upgradeRan, false);
    assert.equal(state.restartRan, false);
    assert.equal(res.userAction?.reason, "local_outdated");
  });
});

describe("ws-hub machines.sync_rex RPC", () => {
  function setupHandlerFixture(opts: {
    enabled?: boolean;
    syncRexFn?: (m: RemoteMachineRecord, syncOpts?: any) => Promise<SyncRemoteRexResult>;
    probeRexBothEndsFn?: (m: RemoteMachineRecord) => Promise<RexBothEndsProbeResult>;
  } = {}) {
    const machine = makeMachine({ alias: "mediaserver" });
    const sessionsHandler = createSessionsHandler();
    const nowIso = new Date().toISOString();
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

    const receivedCalls: Array<{ alias: string; activePeerNames?: readonly string[]; forceRestart?: boolean }> = [];
    const handler = createMachinesHandler({
      sessionsHandler,
      loadMachines: () => [machine],
      isEnabled: () => opts.enabled ?? true,
      rexHostRegistrySync: false,
      ...(opts.probeRexBothEndsFn ? { probeRexBothEndsFn: opts.probeRexBothEndsFn } : {}),
      syncRexFn:
        opts.syncRexFn ??
        (async (m, syncOpts): Promise<SyncRemoteRexResult> => {
          receivedCalls.push({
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
        }),
    });
    return { machine, handler, receivedCalls };
  }

  it("rejects with disabled when remote_machines_enabled is false", async () => {
    const { handler } = setupHandlerFixture({ enabled: false });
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
  });

  it("rejects untrusted remote machine callers with forbidden", async () => {
    const { machine, handler } = setupHandlerFixture({ enabled: true });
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
  });

  it("passes only active supervised peers on target machine and broadcasts loopback-only update", async () => {
    const { handler, receivedCalls } = setupHandlerFixture({ enabled: true });
    const broadcasts: WsHubEventInput[] = [];
    const res = (await handler.onRpc!(makeRpcCtx({}, broadcasts), {
      type: "rpc.request",
      msgId: "3",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver" },
    })) as SyncRemoteRexResult;

    assert.equal(res.status, "restart_required");
    assert.equal(res.reason, "active_peers");
    assert.deepEqual(receivedCalls[0]?.activePeerNames, ["feat-worker-1"]);
    assert.equal(receivedCalls[0]?.forceRestart, false);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0]!.event, WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT);
    assert.equal(broadcasts[0]!.filterForClient?.({ remoteCaller: true, isLoopback: false }), "drop");
    assert.equal(broadcasts[0]!.filterForClient?.({ remoteCaller: false, isLoopback: true }), "full");
  });

  it("refreshes cached rexStatus exposed to local callers only after forced sync", async () => {
    const { handler, receivedCalls } = setupHandlerFixture({ enabled: true });
    const res = (await handler.onRpc!(makeRpcCtx(), {
      type: "rpc.request",
      msgId: "4",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver", forceRestart: true },
    })) as SyncRemoteRexResult;

    assert.equal(res.ok, true);
    assert.equal(res.status, "synced");
    assert.equal(receivedCalls[0]?.forceRestart, true);
    assert.equal(handler.listMachines({ remoteCaller: false })[0]?.rexStatus?.ok, true);
    assert.equal(handler.listMachines({ remoteCaller: true })[0]?.rexStatus, undefined);
  });

  it("does not return a stale non-forced active_peers result to a concurrent forceRestart: true caller", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const callFlags: boolean[] = [];

    const { handler } = setupHandlerFixture({
      enabled: true,
      syncRexFn: async (m, syncOpts): Promise<SyncRemoteRexResult> => {
        const forced = syncOpts?.forceRestart === true;
        callFlags.push(forced);
        if (!forced) {
          await firstGate;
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
            activePeers: ["feat-worker-1"],
            durationMs: 10,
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
          durationMs: 15,
        };
      },
    });

    const pNonForced = handler.onRpc!(makeRpcCtx(), {
      type: "rpc.request",
      msgId: "nf",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver", forceRestart: false },
    }) as Promise<SyncRemoteRexResult>;

    const pForced = handler.onRpc!(makeRpcCtx(), {
      type: "rpc.request",
      msgId: "f",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver", forceRestart: true },
    }) as Promise<SyncRemoteRexResult>;

    releaseFirst();
    const [resNonForced, resForced] = await Promise.all([pNonForced, pForced]);
    assert.equal(resNonForced.status, "restart_required");
    assert.equal(resForced.status, "synced");
    assert.equal(resForced.ok, true);
    assert.deepEqual(callFlags, [false, true]);
  });

  it("preserves local_outdated userAction on refreshed rexStatus while remote remains mismatched", async () => {
    const localOutdatedAction = {
      title: "Local hub Rex is outdated (supports API 35..57, remote requires 64)",
      reason: "local_outdated" as const,
      summary: "Upgraded remote binary requires newer local hub Rex; skipped remote restart.",
      steps: ["Upgrade Rex on the local hub host"],
      command:
        'TMP=$(mktemp /tmp/rex-install.XXXXXX.sh) && curl -fsSL https://pkgs.superlogical.com/rex/install.sh -o "$TMP" && sh "$TMP" --channel preview; rm -f -- "$TMP"',
    };
    const { handler } = setupHandlerFixture({
      enabled: true,
      syncRexFn: async (m): Promise<SyncRemoteRexResult> => ({
        ok: false,
        alias: m.alias,
        target: `ssh://${m.user}@${m.host}`,
        status: "user_action_required",
        reason: "local_outdated",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.1.0-preview.2",
        channel: "preview",
        restarted: false,
        userAction: localOutdatedAction,
        error: localOutdatedAction.summary,
        durationMs: 20,
      }),
      probeRexBothEndsFn: async (m): Promise<RexBothEndsProbeResult> => ({
        ok: false,
        target: `ssh://${m.user}@${m.host}`,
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
          title: "Rex version mismatch",
          reason: "version_mismatch",
          summary: "Remote is older than local minimum.",
          steps: ["Sync Rex"],
          command: `rex server install --channel preview ssh://${m.user}@${m.host}`,
        },
        apiRev: 31,
        localApiRev: 57,
        localSupportedApiMin: 35,
        localSupportedApiMax: 57,
        hostId: "srv-1",
        command: `rex -S ssh://${m.user}@${m.host} whoami --json`,
        exitCode: 0,
        stderr: "",
        error: "Rex API revision mismatch",
      }),
    });

    const res = (await handler.onRpc!(makeRpcCtx(), {
      type: "rpc.request",
      msgId: "lo",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver" },
    })) as SyncRemoteRexResult;

    assert.equal(res.status, "user_action_required");
    assert.equal(res.reason, "local_outdated");
    assert.equal(res.rexStatus?.ok, false);
    assert.equal(res.rexStatus?.userAction?.reason, "local_outdated");
    assert.equal(res.rexStatus?.userAction?.command, localOutdatedAction.command);
    assert.equal(handler.listMachines({ remoteCaller: false })[0]?.rexStatus?.userAction?.reason, "local_outdated");
  });

  it("does not attach local_outdated userAction onto a healthy refreshed probe", async () => {
    const localOutdatedAction = {
      title: "Local hub Rex is outdated",
      reason: "local_outdated" as const,
      summary: "Upgrade Rex on the local hub host.",
      steps: ["Upgrade Rex"],
      command: "rex version",
    };
    const { handler } = setupHandlerFixture({
      enabled: true,
      syncRexFn: async (m): Promise<SyncRemoteRexResult> => ({
        ok: false,
        alias: m.alias,
        target: `ssh://${m.user}@${m.host}`,
        status: "user_action_required",
        reason: "local_outdated",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.1.0-preview.2",
        channel: "preview",
        restarted: false,
        userAction: localOutdatedAction,
        error: localOutdatedAction.summary,
        durationMs: 20,
      }),
      probeRexBothEndsFn: async (m): Promise<RexBothEndsProbeResult> => ({
        ok: true,
        target: `ssh://${m.user}@${m.host}`,
        localOk: true,
        remoteOk: true,
        missing: "none",
        localVersion: "rex 1.1.0-preview.1",
        remoteVersion: "1.0.1",
        localNormalizedVersion: "1.1.0-preview.1",
        remoteNormalizedVersion: "1.0.1",
        versionMismatch: false,
        channel: "preview",
        userAction: null,
        apiRev: 31,
        localApiRev: 57,
        localSupportedApiMin: 0,
        localSupportedApiMax: 57,
        hostId: "srv-1",
        command: `rex -S ssh://${m.user}@${m.host} whoami --json`,
        exitCode: 0,
        stderr: "",
        error: null,
      }),
    });

    const res = (await handler.onRpc!(makeRpcCtx(), {
      type: "rpc.request",
      msgId: "lo-ok",
      domain: "machines",
      method: "machines.sync_rex",
      params: { alias: "mediaserver" },
    })) as SyncRemoteRexResult;

    assert.equal(res.rexStatus?.ok, true);
    assert.equal(res.rexStatus?.userAction, null);
  });
});

describe("PiDash GET /api/machines exposure & /coms-machines plain text", () => {
  function buildMismatchFixture() {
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
    return { repoDir, deps, mismatchStatus };
  }

  it("exposes versionMismatch, channel, and userAction for local callers", () => {
    const { repoDir, deps } = buildMismatchFixture();
    const localView = collectMachines(deps, repoDir, { remoteCaller: false });
    const localM = localView.machines[0]!;
    assert.equal(localM.versionMismatch, true);
    assert.equal(localM.channel, "preview");
    assert.equal(localM.userAction?.command, "rex server install --channel preview ssh://myakove@192.168.10.44");
    assert.equal(localM.rexStatus?.versionMismatch, true);
  });

  it("omits versionMismatch, channel, userAction, and rexStatus for remote callers", () => {
    const { repoDir, deps } = buildMismatchFixture();
    const remoteView = collectMachines(deps, repoDir, { remoteCaller: true });
    const remoteM = remoteView.machines[0]!;
    assert.equal(remoteM.versionMismatch, undefined);
    assert.equal(remoteM.channel, undefined);
    assert.equal(remoteM.userAction, undefined);
    assert.equal(remoteM.rexStatus, undefined);
  });

  it("formats Rex mismatch and userAction command in /coms-machines plain text", () => {
    const { repoDir, deps, mismatchStatus } = buildMismatchFixture();
    const localM = collectMachines(deps, repoDir, { remoteCaller: false }).machines[0]!;
    const plainText = formatComsMachinesPlainText([{ ...localM, rexStatus: mismatchStatus }]);
    assert.match(plainText, /rex:mismatch \(1\.1\.0-preview\.1!=1\.0\.1\)/);
    assert.match(plainText, /rex server install --channel preview ssh:\/\/myakove@192\.168\.10\.44/);
  });

  it("formats rex:hub-outdated in /coms-machines plain text when userAction.reason is local_outdated", () => {
    const { repoDir, deps, mismatchStatus } = buildMismatchFixture();
    const localM = collectMachines(deps, repoDir, { remoteCaller: false }).machines[0]!;
    const localOutdatedStatus: RemoteMachineRexStatus = {
      ...mismatchStatus,
      remoteVersion: "1.1.0-preview.2",
      remoteNormalizedVersion: "1.1.0-preview.2",
      apiRev: 64,
      localApiRev: 57,
      localSupportedApiMin: 0,
      localSupportedApiMax: 57,
      userAction: {
        title: "Local hub Rex is outdated (supports API 0..57, remote requires 64)",
        reason: "local_outdated",
        summary: "Upgrade Rex on the local hub host.",
        steps: ["Upgrade Rex on the local hub host"],
        command:
          'TMP=$(mktemp /tmp/rex-install.XXXXXX.sh) && curl -fsSL https://pkgs.superlogical.com/rex/install.sh -o "$TMP" && sh "$TMP" --channel preview; rm -f -- "$TMP"',
      },
    };
    const plainText = formatComsMachinesPlainText([{ ...localM, rexStatus: localOutdatedStatus }]);
    assert.match(plainText, /rex:hub-outdated/);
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
