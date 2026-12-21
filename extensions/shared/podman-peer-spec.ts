/**
 * Single shared Podman COMS peer container specification, mount/env/settings/git/qodo
 * builders, and `buildPodmanRunArgs()` used by BOTH local (`scripts/coms-peer-supervisor.mjs`
 * via `scripts/podman-peer-image.mjs`) and remote (`extensions/coms/coms-peers.ts`) Podman peers.
 *
 * Pure shared Node module:
 * - Zero third-party dependencies (Node built-ins only) and strictly erasable TypeScript syntax
 *   so plain Node (`>=22.19.0`), `tsx`, `tsc`, and Pi's `jiti` `/reload` all execute this exact
 *   file natively with zero duplication.
 * - Zero imports from higher extension layers, `@earendil-works/*`, or `typebox`.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_PODMAN_CPUS = 4;
export const MIN_PODMAN_CPUS = 1;
export const MAX_PODMAN_CPUS = 128;
export const DEFAULT_PODMAN_MEMORY = "4g";
export const DEFAULT_PIDS_LIMIT = 512;
export const MIN_PODMAN_PIDS_LIMIT = 64;
export const MAX_PODMAN_PIDS_LIMIT = 8192;

const PODMAN_MEMORY_SPEC_RE = /^([1-9]\d*)(k|kb|kib|m|mb|mib|g|gb|gib)$/i;
const PODMAN_MEMORY_UNIT_BYTES: Record<string, number> = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
};
const MIN_PODMAN_MEMORY_BYTES = 128 * 1024 ** 2;
const MAX_PODMAN_MEMORY_BYTES = 512 * 1024 ** 3;

export const DEFAULT_PIDASH_PORT = 19190;
export const DEFAULT_PIDASH_HOST = "host.containers.internal";
export const DEFAULT_PI_WS_PORT = 19192;
export const DEFAULT_PI_WS_HOST = "host.containers.internal";

export const CONTAINER_PI_CONFIG_DIR = "/opt/pi-config";
export const CONTAINER_ENTRYPOINT_PATH = "/opt/entrypoint.sh";
export const CONTAINER_AGENT_DIR = "/home/peer/.pi/agent";
export const CONTAINER_GLOBAL_GITIGNORE_PATH = "/opt/gitignore.global";
export const CONTAINER_HOST_QODO_DIR = "/opt/host-qodo";
export const HOST_PACKAGES_CONTAINER_ROOT = "/opt/host-packages";

export const BUNDLED_CONTAINER_PACKAGES = new Set([
  "pi-orchestrator-config",
  "@myk-org/pi-vertex-claude",
  "pi-web-access",
]);

/** Exact allowlist of Qodo auth/config files mirrored into container `/home/peer/.qodo` by `/opt/entrypoint.sh`. */
export const HOST_QODO_ALLOWLIST_FILES = [
  "auth.key",
  "config.json",
  "device.id",
  "catalog.json",
  "public-skills.json",
  "cli-managed-skills.json",
  "update-base-url",
] as const;

export interface PodmanSpecLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export const GLOBAL_PI_EXCLUDED_FILES = new Set([
  ".env",
  "discord.env",
  "discord-state.json",
  "pi-config-last-version",
  ".approval-hmac-key",
]);

export const EXCLUDED_DYNAMIC_FILE_RE =
  /(?:^\.env$|\.env$|\.log$|\.lock$|\.db$|\.sqlite[^/]*$|\.bak(?:\.|$))/i;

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

export function isExcludedGlobalPiFileName(name: unknown): boolean {
  if (typeof name !== "string" || !name) return true;
  if (GLOBAL_PI_EXCLUDED_FILES.has(name)) return true;
  return EXCLUDED_DYNAMIC_FILE_RE.test(name);
}

export function isMountableHostMemoryDir(dirPath: unknown): dirPath is string {
  return (
    typeof dirPath === "string" &&
    dirPath.trim().length > 0 &&
    path.isAbsolute(dirPath) &&
    !dirPath.includes("..") &&
    !/[:\x00-\x1f\x7f]/.test(dirPath)
  );
}

