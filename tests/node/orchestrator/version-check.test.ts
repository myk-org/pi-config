/**
 * Tests for process-authoritative Pi version detection and enforcement
 * (`extensions/shared/pi-version.ts` + `extensions/orchestrator/session-validation.ts`
 * + standalone extension entrypoints).
 *
 * Hermetic by construction: never depends on any host `pi` binary on PATH.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";
import {
  MIN_PI_VERSION,
  compareSemver,
  checkMinPiVersion,
  getPiVersion,
  resetPiVersionCache,
  setPiVersionResolverForTests,
} from "../../../extensions/orchestrator/utils.ts";
import { registerSessionValidation } from "../../../extensions/orchestrator/session-validation.ts";
import orchestratorExtension from "../../../extensions/orchestrator/index.ts";
import comsExtension from "../../../extensions/coms/index.ts";
import comsP2pExtension from "../../../extensions/coms/coms-p2p.ts";
import discoveryExtension from "../../../extensions/openai-compatible-discovery/index.ts";
import pitasksExtension from "../../../extensions/pitasks/index.ts";
import pidashExtension from "../../../extensions/pidash/index.ts";
import pidiffExtension from "../../../extensions/pidiff/index.ts";
import providersExtension from "../../../extensions/providers/index.ts";
import reloadFlagExtension from "../../../extensions/reload-flag/index.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

let cleanupFns: Array<() => void> = [];


/** Put an unrelated fake `pi` binary reporting `version` at the front of PATH. */
function putStalePiOnPath(version: string): void {
  const binDir = makeTempDir("stale-pi-path-");
  const script = path.join(binDir, "pi");
  fs.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  cleanupFns.push(() => {
    process.env.PATH = prevPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  });
}

afterEach(() => {
  resetPiVersionCache();
  for (const fn of cleanupFns.reverse()) {
    try { fn(); } catch {}
  }
  cleanupFns = [];
});

describe("compareSemver", () => {

  it("orders major releases numerically", () => {
    assert.equal(compareSemver("2.0.0", "10.0.0"), -1);
  });

  it("orders prereleases strictly below matching stable releases", () => {
    assert.equal(compareSemver("1.6.0-beta.1", "1.6.0"), -1);
    assert.equal(compareSemver("1.6.0", "1.6.0-beta.1"), 1);
    assert.equal(compareSemver("1.6.1-alpha.1", "1.6.0"), 1);
    assert.equal(compareSemver("1.6.0-alpha.2", "1.6.0-alpha.10"), -1);
    assert.equal(compareSemver("1.6.0-alpha", "1.6.0-alpha.1"), -1);
  });
});

describe("getPiVersion (process-authoritative & cached)", () => {

  it("ignores an unrelated stale pi binary on PATH when running Pi 1.11.0 through a wrapper", async () => {
    const wrapperDir = makeTempDir("pi-wrapper-1110-");
    const wrapperPath = path.join(wrapperDir, "custom-pi-wrapper.js");
    const fakePiModule = path.join(wrapperDir, "fake-pi-1110.mjs");
    fs.writeFileSync(wrapperPath, "// wrapper without @earendil-works/pi-coding-agent package.json\n", "utf-8");
    fs.writeFileSync(fakePiModule, 'export const VERSION = "1.11.0";\n', "utf-8");
    cleanupFns.push(() => fs.rmSync(wrapperDir, { recursive: true, force: true }));

    putStalePiOnPath("1.5.0");

    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      alias: { "@earendil-works/pi-coding-agent": fakePiModule },
    });
    const loaded = (await jiti.import(
      path.resolve("extensions/shared/pi-version.ts"),
    )) as typeof import("../../../extensions/shared/pi-version.ts");

    assert.equal(loaded.getPiVersion({ packageDir: null, argv1: wrapperPath }), "1.11.0");
    assert.equal(loaded.checkMinPiVersion(MIN_PI_VERSION, { packageDir: null, argv1: wrapperPath }).ok, true);
  });

  it("rejects an older host Pi via jiti alias even when local node_modules has Pi 1.11.0", async () => {
    const wrapperDir = makeTempDir("pi-wrapper-161-");
    const wrapperPath = path.join(wrapperDir, "custom-pi-wrapper.js");
    const fakeOlderPiModule = path.join(wrapperDir, "fake-pi-161.mjs");
    fs.writeFileSync(wrapperPath, "// wrapper without @earendil-works/pi-coding-agent package.json\n", "utf-8");
    fs.writeFileSync(fakeOlderPiModule, 'export const VERSION = "1.6.1";\n', "utf-8");
    cleanupFns.push(() => fs.rmSync(wrapperDir, { recursive: true, force: true }));

    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      alias: { "@earendil-works/pi-coding-agent": fakeOlderPiModule },
    });
    const loaded = (await jiti.import(
      path.resolve("extensions/shared/pi-version.ts"),
    )) as typeof import("../../../extensions/shared/pi-version.ts");

    assert.equal(loaded.getPiVersion({ packageDir: null, argv1: wrapperPath }), "1.6.1");
    assert.throws(
      () => loaded.assertMinPiVersionOnLoad("wrapper-ext", { packageDir: null, argv1: wrapperPath }),
      /pi-config requires Pi >= 1\.11\.0, but Pi 1\.6\.1 is installed/,
    );
  });

  it("does not fall back to extension-local node_modules when argv[1] misses outside Pi's loader", () => {
    const wrapperDir = makeTempDir("pi-wrapper-nolocal-");
    const wrapperPath = path.join(wrapperDir, "custom-pi-wrapper.js");
    fs.writeFileSync(wrapperPath, "// wrapper without package.json\n", "utf-8");
    cleanupFns.push(() => fs.rmSync(wrapperDir, { recursive: true, force: true }));

    putStalePiOnPath("9.9.9");
    // In native ESM (outside Pi's jiti loader), neither PI_PACKAGE_DIR nor argv[1] matches,
    // so local node_modules/@earendil-works/pi-coding-agent (1.11.0) must NOT be treated as the host Pi.
    assert.equal(getPiVersion({ packageDir: null, argv1: wrapperPath }), null);
  });
});

