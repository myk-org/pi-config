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
import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { resolvePackageRoot } from "../shared/package-root.js";
import { BUILDER_VERSION_KEY, readFrontmatterNumber, SKILL_BUILDER_TAG, withFrontmatterNumber } from "../shared/skill-frontmatter.js";
import { sendSystemNote } from "../shared/system-note.js";
import { asBashCall, BACKGROUND_COMMAND_TOOL } from "./background-command.js";
import {
  bashWritesToPath,
  maskQuotedRegions,
  resolveWriteSegmentCommand,
  stripHeredocBodiesPreservingOpeners,
  stripUnquotedShellComments,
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

/** A skill that a call may change, with the tag it had before. */
interface TouchedSkill {
  skill: ChangeableSkill;
  tag: number | null;
}

function runSkillStat(script: string, skillDir: string): Promise<SkillCheckResult> {
  return new Promise((resolve) => {
    execFile("uv", ["run", "--no-project", "python3", script, "--check", skillDir], { timeout: CHECK_TIMEOUT_MS }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();
      resolve({ ok: !err, output: output || (err ? errMsg(err) : "") });
    });
  });
}

// ── writes of a shell command ───────────────────────────────────────────────

const SHELL_WORD = String.raw`(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|[^\s;&|<>()'"\\])+`;
/** A word, with the redirect in front of it. */
const REDIRECT_OR_WORD = new RegExp(String.raw`(?:(?:\d*|&)([<>]+[|&]?)\s*)?(${SHELL_WORD})`, "g");
const PATH_IN_CODE = /[^\s"'`;|&<>()=,{}]+|"[^"\n]+"|'[^'\n]+'|`[^`\n]+`/g;
const QUOTED_IN_CODE = /"([^"\n]+)"|'([^'\n]+)'/g;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "eval"]);
const COPIES = new Set(["cp", "mv", "install", "rsync", "ln"]);
const RUNS_PYTHON = /(?<![\w.-])(?:python[\d.]*|pypy[\d.]*|uv)(?![\w-])|\.py(?!\w)/;
const RUNS_JS = /(?<![\w.-])(?:node|nodejs|tsx|ts-node|bun|deno)(?![\w-])|\.[cm]?[jt]s(?!\w)/;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function expandHome(word: string): string {
  return word === "~" || word.startsWith("~/") ? os.homedir() + word.slice(1) : word;
}

