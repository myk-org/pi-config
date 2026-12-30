/**
 * Async subagent runner — spawned as a detached process.
 * Reads config from a JSON file, runs pi in print mode,
 * writes status + result files for the parent to poll.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { getSetting } from "./project-settings.js";
import { formatHostForUrl, parseBindAddress, resolveLocalProbeHost } from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";
import {
  formatModelRef,
  JOB_MODEL_FALLBACK_ENV,
  JobAttemptWatch,
  withFallbackModelArgs,
  type JobFallbackModel,
  type ModelFallbackNote,
} from "../shared/model-fallback.js";
import { publishedWsHubClient } from "../shared/session-bridge.js";
import { DEFAULT_PI_WS_PORT } from "../shared/ws-hub-protocol.js";
import { isProcessAlive } from "./async-kill-signal.js";
import { extractAsyncFallbackOutput } from "./async-status-parse.js";
import { commandOutputPath, runShellCommand } from "./background-command.js";
import { archiveReviewerOutput } from "./reviewer-output-archive.js";
import { createSecretVault } from "./secret-obfuscation.js";
import { createModelUsageAccumulator } from "./usage-recording.js";
import { hubEventLine, openHubEventsFile, workersConnectToHub } from "./worker-jobs-report.js";

const log = createLogger("async_agents");

export function resolvePiWsClientUrl(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicitUrl = env.PI_WS_URL?.trim();
  // A worker registers on `/ws/client`: it never says hello on `/ws/peer`, so the hub drops its events there.
  if (explicitUrl) return explicitUrl.replace(/\/ws\/peer\/?(?=$|[?#])/, "/ws/client");
  const envHost = env.PI_WS_HOST?.trim() || "";
  const envPort = Number(env.PI_WS_PORT);
  const envBind = parseBindAddress(env.PI_WS_BIND);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    const host = envHost || resolveLocalProbeHost(envBind ?? "127.0.0.1");
    return `ws://${formatHostForUrl(host)}:${envPort}/ws/client`;
  }
  const lockPath = env.PI_WS_LOCKFILE?.trim() || path.join(os.homedir(), ".pi", "pi-ws-server.lock");
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const lockPort = Number(raw?.port);
    if (Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535) {
      const host = envHost || resolveLocalProbeHost(parseBindAddress(raw?.bind) ?? "127.0.0.1");
      return `ws://${formatHostForUrl(host)}:${lockPort}/ws/client`;
    }
  } catch { /* fall back to settings/default */ }
  const settingPort = Number(getSetting(cwd, "pi_ws_port"));
  const port = Number.isInteger(settingPort) && settingPort > 0 && settingPort <= 65535 ? settingPort : DEFAULT_PI_WS_PORT;
  const settingBind = parseBindAddress(getSetting(cwd, "pi_ws_bind"));
  const host = envHost || resolveLocalProbeHost(settingBind ?? "127.0.0.1");
  return `ws://${formatHostForUrl(host)}:${port}/ws/client`;
}

export function resolveAsyncRunnerSessionId(
  config: Pick<RunConfig, "piSessionId" | "sessionId">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromPiSession = typeof config.piSessionId === "string" ? config.piSessionId.trim() : "";
  if (fromPiSession) return fromPiSession;
  const fromEnv = (env.PI_PIDASH_PARENT_SESSION_ID || "").trim();
  if (fromEnv) return fromEnv;
  const fromHub = publishedWsHubClient()?.getSessionId()?.trim() || "";
  if (fromHub) return fromHub;
  const fallback = typeof config.sessionId === "string" ? config.sessionId.trim() : "";
  return fallback || undefined;
}

interface RunConfig {
  id: string;
  name?: string;
  agent: string;
  mode?: "async" | "sync";
  task: string;
  cwd: string;
  taskId?: string | null;
  startedAt?: number;
  model?: string;
  contextWindow?: number;
  tools?: string[];
  systemPrompt?: string;
  resultPath: string;
  reviewerOutputPath?: string;
  workerDir: string;
  sessionId?: string;
  piSessionId?: string | null;
  piCommand: string;
  piArgs: string[];
  /** Run this shell command instead of a Pi agent. */
  command?: string;
  /** Pid of the Pi that waits for the command. */
  parentPid?: number;
  /** Provider of `model`, for the fallback note. */
  provider?: string;
  /** Models to start the job on, in order, when its own model does not work (#2107). */
  fallbackModels?: JobFallbackModel[];
  /** How long the job may stay without output before the next model is tried (0 = no limit). */
  firstResponseTimeoutMs?: number;
}

