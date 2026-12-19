/**
 * Coms peer supervisor.
 *
 * A headless peer (`pi --mode rpc`) exits as soon as its stdin closes, so SOMETHING has to hold the
 * pipe. That something is this supervisor: it stays alive for the peer's whole life, records both
 * pids so the peer can be managed later, and kills the child when it is itself told to stop.
 *
 * Supports both native host processes (`--sandbox off`, default) and opt-in rootless Podman
 * containers (`--sandbox podman --image <tag>`).
 *
 * There is deliberately no lifetime: a peer lives until someone kills it.
 *
 *   node coms-peer-supervisor.mjs <cname> [--project <p>] [--cwd <dir>] [--purpose <text>]
 *     [--session <id|path>] [--provider <p>] [--model <m>] [--agent-dir <dir>]
 *     [--sandbox <off|podman>] [--image <tag>] [--cpus <n>] [--memory <str>] [--pids-limit <n>]
 *
 * State: ~/.pi/coms/peers/<cname>@<project>.json
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLoggerCore } from "../extensions/shared/logger-core.mjs";
import { extractAgentDirFromArgv, normalizeAgentDir } from "../extensions/shared/pi-agent-dir-parser.mjs";
import { requestPeerShutdown } from "../extensions/coms/coms-shutdown-client.mjs";
import {
  DEFAULT_PI_WS_HOST,
  buildPeerContainerName,
  buildPodmanRunArgs,
  isPidAlive,
  isSelinuxEnforcing,
  isValidPeerContainerName,
  isValidPeerModelToken,
  mintHostPiWsPeerToken,
  parseSupervisorPodmanFlags,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  prepareWorkspaceProjectDataMountpoint,
  prepareWorkspaceProjectMemoryMountpoint,
  requestHostPiWsPeerShutdown,
  resolveHostGlobalDataDir,
  resolveHostGlobalGitignore,
  resolveHostGlobalMemoryDir,
  resolveHostPiWsTarget,
  resolveHostPidashTarget,
  resolveHostPidiffPort,
  resolveHostProjectDataDir,
  resolveHostProjectMemoryDir,
  resolveHostQodoDir,
  resolveHostQodoLauncher,
  resolvePackageRoot,
  resolveSandboxBaseDir,
  revokeHostPiWsPeerToken,
  stageHostGlobalGitignoreForPodman,
  startHostPidashBridge,
  startHostPidiffBridge,
  writeGitconfigSeed,
} from "./podman-peer-image.mjs";

// Provenance, read before the env is scrubbed below: a supervisor started from an agent's bash
// tool inherits the parent session id, a human's own shell does not.
const spawnerSessionId = (process.env.__PI_CONFIG_SESSION_ID || process.env.__PI_PARENT_SESSION_ID || "").trim() || null;
const parentSessionId = (process.env.PI_COMS_PARENT_SESSION_ID || "").trim() || null;
const createdBy = spawnerSessionId ? "agent" : "user";

const [cname, ...rest] = process.argv.slice(2);
if (!cname) {
  process.stderr.write("usage: coms-peer-supervisor.mjs <cname> [--project p] [--cwd d] [--purpose text] [--session id] [--provider p] [--model m] [--agent-dir dir] [--sandbox off|podman] [--image tag] [--cpus n] [--memory str] [--pids-limit n]\n");
  process.exit(2);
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
// Parse argv sequentially so option values (e.g. `--purpose --model`) are never mistaken for flags (#1770).
const parsedFlags = new Map();
for (let i = 0; i < rest.length; i++) {
  const token = rest[i];
  if (SUPERVISOR_VALUE_FLAGS.has(token)) {
    const hasValue = i + 1 < rest.length;
    parsedFlags.set(token, hasValue ? rest[i + 1] : "");
    if (hasValue) i++;
  }
}
const flag = (name, fallback = undefined) => {
  const key = `--${name}`;
  if (!parsedFlags.has(key)) return fallback;
  const val = parsedFlags.get(key);
  return val ? val : fallback;
};
const project = flag("project", "default");
const cwd = flag("cwd", process.cwd());
const purpose = flag("purpose", "");
const session = flag("session", "");
const hasProviderFlag = parsedFlags.has("--provider");
const hasModelFlag = parsedFlags.has("--model");
const rawProvider = parsedFlags.get("--provider") ?? "";
const rawModel = parsedFlags.get("--model") ?? "";
if (hasProviderFlag && !isValidPeerModelToken(rawProvider)) {
  process.stderr.write("coms-peer-supervisor: invalid --provider value\n");
  process.exit(2);
}
if (hasModelFlag && !isValidPeerModelToken(rawModel)) {
  process.stderr.write("coms-peer-supervisor: invalid --model value\n");
  process.exit(2);
}
const peerProvider = rawProvider || "";
const peerModel = rawModel || "";
if (Boolean(peerProvider) !== Boolean(peerModel)) {
  process.stderr.write("coms-peer-supervisor: --provider and --model must be specified together\n");
  process.exit(2);
}
const sandbox = flag("sandbox", "off");
const imageTag = flag("image", "");
const resourceArgv = [];
for (const rFlag of ["--cpus", "--memory", "--pids-limit"]) {
  if (parsedFlags.has(rFlag)) resourceArgv.push(rFlag, parsedFlags.get(rFlag));
}
const normalizedResources = parseSupervisorPodmanFlags(resourceArgv);
const { cpus, memory, pidsLimit } = normalizedResources;
const podmanResources = { cpus, memory, pidsLimit };
const rawCliAgentDir = extractAgentDirFromArgv(rest, { valueFlags: SUPERVISOR_VALUE_FLAGS });
const cliAgentDir = rawCliAgentDir ? normalizeAgentDir(rawCliAgentDir) : undefined;

const comsBase = process.env.PI_COMS_DIR && process.env.PI_COMS_DIR.trim()
  ? process.env.PI_COMS_DIR.trim()
  : path.join(os.homedir(), ".pi", "coms");
const peersDir = path.join(comsBase, "peers");
fs.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
// Keyed by name AND project: two peers may share a name in different projects,
// and a shared key made one supervisor overwrite the other's record.
const statePath = path.join(peersDir, `${cname}@${project}.json`);
const logDir = path.join(os.homedir(), ".pi", "logs", "coms-peers");
fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
const peerLog = path.join(logDir, `${cname}@${project}.log`);

const LEVEL_ORDER = { off: -1, debug: 0, info: 1, warn: 2, error: 3 };
const minLogLevel = LEVEL_ORDER[(process.env.PI_LOG_COMS || process.env.PI_LOG_LEVEL || "info").toLowerCase()] ?? LEVEL_ORDER.info;
const log = createLoggerCore("coms-peer-supervisor", `supervisor:${cname}`, {
  isLevelEnabled: (level) => minLogLevel >= 0 && (LEVEL_ORDER[level] ?? 1) >= minLogLevel,
  write: (line) => {
    try { fs.appendFileSync(peerLog, line, { mode: 0o600 }); } catch { /* logging must never break the supervisor */ }
    if (process.stdout.isTTY) process.stdout.write(line);
  },
});

