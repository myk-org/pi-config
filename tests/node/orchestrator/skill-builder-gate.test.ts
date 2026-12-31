/** An outdated adopted skill is improved before it is changed (#2386). In memory: no real files, processes or timers. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { shellWritesInto } from "../../../extensions/orchestrator/skill-builder-gate.js";
import { invalidateSkillMaintenanceCache, registerSkillMaintenance } from "../../../extensions/orchestrator/skill-maintenance.js";
import { readFrontmatterNumber, withFrontmatterNumber } from "../../../extensions/shared/skill-frontmatter.js";
import { collectSkills } from "../../../scripts/pidash-api.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const REPO = "/virtual/repo";
const BUILDER = "/virtual/package/skills/skill-builder";
const DEMO = `${REPO}/.pi/skills/demo`;
const skill = (extra = "", body = "Run it.") => `---\nname: demo\ndescription: "Demo"\nskill-maintenance: auto\n${extra}---\n\n${body}\n`;

function startSession(t: any, content: string, opts: { subagent?: boolean; builder?: boolean; checkOk?: boolean; other?: string } = {}) {
  const files: Record<string, string> = {
    [`${BUILDER}/SKILL.md`]: "---\nname: skill-builder\nbuilder-version: 2\n---\n\nBUILDER RULES\n",
    [`${BUILDER}/references/improve.md`]: "IMPROVE STEPS\n",
    [`${DEMO}/SKILL.md`]: content,
    [`${DEMO}/references/more.md`]: "more\n",
    [`${REPO}/.pi/skills/other/SKILL.md`]: opts.other ?? skill(),
  };
  stubFileSystem(t, {}, files);
  t.mock.method(fs, "writeFileSync", (file: unknown, data: unknown) => { files[String(file)] = String(data); });
  syncBuiltinESMExports();
  invalidateSkillMaintenanceCache();

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: Array<{ customType: string; content: string; triggerTurn?: boolean }> = [];
  const command = (name: string, dir: string, origin: string) => ({ name: `skill:${name}`, source: "skill", sourceInfo: { path: `${dir}/SKILL.md`, scope: "project", origin } });
  const commands = [
    command("demo", DEMO, "top-level"),
    command("other", `${REPO}/.pi/skills/other`, "top-level"),
    ...(opts.builder === false ? [] : [command("skill-builder", BUILDER, "package")]),
  ];
  const checked: string[] = [];
  const pi: any = {
    on: (name: string, fn: any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    registerCommand() {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    getCommands: () => commands,
    sendMessage: (message: any, options: any) => { messages.push({ ...message, triggerTurn: options?.triggerTurn }); },
  };
  withSubagentChildEnv(opts.subagent ? "1" : undefined, () => {
    registerSkillMaintenance(pi, {
      gate: { builderDir: BUILDER, runCheck: async (_script, dir) => { checked.push(dir); return { ok: opts.checkOk !== false, output: "check output" }; } },
    });
  });
  const ctx = { cwd: REPO, sessionManager: { getSessionId: () => "s" } };
  const emit = (name: string, event: any = {}): any => {
    for (const fn of handlers.get(name) ?? []) {
      const result = fn(event, ctx);
      if (result?.block) return result;
    }
    return undefined;
  };
  let calls = 0;
  /** One call from start to end; `change` is what the tool does to the files. */
  const call = (toolName: string, input: any, change: () => void = () => {}): string | null => {
    const toolCallId = `call-${++calls}`;
    const refused = emit("tool_call", { toolName, toolCallId, input });
    if (refused) return refused.reason;
    change();
    emit("tool_result", { toolName, toolCallId, input, isError: false });
    return null;
  };
  const edit = (file = `${DEMO}/SKILL.md`, change?: () => void) => call("edit", { path: file, edits: [] }, change);
  /** The next step of the model: queued messages arrive first. */
  const nextStep = () => {
    for (const message of messages) emit("message_start", { message });
    emit("turn_start");
  };
  const improved = async (name = "demo") => (await tools.get("skill_adopt").execute("id", { action: "improved", name }, undefined, undefined, ctx)).details;
  const ofType = (type: string) => messages.filter((message) => message.customType === type);
  return { files, edit, call, emit, nextStep, improved, ofType, tools, checked };
}

