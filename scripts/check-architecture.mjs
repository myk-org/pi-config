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
 *   5. Runtime files under `extensions/` and `scripts/` must not instantiate
 *      new WebSocket servers (`new WebSocketServer(...)` / `new <ws>.Server(...)`)
 *      outside the explicit `SINGLE_WS_HUB_ALLOWLIST`.
 *   6. `extensions/coms/*` and `scripts/pidash-api*.ts` must never reference
 *      `resolvePeerTaskStorePath`, import cross-session disk `TaskStore`
 *      readers, or read `.pi/tasks` directly from disk — all cross-session
 *      task queries must route through `pi-ws-server` (`task` domain).
 *   7. Runtime files must not re-introduce removed legacy compatibility shims
 *      (`useLegacyTestClients`, `CONFIRM_BRIDGE_SOCK_ENV`, `PI_CONFIRM_BRIDGE_SOCK`).
 *   8. Runtime files under `extensions/` and `scripts/` must not re-introduce
 *      legacy `~/.pi/coms/peers/` local-disk IPC (`.slot-`, `.waiter-`,
 *      `.autostart-`, `.spawn-cap.lock`, or `fs.watch(peersDir)`).
 *   9. Runtime files under `extensions/`, `scripts/`, and `packages/pi-sidecar/src/`
 *      must not call low-level settings persistence functions (`updateSetting`,
 *      `updateSettingsTransaction`, `writeSettingsFile`) or write directly to
 *      `pi-config-settings.json(c)` outside the owning modules
 *      (`extensions/orchestrator/project-settings.ts` and
 *      `extensions/orchestrator/settings-authority.ts`).
 *  10. Remote machine modules (`remote-machines.ts`, `rex-remote.ts`,
 *      `coms-peers.ts`, `machines-handler.ts`) must never spawn the raw `ssh`
 *      binary (`execFile`/`spawn`/`execFileSync`/`spawnSync` with `"ssh"`).
 *
 * Usage:
 *   node scripts/check-architecture.mjs [--root <dir>]
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../extensions/shared/install-logger.mjs";

const log = createLogger("check-architecture", undefined, path.resolve(import.meta.dirname, ".."));

/**
 * Lazily resolve the `typescript` compiler API without a top-level static
 * import so the script works when invoked from a published package install
 * (where devDependencies are absent) against a `--root` checkout that has
 * `node_modules/typescript`.
 *
 * Resolution order:
 *   1. Relative to `<rootDir>/package.json` (when provided — prefers the target checkout's compiler)
 *   2. Relative to this script (`import.meta.url`)
 *   3. Relative to `<process.cwd()>/package.json`
 *
 * @param {string} [rootDir]
 * @returns {typeof import("typescript")}
 */
