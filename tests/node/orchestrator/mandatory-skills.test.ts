/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  formatMandatorySkillBlockReason,
  hasRequireBeforeWork,
  invalidateMandatorySkillsCache,
  isSkillRequireBeforeWork,
  registerMandatorySkills,
} from "../../../extensions/orchestrator/mandatory-skills.js";
import { getPiLogPath, setLogLevelPin } from "../../../extensions/shared/file-logger.js";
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

function createMockPi(getCommandsImpl: () => unknown[]) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getCommands: getCommandsImpl,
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

    for (const toolName of ["read", "trail_find_code", "coms_send", "ask_user", "bash"]) {
      const res = emit("tool_call", { toolName, toolCallId: `tc-${toolName}`, input: { path: "README.md" } }, { cwd });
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
});
