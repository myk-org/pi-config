#!/usr/bin/env node
/**
 * Host-agnostic rootless Podman COMS peer image builder, tag hasher,
 * non-blocking file-locked background pre-warm, workspace isolator, and `podman run` argv builder.
 *
 * Zero hardcoded host paths, usernames, UIDs, or Pi versions.
 * All runtime logging goes through `createLoggerCore` (never `console.*`).
 */

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createLoggerCore } from "../extensions/shared/logger-core.mjs";
import { appendGuardedLogLine, resolveGuardedLogPath } from "../extensions/shared/install-logger.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_BASE_IMAGE = "registry.fedoraproject.org/fedora:45";
export const IMAGE_REPO = "localhost/pi-peer";
/** Kept in sync with `extensions/shared/pi-version.ts`. */
export const MIN_PI_VERSION = "1.8.0";
export const DEFAULT_PODMAN_CPUS = 4;
export const MIN_PODMAN_CPUS = 1;
export const MAX_PODMAN_CPUS = 128;
export const DEFAULT_PODMAN_MEMORY = "4g";
export const DEFAULT_PIDS_LIMIT = 512;
export const MIN_PODMAN_PIDS_LIMIT = 64;
export const MAX_PODMAN_PIDS_LIMIT = 8192;
const PODMAN_MEMORY_SPEC_RE = /^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$/i;
const PODMAN_MEMORY_UNIT_BYTES = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const MIN_PODMAN_MEMORY_BYTES = 128 * 1024 ** 2;
const MAX_PODMAN_MEMORY_BYTES = 512 * 1024 ** 3;
export const DEFAULT_PIDASH_PORT = 19190;
export const DEFAULT_PIDASH_HOST = "host.containers.internal";
export const DEFAULT_PIDIFF_HOST = "host.containers.internal";
export const DEFAULT_PI_WS_PORT = 19192;
export const DEFAULT_PI_WS_HOST = "host.containers.internal";
export const CONTAINER_PIDASH_BRIDGE_DIR = "/opt/pidash-bridge";
export const CONTAINER_PIDASH_BRIDGE_SOCK = `${CONTAINER_PIDASH_BRIDGE_DIR}/bridge.sock`;
export const CONTAINER_PIDIFF_BRIDGE_DIR = "/run/pi-pidiff";
export const CONTAINER_PIDIFF_BRIDGE_SOCK = `${CONTAINER_PIDIFF_BRIDGE_DIR}/s`;
export const CONTAINER_GLOBAL_GITIGNORE_PATH = "/opt/gitignore.global";
export const CONTAINER_HOST_QODO_DIR = "/opt/host-qodo";
export const MAX_SANDBOX_BACKUPS = 3;
export const PROJECT_PI_RESOURCE_DIRS = ["skills", "agents", "prompts", "rules"];

/** Global `~/.pi/` dynamic, runtime, cache, log, and secret directories never mirrored into Podman peers. */
export const GLOBAL_PI_EXCLUDED_DIRS = new Set([
  "logs",
  "run",
  "tmp",
  "cache",
  "sessions",
  "tasks",
  "coms",
  "coms-net",
  "sandboxes",
  "statuspage",
  "pidiff-ports",
  "blobs",
  "cron",
  "data",
  "cli-model-cache",
  "cli-sessions",
  "cli-specialist-plugin",
  "web-search-cache",
  "pinfo",
  "memory",
  "lsp",
  "pi-config",
  ".git",
]);

/** Project `<repo>/.pi/` dynamic, runtime, log, package-install, and cache directories never synced into Podman workspaces. */
export const PROJECT_PI_EXCLUDED_DIRS = new Set([
  "cron",
  "data",
  "git",
  "memory",
  "npm",
  "run",
  "tasks",
  "tmp",
  "logs",
  "cache",
  ".git",
]);

/** Nested runtime/cache directories skipped inside skill/agent/prompt bundles (preserving legitimate skill data dirs). */
const RESOURCE_BUNDLE_EXCLUDED_DIRS = new Set([
  ".git",
  "cache",
  "logs",
  "tmp",
  "run",
  "sessions",
  "sandboxes",
  "coms",
  "coms-net",
  "statuspage",
  "pidiff-ports",
  "web-search-cache",
  "cli-model-cache",
  "cli-sessions",
  "cli-specialist-plugin",
]);

/** Skill/agent/prompt directories whose bundled lockfiles/databases/templates (e.g. `uv.lock`, `reference.db`) must stay intact. */
const RESOURCE_BUNDLE_DIR_NAMES = new Set(["skills", "agents", "prompts"]);

const EXCLUDED_DYNAMIC_FILE_RE =
  /(?:^\.env$|\.env$|\.log$|\.lock$|\.db$|\.sqlite[^/]*$|\.bak(?:\.|$))/i;

const SECRET_OR_BACKUP_RESOURCE_FILE_RE = /(?:^\.env$|^discord\.env$|^discord-state\.json$|^\.approval-hmac-key$|\.bak\.[^/]+$)/i;

const HOST_SECRET_HOME_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".password-store",
  ".pki",
  ".vault-token",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
]);

const HOST_SECRET_SUBPATHS = [
  [".config", "gh"],
  [".config", "gcloud"],
  [".config", "hub"],
  [".config", "op"],
  [".config", "1Password"],
  [".local", "share", "keyrings"],
];

const SYSTEM_FORBIDDEN_ROOTS = ["/etc", "/proc", "/sys", "/dev", "/root", "/var", "/run", "/boot"];

function isSecretOrBackupResourceFileName(name) {
  if (typeof name !== "string" || !name) return true;
  return SECRET_OR_BACKUP_RESOURCE_FILE_RE.test(name);
}

function hasGitMetadataSegment(resolvedTarget) {
  return resolvedTarget.split(path.sep).includes(".git");
}

function isHostSecretOrSystemTarget(resolvedTarget, realHome, realHostPiDir, realRoots = []) {
  if (hasGitMetadataSegment(resolvedTarget)) return true;
  const baseName = path.basename(resolvedTarget);
  if (
    isSecretOrBackupResourceFileName(baseName) ||
    baseName === "auth.json" ||
    baseName === "pi-config-last-version" ||
    HOST_SECRET_HOME_SEGMENTS.has(baseName)
  ) {
    return true;
  }
  if (realHostPiDir && isWithinRoot(resolvedTarget, realHostPiDir)) {
    const relFromPi = path.relative(realHostPiDir, resolvedTarget);
    if (relFromPi && !relFromPi.startsWith("..")) {
      const firstPiSeg = relFromPi.split(path.sep)[0];
      if (GLOBAL_PI_EXCLUDED_DIRS.has(firstPiSeg)) return true;
    }
  }
  const isUnderUserHome = Boolean(realHome && isWithinRoot(resolvedTarget, realHome));
  if (isUnderUserHome) {
    const relFromHome = path.relative(realHome, resolvedTarget);
    if (relFromHome && !relFromHome.startsWith("..")) {
      const parts = relFromHome.split(path.sep);
      if (HOST_SECRET_HOME_SEGMENTS.has(parts[0])) return true;
      for (const secretParts of HOST_SECRET_SUBPATHS) {
        if (
          parts.length >= secretParts.length &&
          secretParts.every((seg, idx) => parts[idx] === seg)
        ) {
          return true;
        }
      }
    }
  }
  const isUnderProjectRoot =
    Array.isArray(realRoots) && realRoots.some((root) => root && isWithinRoot(resolvedTarget, root));
  // Skip system-root rejection for paths inside the user's real home (e.g. `/var/home/<user>` on
  // Fedora Silverblue/Atomic) or inside an approved project root.
  if (!isUnderUserHome && !isUnderProjectRoot) {
    for (const sysRoot of SYSTEM_FORBIDDEN_ROOTS) {
      if (isWithinRoot(resolvedTarget, sysRoot)) return true;
    }
  }
  return false;
}

const GLOBAL_PI_EXCLUDED_FILES = new Set([
  ".env",
  "discord.env",
  "discord-state.json",
  "pi-config-last-version",
  ".approval-hmac-key",
]);

const PROJECT_PI_EXCLUDED_FILES = new Set([
  ".env",
  ".approval-hmac-key",
]);

/** Static global `~/.pi/` and `~/.pi/agent/` files mirrored read-only into Podman peers when present. */
export const GLOBAL_PI_STATIC_FILE_MOUNTS = [
  { relSource: "pi-config-settings.json", stageName: "pi-config-settings.json", containerPath: "/home/peer/.pi/pi-config-settings.json", base: "pi" },
  { relSource: "pi-config-settings.jsonc", stageName: "pi-config-settings.jsonc", containerPath: "/home/peer/.pi/pi-config-settings.jsonc", base: "pi" },
  { relSource: "web-search.json", stageName: "web-search.json", containerPath: "/home/peer/.pi/web-search.json", base: "pi" },
  { relSource: "mcp.json", stageName: "agent-mcp.json", containerPath: "/home/peer/.pi/agent/mcp.json", base: "agent", agentPlaceholder: "mcp.json" },
  { relSource: "secrets.jsonc", stageName: "agent-secrets.jsonc", containerPath: "/home/peer/.pi/agent/secrets.jsonc", base: "agent", agentPlaceholder: "secrets.jsonc" },
];

/** Static global `~/.pi/` and `~/.pi/agent/` directories mirrored read-only into Podman peers when present. */
export const GLOBAL_PI_STATIC_DIR_MOUNTS = [
  { relSource: "skills", stageName: "host-pi-skills", containerPath: "/home/peer/.pi/skills", base: "pi" },
  { relSource: "rules", stageName: "host-rules", containerPath: "/home/peer/.pi/agent/rules", base: "agent", agentPlaceholderDir: "rules" },
];

const ALLOWED_GLOBAL_PI_CONTAINER_PATHS = new Set([
  ...GLOBAL_PI_STATIC_FILE_MOUNTS.map((m) => m.containerPath),
  ...GLOBAL_PI_STATIC_DIR_MOUNTS.map((m) => m.containerPath),
]);
const ALLOWED_AGENT_EXT_CONFIG_CONTAINER_RE = /^\/home\/peer\/\.pi\/agent\/extensions\/([^/]+\.jsonc?)$/i;

export function isExcludedGlobalPiFileName(name) {
  if (typeof name !== "string" || !name) return true;
  if (GLOBAL_PI_EXCLUDED_FILES.has(name)) return true;
  return EXCLUDED_DYNAMIC_FILE_RE.test(name);
}

export function isExcludedProjectPiFileName(name) {
  if (typeof name !== "string" || !name) return true;
  if (PROJECT_PI_EXCLUDED_FILES.has(name)) return true;
  return EXCLUDED_DYNAMIC_FILE_RE.test(name);
}

export function isExcludedProjectPiDirName(name) {
  if (typeof name !== "string" || !name) return true;
  if (PROJECT_PI_EXCLUDED_DIRS.has(name)) return true;
  if (name.startsWith(".")) return true;
  if (/\.bak(?:\.|$)/i.test(name)) return true;
  return false;
}

export function isMountableHostMemoryDir(dirPath) {
  return (
    typeof dirPath === "string" &&
    dirPath.trim().length > 0 &&
    path.isAbsolute(dirPath) &&
    !dirPath.includes("..") &&
    !/[:\x00-\x1f\x7f]/.test(dirPath)
  );
}

function isSafeSharedPiTargetDir(resolvedDir, realHome, realHostPiDir, allowedPiSubdir, realProjectRoots = []) {
  if (hasGitMetadataSegment(resolvedDir)) return false;
  if (realHostPiDir && isWithinRoot(resolvedDir, realHostPiDir)) {
    const relFromPi = path.relative(realHostPiDir, resolvedDir);
    if (!relFromPi || relFromPi.startsWith("..")) return false;
    const firstPiSeg = relFromPi.split(path.sep)[0];
    // Strictly permit ONLY `~/.pi/<allowedPiSubdir>` inside `~/.pi/` — blocks `~/.pi` itself,
    // `~/.pi/agent` (which holds `auth.json` and `.approval-hmac-key`), and all other subdirs.
    if (firstPiSeg !== allowedPiSubdir) return false;
  }
  const isUnderUserHome = Boolean(realHome && isWithinRoot(resolvedDir, realHome));
  if (isUnderUserHome) {
    const relFromHome = path.relative(realHome, resolvedDir);
    if (relFromHome && !relFromHome.startsWith("..")) {
      const parts = relFromHome.split(path.sep);
      if (HOST_SECRET_HOME_SEGMENTS.has(parts[0])) return false;
      for (const secretParts of HOST_SECRET_SUBPATHS) {
        if (
          parts.length >= secretParts.length &&
          secretParts.every((seg, idx) => parts[idx] === seg)
        ) {
          return false;
        }
      }
    }
  }
  const isUnderProjectRoot =
    Array.isArray(realProjectRoots) &&
    realProjectRoots.some((root) => root && isWithinRoot(resolvedDir, root));
  if (!isUnderUserHome && !isUnderProjectRoot) {
    for (const sysRoot of SYSTEM_FORBIDDEN_ROOTS) {
      if (isWithinRoot(resolvedDir, sysRoot)) return false;
    }
  }
  return true;
}

function resolveHostGlobalSharedPiDir(subdir, homeDir, opts = {}, allowSymlink = true) {
  const log = opts.logger ?? createPodmanLogger();
  const hostPiDir = opts.hostPiDir ?? path.join(homeDir, ".pi");
  const candidate = path.join(hostPiDir, subdir);
  const realHome = safeRealPath(homeDir);
  const realHostPiDir = safeRealPath(hostPiDir);

  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }
  if (!lstat) {
    if (opts.createIfMissing !== true) return null;
    if (!allowSymlink) {
      try {
        if (fs.lstatSync(hostPiDir).isSymbolicLink()) return null;
      } catch (err) {
        if (err?.code !== "ENOENT") return null;
      }
    }
    const candidateRealParent = path.join(realHostPiDir, subdir);
    if (!isSafeSharedPiTargetDir(candidateRealParent, realHome, realHostPiDir, subdir)) {
      log.warn(`sandbox_global_${subdir}_target_rejected`, { candidate, target: candidateRealParent });
      return null;
    }
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      lstat = fs.lstatSync(candidate);
    } catch (err) {
      log.warn(`sandbox_global_${subdir}_mkdir_failed`, { candidate, error: err?.message ?? String(err) });
      return null;
    }
  }

  if (!allowSymlink && lstat.isSymbolicLink()) {
    log.warn(`sandbox_global_${subdir}_symlink_rejected`, { candidate });
    return null;
  }

  let st;
  try {
    st = fs.statSync(candidate);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const resolved = safeRealPath(candidate);
  if (!isMountableHostMemoryDir(resolved) || !isSafeSharedPiTargetDir(resolved, realHome, realHostPiDir, subdir)) {
    log.warn(`sandbox_global_${subdir}_target_rejected`, { candidate, target: resolved });
    return null;
  }
  return resolved;
}

function resolveHostProjectSharedPiDir(subdir, sourceCwd, opts = {}, allowSymlink = true) {
  if (typeof sourceCwd !== "string" || !sourceCwd.trim()) return null;
  const log = opts.logger ?? createPodmanLogger();
  const execFn = opts.execFileSync ?? execFileSync;
  const homeDir = opts.homeDir ?? os.homedir();
  const realHome = safeRealPath(homeDir);
  const realHostPiDir = safeRealPath(path.join(homeDir, ".pi"));
  const relPiSubdir = `.pi/${subdir}`;

  const roots = resolveProjectPiSourceRoots(sourceCwd, execFn);
  const mainRepoRoot = roots[0];
  if (!mainRepoRoot) return null;
  const realProjectRoots = roots.map((r) => safeRealPath(r));

  // Never bind-mount over a git-tracked `.pi/<subdir>` path (either in main repo or sandbox workspace).
  if (listTrackedPathsUnder(mainRepoRoot, relPiSubdir, execFn).size > 0) {
    log.debug(`sandbox_project_${subdir}_tracked_skipped`, { repo: mainRepoRoot });
    return null;
  }
  if (opts.workspaceDir && listTrackedPathsUnder(opts.workspaceDir, relPiSubdir, execFn).size > 0) {
    log.debug(`sandbox_project_${subdir}_tracked_skipped`, { workspaceDir: opts.workspaceDir });
    return null;
  }

  const mainPiDir = path.join(mainRepoRoot, ".pi");
  const candidate = path.join(mainPiDir, subdir);

  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }
  if (!lstat) {
    if (opts.createIfMissing !== true) return null;
    try {
      const piLstat = fs.lstatSync(mainPiDir);
      if (piLstat.isSymbolicLink() || !piLstat.isDirectory()) return null;
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
    }
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      lstat = fs.lstatSync(candidate);
    } catch (err) {
      log.warn(`sandbox_project_${subdir}_mkdir_failed`, { candidate, error: err?.message ?? String(err) });
      return null;
    }
  }

  if (!allowSymlink && lstat.isSymbolicLink()) {
    log.warn(`sandbox_project_${subdir}_symlink_rejected`, { candidate });
    return null;
  }

  let st;
  try {
    st = fs.statSync(candidate);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const resolved = safeRealPath(candidate);
  if (
    !isMountableHostMemoryDir(resolved) ||
    !isSafeSharedPiTargetDir(resolved, realHome, realHostPiDir, subdir, realProjectRoots)
  ) {
    log.warn(`sandbox_project_${subdir}_target_rejected`, { candidate, target: resolved });
    return null;
  }
  if (opts.workspaceDir) {
    const workspaceSubdir = path.resolve(path.join(opts.workspaceDir, ".pi", subdir));
    if (path.resolve(resolved) === workspaceSubdir) return null;
  }
  return resolved;
}

function prepareWorkspaceProjectSharedMountpoint(workspaceDir, subdir, opts = {}) {
  const execFn = opts.execFileSync ?? execFileSync;
  const log = opts.logger ?? createPodmanLogger();
  if (listTrackedPathsUnder(workspaceDir, `.pi/${subdir}`, execFn).size > 0) return false;
  const workspacePiDir = path.join(workspaceDir, ".pi");
  try {
    const piStat = fs.lstatSync(workspacePiDir);
    if (!piStat.isDirectory() || piStat.isSymbolicLink()) return false;
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
    fs.mkdirSync(workspacePiDir, { recursive: true, mode: 0o700 });
  }
  const mountpoint = path.join(workspacePiDir, subdir);
  try {
    const st = fs.lstatSync(mountpoint);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      // Preserve peer-created colliding files or symlinks rather than deleting them on respawn.
      log.warn(`sandbox_project_${subdir}_mountpoint_collision`, { mountpoint });
      return false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
    fs.mkdirSync(mountpoint, { recursive: true, mode: 0o700 });
  }
  ensureWorkspacePiExcluded(workspaceDir);
  return true;
}

/**
 * Resolve host global `~/.pi/memory` for direct `:rw` Podman bind-mounting into `/home/peer/.pi/memory`.
 * Validates against colons/control chars and host secret/system targets; returns `null` when absent
 * (unless `opts.createIfMissing === true`) or unsafe.
 */
export function resolveHostGlobalMemoryDir(homeDir = os.homedir(), opts = {}) {
  return resolveHostGlobalSharedPiDir("memory", homeDir, opts, true);
}

/**
 * Resolve host global `~/.pi/data` (SQLite WAL memory/embeddings/scoring store) for direct `:rw`
 * Podman bind-mounting into `/home/peer/.pi/data`. Rejects symlinks, colons, control chars, and
 * secret/system targets; returns `null` when absent (unless `opts.createIfMissing === true`) or unsafe.
 */
export function resolveHostGlobalDataDir(homeDir = os.homedir(), opts = {}) {
  return resolveHostGlobalSharedPiDir("data", homeDir, opts, false);
}

/**
 * Resolve host main-repository `<main-repo-root>/.pi/memory` for direct `:rw` Podman bind-mounting
 * into `<workspace>/.pi/memory`. Resolves linked worktrees back to the main repository root via
 * `resolveProjectPiSourceRoots`, skips git-tracked `.pi/memory` paths, and validates safety.
 */
export function resolveHostProjectMemoryDir(sourceCwd, opts = {}) {
  return resolveHostProjectSharedPiDir("memory", sourceCwd, opts, true);
}

/**
 * Resolve host main-repository `<main-repo-root>/.pi/data` (SQLite WAL store) for direct `:rw`
 * Podman bind-mounting into `<workspace>/.pi/data`. Resolves linked worktrees back to the main
 * repository root via `resolveProjectPiSourceRoots`, skips git-tracked `.pi/data`, and rejects symlinks.
 */
export function resolveHostProjectDataDir(sourceCwd, opts = {}) {
  return resolveHostProjectSharedPiDir("data", sourceCwd, opts, false);
}

/**
 * Ensure the untracked `<workspaceDir>/.pi/memory` bind-mountpoint directory exists cleanly
 * without dirtying tracked Git paths, and add `.pi/` to `.git/info/exclude`.
 */
export function prepareWorkspaceProjectMemoryMountpoint(workspaceDir, opts = {}) {
  return prepareWorkspaceProjectSharedMountpoint(workspaceDir, "memory", opts);
}

/**
 * Ensure the untracked `<workspaceDir>/.pi/data` bind-mountpoint directory exists cleanly
 * without dirtying tracked Git paths, and add `.pi/` to `.git/info/exclude`.
 */
export function prepareWorkspaceProjectDataMountpoint(workspaceDir, opts = {}) {
  return prepareWorkspaceProjectSharedMountpoint(workspaceDir, "data", opts);
}

export function isAllowedGlobalPiContainerMountPath(containerPath) {
  if (typeof containerPath !== "string" || !containerPath) return false;
  if (containerPath.includes("..") || /[:\x00-\x1f\x7f]/.test(containerPath)) return false;
  if (ALLOWED_GLOBAL_PI_CONTAINER_PATHS.has(containerPath)) return true;
  const extMatch = containerPath.match(ALLOWED_AGENT_EXT_CONFIG_CONTAINER_RE);
  if (extMatch) {
    return !isExcludedGlobalPiFileName(extMatch[1]);
  }
  return false;
}
export const BUNDLED_CONTAINER_PACKAGES = new Set([
  "pi-orchestrator-config",
  "@myk-org/pi-vertex-claude",
  "pi-web-access",
]);
export const MAX_COPY_DEPTH = 32;

const HOST_PACKAGES_CONTAINER_ROOT = "/opt/host-packages";
const PI_PROVIDED_PEER_PACKAGES = new Set([
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
  ...BUNDLED_CONTAINER_PACKAGES,
]);

/** Hardened git flags preventing repository-controlled `.git/config` hooks/fsmonitor execution on the host. */
const SAFE_GIT_INSPECT_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.sshCommand=false",
  "-c", "core.pager=cat",
  "-c", "core.editor=false",
];

/** Strict validation pattern for deterministic Podman peer container names (`pi-peer-...`). */
export const VALID_PEER_CONTAINER_RE = /^pi-peer-[a-z0-9][a-z0-9._-]{0,55}$/;

/** Validate a `--provider` or `--model` CLI token (non-empty, no control chars, whitespace, or leading `-`). */
export function isValidPeerModelToken(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x1f\x7f\s]/.test(value) &&
    !value.startsWith("-")
  );
}

export const DEFAULT_PASSTHROUGH_ENV_KEYS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "PI_LOG_LEVEL",
  "PI_COMS_INSTANCE_ID",
  "PI_COMS_SHUTDOWN_TOKEN",
  "PI_COMS_PARENT_SESSION_ID",
];

/**
 * Provider-specific environment credential keys forwarded by key name (`-e KEY`, never values on argv)
 * when a Podman peer is launched with `--provider <provider>` (#1770). Mirrors `@earendil-works/pi-ai`
 * env-api-keys plus cloud provider auth env vars.
 */
