"use strict";
/**
 * Single shared Podman COMS peer container specification, mount/env/settings/git/qodo
 * builders, and `buildPodmanRunArgs()` used by BOTH local (`scripts/coms-peer-supervisor.mjs`
 * via `scripts/podman-peer-image.mjs`) and remote (`extensions/coms/coms-peers.ts`) Podman peers.
 *
 * Pure CommonJS Node module (zero third-party dependencies, `node:*` built-ins only):
 * - Runs natively under plain `node` (`>=22.19.0`) even when installed inside `node_modules/`
 *   (where Node refuses `.ts` type stripping via `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
 * - Loaded by `extensions/coms/podman-peer-helpers.ts` with `createRequire` cache eviction so
 *   Pi's `/reload` always picks up fresh edits without stale ESM cache crashes (#1568).
 * - Companion TypeScript declarations live in `extensions/shared/podman-peer-spec.d.cts`.
 */

const { execFile, execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const DEFAULT_PODMAN_CPUS = 4;
const MIN_PODMAN_CPUS = 1;
const MAX_PODMAN_CPUS = 128;
const DEFAULT_PODMAN_MEMORY = "4g";
const DEFAULT_PIDS_LIMIT = 512;
const MIN_PODMAN_PIDS_LIMIT = 64;
const MAX_PODMAN_PIDS_LIMIT = 8192;

const PODMAN_MEMORY_SPEC_RE = /^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$/i;
const PODMAN_MEMORY_UNIT_BYTES = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
};
const MIN_PODMAN_MEMORY_BYTES = 128 * 1024 ** 2;
const MAX_PODMAN_MEMORY_BYTES = 512 * 1024 ** 3;

const DEFAULT_PIDASH_PORT = 19190;
const DEFAULT_PIDASH_HOST = "host.containers.internal";
const DEFAULT_PI_WS_PORT = 19192;
const DEFAULT_PI_WS_HOST = "host.containers.internal";

const CONTAINER_PI_CONFIG_DIR = "/opt/pi-config";
const CONTAINER_ENTRYPOINT_PATH = "/opt/entrypoint.sh";
const CONTAINER_AGENT_DIR = "/home/peer/.pi/agent";
const CONTAINER_GLOBAL_GITIGNORE_PATH = "/opt/gitignore.global";
const CONTAINER_HOST_QODO_DIR = "/opt/host-qodo";
const HOST_PACKAGES_CONTAINER_ROOT = "/opt/host-packages";

const BUNDLED_CONTAINER_PACKAGES = new Set([
  "pi-orchestrator-config",
  "@myk-org/pi-vertex-claude",
  "pi-web-access",
]);

/** Exact allowlist of Qodo auth/config files mirrored into container `/home/peer/.qodo` by `/opt/entrypoint.sh`. */
const HOST_QODO_ALLOWLIST_FILES = [
  "auth.key",
  "config.json",
  "device.id",
  "catalog.json",
  "public-skills.json",
  "cli-managed-skills.json",
  "update-base-url",
];

const EXCLUDED_DYNAMIC_FILE_RE =
  /(?:^\.env$|\.env$|\.log$|\.lock$|\.db$|\.sqlite[^/]*$|\.bak(?:\.|$))/i;

/** What the user's own Pi reads from `~/.pi/agent` (`agent`) and `~/.pi` (`pi`). Its peers use the same files. */
const HOST_AGENT_FILES = [
  "auth.json", "mcp-auth.json", "models.json", "mcp.json", "secrets.jsonc",
  "AGENTS.override.md", "AGENTS.md", "CLAUDE.md", "SYSTEM.md", "APPEND_SYSTEM.md",
];
/** Files with logins that are renewed while they are used. */
const LOGIN_FILES = ["auth.json", "mcp-auth.json"];
const CONTAINER_LOGIN_ROOT = "/opt/host-login";
const HOST_AGENT_DIRS = ["skills", "agents", "prompts", "rules"];
const HOST_PI_FILES = ["pi-config-settings.json", "pi-config-settings.jsonc", "web-search.json"];

/** Keys, logins and tool config in the home folder. */
const HOST_HOME_ITEMS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".vault-token",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials",
  ".config/gh", ".config/glab-cli", ".config/gcloud", ".config/hub", ".config/op",
];

const CONTAINER_HOME = "/home/peer";
const CONTAINER_SSH_AGENT = "/opt/ssh-agent.sock";
const CONTAINER_GPG_AGENT = "/opt/gpg-agent.sock";
/** The container has its own files here, so a link of the host never covers them. */
const CONTAINER_OWN_RE = /^\/(?:(?:usr|etc|proc|sys|dev|bin|sbin|lib|lib64|boot)(?:\/|$)|run(?:\/(?!media\/)|$)|opt\/(?:pi-config|node_modules|entrypoint\.sh)(?:\/|$)|(?:opt|home|home\/peer|workspace|var|root|tmp)?$)/;
const UNMOUNTABLE_PATH_RE = /[:\x00-\x1f\x7f]/;

function isPathWithin(candidate, root) {
  return candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * Add what links in the mounted folders lead to, at the place where the container looks for it.
 * A link then works in the container as it does on the host.
 */
function expandHostMounts(mounts, { homeDir = os.homedir() } = {}) {
  const realHome = realPathOrNull(homeDir) ?? homeDir;
  const found = new Map();
  const isCovered = (target) => [...found.keys()].some((root) => root !== target && isPathWithin(target, root));
  const queue = mounts.map((mount) => ({ ...mount, isLinkTarget: false }));
  while (queue.length > 0) {
    const { hostPath, containerPath, readOnly, isLinkTarget, linksStay } = queue.shift();
    const real = realPathOrNull(hostPath);
    if (!real || UNMOUNTABLE_PATH_RE.test(real) || UNMOUNTABLE_PATH_RE.test(containerPath)) continue;
    if (found.has(containerPath) || (isLinkTarget && (CONTAINER_OWN_RE.test(containerPath) || isCovered(containerPath)))) continue;
    // A link to the home folder, or above it, would bring everything along.
    if (isPathWithin(realHome, real)) continue;
    found.set(containerPath, { hostPath: real, containerPath, readOnly: readOnly === true, isLinkTarget });
    for (const link of linksStay ? [] : listLinks(real)) {
      let text;
      try {
        text = fs.readlinkSync(path.join(real, link));
      } catch {
        continue;
      }
      const target = path.posix.resolve(path.posix.dirname(`${containerPath}/${link}`), text);
      queue.push({ hostPath: path.join(real, link), containerPath: target, readOnly, isLinkTarget: true });
    }
  }
  // Podman mounts in this order, so a folder comes before what lies in it.
  return [...found.values()]
    .filter((mount) => !mount.isLinkTarget || !isCovered(mount.containerPath))
    .sort((a, b) => a.containerPath.split("/").length - b.containerPath.split("/").length)
    .map(({ hostPath, containerPath, readOnly }) => ({ hostPath, containerPath, readOnly }));
}

function realPathOrNull(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

/** Links in a folder, relative to it. Installed packages and caches only link within themselves. */
function listLinks(rootDir) {
  const links = [];
  const queue = [""];
  for (let budget = 20_000; queue.length > 0 && budget > 0;) {
    const rel = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true });
    } catch {
      continue; // a file, or not readable
    }
    budget -= entries.length;
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) links.push(child);
      else if (entry.isDirectory() && !["node_modules", ".git", "cache"].includes(entry.name)) queue.push(child);
    }
  }
  return links;
}

