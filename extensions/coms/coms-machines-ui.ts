/**
 * /coms-machines TUI overlay (#1895, #1928) — manage the global `remote_machines` pool
 * strictly over Rex (`rex -S ssh://<target>`): list, add (auto-provisions remote
 * `~/.pi/pi-config-settings.json` via Rex), sync config, sync/build content-hashed Podman
 * image, probe Rex both-ends & remote runtime, view reusable `pi_ws_hub_token`,
 * enable/disable, rotate token, and remove.
 */

import * as os from "node:os";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  OVERLAY_OPTS,
  OverlayScrollDetail,
  matchesOverlayKey,
  openListDetailOverlay,
  type OverlayNotice,
} from "../orchestrator/overlay-dashboard.js";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  DEFAULT_REMOTE_MAX_PEERS,
  DEFAULT_REX_IMPORT_MAX_PEERS,
  DEFAULT_SSH_PORT,
  MAX_REMOTE_MAX_PEERS,
  validateRemoteMachineAlias,
  type PeerPoolCapacityBreakdown,
  type ProvisionRemoteHubConfigResult,
  type RedactedRemoteMachineRecord,
  type RemoteMachineBackend,
  type RemoteMachineImageStatus,
  type RemoteMachineProbeResult,
  type RemoteMachineRexStatus,
  type RexUserAction,
  type SyncRemotePodmanImageResult,
  type SyncRemoteRexResult,
} from "../shared/remote-machines.js";
import { buildRexMachineConnectCommand } from "../shared/rex-remote.js";
import { sanitizePeerText } from "./peer-text.js";

const log = createLogger("coms-machines-ui");

export interface RemoteMachineView extends RedactedRemoteMachineRecord {
  activePeers: number;
  imageStatus?: RemoteMachineImageStatus;
  rexStatus?: RemoteMachineRexStatus | null;
}

export interface AddRemoteMachineInput {
  alias: string;
  host: string;
  port: number;
  user: string;
  backend: RemoteMachineBackend;
  maxPeers: number;
  identityFile?: string;
}

export interface UpdateRemoteMachineInput {
  alias: string;
  nextAlias?: string;
  host?: string;
  port?: number;
  user?: string;
  maxPeers?: number;
  identityFile?: string;
  enabled?: boolean;
}

export type UpdateMachineSyncResult =
  | { attempted: false; ok: true }
  | { attempted: true; ok: true; remoteSettingsPath: string; hubWsUrl: string }
  | { attempted: true; ok: false; error: string };

export type UpdateMachineOutcome =
  | {
      ok: true;
      machine: RedactedRemoteMachineRecord;
      poolCapacity?: PeerPoolCapacityBreakdown;
      revokedTokens?: number;
      disconnectedPeers?: number;
      sync?: UpdateMachineSyncResult;
    }
  | { ok: false; error: string };

export type AddMachineOutcome =
  | {
      ok: true;
      machine: RedactedRemoteMachineRecord;
      plaintextToken?: string;
      hubToken?: string;
      provisioning?: ProvisionRemoteHubConfigResult;
    }
  | { ok: false; error: string };

export type RotateMachineTokenOutcome =
  | {
      ok: true;
      machine: RedactedRemoteMachineRecord;
      plaintextToken?: string;
      disconnectedPeers: number;
      provisioning?: ProvisionRemoteHubConfigResult;
    }
  | { ok: false; error: string };

export type SyncMachineOutcome =
  | { ok: true; alias: string; remoteSettingsPath: string; hubWsUrl: string }
  | { ok: false; error: string };

export type ToggleMachineOutcome =
  | { ok: true; machine: RedactedRemoteMachineRecord; disconnectedPeers: number }
  | { ok: false; error: string };

export type RemoveMachineOutcome =
  | { ok: true; alias: string; revokedTokens: number; disconnectedPeers: number }
  | { ok: false; error: string };

export interface ImportRexSkippedEntry {
  label: string;
  alias: string;
  matchedAlias: string | null;
  reason: string;
}

export interface DiscoveredRexHostOption {
  label: string;
  alias: string;
  host: string;
  port: number;
  user: string;
  importable: boolean;
  alreadyConfigured: boolean;
  matchedAlias: string | null;
  reason: string | null;
}

export type DiscoverRexHostsOutcome =
  | {
      ok: true;
      hosts: DiscoveredRexHostOption[];
      importableCount: number;
    }
  | { ok: false; error: string };

export type ImportRexOutcome =
  | {
      ok: true;
      imported: RedactedRemoteMachineRecord[];
      skipped: ImportRexSkippedEntry[];
      poolCapacity?: PeerPoolCapacityBreakdown;
    }
  | { ok: false; error: string };

export interface MachineRexPeerInspectView {
  name: string;
  project: string;
  rexBlockId: string;
  running: boolean | null;
  lastExit: number | null;
  scrollbackTail: string | null;
  error?: string | null;
}

export interface ComsMachinesOverlayDeps {
  listMachines: () => RemoteMachineView[] | Promise<RemoteMachineView[]>;
  getPoolCapacity?: () => PeerPoolCapacityBreakdown | null | Promise<PeerPoolCapacityBreakdown | null>;
  discoverRexHosts?: () => Promise<DiscoverRexHostsOutcome>;
  importFromRex?: (opts?: {
    aliases?: string[];
    auto?: boolean;
    maxPeers?: number;
    maxPeersByAlias?: Record<string, number>;
  }) => Promise<ImportRexOutcome>;
  /** Bounded timeout (ms) for auto-importing Rex hosts on overlay open (default 3_000). */
  autoImportTimeoutMs?: number;
  addMachine: (input: AddRemoteMachineInput) => Promise<AddMachineOutcome>;
  updateMachine?: (input: UpdateRemoteMachineInput) => Promise<UpdateMachineOutcome>;
  syncMachine?: (alias: string) => Promise<SyncMachineOutcome>;
  syncMachineImage?: (alias: string) => Promise<SyncRemotePodmanImageResult>;
  syncRex?: (alias: string, opts?: { forceRestart?: boolean }) => Promise<SyncRemoteRexResult>;
  getHubToken?: () => string | Promise<string>;
  getHubWsUrl?: () => string | null | Promise<string | null>;
  getPodmanTargetImage?: () => string | null | Promise<string | null>;
  inspectRexPeers?: (alias: string) => Promise<MachineRexPeerInspectView[]>;
  probeMachine: (alias: string) => Promise<RemoteMachineProbeResult>;
  setMachineEnabled: (alias: string, enabled: boolean) => Promise<ToggleMachineOutcome>;
  rotateMachineToken: (alias: string) => Promise<RotateMachineTokenOutcome>;
  removeMachine: (alias: string) => Promise<RemoveMachineOutcome>;
  openOverlay?: typeof openListDetailOverlay;
}

