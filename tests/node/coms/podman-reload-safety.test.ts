/**
 * Regression & parity suite for issue #1568:
 * Eliminate `/reload` stale Node `.mjs` ESM cache crashes when importing Podman helpers.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

import * as tsHelpers from "../../../extensions/coms/podman-peer-helpers.js";
import * as mjsHelpers from "../../../scripts/podman-peer-image.mjs";
import * as loggerCoreMjs from "../../../extensions/shared/logger-core.mjs";
import * as piAgentDirParserMjs from "../../../extensions/shared/pi-agent-dir-parser.mjs";
import * as secretPatternsMjs from "../../../extensions/shared/secret-patterns.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const AUDITED_MJS_IMPORTS = new Set([
  "extensions/shared/logger-core.mjs",
  "extensions/shared/pi-agent-dir-parser.mjs",
  "extensions/shared/secret-patterns.mjs",
]);

function collectExtensionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "pidash-ui" || entry.name === "pidiff-ui" || entry.name === "dist") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectExtensionTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results;
}

function findStaticMjsImports(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const matches: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+["']([^"']+\.mjs)["']/g;
  for (const m of src.matchAll(re)) {
    const spec = m[1];
    if (spec) matches.push(spec);
  }
  return matches;
}

describe("Podman helper /reload safety (#1568)", () => {
  it("reloads an added TS helper export through jiti without throwing is not a function", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-jiti-reload-"));
    try {
      const helperPath = path.join(tmpDir, "podman-peer-helpers.ts");
      const consumerPath = path.join(tmpDir, "coms-peers.ts");

      fs.writeFileSync(
        helperPath,
        [
          "export const DEFAULT_PODMAN_MEMORY = '4g';",
          "export function isValidPeerContainerName(v: unknown): boolean { return typeof v === 'string' && v.startsWith('pi-peer-'); }",
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        consumerPath,
        [
          "import { DEFAULT_PODMAN_MEMORY, isValidPeerContainerName } from './podman-peer-helpers.js';",
          "export function runCheck() { return { mem: DEFAULT_PODMAN_MEMORY, valid: isValidPeerContainerName('pi-peer-demo-12345678') }; }",
        ].join("\n") + "\n",
      );

      const jitiBefore = createJiti(import.meta.url, { moduleCache: false });
      const before = (await jitiBefore.import(consumerPath)) as { runCheck: () => Record<string, unknown> };
      assert.deepEqual(before.runCheck(), { mem: "4g", valid: true });

      // Simulate deploy adding a new export (`validatePodmanMemory`) + updating existing behavior.
      fs.writeFileSync(
        helperPath,
        [
          "export const DEFAULT_PODMAN_MEMORY = '8g';",
          "export function isValidPeerContainerName(v: unknown): boolean { return typeof v === 'string' && /^pi-peer-[a-z0-9-]+$/.test(v); }",
          "export function validatePodmanMemory(raw: string) { return { ok: true, value: raw.toLowerCase() }; }",
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        consumerPath,
        [
          "import { DEFAULT_PODMAN_MEMORY, isValidPeerContainerName, validatePodmanMemory } from './podman-peer-helpers.js';",
          "export function runCheck() {",
          "  return { mem: DEFAULT_PODMAN_MEMORY, valid: isValidPeerContainerName('pi-peer-demo-12345678'), parsed: validatePodmanMemory('6G') };",
          "}",
        ].join("\n") + "\n",
      );

      const jitiAfter = createJiti(import.meta.url, { moduleCache: false });
      const after = (await jitiAfter.import(consumerPath)) as { runCheck: () => Record<string, unknown> };
      assert.deepEqual(after.runCheck(), {
        mem: "8g",
        valid: true,
        parsed: { ok: true, value: "6g" },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loads extensions/coms/podman-peer-helpers.ts freshly across repeated jiti reloads", async () => {
    const helperPath = path.join(REPO_ROOT, "extensions", "coms", "podman-peer-helpers.ts");
    const jiti1 = createJiti(import.meta.url, { moduleCache: false });
    const mod1 = (await jiti1.import(helperPath)) as typeof tsHelpers;
    const jiti2 = createJiti(import.meta.url, { moduleCache: false });
    const mod2 = (await jiti2.import(helperPath)) as typeof tsHelpers;

    assert.equal(typeof mod1.validatePodmanMemory, "function");
    assert.equal(typeof mod2.validatePodmanMemory, "function");
    assert.equal(typeof mod2.buildPeerContainerName, "function");
    assert.equal(typeof mod2.isValidPeerContainerName, "function");
    assert.equal(typeof mod2.readBuildStatus, "function");
    assert.equal(typeof mod2.resolveImageForSpawnAsync, "function");
    assert.equal(typeof mod2.startBackgroundPeerImageBuildAsync, "function");
    assert.notEqual(mod1.validatePodmanMemory, mod2.validatePodmanMemory);
    assert.deepEqual(mod2.validatePodmanMemory("4G"), { ok: true, value: "4g" });
  });

  it("forbids importing scripts/podman-peer-image.mjs from extensions TypeScript files", () => {
    const extFiles = collectExtensionTsFiles(path.join(REPO_ROOT, "extensions"));
    const offenders: string[] = [];
    for (const file of extFiles) {
      for (const spec of findStaticMjsImports(file)) {
        if (spec.includes("podman-peer-image.mjs")) {
          offenders.push(`${path.relative(REPO_ROOT, file)} -> ${spec}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("forbids importing scripts/podman-peer-image.mjs from scripts/pidash-api.ts", () => {
    const apiPath = path.join(REPO_ROOT, "scripts", "pidash-api.ts");
    const mjsSpecs = findStaticMjsImports(apiPath);
    assert.deepEqual(
      mjsSpecs.filter((s) => s.includes("podman-peer-image.mjs")),
      [],
    );
  });

  it("restricts static .mjs imports under extensions to the audited frozen-API allowlist", () => {
    const extFiles = collectExtensionTsFiles(path.join(REPO_ROOT, "extensions"));
    const unexpected: string[] = [];
    for (const file of extFiles) {
      for (const spec of findStaticMjsImports(file)) {
        const resolved = path.relative(REPO_ROOT, path.resolve(path.dirname(file), spec)).replace(/\\/g, "/");
        if (!AUDITED_MJS_IMPORTS.has(resolved)) {
          unexpected.push(`${path.relative(REPO_ROOT, file)} -> ${resolved}`);
        }
      }
    }
    assert.deepEqual(unexpected, []);
  });

  it("keeps audited logger-core.mjs export surface frozen", () => {
    assert.deepEqual(Object.keys(loggerCoreMjs).sort(), ["createLoggerCore", "formatErr", "oneLine"]);
  });

  it("keeps audited pi-agent-dir-parser.mjs export surface frozen", () => {
    assert.deepEqual(Object.keys(piAgentDirParserMjs).sort(), [
      "PI_VALUE_TAKING_FLAGS",
      "expandTilde",
      "extractAgentDirFromArgv",
      "normalizeAgentDir",
    ]);
  });

  it("keeps audited secret-patterns.mjs export surface frozen", () => {
    assert.deepEqual(Object.keys(secretPatternsMjs).sort(), [
      "BUILTIN_CREDENTIAL_RULES",
      "IGNORED_ENV_NAMES",
      "MIN_SECRET_LENGTH",
      "SECRET_ENV_NAME_RE",
      "URL_CREDENTIAL_EXTRACT_RE",
      "isIgnoredEnvName",
    ]);
  });

  it("keeps extensions/coms/podman-peer-helpers.ts free of pi-coding-agent runtime imports", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "extensions", "coms", "podman-peer-helpers.ts"), "utf8");
    assert.doesNotMatch(src, /from\s+["']@earendil-works\//);
    assert.doesNotMatch(src, /from\s+["']typebox["']/);
  });
});

describe("Podman TS/MJS parity (#1568)", () => {
  it("matches Podman resource constants with scripts/podman-peer-image.mjs", () => {
    assert.equal(tsHelpers.DEFAULT_BASE_IMAGE, mjsHelpers.DEFAULT_BASE_IMAGE);
    assert.equal(tsHelpers.IMAGE_REPO, mjsHelpers.IMAGE_REPO);
    assert.equal(tsHelpers.MIN_PI_VERSION, mjsHelpers.MIN_PI_VERSION);
    assert.equal(tsHelpers.DEFAULT_PODMAN_CPUS, mjsHelpers.DEFAULT_PODMAN_CPUS);
    assert.equal(tsHelpers.MIN_PODMAN_CPUS, mjsHelpers.MIN_PODMAN_CPUS);
    assert.equal(tsHelpers.MAX_PODMAN_CPUS, mjsHelpers.MAX_PODMAN_CPUS);
    assert.equal(tsHelpers.DEFAULT_PODMAN_MEMORY, mjsHelpers.DEFAULT_PODMAN_MEMORY);
    assert.equal(tsHelpers.DEFAULT_PIDS_LIMIT, mjsHelpers.DEFAULT_PIDS_LIMIT);
    assert.equal(tsHelpers.MIN_PODMAN_PIDS_LIMIT, mjsHelpers.MIN_PODMAN_PIDS_LIMIT);
    assert.equal(tsHelpers.MAX_PODMAN_PIDS_LIMIT, mjsHelpers.MAX_PODMAN_PIDS_LIMIT);
  });

  it("matches VALID_PEER_CONTAINER_RE with scripts/podman-peer-image.mjs", () => {
    assert.equal(tsHelpers.VALID_PEER_CONTAINER_RE.source, mjsHelpers.VALID_PEER_CONTAINER_RE.source);
    assert.equal(tsHelpers.VALID_PEER_CONTAINER_RE.flags, mjsHelpers.VALID_PEER_CONTAINER_RE.flags);
  });

  it("matches validatePodmanMemory behavior with scripts/podman-peer-image.mjs", () => {
    const samples: unknown[] = ["4g", "512M", "128m", "512g", "127m", "513g", "0g", "4gb", "4GiB", "", "bad", 4096, null];
    for (const sample of samples) {
      assert.deepEqual(tsHelpers.validatePodmanMemory(sample), mjsHelpers.validatePodmanMemory(sample));
    }
  });

  it("matches validateBaseImage behavior with scripts/podman-peer-image.mjs", () => {
    const samples: unknown[] = [
      "registry.fedoraproject.org/fedora:45",
      "registry.fedoraproject.org/fedora:latest",
      "registry.fedoraproject.org/fedora",
      `registry.fedoraproject.org/fedora@sha256:${"a".repeat(64)}`,
      "registry.fedoraproject.org/fedora@sha256:short",
      "bad image:1",
      "",
      null,
    ];
    for (const sample of samples) {
      assert.deepEqual(tsHelpers.validateBaseImage(sample), mjsHelpers.validateBaseImage(sample));
    }
  });

  it("matches buildPeerContainerName output with scripts/podman-peer-image.mjs", () => {
    const pairs: Array<[string, string]> = [
      ["home__myakove__git__pi-config", "peer-1568"],
      ["MyProject", "Coder_1"],
      ["a/b/c", "very-long-peer-name-exceeding-twenty-characters"],
      ["", ""],
    ];
    for (const [project, cname] of pairs) {
      assert.equal(
        tsHelpers.buildPeerContainerName(project, cname),
        mjsHelpers.buildPeerContainerName(project, cname),
      );
    }
  });

  it("matches isValidPeerContainerName behavior with scripts/podman-peer-image.mjs", () => {
    const samples: unknown[] = [
      "pi-peer-proj-coder-12345678",
      "pi-peer-BAD-CASE",
      "other-container",
      "pi-peer-",
      "",
      null,
    ];
    for (const sample of samples) {
      assert.equal(tsHelpers.isValidPeerContainerName(sample), mjsHelpers.isValidPeerContainerName(sample));
    }
  });

  it("matches computePeerImageHash output with scripts/podman-peer-image.mjs", () => {
    const input = {
      containerfileContent: "FROM fedora:45\n",
      installPyContent: "print('ok')\n",
      installSourcesContent: "SOURCES = []\n",
      baseImage: "registry.fedoraproject.org/fedora:45",
      piVersion: "1.7.0",
    };
    assert.equal(tsHelpers.computePeerImageHash(input), mjsHelpers.computePeerImageHash(input));
    assert.equal(
      tsHelpers.buildPeerImageTag(tsHelpers.computePeerImageHash(input)),
      mjsHelpers.buildPeerImageTag(mjsHelpers.computePeerImageHash(input)),
    );
  });

  it("matches readBuildStatus snapshots with scripts/podman-peer-image.mjs", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-status-"));
    try {
      assert.deepEqual(tsHelpers.readBuildStatus({ homeDir: tmpHome }), mjsHelpers.readBuildStatus({ homeDir: tmpHome }));

      const paths = tsHelpers.resolveDefaultBuildPaths(tmpHome);
      fs.mkdirSync(path.dirname(paths.statusPath), { recursive: true });
      fs.writeFileSync(
        paths.statusPath,
        JSON.stringify({ state: "ready", targetTag: "localhost/pi-peer:abcdef123456", finishedAt: "2026-01-01T00:00:00Z", logPath: paths.logPath }),
      );
      assert.deepEqual(tsHelpers.readBuildStatus({ homeDir: tmpHome }), mjsHelpers.readBuildStatus({ homeDir: tmpHome }));

      fs.writeFileSync(
        paths.lockPath,
        JSON.stringify({ pid: process.pid, targetTag: "localhost/pi-peer:999999999999", startedAt: "2026-01-01T00:01:00Z", logPath: paths.logPath }),
      );
      assert.deepEqual(tsHelpers.readBuildStatus({ homeDir: tmpHome }), mjsHelpers.readBuildStatus({ homeDir: tmpHome }));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("matches resolveImageForSpawnAsync results with scripts/podman-peer-image.mjs", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-resolve-"));
    try {
      const execFileStub = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "image" && args[1] === "exists") return { stdout: "" };
        throw new Error(`unexpected podman args: ${args.join(" ")}`);
      };
      const opts = {
        homeDir: tmpHome,
        piVersion: "1.8.0",
        containerfileContent: "FROM fedora:45\n",
        installPyContent: "# install\n",
        installSourcesContent: "# sources\n",
        execFile: execFileStub,
      };
      const tsRes = await tsHelpers.resolveImageForSpawnAsync(opts);
      const mjsRes = await mjsHelpers.resolveImageForSpawnAsync(opts);
      assert.deepEqual(tsRes, mjsRes);
      assert.equal(tsRes.action, "run");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("spawns scripts/podman-peer-image.mjs build worker from startBackgroundPeerImageBuildAsync", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-bg-"));
    try {
      const spawned: Array<{ cmd: string; args: string[] }> = [];
      const execFileStub = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "image" && args[1] === "exists") throw new Error("not found");
        throw new Error(`unexpected podman args: ${args.join(" ")}`);
      };
      const res = await tsHelpers.startBackgroundPeerImageBuildAsync({
        homeDir: tmpHome,
        piVersion: "1.8.0",
        containerfileContent: "FROM fedora:45\n",
        installPyContent: "# install\n",
        installSourcesContent: "# sources\n",
        execFile: execFileStub,
        spawn: ((cmd: string, args: string[]) => {
          spawned.push({ cmd, args });
          return { pid: 42424, unref() {} } as any;
        }) as any,
      });

      assert.equal(res.status, "building");
      assert.equal(res.pid, 42424);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.args[0], path.join(REPO_ROOT, "scripts", "podman-peer-image.mjs"));
      assert.equal(spawned[0]!.args[1], "build");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("filters duplicate or untagged entries in listCachedPeerImageTagsAsync", async () => {
    const stdout = [
      "localhost/pi-peer:aaa111222333",
      "localhost/pi-peer:<none>",
      "localhost/pi-peer:aaa111222333",
      "registry.fedoraproject.org/fedora:45",
      "localhost/pi-peer:bbb444555666",
      "",
    ].join("\n");
    const execFileStub = async () => ({ stdout });
    const tsTags = await tsHelpers.listCachedPeerImageTagsAsync({ execFile: execFileStub });
    const mjsTags = await mjsHelpers.listCachedPeerImageTagsAsync({ execFile: execFileStub });
    assert.deepEqual(tsTags, ["localhost/pi-peer:aaa111222333", "localhost/pi-peer:bbb444555666"]);
    assert.deepEqual(tsTags, mjsTags);
  });

  it("selects cached fallback tag in resolveImageForSpawnAsync when target image is missing", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-fallback-"));
    try {
      const customLogPath = path.join(tmpHome, "custom-build.log");
      const execFileStub = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "image" && args[1] === "exists") throw new Error("missing target image");
        if (args[0] === "images") {
          return { stdout: "localhost/pi-peer:cached001122\nlocalhost/pi-peer:<none>\n" };
        }
        throw new Error(`unexpected podman args: ${args.join(" ")}`);
      };
      const res = await tsHelpers.resolveImageForSpawnAsync({
        homeDir: tmpHome,
        logPath: customLogPath,
        piVersion: "1.8.0",
        containerfileContent: "FROM fedora:45\n",
        installPyContent: "# install\n",
        installSourcesContent: "# sources\n",
        execFile: execFileStub,
        spawn: (() => ({ pid: 51515, unref() {} })) as any,
      });

      assert.equal(res.action, "run");
      assert.equal(res.usingFallback, true);
      assert.equal(res.imageTag, "localhost/pi-peer:cached001122");
      assert.match(fs.readFileSync(customLogPath, "utf8"), /podman_spawn_using_cached_fallback/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("re-reads host Pi version after clearCachedHostPiVersion resets the cache", async () => {
    const tmpPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-piver-"));
    const prevPkgDir = process.env.PI_PACKAGE_DIR;
    try {
      const pkgJsonPath = path.join(tmpPkgDir, "package.json");
      fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0" }));
      process.env.PI_PACKAGE_DIR = tmpPkgDir;
      tsHelpers.clearCachedHostPiVersion();

      const first = await tsHelpers.detectHostPiVersionAsync();
      assert.equal(first, "1.8.0");

      fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.2" }));
      const cached = await tsHelpers.detectHostPiVersionAsync();
      assert.equal(cached, "1.8.0");

      tsHelpers.clearCachedHostPiVersion();
      const refreshed = await tsHelpers.detectHostPiVersionAsync();
      assert.equal(refreshed, "1.8.2");
    } finally {
      tsHelpers.clearCachedHostPiVersion();
      if (prevPkgDir === undefined) delete process.env.PI_PACKAGE_DIR;
      else process.env.PI_PACKAGE_DIR = prevPkgDir;
      fs.rmSync(tmpPkgDir, { recursive: true, force: true });
    }
  });

  it("logs podman_unavailable at error severity when podman is missing", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-nopodman-"));
    try {
      const events: Array<{ level: string; args: unknown[] }> = [];
      const logger = {
        debug: (...args: unknown[]) => events.push({ level: "debug", args }),
        info: (...args: unknown[]) => events.push({ level: "info", args }),
        warn: (...args: unknown[]) => events.push({ level: "warn", args }),
        error: (...args: unknown[]) => events.push({ level: "error", args }),
      };
      const res = await tsHelpers.startBackgroundPeerImageBuildAsync({
        homeDir: tmpHome,
        execFile: async () => {
          throw new Error("ENOENT podman");
        },
        logger,
      });

      assert.equal(res.status, "error");
      assert.ok(events.some((e) => e.level === "error" && e.args[0] === "podman_unavailable"));
      assert.ok(!events.some((e) => e.level === "warn" && e.args[0] === "podman_unavailable"));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("writes podman_background_build_started to the advertised build log file", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-buildlog-"));
    try {
      const customLogPath = path.join(tmpHome, "logs", "advertised-build.log");
      const execFileStub = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "image" && args[1] === "exists") throw new Error("missing");
        throw new Error(`unexpected args: ${args.join(" ")}`);
      };
      const res = await tsHelpers.startBackgroundPeerImageBuildAsync({
        homeDir: tmpHome,
        logPath: customLogPath,
        piVersion: "1.8.0",
        containerfileContent: "FROM fedora:45\n",
        installPyContent: "# install\n",
        installSourcesContent: "# sources\n",
        execFile: execFileStub,
        spawn: (() => ({ pid: 61616, unref() {} })) as any,
      });

      assert.equal(res.status, "building");
      assert.equal(res.logPath, customLogPath);
      const content = fs.readFileSync(customLogPath, "utf8");
      assert.match(content, /\[info\] \[podman-peer\] podman_background_build_started/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("writes podman_background_build_spawn_failed to the advertised build log file on spawn error", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-spawnerr-"));
    try {
      const customLogPath = path.join(tmpHome, "logs", "spawn-failure.log");
      const execFileStub = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "image" && args[1] === "exists") throw new Error("missing");
        throw new Error(`unexpected args: ${args.join(" ")}`);
      };
      const res = await tsHelpers.startBackgroundPeerImageBuildAsync({
        homeDir: tmpHome,
        logPath: customLogPath,
        piVersion: "1.8.0",
        containerfileContent: "FROM fedora:45\n",
        installPyContent: "# install\n",
        installSourcesContent: "# sources\n",
        execFile: execFileStub,
        spawn: (() => {
          throw new Error("spawn EAGAIN");
        }) as any,
      });

      assert.equal(res.status, "error");
      assert.equal(res.logPath, customLogPath);
      const content = fs.readFileSync(customLogPath, "utf8");
      assert.match(content, /\[error\] \[podman-peer\] podman_background_build_spawn_failed/);
      assert.match(content, /spawn EAGAIN/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("matches semver parsing helpers with scripts/podman-peer-image.mjs", () => {
    for (const raw of ["1.7.0", "pi 1.8.12", "invalid", null]) {
      assert.deepEqual(tsHelpers.parseSemver(raw), mjsHelpers.parseSemver(raw));
    }
    assert.equal(tsHelpers.compareSemver("1.7.0", "1.7.0"), mjsHelpers.compareSemver("1.7.0", "1.7.0"));
    assert.equal(tsHelpers.compareSemver("1.8.0", "1.7.0"), mjsHelpers.compareSemver("1.8.0", "1.7.0"));
    assert.equal(tsHelpers.compareSemver("1.6.9", "1.7.0"), mjsHelpers.compareSemver("1.6.9", "1.7.0"));
    assert.equal(tsHelpers.sanitizeContainerToken("My__Peer/Name!"), mjsHelpers.sanitizeContainerToken("My__Peer/Name!"));
    assert.equal(tsHelpers.resolvePackageRoot(), REPO_ROOT);
  });

  it("matches target image resolution with scripts/podman-peer-image.mjs", async () => {
    const opts = {
      piVersion: "1.8.0",
      containerfileContent: "FROM fedora:45\n",
      installPyContent: "# install\n",
      installSourcesContent: "# sources\n",
    };
    const tsTarget = await tsHelpers.resolveTargetPeerImageAsync(opts);
    const mjsTarget = await mjsHelpers.resolveTargetPeerImageAsync(opts);
    assert.deepEqual(tsTarget, mjsTarget);
  });

  it("evaluates build lock helpers consistently with scripts/podman-peer-image.mjs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-lock-"));
    try {
      const lockPath = path.join(tmpDir, "build.lock");
      assert.equal(tsHelpers.isPidAlive(process.pid), true);
      assert.equal(tsHelpers.isPidAlive(-1), false);
      assert.equal(tsHelpers.readBuildLock(lockPath), null);

      const payload = { pid: process.pid, targetTag: "localhost/pi-peer:112233445566" };
      fs.writeFileSync(lockPath, JSON.stringify(payload));
      assert.deepEqual(tsHelpers.readBuildLock(lockPath), mjsHelpers.readBuildLock(lockPath));
      assert.deepEqual(tsHelpers.isBuildLockActive(lockPath), mjsHelpers.isBuildLockActive(lockPath));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("checks podman availability helpers consistently with scripts/podman-peer-image.mjs", async () => {
    const okExec = async () => ({ stdout: "ok" });
    const failExec = async () => {
      throw new Error("failed");
    };
    assert.equal(await tsHelpers.isPodmanAvailableAsync(okExec), true);
    assert.equal(await tsHelpers.isPodmanAvailableAsync(failExec), false);
    assert.equal(await tsHelpers.podmanImageExistsAsync("localhost/pi-peer:abc", okExec), true);
    assert.equal(await tsHelpers.podmanImageExistsAsync("localhost/pi-peer:abc", failExec), false);
  });
});

describe("Plain-Node supervisor compatibility (#1568)", () => {
  it("imports scripts/podman-peer-image.mjs cleanly under plain Node", () => {
    const scriptUrl = `file://${path.join(REPO_ROOT, "scripts", "podman-peer-image.mjs")}`;
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as m from ${JSON.stringify(scriptUrl)}; console.log(JSON.stringify({ ok: typeof m.validatePodmanMemory === 'function', mem: m.validatePodmanMemory('4G') }));`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    ).trim();
    assert.deepEqual(JSON.parse(out), { ok: true, mem: { ok: true, value: "4g" } });
  });

  it("executes scripts/coms-peer-supervisor.mjs usage check cleanly under plain Node", () => {
    const supervisorPath = path.join(REPO_ROOT, "scripts", "coms-peer-supervisor.mjs");
    let exitCode: number | null = null;
    let stderr = "";
    try {
      execFileSync(process.execPath, [supervisorPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    } catch (err: any) {
      exitCode = err?.status ?? null;
      stderr = String(err?.stderr ?? "");
    }
    assert.equal(exitCode, 2);
    assert.match(stderr, /usage: coms-peer-supervisor\.mjs/);
  });
});
