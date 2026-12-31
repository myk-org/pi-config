/**
 * An adopted skill is brought up to the current `skill-builder` version before it is changed (#2386).
 *
 * `builder-version` in the frontmatter of the builder is compared with the `skill-builder` tag of the skill. The first
 * change of an outdated skill is refused, and the builder's instructions are sent along. After that the skill is open
 * for this session. `skill_adopt(action="improved")` checks the result and writes the tag; nothing else can.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { resolvePackageRoot } from "../shared/package-root.js";
import { BUILDER_VERSION_KEY, readFrontmatterNumber, SKILL_BUILDER_TAG, withFrontmatterNumber } from "../shared/skill-frontmatter.js";
import { sendSystemNote } from "../shared/system-note.js";
import { asBashCall } from "./background-command.js";
import {
  bashWritesToPath,
  maskQuotedRegions,
  stripHeredocBodiesPreservingOpeners,
  tokenize,
  unquotedSegments,
  withCommandVarValues,
} from "./bash-policy.js";
import { type CodeLanguage, codeWritesTarget } from "./interpreter-writes.js";
import { realpathNearestExisting } from "./utils.js";

const log = createLogger("skill-builder-gate");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export const GUIDE_MESSAGE_TYPE = "skill-builder-guide";
export const FINISH_MESSAGE_TYPE = "skill-builder-finish";
const CHECK_TIMEOUT_MS = 30_000;
const EDIT_TOOLS = new Set(["write", "edit", "multi_edit"]);

/** A skill that can be changed: not one of a package. `baseDir` and `realBase` are its folder, as loaded and resolved. */
export interface ChangeableSkill {
  name: string;
  baseDir: string;
  realBase: string;
  adopted: boolean;
}

export interface SkillCheckResult {
  ok: boolean;
  output: string;
}

export interface SkillBuilderGateDeps {
  /** The builder is one of the loaded skills. */
  isBuilderLoaded: (builderFile: string) => boolean;
  listSkills: (cwd: string) => ChangeableSkill[];
  findSkill: (cwd: string, name: string) => ChangeableSkill | null;
  /** The skill that a write to `abs` creates, or null. */
  newSkill: (cwd: string, abs: string) => ChangeableSkill | null;
  /** False in a subagent: it has no `skill_adopt` and cannot finish an improvement. */
  canImprove: boolean;
  builderDir?: string;
  runCheck?: (script: string, skillDir: string) => Promise<SkillCheckResult>;
}

export interface SkillBuilderGate {
  markImproved: (cwd: string, name: string) => Promise<{ ok: boolean; message: string }>;
}

function runSkillStat(script: string, skillDir: string): Promise<SkillCheckResult> {
  return new Promise((resolve) => {
    execFile("python3", [script, "--check", skillDir], { timeout: CHECK_TIMEOUT_MS }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();
      resolve({ ok: !err, output: output || (err ? errMsg(err) : "") });
    });
  });
}

// ── writes of a shell command ───────────────────────────────────────────────

