/**
 * #1865 — Regression tests for async-runner terminal stopReason=error/aborted handling,
 * retry-then-success recovery, PiDash WS completion payload, and async-agents task non-completion.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.ts";
import {
  resolveAsyncRunnerSessionId,
  resolvePiWsClientUrl,
} from "../../../extensions/orchestrator/async-runner.ts";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.ts";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.ts";
import { fakeAgent, fakeSpawnProcess } from "../helpers/fake-async-runtime.ts";
import { withIsolatedHome } from "../helpers/isolated-env.ts";
import { withSubagentChildEnv } from "../helpers/subagent-env.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const RUNNER_PATH = resolve("extensions/orchestrator/async-runner.ts");
const tempDirs: string[] = [];
let restoreHome: (() => void) | undefined;

before(() => {
  const homeDir = makeTempDir("async-runner-err-home-");
  tempDirs.push(homeDir);
  restoreHome = withIsolatedHome(homeDir);
  setGlobalSessionId("async-runner-error-status-test");
});

after(() => {
  restoreHome?.();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface RunnerOutcome {
  exitCode: number | null;
  stderr: string;
  status: any;
  result: any;
  wsMessages: any[];
  hubEvents: string | null;
}

async function runAsyncRunnerScenario(opts: {
  id: string;
  agent?: string;
  lines: string[];
  trailingLineNoNewline?: string;
  childExitCode?: number;
  withPidashWs?: boolean;
  spawnCounterFile?: string;
  env?: Record<string, string>;
}): Promise<RunnerOutcome> {
  const root = makeTempDir(`async-runner-${opts.id}-`);
  tempDirs.push(root);
  const workerDir = join(root, "worker");
  const resultPath = join(root, "results", `${opts.id}.json`);
  const configPath = join(root, "config.json");
  mkdirSync(workerDir, { recursive: true });

  const wsMessages: any[] = [];
  let wss: any = null;
  let wsPort = 1; // closed port when WS capture is disabled
  if (opts.withPidashWs) {
    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => wss.once("listening", res));
    wsPort = (wss.address() as { port: number }).port;
    wss.on("connection", (ws: any) => {
      ws.on("message", (buf: Buffer) => {
        try { wsMessages.push(JSON.parse(buf.toString("utf8"))); } catch { /* ignore */ }
      });
    });
  }

  // Child mock script: wait briefly when WS capture is enabled so async-runner's ws open fires first,
  // optionally increment a spawn counter file, then emit JSONL stdout lines and exit with childExitCode.
  const childScript = `
    const fs = require("node:fs");
    const lines = ${JSON.stringify(opts.lines)};
    const trailing = ${JSON.stringify(opts.trailingLineNoNewline ?? null)};
    const counterFile = ${JSON.stringify(opts.spawnCounterFile ?? null)};
    if (counterFile) {
      const prev = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) || 0 : 0;
      fs.writeFileSync(counterFile, String(prev + 1), "utf8");
    }
    const emit = () => {
      for (const l of lines) process.stdout.write(l + "\\n");
      if (trailing !== null) process.stdout.write(trailing);
      process.exit(${opts.childExitCode ?? 0});
    };
    setTimeout(emit, ${opts.withPidashWs ? 120 : 10});
  `;

  writeFileSync(configPath, JSON.stringify({
    id: opts.id,
    name: opts.id,
    agent: opts.agent ?? "worker",
    task: "test task",
    cwd: root,
    sessionId: "sess-test",
    resultPath,
    workerDir,
    piCommand: process.execPath,
    piArgs: ["-e", childScript, "dummy-task-arg"],
  }), "utf8");

  let stderr = "";
  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, ["--import", "tsx", RUNNER_PATH, configPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_WS_PORT: String(wsPort),
        ...opts.env,
      },
    });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", rejectExit);
    child.on("close", (code) => resolveExit(code));
  });

  if (wss) {
    await new Promise<void>((res) => setTimeout(res, 40));
    await new Promise<void>((res) => wss.close(() => res()));
  }

  assert.equal(exitCode, 0, `async-runner exited ${exitCode}: ${stderr}`);

  return {
    exitCode,
    stderr,
    status: JSON.parse(readFileSync(join(workerDir, "status.json"), "utf8")),
    result: JSON.parse(readFileSync(resultPath, "utf8")),
    wsMessages,
    hubEvents: existsSync(join(workerDir, "hub-events.jsonl")) ? readFileSync(join(workerDir, "hub-events.jsonl"), "utf8") : null,
  };
}

