/**
 * Shared subagent child process specification assembly — model/provider resolution,
 * Pi CLI flags, system prompt rendering, and child environment variables.
 * Used by both sync (`subagent-tool.ts`) and async (`async-agents.ts`) spawn paths.
 */

import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import {
  AFK_LOCAL_ACTIVATED_AT_ENV,
  AFK_LOCAL_ACTIVE_ENV,
  AFK_LOCAL_FILE_ENV,
  AFK_LOCAL_REASON_ENV,
  AFK_READONLY_PRESENCE_ENV,
} from "../shared/afk-presence.js";
import { createLogger } from "../shared/logger.js";
import {
  buildFallbackModels,
  type ModelRef,
  JOB_MODEL_FALLBACK_ENV,
  type JobFallbackModel,
} from "../shared/model-fallback.js";
import { withPropagatedPiAgentDirEnv } from "../shared/pi-agent-dir.js";
import { publishedWsHubClient } from "../shared/session-bridge.js";
import { isThinkingLevel, type ThinkingLevel } from "../shared/thinking-levels.js";
import type { AgentConfig } from "./agents.js";
import { getAfkState, type SessionAfkState } from "./afk-state.js";
import {
  getSetting,
  getSettingDynamic,
  resolveEffectiveOutsideCwdAccess,
  SETTINGS_KEYS,
  tryResolveMainCheckoutRoot,
} from "./project-settings.js";
import { isPathInsideFolder, resolveCanonicalPath } from "./restricted-folders.js";
import type { ModelOverride } from "./model-tiers.js";
import { resolveAgentModelProvider } from "./resolve-agent-model.js";
import { resolveAgentSystemPrompt } from "./rule-placeholders.js";
import { CODEMODE_TOOL_NAME } from "./codemode-activation.js";
import { trailToolsArgs } from "./trail.js";
import { djb2Hash } from "./utils.js";

/** Env vars passed ONLY to interactive non-background direct subagent children (#1879). */
export const CONFIRM_BRIDGE_URL_ENV = "__PI_CONFIRM_BRIDGE_URL";
export const CONFIRM_BRIDGE_TOKEN_ENV = "__PI_CONFIRM_BRIDGE_TOKEN";

const log = createLogger("subagent");

/** Precomputed setting key names — avoids calling Object.keys(SETTINGS_KEYS) on every spawn. */
export const SETTINGS_KEY_NAMES: readonly string[] = Object.keys(SETTINGS_KEYS);

export interface SubagentModelRegistryLike {
  find?: (provider: string, modelId: string) => Model<Api> | undefined;
  getAvailable?: () => Model<Api>[];
  getAll?: () => Model<Api>[];
}

export interface SubagentChildSpecOptions {
  mode: "sync" | "async";
  agentName: string;
  agent: Pick<AgentConfig, "model" | "provider" | "thinking" | "tools" | "systemPrompt">;
  task: string;
  cwd: string;
  persistSession: boolean;
  parentModelId?: string;
  parentProvider?: string;
  /** Parent session active Model object (used to resolve thinking capability when inheriting parent model). */
  parentModel?: Model<Api>;
  /** Resolved target Model object (optional override for capability checks, e.g. in tests). */
  targetModel?: Model<Api>;
  /** Model registry for looking up the resolved target Model's supported thinking levels. */
  modelRegistry?: SubagentModelRegistryLike;
  /** Parent session active thinking level (used as clamped fallback when requested thinking is unsupported). */
  parentThinkingLevel?: ThinkingLevel;
  parentSessionId?: string;
  /** Optional display name supplied when spawning the subagent (propagated as `PI_SUBAGENT_NAME`). */
  displayName?: string;
  /** Parent PiDash sessionId (`<pid>:<cwd>`) for nesting the live subagent under its spawner (#1610). */
  parentPidashSessionId?: string;
  /** Explicit opt-out from attaching this subagent child to PiDash (never auto-set for Dream or fireAndForget workers) (#1610, #1618). */
  disablePidash?: boolean;
  explicit?: ModelOverride;
  extraEnv?: Record<string, string | undefined>;
  /** Per-spawn interactive parent confirmation bridge credentials (only supplied by interactive TUI parents, #1879). */
  confirmBridgeEnv?: Record<string, string>;
  /** Parent session AFK state at spawn time so `--local` and global AFK propagate consistently (#1949). */
  parentAfkState?: SessionAfkState;
  /** Override CLI argv inspected for `--agent-dir` propagation (defaults to `process.argv.slice(2)`). */
  argv?: readonly string[];
  onWarn?: (msg: string) => void;
}

