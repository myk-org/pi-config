/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  clearMandatorySkillsReloadState,
  formatMandatorySkillBlockReason,
  hasRequireBeforeWork,
  invalidateMandatorySkillsCache,
  isPrWorkStartingBashCommand,
  isPrWorkStartingTaskText,
  isWorkStartingBashCommand,
  parseRequireBeforeWorkMode,
  registerMandatorySkills,
} from "../../../extensions/orchestrator/mandatory-skills.js";
import {
  getSkillInstructionLineRange,
} from "../../../extensions/shared/skill-frontmatter.js";
import { getPiLogPath, setLogLevelPin } from "../../../extensions/shared/file-logger.js";
import { checkDelegatedTaskGuard, setDelegatedTaskGuard } from "../../../extensions/shared/delegated-task-guard.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const cleanups: Array<() => void> = [];

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProject(): { cwd: string; skillsRoot: string } {
  const cwd = tempDir("mandatory-skills-");
  const skillsRoot = path.join(cwd, ".pi", "skills");
  fs.mkdirSync(skillsRoot, { recursive: true });
  return { cwd, skillsRoot };
}

function writeSkill(root: string, name: string, content: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

function requiredSkillContent(name: string): string {
  return `---\nname: ${name}\ndescription: Generic required skill\nrequire-before-work: true\n---\n\n# ${name}\n`;
}

function requiredPrSkillContent(name: string): string {
  return `---\nname: ${name}\ndescription: PR-scoped required skill\nrequire-before-work: pr\n---\n\n# ${name}\n`;
}

function makeSkillCommand(name: string, filePath: string): Record<string, unknown> {
  const abs = path.resolve(filePath);
  return {
    name: `skill:${name}`,
    source: "skill",
    sourceInfo: {
      path: abs,
      baseDir: path.dirname(path.dirname(abs)),
      scope: "project",
      origin: "top-level",
    },
  };
}

function makeLinkedWorktreeProject(): {
  mainRoot: string;
  worktreeCwd: string;
  skillPath: string;
} {
  const mainRoot = tempDir("mandatory-skills-main-");
  const wtParent = tempDir("mandatory-skills-wt-");
  const worktreeCwd = path.join(wtParent, "linked");
  const gitEnv = isolatedGitEnv();

  fs.mkdirSync(path.join(mainRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(mainRoot, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: mainRoot, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: mainRoot, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: mainRoot, env: gitEnv });
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", worktreeCwd], {
    cwd: mainRoot,
    env: gitEnv,
  });

  const skillsRoot = path.join(worktreeCwd, ".pi", "skills");
  fs.mkdirSync(skillsRoot, { recursive: true });
  const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
  return { mainRoot, worktreeCwd, skillPath };
}

function createMockPi(getCommandsImpl?: () => unknown[]) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi: any = {
    sendMessage: (message: any, options: any) => void sent.push({ message, options }),
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    ...(getCommandsImpl ? { getCommands: getCommandsImpl } : {}),
  };
  const emit = (event: string, payload: any, ctx: any = {}) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };
  return { pi, handlers, emit, sent };
}

function registerParent(pi: any): void {
  withSubagentChildEnv(undefined, () => {
    const mandatory = registerMandatorySkills(pi);
    mandatory.registerSkillReadTracking();
  });
}

function inTempLogHome(sid: string, body: (home: string) => void): void {
  const home = tempDir(`mandatory-skills-log-${sid}-`);
  const savedHome = process.env.HOME;
  const savedSid = (globalThis as any).__piConfigSessionId;
  process.env.HOME = home;
  (globalThis as any).__piConfigSessionId = sid;
  setLogLevelPin("mandatory-skills", "warn");
  try {
    body(home);
  } finally {
    setLogLevelPin("mandatory-skills", null);
    if (savedSid === undefined) delete (globalThis as any).__piConfigSessionId;
    else (globalThis as any).__piConfigSessionId = savedSid;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  invalidateMandatorySkillsCache();
  clearMandatorySkillsReloadState();
  setDelegatedTaskGuard(null);
});

// ── Frontmatter parsing ─────────────────────────────────────────────────────

