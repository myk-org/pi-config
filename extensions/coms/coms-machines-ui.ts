/**
 * /coms-machines TUI overlay (#1895) — manage the global `remote_machines` pool:
 * list, add (auto-provisions remote `~/.pi/pi-config-settings.json` over passwordless SSH),
 * sync config, probe bidirectional SSH/hub connectivity, view reusable `pi_ws_hub_token`,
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
  DEFAULT_SSH_PORT,
  buildMachineSshCommand,
  resolveEffectiveMachineTransport,
  validateRemoteMachineAlias,
  type ProvisionRemoteHubConfigResult,
  type RedactedRemoteMachineRecord,
  type RemoteMachineBackend,
  type RemoteMachineImageStatus,
  type RemoteMachineProbeResult,
  type RemoteMachineTransport,
  type SyncRemotePodmanImageResult,
} from "../shared/remote-machines.js";
import { buildRexMachineConnectCommand, buildRexRecommendation, formatRexSshTarget } from "../shared/rex-remote.js";
import { sanitizePeerText } from "./peer-text.js";

const log = createLogger("coms-machines-ui");

export interface RemoteMachineView extends RedactedRemoteMachineRecord {
  activePeers: number;
  imageStatus?: RemoteMachineImageStatus;
}

export interface AddRemoteMachineInput {
  alias: string;
  host: string;
  port: number;
  user: string;
  backend: RemoteMachineBackend;
  transport?: RemoteMachineTransport;
  maxPeers: number;
  identityFile?: string;
}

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

export type SetTransportOutcome =
  | { ok: true; machine: RedactedRemoteMachineRecord }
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
  addMachine: (input: AddRemoteMachineInput) => Promise<AddMachineOutcome>;
  syncMachine?: (alias: string) => Promise<SyncMachineOutcome>;
  syncMachineImage?: (alias: string) => Promise<SyncRemotePodmanImageResult>;
  getHubToken?: () => string | Promise<string>;
  getHubWsUrl?: () => string | null | Promise<string | null>;
  getPodmanTargetImage?: () => string | null | Promise<string | null>;
  isEnabled?: () => boolean | Promise<boolean>;
  getGlobalBackend?: () => RemoteMachineTransport | Promise<RemoteMachineTransport>;
  setMachineTransport?: (alias: string, transport: RemoteMachineTransport | null) => Promise<SetTransportOutcome>;
  inspectRexPeers?: (alias: string) => Promise<MachineRexPeerInspectView[]>;
  probeMachine: (alias: string) => Promise<RemoteMachineProbeResult>;
  setMachineEnabled: (alias: string, enabled: boolean) => Promise<ToggleMachineOutcome>;
  rotateMachineToken: (alias: string) => Promise<RotateMachineTokenOutcome>;
  removeMachine: (alias: string) => Promise<RemoveMachineOutcome>;
  openOverlay?: typeof openListDetailOverlay;
}

type MachineRow = RemoteMachineView & { id: string };

/** Plain-text formatter for non-interactive / headless `/coms-machines` invocations. */
export function formatComsMachinesPlainText(
  machines: readonly RemoteMachineView[],
  hubToken?: string,
  hubWsUrl?: string | null,
  globalBackend: RemoteMachineTransport = "ssh",
  enabled: boolean = true,
  podmanTargetImage?: string | null,
): string {
  const tokenLines: string[] = [];
  tokenLines.push(`Default transport backend (remote_machine_backend): ${globalBackend}`);
  if (podmanTargetImage) {
    tokenLines.push(`Target Podman image: ${podmanTargetImage}`);
  }
  if (hubToken) {
    tokenLines.push(`Hub token (pi_ws_hub_token): ${hubToken}`);
  }
  if (hubWsUrl) {
    tokenLines.push(`Hub WS URL: ${hubWsUrl}`);
  }
  const sampleTarget = machines.length > 0 ? formatRexSshTarget(machines[0]!) : null;
  const rexRec = buildRexRecommendation({ enabled, backend: globalBackend, target: sampleTarget });
  if (rexRec) {
    tokenLines.push("", rexRec.message);
  }
  const suffix = tokenLines.length > 0 ? `\n${tokenLines.join("\n")}` : "";
  if (machines.length === 0) {
    return `No remote machines configured. Run /coms-machines in an interactive TUI to add one (or connect directly with pi_ws_hub_token).${suffix}`;
  }
  const lines = machines.map((m) => {
    const status = m.enabled ? "enabled" : "disabled";
    const icon = m.backend === "podman" ? "🐳" : "💻";
    const effTransport = resolveEffectiveMachineTransport(m, globalBackend);
    const transportTag = m.transport ? `transport:${m.transport}` : `transport:${effTransport} (default)`;
    const target = `${sanitizePeerText(m.user, 40)}@${sanitizePeerText(m.host, 80)}:${m.port}`;
    const imgSummary =
      m.backend === "podman" && m.imageStatus
        ? ` · img:${m.imageStatus.syncState}${m.imageStatus.targetImage ? ` (${sanitizePeerText(m.imageStatus.targetImage, 64)})` : ""}`
        : "";
    return `${m.enabled ? "●" : "○"} ${sanitizePeerText(m.alias, 32)} (${status} · ${icon} ${m.backend} · ${transportTag} · peers ${m.activePeers}/${m.maxPeers}${imgSummary}) — ${target}`;
  });
  return `${machines.length} remote machine(s):\n${lines.join("\n")}${suffix}`;
}