/** How long a peer gets to finish its own shutdown before SIGKILL / forced container removal. */
const STOP_TIMEOUT_DEFAULT_MS = 5000;
const STOP_TIMEOUT_MS = (() => {
  const raw = Number(process.env.PI_COMS_STOP_TIMEOUT_MS ?? STOP_TIMEOUT_DEFAULT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : STOP_TIMEOUT_DEFAULT_MS;
})();

const socketsDir = path.join(comsBase, "sockets");
/** Per-launch instance identity written to the child's registry entry (`instance_id`) so an old supervisor never stops or erases a replacement peer.
 *  Honors `PI_COMS_SPAWN_INSTANCE_ID` when provided by `coms_peer_spawn` so the spawning session can match its exact child on join (#1680). */
const requestedSpawnInstanceId = (process.env.PI_COMS_SPAWN_INSTANCE_ID || "").trim();
const instanceId = /^[A-Za-z0-9._-]{8,128}$/.test(requestedSpawnInstanceId)
  ? requestedSpawnInstanceId
  : crypto.randomUUID();
/** Per-launch capability secret held ONLY in supervisor memory and the child's env (`PI_COMS_SHUTDOWN_TOKEN`) — never persisted to disk. */
const shutdownToken = crypto.randomBytes(32).toString("hex");

/** Bounded grace window for Pi 1.7.0 in-process RPC `ctx.shutdown()` before escalating to SIGTERM / podman stop (#1488). */
function computeGraceTimeoutMs(totalMs) {
  return Math.max(100, Math.min(3000, Math.floor(totalMs * 0.6)));
}

/** Verify a registry endpoint lives under this COMS sockets directory (or Windows pipe prefix) before connecting or unlinking. */
function isEndpointUnderSocketsDir(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) return false;
  if (process.platform === "win32") {
    return endpoint.startsWith("\\\\.\\pipe\\pi-coms-");
  }
  const resolvedBase = path.resolve(socketsDir);
  const resolvedEndpoint = path.resolve(endpoint);
  return resolvedEndpoint.startsWith(`${resolvedBase}${path.sep}`);
}

/** Look up the live COMS registry entry owned by THIS supervisor's exact `instanceId` (never by reusable PID or container name). */
function findOwnRegistryEntry() {
  const agentsDir = path.join(comsBase, "projects", project, "agents");
  let files;
  try {
    files = fs.readdirSync(agentsDir);
  } catch {
    return null;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const filePath = path.join(agentsDir, file);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.name !== cname) continue;
      if (parsed.instance_id === instanceId) return { filePath, entry: parsed };
    } catch {
      /* ignore corrupt or racing entry */
    }
  }
  return null;
}

/** Remove any leftover COMS registry/socket files for THIS supervisor's exact `instanceId` (e.g. after SIGKILL). */
function cleanupOwnRegistryEntry() {
  const found = findOwnRegistryEntry();
  if (!found) return;
  try {
    fs.unlinkSync(found.filePath);
    log.debug("stale_registry_entry_cleaned", { cname, filePath: found.filePath });
  } catch { /* already gone */ }
  const endpoint = found.entry?.endpoint;
  if (process.platform !== "win32" && isEndpointUnderSocketsDir(endpoint)) {
    try { fs.unlinkSync(endpoint); } catch { /* already gone */ }
    try { fs.unlinkSync(`${endpoint}.ping`); } catch { /* already gone */ }
  }
}

/** Set once: later records (stop/exit) must not rewrite the peer's real start time. */
const startedAt = new Date().toISOString();
const supervisorSlotPath = path.join(peersDir, `.slot-sup-${process.pid}.slot`);
let supervisorSlotWritten = false;

function writeSupervisorStartupSlot() {
  try {
    fs.writeFileSync(
      supervisorSlotPath,
      JSON.stringify({
        name: cname,
        project,
        ownerPid: process.pid,
        token: `sup-${process.pid}`,
        createdAt: startedAt,
      }),
      { mode: 0o600 },
    );
    supervisorSlotWritten = true;
  } catch (error) {
    log.debug("startup_slot_write_failed", { supervisorSlotPath, error: error?.message ?? String(error) });
  }
}