const PATH_WORD = /[^\s"'`;|&<>()=,{}]+/g;
const CD_TARGET = /(?:^|[\s;&|(])(?:cd|pushd)\s+["']?([^\s"';|&)]+)/g;
const COMMAND_PREFIX = /^(?:\w+=.*|sudo|env|command|time|then|do|else|if|!|\{|\()$/;
const RUNS_PYTHON = /(?<![\w.-])(?:python[\d.]*|uv)(?=\s|$)|\.py(?!\w)/;
const RUNS_JS = /(?<![\w.-])(?:node|tsx|bun|deno)(?=\s|$)|\.[cm]?[jt]s(?!\w)/;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function expandHome(word: string): string {
  return word === "~" || word.startsWith("~/") ? os.homedir() + word.slice(1) : word;
}

/**
 * True when `command` writes a path for which `isTarget` is true: a redirect, `tee`, `sed -i`, `cp` and the like, or
 * Python and Node code. Reading, removing and Git commands are no writes here. A script that builds the path itself, or
 * that is already on disk, is not recognized.
 */
export function shellWritesInto(command: string, cwd: string, isTarget: (abs: string) => boolean): boolean {
  const script = withCommandVarValues(command).replace(/\$HOME\b|\$\{HOME\}/g, os.homedir());
  const dirs = [cwd];
  for (const [, target] of script.matchAll(CD_TARGET)) dirs.push(path.resolve(dirs.at(-1)!, expandHome(target!)));
  const hits = (word: string): boolean => {
    const expanded = expandHome(word);
    return (path.isAbsolute(expanded) ? [expanded] : dirs.map((dir) => path.resolve(dir, expanded))).some(isTarget);
  };

  const inside = dirs.some(isTarget);
  const words = [...new Set(script.match(PATH_WORD) ?? [])].filter((word) => (inside || word.includes("/")) && hits(word));
  if (words.length === 0) return false;
  const source = `(?<![\\w./~-])(?:${words.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})(?![\\w-])`;
  const target = new RegExp(source);

  const writes = (text: string, depth: number): boolean => {
    if (depth > 3 || !target.test(text)) return false;
    if (bashWritesToPath(text, maskQuotedRegions(text), source)) return true;
    const { stripped, heredocs } = stripHeredocBodiesPreservingOpeners(text);
    for (const { text: segment } of unquotedSegments(stripped)) {
      const args = tokenize(segment);
      while (args.length > 0 && COMMAND_PREFIX.test(args[0]!)) args.shift();
      const program = path.basename(args.shift() ?? "");
      const options = args.filter((arg) => arg.startsWith("-"));
      const files = args.filter((arg) => !arg.startsWith("-"));
      if (program === "truncate" && files.some(hits)) return true;
      if (program === "dd" && files.some((arg) => arg.startsWith("of=") && hits(arg.slice(3)))) return true;
      if (["sed", "perl"].includes(program) && options.some((arg) => /^(?:-\w*i|--in-place)/.test(arg)) && files.some(hits)) return true;
      if (["cp", "mv", "install", "rsync", "ln"].includes(program)) {
        const into = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
        const destination = into >= 0 ? args[into + 1] : files.at(-1);
        if (destination !== undefined && hits(destination)) return true;
      }
    }

    const languages: CodeLanguage[] = [];
    if (RUNS_PYTHON.test(stripped)) languages.push("python");
    if (RUNS_JS.test(stripped)) languages.push("js");
    const code = [...heredocs.map(({ body }) => body), ...[...stripped.matchAll(/'([^']*\([^']*)'|"([^"]*\([^"]*)"/g)].map((m) => m[1] ?? m[2]!)];
    const check = { target, argvHasTarget: target.test(stripped), shellWrites: (inner: string) => writes(inner, depth + 1) };
    return code.some((text) => languages.some((language) => codeWritesTarget(text, language, check)));
  };
  return writes(script, 0);
}

// ── gate ────────────────────────────────────────────────────────────────────

function isAtOrUnder(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (err) {
    log.debug("skill_read_failed", { file, reason: errMsg(err) });
    return null;
  }
}

function pathOf(input: any): string | null {
  const target = input?.path ?? input?.file_path ?? input?.filePath;
  return typeof target === "string" && target ? target : null;
}

export function registerSkillBuilderGate(pi: ExtensionAPI, deps: SkillBuilderGateDeps): SkillBuilderGate {
  const builderDir = deps.builderDir ?? path.join(resolvePackageRoot(import.meta.url), "skills", "skill-builder");
  const builderFile = path.join(builderDir, "SKILL.md");
  const guideFile = path.join(builderDir, "references", "improve.md");
  const runCheck = deps.runCheck ?? runSkillStat;

  /** Skills by their real folder. Refused once, then open for the session. */
  const opened = new Set<string>();
  /** Refused, but the instructions are not in the context yet. */
  const waiting = new Set<string>();
  /** Changed in this session, and not finished as far as we know. */
  const changed = new Map<string, ChangeableSkill>();
  const reminded = new Set<string>();
  /** The tag of each skill that a running call may change. */
  const running = new Map<string, Array<{ skill: ChangeableSkill; tag: number | null }>>();
  let guide: "missing" | "sent" | "ready" = "missing";

  const skillFile = (skill: ChangeableSkill): string => path.join(skill.realBase, "SKILL.md");
  const tagOf = (skill: ChangeableSkill): number | null => readFrontmatterNumber(readText(skillFile(skill)) ?? "", SKILL_BUILDER_TAG);
  const builderVersion = (): number | null =>
    deps.isBuilderLoaded(builderFile) ? readFrontmatterNumber(readText(builderFile) ?? "", BUILDER_VERSION_KEY) : null;
  const writeTag = (skill: ChangeableSkill, tag: number | null): void => {
    const content = readText(skillFile(skill));
    if (content === null || readFrontmatterNumber(content, SKILL_BUILDER_TAG) === tag) return;
    fs.writeFileSync(skillFile(skill), withFrontmatterNumber(content, SKILL_BUILDER_TAG, tag), "utf-8");
  };

  const refuse = (skills: ChangeableSkill[], version: number): string => {
    const names = skills.map((skill) => `\`${skill.name}\``).join(", ");
    log.info("skill_outdated_refused", { skills: skills.map((skill) => skill.name), version, guide });
    const why = `⛔ Not up to date with skill-builder version ${version}: ${names}.`;
    if (!deps.canImprove) return `${why} A subagent cannot bring a skill up to date. Leave it as it is and carry on with your other work. In your report, say that the main session has to bring ${names} up to date first, and which change you wanted to make.`;
    for (const skill of skills) waiting.add(skill.realBase);
    if (guide === "missing") {
      const texts = [builderFile, guideFile].map(readText);
      guide = "sent";
      void sendSystemNote(
        pi,
        `Bring this skill up to date before you change it: ${names}. Follow "Improve an existing skill" below. Its folder is ${builderDir}.\n\n${texts.join("\n\n")}`,
        { customType: GUIDE_MESSAGE_TYPE, deliverAs: "steer", display: false },
      ).catch((err) => {
        guide = "ready"; // The refusal names the files.
        log.warn("skill_builder_guide_failed", { reason: errMsg(err) });
      });
    }
    const where = guide === "ready" ? "as the skill-builder instructions in this conversation say" : `with the instructions in the next message (only if none arrives, read ${builderFile} and ${guideFile})`;
    return `${why} First improve it ${where}, then call skill_adopt(action="improved", name="<name>"), then make your change. Writes to it are open from your next step on.`;
  };

  const openWaiting = (): void => {
    for (const base of waiting) opened.add(base);
    waiting.clear();
  };
  const reset = (): void => {
    for (const state of [opened, waiting, changed, reminded, running]) state.clear();
    guide = "missing";
  };

  pi.on("session_start", reset);
  pi.on("session_compact", () => {
    guide = "missing"; // The summary replaced the text.
  });
  pi.on("message_start", (event: any) => {
    if (event?.message?.customType !== GUIDE_MESSAGE_TYPE) return;
    guide = "ready";
    openWaiting();
  });
  pi.on("turn_start", () => {
    if (guide === "ready") openWaiting();
  });

  pi.on("tool_call", (rawEvent: any, ctx: any) => {
    const event = asBashCall(rawEvent) as any;
    const isEdit = EDIT_TOOLS.has(event?.toolName);
    if (!isEdit && event?.toolName !== "bash") return undefined;
    const version = builderVersion();
    if (version === null) return undefined;

    let skills: ChangeableSkill[];
    if (isEdit) {
      const target = pathOf(event.input);
      if (!target) return undefined;
      const abs = path.resolve(ctx.cwd, expandHome(target));
      const created = event.toolName === "write" ? deps.newSkill(ctx.cwd, abs) : null;
      if (created) {
        opened.add(created.realBase);
        running.set(event.toolCallId, [{ skill: created, tag: null }]);
        return undefined;
      }
      const real = realpathNearestExisting(abs) ?? abs;
      skills = deps.listSkills(ctx.cwd).filter((skill) => isAtOrUnder(skill.baseDir, abs) || isAtOrUnder(skill.realBase, real));
    } else {
      const command = typeof event.input?.command === "string" ? event.input.command : "";
      const isIn = (skill: ChangeableSkill, abs: string): boolean =>
        isAtOrUnder(skill.baseDir, abs) || isAtOrUnder(skill.realBase, abs) || isAtOrUnder(skill.realBase, realpathNearestExisting(abs) ?? abs);
      skills = deps
        .listSkills(ctx.cwd)
        .filter((skill) => [skill.baseDir, skill.realBase].some((dir) => command.includes(path.basename(dir))) || isIn(skill, ctx.cwd))
        .filter((skill) => shellWritesInto(command, ctx.cwd, (abs) => isIn(skill, abs)));
    }
    // A loaded skill without its file was deleted. Written again, it is a new skill: open, and without a tag.
    const deleted = new Set(skills.filter((skill) => !fs.existsSync(skillFile(skill))));
    for (const skill of deleted) opened.add(skill.realBase);
    skills = skills.filter((skill) => skill.adopted || deleted.has(skill));
    if (skills.length === 0) return undefined;

    const tagged = skills.map((skill) => ({ skill, tag: tagOf(skill) }));
    const outdated = tagged.filter(({ skill, tag }) => (tag ?? 0) < version && !opened.has(skill.realBase));
    if (outdated.length > 0) return { block: true, reason: refuse(outdated.map(({ skill }) => skill), version) };
    running.set(event.toolCallId, tagged);
    return undefined;
  });

  pi.on("tool_result", (event: any, ctx: any) => {
    if (event?.toolName === "read" && event.isError !== true && event.input?.offset === undefined && event.input?.limit === undefined) {
      const target = pathOf(event.input);
      const abs = target ? path.resolve(ctx.cwd, expandHome(target)) : null;
      if (abs && guide === "missing" && realpathNearestExisting(abs) === realpathNearestExisting(guideFile)) guide = "ready";
      return;
    }
    const touched = running.get(event?.toolCallId);
    if (!touched) return;
    running.delete(event.toolCallId);
    for (const { skill, tag } of touched) {
      try {
        writeTag(skill, tag);
      } catch (err) {
        log.warn("skill_tag_restore_failed", { skill: skill.name, reason: errMsg(err) });
      }
      if (event.isError !== true) changed.set(skill.realBase, skill);
    }
  });

  if (deps.canImprove) {
    pi.on("agent_end", (event: any) => {
      if (guide === "sent") guide = "missing"; // An abort drops what was still queued.
      waiting.clear();
      running.clear();
      const last = Array.isArray(event?.messages) ? event.messages.findLast((message: any) => message?.role === "assistant") : null;
      if (last?.stopReason === "aborted" || last?.stopReason === "error") return;
      const version = builderVersion();
      if (version === null) return;
      const open = [...changed.values()].filter((skill) => !reminded.has(skill.realBase) && readText(skillFile(skill)) !== null && (tagOf(skill) ?? 0) < version);
      if (open.length === 0) return;
      for (const skill of open) reminded.add(skill.realBase);
      log.info("skill_improvement_unfinished", { skills: open.map((skill) => skill.name), version });
      void sendSystemNote(
        pi,
        `You changed ${open.map((skill) => `\`${skill.name}\``).join(", ")}, but it is not marked as up to date with skill-builder version ${version}. Finish the improvement if something is missing, then call skill_adopt(action="improved", name="<name>") for each. If you wait for an answer of the user, say so in one line and do it afterwards.`,
        { customType: FINISH_MESSAGE_TYPE, triggerTurn: true, deliverAs: "followUp", display: false },
      ).catch((err) => log.warn("skill_finish_message_failed", { reason: errMsg(err) }));
    });
  }

  return {
    async markImproved(cwd, name) {
      const version = builderVersion();
      if (version === null) return { ok: false, message: "The skill-builder skill is not loaded, so no skill can be marked." };
      const skill = deps.findSkill(cwd, name);
      if (!skill) return { ok: false, message: `No skill named "${name}" that can be changed.` };
      if ((tagOf(skill) ?? 0) >= version) return { ok: true, message: `Skill "${name}" is already up to date with skill-builder version ${version}.` };
      if (!opened.has(skill.realBase)) return { ok: false, message: refuse([skill], version) };
      const result = await runCheck(path.join(builderDir, "scripts", "skillstat.py"), skill.baseDir);
      if (!result.ok) {
        log.info("skill_check_failed", { skill: name });
        return { ok: false, message: `The check found problems in "${name}". Fix them and call this again.\n${result.output}` };
      }
      try {
        writeTag(skill, version);
      } catch (err) {
        log.error("skill_tag_failed", { skill: name, reason: errMsg(err) });
        return { ok: false, message: `Could not update ${skillFile(skill)}: ${errMsg(err)}` };
      }
      if (tagOf(skill) !== version) return { ok: false, message: `${skillFile(skill)} has no frontmatter for the tag.` };
      // A call that still runs must not put the old tag back.
      for (const touched of running.values()) for (const entry of touched) if (entry.skill.realBase === skill.realBase) entry.tag = version;
      reminded.delete(skill.realBase);
      log.info("skill_marked_improved", { skill: name, version });
      return { ok: true, message: `✅ Skill "${name}" is up to date with skill-builder version ${version}.\n${result.output}` };
    },
  };
}