type MachineRow = RemoteMachineView & { id: string };

function formatPoolCapLimit(max: number): string {
  return max === 0 ? "∞" : String(max);
}

export function formatPoolCapacitySummaryLine(pool: PeerPoolCapacityBreakdown): string {
  return `Peer pool: ${pool.total.active}/${formatPoolCapLimit(pool.total.max)} active (local ${pool.local.active}/${formatPoolCapLimit(pool.local.max)}, remote ${pool.remote.active}/${pool.remote.max}) · preference: ${pool.placementPreference}`;
}

/** Plain-text formatter for non-interactive / headless `/coms-machines` invocations. */
export function formatComsMachinesPlainText(
  machines: readonly RemoteMachineView[],
  hubToken?: string,
  hubWsUrl?: string | null,
  podmanTargetImage?: string | null,
  poolCapacity?: PeerPoolCapacityBreakdown | null,
): string {
  const tokenLines: string[] = [];
  if (poolCapacity) {
    tokenLines.push(formatPoolCapacitySummaryLine(poolCapacity));
  }
  if (podmanTargetImage) {
    tokenLines.push(`Target Podman image: ${podmanTargetImage}`);
  }
  if (hubToken) {
    tokenLines.push(`Hub token (pi_ws_hub_token): ${hubToken}`);
  }
  if (hubWsUrl) {
    tokenLines.push(`Hub WS URL: ${hubWsUrl}`);
  }
  const suffix = tokenLines.length > 0 ? `\n${tokenLines.join("\n")}` : "";
  if (machines.length === 0) {
    return `No remote machines configured. Run /coms-machines in an interactive TUI to add one (requires rex server on both local hub and remote machines).${suffix}`;
  }
  const lines = machines.map((m) => {
    const status = m.enabled ? "enabled" : "disabled";
    const target = `${sanitizePeerText(m.user, 40)}@${sanitizePeerText(m.host, 80)}:${m.port}`;
    const imgSummary = m.imageStatus
      ? ` · img:${m.imageStatus.syncState}${m.imageStatus.targetImage ? ` (${sanitizePeerText(m.imageStatus.targetImage, 64)})` : ""}`
      : "";
    const localVer = sanitizePeerText(m.rexStatus?.localNormalizedVersion ?? "?", 32);
    const remoteVer = sanitizePeerText(m.rexStatus?.remoteNormalizedVersion ?? "?", 32);
    const isLocalOutdated = m.rexStatus?.userAction?.reason === "local_outdated";
    const rexMismatchSummary =
      m.rexStatus?.versionMismatch || isLocalOutdated
        ? isLocalOutdated
          ? ` · rex:hub-outdated (local ${localVer} vs remote ${remoteVer})`
          : ` · rex:mismatch (${localVer}!=${remoteVer})`
        : "";
    const userActionSuffix =
      m.rexStatus?.userAction?.command
        ? `\n    action: ${m.rexStatus.userAction.title} — ${m.rexStatus.userAction.command}`
        : "";
    return `${m.enabled ? "●" : "○"} ${sanitizePeerText(m.alias, 32)} (${status} · 🐳 podman · rex · peers ${m.activePeers}/${m.maxPeers}${imgSummary}${rexMismatchSummary}) — ${target}${userActionSuffix}`;
  });
  return `${machines.length} remote machine(s):\n${lines.join("\n")}${suffix}`;
}

function formatRexUserActionLines(action: RexUserAction): string[] {
  const lines: string[] = [
    "",
    `User Action: ${action.title}`,
    action.summary,
  ];
  if (action.steps.length > 0) {
    lines.push("Steps:");
    action.steps.forEach((step, idx) => {
      lines.push(`  ${idx + 1}. ${step}`);
    });
  }
  if (action.command) {
    lines.push("");
    lines.push("Command:");
    lines.push(`  ${action.command}`);
  }
  return lines;
}

function formatProbeSummaryLines(res: RemoteMachineProbeResult): string[] {
  const localApiSuffix =
    res.rexStatus?.localApiRev != null
      ? res.rexStatus.localSupportedApiMin != null && res.rexStatus.localSupportedApiMax != null
        ? ` · api rev ${res.rexStatus.localApiRev} (${res.rexStatus.localSupportedApiMin}..${res.rexStatus.localSupportedApiMax})`
        : ` · api rev ${res.rexStatus.localApiRev}`
      : "";
  const lines: string[] = [
    `Machine     ${sanitizePeerText(res.alias, 32)} (${res.backend} · rex)`,
    `Overall     ${res.ok ? "OK — ready for remote spawns" : "FAILED"}`,
    ...(res.rexStatus
      ? [
          `Rex local   ${res.rexStatus.localOk ? `ok (${sanitizePeerText(res.rexStatus.localVersion ?? "installed", 40)}${localApiSuffix})` : "MISSING"}`,
          `Rex remote  ${res.rexStatus.remoteOk === true ? `ok (${sanitizePeerText(res.rexStatus.remoteVersion ?? "connected", 40)}${res.rexStatus.apiRev != null ? ` · api rev ${res.rexStatus.apiRev}` : ""})` : res.rexStatus.remoteOk === false ? "MISSING/UNREACHABLE" : "not probed (local rex missing)"}`,
          ...(res.rexStatus.versionMismatch
            ? [
                `Rex match   ${res.rexStatus.userAction?.reason === "local_outdated" ? "LOCAL HUB OUTDATED" : "MISMATCH"} (local ${sanitizePeerText(res.rexStatus.localNormalizedVersion ?? "?", 40)} vs remote ${sanitizePeerText(res.rexStatus.remoteNormalizedVersion ?? "?", 40)}${res.rexStatus.channel ? ` · channel ${res.rexStatus.channel}` : ""})`,
              ]
            : []),
        ]
      : [`Rex         ${res.rexOk ? "ok" : "failed"}`]),
    `Backend     ${res.backendOk ? "ok" : "failed"}`,
    `Hub reverse ${res.reverseHubOk ? "ok" : "failed"} (${sanitizePeerText(res.hubProbeUrl, 120)})`,
    `Latency     ${res.latencyMs}ms`,
  ];
  if (res.targetImage) {
    lines.push(`Target img  ${sanitizePeerText(res.targetImage, 120)}`);
  }
  if (typeof res.imagePresent === "boolean") {
    lines.push(`Image ok    ${res.imagePresent ? "present on remote" : "missing (auto-synced on spawn or press i)"}`);
  }
  if (Array.isArray(res.remoteImages) && res.remoteImages.length > 0) {
    lines.push(`Remote imgs ${res.remoteImages.map((t) => sanitizePeerText(t, 80)).join(", ")}`);
  }
  if (res.versions.podman) {
    lines.push(`Versions    podman: ${sanitizePeerText(res.versions.podman, 60)}`);
  }
  if (res.errors.length > 0) {
    lines.push("");
    lines.push("Errors:");
    for (const err of res.errors) {
      lines.push(`  • ${sanitizePeerText(err, 220)}`);
    }
  }
  if (res.rexStatus?.userAction) {
    lines.push(...formatRexUserActionLines(res.rexStatus.userAction));
  }
  return lines;
}