describe("checkMinPiVersion", () => {

  it("rejects a prerelease of the floor version", () => {
    setPiVersionResolverForTests(() => "1.11.0-beta.1");
    const pre = checkMinPiVersion();
    assert.equal(pre.installed, "1.11.0-beta.1");
    assert.equal(pre.required, "1.11.0");
    assert.equal(pre.ok, false);
  });
});

describe("registerSessionValidation minimum Pi version enforcement", () => {
  function setupValidation(checkPiVersion: () => { ok: boolean; installed: string | null; required: string }) {
    let sessionStartHandler: ((event: unknown, ctx: any) => Promise<void>) | null = null;
    const mockPi = {
      registerCommand: () => {},
      on: (event: string, handler: (event: unknown, ctx: any) => Promise<void>) => {
        if (event === "session_start") sessionStartHandler = handler;
      },
    };
    registerSessionValidation(mockPi as any, { checkPiVersion });
    assert.ok(sessionStartHandler, "session_start handler must be registered");
    return sessionStartHandler as (event: unknown, ctx: any) => Promise<void>;
  }

  it("throws an actionable error in headless mode when Pi is below MIN_PI_VERSION", async () => {
    const handler = setupValidation(() => ({ ok: false, installed: "1.6.1", required: "1.7.0" }));
    await assert.rejects(
      () => handler({}, { hasUI: false, cwd: process.cwd(), ui: { notify: () => {} } }),
      /Pi >= 1\.7\.0.*Pi 1\.6\.1.*pi update/,
    );
  });

  it("throws an actionable error in headless mode when running Pi version is undetermined", async () => {
    const handler = setupValidation(() => ({ ok: false, installed: null, required: "1.7.0" }));
    await assert.rejects(
      () => handler({}, { hasUI: false, cwd: process.cwd(), ui: { notify: () => {} } }),
      /Pi >= 1\.7\.0.*could not be determined.*pi update/,
    );
  });
});

describe("load-time minimum Pi version guard across all standalone extensions", () => {
  const standaloneEntrypoints: Array<[string, (pi: any) => unknown]> = [
    ["orchestrator", (pi) => orchestratorExtension(pi)],
    ["coms", (pi) => comsExtension(pi)],
    ["coms-p2p", (pi) => comsP2pExtension(pi)],
    ["openai-compatible-discovery", (pi) => discoveryExtension(pi)],
    ["pitasks", (pi) => pitasksExtension(pi)],
    ["pidash", (pi) => pidashExtension(pi)],
    ["pidiff", (pi) => pidiffExtension(pi)],
    ["providers", (pi) => providersExtension(pi, { argv: ["node", "pi"] })],
    ["reload-flag", (pi) => reloadFlagExtension(pi)],
  ];

  for (const [name, loadExtension] of standaloneEntrypoints) {
    it(`${name}: throws a clear upgrade error before calling Pi 1.11.0 APIs when Pi is 1.10.0`, () => {
      setPiVersionResolverForTests(() => "1.10.0");
      // Empty mock API proves the guard runs BEFORE any missing Pi 1.11.0 API TypeError.
      assert.throws(
        () => loadExtension({}),
        /pi-config requires Pi >= 1\.11\.0, but Pi 1\.10\.0 is installed.*pi update/,
      );
    });
  }
});
