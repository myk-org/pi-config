/**
 * Guard for issue #1010: memory maintenance must not delete learned knowledge.
 *
 * A dream is an LLM rewriting topic files from a prompt, so "never remove
 * pinned/enforced/review-learned entries" cannot be a promise — these helpers restore
 * whatever a dream removed that is not re-derivable history, without ever deleting a
 * line to satisfy a budget and without resurrecting a line the user removed mid-dream.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isProtectedTopicLine,
  registerDreaming,
  restoreProtectedTopicLines,
  snapshotTopicLines,
} from "../../../extensions/orchestrator/dreaming.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { canonicalizeTopicLine } from "../../../extensions/orchestrator/memory-line.js";
import {
  appendProcedureCandidate,
  evaluateProcedureCandidate,
  readProcedureCandidates,
} from "../../../extensions/orchestrator/skill-maintenance.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


const DISTILLED =
  "extensions/orchestrator/enforcement-helpers.ts: Quoted identity values can forge commits";
const PINNED = "- [preference] Ask before paying for a model *(pinned)*";
const DISTILLED_LINE = `- [lesson] ${DISTILLED} {#dc8d8500}`;
const HISTORY = "- [done] #936 merged via PR #937 in v4.14.0";

const NOT_REMOVED = () => false;

function topics(lines: string[], name = "lessons"): { dir: string; cleanup: () => void } {
  const dir = makeTempDir("dream-guard-");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `# Lessons\n\n${lines.join("\n")}\n`, "utf-8");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function read(dir: string, name = "lessons"): string {
  return readFileSync(join(dir, `${name}.md`), "utf-8");
}

describe("isProtectedTopicLine", () => {
  it("protects pinned entries", () => {
    assert.equal(isProtectedTopicLine(PINNED, []), true);
  });

  it("protects enforced entries", () => {
    assert.equal(isProtectedTopicLine("- [lesson] Never merge *(enforced)* {#abc123}", []), true);
  });

  it("does not shield unpinned/unenforced review lessons from Dream consolidation (#1974)", () => {
    assert.equal(isProtectedTopicLine(DISTILLED_LINE, [DISTILLED]), false);
  });

  it("leaves re-derivable history unprotected", () => {
    assert.equal(isProtectedTopicLine(HISTORY, []), false);
  });

  it("ignores non-entry lines", () => {
    assert.equal(isProtectedTopicLine("# Lessons", [DISTILLED]), false);
  });
});

describe("canonicalizeTopicLine", () => {
  it("drops markers and hash while keeping the category", () => {
    assert.equal(canonicalizeTopicLine(DISTILLED_LINE), `- [lesson] ${DISTILLED}`);
    assert.equal(canonicalizeTopicLine(PINNED), "- [preference] Ask before paying for a model");
  });
});

describe("restoreProtectedTopicLines", () => {
  it("restores a pinned entry the dream removed", () => {
    const { dir, cleanup } = topics([PINNED, HISTORY]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${HISTORY}\n`, "utf-8");
      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.equal(report.restored, 1);
      assert.ok(read(dir).includes(PINNED));
    } finally {
      cleanup();
    }
  });

  it("restores an enforced entry the dream removed", () => {
    const ENFORCED = "- [lesson] Never merge without green CI *(enforced)* {#abc123}";
    const { dir, cleanup } = topics([ENFORCED, HISTORY]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${HISTORY}\n`, "utf-8");
      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.equal(report.restored, 1);
      assert.ok(read(dir).includes(ENFORCED));
    } finally {
      cleanup();
    }
  });

  it("allows Dream to consolidate or prune unpinned review lessons without resurrecting them (#1974)", () => {
    const { dir, cleanup } = topics([PINNED, DISTILLED_LINE]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${PINNED}\n`, "utf-8");
      const report = restoreProtectedTopicLines(dir, before, [DISTILLED], NOT_REMOVED);
      assert.equal(report.restored, 0);
      assert.ok(read(dir).includes(PINNED));
      assert.ok(!read(dir).includes(DISTILLED_LINE));
    } finally {
      cleanup();
    }
  });

  it("keeps a rewritten protected entry without duplicating it", () => {
    const PINNED_HASHED = `${PINNED} {#dc8d8500}`;
    const { dir, cleanup } = topics([PINNED_HASHED]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${PINNED}\n`, "utf-8");
      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.equal(report.restored, 0, "the entry is still there, so nothing is re-inserted");
      assert.equal(read(dir).split("\n").filter((l) => l.includes("Ask before paying")).length, 1);
    } finally {
      cleanup();
    }
  });

  it("does not resurrect re-derivable history", () => {
    const { dir, cleanup } = topics([PINNED, HISTORY]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${PINNED}\n`, "utf-8");
      restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.ok(!read(dir).includes(HISTORY));
    } finally {
      cleanup();
    }
  });

  it("keeps the entry the dream added", () => {
    const { dir, cleanup } = topics([PINNED]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(
        join(dir, "lessons.md"),
        `# Lessons\n\n${PINNED}\n- [lesson] Something new the dream learned\n`,
        "utf-8",
      );
      restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.ok(read(dir).includes("Something new the dream learned"));
    } finally {
      cleanup();
    }
  });

  it("recreates a topic the dream deleted outright with only strictly protected entries", () => {
    const ENFORCED = "- [lesson] Never force push main *(enforced)*";
    const { dir, cleanup } = topics([PINNED, ENFORCED, DISTILLED_LINE]);
    try {
      const before = snapshotTopicLines(dir);
      rmSync(join(dir, "lessons.md"));
      const report = restoreProtectedTopicLines(dir, before, [DISTILLED], NOT_REMOVED);
      assert.equal(report.restored, 2, "a deleted topic is rebuilt from its pinned/enforced entries only");
      assert.equal(report.failed, 0);
      assert.ok(read(dir).includes(PINNED));
      assert.ok(read(dir).includes(ENFORCED));
      assert.ok(!read(dir).includes(DISTILLED_LINE));
    } finally {
      cleanup();
    }
  });

  it("restores a pinned entry when nothing tombstoned its removal", () => {
    const { dir, cleanup } = topics([PINNED]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), "# Lessons\n", "utf-8");
      // No tombstone → a dream casualty, restored.
      const report = restoreProtectedTopicLines(dir, before, [], () => false);
      assert.equal(report.restored, 1);
      assert.ok(read(dir).includes(PINNED));
    } finally {
      cleanup();
    }
  });

  it("does not restore an entry a tombstone marks as user-removed", () => {
    const ENFORCED = "- [lesson] Never skip hooks *(enforced)*";
    const { dir, cleanup } = topics([PINNED, ENFORCED]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), `# Lessons\n\n${PINNED}\n`, "utf-8");
      // A tombstone says the user removed it on purpose: it stays removed.
      const report = restoreProtectedTopicLines(dir, before, [], () => true);
      assert.equal(report.restored, 0);
      assert.ok(!read(dir).includes(ENFORCED));
    } finally {
      cleanup();
    }
  });

  it("reports an over-cap topic instead of trimming entries", () => {
    const { dir, cleanup } = topics([PINNED], "completions");
    try {
      const preexisting = `- [done] measurement kept from before the dream ${"z".repeat(40)}`;
      // Snapshot holds the pinned entry plus one ordinary memory; the dream then rewrites
      // the file without the pinned entry and adds far too much.
      writeFileSync(join(dir, "completions.md"), `# Completions\n\n${PINNED}\n${preexisting}\n`, "utf-8");
      const before = snapshotTopicLines(dir);
      const dreamAdded = Array.from({ length: 60 }, (_, i) => `- [done] dream entry ${i} ${"y".repeat(100)}`);
      writeFileSync(
        join(dir, "completions.md"),
        `# Completions\n\n${preexisting}\n${dreamAdded.join("\n")}\n`,
        "utf-8",
      );

      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      const after = read(dir, "completions");
      assert.ok(after.includes(PINNED), "the protected entry is restored");
      assert.ok(after.includes(preexisting), "a memory that predates the dream is never trimmed");
      assert.ok(after.length > 6000, "nothing is deleted to satisfy a size budget");
      assert.deepEqual(report.overCapTopics, ["completions.md"], "the over-cap topic is reported");
    } finally {
      cleanup();
    }
  });

  it("reports a failed restore instead of swallowing it", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return; // root ignores the write permission this case relies on
    }
    const { dir, cleanup } = topics([PINNED]);
    try {
      const before = snapshotTopicLines(dir);
      writeFileSync(join(dir, "lessons.md"), "# Lessons\n", "utf-8");
      chmodSync(join(dir, "lessons.md"), 0o444);
      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.equal(report.failed, 1, "the caller must be able to log a failed restore");
      assert.equal(report.restored, 0);
    } finally {
      chmodSync(join(dir, "lessons.md"), 0o644);
      cleanup();
    }
  });

  it("changes nothing when the dream kept every protected line", () => {
    const { dir, cleanup } = topics([PINNED]);
    try {
      const before = snapshotTopicLines(dir);
      const original = read(dir);
      const report = restoreProtectedTopicLines(dir, before, [], NOT_REMOVED);
      assert.deepEqual(report, { restored: 0, failed: 0, overCapTopics: [] });
      assert.equal(read(dir), original);
    } finally {
      cleanup();
    }
  });
});

describe("Dream PiDash attachment (#1618)", () => {
  it("spawns Dream without disablePidash so it attaches read-only to PiDash", async () => {
    const dir = makeTempDir("dream-pidash-attach-");
    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    const prevDisablePidash = process.env.PI_PIDASH_DISABLE;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_PIDASH_DISABLE;

    let registeredTool: { execute: (...args: any[]) => Promise<any> } | null = null;
    const spawnedCalls: Array<{ agentName: string; cwd: string; options: Record<string, unknown> | undefined }> = [];
    const fakePi = {
      events: new EventEmitter(),
      on: () => {},
      registerTool: (tool: any) => {
        if (tool.name === "memory_dream") registeredTool = tool;
      },
    } as unknown as ExtensionAPI;

    try {
      registerDreaming(fakePi, (agentName, _task, cwd, _agents, options) => {
        spawnedCalls.push({ agentName, cwd, options: options as Record<string, unknown> | undefined });
        return { id: "dream-job-1618" };
      });
      assert.ok(registeredTool, "memory_dream tool should be registered");
      await (registeredTool as any).execute("call-1", { action: "run" }, undefined, undefined, { cwd: dir });

      assert.equal(spawnedCalls.length, 1);
      assert.equal(spawnedCalls[0].agentName, "worker");
      assert.equal(spawnedCalls[0].options?.fireAndForget, true);
      assert.equal(spawnedCalls[0].options?.name, "Dream");
      assert.equal(spawnedCalls[0].options?.disablePidash, undefined);

      // Verify child spec leaves PI_PIDASH_DISABLE unset when built from Dream's options
      const spec = buildSubagentChildSpec({
        mode: "async",
        agentName: spawnedCalls[0].agentName,
        agent: { systemPrompt: "Dream worker" },
        task: "Consolidate memory",
        cwd: dir,
        persistSession: false,
        displayName: String(spawnedCalls[0].options?.name || ""),
        disablePidash: spawnedCalls[0].options?.disablePidash === true,
      });
      assert.equal(spec.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(spec.env.PI_SUBAGENT_NAME, "Dream");
      assert.equal(spec.env.PI_PIDASH_DISABLE, undefined);
    } finally {
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      if (prevDisablePidash === undefined) delete process.env.PI_PIDASH_DISABLE;
      else process.env.PI_PIDASH_DISABLE = prevDisablePidash;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Dream procedure queue drain (#1636)", () => {
  it("drains pre-dream procedure candidates on completion while keeping concurrent appends", async () => {
    const dir = makeTempDir("dream-proc-drain-");
    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;

    let registeredTool: { execute: (...args: any[]) => Promise<any> } | null = null;
    let onComplete: ((result?: { text: string; isError: boolean }) => void) | undefined;
    const fakePi = {
      events: new EventEmitter(),
      on: () => {},
      registerTool: (tool: any) => {
        if (tool.name === "memory_dream") registeredTool = tool;
      },
    } as unknown as ExtensionAPI;

    try {
      const beforeProposal = evaluateProcedureCandidate({
        title: "Before dream workflow",
        steps: ["Step 1", "Step 2", "Step 3"],
      });
      const concurrentProposal = evaluateProcedureCandidate({
        title: "Appended during dream workflow",
        steps: ["Alpha", "Beta", "Gamma"],
      });
      assert.ok(beforeProposal);
      assert.ok(concurrentProposal);
      assert.equal(appendProcedureCandidate(dir, beforeProposal), true);

      registerDreaming(fakePi, (_agentName, _task, _cwd, _agents, options) => {
        onComplete = options?.onComplete;
        return { id: "dream-job-1636" };
      });
      assert.ok(registeredTool, "memory_dream tool should be registered");
      await (registeredTool as any).execute("call-1", { action: "run" }, undefined, undefined, { cwd: dir });
      assert.ok(onComplete, "expected dream onComplete callback");

      // Concurrent task completes and appends while Dream is running
      assert.equal(appendProcedureCandidate(dir, concurrentProposal), true);

      onComplete({ text: "done", isError: false });

      const remaining = readProcedureCandidates(dir);
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].title, "Appended during dream workflow");
    } finally {
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      if (prevSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSupervisedPeer;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves queued procedure candidates when a Dream run fails", async () => {
    const dir = makeTempDir("dream-proc-preserve-on-error-");
    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;

    let registeredTool: { execute: (...args: any[]) => Promise<any> } | null = null;
    let onComplete: ((result?: { text: string; isError: boolean }) => void) | undefined;
    const fakePi = {
      events: new EventEmitter(),
      on: () => {},
      registerTool: (tool: any) => {
        if (tool.name === "memory_dream") registeredTool = tool;
      },
    } as unknown as ExtensionAPI;

    try {
      const proposal = evaluateProcedureCandidate({
        title: "Unreviewed workflow before failed dream",
        steps: ["Step 1", "Step 2", "Step 3"],
      });
      assert.ok(proposal);
      assert.equal(appendProcedureCandidate(dir, proposal), true);

      registerDreaming(fakePi, (_agentName, _task, _cwd, _agents, options) => {
        onComplete = options?.onComplete;
        return { id: "dream-job-fail-1636" };
      });
      assert.ok(registeredTool, "memory_dream tool should be registered");
      await (registeredTool as any).execute("call-1", { action: "run" }, undefined, undefined, { cwd: dir });
      assert.ok(onComplete, "expected dream onComplete callback");

      onComplete({ text: "provider quota exceeded", isError: true });

      const remaining = readProcedureCandidates(dir);
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].title, "Unreviewed workflow before failed dream");
    } finally {
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      if (prevSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSupervisedPeer;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