export function loadTypeScript(rootDir) {
  const candidates = [];
  if (rootDir) {
    candidates.push(path.join(path.resolve(rootDir), "package.json"));
  }
  candidates.push(import.meta.url);
  candidates.push(path.join(process.cwd(), "package.json"));

  const seen = new Set();
  const searched = [];
  for (const base of candidates) {
    if (seen.has(base)) continue;
    seen.add(base);
    searched.push(base);
    try {
      const req = createRequire(base);
      const loaded = req("typescript");
      const resolved = loaded?.default ?? loaded;
      if (resolved && typeof resolved.createSourceFile === "function") {
        return resolved;
      }
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
        continue;
      }
      throw err;
    }
  }

  throw new Error(
    `Cannot resolve "typescript" (searched: ${searched.join(", ")}). Run "npm install" in the target repository.`,
  );
}

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".pi"]);
const SCAN_ROOTS = ["extensions", "scripts", "packages/pi-sidecar/src"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"];

export const HIGHER_EXTENSION_DIRS = new Set([
  "claude-sdk",
  "codex-acp",
  "orchestrator",
  "coms",
  "pidash",
  "pidiff",
  "pitasks",
  "providers",
  "statuspage",
  "ws-hub",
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
    "extensions/shared/user-service.ts -> extensions/orchestrator/project-settings",
    "The user service runs with the global settings and must compare them with what a session wants to start.",
  ],
  [
    "extensions/shared/ws-hub-client.ts -> extensions/orchestrator/project-settings",
    "Every caller must find the same hub, so the remote hub of the settings is read where the hub is looked up.",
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
const WS_HUB_SERVER_FILE_RE = /^scripts\/(?:pi-ws-server|ws-hub\/[^/]+)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
/** Run by plain Node, also on an install that has only this package. */
const SERVER_SCRIPT_RE = /^scripts\/(?:pidash-server|pidiff-server|pi-service)\.ts$/;
const WS_SERVER_MEMBER_NAMES = new Set(["Server", "WebSocketServer"]);
const PI_TASKS_PATH_RE = /\.pi[\\/]+tasks(?:$|[\\/])/;
const COMS_ALLOWED_TASK_STORE_EXPORTS = new Set(["resolveStorePath"]);

/**
 * Explicit allowlist of runtime files permitted to instantiate a WebSocket server.
 * All new real-time features must register a pluggable domain handler under
 * `scripts/ws-hub/` instead of creating a separate WebSocket server.
 */
export const SINGLE_WS_HUB_ALLOWLIST = new Map([
  ["scripts/pi-ws-server.ts", "Single control-plane WebSocket hub."],
  [
    "scripts/daemon-shared.ts",
    "Legacy PiDash/PiDiff server helper until Wave 2 (#1892/#1893) completes.",
  ],
  ["scripts/pidash-server.ts", "Legacy PiDash server until #1893 completes."],
  ["scripts/pidiff-server.ts", "Legacy PiDiff server until #1892 completes."],
]);

const FORBIDDEN_SETTINGS_MUTATOR_NAMES = new Set([
  "updateSetting",
  "updateSettingsTransaction",
  "writeSettingsFile",
  "bindSettingsAuthorityWriters",
  "writeAuthorizedSettingsFile",
]);

const FS_SETTINGS_WRITE_METHODS = new Set([
  "writeFileSync",
  "writeFile",
  "appendFileSync",
  "appendFile",
  "createWriteStream",
  "renameSync",
  "rename",
  "copyFileSync",
  "copyFile",
  "cpSync",
  "cp",
  "openSync",
  "open",
  "truncateSync",
  "truncate",
  "unlinkSync",
  "unlink",
  "rmSync",
  "rm",
  "linkSync",
  "link",
  "symlinkSync",
  "symlink",
]);

const SETTINGS_FILENAME_LITERAL_RE = /(?:^|[\\/"'`\s])pi-config-settings\.jsonc?(?:$|[\\/"'`\s])/i;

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

function scriptKindForFile(filePath, ts) {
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

function isStaticStringNode(node, ts) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function unwrapExpression(expr, ts) {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    (typeof ts.isSatisfiesExpression === "function" && ts.isSatisfiesExpression(current)) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function collectRequireBindings(sf, ts) {
  const createRequireNames = new Set(["createRequire"]);
  const requireNames = new Set(["require", "_require"]);

  function collectImports(node) {
    if (
      ts.isImportDeclaration(node) &&
      isStaticStringNode(node.moduleSpecifier, ts) &&
      (node.moduleSpecifier.text === "module" || node.moduleSpecifier.text === "node:module")
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          if (imported === "createRequire") {
            createRequireNames.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, collectImports);
  }

  collectImports(sf);

  function isCreateRequireCall(expr) {
    const unwrapped = unwrapExpression(expr, ts);
    if (!ts.isCallExpression(unwrapped)) return false;
    const callee = unwrapExpression(unwrapped.expression, ts);
    if (ts.isIdentifier(callee) && createRequireNames.has(callee.text)) return true;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire") return true;
    return false;
  }

  let changed = true;
  while (changed) {
    changed = false;
    function scanAssignments(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrapExpression(node.initializer, ts);
        if (
          (isCreateRequireCall(init) || (ts.isIdentifier(init) && requireNames.has(init.text))) &&
          !requireNames.has(node.name.text)
        ) {
          requireNames.add(node.name.text);
          changed = true;
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const rhs = unwrapExpression(node.right, ts);
        if (
          (isCreateRequireCall(rhs) || (ts.isIdentifier(rhs) && requireNames.has(rhs.text))) &&
          !requireNames.has(node.left.text)
        ) {
          requireNames.add(node.left.text);
          changed = true;
        }
      }
      ts.forEachChild(node, scanAssignments);
    }
    scanAssignments(sf);
  }

  return { requireNames, isCreateRequireCall };
}

function extractSpecifiersFromSourceFile(sf, ts, reqBindings) {
  const { requireNames, isCreateRequireCall } = reqBindings;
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
    if (ts.isImportDeclaration(node) && isStaticStringNode(node.moduleSpecifier, ts)) {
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
      isStaticStringNode(node.moduleSpecifier, ts)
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
      isStaticStringNode(node.moduleReference.expression, ts)
    ) {
      push(node.moduleReference.expression, "import-equals", Boolean(node.isTypeOnly));
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 && isStaticStringNode(arg0, ts)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          push(arg0, "dynamic-import", false);
        } else {
          const callee = unwrapExpression(node.expression, ts);
          if (
            (ts.isIdentifier(callee) && requireNames.has(callee.text)) ||
            isCreateRequireCall(callee)
          ) {
            push(arg0, "require", false);
          }
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isStaticStringNode(node.argument.literal, ts)
    ) {
      push(node.argument.literal, "import-type", true);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specs;
}

/**
 * Extract all module specifiers from a TS/JS file using `ts.createSourceFile`.
 *
 * @param {string} filePath
 * @param {string} sourceText
 * @param {typeof import("typescript")} [tsModule]
 * @returns {Array<{ specifier: string, line: number, kind: string, isTypeOnly: boolean }>}
 */
export function extractSpecifiers(filePath, sourceText, tsModule) {
  const ts = tsModule ?? loadTypeScript(path.dirname(path.resolve(filePath)));
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath, ts),
  );
  return extractSpecifiersFromSourceFile(sf, ts, collectRequireBindings(sf, ts));
}

function checkSingleWsHubBoundary(sf, relFile, ts, reqBindings, violations) {
  if (SINGLE_WS_HUB_ALLOWLIST.has(relFile)) return;
  const { requireNames, isCreateRequireCall } = reqBindings;
  const wsNamespaces = new Set(["WebSocket"]);
  const wsServerCtors = new Set(["WebSocketServer"]);

  function isWsModuleCall(expr) {
    let cur = unwrapExpression(expr, ts);
    while (ts.isAwaitExpression(cur)) cur = unwrapExpression(cur.expression, ts);
    if (!ts.isCallExpression(cur)) return false;
    const arg0 = cur.arguments[0];
    if (!arg0 || !isStaticStringNode(arg0, ts) || arg0.text !== "ws") return false;
    if (cur.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
    const callee = unwrapExpression(cur.expression, ts);
    return (
      (ts.isIdentifier(callee) && requireNames.has(callee.text)) ||
      isCreateRequireCall(callee)
    );
  }

  function isWsNamespaceExpr(expr) {
    const cur = unwrapExpression(expr, ts);
    return (ts.isIdentifier(cur) && wsNamespaces.has(cur.text)) || isWsModuleCall(cur);
  }

  function wsServerMemberAccess(expr) {
    const cur = unwrapExpression(expr, ts);
    if (
      ts.isPropertyAccessExpression(cur) &&
      WS_SERVER_MEMBER_NAMES.has(cur.name.text) &&
      isWsNamespaceExpr(cur.expression)
    ) {
      return cur.name.text;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      isStaticStringNode(cur.argumentExpression, ts) &&
      WS_SERVER_MEMBER_NAMES.has(cur.argumentExpression.text) &&
      isWsNamespaceExpr(cur.expression)
    ) {
      return cur.argumentExpression.text;
    }
    return null;
  }

  function addTo(set, name) {
    if (!set.has(name)) {
      set.add(name);
      return true;
    }
    return false;
  }

  let changed = true;
  while (changed) {
    changed = false;
    function collectWsBindings(node) {
      if (
        ts.isImportDeclaration(node) &&
        isStaticStringNode(node.moduleSpecifier, ts) &&
        node.moduleSpecifier.text === "ws" &&
        node.importClause &&
        !node.importClause.isTypeOnly
      ) {
        if (node.importClause.name && addTo(wsNamespaces, node.importClause.name.text)) {
          changed = true;
        }
        const nb = node.importClause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          if (addTo(wsNamespaces, nb.name.text)) changed = true;
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const imported = el.propertyName ? el.propertyName.text : el.name.text;
            if (WS_SERVER_MEMBER_NAMES.has(imported) && addTo(wsServerCtors, el.name.text)) {
              changed = true;
            }
          }
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        isStaticStringNode(node.moduleReference.expression, ts) &&
        node.moduleReference.expression.text === "ws"
      ) {
        if (addTo(wsNamespaces, node.name.text)) changed = true;
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) {
          const init = unwrapExpression(node.initializer, ts);
          if (isWsModuleCall(init) || (ts.isIdentifier(init) && wsNamespaces.has(init.text))) {
            if (addTo(wsNamespaces, node.name.text)) changed = true;
          } else if (wsServerMemberAccess(init) || (ts.isIdentifier(init) && wsServerCtors.has(init.text))) {
            if (addTo(wsServerCtors, node.name.text)) changed = true;
          }
        } else if (ts.isObjectBindingPattern(node.name) && isWsNamespaceExpr(node.initializer)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName
              ? ts.isIdentifier(el.propertyName) || isStaticStringNode(el.propertyName, ts)
                ? el.propertyName.text
                : null
              : el.name.text;
            if (prop && WS_SERVER_MEMBER_NAMES.has(prop) && addTo(wsServerCtors, el.name.text)) {
              changed = true;
            }
          }
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const rhs = unwrapExpression(node.right, ts);
        if (isWsModuleCall(rhs) || (ts.isIdentifier(rhs) && wsNamespaces.has(rhs.text))) {
          if (addTo(wsNamespaces, node.left.text)) changed = true;
        } else if (wsServerMemberAccess(rhs) || (ts.isIdentifier(rhs) && wsServerCtors.has(rhs.text))) {
          if (addTo(wsServerCtors, node.left.text)) changed = true;
        }
      }
      ts.forEachChild(node, collectWsBindings);
    }
    collectWsBindings(sf);
  }

  function visit(node) {
    if (ts.isNewExpression(node)) {
      const ctor = unwrapExpression(node.expression, ts);
      const isDirectCtor = ts.isIdentifier(ctor) && wsServerCtors.has(ctor.text);
      const isMemberCtor = Boolean(wsServerMemberAccess(ctor));
      if (isDirectCtor || isMemberCtor) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const ctorText = ctor.getText(sf);
        violations.push({
          rule: "single-ws-hub",
          file: relFile,
          line,
          reason: `Do not instantiate a new WebSocket server (new ${ctorText}(...)) outside scripts/pi-ws-server.ts; register a pluggable domain handler under scripts/ws-hub/ instead.`,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
}

/**
 * Rule 6 (#1933): Forbid cross-session task disk reads (`resolvePeerTaskStorePath`,
 * `.pi/tasks` path construction, or `pitasks/task-store` disk readers) in
 * `extensions/coms/*` and `scripts/pidash-api*.ts`.
 */
function checkNoCrossSessionTaskDiskReads(sf, relFile, absRoot, fileAbs, specs, ts, violations) {
  const isPidashApi = PIDASH_API_FILE_RE.test(relFile);
  const isComs = relFile.startsWith("extensions/coms/");
  if (!isPidashApi && !isComs) return;

  function pushViolation(node, reason) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push({
      rule: "no-cross-session-task-disk-reads",
      file: relFile,
      line,
      reason,
    });
  }

  function isPathJoinOrResolveCall(callee) {
    if (ts.isIdentifier(callee)) {
      return callee.text === "join" || callee.text === "resolve";
    }
    if (ts.isPropertyAccessExpression(callee)) {
      return callee.name.text === "join" || callee.name.text === "resolve";
    }
    return false;
  }

  function isTaskStoreSpecifier(cleanSpec) {
    const targetRel = resolveRelativeTargetRel(absRoot, fileAbs, cleanSpec);
    const targetNoExt = targetRel ? stripKnownExtension(targetRel) : "";
    return (
      targetNoExt === "extensions/pitasks/task-store" ||
      /(?:^|\/)pitasks\/task-store(?:\.[a-z]+)?$/.test(cleanSpec)
    );
  }

  // Lines already checked via static ImportDeclaration in extensions/coms/, so every other
  // import form (dynamic `import()`, `require()`, `createRequire`, `export ... from`) is caught below.
  const handledComsStaticImportLines = new Set();

  if (isPidashApi) {
    for (const imp of specs) {
      if (imp.isTypeOnly) continue;
      const cleanSpec = stripQueryAndHash(imp.specifier);
      if (isTaskStoreSpecifier(cleanSpec)) {
        violations.push({
          rule: "no-cross-session-task-disk-reads",
          file: relFile,
          line: imp.line,
          reason: `scripts/pidash-api* must not import "${imp.specifier}" — route /api/tasks exclusively through pi-ws-server`,
        });
      }
    }
  }

  function visit(node) {
    if (ts.isIdentifier(node) && node.text === "resolvePeerTaskStorePath") {
      pushViolation(
        node,
        'Do not reference "resolvePeerTaskStorePath" — route peer task lookups exclusively through pi-ws-server',
      );
    }

    if (isComs && ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      if (isStaticStringNode(node.moduleSpecifier, ts)) {
        const cleanSpec = stripQueryAndHash(node.moduleSpecifier.text);
        if (isTaskStoreSpecifier(cleanSpec)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          handledComsStaticImportLines.add(line);
          const clause = node.importClause;
          const named = clause?.namedBindings;
          if (!clause || clause.name || !named || !ts.isNamedImports(named)) {
            pushViolation(
              node,
              `extensions/coms/ must not import "${cleanSpec}" via default/namespace/side-effect import — route peer tasks exclusively through pi-ws-server`,
            );
          } else {
            for (const el of named.elements) {
              if (el.isTypeOnly) continue;
              const importedName = el.propertyName ? el.propertyName.text : el.name.text;
              if (!COMS_ALLOWED_TASK_STORE_EXPORTS.has(importedName)) {
                pushViolation(
                  el,
                  `extensions/coms/ must not import "${importedName}" from "${cleanSpec}" — route peer tasks exclusively through pi-ws-server`,
                );
              }
            }
          }
        }
      }
    }

    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      PI_TASKS_PATH_RE.test(node.text)
    ) {
      pushViolation(
        node,
        `Direct ".pi/tasks" disk path access ("${node.text}") is forbidden — route tasks exclusively through pi-ws-server`,
      );
    } else if (ts.isTemplateExpression(node)) {
      const fullStatic = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("");
      if (PI_TASKS_PATH_RE.test(fullStatic)) {
        pushViolation(
          node,
          'Direct ".pi/tasks" template path access is forbidden — route tasks exclusively through pi-ws-server',
        );
      }
    }

    if (ts.isCallExpression(node) && isPathJoinOrResolveCall(unwrapExpression(node.expression, ts))) {
      for (let i = 0; i + 1 < node.arguments.length; i += 1) {
        const a = unwrapExpression(node.arguments[i], ts);
        const b = unwrapExpression(node.arguments[i + 1], ts);
        if (
          isStaticStringNode(a, ts) &&
          isStaticStringNode(b, ts) &&
          a.text === ".pi" &&
          b.text === "tasks"
        ) {
          pushViolation(
            node,
            'Direct path construction for ".pi/tasks" is forbidden — route tasks exclusively through pi-ws-server',
          );
          break;
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);

  if (isComs) {
    for (const imp of specs) {
      if (imp.isTypeOnly) continue;
      if (handledComsStaticImportLines.has(imp.line)) continue;
      const cleanSpec = stripQueryAndHash(imp.specifier);
      if (isTaskStoreSpecifier(cleanSpec)) {
        violations.push({
          rule: "no-cross-session-task-disk-reads",
          file: relFile,
          line: imp.line,
          reason: `extensions/coms/ must not dynamically load or re-export "${imp.specifier}" — route peer tasks exclusively through pi-ws-server`,
        });
      }
    }
  }
}

function expressionMentionsSettingsFilename(node, ts, pathVars) {
  let found = false;
  function scan(n) {
    if (found) return;
    if (isStaticStringNode(n, ts)) {
      if (SETTINGS_FILENAME_LITERAL_RE.test(n.text)) {
        found = true;
        return;
      }
    } else if (ts.isIdentifier(n) && pathVars && pathVars.has(n.text)) {
      found = true;
      return;
    } else if (ts.isTemplateExpression(n)) {
      if (SETTINGS_FILENAME_LITERAL_RE.test(n.head.text)) {
        found = true;
        return;
      }
      for (const span of n.templateSpans) {
        if (SETTINGS_FILENAME_LITERAL_RE.test(span.literal.text)) {
          found = true;
          return;
        }
        scan(span.expression);
        if (found) return;
      }
      return;
    }
    ts.forEachChild(n, scan);
  }
  scan(node);
  return found;
}

function isProjectSettingsModuleSpec(specifier) {
  const clean = stripQueryAndHash(specifier);
  return /(?:^|\/)project-settings(?:\.[cm]?[jt]sx?)?$/.test(clean);
}

function isSettingsAuthorityModuleSpec(specifier) {
  const clean = stripQueryAndHash(specifier);
  return /(?:^|\/)settings-authority(?:\.[cm]?[jt]sx?)?$/.test(clean);
}

/**
 * Rule 9: Enforce one unified authorized settings-mutation interface (Issue #1941).
 *
 * Forbids importing, destructuring, dynamically loading, or calling low-level settings
 * persistence helpers (`updateSetting`, `updateSettingsTransaction`, `writeSettingsFile`,
 * `bindSettingsAuthorityWriters`, `writeAuthorizedSettingsFile`) or performing direct or
 * computed-path filesystem mutations targeting `pi-config-settings.json(c)` anywhere
 * outside the single settings authority.
 */
function checkSingleSettingsAuthorityBoundary(sf, relFile, ts, reqBindings, violations) {
  if (relFile === "extensions/orchestrator/project-settings.ts") return;

  const isAuthorityModule = relFile === "extensions/orchestrator/settings-authority.ts";
  const forbiddenNames = isAuthorityModule
    ? new Set(["updateSetting", "writeSettingsFile"])
    : FORBIDDEN_SETTINGS_MUTATOR_NAMES;

  const forbiddenLocalAliases = new Map();
  const forbiddenFsWriteAliases = new Map();
  const projectSettingsNamespaces = new Set();
  const settingsPathVars = new Set();

  function addMap(map, key, val) {
    if (map.has(key)) return false;
    map.set(key, val);
    return true;
  }

  function addSet(set, val) {
    if (set.has(val)) return false;
    set.add(val);
    return true;
  }

  function unwrapAwait(expr) {
    let cur = unwrapExpression(expr, ts);
    while (ts.isAwaitExpression(cur)) {
      cur = unwrapExpression(cur.expression, ts);
    }
    return cur;
  }

  function isSettingsModuleLoadCall(expr) {
    const cur = unwrapAwait(expr);
    if (!ts.isCallExpression(cur) || cur.arguments.length < 1) return false;
    const firstArg = unwrapExpression(cur.arguments[0], ts);
    if (!isStaticStringNode(firstArg, ts)) return false;
    const spec = firstArg.text;
    if (!isProjectSettingsModuleSpec(spec) && !isSettingsAuthorityModuleSpec(spec)) return false;
    if (cur.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
    const callee = unwrapExpression(cur.expression, ts);
    if (ts.isIdentifier(callee) && reqBindings.requireNames.has(callee.text)) return true;
    return false;
  }

  function isSettingsNamespaceExpr(expr) {
    const cur = unwrapAwait(expr);
    if (isSettingsModuleLoadCall(cur)) return true;
    return ts.isIdentifier(cur) && projectSettingsNamespaces.has(cur.text);
  }

  // First pass: check static imports & re-exports directly and seed namespace/alias maps.
  function scanStaticImports(node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const specText = isStaticStringNode(node.moduleSpecifier, ts) ? node.moduleSpecifier.text : "";
      const isSettingsMod =
        isProjectSettingsModuleSpec(specText) || isSettingsAuthorityModuleSpec(specText);
      const isFsMod =
        specText === "fs" ||
        specText === "node:fs" ||
        specText === "fs/promises" ||
        specText === "node:fs/promises";
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings) && isSettingsMod) {
        projectSettingsNamespaces.add(bindings.name.text);
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          if (isFsMod && FS_SETTINGS_WRITE_METHODS.has(imported)) {
            forbiddenFsWriteAliases.set(el.name.text, imported);
          }
          if (forbiddenNames.has(imported)) {
            forbiddenLocalAliases.set(el.name.text, imported);
            if (isSettingsMod) {
              const line = sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1;
              violations.push({
                rule: "single-settings-authority",
                file: relFile,
                line,
                reason: `Do not import low-level settings mutator "${imported}" from "${specText}"; route all settings writes through extensions/orchestrator/settings-authority.ts (mutateSetting / mutateSettingsTransaction).`,
              });
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      isStaticStringNode(node.moduleSpecifier, ts) &&
      (isProjectSettingsModuleSpec(node.moduleSpecifier.text) ||
        isSettingsAuthorityModuleSpec(node.moduleSpecifier.text)) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      const specText = node.moduleSpecifier.text;
      for (const el of node.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const exported = el.propertyName ? el.propertyName.text : el.name.text;
        if (forbiddenNames.has(exported)) {
          const line = sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1;
          violations.push({
            rule: "single-settings-authority",
            file: relFile,
            line,
            reason: `Do not re-export low-level settings mutator "${exported}" from "${specText}"; route all settings writes through extensions/orchestrator/settings-authority.ts.`,
          });
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      isStaticStringNode(node.moduleReference.expression, ts) &&
      (isProjectSettingsModuleSpec(node.moduleReference.expression.text) ||
        isSettingsAuthorityModuleSpec(node.moduleReference.expression.text))
    ) {
      projectSettingsNamespaces.add(node.name.text);
    }
    ts.forEachChild(node, scanStaticImports);
  }
  scanStaticImports(sf);

  // Fixed-point pass: track dynamic import/require namespaces, destructured aliases,
  // reassignments, fs write aliases, and computed settings-path variables.
  let changed = true;
  while (changed) {
    changed = false;
    function propagate(node) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapAwait(node.initializer);
        if (ts.isIdentifier(node.name)) {
          if (isSettingsNamespaceExpr(init)) {
            if (addSet(projectSettingsNamespaces, node.name.text)) changed = true;
          } else if (
            ts.isIdentifier(init) &&
            (forbiddenNames.has(init.text) || forbiddenLocalAliases.has(init.text))
          ) {
            if (addMap(forbiddenLocalAliases, node.name.text, forbiddenLocalAliases.get(init.text) ?? init.text)) {
              changed = true;
            }
          } else if (
            ts.isIdentifier(init) &&
            (FS_SETTINGS_WRITE_METHODS.has(init.text) || forbiddenFsWriteAliases.has(init.text))
          ) {
            if (addMap(forbiddenFsWriteAliases, node.name.text, forbiddenFsWriteAliases.get(init.text) ?? init.text)) {
              changed = true;
            }
          } else if (
            ts.isPropertyAccessExpression(init) &&
            isSettingsNamespaceExpr(init.expression) &&
            forbiddenNames.has(init.name.text)
          ) {
            if (addMap(forbiddenLocalAliases, node.name.text, init.name.text)) changed = true;
          } else if (
            ts.isPropertyAccessExpression(init) &&
            FS_SETTINGS_WRITE_METHODS.has(init.name.text)
          ) {
            if (addMap(forbiddenFsWriteAliases, node.name.text, init.name.text)) changed = true;
          }
          if (expressionMentionsSettingsFilename(node.initializer, ts, settingsPathVars)) {
            if (addSet(settingsPathVars, node.name.text)) changed = true;
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          const fromSettingsNs = isSettingsNamespaceExpr(init);
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName
              ? ts.isIdentifier(el.propertyName) || isStaticStringNode(el.propertyName, ts)
                ? el.propertyName.text
                : null
              : el.name.text;
            if (!prop) continue;
            if (fromSettingsNs && forbiddenNames.has(prop)) {
              if (addMap(forbiddenLocalAliases, el.name.text, prop)) changed = true;
            } else if (FS_SETTINGS_WRITE_METHODS.has(prop)) {
              if (addMap(forbiddenFsWriteAliases, el.name.text, prop)) changed = true;
            }
          }
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const rhs = unwrapAwait(node.right);
        if (isSettingsNamespaceExpr(rhs)) {
          if (addSet(projectSettingsNamespaces, node.left.text)) changed = true;
        } else if (
          ts.isIdentifier(rhs) &&
          (forbiddenNames.has(rhs.text) || forbiddenLocalAliases.has(rhs.text))
        ) {
          if (addMap(forbiddenLocalAliases, node.left.text, forbiddenLocalAliases.get(rhs.text) ?? rhs.text)) {
            changed = true;
          }
        } else if (
          ts.isPropertyAccessExpression(rhs) &&
          isSettingsNamespaceExpr(rhs.expression) &&
          forbiddenNames.has(rhs.name.text)
        ) {
          if (addMap(forbiddenLocalAliases, node.left.text, rhs.name.text)) changed = true;
        }
        if (expressionMentionsSettingsFilename(node.right, ts, settingsPathVars)) {
          if (addSet(settingsPathVars, node.left.text)) changed = true;
        }
      }
      ts.forEachChild(node, propagate);
    }
    propagate(sf);
  }

  // Exempt Podman container build/mount staging descriptors (they never write host settings files).
  const isPodmanStageDescriptorFile = relFile === "scripts/podman-peer-image.mjs";

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression, ts);
      if (ts.isIdentifier(callee)) {
        const directForbidden = forbiddenNames.has(callee.text)
          ? callee.text
          : forbiddenLocalAliases.get(callee.text);
        const fsMethod = FS_SETTINGS_WRITE_METHODS.has(callee.text)
          ? callee.text
          : forbiddenFsWriteAliases.get(callee.text);
        if (directForbidden) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            rule: "single-settings-authority",
            file: relFile,
            line,
            reason: `Do not call "${directForbidden}()" directly outside extensions/orchestrator/settings-authority.ts; use mutateSetting() / mutateSettingsTransaction() with a verified SettingsMutationProof.`,
          });
        } else if (
          fsMethod &&
          !isPodmanStageDescriptorFile &&
          node.arguments.some((arg) => expressionMentionsSettingsFilename(arg, ts, settingsPathVars))
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            rule: "single-settings-authority",
            file: relFile,
            line,
            reason: `Do not write pi-config-settings.json(c) directly via ${fsMethod}(); route all settings mutations through extensions/orchestrator/settings-authority.ts.`,
          });
        }
      } else if (ts.isPropertyAccessExpression(callee)) {
        const memberName = callee.name.text;
        const recv = unwrapExpression(callee.expression, ts);
        if (
          forbiddenNames.has(memberName) &&
          (isSettingsNamespaceExpr(recv) ||
            memberName === "updateSetting" ||
            memberName === "bindSettingsAuthorityWriters" ||
            memberName === "writeAuthorizedSettingsFile")
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            rule: "single-settings-authority",
            file: relFile,
            line,
            reason: `Do not call "${callee.getText(sf)}()" directly outside extensions/orchestrator/settings-authority.ts; use mutateSetting() / mutateSettingsTransaction() with a verified SettingsMutationProof.`,
          });
        } else if (
          FS_SETTINGS_WRITE_METHODS.has(memberName) &&
          !isPodmanStageDescriptorFile &&
          node.arguments.some((arg) => expressionMentionsSettingsFilename(arg, ts, settingsPathVars))
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            rule: "single-settings-authority",
            file: relFile,
            line,
            reason: `Do not write pi-config-settings.json(c) directly via ${callee.getText(sf)}(); route all settings mutations through extensions/orchestrator/settings-authority.ts.`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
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

const FORBIDDEN_COMS_DISK_IPC_MARKERS = [
  ".slot-",
  ".waiter-",
  ".autostart-",
  ".spawn-cap.lock",
];

function checkComsNoDiskIpcBoundary(sf, relFile, ts, violations) {
  if (relFile === "scripts/check-architecture.mjs") return;

  function checkLiteralText(node, text) {
    for (const marker of FORBIDDEN_COMS_DISK_IPC_MARKERS) {
      if (text.includes(marker)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push({
          rule: "coms-no-disk-ipc",
          file: relFile,
          line,
          reason: `Forbidden COMS local-disk IPC marker "${marker}"; coordinate spawn slots, waitlists, autostart leases, and supervision via pi-ws-server`,
        });
      }
    }
  }

  function isWatchCall(expr) {
    const callee = unwrapExpression(expr, ts);
    if (ts.isIdentifier(callee)) {
      return callee.text === "watch" || callee.text === "watchDirFn";
    }
    if (ts.isPropertyAccessExpression(callee)) {
      return callee.name.text === "watch";
    }
    return false;
  }

  function visit(node) {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      checkLiteralText(node, node.text);
    } else if (ts.isCallExpression(node) && isWatchCall(node.expression) && node.arguments.length > 0) {
      const arg0Text = node.arguments[0].getText(sf);
      if (/\bpeersDir\b/.test(arg0Text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push({
          rule: "coms-no-disk-ipc",
          file: relFile,
          line,
          reason: `Forbidden fs.watch on peersDir ("${arg0Text}"); subscribe to pi-ws-server COMS events instead`,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
}

function isForbiddenPidashApiRuntimePackage(specifier) {
  return (
    specifier === "@earendil-works" ||
    specifier.startsWith("@earendil-works/") ||
    specifier === "typebox" ||
    specifier.startsWith("typebox/")
  );
}

export const FORBIDDEN_LEGACY_SHIM_PATTERNS = [
  {
    token: "useLegacyTestClients",
    match: (text) => text === "useLegacyTestClients",
    reason: "Removed legacy Discord in-process piClients bypass (#1935); use pi-ws-server bridge instead",
  },
  {
    token: "CONFIRM_BRIDGE_SOCK_ENV",
    match: (text) => text === "CONFIRM_BRIDGE_SOCK_ENV",
    reason: "Removed legacy socket env constant (#1935); use CONFIRM_BRIDGE_URL_ENV instead",
  },
  {
    token: "PI_CONFIRM_BRIDGE_SOCK",
    match: (text) => text.includes("PI_CONFIRM_BRIDGE_SOCK"),
    reason: "Removed legacy socket env var (#1935); use __PI_CONFIRM_BRIDGE_URL instead",
  },
];

function checkForbiddenLegacyShims(sf, relFile, ts, violations) {
  if (relFile === "scripts/check-architecture.mjs") return;
  const seen = new Set();

  function record(node, pattern) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const key = `${line}:${pattern.token}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({
      rule: "no-legacy-shims",
      file: relFile,
      line,
      reason: `Forbidden legacy shim "${pattern.token}": ${pattern.reason}`,
    });
  }

  function visit(node) {
    if (ts.isIdentifier(node)) {
      for (const pattern of FORBIDDEN_LEGACY_SHIM_PATTERNS) {
        if (pattern.match(node.text)) record(node, pattern);
      }
    } else if (
      isStaticStringNode(node, ts) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      for (const pattern of FORBIDDEN_LEGACY_SHIM_PATTERNS) {
        if (pattern.match(node.text)) record(node, pattern);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
}

const REMOTE_MACHINES_REX_ONLY_FILES = new Set([
  "extensions/shared/remote-machines.ts",
  "extensions/shared/rex-remote.ts",
  "extensions/coms/coms-peers.ts",
  "scripts/ws-hub/machines-handler.ts",
]);

const SUBPROCESS_SPAWN_CALLEES = new Set([
  "execFile",
  "execFileSync",
  "execFileAsync",
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
]);

function checkRemoteMachinesNoSshSpawn(sf, relFile, ts, violations) {
  if (!REMOTE_MACHINES_REX_ONLY_FILES.has(relFile)) return;
  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const expr = unwrapExpression(node.expression, ts);
      let calleeName = null;
      if (ts.isIdentifier(expr)) {
        calleeName = expr.text;
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
        calleeName = expr.name.text;
      }
      if (calleeName && SUBPROCESS_SPAWN_CALLEES.has(calleeName)) {
        const firstArg = unwrapExpression(node.arguments[0], ts);
        if (isStaticStringNode(firstArg, ts)) {
          const val = firstArg.text.trim();
          const isSshBin =
            val === "ssh" ||
            val.endsWith("/ssh") ||
            ((calleeName === "exec" || calleeName === "execSync") && /^ssh(?:\s|$)/.test(val));
          if (isSshBin) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            violations.push({
              rule: "remote-machines-no-ssh-spawn",
              file: relFile,
              line: line + 1,
              reason: `Remote machine modules must use Rex only — spawning raw "${val}" via ${calleeName}() is forbidden (#1928)`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

/**
 * Run all architecture boundary checks under `rootDir`.
 *
 * @param {string} rootDir
 * @returns {{ ok: boolean, filesScanned: number, violations: Array<{ rule: string, file: string, line: number, reason: string }> }}
 */
export function checkArchitecture(rootDir) {
  const absRoot = path.resolve(rootDir);
  const ts = loadTypeScript(absRoot);
  const filesAbs = [];
  for (const relRoot of SCAN_ROOTS) {
    collectSourceFiles(path.join(absRoot, relRoot), filesAbs);
  }

  const parsedCache = new Map();
  function getParsedFile(fileAbs) {
    const cached = parsedCache.get(fileAbs);
    if (cached) return cached;
    const sourceText = fs.readFileSync(fileAbs, "utf8");
    const sf = ts.createSourceFile(
      fileAbs,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      scriptKindForFile(fileAbs, ts),
    );
    const reqBindings = collectRequireBindings(sf, ts);
    const specs = extractSpecifiersFromSourceFile(sf, ts, reqBindings);
    const entry = { sf, reqBindings, specs };
    parsedCache.set(fileAbs, entry);
    return entry;
  }

  function getSpecifiers(fileAbs) {
    return getParsedFile(fileAbs).specs;
  }

  const violations = [];
  const pidashApiEntries = [];
  const wsHubServerEntries = [];

  for (const fileAbs of filesAbs) {
    const relFile = toPosix(path.relative(absRoot, fileAbs));
    const { sf, reqBindings, specs } = getParsedFile(fileAbs);

    // Rule 5: Single WS hub boundary for runtime files under extensions/ and scripts/.
    // Rule 8: Zero ~/.pi/coms/peers/ local-disk IPC markers or fs.watch(peersDir) (#1934).
    if (relFile.startsWith("extensions/") || relFile.startsWith("scripts/")) {
      checkSingleWsHubBoundary(sf, relFile, ts, reqBindings, violations);
      checkComsNoDiskIpcBoundary(sf, relFile, ts, violations);
    }

    // Rule 6: No cross-session task disk reads in extensions/coms/* or scripts/pidash-api*.ts (#1933).
    if (relFile.startsWith("extensions/coms/") || PIDASH_API_FILE_RE.test(relFile)) {
      checkNoCrossSessionTaskDiskReads(sf, relFile, absRoot, fileAbs, specs, ts, violations);
    }

    // Rule 7: Forbid removed legacy compatibility shims in runtime code (#1935).
    checkForbiddenLegacyShims(sf, relFile, ts, violations);

    // Rule 9: Single authorized settings-mutation interface for all runtime files (#1941).
    checkSingleSettingsAuthorityBoundary(sf, relFile, ts, reqBindings, violations);

    // Rule 10: Remote machine modules must never spawn the raw `ssh` binary (Rex-only #1928).
    checkRemoteMachinesNoSshSpawn(sf, relFile, ts, violations);

    // Rule 1 entry collection: scripts/pidash-api.ts and scripts/pidash-api-*.ts
    if (PIDASH_API_FILE_RE.test(relFile)) {
      pidashApiEntries.push({ fileAbs, relFile });
    }

    // Rule 1b entry collection: scripts/pi-ws-server.ts and scripts/ws-hub/*.ts, and the other server scripts
    if (WS_HUB_SERVER_FILE_RE.test(relFile) || SERVER_SCRIPT_RE.test(relFile)) {
      wsHubServerEntries.push({ fileAbs, relFile });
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

  // Rule 1b: scripts/pi-ws-server.ts, scripts/ws-hub/*.ts and the other server scripts must never import
  // @earendil-works/* or typebox at runtime (directly or transitively).
  const seenWsHubViolations = new Set();
  for (const entry of wsHubServerEntries) {
    const visited = new Set();

    function walkWsHub(currentAbs, chain) {
      if (visited.has(currentAbs)) return;
      visited.add(currentAbs);
      const currentRel = toPosix(path.relative(absRoot, currentAbs));
      const specs = getSpecifiers(currentAbs);
      for (const imp of specs) {
        if (imp.isTypeOnly) continue;
        const cleanSpec = stripQueryAndHash(imp.specifier);
        if (isForbiddenPidashApiRuntimePackage(cleanSpec)) {
          const dedupKey = `${currentRel}:${imp.line}:${cleanSpec}`;
          if (!seenWsHubViolations.has(dedupKey)) {
            seenWsHubViolations.add(dedupKey);
            const viaSuffix =
              chain.length > 1 ? ` (reachable from ${chain.join(" -> ")})` : "";
            violations.push({
              rule: "ws-hub-no-pi-runtime",
              file: currentRel,
              line: imp.line,
              reason: `server scripts must not import "${imp.specifier}" at runtime${viaSuffix}`,
            });
          }
          continue;
        }
        const nextAbs = resolveLocalFile(absRoot, currentAbs, cleanSpec);
        if (nextAbs) {
          const nextRel = toPosix(path.relative(absRoot, nextAbs));
          walkWsHub(nextAbs, [...chain, nextRel]);
        }
      }
    }

    walkWsHub(entry.fileAbs, [entry.relFile]);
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

/**
 * Execute the CLI workflow and return the process exit code (0 on pass, 1 on failure).
 *
 * @param {string[]} argv
 * @param {{ logger?: { debug: Function, info: Function, warn: Function, error: Function }, stdout?: { write: (chunk: string) => unknown }, stderr?: { write: (chunk: string) => unknown } }} [deps]
 * @returns {number}
 */
export function runArchitectureCli(argv, deps = {}) {
  const logger = deps.logger ?? log;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  try {
    const { root, help } = parseCliArgs(argv);
    if (help) {
      stdout.write("Usage: node scripts/check-architecture.mjs [--root <dir>]\n");
      return 0;
    }
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`Root directory does not exist: ${root}`);
    }
    logger.debug("architecture_check_start", { root });
    const result = checkArchitecture(root);
    if (result.ok) {
      logger.info("architecture_check_passed", { root, filesScanned: result.filesScanned });
      stdout.write("Architecture boundaries passed.\n");
      return 0;
    }
    logger.error("architecture_check_failed", {
      root,
      filesScanned: result.filesScanned,
      violationCount: result.violations.length,
    });
    for (const v of result.violations) {
      stderr.write(`${v.file}:${v.line}: [${v.rule}] ${v.reason}\n`);
    }
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("architecture_check_error", { error: message });
    stderr.write(`check-architecture error: ${message}\n`);
    return 1;
  }
}

if (isDirectExecution()) {
  process.exit(runArchitectureCli(process.argv.slice(2)));
}
