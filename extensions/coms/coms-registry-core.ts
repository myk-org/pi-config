/**
 * coms-registry-core.ts — Pure, zero-TUI types and helpers shared between
 * `coms-registry.ts`, `coms-peers.ts`, and standalone daemons (`scripts/pidash-server.ts`).
 *
 * MUST NOT import any TUI, overlay, or `@earendil-works/pi-*` runtime module so
 * standalone daemons launched via `jiti-cli.mjs` from npm-installed packages
 * never fail with missing `@earendil-works/pi-tui`.
 */

import * as fs from "node:fs";
import * as path from "node:path";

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
  /** Backend used on the remote machine (`"podman"` | `"native"`). */
  remoteBackend?: "podman" | "native" | null;
  /** Transport used to launch & supervise this remote peer (`"ssh"` | `"rex"`). */
  remoteTransport?: "ssh" | "rex" | null;
  /** Rex block ID on the remote Rex server when `remoteTransport === "rex"`. */
  rexBlockId?: string | null;
  /** Supervisor/container PID on the remote machine when known. */
  remotePid?: number | null;
  /** Workspace directory path on the remote machine. */
  remoteWorkspace?: string | null;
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
}

export interface SpawnSlotReservation {
  name: string;
  project: string;
  ownerPid: number;
  token: string;
  createdAt: string;
  filePath?: string;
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

function defaultIsOwnerPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Read active cross-process spawn slot reservations (`.slot-*.slot`) from `peersDir` (#1562).
 *
 * Reservations are written atomically under `.spawn-cap.lock` so simultaneous spawns from
 * separate Pi sessions share one machine-wide cap. Slots stay active until the supervisor's
 * live record appears in `activeKeys` or the owning spawner PID exits (never an arbitrary
 * fixed timeout that could expire mid-Podman workspace clone).
 *
 * Set `prune: true` ONLY on mutating spawn paths (keep `prune: false` for read-only `/api/peers`).
 */
export function readActiveSpawnReservations(
  peersDir: string,
  activeKeys: ReadonlySet<string> = new Set(),
  options: {
    prune?: boolean;
    isOwnerAlive?: (pid: number) => boolean;
  } = {},
): SpawnSlotReservation[] {
  const isOwnerAlive = options.isOwnerAlive ?? defaultIsOwnerPidAlive;
  const prune = options.prune === true;
  let files: string[];
  try {
    files = fs.readdirSync(peersDir);
  } catch {
    return [];
  }
  const byKey = new Map<string, SpawnSlotReservation>();
  for (const file of files) {
    if (!file.startsWith(".slot-") || !file.endsWith(".slot")) continue;
    const filePath = path.join(peersDir, file);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      if (prune) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      continue;
    }
    const name = typeof parsed?.name === "string" ? parsed.name.trim() : "";
    const project = typeof parsed?.project === "string" && parsed.project.trim() ? parsed.project.trim() : "default";
    const ownerPid = typeof parsed?.ownerPid === "number" ? parsed.ownerPid : 0;
    const token = typeof parsed?.token === "string" ? parsed.token : "";
    const createdAt = typeof parsed?.createdAt === "string" ? parsed.createdAt : "";
    const key = `${project}::${name}`;
    const deadOwner = !Number.isInteger(ownerPid) || ownerPid <= 0 || !isOwnerAlive(ownerPid);
    const superseded = !name || activeKeys.has(key);
    if (deadOwner || superseded) {
      if (prune) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      continue;
    }
    if (!byKey.has(key)) {
      byKey.set(key, { name, project, ownerPid, token, createdAt, filePath });
    }
  }
  return [...byKey.values()];
}

export interface PendingPeerWaitMetadata {
  name: string;
  project?: string;
  cwd?: string;
  model?: string;
}

export interface SpawnSlotWaiter {
  token: string;
  ownerPid: number;
  sessionId?: string;
  createdAt: string;
  pending: PendingPeerWaitMetadata[];
  filePath?: string;
}

const MAX_WAITER_MARKER_PENDING = 16;

function sanitizeWaiterField(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, maxLen);
}

