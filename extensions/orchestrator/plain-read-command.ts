/**
 * Commands that only read inside the project, for which no decision model is needed.
 *
 * Every rule here is an allowlist over literal text: nothing is expanded, no path leaves the project, and each
 * command can only print. Anything else is "not plain", which only means that the normal checks decide.
 */

import { basename } from "node:path";
import { splitBashStatementsForClassification, tokenize } from "./bash-policy.js";

const READERS = new Set([
  "basename", "cat", "cmp", "cut", "df", "diff", "dirname", "du", "echo", "egrep", "false", "fgrep", "grep", "head",
  "jq", "ls", "nl", "printf", "pwd", "rg", "stat", "tail", "test", "tr", "true", "wc", "which",
]);
const GIT_READERS = new Set([
  "blame", "cat-file", "describe", "diff", "log", "ls-files", "ls-tree", "merge-base", "rev-list", "rev-parse",
  "shortlog", "show", "status",
]);
/** Options of the commands above that start a program, write a file, or take the paths to read from a file. */
const ACTIVE_OPTIONS = [
  "check", "compress-program", "ext-diff", "files0-from", "filters", "hostname-bin", "output", "pre", "textconv",
];
const FIND_ACTIONS_RE = /^-(?:exec|ok|delete|fprint|fls|files0)/;

/** Long options may be shortened (`--filt`), so the start of an active one counts too. */
function isActiveOption(arg: string): boolean {
  const name = /^--([\w-]+)/.exec(arg)?.[1];
  return name ? ACTIVE_OPTIONS.some((option) => option.startsWith(name)) : arg.startsWith("-O");
}

function isPlainStatement(words: string[]): boolean {
  const [command = "", ...args] = words[0] === "rtk" ? words.slice(1) : words;
  if (args.some(isActiveOption)) return false;
  // `-c` reads the paths to open from a file.
  if (/^(?:md5|sha256)sum$/.test(command)) return !args.some((arg) => arg.startsWith("-"));
  if (READERS.has(command)) return true;
  if (command === "git") return GIT_READERS.has(args[0] ?? "") || args.join(" ") === "branch --show-current";
  // Without a folder, or with `-`, it goes somewhere the text does not say.
  if (command === "cd") return args.length === 1 && /^[\w.]/.test(args[0]!);
  if (command === "sed") return args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1] ?? "") && !args.slice(2).some((arg) => arg.startsWith("-"));
  if (command === "sort") return !args.some((arg) => /^-(?:[a-zA-Z]*o|-)/.test(arg));
  if (command === "find") return !args.some((arg) => FIND_ACTIONS_RE.test(arg));
  return false;
}

/** Could the command follow one of these links? Without a wildcard it has to name the link or ask to follow links. */
function mayFollowLink(unquoted: string, text: string, links: readonly string[]): boolean {
  if (links.length === 0) return false;
  return /[*?[\]]/.test(unquoted) || /\s-(?:-(?:follow|dereference)|\w*[LRH])/.test(text) || links.some((link) => text.includes(basename(link)));
}

/**
 * Does the command only read inside `root`, with nothing in it that the shell expands?
 * `links` are the links in the project that lead out of it.
 */
export function isPlainReadCommand(command: string, root: string, links: readonly string[] = []): boolean {
  const text = command
    .replace(/\d?>\s*\/dev\/null(?=$|[\s;|&])|\d>&\d(?=$|[\s;|&])/g, " ")
    .split(root)
    .reduce((before, after) => before + (/^\/?(?:$|[\s"';|&])|^\/[^/]/.test(after) ? "." : root) + after);
  // An absolute path, a parent folder, or a path that is glued to an option (`-f/etc/passwd`).
  if (/\.\.|(?:^|[\s"'=:,])\/|(?:^|\s)["']?-\w+\/|(?:^|[\s"'=:])~/.test(text)) return false;
  const unquoted = text.replace(/'[^']*'|"[^"$`\\]*"/g, " q ");
  if (/[$`\\<>(){}'"]|(?<!&)&(?!&)/.test(unquoted)) return false;
  if (mayFollowLink(unquoted, text, links)) return false;
  const statements = splitBashStatementsForClassification(text);
  return statements.length > 0 && statements.every((statement) => isPlainStatement(tokenize(statement)));
}
