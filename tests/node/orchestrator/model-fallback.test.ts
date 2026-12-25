/** Model fallback chain for jobs: own model -> main session model -> backup_models (#2107). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolveAdvisorModels } from "../../../extensions/orchestrator/advisor.js";
import type { ModelOverride } from "../../../extensions/orchestrator/model-tiers.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { runSingleAgent } from "../../../extensions/orchestrator/subagent-tool.js";
import { registerBackupModelFailover } from "../../../extensions/providers/backup-failover.js";
import {
  buildFallbackModels,
  JOB_MODEL_FALLBACK_ENV,
  JobAttemptWatch,
  withFallbackModelArgs,
  withModelFallbackNotes,
} from "../../../extensions/shared/model-fallback.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const model = (provider: string, id: string) =>
  ({ provider, id, reasoning: false, input: ["text"], contextWindow: 200_000 }) as any;
const MAIN = model("main", "big");
const registry = {
  getAvailable: () => [MAIN, model("own", "small"), model("spare", "one")],
  find: (provider: string, id: string) =>
    [MAIN, model("own", "small"), model("spare", "one")].find((m) => m.provider === provider && m.id === id),
};

/**
 * Stands in for `pi`: behaves per `--model` and records each start.
 * `small` never answers, `broken` exits like Pi does for an unknown provider,
 * `stuck` hangs before the agent starts, `empty` answers with nothing,
 * `limited` returns a provider error, `partial` fails after it produced text.
 */
