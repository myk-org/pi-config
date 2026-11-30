#!/usr/bin/env node
/**
 * Zero-dependency static test-isolation checker (issue #1627).
 *
 * Scans unit test files across `tests/node/`, `tests/python/`, and
 * `packages/*\/tests?/` (or explicit CLI file paths passed by pre-commit)
 * using pure Node built-ins only (`node:fs`, `node:path`, `node:url`) so it
 * executes in <1s offline with zero `node_modules` dependencies.
 *
 * Enforced rules:
 *   1. `hardcoded-home-path`: literal `/home/<user>`, `/Users/<user>`, or
 *      `~/.pi`, `~/.config`, `~/.gitconfig`, `~/.qodo`, `~/.ssh` in filesystem
 *      or environment operations.
 *   2. `direct-home-io`: `homedir()` / `os.homedir()` / `Path.home()` /
 *      `os.path.expanduser("~")` used directly in write/delete/mkdir/unlink/open
 *      calls, or `setGlobalSessionId(...)` without `HOME` isolation.
 *   3. `unisolated-child-home`: `{ ...process.env, HOME: ... }` (or Python
 *      `{**os.environ, "HOME": ...}`) overriding `HOME` without
 *      `isolatedChildEnv(...)` or also isolating `XDG_CONFIG_HOME` / `GIT_CONFIG_*`.
 *   4. `unisolated-git-subprocess`: `execFileSync("git", ...)` / `spawnSync("git", ...)`
 *      / `spawn("git", ...)` / `execSync("git ...")` in Node tests without
 *      `isolatedGitEnv` / `isolatedChildEnv` / `GIT_CONFIG_GLOBAL`.
 *   5. `real-repo-write`: writing or creating fixtures directly under
 *      `process.cwd()/.pi/` or `REPO_ROOT / ...` instead of `makeTempDir(...)` / `tmp_path`.
 *   6. `unisolated-coms-dir`: writing `.pi/pi-config-settings.json` with
 *      `coms_dir` without clearing `PI_COMS_CONTAINER_NAME` / using `withIsolatedComsEnv`.
 *
 * Escape hatch (audited, non-empty reason required):
 *   JS/TS:  // test-isolation-ok: <reason>
 *   Python: # test-isolation-ok: <reason>
 *
 * Usage:
 *   node scripts/check-test-isolation.mjs [--root <dir>] [file ...]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../extensions/shared/install-logger.mjs";

const log = createLogger("check-test-isolation");

export const RULES = Object.freeze({
  HARDCODED_HOME_PATH: "hardcoded-home-path",
  DIRECT_HOME_IO: "direct-home-io",
  UNISOLATED_CHILD_HOME: "unisolated-child-home",
  UNISOLATED_GIT_SUBPROCESS: "unisolated-git-subprocess",
  REAL_REPO_WRITE: "real-repo-write",
  UNISOLATED_COMS_DIR: "unisolated-coms-dir",
  INVALID_ESCAPE_HATCH: "invalid-escape-hatch",
});

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".pi",
  "__pycache__",
  ".venv",
  ".tox",
  ".pytest_cache",
]);

const JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const PY_EXTENSIONS = new Set([".py"]);
const EXCLUDED_PATH_PREFIXES = ["packages/pi-sidecar/tests/e2e/"];

const HARDCODED_HOME_LITERAL_SRC =
  String.raw`(?:\/home\/[^/\s"'` + "`" + String.raw`\\]+(?:\/[^"'` + "`" + String.raw`]*)?|\/Users\/[^/\s"'` + "`" + String.raw`\\]+(?:\/[^"'` + "`" + String.raw`]*)?|~\/\.(?:pi|config|gitconfig|qodo|ssh)(?:\/[^"'` + "`" + String.raw`]*)?)`;

const JS_HARDCODED_HOME_QUOTED_RE = new RegExp(
  `(["'\`])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);
const JS_HARDCODED_HOME_PATH_ARG_RE = new RegExp(
  `^(?:(["'\`])(${HARDCODED_HOME_LITERAL_SRC})\\1|(?:path\\.)?(?:join|resolve)\\s*\\(\\s*(["'\`])(${HARDCODED_HOME_LITERAL_SRC})\\3)`,
);
const JS_PROCESS_ENV_HOME_RE = new RegExp(
  `\\bprocess\\.env(?:\\.[A-Z0-9_]+|\\[\\s*["'][A-Z0-9_]+["']\\s*\\])\\s*=\\s*(["'\`])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);
const JS_ENV_HOME_PROP_RE = new RegExp(
  `\\b(?:HOME|USERPROFILE|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|QODO_HOME|PI_AGENT_DIR|PI_CODING_AGENT_DIR|PI_COMS_DIR)\\s*:\\s*(["'\`])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);

const PY_FS_HOME_RE = new RegExp(
  `\\b(?:Path|open|os\\.makedirs|os\\.mkdir|os\\.remove|os\\.unlink|os\\.rmdir|os\\.listdir|os\\.stat|os\\.path\\.exists|os\\.path\\.join|shutil\\.rmtree|shutil\\.copy\\w*|shutil\\.move)\\s*\\(\\s*(?:[frbFRB]{1,2})?(["'])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);
const PY_DEST_FS_HOME_RE = new RegExp(
  `\\b(?:shutil\\.copy\\w*|shutil\\.move)\\s*\\([^,]+,\\s*(?:[frbFRB]{1,2})?(["'])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);
const PY_ENV_HOME_RE = new RegExp(
  `(?:\\bos\\.environ\\[\\s*["'][A-Z0-9_]+["']\\s*\\]\\s*=|\\bos\\.environ\\.setdefault\\(\\s*["'][A-Z0-9_]+["']\\s*,|\\bmonkeypatch\\.setenv\\(\\s*["'][A-Z0-9_]+["']\\s*,)\\s*(?:[frFR]{1,2})?(["'])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
);

const JS_ALL_FS_NAMES =
  "(?:writeFileSync|writeFile|readFileSync|readFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|rm|rmdirSync|rmdir|unlinkSync|unlink|openSync|open|createWriteStream|createReadStream|copyFileSync|copyFile|renameSync|rename|statSync|stat|lstatSync|lstat|existsSync|readdirSync|readdir|symlinkSync|symlink|chmodSync|chmod|accessSync|access|truncateSync|truncate|mkdtempSync|mkdtemp)";
const JS_ALL_FS_CALL_RE = new RegExp(
  `\\b(?:(?:fs|fsp|fsPromises)\\.)?(${JS_ALL_FS_NAMES})\\s*\\(`,
  "g",
);

const JS_MUTATING_FS_OPS = new Set([
  "writeFileSync",
  "writeFile",
  "appendFileSync",
  "appendFile",
  "mkdirSync",
  "mkdir",
  "rmSync",
  "rm",
  "rmdirSync",
  "rmdir",
  "unlinkSync",
  "unlink",
  "openSync",
  "open",
  "createWriteStream",
  "copyFileSync",
  "copyFile",
  "renameSync",
  "rename",
  "symlinkSync",
  "symlink",
  "chmodSync",
  "chmod",
  "truncateSync",
  "truncate",
  "mkdtempSync",
  "mkdtemp",
]);

const JS_DEST_SECOND_ARG_OPS = new Set([
  "copyFileSync",
  "copyFile",
  "renameSync",
  "rename",
  "symlinkSync",
  "symlink",
]);

const JS_HOME_CALL_RE = /\b(?:os\.)?homedir\s*\(\s*\)/;
const PY_HOME_CALL_RE = /\bPath\.home\s*\(\s*\)|\b(?:os\.path\.)?expanduser\s*\(\s*(?:[frFR]{1,2})?["']~/;
const PY_MUTATING_METHOD_RE =
  /\.(?:write_text|write_bytes|mkdir|unlink|rmdir|symlink_to|rename|replace|touch)\s*\(/;
const PY_OPEN_WRITE_MODE_RE = /(?:,\s*|mode\s*=\s*)["'][^"']*[wax+][^"']*["']/;

const RESTORE_IDENT_RE = /^(?:prev|saved|orig|original|old|initial|prior|backup)/i;

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

function isExcludedRelPath(relPosix) {
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (relPosix.startsWith(prefix)) return true;
  }
  return false;
}

function languageForFile(relPosix) {
  const ext = path.extname(relPosix).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (PY_EXTENSIONS.has(ext)) return "py";
  return null;
}

function walkDir(dirAbs, predicate, results) {
  if (!fs.existsSync(dirAbs)) return;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      walkDir(full, predicate, results);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      results.push(full);
    }
  }
}

/**
 * Discover all unit test files under a repository root.
 *
 * @param {string} rootDir
 * @returns {string[]} Absolute file paths sorted deterministically
 */