export const PROVIDER_ENV_PASSTHROUGH_MAP = {
  anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  "anthropic-vertex": ["ANTHROPIC_VERTEX_PROJECT_ID", "CLOUD_ML_REGION", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
  openai: ["OPENAI_API_KEY"],
  azure: [
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_BASE_URL",
    "AZURE_OPENAI_RESOURCE_NAME",
    "AZURE_OPENAI_API_VERSION",
    "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  ],
  "azure-openai-responses": [
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_BASE_URL",
    "AZURE_OPENAI_RESOURCE_NAME",
    "AZURE_OPENAI_API_VERSION",
    "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  ],
  google: ["GEMINI_API_KEY"],
  "google-vertex": ["GOOGLE_CLOUD_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
  xai: ["XAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  typesafe: ["TYPESAFE_API_KEY"],
  radius: ["RADIUS_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  huggingface: ["HF_TOKEN"],
  fireworks: ["FIREWORKS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  baseten: ["BASETEN_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  "kimi-coding": ["KIMI_API_KEY"],
  meta: ["META_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID"],
  xiaomi: ["XIAOMI_API_KEY"],
  "xiaomi-token-plan-cn": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  "xiaomi-token-plan-ams": ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
  "xiaomi-token-plan-sgp": ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
  "ant-ling": ["ANT_LING_API_KEY"],
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  "amazon-bedrock": [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_BEARER_TOKEN_BEDROCK",
  ],
};

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Extract explicit `$NAME` and `${NAME}` environment variable references from a Pi `models.json`
 * `apiKey` or header string (skipping leading `!command`, escaped `$$`/`$!`, and bare literals) (#1770).
 */
function extractInterpolatedEnvRefs(raw) {
  if (typeof raw !== "string" || !raw || raw.startsWith("!")) return [];
  const refs = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "$") continue;
    const next = raw[i + 1];
    if (next === "$" || next === "!") {
      i++;
      continue;
    }
    if (next === "{") {
      const end = raw.indexOf("}", i + 2);
      if (end > i + 2) {
        const name = raw.slice(i + 2, end);
        if (SAFE_ENV_KEY_RE.test(name)) refs.push(name);
        i = end;
      }
      continue;
    }
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(i + 1));
    if (match) {
      refs.push(match[0]);
      i += match[0].length;
    }
  }
  return refs;
}

/**
 * Container-control and parent-scrubbed environment keys that custom `models.json`
 * passthrough references must never inject or overwrite (#1770).
 */
const RESERVED_CONTAINER_ENV_KEYS = new Set([
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "RTK_TELEMETRY_DISABLED",
  "QODO_HOME",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_PRIMARY_MODEL",
  "PI_CODING_AGENT_DIR",
  "PI_COMS_DIR",
  "PI_COMS_SUPERVISED_PEER",
  "PI_COMS_CONTAINER_NAME",
  "PI_COMS_INSTANCE_ID",
  "PI_COMS_SHUTDOWN_TOKEN",
  "PI_COMS_PARENT_SESSION_ID",
  "PI_COMS_SPAWN_INSTANCE_ID",
  "PI_CWD_BOUNDARY_MODE",
  "PI_CWD_BOUNDARY_ROOT",
  "PI_PEER_HOME",
  "PI_PEER_CNAME",
  "PI_PEER_PROJECT",
  "PI_PEER_PURPOSE",
  "PI_PEER_SESSION",
  "PI_PEER_PROVIDER",
  "PI_PEER_MODEL",
  "PI_PIDASH_HOST",
  "PI_PIDASH_PORT",
  "PI_PIDASH_BRIDGE_SOCK",
  "PI_PIDIFF_HOST",
  "PI_PIDIFF_PORT",
  "PI_PIDIFF_BRIDGE_SOCK",
  "__PI_CONFIG_SESSION_ID",
  "__PI_PARENT_SESSION_ID",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_NAME",
]);

/**
 * Resolve additional provider-scoped env credential keys to forward into a Podman peer container
 * by key name (`-e KEY`) from built-in provider mappings and optional `models.json` `$NAME`/`${NAME}`
 * references matching Pi's `provider-composer` contract:
 * - Provider `headers` are always extracted (resolved in Pi's auth layer before model headers).
 * - When `modelId` is supplied, model headers spread `{ ...modelOverrides[id]?.headers, ...chatDefinition?.headers }`
 *   so non-conflicting override headers survive for built-in, custom, and extension models alike while
 *   same-key custom headers override them.
 * - Excludes reserved container-control variables (#1770).
 */
export function resolveProviderPassthroughEnvKeys(provider, hostModelsJsonPath = null, modelId = null) {
  if (typeof provider !== "string" || !provider.trim()) return [];
  const normalized = provider.trim();
  const targetModel = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
  const mapped = Object.hasOwn(PROVIDER_ENV_PASSTHROUGH_MAP, normalized)
    ? PROVIDER_ENV_PASSTHROUGH_MAP[normalized]
    : undefined;
  const keys = new Set(Array.isArray(mapped) ? mapped : []);
  const addEnvRefs = (raw) => {
    for (const ref of extractInterpolatedEnvRefs(raw)) {
      if (!RESERVED_CONTAINER_ENV_KEYS.has(ref)) {
        keys.add(ref);
      }
    }
  };
  const addHeaderObjRefs = (headers) => {
    if (!headers || typeof headers !== "object") return;
    for (const val of Object.values(headers)) addEnvRefs(val);
  };
  if (typeof hostModelsJsonPath === "string" && hostModelsJsonPath.trim()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hostModelsJsonPath, "utf8"));
      const providers = parsed?.providers;
      const entry =
        providers && typeof providers === "object" && Object.hasOwn(providers, normalized)
          ? providers[normalized]
          : null;
      if (entry && typeof entry === "object") {
        addEnvRefs(entry.apiKey); // pragma: allowlist secret
        // Pi resolves provider headers in its auth layer before merging model headers.
        addHeaderObjRefs(entry.headers);
        if (targetModel) {
          const modelsList = Array.isArray(entry.models) ? entry.models : [];
          const overridesObj =
            entry.modelOverrides && typeof entry.modelOverrides === "object" ? entry.modelOverrides : null;
          const chatDef = modelsList.find((m) => m && m.id === targetModel);
          const overrideHeaders =
            overridesObj && Object.hasOwn(overridesObj, targetModel) ? overridesObj[targetModel]?.headers : undefined;
          const combined = {
            ...(overrideHeaders && typeof overrideHeaders === "object" ? overrideHeaders : undefined),
            ...(chatDef?.headers && typeof chatDef.headers === "object" ? chatDef.headers : undefined),
          };
          addHeaderObjRefs(combined);
        }
      }
    } catch {
      /* ignore missing/unreadable models.json */
    }
  }
  return [...keys];
}

const LEVEL_ORDER = { off: -1, debug: 0, info: 1, warn: 2, error: 3 };

let cachedHostPiVersion = null;

export function clearCachedHostPiVersion() {
  cachedHostPiVersion = null;
}

export function createPodmanLogger(logPath = resolveDefaultBuildPaths().logPath) {
  const levelName = (process.env.PI_LOG_COMS || process.env.PI_LOG_LEVEL || "info").toLowerCase();
  const minimum = LEVEL_ORDER[levelName] ?? LEVEL_ORDER.info;
  return createLoggerCore("podman-peer", "podman-peer", {
    isLevelEnabled: (level) => minimum >= 0 && (LEVEL_ORDER[level] ?? 1) >= minimum,
    write: (line) => {
      appendGuardedLogLine(logPath, line);
    },
  });
}

export function resolveDefaultBuildPaths(homeDir = os.homedir()) {
  return {
    lockPath: path.join(homeDir, ".pi", "run", "podman-peer-build.lock"),
    statusPath: path.join(homeDir, ".pi", "run", "podman-peer-build.status.json"),
    logPath: resolveGuardedLogPath(homeDir, "coms", "podman-build.log"),
  };
}

/** Per-container sandboxes live under `~/.pi/sandboxes/<container>` (or `PI_COMS_SANDBOX_DIR`) — outside `~/.pi/coms/`. */
export function resolveSandboxBaseDir(homeDir, env = process.env) {
  if (homeDir !== undefined) {
    return path.join(homeDir, ".pi", "sandboxes");
  }
  const configured = (env?.PI_COMS_SANDBOX_DIR || "").trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".pi", "sandboxes");
}

export function resolvePackageRoot(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..");
}

export function isValidPeerContainerName(value) {
  return typeof value === "string" && VALID_PEER_CONTAINER_RE.test(value);
}

export function validateBaseImage(baseImage) {
  if (typeof baseImage !== "string" || !baseImage.trim()) {
    return { ok: false, error: "coms_peer_sandbox_base_image must be a non-empty pinned image reference" };
  }
  const ref = baseImage.trim();
  if (/[\s"'`$;|&<>\\\x00-\x1f]/.test(ref)) {
    return { ok: false, error: `Invalid base image reference: "${ref}"` };
  }
  if (ref.includes("@sha256:")) {
    return /^.+@sha256:[a-f0-9]{64}$/i.test(ref)
      ? { ok: true, value: ref }
      : { ok: false, error: `Invalid digest-pinned base image reference: "${ref}"` };
  }
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  if (lastColon <= lastSlash) {
    return { ok: false, error: `Base image "${ref}" must specify an explicit pinned tag (never untagged or :latest)` };
  }
  const tag = ref.slice(lastColon + 1);
  if (!tag || tag.toLowerCase() === "latest") {
    return { ok: false, error: `Base image "${ref}" must not use floating :latest tag` };
  }
  return { ok: true, value: ref };
}

export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

function readPiVersionFromEnvPackageDir() {
  const dir = (process.env.PI_PACKAGE_DIR || "").trim();
  if (!dir) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (pkg?.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") {
      return pkg.version;
    }
  } catch { /* fall through */ }
  return null;
}

function validateParsedPiVersion(raw, minVersion) {
  const parsed = parseSemver(raw);
  if (!parsed) {
    throw new Error(
      `Could not parse host Pi version "${raw}"; requires >= ${minVersion}. Run \`pi update\` and restart Pi.`,
    );
  }
  const cmp = compareSemver(parsed.version, minVersion);
  if (cmp === null || cmp < 0) {
    throw new Error(
      `Host Pi version ${parsed.version} is below required minimum ${minVersion}. Run \`pi update\` and restart Pi.`,
    );
  }
  return parsed.version;
}

export function detectHostPiVersion(opts = {}) {
  const minVersion = opts.minVersion ?? MIN_PI_VERSION;
  const hasCustomOverride = Boolean(opts.piVersion || opts.execFileSync);
  if (!hasCustomOverride && cachedHostPiVersion) {
    return validateParsedPiVersion(cachedHostPiVersion, minVersion);
  }

  let raw = opts.piVersion;
  if (!raw && !opts.execFileSync) {
    raw = readPiVersionFromEnvPackageDir();
  }
  if (!raw) {
    const execFn = opts.execFileSync ?? execFileSync;
    try {
      raw = String(execFn("pi", ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] })).trim();
    } catch (err) {
      throw new Error(
        `Could not detect host Pi version via \`pi --version\`: ${err?.message ?? err}. Run \`pi update\` and restart Pi.`,
      );
    }
  }
  const version = validateParsedPiVersion(raw, minVersion);
  if (!hasCustomOverride) cachedHostPiVersion = version;
  return version;
}

export async function detectHostPiVersionAsync(opts = {}) {
  const minVersion = opts.minVersion ?? MIN_PI_VERSION;
  const hasCustomOverride = Boolean(opts.piVersion || opts.execFile);
  if (!hasCustomOverride && cachedHostPiVersion) {
    return validateParsedPiVersion(cachedHostPiVersion, minVersion);
  }

  let raw = opts.piVersion;
  if (!raw && !opts.execFile) {
    raw = readPiVersionFromEnvPackageDir();
  }
  if (!raw) {
    const execFn = opts.execFile ?? execFileAsync;
    try {
      const out = await execFn("pi", ["--version"], { encoding: "utf8", timeout: 5000 });
      raw = String(typeof out === "string" ? out : out?.stdout ?? "").trim();
    } catch (err) {
      throw new Error(
        `Could not detect host Pi version via \`pi --version\`: ${err?.message ?? err}. Run \`pi update\` and restart Pi.`,
      );
    }
  }
  const version = validateParsedPiVersion(raw, minVersion);
  if (!hasCustomOverride) cachedHostPiVersion = version;
  return version;
}

