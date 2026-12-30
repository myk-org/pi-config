import type { execFileSync } from "node:child_process";

export declare const DEFAULT_PODMAN_CPUS: number;
export declare const MIN_PODMAN_CPUS: number;
export declare const MAX_PODMAN_CPUS: number;
export declare const DEFAULT_PODMAN_MEMORY: string;
export declare const DEFAULT_PIDS_LIMIT: number;
export declare const MIN_PODMAN_PIDS_LIMIT: number;
export declare const MAX_PODMAN_PIDS_LIMIT: number;
export declare const DEFAULT_PIDASH_PORT: number;
export declare const DEFAULT_PIDASH_HOST: string;
export declare const DEFAULT_PI_WS_PORT: number;
export declare const DEFAULT_PI_WS_HOST: string;
export declare const CONTAINER_PI_CONFIG_DIR: string;
export declare const CONTAINER_ENTRYPOINT_PATH: string;
export declare const CONTAINER_AGENT_DIR: string;
export declare const CONTAINER_GLOBAL_GITIGNORE_PATH: string;
export declare const CONTAINER_HOST_QODO_DIR: string;
export declare const HOST_PACKAGES_CONTAINER_ROOT: string;
export declare const BUNDLED_CONTAINER_PACKAGES: Set<string>;
export declare const HOST_QODO_ALLOWLIST_FILES: readonly [
  "auth.key",
  "config.json",
  "device.id",
  "catalog.json",
  "public-skills.json",
  "cli-managed-skills.json",
  "update-base-url",
];
export declare const EXCLUDED_DYNAMIC_FILE_RE: RegExp;
export declare const HOST_AGENT_FILES: readonly string[];
export declare const HOST_AGENT_DIRS: readonly string[];
export declare const LOGIN_FILES: readonly string[];
export declare const CONTAINER_LOGIN_ROOT: string;
export declare const HOST_PI_FILES: readonly string[];
export declare const HOST_HOME_ITEMS: readonly string[];
export declare const CONTAINER_HOME: string;

/** A file or folder of the host that a peer uses directly. */
export interface HostMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}
export declare function expandHostMounts(mounts: readonly HostMount[], opts?: { homeDir?: string }): HostMount[];
export declare function listHostEnvFiles(opts: {
  homeDir: string;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
}): string[];
export declare function listHostHomeMounts(opts?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  cwd?: string;
  platform?: string;
}): HostMount[];
export interface HostGitConfigEntry {
  key: string;
  value: string | null;
}
export declare function readHostGitConfig(opts?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  cwd?: string;
  execFn?: typeof execFileSync;
}): HostGitConfigEntry[];
export declare const VALID_PEER_CONTAINER_RE: RegExp;
export declare const SAFE_GIT_INSPECT_FLAGS: string[];

export interface PodmanSpecLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface NormalizedPodmanResources {
  cpus: number;
  memory: string;
  pidsLimit: number;
  fallbacks: string[];
}

export interface HostGitIdentity {
  name: string;
  email: string;
}

export interface StagedQodoAuthFile {
  name: (typeof HOST_QODO_ALLOWLIST_FILES)[number];
  sourcePath: string;
  mode: number;
}

