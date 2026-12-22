#!/usr/bin/env node
/**
 * Pre-compiled ESM extension build pipeline (Issue #2042).
 *
 * Transpiles `extensions/` (plus transitively imported `scripts/*.ts`) 1:1 into
 * `extensions-dist/` via esbuild, rewrites relative specifiers via the TypeScript
 * AST, validates every relative specifier resolves on disk, copies `.mjs`/`.cjs`
 * runtime helpers, and writes `extensions-dist/index.mjs` + `package.json`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { createLogger } from "../extensions/shared/install-logger.mjs";

const require = createRequire(import.meta.url);
const ts = (() => {
  const loaded = require("typescript");
  return loaded?.default ?? loaded;
})();

const log = createLogger("build-extensions");

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIR_NAMES = new Set(["node_modules", "dist", ".git"]);
const SKIP_EXTENSION_SUBDIRS = new Set([
  "pidash/pidash-ui",
  "pidiff/pidiff-ui",
  "shared/ui",
]);

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(filePath) {
  return filePath.replaceAll("\\", "/");
}

function isWithinDir(parentDir, candidatePath) {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isRelativeSpecifier(specifier) {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

function toRelativePosixImport(fromDir, targetFile) {
  let rel = toPosix(path.relative(fromDir, targetFile));
  if (!rel.startsWith("./") && !rel.startsWith("../")) {
    rel = `./${rel}`;
  }
  return rel;
}

function isStaticStringNode(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function isTypeOnlyImportDeclaration(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function isTypeOnlyExportDeclaration(node) {
  if (node.isTypeOnly) return true;
  if (
    node.exportClause &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function extractModuleSpecifiers(sf, { includeTypeOnly = true } = {}) {
  const specifiers = [];

  function push(node) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    specifiers.push({ node, specifier: node.text, line });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && isStaticStringNode(node.moduleSpecifier)) {
      if (includeTypeOnly || !isTypeOnlyImportDeclaration(node)) {
        push(node.moduleSpecifier);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      isStaticStringNode(node.moduleSpecifier)
    ) {
      if (includeTypeOnly || !isTypeOnlyExportDeclaration(node)) {
        push(node.moduleSpecifier);
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      isStaticStringNode(node.arguments[0])
    ) {
      push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specifiers;
}

function walkExtensions(extensionsDir) {
  const tsFiles = [];
  const helperFiles = [];

  function walk(dirAbs) {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const fullPath = path.join(dirAbs, entry.name);
      const relPosix = toPosix(path.relative(extensionsDir, fullPath));

      if (entry.isDirectory()) {
        if (SKIP_EXTENSION_SUBDIRS.has(relPosix)) continue;
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      if (
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".d.ts") &&
        !entry.name.endsWith(".test.ts")
      ) {
        tsFiles.push(fullPath);
      } else if (
        (entry.name.endsWith(".mjs") && !entry.name.endsWith(".d.mts")) ||
        (entry.name.endsWith(".cjs") && !entry.name.endsWith(".d.cts"))
      ) {
        helperFiles.push(fullPath);
      }
    }
  }

  walk(extensionsDir);
  tsFiles.sort(compareCodeUnits);
  helperFiles.sort(compareCodeUnits);
  return { tsFiles, helperFiles };
}

function discoverExtensionEntrypoints(extensionsDir) {
  const entries = fs.readdirSync(extensionsDir, { withFileTypes: true });
  const extensions = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIR_NAMES.has(entry.name)) continue;
    const indexPath = path.join(extensionsDir, entry.name, "index.ts");
    try {
      if (fs.statSync(indexPath).isFile()) {
        extensions.push(entry.name);
      }
    } catch {
      // Directory without index.ts (e.g. shared/) is not an extension entrypoint.
    }
  }

  extensions.sort(compareCodeUnits);
  if (extensions.length === 0) {
    throw new Error(`No extension entrypoints (<name>/index.ts) found under ${extensionsDir}`);
  }
  return extensions;
}

function discoverTransitiveScripts(extensionTsFiles, scriptsDir) {
  const discovered = new Set();
  const queue = [...extensionTsFiles];
  const visited = new Set(extensionTsFiles);

  while (queue.length > 0) {
    const filePath = queue.shift();
    const sourceText = fs.readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const specs = extractModuleSpecifiers(sf, { includeTypeOnly: false });

    for (const { specifier } of specs) {
      if (!isRelativeSpecifier(specifier)) continue;
      const resolved = path.resolve(path.dirname(filePath), specifier);
      if (!isWithinDir(scriptsDir, resolved)) continue;

      let candidateTs = null;
      if (resolved.endsWith(".ts") && !resolved.endsWith(".d.ts")) {
        candidateTs = resolved;
      } else if (resolved.endsWith(".js")) {
        candidateTs = `${resolved.slice(0, -3)}.ts`;
      }
      if (!candidateTs || discovered.has(candidateTs)) continue;

      try {
        if (!fs.statSync(candidateTs).isFile()) continue;
      } catch {
        continue;
      }

      discovered.add(candidateTs);
      if (!visited.has(candidateTs)) {
        visited.add(candidateTs);
        queue.push(candidateTs);
      }
    }
  }

  return [...discovered].sort(compareCodeUnits);
}

function rewriteEmittedJsFile(emittedAbs, opts) {
  const {
    isScript,
    origAbs,
    extensionsDir,
    scriptsDir,
    stagingDir,
    stagingScriptsDir,
    compiledScriptSet,
  } = opts;

  const sourceText = fs.readFileSync(emittedAbs, "utf8");
  const sf = ts.createSourceFile(emittedAbs, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specs = extractModuleSpecifiers(sf, { includeTypeOnly: true });

  const origDir = path.dirname(origAbs);
  const emittedDir = path.dirname(emittedAbs);
  const edits = [];

  for (const { node, specifier } of specs) {
    if (!isRelativeSpecifier(specifier)) continue;

    const resolvedFromOrig = path.resolve(origDir, specifier);
    let nextSpecifier = null;

    if (!isScript) {
      if (isWithinDir(scriptsDir, resolvedFromOrig)) {
        const candidateTs = resolvedFromOrig.endsWith(".ts")
          ? resolvedFromOrig
          : resolvedFromOrig.endsWith(".js")
            ? `${resolvedFromOrig.slice(0, -3)}.ts`
            : null;
        if (candidateTs && compiledScriptSet.has(candidateTs)) {
          const scriptRel = path.relative(scriptsDir, candidateTs);
          const targetInStaging = path.join(stagingScriptsDir, `${scriptRel.slice(0, -3)}.js`);
          nextSpecifier = toRelativePosixImport(emittedDir, targetInStaging);
        } else if (specifier.endsWith(".ts")) {
          nextSpecifier = `${specifier.slice(0, -3)}.js`;
        }
      } else if (specifier.endsWith(".ts")) {
        nextSpecifier = `${specifier.slice(0, -3)}.js`;
      }
    } else {
      if (isWithinDir(extensionsDir, resolvedFromOrig)) {
        const extRel = path.relative(extensionsDir, resolvedFromOrig);
        if (extRel.endsWith(".ts") || extRel.endsWith(".js")) {
          const targetInStaging = path.join(stagingDir, extRel.replace(/\.(?:ts|js)$/, ".js"));
          nextSpecifier = toRelativePosixImport(emittedDir, targetInStaging);
        } else if (extRel.endsWith(".mjs") || extRel.endsWith(".cjs")) {
          const targetInStaging = path.join(stagingDir, extRel);
          nextSpecifier = toRelativePosixImport(emittedDir, targetInStaging);
        }
      } else if (isWithinDir(scriptsDir, resolvedFromOrig)) {
        const scriptRel = path.relative(scriptsDir, resolvedFromOrig);
        if (scriptRel.endsWith(".ts")) {
          const targetInStaging = path.join(stagingScriptsDir, `${scriptRel.slice(0, -3)}.js`);
          nextSpecifier = toRelativePosixImport(emittedDir, targetInStaging);
        } else if (scriptRel.endsWith(".js") && compiledScriptSet.has(`${resolvedFromOrig.slice(0, -3)}.ts`)) {
          const targetInStaging = path.join(stagingScriptsDir, scriptRel);
          nextSpecifier = toRelativePosixImport(emittedDir, targetInStaging);
        }
      }
    }

    if (nextSpecifier !== null && nextSpecifier !== specifier) {
      edits.push({
        start: node.getStart(sf),
        end: node.getEnd(),
        replacement: JSON.stringify(nextSpecifier),
      });
    }
  }

  if (edits.length === 0) return;

  edits.sort((a, b) => b.start - a.start);
  let rewritten = sourceText;
  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.replacement + rewritten.slice(edit.end);
  }
  fs.writeFileSync(emittedAbs, rewritten, "utf8");
}

function validateEmittedJsFiles(emittedFiles, stagingDir) {
  const errors = [];

  for (const emittedAbs of emittedFiles) {
    const sourceText = fs.readFileSync(emittedAbs, "utf8");
    const sf = ts.createSourceFile(emittedAbs, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const specs = extractModuleSpecifiers(sf, { includeTypeOnly: true });
    const relFile = toPosix(path.relative(stagingDir, emittedAbs));

    for (const { specifier, line } of specs) {
      if (!isRelativeSpecifier(specifier)) continue;

      if (specifier.endsWith(".ts")) {
        errors.push(`${relFile}:${line} — relative specifier still ends with ".ts": ${specifier}`);
        continue;
      }

      const resolved = path.resolve(path.dirname(emittedAbs), specifier);
      let existsAsFile = false;
      try {
        existsAsFile = fs.statSync(resolved).isFile();
      } catch {
        existsAsFile = false;
      }
      if (!existsAsFile) {
        errors.push(`${relFile}:${line} — unresolved relative specifier "${specifier}" (${resolved})`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Extension build validation failed (${errors.length} error(s)):\n  ${errors.join("\n  ")}`,
    );
  }
}

function buildIndexModuleSource(extensions) {
  const imports = extensions.map((name, idx) => `import ext${idx} from ${JSON.stringify(`./${name}/index.js`)};`);
  const factoryNames = extensions.map((_, idx) => `  ext${idx},`);
  return [
    ...imports,
    "",
    "const FACTORIES = [",
    ...factoryNames,
    "];",
    "",
    "export default async function registerAllExtensions(pi) {",
    "  for (const factory of FACTORIES) {",
    "    await factory(pi);",
    "  }",
    "}",
    "",
  ].join("\n");
}

export async function buildExtensions({ repoRoot = DEFAULT_REPO_ROOT, outDir } = {}) {
  const startedAt = Date.now();
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedOutDir = outDir ? path.resolve(outDir) : path.join(resolvedRepoRoot, "extensions-dist");
  const extensionsDir = path.join(resolvedRepoRoot, "extensions");
  const scriptsDir = path.join(resolvedRepoRoot, "scripts");

  if (!fs.existsSync(extensionsDir) || !fs.statSync(extensionsDir).isDirectory()) {
    throw new Error(`Extensions directory does not exist: ${extensionsDir}`);
  }

  const extensions = discoverExtensionEntrypoints(extensionsDir);
  const { tsFiles: extensionTsFiles, helperFiles } = walkExtensions(extensionsDir);
  const scriptTsFiles = discoverTransitiveScripts(extensionTsFiles, scriptsDir);
  const compiledScriptSet = new Set(scriptTsFiles);

  const outParent = path.dirname(resolvedOutDir);
  const outBase = path.basename(resolvedOutDir);
  fs.mkdirSync(outParent, { recursive: true });

  const token = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(outParent, `.${outBase}.staging-${token}`);
  const backupDir = path.join(outParent, `.${outBase}.backup-${token}`);
  const stagingScriptsDir = path.join(stagingDir, "_scripts");

  let movedExistingToBackup = false;
  let swappedIntoPlace = false;

  try {
    fs.mkdirSync(stagingDir, { recursive: true });

    await esbuild.build({
      entryPoints: extensionTsFiles,
      outbase: extensionsDir,
      outdir: stagingDir,
      format: "esm",
      platform: "node",
      target: "node22",
      bundle: false,
      sourcemap: false,
      logLevel: "silent",
    });

    if (scriptTsFiles.length > 0) {
      await esbuild.build({
        entryPoints: scriptTsFiles,
        outbase: scriptsDir,
        outdir: stagingScriptsDir,
        format: "esm",
        platform: "node",
        target: "node22",
        bundle: false,
        sourcemap: false,
        logLevel: "silent",
      });
    }

    // Copy .mjs/.cjs helpers before specifier validation so imports targeting them exist on disk.
    for (const helperAbs of helperFiles) {
      const rel = path.relative(extensionsDir, helperAbs);
      const destAbs = path.join(stagingDir, rel);
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(helperAbs, destAbs);
    }

    const emittedEntries = [];
    for (const origAbs of extensionTsFiles) {
      const relJs = `${path.relative(extensionsDir, origAbs).slice(0, -3)}.js`;
      emittedEntries.push({ emittedAbs: path.join(stagingDir, relJs), origAbs, isScript: false });
    }
    for (const origAbs of scriptTsFiles) {
      const relJs = `${path.relative(scriptsDir, origAbs).slice(0, -3)}.js`;
      emittedEntries.push({ emittedAbs: path.join(stagingScriptsDir, relJs), origAbs, isScript: true });
    }

    for (const entry of emittedEntries) {
      rewriteEmittedJsFile(entry.emittedAbs, {
        isScript: entry.isScript,
        origAbs: entry.origAbs,
        extensionsDir,
        scriptsDir,
        stagingDir,
        stagingScriptsDir,
        compiledScriptSet,
      });
    }

    validateEmittedJsFiles(
      emittedEntries.map((entry) => entry.emittedAbs),
      stagingDir,
    );

    fs.writeFileSync(path.join(stagingDir, "package.json"), '{\n  "type": "module"\n}\n', "utf8");
    fs.writeFileSync(path.join(stagingDir, "index.mjs"), buildIndexModuleSource(extensions), "utf8");

    // Atomically swap stagingDir into resolvedOutDir with rollback on failure.
    try {
      if (fs.existsSync(resolvedOutDir)) {
        fs.renameSync(resolvedOutDir, backupDir);
        movedExistingToBackup = true;
      }
      fs.renameSync(stagingDir, resolvedOutDir);
      swappedIntoPlace = true;
    } catch (swapErr) {
      if (movedExistingToBackup && !swappedIntoPlace && fs.existsSync(backupDir) && !fs.existsSync(resolvedOutDir)) {
        try {
          fs.renameSync(backupDir, resolvedOutDir);
        } catch (rollbackErr) {
          log.error("swap_rollback_failed", {
            outDir: resolvedOutDir,
            backupDir,
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        }
      }
      throw swapErr;
    }

    const durationMs = Date.now() - startedAt;
    const compiledCount = extensionTsFiles.length + scriptTsFiles.length;
    const scriptCount = scriptTsFiles.length;
    const helperCount = helperFiles.length;

    log.info("build_extensions_complete", {
      outDir: resolvedOutDir,
      extensions: extensions.length,
      compiledCount,
      scriptCount,
      helperCount,
      durationMs,
    });

    return {
      outDir: resolvedOutDir,
      extensions,
      compiledCount,
      scriptCount,
      helperCount,
      durationMs,
    };
  } finally {
    try {
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort staging cleanup.
    }
    // Only discard backupDir once the target output directory is safely in place.
    if (swappedIntoPlace || fs.existsSync(resolvedOutDir)) {
      try {
        if (fs.existsSync(backupDir)) {
          fs.rmSync(backupDir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort backup cleanup.
      }
    }
  }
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
  buildExtensions().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    log.error("build_extensions_failed", { error: message });
    process.stderr.write(`build-extensions failed: ${message}\n`);
    process.exitCode = 1;
  });
}
