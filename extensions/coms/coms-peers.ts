/**
 * PC-wide peer inventory, from the coms registry that every peer writes.
 *
 * Listing must not depend on coms being active in the session you type in (the registry is just
 * files), and it must span projects: the same `--project` is deliberately shared across repos
 * (rootcoz ↔ pi-sidecar), so a project-scoped list would hide exactly the peers a user is
 * coordinating.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import stripJsonComments from "strip-json-comments";
import { formatWorkloadSuffix } from "./coms-workload.js";
import { sanitizePeerText } from "./peer-text.js";
import { createLogger } from "../shared/logger.js";
import { resolveLocalProbeHost } from "../shared/lan-host.js";
import { MIN_PI_VERSION } from "../shared/pi-version.js";
import { WS_HUB_PEER_RELOAD_EXIT_CODE } from "../shared/ws-hub-protocol.js";
import {
  DEFAULT_REMOTE_HUB_LEASE_MS,
  collectPlatformSafeConfigBundle,
  formatUnsupportedRemoteBackendError,
  resolveHubProbeUrlForRemote,
  shellQuotePosix,
  updateRemoteMachineImageStatus,
  validateExplicitRemotePodmanImage,
  validateRemoteMachineAlias,
  type ConfigBundleManifest,
  type RemoteMachineProbeResult,
  type RemoteMachineRecord,
  type RemoteMachineTeardownTarget,
  type SyncRemotePodmanImageResult,
} from "../shared/remote-machines.js";
import {
  buildRexAttachPlan,
  probeRemoteMachineViaRex,
  rexBlockProcessStatus,
  rexCaptureBlock,
  rexCloseBlock,
  rexCopyToRemote,
  rexExecScript,
  rexRunBlock,
  startRexForwardShare,
  syncRemotePiConfigViaRex,
  syncRemotePodmanImageViaRex,
  type RexCaptureResult,
  type RexDeps,
  type RexForwardHandle,
  type RexProcessStatus,
  type RexProcessStatusError,
  type SyncRemotePodmanImageViaRexDeps,
} from "../shared/rex-remote.js";
import type { HistoryRecord } from "./coms-history.js";
import {
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  MAX_PODMAN_CPUS,
  MAX_PODMAN_PIDS_LIMIT,
  MIN_PODMAN_CPUS,
  MIN_PODMAN_PIDS_LIMIT,
  buildPeerContainerName,
  buildPodmanRunArgs,
  collectHostQodoAuthFiles,
  collectPodmanPassthroughEnvEntries,
  formatGitconfigSeed,
  isValidPeerContainerName,
  isValidPeerModelToken,
  resolveHostGitIdentity,
  resolveHostGlobalGitignore,
  resolveTargetPeerImageAsync,
  rewriteRemotePodmanSettingsJson,
  validatePodmanMemory,
  type HostGitIdentity,
  type StagedQodoAuthFile,
  type TargetPeerImage,
} from "./podman-peer-helpers.js";
import {
  formatActivityEventPlain,
  type ActivityCategory,
  type ActivityEvent,
} from "../orchestrator/overlay-activity-log.js";
import {
  REMOTE_MACHINES_DISABLED_HINT,
  isRemoteMachinesEnabled,
} from "../orchestrator/project-settings.js";
import {
  isFreshHeartbeat,
  isPeerBusy,
  isPeerSandboxed,
  isSupervisorProcess,
  isWsHubEndpoint,
  listActiveSupervisedPeers,
  parsePeerSandboxResources,
  peerRuntimeIcon,
  pickSupervisionRecord,
  supervisionRecordMatchesRow,
  type ActiveSupervisedPeer,
  type PeerSandboxResources,
  type PendingPeerWaitMetadata,
  type RegistryRow,
  type SpawnSlotReservation,
  type SpawnSlotWaiter,
  type SupervisionRecord,
} from "./coms-registry-core.js";
import { markWsHubSupervisionStopped, upsertWsHubSupervisionRecord } from "./coms-registry.js";

export {
  isFreshHeartbeat,
  isPeerBusy,
  isPeerSandboxed,
  isSupervisorProcess,
  listActiveSupervisedPeers,
  parsePeerSandboxResources,
  peerRuntimeIcon,
  pickSupervisionRecord,
  supervisionRecordMatchesRow,
  type ActiveSupervisedPeer,
  type PeerSandboxResources,
  type PendingPeerWaitMetadata,
  type RegistryRow,
  type SpawnSlotReservation,
  type SpawnSlotWaiter,
  type SupervisionRecord,
  isValidPeerModelToken,
};

const log = createLogger("coms-peers");

export interface PeerFilter {
  project?: string | null;
  name?: string | null;
  /** When `false`, excludes `--explicit` peers. Defaults to `true` (no explicit filtering). */
  includeExplicit?: boolean;
}

/** Apply the optional `project` / `name` / `includeExplicit` filters. No filter means every peer on the machine. */
export function filterRegistry(rows: RegistryRow[], filter: PeerFilter = {}): RegistryRow[] {
  return rows.filter((row) => {
    if (filter.project && row.project !== filter.project) return false;
    if (filter.name && row.name !== filter.name) return false;
    if (filter.includeExplicit === false && row.explicit === true) return false;
    return true;
  });
}

/** A kill request resolved to concrete rows. Ambiguity (one name, several projects) is reported
 *  rather than guessed: killing the wrong peer is worse than asking for a qualifier. */
export interface KillSelection {
  targets: RegistryRow[];
  missing: string[];
  ambiguous: RegistryRow[];
}

export function selectKillTargets(
  rows: RegistryRow[],
  request: { name?: string | null; project?: string | null; all?: boolean | null },
  isAlive: (row: RegistryRow) => boolean,
): KillSelection {
  const live = rows.filter((row) => isAlive(row) && ((row.pid ?? 0) > 0 || Boolean(row.container)));
  if (request.all === true) {
    return { targets: live, missing: [], ambiguous: [] };
  }
  const name = (request.name ?? "").trim();
  if (!name) return { targets: [], missing: [], ambiguous: [] };
  const matches = live.filter((row) => row.name === name && (!request.project || row.project === request.project));
  if (matches.length === 0) return { targets: [], missing: [name], ambiguous: [] };
  if (matches.length > 1) return { targets: [], missing: [], ambiguous: matches };
  return { targets: matches, missing: [], ambiguous: [] };
}

/** Format the standardized `[remote · <machine>]` badge for remote peers (#1895). */
export function formatRemotePeerBadge(row: Pick<RegistryRow, "remote" | "machine">): string {
  if (row.remote !== true) return "";
  const alias = typeof row.machine === "string" ? sanitizePeerText(row.machine, 32) : "";
  return alias ? `[remote · ${alias}]` : "[remote]";
}

/** Resolve a copyable Rex attach command for a remote peer using configured `remote_machines`. */
export function resolveRemoteAttachCommand(
  row: Pick<RegistryRow, "remote" | "machine" | "container" | "cwd">,
  machines?: readonly RemoteMachineRecord[],
): string | null {
  if (row.remote !== true || !row.machine || !Array.isArray(machines) || machines.length === 0) {
    return null;
  }
  const machine = machines.find((m) => m.alias === row.machine);
  if (!machine) return null;
  try {
    return buildRexAttachPlan(machine, {
      containerName: row.container?.trim() || undefined,
    }).command;
  } catch {
    return null;
  }
}

/** One row per peer: name, project, ids, and the live state that makes the list worth reading. */
export function formatPeerTable(rows: RegistryRow[], machines?: readonly RemoteMachineRecord[]): string {
  if (rows.length === 0) return "No peers found in pi-ws-server.";
  const lines = rows
    .slice()
    .sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)))
    .map((row) => {
      const state = isPeerBusy(row) ? "busy" : "idle";
      const queue = row.queueDepth ? ` queue:${row.queueDepth}` : "";
      const ctx = row.contextUsedPct === null ? "" : ` ctx:${Math.round(row.contextUsedPct)}%`;
      const pid = row.hostPid ? ` pid:${row.hostPid}` : (row.pid ? ` pid:${row.pid}` : "");
      const container = row.container?.trim() || "";
      const runtime = isPeerSandboxed(row)
        ? (container ? ` 🐳 ${sanitizePeerText(container, 48)}` : " 🐳")
        : " 💻";
      const remoteBadge = formatRemotePeerBadge(row);
      const remotePart = remoteBadge ? ` ${remoteBadge}` : "";
      const sessionPart = row.comsSessionId ? ` id:${sanitizePeerText(row.comsSessionId, 64)}` : "";
      const modelLabel = row.provider && row.model
        ? `${row.provider}/${row.model}`
        : (row.model || "");
      const modelPart = modelLabel ? ` model:${sanitizePeerText(modelLabel, 64)}` : "";
      const purposeClean = row.purpose ? sanitizePeerText(row.purpose, 120) : "";
      const purposePart = purposeClean ? ` · ${purposeClean}` : "";
      const workloadPart = row.workload ? formatWorkloadSuffix(row.workload) : "";
      const attachCmd = resolveRemoteAttachCommand(row, machines);
      const attachLine = attachCmd ? `\n  attach: ${attachCmd}` : "";
      // #1084: peer-supplied text is sanitized before it reaches a terminal.
      return `● ${sanitizePeerText(row.name, 40)} · ${sanitizePeerText(row.project, 40)}${remotePart} (${state}${queue}${ctx}${pid}${runtime})${workloadPart}${sessionPart}${modelPart} — ${sanitizePeerText(row.cwd, 120) || "?"}${purposePart}${attachLine}`;
    });
  const busyCount = rows.filter((row) => isPeerBusy(row)).length;
  const busyHeader = busyCount > 0 ? ` (${busyCount} busy)` : "";
  // Counts only: how many peers could not report, never what they said.
  log.debug("peer_table_rendered", { rows: rows.length, unknown: rows.filter((row) => row.workload == null).length });
  return `${rows.length} peer(s)${busyHeader}:\n${lines.join("\n")}`;
}

export interface PeerDetailOptions {
  /** Age of the last keep-alive, from the caller's clock (`null` when it cannot be computed). */
  heartbeatAgeSeconds?: number | null;
  /** Transient overlay message (e.g. the result of a kill), rendered as-is by the caller. */
  status?: string | null;
  /** Configured remote machines for computing a copyable SSH attach command (#1895). */
  machines?: readonly RemoteMachineRecord[];
}

/**
 * The peer detail pane body. Every peer-supplied field is sanitized at THIS boundary and capped,
 * because a purpose, cwd or socket carrying escape sequences would otherwise reach the terminal.
 * Identity is never touched here — only what is displayed.
 */
export function formatPeerDetailLines(row: RegistryRow, options: PeerDetailOptions = {}): string[] {
  const age = options.heartbeatAgeSeconds ?? null;
  const origin = describePeerOrigin(row);
  const activeModelText = row.provider && row.model
    ? `${row.provider}/${row.model}`
    : (row.model || "");
  const requestedModelText = row.requestedProvider && row.requestedModel
    ? `${row.requestedProvider}/${row.requestedModel}`
    : (row.requestedModel || "");
  const primaryModelLine = activeModelText || requestedModelText;
  const hasModelMismatch = Boolean(activeModelText && requestedModelText && requestedModelText !== activeModelText);
  const lines = [
    `cwd       ${sanitizePeerText(row.cwd, 120) || "?"}`,
    `purpose   ${sanitizePeerText(row.purpose, 120) || "—"}`,
    ...(primaryModelLine ? [`model     ${sanitizePeerText(primaryModelLine, 80)}`] : []),
    ...(hasModelMismatch ? [`requested ${sanitizePeerText(requestedModelText, 80)}`] : []),
    `state     ${isPeerBusy(row) ? "busy" : "idle"}${row.queueDepth ? ` · queue ${row.queueDepth}` : ""}`,
    `created   ${origin.by === "unknown" ? "unknown (no record)" : sanitizePeerText(origin.by, 40)} · via ${sanitizePeerText(origin.via, 40)}`,
    ...(row.remote === true ? [`remote    ${formatRemotePeerBadge(row)}`] : []),
    ...(() => {
      const attachCmd = resolveRemoteAttachCommand(row, options.machines);
      return attachCmd ? [`attach    ${attachCmd}`] : [];
    })(),
    ...(row.container ? [`container ${sanitizePeerText(row.container, 64)}`] : []),
    ...(row.resources
      ? [`resources ${row.resources.cpus} CPUs · ${sanitizePeerText(row.resources.memory, 16)} RAM · ${row.resources.pidsLimit} PIDs`]
      : []),
    `pid       ${row.hostPid ?? row.pid ?? "?"}`,
    `socket    ${sanitizePeerText(row.endpoint, 80) || "?"}`,
    `heartbeat ${age === null || age === undefined ? "unknown" : `${age}s ago`} (last keep-alive)`,
    `context   ${row.contextUsedPct === null ? "?" : `${Math.round(row.contextUsedPct)}%`}`,
    // The registry rewrites started_at on every heartbeat, so it is not a real start time.
    "",
  ];
  if (options.status) lines.push(options.status);
  return lines;
}

/** Keys (`project::name`) of peers a supervisor is running.
 *
 *  Kill operations are scoped to these: the registry lists EVERY peer, including the caller's own
 *  session and other human sessions, so "kill all" over the raw registry would terminate them. */
export function supervisedPeerKeys(
  records: Array<{
    cname?: string;
    project?: string;
    pid?: number;
    childPid?: number | null;
    remote?: boolean;
    machine?: string | null;
    stoppedAt?: string;
    exitedAt?: string;
    failedAt?: string;
  }>,
): Set<string> {
  const keys = new Set<string>();
  for (const record of records) {
    if (typeof record?.cname !== "string" || !record.cname) continue;
    const isRemote =
      record.remote === true &&
      typeof record.machine === "string" &&
      record.machine.trim().length > 0 &&
      !record.stoppedAt &&
      !record.exitedAt &&
      !record.failedAt;
    // pid 0 is not a process: a local record without a real supervisor pid is not killable.
    if (!isRemote && (!Number.isInteger(record?.pid) || (record?.pid ?? 0) <= 0)) continue;
    keys.add(`${record.project ?? "default"}::${record.cname}`);
  }
  return keys;
}

/** One entry per requested kill, with the process to signal and why that process is the right one. */
export interface KillPlanEntry {
  name: string;
  project: string;
  /** Supervisor pid when one owns this peer, else the peer pid. */
  signalPid: number | null;
  /** Rootless Podman container name when peer is containerized (#1512). */
  container?: string | null;
  /** True when the peer runs on a configured remote machine (#1895). */
  remote?: boolean;
  /** Remote machine alias when `remote === true`. */
  machine?: string | null;
  /** Rex block ID on the remote Rex server (#1928). */
  rexBlockId?: string | null;
  /** Remote supervisor/container PID when `remote === true`. */
  remotePid?: number | null;
  /** Hub token ID to revoke when stopping a remote peer. */
  wsTokenId?: string | null;
  reason: "supervisor" | "peer" | "remote" | "not-supervised" | "stale-record" | "ambiguous";
}

/** Disconnected/orphaned supervised peer discovered from host supervisor processes or Podman containers (#1921). */
export interface DiscoveredOrphanPeer {
  name: string;
  project: string;
  /** Live verified `coms-peer-supervisor.mjs` PID when running. */
  supervisorPid?: number | null;
  /** Running deterministic `pi-peer-*` container name when containerized. */
  container?: string | null;
}

const SUPERVISOR_VALUE_FLAGS = new Set([
  "--project",
  "--cwd",
  "--purpose",
  "--session",
  "--provider",
  "--model",
  "--agent-dir",
  "--sandbox",
  "--image",
  "--cpus",
  "--memory",
  "--pids-limit",
]);

const SUPERVISOR_SCRIPT_RE = /(?:^|[/\\])coms-peer-supervisor\.mjs$/;
const NODE_EXECUTABLE_RE = /^node(?:js)?(?:\.exe)?$/i;
const NODE_DISALLOWED_MODE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "--check"]);
const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--title",
  "--redirect-warnings",
  "--cpu-prof-dir",
  "--cpu-prof-name",
  "--heap-prof-dir",
  "--heap-prof-name",
  "--diagnostic-dir",
  "--max-old-space-size",
  "--v8-pool-size",
]);

function isNodeExecutable(arg0: string | undefined): boolean {
  if (typeof arg0 !== "string" || !arg0.trim()) return false;
  const base = arg0.trim().split(/[/\\]/).pop() ?? "";
  return NODE_EXECUTABLE_RE.test(base);
}

/**
 * Parse a `coms-peer-supervisor.mjs` argv vector into its `(name, project, sandbox, container)` identity.
 * Requires `argv[0]` to be a Node executable and the first positional script argument to be
 * `coms-peer-supervisor.mjs` so lookalike processes (`grep`, `vim`, `node -e`) never match.
 * Mirrors the sequential flag scan in `scripts/coms-peer-supervisor.mjs` so flag-like values (e.g.
 * `--purpose --project`) never mis-parse (#1770, #1921).
 */
export function parseSupervisorCommandArgs(
  argv: readonly string[],
): { name: string; project: string; sandbox: "podman" | "off"; container: string | null } | null {
  if (argv.length < 3 || !isNodeExecutable(argv[0])) return null;

  let scriptIdx = -1;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (typeof token !== "string" || !token) return null;
    if (token === "--") {
      scriptIdx = i + 1;
      break;
    }
    if (token.startsWith("-")) {
      const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
      if (NODE_DISALLOWED_MODE_FLAGS.has(flagName)) return null;
      if (!token.includes("=") && NODE_VALUE_FLAGS.has(flagName)) {
        i++;
      }
      continue;
    }
    scriptIdx = i;
    break;
  }

  if (scriptIdx < 1 || scriptIdx >= argv.length) return null;
  if (!SUPERVISOR_SCRIPT_RE.test(argv[scriptIdx] ?? "")) return null;

  const rawName = (argv[scriptIdx + 1] ?? "").trim();
  if (!rawName || rawName.startsWith("-")) return null;

  const parsedFlags = new Map<string, string>();
  for (let i = scriptIdx + 2; i < argv.length; i++) {
    const token = argv[i];
    if (SUPERVISOR_VALUE_FLAGS.has(token)) {
      const hasValue = i + 1 < argv.length;
      parsedFlags.set(token, hasValue ? String(argv[i + 1] ?? "") : "");
      if (hasValue) i++;
    }
  }

  const project = (parsedFlags.get("--project") ?? "").trim() || "default";
  const sandbox: "podman" | "off" = (parsedFlags.get("--sandbox") ?? "").trim() === "podman" ? "podman" : "off";
  const candidateContainer = sandbox === "podman" ? buildPeerContainerName(project, rawName) : null;
  const container = candidateContainer && isValidPeerContainerName(candidateContainer) ? candidateContainer : null;
  return { name: rawName, project, sandbox, container };
}

function verifyPeerContainer(project: string, name: string, candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || !isValidPeerContainerName(trimmed)) return null;
  return trimmed === buildPeerContainerName(project, name) ? trimmed : null;
}

/** Decide what a kill request may signal.
 *
 *  Scope decisions are the dangerous part, so they are pure and reported per peer: a peer with no
 *  live supervisor record is `not-supervised` (never signalled — that would hit a human session or a
 *  reused pid), and a retired record is `stale-record`. Disconnected/orphaned supervised peers
 *  discovered via verified host `coms-peer-supervisor.mjs` processes or running `pi-peer-*`
 *  containers are merged into the plan so `coms_peer_kill` cleans them up even when absent from
 *  `pi-ws-server` (#1921). */