/** Files that an environment variable names, such as GOOGLE_APPLICATION_CREDENTIALS. */
function listHostEnvFiles({ homeDir, env }) {
  const files = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || !path.isAbsolute(value) || isHostOnlyEnvKey(key)) continue;
    if (isPathWithin(value, homeDir) && fs.statSync(value, { throwIfNoEntry: false })?.isFile()) files.add(path.resolve(value));
  }
  return [...files];
}

/**
 * What the servers in `mcp.json` need from the home folder: a script comes with its project, so it finds its
 * modules. Other programs come alone.
 */
function listMcpServerPaths({ homeDir, cwd }) {
  const paths = new Set();
  for (const file of [path.join(homeDir, ".pi", "agent", "mcp.json"), path.join(cwd, ".pi", "mcp.json")]) {
    let servers;
    try {
      servers = Object.values(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers ?? {});
    } catch {
      continue; // no such file, or not valid
    }
    for (const value of servers.flatMap((server) => [server?.command, server?.cwd, ...[server?.args ?? []].flat()])) {
      if (typeof value !== "string" || !path.isAbsolute(value) || !isPathWithin(value, homeDir) || !fs.existsSync(value)) continue;
      let found = path.resolve(value);
      for (let dir = path.dirname(found); dir !== homeDir && isPathWithin(dir, homeDir); dir = path.dirname(dir)) {
        if (["package.json", "pyproject.toml"].some((name) => fs.existsSync(path.join(dir, name)))) {
          found = dir;
          break;
        }
      }
      paths.add(found);
    }
  }
  return [...paths];
}

/**
 * The user's global git config as git itself sees it in `cwd`, with its includes. A value that is a path in
 * the home folder has the full path.
 * @returns {Array<{ key: string, value: string | null }>}
 */
function readHostGitConfig({ homeDir = os.homedir(), env = process.env, cwd = homeDir, execFn = execFileSync } = {}) {
  let out;
  try {
    out = String(execFn("git", ["config", "--global", "--includes", "--list", "-z"], {
      cwd, env: { ...env, HOME: homeDir }, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }));
  } catch {
    return []; // no git, or no config
  }
  return out.split("\0").filter(Boolean).flatMap((entry) => {
    const end = entry.indexOf("\n");
    const key = end === -1 ? entry : entry.slice(0, end);
    // The includes are part of the list already. The peer has its own path for the ignore file.
    if (/^include(?:if\..*)?\.path$/i.test(key) || key === "core.excludesfile") return [];
    const value = end === -1 ? null : entry.slice(end + 1);
    return [{ key, value: value?.startsWith("~/") ? path.join(homeDir, value.slice(2)) : value }];
  });
}

function formatGitConfig(entries) {
  return entries.map(({ key, value }) => {
    const section = key.slice(0, key.indexOf("."));
    const name = key.slice(key.lastIndexOf(".") + 1);
    const subsection = key.slice(section.length + 1, -name.length - 1);
    const escape = (text) => text.replace(/[\\"]/g, "\\$&");
    const header = subsection ? `[${section} "${escape(subsection)}"]` : `[${section}]`;
    if (value === null) return `${header}\n\t${name}\n`;
    return `${header}\n\t${name} = "${escape(value).replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"\n`;
  }).join("");
}

/** The user's keys, logins and tool config for a local peer, and the SSH agent. */
function listHostHomeMounts({ homeDir = os.homedir(), env = process.env, cwd = homeDir, platform = process.platform } = {}) {
  const mounts = [];
  for (const item of HOST_HOME_ITEMS) {
    const hostPath = path.join(homeDir, item);
    if (!fs.existsSync(hostPath)) continue;
    mounts.push({ hostPath, containerPath: `${CONTAINER_HOME}/${item}` });
    // Config files also name these with the full path of the host, such as IdentityFile.
    mounts.push({ hostPath, containerPath: hostPath });
  }
  for (const file of [...listHostEnvFiles({ homeDir, env }), ...listMcpServerPaths({ homeDir, cwd })]) mounts.push({ hostPath: file, containerPath: file });
  for (const { key, value } of readHostGitConfig({ homeDir, env, cwd })) {
    // Such as core.hooksPath or an ssh signing key. These two only list the user's other repositories.
    if (key === "safe.directory" || key === "maintenance.repo") continue;
    if (value && isPathWithin(value, homeDir) && fs.existsSync(value)) mounts.push({ hostPath: value, containerPath: value });
  }
  // Podman on macOS runs in a virtual machine, which cannot reach a socket of the host.
  if (platform === "linux") {
    const gpgAgent = env.XDG_RUNTIME_DIR && path.join(env.XDG_RUNTIME_DIR, "gnupg", "S.gpg-agent");
    for (const [socket, containerPath] of [[env.SSH_AUTH_SOCK, CONTAINER_SSH_AGENT], [gpgAgent, CONTAINER_GPG_AGENT]]) {
      if (socket && fs.statSync(socket, { throwIfNoEntry: false })?.isSocket()) mounts.push({ hostPath: socket, containerPath });
    }
  }
  return mounts;
}

function isMountableHostMemoryDir(dirPath) {
  return (
    typeof dirPath === "string" &&
    dirPath.trim().length > 0 &&
    path.isAbsolute(dirPath) &&
    !dirPath.includes("..") &&
    !/[:\x00-\x1f\x7f]/.test(dirPath)
  );
}

/** Strict validation pattern for deterministic Podman peer container names (`pi-peer-...`). */
const VALID_PEER_CONTAINER_RE = /^pi-peer-[a-z0-9][a-z0-9._-]{0,55}$/;

function isValidPeerContainerName(value) {
  return typeof value === "string" && VALID_PEER_CONTAINER_RE.test(value);
}

function sanitizeContainerToken(value, maxLen = 20) {
  const cleaned = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, maxLen)
    .replace(/[._-]+$/g, "");
  return cleaned || "peer";
}

/**
 * Deterministic, collision-free Podman container name for a `(project, cname)` identity.
 * Appends an 8-char SHA-256 suffix of exact `${project}\0${cname}` so identities differing
 * only in case or beyond the display prefix never collide.
 */
function buildPeerContainerName(project, cname) {
  const exactProject = String(project ?? "");
  const exactCname = String(cname ?? "");
  const proj = sanitizeContainerToken(exactProject, 20);
  const name = sanitizeContainerToken(exactCname, 20);
  const hash8 = createHash("sha256").update(`${exactProject}\0${exactCname}`).digest("hex").slice(0, 8);
  return `pi-peer-${proj}-${name}-${hash8}`;
}

/** Validate a `--provider` or `--model` CLI token (non-empty, no control chars, whitespace, or leading `-`). */
function isValidPeerModelToken(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x1f\x7f\s]/.test(value) &&
    !value.startsWith("-")
  );
}

