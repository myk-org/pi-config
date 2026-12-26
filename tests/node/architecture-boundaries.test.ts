import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv } from "./helpers/isolated-env.js";

import {
  checkArchitecture,
  extractSpecifiers,
  HIGHER_EXTENSION_DIRS,
  loadTypeScript,
  runArchitectureCli,
} from "../../scripts/check-architecture.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check-architecture.mjs");

const tempDirs: string[] = [];

function createFixtureRoot(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-arch-gate-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function createIsolatedScriptCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-arch-isolated-"));
  tempDirs.push(dir);
  const relFiles = [
    "scripts/check-architecture.mjs",
    "extensions/shared/install-logger.mjs",
    "extensions/shared/logger-core.mjs",
  ];
  for (const rel of relFiles) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  return path.join(dir, "scripts", "check-architecture.mjs");
}

function runScript(
  scriptPath: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): { status: number | null; stdout: string; stderr: string } {
  const home = opts?.env?.HOME ?? createFixtureRoot({});
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts?.cwd ?? REPO_ROOT,
    encoding: "utf8",
    env: isolatedChildEnv(home, { PI_LOG_CHECK_ARCHITECTURE: "off", ...opts?.env }),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runCli(
  args: string[],
  envOverrides?: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  return runScript(SCRIPT_PATH, args, { cwd: REPO_ROOT, env: envOverrides });
}

interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  event: unknown;
  payload: unknown;
}

