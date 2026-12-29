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
  /\.read\w*\s*\(|\bread(?:File|Text|JSON)\w*\s*\(|\bjson\.loads?\s*\(|\bJSON\.parse\s*\(|\.parents?\b|\bdirname\s*\(/;
const READ_MODE = /^(?:r[bts]*|rU)$/;
/** `join(`, `Path(` … before the first part of a path. */
const PATH_BUILDER = /^(?:(?:await\s+)?[\w$.]*(?:join|resolve|realpath\w*|Path|str)\s*\(\s*)*/;
const MAKES_TEMP_FOLDER = /^(?:await\s+)?[\w$.]*(?:mkdtemp(?:Sync)?|tmpdir|gettempdir|TemporaryDirectory|makeTempDir)\s*\(/;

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

const quoteForShell = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export function codeWritesTarget(source: string, language: CodeLanguage, check: CodeWriteCheck): boolean {
  const { code, values } = maskStrings(source, language);
  /** Names that can hold the path. */
  const holders = new Set<string>();
  const expressions = new Map<string, string>();

  /** Names of new temporary folders and paths in them: a file there is not the protected one. */
  const scratch = new Set<string>();
  const isScratch = (expression: string): boolean => {
    const literals = [...expression.matchAll(LITERAL)].map((match) => values[Number(match[1])]!);
    if (literals.some((value) => value.includes("..")) || /\?|\|\||\b(?:or|else)\b/.test(expression)) return false;
    if (argumentsAt(expression, 0).length > 1) return false;
    const first = expression.trim().replace(PATH_BUILDER, "");
    if (MAKES_TEMP_FOLDER.test(first)) return true;
    if (first.startsWith("\u0001") && /^\/tmp\/[\w-]/.test(literals[0] ?? "")) return true;
    const name = first.startsWith("\u0001")
      ? /^\$?\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(literals[0] ?? "")?.[1]
      : /^[A-Za-z_$][\w$]*/.exec(first)?.[0];
    return name !== undefined && scratch.has(name);
  };

  const isPath = (expression: string): boolean => {
    if (isScratch(expression)) return false;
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
  for (const match of code.matchAll(assignment)) {
    const names = match[1]!.split(/\s*,\s*/);
    // A single name in brackets is a keyword argument: its value ends at the comma.
    const value = expressionAt(code, match.index + match[0].length, names.length === 1);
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
      if (!NOT_THE_PATH.test(value) && isPath(value)) for (const name of names) holders.add(name);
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
    if (method === "replace" && args.length !== 1) continue;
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
    const words = argumentsAt(code, match.index + match[0].length).flatMap((arg) => wordsOf(arg, 0));
    // One string can be a whole command line; several are its words.
    if (words.some((word) => check.shellWrites(word)) || check.shellWrites(words.map(quoteForShell).join(" "))) return true;
  }
  return false;
}