function validatePodmanMemory(raw) {
  if (typeof raw !== "string") {
    return { ok: false, error: 'memory must be a string like "4g" or "8192m" (128m–512g)' };
  }
  const trimmed = raw.trim();
  const match = PODMAN_MEMORY_SPEC_RE.exec(trimmed);
  if (!match) {
    return { ok: false, error: `invalid memory "${trimmed}" (expected e.g. "4g" or "8192m", range 128m–512g)` };
  }
  const amount = Number(match[1]);
  const unit = match[2][0].toLowerCase();
  const mult = PODMAN_MEMORY_UNIT_BYTES[unit];
  const bytes = amount * mult;
  if (!Number.isSafeInteger(amount) || !Number.isFinite(bytes) || bytes < MIN_PODMAN_MEMORY_BYTES || bytes > MAX_PODMAN_MEMORY_BYTES) {
    return { ok: false, error: `memory "${trimmed}" out of allowed range (128m–512g)` };
  }
  return { ok: true, value: `${amount}${unit}` };
}

function parseBoundedInt(raw, min, max) {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
  }
  return null;
}

/**
 * Range-validate Podman container resource limits, safely falling back to defaults
 * (`cpus: 4`, `memory: "4g"`, `pidsLimit: 512`) on invalid or out-of-range inputs.
 */
function normalizePodmanResources(raw = {}) {
  const fallbacks = [];

  let cpus = DEFAULT_PODMAN_CPUS;
  if (raw.cpus !== undefined && raw.cpus !== null && raw.cpus !== "") {
    const parsed = parseBoundedInt(raw.cpus, MIN_PODMAN_CPUS, MAX_PODMAN_CPUS);
    if (parsed !== null) {
      cpus = parsed;
    } else {
      fallbacks.push(`cpus=${String(raw.cpus)}->${DEFAULT_PODMAN_CPUS}`);
    }
  }

  let memory = DEFAULT_PODMAN_MEMORY;
  if (raw.memory !== undefined && raw.memory !== null && raw.memory !== "") {
    const res = validatePodmanMemory(raw.memory);
    if (res.ok) {
      memory = res.value;
    } else {
      fallbacks.push(`memory=${String(raw.memory)}->${DEFAULT_PODMAN_MEMORY}`);
    }
  }

  let pidsLimit = DEFAULT_PIDS_LIMIT;
  if (raw.pidsLimit !== undefined && raw.pidsLimit !== null && raw.pidsLimit !== "") {
    const parsed = parseBoundedInt(raw.pidsLimit, MIN_PODMAN_PIDS_LIMIT, MAX_PODMAN_PIDS_LIMIT);
    if (parsed !== null) {
      pidsLimit = parsed;
    } else {
      fallbacks.push(`pidsLimit=${String(raw.pidsLimit)}->${DEFAULT_PIDS_LIMIT}`);
    }
  }

  return { cpus, memory, pidsLimit, fallbacks };
}

/**
 * Extract and normalize `--cpus`, `--memory`, and `--pids-limit` from supervisor CLI args.
 */
function parseSupervisorPodmanFlags(argv = []) {
  const flag = (name) => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  return normalizePodmanResources({
    cpus: flag("cpus"),
    memory: flag("memory"),
    pidsLimit: flag("pids-limit"),
  });
}

const PASSED_PI_ENV_KEYS = new Set([
  "PI_LOG_LEVEL",
  "PI_COMS_INSTANCE_ID",
  "PI_COMS_SHUTDOWN_TOKEN",
  "PI_COMS_PARENT_SESSION_ID",
]);

/** Variables that describe the host itself, or the session of its Pi. A container has its own. */
const HOST_ONLY_ENV_RE = new RegExp(`^(?:${[
  "PI_.*", "__PI_.*",
  "PATH", "MANPATH", "INFOPATH", "PYTHONPATH", "NODE_PATH", "GOPATH", "CLASSPATH", "PKG_CONFIG_PATH", "LD_.*", "DYLD_.*",
  "HOME", "USER", "USERNAME", "LOGNAME", "SHELL", "PWD", "OLDPWD", "SHLVL", "_", "HOST", "HOSTNAME", "container",
  "TERM.*", "COLORTERM", "TMUX.*", "TMP", "TEMP", "TMPDIR", "LANG", "LANGUAGE", "LC_.*",
  "DISPLAY", "WAYLAND_.*", "XAUTHORITY", "XDG_.*", "DBUS_.*", "INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_.*",
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "SSH_ASKPASS.*", "GPG_TTY", "GPG_AGENT_INFO",
  "NODE_OPTIONS", "npm_.*", "NPM_CONFIG_PREFIX", "PYTHONHOME", "VIRTUAL_ENV.*", "CONDA_.*",
  "GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|PREFIX|EXEC_PATH|ASKPASS|CONFIG.*)",
].join("|")})$`);

function isHostOnlyEnvKey(key) {
  return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || (HOST_ONLY_ENV_RE.test(key) && !PASSED_PI_ENV_KEYS.has(key));
}

/** Hardened git flags preventing repository-controlled `.git/config` hooks/fsmonitor execution on the host. */
const SAFE_GIT_INSPECT_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.sshCommand=false",
  "-c", "core.pager=cat",
  "-c", "core.editor=false",
];

