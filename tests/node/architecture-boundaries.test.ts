import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkArchitecture, HIGHER_EXTENSION_DIRS } from "../../scripts/check-architecture.mjs";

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

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, PI_LOG_CHECK_ARCHITECTURE: "off" },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("AST architecture boundary gate (scripts/check-architecture.mjs, #1581)", () => {
  it("passes cleanly on the real repository via CLI and API", () => {
    const cli = runCli([]);
    assert.equal(cli.status, 0, `expected exit 0, got stderr:\n${cli.stderr}`);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
    assert.equal(cli.stderr, "");

    const api = checkArchitecture(REPO_ROOT);
    assert.equal(api.ok, true);
    assert.ok(api.filesScanned > 50, `expected >50 scanned files, got ${api.filesScanned}`);
    assert.deepEqual(api.violations, []);
  });

  it("enforces Rule 1: scripts/pidash-api*.ts forbids runtime @earendil-works/* and typebox imports (direct & transitive)", () => {
    const directRoot = createFixtureRoot({
      "scripts/pidash-api.ts": [
        "// line 1",
        'import { createAgentSession } from "@earendil-works/pi-coding-agent";',
        'export const x = createAgentSession;',
      ].join("\n"),
      "scripts/pidash-api-extra.ts": [
        'export { Type } from "typebox";',
        'export async function load() { return await import("typebox/compiler"); }',
        'export function req() { return require("@earendil-works/pi-ai"); }',
      ].join("\n"),
    });

    const directCli = runCli(["--root", directRoot]);
    assert.equal(directCli.status, 1);
    assert.match(directCli.stderr, /scripts\/pidash-api\.ts:2:.*pidash-api-no-pi-runtime/);
    assert.match(directCli.stderr, /scripts\/pidash-api-extra\.ts:1:.*pidash-api-no-pi-runtime/);
    assert.match(directCli.stderr, /scripts\/pidash-api-extra\.ts:2:.*pidash-api-no-pi-runtime/);
    assert.match(directCli.stderr, /scripts\/pidash-api-extra\.ts:3:.*pidash-api-no-pi-runtime/);

    const transitiveRoot = createFixtureRoot({
      "scripts/pidash-api.ts": 'import { helper } from "./pidash-helper.ts";\nexport const h = helper;\n',
      "scripts/pidash-helper.ts": 'import { getModel } from "@earendil-works/pi-ai";\nexport const helper = getModel;\n',
    });

    const transitiveCli = runCli([`--root=${transitiveRoot}`]);
    assert.equal(transitiveCli.status, 1);
    assert.match(
      transitiveCli.stderr,
      /scripts\/pidash-helper\.ts:1:.*reachable from scripts\/pidash-api\.ts -> scripts\/pidash-helper\.ts/,
    );
  });

  it("allows type-only @earendil-works/* and typebox imports in scripts/pidash-api*.ts", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
        'import { type Static } from "typebox";',
        'export type { Static };',
        'export type Api = ExtensionAPI;',
        'export type Mod = typeof import("@earendil-works/pi-ai");',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.trim(), "Architecture boundaries passed.");
  });

  it("enforces Rule 2: extensions/shared/ forbids imports from higher-level extension directories", () => {
    const files: Record<string, string> = {};
    for (const dir of HIGHER_EXTENSION_DIRS) {
      files[`extensions/shared/from-${dir}.ts`] = `import { x } from "../${dir}/mod.js";\nexport { x };\n`;
    }
    files["extensions/shared/dynamic.ts"] = 'export const load = () => import("../coms/coms-p2p.js");\n';
    files["extensions/shared/reexport.ts"] = 'export { foo } from "../orchestrator/index.js";\n';
    // Even an allowlisted source file cannot import a non-allowlisted higher-level module.
    files["extensions/shared/logger.ts"] = 'import { bad } from "../coms/coms-p2p.js";\nexport { bad };\n';

    const root = createFixtureRoot(files);
    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);

    for (const dir of HIGHER_EXTENSION_DIRS) {
      assert.match(cli.stderr, new RegExp(`extensions/shared/from-${dir}\\.ts:1:.*shared-no-higher-extension`));
    }
    assert.match(cli.stderr, /extensions\/shared\/dynamic\.ts:1:.*shared-no-higher-extension/);
    assert.match(cli.stderr, /extensions\/shared\/reexport\.ts:1:.*shared-no-higher-extension/);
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

  it("enforces Rule 3: packages/pi-sidecar/src/ forbids imports from extensions/orchestrator/", () => {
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

  it("enforces Rule 4: extensions/ forbids importing scripts/podman-peer-image.mjs", () => {
    const root = createFixtureRoot({
      "extensions/coms/bad-static.ts":
        'import { buildPeerContainerName } from "../../scripts/podman-peer-image.mjs";\nexport { buildPeerContainerName };\n',
      "extensions/orchestrator/bad-export.ts":
        'export { DEFAULT_BASE_IMAGE } from "../../scripts/podman-peer-image.mjs";\n',
      "extensions/pidash/bad-dynamic.ts":
        'export const load = () => import("../../scripts/podman-peer-image.mjs?v=1");\n',
      // scripts/ itself is allowed to import scripts/podman-peer-image.mjs
      "scripts/coms-peer-supervisor.mjs":
        'import { DEFAULT_BASE_IMAGE } from "./podman-peer-image.mjs";\nexport { DEFAULT_BASE_IMAGE };\n',
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /extensions\/coms\/bad-static\.ts:1:.*extensions-no-podman-mjs/);
    assert.match(cli.stderr, /extensions\/orchestrator\/bad-export\.ts:1:.*extensions-no-podman-mjs/);
    assert.match(cli.stderr, /extensions\/pidash\/bad-dynamic\.ts:1:.*extensions-no-podman-mjs/);
    assert.doesNotMatch(cli.stderr, /scripts\/coms-peer-supervisor\.mjs/);
  });

  it("ignores import-like text inside comments and string literals (AST accuracy)", () => {
    const root = createFixtureRoot({
      "scripts/pidash-api.ts": [
        '// import { createAgentSession } from "@earendil-works/pi-coding-agent";',
        '/* import { Type } from "typebox"; */',
        'export const doc = `import { Type } from "typebox"`;',
      ].join("\n"),
      "extensions/shared/clean.ts": [
        '// import { foo } from "../orchestrator/index.js";',
        'export const hint = "import from ../coms/coms-p2p.js and ../../scripts/podman-peer-image.mjs";',
      ].join("\n"),
      "packages/pi-sidecar/src/clean.ts": [
        '// import { x } from "../../../extensions/orchestrator/utils.js";',
        'export const msg = "extensions/orchestrator/utils.js";',
      ].join("\n"),
    });

    const cli = runCli(["--root", root]);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it("handles CLI flags (--help, missing --root, unknown flag)", () => {
    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-architecture\.mjs/);

    const missing = runCli(["--root", "/nonexistent/pi-arch-gate-dir"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Root directory does not exist/);

    const unknown = runCli(["--bogus"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown argument/);
  });
});
