import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv } from "./helpers/isolated-env.js";

import {
  HIGHER_EXTENSION_DIRS,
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
});
