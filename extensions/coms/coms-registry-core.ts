/**
 * coms-registry-core.ts — Pure, zero-TUI types and helpers shared between
 * `coms-registry.ts`, `coms-peers.ts`, and standalone daemons (`scripts/pidash-server.ts`).
 *
 * MUST NOT import any TUI, overlay, or `@earendil-works/pi-*` runtime module so
 * standalone daemons launched via `jiti-cli.mjs` from npm-installed packages
 * never fail with missing `@earendil-works/pi-tui`.
 */

import * as fs from "node:fs";

/** Prefix identifying a peer whose COMS transport runs over `pi-ws-server` instead of a local UDS socket. */
export const WS_HUB_ENDPOINT_PREFIX = "ws-hub://";

export function isWsHubEndpoint(endpoint: unknown): endpoint is string {
  return typeof endpoint === "string" && endpoint.startsWith(WS_HUB_ENDPOINT_PREFIX) && endpoint.length > WS_HUB_ENDPOINT_PREFIX.length;
}

export function extractWsHubSessionId(endpoint: string): string | null {
  if (!isWsHubEndpoint(endpoint)) return null;
  return endpoint.slice(WS_HUB_ENDPOINT_PREFIX.length);
}

export interface PeerWorkloadCounts {
  agents: number;
  tasks: number;
  crons: number;
}

/** Effective container resource limits persisted for a rootless Podman COMS peer (#1562). */
export interface PeerSandboxResources {
  cpus: number;
  memory: string;
  pidsLimit: number;
}

export interface RegistryRow {
  /** Project namespace (the registry directory name). */
  project: string;
  name: string;
  pid: number | null;
  cwd: string;
  purpose: string;
  provider?: string | null;
  model?: string;
  /** Requested provider from host supervision metadata when spawned with `--provider`. */
  requestedProvider?: string | null;
  /** Requested model from host supervision metadata when spawned with `--model`. */
  requestedModel?: string | null;
  endpoint: string;
  /** Heartbeat-refreshed live state — the closest thing to "watching" a headless peer. */
  busy: boolean;
  queueDepth: number | null;
  contextUsedPct: number | null;
  startedAt: string | null;
  heartbeatAt: string | null;
  /** Who activated coms in this session: `user` (slash command) or `agent` (coms_start tool). */
  origin?: string | null;
  /** Who spawned this peer as a process, from the supervisor's record, which is the more
   *  authoritative answer when both exist. */
  createdBy?: string | null;
  /** Pi session id recorded in the registry or supervisor metadata (used by `r` revive to resume session). */
  piSessionId?: string | null;
  /** True for recently stopped supervised peers shown in `/coms` for `r` revive. */
  stopped?: boolean;
  /** ISO timestamp when a stopped supervised peer exited/stopped. */
  stoppedAt?: string | null;
  /** Exit code of a stopped supervised peer when known. */
  exitCode?: number | null;
  /** #1083: the peer's own active counts. `null`/absent = not reported = `unknown`, never 0. */
  workload?: PeerWorkloadCounts | null;
  /** #1512: rootless Podman container name when running inside a sandbox container. */
  container?: string | null;
  /** #1512: real host PID (`State.Pid`) for a containerized peer when known. */
  hostPid?: number | null;
  /** #1512: recorded sandbox runtime mode (`"off"` | `"podman"`) for stopped-peer revive fidelity. */
  sandbox?: "off" | "podman" | null;
  /** #1562: effective Podman sandbox container resource limits when known. */
  resources?: PeerSandboxResources | null;
  /** #1488 / #1770: per-launch supervisor instance UUID (`PI_COMS_INSTANCE_ID`) for exact launch matching. */
  instanceId?: string | null;
  /** Wire COMS session id (`entry.coms_session_id`) for unambiguous `coms_send` addressing. */
  comsSessionId?: string | null;
  /** Authoritative machine name/alias reported by `pi-ws-server`. */
  machine?: string | null;
  /** True when the peer is connected from a registered remote machine. */
  remote?: boolean;
  /** True when the peer was started with `--explicit` (hidden from default `coms_peers` unless `include_explicit=true`). */
  explicit?: boolean;
}