describe("changing an adopted skill (#2386)", () => {
  for (const [state, extra] of [["no tag", ""], ["an old tag", "skill-builder: 1\n"]] as const) {
    it(`with ${state} is refused once, with the instructions, and open afterwards`, (t) => {
      const s = startSession(t, skill(extra));
      assert.match(s.edit()!, /Not up to date with skill-builder version 2: `demo`/);
      assert.match(s.edit(`${DEMO}/references/more.md`)!, /Not up to date/, "other calls of the same step were made without the instructions");
      const guides = s.ofType("skill-builder-guide");
      assert.equal(guides.length, 1);
      assert.match(guides[0]!.content, /BUILDER RULES[\s\S]*IMPROVE STEPS/);
      s.nextStep();
      assert.equal(s.edit(), null);
      assert.match(s.edit(`${REPO}/.pi/skills/other/SKILL.md`)!, /`other`/, "each skill is opened on its own");
      assert.equal(s.ofType("skill-builder-guide").length, 1, "the instructions are sent once");
    });
  }

  it("goes on as before with the current or a newer tag, for skills that are not adopted, and without the builder", (t) => {
    assert.equal(startSession(t, skill("skill-builder: 2\n")).edit(), null);
    assert.equal(startSession(t, skill("skill-builder: 3\n")).edit(), null);
    assert.equal(startSession(t, "---\nname: demo\n---\n\nText\n").edit(), null);
    assert.equal(startSession(t, skill(), { builder: false }).edit(), null);
  });

  it("is checked for shell commands and background commands too", (t) => {
    const s = startSession(t, skill());
    for (const tool of ["bash", "background_command"]) assert.match(s.call(tool, { command: "echo x >> .pi/skills/demo/SKILL.md" })!, /Not up to date/);
    assert.equal(s.call("bash", { command: "cat .pi/skills/demo/SKILL.md" }), null);
  });

  it("does not send the instructions again when the model has read them", (t) => {
    const s = startSession(t, skill());
    s.call("read", { path: `${BUILDER}/references/improve.md` });
    assert.match(s.edit()!, /in this conversation/);
    assert.equal(s.ofType("skill-builder-guide").length, 0);
    s.nextStep();
    assert.equal(s.edit(), null);
  });

  it("is always refused in a subagent, which cannot finish an improvement", (t) => {
    const s = startSession(t, skill(), { subagent: true });
    assert.match(s.edit()!, /A subagent cannot[\s\S]*carry on with your other work[\s\S]*main session has to bring `demo` up to date first/);
    s.nextStep();
    assert.match(s.edit()!, /A subagent cannot/);
    assert.equal(s.tools.size, 0);
    assert.equal(s.ofType("skill-builder-guide").length, 0);
  });
});

