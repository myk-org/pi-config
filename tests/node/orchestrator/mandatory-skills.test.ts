/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 */

import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  clearMandatorySkillsReloadState,
  formatMandatorySkillBlockReason,
  hasRequireBeforeWork,
  intervalsCoverRange,
  invalidateMandatorySkillsCache,
  isPrWorkStartingBashCommand,
  isPrWorkStartingTaskText,
  isSkillRequireBeforeWork,
  isWorkStartingBashCommand,
  mergeLineIntervals,
  parseRequireBeforeWorkMode,
  readFrontmatterBlock,
  registerMandatorySkills,
} from "../../../extensions/orchestrator/mandatory-skills.js";
import {
  FRONTMATTER_CHUNK_BYTES,
  getSkillInstructionLineRange,
} from "../../../extensions/shared/skill-frontmatter.js";
import { getPiLogPath, setLogLevelPin } from "../../../extensions/shared/file-logger.js";
import { checkDelegatedTaskGuard, setDelegatedTaskGuard } from "../../../extensions/shared/delegated-task-guard.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv, withSupervisedComsPeerEnv } from "../helpers/subagent-env.js";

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

  it("asks for a read when the skill text cannot be sent", async () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    pi.sendMessage = () => { throw new Error("no session"); };
    registerParent(pi);
    const edit = (id: string) => emit("tool_call", { toolName: "edit", toolCallId: id, input: { path: "src/a.ts" } }, { cwd });
    assert.equal(edit("a")?.block, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(edit("b")?.reason, /: read .*SKILL\.md/);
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

  it("resets loaded mandatory skills on session lifecycle events", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const lifecycleEvents: ReadonlyArray<[string, Record<string, unknown>]> = [
      ["session_compact", {}],
      ["session_start", {}],
      ["session_start", { reason: "startup" }],
      ["session_start", { reason: "resume" }],
      ["session_start", { reason: "new" }],
      ["session_start", { reason: "fork" }],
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

  it("preserves loaded skills and read intervals across reload session_shutdown/session_start", () => {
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
    const makePi = () => createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    const first = makePi();
    registerParent(first.pi);

    // First chunk covers lines 1-4; body starts at line 6, so gate stays locked.
    first.emit("tool_call", { toolName: "read", toolCallId: "r-pre-1", input: { path: skillPath, offset: 1, limit: 4 } }, { cwd });
    first.emit(
      "tool_result",
      { toolName: "read", toolCallId: "r-pre-1", input: { path: skillPath, offset: 1, limit: 4 }, isError: false },
      { cwd },
    );
    assert.equal(first.emit("tool_call", { toolName: "edit", toolCallId: "tc-pre-1", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    // Deploy reload tears down the old runtime; a new registration must restore
    // the partial read interval from the reload snapshot.
    first.emit("session_shutdown", { reason: "reload" }, { cwd });
    const second = makePi();
    registerParent(second.pi);
    second.emit("session_start", { reason: "reload" }, { cwd });
    assert.equal(second.emit("tool_call", { toolName: "edit", toolCallId: "tc-pre-2", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    // Reading the remaining lines completes coverage without re-reading lines 1-4.
    second.emit("tool_call", { toolName: "read", toolCallId: "r-post", input: { path: skillPath, offset: 5, limit: 10 } }, { cwd });
    second.emit(
      "tool_result",
      { toolName: "read", toolCallId: "r-post", input: { path: skillPath, offset: 5, limit: 10 }, isError: false },
      { cwd },
    );
    assert.equal(second.emit("tool_call", { toolName: "edit", toolCallId: "tc-post", input: { path: "src/a.ts" } }, { cwd }), undefined);

    // A second reload restores the fully-loaded state into a third runtime.
    second.emit("session_shutdown", { reason: "reload" }, { cwd });
    const third = makePi();
    registerParent(third.pi);
    third.emit("session_start", { reason: "reload" }, { cwd });
    assert.equal(third.emit("tool_call", { toolName: "edit", toolCallId: "tc-post-reload", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("skips handler registration inside PI_COMS_SUPERVISED_PEER=1", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, handlers, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);

    withSupervisedComsPeerEnv("1", () => {
      registerMandatorySkills(pi);
    });

    assert.equal(handlers.size, 0);
    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-peer", input: { path: "src/a.ts" } }, { cwd }), undefined);
  });

  it("skips tool_call enforcement when PI_COMS_SUPERVISED_PEER=1 is set at call time", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(emit("tool_call", { toolName: "edit", toolCallId: "tc-main", input: { path: "src/a.ts" } }, { cwd })?.block, true);

    let peerResult: unknown = "unset";
    withSupervisedComsPeerEnv("1", () => {
      peerResult = emit("tool_call", { toolName: "edit", toolCallId: "tc-peer-call", input: { path: "src/a.ts" } }, { cwd });
    });
    assert.equal(peerResult, undefined);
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

  // ── Positive work-starting bash gate ─────────────────────────────────────

  it("blocks work-starting bash commands while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const blocked = [
      "gh issue create --title bug",
      "gh pr create --title test",
      "glab issue create --title bug",
      "glab mr create --title test",
      "git checkout -b fix/x",
      "git checkout -B fix/x",
      "git checkout --orphan empty",
      "git -C /repo switch -c feat/x",
      "git switch -C feat/x",
      "git switch --create feat/x",
      "git switch --force-create feat/x",
      "git switch --orphan empty",
      "git worktree add ../wt -b feat/x",
      'git commit -m "x"',
      "git push",
      'git status && git commit -m "x"',
      "rtk git push",
      "echo $(git commit -m x)",
    ];
    for (const command of blocked) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-work", input: { command } }, { cwd });
      assert.equal(res?.block, true, `expected work-starting bash blocked: ${command}`);
    }
  });

  it("allows non-work bash commands while mandatory skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    const allowed = [
      "which rex && rex --help",
      "rex sessions",
      "rex api list",
      "rex split --direction right",
      'rg -n "SLOTS|dream" extensions/ | head -n 5',
      "rg 'a|b;c&d' file",
      "rtk gain --project --format json",
      "uv run pytest",
      "podman ps",
      "kubectl get pods",
      "git status",
      'git log --grep="git commit"',
      'echo "gh issue create"',
      "gh issue create --help",
      "git checkout main",
      "git switch main",
      "git worktree list",
      "gh pr view 123",
      "glab mr list",
    ];
    for (const command of allowed) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-allow", input: { command } }, { cwd });
      assert.equal(res, undefined, `expected non-work bash allowed: ${command}`);
    }
  });

  it("unlocks work-starting bash commands after mandatory skill is read", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(
      emit("tool_call", { toolName: "bash", toolCallId: "tc-before", input: { command: 'git commit -m "x"' } }, { cwd })?.block,
      true,
    );

    emit("tool_call", { toolName: "read", toolCallId: "rc-full", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-full", input: { path: skillPath }, isError: false }, { cwd });

    for (const command of [
      "gh issue create --title bug",
      "gh pr create --title test",
      "glab issue create --title bug",
      "glab mr create --title test",
      "git checkout -b fix/x",
      "git -C /repo switch -c feat/x",
      "git worktree add ../wt -b feat/x",
      'git commit -m "x"',
      "git push",
      "rtk git push",
    ]) {
      assert.equal(
        emit("tool_call", { toolName: "bash", toolCallId: "tc-after", input: { command } }, { cwd }),
        undefined,
        `expected unlocked bash command: ${command}`,
      );
    }
  });

  it("allows generic work-starting tools while a pr-mode skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    for (const toolName of ["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]) {
      const input =
        toolName === "subagent"
          ? { agent: "worker", task: "x" }
          : toolName === "write"
            ? { path: "src/a.ts", content: "export {};\n" }
            : { path: "src/a.ts" };
      assert.equal(
        emit("tool_call", { toolName, toolCallId: `tc-pr-${toolName}`, input }, { cwd }),
        undefined,
        `${toolName} should not be blocked by a pr-mode skill`,
      );
    }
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

  it("allows non-publishing bash commands while a pr-mode skill is unread", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    const allowed = [
      "gh pr view 1",
      "gh pr list",
      "gh pr checks 1",
      "gh issue view 1",
      "gh issue list",
      "git branch",
      "git branch -a",
      'git commit -m "x"',
      "git checkout -b feat/x",
      "git switch -c feat/x",
      "git worktree add ../wt",
      "git status",
      "git log --oneline",
      'rg -n "a|b" . | head',
      "echo hi",
      "uv run pytest",
      "find . -name x",
      "gh issue create --help",
      "gh pr merge --help",
      "glab mr update --help",
      "git push --help",
    ];
    for (const command of allowed) {
      const res = emit("tool_call", { toolName: "bash", toolCallId: "tc-pr-allow", input: { command } }, { cwd });
      assert.equal(res, undefined, `expected pr-mode allow: ${command}`);
    }
  });

  it("blocks pr-mode subagent delegation for PR publishing task text", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    for (const input of [
      { agent: "worker", task: "Run gh pr create --title 'x'" },
      { agent: "worker", tasks: [{ task: "inspect" }, { task: "gh pr merge 1" }] },
      { agent: "worker", chain: [{ task: "git push origin main" }] },
      { agent: "worker", task: "Please use glab mr update 2 --title x" },
      { agent: "worker", task: "Open a pull request for these changes" },
    ]) {
      const res = emit("tool_call", { toolName: "subagent", toolCallId: "tc-pr-sub-block", input }, { cwd });
      assert.equal(res?.block, true, `expected pr-mode subagent block: ${JSON.stringify(input)}`);
    }
  });

  it("allows pr-mode subagent delegation for unrelated task text", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    for (const input of [
      { agent: "worker", task: "inspect module and run tests" },
      { agent: "worker", task: "review the PR and summarize findings" },
      { agent: "worker", task: "check git status and log" },
      { agent: "worker", task: "do not run git push" },
      { agent: "worker", task: "gh pr merge --help" },
      { agent: "worker", chain: [{ task: "Run {previous}" }] },
      { agent: "worker", tasks: [{ task: "run lint" }], chain: [{ task: "run typecheck" }] },
    ]) {
      const res = emit("tool_call", { toolName: "subagent", toolCallId: "tc-pr-sub-allow", input }, { cwd });
      assert.equal(res, undefined, `expected pr-mode subagent allow: ${JSON.stringify(input)}`);
    }
  });

  it("unlocks pr-mode subagent delegation after the pr-mode skill is read", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    const input = { agent: "worker", task: "Run gh pr create --title 'x'" };
    assert.equal(
      emit("tool_call", { toolName: "subagent", toolCallId: "tc-pr-sub-before", input }, { cwd })?.block,
      true,
    );

    emit("tool_call", { toolName: "read", toolCallId: "rc-pr-sub", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-pr-sub", input: { path: skillPath }, isError: false }, { cwd });

    assert.equal(
      emit("tool_call", { toolName: "subagent", toolCallId: "tc-pr-sub-after", input }, { cwd }),
      undefined,
    );
  });

  it("unlocks pr-mode publishing commands after the pr-mode skill is read", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "pr-workflow", requiredPrSkillContent("pr-workflow"));
    const { pi, emit } = createMockPi(() => [makeSkillCommand("pr-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(
      emit("tool_call", { toolName: "bash", toolCallId: "tc-pr-before", input: { command: "gh pr create --title fix" } }, { cwd })?.block,
      true,
    );

    emit("tool_call", { toolName: "read", toolCallId: "rc-pr", input: { path: skillPath } }, { cwd });
    emit("tool_result", { toolName: "read", toolCallId: "rc-pr", input: { path: skillPath }, isError: false }, { cwd });

    for (const command of ["gh pr create --title fix", "gh pr merge 1", "glab mr update 1 --title x", "git push"]) {
      assert.equal(
        emit("tool_call", { toolName: "bash", toolCallId: "tc-pr-after", input: { command } }, { cwd }),
        undefined,
        `expected unlocked pr-mode command: ${command}`,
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

describe("isWorkStartingBashCommand", () => {
  it("allows unrelated CLIs", () => {
    for (const command of [
      "",
      "   \n\t  ",
      "which rex && rex --help",
      "rex sessions",
      "rex api list",
      "rex split --direction right",
      "rtk gain --project --format json",
      "uv run pytest",
      "podman ps",
      "kubectl get pods",
      "ls -la",
      "npm test",
    ]) {
      assert.equal(isWorkStartingBashCommand(command), false, `expected CLI allowed: ${JSON.stringify(command)}`);
    }
  });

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

  it("allows non-work git or forge subcommands", () => {
    for (const command of [
      "git status",
      "git diff",
      "git log -n 5",
      "git checkout main",
      "git checkout -- -b",
      "git switch main",
      "git switch -",
      "git worktree list",
      "git worktree prune",
      "gh pr view 123",
      "gh issue list",
      "glab mr list",
      "glab issue view 5",
      "command -v git",
    ]) {
      assert.equal(isWorkStartingBashCommand(command), false, `expected non-work command allowed: ${JSON.stringify(command)}`);
    }
  });

  it("allows help or version queries for work-starting commands", () => {
    for (const command of [
      "gh issue create --help",
      "gh pr create -h",
      "glab issue create --help",
      "glab mr create --version",
      "git commit --help",
      "git commit -h",
      "git push --help",
      "git push -V",
      "git checkout -b fix/x --help",
      "git checkout -b --help",
      "git switch -c feat/x --help",
      "git switch -c --help",
      "git worktree add --help",
      "git branch --help",
      "gh pr new --help",
      "git --version",
    ]) {
      assert.equal(isWorkStartingBashCommand(command), false, `expected help/version allowed: ${JSON.stringify(command)}`);
    }
  });

  it("blocks GitHub issue or PR creation", () => {
    assert.equal(isWorkStartingBashCommand("gh issue create --title bug"), true);
    assert.equal(isWorkStartingBashCommand("gh pr create --title fix"), true);
    assert.equal(isWorkStartingBashCommand("gh issue new --title bug"), true);
    assert.equal(isWorkStartingBashCommand("gh pr new --title fix"), true);
    assert.equal(isWorkStartingBashCommand('gh -R org/repo issue create --title "--help"'), true);
    assert.equal(isWorkStartingBashCommand('gh pr create --title "--help"'), true);
  });

  it("blocks GitLab issue or MR creation", () => {
    assert.equal(isWorkStartingBashCommand("glab issue create --title bug"), true);
    assert.equal(isWorkStartingBashCommand("glab mr create --title fix"), true);
    assert.equal(isWorkStartingBashCommand("glab issue new --title bug"), true);
    assert.equal(isWorkStartingBashCommand("glab mr new --title fix"), true);
    assert.equal(isWorkStartingBashCommand("glab -R org/repo mr create --title fix"), true);
  });

  it("blocks git branch creation via checkout", () => {
    assert.equal(isWorkStartingBashCommand("git checkout -b fix/x"), true);
    assert.equal(isWorkStartingBashCommand("git checkout -B fix/x"), true);
    assert.equal(isWorkStartingBashCommand("git checkout --orphan empty"), true);
    assert.equal(isWorkStartingBashCommand("git checkout -t origin/feat"), true);
    assert.equal(isWorkStartingBashCommand("git checkout --track origin/feat"), true);
    assert.equal(isWorkStartingBashCommand("git -C /repo checkout -bfix/x"), true);
  });

  it("blocks git branch creation via git branch", () => {
    assert.equal(isWorkStartingBashCommand("git branch feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git branch feat/x origin/main"), true);
    assert.equal(isWorkStartingBashCommand("git branch -t feat/x origin/main"), true);
    assert.equal(isWorkStartingBashCommand("git branch -c new-copy"), true);
    assert.equal(isWorkStartingBashCommand("git branch -m new-name"), true);
  });

  it("allows git branch listing or deletion", () => {
    for (const command of [
      "git branch",
      "git branch -a",
      "git branch -r",
      "git branch -v",
      "git branch -l 'feat*'",
      "git branch --list",
      "git branch --show-current",
      "git branch --merged main",
      "git branch --contains HEAD",
      "git branch --sort committerdate",
      "git branch --format '%(refname:short)'",
      "git branch -d old-branch",
      "git branch -D old-branch",
      "git branch --delete old-branch",
    ]) {
      assert.equal(isWorkStartingBashCommand(command), false, `expected non-creating git branch allowed: ${command}`);
    }
  });

  it("blocks git branch creation via switch", () => {
    assert.equal(isWorkStartingBashCommand("git -C /repo switch -c feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git switch -C feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git switch --create feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git switch --force-create=feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git switch --orphan empty"), true);
    assert.equal(isWorkStartingBashCommand("git switch -t origin/feature"), true);
    assert.equal(isWorkStartingBashCommand("git switch --track origin/feature"), true);
  });

  it("blocks git worktree add", () => {
    assert.equal(isWorkStartingBashCommand("git worktree add ../wt -b feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git -C /repo worktree add ../wt"), true);
  });

  it("blocks git commit", () => {
    assert.equal(isWorkStartingBashCommand('git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand('git commit -m "--help"'), true);
    assert.equal(isWorkStartingBashCommand('git -c user.name=Test --git-dir=/repo/.git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand('2>/dev/null git commit -m "x"'), true);
  });

  it("blocks git push", () => {
    assert.equal(isWorkStartingBashCommand("git push"), true);
    assert.equal(isWorkStartingBashCommand("git push -u origin feat/x"), true);
    assert.equal(isWorkStartingBashCommand("git -C /repo push"), true);
  });

  it("blocks work-starting commands in chains or subshells", () => {
    assert.equal(isWorkStartingBashCommand('git status && git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand("git status; git push"), true);
    assert.equal(isWorkStartingBashCommand('rg "a|b" f |& git push'), true);
    assert.equal(isWorkStartingBashCommand('(git commit -m "x")'), true);
  });

  it("blocks work-starting commands behind transparent wrappers", () => {
    assert.equal(isWorkStartingBashCommand("rtk git push"), true);
    assert.equal(isWorkStartingBashCommand('rtk proxy git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand('env FOO=1 git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand("env -S 'git push'"), true);
    assert.equal(isWorkStartingBashCommand("env --split-string='FOO=1 git commit -m x'"), true);
    assert.equal(isWorkStartingBashCommand("time -p git push"), true);
    assert.equal(isWorkStartingBashCommand("timeout 10 git push"), true);
    assert.equal(isWorkStartingBashCommand('nice -n 5 git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand("nohup git push"), true);
    assert.equal(isWorkStartingBashCommand('command git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand("sudo -u root git push"), true);
    assert.equal(isWorkStartingBashCommand("doas -u root git push"), true);
    assert.equal(isWorkStartingBashCommand('exec git commit -m "x"'), true);
    assert.equal(isWorkStartingBashCommand("stdbuf -oL git push"), true);
    assert.equal(isWorkStartingBashCommand("echo msg | xargs -I{} git commit -m {}"), true);
    assert.equal(isWorkStartingBashCommand("/usr/bin/git push"), true);
  });

  it("blocks work-starting commands inside shell control-flow blocks", () => {
    assert.equal(isWorkStartingBashCommand('if true; then git commit -m "x"; fi'), true);
    assert.equal(isWorkStartingBashCommand("if git commit -m x; then echo ok; fi"), true);
    assert.equal(isWorkStartingBashCommand("while git push; do sleep 1; done"), true);
    assert.equal(isWorkStartingBashCommand("until gh pr create --fill; do :; done"), true);
    assert.equal(isWorkStartingBashCommand("for i in 1; do git push; done"), true);
    assert.equal(isWorkStartingBashCommand("case $x in a) git push ;; esac"), true);
  });

  it("allows non-work commands inside shell control-flow blocks", () => {
    assert.equal(isWorkStartingBashCommand("if true; then echo ok; fi"), false);
    assert.equal(isWorkStartingBashCommand("time -p echo ok"), false);
    assert.equal(isWorkStartingBashCommand("case $x in a) echo ok ;; esac"), false);
  });

  it("blocks work-starting commands inside literal eval or shell -c scripts", () => {
    assert.equal(isWorkStartingBashCommand("bash -c 'git push'"), true);
    assert.equal(isWorkStartingBashCommand("bash -O extglob -c 'git push'"), true);
    assert.equal(isWorkStartingBashCommand("bash --option extglob -c 'git push'"), true);
    assert.equal(isWorkStartingBashCommand("sh -ec 'gh issue create --title x'"), true);
    assert.equal(isWorkStartingBashCommand('eval "git commit -m x"'), true);
  });

  it("allows non-work commands inside literal eval or shell -c scripts", () => {
    assert.equal(isWorkStartingBashCommand("bash -c 'echo ok'"), false);
    assert.equal(isWorkStartingBashCommand('eval "git status"'), false);
  });

  it("blocks work-starting commands in heredocs fed to shell interpreters", () => {
    assert.equal(isWorkStartingBashCommand("bash <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(isWorkStartingBashCommand("sh <<EOF\ngit push\nEOF"), true);
    assert.equal(isWorkStartingBashCommand("sudo bash <<'EOF'\ngh pr create --title x\nEOF"), true);
  });

  it("allows non-work heredocs fed to shell interpreters", () => {
    assert.equal(isWorkStartingBashCommand("bash <<'EOF'\necho hello\nEOF"), false);
  });

  it("blocks work-starting commands inside command substitutions or expanding heredocs", () => {
    assert.equal(isWorkStartingBashCommand("echo $(git commit -m x)"), true);
    assert.equal(isWorkStartingBashCommand("echo `git push`"), true);
    assert.equal(isWorkStartingBashCommand('echo "$(gh pr create --title x)"'), true);
    assert.equal(isWorkStartingBashCommand("cat <<EOF\n$(git commit -m x)\nEOF"), true);
  });

  it("blocks work-starting commands invoked through find -exec", () => {
    assert.equal(isWorkStartingBashCommand(String.raw`find . -exec git push \;`), true);
    assert.equal(isWorkStartingBashCommand("find . -execdir gh pr create {} +"), true);
    assert.equal(isWorkStartingBashCommand(String.raw`find . -ok git commit -m x \;`), true);
    assert.equal(isWorkStartingBashCommand("find . -name x"), false);
    assert.equal(isWorkStartingBashCommand(String.raw`find . -exec echo hi \;`), false);
  });

  it("logs debug event when positive work-starting bash trigger matches", () => {
    inTempLogHome("sess-work-starting-bash-debug", () => {
      setLogLevelPin("mandatory-skills", "debug");
      assert.equal(isWorkStartingBashCommand("git push"), true);
      assert.equal(isWorkStartingBashCommand("echo $(git commit -m x)"), true);

      const logPath = getPiLogPath("mandatory-skills");
      assert.ok(logPath && fs.existsSync(logPath));
      const logText = fs.readFileSync(logPath, "utf8");
      assert.match(logText, /mandatory_skills_work_starting_bash/);
      assert.match(logText, /"via":"statement"/);
      assert.match(logText, /"via":"substitution"/);
    });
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

  it("ignores unrelated delegated task text", () => {
    for (const text of [
      "inspect module",
      "run tests",
      "review the PR and summarize findings",
      "git status",
      "gh pr view 1",
      "gh pr checks 1",
      "do not run git push",
      "Do not open a pull request",
      "gh pr merge --help",
      "git push --version",
      'The docs say "gh pr create" is the command',
    ]) {
      assert.equal(isPrWorkStartingTaskText(text), false, `expected non-publishing task text: ${text}`);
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

  it("does not block delegated tasks for work-mode skills", () => {
    const { cwd, skillsRoot } = makeProject();
    const skillPath = writeSkill(skillsRoot, "team-workflow", requiredSkillContent("team-workflow"));
    const { pi } = createMockPi(() => [makeSkillCommand("team-workflow", skillPath)]);
    registerParent(pi);

    assert.equal(checkDelegatedTaskGuard("Run git push origin main"), null);
    assert.equal(cwd.length > 0, true);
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
