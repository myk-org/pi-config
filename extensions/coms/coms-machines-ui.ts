/**
 * /coms-machines TUI overlay (#1895, #1928, #2031) — manage the global `remote_machines` pool
 * strictly over Rex (`rex -S ssh://<target>`): list, add (auto-provisions remote
 * `~/.pi/pi-config-settings.json` via Rex), sync config, sync/build content-hashed Podman
 * image, probe Rex both-ends & remote runtime, view reusable `pi_ws_hub_token`,
 * enable/disable, rotate token, and remove.
 *
 * Uses a single `OverlayListDashboard` view-stack with in-overlay form/confirm/input/detail
 * primitives so it works seamlessly both standalone (`/coms-machines`) and embedded inside
 * `SettingsOverlay` with zero exit-and-reopen flicker.
 */

import * as os from "node:os";
import type {
  ExtensionCommandContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  DEFAULT_NOTICE_MS,
  InOverlayConfirmView,
  InOverlayFormView,
  InOverlayInputView,
  OVERLAY_OPTS,
  OverlayListDashboard,
  OverlayScrollDetail,
  matchesOverlayKey,
  reconcileSelection,
  selectionIndexFor,
  type FormFieldDef,
  type FormFieldValue,
  type OverlayListSpec,
  type OverlayNotice,
  type OverlaySelection,
  type OverlayStackComponent,
  type OverlayViewContext,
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
import { buildRexMachineConnectCommand, summarizeRexPeerError } from "../shared/rex-remote.js";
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
}

export interface ComsMachinesComponentOptions {
  onClose: () => void;
  onMutated?: () => void;
  embedded?: boolean;
  autoImportOnOpen?: boolean;
  initialMachines?: RemoteMachineView[];
  initialHubToken?: string;
  initialHubWsUrl?: string | null;
  initialPoolCapacity?: PeerPoolCapacityBreakdown | null;
  initialSelectionId?: string;
  initialNotice?: OverlayNotice;
  noticeTimeoutMs?: number;
}

export interface ComsMachinesComponent extends OverlayStackComponent {
  refresh(): void;
}

type MachineRow = RemoteMachineView & { id: string };

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function resolveDefaultSshUser(defaultUser?: string): string {
  const trimmed = defaultUser?.trim();
  if (trimmed) return trimmed;
  try {
    return os.userInfo().username || "root";
  } catch {
    return "root";
  }
}

function parseIntFieldValue(val: FormFieldValue | undefined, fallback: number): number {
  if (typeof val === "number" && Number.isInteger(val)) return val;
  const trimmed = String(val ?? "").trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : fallback;
}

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

const DETAIL_LABEL_WIDTH = 11;
const DETAIL_GUTTER = "  ";
const DETAIL_PREFIX_WIDTH = DETAIL_LABEL_WIDTH + DETAIL_GUTTER.length;
const DETAIL_HANGING_INDENT = " ".repeat(DETAIL_PREFIX_WIDTH);

/**
 * Format `[label, value]` machine detail rows wrapped to `width` (matching `OverlayScrollDetail`'s
 * inner `width - 2` wrap budget) with a 13-space hanging indent under the value column.
 */
export function formatMachineDetailRows(
  rows: ReadonlyArray<[string, string]>,
  theme: Pick<Theme, "fg">,
  width?: number,
): string[] {
  const effectiveWidth =
    typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
  const wrapBudget = Math.max(10, effectiveWidth - 2);
  const valueWidth = Math.max(1, wrapBudget - DETAIL_PREFIX_WIDTH);
  const lines: string[] = [];
  for (const [label, value] of rows) {
    const prefix = `${theme.fg("muted", label.padEnd(DETAIL_LABEL_WIDTH))}${DETAIL_GUTTER}`;
    const wrapped = wrapTextWithAnsi(value, valueWidth);
    if (wrapped.length === 0) {
      lines.push(prefix);
      continue;
    }
    lines.push(`${prefix}${wrapped[0]}`);
    for (let i = 1; i < wrapped.length; i++) {
      lines.push(`${DETAIL_HANGING_INDENT}${wrapped[i]}`);
    }
  }
  return lines;
}

export function buildMachineDetailRows(
  machine: RemoteMachineView,
  hubToken: string,
  hubWsUrl: string | null,
  lastProbe: RemoteMachineProbeResult | undefined,
  rexPeers: readonly MachineRexPeerInspectView[],
  loadingRexPeers: boolean,
): Array<[string, string]> {
  const connectPreview = buildRexMachineConnectCommand(machine);
  const rexPeerLines: Array<[string, string]> = [];
  if (loadingRexPeers) {
    rexPeerLines.push(["Rex peers", "Loading Rex peers…"]);
  } else {
    for (const peer of rexPeers) {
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
        const summary = summarizeRexPeerError(peer.error) || peer.error;
        rexPeerLines.push(["Peer err", sanitizePeerText(summary, 200)]);
      } else if (peer.scrollbackTail) {
        const tailLines = peer.scrollbackTail.split(/\r?\n/).slice(-12);
        for (let i = 0; i < tailLines.length; i++) {
          rexPeerLines.push([i === 0 ? "Scrollback" : "", sanitizePeerText(tailLines[i]!, 200)]);
        }
      }
    }
  }

  return [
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
}

// ── Exported in-overlay form & input builders ────────────────────────

export function buildAddMachineFormFields(defaultUser?: string): FormFieldDef[] {
  const resolvedUser = resolveDefaultSshUser(defaultUser);
  return [
    {
      key: "alias",
      label: "Alias",
      type: "text",
      value: "",
      required: true,
      placeholder: "e.g. gpu-box (lowercase a-z, 0-9, . _ -)",
      hint: "Lowercase identifier (a-z, 0-9, . _ -)",
      validate: (value) => {
        const check = validateRemoteMachineAlias(String(value ?? ""));
        return check.ok ? undefined : check.error;
      },
    },
    {
      key: "host",
      label: "Host",
      type: "text",
      value: "",
      required: true,
      placeholder: "e.g. 100.64.0.12 or gpu.tailnet.ts.net",
      hint: "Hostname, Tailscale name, or IP address",
      validate: (value) => (String(value ?? "").trim() ? undefined : "Host is required"),
    },
    {
      key: "port",
      label: "Port",
      type: "number",
      value: DEFAULT_SSH_PORT,
      required: true,
      integer: true,
      min: 1,
      max: 65535,
      placeholder: String(DEFAULT_SSH_PORT),
      hint: "SSH port (1–65535)",
    },
    {
      key: "user",
      label: "User",
      type: "text",
      value: resolvedUser,
      required: true,
      placeholder: resolvedUser,
      hint: "SSH username on the remote host",
      validate: (value) => (String(value ?? "").trim() ? undefined : "User is required"),
    },
    {
      key: "maxPeers",
      label: "Max Peers",
      type: "number",
      value: DEFAULT_REMOTE_MAX_PEERS,
      required: true,
      integer: true,
      min: 1,
      max: MAX_REMOTE_MAX_PEERS,
      placeholder: String(DEFAULT_REMOTE_MAX_PEERS),
      hint: `Maximum concurrent remote peers (1–${MAX_REMOTE_MAX_PEERS})`,
    },
    {
      key: "identityFile",
      label: "SSH Identity File",
      type: "text",
      value: "",
      required: false,
      placeholder: "leave blank for ssh-agent / default",
      hint: "Optional SSH private key path for Rex ssh://",
    },
  ];
}