/** Shape of a supervisor state JSON written to `~/.pi/coms/peers/<cname>@<project>.json`. */
export interface SupervisionRecord {
  cname?: string;
  project?: string;
  cwd?: string;
  /** Original host source checkout/worktree path for Podman sandbox peers (#1772). */
  sourceCwd?: string;
  /** The host's Pi folder that a remote peer got its files from. */
  sourceAgentDir?: string;
  purpose?: string;
  provider?: string | null;
  model?: string | null;
  instanceId?: string | null;
  pid?: number;
  childPid?: number | null;
  container?: string | null;
  containerId?: string | null;
  image?: string | null;
  sandbox?: string | null;
  resources?: PeerSandboxResources | null;
  session?: string | null;
  piSessionId?: string | null;
  createdBy?: string | null;
  /** PiDash sessionId of the parent LLM session that spawned this peer (#1527). */
  parentSessionId?: string | null;
  /** True when spawned onto a remote machine via `coms_peer_spawn(machine=...)` (#1895). */
  remote?: boolean;
  /** Configured remote machine alias (`remote_machines[].alias`). */
  machine?: string | null;
  /** Runtime backend on the remote machine (`"podman"`). */
  remoteBackend?: "podman" | null;
  /** Rex block ID on the remote Rex server (#1928). */
  rexBlockId?: string | null;
  /** Supervisor/container PID on the remote machine when known. */
  remotePid?: number | null;
  /** Workspace directory path on the remote machine. */
  remoteWorkspace?: string | null;
  /** Bind-mounted agent directory on the remote machine (used to refresh ws-hub-endpoint.json on loopback hub restart). */
  remoteAgentDir?: string | null;
  /** True when spawned via loopback `rex forward share` so `pi-ws-server` recreates the scoped forward on startup. */
  usedRexForward?: boolean;
  /** Hub token ID minted for this remote peer (revoked on kill). */
  wsTokenId?: string | null;
  /** Copyable `ssh -F /dev/null` attach command for this remote peer. */
  attachCommand?: string | null;
  startedAt?: string;
  stoppedAt?: string;
  exitedAt?: string;
  failedAt?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  shutdownMode?: string | null;
  failure?: string;
}

/**
 * Whether a peer is actively doing work for display/summary purposes (#1509).
 *
 * When a peer spawns an async subagent and ends its turn, its raw `busy` flag
 * flips to `false` so inbound COMS messages can still be delivered, while
 * `workload.agents` remains `> 0`. Display headers, badges, and `/api/peers`
 * summary counts treat either an active turn (`busy`) or running async
 * subagents (`workload.agents > 0`) as busy; protocol-level queue/delivery
 * logic continues checking the raw `busy` flag.
 */
export function isPeerBusy(
  peer: {
    busy?: boolean | null;
    workload?: { agents?: number | null; tasks?: number | null; crons?: number | null } | null;
  } | null | undefined,
): boolean {
  if (!peer) return false;
  const agents = peer.workload?.agents;
  return Boolean(peer.busy) || (typeof agents === "number" && Number.isFinite(agents) && agents > 0);
}

/** Whether a peer runs inside a rootless Podman sandbox container (#1547). */
export function isPeerSandboxed(
  peer: { container?: string | null; sandbox?: string | null } | null | undefined,
): boolean {
  if (!peer) return false;
  return (typeof peer.container === "string" && peer.container.trim().length > 0) || peer.sandbox === "podman";
}

/** Single-glyph runtime icon for a peer: Podman sandbox (`🐳`) vs native host (`💻`) (#1547). */
export function peerRuntimeIcon(
  peer: { container?: string | null; sandbox?: string | null } | null | undefined,
): "🐳" | "💻" {
  return isPeerSandboxed(peer) ? "🐳" : "💻";
}

/** A peer is live only while it keeps writing its heartbeat.
 *
 *  `kill -0` alone is not enough: a crashed peer's pid can be reused by an unrelated process, and a
 *  leftover record would then look alive forever. The heartbeat is refreshed while the peer runs,
 *  so an old one means the peer is gone even if the socket file was never unlinked. */
export function isFreshHeartbeat(
  heartbeatAt: string | null | undefined,
  now: number,
  maxAgeMs = 120_000,
): boolean {
  if (!heartbeatAt) return false;
  const parsed = Date.parse(heartbeatAt);
  if (Number.isNaN(parsed)) return false;
  return now - parsed <= maxAgeMs;
}

