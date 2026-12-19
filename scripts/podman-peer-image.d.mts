export declare const DEFAULT_BASE_IMAGE: string;
export declare const IMAGE_REPO: string;
export declare const MIN_PI_VERSION: string;
export declare const DEFAULT_PODMAN_CPUS: number;
export declare const MIN_PODMAN_CPUS: number;
export declare const MAX_PODMAN_CPUS: number;
export declare const DEFAULT_PODMAN_MEMORY: string;
export declare const DEFAULT_PIDS_LIMIT: number;
export declare const MIN_PODMAN_PIDS_LIMIT: number;
export declare const MAX_PODMAN_PIDS_LIMIT: number;
export declare const DEFAULT_PIDASH_PORT: number;
export declare const DEFAULT_PIDASH_HOST: string;
export declare const DEFAULT_PIDIFF_HOST: string;
export declare const CONTAINER_PIDASH_BRIDGE_DIR: string;
export declare const CONTAINER_PIDASH_BRIDGE_SOCK: string;
export declare const CONTAINER_PIDIFF_BRIDGE_DIR: string;
export declare const CONTAINER_PIDIFF_BRIDGE_SOCK: string;
export declare const CONTAINER_GLOBAL_GITIGNORE_PATH: string;
export declare const CONTAINER_HOST_QODO_DIR: string;
export declare const MAX_SANDBOX_BACKUPS: number;
export declare const PROJECT_PI_RESOURCE_DIRS: readonly string[];
export declare const GLOBAL_PI_EXCLUDED_DIRS: Set<string>;
export declare const PROJECT_PI_EXCLUDED_DIRS: Set<string>;
export declare const GLOBAL_PI_STATIC_FILE_MOUNTS: ReadonlyArray<{
  relSource: string;
  stageName: string;
  containerPath: string;
  base: "pi" | "agent";
  agentPlaceholder?: string;
}>;
export declare const GLOBAL_PI_STATIC_DIR_MOUNTS: ReadonlyArray<{
  relSource: string;
  stageName: string;
  containerPath: string;
  base: "pi" | "agent";
  agentPlaceholderDir?: string;
}>;
export declare function isExcludedGlobalPiFileName(name: unknown): boolean;
export declare function isExcludedProjectPiFileName(name: unknown): boolean;
export declare function isExcludedProjectPiDirName(name: unknown): boolean;
export declare function isMountableHostMemoryDir(dirPath: unknown): dirPath is string;
export declare function resolveHostGlobalMemoryDir(
  homeDir?: string,
  opts?: {
    hostPiDir?: string;
    createIfMissing?: boolean;
    logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  },
): string | null;
export declare function resolveHostGlobalDataDir(
  homeDir?: string,
  opts?: {
    hostPiDir?: string;
    createIfMissing?: boolean;
    logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  },
): string | null;
export declare function resolveHostProjectMemoryDir(
  sourceCwd: string,
  opts?: {
    workspaceDir?: string;
    homeDir?: string;
    createIfMissing?: boolean;
    execFileSync?: (...args: any[]) => any;
    logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  },
): string | null;
export declare function resolveHostProjectDataDir(
  sourceCwd: string,
  opts?: {
    workspaceDir?: string;
    homeDir?: string;
    createIfMissing?: boolean;
    execFileSync?: (...args: any[]) => any;
    logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  },
): string | null;
export declare function prepareWorkspaceProjectMemoryMountpoint(
  workspaceDir: string,
  opts?: { execFileSync?: (...args: any[]) => any; logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } },
): boolean;
export declare function prepareWorkspaceProjectDataMountpoint(
  workspaceDir: string,
  opts?: { execFileSync?: (...args: any[]) => any; logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } },
): boolean;
export declare function isAllowedGlobalPiContainerMountPath(containerPath: unknown): boolean;
export declare const BUNDLED_CONTAINER_PACKAGES: Set<string>;
export declare const MAX_COPY_DEPTH: number;
export declare const VALID_PEER_CONTAINER_RE: RegExp;
export declare function isValidPeerModelToken(value: unknown): value is string;
export declare const DEFAULT_PASSTHROUGH_ENV_KEYS: string[];
export declare const PROVIDER_ENV_PASSTHROUGH_MAP: Record<string, string[]>;
export declare function resolveProviderPassthroughEnvKeys(
  provider: string | null | undefined,
  hostModelsJsonPath?: string | null,
  modelId?: string | null,
): string[];

