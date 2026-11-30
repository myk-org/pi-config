/**
 * Focused single-behavior unit and behavioral bash tests for Podman sandbox
 * host ~/.qodo read-only mounting, entrypoint seeding, container-local qodo
 * wrapper generation, QODO_HOME isolation, in-tree symlink resolution, and
 * PATH wiring (#1590).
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

/**
 * Behavioral qodo.mjs fixture that mirrors real Qodo CLI root resolution:
 * uses `process.env.QODO_HOME` when set, otherwise falls back to the parent
 * directory of the resolved bundle path (`import.meta.url`), which lies on
 * the read-only host mount if QODO_HOME is omitted.
 */
const BUNDLE_RELATIVE_QODO_MJS = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'const bundleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
  'const qodoDir = process.env.QODO_HOME || bundleRoot;',
  'fs.writeFileSync(path.join(qodoDir, "checkpoint.lock"), "locked\\n");',
  'process.stdout.write(JSON.stringify({',
  '  qodoDir,',
  '  qodoHomeEnv: process.env.QODO_HOME || null,',
  '  args: process.argv.slice(2),',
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

function makeWritable(paths: string[]): void {
  for (const p of paths) {
    try {
      chmodSync(p, 0o755);
    } catch {
      /* ignore cleanup chmod errors */
    }
  }
}