async function showHubTokenModal(
  ctx: ExtensionCommandContext,
  hubToken: string,
  hubWsUrl: string | null,
): Promise<void> {
  const effectiveUrl = hubWsUrl || "ws://<hub-lan-ip>:19192";
  const lines = [
    "Reusable static hub token (pi_ws_hub_token) — viewable & copyable anytime.",
    "Any remote Pi using this token connects to /ws/peer with zero pre-registration.",
    "",
    "Hub Token (pi_ws_hub_token):",
    hubToken || "(unset)",
    "",
    `Hub WS URL: ${hubWsUrl ?? "(pi_ws_bind is loopback — set a LAN/Tailscale IP or 0.0.0.0 & /pi-ws restart)"}`,
    "",
    "Manual remote ~/.pi/pi-config-settings.json snippet:",
    `  {`,
    `    "pi_ws_remote_url": "${effectiveUrl}",`,
    `    "pi_ws_remote_token": "${hubToken}"`,
    `  }`,
    "",
    "Or environment variables on any remote host:",
    `  PI_WS_REMOTE_URL=${effectiveUrl}`,
    `  PI_WS_REMOTE_TOKEN=${hubToken}`,
  ];
  await ctx.ui.custom(
    (tui: any, theme: Theme, _kb: any, done: (value: null) => void) =>
      new OverlayScrollDetail(
        tui,
        theme,
        {
          footerHints: "↑↓/jk scroll · Esc back",
          getHeader: (t) => t.fg("accent", t.bold("Hub Token (pi_ws_hub_token)")),
          getBodyLines: (t) =>
            lines.map((line) => (line === hubToken && hubToken ? t.fg("accent", t.bold(line)) : line)),
        },
        done,
      ),
    OVERLAY_OPTS,
  );
}

async function showMachineDetailModal(
  ctx: ExtensionCommandContext,
  machine: RemoteMachineView,
  hubToken: string,
  hubWsUrl: string | null,
  lastProbe?: RemoteMachineProbeResult,
  rexPeers?: readonly MachineRexPeerInspectView[],
): Promise<void> {
  const connectPreview = buildRexMachineConnectCommand(machine);
  const rexPeerLines: Array<[string, string]> = [];
  for (const peer of rexPeers ?? []) {
    const statusStr =
      peer.running === true
        ? "running"
        : peer.lastExit !== null
          ? `exited (${peer.lastExit})`
          : "unknown";
    rexPeerLines.push([
      "Rex peer",
      `${sanitizePeerText(peer.name, 32)} (${sanitizePeerText(peer.project, 32)}) · block ${sanitizePeerText(peer.rexBlockId, 32)} · ${statusStr}`,
    ]);
    if (peer.error) {
      rexPeerLines.push(["Peer err", sanitizePeerText(peer.error, 200)]);
    } else if (peer.scrollbackTail) {
      const tailLines = peer.scrollbackTail.split(/\r?\n/).slice(-12);
      for (let i = 0; i < tailLines.length; i++) {
        rexPeerLines.push([i === 0 ? "Scrollback" : "", sanitizePeerText(tailLines[i]!, 200)]);
      }
    }
  }
  const detail: Array<[string, string]> = [
    ["Alias", sanitizePeerText(machine.alias, 32)],
    ["Status", machine.enabled ? "enabled" : "disabled"],
    ["Target", `${sanitizePeerText(machine.user, 40)}@${sanitizePeerText(machine.host, 80)}:${machine.port}`],
    ["Runtime", machine.backend],
    ["Transport", machine.rexImported ? "rex (imported)" : "rex"],
    ["Capacity", `${machine.activePeers} active / ${machine.maxPeers} max peers`],
    ["Hub token", hubToken || "(unset)"],
    ...(hubWsUrl ? [["Hub WS URL", sanitizePeerText(hubWsUrl, 120)] as [string, string]] : []),
    ...(machine.identityFile ? [["Identity", sanitizePeerText(machine.identityFile, 120)] as [string, string]] : []),
    ["Verify IP", machine.verifySourceIp ? "yes" : "no"],
    ["Created", sanitizePeerText(machine.createdAt, 40)],
    ["Rex base", sanitizePeerText(connectPreview, 200)],
    ...(machine.imageStatus?.targetImage || lastProbe?.targetImage
      ? [
          [
            "Target img",
            sanitizePeerText(lastProbe?.targetImage ?? machine.imageStatus?.targetImage ?? "", 120),
          ] as [string, string],
        ]
      : []),
    ...(machine.imageStatus
      ? [
          [
            "Img status",
            `${machine.imageStatus.syncState}${
              machine.imageStatus.imagePresent === true
                ? " (present)"
                : machine.imageStatus.imagePresent === false
                  ? " (missing)"
                  : ""
            }${machine.imageStatus.syncMethod ? ` · ${machine.imageStatus.syncMethod}` : ""}`,
          ] as [string, string],
        ]
      : []),
    ...((lastProbe?.remoteImages?.length || machine.imageStatus?.remoteImages?.length)
      ? [
          [
            "Remote imgs",
            (lastProbe?.remoteImages ?? machine.imageStatus?.remoteImages ?? [])
              .map((t) => sanitizePeerText(t, 80))
              .join(", "),
          ] as [string, string],
        ]
      : []),
    ...(machine.imageStatus?.error
      ? [["Img err", sanitizePeerText(machine.imageStatus.error, 200)] as [string, string]]
      : []),
    ...(lastProbe
      ? [
          ["Last probe", `${lastProbe.ok ? "OK" : "FAILED"} (${lastProbe.latencyMs}ms)`] as [string, string],
          ...lastProbe.errors.map((e, i): [string, string] => [i === 0 ? "Probe err" : "", sanitizePeerText(e, 200)]),
        ]
      : []),
    ...(() => {
      const rexSt = lastProbe?.rexStatus ?? machine.rexStatus ?? null;
      if (!rexSt) return [] as Array<[string, string]>;
      const rows: Array<[string, string]> = [];
      if (rexSt.versionMismatch) {
        rows.push([
          "Rex match",
          `${rexSt.userAction?.reason === "local_outdated" ? "LOCAL HUB OUTDATED" : "MISMATCH"} (local ${sanitizePeerText(rexSt.localNormalizedVersion ?? "?", 40)} vs remote ${sanitizePeerText(rexSt.remoteNormalizedVersion ?? "?", 40)}${rexSt.channel ? ` · ${rexSt.channel}` : ""})`,
        ]);
      }
      if (rexSt.userAction) {
        rows.push(["User action", rexSt.userAction.title]);
        rows.push(["Summary", rexSt.userAction.summary]);
        rexSt.userAction.steps.forEach((step, idx) => {
          rows.push([idx === 0 ? "Steps" : "", `${idx + 1}. ${step}`]);
        });
        if (rexSt.userAction.command) {
          rows.push(["Command", rexSt.userAction.command]);
        }
      }
      return rows;
    })(),
    ...rexPeerLines,
  ];
  await ctx.ui.custom(
    (tui: any, theme: Theme, _kb: any, done: (value: null) => void) =>
      new OverlayScrollDetail(
        tui,
        theme,
        {
          footerHints: "↑↓/jk scroll · Esc back",
          getHeader: (t) => t.fg("accent", t.bold(`Remote machine · ${sanitizePeerText(machine.alias, 32)}`)),
          getBodyLines: (t) => detail.map(([label, value]) => `${t.fg("muted", label.padEnd(11))}  ${value}`),
        },
        done,
      ),
    OVERLAY_OPTS,
  );
}