export interface BuildPaths {
  lockPath: string;
  statusPath: string;
  logPath: string;
}

export interface TargetPeerImage {
  baseImage: string;
  piVersion: string;
  hash: string;
  tag: string;
  containerfilePath: string;
  installPyPath: string;
  installSourcesPath: string;
}

export interface PodmanRunArgsOptions {
  containerName?: string;
  imageTag: string;
  uid?: number;
  gid?: number;
  selinuxEnforcing?: boolean;
  cpus?: number;
  memory?: string;
  pidsLimit?: number;
  piConfigDir: string;
  agentDir: string;
  hostAuthJsonPath?: string | null;
  hostModelsJsonPath?: string | null;
  hostSkillsDir?: string | null;
  hostAgentsSkillsDir?: string | null;
  hostAgentsDir?: string | null;
  hostPromptsDir?: string | null;
  hostPackageMounts?: Array<{ hostPath: string; containerPath: string }>;
  hostGlobalPiMounts?: Array<{ hostPath: string; containerPath: string }>;
  hostGlobalMemoryDir?: string | null;
  hostGlobalDataDir?: string | null;
  hostProjectMemoryDir?: string | null;
  hostProjectDataDir?: string | null;
  entrypointPath: string;
  gitconfigSeedPath: string;
  hostGlobalGitignorePath?: string | null;
  hostQodoDir?: string | null;
  hostQodoLauncher?: HostQodoLauncher | null;
  workspacePath: string;
  comsDir: string;
  cname: string;
  project: string;
  purpose?: string;
  session?: string;
  provider?: string;
  model?: string;
  parentSessionId?: string;
  pidashHost?: string;
  pidiffHost?: string;
  pidashPort?: number;
  pidashBridgeDir?: string;
  pidiffPort?: number;
  pidiffBridgeDir?: string;
  wsHubPort?: number;
  wsHubHost?: string;
  wsHubEnabled?: boolean;
  wsHubTokenEnv?: boolean;
  passthroughEnvKeys?: string[];
  env?: Record<string, string | undefined>;
}

export interface BuildStatusSnapshot {
  state: "idle" | "building" | "ready" | "error";
  targetTag: string | null;
  pid?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  logPath: string;
}

export interface BackgroundBuildResult {
  status: "ready" | "building" | "error";
  targetTag: string | null;
  logPath: string;
  pid?: number | null;
  error?: string;
}

export interface ResolveImageForSpawnResult {
  action: "run" | "building" | "error";
  imageTag: string | null;
  targetTag: string | null;
  usingFallback: boolean;
  logPath: string;
  pid?: number | null;
  error?: string;
}

export declare function clearCachedHostPiVersion(): void;
export declare function createPodmanLogger(logPath?: string): {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  isDebugEnabled: () => boolean;
};