async function eventually(pred: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pred(), "condition not met before timeout");
}

describe("async-runner terminal stopReason error/aborted handling (#1865)", () => {
  it("marks exit-0 stopReason=error (502 after retries) as failed, surfaces errorMessage, and sends PiDash success=false", async () => {
    const out = await runAsyncRunnerScenario({
      id: "err-502",
      withPidashWs: true,
      lines: [
        JSON.stringify({
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: "502 Bad Gateway: BadGatewayError",
        }),
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "502 Bad Gateway: BadGatewayError",
          },
        }),
        JSON.stringify({
          type: "auto_retry_end",
          success: false,
          attempt: 3,
          finalError: "502 Bad Gateway: BadGatewayError",
        }),
        JSON.stringify({ type: "agent_end", messages: [] }),
      ],
    });

    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.status.state, "failed");
    assert.equal(out.status.exitCode, 0);
    assert.equal(out.status.error, "502 Bad Gateway: BadGatewayError");

    assert.equal(out.result.success, false);
    assert.equal(out.result.exitCode, 0);
    assert.equal(out.result.stopReason, "error");
    assert.equal(out.result.error, "502 Bad Gateway: BadGatewayError");
    assert.match(out.result.output, /⟳ Retry 1\/3: 502 Bad Gateway: BadGatewayError/);
    assert.match(out.result.output, /✗ Error: 502 Bad Gateway: BadGatewayError/);
    assert.match(out.result.output, /✗ Retry failed after 3 attempts: 502 Bad Gateway: BadGatewayError/);

    const completeMsg = out.wsMessages.find((m) => m.type === "event" && m.domain === "runtime" && m.event === "async.complete")?.payload;
    assert.ok(completeMsg, "expected runtime async.complete WS message");
    assert.equal(completeMsg.success, false);
    assert.equal(completeMsg.error, "502 Bad Gateway: BadGatewayError");
    assert.ok(
      out.wsMessages.some((m) => m.type === "event" && m.domain === "runtime" && m.event === "async.event" && m.payload?.event?.type === "auto_retry_start"),
      "expected auto_retry_start forwarded to pi-ws-server",
    );
  });

  it("recovers cleanly to complete when an earlier retry error is followed by a non-error assistant message_end", async () => {
    const out = await runAsyncRunnerScenario({
      id: "retry-recover",
      withPidashWs: true,
      lines: [
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" },
        }),
        JSON.stringify({
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: "529 overloaded",
        }),
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "All checks passed after retry." }],
            stopReason: "stop",
          },
        }),
        JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 }),
        JSON.stringify({ type: "agent_end", messages: [] }),
      ],
    });

    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.status.state, "complete");
    assert.equal(out.status.error, undefined);
    assert.equal(out.result.success, true);
    assert.equal(out.result.error, undefined);
    assert.equal(out.result.output, "All checks passed after retry.");

    const completeMsg = out.wsMessages.find((m) => m.type === "event" && m.domain === "runtime" && m.event === "async.complete")?.payload;
    assert.ok(completeMsg);
    assert.equal(completeMsg.success, true);
    assert.equal(completeMsg.error, undefined);
  });

  it("marks exit-0 stopReason=aborted (even without errorMessage) as failed and handles trailing lineBuf", async () => {
    const out = await runAsyncRunnerScenario({
      id: "aborted-tail",
      lines: [],
      trailingLineNoNewline: JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "aborted" },
      }),
    });

    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.status.state, "failed");
    assert.equal(out.status.error, "Assistant terminated with stopReason=aborted");
    assert.equal(out.result.success, false);
    assert.equal(out.result.stopReason, "aborted");
    assert.match(out.result.output, /aborted/i);
  });

  it("appends terminal error onto earlier turn output when a later turn fails with stopReason=error", async () => {
    const out = await runAsyncRunnerScenario({
      id: "multi-turn-err",
      lines: [
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Step 1 complete." }],
            stopReason: "toolUse",
          },
        }),
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "502 Bad Gateway",
          },
        }),
      ],
    });

    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.status.state, "failed");
    assert.equal(out.result.success, false);
    assert.match(out.result.output, /Step 1 complete\./);
    assert.match(out.result.output, /✗ Error: 502 Bad Gateway/);
  });

  it("skips code-reviewer JSON retry loop when reviewer exits 0 with terminal stopReason=error", async () => {
    const counterDir = makeTempDir("async-runner-counter-");
    tempDirs.push(counterDir);
    const counterFile = join(counterDir, "spawns.txt");

    const out = await runAsyncRunnerScenario({
      id: "reviewer-502",
      agent: "code-reviewer-quality",
      spawnCounterFile: counterFile,
      lines: [
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "502 Bad Gateway",
          },
        }),
        JSON.stringify({ type: "agent_end", messages: [] }),
      ],
    });

    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.status.state, "failed");
    assert.equal(out.result.success, false);
    assert.equal(Number(readFileSync(counterFile, "utf8")), 1, "should not spawn JSON validation retries on terminal error");
    assert.ok(!out.result.output.includes("_jsonRetryExhausted"));
    assert.match(out.result.output, /502 Bad Gateway/);
  });

  it("marks reviewer run failed when initial non-JSON triggers a JSON retry that exits 0 with stopReason=error", async () => {
    const root = makeTempDir("async-runner-reviewer-retry-err-");
    tempDirs.push(root);
    const workerDir = join(root, "worker");
    const resultPath = join(root, "results", "reviewer-retry-err.json");
    const configPath = join(root, "config.json");
    const counterFile = join(root, "spawns.txt");
    mkdirSync(workerDir, { recursive: true });

    const wsMessages: any[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => wss.once("listening", res));
    const wsPort = (wss.address() as { port: number }).port;
    wss.on("connection", (ws: any) => {
      ws.on("message", (buf: Buffer) => {
        try { wsMessages.push(JSON.parse(buf.toString("utf8"))); } catch { /* ignore */ }
      });
    });

    // Spawn 1 returns non-JSON text with stopReason=stop (triggers JSON retry);
    // Spawn 2 (the JSON retry) exits 0 with stopReason=error and failed auto_retry_end.
    const childScript = `
      const fs = require("node:fs");
      const counterFile = ${JSON.stringify(counterFile)};
      const n = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) || 0 : 0) + 1;
      fs.writeFileSync(counterFile, String(n), "utf8");
      setTimeout(() => {
        if (n === 1) {
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: "Not valid JSON prose" }], stopReason: "stop" }
          }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503 Service Unavailable" }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "auto_retry_end",
            success: false,
            attempt: 2,
            finalError: "503 Service Unavailable"
          }) + "\\n");
        }
        process.exit(0);
      }, 120);
    `;

    writeFileSync(configPath, JSON.stringify({
      id: "reviewer-retry-err",
      name: "reviewer-retry-err",
      agent: "code-reviewer-quality",
      task: "review diff",
      cwd: root,
      sessionId: "sess-test",
      resultPath,
      workerDir,
      piCommand: process.execPath,
      piArgs: ["-e", childScript, "dummy-task-arg"],
    }), "utf8");

    let stderr = "";
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ["--import", "tsx", RUNNER_PATH, configPath], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_WS_PORT: String(wsPort) },
      });
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.on("error", rejectExit);
      child.on("close", (code) => resolveExit(code));
    });

    await new Promise<void>((res) => setTimeout(res, 40));
    await new Promise<void>((res) => wss.close(() => res()));

    assert.equal(exitCode, 0, stderr);
    assert.equal(Number(readFileSync(counterFile, "utf8")), 2);

    const status = JSON.parse(readFileSync(join(workerDir, "status.json"), "utf8"));
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.equal(status.state, "failed");
    assert.equal(status.error, "503 Service Unavailable");
    assert.equal(result.success, false);
    assert.equal(result.stopReason, "error");
    assert.equal(result.error, "503 Service Unavailable");
    assert.match(result.output, /503 Service Unavailable/);

    const completeMsg = wsMessages.find((m) => m.type === "event" && m.domain === "runtime" && m.event === "async.complete")?.payload;
    assert.ok(completeMsg, "expected runtime async.complete after reviewer retry finished");
    assert.equal(completeMsg.success, false);
    assert.equal(completeMsg.error, "503 Service Unavailable");
  });
});