export function discoverTestFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const found = [];

  walkDir(path.join(absRoot, "tests", "node"), (_full, name) => name.endsWith(".test.ts"), found);
  walkDir(path.join(absRoot, "tests", "python"), (_full, name) => name.endsWith(".py"), found);

  const packagesDir = path.join(absRoot, "packages");
  if (fs.existsSync(packagesDir)) {
    const pkgEntries = fs.readdirSync(packagesDir, { withFileTypes: true });
    pkgEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const pkg of pkgEntries) {
      if (!pkg.isDirectory() || SKIP_DIRS.has(pkg.name)) continue;
      for (const testDirName of ["tests", "test"]) {
        const testDir = path.join(packagesDir, pkg.name, testDirName);
        walkDir(
          testDir,
          (full, name) => {
            const rel = toPosix(path.relative(absRoot, full));
            if (isExcludedRelPath(rel)) return false;
            return name.endsWith(".ts") || name.endsWith(".py");
          },
          found,
        );
      }
    }
  }

  found.sort((a, b) => toPosix(a).localeCompare(toPosix(b)));
  return found;
}

/**
 * Parse a `test-isolation-ok` directive inside a real comment body.
 *
 * @param {string} commentBody
 * @returns {{ found: false } | { found: true, valid: boolean }}
 */
function parseEscapeDirective(commentBody) {
  const match = /\btest-isolation-ok\b(.*)$/.exec(commentBody);
  if (!match) return { found: false };
  const tail = match[1].replace(/\*\/\s*$/, "");
  return { found: true, valid: /^\s*:\s*\S/.test(tail) };
}

/**
 * Strip comments (and Python standalone docstrings) while preserving line count,
 * and collect audited `test-isolation-ok` directives from actual comment tokens.
 *
 * @param {string} content
 * @param {"js" | "py"} lang
 * @returns {{ codeLines: string[], validEscapeLines: Set<number>, commentOnlyLines: Set<number>, invalidEscapeLines: number[] }}
 */