export declare function resolveDefaultBuildPaths(homeDir?: string): BuildPaths;
export declare function resolveSandboxBaseDir(homeDir?: string, env?: Record<string, string | undefined>): string;
export declare function resolvePackageRoot(moduleUrl?: string): string;
export declare function isValidPeerContainerName(value: unknown): value is string;
export declare function validateBaseImage(baseImage: unknown): { ok: true; value: string } | { ok: false; error: string };
export declare function validatePodmanMemory(raw: unknown): { ok: true; value: string } | { ok: false; error: string };
export declare function normalizePodmanResources(raw?: {
  cpus?: number | string | null;
  memory?: string | null;
  pidsLimit?: number | string | null;
}): { cpus: number; memory: string; pidsLimit: number; fallbacks: string[] };
export declare function parseSupervisorPodmanFlags(argv?: readonly string[]): {
  cpus: number;
  memory: string;
  pidsLimit: number;
  fallbacks: string[];
};
export declare function parseSemver(raw: unknown): { version: string; major: number; minor: number; patch: number } | null;
export declare function compareSemver(a: string, b: string): number | null;
export declare function detectHostPiVersion(opts?: { piVersion?: string; minVersion?: string; execFileSync?: (...args: any[]) => any }): string;
export declare function detectHostPiVersionAsync(opts?: { piVersion?: string; minVersion?: string; execFile?: (...args: any[]) => Promise<any> }): Promise<string>;
export declare function computePeerImageHash(inputs: {
  containerfileContent?: string;
  installPyContent?: string;
  installSourcesContent?: string;
  baseImage: string;
  piVersion: string;
}): string;
export declare function buildPeerImageTag(hash: string): string;
export declare function resolveTargetPeerImage(opts?: Record<string, any>): TargetPeerImage;
export declare function resolveTargetPeerImageAsync(opts?: Record<string, any>): Promise<TargetPeerImage>;
export declare function sanitizeContainerToken(value: unknown, maxLen?: number): string;
export declare function buildPeerContainerName(project: string, cname: string): string;
export declare function isSelinuxEnforcing(readFileFn?: (p: string, enc: BufferEncoding) => string): boolean;
export declare function rewriteRemoteToHttps(remoteUrl: unknown): string | null;
export declare function resolveHostGitIdentity(cwd: string, execFn?: (...args: any[]) => any): { name: string; email: string };
export interface ResolveHostGlobalGitignoreOptions {
  gitBin?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  execFileSync?: (...args: any[]) => any;
  execFile?: (...args: any[]) => Promise<any>;
  bypassCache?: boolean;
  logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
}
export declare function resetHostGlobalGitignoreCache(): void;
export declare function setHostGlobalGitignoreOverride(filePath: string | null | undefined): void;
export declare function resolveHostGlobalGitignore(opts?: ResolveHostGlobalGitignoreOptions): string | null;
export declare function resolveHostGlobalGitignoreAsync(opts?: ResolveHostGlobalGitignoreOptions): Promise<string | null>;
export interface HostQodoLauncher {
  kind: "mjs" | "bin";
  relPath: string;
}
export declare function isMountableHostGlobalGitignore(filePath: unknown): filePath is string;
export declare function isMountableHostQodoDir(dirPath: unknown): dirPath is string;
export declare function resolveHostQodoLauncher(hostQodoDir: string | null | undefined): HostQodoLauncher | null;
export declare function resolveHostQodoDir(
  homeDir?: string,
  opts?: { logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } },
): string | null;
export declare function stageHostGlobalGitignoreForPodman(
  sandboxDir: string,
  hostGlobalGitignorePath: string | null | undefined,
  opts?: { logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } },
): string | null;
export declare function formatGitconfigSeed(
  identity: { name?: string; email?: string } | null | undefined,
  opts?: { hostGlobalGitignorePath?: string | null },
): string;
export declare function writeGitconfigSeed(
  sandboxDir: string,
  sourceCwd: string,
  opts?: {
    identity?: { name?: string; email?: string };
    hostGlobalGitignorePath?: string | null;
    execFileSync?: (...args: any[]) => any;
  },
): string;
export declare function resolveHostOriginHttpsUrl(cwd: string, execFn?: (...args: any[]) => any): string | null;
export interface SyncHostTreeResult {
  synced: boolean;
  copiedFiles: number;
  skipped: number;
  isFile: boolean;
  incomplete: boolean;
}

