#!/usr/bin/env node
/**
 * TypeScript AST architecture boundary gate (issue #1581).
 *
 * Parses static `import` / `export ... from`, `import = require(...)`,
 * dynamic `import("...")`, and `require("...")` specifiers via TypeScript's
 * compiler API (`ts.createSourceFile`) and enforces repository layer boundaries:
 *
 *   1. `scripts/pidash-api.ts` (and `scripts/pidash-api-*.ts`) must never
 *      import `@earendil-works/*` or `typebox` at runtime (directly or
 *      transitively through local files; type-only imports are allowed).
 *   2. `extensions/shared/` must never import from higher-level extension
 *      directories (`orchestrator`, `coms`, `pidash`, `pidiff`, `pitasks`,
 *      `providers`, `statuspage`), except for the minimal documented allowlist.
 *   3. `packages/pi-sidecar/src/` must never import from
 *      `extensions/orchestrator/`.
 *   4. `extensions/` must never import `scripts/podman-peer-image.mjs`
 *      (preventing `/reload` stale Node ESM cache crashes).
 *
 * Usage:
 *   node scripts/check-architecture.mjs [--root <dir>]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createLogger } from "../extensions/shared/install-logger.mjs";

const log = createLogger("check-architecture");

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".pi"]);
const SCAN_ROOTS = ["extensions", "scripts", "packages/pi-sidecar/src"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"];

export const HIGHER_EXTENSION_DIRS = new Set([
  "orchestrator",
  "coms",
  "pidash",
  "pidiff",
  "pitasks",
  "providers",
  "statuspage",
]);

/**
 * Minimal, explicit allowlist for pre-existing legitimate `extensions/shared/`
 * cross-imports into `extensions/orchestrator/`.
 *
 * Key format: `<sourceRelPath> -> <extensionlessTargetRelPath>` (POSIX slashes).
 * Do not add new entries without an architectural justification.
 */
export const SHARED_TO_HIGHER_ALLOWLIST = new Map([
  [
    "extensions/shared/logger.ts -> extensions/orchestrator/project-settings",
    "Bootstraps setSettingsLogger() to break circular logger <-> project-settings initialization.",
  ],
  [
    "extensions/shared/file-logger.ts -> extensions/orchestrator/project-settings",
    "Reads per-extension log_level settings via resolveSetting().",
  ],
  [
    "extensions/shared/widget-visibility.ts -> extensions/orchestrator/project-settings",
    "Reads widget shortcut settings via getSetting().",
  ],
  [
    "extensions/shared/widget-visibility.ts -> extensions/orchestrator/utils",
    "Keys shared widget visibility state by canonical project root via resolveRepoRoot().",
  ],
  [
    "extensions/shared/ui-bridge.ts -> extensions/orchestrator/afk-state",
    "Coordinates interactive prompt auto-AFK timeouts and AFK state (#1540).",
  ],
]);

const PIDASH_API_FILE_RE = /^scripts\/pidash-api(?:-[^/]+)?\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

function stripKnownExtension(relPath) {
  return relPath.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "");
}

function isWithinRoot(rootDir, candidateAbs) {
  const rel = path.relative(rootDir, candidateAbs);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSourceFile(fileName) {
  for (const suffix of DECLARATION_SUFFIXES) {
    if (fileName.endsWith(suffix)) return false;
  }
  return SOURCE_EXTENSIONS.has(path.extname(fileName));
}

function scriptKindForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function collectSourceFiles(dirAbs, results) {
  if (!fs.existsSync(dirAbs)) return;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, results);
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      results.push(full);
    }
  }
}

