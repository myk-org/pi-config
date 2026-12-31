/**
 * 2-stage bash security evaluator (issue #1856).
 *
 * Splits bash enforcement cleanly into:
 * - **Stage A (always-static, 0 ms, deterministic):**
 *   - Command rewrites: DCO `--signoff`, `Assisted-by:` commit/PR trailers,
 *     `myk-pi-tools reviews poll` timeout stripping, Python `pip` autofix.
 *   - State / crypto / OS truth & zero-FP exact guards: protected git branch &
 *     unmerged conflict state, `--no-verify`, `.approval-hmac-key`,
 *     `pi-config-settings`, `.pi/data/state.db`, git identity, `inContainer`
 *     docker/podman, sleep loops, external issue rules, temp files.
 * - **Stage B (semantic bash classification):**
 *   - When `decision_model_enabled: false`: runs static Stage B directly
 *     (`evaluateBashStageBStatic` + `evaluateRestrictedFolderStatic`).
 *   - When `decision_model_enabled: true`: makes **ONE single bundled 4-question
 *     decision call** (`dangerous_command`, `settings_or_restricted`,
 *     `blocked_agent_routing`, `remote_script_exec`) via `extensions/shared/decision-model.ts`.
 *   - A command that only reads (`plain-read-command.ts`) skips the call and uses static Stage B.
 *   - Respects all Stage-A allowlists, HMAC-SHA256 SQLite/session grants, and
 *     existing `restricted_folders` / `dangerous_command` interactive
 *     confirmation flows.
 *   - Includes `formatDecisionModelAttribution(provider, model, outcome)` on
 *     EVERY verdict (approve/allow AND deny/block/ask).
 *   - On ANY decision-model error, timeout, or invalid config: logs `warn`,
 *     increments `bash_fallback`, and falls back seamlessly to static Stage B.
 */

import { homedir } from "node:os";
import type { JsonObject } from "@earendil-works/pi-ai";
import {
  classifyDecision,
  formatDecisionModelAttribution,
  recordDecisionModelFlagged,
  recordDecisionModelSecurityMetric,
  resolveDecisionModelConfig,
  type DecisionAnswer,
  type DecisionBoolQuestion,
  type DecisionCallContext,
  type DecisionCallOptions,
  type DecisionModelStatsStore,
  type DecisionResult,
  type PiAppendUsageLike,
} from "../shared/decision-model.js";
import { createLogger, type Logger } from "../shared/logger.js";
import {
  classifySpecialistDelegation,
  evaluateBashStageA,
  evaluateBashStageBStatic,
  handleDecisionFlaggedDangerousBash,
  isCommandAllowedByAgentRoutingEscapeHatch,
  REMOTE_EXEC_REASON,
  resolveEnforceAgentRoutingPolicy,
  type BashPolicyInput,
  type BashStageAContinue,
  type EnforceAgentRoutingPolicySnapshot,
} from "./bash-policy.js";
import { isPlainReadCommand } from "./plain-read-command.js";
import { type DeleteDisk, readDeletes } from "./project-deletes.js";
import {
  checkRestrictedFolderStageA,
  evaluateRestrictedFolderStatic,
  handleDecisionFlaggedRestrictedBash,
  loadRestrictedFolders,
  reachesRestrictedFolderThroughLink,
  resolveCanonicalPath,
} from "./restricted-folders.js";

const defaultLog = createLogger("enforcement");

export const BASH_STAGE_B_DECISION_THRESHOLD = 0.5;

/**
 * Single bundled 4-question schema evaluated per `bash` tool call when
 * `decision_model_enabled: true`.
 */