export interface SubagentChildSpec {
  effectiveModel: string | undefined;
  effectiveProvider: string | undefined;
  /** Effective thinking level passed via `--thinking` (undefined when inheriting without explicit override). */
  effectiveThinking?: ThinkingLevel;
  /** Models to start the job on, in order, when its own model does not work (#2107). */
  fallbackModels: JobFallbackModel[];
  /** How long the job may stay without output before the next model is tried (0 = no limit). */
  firstResponseTimeoutMs: number;
  /** Pi CLI args up to (not including) `--append-system-prompt` and `Task: ...`. */
  args: string[];
  /** Resolved system prompt text (empty string when absent or empty after conditional evaluation). */
  resolvedPrompt: string;
  /** Environment variables for spawning the child process. */
  env: Record<string, string | undefined>;
}

const PODMAN_SANDBOX_WORKSPACE_RE = /(?:^|[\\/])sandboxes[\\/]pi-peer-[^\\/]+[\\/]workspace(?:[\\/]|$)/i;

/** The id under which PiDash and Discord list the session that starts a subagent. */
export function resolveLiveParentSessionId(piSessionId?: string): string {
  return (
    publishedWsHubClient(piSessionId || undefined)?.getSessionId()?.trim() ||
    publishedWsHubClient()?.getSessionId()?.trim() ||
    piSessionId ||
    `${process.pid}:${process.cwd()}`
  );
}

function extractCwdFromSessionId(sessionId: string | undefined): string | undefined {
  const trimmed = (sessionId ?? "").trim();
  if (!trimmed) return undefined;
  const match = /^\d+:(.+)$/.exec(trimmed);
  return match ? match[1].trim() || undefined : undefined;
}

function stripWorktreePathSuffix(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const idx = trimmed.search(/[\\/]\.worktrees(?:[\\/]|$)/);
  return idx > 0 ? trimmed.slice(0, idx) : trimmed;
}

function extractCliFlagValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag) {
      const next = argv[i + 1];
      return typeof next === "string" && next.trim() ? next.trim() : undefined;
    }
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      return val || undefined;
    }
  }
  return undefined;
}

function deriveProjectSlugFromPath(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
}

function pathBasename(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.split(/[\\/]/).pop() || cleaned;
}

function pathMatchesProjectSlug(dir: string, projectSlug: string | undefined): boolean {
  const slug = (projectSlug ?? "").trim();
  if (!slug) return true;
  return slug === deriveProjectSlugFromPath(dir) || slug === pathBasename(dir);
}

function resolveNonSandboxProjectRoot(candidate: string | undefined): string | undefined {
  const trimmed = (candidate ?? "").trim();
  if (!trimmed || PODMAN_SANDBOX_WORKSPACE_RE.test(trimmed)) return undefined;
  const resolved = tryResolveMainCheckoutRoot(trimmed);
  if (resolved && !PODMAN_SANDBOX_WORKSPACE_RE.test(resolved)) return resolved;
  const stripped = stripWorktreePathSuffix(trimmed);
  return stripped && !PODMAN_SANDBOX_WORKSPACE_RE.test(stripped) ? stripped : undefined;
}

