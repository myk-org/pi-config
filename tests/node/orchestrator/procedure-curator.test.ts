/**
 * Unit tests for post-task procedure/overlay skill curator (issue #1582).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateProcedureCandidate,
  formatProcedureProposalNotice,
  MARKER_LINE,
  MIN_PROCEDURE_STEPS,
  registerSkillMaintenance,
  sanitizeProcedureText,
  type RegisteredSkillInfo,
} from "../../../extensions/orchestrator/skill-maintenance.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const cleanups: Array<() => void> = [];
function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("sanitizeProcedureText (#1582)", () => {
  it("strips built-in credentials, URL passwords, Bearer tokens, and inline KV secrets", () => {
    const ghTok = ["ghp", "_", "1234567890", "abcdefghijklmnopqrstuvwxyz", "ABCD"].join("");
    const bearerTok = ["bearer", "secret", "token", "9876543210"].join("_");
    const dbPass = ["prod", "DbPass", "9876"].join("");
    const raw = [
      `Run curl -H "Authorization: Bearer ${bearerTok}" https://api.example.com`,
      `Export token ${ghTok}`,
      `Connect postgres://admin:${dbPass}@db.internal:5432/app`,
      `Set API_KEY=supersecretvalue123 and keep DEBUG_PASSWORD=false and TOKEN=$GITHUB_TOKEN`,
    ].join("\n");

    const sanitized = sanitizeProcedureText(raw, { homeDir: "/home/testuser" });
    assert.ok(!sanitized.includes(ghTok));
    assert.ok(!sanitized.includes(bearerTok));
    assert.ok(!sanitized.includes(dbPass));
    assert.ok(!sanitized.includes("supersecretvalue123"));
    assert.match(sanitized, /Authorization: Bearer \[REDACTED:BEARER\]/);
    assert.match(sanitized, /\[REDACTED:GHTOKEN\]/);
    assert.match(sanitized, /postgres:\/\/admin:\[REDACTED:URLPASS\]@db\.internal:5432\/app/);
    assert.match(sanitized, /API_KEY=\[REDACTED\]/);
    assert.ok(sanitized.includes("DEBUG_PASSWORD=false"), "non-secret booleans stay readable");
    assert.ok(sanitized.includes("TOKEN=$GITHUB_TOKEN"), "env var templates stay readable");
  });

  it("strips POSIX, Windows, and custom home directory paths without mangling sibling prefixes", () => {
    const raw = [
      "Read /home/alice/git/app/config.yaml",
      "Check /Users/bob.smith/.pi/agent/models.json",
      "Open C:\\Users\\charlie\\workspace\\run.ps1",
      "Use /srv/dev/customhome/repo and keep /srv/dev/customhome_other/repo",
    ].join("\n");

    const sanitized = sanitizeProcedureText(raw, { homeDir: "/srv/dev/customhome" });
    assert.ok(sanitized.includes("~/git/app/config.yaml"));
    assert.ok(sanitized.includes("~/.pi/agent/models.json"));
    assert.ok(sanitized.includes("~\\workspace\\run.ps1"));
    assert.ok(sanitized.includes("~/repo"));
    assert.ok(sanitized.includes("/srv/dev/customhome_other/repo"));
    assert.ok(!sanitized.includes("alice"));
    assert.ok(!sanitized.includes("bob.smith"));
    assert.ok(!sanitized.includes("charlie"));
  });

  it("strips emails, ticket/PR IDs, UUIDs, and session IDs while keeping technical tokens and SSH remotes", () => {
    const raw = [
      "Notify jane.doe@corp.example.com about PROJ-1234 and issue #42 (see #1582)",
      "Inspect sess_abc1234567, 550e8400-e29b-41d4-a716-446655440000, and 01M8K57ZB1A9H2XKG8TYVBJDTK",
      "Clone git@github.com:myk-org/pi-config.git and verify UTF-8 SHA-256 ISO-8601",
    ].join("\n");

    const sanitized = sanitizeProcedureText(raw, { homeDir: "/home/testuser" });
    assert.ok(!sanitized.includes("jane.doe@corp.example.com"));
    assert.ok(!sanitized.includes("PROJ-1234"));
    assert.ok(!sanitized.includes("#42"));
    assert.ok(!sanitized.includes("#1582"));
    assert.ok(!sanitized.includes("sess_abc1234567"));
    assert.ok(!sanitized.includes("550e8400-e29b-41d4-a716-446655440000"));
    assert.ok(!sanitized.includes("01M8K57ZB1A9H2XKG8TYVBJDTK"));

    assert.ok(sanitized.includes("<email>"));
    assert.ok(sanitized.includes("<ticket>"));
    assert.ok(sanitized.includes("<id>"));
    assert.ok(sanitized.includes("<session-id>"));
    assert.ok(sanitized.includes("git@github.com:myk-org/pi-config.git"), "SSH git remote preserved");
    assert.ok(sanitized.includes("UTF-8 SHA-256 ISO-8601"), "technical standards preserved");
  });
});

describe("evaluateProcedureCandidate (#1582)", () => {
  it("skips incomplete, blank, or trivial unrevised tasks (< 3 steps)", () => {
    assert.equal(MIN_PROCEDURE_STEPS, 3);
    assert.equal(
      evaluateProcedureCandidate({
        title: "Quick check",
        steps: ["Run ls", "Inspect output"],
        completed: true,
      }),
      null,
    );
    assert.equal(
      evaluateProcedureCandidate({
        title: "Unfinished task",
        steps: ["Step 1", "Step 2", "Step 3"],
        completed: false,
      }),
      null,
    );
    assert.equal(
      evaluateProcedureCandidate({
        title: "   ",
        steps: ["Step 1", "Step 2", "Step 3"],
        completed: true,
      }),
      null,
    );
  });

  it("proposes a sanitized standalone new skill for >= 3 completed steps without writing files", () => {
    const ghTok = ["ghp", "_", "1111222233", "abcdefghijklmnopqrstuvwxyz", "ZZZZ"].join("");
    const proposal = evaluateProcedureCandidate({
      title: "Release pi-sidecar package for PROJ-99",
      steps: [
        "Build from /home/alice/git/pi-config with npm run build",
        `Authenticate with ${ghTok} and notify ops@example.com`,
        "Verify tarball checksum and tag release for session 01M8K57ZB1A9H2XKG8TYVBJDTK",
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
    assert.equal(proposal.steps.length, 3);
    assert.ok(proposal.steps[0].includes("~/git/pi-config"));
    assert.ok(!proposal.steps[0].includes("alice"));
    assert.ok(!proposal.steps[1].includes(ghTok));
    assert.ok(proposal.steps[1].includes("[REDACTED:GHTOKEN]"));
    assert.ok(proposal.steps[1].includes("<email>"));
    assert.ok(proposal.steps[2].includes("<session-id>"));
    assert.equal(proposal.notes, "Triggered on <ticket> by <email>");
    assert.match(proposal.hint, /Reusable skill candidate/);
  });

  it("proposes an owner-revised workflow even with fewer than 3 steps", () => {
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

  it("proposes an overlayFor refinement for package vs adopted skills and rejects invalid skill names", () => {
    const root = tempDir("curator-skills-");
    const pkgDir = path.join(root, "node_modules", "pi-orchestrator-config", "skills", "pr-workflow");
    const adoptedDir = path.join(root, ".pi", "skills", "deploy");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(adoptedDir, { recursive: true });
    const pkgFile = path.join(pkgDir, "SKILL.md");
    const adoptedFile = path.join(adoptedDir, "SKILL.md");
    fs.writeFileSync(pkgFile, "---\nname: pr-workflow\n---\nbody\n");
    fs.writeFileSync(adoptedFile, `---\nname: deploy\n${MARKER_LINE}\n---\nbody\n`);

    const loadedSkills: RegisteredSkillInfo[] = [
      { name: "pr-workflow", filePath: pkgFile, baseDir: pkgDir, scope: "user", origin: "package" },
      { name: "deploy", filePath: adoptedFile, baseDir: adoptedDir, scope: "project", origin: "top-level" },
    ];

    // Package skill -> overlay with user authorization (never editable directly)
    const pkgOverlay = evaluateProcedureCandidate({
      title: "Add extra Qodo check to PR workflow",
      steps: ["Open PR", "Run Qodo check", "Confirm CI checks green"],
      usedSkill: "/skill:pr-workflow",
      loadedSkills,
    });
    assert.ok(pkgOverlay);
    assert.equal(pkgOverlay.kind, "overlay");
    assert.equal(pkgOverlay.overlayFor, "pr-workflow");
    assert.equal(pkgOverlay.suggestedName, "pr-workflow-overlay");
    assert.equal(pkgOverlay.authorization, "user");
    assert.equal(pkgOverlay.autoWritten, false);
    assert.match(formatProcedureProposalNotice(pkgOverlay), /overlayFor: "pr-workflow"/);

    // Adopted skill -> overlay with adopted-skill authorization (still never auto-written)
    const adoptedOverlay = evaluateProcedureCandidate({
      title: "Refine deploy verification step",
      steps: ["Verify reload.done", "Run smoke check", "Inspect logs"],
      usedSkill: "deploy",
      loadedSkills,
    });
    assert.ok(adoptedOverlay);
    assert.equal(adoptedOverlay.kind, "overlay");
    assert.equal(adoptedOverlay.overlayFor, "deploy");
    assert.equal(adoptedOverlay.authorization, "adopted-skill");
    assert.equal(adoptedOverlay.autoWritten, false);

    // Malformed / traversal skill name must never leak into overlayFor
    const badSkill = evaluateProcedureCandidate({
      title: "Clean workspace caches",
      steps: ["Clear dist", "Clear cache", "Re-run tests"],
      usedSkill: "../../home/alice/.ssh",
      loadedSkills,
      homeDir: "/home/alice",
    });
    assert.ok(badSkill);
    assert.equal(badSkill.kind, "new-skill");
    assert.equal(badSkill.overlayFor, undefined);

    // Verify no overlay file was auto-written anywhere under root
    assert.equal(fs.existsSync(path.join(root, ".pi", "skills", "pr-workflow-overlay")), false);
  });
});

describe("registerSkillMaintenance post-task curator hook (#1582)", () => {
  it("surfaces a non-intrusive status hint after >= 3 completed tasks without writing files or steering", () => {
    const cwd = tempDir("curator-hook-");
    const pkgDir = path.join(cwd, "node_modules", "pkg", "skills", "pr-workflow");
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgFile = path.join(pkgDir, "SKILL.md");
    fs.writeFileSync(pkgFile, "---\nname: pr-workflow\n---\nbody\n");

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const messages: Array<{ msg: any; opts: any }> = [];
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
      getCommands: () => [
        {
          name: "skill:pr-workflow",
          source: "skill",
          sourceInfo: { path: pkgFile, baseDir: path.dirname(pkgDir), scope: "user", origin: "package" },
        },
      ],
    };
    const emit = (event: string, payload: any, ctx: any) => {
      for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
    };

    registerSkillMaintenance(pi);

    const notifications: Array<{ text: string; level: string }> = [];
    const ctx = {
      cwd,
      sessionManager: { getSessionId: () => "sess-curator" },
      ui: {
        notify: (text: string, level = "info") => notifications.push({ text, level }),
      },
    };

    emit("session_start", {}, ctx);
    emit("input", { text: "Follow /skill:pr-workflow for /home/alice/repo" }, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);

    emit(
      "tool_result",
      {
        toolCallId: "t1",
        toolName: "TaskUpdate",
        input: { taskId: "1", status: "completed", subject: "Prepare branch in /home/alice/repo" },
        isError: false,
      },
      ctx,
    );
    assert.equal(notifications.length, 0, "no proposal before 3 steps");

    emit(
      "tool_result",
      {
        toolCallId: "t2",
        toolName: "TaskBulkUpdate",
        input: {
          updates: [
            { taskId: "2", status: "completed", subject: "Run gates for PROJ-55" },
            { taskId: "3", status: "completed", subject: "Notify bob@example.com" },
          ],
        },
        isError: false,
      },
      ctx,
    );

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "info");
    assert.match(notifications[0].text, /overlayFor: "pr-workflow"/);
    assert.ok(!notifications[0].text.includes("alice"));
    assert.equal(messages.length, 0, "must remain non-intrusive without steering or triggering a turn");
    assert.equal(fs.existsSync(path.join(cwd, ".pi", "skills")), false, "must never auto-write skill files");
  });
});