function isStaticStringNode(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/**
 * Extract all module specifiers from a TS/JS file using `ts.createSourceFile`.
 *
 * @param {string} filePath
 * @param {string} sourceText
 * @returns {Array<{ specifier: string, line: number, kind: string, isTypeOnly: boolean }>}
 */
export function extractSpecifiers(filePath, sourceText) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath),
  );
  const specs = [];

  function push(specifierNode, kind, isTypeOnly) {
    const line = sf.getLineAndCharacterOfPosition(specifierNode.getStart(sf)).line + 1;
    specs.push({
      specifier: specifierNode.text,
      line,
      kind,
      isTypeOnly,
    });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && isStaticStringNode(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly = Boolean(
        clause &&
          (clause.isTypeOnly ||
            (!clause.name &&
              clause.namedBindings &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.length > 0 &&
              clause.namedBindings.elements.every((el) => el.isTypeOnly))),
      );
      push(node.moduleSpecifier, "import", isTypeOnly);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      isStaticStringNode(node.moduleSpecifier)
    ) {
      const isTypeOnly = Boolean(
        node.isTypeOnly ||
          (node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((el) => el.isTypeOnly)),
      );
      push(node.moduleSpecifier, "export", isTypeOnly);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      isStaticStringNode(node.moduleReference.expression)
    ) {
      push(node.moduleReference.expression, "import-equals", Boolean(node.isTypeOnly));
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 && isStaticStringNode(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          push(arg0, "dynamic-import", false);
        } else if (
          ts.isIdentifier(node.expression) &&
          (node.expression.text === "require" || node.expression.text === "_require")
        ) {
          push(arg0, "require", false);
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isStaticStringNode(node.argument.literal)
    ) {
      push(node.argument.literal, "import-type", true);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specs;
}

function stripQueryAndHash(specifier) {
  return specifier.split(/[?#]/, 1)[0];
}

function resolveRelativeTargetRel(rootDir, fromFileAbs, specifier) {
  const cleanSpec = stripQueryAndHash(specifier);
  if (!cleanSpec.startsWith(".")) return null;
  const resolvedAbs = path.resolve(path.dirname(fromFileAbs), cleanSpec);
  return toPosix(path.relative(rootDir, resolvedAbs));
}

function resolveLocalFile(rootDir, fromFileAbs, specifier) {
  const cleanSpec = stripQueryAndHash(specifier);
  if (!cleanSpec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFileAbs), cleanSpec);
  const candidates = [base];
  if (base.endsWith(".js")) {
    candidates.push(base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx");
  } else if (base.endsWith(".jsx")) {
    candidates.push(base.slice(0, -4) + ".tsx");
  } else if (base.endsWith(".mjs")) {
    candidates.push(base.slice(0, -4) + ".mts");
  } else if (base.endsWith(".cjs")) {
    candidates.push(base.slice(0, -4) + ".cts");
  }
  candidates.push(
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
    path.join(base, "index.mjs"),
  );

  for (const candidate of candidates) {
    if (!isWithinRoot(rootDir, candidate)) continue;
    if (!isSourceFile(path.basename(candidate))) continue;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // candidate does not exist
    }
  }
  return null;
}

function isForbiddenPidashApiRuntimePackage(specifier) {
  return (
    specifier === "@earendil-works" ||
    specifier.startsWith("@earendil-works/") ||
    specifier === "typebox" ||
    specifier.startsWith("typebox/")
  );
}

/**
 * Run all architecture boundary checks under `rootDir`.
 *
 * @param {string} rootDir
 * @returns {{ ok: boolean, filesScanned: number, violations: Array<{ rule: string, file: string, line: number, reason: string }> }}
 */
export function checkArchitecture(rootDir) {
  const absRoot = path.resolve(rootDir);
  const filesAbs = [];
  for (const relRoot of SCAN_ROOTS) {
    collectSourceFiles(path.join(absRoot, relRoot), filesAbs);
  }

  const parsedCache = new Map();
  function getSpecifiers(fileAbs) {
    const cached = parsedCache.get(fileAbs);
    if (cached) return cached;
    const sourceText = fs.readFileSync(fileAbs, "utf8");
    const specs = extractSpecifiers(fileAbs, sourceText);
    parsedCache.set(fileAbs, specs);
    return specs;
  }

  const violations = [];
  const pidashApiEntries = [];

  for (const fileAbs of filesAbs) {
    const relFile = toPosix(path.relative(absRoot, fileAbs));
    const specs = getSpecifiers(fileAbs);

    // Rule 1 entry collection: scripts/pidash-api.ts and scripts/pidash-api-*.ts
    if (PIDASH_API_FILE_RE.test(relFile)) {
      pidashApiEntries.push({ fileAbs, relFile });
    }

    // Rule 2: extensions/shared/ must not import from higher-level extension directories.
    if (relFile.startsWith("extensions/shared/")) {
      for (const imp of specs) {
        const cleanSpec = stripQueryAndHash(imp.specifier);
        const targetRel = resolveRelativeTargetRel(absRoot, fileAbs, cleanSpec);
        let targetSegment = null;
        if (targetRel && targetRel.startsWith("extensions/")) {
          targetSegment = targetRel.split("/")[1] ?? null;
        } else {
          const nonRelMatch = /(?:^|\/)extensions\/([^/]+)(?:\/|$)/.exec(cleanSpec);
          if (nonRelMatch) targetSegment = nonRelMatch[1];
        }
        if (!targetSegment || !HIGHER_EXTENSION_DIRS.has(targetSegment)) continue;
        if (targetRel) {
          const allowKey = `${relFile} -> ${stripKnownExtension(targetRel)}`;
          if (SHARED_TO_HIGHER_ALLOWLIST.has(allowKey)) continue;
        }
        violations.push({
          rule: "shared-no-higher-extension",
          file: relFile,
          line: imp.line,
          reason: `extensions/shared/ must not import from extensions/${targetSegment}/ ("${imp.specifier}")`,
        });
      }
    }

    // Rule 3: packages/pi-sidecar/src/ must not import from extensions/orchestrator/.
    if (relFile.startsWith("packages/pi-sidecar/src/")) {
      for (const imp of specs) {
        const cleanSpec = stripQueryAndHash(imp.specifier);
        const targetRel = resolveRelativeTargetRel(absRoot, fileAbs, cleanSpec);
        const hitsOrchestrator =
          (targetRel !== null &&
            (targetRel === "extensions/orchestrator" ||
              targetRel.startsWith("extensions/orchestrator/"))) ||
          /(?:^|\/)extensions\/orchestrator(?:\/|$)/.test(cleanSpec);
        if (hitsOrchestrator) {
          violations.push({
            rule: "sidecar-no-orchestrator",
            file: relFile,
            line: imp.line,
            reason: `packages/pi-sidecar/src/ must not import from extensions/orchestrator/ ("${imp.specifier}")`,
          });
        }
      }
    }

    // Rule 4: extensions/ must not import scripts/podman-peer-image.mjs (/reload ESM cache crash).
    if (relFile.startsWith("extensions/")) {
      for (const imp of specs) {
        const cleanSpec = stripQueryAndHash(imp.specifier);
        const targetRel = resolveRelativeTargetRel(absRoot, fileAbs, cleanSpec);
        const hitsPodmanMjs =
          targetRel === "scripts/podman-peer-image.mjs" ||
          cleanSpec === "podman-peer-image.mjs" ||
          cleanSpec.endsWith("/podman-peer-image.mjs");
        if (hitsPodmanMjs) {
          violations.push({
            rule: "extensions-no-podman-mjs",
            file: relFile,
            line: imp.line,
            reason: `extensions/ must not import scripts/podman-peer-image.mjs ("${imp.specifier}"); use extensions/coms/podman-peer-helpers.ts`,
          });
        }
      }
    }
  }

  // Rule 1: scripts/pidash-api*.ts must never import @earendil-works/* or typebox at runtime
  // (checked directly and transitively across local runtime imports).
  const seenPidashViolations = new Set();
  for (const entry of pidashApiEntries) {
    const visited = new Set();

    function walkPidashApi(currentAbs, chain) {
      if (visited.has(currentAbs)) return;
      visited.add(currentAbs);
      const currentRel = toPosix(path.relative(absRoot, currentAbs));
      const specs = getSpecifiers(currentAbs);
      for (const imp of specs) {
        if (imp.isTypeOnly) continue;
        const cleanSpec = stripQueryAndHash(imp.specifier);
        if (isForbiddenPidashApiRuntimePackage(cleanSpec)) {
          const dedupKey = `${currentRel}:${imp.line}:${cleanSpec}`;
          if (!seenPidashViolations.has(dedupKey)) {
            seenPidashViolations.add(dedupKey);
            const viaSuffix =
              chain.length > 1 ? ` (reachable from ${chain.join(" -> ")})` : "";
            violations.push({
              rule: "pidash-api-no-pi-runtime",
              file: currentRel,
              line: imp.line,
              reason: `scripts/pidash-api* must not import "${imp.specifier}" at runtime${viaSuffix}`,
            });
          }
          continue;
        }
        const nextAbs = resolveLocalFile(absRoot, currentAbs, cleanSpec);
        if (nextAbs) {
          const nextRel = toPosix(path.relative(absRoot, nextAbs));
          walkPidashApi(nextAbs, [...chain, nextRel]);
        }
      }
    }

    walkPidashApi(entry.fileAbs, [entry.relFile]);
  }

  violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.reason.localeCompare(b.reason),
  );

  return {
    ok: violations.length === 0,
    filesScanned: filesAbs.length,
    violations,
  };
}

export function parseCliArgs(argv) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let root = defaultRoot;
  let help = false;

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
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { root, help };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  try {
    const { root, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      process.stdout.write("Usage: node scripts/check-architecture.mjs [--root <dir>]\n");
      process.exit(0);
    }
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`Root directory does not exist: ${root}`);
    }
    log.debug("architecture_check_start", { root });
    const result = checkArchitecture(root);
    if (result.ok) {
      log.info("architecture_check_passed", { root, filesScanned: result.filesScanned });
      process.stdout.write("Architecture boundaries passed.\n");
      process.exit(0);
    }
    log.warn("architecture_check_failed", {
      root,
      filesScanned: result.filesScanned,
      violationCount: result.violations.length,
    });
    for (const v of result.violations) {
      process.stderr.write(`${v.file}:${v.line}: [${v.rule}] ${v.reason}\n`);
    }
    process.exit(1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("architecture_check_error", { error: message });
    process.stderr.write(`check-architecture error: ${message}\n`);
    process.exit(1);
  }
}
