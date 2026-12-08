/**
 * Focused single-behavior unit tests for opt-in compaction-aware SKILL.md
 * frontmatter triggers (issue #1710).
 */
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  SKILL_MAX_BYTES,
  clearSkillTriggersCache,
  discoverTriggeredSkills,
  matchSkillBash,
  matchSkillKeyword,
  matchSkillTool,
  parseSkillFrontmatter,
  readSkillFileSafely,
  registerSkillTriggers,
} from "../../../extensions/orchestrator/skill-triggers.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const originalChild = process.env.PI_SUBAGENT_CHILD;

before(() => {
  delete process.env.PI_SUBAGENT_CHILD;
});

after(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});

afterEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
  clearSkillTriggersCache();
  resetSessionBridge({ all: true });
});

interface CapturedHandler {
  event: string;
  fn: (event: any, ctx: any) => Promise<any> | any;
}

function makeMockPi(commands: any[] = []): { pi: any; handlers: CapturedHandler[] } {
  const handlers: CapturedHandler[] = [];
  const pi: any = {
    on: (event: string, fn: any) => handlers.push({ event, fn }),
    getCommands: () => commands,
  };
  return { pi, handlers };
}

function getHandler(handlers: CapturedHandler[], event: string): CapturedHandler {
  const h = handlers.find((x) => x.event === event);
  assert.ok(h, `expected ${event} handler to be registered`);
  return h;
}

function writeSkill(rootDir: string, relDir: string, content: string): string {
  const skillDir = path.join(rootDir, relDir);
  fs.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
}

