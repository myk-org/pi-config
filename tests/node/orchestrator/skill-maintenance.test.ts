/**
 * Skill maintenance (issues #1074, #1147, #1155).
 *
 * Non-blocking skill maintenance: `/adopt-skill` marks any non-package loaded skill
 * (`skill-maintenance: auto`), brand-new `.pi/skills/<name>/SKILL.md` writes auto-adopt,
 * adopted skills steer mid-turn on failure, and edits record provenance + a one-line
 * turn summary. No `write`/`edit` or `bash` tool call is ever blocked.
 */

import { describe, it, afterEach } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  adoptSkill,
  invalidateSkillMaintenanceCache,
  isMarkedSkill,
  listUnmarkedSkills,
  MAINTAINER_INSTRUCTION,
  MARKER_LINE,
  markedSkillsInText,
  registerSkillMaintenance,
  stampSkill,
  type RegisteredSkillInfo,
} from "../../../extensions/orchestrator/skill-maintenance.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const cleanups: Array<() => void> = [];

const MARKED = `---\nname: searxng\ndescription: "Search with the local instance"\n${MARKER_LINE}\n---\n\n# SearXNG\n\nRun the query.\n`;
const UNMARKED = `---\nname: searxng\ndescription: "Search with the local instance"\n---\n\n# SearXNG\n\nRun the query.\n`;

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function project(): { cwd: string; root: string } {
  const cwd = tempDir("skill-maint-");
  const root = path.join(cwd, ".pi", "skills");
  fs.mkdirSync(root, { recursive: true });
  return { cwd, root };
}

function writeSkill(root: string, name: string, content = MARKED): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, content);
  return file;
}

function makeSkillInfo(
  name: string,
  filePath: string,
  scope: RegisteredSkillInfo["scope"] = "project",
  origin: RegisteredSkillInfo["origin"] = "top-level",
): RegisteredSkillInfo {
  const abs = path.resolve(filePath);
  return { name, filePath: abs, baseDir: path.dirname(abs), scope, origin };
}


function createMockPi(getCommandsImpl?: () => unknown[]) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const messages: Array<{ msg: any; opts: any }> = [];
  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerTool(def: any) {
      if (def?.name) tools.set(def.name, def);
    },
    sendMessage(msg: any, opts: any) {
      messages.push({ msg, opts });
    },
  };
  if (getCommandsImpl !== undefined) {
    pi.getCommands = getCommandsImpl;
  }
  const emit = (event: string, payload: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };
  return { pi, handlers, commands, tools, messages, emit };
}

function registerSkillMaintenanceParent(pi: any): void {
  withSubagentChildEnv(undefined, () => {
    registerSkillMaintenance(pi);
  });
}

function makeCtx(cwd: string, sessionId = "sess-1") {
  const notifications: Array<{ text: string; level: string }> = [];
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (text: string, level = "info") => notifications.push({ text, level }),
    },
    notifications,
  };
}


afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

// ── isMarkedSkill & stampSkill ──────────────────────────────────────────────

describe("isMarkedSkill & stampSkill", () => {
  it("detects skill-maintenance: auto only inside frontmatter", () => {
    assert.equal(isMarkedSkill(MARKED), true);
    assert.equal(isMarkedSkill(UNMARKED), false);
    assert.equal(isMarkedSkill(`# No frontmatter\n\n${MARKER_LINE}\n`), false);
    assert.equal(isMarkedSkill(`---\nname: x\n  skill-maintenance : auto  \n---\nbody`), true);
    assert.equal(isMarkedSkill(`---\nname: x\nskill-maintenance: manual\n---\nbody`), false);
  });

  it("stamps existing frontmatter, preserves body, and is idempotent", () => {
    const first = stampSkill(UNMARKED);
    assert.equal(first.changed, true);
    assert.equal(isMarkedSkill(first.content), true);
    assert.ok(first.content.includes(MAINTAINER_INSTRUCTION));
    assert.ok(first.content.includes("# SearXNG"));
    assert.ok(first.content.includes("Run the query."));

    const second = stampSkill(first.content);
    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);
  });
});

// ── adoptSkill ──────────────────────────────────────────────────────────────

describe("adoptSkill", () => {

  it("refuses shipped package skills, alias symlinks to git package skills, path traversal, and missing skills", () => {
    const { cwd, root } = project();
    const pkgGitDir = tempDir("adopt-git-pkg-");
    const nmDir = path.join(tempDir("adopt-nm-pkg-"), "node_modules", "pkg", "skills");

    const pkgGitFile = writeSkill(pkgGitDir, "git-pkg-skill", UNMARKED);
    const pkgNmFile = writeSkill(nmDir, "nm-pkg-skill", UNMARKED);
    fs.symlinkSync(path.dirname(pkgGitFile), path.join(root, "git-pkg-alias"));
    fs.symlinkSync(path.dirname(pkgNmFile), path.join(root, "nm-pkg-alias"));

    const skills: RegisteredSkillInfo[] = [
      makeSkillInfo("git-pkg-skill", pkgGitFile, "user", "package"),
      makeSkillInfo("nm-pkg-skill", pkgNmFile, "user", "top-level"),
      makeSkillInfo("git-pkg-alias", path.join(root, "git-pkg-alias", "SKILL.md"), "project", "top-level"),
    ];

    assert.equal(adoptSkill(cwd, "git-pkg-skill", skills).ok, false);
    assert.equal(adoptSkill(cwd, "nm-pkg-skill", skills).ok, false);
    assert.equal(adoptSkill(cwd, "git-pkg-alias", skills).ok, false);
    // Fallback alias (not in `skills`, resolved via .pi/skills/) also refused
    assert.equal(adoptSkill(cwd, "nm-pkg-alias", skills).ok, false);
    assert.equal(adoptSkill(cwd, "../escape", skills).ok, false);
    assert.equal(adoptSkill(cwd, "a/b", skills).ok, false);
    assert.equal(adoptSkill(cwd, "", skills).ok, false);
    assert.equal(adoptSkill(cwd, "does-not-exist", skills).ok, false);

    // None of the package files were modified
    assert.equal(isMarkedSkill(fs.readFileSync(pkgGitFile, "utf-8")), false);
    assert.equal(isMarkedSkill(fs.readFileSync(pkgNmFile, "utf-8")), false);
  });
});