function formatProbeSummaryLines(res: RemoteMachineProbeResult): string[] {
  const transportLabel = res.transport ?? "ssh";
  const lines: string[] = [
    `Machine     ${sanitizePeerText(res.alias, 32)} (${res.backend} · transport: ${transportLabel})`,
    `Overall     ${res.ok ? "OK — ready for remote spawns" : "FAILED"}`,
    ...(transportLabel === "rex" && res.rexStatus
      ? [
          `Rex local   ${res.rexStatus.localOk ? `ok (${sanitizePeerText(res.rexStatus.localVersion ?? "installed", 40)})` : "MISSING"}`,
          `Rex remote  ${res.rexStatus.remoteOk === true ? `ok (${sanitizePeerText(res.rexStatus.remoteVersion ?? "connected", 40)}${res.rexStatus.apiRev ? ` · api rev ${res.rexStatus.apiRev}` : ""})` : res.rexStatus.remoteOk === false ? "MISSING/UNREACHABLE" : "not probed (local rex missing)"}`,
        ]
      : [`SSH         ${res.sshOk ? "ok" : "failed"}`]),
    `Backend     ${res.backendOk ? "ok" : "failed"}`,
    `Hub reverse ${res.reverseHubOk ? "ok" : "failed"} (${sanitizePeerText(res.hubProbeUrl, 120)})`,
    `Latency     ${res.latencyMs}ms`,
  ];
  if (res.backend === "podman") {
    if (res.targetImage) {
      lines.push(`Target img  ${sanitizePeerText(res.targetImage, 120)}`);
    }
    if (typeof res.imagePresent === "boolean") {
      lines.push(`Image ok    ${res.imagePresent ? "present on remote" : "missing (auto-synced on spawn or press i)"}`);
    }
    if (Array.isArray(res.remoteImages) && res.remoteImages.length > 0) {
      lines.push(`Remote imgs ${res.remoteImages.map((t) => sanitizePeerText(t, 80)).join(", ")}`);
    }
  }
  const verParts: string[] = [];
  if (res.versions.podman) verParts.push(`podman: ${sanitizePeerText(res.versions.podman, 60)}`);
  if (res.versions.node) verParts.push(`node: ${sanitizePeerText(res.versions.node, 40)}`);
  if (res.versions.pi) verParts.push(`pi: ${sanitizePeerText(res.versions.pi, 40)}`);
  if (res.versions.git) verParts.push(`git: ${sanitizePeerText(res.versions.git, 40)}`);
  if (res.versions.uv) verParts.push(`uv: ${sanitizePeerText(res.versions.uv, 40)}`);
  if (verParts.length > 0) {
    lines.push(`Versions    ${verParts.join(" · ")}`);
  }
  if (res.errors.length > 0) {
    lines.push("");
    lines.push("Errors:");
    for (const err of res.errors) {
      lines.push(`  • ${sanitizePeerText(err, 220)}`);
    }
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
  globalBackend: RemoteMachineTransport,
  lastProbe?: RemoteMachineProbeResult,
  rexPeers?: readonly MachineRexPeerInspectView[],
): Promise<void> {
  const effTransport = resolveEffectiveMachineTransport(machine, globalBackend);
  const connectPreview =
    effTransport === "rex"
      ? buildRexMachineConnectCommand(machine)
      : buildMachineSshCommand(machine, { includeIdentityFile: true });
  const transportText = machine.transport
    ? `${machine.transport} (override; global default: ${globalBackend})`
    : `${effTransport} (inherited from remote_machine_backend)`;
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
    ["Transport", transportText],
    ["Capacity", `${machine.activePeers} active / ${machine.maxPeers} max peers`],
    ["Hub token", hubToken || "(unset)"],
    ...(hubWsUrl ? [["Hub WS URL", sanitizePeerText(hubWsUrl, 120)] as [string, string]] : []),
    ...(machine.identityFile ? [["Identity", sanitizePeerText(machine.identityFile, 120)] as [string, string]] : []),
    ["Verify IP", machine.verifySourceIp ? "yes" : "no"],
    ["Created", sanitizePeerText(machine.createdAt, 40)],
    [effTransport === "rex" ? "Rex base" : "SSH base", sanitizePeerText(connectPreview, 200)],
    ...(machine.backend === "podman"
      ? [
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
        ]
      : []),
    ...(lastProbe
      ? [
          ["Last probe", `${lastProbe.ok ? "OK" : "FAILED"} (${lastProbe.latencyMs}ms)`] as [string, string],
          ...lastProbe.errors.map((e, i): [string, string] => [i === 0 ? "Probe err" : "", sanitizePeerText(e, 200)]),
        ]
      : []),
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

async function promptAddMachine(ctx: ExtensionCommandContext): Promise<AddRemoteMachineInput | null> {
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
  const rawUser = await ctx.ui.input(`Machine "${aliasCheck.value}" — SSH user`, defaultUser);
  if (rawUser === undefined) return null;
  const user = rawUser.trim() || defaultUser;

  const rawPort = await ctx.ui.input(`Machine "${aliasCheck.value}" — SSH port`, String(DEFAULT_SSH_PORT));
  if (rawPort === undefined) return null;
  const port = rawPort.trim() ? Number(rawPort.trim()) : DEFAULT_SSH_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    try { ctx.ui.notify("SSH port must be an integer between 1 and 65535.", "error"); } catch {}
    return null;
  }

  const rawBackend = await ctx.ui.input(`Machine "${aliasCheck.value}" — backend (podman or native)`, "podman");
  if (rawBackend === undefined) return null;
  const backendNorm = (rawBackend.trim() || "podman").toLowerCase();
  if (backendNorm !== "podman" && backendNorm !== "native") {
    try { ctx.ui.notify('Backend must be "podman" or "native".', "error"); } catch {}
    return null;
  }

  const rawTransport = await ctx.ui.input(
    `Machine "${aliasCheck.value}" — transport override (blank = global default, ssh, or rex)`,
    "leave blank to inherit remote_machine_backend",
  );
  if (rawTransport === undefined) return null;
  const transportNorm = rawTransport.trim().toLowerCase();
  let transport: RemoteMachineTransport | undefined;
  if (transportNorm) {
    if (transportNorm !== "ssh" && transportNorm !== "rex") {
      try { ctx.ui.notify('Transport must be blank, "ssh", or "rex".', "error"); } catch {}
      return null;
    }
    transport = transportNorm;
  }

  const rawMaxPeers = await ctx.ui.input(`Machine "${aliasCheck.value}" — max peers`, String(DEFAULT_REMOTE_MAX_PEERS));
  if (rawMaxPeers === undefined) return null;
  const maxPeers = rawMaxPeers.trim() ? Number(rawMaxPeers.trim()) : DEFAULT_REMOTE_MAX_PEERS;
  if (!Number.isInteger(maxPeers) || maxPeers < 1 || maxPeers > 128) {
    try { ctx.ui.notify("maxPeers must be an integer between 1 and 128.", "error"); } catch {}
    return null;
  }

  const rawIdentity = await ctx.ui.input(`Machine "${aliasCheck.value}" — SSH identity file (optional)`, "leave blank for ssh-agent / default");
  if (rawIdentity === undefined) return null;
  const identityFile = rawIdentity.trim() || undefined;

  return {
    alias: aliasCheck.value,
    host: rawHost.trim(),
    port,
    user,
    backend: backendNorm,
    ...(transport ? { transport } : {}),
    maxPeers,
    ...(identityFile ? { identityFile } : {}),
  };
}

export async function openComsMachinesOverlay(
  ctx: ExtensionCommandContext,
  deps: ComsMachinesOverlayDeps,
): Promise<void> {
  const openOverlay = deps.openOverlay ?? openListDetailOverlay;
  if (!hasInteractiveTui(ctx)) {
    const [machines, hubToken, hubWsUrl, globalBackend, poolEnabled, podmanTargetImage] = await Promise.all([
      deps.listMachines(),
      deps.getHubToken ? deps.getHubToken() : Promise.resolve(""),
      deps.getHubWsUrl ? deps.getHubWsUrl() : Promise.resolve(null),
      deps.getGlobalBackend ? deps.getGlobalBackend() : Promise.resolve("ssh" as RemoteMachineTransport),
      deps.isEnabled ? deps.isEnabled() : Promise.resolve(true),
      deps.getPodmanTargetImage ? deps.getPodmanTargetImage() : Promise.resolve(null),
    ]);
    try { ctx.ui?.notify?.(formatComsMachinesPlainText(machines, hubToken, hubWsUrl, globalBackend, poolEnabled, podmanTargetImage), "info"); } catch {}
    return;
  }

  const probeCache = new Map<string, RemoteMachineProbeResult>();
  let reselectId: string | undefined;
  let pendingNotice: OverlayNotice | undefined;
  let shownRexNotice = false;

  type PendingAction =
    | { kind: "add" }
    | { kind: "token" }
    | { kind: "sync"; machine: MachineRow }
    | { kind: "sync_image"; machine: MachineRow }
    | { kind: "probe"; machine: MachineRow }
    | { kind: "toggle"; machine: MachineRow }
    | { kind: "transport"; machine: MachineRow }
    | { kind: "rotate"; machine: MachineRow }
    | { kind: "remove"; machine: MachineRow }
    | { kind: "inspect"; machine: MachineRow };

  for (;;) {
    const [currentMachines, hubToken, hubWsUrl, globalBackend, poolEnabled] = await Promise.all([
      deps.listMachines(),
      deps.getHubToken ? deps.getHubToken() : Promise.resolve(""),
      deps.getHubWsUrl ? deps.getHubWsUrl() : Promise.resolve(null),
      deps.getGlobalBackend ? deps.getGlobalBackend() : Promise.resolve("ssh" as RemoteMachineTransport),
      deps.isEnabled ? deps.isEnabled() : Promise.resolve(true),
    ]);
    const rows: MachineRow[] = currentMachines.map((m) => ({ ...m, id: m.alias }));
    let action: PendingAction | null = null;
    let initialNotice = pendingNotice;
    pendingNotice = undefined;
    if (!initialNotice && !shownRexNotice && poolEnabled && globalBackend === "ssh") {
      const sampleTarget = rows.length > 0 ? formatRexSshTarget(rows[0]!) : null;
      const rexRec = buildRexRecommendation({ enabled: poolEnabled, backend: globalBackend, target: sampleTarget });
      if (rexRec) {
        shownRexNotice = true;
        initialNotice = {
          message: `Tip: Rex is recommended (${rexRec.localInstallUrl} + ${rexRec.remoteInstallCommand}). Switch remote_machine_backend to "rex" in /pi-config-settings or ask Pi.`,
          level: "info",
        };
      }
    }

    await openOverlay<string, MachineRow>(ctx, {
      emptyMessage: "No remote machines configured. Press a to add a remote machine or t to view hub token.",
      allowEmpty: true,
      initialSelectionId: reselectId,
      initialNotice,
      listSpec: {
        title: "Remote machines",
        headerSuffix: (theme: Theme) =>
          theme.fg("muted", "backend: ") +
          theme.fg("accent", globalBackend) +
          (hubToken ? theme.fg("muted", " · hub token: ") + theme.fg("accent", hubToken) : ""),
        countLabel: (items) => `${items.length} machine${items.length === 1 ? "" : "s"}`,
        borderTitle: (items) => {
          const enabled = items.filter((m) => m.enabled).length;
          const activePeers = items.reduce((sum, m) => sum + m.activePeers, 0);
          return `remote machines (${globalBackend}) · ${enabled}/${items.length} enabled · ${activePeers} active peer${activePeers === 1 ? "" : "s"}`;
        },
        emptyBody: () =>
          hubToken
            ? `No remote machines configured. Press a to add one or t to view hub token.`
            : "No remote machines configured. Press a to add one.",
        footerHints: "↑↓/jk navigate · Enter details · a add · b transport · s sync · i sync image · p probe · t token · e enable/disable · r rotate · x remove · Esc close",
        listItems: () => rows,
        rowParts: (row, theme: Theme) => {
          const probe = probeCache.get(row.alias);
          const effTransport = resolveEffectiveMachineTransport(row, globalBackend);
          const transportBadge = row.transport ? `${row.transport}*` : effTransport;
          const imgState = row.backend === "podman" ? row.imageStatus?.syncState : undefined;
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
              theme.fg("accent", row.backend === "podman" ? "🐳 podman" : "💻 native"),
              theme.fg(effTransport === "rex" ? "accent" : "dim", `[${transportBadge}]`),
              theme.fg("dim", `peers:${row.activePeers}/${row.maxPeers}`),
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
          if (matchesOverlayKey(key, "t")) {
            if (row) reselectId = row.id;
            action = { kind: "token" };
            return "close";
          }
          if (matchesOverlayKey(key, "b") && row) {
            reselectId = row.id;
            action = { kind: "transport", machine: row };
            return "close";
          }
          if (matchesOverlayKey(key, "s") && row) {
            reselectId = row.id;
            action = { kind: "sync", machine: row };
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
        globalBackend,
        probeCache.get(pending.machine.alias),
        rexPeers,
      );
      continue;
    }

    if (pending.kind === "transport") {
      if (!deps.setMachineTransport) {
        pendingNotice = { message: "Per-machine transport override is unavailable in this environment.", level: "warning" };
        continue;
      }
      // Cycle: undefined (inherit) -> "rex" -> "ssh" -> undefined (inherit)
      const nextTransport: RemoteMachineTransport | null =
        pending.machine.transport === undefined ? "rex" : pending.machine.transport === "rex" ? "ssh" : null;
      const res = await deps.setMachineTransport(pending.machine.alias, nextTransport);
      if (res.ok) {
        const label = nextTransport ?? `inherit (${globalBackend})`;
        pendingNotice = {
          message: `Transport for "${pending.machine.alias}" set to ${label}.`,
          level: "info",
        };
      } else {
        pendingNotice = { message: sanitizePeerText(res.error, 180), level: "error" };
      }
      continue;
    }

    if (pending.kind === "add") {
      const input = await promptAddMachine(ctx);
      if (!input) continue;
      const res = await deps.addMachine(input);
      if (!res.ok) {
        log.warn("coms_machines_add_failed", { alias: input.alias, error: res.error });
        pendingNotice = { message: sanitizePeerText(res.error, 180), level: "error" };
        continue;
      }
      reselectId = res.machine.alias;
      if (res.provisioning?.ok) {
        pendingNotice = {
          message: `Added ${res.machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured to connect to ${res.provisioning.hubWsUrl} (just run pi on ${res.machine.host}!).`,
          level: "info",
        };
      } else if (res.provisioning && !res.provisioning.ok) {
        const addedTransport = resolveEffectiveMachineTransport(res.machine, globalBackend);
        pendingNotice = {
          message: `Added ${res.machine.alias}, but remote ${addedTransport === "rex" ? "Rex" : "SSH"} auto-config failed: ${sanitizePeerText(res.provisioning.error, 200)} (press s to retry sync or t to view hub token).`,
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

    if (pending.kind === "sync") {
      const syncTransport = resolveEffectiveMachineTransport(pending.machine, globalBackend);
      const transportLabel = syncTransport === "rex" ? "Rex" : "SSH";
      if (!deps.syncMachine) {
        pendingNotice = { message: `${transportLabel} config sync is unavailable in this environment.`, level: "warning" };
        continue;
      }
      try { ctx.ui?.notify?.(`Syncing hub config to "${pending.machine.alias}" via ${transportLabel}…`, "info"); } catch {}
      const syncRes = await deps.syncMachine(pending.machine.alias);
      if (syncRes.ok) {
        pendingNotice = {
          message: `Synced ${pending.machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured to connect to ${syncRes.hubWsUrl} (just run pi on ${pending.machine.host}!).`,
          level: "info",
        };
      } else {
        pendingNotice = {
          message: `${transportLabel} config sync failed for ${pending.machine.alias}: ${sanitizePeerText(syncRes.error, 200)}`,
          level: "warning",
        };
      }
      continue;
    }

    if (pending.kind === "sync_image") {
      if (pending.machine.backend !== "podman") {
        pendingNotice = {
          message: `Machine "${pending.machine.alias}" uses backend "${pending.machine.backend}" (image sync applies to podman machines only).`,
          level: "warning",
        };
        continue;
      }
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