interface StatusPayload {
  runId: string;
  state: "queued" | "running" | "complete" | "failed";
  agent: string;
  task: string;
  startedAt: number;
  endedAt?: number;
  lastUpdate: number;
  pid: number;
  childPid?: number;
  cwd: string;
  exitCode?: number | null;
  error?: string;
  tool?: string;
  outputLines: number;
}

function writeJson(filePath: string, data: object): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmp, filePath);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function stopChild(proc: ChildProcess): void {
  proc.kill("SIGTERM");
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  }, 5000).unref();
}

async function run(config: RunConfig): Promise<void> {
  const statusPath = path.join(config.workerDir, "status.json");
  const outputPath = path.join(config.workerDir, "output.log");
  const startedAt = typeof config.startedAt === "number" && Number.isFinite(config.startedAt)
    ? config.startedAt
    : Date.now();

  const status: StatusPayload = {
    runId: config.id,
    state: "running",
    agent: config.agent,
    task: config.task.slice(0, 200),
    startedAt,
    lastUpdate: startedAt,
    pid: process.pid,
    cwd: config.cwd,
    outputLines: 0,
  };
  writeJson(statusPath, status);
  let lastUsage: any = null;
  const usageAcc = createModelUsageAccumulator();

  const outputStream = fs.createWriteStream(outputPath, { flags: "w", mode: 0o600 });

  // Stream async worker events to pi-ws-server /ws/client, or through the Pi that started this worker
  const reportsThroughPi = !workersConnectToHub(config.cwd);
  let hubEvents: ReturnType<typeof openHubEventsFile> | null = null;
  // Only the live view needs this file, so the job goes on without it
  const tryHubEvents = (action: () => void): void => {
    try {
      action();
    } catch (e: any) {
      hubEvents = null;
      log.warn("async_hub_events_write_failed", { id: config.id, error: e?.message ?? String(e) });
    }
  };
  if (reportsThroughPi) tryHubEvents(() => { hubEvents = openHubEventsFile(config.workerDir); });
  const runtimeSessionId = resolveAsyncRunnerSessionId(config);
  let wsHubConn: any = null;
  const sendRuntimeAsyncEvent = (event: "async.register" | "async.event" | "async.complete", payload: Record<string, unknown>): void => {
    if (reportsThroughPi) {
      const line = event === "async.event" ? hubEventLine(payload.event) : null;
      if (line) tryHubEvents(() => hubEvents?.write(line));
      return;
    }
    if (wsHubConn?.readyState !== 1) return;
    try {
      wsHubConn.send(JSON.stringify({
        type: "event",
        domain: "runtime",
        event,
        ...(runtimeSessionId ? { sessionId: runtimeSessionId } : {}),
        payload,
        ts: new Date().toISOString(),
      }));
    } catch (e: any) {
      log.debug("async_ws_send_failed", { event, id: config.id, error: e?.message ?? String(e) });
    }
  };
  if (!reportsThroughPi) try {
    const piWsUrl = resolvePiWsClientUrl(config.cwd);
    const _require = createRequire(import.meta.url);
    const WebSocket = _require("ws");
    const token = process.env.PI_WS_TOKEN?.trim();
    const wsOpts = token ? { headers: { Authorization: `Bearer ${token}` } } : undefined;
    wsHubConn = new WebSocket(piWsUrl, wsOpts);
    wsHubConn.on("open", () => {
      log.debug("async_ws_connected", { id: config.id, url: piWsUrl });
      sendRuntimeAsyncEvent("async.register", {
        id: config.id,
        name: config.name || config.agent,
        agent: config.agent,
        mode: config.mode === "sync" ? "sync" : "async",
        task: config.task.slice(0, 200),
        cwd: config.cwd,
        sessionId: runtimeSessionId,
        piSessionId: config.piSessionId ?? null,
        taskId: config.taskId ?? null,
        startedAt,
      });
    });
    wsHubConn.on("error", (e: any) => {
      log.debug("async_ws_error", { id: config.id, error: e?.message ?? String(e) });
    });
  } catch (e: any) {
    log.warn("async_ws_init_failed", { id: config.id, error: e?.message ?? String(e) });
  }

  let lineCount = 0;
  let finalOutput = "";
  let lastStopReason: string | undefined;
  let lastErrorMessage: string | undefined;
  // Keep a small tail for fallback when no message_end is found
  const MAX_TAIL = 4000;
  let stdoutTail = "";
  // Buffer for incomplete lines across chunk boundaries
  let lineBuf = "";

  const fallbackModels = [...(config.fallbackModels ?? [])];
  let activeArgs = config.piArgs;
  let activeModel = config.model;
  let modelFallback: ModelFallbackNote | undefined;

  const processStreamEvent = (ev: any): void => {
    usageAcc.addEvent(ev, { model: activeModel });
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      for (const p of ev.message.content || []) {
        if (p.type === "text" && typeof p.text === "string") finalOutput = p.text;
      }
      if (ev.message.usage) {
        lastUsage = ev.message.usage;
      }
      const stopReason = typeof ev.message.stopReason === "string" ? ev.message.stopReason : undefined;
      if (stopReason === "error" || stopReason === "aborted") {
        lastStopReason = stopReason;
        lastErrorMessage =
          typeof ev.message.errorMessage === "string" && ev.message.errorMessage.trim()
            ? ev.message.errorMessage.trim()
            : undefined;
      } else {
        // Subsequent non-error assistant message_end supersedes any earlier retry error.
        lastStopReason = stopReason;
        lastErrorMessage = undefined;
      }
    } else if (ev.type === "auto_retry_end" && ev.success === false) {
      if (lastStopReason !== "aborted") lastStopReason = "error";
      if (typeof ev.finalError === "string" && ev.finalError.trim()) {
        lastErrorMessage = ev.finalError.trim();
      }
    }
  };

  const runAttempt = (watch: JobAttemptWatch, attempt: { proc?: ChildProcess; stderr: string }) =>
    new Promise<number | null>((resolve) => {
    const proc = spawn(config.piCommand, activeArgs, {
      cwd: config.cwd,
      env: { ...process.env, PI_MODEL: activeModel },
      stdio: ["ignore", "pipe", "pipe"],
    });

    attempt.proc = proc;

    // Store child PID in status file so kill paths can find it
    if (proc.pid) {
      status.childPid = proc.pid;
      writeJson(statusPath, status);
    }

    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      outputStream.write(text);

      // Keep only the last MAX_TAIL chars for fallback
      stdoutTail += text;
      if (stdoutTail.length > MAX_TAIL * 2) {
        stdoutTail = stdoutTail.slice(-MAX_TAIL);
      }

      // Buffer partial lines across chunk boundaries
      lineBuf += text;
      const lines = lineBuf.split("\n");
      // Last element is incomplete (no trailing newline) — keep in buffer
      lineBuf = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lineCount++;

        try {
          const ev = JSON.parse(trimmed);

          if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
            status.tool = ev.toolName;
            status.lastUpdate = Date.now();
            status.outputLines = lineCount;
            writeJson(statusPath, status);
          } else if (ev.type === "tool_execution_end" && status.tool) {
            delete status.tool;
            status.lastUpdate = Date.now();
            status.outputLines = lineCount;
            writeJson(statusPath, status);
          }

          // Extract final output, usage, and terminal error state from stream events inline
          watch.observe(ev);
          processStreamEvent(ev);

          // Forward events to pi-ws-server
          sendRuntimeAsyncEvent("async.event", { id: config.id, event: ev });
        } catch (e: any) { log.warn(`event processing skipped: ${e?.message || e}`); }
      }

      // Update status periodically (every ~10 lines)
      if (lineCount % 10 === 0) {
        status.lastUpdate = Date.now();
        status.outputLines = lineCount;
        writeJson(statusPath, status);
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      attempt.stderr = (attempt.stderr + text).slice(-MAX_TAIL);
      outputStream.write(text);
    });

    proc.on("close", (code) => {
      // Process any remaining buffered line
      if (lineBuf.trim()) {
        try {
          const ev = JSON.parse(lineBuf.trim());
          watch.observe(ev);
          processStreamEvent(ev);
          sendRuntimeAsyncEvent("async.event", { id: config.id, event: ev });
        } catch (e: any) { log.error(`final line parse failed: ${e?.message || e}`); }
      }
      lineBuf = "";
      resolve(code);
    });

    proc.on("error", (err) => {
      status.error = err.message;
      resolve(1);
    });
  });

  let exitCode: number | null = null;
  if (config.command !== undefined) {
    const vault = getSetting(config.cwd, "secret_obfuscation") ? createSecretVault({ cwd: config.cwd }) : undefined;
    const result = await runShellCommand({
      command: config.command,
      cwd: config.cwd,
      outputPath: commandOutputPath(config.workerDir),
      parentPid: config.parentPid,
      onSpawn: (pid) => {
        status.childPid = pid;
        writeJson(statusPath, status);
      },
      // The live views, the kill path and PiDash read a job's log as agent events.
      onText: (text) => {
        const ev = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } };
        outputStream.write(`${JSON.stringify(ev)}\n`);
        lineCount++;
        sendRuntimeAsyncEvent("async.event", { id: config.id, event: ev });
      },
      redact: vault && ((text) => vault.obfuscateText(text)),
    }, {
      spawn,
      isAlive: isProcessAlive,
      kill: (pid, signal) => { process.kill(pid, signal); },
      openLog: (file) => fs.createWriteStream(file, { flags: "w", mode: 0o600 }),
    });
    exitCode = result.exitCode;
    finalOutput = result.output;
  }
  while (config.command === undefined) {
    const attempt: { proc?: ChildProcess; stderr: string } = { stderr: "" };
    const next = fallbackModels[0];
    const watch = new JobAttemptWatch({
      timeoutMs: next ? config.firstResponseTimeoutMs ?? 0 : 0,
      onSilent: () => { if (attempt.proc) stopChild(attempt.proc); },
    });
    exitCode = await runAttempt(watch, attempt);
    watch.dispose();
    const reason = next && watch.fallbackReason({
      exitCode,
      stopReason: lastStopReason,
      errorMessage: lastErrorMessage,
      stderr: attempt.stderr,
    });
    if (!next || !reason) break;
    fallbackModels.shift();
    const from = modelFallback?.to ?? formatModelRef({ provider: config.provider, model: config.model });
    const to = formatModelRef(next);
    log.warn("job_model_fallback", { id: config.id, agent: config.agent, from, to, reason });
    modelFallback = {
      from: modelFallback?.from ?? from,
      to,
      reason: modelFallback ? `${modelFallback.reason}; ${from}: ${reason}` : reason,
    };
    outputStream.write(`\n[model fallback] ${from} -> ${to}: ${reason}\n`);
    activeArgs = withFallbackModelArgs(activeArgs, next);
    activeModel = next.model;
    usageAcc.startAttempt();
    finalOutput = "";
    lastStopReason = undefined;
    lastErrorMessage = undefined;
    lastUsage = null;
    stdoutTail = "";
    delete status.tool;
  }


  let effectiveExitCode = exitCode;
  let terminalFailure = lastStopReason === "error" || lastStopReason === "aborted";
  let terminalErrorDetail = terminalFailure
    ? (lastErrorMessage || `Assistant terminated with stopReason=${lastStopReason}`)
    : undefined;
  let succeeded = effectiveExitCode === 0 && !terminalFailure;

  // For code reviewers: validate output is JSON, retry if not (before finalizing status/PiDash)
  if (config.agent.startsWith("code-reviewer-") && succeeded) {
    let validJson = false;
    // Extract only assistant text deltas so tool/agent annotations do not corrupt valid JSON.
    let retryOutput = finalOutput || extractAsyncFallbackOutput(stdoutTail, 2000, { textOnly: true });
    let jsonRetryCount = 0;
    while (!validJson) {
      jsonRetryCount++;
      try {
        let cleaned = retryOutput.trim();
        if (cleaned.startsWith("```")) {
          cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
        }
        const parsed = JSON.parse(cleaned);
        if (parsed && Array.isArray(parsed.findings)) {
          validJson = true;
          finalOutput = cleaned; // Use the cleaned JSON as final output
        }
      } catch { /* not valid JSON */ }

      if (!validJson) {
        // After 3 retries, stop and let the user decide
        if (jsonRetryCount >= 3) {
          finalOutput = JSON.stringify({
            findings: [{
              severity: "CRITICAL",
              file: "<reviewer-output>",
              line: 0,
              description: `Reviewer ${config.agent} failed to return valid JSON after ${jsonRetryCount} attempts. Raw output included in this result. User action required.`,
              suggestion: "Re-run the reviewer or check the agent prompt.",
            }],
            _jsonRetryExhausted: true,
            _rawOutput: retryOutput.slice(0, 1000),
          });
          break;
        }
        // Re-run with same session, asking for JSON
        const retryArgs = activeArgs.slice(0, -1); // Remove the last arg (the task)
        retryArgs.push("Your output is not valid JSON. Return ONLY a raw JSON object: {\"findings\": [...]}. No markdown fences, no text before or after.");
        let retryStopReason: string | undefined;
        let retryErrorMessage: string | undefined;
        let retrySpawnError: string | undefined;
        const retryCode = await new Promise<number | null>((resolve) => {
          const retryProc = spawn(config.piCommand, retryArgs, {
            cwd: config.cwd,
            // Nobody supervises this run's model, so the child keeps its own failover.
            env: { ...process.env, PI_MODEL: activeModel, [JOB_MODEL_FALLBACK_ENV]: undefined },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let retryBuf = "";
          retryProc.stdout.on("data", (chunk: Buffer) => {
            retryBuf += chunk.toString();
            outputStream.write(chunk.toString());
          });
          retryProc.stderr.on("data", (chunk: Buffer) => {
            outputStream.write(chunk.toString());
          });
          retryProc.on("close", (code) => {
            // Extract final output and terminal error state from the retry
            for (const line of retryBuf.split("\n")) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const ev = JSON.parse(trimmed);
                usageAcc.addEvent(ev, { model: activeModel });
                if (ev.type === "message_end" && ev.message?.role === "assistant") {
                  for (const p of ev.message.content || []) {
                    if (p.type === "text" && typeof p.text === "string") retryOutput = p.text;
                  }
                  if (ev.message.usage) {
                    lastUsage = ev.message.usage;
                  }
                  const stopReason = typeof ev.message.stopReason === "string" ? ev.message.stopReason : undefined;
                  if (stopReason === "error" || stopReason === "aborted") {
                    retryStopReason = stopReason;
                    retryErrorMessage =
                      typeof ev.message.errorMessage === "string" && ev.message.errorMessage.trim()
                        ? ev.message.errorMessage.trim()
                        : undefined;
                  } else {
                    retryStopReason = stopReason;
                    retryErrorMessage = undefined;
                  }
                } else if (ev.type === "auto_retry_end" && ev.success === false) {
                  if (retryStopReason !== "aborted") retryStopReason = "error";
                  if (typeof ev.finalError === "string" && ev.finalError.trim()) {
                    retryErrorMessage = ev.finalError.trim();
                  }
                }
                sendRuntimeAsyncEvent("async.event", { id: config.id, event: ev });
              } catch { /* skip */ }
            }
            resolve(code);
          });
          retryProc.on("error", (err) => {
            retrySpawnError = err.message;
            resolve(1);
          });
        });
        const retryFailedByStop = retryStopReason === "error" || retryStopReason === "aborted";
        if (retryCode !== 0 || retryFailedByStop) {
          if (retryCode !== 0) effectiveExitCode = retryCode;
          lastStopReason = retryStopReason ?? (retryCode !== 0 ? "error" : lastStopReason);
          lastErrorMessage =
            retryErrorMessage ||
            retrySpawnError ||
            (retryCode !== 0 ? `Reviewer JSON retry exited with code ${retryCode}` : undefined);
          terminalFailure = true;
          terminalErrorDetail = lastErrorMessage || `Assistant terminated with stopReason=${lastStopReason ?? "error"}`;
          succeeded = false;
          break;
        }
      }
    }
  }

  const finalEndedAt = Date.now();

  if (terminalFailure) {
    log.error("async_terminal_stop_error", {
      id: config.id,
      agent: config.agent,
      exitCode: effectiveExitCode,
      stopReason: lastStopReason,
      error: terminalErrorDetail,
    });
  }

  // Write final status
  delete status.tool;
  status.state = succeeded ? "complete" : "failed";
  if (terminalErrorDetail && !status.error) {
    status.error = terminalErrorDetail;
  }
  status.endedAt = finalEndedAt;
  status.lastUpdate = finalEndedAt;
  status.exitCode = effectiveExitCode;
  status.outputLines = lineCount;
  writeJson(statusPath, status);

  // Notify pi-ws-server of completion and close
  if (wsHubConn?.readyState === 1) {
    sendRuntimeAsyncEvent("async.complete", {
      id: config.id,
      success: succeeded,
      ...(terminalErrorDetail ? { error: terminalErrorDetail } : {}),
    });
    try { wsHubConn.close(); } catch {}
  }

  // End the output stream after all retries are done
  await new Promise<void>((resolve, reject) => {
    outputStream.once("error", reject);
    outputStream.end(resolve);
  });
  if (config.reviewerOutputPath && config.agent.startsWith("code-reviewer-")) {
    try {
      archiveReviewerOutput(outputPath, config.reviewerOutputPath);
      log.info("archived_reviewer_output", { agent: config.agent, outputPath: config.reviewerOutputPath });
    } catch (err) {
      log.error("archive_reviewer_output_failed", err);
    }
  }

  // Write result for the watcher to pick up
  const baseOutput = finalOutput || extractAsyncFallbackOutput(stdoutTail);
  let resolvedOutput = baseOutput;
  if (terminalFailure && terminalErrorDetail) {
    const collapsedDetail = terminalErrorDetail.replace(/\s+/g, " ").trim();
    const alreadySurfaced =
      resolvedOutput.includes(terminalErrorDetail) ||
      (collapsedDetail.length > 0 && resolvedOutput.includes(collapsedDetail));
    if (!resolvedOutput) {
      resolvedOutput = `✗ Error: ${terminalErrorDetail}`;
    } else if (!alreadySurfaced) {
      resolvedOutput = `${resolvedOutput}\n\n✗ Error: ${terminalErrorDetail}`;
    }
  }
  if (!finalOutput && resolvedOutput) {
    log.debug("async_fallback_output_extracted", { id: config.id, rawLen: stdoutTail.length, outLen: resolvedOutput.length });
  }
  writeJson(config.resultPath, {
    id: config.id,
    agent: config.agent,
    task: config.task,
    success: succeeded,
    ...(terminalErrorDetail ? { error: terminalErrorDetail } : {}),
    ...(lastStopReason ? { stopReason: lastStopReason } : {}),
    output: resolvedOutput,
    exitCode: effectiveExitCode,
    startedAt,
    endedAt: finalEndedAt,
    durationMs: finalEndedAt - startedAt,
    cwd: config.cwd,
    sessionId: config.sessionId,
    workerDir: config.workerDir,
    lastUsage: lastUsage || null,
    usageRecords: usageAcc.toRecords(),
    contextWindow: config.contextWindow || 0,
    ...(modelFallback ? { modelFallback } : {}),
  });
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

// Entry point
if (isDirectExecution()) {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error("Usage: async-runner.ts <config.json>");
    process.exit(1);
  }

  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as RunConfig;
    try { fs.unlinkSync(configPath); } catch {}
    run(config).catch((err) => {
      console.error("Async runner error:", err);
      process.exit(1);
    });
  } catch (err) {
    console.error("Failed to read config:", err);
    process.exit(1);
  }
}
