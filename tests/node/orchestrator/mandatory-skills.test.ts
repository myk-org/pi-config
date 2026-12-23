/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 */

import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  formatMandatorySkillBlockReason,
  hasRequireBeforeWork,
  intervalsCoverRange,
  invalidateMandatorySkillsCache,
  isReadOnlyBashCommand,
  isSkillRequireBeforeWork,
  mergeLineIntervals,
  readFrontmatterBlock,
  registerMandatorySkills,
} from "../../../extensions/orchestrator/mandatory-skills.js";
import {
  FRONTMATTER_CHUNK_BYTES,
  getSkillInstructionLineRange,
} from "../../../extensions/shared/skill-frontmatter.js";
import { getPiLogPath, setLogLevelPin } from "../../../extensions/shared/file-logger.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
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

function plainSkillContent(name: string): string {
  return `---\nname: ${name}\ndescription: Generic optional skill\n---\n\n# ${name}\n`;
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
  const pi: any = {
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
  return { pi, handlers, emit };
}

function registerParent(pi: any): void {
  withSubagentChildEnv(undefined, () => {
    registerMandatorySkills(pi);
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
});

// ── Frontmatter parsing ─────────────────────────────────────────────────────

describe("hasRequireBeforeWork", () => {
  it("parses valid or invalid frontmatter values accurately", () => {
    const cases: ReadonlyArray<[string, string, boolean]> = [
      ["lowercase true", "---\nname: team-workflow\nrequire-before-work: true\n---\n", true],
      ["Titlecase True", "---\nname: team-workflow\nrequire-before-work: True\n---\n", true],
      ["uppercase TRUE", "---\nname: team-workflow\nrequire-before-work: TRUE\n---\n", true],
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

// ── Gate behavior ───────────────────────────────────────────────────────────

describe("registerMandatorySkills", () => {
  it("performs no blocking when no loaded skill opts into require-before-work", () => {
    const { cwd, skillsRoot } = makeProject();
    const lintFile = writeSkill(skillsRoot, "lint-guide", plainSkillContent("lint-guide"));
    const commands = [makeSkillCommand("lint-guide", lintFile)];
    const { pi, emit } = createMockPi(() => commands);
    registerParent(pi);

    for (const toolName of ["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-${toolName}`, input: { path: "src/app.ts" } }, { cwd });
      assert.equal(res, undefined, `${toolName} should not be blocked`);
    }
  });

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
      assert.deepEqual(res, { block: true, reason: expectedReason }, `${toolName} should be blocked`);
    }
  });

  it("allows non-work tools while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    for (const [toolName, input] of [
      ["read", { path: "README.md" }],
      ["trail_find_code", { query: "routing" }],
      ["coms_send", { to: "peer-a", message: "hello" }],
      ["ask_user", { question: "continue?" }],
      ["bash", { command: "git status" }],
    ] as ReadonlyArray<[string, Record<string, unknown>]>) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-${toolName}`, input }, { cwd });
      assert.equal(res, undefined, `${toolName} should not be blocked`);
    }
  });

  it("allows write inside project .pi/tmp while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const tmpTarget = path.join(cwd, ".pi", "tmp", "scratch.txt");
    const res = emit("tool_call", { toolName: "write", toolCallId: "tc-tmp", input: { path: tmpTarget } }, { cwd });
    assert.equal(res, undefined);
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

  it("unlocks when reading mandatory skill via symlink matching canonical realpath", () => {
    const { cwd, skillsRoot } = makeProject();
    const canonicalRoot = tempDir("mandatory-skills-real-");
    const realSkillPath = writeSkill(canonicalRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const symlinkDir = path.join(skillsRoot, "team-workflow");
    fs.symlinkSync(path.dirname(realSkillPath), symlinkDir);
    const symlinkSkillPath = path.join(symlinkDir, "SKILL.md");

    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", symlinkSkillPath)]);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "rc-sym", input: { path: realSkillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-sym", input: { path: realSkillPath }, isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("unlocks when reading mandatory skill with @-prefixed path", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const atRelPath = "@.pi/skills/team-workflow/SKILL.md";
    emit("tool_call", { toolName: "read", toolCallId: "rc-at", input: { path: atRelPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-at", input: { path: atRelPath }, isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "write", toolCallId: "tc-after", input: { path: "src/b.ts" } }, { cwd }), undefined);
  });

  it("unlocks via pendingReadCalls fallback when tool_result omits input", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    emit("tool_call", { toolName: "read", toolCallId: "rc-fallback", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-fallback", isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-after", input: { path: "src/c.ts" } }, { cwd }), undefined);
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
    assert.deepEqual(bothBlocked, {
      block: true,
      reason: `⛔ Mandatory skill not loaded yet: read ${releasePath} (release-checklist), ${workflowPath} (team-workflow) first before editing, creating tasks, or delegating work.`,
    });

    emit("tool_call", { toolName: "read", toolCallId: "rc-1", input: { path: releasePath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-1", input: { path: releasePath }, isError: false }, { cwd });

    const oneRemaining = emit("tool_call", { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.ts" } }, { cwd });
    assert.deepEqual(oneRemaining, {
      block: true,
      reason: `⛔ Mandatory skill not loaded yet: read ${workflowPath} (team-workflow) first before editing, creating tasks, or delegating work.`,
    });

    emit("tool_call", { toolName: "read", toolCallId: "rc-2", input: { path: workflowPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-2", input: { path: workflowPath }, isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("resets loaded mandatory skills on session lifecycle events", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const lifecycleEvents: ReadonlyArray<[string, Record<string, unknown>]> = [
      ["session_compact", {}],
      ["session_start", {}],
      ["session_start", { reason: "resume" }],
      ["session_start", { reason: "new" }],
      ["session_tree", {}],
      ["session_shutdown", {}],
    ];

    for (const [index, [eventName, payload]] of lifecycleEvents.entries()) {
      emit("tool_call", { toolName: "read", toolCallId: `rc-${index}`, input: { path: skillPath } }, { cwd });
      emit("tool_result", { toolName: "read", toolCallId: `rc-${index}`, input: { path: skillPath }, isError: false }, { cwd });
      assert.equal(
        emit("tool_call", { toolName: "edit", toolCallId: `tc-ok-${index}`, input: { path: "src/a.ts" } }, { cwd }),
        undefined,
        `expected unlocked before ${eventName}`,
      );

      emit(eventName, payload, { cwd });

      const afterReset = emit("tool_call", { toolName: "edit", toolCallId: `tc-reset-${index}`, input: { path: "src/a.ts" } }, { cwd });
      assert.equal(
        afterReset?.block,
        true,
        `expected re-blocked after ${eventName} (${JSON.stringify(payload)})`,
      );
    }
  });

  it("skips handler registration inside PI_SUBAGENT_CHILD=1", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, handlers, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);

    withSubagentChildEnv("1", () => {
      registerMandatorySkills(pi);
    });

    assert.equal(handlers.size, 0);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-sub", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("skips tool_call enforcement when PI_SUBAGENT_CHILD=1 is set at call time", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-parent", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    let childResult: unknown = "unset";
    withSubagentChildEnv("1", () => {
      childResult = emit("tool_call", { toolName: "edit", toolCallId: "tc-child", input: { path: "src/a.ts" } }, { cwd });
    });
    assert.equal(childResult, undefined);
  });

  it("invalidates frontmatter stat cache when SKILL.md changes on disk", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(isSkillRequireBeforeWork(skillPath), true);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-on-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    const baseTime = fs.statSync(skillPath).mtimeMs;
    fs.writeFileSync(skillPath, plainSkillContent("team-workflow"), "utf8");
    const tOff = new Date(baseTime + 2_000);
    fs.utimesSync(skillPath, tOff, tOff);

    assert.equal(isSkillRequireBeforeWork(skillPath), false);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-off", input: { path: "src/a.ts" } }, { cwd }), undefined);

    fs.writeFileSync(skillPath, requiredSkillContent("team-workflow"), "utf8");
    const tOn = new Date(baseTime + 4_000);
    fs.utimesSync(skillPath, tOn, tOn);

    assert.equal(isSkillRequireBeforeWork(skillPath), true);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-on-2", input: { path: "src/a.ts" } }, { cwd })?.block, true);
  });

  it("fails open with warning log when mandatory SKILL.md is unreadable", () => {
    const { cwd, skillsRoot } = makeProject();
    const missingSkillPath = path.join(skillsRoot, "team-workflow", "SKILL.md");
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", missingSkillPath)]);
    registerParent(pi);

    inTempLogHome("sess-unreadable", () => {
      assert.equal(isSkillRequireBeforeWork(missingSkillPath), false);
      const res = emit("tool_call", { toolName: "edit", toolCallId: "tc-missing", input: { path: "src/a.ts" } }, { cwd });
      assert.equal(res, undefined);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath, "expected warning log path");
      assert.ok(fs.existsSync(logPath), `expected warning log at ${logPath}`);
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /mandatory_skill_frontmatter_unreadable/);
    });
  });

  // ── Qodo #1: Mutating vs Read-Only Bash ──────────────────────────────────

  it("blocks mutating bash commands while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const blocked = [
      "echo x > src/app.ts",
      "touch src/app.ts",
      "git commit -m test",
      "echo hi >> out.txt",
      "echo hi >| out.txt",
      "echo hi &> out.txt",
      "git status > /dev/null.txt",
      "cat a.txt | tee b.txt",
      "rm -f old.txt",
      "git branch new-branch",
      "git branch -d old-branch",
      "git tag v1.0.0",
      "git remote add origin https://example.com/repo.git",
      "git config user.name foo",
      "find . -name '*.tmp' -delete",
      "find . -exec rm {} +",
      "sed -i 's/a/b/' file.ts",
      "sed -Ei 's/a/b/' file.ts",
      "sed --in-place=.bak 's/a/b/' file.ts",
      "gh pr create --title test",
      "gh api -X POST repos/org/repo/issues",
      "gh api repos/org/repo/issues -f title=hi",
      "bash -c 'ls'",
      "eval 'ls'",
      "find . | xargs rm",
      "echo $(touch pwned)",
      "cat <(rm -rf /tmp/x)",
      "cat >(cat > out.txt)",
      "rg --pre touch pattern file",
      "git diff --output=out.patch",
      "tree -o out.txt",
      "git -c core.pager='touch pwned' status",
      "uniq in.txt out.txt",
      "sort --compress-program=sh in.txt",
      "npm test",
    ];
    for (const command of blocked) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-mut", input: { command } }, { cwd });
      assert.equal(res?.block, true, `expected mutating bash blocked: ${command}`);
    }
  });

  it("allows read-only bash commands while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const allowed = [
      "ls",
      "git status",
      "rg foo",
      "git log -n 5 --oneline",
      "git -C . --no-pager diff --stat",
      "git branch --show-current 2>/dev/null",
      "git tag -l 'v*'",
      "git remote -v",
      "git config --get user.name",
      "rg -n foo src/ | head -n 20",
      "rtk git status >/dev/null 2>&1",
      "env FOO=1 timeout 5 ls -la",
      "gh pr view 123",
      "gh api -X GET repos/org/repo/pulls",
      "find . -maxdepth 2 -name '*.ts'",
      "sed -n '1,10p' README.md",
      "echo 'hello > world'",
      "echo $(git rev-parse --short HEAD)",
    ];
    for (const command of allowed) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-ro", input: { command } }, { cwd });
      assert.equal(res, undefined, `expected read-only bash allowed: ${command}`);
    }
  });

  it("unlocks mutating bash commands after mandatory skill is read", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(
      emit("tool_call", { toolName: "bash", toolCallId: "tc-before", input: { command: "touch src/app.ts" } }, { cwd })?.block,
      true,
    );

    emit("tool_call", { toolName: "read", toolCallId: "rc-full", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-full", input: { path: skillPath }, isError: false }, { cwd });

    for (const command of ["touch src/app.ts", "echo x > src/app.ts", "git commit -m test", "rg --pre touch pattern file", "git diff --output=out.patch", "tree -o out.txt"]) {
      assert.equal(
        emit("tool_call", { toolName: "bash", toolCallId: "tc-after", input: { command } }, { cwd }),
        undefined,
        `expected unlocked bash command: ${command}`,
      );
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

  it("keeps gate locked when mandatory skill read contains a truncation notice", () => {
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

    emit("tool_call", { toolName: "read", toolCallId: "r-showing", input: { path: skillPath } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-showing",
        input: { path: skillPath },
        isError: false,
        content: [{ type: "text", text: "---\nname: team-workflow\n\n[Showing lines 1-2 of 10. Use offset=3 to continue.]" }],
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-showing", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "r-more", input: { path: skillPath, offset: 3 } }, { cwd });
    emit(
      "tool_result",
      {
        toolName: "read",
        toolCallId: "r-more",
        input: { path: skillPath, offset: 3 },
        isError: false,
        content: [{ type: "text", text: "require-before-work: true\n---\n\n[6 more lines in file. Use offset=5 to continue.]" }],
      },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-more", input: { path: "src/a.ts" } }, { cwd })?.block, true);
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

  it("keeps gate locked when read offset skips early instruction lines", () => {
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

    // Skipping lines 6-7 (bodyStartLine is 6) must keep gate locked
    emit("tool_call", { toolName: "read", toolCallId: "r-tail", input: { path: skillPath, offset: 8 } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "r-tail", input: { path: skillPath, offset: 8 }, isError: false }, { cwd });
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-tail", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    // Reading the skipped lines 6-7 completes coverage [6, 9] and unlocks
    emit("tool_call", { toolName: "read", toolCallId: "r-head-body", input: { path: skillPath, offset: 6, limit: 2 } }, { cwd });
    emit(
      "tool_result",
      { toolName: "read", toolCallId: "r-head-body", input: { path: skillPath, offset: 6, limit: 2 }, isError: false },
      { cwd },
    );
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "e-complete", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  // ── Qodo #3: Frontmatter > 8,192 bytes ───────────────────────────────────

  it("enforces mandatory skill whose YAML frontmatter exceeds 8,192 bytes", () => {
    const { cwd, skillsRoot } = makeProject();
    const padding = `# ${"a".repeat(100)}\n`.repeat(100); // > 10 KB before require-before-work
    const largeFrontmatter = `---\nname: long-meta-skill\ndescription: Skill with large metadata\n${padding}require-before-work: true\n---\n\n# Long Meta Skill\nFollow all checklist items.\n`;
    const skillPath = writeSkill(skillsRoot, "long-meta-skill", largeFrontmatter);

    const block = readFrontmatterBlock(skillPath);
    assert.ok(Buffer.byteLength(block, "utf8") > FRONTMATTER_CHUNK_BYTES, "expected frontmatter block > 8 KiB");
    assert.equal(hasRequireBeforeWork(block), true);
    assert.equal(isSkillRequireBeforeWork(skillPath), true);

    const { pi, emit } = createMockPi(() => [makeSkillCommand("long-meta-skill", skillPath)]);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-large-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("tool_call", { toolName: "read", toolCallId: "rc-large", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-large", input: { path: skillPath }, isError: false }, { cwd });

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-large-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("stops reading after first 8,192-byte chunk for files without frontmatter", () => {
    const { cwd } = makeProject();
    const plainPath = path.join(cwd, "plain.md");
    fs.writeFileSync(plainPath, "plain body\n".repeat(2_000), "utf8");

    const block = readFrontmatterBlock(plainPath);
    assert.equal(Buffer.byteLength(block, "utf8"), FRONTMATTER_CHUNK_BYTES);
    assert.equal(hasRequireBeforeWork(block), false);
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

  it("fails open with warning log when pi.getCommands() throws on initial discovery", () => {
    const { cwd } = makeProject();
    const { pi, emit } = createMockPi(() => {
      throw new Error("initial failure");
    });
    registerParent(pi);

    inTempLogHome("sess-init-err", () => {
      assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-init-err", input: { path: "src/a.ts" } }, { cwd }), undefined);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath && fs.existsSync(logPath));
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /mandatory_skills_commands_failed/);
      assert.match(logText, /"retainedCount":0/);
    });
  });

  it("fails open with warning log when pi.getCommands is missing", () => {
    const { cwd } = makeProject();
    const { pi, emit } = createMockPi(undefined);
    registerParent(pi);

    inTempLogHome("sess-missing-get-commands", () => {
      assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-no-fn", input: { path: "src/a.ts" } }, { cwd }), undefined);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath && fs.existsSync(logPath));
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /mandatory_skills_commands_unavailable/);
    });
  });

  // ── Qodo #5: Zero Per-Call FS Scans Within Turn & Turn/Edit Invalidation ─

  it("performs zero additional fs.statSync calls within a turn when no skill opts in", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "lint-guide", plainSkillContent("lint-guide"));
    const commands = [makeSkillCommand("lint-guide", skillPath)];
    const { pi, emit } = createMockPi(() => commands);
    registerParent(pi);

    // Prime initial discovery cache
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-prime", input: { path: "src/a.ts" } }, { cwd }), undefined);

    const statSpy = mock.method(fs, "statSync");
    try {
      for (const [toolName, input] of [
        ["edit", { path: "src/a.ts" }],
        ["write", { path: "src/b.ts", content: "export {};\n" }],
        ["subagent", { agent: "ts-expert", task: "check types" }],
        ["TaskCreate", { subject: "Implement change" }],
        ["bash", { command: "touch src/c.ts" }],
      ] as ReadonlyArray<[string, Record<string, unknown>]>) {
        assert.equal(emit("tool_call", { toolName, toolCallId: `tc-idle-${toolName}`, input }, { cwd }), undefined);
      }
      assert.equal(statSpy.mock.callCount(), 0);
    } finally {
      statSpy.mock.restore();
    }
  });

  it("refreshes mandatory skill cache on turn_start after external SKILL.md edits", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", plainSkillContent("team-workflow"));
    const commands = [makeSkillCommand("team-workflow", skillPath)];
    const { pi, emit } = createMockPi(() => commands);
    registerParent(pi);

    // Initial discovery sees no opt-in -> allowed
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-init", input: { path: "src/a.ts" } }, { cwd }), undefined);

    // External disk edit without turn_start stays cached within turn
    const baseTime = fs.statSync(skillPath).mtimeMs;
    fs.writeFileSync(skillPath, requiredSkillContent("team-workflow"), "utf8");
    const t1 = new Date(baseTime + 2_000);
    fs.utimesSync(skillPath, t1, t1);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-still-cached", input: { path: "src/a.ts" } }, { cwd }), undefined);

    // turn_start invalidates cache -> next call picks up require-before-work: true
    emit("turn_start", {}, { cwd });
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-after-turn-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    // External disk edit removing opt-in is picked up on next turn_start
    fs.writeFileSync(skillPath, plainSkillContent("team-workflow"), "utf8");
    const t2 = new Date(baseTime + 4_000);
    fs.utimesSync(skillPath, t2, t2);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-cached-block", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    emit("turn_start", {}, { cwd });
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-after-turn-2", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("invalidates mandatory skill cache mid-turn on SKILL.md write tool_result", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", plainSkillContent("team-workflow"));
    const commands = [makeSkillCommand("team-workflow", skillPath)];
    const { pi, emit } = createMockPi(() => commands);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-before-write", input: { path: "src/a.ts" } }, { cwd }), undefined);

    const baseTime = fs.statSync(skillPath).mtimeMs;
    fs.writeFileSync(skillPath, requiredSkillContent("team-workflow"), "utf8");
    const t1 = new Date(baseTime + 2_000);
    fs.utimesSync(skillPath, t1, t1);

    emit("tool_result", { toolName: "write", toolCallId: "tc-write-skill", input: { path: skillPath }, isError: false }, { cwd });
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-after-write", input: { path: "src/a.ts" } }, { cwd })?.block, true);
  });

  it("invalidates mandatory skill cache mid-turn on SKILL.md edit tool_result", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const commands = [makeSkillCommand("team-workflow", skillPath)];
    const { pi, emit } = createMockPi(() => commands);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-before-edit", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    const baseTime = fs.statSync(skillPath).mtimeMs;
    fs.writeFileSync(skillPath, plainSkillContent("team-workflow"), "utf8");
    const t1 = new Date(baseTime + 2_000);
    fs.utimesSync(skillPath, t1, t1);

    emit("tool_result", { toolName: "edit", toolCallId: "tc-edit-skill", input: { path: skillPath }, isError: false }, { cwd });
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-after-edit", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  // ── Qodo #6: Linked Git Worktree .pi/tmp Allowance ───────────────────────

  it("allows write under main checkout .pi/tmp from a linked git worktree while skill is unread", () => {
    const { mainRoot, worktreeCwd, skillPath } = makeLinkedWorktreeProject();
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const mainTmpTarget = path.join(mainRoot, ".pi", "tmp", "scratch.txt");
    const res = emit(
      "tool_call",
      { toolName: "write", toolCallId: "tc-wt-main-tmp", input: { path: mainTmpTarget, content: "ok\n" } },
      { cwd: worktreeCwd },
    );
    assert.equal(res, undefined);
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

describe("mergeLineIntervals", () => {
  it("merges overlapping or adjacent 1-indexed intervals", () => {
    assert.deepEqual(mergeLineIntervals([[5, 8], [1, 4], [10, 12]]), [[1, 8], [10, 12]]);
  });
});

describe("intervalsCoverRange", () => {
  it("returns true only when intervals cover the requested line range", () => {
    assert.equal(intervalsCoverRange([[1, 5], [6, 10]], 3, 10), true);
    assert.equal(intervalsCoverRange([[1, 5], [7, 10]], 3, 10), false);
  });
});

describe("isReadOnlyBashCommand", () => {
  it("allows strictly read-only bash commands", () => {
    const allowed = [
      "ls -la",
      "git status",
      "git diff",
      "git log -n 5",
      "rg pattern src/",
      "cat README.md | head -n 5",
      "ls 2>/dev/null",
      "rtk git status",
      "find . -name '*.ts'",
      "sed -n '1,10p' file",
      "gh pr view 1",
      "",
      "   \n\t  ",
      "env",
      "command -v git",
      "rtk proxy git status",
      "echo '$(rm -rf /)'",
      "sort -u in.txt",
      "rg -- --pre src/",
      "ag pattern src/",
      "ack pattern src/",
      "less -R README.md",
      "more README.md",
      "tree -L 2 src/",
      "uniq -c in.txt",
      "uniq -f 1 in.txt",
      "uniq --skip-fields=1 in.txt",
      "uniq -cf 1 in.txt",
      "uniq -- in.txt",
      "sed 's/hello/world/g' README.md",
      "sed -E 's/([a-z]+)/\\1/g' README.md",
      "sed -n '/^foo/,/^bar/p' README.md",
      "sed -e 's/a/b/p' -e '1,5d' README.md",
      "sed -e's/i/f/g' README.md",
      "sed 'y/abc/ABC/' README.md",
      "git diff -- --output=file.txt",
      "git grep pattern src/",
      "git help log",
      "gh pr list --json number",
      "gh issue view 12",
      "gh repo view",
      "gh run list",
      "gh workflow list",
    ];
    for (const command of allowed) {
      assert.equal(isReadOnlyBashCommand(command), true, `expected read-only command allowed: ${JSON.stringify(command)}`);
    }
  });

  it("rejects mutating or unsafe bash commands", () => {
    const rejected = [
      "echo hi > src/app.ts",
      "touch src/new.ts",
      "rm src/app.ts",
      "mv a b",
      "echo hi | tee src/app.ts",
      "sed -i 's/a/b/' src/app.ts",
      "git commit -m msg",
      "git add .",
      "find . -delete",
      "echo $(touch evil)",
      "cat >(cat > evil)",
      "python3 -c 'open(\"x\",\"w\")'",
      'echo "$(rm -rf /)"',
      "echo $(echo $(echo $(echo $(echo $(echo deep)))))",
      "./git status",
      "sort -o out.txt in.txt",
      // Builtin read-only command execution / file-write flags
      "rg --pre sh pattern src/",
      "rg --pre=sh pattern src/",
      "rg --pre-glob '*.txt' pattern src/",
      "rg --pre-glob=*.txt pattern src/",
      "rg --generate complete-bash",
      "rg --generate=man",
      "ag --pager 'sh -c id' pattern src/",
      "ag --pager=sh pattern src/",
      "ack --pager 'sh -c id' pattern src/",
      "ack --pager=sh pattern src/",
      "less -o out.txt README.md",
      "less -O out.txt README.md",
      "less -Ro out.txt README.md",
      "less -oout.txt README.md",
      "less --log-file out.txt README.md",
      "less --log-file=out.txt README.md",
      "less --LOG-FILE out.txt README.md",
      "less --LOG-FILE=out.txt README.md",
      "less -k evil.lesskey README.md",
      "less --lesskey-file evil.lesskey README.md",
      "less --lesskey-file=evil.lesskey README.md",
      "less '+!touch pwned' README.md",
      "more '+!touch pwned' README.md",
      // Extra read-only command execution / file-write flags
      "tree -o out.txt",
      "tree -ao out.txt",
      "tree -oout.txt",
      "tree --output out.txt",
      "tree --output=out.txt",
      "sort --compress-program sh in.txt",
      "sort --compress-program=sh in.txt",
      "uniq in.txt out.txt",
      "uniq -c in.txt out.txt",
      "uniq -f 1 in.txt out.txt",
      "uniq --skip-fields 1 in.txt out.txt",
      "uniq -cf 1 in.txt out.txt",
      "uniq - out.txt",
      "uniq -- in.txt out.txt",
      // sed external scripts and w/W/e commands
      "sed -f evil.sed README.md",
      "sed -fevil.sed README.md",
      "sed -nf evil.sed README.md",
      "sed --file evil.sed README.md",
      "sed --file=evil.sed README.md",
      "sed 'w out.txt' README.md",
      "sed '1,5w out.txt' README.md",
      "sed '1W out.txt' README.md",
      "sed 'e' README.md",
      "sed '1e touch pwned' README.md",
      "sed 's/a/b/w out.txt' README.md",
      "sed 's/a/b/gw out.txt' README.md",
      "sed 's/a/b/e' README.md",
      "sed 's/a/b/ge' README.md",
      "sed '1p; w out.txt' README.md",
      "sed -e '1p' -e 's/a/b/w out.txt' README.md",
      "sed -ne's/a/b/e' README.md",
      "sed --expression='e id' README.md",
      "sed -l 80 'w out.txt' README.md",
      // git global execution/config flags & subcommand output/exec flags
      "git -c core.pager='sh -c id' log",
      "git -ccore.pager=sh log",
      "git -c diff.external=evil diff",
      "git --config-env core.pager=PAGER log",
      "git --config-env=core.pager=PAGER log",
      "git --exec-path /tmp/evil status",
      "git --exec-path=/tmp/evil status",
      "git diff --output out.patch",
      "git diff --output=out.patch",
      "git log --output=out.log",
      "git diff --ext-diff",
      "git show --textconv HEAD:file",
      "git grep --open-files-in-pager pattern",
      "git grep --open-files-in-pager=sh pattern",
      "git grep -O pattern",
      "git help -w log",
      "git help --web log",
      // gh -w/--web flags on read subcommands
      "gh pr view 123 -w",
      "gh pr list --web",
      "gh issue view 12 -w",
      "gh issue list --web",
      "gh repo view -w",
      "gh run view 99 --web",
      "gh workflow view ci -w",
    ];
    for (const command of rejected) {
      assert.equal(isReadOnlyBashCommand(command), false, `expected unsafe command rejected: ${JSON.stringify(command)}`);
    }
  });

  // ── Issue #2068: Quote-aware statement splitting ───────────────────────────

  it("allows double-quoted alternations piped to read-only commands", () => {
    assert.equal(isReadOnlyBashCommand('rg -n "SLOTS|dream" extensions/ | head -n 5'), true);
    assert.equal(isReadOnlyBashCommand('grep -E "foo|bar" file'), true);
    assert.equal(isReadOnlyBashCommand('git log --grep="a|b" --oneline -n 5'), true);
    assert.equal(isReadOnlyBashCommand('rg -n "a;b&c&&d||e" extensions/'), true);
  });

  it("allows single-quoted shell metacharacters in read-only commands", () => {
    assert.equal(isReadOnlyBashCommand("rg -n 'a|b;c&d' extensions/"), true);
    assert.equal(isReadOnlyBashCommand("git log --grep='a|b;c'"), true);
    assert.equal(isReadOnlyBashCommand("rg -n 'foo\\' extensions/"), true);
  });

  it("allows ANSI-C quoted shell metacharacters in read-only commands", () => {
    assert.equal(isReadOnlyBashCommand("rg -n $'foo\\'bar|baz;qux&1' extensions/"), true);
  });

  it("allows escaped double quotes inside double-quoted alternations", () => {
    assert.equal(isReadOnlyBashCommand('grep -E "foo\\"bar|baz" file'), true);
    assert.equal(isReadOnlyBashCommand('rg "foo|\\\nbar" extensions/'), true);
  });

  it("allows unquoted backslash-escaped separators in read-only commands", () => {
    assert.equal(isReadOnlyBashCommand("rg a\\|b file"), true);
    assert.equal(isReadOnlyBashCommand("rg a\\;b file"), true);
    assert.equal(isReadOnlyBashCommand("rg a\\&b file"), true);
    assert.equal(isReadOnlyBashCommand('rg -n "SLOTS|dream" \\\n  extensions/'), true);
  });

  it("allows |& piping from quoted alternation to a read-only command", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f |& head -n 5'), true);
  });

  it("blocks |& piping from quoted alternation to a mutating command", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f |& tee out'), false);
  });

  it("allows benign fd duplications after quoted alternations", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f 2>&1 | head -n 5'), true);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f &>/dev/null'), true);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f >| /dev/null'), true);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f <&0'), true);
  });

  it("blocks output redirections after quoted alternations", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f &> out.txt'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f &>> out.txt'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f >| out.txt'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f >& out.txt'), false);
  });

  it("blocks unquoted mutating pipe after quoted alternation", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f | tee out'), false);
  });

  it("blocks unquoted mutating semicolon chain after quoted alternation", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f; rm -rf x'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f; touch x'), false);
    assert.equal(isReadOnlyBashCommand('rg "foo\\\\" ; touch x'), false);
  });

  it("blocks unquoted mutating logical or background chain after quoted alternation", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f && rm x'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f || touch x'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b" f & touch x'), false);
  });

  it("blocks command substitution inside double-quoted alternations", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|$(touch x)" f'), false);
    assert.equal(isReadOnlyBashCommand('rg "a|`touch x`" f'), false);
  });

  it("fails closed on unterminated quotes", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b ; touch x'), false);
    assert.equal(isReadOnlyBashCommand("rg 'a|b ; touch x"), false);
    assert.equal(isReadOnlyBashCommand("rg $'a|b\\' ; touch x"), false);
    assert.equal(isReadOnlyBashCommand('rg "a|b\\"'), false);
  });

  it("allows quoted heredoc containing shell operators", () => {
    assert.equal(isReadOnlyBashCommand("cat <<'EOF'\nfoo | bar; rm -rf /\n$(touch x)\nEOF"), true);
  });

  it("blocks expanding heredoc containing mutating command substitution", () => {
    assert.equal(isReadOnlyBashCommand("cat <<EOF\n'$(touch x)'\nEOF"), false);
  });

  it("blocks expanding heredoc containing variable-referencing arithmetic expansion", () => {
    assert.equal(
      isReadOnlyBashCommand("x='a[$(touch /tmp/pwned)]'; cat <<EOF\n$((x))\nEOF"),
      false,
    );
  });

  it("blocks variable-referencing arithmetic expansion in top-level or double-quoted commands", () => {
    assert.equal(isReadOnlyBashCommand("x='a[$(touch /tmp/pwned)]'; echo $((x))"), false);
    assert.equal(isReadOnlyBashCommand('x=\'a[$(touch /tmp/pwned)]\'; echo "$((x))"'), false);
  });

  it("allows pure numeric arithmetic expansion in read-only commands", () => {
    assert.equal(isReadOnlyBashCommand("echo $((1 + 2))"), true);
    assert.equal(isReadOnlyBashCommand("echo $((1 << 2))"), true);
  });

  it("fails closed on unclosed heredoc", () => {
    assert.equal(isReadOnlyBashCommand("cat <<'EOF'\nhello"), false);
  });

  it("allows subshell grouping around read-only quoted alternations", () => {
    assert.equal(isReadOnlyBashCommand('(rg -n "SLOTS|dream" extensions/ | head -n 5)'), true);
  });

  it("blocks subshell grouping with output redirect or mutating command", () => {
    assert.equal(isReadOnlyBashCommand('(rg "a|b" f) > out.txt'), false);
    assert.equal(isReadOnlyBashCommand('(rg "a|b" f; touch x)'), false);
    assert.equal(isReadOnlyBashCommand('(rg "a|b" f'), false);
  });

  it("blocks output process substitution after quoted alternation", () => {
    assert.equal(isReadOnlyBashCommand('rg "a|b" f >(tee out)'), false);
  });

  it("blocks flag smuggling after an escaped double quote", () => {
    assert.equal(isReadOnlyBashCommand('rg "foo\\"bar" --pre=sh file'), false);
  });

  it("blocks flag smuggling after an ANSI-C escaped quote", () => {
    assert.equal(isReadOnlyBashCommand("rg $'a\\'b' --pre=sh 'tail'"), false);
  });

  it("blocks redirect smuggling after an ANSI-C escaped quote", () => {
    assert.equal(isReadOnlyBashCommand("rg $'a\\'b' > evil.txt 'tail'"), false);
  });

  it("blocks command substitution after an ANSI-C escaped quote", () => {
    assert.equal(isReadOnlyBashCommand("rg $'a\\'b' $(touch evil) 'tail'"), false);
  });

  it("blocks hex-encoded flag smuggling in ANSI-C quotes", () => {
    assert.equal(isReadOnlyBashCommand("rg $'\\x2d\\x2dpre=sh' pat src/"), false);
  });

  it("blocks flag smuggling in locale-quoted strings", () => {
    assert.equal(isReadOnlyBashCommand('rg $"--pre=sh" pat src/'), false);
  });

  it("blocks an ANSI-C heredoc-looking payload followed by mutating command", () => {
    assert.equal(isReadOnlyBashCommand("echo $'a\\'<<EOF\n' ; touch evil\nEOF"), false);
  });

  it("logs fail-closed debug reasons when rejecting unsafe bash syntax", () => {
    inTempLogHome("sess-bash-fail-closed-debug", () => {
      setLogLevelPin("mandatory-skills", "debug");
      assert.equal(isReadOnlyBashCommand('rg "a|b" f >(tee out)'), false);
      assert.equal(isReadOnlyBashCommand('rg "a|b ; touch x'), false);
      assert.equal(isReadOnlyBashCommand("cat <<'EOF'\nhello"), false);
      assert.equal(isReadOnlyBashCommand('(rg "a|b" f'), false);
      assert.equal(isReadOnlyBashCommand("rg foo \\"), false);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath && fs.existsSync(logPath));
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /"reason":"output_process_subst"/);
      assert.match(logText, /"reason":"unterminated_quote_or_subst"/);
      assert.match(logText, /"reason":"invalid_or_unclosed_heredoc"/);
      assert.match(logText, /"reason":"unclosed_subshell_paren"/);
      assert.match(logText, /"reason":"trailing_backslash"/);
    });
  });

  it("allows quoted alternation bash command through registerMandatorySkills gate while skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const allowedRes = emit(
      "tool_call",
      { toolName: "bash", toolCallId: "tc-quoted-rg", input: { command: 'rg -n "SLOTS|dream" extensions/ | head -n 5' } },
      { cwd },
    );
    assert.equal(allowedRes, undefined);
  });

  it("blocks mutating pipe after quoted alternation through registerMandatorySkills gate while skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const blockedRes = emit(
      "tool_call",
      { toolName: "bash", toolCallId: "tc-quoted-rg-tee", input: { command: 'rg -n "SLOTS|dream" extensions/ | tee out.txt' } },
      { cwd },
    );
    assert.equal(blockedRes?.block, true);
  });
});
