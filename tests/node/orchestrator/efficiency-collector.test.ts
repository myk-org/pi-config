import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  EFFICIENCY_CANDIDATES_MAX_ENTRIES,
  LARGE_OUTPUT_THRESHOLD_BYTES,
  SLOW_TOOL_THRESHOLD_MS,
  appendEfficiencyCandidate,
  collectRtkTelemetrySnapshot,
  drainEfficiencyCandidates,
  efficiencyCandidateQueuePathReadOnly,
  extractCommandHead,
  hasPendingEfficiencyCandidates,
  registerEfficiencyCollector,
  snapshotEfficiencyQueueLines,
  type EfficiencyCandidate,
} from "../../../extensions/orchestrator/efficiency-collector.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const tmpDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eff-collector-"));
  tmpDirs.push(dir);
  return dir;
}

function readQueued(cwd: string): EfficiencyCandidate[] {
  const file = efficiencyCandidateQueuePathReadOnly(cwd);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EfficiencyCandidate);
}

function createMockPi() {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const pi: any = {
    on(event: string, fn: (...args: any[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  return {
    pi,
    emit(event: string, ...args: any[]) {
      for (const fn of handlers.get(event) ?? []) {
        fn(...args);
      }
    },
    handlerCount(event: string) {
      return (handlers.get(event) ?? []).length;
    },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("efficiency-collector", () => {
  it("records a large_output candidate when tool_result exceeds 15 KB", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    emit("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "./scripts/build.sh --verbose" } }, { cwd });
    const noisy = "line\n".repeat(Math.ceil((LARGE_OUTPUT_THRESHOLD_BYTES + 1000) / 5));
    emit("tool_result", { toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: noisy }] }, { cwd });

    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "large_output");
    if (queued[0]!.kind === "large_output") {
      assert.equal(queued[0]!.tool, "bash");
      assert.equal(queued[0]!.commandHead, "bash: ./scripts/build.sh --verbose");
      assert.ok(queued[0]!.bytes > LARGE_OUTPUT_THRESHOLD_BYTES);
      assert.ok(queued[0]!.estimatedTokens > 0);
      assert.equal(queued[0]!.truncated, false);
    }
  });

  it("records a large_output candidate when bash truncation marker is present", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    emit("tool_call", { toolCallId: "c2", toolName: "bash", input: { command: "npm test" } }, { cwd });
    emit(
      "tool_result",
      {
        toolCallId: "c2",
        toolName: "bash",
        content: [{ type: "text", text: "tail output\n[Showing lines 500-2500 of 2500 (50KB limit)]" }],
      },
      { cwd },
    );

    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "large_output");
    if (queued[0]!.kind === "large_output") {
      assert.equal(queued[0]!.truncated, true);
    }
  });

  it("redacts secrets in commandHead without storing raw stdout", () => {
    const cwd = makeTempRepo();
    const fakeToken = `ghp_${"a".repeat(36)}`;
    const fakeUrl = ["https://alice", "samplepass@example.com/api"].join(":");
    const secretCmd = `curl -H "Authorization: Bearer ${fakeToken}" ${fakeUrl}`;
    const head = extractCommandHead("bash", { command: secretCmd }, cwd);

    assert.ok(!head.includes(fakeToken), "token must not appear in commandHead");
    assert.ok(!head.includes("samplepass"), "URL password must not appear in commandHead");

    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });
    emit("tool_call", { toolCallId: "c3", toolName: "bash", input: { command: `API_KEY=${fakeToken} ./scripts/run.sh --token ${fakeToken}` } }, { cwd });
    emit(
      "tool_result",
      {
        toolCallId: "c3",
        toolName: "bash",
        content: [{ type: "text", text: `SECRET_MARKER_${fakeToken}\n`.repeat(600) }],
      },
      { cwd },
    );

    const rawFile = fs.readFileSync(efficiencyCandidateQueuePathReadOnly(cwd), "utf-8");
    assert.ok(!rawFile.includes(fakeToken), "queued JSONL must never leak secrets");
    assert.ok(!rawFile.includes("SECRET_MARKER_"), "queued JSONL must never store stdout");
  });

  it("records a repeated_command candidate once when a command runs three times in one session", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    for (let i = 1; i <= 5; i++) {
      emit("tool_call", { toolCallId: `r${i}`, toolName: "bash", input: { command: "git status" } }, { cwd });
      emit("tool_result", { toolCallId: `r${i}`, toolName: "bash", content: [{ type: "text", text: "clean" }] }, { cwd });
    }

    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "repeated_command");
    if (queued[0]!.kind === "repeated_command") {
      assert.equal(queued[0]!.count, 3);
      assert.equal(queued[0]!.failures, 0);
    }
  });

  it("does not emit repeated_command after only two failed runs", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    for (let i = 1; i <= 2; i++) {
      emit("tool_call", { toolCallId: `f${i}`, toolName: "bash", input: { command: "pytest tests/unit" } }, { cwd });
      emit(
        "tool_result",
        { toolCallId: `f${i}`, toolName: "bash", isError: true, content: [{ type: "text", text: "FAILED" }] },
        { cwd },
      );
    }

    assert.equal(readQueued(cwd).length, 0);
  });

  it("records a single repeated_command with failure count once a failing bash command reaches three runs", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    for (let i = 1; i <= 4; i++) {
      emit("tool_call", { toolCallId: `f${i}`, toolName: "bash", input: { command: "pytest tests/unit" } }, { cwd });
      emit(
        "tool_result",
        { toolCallId: `f${i}`, toolName: "bash", isError: true, content: [{ type: "text", text: "FAILED" }] },
        { cwd },
      );
    }

    const queued = readQueued(cwd).filter((c) => c.kind === "repeated_command");
    assert.equal(queued.length, 1);
    if (queued[0]!.kind === "repeated_command") {
      assert.equal(queued[0]!.count, 3);
      assert.equal(queued[0]!.failures, 3);
    }
  });

  it("does not emit repeated_command for ordinary non-bash tools", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi);
    });

    for (let i = 1; i <= 5; i++) {
      emit("tool_call", { toolCallId: `t${i}`, toolName: "TaskUpdate", input: { taskId: String(i) } }, { cwd });
      emit("tool_result", { toolCallId: `t${i}`, toolName: "TaskUpdate", content: [{ type: "text", text: "ok" }] }, { cwd });
    }

    assert.equal(readQueued(cwd).length, 0);
  });

  it("records a slow_tool candidate when tool wall time exceeds 120 seconds", () => {
    const cwd = makeTempRepo();
    const { pi, emit } = createMockPi();
    let clock = 1_000_000;
    withSubagentChildEnv(undefined, () => {
      registerEfficiencyCollector(pi, { nowMs: () => clock });
    });

    emit("tool_call", { toolCallId: "s1", toolName: "bash", input: { command: "./scripts/slow-suite.sh" } }, { cwd });
    clock += SLOW_TOOL_THRESHOLD_MS + 5_000;
    emit("tool_result", { toolCallId: "s1", toolName: "bash", content: [{ type: "text", text: "ok" }] }, { cwd });

    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "slow_tool");
    if (queued[0]!.kind === "slow_tool") {
      assert.equal(queued[0]!.durationMs, SLOW_TOOL_THRESHOLD_MS + 5_000);
      assert.equal(queued[0]!.commandHead, "bash: ./scripts/slow-suite.sh");
    }
  });

  it("skips hook registration inside subagent children", () => {
    const { pi, handlerCount } = createMockPi();
    withSubagentChildEnv("1", () => {
      registerEfficiencyCollector(pi);
    });

    assert.equal(handlerCount("tool_call"), 0);
    assert.equal(handlerCount("tool_result"), 0);
  });

  it("drains snapshotted lines while preserving concurrent appends", () => {
    const cwd = makeTempRepo();
    appendEfficiencyCandidate(cwd, {
      kind: "slow_tool",
      tool: "bash",
      commandHead: "bash: ./scripts/a.sh",
      durationMs: 130_000,
      ts: "2026-01-01T00:00:00.000Z",
    });
    appendEfficiencyCandidate(cwd, {
      kind: "slow_tool",
      tool: "bash",
      commandHead: "bash: ./scripts/b.sh",
      durationMs: 140_000,
      ts: "2026-01-01T00:00:01.000Z",
    });

    const snapshot = snapshotEfficiencyQueueLines(cwd);
    assert.equal(snapshot.length, 2);
    assert.equal(hasPendingEfficiencyCandidates(cwd), true);

    // Concurrent append while Dream is running
    appendEfficiencyCandidate(cwd, {
      kind: "slow_tool",
      tool: "bash",
      commandHead: "bash: ./scripts/c.sh",
      durationMs: 150_000,
      ts: "2026-01-01T00:00:02.000Z",
    });

    const drained = drainEfficiencyCandidates(cwd, snapshot);
    assert.equal(drained, 2);

    const remaining = readQueued(cwd);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.commandHead, "bash: ./scripts/c.sh");
  });

  it("caps the ring buffer at EFFICIENCY_CANDIDATES_MAX_ENTRIES", () => {
    const cwd = makeTempRepo();
    const total = EFFICIENCY_CANDIDATES_MAX_ENTRIES + 15;
    for (let i = 0; i < total; i++) {
      appendEfficiencyCandidate(cwd, {
        kind: "slow_tool",
        tool: "bash",
        commandHead: `bash: ./scripts/job-${i}.sh`,
        durationMs: 125_000,
        ts: "2026-01-01T00:00:00.000Z",
      });
    }
    const queued = readQueued(cwd);
    assert.equal(queued.length, EFFICIENCY_CANDIDATES_MAX_ENTRIES);
    assert.equal(queued[queued.length - 1]!.commandHead, `bash: ./scripts/job-${total - 1}.sh`);
  });

  it("appends sanitized rtk telemetry candidates from gain JSON output", async () => {
    const cwd = makeTempRepo();
    const count = await collectRtkTelemetrySnapshot(cwd, {
      now: () => "2026-01-01T00:00:00.000Z",
      execFn: async (_cmd, args) => {
        if (args.includes("--format")) {
          return JSON.stringify({
            by_command: [
              { command: "npm run build", count: 4, input_tokens: 12000, saved_pct: 5 },
              { command: "git status", count: 2, input_tokens: 400, saved_pct: 80 },
            ],
          });
        }
        return null;
      },
    });

    assert.equal(count, 1);
    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "rtk_telemetry");
  });

  it("appends sanitized rtk telemetry candidates from failures output", async () => {
    const cwd = makeTempRepo();
    const count = await collectRtkTelemetrySnapshot(cwd, {
      now: () => "2026-01-01T00:00:00.000Z",
      execFn: async (_cmd, args) => {
        if (args.includes("--failures")) {
          return "Command  Failures\n./scripts/check.sh  3 failures\n";
        }
        return null;
      },
    });

    assert.equal(count, 1);
    const queued = readQueued(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "rtk_telemetry");
  });

  it("ignores rtk no-parse-failures banner without appending candidates", async () => {
    const cwd = makeTempRepo();
    const count = await collectRtkTelemetrySnapshot(cwd, {
      execFn: async (_cmd, args) => {
        if (args.includes("--failures")) {
          return "No parse failures recorded.\nThis means all commands parsed successfully (or fallback hasn't triggered yet).\n";
        }
        return null;
      },
    });
    assert.equal(count, 0);
    assert.equal(hasPendingEfficiencyCandidates(cwd), false);
  });

  it("returns zero gracefully when rtk is unavailable", async () => {
    const cwd = makeTempRepo();
    const count = await collectRtkTelemetrySnapshot(cwd, {
      execFn: async () => null,
    });
    assert.equal(count, 0);
    assert.equal(hasPendingEfficiencyCandidates(cwd), false);
  });
});