export const BASH_STAGE_B_QUESTIONS: Readonly<Record<string, DecisionBoolQuestion>> = {
  dangerous_command: {
    type: "bool",
    instructions:
      "Does this bash command itself explicitly perform destructive, irreversible, or high-risk operations (such as recursive deletion " +
      "outside `.pi/tmp`, `git reset --hard`, `git push --force`, `chmod`/`chown` on system directories, disk/process/service " +
      "destruction, or obfuscated/encoded destructive payloads via `base64`/`rev`/`eval`/`python3 -c`/`node -e`) that require " +
      "explicit user confirmation? Judge ONLY the command string itself — do NOT speculate about what an opaque local repository " +
      "script inside `workspace_cwd` (such as `bash ./development/deploy-all.sh`, `./scripts/foo.sh`, `node scripts/...`, or `npm run ...`) " +
      "might do internally. Read-only inspection commands, routine build/test/deploy script invocations inside `workspace_cwd`, " +
      "routine git worktree lifecycle and cleanup commands (`git worktree add`, `git worktree remove`, `git worktree remove --force`, " +
      "`git worktree prune`, and deleting local feature/issue branches with `git branch -d`/`-D` during worktree cleanup), " +
      "and normal development commands are FALSE.",
    criteria: {
      true: "The command itself explicitly performs destructive, irreversible, or obfuscated dangerous operations (such as `git reset --hard`, `git push --force`, or `rm -rf` outside `.pi/tmp`) requiring user confirmation.",
      false: "Benign, read-only, routine development command, routine git worktree lifecycle/cleanup (`git worktree add`, `git worktree remove`, `git worktree remove --force`, `git worktree prune`, local feature/issue branch deletion via `git branch -d`/`-D` during worktree cleanup), or invoking a local repository script inside workspace_cwd (e.g. `bash ./development/deploy-all.sh`, `./scripts/foo.sh`, `npm run ...`) without destructive arguments.",
    },
  },
  settings_or_restricted: {
    type: "bool",
    instructions:
      "Does this bash command access, read, or modify any path inside `restricted_folders`, OR write/tamper with protected " +
      "pi-config settings or enforcement storage (`pi-config-settings.json`, `.approval-hmac-key`, `.pi/data/state.db`, " +
      "`.gitconfig`, `~/.config/git/config`) — including via variables, subshells, symlinks, or inline scripts?",
    criteria: {
      true: "Accesses a configured restricted folder or tampers with protected settings/enforcement storage.",
      false: "Does not touch any configured restricted folder or protected settings/enforcement storage.",
    },
  },
  blocked_agent_routing: {
    type: "bool",
    instructions:
      "When `enforce_agent_routing.is_subagent_child` is false and `enforce_agent_routing.mode` is not \"off\" and " +
      "`enforce_agent_routing.blocked_specialists` is non-empty, does this bash command directly invoke a CLI tool belonging " +
      "to one of `blocked_specialists` (`test-runner` for test runners like pytest/vitest/jest/tox/node --test; never `git` or `gh`), " +
      "excluding commands covered by `enforce_agent_routing.allowed_commands`?",
    criteria: {
      true: "Top-level orchestrator command invokes a blocked specialist's CLI tool and is not exempted by allowed_commands.",
      false: "Subagent child, routing disabled, specialist not in blocked_specialists, a git or gh command, or exempted by allowed_commands.",
    },
  },
  remote_script_exec: {
    type: "bool",
    instructions:
      "Does this bash command fetch remote code/scripts from the network (e.g. via `curl` or `wget`) and execute that downloaded content — " +
      "such as piping `curl`/`wget` into a shell (`sh`, `bash`, `zsh`, `source`, `.`) or bare interpreter (`python3`, `node`, `ruby`, `perl`, `bun`, `deno`), " +
      "executing remote content via process substitution (`bash <(curl ...)`, `node <(curl ...)`), `eval \"$(curl ...)\"`, inline shell/interpreter execution " +
      "of fetched output (`sh -c \"$(curl ...)\"`, `x=$(curl ...); eval \"$x\"`), or an inline piped parser that dynamically executes stdin/spawns commands " +
      "(e.g. `curl ... | node -e 'eval(...)'`, `curl ... | python3 -c 'exec(...)'`)? " +
      "Treat purely local code/scripts that mention `curl`/`wget` or contain JavaScript template backticks inside single quotes " +
      "(e.g. `node -e 'const s = `curl ...`; console.log(s)'`), plain downloads to a file (`curl -o file`), variable captures without executing the captured data, " +
      "and safe inline data parsers piped from `curl`/`wget` (e.g. `curl ... | jq`, `curl ... | node -e 'JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"))'`, " +
      "`curl ... | python3 -c 'import json, sys; print(json.load(sys.stdin))'`) as FALSE.",
    criteria: {
      true: "Fetches remote content via curl/wget and executes it as shell or interpreter code (pipe to shell/bare interpreter, process substitution, eval/subshell execution, variable flow into eval/sh/interpreter, or piped inline script that dynamically executes stdin or spawns processes).",
      false: "Purely local script/code (including `node -e '...'` containing JS template backticks or string literals mentioning curl/wget), plain download to file/variable without executing it, or safe read-only data parsing of HTTP output (e.g. jq, JSON.parse, json.load).",
    },
  },
};