const FAKE_PI = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ model, provider: args[args.indexOf("--provider") + 1], env: process.env.PI_MODEL, task: args.at(-1) }) + "\\n");
const emit = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
const end = (message) => emit({ type: "message_end", message: { role: "assistant", content: [], ...message } });
if (model === "broken") {
  process.stderr.write('Error: Unknown provider "own". Use --list-models to see available providers/models.\\n');
  process.exit(1);
}
if (model === "stuck") setInterval(() => {}, 1000);
else emit({ type: "agent_start" });
if (model === "stuck") {} else if (model === "small") setInterval(() => {}, 1000);
else if (model === "empty") end({ stopReason: "stop" });
else if (model === "limited") end({ stopReason: "error", errorMessage: "401 invalid api key" });
else if (model === "partial") {
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "half" } });
  end({ stopReason: "error", errorMessage: "503 overloaded" });
} else end({ stopReason: "stop", content: [{ type: "text", text: "answer from " + model }] });
`;

describe("job model fallback chain (#2107)", { concurrency: false }, () => {
  let cwd: string;
  let restoreHome: () => void;
  let argv1: string;

  const settings = (values: Record<string, unknown>) => {
    writeFileSync(join(cwd, "settings.json"), JSON.stringify(values));
    clearSettingsCache();
  };
  const starts = () =>
    readFileSync(join(cwd, "starts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

  beforeEach(() => {
    cwd = makeTempDir("model-fallback-");
    restoreHome = withIsolatedHome(cwd);
    setGlobalSettingsPath(join(cwd, "settings.json"));
    writeFileSync(join(cwd, "fake-pi.cjs"), FAKE_PI);
    process.env.FAKE_PI_LOG = join(cwd, "starts.jsonl");
    argv1 = process.argv[1];
    process.argv[1] = join(cwd, "fake-pi.cjs");
    settings({
      backup_model_failover_enabled: true,
      backup_models: ["spare/one"],
      job_first_response_timeout_seconds: 2,
    });
  });

  afterEach(() => {
    process.argv[1] = argv1;
    delete process.env.FAKE_PI_LOG;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    restoreHome();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("orders the chain, removes duplicates and the job's own model", () => {
    const backups = ["spare/one", "main/big", "not a spec", "own/small", "spare/one"];
    assert.deepEqual(
      buildFallbackModels({ own: { provider: "own", model: "small" }, main: { provider: "main", model: "big" }, backups }),
      [{ provider: "main", model: "big" }, { provider: "spare", model: "one" }],
    );
    // A job that already runs on the main model goes straight to the backups.
    assert.deepEqual(
      buildFallbackModels({ own: { model: "main/big" }, main: { provider: "main", model: "big" }, backups: ["spare/one"] }),
      [{ provider: "spare", model: "one" }],
    );
  });

  it("replaces only the model flags and keeps the task last", () => {
    assert.deepEqual(
      withFallbackModelArgs(
        ["pi.js", "-p", "--model", "small", "--provider", "own", "--thinking", "high", "--tools", "read", "Task: --model"],
        { provider: "main", model: "big" },
      ),
      ["pi.js", "-p", "--tools", "read", "--model", "big", "--provider", "main", "Task: --model"],
    );
  });

  it("falls back only for model failures before any output", () => {
    const watch = () => new JobAttemptWatch({ timeoutMs: 0, onSilent: () => {} });
    const failed = { exitCode: 0, stopReason: "error", errorMessage: "404 model not found" };
    assert.equal(watch().fallbackReason(failed), "404 model not found");
    // A later model may have a larger context window.
    assert.match(watch().fallbackReason({ ...failed, errorMessage: "prompt is too long: 300000 tokens" })!, /too long/);
    assert.equal(watch().fallbackReason({ exitCode: 0, stopReason: "aborted" }), undefined);
    assert.equal(watch().fallbackReason({ exitCode: 143, stderr: "" }), undefined, "a killed job stays killed");
    assert.equal(watch().fallbackReason({ exitCode: 1, stderr: "SyntaxError: boom" }), undefined);
    assert.match(watch().fallbackReason({ exitCode: 1, stderr: "No API key found for own.\n" })!, /No API key/);

    for (const event of [
      { type: "tool_execution_start", toolName: "bash" },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hm" } },
    ]) {
      const started = watch();
      started.observe(event);
      assert.equal(started.fallbackReason(failed), undefined, event.type);
    }
  });

  const build = (agent: Record<string, unknown> = { provider: "own", model: "small" }, explicit?: ModelOverride) =>
    buildSubagentChildSpec({
      mode: "sync", agentName: "helper", agent: { systemPrompt: "", ...agent }, explicit,
      task: "t", cwd, persistSession: false,
      parentModel: MAIN, parentProvider: "main", parentModelId: "big", modelRegistry: registry,
    });

  it("gives a job the chain only when failover is enabled, without unavailable models", () => {
    settings({ backup_model_failover_enabled: true, backup_models: ["gone/model", "spare/one"] });
    const on = build();
    assert.deepEqual(on.fallbackModels.map((m) => `${m.provider}/${m.model}`), ["main/big", "spare/one"]);
    assert.equal(on.firstResponseTimeoutMs, 120_000);
    assert.equal(on.env[JOB_MODEL_FALLBACK_ENV], "1");

    settings({ backup_models: ["spare/one"] });
    const off = build();
    assert.deepEqual(off.fallbackModels, []);
    assert.equal(off.env[JOB_MODEL_FALLBACK_ENV], undefined);
  });

  it("runs an agent on its tier and moves on to the stronger models", () => {
    const run = (agent: Record<string, unknown>, explicit?: ModelOverride) => {
      const spec = build(agent, explicit);
      const flag = (name: string) => spec.args[spec.args.indexOf(name) + 1];
      return [`${flag("--provider")}/${flag("--model")}`, ...spec.fallbackModels.map((m) => `${m.provider}/${m.model}`)];
    };
    settings({ free_tier_models: ["gone/model", "spare/one"], high_tier_models: ["own/small"] });
    assert.deepEqual(run({ tier: "free" }), ["spare/one", "own/small"]);
    assert.deepEqual(run({ tier: "free" }, { tier: "high" }), ["own/small"]);
    assert.deepEqual(run({ tier: "free" }, { provider: "main", model: "big" }), ["main/big"]);
    assert.deepEqual(run({ tier: "free", provider: "main", model: "big" }), ["main/big"], "the agent's own model wins");
    // A low list is missing: simple work must not move to the expensive models.
    assert.deepEqual(run({ tier: "low" }), ["main/big"]);

    settings({ low_tier_models: ["spare/one"], agent_overrides: { helper: { provider: "own", model: "small" } } });
    assert.deepEqual(run({ tier: "free" }, { tier: "high" }), ["own/small"], "agent_overrides wins over a tier");
    settings({ low_tier_models: ["spare/one"] });
    assert.deepEqual(run({ tier: "free" }), ["spare/one"], "free work uses the low models when no free model is listed");
  });

  const registerSupervisedChild = () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    process.env[JOB_MODEL_FALLBACK_ENV] = "1";
    registerBackupModelFailover(
      { on: (name: string, fn: any) => handlers.set(name, fn) } as any,
      { getConfig: () => ({ enabled: true, backupModels: ["spare/one"] }) },
    );
    return handlers;
  };

  it("turns a supervised child's own failover off", async () => {
    const handlers = registerSupervisedChild();
    assert.equal(await handlers.get("agent_before_settle")!({ outcome: "error" }, { cwd }), undefined);
  });

  it("clears the supervision marker for nested processes", () => {
    registerSupervisedChild();
    assert.equal(process.env[JOB_MODEL_FALLBACK_ENV], undefined);
  });

  it("puts a note above the result only for agents that changed models", () => {
    const modelFallback = { from: "own/small", to: "main/big", reason: "401" };
    assert.equal(
      withModelFallbackNotes("answer", [{ agent: "one" }, { agent: "two", modelFallback }]),
      "two: ⚠️ Ran on main/big instead of own/small (401)\n\nanswer",
    );
    assert.equal(withModelFallbackNotes("answer", [{ agent: "one" }]), "answer");
  });

  const runSync = (own: string) =>
    runSingleAgent(
      [{ name: "worker", source: "project", systemPrompt: "", provider: "own", model: own } as any],
      "worker", "check", cwd, undefined, undefined, undefined, () => ({}) as any,
      "big", "main", false, undefined, undefined, undefined, { parentModel: MAIN, modelRegistry: registry },
    );

  for (const [own, reason] of [
    ["small", /no response within 2s/],
    ["broken", /Unknown provider "own"/],
    ["limited", /401 invalid api key/],
    ["stuck", /no response within 2s/],
    ["empty", /empty response/],
  ] as const) {
    it(`sync agent moves to the main model: ${own}`, async () => {
      const result = await runSync(own);
      assert.equal(result.exitCode, 0);
      assert.equal(result.errorMessage, undefined);
      assert.equal(result.model, "big");
      assert.equal(result.modelFallback?.from, `own/${own}`);
      assert.equal(result.modelFallback?.to, "main/big");
      assert.match(result.modelFallback!.reason, reason);
      assert.deepEqual(starts().map((s) => [s.model, s.env, s.task]), [
        [own, own, "Task: check"],
        ["big", "big", "Task: check"],
      ]);
    });
  }

  it("sync agent does not run twice after it produced output", async () => {
    const result = await runSync("partial");
    assert.equal(result.stopReason, "error");
    assert.equal(result.modelFallback, undefined);
    assert.equal(starts().length, 1);
  });

  async function runAsync(own: string, fallbackModels: Array<{ provider: string; model: string }>) {
    const workerDir = join(cwd, "worker");
    const resultPath = join(cwd, "result.json");
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(join(cwd, "config.json"), JSON.stringify({
      id: "job", agent: "worker", task: "check", cwd, resultPath, workerDir,
      model: own, provider: "own", fallbackModels, firstResponseTimeoutMs: 2000,
      piCommand: process.execPath,
      piArgs: [join(cwd, "fake-pi.cjs"), "--model", own, "--provider", "own", "Task: check"],
    }));
    await new Promise<void>((done, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", resolve("extensions/orchestrator/async-runner.ts"), join(cwd, "config.json")],
        { stdio: "ignore", env: { ...process.env, PI_WS_PORT: "1" } },
      );
      child.on("error", reject);
      child.on("close", () => done());
    });
    return JSON.parse(readFileSync(resultPath, "utf8"));
  }

  it("async job walks the whole chain and reports every reason", async () => {
    const result = await runAsync("small", [
      { provider: "main", model: "limited" },
      { provider: "spare", model: "one" },
    ]);
    assert.equal(result.success, true);
    assert.equal(result.output, "answer from one");
    assert.equal(result.modelFallback.from, "own/small");
    assert.equal(result.modelFallback.to, "spare/one");
    assert.match(result.modelFallback.reason, /no response within .*; main\/limited: 401 invalid api key/);
    assert.deepEqual(starts().map((s) => s.model), ["small", "limited", "one"]);
  });

  it("async job reports the last error when no model is left", async () => {
    const result = await runAsync("broken", [{ provider: "main", model: "limited" }]);
    assert.equal(result.success, false);
    assert.match(result.error, /401 invalid api key/);
    assert.equal(starts().length, 2);
  });

  it("advisor uses the chain also when advisor_model is unavailable", () => {
    settings({ advisor_model: "gone/model", backup_model_failover_enabled: true, backup_models: ["spare/one"] });
    const on = resolveAdvisorModels(cwd, MAIN, registry as any);
    assert.deepEqual(on.models.map((m) => m.id), ["big", "one"]);
    assert.equal(on.unavailable?.reason, "model_not_found");

    settings({ advisor_model: "gone/model", backup_models: ["spare/one"] });
    assert.deepEqual(resolveAdvisorModels(cwd, MAIN, registry as any).models, []);
  });
});