export async function promptAddMachine(ctx: ExtensionCommandContext): Promise<AddRemoteMachineInput | null> {
  const rawAlias = await ctx.ui.input("Add remote machine — alias", "e.g. gpu-box (lowercase a-z, 0-9, . _ -)");
  if (!rawAlias || !rawAlias.trim()) return null;
  const aliasCheck = validateRemoteMachineAlias(rawAlias);
  if (!aliasCheck.ok) {
    try { ctx.ui.notify(aliasCheck.error, "error"); } catch {}
    return null;
  }

  const rawHost = await ctx.ui.input(`Machine "${aliasCheck.value}" — host or IP`, "e.g. 100.64.0.12 or gpu.tailnet.ts.net");
  if (!rawHost || !rawHost.trim()) return null;

  const defaultUser = (() => {
    try { return os.userInfo().username || "root"; } catch { return "root"; }
  })();
  const rawUser = await ctx.ui.input(
    `Machine "${aliasCheck.value}" — SSH user [default: ${defaultUser}]`,
    `${defaultUser} (Enter for default)`,
  );
  if (rawUser === undefined) return null;
  const user = rawUser.trim() || defaultUser;

  const rawPort = await ctx.ui.input(
    `Machine "${aliasCheck.value}" — SSH port [default: ${DEFAULT_SSH_PORT}]`,
    `${DEFAULT_SSH_PORT} (Enter for default)`,
  );
  if (rawPort === undefined) return null;
  const port = rawPort.trim() ? Number(rawPort.trim()) : DEFAULT_SSH_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    try { ctx.ui.notify("SSH port must be an integer between 1 and 65535.", "error"); } catch {}
    return null;
  }

  const rawMaxPeers = await ctx.ui.input(
    `Machine "${aliasCheck.value}" — max peers [default: ${DEFAULT_REMOTE_MAX_PEERS}]`,
    `${DEFAULT_REMOTE_MAX_PEERS} (Enter for default)`,
  );
  if (rawMaxPeers === undefined) return null;
  const maxPeers = rawMaxPeers.trim() ? Number(rawMaxPeers.trim()) : DEFAULT_REMOTE_MAX_PEERS;
  if (!Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 128) {
    try { ctx.ui.notify("maxPeers must be an integer between 1 and 128.", "error"); } catch {}
    return null;
  }

  const rawIdentity = await ctx.ui.input(`Machine "${aliasCheck.value}" — SSH identity file for Rex ssh:// (optional)`, "leave blank for ssh-agent / default");
  if (rawIdentity === undefined) return null;
  const identityFile = rawIdentity.trim() || undefined;

  return {
    alias: aliasCheck.value,
    host: rawHost.trim(),
    port,
    user,
    backend: "podman",
    maxPeers,
    ...(identityFile ? { identityFile } : {}),
  };
}

export async function promptEditMachine(
  ctx: ExtensionCommandContext,
  machine: RemoteMachineView,
): Promise<UpdateRemoteMachineInput | null> {
  const rawAlias = await ctx.ui.input(
    `Edit "${machine.alias}" — alias [current: ${machine.alias}]`,
    `${machine.alias} (Enter to keep)`,
  );
  if (rawAlias === undefined) return null;
  const candidateAlias = rawAlias.trim() || machine.alias;
  const aliasCheck = validateRemoteMachineAlias(candidateAlias);
  if (!aliasCheck.ok) {
    try { ctx.ui.notify(aliasCheck.error, "error"); } catch {}
    return null;
  }

  const rawHost = await ctx.ui.input(
    `Edit "${aliasCheck.value}" — host or IP [current: ${machine.host}]`,
    `${machine.host} (Enter to keep)`,
  );
  if (rawHost === undefined) return null;
  const host = rawHost.trim() || machine.host;

  const rawPort = await ctx.ui.input(
    `Edit "${aliasCheck.value}" — SSH port [current: ${machine.port}]`,
    `${machine.port} (Enter to keep)`,
  );
  if (rawPort === undefined) return null;
  const port = rawPort.trim() ? Number(rawPort.trim()) : machine.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    try { ctx.ui.notify("SSH port must be an integer between 1 and 65535.", "error"); } catch {}
    return null;
  }

  const rawUser = await ctx.ui.input(
    `Edit "${aliasCheck.value}" — SSH user [current: ${machine.user}]`,
    `${machine.user} (Enter to keep)`,
  );
  if (rawUser === undefined) return null;
  const user = rawUser.trim() || machine.user;

  const rawMaxPeers = await ctx.ui.input(
    `Edit "${aliasCheck.value}" — max peers [current: ${machine.maxPeers}]`,
    `${machine.maxPeers} (Enter to keep)`,
  );
  if (rawMaxPeers === undefined) return null;
  const maxPeers = rawMaxPeers.trim() ? Number(rawMaxPeers.trim()) : machine.maxPeers;
  if (!Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > MAX_REMOTE_MAX_PEERS) {
    try { ctx.ui.notify(`maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`, "error"); } catch {}
    return null;
  }

  const currentIdentity = machine.identityFile ?? "";
  const rawIdentity = await ctx.ui.input(
    `Edit "${aliasCheck.value}" — SSH identity file [current: ${currentIdentity || "none"}] (Enter to keep, "-" to clear)`,
    currentIdentity ? `${currentIdentity} (Enter to keep, - to clear)` : "leave blank for ssh-agent / default",
  );
  if (rawIdentity === undefined) return null;
  const trimmedIdentity = rawIdentity.trim();
  const hasIdentityUpdate = trimmedIdentity !== "";
  const nextIdentityFile = trimmedIdentity === "-" ? "" : trimmedIdentity;

  return {
    alias: machine.alias,
    ...(aliasCheck.value !== machine.alias ? { nextAlias: aliasCheck.value } : {}),
    host,
    port,
    user,
    maxPeers,
    ...(hasIdentityUpdate ? { identityFile: nextIdentityFile } : {}),
  };
}