export function planPeerKills(args: {
  rows: RegistryRow[];
  supervisedKeys: Set<string>;
  records: Array<{
    cname?: string;
    project?: string;
    pid?: number;
    childPid?: number | null;
    container?: string | null;
    remote?: boolean;
    machine?: string | null;
    rexBlockId?: string | null;
    remotePid?: number | null;
    wsTokenId?: string | null;
    stoppedAt?: string;
    exitedAt?: string;
    failedAt?: string;
  }>;
  request: { name?: string | null; project?: string | null; all?: boolean | null };
  isAlive: (row: RegistryRow) => boolean;
  /** Disconnected/orphaned supervisors or containers verified outside `pi-ws-server` (#1921). */
  orphans?: readonly DiscoveredOrphanPeer[];
  /** Keys (`project::name`) already stopped in an earlier pass, skipped when planning remote fallback kills. */
  skipKeys?: ReadonlySet<string>;
  logger?: { debug: (msg: string, data?: unknown) => void };
}): KillPlanEntry[] {
  const requestedProject = (args.request.project ?? "").trim();
  // `*` is the "every project" view, not a project name. Anything else is a literal filter.
  const everyProject = !requestedProject || requestedProject === "*";
  const scope = everyProject
    ? args.rows
    : args.rows.filter((row) => row.project === requestedProject);
  const name = (args.request.name ?? "").trim();
  const candidates = args.request.all === true
    ? scope
    : name ? scope.filter((row) => row.name === name) : [];

  // Collect matching disconnected/orphaned supervisors & containers, deduplicated by project::name.
  const orphanByKey = new Map<string, { name: string; project: string; supervisorPid: number | null; container: string | null }>();
  for (const raw of args.orphans ?? []) {
    const oName = (raw.name ?? "").trim();
    if (!oName) continue;
    const oProject = (raw.project ?? "").trim() || "default";
    if (!everyProject && oProject !== requestedProject) continue;
    if (args.request.all !== true && (!name || oName !== name)) continue;
    const pid = typeof raw.supervisorPid === "number" && Number.isInteger(raw.supervisorPid) && raw.supervisorPid > 0
      ? raw.supervisorPid
      : null;
    const verifiedContainer = verifyPeerContainer(oProject, oName, raw.container);
    if (pid === null && !verifiedContainer) continue;
    const key = `${oProject}::${oName}`;
    const existing = orphanByKey.get(key);
    if (!existing) {
      orphanByKey.set(key, { name: oName, project: oProject, supervisorPid: pid, container: verifiedContainer });
    } else {
      if (existing.supervisorPid === null && pid !== null) existing.supervisorPid = pid;
      if (!existing.container && verifiedContainer) existing.container = verifiedContainer;
    }
  }

  // Collect active (non-retired) remote supervision records matching the request (#1928).
  const activeRemoteByKey = new Map<
    string,
    {
      name: string;
      project: string;
      machine: string;
      rexBlockId: string | null;
      remotePid: number | null;
      container: string | null;
      wsTokenId: string | null;
    }
  >();
  for (const rec of args.records) {
    if (!rec || rec.remote !== true) continue;
    if (rec.stoppedAt || rec.exitedAt || rec.failedAt) continue;
    const rName = typeof rec.cname === "string" ? rec.cname.trim() : "";
    const rMachine = typeof rec.machine === "string" ? rec.machine.trim() : "";
    if (!rName || !rMachine) continue;
    const rProject = (typeof rec.project === "string" ? rec.project.trim() : "") || "default";
    if (!everyProject && rProject !== requestedProject) continue;
    if (args.request.all !== true && (!name || rName !== name)) continue;
    const key = `${rProject}::${rName}`;
    if (args.skipKeys?.has(key) || activeRemoteByKey.has(key)) continue;
    activeRemoteByKey.set(key, {
      name: rName,
      project: rProject,
      machine: rMachine,
      rexBlockId: typeof rec.rexBlockId === "string" && rec.rexBlockId.trim() ? rec.rexBlockId.trim() : null,
      remotePid: typeof rec.remotePid === "number" && Number.isInteger(rec.remotePid) ? rec.remotePid : null,
      container: verifyPeerContainer(rProject, rName, rec.container),
      wsTokenId: typeof rec.wsTokenId === "string" && rec.wsTokenId ? rec.wsTokenId : null,
    });
  }

  args.logger?.debug("coms_kill_plan_scope", {
    project: requestedProject || "<none>",
    everyProject,
    rows: scope.length,
    orphans: orphanByKey.size,
  });

  // Two peers sharing a name across projects (live, orphaned, or remote): refusing beats stopping the wrong one.
  if (!args.request.all && name && everyProject) {
    const matchedProjects = new Set<string>();
    for (const row of candidates) matchedProjects.add(row.project);
    for (const orphan of orphanByKey.values()) matchedProjects.add(orphan.project);
    for (const remote of activeRemoteByKey.values()) matchedProjects.add(remote.project);
    if (matchedProjects.size > 1) {
      return [...matchedProjects].map((project) => ({ name, project, signalPid: null, reason: "ambiguous" as const }));
    }
  }

  const plannedByKey = new Map<string, KillPlanEntry>();
  const orderedKeys: string[] = [];

  for (const row of candidates) {
    const key = `${row.project}::${row.name}`;
    let entry: KillPlanEntry;
    if (!args.supervisedKeys.has(key)) {
      entry = { name: row.name, project: row.project, signalPid: null, reason: "not-supervised" };
    } else if (!args.isAlive(row)) {
      entry = { name: row.name, project: row.project, signalPid: null, reason: "stale-record" };
    } else {
      const record = args.records.find(
        (r) => r?.cname === row.name && (r?.project ?? "default") === row.project,
      );
      if (!record) {
        entry = { name: row.name, project: row.project, signalPid: null, reason: "stale-record" };
      } else {
        // #1512: derive container kill target strictly from the host-owned supervision record
        // verified against the deterministic identity-hashed container name (never trust an
        // arbitrary peer-written registry container name or peer-written host_pid).
        const verifiedContainer = verifyPeerContainer(row.project, row.name, record.container);
        const isContainerized = Boolean(verifiedContainer);

        if (record.stoppedAt || record.exitedAt || record.failedAt) {
          if (record.remote === true && row.remote !== true) {
            // A retired remote record must never authorize signalling a local human peer.
            entry = { name: row.name, project: row.project, signalPid: null, reason: "not-supervised" };
          } else {
            // A retired record is leftover bookkeeping, not a reason to leave a LIVE peer running.
            entry = {
              name: row.name,
              project: row.project,
              signalPid: isContainerized ? null : (row.pid ?? null),
              ...(verifiedContainer ? { container: verifiedContainer } : {}),
              reason: "peer",
            };
          }
        } else if (record.remote === true) {
          const recordMachine = typeof record.machine === "string" ? record.machine.trim() : "";
          if (recordMachine && row.remote === true && (!row.machine || row.machine === recordMachine)) {
            // #1895/#1928: remote supervised peer — kill via Rex and/or WS shutdown RPC.
            entry = {
              name: row.name,
              project: row.project,
              signalPid: null,
              remote: true,
              machine: recordMachine,
              ...(typeof record.rexBlockId === "string" && record.rexBlockId.trim()
                ? { rexBlockId: record.rexBlockId.trim() }
                : {}),
              remotePid: typeof record.remotePid === "number" && Number.isInteger(record.remotePid) ? record.remotePid : null,
              ...(verifiedContainer ? { container: verifiedContainer } : {}),
              ...(typeof record.wsTokenId === "string" && record.wsTokenId ? { wsTokenId: record.wsTokenId } : {}),
              reason: "remote" as const,
            };
          } else {
            // Active remote record cannot authorize signalling a local human peer or a mismatched machine.
            entry = { name: row.name, project: row.project, signalPid: null, reason: "not-supervised" };
          }
        } else if (Number.isInteger(record.pid) && (record.childPid === row.pid || Boolean(verifiedContainer))) {
          // Signal the host supervisor when its recorded child matches or it owns the verified container.
          entry = {
            name: row.name,
            project: row.project,
            signalPid: record.pid as number,
            ...(verifiedContainer ? { container: verifiedContainer } : {}),
            reason: "supervisor",
          };
        } else {
          entry = {
            name: row.name,
            project: row.project,
            signalPid: isContainerized ? null : (row.pid ?? null),
            ...(verifiedContainer ? { container: verifiedContainer } : {}),
            reason: "peer",
          };
        }
      }
    }
    if (!plannedByKey.has(key)) orderedKeys.push(key);
    plannedByKey.set(key, entry);
  }

  for (const [key, orphan] of orphanByKey) {
    const existing = plannedByKey.get(key);
    if (existing && (existing.reason === "supervisor" || existing.reason === "peer" || existing.reason === "remote")) {
      if (existing.reason !== "remote" && !existing.container && orphan.container) {
        existing.container = orphan.container;
      }
      continue;
    }
    const orphanEntry: KillPlanEntry = orphan.supervisorPid !== null
      ? {
          name: orphan.name,
          project: orphan.project,
          signalPid: orphan.supervisorPid,
          ...(orphan.container ? { container: orphan.container } : {}),
          reason: "supervisor",
        }
      : {
          name: orphan.name,
          project: orphan.project,
          signalPid: null,
          container: orphan.container,
          reason: "peer",
        };
    if (!plannedByKey.has(key)) orderedKeys.push(key);
    plannedByKey.set(key, orphanEntry);
  }

  for (const [key, remote] of activeRemoteByKey) {
    const existing = plannedByKey.get(key);
    if (existing && existing.reason !== "stale-record") {
      continue;
    }
    const remoteEntry: KillPlanEntry = {
      name: remote.name,
      project: remote.project,
      signalPid: null,
      remote: true,
      machine: remote.machine,
      ...(remote.rexBlockId ? { rexBlockId: remote.rexBlockId } : {}),
      remotePid: remote.remotePid,
      ...(remote.container ? { container: remote.container } : {}),
      ...(remote.wsTokenId ? { wsTokenId: remote.wsTokenId } : {}),
      reason: "remote" as const,
    };
    if (!plannedByKey.has(key)) orderedKeys.push(key);
    plannedByKey.set(key, remoteEntry);
  }

  return orderedKeys.map((key) => plannedByKey.get(key)!);
}

/** Explain who created a peer.
 *
 *  The supervisor record wins because it describes the process. Otherwise the activation entry point
 *  is used, and they are genuinely different: `pi --coms` is a CLI start, not somebody typing a
 *  slash command. `unknown` is honest for a peer that predates either field rather than guessing
 *  "user". */
export function describePeerOrigin(row: RegistryRow): { by: string; via: string } {
  const record = (row.createdBy ?? "").trim();
  if (record === "agent" || record === "user") {
    return { by: record, via: "supervisor" };
  }
  const entry = (row.origin ?? "").trim();
  if (entry === "tool") return { by: "agent", via: "coms_start tool" };
  if (entry === "slash") return { by: "user", via: "/coms start" };
  if (entry === "cli") return { by: "user", via: "pi --coms" };
  if (entry === "auto") return { by: "auto", via: "coms_auto_start" };
  // Peers started before the entry-point vocabulary keep writing these two values.
  if (entry === "agent") return { by: "agent", via: "coms_start (legacy record)" };
  if (entry === "user") return { by: "user", via: "/coms start (legacy record)" };
  return { by: "unknown", via: "no record" };
}

/** Verify a peer activation handle carries a live `ws-hub://` endpoint. */
export function activationVerified(
  self: { endpoint?: string | null } | null | undefined,
  _platform?: string,
  _exists?: (path: string) => boolean,
): boolean {
  if (!self?.endpoint) return false;
  return isWsHubEndpoint(self.endpoint);
}

/** What to do with a persisted "active" claim.
 *
 *  The flag is not proof: right after a reload the peer needs a couple of seconds to register, and a
 *  claim without a socket is a lie the caller acts on. A verified claim is reused; an unverified one
 *  is treated as stale and the caller STARTS a fresh peer, because "run /coms stop first" made a
 *  reload recovery manual for no reason. */
export function planActiveClaim(
  self: { endpoint?: string | null } | null | undefined,
  platform: string,
  exists: (path: string) => boolean,
  logger?: { warn: (msg: string, data?: unknown) => void },
): { action: "reuse" | "restart"; message: string } {
  if (activationVerified(self, platform, exists)) {
    return { action: "reuse", message: "📡 coms already active" };
  }
  logger?.warn("coms_active_claim_unverified", { endpoint: self?.endpoint ?? null });
  return {
    action: "restart",
    message: "📡 coms: the previous peer is gone (no socket) — starting a fresh one",
  };
}

/** Which project a tool call should see.
 *
 *  A human running `/coms list` wants the whole machine, but an LLM must not be shown peers from a
 *  project it cannot address — it will try to message them, and "who is this peer?" costs a turn.
 *  Default scope is therefore the caller's own project; `*` (or `all`) asks for every project. */
export function resolvePeerScope(
  requested: string | null | undefined,
  ownProject: string,
): { project: string | null; everyProject: boolean } {
  const wanted = (requested ?? "").trim();
  if (wanted === "*" || wanted.toLowerCase() === "all") return { project: null, everyProject: true };
  if (wanted) return { project: wanted, everyProject: false };
  return { project: ownProject || null, everyProject: false };
}

/** Windows refuses these as directory names, so a project that reaches `projects/<name>` fails before
 *  the peer can register. Checked on every platform so a peer started here still works there. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Why a project namespace cannot be used, or null when it can. */
export function projectProblem(project: string): string | null {
  if (/[\/\\]/.test(project)) return "project must not contain path separators";
  if (project.includes("..")) return "project must not contain '..'";
  if (/[\x00-\x1f]/.test(project)) return "project must not contain control characters";
  // `.` alone (and any all-dots name) resolves to `projects/agents`, so the peer registers under the
  // scanner's own directory name instead of a project and disappears from listings.
  if (/^\.+$/.test(project)) return "project must not be dots only";
  if (WINDOWS_RESERVED.test(project)) return `"${project}" is reserved on Windows`;
  if (project.includes(":")) return "project must not contain ':'";
  return null;
}

/** Why a container cannot use the claude-sdk provider, or null when it can. The host's `claude` login
 *  is never copied into peers, so the user has to supply a token of their own. */
export function claudePeerLoginProblem(provider: string | null | undefined, env: NodeJS.ProcessEnv): string | null {
  if (provider?.trim() !== "claude-sdk" || env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return null;
  return (
    "claude-sdk needs CLAUDE_CODE_OAUTH_TOKEN in a Podman peer, because your claude login is not copied into containers. " +
    "Ask the user to run `claude setup-token` in their own terminal, set CLAUDE_CODE_OAUTH_TOKEN to the token it prints, and start Pi again from there. " +
    "The token must not be pasted into this chat."
  );
}

/** Validate a peer name and build the supervisor invocation.
 *
 *  Spawning a peer is a plain `node <supervisor> <name> …` call, which is exactly why a model could
 *  not discover it: no tool named it. The command is built here so it is testable, and the checks
 *  keep a name from becoming a shell/argv surprise in the supervisor. */
export function buildPeerSpawn(
  supervisorPath: string,
  args: {
    cname?: string | null;
    project?: string | null;
    cwd?: string | null;
    purpose?: string | null;
    session?: string | null;
    provider?: string | null;
    model?: string | null;
    sandbox?: "off" | "podman" | null;
    image?: string | null;
    cpus?: number | null;
    memory?: string | null;
    pidsLimit?: number | null;
    /** Environment the peer is started from. Default: this process. */
    env?: NodeJS.ProcessEnv;
  },
  logger?: { warn: (msg: string, data?: unknown) => void },
): { ok: true; command: string[] } | { ok: false; message: string } {
  const refuse = (reason: string, message: string) => {
    logger?.warn("coms_spawn_refused", { reason, cname: args.cname ?? null, project: args.project ?? null });
    return { ok: false as const, message };
  };
  const cname = (args.cname ?? "").trim();
  if (!cname) return refuse("missing_cname", "coms peer spawn: cname is required");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cname)) {
    return refuse("invalid_cname", "coms peer spawn: cname must be 1-64 chars of letters, digits, dot, dash or underscore");
  }
  if (!supervisorPath) return refuse("missing_supervisor", "coms peer spawn: supervisor script not found (is pi-orchestrator-config installed?)");
  const command = ["node", supervisorPath, cname];
  const project = (args.project ?? "").trim();
  // A project namespace becomes a DIRECTORY NAME inside the coms root, so it is validated like a
  // filename: no separators, no `..`, nothing that could place registry files elsewhere.
  if (project) {
    const problem = projectProblem(project);
    if (problem) return refuse("invalid_project", `coms peer spawn: ${problem}`);
    command.push("--project", project);
  }
  const cwd = (args.cwd ?? "").trim();
  if (cwd) command.push("--cwd", cwd);
  const purpose = (args.purpose ?? "").trim();
  if (purpose) command.push("--purpose", purpose);
  const session = (args.session ?? "").trim();
  if (session) {
    if (/[\x00-\x1f]/.test(session)) {
      return refuse("invalid_session", "coms peer spawn: session must not contain control characters");
    }
    command.push("--session", session);
  }
  let hasProvider = false;
  if (args.provider !== undefined && args.provider !== null) {
    if (typeof args.provider !== "string" || /[\x00-\x1f\x7f]/.test(args.provider)) {
      return refuse("invalid_provider", "coms peer spawn: provider must not contain control characters");
    }
    const provider = args.provider.trim();
    if (provider) {
      if (!isValidPeerModelToken(provider)) {
        return refuse("invalid_provider", "coms peer spawn: provider must not contain whitespace, control characters, or start with '-'");
      }
      hasProvider = true;
      command.push("--provider", provider);
    }
  }
  let hasModel = false;
  if (args.model !== undefined && args.model !== null) {
    if (typeof args.model !== "string" || /[\x00-\x1f\x7f]/.test(args.model)) {
      return refuse("invalid_model", "coms peer spawn: model must not contain control characters");
    }
    const model = args.model.trim();
    if (model) {
      if (!isValidPeerModelToken(model)) {
        return refuse("invalid_model", "coms peer spawn: model must not contain whitespace, control characters, or start with '-'");
      }
      hasModel = true;
      command.push("--model", model);
    }
  }
  if (hasProvider !== hasModel) {
    return refuse("partial_model_override", "coms peer spawn: provider and model must be specified together");
  }
  if (args.sandbox === "podman") {
    const loginProblem = claudePeerLoginProblem(args.provider, args.env ?? process.env);
    if (loginProblem) return refuse("missing_claude_token", `coms peer spawn: ${loginProblem}`);
    const image = (args.image ?? "").trim();
    if (!image || /[\x00-\x1f\s]/.test(image)) {
      return refuse("invalid_image", "coms peer spawn: podman sandbox requires a valid image tag");
    }
    command.push("--sandbox", "podman", "--image", image);
    if (
      typeof args.cpus === "number" &&
      Number.isInteger(args.cpus) &&
      args.cpus >= MIN_PODMAN_CPUS &&
      args.cpus <= MAX_PODMAN_CPUS
    ) {
      command.push("--cpus", String(args.cpus));
    }
    const memRaw = (args.memory ?? "").trim();
    if (memRaw) {
      const memCheck = validatePodmanMemory(memRaw);
      if (memCheck.ok) {
        command.push("--memory", memCheck.value);
      }
    }
    if (
      typeof args.pidsLimit === "number" &&
      Number.isInteger(args.pidsLimit) &&
      args.pidsLimit >= MIN_PODMAN_PIDS_LIMIT &&
      args.pidsLimit <= MAX_PODMAN_PIDS_LIMIT
    ) {
      command.push("--pids-limit", String(args.pidsLimit));
    }
  }
  return { ok: true, command };
}