describe("hasRequireBeforeWork", () => {
  it("parses valid or invalid frontmatter values accurately", () => {
    const cases: ReadonlyArray<[string, string, boolean]> = [
      ["lowercase true", "---\nname: team-workflow\nrequire-before-work: true\n---\n", true],
      ["Titlecase True", "---\nname: team-workflow\nrequire-before-work: True\n---\n", true],
      ["uppercase TRUE", "---\nname: team-workflow\nrequire-before-work: TRUE\n---\n", true],
      ["work mode", "---\nname: team-workflow\nrequire-before-work: work\n---\n", true],
      ["pr mode", "---\nname: team-workflow\nrequire-before-work: pr\n---\n", true],
      ["quoted pr mode", '---\nname: team-workflow\nrequire-before-work: "pr"\n---\n', true],
      ["pr with trailing comment", "---\nname: team-workflow\nrequire-before-work: pr # PR only\n---\n", true],
      ["invalid mode", "---\nname: team-workflow\nrequire-before-work: maybe\n---\n", false],
      ["double-quoted true", '---\nname: team-workflow\nrequire-before-work: "true"\n---\n', true],
      ["single-quoted true", "---\nname: team-workflow\nrequire-before-work: 'true'\n---\n", true],
      ["unquoted trailing # comment", "---\nname: team-workflow\nrequire-before-work: true # enforce\n---\n", true],
      ["quoted trailing # comment", '---\nname: team-workflow\nrequire-before-work: "True" # enforce\n---\n', true],
      ["UTF-8 BOM with LF", "\uFEFF---\nname: team-workflow\nrequire-before-work: true\n---\n", true],
      ["UTF-8 BOM with CRLF", "\uFEFF---\r\nname: team-workflow\r\nrequire-before-work: TRUE # enforce\r\n---\r\nbody", true],
      ["duplicate key last true", "---\nrequire-before-work: false\nrequire-before-work: true\n---\n", true],
      ["duplicate key last false", "---\nrequire-before-work: true\nrequire-before-work: false\n---\n", false],
      ["explicit false", "---\nname: team-workflow\nrequire-before-work: false\n---\n", false],
      ["commented out key", "---\nname: team-workflow\n# require-before-work: true\n---\n", false],
      ["indented key", "---\nname: team-workflow\n  require-before-work: true\n---\n", false],
      ["body match after closing delimiter", "---\nname: team-workflow\n---\nrequire-before-work: true\n", false],
      ["invalid trailing text after double quote", '---\nrequire-before-work: "true" extra\n---\n', false],
      ["invalid trailing text after single quote", "---\nrequire-before-work: 'true' extra\n---\n", false],
      ["unclosed quote", '---\nrequire-before-work: "true\n---\n', false],
      ["hash without whitespace", "---\nrequire-before-work: true#notcomment\n---\n", false],
      ["empty value", "---\nrequire-before-work:   \n---\n", false],
      ["missing frontmatter", "require-before-work: true\n", false],
    ];

    for (const [label, content, expected] of cases) {
      assert.equal(hasRequireBeforeWork(content), expected, `case: ${label}`);
    }
  });
});

describe("parseRequireBeforeWorkMode", () => {
  it("returns work, pr, or null for valid and invalid frontmatter values", () => {
    const cases: ReadonlyArray<[string, string, "work" | "pr" | null]> = [
      ["true", "---\nrequire-before-work: true\n---\n", "work"],
      ["work", "---\nrequire-before-work: work\n---\n", "work"],
      ["quoted work", '---\nrequire-before-work: "WORK"\n---\n', "work"],
      ["pr", "---\nrequire-before-work: pr\n---\n", "pr"],
      ["quoted pr", "---\nrequire-before-work: 'PR'\n---\n", "pr"],
      ["false", "---\nrequire-before-work: false\n---\n", null],
      ["invalid", "---\nrequire-before-work: maybe\n---\n", null],
      ["absent", "---\nname: team-workflow\n---\n", null],
      ["last key wins", "---\nrequire-before-work: pr\nrequire-before-work: true\n---\n", "work"],
    ];

    for (const [label, content, expected] of cases) {
      assert.equal(parseRequireBeforeWorkMode(content), expected, `case: ${label}`);
    }
  });
});