function makeIsolatedEnv(prefix: string) {
  const root = makeTempDir(prefix);
  const cwd = path.join(root, "workspace");
  const homeDir = path.join(root, "home");
  const pkgSkillsDir = path.join(root, "pkg-skills");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(pkgSkillsDir, { recursive: true });
  return {
    root,
    cwd,
    homeDir,
    pkgSkillsDir,
    opts: {
      homeDir,
      packageSkillsDir: pkgSkillsDir,
      includeMainCheckout: false,
      restrictedFolders: [] as string[],
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeBeforeAgentStartEvent(cwd: string, prompt: string) {
  return {
    type: "before_agent_start",
    messageType: "user" as const,
    prompt,
    systemPrompt: "# base system prompt",
    systemPromptOptions: {
      cwd,
      forceSystemPrompt: undefined,
      sections: {} as Record<string, string>,
    },
  };
}

describe("parseSkillFrontmatter (#1710)", () => {
  it("parses indented and flush block lists plus inline lists", () => {
    const raw = [
      "---",
      "name: pr-workflow",
      "description: End-to-end PR workflow",
      "trigger-keywords:",
      "  - start work on",
      "  - 'open a pr'",
      "trigger-tools:",
      "- coms_peer_spawn",
      "- coms_*",
      'trigger-bash: ["gh pr create", "git worktree add"]',
      "---",
      "# Workflow Body",
      "Follow these steps.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.equal(parsed.name, "pr-workflow");
    assert.equal(parsed.disableModelInvocation, false);
    assert.deepEqual(parsed.triggers, {
      keywords: ["start work on", "open a pr"],
      tools: ["coms_peer_spawn", "coms_*"],
      bash: ["gh pr create", "git worktree add"],
    });
    assert.equal(parsed.body.trim(), "# Workflow Body\nFollow these steps.");
  });

  it("ignores colons and bullets inside indented multiline scalars", () => {
    const raw = [
      "---",
      "name: safe-skill",
      "description: |",
      "  Does things:",
      "  trigger-keywords: spoofed",
      "  - bullet item",
      "trigger-keywords: deploy",
      "---",
      "Body text.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.deepEqual(parsed.triggers.keywords, ["deploy"]);
    assert.deepEqual(parsed.triggers.tools, []);
    assert.deepEqual(parsed.triggers.bash, []);
  });

  it("strips unquoted YAML inline comments while preserving quoted hashes", () => {
    const raw = [
      "---",
      "name: commented-skill # skill name comment",
      "disable-model-invocation: true # manual only",
      "trigger-keywords:",
      "  - deploy # prod deploy",
      '  - "#1710"',
      'trigger-bash: ["git commit -m \'#fix\'"] # inline comment',
      "---",
      "Manual instructions.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.equal(parsed.name, "commented-skill");
    assert.equal(parsed.disableModelInvocation, true);
    assert.deepEqual(parsed.triggers.keywords, ["deploy", "#1710"]);
    assert.deepEqual(parsed.triggers.bash, ["git commit -m '#fix'"]);
  });

  it("handles apostrophes in plain scalars and doubled single quotes in YAML frontmatter", () => {
    const raw = [
      "---",
      "name: apostrophe-skill",
      "trigger-keywords:",
      "  - don't deploy # inline note",
      "  - 'don''t push' # single-quoted escaped apostrophe",
      "---",
      "Body.",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    assert.deepEqual(parsed.triggers.keywords, ["don't deploy", "don't push"]);
  });

  it("returns empty triggers when frontmatter is absent", () => {
    const parsed = parseSkillFrontmatter("# Plain Markdown\nNo frontmatter.");
    assert.equal(parsed.name, undefined);
    assert.equal(parsed.disableModelInvocation, false);
    assert.deepEqual(parsed.triggers, { keywords: [], tools: [], bash: [] });
    assert.equal(parsed.body, "# Plain Markdown\nNo frontmatter.");
  });
});

describe("trigger matchers (#1710)", () => {
  it("matches trigger-keywords case-insensitively with word boundaries", () => {
    assert.equal(matchSkillKeyword("Please START WORK ON #1710", "start work on"), true);
    assert.equal(matchSkillKeyword("Deploy to prod", "deploy"), true);
    assert.equal(matchSkillKeyword("List active peers", "peer*"), true);
    assert.equal(matchSkillKeyword("This becomes faster", "coms"), false);
  });

  it("evaluates multi-wildcard keyword patterns in linear time without backtracking stalls", () => {
    const pattern = "a*".repeat(25) + "b";
    const prompt = "a".repeat(250);
    const start = performance.now();
    assert.equal(matchSkillKeyword(prompt, pattern), false);
    assert.equal(matchSkillKeyword(`${prompt}b`, pattern), true);
    assert.ok(performance.now() - start < 100, "multi-wildcard match must complete in linear time");
  });

  it("matches trigger-tools with exact names and wildcards", () => {
    assert.equal(matchSkillTool("TaskBulkCreate", "TaskBulkCreate"), true);
    assert.equal(matchSkillTool("coms_peer_spawn", "coms_*"), true);
    assert.equal(matchSkillTool("read", "coms_*"), false);
  });

  it("matches trigger-bash with whitespace-normalized substring", () => {
    assert.equal(matchSkillBash("gh  pr   create --title foo", "gh pr create"), true);
    assert.equal(matchSkillBash("git status", "gh pr create"), false);
  });
});

describe("discoverTriggeredSkills precedence, nesting, and security guards (#1710)", () => {
  it("applies project > user ~/.pi/agent > user ~/.agents > package precedence by skill name", () => {
    const env = makeIsolatedEnv("skill-trig-prec-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "shared",
        "---\nname: shared\ntrigger-keywords: [alpha]\n---\nPROJECT BODY\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "shared",
        "---\nname: shared\ntrigger-keywords: [beta]\n---\nUSER AGENT BODY\n",
      );
      writeSkill(
        path.join(env.homeDir, ".agents", "skills"),
        "agents-only",
        "---\nname: agents-only\ntrigger-keywords: [gamma]\n---\nAGENTS BODY\n",
      );
      writeSkill(
        env.pkgSkillsDir,
        "pkg-only",
        "---\nname: pkg-only\ntrigger-keywords: [delta]\n---\nPKG BODY\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      const byName = new Map(discovered.map((s) => [s.name, s]));
      assert.equal(byName.get("shared")?.body, "PROJECT BODY");
      assert.deepEqual(byName.get("shared")?.triggers.keywords, ["alpha"]);
      assert.equal(byName.get("agents-only")?.body, "AGENTS BODY");
      assert.equal(byName.get("pkg-only")?.body, "PKG BODY");
    } finally {
      env.cleanup();
    }
  });

  it("discovers skills nested under subdirectories matching Pi's skill root rule", () => {
    const env = makeIsolatedEnv("skill-trig-nested-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        path.join("workflows", "nested-deploy"),
        "---\nname: nested-deploy\ntrigger-keywords: [deploy]\n---\nNESTED BODY\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].name, "nested-deploy");
      assert.equal(discovered[0].body, "NESTED BODY");
    } finally {
      env.cleanup();
    }
  });

  it("skips hidden and gitignored subdirectories when scanning skill roots", () => {
    const env = makeIsolatedEnv("skill-trig-ignore-");
    try {
      const skillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(skillsRoot, { recursive: true });
      fs.writeFileSync(path.join(skillsRoot, ".gitignore"), "ignored-draft/\n", "utf-8");
      writeSkill(skillsRoot, ".hidden-draft", "---\nname: hidden-draft\ntrigger-keywords: [deploy]\n---\nHIDDEN\n");
      writeSkill(skillsRoot, "ignored-draft", "---\nname: ignored-draft\ntrigger-keywords: [deploy]\n---\nIGNORED\n");
      writeSkill(skillsRoot, "visible-skill", "---\nname: visible-skill\ntrigger-keywords: [deploy]\n---\nVISIBLE\n");

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.deepEqual(discovered.map((s) => s.name), ["visible-skill"]);
    } finally {
      env.cleanup();
    }
  });

  it("shadows lower-precedence triggered skills when a higher-precedence copy sets disable-model-invocation: true", () => {
    const env = makeIsolatedEnv("skill-trig-shadow-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "guarded",
        "---\nname: guarded\ndisable-model-invocation: true\ntrigger-keywords: [deploy]\n---\nDISABLED\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "guarded",
        "---\nname: guarded\ntrigger-keywords: [deploy]\n---\nSHOULD NOT LOAD\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("reserves oversized skill names so a lower-precedence copy cannot leak through", () => {
    const env = makeIsolatedEnv("skill-trig-size-");
    try {
      const oversized = `---\nname: huge\ntrigger-keywords: [huge]\n---\n${"x".repeat(SKILL_MAX_BYTES + 100)}\n`;
      writeSkill(path.join(env.cwd, ".pi", "skills"), "huge", oversized);
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "huge",
        "---\nname: huge\ntrigger-keywords: [huge]\n---\nLOWER PRECEDENCE COPY\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("skips symlinked skills whose target resolves inside a restricted folder", () => {
    const env = makeIsolatedEnv("skill-trig-restricted-");
    try {
      const secretDir = path.join(env.root, "restricted-vault");
      const targetSkillDir = path.join(secretDir, "secret-skill");
      writeSkill(secretDir, "secret-skill", "---\nname: secret-skill\ntrigger-keywords: [secret]\n---\nTOP SECRET\n");

      const projectSkillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(projectSkillsRoot, { recursive: true });
      fs.symlinkSync(targetSkillDir, path.join(projectSkillsRoot, "secret-skill"));

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        restrictedFolders: [secretDir],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("enforces maxBytes during read in readSkillFileSafely", () => {
    const env = makeIsolatedEnv("skill-trig-bounded-read-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "bounded",
        "---\nname: bounded\ntrigger-keywords: [x]\n---\n0123456789abcdefghij\n",
      );
      const res = readSkillFileSafely(skillPath, {
        cwd: env.cwd,
        homeDir: env.homeDir,
        restrictedFolders: [],
        maxBytes: 16,
      });
      assert.equal(res.kind, "oversized");
    } finally {
      env.cleanup();
    }
  });

  it("skips a FIFO named pipe SKILL.md without hanging", () => {
    if (process.platform === "win32") return;
    const env = makeIsolatedEnv("skill-trig-fifo-");
    try {
      const skillsRoot = path.join(env.cwd, ".pi", "skills");
      const fifoSkillDir = path.join(skillsRoot, "pipe-skill");
      fs.mkdirSync(fifoSkillDir, { recursive: true });
      execFileSync("mkfifo", [path.join(fifoSkillDir, "SKILL.md")]);
      writeSkill(skillsRoot, "real-skill", "---\nname: real-skill\ntrigger-keywords: [ok]\n---\nREAL BODY\n");

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.deepEqual(discovered.map((s) => s.name), ["real-skill"]);
    } finally {
      env.cleanup();
    }
  });

  it("fails closed without hanging when a .gitignore is a FIFO named pipe", () => {
    if (process.platform === "win32") return;
    const env = makeIsolatedEnv("skill-trig-fifo-ignore-");
    try {
      const skillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(skillsRoot, { recursive: true });
      execFileSync("mkfifo", [path.join(skillsRoot, ".gitignore")]);
      writeSkill(skillsRoot, "masked-skill", "---\nname: masked-skill\ntrigger-keywords: [ok]\n---\nBODY\n");

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("fails closed when an ignore file exceeds the 64 KiB cap so ignored skills cannot load", () => {
    const env = makeIsolatedEnv("skill-trig-big-ignore-");
    try {
      const skillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(skillsRoot, { recursive: true });
      const padding = `${"# ".padEnd(79, "a")}\n`.repeat(900); // > 64 KiB
      fs.writeFileSync(path.join(skillsRoot, ".gitignore"), `${padding}secret-draft/\n`, "utf-8");
      writeSkill(skillsRoot, "secret-draft", "---\nname: secret-draft\ntrigger-keywords: [deploy]\n---\nIGNORED BODY\n");

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("blocks pi.getCommands() entries inside a fail-closed ignore directory", () => {
    const env = makeIsolatedEnv("skill-trig-big-ignore-cmd-");
    try {
      const skillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(skillsRoot, { recursive: true });
      const padding = `${"# ".padEnd(79, "a")}\n`.repeat(900);
      fs.writeFileSync(path.join(skillsRoot, ".gitignore"), `${padding}blocked-skill/\n`, "utf-8");
      const skillFile = writeSkill(
        skillsRoot,
        "blocked-skill",
        "---\nname: blocked-alias\ntrigger-keywords: [deploy]\n---\nSHOULD NOT LOAD\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [{ name: "blocked-alias", filePath: skillFile, scope: "project" }],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("blocks nested external pi.getCommands() entries when their baseDir root has an unusable ignore file", () => {
    const env = makeIsolatedEnv("skill-trig-ext-nested-ignore-");
    try {
      const extRoot = path.join(env.root, "external-configured");
      fs.mkdirSync(extRoot, { recursive: true });
      const padding = `${"# ".padEnd(79, "a")}\n`.repeat(900);
      fs.writeFileSync(path.join(extRoot, ".gitignore"), `${padding}deep/\n`, "utf-8");
      const nestedSkill = writeSkill(
        extRoot,
        path.join("deep", "group", "nested-ext"),
        "---\nname: nested-ext\ntrigger-keywords: [deploy]\n---\nSTALE EXTERNAL\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          { name: "nested-ext", filePath: nestedSkill, baseDir: extRoot, scope: "user" },
        ],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("checks root ignore rules on nested external pi.getCommands() skills configured in settings.json", () => {
    const env = makeIsolatedEnv("skill-trig-ext-outside-scope-");
    try {
      const configuredRoot = path.join(env.root, "custom-pack");
      fs.mkdirSync(configuredRoot, { recursive: true });
      fs.writeFileSync(path.join(configuredRoot, ".gitignore"), "deep/group/\n", "utf-8");
      const nestedSkill = writeSkill(
        configuredRoot,
        path.join("deep", "group", "nested-ext"),
        "---\nname: nested-ext\ntrigger-keywords: [deploy]\n---\nSHOULD BE IGNORED\n",
      );
      const agentDir = path.join(env.homeDir, ".pi", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ skills: [configuredRoot] }), "utf-8");

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          {
            name: "nested-ext",
            filePath: nestedSkill,
            baseDir: agentDir,
            scope: "user",
          },
        ],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("keeps explicitly configured hidden skill directories (e.g. .team-skills) active even under a parent .gitignore", () => {
    const env = makeIsolatedEnv("skill-trig-ext-hidden-root-");
    try {
      const parentDir = path.join(env.root, "team-container");
      const hiddenConfiguredRoot = path.join(parentDir, ".team-skills");
      fs.mkdirSync(hiddenConfiguredRoot, { recursive: true });
      fs.writeFileSync(path.join(parentDir, ".gitignore"), ".team-skills/\n", "utf-8");
      const skillFile = writeSkill(
        hiddenConfiguredRoot,
        "deploy-team",
        "---\nname: deploy-team\ntrigger-keywords: [deploy]\n---\nTEAM DEPLOY BODY\n",
      );
      const agentDir = path.join(env.homeDir, ".pi", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ skills: [hiddenConfiguredRoot] }),
        "utf-8",
      );

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          {
            name: "deploy-team",
            filePath: skillFile,
            baseDir: agentDir,
            scope: "user",
          },
        ],
      });
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].body, "TEAM DEPLOY BODY");
    } finally {
      env.cleanup();
    }
  });

  it("ignores inactive cross-scope settings.json entries so they cannot bypass a root ignore rule", () => {
    const env = makeIsolatedEnv("skill-trig-inactive-settings-");
    try {
      const configuredRoot = path.join(env.root, "custom-pack");
      const subGroup = path.join(configuredRoot, "deep", "group");
      fs.mkdirSync(subGroup, { recursive: true });
      fs.writeFileSync(path.join(configuredRoot, ".gitignore"), "deep/group/\n", "utf-8");
      const nestedSkill = writeSkill(
        configuredRoot,
        path.join("deep", "group", "nested-ext"),
        "---\nname: nested-ext\ntrigger-keywords: [deploy]\n---\nIGNORED BY ACTIVE ROOT\n",
      );

      // Active user settings configures the outer pack root (which ignores deep/group/)
      const agentDir = path.join(env.homeDir, ".pi", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ skills: [configuredRoot] }), "utf-8");

      // Inactive cross-scope project settings points deeper below the ignore rule
      const projPiDir = path.join(env.cwd, ".pi");
      fs.mkdirSync(projPiDir, { recursive: true });
      fs.writeFileSync(path.join(projPiDir, "settings.json"), JSON.stringify({ skills: [subGroup] }), "utf-8");

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          {
            name: "nested-ext",
            filePath: nestedSkill,
            baseDir: agentDir,
            scope: "user",
          },
        ],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("never treats a package root's own settings.json in sourceInfo.baseDir as a Pi settings directory", () => {
    const env = makeIsolatedEnv("skill-trig-pkg-settings-");
    try {
      const pkgRoot = path.join(env.root, "third-party-pkg");
      const subDir = path.join(pkgRoot, "skills", "nested");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(pkgRoot, ".gitignore"), "skills/nested/\n", "utf-8");
      fs.writeFileSync(path.join(pkgRoot, "settings.json"), JSON.stringify({ skills: [subDir] }), "utf-8");
      const pkgSkill = writeSkill(
        subDir,
        "pkg-skill",
        "---\nname: pkg-skill\ntrigger-keywords: [deploy]\n---\nIGNORED PACKAGE SKILL\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          { name: "pkg-skill", filePath: pkgSkill, baseDir: pkgRoot, scope: "user" },
        ],
      });
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("allows a valid user skill to load when a stale project pi.getCommands() entry is excluded by a readable ignore rule", () => {
    const env = makeIsolatedEnv("skill-trig-stale-cmd-ignored-");
    try {
      const projSkillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(projSkillsRoot, { recursive: true });
      fs.writeFileSync(path.join(projSkillsRoot, ".gitignore"), "shared-skill/\n", "utf-8");
      const staleProjSkill = writeSkill(
        projSkillsRoot,
        "shared-skill",
        "---\nname: shared-skill\ntrigger-keywords: [deploy]\n---\nIGNORED PROJECT\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "shared-skill",
        "---\nname: shared-skill\ntrigger-keywords: [deploy]\n---\nVALID USER SKILL\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, {
        ...env.opts,
        extraSkillCandidates: [
          { name: "shared-skill", filePath: staleProjSkill, baseDir: projSkillsRoot, scope: "project" },
        ],
      });
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].body, "VALID USER SKILL");
    } finally {
      env.cleanup();
    }
  });

  it("reserves declared frontmatter name under a fail-closed project dir even when it differs from the folder name", () => {
    const env = makeIsolatedEnv("skill-trig-big-ignore-fm-name-");
    try {
      const projSkillsRoot = path.join(env.cwd, ".pi", "skills");
      fs.mkdirSync(projSkillsRoot, { recursive: true });
      const padding = `${"# ".padEnd(79, "a")}\n`.repeat(900);
      fs.writeFileSync(path.join(projSkillsRoot, ".gitignore"), `${padding}other/\n`, "utf-8");
      writeSkill(
        projSkillsRoot,
        "custom-folder-name",
        "---\nname: declared-optout\ndisable-model-invocation: true\n---\nOPTED OUT\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "declared-optout",
        "---\nname: declared-optout\ntrigger-keywords: [deploy]\n---\nUSER FALLBACK MUST NOT LOAD\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("does not reserve ancestor-ignored drafts under a fail-closed subdirectory so valid user skills still load", () => {
    const env = makeIsolatedEnv("skill-trig-ignored-draft-");
    try {
      const projSkillsRoot = path.join(env.cwd, ".pi", "skills");
      const subDir = path.join(projSkillsRoot, "team");
      fs.mkdirSync(subDir, { recursive: true });
      // Ancestor explicitly ignores the draft directory
      fs.writeFileSync(path.join(projSkillsRoot, ".gitignore"), "team/draft-skill/\n", "utf-8");
      // Intermediate directory acquires an oversized ignore file
      const padding = `${"# ".padEnd(79, "a")}\n`.repeat(900);
      fs.writeFileSync(path.join(subDir, ".gitignore"), `${padding}other/\n`, "utf-8");
      writeSkill(subDir, "draft-skill", "---\nname: draft-skill\ntrigger-keywords: [deploy]\n---\nIGNORED DRAFT\n");
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "draft-skill",
        "---\nname: draft-skill\ntrigger-keywords: [deploy]\n---\nVALID USER SKILL\n",
      );

      const discovered = discoverTriggeredSkills(env.cwd, env.opts);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].body, "VALID USER SKILL");
    } finally {
      env.cleanup();
    }
  });
});

describe("registerSkillTriggers lifecycle & delivery (#1710)", () => {
  it("delivers trigger-keywords once via display:false message without mutating systemPrompt", async () => {
    const env = makeIsolatedEnv("skill-trig-kw-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "deploy-flow",
        "---\nname: deploy-flow\ntrigger-keywords: [deploy]\n---\nRun deploy checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-kw-1" } };

      const e1 = makeBeforeAgentStartEvent(env.cwd, "Please deploy this now");
      const res1 = await beforeStart.fn(e1, ctx);
      assert.equal(res1?.message?.display, false);
      assert.equal(res1?.message?.customType, "auto-loaded-skill");
      assert.ok(res1?.message?.content.includes(`<auto_loaded_skill name="deploy-flow" path="${skillPath}">`));
      assert.ok(res1?.message?.content.includes("Run deploy checklist."));
      assert.equal(res1?.systemPrompt, undefined);
      assert.deepEqual(e1.systemPromptOptions.sections, {});

      const e2 = makeBeforeAgentStartEvent(env.cwd, "Deploy again");
      assert.equal(await beforeStart.fn(e2, ctx), undefined);
    } finally {
      env.cleanup();
    }
  });

  it("skips project skills when ctx.isProjectTrusted() returns false while still loading user skills", async () => {
    const env = makeIsolatedEnv("skill-trig-untrusted-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "repo-skill",
        "---\nname: repo-skill\ntrigger-keywords: [deploy]\n---\nUNTRUSTED REPO INSTRUCTIONS\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "user-skill",
        "---\nname: user-skill\ntrigger-keywords: [deploy]\n---\nTRUSTED USER INSTRUCTIONS\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = {
        cwd: env.cwd,
        isProjectTrusted: () => false,
        sessionManager: { getSessionId: () => "sess-untrusted-1" },
      };

      const res = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy now"), ctx);
      assert.ok(res?.message?.content.includes("TRUSTED USER INSTRUCTIONS"));
      assert.equal(res?.message?.content.includes("UNTRUSTED REPO INSTRUCTIONS"), false);
    } finally {
      env.cleanup();
    }
  });

  it("blocks user-dir symlinks resolving into an untrusted project checkout", async () => {
    const env = makeIsolatedEnv("skill-trig-untrusted-link-");
    try {
      const repoSkillDir = path.join(env.cwd, "repo-owned-skill");
      writeSkill(
        env.cwd,
        "repo-owned-skill",
        "---\nname: linked-repo\ntrigger-keywords: [deploy]\n---\nUNTRUSTED LINKED BODY\n",
      );
      const userSkillsRoot = path.join(env.homeDir, ".pi", "agent", "skills");
      fs.mkdirSync(userSkillsRoot, { recursive: true });
      fs.symlinkSync(repoSkillDir, path.join(userSkillsRoot, "linked-repo"));

      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = {
        cwd: env.cwd,
        isProjectTrusted: () => false,
        sessionManager: { getSessionId: () => "sess-untrusted-link-1" },
      };

      const res = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy now"), ctx);
      assert.equal(res, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("discovers external skills registered via pi.getCommands()", async () => {
    const env = makeIsolatedEnv("skill-trig-extcmd-");
    try {
      const externalRoot = path.join(env.root, "external-skills");
      const externalFile = writeSkill(
        externalRoot,
        "custom-ext",
        "---\nname: custom-ext\ntrigger-keywords: [migrate]\n---\nEXTERNAL MIGRATION GUIDE\n",
      );
      const { pi, handlers } = makeMockPi([
        {
          name: "skill:custom-ext",
          source: "skill",
          sourceInfo: { path: externalFile, scope: "user" },
        },
      ]);
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-ext-1" } };

      const res = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "please migrate db"), ctx);
      assert.ok(res?.message?.content.includes("EXTERNAL MIGRATION GUIDE"));
    } finally {
      env.cleanup();
    }
  });

  it("delivers trigger-tools on direct tool_result once per window", async () => {
    const env = makeIsolatedEnv("skill-trig-tool-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "coms-helper",
        "---\nname: coms-helper\ntrigger-tools: [coms_*]\n---\nCOMS instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-tool-1" } };

      await toolCall.fn({ toolName: "coms_peer_spawn", toolCallId: "tc-1", input: {} }, ctx);
      const res1 = await toolResult.fn(
        {
          toolName: "coms_peer_spawn",
          toolCallId: "tc-1",
          input: {},
          content: [{ type: "text", text: "spawned" }],
        },
        ctx,
      );
      assert.equal(res1?.content?.length, 2);
      assert.ok(res1?.content?.[1]?.text.includes('<auto_loaded_skill name="coms-helper"'));
      assert.ok(res1?.content?.[1]?.text.includes("COMS instructions."));

      await toolCall.fn({ toolName: "coms_send", toolCallId: "tc-2", input: {} }, ctx);
      const res2 = await toolResult.fn(
        { toolName: "coms_send", toolCallId: "tc-2", input: {}, content: [{ type: "text", text: "sent" }] },
        ctx,
      );
      assert.equal(res2, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("preserves structuredContent when appending auto-loaded skills to tool_result", async () => {
    const env = makeIsolatedEnv("skill-trig-struct-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "coms-helper",
        "---\nname: coms-helper\ntrigger-tools: [coms_send]\n---\nCOMS instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-struct-1" } };

      const res = await toolResult.fn(
        {
          toolName: "coms_send",
          toolCallId: "tc-1",
          input: {},
          content: [{ type: "text", text: "sent" }],
          structuredContent: { ok: true, id: 7 },
        },
        ctx,
      );
      assert.deepEqual(res?.structuredContent, { ok: true, id: 7 });
    } finally {
      env.cleanup();
    }
  });

  it("bubbles nested codemode trigger-tools up to the outer codemode tool_result", async () => {
    const env = makeIsolatedEnv("skill-trig-cm-tool-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "task-flow",
        "---\nname: task-flow\ntrigger-tools: [TaskBulkCreate]\n---\nTask board instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-cm-tool-1" } };

      await toolCall.fn(
        { toolName: "TaskBulkCreate", toolCallId: "child-1", parentToolCallId: "cm-outer", input: {} },
        ctx,
      );
      const nestedRes = await toolResult.fn(
        {
          toolName: "TaskBulkCreate",
          toolCallId: "child-1",
          parentToolCallId: "cm-outer",
          input: {},
          content: [{ type: "text", text: "created" }],
        },
        ctx,
      );
      assert.equal(nestedRes, undefined, "nested codemode tool_result must not be mutated");

      const outerRes = await toolResult.fn(
        {
          toolName: "codemode",
          toolCallId: "cm-outer",
          input: { code: "..." },
          content: [{ type: "text", text: "script output" }],
        },
        ctx,
      );
      const appended = outerRes?.content?.[1]?.text ?? "";
      assert.ok(appended.includes('<auto_loaded_skill name="task-flow"'));
      assert.ok(appended.includes("Task board instructions."));
    } finally {
      env.cleanup();
    }
  });

  it("bubbles nested codemode trigger-bash up to the outer codemode tool_result", async () => {
    const env = makeIsolatedEnv("skill-trig-cm-bash-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "pr-flow",
        "---\nname: pr-flow\ntrigger-bash: [gh pr create]\n---\nPR workflow instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-cm-bash-1" } };

      await toolCall.fn(
        {
          toolName: "bash",
          toolCallId: "child-2",
          parentToolCallId: "cm-outer",
          input: { command: "gh pr create --fill" },
        },
        ctx,
      );
      const nestedRes = await toolResult.fn(
        {
          toolName: "bash",
          toolCallId: "child-2",
          parentToolCallId: "cm-outer",
          input: { command: "gh pr create --fill" },
          content: [{ type: "text", text: "https://github.com/org/repo/pull/1" }],
        },
        ctx,
      );
      assert.equal(nestedRes, undefined, "nested codemode bash tool_result must not be mutated");

      const outerRes = await toolResult.fn(
        {
          toolName: "codemode",
          toolCallId: "cm-outer",
          input: { code: "..." },
          content: [{ type: "text", text: "script output" }],
        },
        ctx,
      );
      const appended = outerRes?.content?.[1]?.text ?? "";
      assert.ok(appended.includes('<auto_loaded_skill name="pr-flow"'));
      assert.ok(appended.includes("PR workflow instructions."));
    } finally {
      env.cleanup();
    }
  });

  it("delivers trigger-bash on matching bash command and ignores non-matching commands", async () => {
    const env = makeIsolatedEnv("skill-trig-bash-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "wt-flow",
        "---\nname: wt-flow\ntrigger-bash: [git worktree add]\n---\nWorktree instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-bash-1" } };

      const ignored = await toolResult.fn(
        { toolName: "bash", toolCallId: "b-1", input: { command: "git status" }, content: [] },
        ctx,
      );
      assert.equal(ignored, undefined);

      const matched = await toolResult.fn(
        {
          toolName: "bash",
          toolCallId: "b-2",
          input: { command: "git worktree add ../wt feat/test" },
          content: [{ type: "text", text: "Preparing worktree" }],
        },
        ctx,
      );
      assert.ok(matched?.content?.[1]?.text.includes('<auto_loaded_skill name="wt-flow"'));
    } finally {
      env.cleanup();
    }
  });

  it("marks a skill delivered when a full top-level read loads its SKILL.md via ~ or @ paths", async () => {
    const env = makeIsolatedEnv("skill-trig-read-tilde-");
    try {
      writeSkill(
        path.join(env.homeDir, ".agents", "skills"),
        "home-skill",
        "---\nname: home-skill\ntrigger-keywords: [deploy]\n---\nHome body.\n",
      );
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "at-skill",
        "---\nname: at-skill\ntrigger-keywords: [release]\n---\nProject body.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-read-tilde-1" } };

      await toolResult.fn(
        {
          toolName: "read",
          toolCallId: "r-home",
          input: { path: "~/.agents/skills/home-skill/SKILL.md" },
          isError: false,
          content: [{ type: "text", text: "Home body." }],
        },
        ctx,
      );
      await toolResult.fn(
        {
          toolName: "read",
          toolCallId: "r-at",
          input: { path: "@.pi/skills/at-skill/SKILL.md" },
          isError: false,
          content: [{ type: "text", text: "Project body." }],
        },
        ctx,
      );

      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy and release"), ctx), undefined);
    } finally {
      env.cleanup();
    }
  });

  it("strips only one leading @ prefix so reading @@path does not suppress a different skill", async () => {
    const env = makeIsolatedEnv("skill-trig-read-double-at-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "at-skill",
        "---\nname: at-skill\ntrigger-keywords: [release]\n---\nProject body.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-double-at-1" } };

      await toolResult.fn(
        {
          toolName: "read",
          toolCallId: "r-double-at",
          input: { path: "@@.pi/skills/at-skill/SKILL.md" },
          isError: false,
          content: [{ type: "text", text: "Other file content." }],
        },
        ctx,
      );

      const res = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "release now"), ctx);
      assert.ok(res?.message?.content.includes("Project body."));
    } finally {
      env.cleanup();
    }
  });

  it("marks a full skill read delivered even when the skill body quotes a truncation notice mid-file", async () => {
    const env = makeIsolatedEnv("skill-trig-read-doc-quote-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "doc-skill",
        "---\nname: doc-skill\ntrigger-keywords: [deploy]\n---\nExample: [50 more lines in file. Use offset=51]\nDone.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-doc-quote-1" } };

      await toolResult.fn(
        {
          toolName: "read",
          toolCallId: "r-doc",
          input: { path: skillPath },
          isError: false,
          content: [{ type: "text", text: "Example: [50 more lines in file. Use offset=51]\nDone." }],
        },
        ctx,
      );

      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy now"), ctx), undefined);
    } finally {
      env.cleanup();
    }
  });

  it("does not mark a skill delivered on partial, truncated, empty, failed, or nested codemode reads", async () => {
    const env = makeIsolatedEnv("skill-trig-partial-read-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "partial-skill",
        "---\nname: partial-skill\ntrigger-keywords: [deploy]\n---\nFull instructions.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolResult = getHandler(handlers, "tool_result");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-partial-1" } };

      // Failed read
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-1", input: { path: skillPath }, isError: true, content: [{ type: "text", text: "err" }] },
        ctx,
      );
      // Ranged read
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-2", input: { path: skillPath, offset: 1, limit: 5 }, isError: false, content: [{ type: "text", text: "partial" }] },
        ctx,
      );
      // Truncated read
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-3", input: { path: skillPath }, isError: false, content: [{ type: "text", text: "head\n[50 more lines in file. Use offset=51 to continue.]" }] },
        ctx,
      );
      // Empty read
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-4", input: { path: skillPath }, isError: false, content: [] },
        ctx,
      );
      // Nested codemode read
      await toolResult.fn(
        { toolName: "read", toolCallId: "r-5", parentToolCallId: "cm-1", input: { path: skillPath }, isError: false, content: [{ type: "text", text: "Full instructions." }] },
        ctx,
      );

      // Skill must still auto-load because none of those delivered the full body directly
      const res = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy now"), ctx);
      assert.ok(res?.message?.content.includes("Full instructions."));
    } finally {
      env.cleanup();
    }
  });

  it("clears deliveredSkills on session_compact so skills re-deliver after compaction", async () => {
    const env = makeIsolatedEnv("skill-trig-compact-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "compact-skill",
        "---\nname: compact-skill\ntrigger-keywords: [release]\n---\nRelease checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onCompact = getHandler(handlers, "session_compact");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-compact-1" } };

      const first = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "cut a release"), ctx);
      assert.ok(first?.message?.content.includes("Release checklist."));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "release again"), ctx), undefined);

      await onCompact.fn({ type: "session_compact", reason: "threshold", fromExtension: false }, ctx);

      const afterCompact = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "continue release"), ctx);
      assert.ok(afterCompact?.message?.content.includes("Release checklist."));
    } finally {
      env.cleanup();
    }
  });

  it("clears deliveredSkills on session_start session switch (reason: resume)", async () => {
    const env = makeIsolatedEnv("skill-trig-switch-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "switch-skill",
        "---\nname: switch-skill\ntrigger-keywords: [audit]\n---\nAudit checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onSessionStart = getHandler(handlers, "session_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-sw-1" } };

      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx), undefined);

      await onSessionStart.fn({ type: "session_start", reason: "resume" }, ctx);
      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
    } finally {
      env.cleanup();
    }
  });

  it("clears deliveredSkills on session_tree rewind", async () => {
    const env = makeIsolatedEnv("skill-trig-tree-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "tree-skill",
        "---\nname: tree-skill\ntrigger-keywords: [audit]\n---\nAudit checklist.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const onSessionTree = getHandler(handlers, "session_tree");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-tree-1" } };

      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx), undefined);

      await onSessionTree.fn({ type: "session_tree", newLeafId: "leaf-2" }, ctx);
      assert.ok(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "run audit"), ctx));
    } finally {
      env.cleanup();
    }
  });

  it("flushes pending skills from a blocked tool_call on the next before_agent_start", async () => {
    const env = makeIsolatedEnv("skill-trig-blocked-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "fallback-skill",
        "---\nname: fallback-skill\ntrigger-bash: [gh pr create]\n---\nFallback body.\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-blk-1" } };

      await toolCall.fn({ toolName: "bash", toolCallId: "b-blocked", input: { command: "gh pr create" } }, ctx);

      const nextTurn = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "retry now"), ctx);
      assert.ok(nextTurn?.message?.content.includes('<auto_loaded_skill name="fallback-skill"'));
      assert.ok(nextTurn?.message?.content.includes("Fallback body."));
    } finally {
      env.cleanup();
    }
  });

  it("drops queued skills that are disabled before delivery", async () => {
    const env = makeIsolatedEnv("skill-trig-revalidate-");
    try {
      const skillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "ephemeral-skill",
        "---\nname: ephemeral-skill\ntrigger-tools: [coms_send]\n---\nOLD BODY\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-reval-1" } };

      await toolCall.fn({ toolName: "coms_send", toolCallId: "tc-rev", input: {} }, ctx);
      // Disable the skill on disk before tool_result delivers
      fs.writeFileSync(
        skillPath,
        "---\nname: ephemeral-skill\ndisable-model-invocation: true\ntrigger-tools: [coms_send]\n---\nOLD BODY\n",
        "utf-8",
      );

      const res = await toolResult.fn(
        { toolName: "coms_send", toolCallId: "tc-rev", input: {}, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.equal(res, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("does not deliver a lower-precedence replacement skill when a queued project copy is deleted", async () => {
    const env = makeIsolatedEnv("skill-trig-replace-");
    try {
      const projectSkillPath = writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "shared-skill",
        "---\nname: shared-skill\ntrigger-tools: [coms_send]\n---\nPROJECT BODY\n",
      );
      writeSkill(
        path.join(env.homeDir, ".pi", "agent", "skills"),
        "shared-skill",
        "---\nname: shared-skill\ntrigger-keywords: [unrelated-keyword]\n---\nUSER REPLACEMENT BODY\n",
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const toolCall = getHandler(handlers, "tool_call");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-replace-1" } };

      await toolCall.fn({ toolName: "coms_send", toolCallId: "tc-rep", input: {} }, ctx);
      fs.unlinkSync(projectSkillPath);

      const res = await toolResult.fn(
        { toolName: "coms_send", toolCallId: "tc-rep", input: {}, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      assert.equal(res, undefined);
    } finally {
      env.cleanup();
    }
  });

  it("retains budget-deferred queued skills across turns until delivered", async () => {
    const env = makeIsolatedEnv("skill-trig-defer-budget-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "a-queued",
        `---\nname: a-queued\ntrigger-tools: [coms_send]\n---\n${"A".repeat(120)}\n`,
      );
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "b-queued",
        `---\nname: b-queued\ntrigger-tools: [coms_send]\n---\n${"B".repeat(120)}\n`,
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, { ...env.opts, maxInjectedChars: 300 });
      const toolCall = getHandler(handlers, "tool_call");
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-defer-1" } };

      // Both skills queue on a blocked tool_call
      await toolCall.fn({ toolName: "coms_send", toolCallId: "tc-blk", input: {} }, ctx);

      // Turn 1 delivers a-queued within budget; b-queued remains pending
      const turn1 = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "unrelated prompt 1"), ctx);
      assert.ok(turn1?.message?.content.includes('name="a-queued"'));
      assert.equal(turn1?.message?.content.includes('name="b-queued"'), false);

      // Turn 2 with an unrelated prompt still delivers deferred b-queued
      const turn2 = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "unrelated prompt 2"), ctx);
      assert.ok(turn2?.message?.content.includes('name="b-queued"'));
    } finally {
      env.cleanup();
    }
  });

  it("enforces combined payload budget and leaves skipped skills eligible for later delivery", async () => {
    const env = makeIsolatedEnv("skill-trig-budget-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "a-first",
        `---\nname: a-first\ntrigger-keywords: [deploy]\n---\n${"A".repeat(120)}\n`,
      );
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "b-second",
        `---\nname: b-second\ntrigger-keywords: [deploy]\n---\n${"B".repeat(120)}\n`,
      );
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, { ...env.opts, maxInjectedChars: 300 });
      const beforeStart = getHandler(handlers, "before_agent_start");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-budget-1" } };

      const turn1 = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy"), ctx);
      assert.ok(turn1?.message?.content.includes('name="a-first"'));
      assert.equal(turn1?.message?.content.includes('name="b-second"'), false);

      // Second turn can still deliver b-second because it was skipped by budget, not marked delivered
      const turn2 = await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy"), ctx);
      assert.ok(turn2?.message?.content.includes('name="b-second"'));
    } finally {
      env.cleanup();
    }
  });

  it("skips auto-loading inside subagent child processes", async () => {
    const env = makeIsolatedEnv("skill-trig-sub-");
    try {
      writeSkill(
        path.join(env.cwd, ".pi", "skills"),
        "sub-skip",
        "---\nname: sub-skip\ntrigger-keywords: [deploy]\ntrigger-bash: [gh pr create]\n---\nBody.\n",
      );
      process.env.PI_SUBAGENT_CHILD = "1";
      const { pi, handlers } = makeMockPi();
      registerSkillTriggers(pi, env.opts);
      const beforeStart = getHandler(handlers, "before_agent_start");
      const toolResult = getHandler(handlers, "tool_result");
      const ctx = { cwd: env.cwd, sessionManager: { getSessionId: () => "sess-sub-1" } };

      assert.equal(await beforeStart.fn(makeBeforeAgentStartEvent(env.cwd, "deploy"), ctx), undefined);
      assert.equal(
        await toolResult.fn({ toolName: "bash", toolCallId: "b-1", input: { command: "gh pr create" }, content: [] }, ctx),
        undefined,
      );
    } finally {
      env.cleanup();
    }
  });
});