function createCaptureDeps() {
  const logs: LogEntry[] = [];
  let stdoutText = "";
  let stderrText = "";
  return {
    logs,
    getStdout: () => stdoutText,
    getStderr: () => stderrText,
    deps: {
      logger: {
        debug: (event: unknown, payload?: unknown) => logs.push({ level: "debug", event, payload }),
        info: (event: unknown, payload?: unknown) => logs.push({ level: "info", event, payload }),
        warn: (event: unknown, payload?: unknown) => logs.push({ level: "warn", event, payload }),
        error: (event: unknown, payload?: unknown) => logs.push({ level: "error", event, payload }),
      },
      stdout: {
        write: (chunk: string) => {
          stdoutText += chunk;
          return true;
        },
      },
      stderr: {
        write: (chunk: string) => {
          stderrText += chunk;
          return true;
        },
      },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("AST architecture boundary gate (scripts/check-architecture.mjs, #1581)", () => {
  it("passes via CLI on the real repository", () => {
    const cli = runCli([]);
    assert.equal(cli.status, 0, `expected exit 0, got stderr:\n${cli.stderr}`);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
    assert.equal(cli.stderr, "");
  });

  it("passes via checkArchitecture API on the real repository", () => {
    const api = checkArchitecture(REPO_ROOT);
    assert.equal(api.ok, true);
    assert.ok(api.filesScanned > 50, `expected >50 scanned files, got ${api.filesScanned}`);
    assert.deepEqual(api.violations, []);
  });

  it("forbids direct runtime @earendil-works/* imports in scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        "// line 1",
        'import { createAgentSession } from "@earendil-works/pi-coding-agent";',
        "export const x = createAgentSession;",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:2:.*pidash-api-no-pi-runtime/);
  });

  it("forbids direct runtime typebox imports in scripts/pidash-api-*.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api-extra.ts": [
        'export { Type } from "typebox";',
        'export async function load() { return await import("typebox/compiler"); }',
        'export function req() { return require("typebox"); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api-extra\.ts:1:.*pidash-api-no-pi-runtime/);
    assert.match(cli.stderr, /scripts\/pidash-api-extra\.ts:2:.*pidash-api-no-pi-runtime/);
    assert.match(cli.stderr, /scripts\/pidash-api-extra\.ts:3:.*pidash-api-no-pi-runtime/);
  });

  it("forbids packages that only Pi brings in the scripts that run as a service", () => {
    const scripts = ["scripts/pidash-server.ts", "scripts/pidiff-server.ts", "scripts/pi-service.ts"];
    const root = createFixtureRoot(Object.fromEntries(scripts.map((file) => [file, 'import { Type } from "typebox";\nexport const t = Type;\n'])));
    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    for (const file of scripts) assert.match(cli.stderr, new RegExp(`${file}:1:.*ws-hub-no-pi-runtime`));
  });

  it("forbids transitive runtime @earendil-works/* imports reachable from scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": 'import { helper } from "./pidash-helper.ts";\nexport const h = helper;\n',
      "scripts/pidash-helper.ts": 'import { getModel } from "@earendil-works/pi-ai";\nexport const helper = getModel;\n',
    });

    const cli = runCli([`--root=${root}`]);
    assert.equal(cli.status, 1);
    assert.match(
      cli.stderr,
      /scripts\/pidash-helper\.ts:1:.*reachable from scripts\/pidash-api\.ts -> scripts\/pidash-helper\.ts/,
    );
  });

  it("forbids createRequire alias calls loading forbidden packages", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import { createRequire as makeReq } from "node:module";',
        "const load = makeReq(import.meta.url);",
        'export const ai = load("@earendil-works/pi-ai");',
      ].join("\n"),
      "extensions/shared/via-create-require.ts": [
        'import * as mod from "node:module";',
        'export const bad = mod.createRequire(import.meta.url)("../coms/coms-p2p.js");',
      ].join("\n"),
      "extensions/coms/direct-create-require.ts": [
        'import { createRequire } from "node:module";',
        'export const bad = createRequire(import.meta.url)("../../scripts/podman-peer-image.mjs");',
      ].join("\n"),
      "packages/pi-sidecar/src/via-create-require.ts": [
        'import { createRequire } from "node:module";',
        "const loader = createRequire(import.meta.url);",
        "const alias = loader;",
        'export const bad = alias("../../../extensions/orchestrator/utils.js");',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:3:.*pidash-api-no-pi-runtime/);
    assert.match(cli.stderr, /extensions\/shared\/via-create-require\.ts:2:.*shared-no-higher-extension/);
    assert.match(cli.stderr, /extensions\/coms\/direct-create-require\.ts:2:.*extensions-no-podman-mjs/);
    assert.match(cli.stderr, /packages\/pi-sidecar\/src\/via-create-require\.ts:4:.*sidecar-no-orchestrator/);
  });

  it("allows type-only @earendil-works/* imports in scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
        "export type Api = ExtensionAPI;",
        'export type Mod = typeof import("@earendil-works/pi-ai");',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
  });

  it("allows type-only typebox imports in scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import { type Static } from "typebox";',
        'export type { Static };',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
  });

  it("forbids extensions/shared/ imports from higher-level extension directories", () => {
    const files: Record<string, string> = {};
    for (const dir of HIGHER_EXTENSION_DIRS) {
      files[`extensions/shared/from-${dir}.ts`] = `import { x } from "../${dir}/mod.js";\nexport { x };\n`;
    }
    files["extensions/shared/dynamic.ts"] = 'export const load = () => import("../coms/coms-p2p.js");\n';
    files["extensions/shared/reexport.ts"] = 'export { foo } from "../orchestrator/index.js";\n';

    const root = createFixtureRoot(files);
    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);

    for (const dir of HIGHER_EXTENSION_DIRS) {
      assert.match(cli.stderr, new RegExp(`extensions/shared/from-${dir}\\.ts:1:.*shared-no-higher-extension`));
    }
    assert.match(cli.stderr, /extensions\/shared\/dynamic\.ts:1:.*shared-no-higher-extension/);
    assert.match(cli.stderr, /extensions\/shared\/reexport\.ts:1:.*shared-no-higher-extension/);
  });

  it("forbids non-allowlisted higher-level imports from allowlisted extensions/shared/ files", () => {
    const root = createFixtureRoot({
      "extensions/shared/logger.ts": 'import { bad } from "../coms/coms-p2p.js";\nexport { bad };\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/shared\/logger\.ts:1:.*shared-no-higher-extension/);
  });

  it("allows sibling imports inside extensions/shared/", () => {
    const root = createFixtureRoot({
      "extensions/shared/a.ts": 'import { b } from "./b.js";\nexport const a = b;\n',
      "extensions/shared/b.ts": "export const b = 1;\n",
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it("forbids packages/pi-sidecar/src/ imports from extensions/orchestrator/", () => {
    const root = createFixtureRoot({
      "packages/pi-sidecar/src/bad-static.ts":
        'import { getSetting } from "../../../extensions/orchestrator/project-settings.js";\nexport { getSetting };\n',
      "packages/pi-sidecar/src/bad-dynamic.ts":
        'export const load = () => import("../../../extensions/orchestrator/utils.js");\n',
      "packages/pi-sidecar/src/ok.ts": 'import { ok } from "./ok-helper.js";\nexport { ok };\n',
      "packages/pi-sidecar/src/ok-helper.ts": "export const ok = true;\n",
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /packages\/pi-sidecar\/src\/bad-static\.ts:1:.*sidecar-no-orchestrator/);
    assert.match(cli.stderr, /packages\/pi-sidecar\/src\/bad-dynamic\.ts:1:.*sidecar-no-orchestrator/);
    assert.doesNotMatch(cli.stderr, /packages\/pi-sidecar\/src\/ok\.ts/);
  });

  it("forbids extensions/ imports of scripts/podman-peer-image.mjs", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-static.ts":
        'import { buildPeerContainerName } from "../../scripts/podman-peer-image.mjs";\nexport { buildPeerContainerName };\n',
      "extensions/orchestrator/bad-export.ts":
        'export { DEFAULT_BASE_IMAGE } from "../../scripts/podman-peer-image.mjs";\n',
      "extensions/pidash/bad-dynamic.ts":
        'export const load = () => import("../../scripts/podman-peer-image.mjs?v=1");\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-static\.ts:1:.*extensions-no-podman-mjs/);
    assert.match(cli.stderr, /extensions\/orchestrator\/bad-export\.ts:1:.*extensions-no-podman-mjs/);
    assert.match(cli.stderr, /extensions\/pidash\/bad-dynamic\.ts:1:.*extensions-no-podman-mjs/);
  });

  it("allows scripts/ imports of scripts/podman-peer-image.mjs", () => {
    const root = createFixtureRoot({
      "scripts/coms-peer-supervisor.mjs":
        'import { DEFAULT_BASE_IMAGE } from "./podman-peer-image.mjs";\nexport { DEFAULT_BASE_IMAGE };\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it("ignores import-like text inside comments", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        '// import { createAgentSession } from "@earendil-works/pi-coding-agent";',
        '/* import { Type } from "typebox"; */',
      ].join("\n"),
      "extensions/shared/clean.ts": '// import { foo } from "../orchestrator/index.js";\n',
      "packages/pi-sidecar/src/clean.ts": '// import { x } from "../../../extensions/orchestrator/utils.js";\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it("ignores import-like text inside string literals", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": 'export const doc = `import { Type } from "typebox"`;\n',
      "extensions/shared/clean.ts":
        'export const hint = "import from ../coms/coms-p2p.js and ../../scripts/podman-peer-image.mjs";\n',
      "packages/pi-sidecar/src/clean.ts": 'export const msg = "extensions/orchestrator/utils.js";\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it("prints usage on --help", () => {
    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-architecture\.mjs/);
  });

  it("exits non-zero when --root directory does not exist", () => {
    const missing = runCli(["--root", "/nonexistent/pi-arch-gate-dir"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Root directory does not exist/);
  });

  it("exits non-zero on unknown CLI arguments", () => {
    const unknown = runCli(["--bogus"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown argument/);
  });

  it("logs start at debug level on CLI run", () => {
    const root = createFixtureRoot({
      "extensions/shared/ok.ts": "export const ok = 1;\n",
    });
    const capture = createCaptureDeps();
    const exitCode = runArchitectureCli(["--root", root], capture.deps);
    assert.equal(exitCode, 0);
    assert.ok(
      capture.logs.some((entry) => entry.level === "debug" && entry.event === "architecture_check_start"),
      "expected debug architecture_check_start log",
    );
  });

  it("logs pass at info level when no violations exist", () => {
    const root = createFixtureRoot({
      "extensions/shared/ok.ts": "export const ok = 1;\n",
    });
    const capture = createCaptureDeps();
    const exitCode = runArchitectureCli(["--root", root], capture.deps);
    assert.equal(exitCode, 0);
    assert.equal(capture.getStdout().trim(), "Architecture boundaries passed.");
    assert.ok(
      capture.logs.some((entry) => entry.level === "info" && entry.event === "architecture_check_passed"),
      "expected info architecture_check_passed log",
    );
  });

  it("logs failure at error level when boundary violations exist", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": 'import { Type } from "typebox";\nexport const t = Type;\n',
    });
    const capture = createCaptureDeps();
    const exitCode = runArchitectureCli(["--root", root], capture.deps);
    assert.equal(exitCode, 1);
    assert.match(capture.getStderr(), /scripts\/pidash-api\.ts:1:.*pidash-api-no-pi-runtime/);
    assert.ok(
      capture.logs.some((entry) => entry.level === "error" && entry.event === "architecture_check_failed"),
      "expected error architecture_check_failed log",
    );
    assert.equal(
      capture.logs.some((entry) => entry.level === "warn" && entry.event === "architecture_check_failed"),
      false,
    );
  });

  it("logs CLI argument errors at error level", () => {
    const capture = createCaptureDeps();
    const exitCode = runArchitectureCli(["--bogus"], capture.deps);
    assert.equal(exitCode, 1);
    assert.ok(
      capture.logs.some((entry) => entry.level === "error" && entry.event === "architecture_check_error"),
      "expected error architecture_check_error log",
    );
  });

  it("logs start and pass events in the repository, not in the user's home", () => {
    const home = createFixtureRoot({});
    const script = createIsolatedScriptCopy();
    const cli = runScript(script, ["--root", REPO_ROOT], {
      cwd: home,
      env: { NODE_PATH: "", HOME: home, PI_LOG_CHECK_ARCHITECTURE: "debug" },
    });
    assert.equal(cli.status, 0, cli.stderr);

    const content = fs.readFileSync(path.join(path.dirname(script), "..", ".pi", "logs", "check-architecture", "install.log"), "utf8");
    assert.match(content, /architecture_check_start/);
    assert.match(content, /architecture_check_passed/);
    assert.equal(fs.existsSync(path.join(home, ".pi")), false);
  });

  it("resolves TypeScript lazily from --root when invoked from an isolated temp copy", () => {
    const isolatedScript = createIsolatedScriptCopy();
    const emptyCwd = createFixtureRoot({});
    const cli = runScript(isolatedScript, ["--root", REPO_ROOT], {
      cwd: emptyCwd,
      env: { NODE_PATH: "" },
    });
    assert.equal(cli.status, 0, `expected exit 0, got stderr:\n${cli.stderr}`);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
  });

  it("resolves TypeScript lazily from cwd when --root has no node_modules", () => {
    const isolatedScript = createIsolatedScriptCopy();
    const fixtureRoot = createFixtureRoot({
      "scripts/pidash-api.ts": 'import { Type } from "typebox";\nexport const t = Type;\n',
    });
    const cli = runScript(isolatedScript, ["--root", fixtureRoot], {
      cwd: REPO_ROOT,
      env: { NODE_PATH: "" },
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:1:.*pidash-api-no-pi-runtime/);
  });

  it("prints usage on --help from an isolated temp copy without TypeScript installed", () => {
    const isolatedScript = createIsolatedScriptCopy();
    const emptyCwd = createFixtureRoot({});
    const cli = runScript(isolatedScript, ["--help"], {
      cwd: emptyCwd,
      env: { NODE_PATH: "" },
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /Usage: node scripts\/check-architecture\.mjs/);
  });

  it("reports an actionable error when TypeScript cannot be resolved from any search root", () => {
    const isolatedScript = createIsolatedScriptCopy();
    const emptyCwd = createFixtureRoot({});
    const emptyRoot = createFixtureRoot({
      "extensions/shared/ok.ts": "export const ok = 1;\n",
    });
    const cli = runScript(isolatedScript, ["--root", emptyRoot], {
      cwd: emptyCwd,
      env: { NODE_PATH: "" },
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /Cannot resolve "typescript"/);
  });

  it("prefers TypeScript installed in --root over the script directory", () => {
    const sentinelRoot = createFixtureRoot({
      "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", main: "index.js" }),
      "node_modules/typescript/index.js":
        'module.exports = { __sentinel: "from-root", createSourceFile() {} };\n',
    });
    const resolved = loadTypeScript(sentinelRoot) as unknown as { __sentinel?: string };
    assert.equal(resolved.__sentinel, "from-root");
  });

  it("handles TypeScript compilers without isSatisfiesExpression", () => {
    const realTs = loadTypeScript(REPO_ROOT);
    const legacyTs = new Proxy(realTs, {
      get(target, prop, receiver) {
        if (prop === "isSatisfiesExpression") return undefined;
        return Reflect.get(target, prop, receiver);
      },
    });
    const specs = extractSpecifiers(
      "scripts/pidash-api.ts",
      'import { createRequire } from "node:module";\nconst load = (createRequire(import.meta.url));\nexport const t = load("typebox");\n',
      legacyTs,
    );
    assert.ok(specs.some((s) => s.specifier === "typebox" && s.kind === "require"));
  });

  it("forbids unauthorized WebSocket server instantiation outside the single WS hub allowlist", () => {
    const root = createFixtureRoot({
      "extensions/foo/bad-wss.ts": [
        'import { WebSocketServer } from "ws";',
        "export const wss = new WebSocketServer({ noServer: true });",
      ].join("\n"),
      "scripts/bad-alias-ws.mjs": [
        'import wsMod from "ws";',
        "export const wss = new wsMod.Server({ noServer: true });",
      ].join("\n"),
      "scripts/pi-ws-server.ts": [
        'import { WebSocketServer } from "ws";',
        "export const hub = new WebSocketServer({ noServer: true });",
      ].join("\n"),
      "scripts/daemon-shared.ts": [
        'import WebSocket from "ws";',
        "export const legacy = new WebSocket.Server({ noServer: true });",
      ].join("\n"),
      "scripts/pidash-server.ts": [
        'import WebSocket from "ws";',
        "export const legacy = new WebSocket.Server({ noServer: true });",
      ].join("\n"),
      "scripts/pidiff-server.ts": [
        'import WebSocket from "ws";',
        "export const legacy = new WebSocket.Server({ noServer: true });",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/bad-wss\.ts:2:.*single-ws-hub.*scripts\/ws-hub\//);
    assert.match(cli.stderr, /scripts\/bad-alias-ws\.mjs:2:.*single-ws-hub.*scripts\/ws-hub\//);
    assert.doesNotMatch(
      cli.stderr,
      /^scripts\/(?:pi-ws-server|daemon-shared|pidash-server|pidiff-server)\.ts:/m,
    );
  });

  it("forbids aliased WebSocketServer constructors outside the single WS hub allowlist", () => {
    const root = createFixtureRoot({
      "extensions/foo/const-alias-wss.ts": [
        'import { WebSocketServer } from "ws";',
        "const Ctor = WebSocketServer;",
        "export const wss = new Ctor({ noServer: true });",
      ].join("\n"),
      "scripts/let-alias-wss.mjs": [
        'import wsMod from "ws";',
        "let Srv = wsMod.Server;",
        "let Srv2 = Srv;",
        "export const wss = new Srv2({ noServer: true });",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/const-alias-wss\.ts:3:.*single-ws-hub/);
    assert.match(cli.stderr, /scripts\/let-alias-wss\.mjs:4:.*single-ws-hub/);
  });

  it("forbids COMS peersDir local-disk IPC markers and fs.watch(peersDir) under extensions/ and scripts/ (#1934)", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-slot.ts": [
        'export const slot = ".slot-abc.slot";',
        'export const waiter = `.waiter-${"x"}.waiter`;',
        'export const autostart = ".autostart-proj.lock";',
      ].join("\n"),
      "scripts/bad-watch.mjs": [
        'import fs from "node:fs";',
        'const peersDir = "/tmp/peers";',
        "export const w = fs.watch(peersDir, () => {});",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-slot\.ts:1:.*coms-no-disk-ipc.*\.slot-/);
    assert.match(cli.stderr, /extensions\/coms\/bad-slot\.ts:2:.*coms-no-disk-ipc.*\.waiter-/);
    assert.match(cli.stderr, /extensions\/coms\/bad-slot\.ts:3:.*coms-no-disk-ipc.*\.autostart-/);
    assert.match(cli.stderr, /scripts\/bad-watch\.mjs:3:.*coms-no-disk-ipc.*peersDir/);
  });

  it("forbids resolvePeerTaskStorePath references in extensions/coms/", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-peer-tasks.ts": [
        "export function resolvePeerTaskStorePath(x: unknown) { return x; }",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-peer-tasks\.ts:1:.*no-cross-session-task-disk-reads/);
  });

  it("forbids direct .pi/tasks disk path access in scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import * as path from "node:path";',
        'export const d1 = path.join("/repo", ".pi", "tasks");',
        'export const d2 = "/repo/.pi/tasks/tasks-1.json";',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:2:.*no-cross-session-task-disk-reads/);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:3:.*no-cross-session-task-disk-reads/);
  });

  it("forbids pitasks/task-store imports in scripts/pidash-api.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import { TaskStore } from "../extensions/pitasks/task-store.ts";',
        "export const S = TaskStore;",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/pidash-api\.ts:1:.*no-cross-session-task-disk-reads/);
  });

  it("forbids cross-session TaskStore disk readers in extensions/coms/", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-disk-reader.ts": [
        'import { listTasksAtStorePath } from "../pitasks/task-store.js";',
        "export const read = listTasksAtStorePath;",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-disk-reader\.ts:1:.*no-cross-session-task-disk-reads/);
  });

  it("forbids dynamic or namespace imports of pitasks/task-store in extensions/coms/", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-ns-import.ts": [
        'import * as storeMod from "../pitasks/task-store.js";',
        "export const m = storeMod;",
      ].join("\n"),
      "extensions/coms/bad-dynamic-import.ts": [
        'export async function load() { return await import("../pitasks/task-store.js"); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-ns-import\.ts:1:.*no-cross-session-task-disk-reads/);
    assert.match(cli.stderr, /extensions\/coms\/bad-dynamic-import\.ts:1:.*no-cross-session-task-disk-reads/);
  });

  it("forbids removed legacy compatibility shims in runtime code (#1935)", () => {
    const root = createFixtureRoot({
      "extensions/pidash/bad-discord.ts": "export const useLegacyTestClients = true;\n",
      "extensions/orchestrator/bad-confirm.ts": [
        'export const CONFIRM_BRIDGE_SOCK_ENV = "__PI_CONFIRM_BRIDGE_SOCK";',
        'export const envVal = process.env["PI_CONFIRM_BRIDGE_SOCK"];',
      ].join("\n"),
      "scripts/bad-helper.ts": 'export const legacy = process.env.PI_CONFIRM_BRIDGE_SOCK ?? "";\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/pidash\/bad-discord\.ts:1:.*no-legacy-shims.*useLegacyTestClients/);
    assert.match(cli.stderr, /extensions\/orchestrator\/bad-confirm\.ts:1:.*no-legacy-shims.*CONFIRM_BRIDGE_SOCK_ENV/);
    assert.match(cli.stderr, /extensions\/orchestrator\/bad-confirm\.ts:1:.*no-legacy-shims.*PI_CONFIRM_BRIDGE_SOCK/);
    assert.match(cli.stderr, /extensions\/orchestrator\/bad-confirm\.ts:2:.*no-legacy-shims.*PI_CONFIRM_BRIDGE_SOCK/);
    assert.match(cli.stderr, /scripts\/bad-helper\.ts:1:.*no-legacy-shims.*PI_CONFIRM_BRIDGE_SOCK/);
  });

  it("forbids direct updateSetting calls in extensions outside settings-authority", () => {
    const root = createFixtureRoot({
      "extensions/foo/bypass.ts": [
        'import { updateSetting } from "../orchestrator/project-settings.js";',
        'export const res = updateSetting(process.cwd(), "global", "dco", true);',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/bypass\.ts:.*single-settings-authority/);
  });

  it("forbids direct updateSetting calls in scripts outside settings-authority", () => {
    const root = createFixtureRoot({
      "scripts/ws-hub/rogue-handler.ts": [
        'import { updateSetting } from "../../extensions/orchestrator/project-settings.ts";',
        'export function write() { return updateSetting(process.cwd(), "global", "remote_machines", []); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/ws-hub\/rogue-handler\.ts:.*single-settings-authority/);
  });

  it("forbids aliased updateSettingsTransaction imports outside settings-authority", () => {
    const root = createFixtureRoot({
      "extensions/foo/alias-bypass.ts": [
        'import { updateSettingsTransaction as tx } from "../orchestrator/project-settings.js";',
        'export function write() { return tx(process.cwd(), "project", []); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/alias-bypass\.ts:.*single-settings-authority/);
  });

  it("forbids direct writeSettingsFile calls outside project-settings", () => {
    const root = createFixtureRoot({
      "extensions/foo/raw-write.ts": [
        'import { writeSettingsFile } from "../orchestrator/project-settings.js";',
        'export function write(p: string) { writeSettingsFile(p, { dco: true }); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/raw-write\.ts:.*single-settings-authority/);
  });

  it("forbids direct fs writes targeting pi-config-settings.json outside project-settings", () => {
    const root = createFixtureRoot({
      "scripts/direct-fs-bypass.ts": [
        'import * as fs from "node:fs";',
        'import * as path from "node:path";',
        'export function bypass(home: string) {',
        '  fs.writeFileSync(path.join(home, ".pi", "pi-config-settings.json"), "{}");',
        "}",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/direct-fs-bypass\.ts:4:.*single-settings-authority/);
  });

  it("forbids computed settings path variables passed to fs write calls", () => {
    const root = createFixtureRoot({
      "scripts/computed-path-bypass.ts": [
        'import * as fs from "node:fs";',
        'import * as path from "node:path";',
        'export function bypass(home: string) {',
        '  const target = path.join(home, ".pi", "pi-config-settings.json");',
        '  const alias = target;',
        '  fs.writeFileSync(alias, "{}");',
        "}",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/computed-path-bypass\.ts:6:.*single-settings-authority/);
  });

  it("forbids fs copyFileSync targeting pi-config-settings.json outside project-settings", () => {
    const root = createFixtureRoot({
      "scripts/copy-bypass.ts": [
        'import { copyFileSync } from "node:fs";',
        'export function bypass(src: string, home: string) {',
        '  copyFileSync(src, `${home}/.pi/pi-config-settings.json`);',
        "}",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/copy-bypass\.ts:3:.*single-settings-authority/);
  });

  it("forbids destructured dynamic import of project-settings mutators", () => {
    const root = createFixtureRoot({
      "extensions/foo/dyn-bypass.ts": [
        "export async function bypass() {",
        '  const { updateSetting: u } = await import("../orchestrator/project-settings.js");',
        '  return u(process.cwd(), "global", "dco", true);',
        "}",
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/dyn-bypass\.ts:3:.*single-settings-authority/);
  });

  it("forbids require namespace calls to project-settings mutators", () => {
    const root = createFixtureRoot({
      "scripts/req-bypass.mjs": [
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url);",
        'const ps = req("../extensions/orchestrator/project-settings.ts");',
        'export function bypass() { return ps.bindSettingsAuthorityWriters(); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /scripts\/req-bypass\.mjs:4:.*single-settings-authority/);
  });

  it("forbids writeAuthorizedSettingsFile calls outside settings-authority", () => {
    const root = createFixtureRoot({
      "extensions/foo/raw-auth-bypass.ts": [
        'import { writeAuthorizedSettingsFile } from "../orchestrator/settings-authority.js";',
        'export function bypass(p: any, file: string) { writeAuthorizedSettingsFile(p, file, {}); }',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/foo\/raw-auth-bypass\.ts:.*single-settings-authority/);
  });
});