export function isAllowedGlobalPiContainerMountPath(containerPath: unknown): containerPath is string {
  if (typeof containerPath !== "string" || !containerPath) return false;
  if (containerPath.includes("..") || /[:\x00-\x1f\x7f]/.test(containerPath)) return false;
  if (ALLOWED_GLOBAL_PI_CONTAINER_PATHS.has(containerPath)) return true;
  const extMatch = containerPath.match(ALLOWED_AGENT_EXT_CONFIG_CONTAINER_RE);
  if (extMatch) {
    return !isExcludedGlobalPiFileName(extMatch[1]);
  }
  return false;
}

/** Strict validation pattern for deterministic Podman peer container names (`pi-peer-...`). */
export const VALID_PEER_CONTAINER_RE = /^pi-peer-[a-z0-9][a-z0-9._-]{0,55}$/;

export function isValidPeerContainerName(value: unknown): value is string {
  return typeof value === "string" && VALID_PEER_CONTAINER_RE.test(value);
}

export function sanitizeContainerToken(value: unknown, maxLen = 20): string {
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
export function buildPeerContainerName(project: unknown, cname: unknown): string {
  const exactProject = String(project ?? "");
  const exactCname = String(cname ?? "");
  const proj = sanitizeContainerToken(exactProject, 20);
  const name = sanitizeContainerToken(exactCname, 20);
  const hash8 = createHash("sha256").update(`${exactProject}\0${exactCname}`).digest("hex").slice(0, 8);
  return `pi-peer-${proj}-${name}-${hash8}`;
}

/** Validate a `--provider` or `--model` CLI token (non-empty, no control chars, whitespace, or leading `-`). */
export function isValidPeerModelToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x1f\x7f\s]/.test(value) &&
    !value.startsWith("-")
  );
}

export function validatePodmanMemory(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: 'memory must be a string like "4g" or "8192m" (128m–512g)' };
  }
  const trimmed = raw.trim();
  const match = PODMAN_MEMORY_SPEC_RE.exec(trimmed);
  if (!match) {
    return { ok: false, error: `invalid memory "${trimmed}" (expected e.g. "4g" or "8192m", range 128m–512g)` };
  }
  const amount = Number(match[1]);
  const unit = match[2]![0]!.toLowerCase();
  const mult = PODMAN_MEMORY_UNIT_BYTES[unit]!;
  const bytes = amount * mult;
  if (!Number.isSafeInteger(amount) || !Number.isFinite(bytes) || bytes < MIN_PODMAN_MEMORY_BYTES || bytes > MAX_PODMAN_MEMORY_BYTES) {
    return { ok: false, error: `memory "${trimmed}" out of allowed range (128m–512g)` };
  }
  return { ok: true, value: `${amount}${unit}` };
}

