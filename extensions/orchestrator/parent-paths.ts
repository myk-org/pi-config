/**
 * Clears a shell command that uses `..` when every path in it surely stays inside the project (#2368).
 *
 * It understands only a small part of the shell: plain words, quotes, `NAME=text`, `cd`, `;`, `&&`, `|`, redirects,
 * and a few programs whose arguments are plain text or paths. Anything else is not cleared.
 */

import { posix } from "node:path";

/** They run nothing, create no links, move no folders, and use every path as it is written. */
const PLAIN_PROGRAMS = new Set(["cat", "echo", "grep", "head", "ls", "mkdir", "pwd", "rg", "tail", "touch", "wc"]);
/** Short options only: a long one can hold a path or a program (`rg --pre`). `R`, `L` and `S` can follow links. */
const PLAIN_OPTION_RE = /^-(?!.*[RLS])[A-Za-z0-9]*$/;
/** These letters take a file, which can be attached (`grep -fnames`). */
const FILE_OPTION: Readonly<Record<string, RegExp>> = { grep: /f/, rg: /f/, touch: /r/ };
const TOKEN_RE =
  /[ \t]+|(;|&&|\||\n)|(\d?>&\d(?![\w./$"'-]))|(\d?>>?|<)|((?:[\w@%+:,./=-]|\$\w+|\$\{\w+\}|"[^"\\`]*"|'[^']*')+)/y;
const PIECE_RE = /'([^']*)'|"([^"]*)"|[^'"]+/g;
const ASSIGNMENT_RE = /^([A-Za-z_]\w*)=/;
/** The shell or the programs above act on these. */
const SPECIAL_NAME_RE = /^(?:PATH|CDPATH|HOME|PWD|OLDPWD|IFS|ENV|TMPDIR|SHELLOPTS|LANG|(?:BASH|LD_|LC_|GREP_|RIPGREP_).*)$/;

export interface ParentPathChecks {
  /** The folder the command starts in, without links. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** True for a folder that exists, can be entered, and has no link in its path. */
  isRealFolder: (path: string) => boolean;
  isInside: (path: string, from: string) => boolean;
}

/** Put known values in place of `$NAME`. Null when a value is unknown. */
function expandWord(raw: string, vars: ReadonlyMap<string, string>): string | null {
  let isKnown = true;
  const expand = (text: string): string =>
    text.replace(/\$(?:\{(\w+)\}|(\w+))?/g, (_, braced?: string, bare?: string) => {
      const value = vars.get(braced ?? bare ?? "");
      if (value === undefined) isKnown = false;
      return value ?? "";
    });
  const word = raw.replace(PIECE_RE, (piece, single?: string, double?: string) => single ?? expand(double ?? piece));
  return isKnown ? word : null;
}

/** The folder `cd target` surely leads to, or null. Like the shell, it needs every folder that `..` leaves again. */
function enterFolder(target: string, from: string, isRealFolder: ParentPathChecks["isRealFolder"]): string | null {
  let path = target.startsWith("/") ? "/" : from;
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    path = posix.join(path, part);
    if (!isRealFolder(path)) return null;
  }
  return path;
}

export function parentPathsStayInside(command: string, checks: ParentPathChecks): boolean {
  const vars = new Map<string, string>();
  let folder = checks.cwd;
  let words: string[] = [];
  let targets: string[] = [];
  let expectsTarget = false;
  let copiesDescriptor = false;
  let previousEnd = ";";
  /** False after `other-command &&`: what follows may not run. */
  let surelyRuns = true;

  const finish = (end: string): boolean => {
    if (expectsTarget) return false;
    if (words.length === 0) {
      if (targets.length > 0 || copiesDescriptor || previousEnd === "|" || end === "|") return false;
      previousEnd = end;
      return true;
    }
    const expanded = words.map((word) => expandWord(word, vars));
    const files = targets.map((word) => expandWord(word, vars));
    if (expanded.includes(null) || files.includes(null)) return false;
    const [program, ...args] = expanded as string[];
    const assignment = words.length === 1 ? ASSIGNMENT_RE.exec(words[0]!)?.[1] : undefined;

    if (assignment || program === "cd") {
      // In a pipe, or when it may not run, the change would not surely count for what follows.
      // A redirect can fail, and then the change does not happen.
      if (!surelyRuns || targets.length > 0 || copiesDescriptor || previousEnd === "|" || end === "|") return false;
      if (assignment) {
        const value = program!.slice(assignment.length + 1);
        if (!/^[\w@%+:,./=-]+$/.test(value) || assignment in checks.env || SPECIAL_NAME_RE.test(assignment)) return false;
        vars.set(assignment, value);
      } else {
        if (args.length !== 1 || !args[0] || args[0].startsWith("-") || checks.env.CDPATH) return false;
        const next = enterFolder(args[0], folder, checks.isRealFolder);
        if (next === null || !checks.isInside(next, folder)) return false;
        folder = next;
      }
      surelyRuns = true;
    } else {
      if (!PLAIN_PROGRAMS.has(program!)) return false;
      const paths = args.filter((arg) => !PLAIN_OPTION_RE.test(arg));
      // Text such as a search pattern is checked like a path: that can only refuse too much.
      if (paths.some((path) => path.startsWith("-"))) return false;
      if (args.some((arg) => arg.startsWith("-") && FILE_OPTION[program!]?.test(arg))) return false;
      if (![...paths, ...(files as string[])].every((path) => checks.isInside(path, folder))) return false;
      surelyRuns = end !== "&&" && end !== "|";
    }
    if (end === ";" || end === "\n") surelyRuns = true;
    previousEnd = end;
    words = [];
    targets = [];
    copiesDescriptor = false;
    return true;
  };

  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < command.length) {
    const token = TOKEN_RE.exec(command);
    if (!token) return false;
    const [, end, copy, redirect, word] = token;
    if (end) {
      if (!finish(end)) return false;
    } else if (copy) {
      if (expectsTarget) return false;
      copiesDescriptor = true;
    } else if (redirect) {
      if (expectsTarget) return false;
      expectsTarget = true;
    } else if (word) {
      (expectsTarget ? targets : words).push(word);
      expectsTarget = false;
    }
  }
  return finish(";");
}
