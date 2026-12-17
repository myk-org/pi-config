/**
 * Unit tests for post-task procedure/overlay skill curator (issue #1582).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  appendProcedureCandidate,
  drainProcedureCandidates,
  evaluateProcedureCandidate,
  formatProcedureProposalNotice,
  MARKER_LINE,
  MIN_PROCEDURE_STEPS,
  PROCEDURE_CANDIDATES_MAX_ENTRIES,
  procedureCandidateQueuePath,
  readProcedureCandidates,
  registerSkillMaintenance,
  sanitizeProcedureText,
  snapshotProcedureQueueLines,
  type RegisteredSkillInfo,
} from "../../../extensions/orchestrator/skill-maintenance.js";
import { DEFAULT_MAX_REDACTION_SPANS } from "../../../extensions/shared/redaction-spans.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const cleanups: Array<() => void> = [];
function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createCuratorHarness(skills: RegisteredSkillInfo[] = []) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const messages: Array<{ msg: any; opts: any }> = [];
  const notifications: Array<{ text: string; level: string }> = [];
  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool() {},
    sendMessage(msg: any, opts: any) {
      messages.push({ msg, opts });
    },
    getCommands: () =>
      skills.map((s) => ({
        name: `skill:${s.name}`,
        source: "skill",
        sourceInfo: {
          path: s.filePath,
          baseDir: path.dirname(s.baseDir),
          scope: s.scope,
          origin: s.origin,
        },
      })),
  };
  const emit = (event: string, payload: any, ctx: any) => {
    for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
  };
  withSubagentChildEnv(undefined, () => {
    registerSkillMaintenance(pi);
  });
  return { emit, messages, notifications };
}

function makeCtx(cwd: string, notifications: Array<{ text: string; level: string }>) {
  return {
    cwd,
    sessionManager: { getSessionId: () => "sess-curator" },
    ui: {
      notify: (text: string, level = "info") => notifications.push({ text, level }),
    },
  };
}

function textContent(text: string) {
  return [{ type: "text", text }];
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("sanitizeProcedureText (#1582)", () => {
  it("strips built-in GitHub tokens", () => {
    const ghTok = ["ghp", "_", "1234567890", "abcdefghijklmnopqrstuvwxyz", "ABCD"].join("");
    const sanitized = sanitizeProcedureText(`Export token ${ghTok}`, { homeDir: "/home/testuser" });
    assert.ok(!sanitized.includes(ghTok));
    assert.match(sanitized, /\[REDACTED:GHTOKEN\]/);
  });

  it("strips Bearer authorization tokens while preserving the Bearer prefix", () => {
    const bearerTok = ["bearer", "secret", "token", "9876543210"].join("_");
    const sanitized = sanitizeProcedureText(`curl -H "Authorization: Bearer ${bearerTok}" https://api.example.com`, {
      homeDir: "/home/testuser",
    });
    assert.ok(!sanitized.includes(bearerTok));
    assert.match(sanitized, /Authorization: Bearer \[REDACTED:BEARER\]/);
  });

  it("strips passwords embedded in URL credentials", () => {
    const dbPass = ["prod", "DbPass", "9876"].join("");
    const sanitized = sanitizeProcedureText(`Connect postgres://admin:${dbPass}@db.internal:5432/app`, {
      homeDir: "/home/testuser",
    });
    assert.ok(!sanitized.includes(dbPass));
    assert.equal(sanitized, "Connect postgres://admin:[REDACTED:URLPASS]@db.internal:5432/app");
  });

  it("strips inline key-value secrets including composite names like AWS_ACCESS_KEY_ID", () => {
    const sanitized = sanitizeProcedureText(
      "Set API_KEY=supersecretvalue123 and AWS_ACCESS_KEY_ID=compositevalue9876",
      { homeDir: "/home/testuser" },
    );
    assert.ok(!sanitized.includes("supersecretvalue123"));
    assert.ok(!sanitized.includes("compositevalue9876"));
    assert.equal(sanitized, "Set API_KEY=[REDACTED] and AWS_ACCESS_KEY_ID=[REDACTED]");
  });

  it("preserves non-secret boolean literals or environment variable templates in key-value pairs", () => {
    const raw = "Keep DEBUG_PASSWORD=false and TOKEN=$GITHUB_TOKEN";
    assert.equal(sanitizeProcedureText(raw, { homeDir: "/home/testuser" }), raw);
  });

  it("strips POSIX home directory paths to tilde", () => {
    const sanitized = sanitizeProcedureText("Read /home/alice/git/app and /Users/bob.smith/.pi/agent/models.json", {
      homeDir: "/home/testuser",
    });
    assert.equal(sanitized, "Read ~/git/app and ~/.pi/agent/models.json");
  });

  it("strips Windows home directory paths to tilde", () => {
    const sanitized = sanitizeProcedureText("Open C:\\Users\\charlie\\workspace\\run.ps1", {
      homeDir: "/home/testuser",
    });
    assert.equal(sanitized, "Open ~\\workspace\\run.ps1");
  });

  it("strips custom homeDir without mangling sibling prefix directories", () => {
    const sanitized = sanitizeProcedureText(
      "Use /srv/dev/customhome/repo and keep /srv/dev/customhome_other/repo",
      { homeDir: "/srv/dev/customhome" },
    );
    assert.equal(sanitized, "Use ~/repo and keep /srv/dev/customhome_other/repo");
  });

  it("strips email addresses while preserving SSH git remotes", () => {
    const sanitized = sanitizeProcedureText(
      "Notify jane.doe@corp.example.com after cloning git@github.com:myk-org/pi-config.git",
      { homeDir: "/home/testuser" },
    );
    assert.ok(!sanitized.includes("jane.doe@corp.example.com"));
    assert.ok(sanitized.includes("<email>"));
    assert.ok(sanitized.includes("git@github.com:myk-org/pi-config.git"));
  });

  it("strips Jira ticket keys or GitHub issue refs while preserving technical standards", () => {
    const sanitized = sanitizeProcedureText(
      "Fix PROJ-1234 and issue #42 (see #1582) using UTF-8 SHA-256 ISO-8601",
      { homeDir: "/home/testuser" },
    );
    assert.ok(!sanitized.includes("PROJ-1234"));
    assert.ok(!sanitized.includes("#42"));
    assert.ok(!sanitized.includes("#1582"));
    assert.ok(sanitized.includes("<ticket>"));
    assert.ok(sanitized.includes("UTF-8 SHA-256 ISO-8601"));
  });

  it("strips UUIDs, named session IDs, or ULID session IDs", () => {
    const sanitized = sanitizeProcedureText(
      "Inspect sess_abc1234567, 550e8400-e29b-41d4-a716-446655440000, 01M8K57ZB1A9H2XKG8TYVBJDTK",
      { homeDir: "/home/testuser" },
    );
    assert.equal(sanitized, "Inspect <session-id>, <id>, <session-id>");
  });

  it("fails closed with [REDACTED:TRUNCATED] when redaction spans exceed the hard cap", () => {
    const trailingEmail = "late.secret@corp.example.com";
    const flood = `${Array.from({ length: DEFAULT_MAX_REDACTION_SPANS + 15 }, () => "a@b.co").join(" ")} ${trailingEmail}`;
    const sanitized = sanitizeProcedureText(flood, { homeDir: "/home/testuser" });
    assert.ok(sanitized.endsWith("[REDACTED:TRUNCATED]"));
    assert.ok(!sanitized.includes(trailingEmail), "sensitive data past the span cap must never survive");
  });
});

describe("evaluateProcedureCandidate (#1582)", () => {
  it("skips trivial unrevised tasks with fewer than 3 steps", () => {
    assert.equal(MIN_PROCEDURE_STEPS, 3);
    assert.equal(
      evaluateProcedureCandidate({
        title: "Quick check",
        steps: ["Run ls", "Inspect output"],
        completed: true,
      }),
      null,
    );
  });

  it("skips incomplete workflows", () => {
    assert.equal(
      evaluateProcedureCandidate({
        title: "Unfinished task",
        steps: ["Step 1", "Step 2", "Step 3"],
        completed: false,
      }),
      null,
    );
  });

  it("skips candidates whose title is blank", () => {
    assert.equal(
      evaluateProcedureCandidate({
        title: "   ",
        steps: ["Step 1", "Step 2", "Step 3"],
        completed: true,
      }),
      null,
    );
  });

  it("proposes a sanitized standalone new skill for 3 or more completed steps", () => {
    const ghTok = ["ghp", "_", "1111222233", "abcdefghijklmnopqrstuvwxyz", "ZZZZ"].join("");
    const proposal = evaluateProcedureCandidate({
      title: "Release pi-sidecar package for PROJ-99",
      steps: [
        "Build from /home/alice/git/pi-config with npm run build",
        `Authenticate with ${ghTok} and notify ops@example.com`,
        "Verify tarball checksum for session 01M8K57ZB1A9H2XKG8TYVBJDTK",
      ],
      notes: "Triggered on #1582 by jane@example.com",
      completed: true,
      homeDir: "/home/alice",
    });

    assert.ok(proposal);
    assert.equal(proposal.kind, "new-skill");
    assert.equal(proposal.overlayFor, undefined);
    assert.equal(proposal.reason, "multi-step");
    assert.equal(proposal.authorization, "user");
    assert.equal(proposal.autoWritten, false);
    assert.equal(proposal.suggestedName, "release-pi-sidecar-package-for");
    assert.equal(proposal.title, "Release pi-sidecar package for <ticket>");
    assert.ok(proposal.steps[0].includes("~/git/pi-config"));
    assert.ok(!proposal.steps[0].includes("alice"));
    assert.ok(!proposal.steps[1].includes(ghTok));
    assert.ok(proposal.steps[1].includes("[REDACTED:GHTOKEN]"));
    assert.ok(proposal.steps[1].includes("<email>"));
    assert.ok(proposal.steps[2].includes("<session-id>"));
    assert.equal(proposal.notes, "Triggered on <ticket> by <email>");
    assert.match(proposal.hint, /Reusable skill candidate/);
  });

  it("proposes an owner-revised workflow with fewer than 3 steps", () => {
    const proposal = evaluateProcedureCandidate({
      title: "Deploy local stage with worktree check",
      steps: ["Run deploy skill after verifying clean git status"],
      completed: true,
      revised: true,
    });

    assert.ok(proposal);
    assert.equal(proposal.kind, "new-skill");
    assert.equal(proposal.reason, "owner-revised");
    assert.equal(proposal.authorization, "user");
    assert.equal(proposal.autoWritten, false);
  });

  it("proposes a user-authorized overlayFor refinement for a shipped package skill", () => {
    const root = tempDir("curator-pkg-");
    const pkgDir = path.join(root, "node_modules", "pi-orchestrator-config", "skills", "pr-workflow");
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgFile = path.join(pkgDir, "SKILL.md");
    fs.writeFileSync(pkgFile, "---\nname: pr-workflow\n---\nbody\n");

    const loadedSkills: RegisteredSkillInfo[] = [
      { name: "pr-workflow", filePath: pkgFile, baseDir: pkgDir, scope: "user", origin: "package" },
    ];

    const proposal = evaluateProcedureCandidate({
      title: "Add extra Qodo check to PR workflow",
      steps: ["Open PR", "Run Qodo check", "Confirm CI checks green"],
      usedSkill: "/skill:pr-workflow",
      loadedSkills,
    });
    assert.ok(proposal);
    assert.equal(proposal.kind, "overlay");
    assert.equal(proposal.overlayFor, "pr-workflow");
    assert.equal(proposal.suggestedName, "pr-workflow-overlay");
    assert.equal(proposal.authorization, "user");
    assert.equal(proposal.autoWritten, false);
    assert.match(formatProcedureProposalNotice(proposal), /overlayFor: "pr-workflow"/);
    assert.equal(fs.existsSync(path.join(root, ".pi", "skills", "pr-workflow-overlay")), false);
  });

  it("marks authorization as adopted-skill when refining an already-adopted skill", () => {
    const root = tempDir("curator-adopted-");
    const adoptedDir = path.join(root, ".pi", "skills", "deploy");
    fs.mkdirSync(adoptedDir, { recursive: true });
    const adoptedFile = path.join(adoptedDir, "SKILL.md");
    fs.writeFileSync(adoptedFile, `---\nname: deploy\n${MARKER_LINE}\n---\nbody\n`);

    const loadedSkills: RegisteredSkillInfo[] = [
      { name: "deploy", filePath: adoptedFile, baseDir: adoptedDir, scope: "project", origin: "top-level" },
    ];

    const proposal = evaluateProcedureCandidate({
      title: "Refine deploy verification step",
      steps: ["Verify reload.done", "Run smoke check", "Inspect logs"],
      usedSkill: "deploy",
      loadedSkills,
    });
    assert.ok(proposal);
    assert.equal(proposal.kind, "overlay");
    assert.equal(proposal.overlayFor, "deploy");
    assert.equal(proposal.authorization, "adopted-skill");
    assert.equal(proposal.autoWritten, false);
  });

  it("rejects malformed traversal skill names without leaking them into overlayFor", () => {
    const proposal = evaluateProcedureCandidate({
      title: "Clean workspace caches",
      steps: ["Clear dist", "Clear cache", "Re-run tests"],
      usedSkill: "../../home/alice/.ssh",
      homeDir: "/home/alice",
    });
    assert.ok(proposal);
    assert.equal(proposal.kind, "new-skill");
    assert.equal(proposal.overlayFor, undefined);
  });
});

describe("appendProcedureCandidate & readProcedureCandidates (#1636)", () => {
  it("writes sanitized standalone candidate records to procedure-candidates.jsonl", () => {
    const cwd = tempDir("curator-queue-standalone-");
    const standalone = evaluateProcedureCandidate({
      title: "Release package from /home/alice/repo",
      steps: ["Build", "Verify", "Publish"],
      homeDir: "/home/alice",
    });
    assert.ok(standalone);

    assert.equal(appendProcedureCandidate(cwd, standalone), true);

    const records = readProcedureCandidates(cwd);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "new-skill");
    assert.equal(records[0].title, "Release package from ~/repo");
    assert.equal(records[0].overlayFor, undefined);
    assert.ok(records[0].timestamp.length > 0);
  });

  it("creates procedure-candidates.jsonl with 0o600 permissions", () => {
    const cwd = tempDir("curator-queue-perms-");
    const proposal = evaluateProcedureCandidate({
      title: "Check queue file mode",
      steps: ["One", "Two", "Three"],
    });
    assert.ok(proposal);

    assert.equal(appendProcedureCandidate(cwd, proposal), true);
    const queueFile = procedureCandidateQueuePath(cwd);
    assert.equal(fs.statSync(queueFile).mode & 0o777, 0o600);
  });

  it("preserves overlayFor on overlay candidate records", () => {
    const cwd = tempDir("curator-queue-overlay-");
    const overlay = evaluateProcedureCandidate({
      title: "Refine PR workflow",
      steps: ["Open PR", "Run checks", "Verify"],
      usedSkill: "pr-workflow",
    });
    assert.ok(overlay);

    assert.equal(appendProcedureCandidate(cwd, overlay), true);

    const records = readProcedureCandidates(cwd);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "overlay");
    assert.equal(records[0].overlayFor, "pr-workflow");
  });

  it("caps queued candidates at PROCEDURE_CANDIDATES_MAX_ENTRIES keeping the newest entries", () => {
    const cwd = tempDir("curator-cap-");
    const total = PROCEDURE_CANDIDATES_MAX_ENTRIES + 12;
    for (let i = 1; i <= total; i++) {
      const proposal = evaluateProcedureCandidate({
        title: `Workflow number ${i}`,
        steps: [`Step ${i}a`, `Step ${i}b`, `Step ${i}c`],
      });
      assert.ok(proposal);
      assert.equal(appendProcedureCandidate(cwd, proposal), true);
    }

    const records = readProcedureCandidates(cwd);
    assert.equal(records.length, PROCEDURE_CANDIDATES_MAX_ENTRIES);
    assert.equal(records[0].title, "Workflow number 13");
    assert.equal(records[records.length - 1].title, `Workflow number ${total}`);
  });

  it("fails soft without throwing when the queue path cannot be written", () => {
    const cwd = tempDir("curator-failsoft-");
    const piDir = path.join(cwd, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    // Block .pi/memory directory creation with a regular file
    fs.writeFileSync(path.join(piDir, "memory"), "not-a-dir");

    const proposal = evaluateProcedureCandidate({
      title: "Workflow that fails soft",
      steps: ["One", "Two", "Three"],
    });
    assert.ok(proposal);
    assert.equal(appendProcedureCandidate(cwd, proposal), false);
    assert.deepEqual(readProcedureCandidates(cwd), []);
  });

  it("refuses unlocked append when the queue lock is held by a live process", () => {
    const cwd = tempDir("curator-lock-contended-");
    const queueFile = procedureCandidateQueuePath(cwd);
    const lockFile = `${queueFile}.wlock`;
    // Spawn a distinct live same-UID child process to hold the PID lockfile
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    assert.ok(holder.pid && holder.pid !== process.pid);
    fs.writeFileSync(lockFile, String(holder.pid), { mode: 0o600 });
    try {
      const proposal = evaluateProcedureCandidate({
        title: "Contended workflow",
        steps: ["One", "Two", "Three"],
      });
      assert.ok(proposal);
      assert.equal(appendProcedureCandidate(cwd, proposal), false);
      assert.equal(fs.existsSync(queueFile), false);
    } finally {
      try { holder.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    }
  });

  it("drains processed lines under lock while preserving concurrently appended entries", () => {
    const cwd = tempDir("curator-drain-");
    const first = evaluateProcedureCandidate({
      title: "Earlier workflow",
      steps: ["One", "Two", "Three"],
    });
    const concurrent = evaluateProcedureCandidate({
      title: "Concurrent workflow appended during dream",
      steps: ["Alpha", "Beta", "Gamma"],
    });
    assert.ok(first);
    assert.ok(concurrent);

    assert.equal(appendProcedureCandidate(cwd, first), true);
    const snapshot = snapshotProcedureQueueLines(cwd);
    assert.equal(snapshot.length, 1);

    // Simulate another task completing while Dream is running
    assert.equal(appendProcedureCandidate(cwd, concurrent), true);

    const drained = drainProcedureCandidates(cwd, snapshot);
    assert.equal(drained, 1);
    const remaining = readProcedureCandidates(cwd);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].title, "Concurrent workflow appended during dream");
  });
});

describe("registerSkillMaintenance post-task curator hook (#1582, #1636)", () => {
  function runThreeTaskPackageSkillWorkflow(cwd: string) {
    const pkgDir = path.join(cwd, "node_modules", "pkg", "skills", "pr-workflow");
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgFile = path.join(pkgDir, "SKILL.md");
    fs.writeFileSync(pkgFile, "---\nname: pr-workflow\n---\nbody\n");

    const { emit, messages, notifications } = createCuratorHarness([
      { name: "pr-workflow", filePath: pkgFile, baseDir: pkgDir, scope: "user", origin: "package" },
    ]);
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("input", { text: "Follow /skill:pr-workflow for /home/alice/repo" }, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    emit(
      "tool_result",
      {
        toolCallId: "c1",
        toolName: "TaskBulkCreate",
        input: { tasks: [] },
        content: textContent(
          "Created 3 tasks:\n#1: Prepare branch in /home/alice/repo\n#2: Run gates for PROJ-55\n#3: Notify bob@example.com",
        ),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "t1",
        toolName: "TaskUpdate",
        input: { taskId: "1", status: "completed" },
        content: textContent("Updated task #1 status\nOpen tasks: #2, #3"),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "t2",
        toolName: "TaskBulkUpdate",
        input: {
          updates: [
            { taskId: "2", status: "completed" },
            { taskId: "3", status: "completed" },
          ],
        },
        content: textContent("Updated 2 task(s):\n#2: status\n#3: status\nAll tasks completed"),
        isError: false,
      },
      ctx,
    );
    return { messages, notifications };
  }

  it("emits zero notifications when completing 3 tasks created via TaskBulkCreate", () => {
    const cwd = tempDir("curator-hook-silent-");
    const { messages, notifications } = runThreeTaskPackageSkillWorkflow(cwd);

    assert.equal(notifications.length, 0);
    assert.equal(messages.length, 0);
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "skills")), false);
  });

  it("queues sanitized overlay candidate from TaskBulkCreate subjects on completion", () => {
    const cwd = tempDir("curator-hook-create-");
    runThreeTaskPackageSkillWorkflow(cwd);

    const queued = readProcedureCandidates(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].kind, "overlay");
    assert.equal(queued[0].overlayFor, "pr-workflow");
    assert.equal(queued[0].title, "Prepare branch in ~/repo");
    assert.deepEqual(queued[0].steps, [
      "Prepare branch in ~/repo",
      "Run gates for <ticket>",
      "Notify <email>",
    ]);
    assert.ok(!JSON.stringify(queued[0]).includes("alice"));
    assert.ok(!JSON.stringify(queued[0]).includes("bob@example.com"));
  });

  it("retains completed task state for retry when queue write fails", () => {
    const cwd = tempDir("curator-hook-retry-");
    const piDir = path.join(cwd, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    const blocker = path.join(piDir, "memory");
    fs.writeFileSync(blocker, "blocked");

    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    for (const [id, subject] of [
      ["1", "First retry step"],
      ["2", "Second retry step"],
      ["3", "Third retry step"],
    ] as const) {
      emit(
        "tool_result",
        {
          toolCallId: `t-${id}`,
          toolName: "TaskUpdate",
          input: { taskId: id, status: "completed", subject },
          content: textContent(`Updated task #${id} status`),
          isError: false,
        },
        ctx,
      );
    }
    assert.equal(readProcedureCandidates(cwd).length, 0);

    // Unblock .pi/memory so a subsequent completion retries with preserved steps
    fs.unlinkSync(blocker);
    emit(
      "tool_result",
      {
        toolCallId: "t-4",
        toolName: "TaskUpdate",
        input: { taskId: "4", status: "completed", subject: "Fourth retry step" },
        content: textContent("Updated task #4 status"),
        isError: false,
      },
      ctx,
    );

    assert.equal(notifications.length, 0);
    const queued = readProcedureCandidates(cwd);
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0].steps, [
      "First retry step",
      "Second retry step",
      "Third retry step",
      "Fourth retry step",
    ]);
  });

  it("ignores refused user-assigned or missing task completion responses", () => {
    const cwd = tempDir("curator-hook-refused-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    emit(
      "tool_result",
      {
        toolCallId: "r1",
        toolName: "TaskUpdate",
        input: { taskId: "1", status: "completed", subject: "Owner merge step" },
        content: textContent("Task #1: only the user may start or complete a user-assigned task"),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "r2",
        toolName: "TaskUpdate",
        input: { taskId: "99", status: "completed", subject: "Missing task" },
        content: textContent("Task #99 not found"),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "r3",
        toolName: "TaskBulkUpdate",
        input: {
          updates: [
            { taskId: "1", status: "completed", subject: "Owner merge step" },
            { taskId: "99", status: "completed", subject: "Missing task" },
          ],
        },
        content: textContent(
          "Updated 0 task(s):\n#99: not found\n#1: only the user may start or complete a user-assigned task",
        ),
        isError: false,
      },
      ctx,
    );

    assert.equal(notifications.length, 0);
    assert.equal(readProcedureCandidates(cwd).length, 0);
  });

  it("deduplicates repeated completions of the same taskId", () => {
    const cwd = tempDir("curator-hook-dedup-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    for (let i = 1; i <= 3; i++) {
      emit(
        "tool_result",
        {
          toolCallId: `dup-${i}`,
          toolName: "TaskUpdate",
          input: { taskId: "1", status: "completed", subject: "Single repeated task" },
          content: textContent("Updated task #1 status\nAll tasks completed"),
          isError: false,
        },
        ctx,
      );
    }

    assert.equal(notifications.length, 0);
    assert.equal(readProcedureCandidates(cwd).length, 0);
  });

  it("queues an owner-revised proposal silently when an existing task subject is revised before completion", () => {
    const cwd = tempDir("curator-hook-revised-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    emit(
      "tool_result",
      {
        toolCallId: "c1",
        toolName: "TaskCreate",
        input: { subject: "Deploy local build" },
        content: textContent("Task #1 created successfully: Deploy local build"),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "rev1",
        toolName: "TaskUpdate",
        input: { taskId: "1", subject: "Deploy local build after clean tree check" },
        content: textContent("Updated task #1 subject\nOpen tasks: #1"),
        isError: false,
      },
      ctx,
    );
    emit(
      "tool_result",
      {
        toolCallId: "done1",
        toolName: "TaskUpdate",
        input: { taskId: "1", status: "completed" },
        content: textContent("Updated task #1 status\nAll tasks completed"),
        isError: false,
      },
      ctx,
    );

    assert.equal(notifications.length, 0);
    const queued = readProcedureCandidates(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].reason, "owner-revised");
    assert.equal(queued[0].title, "Deploy local build after clean tree check");
  });

  it("does not repeat stale queued proposals on subsequent tasks after queueing once", () => {
    const cwd = tempDir("curator-hook-no-repeat-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    for (const [id, subject] of [
      ["1", "First workflow step"],
      ["2", "Second workflow step"],
      ["3", "Third workflow step"],
      ["4", "Unrelated fourth step"],
      ["5", "Unrelated fifth step"],
    ] as const) {
      emit(
        "tool_result",
        {
          toolCallId: `t-${id}`,
          toolName: "TaskUpdate",
          input: { taskId: id, status: "completed", subject },
          content: textContent(`Updated task #${id} status`),
          isError: false,
        },
        ctx,
      );
    }

    assert.equal(notifications.length, 0);
    const queued = readProcedureCandidates(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].title, "First workflow step");
  });

  it("queues an owner-revised proposal silently when TaskGet reads an owner-completed task with a completion note", () => {
    const cwd = tempDir("curator-hook-owner-done-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    emit(
      "tool_result",
      {
        toolCallId: "get-owner",
        toolName: "TaskGet",
        input: { taskId: "5" },
        content: textContent(
          [
            "Task #5: Verify staging deploy in /home/alice/repo",
            "Status: completed",
            "Completed by: user",
            "Completion note: Switched flag order before restarting daemon",
          ].join("\n"),
        ),
        isError: false,
      },
      ctx,
    );

    assert.equal(notifications.length, 0);
    const queued = readProcedureCandidates(cwd);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].title, "Verify staging deploy in ~/repo");
    assert.ok(!JSON.stringify(queued[0]).includes("alice"));
  });

  it("ignores repeated TaskGet reads of the same already-queued owner-completed task", () => {
    const cwd = tempDir("curator-hook-owner-dedup-");
    const { emit, notifications } = createCuratorHarness();
    const ctx = makeCtx(cwd, notifications);

    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    const payload = {
      toolName: "TaskGet",
      input: { taskId: "5" },
      content: textContent(
        [
          "Task #5: Verify staging deploy",
          "Status: completed",
          "Completed by: user",
          "Completion note: Adjusted flag order",
        ].join("\n"),
      ),
      isError: false,
    };

    emit("tool_result", { toolCallId: "get-1", ...payload }, ctx);
    emit("tool_result", { toolCallId: "get-2", ...payload }, ctx);

    assert.equal(notifications.length, 0);
    assert.equal(readProcedureCandidates(cwd).length, 1);
  });
});