describe("async-agents task non-completion on failed exit-0 stopReason=error result (#1865)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it("does not auto-complete linked taskId and delivers ❌ failed message with provider error", async () => {
    const cwd = makeTempDir("async-task-fail-");
    tempDirs.push(cwd);
    const prevTasks = process.env.PI_TASKS;
    const prevSetInterval = global.setInterval;
    const handlers = new Map<string, Array<(e: unknown, c: any) => void>>();
    const messages: any[] = [];
    let poller: (() => void) | undefined;
    global.setInterval = ((fn: () => void) => {
      poller = fn;
      return { unref() {}, [Symbol.toPrimitive]: () => 0 };
    }) as typeof setInterval;

    const pi = {
      on(event: string, h: (e: unknown, c: any) => void) {
        handlers.set(event, [...(handlers.get(event) ?? []), h]);
      },
      registerCommand() {},
      registerTool() {},
      registerMessageRenderer() {},
      sendMessage(m: any) { messages.push(m); },
      events: new EventEmitter(),
    };

    let api!: ReturnType<typeof registerAsyncAgents>;
    withSubagentChildEnv(undefined, () => {
      api = registerAsyncAgents(pi as any, () => {}, {
        spawnProcess: fakeSpawnProcess(),
        discoverAgents: () => ({ agents: [fakeAgent("worker")] }),
        coalesceWindowMs: 0,
      });
    });

    cleanups.push(() => {
      for (const h of handlers.get("session_shutdown") ?? []) h({}, {});
      global.setInterval = prevSetInterval;
      if (prevTasks === undefined) delete process.env.PI_TASKS;
      else process.env.PI_TASKS = prevTasks;
    });

    const ctx = {
      cwd,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-1865", getCwd: () => cwd },
      ui: { notify() {}, setStatus() {} },
    };
    for (const h of handlers.get("session_start") ?? []) h({}, ctx);

    const storePath = join(cwd, ".pi", "tasks", "tasks.json");
    mkdirSync(join(cwd, ".pi", "tasks"), { recursive: true });
    writeFileSync(storePath, JSON.stringify({
      tasks: [{ id: "42", status: "in_progress", subject: "Investigate 502" }],
    }), "utf8");
    process.env.PI_TASKS = storePath;

    const spawned = api.spawnAsyncAgent("worker", "check build", cwd, [fakeAgent("worker")], {
      taskId: "42",
      name: "build-check",
    });
    assert.ok(spawned.id);

    const tmpDir = join(cwd, ".pi", "tmp");
    const resultsDirName = readdirSync(tmpDir).find((n) => n.startsWith(`async-results-pid-${process.pid}`));
    assert.ok(resultsDirName, "expected pid-scoped async-results directory");
    const resultsDir = join(tmpDir, resultsDirName);
    writeFileSync(join(tmpDir, spawned.id, "status.json"), JSON.stringify({
      runId: spawned.id,
      state: "failed",
      agent: "worker",
      exitCode: 0,
      error: "502 Bad Gateway: BadGatewayError",
    }), "utf8");
    writeFileSync(join(resultsDir, `${spawned.id}.json`), JSON.stringify({
      id: spawned.id,
      agent: "worker",
      task: "check build",
      success: false,
      stopReason: "error",
      error: "502 Bad Gateway: BadGatewayError",
      output: "⟳ Retry 1/3: 502 Bad Gateway: BadGatewayError\n✗ Error: 502 Bad Gateway: BadGatewayError",
      exitCode: 0,
      durationMs: 2500,
    }), "utf8");

    await eventually(() => { poller?.(); return messages.length > 0; });

    const taskAfter = JSON.parse(readFileSync(storePath, "utf8")).tasks[0];
    assert.equal(taskAfter.status, "in_progress", "failed async agent must never auto-complete linked taskId");
    assert.match(messages[0].content, /build-check ❌ failed/);
    assert.match(messages[0].content, /502 Bad Gateway: BadGatewayError/);
    assert.equal(messages[0].details?.status, "failed");
  });
});

