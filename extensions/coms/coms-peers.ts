/**
 * PC-wide peer inventory, from the coms registry that every peer writes.
 *
 * Listing must not depend on coms being active in the session you type in (the registry is just
 * files), and it must span projects: the same `--project` is deliberately shared across repos
 * (rootcoz ↔ pi-sidecar), so a project-scoped list would hide exactly the peers a user is
 * coordinating.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { formatWorkloadSuffix, type PeerWorkloadCounts } from "./coms-workload.js";
import { sanitizePeerText } from "./peer-text.js";
import { createLogger } from "../shared/logger.js";
import type { HistoryRecord } from "./coms-history.js";
import {
  MAX_PODMAN_CPUS,
  MAX_PODMAN_PIDS_LIMIT,
  MIN_PODMAN_CPUS,
  MIN_PODMAN_PIDS_LIMIT,
  buildPeerContainerName,
  isValidPeerContainerName,
  validatePodmanMemory,
} from "./podman-peer-helpers.js";
import {
  formatActivityEventPlain,
  type ActivityCategory,
  type ActivityEvent,
} from "../orchestrator/overlay-activity-log.js";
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
  readActiveSpawnReservations,
  readActiveSpawnWaiters,
  supervisionRecordMatchesRow,
  type ActiveSupervisedPeer,
  type PeerSandboxResources,
  type PendingPeerWaitMetadata,
  type RegistryRow,
  type SpawnSlotReservation,
  type SpawnSlotWaiter,
  type SupervisionRecord,
} from "./coms-registry-core.js";

export {
  isFreshHeartbeat,
  isPeerBusy,
  isPeerSandboxed,
  isSupervisorProcess,
  listActiveSupervisedPeers,
  parsePeerSandboxResources,
  peerRuntimeIcon,
  pickSupervisionRecord,
  readActiveSpawnReservations,
  readActiveSpawnWaiters,
  supervisionRecordMatchesRow,
  type ActiveSupervisedPeer,
  type PeerSandboxResources,
  type PendingPeerWaitMetadata,
  type RegistryRow,
  type SpawnSlotReservation,
  type SpawnSlotWaiter,
  type SupervisionRecord,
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

/** One row per peer: name, project, ids, and the live state that makes the list worth reading. */
export function formatPeerTable(rows: RegistryRow[]): string {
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
      const sessionPart = row.comsSessionId ? ` id:${sanitizePeerText(row.comsSessionId, 64)}` : "";
      const modelLabel = row.provider && row.model
        ? `${row.provider}/${row.model}`
        : (row.model || "");
      const modelPart = modelLabel ? ` model:${sanitizePeerText(modelLabel, 64)}` : "";
      const purposeClean = row.purpose ? sanitizePeerText(row.purpose, 120) : "";
      const purposePart = purposeClean ? ` · ${purposeClean}` : "";
      const workloadPart = row.workload ? formatWorkloadSuffix(row.workload) : "";
      // #1084: peer-supplied text is sanitized before it reaches a terminal.
      return `● ${sanitizePeerText(row.name, 40)} · ${sanitizePeerText(row.project, 40)} (${state}${queue}${ctx}${pid}${runtime})${workloadPart}${sessionPart}${modelPart} — ${sanitizePeerText(row.cwd, 120) || "?"}${purposePart}`;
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
  records: Array<{ cname?: string; project?: string; pid?: number; childPid?: number | null }>,
): Set<string> {
  const keys = new Set<string>();
  for (const record of records) {
    if (typeof record?.cname !== "string" || !record.cname) continue;
    // pid 0 is not a process: a record without a real supervisor pid is not killable.
    if (!Number.isInteger(record?.pid) || (record?.pid ?? 0) <= 0) continue;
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
  reason: "supervisor" | "peer" | "not-supervised" | "stale-record" | "ambiguous";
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
  records: Array<{ cname?: string; project?: string; pid?: number; childPid?: number | null; container?: string | null; stoppedAt?: string; exitedAt?: string; failedAt?: string }>;
  request: { name?: string | null; project?: string | null; all?: boolean | null };
  isAlive: (row: RegistryRow) => boolean;
  /** Disconnected/orphaned supervisors or containers verified outside `pi-ws-server` (#1921). */
  orphans?: readonly DiscoveredOrphanPeer[];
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

  args.logger?.debug("coms_kill_plan_scope", {
    project: requestedProject || "<none>",
    everyProject,
    rows: scope.length,
    orphans: orphanByKey.size,
  });

  // Two peers sharing a name across projects (live or orphaned): refusing beats stopping the wrong one.
  if (!args.request.all && name && everyProject) {
    const matchedProjects = new Set<string>();
    for (const row of candidates) matchedProjects.add(row.project);
    for (const orphan of orphanByKey.values()) matchedProjects.add(orphan.project);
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

        // A retired record is leftover bookkeeping, not a reason to leave a LIVE peer running.
        if (record.stoppedAt || record.exitedAt || record.failedAt) {
          entry = {
            name: row.name,
            project: row.project,
            signalPid: isContainerized ? null : (row.pid ?? null),
            ...(verifiedContainer ? { container: verifiedContainer } : {}),
            reason: "peer",
          };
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
    if (existing && (existing.reason === "supervisor" || existing.reason === "peer")) {
      if (!existing.container && orphan.container) {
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

/** Validate a `--provider` or `--model` CLI token (non-empty, no control chars, whitespace, or leading `-`). */
export function isValidPeerModelToken(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(value) && !value.startsWith("-");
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
): string {
  if (livePeers.length === 0 && stoppedPeers.length === 0 && events.length === 0) {
    return emptyMessage;
  }
  const lines: string[] = [];
  if (livePeers.length > 0) {
    lines.push(formatPeerTable([...livePeers]));
  }
  if (stoppedPeers.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Recently stopped supervised peer(s) (${stoppedPeers.length}):`);
    for (const row of stoppedPeers) {
      const container = row.container?.trim() || "";
      const runtime = isPeerSandboxed(row)
        ? (container ? ` 🐳 ${sanitizePeerText(container, 48)}` : " 🐳")
        : " 💻";
      const sessionHint = row.piSessionId ? " [session]" : "";
      lines.push(
        `○ ${sanitizePeerText(row.name, 40)} · ${sanitizePeerText(row.project, 40)} (stopped${runtime}${sessionHint}) — ${sanitizePeerText(row.cwd, 120) || "?"}`,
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
}

export interface PendingPeerWaitRequest {
  name?: string | null;
  project?: string | null;
  cwd?: string | null;
  model?: string | null;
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
  const cwd = entry.cwd ? sanitizePeerText(entry.cwd.trim(), 120) : "";
  if (project) details.push(`project: ${project}`);
  if (model) details.push(`model: ${model}`);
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
  getPeersDir: () => string;
  getSessionId?: () => string | null;
  checkCapacity: () => PeerSlotCapacitySnapshot;
  onSlotAvailable: (event: PeerSlotAvailableEvent) => void;
  onWaitlistChanged?: (waiting: boolean) => void;
  debounceMs?: number;
  pollIntervalMs?: number;
  entryTtlMs?: number;
  now?: () => number;
  maxPendingNames?: number;
  watchDir?: typeof fs.watch;
  logger?: {
    debug: (msg: string, data?: unknown) => void;
    info: (msg: string, data?: unknown) => void;
    warn: (msg: string, data?: unknown) => void;
  };
}

export interface PeerSlotWaitlist {
  tagWaiting: (request?: string | PendingPeerWaitRequest | null) => boolean;
  markSpawnSucceeded: (spawnedName?: string | null, project?: string | null) => PendingPeerWaitEntry | null;
  syncPeersDir: () => void;
  scheduleCheck: (reason: string) => void;
  checkNow: (reason: string) => boolean;
  clear: () => void;
  dispose: () => void;
  isWaiting: () => boolean;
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
  const key = `${project}::${name}`;
  return {
    key,
    entry: {
      name,
      ...(project ? { project } : {}),
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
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
  };
}

/**
 * Per-session peer-slot waitlist (#1832).
 *
 * Activated ONLY when `coms_peer_spawn` hits `coms_max_concurrent_peers`:
 * - deduplicates repeated failed spawn requests from the same session (bounded cap + TTL expiry),
 * - preserves sanitized `name`, `project`, `cwd`, and `model` metadata for each blocked spawn,
 * - atomically writes a `.waiter-<token>.waiter` marker (temp file + rename, zero secrets/prompts)
 *   in `peersDir` so `/api/peers` and PiDash reflect waiting sessions across processes,
 * - watches `peersDir` with a debounced `fs.watch` + `unref()`'d fallback poll so peer exits/kills
 *   in this OR any other Pi session trigger a single automatic follow-up notification, and
 * - stops all watchers/timers and removes the marker when empty, expired, cleared, or disposed.
 */
export function createPeerSlotWaitlist(options: PeerSlotWaitlistOptions): PeerSlotWaitlist {
  const debounceMs = Math.max(0, options.debounceMs ?? SLOT_WAITLIST_DEBOUNCE_MS);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? SLOT_WAITLIST_POLL_MS);
  const entryTtlMs = Math.max(1, options.entryTtlMs ?? SLOT_WAITLIST_TTL_MS);
  const nowFn = options.now ?? (() => Date.now());
  const maxPendingNames = Math.max(1, options.maxPendingNames ?? MAX_WAITLIST_PENDING_NAMES);
  const watchDirFn = options.watchDir ?? fs.watch;
  const logger = options.logger ?? log;

  const waiterToken = randomUUID();
  const pendingEntries = new Map<string, PendingPeerWaitEntry>();
  let waiting = false;
  let disposed = false;
  let checking = false;
  let watcher: fs.FSWatcher | null = null;
  let watchedPeersDir: string | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let waiterFilePath: string | null = null;
  let waiterCreatedAt: string | null = null;
  let waiterSessionId: string | null = null;

  const removeWaiterMarker = (): void => {
    waiterCreatedAt = null;
    waiterSessionId = null;
    if (!waiterFilePath) return;
    const target = waiterFilePath;
    waiterFilePath = null;
    try {
      fs.unlinkSync(target);
    } catch {
      /* already cleaned up */
    }
  };

  const writeWaiterMarker = (peersDir: string, pruneStale: boolean): boolean => {
    const expectedPath = path.join(peersDir, `.waiter-${waiterToken}.waiter`);
    const prevPath = waiterFilePath && waiterFilePath !== expectedPath ? waiterFilePath : null;
    const tmpPath = path.join(peersDir, `.waiter-${waiterToken}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      fs.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
      if (pruneStale) {
        readActiveSpawnWaiters(peersDir, { prune: true });
      }
      if (!waiterCreatedAt) {
        waiterCreatedAt = new Date(nowFn()).toISOString();
      }
      const sessionId = waiterSessionId ?? sanitizePeerText((options.getSessionId?.() ?? "").trim(), 128);
      if (sessionId) waiterSessionId = sessionId;
      const payload = JSON.stringify({
        token: waiterToken,
        ownerPid: process.pid,
        ...(waiterSessionId ? { sessionId: waiterSessionId } : {}),
        createdAt: waiterCreatedAt,
        pending: [...pendingEntries.values()].map(toPublicPendingMetadata),
      });
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      fs.renameSync(tmpPath, expectedPath);
      waiterFilePath = expectedPath;
      if (prevPath) {
        try { fs.unlinkSync(prevPath); } catch { /* ignore */ }
      }
      return true;
    } catch (err: unknown) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      logger.warn("coms_peer_slot_waiter_marker_write_failed", {
        peersDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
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
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
      watcher = null;
      watchedPeersDir = null;
    }
  };

  const clearInternal = (emitChange: boolean): void => {
    const wasWaiting = waiting;
    waiting = false;
    pendingEntries.clear();
    stopHandles();
    removeWaiterMarker();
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
      writeWaiterMarker(options.getPeersDir(), false);
    }
    return false;
  };

  const scheduleCheck = (reason: string): void => {
    if (disposed || !waiting) return;
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkNow(reason);
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const startHandles = (peersDir: string): void => {
    if (watcher && watchedPeersDir !== peersDir) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
      watchedPeersDir = null;
    }
    if (!watcher) {
      try {
        fs.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
        const w = watchDirFn(peersDir, (_eventType, filename) => {
          const name = typeof filename === "string" ? filename : "";
          if (name.startsWith(".waiter-") || name === ".spawn-cap.lock") return;
          scheduleCheck("peers_dir_watch");
        });
        w.on?.("error", (err: unknown) => {
          logger.warn("coms_peer_slot_waitlist_watch_error", {
            peersDir,
            error: err instanceof Error ? err.message : String(err),
          });
          if (watcher === w) {
            try { w.close(); } catch { /* ignore */ }
            watcher = null;
            watchedPeersDir = null;
          }
        });
        w.unref?.();
        watcher = w;
        watchedPeersDir = peersDir;
      } catch (err: unknown) {
        logger.warn("coms_peer_slot_waitlist_watch_failed", {
          peersDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        checkNow("poll");
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  };

  const checkNow = (reason: string): boolean => {
    if (disposed || !waiting || checking) return false;
    if (pruneExpiredEntries()) return false;
    const currentPeersDir = options.getPeersDir();
    const expectedMarkerPath = path.join(currentPeersDir, `.waiter-${waiterToken}.waiter`);
    if (waiterFilePath !== expectedMarkerPath) {
      writeWaiterMarker(currentPeersDir, false);
    }
    if (watchedPeersDir !== currentPeersDir) {
      startHandles(currentPeersDir);
    }
    checking = true;
    let cap: PeerSlotCapacitySnapshot;
    try {
      cap = options.checkCapacity();
    } catch (err: unknown) {
      checking = false;
      logger.warn("coms_peer_slot_waitlist_check_failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    if (!cap.available) {
      checking = false;
      return false;
    }

    const pendingRequests = [...pendingEntries.values()].map(toPublicPendingMetadata);
    const names = pendingRequests.map((p) => p.name);
    const message = formatPeerSlotAvailableMessage({
      activeCount: cap.activeCount,
      maxPeers: cap.maxPeers,
      pendingRequests,
    });

    // Clear waitlist and stop all handles BEFORE notifying so notifications fire strictly once.
    clearInternal(true);
    checking = false;

    logger.info("coms_peer_slot_available_notified", {
      reason,
      activeCount: cap.activeCount,
      maxPeers: cap.maxPeers,
      pendingNames: names,
    });
    try {
      options.onSlotAvailable({
        activeCount: cap.activeCount,
        maxPeers: cap.maxPeers,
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
    const peersDir = options.getPeersDir();
    writeWaiterMarker(peersDir, !wasWaiting);
    startHandles(peersDir);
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
      // Guard against a slot freeing between cap rejection and fs.watch startup.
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
      writeWaiterMarker(options.getPeersDir(), false);
    }
    return removed;
  };

  const syncPeersDir = (): void => {
    if (disposed || !waiting) return;
    const peersDir = options.getPeersDir();
    writeWaiterMarker(peersDir, false);
    startHandles(peersDir);
    scheduleCheck("peers_dir_changed");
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
    syncPeersDir,
    scheduleCheck,
    checkNow,
    clear,
    dispose,
    isWaiting: () => waiting,
    getPendingNames: () => [...pendingEntries.values()].map((e) => e.name),
    getPendingRequests: () => [...pendingEntries.values()].map(toPublicPendingMetadata),
    hasActiveHandles: () => Boolean(watcher || debounceTimer || pollTimer),
  };
}