/**
 * The user's environment for a peer: everything but what describes the host. Used by local peers (`-e KEY`)
 * and remote peers (a `0o600` `--env-file`), so no value is ever in a command line.
 * @returns {Array<[string, string]>}
 */
function collectPodmanPassthroughEnvEntries(opts = {}) {
  const out = [];
  for (const [key, val] of Object.entries(opts.env ?? process.env)) {
    if (typeof val !== "string" || val.length === 0 || isHostOnlyEnvKey(key)) continue;
    if (opts.explicitEnvKeys?.has(key) || opts.excludeKeys?.has(key)) continue;
    // A path of the host is only of use when the peer has it too.
    if (
      path.isAbsolute(val) && fs.existsSync(val) &&
      !(opts.hostMounts ?? []).some((mount) => isPathWithin(path.resolve(val), mount.containerPath))
    ) {
      continue;
    }
    if (opts.rejectControlChars && /[\r\n\0]/.test(val)) {
      opts.onSkippedValue?.(key);
      continue;
    }
    out.push([key, val]);
  }
  return out;
}

/**
 * The ChatGPT login of `codex` for a Podman peer, as the value of PI_PEER_CODEX_LOGIN.
 * The copy has no refresh token. That token works once, so a second user of it would sign out the first.
 */
function readCodexPeerLogin({ homeDir = os.homedir(), env = process.env, now = Date.now() } = {}) {
  let auth;
  try {
    auth = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME?.trim() || path.join(homeDir, ".codex"), "auth.json"), "utf8"));
  } catch {
    /* reported below */
  }
  const token = auth?.tokens?.access_token;
  if (typeof token !== "string" || !token) return { problem: "codex is not signed in with ChatGPT on this computer. Ask the user to run `codex login`." };
  let expires = Infinity;
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (typeof exp === "number") expires = exp * 1000;
  } catch {
    /* Not a JWT, so only the server knows when it ends. */
  }
  if (expires <= now) return { problem: "the codex login on this computer has expired. Ask the user to start `codex` once, which renews it." };
  const copy = { ...auth, OPENAI_API_KEY: null, tokens: { ...auth.tokens, refresh_token: "" } };
  return { login: Buffer.from(JSON.stringify(copy)).toString("base64") };
}

function resolveHostGitIdentity(cwd, execFn = execFileSync) {
  const readKey = (key) => {
    try {
      return String(
        execFn("git", ["config", "--get", key], {
          cwd,
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      ).trim();
    } catch {
      return "";
    }
  };
  return { name: readKey("user.name"), email: readKey("user.email") };
}

function expandHomeDirPath(rawPath, homeDir = os.homedir()) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

const hostGlobalGitignoreCache = new Map();
const hostGlobalGitignoreInFlight = new Map();
let hostGlobalGitignoreCacheGen = 0;
let hostGlobalGitignoreOverride = undefined;

function resetHostGlobalGitignoreCache() {
  hostGlobalGitignoreCacheGen += 1;
  hostGlobalGitignoreCache.clear();
  hostGlobalGitignoreInFlight.clear();
  hostGlobalGitignoreOverride = undefined;
}

function setHostGlobalGitignoreOverride(filePath) {
  hostGlobalGitignoreCacheGen += 1;
  hostGlobalGitignoreOverride = filePath;
}

function validateRegularReadableFile(candidatePath, log) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(candidatePath)) return null;
  if (!path.isAbsolute(candidatePath)) return null;
  let realPath;
  try {
    realPath = fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(realPath)) return null;
  try {
    const st = fs.statSync(realPath);
    if (!st.isFile()) {
      log?.warn?.("host_global_gitignore_not_regular_file", { candidatePath, realPath });
      return null;
    }
    fs.accessSync(realPath, fs.constants.R_OK);
    return realPath;
  } catch {
    return null;
  }
}

async function validateRegularReadableFileAsync(candidatePath, log) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(candidatePath)) return null;
  if (!path.isAbsolute(candidatePath)) return null;
  let realPath;
  try {
    realPath = await fs.promises.realpath(candidatePath);
  } catch {
    return null;
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(realPath)) return null;
  try {
    const st = await fs.promises.stat(realPath);
    if (!st.isFile()) {
      log?.warn?.("host_global_gitignore_not_regular_file", { candidatePath, realPath });
      return null;
    }
    await fs.promises.access(realPath, fs.constants.R_OK);
    return realPath;
  } catch {
    return null;
  }
}