/** The supervision record that belongs to THIS peer instance.
 *
 *  Records outlive the peer and accumulate per name+project, so "the first match" would label a new
 *  peer with an old creator. The live record whose child is this pid wins; otherwise the newest
 *  non-retired one; otherwise nothing — a retired record describes a peer that is gone. */
export function pickSupervisionRecord<
  T extends {
    cname?: string;
    project?: string;
    instanceId?: string | null;
    childPid?: number | null;
    startedAt?: string;
    stoppedAt?: string;
    exitedAt?: string;
    failedAt?: string;
  },
>(
  records: T[],
  row: Pick<RegistryRow, "name" | "project" | "pid" | "instanceId">,
): T | null {
  const same = records.filter((r) => r?.cname === row.name && (r?.project ?? "default") === row.project);
  const live = same.filter((r) => !r.stoppedAt && !r.exitedAt && !r.failedAt);
  const rowInst = typeof row.instanceId === "string" && row.instanceId.trim() ? row.instanceId.trim() : null;
  if (rowInst) {
    const byInst = live.find((r) => typeof r.instanceId === "string" && r.instanceId.trim() === rowInst);
    if (byInst) return byInst;
  }
  const exact = live.find((r) => typeof row.pid === "number" && r.childPid === row.pid);
  if (exact) return exact;
  if (live.length === 0) return null;
  return live.sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")))[0];
}

/**
 * Verify that an unretired supervision record belongs to THIS exact live peer launch (#1770).
 * Prefers `instanceId` when both sides carry it, rejects PID/container contradictions even when
 * a new peer resumes the same Pi session, and requires a live supervisor process for session-only matches.
 */
export function supervisionRecordMatchesRow(
  record: Pick<
    SupervisionRecord,
    "pid" | "childPid" | "container" | "instanceId" | "piSessionId" | "session" | "stoppedAt" | "exitedAt" | "failedAt"
  > | null | undefined,
  row: Pick<RegistryRow, "pid" | "hostPid" | "container" | "instanceId" | "piSessionId">,
  options: { isSupervisorAlive?: (pid: number) => boolean } = {},
): boolean {
  if (!record) return false;
  if (record.stoppedAt || record.exitedAt || record.failedAt) return false;

  const recInst = typeof record.instanceId === "string" && record.instanceId.trim() ? record.instanceId.trim() : null;
  const rowInst = typeof row.instanceId === "string" && row.instanceId.trim() ? row.instanceId.trim() : null;
  if (recInst && rowInst) {
    return recInst === rowInst;
  }

  const recContainer = typeof record.container === "string" && record.container.trim() ? record.container.trim() : null;
  const rowContainer = typeof row.container === "string" && row.container.trim() ? row.container.trim() : null;
  if (recContainer && rowContainer && recContainer !== rowContainer) return false;

  const recChildPid =
    typeof record.childPid === "number" && Number.isInteger(record.childPid) && record.childPid > 0
      ? record.childPid
      : null;
  const rowHostPid =
    typeof row.hostPid === "number" && Number.isInteger(row.hostPid) && row.hostPid > 0 ? row.hostPid : null;
  const rowPid = typeof row.pid === "number" && Number.isInteger(row.pid) && row.pid > 0 ? row.pid : null;

  if (recChildPid !== null) {
    if (rowHostPid !== null && recChildPid !== rowHostPid) return false;
    if (!rowContainer && rowPid !== null && recChildPid !== rowPid) return false;
    if (recChildPid === rowHostPid || recChildPid === rowPid) return true;
  }

  if (recContainer && rowContainer && recContainer === rowContainer) {
    // Container names are deterministic per project::name, so reject records whose supervisor PID is dead
    // when a supervisor PID was recorded and instanceId could not confirm ownership.
    if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
      const checkAlive = options.isSupervisorAlive ?? isSupervisorProcess;
      return checkAlive(record.pid);
    }
    return true;
  }

  // Never fall through to session-ID matching when one side is containerized and the other is native.
  if ((recContainer && !rowContainer) || (!recContainer && rowContainer)) return false;

  const rowSession = typeof row.piSessionId === "string" && row.piSessionId.trim() ? row.piSessionId.trim() : null;
  if (rowSession && (record.piSessionId === rowSession || record.session === rowSession)) {
    // Never attribute a stale crashed supervisor's record via resumed session ID alone.
    if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
      const checkAlive = options.isSupervisorAlive ?? isSupervisorProcess;
      return checkAlive(record.pid);
    }
    return recChildPid === null;
  }

  return false;
}