function preprocessSource(content, lang) {
  const rawLines = content.split(/\r?\n/);
  const validEscapeLines = new Set();
  const invalidEscapeLines = [];
  const commentOnlyLines = new Set();

  if (lang === "js") {
    const outChars = [];
    let line = 1;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;
    let commentBuf = "";
    let commentStartLine = 1;

    const recordComment = (body, commentLine) => {
      const parsed = parseEscapeDirective(body);
      if (!parsed.found) return;
      if (parsed.valid) validEscapeLines.add(commentLine);
      else invalidEscapeLines.push(commentLine);
    };

    for (let i = 0; i < content.length; i += 1) {
      const ch = content[i];
      const next = content[i + 1];

      if (inLineComment) {
        if (ch === "\n") {
          recordComment(commentBuf, commentStartLine);
          commentBuf = "";
          inLineComment = false;
          outChars.push("\n");
          line += 1;
        } else {
          commentBuf += ch;
          outChars.push(" ");
        }
        continue;
      }

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          recordComment(commentBuf, commentStartLine);
          commentBuf = "";
          inBlockComment = false;
          outChars.push(" ", " ");
          i += 1;
        } else if (ch === "\n") {
          recordComment(commentBuf, commentStartLine);
          commentBuf = "";
          commentStartLine = line + 1;
          outChars.push("\n");
          line += 1;
        } else {
          commentBuf += ch;
          outChars.push(" ");
        }
        continue;
      }

      if (inSingle) {
        outChars.push(ch);
        if (ch === "\\" && next !== undefined) {
          outChars.push(next);
          if (next === "\n") line += 1;
          i += 1;
        } else if (ch === "'") {
          inSingle = false;
        } else if (ch === "\n") {
          inSingle = false;
          line += 1;
        }
        continue;
      }

      if (inDouble) {
        outChars.push(ch);
        if (ch === "\\" && next !== undefined) {
          outChars.push(next);
          if (next === "\n") line += 1;
          i += 1;
        } else if (ch === '"') {
          inDouble = false;
        } else if (ch === "\n") {
          inDouble = false;
          line += 1;
        }
        continue;
      }

      if (inTemplate) {
        outChars.push(ch);
        if (ch === "\\" && next !== undefined) {
          outChars.push(next);
          if (next === "\n") line += 1;
          i += 1;
        } else if (ch === "`") {
          inTemplate = false;
        } else if (ch === "\n") {
          line += 1;
        }
        continue;
      }

      if (ch === "/" && next === "/") {
        inLineComment = true;
        commentStartLine = line;
        commentBuf = "";
        outChars.push(" ", " ");
        i += 1;
        continue;
      }

      if (ch === "/" && next === "*") {
        inBlockComment = true;
        commentStartLine = line;
        commentBuf = "";
        outChars.push(" ", " ");
        i += 1;
        continue;
      }

      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "`") inTemplate = true;
      else if (ch === "\n") line += 1;

      outChars.push(ch);
    }

    if (inLineComment || inBlockComment) {
      recordComment(commentBuf, commentStartLine);
    }

    const codeLines = outChars.join("").split(/\r?\n/);
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      if (rawLines[idx].trim().length > 0 && codeLines[idx].trim().length === 0) {
        commentOnlyLines.add(idx + 1);
      }
    }
    return { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines };
  }

  // Python preprocessing: strip `#` comments and standalone triple-quoted docstrings.
  const outChars = [];
  let line = 1;
  let lineHasCodeBefore = false;
  let inSingle = false;
  let inDouble = false;
  let inTripleQuote = null;
  let tripleIsDocstring = false;
  let inComment = false;
  let commentBuf = "";
  let commentLine = 1;

  const recordPyComment = (body, cLine) => {
    const parsed = parseEscapeDirective(body);
    if (!parsed.found) return;
    if (parsed.valid) validEscapeLines.add(cLine);
    else invalidEscapeLines.push(cLine);
  };

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    const next2 = content[i + 2];

    if (inComment) {
      if (ch === "\n") {
        recordPyComment(commentBuf, commentLine);
        commentBuf = "";
        inComment = false;
        outChars.push("\n");
        line += 1;
        lineHasCodeBefore = false;
      } else {
        commentBuf += ch;
        outChars.push(" ");
      }
      continue;
    }

    if (inTripleQuote) {
      if (ch === "\\" && next !== undefined) {
        outChars.push(tripleIsDocstring ? " " : ch);
        if (next === "\n") {
          outChars.push("\n");
          line += 1;
        } else {
          outChars.push(tripleIsDocstring ? " " : next);
        }
        i += 1;
        continue;
      }
      if (ch === inTripleQuote[0] && next === inTripleQuote[1] && next2 === inTripleQuote[2]) {
        const fill = tripleIsDocstring ? " " : ch;
        outChars.push(fill, fill, fill);
        inTripleQuote = null;
        tripleIsDocstring = false;
        i += 2;
        continue;
      }
      if (ch === "\n") {
        outChars.push("\n");
        line += 1;
      } else {
        outChars.push(tripleIsDocstring ? " " : ch);
      }
      continue;
    }

    if (inSingle) {
      outChars.push(ch);
      if (ch === "\\" && next !== undefined) {
        outChars.push(next);
        if (next === "\n") line += 1;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      } else if (ch === "\n") {
        inSingle = false;
        line += 1;
        lineHasCodeBefore = false;
      }
      continue;
    }

    if (inDouble) {
      outChars.push(ch);
      if (ch === "\\" && next !== undefined) {
        outChars.push(next);
        if (next === "\n") line += 1;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      } else if (ch === "\n") {
        inDouble = false;
        line += 1;
        lineHasCodeBefore = false;
      }
      continue;
    }

    if (ch === "#") {
      inComment = true;
      commentLine = line;
      commentBuf = "";
      outChars.push(" ");
      continue;
    }

    if ((ch === '"' && next === '"' && next2 === '"') || (ch === "'" && next === "'" && next2 === "'")) {
      inTripleQuote = ch + ch + ch;
      tripleIsDocstring = !lineHasCodeBefore;
      const fill = tripleIsDocstring ? " " : ch;
      outChars.push(fill, fill, fill);
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      lineHasCodeBefore = true;
      outChars.push(ch);
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      lineHasCodeBefore = true;
      outChars.push(ch);
      continue;
    }

    if (ch === "\n") {
      line += 1;
      lineHasCodeBefore = false;
      outChars.push("\n");
      continue;
    }

    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      lineHasCodeBefore = true;
    }
    outChars.push(ch);
  }

  if (inComment) {
    recordPyComment(commentBuf, commentLine);
  }

  const codeLines = outChars.join("").split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (rawLines[idx].trim().length > 0 && codeLines[idx].trim().length === 0) {
      commentOnlyLines.add(idx + 1);
    }
  }
  return { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines };
}

/**
 * Return true if `index` in a single line lies inside a single- or double-quoted string literal.
 */