function resolveSubagentProjectIdentity(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  parentPidashSessionId: string,
  argv: readonly string[],
): { projectRoot: string | undefined; projectSlug: string | undefined } {
  const rawSlug =
    (baseEnv.PI_PIDASH_PROJECT || baseEnv.PI_PEER_PROJECT || "").trim() ||
    extractCliFlagValue(argv, "--project");

  // 1. Prefer the subagent's own resolvable non-sandbox git checkout root so peers and nested
  //    workers running in a different repository stay grouped with their own repository (#1618).
  if (!PODMAN_SANDBOX_WORKSPACE_RE.test(cwd)) {
    const fromCwd = tryResolveMainCheckoutRoot(cwd);
    if (fromCwd && !PODMAN_SANDBOX_WORKSPACE_RE.test(fromCwd)) {
      const alignedSlug = rawSlug && pathMatchesProjectSlug(fromCwd, rawSlug) ? rawSlug : undefined;
      return { projectRoot: fromCwd, projectSlug: alignedSlug };
    }
  }

  // 2. Preserve an inherited projectRoot only when consistent with any explicit projectSlug.
  const inherited = (baseEnv.PI_PIDASH_PROJECT_ROOT || "").trim();
  if (inherited && !PODMAN_SANDBOX_WORKSPACE_RE.test(inherited) && pathMatchesProjectSlug(inherited, rawSlug)) {
    return { projectRoot: inherited, projectSlug: rawSlug };
  }

  // 3. Supervised peers (native or Podman sandbox) carry their spawning main session's host cwd in
  //    PI_COMS_PARENT_SESSION_ID — adopt it only when consistent with rawSlug so cross-project peers
  //    never attach their subagents to the spawner's unrelated repository.
  const comsParentCwd = extractCwdFromSessionId(baseEnv.PI_COMS_PARENT_SESSION_ID);
  const fromComsParent = resolveNonSandboxProjectRoot(comsParentCwd);
  if (fromComsParent && pathMatchesProjectSlug(fromComsParent, rawSlug)) {
    return { projectRoot: fromComsParent, projectSlug: rawSlug };
  }

  const fromParentSession = resolveNonSandboxProjectRoot(
    extractCwdFromSessionId(parentPidashSessionId) ?? process.cwd(),
  );
  if (fromParentSession && pathMatchesProjectSlug(fromParentSession, rawSlug)) {
    return { projectRoot: fromParentSession, projectSlug: rawSlug };
  }

  return { projectRoot: undefined, projectSlug: rawSlug };
}

function resolveTargetModelForThinking(
  effectiveProvider: string | undefined,
  effectiveModel: string | undefined,
  targetModel: Model<Api> | undefined,
  modelRegistry: SubagentModelRegistryLike | undefined,
  parentModel: Model<Api> | undefined,
): Model<Api> | undefined {
  if (targetModel) return targetModel;
  // Without an explicit effectiveModel pinned on the child CLI (--model), the child chooses
  // its own default model (e.g. cron dispatch), so never validate against an unrelated parentModel.
  if (!effectiveModel) return undefined;

  if (modelRegistry) {
    if (effectiveProvider) {
      const exact = modelRegistry.find?.(effectiveProvider, effectiveModel);
      if (exact) return exact;
    }
    const pool = modelRegistry.getAvailable?.() ?? modelRegistry.getAll?.() ?? [];
    if (effectiveProvider) {
      const found = pool.find((m) => String(m.provider) === effectiveProvider && m.id === effectiveModel);
      if (found) return found;
    } else {
      if (parentModel && parentModel.id === effectiveModel) return parentModel;
      const found = pool.find((m) => m.id === effectiveModel);
      if (found) return found;
    }
  }

  if (
    parentModel &&
    parentModel.id === effectiveModel &&
    (!effectiveProvider || String(parentModel.provider) === effectiveProvider)
  ) {
    return parentModel;
  }

  return undefined;
}

