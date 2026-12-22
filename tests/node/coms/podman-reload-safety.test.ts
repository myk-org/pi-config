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
    if (["node_modules", "pidash-ui", "pidiff-ui", "dist"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectExtensionTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) results.push(full);
  }
  return results;
}

function findStaticMjsImports(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const matches: string[] = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+["']([^"']+\.mjs)["']/g)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

describe("Podman helper /reload safety & import boundaries (#1568)", () => {
  it("reloads TS helper exports freshly across jiti instances without stale ESM cache errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-jiti-reload-"));
    try {
      const helperPath = path.join(tmpDir, "podman-peer-helpers.ts");
      const consumerPath = path.join(tmpDir, "coms-peers.ts");
      fs.writeFileSync(helperPath, "export const DEFAULT_PODMAN_MEMORY = '4g';\n");
      fs.writeFileSync(consumerPath, "import { DEFAULT_PODMAN_MEMORY } from './podman-peer-helpers.js';\nexport const run = () => DEFAULT_PODMAN_MEMORY;\n");
      const before = (await createJiti(import.meta.url, { moduleCache: false }).import(consumerPath)) as { run: () => string };
      assert.equal(before.run(), "4g");

      fs.writeFileSync(helperPath, "export const DEFAULT_PODMAN_MEMORY = '8g';\nexport const added = () => 'ok';\n");
      fs.writeFileSync(consumerPath, "import { DEFAULT_PODMAN_MEMORY, added } from './podman-peer-helpers.js';\nexport const run = () => `${DEFAULT_PODMAN_MEMORY}:${added()}`;\n");
      const after = (await createJiti(import.meta.url, { moduleCache: false }).import(consumerPath)) as { run: () => string };
      assert.equal(after.run(), "8g:ok");

      const realHelper = path.join(REPO_ROOT, "extensions", "coms", "podman-peer-helpers.ts");
      const mod1 = (await createJiti(import.meta.url, { moduleCache: false }).import(realHelper)) as typeof tsHelpers;
      const mod2 = (await createJiti(import.meta.url, { moduleCache: false }).import(realHelper)) as typeof tsHelpers;
      assert.notEqual(mod1.validatePodmanMemory, mod2.validatePodmanMemory);
      assert.deepEqual(mod2.validatePodmanMemory("4G"), { ok: true, value: "4g" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces static .mjs import allowlist, frozen API surfaces, and zero pi-coding-agent imports in helpers", () => {
    const unexpected: string[] = [];
    for (const file of collectExtensionTsFiles(path.join(REPO_ROOT, "extensions"))) {
      for (const spec of findStaticMjsImports(file)) {
        const resolved = path.relative(REPO_ROOT, path.resolve(path.dirname(file), spec)).replace(/\\/g, "/");
        if (!AUDITED_MJS_IMPORTS.has(resolved)) unexpected.push(`${path.relative(REPO_ROOT, file)} -> ${resolved}`);
      }
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(findStaticMjsImports(path.join(REPO_ROOT, "scripts", "pidash-api.ts")).filter((s) => s.includes("podman-peer-image.mjs")), []);

    assert.deepEqual(Object.keys(loggerCoreMjs).sort(), ["createLoggerCore", "formatErr", "oneLine"]);
    assert.deepEqual(Object.keys(piAgentDirParserMjs).sort(), ["PI_VALUE_TAKING_FLAGS", "expandTilde", "extractAgentDirFromArgv", "normalizeAgentDir"]);
    assert.deepEqual(Object.keys(secretPatternsMjs).sort(), ["BUILTIN_CREDENTIAL_RULES", "IGNORED_ENV_NAMES", "MIN_SECRET_LENGTH", "SECRET_ENV_NAME_RE", "URL_CREDENTIAL_EXTRACT_RE", "isIgnoredEnvName"]);

    const helperSrc = fs.readFileSync(path.join(REPO_ROOT, "extensions", "coms", "podman-peer-helpers.ts"), "utf8");
    assert.doesNotMatch(helperSrc, /from\s+["'](?:@earendil-works\/|typebox["'])/);
  });
});

describe("Podman TS/MJS parity & plain-Node compatibility (#1568)", () => {
  it("matches constants, validators, naming, hashing, semver, lock, and status helpers with scripts/podman-peer-image.mjs", () => {
    for (const k of ["DEFAULT_BASE_IMAGE", "IMAGE_REPO", "MIN_PI_VERSION", "DEFAULT_PODMAN_CPUS", "MIN_PODMAN_CPUS", "MAX_PODMAN_CPUS", "DEFAULT_PODMAN_MEMORY", "DEFAULT_PIDS_LIMIT", "MIN_PODMAN_PIDS_LIMIT", "MAX_PODMAN_PIDS_LIMIT", "CONTAINER_GLOBAL_GITIGNORE_PATH", "CONTAINER_HOST_QODO_DIR"] as const) {
      assert.equal(tsHelpers[k], mjsHelpers[k], `constant mismatch: ${k}`);
    }
    assert.deepEqual([...tsHelpers.BUNDLED_CONTAINER_PACKAGES].sort(), [...mjsHelpers.BUNDLED_CONTAINER_PACKAGES].sort());
    assert.deepEqual(tsHelpers.DEFAULT_PASSTHROUGH_ENV_KEYS, mjsHelpers.DEFAULT_PASSTHROUGH_ENV_KEYS);
    assert.deepEqual(tsHelpers.PROVIDER_ENV_PASSTHROUGH_MAP, mjsHelpers.PROVIDER_ENV_PASSTHROUGH_MAP);
    // Single-source-of-truth behavioral parity (#1958): both local (podman-peer-image.mjs) and remote
    // (podman-peer-helpers.ts / coms-peers.ts) load extensions/shared/podman-peer-spec.cjs.
    const sampleRunOpts = {
      containerName: "pi-peer-demo-worker-12345678",
      imageTag: "localhost/pi-peer:abcdef123456",
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      piConfigDir: "/opt/src-pi-config",
      entrypointPath: "/opt/src-pi-config/scripts/podman-peer-entrypoint.sh",
      gitconfigSeedPath: "/tmp/gitconfig.seed",
      workspacePath: "/tmp/ws",
      containerWorkspacePath: "/workspace",
      agentDir: "/tmp/agent",
      envFile: "/tmp/peer.env",
      deferUsernsAndSelinux: true,
    };
    assert.deepEqual(tsHelpers.buildPodmanRunArgs(sampleRunOpts), mjsHelpers.buildPodmanRunArgs(sampleRunOpts));
    assert.deepEqual(
      tsHelpers.buildContainerSettingsJson({ defaultProvider: "google", defaultModel: "gemini-4-neon" }),
      mjsHelpers.buildContainerSettingsJson({ defaultProvider: "google", defaultModel: "gemini-4-neon" }),
    );
    assert.deepEqual(
      tsHelpers.collectPodmanPassthroughEnvEntries({ env: { GEMINI_API_KEY: "test" } }), // pragma: allowlist secret
      mjsHelpers.collectPodmanPassthroughEnvEntries({ env: { GEMINI_API_KEY: "test" } }), // pragma: allowlist secret
    );
    for (const tok of ["google", "gemini-4-neon", "-bad", "has space", "", null]) {
      assert.equal(tsHelpers.isValidPeerModelToken(tok), mjsHelpers.isValidPeerModelToken(tok));
    }
    assert.deepEqual(
      tsHelpers.resolveProviderPassthroughEnvKeys("google"),
      mjsHelpers.resolveProviderPassthroughEnvKeys("google"),
    );
    assert.deepEqual(
      tsHelpers.resolveProviderPassthroughEnvKeys("amazon-bedrock"),
      mjsHelpers.resolveProviderPassthroughEnvKeys("amazon-bedrock"),
    );
    assert.equal(
      tsHelpers.formatGitconfigSeed({ name: "Ada", email: "ada@example.com" }, { hostGlobalGitignorePath: "/opt/gitignore.global" }),
      mjsHelpers.formatGitconfigSeed({ name: "Ada", email: "ada@example.com" }, { hostGlobalGitignorePath: "/opt/gitignore.global" }),
    );
    assert.equal(
      tsHelpers.formatGitconfigSeed({ name: "", email: "" }),
      mjsHelpers.formatGitconfigSeed({ name: "", email: "" }),
    );
    assert.equal(tsHelpers.VALID_PEER_CONTAINER_RE.source, mjsHelpers.VALID_PEER_CONTAINER_RE.source);
    assert.equal(tsHelpers.resolvePackageRoot(), REPO_ROOT);

    for (const s of ["4g", "512M", "127m", "513g", "4GiB", "", null]) {
      assert.deepEqual(tsHelpers.validatePodmanMemory(s), mjsHelpers.validatePodmanMemory(s));
    }
    for (const img of ["registry.fedoraproject.org/fedora:45", "registry.fedoraproject.org/fedora:latest", `registry.fedoraproject.org/fedora@sha256:${"a".repeat(64)}`, "", null]) {
      assert.deepEqual(tsHelpers.validateBaseImage(img), mjsHelpers.validateBaseImage(img));
    }
    for (const [p, c] of [["home__myakove__git__pi-config", "peer-1568"], ["MyProject", "Coder_1"], ["", ""]] as const) {
      assert.equal(tsHelpers.buildPeerContainerName(p, c), mjsHelpers.buildPeerContainerName(p, c));
    }
    for (const n of ["pi-peer-proj-coder-12345678", "pi-peer-BAD-CASE", "other", null]) {
      assert.equal(tsHelpers.isValidPeerContainerName(n), mjsHelpers.isValidPeerContainerName(n));
    }
    for (const raw of ["1.7.0", "pi 1.8.12", "invalid", null]) {
      assert.deepEqual(tsHelpers.parseSemver(raw), mjsHelpers.parseSemver(raw));
    }
    assert.equal(tsHelpers.compareSemver("1.8.0", "1.7.0"), mjsHelpers.compareSemver("1.8.0", "1.7.0"));
    assert.equal(tsHelpers.sanitizeContainerToken("My__Peer/Name!"), mjsHelpers.sanitizeContainerToken("My__Peer/Name!"));

    const hashIn = { containerfileContent: "FROM fedora:45\n", installPyContent: "ok\n", installSourcesContent: "[]\n", baseImage: "registry.fedoraproject.org/fedora:45", piVersion: "1.7.0" };
    assert.equal(tsHelpers.buildPeerImageTag(tsHelpers.computePeerImageHash(hashIn)), mjsHelpers.buildPeerImageTag(mjsHelpers.computePeerImageHash(hashIn)));

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-status-"));
    try {
      const paths = tsHelpers.resolveDefaultBuildPaths(tmpHome);
      fs.mkdirSync(path.dirname(paths.statusPath), { recursive: true });
      fs.writeFileSync(paths.statusPath, JSON.stringify({ state: "ready", targetTag: "localhost/pi-peer:abcdef123456", logPath: paths.logPath }));
      assert.deepEqual(tsHelpers.readBuildStatus({ homeDir: tmpHome }), mjsHelpers.readBuildStatus({ homeDir: tmpHome }));
      fs.writeFileSync(paths.lockPath, JSON.stringify({ pid: process.pid, targetTag: "localhost/pi-peer:999999999999", logPath: paths.logPath }));
      assert.deepEqual(tsHelpers.readBuildLock(paths.lockPath), mjsHelpers.readBuildLock(paths.lockPath));
      assert.deepEqual(tsHelpers.isBuildLockActive(paths.lockPath), mjsHelpers.isBuildLockActive(paths.lockPath));
      assert.deepEqual(tsHelpers.readBuildStatus({ homeDir: tmpHome }), mjsHelpers.readBuildStatus({ homeDir: tmpHome }));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("matches async image resolution, tag filtering, fallback, build logging, and host Pi version cache refresh", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1568-async-"));
    const prevPkgDir = process.env.PI_PACKAGE_DIR;
    try {
      const baseOpts = { homeDir: tmpHome, piVersion: "1.11.0", containerfileContent: "FROM fedora:45\n", installPyContent: "#\n", installSourcesContent: "#\n" };
      assert.deepEqual(await tsHelpers.resolveTargetPeerImageAsync(baseOpts), await mjsHelpers.resolveTargetPeerImageAsync(baseOpts));

      const okExec = async (_cmd: string, args: string[]) => ({ stdout: args[0] === "--version" ? "podman version 5.0.0\n" : "" });
      assert.deepEqual(await tsHelpers.resolveImageForSpawnAsync({ ...baseOpts, execFile: okExec }), await mjsHelpers.resolveImageForSpawnAsync({ ...baseOpts, execFile: okExec }));

      const tagExec = async () => ({ stdout: "localhost/pi-peer:aaa111222333\nlocalhost/pi-peer:<none>\nlocalhost/pi-peer:aaa111222333\nlocalhost/pi-peer:bbb444555666\n" });
      assert.deepEqual(await tsHelpers.listCachedPeerImageTagsAsync({ execFile: tagExec }), ["localhost/pi-peer:aaa111222333", "localhost/pi-peer:bbb444555666"]);

      // Fallback tag + advertised build log
      const customLogPath = path.join(tmpHome, "logs", "build.log");
      const missExec = async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 5.0.0\n" };
        if (args[0] === "images") return { stdout: "localhost/pi-peer:cached001122\n" };
        throw new Error("missing");
      };
      const spawned: string[][] = [];
      const fb = await tsHelpers.resolveImageForSpawnAsync({
        ...baseOpts, logPath: customLogPath, execFile: missExec,
        spawn: ((_c: string, a: string[]) => { spawned.push(a); return { pid: 51515, unref() {} }; }) as any,
      });
      assert.equal(fb.action, "run");
      assert.equal(fb.usingFallback, true);
      assert.equal(fb.imageTag, "localhost/pi-peer:cached001122");
      assert.equal(spawned[0]![0], path.join(REPO_ROOT, "scripts", "podman-peer-image.mjs"));
      assert.match(fs.readFileSync(customLogPath, "utf8"), /podman_background_build_started/);

      // Spawn error + podman unavailable error severity
      const errLog = path.join(tmpHome, "logs", "err.log");
      const spawnErr = await tsHelpers.startBackgroundPeerImageBuildAsync({ ...baseOpts, logPath: errLog, execFile: missExec, spawn: (() => { throw new Error("spawn EAGAIN"); }) as any });
      assert.equal(spawnErr.status, "error");
      assert.match(fs.readFileSync(errLog, "utf8"), /podman_background_build_spawn_failed/);

      const levels: Array<[string, unknown]> = [];
      const noPodman = await tsHelpers.startBackgroundPeerImageBuildAsync({
        homeDir: tmpHome, execFile: async () => { throw new Error("ENOENT"); },
        logger: { debug() {}, info() {}, warn: (e: unknown) => levels.push(["warn", e]), error: (e: unknown) => levels.push(["error", e]) },
      });
      assert.equal(noPodman.status, "error");
      assert.ok(levels.some(([lvl, ev]) => lvl === "error" && ev === "podman_unavailable"));

      // clearCachedHostPiVersion refreshes version
      const pkgDir = path.join(tmpHome, "pkg");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.11.0" }));
      process.env.PI_PACKAGE_DIR = pkgDir;
      tsHelpers.clearCachedHostPiVersion();
      assert.equal(await tsHelpers.detectHostPiVersionAsync(), "1.11.0");
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.11.2" }));
      assert.equal(await tsHelpers.detectHostPiVersionAsync(), "1.11.0");
      tsHelpers.clearCachedHostPiVersion();
      assert.equal(await tsHelpers.detectHostPiVersionAsync(), "1.11.2");
    } finally {
      tsHelpers.clearCachedHostPiVersion();
      if (prevPkgDir === undefined) delete process.env.PI_PACKAGE_DIR;
      else process.env.PI_PACKAGE_DIR = prevPkgDir;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("loads podman-peer-image.mjs and coms-peer-supervisor.mjs under plain Node inside node_modules (#1958)", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1958-nm-install-"));
    try {
      const pkgDir = path.join(tmpRoot, "node_modules", "pi-orchestrator-config");
      fs.mkdirSync(path.join(pkgDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(pkgDir, "extensions", "shared"), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", type: "module" }));
      for (const rel of [
        "scripts/podman-peer-image.mjs",
        "scripts/coms-peer-supervisor.mjs",
        "extensions/shared/podman-peer-spec.cjs",
        "extensions/shared/logger-core.mjs",
        "extensions/shared/install-logger.mjs",
        "extensions/shared/pi-agent-dir-parser.mjs",
      ]) {
        fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(pkgDir, rel));
      }

      const installedImageUrl = `file://${path.join(pkgDir, "scripts", "podman-peer-image.mjs")}`;
      const out = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", `import * as m from ${JSON.stringify(installedImageUrl)}; console.log(JSON.stringify(m.validatePodmanMemory('4G')));`],
        { encoding: "utf8", timeout: 10_000 },
      ).trim();
      assert.deepEqual(JSON.parse(out), { ok: true, value: "4g" });

      let exitCode: number | null = null;
      try {
        execFileSync(process.execPath, [path.join(pkgDir, "scripts", "coms-peer-supervisor.mjs")], { stdio: "pipe", timeout: 10_000 });
      } catch (err: any) {
        exitCode = err?.status ?? null;
      }
      assert.equal(exitCode, 2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("imports podman-peer-image.mjs and executes supervisor usage check cleanly under plain Node", () => {
    const scriptUrl = `file://${path.join(REPO_ROOT, "scripts", "podman-peer-image.mjs")}`;
    const out = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `import * as m from ${JSON.stringify(scriptUrl)}; console.log(JSON.stringify(m.validatePodmanMemory('4G')));`],
      { encoding: "utf8", timeout: 10_000 },
    ).trim();
    assert.deepEqual(JSON.parse(out), { ok: true, value: "4g" });

    let exitCode: number | null = null;
    try {
      execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "coms-peer-supervisor.mjs")], { stdio: "pipe", timeout: 10_000 });
    } catch (err: any) { exitCode = err?.status ?? null; }
    assert.equal(exitCode, 2);
  });
});
