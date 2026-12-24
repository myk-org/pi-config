/**
 * Optional cron pre-check: a shell command run before the worker. When its output is the same as
 * for the last finished run, the cron is recorded as `noop` and no LLM is started (#2095).
 *
 * The command passes the same enforcement as a worker's `bash` call, without a prompt: anything
 * that would need approval is refused. Every failure starts the worker, so problems stay visible.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { createLogger } from "../shared/logger.js";
import { evaluateBashTwoStage } from "./bash-decision-stage.js";
import { loadEnforcedEntries, matchBashCommand } from "./enforcement-rules.js";
import { evaluateToolPermissions } from "./tool-permissions.js";

const log = createLogger("cron");

const PRECHECK_LIMITS = { timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 };

export type CronPrecheckResult = { ok: true; hash: string } | { ok: false; reason: string };

export type CronPrecheckRunner = (command: string, cwd: string, ctx: any, limits?: typeof PRECHECK_LIMITS) => Promise<CronPrecheckResult>;

function execute(command: string, cwd: string, limits: typeof PRECHECK_LIMITS): Promise<CronPrecheckResult> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const hash = createHash("sha256");
    let bytes = 0;
    let failure: string | undefined;
    const kill = (reason: string) => {
      failure ??= reason;
      // Negative pid: the whole group, so a pipeline does not outlive its shell.
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch (error: any) { log.debug("cron_precheck_kill_failed", { code: error?.code }); }
    };
    const timer = setTimeout(() => kill(`no result after ${limits.timeoutMs / 1000} seconds`), limits.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limits.maxOutputBytes) kill(`more than ${limits.maxOutputBytes} bytes of output`);
      else hash.update(chunk);
    });
    child.on("error", (error) => { clearTimeout(timer); resolve({ ok: false, reason: error.message }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (failure === undefined && code !== 0) failure = signal ? `killed by ${signal}` : `exit code ${code}`;
      resolve(failure === undefined ? { ok: true, hash: hash.digest("hex") } : { ok: false, reason: failure });
    });
  });
}

/** Run the pre-check under bash enforcement. Never throws. */
export const runCronPrecheck: CronPrecheckRunner = async (command, cwd, ctx, limits = PRECHECK_LIMITS) => {
  try {
    if (typeof ctx?.isProjectTrusted === "function" && ctx.isProjectTrusted() !== true) return { ok: false, reason: "project is not trusted" };
    const decision = await evaluateBashTwoStage({
      command,
      rawToolInput: { command },
      cwd,
      hasTimeout: true,
      isSubagentChild: true,
      agentName: "worker",
      ctxModelId: ctx?.model?.id,
      sessionId: ctx?.sessionManager?.getSessionId?.() ?? null,
      ui: null,
      // The static checks: a pre-check exists to avoid model calls, including the decision model's.
      decisionOptions: { config: { enabled: false } },
    });
    if (decision.action === "block") return { ok: false, reason: `blocked: ${decision.reason}` };
    const effective = decision.modifiedCommand ?? command;
    // The user's own block rules, which a worker's call meets in the `tool_call` hook.
    const blockRules = loadEnforcedEntries(cwd, ctx?.sessionManager?.getSessionId?.()).filter((entry) => entry.action === "block");
    const rule = matchBashCommand(blockRules, command)[0]?.rule ?? matchBashCommand(blockRules, effective)[0]?.rule;
    if (rule) return { ok: false, reason: `blocked: ${rule.text}` };
    const denied = await evaluateToolPermissions({ toolName: "bash", input: { command: effective }, cwd, ui: undefined });
    if (denied) return { ok: false, reason: `blocked: ${denied.reason}` };
    return await execute(effective, cwd, limits);
  } catch (error: any) {
    log.warn("cron_precheck_failed", error);
    return { ok: false, reason: error?.message || String(error) };
  }
};