export interface PodmanRunArgsOptions {
  containerName?: string;
  imageTag: string;
  cpus?: unknown;
  memory?: unknown;
  pidsLimit?: unknown;
  uid?: number;
  gid?: number;
  selinuxEnforcing?: boolean;
  deferUsernsAndSelinux?: boolean;
  extraPodmanFlags?: readonly string[];
  piConfigDir?: string | null;
  agentDir: string;
  hostMounts?: readonly HostMount[];
  entrypointPath?: string | null;
  gitconfigSeedPath?: string | null;
  hostGlobalGitignorePath?: string | null;
  hostQodoDir?: string | null;
  /** The environment of `podman run` has the login in PI_PEER_CODEX_LOGIN. */
  codexLogin?: boolean;
  hostQodoLauncher?: { kind: "mjs" | "bin"; relPath: string } | null;
  hostGlobalMemoryDir?: string | null;
  hostGlobalDataDir?: string | null;
  hostProjectMemoryDir?: string | null;
  hostProjectDataDir?: string | null;
  workspacePath: string;
  containerWorkspacePath?: string;
  comsDir?: string;
  cname?: string;
  project?: string;
  purpose?: string | null;
  session?: string | null;
  /** Session of a reloaded peer: opened, or created with this ID when Pi never saved it. */
  sessionId?: string;
  continueSession?: boolean;
  provider?: string | null;
  model?: string | null;
  parentSessionId?: string | null;
  pidashHost?: string;
  pidashPort?: number;
  wsHubHost?: string;
  wsHubPort?: number;
  wsHubEnabled?: boolean;
  wsHubTokenEnv?: boolean;
  wsHubSecure?: boolean;
  /** The hub runs on another machine than the peer. */
  wsHubRemote?: boolean;
  envFile?: string | null;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export declare function isMountableHostMemoryDir(dirPath: unknown): dirPath is string;
export declare function isValidPeerContainerName(value: unknown): value is string;
export declare function sanitizeContainerToken(value: unknown, maxLen?: number): string;
export declare function buildPeerContainerName(project: unknown, cname: unknown): string;
export declare function isValidPeerModelToken(value: unknown): value is string;
export declare function validatePodmanMemory(raw: unknown): { ok: true; value: string } | { ok: false; error: string };
export declare function normalizePodmanResources(raw?: { cpus?: unknown; memory?: unknown; pidsLimit?: unknown }): NormalizedPodmanResources;
export declare function parseSupervisorPodmanFlags(argv?: readonly string[]): NormalizedPodmanResources;
export declare function collectPodmanPassthroughEnvEntries(opts?: {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  hostMounts?: readonly HostMount[];
  explicitEnvKeys?: ReadonlySet<string>;
  excludeKeys?: ReadonlySet<string>;
  rejectControlChars?: boolean;
  onSkippedValue?: (key: string) => void;
}): Array<readonly [string, string]>;
export declare function resolveHostGitIdentity(cwd: string, execFn?: typeof execFileSync): HostGitIdentity;
export declare function resetHostGlobalGitignoreCache(): void;
export declare function setHostGlobalGitignoreOverride(filePath: string | null | undefined): void;
export declare function resolveHostGlobalGitignore(opts?: {
  gitBin?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
  execFileSync?: typeof execFileSync;
  logger?: PodmanSpecLogger;
}): string | null;
export declare function resolveHostGlobalGitignoreAsync(opts?: {
  gitBin?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
  execFile?: (...args: any[]) => Promise<any>;
  logger?: PodmanSpecLogger;
}): Promise<string | null>;
export declare function isMountableHostGlobalGitignore(filePath: unknown): filePath is string;
export declare function readCodexPeerLogin(opts?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): { login?: string; problem?: string };
export declare function isMountableHostQodoDir(dirPath: unknown): dirPath is string;
export declare function resolveHostQodoLauncher(hostQodoDir: unknown): { kind: "mjs" | "bin"; relPath: string } | null;
export declare function resolveHostQodoDir(homeDir?: string, opts?: { logger?: PodmanSpecLogger }): string | null;
export declare function collectHostQodoAuthFiles(
  homeDir?: string,
  opts?: { logger?: PodmanSpecLogger; qodoDir?: string },
): StagedQodoAuthFile[];
export declare function stageHostGlobalGitignoreForPodman(
  sandboxDir: string,
  hostGlobalGitignorePath: string | null | undefined,
  opts?: { logger?: PodmanSpecLogger },
): string | null;
export declare function formatGitconfigSeed(
  identity: Partial<HostGitIdentity> | null | undefined,
  opts?: { hostGlobalGitignorePath?: string | null; hostConfig?: readonly HostGitConfigEntry[] },
): string;
export declare function writeGitconfigSeed(
  sandboxDir: string,
  sourceCwd: string,
  opts?: {
    identity?: HostGitIdentity;
    homeDir?: string;
    hostGlobalGitignorePath?: string | null;
    execFileSync?: typeof execFileSync;
  },
): string;
export declare function buildContainerSettingsJson(
  hostSettings: Record<string, unknown>,
  opts?: {
    defaultPackages?: Array<string | Record<string, unknown>>;
    extraPackages?: Array<string | Record<string, unknown>>;
    extensions?: string[];
    skills?: string[];
    prompts?: string[];
  },
): Record<string, unknown>;
export declare function buildPodmanRunArgs(opts: PodmanRunArgsOptions): string[];