// ── markedSkillsInText ──────────────────────────────────────────────────────

describe("markedSkillsInText", () => {

  it("ignores skill directory prefix collisions like foobar when only foo is adopted", () => {
    const { cwd, root } = project();
    const fooFile = writeSkill(root, "foo", MARKED);
    const skills = [makeSkillInfo("foo", fooFile, "project", "top-level")];

    assert.deepEqual(markedSkillsInText(cwd, `bash ${path.join(root, "foobar", "run.sh")}`, skills), []);
    assert.deepEqual(markedSkillsInText(cwd, `bash ${path.join(root, "foo", "run.sh")}`, skills), ["foo"]);
  });
});

// ── registerSkillMaintenance (non-blocking) ─────────────────────────────────

describe("registerSkillMaintenance", () => {

  it("auto-stamps brand-new .pi/skills/<name>/SKILL.md in main checkout and linked worktree, leaving already-marked untouched", () => {
    const mainRepo = tempDir("wt-main-");
    execFileSync("git", ["init", "-q"], { cwd: mainRepo, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, env: isolatedGitEnv() });
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# repo\n");
    execFileSync("git", ["add", "README.md"], { cwd: mainRepo, env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo, env: isolatedGitEnv() });

    const wtDir = path.join(tempDir("wt-linked-parent-"), "wt");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat", wtDir], { cwd: mainRepo, env: isolatedGitEnv() });

    const { pi, emit } = createMockPi(() => []);
    registerSkillMaintenanceParent(pi);

    // 1. Main checkout brand-new unmarked write -> auto-stamped
    const mainInput = { path: ".pi/skills/new-main/SKILL.md", content: UNMARKED };
    assert.equal(emit("tool_call", { toolName: "write", toolCallId: "c1", input: mainInput }, makeCtx(mainRepo)), undefined);
    assert.equal(isMarkedSkill(mainInput.content), true);
    assert.ok(mainInput.content.includes(MAINTAINER_INSTRUCTION));

    // 2. Linked worktree brand-new unmarked write -> auto-stamped
    const wtInput = { path: ".pi/skills/new-wt/SKILL.md", content: UNMARKED };
    assert.equal(emit("tool_call", { toolName: "write", toolCallId: "c2", input: wtInput }, makeCtx(wtDir)), undefined);
    assert.equal(isMarkedSkill(wtInput.content), true);
    assert.ok(wtInput.content.includes(MAINTAINER_INSTRUCTION));

    // 3. Brand-new ALREADY-marked write -> left untouched
    const markedInput = { path: ".pi/skills/already-marked/SKILL.md", content: MARKED };
    assert.equal(emit("tool_call", { toolName: "write", toolCallId: "c3", input: markedInput }, makeCtx(wtDir)), undefined);
    assert.equal(markedInput.content, MARKED);
  });

  it("refuses adoption if a project skill symlink is retargeted into a package skill after caching", () => {
    invalidateSkillMaintenanceCache();
    const { cwd, root } = project();
    const localDir = tempDir("retarget-local-");
    const localTarget = writeSkill(localDir, "flip-skill", UNMARKED);
    const pkgDir = path.join(tempDir("retarget-pkg-"), "node_modules", "pkg", "skills");
    const pkgTarget = writeSkill(pkgDir, "flip-skill", UNMARKED);

    const linkPath = path.join(root, "flip-skill");
    fs.symlinkSync(path.dirname(localTarget), linkPath);
    const skills = [makeSkillInfo("flip-skill", path.join(linkPath, "SKILL.md"), "project", "top-level")];

    // Prime skill table cache while symlink points to local skill
    assert.deepEqual(listUnmarkedSkills(cwd, skills), ["flip-skill"]);

    // Retarget symlink to package skill using the same skills array reference
    fs.unlinkSync(linkPath);
    fs.symlinkSync(path.dirname(pkgTarget), linkPath);

    const res = adoptSkill(cwd, "flip-skill", skills);
    assert.equal(res.ok, false);
    assert.match(res.message, /package skill/i);
    assert.equal(isMarkedSkill(fs.readFileSync(pkgTarget, "utf-8")), false);
  });

  it("registers nothing when PI_SUBAGENT_CHILD=1 (#1864)", () => {
    invalidateSkillMaintenanceCache();
    const { pi, handlers, commands, tools } = createMockPi(() => []);

    withSubagentChildEnv("1", () => {
      registerSkillMaintenance(pi);
    });

    assert.equal(handlers.size, 0, "expected zero event listeners registered for subagent child");
    assert.equal(commands.size, 0, "expected /adopt-skill not registered for subagent child");
    assert.equal(tools.size, 0, "expected skill_adopt not registered for subagent child");
  });
});