// ── Gate behavior ───────────────────────────────────────────────────────────

describe("registerMandatorySkills", () => {

  it("blocks every work-starting tool before mandatory skill is read", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const expectedReason = `⛔ Mandatory skill not loaded yet: read ${skillPath} (team-workflow) first before editing, creating tasks, or delegating work.`;
    assert.equal(
      formatMandatorySkillBlockReason([{ name: "team-workflow", filePath: skillPath, realPath: fs.realpathSync(skillPath) }]),
      expectedReason,
    );

    const toolCases: ReadonlyArray<[string, Record<string, unknown>]> = [
      ["edit", { path: path.join(cwd, "src", "index.ts") }],
      ["write", { path: path.join(cwd, "src", "new.ts"), content: "export {};\n" }],
      ["subagent", { agent: "ts-expert", task: "inspect module" }],
      ["TaskCreate", { subject: "Implement feature" }],
      ["TaskBulkCreate", { tasks: [{ subject: "Step 1" }] }],
    ];

    for (const [toolName, input] of toolCases) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-${toolName}`, input }, { cwd });
      assert.equal(res?.block, true, `${toolName} should be blocked`);
    }
  });

  it("sends the skill text once with the refusal and opens the gate when it arrives", async () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit, sent } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);
    const edit = (id: string) => emit("tool_call", { toolName: "edit", toolCallId: id, input: { path: "src/a.ts" } }, { cwd });

    assert.match(edit("a")?.reason, /follows in the next message/);
    assert.equal(edit("b")?.block, true, "a call of the same turn was made without the skill");
    await Promise.resolve();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.deliverAs, "steer");
    assert.ok(sent[0].message.content.includes("# team-workflow"));

    emit("agent_end", {});
    assert.equal(edit("c")?.block, true);
    await Promise.resolve();
    assert.equal(sent.length, 2, "sent again after an abort dropped the first one");
    emit("message_start", { message: { role: "custom", ...sent[1].message } });
    assert.equal(edit("d"), undefined);

    // A compaction removes the text. It comes back in the same run, or with the next prompt.
    for (const [i, running, deliverAs] of [[2, true, "steer"], [3, false, "nextTurn"]] as const) {
      emit(running ? "agent_start" : "agent_end", {});
      emit("session_compact", {});
      await Promise.resolve();
      assert.equal(sent.length, i + 1);
      assert.equal(sent[i].options.deliverAs, deliverAs);
      assert.ok(!sent[i].options.triggerTurn);
      emit("message_start", { message: { role: "custom", ...sent[i].message } });
      assert.equal(edit(`e${i}`), undefined);
    }

    fs.appendFileSync(skillPath, "x".repeat(60_000));
    emit("session_compact", {});
    assert.match(edit("f")?.reason, /: read .*SKILL\.md/, "a long skill is left to the read tool");
    emit("session_compact", {});
    assert.equal(sent.length, 4, "a skill that was not loaded is not sent");
  });

  it("blocks write through symlink inside .pi/tmp escaping outside .pi/tmp", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const tmpDir = path.join(cwd, ".pi", "tmp");
    const outsideDir = path.join(cwd, "outside");
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "original\n", "utf8");

    const dirLink = path.join(tmpDir, "escape-dir");
    const fileLink = path.join(tmpDir, "escape-file.txt");
    fs.symlinkSync(outsideDir, dirLink);
    fs.symlinkSync(outsideFile, fileLink);

    const resViaDir = emit(
      "tool_call",
      { toolName: "write", toolCallId: "tc-link-dir", input: { path: path.join(dirLink, "owned.txt") } },
      { cwd },
    );
    assert.equal(resViaDir?.block, true);

    const resViaFile = emit(
      "tool_call",
      { toolName: "write", toolCallId: "tc-link-file", input: { path: fileLink } },
      { cwd },
    );
    assert.equal(resViaFile?.block, true);
  });

  it("allows direct write or edit to the mandatory skill file to prevent deadlock", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    for (const toolName of ["write", "edit"]) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-self-${toolName}`, input: { path: skillPath } }, { cwd });
      assert.equal(res, undefined, `${toolName} targeting mandatory SKILL.md should be allowed`);
    }
  });

  it("unlocks work-starting tools immediately after successful read of mandatory skill", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "rc-1", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-1", input: { path: skillPath }, isError: false }, { cwd });

    for (const toolName of ["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-after-${toolName}`, input: { path: "src/a.ts" } }, { cwd });
      assert.equal(res, undefined, `${toolName} should be unlocked after reading skill`);
    }
  });

  it("keeps the gate locked when the skill is replaced while it is read", (t) => {
    const cwd = "/home/dev/project";
    const skillPath = `${cwd}/.pi/skills/team-workflow/SKILL.md`;
    const files: Record<string, string> = { [skillPath]: requiredSkillContent("team-workflow") };
    stubFileSystem(t, {}, files);
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);
    const read = (id: string, meanwhile = () => {}) => {
      emit("tool_call", { toolName: "read", toolCallId: id, input: { path: skillPath } }, { cwd });
      meanwhile();
      emit("tool_result", { toolName: "read", toolCallId: id, input: { path: skillPath }, isError: false }, { cwd });
      return emit("tool_call", { toolName: "edit", toolCallId: `edit-${id}`, input: { path: "src/a.ts" } }, { cwd });
    };

    assert.equal(read("old", () => { files[skillPath] += "New rule.\n"; })?.block, true);
    assert.equal(read("new"), undefined);
  });

  it("keeps gate locked when read tool_result reports an error", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    emit("tool_call", { toolName: "read", toolCallId: "rc-err", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-err", input: { path: skillPath }, isError: true }, { cwd });

    const res = emit("tool_call", { toolName: "edit", toolCallId: "tc-still-blocked", input: { path: "src/a.ts" } }, { cwd });
    assert.equal(res?.block, true);
  });

  it("requires every mandatory skill to be read when multiple skills opt in", () => {
    const { cwd, skillsRoot } = makeProject();
    const workflowPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const releasePath = writeSkill(skillsRoot, "release-checklist", requiredSkillContent("release-checklist"));
    const { pi, emit } = createMockPi(() => [
      makeSkillCommand("team-workflow", workflowPath),
      makeSkillCommand("release-checklist", releasePath),
    ]);
    registerParent(pi);

    const bothBlocked = emit("tool_call", { toolName: "edit", toolCallId: "tc-0", input: { path: "src/a.ts" } }, { cwd });
    assert.match(bothBlocked?.reason, /not loaded yet: release-checklist, team-workflow\./);

    emit("tool_call", { toolName: "read", toolCallId: "rc-1", input: { path: releasePath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-1", input: { path: releasePath }, isError: false }, { cwd });

    const oneRemaining = emit("tool_call", { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.ts" } }, { cwd });
    assert.match(oneRemaining?.reason, /not loaded yet: team-workflow\./);

    emit("tool_call", { toolName: "read", toolCallId: "rc-2", input: { path: workflowPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-2", input: { path: workflowPath }, isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("blocks only PR/issue publishing bash commands while a pr-mode skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    const blocked = [
      "gh issue create --title bug",
      "gh issue new --title bug",
      "gh pr create --title fix",
      "gh pr new --title fix",
      "gh pr merge 1",
      "gh pr review 1 --approve",
      "gh pr edit 1 --title x",
      "gh pr close 1",
      "gh pr reopen 1",
      "gh pr ready 1",
      "gh pr comment 1 --body hi",
      "glab issue create --title bug",
      "glab issue new --title bug",
      "glab mr create --title fix",
      "glab mr new --title fix",
      "glab mr merge 1",
      "glab mr approve 1",
      "glab mr note 1 --message hi",
      "glab mr close 1",
      "glab mr reopen 1",
      "glab mr update 1 --title x",
      "git push",
      "git push origin main",
      "find . -exec gh pr create \\;",
      "find . -exec git push \\;",
    ];
    for (const command of blocked) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-pr-block", input: { command } }, { cwd });
      assert.equal(res?.block, true, `expected pr-mode block: ${command}`);
    }
  });

  // ── Qodo #2: Partial Read Coverage Tracking ──────────────────────────────

  it("keeps gate locked when reading only line 1 of mandatory skill", () => {
    const { cwd, skillsRoot } = makeProject();
    const multiLineSkill = [
      "---",
      "name: team-workflow",
      "require-before-work: true",
      "---",
      "",
      "# Team Workflow",
      "Step 1: Inspect changes.",
      "Step 2: Run unit tests.",
      "Step 3: Verify docs.",
    ].join("\n");
    const skillPath = writeSkill(skillsRoot, "team-workflow", multiLineSkill);
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    emit("tool_call", { toolName: "read", toolCallId: "r-line1", input: { path: skillPath, offset: 1, limit: 1 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-line1",
        input: { path: skillPath, offset: 1, limit: 1 },
        isError: false,
        content: [{ type: "text", text: "---" }],
      },
      { cwd },
    );

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-line1", input: { path: "src/a.ts" } }, { cwd })?.block, true);
  });

  it("keeps gate locked when mandatory skill read is truncated by details", () => {
    const { cwd, skillsRoot } = makeProject();
    const multiLineSkill = [
      "---",
      "name: team-workflow",
      "require-before-work: true",
      "---",
      "",
      "# Team Workflow",
      "Step 1: Inspect changes.",
      "Step 2: Run unit tests.",
      "Step 3: Verify docs.",
      "Step 4: Open pull request.",
    ].join("\n");
    const skillPath = writeSkill(skillsRoot, "team-workflow", multiLineSkill);
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    emit("tool_call", { toolName: "read", toolCallId: "r-trunc", input: { path: skillPath, offset: 1 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-trunc",
        input: { path: skillPath, offset: 1 },
        isError: false,
        details: { truncation: { truncated: true, outputLines: 2, totalLines: 10 } },
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-trunc", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "r-exceeds", input: { path: skillPath, offset: 6 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-exceeds",
        input: { path: skillPath, offset: 6 },
        isError: false,
        details: { truncation: { firstLineExceedsLimit: true } },
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-exceeds", input: { path: "src/a.ts" } }, { cwd })?.block, true);
  });

  it("unlocks gate once chunked reads merge to cover all instruction lines", () => {
    const { cwd, skillsRoot } = makeProject();
    const multiLineSkill = [
      "---",
      "name: team-workflow",
      "require-before-work: true",
      "---",
      "",
      "# Team Workflow",
      "Step 1: Inspect changes.",
      "Step 2: Run unit tests.",
      "Step 3: Verify docs.",
    ].join("\n");
    const skillPath = writeSkill(skillsRoot, "team-workflow", multiLineSkill);
    assert.deepEqual(getSkillInstructionLineRange(skillPath), {
      totalLines: 9,
      bodyStartLine: 6,
      bodyEndLine: 9,
    });

    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    emit("tool_call", { toolName: "read", toolCallId: "r-chunk-1", input: { path: skillPath, offset: 1, limit: 4 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-chunk-1",
        input: { path: skillPath, offset: 1, limit: 4 },
        isError: false,
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-chunk-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "r-chunk-2", input: { path: skillPath, offset: 5, limit: 10 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-chunk-2",
        input: { path: skillPath, offset: 5, limit: 10 },
        isError: false,
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-chunk-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  // ── Qodo #4: Retain Last Known Mandatory Skills on Transient Errors ──────

  it("retains last known mandatory skills when pi.getCommands() transiently throws", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    let shouldThrow = false;
    const { pi, emit } = createMockPi(() => {
      if (shouldThrow) throw new Error("transient command registry error");
      return [makeSkillCommand("team-workflow", skillPath)];
    });
    registerParent(pi);

    inTempLogHome("sess-transient-err", () => {
      // Initial discovery succeeds -> blocks edit
      assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

      // Transient error -> retains last known mandatory skills and keeps blocking
      shouldThrow = true;
      assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-2", input: { path: "src/a.ts" } }, { cwd })?.block, true);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath && fs.existsSync(logPath));
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /mandatory_skills_commands_failed/);
      assert.match(logText, /"retainedCount":1/);
    });
  });

  it("blocks write outside main checkout .pi/tmp from a linked git worktree while skill is unread", () => {
    const { mainRoot, worktreeCwd, skillPath } = makeLinkedWorktreeProject();
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const mainSrcTarget = path.join(mainRoot, "src", "app.ts");
    const res = emit(
      "tool_call",
      { toolName: "write", toolCallId: "tc-wt-main-src", input: { path: mainSrcTarget, content: "export const v = 2;\n" } },
      { cwd: worktreeCwd },
    );
    assert.equal(res?.block, true);
  });
});

describe("isWorkStartingBashCommand", () => {

  it("allows quoted alternations or quoted work-command strings", () => {
    for (const command of [
      'rg -n "SLOTS|dream" extensions/ | head -n 5',
      "rg 'a|b;c&d' file",
      "rg -n $'foo\\'bar|baz;qux' extensions/",
      'grep -E "foo\\"bar|baz" file',
      "rg a\\|b file",
      'git log --grep="git commit"',
      'echo "gh issue create"',
      "echo '$(git commit -m x)'",
      'echo "$(echo "a; git commit -m x")"',
      "cat <<'EOF'\ngit commit -m x\ngh pr create\nEOF",
    ]) {
      assert.equal(isWorkStartingBashCommand(command), false, `expected quoted command allowed: ${JSON.stringify(command)}`);
    }
  });

  it("recognizes a command that starts work", () => {
    for (const [command, expected] of [
      ["gh issue create --title bug", true],
      ["gh pr create --title fix", true],
      ["gh issue new --title bug", true],
      ["gh pr new --title fix", true],
      ['gh -R org/repo issue create --title "--help"', true],
      ['gh pr create --title "--help"', true],
      ["glab issue create --title bug", true],
      ["glab mr create --title fix", true],
      ["glab issue new --title bug", true],
      ["glab mr new --title fix", true],
      ["glab -R org/repo mr create --title fix", true],
      ["git checkout -b fix/x", true],
      ["git checkout -B fix/x", true],
      ["git checkout --orphan empty", true],
      ["git checkout -t origin/feat", true],
      ["git checkout --track origin/feat", true],
      ["git -C /repo checkout -bfix/x", true],
      ["git branch feat/x", true],
      ["git branch feat/x origin/main", true],
      ["git branch -t feat/x origin/main", true],
      ["git branch -c new-copy", true],
      ["git branch -m new-name", true],
      ["git -C /repo switch -c feat/x", true],
      ["git switch -C feat/x", true],
      ["git switch --create feat/x", true],
      ["git switch --force-create=feat/x", true],
      ["git switch --orphan empty", true],
      ["git switch -t origin/feature", true],
      ["git switch --track origin/feature", true],
      ["git worktree add ../wt -b feat/x", true],
      ["git -C /repo worktree add ../wt", true],
      ['git commit -m "x"', true],
      ['git commit -m "--help"', true],
      ['git -c user.name=Test --git-dir=/repo/.git commit -m "x"', true],
      ['2>/dev/null git commit -m "x"', true],
      ["git push", true],
      ["git push -u origin feat/x", true],
      ["git -C /repo push", true],
      ['git status && git commit -m "x"', true],
      ["git status; git push", true],
      ['rg "a|b" f |& git push', true],
      ['(git commit -m "x")', true],
      ["rtk git push", true],
      ['rtk proxy git commit -m "x"', true],
      ['env FOO=1 git commit -m "x"', true],
      ["env -S 'git push'", true],
      ["env --split-string='FOO=1 git commit -m x'", true],
      ["time -p git push", true],
      ["timeout 10 git push", true],
      ['nice -n 5 git commit -m "x"', true],
      ["nohup git push", true],
      ['command git commit -m "x"', true],
      ["sudo -u root git push", true],
      ["doas -u root git push", true],
      ['exec git commit -m "x"', true],
      ["stdbuf -oL git push", true],
      ["echo msg | xargs -I{} git commit -m {}", true],
      ["/usr/bin/git push", true],
      ['if true; then git commit -m "x"; fi', true],
      ["if git commit -m x; then echo ok; fi", true],
      ["while git push; do sleep 1; done", true],
      ["until gh pr create --fill; do :; done", true],
      ["for i in 1; do git push; done", true],
      ["case $x in a) git push ;; esac", true],
      ["if true; then echo ok; fi", false],
      ["time -p echo ok", false],
      ["case $x in a) echo ok ;; esac", false],
      ["bash -c 'git push'", true],
      ["bash -O extglob -c 'git push'", true],
      ["bash --option extglob -c 'git push'", true],
      ["sh -ec 'gh issue create --title x'", true],
      ['eval "git commit -m x"', true],
      ["bash -c 'echo ok'", false],
      ['eval "git status"', false],
      ["bash <<'EOF'\ngit commit -m x\nEOF", true],
      ["sh <<EOF\ngit push\nEOF", true],
      ["sudo bash <<'EOF'\ngh pr create --title x\nEOF", true],
      ["bash <<'EOF'\necho hello\nEOF", false],
      ["echo $(git commit -m x)", true],
      ["echo `git push`", true],
      ['echo "$(gh pr create --title x)"', true],
      ["cat <<EOF\n$(git commit -m x)\nEOF", true],
      [String.raw`find . -exec git push \;`, true],
      ["find . -execdir gh pr create {} +", true],
      [String.raw`find . -ok git commit -m x \;`, true],
      ["find . -name x", false],
      [String.raw`find . -exec echo hi \;`, false],
    ] as const) {
      assert.equal(isWorkStartingBashCommand(command), expected, command);
    }
  });
});

describe("isPrWorkStartingTaskText", () => {
  it("detects PR/issue publishing commands in delegated task text", () => {
    for (const text of [
      "Run gh pr create --title 'x'",
      "Please use gh issue create to file this",
      "glab mr merge 12",
      "git -C /repo push origin main",
      "First inspect, then gh pr review 5 --approve",
      "gh -R owner/repo pr edit 3",
      "Open a pull request for these changes",
      "create a pull request",
      "Merge the PR once CI passes",
      "Please push the branch",
      "comment on the issue",
    ]) {
      assert.equal(isPrWorkStartingTaskText(text), true, `expected publishing task text: ${text}`);
    }
  });
});

describe("delegated task guard", () => {
  it("blocks expanded publishing tasks while a pr-mode skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    // Chain templates are checked again after {previous} expansion.
    assert.equal(checkDelegatedTaskGuard("Run {previous}"), null);
    assert.match(checkDelegatedTaskGuard("Run git push origin main") ?? "", /publishing PRs\/issues/);

    emit("tool_call", { toolName: "read", toolCallId: "rc-guard", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-guard", input: { path: skillPath }, isError: false }, { cwd });
    assert.equal(checkDelegatedTaskGuard("Run git push origin main"), null);
  });
});

describe("isPrWorkStartingBashCommand", () => {
  it("blocks PR/issue publishing actions", () => {
    for (const command of [
      "gh issue create --title bug",
      "gh issue new --title bug",
      "gh pr create --title fix",
      "gh pr new --title fix",
      "gh pr merge 1",
      "gh pr review 1 --approve",
      "gh pr edit 1 --title x",
      "gh pr close 1",
      "gh pr reopen 1",
      "gh pr ready 1",
      "gh pr comment 1 --body hi",
      "glab issue create --title bug",
      "glab issue new --title bug",
      "glab mr create --title fix",
      "glab mr new --title fix",
      "glab mr merge 1",
      "glab mr approve 1",
      "glab mr note 1 --message hi",
      "glab mr close 1",
      "glab mr reopen 1",
      "glab mr update 1 --title x",
      "git push",
      "git push origin main",
    ]) {
      assert.equal(isPrWorkStartingBashCommand(command), true, `expected pr-mode block: ${command}`);
    }
  });

  it("allows generic work-starting and read-only commands", () => {
    for (const command of [
      "gh pr view 1",
      "gh pr list",
      "gh pr checks 1",
      "gh issue view 1",
      "git branch",
      "git branch -a",
      'git commit -m "x"',
      "git checkout -b feat/x",
      "git switch -c feat/x",
      "git worktree add ../wt",
      "git status",
      'rg -n "a|b" . | head',
      "echo hi",
      "find . -name x",
      "gh issue create --help",
      "gh pr merge --help",
      "glab mr update --help",
      "git push --help",
    ]) {
      assert.equal(isPrWorkStartingBashCommand(command), false, `expected pr-mode allow: ${command}`);
    }
  });
});