export function parseAddMachineFormValues(
  values: Readonly<Record<string, FormFieldValue>>,
): AddRemoteMachineInput {
  const rawAlias = String(values.alias ?? "");
  const aliasCheck = validateRemoteMachineAlias(rawAlias);
  const alias = aliasCheck.ok ? aliasCheck.value : rawAlias.trim();
  const host = String(values.host ?? "").trim();
  const port = parseIntFieldValue(values.port, DEFAULT_SSH_PORT);
  const user = String(values.user ?? "").trim() || resolveDefaultSshUser();
  const maxPeers = parseIntFieldValue(values.maxPeers, DEFAULT_REMOTE_MAX_PEERS);
  const identityFile = String(values.identityFile ?? "").trim();
  return {
    alias,
    host,
    port,
    user,
    backend: "podman",
    maxPeers,
    ...(identityFile ? { identityFile } : {}),
  };
}

export function createAddMachineFormView(
  theme: Theme,
  opts: {
    defaultUser?: string;
    getRows?: () => number;
    onSave: (input: AddRemoteMachineInput) => void;
    onCancel: () => void;
  },
): InOverlayFormView {
  return new InOverlayFormView(theme, {
    title: "Add remote machine",
    subtitle: "Backend: podman (Rex ssh:// transport) — edit fields, then Save.",
    fields: buildAddMachineFormFields(opts.defaultUser),
    saveLabel: "Save",
    cancelLabel: "Cancel",
    getRows: opts.getRows,
    onSave: (values) => opts.onSave(parseAddMachineFormValues(values)),
    onCancel: opts.onCancel,
  });
}

export function buildEditMachineFormFields(machine: RemoteMachineView): FormFieldDef[] {
  return [
    {
      key: "alias",
      label: "Alias",
      type: "text",
      value: machine.alias,
      required: true,
      placeholder: machine.alias,
      hint: "Lowercase identifier (a-z, 0-9, . _ -)",
      validate: (value) => {
        const check = validateRemoteMachineAlias(String(value ?? ""));
        return check.ok ? undefined : check.error;
      },
    },
    {
      key: "host",
      label: "Host",
      type: "text",
      value: machine.host,
      required: true,
      placeholder: machine.host,
      hint: "Hostname, Tailscale name, or IP address",
      validate: (value) => (String(value ?? "").trim() ? undefined : "Host is required"),
    },
    {
      key: "port",
      label: "Port",
      type: "number",
      value: machine.port,
      required: true,
      integer: true,
      min: 1,
      max: 65535,
      placeholder: String(machine.port),
      hint: "SSH port (1–65535)",
    },
    {
      key: "user",
      label: "User",
      type: "text",
      value: machine.user,
      required: true,
      placeholder: machine.user,
      hint: "SSH username on the remote host",
      validate: (value) => (String(value ?? "").trim() ? undefined : "User is required"),
    },
    {
      key: "maxPeers",
      label: "Max Peers",
      type: "number",
      value: machine.maxPeers,
      required: true,
      integer: true,
      min: 1,
      max: MAX_REMOTE_MAX_PEERS,
      placeholder: String(machine.maxPeers),
      hint: `Maximum concurrent remote peers (1–${MAX_REMOTE_MAX_PEERS})`,
    },
    {
      key: "identityFile",
      label: "SSH Identity File",
      type: "text",
      value: machine.identityFile ?? "",
      required: false,
      placeholder: "leave blank (or '-') to clear / use ssh-agent",
      hint: "Optional SSH private key path (clear or '-' to remove)",
    },
  ];
}

export function parseEditMachineFormValues(
  machine: RemoteMachineView,
  values: Readonly<Record<string, FormFieldValue>>,
): UpdateRemoteMachineInput {
  const rawAlias = String(values.alias ?? "").trim() || machine.alias;
  const aliasCheck = validateRemoteMachineAlias(rawAlias);
  const nextAlias = aliasCheck.ok ? aliasCheck.value : rawAlias;
  const host = String(values.host ?? "").trim() || machine.host;
  const port = parseIntFieldValue(values.port, machine.port);
  const user = String(values.user ?? "").trim() || machine.user;
  const maxPeers = parseIntFieldValue(values.maxPeers, machine.maxPeers);
  const rawIdentity = String(values.identityFile ?? "").trim();
  const normalizedIdentity = rawIdentity === "-" ? "" : rawIdentity;
  const prevIdentity = (machine.identityFile ?? "").trim();
  const hasIdentityChange = normalizedIdentity !== prevIdentity;

  return {
    alias: machine.alias,
    ...(nextAlias !== machine.alias ? { nextAlias } : {}),
    host,
    port,
    user,
    maxPeers,
    ...(hasIdentityChange ? { identityFile: normalizedIdentity } : {}),
  };
}

export function createEditMachineFormView(
  theme: Theme,
  machine: RemoteMachineView,
  opts: {
    getRows?: () => number;
    onSave: (input: UpdateRemoteMachineInput) => void;
    onCancel: () => void;
  },
): InOverlayFormView {
  return new InOverlayFormView(theme, {
    title: `Edit remote machine · ${sanitizePeerText(machine.alias, 32)}`,
    subtitle: "Backend: podman (Rex ssh:// transport) — edit fields, then Save.",
    fields: buildEditMachineFormFields(machine),
    saveLabel: "Save",
    cancelLabel: "Cancel",
    getRows: opts.getRows,
    onSave: (values) => opts.onSave(parseEditMachineFormValues(machine, values)),
    onCancel: opts.onCancel,
  });
}

export function createImportRexFormView(
  theme: Theme,
  hosts: readonly DiscoveredRexHostOption[],
  opts: {
    getRows?: () => number;
    onSave: (result: { aliases: string[]; maxPeersByAlias: Record<string, number> }) => void;
    onCancel: () => void;
  },
): InOverlayFormView {
  const fields: FormFieldDef[] = hosts.map((host) => ({
    key: host.alias,
    label: sanitizePeerText(host.label || host.alias, 28),
    type: "number",
    value: DEFAULT_REX_IMPORT_MAX_PEERS,
    required: true,
    integer: true,
    min: 1,
    max: MAX_REMOTE_MAX_PEERS,
    placeholder: String(DEFAULT_REX_IMPORT_MAX_PEERS),
    hint: `${sanitizePeerText(host.user, 32)}@${sanitizePeerText(host.host, 64)}:${host.port} · max peers (1–${MAX_REMOTE_MAX_PEERS})`,
  }));

  return new InOverlayFormView(theme, {
    title: "Import Rex hosts",
    subtitle: `Configure max peers for ${hosts.length} discovered Rex host${hosts.length === 1 ? "" : "s"} (imported disabled).`,
    fields,
    saveLabel: "Import",
    cancelLabel: "Cancel",
    getRows: opts.getRows,
    onSave: (values) => {
      const maxPeersByAlias: Record<string, number> = {};
      for (const host of hosts) {
        maxPeersByAlias[host.alias] = parseIntFieldValue(
          values[host.alias],
          DEFAULT_REX_IMPORT_MAX_PEERS,
        );
      }
      opts.onSave({
        aliases: hosts.map((h) => h.label),
        maxPeersByAlias,
      });
    },
    onCancel: opts.onCancel,
  });
}