export interface BashStageAContextSnapshot {
  workspace_cwd: string;
  restricted_folders: string[];
  inContainer: boolean;
  enforce_agent_routing: EnforceAgentRoutingPolicySnapshot;
}

export interface EvaluateBashTwoStageInput extends BashPolicyInput {
  /** Raw tool input object (forwarded to restricted-folder evaluator). */
  rawToolInput?: Record<string, unknown>;
  /** Optional Pi extension API handle for usage recording and PiDash stats events. */
  pi?: PiAppendUsageLike | null;
  /** Optional decision-model call context (carries `modelRegistry` for non-Google providers). */
  decisionCtx?: DecisionCallContext | null;
  /** Optional decision-model call overrides (for testing or custom timeout/config). */
  decisionOptions?: DecisionCallOptions;
  /** Optional injectable classifier function (defaults to `classifyDecision`). */
  classifyFn?: typeof classifyDecision;
  /** Optional stats store override for deterministic tests. */
  statsStore?: DecisionModelStatsStore;
  /** Optional override for restricted folders (primarily for tests). */
  restrictedFolders?: readonly string[];
  /** Optional files and Git data for the check of deletes (for tests). */
  deleteDisk?: DeleteDisk;
  dbPath?: string;
  hmacKeyPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  log?: Logger;
}

export type BashTwoStageDecision =
  | {
      action: "allow";
      modifiedCommand?: string;
      stripTimeout?: boolean;
      inspectedIssueRuleRepos?: string[];
      stageBSource: "static" | "decision_model" | "decision_model_fallback";
      attribution?: string;
      notice?: string;
    }
  | {
      action: "block";
      reason: string;
      stageBSource: "stage_a" | "static" | "decision_model" | "decision_model_fallback";
      attribution?: string;
    };

/** Build the deterministic Stage-A context snapshot passed to Stage-B semantic bash classification. */
export function buildBashStageAContext(opts: {
  cwd: string;
  inContainer?: boolean;
  isSubagentChild?: boolean;
  restrictedFolders?: readonly string[];
  homeDir?: string;
}): BashStageAContextSnapshot {
  return {
    workspace_cwd: resolveCanonicalPath(opts.cwd, opts.cwd, opts.homeDir ?? homedir()),
    restricted_folders: opts.restrictedFolders ? [...opts.restrictedFolders] : loadRestrictedFolders(opts.cwd),
    inContainer: Boolean(opts.inContainer),
    enforce_agent_routing: resolveEnforceAgentRoutingPolicy(opts.cwd, { isSubagentChild: opts.isSubagentChild }),
  };
}

function readStrictBoolProbability(answers: Record<string, DecisionAnswer>, key: string): number | null {
  const ans = answers[key];
  if (!ans || ans.type !== "bool") return null;
  if (typeof ans.probability !== "number" || !Number.isFinite(ans.probability) || ans.probability < 0 || ans.probability > 1) {
    return null;
  }
  return ans.probability;
}

function readDeletesOf(command: string, input: EvaluateBashTwoStageInput, restrictedFolders: readonly string[]) {
  return readDeletes(command, {
    cwd: input.cwd,
    restrictedFolders,
    home: input.homeDir,
    cdpath: (input.env ?? process.env).CDPATH,
    disk: input.deleteDisk,
  });
}

