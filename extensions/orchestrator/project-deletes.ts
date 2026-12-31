/**
 * Deletes inside the project that lose no work, and so need no approval.
 *
 * Reads a bash command from the left, as long as every word is certain: fixed text, variables with a known value,
 * loops over fixed words. It stops at the first thing it does not know, and the normal checks decide about the rest.
 */

import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createLogger } from "../shared/logger.js";
import { isRmInProjectTmp } from "./bash-policy.js";
import { realpathNearestExisting } from "./utils.js";

const log = createLogger("enforcement");

type Part = { text: string } | { glob: string } | { name: string; quoted: boolean };
type Token =
  | { kind: "word"; parts: Part[]; start: number; end: number }
  /** `>` to a file: the next word is its name. `quiet` is a redirect to `/dev/null` or another descriptor. */
  | { kind: "op"; op: ";" | "&&" | "||" | "|" | "file" | "quiet" | "stop"; start: number; end: number };
type Word = Extract<Token, { kind: "word" }>;

export interface DeleteDisk {
  /** The real path of the nearest folder that exists, plus the rest. */
  realpath(path: string): string | null;
  /** What is in a folder. Null when it cannot be read or is no folder. */
  list(folder: string): { name: string; folder: boolean }[] | null;
  /** Output of `git`, or null when it fails. */
  git(args: string[], folder: string): string | null;
}

export interface ReadDeletesOptions {
  cwd: string;
  restrictedFolders: readonly string[];
  home?: string;
  cdpath?: string;
  disk?: DeleteDisk;
  /** Is this path in a temp folder, where everything may be deleted? */
  isScratch?: (path: string) => boolean;
}

export interface ReadDeletes {
  /** The command with `true` in place of each delete that loses no work. */
  command: string;
  /** Files that exist nowhere else and that the other deletes would remove. */
  unsaved: string[];
}

const PLAIN = /^[\w.@%+,:/-]+$/;
/** Names that change how the shell itself works. */
const SHELL_NAMES = /^(?:PATH|HOME|PWD|OLDPWD|IFS|ENV|CDPATH|GLOBIGNORE|SHELLOPTS|POSIXLY_CORRECT|(?:BASH|LD_|GIT_).*)$/;
/** Commands that change no variable, no folder of the shell, and no link. */
const HARMLESS = new Set([
  ":", "[", "cat", "date", "df", "diff", "du", "echo", "false", "grep", "head", "ls", "mkdir", "pwd", "rg", "rmdir",
  "sleep", "sort", "stat", "tail", "test", "true", "uniq", "wc",
]);
const HARMLESS_GIT = new Set(["branch", "diff", "fetch", "log", "ls-files", "rev-parse", "show", "status"]);
const FIND_WORDS = /^-(?:a|and|atime|ctime|delete|depth|empty|i?name|i?path|maxdepth|mindepth|mmin|mtime|newer|not|o|or|print|prune|size|type|xdev|\d+)$/;
const MAX_ENTRIES = 20_000;
const MAX_LOOP = 100;
/** The session waits for the check, so it asks when it takes longer. */
const MAX_MS = 3_000;
const STOP = Symbol("stop");