function parseBoundedInt(raw: unknown, min: number, max: number): number | null {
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

export interface NormalizedPodmanResources {
  cpus: number;
  memory: string;
  pidsLimit: number;
  fallbacks: string[];
}

/**
 * Range-validate Podman container resource limits, safely falling back to defaults
 * (`cpus: 4`, `memory: "4g"`, `pidsLimit: 512`) on invalid or out-of-range inputs.
 */
export function normalizePodmanResources(
  raw: { cpus?: unknown; memory?: unknown; pidsLimit?: unknown } = {},
): NormalizedPodmanResources {
  const fallbacks: string[] = [];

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
export function parseSupervisorPodmanFlags(argv: readonly string[] = []): NormalizedPodmanResources {
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  return normalizePodmanResources({
    cpus: flag("cpus"),
    memory: flag("memory"),
    pidsLimit: flag("pids-limit"),
  });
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
 * Provider-specific environment credential keys forwarded by key name (`-e KEY` locally or via
 * `0o600` `--env-file` remotely — never values on argv) when a Podman peer is launched with
 * `--provider <provider>` (#1770).
 */
export const PROVIDER_ENV_PASSTHROUGH_MAP: Record<string, string[]> = {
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
  "PI_PIDIFF_HOST",
  "PI_PIDIFF_PORT",
  "__PI_CONFIG_SESSION_ID",
  "__PI_PARENT_SESSION_ID",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_NAME",
]);

/** Hardened git flags preventing repository-controlled `.git/config` hooks/fsmonitor execution on the host. */
export const SAFE_GIT_INSPECT_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.sshCommand=false",
  "-c", "core.pager=cat",
  "-c", "core.editor=false",
];

function extractInterpolatedEnvRefs(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw || raw.startsWith("!")) return [];
  const refs: string[] = [];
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
 * Resolve additional provider-scoped env credential keys to forward into a Podman peer container
 * from built-in provider mappings and optional `models.json` `$NAME`/`${NAME}` references (#1770).
 */
export function resolveProviderPassthroughEnvKeys(
  provider: unknown,
  hostModelsJsonPath: string | null = null,
  modelId: string | null = null,
): string[] {
  if (typeof provider !== "string" || !provider.trim()) return [];
  const normalized = provider.trim();
  const targetModel = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
  const mapped = Object.hasOwn(PROVIDER_ENV_PASSTHROUGH_MAP, normalized)
    ? PROVIDER_ENV_PASSTHROUGH_MAP[normalized]
    : undefined;
  const keys = new Set<string>(Array.isArray(mapped) ? mapped : []);
  const addEnvRefs = (raw: unknown) => {
    for (const ref of extractInterpolatedEnvRefs(raw)) {
      if (!RESERVED_CONTAINER_ENV_KEYS.has(ref)) {
        keys.add(ref);
      }
    }
  };
  const addHeaderObjRefs = (headers: unknown) => {
    if (!headers || typeof headers !== "object") return;
    for (const val of Object.values(headers as Record<string, unknown>)) addEnvRefs(val);
  };
  if (typeof hostModelsJsonPath === "string" && hostModelsJsonPath.trim()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hostModelsJsonPath, "utf8")) as Record<string, unknown>;
      const providers = parsed?.providers as Record<string, Record<string, unknown>> | undefined;
      const entry =
        providers && typeof providers === "object" && Object.hasOwn(providers, normalized)
          ? providers[normalized]
          : null;
      if (entry && typeof entry === "object") {
        addEnvRefs(entry.apiKey); // pragma: allowlist secret
        addHeaderObjRefs(entry.headers);
        if (targetModel) {
          const modelsList = Array.isArray(entry.models) ? entry.models : [];
          const overridesObj =
            entry.modelOverrides && typeof entry.modelOverrides === "object"
              ? (entry.modelOverrides as Record<string, Record<string, unknown>>)
              : null;
          const chatDef = modelsList.find((m) => m && typeof m === "object" && (m as { id?: unknown }).id === targetModel) as
            | { headers?: unknown }
            | undefined;
          const overrideHeaders =
            overridesObj && Object.hasOwn(overridesObj, targetModel) ? overridesObj[targetModel]?.headers : undefined;
          const combined = {
            ...(overrideHeaders && typeof overrideHeaders === "object" ? (overrideHeaders as Record<string, unknown>) : undefined),
            ...(chatDef?.headers && typeof chatDef.headers === "object" ? (chatDef.headers as Record<string, unknown>) : undefined),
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

/**
 * Shared passthrough env-var collector used by BOTH local `buildPodmanRunArgs()` (`-e KEY`)
 * and remote `spawnRemotePeerViaRex()` (`0o600` `--env-file`).
 */
export function collectPodmanPassthroughEnvEntries(opts: {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  passthroughEnvKeys?: readonly string[];
  provider?: string | null;
  model?: string | null;
  hostModelsJsonPath?: string | null;
  explicitEnvKeys?: ReadonlySet<string>;
  excludeKeys?: ReadonlySet<string>;
  rejectControlChars?: boolean;
  onSkippedValue?: (key: string) => void;
}): Array<readonly [string, string]> {
  const env = opts.env ?? process.env;
  const baseKeys = opts.passthroughEnvKeys ?? DEFAULT_PASSTHROUGH_ENV_KEYS;
  const providerKeys =
    typeof opts.provider === "string" && opts.provider.trim()
      ? resolveProviderPassthroughEnvKeys(opts.provider, opts.hostModelsJsonPath ?? null, opts.model ?? null)
      : [];
  const seen = new Set<string>();
  const out: Array<readonly [string, string]> = [];
  for (const key of [...baseKeys, ...providerKeys]) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (opts.explicitEnvKeys?.has(key) || opts.excludeKeys?.has(key)) continue;
    const val = env?.[key];
    if (typeof val !== "string" || val.length === 0) continue;
    if (opts.rejectControlChars && /[\r\n\0]/.test(val)) {
      opts.onSkippedValue?.(key);
      continue;
    }
    out.push([key, val]);
  }
  return out;
}

export interface HostGitIdentity {
  name: string;
  email: string;
}

export function resolveHostGitIdentity(
  cwd: string,
  execFn: typeof execFileSync = execFileSync,
): HostGitIdentity {
  const readKey = (key: string): string => {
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

function expandHomeDirPath(rawPath: string, homeDir = os.homedir()): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

const hostGlobalGitignoreCache = new Map<string, string | null>();
const hostGlobalGitignoreInFlight = new Map<string, Promise<string | null>>();
let hostGlobalGitignoreCacheGen = 0;
let hostGlobalGitignoreOverride: string | null | undefined = undefined;

export function resetHostGlobalGitignoreCache(): void {
  hostGlobalGitignoreCacheGen += 1;
  hostGlobalGitignoreCache.clear();
  hostGlobalGitignoreInFlight.clear();
  hostGlobalGitignoreOverride = undefined;
}

export function setHostGlobalGitignoreOverride(filePath: string | null | undefined): void {
  hostGlobalGitignoreCacheGen += 1;
  hostGlobalGitignoreOverride = filePath;
}

function validateRegularReadableFile(candidatePath: unknown, log?: PodmanSpecLogger): string | null {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(candidatePath)) return null;
  if (!path.isAbsolute(candidatePath)) return null;
  let realPath: string;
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

async function validateRegularReadableFileAsync(candidatePath: unknown, log?: PodmanSpecLogger): Promise<string | null> {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(candidatePath)) return null;
  if (!path.isAbsolute(candidatePath)) return null;
  let realPath: string;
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

function buildGlobalGitignoreLookupContext(opts: {
  gitBin?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}) {
  const gitBin = typeof opts.gitBin === "string" && opts.gitBin.trim() ? opts.gitBin.trim() : "git";
  const baseEnv = opts.env ?? process.env;
  const homeDir =
    typeof opts.homeDir === "string" && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : (typeof baseEnv.HOME === "string" && baseEnv.HOME.trim() ? baseEnv.HOME.trim() : os.homedir());

  const lookupEnv: NodeJS.ProcessEnv = { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" };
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
export function resolveHostGlobalGitignore(
  opts: {
    gitBin?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    bypassCache?: boolean;
    execFileSync?: typeof execFileSync;
    logger?: PodmanSpecLogger;
  } = {},
): string | null {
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

  let resolved: string | null = null;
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

export async function resolveHostGlobalGitignoreAsync(
  opts: {
    gitBin?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    bypassCache?: boolean;
    execFile?: (...args: any[]) => Promise<any>;
    logger?: PodmanSpecLogger;
  } = {},
): Promise<string | null> {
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

    let resolved: string | null = null;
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

export function isMountableHostGlobalGitignore(filePath: unknown): filePath is string {
  return (
    typeof filePath === "string" &&
    filePath.trim().length > 0 &&
    path.isAbsolute(filePath) &&
    !/[:\r\n\x00-\x1f\x7f]/.test(filePath)
  );
}

export function isMountableHostQodoDir(dirPath: unknown): dirPath is string {
  return (
    typeof dirPath === "string" &&
    dirPath.trim().length > 0 &&
    path.isAbsolute(dirPath) &&
    !/[:\r\n\x00-\x1f\x7f]/.test(dirPath)
  );
}

function isSafeRelativeContainerPath(relPath: unknown): relPath is string {
  return (
    typeof relPath === "string" &&
    relPath.length > 0 &&
    !relPath.startsWith("/") &&
    !relPath.includes("\\") &&
    !relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..") &&
    !/[\r\n\x00-\x1f\x7f]/.test(relPath)
  );
}

export function resolveHostQodoLauncher(hostQodoDir: unknown): { kind: "mjs" | "bin"; relPath: string } | null {
  if (!isMountableHostQodoDir(hostQodoDir)) return null;
  let realDir: string;
  try {
    realDir = fs.realpathSync(hostQodoDir);
  } catch {
    return null;
  }
  if (!isMountableHostQodoDir(realDir)) return null;
  for (const [name, kind] of [["qodo.mjs", "mjs"], ["qodo", "bin"]] as const) {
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

export function resolveHostQodoDir(
  homeDir: string = os.homedir(),
  opts: { logger?: PodmanSpecLogger } = {},
): string | null {
  const log = opts?.logger;
  if (typeof homeDir !== "string" || !homeDir.trim()) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(homeDir)) return null;
  const candidate = path.join(homeDir, ".qodo");
  if (!path.isAbsolute(candidate)) return null;
  let realDir: string;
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

export interface StagedQodoAuthFile {
  name: (typeof HOST_QODO_ALLOWLIST_FILES)[number];
  sourcePath: string;
  mode: number;
}

/**
 * Collect strictly allowlisted host `~/.qodo` auth/config files for remote Podman mirroring
 * (`/opt/host-qodo:ro`). Never copies host binaries/libexec across machines and rejects
 * symlinks escaping `~/.qodo`.
 */
export function collectHostQodoAuthFiles(
  homeDir: string = os.homedir(),
  opts: { logger?: PodmanSpecLogger; qodoDir?: string } = {},
): StagedQodoAuthFile[] {
  const candidateDir =
    typeof opts.qodoDir === "string" && opts.qodoDir.trim()
      ? opts.qodoDir.trim()
      : (typeof homeDir === "string" && homeDir.trim() ? path.join(homeDir.trim(), ".qodo") : "");
  if (!candidateDir || /[\r\n\x00-\x1f\x7f]/.test(candidateDir)) return [];
  let realDir: string;
  try {
    realDir = fs.realpathSync(candidateDir);
    const st = fs.statSync(realDir);
    if (!st.isDirectory()) return [];
  } catch {
    return [];
  }

  const collected: StagedQodoAuthFile[] = [];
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

export function stageHostGlobalGitignoreForPodman(
  sandboxDir: string,
  hostGlobalGitignorePath: string | null | undefined,
  opts: { logger?: PodmanSpecLogger } = {},
): string | null {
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
  } catch (err: unknown) {
    log?.warn?.("host_global_gitignore_stage_failed", {
      source: validated,
      stagedPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function formatGitconfigSeed(
  identity: Partial<HostGitIdentity> | null | undefined,
  opts: { hostGlobalGitignorePath?: string | null } = {},
): string {
  const lines: string[] = [];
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

export function writeGitconfigSeed(
  sandboxDir: string,
  sourceCwd: string,
  opts: {
    identity?: HostGitIdentity;
    hostGlobalGitignorePath?: string | null;
    execFileSync?: typeof execFileSync;
  } = {},
): string {
  const seedPath = path.join(sandboxDir, "gitconfig.seed");
  const identity = opts.identity ?? resolveHostGitIdentity(sourceCwd, opts.execFileSync ?? execFileSync);
  const content = formatGitconfigSeed(identity, {
    hostGlobalGitignorePath: opts.hostGlobalGitignorePath,
  });
  fs.writeFileSync(seedPath, content, { mode: 0o600 });
  return seedPath;
}

/**
 * Shared Podman container `settings.json` object builder used by BOTH local `prepareSandboxAgentDir()`
 * and remote `rewriteRemotePodmanSettingsJson()`.
 */
export function buildContainerSettingsJson(
  hostSettings: Record<string, unknown>,
  opts: {
    defaultPackages?: Array<string | Record<string, unknown>>;
    extraPackages?: Array<string | Record<string, unknown>>;
    extensions?: string[];
    skills?: string[];
    prompts?: string[];
  } = {},
): Record<string, unknown> {
  const basePackages = opts.defaultPackages ?? [
    CONTAINER_PI_CONFIG_DIR,
    "/opt/node_modules/@myk-org/pi-vertex-claude",
    "/opt/node_modules/pi-web-access",
  ];
  const extraPackages = opts.extraPackages ?? [];
  const extensions = opts.extensions ?? [];
  const skills = opts.skills ?? [];
  const prompts = opts.prompts ?? [];

  return {
    ...(typeof hostSettings.defaultProvider === "string" ? { defaultProvider: hostSettings.defaultProvider } : {}),
    ...(typeof hostSettings.defaultModel === "string" ? { defaultModel: hostSettings.defaultModel } : {}),
    ...(typeof hostSettings.theme === "string" ? { theme: hostSettings.theme } : {}),
    ...(typeof hostSettings.defaultThinkingLevel === "string" ? { defaultThinkingLevel: hostSettings.defaultThinkingLevel } : {}),
    ...(typeof hostSettings.steeringMode === "string" ? { steeringMode: hostSettings.steeringMode } : {}),
    ...(typeof hostSettings.followUpMode === "string" ? { followUpMode: hostSettings.followUpMode } : {}),
    ...(typeof hostSettings.enableSkillCommands === "boolean" ? { enableSkillCommands: hostSettings.enableSkillCommands } : {}),
    enableInstallTelemetry: false,
    packages: [...basePackages, ...extraPackages],
    ...(extensions.length > 0 ? { extensions } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(prompts.length > 0 ? { prompts } : {}),
  };
}

function classifyBundledContainerPackage(rawSource: string): string | null {
  const trimmed = rawSource.trim();
  if (!trimmed) return null;
  if (trimmed === CONTAINER_PI_CONFIG_DIR) return CONTAINER_PI_CONFIG_DIR;
  if (trimmed === "/opt/node_modules/@myk-org/pi-vertex-claude") return "/opt/node_modules/@myk-org/pi-vertex-claude";
  if (trimmed === "/opt/node_modules/pi-web-access") return "/opt/node_modules/pi-web-access";
  if (trimmed.startsWith("npm:")) {
    const spec = trimmed.slice(4).trim();
    const pkgName = spec.startsWith("@")
      ? spec.replace(/^(@[^/@]+\/[^/@]+)(?:@.*)?$/, "$1")
      : spec.replace(/^([^/@]+)(?:@.*)?$/, "$1");
    if (pkgName === "pi-orchestrator-config") return CONTAINER_PI_CONFIG_DIR;
    if (pkgName === "@myk-org/pi-vertex-claude") return "/opt/node_modules/@myk-org/pi-vertex-claude";
    if (pkgName === "pi-web-access") return "/opt/node_modules/pi-web-access";
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.endsWith("/pi-orchestrator-config")) return CONTAINER_PI_CONFIG_DIR;
  return null;
}

/**
 * Rewrite host `settings.json` for a remote Podman peer container using `buildContainerSettingsJson()`.
 * Maps `"npm:pi-orchestrator-config"` to `"/opt/pi-config"`, maps bundled container packages to
 * `/opt/node_modules/*`, drops host-only local filesystem paths, and sets `enableInstallTelemetry: false`.
 */
export function rewriteRemotePodmanSettingsJson(rawText: string | null | undefined): string {
  let hostSettings: Record<string, unknown> = {};
  if (typeof rawText === "string" && rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        hostSettings = parsed as Record<string, unknown>;
      }
    } catch {
      hostSettings = {};
    }
  }

  const defaultPackages: Array<string | Record<string, unknown>> = [
    CONTAINER_PI_CONFIG_DIR,
    "/opt/node_modules/@myk-org/pi-vertex-claude",
    "/opt/node_modules/pi-web-access",
  ];
  const extraPackages: Array<string | Record<string, unknown>> = [];
  const seenSources = new Set<string>(defaultPackages as string[]);

  if (Array.isArray(hostSettings.packages)) {
    for (const entry of hostSettings.packages) {
      const isObj = Boolean(entry && typeof entry === "object" && !Array.isArray(entry));
      const rawSource =
        typeof entry === "string"
          ? entry
          : (isObj && typeof (entry as { source?: unknown }).source === "string"
              ? String((entry as { source: string }).source)
              : null);
      if (!rawSource) continue;
      const bundledTarget = classifyBundledContainerPackage(rawSource);
      if (bundledTarget) {
        if (isObj) {
          const idx = defaultPackages.indexOf(bundledTarget);
          if (idx >= 0) {
            defaultPackages[idx] = { ...(entry as Record<string, unknown>), source: bundledTarget };
          }
        }
        continue;
      }
      const trimmed = rawSource.trim();
      if (trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
        continue;
      }
      if (!seenSources.has(trimmed)) {
        seenSources.add(trimmed);
        extraPackages.push(isObj ? { ...(entry as Record<string, unknown>), source: trimmed } : trimmed);
      }
    }
  }

  const keptBuiltinExtensions = Array.isArray(hostSettings.extensions)
    ? hostSettings.extensions.filter(
        (item): item is string =>
          typeof item === "string" &&
          (item.trim().startsWith("builtin:") || /^[!+-]builtin:/.test(item.trim())),
      )
    : [];

  const seeded = buildContainerSettingsJson(hostSettings, {
    defaultPackages,
    extraPackages,
    extensions: keptBuiltinExtensions,
  });
  return `${JSON.stringify(seeded, null, 2)}\n`;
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
  /** When `true` (remote Podman), omit host-local `--userns=keep-id` and `--security-opt` so the remote host applies them dynamically. */
  deferUsernsAndSelinux?: boolean;
  /** Extra flags inserted before volume mounts (e.g., `--add-host=host.containers.internal:host-gateway`). */
  extraPodmanFlags?: readonly string[];
  piConfigDir?: string | null;
  agentDir: string;
  hostAuthJsonPath?: string | null;
  hostModelsJsonPath?: string | null;
  hostSkillsDir?: string | null;
  hostAgentsSkillsDir?: string | null;
  hostAgentsDir?: string | null;
  hostPromptsDir?: string | null;
  hostPackageMounts?: ReadonlyArray<{ hostPath: string; containerPath: string }>;
  hostGlobalPiMounts?: ReadonlyArray<{ hostPath: string; containerPath: string }>;
  entrypointPath?: string | null;
  gitconfigSeedPath?: string | null;
  hostGlobalGitignorePath?: string | null;
  hostQodoDir?: string | null;
  hostQodoLauncher?: { kind: "mjs" | "bin"; relPath: string } | null;
  hostGlobalMemoryDir?: string | null;
  hostGlobalDataDir?: string | null;
  hostProjectMemoryDir?: string | null;
  hostProjectDataDir?: string | null;
  workspacePath: string;
  /** Container mount target & workdir for `workspacePath` (defaults to `workspacePath`; remote peers use `"/workspace"`). */
  containerWorkspacePath?: string;
  comsDir?: string;
  cname?: string;
  project?: string;
  purpose?: string | null;
  session?: string | null;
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
  /** When set (remote Podman), pass `--env-file <envFile>` instead of inline `-e` flags (zero secrets in argv). */
  envFile?: string | null;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  passthroughEnvKeys?: readonly string[];
}

/**
 * Single authoritative `podman run` argv builder for BOTH local (`scripts/coms-peer-supervisor.mjs`)
 * and remote (`extensions/coms/coms-peers.ts`) Podman COMS peers.
 *
 * Local and remote containers share the exact same runtime flags, `/opt/*` mounts, and
 * `/opt/entrypoint.sh` invocation — differing only in host paths, hub endpoint/token transport
 * (`-e` vs `--env-file`), and execution target (local `child_process` vs remote `rex run`).
 */
export function buildPodmanRunArgs(opts: PodmanRunArgsOptions): string[] {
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
  const passthroughKeys = opts.passthroughEnvKeys ?? DEFAULT_PASSTHROUGH_ENV_KEYS;
  const containerWorkspace = opts.containerWorkspacePath || opts.workspacePath;

  const args: string[] = [
    "run",
    "-d",
    "--name", containerName,
    "--init",
    "--cpus", String(cpus),
    "--memory", String(memory),
    "--pids-limit", String(pidsLimit),
  ];

  if (!opts.deferUsernsAndSelinux) {
    // Map calling host user to container `peer` (1000:1000) dynamically for any non-root UID/GID.
    if (uid !== 0 && gid !== 0) {
      args.push("--userns=keep-id:uid=1000,gid=1000");
    }
    // Only disable SELinux confinement when SELinux is actually Enforcing; NEVER relabel host ~/.pi/ with :Z/:z.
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

  if (opts.hostAuthJsonPath) {
    args.push("-v", `${opts.hostAuthJsonPath}:${CONTAINER_AGENT_DIR}/auth.json:ro`);
  }
  if (opts.hostModelsJsonPath) {
    args.push("-v", `${opts.hostModelsJsonPath}:${CONTAINER_AGENT_DIR}/models.json:ro`);
  }
  if (opts.hostSkillsDir) {
    args.push("-v", `${opts.hostSkillsDir}:${CONTAINER_AGENT_DIR}/skills:ro`);
  }
  if (opts.hostAgentsSkillsDir) {
    args.push("-v", `${opts.hostAgentsSkillsDir}:/home/peer/.agents/skills:ro`);
  }
  if (opts.hostAgentsDir) {
    args.push("-v", `${opts.hostAgentsDir}:${CONTAINER_AGENT_DIR}/agents:ro`);
  }
  if (opts.hostPromptsDir) {
    args.push("-v", `${opts.hostPromptsDir}:${CONTAINER_AGENT_DIR}/prompts:ro`);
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
    const seenGlobalPiTargets = new Set<string>();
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
  const hasValidPidashPort = Number.isInteger(opts.pidashPort) && (opts.pidashPort as number) > 0 && (opts.pidashPort as number) <= 65535;
  const effectivePidashPort = hasValidPidashPort ? opts.pidashPort : undefined;
  const hasWsHub =
    Number.isInteger(opts.wsHubPort) &&
    (opts.wsHubPort as number) > 0 &&
    (opts.wsHubPort as number) <= 65535 &&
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
  // Retire legacy COMS UDS socket & project registry bind mounts when pi-ws-server or envFile is active (#1891).
  if (!hasWsHub && !opts.envFile && opts.comsDir && opts.project) {
    const projectComsDir = path.join(opts.comsDir, "projects", opts.project);
    const socketsComsDir = path.join(opts.comsDir, "sockets");
    args.push(
      "-v", `${projectComsDir}:${projectComsDir}:rw`,
      "-v", `${socketsComsDir}:${socketsComsDir}:rw`,
    );
  }
  args.push("-w", containerWorkspace);

  if (opts.envFile) {
    args.push("--env-file", opts.envFile, opts.imageTag, CONTAINER_ENTRYPOINT_PATH);
    return args;
  }

  const envFlags: string[] = [
    "-e", "PI_COMS_SUPERVISED_PEER=1",
    "-e", `PI_CODING_AGENT_DIR=${CONTAINER_AGENT_DIR}`,
    ...(opts.comsDir ? ["-e", `PI_COMS_DIR=${opts.comsDir}`] : []),
    "-e", `PI_COMS_CONTAINER_NAME=${containerName}`,
    "-e", `PI_PIDASH_HOST=${pidashHost}`,
    "-e", `PI_PEER_CNAME=${opts.cname ?? ""}`,
    "-e", `PI_PEER_PROJECT=${opts.project ?? ""}`,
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
  } else if (opts.continueSession === true) {
    envFlags.push("-e", "PI_PEER_CONTINUE=1");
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
  const explicitEnvKeys = new Set<string>();
  for (let i = 0; i < envFlags.length; i++) {
    if (envFlags[i] === "-e" && typeof envFlags[i + 1] === "string") {
      const eqIdx = envFlags[i + 1]!.indexOf("=");
      if (eqIdx > 0) explicitEnvKeys.add(envFlags[i + 1]!.slice(0, eqIdx));
      i++;
    }
  }
  const passthroughEntries = collectPodmanPassthroughEnvEntries({
    env,
    passthroughEnvKeys: passthroughKeys,
    provider: hasProvider ? opts.provider : null,
    model: hasModel ? opts.model : null,
    hostModelsJsonPath: opts.hostModelsJsonPath ?? null,
    explicitEnvKeys,
  });
  for (const [key] of passthroughEntries) {
    envFlags.push("-e", key);
  }

  args.push(...envFlags, opts.imageTag, CONTAINER_ENTRYPOINT_PATH);
  return args;
}