function resolveEffectiveThinkingLevel(
  requestedThinking: ThinkingLevel | undefined,
  targetModel: Model<Api> | undefined,
  parentThinkingLevel: ThinkingLevel | undefined,
  meta: { agentName: string; effectiveProvider: string | undefined; effectiveModel: string | undefined },
): ThinkingLevel | undefined {
  const validParentThinking = isThinkingLevel(parentThinkingLevel) ? parentThinkingLevel : undefined;

  // Inherit path (unset or explicit null in agent_overrides): propagate clamped parent
  // session thinking level when both targetModel and parentThinkingLevel are known so
  // fresh child sessions do not restore a stale last-thinking-level.json preference.
  if (requestedThinking === undefined) {
    if (targetModel && validParentThinking !== undefined) {
      return clampThinkingLevel(targetModel, validParentThinking);
    }
    return undefined;
  }

  // Target model metadata unavailable (registry miss, alias, or unpinned cron child):
  // "off" is universally supported; never pass an unverified reasoning level unchecked.
  if (!targetModel) {
    if (requestedThinking === "off") return "off";
    log.warn("subagent_thinking_unverified_model_fallback", {
      agent: meta.agentName,
      provider: meta.effectiveProvider ?? null,
      model: meta.effectiveModel ?? null,
      requestedThinking,
      parentThinkingLevel: validParentThinking ?? null,
      fallbackThinking: null,
    });
    return undefined;
  }

  const supportedLevels = getSupportedThinkingLevels(targetModel);
  if (supportedLevels.includes(requestedThinking)) {
    return requestedThinking;
  }

  const fallbackThinking = validParentThinking !== undefined
    ? clampThinkingLevel(targetModel, validParentThinking)
    : undefined;
  log.warn("subagent_thinking_unsupported_fallback", {
    agent: meta.agentName,
    provider: meta.effectiveProvider ?? null,
    model: meta.effectiveModel ?? null,
    requestedThinking,
    supportedLevels,
    parentThinkingLevel: validParentThinking ?? null,
    fallbackThinking: fallbackThinking ?? null,
  });
  return fallbackThinking;
}

/**
 * Models that can take over from the job's own model: the rest of its tier and the stronger tiers,
 * then, with `backup_model_failover_enabled`, the main session model and `backup_models`. Models without a login or missing from the registry are left out.
 */
function resolveJobFallbackModels(opts: {
  cwd: string;
  own: { provider?: string; model?: string };
  main: { provider?: string; model?: string };
  tierModels: readonly ModelRef[];
  thinking: ThinkingLevel | undefined;
  modelRegistry: SubagentModelRegistryLike | undefined;
}): JobFallbackModel[] {
  const failover = getSetting(opts.cwd, "backup_model_failover_enabled") === true;
  const available = opts.modelRegistry?.getAvailable?.();
  const fallbacks: JobFallbackModel[] = [];
  for (const ref of buildFallbackModels({
    own: opts.own,
    first: opts.tierModels,
    main: failover ? opts.main : undefined,
    backups: failover ? getSetting(opts.cwd, "backup_models") : [],
  })) {
    const model = available?.find((m) => String(m.provider) === ref.provider && m.id === ref.model);
    if (available && !model) {
      log.debug("job_model_fallback_unavailable", { ...ref });
      continue;
    }
    const thinking = model && opts.thinking ? clampThinkingLevel(model, opts.thinking) : undefined;
    fallbacks.push({ ...ref, ...(thinking ? { thinking } : {}) });
  }
  return fallbacks;
}

/** Whether a tier model can run: the registry lists it with a login. Without a registry every model counts. */
export function hasLogin(modelRegistry: SubagentModelRegistryLike | undefined): (ref: ModelRef) => boolean {
  const available = modelRegistry?.getAvailable?.();
  return (ref) => !available || available.some((m) => String(m.provider) === ref.provider && m.id === ref.model);
}

/**
 * Assemble model/provider/thinking, Pi CLI flags, resolved system prompt, and child env
 * for either a sync or async subagent invocation.
 */