function clearSupervisorStartupSlot() {
  if (!supervisorSlotWritten) return;
  supervisorSlotWritten = false;
  try { fs.unlinkSync(supervisorSlotPath); } catch { /* already gone */ }
}

process.on("exit", clearSupervisorStartupSlot);

let stateRecordWritten = false;

function writeStateRecord(baseFields, extra = {}) {
  const state = {
    cname,
    instanceId,
    createdBy,
    createdBySession: spawnerSessionId,
    ...(spawnerSessionId ? { parentPiSessionId: spawnerSessionId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    pid: process.pid,
    project,
    purpose,
    ...(peerProvider ? { provider: peerProvider } : {}),
    ...(peerModel ? { model: peerModel } : {}),
    ...(session ? { session } : {}),
    startedAt,
    ...baseFields,
    ...extra,
  };
  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    stateRecordWritten = true;
    clearSupervisorStartupSlot();
  } catch (error) {
    log.warn("state_write_failed", { statePath, error: error?.message ?? String(error) });
  }
  return state;
}

function preserveSessionAndCheckOwner() {
  let owner = null;
  try { owner = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { /* no record yet */ }
  if (owner && owner.pid !== process.pid) {
    // A revived peer starts while its predecessor's stopped/failed record is still on disk.
    // Before this supervisor publishes its own record, supersede a retired predecessor rather
    // than misclassifying it as a replacement supervisor.
    const isRetiredPredecessor =
      !stateRecordWritten
      && Boolean(owner.exitedAt || owner.failedAt)
      && (typeof owner.startedAt !== "string" || !owner.startedAt || owner.startedAt < startedAt);
    if (isRetiredPredecessor) {
      return { owned: true, preservedSessionId: {} };
    }
    log.info("record_owned_by_replacement", { statePath, ownerPid: owner.pid });
    return { owned: false, preservedSessionId: {} };
  }
  const preservedSessionId = owner && typeof owner.piSessionId === "string" && owner.piSessionId
    ? { piSessionId: owner.piSessionId }
    : {};
  return { owned: true, preservedSessionId };
}

function scrubPeerEnv() {
  const env = { ...process.env };
  // The parent's identity must not leak into the peer, or coms adopts its session id and the
  // endpoint collides with a live peer.
  delete env.__PI_CONFIG_SESSION_ID;
  delete env.__PI_PARENT_SESSION_ID;
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_SUBAGENT_NAME;
  delete env.PI_COMS_SPAWN_INSTANCE_ID;
  // Never leak the spawning parent's model or peer identity/purpose env vars into the peer (#1770).
  delete env.PI_MODEL;
  delete env.PI_PROVIDER;
  delete env.PI_PRIMARY_MODEL;
  delete env.PI_PEER_PURPOSE;
  delete env.PI_PEER_CNAME;
  delete env.PI_PEER_PROJECT;
  // Mark only the spawned child process as a supervised headless COMS peer so interactive-only
  // tools like ask_user stay disabled on the peer without touching the spawner's environment.
  env.PI_COMS_SUPERVISED_PEER = "1";
  env.PI_COMS_INSTANCE_ID = instanceId;
  env.PI_COMS_SHUTDOWN_TOKEN = shutdownToken;
  if (parentSessionId) {
    env.PI_COMS_PARENT_SESSION_ID = parentSessionId;
  } else {
    delete env.PI_COMS_PARENT_SESSION_ID;
  }
  return env;
}

// ── Rootless Podman sandbox mode ──────────────────────────────────────

function resolveHostAgentDir() {
  if (cliAgentDir) return cliAgentDir;
  const fromEnv = (process.env.PI_CODING_AGENT_DIR || "").trim();
  if (fromEnv) return normalizeAgentDir(fromEnv);
  return path.join(os.homedir(), ".pi", "agent");
}

async function startPodmanPeer() {
  if (!imageTag) {
    log.error("podman_missing_image_arg", { cname, project });
    process.exit(1);
  }
  if (normalizedResources.fallbacks.length > 0) {
    log.warn("podman_resource_fallback_applied", {
      cname,
      project,
      fallbacks: normalizedResources.fallbacks,
      effective: podmanResources,
    });
  }
  const containerName = buildPeerContainerName(project, cname);
  if (!isValidPeerContainerName(containerName)) {
    log.error("podman_invalid_container_name", { containerName, cname, project });
    process.exit(1);
  }
  const pkgRoot = resolvePackageRoot(import.meta.url);
  const entrypointPath = path.join(pkgRoot, "scripts", "podman-peer-entrypoint.sh");
  const hostAgentDir = resolveHostAgentDir();
  // Keep per-container sandboxes outside comsBase (`~/.pi/sandboxes/<container>`) so peers
  // cannot access other peers' workspaces or host supervision records in `~/.pi/coms/peers/`.
  const sandboxDir = path.join(resolveSandboxBaseDir(), containerName);
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  // Ensure minimal COMS subdirectories exist before bind-mounting into container.
  fs.mkdirSync(path.join(comsBase, "projects", project, "agents"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(comsBase, "sockets"), { recursive: true, mode: 0o700 });

  // Write a provisional startup slot (`.slot-sup-<pid>.slot`, NOT `statePath`) BEFORE slow
  // workspace cloning/staging so cross-process `coms_max_concurrent_peers` checks immediately
  // count this supervisor while preserving `statePath`'s post-`podman run` contract (#1562).
  writeSupervisorStartupSlot();

  const hostGlobalGitignorePath = resolveHostGlobalGitignore({ logger: log });
  const mountableGlobalGitignorePath = stageHostGlobalGitignoreForPodman(
    sandboxDir,
    hostGlobalGitignorePath,
    { logger: log },
  );
  const hostQodoDir = resolveHostQodoDir(os.homedir(), { logger: log });
  const hostQodoLauncher = hostQodoDir ? resolveHostQodoLauncher(hostQodoDir) : null;

  let workspacePath;
  let workspaceSourceCwd = cwd;
  try {
    const ws = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cwd,
      project,
      cname,
      containerName,
      parentPiSessionId: spawnerSessionId || undefined,
      hostAgentDir,
      hostGlobalGitignorePath,
      logger: log,
    });
    workspacePath = ws.workspaceDir;
    if (typeof ws.sourceCwd === "string" && ws.sourceCwd.trim()) {
      workspaceSourceCwd = ws.sourceCwd;
    }
  } catch (err) {
    const msg = err?.message ?? String(err);
    log.error("sandbox_workspace_prepare_failed", { containerName, cwd, error: msg });
    writeStateRecord(
      { childPid: null, cwd, container: containerName, image: imageTag, sandbox: "podman", resources: podmanResources },
      { failedAt: new Date().toISOString(), failure: msg },
    );
    process.exit(1);
  }

  const {
    agentDir,
    hostAuthJsonPath,
    hostModelsJsonPath,
    hostSkillsDir,
    hostAgentsSkillsDir,
    hostAgentsDir,
    hostPromptsDir,
    hostPackageMounts,
    hostGlobalPiMounts,
  } = prepareSandboxAgentDir({
    sandboxDir,
    hostAgentDir,
    workspacePath,
    piConfigDir: pkgRoot,
    logger: log,
  });
  const gitconfigSeedPath = writeGitconfigSeed(sandboxDir, cwd, {
    hostGlobalGitignorePath: mountableGlobalGitignorePath,
  });
  const hostGlobalMemoryDir = resolveHostGlobalMemoryDir(os.homedir(), {
    createIfMissing: true,
    logger: log,
  });
  const hostGlobalDataDir = resolveHostGlobalDataDir(os.homedir(), {
    createIfMissing: true,
    logger: log,
  });
  let hostProjectMemoryDir = resolveHostProjectMemoryDir(workspaceSourceCwd, {
    workspaceDir: workspacePath,
    homeDir: os.homedir(),
    createIfMissing: true,
    logger: log,
  });
  if (hostProjectMemoryDir && !prepareWorkspaceProjectMemoryMountpoint(workspacePath)) {
    hostProjectMemoryDir = null;
  }
  let hostProjectDataDir = resolveHostProjectDataDir(workspaceSourceCwd, {
    workspaceDir: workspacePath,
    homeDir: os.homedir(),
    createIfMissing: true,
    logger: log,
  });
  if (hostProjectDataDir && !prepareWorkspaceProjectDataMountpoint(workspacePath)) {
    hostProjectDataDir = null;
  }

  // Stop any previous container with the same verified identity-hashed container name
  // ONLY AFTER workspace preparation succeeds so a failed launch (e.g. non-Git cwd or
  // failed clone) never kills an already-running peer.
  try {
    execFileSync("podman", ["rm", "-f", "--", containerName], { stdio: "ignore", timeout: 15_000 });
  } catch { /* not running */ }

  const containerEnv = scrubPeerEnv();
  // Resolve GitHub token via host `gh auth token` if not already in env (never logged, never in argv)
  if (!containerEnv.GITHUB_TOKEN && !containerEnv.GH_TOKEN) {
    try {
      const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (token) containerEnv.GITHUB_TOKEN = token;
    } catch { /* gh not authenticated or unavailable */ }
  }

  const pidashTarget = resolveHostPidashTarget(workspaceSourceCwd, {
    homeDir: os.homedir(),
    env: process.env,
    logger: log,
  });
  const pidashPort = pidashTarget.port;
  let pidashBridge = null;
  try {
    pidashBridge = await startHostPidashBridge(pidashPort, {
      sourceCwd: workspaceSourceCwd,
      homeDir: os.homedir(),
      env: process.env,
      containerName,
      workspacePath,
      logger: log,
    });
  } catch (err) {
    log.warn("podman_pidash_bridge_start_failed", { pidashPort, error: err?.message ?? String(err) });
    pidashBridge = null;
  }

  const pidiffPort = (await resolveHostPidiffPort(workspaceSourceCwd, {
    homeDir: os.homedir(),
    env: process.env,
    logger: log,
  })) ?? undefined;
  let pidiffBridge = null;
  if (pidiffPort) {
    try {
      pidiffBridge = await startHostPidiffBridge(pidiffPort, {
        sourceCwd: workspaceSourceCwd,
        homeDir: os.homedir(),
        env: process.env,
        workspacePath,
        logger: log,
      });
    } catch (err) {
      log.warn("podman_pidiff_bridge_start_failed", { pidiffPort, error: err?.message ?? String(err) });
      pidiffBridge = null;
    }
  }
  const closeHostBridges = () => {
    if (pidashBridge) {
      try { pidashBridge.close(); } catch { /* ignore */ }
      pidashBridge = null;
    }
    if (pidiffBridge) {
      try { pidiffBridge.close(); } catch { /* ignore */ }
      pidiffBridge = null;
    }
  };
  process.on("exit", closeHostBridges);

  // Connect Podman peer directly to host pi-ws-server over host.containers.internal + minted bearer token (#1891).
  let wsHubTarget = null;
  let mintedWsToken = null;
  try {
    wsHubTarget = await resolveHostPiWsTarget({ homeDir: os.homedir(), env: process.env });
    if (wsHubTarget) {
      mintedWsToken = await mintHostPiWsPeerToken(wsHubTarget, {
        label: `podman:${cname}@${project}`,
        machine: containerName,
      });
      if (mintedWsToken) {
        containerEnv.PI_WS_TOKEN = mintedWsToken.token;
        log.info("podman_ws_hub_token_minted", {
          containerName,
          port: wsHubTarget.port,
          tokenId: mintedWsToken.tokenId,
        });
      } else {
        log.warn("podman_ws_hub_token_mint_failed", { containerName, port: wsHubTarget.port });
        wsHubTarget = null;
      }
    }
  } catch (err) {
    log.warn("podman_ws_hub_probe_failed", { containerName, error: err?.message ?? String(err) });
    wsHubTarget = null;
    mintedWsToken = null;
  }

  const revokeWsTokenIfNeeded = () => {
    if (wsHubTarget && mintedWsToken?.tokenId) {
      const target = wsHubTarget;
      const tokenId = mintedWsToken.tokenId;
      mintedWsToken = null;
      void revokeHostPiWsPeerToken(target, tokenId).catch(() => {});
    }
  };

  const runArgs = buildPodmanRunArgs({
    containerName,
    imageTag,
    uid: typeof process.getuid === "function" ? process.getuid() : 1000,
    gid: typeof process.getgid === "function" ? process.getgid() : 1000,
    selinuxEnforcing: isSelinuxEnforcing(),
    cpus,
    memory,
    pidsLimit,
    piConfigDir: pkgRoot,
    agentDir,
    hostAuthJsonPath,
    hostModelsJsonPath,
    hostSkillsDir,
    hostAgentsSkillsDir,
    hostAgentsDir,
    hostPromptsDir,
    hostPackageMounts,
    hostGlobalPiMounts,
    hostGlobalMemoryDir,
    hostGlobalDataDir,
    hostProjectMemoryDir,
    hostProjectDataDir,
    entrypointPath,
    gitconfigSeedPath,
    hostGlobalGitignorePath: mountableGlobalGitignorePath,
    hostQodoDir,
    hostQodoLauncher,
    workspacePath,
    comsDir: comsBase,
    cname,
    project,
    purpose,
    session,
    ...(peerProvider ? { provider: peerProvider } : {}),
    ...(peerModel ? { model: peerModel } : {}),
    parentSessionId: parentSessionId || undefined,
    pidashPort,
    pidashBridgeDir: pidashBridge?.bridgeDir,
    pidiffPort: pidiffBridge ? pidiffPort : undefined,
    pidiffBridgeDir: pidiffBridge?.bridgeDir,
    ...(wsHubTarget && mintedWsToken
      ? { wsHubPort: wsHubTarget.port, wsHubHost: DEFAULT_PI_WS_HOST, wsHubTokenEnv: true }
      : {}),
    env: containerEnv,
  });

  let cid = "";
  try {
    cid = execFileSync("podman", runArgs, { encoding: "utf8", env: containerEnv, timeout: 60_000 }).trim();
    if (!cid) throw new Error("podman run returned an empty container ID");
  } catch (err) {
    revokeWsTokenIfNeeded();
    closeHostBridges();
    const msg = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
    log.error("podman_run_failed", { containerName, imageTag, error: msg });
    writeStateRecord(
      { childPid: null, cwd: workspacePath, sourceCwd: workspaceSourceCwd, container: containerName, image: imageTag, sandbox: "podman", resources: podmanResources },
      { failedAt: new Date().toISOString(), failure: msg },
    );
    process.exit(1);
  }
  // Retain the exact container ID returned by THIS supervisor's `podman run` so stop/wait/rm
  // can NEVER affect a replacement container that later reuses `containerName`.
  const containerId = cid;

  let hostPid = null;
  const getBaseFields = () => ({
    childPid: hostPid,
    cwd: workspacePath,
    sourceCwd: workspaceSourceCwd,
    container: containerName,
    containerId,
    image: imageTag,
    sandbox: "podman",
    resources: podmanResources,
  });

  let stopping = false;
  let podmanStopStarted = false;
  let stopSignal = null;
  let stoppedAt = null;
  let shutdownMode = null;
  let capturedSessionId = null;
  let forced = false;
  let graceTimer = null;
  let forceTimer = null;
  let pollTimer = null;
  let waiter = null;
  let inspectProc = null;
  let inspectDelayTimer = null;
  let inspectDelayResolve = null;
  let exited = false;
  let containerRemoved = false;
  let cleanupError = null;

  const stopWaiter = () => {
    if (waiter && waiter.exitCode === null && waiter.signalCode === null) {
      try { waiter.kill("SIGTERM"); } catch { /* already gone */ }
    }
  };

  const abortHostPidInspect = () => {
    if (inspectProc && inspectProc.exitCode === null && inspectProc.signalCode === null) {
      try { inspectProc.kill("SIGTERM"); } catch { /* already gone */ }
    }
    inspectProc = null;
    if (inspectDelayTimer) {
      clearTimeout(inspectDelayTimer);
      inspectDelayTimer = null;
    }
    if (inspectDelayResolve) {
      const resolve = inspectDelayResolve;
      inspectDelayResolve = null;
      resolve();
    }
  };

  const isContainerGone = () => {
    try {
      execFileSync("podman", ["inspect", "-f", "{{.Id}}", "--", containerId], { stdio: "ignore", timeout: 5000 });
      return false;
    } catch {
      return true;
    }
  };

  const removeOwnContainer = () => {
    if (containerRemoved) return true;
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        execFileSync("podman", ["rm", "-f", "--", containerId], { stdio: "ignore", timeout: 10_000 });
        containerRemoved = true;
        cleanupError = null;
        log.debug("podman_container_removed", { containerName, cid: containerId.slice(0, 12), attempt });
        return true;
      } catch (err) {
        lastError = err?.message ?? String(err);
        if (isContainerGone()) {
          containerRemoved = true;
          cleanupError = null;
          log.debug("podman_container_already_gone", { containerName, cid: containerId.slice(0, 12), attempt });
          return true;
        }
        log.warn("podman_container_remove_failed", {
          containerName,
          cid: containerId.slice(0, 12),
          attempt,
          error: lastError,
        });
        if (attempt < 2) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
      }
    }
    cleanupError = lastError || "podman rm -f failed";
    log.error("podman_container_cleanup_exhausted", {
      containerName,
      cid: containerId.slice(0, 12),
      error: cleanupError,
    });
    return false;
  };

  const finalize = (code, signal) => {
    if (exited) return;
    exited = true;
    abortHostPidInspect();
    stopWaiter();
    if (pollTimer) clearInterval(pollTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (forceTimer) clearTimeout(forceTimer);
    // Always remove THIS supervisor's exited container (by immutable containerId) so stopped
    // containers never accumulate or block `pruneStalePeerImages`.
    removeOwnContainer();
    revokeWsTokenIfNeeded();
    closeHostBridges();
    log.info("podman_peer_exited", { containerName, cid: containerId.slice(0, 12), code, signal, forced, shutdownMode, containerRemoved });
    const { owned, preservedSessionId } = preserveSessionAndCheckOwner();
    const ownEntry = findOwnRegistryEntry();
    if (!capturedSessionId && typeof ownEntry?.entry?.pi_session_id === "string" && ownEntry.entry.pi_session_id.trim()) {
      capturedSessionId = ownEntry.entry.pi_session_id.trim();
    }
    // Always clean up THIS supervisor's exact instanceId registry entry (never touches replacements).
    cleanupOwnRegistryEntry();
    if (!owned) process.exit(0);
    const sessionField = preservedSessionId.piSessionId
      ? preservedSessionId
      : (capturedSessionId ? { piSessionId: capturedSessionId } : {});
    writeStateRecord(getBaseFields(), {
      ...sessionField,
      ...(stopping ? { stoppedAt, stopSignal } : {}),
      ...(shutdownMode ? { shutdownMode } : {}),
      exitedAt: new Date().toISOString(),
      exitCode: code,
      exitSignal: signal,
      ...(forced ? { forced: true } : {}),
      ...(cleanupError ? { cleanupError } : {}),
    });
    process.exit(0);
  };

  const escalateToPodmanStop = (signal) => {
    if (exited || podmanStopStarted) return;
    podmanStopStarted = true;
    const stopSeconds = Math.max(1, Math.ceil(STOP_TIMEOUT_MS / 1000));
    log.info("podman_peer_stopping_graceful", { containerName, cid: containerId.slice(0, 12), signal, stopSeconds });

    // Orderly stop targeting immutable containerId (never reusable containerName).
    const stopper = spawn("podman", ["stop", "-t", String(stopSeconds), "--", containerId], {
      stdio: "ignore",
    });
    stopper.on("exit", () => {
      removeOwnContainer();
      finalize(0, signal);
    });
    stopper.on("error", () => {
      forced = true;
      removeOwnContainer();
      finalize(0, signal);
    });

    forceTimer = setTimeout(() => {
      forced = true;
      log.warn("podman_peer_stop_escalated", { containerName, cid: containerId.slice(0, 12), timeoutMs: STOP_TIMEOUT_MS });
      removeOwnContainer();
      finalize(0, signal);
    }, STOP_TIMEOUT_MS + 3000);
  };

  const stopContainer = (signal) => {
    if (stopping) return;
    stopping = true;
    stopSignal = signal;
    stoppedAt = new Date().toISOString();
    const stopStartedAt = Date.now();
    abortHostPidInspect();
    const { owned } = preserveSessionAndCheckOwner();
    if (!owned) {
      exited = true;
      stopWaiter();
      log.info("podman_stop_skipped_not_owner", { containerName, cid: containerId.slice(0, 12), signal });
      // Still clean up ONLY our own containerId and instanceId (never touching the replacement).
      removeOwnContainer();
      cleanupOwnRegistryEntry();
      closeHostBridges();
      process.exit(0);
    }

    const ownEntry = findOwnRegistryEntry();
    if (typeof ownEntry?.entry?.pi_session_id === "string" && ownEntry.entry.pi_session_id.trim()) {
      capturedSessionId = ownEntry.entry.pi_session_id.trim();
    }
    const endpoint = ownEntry?.entry?.endpoint;
    const graceMs = computeGraceTimeoutMs(STOP_TIMEOUT_MS);
    const ackTimeoutMs = Math.min(1000, Math.max(100, Math.floor(graceMs / 2)));

    const tryGracefulPodmanShutdown = async () => {
      let res = null;
      if (wsHubTarget) {
        res = await requestHostPiWsPeerShutdown(wsHubTarget, {
          instanceId,
          name: cname,
          project,
          timeoutMs: ackTimeoutMs,
          senderSession: `supervisor:${process.pid}`,
          reason: `supervisor_${signal}`,
          shutdownToken,
        });
      }
      if ((!res || !res.ok) && isEndpointUnderSocketsDir(endpoint)) {
        res = await requestPeerShutdown(endpoint, {
          timeoutMs: ackTimeoutMs,
          senderSession: `supervisor:${process.pid}`,
          reason: `supervisor_${signal}`,
          shutdownToken,
        });
      }
      if (exited) return;
      if (res?.ok) {
        shutdownMode = "rpc-graceful";
        log.info("podman_peer_graceful_shutdown_acked", {
          containerName,
          cid: containerId.slice(0, 12),
          signal,
          busy: res.busy,
          graceMs,
        });
        const remainingGraceMs = Math.max(50, graceMs - (Date.now() - stopStartedAt));
        graceTimer = setTimeout(() => {
          if (exited) return;
          shutdownMode = "signal";
          log.warn("podman_peer_graceful_shutdown_timeout", {
            containerName,
            cid: containerId.slice(0, 12),
            signal,
            timeoutMs: graceMs,
          });
          escalateToPodmanStop(signal);
        }, remainingGraceMs);
        return;
      }
      shutdownMode = "signal";
      log.debug("podman_peer_graceful_shutdown_fallback", {
        containerName,
        cid: containerId.slice(0, 12),
        reason: res?.reason ?? "no_endpoint",
      });
      escalateToPodmanStop(signal);
    };

    if (wsHubTarget || isEndpointUnderSocketsDir(endpoint)) {
      void tryGracefulPodmanShutdown();
      return;
    }

    shutdownMode = "signal";
    escalateToPodmanStop(signal);
  };

  // Register termination handlers and attach `podman wait` before inspecting hostPid or
  // writing statePath so early signals, crashes, or failed probes without host bridges never
  // let the supervisor exit prematurely or orphan the container (#1756).
  process.on("SIGTERM", () => stopContainer("SIGTERM"));
  process.on("SIGINT", () => stopContainer("SIGINT"));
  process.on("SIGHUP", () => stopContainer("SIGHUP"));

  waiter = spawn("podman", ["wait", "--", containerId], { stdio: ["ignore", "pipe", "ignore"] });
  let waitOut = "";
  waiter.stdout.on("data", (d) => { waitOut += String(d); });
  waiter.on("exit", () => {
    if (podmanStopStarted) return; // escalateToPodmanStop finalizes after container removal
    const parsedCode = Number.parseInt(waitOut.trim(), 10);
    finalize(Number.isInteger(parsedCode) ? parsedCode : null, null);
  });
  waiter.on("error", () => {
    // Fall back to hostPid poll if `podman wait` fails to spawn
  });

  const inspectHostPidOnce = () => new Promise((resolve) => {
    try {
      const proc = execFile(
        "podman",
        ["inspect", "-f", "{{.State.Pid}}", "--", containerId],
        { encoding: "utf8", timeout: 5000 },
        (err, stdout) => {
          if (inspectProc === proc) inspectProc = null;
          if (err) {
            resolve(null);
            return;
          }
          const parsed = Number.parseInt(String(stdout).trim(), 10);
          resolve(isPidAlive(parsed) ? parsed : null);
        },
      );
      inspectProc = proc;
    } catch {
      inspectProc = null;
      resolve(null);
    }
  });

  // Async PID discovery yields to the event loop so signals arriving during slow/failing
  // `podman inspect` probes run `stopContainer` immediately instead of stalling up to ~100s.
  // Keep `inspectDelayTimer` referenced (cleared by `abortHostPidInspect`) so Node stays alive
  // across retries even when no host bridges are running and `podman wait` fails to spawn.
  for (let attempt = 0; attempt < 20 && !stopping && !exited; attempt++) {
    const parsed = await inspectHostPidOnce();
    if (stopping || exited) return;
    if (parsed !== null) {
      hostPid = parsed;
      break;
    }
    await new Promise((resolve) => {
      inspectDelayResolve = resolve;
      inspectDelayTimer = setTimeout(() => {
        inspectDelayTimer = null;
        inspectDelayResolve = null;
        resolve();
      }, 100);
    });
    if (stopping || exited) return;
  }
  if (stopping || exited) return;

  pollTimer = setInterval(() => {
    if (!stopping && hostPid && !isPidAlive(hostPid)) {
      finalize(null, null);
    }
  }, 5000);
  pollTimer.unref?.();

  writeStateRecord(getBaseFields());
  log.info("podman_peer_started", {
    cname,
    project,
    containerName,
    cid: containerId.slice(0, 12),
    hostPid,
    imageTag,
    provider: peerProvider || null,
    model: peerModel || null,
    resources: podmanResources,
    workspacePath,
    pidashPort,
    pidashBridge: Boolean(pidashBridge),
    pidiffPort: pidiffPort ?? null,
    pidiffBridge: Boolean(pidiffBridge),
    hostGlobalGitignore: Boolean(mountableGlobalGitignorePath),
    hostQodo: Boolean(hostQodoDir),
  });
}