export function createEnableMaxPeersInputView(
  theme: Theme,
  machine: RemoteMachineView,
  opts: {
    getRows?: () => number;
    onSubmit: (maxPeers: number) => void;
    onCancel: () => void;
  },
): InOverlayInputView {
  const displayLabel = sanitizePeerText(machine.alias, 40);
  return new InOverlayInputView(theme, {
    title: `Enable "${displayLabel}" — max peers`,
    message: [
      `Confirm max peers for "${displayLabel}" (${sanitizePeerText(machine.user, 32)}@${sanitizePeerText(machine.host, 64)}:${machine.port}) before enabling.`,
      `Leave blank to keep ${machine.maxPeers}, or enter an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`,
    ],
    label: "Max peers",
    initialValue: "",
    placeholder: `${machine.maxPeers} (Enter to keep)`,
    trim: true,
    validate: (val) => {
      if (val === "") return undefined;
      if (!/^-?\d+$/.test(val)) {
        return `maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`;
      }
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > MAX_REMOTE_MAX_PEERS) {
        return `maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}.`;
      }
      return undefined;
    },
    getRows: opts.getRows,
    onSubmit: (val) => {
      const parsed = val === "" ? machine.maxPeers : Number(val);
      opts.onSubmit(parsed);
    },
    onCancel: opts.onCancel,
  });
}

// ── Composable standalone / embedded Remote Machines overlay component ─