export async function openComsMachinesOverlay(
  ctx: ExtensionCommandContext,
  deps: ComsMachinesOverlayDeps,
): Promise<void> {
  const openOverlay = deps.openOverlay ?? openListDetailOverlay;
  if (!hasInteractiveTui(ctx)) {
    const [machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity] = await Promise.all([
      deps.listMachines(),
      deps.getHubToken ? deps.getHubToken() : Promise.resolve(""),
      deps.getHubWsUrl ? deps.getHubWsUrl() : Promise.resolve(null),
      deps.getPodmanTargetImage ? deps.getPodmanTargetImage() : Promise.resolve(null),
      deps.getPoolCapacity ? deps.getPoolCapacity() : Promise.resolve(null),
    ]);
    try { ctx.ui?.notify?.(formatComsMachinesPlainText(machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity), "info"); } catch {}
    return;
  }

  const probeCache = new Map<string, RemoteMachineProbeResult>();
  let reselectId: string | undefined;
  let pendingNotice: OverlayNotice | undefined;

  if (deps.importFromRex) {
    const autoTimeoutMs =
      typeof deps.autoImportTimeoutMs === "number" && deps.autoImportTimeoutMs > 0
        ? deps.autoImportTimeoutMs
        : 3_000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const autoRes = await Promise.race([
        deps.importFromRex({ auto: true }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), autoTimeoutMs);
        }),
      ]);
      if (autoRes && autoRes.ok && autoRes.imported.length > 0) {
        const count = autoRes.imported.length;
        reselectId = autoRes.imported[0]?.alias;
        pendingNotice = {
          message: `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — press 'e' to enable`,
          level: "info",
        };
      } else if (autoRes === null) {
        log.debug("coms_machines_auto_import_rex_timed_out", { timeoutMs: autoTimeoutMs });
      } else if (!autoRes.ok) {
        log.debug("coms_machines_auto_import_rex_skipped", { error: autoRes.error });
      }
    } catch (err) {
      log.debug("coms_machines_auto_import_rex_error", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  type PendingAction =
    | { kind: "add" }
    | { kind: "import_rex" }
    | { kind: "edit"; machine: MachineRow }
    | { kind: "token" }
    | { kind: "sync"; machine: MachineRow }
    | { kind: "sync_image"; machine: MachineRow }
    | { kind: "sync_rex"; machine: MachineRow }
    | { kind: "probe"; machine: MachineRow }
    | { kind: "toggle"; machine: MachineRow }
    | { kind: "rotate"; machine: MachineRow }
    | { kind: "remove"; machine: MachineRow }
    | { kind: "inspect"; machine: MachineRow };

  for (;;) {
    const [currentMachines, hubToken, hubWsUrl, poolCapacity] = await Promise.all([
      deps.listMachines(),
      deps.getHubToken ? deps.getHubToken() : Promise.resolve(""),
      deps.getHubWsUrl ? deps.getHubWsUrl() : Promise.resolve(null),
      deps.getPoolCapacity ? deps.getPoolCapacity() : Promise.resolve(null),
    ]);
    const rows: MachineRow[] = currentMachines.map((m) => ({ ...m, id: m.alias }));
    let action: PendingAction | null = null;
    const initialNotice = pendingNotice;
    pendingNotice = undefined;

    await openOverlay<string, MachineRow>(ctx, {
      emptyMessage: "No remote machines configured. Press a to add a remote machine, R to import from Rex, or t to view hub token.",
      allowEmpty: true,
      initialSelectionId: reselectId,
      initialNotice,
      listSpec: {
        title: "Remote machines (Rex)",
        ...(hubToken
          ? {
              headerSuffix: (theme: Theme) =>
                theme.fg("muted", "hub token: ") + theme.fg("accent", hubToken),
            }
          : {}),
        countLabel: (items) => `${items.length} machine${items.length === 1 ? "" : "s"}`,
        borderTitle: (items) => {
          const enabled = items.filter((m) => m.enabled).length;
          if (poolCapacity) {
            return `remote machines (rex) · ${enabled}/${items.length} enabled · pool ${poolCapacity.total.active}/${formatPoolCapLimit(poolCapacity.total.max)} (local ${poolCapacity.local.active}/${formatPoolCapLimit(poolCapacity.local.max)}, remote ${poolCapacity.remote.active}/${poolCapacity.remote.max}) · pref: ${poolCapacity.placementPreference}`;
          }
          const activePeers = items.reduce((sum, m) => sum + m.activePeers, 0);
          return `remote machines (rex) · ${enabled}/${items.length} enabled · ${activePeers} active peer${activePeers === 1 ? "" : "s"}`;
        },
        emptyBody: () =>
          hubToken
            ? `No remote machines configured. Press a to add one, R to import from Rex (requires rex on both ends), or t to view hub token.`
            : "No remote machines configured. Press a to add one or R to import from Rex.",
        footerHints: "↑↓/jk navigate · Enter details · a add · R import rex · m edit · s sync · u sync rex · i sync image · p probe · t token · e enable/disable · r rotate · x remove · Esc close",
        listItems: () => rows,
        rowParts: (row, theme: Theme) => {
          const probe = probeCache.get(row.alias);
          const rexSt = probe?.rexStatus ?? row.rexStatus ?? null;
          const imgState = row.imageStatus?.syncState;
          const imgBadge =
            imgState === "ready"
              ? theme.fg("success", "img:ok")
              : imgState === "missing"
                ? theme.fg("warning", "img:missing")
                : imgState === "syncing"
                  ? theme.fg("accent", "img:syncing")
                  : imgState === "error"
                    ? theme.fg("error", "img:err")
                    : null;
          return {
            glyph: row.enabled ? theme.fg("success", "●") : theme.fg("muted", "○"),
            title: sanitizePeerText(row.alias, 40),
            idLabel: theme.fg("dim", `${sanitizePeerText(row.user, 32)}@${sanitizePeerText(row.host, 64)}:${row.port}`),
            rightParts: [
              row.enabled ? theme.fg("success", "enabled") : theme.fg("muted", "disabled"),
              theme.fg("accent", "🐳 podman"),
              theme.fg("dim", `peers:${row.activePeers}/${row.maxPeers}`),
              ...(rexSt?.versionMismatch || rexSt?.userAction?.reason === "local_outdated"
                ? [
                    theme.fg(
                      "warning",
                      rexSt.userAction?.reason === "local_outdated" ? "rex:hub-outdated" : "rex:mismatch",
                    ),
                  ]
                : []),
              ...(imgBadge ? [imgBadge] : []),
              ...(probe ? [probe.ok ? theme.fg("success", "probe:ok") : theme.fg("error", "probe:fail")] : []),
            ],
          };
        },
        onKey: (key, row) => {
          if (matchesOverlayKey(key, "a")) {
            action = { kind: "add" };
            return "close";
          }
          if (matchesOverlayKey(key, "R")) {
            if (row) reselectId = row.id;
            action = { kind: "import_rex" };
            return "close";
          }
          if (matchesOverlayKey(key, "m") && row) {
            reselectId = row.id;
            action = { kind: "edit", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "t")) {
            if (row) reselectId = row.id;
            action = { kind: "token" };
            return "close";
          }
          if (matchesOverlayKey(key, "s") && row) {
            reselectId = row.id;
            action = { kind: "sync", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "u") && row) {
            reselectId = row.id;
            action = { kind: "sync_rex", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "i") && row) {
            reselectId = row.id;
            action = { kind: "sync_image", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "p") && row) {
            reselectId = row.id;
            action = { kind: "probe", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "e") && row) {
            reselectId = row.id;
            action = { kind: "toggle", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "r") && row) {
            reselectId = row.id;
            action = { kind: "rotate", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "x") && row) {
            reselectId = row.id;
            action = { kind: "remove", machine: row };
            return "close";
          }
          return false;
        },
        onSelect: (row) => {
          reselectId = row.id;
          action = { kind: "inspect", machine: row };
        },
      },
    });

    const pending = action as PendingAction | null;
    if (!pending) return;

    if (pending.kind === "token") {
      await showHubTokenModal(ctx, hubToken, hubWsUrl);
      continue;
    }

    if (pending.kind === "inspect") {
      const rexPeers = deps.inspectRexPeers ? await deps.inspectRexPeers(pending.machine.alias).catch(() => []) : [];
      await showMachineDetailModal(
        ctx,
        pending.machine,
        hubToken,
        hubWsUrl,
        probeCache.get(pending.machine.alias),
        rexPeers,
      );
      continue;
    }

    if (pending.kind === "import_rex") {
      if (!deps.importFromRex) {
        pendingNotice = { message: "Importing from Rex is unavailable in this environment.", level: "warning" };
        continue;
      }
      let importOpts: {
        aliases?: string[];
        auto: false;
        maxPeersByAlias?: Record<string, number>;
      } = { auto: false };

      if (deps.discoverRexHosts) {
        const disc = await deps.discoverRexHosts();
        if (!disc.ok) {
          log.warn("coms_machines_discover_rex_failed", { error: disc.error });
          pendingNotice = { message: sanitizePeerText(disc.error, 240), level: "error" };
          continue;
        }
        const seenAliases = new Set<string>();
        const importable = disc.hosts.filter((h) => {
          if (!h.importable) return false;
          const key = h.alias.trim().toLowerCase();
          if (seenAliases.has(key)) return false;
          seenAliases.add(key);
          return true;
        });
        if (importable.length === 0) {
          if (disc.hosts.length === 0) {
            pendingNotice = { message: "No remote Rex machines discovered.", level: "info" };
          } else {
            const alreadyConfiguredCount = disc.hosts.filter((h) => h.alreadyConfigured).length;
            const otherSkippedCount = disc.hosts.length - alreadyConfiguredCount;
            const detail =
              alreadyConfiguredCount > 0 && otherSkippedCount > 0
                ? `${alreadyConfiguredCount} already configured, ${otherSkippedCount} skipped`
                : alreadyConfiguredCount > 0
                  ? `${alreadyConfiguredCount} already configured`
                  : `${otherSkippedCount} skipped`;
            pendingNotice = {
              message: `No new remote Rex machines to import (${detail}).`,
              level: "info",
            };
          }
          continue;
        }
        const maxPeersByAlias: Record<string, number> = {};
        const aliasesToImport: string[] = [];
        let aborted = false;
        for (const host of importable) {
          const displayLabel = sanitizePeerText(host.label || host.alias, 40);
          const target = `${sanitizePeerText(host.user, 32)}@${sanitizePeerText(host.host, 64)}:${host.port}`;
          let parsedMaxPeers: number | null = null;
          for (;;) {
            const rawMaxPeers = await ctx.ui.input(
              `Import Rex host "${displayLabel}" (${target}) — max peers [default: ${DEFAULT_REX_IMPORT_MAX_PEERS}]`,
              `${DEFAULT_REX_IMPORT_MAX_PEERS} (Enter for default)`,
            );
            if (rawMaxPeers === undefined) {
              pendingNotice = { message: "Rex import cancelled.", level: "info" };
              aborted = true;
              break;
            }
            const candidate = rawMaxPeers.trim()
              ? Number(rawMaxPeers.trim())
              : DEFAULT_REX_IMPORT_MAX_PEERS;
            if (Number.isInteger(candidate) && candidate >= 1 && candidate <= MAX_REMOTE_MAX_PEERS) {
              parsedMaxPeers = candidate;
              break;
            }
            try {
              ctx.ui.notify(
                `maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`,
                "error",
              );
            } catch {}
          }
          if (aborted || parsedMaxPeers === null) break;
          maxPeersByAlias[host.alias] = parsedMaxPeers;
          aliasesToImport.push(host.label);
        }
        if (aborted) continue;
        importOpts = { auto: false, aliases: aliasesToImport, maxPeersByAlias };
      }

      const res = await deps.importFromRex(importOpts);
      if (!res.ok) {
        log.warn("coms_machines_import_rex_failed", { error: res.error });
        pendingNotice = { message: sanitizePeerText(res.error, 240), level: "error" };
        continue;
      }
      if (res.imported.length > 0) {
        reselectId = res.imported[0]?.alias;
        const count = res.imported.length;
        pendingNotice = {
          message: `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — press 'e' to enable`,
          level: "info",
        };
      } else if (res.skipped.length > 0) {
        pendingNotice = {
          message: `No new remote Rex machines to import (${res.skipped.length} already configured).`,
          level: "info",
        };
      } else {
        pendingNotice = { message: "No remote Rex machines discovered.", level: "info" };
      }
      continue;
    }

    if (pending.kind === "add") {
      const input = await promptAddMachine(ctx);
      if (!input) continue;
      const res = await deps.addMachine(input);
      if (!res.ok) {
        log.warn("coms_machines_add_failed", { alias: input.alias, error: res.error });
        pendingNotice = { message: sanitizePeerText(res.error, 300), level: "error" };
        continue;
      }
      reselectId = res.machine.alias;
      if (res.provisioning?.ok) {
        pendingNotice = {
          message: `Added ${res.machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured via Rex to connect to ${res.provisioning.hubWsUrl} (just run pi on ${res.machine.host}!).`,
          level: "info",
        };
      } else if (res.provisioning && !res.provisioning.ok) {
        pendingNotice = {
          message: `Added ${res.machine.alias}, but remote Rex auto-config failed: ${sanitizePeerText(res.provisioning.error, 200)} (press s to retry sync or t to view hub token).`,
          level: "warning",
        };
      } else {
        pendingNotice = {
          message: `Added remote machine "${res.machine.alias}" (${res.machine.backend}).`,
          level: "info",
        };
      }
      continue;
    }

    if (pending.kind === "edit") {
      if (!deps.updateMachine) {
        pendingNotice = { message: "Editing remote machines is unavailable in this environment.", level: "warning" };
        continue;
      }
      const input = await promptEditMachine(ctx, pending.machine);
      if (!input) continue;
      const res = await deps.updateMachine(input);
      if (!res.ok) {
        log.warn("coms_machines_update_failed", { alias: input.alias, error: res.error });
        pendingNotice = { message: sanitizePeerText(res.error, 200), level: "error" };
        continue;
      }
      if (res.machine.alias !== pending.machine.alias) {
        probeCache.delete(pending.machine.alias);
      }
      reselectId = res.machine.alias;
      if (res.sync?.attempted && res.sync.ok) {
        pendingNotice = {
          message: `Updated ${res.machine.alias} (${res.machine.user}@${res.machine.host}:${res.machine.port}, maxPeers=${res.machine.maxPeers}) — remote ~/.pi/pi-config-settings.json synced via Rex to ${res.sync.hubWsUrl}.`,
          level: "info",
        };
      } else if (res.sync?.attempted && !res.sync.ok) {
        pendingNotice = {
          message: `Updated ${res.machine.alias}, but remote Rex config re-sync failed: ${sanitizePeerText(res.sync.error, 200)} (press s to retry sync).`,
          level: "warning",
        };
      } else {
        pendingNotice = {
          message: `Updated remote machine "${res.machine.alias}" (${res.machine.user}@${res.machine.host}:${res.machine.port}, maxPeers=${res.machine.maxPeers}).`,
          level: "info",
        };
      }
      continue;
    }

    if (pending.kind === "sync") {
      if (!deps.syncMachine) {
        pendingNotice = { message: "Rex config sync is unavailable in this environment.", level: "warning" };
        continue;
      }
      try { ctx.ui?.notify?.(`Syncing hub config to "${pending.machine.alias}" via Rex…`, "info"); } catch {}
      const syncRes = await deps.syncMachine(pending.machine.alias);
      if (syncRes.ok) {
        pendingNotice = {
          message: `Synced ${pending.machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured via Rex to connect to ${syncRes.hubWsUrl} (just run pi on ${pending.machine.host}!).`,
          level: "info",
        };
      } else {
        pendingNotice = {
          message: `Rex config sync failed for ${pending.machine.alias}: ${sanitizePeerText(syncRes.error, 200)}`,
          level: "warning",
        };
      }
      continue;
    }

    if (pending.kind === "sync_rex") {
      if (!deps.syncRex) {
        pendingNotice = { message: "Rex version sync is unavailable in this environment.", level: "warning" };
        continue;
      }
      try { ctx.ui?.notify?.(`Syncing Rex version on "${pending.machine.alias}"…`, "info"); } catch {}
      let syncRexRes = await deps.syncRex(pending.machine.alias, { forceRestart: false });
      if (syncRexRes.status === "restart_required" && syncRexRes.reason === "active_peers") {
        const activeList = (syncRexRes.activePeers ?? []).join(", ") || "(unknown peers)";
        const confirm = await ctx.ui.input(
          `Active supervised peer(s) on "${pending.machine.alias}": ${activeList}. Type "${pending.machine.alias}" to Force Restart Rex (tears down active peer blocks), or leave blank to cancel`,
          "",
        );
        if (confirm && confirm.trim() === pending.machine.alias) {
          try { ctx.ui?.notify?.(`Force-restarting Rex sync on "${pending.machine.alias}"…`, "info"); } catch {}
          syncRexRes = await deps.syncRex(pending.machine.alias, { forceRestart: true });
        } else {
          pendingNotice = {
            message: `Rex sync paused for ${pending.machine.alias} (stop active peers: ${activeList} or confirm Force Restart).`,
            level: "warning",
          };
          continue;
        }
      }
      if (syncRexRes.status === "up_to_date") {
        probeCache.delete(pending.machine.alias);
        pendingNotice = {
          message: `Rex on ${pending.machine.alias} is already up to date (${syncRexRes.localVersion ?? "matched"}).`,
          level: "info",
        };
      } else if (syncRexRes.status === "synced") {
        probeCache.delete(pending.machine.alias);
        pendingNotice = {
          message: `Synced Rex on ${pending.machine.alias} (${syncRexRes.remoteVersionBefore ?? "?"} → ${syncRexRes.remoteVersionAfter ?? "?"}, restarted).`,
          level: "info",
        };
      } else {
        const detailLines: string[] = [
          `Machine   ${sanitizePeerText(pending.machine.alias, 32)} (${syncRexRes.target})`,
          `Status    ${syncRexRes.status} (${syncRexRes.reason})`,
          `Local     ${syncRexRes.localVersion ?? "unknown"} (${syncRexRes.channel})`,
          `Remote    ${syncRexRes.remoteVersionBefore ?? "unknown"}${syncRexRes.remoteVersionAfter && syncRexRes.remoteVersionAfter !== syncRexRes.remoteVersionBefore ? ` → ${syncRexRes.remoteVersionAfter}` : ""}`,
          ...(syncRexRes.error ? ["", `Details: ${syncRexRes.error}`] : []),
          ...(syncRexRes.userAction ? formatRexUserActionLines(syncRexRes.userAction) : []),
        ];
        await ctx.ui.custom(
          (tui: any, theme: Theme, _kb: any, done: (value: null) => void) =>
            new OverlayScrollDetail(
              tui,
              theme,
              {
                footerHints: "↑↓/jk scroll · Esc back",
                getHeader: (t) =>
                  t.fg(
                    syncRexRes.status === "failed" ? "error" : "warning",
                    t.bold(`Sync Rex · ${sanitizePeerText(pending.machine.alias, 32)} — ${syncRexRes.status}`),
                  ),
                getBodyLines: () => detailLines,
              },
              done,
            ),
          OVERLAY_OPTS,
        );
      }
      continue;
    }

    if (pending.kind === "sync_image") {
      if (!deps.syncMachineImage) {
        pendingNotice = { message: "Podman image sync is unavailable in this environment.", level: "warning" };
        continue;
      }
      try { ctx.ui?.notify?.(`Syncing Podman image to "${pending.machine.alias}"…`, "info"); } catch {}
      const syncImgRes = await deps.syncMachineImage(pending.machine.alias);
      if (syncImgRes.ok) {
        pendingNotice = {
          message: `Synced ${syncImgRes.targetImage} to ${pending.machine.alias} (${syncImgRes.method}, ${Math.round(syncImgRes.durationMs / 1000)}s).`,
          level: "info",
        };
      } else {
        pendingNotice = {
          message: `Podman image sync failed for ${pending.machine.alias}: ${sanitizePeerText(syncImgRes.error, 220)}`,
          level: "error",
        };
      }
      continue;
    }

    if (pending.kind === "probe") {
      try { ctx.ui?.notify?.(`Probing remote machine "${pending.machine.alias}"…`, "info"); } catch {}
      const probeRes = await deps.probeMachine(pending.machine.alias);
      probeCache.set(pending.machine.alias, probeRes);
      const probeLines = formatProbeSummaryLines(probeRes);
      await ctx.ui.custom(
        (tui: any, theme: Theme, _kb: any, done: (value: null) => void) =>
          new OverlayScrollDetail(
            tui,
            theme,
            {
              footerHints: "↑↓/jk scroll · Esc back",
              getHeader: (t) =>
                t.fg(
                  probeRes.ok ? "success" : "error",
                  t.bold(`Probe ${sanitizePeerText(probeRes.alias, 32)} — ${probeRes.ok ? "OK" : "FAILED"}`),
                ),
              getBodyLines: () => probeLines,
            },
            done,
          ),
        OVERLAY_OPTS,
      );
      continue;
    }

    if (pending.kind === "toggle") {
      const nextEnabled = !pending.machine.enabled;
      if (nextEnabled && pending.machine.rexImported === true && pending.machine.maxPeersConfirmed !== true) {
        const displayLabel = sanitizePeerText(pending.machine.alias, 40);
        let parsedMaxPeers: number | null = null;
        for (;;) {
          const rawMaxPeers = await ctx.ui.input(
            `Enable "${displayLabel}" — max peers [current: ${pending.machine.maxPeers}]`,
            `${pending.machine.maxPeers} (Enter to keep)`,
          );
          if (rawMaxPeers === undefined) {
            pendingNotice = { message: `Enable cancelled for "${displayLabel}".`, level: "info" };
            break;
          }
          const candidate = rawMaxPeers.trim() ? Number(rawMaxPeers.trim()) : pending.machine.maxPeers;
          if (Number.isInteger(candidate) && candidate >= 1 && candidate <= MAX_REMOTE_MAX_PEERS) {
            parsedMaxPeers = candidate;
            break;
          }
          try {
            ctx.ui.notify(
              `maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`,
              "error",
            );
          } catch {}
        }
        if (parsedMaxPeers === null) {
          continue;
        }
        if (deps.updateMachine) {
          const updateRes = await deps.updateMachine({
            alias: pending.machine.alias,
            maxPeers: parsedMaxPeers,
            enabled: true,
          });
          if (!updateRes.ok) {
            log.warn("coms_machines_enable_update_failed", {
              alias: pending.machine.alias,
              maxPeers: parsedMaxPeers,
              error: updateRes.error,
            });
            pendingNotice = { message: sanitizePeerText(updateRes.error, 180), level: "error" };
          } else {
            pendingNotice = {
              message: `Machine "${updateRes.machine.alias}" enabled (maxPeers=${updateRes.machine.maxPeers}).`,
              level: "info",
            };
          }
          continue;
        }
        if (parsedMaxPeers !== pending.machine.maxPeers) {
          pendingNotice = {
            message: "Updating maxPeers is unavailable in this environment.",
            level: "warning",
          };
          continue;
        }
      }
      const res = await deps.setMachineEnabled(pending.machine.alias, nextEnabled);
      if (!res.ok) {
        pendingNotice = { message: sanitizePeerText(res.error, 180), level: "error" };
      } else {
        const disc = res.disconnectedPeers > 0 ? ` · disconnected ${res.disconnectedPeers} peer(s)` : "";
        pendingNotice = {
          message: `Machine "${res.machine.alias}" ${nextEnabled ? "enabled" : "disabled"}${disc}.`,
          level: "info",
        };
      }
      continue;
    }

    if (pending.kind === "rotate") {
      const confirm = await ctx.ui.input(
        `Rotate bearer token for "${pending.machine.alias}"? Type alias to confirm`,
        pending.machine.alias,
      );
      if (!confirm || confirm.trim() !== pending.machine.alias) {
        pendingNotice = { message: "Token rotation cancelled.", level: "info" };
        continue;
      }
      const res = await deps.rotateMachineToken(pending.machine.alias);
      if (!res.ok) {
        pendingNotice = { message: sanitizePeerText(res.error, 180), level: "error" };
        continue;
      }
      const disc = res.disconnectedPeers > 0 ? ` (disconnected ${res.disconnectedPeers} active peer(s))` : "";
      if (res.provisioning?.ok) {
        pendingNotice = {
          message: `Rotated token for ${res.machine.alias}${disc} — remote ~/.pi/pi-config-settings.json synced to ${res.provisioning.hubWsUrl}.`,
          level: "info",
        };
      } else if (res.provisioning && !res.provisioning.ok) {
        pendingNotice = {
          message: `Rotated token for ${res.machine.alias}${disc}, but SSH sync failed: ${sanitizePeerText(res.provisioning.error, 180)}`,
          level: "warning",
        };
      } else {
        pendingNotice = { message: `Rotated token for "${res.machine.alias}"${disc}.`, level: "info" };
      }
      continue;
    }

    if (pending.kind === "remove") {
      const confirm = await ctx.ui.input(
        `Remove remote machine "${pending.machine.alias}"? Type alias to confirm`,
        pending.machine.alias,
      );
      if (!confirm || confirm.trim() !== pending.machine.alias) {
        pendingNotice = { message: "Machine removal cancelled.", level: "info" };
        continue;
      }
      const res = await deps.removeMachine(pending.machine.alias);
      if (!res.ok) {
        pendingNotice = { message: sanitizePeerText(res.error, 180), level: "error" };
      } else {
        probeCache.delete(pending.machine.alias);
        reselectId = undefined;
        pendingNotice = {
          message: `Removed remote machine "${res.alias}" (revoked ${res.revokedTokens} token(s), disconnected ${res.disconnectedPeers} peer(s)).`,
          level: "info",
        };
      }
    }
  }
}