export function buildSubagentChildSpec(opts: SubagentChildSpecOptions): SubagentChildSpec {
  const {
    mode,
    agentName,
    agent,
    task,
    cwd,
    persistSession,
    parentModelId,
    parentProvider,
    parentModel,
    targetModel,
    modelRegistry,
    parentThinkingLevel,
    parentSessionId = "",
    displayName,
    parentPidashSessionId,
    disablePidash = false,
    explicit,
    extraEnv,
    confirmBridgeEnv,
    parentAfkState,
    onWarn,
  } = opts;

  const {
    model: effectiveModel,
    provider: effectiveProvider,
    thinking: requestedThinking,
    tierModels = [],
  } = resolveAgentModelProvider(
    agentName,
    agent,
    parentModelId,
    parentProvider,
    cwd,
    explicit,
    hasLogin(modelRegistry),
  );

  const resolvedTargetModel = resolveTargetModelForThinking(
    effectiveProvider,
    effectiveModel,
    targetModel,
    modelRegistry,
    parentModel,
  );
  const effectiveThinking = resolveEffectiveThinkingLevel(
    requestedThinking,
    resolvedTargetModel,
    parentThinkingLevel,
    { agentName, effectiveProvider, effectiveModel },
  );

  const fallbackModels = resolveJobFallbackModels({
    cwd,
    own: { provider: effectiveProvider, model: effectiveModel },
    main: parentModel
      ? { provider: String(parentModel.provider), model: parentModel.id }
      : { provider: parentProvider, model: parentModelId },
    tierModels,
    thinking: effectiveThinking ?? requestedThinking ?? parentThinkingLevel,
    modelRegistry,
  });

  const args: string[] = mode === "async"
    ? ["--mode", "json", "-p", "-nc"]
    : ["--mode", "json", "-p"];

  if (!persistSession) {
    args.push("--no-session");
  }

  if (mode === "async") {
    // Deterministic session ID for provider cache affinity + optional session reuse.
    const sessionIdSource = persistSession
      ? `${agentName}:${cwd}:${parentSessionId}`
      : `${agentName}:${task.slice(0, 100)}`;
    args.push("--session-id", `async-${agentName}-${djb2Hash(sessionIdSource).toString(36)}`);
  } else if (persistSession) {
    args.push("--session-id", `sync-${agentName}-${djb2Hash(`${agentName}:${cwd}`).toString(36)}`);
  }

  if (effectiveModel) args.push("--model", effectiveModel);
  if (effectiveProvider) args.push("--provider", effectiveProvider);
  if (effectiveThinking) args.push("--thinking", effectiveThinking);
  // Always include codemode whenever a non-empty --tools allowlist is emitted (#1808).
  // Pi keeps external mcp__* tools registered for codemode when --tools has no mcp__* filter,
  // trailToolsArgs adds read-only trail_* query tools when Trail is enabled, and orchestrator-only
  // namespaces (memory/tasks/coms/orchestrator runtime) intentionally skip registration under
  // PI_SUBAGENT_CHILD=1; any other extension tool (e.g. git-expert's review_status) remains opt-in
  // via agent.tools. Undefined/empty stays unrestricted so session_start activates codemode.
  const effectiveTools = agent.tools?.length
    ? [...new Set([...agent.tools, CODEMODE_TOOL_NAME])]
    : agent.tools;
  args.push(...trailToolsArgs(effectiveTools, cwd));

  let resolvedPrompt = "";
  if (agent.systemPrompt?.trim()) {
    const rendered = resolveAgentSystemPrompt(
      agent.systemPrompt,
      (key) => getSettingDynamic(cwd, key),
      SETTINGS_KEY_NAMES as string[],
      (msg) => {
        if (onWarn) onWarn(msg);
        else log.warn("agent conditional evaluation:", msg);
      },
    );
    if (rendered.trim()) {
      resolvedPrompt = rendered;
    }
  }

  const sessionId = (globalThis as any).__piConfigSessionId || "";
  const resolvedParentPidashSessionId =
    (parentPidashSessionId || `${process.pid}:${process.cwd()}`).trim();
  const normalizedDisplayName = displayName?.trim() || undefined;
  const effectiveArgv = opts.argv ?? process.argv.slice(2);
  const baseEnv = withPropagatedPiAgentDirEnv(process.env, opts.argv);
  const inheritLocalhostOnly =
    baseEnv.PI_COMS_SUPERVISED_PEER === "1" || baseEnv.PI_PIDASH_LOCALHOST_ONLY === "1";
  const { projectRoot: resolvedProjectRoot, projectSlug: resolvedProjectSlug } =
    resolveSubagentProjectIdentity(baseEnv, cwd, resolvedParentPidashSessionId, effectiveArgv);
  const parentBoundaryCwd = (baseEnv.PI_CWD_BOUNDARY_ROOT || "").trim() || process.cwd();
  const parentBoundaryMode = resolveEffectiveOutsideCwdAccess(parentBoundaryCwd, baseEnv);
  const parentBoundaryRoot = resolveCanonicalPath(parentBoundaryCwd, parentBoundaryCwd);
  const childCanonCwd = resolveCanonicalPath(cwd, cwd);
  const propagatedBoundaryRoot = isPathInsideFolder(childCanonCwd, parentBoundaryRoot)
    ? parentBoundaryRoot
    : childCanonCwd;
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    PI_MODEL: effectiveModel || undefined,
    PI_SUBAGENT_CHILD: "1",
    [JOB_MODEL_FALLBACK_ENV]: fallbackModels.length > 0 ? "1" : undefined,
    PI_AGENT_NAME: agentName,
    PI_SUBAGENT_NAME: normalizedDisplayName,
    ...(parentBoundaryMode !== "allow"
      ? {
          PI_CWD_BOUNDARY_MODE: parentBoundaryMode,
          PI_CWD_BOUNDARY_ROOT: propagatedBoundaryRoot,
        }
      : {}),
    PI_PIDASH_PARENT_SESSION_ID: resolvedParentPidashSessionId || undefined,
    PI_PIDASH_PROJECT_ROOT: resolvedProjectRoot,
    PI_PIDASH_PROJECT: resolvedProjectSlug,
    ...(inheritLocalhostOnly ? { PI_PIDASH_LOCALHOST_ONLY: "1" } : { PI_PIDASH_LOCALHOST_ONLY: undefined }),
    ...(disablePidash ? { PI_PIDASH_DISABLE: "1" } : {}),
    // Subagent children spawned by a supervised COMS peer must never inherit the peer's
    // COMS supervision identity; they attach to PiDash as read-only subagents nested under the peer
    // while retaining the peer's localhost-only watch restriction via PI_PIDASH_LOCALHOST_ONLY.
    PI_COMS_SUPERVISED_PEER: undefined,
    PI_COMS_PARENT_SESSION_ID: undefined,
    PI_PRIMARY_MODEL: process.env.PI_PRIMARY_MODEL || process.env.PI_MODEL || "",
    ...(mode === "async"
      ? {
          // Isolate children from the shared jiti FS cache — other sessions running
          // different node/jiti versions can poison it and kill children at boot.
          JITI_CACHE: "false",
          JITI_FS_CACHE: "false",
        }
      : {}),
    __PI_CONFIG_SESSION_ID: sessionId,
    __PI_PARENT_SESSION_ID: sessionId,
    ...extraEnv,
  };

  // Always isolate global AFK presence writes in subagent children (and any interactive PTY `pi`
  // they spawn) while propagating parent `--local` AFK cleanly without touching `~/.pi/afk.json`
  // or causing spurious global-AFK contradictions (#1949).
  const effectiveParentAfkState =
    parentAfkState ??
    (parentSessionId
      ? getAfkState({ sessionManager: { getSessionId: () => parentSessionId } })
      : undefined);
  const propagateLocalAfk =
    effectiveParentAfkState !== undefined
      ? effectiveParentAfkState.afkActive && effectiveParentAfkState.afkScope === "local"
      : baseEnv[AFK_LOCAL_ACTIVE_ENV] === "1" || Boolean(baseEnv[AFK_LOCAL_FILE_ENV]?.trim());

  env[AFK_READONLY_PRESENCE_ENV] = "1";
  if (propagateLocalAfk) {
    if (extraEnv?.[AFK_LOCAL_ACTIVE_ENV] === undefined) {
      env[AFK_LOCAL_ACTIVE_ENV] = "1";
    }
    const localStateFile =
      effectiveParentAfkState !== undefined
        ? effectiveParentAfkState.localStateFile
        : baseEnv[AFK_LOCAL_FILE_ENV]?.trim() || undefined;
    if (extraEnv?.[AFK_LOCAL_FILE_ENV] === undefined) {
      if (localStateFile) env[AFK_LOCAL_FILE_ENV] = localStateFile;
      else delete env[AFK_LOCAL_FILE_ENV];
    }
    const localReason =
      effectiveParentAfkState !== undefined
        ? effectiveParentAfkState.afkReason
        : baseEnv[AFK_LOCAL_REASON_ENV];
    if (extraEnv?.[AFK_LOCAL_REASON_ENV] === undefined) {
      if (localReason) env[AFK_LOCAL_REASON_ENV] = localReason;
      else delete env[AFK_LOCAL_REASON_ENV];
    }
    const localActivatedAt =
      effectiveParentAfkState !== undefined
        ? effectiveParentAfkState.afkActivatedAt !== undefined
          ? String(effectiveParentAfkState.afkActivatedAt)
          : undefined
        : baseEnv[AFK_LOCAL_ACTIVATED_AT_ENV];
    if (extraEnv?.[AFK_LOCAL_ACTIVATED_AT_ENV] === undefined) {
      if (localActivatedAt) env[AFK_LOCAL_ACTIVATED_AT_ENV] = localActivatedAt;
      else delete env[AFK_LOCAL_ACTIVATED_AT_ENV];
    }
  } else {
    if (extraEnv?.[AFK_LOCAL_FILE_ENV] === undefined) delete env[AFK_LOCAL_FILE_ENV];
    if (extraEnv?.[AFK_LOCAL_ACTIVE_ENV] === undefined) delete env[AFK_LOCAL_ACTIVE_ENV];
    if (extraEnv?.[AFK_LOCAL_REASON_ENV] === undefined) delete env[AFK_LOCAL_REASON_ENV];
    if (extraEnv?.[AFK_LOCAL_ACTIVATED_AT_ENV] === undefined) delete env[AFK_LOCAL_ACTIVATED_AT_ENV];
  }

  // Always scrub inherited parent confirmation bridge credentials so nested children
  // never receive them; attach only freshly issued per-spawn credentials when provided (#1879).
  delete env[CONFIRM_BRIDGE_URL_ENV];
  delete env[CONFIRM_BRIDGE_TOKEN_ENV];
  if (confirmBridgeEnv) {
    if (confirmBridgeEnv[CONFIRM_BRIDGE_URL_ENV]) {
      env[CONFIRM_BRIDGE_URL_ENV] = confirmBridgeEnv[CONFIRM_BRIDGE_URL_ENV];
    }
    if (confirmBridgeEnv[CONFIRM_BRIDGE_TOKEN_ENV]) {
      env[CONFIRM_BRIDGE_TOKEN_ENV] = confirmBridgeEnv[CONFIRM_BRIDGE_TOKEN_ENV];
    }
  }

  log.debug("subagent_child_spec_built", {
    mode,
    agent: agentName,
    displayName: normalizedDisplayName ?? null,
    parentPidashSessionId: resolvedParentPidashSessionId || null,
    projectRoot: resolvedProjectRoot ?? null,
    projectSlug: resolvedProjectSlug ?? null,
    disablePidash,
    model: effectiveModel,
    provider: effectiveProvider,
    thinking: effectiveThinking ?? null,
    tools: effectiveTools ?? null,
    persistSession,
    hasPrompt: Boolean(resolvedPrompt),
  });

  return {
    effectiveModel,
    effectiveProvider,
    ...(effectiveThinking !== undefined ? { effectiveThinking } : {}),
    fallbackModels,
    firstResponseTimeoutMs: getSetting(cwd, "job_first_response_timeout_seconds") * 1000,
    args,
    resolvedPrompt,
    env,
  };
}