export function createComsMachinesComponent(
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager | undefined,
  deps: ComsMachinesOverlayDeps,
  options: ComsMachinesComponentOptions,
): ComsMachinesComponent {
  const safeKeybindings: KeybindingsManager =
    keybindings && typeof keybindings.matches === "function"
      ? keybindings
      : ({ matches: () => false } as unknown as KeybindingsManager);

  const probeCache = new Map<string, RemoteMachineProbeResult>();
  let rows: MachineRow[] = [];
  let hubToken = options.initialHubToken ?? "";
  let hubWsUrl: string | null = options.initialHubWsUrl ?? null;
  let poolCapacity: PeerPoolCapacityBreakdown | null = options.initialPoolCapacity ?? null;
  let hasLoadedOnce = false;
  let disposed = false;
  let dataVersion = 0;
  let inFlightAction: string | null = null;
  let autoImportTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackGetRows: (() => number) | undefined;

  const clearAutoImportTimer = (): void => {
    if (autoImportTimer) {
      clearTimeout(autoImportTimer);
      autoImportTimer = null;
    }
  };

  const getRows = (): number => fallbackGetRows?.() ?? (tui.terminal.rows || 30);

  // Seed synchronously when initial data is provided or deps return synchronously.
  let pendingInitialMachines: PromiseLike<RemoteMachineView[]> | null = null;
  let pendingInitialToken: PromiseLike<string> | null = null;
  let pendingInitialWsUrl: PromiseLike<string | null> | null = null;
  let pendingInitialPool: PromiseLike<PeerPoolCapacityBreakdown | null> | null = null;

  if (options.initialMachines !== undefined) {
    rows = options.initialMachines.map((m) => ({ ...m, id: m.alias }));
    hasLoadedOnce = true;
  } else {
    try {
      const listRes = deps.listMachines();
      if (Array.isArray(listRes)) {
        rows = listRes.map((m) => ({ ...m, id: m.alias }));
        hasLoadedOnce = true;
      } else if (isPromiseLike<RemoteMachineView[]>(listRes)) {
        pendingInitialMachines = listRes;
      }
    } catch (err) {
      log.warn("coms_machines_sync_list_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      hasLoadedOnce = true;
    }
  }

  if (options.initialHubToken === undefined && deps.getHubToken) {
    try {
      const tokRes = deps.getHubToken();
      if (typeof tokRes === "string") hubToken = tokRes;
      else if (isPromiseLike<string>(tokRes)) pendingInitialToken = tokRes;
    } catch (err) {
      log.warn("coms_machines_sync_token_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (options.initialHubWsUrl === undefined && deps.getHubWsUrl) {
    try {
      const wsRes = deps.getHubWsUrl();
      if (wsRes === null || typeof wsRes === "string") hubWsUrl = wsRes;
      else if (isPromiseLike<string | null>(wsRes)) pendingInitialWsUrl = wsRes;
    } catch (err) {
      log.warn("coms_machines_sync_ws_url_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (options.initialPoolCapacity === undefined && deps.getPoolCapacity) {
    try {
      const poolRes = deps.getPoolCapacity();
      if (isPromiseLike<PeerPoolCapacityBreakdown | null>(poolRes)) {
        pendingInitialPool = poolRes;
      } else {
        poolCapacity = poolRes;
      }
    } catch (err) {
      log.warn("coms_machines_sync_pool_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const selection: OverlaySelection<string> = {
    index: selectionIndexFor(rows, options.initialSelectionId),
    ...(options.initialSelectionId !== undefined ? { id: options.initialSelectionId } : {}),
  };
  reconcileSelection(selection, rows);

  let dashboard!: OverlayListDashboard<string, MachineRow>;

  const setNoticeSafe = (message: string, level: OverlayNotice["level"] = "info"): void => {
    if (disposed) return;
    dashboard.setNotice(message, level);
  };

  const guardInFlight = (actionLabel: string): boolean => {
    if (inFlightAction) {
      setNoticeSafe(`Already running: ${inFlightAction}. Please wait…`, "info");
      return false;
    }
    inFlightAction = actionLabel;
    return true;
  };

  const checkNotInFlight = (): boolean => {
    if (inFlightAction) {
      setNoticeSafe(`Already running: ${inFlightAction}. Please wait…`, "info");
      return false;
    }
    return true;
  };

  const refreshData = async (preferredSelectionId?: string): Promise<void> => {
    const requestVersion = ++dataVersion;
    try {
      const [nextMachines, nextHubToken, nextHubWsUrl, nextPoolCapacity] = await Promise.all([
        deps.listMachines(),
        deps.getHubToken ? deps.getHubToken() : Promise.resolve(hubToken),
        deps.getHubWsUrl ? deps.getHubWsUrl() : Promise.resolve(hubWsUrl),
        deps.getPoolCapacity ? deps.getPoolCapacity() : Promise.resolve(poolCapacity),
      ]);
      if (disposed || requestVersion !== dataVersion) return;
      rows = nextMachines.map((m) => ({ ...m, id: m.alias }));
      hubToken = nextHubToken;
      hubWsUrl = nextHubWsUrl;
      poolCapacity = nextPoolCapacity;
      hasLoadedOnce = true;
      if (preferredSelectionId !== undefined) {
        selection.id = preferredSelectionId;
      }
      reconcileSelection(selection, rows);
      dashboard.invalidate();
      tui.requestRender(true);
    } catch (err) {
      if (disposed || requestVersion !== dataVersion) return;
      hasLoadedOnce = true;
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("coms_machines_refresh_failed", { error: msg });
      setNoticeSafe(`Failed to refresh remote machines: ${sanitizePeerText(msg, 180)}`, "error");
    }
  };

  const buildMachineDetailView = (
    machine: RemoteMachineView,
    viewCtx: OverlayViewContext,
  ): OverlayScrollDetail => {
    let detailMounted = true;
    let loadingPeers = typeof deps.inspectRexPeers === "function";
    let rexPeers: MachineRexPeerInspectView[] = [];

    const detail = new OverlayScrollDetail(
      tui,
      theme,
      {
        footerHints: "↑↓/jk scroll · Esc back",
        getHeader: (t) =>
          t.fg("accent", t.bold(`Remote machine · ${sanitizePeerText(machine.alias, 32)}`)),
        getBodyLines: (t, width) =>
          formatMachineDetailRows(
            buildMachineDetailRows(
              machine,
              hubToken,
              hubWsUrl,
              probeCache.get(machine.alias),
              rexPeers,
              loadingPeers,
            ),
            t,
            width,
          ),
        onDispose: () => {
          detailMounted = false;
        },
      },
      () => {
        detailMounted = false;
        viewCtx.pop();
      },
    );

    if (deps.inspectRexPeers) {
      void deps
        .inspectRexPeers(machine.alias)
        .then((peers) => {
          if (disposed || !detailMounted) return;
          rexPeers = Array.isArray(peers) ? peers : [];
          loadingPeers = false;
          detail.invalidate();
          tui.requestRender(true);
        })
        .catch((err) => {
          if (disposed || !detailMounted) return;
          log.debug("coms_machines_inspect_rex_peers_failed", {
            alias: machine.alias,
            error: err instanceof Error ? err.message : String(err),
          });
          rexPeers = [];
          loadingPeers = false;
          detail.invalidate();
          tui.requestRender(true);
        });
    }

    return detail;
  };

  const buildHubTokenDetailView = (viewCtx: OverlayViewContext): OverlayScrollDetail => {
    const effectiveUrl = hubWsUrl || "ws://<hub-lan-ip>:19192";
    const tokenSnapshot = hubToken;
    const lines = [
      "Reusable static hub token (pi_ws_hub_token) — viewable & copyable anytime.",
      "Any remote Pi using this token connects to /ws/peer with zero pre-registration.",
      "",
      "Hub Token (pi_ws_hub_token):",
      tokenSnapshot || "(unset)",
      "",
      `Hub WS URL: ${hubWsUrl ?? "(pi_ws_bind is loopback — set a LAN/Tailscale IP or 0.0.0.0 & /pi-ws restart)"}`,
      "",
      "Manual remote ~/.pi/pi-config-settings.json snippet:",
      `  {`,
      `    "pi_ws_remote_url": "${effectiveUrl}",`,
      `    "pi_ws_remote_token": "${tokenSnapshot}"`,
      `  }`,
      "",
      "Or environment variables on any remote host:",
      `  PI_WS_REMOTE_URL=${effectiveUrl}`,
      `  PI_WS_REMOTE_TOKEN=${tokenSnapshot}`,
    ];
    return new OverlayScrollDetail(
      tui,
      theme,
      {
        footerHints: "↑↓/jk scroll · Esc back",
        getHeader: (t) => t.fg("accent", t.bold("Hub Token (pi_ws_hub_token)")),
        getBodyLines: (t) =>
          lines.map((line) => (line === tokenSnapshot && tokenSnapshot ? t.fg("accent", t.bold(line)) : line)),
      },
      () => viewCtx.pop(),
    );
  };

  const runAddMachine = async (input: AddRemoteMachineInput): Promise<void> => {
    if (!guardInFlight(`adding "${input.alias}"`)) return;
    try {
      const res = await deps.addMachine(input);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_add_failed", { alias: input.alias, error: res.error });
        setNoticeSafe(sanitizePeerText(res.error, 300), "error");
        return;
      }
      log.info("coms_machines_added", {
        alias: res.machine.alias,
        host: res.machine.host,
        port: res.machine.port,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData(res.machine.alias);
      if (disposed) return;
      if (res.provisioning?.ok) {
        setNoticeSafe(
          `Added ${res.machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured via Rex to connect to ${res.provisioning.hubWsUrl} (just run pi on ${res.machine.host}!).`,
          "info",
        );
      } else if (res.provisioning && !res.provisioning.ok) {
        setNoticeSafe(
          `Added ${res.machine.alias}, but remote Rex auto-config failed: ${sanitizePeerText(res.provisioning.error, 200)} (press s to retry sync or t to view hub token).`,
          "warning",
        );
      } else {
        setNoticeSafe(
          `Added remote machine "${res.machine.alias}" (${res.machine.backend}).`,
          "info",
        );
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_add_error", { alias: input.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 300), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runEditMachine = async (
    machine: MachineRow,
    input: UpdateRemoteMachineInput,
  ): Promise<void> => {
    if (!deps.updateMachine) return;
    if (!guardInFlight(`updating "${machine.alias}"`)) return;
    try {
      const res = await deps.updateMachine(input);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_update_failed", { alias: input.alias, error: res.error });
        setNoticeSafe(sanitizePeerText(res.error, 200), "error");
        return;
      }
      if (res.machine.alias !== machine.alias) {
        probeCache.delete(machine.alias);
      }
      log.info("coms_machines_updated", {
        alias: res.machine.alias,
        prevAlias: machine.alias,
        maxPeers: res.machine.maxPeers,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData(res.machine.alias);
      if (disposed) return;
      if (res.sync?.attempted && res.sync.ok) {
        setNoticeSafe(
          `Updated ${res.machine.alias} (${res.machine.user}@${res.machine.host}:${res.machine.port}, maxPeers=${res.machine.maxPeers}) — remote ~/.pi/pi-config-settings.json synced via Rex to ${res.sync.hubWsUrl}.`,
          "info",
        );
      } else if (res.sync?.attempted && !res.sync.ok) {
        setNoticeSafe(
          `Updated ${res.machine.alias}, but remote Rex config re-sync failed: ${sanitizePeerText(res.sync.error, 200)} (press s to retry sync).`,
          "warning",
        );
      } else {
        setNoticeSafe(
          `Updated remote machine "${res.machine.alias}" (${res.machine.user}@${res.machine.host}:${res.machine.port}, maxPeers=${res.machine.maxPeers}).`,
          "info",
        );
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_update_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 200), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runRemoveMachine = async (machine: MachineRow): Promise<void> => {
    if (!guardInFlight(`removing "${machine.alias}"`)) return;
    try {
      const res = await deps.removeMachine(machine.alias);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_remove_failed", { alias: machine.alias, error: res.error });
        setNoticeSafe(sanitizePeerText(res.error, 180), "error");
        return;
      }
      probeCache.delete(machine.alias);
      selection.id = undefined;
      log.info("coms_machines_removed", {
        alias: res.alias,
        revokedTokens: res.revokedTokens,
        disconnectedPeers: res.disconnectedPeers,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData();
      if (disposed) return;
      setNoticeSafe(
        `Removed remote machine "${res.alias}" (revoked ${res.revokedTokens} token(s), disconnected ${res.disconnectedPeers} peer(s)).`,
        "info",
      );
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_remove_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 180), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runRotateToken = async (machine: MachineRow): Promise<void> => {
    if (!guardInFlight(`rotating token for "${machine.alias}"`)) return;
    try {
      const res = await deps.rotateMachineToken(machine.alias);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_rotate_failed", { alias: machine.alias, error: res.error });
        setNoticeSafe(sanitizePeerText(res.error, 180), "error");
        return;
      }
      log.info("coms_machines_token_rotated", {
        alias: res.machine.alias,
        disconnectedPeers: res.disconnectedPeers,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData(res.machine.alias);
      if (disposed) return;
      const disc =
        res.disconnectedPeers > 0 ? ` (disconnected ${res.disconnectedPeers} active peer(s))` : "";
      if (res.provisioning?.ok) {
        setNoticeSafe(
          `Rotated token for ${res.machine.alias}${disc} — remote ~/.pi/pi-config-settings.json synced to ${res.provisioning.hubWsUrl}.`,
          "info",
        );
      } else if (res.provisioning && !res.provisioning.ok) {
        setNoticeSafe(
          `Rotated token for ${res.machine.alias}${disc}, but SSH sync failed: ${sanitizePeerText(res.provisioning.error, 180)}`,
          "warning",
        );
      } else {
        setNoticeSafe(`Rotated token for "${res.machine.alias}"${disc}.`, "info");
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_rotate_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 180), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runToggleMachine = async (machine: MachineRow, nextEnabled: boolean): Promise<void> => {
    if (!guardInFlight(`${nextEnabled ? "enabling" : "disabling"} "${machine.alias}"`)) return;
    try {
      const res = await deps.setMachineEnabled(machine.alias, nextEnabled);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_toggle_failed", {
          alias: machine.alias,
          enabled: nextEnabled,
          error: res.error,
        });
        setNoticeSafe(sanitizePeerText(res.error, 180), "error");
        return;
      }
      log.info("coms_machines_toggled", {
        alias: res.machine.alias,
        enabled: nextEnabled,
        disconnectedPeers: res.disconnectedPeers,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData(res.machine.alias);
      if (disposed) return;
      const disc = res.disconnectedPeers > 0 ? ` · disconnected ${res.disconnectedPeers} peer(s)` : "";
      setNoticeSafe(
        `Machine "${res.machine.alias}" ${nextEnabled ? "enabled" : "disabled"}${disc}.`,
        "info",
      );
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_toggle_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 180), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runEnableWithMaxPeers = async (
    machine: MachineRow,
    parsedMaxPeers: number,
  ): Promise<void> => {
    if (!deps.updateMachine) {
      if (parsedMaxPeers !== machine.maxPeers) {
        setNoticeSafe("Updating maxPeers is unavailable in this environment.", "warning");
        return;
      }
      await runToggleMachine(machine, true);
      return;
    }
    if (!guardInFlight(`enabling "${machine.alias}"`)) return;
    try {
      const updateRes = await deps.updateMachine({
        alias: machine.alias,
        maxPeers: parsedMaxPeers,
        enabled: true,
      });
      if (!updateRes.ok) {
        if (disposed) return;
        log.warn("coms_machines_enable_update_failed", {
          alias: machine.alias,
          maxPeers: parsedMaxPeers,
          error: updateRes.error,
        });
        setNoticeSafe(sanitizePeerText(updateRes.error, 180), "error");
        return;
      }
      log.info("coms_machines_enabled", {
        alias: updateRes.machine.alias,
        maxPeers: updateRes.machine.maxPeers,
      });
      options.onMutated?.();
      if (disposed) return;
      await refreshData(updateRes.machine.alias);
      if (disposed) return;
      setNoticeSafe(
        `Machine "${updateRes.machine.alias}" enabled (maxPeers=${updateRes.machine.maxPeers}).`,
        "info",
      );
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_enable_update_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 180), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runImportFromRex = async (importOpts: {
    aliases?: string[];
    auto: false;
    maxPeersByAlias?: Record<string, number>;
  }): Promise<void> => {
    if (!deps.importFromRex) return;
    if (!guardInFlight("importing Rex machines")) return;
    try {
      const res = await deps.importFromRex(importOpts);
      if (!res.ok) {
        if (disposed) return;
        log.warn("coms_machines_import_rex_failed", { error: res.error });
        setNoticeSafe(sanitizePeerText(res.error, 240), "error");
        return;
      }
      if (res.imported.length > 0) {
        const count = res.imported.length;
        log.info("coms_machines_imported_rex", {
          count,
          aliases: res.imported.map((m) => m.alias),
        });
        options.onMutated?.();
        if (disposed) return;
        await refreshData(res.imported[0]?.alias);
        if (disposed) return;
        setNoticeSafe(
          `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — press 'e' to enable`,
          "info",
        );
      } else if (res.skipped.length > 0) {
        if (disposed) return;
        await refreshData();
        if (disposed) return;
        setNoticeSafe(
          `No new remote Rex machines to import (${res.skipped.length} already configured).`,
          "info",
        );
      } else {
        if (disposed) return;
        await refreshData();
        if (disposed) return;
        setNoticeSafe("No remote Rex machines discovered.", "info");
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_import_rex_error", { error: msg });
      setNoticeSafe(sanitizePeerText(msg, 240), "error");
    } finally {
      inFlightAction = null;
    }
  };

  const runDiscoverAndImportRex = async (): Promise<void> => {
    if (!deps.importFromRex) {
      setNoticeSafe("Importing from Rex is unavailable in this environment.", "warning");
      return;
    }
    if (!deps.discoverRexHosts) {
      await runImportFromRex({ auto: false });
      return;
    }
    if (!guardInFlight("discovering Rex hosts")) return;
    let disc: DiscoverRexHostsOutcome;
    try {
      disc = await deps.discoverRexHosts();
    } catch (err) {
      inFlightAction = null;
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_discover_rex_error", { error: msg });
      setNoticeSafe(sanitizePeerText(msg, 240), "error");
      return;
    }
    inFlightAction = null;
    if (disposed) return;

    if (!disc.ok) {
      log.warn("coms_machines_discover_rex_failed", { error: disc.error });
      setNoticeSafe(sanitizePeerText(disc.error, 240), "error");
      return;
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
        setNoticeSafe("No remote Rex machines discovered.", "info");
      } else {
        const alreadyConfiguredCount = disc.hosts.filter((h) => h.alreadyConfigured).length;
        const otherSkippedCount = disc.hosts.length - alreadyConfiguredCount;
        const detail =
          alreadyConfiguredCount > 0 && otherSkippedCount > 0
            ? `${alreadyConfiguredCount} already configured, ${otherSkippedCount} skipped`
            : alreadyConfiguredCount > 0
              ? `${alreadyConfiguredCount} already configured`
              : `${otherSkippedCount} skipped`;
        setNoticeSafe(`No new remote Rex machines to import (${detail}).`, "info");
      }
      return;
    }

    dashboard.viewStack.push((vc) =>
      createImportRexFormView(theme, importable, {
        getRows,
        onSave: ({ aliases, maxPeersByAlias }) => {
          vc.pop();
          void runImportFromRex({ auto: false, aliases, maxPeersByAlias });
        },
        onCancel: () => {
          vc.pop();
          setNoticeSafe("Rex import cancelled.", "info");
        },
      }),
    );
  };

  const runProbeMachine = async (machine: MachineRow): Promise<void> => {
    if (!guardInFlight(`probing "${machine.alias}"`)) return;
    setNoticeSafe(`Probing remote machine "${machine.alias}"…`, "info");
    let probeRes: RemoteMachineProbeResult;
    try {
      probeRes = await deps.probeMachine(machine.alias);
      if (disposed) return;
      probeCache.set(machine.alias, probeRes);
      await refreshData(machine.alias);
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_probe_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 220), "error");
      return;
    } finally {
      inFlightAction = null;
    }
    if (disposed) return;

    const probeLines = formatProbeSummaryLines(probeRes);
    dashboard.viewStack.push((vc) =>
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
        () => vc.pop(),
      ),
    );
  };

  const runSyncMachine = async (machine: MachineRow): Promise<void> => {
    if (!deps.syncMachine) {
      setNoticeSafe("Rex config sync is unavailable in this environment.", "warning");
      return;
    }
    if (!guardInFlight(`syncing config to "${machine.alias}"`)) return;
    setNoticeSafe(`Syncing hub config to "${machine.alias}" via Rex…`, "info");
    try {
      const syncRes = await deps.syncMachine(machine.alias);
      if (disposed) return;
      await refreshData(machine.alias);
      if (disposed) return;
      if (syncRes.ok) {
        log.info("coms_machines_synced", { alias: machine.alias, hubWsUrl: syncRes.hubWsUrl });
        setNoticeSafe(
          `Synced ${machine.alias} — remote ~/.pi/pi-config-settings.json auto-configured via Rex to connect to ${syncRes.hubWsUrl} (just run pi on ${machine.host}!).`,
          "info",
        );
      } else {
        log.warn("coms_machines_sync_failed", { alias: machine.alias, error: syncRes.error });
        setNoticeSafe(
          `Rex config sync failed for ${machine.alias}: ${sanitizePeerText(syncRes.error, 200)}`,
          "warning",
        );
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_sync_error", { alias: machine.alias, error: msg });
      setNoticeSafe(`Rex config sync failed for ${machine.alias}: ${sanitizePeerText(msg, 200)}`, "warning");
    } finally {
      inFlightAction = null;
    }
  };

  const runSyncImage = async (machine: MachineRow): Promise<void> => {
    if (!deps.syncMachineImage) {
      setNoticeSafe("Podman image sync is unavailable in this environment.", "warning");
      return;
    }
    if (!guardInFlight(`syncing Podman image to "${machine.alias}"`)) return;
    setNoticeSafe(`Syncing Podman image to "${machine.alias}"…`, "info");
    try {
      const syncImgRes = await deps.syncMachineImage(machine.alias);
      if (disposed) return;
      await refreshData(machine.alias);
      if (disposed) return;
      if (syncImgRes.ok) {
        log.info("coms_machines_image_synced", {
          alias: machine.alias,
          targetImage: syncImgRes.targetImage,
          method: syncImgRes.method,
        });
        setNoticeSafe(
          `Synced ${syncImgRes.targetImage} to ${machine.alias} (${syncImgRes.method}, ${Math.round(syncImgRes.durationMs / 1000)}s).`,
          "info",
        );
      } else {
        log.warn("coms_machines_image_sync_failed", {
          alias: machine.alias,
          error: syncImgRes.error,
        });
        setNoticeSafe(
          `Podman image sync failed for ${machine.alias}: ${sanitizePeerText(syncImgRes.error, 220)}`,
          "error",
        );
      }
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_image_sync_error", { alias: machine.alias, error: msg });
      setNoticeSafe(`Podman image sync failed for ${machine.alias}: ${sanitizePeerText(msg, 220)}`, "error");
    } finally {
      inFlightAction = null;
    }
  };

  const handleSyncRexOutcome = async (
    machine: MachineRow,
    syncRexRes: SyncRemoteRexResult,
  ): Promise<void> => {
    if (syncRexRes.status === "up_to_date") {
      probeCache.delete(machine.alias);
      await refreshData(machine.alias);
      if (disposed) return;
      setNoticeSafe(
        `Rex on ${machine.alias} is already up to date (${syncRexRes.localVersion ?? "matched"}).`,
        "info",
      );
      return;
    }
    if (syncRexRes.status === "synced") {
      probeCache.delete(machine.alias);
      log.info("coms_machines_rex_synced", {
        alias: machine.alias,
        before: syncRexRes.remoteVersionBefore,
        after: syncRexRes.remoteVersionAfter,
      });
      await refreshData(machine.alias);
      if (disposed) return;
      setNoticeSafe(
        `Synced Rex on ${machine.alias} (${syncRexRes.remoteVersionBefore ?? "?"} → ${syncRexRes.remoteVersionAfter ?? "?"}, restarted).`,
        "info",
      );
      return;
    }

    await refreshData(machine.alias);
    if (disposed) return;
    const detailLines: string[] = [
      `Machine   ${sanitizePeerText(machine.alias, 32)} (${syncRexRes.target})`,
      `Status    ${syncRexRes.status} (${syncRexRes.reason})`,
      `Local     ${syncRexRes.localVersion ?? "unknown"} (${syncRexRes.channel})`,
      `Remote    ${syncRexRes.remoteVersionBefore ?? "unknown"}${syncRexRes.remoteVersionAfter && syncRexRes.remoteVersionAfter !== syncRexRes.remoteVersionBefore ? ` → ${syncRexRes.remoteVersionAfter}` : ""}`,
      ...(syncRexRes.error ? ["", `Details: ${syncRexRes.error}`] : []),
      ...(syncRexRes.userAction ? formatRexUserActionLines(syncRexRes.userAction) : []),
    ];
    dashboard.viewStack.push((vc) =>
      new OverlayScrollDetail(
        tui,
        theme,
        {
          footerHints: "↑↓/jk scroll · Esc back",
          getHeader: (t) =>
            t.fg(
              syncRexRes.status === "failed" ? "error" : "warning",
              t.bold(`Sync Rex · ${sanitizePeerText(machine.alias, 32)} — ${syncRexRes.status}`),
            ),
          getBodyLines: () => detailLines,
        },
        () => vc.pop(),
      ),
    );
  };

  const runForceSyncRex = async (machine: MachineRow): Promise<void> => {
    if (!deps.syncRex) return;
    if (!guardInFlight(`force-restarting Rex on "${machine.alias}"`)) return;
    setNoticeSafe(`Force-restarting Rex sync on "${machine.alias}"…`, "info");
    let forcedRes: SyncRemoteRexResult;
    try {
      forcedRes = await deps.syncRex(machine.alias, { forceRestart: true });
    } catch (err) {
      inFlightAction = null;
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_sync_rex_force_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 220), "error");
      return;
    }
    inFlightAction = null;
    if (disposed) return;
    await handleSyncRexOutcome(machine, forcedRes);
  };

  const runSyncRex = async (machine: MachineRow): Promise<void> => {
    if (!deps.syncRex) {
      setNoticeSafe("Rex version sync is unavailable in this environment.", "warning");
      return;
    }
    if (!guardInFlight(`syncing Rex on "${machine.alias}"`)) return;
    setNoticeSafe(`Syncing Rex version on "${machine.alias}"…`, "info");
    let syncRexRes: SyncRemoteRexResult;
    try {
      syncRexRes = await deps.syncRex(machine.alias, { forceRestart: false });
    } catch (err) {
      inFlightAction = null;
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("coms_machines_sync_rex_error", { alias: machine.alias, error: msg });
      setNoticeSafe(sanitizePeerText(msg, 220), "error");
      return;
    }
    inFlightAction = null;
    if (disposed) return;

    if (syncRexRes.status === "restart_required" && syncRexRes.reason === "active_peers") {
      const activeList = (syncRexRes.activePeers ?? []).join(", ") || "(unknown peers)";
      dashboard.viewStack.push((vc) =>
        new InOverlayConfirmView(theme, {
          title: `Force restart Rex · "${sanitizePeerText(machine.alias, 32)}"`,
          message: [
            `Active supervised peer(s) on "${sanitizePeerText(machine.alias, 32)}": ${activeList}.`,
            `Force Restart Rex tears down active peer blocks.`,
            `Type "${machine.alias}" to confirm Force Restart, or Esc to cancel.`,
          ],
          confirmLabel: "Force Restart",
          cancelLabel: "Cancel",
          destructive: true,
          confirmToken: machine.alias,
          getRows,
          onConfirm: () => {
            vc.pop();
            void runForceSyncRex(machine);
          },
          onCancel: () => {
            vc.pop();
            setNoticeSafe(
              `Rex sync paused for ${machine.alias} (stop active peers: ${activeList} or confirm Force Restart).`,
              "warning",
            );
          },
        }),
      );
      return;
    }

    await handleSyncRexOutcome(machine, syncRexRes);
  };

  const escHint = options.embedded ? "Esc back" : "Esc close";
  const listSpec: OverlayListSpec<string, MachineRow> = {
    title: "Remote machines (Rex)",
    headerSuffix: (t: Theme) =>
      hubToken ? t.fg("muted", "hub token: ") + t.fg("accent", hubToken) : "",
    countLabel: (items) => `${items.length} machine${items.length === 1 ? "" : "s"}`,
    borderTitle: (items) => {
      const enabled = items.filter((m) => m.enabled).length;
      if (poolCapacity) {
        return `remote machines (rex) · ${enabled}/${items.length} enabled · pool ${poolCapacity.total.active}/${formatPoolCapLimit(poolCapacity.total.max)} (local ${poolCapacity.local.active}/${formatPoolCapLimit(poolCapacity.local.max)}, remote ${poolCapacity.remote.active}/${poolCapacity.remote.max}) · pref: ${poolCapacity.placementPreference}`;
      }
      const activePeers = items.reduce((sum, m) => sum + m.activePeers, 0);
      return `remote machines (rex) · ${enabled}/${items.length} enabled · ${activePeers} active peer${activePeers === 1 ? "" : "s"}`;
    },
    emptyBody: () => {
      if (!hasLoadedOnce) return "Loading remote machines…";
      return hubToken
        ? "No remote machines configured. Press a to add one, R to import from Rex (requires rex on both ends), or t to view hub token."
        : "No remote machines configured. Press a to add one or R to import from Rex.";
    },
    footerHints: `↑↓/jk navigate · Enter details · a add · R import rex · m edit · s sync · u sync rex · i sync image · p probe · t token · e enable/disable · r rotate · x remove · ${escHint}`,
    listItems: () => rows,
    rowParts: (row, t: Theme) => {
      const probe = probeCache.get(row.alias);
      const rexSt = probe?.rexStatus ?? row.rexStatus ?? null;
      const imgState = row.imageStatus?.syncState;
      const imgBadge =
        imgState === "ready"
          ? t.fg("success", "img:ok")
          : imgState === "missing"
            ? t.fg("warning", "img:missing")
            : imgState === "syncing"
              ? t.fg("accent", "img:syncing")
              : imgState === "error"
                ? t.fg("error", "img:err")
                : null;
      return {
        glyph: row.enabled ? t.fg("success", "●") : t.fg("muted", "○"),
        title: sanitizePeerText(row.alias, 40),
        idLabel: t.fg("dim", `${sanitizePeerText(row.user, 32)}@${sanitizePeerText(row.host, 64)}:${row.port}`),
        rightParts: [
          row.enabled ? t.fg("success", "enabled") : t.fg("muted", "disabled"),
          t.fg("accent", "🐳 podman"),
          t.fg("dim", `peers:${row.activePeers}/${row.maxPeers}`),
          ...(rexSt?.versionMismatch || rexSt?.userAction?.reason === "local_outdated"
            ? [
                t.fg(
                  "warning",
                  rexSt.userAction?.reason === "local_outdated" ? "rex:hub-outdated" : "rex:mismatch",
                ),
              ]
            : []),
          ...(imgBadge ? [imgBadge] : []),
          ...(probe ? [probe.ok ? t.fg("success", "probe:ok") : t.fg("error", "probe:fail")] : []),
        ],
      };
    },
    onKey: (key, row) => {
      if (matchesOverlayKey(key, "t")) {
        dashboard.viewStack.push((vc) => buildHubTokenDetailView(vc));
        return "redraw";
      }
      if (matchesOverlayKey(key, "a")) {
        if (!checkNotInFlight()) return "redraw";
        dashboard.viewStack.push((vc) =>
          createAddMachineFormView(theme, {
            getRows,
            onSave: (input) => {
              vc.pop();
              void runAddMachine(input);
            },
            onCancel: () => vc.pop(),
          }),
        );
        return "redraw";
      }
      if (matchesOverlayKey(key, "R")) {
        if (!checkNotInFlight()) return "redraw";
        void runDiscoverAndImportRex();
        return "redraw";
      }
      if (matchesOverlayKey(key, "m") && row) {
        if (!checkNotInFlight()) return "redraw";
        if (!deps.updateMachine) {
          setNoticeSafe("Editing remote machines is unavailable in this environment.", "warning");
          return "redraw";
        }
        dashboard.viewStack.push((vc) =>
          createEditMachineFormView(theme, row, {
            getRows,
            onSave: (input) => {
              vc.pop();
              void runEditMachine(row, input);
            },
            onCancel: () => vc.pop(),
          }),
        );
        return "redraw";
      }
      if (matchesOverlayKey(key, "s") && row) {
        if (!checkNotInFlight()) return "redraw";
        void runSyncMachine(row);
        return "redraw";
      }
      if (matchesOverlayKey(key, "u") && row) {
        if (!checkNotInFlight()) return "redraw";
        void runSyncRex(row);
        return "redraw";
      }
      if (matchesOverlayKey(key, "i") && row) {
        if (!checkNotInFlight()) return "redraw";
        void runSyncImage(row);
        return "redraw";
      }
      if (matchesOverlayKey(key, "p") && row) {
        if (!checkNotInFlight()) return "redraw";
        void runProbeMachine(row);
        return "redraw";
      }
      if (matchesOverlayKey(key, "e") && row) {
        if (!checkNotInFlight()) return "redraw";
        const nextEnabled = !row.enabled;
        if (nextEnabled && row.rexImported === true && row.maxPeersConfirmed !== true) {
          const displayLabel = sanitizePeerText(row.alias, 40);
          dashboard.viewStack.push((vc) =>
            createEnableMaxPeersInputView(theme, row, {
              getRows,
              onSubmit: (maxPeers) => {
                vc.pop();
                void runEnableWithMaxPeers(row, maxPeers);
              },
              onCancel: () => {
                vc.pop();
                setNoticeSafe(`Enable cancelled for "${displayLabel}".`, "info");
              },
            }),
          );
          return "redraw";
        }
        void runToggleMachine(row, nextEnabled);
        return "redraw";
      }
      if (matchesOverlayKey(key, "r") && row) {
        if (!checkNotInFlight()) return "redraw";
        dashboard.viewStack.push((vc) =>
          new InOverlayConfirmView(theme, {
            title: `Rotate bearer token · "${sanitizePeerText(row.alias, 32)}"`,
            message: [
              `Rotate bearer token for "${sanitizePeerText(row.alias, 32)}"?`,
              "Active peers on this machine will be disconnected.",
              `Type "${row.alias}" to confirm token rotation.`,
            ],
            confirmLabel: "Rotate",
            cancelLabel: "Cancel",
            destructive: true,
            confirmToken: row.alias,
            getRows,
            onConfirm: () => {
              vc.pop();
              void runRotateToken(row);
            },
            onCancel: () => {
              vc.pop();
              setNoticeSafe("Token rotation cancelled.", "info");
            },
          }),
        );
        return "redraw";
      }
      if (matchesOverlayKey(key, "x") && row) {
        if (!checkNotInFlight()) return "redraw";
        dashboard.viewStack.push((vc) =>
          new InOverlayConfirmView(theme, {
            title: `Remove remote machine · "${sanitizePeerText(row.alias, 32)}"`,
            message: [
              `Remove remote machine "${sanitizePeerText(row.alias, 32)}" (${sanitizePeerText(row.user, 32)}@${sanitizePeerText(row.host, 64)}:${row.port})?`,
              "Active peers will be disconnected and its bearer token revoked.",
              `Type "${row.alias}" to confirm removal.`,
            ],
            confirmLabel: "Remove",
            cancelLabel: "Cancel",
            destructive: true,
            confirmToken: row.alias,
            getRows,
            onConfirm: () => {
              vc.pop();
              void runRemoveMachine(row);
            },
            onCancel: () => {
              vc.pop();
              setNoticeSafe("Machine removal cancelled.", "info");
            },
          }),
        );
        return "redraw";
      }
      return false;
    },
  };

  dashboard = new OverlayListDashboard<string, MachineRow>(
    tui,
    theme,
    safeKeybindings,
    listSpec,
    selection,
    () => {
      disposed = true;
      clearAutoImportTimer();
      options.onClose();
    },
    [],
    true,
    undefined,
    options.noticeTimeoutMs ?? DEFAULT_NOTICE_MS,
    (row, viewCtx) => buildMachineDetailView(row, viewCtx),
  );

  if (options.initialNotice) {
    dashboard.setNotice(options.initialNotice.message, options.initialNotice.level);
  }

  // Complete any asynchronous initial loads kicked off when initial values were omitted.
  if (pendingInitialMachines || pendingInitialToken || pendingInitialWsUrl || pendingInitialPool) {
    const initialVersion = dataVersion;
    void Promise.all([
      pendingInitialMachines ?? Promise.resolve(null),
      pendingInitialToken ?? Promise.resolve(null),
      pendingInitialWsUrl ?? Promise.resolve(undefined),
      pendingInitialPool ?? Promise.resolve(undefined),
    ])
      .then(([loadedMachines, loadedToken, loadedWsUrl, loadedPool]) => {
        if (disposed || dataVersion !== initialVersion) return;
        if (loadedMachines !== null) {
          rows = loadedMachines.map((m) => ({ ...m, id: m.alias }));
          hasLoadedOnce = true;
        }
        if (loadedToken !== null) {
          hubToken = loadedToken;
        }
        if (loadedWsUrl !== undefined) {
          hubWsUrl = loadedWsUrl;
        }
        if (loadedPool !== undefined) {
          poolCapacity = loadedPool;
        }
        reconcileSelection(selection, rows);
        dashboard.invalidate();
        tui.requestRender(true);
      })
      .catch((err) => {
        if (disposed || dataVersion !== initialVersion) return;
        hasLoadedOnce = true;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn("coms_machines_initial_load_failed", { error: msg });
        setNoticeSafe(`Failed to load remote machines: ${sanitizePeerText(msg, 180)}`, "error");
      });
  }

  if (options.autoImportOnOpen && deps.importFromRex) {
    const importFromRex = deps.importFromRex;
    const autoTimeoutMs =
      typeof deps.autoImportTimeoutMs === "number" && deps.autoImportTimeoutMs > 0
        ? deps.autoImportTimeoutMs
        : 3_000;
    void (async () => {
      try {
        const autoRes = await Promise.race([
          importFromRex({ auto: true }),
          new Promise<null>((resolve) => {
            autoImportTimer = setTimeout(() => resolve(null), autoTimeoutMs);
          }),
        ]);
        if (autoRes && autoRes.ok && autoRes.imported.length > 0) {
          options.onMutated?.();
          if (disposed) return;
          const count = autoRes.imported.length;
          await refreshData(autoRes.imported[0]?.alias);
          if (disposed) return;
          setNoticeSafe(
            `Imported ${count} remote Rex machine${count === 1 ? "" : "s"} (disabled) — press 'e' to enable`,
            "info",
          );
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
        clearAutoImportTimer();
      }
    })();
  }

  return {
    render(width: number): string[] {
      return dashboard.render(width);
    },
    handleInput(data: string): void {
      dashboard.handleInput(data);
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      return dashboard.handleMouse(event);
    },
    invalidate(): void {
      dashboard.invalidate();
    },
    setRowsProvider(fn: () => number): void {
      fallbackGetRows = fn;
    },
    refresh(): void {
      if (!disposed) void refreshData();
    },
    dispose(): void {
      disposed = true;
      clearAutoImportTimer();
      dashboard.dispose();
    },
  };
}

async function safeOverlayLookup<T>(
  fn: (() => T | Promise<T>) | undefined,
  fallback: T,
  event: string,
): Promise<T> {
  if (!fn) return fallback;
  try {
    return await fn();
  } catch (err) {
    log.warn(event, { error: err instanceof Error ? err.message : String(err) });
    return fallback;
  }
}

export async function openComsMachinesOverlay(
  ctx: ExtensionCommandContext,
  deps: ComsMachinesOverlayDeps,
): Promise<void> {
  if (!hasInteractiveTui(ctx)) {
    const [machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity] = await Promise.all([
      deps.listMachines(),
      safeOverlayLookup(deps.getHubToken, "", "coms_machines_open_token_failed"),
      safeOverlayLookup(deps.getHubWsUrl, null, "coms_machines_open_ws_url_failed"),
      deps.getPodmanTargetImage ? deps.getPodmanTargetImage() : Promise.resolve(null),
      safeOverlayLookup(deps.getPoolCapacity, null, "coms_machines_open_pool_failed"),
    ]);
    try {
      ctx.ui?.notify?.(
        formatComsMachinesPlainText(machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity),
        "info",
      );
    } catch {}
    return;
  }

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

  const [machines, hubToken, hubWsUrl, poolCapacity] = await Promise.all([
    deps.listMachines(),
    safeOverlayLookup(deps.getHubToken, "", "coms_machines_open_token_failed"),
    safeOverlayLookup(deps.getHubWsUrl, null, "coms_machines_open_ws_url_failed"),
    safeOverlayLookup(deps.getPoolCapacity, null, "coms_machines_open_pool_failed"),
  ]);

  log.debug("coms_machines_overlay_open", { count: machines.length, hasHubToken: !!hubToken });

  await ctx.ui.custom<void>(
    (tui, theme, keybindings, done) =>
      createComsMachinesComponent(tui, theme, keybindings, deps, {
        initialMachines: machines,
        initialHubToken: hubToken,
        initialHubWsUrl: hubWsUrl,
        initialPoolCapacity: poolCapacity,
        initialSelectionId: reselectId,
        initialNotice: pendingNotice,
        onClose: () => done(undefined),
      }),
    OVERLAY_OPTS,
  );
}