describe("the tag of a skill (#2386)", () => {
  const tag = (s: ReturnType<typeof startSession>, file = `${DEMO}/SKILL.md`) => readFrontmatterNumber(s.files[file]!, "skill-builder");

  it("is written by skill_adopt after the check passed", async (t) => {
    const s = startSession(t, skill("skill-builder: 1\n"));
    assert.equal((await s.improved()).ok, false, "the instructions were not loaded");
    assert.deepEqual(s.checked, []);
    s.nextStep();
    assert.equal((await s.improved()).ok, true);
    assert.deepEqual(s.checked, [DEMO]);
    assert.equal(tag(s), 2);
  });

  it("is not written when the check fails", async (t) => {
    const s = startSession(t, skill(), { checkOk: false });
    s.edit();
    s.nextStep();
    const result = await s.improved();
    assert.equal(result.ok, false);
    assert.match(result.message, /check output/);
    assert.equal(tag(s), null);
  });

  it("is put back when a tool changed or removed it", (t) => {
    const s = startSession(t, skill());
    s.edit();
    s.nextStep();
    s.edit(undefined, () => { s.files[`${DEMO}/SKILL.md`] = skill("skill-builder: 2\n", "New text"); });
    assert.equal(tag(s), null);
    assert.match(s.files[`${DEMO}/SKILL.md`]!, /New text/);

    const current = startSession(t, skill("skill-builder: 2\n"));
    current.edit(undefined, () => { current.files[`${DEMO}/SKILL.md`] = skill("", "New text"); });
    assert.equal(tag(current), 2);
  });

  it("is not accepted in a new skill, which is open without a refusal", async (t) => {
    const s = startSession(t, skill());
    for (const file of [`${REPO}/.pi/skills/fresh/SKILL.md`, path.join(os.homedir(), ".agents/skills/fresh-global/SKILL.md")]) {
      const content = skill("skill-builder: 2\n");
      assert.equal(s.call("write", { path: file, content }, () => { s.files[file] = content; }), null);
      assert.equal(tag(s, file), null);
    }
    assert.equal((await s.improved("fresh-global")).ok, true);
  });

  it("is asked for once when the work ends without it", async (t) => {
    const s = startSession(t, skill());
    s.edit();
    s.nextStep();
    s.emit("agent_end", { messages: [] });
    assert.equal(s.ofType("skill-builder-finish").length, 0, "nothing was changed");
    s.edit();
    s.nextStep();
    s.edit();
    s.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
    assert.equal(s.ofType("skill-builder-finish").length, 0, "the user stopped the work");
    s.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
    s.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
    const [finish, ...more] = s.ofType("skill-builder-finish");
    assert.match(finish!.content, /`demo`[\s\S]*skill_adopt\(action="improved"/);
    assert.equal(finish!.triggerTurn, true);
    assert.equal(more.length, 0);
  });
});

describe("a skill that was deleted and written again (#2386)", () => {
  const FILE = `${DEMO}/SKILL.md`;
  const rewrites: Array<[string, string, any]> = [
    ["the write tool", "write", { path: FILE, content: skill() }],
    ["a shell command", "bash", { command: "cat > .pi/skills/demo/SKILL.md <<'EOF'\ntext\nEOF" }],
    ["moving a copy back", "bash", { command: "mv /tmp/demo/SKILL.md .pi/skills/demo/SKILL.md" }],
  ];
  for (const [how, tool, input] of rewrites) {
    for (const [state, before] of [["outdated", ""], ["current", "skill-builder: 2\n"]] as const) {
      it(`with ${how} has no tag and is asked for at the end, when it was ${state}`, (t) => {
        const s = startSession(t, skill(before));
        assert.equal(s.call("bash", { command: "rm -rf .pi/skills/demo" }, () => { delete s.files[FILE]; }), null);
        assert.equal(s.call(tool, input, () => { s.files[FILE] = skill("skill-builder: 2\n", "Rewritten"); }), null);
        assert.equal(readFrontmatterNumber(s.files[FILE]!, "skill-builder"), null, "a tag that came with the text does not count");
        s.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
        assert.match(s.ofType("skill-builder-finish")[0]!.content, /`demo`/);
      });
    }
  }

  it("is asked for again after it was finished once", async (t) => {
    const s = startSession(t, skill());
    const end = () => s.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
    s.edit();
    s.nextStep();
    s.edit();
    end();
    assert.equal((await s.improved()).ok, true);
    s.call("bash", { command: "rm .pi/skills/demo/SKILL.md" }, () => { delete s.files[FILE]; });
    s.call("write", { path: FILE, content: skill() }, () => { s.files[FILE] = skill(); });
    end();
    assert.equal(s.ofType("skill-builder-finish").length, 2);
  });
});

describe("shellWritesInto (#2386)", () => {
  const inDemo = (abs: string) => abs === DEMO || abs.startsWith(`${DEMO}/`);
  const writes = (command: string, cwd = REPO) => shellWritesInto(command, cwd, inDemo);

  it("finds writes into a skill", () => {
    for (const command of [
      "echo x > .pi/skills/demo/SKILL.md",
      `cat > "${DEMO}/references/new.md" <<'EOF'\ntext\nEOF`,
      "echo x | tee -a .pi/skills/demo/SKILL.md",
      "sed -i 's/a/b/' .pi/skills/demo/SKILL.md",
      "cd .pi/skills/demo && sed -i 's/a/b/' SKILL.md",
      "cd .pi/skills && echo x >> demo/SKILL.md",
      "cp /tmp/new.md .pi/skills/demo/SKILL.md",
      "mv /tmp/new.md .pi/skills/demo/ && echo done",
      "cp -t .pi/skills/demo/references /tmp/a.md",
      "F=.pi/skills/demo/SKILL.md; echo x > $F",
      "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('.pi/skills/demo/SKILL.md')\np.write_text('x')\nEOF",
      `node -e "require('fs').writeFileSync('.pi/skills/demo/SKILL.md', 'x')"`,
      "bash -c 'echo x > .pi/skills/demo/SKILL.md'",
    ]) assert.equal(writes(command), true, command);
    assert.equal(writes("echo x > SKILL.md", DEMO), true);
  });

  it("leaves reading, copying away, removing, Git and other files alone", () => {
    for (const command of [
      "cat .pi/skills/demo/SKILL.md > /tmp/copy.md",
      "cp -a .pi/skills/demo /tmp/backup",
      "sed -n 1,5p .pi/skills/demo/SKILL.md",
      "rm -rf .pi/skills/demo",
      "git checkout main -- .pi/skills/demo && git pull",
      "bash .pi/skills/demo/scripts/run.sh > /tmp/out.log 2>&1",
      "python3 .pi/skills/demo/scripts/run.py",
      "python3 -c \"print(open('.pi/skills/demo/SKILL.md').read())\"",
      "echo x > .pi/skills/demo-two/SKILL.md",
      "echo x > SKILL.md",
    ]) assert.equal(writes(command), false, command);
  });
});

describe("numbers in the frontmatter (#2386)", () => {
  it("are read and written without touching the rest", () => {
    const text = "---\r\nname: a\r\nskill-builder: 1\r\n---\r\nskill-builder: 9\r\n";
    assert.equal(readFrontmatterNumber(text, "skill-builder"), 1);
    assert.equal(withFrontmatterNumber(text, "skill-builder", 2), text.replace("skill-builder: 1", "skill-builder: 2"));
    assert.equal(withFrontmatterNumber(text, "skill-builder", null), text.replace("skill-builder: 1\r\n", ""));
    assert.equal(readFrontmatterNumber("---\nskill-builder: soon\n---\n", "skill-builder"), null);
    assert.equal(withFrontmatterNumber("no frontmatter", "skill-builder", 2), "no frontmatter");
  });
});

describe("/api/skills (#2386)", () => {
  it("lists adopted skills that are outdated", (t) => {
    const files: Record<string, string> = {
      "/pkg/skills/skill-builder/SKILL.md": "---\nname: skill-builder\nbuilder-version: 2\n---\n",
      [`${REPO}/.pi/skills/old/SKILL.md`]: skill("skill-builder: 1\n"),
      [`${REPO}/.pi/skills/new/SKILL.md`]: skill("skill-builder: 2\n"),
      [`${REPO}/.pi/skills/plain/SKILL.md`]: "---\nname: plain\n---\n",
    };
    stubFileSystem(t, {}, files);
    const open = Object.keys(files);
    t.mock.method(fs, "readdirSync", (dir: unknown) => {
      const names = new Set(open.filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(String(dir).length + 1).split("/")[0]!));
      return [...names].map((name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false }));
    });
    t.mock.method(fs, "openSync", (file: unknown) => {
      if (!(String(file) in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return open.indexOf(String(file));
    });
    t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
      Buffer.from(files[open[fd]!]!).copy(buffer, offset, position, position + length));
    t.mock.method(fs, "closeSync", () => {});
    syncBuiltinESMExports();
    const result = collectSkills({ homeDir: "/virtual/home", packageRoot: "/pkg" } as any, REPO);
    assert.equal(result.builderVersion, 2);
    assert.deepEqual(result.outdated, ["old"]);
    assert.equal(result.outdatedCount, 1);
  });
});