export interface SyncProjectPiResourcesResult {
  roots: string[];
  stagedDirs: string[];
  stagedFiles: Record<string, string>;
  copiedFiles: number;
  skipped: number;
}

export interface HostPackageInstallTarget {
  kind: "npm" | "git" | "local";
  bundled: boolean;
  name: string;
  hostPath: string;
  label: string;
}

export interface SandboxAgentDirResult {
  agentDir: string;
  hostAuthJsonPath: string | null;
  hostModelsJsonPath: string | null;
  hostSkillsDir: string | null;
  hostAgentsSkillsDir: string | null;
  hostAgentsDir: string | null;
  hostPromptsDir: string | null;
  hostPackageMounts: Array<{ hostPath: string; containerPath: string }>;
  hostGlobalPiMounts: Array<{ hostPath: string; containerPath: string }>;
}

export declare function syncHostTreeDereferenced(
  srcPath: string,
  dstPath: string,
  opts?: {
    logger?: ReturnType<typeof createPodmanLogger>;
    skipNames?: Set<string> | string[];
    cleanDestination?: boolean;
    validateRealTarget?: (realTarget: string, srcPath: string) => boolean;
    shouldSkipEntry?: (entryName: string, isDir: boolean) => boolean;
  },
): SyncHostTreeResult;
export declare function resolveProjectPiSourceRoots(
  sourceCwd: string,
  execFn?: (...args: any[]) => any,
): string[];
export interface HostDaemonDialTarget {
  bind: string;
  host: string;
  port: number;
}
export declare function resolveLocalProbeHost(bind: string | undefined | null): string;
export declare function resolveHostDaemonBind(
  settingKey: string,
  envKey: string,
  opts?: {
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
  },
): string;
export declare function resolveHostPidashTarget(
  sourceCwd?: string,
  opts?: {
    projectRoots?: string[];
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
    fallbackPort?: number;
    execFileSync?: (...args: any[]) => any;
    logger?: ReturnType<typeof createPodmanLogger>;
  },
): HostDaemonDialTarget;
export declare function resolveHostPidiffTarget(
  sourceCwd?: string,
  opts?: {
    projectRoots?: string[];
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
    fallbackPort?: number;
    pidAliveFn?: (pid: number) => boolean;
    execFileSync?: (...args: any[]) => any;
    logger?: ReturnType<typeof createPodmanLogger>;
  },
): HostDaemonDialTarget | null;
export declare function probeLoopbackPidiffHealth(port: number, timeoutMs?: number, host?: string): Promise<boolean>;
export declare function resolveHostPidiffPort(
  sourceCwd: string,
  opts?: {
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
    execFileSync?: (...args: any[]) => any;
    pidAliveFn?: (pid: number) => boolean;
    probeHealthFn?: (port: number, host?: string) => Promise<boolean>;
    logger?: ReturnType<typeof createPodmanLogger>;
  },
): Promise<number | null>;
export declare function startHostPidiffBridge(
  pidiffPort: number,
  opts?: {
    tmpDir?: string;
    workspacePath?: string;
    sourceCwd?: string;
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
    pidAliveFn?: (pid: number) => boolean;
    execFileSync?: (...args: any[]) => any;
    resolveTarget?: () => { host: string; port: number } | null;
    logger?: ReturnType<typeof createPodmanLogger>;
  },
): Promise<{ bridgeDir: string; socketPath: string; close: () => void }>;
export declare function startHostPidashBridge(
  pidashPort?: number,
  opts?: {
    tmpDir?: string;
    containerName?: string;
    workspacePath?: string;
    sourceCwd?: string;
    bind?: string | null;
    homeDir?: string;
    globalSettingsPath?: string;
    env?: Record<string, string | undefined>;
    execFileSync?: (...args: any[]) => any;
    resolveTarget?: () => { host: string; port: number } | null;
    logger?: ReturnType<typeof createPodmanLogger>;
  },
): Promise<{ bridgeDir: string; socketPath: string; close: () => void }>;
export declare function syncProjectPiResources(opts: {
  sandboxDir: string;
  workspaceDir: string;
  sourceCwd: string;
  homeDir?: string;
  hostAgentDir?: string;
  allowedExternalRoots?: string[];
  previousStagedFiles?: Record<string, string>;
  execFileSync?: (...args: any[]) => any;
  logger?: ReturnType<typeof createPodmanLogger>;
}): SyncProjectPiResourcesResult;
export declare function resolveHostPackageInstallPath(
  source: string,
  opts?: { hostAgentDir?: string; homeDir?: string },
): HostPackageInstallTarget | null;
export declare function prepareSandboxAgentDir(opts: {
  sandboxDir: string;
  hostAgentDir: string;
  hostPiDir?: string;
  homeDir?: string;
  workspacePath?: string | null;
  piConfigDir?: string | null;
  allowedExternalRoots?: string[];
  logger?: ReturnType<typeof createPodmanLogger>;
}): SandboxAgentDirResult;
export declare function prepareSandboxWorkspace(opts: {
  sandboxDir: string;
  sourceCwd: string;
  project: string;
  cname: string;
  containerName?: string;
  parentPiSessionId?: string;
  homeDir?: string;
  hostAgentDir?: string;
  hostGlobalGitignorePath?: string | null;
  allowedExternalRoots?: string[];
  maxBackups?: number;
  execFileSync?: (...args: any[]) => any;
  logger?: ReturnType<typeof createPodmanLogger>;
}): { workspaceDir: string; cloned: boolean; revived: boolean; backupPath?: string | null; sourceCwd?: string };
export declare function buildPodmanRunArgs(opts: PodmanRunArgsOptions): string[];
export declare function isPidAlive(pid: unknown): boolean;
export declare function readBuildLock(lockPath: string): Record<string, any> | null;
export declare function isBuildLockActive(lockPath: string, pidAliveFn?: (pid: number) => boolean): { active: boolean; owner: Record<string, any> | null };
export declare function acquireBuildLock(
  lockPath: string,
  payload: Record<string, any>,
  pidAliveFn?: (pid: number) => boolean,
): { acquired: boolean; owner: Record<string, any> | null; release: () => void };
export declare function isPodmanAvailable(execFn?: (...args: any[]) => any): boolean;
export declare function isPodmanAvailableAsync(execFn?: (...args: any[]) => Promise<any>): Promise<boolean>;
export declare function podmanImageExists(imageTag: string, execFn?: (...args: any[]) => any): boolean;
export declare function podmanImageExistsAsync(imageTag: string, execFn?: (...args: any[]) => Promise<any>): Promise<boolean>;
export declare function listCachedPeerImageTags(opts?: { execFileSync?: (...args: any[]) => any }): string[];
export declare function listCachedPeerImageTagsAsync(opts?: { execFile?: (...args: any[]) => Promise<any> }): Promise<string[]>;
export declare function pruneStalePeerImages(keepTag: string, opts?: Record<string, any>): string[];
export declare function readBuildStatus(opts?: Record<string, any>): BuildStatusSnapshot;
export declare function startBackgroundPeerImageBuild(opts?: Record<string, any>): BackgroundBuildResult;
export declare function startBackgroundPeerImageBuildAsync(opts?: Record<string, any>): Promise<BackgroundBuildResult>;
export declare function resolveImageForSpawn(opts?: Record<string, any>): ResolveImageForSpawnResult;
export declare function resolveImageForSpawnAsync(opts?: Record<string, any>): Promise<ResolveImageForSpawnResult>;
export declare function runPeerImageBuildWorker(opts: Record<string, any>): { ok: boolean; skipped: boolean; targetTag: string; logPath: string; error?: string };
export declare function isCliEntrypoint(argv1: string | undefined, moduleUrl?: string): boolean;