describe("async-runner sessionId and PI_WS_HOST resolution (#1893)", () => {
  afterEach(() => {
    resetSessionBridge({ all: true });
  });

  it("resolveAsyncRunnerSessionId prefers config.piSessionId over legacy config.sessionId", () => {
    const sid = resolveAsyncRunnerSessionId(
      { sessionId: "1234:/repo", piSessionId: "550e8400-e29b-41d4-a716-446655440000" },
      { PI_PIDASH_PARENT_SESSION_ID: "env-parent" },
    );
    assert.equal(sid, "550e8400-e29b-41d4-a716-446655440000");
  });

  it("resolveAsyncRunnerSessionId falls back to PI_PIDASH_PARENT_SESSION_ID when piSessionId is absent", () => {
    const sid = resolveAsyncRunnerSessionId(
      { sessionId: "1234:/repo", piSessionId: null },
      { PI_PIDASH_PARENT_SESSION_ID: "env-parent-uuid" },
    );
    assert.equal(sid, "env-parent-uuid");
  });

  it("resolveAsyncRunnerSessionId falls back to publishedWsHubClient when config.piSessionId and env are absent", () => {
    const unreg = publishWsHubClient(() => ({ getSessionId: () => "hub-published-uuid" }) as any);
    try {
      const sid = resolveAsyncRunnerSessionId({ sessionId: "1234:/repo", piSessionId: null }, {});
      assert.equal(sid, "hub-published-uuid");
    } finally {
      unreg();
    }
  });

  it("resolveAsyncRunnerSessionId falls back to config.sessionId when no live session ID exists", () => {
    const sid = resolveAsyncRunnerSessionId({ sessionId: "1234:/repo", piSessionId: null }, {});
    assert.equal(sid, "1234:/repo");
  });

  it("leaves its events to the Pi that started it when the hub runs on another machine", async () => {
    const event = JSON.stringify({ type: "tool_execution_start", toolName: "read" });
    const remote = await runAsyncRunnerScenario({
      id: "remote-hub", withPidashWs: true, lines: [event], env: { PI_WS_REMOTE_URL: "ws://192.0.2.10:19192" },
    });
    assert.equal(remote.hubEvents, `${event}\n`);
    assert.deepEqual(remote.wsMessages, []);
    assert.equal((await runAsyncRunnerScenario({ id: "local-hub", lines: [event] })).hubEvents, null);
  });

  it("resolvePiWsClientUrl honors PI_WS_HOST when PI_WS_URL is unset", () => {
    const dir = makeTempDir("async-runner-ws-host-");
    tempDirs.push(dir);
    const url = resolvePiWsClientUrl(dir, {
      PI_WS_HOST: "host.containers.internal",
      PI_WS_PORT: "19444",
    });
    assert.equal(url, "ws://host.containers.internal:19444/ws/client");
  });

  it("resolvePiWsClientUrl turns a peer endpoint into the client endpoint", () => {
    const dir = makeTempDir("async-runner-ws-peer-url-");
    tempDirs.push(dir);
    assert.equal(resolvePiWsClientUrl(dir, { PI_WS_URL: "ws://10.0.0.5:19555/ws/peer" }), "ws://10.0.0.5:19555/ws/client");
  });

  it("resolvePiWsClientUrl prefers explicit PI_WS_URL over PI_WS_HOST", () => {
    const dir = makeTempDir("async-runner-ws-url-");
    tempDirs.push(dir);
    const url = resolvePiWsClientUrl(dir, {
      PI_WS_URL: "ws://10.0.0.5:19555/ws/client",
      PI_WS_HOST: "host.containers.internal",
      PI_WS_PORT: "19444",
    });
    assert.equal(url, "ws://10.0.0.5:19555/ws/client");
  });
});