/**
 * Enforce `coms_max_concurrent_peers` (`0` = unlimited) before spawning or reviving a supervised peer (#1562).
 * Counts only currently active supervised peers (plus any in-flight spawns not yet recorded), never
 * interactive user TUI sessions.
 */
export function checkConcurrentPeerLimit(args: {
  maxConcurrentPeers: number;
  activeSupervised: readonly Pick<ActiveSupervisedPeer, "name" | "project">[];
  inFlightPeers?: readonly { name: string; project: string }[];
  targetName?: string | null;
  targetProject?: string | null;
}): { allowed: true; activeCount: number; maxPeers: number } | { allowed: false; activeCount: number; maxPeers: number; message: string } {
  const maxPeers = Number.isInteger(args.maxConcurrentPeers) && args.maxConcurrentPeers >= 0
    ? args.maxConcurrentPeers
    : 5;
  const combined = new Map<string, { name: string; project: string }>();
  for (const peer of args.activeSupervised) {
    combined.set(`${peer.project}::${peer.name}`, { name: peer.name, project: peer.project });
  }
  for (const peer of args.inFlightPeers ?? []) {
    const key = `${peer.project}::${peer.name}`;
    if (!combined.has(key)) combined.set(key, { name: peer.name, project: peer.project });
  }
  const activeCount = combined.size;
  if (maxPeers === 0 || activeCount < maxPeers) {
    return { allowed: true, activeCount, maxPeers };
  }
  const target = sanitizePeerText((args.targetName ?? "").trim() || "peer", 48);
  const targetProject = (args.targetProject ?? "").trim();
  const activeLabels = [...combined.values()]
    .sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)))
    .map((p) => {
      const safeName = sanitizePeerText(p.name, 40);
      if (targetProject && p.project === targetProject) return safeName;
      return `${safeName}·${sanitizePeerText(p.project, 40)}`;
    })
    .join(", ");
  return {
    allowed: false,
    activeCount,
    maxPeers,
    message: `Cannot spawn peer "${target}": concurrent supervised peer limit reached (${activeCount}/${maxPeers} active: ${activeLabels}). Stop a peer with coms_peer_kill or raise coms_max_concurrent_peers (set to 0 for unlimited).`,
  };
}

/** What a kill request may touch.
 *
 *  `all` is scoped to the caller's project — a tool must not wipe the machine — while a NAMED peer is
 *  looked up across projects (with ambiguity refused), because naming one is already specific and a
 *  peer in another project may legitimately be the one the caller means. */
export function resolveKillScope(
  request: { name?: string | null; project?: string | null; all?: boolean | null },
  ownProject: string,
  logger?: { debug: (msg: string, data?: unknown) => void; warn: (msg: string, data?: unknown) => void },
): { name?: string; project?: string; all?: boolean; refused?: string } {
  if (request.all === true) {
    const requested = (request.project ?? "").trim();
    // `*` is the "every project" view, not a project name: killing in it must cover what it shows.
    if (requested === "*") {
      logger?.debug("coms_kill_scope", { all: true, project: "*" });
      return { all: true, project: "*" };
    }
    const project = requested || (ownProject ?? "").trim();
    // No scope means NO kill: falling open here stopped every project's peers.
    if (!project) {
      const refused = "coms peer kill: cannot tell which project to scope all to — pass project explicitly";
      logger?.warn("coms_kill_refused", { reason: "no_project_scope", request: { all: true } });
      return { all: true, refused };
    }
    logger?.debug("coms_kill_scope", { all: true, project });
    return { all: true, project };
  }
  const name = (request.name ?? "").trim();
  const project = (request.project ?? "").trim();
  logger?.debug("coms_kill_scope", { name, project: project || "*" });
  return { name, project: project || undefined };
}

/** Why the user path may not send to `found` (#1077): null means exactly one candidate, so send
 *  it. A human aiming at one peer must never hit another, so two candidates is a refusal naming
 *  them — not the agent tools' "pick the freshest" shortcut. */
export function userTargetProblem(
  found: Array<{ name: string; project: string }>,
  asked: string,
  project?: string,
): string | null {
  if (found.length === 0) {
    return `no live peer "${asked}"${project ? ` in project "${project}"` : ""}`;
  }
  if (found.length === 1) return null;
  const where = found.map((row) => `${row.name}·${row.project}`).join(", ");
  return `"${asked}" is ambiguous (${where}) — pass --project to choose`;
}

/**
 * Derive recently stopped supervised peers from `~/.pi/coms/peers/*.json` records (#1417).
 * Excludes peers that currently have a matching live registry row (`project::name`),
 * deduplicates per `project::name` keeping the newest stop/exit timestamp, and returns
 * rows marked `stopped: true` so `/coms` can display them and revive them via `r`.
 */
export function listStoppedSupervisedPeers(
  records: readonly SupervisionRecord[],
  liveRows: readonly Pick<RegistryRow, "project" | "name">[],
  filter: PeerFilter = {},
  maxCount = 20,
): RegistryRow[] {
  const liveKeys = new Set(liveRows.map((row) => `${row.project}::${row.name}`));
  const latestByKey = new Map<string, { ts: number; row: RegistryRow }>();

  for (const record of records) {
    const cname = typeof record?.cname === "string" ? record.cname.trim() : "";
    if (!cname) continue;
    const project = typeof record.project === "string" && record.project.trim()
      ? record.project.trim()
      : "default";
    if (filter.project && project !== filter.project) continue;
    if (filter.name && cname !== filter.name) continue;

    const key = `${project}::${cname}`;
    if (liveKeys.has(key)) continue;

    const stoppedAt = record.exitedAt ?? record.stoppedAt ?? record.failedAt ?? null;
    if (!stoppedAt) continue;

    const ts = Date.parse(stoppedAt) || 0;
    const prev = latestByKey.get(key);
    if (prev && prev.ts >= ts) continue;

    const sessionId = (typeof record.piSessionId === "string" && record.piSessionId.trim())
      ? record.piSessionId.trim()
      : (typeof record.session === "string" && record.session.trim() ? record.session.trim() : null);

    const recordProvider = typeof record.provider === "string" && record.provider.trim() ? record.provider.trim() : null;
    const recordModel = typeof record.model === "string" && record.model.trim() ? record.model.trim() : undefined;

    latestByKey.set(key, {
      ts,
      row: {
        project,
        name: cname,
        pid: null,
        cwd: typeof record.cwd === "string" ? record.cwd : "",
        purpose: typeof record.purpose === "string" ? record.purpose : "",
        ...(recordProvider ? { provider: recordProvider, requestedProvider: recordProvider } : {}),
        ...(recordModel ? { model: recordModel, requestedModel: recordModel } : {}),
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: typeof record.startedAt === "string" ? record.startedAt : null,
        heartbeatAt: null,
        origin: null,
        createdBy: typeof record.createdBy === "string" ? record.createdBy : null,
        piSessionId: sessionId,
        stopped: true,
        stoppedAt,
        exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
        workload: null,
        container: typeof record.container === "string" && record.container.trim() ? record.container.trim() : null,
        sandbox: record.sandbox === "podman" || (typeof record.container === "string" && record.container.trim().length > 0) ? "podman" : "off",
        resources: parsePeerSandboxResources(record.resources),
        ...(record.remote === true ? { remote: true } : {}),
        ...(typeof record.machine === "string" && record.machine.trim() ? { machine: record.machine.trim() } : {}),
      },
    });
  }

  const sorted = [...latestByKey.values()]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, Math.max(1, maxCount))
    .map((entry) => entry.row);
  log.debug("stopped_supervised_peers_listed", { total: records.length, stopped: sorted.length });
  return sorted;
}

/** Deterministic overlay row ID for a live or stopped peer. */
export function peerOverlayRowId(row: Pick<RegistryRow, "project" | "name" | "endpoint" | "stopped">): string {
  if (row.stopped) return `stopped:${row.project}:${row.name}`;
  return `${row.project}:${row.name}\0${row.endpoint}`;
}

function historyDirectionPrefix(direction: HistoryRecord["direction"]): string {
  switch (direction) {
    case "out":
      return "→ sent";
    case "in":
      return "← recv";
    case "steer":
      return "⚡ steer";
    case "response_out":
      return "↩ reply sent";
    case "response_in":
      return "↩ reply recv";
    default:
      return "msg";
  }
}

/**
 * Aggregate chronological COMS lifecycle, message, and error events for the `/coms`
 * `[2] Activity` tab (#1417). All peer-supplied strings are sanitized before display.
 */
export function collectComsActivityEvents(args: {
  historyRecords: readonly HistoryRecord[];
  livePeers: readonly RegistryRow[];
  stoppedPeers?: readonly RegistryRow[];
  allKnownPeers?: readonly Pick<RegistryRow, "project" | "name" | "endpoint" | "stopped">[];
  projectFilter?: string | null;
  maxTotal?: number;
  now?: number;
}): ActivityEvent[] {
  const maxTotal = args.maxTotal ?? 400;
  const now = args.now ?? Date.now();
  const stoppedPeers = args.stoppedPeers ?? [];
  const events: ActivityEvent[] = [];

  // Project-qualified lookup prevents same-named peers in different projects from colliding.
  const rowIdByQualified = new Map<string, string>();
  const rowIdsByName = new Map<string, string[]>();

  const registerRosterLookup = (
    row: Pick<RegistryRow, "project" | "name" | "endpoint" | "stopped">,
    id: string,
  ): void => {
    const qKey = `${row.project}::${row.name}`;
    if (!rowIdByQualified.has(qKey)) rowIdByQualified.set(qKey, id);
    const list = rowIdsByName.get(row.name) ?? [];
    if (!list.includes(id)) list.push(id);
    rowIdsByName.set(row.name, list);
  };

  for (const row of args.livePeers) {
    const id = peerOverlayRowId(row);
    registerRosterLookup(row, id);
    const ts = row.startedAt ? (Date.parse(row.startedAt) || now) : now;
    const stateDesc = isPeerBusy(row)
      ? `peer busy${row.queueDepth ? ` (queue ${row.queueDepth})` : ""}`
      : "peer online";
    events.push({
      id: `live:${id}`,
      timestamp: ts,
      sourceId: id,
      sourceLabel: sanitizePeerText(row.name, 36) || "peer",
      category: "lifecycle",
      summary: `${stateDesc} · ${sanitizePeerText(row.project, 32)}`,
    });
  }

  for (const row of stoppedPeers) {
    const id = peerOverlayRowId(row);
    registerRosterLookup(row, id);
    const ts = row.stoppedAt ? (Date.parse(row.stoppedAt) || now) : now;
    const isErr = typeof row.exitCode === "number" && row.exitCode !== 0;
    const codePart = typeof row.exitCode === "number" ? ` (exit ${row.exitCode})` : "";
    events.push({
      id: `stopped:${id}`,
      timestamp: ts,
      sourceId: id,
      sourceLabel: sanitizePeerText(row.name, 36) || "peer",
      category: isErr ? "error" : "lifecycle",
      summary: `peer stopped${codePart} · ${sanitizePeerText(row.project, 32)}`,
    });
  }

  // Also index any additional known peers across all projects by verified project::name so
  // project-scoped Activity messages to verified remote recipients resolve cleanly on Enter.
  if (args.allKnownPeers) {
    for (const row of args.allKnownPeers) {
      const qKey = `${row.project}::${row.name}`;
      if (!rowIdByQualified.has(qKey)) {
        rowIdByQualified.set(qKey, peerOverlayRowId(row));
      }
    }
  }

  for (let i = 0; i < args.historyRecords.length; i++) {
    const rec = args.historyRecords[i];
    const ownerProject = typeof rec.project === "string" && rec.project.trim() ? rec.project.trim() : null;
    // In project-scoped views, require a proven matching owner project — never leak
    // other-project records or legacy untagged records merely because a peer name matches.
    if (args.projectFilter && ownerProject !== args.projectFilter) continue;

    const ts = Date.parse(rec.ts) || now;
    const hasErr = Boolean(rec.error) || /fail|error|reject|timeout|refus/i.test(rec.status ?? "");
    const category: ActivityCategory = hasErr ? "error" : "message";
    const prefix = historyDirectionPrefix(rec.direction);
    const preview = sanitizePeerText(rec.preview || "", 110);
    const errPart = rec.error ? ` — ${sanitizePeerText(rec.error, 60)}` : "";
    const statusPart = !rec.error && rec.status ? ` [${sanitizePeerText(rec.status, 24)}]` : "";

    // Route Enter ONLY using the verified remote `peer_project` — never assume the record
    // owner's project equals a remote sender's project (a cross-project sender can share a
    // name with a local namesake).
    const verifiedPeerProject = typeof rec.peer_project === "string" && rec.peer_project.trim()
      ? rec.peer_project.trim()
      : null;
    let sourceId: string;
    if (verifiedPeerProject) {
      sourceId = rowIdByQualified.get(`${verifiedPeerProject}::${rec.peer}`) ?? `peer:${verifiedPeerProject}:${rec.peer}`;
    } else {
      const candidates = rowIdsByName.get(rec.peer) ?? [];
      if (candidates.length > 1) {
        sourceId = `peer:ambiguous:${rec.peer}`;
      } else if (!ownerProject && candidates.length === 1) {
        // Legacy record (predating project/peer_project) in all-projects view with a unique match.
        sourceId = candidates[0];
      } else {
        // Unverified remote sender project: leave unlinked so Enter never opens a local namesake.
        sourceId = `peer:unverified:${rec.peer}`;
      }
    }

    events.push({
      id: `hist:${rec.msg_id}:${rec.direction}:${i}`,
      timestamp: ts,
      sourceId,
      sourceLabel: sanitizePeerText(rec.peer, 36) || "peer",
      category,
      summary: `${prefix}${statusPart}: ${preview}${errPart}`,
    });
  }

  events.sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id.localeCompare(b.id)));
  if (events.length > maxTotal) return events.slice(-maxTotal);
  return events;
}