function buildGlobalGitignoreLookupContext(opts = {}) {
  const gitBin = typeof opts.gitBin === "string" && opts.gitBin.trim() ? opts.gitBin.trim() : "git";
  const baseEnv = opts.env ?? process.env;
  const homeDir =
    typeof opts.homeDir === "string" && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : (typeof baseEnv.HOME === "string" && baseEnv.HOME.trim() ? baseEnv.HOME.trim() : os.homedir());

  const lookupEnv = { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" };
  if (opts.homeDir !== undefined && opts.env === undefined) {
    lookupEnv.HOME = homeDir;
    delete lookupEnv.XDG_CONFIG_HOME;
    delete lookupEnv.GIT_CONFIG_GLOBAL;
  }
  const xdgHome = typeof lookupEnv.XDG_CONFIG_HOME === "string" ? lookupEnv.XDG_CONFIG_HOME.trim() : "";
  const fallbackPath = xdgHome
    ? path.join(xdgHome, "git", "ignore")
    : path.join(homeDir, ".config", "git", "ignore");

  return { gitBin, homeDir, lookupEnv, fallbackPath };
}

function resolveHostGlobalGitignore(opts = {}) {
  const { gitBin, homeDir, lookupEnv, fallbackPath } = buildGlobalGitignoreLookupContext(opts);
  const useCache =
    !opts.bypassCache &&
    opts.env === undefined &&
    opts.homeDir === undefined &&
    opts.execFileSync === undefined;

  if (useCache) {
    if (hostGlobalGitignoreOverride !== undefined) {
      return hostGlobalGitignoreOverride;
    }
    if (hostGlobalGitignoreCache.has(gitBin)) {
      return hostGlobalGitignoreCache.get(gitBin) ?? null;
    }
  }

  const log = opts.logger;
  const execFn = opts.execFileSync ?? execFileSync;

  let configured = false;
  let candidate = "";
  try {
    const out = String(
      execFn(
        gitBin,
        [...SAFE_GIT_INSPECT_FLAGS, "config", "--global", "--path", "--get", "core.excludesfile"],
        {
          encoding: "utf8",
          timeout: 3000,
          env: lookupEnv,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ),
    ).trim();
    configured = true;
    candidate = out ? expandHomeDirPath(out, homeDir) : "";
  } catch {
    configured = false;
  }

  let resolved = null;
  if (configured) {
    resolved = candidate ? validateRegularReadableFile(candidate, log) : null;
  } else {
    resolved = validateRegularReadableFile(fallbackPath, log);
  }

  if (useCache) {
    hostGlobalGitignoreCache.set(gitBin, resolved);
  }
  log?.debug?.("host_global_gitignore_resolved", { gitBin, configured, resolved });
  return resolved;
}

async function resolveHostGlobalGitignoreAsync(opts = {}) {
  const { gitBin, homeDir, lookupEnv, fallbackPath } = buildGlobalGitignoreLookupContext(opts);
  const useCache =
    !opts.bypassCache &&
    opts.env === undefined &&
    opts.homeDir === undefined &&
    opts.execFile === undefined;

  if (useCache) {
    if (hostGlobalGitignoreOverride !== undefined) {
      return hostGlobalGitignoreOverride;
    }
    if (hostGlobalGitignoreCache.has(gitBin)) {
      return hostGlobalGitignoreCache.get(gitBin) ?? null;
    }
    const pending = hostGlobalGitignoreInFlight.get(gitBin);
    if (pending) {
      return pending;
    }
  }

  const log = opts.logger;
  const execFn = opts.execFile ?? execFileAsync;
  const generation = hostGlobalGitignoreCacheGen;

  const lookupPromise = (async () => {
    let configured = false;
    let candidate = "";
    try {
      const res = await execFn(
        gitBin,
        [...SAFE_GIT_INSPECT_FLAGS, "config", "--global", "--path", "--get", "core.excludesfile"],
        {
          encoding: "utf8",
          timeout: 3000,
          env: lookupEnv,
        },
      );
      const out = String(typeof res === "string" ? res : (res?.stdout ?? "")).trim();
      configured = true;
      candidate = out ? expandHomeDirPath(out, homeDir) : "";
    } catch {
      configured = false;
    }

    let resolved = null;
    if (configured) {
      resolved = candidate ? await validateRegularReadableFileAsync(candidate, log) : null;
    } else {
      resolved = await validateRegularReadableFileAsync(fallbackPath, log);
    }

    if (useCache && generation === hostGlobalGitignoreCacheGen && hostGlobalGitignoreOverride === undefined) {
      hostGlobalGitignoreCache.set(gitBin, resolved);
    }
    log?.debug?.("host_global_gitignore_resolved_async", { gitBin, configured, resolved });
    return resolved;
  })();

  if (useCache) {
    hostGlobalGitignoreInFlight.set(gitBin, lookupPromise);
    try {
      return await lookupPromise;
    } finally {
      if (hostGlobalGitignoreInFlight.get(gitBin) === lookupPromise) {
        hostGlobalGitignoreInFlight.delete(gitBin);
      }
    }
  }

  return lookupPromise;
}

function isMountableHostGlobalGitignore(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.trim().length > 0 &&
    path.isAbsolute(filePath) &&
    !/[:\r\n\x00-\x1f\x7f]/.test(filePath)
  );
}

function isMountableHostQodoDir(dirPath) {
  return (
    typeof dirPath === "string" &&
    dirPath.trim().length > 0 &&
    path.isAbsolute(dirPath) &&
    !/[:\r\n\x00-\x1f\x7f]/.test(dirPath)
  );
}

function isSafeRelativeContainerPath(relPath) {
  return (
    typeof relPath === "string" &&
    relPath.length > 0 &&
    !relPath.startsWith("/") &&
    !relPath.includes("\\") &&
    !relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..") &&
    !/[\r\n\x00-\x1f\x7f]/.test(relPath)
  );
}

function resolveHostQodoLauncher(hostQodoDir) {
  if (!isMountableHostQodoDir(hostQodoDir)) return null;
  let realDir;
  try {
    realDir = fs.realpathSync(hostQodoDir);
  } catch {
    return null;
  }
  if (!isMountableHostQodoDir(realDir)) return null;
  for (const [name, kind] of [["qodo.mjs", "mjs"], ["qodo", "bin"]]) {
    const binPath = path.join(realDir, "bin", name);
    try {
      const realBin = fs.realpathSync(binPath);
      if (!realBin.startsWith(`${realDir}${path.sep}`)) continue;
      const st = fs.statSync(realBin);
      if (!st.isFile()) continue;
      fs.accessSync(realBin, fs.constants.R_OK);
      const relPath = path.relative(realDir, realBin).split(path.sep).join("/");
      if (!isSafeRelativeContainerPath(relPath)) continue;
      return { kind, relPath };
    } catch {
      continue;
    }
  }
  return null;
}

function resolveHostQodoDir(homeDir = os.homedir(), opts = {}) {
  const log = opts?.logger;
  if (typeof homeDir !== "string" || !homeDir.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(homeDir)) return null;
  const candidate = path.join(homeDir, ".qodo");
  if (!path.isAbsolute(candidate)) return null;
  let realDir;
  try {
    realDir = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isMountableHostQodoDir(realDir)) {
    log?.warn?.("host_qodo_dir_unmountable", { candidate, realDir });
    return null;
  }
  try {
    const st = fs.statSync(realDir);
    if (!st.isDirectory()) return null;
    fs.accessSync(realDir, fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    return null;
  }
  if (!resolveHostQodoLauncher(realDir)) {
    log?.debug?.("host_qodo_dir_missing_binary", { realDir });
    return null;
  }
  log?.debug?.("host_qodo_dir_resolved", { realDir });
  return realDir;
}

/**
 * Collect strictly allowlisted host `~/.qodo` auth/config files for remote Podman mirroring
 * (`/opt/host-qodo:ro`). Never copies host binaries/libexec across machines and rejects
 * symlinks escaping `~/.qodo`.
 */
function collectHostQodoAuthFiles(homeDir = os.homedir(), opts = {}) {
  const candidateDir =
    typeof opts.qodoDir === "string" && opts.qodoDir.trim()
      ? opts.qodoDir.trim()
      : (typeof homeDir === "string" && homeDir.trim() ? path.join(homeDir.trim(), ".qodo") : "");
  if (!candidateDir || /[\r\n\x00-\x1f\x7f]/.test(candidateDir)) return [];
  let realDir;
  try {
    realDir = fs.realpathSync(candidateDir);
    const st = fs.statSync(realDir);
    if (!st.isDirectory()) return [];
  } catch {
    return [];
  }

  const collected = [];
  for (const name of HOST_QODO_ALLOWLIST_FILES) {
    const rawPath = path.join(realDir, name);
    try {
      const realFile = fs.realpathSync(rawPath);
      if (realFile !== realDir && !realFile.startsWith(`${realDir}${path.sep}`)) {
        opts.logger?.warn?.("host_qodo_file_symlink_escape_skipped", { name, realFile });
        continue;
      }
      const st = fs.statSync(realFile);
      if (!st.isFile()) continue;
      fs.accessSync(realFile, fs.constants.R_OK);
      collected.push({
        name,
        sourcePath: realFile,
        mode: name === "auth.key" ? 0o600 : 0o644,
      });
    } catch {
      /* optional file absent or unreadable */
    }
  }
  return collected;
}

function stageHostGlobalGitignoreForPodman(sandboxDir, hostGlobalGitignorePath, opts = {}) {
  if (!hostGlobalGitignorePath) return null;
  if (isMountableHostGlobalGitignore(hostGlobalGitignorePath)) {
    return hostGlobalGitignorePath;
  }
  const log = opts.logger;
  const validated = validateRegularReadableFile(hostGlobalGitignorePath, log);
  if (!validated) return null;

  const stagedPath = path.join(sandboxDir, "gitignore.global.seed");
  if (!isMountableHostGlobalGitignore(stagedPath)) {
    log?.warn?.("host_global_gitignore_stage_path_unmountable", { stagedPath });
    return null;
  }
  try {
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
    try {
      const existing = fs.lstatSync(stagedPath);
      if (existing.isDirectory() || existing.isSymbolicLink()) {
        fs.rmSync(stagedPath, { recursive: true, force: true });
      }
    } catch { /* destination does not exist */ }
    fs.copyFileSync(validated, stagedPath);
    fs.chmodSync(stagedPath, 0o600);
    log?.debug?.("host_global_gitignore_staged_copy", { source: validated, stagedPath });
    return stagedPath;
  } catch (err) {
    log?.warn?.("host_global_gitignore_stage_failed", {
      source: validated,
      stagedPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function formatGitconfigSeed(identity, opts = {}) {
  const lines = [];
  if (identity?.name || identity?.email) {
    lines.push("[user]");
    if (identity.name) lines.push(`\tname = ${identity.name}`);
    if (identity.email) lines.push(`\temail = ${identity.email}`);
  }
  if (isMountableHostGlobalGitignore(opts.hostGlobalGitignorePath)) {
    lines.push("[core]", `\texcludesFile = ${CONTAINER_GLOBAL_GITIGNORE_PATH}`);
  }
  lines.push("[safe]", "\tdirectory = *");
  return `${formatGitConfig(opts.hostConfig ?? [])}${lines.join("\n")}\n`;
}

function writeGitconfigSeed(sandboxDir, sourceCwd, opts = {}) {
  const seedPath = path.join(sandboxDir, "gitconfig.seed");
  const identity = opts.identity ?? resolveHostGitIdentity(sourceCwd, opts.execFileSync ?? execFileSync);
  const content = formatGitconfigSeed(identity, {
    hostGlobalGitignorePath: opts.hostGlobalGitignorePath,
    hostConfig: readHostGitConfig({ cwd: sourceCwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) }),
  });
  fs.writeFileSync(seedPath, content, { mode: 0o600 });
  return seedPath;
}

/**
 * Shared Podman container `settings.json` object builder used by BOTH local `prepareSandboxAgentDir()`
 * and the pack for remote peers.
 */
function buildContainerSettingsJson(hostSettings, opts = {}) {
  const basePackages = opts.defaultPackages ?? [
    CONTAINER_PI_CONFIG_DIR,
    "/opt/node_modules/@myk-org/pi-vertex-claude",
    "/opt/node_modules/pi-web-access",
  ];
  const extraPackages = opts.extraPackages ?? [];
  const extensions = opts.extensions ?? [];
  const skills = opts.skills ?? [];
  const prompts = opts.prompts ?? [];

  // Paths and commands of the host, and what this function sets itself.
  const { shellPath, sessionDir, npmCommand, themes, packages: _p, extensions: _e, skills: _s, prompts: _r, ...sameAsHost } = hostSettings;
  return {
    ...sameAsHost,
    enableInstallTelemetry: false,
    packages: [...basePackages, ...extraPackages],
    ...(extensions.length > 0 ? { extensions } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(prompts.length > 0 ? { prompts } : {}),
  };
}

/**
 * Single authoritative `podman run` argv builder for BOTH local (`scripts/coms-peer-supervisor.mjs`)
 * and remote (`extensions/coms/coms-peers.ts`) Podman COMS peers.
 */
function buildPodmanRunArgs(opts) {
  const containerName = opts.containerName || buildPeerContainerName(opts.project, opts.cname);
  if (!isValidPeerContainerName(containerName)) {
    throw new Error(`Invalid Podman peer container name: "${containerName}"`);
  }
  const { cpus, memory, pidsLimit } = normalizePodmanResources({
    cpus: opts.cpus,
    memory: opts.memory,
    pidsLimit: opts.pidsLimit,
  });
  const pidashHost = opts.pidashHost || DEFAULT_PIDASH_HOST;
  const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
  const gid = opts.gid ?? (typeof process.getgid === "function" ? process.getgid() : 1000);
  const env = opts.env ?? process.env;
  const containerWorkspace = opts.containerWorkspacePath || opts.workspacePath;

  const args = [
    "run",
    "-d",
    "--name", containerName,
    "--init",
    "--cpus", String(cpus),
    "--memory", String(memory),
    "--pids-limit", String(pidsLimit),
  ];

  if (!opts.deferUsernsAndSelinux) {
    if (uid !== 0 && gid !== 0) {
      args.push("--userns=keep-id:uid=1000,gid=1000");
    }
    if (opts.selinuxEnforcing === true) {
      args.push("--security-opt", "label=disable");
    }
  }

  if (Array.isArray(opts.extraPodmanFlags) && opts.extraPodmanFlags.length > 0) {
    args.push(...opts.extraPodmanFlags);
  }

  if (opts.piConfigDir) {
    args.push("-v", `${opts.piConfigDir}:${CONTAINER_PI_CONFIG_DIR}:ro`);
  }
  args.push("-v", `${opts.agentDir}:${CONTAINER_AGENT_DIR}:rw`);

  const hostMounts = (opts.hostMounts ?? []).filter((mount) =>
    path.isAbsolute(mount.hostPath) && path.isAbsolute(mount.containerPath) &&
    !UNMOUNTABLE_PATH_RE.test(mount.hostPath + mount.containerPath));
  for (const mount of hostMounts) {
    args.push("-v", `${mount.hostPath}:${mount.containerPath}:${mount.readOnly ? "ro" : "rw"}`);
  }
  // gpg keeps its sockets here. Otherwise it would put them into ~/.gnupg, over those of the host.
  if (hostMounts.some((mount) => mount.containerPath === `${CONTAINER_HOME}/.gnupg`)) {
    args.push("--mount", "type=tmpfs,destination=/run/user/1000,tmpfs-mode=0700,chown=true");
  }

  const hasHostGlobalGitignore = isMountableHostGlobalGitignore(opts.hostGlobalGitignorePath);
  const hasHostQodoDir = isMountableHostQodoDir(opts.hostQodoDir);
  const hasHostGlobalMemoryDir = isMountableHostMemoryDir(opts.hostGlobalMemoryDir);
  const hasHostGlobalDataDir = isMountableHostMemoryDir(opts.hostGlobalDataDir);
  const workspaceMemoryTarget = path.join(containerWorkspace, ".pi", "memory");
  const workspaceDataTarget = path.join(containerWorkspace, ".pi", "data");
  const hasHostProjectMemoryDir =
    isMountableHostMemoryDir(opts.hostProjectMemoryDir) &&
    isMountableHostMemoryDir(opts.workspacePath) &&
    path.resolve(opts.hostProjectMemoryDir) !== path.resolve(workspaceMemoryTarget);
  const hasHostProjectDataDir =
    isMountableHostMemoryDir(opts.hostProjectDataDir) &&
    isMountableHostMemoryDir(opts.workspacePath) &&
    path.resolve(opts.hostProjectDataDir) !== path.resolve(workspaceDataTarget);
  const hasValidPidashPort = Number.isInteger(opts.pidashPort) && opts.pidashPort > 0 && opts.pidashPort <= 65535;
  const effectivePidashPort = hasValidPidashPort ? opts.pidashPort : undefined;
  const hasWsHub =
    Number.isInteger(opts.wsHubPort) &&
    opts.wsHubPort > 0 &&
    opts.wsHubPort <= 65535 &&
    opts.wsHubEnabled !== false;
  const wsHubHost =
    typeof opts.wsHubHost === "string" && opts.wsHubHost.trim() && !/[\s/\\@\x00-\x1f]/.test(opts.wsHubHost.trim())
      ? opts.wsHubHost.trim()
      : DEFAULT_PI_WS_HOST;

  if (opts.entrypointPath) {
    args.push("-v", `${opts.entrypointPath}:${CONTAINER_ENTRYPOINT_PATH}:ro`);
  }
  if (opts.gitconfigSeedPath) {
    args.push("-v", `${opts.gitconfigSeedPath}:/opt/gitconfig.seed:ro`);
  }
  if (hasHostGlobalGitignore) {
    args.push("-v", `${opts.hostGlobalGitignorePath}:${CONTAINER_GLOBAL_GITIGNORE_PATH}:ro`);
  }
  if (hasHostQodoDir) {
    args.push("-v", `${opts.hostQodoDir}:${CONTAINER_HOST_QODO_DIR}:ro`);
  }
  if (hasHostGlobalMemoryDir) {
    args.push("-v", `${opts.hostGlobalMemoryDir}:/home/peer/.pi/memory:rw`);
  }
  if (hasHostGlobalDataDir) {
    args.push("-v", `${opts.hostGlobalDataDir}:/home/peer/.pi/data:rw`);
  }
  args.push("-v", `${opts.workspacePath}:${containerWorkspace}:rw`);
  if (hasHostProjectMemoryDir) {
    args.push("-v", `${opts.hostProjectMemoryDir}:${workspaceMemoryTarget}:rw`);
  }
  if (hasHostProjectDataDir) {
    args.push("-v", `${opts.hostProjectDataDir}:${workspaceDataTarget}:rw`);
  }
  if (!hasWsHub && !opts.envFile && opts.comsDir && opts.project) {
    const projectComsDir = path.join(opts.comsDir, "projects", opts.project);
    args.push("-v", `${projectComsDir}:${projectComsDir}:rw`);
  }
  args.push("-w", containerWorkspace);

  if (opts.envFile) {
    args.push("--env-file", opts.envFile, opts.imageTag, CONTAINER_ENTRYPOINT_PATH);
    return args;
  }

  const envFlags = [
    "-e", "PI_COMS_SUPERVISED_PEER=1",
    "-e", `PI_CODING_AGENT_DIR=${CONTAINER_AGENT_DIR}`,
    ...(opts.comsDir ? ["-e", `PI_COMS_DIR=${opts.comsDir}`] : []),
    "-e", `PI_COMS_CONTAINER_NAME=${containerName}`,
    "-e", `PI_PIDASH_HOST=${pidashHost}`,
    "-e", `PI_PEER_CNAME=${opts.cname ?? ""}`,
    "-e", `PI_PEER_PROJECT=${opts.project ?? ""}`,
  ];
  if (hasWsHub) {
    const urlHost = wsHubHost.includes(":") ? `[${wsHubHost}]` : wsHubHost;
    const wsHubUrl = `${opts.wsHubSecure ? "wss" : "ws"}://${urlHost}:${opts.wsHubPort}/ws/peer`;
    envFlags.push(
      "-e", `PI_WS_HOST=${wsHubHost}`,
      "-e", `PI_WS_PORT=${opts.wsHubPort}`,
      "-e", `PI_WS_URL=${wsHubUrl}`,
    );
    if (opts.wsHubTokenEnv === true || (env && typeof env.PI_WS_TOKEN === "string" && env.PI_WS_TOKEN.length > 0)) {
      envFlags.push("-e", "PI_WS_TOKEN");
    }
    // The mounted settings name the hub with the token of the host: the peer has to use its own one.
    if (opts.wsHubRemote) envFlags.push("-e", `PI_WS_REMOTE_URL=${wsHubUrl}`, "-e", "PI_WS_REMOTE_TOKEN");
  }
  const inheritedBoundaryMode = String(opts.env?.PI_CWD_BOUNDARY_MODE ?? process.env.PI_CWD_BOUNDARY_MODE ?? "").trim().toLowerCase();
  if (inheritedBoundaryMode === "ask" || inheritedBoundaryMode === "deny") {
    envFlags.push("-e", `PI_CWD_BOUNDARY_MODE=${inheritedBoundaryMode}`);
    envFlags.push("-e", `PI_CWD_BOUNDARY_ROOT=${containerWorkspace}`);
  }
  if (effectivePidashPort) {
    envFlags.push("-e", `PI_PIDASH_PORT=${effectivePidashPort}`);
  }
  if (
    hasHostQodoDir &&
    opts.hostQodoLauncher &&
    isSafeRelativeContainerPath(opts.hostQodoLauncher.relPath)
  ) {
    if (opts.hostQodoLauncher.kind === "mjs") {
      envFlags.push("-e", `PI_PEER_HOST_QODO_MJS_REL=${opts.hostQodoLauncher.relPath}`);
    } else if (opts.hostQodoLauncher.kind === "bin") {
      envFlags.push("-e", `PI_PEER_HOST_QODO_BIN_REL=${opts.hostQodoLauncher.relPath}`);
    }
  }
  if (opts.purpose) {
    envFlags.push("-e", `PI_PEER_PURPOSE=${opts.purpose}`);
  }
  if (opts.session) {
    envFlags.push("-e", `PI_PEER_SESSION=${opts.session}`);
  } else if (opts.sessionId) {
    envFlags.push("-e", `PI_PEER_SESSION_ID=${opts.sessionId}`);
  } else if (opts.continueSession === true) {
    envFlags.push("-e", "PI_PEER_CONTINUE=1");
  }
  if (opts.reloaded === true) {
    envFlags.push("-e", "PI_PEER_RELOADED=1");
  }
  const hasProvider = opts.provider !== undefined && opts.provider !== null && opts.provider !== "";
  const hasModel = opts.model !== undefined && opts.model !== null && opts.model !== "";
  if (hasProvider !== hasModel) {
    throw new Error("buildPodmanRunArgs requires both provider and model together");
  }
  if (hasProvider) {
    if (!isValidPeerModelToken(opts.provider)) {
      throw new Error(`Invalid Podman peer provider: "${String(opts.provider)}"`);
    }
    envFlags.push("-e", `PI_PEER_PROVIDER=${opts.provider}`);
  }
  if (hasModel) {
    if (!isValidPeerModelToken(opts.model)) {
      throw new Error(`Invalid Podman peer model: "${String(opts.model)}"`);
    }
    envFlags.push("-e", `PI_PEER_MODEL=${opts.model}`);
  }
  const explicitParentSessionId = typeof opts.parentSessionId === "string" ? opts.parentSessionId.trim() : "";
  const hasExplicitParentSessionId = Boolean(explicitParentSessionId) && !/[\x00-\x1f]/.test(explicitParentSessionId);
  if (hasExplicitParentSessionId) {
    envFlags.push("-e", `PI_COMS_PARENT_SESSION_ID=${explicitParentSessionId}`);
  }
  if (hostMounts.some((mount) => mount.containerPath === CONTAINER_SSH_AGENT)) {
    envFlags.push("-e", `SSH_AUTH_SOCK=${CONTAINER_SSH_AGENT}`);
  }
  const explicitEnvKeys = new Set();
  for (let i = 0; i < envFlags.length; i++) {
    if (envFlags[i] === "-e" && typeof envFlags[i + 1] === "string") {
      const eqIdx = envFlags[i + 1].indexOf("=");
      if (eqIdx > 0) explicitEnvKeys.add(envFlags[i + 1].slice(0, eqIdx));
      i++;
    }
  }
  const passthroughEntries = collectPodmanPassthroughEnvEntries({
    env,
    hostMounts,
    explicitEnvKeys,
  });
  for (const [key] of passthroughEntries) {
    envFlags.push("-e", key);
  }
  // Only a login that the caller chose, never one that happens to be in the environment.
  if (opts.codexLogin === true) envFlags.push("-e", "PI_PEER_CODEX_LOGIN");

  args.push(...envFlags, opts.imageTag, CONTAINER_ENTRYPOINT_PATH);
  return args;
}

module.exports = {
  DEFAULT_PODMAN_CPUS,
  MIN_PODMAN_CPUS,
  MAX_PODMAN_CPUS,
  DEFAULT_PODMAN_MEMORY,
  DEFAULT_PIDS_LIMIT,
  MIN_PODMAN_PIDS_LIMIT,
  MAX_PODMAN_PIDS_LIMIT,
  DEFAULT_PIDASH_PORT,
  DEFAULT_PIDASH_HOST,
  DEFAULT_PI_WS_PORT,
  DEFAULT_PI_WS_HOST,
  CONTAINER_PI_CONFIG_DIR,
  CONTAINER_ENTRYPOINT_PATH,
  CONTAINER_AGENT_DIR,
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  CONTAINER_HOST_QODO_DIR,
  HOST_PACKAGES_CONTAINER_ROOT,
  BUNDLED_CONTAINER_PACKAGES,
  HOST_QODO_ALLOWLIST_FILES,
  EXCLUDED_DYNAMIC_FILE_RE,
  VALID_PEER_CONTAINER_RE,
  SAFE_GIT_INSPECT_FLAGS,
  isMountableHostMemoryDir,
  isValidPeerContainerName,
  sanitizeContainerToken,
  buildPeerContainerName,
  isValidPeerModelToken,
  validatePodmanMemory,
  normalizePodmanResources,
  parseSupervisorPodmanFlags,
  HOST_AGENT_FILES,
  CONTAINER_LOGIN_ROOT,
  LOGIN_FILES,
  HOST_AGENT_DIRS,
  HOST_PI_FILES,
  HOST_HOME_ITEMS,
  CONTAINER_HOME,
  expandHostMounts,
  listHostEnvFiles,
  listHostHomeMounts,
  readHostGitConfig,
  collectPodmanPassthroughEnvEntries,
  readCodexPeerLogin,
  resolveHostGitIdentity,
  resetHostGlobalGitignoreCache,
  setHostGlobalGitignoreOverride,
  resolveHostGlobalGitignore,
  resolveHostGlobalGitignoreAsync,
  isMountableHostGlobalGitignore,
  isMountableHostQodoDir,
  resolveHostQodoLauncher,
  resolveHostQodoDir,
  collectHostQodoAuthFiles,
  stageHostGlobalGitignoreForPodman,
  formatGitconfigSeed,
  writeGitconfigSeed,
  buildContainerSettingsJson,
  buildPodmanRunArgs,
};
