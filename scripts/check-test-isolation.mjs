#!/usr/bin/env node
/**
 * Zero-dependency static test-isolation checker (issue #1627).
 *
 * Scans unit test files across `tests/` and `packages/*\/tests?/` (or explicit
 * CLI file paths passed by pre-commit) using pure Node built-ins only
 * (`node:fs`, `node:path`, `node:url`) so it executes in <1s offline with zero
 * `node_modules` dependencies.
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
 *      `isolatedGitEnv` / `isolatedChildEnv` / isolated `GIT_CONFIG_GLOBAL`.
 *   5. `real-repo-write`: writing or creating fixtures directly under
 *      `process.cwd()/.pi/` or `REPO_ROOT / ...`, or mutating paths returned by
 *      repo/settings resolvers (`getSettingsPath`, `getGlobalSettingsPath`,
 *      `getFilePathForScope`, `resolveMainCheckoutRoot`, `tryResolveMainCheckoutRoot`,
 *      `getProjectDataDir`, `getProjectMemoryDir`, `getProjectTmpDir`) instead of
 *      staging explicit paths inside `makeTempDir(...)` / `tmp_path`.
 *   6. `unisolated-coms-dir`: writing `.pi/pi-config-settings.json` with
 *      `coms_dir` without clearing `PI_COMS_CONTAINER_NAME` / using `withIsolatedComsEnv`.
 *   7. `unguarded-process-kill`: spawning `pkill` / `killall` (directly, via
 *      `sh`/`bash -c`, or via `exec`/`execSync`/`subprocess.*`/`os.system`/`os.popen`)
 *      from unit tests, which can terminate live host or sibling-peer daemons.
 *   8. `unguarded-ws-hub-register`: calling `registerWsHub(...)` or
 *      `wsHubExtension(...)` without a non-null `stopProcessFn` override or
 *      scoped isolated `PI_WS_LOCKFILE` env isolation.
 *   9. `real-reload-flag-write`: mutating a real-repo or relative
 *      `.pi/(run|tmp)/reload.flag` path instead of staging inside a temp dir.
 *  10. `real-machine`: a test file in `tests/node/coms/` whose first import is not
 *      `../helpers/memory-machine.js`, so that it could use real files, ports and programs (#2387).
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

const log = createLogger("check-test-isolation", undefined, path.resolve(import.meta.dirname, ".."));

export const RULES = Object.freeze({
  HARDCODED_HOME_PATH: "hardcoded-home-path",
  DIRECT_HOME_IO: "direct-home-io",
  UNISOLATED_CHILD_HOME: "unisolated-child-home",
  UNISOLATED_GIT_SUBPROCESS: "unisolated-git-subprocess",
  REAL_REPO_WRITE: "real-repo-write",
  UNISOLATED_COMS_DIR: "unisolated-coms-dir",
  UNGUARDED_PROCESS_KILL: "unguarded-process-kill",
  UNGUARDED_WS_HUB_REGISTER: "unguarded-ws-hub-register",
  REAL_RELOAD_FLAG_WRITE: "real-reload-flag-write",
  REAL_MACHINE: "real-machine",
  INVALID_ESCAPE_HATCH: "invalid-escape-hatch",
});

/** Files in `tests/node/coms/` without the in-memory machine. The list only gets shorter (#2387). */
const COMS_WITHOUT_MEMORY_MACHINE = new Set([
  // Still to be converted.
  "coms-abort-and-reload-queue", "coms-auto-start", "coms-peer-model", "coms-peer-supervisor", "coms-revive-activity-log",
  "coms-rpc-shutdown", "coms-spawn-join-wake", "podman-global-gitignore", "podman-host-mounts", "podman-host-resources",
  "podman-pidash-bridge", "podman-pidiff-port", "podman-prek-hook", "podman-qodo-mirror", "podman-reload-safety",
  "podman-sandbox", "podman-static-pi-mirror", "remote-peers", "reply-after-reload", "supervised-peer-guards",
  // Use nothing real.
  "coms-drilldown", "coms-enhancements",
  // The opt-in live test.
  "podman-sandbox-e2e",
]);
const COMS_TEST_RE = /^tests\/node\/coms\/(.+)\.test\.ts$/;
const MEMORY_MACHINE_IMPORT_RE = /^import\s+["']\.\.\/helpers\/memory-machine\.js["']/;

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
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"];
const EXCLUDED_PATH_PREFIXES = ["packages/pi-sidecar/tests/e2e/"];
const SCANNED_TEST_PATH_RE = /^(?:tests\/|packages\/[^/]+\/tests?\/)/;

const JS_RESOLVED_PROJECT_PATH_RE =
  /\b(?:getSettingsPath|getGlobalSettingsPath|getFilePathForScope|resolveMainCheckoutRoot|tryResolveMainCheckoutRoot|getProjectDataDir|getProjectMemoryDir|getProjectTmpDir)\s*\(/;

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
const PY_HARDCODED_HOME_QUOTED_RE = new RegExp(
  `(?:[frFR]{1,2})?(["'])(${HARDCODED_HOME_LITERAL_SRC})\\1`,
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
const PY_RELOAD_FLAG_METHOD_RE = /\.(?:write_text|write_bytes|touch|unlink|rename|replace)\s*\(/;
const PY_OPEN_WRITE_MODE_RE = /(?:,\s*|mode\s*=\s*)["'][^"']*[wax+][^"']*["']/;

const PROCESS_KILL_CMD_RE = /(?:^|\/)(?:pkill|killall)$/;
const SHELL_CMD_RE = /(?:^|\/)(?:sh|bash)$/;
const PROCESS_KILL_WORD_RE = /\b(?:pkill|killall)\b/;

const RESTORE_IDENT_RE = /^(?:prev|saved|orig|original|old|initial|prior|backup)/i;

const JS_COMS_ISOLATION_OP_RE =
  /\bwithIsolatedComsEnv\s*\(|\bdelete\s+process\.env(?:\.PI_COMS_CONTAINER_NAME|\[\s*["']PI_COMS_CONTAINER_NAME["']\s*\])|\bprocess\.env(?:\.PI_COMS_CONTAINER_NAME|\[\s*["']PI_COMS_CONTAINER_NAME["']\s*\])\s*=\s*(?:undefined|""|'')/;

const PY_HOME_ISOLATION_OP_RE =
  /\bmonkeypatch\.setattr\(\s*(?:Path|pathlib\.Path)\s*,\s*["']home["']|\bmonkeypatch\.setenv\(\s*["']HOME["']|\bpatch(?:\.object)?\([^)]*["'](?:pathlib\.)?Path\.home["']|\bpatch\.object\(\s*Path\s*,\s*["']home["']/;

const PY_COMS_ISOLATION_OP_RE =
  /\bmonkeypatch\.delenv\(\s*["']PI_COMS_CONTAINER_NAME["']|\bos\.environ\.pop\(\s*["']PI_COMS_CONTAINER_NAME["']|\bdel\s+os\.environ\[\s*["']PI_COMS_CONTAINER_NAME["']\s*\]|\bmonkeypatch\.setenv\(\s*["']PI_COMS_CONTAINER_NAME["']\s*,\s*(?:""|'')\s*\)/;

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
  for (const suffix of DECLARATION_SUFFIXES) {
    if (relPosix.endsWith(suffix)) return null;
  }
  const ext = path.extname(relPosix).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (PY_EXTENSIONS.has(ext)) return "py";
  return null;
}

/**
 * Shared file-eligibility predicate used by BOTH `discoverTestFiles` (CI/npm)
 * and explicit-file CLI mode (pre-commit) so both gates scan the exact same set.
 */
export function isScannedTestFile(relPosix) {
  const normalized = toPosix(relPosix);
  if (!SCANNED_TEST_PATH_RE.test(normalized)) return false;
  if (isExcludedRelPath(normalized)) return false;
  return languageForFile(normalized) !== null;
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
 * Discover all unit test files under a repository root using the exact same
 * eligibility predicate as explicit-file pre-commit invocations.
 *
 * @param {string} rootDir
 * @returns {string[]} Absolute file paths sorted deterministically
 */
export function discoverTestFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const found = [];

  const checkRel = (full) => isScannedTestFile(toPosix(path.relative(absRoot, full)));

  walkDir(path.join(absRoot, "tests"), checkRel, found);

  const packagesDir = path.join(absRoot, "packages");
  if (fs.existsSync(packagesDir)) {
    const pkgEntries = fs.readdirSync(packagesDir, { withFileTypes: true });
    pkgEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const pkg of pkgEntries) {
      if (!pkg.isDirectory() || SKIP_DIRS.has(pkg.name)) continue;
      for (const testDirName of ["tests", "test"]) {
        walkDir(path.join(packagesDir, pkg.name, testDirName), checkRel, found);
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
 * collect audited `test-isolation-ok` directives from actual comment tokens,
 * and track JS template-literal body lines.
 */
function preprocessSource(content, lang) {
  const rawLines = content.split(/\r?\n/);
  const validEscapeLines = new Set();
  const invalidEscapeLines = [];
  const commentOnlyLines = new Set();
  const templateContentLines = new Set();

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
          if (next === "\n") {
            line += 1;
            templateContentLines.add(line);
          }
          i += 1;
        } else if (ch === "`") {
          inTemplate = false;
        } else if (ch === "\n") {
          line += 1;
          templateContentLines.add(line);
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
    return { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines, templateContentLines };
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
  return { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines, templateContentLines };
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
 * Verify that `keyName` is assigned an explicit isolated value (NOT inheriting
 * host `process.env.*` / `os.environ.*`, `undefined`/`None`, or a hardcoded home path).
 */
function hasIsolatedEnvValue(expr, keyName, lang) {
  if (lang === "js") {
    const propRe = new RegExp(`(?:^|[,{\\s])["']?${keyName}["']?\\s*:\\s*([^,}\\n]+)`);
    const assignRe = new RegExp(`(?:\\.${keyName}|\\[\\s*["']${keyName}["']\\s*\\])\\s*=\\s*([^;\\n]+)`);
    const match = propRe.exec(expr) ?? assignRe.exec(expr);
    if (!match) return false;
    const val = match[1].trim();
    if (!val || val === "undefined" || val === "null") return false;
    if (/\bprocess\.env\b/.test(val)) return false;
    if (JS_HARDCODED_HOME_QUOTED_RE.test(val)) return false;
    return true;
  }
  const pyDictRe = new RegExp(`["']${keyName}["']\\s*:\\s*([^,}\\n]+)`);
  const pyAssignRe = new RegExp(`\\[\\s*["']${keyName}["']\\s*\\]\\s*=\\s*([^\\n]+)`);
  const match = pyDictRe.exec(expr) ?? pyAssignRe.exec(expr);
  if (!match) return false;
  const val = match[1].trim();
  if (!val || val === "None") return false;
  if (/\bos\.environ\b|\bos\.getenv\b/.test(val)) return false;
  if (PY_HARDCODED_HOME_QUOTED_RE.test(val)) return false;
  return true;
}

function hasIsolatedChildGuards(expr, lang) {
  return (
    hasIsolatedEnvValue(expr, "XDG_CONFIG_HOME", lang) ||
    hasIsolatedEnvValue(expr, "GIT_CONFIG_GLOBAL", lang) ||
    hasIsolatedEnvValue(expr, "GIT_CONFIG_SYSTEM", lang) ||
    hasIsolatedEnvValue(expr, "GIT_CONFIG_NOSYSTEM", lang)
  );
}

/**
 * Extract raw string literal contents (single, double, JS template, or Python
 * triple-quoted) from an expression snippet, preserving escaped characters.
 */
function extractStringLiterals(expr, lang = "js") {
  const literals = [];
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (lang === "py" && (ch === "'" || ch === '"') && expr[i + 1] === ch && expr[i + 2] === ch) {
      const delim = ch + ch + ch;
      let buf = "";
      i += 3;
      while (i < expr.length) {
        if (expr[i] === "\\" && i + 1 < expr.length) {
          buf += expr[i] + expr[i + 1];
          i += 2;
          continue;
        }
        if (expr.slice(i, i + 3) === delim) {
          i += 2;
          break;
        }
        buf += expr[i];
        i += 1;
      }
      literals.push(buf);
      continue;
    }
    if (ch === "'" || ch === '"' || (lang === "js" && ch === "`")) {
      const quote = ch;
      let buf = "";
      i += 1;
      while (i < expr.length) {
        if (expr[i] === "\\" && i + 1 < expr.length) {
          buf += expr[i] + expr[i + 1];
          i += 2;
          continue;
        }
        if (expr[i] === quote) break;
        buf += expr[i];
        i += 1;
      }
      literals.push(buf);
    }
  }
  return literals;
}

/**
 * Extract the expression value following `:` in an object property on a single line,
 * respecting nested parens/brackets/braces and quoted strings.
 */
function extractPropValue(line, colonIdx) {
  let depth = 0;
  let quote = null;
  let start = colonIdx + 1;
  while (start < line.length && /\s/.test(line[start])) start += 1;
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i];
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
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return line.slice(start, i).trim();
      depth -= 1;
    } else if ((ch === "," || ch === ";") && depth === 0) {
      return line.slice(start, i).trim();
    }
  }
  return line.slice(start).trim();
}

function isIsolatedWsLockfileValue(rawVal) {
  const val = rawVal.trim().replace(/;$/, "").trim();
  if (!val) return false;
  if (/^(?:undefined|null|""|''|``)$/.test(val)) return false;
  if (/^(?:string|unknown|any)\b/.test(val)) return false;
  if (/\bprocess\.env\b/.test(val)) return false;
  if (JS_HARDCODED_HOME_QUOTED_RE.test(val)) return false;
  if (RESTORE_IDENT_RE.test(val)) return false;
  return true;
}

/**
 * Return true if `objExpr` is a JS object literal with a top-level (depth-0)
 * property `propName` whose value is not `undefined` or `null`.
 */
function hasTopLevelNonNullProp(objExpr, propName) {
  const trimmed = objExpr.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const entries = splitTopLevelArgs(`(${trimmed.slice(1, -1)})`);
  const propRe = new RegExp(
    `^(?:["']?${propName}["']?\\s*:(?!\\s*(?:undefined|null)\\b)\\s*\\S|${propName}\\s*$)`,
  );
  return entries.some((entry) => propRe.test(entry.trim()));
}

/**
 * Return true when a `PI_WS_LOCKFILE: ...` object property sits inside an
 * env-setup context (`withSavedEnv`, `isolatedChildEnv`, `env:`, `Object.assign(process.env, ...)`).
 */
function hasWsLockfileEnvContext(codeLines, lineIdx) {
  const start = Math.max(0, lineIdx - 12);
  const windowText = codeLines.slice(start, lineIdx + 1).join("\n");
  return /\b(?:withSavedEnv|isolatedChildEnv|isolatedGitEnv)\s*\(|\benv\s*[:=]|\bObject\.assign\s*\(\s*process\.env\b/.test(
    windowText,
  );
}

/**
 * Return true if a JS/TS path expression targets a relative or real-repo
 * `reload.flag` path (without false-positiving on temp-dir paths like
 * `path.join(tmpDir, ".pi", "run", "reload.flag")` or
 * `path.join(tmpDir, path.join(".pi", "run", "reload.flag"))`).
 */
function isJsRealReloadFlagExpr(rawExpr) {
  const expr = rawExpr.trim().replace(/;$/, "").trim();
  if (!/reload\.flag/.test(expr)) return false;
  if (/^["'`](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["'`]$/.test(expr)) return true;
  if (/^(?:path\.)?(?:join|resolve)\s*\(\s*["'`](?:\.\/)?\.pi(?:\/(?:run|tmp))?["'`]/.test(expr)) {
    return true;
  }
  const exprNoStrings = stripStringContents(expr);
  if (
    /\bprocess\.cwd\s*\(\s*\)/.test(exprNoStrings) ||
    /\bREPO_ROOT\b/.test(exprNoStrings) ||
    /\$\{\s*(?:REPO_ROOT|process\.cwd\s*\(\s*\))\s*\}/.test(expr)
  ) {
    return true;
  }
  return false;
}

/**
 * Return true if a Python RHS expression builds a relative or real-repo
 * `reload.flag` path (not joined under `tmp_path` or a temp directory variable).
 */
function isPyRealReloadFlagRhs(rawRhs) {
  const rhs = rawRhs.trim();
  if (!/reload\.flag/.test(rhs)) return false;
  if (/^(?:[frFR]{1,2})?["'](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["']$/.test(rhs)) return true;
  if (
    /^(?:pathlib\.)?Path\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi(?:\/(?:run|tmp)(?:\/reload\.flag)?)?["']/.test(
      rhs,
    )
  ) {
    return true;
  }
  if (/^os\.path\.join\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi(?:\/(?:run|tmp))?["']/.test(rhs)) {
    return true;
  }
  if (/\bREPO_ROOT\b|\b(?:pathlib\.)?Path\.cwd\s*\(\s*\)|\bos\.getcwd\s*\(\s*\)/.test(rhs)) {
    return true;
  }
  return false;
}

/**
 * Return true if a Python line directly mutates a relative or real-repo
 * `reload.flag` path without going through a tracked variable.
 */
function isPyDirectReloadFlagMutation(line) {
  if (!/reload\.flag/.test(line)) return false;
  const hasRealTarget =
    /(?<![/,]\s*)\b(?:pathlib\.)?Path\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi(?:\/(?:run|tmp)(?:\/reload\.flag)?)?["']/.test(
      line,
    ) ||
    /(?<!,\s*)\bos\.path\.join\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi(?:\/(?:run|tmp))?["']/.test(line) ||
    /\bREPO_ROOT\b|\b(?:pathlib\.)?Path\.cwd\s*\(\s*\)|\bos\.getcwd\s*\(\s*\)/.test(line);

  if (hasRealTarget) {
    if (PY_RELOAD_FLAG_METHOD_RE.test(line)) return true;
    if (/\.open\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) return true;
    if (/\bopen\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) return true;
    if (/\b(?:os\.remove|os\.unlink)\s*\(/.test(line)) return true;
    if (
      /\b(?:shutil\.copy\w*|shutil\.move)\s*\([^,]+,[^)]*(?:\bREPO_ROOT\b|Path\.cwd\(\)|os\.getcwd\(\)|\.pi)/.test(
        line,
      )
    ) {
      return true;
    }
    if (/\bshutil\.move\s*\(\s*(?:[^,]*reload\.flag)/.test(line)) return true;
  }

  // Relative string literal passed directly to open / os.remove / os.unlink / shutil.copy* / shutil.move
  if (
    /\bopen\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["']/.test(line) &&
    PY_OPEN_WRITE_MODE_RE.test(line)
  ) {
    return true;
  }
  if (
    /\b(?:os\.remove|os\.unlink)\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["']/.test(
      line,
    )
  ) {
    return true;
  }
  if (
    /\b(?:shutil\.copy\w*|shutil\.move)\s*\([^,]+,\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["']/.test(
      line,
    )
  ) {
    return true;
  }
  if (
    /\bshutil\.move\s*\(\s*(?:[frFR]{1,2})?["'](?:\.\/)?\.pi\/(?:run|tmp)\/reload\.flag["']/.test(line)
  ) {
    return true;
  }
  return false;
}

/**
 * Find named JS/TS helper functions in `joined` whose own body performs a real
 * COMS isolation operation (`withIsolatedComsEnv` or clearing `PI_COMS_CONTAINER_NAME`).
 */
function collectJsComsHelperFns(joined) {
  const helpers = new Set();
  const fnRe =
    /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(/g;
  for (const m of joined.matchAll(fnRe)) {
    const fnName = m[1] ?? m[2];
    if (!fnName) continue;
    const openParenIdx = m.index + m[0].length - 1;
    const paramsText = extractBalanced(joined, openParenIdx, "(", ")");
    let cursor = openParenIdx + paramsText.length;
    if (m[2]) {
      const arrowIdx = joined.indexOf("=>", cursor);
      if (arrowIdx === -1 || arrowIdx - cursor > 200) continue;
      cursor = arrowIdx + 2;
    }
    const bodyBraceIdx = joined.indexOf("{", cursor);
    if (bodyBraceIdx === -1 || bodyBraceIdx - cursor > 250) continue;
    const body = extractBalanced(joined, bodyBraceIdx, "{", "}", 8000);
    if (JS_COMS_ISOLATION_OP_RE.test(body)) {
      helpers.add(fnName);
    }
  }
  return helpers;
}

/**
 * Check a JavaScript / TypeScript test file for all isolation rules.
 */
function checkJsSource(relPath, codeLines, validEscapeLines, commentOnlyLines, templateContentLines) {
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

  const comsHelperFns = collectJsComsHelperFns(joined);
  const comsHelperCallRe =
    comsHelperFns.size > 0
      ? new RegExp(`\\b(?:${[...comsHelperFns].join("|")})\\s*\\(`)
      : null;

  // Precompute multi-line `const <var> = { ... GIT_CONFIG_GLOBAL: <isolated> ... }` line numbers.
  const multilineIsolatedGitDefLine = new Map();
  const gitEnvObjDefRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{/g;
  for (const m of joined.matchAll(gitEnvObjDefRe)) {
    const defLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[defLine - 1];
    if (isInsideInlineQuote(codeLines[defLine - 1], colOnLine)) continue;
    const braceIdx = m.index + m[0].length - 1;
    const objText = extractBalanced(joined, braceIdx, "{", "}");
    if (hasIsolatedEnvValue(objText, "GIT_CONFIG_GLOBAL", "js")) {
      multilineIsolatedGitDefLine.set(defLine, m[1]);
    }
  }

  // Scope tree for column-accurate JS scoping (prevents same-line callback
  // assignments from leaking to outer scopes and prevents sibling-test bleed).
  const scopes = [];
  const createScope = (parentId, isBeforeHook, initialIsoGitVar = null) => {
    const id = scopes.length;
    const isolatedGitEnvVars = new Set();
    if (initialIsoGitVar) isolatedGitEnvVars.add(initialIsoGitVar);
    const scope = {
      id,
      parentId,
      isBeforeHook,
      hasHomeIsolation: false,
      hasComsIsolation: false,
      wsLockfileSetAtOffset: Infinity,
      homedirVars: new Set(),
      realRepoVars: new Set(),
      reloadFlagVars: new Set(),
      processKillVars: new Set(),
      resolvedProjectVars: new Set(),
      hardcodedHomeVars: new Set(),
      projectSettingsVars: new Set(),
      isolatedGitEnvVars,
    };
    scopes.push(scope);
    return scope;
  };

  const rootScope = createScope(-1, false);
  const scopeStack = [rootScope];

  // Per-line snapshots & scope id maps
  const lineStartScopeId = new Array(codeLines.length).fill(0);
  const lineBraceEvents = new Array(codeLines.length);
  const lineHomeIsolatedAtEnd = new Array(codeLines.length).fill(false);
  const lineHomedirVars = new Array(codeLines.length);
  const lineRealRepoVars = new Array(codeLines.length);
  const lineReloadFlagVars = new Array(codeLines.length);
  const lineProcessKillVars = new Array(codeLines.length);
  const lineResolvedProjectVars = new Array(codeLines.length);
  const lineHardcodedHomeVars = new Array(codeLines.length);
  const lineProjectSettingsVars = new Array(codeLines.length);
  const lineIsolatedGitEnvVars = new Array(codeLines.length);

  const isScopeOrAncestor = (scopeId, prop) => {
    let cur = scopeId;
    while (cur >= 0) {
      if (scopes[cur][prop]) return true;
      cur = scopes[cur].parentId;
    }
    return false;
  };

  const isWsLockfileIsolatedAtOffset = (scopeId, offset) => {
    let cur = scopeId;
    while (cur >= 0) {
      if (scopes[cur].wsLockfileSetAtOffset < offset) return true;
      cur = scopes[cur].parentId;
    }
    return false;
  };

  const markWsLockfileOffset = (scopeId, offset) => {
    const sc = scopes[scopeId];
    if (offset < sc.wsLockfileSetAtOffset) sc.wsLockfileSetAtOffset = offset;
    if (sc.isBeforeHook && sc.parentId >= 0) {
      const parent = scopes[sc.parentId];
      if (offset < parent.wsLockfileSetAtOffset) parent.wsLockfileSetAtOffset = offset;
    }
  };

  const unionScopeProp = (scopeId, prop) => {
    const out = new Set();
    let cur = scopeId;
    while (cur >= 0) {
      for (const v of scopes[cur][prop]) out.add(v);
      cur = scopes[cur].parentId;
    }
    return out;
  };

  const markScopeFlag = (scopeId, prop) => {
    const sc = scopes[scopeId];
    sc[prop] = true;
    if (sc.isBeforeHook && sc.parentId >= 0) {
      scopes[sc.parentId][prop] = true;
    }
  };

  const scopeAtColumn = (lineIdx, col) => {
    let sid = lineStartScopeId[lineIdx];
    for (const ev of lineBraceEvents[lineIdx]) {
      if (ev.col >= col) break;
      sid = ev.afterScopeId;
    }
    return sid;
  };

  // Pass 1: build column-exact brace scope transitions and collect scoped
  // isolation flags + variable bindings.
  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    const lineNum = i + 1;
    lineStartScopeId[i] = scopeStack[scopeStack.length - 1].id;

    // Detect default-parameter git env bindings (e.g. `function git(args, env = isolatedGitEnv())`)
    const varDeclPreview = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=/.exec(line);
    const gitParamMatch =
      /\b([A-Za-z_$][\w$]*)\s*(?::[^=,)]+)?=\s*(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.exec(line);
    const paramIsoGitVar =
      gitParamMatch && !isInsideInlineQuote(line, gitParamMatch.index) && !varDeclPreview
        ? gitParamMatch[1]
        : null;
    const startsBeforeHook = /\b(?:before|beforeEach)\s*\(/.test(line);

    const events = [];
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
        const parent = scopeStack[scopeStack.length - 1];
        const nextScope = createScope(parent.id, startsBeforeHook && events.length === 0, paramIsoGitVar);
        scopeStack.push(nextScope);
        events.push({ col: c, afterScopeId: nextScope.id });
      } else if (ch === "}" && scopeStack.length > 1) {
        scopeStack.pop();
        events.push({ col: c, afterScopeId: scopeStack[scopeStack.length - 1].id });
      }
    }
    lineBraceEvents[i] = events;

    // HOME isolation (`process.env.HOME = <temp>` or `withIsolatedHome(`)
    const homeAssignMatch = /\bprocess\.env(?:\.HOME|\[\s*["']HOME["']\s*\])\s*=\s*([^;\n}]+)/.exec(line);
    if (
      homeAssignMatch &&
      !isInsideInlineQuote(line, homeAssignMatch.index) &&
      !isHomeRestoreAssignment(homeAssignMatch[1]) &&
      !JS_HARDCODED_HOME_QUOTED_RE.test(homeAssignMatch[1])
    ) {
      markScopeFlag(scopeAtColumn(i, homeAssignMatch.index), "hasHomeIsolation");
    }
    const helperHomeMatch = /\bwithIsolatedHome\s*\(/.exec(line);
    if (helperHomeMatch && !isInsideInlineQuote(line, helperHomeMatch.index)) {
      markScopeFlag(scopeAtColumn(i, helperHomeMatch.index), "hasHomeIsolation");
    }

    // COMS isolation (`withIsolatedComsEnv(`, deleting/clearing `PI_COMS_CONTAINER_NAME`,
    // or calling a helper function defined in this file that isolates COMS)
    const comsOpMatch = JS_COMS_ISOLATION_OP_RE.exec(line);
    if (comsOpMatch && !isInsideInlineQuote(line, comsOpMatch.index)) {
      markScopeFlag(scopeAtColumn(i, comsOpMatch.index), "hasComsIsolation");
    } else if (comsHelperCallRe) {
      const helperCallMatch = comsHelperCallRe.exec(line);
      if (
        helperCallMatch &&
        !isInsideInlineQuote(line, helperCallMatch.index) &&
        !/^\s*(?:async\s+)?function\b/.test(line)
      ) {
        markScopeFlag(scopeAtColumn(i, helperCallMatch.index), "hasComsIsolation");
      }
    }

    // WS lockfile isolation (`process.env.PI_WS_LOCKFILE = <val>` or env-context `PI_WS_LOCKFILE: <val>`)
    const wsLockAssignMatch =
      /\bprocess\.env(?:\.PI_WS_LOCKFILE|\[\s*["']PI_WS_LOCKFILE["']\s*\])\s*=\s*([^;\n}]+)/.exec(line);
    if (
      wsLockAssignMatch &&
      !isInsideInlineQuote(line, wsLockAssignMatch.index) &&
      isIsolatedWsLockfileValue(wsLockAssignMatch[1])
    ) {
      markWsLockfileOffset(
        scopeAtColumn(i, wsLockAssignMatch.index),
        lineStarts[i] + wsLockAssignMatch.index,
      );
    }
    const wsLockPropMatch = /(?:^|[,{\s])["']?PI_WS_LOCKFILE["']?\s*:/.exec(line);
    if (wsLockPropMatch && !isInsideInlineQuote(line, wsLockPropMatch.index)) {
      const colonIdx = wsLockPropMatch.index + wsLockPropMatch[0].length - 1;
      const propVal = extractPropValue(line, colonIdx);
      if (isIsolatedWsLockfileValue(propVal) && hasWsLockfileEnvContext(codeLines, i)) {
        const propScopeId = scopeAtColumn(i, colonIdx);
        const propScope = scopes[propScopeId];
        // Mark the enclosing block scope when inside an env object literal like `withSavedEnv({ PI_WS_LOCKFILE: ... })`.
        markWsLockfileOffset(
          propScope.parentId >= 0 ? propScope.parentId : propScopeId,
          lineStarts[i] + colonIdx,
        );
      }
    }

    // Collect RHS text for single-line or multi-line declarations/reassignments
    const collectMultilineRhs = (initialRhs, lineIdx) => {
      let combined = initialRhs;
      if (combined.trim() === "" || /[=(,?:]$/.test(combined.trim())) {
        for (let k = lineIdx + 1; k < Math.min(codeLines.length, lineIdx + 5); k += 1) {
          const nextLine = codeLines[k];
          combined += " " + nextLine;
          if (/[;)]/.test(nextLine) && !/[=(,?:]$/.test(nextLine.trim())) break;
        }
      }
      return combined;
    };

    // Scoped variable declarations
    const varAssign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/.exec(line);
    if (varAssign && !isInsideInlineQuote(line, varAssign.index)) {
      const [, varName, rawRhs] = varAssign;
      const rhs = collectMultilineRhs(rawRhs, i);
      const declScopeId = scopeAtColumn(i, varAssign.index);
      const declScope = scopes[declScopeId];
      const homeIsoHere = isScopeOrAncestor(declScopeId, "hasHomeIsolation");

      declScope.homedirVars.delete(varName);
      declScope.realRepoVars.delete(varName);
      declScope.reloadFlagVars.delete(varName);
      declScope.processKillVars.delete(varName);
      declScope.resolvedProjectVars.delete(varName);
      declScope.hardcodedHomeVars.delete(varName);
      declScope.projectSettingsVars.delete(varName);
      declScope.isolatedGitEnvVars.delete(varName);

      if (JS_HOME_CALL_RE.test(rhs) && !homeIsoHere) {
        declScope.homedirVars.add(varName);
      }
      if (
        (/\bprocess\.cwd\s*\(\s*\)/.test(rhs) && /["'`]\.pi\b/.test(rhs)) ||
        /\b(?:path\.)?(?:join|resolve)\s*\(\s*REPO_ROOT\b/.test(rhs) ||
        /`\$\{REPO_ROOT\}\//.test(rhs)
      ) {
        declScope.realRepoVars.add(varName);
      }
      if (
        isJsRealReloadFlagExpr(rhs) ||
        matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(declScopeId, "reloadFlagVars")) ||
        (/reload\.flag/.test(rhs) &&
          matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(declScopeId, "realRepoVars")))
      ) {
        declScope.reloadFlagVars.add(varName);
      }
      const rhsLits = extractStringLiterals(rhs, "js");
      if (
        rhsLits.some((s) => PROCESS_KILL_CMD_RE.test(s.trim()) || PROCESS_KILL_WORD_RE.test(s)) ||
        matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(declScopeId, "processKillVars"))
      ) {
        declScope.processKillVars.add(varName);
      }
      if (
        JS_RESOLVED_PROJECT_PATH_RE.test(rhs) ||
        matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(declScopeId, "resolvedProjectVars"))
      ) {
        declScope.resolvedProjectVars.add(varName);
      }
      if (JS_HARDCODED_HOME_PATH_ARG_RE.test(rhs.trim())) {
        declScope.hardcodedHomeVars.add(varName);
      }
      if (/pi-config-settings\.json/.test(rhs) && /\.pi\b/.test(rhs)) {
        declScope.projectSettingsVars.add(varName);
      }
      if (
        /\b(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.test(rhs) ||
        hasIsolatedEnvValue(rhs, "GIT_CONFIG_GLOBAL", "js") ||
        multilineIsolatedGitDefLine.get(lineNum) === varName
      ) {
        declScope.isolatedGitEnvVars.add(varName);
      }
    } else {
      const bareGitAssign = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:isolatedGitEnv|isolatedChildEnv|buildSafeGitEnv)\s*\(/.exec(
        line,
      );
      if (bareGitAssign && !isInsideInlineQuote(line, bareGitAssign.index)) {
        const sc = scopes[scopeAtColumn(i, bareGitAssign.index)];
        sc.isolatedGitEnvVars.add(bareGitAssign[1]);
      }
      const bareAssign = /(?:^|[;{}])\s*([A-Za-z_$][\w$]*)\s*=(?!=)\s*(.*)$/.exec(line);
      if (bareAssign && !isInsideInlineQuote(line, bareAssign.index)) {
        const [, varName, rawRhs] = bareAssign;
        const rhs = collectMultilineRhs(rawRhs, i);
        const assignScopeId = scopeAtColumn(i, bareAssign.index);
        const sc = scopes[assignScopeId];
        sc.reloadFlagVars.delete(varName);
        sc.processKillVars.delete(varName);
        if (
          isJsRealReloadFlagExpr(rhs) ||
          matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(assignScopeId, "reloadFlagVars")) ||
          (/reload\.flag/.test(rhs) &&
            matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(assignScopeId, "realRepoVars")))
        ) {
          sc.reloadFlagVars.add(varName);
        }
        const bareRhsLits = extractStringLiterals(rhs, "js");
        if (
          bareRhsLits.some((s) => PROCESS_KILL_CMD_RE.test(s.trim()) || PROCESS_KILL_WORD_RE.test(s)) ||
          matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(assignScopeId, "processKillVars"))
        ) {
          sc.processKillVars.add(varName);
        }
        if (
          JS_RESOLVED_PROJECT_PATH_RE.test(rhs) ||
          matchesAnyIdentifier(stripStringContents(rhs), unionScopeProp(assignScopeId, "resolvedProjectVars"))
        ) {
          sc.resolvedProjectVars.add(varName);
        }
      }
    }

    const endScopeId = scopeStack[scopeStack.length - 1].id;
    lineHomeIsolatedAtEnd[i] = isScopeOrAncestor(endScopeId, "hasHomeIsolation");
    lineHomedirVars[i] = unionScopeProp(endScopeId, "homedirVars");
    lineRealRepoVars[i] = unionScopeProp(endScopeId, "realRepoVars");
    lineReloadFlagVars[i] = unionScopeProp(endScopeId, "reloadFlagVars");
    lineProcessKillVars[i] = unionScopeProp(endScopeId, "processKillVars");
    lineResolvedProjectVars[i] = unionScopeProp(endScopeId, "resolvedProjectVars");
    lineHardcodedHomeVars[i] = unionScopeProp(endScopeId, "hardcodedHomeVars");
    lineProjectSettingsVars[i] = unionScopeProp(endScopeId, "projectSettingsVars");
    lineIsolatedGitEnvVars[i] = unionScopeProp(endScopeId, "isolatedGitEnvVars");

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
      const callScopeId = scopeAtColumn(i, sidMatch.index);
      const homeIsoAtCall = isScopeOrAncestor(callScopeId, "hasHomeIsolation");

      if (!isRestoreCall && !homeIsoAtCall) {
        // Allow ONLY when `setGlobalSessionId(...)` is inside a template-literal
        // `--eval` child script whose closing template is immediately followed
        // (in the same test block, before any sibling test) by `isolatedChildEnv(`.
        let inIsolatedEvalChild = false;
        if (templateContentLines.has(lineNum)) {
          let sawClosingBacktick = false;
          for (let k = i; k < Math.min(codeLines.length, i + 25); k += 1) {
            const probe = codeLines[k];
            if (k > i && /\b(?:it|test|describe)\s*\(/.test(probe)) break;
            if (!sawClosingBacktick && probe.includes("`")) {
              sawClosingBacktick = true;
            }
            if (sawClosingBacktick && /\bisolatedChildEnv\s*\(/.test(probe)) {
              inIsolatedEvalChild = true;
              break;
            }
          }
        }
        if (!inIsolatedEvalChild) {
          addViolation(
            RULES.DIRECT_HOME_IO,
            lineNum,
            "setGlobalSessionId() called without isolating process.env.HOME to a temp directory",
          );
        }
      }
    }
  }

  // ── Rule 2c: ModelRuntime.create(...) without valid isolated authPath / agentDir ──
  // Without an explicit temp `authPath`, `ModelRuntime.create()` falls back
  // to `~/.pi/agent/auth.json` and creates `<HOME>/.pi/agent/auth.json.lock`
  // inside the user's real home directory.
  const modelRuntimeCreateRe = /\bModelRuntime\.create\s*\(/g;
  for (const m of joined.matchAll(modelRuntimeCreateRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;
    const parenIdx = m.index + m[0].length - 1;
    const callArgs = extractBalanced(joined, parenIdx, "(", ")");
    const propMatch = /(?:^|[{,\s])(authPath|agentDir)\s*:\s*([^,}\n]+)/.exec(callArgs);
    const propVal = propMatch?.[2]?.trim() ?? "";
    const missingOrUnset = !propMatch || /^(?:undefined|null|""|''|``)$/.test(propVal);
    const pointsToRealHome =
      /\b(?:homedir|os\.homedir)\s*\(\s*\)/.test(propVal) ||
      JS_HARDCODED_HOME_QUOTED_RE.test(propVal);
    if (missingOrUnset || pointsToRealHome) {
      addViolation(
        RULES.DIRECT_HOME_IO,
        startLine,
        "ModelRuntime.create() called without explicit temp `authPath` — falls back to real ~/.pi/agent/auth.json.lock",
      );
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
      !hasIsolatedChildGuards(objText, "js")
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
      !hasIsolatedChildGuards(objText, "js")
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
    if (homeSetRe.test(windowText) && !hasIsolatedChildGuards(windowText, "js")) {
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

    const callScopeId = scopeAtColumn(callLine - 1, colOnLine);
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
    const scopedHardcodedVars = lineHardcodedHomeVars[callLine - 1];
    for (const arg of candidateArgsForRule1) {
      const trimmedArg = arg.trim();
      if (
        JS_HARDCODED_HOME_PATH_ARG_RE.test(trimmedArg) ||
        matchesAnyIdentifier(stripStringContents(trimmedArg), scopedHardcodedVars)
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
    if (!isScopeOrAncestor(callScopeId, "hasHomeIsolation") && !lineHomeIsolatedAtEnd[callLine - 1]) {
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

    // Rule 9: mutating a real-repo / relative reload.flag path (checked before Rule 5 to avoid duplicate real-repo-write)
    const reloadFlagCandidateArgs =
      opName === "renameSync" || opName === "rename" ? [args[0] ?? "", args[1] ?? ""] : [targetArg];
    const writesRealReloadFlag = reloadFlagCandidateArgs.some((arg) => {
      const argNoStrings = stripStringContents(arg);
      return (
        isJsRealReloadFlagExpr(arg) ||
        matchesAnyIdentifier(argNoStrings, lineReloadFlagVars[callLine - 1]) ||
        (/reload\.flag/.test(arg) && matchesAnyIdentifier(argNoStrings, lineRealRepoVars[callLine - 1]))
      );
    });

    // Rule 5: writing under process.cwd()/.pi, REPO_ROOT, or resolved repo/settings paths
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
    const writesResolvedProjectPath =
      JS_RESOLVED_PROJECT_PATH_RE.test(targetArgNoStrings) ||
      matchesAnyIdentifier(targetArgNoStrings, lineResolvedProjectVars[callLine - 1]);
    if (writesRealReloadFlag) {
      addViolation(
        RULES.REAL_RELOAD_FLAG_WRITE,
        callLine,
        `${opName}() mutates a real-repo or relative reload.flag path; stage reload flags inside makeTempDir() instead`,
      );
    } else if (writesCwdPi || writesRepoRoot || writesTrackedRepoVar) {
      addViolation(
        RULES.REAL_REPO_WRITE,
        callLine,
        `${opName}() writes directly under process.cwd()/.pi or REPO_ROOT; stage fixtures in makeTempDir() instead`,
      );
    } else if (writesResolvedProjectPath) {
      addViolation(
        RULES.REAL_REPO_WRITE,
        callLine,
        `${opName}() mutates a path returned by a repo/settings resolver (which can resolve to the real checkout when TMPDIR is inside the repo); write to an explicit path inside makeTempDir() instead`,
      );
    }

    // Rule 6: writing .pi/pi-config-settings.json with coms_dir without scoped COMS env isolation
    const isProjectSettingsTarget =
      (/pi-config-settings\.json/.test(targetArg) && /\.pi\b/.test(targetArg)) ||
      matchesAnyIdentifier(targetArgNoStrings, lineProjectSettingsVars[callLine - 1]);
    if (
      (opName === "writeFileSync" || opName === "writeFile") &&
      isProjectSettingsTarget &&
      /\bcoms_dir\b/.test(args[1] ?? "") &&
      !isScopeOrAncestor(callScopeId, "hasComsIsolation")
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
      hasIsolatedEnvValue(callText, "GIT_CONFIG_GLOBAL", "js");
    if (hasInlineIsolation) continue;

    const callScopeId = scopeAtColumn(callLine - 1, colOnLine);
    const scopedGitEnvVars = unionScopeProp(callScopeId, "isolatedGitEnvVars");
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

  // ── Rule 7: unguarded-process-kill (JS/TS) ────────────────────────────
  const jsProcessCallRe = /\b(execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(/g;
  for (const m of joined.matchAll(jsProcessCallRe)) {
    const callLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[callLine - 1];
    const lineText = codeLines[callLine - 1];
    if (isInsideInlineQuote(lineText, colOnLine)) continue;
    if (/^\s*(?:import|export|async\s+function|function)\b/.test(lineText)) continue;

    const fnName = m[1];
    // Avoid false-positiving on RegExp.prototype.exec(...) or db.exec(...)
    if (fnName === "exec") {
      const prefix = lineText.slice(0, colOnLine);
      if (/\.\s*$/.test(prefix) && !/\b(?:child_process|childProcess|cp)\s*\.\s*$/.test(prefix)) {
        continue;
      }
    }

    const openParenIdx = m.index + m[0].length - 1;
    const callText = extractBalanced(joined, openParenIdx, "(", ")");
    const args = splitTopLevelArgs(callText);
    const firstArg = (args[0] ?? "").trim();

    const scopedKillVars = lineProcessKillVars[callLine - 1];
    let killsProcesses = false;
    if (fnName === "execSync" || fnName === "exec") {
      const lits = extractStringLiterals(firstArg, "js");
      killsProcesses =
        lits.some((s) => PROCESS_KILL_WORD_RE.test(s)) ||
        matchesAnyIdentifier(stripStringContents(firstArg), scopedKillVars);
    } else {
      const firstStrMatch = /^["'`]([\s\S]*)["'`]$/.exec(firstArg);
      const cmd = firstStrMatch ? firstStrMatch[1].trim() : "";
      if (
        PROCESS_KILL_CMD_RE.test(cmd) ||
        matchesAnyIdentifier(stripStringContents(firstArg), scopedKillVars)
      ) {
        killsProcesses = true;
      } else if (SHELL_CMD_RE.test(cmd)) {
        const restArgsText = args.slice(1).join(" ");
        const lits = extractStringLiterals(restArgsText, "js");
        if (
          lits.some((s) => s === "-c") &&
          (lits.some((s) => PROCESS_KILL_WORD_RE.test(s)) ||
            matchesAnyIdentifier(stripStringContents(restArgsText), scopedKillVars))
        ) {
          killsProcesses = true;
        }
      }
    }

    if (killsProcesses) {
      addViolation(
        RULES.UNGUARDED_PROCESS_KILL,
        callLine,
        `${fnName}() invokes pkill/killall in a test, which can kill live host or sibling-peer daemons; track and stop spawned child PIDs directly instead`,
      );
    }
  }

  // ── Rule 8: unguarded-ws-hub-register (JS/TS) ─────────────────────────
  const wsHubRegisterRe = /\b(?:registerWsHub|wsHubExtension)\s*\(/g;
  for (const m of joined.matchAll(wsHubRegisterRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    const lineText = codeLines[startLine - 1];
    if (isInsideInlineQuote(lineText, colOnLine)) continue;
    if (/^\s*(?:import|export|async\s+function|function)\b/.test(lineText)) continue;

    const openParenIdx = m.index + m[0].length - 1;
    const callArgs = extractBalanced(joined, openParenIdx, "(", ")");
    const callArgList = splitTopLevelArgs(callArgs);
    const hasStopProcessFn = hasTopLevelNonNullProp(callArgList[1] ?? "", "stopProcessFn");
    const callScopeId = scopeAtColumn(startLine - 1, colOnLine);
    if (!hasStopProcessFn && !isWsLockfileIsolatedAtOffset(callScopeId, m.index)) {
      addViolation(
        RULES.UNGUARDED_WS_HUB_REGISTER,
        startLine,
        "registerWsHub()/wsHubExtension() called without `stopProcessFn` override or isolated `PI_WS_LOCKFILE`; pass `stopProcessFn: () => false` or isolate `PI_WS_LOCKFILE` to a temp path",
      );
    }
  }

  return violations;
}

/**
 * Parse Python `def` blocks and `@pytest.fixture` metadata so HOME and COMS
 * isolation checks are scoped per function / fixture rather than file-wide.
 */
function parsePythonFunctionBlocks(codeLines) {
  const blocks = [];
  const homeIsoFixtures = new Set();
  const comsIsoFixtures = new Set();
  let autouseHomeIso = false;
  let autouseComsIso = false;

  let pendingFixture = null; // { autouse: boolean } | null

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = line.length - line.trimStart().length;

    if (trimmed.startsWith("@")) {
      if (/@pytest\.fixture\b/.test(trimmed)) {
        pendingFixture = { autouse: /\bautouse\s*=\s*True\b/.test(trimmed) };
      }
      continue;
    }

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\((.*)/.exec(trimmed);
    if (defMatch) {
      const name = defMatch[1];
      // Collect full parameter list across continuation lines until `):`
      let sigBuf = defMatch[2];
      let sigEnd = i;
      while (!/\)\s*(?:->[^:]+)?\s*:/.test(sigBuf) && sigEnd + 1 < codeLines.length) {
        sigEnd += 1;
        sigBuf += " " + codeLines[sigEnd].trim();
      }
      const paramChunk = sigBuf.split(/\)\s*(?:->[^:]+)?\s*:/)[0] ?? "";
      const params = new Set(
        paramChunk
          .split(",")
          .map((p) => p.trim().split(/[:=]/)[0].trim().replace(/^\*+/, ""))
          .filter(Boolean),
      );

      // Find end of block by indentation
      let endIdx = codeLines.length - 1;
      for (let j = sigEnd + 1; j < codeLines.length; j += 1) {
        const nextTrim = codeLines[j].trim();
        if (!nextTrim) continue;
        const nextIndent = codeLines[j].length - codeLines[j].trimStart().length;
        if (nextIndent <= indent) {
          endIdx = j - 1;
          break;
        }
      }

      const bodyText = codeLines.slice(sigEnd + 1, endIdx + 1).join("\n");
      const bodyHasHomeIso = PY_HOME_ISOLATION_OP_RE.test(bodyText);
      const bodyHasComsIso = PY_COMS_ISOLATION_OP_RE.test(bodyText);

      if (pendingFixture) {
        if (bodyHasHomeIso) {
          homeIsoFixtures.add(name);
          if (pendingFixture.autouse) autouseHomeIso = true;
        }
        if (bodyHasComsIso) {
          comsIsoFixtures.add(name);
          if (pendingFixture.autouse) autouseComsIso = true;
        }
      }

      blocks.push({
        name,
        startIdx: i,
        endIdx,
        params,
        bodyHasHomeIso,
        bodyHasComsIso,
      });
      pendingFixture = null;
      continue;
    }

    // Any non-decorator, non-def statement cancels pending fixture decorator
    pendingFixture = null;
  }

  return { blocks, homeIsoFixtures, comsIsoFixtures, autouseHomeIso, autouseComsIso };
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

  const { blocks, homeIsoFixtures, comsIsoFixtures, autouseHomeIso, autouseComsIso } =
    parsePythonFunctionBlocks(codeLines);

  // Map each line index to its innermost enclosing `def` block (or null for module scope).
  const lineBlock = new Array(codeLines.length).fill(null);
  for (const block of blocks) {
    for (let idx = block.startIdx; idx <= block.endIdx; idx += 1) {
      lineBlock[idx] = block;
    }
  }

  let currentBlock = null;
  let blockHomeIsoSeen = false;
  let blockComsIsoSeen = false;
  let homeVars = new Set();
  let realRepoVars = new Set();
  let reloadFlagVars = new Set();
  let processKillVars = new Set();
  const linePyKillVars = new Array(codeLines.length);

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    const lineNum = i + 1;
    const blk = lineBlock[i];

    if (blk !== currentBlock) {
      currentBlock = blk;
      blockHomeIsoSeen = false;
      blockComsIsoSeen = false;
      homeVars = new Set();
      realRepoVars = new Set();
      reloadFlagVars = new Set();
      processKillVars = new Set();
    }

    if (PY_HOME_ISOLATION_OP_RE.test(line)) {
      blockHomeIsoSeen = true;
    }
    if (PY_COMS_ISOLATION_OP_RE.test(line)) {
      blockComsIsoSeen = true;
    }

    const usesHomeFixture =
      blk !== null && [...blk.params].some((p) => homeIsoFixtures.has(p));
    const usesComsFixture =
      blk !== null && [...blk.params].some((p) => comsIsoFixtures.has(p));

    const homeIsolatedHere = autouseHomeIso || usesHomeFixture || blockHomeIsoSeen;
    const comsIsolatedHere =
      autouseComsIso || usesComsFixture || blockComsIsoSeen || (blk !== null && blk.bodyHasComsIso);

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

    // Track local variable bindings for Rule 2, Rule 5 & Rule 9 within the current block
    const assignMatch = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/.exec(line);
    if (assignMatch) {
      const [, varName, rhs] = assignMatch;
      homeVars.delete(varName);
      realRepoVars.delete(varName);
      reloadFlagVars.delete(varName);
      processKillVars.delete(varName);
      if (PY_HOME_CALL_RE.test(rhs) && !homeIsolatedHere) {
        homeVars.add(varName);
      }
      if (
        /\bREPO_ROOT\s*\//.test(rhs) ||
        (/\b(?:Path\.cwd\(\)|os\.getcwd\(\))/.test(rhs) && /["']\.pi\b/.test(rhs))
      ) {
        realRepoVars.add(varName);
      }
      const pyRhsLits = extractStringLiterals(rhs, "py");
      if (
        pyRhsLits.some((s) => PROCESS_KILL_CMD_RE.test(s.trim()) || PROCESS_KILL_WORD_RE.test(s)) ||
        matchesAnyIdentifier(stripStringContents(rhs), processKillVars)
      ) {
        processKillVars.add(varName);
      }
      if (
        isPyRealReloadFlagRhs(rhs) ||
        matchesAnyIdentifier(stripStringContents(rhs), reloadFlagVars) ||
        (/reload\.flag/.test(rhs) && matchesAnyIdentifier(stripStringContents(rhs), realRepoVars))
      ) {
        reloadFlagVars.add(varName);
      }
    }

    // ── Rule 2: direct-home-io (direct or via tracked var) ───────────────
    if (!homeIsolatedHere) {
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

    // ── Rule 9: real-reload-flag-write (checked before Rule 5 to avoid duplicate real-repo-write) ──
    const lineNoStrings = stripStringContents(line);
    let lineMutatesReloadFlagVar = false;
    for (const v of reloadFlagVars) {
      const methodOnVar = new RegExp(
        `\\b${v}\\s*(?:\\.(?:write_text|write_bytes|touch|unlink|rename|replace)\\s*\\(|\\.open\\s*\\()`,
      );
      const funcOnVar = new RegExp(
        `\\b(?:os\\.remove|os\\.unlink)\\s*\\(\\s*${v}\\b|\\b(?:shutil\\.copy\\w*|shutil\\.move)\\s*\\([^,]+,[^)]*\\b${v}\\b|\\bshutil\\.move\\s*\\(\\s*${v}\\b|\\bopen\\s*\\(\\s*${v}\\b`,
      );
      if (methodOnVar.test(lineNoStrings) && (!/\.open\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
        lineMutatesReloadFlagVar = true;
        break;
      }
      if (funcOnVar.test(lineNoStrings) && (!/\bopen\s*\(/.test(line) || PY_OPEN_WRITE_MODE_RE.test(line))) {
        lineMutatesReloadFlagVar = true;
        break;
      }
    }
    const lineMutatesRepoVarReloadFlag =
      !lineMutatesReloadFlagVar &&
      /reload\.flag/.test(line) &&
      matchesAnyIdentifier(lineNoStrings, realRepoVars) &&
      (PY_RELOAD_FLAG_METHOD_RE.test(line) ||
        (/\.open\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) ||
        (/\bopen\s*\(/.test(line) && PY_OPEN_WRITE_MODE_RE.test(line)) ||
        /\b(?:os\.remove|os\.unlink|shutil\.copy\w*|shutil\.move)\s*\(/.test(line));
    const lineMutatesReloadFlag =
      isPyDirectReloadFlagMutation(line) || lineMutatesReloadFlagVar || lineMutatesRepoVarReloadFlag;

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

    if (lineMutatesReloadFlag) {
      addViolation(
        RULES.REAL_RELOAD_FLAG_WRITE,
        lineNum,
        "mutates a real-repo or relative reload.flag path; stage reload flags under tmp_path instead",
      );
    } else if (lineMutatesDirect || lineMutatesRepoVar) {
      addViolation(
        RULES.REAL_REPO_WRITE,
        lineNum,
        "writes directly under REPO_ROOT or cwd/.pi; stage fixtures under tmp_path instead",
      );
    }

    linePyKillVars[i] = new Set(processKillVars);
    // ── Rule 6: unisolated-coms-dir ──────────────────────────────────────
    if (
      !comsIsolatedHere &&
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
    if (/["']HOME["']\s*:/.test(objText) && !hasIsolatedChildGuards(objText, "py")) {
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
    const windowText = codeLines.slice(startLine - 1, Math.min(codeLines.length, startLine + 25)).join("\n");
    const homeSetRe = new RegExp(`\\b${varName}\\[\\s*["']HOME["']\\s*\\]\\s*=`);
    if (homeSetRe.test(windowText) && !hasIsolatedChildGuards(windowText, "py")) {
      addViolation(
        RULES.UNISOLATED_CHILD_HOME,
        startLine,
        `${varName} copies os.environ and overrides HOME without isolating XDG_CONFIG_HOME / GIT_CONFIG_*`,
      );
    }
  }

  // ── Rule 7: unguarded-process-kill (Python) ───────────────────────────
  const pySubprocessRe = /\bsubprocess\.(run|Popen|call|check_call|check_output)\s*\(/g;
  for (const m of joined.matchAll(pySubprocessRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;

    const openParenIdx = m.index + m[0].length - 1;
    const callText = extractBalanced(joined, openParenIdx, "(", ")");
    const args = splitTopLevelArgs(callText);
    const cmdArg = (args[0] ?? "").trim().replace(/^args\s*=\s*/, "").trim();

    const pyKillVars = linePyKillVars[startLine - 1] ?? new Set();
    let killsProcesses = false;
    if (cmdArg.startsWith("[") || cmdArg.startsWith("(")) {
      const inner = cmdArg.slice(1, -1);
      const items = splitTopLevelArgs(`(${inner})`);
      const firstElem = (items[0] ?? "").trim();
      const firstMatch = /^(?:[frbuFRBU]{1,2})?(["'])([\s\S]*)\1$/.exec(firstElem);
      const cmd = firstMatch ? firstMatch[2].trim() : "";
      if (
        PROCESS_KILL_CMD_RE.test(cmd) ||
        matchesAnyIdentifier(stripStringContents(firstElem), pyKillVars)
      ) {
        killsProcesses = true;
      } else if (SHELL_CMD_RE.test(cmd)) {
        const restText = items.slice(1).join(" ");
        const restLits = extractStringLiterals(restText, "py");
        if (
          restLits.some((s) => s === "-c") &&
          (restLits.some((s) => PROCESS_KILL_WORD_RE.test(s)) ||
            matchesAnyIdentifier(stripStringContents(restText), pyKillVars))
        ) {
          killsProcesses = true;
        }
      }
    } else {
      const lits = extractStringLiterals(cmdArg, "py");
      killsProcesses =
        lits.some((s) => PROCESS_KILL_WORD_RE.test(s)) ||
        matchesAnyIdentifier(stripStringContents(cmdArg), pyKillVars);
    }

    if (killsProcesses) {
      addViolation(
        RULES.UNGUARDED_PROCESS_KILL,
        startLine,
        `subprocess.${m[1]}() invokes pkill/killall in a test, which can kill live host or sibling-peer daemons; terminate spawned process handles directly instead`,
      );
    }
  }

  const pyOsKillRe = /\bos\.(system|popen)\s*\(/g;
  for (const m of joined.matchAll(pyOsKillRe)) {
    const startLine = lineForOffset(lineStarts, m.index);
    const colOnLine = m.index - lineStarts[startLine - 1];
    if (isInsideInlineQuote(codeLines[startLine - 1], colOnLine)) continue;

    const openParenIdx = m.index + m[0].length - 1;
    const callText = extractBalanced(joined, openParenIdx, "(", ")");
    const args = splitTopLevelArgs(callText);
    const firstArg = args[0] ?? "";
    const lits = extractStringLiterals(firstArg, "py");
    const pyKillVars = linePyKillVars[startLine - 1] ?? new Set();
    if (
      lits.some((s) => PROCESS_KILL_WORD_RE.test(s)) ||
      matchesAnyIdentifier(stripStringContents(firstArg), pyKillVars)
    ) {
      addViolation(
        RULES.UNGUARDED_PROCESS_KILL,
        startLine,
        `os.${m[1]}() invokes pkill/killall in a test, which can kill live host or sibling-peer daemons; terminate spawned process handles directly instead`,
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

  const { codeLines, validEscapeLines, commentOnlyLines, invalidEscapeLines, templateContentLines } =
    preprocessSource(content, lang);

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
      ? checkJsSource(relPosix, codeLines, validEscapeLines, commentOnlyLines, templateContentLines)
      : checkPySource(relPosix, codeLines, validEscapeLines, commentOnlyLines);

  violations.push(...ruleViolations);

  const comsTest = COMS_TEST_RE.exec(relPosix)?.[1];
  if (comsTest && !COMS_WITHOUT_MEMORY_MACHINE.has(comsTest)) {
    const firstImport = Math.max(codeLines.findIndex((line) => /^import\b/.test(line)), 0);
    if (!MEMORY_MACHINE_IMPORT_RE.test(content.split("\n")[firstImport])) {
      violations.push({
        rule: RULES.REAL_MACHINE,
        file: relPosix,
        line: firstImport + 1,
        message: 'the first import must be "../helpers/memory-machine.js", so that the tests use no real files, ports or programs',
      });
    }
  }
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
      if (!isScannedTestFile(rel)) continue;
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
