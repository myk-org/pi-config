/**
 * Decides whether a file that a shell command writes to can be the settings file (#2375).
 *
 * It works out what the written word can become: the values of its variables from every place that sets them, and
 * `ANY` or `PART` for text that is not known. The word is the settings file when one of these values can have its name,
 * or can be a link to it. Nothing else in the command counts.
 */

import { existsSync, lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import {
  BASH_MANAGED_VAR_RE,
  findBalancedCommandSubstEnd,
  getProtectedSettingsTargets,
  makesLinks,
  RUNS_CODE,
  maskQuotedRegions,
  preprocessAnsiCQuotes,
  runsShellCode,
  SHELL_STATE_WORDS,
  stripHeredocBodiesPreservingOpeners,
  stripUnquotedShellComments,
  unquotedSegments,
  withoutArgumentWords,
  withCommandVarValues,
  withoutHeredocOpeners,
  withoutQuoteMarks,
} from "./bash-policy.js";
import { LEGACY_SETTINGS_FILENAME, SETTINGS_FILENAMES } from "./project-settings.js";
import { escapeRegExp, realpathNearestExisting } from "./utils.js";

/**
 * Text that is not known. `PART` has no `/`. `NEW` is a `PART` that `mktemp` made up, so nothing had that name before. `NUMBER` is a whole number.
 * `LOST` stands for more values than can be checked.
 */
const ANY = Symbol("any");
const PART = Symbol("part");
const NEW = Symbol("new");
const NUMBER = Symbol("number");
const LOST = Symbol("lost");
type Piece = string | typeof ANY | typeof PART | typeof NEW | typeof NUMBER | typeof LOST;
type Value = readonly Piece[];

const UNKNOWN: readonly Value[] = [[ANY]];
const MAX_VALUES = 64;
const NAMES = [...SETTINGS_FILENAMES, LEGACY_SETTINGS_FILENAME];

interface Word {
  raw: string;
  /** The operator, when the word is the target of a redirect. */
  redirect?: string;
}

/** While `open`, the text is in `[[ … ]]` or `(( … ))`, where `<` and `>` compare. `compared` counts them. */
export interface ShellTest {
  open: boolean;
  compared: number;
}

/**
 * Splits a command into words that keep their quotes. `inner` gets the commands in `$(…)`, `<(…)` and backticks.
 */
function shellWords(text: string, inner?: string[], test: ShellTest = { open: false, compared: 0 }): Word[] {
  const words: Word[] = [];
  let raw = "";
  let has = false;
  let redirect: string | undefined;
  let inDouble = false;
  const flush = () => {
    if (has) {
      if (raw === "[[" && redirect === undefined && words.every((word) => word.redirect === undefined && LEADING_WORDS.has(word.raw))) test.open = true;
      else if (raw === "]]") test.open = false;
      words.push(redirect === undefined ? { raw } : { raw, redirect });
      redirect = undefined;
    }
    raw = "";
    has = false;
  };
  const take = (end: number, from: number) => {
    raw += text.slice(from, end);
    has = true;
    return end - 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i = take(Math.min(i + 2, text.length), i);
    else if (ch === "'" && !inDouble) {
      const end = text.indexOf("'", i + 1);
      i = take(end === -1 ? text.length : end + 1, i);
    } else if (ch === '"') {
      inDouble = !inDouble;
      i = take(i + 1, i);
    } else if (ch === "`") {
      let end = i + 1;
      while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
      inner?.push(text.slice(i + 1, end));
      i = take(Math.min(end + 1, text.length), i);
    } else if (text[i + 1] === "(" && (ch === "$" || (!inDouble && /[<>]/.test(ch)))) {
      const end = findBalancedCommandSubstEnd(text, i);
      const isNumber = ch === "$" && text[i + 2] === "(" && end !== -1 && findBalancedCommandSubstEnd(text, i + 2) === end - 1;
      if (isNumber) {
        const arithmetic = { open: true, compared: 0 };
        shellWords(text.slice(i + 3, end - 1), inner, arithmetic);
        test.compared += arithmetic.compared;
      } else if (end !== -1) inner?.push(text.slice(i + 2, end));
      i = take(end === -1 ? i + 2 : end + 1, i);
    } else if (ch === "$" && text[i + 1] === "{") i = take(endOfBraces(text, i + 1), i);
    else if (inDouble) i = take(i + 1, i);
    else if (/[<>]/.test(ch)) {
      if (/^(?:\d+|&)$/.test(raw)) has = false;
      flush();
      if (test.open) {
        test.compared++;
        continue;
      }
      const op = /^[<>]+[&|]?/.exec(text.slice(i))![0];
      redirect = op;
      i += op.length - 1;
    } else if (/[\s()]/.test(ch)) flush();
    else i = take(i + 1, i);
  }
  flush();
  return words;
}

/** The position behind the `}` that closes the `{` at `open`. */
function endOfBraces(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

/** Every file that a redirect, `tee` or `sponge` in `text` writes to, as it is written there. For `test` see `shellWords`. */
export function writtenWords(text: string, runsTee: boolean, test?: ShellTest): string[] {
  const inner: string[] = [];
  const words = shellWords(text, inner, test);
  const found: string[] = [];
  const tee = runsTee ? words.findIndex(({ raw }) => /^(?:tee|sponge)$/.test(basename(withoutQuoteMarks(raw)))) : -1;
  for (const [i, { raw, redirect }] of words.entries()) {
    if (redirect?.includes(">") && !(redirect.endsWith("&") && /^(?:\d+-?|-)$/.test(raw))) found.push(raw);
    else if (redirect === undefined && tee !== -1 && i > tee && !raw.startsWith("-")) found.push(raw);
  }
  return [...found, ...inner.flatMap((command) => unquotedSegments(command).flatMap((seg) => writtenWords(seg.text, /\b(?:tee|sponge)\b/.test(seg.text))))];
}

const NAME_RE = /^[A-Za-z_]\w*/;
/** `T=x`, `T+=x` and `T[0]=x`. */
const ASSIGNMENT_RE = /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=/;
const DECLARING_WORDS = new Set(["export", "local", "readonly", "declare", "typeset"]);
const LEADING_WORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "time"]);
/** Bash gives them numbers. In another shell or an old Bash some are ordinary variables. */
const NUMBER_VARS = new Set(["RANDOM", "SRANDOM", "SECONDS", "LINENO", "UID", "EUID", "PPID", "EPOCHSECONDS"]);
/** After these, any variable can have any value: code that is not visible, or a variable that is not named. */
const HIDES_ASSIGNMENTS =
  /(?<![\w./-])(?:eval|source|coproc|IFS(?!=\S*\s+read\s)|trap\s+[$`]|(?:declare|typeset|local)\s+-\w*n)(?![\w-])|(?:^|[;&|({\n])[ \t]*\.\s|(?:^|[;&|{\n]|(?<![\w-])case(?![\w-])[^]*?\)|(?<!\$\(|=)\(|\b(?:do|then|else|elif|if|while|until|exec|command|builtin|env)\s)[ \t]*[$`]|(?<![\w./-])(?:read|mapfile|readarray|getopts|let|unset|export|local|readonly|declare|typeset|printf\s+-\w*v)(?![\w-])(?:[^;&|\n<>]*\s)?[$`]/;
const SETS_NAMED = /(?<![\w./-])(?:read|mapfile|readarray|getopts|let|unset|select|printf\s+-\w*v)(?![\w(-])([^;&|\n<>]*)/g;

/** The start of a command that only reads or removes the files behind it, up to one of them. */
const ONLY_READS = /(?:^|[;&|(\n])[ \t]*(?:trap\s+["'][ \t]*)?(?:rm|tail|head|cat|ls|wc)[ \t][^;&|()<>\n`]*$/;

interface EvalCall {
  /** The code, as it is written behind `eval`. */
  code: string;
  /** The variables that get a new value between the `eval` and the command that writes. */
  setAgain: ReadonlySet<string>;
}

export interface SettingsTargetJudge {
  /** True when the word `raw` can lead to the settings file. */
  canBeSettings: (raw: string) => boolean;
  /** The only value the word can have, or null. */
  onlyValue: (raw: string) => string | null;
  /** True when one of the `evals` can set a variable that the word `raw` is made from. */
  isSetByEval: (raw: string, evals: readonly EvalCall[]) => boolean;
}

/** `isNested` is for a script that another shell runs: its variables can come from the outside. */
export function settingsTargetJudge(command: string, cwd: string, isNested: boolean): SettingsTargetJudge {
  const script = withCommandVarValues(
    withoutHeredocOpeners(stripUnquotedShellComments(stripHeredocBodiesPreservingOpeners(preprocessAnsiCQuotes(command)).stripped)),
    true,
  );
  /** What each variable is set to, as it is written. */
  const assigned = new Map<string, string[]>();
  const assignmentCount = new Map<string, number>();
  /** Where an assignment ends that surely counts for what follows in its block, and if it comes after `&&` or `||`. */
  const setAt = new Map<string, Array<{ end: number; conditional: boolean; inChain: boolean }>>();
  const cdWords: Array<string | null> = [];
  let visible = "";

  /** Quoted text can be a script that a shell runs. */
  const showsQuoted = isNested || runsShellCode(command);

  /** How often the text sets `name`, also where it was not read as an assignment. */
  const countAssignments = (name: string): number =>
    withoutQuoteMarks(visible).match(new RegExp(`(?<![\\w$/.-])${name}(?:\\[[^\\]]*\\])?\\+?=`, "g"))?.length ?? 0;

  const readCommands = (text: string, isInner: boolean): void => {
    for (const seg of unquotedSegments(text, { preserveCommandSubstitutions: true })) {
      const inner: string[] = [];
      const words = shellWords(seg.text, inner).filter((word) => word.redirect === undefined).map((word) => word.raw);
      while (LEADING_WORDS.has(words[0] ?? "")) words.shift();
      // `exec {fd}>file` puts the number of the new descriptor in `fd`.
      const descriptor = /^\s*exec\s+\{(\w+)\}(?:[<>](?!&-)|<<)/.exec(seg.text)?.[1];
      const end = seg.start + seg.text.length;
      const isPiped = /(?<!\|)\|&?\s*$/.test(text.slice(0, seg.start)) || /^\|(?!\|)/.test(text.slice(end));
      const add = (name: string, raw: string, counts: boolean) => {
        assigned.set(name, [...(assigned.get(name) ?? []), raw]);
        if (counts && !isInner && !isPiped) {
          setAt.set(name, [...(setAt.get(name) ?? []), { end, conditional: seg.conditional, inChain: seg.backgrounded === true }]);
        }
      };
      if (descriptor) add(descriptor, "$$", true);
      const declares = DECLARING_WORDS.has(words[0] ?? "");
      if (declares) words.shift();
      const isAssignment = declares || words.every((word) => ASSIGNMENT_RE.test(word));
      while (words.length > 0) {
        const match = ASSIGNMENT_RE.exec(words[0]!);
        if (!match && !declares) break;
        const word = words.shift()!;
        if (!match) continue;
        const [start, name, index, appends] = match;
        const isList = new RegExp(`(?<!\\w)${name}\\+?=\\(`).test(seg.text);
        add(name!, index || appends || isList ? "`" : word.slice(start.length), isAssignment);
        assignmentCount.set(name!, (assignmentCount.get(name!) ?? 0) + 1);
      }
      if (words[0] === "for" && words[2] === "in") for (const word of words.slice(3)) add(words[1]!, word, true);
      if (words[0] === "cd") {
        const [folder, ...more] = words.slice(1).filter((word) => !/^-[LP-]+$/.test(word));
        cdWords.push(folder === undefined || folder === "-" || more.length > 0 ? null : folder);
      }
      // What another program gets in quotes can't change this shell. The commands in `$(…)` follow on their own.
      const isProgram = /^[\w./~@+-]+$/.test(words[0] ?? "") && (!SHELL_STATE_WORDS.has(words[0]!) || (words[0] === "printf" && !/^["']?-/.test(words[1] ?? "")));
      let own = seg.text;
      for (const part of inner) for (const open of ["$(", "<(", ">(", "`"]) own = own.replace(`${open}${part}${open === "`" ? "`" : ")"}`, () => "$x");
      // The `&` of `>&$fd` starts no command.
      visible += `${isProgram && !showsQuoted ? maskQuotedRegions(own) : own}`.replace(/([<>])&/g, "$1 ") + (text[end] ?? "\n");
      for (const part of inner) {
        visible += "\n";
        readCommands(part, true);
        visible += "\n";
      }
    }
  };
  readCommands(script, false);

  const plain = withoutQuoteMarks(visible);
  const setByName = [...withoutArgumentWords(plain).matchAll(SETS_NAMED)].map((match) => ` ${match[1]} `).join("");
  const isSetByName = (name: string): boolean => new RegExp(`(?<![\\w$/.-]|\\$\\{)${name}(?!\\w)`).test(setByName);
  const isRedefined = (program: string): boolean =>
    new RegExp(`(?<![\\w-])${program}\\s*\\(\\s*\\)|\\bfunction\\s+${program}\\b|(?<![\\w-])(?:alias|hash|enable)(?![\\w-])|(?<![\\w$])PATH=`).test(plain);

  /** What a variable has where none of its assignments ran: nothing, or a value from the outside. */
  const valueWithoutAssignment = (name: string): readonly Value[] => {
    if (isNested) return UNKNOWN;
    let mayBeSkipped = false;
    for (const use of script.matchAll(new RegExp(`\\$\\{?${name}(?!\\w)`, "g"))) {
      if (ONLY_READS.test(script.slice(0, use.index))) continue;
      const before = (setAt.get(name) ?? []).filter(
        ({ end, inChain }) => end <= use.index && staysInBlock(script.slice(end, use.index), inChain),
      );
      if (before.length === 0) return UNKNOWN;
      if (before.every(({ conditional }) => conditional)) mayBeSkipped = true;
    }
    if (!mayBeSkipped) return [];
    return process.env[name] === undefined ? [[""]] : UNKNOWN;
  };

  // `Q=/bin/tool; $Q read x` runs the tool, or `read x` where the assignment did not run.
  visible = visible.replace(
    /(^|[;&|({\n]|(?<![\w-])(?:do|then|else)\s)([ \t]*)\$(?:(\w+)|\{(\w+)\})([ \t][^;&|\n]*)/g,
    (all, before: string, space: string, bare: string | undefined, braced: string | undefined, rest: string) => {
      const name = (bare ?? braced)!;
      const values = (assigned.get(name) ?? []).map((value) => /^(["']?)([\w./:@%+,=~ -]+)\1$/.exec(value)?.[2]);
      const isSure = values.length > 0 && !isSetByName(name) && !BASH_MANAGED_VAR_RE.test(name) && !values.includes(undefined) && countAssignments(name) === values.length;
      return isSure ? before + [...values, ...(valueWithoutAssignment(name).length > 0 ? [""] : [])].map((value) => `${space}${value}${rest}`).join("\n") : all;
    },
  );
  const hidesAssignments = HIDES_ASSIGNMENTS.test(withoutArgumentWords(withoutQuoteMarks(withCommandVarValues(visible))));

  /** The folders the command can be in, or null when one of them is not known. A `cd` can fail. */
  let folders: string[] | null = null;
  const valuesOf = new Map<string, readonly Value[]>();
  const lookUp = (name: string): readonly Value[] => {
    const known = valuesOf.get(name);
    if (known) return known;
    // While it is worked out, a variable that is made from itself is not known.
    valuesOf.set(name, UNKNOWN);
    const words = assigned.get(name);
    let values: readonly Value[] = UNKNOWN;
    if (hidesAssignments || isSetByName(name) || (words && BASH_MANAGED_VAR_RE.test(name)) || plain.includes(`{${name}:=`)) {
      values = UNKNOWN;
    } else if (!words) {
      if (name === "HOME") values = [[homedir()]];
      else if (name === "PWD") values = [["."]];
      else if (NUMBER_VARS.has(name)) values = [[NUMBER], [""], ...(isNested || process.env[name] !== undefined ? UNKNOWN : [])];
    } else if (
      countAssignments(name) === (assignmentCount.get(name) ?? 0)
    ) {
      values = limited([...words.flatMap((word) => evaluate(word)), ...valueWithoutAssignment(name)]);
    }
    // Without quotes around it, the shell splits a value with spaces and fills in patterns.
    values = values.map((value) => (value.some((piece) => typeof piece === "string" && /[\s*?[]/.test(piece)) ? [value.includes(LOST) ? LOST : ANY] : value));
    valuesOf.set(name, values);
    return values;
  };

  const outputOf = (text: string): readonly Value[] => {
    const parts = unquotedSegments(text, { preserveCommandSubstitutions: true });
    const [program, ...args] = shellWords(text).filter((word) => word.redirect === undefined).map((word) => word.raw);
    if (parts.length !== 1 || !program || isRedefined(program)) return UNKNOWN;
    const plainArgs = args.join(" ");
    if (program === "mktemp") {
      const templates = args.filter((arg) => !/^-[dqu]+$/.test(arg));
      if (templates.length === 0) return [[ANY, "/tmp.", NEW], [""]];
      if (templates.length > 1 || templates[0]!.startsWith("-")) return UNKNOWN;
      return [
        ...evaluate(templates[0]!).map((value) =>
          value.flatMap((piece): Piece[] => (typeof piece === "string" ? piece.split(/(X{3,})/).map((t) => (/^X{3,}$/.test(t) ? NEW : t)) : [piece])),
        ),
        // It gives nothing when it fails.
        [""],
      ];
    }
    if (program === "pwd" && args.length === 0) return [["."]];
    if (program === "basename" || program === "seq" || program === "uuidgen") return [[PART]];
    if (program === "date" && !/\/|%[Dxc]|[$`]/.test(plainArgs)) return [[PART]];
    if (program === "git" && plainArgs === "rev-parse --show-toplevel") {
      // Settings of Git can name another folder.
      return [...(folders ?? []).map((folder) => [repositoryOf(folder)]), ...UNKNOWN];
    }
    if (program === "git" && /^rev-parse(?: --short(?:=\d+)?| --verify| -q)* [\w.~^][\w.~^-]*$/.test(plainArgs)) return [[PART]];
    return UNKNOWN;
  };

  const expandBraces = (body: string): readonly Value[] => {
    const name = /^(?:[A-Za-z_]\w*|\d+)/.exec(body)?.[0];
    if (!name) return body.startsWith("#") ? [[PART]] : UNKNOWN;
    const values = /^\d/.test(name) ? UNKNOWN : lookUp(name);
    const rest = body.slice(name.length);
    if (rest === "") return values;
    const fallback = /^:?-/.exec(rest);
    if (fallback) return [...values, ...evaluate(rest.slice(fallback[0].length))];
    // A cut value has no `/` that was not there before.
    if (/^(?:[#%]|:[\s\d(-])/.test(rest) && values.every((value) => value.every((p) => (typeof p === "string" ? !p.includes("/") : p !== ANY && p !== LOST)))) {
      return [[PART]];
    }
    return unknownAfter(values);
  };

  /** Every value that a word, written as `raw`, can have. */
  function evaluate(raw: string): readonly Value[] {
    let values: Value[] = [[]];
    const append = (next: readonly Value[]) => {
      values = limited(values.flatMap((value) => next.map((more) => [...value, ...more])));
    };
    let inDouble = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      const isStart = values.every((value) => value.every((piece) => piece === ""));
      if (ch === '"') inDouble = !inDouble;
      else if (ch === "\\") {
        const next = raw[++i] ?? "";
        if (next !== "\n") append([[inDouble && !/[$`"\\]/.test(next) ? `\\${next}` : next]]);
      } else if (ch === "'" && !inDouble) {
        const end = raw.indexOf("'", i + 1);
        append([[raw.slice(i + 1, end === -1 ? raw.length : end)]]);
        i = end === -1 ? raw.length : end;
      } else if (ch === "`") {
        const end = raw.indexOf("`", i + 1);
        const inner = raw.slice(i + 1, end);
        if (end === -1 || inner.includes("\\")) return unknownAfter(values);
        const output = outputOf(inner);
        append(isStart || output.every((value) => value[0] !== ".") ? output : UNKNOWN);
        i = end;
      } else if (ch === "$") {
        const next = raw[i + 1] ?? "";
        if (next === "(") {
          const end = findBalancedCommandSubstEnd(raw, i);
          if (end === -1) return unknownAfter(values);
          const isNumber = raw[i + 2] === "(" && findBalancedCommandSubstEnd(raw, i + 2) === end - 1;
          const output: readonly Value[] = isNumber ? [[NUMBER]] : outputOf(raw.slice(i + 2, end));
          append(isStart || output.every((value) => value[0] !== ".") ? output : UNKNOWN);
          i = end;
        } else if (next === "{") {
          const end = endOfBraces(raw, i + 1);
          append(expandBraces(raw.slice(i + 2, end - 1)));
          i = end - 1;
        } else if (NAME_RE.test(next)) {
          const name = NAME_RE.exec(raw.slice(i + 1))![0];
          append(name === "PWD" && !isStart ? UNKNOWN : lookUp(name));
          i += name.length;
        } else if (/[$#?!-]/.test(next)) {
          // `$!` can be empty.
          append([[/[$#?]/.test(next) ? NUMBER : PART]]);
          i++;
        } else if (/[\d@*]/.test(next)) {
          append(UNKNOWN);
          i++;
        } else append([["$"]]);
      } else if (inDouble) append([[ch]]);
      else if (ch === "~" && i === 0) {
        if (!/^~(?:\/|$)/.test(raw)) return unknownAfter(values);
        append([[homedir()]]);
      } else if (/[*?]/.test(ch)) append([[PART]]);
      else if (ch === "[") {
        const end = raw.indexOf("]", i + 2);
        if (end === -1) return unknownAfter(values);
        append([[PART]]);
        i = end;
      } else if (ch === "{") {
        const end = raw.lastIndexOf("}");
        if (end < i || /[/$`"'\\]/.test(raw.slice(i, end))) return unknownAfter(values);
        append([[PART]]);
        i = end;
      } else if (/\s/.test(ch)) return unknownAfter(values);
      else append([[ch]]);
    }
    return values.map(joined);
  }

  folders = ((): string[] | null => {
    const seen = withoutArgumentWords(plain).match(/(?<![\w./-])(?:cd|pushd|popd)(?![\w=:./-])|--chdir|\benv\b[^;&|\n]*\s-\w*C/g)?.length ?? 0;
    if (seen !== cdWords.length) return null;
    const found = new Set([cwd]);
    for (const word of cdWords) {
      if (word === null) return null;
      for (const value of evaluate(word)) {
        if (value.length === 0) continue;
        if (value.length > 1 || typeof value[0] !== "string" || value[0].startsWith("~")) return null;
        for (const from of [...found]) {
          // `cd` goes up from the name of a link, `cd -P` and `env -C` from the real folder.
          const real = follow(from, value[0]);
          if (real === null) return null;
          found.add(resolve(from, value[0])).add(real);
        }
      }
      if (found.size > MAX_VALUES) return null;
    }
    // The system goes up from the real folder, not from the name of a link to it.
    for (const folder of [...found]) {
      const real = realpathNearestExisting(folder);
      if (real === null) return null;
      found.add(real);
    }
    return [...found];
  })();

  const createsLinks = makesLinks(command);
  /** A script or program of the user can make a folder, and nothing here names it. */
  const runsOwnCode =
    isNested || runsShellCode(command) || RUNS_CODE.test(plain) || /(?:^|[;&|(\n])[ \t]*(?:\w+=\S*[ \t]+)*[\w.~-]*\//.test(plain);

  const namesIn = (folder: string): string[] | null => {
    try {
      return readdirSync(folder);
    } catch (err) {
      return /^(?:ENOENT|ENOTDIR)$/.test((err as NodeJS.ErrnoException).code ?? "") ? [] : null;
    }
  };

  /** True for the folder of a settings file, also under another name. */
  const isSettingsFolder = (path: string, folder: string): boolean => {
    const real = realpathNearestExisting(path);
    return real === null || [...getProtectedSettingsTargets(folder)].some((target) => dirname(target) === real);
  };

  /**
   * In `dir/log-$X.json`, `$X` can only have a `/` when a folder `dir/log-…` exists. Without one it is a part of the
   * name. `mkdir` and others can make that folder first, so the command must not name it anywhere else.
   */
  const narrowed = (value: Value): Value => {
    const [start, unknown] = value;
    if (typeof start !== "string" || unknown !== ANY) return value;
    const prefix = basename(start);
    if (start.endsWith("/") || prefix.startsWith(".")) return value;
    const makers = plain.match(/(?<![\w-])(?:mkdir|mktemp|install|tar|unzip|git|cp|mv|rsync|wget|cpio|bsdtar|7z|patch|clone|--create-dirs)\s[^;&|\n]*/g) ?? [];
    if (makers.some((maker) => maker.includes(prefix) || (/[$`*?{]/.test(maker) && plain.split(prefix).length > 2))) return value;
    for (const from of start.startsWith("/") ? [cwd] : (folders ?? [])) {
      const parent = follow(from, start.slice(0, start.length - prefix.length) || ".");
      if (parent === null) return value;
      for (const name of namesIn(parent) ?? [prefix]) {
        if (!name.startsWith(prefix)) continue;
        try {
          if (!lstatSync(resolve(parent, name)).isFile()) return value;
        } catch {
          return value;
        }
      }
    }
    return !start.startsWith("/") && folders === null ? value : joined([start, PART, ...value.slice(2)]);
  };

  const isLink = (path: string, folder: string): boolean => {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || stat.nlink > 1) return true;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOTDIR") return false;
      if (code !== "ENOENT") return true;
    }
    const real = realpathNearestExisting(path);
    return real === null || /\.pi\/pi-config-settings/i.test(real) || getProtectedSettingsTargets(folder).has(real);
  };

  /** True when a file that fits `value` is a link, or leads to the settings file through a linked folder. */
  const canBeLink = (value: Value): boolean => {
    if (value.length === 0) return false;
    if (createsLinks) return true;
    const madeAt = value.indexOf(NEW);
    if (madeAt !== -1 && !value.slice(madeAt).some((piece) => typeof piece === "string" && /(?:^|\/)\.\.(?:\/|$)/.test(piece))) return false;
    // Behind an unknown folder there is nothing to look at: the name counts, and a `.pi/` in the rest of the path.
    if (value[0] === ANY) return value.some((piece) => typeof piece === "string" && /(?:^|\/)\.pi\//i.test(piece));
    if (value.includes(ANY)) return true;
    const isAbsolute = typeof value[0] === "string" && value[0].startsWith("/");
    if (!isAbsolute && folders === null) return true;
    const levels = splitLevels(value);
    const seen = new Set<string>();
    const visit = (path: string, level: number, folder: string): boolean => {
      const key = `${level} ${folder}\0${path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      for (let i = level; i < levels.length; i++) {
        const parts = levels[i]!;
        if (parts.every((piece) => typeof piece === "string")) {
          const next = follow(path, parts.join(""));
          if (next === null) return true;
          path = next;
          continue;
        }
        const fits = new RegExp(`^${parts.map((piece) => (typeof piece === "string" ? escapeRegExp(piece) : piece === NUMBER ? "-?\\d+" : ".*")).join("")}$`, "s");
        // An unknown folder can also be empty, `.` or `..`. An empty one at the start leaves a path from `/`.
        if (i < levels.length - 1) {
          const from = path;
          if (fits.test("") && visit(i === 0 && !isAbsolute ? "/" : from, i + 1, folder)) return true;
          if ([".", ".."].some((step) => {
            const next = fits.test(step) ? follow(from, step) : undefined;
            return next === null || (next !== undefined && visit(next, i + 1, folder));
          })) return true;
        }
        const names = namesIn(path);
        if (names === null) return true;
        return names.filter((name) => fits.test(name)).some((name) => {
          const next = resolve(path, name);
          try {
            lstatSync(next);
          } catch {
            return true;
          }
          return visit(next, i + 1, folder);
        }) || (i === levels.length - 1 && isSettingsFolder(path, folder));
      }
      return isLink(path, folder);
    };
    return (isAbsolute ? [cwd] : folders!).some((folder) => visit(isAbsolute ? "/" : folder, 0, folder));
  };

  /** True for a folder that is written out and is not a `.pi/`. */
  const isOtherFolder = (front: Value): boolean => {
    const last = front.at(-1);
    if (createsLinks || typeof last !== "string") return false;
    if (front.length === 1 && /^\/+$/.test(last)) return true;
    const name = /(?:^|\/)([^/]+)\/+$/.exec(last);
    if (!name || (front.length > 1 && !last.slice(0, name.index + 1).includes("/"))) return false;
    return !/^(?:\.{1,2}|\.pi)$/i.test(name[1]!);
  };

  /** True when `value` can end in `name`, in a folder that can be a `.pi/`. */
  const canHaveName = (value: Value, name: string): boolean => {
    const last = value.at(-1);
    if (last === undefined) return name === "";
    const front = value.slice(0, -1);
    if (last === ANY) return true;
    // The names have no digits.
    if (last === NUMBER) return false;
    if (typeof last !== "string") {
      for (let used = 0; used <= name.length; used++) if (canHaveName(front, name.slice(0, name.length - used))) return true;
      return false;
    }
    if (name === "") return last === "" ? canHaveName(front, name) : last.endsWith("/") && !isOtherFolder(value);
    const text = last.toLowerCase();
    if (text.endsWith(name)) return canHaveName([...front, last.slice(0, last.length - name.length)], "");
    return name.endsWith(text) && canHaveName(front, name.slice(0, name.length - text.length));
  };

  return {
    canBeSettings: (raw) =>
      evaluate(raw).some((value) => {
        if (value.includes(LOST)) return true;
        const path = narrowed(value);
        // A folder that `read` gets from the outside can be one with a link in it.
        const isReadFolder = path[0] === ANY && isSetByName(/^"?\$\{?(\w+)/.exec(raw)?.[1] ?? "-");
        return isReadFolder || NAMES.some((name) => canHaveName(runsOwnCode ? value : path, name)) || canBeLink(path);
      }),
    onlyValue: (raw) => {
      const values = evaluate(raw);
      return values.length === 1 && values[0]!.length === 1 && typeof values[0]![0] === "string" ? values[0]![0] : null;
    },
    isSetByEval: (raw, evals) => {
      const names = new Set<string>();
      const pending = [raw];
      while (pending.length > 0) {
        for (const [, indirect, name] of pending.pop()!.matchAll(/\$\{?(!?)(\w+|[@*])/g)) {
          if (indirect) return evals.length > 0;
          if (names.has(name!)) continue;
          names.add(name!);
          // In `assigned`, `U=$T` can have the old value of `T` in it already.
          const written = command.matchAll(new RegExp(`(?<![\\w$])${escapeRegExp(name!)}\\+?=((?:"(?:[^"\\\\]|\\\\[^])*"|'[^']*'|\\\\[^]|[^\\s"'\\\\;&|])*)`, "g"));
          pending.push(...(assigned.get(name!) ?? []), ...[...written].map((match) => match[1]!));
        }
      }
      return evals.some(({ code, setAgain }) => [...names].some((name) => !setAgain.has(name) && codeCanSet(code, name)));
    },
  };
}

/** True when the shell code `code`, as it is written behind `eval`, can set `name`. Code that is not all visible can. */
function codeCanSet(code: string, name: string): boolean {
  const unquoted = code.replace(/'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]/g, (part) => (part.startsWith('"') ? part.replace(/\\[^]/g, "") : ""));
  if (/[$`]/.test(unquoted) || BASH_MANAGED_VAR_RE.test(name)) return true;
  const plain = withoutArgumentWords(withoutQuoteMarks(code));
  if (HIDES_ASSIGNMENTS.test(plain)) return true;
  // In `echo T=b` it is an argument.
  const text = plain.replace(/(?<=(?:^|[;&|(){}\n`])[ \t]*)([\w./:@%+~-]+)([ \t][^;&|(){}\n`]*)/g, (all, word, args) =>
    SHELL_STATE_WORDS.has(word) ? all : word + args.replace(/=/g, "_"),
  );
  if (/^(?:\d+|[@*])$/.test(name)) return /(?<![\w-])(?:set|shift)(?![\w-])/.test(text);
  return new RegExp(
    `(?<![\\w$/.-])${name}(?:\\[[^\\]]*\\])?\\+?=|\\$\\{${name}:?=|(?<![\\w-])(?:printf\\s+-\\w*v\\s*|(?:for|select|read|mapfile|readarray|getopts)\\s(?:[^;&|\\n]*(?:[^\\w$;&|\\n]|-\\w*))?)${name}(?!\\w)`,
  ).test(text);
}

/** Blanks every `( … )` that `text` closes: what it sets is gone behind it. */
function withoutClosedShells(text: string): string {
  const masked = text.replace(/'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]/g, (part) => "x".repeat(part.length));
  const open: number[] = [];
  let left = text;
  for (const { 0: mark, index } of masked.matchAll(/[()]/g)) {
    const start = mark === "(" ? open.push(index) && -1 : (open.pop() ?? -1);
    if (start !== -1) left = left.slice(0, start) + " ".repeat(index + 1 - start) + left.slice(index + 1);
  }
  return left;
}

/** Stands for the command that writes. */
const WRITER = "\u0001";
/** With a function or a `trap`, the order of the text is not the order in which it runs. */
const RUNS_ELSEWHERE = /(?<![\w-])(?:function|trap)(?![\w-])|\(\s*\)/;
const LOOPS = /(?<![\w-])(?:for|while|until|select)(?![\w-])/;

/** Each `eval` that can run in the same shell before the command between `start` and `end` in `script`. */
export function evalsBefore(script: string, start: number, end: number): EvalCall[] {
  if (!withoutQuoteMarks(script).includes("eval")) return [];
  const marked = `${script.slice(0, start)}\n${WRITER}\n${script.slice(end)}`.replace(/<<-?[ \t]*(["'])[\w.-]+\1/g, "");
  const own = script.slice(start, end);
  const visible = withCommandVarValues(withoutHeredocOpeners(stripUnquotedShellComments(stripHeredocBodiesPreservingOpeners(marked).stripped)), true);
  const text = withoutUnusedFunctions(visible, own);
  const [before, after] = text.split(WRITER);
  if (after === undefined) return [];
  const plain = maskQuotedRegions(text);
  const isOrdered = !RUNS_ELSEWHERE.test(plain);
  // In `"$(eval …; echo x > $T)"` both are in the same word.
  const inner = own.includes("eval") ? innerCommands(own).filter((command) => /eval[^]*[;&|\n][^]*(?:>|tee|sponge)/.test(command)) : [];
  return [
    ...evalCalls(withoutClosedShells(before!), isOrdered),
    ...(!isOrdered || LOOPS.test(plain) ? [after] : []).concat(inner).flatMap((part) => evalCalls(withoutClosedShells(part), false)),
  ];
}

/** Takes out each function that nothing calls before `own`, the command that writes. */
function withoutUnusedFunctions(text: string, own: string): string {
  const mask = (part: string) => part.replace(/'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]/g, (quoted) => "x".repeat(quoted.length));
  const heads = /(?<=(?:^|[;&\n])[ \t]*)(?:function[ \t]+([\w-]+)[ \t]*(?:\([ \t]*\))?|([\w-]+)[ \t]*\([ \t]*\))\s*\{(?=\s)/g;
  let left = text;
  // From the last one to the first, so that the earlier positions stay right.
  for (const match of [...mask(text).matchAll(heads)].reverse()) {
    const name = (match[1] ?? match[2])!;
    const masked = mask(left);
    let end = match.index + match[0].length;
    for (let depth = 1; depth > 0 && end < masked.length; end++) {
      if (masked[end] === "{") depth++;
      else if (masked[end] === "}") depth--;
    }
    if (left.slice(match.index, end).includes(WRITER)) continue;
    const rest = left.slice(0, match.index) + left.slice(end);
    const plain = maskQuotedRegions(rest);
    const isOrdered = !RUNS_ELSEWHERE.test(plain) && !LOOPS.test(plain);
    const callers = [isOrdered ? rest.split(WRITER)[0]! : rest, own, ...innerCommands(own)].join("\n").replaceAll(WRITER, "");
    // Bash itself calls `command_not_found_handle`.
    const canRun = withoutQuoteMarks(callers).includes(name) || name.endsWith("_handle") || unquotedSegments(callers).some((seg) => hidesCall(seg.text));
    if (!canRun) left = rest;
  }
  return left;
}

/** True when `command` can call a function without its name in the text, as `$x`, `trap "$x" DEBUG` and `. file` can. */
function hidesCall(command: string): boolean {
  const words = shellWords(command, []).filter(({ raw, redirect }) => redirect === undefined && raw !== "{" && raw !== "}").map((word) => word.raw);
  while (ASSIGNMENT_RE.test(words[0] ?? "")) words.shift();
  if (words.length === 0) return false;
  const program = withoutQuoteMarks(words[0]!);
  if (!/^[\w./:@%+~-]+$/.test(program) || program === "." || program === "source") return true;
  return (SHELL_STATE_WORDS.has(program) || /[()]/.test(command)) && /[$`{*?[]/.test(words.join(" "));
}

function innerCommands(text: string): string[] {
  const inner: string[] = [];
  shellWords(text, inner);
  return inner.flatMap((command) => [command, ...innerCommands(command)]);
}

/** Each `eval` in `text`. `endsAtWriter`: the writing command follows right behind it. */
function evalCalls(text: string, endsAtWriter: boolean): EvalCall[] {
  const calls: EvalCall[] = [];
  const setAgain = new Set<string>();
  // From the last command to the first, so that the later assignments are known.
  for (const seg of unquotedSegments(text).reverse()) {
    const end = seg.start + seg.text.length;
    // Each part of a pipeline runs in a shell of its own.
    if (/(?<!\|)\|&?\s*$/.test(text.slice(0, seg.start)) || /^\|(?!\|)/.test(text.slice(end))) continue;
    calls.push(...evalCodes(seg.text).map((code) => ({ code, setAgain: new Set(setAgain) })));
    const name = /^\s*(?:export\s+)?([A-Za-z_]\w*)=(?:"(?:[^"\\`]|\\[^])*"|'[^']*'|[^\s"'`()])*\s*$/.exec(seg.text)?.[1];
    if (name && endsAtWriter && !seg.conditional && !seg.backgrounded && staysInBlock(text.slice(end), false)) setAgain.add(name);
  }
  return calls;
}

function evalCodes(command: string): string[] {
  const raw = shellWords(command, []).filter((word) => word.redirect === undefined).map((word) => word.raw);
  const words = raw.map(withoutQuoteMarks);
  const at = words.indexOf("eval");
  const head = words.slice(0, at === -1 ? undefined : at).filter((word) => !LEADING_WORDS.has(word) && !ASSIGNMENT_RE.test(word));
  // The options of `time`.
  while (head[0]?.startsWith("-")) head.shift();
  // The code of `trap … EXIT` runs after everything else.
  if (head[0] === "trap" && !/^(?:EXIT|0)$/.test(words.at(-1)!)) return raw.slice(words.indexOf("trap") + 1).filter((word) => /eval/.test(withoutQuoteMarks(word)));
  if (at === -1) return [];
  const isCommand = head.length === 0 || words[at - 1] === "{" || /^(?:[$`]|(?:command|builtin|case)$)/.test(head[0]!);
  return isCommand ? [raw.slice(at + 1).join(" ")] : [];
}

/**
 * True when a command behind `between` is in the same block as the command before it, or in one inside of it.
 * `inChain`: also in the same `&&` chain, because the whole chain runs in a shell of its own.
 */
function staysInBlock(between: string, inChain: boolean): boolean {
  const text = maskQuotedRegions(between.replace(/\$\{[^{}]*\}/g, "x"));
  if (inChain && /[;|\n]|(?<![&>])&(?![&>])/.test(text.replace(/\|\|/g, "&&"))) return false;
  const marks = /(?<=^|[;&|(){}\n]|(?<![\w-])(?:then|do|else)\s)[ \t]*(if|case|while|until|for|select|fi|esac|done|else|elif)(?![\w-])|[(){}]|;;/g;
  const open: string[] = [];
  for (const [mark, word] of text.matchAll(marks)) {
    if (/^(?:if|case|while|until|for|select)$/.test(word ?? "") || mark === "(" || mark === "{") open.push(word ?? mark);
    else if (word === "else" || word === "elif" || mark === ";;") {
      if (open.length === 0) return false;
    } else if (mark === ")" && open.at(-1) === "case") continue;
    else if (open.pop() === undefined) return false;
  }
  return true;
}

/** Where `path` leads from `from`, or null. The system goes `..` up from the real folder, not from the name of a link to it. */
function follow(from: string, path: string): string | null {
  let at = path.startsWith("/") ? "/" : from;
  for (const step of path.split("/")) {
    const base = step === ".." ? realpathNearestExisting(at) : at;
    if (base === null) return null;
    at = resolve(base, step);
  }
  return at;
}

/** The top folder of the Git repository around `folder`, or an empty text, as `git` prints it. */
function repositoryOf(folder: string): string {
  for (let at = realpathNearestExisting(folder) ?? folder; ; at = dirname(at)) {
    if (existsSync(resolve(at, ".git"))) return at;
    if (at === dirname(at)) return "";
  }
}

/** Unknown text in place of `values`. */
const unknownAfter = (values: readonly Value[]): readonly Value[] => (values.some((value) => value.includes(LOST)) ? [[LOST]] : UNKNOWN);

const limited = (values: Value[]): Value[] => {
  const unique = new Map(values.map((value) => {
    const whole = joined(value);
    return [whole.map((piece) => (typeof piece === "string" ? piece : String(piece))).join("\u0000"), whole] as const;
  }));
  if (unique.size <= MAX_VALUES) return [...unique.values()];
  // Many plain names, such as those of a long loop, are still a part of a name.
  const areNames = [...unique.values()].every((value) =>
    value.every((piece) => (typeof piece === "string" ? !/\/|\.\.|^\.$/.test(piece) : piece !== ANY && piece !== LOST)));
  return [[areNames ? PART : LOST]];
};

/** Puts text next to each other into one piece. */
function joined(value: Value): Value {
  const out: Piece[] = [];
  for (const piece of value) {
    const last = out.at(-1);
    if (piece === "") continue;
    if (typeof piece === "string" && typeof last === "string") out[out.length - 1] = last + piece;
    else out.push(piece);
  }
  return out;
}

/** The parts of a path between its slashes. */
function splitLevels(value: Value): Piece[][] {
  const levels: Piece[][] = [[]];
  for (const piece of value) {
    if (typeof piece !== "string") {
      levels.at(-1)!.push(piece);
      continue;
    }
    for (const [i, text] of piece.split("/").entries()) {
      if (i > 0) levels.push([]);
      if (text) levels.at(-1)!.push(text);
    }
  }
  return levels.filter((level) => level.length > 0);
}
