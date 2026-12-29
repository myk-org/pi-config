/**
 * Finds writes to a protected file in Python and JavaScript code that a bash command runs.
 *
 * It reads the code as text: which path a writing call gets, through variables, parameters and joined strings. Text that
 * only mentions the file, and code that only reads it, is no write. It cannot see a name built at run time, `eval`, a
 * renamed function, or a script that is already on disk.
 */

export type CodeLanguage = "python" | "js";

export interface CodeWriteCheck {
  /** Matches the protected file in a path. */
  target: RegExp;
  /** `sys.argv` / `process.argv` has the file. */
  argvHasTarget?: boolean;
  /** The environment has the file. */
  envHasTarget?: boolean;
  /** Decides about a shell command that the code starts. */
  shellWrites: (command: string) => boolean;
}

/** A string literal in the masked code. Control characters of the source are removed first, so nothing can imitate it. */
const LITERAL = /\u0001(\d+)\u0002/g;
const LITERAL_OR_NAME = /\u0001(\d+)\u0002|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;

/** Calls that write to, replace or remove a path, with the positions of the paths they change. */
const PATH_CALLS: ReadonlyArray<readonly [RegExp, readonly number[]]> = [
  [
    /(?<![\w$])(?:writeFile|appendFile|createWriteStream|truncate|unlink|outputFile|outputJson|writeJson|writeTextFile)(?:Sync)?\s*\(|(?<![\w$])Bun\.write\s*\(/g,
    [0],
  ],
  [/(?<![\w$])(?:os|shutil|fs\w*|promises|Deno)\.(?:remove|rm)(?:Sync)?\s*\(|(?<![\w$.])rm(?:Sync)?\s*\(/g, [0]],
  [/(?<![\w$])(?:os\.replace|os\.renames|shutil\.move|rename(?:Sync)?|moveSync)\s*\(/g, [0, 1]],
  [
    /(?<![\w$])(?:shutil\.copy|shutil\.copy2|copyfile|copyFile|copyFileSync|cp|cpSync|copySync|symlink|symlinkSync|link|linkSync|urlretrieve)\s*\(/g,
    [1],
  ],
];
const OPEN_CALL = /(?<![\w$])open(?:Sync)?\s*\(/g;
/** Methods of a path object. `replace` with two arguments is the one of a string. */
const PATH_METHOD = /\.(write_text|write_bytes|unlink|touch|rename|replace|symlink_to|hardlink_to|open)\s*\(/g;
const PROGRAM_CALL =
  /(?<![\w$])(?:system|popen|Popen|run|call|check_call|check_output|getoutput|getstatusoutput|exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|execv\w*|execl\w*)\s*\(/g;
/** What such a call gives is the content of a file or another path, not the path itself. */
const NOT_THE_PATH =
  /\.parents?(?!\w)|(?:\.read\w*|\bread(?:File|Text|JSON)\w*|\bjson\.loads?|\bJSON\.parse|\bdirname)\s*\(/g;
const READ_MODE = /^(?:r[bts]*|rU)$/;
/** `join(`, `Path(` … before the first part of a path. */
const PATH_BUILDER = /^(?:(?:await\s+)?(?:[\w$]+\.)*(?:join|resolve|realpath(?:Sync)?|Path|str)\s*\(\s*)*/;
/** Only folders with a new random name: a fixed one such as `/tmp/x` can already be a link. */
const MAKES_TEMP_FOLDER = /^(?:await\s+)?(?:[\w$]+\.)*(?:mkdtemp(?:Sync)?|TemporaryDirectory|makeTempDir)\s*\(/;
const MAKES_LINK = /(?<!un)link|(?<![\w-])ln(?![\w-])/i;

function maskStrings(source: string, language: CodeLanguage): { code: string; values: string[] } {
  const text = source.replace(/[\u0001\u0002]/g, "");
  const values: string[] = [];
  let code = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const two = text.slice(i, i + 2);
    if (language === "python" ? ch === "#" : two === "//") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (language === "js" && two === "/*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      code += " ";
      continue;
    }
    // A regular expression can have quotes that open no string.
    if (language === "js" && ch === "/" && /(?:^|[(,=:[!&|?{};\n]|\breturn)\s*$/.test(code.slice(-20))) {
      const regex = /^\/(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/\w*/.exec(text.slice(i, i + 2000));
      if (regex) {
        i += regex[0].length;
        code += " 0 ";
        continue;
      }
    }
    if (ch !== "'" && ch !== '"' && !(language === "js" && ch === "`")) {
      code += ch;
      i++;
      continue;
    }
    if (language === "python") {
      const prefix = /(?<![\w$])[rbfuRBFU]{1,2}$/.exec(text.slice(Math.max(0, i - 3), i));
      if (prefix) code = code.slice(0, -prefix[0].length);
    }
    const quote = language === "python" && text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
    const multiline = quote.length === 3 || quote === "`";
    let end = i + quote.length;
    let braces = 0;
    while (end < text.length && (braces > 0 || !text.startsWith(quote, end)) && (multiline || text[end] !== "\n")) {
      if (text[end] === "\\") end++;
      else if (quote === "`" && text.startsWith("${", end)) braces++;
      else if (braces > 0 && text[end] === "}") braces--;
      end++;
    }
    code += `\u0001${values.length}\u0002`;
    values.push(text.slice(i + quote.length, end).replace(/\\(["'\\/`])/g, "$1"));
    i = text.startsWith(quote, end) ? end + quote.length : end;
  }
  // "a" "b" and "a" + "b" are one string.
  for (let before = ""; before !== code; ) {
    before = code;
    code = code.replace(/\u0001(\d+)\u0002[ \t]*(?:\+\s*)?\u0001(\d+)\u0002/g, (_all, a, b) => {
      values.push(values[Number(a)]! + values[Number(b)]!);
      return `\u0001${values.length - 1}\u0002`;
    });
  }
  return { code, values };
}

/** The text from `start` to the end of the statement, list item or bracket it is in. */
function expressionAt(code: string, start: number, stopAtComma = false): string {
  let depth = 0;
  let i = start;
  for (; i < code.length; i++) {
    const ch = code[i]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth < 0) break;
    else if (depth === 0 && (ch === ";" || ch === "\n" || (stopAtComma && ch === ","))) break;
  }
  return code.slice(start, i);
}

/** The arguments of a call. `start` is behind its opening bracket. */
function argumentsAt(code: string, start: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = start;
  let i = start;
  for (; i < code.length; i++) {
    const ch = code[i]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth < 0) break;
    else if (ch === "," && depth === 0) {
      args.push(code.slice(from, i).trim());
      from = i + 1;
    }
  }
  const last = code.slice(from, i).trim();
  if (last) args.push(last);
  return args;
}

/** What stands before the dot at `end`, for example `(Path(x) / "y")`. */
function receiverBefore(code: string, end: number): string {
  let i = end;
  while (i > 0) {
    const ch = code[i - 1]!;
    if (")]".includes(ch)) {
      let depth = 0;
      do {
        i--;
        if (")]".includes(code[i]!)) depth++;
        else if ("([".includes(code[i]!)) depth--;
      } while (i > 0 && depth > 0);
    } else if (/[\w$.\u0001\u0002]/.test(ch)) i--;
    else break;
  }
  return code.slice(i, end);
}

/** The position behind the bracket that closes the call whose arguments begin at `start`. */
function endOfCall(code: string, start: number): number {
  let i = start;
  for (let depth = 1; i < code.length && depth > 0; i++) {
    if ("([{".includes(code[i]!)) depth++;
    else if (")]}".includes(code[i]!)) depth--;
  }
  return i;
}

/** `expression` without the parts that are the content of a file or a parent folder: `Path("a/b").parent / "c"` has only `c`. */
function withoutOtherValues(expression: string): string {
  let out = "";
  let from = 0;
  for (const match of expression.matchAll(NOT_THE_PATH)) {
    if (match.index < from) continue;
    out += expression.slice(from, match.index);
    out = `${out.slice(0, out.length - receiverBefore(out, out.length).length)} 0`;
    from = match.index + match[0].length;
    if (match[0].endsWith("(")) from = endOfCall(expression, from);
  }
  return out + expression.slice(from);
}

const quoteForShell = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export function codeWritesTarget(source: string, language: CodeLanguage, check: CodeWriteCheck): boolean {
  const { code, values } = maskStrings(source, language);
  /** Names that can hold the path. */
  const holders = new Set<string>();
  const expressions = new Map<string, string>();

  /** Names of new temporary folders and paths in them: a file there is not the protected one. */
  const scratch = new Set<string>();
  const makesLink = MAKES_LINK.test(source);
  const isScratch = (expression: string): boolean => {
    if (makesLink || argumentsAt(expression, 0).length > 1) return false;
    const first = expression.trim().replace(PATH_BUILDER, "");
    const call = MAKES_TEMP_FOLDER.exec(first);
    let rest: string;
    if (call) rest = first.slice(endOfCall(first, call[0].length));
    else {
      const start = /^(?:\u0001(\d+)\u0002|[A-Za-z_$][\w$]*)/.exec(first);
      if (!start) return false;
      // f"{folder}/name" and `${folder}/name`
      const text = start[1] === undefined ? undefined : /^\$?\{\s*([\w$]+)\s*\}([^{}]*)$/.exec(values[Number(start[1])]!);
      if (text === null || text?.[2]!.includes("..") || !scratch.has(text?.[1] ?? start[0])) return false;
      rest = first.slice(start[0].length);
    }
    // Only plain names may follow: an absolute path, `..` or a value that is not known can lead out of the folder.
    const parts = /\s*(?:\)|,(?=\s*\))|(\+|[,/]|\.joinpath\s*\()\s*\u0001(\d+)\u0002)/y;
    let end = 0;
    for (let part = parts.exec(rest); part; part = parts.exec(rest)) {
      end = parts.lastIndex;
      const value = part[2] === undefined ? "" : values[Number(part[2])]!;
      if (/\.\.|[{}\\]/.test(value) || (part[1] !== "+" && value.startsWith("/"))) return false;
    }
    return rest.slice(end).trim() === "";
  };

  const isPath = (whole: string): boolean => {
    if (isScratch(whole)) return false;
    const expression = withoutOtherValues(whole);
    for (const [, index] of expression.matchAll(LITERAL)) {
      const value = values[Number(index)]!;
      if (!value.includes("\n") && check.target.test(value)) return true;
      // f"{folder}/{name}" and `${folder}/${name}`
      for (const [, name] of value.matchAll(/\{\s*([A-Za-z_$][\w$]*)/g)) if (holders.has(name!)) return true;
    }
    for (const [name] of expression.matchAll(LITERAL_OR_NAME)) {
      if (holders.has(name) || holders.has(name.split(".")[0]!)) return true;
    }
    return (
      (check.argvHasTarget === true && /\b(?:sys|process|Bun)\.argv\b|\bDeno\.args\b/.test(expression)) ||
      (check.envHasTarget === true && /\bos\.(?:environ|getenv)\b|\b(?:process|Bun|Deno)\.env\b/.test(expression))
    );
  };

  const assignments: Array<{ names: string[]; value: string }> = [];
  const nameList = String.raw`([A-Za-z_$][\w$.]*(?:\s*,\s*[A-Za-z_$][\w$.]*){0,20})`;
  const assignment = new RegExp(
    String.raw`(?<![\w$.])(?:(?:const|let|var)\s+)?[[{(]?\s*${nameList}\s*[\]})]?\s*(?::\s*[\w$.[\]| ]+)?(?::=|(?<![=!<>+*/%&|^-])=(?![=>]))\s*`,
    "g",
  );
  let depth = 0;
  let counted = 0;
  for (const match of code.matchAll(assignment)) {
    for (; counted < match.index; counted++) {
      if ("([".includes(code[counted]!)) depth++;
      else if (")]".includes(code[counted]!)) depth--;
    }
    const names = match[1]!.split(/\s*,\s*/);
    // A single name in brackets is a keyword argument: its value ends at the comma.
    const start = match.index + match[0].length;
    const value = expressionAt(code, start, names.length === 1);
    // `a, b = "x", "y"` gives each name its own value; `f(a, b="y", c)` looks similar but is a call.
    const isStatement =
      /^(?:const|let|var)\s/.test(match[0]) ||
      (depth === 0 && !(match[0].startsWith("(") && /[\w$)\]]\s*$/.test(code.slice(Math.max(0, match.index - 20), match.index))));
    if (names.length > 1 && isStatement && !/[)\]}]/.test(code[start + value.length] ?? "")) {
      const list = value.trim();
      const inner = /^[[(]/.test(list) ? argumentsAt(list, 1) : argumentsAt(list, 0);
      if (inner.length === names.length && !inner.some((item) => /^(?:\.\.\.|\*)/.test(item))) {
        for (const [i, name] of names.entries()) {
          assignments.push({ names: [name], value: inner[i]! });
          expressions.set(name, inner[i]!);
        }
        continue;
      }
    }
    assignments.push({ names, value });
    if (names.length === 1) expressions.set(names[0]!, value);
  }
  for (const match of code.matchAll(
    new RegExp(String.raw`\bfor\s*(?:await\s*)?\(?\s*(?:(?:const|let|var)\s+)?[[(]?\s*${nameList}\s*[\])]?\s+(?:in|of)\s+`, "g"),
  )) {
    assignments.push({ names: match[1]!.split(/\s*,\s*/), value: expressionAt(code, match.index + match[0].length).split(/:\s*$/)[0]! });
  }
  for (const match of code.matchAll(/\bwith\s+([^\n]{1,300}?)\s+as\s+([A-Za-z_]\w*)/g)) {
    assignments.push({ names: [match[2]!], value: match[1]! });
  }
  for (const match of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*[+/]=\s*/g)) {
    assignments.push({ names: [match[1]!], value: expressionAt(code, match.index + match[0].length) });
  }
  // A call gives its arguments to the parameters.
  for (const match of code.matchAll(
    /\b(?:def|function)\s+([\w$]+)\s*\(|(?<![\w$.])(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\s*)?\((?=[^()]*\)\s*(?:=>|\{))/g,
  )) {
    const name = (match[1] ?? match[2])!;
    const parameters = argumentsAt(code, match.index + match[0].length).map((parameter) => /^\*{0,2}([\w$]+)/.exec(parameter)?.[1] ?? "");
    const callsOfIt = new RegExp(String.raw`(?<!\b(?:def|function)\s+)(?<![\w$.])${name.replace(/\$/g, "\\$&")}\s*\(`, "g");
    for (const call of code.matchAll(callsOfIt)) {
      for (const [i, value] of argumentsAt(code, call.index + call[0].length).entries()) {
        if (parameters[i]) assignments.push({ names: [parameters[i]!], value });
      }
    }
  }
  const valuesOf = new Map<string, string[]>();
  for (const { names, value } of assignments) {
    for (const name of names) valuesOf.set(name, [...(valuesOf.get(name) ?? []), names.length === 1 ? value : ""]);
  }
  for (let before = -1; before !== scratch.size; ) {
    before = scratch.size;
    for (const [name, given] of valuesOf) if (given.every(isScratch)) scratch.add(name);
  }
  for (let before = -1; before !== holders.size; ) {
    before = holders.size;
    for (const { names, value } of assignments) {
      if (isPath(value)) for (const name of names) holders.add(name);
    }
  }

  const isWritingMode = (args: string[], position: number): boolean => {
    const named = args.find((arg) => /^mode\s*=/.test(arg))?.replace(/^mode\s*=\s*/, "");
    const mode = named ?? (args[position] && !/^\w+\s*=(?!=)/.test(args[position]!) ? args[position]! : undefined);
    if (mode === undefined || /^(?:os\.)?O_RDONLY$/.test(mode)) return false;
    const literal = /^\u0001(\d+)\u0002$/.exec(mode);
    return !literal || !READ_MODE.test(values[Number(literal[1])]!);
  };

  for (const [call, positions] of PATH_CALLS) {
    for (const match of code.matchAll(call)) {
      const args = argumentsAt(code, match.index + match[0].length);
      if (positions.some((position) => args[position] !== undefined && isPath(args[position]!))) return true;
    }
  }
  for (const match of code.matchAll(OPEN_CALL)) {
    const args = argumentsAt(code, match.index + match[0].length);
    if (args[0] && isPath(args[0]) && isWritingMode(args, 1)) return true;
  }
  for (const match of code.matchAll(PATH_METHOD)) {
    const method = match[1]!;
    const args = argumentsAt(code, match.index + match[0].length);
    if (method === "replace" && (language === "js" || args.length !== 1)) continue;
    if (method === "open" && !isWritingMode(args, 0)) continue;
    if (isPath(receiverBefore(code, match.index))) return true;
    if ((method === "rename" || method === "replace") && args[0] && isPath(args[0])) return true;
  }

  /** The words of a command line, with `x` for what is not known. */
  const wordsOf = (expression: string, depth: number): string[] => {
    const words: string[] = [];
    for (const part of expression.replace(/\{[^{}]*\}/g, " ").split(/[,[\]()\n]/)) {
      const item = part.trim();
      if (!item || (/^\w+\s*=(?!=)/.test(item) && !/^(?:args|cmd|command)\s*=/.test(item))) continue;
      let word = "";
      for (const match of item.replace(/^\w+\s*=\s*/, "").matchAll(LITERAL_OR_NAME)) {
        const known = match[1] === undefined && depth < 4 ? expressions.get(match[0]) : undefined;
        if (match[1] !== undefined) {
          word += values[Number(match[1])]!.replace(/\$?\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (all, name) => {
            const inner = expressions.get(name);
            return inner === undefined || depth >= 4 ? all : wordsOf(inner, depth + 1).join(" ");
          });
        } else if (known !== undefined) {
          const inner = wordsOf(known, depth + 1);
          if (inner.length > 1 && item === match[0]) words.push(...inner.slice(0, -1));
          word += inner.at(-1) ?? "x";
        } else word += "x";
      }
      words.push(word || "x");
    }
    return words;
  };
  for (const match of code.matchAll(PROGRAM_CALL)) {
    const args = argumentsAt(code, match.index + match[0].length);
    if (language === "python" && args.some((arg) => /^shell\s*=\s*(?:True|1)$/.test(arg))) {
      const given = args.find((arg) => /^args\s*=/.test(arg))?.replace(/^args\s*=\s*/, "") ?? args[0]!;
      if (/^[[(]/.test(expressions.get(given)?.trim() ?? given)) {
        // The shell runs only the first item; the others are its `$0`, `$1` …
        const [command = "", ...rest] = wordsOf(given, 0);
        const filled = command.replace(/\$\{?([\d@*])\}?/g, (_use, which) =>
          /\d/.test(which) ? (rest[Number(which)] ?? "") : rest.slice(1).join(" "),
        );
        if (check.shellWrites(filled)) return true;
        continue;
      }
    }
    const words = args.flatMap((arg) => wordsOf(arg, 0));
    // One string can be a whole command line; several are its words.
    if (words.some((word) => check.shellWrites(word)) || check.shellWrites(words.map(quoteForShell).join(" "))) return true;
  }
  return false;
}