const defaultDisk: DeleteDisk = {
  realpath: realpathNearestExisting,
  list: (folder) => {
    try {
      return readdirSync(folder, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
    } catch {
      return null;
    }
  },
  git: (args, folder) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    try {
      return execFileSync("git", ["-c", "core.fsmonitor=false", "--literal-pathspecs", ...args], {
        cwd: folder, env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, encoding: "utf8", timeout: MAX_MS, maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  },
};

/** Splits the command. Ends with `stop` at the first character that can mean something else than text. */
function readTokens(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const op = (name: Extract<Token, { kind: "op" }>["op"], length: number) => {
    tokens.push({ kind: "op", op: name, start: at, end: at + length });
    at += length;
  };
  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };
  while (at < text.length) {
    const blank = match(/(?:[ \t]|\\\n)+/y) ?? match(/#[^\n]*/y);
    if (blank) { at += blank[0].length; continue; }
    const quiet = match(/[0-9&]?>>?[ \t]*(?:\/dev\/null|&[0-9])(?=[\s;|&]|$)/y);
    if (quiet) { op("quiet", quiet[0].length); continue; }
    const file = match(/[0-9&]?>>?(?![>&|(])/y);
    if (file) { op("file", file[0].length); continue; }
    const split = match(/&&|\|\|(?!\|)|\|(?![|&])|;(?!;)|\n/y);
    if (split) { op(split[0] === "\n" ? ";" : (split[0] as ";"), split[0].length); continue; }

    const word: Word = { kind: "word", parts: [], start: at, end: at };
    while (at < text.length && !/[\s;|&>]/.test(text[at]!)) {
      const single = match(/'([^']*)'/y);
      const name = match(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/y);
      const plain = match(/[^\s;|&<>(){}$`\\'"*?[\x00-\x1f\x7f]+/y);
      const glob = match(/[*?[]/y);
      const found = single ?? name ?? plain ?? glob;
      if (found) {
        word.parts.push(
          single ? { text: single[1]! } : name ? { name: (name[1] ?? name[2])!, quoted: false } : plain ? { text: plain[0] } : { glob: glob![0] },
        );
        at += found[0].length;
        continue;
      }
      const double = match(/"((?:[^"$`\\]|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*)"/y);
      if (!double) { op("stop", 1); return tokens; }
      word.parts.push({ text: "" });
      for (const piece of double[1]!.matchAll(/\$\{?(\w+)\}?|[^$]+/g)) {
        word.parts.push(piece[1] === undefined ? { text: piece[0] } : { name: piece[1], quoted: true });
      }
      at += double[0].length;
    }
    if (at === word.start) { op("stop", 1); return tokens; }
    word.end = at;
    tokens.push(word);
  }
  return tokens;
}

/** The word when it is only text, as in the name of a command. */
function literal(word: Word | undefined): string | null {
  if (!word) return null;
  // `[` is a command, not a pattern.
  if (word.parts.length === 1 && "glob" in word.parts[0]! && word.parts[0].glob === "[") return "[";
  return word.parts.every((part) => "text" in part) ? word.parts.map((part) => ("text" in part ? part.text : "")).join("") : null;
}

export function readDeletes(command: string, opts: ReadDeletesOptions): ReadDeletes {
  const unchanged = { command, unsaved: [] };
  if (!/\brm\b|\s-delete\b/.test(command)) return unchanged;
  // The shell would run its own function in place of the program.
  if (Object.keys(process.env).some((name) => /^BASH_(?:ENV$|FUNC_(?:rm|find|cd|true)%%)/.test(name))) return unchanged;
  const disk = opts.disk ?? defaultDisk;
  const deadline = Date.now() + MAX_MS;
  const home = opts.home ?? homedir();
  const project = disk.realpath(opts.cwd);
  // With a home folder as project, "ignored by Git" says nothing about what may go.
  const realHome = disk.realpath(home) ?? home;
  if (project === null || !relative(project, realHome).startsWith("..")) return unchanged;
  const isScratch = opts.isScratch ?? ((path: string) => isRmInProjectTmp(`rm -rf ${path}`, opts.cwd));
  const restricted = opts.restrictedFolders.flatMap((folder) => {
    const path = resolve(project, folder.replace(/^~(?=\/|$)/, () => home));
    return [path, disk.realpath(path) ?? path];
  });
  const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

  const tokens = readTokens(command);
  const vars = new Map([["HOME", home], ["PWD", opts.cwd], ["PROJECT_TMP_DIR", join(opts.cwd, ".pi", "tmp")]]);
  let cwd: string | null = project;
  /** Start of a delete to its end, and whether it is free every time it runs. */
  const deletes = new Map<number, { end: number; free: boolean }>();
  const unsaved = new Set<string>();
  /** Deletes in a pipeline that is not read to its end: its parts run at the same time. */
  const inOpenPipe = new Set<number>();

  /** The text of a word, or null when it is not known. */
  function expand(word: Word, options: { glob?: boolean } = {}): string | null {
    let out = "";
    for (const [index, part] of word.parts.entries()) {
      if ("glob" in part) {
        if (!options.glob) return null;
        out += part.glob;
      } else if ("name" in part) {
        const value = vars.get(part.name);
        if (value === undefined || (!part.quoted && !PLAIN.test(value))) return null;
        out += value;
      } else if (index === 0 && command[word.start] === "~") {
        if (!/^~(?:\/|$)/.test(part.text) || (part.text === "~" && word.parts.length > 1)) return null;
        out += home + part.text.slice(1);
      } else out += part.text;
    }
    return out;
  }

  /**
   * Git repositories below a folder. Null when there is too much to look at.
   * shortcut: a package in `node_modules` is only looked at itself, not its folders. Look deeper when somebody keeps a repository there.
   */
  function repositoriesIn(folder: string): { path: string; own: boolean }[] | null {
    const found: { path: string; own: boolean }[] = [];
    const open = [folder];
    let seen = 0;
    while (open.length > 0) {
      const at = open.pop()!;
      const entries = disk.list(at);
      if (entries === null) return null;
      const isPackage = /^(?:@[^/]+\/)?[^/@.][^/]*$/.test(at.split("/node_modules/").at(-1)!) && at.includes("/node_modules/");
      if (!isPackage) seen += entries.length;
      if (seen > MAX_ENTRIES || Date.now() > deadline) return null;
      const names = new Set(entries.map((entry) => entry.name));
      const git = entries.find((entry) => entry.name === ".git");
      if (git) found.push({ path: at, own: git.folder });
      if (names.has("HEAD") && names.has("objects") && names.has("refs")) found.push({ path: at, own: true });
      for (const entry of entries) {
        if (entry.folder && entry.name !== ".git" && (!isPackage || entry.name === "node_modules")) open.push(join(at, entry.name));
      }
    }
    return found;
  }

  /** Files that are only in `path`: changed, new, or commits on no branch. Null when that is not known. */
  function unsavedIn(path: string): string[] | null {
    const changed = (target: string, folder: string): string[] | null => {
      if (Date.now() > deadline) return null;
      const out = disk.git(
        ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none", "--", target], folder,
      );
      const tracked = disk.git(["ls-files", "-v", "-z", "--", target], folder);
      if (out === null || tracked === null) return null;
      // `assume-unchanged` (small letter) and `skip-worktree` (S): `status` says nothing about their changes.
      const hidden = tracked.split("\0").filter((line) => /^[a-zS] /.test(line)).map((line) => `${line.slice(2)} (Git does not look at it)`);
      return [...out.split("\0").filter(Boolean).map((line) => line.slice(3)), ...hidden];
    };
    let entry: { name: string; folder: boolean } | undefined;
    let at = project!;
    for (const step of relative(project!, path).split(sep)) {
      const entries = disk.list(at);
      if (entries === null) return null;
      entry = entries.find((e) => e.name === step);
      // Git would not find a name that only the file system takes for the same one.
      if (!entry) return entries.some((e) => e.name.normalize().toLowerCase() === step.normalize().toLowerCase()) ? null : [];
      at = join(at, step);
    }
    const all = changed(path, dirname(path));
    const repositories = entry?.folder ? repositoriesIn(path) : [];
    if (all === null || repositories === null) return null;
    // A new folder that is a repository is looked at below.
    const files = all.filter((file) => !repositories.some((r) => `${r.path}/`.endsWith(`/${file}`)));
    for (const repository of repositories) {
      const label = relative(project!, repository.path);
      if (repository.own) {
        files.push(`${label} (a repository of its own)`);
        continue;
      }
      const inside = changed(repository.path, repository.path);
      const commits = disk.git(["log", "--format=%h", "-n", "1", "HEAD", "--not", "--branches", "--tags", "--remotes"], repository.path);
      if (inside === null || commits === null) return null;
      files.push(...inside.map((file) => join(label, file)));
      if (commits.trim()) files.push(`${label} (commits on no branch)`);
    }
    return files;
  }

  function isFree(text: string, follow: boolean, isPattern = false): boolean {
    // A `~` that is still here was quoted: most likely a mistake.
    if (!text || /^~|(?:^|\/)\.\.(?:\/|$)|[\\\x00-\x1f]/.test(text) || (cwd === null && !isAbsolute(text))) return false;
    const path = resolve(cwd ?? "/", text);
    // With a slash at the end some systems follow the link.
    const followed = follow || text.endsWith("/");
    const parent = disk.realpath(dirname(path));
    const real = followed ? disk.realpath(path) : parent && join(parent, basename(path));
    if (!real || restricted.some((folder) => [path, real].some((p) => isInside(p, folder) || isInside(folder, p)))) return false;
    // What a pattern finds in a temp folder is as free as any name in it.
    const inside = isPattern ? join(path, "x") : path;
    const isTemp = PLAIN.test(inside) && isScratch(inside);
    // A project or home folder in `/tmp` is no temp folder.
    if (isInside(project!, real)) return false;
    if (!isInside(real, project!)) return isTemp && !isInside(real, realHome);
    const steps = relative(project!, real).toLowerCase().split(sep);
    if (isTemp && steps[0] === ".pi" && steps[1] === "tmp") return true;
    if (steps.some((step, i) => step === ".git" || (step === ".pi" && steps[i + 1] !== "tmp"))) return false;
    const files = unsavedIn(real);
    for (const file of files ?? []) unsaved.add(file);
    return files?.length === 0;
  }

  /** A path of a delete. `dir/*` counts as the whole `dir`. */
  function isTargetFree(word: Word, follow: boolean): boolean {
    const hasGlob = word.parts.some((part) => "glob" in part);
    const text = expand(word, { glob: true });
    if (text === null) return false;
    if (!hasGlob) return isFree(text, follow);
    const folder = text.slice(0, text.lastIndexOf("/") + 1);
    if (/[*?[]/.test(folder)) return false;
    return isFree(folder || ".", true, true);
  }

  function isDeleteFree(name: string, args: Word[]): boolean {
    if (name === "find") {
      const first = args.findIndex((word) => /^[-!]/.test(literal(word) ?? ""));
      const folders = args.slice(0, first);
      return folders.length > 0 && folders.every((word) => expand(word) !== null && isTargetFree(word, true));
    }
    const targets: Word[] = [];
    let onlyPaths = false;
    for (const word of args) {
      const text = expand(word, { glob: true });
      if (text === null) return false;
      if (!onlyPaths && text === "--") onlyPaths = true;
      else if (!onlyPaths && text.startsWith("-")) {
        if (!/^(?:-[rRfvd]+|--recursive|--force|--verbose|--dir)$/.test(text)) return false;
      } else targets.push(word);
    }
    // Every one is looked at, so the question names all files.
    return targets.length > 0 && targets.map((word) => isTargetFree(word, false)).every(Boolean);
  }

  /** Runs the statements from `at` in thought. Returns the index behind the last one, or behind `done`. */
  function runList(at: number, inLoop: boolean): number {
    type Separator = ";" | "&&" | "||" | "|";
    let before = ";" as Separator;
    /** Set only when the chain got this far. */
    let maybeVars = new Set<string>();
    let maybeCwd = false;
    const forget = () => {
      for (const name of maybeVars) vars.delete(name);
      maybeVars = new Set();
      if (maybeCwd) cwd = null;
      maybeCwd = false;
    };
    while (at < tokens.length) {
      const words: Word[] = [];
      let writesFile = false;
      const from = tokens[at]!;
      let next = at;
      for (; next < tokens.length; next++) {
        const token = tokens[next]!;
        if (token.kind === "word") words.push(token);
        else if (token.op === "file") {
          if (tokens[next + 1]?.kind !== "word") throw STOP;
          writesFile = true;
          next++;
        } else if (token.op === "stop") throw STOP;
        else if (token.op !== "quiet") break;
      }
      const separator = tokens[next];
      const after: Separator = separator?.kind === "op" ? (separator.op as Separator) : ";";
      const inPipe = before === "|" || after === "|";

      // A line break behind `&&` does not end the chain.
      if (words.length === 0 && next === at && before !== ";" && command[from.start] === "\n") { at++; continue; }
      const first = literal(words[0]);
      if (first === "for") {
        if (before !== ";") throw STOP;
        at = runLoop(at);
        if (tokens[at] !== undefined && (tokens[at] as { op?: string }).op !== ";") throw STOP;
        forget();
        before = ";";
        at++;
        continue;
      }
      if (first === "done" && inLoop && words.length === 1 && next === at + 1) {
        if (before !== ";") throw STOP;
        forget();
        return next;
      }
      if (words.length > 0) runStatement(words, { start: from.start, end: tokens[next - 1]!.end, writesFile });
      else if (next > at || after !== ";") throw STOP;

      if (after === "||" || after === ";") forget();
      if (after !== "|") inOpenPipe.clear();
      before = after;
      at = next + 1;

      function runStatement(all: Word[], span: { start: number; end: number; writesFile: boolean }): void {
        const assigned = all.map((word) => ("text" in word.parts[0]! && command[word.start] !== "'" && command[word.start] !== '"'
          ? /^([A-Za-z_]\w*)=/.exec(word.parts[0].text)?.[1] : undefined));
        if (assigned[0] !== undefined) {
          if (inPipe || assigned.some((name) => name === undefined || SHELL_NAMES.test(name))) throw STOP;
          for (const [i, word] of all.entries()) {
            const name = assigned[i]!;
            const head = (word.parts[0] as { text: string }).text.slice(name.length + 1);
            const value = expand({ ...word, start: word.start + name.length + 1, parts: [{ text: head }, ...word.parts.slice(1)] });
            if (value === null || before === "||") vars.delete(name);
            else vars.set(name, value);
            if (before === "&&") maybeVars.add(name);
          }
          return;
        }
        let rest = all;
        if (literal(rest[0]) === "rtk") rest = rest.slice(literal(rest[1]) === "proxy" ? 2 : 1);
        const name = literal(rest[0])?.replace(/^(?:\/usr)?\/bin\/(?=rm$)/, "");
        const args = rest.slice(1);
        const texts = args.map((word) => expand(word));
        if (name === "cd") {
          if (inPipe) throw STOP;
          const target = texts.length === 1 ? texts[0] : null;
          const known = target && !/(?:^|\/)\.\.(?:\/|$)|^-/.test(target) && (isAbsolute(target) || (cwd !== null && (!opts.cdpath || target.startsWith("./"))));
          const folder = known ? disk.realpath(resolve(cwd ?? "/", target)) : null;
          vars.delete("PWD");
          cwd = folder !== null && before !== "||" && disk.list(folder) !== null ? folder : null;
          // Only what follows behind `&&` runs in that folder for certain.
          maybeCwd = true;
          return;
        }
        if (name === "find" && !texts.every((text) => text !== null && (!/^-/.test(text) || FIND_WORDS.test(text)))) throw STOP;
        if (name === "rm" || (name === "find" && texts.includes("-delete"))) {
          const free = !span.writesFile && isDeleteFree(name, args);
          const old = deletes.get(span.start);
          deletes.set(span.start, { end: span.end, free: free && (old?.free ?? true) });
          if (inPipe) inOpenPipe.add(span.start);
          return;
        }
        if (name === "find") return;
        if (name === "set" && texts.every((text) => text !== null && /^(?:[-+][euxo]+|pipefail)$/.test(text))) return;
        if (name === "printf" && texts.length > 0 && texts[0] !== null && !texts[0]!.startsWith("-")) return;
        if (name === "git") {
          const sub = texts[0] === "-C" ? texts.slice(2) : texts;
          if (HARMLESS_GIT.has(sub[0] ?? "") || (sub[0] === "worktree" && /^(?:list|prune|remove)$/.test(sub[1] ?? ""))) return;
        }
        if (name === undefined || !HARMLESS.has(name)) throw STOP;
      }
    }
    if (inLoop) throw STOP;
    forget();
    return at;
  }

  /** `for name in words; do …; done`. Returns the index behind `done`. */
  function runLoop(at: number): number {
    const start = tokens[at]!.start;
    try {
      const name = literal(tokens[at + 1] as Word | undefined);
      if (tokens[at + 1]?.kind !== "word" || !name || !/^[A-Za-z_]\w*$/.test(name) || SHELL_NAMES.test(name)) throw STOP;
      if (tokens[at + 2]?.kind !== "word" || literal(tokens[at + 2] as Word) !== "in") throw STOP;
      const values: string[] = [];
      let next = at + 3;
      for (; tokens[next]?.kind === "word"; next++) {
        const value = expand(tokens[next] as Word);
        if (value === null) throw STOP;
        values.push(value);
      }
      while ((tokens[next] as { op?: string } | undefined)?.op === ";") next++;
      const body = tokens[next];
      if (values.length === 0 || values.length > MAX_LOOP || body?.kind !== "word" || literal(body) !== "do") throw STOP;
      let end = next;
      // `do` and the first command are one statement: the command starts behind `do`.
      for (const value of values) {
        vars.set(name, value);
        end = runList(next + 1, true);
      }
      return end;
    } catch (error) {
      for (const key of deletes.keys()) if (key >= start) deletes.delete(key);
      throw error;
    }
  }

  try {
    runList(0, false);
  } catch (error) {
    if (error !== STOP) throw error;
    for (const start of inOpenPipe) deletes.delete(start);
  }

  let out = "";
  let from = 0;
  let count = 0;
  for (const [start, { end, free }] of [...deletes].sort((a, b) => a[0] - b[0])) {
    if (!free) continue;
    out += `${command.slice(from, start)}true`;
    from = end;
    count++;
  }
  if (count > 0) log.info("project_deletes_without_question", { count });
  return { command: out + command.slice(from), unsaved: [...unsaved] };
}
