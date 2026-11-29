/**
 * Focused single-behavior unit and behavioral bash tests for Podman sandbox
 * host ~/.qodo read-only mounting, entrypoint seeding, container-local qodo
 * wrapper generation, and PATH wiring (#1590).
 * Run with: npx tsx --test tests/node/coms/podman-qodo-mirror.test.ts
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
} from "../../../scripts/podman-peer-image.mjs";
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

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function makeReadOnlyRecursive(root: string): void {
  chmodSync(root, 0o555);
}

function makeWritableRecursive(paths: string[]): void {
  for (const p of paths) {
    try {
      chmodSync(p, 0o755);
    } catch {
      /* ignore cleanup chmod errors */
    }
  }
}

describe("resolveHostQodoDir & isMountableHostQodoDir (#1590)", () => {
  it("resolves ~/.qodo when bin/qodo.mjs exists", () => {
    const tmp = makeTempDir("podman-qodo-resolve-mjs-");
    try {
      const qodoBin = join(tmp, ".qodo", "bin");
      mkdirSync(qodoBin, { recursive: true });
      writeFileSync(join(qodoBin, "qodo.mjs"), "console.log('ok');\n");
      assert.equal(resolveHostQodoDir(tmp), realpathSync(join(tmp, ".qodo")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves ~/.qodo when standalone bin/qodo exists without bin/qodo.mjs", () => {
    const tmp = makeTempDir("podman-qodo-resolve-bin-");
    try {
      const qodoBin = join(tmp, ".qodo", "bin");
      mkdirSync(qodoBin, { recursive: true });
      writeFileSync(join(qodoBin, "qodo"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
      assert.equal(resolveHostQodoDir(tmp), realpathSync(join(tmp, ".qodo")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when ~/.qodo does not exist", () => {
    const tmp = makeTempDir("podman-qodo-missing-");
    try {
      assert.equal(resolveHostQodoDir(tmp), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when ~/.qodo exists without bin/qodo.mjs or bin/qodo", () => {
    const tmp = makeTempDir("podman-qodo-empty-");
    try {
      mkdirSync(join(tmp, ".qodo", "bin"), { recursive: true });
      writeFileSync(join(tmp, ".qodo", "config.json"), "{}\n");
      assert.equal(resolveHostQodoDir(tmp), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when ~/.qodo path contains a colon incompatible with Podman -v", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-qodo-colon-");
    try {
      const colonHome = join(tmp, "home:with:colon");
      const qodoBin = join(colonHome, ".qodo", "bin");
      mkdirSync(qodoBin, { recursive: true });
      writeFileSync(join(qodoBin, "qodo.mjs"), "console.log('ok');\n");
      assert.equal(resolveHostQodoDir(colonHome), null);
      assert.equal(isMountableHostQodoDir(join(colonHome, ".qodo")), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when ~/.qodo/bin/qodo.mjs symlinks outside ~/.qodo", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-qodo-symlink-outside-");
    try {
      const externalFile = join(tmp, "external-qodo.mjs");
      writeFileSync(externalFile, "console.log('outside');\n");
      const home = join(tmp, "home");
      mkdirSync(join(home, ".qodo", "bin"), { recursive: true });
      symlinkSync(externalFile, join(home, ".qodo", "bin", "qodo.mjs"));
      assert.equal(resolveHostQodoDir(home), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when ~/.qodo is a symlink whose target contains a colon", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-qodo-symlink-colon-");
    try {
      const target = join(tmp, "real:qodo");
      mkdirSync(join(target, "bin"), { recursive: true });
      writeFileSync(join(target, "bin", "qodo.mjs"), "console.log('ok');\n");
      const home = join(tmp, "clean-home");
      mkdirSync(home, { recursive: true });
      symlinkSync(target, join(home, ".qodo"));
      assert.equal(resolveHostQodoDir(home), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("buildPodmanRunArgs host ~/.qodo mount (#1590)", () => {
  it("mounts hostQodoDir read-only at /opt/host-qodo when present", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/.qodo",
    });
    assert.ok(argv.includes(`/home/tester/.qodo:${CONTAINER_HOST_QODO_DIR}:ro`));
  });

  it("omits /opt/host-qodo mount when hostQodoDir is null or undefined", () => {
    const argvNull = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostQodoDir: null });
    assert.equal(argvNull.some((a) => a.includes(CONTAINER_HOST_QODO_DIR)), false);
    const argvUndef = buildPodmanRunArgs({ ...BASE_RUN_OPTS });
    assert.equal(argvUndef.some((a) => a.includes(CONTAINER_HOST_QODO_DIR)), false);
  });

  it("omits /opt/host-qodo mount when hostQodoDir contains a colon or control character", () => {
    const argvColon = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/bad:dir/.qodo",
    });
    assert.equal(argvColon.some((a) => a.includes(CONTAINER_HOST_QODO_DIR)), false);
    const argvCtrl = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/bad\ndir/.qodo",
    });
    assert.equal(argvCtrl.some((a) => a.includes(CONTAINER_HOST_QODO_DIR)), false);
  });
});

describe("Containerfile.peer Qodo PATH wiring (#1590)", () => {
  it("includes /home/peer/.qodo/bin in runtime ENV PATH", () => {
    const content = readFileSync(CONTAINERFILE_PATH, "utf8");
    const pathMatch = content.match(/\bPATH=([^\n\\]+)/);
    assert.ok(pathMatch, "expected PATH declaration in Containerfile.peer");
    const entries = pathMatch[1]!.split(":");
    assert.ok(entries.includes("/home/peer/.qodo/bin"), `expected /home/peer/.qodo/bin in PATH, got: ${pathMatch[1]}`);
  });
});

describe("podman-peer-entrypoint.sh Qodo seeding & container-local wrapper (#1590)", () => {
  function runEntrypointSetup(opts: {
    repoDir: string;
    peerHome: string;
    seedPath: string;
    hostQodoDir: string;
  }): void {
    execFileSync("bash", [ENTRYPOINT_PATH], {
      cwd: opts.repoDir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: opts.peerHome,
        PI_PEER_HOME: opts.peerHome,
        PI_PEER_GITCONFIG_SEED: opts.seedPath,
        PI_PEER_GLOBAL_GITIGNORE: join(opts.peerHome, "nonexistent-gitignore"),
        PI_PEER_HOST_QODO_DIR: opts.hostQodoDir,
        PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
      },
    });
  }

  it("seeds writable ~/.qodo (0700), copies auth.key (0600) & config, generates container-local wrapper, and leaves host-qodo untouched", () => {
    const tmp = makeTempDir("podman-ep-qodo-mjs-");
    const hostQodo = join(tmp, "host-qodo");
    const hostBin = join(hostQodo, "bin");
    const hostLibexec = join(hostQodo, "libexec");
    try {
      const repoDir = join(tmp, "repo");
      const peerHome = join(tmp, "peer-home");
      const seedPath = join(tmp, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      mkdirSync(hostBin, { recursive: true });
      mkdirSync(hostLibexec, { recursive: true });
      writeFileSync(join(hostLibexec, "helper.txt"), "helper-content\n");

      // Host wrapper intentionally hardcodes a non-existent host home path to prove
      // the container replaces it with a container-local wrapper using $HOME.
      writeFileSync(
        join(hostBin, "qodo"),
        '#!/bin/sh\nexec "/nonexistent/host/node" "/nonexistent/host/home/.qodo/bin/qodo.mjs" "$@"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        join(hostBin, "qodo.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'const qodoDir = path.join(process.env.HOME, ".qodo");',
          'fs.writeFileSync(path.join(qodoDir, "checkpoint.lock"), "locked\\n");',
          'process.stdout.write(JSON.stringify({ home: process.env.HOME, args: process.argv.slice(2), auth: fs.readFileSync(path.join(qodoDir, "auth.key"), "utf8").trim() }));',
        ].join("\n") + "\n",
      );

      const expectedFiles: Record<string, string> = {
        "auth.key": "test-placeholder-auth-value\n",
        "config.json": '{"telemetry":false}\n',
        "device.id": "device-test-001\n",
        "catalog.json": '{"tools":[]}\n',
        "public-skills.json": '{"skills":[]}\n',
        "cli-managed-skills.json": '{"managed":[]}\n',
        "update-base-url": "https://example.invalid/qodo\n",
      };
      for (const [name, body] of Object.entries(expectedFiles)) {
        writeFileSync(join(hostQodo, name), body, { mode: name === "auth.key" ? 0o600 : 0o644 });
      }

      // Simulate read-only bind mount at /opt/host-qodo:ro
      makeReadOnlyRecursive(hostBin);
      makeReadOnlyRecursive(hostLibexec);
      makeReadOnlyRecursive(hostQodo);

      runEntrypointSetup({ repoDir, peerHome, seedPath, hostQodoDir: hostQodo });

      const peerQodo = join(peerHome, ".qodo");
      assert.equal(statSync(peerQodo).mode & 0o777, 0o700);
      assert.equal(statSync(join(peerQodo, "auth.key")).mode & 0o777, 0o600);

      for (const [name, body] of Object.entries(expectedFiles)) {
        const dest = join(peerQodo, name);
        assert.equal(lstatSync(dest).isSymbolicLink(), false, `${name} should be a writable copy, not a symlink`);
        assert.equal(readFileSync(dest, "utf8"), body);
      }

      // Symlinks for qodo.mjs and libexec
      assert.equal(lstatSync(join(peerQodo, "bin", "qodo.mjs")).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(peerQodo, "bin", "qodo.mjs")), join(hostBin, "qodo.mjs"));
      assert.equal(lstatSync(join(peerQodo, "libexec")).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(peerQodo, "libexec")), hostLibexec);

      // Generated container-local wrapper (not a symlink, no hardcoded host path)
      const wrapperPath = join(peerQodo, "bin", "qodo");
      assert.equal(lstatSync(wrapperPath).isSymbolicLink(), false);
      assert.equal(statSync(wrapperPath).mode & 0o777, 0o755);
      const wrapperSrc = readFileSync(wrapperPath, "utf8");
      assert.equal(wrapperSrc, '#!/bin/sh\nexec node "$HOME/.qodo/bin/qodo.mjs" "$@"\n');
      assert.equal(wrapperSrc.includes("/nonexistent/host/"), false);

      // Execute the generated wrapper and confirm it forwards args, reads copied auth.key,
      // writes local checkpoint.lock into peer ~/.qodo, and never touches host-qodo.
      const out = execFileSync("qodo", ["read", "pr-review-session", "findings"], {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          PATH: `${join(peerQodo, "bin")}:${process.env.PATH ?? ""}`,
          HOME: peerHome,
        },
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.home, peerHome);
      assert.deepEqual(parsed.args, ["read", "pr-review-session", "findings"]);
      assert.equal(parsed.auth, "test-placeholder-auth-value");
      assert.equal(readFileSync(join(peerQodo, "checkpoint.lock"), "utf8"), "locked\n");
      assert.equal(existsSync(join(hostQodo, "checkpoint.lock")), false);
    } finally {
      makeWritableRecursive([hostQodo, hostBin, hostLibexec]);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to symlinking /opt/host-qodo/bin/qodo when host qodo is a standalone binary without qodo.mjs", () => {
    const tmp = makeTempDir("podman-ep-qodo-bin-");
    const hostQodo = join(tmp, "host-qodo");
    const hostBin = join(hostQodo, "bin");
    try {
      const repoDir = join(tmp, "repo");
      const peerHome = join(tmp, "peer-home");
      const seedPath = join(tmp, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      mkdirSync(hostBin, { recursive: true });
      writeFileSync(join(hostBin, "qodo"), '#!/bin/sh\necho "standalone:$*"\n', { mode: 0o755 });

      runEntrypointSetup({ repoDir, peerHome, seedPath, hostQodoDir: hostQodo });

      const peerQodoBin = join(peerHome, ".qodo", "bin", "qodo");
      assert.equal(lstatSync(peerQodoBin).isSymbolicLink(), true);
      assert.equal(readlinkSync(peerQodoBin), join(hostBin, "qodo"));

      const out = execFileSync(peerQodoBin, ["--version"], {
        cwd: repoDir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: peerHome },
      }).trim();
      assert.equal(out, "standalone:--version");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips creating ~/.qodo cleanly when /opt/host-qodo is absent", () => {
    const tmp = makeTempDir("podman-ep-qodo-absent-");
    try {
      const repoDir = join(tmp, "repo");
      const peerHome = join(tmp, "peer-home");
      const seedPath = join(tmp, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      runEntrypointSetup({
        repoDir,
        peerHome,
        seedPath,
        hostQodoDir: join(tmp, "does-not-exist"),
      });

      assert.equal(existsSync(join(peerHome, ".qodo")), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exports $PEER_HOME/.qodo/bin on PATH for the launched pi process even when absent from initial PATH", () => {
    const tmp = makeTempDir("podman-ep-qodo-path-");
    try {
      const repoDir = join(tmp, "repo");
      const peerHome = join(tmp, "peer-home");
      const hostQodo = join(tmp, "host-qodo");
      const fakeBin = join(tmp, "fake-bin");
      const seedPath = join(tmp, "gitconfig.seed");
      const outPath = join(tmp, "pi-env.json");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      mkdirSync(join(hostQodo, "bin"), { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
      writeFileSync(join(hostQodo, "bin", "qodo.mjs"), "process.stdout.write('qodo-from-path');\n");

      // Stub `pi` executable that inspects the inherited PATH and resolves `qodo` via PATH.
      writeFileSync(
        join(fakeBin, "pi"),
        [
          "#!/usr/bin/env bash",
          `node -e 'const { execFileSync } = require("node:child_process"); const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ pathEntries: (process.env.PATH || "").split(":"), qodoOut: execFileSync("qodo", [], { encoding: "utf8" }) }));'`,
        ].join("\n") + "\n",
        { mode: 0o755 },
      );

      execFileSync("bash", [ENTRYPOINT_PATH], {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          HOME: peerHome,
          PI_PEER_HOME: peerHome,
          PI_PEER_GITCONFIG_SEED: seedPath,
          PI_PEER_GLOBAL_GITIGNORE: join(tmp, "nonexistent-gitignore"),
          PI_PEER_HOST_QODO_DIR: hostQodo,
          PI_PEER_CNAME: "test-peer",
          PI_PEER_PROJECT: "test-proj",
        },
      });

      const recorded = JSON.parse(readFileSync(outPath, "utf8"));
      assert.ok(recorded.pathEntries.includes(join(peerHome, ".qodo", "bin")));
      assert.equal(recorded.qodoOut, "qodo-from-path");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