/**
 * Read active cross-process peer-slot waitlist markers (`.waiter-*.waiter`) from `peersDir` (#1832).
 *
 * Markers store only `{ token, ownerPid, createdAt, pending: [{ name, project?, cwd?, model? }] }`
 * (never prompts or secrets) so read-only `/api/peers` and PiDash can report waiting session
 * counts across Pi processes while ignoring dead PIDs. Set `prune: true` ONLY on mutating paths
 * (keep `prune: false` for read-only `/api/peers`).
 */
export function readActiveSpawnWaiters(
  peersDir: string,
  options: {
    prune?: boolean;
    isOwnerAlive?: (pid: number) => boolean;
  } = {},
): SpawnSlotWaiter[] {
  const isOwnerAlive = options.isOwnerAlive ?? defaultIsOwnerPidAlive;
  const prune = options.prune === true;
  let files: string[];
  try {
    files = fs.readdirSync(peersDir);
  } catch {
    return [];
  }
  const byToken = new Map<string, SpawnSlotWaiter>();
  for (const file of files) {
    if (!file.startsWith(".waiter-") || !file.endsWith(".waiter")) continue;
    const filePath = path.join(peersDir, file);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      if (prune) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      continue;
    }
    const token = typeof parsed?.token === "string" && parsed.token.trim() ? parsed.token.trim() : file;
    const ownerPid = typeof parsed?.ownerPid === "number" ? parsed.ownerPid : 0;
    const sessionId = sanitizeWaiterField(parsed?.sessionId, 128);
    const createdAt = typeof parsed?.createdAt === "string" ? parsed.createdAt : "";
    const deadOwner = !Number.isInteger(ownerPid) || ownerPid <= 0 || !isOwnerAlive(ownerPid);
    if (deadOwner) {
      if (prune) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      continue;
    }
    const rawPending = Array.isArray(parsed?.pending) ? parsed.pending : [];
    const pending: PendingPeerWaitMetadata[] = [];
    for (const item of rawPending) {
      if (pending.length >= MAX_WAITER_MARKER_PENDING) break;
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = sanitizeWaiterField(rec.name, 48);
      if (!name) continue;
      const project = sanitizeWaiterField(rec.project, 64);
      const cwd = sanitizeWaiterField(rec.cwd, 200);
      const model = sanitizeWaiterField(rec.model, 80);
      pending.push({
        name,
        ...(project ? { project } : {}),
        ...(cwd ? { cwd } : {}),
        ...(model ? { model } : {}),
      });
    }
    if (!byToken.has(token)) {
      byToken.set(token, {
        token,
        ownerPid,
        ...(sessionId ? { sessionId } : {}),
        createdAt,
        pending,
        filePath,
      });
    }
  }
  return [...byToken.values()];
}

/**
 * List currently live supervised COMS peers across all projects (#1562).
 *
 * Interactive user TUI sessions never have supervision records in `~/.pi/coms/peers/*.json`,
 * so counting from verified live supervision records (verified supervisor process or matching
 * live registry row) enforces `coms_max_concurrent_peers` without ever counting user TUI sessions.
 */
export function listActiveSupervisedPeers(
  records: readonly SupervisionRecord[],
  liveRows: readonly Pick<RegistryRow, "project" | "name" | "pid" | "hostPid" | "container" | "piSessionId">[] = [],
  options: {
    isSupervisorAlive?: (pid: number) => boolean;
  } = {},
): ActiveSupervisedPeer[] {
  const isSupervisorAlive = options.isSupervisorAlive ?? isSupervisorProcess;
  const liveByKey = new Map<string, Pick<RegistryRow, "project" | "name" | "pid" | "hostPid" | "container" | "piSessionId">>();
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
          (rec.piSessionId === liveRow.piSessionId || rec.session === liveRow.piSessionId));
      if (matchesInstance || (!retired && Number.isInteger(rec.pid) && (rec.pid as number) > 0 && isSupervisorAlive(rec.pid as number))) {
        active.set(key, {
          name,
          project,
          pid: typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null,
          container: rowContainer ?? recContainer,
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
      });
    }
  }

  return [...active.values()].sort((a, b) =>
    a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project),
  );
}