function isAtOrUnder(root: string, abs: string): boolean {
  // Both are resolved already. `path.relative` is too slow for every word of a long command.
  return abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The operands of `sed` and `perl`, without the program text. */
function editedFiles(args: string[]): string[] {
  const takesValue = (arg: string | undefined): boolean => /^(?:-\w*[ef]|--expression|--file)$/.test(arg ?? "");
  const files = args.filter((arg, i) => !arg.startsWith("-") && !takesValue(args[i - 1]));
  return args.some((arg) => takesValue(arg) || /^--(?:expression|file)=/.test(arg)) ? files : files.slice(1);
}

/** The directory that `env -C` and the like give to the command after them. */
function wrapperDir(words: string[], dir: string): string {
  const at = words.findIndex((word) => /^(?:-C|-D|--chdir)$/.test(word));
  const target = at >= 0 ? words[at + 1] : words.map((word) => /^(?:-C|--chdir=)(.+)/.exec(word)?.[1]).find(Boolean);
  return target ? path.resolve(dir, expandHome(target)) : dir;
}

/**
 * True when `command` writes a file in one of the `folders`: with a redirect, `tee`, `sed -i`, `cp` and the like, or
 * with Python and Node code. Reading, removing and Git commands are no writes here. A script that builds the path
 * itself, or that is already on disk, is not recognized.
 */
export function shellWritesInto(command: string, cwd: string, folders: readonly string[]): boolean {
  const known = new Map<string, boolean>();
  const isInside = (abs: string): boolean => {
    let inside = known.get(abs);
    if (inside === undefined) {
      const isIn = (target: string): boolean => folders.some((folder) => isAtOrUnder(folder, target));
      inside = isIn(abs) || isIn(realpathNearestExisting(abs) ?? abs);
      known.set(abs, inside);
    }
    return inside;
  };

  const writes = (text: string, startDir: string, nesting: number): boolean => {
    if (nesting > 3) return false;
    const { stripped, heredocs } = stripHeredocBodiesPreservingOpeners(text);
    const script = stripUnquotedShellComments(stripped);
    const languages: CodeLanguage[] = [];
    if (RUNS_PYTHON.test(script)) languages.push("python");
    if (RUNS_JS.test(script)) languages.push("js");
    /** The current directory of each subshell. */
    const dirs = [startDir];
    let previous = startDir;

    return unquotedSegments(script).some((segment) => {
      const level = Math.max(0, segment.depth);
      dirs.length = Math.min(dirs.length, level + 1);
      while (dirs.length <= level) dirs.push(dirs.at(-1)!);
      const shellDir = dirs[level]!;
      const openers = maskQuotedRegions(segment.text).match(/(?<!<)<<(?!<)/g)?.length ?? 0;
      const bodies = heredocs.splice(0, openers).map(({ body }) => body);

      const words: string[] = [];
      for (const [, redirect, raw] of segment.text.matchAll(REDIRECT_OR_WORD)) {
        const word = tokenize(raw!)[0] ?? "";
        const isFile = redirect?.includes(">") && !(redirect.endsWith("&") && /^(?:\d+|-)$/.test(word));
        if (redirect === undefined) words.push(word);
        else if (isFile && isInside(path.resolve(shellDir, expandHome(word)))) return true;
      }
      const resolved = resolveWriteSegmentCommand(words);
      const program = resolved?.word ?? "";
      const args = resolved ? resolved.tokens.slice(resolved.idx + 1) : [];
      const operands = args.filter((arg) => !arg.startsWith("-"));
      if (["cd", "pushd", "popd"].includes(program)) {
        const target = operands[0] ?? (program === "cd" && !args.includes("-") ? "~" : null);
        dirs[level] = target === null ? previous : path.resolve(shellDir, expandHome(target));
        previous = shellDir;
        return false;
      }

      const dir = resolved ? wrapperDir(resolved.tokens.slice(0, resolved.idx), shellDir) : shellDir;
      const absolute = (word: string): string => path.resolve(dir, expandHome(word));
      const hits = (word: string): boolean => word !== "" && isInside(absolute(word));
      /** `from` arrives as `to`, with everything in it. */
      const copiesInto = (from: string, to: string): boolean =>
        hits(to) ||
        folders.some((folder) => {
          if (!isAtOrUnder(absolute(to), folder)) return false;
          // A source that does not exist yet can bring any skill.
          return !fs.existsSync(absolute(from)) || fs.existsSync(path.join(absolute(from), path.relative(absolute(to), folder)));
        });

      if (["tee", "sponge", "truncate"].includes(program) && operands.some(hits)) return true;
      if (program === "dd" && operands.some((arg) => arg.startsWith("of=") && hits(arg.slice(3)))) return true;
      if (["sed", "perl"].includes(program) && args.some((arg) => /^(?:-\w*i|--in-place)/.test(arg)) && editedFiles(args).some(hits)) return true;
      if (COPIES.has(program)) {
        // `-t` of rsync keeps the times, and `-T` of it is a folder for temporary files.
        const isRsync = program === "rsync";
        const at = args.findIndex((arg) => arg === "--target-directory" || (!isRsync && /^-\w*t$/.test(arg)));
        const attached = args.map((arg) => /^--target-directory=(.+)$/.exec(arg)?.[1]).find(Boolean);
        const destination = attached ?? (at >= 0 ? args[at + 1] : operands.at(-1));
        const isExact = args.some((arg) => arg === "--no-target-directory" || (!isRsync && /^-\w*T/.test(arg)));
        if (destination !== undefined) {
          if (hits(destination)) return true;
          for (const source of operands.filter((operand) => operand !== destination)) {
            const isContent = isExact || /(?:^|\/)[.*]$/.test(source) || (isRsync && source.endsWith("/"));
            const from = source.replace(/(^|\/)\*$/, "$1") || ".";
            if (copiesInto(from, isContent ? destination : path.join(destination, path.basename(source)))) return true;
          }
        }
      }

      const code = [...bodies, ...words.filter((word) => word.includes("("))];
      // `2>&1` names no file.
      const shellText = segment.text.replace(/\d*[<>]&(?:\d+|-)(?![\w.])/g, " ");
      const candidates = [shellText, ...code].flatMap((part) => [
        ...(part.match(PATH_IN_CODE) ?? []),
        ...[...part.matchAll(QUOTED_IN_CODE)].map((quoted) => quoted[1] ?? quoted[2]!),
      ]);
      if (SHELLS.has(program)) {
        const scripts = program === "eval" ? [args.join(" ")] : [...operands, ...bodies];
        if (scripts.some((inner) => writes(inner, dir, nesting + 1))) return true;
      }
      const paths = [...new Set([...words, ...candidates])].filter(hits).sort((a, b) => b.length - a.length);
      if (paths.length === 0) return false;
      const source = `(?<![\\w./~-])(?:${paths.map(escapeRegExp).join("|")})(?![\\w-])`;
      // Substitutions, `find -exec` and other commands inside this one.
      if (bashWritesToPath(shellText, maskQuotedRegions(shellText), source)) return true;
      const check = {
        target: new RegExp(source),
        argvHasTarget: operands.some((arg) => !arg.includes("(") && hits(arg)),
        envHasTarget: words.some((word) => /^\w+=/.test(word) && hits(word.slice(word.indexOf("=") + 1))),
        shellWrites: (inner: string) => writes(inner, dir, nesting + 1),
      };
      return code.some((part) => languages.some((language) => codeWritesTarget(part, language, check)));
    });
  };
  return writes(withCommandVarValues(command).replace(/\$HOME\b|\$\{HOME\}/g, os.homedir()), cwd, 0);
}

// ── gate ────────────────────────────────────────────────────────────────────

/** Replaces the file in one step, so that an interrupted write cannot leave half a skill. */
function replaceFile(file: string, content: string): void {
  const real = fs.realpathSync(file);
  const temp = `${real}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: "utf-8", mode: fs.statSync(real).mode });
    fs.renameSync(temp, real);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** Why Pi cannot use the frontmatter, or null. `skillstat.py` has no YAML parser: it only looks at the lines. */
function frontmatterError(content: string): string | null {
  try {
    const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);
    const empty = ["name", "description"].filter((key) => typeof frontmatter?.[key] !== "string" || !(frontmatter[key] as string).trim());
    return empty.length > 0 ? `${empty.join(" and ")} must be text` : null;
  } catch (err) {
    return errMsg(err);
  }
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
  /** New or written again in this session: they count as adopted, and Pi may not have loaded them. */
  const created = new Map<string, ChangeableSkill>();
  const running = new Map<string, TouchedSkill[]>();
  /** Background commands that still run, by job. */
  const jobs = new Map<string, TouchedSkill[]>();
  let guide: "missing" | "sent" | "ready" = "missing";

  const skillFile = (skill: ChangeableSkill): string => path.join(skill.realBase, "SKILL.md");
  const tagOf = (skill: ChangeableSkill): number | null => readFrontmatterNumber(readText(skillFile(skill)) ?? "", SKILL_BUILDER_TAG);
  const isAdopted = (skill: ChangeableSkill): boolean => skill.adopted || created.has(skill.realBase);
  const builderVersion = (): number | null =>
    deps.isBuilderLoaded(builderFile) ? readFrontmatterNumber(readText(builderFile) ?? "", BUILDER_VERSION_KEY) : null;
  const writeTag = (skill: ChangeableSkill, tag: number | null): void => {
    const content = readText(skillFile(skill));
    if (content === null || readFrontmatterNumber(content, SKILL_BUILDER_TAG) === tag) return;
    replaceFile(skillFile(skill), withFrontmatterNumber(content, SKILL_BUILDER_TAG, tag));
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
    for (const state of [opened, waiting, changed, reminded, created, running, jobs]) state.clear();
    guide = "missing";
  };

  const finishCall = (touched: TouchedSkill[], failed: boolean): void => {
    for (const { skill, tag } of touched) {
      try {
        writeTag(skill, tag);
      } catch (err) {
        log.warn("skill_tag_restore_failed", { skill: skill.name, reason: errMsg(err) });
      }
      if (!failed && isAdopted(skill)) changed.set(skill.realBase, skill);
    }
  };
  // shortcut: a job that outlives a /reload is not known here afterwards, keep this in the job when that matters.
  for (const name of ["subagents:completed", "subagents:failed"]) {
    pi.events?.on?.(name, (event: any) => {
      const touched = jobs.get(event?.id);
      if (!touched) return;
      jobs.delete(event.id);
      finishCall(touched, false); // A command that failed can have written before.
    });
  }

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

    const loaded = deps.listSkills(ctx.cwd);
    const all = [...loaded, ...[...created.values()].filter((skill) => !loaded.some((other) => other.realBase === skill.realBase))];
    let skills: ChangeableSkill[];
    if (isEdit) {
      const target = pathOf(event.input);
      if (!target) return undefined;
      const abs = path.resolve(ctx.cwd, expandHome(target));
      const newSkill = event.toolName === "write" ? deps.newSkill(ctx.cwd, abs) : null;
      if (newSkill) {
        opened.add(newSkill.realBase);
        created.set(newSkill.realBase, newSkill);
        running.set(event.toolCallId, [{ skill: newSkill, tag: null }]);
        return undefined;
      }
      const real = realpathNearestExisting(abs) ?? abs;
      skills = all.filter((skill) => isAtOrUnder(skill.baseDir, abs) || isAtOrUnder(skill.realBase, real));
    } else {
      const command = typeof event.input?.command === "string" ? event.input.command : "";
      const writesInto = (some: ChangeableSkill[]): boolean => shellWritesInto(command, ctx.cwd, some.flatMap((skill) => [skill.baseDir, skill.realBase]));
      skills = all.length > 0 && writesInto(all) ? all.filter((skill) => writesInto([skill])) : [];
    }
    if (skills.length === 0) return undefined;
    // A loaded skill without its file was deleted. Written again, it is a new skill: open, and without a tag.
    for (const skill of skills) {
      if (fs.existsSync(skillFile(skill))) continue;
      opened.add(skill.realBase);
      created.set(skill.realBase, skill);
    }

    const tagged = skills.map((skill) => ({ skill, tag: tagOf(skill) }));
    const outdated = tagged.filter(({ skill, tag }) => isAdopted(skill) && (tag ?? 0) < version && !opened.has(skill.realBase));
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
    // A background command has only started here.
    if (event.toolName === BACKGROUND_COMMAND_TOOL && typeof event.details?.id === "string") jobs.set(event.details.id, touched);
    else finishCall(touched, event.isError === true);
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
        // A turn of its own: `/qa` must not show its text as the answer to the user's question.
        { customType: FINISH_MESSAGE_TYPE, triggerTurn: true, deliverAs: "followUp", display: false, details: { separateTurn: true } },
      ).catch((err) => log.warn("skill_finish_message_failed", { reason: errMsg(err) }));
    });
  }

  return {
    async markImproved(cwd, name) {
      const version = builderVersion();
      if (version === null) return { ok: false, message: "The skill-builder skill is not loaded, so no skill can be marked." };
      const skill = deps.findSkill(cwd, name);
      if (!skill) return { ok: false, message: `No skill named "${name}" that can be changed.` };
      // A current tag is checked too: it can come from a file that no tool here wrote.
      const isCurrent = (tagOf(skill) ?? 0) >= version;
      const knowsGuide = opened.has(skill.realBase) || (!isAdopted(skill) && guide === "ready");
      if (!isCurrent && !knowsGuide) return { ok: false, message: refuse([skill], version) };
      const content = readText(skillFile(skill));
      const invalid = content === null ? "SKILL.md cannot be read" : frontmatterError(content);
      const result = invalid
        ? { ok: false, output: `The frontmatter is not valid: ${invalid}` }
        : await runCheck(path.join(builderDir, "scripts", "skillstat.py"), skill.baseDir);
      if (!result.ok) {
        log.info("skill_check_failed", { skill: name });
        return { ok: false, message: `The check found problems in "${name}". Fix them and call this again.\n${result.output}` };
      }
      if (readText(skillFile(skill)) !== content) return { ok: false, message: `"${name}" was changed during the check. Call this again.` };
      if (isCurrent) return { ok: true, message: `Skill "${name}" is already up to date with skill-builder version ${version}.` };
      try {
        writeTag(skill, version);
      } catch (err) {
        log.error("skill_tag_failed", { skill: name, reason: errMsg(err) });
        return { ok: false, message: `Could not update ${skillFile(skill)}: ${errMsg(err)}` };
      }
      if (tagOf(skill) !== version) return { ok: false, message: `${skillFile(skill)} has no frontmatter for the tag.` };
      // A call or a job that still runs must not put the old tag back.
      for (const touched of [...running.values(), ...jobs.values()]) for (const entry of touched) if (entry.skill.realBase === skill.realBase) entry.tag = version;
      reminded.delete(skill.realBase);
      log.info("skill_marked_improved", { skill: name, version });
      return { ok: true, message: `✅ Skill "${name}" is up to date with skill-builder version ${version}.\n${result.output}` };
    },
  };
}