const PEER_SANDBOX_MEMORY_RE = /^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$/i;

/** Validate and extract `{ cpus, memory, pidsLimit }` from a persisted supervision record (#1562). */
export function parsePeerSandboxResources(raw: unknown): PeerSandboxResources | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const cpus = r.cpus;
  const memoryRaw = typeof r.memory === "string" ? r.memory.trim() : "";
  const memMatch = PEER_SANDBOX_MEMORY_RE.exec(memoryRaw);
  const pidsLimit = r.pidsLimit;
  if (
    typeof cpus !== "number" ||
    !Number.isInteger(cpus) ||
    cpus < 1 ||
    !memMatch ||
    typeof pidsLimit !== "number" ||
    !Number.isInteger(pidsLimit) ||
    pidsLimit < 1
  ) {
    return null;
  }
  return { cpus, memory: `${memMatch[1]}${memMatch[2][0].toLowerCase()}`, pidsLimit };
}

export interface ActiveSupervisedPeer {
  name: string;
  project: string;
  pid: number | null;
  container: string | null;
  /** Target machine: `"local"` (or omitted for legacy callers) or remote machine alias. */
  machine?: string | null;
  remote?: boolean;
}

export interface SpawnSlotReservation {
  name: string;
  project: string;
  /** Target machine: `"local"` (default when absent) or remote machine alias. */
  machine?: string;
  ownerPid?: number | null;
  ownerSessionId?: string | null;
  token: string;
  createdAt: string;
  expiresAt?: number;
}

/**
 * Verify that `pid` is actually a live `coms-peer-supervisor.mjs` process.
 * Guards against PID reuse on crashed supervisors so neither kill dispatch nor
 * `coms_max_concurrent_peers` / PiDash `/api/peers` miscount unrelated processes.
 */
export function isSupervisorProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const procPath = `/proc/${pid}/cmdline`;
    if (fs.existsSync(procPath)) {
      const cmdline = fs.readFileSync(procPath, "utf8").replace(/\0/g, " ");
      return cmdline.includes("coms-peer-supervisor.mjs");
    }
  } catch {
    return false;
  }
  // On non-Linux hosts without /proc, check process existence conservatively.
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export interface PendingPeerWaitMetadata {
  name: string;
  project?: string;
  cwd?: string;
  model?: string;
  /** Explicit pinned target (`"local"` or remote alias); omitted when unpinned (any eligible pool). */
  machine?: string;
}

export interface SpawnSlotWaiter {
  token: string;
  ownerPid?: number | null;
  ownerSessionId?: string | null;
  sessionId?: string | null;
  createdAt: string;
  expiresAt?: number;
  pending: PendingPeerWaitMetadata[];
}

/**
 * List currently live supervised COMS peers across all projects (#1562).
 *
 * Interactive user TUI sessions never have supervision records in `pi-ws-server`,
 * so counting from verified live supervision records (verified supervisor process or matching
 * live registry row) enforces `coms_max_concurrent_peers` without ever counting user TUI sessions.
 */