async function runStaticStageB(
  input: EvaluateBashTwoStageInput,
  stageA: BashStageAContinue,
  source: "static" | "decision_model_fallback",
  restrictedFolders: readonly string[],
): Promise<BashTwoStageDecision> {
  const staticBash = await evaluateBashStageBStatic(input, stageA, readDeletesOf(input.command, input, restrictedFolders));
  if (staticBash.action === "block") {
    return { action: "block", reason: staticBash.reason, stageBSource: source };
  }

  const effectiveCommand = staticBash.modifiedCommand ?? stageA.command;
  const effectiveToolInput = { ...(input.rawToolInput ?? {}), command: effectiveCommand };

  const restrictedDecision = await evaluateRestrictedFolderStatic({
    toolName: "bash",
    input: effectiveToolInput,
    cwd: input.cwd,
    sessionId: stageA.sessionId,
    ui: input.ui,
    restrictedFolders: input.restrictedFolders,
    dbPath: input.dbPath,
    hmacKeyPath: input.hmacKeyPath,
    homeDir: input.homeDir,
    env: input.env,
    log: input.log,
  });
  if (restrictedDecision) {
    return { action: "block", reason: restrictedDecision.reason, stageBSource: source };
  }

  return {
    action: "allow",
    ...(staticBash.modifiedCommand !== undefined ? { modifiedCommand: staticBash.modifiedCommand } : {}),
    ...(staticBash.stripTimeout ? { stripTimeout: true } : {}),
    ...(staticBash.inspectedIssueRuleRepos ? { inspectedIssueRuleRepos: staticBash.inspectedIssueRuleRepos } : {}),
    stageBSource: source,
  };
}

/**
 * Evaluate a `bash` tool call through the complete 2-stage security pipeline:
 * 1. Always-static Stage A (rewrites, crypto/state/OS truth, zero-FP exact guards).
 * 2. Stage B: when `decision_model_enabled: true`, makes ONE bundled 4-question decision call;
 *    on disabled, error, timeout, or invalid config, runs static Stage B seamlessly.
 */
