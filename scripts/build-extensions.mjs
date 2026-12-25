#!/usr/bin/env node
/**
 * Pre-compiled ESM extension build pipeline (Issues #2042, #2048).
 *
 * Transpiles `extensions/` (plus transitively imported `scripts/*.ts`) 1:1 into
 * content-addressed `extensions-dist/<buildId>/` via esbuild, rewrites relative
 * specifiers via the TypeScript AST, validates every relative specifier resolves
 * on disk, copies `.mjs`/`.cjs` runtime helpers, and writes `extensions-dist/index.mjs`,
 * `package.json`, and `build-id.json` (atomic commit point).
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

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = createLogger("build-extensions", undefined, DEFAULT_REPO_ROOT);
const BUILD_ID_DIR_RE = /^[0-9a-f]{12}$/;
const DEFAULT_KEEP_PREVIOUS_BUILDS = 1;
const BUILD_LOCK_TIMEOUT_MS = 30_000;
const BUILD_LOCK_POLL_MS = 25;
const BUILD_LOCK_CORRUPT_GRACE_MS = 100;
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

function stripSpecifierQuery(specifier) {
  const qIdx = specifier.indexOf("?");
  const hIdx = specifier.indexOf("#");
  let cut = -1;
  if (qIdx >= 0 && hIdx >= 0) cut = Math.min(qIdx, hIdx);
  else if (qIdx >= 0) cut = qIdx;
  else if (hIdx >= 0) cut = hIdx;
  return cut >= 0 ? specifier.slice(0, cut) : specifier;
}

function listFilesRecursive(rootDir) {
  const results = [];
  function walk(dirAbs) {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      const fullPath = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  walk(rootDir);
  return results;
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

export function discoverExtensionEntrypoints(extensionsDir) {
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

  // `session_start` runs in this order. `pitasks` binds its task RPC handlers there and `coms`
  // lists the peer on the hub, so `pitasks` goes first: a listed peer can then take tasks (#2136).
  const rank = (name) => (name === "pitasks" ? 0 : 1);
  extensions.sort((a, b) => rank(a) - rank(b) || compareCodeUnits(a, b));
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

function computeBuildId(stagingDir) {
  const hash = crypto.createHash("sha256");
  const files = listFilesRecursive(stagingDir)
    .filter((abs) => abs.endsWith(".js") || abs.endsWith(".mjs") || abs.endsWith(".cjs"))
    .map((abs) => ({ abs, rel: toPosix(path.relative(stagingDir, abs)) }))
    .sort((a, b) => compareCodeUnits(a.rel, b.rel));

  for (const { abs, rel } of files) {
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(fs.readFileSync(abs));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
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

      const cleanSpecifier = stripSpecifierQuery(specifier);
      if (cleanSpecifier.endsWith(".ts")) {
        errors.push(`${relFile}:${line} — relative specifier still ends with ".ts": ${specifier}`);
        continue;
      }

      const resolved = path.resolve(path.dirname(emittedAbs), cleanSpecifier);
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

function buildBarrelModuleSource(extensions, { hasInstallLogger = true } = {}) {
  const extensionLines = extensions.map((name) => `  ${JSON.stringify(name)},`);
  const loggerLoaderBody = hasInstallLogger
    ? [
        "async function resolveLogger(cacheEntry, loadModule) {",
        "  if (cacheEntry.log) return cacheEntry.log;",
        "  try {",
        '    const mod = await loadModule("shared/install-logger.mjs");',
        '    if (typeof mod?.createLogger === "function") {',
        '      cacheEntry.log = mod.createLogger("extensions-barrel");',
        "      return cacheEntry.log;",
        "    }",
        "  } catch (err) {",
        "    writeFallbackError({",
        "      ts: new Date().toISOString(),",
        '      level: "error",',
        '      component: "extensions-barrel",',
        '      event: "logger_init_failed",',
        "      error: err instanceof Error ? err.message : String(err),",
        "    });",
        "  }",
        "  // Do not cache a silent no-op logger; emit structured JSON to stderr and retry later.",
        "  return createStderrFallbackLogger();",
        "}",
      ]
    : [
        "async function resolveLogger() {",
        "  return createStderrFallbackLogger();",
        "}",
      ];

  return [
    "export const EXTENSIONS = [",
    ...extensionLines,
    "];",
    "",
    "function writeFallbackError(payload) {",
    "  try {",
    '    process.stderr.write(`${JSON.stringify(payload)}\\n`);',
    "  } catch {",
    "    // Ignore broken-pipe or closed-stderr failures.",
    "  }",
    "}",
    "",
    "function createStderrFallbackLogger() {",
    "  return {",
    "    error(event, data = {}) {",
    "      writeFallbackError({",
    "        ts: new Date().toISOString(),",
    '        level: "error",',
    '        component: "extensions-barrel",',
    "        event,",
    "        ...data,",
    "      });",
    "    },",
    "  };",
    "}",
    "",
    ...loggerLoaderBody,
    "",
    "export default async function registerBuildExtensions(",
    "  pi,",
    "  cacheEntry = { factories: new Map(), log: null },",
    "  loadModule = (relPath) => import(`./${relPath}`),",
    ") {",
    "  const failures = [];",
    "  for (const name of EXTENSIONS) {",
    "    try {",
    "      let factory = cacheEntry.factories.get(name);",
    "      if (factory === undefined) {",
    "        const mod = await loadModule(`${name}/index.js`);",
    '        factory = typeof mod?.default === "function" ? mod.default : null;',
    "        cacheEntry.factories.set(name, factory);",
    "      }",
    '      if (typeof factory === "function") {',
    "        await factory(pi);",
    "      }",
    "    } catch (err) {",
    "      failures.push({ name, err });",
    "      const log = await resolveLogger(cacheEntry, loadModule);",
    '      log.error("extension_load_failed", {',
    "        extension: name,",
    "        error: err instanceof Error ? err.message : String(err),",
    "      });",
    "    }",
    "  }",
    "",
    "  if (failures.length === EXTENSIONS.length && failures.length > 0) {",
    "    throw failures[0].err;",
    "  }",
    "}",
    "",
  ].join("\n");
}

function buildIndexModuleSource({ hasPiVersion = false } = {}) {
  const piVersionImport = hasPiVersion
    ? ['import { VERSION as PI_CODING_AGENT_VERSION } from "@earendil-works/pi-coding-agent";']
    : [];
  const piVersionSymbolLine = hasPiVersion
    ? ['const LOADER_PI_VERSION_KEY = Symbol.for("pi-config.loaderPiVersion");']
    : [];
  const piVersionBridge = hasPiVersion
    ? [
        "  // Publish Pi's host VERSION before importing any extension so both native ESM",
        "  // and jiti CJS copies of pi-version.js always observe the exact running version.",
        '  if (typeof PI_CODING_AGENT_VERSION === "string" && PI_CODING_AGENT_VERSION.length > 0) {',
        "    globalThis[LOADER_PI_VERSION_KEY] = PI_CODING_AGENT_VERSION;",
        "  }",
        "",
      ]
    : [];

  return [
    'import { readFileSync } from "node:fs";',
    ...piVersionImport,
    "",
    ...piVersionSymbolLine,
    'const BARREL_CACHE_KEY = Symbol.for("pi-config.extensionsDistBarrelCache");',
    'const DIST_DIR_URL = new URL("./", import.meta.url).href;',
    "",
    "function readBuildId() {",
    "  try {",
    '    const raw = readFileSync(new URL("./build-id.json", import.meta.url), "utf8");',
    "    const parsed = JSON.parse(raw);",
    "    if (",
    '      typeof parsed?.buildId === "string" &&',
    "      parsed.buildId.length > 0 &&",
    '      !/[\\\\/]/.test(parsed.buildId) &&',
    '      parsed.buildId !== "." &&',
    '      parsed.buildId !== ".."',
    "    ) {",
    "      return parsed.buildId;",
    "    }",
    "  } catch {",
    "    // Missing or unreadable build-id.json.",
    "  }",
    '  return "";',
    "}",
    "",
    "function getBarrelCache(buildId) {",
    "  let byDist = globalThis[BARREL_CACHE_KEY];",
    "  if (!(byDist instanceof Map)) {",
    "    byDist = new Map();",
    "    globalThis[BARREL_CACHE_KEY] = byDist;",
    "  }",
    "  let entry = byDist.get(DIST_DIR_URL);",
    "  if (!entry || entry.buildId !== buildId) {",
    "    entry = { buildId, register: null, factories: new Map(), log: null };",
    "    byDist.set(DIST_DIR_URL, entry);",
    "  }",
    "  return entry;",
    "}",
    "",
    "export default async function registerAllExtensions(pi) {",
    "  const buildId = readBuildId();",
    "  if (!buildId) {",
    '    throw new Error("Missing or invalid extensions-dist/build-id.json");',
    "  }",
    "",
    ...piVersionBridge,
    "  const cache = getBarrelCache(buildId);",
    '  if (typeof cache.register !== "function") {',
    "    const barrelMod = await import(`./${buildId}/barrel.mjs`);",
    '    if (typeof barrelMod?.default !== "function") {',
    "      throw new Error(`Invalid extensions-dist/${buildId}/barrel.mjs`);",
    "    }",
    "    cache.register = barrelMod.default;",
    "  }",
    "  // Keep dynamic import() inside index.mjs so jiti's peer-dep alias map stays active",
    "  // even when <buildId>/barrel.mjs itself is loaded natively by Node.",
    "  const loadModule = (relPath) => import(`./${buildId}/${relPath}`);",
    "  await cache.register(pi, cache, loadModule);",
    "}",
    "",
  ].join("\n");
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readBuildLockOwner(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (Number.isSafeInteger(parsed?.pid) && typeof parsed?.token === "string") {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    // Missing, unreadable, or partially written lock file.
  }
  return null;
}

function tryReclaimStaleLock(lockPath, token, expectedToken) {
  const claimPath = `${lockPath}.claim-${token}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch {
    return;
  }
  const claimed = readBuildLockOwner(claimPath);
  const canDelete =
    expectedToken === null
      ? claimed === null
      : claimed !== null && claimed.token === expectedToken && !isPidAlive(claimed.pid);
  if (canDelete) {
    try {
      fs.unlinkSync(claimPath);
    } catch {
      // Already removed.
    }
  } else {
    try {
      fs.renameSync(claimPath, lockPath);
    } catch {
      // Another writer already holds the lock path.
    }
  }
}

async function acquireBuildLock(lockPath, token) {
  const deadline = Date.now() + BUILD_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (readBuildLockOwner(lockPath)?.token === token) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort unlock.
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      const owner = readBuildLockOwner(lockPath);
      if (owner) {
        if (!isPidAlive(owner.pid)) {
          tryReclaimStaleLock(lockPath, token, owner.token);
          continue;
        }
      } else {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > BUILD_LOCK_CORRUPT_GRACE_MS) {
            tryReclaimStaleLock(lockPath, token, null);
            continue;
          }
        } catch {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for extension build lock: ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, BUILD_LOCK_POLL_MS));
    }
  }
}

function readActiveBuildId(outDir) {
  try {
    const raw = fs.readFileSync(path.join(outDir, "build-id.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.buildId === "string" && BUILD_ID_DIR_RE.test(parsed.buildId)) {
      return parsed.buildId;
    }
  } catch {
    // Missing or invalid build-id.json.
  }
  return "";
}

function selectRetainedBuildDirs(
  outDir,
  { activeBuildId, publishedBuildId, prevActiveBuildId, keepPreviousBuilds },
) {
  const retained = new Set();
  if (activeBuildId) retained.add(activeBuildId);
  if (publishedBuildId) retained.add(publishedBuildId);
  if (keepPreviousBuilds <= 0) return retained;

  let entries;
  try {
    entries = fs.readdirSync(outDir, { withFileTypes: true });
  } catch {
    return retained;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUILD_ID_DIR_RE.test(entry.name) || retained.has(entry.name)) {
      continue;
    }
    try {
      const st = fs.statSync(path.join(outDir, entry.name));
      candidates.push({
        name: entry.name,
        mtimeMs: st.mtimeMs,
        isPrevActive: entry.name === prevActiveBuildId,
      });
    } catch {
      // Directory vanished concurrently.
    }
  }

  candidates.sort((a, b) => {
    if (a.isPrevActive !== b.isPrevActive) return a.isPrevActive ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return compareCodeUnits(b.name, a.name);
  });

  for (const candidate of candidates.slice(0, keepPreviousBuilds)) {
    retained.add(candidate.name);
  }
  return retained;
}

function atomicPublishFile(stagedAbs, destAbs, token) {
  const destDir = path.dirname(destAbs);
  fs.mkdirSync(destDir, { recursive: true });
  const tmpDest = path.join(destDir, `.${path.basename(destAbs)}.tmp-${token}`);
  try {
    fs.copyFileSync(stagedAbs, tmpDest);
    fs.renameSync(tmpDest, destAbs);
  } catch (err) {
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

function pruneStaleFiles(outDir, publishedRelSet, retainedBuildDirs, publishedBuildId) {
  function walk(dirAbs) {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    const isRoot = dirAbs === outDir;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (isRoot && retainedBuildDirs.has(entry.name) && entry.name !== publishedBuildId) {
          // Preserve retained previous builds and any active build referenced by build-id.json.
          continue;
        }
        walk(fullPath);
        try {
          if (fs.readdirSync(fullPath).length === 0) {
            fs.rmdirSync(fullPath);
          }
        } catch {
          // Best-effort empty dir cleanup.
        }
      } else {
        const rel = toPosix(path.relative(outDir, fullPath));
        if (!publishedRelSet.has(rel)) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // Best-effort stale file cleanup.
          }
        }
      }
    }
  }
  walk(outDir);
}

export async function buildExtensions({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir,
  keepPreviousBuilds = DEFAULT_KEEP_PREVIOUS_BUILDS,
} = {}) {
  const startedAt = Date.now();
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedOutDir = outDir ? path.resolve(outDir) : path.join(resolvedRepoRoot, "extensions-dist");
  const normalizedKeepPrevious = Number.isFinite(keepPreviousBuilds)
    ? Math.max(0, Math.floor(keepPreviousBuilds))
    : DEFAULT_KEEP_PREVIOUS_BUILDS;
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
  const contentStagingDir = path.join(stagingDir, "__content__");
  const stagingScriptsDir = path.join(contentStagingDir, "_scripts");
  const lockPath = path.join(outParent, `.${outBase}.build.lock`);

  try {
    fs.mkdirSync(contentStagingDir, { recursive: true });

    await esbuild.build({
      entryPoints: extensionTsFiles,
      outbase: extensionsDir,
      outdir: contentStagingDir,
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
      const destAbs = path.join(contentStagingDir, rel);
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(helperAbs, destAbs);
    }

    const emittedEntries = [];
    for (const origAbs of extensionTsFiles) {
      const relJs = `${path.relative(extensionsDir, origAbs).slice(0, -3)}.js`;
      emittedEntries.push({ emittedAbs: path.join(contentStagingDir, relJs), origAbs, isScript: false });
    }
    for (const origAbs of scriptTsFiles) {
      const relJs = `${path.relative(scriptsDir, origAbs).slice(0, -3)}.js`;
      emittedEntries.push({ emittedAbs: path.join(stagingScriptsDir, relJs), origAbs, isScript: true });
    }

    // Rewrite .ts and transitive scripts/ specifiers into staged .js/_scripts/ paths.
    for (const entry of emittedEntries) {
      rewriteEmittedJsFile(entry.emittedAbs, {
        isScript: entry.isScript,
        origAbs: entry.origAbs,
        extensionsDir,
        scriptsDir,
        stagingDir: contentStagingDir,
        stagingScriptsDir,
        compiledScriptSet,
      });
    }

    const hasInstallLogger = fs.existsSync(path.join(contentStagingDir, "shared", "install-logger.mjs"));
    const hasPiVersion = fs.existsSync(path.join(contentStagingDir, "shared", "pi-version.js"));
    fs.writeFileSync(
      path.join(contentStagingDir, "barrel.mjs"),
      buildBarrelModuleSource(extensions, { hasInstallLogger }),
      "utf8",
    );

    // Deterministic content hash over all staged .js/.mjs/.cjs files (including barrel.mjs);
    // move into extensions-dist/<buildId>/.
    const buildId = computeBuildId(contentStagingDir);
    const buildDir = path.join(stagingDir, buildId);
    fs.renameSync(contentStagingDir, buildDir);

    const stagedModuleFiles = listFilesRecursive(buildDir).filter(
      (abs) => abs.endsWith(".js") || abs.endsWith(".mjs"),
    );
    validateEmittedJsFiles(stagedModuleFiles, stagingDir);

    fs.writeFileSync(path.join(stagingDir, "package.json"), '{\n  "type": "module"\n}\n', "utf8");
    fs.writeFileSync(
      path.join(stagingDir, "index.mjs"),
      buildIndexModuleSource({ hasPiVersion }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(stagingDir, "build-id.json"),
      `${JSON.stringify({ buildId }, null, 2)}\n`,
      "utf8",
    );

    // Serialize publish + prune per outDir so concurrent builds never interleave or erase an active build.
    const stagedRels = listFilesRecursive(stagingDir)
      .map((abs) => toPosix(path.relative(stagingDir, abs)))
      .sort(compareCodeUnits);
    const publishedRelSet = new Set(stagedRels);
    const nonEntrypointRels = stagedRels.filter((rel) => rel !== "index.mjs" && rel !== "build-id.json");

    const releaseLock = await acquireBuildLock(lockPath, token);
    try {
      fs.mkdirSync(resolvedOutDir, { recursive: true });
      const prevActiveBuildId = readActiveBuildId(resolvedOutDir);

      for (const rel of nonEntrypointRels) {
        atomicPublishFile(path.join(stagingDir, rel), path.join(resolvedOutDir, rel), token);
      }
      atomicPublishFile(path.join(stagingDir, "index.mjs"), path.join(resolvedOutDir, "index.mjs"), token);
      atomicPublishFile(
        path.join(stagingDir, "build-id.json"),
        path.join(resolvedOutDir, "build-id.json"),
        token,
      );

      // Refresh mtime on the published <buildId>/ dir so retention reflects publish order.
      try {
        const now = new Date();
        fs.utimesSync(path.join(resolvedOutDir, buildId), now, now);
      } catch {
        // Best-effort mtime refresh.
      }

      // Re-read build-id.json right before pruning so the active build on disk is NEVER deleted.
      const activeBuildId = readActiveBuildId(resolvedOutDir);
      const retainedBuildDirs = selectRetainedBuildDirs(resolvedOutDir, {
        activeBuildId,
        publishedBuildId: buildId,
        prevActiveBuildId,
        keepPreviousBuilds: normalizedKeepPrevious,
      });

      pruneStaleFiles(resolvedOutDir, publishedRelSet, retainedBuildDirs, buildId);
    } finally {
      releaseLock();
    }

    const durationMs = Date.now() - startedAt;
    const compiledCount = extensionTsFiles.length + scriptTsFiles.length;
    const scriptCount = scriptTsFiles.length;
    const helperCount = helperFiles.length;

    log.info("build_extensions_complete", {
      outDir: resolvedOutDir,
      buildId,
      extensions: extensions.length,
      compiledCount,
      scriptCount,
      helperCount,
      durationMs,
    });

    return {
      outDir: resolvedOutDir,
      buildId,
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
  const pruneAll = process.argv.slice(2).includes("--prune-all");
  buildExtensions({
    keepPreviousBuilds: pruneAll ? 0 : DEFAULT_KEEP_PREVIOUS_BUILDS,
  }).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    log.error("build_extensions_failed", { error: message });
    process.stderr.write(`build-extensions failed: ${message}\n`);
    process.exitCode = 1;
  });
}
