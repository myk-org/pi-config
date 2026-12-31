/**
 * Commands that only read, for which no decision model is needed.
 *
 * Every rule here is an allowlist over literal text: nothing is expanded, and each command can only print. Anything else is "not plain", which only means that the normal checks decide.
 */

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
  if (command === "cd") return args.length === 1 && /^[\w./~]/.test(args[0]!);
  if (command === "sed") return args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1] ?? "") && !args.slice(2).some((arg) => arg.startsWith("-"));
  if (command === "sort") return !args.some((arg) => /^-(?:[a-zA-Z]*o|-)/.test(arg));
  if (command === "find") return !args.some((arg) => FIND_ACTIONS_RE.test(arg));
  return false;
}

/** Does the command only read, with nothing in it that the shell expands? */
export function isPlainReadCommand(command: string): boolean {
  const text = command.replace(/\d?>\s*\/dev\/null(?=$|[\s;|&])|\d>&\d(?=$|[\s;|&])/g, " ");
  const unquoted = text.replace(/'[^']*'|"[^"$`\\]*"/g, " q ");
  if (/[$`\\<>(){}'"]|(?<!&)&(?!&)/.test(unquoted)) return false;
  const statements = splitBashStatementsForClassification(text);
  return statements.length > 0 && statements.every((statement) => isPlainStatement(tokenize(statement)));
}