export function listActiveSupervisedPeers(
  records: readonly SupervisionRecord[],
  liveRows: readonly Pick<RegistryRow, "project" | "name" | "pid" | "hostPid" | "container" | "piSessionId" | "machine" | "remote">[] = [],
  options: {
    isSupervisorAlive?: (pid: number) => boolean;
  } = {},
): ActiveSupervisedPeer[] {
  const isSupervisorAlive = options.isSupervisorAlive ?? isSupervisorProcess;
  const liveByKey = new Map<string, Pick<RegistryRow, "project" | "name" | "pid" | "hostPid" | "container" | "piSessionId" | "machine" | "remote">>();
  for (const row of liveRows) {
    liveByKey.set(`${row.project}::${row.name}`, row);
  }

  const active = new Map<string, ActiveSupervisedPeer>();
  for (const rec of records) {
    const name = typeof rec?.cname === "string" ? rec.cname.trim() : "";
    if (!name) continue;
    const project = typeof rec.project === "string" && rec.project.trim() ? rec.project.trim() : "default";
    const key = `${project}::${name}`;
    if (active.has(key)) continue;

    const retired = Boolean(rec.stoppedAt || rec.exitedAt || rec.failedAt);
    const recContainer = typeof rec.container === "string" && rec.container.trim() ? rec.container.trim() : null;
    const liveRow = liveByKey.get(key);
    const isRemote = liveRow?.remote === true || rec.remote === true;
    const machine = isRemote
      ? ((typeof liveRow?.machine === "string" && liveRow.machine.trim()) ||
         (typeof rec.machine === "string" && rec.machine.trim()) ||
         "local")
      : "local";

    if (liveRow) {
      const rowContainer = typeof liveRow.container === "string" && liveRow.container.trim() ? liveRow.container.trim() : null;
      const matchesInstance =
        (rowContainer !== null && recContainer === rowContainer) ||
        (typeof rec.childPid === "number" &&
          Number.isInteger(rec.childPid) &&
          rec.childPid > 0 &&
          (rec.childPid === liveRow.pid || rec.childPid === liveRow.hostPid)) ||
        (typeof liveRow.piSessionId === "string" &&
          liveRow.piSessionId.trim().length > 0 &&
          (rec.piSessionId === liveRow.piSessionId || rec.session === liveRow.piSessionId)) ||
        (rec.remote === true &&
          !retired &&
          liveRow.remote === true &&
          (!rec.machine || !liveRow.machine || rec.machine === liveRow.machine));
      if (matchesInstance || (!retired && Number.isInteger(rec.pid) && (rec.pid as number) > 0 && isSupervisorAlive(rec.pid as number))) {
        active.set(key, {
          name,
          project,
          pid: typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null,
          container: rowContainer ?? recContainer,
          machine,
          ...(isRemote ? { remote: true } : {}),
        });
        continue;
      }
    }

    if (!retired && typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 && isSupervisorAlive(rec.pid)) {
      active.set(key, {
        name,
        project,
        pid: rec.pid,
        container: recContainer,
        machine,
        ...(isRemote ? { remote: true } : {}),
      });
    }
  }

  return [...active.values()].sort((a, b) =>
    a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project),
  );
}

/** Format an actionable error message when `pi-ws-server` rejects a bearer token with HTTP 401/403. */
export function formatWsHubAuthError(status: number, serverError?: string): string {
  const detail =
    typeof serverError === "string" && serverError.trim()
      ? serverError.trim()
      : status === 403
        ? "Forbidden"
        : "Unauthorized";
  return `pi-ws-server rejected bearer token (HTTP ${status}): ${detail} — check pi_ws_remote_token / PI_WS_TOKEN`;
}

/** Typed auth error raised when `pi-ws-server` responds with HTTP 401/403 (distinct from hub-not-running). */
export class WsHubHttpAuthError extends Error {
  readonly status: number;
  readonly serverError: string;

  constructor(status: number, serverError?: string) {
    const detail =
      typeof serverError === "string" && serverError.trim()
        ? serverError.trim()
        : status === 403
          ? "Forbidden"
          : "Unauthorized";
    super(formatWsHubAuthError(status, detail));
    this.name = "WsHubHttpAuthError";
    this.status = status;
    this.serverError = detail;
  }
}

/** The folder name of a project id: `home__dev__shop` is the path `/home/dev/shop` and shows as "shop". */
export function projectDisplayName(project: string): string {
  return project.split("__").filter(Boolean).at(-1) ?? project;
}

/** Like projectDisplayName, with as many parent folders as it takes to tell these projects apart: "team-a/shop". */
export function projectNameAmong(project: string, projects: Iterable<string>): string {
  const parts = project.split("__").filter(Boolean);
  const others = [...new Set(projects)].filter((other) => other !== project).map((other) => other.split("__").filter(Boolean));
  let depth = 1;
  while (depth < parts.length && others.some((other) => other.slice(-depth).join("/") === parts.slice(-depth).join("/"))) depth++;
  return parts.slice(-depth).join("/") || project;
}
