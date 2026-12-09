/**
 * Tests for Podman sandbox host ~/.qodo read-only mounting, entrypoint seeding,
 * container-local qodo wrapper generation, QODO_HOME isolation, and in-tree
 * symlink resolution (#1590).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTAINER_HOST_QODO_DIR,
  buildPodmanRunArgs,
  isMountableHostQodoDir,
  resolveHostQodoDir,
  resolveHostQodoLauncher,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");
const CONTAINERFILE_PATH = join(REPO_ROOT, "Containerfile.peer");

const BASE_RUN_OPTS = {
  imageTag: "localhost/pi-peer:abcdef012345",
  uid: 1000,
  gid: 1000,
  selinuxEnforcing: false,
  cpus: 4,
  memory: "4g",
  piConfigDir: "/opt/host/pi-orchestrator-config",
  agentDir: "/tmp/peer-agent-dir",
  entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
  gitconfigSeedPath: "/tmp/peer-sandbox/gitconfig.seed",
  workspacePath: "/tmp/peer-sandbox/workspace",
  comsDir: "/tmp/host-coms",
  cname: "worker-1",
  project: "my-project",
  env: {},
};

const SEEDED_CONFIG_FILES: Record<string, string> = {
  "auth.key": "test-placeholder-auth-value\n",
  "config.json": '{"telemetry":false}\n',
  "device.id": "device-test-001\n",
  "catalog.json": '{"tools":[]}\n',
  "public-skills.json": '{"skills":[]}\n',
  "cli-managed-skills.json": '{"managed":[]}\n',
  "update-base-url": "https://example.invalid/qodo\n",
};

const BUNDLE_RELATIVE_QODO_MJS = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'const bundleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
  'const qodoDir = process.env.QODO_HOME || bundleRoot;',
  'fs.writeFileSync(path.join(qodoDir, "checkpoint.lock"), "locked\\n");',
  'process.stdout.write(JSON.stringify({',
  '  qodoDir, qodoHomeEnv: process.env.QODO_HOME || null, args: process.argv.slice(2),',
  '  auth: fs.readFileSync(path.join(qodoDir, "auth.key"), "utf8").trim(),',
  '}));',
].join("\n") + "\n";

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, env, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "ignore" });
}

function runEntrypointSetup(opts: {
  repoDir: string;
  peerHome: string;
  seedPath: string;
  hostQodoDir: string;
  extraEnv?: Record<string, string>;
}): void {
  execFileSync("bash", [ENTRYPOINT_PATH], {
    cwd: opts.repoDir,
    encoding: "utf8",
    env: isolatedChildEnv(opts.peerHome, {
      PATH: process.env.PATH,
      PI_PEER_HOME: opts.peerHome,
      PI_PEER_GITCONFIG_SEED: opts.seedPath,
      PI_PEER_GLOBAL_GITIGNORE: join(opts.peerHome, "nonexistent-gitignore"),
      PI_PEER_HOST_QODO_DIR: opts.hostQodoDir,
      PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
      ...opts.extraEnv,
    }),
  });
}

describe("resolveHostQodoDir, buildPodmanRunArgs & Containerfile (#1590)", () => {
  it("resolves valid mjs, standalone bin, and in-tree absolute symlink layouts", () => {
    const tmp = makeTempDir("podman-qodo-valid-");
    try {
      const mjsHome = join(tmp, "mjs");
      mkdirSync(join(mjsHome, ".qodo", "bin"), { recursive: true });
      writeFileSync(join(mjsHome, ".qodo", "bin", "qodo.mjs"), "console.log('ok');\n");
      assert.equal(resolveHostQodoDir(mjsHome), realpathSync(join(mjsHome, ".qodo")));

      const binHome = join(tmp, "bin");
      mkdirSync(join(binHome, ".qodo", "bin"), { recursive: true });
      writeFileSync(join(binHome, ".qodo", "bin", "qodo"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const resolvedBin = resolveHostQodoDir(binHome);
      assert.deepEqual(resolveHostQodoLauncher(resolvedBin), { kind: "bin", relPath: "bin/qodo" });

      if (process.platform !== "win32") {
        const symHome = join(tmp, "sym");
        const relDir = join(symHome, ".qodo", "releases", "v1");
        mkdirSync(relDir, { recursive: true });
        mkdirSync(join(symHome, ".qodo", "bin"), { recursive: true });
        writeFileSync(join(relDir, "qodo.mjs"), "console.log('v1');\n");
        symlinkSync(join(relDir, "qodo.mjs"), join(symHome, ".qodo", "bin", "qodo.mjs"));
        assert.deepEqual(resolveHostQodoLauncher(resolveHostQodoDir(symHome)), { kind: "mjs", relPath: "releases/v1/qodo.mjs" });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects missing, empty, colon-path, outside-symlink, and colon-symlink ~/.qodo dirs", () => {
    const tmp = makeTempDir("podman-qodo-reject-");
    try {
      assert.equal(resolveHostQodoDir(join(tmp, "missing")), null);

      const emptyHome = join(tmp, "empty");
      mkdirSync(join(emptyHome, ".qodo", "bin"), { recursive: true });
      assert.equal(resolveHostQodoDir(emptyHome), null);

      if (process.platform !== "win32") {
        const colonHome = join(tmp, "home:colon");
        mkdirSync(join(colonHome, ".qodo", "bin"), { recursive: true });
        writeFileSync(join(colonHome, ".qodo", "bin", "qodo.mjs"), "ok\n");
        assert.equal(resolveHostQodoDir(colonHome), null);
        assert.equal(isMountableHostQodoDir(join(colonHome, ".qodo")), false);

        const escHome = join(tmp, "esc");
        const ext = join(tmp, "external-qodo.mjs");
        writeFileSync(ext, "ok\n");
        mkdirSync(join(escHome, ".qodo", "bin"), { recursive: true });
        symlinkSync(ext, join(escHome, ".qodo", "bin", "qodo.mjs"));
        assert.equal(resolveHostQodoDir(escHome), null);

        const symColonHome = join(tmp, "clean");
        const target = join(tmp, "real:qodo");
        mkdirSync(join(target, "bin"), { recursive: true });
        writeFileSync(join(target, "bin", "qodo.mjs"), "ok\n");
        mkdirSync(symColonHome, { recursive: true });
        symlinkSync(target, join(symColonHome, ".qodo"));
        assert.equal(resolveHostQodoDir(symColonHome), null);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wires buildPodmanRunArgs mount/launcher safely and exposes QODO_HOME in Containerfile.peer", () => {
    const mjsArgv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostQodoDir: "/home/tester/.qodo", hostQodoLauncher: { kind: "mjs", relPath: "releases/v1/qodo.mjs" } });
    assert.ok(mjsArgv.includes(`/home/tester/.qodo:${CONTAINER_HOST_QODO_DIR}:ro`));
    assert.ok(mjsArgv.includes("PI_PEER_HOST_QODO_MJS_REL=releases/v1/qodo.mjs"));

    const binArgv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostQodoDir: "/home/tester/.qodo", hostQodoLauncher: { kind: "bin", relPath: "releases/v2/qodo" } });
    assert.ok(binArgv.includes("PI_PEER_HOST_QODO_BIN_REL=releases/v2/qodo"));

    const travArgv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostQodoDir: "/home/tester/.qodo", hostQodoLauncher: { kind: "mjs", relPath: "../escape/qodo.mjs" } });
    assert.equal(travArgv.some((a) => a.startsWith("PI_PEER_HOST_QODO_")), false);

    for (const badDir of [null, undefined, "/home/tester/bad:dir/.qodo", "/home/tester/bad\ndir/.qodo"]) {
      const argv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostQodoDir: badDir });
      assert.equal(argv.some((a) => a.includes(CONTAINER_HOST_QODO_DIR)), false);
    }

    const cf = readFileSync(CONTAINERFILE_PATH, "utf8");
    assert.match(cf, /\bPATH=[^\n\\]*\/home\/peer\/\.qodo\/bin/);
    assert.match(cf, /\bQODO_HOME=\/home\/peer\/\.qodo\b/);
  });
});

function runQodoSeedFixture() {
  const tmp = makeTempDir("podman-ep-qodo-seed-");
  const hostQodo = join(tmp, "host-qodo");
  const hostBin = join(hostQodo, "bin");
  const hostLibexec = join(hostQodo, "libexec");
  const repoDir = join(tmp, "repo");
  const peerHome = join(tmp, "peer-home");
  const peerQodo = join(peerHome, ".qodo");
  const seedPath = join(tmp, "gitconfig.seed");
  initTempGitRepo(repoDir);
  mkdirSync(peerHome, { recursive: true });
  writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
  mkdirSync(hostBin, { recursive: true });
  mkdirSync(hostLibexec, { recursive: true });
  writeFileSync(join(hostLibexec, "helper.txt"), "helper\n");
  writeFileSync(join(hostBin, "qodo"), '#!/bin/sh\nexec "/nonexistent/host/node" "$@"\n', { mode: 0o755 });
  writeFileSync(join(hostBin, "qodo.mjs"), BUNDLE_RELATIVE_QODO_MJS);
  for (const [name, body] of Object.entries(SEEDED_CONFIG_FILES)) {
    writeFileSync(join(hostQodo, name), body, { mode: name === "auth.key" ? 0o600 : 0o644 });
  }
  chmodSync(hostBin, 0o555);
  chmodSync(hostLibexec, 0o555);
  chmodSync(hostQodo, 0o555);
  runEntrypointSetup({ repoDir, peerHome, seedPath, hostQodoDir: hostQodo });
  return {
    repoDir, peerHome, peerQodo, hostQodo, hostBin, hostLibexec,
    cleanup: () => {
      for (const p of [hostQodo, hostBin, hostLibexec]) { try { chmodSync(p, 0o755); } catch { /* ignore */ } }
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("podman-peer-entrypoint.sh Qodo seeding (#1590)", () => {
  it("enforces 0700 ~/.qodo and 0600 auth.key permissions with copied config files", () => {
    const f = runQodoSeedFixture();
    try {
      assert.equal(statSync(f.peerQodo).mode & 0o777, 0o700);
      assert.equal(statSync(join(f.peerQodo, "auth.key")).mode & 0o777, 0o600);
      for (const [name, body] of Object.entries(SEEDED_CONFIG_FILES)) {
        const dest = join(f.peerQodo, name);
        assert.equal(lstatSync(dest).isSymbolicLink(), false);
        assert.equal(readFileSync(dest, "utf8"), body);
      }
    } finally { f.cleanup(); }
  });

  it("symlinks host qodo.mjs and libexec while writing an executable container wrapper", () => {
    const f = runQodoSeedFixture();
    try {
      assert.equal(readlinkSync(join(f.peerQodo, "bin", "qodo.mjs")), join(f.hostBin, "qodo.mjs"));
      assert.equal(readlinkSync(join(f.peerQodo, "libexec")), f.hostLibexec);
      const wrapperPath = join(f.peerQodo, "bin", "qodo");
      assert.equal(lstatSync(wrapperPath).isSymbolicLink(), false);
      assert.equal(statSync(wrapperPath).mode & 0o777, 0o755);
      assert.equal(readFileSync(wrapperPath, "utf8").includes("/nonexistent/host/"), false);
    } finally { f.cleanup(); }
  });

  it("executes qodo wrapper with exported QODO_HOME and leaves RO host directory untouched", () => {
    const f = runQodoSeedFixture();
    try {
      const parsed = JSON.parse(
        execFileSync("qodo", ["read", "pr-review-session", "findings"], {
          cwd: f.repoDir,
          encoding: "utf8",
          env: isolatedChildEnv(f.peerHome, { PATH: `${join(f.peerQodo, "bin")}:${process.env.PATH ?? ""}` }),
        }),
      );
      assert.equal(parsed.qodoHomeEnv, f.peerQodo);
      assert.equal(parsed.qodoDir, f.peerQodo);
      assert.equal(parsed.auth, "test-placeholder-auth-value");
      assert.deepEqual(parsed.args, ["read", "pr-review-session", "findings"]);
      assert.equal(existsSync(join(f.hostQodo, "checkpoint.lock")), false);
    } finally { f.cleanup(); }
  });

  it("executes in-tree absolute host bin/qodo.mjs symlink across a relocated container mount", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-ep-qodo-relocated-");
    try {
      const hostHome = join(tmp, "host-home");
      const hostQodoOrig = join(hostHome, ".qodo");
      const releaseDir = join(hostQodoOrig, "releases", "v2");
      mkdirSync(releaseDir, { recursive: true });
      mkdirSync(join(hostQodoOrig, "bin"), { recursive: true });
      writeFileSync(join(hostQodoOrig, "auth.key"), "relocated-auth-value\n", { mode: 0o600 });
      writeFileSync(join(releaseDir, "qodo.mjs"), BUNDLE_RELATIVE_QODO_MJS);
      symlinkSync(join(releaseDir, "qodo.mjs"), join(hostQodoOrig, "bin", "qodo.mjs"));

      const launcher = resolveHostQodoLauncher(resolveHostQodoDir(hostHome));
      assert.deepEqual(launcher, { kind: "mjs", relPath: "releases/v2/qodo.mjs" });

      const containerMountDir = join(tmp, "opt-host-qodo");
      renameSync(hostQodoOrig, containerMountDir);
      assert.equal(existsSync(join(containerMountDir, "bin", "qodo.mjs")), false);

      const repoDir = join(tmp, "repo");
      const peerHome = join(tmp, "peer-home");
      const seedPath = join(tmp, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      runEntrypointSetup({ repoDir, peerHome, seedPath, hostQodoDir: containerMountDir, extraEnv: { PI_PEER_HOST_QODO_MJS_REL: launcher!.relPath } });
      const parsed = JSON.parse(
        execFileSync("qodo", ["--check"], {
          cwd: repoDir,
          encoding: "utf8",
          env: isolatedChildEnv(peerHome, { PATH: `${join(peerHome, ".qodo", "bin")}:${process.env.PATH ?? ""}` }),
        }),
      );
      assert.equal(parsed.auth, "relocated-auth-value");
      assert.deepEqual(parsed.args, ["--check"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles standalone binary fallback, absent host dir skip, and launched pi PATH/QODO_HOME", () => {
    const tmp = makeTempDir("podman-ep-qodo-modes-");
    try {
      const repoDir = join(tmp, "repo");
      const seedPath = join(tmp, "gitconfig.seed");
      initTempGitRepo(repoDir);
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      // Absent host dir -> skips cleanly
      const absentHome = join(tmp, "absent-home");
      mkdirSync(absentHome, { recursive: true });
      runEntrypointSetup({ repoDir, peerHome: absentHome, seedPath, hostQodoDir: join(tmp, "nope") });
      assert.equal(existsSync(join(absentHome, ".qodo")), false);

      // Standalone binary fallback
      const binHome = join(tmp, "bin-home");
      const hostBinQodo = join(tmp, "host-bin-qodo");
      mkdirSync(binHome, { recursive: true });
      mkdirSync(join(hostBinQodo, "bin"), { recursive: true });
      writeFileSync(join(hostBinQodo, "bin", "qodo"), '#!/bin/sh\necho "standalone:$*"\n', { mode: 0o755 });
      runEntrypointSetup({ repoDir, peerHome: binHome, seedPath, hostQodoDir: hostBinQodo });
      const peerBin = join(binHome, ".qodo", "bin", "qodo");
      assert.equal(readlinkSync(peerBin), join(hostBinQodo, "bin", "qodo"));
      assert.equal(execFileSync(peerBin, ["--version"], { cwd: repoDir, encoding: "utf8", env: isolatedChildEnv(binHome, { PATH: process.env.PATH }) }).trim(), "standalone:--version");

      // Launched pi receives PATH and QODO_HOME
      const piHome = join(tmp, "pi-home");
      const hostMjsQodo = join(tmp, "host-mjs-qodo");
      const fakeBin = join(tmp, "fake-bin");
      const outPath = join(tmp, "pi-env.json");
      mkdirSync(piHome, { recursive: true });
      mkdirSync(join(hostMjsQodo, "bin"), { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(hostMjsQodo, "bin", "qodo.mjs"), "process.stdout.write('qodo-from-path');\n");
      writeFileSync(
        join(fakeBin, "pi"),
        `#!/usr/bin/env bash\nnode -e 'const { execFileSync } = require("node:child_process"); const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ pathEntries: (process.env.PATH || "").split(":"), qodoHome: process.env.QODO_HOME || null, qodoOut: execFileSync("qodo", [], { encoding: "utf8" }) }));'\n`,
        { mode: 0o755 },
      );
      execFileSync("bash", [ENTRYPOINT_PATH], {
        cwd: repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(piHome, {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PI_PEER_HOME: piHome,
          PI_PEER_GITCONFIG_SEED: seedPath,
          PI_PEER_GLOBAL_GITIGNORE: join(tmp, "none"),
          PI_PEER_HOST_QODO_DIR: hostMjsQodo,
          PI_PEER_CNAME: "test-peer",
          PI_PEER_PROJECT: "test-proj",
        }),
      });
      const recorded = JSON.parse(readFileSync(outPath, "utf8"));
      assert.ok(recorded.pathEntries.includes(join(piHome, ".qodo", "bin")));
      assert.equal(recorded.qodoHome, join(piHome, ".qodo"));
      assert.equal(recorded.qodoOut, "qodo-from-path");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