export function computePeerImageHash(inputs) {
  const payload = JSON.stringify({
    containerfile: inputs.containerfileContent ?? "",
    installPy: inputs.installPyContent ?? "",
    installSourcesPy: inputs.installSourcesContent ?? "",
    baseImage: inputs.baseImage,
    piVersion: inputs.piVersion,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

export function buildPeerImageTag(hash) {
  return `${IMAGE_REPO}:${hash}`;
}

function finalizeTargetPeerImage(opts, baseImageValue, piVersion) {
  const pkgRoot = opts.packageRoot ?? resolvePackageRoot();
  const containerfilePath = opts.containerfilePath ?? path.join(pkgRoot, "Containerfile.peer");
  const installPyPath = opts.installPyPath ?? path.join(pkgRoot, "scripts", "install.py");
  const installSourcesPath = opts.installSourcesPath ?? path.join(pkgRoot, "scripts", "install_sources.py");

  const containerfileContent = opts.containerfileContent ?? fs.readFileSync(containerfilePath, "utf8");
  const installPyContent = opts.installPyContent ?? fs.readFileSync(installPyPath, "utf8");
  const installSourcesContent = opts.installSourcesContent
    ?? (fs.existsSync(installSourcesPath) ? fs.readFileSync(installSourcesPath, "utf8") : "");

  const hash = computePeerImageHash({
    containerfileContent,
    installPyContent,
    installSourcesContent,
    baseImage: baseImageValue,
    piVersion,
  });
  return {
    baseImage: baseImageValue,
    piVersion,
    hash,
    tag: buildPeerImageTag(hash),
    containerfilePath,
    installPyPath,
    installSourcesPath,
  };
}

export function resolveTargetPeerImage(opts = {}) {
  const baseImageInput = opts.baseImage ?? DEFAULT_BASE_IMAGE;
  const baseCheck = validateBaseImage(baseImageInput);
  if (!baseCheck.ok) {
    throw new Error(baseCheck.error);
  }
  const piVersion = detectHostPiVersion({ piVersion: opts.piVersion, execFileSync: opts.execFileSync });
  return finalizeTargetPeerImage(opts, baseCheck.value, piVersion);
}

export async function resolveTargetPeerImageAsync(opts = {}) {
  const baseImageInput = opts.baseImage ?? DEFAULT_BASE_IMAGE;
  const baseCheck = validateBaseImage(baseImageInput);
  if (!baseCheck.ok) {
    throw new Error(baseCheck.error);
  }
  const piVersion = await detectHostPiVersionAsync({ piVersion: opts.piVersion, execFile: opts.execFile });
  return finalizeTargetPeerImage(opts, baseCheck.value, piVersion);
}

export function sanitizeContainerToken(value, maxLen = 20) {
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
export function buildPeerContainerName(project, cname) {
  const exactProject = String(project ?? "");
  const exactCname = String(cname ?? "");
  const proj = sanitizeContainerToken(exactProject, 20);
  const name = sanitizeContainerToken(exactCname, 20);
  const hash8 = createHash("sha256").update(`${exactProject}\0${exactCname}`).digest("hex").slice(0, 8);
  return `pi-peer-${proj}-${name}-${hash8}`;
}

export function isSelinuxEnforcing(readFileFn = fs.readFileSync) {
  try {
    return String(readFileFn("/sys/fs/selinux/enforce", "utf8")).trim() === "1";
  } catch {
    return false;
  }
}

/**
 * Normalize a git remote URL to credential-free HTTPS.
 * Strips any embedded URL username/password so secrets are never written into container `.git/config`.
 */
export function rewriteRemoteToHttps(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let candidate = null;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else {
    const scpMatch = trimmed.match(/^[^@\s]+@([^:\s/]+):(.+)$/);
    if (scpMatch) {
      candidate = `https://${scpMatch[1]}/${scpMatch[2].replace(/^\/+/, "")}`;
    } else {
      const sshMatch = trimmed.match(/^ssh:\/\/(?:[^@\s/]+@)?([^/\s]+)\/(.+)$/i);
      if (sshMatch) {
        candidate = `https://${sshMatch[1]}/${sshMatch[2].replace(/^\/+/, "")}`;
      }
    }
  }
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname) return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveHostGitIdentity(cwd, execFn = execFileSync) {
  const readKey = (key) => {
    try {
      return String(execFn("git", ["config", "--get", key], { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })).trim();
    } catch {
      return "";
    }
  };
  return { name: readKey("user.name"), email: readKey("user.email") };
}

const hostGlobalGitignoreCache = new Map();
const hostGlobalGitignoreInFlight = new Map();
let hostGlobalGitignoreCacheGen = 0;
let hostGlobalGitignoreOverride = undefined;

export function resetHostGlobalGitignoreCache() {
  hostGlobalGitignoreCacheGen += 1;
  hostGlobalGitignoreCache.clear();
  hostGlobalGitignoreInFlight.clear();
  hostGlobalGitignoreOverride = undefined;
}

export function setHostGlobalGitignoreOverride(filePath) {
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

/**
 * Resolve the host user's global gitignore file safely via `git config --global --path --get core.excludesfile`
 * (falling back to `$XDG_CONFIG_HOME/git/ignore` or `<homeDir>/.config/git/ignore`), verifying it resolves to
 * an existing, readable regular file (not a directory, FIFO, socket, or broken symlink).
 */
export function resolveHostGlobalGitignore(opts = {}) {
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
      return hostGlobalGitignoreCache.get(gitBin);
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
    candidate = out ? expandHomePath(out, homeDir) : "";
  } catch {
    configured = false;
  }

  let resolved = null;
  if (configured) {
    // Explicit `core.excludesfile = ""` disables Git's default XDG fallback.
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

/**
 * Async non-blocking counterpart to `resolveHostGlobalGitignore` so daemon refresh paths
 * never stall the Node event loop on a cold cache.
 */
export async function resolveHostGlobalGitignoreAsync(opts = {}) {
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
      return hostGlobalGitignoreCache.get(gitBin);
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
      candidate = out ? expandHomePath(out, homeDir) : "";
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

export function isMountableHostGlobalGitignore(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.trim().length > 0 &&
    path.isAbsolute(filePath) &&
    !/[:\r\n\x00-\x1f\x7f]/.test(filePath)
  );
}

export function isMountableHostQodoDir(dirPath) {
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

/**
 * Resolve the container-relative launcher path (`bin/qodo.mjs` preferred over `bin/qodo`)
 * inside a host `~/.qodo` directory. Resolving symlinks to a directory-relative POSIX path
 * ensures in-tree absolute host symlinks remain valid after mounting at `/opt/host-qodo`.
 */
export function resolveHostQodoLauncher(hostQodoDir) {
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

/**
 * Resolve the host user's `~/.qodo` directory for read-only Podman mounting (`/opt/host-qodo:ro`).
 * Validates the resolved directory exists, is readable/traversable, has no Podman `-v`-breaking
 * colons or control characters, and contains `bin/qodo.mjs` or `bin/qodo`.
 */
export function resolveHostQodoDir(homeDir = os.homedir(), opts = {}) {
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
 * Prepare a Podman `-v`-safe host path for the host's global gitignore file.
 * Paths without colons or control characters are returned directly for live `:ro` mounting;
 * valid regular files whose host path contains `:` (which Podman `-v` splits on) are copied
 * into `<sandboxDir>/gitignore.global.seed` so the container receives the exact same patterns.
 */
export function stageHostGlobalGitignoreForPodman(sandboxDir, hostGlobalGitignorePath, opts = {}) {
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
      error: err?.message ?? String(err),
    });
    return null;
  }
}

export function formatGitconfigSeed(identity, opts = {}) {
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
  return `${lines.join("\n")}\n`;
}

export function writeGitconfigSeed(sandboxDir, sourceCwd, opts = {}) {
  const seedPath = path.join(sandboxDir, "gitconfig.seed");
  const identity = opts.identity ?? resolveHostGitIdentity(sourceCwd, opts.execFileSync ?? execFileSync);
  const content = formatGitconfigSeed(identity, {
    hostGlobalGitignorePath: opts.hostGlobalGitignorePath,
  });
  fs.writeFileSync(seedPath, content, { mode: 0o600 });
  return seedPath;
}

export function resolveHostOriginHttpsUrl(cwd, execFn = execFileSync) {
  try {
    const raw = String(execFn("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })).trim();
    return rewriteRemoteToHttps(raw);
  } catch {
    return null;
  }
}

function expandHomePath(rawPath, homeDir = os.homedir()) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function isWithinRoot(candidatePath, rootPath) {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

function toPosixRelPath(relPath) {
  return relPath.split(path.sep).join("/");
}

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function copyFilePreservingExec(srcFile, dstFile, stat) {
  try {
    const existing = fs.lstatSync(dstFile);
    if (existing.isDirectory() || existing.isSymbolicLink()) {
      fs.rmSync(dstFile, { recursive: true, force: true });
    }
  } catch { /* destination does not exist */ }
  fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o700 });
  fs.copyFileSync(srcFile, dstFile);
  try {
    // Keep owner read/write so later refresh/cleanup rmSync never hits EACCES on 0o444 host files,
    // while preserving any executable bit on bundled skill scripts.
    fs.chmodSync(dstFile, (stat.mode & 0o777) | 0o600);
  } catch { /* best-effort */ }
}

function copyDirDereferencedInner(
  srcDir,
  dstDir,
  ancestors,
  depth,
  skipNames,
  validateRealTarget,
  shouldSkipEntry,
  stats,
  log,
) {
  if (depth > MAX_COPY_DEPTH) {
    log.warn("sandbox_host_tree_max_depth", { srcDir, depth });
    stats.skipped += 1;
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (err) {
    log.warn("sandbox_host_tree_readdir_failed", { srcDir, error: err?.code || err?.message || String(err) });
    stats.skipped += 1;
    stats.dirReadErrors += 1;
    return;
  }

  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const entrySrc = path.join(srcDir, entry.name);
    const entryDst = path.join(dstDir, entry.name);

    let entryStat;
    try {
      entryStat = fs.statSync(entrySrc);
    } catch (err) {
      log.warn("sandbox_host_tree_entry_skipped", {
        path: entrySrc,
        error: err?.code || err?.message || String(err),
      });
      stats.skipped += 1;
      continue;
    }

    if (shouldSkipEntry && shouldSkipEntry(entry.name, entryStat.isDirectory())) {
      stats.skipped += 1;
      continue;
    }

    let realTarget;
    try {
      realTarget = fs.realpathSync(entrySrc);
    } catch (err) {
      log.warn("sandbox_host_tree_realpath_failed", {
        path: entrySrc,
        error: err?.code || err?.message || String(err),
      });
      stats.skipped += 1;
      continue;
    }

    if (validateRealTarget && !validateRealTarget(realTarget, entrySrc)) {
      log.warn("sandbox_host_tree_target_rejected", { path: entrySrc, target: realTarget });
      stats.skipped += 1;
      continue;
    }

    if (entryStat.isDirectory()) {
      if (ancestors.has(realTarget)) {
        log.warn("sandbox_host_tree_symlink_loop", { path: entrySrc, target: realTarget });
        stats.skipped += 1;
        continue;
      }
      try {
        const existing = fs.lstatSync(entryDst);
        if (!existing.isDirectory() || existing.isSymbolicLink()) {
          fs.rmSync(entryDst, { recursive: true, force: true });
        }
      } catch { /* does not exist */ }
      fs.mkdirSync(entryDst, { recursive: true, mode: 0o755 });
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(realTarget);
      copyDirDereferencedInner(
        entrySrc,
        entryDst,
        nextAncestors,
        depth + 1,
        skipNames,
        validateRealTarget,
        shouldSkipEntry,
        stats,
        log,
      );
    } else if (entryStat.isFile()) {
      try {
        copyFilePreservingExec(entrySrc, entryDst, entryStat);
        stats.copiedFiles += 1;
      } catch (err) {
        log.warn("sandbox_host_tree_copy_failed", {
          src: entrySrc,
          dst: entryDst,
          error: err?.code || err?.message || String(err),
        });
        stats.skipped += 1;
      }
    } else {
      log.debug("sandbox_host_tree_special_skipped", { path: entrySrc });
      stats.skipped += 1;
    }
  }
}

/**
 * Safely copy a host file or directory tree with symlink dereferencing.
 * - Guards against broken symlinks, ELOOP, max depth, and ancestor symlink loops.
 * - Optionally validates every resolved symlink/file target via `validateRealTarget(realTarget, srcPath)`.
 * - Propagates directory read failures (`incomplete: true`) without overwriting an existing destination.
 * - Skips `.git` metadata by default and skips non-regular special files (FIFOs/sockets/devices).
 * - Never throws on missing optional host directories; logs skipped entries via `createLoggerCore`.
 */
export function syncHostTreeDereferenced(srcPath, dstPath, opts = {}) {
  const log = opts.logger ?? createPodmanLogger();
  const skipNames = opts.skipNames instanceof Set
    ? opts.skipNames
    : new Set(Array.isArray(opts.skipNames) ? opts.skipNames : [".git"]);
  const cleanDestination = opts.cleanDestination !== false;
  const validateRealTarget = typeof opts.validateRealTarget === "function" ? opts.validateRealTarget : null;
  const shouldSkipEntry = typeof opts.shouldSkipEntry === "function" ? opts.shouldSkipEntry : null;

  const clearDstIfClean = () => {
    if (cleanDestination && fs.existsSync(dstPath)) {
      try { fs.rmSync(dstPath, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  };

  let rootStat;
  try {
    rootStat = fs.statSync(srcPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      clearDstIfClean();
      // Distinguish a genuinely absent path from a broken top-level symlink.
      let isBrokenSymlink = false;
      try { isBrokenSymlink = fs.lstatSync(srcPath).isSymbolicLink(); } catch { /* absent */ }
      if (isBrokenSymlink) {
        log.warn("sandbox_host_tree_broken_symlink", { srcPath });
        return { synced: false, copiedFiles: 0, skipped: 1, isFile: false, incomplete: false };
      }
      log.debug("sandbox_host_tree_missing", { srcPath });
      return { synced: false, copiedFiles: 0, skipped: 0, isFile: false, incomplete: false };
    }
    log.warn("sandbox_host_tree_unreadable", {
      srcPath,
      error: err?.code || err?.message || String(err),
    });
    return { synced: false, copiedFiles: 0, skipped: 1, isFile: false, incomplete: true };
  }

  const rootRealPath = safeRealPath(srcPath);
  if (validateRealTarget && !validateRealTarget(rootRealPath, srcPath)) {
    clearDstIfClean();
    log.warn("sandbox_host_tree_target_rejected", { path: srcPath, target: rootRealPath });
    return { synced: false, copiedFiles: 0, skipped: 1, isFile: rootStat.isFile(), incomplete: false };
  }

  if (rootStat.isFile()) {
    try {
      copyFilePreservingExec(srcPath, dstPath, rootStat);
      return { synced: true, copiedFiles: 1, skipped: 0, isFile: true, incomplete: false };
    } catch (err) {
      log.warn("sandbox_host_tree_file_copy_failed", {
        srcPath,
        dstPath,
        error: err?.code || err?.message || String(err),
      });
      return { synced: false, copiedFiles: 0, skipped: 1, isFile: true, incomplete: true };
    }
  }

  if (!rootStat.isDirectory()) {
    clearDstIfClean();
    log.warn("sandbox_host_tree_unsupported_type", { srcPath });
    return { synced: false, copiedFiles: 0, skipped: 1, isFile: false, incomplete: false };
  }

  const stats = { copiedFiles: 0, skipped: 0, dirReadErrors: 0 };

  if (!cleanDestination) {
    fs.mkdirSync(dstPath, { recursive: true, mode: 0o755 });
    copyDirDereferencedInner(
      srcPath,
      dstPath,
      new Set([rootRealPath]),
      0,
      skipNames,
      validateRealTarget,
      shouldSkipEntry,
      stats,
      log,
    );
    const incomplete = stats.dirReadErrors > 0;
    return {
      synced: !incomplete,
      copiedFiles: stats.copiedFiles,
      skipped: stats.skipped,
      isFile: false,
      incomplete,
    };
  }

  const parentDir = path.dirname(dstPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const stagingDir = path.join(parentDir, `.${path.basename(dstPath)}.staging.${process.pid}.${Date.now()}`);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
  try {
    copyDirDereferencedInner(
      srcPath,
      stagingDir,
      new Set([rootRealPath]),
      0,
      skipNames,
      validateRealTarget,
      shouldSkipEntry,
      stats,
      log,
    );
    if (stats.dirReadErrors > 0) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
      log.warn("sandbox_host_tree_incomplete_preserved", { srcPath, dstPath, dirReadErrors: stats.dirReadErrors });
      return { synced: false, copiedFiles: 0, skipped: stats.skipped, isFile: false, incomplete: true };
    }
    fs.rmSync(dstPath, { recursive: true, force: true });
    fs.renameSync(stagingDir, dstPath);
    return { synced: true, copiedFiles: stats.copiedFiles, skipped: stats.skipped, isFile: false, incomplete: false };
  } catch (err) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    log.warn("sandbox_host_tree_sync_failed", {
      srcPath,
      dstPath,
      error: err?.code || err?.message || String(err),
    });
    return { synced: false, copiedFiles: 0, skipped: stats.skipped + 1, isFile: false, incomplete: true };
  }
}

/**
 * Resolve project roots for `.pi/{skills,agents,prompts}` in ascending precedence order:
 * main repository root (when `sourceCwd` is a linked worktree) → worktree top-level → `sourceCwd`.
 */
export function resolveProjectPiSourceRoots(sourceCwd, execFn = execFileSync) {
  const resolvedSource = path.resolve(sourceCwd);
  const candidates = [];
  const safeGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };

  try {
    const rawCommon = String(execFn(
      "git",
      [...SAFE_GIT_INSPECT_FLAGS, "rev-parse", "--git-common-dir"],
      { cwd: resolvedSource, encoding: "utf8", timeout: 3000, env: safeGitEnv, stdio: ["ignore", "pipe", "ignore"] },
    )).trim();
    if (rawCommon) {
      const absCommon = path.resolve(resolvedSource, rawCommon);
      if (path.basename(absCommon) === ".git") {
        candidates.push(path.dirname(absCommon));
      }
    }
  } catch { /* not a worktree or git unavailable */ }

  try {
    const rawTop = String(execFn(
      "git",
      [...SAFE_GIT_INSPECT_FLAGS, "rev-parse", "--show-toplevel"],
      { cwd: resolvedSource, encoding: "utf8", timeout: 3000, env: safeGitEnv, stdio: ["ignore", "pipe", "ignore"] },
    )).trim();
    if (rawTop) {
      candidates.push(path.resolve(rawTop));
    }
  } catch { /* fallback to resolvedSource */ }

  candidates.push(resolvedSource);

  const unique = [];
  const seen = new Set();
  for (const dir of candidates) {
    const normalized = path.resolve(dir);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

const MAX_LOCK_INT_FILE_BYTES = 64;

function readRegularSmallIntFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_LOCK_INT_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    const val = Number.parseInt(raw, 10);
    return Number.isSafeInteger(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

const DEFAULT_BIND_ADDRESS = "127.0.0.1";
const MAX_SETTINGS_JSON_BYTES = 256 * 1024;

/** Mirror of `extensions/shared/lan-host.ts#parseBindAddress` for plain-Node `.mjs` callers (#1568 /reload-safe). */
function parseBindAddress(raw) {
  if (typeof raw !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice(1, -1);
    if (!inner || inner.includes("%") || !net.isIPv6(inner)) return null;
    return inner;
  }
  if (trimmed.includes("%")) return null;
  if (net.isIP(trimmed) === 0) return null;
  return trimmed;
}

function normalizeIpAddress(addr) {
  if (!addr) return "";
  let normalized = addr.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice(7);
    if (net.isIPv4(tail)) return tail;
  }
  if (net.isIPv6(normalized)) {
    try {
      const canon = new URL(`http://[${normalized}]/`).hostname.slice(1, -1).toLowerCase();
      const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canon);
      if (v4Mapped) {
        const hi = Number.parseInt(v4Mapped[1], 16);
        const lo = Number.parseInt(v4Mapped[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return canon;
    } catch {
      return normalized;
    }
  }
  return normalized;
}

function formatHostForUrl(host) {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/** Mirror of `extensions/shared/lan-host.ts#resolveLocalProbeHost` for plain-Node host bridges. */
export function resolveLocalProbeHost(bind) {
  const parsed = parseBindAddress(bind) ?? DEFAULT_BIND_ADDRESS;
  const canonical = normalizeIpAddress(parsed);
  if (canonical === "::" || canonical === "::1") {
    return "::1";
  }
  if (canonical === "0.0.0.0") {
    return "127.0.0.1";
  }
  return canonical || parsed;
}

function parseValidPort(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : null;
  }
  return null;
}

function readBoundedJsonObject(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SETTINGS_JSON_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isInsideOsTmpDir(dirPath) {
  try {
    const resolvedTmp = path.resolve(os.tmpdir());
    const resolvedDir = path.resolve(dirPath);
    const rel = path.relative(resolvedTmp, resolvedDir);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function resolveEffectiveGlobalSettingsPath(opts = {}) {
  if (typeof opts.globalSettingsPath === "string" && opts.globalSettingsPath.trim()) {
    return opts.globalSettingsPath.trim();
  }
  if (typeof opts.homeDir === "string" && opts.homeDir.trim()) {
    return path.join(opts.homeDir.trim(), ".pi", "pi-config-settings.json");
  }
  const env = opts.env ?? process.env;
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    const envHome = typeof env?.HOME === "string" ? env.HOME.trim() : "";
    if (envHome && isInsideOsTmpDir(envHome)) {
      return path.join(envHome, ".pi", "pi-config-settings.json");
    }
    return null;
  }
  return path.join(os.homedir(), ".pi", "pi-config-settings.json");
}

/**
 * Resolve a host daemon's configured global bind address (`pidash_bind` or `pidiff_bind`):
 * explicit `opts.bind` → env var → global `~/.pi/pi-config-settings.json` → `127.0.0.1`.
 */
export function resolveHostDaemonBind(settingKey, envKey, opts = {}) {
  const explicit = parseBindAddress(opts.bind);
  if (explicit) return explicit;
  const env = opts.env ?? process.env;
  const fromEnv = parseBindAddress(env?.[envKey]);
  if (fromEnv) return fromEnv;
  const globalPath = resolveEffectiveGlobalSettingsPath(opts);
  const globalObj = globalPath ? readBoundedJsonObject(globalPath) : null;
  const fromGlobal = parseBindAddress(globalObj?.[settingKey]);
  if (fromGlobal) return fromGlobal;
  return DEFAULT_BIND_ADDRESS;
}

/**
 * Dynamically resolve the host PiDash dial target `{ bind, host, port }` from live host
 * settings/env so host UDS→TCP bridges survive live `pidash_bind` / `pidash_port` rebinds.
 * Port precedence: project → env (`PI_PIDASH_PORT`) → global → `fallbackPort` → default.
 */
export function resolveHostPidashTarget(sourceCwd = "", opts = {}) {
  const bind = resolveHostDaemonBind("pidash_bind", "PI_PIDASH_BIND", opts);
  const host = resolveLocalProbeHost(bind);
  const env = opts.env ?? process.env;
  const roots = Array.isArray(opts.projectRoots)
    ? opts.projectRoots
    : (typeof sourceCwd === "string" && sourceCwd.trim()
      ? resolveProjectPiSourceRoots(sourceCwd, opts.execFileSync ?? execFileSync)
      : []);

  let port = null;
  for (let i = roots.length - 1; i >= 0; i--) {
    const projectObj = readBoundedJsonObject(path.join(roots[i], ".pi", "pi-config-settings.json"));
    const fromProject = parseValidPort(projectObj?.pidash_port);
    if (fromProject !== null) {
      port = fromProject;
      break;
    }
  }
  if (port === null) {
    port = parseValidPort(env?.PI_PIDASH_PORT);
  }
  if (port === null) {
    const globalPath = resolveEffectiveGlobalSettingsPath(opts);
    const globalObj = globalPath ? readBoundedJsonObject(globalPath) : null;
    port = parseValidPort(globalObj?.pidash_port);
  }
  if (port === null) {
    port = parseValidPort(opts.fallbackPort);
  }
  return { bind, host, port: port ?? DEFAULT_PIDASH_PORT };
}

/**
 * Dynamically resolve the host PiDiff dial target `{ bind, host, port }` from live host
 * settings (`pidiff_bind`) and project lockfiles (`.pi/run/pidiff.{port,pid}` with `.pi/tmp`
 * fallback), falling back to `opts.fallbackPort` when provided.
 */
export function resolveHostPidiffTarget(sourceCwd = "", opts = {}) {
  const bind = resolveHostDaemonBind("pidiff_bind", "PI_PIDIFF_BIND", opts);
  const host = resolveLocalProbeHost(bind);
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;
  const roots = Array.isArray(opts.projectRoots)
    ? opts.projectRoots
    : (typeof sourceCwd === "string" && sourceCwd.trim()
      ? resolveProjectPiSourceRoots(sourceCwd, opts.execFileSync ?? execFileSync)
      : []);

  for (const root of roots) {
    for (const sub of [".pi/run", ".pi/tmp"]) {
      const dir = path.join(root, sub);
      const port = readRegularSmallIntFile(path.join(dir, "pidiff.port"));
      if (port === null || port > 65535) continue;
      const pid = readRegularSmallIntFile(path.join(dir, "pidiff.pid"));
      if (pid === null || !pidAliveFn(pid)) continue;
      return { bind, host, port };
    }
  }

  const fallbackPort = parseValidPort(opts.fallbackPort);
  if (fallbackPort !== null) {
    return { bind, host, port: fallbackPort };
  }
  return null;
}

/** Probe host `pidiff-server` `/api/health` on the resolved probe host without spawning anything. */
export function probeLoopbackPidiffHealth(port, timeoutMs = 1000, host = DEFAULT_BIND_ADDRESS) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false);
  }
  const probeHost = resolveLocalProbeHost(host);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.get(
      { host: probeHost, port, path: "/api/health", timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(false);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            finish(Boolean(parsed && typeof parsed === "object" && parsed.status === "ok"));
          } catch {
            finish(false);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
  });
}

/**
 * Discover the host repository's running `pidiff` daemon port from `<repoRoot>/.pi/run/pidiff.{port,pid}`
 * (falling back read-only to legacy `.pi/tmp`). Resolves the main repo root when `sourceCwd` is a linked
 * worktree, verifies the recorded PID is alive AND probes `<resolveLocalProbeHost(pidiff_bind)>:<port>/api/health`
 * (protecting against PID reuse on stale lockfiles), and returns `null` when `pidiff` is not running (never auto-spawns).
 */
export async function resolveHostPidiffPort(sourceCwd, opts = {}) {
  if (typeof sourceCwd !== "string" || !sourceCwd.trim()) return null;
  const execFn = opts.execFileSync ?? execFileSync;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;
  const bind = resolveHostDaemonBind("pidiff_bind", "PI_PIDIFF_BIND", opts);
  const probeHost = resolveLocalProbeHost(bind);
  const probeHealthFn = opts.probeHealthFn ?? ((p, h) => probeLoopbackPidiffHealth(p, 1000, h));
  const log = opts.logger;
  const roots = resolveProjectPiSourceRoots(sourceCwd, execFn);
  const probedPorts = new Set();

  for (const root of roots) {
    for (const sub of [".pi/run", ".pi/tmp"]) {
      const dir = path.join(root, sub);
      const port = readRegularSmallIntFile(path.join(dir, "pidiff.port"));
      if (port === null || port > 65535 || probedPorts.has(port)) continue;
      const pid = readRegularSmallIntFile(path.join(dir, "pidiff.pid"));
      if (pid === null || !pidAliveFn(pid)) {
        log?.debug?.("podman_pidiff_lock_not_alive", { dir, port, pid });
        continue;
      }
      probedPorts.add(port);
      const healthy = await probeHealthFn(port, probeHost);
      if (!healthy) {
        log?.debug?.("podman_pidiff_health_failed", { dir, port, pid, probeHost });
        continue;
      }
      log?.debug?.("podman_pidiff_port_resolved", { sourceCwd, dir, port, pid, probeHost });
      return port;
    }
  }
  log?.debug?.("podman_pidiff_port_not_found", { sourceCwd, roots, probeHost });
  return null;
}

const MAX_BRIDGE_HEADER_BYTES = 8192;
const BRIDGE_HEADER_TIMEOUT_MS = 5000;
const BRIDGE_HEADER_END = Buffer.from("\r\n\r\n");
const BRIDGE_GET_REQ_LINE_RE = /^GET (\/[^\s?#]*) HTTP\/1\.1$/;
const BRIDGE_WORKSPACE_HEADER = "x-pi-pidiff-bridge-workspace";
const PIDASH_BRIDGE_CONTAINER_HEADER = "x-pi-pidash-bridge-container";
const PIDASH_BRIDGE_WORKSPACE_HEADER = "x-pi-pidash-bridge-workspace";

/**
 * Validate and sanitize an initial HTTP/1.1 request arriving over a per-container
 * Unix-domain-socket bridge (shared by both PiDash and PiDiff host bridges).
 *
 * Only explicitly allowlisted GET paths (`GET /api/health` and verified WebSocket
 * upgrades on `wsPaths`) are forwarded; `/ws/browser`, `/api/*` state routes, static
 * assets, pipelined health requests, and malformed headers are rejected with 400/403.
 */
function inspectHttpWsBridgeRequest(buf, opts) {
  const headerEnd = buf.indexOf(BRIDGE_HEADER_END);
  if (headerEnd < 0) return { kind: "incomplete" };

  const headerBlock = buf.subarray(0, headerEnd).toString("latin1");
  const trailing = buf.subarray(headerEnd + 4);
  const lines = headerBlock.split("\r\n");
  const reqMatch = BRIDGE_GET_REQ_LINE_RE.exec(lines[0] || "");
  if (!reqMatch || !opts.allowedPaths.has(reqMatch[1])) {
    return { kind: "reject", status: 403, reason: "disallowed_request_line" };
  }
  const reqPath = reqMatch[1];

  const headers = new Map();
  const keptLines = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { kind: "reject", status: 400, reason: "malformed_header" };
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!name || /[\r\n\x00]/.test(value)) {
      return { kind: "reject", status: 400, reason: "invalid_header" };
    }
    if (name === "transfer-encoding") {
      return { kind: "reject", status: 400, reason: "unexpected_transfer_encoding" };
    }
    if (name === "content-length" && value !== "0") {
      return { kind: "reject", status: 400, reason: "unexpected_body" };
    }
    const prev = headers.get(name);
    headers.set(name, prev ? `${prev}, ${value}` : value);
    // Strip Host (re-synthesized from the live resolved dial target), Origin, and any bridge-internal headers.
    if (name === "host" || opts.stripHeaders.has(name)) {
      continue;
    }
    if (reqPath === "/api/health" && (name === "connection" || name === "upgrade")) {
      continue;
    }
    keptLines.push(line);
  }

  if (reqPath === "/api/health") {
    if (trailing.length > 0) {
      return { kind: "reject", status: 403, reason: "pipelined_request_rejected" };
    }
    keptLines.push("Connection: close");
    return { kind: "health", keptLines, trailing: Buffer.alloc(0) };
  }

  if (!opts.wsPaths.has(reqPath)) {
    return { kind: "reject", status: 403, reason: "disallowed_request_line" };
  }

  const upgrade = (headers.get("upgrade") || "").toLowerCase();
  const connTokens = (headers.get("connection") || "")
    .toLowerCase()
    .split(",")
    .map((t) => t.trim());
  const wsKey = headers.get("sec-websocket-key") || "";
  if (upgrade !== "websocket" || !connTokens.includes("upgrade") || !wsKey) {
    return { kind: "reject", status: 403, reason: "ws_upgrade_required" };
  }

  for (const extraLine of opts.extraWsHeaders) {
    keptLines.push(extraLine);
  }
  return { kind: "ws", keptLines, trailing };
}

/**
 * Shared host-side application-aware Unix-domain-socket bridge factory.
 * Resolves the live upstream `(host, port)` target dynamically per incoming connection so
 * containerized peers seamlessly survive live daemon `*_bind` / port rebinds without restart.
 */
async function createHostHttpWsBridge(config) {
  const {
    dirPrefix,
    socketName,
    allowedPaths,
    wsPaths,
    stripHeaders,
    extraWsHeaders,
    resolveTarget,
    logPrefix,
    tmpDir,
    logger: log,
  } = config;
  const baseTmp = tmpDir ?? os.tmpdir();
  const bridgeDir = fs.mkdtempSync(path.join(baseTmp, dirPrefix));
  fs.chmodSync(bridgeDir, 0o700);
  const socketPath = path.join(bridgeDir, socketName);
  const activeSockets = new Set();

  const server = net.createServer((clientSock) => {
    activeSockets.add(clientSock);
    let upstream = null;
    let decided = false;
    let chunks = [];
    let totalBytes = 0;

    const teardown = () => {
      clearTimeout(headerTimer);
      activeSockets.delete(clientSock);
      if (upstream) activeSockets.delete(upstream);
      if (!clientSock.destroyed) clientSock.destroy();
      if (upstream && !upstream.destroyed) upstream.destroy();
    };

    const rejectWithStatus = (status, reason) => {
      if (decided) return;
      decided = true;
      clearTimeout(headerTimer);
      log?.warn?.(`${logPrefix}_request_rejected`, { status, reason });
      const label =
        status === 400
          ? "Bad Request"
          : status === 408
            ? "Request Timeout"
            : status === 503
              ? "Service Unavailable"
              : "Forbidden";
      try {
        clientSock.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        teardown();
      }
    };

    const headerTimer = setTimeout(() => rejectWithStatus(408, "header_timeout"), BRIDGE_HEADER_TIMEOUT_MS);
    headerTimer.unref?.();

    clientSock.on("error", teardown);
    clientSock.on("close", teardown);

    const onData = (chunk) => {
      if (decided) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BRIDGE_HEADER_BYTES) {
        rejectWithStatus(403, "header_too_large");
        return;
      }
      chunks.push(chunk);
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      const verdict = inspectHttpWsBridgeRequest(combined, {
        allowedPaths,
        wsPaths,
        stripHeaders,
        extraWsHeaders,
      });
      if (verdict.kind === "incomplete") return;

      clientSock.off("data", onData);
      chunks = [];
      if (verdict.kind === "reject") {
        rejectWithStatus(verdict.status, verdict.reason);
        return;
      }

      const rawTarget = resolveTarget();
      const targetPort = parseValidPort(rawTarget?.port);
      const targetHost = typeof rawTarget?.host === "string" && rawTarget.host.trim()
        ? resolveLocalProbeHost(rawTarget.host)
        : null;
      if (!targetHost || targetPort === null) {
        rejectWithStatus(503, "target_unavailable");
        return;
      }

      decided = true;
      clearTimeout(headerTimer);
      const forwardLines = [
        verdict.keptLines[0],
        `Host: ${formatHostForUrl(targetHost)}:${targetPort}`,
        ...verdict.keptLines.slice(1),
      ];
      const rebuiltHeader = Buffer.from(`${forwardLines.join("\r\n")}\r\n\r\n`, "latin1");
      const payload = verdict.trailing.length > 0 ? Buffer.concat([rebuiltHeader, verdict.trailing]) : rebuiltHeader;

      upstream = net.connect({ host: targetHost, port: targetPort });
      activeSockets.add(upstream);
      upstream.on("error", teardown);
      upstream.on("close", teardown);

      if (verdict.kind === "health") {
        // One-shot health request: half-close client write direction so pipelined requests cannot follow.
        upstream.write(payload);
        upstream.end();
        upstream.pipe(clientSock);
        return;
      }

      // Verified WebSocket upgrade: forward handshake and switch to bidirectional tunnel.
      upstream.write(payload);
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
    };

    clientSock.on("data", onData);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    fs.chmodSync(socketPath, 0o600);
  } catch (err) {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(bridgeDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeSockets.clear();
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(bridgeDir, { recursive: true, force: true }); } catch { /* ignore */ }
    log?.debug?.(`${logPrefix}_closed`, { bridgeDir });
  };

  log?.debug?.(`${logPrefix}_started`, { socketPath });
  return { bridgeDir, socketPath, close };
}

/**
 * Start a host-side application-aware Unix-domain-socket bridge dedicated to ONE rootless
 * Podman container for PiDiff, forwarding ONLY `GET /api/health` and `GET /ws/pi` upgrades
 * (bound via host-injected `X-Pi-Pidiff-Bridge-Workspace`) to the live host `pidiff` daemon
 * (`resolveLocalProbeHost(pidiff_bind)` + current lockfile/fallback port) and rejecting
 * `/ws/browser` and every other path with 403.
 */
export async function startHostPidiffBridge(pidiffPort, opts = {}) {
  if (!Number.isInteger(pidiffPort) || pidiffPort <= 0 || pidiffPort > 65535) {
    throw new Error(`Invalid pidiffPort for host bridge: ${pidiffPort}`);
  }
  const rawWorkspace = typeof opts.workspacePath === "string" ? opts.workspacePath.trim() : "";
  const boundWorkspacePath =
    rawWorkspace && !/[\r\n\x00]/.test(rawWorkspace) ? safeRealPath(rawWorkspace) : "";
  const extraWsHeaders = boundWorkspacePath
    ? [`X-Pi-Pidiff-Bridge-Workspace: b64u:${Buffer.from(boundWorkspacePath, "utf8").toString("base64url")}`]
    : [];
  const cachedRoots = typeof opts.sourceCwd === "string" && opts.sourceCwd.trim()
    ? resolveProjectPiSourceRoots(opts.sourceCwd, opts.execFileSync ?? execFileSync)
    : [];
  const resolveTarget = typeof opts.resolveTarget === "function"
    ? opts.resolveTarget
    : () => resolveHostPidiffTarget(opts.sourceCwd ?? "", {
      projectRoots: cachedRoots,
      bind: opts.bind,
      homeDir: opts.homeDir,
      globalSettingsPath: opts.globalSettingsPath,
      env: opts.env,
      pidAliveFn: opts.pidAliveFn,
      fallbackPort: pidiffPort,
    });

  return createHostHttpWsBridge({
    dirPrefix: "pi-pd-",
    socketName: "s",
    allowedPaths: new Set(["/api/health", "/ws/pi"]),
    wsPaths: new Set(["/ws/pi"]),
    stripHeaders: new Set([BRIDGE_WORKSPACE_HEADER, "origin"]),
    extraWsHeaders,
    resolveTarget,
    logPrefix: "podman_pidiff_bridge",
    tmpDir: opts.tmpDir,
    logger: opts.logger,
  });
}

/**
 * Start a host-side application-aware Unix-domain-socket bridge dedicated to ONE rootless
 * Podman container for PiDash (`<bridgeDir>/bridge.sock`), forwarding ONLY `GET /api/health`
 * and `GET /ws/pi` (bound via host-injected `X-Pi-Pidash-Bridge-Container` and
 * `X-Pi-Pidash-Bridge-Workspace` headers so the container cannot hijack host sessions or
 * downgrade its supervised-peer classification) to the live host `pidash` daemon resolved
 * dynamically per connection via `resolveLocalProbeHost(pidash_bind)` + `pidash_port`
 * (surviving live `pidash_bind` / `pidash_port` rebinds without container restart) while
 * rejecting `/ws/async`, `/ws/browser`, and `/api/*` state routes with 403.
 */
export async function startHostPidashBridge(pidashPort = DEFAULT_PIDASH_PORT, opts = {}) {
  const validFallbackPort = parseValidPort(pidashPort);
  if (validFallbackPort === null) {
    throw new Error(`Invalid pidashPort for host bridge: ${pidashPort}`);
  }
  const extraWsHeaders = [];
  if (isValidPeerContainerName(opts.containerName)) {
    extraWsHeaders.push(`X-Pi-Pidash-Bridge-Container: ${opts.containerName}`);
  }
  const rawWorkspace = typeof opts.workspacePath === "string" ? opts.workspacePath.trim() : "";
  const boundWorkspacePath =
    rawWorkspace && !/[\r\n\x00]/.test(rawWorkspace) ? safeRealPath(rawWorkspace) : "";
  if (boundWorkspacePath) {
    extraWsHeaders.push(`X-Pi-Pidash-Bridge-Workspace: b64u:${Buffer.from(boundWorkspacePath, "utf8").toString("base64url")}`);
  }
  const cachedRoots = typeof opts.sourceCwd === "string" && opts.sourceCwd.trim()
    ? resolveProjectPiSourceRoots(opts.sourceCwd, opts.execFileSync ?? execFileSync)
    : [];
  const resolveTarget = typeof opts.resolveTarget === "function"
    ? opts.resolveTarget
    : () => resolveHostPidashTarget(opts.sourceCwd ?? "", {
      projectRoots: cachedRoots,
      bind: opts.bind,
      homeDir: opts.homeDir,
      globalSettingsPath: opts.globalSettingsPath,
      env: opts.env,
      fallbackPort: validFallbackPort,
    });

  return createHostHttpWsBridge({
    dirPrefix: "pi-pdash-",
    socketName: "bridge.sock",
    allowedPaths: new Set(["/api/health", "/ws/pi"]),
    wsPaths: new Set(["/ws/pi"]),
    stripHeaders: new Set([PIDASH_BRIDGE_CONTAINER_HEADER, PIDASH_BRIDGE_WORKSPACE_HEADER, "origin"]),
    extraWsHeaders,
    resolveTarget,
    logPrefix: "podman_pidash_bridge",
    tmpDir: opts.tmpDir,
    logger: opts.logger,
  });
}

function ensureWorkspacePiExcluded(workspaceDir) {
  const gitDir = path.join(workspaceDir, ".git");
  try {
    if (!fs.statSync(gitDir).isDirectory()) return;
    const infoDir = path.join(gitDir, "info");
    fs.mkdirSync(infoDir, { recursive: true, mode: 0o700 });
    const excludePath = path.join(infoDir, "exclude");
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/);
    if (!lines.some((line) => line.trim() === ".pi/")) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludePath, `${prefix}.pi/\n`, { mode: 0o600 });
    }
  } catch { /* best-effort */ }
}

function listTrackedPathsUnder(repoDir, relPath, execFn) {
  const tracked = new Set();
  try {
    const out = String(execFn(
      "git",
      [...SAFE_GIT_INSPECT_FLAGS, "ls-files", "-z", "--", relPath],
      { cwd: repoDir, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
    ));
    for (const entry of out.split("\0")) {
      const trimmed = entry.trim();
      if (trimmed) tracked.add(trimmed);
    }
  } catch { /* best-effort */ }
  return tracked;
}

function isPathTrackedOrNestedTracked(relPosix, trackedSet) {
  if (trackedSet.size === 0) return false;
  if (trackedSet.has(relPosix)) return true;
  // Also cover when a tracked symlink is a directory target (e.g. tracked `.pi/skills/link` vs `.pi/skills/link/SKILL.md`).
  const parts = relPosix.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (trackedSet.has(parts.slice(0, i).join("/"))) return true;
  }
  return false;
}

function collectRelativeRegularFiles(rootDir, relBase = "") {
  const out = new Map();
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        try {
          out.set(rel, { absPath: abs, sha256: sha256File(abs), mode: fs.statSync(abs).mode });
        } catch { /* ignore unreadable */ }
      }
    }
  };
  walk(rootDir, relBase);
  return out;
}

function hasPathCollisionForNewFile(workspaceDir, relPosix) {
  const parts = relPosix.split("/");
  // Check every intervening path component (must be a real directory if it exists).
  let current = workspaceDir;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    try {
      const st = fs.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code === "ENOENT") break;
      return true;
    }
  }
  // Check the target path itself (must not already exist as directory, symlink, file, or special node).
  const targetAbs = path.join(workspaceDir, ...parts);
  try {
    fs.lstatSync(targetAbs);
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

function pruneEmptyDirsUpTo(startDir, stopDir) {
  let current = path.resolve(startDir);
  const resolvedStop = path.resolve(stopDir);
  while (current !== resolvedStop && current.startsWith(`${resolvedStop}${path.sep}`)) {
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

function createProjectSymlinkValidator({ roots, homeDir, hostAgentDir, allowedExternalRoots }) {
  const realRoots = roots.map((p) => safeRealPath(p));
  const realHome = safeRealPath(homeDir);
  const realHostPiDir = safeRealPath(path.join(homeDir, ".pi"));
  const explicitApprovedRoots = [
    ...realRoots,
    ...(Array.isArray(allowedExternalRoots) ? allowedExternalRoots.map((p) => safeRealPath(p)) : []),
  ];
  for (const hostDirCandidate of [
    path.join(hostAgentDir, "skills"),
    path.join(hostAgentDir, "agents"),
    path.join(hostAgentDir, "prompts"),
    path.join(hostAgentDir, "rules"),
    path.join(homeDir, ".pi", "skills"),
    path.join(homeDir, ".agents", "skills"),
  ]) {
    try {
      if (fs.statSync(hostDirCandidate).isDirectory()) {
        const realCandidate = safeRealPath(hostDirCandidate);
        if (!isHostSecretOrSystemTarget(realCandidate, realHome, realHostPiDir)) {
          explicitApprovedRoots.push(realCandidate);
        }
      }
    } catch { /* absent */ }
  }

  return (realTarget) => {
    const resolvedTarget = path.resolve(realTarget);
    if (isHostSecretOrSystemTarget(resolvedTarget, realHome, realHostPiDir, realRoots)) {
      return false;
    }
    for (const realRoot of realRoots) {
      const rootPi = path.join(realRoot, ".pi");
      if (isWithinRoot(resolvedTarget, rootPi)) {
        const relFromPi = path.relative(rootPi, resolvedTarget);
        if (relFromPi && !relFromPi.startsWith("..")) {
          const firstSeg = relFromPi.split(path.sep)[0];
          if (PROJECT_PI_EXCLUDED_DIRS.has(firstSeg)) return false;
        }
      }
    }
    for (const approved of explicitApprovedRoots) {
      if (isWithinRoot(resolvedTarget, approved)) return true;
    }
    if (isWithinRoot(resolvedTarget, realHome)) {
      const relFromHome = path.relative(realHome, resolvedTarget);
      if (!relFromHome || relFromHome.startsWith("..")) return false;
      const firstSegment = relFromHome.split(path.sep)[0];
      // Block dotfiles/dot-directories directly under $HOME (~/.ssh, ~/.aws, ~/.gnupg, ~/.pi/agent/auth.json, ~/.config/gh, etc.).
      if (!firstSegment || firstSegment.startsWith(".")) return false;
      return true;
    }
    return false;
  };
}

function createGlobalPiSymlinkValidator({ homeDir, hostPiDir, hostAgentDir, allowedExternalRoots }) {
  const realHome = safeRealPath(homeDir);
  const realHostPiDir = safeRealPath(hostPiDir);

  // Explicit allowlist of static config roots (plus standard dotfiles/stow/config-pi roots).
  // Never blanket-approves private user home folders such as ~/Documents or ~/Downloads.
  const approvedStaticDirs = [
    path.join(realHome, "dotfiles"),
    path.join(realHome, ".dotfiles"),
    path.join(realHome, ".config", "pi"),
    path.join(realHome, ".config", "pi-config"),
    path.join(realHome, ".local", "share", "chezmoi"),
  ];
  for (const dirCandidate of [
    path.join(hostPiDir, "skills"),
    path.join(hostAgentDir, "skills"),
    path.join(hostAgentDir, "agents"),
    path.join(hostAgentDir, "prompts"),
    path.join(hostAgentDir, "rules"),
    path.join(hostAgentDir, "extensions"),
    path.join(homeDir, ".agents", "skills"),
  ]) {
    try {
      const lst = fs.lstatSync(dirCandidate);
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        approvedStaticDirs.push(safeRealPath(dirCandidate));
      }
    } catch { /* absent */ }
  }
  if (Array.isArray(allowedExternalRoots)) {
    for (const ext of allowedExternalRoots) {
      approvedStaticDirs.push(safeRealPath(ext));
    }
  }

  const approvedStaticFiles = new Set();
  for (const fileCandidate of [
    path.join(hostPiDir, "pi-config-settings.json"),
    path.join(hostPiDir, "pi-config-settings.jsonc"),
    path.join(hostPiDir, "web-search.json"),
    path.join(hostAgentDir, "mcp.json"),
    path.join(hostAgentDir, "secrets.jsonc"),
  ]) {
    try {
      const lst = fs.lstatSync(fileCandidate);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        approvedStaticFiles.add(safeRealPath(fileCandidate));
      }
    } catch { /* absent */ }
  }

  return (realTarget, srcPath = "") => {
    const resolvedTarget = path.resolve(realTarget);
    if (isHostSecretOrSystemTarget(resolvedTarget, realHome, realHostPiDir)) {
      return false;
    }
    const baseName = path.basename(resolvedTarget);
    // Allow skill bundle files (e.g. uv.lock, reference.db) while still rejecting dynamic/secret filenames for non-skill static configs.
    const isUnderSkillTree =
      typeof srcPath === "string" &&
      (isWithinRoot(srcPath, path.join(hostPiDir, "skills")) ||
        isWithinRoot(srcPath, path.join(hostAgentDir, "skills")) ||
        isWithinRoot(srcPath, path.join(homeDir, ".agents", "skills")));
    if (!isUnderSkillTree && isExcludedGlobalPiFileName(baseName)) {
      return false;
    }
    if (approvedStaticFiles.has(resolvedTarget)) return true;
    for (const approved of approvedStaticDirs) {
      if (isWithinRoot(resolvedTarget, approved)) return true;
    }
    return false;
  };
}

/**
 * Sync ALL static project `.pi/` resource directories (e.g. `skills`, `agents`, `prompts`, `rules`,
 * and any other static config subdirectories) and static top-level config files (e.g.
 * `pi-config-settings.json(c)`, `settings.json`, `mcp.json`, `gortex.json`, `work-status.json`,
 * `secrets.jsonc`) from main repo root + worktree override into `<workspaceDir>/.pi/`, while
 * strictly excluding dynamic/runtime/backup/integrity dirs & files (`cron/`, `data/`, `memory/`,
 * `npm/`, `run/`, `tasks/`, `tmp/`, `logs/`, `cache/`, `*.bak.*`, `*.log`, `*.lock`, `*.db`,
 * `*.sqlite*`, `.approval-hmac-key`, `.env`, `*.env`).
 *
 * Preserves:
 * - Approved symlink target validation (blocking links to host secret dirs like `~/.ssh` or `/etc`).
 * - Tracked Git paths (never dirtying tracked `.pi` symlinks or files).
 * - Content-hash tracking so peer edits/additions/deletions under `.pi/` survive reuse/revive
 *   and trigger workspace backup on re-clone.
 */
export function syncProjectPiResources(opts) {
  const { sandboxDir, workspaceDir, sourceCwd } = opts;
  const execFn = opts.execFileSync ?? execFileSync;
  const log = opts.logger ?? createPodmanLogger();
  const homeDir = opts.homeDir ?? os.homedir();
  const hostAgentDir = opts.hostAgentDir ?? path.join(homeDir, ".pi", "agent");
  const previousStagedFiles =
    opts.previousStagedFiles && typeof opts.previousStagedFiles === "object"
      ? opts.previousStagedFiles
      : {};

  const roots = resolveProjectPiSourceRoots(sourceCwd, execFn);
  const resolvedWorkspace = path.resolve(workspaceDir);
  const workspacePiDir = path.join(workspaceDir, ".pi");
  const resolvedWorkspacePiDir = path.resolve(workspacePiDir);
  const validateRealTarget = createProjectSymlinkValidator({
    roots,
    homeDir,
    hostAgentDir,
    allowedExternalRoots: opts.allowedExternalRoots,
  });
  const shouldSkipProjectConfigEntry = (name, isDir) =>
    isDir ? isExcludedProjectPiDirName(name) : isExcludedProjectPiFileName(name);
  const shouldSkipProjectBundleEntry = (name, isDir) =>
    isDir ? RESOURCE_BUNDLE_EXCLUDED_DIRS.has(name) : isSecretOrBackupResourceFileName(name);
  const validateTopFileTarget = (realTarget, srcPath) =>
    validateRealTarget(realTarget, srcPath) && !isExcludedProjectPiFileName(path.basename(realTarget));
  const trackedWorkspacePaths = listTrackedPathsUnder(workspaceDir, ".pi", execFn);

  const candidateDirs = new Set(PROJECT_PI_RESOURCE_DIRS);
  const candidateTopFiles = new Set();

  // Include previously staged dirs and top-level files so deletions on host are reconciled cleanly.
  for (const relKey of Object.keys(previousStagedFiles)) {
    if (!relKey.startsWith(".pi/")) continue;
    const rest = relKey.slice(4);
    if (!rest) continue;
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) {
      if (!isExcludedProjectPiFileName(rest)) candidateTopFiles.add(rest);
    } else {
      const dirName = rest.slice(0, slashIdx);
      if (!isExcludedProjectPiDirName(dirName)) candidateDirs.add(dirName);
    }
  }

  let copiedFiles = 0;
  let skipped = 0;

  // Discover all static subdirectories and top-level static files across project roots.
  for (const root of roots) {
    const rootPiDir = path.join(root, ".pi");
    if (path.resolve(rootPiDir) === resolvedWorkspacePiDir) continue;
    let entries;
    try {
      entries = fs.readdirSync(rootPiDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidatePath = path.join(rootPiDir, entry.name);
      let st;
      try {
        st = fs.statSync(candidatePath);
      } catch (err) {
        if (err?.code === "ENOENT") {
          let isBroken = false;
          try { isBroken = fs.lstatSync(candidatePath).isSymbolicLink(); } catch { /* absent */ }
          if (isBroken) {
            log.warn("sandbox_host_tree_broken_symlink", { srcPath: candidatePath });
            skipped += 1;
          }
        }
        continue;
      }
      if (st.isDirectory()) {
        if (!isExcludedProjectPiDirName(entry.name)) {
          candidateDirs.add(entry.name);
        }
      } else if (st.isFile()) {
        if (!isExcludedProjectPiFileName(entry.name)) {
          candidateTopFiles.add(entry.name);
        }
      }
    }
  }

  const stagedDirs = [];
  const nextStagedFiles = {};

  for (const kind of candidateDirs) {
    const relKind = `.pi/${kind}`;
    const dstDir = path.join(workspacePiDir, kind);
    const resolvedDst = path.resolve(dstDir);
    const existingSources = [];

    for (const root of roots) {
      const candidate = path.join(root, ".pi", kind);
      if (path.resolve(candidate) === resolvedDst) continue;
      try {
        if (fs.statSync(candidate).isDirectory()) {
          existingSources.push({ root, candidate });
        }
      } catch { /* optional dir absent or broken */ }
    }

    const stagingDir = path.join(sandboxDir, `.project-pi-${kind}.staging.${process.pid}.${Date.now()}`);
    let nextSnapshotFiles = new Map();
    let stageFailed = false;

    if (existingSources.length > 0) {
      fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
      try {
        for (const { candidate } of existingSources) {
          const res = syncHostTreeDereferenced(candidate, stagingDir, {
            logger: log,
            cleanDestination: false,
            validateRealTarget,
            shouldSkipEntry: RESOURCE_BUNDLE_DIR_NAMES.has(kind)
              ? shouldSkipProjectBundleEntry
              : shouldSkipProjectConfigEntry,
          });
          copiedFiles += res.copiedFiles;
          skipped += res.skipped;
          if (res.incomplete) stageFailed = true;
        }
        if (!stageFailed) {
          nextSnapshotFiles = collectRelativeRegularFiles(stagingDir, relKind);
        }
      } catch (err) {
        stageFailed = true;
        log.warn("sandbox_project_pi_sync_failed", {
          kind,
          workspaceDir: resolvedWorkspace,
          error: err?.message ?? String(err),
        });
      }
    }

    if (stageFailed) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
      // Preserve previous staged manifest entries for this kind on incomplete read.
      for (const [k, v] of Object.entries(previousStagedFiles)) {
        if (k.startsWith(`${relKind}/`)) nextStagedFiles[k] = v;
      }
      if (fs.existsSync(dstDir)) stagedDirs.push(kind);
      continue;
    }

    try {
      const currentWorkspaceFiles = collectRelativeRegularFiles(dstDir, relKind);
      let wroteOrKeptStaged = false;

      // 1. Reconcile existing workspace files: preserve peer-created & peer-modified files,
      //    and remove only unchanged previously staged files that disappeared on host.
      for (const [relPosix, current] of currentWorkspaceFiles.entries()) {
        if (isPathTrackedOrNestedTracked(relPosix, trackedWorkspacePaths)) continue;
        const prevHash = previousStagedFiles[relPosix];
        const nextEntry = nextSnapshotFiles.get(relPosix);

        if (prevHash === undefined) {
          // Peer-created file (not previously staged): never overwrite or delete.
          if (nextEntry && current.sha256 !== nextEntry.sha256) {
            log.warn("sandbox_project_pi_peer_edit_preserved", { path: relPosix });
          }
          continue;
        }

        if (current.sha256 !== prevHash) {
          // Previously staged file modified by peer: preserve peer's edit and leave out of
          // nextStagedFiles so dirty-check backs it up on HEAD advance.
          log.warn("sandbox_project_pi_peer_edit_preserved", { path: relPosix });
          continue;
        }

        // File is unchanged from what we previously staged.
        if (!nextEntry) {
          try {
            fs.unlinkSync(current.absPath);
            pruneEmptyDirsUpTo(path.dirname(current.absPath), workspacePiDir);
          } catch { /* best-effort */ }
          continue;
        }

        if (nextEntry.sha256 !== current.sha256) {
          copyFilePreservingExec(nextEntry.absPath, current.absPath, { mode: nextEntry.mode });
        }
        nextStagedFiles[relPosix] = nextEntry.sha256;
        wroteOrKeptStaged = true;
      }

      // 2. Copy new untracked files from host snapshot into workspace, preserving peer deletions
      //    and never overwriting any peer-owned file, symlink, or directory at the target path.
      for (const [relPosix, nextEntry] of nextSnapshotFiles.entries()) {
        if (isPathTrackedOrNestedTracked(relPosix, trackedWorkspacePaths)) continue;
        if (currentWorkspaceFiles.has(relPosix)) continue;
        if (previousStagedFiles[relPosix] !== undefined) {
          // Previously staged file is absent from workspace: preserve peer deletion and keep the
          // manifest entry so subsequent reuses and HEAD-advance dirty checks recognize the deletion.
          log.warn("sandbox_project_pi_peer_deletion_preserved", { path: relPosix });
          nextStagedFiles[relPosix] = previousStagedFiles[relPosix];
          continue;
        }
        if (hasPathCollisionForNewFile(workspaceDir, relPosix)) {
          log.warn("sandbox_project_pi_peer_collision_preserved", { path: relPosix });
          continue;
        }
        const targetAbs = path.join(workspaceDir, ...relPosix.split("/"));
        copyFilePreservingExec(nextEntry.absPath, targetAbs, { mode: nextEntry.mode });
        nextStagedFiles[relPosix] = nextEntry.sha256;
        wroteOrKeptStaged = true;
      }

      // Clean up empty `.pi/<kind>` if we deleted all previously staged files and nothing remains.
      if (fs.existsSync(dstDir) && !isPathTrackedOrNestedTracked(relKind, trackedWorkspacePaths)) {
        try {
          if (fs.readdirSync(dstDir).length === 0) fs.rmdirSync(dstDir);
        } catch { /* ignore */ }
      }

      if (wroteOrKeptStaged) stagedDirs.push(kind);
    } finally {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // Reconcile top-level static files under `.pi/` (e.g. pi-config-settings.json(c), settings.json,
  // mcp.json, gortex.json, work-status.json, secrets.jsonc).
  if (candidateTopFiles.size > 0) {
    const fileStagingDir = path.join(sandboxDir, `.project-pi-files.staging.${process.pid}.${Date.now()}`);
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
    fs.rmSync(fileStagingDir, { recursive: true, force: true });
    fs.mkdirSync(fileStagingDir, { recursive: true, mode: 0o755 });
    try {
      for (const fileName of candidateTopFiles) {
        const relPosix = `.pi/${fileName}`;
        if (isPathTrackedOrNestedTracked(relPosix, trackedWorkspacePaths)) continue;

        const dstFile = path.join(workspacePiDir, fileName);
        const resolvedDstFile = path.resolve(dstFile);
        const stagedFile = path.join(fileStagingDir, fileName);
        let stageFailed = false;
        let hasStagedSource = false;

        for (const root of roots) {
          const candidate = path.join(root, ".pi", fileName);
          if (path.resolve(candidate) === resolvedDstFile) continue;
          let st;
          try {
            st = fs.statSync(candidate);
          } catch {
            continue;
          }
          if (!st.isFile()) continue;
          const res = syncHostTreeDereferenced(candidate, stagedFile, {
            logger: log,
            cleanDestination: false,
            validateRealTarget: validateTopFileTarget,
          });
          copiedFiles += res.copiedFiles;
          skipped += res.skipped;
          if (res.incomplete) {
            stageFailed = true;
          } else if (res.synced) {
            hasStagedSource = true;
          }
        }

        if (stageFailed) {
          if (previousStagedFiles[relPosix] !== undefined) {
            nextStagedFiles[relPosix] = previousStagedFiles[relPosix];
          }
          continue;
        }

        const nextEntry = hasStagedSource && fs.existsSync(stagedFile)
          ? { absPath: stagedFile, sha256: sha256File(stagedFile), mode: fs.statSync(stagedFile).mode }
          : null;

        let currentRegular = null;
        try {
          const curStat = fs.lstatSync(dstFile);
          if (curStat.isFile() && !curStat.isSymbolicLink()) {
            currentRegular = { absPath: dstFile, sha256: sha256File(dstFile) };
          }
        } catch { /* absent */ }

        const prevHash = previousStagedFiles[relPosix];
        if (currentRegular) {
          if (prevHash === undefined) {
            if (nextEntry && currentRegular.sha256 !== nextEntry.sha256) {
              log.warn("sandbox_project_pi_peer_edit_preserved", { path: relPosix });
            }
            continue;
          }
          if (currentRegular.sha256 !== prevHash) {
            log.warn("sandbox_project_pi_peer_edit_preserved", { path: relPosix });
            continue;
          }
          if (!nextEntry) {
            try { fs.unlinkSync(dstFile); } catch { /* best-effort */ }
            continue;
          }
          if (nextEntry.sha256 !== currentRegular.sha256) {
            copyFilePreservingExec(nextEntry.absPath, dstFile, { mode: nextEntry.mode });
          }
          nextStagedFiles[relPosix] = nextEntry.sha256;
        } else if (nextEntry) {
          if (prevHash !== undefined) {
            log.warn("sandbox_project_pi_peer_deletion_preserved", { path: relPosix });
            nextStagedFiles[relPosix] = prevHash;
            continue;
          }
          if (hasPathCollisionForNewFile(workspaceDir, relPosix)) {
            log.warn("sandbox_project_pi_peer_collision_preserved", { path: relPosix });
            continue;
          }
          copyFilePreservingExec(nextEntry.absPath, dstFile, { mode: nextEntry.mode });
          nextStagedFiles[relPosix] = nextEntry.sha256;
        }
      }
    } finally {
      try { fs.rmSync(fileStagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // Clean up empty `.pi` dir if all previously staged entries were removed and nothing remains.
  if (fs.existsSync(workspacePiDir) && !isPathTrackedOrNestedTracked(".pi", trackedWorkspacePaths)) {
    try {
      if (fs.readdirSync(workspacePiDir).length === 0) fs.rmdirSync(workspacePiDir);
    } catch { /* ignore */ }
  }

  if (stagedDirs.length > 0 || Object.keys(nextStagedFiles).length > 0) {
    ensureWorkspacePiExcluded(workspaceDir);
  }
  log.debug("sandbox_project_pi_synced", {
    sourceCwd: path.resolve(sourceCwd),
    roots,
    stagedDirs,
    stagedFileCount: Object.keys(nextStagedFiles).length,
    copiedFiles,
    skipped,
  });
  return { roots, stagedDirs, stagedFiles: nextStagedFiles, copiedFiles, skipped };
}

function isDirtyBeyondStagedProjectPi(dirtyOutput, workspaceDir, stagedDirs, stagedFiles) {
  const stagedSet = new Set(Array.isArray(stagedDirs) ? stagedDirs : []);
  const stagedFileMap = stagedFiles && typeof stagedFiles === "object" ? stagedFiles : null;
  const stagedKeys = stagedFileMap ? Object.keys(stagedFileMap) : [];

  // Every previously staged manifest entry must still exist on disk with its exact staged hash.
  // Checking this before `!dirtyOutput` catches peer deletions even when the entire `.pi/` dir was removed.
  for (const rel of stagedKeys) {
    const abs = path.join(workspaceDir, ...rel.split("/"));
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) return true;
      if (sha256File(abs) !== stagedFileMap[rel]) return true;
    } catch {
      return true;
    }
  }

  if (!dirtyOutput) return false;

  const verifyFileMatchesStagedManifest = (fileAbs, relPath) => {
    if (!stagedFileMap) return false;
    const expected = stagedFileMap[relPath];
    if (!expected) return false;
    try {
      const st = fs.lstatSync(fileAbs);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      return sha256File(fileAbs) === expected;
    } catch {
      return false;
    }
  };

  const verifyDirMatchesStagedManifest = (dirAbs, relPrefix) => {
    if (!stagedFileMap) return false;
    if (!stagedKeys.some((k) => k.startsWith(`${relPrefix}/`))) return false;
    const walk = (dir, prefix) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      if (entries.length === 0) return false;
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = `${prefix}/${entry.name}`;
        if (entry.isSymbolicLink()) return false;
        if (entry.isDirectory()) {
          if (!stagedKeys.some((k) => k.startsWith(`${rel}/`))) return false;
          if (!walk(abs, rel)) return false;
        } else if (entry.isFile()) {
          const expected = stagedFileMap[rel];
          if (!expected) return false;
          try {
            if (sha256File(abs) !== expected) return false;
          } catch {
            return false;
          }
        } else {
          return false;
        }
      }
      return true;
    };
    return walk(dirAbs, relPrefix);
  };

  const isEmptySharedProjectMountpoint = (dirAbs, relPath) => {
    if (relPath !== ".pi/memory" && relPath !== ".pi/data") return false;
    try {
      const st = fs.lstatSync(dirAbs);
      return st.isDirectory() && !st.isSymbolicLink() && fs.readdirSync(dirAbs).length === 0;
    } catch {
      return false;
    }
  };

  const lines = dirtyOutput.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of lines) {
    if (!line.startsWith("!! ")) return true;
    const rel = line.slice(3).trim();
    if (rel === ".pi/") {
      try {
        const entries = fs.readdirSync(path.join(workspaceDir, ".pi"), { withFileTypes: true });
        if (entries.length === 0) return true;
        for (const entry of entries) {
          const abs = path.join(workspaceDir, ".pi", entry.name);
          const relEntry = `.pi/${entry.name}`;
          if (entry.isSymbolicLink()) return true;
          if (entry.isFile()) {
            if (!verifyFileMatchesStagedManifest(abs, relEntry)) return true;
          } else if (entry.isDirectory()) {
            if (isEmptySharedProjectMountpoint(abs, relEntry)) continue;
            if (!stagedSet.has(entry.name) || !verifyDirMatchesStagedManifest(abs, relEntry)) {
              return true;
            }
          } else {
            return true;
          }
        }
      } catch {
        return true;
      }
      continue;
    }
    if (rel.startsWith(".pi/") && !rel.includes("..")) {
      const normalizedRel = rel.endsWith("/") ? rel.slice(0, -1) : rel;
      const abs = path.join(workspaceDir, ...normalizedRel.split("/"));
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        return true;
      }
      if (st.isSymbolicLink()) return true;
      if (st.isFile()) {
        if (!verifyFileMatchesStagedManifest(abs, normalizedRel)) return true;
        continue;
      }
      if (st.isDirectory()) {
        if (isEmptySharedProjectMountpoint(abs, normalizedRel)) continue;
        const topSeg = normalizedRel.slice(4).split("/")[0];
        if (!stagedSet.has(topSeg) || !verifyDirMatchesStagedManifest(abs, normalizedRel)) {
          return true;
        }
        continue;
      }
    }
    return true;
  }
  return false;
}

function parseNpmPackageName(spec) {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("@")) {
    const versionIdx = trimmed.indexOf("@", 1);
    return versionIdx > 0 ? trimmed.slice(0, versionIdx) : trimmed;
  }
  const versionIdx = trimmed.indexOf("@");
  return versionIdx > 0 ? trimmed.slice(0, versionIdx) : trimmed;
}

function parseGitPackageHostAndPath(rawSource) {
  let raw = rawSource.trim();
  if (!raw) return null;
  const hasGitPrefix = raw.startsWith("git:");
  if (hasGitPrefix) raw = raw.slice("git:".length).trim();

  // Strip optional @ref suffix on repo path without breaking git@host:...
  const stripTrailingRef = (repoPath) => {
    const idx = repoPath.indexOf("@");
    return idx > 0 ? repoPath.slice(0, idx) : repoPath;
  };

  let host = "";
  let repoPath = "";
  const scpMatch = raw.match(/^git@([^:\s/]+):(.+)$/);
  if (scpMatch) {
    host = scpMatch[1];
    repoPath = stripTrailingRef(scpMatch[2]);
  } else if (/^(?:https?|ssh|git):\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      host = parsed.hostname;
      repoPath = stripTrailingRef(parsed.pathname.replace(/^\/+/, ""));
    } catch {
      return null;
    }
  } else if (hasGitPrefix) {
    const slashIdx = raw.indexOf("/");
    if (slashIdx <= 0) return null;
    host = raw.slice(0, slashIdx);
    repoPath = stripTrailingRef(raw.slice(slashIdx + 1));
  } else {
    return null;
  }

  repoPath = repoPath.replace(/\.git$/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!host || !repoPath || repoPath.split("/").length < 2) return null;
  if (/[\x00\\/]/.test(host) || host === ".." || host === ".") return null;
  if (/[\x00\\]/.test(repoPath) || repoPath.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  return { host, repoPath };
}

/**
 * Resolve a host `settings.json` package source (`npm:`, `git:`, URL, or local path) to its local
 * installed filesystem path on the host without performing any network access.
 */
export function resolveHostPackageInstallPath(source, opts = {}) {
  if (typeof source !== "string") return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  const hostAgentDir = opts.hostAgentDir ?? path.join(os.homedir(), ".pi", "agent");
  const homeDir = opts.homeDir ?? os.homedir();

  if (trimmed.startsWith("npm:")) {
    const pkgName = parseNpmPackageName(trimmed.slice("npm:".length));
    if (!pkgName || /[\x00\\]/.test(pkgName) || pkgName.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
      return null;
    }
    const npmRoot = path.join(hostAgentDir, "npm", "node_modules");
    const candidate = path.resolve(npmRoot, pkgName);
    if (!isWithinRoot(candidate, npmRoot)) return null;
    return {
      kind: "npm",
      bundled: BUNDLED_CONTAINER_PACKAGES.has(pkgName),
      name: pkgName,
      hostPath: candidate,
      label: pkgName.split("/").pop() || pkgName,
    };
  }

  const looksRemoteGit =
    trimmed.startsWith("git:") ||
    trimmed.startsWith("git@") ||
    /^(?:https?|ssh|git):\/\//i.test(trimmed);
  const gitParsed = parseGitPackageHostAndPath(trimmed);
  if (looksRemoteGit) {
    if (!gitParsed) return null;
    const gitRoot = path.join(hostAgentDir, "git");
    const candidate = path.resolve(gitRoot, gitParsed.host, gitParsed.repoPath);
    if (!isWithinRoot(candidate, gitRoot)) return null;
    return {
      kind: "git",
      bundled: false,
      name: `${gitParsed.host}/${gitParsed.repoPath}`,
      hostPath: candidate,
      label: gitParsed.repoPath.split("/").pop() || gitParsed.repoPath,
    };
  }

  const expanded = expandHomePath(trimmed, homeDir);
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(hostAgentDir, expanded);
  return {
    kind: "local",
    bundled: false,
    name: resolved,
    hostPath: resolved,
    label: path.basename(resolved) || "local",
  };
}

function isBundledHostPackagePath(hostPath, piConfigDir) {
  if (piConfigDir && safeRealPath(hostPath) === safeRealPath(piConfigDir)) {
    return true;
  }
  try {
    const pkgJsonPath = path.join(hostPath, "package.json");
    if (!fs.existsSync(pkgJsonPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    return typeof pkg?.name === "string" && BUNDLED_CONTAINER_PACKAGES.has(pkg.name);
  } catch {
    return false;
  }
}

function buildHostPackageSlug(label, identityKey) {
  const token = sanitizeContainerToken(label, 32);
  const hash8 = createHash("sha256").update(identityKey).digest("hex").slice(0, 8);
  return `${token}-${hash8}`;
}

function seedSandboxWorkspaceTrust(agentDir, workspacePath, log) {
  if (!workspacePath) return;
  const trustPath = path.join(agentDir, "trust.json");
  let existing = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(trustPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (v === true || v === false || v === null) existing[k] = v;
      }
    }
  } catch { /* fresh trust store */ }

  const resolvedWs = path.resolve(workspacePath);
  const realWs = safeRealPath(workspacePath);
  existing[resolvedWs] = true;
  if (realWs !== resolvedWs) {
    existing[realWs] = true;
  }

  const sorted = {};
  for (const key of Object.keys(existing).sort()) {
    sorted[key] = existing[key];
  }
  try {
    writeJsonAtomic(trustPath, sorted, 0o600);
  } catch (err) {
    log.warn("sandbox_trust_seed_failed", { trustPath, error: err?.message ?? String(err) });
  }
}

function stageHoistedNpmDependencies(hostPkgDir, npmNodeModulesRoot, stageDir, log) {
  let rootPkg;
  try {
    rootPkg = JSON.parse(fs.readFileSync(path.join(hostPkgDir, "package.json"), "utf8"));
  } catch {
    return;
  }
  const readRuntimeDeps = (pkgObj) => {
    const names = [];
    for (const field of ["dependencies", "optionalDependencies"]) {
      const section = pkgObj?.[field];
      if (!section || typeof section !== "object") continue;
      for (const dep of Object.keys(section)) names.push(dep);
    }
    return names;
  };

  const queue = readRuntimeDeps(rootPkg);
  if (queue.length === 0) return;

  const visited = new Set(typeof rootPkg?.name === "string" ? [rootPkg.name] : []);
  while (queue.length > 0) {
    const depName = queue.shift();
    if (!depName || visited.has(depName) || PI_PROVIDED_PEER_PACKAGES.has(depName)) continue;
    if (/[\x00\\]/.test(depName) || depName.split("/").some((seg) => !seg || seg === "." || seg === "..")) continue;
    visited.add(depName);

    const depSrc = path.resolve(npmNodeModulesRoot, depName);
    if (!isWithinRoot(depSrc, npmNodeModulesRoot) || !fs.existsSync(depSrc)) continue;

    const depDst = path.join(stageDir, "node_modules", ...depName.split("/"));
    if (!fs.existsSync(depDst)) {
      syncHostTreeDereferenced(depSrc, depDst, { logger: log, cleanDestination: true });
    }
    try {
      const depPkg = JSON.parse(fs.readFileSync(path.join(depSrc, "package.json"), "utf8"));
      for (const transitive of readRuntimeDeps(depPkg)) {
        if (!visited.has(transitive)) queue.push(transitive);
      }
    } catch { /* no package.json or unreadable */ }
  }
}

function splitGlobBaseAndSuffix(rawPath) {
  const normalized = rawPath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const firstWildcardIdx = segments.findIndex((seg) => seg.includes("*") || seg.includes("?"));
  if (firstWildcardIdx < 0) return { base: rawPath, globSuffix: null };
  const baseSegments = segments.slice(0, firstWildcardIdx);
  const suffixSegments = segments.slice(firstWildcardIdx);
  return {
    base: baseSegments.join("/"),
    globSuffix: suffixSegments.join("/"),
  };
}

/**
 * Prepare and refresh the isolated container `agent-dir/`, read-only host user snapshots
 * (`~/.pi/agent/{skills,agents,prompts}` + `~/.agents/skills`), read-only mirrored host
 * `settings.json` packages/extensions/skills/prompts (including hoisted npm deps & filters),
 * and sandbox workspace trust.
 */
export function prepareSandboxAgentDir(opts) {
  const { sandboxDir, hostAgentDir } = opts;
  const homeDir = opts.homeDir ?? os.homedir();
  const hostPiDir = opts.hostPiDir ?? path.join(homeDir, ".pi");
  const workspacePath = opts.workspacePath ?? null;
  const piConfigDir = opts.piConfigDir ?? null;
  const log = opts.logger ?? createPodmanLogger();

  const agentDir = path.join(sandboxDir, "agent-dir");
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });

  const ensureAgentDirPlaceholder = (relDir) => {
    const parts = relDir.split("/").filter(Boolean);
    let current = agentDir;
    for (const part of parts) {
      current = path.join(current, part);
      try {
        const st = fs.lstatSync(current);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          fs.rmSync(current, { recursive: true, force: true });
        }
      } catch { /* absent */ }
      fs.mkdirSync(current, { recursive: true, mode: 0o700 });
    }
    return current;
  };

  const ensureAgentFilePlaceholder = (relFile) => {
    const parts = relFile.split("/").filter(Boolean);
    if (parts.length > 1) {
      ensureAgentDirPlaceholder(parts.slice(0, -1).join("/"));
    }
    const absPlaceholder = path.join(agentDir, ...parts);
    try {
      const st = fs.lstatSync(absPlaceholder);
      if (!st.isFile() || st.isSymbolicLink()) {
        fs.rmSync(absPlaceholder, { recursive: true, force: true });
      } else {
        return absPlaceholder;
      }
    } catch { /* absent */ }
    try {
      fs.writeFileSync(absPlaceholder, "", { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    return absPlaceholder;
  };

  const shouldSkipGlobalBundleEntry = (name, isDir) =>
    isDir ? RESOURCE_BUNDLE_EXCLUDED_DIRS.has(name) : isSecretOrBackupResourceFileName(name);
  const shouldSkipGlobalConfigEntry = (name, isDir) =>
    isDir ? GLOBAL_PI_EXCLUDED_DIRS.has(name) : isExcludedGlobalPiFileName(name);
  const validateGlobalRealTarget = createGlobalPiSymlinkValidator({
    homeDir,
    hostPiDir,
    hostAgentDir,
    allowedExternalRoots: opts.allowedExternalRoots,
  });

  const resolveSnapshotMount = (srcDir, snapDir, extraOpts = {}) => {
    const res = syncHostTreeDereferenced(srcDir, snapDir, {
      logger: log,
      shouldSkipEntry: shouldSkipGlobalBundleEntry,
      ...extraOpts,
    });
    if (res.synced) return snapDir;
    // Retain last usable snapshot when a directory read failed rather than replacing or dropping it.
    if (res.incomplete && fs.existsSync(snapDir)) return snapDir;
    return null;
  };

  // 1. Stage dereferenced read-only snapshots of host user skills, agents, and prompts.
  const hostSkillsDir = resolveSnapshotMount(path.join(hostAgentDir, "skills"), path.join(sandboxDir, "host-skills"));
  if (hostSkillsDir) ensureAgentDirPlaceholder("skills");

  const hostAgentsSkillsDir = resolveSnapshotMount(
    path.join(homeDir, ".agents", "skills"),
    path.join(sandboxDir, "host-agents-skills"),
  );

  const hostAgentsDir = resolveSnapshotMount(path.join(hostAgentDir, "agents"), path.join(sandboxDir, "host-agents"));
  if (hostAgentsDir) ensureAgentDirPlaceholder("agents");

  const hostPromptsDir = resolveSnapshotMount(path.join(hostAgentDir, "prompts"), path.join(sandboxDir, "host-prompts"));
  if (hostPromptsDir) ensureAgentDirPlaceholder("prompts");

  // 1b. Stage dereferenced read-only snapshots of static global `~/.pi/` and `~/.pi/agent/`
  //     config files and resource dirs (strictly excluding dynamic/runtime/backup/secret paths).
  const hostGlobalPiStageDir = path.join(sandboxDir, "host-global-pi");
  const hostGlobalPiMounts = [];
  const nextAgentPlaceholders = new Set();

  const resolveGlobalFileSnapshot = (srcFile, dstFile) => {
    try {
      if (fs.statSync(srcFile).isDirectory()) {
        if (fs.existsSync(dstFile)) {
          try { fs.rmSync(dstFile, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
        return null;
      }
    } catch { /* let syncHostTreeDereferenced handle ENOENT, broken symlinks, and unreadable files */ }
    const res = syncHostTreeDereferenced(srcFile, dstFile, {
      logger: log,
      validateRealTarget: validateGlobalRealTarget,
    });
    if (res.synced && res.isFile) return dstFile;
    if (res.incomplete && fs.existsSync(dstFile)) return dstFile;
    return null;
  };

  for (const spec of GLOBAL_PI_STATIC_FILE_MOUNTS) {
    const srcFile = path.join(spec.base === "agent" ? hostAgentDir : hostPiDir, spec.relSource);
    const dstFile = path.join(hostGlobalPiStageDir, spec.stageName);
    const staged = resolveGlobalFileSnapshot(srcFile, dstFile);
    if (staged) {
      hostGlobalPiMounts.push({ hostPath: staged, containerPath: spec.containerPath });
      if (spec.agentPlaceholder) nextAgentPlaceholders.add(spec.agentPlaceholder);
    }
  }

  const globalDirStagedMap = new Map();
  for (const spec of GLOBAL_PI_STATIC_DIR_MOUNTS) {
    const srcDir = path.join(spec.base === "agent" ? hostAgentDir : hostPiDir, spec.relSource);
    let isDir = false;
    try {
      isDir = fs.statSync(srcDir).isDirectory();
    } catch (err) {
      isDir = err?.code !== "ENOENT"; // let syncHostTreeDereferenced handle unreadable dirs
    }
    const snapDir = path.join(sandboxDir, spec.stageName);
    let staged = null;
    if (isDir) {
      staged = resolveSnapshotMount(srcDir, snapDir, {
        validateRealTarget: validateGlobalRealTarget,
        shouldSkipEntry: RESOURCE_BUNDLE_DIR_NAMES.has(spec.relSource)
          ? shouldSkipGlobalBundleEntry
          : shouldSkipGlobalConfigEntry,
      });
    } else if (fs.existsSync(snapDir)) {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    if (staged) {
      globalDirStagedMap.set(spec.containerPath, { srcDir, staged });
      hostGlobalPiMounts.push({ hostPath: staged, containerPath: spec.containerPath });
      if (spec.agentPlaceholderDir) {
        ensureAgentDirPlaceholder(spec.agentPlaceholderDir);
      }
    }
  }

  // Mirror static JSON/JSONC config files directly under `~/.pi/agent/extensions/` (e.g. gortex.json)
  // without clobbering the writable container extensions directory.
  const hostAgentExtDir = path.join(hostAgentDir, "extensions");
  const stagedAgentExtConfigDir = path.join(hostGlobalPiStageDir, "agent-extensions");
  const activeExtConfigNames = new Set();
  let extEntries = [];
  try {
    if (fs.statSync(hostAgentExtDir).isDirectory()) {
      extEntries = fs.readdirSync(hostAgentExtDir, { withFileTypes: true });
    }
  } catch {
    extEntries = [];
  }
  for (const entry of extEntries) {
    const name = entry.name;
    if (!/^[^/]+\.jsonc?$/i.test(name)) continue;
    if (isExcludedGlobalPiFileName(name) || /[:\x00-\x1f\x7f]/.test(name)) continue;
    const srcFile = path.join(hostAgentExtDir, name);
    const dstFile = path.join(stagedAgentExtConfigDir, name);
    const staged = resolveGlobalFileSnapshot(srcFile, dstFile);
    if (staged) {
      activeExtConfigNames.add(name);
      hostGlobalPiMounts.push({
        hostPath: staged,
        containerPath: `/home/peer/.pi/agent/extensions/${name}`,
      });
      nextAgentPlaceholders.add(`extensions/${name}`);
    }
  }
  if (activeExtConfigNames.size === 0) {
    try { fs.rmSync(stagedAgentExtConfigDir, { recursive: true, force: true }); } catch { /* ignore */ }
  } else if (fs.existsSync(stagedAgentExtConfigDir)) {
    try {
      for (const existing of fs.readdirSync(stagedAgentExtConfigDir)) {
        if (!activeExtConfigNames.has(existing)) {
          fs.rmSync(path.join(stagedAgentExtConfigDir, existing), { recursive: true, force: true });
        }
      }
    } catch { /* best-effort */ }
  }

  // Reconcile empty bind-mount placeholder files inside `agentDir` so removed host files
  // never leave stale 0-byte JSON placeholders on respawn.
  const placeholderManifestPath = path.join(sandboxDir, ".agent-mount-placeholders.json");
  let prevPlaceholders = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(placeholderManifestPath, "utf8"));
    if (Array.isArray(parsed)) prevPlaceholders = parsed.filter((p) => typeof p === "string");
  } catch { /* no previous manifest */ }
  for (const relPlaceholder of prevPlaceholders) {
    if (nextAgentPlaceholders.has(relPlaceholder)) continue;
    const absPlaceholder = path.join(agentDir, ...relPlaceholder.split("/"));
    try {
      const st = fs.lstatSync(absPlaceholder);
      if (st.isFile() && !st.isSymbolicLink() && st.size === 0) {
        fs.unlinkSync(absPlaceholder);
        pruneEmptyDirsUpTo(path.dirname(absPlaceholder), agentDir);
      }
    } catch { /* absent or non-empty peer file */ }
  }
  for (const relPlaceholder of nextAgentPlaceholders) {
    ensureAgentFilePlaceholder(relPlaceholder);
  }
  if (nextAgentPlaceholders.size > 0) {
    writeJsonAtomic(placeholderManifestPath, [...nextAgentPlaceholders], 0o600);
  } else if (fs.existsSync(placeholderManifestPath)) {
    try { fs.unlinkSync(placeholderManifestPath); } catch { /* ignore */ }
  }

  // 2. Read host settings.json (read-only) and mirror non-bundled packages + local resources.
  let hostSettings = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(hostAgentDir, "settings.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      hostSettings = parsed;
    }
  } catch {
    hostSettings = {};
  }

  const hostPackagesRoot = path.join(sandboxDir, "host-packages");
  const npmNodeModulesRoot = path.join(hostAgentDir, "npm", "node_modules");
  const activeSlugs = new Set();
  const stagedByRealPath = new Map();
  const hostPackageMounts = [];
  const hostRootMappings = [];

  const registerHostMapping = (hostRoot, containerRoot) => {
    hostRootMappings.push({
      hostRoot: path.resolve(hostRoot),
      hostRealRoot: safeRealPath(hostRoot),
      containerRoot,
    });
  };
  if (piConfigDir) registerHostMapping(piConfigDir, "/opt/pi-config");
  if (hostSkillsDir) registerHostMapping(path.join(hostAgentDir, "skills"), "/home/peer/.pi/agent/skills");
  if (hostAgentsSkillsDir) registerHostMapping(path.join(homeDir, ".agents", "skills"), "/home/peer/.agents/skills");
  if (hostAgentsDir) registerHostMapping(path.join(hostAgentDir, "agents"), "/home/peer/.pi/agent/agents");
  if (hostPromptsDir) registerHostMapping(path.join(hostAgentDir, "prompts"), "/home/peer/.pi/agent/prompts");
  for (const [containerPath, info] of globalDirStagedMap.entries()) {
    registerHostMapping(info.srcDir, containerPath);
  }

  const translateHostPathToContainer = (absHostPath) => {
    const resolved = path.resolve(absHostPath);
    const real = safeRealPath(absHostPath);
    const ordered = [...hostRootMappings].sort((a, b) => b.hostRoot.length - a.hostRoot.length);
    for (const mapping of ordered) {
      for (const [candidate, root] of [[resolved, mapping.hostRoot], [real, mapping.hostRealRoot]]) {
        if (candidate === root) return mapping.containerRoot;
        if (candidate.startsWith(`${root}${path.sep}`)) {
          const rel = toPosixRelPath(path.relative(root, candidate));
          return `${mapping.containerRoot}/${rel}`;
        }
      }
    }
    return null;
  };

  const stageHostPackageSource = (hostPath, label, sourceKind = "local") => {
    let stat;
    try {
      stat = fs.statSync(hostPath);
    } catch (err) {
      log.warn("sandbox_host_package_not_installed", {
        hostPath,
        label,
        error: err?.code || err?.message || String(err),
      });
      return null;
    }
    if (!stat.isDirectory() && !stat.isFile()) {
      log.warn("sandbox_host_package_unsupported_type", { hostPath, label });
      return null;
    }

    const realKey = safeRealPath(hostPath);
    if (stagedByRealPath.has(realKey)) {
      return stagedByRealPath.get(realKey);
    }

    const slug = buildHostPackageSlug(label, realKey);
    const stageDir = path.join(hostPackagesRoot, slug);
    const mountContainerDir = `${HOST_PACKAGES_CONTAINER_ROOT}/${slug}`;

    if (stat.isFile()) {
      const fileName = path.basename(hostPath);
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o755 });
      const res = syncHostTreeDereferenced(hostPath, path.join(stageDir, fileName), {
        logger: log,
        cleanDestination: false,
      });
      if (!res.synced) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
        return null;
      }
      const containerEntryPath = `${mountContainerDir}/${fileName}`;
      activeSlugs.add(slug);
      hostPackageMounts.push({ hostPath: stageDir, containerPath: mountContainerDir });
      stagedByRealPath.set(realKey, containerEntryPath);
      registerHostMapping(hostPath, containerEntryPath);
      return containerEntryPath;
    }

    const res = syncHostTreeDereferenced(hostPath, stageDir, { logger: log, cleanDestination: true });
    if (!res.synced) {
      if (res.incomplete && fs.existsSync(stageDir)) {
        activeSlugs.add(slug);
        hostPackageMounts.push({ hostPath: stageDir, containerPath: mountContainerDir });
        stagedByRealPath.set(realKey, mountContainerDir);
        registerHostMapping(hostPath, mountContainerDir);
        return mountContainerDir;
      }
      return null;
    }
    if (sourceKind === "npm") {
      stageHoistedNpmDependencies(hostPath, npmNodeModulesRoot, stageDir, log);
    }
    activeSlugs.add(slug);
    hostPackageMounts.push({ hostPath: stageDir, containerPath: mountContainerDir });
    stagedByRealPath.set(realKey, mountContainerDir);
    registerHostMapping(hostPath, mountContainerDir);
    return mountContainerDir;
  };

  const mirroredPackages = [];
  if (Array.isArray(hostSettings.packages)) {
    for (const entry of hostSettings.packages) {
      const isObj = entry && typeof entry === "object" && !Array.isArray(entry);
      const rawSource = typeof entry === "string" ? entry : (isObj && typeof entry.source === "string" ? entry.source : null);
      if (!rawSource) continue;

      const resolved = resolveHostPackageInstallPath(rawSource, { hostAgentDir, homeDir });
      if (!resolved) {
        log.warn("sandbox_host_package_unrecognized", { source: rawSource });
        continue;
      }
      if (resolved.bundled || isBundledHostPackagePath(resolved.hostPath, piConfigDir)) {
        log.debug("sandbox_host_package_skipped_bundled", { source: rawSource });
        continue;
      }
      const containerPath = stageHostPackageSource(resolved.hostPath, resolved.label, resolved.kind);
      if (!containerPath) continue;
      mirroredPackages.push(isObj ? { ...entry, source: containerPath } : containerPath);
    }
  }

  const mirrorLocalResourceList = (rawList, resourceKind) => {
    const out = [];
    if (!Array.isArray(rawList)) return out;
    for (const item of rawList) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;

      if (resourceKind === "extensions" && trimmed.startsWith("builtin:")) {
        out.push(trimmed);
        continue;
      }

      // Filter / override entries (!pattern, +path, -path): translate host paths to container
      // paths while preserving relative/glob patterns and exact evaluation order.
      if (trimmed.startsWith("!") || trimmed.startsWith("+") || trimmed.startsWith("-")) {
        const prefix = trimmed[0];
        const body = trimmed.slice(1).trim();
        if (!body) continue;
        if (resourceKind === "extensions" && body.startsWith("builtin:")) {
          out.push(`${prefix}${body}`);
          continue;
        }
        const { base, globSuffix } = splitGlobBaseAndSuffix(body);
        const looksPathLike =
          body.startsWith("/") ||
          body.startsWith("~") ||
          body.startsWith("./") ||
          body.startsWith("../");
        if (base) {
          const expandedBase = expandHomePath(base, homeDir);
          const resolvedBase = path.isAbsolute(expandedBase)
            ? path.resolve(expandedBase)
            : path.resolve(hostAgentDir, expandedBase);
          const translated = translateHostPathToContainer(resolvedBase);
          if (translated) {
            out.push(`${prefix}${globSuffix ? `${translated}/${globSuffix}` : translated}`);
            continue;
          }
          if (prefix === "+" && !globSuffix && fs.existsSync(resolvedBase) && !isBundledHostPackagePath(resolvedBase, piConfigDir)) {
            const containerPath = stageHostPackageSource(resolvedBase, `${resourceKind}-${path.basename(resolvedBase)}`);
            if (containerPath) out.push(`+${containerPath}`);
            continue;
          }
        }
        if (!looksPathLike) {
          out.push(`${prefix}${body}`);
        }
        continue;
      }

      // Wildcard glob resource entries (e.g. ~/extra-prompts/*.md): stage base dir & keep glob.
      if (trimmed.includes("*") || trimmed.includes("?")) {
        const { base, globSuffix } = splitGlobBaseAndSuffix(trimmed);
        if (!base) {
          out.push(trimmed);
          continue;
        }
        const expandedBase = expandHomePath(base, homeDir);
        const resolvedBase = path.isAbsolute(expandedBase)
          ? path.resolve(expandedBase)
          : path.resolve(hostAgentDir, expandedBase);
        const translated = translateHostPathToContainer(resolvedBase);
        if (translated) {
          out.push(`${translated}/${globSuffix}`);
          continue;
        }
        if (!isBundledHostPackagePath(resolvedBase, piConfigDir)) {
          const containerBase = stageHostPackageSource(resolvedBase, `${resourceKind}-${path.basename(resolvedBase)}`);
          if (containerBase) out.push(`${containerBase}/${globSuffix}`);
        }
        continue;
      }

      const expanded = expandHomePath(trimmed, homeDir);
      const resolvedPath = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(hostAgentDir, expanded);
      if (isBundledHostPackagePath(resolvedPath, piConfigDir)) continue;
      const alreadyMapped = translateHostPathToContainer(resolvedPath);
      if (alreadyMapped) {
        out.push(alreadyMapped);
        continue;
      }
      const containerPath = stageHostPackageSource(resolvedPath, `${resourceKind}-${path.basename(resolvedPath)}`);
      if (containerPath) out.push(containerPath);
    }
    return out;
  };

  const mirroredExtensions = mirrorLocalResourceList(hostSettings.extensions, "extensions");
  const mirroredSkills = mirrorLocalResourceList(hostSettings.skills, "skills");
  const mirroredPrompts = mirrorLocalResourceList(hostSettings.prompts, "prompts");

  // Clean up any stale staged host-package directories from previous runs.
  if (activeSlugs.size === 0) {
    try { fs.rmSync(hostPackagesRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  } else if (fs.existsSync(hostPackagesRoot)) {
    try {
      for (const existing of fs.readdirSync(hostPackagesRoot)) {
        if (!activeSlugs.has(existing)) {
          fs.rmSync(path.join(hostPackagesRoot, existing), { recursive: true, force: true });
        }
      }
    } catch { /* best-effort */ }
  }

  // 3. Always refresh container settings.json cleanly on every start/respawn.
  const containerSettingsPath = path.join(agentDir, "settings.json");
  const seeded = {
    ...(typeof hostSettings.defaultProvider === "string" ? { defaultProvider: hostSettings.defaultProvider } : {}),
    ...(typeof hostSettings.defaultModel === "string" ? { defaultModel: hostSettings.defaultModel } : {}),
    ...(typeof hostSettings.theme === "string" ? { theme: hostSettings.theme } : {}),
    ...(typeof hostSettings.defaultThinkingLevel === "string" ? { defaultThinkingLevel: hostSettings.defaultThinkingLevel } : {}),
    ...(typeof hostSettings.steeringMode === "string" ? { steeringMode: hostSettings.steeringMode } : {}),
    ...(typeof hostSettings.followUpMode === "string" ? { followUpMode: hostSettings.followUpMode } : {}),
    ...(typeof hostSettings.enableSkillCommands === "boolean" ? { enableSkillCommands: hostSettings.enableSkillCommands } : {}),
    enableInstallTelemetry: false,
    packages: [
      "/opt/pi-config",
      "/opt/node_modules/@myk-org/pi-vertex-claude",
      "/opt/node_modules/pi-web-access",
      ...mirroredPackages,
    ],
    ...(mirroredExtensions.length > 0 ? { extensions: mirroredExtensions } : {}),
    ...(mirroredSkills.length > 0 ? { skills: mirroredSkills } : {}),
    ...(mirroredPrompts.length > 0 ? { prompts: mirroredPrompts } : {}),
  };
  writeJsonAtomic(containerSettingsPath, seeded, 0o600);

  // 4. Seed sandbox workspace project trust so Pi loads `.pi/{skills,prompts}` in headless RPC mode.
  seedSandboxWorkspaceTrust(agentDir, workspacePath, log);

  const hostAuthPath = path.join(hostAgentDir, "auth.json");
  const hasHostAuth = fs.existsSync(hostAuthPath);
  if (hasHostAuth) {
    ensureAgentFilePlaceholder("auth.json");
  }

  const hostModelsPath = path.join(hostAgentDir, "models.json");
  const hasHostModels = fs.existsSync(hostModelsPath);
  if (hasHostModels) {
    ensureAgentFilePlaceholder("models.json");
  }

  log.info("sandbox_host_resources_staged", {
    hostSkills: Boolean(hostSkillsDir),
    hostAgentsSkills: Boolean(hostAgentsSkillsDir),
    hostAgents: Boolean(hostAgentsDir),
    hostPrompts: Boolean(hostPromptsDir),
    hostPackageCount: hostPackageMounts.length,
    hostGlobalPiMountCount: hostGlobalPiMounts.length,
  });

  return {
    agentDir,
    hostAuthJsonPath: hasHostAuth ? hostAuthPath : null,
    hostModelsJsonPath: hasHostModels ? hostModelsPath : null,
    hostSkillsDir,
    hostAgentsSkillsDir,
    hostAgentsDir,
    hostPromptsDir,
    hostPackageMounts,
    hostGlobalPiMounts,
  };
}

/**
 * Snapshot existing session transcript IDs inside `sandboxDir/agent-dir/sessions`
 * so changing `parentPiSessionId` on sandbox reuse never re-attributes older transcripts
 * to the new owner. Hardened against container-controlled symlink/FIFO races: verifies every
 * directory segment with `lstatSync` (rejecting symlinks), opens leaves with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, confirms `fstatSync(fd).isFile()`, and reads at most
 * 4 KiB of the first JSONL header line for `session.id` (falling back to filename stem only
 * when no valid header `id` is present).
 */
function snapshotExistingSandboxSessionParents(sandboxDir, existingParents, ownerParentId) {
  const out = {};
  if (existingParents && typeof existingParents === "object" && !Array.isArray(existingParents)) {
    for (const [k, v] of Object.entries(existingParents)) {
      if (typeof k === "string" && k.trim() && typeof v === "string") {
        out[k.trim()] = v.trim();
      }
    }
  }
  const isRealDirNoSymlink = (targetPath) => {
    try {
      const st = fs.lstatSync(targetPath);
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  };
  let realSandboxDir;
  try {
    realSandboxDir = fs.realpathSync(sandboxDir);
  } catch {
    return out;
  }
  const expectedAgentDir = path.join(realSandboxDir, "agent-dir");
  const expectedSessionsRoot = path.join(expectedAgentDir, "sessions");
  const agentDir = path.join(sandboxDir, "agent-dir");
  const sessionsRoot = path.join(agentDir, "sessions");
  if (!isRealDirNoSymlink(agentDir) || !isRealDirNoSymlink(sessionsRoot)) {
    return out;
  }
  try {
    if (fs.realpathSync(agentDir) !== expectedAgentDir) return out;
    if (fs.realpathSync(sessionsRoot) !== expectedSessionsRoot) return out;
  } catch {
    return out;
  }
  let subdirs;
  try {
    subdirs = fs.readdirSync(expectedSessionsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  const normalizedOwner = typeof ownerParentId === "string" ? ownerParentId.trim() : "";
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);
  const sessionsRootPrefix = `${expectedSessionsRoot}${path.sep}`;
  const verifyOpenedFdConfined = (fd, st, fullPath) => {
    if (process.platform === "linux") {
      try {
        const fdTarget = fs.readlinkSync(`/proc/self/fd/${fd}`);
        return fdTarget.startsWith(sessionsRootPrefix);
      } catch {
        return false;
      }
    }
    try {
      const realFile = fs.realpathSync(fullPath);
      if (!realFile.startsWith(sessionsRootPrefix)) return false;
      const lst = fs.lstatSync(fullPath);
      return !lst.isSymbolicLink() && lst.isFile() && lst.dev === st.dev && lst.ino === st.ino;
    } catch {
      return false;
    }
  };
  const recordFile = (fullPath, fileName) => {
    let fd = -1;
    try {
      fd = fs.openSync(fullPath, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return;
      if (!verifyOpenedFdConfined(fd, st, fullPath)) return;
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] || "";
      let sid = "";
      try {
        const parsed = JSON.parse(firstLine);
        if (typeof parsed?.id === "string" && parsed.id.trim()) {
          sid = parsed.id.trim();
        }
      } catch { /* partial/invalid header falls back to stem */ }
      const stem = fileName.endsWith(".jsonl") ? fileName.slice(0, -6) : "";
      const key = sid || stem;
      if (key && !Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = normalizedOwner;
      }
    } catch { /* ignore ELOOP, ENOENT, non-regular or unreadable transcript */ } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  };
  for (const entry of subdirs) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = path.join(expectedSessionsRoot, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      recordFile(entryPath, entry.name);
    } else if (entry.isDirectory() && isRealDirNoSymlink(entryPath)) {
      try {
        if (fs.realpathSync(entryPath) !== entryPath) continue;
        for (const sub of fs.readdirSync(entryPath, { withFileTypes: true })) {
          if (!sub.isSymbolicLink() && sub.isFile() && sub.name.endsWith(".jsonl")) {
            recordFile(path.join(entryPath, sub.name), sub.name);
          }
        }
      } catch { /* ignore */ }
    }
  }
  return out;
}

/**
 * Write host-only `sandbox-meta.json` (`0o600`, never mounted into the container)
 * so host tools like `usage_db.py` can attribute sandbox sessions to the real host project
 * and owning parent Pi session.
 */
function writeSandboxMeta(
  sandboxDir,
  { cname, project, sourceCwd, containerName, parentPiSessionId, sessionParents, parentUpdatedAt },
) {
  const resolvedContainer =
    typeof containerName === "string" && containerName.trim()
      ? containerName.trim()
      : buildPeerContainerName(project, cname);
  const resolvedParentPiSessionId =
    typeof parentPiSessionId === "string" && parentPiSessionId.trim()
      ? parentPiSessionId.trim()
      : "";
  const hasSessionParents =
    sessionParents && typeof sessionParents === "object" && Object.keys(sessionParents).length > 0;
  const resolvedParentUpdatedAt =
    typeof parentUpdatedAt === "string" && parentUpdatedAt.trim() ? parentUpdatedAt.trim() : "";
  writeJsonAtomic(
    path.join(sandboxDir, "sandbox-meta.json"),
    {
      cname,
      project,
      sourceCwd,
      containerName: resolvedContainer,
      ...(resolvedParentPiSessionId ? { parentPiSessionId: resolvedParentPiSessionId } : {}),
      ...(resolvedParentUpdatedAt ? { parentUpdatedAt: resolvedParentUpdatedAt } : {}),
      ...(hasSessionParents ? { sessionParents } : {}),
    },
    0o600,
  );
}

/**
 * Prepare an isolated workspace clone for a containerized peer.
 * - Rejects non-Git directories (never bind-mounts a host non-Git directory `:rw`).
 * - Uses `git clone --no-hardlinks` so container writes cannot corrupt host Git object inodes.
 * - Syncs project `.pi/{skills,agents,prompts}` (resolving linked-worktree main repo root +
 *   dereferencing symlinks) on fresh clone, reuse, and revive while keeping `git status` clean.
 * - Records `{ sourceCwd, headSha, project, cname }` in `sandboxDir/source.json` and
 *   host-only `{ cname, project, sourceCwd, containerName, parentPiSessionId? }` in `sandboxDir/sandbox-meta.json`;
 *   re-clones when source path or HEAD changed, while preserving the existing clone on revive
 *   (`cwd === workspaceDir`).
 */
export function prepareSandboxWorkspace(opts) {
  const { sandboxDir, sourceCwd, project, cname, containerName } = opts;
  const incomingParentPiSessionId =
    typeof opts.parentPiSessionId === "string" && opts.parentPiSessionId.trim()
      ? opts.parentPiSessionId.trim()
      : "";
  const execFn = opts.execFileSync ?? execFileSync;
  const log = opts.logger ?? createPodmanLogger();

  const resolvedSource = path.resolve(sourceCwd);
  const workspaceDir = path.join(sandboxDir, "workspace");
  const resolvedWorkspace = path.resolve(workspaceDir);
  const markerPath = path.join(sandboxDir, "source.json");
  const metaPath = path.join(sandboxDir, "sandbox-meta.json");

  const readExistingMeta = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const extractMetaParentPiSessionId = (parsedMeta) => {
    for (const key of ["parentPiSessionId", "createdBySession"]) {
      if (typeof parsedMeta?.[key] === "string" && parsedMeta[key].trim()) {
        return parsedMeta[key].trim();
      }
    }
    return "";
  };
  const resolveMetaParentTransition = (existingMeta, nextParentId) => {
    const prevParentId = extractMetaParentPiSessionId(existingMeta);
    const existingSessionParents = existingMeta?.sessionParents;
    const existingUpdatedAt =
      typeof existingMeta?.parentUpdatedAt === "string" ? existingMeta.parentUpdatedAt.trim() : "";
    const effectiveParentId = nextParentId || prevParentId;
    const ownerChanged = Boolean(nextParentId && nextParentId !== prevParentId);
    const sessionParents = ownerChanged
      ? snapshotExistingSandboxSessionParents(sandboxDir, existingSessionParents, prevParentId)
      : (existingSessionParents && typeof existingSessionParents === "object" && !Array.isArray(existingSessionParents)
        ? existingSessionParents
        : undefined);
    const parentUpdatedAt = ownerChanged ? new Date().toISOString() : existingUpdatedAt;
    return { parentPiSessionId: effectiveParentId, sessionParents, parentUpdatedAt };
  };

  let existingMarker = null;
  try {
    existingMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    existingMarker = null;
  }

  if (
    existingMarker &&
    (existingMarker.project !== project || existingMarker.cname !== cname)
  ) {
    throw new Error(
      `Sandbox directory ${sandboxDir} belongs to peer ${existingMarker.cname}@${existingMarker.project}, not ${cname}@${project}`,
    );
  }

  // Revive path: `/coms` revive passes the peer's recorded sandbox workspace path directly.
  if (resolvedSource === resolvedWorkspace && fs.existsSync(path.join(workspaceDir, ".git"))) {
    if (
      typeof existingMarker?.sourceCwd === "string" &&
      path.resolve(existingMarker.sourceCwd) !== resolvedWorkspace &&
      fs.existsSync(existingMarker.sourceCwd)
    ) {
      const synced = syncProjectPiResources({
        sandboxDir,
        workspaceDir,
        sourceCwd: existingMarker.sourceCwd,
        homeDir: opts.homeDir,
        hostAgentDir: opts.hostAgentDir,
        allowedExternalRoots: opts.allowedExternalRoots,
        previousStagedFiles: existingMarker?.stagedProjectPiFiles,
        execFileSync: execFn,
        logger: log,
      });
      writeJsonAtomic(markerPath, {
        ...existingMarker,
        stagedProjectPiDirs: synced.stagedDirs,
        stagedProjectPiFiles: synced.stagedFiles,
      });
    }
    const existingMeta = readExistingMeta();
    const existingMetaSourceCwd =
      typeof existingMeta?.sourceCwd === "string" && existingMeta.sourceCwd.trim()
        ? existingMeta.sourceCwd.trim()
        : "";
    const revivedSourceCwd =
      typeof existingMarker?.sourceCwd === "string" && existingMarker.sourceCwd.trim()
        ? existingMarker.sourceCwd
        : (existingMetaSourceCwd || resolvedSource);
    const revivedParent = resolveMetaParentTransition(existingMeta, incomingParentPiSessionId);
    writeSandboxMeta(sandboxDir, {
      cname,
      project,
      sourceCwd: revivedSourceCwd,
      containerName,
      ...revivedParent,
    });
    log.info("sandbox_workspace_revived", { workspaceDir, project, cname });
    return { workspaceDir, cloned: false, revived: true, sourceCwd: revivedSourceCwd };
  }

  let isGit = false;
  try {
    execFn("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: resolvedSource,
      stdio: "ignore",
      timeout: 3000,
    });
    isGit = true;
  } catch {
    isGit = false;
  }

  if (!isGit) {
    throw new Error(
      `Podman peer sandbox requires a Git repository (${resolvedSource} is not a Git work tree). Set coms_peer_sandbox="off" via /pi-config-settings for non-Git directories.`,
    );
  }

  let sourceHead = "";
  try {
    sourceHead = String(execFn("git", ["rev-parse", "HEAD"], {
      cwd: resolvedSource,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    })).trim();
  } catch {
    sourceHead = "";
  }

  const hasExistingClone = fs.existsSync(path.join(workspaceDir, ".git"));
  const matchesSource =
    hasExistingClone &&
    existingMarker &&
    existingMarker.sourceCwd === resolvedSource &&
    existingMarker.headSha === sourceHead &&
    sourceHead.length > 0;

  if (matchesSource) {
    const synced = syncProjectPiResources({
      sandboxDir,
      workspaceDir,
      sourceCwd: resolvedSource,
      homeDir: opts.homeDir,
      hostAgentDir: opts.hostAgentDir,
      allowedExternalRoots: opts.allowedExternalRoots,
      previousStagedFiles: existingMarker?.stagedProjectPiFiles,
      execFileSync: execFn,
      logger: log,
    });
    writeJsonAtomic(markerPath, {
      ...existingMarker,
      stagedProjectPiDirs: synced.stagedDirs,
      stagedProjectPiFiles: synced.stagedFiles,
    });
    const reusedParent = resolveMetaParentTransition(readExistingMeta(), incomingParentPiSessionId);
    writeSandboxMeta(sandboxDir, {
      cname,
      project,
      sourceCwd: resolvedSource,
      containerName,
      ...reusedParent,
    });
    log.info("sandbox_workspace_reused", { sourceCwd: resolvedSource, workspaceDir, headSha: sourceHead });
    return { workspaceDir, cloned: false, revived: false, backupPath: null, sourceCwd: resolvedSource };
  }

  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });

  // Clone into a separate staging directory first so a failed clone NEVER erases an existing workspace.
  const stagingDir = path.join(sandboxDir, `workspace.staging.${process.pid}.${Date.now()}`);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  try {
    // --no-hardlinks copies Git object storage so container writes cannot modify shared host object inodes.
    execFn("git", ["clone", "--no-hardlinks", resolvedSource, stagingDir], {
      stdio: "ignore",
      timeout: 120_000,
    });

    const httpsOrigin = resolveHostOriginHttpsUrl(resolvedSource, execFn);
    if (httpsOrigin) {
      try {
        execFn("git", ["remote", "set-url", "origin", httpsOrigin], {
          cwd: stagingDir,
          stdio: "ignore",
          timeout: 5000,
        });
      } catch (err) {
        log.warn("sandbox_origin_rewrite_failed", { error: err?.message ?? String(err) });
      }
    } else {
      // Strip local filesystem origin path if host origin could not be safely normalized to HTTPS
      try {
        execFn("git", ["remote", "remove", "origin"], {
          cwd: stagingDir,
          stdio: "ignore",
          timeout: 5000,
        });
      } catch { /* ignore */ }
    }

    // Check if the previous workspace has uncommitted changes (including ignored peer files)
    // or unpushed local commits beyond the recorded source HEAD before replacing it.
    // Run git with core.fsmonitor=false & core.hooksPath=/dev/null so peer-controlled .git/config
    // can never execute host commands.
    let backupPath = null;
    let cleanOldDir = null;
    if (fs.existsSync(workspaceDir)) {
      let hasUnsavedWork = false;
      if (hasExistingClone) {
        try {
          const hostGlobalGitignore =
            opts.hostGlobalGitignorePath !== undefined
              ? opts.hostGlobalGitignorePath
              : resolveHostGlobalGitignore({
                  ...(opts.execFileSync ? { execFileSync: opts.execFileSync } : {}),
                  ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
                  logger: log,
                });
          const safeGitEnv = {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          };
          const statusArgs = [
            ...SAFE_GIT_INSPECT_FLAGS,
            ...(typeof hostGlobalGitignore === "string" &&
            hostGlobalGitignore &&
            path.isAbsolute(hostGlobalGitignore) &&
            !/[\r\n\x00-\x1f\x7f]/.test(hostGlobalGitignore)
              ? ["-c", `core.excludesFile=${hostGlobalGitignore}`]
              : []),
            "status",
            "--porcelain",
            "--ignored=matching",
          ];
          const dirty = String(execFn(
            "git",
            statusArgs,
            {
              cwd: workspaceDir,
              encoding: "utf8",
              timeout: 5000,
              env: safeGitEnv,
              stdio: ["ignore", "pipe", "ignore"],
            },
          )).trim();
          const baseSha =
            typeof existingMarker?.headSha === "string" && /^[a-f0-9]{40}$/i.test(existingMarker.headSha)
              ? existingMarker.headSha
              : null;
          const logArgs = [
            ...SAFE_GIT_INSPECT_FLAGS,
            "log",
            "--branches",
            "--not",
            ...(baseSha ? [baseSha] : []),
            "--remotes",
            "--oneline",
          ];
          const unpushed = String(execFn("git", logArgs, {
            cwd: workspaceDir,
            encoding: "utf8",
            timeout: 5000,
            env: safeGitEnv,
            stdio: ["ignore", "pipe", "ignore"],
          })).trim();
          hasUnsavedWork =
            isDirtyBeyondStagedProjectPi(
              dirty,
              workspaceDir,
              existingMarker?.stagedProjectPiDirs,
              existingMarker?.stagedProjectPiFiles,
            ) ||
            unpushed.length > 0;
        } catch {
          // If git inspection fails on an existing dir, preserve it as a backup rather than deleting blindly.
          hasUnsavedWork = true;
        }
      } else {
        hasUnsavedWork = fs.readdirSync(workspaceDir).length > 0;
      }

      if (hasUnsavedWork) {
        backupPath = path.join(sandboxDir, `workspace.${Date.now()}.bak`);
        fs.renameSync(workspaceDir, backupPath);
        log.warn("sandbox_workspace_backed_up", {
          previousWorkspace: workspaceDir,
          backupPath,
          reason: "uncommitted_ignored_or_unpushed_work",
        });
      } else {
        cleanOldDir = path.join(sandboxDir, `workspace.old.${process.pid}.${Date.now()}`);
        fs.renameSync(workspaceDir, cleanOldDir);
      }
    }

    try {
      fs.renameSync(stagingDir, workspaceDir);
    } catch (renameErr) {
      // Roll back previous workspace if swap fails
      const restoreFrom = backupPath || cleanOldDir;
      if (restoreFrom && fs.existsSync(restoreFrom) && !fs.existsSync(workspaceDir)) {
        try { fs.renameSync(restoreFrom, workspaceDir); } catch { /* ignore */ }
      }
      throw renameErr;
    }

    if (cleanOldDir) {
      try { fs.rmSync(cleanOldDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    // Bound workspace.*.bak retention to the N newest backups so ~/.pi/sandboxes never grows unbounded.
    const maxBackups = Number.isInteger(opts.maxBackups) && opts.maxBackups >= 1 ? opts.maxBackups : MAX_SANDBOX_BACKUPS;
    try {
      const backups = fs.readdirSync(sandboxDir)
        .filter((name) => /^workspace\.\d+\.bak$/.test(name))
        .map((name) => {
          const full = path.join(sandboxDir, name);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
          return { name, full, mtimeMs };
        })
        .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));
      for (const stale of backups.slice(maxBackups)) {
        try {
          fs.rmSync(stale.full, { recursive: true, force: true });
          log.info("sandbox_workspace_backup_pruned", { prunedPath: stale.full, kept: maxBackups });
        } catch (pruneErr) {
          log.warn("sandbox_workspace_backup_prune_failed", { path: stale.full, error: pruneErr?.message ?? String(pruneErr) });
        }
      }
    } catch { /* best-effort */ }

    const synced = syncProjectPiResources({
      sandboxDir,
      workspaceDir,
      sourceCwd: resolvedSource,
      homeDir: opts.homeDir,
      hostAgentDir: opts.hostAgentDir,
      allowedExternalRoots: opts.allowedExternalRoots,
      execFileSync: execFn,
      logger: log,
    });

    writeJsonAtomic(markerPath, {
      sourceCwd: resolvedSource,
      headSha: sourceHead,
      project,
      cname,
      stagedProjectPiDirs: synced.stagedDirs,
      stagedProjectPiFiles: synced.stagedFiles,
      clonedAt: new Date().toISOString(),
    });
    const clonedParent = resolveMetaParentTransition(readExistingMeta(), incomingParentPiSessionId);
    writeSandboxMeta(sandboxDir, {
      cname,
      project,
      sourceCwd: resolvedSource,
      containerName,
      ...clonedParent,
    });
    log.info("sandbox_workspace_cloned", {
      sourceCwd: resolvedSource,
      workspaceDir,
      headSha: sourceHead,
      httpsOrigin: Boolean(httpsOrigin),
      ...(backupPath ? { backupPath } : {}),
    });
    return { workspaceDir, cloned: true, revived: false, backupPath, sourceCwd: resolvedSource };
  } catch (err) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function validatePodmanMemory(raw) {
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
export function normalizePodmanResources(raw = {}) {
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
 * Exported so `coms-peer-supervisor.mjs` and unit tests exercise the exact same parser.
 */
export function parseSupervisorPodmanFlags(argv = []) {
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

export function buildPodmanRunArgs(opts) {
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
  const pidiffHost = opts.pidiffHost || DEFAULT_PIDIFF_HOST;
  const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
  const gid = opts.gid ?? (typeof process.getgid === "function" ? process.getgid() : 1000);
  const env = opts.env ?? process.env;
  const passthroughKeys = opts.passthroughEnvKeys ?? DEFAULT_PASSTHROUGH_ENV_KEYS;

  // Mount ONLY this peer's project registry dir and the sockets dir — NEVER the entire COMS root
  // (which holds host-owned `peers/` supervisor records, `history.jsonl`, and other projects).
  const projectComsDir = path.join(opts.comsDir, "projects", opts.project);
  const socketsComsDir = path.join(opts.comsDir, "sockets");

  const args = [
    "run",
    "-d",
    "--name", containerName,
    "--init",
    "--cpus", String(cpus),
    "--memory", String(memory),
    "--pids-limit", String(pidsLimit),
  ];

  // Map calling host user to container `peer` (1000:1000) dynamically for any non-root UID/GID.
  if (uid !== 0 && gid !== 0) {
    args.push("--userns=keep-id:uid=1000,gid=1000");
  }

  // Only disable SELinux confinement when SELinux is actually Enforcing; NEVER relabel host ~/.pi/ with :Z/:z.
  if (opts.selinuxEnforcing === true) {
    args.push("--security-opt", "label=disable");
  }

  args.push(
    "-v", `${opts.piConfigDir}:/opt/pi-config:ro`,
    "-v", `${opts.agentDir}:/home/peer/.pi/agent:rw`,
  );
  if (opts.hostAuthJsonPath) {
    args.push("-v", `${opts.hostAuthJsonPath}:/home/peer/.pi/agent/auth.json:ro`);
  }
  if (opts.hostModelsJsonPath) {
    args.push("-v", `${opts.hostModelsJsonPath}:/home/peer/.pi/agent/models.json:ro`);
  }
  if (opts.hostSkillsDir) {
    args.push("-v", `${opts.hostSkillsDir}:/home/peer/.pi/agent/skills:ro`);
  }
  if (opts.hostAgentsSkillsDir) {
    args.push("-v", `${opts.hostAgentsSkillsDir}:/home/peer/.agents/skills:ro`);
  }
  if (opts.hostAgentsDir) {
    args.push("-v", `${opts.hostAgentsDir}:/home/peer/.pi/agent/agents:ro`);
  }
  if (opts.hostPromptsDir) {
    args.push("-v", `${opts.hostPromptsDir}:/home/peer/.pi/agent/prompts:ro`);
  }
  if (Array.isArray(opts.hostPackageMounts)) {
    for (const mount of opts.hostPackageMounts) {
      if (!mount || typeof mount.hostPath !== "string" || typeof mount.containerPath !== "string") continue;
      if (!mount.hostPath.trim() || /[:\x00-\x1f]/.test(mount.hostPath)) continue;
      if (!mount.containerPath.startsWith(`${HOST_PACKAGES_CONTAINER_ROOT}/`)) continue;
      if (mount.containerPath.includes("..") || /[:\x00-\x1f]/.test(mount.containerPath)) continue;
      args.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
    }
  }
  if (Array.isArray(opts.hostGlobalPiMounts)) {
    const seenGlobalPiTargets = new Set();
    for (const mount of opts.hostGlobalPiMounts) {
      if (!mount || typeof mount.hostPath !== "string" || typeof mount.containerPath !== "string") continue;
      if (
        !mount.hostPath.trim() ||
        !path.isAbsolute(mount.hostPath) ||
        /[:\x00-\x1f\x7f]/.test(mount.hostPath)
      ) {
        continue;
      }
      if (!isAllowedGlobalPiContainerMountPath(mount.containerPath)) continue;
      if (seenGlobalPiTargets.has(mount.containerPath)) continue;
      seenGlobalPiTargets.add(mount.containerPath);
      args.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
    }
  }
  const hasHostGlobalGitignore = isMountableHostGlobalGitignore(opts.hostGlobalGitignorePath);
  const hasHostQodoDir = isMountableHostQodoDir(opts.hostQodoDir);
  const hasHostGlobalMemoryDir = isMountableHostMemoryDir(opts.hostGlobalMemoryDir);
  const hasHostGlobalDataDir = isMountableHostMemoryDir(opts.hostGlobalDataDir);
  const workspaceMemoryTarget = path.join(opts.workspacePath, ".pi", "memory");
  const workspaceDataTarget = path.join(opts.workspacePath, ".pi", "data");
  const hasHostProjectMemoryDir =
    isMountableHostMemoryDir(opts.hostProjectMemoryDir) &&
    isMountableHostMemoryDir(opts.workspacePath) &&
    path.resolve(opts.hostProjectMemoryDir) !== path.resolve(workspaceMemoryTarget);
  const hasHostProjectDataDir =
    isMountableHostMemoryDir(opts.hostProjectDataDir) &&
    isMountableHostMemoryDir(opts.workspacePath) &&
    path.resolve(opts.hostProjectDataDir) !== path.resolve(workspaceDataTarget);
  const hasValidPidashPort = Number.isInteger(opts.pidashPort) && opts.pidashPort > 0 && opts.pidashPort <= 65535;
  const hasPidashBridge =
    typeof opts.pidashBridgeDir === "string" &&
    opts.pidashBridgeDir.trim().length > 0 &&
    !/[:\x00-\x1f]/.test(opts.pidashBridgeDir);
  const effectivePidashPort = hasValidPidashPort
    ? opts.pidashPort
    : (hasPidashBridge ? DEFAULT_PIDASH_PORT : undefined);
  const hasValidPidiffPort = Number.isInteger(opts.pidiffPort) && opts.pidiffPort > 0 && opts.pidiffPort <= 65535;
  const hasPidiffBridge =
    hasValidPidiffPort &&
    typeof opts.pidiffBridgeDir === "string" &&
    opts.pidiffBridgeDir.trim().length > 0 &&
    !/[:\x00-\x1f]/.test(opts.pidiffBridgeDir);
  const hasWsHub =
    Number.isInteger(opts.wsHubPort) &&
    opts.wsHubPort > 0 &&
    opts.wsHubPort <= 65535 &&
    opts.wsHubEnabled !== false;
  const wsHubHost =
    typeof opts.wsHubHost === "string" && opts.wsHubHost.trim() && !/[\s/\\@\x00-\x1f]/.test(opts.wsHubHost.trim())
      ? opts.wsHubHost.trim()
      : DEFAULT_PI_WS_HOST;

  args.push(
    "-v", `${opts.entrypointPath}:/opt/entrypoint.sh:ro`,
    "-v", `${opts.gitconfigSeedPath}:/opt/gitconfig.seed:ro`,
    ...(hasHostGlobalGitignore ? ["-v", `${opts.hostGlobalGitignorePath}:${CONTAINER_GLOBAL_GITIGNORE_PATH}:ro`] : []),
    ...(hasHostQodoDir ? ["-v", `${opts.hostQodoDir}:${CONTAINER_HOST_QODO_DIR}:ro`] : []),
    ...(hasHostGlobalMemoryDir ? ["-v", `${opts.hostGlobalMemoryDir}:/home/peer/.pi/memory:rw`] : []),
    ...(hasHostGlobalDataDir ? ["-v", `${opts.hostGlobalDataDir}:/home/peer/.pi/data:rw`] : []),
    "-v", `${opts.workspacePath}:${opts.workspacePath}:rw`,
    ...(hasHostProjectMemoryDir ? ["-v", `${opts.hostProjectMemoryDir}:${workspaceMemoryTarget}:rw`] : []),
    ...(hasHostProjectDataDir ? ["-v", `${opts.hostProjectDataDir}:${workspaceDataTarget}:rw`] : []),
    // Retire legacy COMS UDS socket & project registry bind mounts when pi-ws-server is active (#1891).
    ...(!hasWsHub ? [
      "-v", `${projectComsDir}:${projectComsDir}:rw`,
      "-v", `${socketsComsDir}:${socketsComsDir}:rw`,
    ] : []),
    ...(hasPidashBridge ? ["-v", `${opts.pidashBridgeDir}:${CONTAINER_PIDASH_BRIDGE_DIR}:rw`] : []),
    ...(hasPidiffBridge ? ["-v", `${opts.pidiffBridgeDir}:${CONTAINER_PIDIFF_BRIDGE_DIR}:rw`] : []),
    "-w", opts.workspacePath,
  );

  const effectivePidashHost = hasPidashBridge ? "127.0.0.1" : pidashHost;
  const effectivePidiffHost = hasPidiffBridge ? "127.0.0.1" : pidiffHost;
  const envFlags = [
    "-e", "PI_COMS_SUPERVISED_PEER=1",
    "-e", "PI_CODING_AGENT_DIR=/home/peer/.pi/agent",
    "-e", `PI_COMS_DIR=${opts.comsDir}`,
    "-e", `PI_COMS_CONTAINER_NAME=${containerName}`,
    "-e", `PI_PIDASH_HOST=${effectivePidashHost}`,
    "-e", `PI_PIDIFF_HOST=${effectivePidiffHost}`,
    "-e", `PI_PEER_CNAME=${opts.cname}`,
    "-e", `PI_PEER_PROJECT=${opts.project}`,
  ];
  if (hasWsHub) {
    envFlags.push(
      "-e", `PI_WS_HOST=${wsHubHost}`,
      "-e", `PI_WS_PORT=${opts.wsHubPort}`,
      "-e", `PI_WS_URL=ws://${wsHubHost}:${opts.wsHubPort}/ws/peer`,
    );
    if (opts.wsHubTokenEnv === true || (env && typeof env.PI_WS_TOKEN === "string" && env.PI_WS_TOKEN.length > 0)) {
      // Pass by env key name only — never expose the minted bearer token in `podman run` argv.
      envFlags.push("-e", "PI_WS_TOKEN");
    }
  }
  const inheritedBoundaryMode = String(opts.env?.PI_CWD_BOUNDARY_MODE ?? process.env.PI_CWD_BOUNDARY_MODE ?? "").trim().toLowerCase();
  if (inheritedBoundaryMode === "ask" || inheritedBoundaryMode === "deny") {
    envFlags.push("-e", `PI_CWD_BOUNDARY_MODE=${inheritedBoundaryMode}`);
    envFlags.push("-e", `PI_CWD_BOUNDARY_ROOT=${opts.workspacePath}`);
  }
  if (effectivePidashPort) {
    envFlags.push("-e", `PI_PIDASH_PORT=${effectivePidashPort}`);
  }
  if (hasPidashBridge) {
    envFlags.push("-e", `PI_PIDASH_BRIDGE_SOCK=${CONTAINER_PIDASH_BRIDGE_SOCK}`);
  }
  if (hasValidPidiffPort) {
    envFlags.push("-e", `PI_PIDIFF_PORT=${opts.pidiffPort}`);
  }
  if (hasPidiffBridge) {
    envFlags.push("-e", `PI_PIDIFF_BRIDGE_SOCK=${CONTAINER_PIDIFF_BRIDGE_SOCK}`);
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
  // Collect every explicitly assigned `-e NAME=VALUE` key so passthrough env keys
  // can never overwrite container-control settings (Podman evaluates `-e` left-to-right) (#1770).
  const explicitEnvKeys = new Set();
  for (let i = 0; i < envFlags.length; i++) {
    if (envFlags[i] === "-e" && typeof envFlags[i + 1] === "string") {
      const eqIdx = envFlags[i + 1].indexOf("=");
      if (eqIdx > 0) explicitEnvKeys.add(envFlags[i + 1].slice(0, eqIdx));
      i++;
    }
  }
  const seenPassthroughKeys = new Set();
  const effectivePassthroughKeys = [
    ...passthroughKeys,
    ...(hasProvider
      ? resolveProviderPassthroughEnvKeys(opts.provider, opts.hostModelsJsonPath, opts.model)
      : []),
  ];
  for (const key of effectivePassthroughKeys) {
    if (seenPassthroughKeys.has(key) || explicitEnvKeys.has(key)) continue;
    seenPassthroughKeys.add(key);
    if (key === "PI_COMS_PARENT_SESSION_ID" && hasExplicitParentSessionId) continue;
    if (env && typeof env[key] === "string" && env[key].length > 0) {
      envFlags.push("-e", key);
    }
  }

  args.push(...envFlags, opts.imageTag, "/opt/entrypoint.sh");
  return args;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmpPath, filePath);
}

export function readBuildLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isBuildLockActive(lockPath, pidAliveFn = isPidAlive) {
  if (!fs.existsSync(lockPath)) return { active: false, owner: null };
  const owner = readBuildLock(lockPath);
  if (owner && Number.isInteger(owner.pid) && pidAliveFn(owner.pid)) {
    return { active: true, owner };
  }
  // Stale or corrupt lockfile — safe to remove
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  return { active: false, owner: null };
}

export function acquireBuildLock(lockPath, payload, pidAliveFn = isPidAlive) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        owner: payload,
        release: () => {
          try {
            const current = readBuildLock(lockPath);
            if (!current || current.pid === payload.pid) {
              fs.unlinkSync(lockPath);
            }
          } catch { /* ignore */ }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const check = isBuildLockActive(lockPath, pidAliveFn);
      if (check.active) {
        return { acquired: false, owner: check.owner, release: () => {} };
      }
    }
  }
  return { acquired: false, owner: readBuildLock(lockPath), release: () => {} };
}

export function isPodmanAvailable(execFn = execFileSync) {
  try {
    execFn("podman", ["--version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function isPodmanAvailableAsync(execFn = execFileAsync) {
  try {
    await execFn("podman", ["--version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function podmanImageExists(imageTag, execFn = execFileSync) {
  try {
    execFn("podman", ["image", "exists", imageTag], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function podmanImageExistsAsync(imageTag, execFn = execFileAsync) {
  try {
    await execFn("podman", ["image", "exists", imageTag], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function parsePeerImageLines(out) {
  const seen = new Set();
  const tags = [];
  for (const line of String(out ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith(`${IMAGE_REPO}:`)) continue;
    const tagPart = trimmed.slice(IMAGE_REPO.length + 1);
    if (!tagPart || tagPart === "<none>") continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      tags.push(trimmed);
    }
  }
  return tags;
}

export function listCachedPeerImageTags(opts = {}) {
  const execFn = opts.execFileSync ?? execFileSync;
  try {
    const out = String(execFn(
      "podman",
      ["images", "--format", "{{.Repository}}:{{.Tag}}", IMAGE_REPO],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ));
    return parsePeerImageLines(out);
  } catch {
    return [];
  }
}

export async function listCachedPeerImageTagsAsync(opts = {}) {
  const execFn = opts.execFile ?? execFileAsync;
  try {
    const out = await execFn(
      "podman",
      ["images", "--format", "{{.Repository}}:{{.Tag}}", IMAGE_REPO],
      { encoding: "utf8", timeout: 5000 },
    );
    return parsePeerImageLines(typeof out === "string" ? out : out?.stdout);
  } catch {
    return [];
  }
}

export function pruneStalePeerImages(keepTag, opts = {}) {
  const execFn = opts.execFileSync ?? execFileSync;
  const log = opts.logger ?? createPodmanLogger(opts.logPath);
  const tags = listCachedPeerImageTags({ execFileSync: execFn });
  const pruned = [];
  for (const tag of tags) {
    if (tag === keepTag) continue;
    try {
      execFn("podman", ["rmi", tag], { stdio: "ignore", timeout: 15_000 });
      pruned.push(tag);
      log.info("podman_peer_image_pruned", { tag, kept: keepTag });
    } catch (err) {
      log.warn("podman_peer_image_prune_failed", { tag, error: err?.message ?? String(err) });
    }
  }
  return pruned;
}

export function readBuildStatus(opts = {}) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;

  const lock = isBuildLockActive(lockPath, pidAliveFn);
  let persisted = null;
  try {
    persisted = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  } catch {
    persisted = null;
  }

  if (lock.active) {
    return {
      state: "building",
      targetTag: lock.owner?.targetTag ?? persisted?.targetTag ?? null,
      pid: lock.owner?.pid ?? null,
      startedAt: lock.owner?.startedAt ?? persisted?.startedAt ?? null,
      logPath: lock.owner?.logPath ?? logPath,
    };
  }

  if (persisted && (persisted.state === "ready" || persisted.state === "error")) {
    return {
      state: persisted.state,
      targetTag: persisted.targetTag ?? null,
      finishedAt: persisted.finishedAt ?? null,
      error: persisted.error ?? null,
      logPath: persisted.logPath ?? logPath,
    };
  }

  return { state: "idle", targetTag: null, logPath };
}

function spawnBuildWorker(opts, target, lockPath, statusPath, logPath, log) {
  const spawnFn = opts.spawn ?? spawn;
  const scriptPath = opts.builderScriptPath ?? fileURLToPath(import.meta.url);
  const attemptId = randomBytes(8).toString("hex");
  const startedAt = new Date().toISOString();

  // Write initial `building` status BEFORE spawning the worker so a fast worker finishing
  // immediately with `ready`/`error` can never be overwritten by the parent.
  writeJsonAtomic(statusPath, {
    state: "building",
    attemptId,
    targetTag: target.tag,
    startedAt,
    logPath,
  });

  const workerArgs = [
    scriptPath,
    "build",
    "--base-image", target.baseImage,
    "--pi-version", target.piVersion,
    "--target-tag", target.tag,
    "--lock-path", lockPath,
    "--status-path", statusPath,
    "--log-path", logPath,
    "--package-root", opts.packageRoot ?? resolvePackageRoot(),
    "--attempt-id", attemptId,
  ];

  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const child = spawnFn(process.execPath, workerArgs, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref?.();
    log.info("podman_background_build_started", { pid: child.pid ?? null, targetTag: target.tag, attemptId, logPath });
    return { status: "building", targetTag: target.tag, logPath, pid: child.pid ?? null };
  } catch (err) {
    const error = err?.message ?? String(err);
    log.error("podman_background_build_spawn_failed", { targetTag: target.tag, error });
    try {
      writeJsonAtomic(statusPath, {
        state: "error",
        attemptId,
        targetTag: target.tag,
        finishedAt: new Date().toISOString(),
        error,
        logPath,
      });
    } catch { /* ignore */ }
    return { status: "error", targetTag: target.tag, logPath, error };
  }
}

export function startBackgroundPeerImageBuild(opts = {}) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFileSync ?? execFileSync;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;
  const log = opts.logger ?? createPodmanLogger(logPath);

  if (!isPodmanAvailable(execFn)) {
    const error = 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings';
    log.warn("podman_unavailable", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  let target;
  try {
    target = resolveTargetPeerImage(opts);
  } catch (err) {
    const error = err?.message ?? String(err);
    log.error("podman_target_resolve_failed", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  if (podmanImageExists(target.tag, execFn)) {
    writeJsonAtomic(statusPath, {
      state: "ready",
      targetTag: target.tag,
      finishedAt: new Date().toISOString(),
      logPath,
    });
    return { status: "ready", targetTag: target.tag, logPath };
  }

  const lock = isBuildLockActive(lockPath, pidAliveFn);
  if (lock.active) {
    log.debug("podman_build_already_running", { pid: lock.owner?.pid, targetTag: lock.owner?.targetTag });
    return {
      status: "building",
      targetTag: lock.owner?.targetTag ?? target.tag,
      logPath: lock.owner?.logPath ?? logPath,
      pid: lock.owner?.pid ?? null,
    };
  }

  return spawnBuildWorker(opts, target, lockPath, statusPath, logPath, log);
}

export async function startBackgroundPeerImageBuildAsync(opts = {}) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFile ?? execFileAsync;
  const pidAliveFn = opts.pidAliveFn ?? isPidAlive;
  const log = opts.logger ?? createPodmanLogger(logPath);

  if (!(await isPodmanAvailableAsync(execFn))) {
    const error = 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings';
    log.warn("podman_unavailable", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  let target;
  try {
    target = await resolveTargetPeerImageAsync(opts);
  } catch (err) {
    const error = err?.message ?? String(err);
    log.error("podman_target_resolve_failed", { error });
    return { status: "error", targetTag: null, logPath, error };
  }

  if (await podmanImageExistsAsync(target.tag, execFn)) {
    writeJsonAtomic(statusPath, {
      state: "ready",
      targetTag: target.tag,
      finishedAt: new Date().toISOString(),
      logPath,
    });
    return { status: "ready", targetTag: target.tag, logPath };
  }

  const lock = isBuildLockActive(lockPath, pidAliveFn);
  if (lock.active) {
    log.debug("podman_build_already_running", { pid: lock.owner?.pid, targetTag: lock.owner?.targetTag });
    return {
      status: "building",
      targetTag: lock.owner?.targetTag ?? target.tag,
      logPath: lock.owner?.logPath ?? logPath,
      pid: lock.owner?.pid ?? null,
    };
  }

  return spawnBuildWorker(opts, target, lockPath, statusPath, logPath, log);
}

export function resolveImageForSpawn(opts = {}) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFileSync ?? execFileSync;
  const log = opts.logger ?? createPodmanLogger(logPath);

  if (!isPodmanAvailable(execFn)) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings',
    };
  }

  let target;
  try {
    target = resolveTargetPeerImage(opts);
  } catch (err) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: err?.message ?? String(err),
    };
  }

  if (podmanImageExists(target.tag, execFn)) {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const bg = startBackgroundPeerImageBuild(opts);
  if (bg.status === "ready") {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const cachedTags = listCachedPeerImageTags({ execFileSync: execFn });
  if (cachedTags.length > 0) {
    log.info("podman_spawn_using_cached_fallback", {
      fallbackTag: cachedTags[0],
      targetTag: target.tag,
      logPath,
    });
    return {
      action: "run",
      imageTag: cachedTags[0],
      targetTag: target.tag,
      usingFallback: true,
      logPath,
    };
  }

  if (bg.status === "error") {
    return {
      action: "error",
      imageTag: null,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
      error: bg.error || "Failed to start background Podman peer image build",
    };
  }

  return {
    action: "building",
    imageTag: null,
    targetTag: target.tag,
    usingFallback: false,
    logPath,
    pid: bg.pid ?? null,
  };
}

/** Non-blocking async variant for interactive session tool calls (`coms_peer_spawn`). */
export async function resolveImageForSpawnAsync(opts = {}) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFile ?? execFileAsync;
  const log = opts.logger ?? createPodmanLogger(logPath);

  if (!(await isPodmanAvailableAsync(execFn))) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: 'podman not found on PATH — install rootless Podman or set coms_peer_sandbox="off" via /pi-config-settings',
    };
  }

  let target;
  try {
    target = await resolveTargetPeerImageAsync(opts);
  } catch (err) {
    return {
      action: "error",
      imageTag: null,
      targetTag: null,
      usingFallback: false,
      logPath,
      error: err?.message ?? String(err),
    };
  }

  if (await podmanImageExistsAsync(target.tag, execFn)) {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const bg = await startBackgroundPeerImageBuildAsync(opts);
  if (bg.status === "ready") {
    return {
      action: "run",
      imageTag: target.tag,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
    };
  }

  const cachedTags = await listCachedPeerImageTagsAsync({ execFile: execFn });
  if (cachedTags.length > 0) {
    log.info("podman_spawn_using_cached_fallback", {
      fallbackTag: cachedTags[0],
      targetTag: target.tag,
      logPath,
    });
    return {
      action: "run",
      imageTag: cachedTags[0],
      targetTag: target.tag,
      usingFallback: true,
      logPath,
    };
  }

  if (bg.status === "error") {
    return {
      action: "error",
      imageTag: null,
      targetTag: target.tag,
      usingFallback: false,
      logPath,
      error: bg.error || "Failed to start background Podman peer image build",
    };
  }

  return {
    action: "building",
    imageTag: null,
    targetTag: target.tag,
    usingFallback: false,
    logPath,
    pid: bg.pid ?? null,
  };
}

export function runPeerImageBuildWorker(opts) {
  const defaults = resolveDefaultBuildPaths(opts.homeDir);
  const lockPath = opts.lockPath ?? defaults.lockPath;
  const statusPath = opts.statusPath ?? defaults.statusPath;
  const logPath = opts.logPath ?? defaults.logPath;
  const execFn = opts.execFileSync ?? execFileSync;
  const spawnSyncFn = opts.spawnSync ?? spawnSync;
  const log = opts.logger ?? createPodmanLogger(logPath);
  const attemptId = opts.attemptId || randomBytes(8).toString("hex");

  const target = resolveTargetPeerImage(opts);
  const targetTag = opts.targetTag || target.tag;

  const lock = acquireBuildLock(lockPath, {
    pid: process.pid,
    attemptId,
    targetTag,
    startedAt: new Date().toISOString(),
    logPath,
  }, opts.pidAliveFn);

  if (!lock.acquired) {
    log.info("podman_worker_lock_contended", { targetTag, ownerPid: lock.owner?.pid ?? null });
    return { ok: true, skipped: true, targetTag, logPath };
  }

  const startedAt = new Date().toISOString();
  writeJsonAtomic(statusPath, {
    state: "building",
    attemptId,
    targetTag,
    pid: process.pid,
    startedAt,
    logPath,
  });

  let tmpCtxDir = null;
  let logFd = null;
  try {
    if (podmanImageExists(targetTag, execFn)) {
      writeJsonAtomic(statusPath, { state: "ready", attemptId, targetTag, finishedAt: new Date().toISOString(), logPath });
      return { ok: true, skipped: false, targetTag, logPath };
    }

    tmpCtxDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-peer-build-"));
    fs.copyFileSync(target.containerfilePath, path.join(tmpCtxDir, "Containerfile.peer"));
    fs.copyFileSync(target.installPyPath, path.join(tmpCtxDir, "install.py"));
    if (fs.existsSync(target.installSourcesPath)) {
      fs.copyFileSync(target.installSourcesPath, path.join(tmpCtxDir, "install_sources.py"));
    }

    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    logFd = fs.openSync(logPath, "a", 0o600);
    const buildArgs = [
      "build",
      "--format", "docker",
      "-f", path.join(tmpCtxDir, "Containerfile.peer"),
      "--build-arg", `BASE_IMAGE=${target.baseImage}`,
      "--build-arg", `PI_VERSION=${target.piVersion}`,
      "-t", targetTag,
      tmpCtxDir,
    ];
    log.info("podman_build_executing", { targetTag, baseImage: target.baseImage, piVersion: target.piVersion });
    const res = spawnSyncFn("podman", buildArgs, {
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env },
    });

    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      throw new Error(`podman build exited with code ${res.status ?? "unknown"} (see ${logPath})`);
    }

    pruneStalePeerImages(targetTag, { execFileSync: execFn, logger: log, logPath });
    writeJsonAtomic(statusPath, {
      state: "ready",
      attemptId,
      targetTag,
      finishedAt: new Date().toISOString(),
      logPath,
    });
    log.info("podman_build_ready", { targetTag });
    return { ok: true, skipped: false, targetTag, logPath };
  } catch (err) {
    const error = err?.message ?? String(err);
    log.error("podman_build_failed", { targetTag, error });
    try {
      writeJsonAtomic(statusPath, {
        state: "error",
        attemptId,
        targetTag,
        finishedAt: new Date().toISOString(),
        error,
        logPath,
      });
    } catch { /* ignore */ }
    return { ok: false, skipped: false, targetTag, logPath, error };
  } finally {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }
    if (tmpCtxDir) {
      try { fs.rmSync(tmpCtxDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    lock.release();
  }
}

// ── Host `pi-ws-server` discovery, per-peer token mint/revoke, and graceful shutdown (#1891) ──

function piWsHttpJson(probeHost, port, method, pathname, body, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const req = http.request(
      {
        hostname: probeHost,
        port,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 32 * 1024) raw += chunk;
        });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { /* ignore */ }
          finish({ status: res.statusCode ?? 0, body: json });
        });
      },
    );
    req.on("socket", (sock) => sock.unref?.());
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function readPiWsLockfile(lockfilePath) {
  try {
    const st = fs.lstatSync(lockfilePath);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const port = Number(raw.port);
    const pid = Number(raw.pid);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      port,
      bind: typeof raw.bind === "string" && raw.bind ? raw.bind : DEFAULT_BIND_ADDRESS,
    };
  } catch {
    return null;
  }
}

/**
 * Probe host `pi-ws-server` (`/api/health`) via `PI_WS_LOCKFILE` / `~/.pi/pi-ws-server.lock`
 * (or `PI_WS_PORT` / `PI_WS_BIND`). Returns `{ port, bind, probeHost }` when healthy, else `null`.
 */
export async function resolveHostPiWsTarget(opts = {}) {
  const env = opts.env ?? process.env;
  if (env.PI_WS_DISABLE === "1" || env.PI_WS_DISABLE === "true") return null;
  const homeDir = opts.homeDir ?? os.homedir();
  const lockfilePath = (opts.lockfilePath ?? env.PI_WS_LOCKFILE ?? "").trim()
    || path.join(homeDir, ".pi", "pi-ws-server.lock");
  const timeoutMs = opts.timeoutMs ?? 1000;

  const candidates = [];
  const lock = readPiWsLockfile(lockfilePath);
  if (lock) {
    candidates.push({ port: lock.port, bind: lock.bind });
  }
  const envPort = parseValidPort(env.PI_WS_PORT);
  if (envPort !== null && !candidates.some((c) => c.port === envPort)) {
    candidates.push({ port: envPort, bind: env.PI_WS_BIND || DEFAULT_BIND_ADDRESS });
  }

  for (const cand of candidates) {
    const probeHost = resolveLocalProbeHost(cand.bind);
    const res = await piWsHttpJson(probeHost, cand.port, "GET", "/api/health", undefined, timeoutMs);
    if (res && res.status === 200 && res.body?.service === "pi-ws-server" && res.body?.status === "ok") {
      return {
        port: Number.isInteger(res.body.port) ? res.body.port : cand.port,
        bind: typeof res.body.bind === "string" && res.body.bind ? res.body.bind : cand.bind,
        probeHost,
      };
    }
  }
  return null;
}

/** Mint a scoped `role: "peer"` bearer token on host `pi-ws-server` over loopback `/api/tokens`. */
export async function mintHostPiWsPeerToken(target, meta = {}) {
  if (!target?.probeHost || !target?.port) return null;
  const res = await piWsHttpJson(
    target.probeHost,
    target.port,
    "POST",
    "/api/tokens",
    {
      role: "peer",
      ...(meta.label ? { label: meta.label } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.machine ? { machine: meta.machine } : {}),
    },
    1500,
  );
  if (res && res.status === 201 && typeof res.body?.token === "string" && typeof res.body?.tokenId === "string") {
    return { token: res.body.token, tokenId: res.body.tokenId };
  }
  return null;
}

/** Revoke a previously minted `pi-ws-server` peer bearer token on container exit/stop. */
export async function revokeHostPiWsPeerToken(target, tokenId) {
  if (!target?.probeHost || !target?.port || !tokenId) return false;
  const res = await piWsHttpJson(
    target.probeHost,
    target.port,
    "DELETE",
    `/api/tokens/${encodeURIComponent(tokenId)}`,
    undefined,
    1000,
  );
  return Boolean(res && res.status === 200);
}

/** Request graceful in-process peer shutdown through `pi-ws-server` (`POST /api/coms/shutdown`). */
export async function requestHostPiWsPeerShutdown(target, opts = {}) {
  if (!target?.probeHost || !target?.port) {
    return { ok: false, reason: "no-ws-hub" };
  }
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 1000;
  const res = await piWsHttpJson(
    target.probeHost,
    target.port,
    "POST",
    "/api/coms/shutdown",
    {
      ...(opts.instanceId ? { instanceId: opts.instanceId } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.senderSession ? { senderSession: opts.senderSession } : {}),
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.shutdownToken ? { shutdownToken: opts.shutdownToken } : {}),
      timeoutMs,
    },
    timeoutMs + 500,
  );
  if (res && res.status === 200 && res.body?.ok) {
    return {
      ok: true,
      busy: res.body.busy === true,
      alreadyShuttingDown: res.body.alreadyShuttingDown === true,
    };
  }
  return {
    ok: false,
    reason: res?.body?.code || (res ? `http-${res.status}` : "unreachable"),
    error: res?.body?.error,
  };
}

// ── CLI entry point (`node scripts/podman-peer-image.mjs build ...`) ──
function safeRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * Determine whether `argv1` points to this module, resolving symlinks on both sides
 * so dotfiles installs (e.g. `~/.pi -> ~/dotfiles/.pi`) never silently skip CLI mode.
 */
export function isCliEntrypoint(argv1, moduleUrl = import.meta.url) {
  if (!argv1) return false;
  return safeRealPath(argv1) === safeRealPath(fileURLToPath(moduleUrl));
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--") && i + 1 < argv.length) {
      out[arg.slice(2)] = argv[++i];
    }
  }
  return out;
}

if (isCliEntrypoint(process.argv[1], import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "build") {
    const flags = parseCliArgs(rest);
    const result = runPeerImageBuildWorker({
      baseImage: flags["base-image"] || DEFAULT_BASE_IMAGE,
      piVersion: flags["pi-version"] || undefined,
      targetTag: flags["target-tag"] || undefined,
      lockPath: flags["lock-path"] || undefined,
      statusPath: flags["status-path"] || undefined,
      logPath: flags["log-path"] || undefined,
      packageRoot: flags["package-root"] || undefined,
      attemptId: flags["attempt-id"] || undefined,
    });
    process.exit(result.ok ? 0 : 1);
  }
}