/** Safe plain-text fallback for headless / non-UI `/coms` invocations. */
export function formatComsPeersPlainText(
  livePeers: readonly RegistryRow[],
  stoppedPeers: readonly RegistryRow[] = [],
  events: readonly ActivityEvent[] = [],
  emptyMessage = "No peers in the coms registry.",
  machines?: readonly RemoteMachineRecord[],
): string {
  if (livePeers.length === 0 && stoppedPeers.length === 0 && events.length === 0) {
    return emptyMessage;
  }
  const lines: string[] = [];
  if (livePeers.length > 0) {
    lines.push(formatPeerTable([...livePeers], machines));
  }
  if (stoppedPeers.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Recently stopped supervised peer(s) (${stoppedPeers.length}):`);
    for (const row of stoppedPeers) {
      const container = row.container?.trim() || "";
      const runtime = isPeerSandboxed(row)
        ? (container ? ` 🐳 ${sanitizePeerText(container, 48)}` : " 🐳")
        : " 💻";
      const remoteBadge = formatRemotePeerBadge(row);
      const remotePart = remoteBadge ? ` ${remoteBadge}` : "";
      const sessionHint = row.piSessionId ? " [session]" : "";
      lines.push(
        `○ ${sanitizePeerText(row.name, 40)} · ${sanitizePeerText(row.project, 40)}${remotePart} (stopped${runtime}${sessionHint}) — ${sanitizePeerText(row.cwd, 120) || "?"}`,
      );
    }
  }
  if (events.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Recent COMS activity:");
    for (const ev of events.slice(-10)) {
      lines.push(`  ${formatActivityEventPlain(ev)}`);
    }
  }
  return lines.join("\n");
}

export const MAX_WAITLIST_PENDING_NAMES = 16;
export const SLOT_WAITLIST_DEBOUNCE_MS = 150;
export const SLOT_WAITLIST_POLL_MS = 2_000;
export const SLOT_WAITLIST_TTL_MS = 30 * 60 * 1_000;
export const PEER_SLOT_WAITLIST_ERROR_SUFFIX =
  "This session has been tagged as waiting and will be notified automatically as soon as a peer slot opens.";

export interface PeerSlotCapacitySnapshot {
  available: boolean;
  activeCount: number;
  maxPeers: number;
  /** Optional per-target capacity evaluator for pinned waitlisted requests (`"local"` or remote alias). */
  checkTarget?: (machine?: string) => { available: boolean; activeCount: number; maxPeers: number };
}

export interface PendingPeerWaitRequest {
  name?: string | null;
  project?: string | null;
  cwd?: string | null;
  model?: string | null;
  machine?: string | null;
  sessionId?: string | null;
}

export interface PendingPeerWaitEntry extends PendingPeerWaitMetadata {
  requestedAt: number;
}

export interface PeerSlotAvailableEvent {
  activeCount: number;
  maxPeers: number;
  pendingNames: string[];
  pendingRequests: PendingPeerWaitMetadata[];
  message: string;
}

function formatPendingPeerLabel(entry: string | PendingPeerWaitMetadata): string {
  if (typeof entry === "string") return sanitizePeerText(entry.trim(), 48);
  const name = sanitizePeerText(entry.name.trim(), 48);
  if (!name) return "";
  const details: string[] = [];
  const project = entry.project ? sanitizePeerText(entry.project.trim(), 64) : "";
  const model = entry.model ? sanitizePeerText(entry.model.trim(), 80) : "";
  const machine = entry.machine ? sanitizePeerText(entry.machine.trim(), 64) : "";
  const cwd = entry.cwd ? sanitizePeerText(entry.cwd.trim(), 120) : "";
  if (project) details.push(`project: ${project}`);
  if (model) details.push(`model: ${model}`);
  if (machine) details.push(`machine: ${machine}`);
  if (cwd) details.push(`cwd: ${cwd}`);
  return details.length > 0 ? `${name} (${details.join(", ")})` : name;
}

export function formatPeerSlotAvailableMessage(args: {
  activeCount: number;
  maxPeers: number;
  pendingNames?: readonly string[];
  pendingRequests?: readonly PendingPeerWaitMetadata[];
}): string {
  const capLabel = args.maxPeers === 0 ? `${args.activeCount}/unlimited` : `${args.activeCount}/${args.maxPeers}`;
  const source: readonly (string | PendingPeerWaitMetadata)[] =
    args.pendingRequests && args.pendingRequests.length > 0
      ? args.pendingRequests
      : (args.pendingNames ?? []);
  const cleanLabels = source.map(formatPendingPeerLabel).filter(Boolean);
  if (cleanLabels.length === 0) {
    return `[COMS] Peer slot available (${capLabel} active) — you can now spawn a peer via coms_peer_spawn.`;
  }
  return `[COMS] Peer slot available (${capLabel} active) — you can now spawn peer(s): ${cleanLabels.join(", ")} via coms_peer_spawn.`;
}

export interface PeerSlotWaitlistOptions {
  getSessionId?: () => string | null;
  checkCapacity: () => Promise<PeerSlotCapacitySnapshot> | PeerSlotCapacitySnapshot;
  registerWaiter?: (payload: {
    token: string;
    sessionId?: string | null;
    pending: PendingPeerWaitMetadata[];
  }) => Promise<unknown> | unknown;
  cancelWaiter?: (token: string) => Promise<unknown> | unknown;
  onSlotAvailable: (event: PeerSlotAvailableEvent) => void;
  onWaitlistChanged?: (waiting: boolean) => void;
  debounceMs?: number;
  pollIntervalMs?: number;
  entryTtlMs?: number;
  now?: () => number;
  maxPendingNames?: number;
  logger?: {
    debug: (msg: string, data?: unknown) => void;
    info: (msg: string, data?: unknown) => void;
    warn: (msg: string, data?: unknown) => void;
  };
}

export interface PeerSlotWaitlist {
  tagWaiting: (request?: string | PendingPeerWaitRequest | null) => boolean;
  markSpawnSucceeded: (spawnedName?: string | null, project?: string | null) => PendingPeerWaitEntry | null;
  notifySlotReleased: (reason?: string) => void;
  scheduleCheck: (reason: string) => void;
  checkNow: (reason: string) => Promise<boolean>;
  clear: () => void;
  dispose: () => void;
  isWaiting: () => boolean;
  getToken: () => string;
  getPendingNames: () => string[];
  getPendingRequests: () => PendingPeerWaitMetadata[];
  hasActiveHandles: () => boolean;
}

function normalizePendingRequest(
  request: string | PendingPeerWaitRequest | null | undefined,
  nowMs: number,
): { key: string; entry: PendingPeerWaitEntry } {
  const rawObj: PendingPeerWaitRequest =
    typeof request === "string" ? { name: request } : (request ?? {});
  const name = sanitizePeerText((rawObj.name ?? "").trim() || "peer", 48) || "peer";
  const project = sanitizePeerText((rawObj.project ?? "").trim(), 64);
  const cwd = sanitizePeerText((rawObj.cwd ?? "").trim(), 200);
  const model = sanitizePeerText((rawObj.model ?? "").trim(), 80);
  const machine = sanitizePeerText((rawObj.machine ?? "").trim(), 64);
  const key = `${project}::${name}`;
  return {
    key,
    entry: {
      name,
      ...(project ? { project } : {}),
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(machine ? { machine } : {}),
      requestedAt: nowMs,
    },
  };
}

function toPublicPendingMetadata(entry: PendingPeerWaitEntry): PendingPeerWaitMetadata {
  return {
    name: entry.name,
    ...(entry.project ? { project: entry.project } : {}),
    ...(entry.cwd ? { cwd: entry.cwd } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.machine ? { machine: entry.machine } : {}),
  };
}

/**
 * Per-session peer-slot waitlist backed by `pi-ws-server` (#1832, #1934).
 *
 * Activated ONLY when `coms_peer_spawn` hits `coms_max_concurrent_peers`:
 * - deduplicates repeated failed spawn requests from the same session (bounded cap + TTL expiry),
 * - preserves sanitized `name`, `project`, `cwd`, and `model` metadata for each blocked spawn,
 * - registers/cancels waitlist entries on `pi-ws-server` (zero local disk files or `fs.watch`),
 * - wakes immediately on `coms.slot.released` / `coms.peer.left` hub events + an `unref()`'d
 *   fallback poll timer so peer exits/kills in any Pi session trigger a single automatic
 *   follow-up notification, and
 * - stops all timers and cancels the hub waiter when empty, expired, cleared, or disposed.
 */
export function createPeerSlotWaitlist(options: PeerSlotWaitlistOptions): PeerSlotWaitlist {
  const debounceMs = Math.max(0, options.debounceMs ?? SLOT_WAITLIST_DEBOUNCE_MS);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? SLOT_WAITLIST_POLL_MS);
  const entryTtlMs = Math.max(1, options.entryTtlMs ?? SLOT_WAITLIST_TTL_MS);
  const nowFn = options.now ?? (() => Date.now());
  const maxPendingNames = Math.max(1, options.maxPendingNames ?? MAX_WAITLIST_PENDING_NAMES);
  const logger = options.logger ?? log;

  const waiterToken = randomUUID();
  const pendingEntries = new Map<string, PendingPeerWaitEntry>();
  let waiting = false;
  let disposed = false;
  let checking = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let waiterSessionId: string | null = null;
  let registeredOnHub = false;
  let hubSyncGen = 0;
  let hubSyncChain: Promise<void> = Promise.resolve();

  const enqueueHubSync = (fn: () => Promise<void>): void => {
    hubSyncChain = hubSyncChain.then(fn, fn);
  };

  const syncWaiterToHub = (): void => {
    if (!options.registerWaiter) return;
    const sessionId = waiterSessionId ?? sanitizePeerText((options.getSessionId?.() ?? "").trim(), 128);
    if (sessionId) waiterSessionId = sessionId;
    registeredOnHub = true;
    const gen = ++hubSyncGen;
    const payload = {
      token: waiterToken,
      ...(waiterSessionId ? { sessionId: waiterSessionId } : {}),
      pending: [...pendingEntries.values()].map(toPublicPendingMetadata),
    };
    enqueueHubSync(async () => {
      // Skip stale register if a newer register or cancel already superseded it.
      if (gen !== hubSyncGen || disposed || !waiting) return;
      try {
        await options.registerWaiter?.(payload);
      } catch (err: unknown) {
        logger.warn("coms_peer_slot_waiter_register_failed", {
          token: waiterToken,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  const cancelWaiterOnHub = (): void => {
    waiterSessionId = null;
    hubSyncGen++;
    if (!registeredOnHub || !options.cancelWaiter) {
      registeredOnHub = false;
      return;
    }
    registeredOnHub = false;
    enqueueHubSync(async () => {
      try {
        await options.cancelWaiter?.(waiterToken);
      } catch (err: unknown) {
        logger.warn("coms_peer_slot_waiter_cancel_failed", {
          token: waiterToken,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  const stopHandles = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const clearInternal = (emitChange: boolean): void => {
    const wasWaiting = waiting;
    waiting = false;
    pendingEntries.clear();
    stopHandles();
    cancelWaiterOnHub();
    if (emitChange && wasWaiting) {
      try {
        options.onWaitlistChanged?.(false);
      } catch (err: unknown) {
        logger.warn("coms_peer_slot_waitlist_change_callback_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const pruneExpiredEntries = (): boolean => {
    if (pendingEntries.size === 0) return false;
    const cutoff = nowFn() - entryTtlMs;
    let removed = 0;
    for (const [key, entry] of pendingEntries) {
      if (entry.requestedAt <= cutoff) {
        pendingEntries.delete(key);
        removed++;
      }
    }
    if (removed > 0 && pendingEntries.size === 0) {
      logger.info("coms_peer_slot_waitlist_expired", { removed, entryTtlMs });
      clearInternal(true);
      return true;
    }
    if (removed > 0 && waiting) {
      syncWaiterToHub();
    }
    return false;
  };

  const scheduleCheck = (reason: string): void => {
    if (disposed || !waiting) return;
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void checkNow(reason);
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const startHandles = (): void => {
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void checkNow("poll");
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  };

  const checkNow = async (reason: string): Promise<boolean> => {
    if (disposed || !waiting || checking) return false;
    if (pruneExpiredEntries()) return false;
    checking = true;
    let cap: PeerSlotCapacitySnapshot;
    try {
      cap = await options.checkCapacity();
    } catch (err: unknown) {
      checking = false;
      logger.warn("coms_peer_slot_waitlist_check_failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    if (disposed || !waiting) {
      checking = false;
      return false;
    }

    let readyKeys: string[];
    let readyEntries: PendingPeerWaitEntry[];
    let notifyActiveCount = cap.activeCount;
    let notifyMaxPeers = cap.maxPeers;

    if (cap.checkTarget && pendingEntries.size > 0) {
      readyKeys = [];
      readyEntries = [];
      for (const [k, entry] of pendingEntries) {
        const targetRes = cap.checkTarget(entry.machine);
        if (targetRes.available) {
          readyKeys.push(k);
          readyEntries.push(entry);
        }
      }
      if (readyEntries.length === 0) {
        checking = false;
        return false;
      }
      const uniqueTargets = new Set(readyEntries.map((e) => e.machine ?? ""));
      if (uniqueTargets.size === 1) {
        const soleTarget = [...uniqueTargets][0] || undefined;
        const targetRes = cap.checkTarget(soleTarget);
        notifyActiveCount = targetRes.activeCount;
        notifyMaxPeers = targetRes.maxPeers;
      }
    } else {
      if (!cap.available) {
        checking = false;
        return false;
      }
      readyKeys = [...pendingEntries.keys()];
      readyEntries = [...pendingEntries.values()];
    }

    const pendingRequests = readyEntries.map(toPublicPendingMetadata);
    const names = pendingRequests.map((p) => p.name);
    const message = formatPeerSlotAvailableMessage({
      activeCount: notifyActiveCount,
      maxPeers: notifyMaxPeers,
      pendingRequests,
    });

    // Clear ONLY ready entries BEFORE notifying so notifications fire strictly once
    // and still-blocked pinned waiters remain registered on the waitlist (#1970).
    for (const k of readyKeys) {
      pendingEntries.delete(k);
    }
    if (pendingEntries.size === 0) {
      clearInternal(true);
    } else {
      syncWaiterToHub();
    }
    checking = false;

    logger.info("coms_peer_slot_available_notified", {
      reason,
      activeCount: notifyActiveCount,
      maxPeers: notifyMaxPeers,
      pendingNames: names,
      remainingWaiters: pendingEntries.size,
    });
    try {
      options.onSlotAvailable({
        activeCount: notifyActiveCount,
        maxPeers: notifyMaxPeers,
        pendingNames: names,
        pendingRequests,
        message,
      });
    } catch (err: unknown) {
      logger.warn("coms_peer_slot_notify_callback_failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  };

  const tagWaiting = (request?: string | PendingPeerWaitRequest | null): boolean => {
    if (disposed) return false;
    const { key, entry } = normalizePendingRequest(request, nowFn());
    const explicitSessionId =
      typeof request === "object" && request !== null && typeof request.sessionId === "string"
        ? sanitizePeerText(request.sessionId.trim(), 128)
        : "";
    if (explicitSessionId) {
      waiterSessionId = explicitSessionId;
    }
    if (pendingEntries.has(key)) {
      pendingEntries.delete(key);
    } else if (pendingEntries.size >= maxPendingNames) {
      const oldestKey = pendingEntries.keys().next().value;
      if (oldestKey !== undefined) {
        pendingEntries.delete(oldestKey);
      }
    }
    pendingEntries.set(key, entry);
    const wasWaiting = waiting;
    waiting = true;
    syncWaiterToHub();
    startHandles();
    if (!wasWaiting) {
      logger.info("coms_peer_slot_waitlist_tagged", {
        requestedName: entry.name,
        project: entry.project ?? null,
        model: entry.model ?? null,
        sessionId: waiterSessionId ?? null,
        pendingCount: pendingEntries.size,
      });
      try {
        options.onWaitlistChanged?.(true);
      } catch (err: unknown) {
        logger.warn("coms_peer_slot_waitlist_change_callback_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Guard against a slot freeing between cap rejection and waitlist registration.
      scheduleCheck("initial");
    } else {
      logger.debug("coms_peer_slot_waitlist_updated", {
        requestedName: entry.name,
        project: entry.project ?? null,
        model: entry.model ?? null,
        sessionId: waiterSessionId ?? null,
        pendingCount: pendingEntries.size,
      });
    }
    return true;
  };

  const markSpawnSucceeded = (spawnedName?: string | null, project?: string | null): PendingPeerWaitEntry | null => {
    if (!waiting) return null;
    const safeName = sanitizePeerText((spawnedName ?? "").trim() || "peer", 48) || "peer";
    const safeProject = sanitizePeerText((project ?? "").trim(), 64);
    const exactKey = `${safeProject}::${safeName}`;
    let matchedKey: string | null = pendingEntries.has(exactKey) ? exactKey : null;
    if (!matchedKey) {
      for (const [key, entry] of pendingEntries) {
        if (entry.name === safeName && (!safeProject || !entry.project || entry.project === safeProject)) {
          matchedKey = key;
          break;
        }
      }
    }
    if (!matchedKey) return null;
    const removed = pendingEntries.get(matchedKey) ?? null;
    pendingEntries.delete(matchedKey);
    if (pendingEntries.size === 0) {
      logger.debug("coms_peer_slot_waitlist_cleared_on_spawn", { spawnedName: safeName, project: safeProject || null });
      clearInternal(true);
    } else {
      syncWaiterToHub();
    }
    return removed;
  };

  const notifySlotReleased = (reason = "hub_slot_released"): void => {
    if (disposed || !waiting) return;
    scheduleCheck(reason);
  };

  const clear = (): void => {
    clearInternal(true);
  };

  const dispose = (): void => {
    disposed = true;
    clearInternal(false);
  };

  return {
    tagWaiting,
    markSpawnSucceeded,
    notifySlotReleased,
    scheduleCheck,
    checkNow,
    clear,
    dispose,
    isWaiting: () => waiting,
    getToken: () => waiterToken,
    getPendingNames: () => [...pendingEntries.values()].map((e) => e.name),
    getPendingRequests: () => [...pendingEntries.values()].map(toPublicPendingMetadata),
    hasActiveHandles: () => Boolean(debounceTimer || pollTimer),
  };
}

// ── Remote Machine Peer Spawning & Lifecycle (#1895) ────────────────

const remotePeerLog = createLogger("coms-remote-peers");

/** In-flight remote peer spawns per machine alias to prevent concurrent bursts from exceeding `maxPeers`. */
const inFlightRemoteSpawns = new Map<string, number>();


const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PODMAN_CONTAINER_AGENT_DIR = "/home/peer/.pi/agent";

/**
 * Format raw unquoted `KEY=VALUE` lines for `podman run --env-file` (and POSIX line-by-line env loading).
 * Rejects control newlines/NUL bytes in values and invalid env variable names so quotes are never added
 * literally into container environments and line injection is impossible.
 */
export function formatPodmanEnvFile(entries: ReadonlyArray<readonly [string, string]>): string {
  const lines: string[] = [];
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid remote peer env key: "${key}"`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Remote peer env value for "${key}" must not contain newlines or NUL bytes`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

function buildPosixLoadEnvFileLines(absEnvFile: string): string[] {
  return [
    `while IFS= read -r _pi_line || [ -n "$_pi_line" ]; do`,
    `  case "$_pi_line" in ""|\\#*) continue;; esac`,
    `  _pi_k="\${_pi_line%%=*}"`,
    `  _pi_v="\${_pi_line#*=}"`,
    `  export "$_pi_k=$_pi_v"`,
    `done < ${shellQuotePosix(absEnvFile)}`,
  ];
}

export interface RemoteMachinePeerLimitResult {
  allowed: boolean;
  activeCount: number;
  maxPeers: number;
  message: string;
}

export {
  buildOrderedSpawnCandidates,
  computePeerPoolCapacity,
  formatPoolCapacityBreakdown,
  hasEligiblePoolCapacity,
  normalizePeerPlacementPreference,
  type PeerPlacementPreference,
  type PeerPoolCapacityBreakdown,
  type PeerPoolMachineCapacity,
  type PeerSpawnCandidate,
  type PoolCapacitySide,
} from "../shared/remote-machines.js";

/** Enforce `machine.maxPeers` before spawning a new remote peer onto `machine.alias`. */
export function checkRemoteMachinePeerLimit(args: {
  machine: Pick<RemoteMachineRecord, "alias" | "maxPeers">;
  activePeersOnMachine: readonly { name: string; project: string }[];
  inFlightCount?: number;
  targetName?: string | null;
  targetProject?: string | null;
}): RemoteMachinePeerLimitResult {
  const maxPeers = Math.max(1, Math.floor(args.machine.maxPeers));
  const seen = new Set<string>();
  for (const p of args.activePeersOnMachine) {
    if (!p?.name) continue;
    seen.add(`${p.project || "default"}::${p.name}`);
  }
  const targetKey = args.targetName ? `${(args.targetProject || "default").trim()}::${args.targetName.trim()}` : null;
  const inFlight = Math.max(0, Math.floor(args.inFlightCount ?? 0));
  const activeCount = seen.size + inFlight;
  if (targetKey && seen.has(targetKey)) {
    return { allowed: true, activeCount, maxPeers, message: "" };
  }
  if (activeCount >= maxPeers) {
    return {
      allowed: false,
      activeCount,
      maxPeers,
      message: `Remote machine "${args.machine.alias}" is at its maxPeers limit (${activeCount}/${maxPeers}). Stop a remote peer on "${args.machine.alias}" with coms_peer_kill or raise maxPeers.`,
    };
  }
  return { allowed: true, activeCount, maxPeers, message: "" };
}

export interface GitHttpsCloneSpec {
  httpsUrl: string;
  branch: string | null;
  headSha: string | null;
}

/**
 * Normalize a git remote URL to HTTPS (matching the local Podman HTTPS workflow).
 * Supports `https://...`, `git@host:org/repo(.git)`, and `ssh://git@host/org/repo(.git)`.
 */
export function normalizeGitUrlToHttps(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.username || u.password) return null;
      return trimmed;
    } catch {
      return null;
    }
  }
  // SCP-style SSH URL: git@github.com:org/repo.git
  const scpMatch = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/].+)$/.exec(trimmed);
  if (scpMatch) {
    return `https://${scpMatch[1]}/${scpMatch[2]}`;
  }
  // Explicit ssh:// URL: ssh://git@github.com/org/repo.git
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (!u.hostname || !u.pathname || u.pathname === "/") return null;
      return `https://${u.hostname}${u.pathname}`;
    } catch {
      return null;
    }
  }
  return null;
}

/** Resolve the HTTPS clone URL, branch, and HEAD commit of a local Git workspace. */
export function resolveGitHttpsCloneSpec(
  sourceCwd: string,
  execSyncFn: typeof execFileSync = execFileSync,
): { ok: true; spec: GitHttpsCloneSpec } | { ok: false; error: string } {
  const runGit = (gitArgs: string[]): string | null => {
    try {
      const out = execSyncFn("git", ["-C", sourceCwd, ...gitArgs], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return String(out ?? "").trim() || null;
    } catch {
      return null;
    }
  };
  const remoteUrl = runGit(["remote", "get-url", "origin"]);
  if (!remoteUrl) {
    return {
      ok: false,
      error: `Remote peer spawn requires a Git repository with an "origin" remote (none found in ${sourceCwd}).`,
    };
  }
  const httpsUrl = normalizeGitUrlToHttps(remoteUrl);
  if (!httpsUrl) {
    return {
      ok: false,
      error: `Remote peer spawn requires an HTTPS or SSH Git origin URL (got "${remoteUrl}").`,
    };
  }
  const rawBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  const headSha = runGit(["rev-parse", "HEAD"]);
  return { ok: true, spec: { httpsUrl, branch, headSha } };
}

/**
 * Return `{ ok: true, host }` iff `httpsUrl` is an HTTPS URL targeting `github.com`
 * or a valid configured `GH_HOST` (so `GITHUB_TOKEN` / `GIT_ASKPASS` are never leaked to non-GitHub hosts).
 */
export function isGitHubHttpsUrl(
  httpsUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; host: string | null } {
  let parsed: URL;
  try {
    parsed = new URL(httpsUrl);
  } catch {
    return { ok: false, host: null };
  }
  if (parsed.protocol !== "https:") return { ok: false, host: null };
  const host = parsed.hostname.trim().toLowerCase();
  if (!host) return { ok: false, host: null };
  if (host === "github.com") return { ok: true, host };
  const ghHost = (env.GH_HOST ?? "").trim().toLowerCase();
  if (ghHost && /^[a-z0-9.-]+$/.test(ghHost) && host === ghHost) {
    return { ok: true, host };
  }
  return { ok: false, host: null };
}

function resolveGithubTokenFromHost(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.GITHUB_TOKEN || env.GH_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** Mint a revocable remote-machine-scoped peer token on the local `pi-ws-server` (`POST /api/tokens`). */
export function mintHubRemotePeerToken(
  httpBaseUrl: string,
  opts: { machine: string; label: string; timeoutMs?: number },
): Promise<{ tokenId: string; token: string } | null> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL("/api/tokens", httpBaseUrl);
    } catch {
      resolve(null);
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      resolve(null);
      return;
    }
    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    const body = JSON.stringify({
      role: "peer",
      machine: opts.machine,
      remote: true,
      label: opts.label,
    });
    let settled = false;
    const finish = (val: { tokenId: string; token: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: parsed.pathname,
        method: "POST",
        timeout: opts.timeoutMs ?? 3_000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        },
        agent: false,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 16_384) raw += chunk;
        });
        res.on("end", () => {
          try {
            const json = JSON.parse(raw);
            if (res.statusCode === 201 && typeof json?.tokenId === "string" && typeof json?.token === "string") {
              finish({ tokenId: json.tokenId, token: json.token });
              return;
            }
          } catch {
            /* malformed */
          }
          finish(null);
        });
      },
    );
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.write(body);
    req.end();
  });
}