interface SeededFixture {
  tmp: string;
  repoDir: string;
  peerHome: string;
  peerQodo: string;
  hostQodo: string;
  hostBin: string;
  hostLibexec: string;
  cleanup: () => void;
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

function createSeededQodoFixture(prefix: string): SeededFixture {
  const tmp = makeTempDir(prefix);
  const repoDir = join(tmp, "repo");
  const peerHome = join(tmp, "peer-home");
  const seedPath = join(tmp, "gitconfig.seed");
  const hostQodo = join(tmp, "host-qodo");
  const hostBin = join(hostQodo, "bin");
  const hostLibexec = join(hostQodo, "libexec");

  initTempGitRepo(repoDir);
  mkdirSync(peerHome, { recursive: true });
  writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

  mkdirSync(hostBin, { recursive: true });
  mkdirSync(hostLibexec, { recursive: true });
  writeFileSync(join(hostLibexec, "helper.txt"), "helper-content\n");

  // Hardcoded host path in host wrapper verifies the container generates its own launcher.
  writeFileSync(
    join(hostBin, "qodo"),
    '#!/bin/sh\nexec "/nonexistent/host/node" "/nonexistent/host/home/.qodo/bin/qodo.mjs" "$@"\n',
    { mode: 0o755 },
  );
  writeFileSync(join(hostBin, "qodo.mjs"), BUNDLE_RELATIVE_QODO_MJS);

  for (const [name, body] of Object.entries(SEEDED_CONFIG_FILES)) {
    writeFileSync(join(hostQodo, name), body, { mode: name === "auth.key" ? 0o600 : 0o644 });
  }

  // Simulate read-only bind mount at /opt/host-qodo:ro.
  chmodSync(hostBin, 0o555);
  chmodSync(hostLibexec, 0o555);
  chmodSync(hostQodo, 0o555);

  runEntrypointSetup({ repoDir, peerHome, seedPath, hostQodoDir: hostQodo });

  return {
    tmp,
    repoDir,
    peerHome,
    peerQodo: join(peerHome, ".qodo"),
    hostQodo,
    hostBin,
    hostLibexec,
    cleanup: () => {
      makeWritable([hostQodo, hostBin, hostLibexec]);
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("resolveHostQodoDir & resolveHostQodoLauncher (#1590)", () => {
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
      const resolved = resolveHostQodoDir(tmp);
      assert.equal(resolved, realpathSync(join(tmp, ".qodo")));
      assert.deepEqual(resolveHostQodoLauncher(resolved), { kind: "bin", relPath: "bin/qodo" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves container-relative target for an in-tree absolute bin/qodo.mjs symlink", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-qodo-abs-symlink-");
    try {
      const qodoDir = join(tmp, ".qodo");
      const releaseDir = join(qodoDir, "releases", "v1");
      mkdirSync(releaseDir, { recursive: true });
      mkdirSync(join(qodoDir, "bin"), { recursive: true });
      const realScript = join(releaseDir, "qodo.mjs");
      writeFileSync(realScript, "console.log('v1');\n");
      symlinkSync(realScript, join(qodoDir, "bin", "qodo.mjs"));

      const resolved = resolveHostQodoDir(tmp);
      assert.equal(resolved, realpathSync(qodoDir));
      assert.deepEqual(resolveHostQodoLauncher(resolved), { kind: "mjs", relPath: "releases/v1/qodo.mjs" });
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

  it("returns null when ~/.qodo lacks bin/qodo.mjs or bin/qodo", () => {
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

  it("passes PI_PEER_HOST_QODO_MJS_REL when hostQodoLauncher targets an mjs bundle", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/.qodo",
      hostQodoLauncher: { kind: "mjs", relPath: "releases/v1/qodo.mjs" },
    });
    assert.ok(argv.includes("PI_PEER_HOST_QODO_MJS_REL=releases/v1/qodo.mjs"));
  });

  it("passes PI_PEER_HOST_QODO_BIN_REL when hostQodoLauncher targets a standalone binary", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/.qodo",
      hostQodoLauncher: { kind: "bin", relPath: "releases/v2/qodo" },
    });
    assert.ok(argv.includes("PI_PEER_HOST_QODO_BIN_REL=releases/v2/qodo"));
  });

  it("omits launcher env override when hostQodoLauncher contains path traversal", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostQodoDir: "/home/tester/.qodo",
      hostQodoLauncher: { kind: "mjs", relPath: "../escape/qodo.mjs" },
    });
    assert.equal(argv.some((a) => a.startsWith("PI_PEER_HOST_QODO_")), false);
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

describe("Containerfile.peer Qodo runtime ENV (#1590)", () => {
  it("includes /home/peer/.qodo/bin in runtime ENV PATH", () => {
    const content = readFileSync(CONTAINERFILE_PATH, "utf8");
    const pathMatch = content.match(/\bPATH=([^\n\\]+)/);
    assert.ok(pathMatch, "expected PATH declaration in Containerfile.peer");
    const entries = pathMatch[1]!.split(":");
    assert.ok(entries.includes("/home/peer/.qodo/bin"), `expected /home/peer/.qodo/bin in PATH, got: ${pathMatch[1]}`);
  });

  it("sets QODO_HOME=/home/peer/.qodo in runtime ENV", () => {
    const content = readFileSync(CONTAINERFILE_PATH, "utf8");
    assert.match(content, /\bQODO_HOME=\/home\/peer\/\.qodo\b/);
  });
});

describe("podman-peer-entrypoint.sh Qodo seeding (#1590)", () => {
  it("creates writable ~/.qodo with mode 0700", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-dirmode-");
    try {
      assert.equal(statSync(fx.peerQodo).mode & 0o777, 0o700);
    } finally {
      fx.cleanup();
    }
  });

  it("copies auth.key with mode 0600", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-authmode-");
    try {
      assert.equal(statSync(join(fx.peerQodo, "auth.key")).mode & 0o777, 0o600);
    } finally {
      fx.cleanup();
    }
  });

  it("copies host config files as writable regular files", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-copies-");
    try {
      for (const [name, body] of Object.entries(SEEDED_CONFIG_FILES)) {
        const dest = join(fx.peerQodo, name);
        assert.equal(lstatSync(dest).isSymbolicLink(), false, `${name} should be a regular file copy`);
        assert.equal(readFileSync(dest, "utf8"), body);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("symlinks bin/qodo.mjs to the mounted host script", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-mjslink-");
    try {
      const target = join(fx.peerQodo, "bin", "qodo.mjs");
      assert.equal(lstatSync(target).isSymbolicLink(), true);
      assert.equal(readlinkSync(target), join(fx.hostBin, "qodo.mjs"));
    } finally {
      fx.cleanup();
    }
  });

  it("symlinks libexec to the mounted host libexec directory", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-libexec-");
    try {
      const target = join(fx.peerQodo, "libexec");
      assert.equal(lstatSync(target).isSymbolicLink(), true);
      assert.equal(readlinkSync(target), fx.hostLibexec);
    } finally {
      fx.cleanup();
    }
  });

  it("writes executable container-local bin/qodo wrapper setting QODO_HOME", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-wrapper-");
    try {
      const wrapperPath = join(fx.peerQodo, "bin", "qodo");
      assert.equal(lstatSync(wrapperPath).isSymbolicLink(), false);
      assert.equal(statSync(wrapperPath).mode & 0o777, 0o755);
      const wrapperSrc = readFileSync(wrapperPath, "utf8");
      assert.equal(
        wrapperSrc,
        '#!/bin/sh\nexport QODO_HOME="${QODO_HOME:-$HOME/.qodo}"\nexec node "$HOME/.qodo/bin/qodo.mjs" "$@"\n',
      );
      assert.equal(wrapperSrc.includes("/nonexistent/host/"), false);
    } finally {
      fx.cleanup();
    }
  });

  it("routes bundle-relative Qodo state to writable ~/.qodo when QODO_HOME is unset", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-qodohome-");
    try {
      // Invoke generated wrapper with QODO_HOME intentionally unset; the fixture falls back
      // to bundleRoot (read-only host-qodo) if the wrapper fails to export QODO_HOME.
      const out = execFileSync("qodo", ["read", "pr-review-session", "findings"], {
        cwd: fx.repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(fx.peerHome, {
          PATH: `${join(fx.peerQodo, "bin")}:${process.env.PATH ?? ""}`,
        }),
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.qodoHomeEnv, fx.peerQodo);
      assert.equal(parsed.qodoDir, fx.peerQodo);
      assert.equal(parsed.auth, "test-placeholder-auth-value");
      assert.equal(readFileSync(join(fx.peerQodo, "checkpoint.lock"), "utf8"), "locked\n");
    } finally {
      fx.cleanup();
    }
  });

  it("forwards CLI arguments through the generated bin/qodo wrapper", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-args-");
    try {
      const out = execFileSync("qodo", ["read", "pr-review-session", "findings"], {
        cwd: fx.repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(fx.peerHome, {
          PATH: `${join(fx.peerQodo, "bin")}:${process.env.PATH ?? ""}`,
        }),
      });
      const parsed = JSON.parse(out);
      assert.deepEqual(parsed.args, ["read", "pr-review-session", "findings"]);
    } finally {
      fx.cleanup();
    }
  });

  it("leaves host ~/.qodo files unchanged after seeding", () => {
    const fx = createSeededQodoFixture("podman-ep-qodo-hostro-");
    try {
      execFileSync("qodo", ["status"], {
        cwd: fx.repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(fx.peerHome, {
          PATH: `${join(fx.peerQodo, "bin")}:${process.env.PATH ?? ""}`,
        }),
      });
      assert.equal(existsSync(join(fx.hostQodo, "checkpoint.lock")), false);
      assert.equal(readFileSync(join(fx.hostQodo, "auth.key"), "utf8"), SEEDED_CONFIG_FILES["auth.key"]);
    } finally {
      fx.cleanup();
    }
  });

  it("executes in-tree absolute host bin/qodo.mjs symlink across a relocated container mount", () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("podman-ep-qodo-relocated-symlink-");
    try {
      const hostHome = join(tmp, "host-home");
      const hostQodoOrig = join(hostHome, ".qodo");
      const releaseDir = join(hostQodoOrig, "releases", "v2");
      mkdirSync(releaseDir, { recursive: true });
      mkdirSync(join(hostQodoOrig, "bin"), { recursive: true });
      writeFileSync(join(hostQodoOrig, "auth.key"), "relocated-auth-value\n", { mode: 0o600 });
      writeFileSync(join(releaseDir, "qodo.mjs"), BUNDLE_RELATIVE_QODO_MJS);
      // Host bin/qodo.mjs is an absolute symlink pointing inside hostHome/.qodo.
      symlinkSync(join(releaseDir, "qodo.mjs"), join(hostQodoOrig, "bin", "qodo.mjs"));

      const resolvedHostDir = resolveHostQodoDir(hostHome);
      assert.equal(resolvedHostDir, realpathSync(hostQodoOrig));
      const launcher = resolveHostQodoLauncher(resolvedHostDir);
      assert.deepEqual(launcher, { kind: "mjs", relPath: "releases/v2/qodo.mjs" });

      // Simulate bind-mounting hostHome/.qodo at a different container path (/opt/host-qodo)
      // where the original hostHome/.qodo absolute symlink target no longer exists.
      const containerMountDir = join(tmp, "opt-host-qodo");
      renameSync(hostQodoOrig, containerMountDir);
      assert.equal(existsSync(join(containerMountDir, "bin", "qodo.mjs")), false, "original absolute symlink should dangle at new mount path");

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
        hostQodoDir: containerMountDir,
        extraEnv: { PI_PEER_HOST_QODO_MJS_REL: launcher!.relPath },
      });

      const out = execFileSync("qodo", ["--check"], {
        cwd: repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(peerHome, {
          PATH: `${join(peerHome, ".qodo", "bin")}:${process.env.PATH ?? ""}`,
        }),
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.auth, "relocated-auth-value");
      assert.deepEqual(parsed.args, ["--check"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to symlinking /opt/host-qodo/bin/qodo for a standalone binary", () => {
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
        env: isolatedChildEnv(peerHome, { PATH: process.env.PATH }),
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

  it("exports $PEER_HOME/.qodo/bin on PATH for the launched pi process", () => {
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

      writeFileSync(
        join(fakeBin, "pi"),
        [
          "#!/usr/bin/env bash",
          `node -e 'const { execFileSync } = require("node:child_process"); const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ pathEntries: (process.env.PATH || "").split(":"), qodoHome: process.env.QODO_HOME || null, qodoOut: execFileSync("qodo", [], { encoding: "utf8" }) }));'`,
        ].join("\n") + "\n",
        { mode: 0o755 },
      );

      execFileSync("bash", [ENTRYPOINT_PATH], {
        cwd: repoDir,
        encoding: "utf8",
        env: isolatedChildEnv(peerHome, {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PI_PEER_HOME: peerHome,
          PI_PEER_GITCONFIG_SEED: seedPath,
          PI_PEER_GLOBAL_GITIGNORE: join(tmp, "nonexistent-gitignore"),
          PI_PEER_HOST_QODO_DIR: hostQodo,
          PI_PEER_CNAME: "test-peer",
          PI_PEER_PROJECT: "test-proj",
        }),
      });

      const recorded = JSON.parse(readFileSync(outPath, "utf8"));
      assert.ok(recorded.pathEntries.includes(join(peerHome, ".qodo", "bin")));
      assert.equal(recorded.qodoHome, join(peerHome, ".qodo"));
      assert.equal(recorded.qodoOut, "qodo-from-path");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