// ── Native host process mode (default) ────────────────────────────────

function startNativePeer() {
  const env = scrubPeerEnv();
  if (cliAgentDir) {
    env.PI_CODING_AGENT_DIR = cliAgentDir;
    log.info(`peer ${cname} using agent dir ${cliAgentDir}`);
  }
  // Pass peer purpose via PI_PEER_PURPOSE env scoped to PI_PEER_CNAME/PI_PEER_PROJECT
  // (unified with Podman peers) rather than `pi --purpose <val>` CLI argv so leading-dash
  // values like "--model" never trip upstream Pi's flag parser.
  env.PI_PEER_CNAME = cname;
  env.PI_PEER_PROJECT = project;
  if (purpose) env.PI_PEER_PURPOSE = purpose;

  const args = ["--mode", "rpc", "--coms", "--cname", cname, "--project", project];
  if (session) args.push("--session", session);
  if (peerProvider) args.push("--provider", peerProvider);
  if (peerModel) args.push("--model", peerModel);

  // Provisional startup slot before child spawn completes so cross-process cap checks count it immediately.
  writeSupervisorStartupSlot();

  let child = null;
  let stopping = false;
  let stopSignal = null;
  let stoppedAt = null;
  let shutdownMode = null;
  let capturedSessionId = null;
  let forced = false;
  let childExited = false;
  let graceTimer = null;
  let stopTimer = null;

  const baseFields = () => ({ childPid: child?.pid ?? null, cwd });

  const escalateToSignal = (remainingMs) => {
    if (childExited || !child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    const sigkillDelayMs = Math.max(50, remainingMs);
    stopTimer = setTimeout(() => {
      if (childExited || !child) return;
      forced = true;
      log.warn("native_peer_sigkill", { cname, timeoutMs: STOP_TIMEOUT_MS });
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, sigkillDelayMs);
    stopTimer.unref?.();
  };

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    stopSignal = signal;
    stoppedAt = new Date().toISOString();
    const stopStartedAt = Date.now();
    log.info("native_peer_stopping", { cname, signal });

    const ownEntry = findOwnRegistryEntry();
    if (typeof ownEntry?.entry?.pi_session_id === "string" && ownEntry.entry.pi_session_id.trim()) {
      capturedSessionId = ownEntry.entry.pi_session_id.trim();
    }
    const endpoint = ownEntry?.entry?.endpoint;
    const graceMs = computeGraceTimeoutMs(STOP_TIMEOUT_MS);
    const ackTimeoutMs = Math.min(1000, Math.max(100, Math.floor(graceMs / 2)));

    void (async () => {
      let res = null;
      try {
        const wsTarget = await resolveHostPiWsTarget({ homeDir: os.homedir(), env: process.env, timeoutMs: 400 });
        if (wsTarget) {
          res = await requestHostPiWsPeerShutdown(wsTarget, {
            instanceId,
            name: cname,
            project,
            timeoutMs: ackTimeoutMs,
            senderSession: `supervisor:${process.pid}`,
            reason: `supervisor_${signal}`,
            shutdownToken,
          });
        }
      } catch { /* fall through to UDS */ }

      if ((!res || !res.ok) && isEndpointUnderSocketsDir(endpoint)) {
        res = await requestPeerShutdown(endpoint, {
          timeoutMs: ackTimeoutMs,
          senderSession: `supervisor:${process.pid}`,
          reason: `supervisor_${signal}`,
          shutdownToken,
        });
      }
      if (childExited) return;
      if (res?.ok) {
        shutdownMode = "rpc-graceful";
        log.info("native_peer_graceful_shutdown_acked", { cname, signal, busy: res.busy, graceMs });
        const remainingGraceMs = Math.max(50, graceMs - (Date.now() - stopStartedAt));
        graceTimer = setTimeout(() => {
          if (childExited) return;
          shutdownMode = "signal";
          log.warn("native_peer_graceful_shutdown_timeout", { cname, signal, timeoutMs: graceMs });
          escalateToSignal(STOP_TIMEOUT_MS - (Date.now() - stopStartedAt));
        }, remainingGraceMs);
        graceTimer.unref?.();
        return;
      }
      shutdownMode = "signal";
      log.debug("native_peer_graceful_shutdown_fallback", {
        cname,
        signal,
        reason: res?.reason ?? "no_endpoint",
        error: res?.error ?? null,
      });
      escalateToSignal(STOP_TIMEOUT_MS - (Date.now() - stopStartedAt));
    })();
  };

  // Register termination handlers before spawning the child or writing statePath (#1756).
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGHUP", () => stop("SIGHUP"));

  try {
    child = spawn("pi", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    log.error("native_peer_start_failed", { cname, error: error?.message ?? String(error) });
    process.exit(1);
  }

  child.once("error", (error) => {
    childExited = true;
    if (graceTimer) clearTimeout(graceTimer);
    if (stopTimer) clearTimeout(stopTimer);
    log.error("native_peer_spawn_error", { cname, error: error?.message ?? String(error) });
    writeStateRecord(baseFields(), { failedAt: new Date().toISOString(), failure: String(error?.message ?? error) });
    process.exit(1);
  });
  child.once("spawn", () => {
    if (childExited) return;
    writeStateRecord(baseFields());
    log.info("native_peer_started", {
      cname,
      supervisorPid: process.pid,
      childPid: child.pid,
      provider: peerProvider || null,
      model: peerModel || null,
    });
  });

  child.stderr.on("data", (data) => {
    const text = String(data);
    if (/bind failed|Unknown option|error/i.test(text)) {
      log.warn("native_peer_stderr", { cname, text: text.slice(0, 200).trim() });
    }
  });
  child.stdout.on("data", () => { /* protocol stream: kept drained so the peer never blocks */ });

  child.on("exit", (code, signal) => {
    childExited = true;
    if (graceTimer) clearTimeout(graceTimer);
    if (stopTimer) clearTimeout(stopTimer);
    log.info("native_peer_exited", { cname, code, signal, shutdownMode });
    const { owned, preservedSessionId } = preserveSessionAndCheckOwner();
    cleanupOwnRegistryEntry();
    if (!owned) process.exit(0);
    const sessionField = preservedSessionId.piSessionId
      ? preservedSessionId
      : (capturedSessionId ? { piSessionId: capturedSessionId } : {});
    writeStateRecord(baseFields(), {
      ...sessionField,
      ...(stopping ? { stoppedAt, stopSignal } : {}),
      ...(shutdownMode ? { shutdownMode } : {}),
      exitedAt: new Date().toISOString(),
      exitCode: code,
      exitSignal: signal,
      ...(forced ? { forced: true } : {}),
    });
    process.exit(0);
  });
}

if (sandbox === "podman") {
  void startPodmanPeer().catch((err) => {
    log.error("podman_peer_start_unhandled", { cname, project, error: err?.message ?? String(err) });
    process.exit(1);
  });
} else {
  startNativePeer();
}
