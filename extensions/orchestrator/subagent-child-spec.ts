/**
 * Shared subagent child process specification assembly — model/provider resolution,
 * Pi CLI flags, system prompt rendering, and child environment variables.
 * Used by both sync (`subagent-tool.ts`) and async (`async-agents.ts`) spawn paths.
 */

import { createLogger } from "../shared/logger.js";
import { withPropagatedPiAgentDirEnv } from "../shared/pi-agent-dir.js";
import type { AgentConfig } from "./agents.js";
import { getSettingDynamic, SETTINGS_KEYS, tryResolveMainCheckoutRoot } from "./project-settings.js";
import { resolveAgentModelProvider } from "./resolve-agent-model.js";
import { resolveAgentSystemPrompt } from "./rule-placeholders.js";
import { trailToolsArgs } from "./trail.js";
import { djb2Hash } from "./utils.js";

const log = createLogger("subagent");

/** Precomputed setting key names — avoids calling Object.keys(SETTINGS_KEYS) on every spawn. */
export const SETTINGS_KEY_NAMES: readonly string[] = Object.keys(SETTINGS_KEYS);

export interface SubagentChildSpecOptions {
  mode: "sync" | "async";
  agentName: string;
  agent: Pick<AgentConfig, "model" | "provider" | "tools" | "systemPrompt">;
  task: string;
  cwd: string;
  persistSession: boolean;
  parentModelId?: string;
  parentProvider?: string;
  parentSessionId?: string;
  /** Optional display name supplied when spawning the subagent (propagated as `PI_SUBAGENT_NAME`). */
  displayName?: string;
  /** Parent PiDash sessionId (`<pid>:<cwd>`) for nesting the live subagent under its spawner (#1610). */
  parentPidashSessionId?: string;
  /** Explicit opt-out from attaching this subagent child to PiDash (never auto-set for Dream or fireAndForget workers) (#1610, #1618). */
  disablePidash?: boolean;
  explicit?: { model?: string; provider?: string };
  extraEnv?: Record<string, string | undefined>;
  /** Override CLI argv inspected for `--agent-dir` propagation (defaults to `process.argv.slice(2)`). */
  argv?: readonly string[];
  onWarn?: (msg: string) => void;
}

export interface SubagentChildSpec {
  effectiveModel: string | undefined;
  effectiveProvider: string | undefined;
  /** Pi CLI args up to (not including) `--append-system-prompt` and `Task: ...`. */
  args: string[];
  /** Resolved system prompt text (empty string when absent or empty after conditional evaluation). */
  resolvedPrompt: string;
  /** Environment variables for spawning the child process. */
  env: Record<string, string | undefined>;
}

const PODMAN_SANDBOX_WORKSPACE_RE = /(?:^|[\\/])sandboxes[\\/]pi-peer-[^\\/]+[\\/]workspace(?:[\\/]|$)/i;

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

function resolveNonSandboxProjectRoot(candidate: string | undefined): string | undefined {
  const trimmed = (candidate ?? "").trim();
  if (!trimmed || PODMAN_SANDBOX_WORKSPACE_RE.test(trimmed)) return undefined;
  const resolved = tryResolveMainCheckoutRoot(trimmed);
  if (resolved && !PODMAN_SANDBOX_WORKSPACE_RE.test(resolved)) return resolved;
  const stripped = stripWorktreePathSuffix(trimmed);
  return stripped && !PODMAN_SANDBOX_WORKSPACE_RE.test(stripped) ? stripped : undefined;
}

function resolveSubagentProjectRoot(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  parentPidashSessionId: string,
): string | undefined {
  const inherited = (baseEnv.PI_PIDASH_PROJECT_ROOT || "").trim();
  if (inherited && !PODMAN_SANDBOX_WORKSPACE_RE.test(inherited)) return inherited;
  // Supervised peers (native or Podman sandbox) carry their spawning main session's host cwd in PI_COMS_PARENT_SESSION_ID.
  const comsParentCwd = extractCwdFromSessionId(baseEnv.PI_COMS_PARENT_SESSION_ID);
  const fromComsParent = resolveNonSandboxProjectRoot(comsParentCwd);
  if (fromComsParent) return fromComsParent;
  if (!PODMAN_SANDBOX_WORKSPACE_RE.test(cwd)) {
    const fromCwd = tryResolveMainCheckoutRoot(cwd);
    if (fromCwd && !PODMAN_SANDBOX_WORKSPACE_RE.test(fromCwd)) return fromCwd;
  }
  return resolveNonSandboxProjectRoot(extractCwdFromSessionId(parentPidashSessionId));
}

function resolveSubagentProjectSlug(
  baseEnv: Record<string, string | undefined>,
  argv: readonly string[],
): string | undefined {
  const explicit = (baseEnv.PI_PIDASH_PROJECT || baseEnv.PI_PEER_PROJECT || "").trim();
  if (explicit) return explicit;
  return extractCliFlagValue(argv, "--project");
}

/**
 * Assemble model/provider, Pi CLI flags, resolved system prompt, and child env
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
    parentSessionId = "",
    displayName,
    parentPidashSessionId,
    disablePidash = false,
    explicit,
    extraEnv,
    onWarn,
  } = opts;

  const { model: effectiveModel, provider: effectiveProvider } = resolveAgentModelProvider(
    agentName,
    agent,
    parentModelId,
    parentProvider,
    cwd,
    explicit,
  );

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
  args.push(...trailToolsArgs(agent.tools, cwd));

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
  const resolvedProjectRoot = resolveSubagentProjectRoot(baseEnv, cwd, resolvedParentPidashSessionId);
  const resolvedProjectSlug = resolveSubagentProjectSlug(baseEnv, effectiveArgv);
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    PI_MODEL: effectiveModel || undefined,
    PI_SUBAGENT_CHILD: "1",
    PI_AGENT_NAME: agentName,
    PI_SUBAGENT_NAME: normalizedDisplayName,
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
    persistSession,
    hasPrompt: Boolean(resolvedPrompt),
  });

  return { effectiveModel, effectiveProvider, args, resolvedPrompt, env };
}