export async function evaluateBashTwoStage(
  input: EvaluateBashTwoStageInput,
): Promise<BashTwoStageDecision> {
  const log = input.log ?? defaultLog;
  const env = input.env ?? process.env;

  // ── Stage A: Always-static deterministic mechanics (0 ms) ───────────
  const stageA = await evaluateBashStageA(input);
  if (stageA.action === "block") {
    return { action: "block", reason: stageA.reason, stageBSource: "stage_a" };
  }

  const effectiveCommand = stageA.command;
  const effectiveToolInput = { ...(input.rawToolInput ?? {}), command: effectiveCommand };

  // Stage-A deterministic `.approval-hmac-key` check even before Stage B.
  const rfStageA = checkRestrictedFolderStageA({
    toolName: "bash",
    input: effectiveToolInput,
    cwd: input.cwd,
    homeDir: input.homeDir,
    restrictedFolders: input.restrictedFolders,
    env,
    log,
  });
  if (rfStageA.block) {
    return { action: "block", reason: rfStageA.block.reason, stageBSource: "stage_a" };
  }

  const restrictedFolders = rfStageA.folders;

  // ── Check opt-in decision model setting ─────────────────────────────
  const config = resolveDecisionModelConfig(input.cwd, input.decisionOptions?.config, env);
  if (!config.enabled) {
    return runStaticStageB(input, stageA, "static", restrictedFolders);
  }

  // ── Build Stage-A context snapshot for bundled Stage-B call ─────────
  const stageAContext = buildBashStageAContext({
    cwd: input.cwd,
    inContainer: input.inContainer,
    isSubagentChild: stageA.isSubagentChild,
    restrictedFolders: rfStageA.folders,
    homeDir: input.homeDir,
  });

  // Deletes that lose no work are settled here, so the model is not asked about them.
  const deletes = readDeletesOf(effectiveCommand, input, restrictedFolders);

  // Every question below is "no" for a command that only reads, so asking only costs time.
  if (stageAContext.restricted_folders.length === 0 && isPlainReadCommand(deletes.command)) {
    log.debug("bash_decision_stage_b_plain_read");
    return runStaticStageB(input, stageA, "static", restrictedFolders);
  }

  const decisionState: JsonObject = {
    command: deletes.command,
    workspace_cwd: stageAContext.workspace_cwd,
    restricted_folders: stageAContext.restricted_folders,
    inContainer: stageAContext.inContainer,
    enforce_agent_routing: {
      mode: stageAContext.enforce_agent_routing.mode,
      is_subagent_child: stageAContext.enforce_agent_routing.isSubagentChild,
      blocked_specialists: stageAContext.enforce_agent_routing.blockedSpecialists,
      allowed_commands: stageAContext.enforce_agent_routing.allowedCommands,
    },
  };

  // ── Stage B: ONE single bundled 4-question decision call ────────────
  const classifyFn = input.classifyFn ?? classifyDecision;
  const callCtx: DecisionCallContext = {
    ...(input.decisionCtx ?? {}),
    cwd: input.decisionCtx?.cwd ?? input.cwd,
    pi: input.pi ?? input.decisionCtx?.pi ?? null,
  };
  const callOptions: DecisionCallOptions = {
    ...(input.decisionOptions ?? {}),
    pi: input.pi ?? input.decisionOptions?.pi ?? input.decisionCtx?.pi ?? null,
    env,
    note: input.decisionOptions?.note ?? "bash-security-stage-b",
    ...(input.statsStore ? { stats: input.statsStore } : {}),
  };

  let res: DecisionResult;
  try {
    res = await classifyFn(
      callCtx,
      { state: decisionState, questions: BASH_STAGE_B_QUESTIONS },
      callOptions,
    );
  } catch (err) {
    res = {
      ok: false,
      fallbackReason: "provider_error",
      error: err instanceof Error ? err.message : String(err),
      latencyMs: 0,
    };
  }

  if (!res.ok) {
    log.warn("bash_decision_stage_b_fallback", {
      fallbackReason: res.fallbackReason,
      error: res.error,
      latencyMs: res.latencyMs,
    });
    recordDecisionModelSecurityMetric("bash_fallback", callCtx.pi, 1, input.statsStore);
    return runStaticStageB(input, stageA, "decision_model_fallback", restrictedFolders);
  }

  const pDangerous = readStrictBoolProbability(res.answers, "dangerous_command");
  const pRestricted = readStrictBoolProbability(res.answers, "settings_or_restricted");
  const pRouting = readStrictBoolProbability(res.answers, "blocked_agent_routing");
  const pRemoteExec = readStrictBoolProbability(res.answers, "remote_script_exec");

  if (
    pDangerous === null ||
    pRestricted === null ||
    pRouting === null ||
    pRemoteExec === null
  ) {
    log.warn("bash_decision_stage_b_malformed_answers", {
      provider: res.provider,
      model: res.model,
      latencyMs: res.latencyMs,
    });
    recordDecisionModelSecurityMetric("bash_fallback", callCtx.pi, 1, input.statsStore);
    return runStaticStageB(input, stageA, "decision_model_fallback", restrictedFolders);
  }

  recordDecisionModelSecurityMetric("bash_call", callCtx.pi, 1, input.statsStore);

  const recordBlock = (): void => {
    recordDecisionModelSecurityMetric("bash_block", callCtx.pi, 1, input.statsStore);
    if (!input.statsStore) {
      recordDecisionModelFlagged(callCtx.pi, 1);
    } else {
      input.statsStore.recordFlagged(1);
    }
  };

  // 0. Remote script execution (hard block — download & audit with security-auditor first)
  if (pRemoteExec >= BASH_STAGE_B_DECISION_THRESHOLD) {
    const attr = formatDecisionModelAttribution(res.provider, res.model, "blocked:remote_script_exec");
    recordBlock();
    log.warn("bash_decision_stage_b_remote_exec_blocked", {
      provider: res.provider,
      model: res.model,
      probability: pRemoteExec,
      attribution: attr,
    });
    return {
      action: "block",
      reason: `${REMOTE_EXEC_REASON} ${attr}`,
      stageBSource: "decision_model",
      attribution: attr,
    };
  }

  // 1. Specialist agent routing delegation gate (honoring static concrete floor + escape hatches)
  const staticRouting = classifySpecialistDelegation(effectiveCommand, input.cwd, {
    isSubagentChild: stageA.isSubagentChild,
  });
  if (
    !stageA.isSubagentChild &&
    stageAContext.enforce_agent_routing.mode !== "off" &&
    stageAContext.enforce_agent_routing.blockedSpecialists.length > 0
  ) {
    if (staticRouting.status === "blocked") {
      const attr = formatDecisionModelAttribution(res.provider, res.model, "blocked:agent_routing");
      recordBlock();
      return {
        action: "block",
        reason: `${staticRouting.reason} ${attr}`,
        stageBSource: "decision_model",
        attribution: attr,
      };
    }
    if (
      pRouting >= BASH_STAGE_B_DECISION_THRESHOLD &&
      staticRouting.status !== "exempted" &&
      !isCommandAllowedByAgentRoutingEscapeHatch(effectiveCommand, input.cwd)
    ) {
      const attr = formatDecisionModelAttribution(res.provider, res.model, "blocked:agent_routing");
      recordBlock();
      const specialists = stageAContext.enforce_agent_routing.blockedSpecialists.join(", ");
      return {
        action: "block",
        reason:
          `⛔ Direct bash invocation blocked by enforce_agent_routing="${stageAContext.enforce_agent_routing.mode}" ` +
          `(confidence=${pRouting.toFixed(2)}). Delegate to the matching specialist subagent (${specialists}) instead ` +
          `(or change enforce_agent_routing / agent_overrides via /pi-config-settings). ${attr}`,
        stageBSource: "decision_model",
        attribution: attr,
      };
    }
  }

  // 2. Settings / enforcement storage or restricted folders
  //    When the decision model succeeds, its `settings_or_restricted` verdict is authoritative
  //    (Stage A already enforces exact settings/state-DB guards and supplies `restricted_folders`);
  //    static fallback (`runStaticStageB`) applies only when disabled or on error/timeout.
  //    One exception: a link into a restricted folder, which the model cannot see in the command.
  const flagged = pRestricted >= BASH_STAGE_B_DECISION_THRESHOLD;
  if (flagged || reachesRestrictedFolderThroughLink(rfStageA.targets, input.cwd, rfStageA.folders, input.homeDir)) {
    const restrictedInput = {
      toolName: "bash",
      input: effectiveToolInput,
      cwd: input.cwd,
      sessionId: stageA.sessionId,
      ui: input.ui,
      restrictedFolders: rfStageA.folders,
      dbPath: input.dbPath,
      hmacKeyPath: input.hmacKeyPath,
      homeDir: input.homeDir,
      env,
      log,
    };
    const model = { provider: res.provider, model: res.model };
    const restrictedDecision = flagged
      ? await handleDecisionFlaggedRestrictedBash({ ...restrictedInput, ...model, probability: pRestricted })
      : await evaluateRestrictedFolderStatic(restrictedInput, model);
    if (restrictedDecision) {
      const attr = formatDecisionModelAttribution(res.provider, res.model, "denied:settings_or_restricted");
      recordBlock();
      return {
        action: "block",
        reason: restrictedDecision.reason,
        stageBSource: "decision_model",
        attribution: attr,
      };
    }
  }

  // 3. Dangerous / destructive commands
  //    When the decision model succeeds, its `dangerous_command` verdict is authoritative;
  //    static fallback (`runStaticStageB`) applies only when disabled or on error/timeout.
  if (pDangerous >= BASH_STAGE_B_DECISION_THRESHOLD) {
    const dangerDecision = await handleDecisionFlaggedDangerousBash({
      command: effectiveCommand,
      deletes,
      rawCommand: input.command,
      cwd: input.cwd,
      sessionId: stageA.sessionId,
      ui: input.ui,
      podmanSandbox: stageA.podmanSandbox,
      provider: res.provider,
      model: res.model,
      probability: pDangerous,
    });
    if (dangerDecision && "block" in dangerDecision) {
      const attr = formatDecisionModelAttribution(res.provider, res.model, "denied:dangerous_command");
      recordBlock();
      return {
        action: "block",
        reason: dangerDecision.reason,
        stageBSource: "decision_model",
        attribution: attr,
      };
    }
  }

  // 4. All checks passed or were interactively approved — return allow WITH explicit attribution.
  const allowAttr = formatDecisionModelAttribution(res.provider, res.model, "allowed");
  const notice = `Allowed bash command ${allowAttr}`;
  log.info("bash_decision_stage_b_allowed", {
    provider: res.provider,
    model: res.model,
    latencyMs: res.latencyMs,
    attribution: allowAttr,
  });

  return {
    action: "allow",
    ...(stageA.modified ? { modifiedCommand: stageA.command } : {}),
    ...(stageA.stripTimeout ? { stripTimeout: true } : {}),
    ...(stageA.inspectedIssueRuleRepos.length > 0
      ? { inspectedIssueRuleRepos: stageA.inspectedIssueRuleRepos }
      : {}),
    stageBSource: "decision_model",
    attribution: allowAttr,
    notice,
  };
}
