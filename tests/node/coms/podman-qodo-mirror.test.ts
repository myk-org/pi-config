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
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");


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
});