function isInsideInlineQuote(line, index) {
  let quote = null;
  for (let i = 0; i < index; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote !== null;
}

/**
 * Blank out quoted string literal contents so identifier regex checks do not match words inside strings.
 */
function stripStringContents(expr) {
  let out = "";
  let quote = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\") {
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Extract a balanced delimiter slice starting at `startIndex` (which must point
 * to `openChar`), respecting single/double/template quotes.
 */
function extractBalanced(text, startIndex, openChar, closeChar, maxLen = 4000) {
  let depth = 0;
  let quote = null;
  const end = Math.min(text.length, startIndex + maxLen);
  for (let i = startIndex; i < end; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return text.slice(startIndex, end);
}

/**
 * Split top-level comma-separated arguments inside `( ... )`.
 */
function splitTopLevelArgs(parenText) {
  const inner = parenText.startsWith("(") && parenText.endsWith(")")
    ? parenText.slice(1, -1)
    : parenText.replace(/^\(/, "");
  const args = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) args.push(tail);
  return args;
}

function lineForOffset(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function buildLineStarts(lines) {
  const starts = new Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = pos;
    pos += lines[i].length + 1;
  }
  return starts;
}

function isSuppressed(lineNum, validEscapeLines, commentOnlyLines) {
  if (validEscapeLines.has(lineNum)) return true;
  if (lineNum > 1 && validEscapeLines.has(lineNum - 1) && commentOnlyLines.has(lineNum - 1)) {
    return true;
  }
  return false;
}

function isHomeRestoreAssignment(rhs) {
  const trimmed = rhs.trim().replace(/;$/, "").trim();
  return RESTORE_IDENT_RE.test(trimmed) || /\b(?:saved|prev|orig|old)\w*\.\s*home\b/i.test(trimmed);
}

function matchesAnyIdentifier(exprNoStrings, identSet) {
  for (const name of identSet) {
    if (new RegExp(`\\b${name}\\b`).test(exprNoStrings)) return true;
  }
  return false;
}

/**
 * Check a JavaScript / TypeScript test file for all 6 isolation rules.
 */
function checkJsSource(relPath, codeLines, validEscapeLines, commentOnlyLines) {
  const violations = [];
  const joined = codeLines.join("\n");
  const lineStarts = buildLineStarts(codeLines);
  const seenKeys = new Set();

  const addViolation = (rule, lineNum, message) => {
    if (isSuppressed(lineNum, validEscapeLines, commentOnlyLines)) return;
    const key = `${rule}:${lineNum}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({ rule, file: relPath, line: lineNum, message });
  };

  const fileHasComsIsolation =
    /\bwithIsolatedComsEnv\s*\(/.test(joined) ||
    /\bPI_COMS_CONTAINER_NAME\b/.test(joined) ||
    /\bisolatedChildEnv\s*\(/.test(joined);

  // Scope-aware pass: track HOME isolation and scoped path/env variables per line
  // so variables from one test never bleed into unrelated sibling tests.
  const scopeStack = [
    {
      hasHomeIsolation: false,
      isBeforeHook: false,
      homedirVars: new Set(),
      realRepoVars: new Set(),
      hardcodedHomeVars: new Set(),
      projectSettingsVars: new Set(),
      isolatedGitEnvVars: new Set(),
    },
  ];
  const lineHomeIsolated = new Array(codeLines.length).fill(false);
  const lineHomedirVars = new Array(codeLines.length);
  const lineRealRepoVars = new Array(codeLines.length);
  const lineHardcodedHomeVars = new Array(codeLines.length);
  const lineProjectSettingsVars = new Array(codeLines.length);
  const lineIsolatedGitEnvVars = new Array(codeLines.length);

  const unionScopeSets = (prop) => {
    const out = new Set();
    for (const s of scopeStack) {
      for (const v of s[prop]) out.add(v);
    }
    return out;
  };

  // Precompute multi-line `const <var> = { ... GIT_CONFIG_GLOBAL ... }` line numbers.
  const multilineIsolatedGitDefLine = new Map();
  const gitEnvObjDefRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{/g;
  for (const m of joined.matchAll(gitEnvObjDefRe)) {
    const defLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[defLine - 1];
    if (isInsideInlineQuote(codeLines[defLine - 1], colOnLine)) continue;
    const braceIdx = m.index + m[0].length - 1;
    const objText = extractBalanced(joined, braceIdx, "{", "}");
    if (/\bGIT_CONFIG_GLOBAL\b/.test(objText)) {
      multilineIsolatedGitDefLine.set(defLine, m[1]);
    }
  }

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    const lineNum = i + 1;
    const top = scopeStack[scopeStack.length - 1];

    // Detect HOME isolation assignments (`process.env.HOME = <non-restore, non-hardcoded>`
    // or `withIsolatedHome(`).
    const homeAssignMatch = /\bprocess\.env(?:\.HOME|\[\s*["']HOME["']\s*\])\s*=\s*([^;\n]+)/.exec(line);
    if (
      homeAssignMatch &&
      !isInsideInlineQuote(line, homeAssignMatch.index) &&
      !isHomeRestoreAssignment(homeAssignMatch[1]) &&
      !JS_HARDCODED_HOME_QUOTED_RE.test(homeAssignMatch[1])
    ) {
      top.hasHomeIsolation = true;
      if (top.isBeforeHook && scopeStack.length >= 2) {
        scopeStack[scopeStack.length - 2].hasHomeIsolation = true;
      }
    }
    const helperHomeMatch = /\bwithIsolatedHome\s*\(/.exec(line);
    if (helperHomeMatch && !isInsideInlineQuote(line, helperHomeMatch.index)) {
      top.hasHomeIsolation = true;
      if (top.isBeforeHook && scopeStack.length >= 2) {
        scopeStack[scopeStack.length - 2].hasHomeIsolation = true;
      }
    }

    const isHomeIso = scopeStack.some((s) => s.hasHomeIsolation);
    lineHomeIsolated[i] = isHomeIso;

    // Track scoped variable declarations
    const varAssign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.+)$/.exec(line);
    if (varAssign && !isInsideInlineQuote(line, varAssign.index)) {
      const [, varName, rhs] = varAssign;
      top.homedirVars.delete(varName);
      top.realRepoVars.delete(varName);
      top.hardcodedHomeVars.delete(varName);
      top.projectSettingsVars.delete(varName);
      top.isolatedGitEnvVars.delete(varName);

      if (JS_HOME_CALL_RE.test(rhs) && !isHomeIso) {
        top.homedirVars.add(varName);
      }
      if (
        (/\bprocess\.cwd\s*\(\s*\)/.test(rhs) && /["'`]\.pi\b/.test(rhs)) ||
        /\b(?:path\.)?(?:join|resolve)\s*\(\s*REPO_ROOT\b/.test(rhs) ||
        /`\$\{REPO_ROOT\}\//.test(rhs)
      ) {
        top.realRepoVars.add(varName);
      }
      if (JS_HARDCODED_HOME_PATH_ARG_RE.test(rhs.trim())) {
        top.hardcodedHomeVars.add(varName);
      }
      if (/pi-config-settings\.json/.test(rhs) && /\.pi\b/.test(rhs)) {
        top.projectSettingsVars.add(varName);
      }
      if (
        /\b(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.test(rhs) ||
        /\bGIT_CONFIG_GLOBAL\b/.test(rhs) ||
        multilineIsolatedGitDefLine.get(lineNum) === varName
      ) {
        top.isolatedGitEnvVars.add(varName);
      }
    } else {
      const bareGitAssign = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.exec(
        line,
      );
      if (bareGitAssign && !isInsideInlineQuote(line, bareGitAssign.index)) {
        top.isolatedGitEnvVars.add(bareGitAssign[1]);
      }
    }

    // Also track default-parameter git env bindings (e.g. `function git(args, env = isolatedGitEnv())`)
    const gitParamMatch =
      /\b([A-Za-z_$][\w$]*)\s*(?::[^=,)]+)?=\s*(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.exec(line);
    const paramIsoGitVar =
      gitParamMatch && !isInsideInlineQuote(line, gitParamMatch.index) && !varAssign
        ? gitParamMatch[1]
        : null;

    lineHomedirVars[i] = unionScopeSets("homedirVars");
    lineRealRepoVars[i] = unionScopeSets("realRepoVars");
    lineHardcodedHomeVars[i] = unionScopeSets("hardcodedHomeVars");
    lineProjectSettingsVars[i] = unionScopeSets("projectSettingsVars");
    lineIsolatedGitEnvVars[i] = unionScopeSets("isolatedGitEnvVars");

    // ── Rule 1 (process.env.<VAR> = "/home/...") ─────────────────────────
    const procEnvMatch = JS_PROCESS_ENV_HOME_RE.exec(line);
    if (procEnvMatch && !isInsideInlineQuote(line, procEnvMatch.index)) {
      addViolation(
        RULES.HARDCODED_HOME_PATH,
        lineNum,
        "hardcoded user-home path in process.env assignment; use makeTempDir() / isolatedChildEnv() instead",
      );
    }

    // ── Rule 2b: setGlobalSessionId(...) without HOME isolation ──────────
    const sidMatch = /\bsetGlobalSessionId\s*\(([^)]*)\)/.exec(line);
    if (
      sidMatch &&
      !isInsideInlineQuote(line, sidMatch.index) &&
      !/^\s*(?:import|export|function)\b/.test(line)
    ) {
      const arg = sidMatch[1].trim();
      const isRestoreCall = RESTORE_IDENT_RE.test(arg) || /\b(?:prev|saved|orig)\w*\.\w+/i.test(arg);
      if (!isRestoreCall && !isHomeIso) {
        // Also allow when inside an inline `--eval` child script passed to `isolatedChildEnv(` nearby.
        const lookahead = codeLines.slice(i, Math.min(codeLines.length, i + 25)).join("\n");
        const inIsolatedEvalChild = /\bisolatedChildEnv\s*\(/.test(lookahead);
        if (!inIsolatedEvalChild) {
          addViolation(
            RULES.DIRECT_HOME_IO,
            lineNum,
            "setGlobalSessionId() called without isolating process.env.HOME to a temp directory",
          );
        }
      }
    }

    // Update brace stack for subsequent lines (skipping braces inside strings).
    const startsBeforeHook = /\b(?:before|beforeEach)\s*\(/.test(line);
    let quote = null;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (quote) {
        if (ch === "\\") {
          c += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") {
        const nextIsoGit = new Set();
        if (paramIsoGitVar) nextIsoGit.add(paramIsoGitVar);
        scopeStack.push({
          hasHomeIsolation: false,
          isBeforeHook: startsBeforeHook,
          homedirVars: new Set(),
          realRepoVars: new Set(),
          hardcodedHomeVars: new Set(),
          projectSettingsVars: new Set(),
          isolatedGitEnvVars: nextIsoGit,
        });
      } else if (ch === "}" && scopeStack.length > 1) {
        scopeStack.pop();
      }
    }
  }

  // ── Multi-line `env: { ... }` inspection for Rule 1 & Rule 3 ───────────
  const envObjStartRe = /\benv\s*:\s*\{/g;
  for (const m of joined.matchAll(envObjStartRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;

    const braceIdx = m.index + m[0].length - 1;
    const objText = extractBalanced(joined, braceIdx, "{", "}");

    const homePropMatch = JS_ENV_HOME_PROP_RE.exec(objText);
    if (homePropMatch) {
      const propLine = lineForOffset(lineStarts, braceIdx + homePropMatch.index);
      addViolation(
        RULES.HARDCODED_HOME_PATH,
        propLine,
        "hardcoded user-home path in child env; use makeTempDir() / isolatedChildEnv() instead",
      );
    }

    if (
      /\.\.\.process\.env\b/.test(objText) &&
      /(?:^|[,{\s])["']?HOME["']?\s*:/.test(objText) &&
      !/\bXDG_CONFIG_HOME\b/.test(objText) &&
      !/\bGIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)\b/.test(objText)
    ) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        "env overrides HOME via `...process.env` without `isolatedChildEnv(...)` or isolating `XDG_CONFIG_HOME` / `GIT_CONFIG_*`",
      );
    }
  }

  // Also check Rule 3 for standalone `const env = { ...process.env, HOME: ... }`
  const standaloneEnvObjRe = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*\{/g;
  for (const m of joined.matchAll(standaloneEnvObjRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;

    const braceIdx = m.index + m[0].length - 1;
    const objText = extractBalanced(joined, braceIdx, "{", "}");
    if (
      /\.\.\.process\.env\b/.test(objText) &&
      /(?:^|[,{\s])["']?HOME["']?\s*:/.test(objText) &&
      !/\bXDG_CONFIG_HOME\b/.test(objText) &&
      !/\bGIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)\b/.test(objText)
    ) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        "env overrides HOME via `...process.env` without `isolatedChildEnv(...)` or isolating `XDG_CONFIG_HOME` / `GIT_CONFIG_*`",
      );
    }
  }

  // Also check Rule 3 for `const env = { ...process.env }; env.HOME = ...`
  const spreadAssignRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{\s*\.\.\.process\.env\s*\}/g;
  for (const m of joined.matchAll(spreadAssignRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;
    const varName = m[1];
    const windowText = codeLines.slice(startLine - 1, Math.min(codeLines.length, startLine + 25)).join("\n");
    const homeSetRe = new RegExp(`\\b${varName}(?:\\.HOME|\\[\\s*["']HOME["']\\s*\\])\\s*=`);
    if (
      homeSetRe.test(windowText) &&
      !/\bXDG_CONFIG_HOME\b/.test(windowText) &&
      !/\bGIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)\b/.test(windowText)
    ) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        `${varName} copies process.env and overrides HOME without isolating XDG_CONFIG_HOME / GIT_CONFIG_*; use isolatedChildEnv()`,
      );
    }
  }

  // ── FS call inspection: Rule 1, Rule 2a, Rule 5, Rule 6 ────────────────
  JS_ALL_FS_CALL_RE.lastIndex = 0;
  for (const m of joined.matchAll(JS_ALL_FS_CALL_RE)) {
    const callLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[callLine - 1];
    if (isInsideInlineQuote(codeLines[callLine - 1], colOnLine)) continue;

    const opName = m[1];
    const parenIdx = m.index + m[0].length - 1;
    const callArgsText = extractBalanced(joined, parenIdx, "(", ")");
    const args = splitTopLevelArgs(callArgsText);
    const isMutating = JS_MUTATING_FS_OPS.has(opName);
    const targetArg = JS_DEST_SECOND_ARG_OPS.has(opName) ? (args[1] ?? "") : (args[0] ?? "");
    const targetArgNoStrings = stripStringContents(targetArg);

    // Rule 1: hardcoded home path in ANY FS operation (read or write, src or dest)
    const candidateArgsForRule1 = JS_DEST_SECOND_ARG_OPS.has(opName)
      ? [args[0] ?? "", args[1] ?? ""]
      : [args[0] ?? ""];
    for (const arg of candidateArgsForRule1) {
      const trimmedArg = arg.trim();
      if (
        JS_HARDCODED_HOME_PATH_ARG_RE.test(trimmedArg) ||
        matchesAnyIdentifier(stripStringContents(trimmedArg), lineHardcodedHomeVars[callLine - 1])
      ) {
        addViolation(
          RULES.HARDCODED_HOME_PATH,
          callLine,
          `${opName}() uses a hardcoded user-home path; use makeTempDir() instead`,
        );
        break;
      }
    }

    if (!isMutating) continue;

    // Rule 2a: direct or indirect homedir() in write/delete/mkdir/unlink/open
    if (!lineHomeIsolated[callLine - 1]) {
      const directHome = JS_HOME_CALL_RE.test(targetArgNoStrings);
      const indirectHome =
        !directHome && matchesAnyIdentifier(targetArgNoStrings, lineHomedirVars[callLine - 1]);
      if (directHome || indirectHome) {
        addViolation(
          RULES.DIRECT_HOME_IO,
          callLine,
          `${opName}() writes/mutates under homedir() without isolating HOME; use makeTempDir() instead`,
        );
      }
    }

    // Rule 5: writing under process.cwd()/.pi or REPO_ROOT
    const writesCwdPi = /\bprocess\.cwd\s*\(\s*\)/.test(targetArg) && /["'`]\.pi\b/.test(targetArg);
    const writesRepoRoot =
      /\bREPO_ROOT\b/.test(targetArgNoStrings) &&
      (/\b(?:path\.)?(?:join|resolve)\s*\(\s*REPO_ROOT\b/.test(targetArg) ||
        /`\$\{REPO_ROOT\}\//.test(targetArg) ||
        /^\s*REPO_ROOT\s*$/.test(targetArg));
    const writesTrackedRepoVar =
      !writesCwdPi &&
      !writesRepoRoot &&
      matchesAnyIdentifier(targetArgNoStrings, lineRealRepoVars[callLine - 1]);
    if (writesCwdPi || writesRepoRoot || writesTrackedRepoVar) {
      addViolation(
        RULES.REAL_REPO_WRITE,
        callLine,
        `${opName}() writes directly under process.cwd()/.pi or REPO_ROOT; stage fixtures in makeTempDir() instead`,
      );
    }

    // Rule 6: writing .pi/pi-config-settings.json with coms_dir without COMS env isolation
    const isProjectSettingsTarget =
      (/pi-config-settings\.json/.test(targetArg) && /\.pi\b/.test(targetArg)) ||
      matchesAnyIdentifier(targetArgNoStrings, lineProjectSettingsVars[callLine - 1]);
    if (
      (opName === "writeFileSync" || opName === "writeFile") &&
      isProjectSettingsTarget &&
      /\bcoms_dir\b/.test(args[1] ?? "") &&
      !fileHasComsIsolation
    ) {
      addViolation(
        RULES.UNISOLATED_COMS_DIR,
        callLine,
        "writes .pi/pi-config-settings.json with `coms_dir` without clearing `PI_COMS_CONTAINER_NAME` or using `withIsolatedComsEnv()`",
      );
    }
  }

  // ── Rule 4: unisolated-git-subprocess ─────────────────────────────────
  const gitCallRe =
    /\b(?:execFileSync|execFile|spawnSync|spawn)\s*\(\s*["'`]git["'`]|\b(?:execSync|exec)\s*\(\s*["'`]git\b/g;
  for (const m of joined.matchAll(gitCallRe)) {
    const callLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[callLine - 1];
    if (isInsideInlineQuote(codeLines[callLine - 1], colOnLine)) continue;

    const openParenIdx = joined.indexOf("(", m.index);
    if (openParenIdx === -1) continue;
    const callText = extractBalanced(joined, openParenIdx, "(", ")");

    const hasInlineIsolation =
      /\b(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.test(callText) ||
      /\bGIT_CONFIG_GLOBAL\b/.test(callText);
    if (hasInlineIsolation) continue;

    const scopedGitEnvVars = lineIsolatedGitEnvVars[callLine - 1];
    let usesIsolatedVar = false;
    const explicitEnvMatch = /\benv\s*:\s*([A-Za-z_$][\w$]*)\b/.exec(callText);
    if (explicitEnvMatch && scopedGitEnvVars.has(explicitEnvMatch[1])) {
      usesIsolatedVar = true;
    } else if (/[,{]\s*env\s*[,}]/.test(callText) && scopedGitEnvVars.has("env")) {
      usesIsolatedVar = true;
    }

    if (!usesIsolatedVar) {
      addViolation(
        RULES.UNISOLATED_GIT_SUBPROCESS,
        callLine,
        "git subprocess spawned without `isolatedGitEnv()` / `GIT_CONFIG_GLOBAL` isolation",
      );
    }
  }

  return violations;
}

/**
 * Check a Python test file for all applicable isolation rules.
 */
function checkPySource(relPath, codeLines, validEscapeLines, commentOnlyLines) {
  const violations = [];
  const joined = codeLines.join("\n");
  const lineStarts = buildLineStarts(codeLines);
  const seenKeys = new Set();

  const addViolation = (rule, lineNum, message) => {
    if (isSuppressed(lineNum, validEscapeLines, commentOnlyLines)) return;
    const key = `${rule}:${lineNum}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({ rule, file: relPath, line: lineNum, message });
  };

  const fileIsolatesHome =
    /\bmonkeypatch\.setattr\(\s*(?:Path|pathlib\.Path)\s*,\s*["']home["']/.test(joined) ||
    /\bmonkeypatch\.setenv\(\s*["']HOME["']/.test(joined) ||
    /\bpatch(?:\.object)?\([^)]*["'](?:pathlib\.)?Path\.home["']|\bpatch\.object\(\s*Path\s*,\s*["']home["']/.test(
      joined,
    );

  const fileHasComsIsolation = /\bPI_COMS_CONTAINER_NAME\b/.test(joined);

  const homeVars = new Set();
  const realRepoVars = new Set();

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    const lineNum = i + 1;

    // ── Rule 1: hardcoded-home-path ──────────────────────────────────────
    const pyHomeMatch =
      PY_FS_HOME_RE.exec(line) || PY_DEST_FS_HOME_RE.exec(line) || PY_ENV_HOME_RE.exec(line);
    if (pyHomeMatch && !isInsideInlineQuote(line, pyHomeMatch.index)) {
      addViolation(
        RULES.HARDCODED_HOME_PATH,
        lineNum,
        "hardcoded user-home path in filesystem/env operation; use tmp_path instead",
      );
    }

    // Track local variable bindings for Rule 2 & Rule 5
    const assignMatch = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/.exec(line);
    if (assignMatch) {
      const [, varName, rhs] = assignMatch;
      homeVars.delete(varName);
      realRepoVars.delete(varName);
      if (PY_HOME_CALL_RE.test(rhs) && !fileIsolatesHome) {
        homeVars.add(varName);
      }
      if (
        /\bREPO_ROOT\s*\//.test(rhs) ||
        (/\b(?:Path\.cwd\(\)|os\.getcwd\(\))/.test(rhs) && /["']\.pi\b/.test(rhs))
      ) {
        realRepoVars.add(varName);
      }
    }

    // ── Rule 2: direct-home-io (direct or via tracked var) ───────────────
    if (!fileIsolatesHome) {
      const directPathMethod =
        PY_HOME_CALL_RE.test(line) &&
        (PY_MUTATING_METHOD_RE.test(line) ||
          (/\.open\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)));
      const directFuncMutate =
        /\b(?:open|os\.makedirs|os\.mkdir|os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|shutil\.copy\w*|shutil\.move)\s*\(/.test(
          line,
        ) &&
        PY_HOME_CALL_RE.test(line) &&
        (!/\bopen\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line));

      let varMutate = false;
      const lineNoStrings = stripStringContents(line);
      for (const v of homeVars) {
        const methodOnVar = new RegExp(
          `\\b${v}\\s*(?:\\.parent\\s*)?(?:\\.(?:write_text|write_bytes|mkdir|unlink|rmdir|symlink_to|rename|replace|touch)\\s*\\(|\\.open\\s*\\()`,
        );
        const funcOnVar = new RegExp(
          `\\b(?:os\\.makedirs|os\\.mkdir|os\\.remove|os\\.unlink|os\\.rmdir|shutil\\.rmtree|shutil\\.copy\\w*|shutil\\.move)\\s*\\([^)]*\\b${v}\\b|\\bopen\\s*\\(\\s*${v}\\b`,
        );
        if (methodOnVar.test(lineNoStrings) && (!/\.open\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
          varMutate = true;
          break;
        }
        if (funcOnVar.test(lineNoStrings) && (!/\bopen\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
          varMutate = true;
          break;
        }
      }

      if (directPathMethod || directFuncMutate || varMutate) {
        addViolation(
          RULES.DIRECT_HOME_IO,
          lineNum,
          "direct write/mutation under Path.home() / expanduser('~') without explicit HOME isolation; use tmp_path instead",
        );
      }
    }

    // ── Rule 5: real-repo-write ──────────────────────────────────────────
    const directRepoExpr =
      /\bREPO_ROOT\s*\//.test(line) ||
      (/\b(?:Path\.cwd\(\)|os\.getcwd\(\))/.test(line) && /["']\.pi\b/.test(line));
    const lineMutatesDirect =
      directRepoExpr &&
      (PY_MUTATING_METHOD_RE.test(line) ||
        (/\.open\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) ||
        (/\bopen\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) ||
        /\b(?:os\.makedirs|os\.mkdir|os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree)\s*\(/.test(line) ||
        /\b(?:shutil\.copy\w*|shutil\.move)\s*\([^,]+,[^)]*(?:\bREPO_ROOT\b|Path\.cwd\(\)|os\.getcwd\(\))/.test(
          line,
        ));

    let lineMutatesRepoVar = false;
    const lineNoStrings = stripStringContents(line);
    for (const v of realRepoVars) {
      const methodOnVar = new RegExp(
        `\\b${v}\\s*(?:\\.parent\\s*)?(?:\\.(?:write_text|write_bytes|mkdir|unlink|rmdir|symlink_to|rename|replace|touch)\\s*\\(|\\.open\\s*\\()`,
      );
      const funcOnVar = new RegExp(
        `\\b(?:os\\.makedirs|os\\.mkdir|os\\.remove|os\\.unlink|os\\.rmdir|shutil\\.rmtree)\\s*\\([^)]*\\b${v}\\b|\\b(?:shutil\\.copy\\w*|shutil\\.move)\\s*\\([^,]+,[^)]*\\b${v}\\b|\\bopen\\s*\\(\\s*${v}\\b`,
      );
      if (methodOnVar.test(lineNoStrings) && (!/\.open\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
        lineMutatesRepoVar = true;
        break;
      }
      if (funcOnVar.test(lineNoStrings) && (!/\bopen\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
        lineMutatesRepoVar = true;
        break;
      }
    }

    if (lineMutatesDirect || lineMutatesRepoVar) {
      addViolation(
        RULES.REAL_REPO_WRITE,
        lineNum,
        "writes directly under REPO_ROOT or cwd/.pi; stage fixtures under tmp_path instead",
      );
    }

    // ── Rule 6: unisolated-coms-dir ──────────────────────────────────────
    if (
      !fileHasComsIsolation &&
      /pi-config-settings\.json/.test(line) &&
      /\.pi\b/.test(line) &&
      /\bcoms_dir\b/.test(line) &&
      /\.write_text\s*\(|\bopen\s*\(/.test(line)
    ) {
      addViolation(
        RULES.UNISOLATED_COMS_DIR,
        lineNum,
        "writes .pi/pi-config-settings.json with `coms_dir` without clearing `PI_COMS_CONTAINER_NAME`",
      );
    }
  }

  // ── Rule 3 (Python): `{**os.environ, "HOME": ...}` or `env = os.environ.copy(); env["HOME"] = ...`
  const pyEnvSpreadRe = /\{\s*\*\*\s*os\.environ\b/g;
  for (const m of joined.matchAll(pyEnvSpreadRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;
    const objText = extractBalanced(joined, m.index, "{", "}");
    if (
      /["']HOME["']\s*:/.test(objText) &&
      !/["']XDG_CONFIG_HOME["']/.test(objText) &&
      !/["']GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)["']/.test(objText)
    ) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        "child env overrides HOME via `{**os.environ, ...}` without isolating `XDG_CONFIG_HOME` / `GIT_CONFIG_*`",
      );
    }
  }

  const pyEnvCopyRe = /\b([A-Za-z_]\w*)\s*=\s*os\.environ\.copy\s*\(\s*\)/g;
  for (const m of joined.matchAll(pyEnvCopyRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;
    const varName = m[1];
    const windowText = codeLines.slice(startLine - 1, Math.min(codeLines.length, startLine + 12)).join("\n");
    const homeSetRe = new RegExp(`\\b${varName}\\[\\s*["']HOME["']\\s*\\]\\s*=`);
    if (
      homeSetRe.test(windowText) &&
      !/["']XDG_CONFIG_HOME["']/.test(windowText) &&
      !/["']GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)["']/.test(windowText)
    ) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        `${varName} copies os.environ and overrides HOME without isolating XDG_CONFIG_HOME / GIT_CONFIG_*`,
      );
    }
  }

  return violations;
}

/**
 * Run all test-isolation rules against a single file's source text.
 *
 * @param {string} relPath Relative POSIX path for diagnostics
 * @param {string} content File source text
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function checkSource(relPath, content) {
  const relPosix = toPosix(relPath);
  if (isExcludedRelPath(relPosix)) return [];
  const lang = languageForFile(relPosix);
  if (!lang) return [];

  const { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines } = preprocessSource(
    content,
    lang,
  );

  const violations = [];
  for (const badLine of invalidEscapeLines) {
    violations.push({
      rule: RULES.INVALID_ESCAPE_HATCH,
      file: relPosix,
      line: badLine,
      message:
        "test-isolation-ok escape hatch requires a non-empty reason (e.g. `test-isolation-ok: asserts real host path is untouched`)",
    });
  }

  const ruleViolations =
    lang === "js"
      ? checkJsSource(relPosix, codeLines, validEscapeLines, commentOnlyLines)
      : checkPySource(relPosix, codeLines, validEscapeLines, commentOnlyLines);

  violations.push(...ruleViolations);
  violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
  return violations;
}

/**
 * Scan unit test files in `rootDir` (or an explicit list of files) and return
 * the full violation report.
 *
 * @param {string} rootDir
 * @param {string[]} [explicitFiles]
 * @returns {{ ok: boolean, filesScanned: number, violations: Array<{ rule: string, file: string, line: number, message: string }> }}
 */
export function checkTestIsolation(rootDir, explicitFiles = []) {
  const absRoot = path.resolve(rootDir);
  let targetFiles;

  if (explicitFiles.length > 0) {
    targetFiles = [];
    const seen = new Set();
    for (const fileArg of explicitFiles) {
      const candidate = path.isAbsolute(fileArg) ? fileArg : path.resolve(absRoot, fileArg);
      const resolved = fs.existsSync(candidate) ? candidate : path.resolve(fileArg);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
      const rel = toPosix(path.relative(absRoot, resolved));
      if (isExcludedRelPath(rel)) continue;
      if (!languageForFile(rel)) continue;
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      targetFiles.push(resolved);
    }
    targetFiles.sort((a, b) => toPosix(a).localeCompare(toPosix(b)));
  } else {
    targetFiles = discoverTestFiles(absRoot);
  }

  const violations = [];
  for (const fileAbs of targetFiles) {
    const rel = toPosix(path.relative(absRoot, fileAbs));
    const content = fs.readFileSync(fileAbs, "utf8");
    violations.push(...checkSource(rel, content));
  }

  violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );

  return {
    ok: violations.length === 0,
    filesScanned: targetFiles.length,
    violations,
  };
}

export function parseCliArgs(argv) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let root = defaultRoot;
  let help = false;
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--root requires a directory path");
      }
      root = path.resolve(value);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) {
        throw new Error("--root requires a directory path");
      }
      root = path.resolve(value);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      files.push(arg);
    }
  }

  return { root, help, files };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

/**
 * Execute the CLI workflow and return the process exit code (0 on pass, 1 on failure).
 *
 * @param {string[]} argv
 * @param {{ logger?: { debug: Function, info: Function, warn: Function, error: Function }, stdout?: { write: (chunk: string) => unknown }, stderr?: { write: (chunk: string) => unknown } }} [deps]
 * @returns {number}
 */
export function runTestIsolationCli(argv, deps = {}) {
  const logger = deps.logger ?? log;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  try {
    const { root, help, files } = parseCliArgs(argv);
    if (help) {
      stdout.write("Usage: node scripts/check-test-isolation.mjs [--root <dir>] [file ...]\n");
      return 0;
    }
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`Root directory does not exist: ${root}`);
    }
    logger.debug("test_isolation_check_start", { root, explicitFileCount: files.length });
    const result = checkTestIsolation(root, files);
    if (result.ok) {
      logger.info("test_isolation_check_passed", {
        root,
        filesScanned: result.filesScanned,
      });
      stdout.write(`Test isolation checks passed (${result.filesScanned} files).\n`);
      return 0;
    }
    logger.error("test_isolation_check_failed", {
      root,
      filesScanned: result.filesScanned,
      violationCount: result.violations.length,
    });
    for (const v of result.violations) {
      stderr.write(`${v.file}:${v.line}: [${v.rule}] ${v.message}\n`);
    }
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("test_isolation_check_error", { error: message });
    stderr.write(`check-test-isolation error: ${message}\n`);
    return 1;
  }
}

if (isDirectExecution()) {
  process.exit(runTestIsolationCli(process.argv.slice(2)));
}