/** Revoke a previously minted remote peer token on `pi-ws-server` (`DELETE /api/tokens/:tokenId`). */
export function revokeHubRemotePeerToken(
  httpBaseUrl: string,
  tokenId: string,
  timeoutMs = 3_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (!tokenId) {
      resolve(false);
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(`/api/tokens/${encodeURIComponent(tokenId)}`, httpBaseUrl);
    } catch {
      resolve(false);
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      resolve(false);
      return;
    }
    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: parsed.pathname,
        method: "DELETE",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => finish(res.statusCode === 200 || res.statusCode === 404));
      },
    );
    req.on("error", () => finish(false));
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.end();
  });
}

export function sanitizeBundledPiConfigSettings(rawText: string): string {
  try {
    const parsed = JSON.parse(stripJsonComments(rawText));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const clean = { ...(parsed as Record<string, unknown>) };
      // Never sync host-only pool secrets/hashes or remote tokens into a remote peer's settings file.
      delete clean.remote_machines;
      delete clean.remote_machines_enabled;
      delete clean.pi_ws_hub_token;
      delete clean.pi_ws_remote_token;
      delete clean.pi_ws_remote_url;
      return `${JSON.stringify(clean, null, 2)}\n`;
    }
    remotePeerLog.warn("remote_config_bundle_settings_sanitize_failed", {
      reason: "non-object JSON",
    });
  } catch (err: unknown) {
    remotePeerLog.warn("remote_config_bundle_settings_sanitize_failed", {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
  return "{}\n";
}

export interface RemotePodmanLaunchScriptOptions {
  containerName: string;
  podmanImage: string;
  cpus: number;
  memory: string;
  pidsLimit: number;
  envFile: string;
  workspaceDir: string;
  agentDir: string;
  /** Optional synced `pi-orchestrator-config` dir on remote host mounted at `/opt/pi-config:ro`. */
  piConfigDir?: string | null;
  /** Optional synced `podman-peer-entrypoint.sh` path on remote host mounted at `/opt/entrypoint.sh:ro`. */
  entrypointPath?: string | null;
  /** Optional staged `gitconfig.seed` path on remote host mounted at `/opt/gitconfig.seed:ro`. */
  gitconfigSeedPath?: string | null;
  /** Optional staged host global gitignore path on remote host mounted at `/opt/gitignore.global:ro`. */
  globalGitignorePath?: string | null;
  /** Optional staged host Qodo auth dir on remote host mounted at `/opt/host-qodo:ro`. */
  hostQodoDir?: string | null;
  /** Optional synced global settings file on remote host mounted at `/home/peer/.pi/pi-config-settings.json:ro`. */
  piConfigSettingsPath?: string | null;
  /** Optional validated remote peer base dir (`<remoteHome>/.pi/remote-peers/<safeSlug>`) removed on exit/signal. */
  peerBaseDir?: string | null;
  /** Optional launch instance ID written to `<peerBaseDir>/.peer-owner` and checked before teardown removal. */
  instanceId?: string | null;
  /** @deprecated Unused — `/opt/entrypoint.sh` reads `PI_PEER_*` from `--env-file`. Kept optional for caller compatibility. */
  piArgs?: readonly string[];
  probeUrl: string;
  hubLeaseMs: number;
  /** Extra flags appended to `podman run` (e.g. `--add-host=host.containers.internal:host-gateway` for Rex forward). */
  extraPodmanFlags?: readonly string[];
  /** When true (Rex persistent block), delete envFile immediately after `podman run -d`, follow logs, and exit with container exit code (no `nohup`). */
  foregroundForRex?: boolean;
}

/**
 * Build a validated, collision-resistant remote peer slug safe for use as a single
 * directory segment under `$HOME/.pi/remote-peers/`.
 * - Rejects empty strings, `.`, `..`, path separators (`/`, `\`), and control characters.
 * - Preserves lossless `<cname>@<project>` when both components contain only `[A-Za-z0-9._-]`
 *   (including interior consecutive dots such as `agent..blue`, which cannot traverse paths).
 * - Appends a deterministic `@@<sha256-12>` suffix whenever lossy sanitization is needed
 *   (e.g. `a?b` vs `a_b`, spaces, or `@`) so distinct identities never share a directory.
 */
export function buildSafeRemotePeerSlug(cname: string, project: string): string | null {
  const cleanName = typeof cname === "string" ? cname.trim() : "";
  const cleanProject = typeof project === "string" ? project.trim() : "";
  if (
    !cleanName ||
    !cleanProject ||
    cleanName === "." ||
    cleanName === ".." ||
    cleanProject === "." ||
    cleanProject === ".." ||
    /[\/\\\x00-\x1f]/.test(cleanName) ||
    /[\/\\\x00-\x1f]/.test(cleanProject)
  ) {
    return null;
  }
  const isLossless = /^[A-Za-z0-9._-]+$/.test(cleanName) && /^[A-Za-z0-9._-]+$/.test(cleanProject);
  if (isLossless) {
    return `${cleanName}@${cleanProject}`;
  }
  const sanitized = `${cleanName}@${cleanProject}`.replace(/[^A-Za-z0-9._@-]/g, "_");
  const digest = createHash("sha256").update(`${cleanName}\0${cleanProject}`).digest("hex").slice(0, 12);
  return `${sanitized}@@${digest}`;
}

/**
 * Validate that an absolute remote peer directory resolves strictly as a direct child
 * of `<remoteHome>/.pi/remote-peers/<safeSlug>` with no path traversal or extra segments.
 */
export function validateRemotePeerBaseDir(dir: string | null | undefined): string | null {
  if (typeof dir !== "string") return null;
  const trimmed = dir.trim();
  if (!trimmed || !trimmed.startsWith("/") || /[\0\r\n]/.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed);
  if (normalized !== trimmed || normalized.endsWith("/")) return null;
  const parent = path.posix.dirname(normalized);
  const slug = path.posix.basename(normalized);
  if (parent === "/.pi/remote-peers" || !parent.endsWith("/.pi/remote-peers")) return null;
  if (!slug || slug === "." || slug === ".." || !/^[A-Za-z0-9._@-]+$/.test(slug)) {
    return null;
  }
  return normalized;
}

/**
 * Build a POSIX `/bin/sh` snippet that removes a remote directory cleanly even when
 * rootless Podman wrote subuid-owned files inside it (`rm -rf` with `podman unshare` fallback).
 */
function buildRemoteDirRemoveSnippet(quotedPath: string): string {
  return `rm -rf -- ${quotedPath} 2>/dev/null || podman unshare rm -rf -- ${quotedPath} >/dev/null 2>&1 || true`;
}

/**
 * Build the POSIX `/bin/sh` launch script for a remote Podman COMS peer.
 * Shares the exact local Podman peer contract (`scripts/podman-peer-image.mjs:buildPodmanRunArgs`
 * + `scripts/podman-peer-entrypoint.sh`):
 * - Invokes `/opt/entrypoint.sh` directly (which sets up gitconfig, global gitignore, Qodo auth,
 *   `gh auth setup-git`, `RTK_TELEMETRY_DISABLED=1`, `TMPDIR` normalization, and spawns
 *   `pi --mode rpc --coms` with a Node-owned stdin pipe keeping detached `podman run -d` alive).
 * - Mounts `/opt/pi-config:ro`, `/opt/entrypoint.sh:ro`, `/opt/gitconfig.seed:ro`,
 *   `/opt/gitignore.global:ro`, `/opt/host-qodo:ro`, `/workspace:rw`, `/home/peer/.pi/agent:rw`,
 *   `/home/peer/.pi/pi-config-settings.json:ro`.
 * - Non-root SSH users (rootless Podman): maps host UID/GID to container `peer` (1000:1000) via
 *   `--userns=keep-id:uid=1000,gid=1000` so UID 1000 can read mode-700 `agent-dir` and mode-600 files.
 * - Root SSH users (rootful Podman, where `keep-id` is unsupported): `chown -hR 1000:1000` the
 *   per-peer bind mounts before launch so container UID 1000 owns them.
 * - Enforcing SELinux hosts: disables container label confinement (`--security-opt label=disable`)
 *   without relabeling host paths (`:Z`/`:z`).
 */
export function buildRemotePodmanLaunchScript(opts: RemotePodmanLaunchScriptOptions): string {
  const leaseEnabled = Number.isFinite(opts.hubLeaseMs) && opts.hubLeaseMs > 0;
  const safeLeaseMs = leaseEnabled ? Math.max(1_000, Math.floor(opts.hubLeaseMs)) : 0;
  const podmanWatchdogBody = leaseEnabled
    ? [
        "probe_hub() {",
        '  if command -v curl >/dev/null 2>&1; then curl -fsS --max-time 4 "$1" >/dev/null 2>&1;',
        '  elif command -v wget >/dev/null 2>&1; then wget -qO- -T 4 "$1" >/dev/null 2>&1;',
        '  elif command -v python3 >/dev/null 2>&1; then python3 -c "import sys,urllib.request;urllib.request.urlopen(sys.argv[1],timeout=4).read()" "$1" >/dev/null 2>&1;',
        '  elif command -v node >/dev/null 2>&1; then node -e "fetch(process.argv[1],{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$1" >/dev/null 2>&1;',
        "  else return 127; fi",
        "}",
        "fail_since=0; backoff=2",
        'while podman inspect -f "{{.State.Running}}" -- "$1" 2>/dev/null | grep -q true; do',
        '  if [ -n "${4:-}" ] && [ -f "$4/.coms-peer-busy" ]; then',
        "    fail_since=0; backoff=2; sleep 15",
        '  elif probe_hub "$2"; then',
        "    fail_since=0; backoff=2; sleep 15",
        "  else",
        "    now=$(date +%s)",
        '    [ "$fail_since" -eq 0 ] && fail_since=$now',
        '    if [ $((now - fail_since)) -ge "$3" ]; then',
        '      if [ -n "${4:-}" ] && [ -f "$4/.coms-peer-busy" ]; then',
        "        fail_since=0; backoff=2; sleep 15; continue",
        "      fi",
        '      podman rm -f -- "$1" >/dev/null 2>&1 || true',
        "      exit 0",
        "    fi",
        '    sleep "$backoff"',
        "    backoff=$((backoff * 2))",
        '    [ "$backoff" -gt 30 ] && backoff=30',
        "  fi",
        "done",
      ].join("\n")
    : "";

  const quotedContainer = shellQuotePosix(opts.containerName);
  const quotedImage = shellQuotePosix(opts.podmanImage);
  const quotedAgentDir = shellQuotePosix(opts.agentDir);
  const quotedWorkspaceDir = shellQuotePosix(opts.workspaceDir);

  // Reuse the single shared `buildPodmanRunArgs()` builder verbatim (exact same flags, mounts,
  // and `/opt/entrypoint.sh` as local Podman peers) — splicing only the remote host's dynamic
  // `id -u` userns / SELinux flags right after `podman run -d`.
  const sharedRunArgs = buildPodmanRunArgs({
    containerName: opts.containerName,
    imageTag: opts.podmanImage,
    cpus: opts.cpus,
    memory: opts.memory,
    pidsLimit: opts.pidsLimit,
    piConfigDir: opts.piConfigDir ?? null,
    entrypointPath: opts.entrypointPath ?? null,
    gitconfigSeedPath: opts.gitconfigSeedPath ?? null,
    hostGlobalGitignorePath: opts.globalGitignorePath ?? null,
    hostQodoDir: opts.hostQodoDir ?? null,
    hostGlobalPiMounts: opts.piConfigSettingsPath
      ? [{ hostPath: opts.piConfigSettingsPath, containerPath: "/home/peer/.pi/pi-config-settings.json" }]
      : [],
    workspacePath: opts.workspaceDir,
    containerWorkspacePath: "/workspace",
    agentDir: opts.agentDir,
    envFile: opts.envFile,
    extraPodmanFlags: opts.extraPodmanFlags,
    deferUsernsAndSelinux: true,
  });

  const rootChownTargets = [quotedAgentDir, quotedWorkspaceDir];
  if (opts.gitconfigSeedPath) rootChownTargets.push(shellQuotePosix(opts.gitconfigSeedPath));
  if (opts.globalGitignorePath) rootChownTargets.push(shellQuotePosix(opts.globalGitignorePath));
  if (opts.hostQodoDir) rootChownTargets.push(shellQuotePosix(opts.hostQodoDir));

  const validatedPeerBaseDir =
    opts.peerBaseDir !== undefined
      ? validateRemotePeerBaseDir(opts.peerBaseDir)
      : path.posix.dirname(opts.workspaceDir) === path.posix.dirname(opts.agentDir)
        ? validateRemotePeerBaseDir(path.posix.dirname(opts.workspaceDir))
        : null;
  const cleanInstanceId =
    typeof opts.instanceId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(opts.instanceId.trim())
      ? opts.instanceId.trim()
      : null;
  const ownerMarkerPath = validatedPeerBaseDir && cleanInstanceId ? `${validatedPeerBaseDir}/.peer-owner` : null;

  const cleanupSteps: string[] = [];
  if (opts.hostQodoDir && (!validatedPeerBaseDir || !opts.hostQodoDir.startsWith(`${validatedPeerBaseDir}/`))) {
    cleanupSteps.push(buildRemoteDirRemoveSnippet(shellQuotePosix(opts.hostQodoDir)));
  }
  if (validatedPeerBaseDir) {
    cleanupSteps.push(buildRemoteDirRemoveSnippet(shellQuotePosix(validatedPeerBaseDir)));
  }
  const hasCleanupSteps = cleanupSteps.length > 0;
  const ownerGuard =
    ownerMarkerPath && cleanInstanceId
      ? `if [ "$(cat ${shellQuotePosix(ownerMarkerPath)} 2>/dev/null || true)" != ${shellQuotePosix(cleanInstanceId)} ]; then return 0; fi; `
      : "";
  const cleanupDirFnLine = hasCleanupSteps
    ? `cleanup_remote_peer_dir() { if podman inspect -f "{{.Id}}" -- ${quotedContainer} >/dev/null 2>&1; then return 0; fi; ${ownerGuard}${cleanupSteps.join("; ")}; }`
    : `cleanup_remote_peer_dir() { :; }`;
  const cleanupEnvFileFnLine = `cleanup_env_file() { ${ownerGuard}rm -f -- "$ENV_FILE"; }`;

  const removeOwnContainerSnippet =
    ownerMarkerPath && cleanInstanceId
      ? `if [ "$(cat ${shellQuotePosix(ownerMarkerPath)} 2>/dev/null || true)" = ${shellQuotePosix(cleanInstanceId)} ]; then podman rm -f -- ${quotedContainer} >/dev/null 2>&1 || true; elif [ -n "$CID" ]; then podman rm -f -- "$CID" >/dev/null 2>&1 || true; fi`
      : `podman rm -f -- ${quotedContainer} >/dev/null 2>&1 || true`;
  const watchKillPrefix = leaseEnabled ? `[ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null || true; ` : "";
  const cleanupRexFnLine = `cleanup_rex_podman() { SHUTTING_DOWN=1; ${watchKillPrefix}[ -n "$LOG_PID" ] && kill "$LOG_PID" 2>/dev/null || true; cleanup_env_file; ${removeOwnContainerSnippet}; CID=""; cleanup_remote_peer_dir; }`;

  const reloadOwnerCheckLines =
    ownerMarkerPath && cleanInstanceId
      ? [
          `  if [ "$(cat ${shellQuotePosix(ownerMarkerPath)} 2>/dev/null || true)" != ${shellQuotePosix(cleanInstanceId)} ]; then`,
          `    break`,
          `  fi`,
        ]
      : [];

  return [
    "set -eu",
    `ENV_FILE=${shellQuotePosix(opts.envFile)}`,
    `trap 'rm -f -- "$ENV_FILE"' EXIT`,
    cleanupDirFnLine,
    cleanupEnvFileFnLine,
    ...(ownerMarkerPath && cleanInstanceId && validatedPeerBaseDir
      ? [
          `mkdir -p -- ${shellQuotePosix(validatedPeerBaseDir)}`,
          `printf '%s\\n' ${shellQuotePosix(cleanInstanceId)} > ${shellQuotePosix(ownerMarkerPath)}`,
          `chmod 600 ${shellQuotePosix(ownerMarkerPath)} 2>/dev/null || true`,
        ]
      : []),
    `trap 'cleanup_env_file' EXIT`,
    `if ! podman image exists ${quotedImage} >/dev/null 2>&1; then`,
    `  printf 'Podman image %s not found on remote host. Build with: podman build -t %s -f Containerfile.peer --build-arg PI_VERSION=%s .\\n' ${quotedImage} ${quotedImage} ${shellQuotePosix(MIN_PI_VERSION)} >&2`,
    `  cleanup_remote_peer_dir`,
    `  exit 1`,
    `fi`,
    `podman rm -f -- ${quotedContainer} >/dev/null 2>&1 || true`,
    `set --`,
    `if [ "$(id -u)" -ne 0 ]; then`,
    `  set -- "$@" --userns=keep-id:uid=1000,gid=1000`,
    `else`,
    `  chown -hR 1000:1000 -- ${rootChownTargets.join(" ")}`,
    `fi`,
    `if [ -r /sys/fs/selinux/enforce ] && [ "$(cat /sys/fs/selinux/enforce 2>/dev/null || true)" = "1" ]; then`,
    `  set -- "$@" --security-opt label=disable`,
    `fi`,
    `SHUTTING_DOWN=0`,
    `RELOAD_FLAG=0`,
    `LOG_PID=""`,
    `CID=""`,
    `RC=0`,
    ...(leaseEnabled
      ? [
          `WATCH_URL=${shellQuotePosix(opts.probeUrl)}`,
          `LEASE_SEC=$(( (${safeLeaseMs} + 999) / 1000 ))`,
          `WATCH_PID=""`,
        ]
      : []),
    cleanupRexFnLine,
    `trap 'cleanup_rex_podman; exit 130' INT TERM HUP`,
    // Keep $ENV_FILE across exit-75 reload cycles so the container restarts with --continue (PI_PEER_CONTINUE=1).
    `while true; do`,
    `if [ "$RELOAD_FLAG" -eq 1 ]; then`,
    `  set -- "$@" -e PI_PEER_CONTINUE=1 -e PI_PEER_RELOADED=1`,
    `  RELOAD_FLAG=2`,
    `fi`,
    `if ! CID=$(podman run -d "$@" ${sharedRunArgs.slice(2).map(shellQuotePosix).join(" ")}); then`,
    `  cleanup_env_file`,
    `  cleanup_remote_peer_dir`,
    `  exit 1`,
    `fi`,
    ...(leaseEnabled
      ? [
          `/bin/sh -c ${shellQuotePosix(podmanWatchdogBody)} _ ${quotedContainer} "$WATCH_URL" "$LEASE_SEC" ${quotedAgentDir} </dev/null >/dev/null 2>&1 &`,
          `WATCH_PID=$!`,
        ]
      : []),
    `podman logs -f "$CID" &`,
    `LOG_PID=$!`,
    `RC=$(podman wait "$CID" 2>/dev/null || echo 1)`,
    `case "$RC" in ''|*[!0-9]*) RC=0 ;; esac`,
    ...(leaseEnabled
      ? [
          `[ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null || true`,
          `[ -n "$WATCH_PID" ] && wait "$WATCH_PID" 2>/dev/null || true`,
          `WATCH_PID=""`,
        ]
      : []),
    `[ -n "$LOG_PID" ] && kill "$LOG_PID" 2>/dev/null || true`,
    `[ -n "$LOG_PID" ] && wait "$LOG_PID" 2>/dev/null || true`,
    `LOG_PID=""`,
    removeOwnContainerSnippet,
    `CID=""`,
    `if [ "$RC" -eq ${WS_HUB_PEER_RELOAD_EXIT_CODE} ] && [ "$SHUTTING_DOWN" -eq 0 ] && [ -f "$ENV_FILE" ]; then`,
    ...reloadOwnerCheckLines,
    `  [ "$RELOAD_FLAG" -eq 0 ] && RELOAD_FLAG=1 || true`,
    `  continue`,
    `fi`,
    `break`,
    `done`,
    `cleanup_env_file`,
    `cleanup_remote_peer_dir`,
    `exit "$RC"`,
  ].join("\n");
}

export interface RemoteGitCloneScriptOptions {
  envFile: string;
  workspaceDir: string;
  askpassPath: string;
  httpsUrl: string;
  branch?: string | null;
  /** Commit the workspace must start on. The script exits `REMOTE_COMMIT_MISSING_EXIT_CODE` when origin lacks it. */
  headSha?: string | null;
  githubHost?: string | null;
  githubToken?: string | null;
  chmodEnvFile?: boolean;
}

/** Exit code of the clone script when `origin` does not have the requested commit. */
export const REMOTE_COMMIT_MISSING_EXIT_CODE = 65;

/**
 * Build the POSIX `/bin/sh` clone/refresh script for remote Rex workspaces.
 * Handles unpushed local branches gracefully: if `--branch <branch>` / `fetch origin <branch>`
 * is not on `origin`, clones/fetches the remote's default `HEAD` and creates local `<branch>`.
 * With `headSha`, the workspace then moves to exactly that commit, on `<branch>` or detached.
 */
export function buildRemoteGitCloneScript(opts: RemoteGitCloneScriptOptions): string {
  const ws = shellQuotePosix(opts.workspaceDir);
  const url = shellQuotePosix(opts.httpsUrl);
  const branch = typeof opts.branch === "string" ? opts.branch.trim() : "";
  const quotedBranch = branch ? shellQuotePosix(branch) : "";

  const askpassBlock =
    opts.githubHost && opts.githubToken
      ? [
          `if [ -n "\${GITHUB_TOKEN:-}" ]; then`,
          `  umask 077`,
          `  printf '#!/bin/sh\\ncase "$1" in *${opts.githubHost}*) case "$1" in *Username*) echo x-access-token;; *) printf "%%s\\\\n" "$GITHUB_TOKEN";; esac;; *) exit 1;; esac\\n' > ${shellQuotePosix(opts.askpassPath)}`,
          `  chmod 700 ${shellQuotePosix(opts.askpassPath)}`,
          `  export GIT_ASKPASS=${shellQuotePosix(opts.askpassPath)}`,
          `fi`,
        ]
      : [];

  const existingRepoLines = branch
    ? [
        `  git -C ${ws} remote set-url origin ${url}`,
        `  if git -C ${ws} fetch --depth 1 origin ${quotedBranch} 2>/dev/null; then`,
        `    git -C ${ws} checkout -B ${quotedBranch} FETCH_HEAD`,
        `    git -C ${ws} reset --hard FETCH_HEAD`,
        `  else`,
        `    git -C ${ws} fetch --depth 1 origin HEAD`,
        `    git -C ${ws} checkout -B ${quotedBranch} FETCH_HEAD`,
        `    git -C ${ws} reset --hard FETCH_HEAD`,
        `  fi`,
      ]
    : [
        `  git -C ${ws} remote set-url origin ${url}`,
        `  git -C ${ws} fetch --depth 1 origin HEAD`,
        `  git -C ${ws} checkout --detach FETCH_HEAD`,
        `  git -C ${ws} reset --hard FETCH_HEAD`,
      ];

  const freshCloneLines = branch
    ? [
        `  rm -rf ${ws}`,
        `  if ! git clone --depth 1 --branch ${quotedBranch} ${url} ${ws} 2>/dev/null; then`,
        `    rm -rf ${ws}`,
        `    git clone --depth 1 ${url} ${ws}`,
        `    git -C ${ws} checkout -B ${quotedBranch}`,
        `  fi`,
      ]
    : [`  rm -rf ${ws}`, `  git clone --depth 1 ${url} ${ws}`];

  const sha = opts.headSha ? shellQuotePosix(opts.headSha) : "";
  const pinCommitLines = sha
    ? [
        `if [ "$(git -C ${ws} rev-parse HEAD)" != ${sha} ]; then`,
        `  FETCH_ERR=$(LC_ALL=C git -C ${ws} fetch --depth 1 origin ${sha} 2>&1) || {`,
        `    printf '%s\\n' "$FETCH_ERR" >&2`,
        // Only this answer means that origin lacks the commit. A timeout or a refused login does not.
        `    case "$FETCH_ERR" in *"not our ref"*) exit ${REMOTE_COMMIT_MISSING_EXIT_CODE} ;; esac`,
        "    exit 1",
        "  }",
        "fi",
        `git -C ${ws} checkout -f ${branch ? `-B ${quotedBranch}` : "--detach"} ${sha}`,
      ]
    : [];

  return [
    "set -eu",
    ...(opts.chmodEnvFile ? [`chmod 600 ${shellQuotePosix(opts.envFile)}`] : []),
    ...buildPosixLoadEnvFileLines(opts.envFile),
    "export GIT_TERMINAL_PROMPT=0",
    ...askpassBlock,
    `cleanup() { rm -f ${shellQuotePosix(opts.askpassPath)}; }`,
    "trap cleanup EXIT",
    `if [ -d ${shellQuotePosix(`${opts.workspaceDir}/.git`)} ]; then`,
    ...existingRepoLines,
    "else",
    ...freshCloneLines,
    "fi",
    ...pinCommitLines,
  ].join("\n");
}

/** Active Rex `forward share` reverse tunnel handles keyed by `${project}::${cname}`. */
const activeRexForwards = new Map<string, RexForwardHandle>();

export interface SpawnRemotePeerArgs {
  cname: string;
  project: string;
  cwd: string;
  purpose?: string | null;
  provider?: string | null;
  model?: string | null;
  machineAlias: string;
  machines: readonly RemoteMachineRecord[];
  activeHubRows: readonly RegistryRow[];
  hubBind: string;
  hubPort: number;
  localHubHttpBaseUrl: string;
  agentDir: string;
  hubLeaseMs?: number;
  podmanImage?: string;
  podmanBaseImage?: string;
  podmanCpus?: number;
  podmanMemory?: string;
  podmanPidsLimit?: number;
  remoteMachinesEnabled?: boolean;
  /** When `true` (default), automatically builds missing content-hashed Podman image on remote via Rex. */
  autoSyncPodmanImage?: boolean;
  /** Optional local file/dir paths copied into remote workspace via `rex cp`. */
  workspaceExtras?: readonly string[];
  createdBy?: string | null;
  parentSessionId?: string | null;
  /** Cancels the spawn: nothing is launched, or what was launched is removed again. */
  signal?: AbortSignal;
  /** Injectable hooks for unit tests. */
  deps?: {
    probeRemoteMachine?: (m: RemoteMachineRecord, probeUrl: string) => Promise<RemoteMachineProbeResult>;
    resolveTargetImage?: () => Promise<TargetPeerImage>;
    syncRemotePodmanImage?: (
      m: RemoteMachineRecord,
      opts?: SyncRemotePodmanImageViaRexDeps,
    ) => Promise<SyncRemotePodmanImageResult>;
    mintToken?: typeof mintHubRemotePeerToken;
    revokeToken?: typeof revokeHubRemotePeerToken;
    resolveGitSpec?: (cwd: string) => { ok: true; spec: GitHttpsCloneSpec } | { ok: false; error: string };
    resolveGithubToken?: () => string;
    collectBundle?: (agentDir: string) => ConfigBundleManifest;
    rexDeps?: RexDeps;
    startRexForward?: typeof startRexForwardShare;
    resolveTargetPeerImage?: typeof resolveTargetPeerImageAsync;
    upsertSupervision?: (record: SupervisionRecord) => Promise<boolean> | boolean;
    markSupervisionStopped?: typeof markWsHubSupervisionStopped;
    piConfigDir?: string;
    syncPiConfig?: typeof syncRemotePiConfigViaRex;
    resolveGitIdentity?: (cwd: string) => HostGitIdentity;
    resolveGlobalGitignore?: () => string | null;
    collectHostQodoFiles?: () => StagedQodoAuthFile[];
    hostEnv?: NodeJS.ProcessEnv;
  };
}

export type SpawnRemotePeerResult =
  | {
      ok: true;
      pid: number | null;
      machine: string;
      rexBlockId: string;
      attachCommand: string;
      message: string;
    }
  | { ok: false; pid: null; message: string };

/**
 * Inspect live scrollback and process exit status of a Rex-supervised remote peer.
 */
export async function inspectRemotePeerViaRex(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port">,
  rexBlockId: string,
  opts: { tailLines?: number } = {},
  deps: RexDeps = {},
): Promise<{
  capture: RexCaptureResult;
  process: RexProcessStatus | RexProcessStatusError;
}> {
  const [capture, proc] = await Promise.all([
    rexCaptureBlock(machine, rexBlockId, { tailLines: opts.tailLines }, deps),
    rexBlockProcessStatus(machine, rexBlockId, deps),
  ]);
  return { capture, process: proc };
}

/**
 * Stage platform-safe config bundle locally and copy to `remoteAgentDir` strictly via `rex cp -r`.
 * Strips host-only settings from `pi-config-settings.json`, rewrites `settings.json` to `/opt/pi-config`
 * in Podman mode (matching local Podman peers), and enforces `0o600` on `auth.json` and `settings.json`.
 */
async function syncConfigBundleViaRex(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  manifest: ConfigBundleManifest,
  remoteAgentDir: string,
  extraFiles: Array<{ relPath: string; content: Buffer | string; mode: number }>,
  rexDeps: RexDeps,
  opts: { podmanMode?: boolean } = {},
): Promise<void> {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-cfg-"));
  const payloadDir = path.join(stageDir, "agent");
  fs.mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
  try {
    let wroteSettingsJson = false;
    for (const entry of manifest.files) {
      const destPath = path.join(payloadDir, ...entry.relPath.split("/"));
      fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      if (entry.relPath === "pi-config-settings.json") {
        const raw = fs.readFileSync(entry.sourcePath, "utf8");
        fs.writeFileSync(destPath, sanitizeBundledPiConfigSettings(raw), { mode: entry.mode });
      } else if (opts.podmanMode && entry.relPath === "settings.json") {
        const raw = fs.readFileSync(entry.sourcePath, "utf8");
        fs.writeFileSync(destPath, rewriteRemotePodmanSettingsJson(raw), { mode: 0o600 });
        try {
          fs.chmodSync(destPath, 0o600);
        } catch {
          /* ignore */
        }
        wroteSettingsJson = true;
      } else {
        fs.copyFileSync(entry.sourcePath, destPath);
        try {
          fs.chmodSync(destPath, entry.mode);
        } catch {
          /* ignore */
        }
      }
    }
    if (opts.podmanMode && !wroteSettingsJson) {
      const settingsDest = path.join(payloadDir, "settings.json");
      fs.writeFileSync(settingsDest, rewriteRemotePodmanSettingsJson(null), { mode: 0o600 });
      try {
        fs.chmodSync(settingsDest, 0o600);
      } catch {
        /* ignore */
      }
    }
    for (const extra of extraFiles) {
      const destPath = path.join(payloadDir, ...extra.relPath.split("/"));
      fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(destPath, extra.content, { mode: extra.mode });
      try {
        fs.chmodSync(destPath, extra.mode);
      } catch {
        /* ignore */
      }
    }

    const prepRes = await rexExecScript(
      machine,
      `mkdir -p ${shellQuotePosix(path.posix.dirname(remoteAgentDir))} && chmod 700 ${shellQuotePosix(path.posix.dirname(remoteAgentDir))} && rm -f -- ${shellQuotePosix(`${remoteAgentDir}/ws-hub-endpoint.json`)}`,
      { label: "prepare-agent-dir" },
      rexDeps,
    );
    if (!prepRes.ok) {
      throw new Error(prepRes.error);
    }

    const cpRes = await rexCopyToRemote(machine, [payloadDir], path.posix.dirname(remoteAgentDir), { recursive: true }, rexDeps);
    if (!cpRes.ok) {
      throw new Error(cpRes.error);
    }

    const chmodScript = [
      `chmod 700 ${shellQuotePosix(remoteAgentDir)}`,
      `if [ -f ${shellQuotePosix(`${remoteAgentDir}/auth.json`)} ]; then chmod 600 ${shellQuotePosix(`${remoteAgentDir}/auth.json`)}; fi`,
      `if [ -f ${shellQuotePosix(`${remoteAgentDir}/settings.json`)} ]; then chmod 600 ${shellQuotePosix(`${remoteAgentDir}/settings.json`)}; fi`,
      `if [ -f ${shellQuotePosix(`${remoteAgentDir}/trust.json`)} ]; then chmod 600 ${shellQuotePosix(`${remoteAgentDir}/trust.json`)}; fi`,
    ].join(" && ");
    const chmodRes = await rexExecScript(
      machine,
      chmodScript,
      { label: "chmod-agent-dir" },
      rexDeps,
    );
    if (!chmodRes.ok) {
      throw new Error(chmodRes.error);
    }
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

interface SyncedRemotePodmanArtifacts {
  gitconfigSeedPath: string;
  globalGitignorePath: string | null;
  hostQodoDir: string | null;
}

/**
 * Stage and sync per-peer Podman parity artifacts (`gitconfig.seed`, optional `gitignore.global`,
 * optional allowlisted `host-qodo/`) strictly via `rex cp -r` with `0o600`/`0o700` permissions.
 */
async function syncPodmanParityArtifactsViaRex(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  absRemoteBase: string,
  opts: {
    gitIdentity: HostGitIdentity;
    globalGitignoreSourcePath: string | null;
    qodoFiles: readonly StagedQodoAuthFile[];
    ownerInstanceId?: string | null;
  },
  rexDeps: RexDeps,
): Promise<SyncedRemotePodmanArtifacts> {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-parity-"));
  const remoteGitconfigSeed = `${absRemoteBase}/gitconfig.seed`;
  const remoteGlobalGitignore = `${absRemoteBase}/gitignore.global`;
  const remoteHostQodoDir = `${absRemoteBase}/host-qodo`;

  try {
    const localPaths: string[] = [];

    let hasGlobalGitignore = false;
    if (opts.globalGitignoreSourcePath) {
      const localIgnore = path.join(stageDir, "gitignore.global");
      fs.copyFileSync(opts.globalGitignoreSourcePath, localIgnore);
      try {
        fs.chmodSync(localIgnore, 0o600);
      } catch {
        /* ignore */
      }
      localPaths.push(localIgnore);
      hasGlobalGitignore = true;
    }

    const localGitconfig = path.join(stageDir, "gitconfig.seed");
    const gitconfigContent = formatGitconfigSeed(opts.gitIdentity, {
      hostGlobalGitignorePath: hasGlobalGitignore ? CONTAINER_GLOBAL_GITIGNORE_PATH : null,
    });
    fs.writeFileSync(localGitconfig, gitconfigContent, { mode: 0o600 });
    try {
      fs.chmodSync(localGitconfig, 0o600);
    } catch {
      /* ignore */
    }
    localPaths.push(localGitconfig);

    let hasHostQodo = false;
    if (opts.qodoFiles.length > 0) {
      const localQodoDir = path.join(stageDir, "host-qodo");
      fs.mkdirSync(localQodoDir, { recursive: true, mode: 0o700 });
      for (const file of opts.qodoFiles) {
        const dest = path.join(localQodoDir, file.name);
        fs.copyFileSync(file.sourcePath, dest);
        try {
          fs.chmodSync(dest, file.mode);
        } catch {
          /* ignore */
        }
      }
      localPaths.push(localQodoDir);
      hasHostQodo = true;
    }

    const ownerMarkerWrite = opts.ownerInstanceId
      ? ` && printf '%s\\n' ${shellQuotePosix(opts.ownerInstanceId)} > ${shellQuotePosix(`${absRemoteBase}/.peer-owner`)} && chmod 600 ${shellQuotePosix(`${absRemoteBase}/.peer-owner`)}`
      : "";
    const cleanRes = await rexExecScript(
      machine,
      `mkdir -p ${shellQuotePosix(absRemoteBase)} && chmod 700 ${shellQuotePosix(absRemoteBase)}${ownerMarkerWrite} && rm -rf -- ${shellQuotePosix(remoteGitconfigSeed)} ${shellQuotePosix(remoteGlobalGitignore)} ${shellQuotePosix(remoteHostQodoDir)}`,
      { label: "prepare-parity-artifacts", captureOutput: false },
      rexDeps,
    );
    if (!cleanRes.ok) {
      throw new Error(cleanRes.error);
    }

    try {
      const cpRes = await rexCopyToRemote(machine, localPaths, absRemoteBase, { recursive: true }, rexDeps);
      if (!cpRes.ok) {
        throw new Error(cpRes.error);
      }

      const chmodLines = [`chmod 600 ${shellQuotePosix(remoteGitconfigSeed)}`];
      if (hasGlobalGitignore) {
        chmodLines.push(`chmod 600 ${shellQuotePosix(remoteGlobalGitignore)}`);
      }
      if (hasHostQodo) {
        chmodLines.push(`chmod 700 ${shellQuotePosix(remoteHostQodoDir)}`);
        chmodLines.push(
          `if [ -f ${shellQuotePosix(`${remoteHostQodoDir}/auth.key`)} ]; then chmod 600 ${shellQuotePosix(`${remoteHostQodoDir}/auth.key`)}; fi`,
        );
      }
      const chmodRes = await rexExecScript(
        machine,
        chmodLines.join(" && "),
        { label: "chmod-parity-artifacts", captureOutput: false },
        rexDeps,
      );
      if (!chmodRes.ok) {
        throw new Error(chmodRes.error);
      }
    } catch (err) {
      // Remove any partially copied host-qodo credentials immediately before propagating.
      if (hasHostQodo) {
        await rexExecScript(
          machine,
          `rm -rf -- ${shellQuotePosix(remoteHostQodoDir)}`,
          { label: "cleanup-host-qodo-partial", captureOutput: false },
          rexDeps,
        ).catch(() => undefined);
      }
      throw err;
    }

    return {
      gitconfigSeedPath: remoteGitconfigSeed,
      globalGitignorePath: hasGlobalGitignore ? remoteGlobalGitignore : null,
      hostQodoDir: hasHostQodo ? remoteHostQodoDir : null,
    };
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Spawn a supervised COMS peer on a remote machine strictly via the Rex server backend (#1928).
 * NEVER silently falls back to SSH on any error or missing binary.
 */
async function spawnRemotePeerViaRex(
  args: SpawnRemotePeerArgs,
  machine: RemoteMachineRecord,
  cname: string,
  project: string,
): Promise<SpawnRemotePeerResult> {
  if ((machine.backend as unknown) !== "podman") {
    return { ok: false, pid: null, message: formatUnsupportedRemoteBackendError(machine.alias, machine.backend) };
  }
  const rexDeps: RexDeps = { logger: remotePeerLog, ...(args.deps?.rexDeps ?? {}) };
  // Only for the long steps. Launch and cleanup must run to the end, also after a cancel.
  const cancellableRexDeps: RexDeps = { ...rexDeps, ...(args.signal ? { signal: args.signal } : {}) };
  const cancelledMessage = `Remote peer spawn on "${machine.alias}" was cancelled. No peer was started.`;
  const cancelledResult = { ok: false, pid: null, message: cancelledMessage } as const;
  const throwIfCancelled = (): void => {
    if (args.signal?.aborted) throw new Error(cancelledMessage);
  };
  if (args.signal?.aborted) return cancelledResult;
  let forwardHandle: RexForwardHandle | null = null;
  const forwardKey = `${project}::${cname}`;

  const rawProvider = typeof args.provider === "string" ? args.provider.trim() : "";
  const rawModel = typeof args.model === "string" ? args.model.trim() : "";
  if (Boolean(rawProvider) !== Boolean(rawModel)) {
    return {
      ok: false,
      pid: null,
      message: "Remote peer spawn requires both provider and model together.",
    };
  }
  if (rawProvider && !isValidPeerModelToken(rawProvider)) {
    return { ok: false, pid: null, message: `Invalid remote peer provider: "${rawProvider}"` };
  }
  if (rawModel && !isValidPeerModelToken(rawModel)) {
    return { ok: false, pid: null, message: `Invalid remote peer model: "${rawModel}"` };
  }
  const loginProblem = claudePeerLoginProblem(rawProvider, args.deps?.hostEnv ?? process.env);
  if (loginProblem) {
    remotePeerLog.warn("coms_spawn_refused", { reason: "missing_claude_token", cname, project });
    return { ok: false, pid: null, message: `Remote peer spawn: ${loginProblem}` };
  }

  // Resolve content-hashed localhost/pi-peer:<hash> via resolveTargetPeerImageAsync() — NEVER hardcode :latest!
  let podmanImage = (args.podmanImage || "").trim();
  let resolvedTarget: TargetPeerImage | null = null;
  if (podmanImage) {
    const check = validateExplicitRemotePodmanImage(podmanImage);
    if (!check.ok) {
      return { ok: false, pid: null, message: check.error };
    }
    podmanImage = check.value;
  } else {
    try {
      resolvedTarget = await (args.deps?.resolveTargetImage
        ? args.deps.resolveTargetImage()
        : (args.deps?.resolveTargetPeerImage ?? resolveTargetPeerImageAsync)({
            ...(args.podmanBaseImage ? { baseImage: args.podmanBaseImage } : {}),
            minVersion: MIN_PI_VERSION,
          }));
      podmanImage = resolvedTarget.tag;
    } catch (err: unknown) {
      return {
        ok: false,
        pid: null,
        message: `Failed to resolve target Podman peer image for Rex launch on "${machine.alias}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Resolve hub connectivity: direct LAN URL if non-loopback and reachable, otherwise Rex `forward share`
  // reverse tunnel fronted by a per-peer token-authenticating local proxy (`createScopedRexHubProxy`).
  const directHub = resolveHubProbeUrlForRemote({ bind: args.hubBind, port: args.hubPort });
  const preflightUrl = directHub.ok ? directHub.probeUrl : `http://127.0.0.1:${args.hubPort}/api/health`;
  const probeFn =
    args.deps?.probeRemoteMachine ??
    ((m: RemoteMachineRecord, url: string) =>
      probeRemoteMachineViaRex(m, url, { ...cancellableRexDeps, minPiVersion: MIN_PI_VERSION, podmanImage }));
  const probe = await probeFn(machine, preflightUrl);
  if (args.signal?.aborted) return cancelledResult;

  const needsRexForward = !directHub.ok || !probe.reverseHubOk;
  // Recoverable preflight conditions (strictly fail-closed on missing Rex, missing Podman,
  // non-image backend errors, disabled auto-sync, or any extra unexpected probe errors):
  // 1. Missing content-hashed Podman image when auto-sync is enabled.
  // 2. Direct reverse hub probe failure (automatically recovered via scoped `rex forward share`).
  const missingImageRecoverable =
    !probe.backendOk &&
    probe.rexOk &&
    Boolean(probe.versions.podman) &&
    probe.imagePresent === false &&
    args.autoSyncPodmanImage !== false;
  const reverseHubRecoverable =
    probe.rexOk &&
    Boolean(probe.versions.podman) &&
    !probe.reverseHubOk;
  const expectedRecoverableErrors =
    (missingImageRecoverable ? 1 : 0) + (reverseHubRecoverable ? 1 : 0);
  const canRecoverPreflight =
    !probe.ok &&
    probe.rexOk &&
    Boolean(probe.versions.podman) &&
    (probe.backendOk || missingImageRecoverable) &&
    expectedRecoverableErrors > 0 &&
    probe.errors.length <= expectedRecoverableErrors;

  if (!probe.ok && !canRecoverPreflight) {
    return {
      ok: false,
      pid: null,
      message: `Remote machine "${machine.alias}" Rex preflight failed:\n${probe.errors.join("\n")}`,
    };
  }

  if (missingImageRecoverable) {
    const syncFn = args.deps?.syncRemotePodmanImage ?? syncRemotePodmanImageViaRex;
    updateRemoteMachineImageStatus(machine.alias, {
      targetImage: podmanImage,
      imagePresent: false,
      remoteImages: probe.remoteImages,
      syncState: "syncing",
      lastCheckedAt: new Date().toISOString(),
      error: null,
    });
    const syncRes = await syncFn(machine, {
      ...cancellableRexDeps,
      targetImage: podmanImage,
      ...(args.podmanBaseImage ? { baseImage: args.podmanBaseImage } : {}),
      ...(resolvedTarget ? { resolveTargetImage: async () => resolvedTarget! } : {}),
      minPiVersion: MIN_PI_VERSION,
      skipRemoteCheck: true,
    });
    if (!syncRes.ok) {
      updateRemoteMachineImageStatus(machine.alias, {
        targetImage: syncRes.targetImage ?? podmanImage,
        imagePresent: false,
        syncState: "error",
        syncMethod: syncRes.method ?? null,
        lastCheckedAt: new Date().toISOString(),
        error: args.signal?.aborted ? cancelledMessage : syncRes.error,
      });
      if (args.signal?.aborted) return cancelledResult;
      return {
        ok: false,
        pid: null,
        message: `Remote Podman image sync on "${machine.alias}" failed:\n${syncRes.error}`,
      };
    }
    podmanImage = syncRes.targetImage;
    updateRemoteMachineImageStatus(machine.alias, {
      targetImage: podmanImage,
      imagePresent: true,
      syncState: "ready",
      syncMethod: syncRes.method,
      lastCheckedAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      error: null,
    });
  } else {
    if (probe.targetImage) podmanImage = probe.targetImage;
    updateRemoteMachineImageStatus(machine.alias, {
      targetImage: podmanImage,
      imagePresent: true,
      remoteImages: probe.remoteImages ?? [podmanImage],
      syncState: "ready",
      lastCheckedAt: new Date().toISOString(),
      error: null,
    });
  }

  if (args.signal?.aborted) return cancelledResult;
  const gitRes = (args.deps?.resolveGitSpec ?? resolveGitHttpsCloneSpec)(args.cwd);
  if (!gitRes.ok) {
    return { ok: false, pid: null, message: gitRes.error };
  }

  const mintFn = args.deps?.mintToken ?? mintHubRemotePeerToken;
  const revokeFn = args.deps?.revokeToken ?? revokeHubRemotePeerToken;
  const minted = await mintFn(args.localHubHttpBaseUrl, {
    machine: machine.alias,
    label: `remote-rex:${machine.alias}:${cname}@${project}`,
  });
  if (!minted) {
    return {
      ok: false,
      pid: null,
      message: `Failed to mint hub bearer token for remote peer "${cname}" on "${machine.alias}" (is pi-ws-server running?).`,
    };
  }

  let effectiveProbeUrl: string;
  let effectiveWsPeerUrl: string;
  let usedRexForward = false;

  if (!needsRexForward && directHub.ok) {
    effectiveProbeUrl = directHub.probeUrl;
    effectiveWsPeerUrl = directHub.wsPeerUrl;
  } else {
    if (directHub.ok && !probe.reverseHubOk) {
      remotePeerLog.info("remote_peer_rex_forward_fallback", {
        alias: machine.alias,
        cname,
        project,
        directProbeUrl: directHub.probeUrl,
      });
    }
    try {
      const startForward = args.deps?.startRexForward ?? startRexForwardShare;
      forwardHandle = await startForward(
        machine,
        args.hubPort,
        {
          bindAddress: "*",
          localHubHost: resolveLocalProbeHost(args.hubBind),
          allowedBearerToken: minted.token,
        },
        rexDeps,
      );
      usedRexForward = true;
      effectiveProbeUrl = forwardHandle.containerProbeUrl;
      effectiveWsPeerUrl = forwardHandle.containerWsPeerUrl;
    } catch (err: unknown) {
      try {
        await revokeFn(args.localHubHttpBaseUrl, minted.tokenId);
      } catch {
        /* best-effort */
      }
      return {
        ok: false,
        pid: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let launchedBlockId: string | null = null;
  let launchedContainerName: string | null = null;
  let spawnInstanceId = "";
  let absRemoteBase = "";
  let absRemoteEnvFile = "";
  let envFileWritten = false;
  let stagedHostQodoDir: string | null = null;
  let retireSupervision: (() => Promise<unknown>) | null = null;
  const containerName = buildPeerContainerName(project, cname);

  try {
    throwIfCancelled();
    const safeSlug = buildSafeRemotePeerSlug(cname, project);
    if (!safeSlug) {
      throw new Error(`Invalid remote peer directory slug derived from "${cname}@${project}"`);
    }
    const rawHubLeaseMs = args.hubLeaseMs ?? DEFAULT_REMOTE_HUB_LEASE_MS;
    const hubLeaseMs =
      Number.isFinite(rawHubLeaseMs) && rawHubLeaseMs > 0 ? Math.max(1_000, Math.floor(rawHubLeaseMs)) : 0;
    const instanceId = randomUUID();
    spawnInstanceId = instanceId;

    // 1. Resolve concrete remote $HOME via Rex
    const homeRes = await rexExecScript(machine, 'printf "REMOTE_HOME=%s\\n" "$HOME"', { label: "resolve-home" }, rexDeps);
    if (!homeRes.ok) {
      throw new Error(homeRes.error);
    }
    const homeMatch = /REMOTE_HOME=(\/[^\r\n]*)/.exec(homeRes.stdout);
    const remoteHome = homeMatch ? homeMatch[1]!.trim() : "";
    if (!remoteHome || !remoteHome.startsWith("/")) {
      throw new Error(`Could not resolve remote $HOME on "${machine.alias}" via Rex`);
    }

    const validatedBase = validateRemotePeerBaseDir(`${remoteHome.replace(/\/+$/, "")}/.pi/remote-peers/${safeSlug}`);
    if (!validatedBase) {
      throw new Error(`Resolved unsafe remote peer directory under "${remoteHome}" for "${safeSlug}"`);
    }
    absRemoteBase = validatedBase;
    const absRemoteAgentDir = `${absRemoteBase}/agent`;
    const absRemoteWorkspace = `${absRemoteBase}/workspace`;
    absRemoteEnvFile = `${absRemoteBase}/peer.env`;
    const absRemoteAskpass = `${absRemoteBase}/git-askpass.sh`;

    // 1b. Sync host deployed pi-orchestrator-config once per content hash via Rex
    const syncPiConfigFn = args.deps?.syncPiConfig ?? syncRemotePiConfigViaRex;
    const piCfgRes = await syncPiConfigFn(
      machine,
      remoteHome,
      { ...(args.deps?.piConfigDir ? { piConfigDir: args.deps.piConfigDir } : {}) },
      rexDeps,
    );
    if (!piCfgRes.ok) {
      throw new Error(piCfgRes.error);
    }
    throwIfCancelled();
    const remotePiConfigDir = piCfgRes.remoteDir;
    const remoteEntrypointPath = piCfgRes.entrypointPath;
    const piConfigCached = piCfgRes.cached;

    // 2. Collect & copy platform-safe config bundle (with Podman settings rewrite + trust.json) strictly via `rex cp`
    const bundle = (args.deps?.collectBundle ?? collectPlatformSafeConfigBundle)(args.agentDir);
    const extraFiles: Array<{ relPath: string; content: Buffer | string; mode: number }> = [
      {
        relPath: "trust.json",
        content: `${JSON.stringify({ "/workspace": true }, null, 2)}\n`,
        mode: 0o600,
      },
    ];
    await syncConfigBundleViaRex(machine, bundle, absRemoteAgentDir, extraFiles, rexDeps, {
      podmanMode: true,
    });

    // 2b. Stage & sync gitconfig.seed, optional gitignore.global, and allowlisted host-qodo via `rex cp`
    const hostEnv = args.deps?.hostEnv ?? process.env;
    const gitIdentity = (args.deps?.resolveGitIdentity ?? resolveHostGitIdentity)(args.cwd);
    const globalGitignoreSourcePath = args.deps?.resolveGlobalGitignore
      ? args.deps.resolveGlobalGitignore()
      : resolveHostGlobalGitignore({ env: hostEnv, logger: remotePeerLog });
    const qodoFiles = args.deps?.collectHostQodoFiles
      ? args.deps.collectHostQodoFiles()
      : collectHostQodoAuthFiles(hostEnv.HOME || os.homedir(), { logger: remotePeerLog });
    if (qodoFiles.length > 0) {
      stagedHostQodoDir = `${absRemoteBase}/host-qodo`;
    }
    const parityArtifacts: SyncedRemotePodmanArtifacts = await syncPodmanParityArtifactsViaRex(
      machine,
      absRemoteBase,
      { gitIdentity, globalGitignoreSourcePath, qodoFiles, ownerInstanceId: instanceId },
      rexDeps,
    );
    stagedHostQodoDir = parityArtifacts.hostQodoDir;
    throwIfCancelled();

    // 3. Provision 0o600 peer.env via `rex cp` (NEVER via `rex --env` or CLI argv!)
    const githubOrigin = isGitHubHttpsUrl(gitRes.spec.httpsUrl, hostEnv);
    const githubToken = githubOrigin.ok
      ? (args.deps?.resolveGithubToken ? args.deps.resolveGithubToken() : resolveGithubTokenFromHost(hostEnv))
      : "";
    const envEntries: Array<readonly [string, string]> = [
      ["PI_WS_REMOTE_URL", effectiveWsPeerUrl],
      ["PI_WS_REMOTE_TOKEN", minted.token],
      ["PI_WS_URL", effectiveWsPeerUrl],
      ["PI_WS_TOKEN", minted.token],
      ["PI_WS_HUB_LEASE_MS", String(hubLeaseMs)],
      ["PI_COMS_SUPERVISED_PEER", "1"],
      ["PI_COMS_SUPERVISED", "1"],
      ["PI_COMS_INSTANCE_ID", instanceId],
      ["PI_PEER_CNAME", cname],
      ["PI_PEER_PROJECT", project],
      ["PI_CODING_AGENT_DIR", PODMAN_CONTAINER_AGENT_DIR],
      ["PI_COMS_CONTAINER_NAME", containerName],
      ["PI_PODMAN_PEER", "1"],
      ["PI_REMOTE_MACHINE", machine.alias],
      ["PI_REMOTE_WORKSPACE", absRemoteWorkspace],
      ["PI_REMOTE_SOURCE_CWD", args.cwd],
      ["PI_COMS_PODMAN_IMAGE", podmanImage],
      ["RTK_TELEMETRY_DISABLED", "1"],
    ];
    const cleanedPurpose = args.purpose?.replace(/[\r\n\0]+/g, " ").trim();
    if (cleanedPurpose) envEntries.push(["PI_PEER_PURPOSE", cleanedPurpose]);
    if (rawProvider && rawModel) {
      envEntries.push(["PI_PEER_PROVIDER", rawProvider]);
      envEntries.push(["PI_PEER_MODEL", rawModel]);
    }
    const cleanedParentSessionId = typeof args.parentSessionId === "string" ? args.parentSessionId.trim() : "";
    if (cleanedParentSessionId && !/[\x00-\x1f]/.test(cleanedParentSessionId)) {
      envEntries.push(["PI_COMS_PARENT_SESSION_ID", cleanedParentSessionId]);
    }
    if (githubOrigin.ok && githubToken) {
      envEntries.push(["GITHUB_TOKEN", githubToken]);
      const explicitGhToken = (
        args.deps?.hostEnv
          ? (args.deps.hostEnv.GH_TOKEN || "")
          : (args.deps?.resolveGithubToken ? "" : (hostEnv.GH_TOKEN || ""))
      ).trim();
      envEntries.push(["GH_TOKEN", explicitGhToken || githubToken]);
    }
    // Forward DEFAULT_PASSTHROUGH_ENV_KEYS (+ provider-specific keys) via the shared collector
    // strictly into 0o600 peer.env. Never inherit the spawning session's own per-launch COMS
    // secrets/identity (`PI_COMS_SHUTDOWN_TOKEN`, `PI_COMS_PARENT_SESSION_ID`, `PI_COMS_INSTANCE_ID`),
    // and never forward `GITHUB_TOKEN`/`GH_TOKEN` for non-GitHub origins.
    const explicitEnvKeys = new Set(envEntries.map(([k]) => k));
    const excludedPassthroughKeys = new Set<string>([
      "PI_COMS_SHUTDOWN_TOKEN",
      "PI_COMS_PARENT_SESSION_ID",
      "PI_COMS_INSTANCE_ID",
      ...(githubOrigin.ok ? [] : ["GITHUB_TOKEN", "GH_TOKEN"]),
    ]);
    const passthroughEntries = collectPodmanPassthroughEnvEntries({
      env: hostEnv,
      provider: rawProvider || null,
      model: rawModel || null,
      hostModelsJsonPath: path.join(args.agentDir, "models.json"),
      explicitEnvKeys,
      excludeKeys: excludedPassthroughKeys,
      rejectControlChars: true,
      onSkippedValue: (key) => {
        remotePeerLog.warn("remote_peer_env_value_skipped", { key, reason: "control_chars" });
      },
    });
    envEntries.push(...passthroughEntries);
    const envFileContent = formatPodmanEnvFile(envEntries);

    const localEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-env-"));
    const localEnvFile = path.join(localEnvDir, "peer.env");
    try {
      fs.writeFileSync(localEnvFile, envFileContent, { mode: 0o600 });
      try {
        fs.chmodSync(localEnvFile, 0o600);
      } catch {
        /* ignore */
      }
      const cpEnvRes = await rexCopyToRemote(machine, [localEnvFile], absRemoteEnvFile, {}, rexDeps);
      if (!cpEnvRes.ok) {
        throw new Error(cpEnvRes.error);
      }
      envFileWritten = true;
    } finally {
      try {
        fs.rmSync(localEnvDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }

    // 4. Clone/refresh git repo via Rex (handles unpushed local branches) + copy optional workspaceExtras via `rex cp`
    const cloneScript = buildRemoteGitCloneScript({
      envFile: absRemoteEnvFile,
      workspaceDir: absRemoteWorkspace,
      askpassPath: absRemoteAskpass,
      httpsUrl: gitRes.spec.httpsUrl,
      branch: gitRes.spec.branch,
      headSha: gitRes.spec.headSha,
      githubHost: githubOrigin.ok ? githubOrigin.host : null,
      githubToken: githubOrigin.ok ? githubToken : null,
      chmodEnvFile: true,
    });
    const cloneRes = await rexExecScript(
      machine,
      cloneScript,
      { label: `clone-${cname}`, timeoutMs: 120_000 },
      cancellableRexDeps,
    );
    throwIfCancelled();
    if (!cloneRes.ok) {
      throw new Error(
        cloneRes.exitCode === REMOTE_COMMIT_MISSING_EXIT_CODE
          ? `Commit ${gitRes.spec.headSha} of ${args.cwd} is not on origin, so the remote peer cannot start on it. ` +
            `Push ${gitRes.spec.branch ? `branch "${gitRes.spec.branch}"` : "the commit"}, then spawn the peer again.`
          : cloneRes.error,
      );
    }

    if (args.workspaceExtras && args.workspaceExtras.length > 0) {
      const existingExtras = args.workspaceExtras.filter((p) => typeof p === "string" && p.trim().length > 0);
      if (existingExtras.length > 0) {
        const cpExtras = await rexCopyToRemote(machine, existingExtras, absRemoteWorkspace, { recursive: true }, rexDeps);
        if (!cpExtras.ok) {
          throw new Error(cpExtras.error);
        }
      }
    }
    throwIfCancelled();

    // 5. Launch remote Podman peer in a persistent Rex block (`--focus=false --keep-open --json`), keeping peer.env across exit-75 reloads and removing it on exit/teardown
    const cpus = args.podmanCpus ?? 4;
    const memory = args.podmanMemory || "4g";
    const pidsLimit = args.podmanPidsLimit ?? 512;
    const launchScript = buildRemotePodmanLaunchScript({
      containerName,
      podmanImage,
      cpus,
      memory,
      pidsLimit,
      envFile: absRemoteEnvFile,
      workspaceDir: absRemoteWorkspace,
      agentDir: absRemoteAgentDir,
      piConfigDir: remotePiConfigDir,
      entrypointPath: remoteEntrypointPath,
      gitconfigSeedPath: parityArtifacts.gitconfigSeedPath,
      globalGitignorePath: parityArtifacts.globalGitignorePath,
      hostQodoDir: parityArtifacts.hostQodoDir,
      // pi-config reads global settings from `~/.pi/`, not from the agent dir the bundle is copied to.
      piConfigSettingsPath: bundle.files.some((file) => file.relPath === "pi-config-settings.json")
        ? `${absRemoteAgentDir}/pi-config-settings.json`
        : null,
      peerBaseDir: absRemoteBase,
      instanceId,
      // Use host-reachable probe URL for the remote host-side watchdog (never host.containers.internal,
      // which only resolves inside the Podman container).
      probeUrl: forwardHandle ? forwardHandle.probeUrl : effectiveProbeUrl,
      hubLeaseMs,
      extraPodmanFlags: usedRexForward ? ["--add-host=host.containers.internal:host-gateway"] : [],
      foregroundForRex: true,
    });
    launchedContainerName = containerName;

    const runRes = await rexRunBlock(
      machine,
      ["/bin/sh", "-c", launchScript],
      {
        focus: false,
        keepOpen: true,
        label: `pi-peer:${project}:${cname}`,
        idempotencyKey: `pi-peer:${instanceId}`,
        shell: "none",
      },
      rexDeps,
    );
    if (!runRes.ok) {
      throw new Error(runRes.error);
    }
    launchedBlockId = runRes.blockId;
    envFileWritten = false;
    throwIfCancelled();

    if (forwardHandle) {
      activeRexForwards.get(forwardKey)?.close();
      activeRexForwards.set(forwardKey, forwardHandle);
    }

    const attachPlan = buildRexAttachPlan(machine, {
      containerName,
      env: rexDeps.env,
    });

    // 6. Persist supervision record in pi-ws-server with Rex block ID & transport
    const supervisionRecord: SupervisionRecord = {
      cname,
      project,
      cwd: absRemoteWorkspace,
      sourceCwd: args.cwd,
      purpose: cleanedPurpose || "",
      provider: args.provider ?? null,
      model: args.model ?? null,
      instanceId,
      remote: true,
      machine: machine.alias,
      remoteBackend: "podman",
      rexBlockId: runRes.blockId,
      remotePid: null,
      remoteWorkspace: absRemoteWorkspace,
      remoteAgentDir: absRemoteAgentDir,
      usedRexForward,
      container: containerName,
      image: podmanImage,
      wsTokenId: minted.tokenId,
      attachCommand: attachPlan.command,
      createdBy: args.createdBy ?? "agent",
      ...(args.parentSessionId ? { parentSessionId: args.parentSessionId } : {}),
      startedAt: new Date().toISOString(),
    };
    const upsertSupervision =
      args.deps?.upsertSupervision ??
      (async (record: SupervisionRecord) =>
        Boolean(await upsertWsHubSupervisionRecord(record, { wsHubUrl: args.localHubHttpBaseUrl })));
    const persisted = await upsertSupervision(supervisionRecord);
    if (!persisted) {
      throw new Error("Failed to persist remote peer supervision record to pi-ws-server");
    }
    // By block id, so the record of a peer that took over this name stays as it is.
    retireSupervision = () =>
      (args.deps?.markSupervisionStopped ?? markWsHubSupervisionStopped)(
        { name: cname, project, expectedRexBlockId: runRes.blockId },
        { wsHubUrl: args.localHubHttpBaseUrl },
      );
    throwIfCancelled();

    remotePeerLog.info("remote_peer_spawned_rex", {
      cname,
      project,
      machine: machine.alias,
      backend: "podman",
      rexBlockId: runRes.blockId,
      container: containerName,
      podmanImage,
      usedRexForward,
      hubLeaseMs,
      configFilesSynced: bundle.files.length,
      piConfigSynced: Boolean(remotePiConfigDir),
      piConfigCached,
      hasGlobalGitignore: Boolean(parityArtifacts?.globalGitignorePath),
      hasHostQodo: Boolean(parityArtifacts?.hostQodoDir),
    });

    const leaseSummary =
      hubLeaseMs > 0 ? `lease ${Math.round(hubLeaseMs / 1000)}s` : "lease disabled (survives hub sleep/reboot)";
    return {
      ok: true,
      pid: null,
      machine: machine.alias,
      rexBlockId: runRes.blockId,
      attachCommand: attachPlan.command,
      message:
        `Spawned remote peer "${cname}" on "${machine.alias}" via Rex (podman, block ${runRes.blockId}, ${leaseSummary}). ` +
        `Attach: ${attachPlan.command}`,
    };
  } catch (err: unknown) {
    try {
      await revokeFn(args.localHubHttpBaseUrl, minted.tokenId);
    } catch {
      /* best-effort */
    }
    if (launchedBlockId) {
      await rexCloseBlock(machine, launchedBlockId, { sendCtrlC: true }, rexDeps).catch(() => {});
    }
    let containerRemovedOrGone = true;
    if (launchedContainerName && isValidPeerContainerName(launchedContainerName)) {
      const quotedLaunchedContainer = shellQuotePosix(launchedContainerName);
      // A newer spawn with the same name writes its own id here first. Its container is not ours to remove.
      const ownerBase = validateRemotePeerBaseDir(absRemoteBase);
      const notOurs =
        ownerBase && spawnInstanceId
          ? `OWNER=$(cat ${shellQuotePosix(`${ownerBase}/.peer-owner`)} 2>/dev/null || true); [ -n "$OWNER" ] && [ "$OWNER" != ${shellQuotePosix(spawnInstanceId)} ] && exit 0; `
          : "";
      const rmRes = await rexExecScript(
        machine,
        `${notOurs}podman rm -f -- ${quotedLaunchedContainer} >/dev/null 2>&1 || ! podman inspect -f "{{.Id}}" -- ${quotedLaunchedContainer} >/dev/null 2>&1`,
        { label: "cleanup-container", captureOutput: false },
        rexDeps,
      ).catch(() => ({ ok: false }));
      containerRemovedOrGone = rmRes.ok;
    }
    // Keep the record active while the container may still run, so `coms_peer_kill` can find it.
    if (containerRemovedOrGone) await retireSupervision?.().catch(() => undefined);
    const validatedRemoteBase = validateRemotePeerBaseDir(absRemoteBase);
    if (validatedRemoteBase && containerRemovedOrGone) {
      const cleanupParts: string[] = [];
      if (envFileWritten && absRemoteEnvFile) {
        cleanupParts.push(`rm -f -- ${shellQuotePosix(absRemoteEnvFile)} >/dev/null 2>&1 || true`);
      }
      if (stagedHostQodoDir) {
        cleanupParts.push(`rm -rf -- ${shellQuotePosix(stagedHostQodoDir)} >/dev/null 2>&1 || true`);
      }
      const ownerMarker = `${validatedRemoteBase}/.peer-owner`;
      const dirRemoveCmd = spawnInstanceId
        ? `if [ ! -f ${shellQuotePosix(ownerMarker)} ] || [ "$(cat ${shellQuotePosix(ownerMarker)} 2>/dev/null || true)" = ${shellQuotePosix(spawnInstanceId)} ]; then ${buildRemoteDirRemoveSnippet(shellQuotePosix(validatedRemoteBase))}; fi`
        : buildRemoteDirRemoveSnippet(shellQuotePosix(validatedRemoteBase));
      cleanupParts.push(dirRemoveCmd);
      // A container that still has this name is another peer that uses this directory.
      await rexExecScript(
        machine,
        `podman inspect -f "{{.Id}}" -- ${shellQuotePosix(containerName)} >/dev/null 2>&1 || { ${cleanupParts.join("; ")}; }`,
        { label: "cleanup-remote-peer-dir", captureOutput: false },
        rexDeps,
      ).catch(() => {});
    } else if (!validatedRemoteBase) {
      if (envFileWritten && absRemoteEnvFile) {
        await rexExecScript(
          machine,
          `rm -f -- ${shellQuotePosix(absRemoteEnvFile)} >/dev/null 2>&1 || true`,
          { label: "cleanup-env", captureOutput: false },
          rexDeps,
        ).catch(() => {});
      }
      if (stagedHostQodoDir) {
        await rexExecScript(
          machine,
          `rm -rf -- ${shellQuotePosix(stagedHostQodoDir)} >/dev/null 2>&1 || true`,
          { label: "cleanup-host-qodo", captureOutput: false },
          rexDeps,
        ).catch(() => {});
      }
    }
    forwardHandle?.close();
    if (args.signal?.aborted) {
      remotePeerLog.info("remote_peer_spawn_cancelled", {
        cname,
        project,
        machine: machine.alias,
        launched: Boolean(launchedContainerName),
        containerRemovedOrGone,
      });
      return containerRemovedOrGone
        ? cancelledResult
        : {
            ok: false,
            pid: null,
            message: `Remote peer spawn on "${machine.alias}" was cancelled, but container ${containerName} could not be removed. Stop it with coms_peer_kill or remove it on the machine.`,
          };
    }
    const detail = err instanceof Error ? err.message : String(err);
    remotePeerLog.error("remote_peer_spawn_rex_failed", {
      cname,
      project,
      machine: machine.alias,
      error: detail,
    });
    return {
      ok: false,
      pid: null,
      message: `Remote peer spawn via Rex on "${machine.alias}" failed:\n${detail}`,
    };
  }
}

/**
 * Spawn a supervised COMS peer on a configured remote Podman machine strictly via Rex:
 * 1. Resolves enabled machine, verifies `backend === "podman"` fail-closed, & enforces `machine.maxPeers`.
 * 2. Runs Rex both-ends + remote Podman preflight (`probeRemoteMachineViaRex`), auto-building
 *    missing content-hashed Podman images via `syncRemotePodmanImageViaRex` and opening a
 *    scoped-auth `rex forward share` reverse tunnel if hub bind is loopback or direct reverse hub probe fails.
 * 3. Mints a revocable per-peer WS bearer token (`remote: true`, `machine: alias`).
 * 4. Syncs the platform-safe config bundle (`auth.json` `0o600`, no `node_modules`/binaries/keys).
 * 5. Clones the git repo via HTTPS + `GITHUB_TOKEN` (stdin `0o600` env, never in argv).
 * 6. Launches the remote Podman peer container with `--hub-lease-ms` orphan watchdog.
 * 7. Persists a host-side supervision record for `coms_peer_kill` and attach commands.
 */
export async function spawnRemoteSupervisedPeer(args: SpawnRemotePeerArgs): Promise<SpawnRemotePeerResult> {
  const remoteEnabled = args.remoteMachinesEnabled ?? isRemoteMachinesEnabled(args.cwd);
  if (!remoteEnabled) {
    return { ok: false, pid: null, message: REMOTE_MACHINES_DISABLED_HINT };
  }
  const cname = args.cname.trim();
  if (!cname || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cname)) {
    return {
      ok: false,
      pid: null,
      message: "coms peer spawn: cname must be 1-64 chars of letters, digits, dot, dash or underscore",
    };
  }
  const project = args.project.trim() || "default";
  const projErr = projectProblem(project);
  if (projErr) {
    return { ok: false, pid: null, message: `coms peer spawn: ${projErr}` };
  }

  const aliasCheck = validateRemoteMachineAlias(args.machineAlias);
  if (!aliasCheck.ok) {
    return { ok: false, pid: null, message: aliasCheck.error };
  }

  const machine = args.machines.find((m) => m.alias === aliasCheck.value);
  if (!machine) {
    return {
      ok: false,
      pid: null,
      message: `Remote machine "${aliasCheck.value}" is not configured in global remote_machines.`,
    };
  }
  if (!machine.enabled) {
    return {
      ok: false,
      pid: null,
      message: `Remote machine "${machine.alias}" is disabled.`,
    };
  }
  if ((machine.backend as unknown) !== "podman") {
    return {
      ok: false,
      pid: null,
      message: formatUnsupportedRemoteBackendError(machine.alias, machine.backend),
    };
  }

  const activePeersOnMachine = args.activeHubRows
    .filter((r) => r.machine === machine.alias)
    .map((r) => ({ name: r.name, project: r.project }));
  const inFlightCount = inFlightRemoteSpawns.get(machine.alias) ?? 0;
  const limitCheck = checkRemoteMachinePeerLimit({
    machine,
    activePeersOnMachine,
    inFlightCount,
    targetName: cname,
    targetProject: project,
  });
  if (!limitCheck.allowed) {
    remotePeerLog.warn("remote_peer_spawn_limit_reached", {
      machine: machine.alias,
      cname,
      project,
      activeCount: limitCheck.activeCount,
      maxPeers: limitCheck.maxPeers,
    });
    return { ok: false, pid: null, message: limitCheck.message };
  }

  // Reserve an in-flight slot atomically before any async Rex/network I/O.
  inFlightRemoteSpawns.set(machine.alias, inFlightCount + 1);
  try {
    return await spawnRemotePeerViaRex(args, machine, cname, project);
  } finally {
    const cur = inFlightRemoteSpawns.get(machine.alias) ?? 1;
    if (cur <= 1) {
      inFlightRemoteSpawns.delete(machine.alias);
    } else {
      inFlightRemoteSpawns.set(machine.alias, cur - 1);
    }
  }
}

/**
 * Cleanly terminate a remote peer strictly via Rex (`send-key ctrl+c` + `block close` + optional `podman rm -f`)
 * and revoke its hub bearer token. Zero raw `ssh` binary calls.
 */
export async function killRemoteSupervisedPeer(
  entry: KillPlanEntry,
  machine: RemoteMachineTeardownTarget | undefined,
  opts: {
    localHubHttpBaseUrl?: string | null;
    wsHubToken?: string | null;
    rexDeps?: RexDeps;
    revokeTokenFn?: typeof revokeHubRemotePeerToken;
    markStoppedFn?: (params: { name: string; project: string; stoppedAt?: string }) => Promise<boolean> | boolean;
  } = {},
): Promise<boolean> {
  let stopped = false;

  const forwardKey = `${entry.project}::${entry.name}`;
  const activeForward = activeRexForwards.get(forwardKey);
  if (activeForward) {
    activeForward.close();
    activeRexForwards.delete(forwardKey);
  }

  if (entry.wsTokenId && opts.localHubHttpBaseUrl) {
    try {
      const revoked = await (opts.revokeTokenFn ?? revokeHubRemotePeerToken)(opts.localHubHttpBaseUrl, entry.wsTokenId);
      if (revoked) stopped = true;
    } catch {
      /* best-effort */
    }
  }

  if (machine) {
    const validContainer = entry.container && isValidPeerContainerName(entry.container) ? entry.container : null;
    const rexDeps: RexDeps = { logger: remotePeerLog, ...(opts.rexDeps ?? {}) };
    if (entry.rexBlockId) {
      const closeRes = await rexCloseBlock(machine, entry.rexBlockId, { sendCtrlC: true }, rexDeps);
      if (closeRes.ok) {
        stopped = true;
      } else {
        remotePeerLog.warn("remote_peer_rex_kill_failed", {
          name: entry.name,
          project: entry.project,
          machine: machine.alias,
          rexBlockId: entry.rexBlockId,
          error: closeRes.error ?? closeRes.stderr,
        });
      }
    }
    if (validContainer) {
      const safeSlug = buildSafeRemotePeerSlug(entry.name, entry.project);
      if (!safeSlug) {
        remotePeerLog.warn("remote_peer_dir_cleanup_skipped_invalid_slug", {
          name: entry.name,
          project: entry.project,
          machine: machine.alias,
          container: validContainer,
        });
      }
      const peerDirCleanup = safeSlug
        ? `; if [ "$_rc" -eq 0 ] || ! podman inspect -f "{{.Id}}" -- ${shellQuotePosix(validContainer)} >/dev/null 2>&1; then if [ -n "\${HOME:-}" ] && [ "$HOME" != "/" ]; then ${buildRemoteDirRemoveSnippet(`"$HOME/.pi/remote-peers/${safeSlug}"`)}; fi; fi`
        : "";
      const rmRes = await rexExecScript(
        machine,
        `podman rm -f -- ${shellQuotePosix(validContainer)}; _rc=$?${peerDirCleanup}; exit $_rc`,
        { label: `kill-${entry.name}`, captureOutput: false },
        rexDeps,
      );
      if (rmRes.ok) {
        stopped = true;
      } else {
        remotePeerLog.warn("remote_peer_rex_podman_rm_failed", {
          name: entry.name,
          project: entry.project,
          machine: machine.alias,
          container: validContainer,
          error: rmRes.error,
        });
      }
    }
  }

  let markedStopped = true;
  try {
    if (opts.markStoppedFn) {
      markedStopped = Boolean(await opts.markStoppedFn({ name: entry.name, project: entry.project }));
    } else if (opts.localHubHttpBaseUrl) {
      markedStopped = await markWsHubSupervisionStopped(
        { name: entry.name, project: entry.project },
        {
          wsHubUrl: opts.localHubHttpBaseUrl,
          ...(opts.wsHubToken ? { wsHubToken: opts.wsHubToken } : {}),
        },
      );
    }
  } catch (err) {
    remotePeerLog.warn("remote_peer_supervision_mark_stopped_error", {
      name: entry.name,
      project: entry.project,
      machine: machine?.alias ?? entry.machine ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!markedStopped) {
    remotePeerLog.warn("remote_peer_supervision_mark_stopped_failed", {
      name: entry.name,
      project: entry.project,
      machine: machine?.alias ?? entry.machine ?? null,
    });
  }

  return stopped;
}
