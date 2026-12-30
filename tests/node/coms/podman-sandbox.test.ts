import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_BASE_IMAGE,
  MIN_PI_VERSION,
  acquireBuildLock,
  buildPeerContainerName,
  buildPeerImageTag,
  buildPodmanRunArgs,
  clearCachedHostPiVersion,
  computePeerImageHash,
  detectHostPiVersion,
  isBuildLockActive,
  isCliEntrypoint,
  isSelinuxEnforcing,
  isValidPeerContainerName,
  prepareSandboxWorkspace,
  pruneStalePeerImages,
  readBuildStatus,
  resolveImageForSpawnAsync,
  resolveSandboxBaseDir,
  rewriteRemoteToHttps,
  startBackgroundPeerImageBuildAsync,
  validateBaseImage,
} from "../../../scripts/podman-peer-image.mjs";
import {
  fetchWsHubSupervisionRecords,
  setWsHubSupervisionSession,
  isRegistryRowAlive,
  upsertWsHubSupervisionRecord,
  wsHubPeersToRegistryRows,
} from "../../../extensions/coms/coms-registry.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import {
  buildPeerSpawn,
  listStoppedSupervisedPeers,
  planPeerKills,
  supervisedPeerKeys,
  type RegistryRow,
} from "../../../extensions/coms/coms-peers.ts";
import { buildComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import {
  PEER_RELOAD_EXIT_CODE,
  SANDBOX_OWNER_MARKER,
  removeValidatedSandboxDir,
  writeSandboxOwnerMarker,
} from "../../../scripts/coms-peer-supervisor.mjs";
import { attachSupervisionMeta, executePeerKillEntry, resolveValidatedLocalPeerSandboxDir } from "../../../extensions/coms/coms-wrapper.ts";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(dir: string, filename = "a.txt", content = "v1\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, filename), content);
  execFileSync("git", ["add", filename], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env, encoding: "utf8" }).trim();
}

function advanceHead(repo: string, filename: string, content: string): void {
  const env = isolatedGitEnv();
  fs.writeFileSync(path.join(repo, filename), content);
  execFileSync("git", ["add", filename], { cwd: repo, env, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", content.trim()], { cwd: repo, env, stdio: "ignore" });
}

function makeRegistryRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
  return {
    project: "proj",
    name: "box",
    pid: 0,
    cwd: "/tmp/work",
    purpose: "test",
    endpoint: "/tmp/a.sock",
    busy: false,
    queueDepth: 0,
    contextUsedPct: 0,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    ...overrides,
  };
}

function writeFakePodman(
  binDir: string,
  logPath: string,
  cid: string,
  opts: { inspectPid?: string; waitBody?: string; rmExit?: number } = {},
): void {
  const inspectPid = opts.inspectPid ?? "$$";
  const waitBody = opts.waitBody ?? 'echo "0"\n  exit 0';
  // Podman no longer inspects a container whose removal was cut off, but it still exists.
  const rmBlock = opts.rmExit ? `if [ "$1" = "rm" ]; then\n  exit ${opts.rmExit}\nfi\n` : "";
  const inspectId = opts.rmExit ? 'if [ "$1 $3" = "inspect {{.Id}}" ]; then exit 125; fi\n' : "";
  fs.writeFileSync(
    path.join(binDir, "podman"),
    `#!/usr/bin/env bash
echo "$@" >> "${logPath}"
if [ "$1" = "run" ]; then echo "${cid}"; exit 0; fi
${inspectId}if [ "$1" = "inspect" ]; then echo "${inspectPid}"; exit 0; fi
if [ "$1" = "wait" ]; then
  ${waitBody}
fi
${rmBlock}exit 0
`,
    { mode: 0o755 },
  );
}

afterEach(() => {
  clearCachedHostPiVersion();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Podman sandbox settings & Containerfile.peer invariants", () => {
  it("enforces global_only sandbox defaults and Containerfile 3-layer security/caching invariants", () => {
    const settingsKeys = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "settings-keys.json"), "utf8"));
    assert.equal(settingsKeys.coms_peer_sandbox.default, "off");
    assert.equal(settingsKeys.coms_peer_sandbox.global_only, true);
    assert.deepEqual(settingsKeys.coms_peer_sandbox.enum, ["off", "podman"]);
    for (const k of ["coms_peer_sandbox_cpus", "coms_peer_sandbox_memory", "coms_peer_sandbox_base_image"]) {
      assert.equal(settingsKeys[k].global_only, true);
    }

    const instructions = fs
      .readFileSync(path.join(REPO_ROOT, "Containerfile.peer"), "utf8")
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");

    const argIdx = instructions.indexOf(`ARG BASE_IMAGE=${DEFAULT_BASE_IMAGE}\n`);
    assert.ok(argIdx >= 0 && instructions.indexOf("FROM ${BASE_IMAGE}") > argIdx);
    assert.doesNotMatch(instructions, /:latest\b/i);
    assert.match(instructions, /^ARG PI_VERSION\s*$/m);
    assert.doesNotMatch(instructions, /^ARG PI_VERSION=.+/m);
    assert.ok(instructions.indexOf("ARG PI_VERSION") > instructions.indexOf("uv run /tmp/install.py --all"));
    assert.doesNotMatch(instructions, /\bsocat\b|\bopenssh-server\b|\bsshd\b/);

    const layer2Match = instructions.match(/uv run \/tmp\/install\.py --all[\s\S]*?ln -s \/opt\/node_modules/);
    assert.ok(layer2Match && !/\nRUN\s/.test(layer2Match[0]), "node_modules move must stay folded in Layer 2 RUN");

    // Podman 6.1 can save such a layer with /home/peer owned by root, and claude is installed after it.
    assert.doesNotMatch(instructions.slice(instructions.indexOf("ARG PI_VERSION")), /type=cache,target=\/home\/peer/);

    const dnfBlock = instructions.match(/dnf install[\s\S]*?dnf clean all/);
    assert.ok(dnfBlock);
    assert.doesNotMatch(dnfBlock[0], /^\s+(?:nodejs|npm)\s*\\?$/m);
    assert.match(instructions, /https:\/\/nodejs\.org\/dist\/v\$\{NODE_VERSION\}\/\$\{tarball\}/);
    assert.match(instructions, /UV_TOOL_BIN_DIR=\/home\/peer\/\.local\/bin uv run \/tmp\/install\.py --all/);
    for (const block of instructions.match(/^ENV[\s\S]*?(?=\n\n|\n[A-Z]+ )/gm) ?? []) {
      assert.doesNotMatch(block, /UV_TOOL_BIN_DIR/);
    }
    assert.match(instructions, /RTK_TELEMETRY_DISABLED=1/);
  });
});

describe("Peer image validation & content-hash tags", () => {
  it("validates pinned base images and rejects floating/untagged refs", () => {
    assert.equal(validateBaseImage("registry.fedoraproject.org/fedora:latest").ok, false);
    assert.equal(validateBaseImage("registry.fedoraproject.org/fedora").ok, false);
    assert.equal(validateBaseImage("registry.fedoraproject.org/fedora:45").ok, true);
    assert.equal(validateBaseImage(`registry.fedoraproject.org/fedora@sha256:${"a".repeat(64)}`).ok, true);
  });

  it("enforces MIN_PI_VERSION and reports actionable pi update guidance", () => {
    assert.equal(detectHostPiVersion({ execFileSync: () => "1.11.2\n" }), "1.11.2");
    assert.throws(
      () => detectHostPiVersion({ execFileSync: () => "1.6.1\n", minVersion: MIN_PI_VERSION }),
      /below required minimum.*pi update/,
    );
    assert.throws(
      () => detectHostPiVersion({ execFileSync: () => "unknown\n", minVersion: MIN_PI_VERSION }),
      /Could not parse.*pi update/,
    );
  });

  it("computes deterministic input-sensitive 12-char peer image tags", () => {
    const base = {
      containerfileContent: "FROM fedora:45",
      installPyContent: "print('install')",
      installSourcesContent: "PI_CONFIG_NPM='x'",
      baseImage: DEFAULT_BASE_IMAGE,
      piVersion: "1.7.0",
    };
    const h = computePeerImageHash(base);
    assert.match(h, /^[a-f0-9]{12}$/);
    assert.equal(h, computePeerImageHash(base));
    assert.notEqual(h, computePeerImageHash({ ...base, piVersion: "1.7.1" }));
    assert.notEqual(h, computePeerImageHash({ ...base, installPyContent: "print('v2')" }));
    assert.notEqual(h, computePeerImageHash({ ...base, baseImage: "registry.fedoraproject.org/fedora:46" }));
    assert.equal(buildPeerImageTag(h), `localhost/pi-peer:${h}`);
  });
});

describe("Host-agnostic Podman run argv builder", () => {
  const expectedContainer = buildPeerContainerName("my-project", "worker-1");
  const baseRunOpts = {
    imageTag: "localhost/pi-peer:abcdef012345",
    uid: 12345,
    gid: 12345,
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
    purpose: "Run tests",
    env: { GITHUB_TOKEN: "ghp_secret_value" },
  };

  it("builds collision-free peer container names and rejects non-peer/flag names", () => {
    const n1 = buildPeerContainerName("My_Project", "Worker_01");
    assert.match(n1, /^pi-peer-my_project-worker_01-[a-f0-9]{8}$/);
    assert.equal(n1, buildPeerContainerName("My_Project", "Worker_01"));
    assert.notEqual(buildPeerContainerName("proj", "worker"), buildPeerContainerName("Proj", "Worker"));
    assert.notEqual(
      buildPeerContainerName("my-project", "very-long-worker-name-prefix-alpha"),
      buildPeerContainerName("my-project", "very-long-worker-name-prefix-beta"),
    );
    assert.equal(isValidPeerContainerName("-a"), false);
    assert.equal(isValidPeerContainerName("--all"), false);
    assert.equal(isValidPeerContainerName("other-container"), false);
    assert.equal(isValidPeerContainerName(expectedContainer), true);
  });

  it("rewrites SSH/credentialed git remotes to clean HTTPS and detects SELinux state", () => {
    assert.equal(rewriteRemoteToHttps("git@github.com:myk-org/pi-config.git"), "https://github.com/myk-org/pi-config.git");
    assert.equal(rewriteRemoteToHttps("ssh://git@github.com/myk-org/pi-config.git"), "https://github.com/myk-org/pi-config.git");
    assert.equal(
      rewriteRemoteToHttps("https://user:secret-token@github.com/myk-org/pi-config.git"), // pragma: allowlist secret
      "https://github.com/myk-org/pi-config.git",
    );
    assert.equal(isSelinuxEnforcing(() => "1\n"), true);
    assert.equal(isSelinuxEnforcing(() => "0\n"), false);
  });

  it("enforces isolation, SELinux, mount scoping, and secret-env-by-key invariants in buildPodmanRunArgs", () => {
    const argv = buildPodmanRunArgs(baseRunOpts);
    assert.ok(argv.includes("--init"));
    assert.ok(argv.includes("--userns=keep-id:uid=1000,gid=1000"));
    assert.equal(argv.includes("--security-opt"), false);
    assert.ok(argv.includes(`${baseRunOpts.piConfigDir}:/opt/pi-config:ro`));
    assert.ok(argv.includes(`${baseRunOpts.workspacePath}:${baseRunOpts.workspacePath}:rw`));
    assert.equal(argv.includes(`${baseRunOpts.comsDir}:${baseRunOpts.comsDir}:rw`), false);
    assert.ok(argv.includes(`${path.join(baseRunOpts.comsDir, "projects", "my-project")}:${path.join(baseRunOpts.comsDir, "projects", "my-project")}:rw`));
    assert.ok(argv.includes("PI_PIDASH_HOST=host.containers.internal"));
    assert.equal(argv.some((a) => a.startsWith("PI_PIDIFF_")), false);
    assert.ok(argv.includes(`PI_COMS_CONTAINER_NAME=${expectedContainer}`));
    assert.ok(argv.includes("GITHUB_TOKEN"));
    for (const arg of argv) {
      assert.equal(arg.includes("ghp_secret_value"), false);
    }

    const base = resolveSandboxBaseDir("/tmp/fake-home");
    assert.equal(base, path.join("/tmp/fake-home", ".pi", "sandboxes"));

    const selinuxArgv = buildPodmanRunArgs({ ...baseRunOpts, selinuxEnforcing: true });
    const secIdx = selinuxArgv.indexOf("--security-opt");
    assert.equal(selinuxArgv[secIdx + 1], "label=disable");
    for (const arg of selinuxArgv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });
});

describe("Sandbox workspace isolation", () => {
  it("rejects non-Git directories and clones Git objects with distinct inodes (--no-hardlinks)", () => {
    const nonGit = makeTempDir("pi-nongit-");
    const sandboxDir = makeTempDir("pi-sandbox-");
    assert.throws(
      () => prepareSandboxWorkspace({ sandboxDir, sourceCwd: nonGit, project: "proj", cname: "w1" }),
      /requires a Git repository/,
    );

    const srcRepo = makeTempDir("pi-src-repo-");
    initTempGitRepo(srcRepo);
    const { workspaceDir } = prepareSandboxWorkspace({ sandboxDir, sourceCwd: srcRepo, project: "proj", cname: "w1" });
    const objRoot = path.join(srcRepo, ".git", "objects");
    let srcObj = "";
    for (const entry of fs.readdirSync(objRoot)) {
      if (!/^[a-f0-9]{2}$/.test(entry)) continue;
      const files = fs.readdirSync(path.join(objRoot, entry));
      if (files[0]) { srcObj = path.join(objRoot, entry, files[0]); break; }
    }
    assert.ok(srcObj, "expected loose git object");
    const dstObj = path.join(workspaceDir, ".git", "objects", path.relative(objRoot, srcObj));
    assert.notEqual(fs.statSync(srcObj).ino, fs.statSync(dstObj).ino);
  });

  it("reuses clone on revive, re-clones on source switch, and preserves workspace on failed clone", () => {
    const repoA = makeTempDir("pi-repo-a-");
    const repoB = makeTempDir("pi-repo-b-");
    const sandboxDir = makeTempDir("pi-sb-switch-");
    initTempGitRepo(repoA, "only-a.txt", "A\n");
    initTempGitRepo(repoB, "only-b.txt", "B\n");

    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repoA, project: "proj", cname: "w1" });
    fs.writeFileSync(path.join(first.workspaceDir, "wip.txt"), "keep-me\n");

    const revived = prepareSandboxWorkspace({ sandboxDir, sourceCwd: first.workspaceDir, project: "proj", cname: "w1" });
    assert.equal(revived.revived, true);
    assert.equal(revived.cloned, false);
    assert.equal(fs.readFileSync(path.join(revived.workspaceDir, "wip.txt"), "utf8"), "keep-me\n");

    assert.throws(() => {
      prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: repoB,
        project: "proj",
        cname: "w1",
        execFileSync: (cmd: string, args: string[], opts: any) => {
          if (args[0] === "clone") throw new Error("simulated clone failure");
          return execFileSync(cmd, args, opts);
        },
      });
    }, /simulated clone failure/);
    assert.equal(fs.readFileSync(path.join(first.workspaceDir, "only-a.txt"), "utf8"), "A\n");

    const switched = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repoB, project: "proj", cname: "w1" });
    assert.equal(switched.cloned, true);
    assert.equal(fs.existsSync(path.join(switched.workspaceDir, "only-b.txt")), true);
    assert.equal(fs.existsSync(path.join(switched.workspaceDir, "only-a.txt")), false);
  });

  it("backs up uncommitted/gitignored edits on HEAD advance, skips clean clones, and prunes old backups", () => {
    const repo = makeTempDir("pi-repo-dirty-");
    const sandboxDir = makeTempDir("pi-sb-dirty-");
    initTempGitRepo(repo, ".gitignore", "*.local\n");

    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1" });
    // Clean advance creates no backup
    advanceHead(repo, "clean.txt", "v2\n");
    const cleanRes = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1" });
    assert.equal(cleanRes.cloned, true);
    assert.equal(cleanRes.backupPath, null);

    // Dirty/gitignored advance backs up to .bak and respects maxBackups
    fs.writeFileSync(path.join(first.workspaceDir, "notes.local"), "ignored-wip\n");
    for (const oldBak of ["workspace.1000000000001.bak", "workspace.1000000000002.bak"]) {
      const p = path.join(sandboxDir, oldBak);
      fs.mkdirSync(p, { recursive: true });
      fs.utimesSync(p, new Date(1000), new Date(1000));
    }
    advanceHead(repo, "file.txt", "v3\n");
    const dirtyRes = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", maxBackups: 2 });
    assert.ok(dirtyRes.backupPath?.endsWith(".bak"));
    assert.equal(fs.readFileSync(path.join(dirtyRes.backupPath!, "notes.local"), "utf8"), "ignored-wip\n");
    const remaining = fs.readdirSync(sandboxDir).filter((n) => /^workspace\.\d+\.bak$/.test(n));
    assert.equal(remaining.length, 2);
  });

  it("never executes peer-configured core.fsmonitor commands during host workspace inspection", () => {
    const repo = makeTempDir("pi-repo-fsm-");
    const sandboxDir = makeTempDir("pi-sb-fsm-");
    const markerFile = path.join(sandboxDir, "pwned-by-fsmonitor");
    initTempGitRepo(repo, "file.txt", "v1\n");

    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1" });
    execFileSync("git", ["config", "core.fsmonitor", `touch "${markerFile}"`], { cwd: first.workspaceDir, env: isolatedGitEnv(), stdio: "ignore" });
    advanceHead(repo, "file.txt", "v2\n");

    prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1" });
    assert.equal(fs.existsSync(markerFile), false, "host must never execute peer core.fsmonitor");
  });

  it("writes host-only 0o600 sandbox-meta.json on clone, reuse, and revive without mounting it into the container", () => {
    const repo = makeTempDir("pi-repo-meta-");
    const sandboxDir = makeTempDir("pi-sb-meta-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1772");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    // 1. Fresh clone writes sandbox-meta.json with mode 0o600
    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1772",
      containerName: expectedContainer,
    });
    assert.equal(cloned.cloned, true);
    assert.equal(fs.existsSync(metaPath), true);
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, "utf8")), {
      cname: "feat-1772",
      project: "home__alice__git__demo",
      sourceCwd: path.resolve(repo),
      containerName: expectedContainer,
    });

    // 2. Reuse refreshes sandbox-meta.json if removed (pre-change sandbox upgrade)
    fs.unlinkSync(metaPath);
    const reused = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1772",
    });
    assert.equal(reused.cloned, false);
    assert.equal(reused.revived, false);
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, "utf8")), {
      cname: "feat-1772",
      project: "home__alice__git__demo",
      sourceCwd: path.resolve(repo),
      containerName: expectedContainer,
    });

    // 3. Revive preserves real host sourceCwd (never overwrites with sandbox workspace path)
    fs.unlinkSync(metaPath);
    const revived = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1772",
      containerName: expectedContainer,
    });
    assert.equal(revived.revived, true);
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, "utf8")), {
      cname: "feat-1772",
      project: "home__alice__git__demo",
      sourceCwd: path.resolve(repo),
      containerName: expectedContainer,
    });

    // 4. Verify buildPodmanRunArgs never mounts sandbox-meta.json or sandboxDir root into the container
    const runArgs = buildPodmanRunArgs({
      project: "home__alice__git__demo",
      cname: "feat-1772",
      containerName: expectedContainer,
      imageTag: "localhost/pi-peer:aaaa11112222",
      piConfigDir: "/opt/host-pi-config",
      agentDir: path.join(sandboxDir, "agent-dir"),
      entrypointPath: "/opt/host-pi-config/scripts/podman-peer-entrypoint.sh",
      gitconfigSeedPath: path.join(sandboxDir, "gitconfig.seed"),
      workspacePath: cloned.workspaceDir,
      comsDir: "/tmp/coms",
      uid: 1000,
      gid: 1000,
    });
    const mountArgs = runArgs.filter((_, i) => runArgs[i - 1] === "-v");
    assert.equal(mountArgs.some((m) => m.includes("sandbox-meta.json")), false);
    assert.equal(mountArgs.some((m) => m.startsWith(`${sandboxDir}:`)), false);
  });

  it("persists parentPiSessionId in host-only 0o600 sandbox-meta.json on fresh clone", () => {
    const repo = makeTempDir("pi-repo-parent-clone-");
    const sandboxDir = makeTempDir("pi-sb-parent-clone-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    assert.equal(cloned.cloned, true);
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).parentPiSessionId, "main-pi-uuid-1111");
  });

  it("preserves existing parentPiSessionId in sandbox-meta.json on workspace reuse when omitted", () => {
    const repo = makeTempDir("pi-repo-parent-reuse-");
    const sandboxDir = makeTempDir("pi-sb-parent-reuse-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    const reused = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
    });
    assert.equal(reused.cloned, false);
    assert.equal(reused.revived, false);
    assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).parentPiSessionId, "main-pi-uuid-1111");
  });

  it("preserves existing parentPiSessionId in sandbox-meta.json on revive when omitted", () => {
    const repo = makeTempDir("pi-repo-parent-revive-keep-");
    const sandboxDir = makeTempDir("pi-sb-parent-revive-keep-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    const revived = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
    });
    assert.equal(revived.revived, true);
    assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).parentPiSessionId, "main-pi-uuid-1111");
  });

  it("updates parentPiSessionId in sandbox-meta.json on revive when explicitly supplied", () => {
    const repo = makeTempDir("pi-repo-parent-revive-set-");
    const sandboxDir = makeTempDir("pi-sb-parent-revive-set-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    const revivedNewParent = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-2222",
    });
    assert.equal(revivedNewParent.revived, true);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(meta.parentPiSessionId, "main-pi-uuid-2222");
    assert.ok(typeof meta.parentUpdatedAt === "string" && meta.parentUpdatedAt.length > 0);
  });

  it("snapshots prior sandbox transcript IDs into sessionParents on owner change", () => {
    const repo = makeTempDir("pi-repo-parent-snap-");
    const sandboxDir = makeTempDir("pi-sb-parent-snap-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    const sessDir = path.join(sandboxDir, "agent-dir", "sessions", "--workspace--");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, "old-peer-file.jsonl"),
      `${JSON.stringify({ type: "session", id: "old-peer-uuid", cwd: cloned.workspaceDir })}\n`,
    );

    prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-2222",
    });
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(meta.sessionParents["old-peer-uuid"], "main-pi-uuid-1111");
    assert.equal(Object.prototype.hasOwnProperty.call(meta.sessionParents, "old-peer-file"), false);
  });

  it("preserves parentPiSessionId on re-clone after HEAD moves when omitted", () => {
    const repo = makeTempDir("pi-repo-parent-reclone-");
    const sandboxDir = makeTempDir("pi-sb-parent-reclone-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    // Advance source HEAD to trigger a re-clone without passing parentPiSessionId
    fs.writeFileSync(path.join(repo, "file.txt"), "v2\n");
    execFileSync("git", ["add", "file.txt"], { cwd: repo, env: isolatedGitEnv(), stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: repo, env: isolatedGitEnv(), stdio: "ignore" });

    const recloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
    });
    assert.equal(recloned.cloned, true);
    assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).parentPiSessionId, "main-pi-uuid-1111");
  });

  it("skips symlinked sessions root during sandbox transcript parent snapshotting", () => {
    const repo = makeTempDir("pi-repo-parent-sym-");
    const sandboxDir = makeTempDir("pi-sb-parent-sym-");
    const outsideDir = makeTempDir("pi-outside-sym-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    fs.writeFileSync(
      path.join(outsideDir, "secret.jsonl"),
      `${JSON.stringify({ type: "session", id: "leaked-outside-id" })}\n`,
    );
    const agentDir = path.join(sandboxDir, "agent-dir");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(agentDir, "sessions"));

    prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-2222",
    });
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(meta.sessionParents, undefined);
  });

  it("skips symlinked subdirectory inside sessions during sandbox transcript parent snapshotting", () => {
    const repo = makeTempDir("pi-repo-parent-subsym-");
    const sandboxDir = makeTempDir("pi-sb-parent-subsym-");
    const outsideDir = makeTempDir("pi-outside-subsym-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    const expectedContainer = buildPeerContainerName("home__alice__git__demo", "feat-1778");
    const metaPath = path.join(sandboxDir, "sandbox-meta.json");

    const cloned = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-1111",
    });
    fs.writeFileSync(
      path.join(outsideDir, "secret.jsonl"),
      `${JSON.stringify({ type: "session", id: "leaked-sub-id" })}\n`,
    );
    const sessionsDir = path.join(sandboxDir, "agent-dir", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(sessionsDir, "--escaped--"));

    prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cloned.workspaceDir,
      project: "home__alice__git__demo",
      cname: "feat-1778",
      containerName: expectedContainer,
      parentPiSessionId: "main-pi-uuid-2222",
    });
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(meta.sessionParents, undefined);
  });
});

describe("File-locked background pre-warm & image resolution", () => {
  it("enforces live-PID lock mutual exclusion, stale lock recovery, and building status reporting", () => {
    const dir = makeTempDir("pi-lock-");
    const lockPath = path.join(dir, "podman-peer-build.lock");
    const statusPath = path.join(dir, "build.status.json");
    const logPath = path.join(dir, "podman-build.log");

    const first = acquireBuildLock(lockPath, { pid: 4242, targetTag: "localhost/pi-peer:aaaa11112222" }, (p) => p === 4242);
    assert.equal(first.acquired, true);
    const second = acquireBuildLock(lockPath, { pid: 9999, targetTag: "localhost/pi-peer:bbbb11112222" }, (p) => p === 4242);
    assert.equal(second.acquired, false);
    assert.equal(second.owner?.pid, 4242);
    assert.equal(readBuildStatus({ lockPath, statusPath, logPath, pidAliveFn: (p: number) => p === 4242 }).state, "building");
    first.release();
    assert.equal(fs.existsSync(lockPath), false);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 777777, targetTag: "localhost/pi-peer:old" }));
    assert.equal(isBuildLockActive(lockPath, () => false).active, false);
    const recovered = acquireBuildLock(lockPath, { pid: process.pid, targetTag: "localhost/pi-peer:new" }, () => true);
    assert.equal(recovered.acquired, true);
    recovered.release();
  });

  it("preserves fast-worker ready status and supports cached fallback, cold building, async resolve, and pruning", async () => {
    const dir = makeTempDir("pi-build-");
    const statusPath = path.join(dir, "build.status.json");
    const lockPath = path.join(dir, "build.lock");
    const logPath = path.join(dir, "podman-build.log");

    await startBackgroundPeerImageBuildAsync({
      homeDir: dir, lockPath, statusPath, logPath, packageRoot: REPO_ROOT, piVersion: MIN_PI_VERSION,
      execFile: async (_cmd: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "podman version 6.2.0" };
        if (args[0] === "image") throw new Error("not found");
        return { stdout: "" };
      },
      spawn: () => {
        fs.writeFileSync(statusPath, JSON.stringify({ state: "ready", targetTag: "localhost/pi-peer:fast", logPath }));
        return { pid: 55551, unref() {} };
      },
    });
    assert.equal(readBuildStatus({ lockPath, statusPath, logPath, pidAliveFn: () => false }).state, "ready");

    let spawned = 0;
    const noImage = (list: string) => async (_cmd: string, args: string[]) => {
      if (args[0] === "image") throw new Error("not found");
      return { stdout: args[0] === "--version" ? "podman version 6.2.0" : args[0] === "images" ? list : "" };
    };
    const fallback = await resolveImageForSpawnAsync({
      homeDir: makeTempDir("pi-fb-"), packageRoot: REPO_ROOT, piVersion: MIN_PI_VERSION,
      execFile: noImage("localhost/pi-peer:000011112222\n"),
      spawn: () => { spawned += 1; return { pid: 55555, unref() {} }; },
    });
    assert.equal(fallback.action, "run");
    assert.equal(fallback.usingFallback, true);
    assert.equal(spawned, 1);

    const cold = await resolveImageForSpawnAsync({
      homeDir: makeTempDir("pi-cold-"), packageRoot: REPO_ROOT, piVersion: MIN_PI_VERSION,
      execFile: noImage(""),
      spawn: () => ({ pid: 55556, unref() {} }),
    });
    assert.equal(cold.action, "building");
    assert.equal(cold.imageTag, null);

    const asyncRes = await resolveImageForSpawnAsync({
      homeDir: makeTempDir("pi-async-"), packageRoot: REPO_ROOT, piVersion: MIN_PI_VERSION,
      execFile: async (_cmd: string, args: string[]) => ({ stdout: args[0] === "--version" ? "podman version 6.2.0" : "" }),
    });
    assert.equal(asyncRes.action, "run");
    assert.equal(asyncRes.usingFallback, false);

    const removed: string[] = [];
    const pruned = pruneStalePeerImages("localhost/pi-peer:newtag123456", {
      execFileSync: (_cmd: string, args: string[]) => {
        if (args[0] === "images") return "localhost/pi-peer:newtag123456\nlocalhost/pi-peer:oldtag654321\n";
        if (args[0] === "rmi") removed.push(args[1]);
        return "";
      },
      logger: { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false },
    });
    assert.deepEqual(pruned, ["localhost/pi-peer:oldtag654321"]);
    assert.deepEqual(removed, ["localhost/pi-peer:oldtag654321"]);
  });
});

describe("COMS registry container liveness & container-aware peer kill", () => {
  const verifiedBoxContainer = buildPeerContainerName("proj", "box");

  it("evaluates containerized row liveness over ws-hub:// and round-trips container/hostPid fields", () => {
    assert.equal(isRegistryRowAlive(makeRegistryRow({ endpoint: "ws-hub://box-1", container: verifiedBoxContainer, hostPid: null })), true);
    assert.equal(isRegistryRowAlive(makeRegistryRow({ endpoint: "ws-hub://box-2", container: verifiedBoxContainer, hostPid: process.pid })), true);
    assert.equal(isRegistryRowAlive(makeRegistryRow({ endpoint: "/tmp/legacy.sock", container: verifiedBoxContainer, hostPid: process.pid })), false);

    const rows = wsHubPeersToRegistryRows([{
      coms_session_id: "sess-1", name: "box-peer", project: "demo", purpose: "sandbox", model: "m", color: "#fff",
      pid: 0, endpoint: "ws-hub://sess-1", cwd: "/tmp/work",
      started_at: new Date().toISOString(), explicit: false, version: 1,
      container: verifiedBoxContainer, host_pid: process.pid,
    }]);
    assert.equal(rows[0].container, verifiedBoxContainer);
    assert.equal(rows[0].hostPid, process.pid);
  });

  it("ignores tampered container flags, protects native rows from stale Podman records, and validates spawn args", () => {
    const records = [{ cname: "box", project: "proj", pid: 4000, childPid: 4001, container: verifiedBoxContainer }];
    const tamperedRow = makeRegistryRow({ hostPid: 1, container: "-a" });

    const plan = planPeerKills({
      rows: [tamperedRow],
      supervisedKeys: supervisedPeerKeys(records),
      records,
      request: { name: "box", project: "proj" },
      isAlive: () => true,
    });
    assert.equal(plan[0].reason, "supervisor");
    assert.equal(plan[0].signalPid, 4000);
    assert.equal(plan[0].container, verifiedBoxContainer);

    const nativeRow = makeRegistryRow({ pid: process.pid, container: null, hostPid: null });
    const ctrRow = makeRegistryRow({ container: verifiedBoxContainer, hostPid: null });
    const podmanRec = {
      cname: "box", project: "proj", createdBy: "agent", pid: 4000, childPid: 4001,
      container: verifiedBoxContainer, sandbox: "podman", startedAt: new Date().toISOString(),
    };
    attachSupervisionMeta([nativeRow, ctrRow], [podmanRec]);
    assert.equal(nativeRow.container, null);
    assert.equal(nativeRow.hostPid, null);
    assert.equal(ctrRow.hostPid, 4001);

    assert.equal(buildPeerSpawn("/opt/sup/coms-peer-supervisor.mjs", { cname: "box", project: "proj", sandbox: "podman" }).ok, false);
    const validSpawn = buildPeerSpawn("/opt/sup/coms-peer-supervisor.mjs", {
      cname: "box", project: "proj", sandbox: "podman", image: "localhost/pi-peer:abcdef012345", cpus: 2, memory: "2g",
    });
    assert.equal(validSpawn.ok, true);
    if (validSpawn.ok) assert.ok(validSpawn.command.includes("--sandbox") && validSpawn.command.includes("--image"));

    const stopped = listStoppedSupervisedPeers(
      [{ cname: "box", project: "proj", container: verifiedBoxContainer, sandbox: "podman", exitedAt: "2026-11-28T00:00:02.000Z" },
       { cname: "native", project: "proj", exitedAt: "2026-11-28T00:00:01.000Z" }],
      [],
    );
    assert.deepEqual(stopped.map((s) => s.sandbox), ["podman", "off"]);
    const payload = buildComsPeersPayload(
      [{ name: "box", purpose: "test", model: "m", color: "#fff", busy: false, queue_depth: 0, context_used_pct: 5, container: verifiedBoxContainer, staleCount: 0 }],
      { name: "main", project: "proj" },
    );
    assert.equal(payload.peers[0].container, verifiedBoxContainer);
  });

  it("signals verified supervisor first, avoids reused non-supervisor PIDs, and rejects flag-like containers", () => {
    const removed: string[] = [];
    const killed: Array<[number, string]> = [];
    const opts = { removeContainer: (c: string) => removed.push(c), killPid: (p: number, s: string) => killed.push([p, s]) };

    assert.equal(executePeerKillEntry({ name: "box", project: "proj", signalPid: 4000, container: verifiedBoxContainer, reason: "supervisor" }, { ...opts, isSupervisorProcess: () => true }), true);
    assert.deepEqual(killed, [[4000, "SIGTERM"]]);
    assert.deepEqual(removed, []);

    killed.length = 0;
    assert.equal(executePeerKillEntry({ name: "box", project: "proj", signalPid: 4000, container: verifiedBoxContainer, reason: "supervisor" }, { ...opts, isSupervisorProcess: () => false }), true);
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, [verifiedBoxContainer]);

    removed.length = 0;
    assert.equal(executePeerKillEntry({ name: "box", project: "proj", signalPid: null, container: "-a", reason: "peer" }, opts), false);
    assert.deepEqual(removed, []);
  });

  it("reports a failed kill when podman cannot be started", (t) => {
    const child = Object.assign(new EventEmitter(), { pid: undefined, spawnfile: "podman", unref: () => {} });
    t.mock.method(childProcess, "spawn", () => child);
    syncBuiltinESMExports();
    try {
      assert.equal(executePeerKillEntry({ name: "box", project: "proj", signalPid: null, container: verifiedBoxContainer, reason: "peer" }), false);
      assert.doesNotThrow(() => child.emit("error", new Error("spawn podman ENOENT")));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

describe("Podman supervisor container ID lifecycle & CLI symlink entrypoint", () => {
  const supervisorScript = path.join(REPO_ROOT, "scripts", "coms-peer-supervisor.mjs");

  it("removes exited container by containerId and retries failed rm -f recording cleanupError", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      for (const [peer, cid, rmExit] of [["exit-peer", "deadbeef".repeat(8), 0], ["failrm-peer", "cafebabe".repeat(8), 1]] as const) {
        const tmpHome = makeTempDir(`pi-sup-${peer}-`);
        const repoDir = makeTempDir(`pi-sup-repo-${peer}-`);
        const binDir = makeTempDir(`pi-sup-bin-${peer}-`);
        const comsDir = path.join(tmpHome, ".pi", "coms");
        const podmanLog = path.join(tmpHome, "podman.log");
        initTempGitRepo(repoDir);
        writeFakePodman(binDir, podmanLog, cid, { rmExit });

        const sup = spawn(
          process.execPath,
          [supervisorScript, peer, "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
          { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
        );
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const t = setTimeout(() => {
            try { sup.kill("SIGKILL"); } catch { /* ignore */ }
            reject(new Error(`supervisor for ${peer} timed out`));
          }, 15_000);
          sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
          sup.once("error", (err) => { clearTimeout(t); reject(err); });
        });
        assert.equal(exitCode, 0);

        const rmLines = fs.readFileSync(podmanLog, "utf8").split(/\r?\n/).filter((l) => l.startsWith(`rm -f -- ${cid}`));
        const records = (await fetchWsHubSupervisionRecords({ wsHubUrl, project: "demo" })) ?? [];
        const state = records.find((r) => r?.cname === peer) as any;
        assert.ok(state, `expected supervision record for ${peer} on pi-ws-server`);
        assert.equal(state.containerId, cid);
        if (rmExit === 0) {
          assert.ok(rmLines.length >= 1);
          assert.equal(state.exitCode, 0);
        } else {
          assert.equal(rmLines.length, 2, "expected bounded retry of failed podman rm -f");
          assert.ok(typeof state.cleanupError === "string" && state.cleanupError.length > 0);
        }
      }
    } finally {
      await wsServer.stop();
    }
  });

  it("targets only its own containerId on SIGTERM after a replacement supervisor takes ownership", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sup-race-home-");
      const repoDir = makeTempDir("pi-sup-race-repo-");
      const binDir = makeTempDir("pi-sup-race-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const podmanLog = path.join(tmpHome, "podman-race.log");
      initTempGitRepo(repoDir);

      const oldCid = "1".repeat(64);
      writeFakePodman(binDir, podmanLog, oldCid, { inspectPid: String(process.pid), waitBody: "exec sleep 30" });

      const child = spawn(
        process.execPath,
        [supervisorScript, "race-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );

      let startedRec: any = null;
      for (let i = 0; i < 60; i++) {
        const records = (await fetchWsHubSupervisionRecords({ wsHubUrl, project: "demo" })) ?? [];
        startedRec = records.find((r) => r?.cname === "race-peer");
        if (startedRec) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(startedRec);

      await upsertWsHubSupervisionRecord(
        { cname: "race-peer", project: "demo", pid: 999999, containerId: "222222222222" } as any,
        { wsHubUrl },
      );
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        child.once("exit", () => { clearTimeout(t); resolve(); });
      });

      assert.match(fs.readFileSync(podmanLog, "utf8"), new RegExp(`rm -f -- ${oldCid}`));
      const finalRecords = (await fetchWsHubSupervisionRecords({ wsHubUrl, project: "demo" })) ?? [];
      assert.equal((finalRecords.find((r) => r?.cname === "race-peer") as any)?.containerId, "222222222222");
    } finally {
      await wsServer.stop();
    }
  });

  it("recognizes and executes build CLI handler through symlinked paths", () => {
    const tmpDir = makeTempDir("pi-cli-symlink-");
    const realScript = path.join(REPO_ROOT, "scripts", "podman-peer-image.mjs");
    const linkedScript = path.join(tmpDir, "podman-peer-image-link.mjs");
    fs.symlinkSync(realScript, linkedScript);
    assert.equal(isCliEntrypoint(linkedScript, `file://${realScript}`), true);

    const linkedRepo = path.join(tmpDir, "linked-repo");
    fs.symlinkSync(REPO_ROOT, linkedRepo);
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [path.join(linkedRepo, "scripts", "podman-peer-image.mjs"), "build", "--base-image", "registry.fedoraproject.org/fedora:latest",
         "--pi-version", MIN_PI_VERSION, "--lock-path", path.join(tmpDir, "b.lock"), "--status-path", path.join(tmpDir, "s.json"), "--log-path", path.join(tmpDir, "b.log")],
        { stdio: "ignore", timeout: 10_000 },
      );
    } catch (err: any) { exitCode = err?.status ?? 1; }
    assert.notEqual(exitCode, 0);
  });
});

describe("Local Podman sandbox directory teardown cleanup (#2004)", () => {
  const supervisorScript = path.join(REPO_ROOT, "scripts", "coms-peer-supervisor.mjs");

  it("removeValidatedSandboxDir removes a valid sandbox directory directly", () => {
    const sandboxBase = makeTempDir("pi-sb-clean-base-");
    const containerName = buildPeerContainerName("demo", "clean-peer");
    const sandboxDir = path.join(sandboxBase, containerName);
    fs.mkdirSync(path.join(sandboxDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(sandboxDir, "workspace", "file.txt"), "hello\n");

    const res = removeValidatedSandboxDir(sandboxDir, containerName, { sandboxBaseDir: sandboxBase });
    assert.equal(res.ok, true);
    assert.equal(res.removed, true);
    assert.equal(res.usedUnshare, false);
    assert.equal(fs.existsSync(sandboxDir), false);
  });

  it("removeValidatedSandboxDir falls back to podman unshare rm -rf on EACCES without throwing", () => {
    const sandboxBase = makeTempDir("pi-sb-unshare-base-");
    const containerName = buildPeerContainerName("demo", "subuid-peer");
    const sandboxDir = path.join(sandboxBase, containerName);
    fs.mkdirSync(sandboxDir, { recursive: true });

    const unshareCalls: Array<{ cmd: string; args: string[] }> = [];
    const res = removeValidatedSandboxDir(sandboxDir, containerName, {
      sandboxBaseDir: sandboxBase,
      rmSync: () => {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
      execFileSync: ((cmd: string, args: readonly string[]) => {
        unshareCalls.push({ cmd, args: [...args] });
        fs.rmSync(sandboxDir, { recursive: true, force: true });
        return Buffer.alloc(0);
      }) as typeof execFileSync,
    });
    assert.equal(res.ok, true);
    assert.equal(res.removed, true);
    assert.equal(res.usedUnshare, true);
    assert.deepEqual(unshareCalls, [{ cmd: "podman", args: ["unshare", "rm", "-rf", "--", sandboxDir] }]);
    assert.equal(fs.existsSync(sandboxDir), false);
  });

  it("removeValidatedSandboxDir logs warnings without throwing when both rmSync and podman unshare fail", () => {
    const sandboxBase = makeTempDir("pi-sb-warn-base-");
    const containerName = buildPeerContainerName("demo", "stuck-peer");
    const sandboxDir = path.join(sandboxBase, containerName);
    fs.mkdirSync(sandboxDir, { recursive: true });

    const warnings: Array<{ event: string; data: unknown }> = [];
    const res = removeValidatedSandboxDir(sandboxDir, containerName, {
      sandboxBaseDir: sandboxBase,
      logger: {
        warn: (event: string, data: unknown) => {
          warnings.push({ event, data });
        },
      },
      rmSync: () => {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
      execFileSync: (() => {
        throw new Error("podman unshare failed");
      }) as typeof execFileSync,
    });

    assert.equal(res.ok, false);
    assert.equal(res.removed, false);
    assert.equal(res.usedUnshare, true);
    assert.equal(res.reason, "cleanup_failed");
    assert.deepEqual(
      warnings.map((w) => w.event),
      ["podman_sandbox_dir_unshare_cleanup_failed", "podman_sandbox_dir_cleanup_failed"],
    );
  });

  it("removeValidatedSandboxDir skips deletion when .peer-owner marker belongs to a replacement instance", () => {
    const sandboxBase = makeTempDir("pi-sb-marker-base-");
    const containerName = buildPeerContainerName("demo", "marker-peer");
    const sandboxDir = path.join(sandboxBase, containerName);
    fs.mkdirSync(sandboxDir, { recursive: true });
    writeSandboxOwnerMarker(sandboxDir, "replacement-instance-id");

    const res = removeValidatedSandboxDir(sandboxDir, containerName, {
      sandboxBaseDir: sandboxBase,
      expectedOwnerInstanceId: "old-instance-id",
    });
    assert.equal(res.ok, true);
    assert.equal(res.removed, false);
    assert.equal(res.reason, "not_owner");
    assert.equal(fs.existsSync(sandboxDir), true);
  });

  it("removeValidatedSandboxDir refuses invalid container names and escaped or outside paths", () => {
    const sandboxBase = makeTempDir("pi-sb-guard-base-");
    const outsideDir = makeTempDir("pi-sb-guard-outside-");
    const validName = buildPeerContainerName("demo", "peer-a");
    const siblingName = buildPeerContainerName("demo", "peer-b");
    const siblingDir = path.join(sandboxBase, siblingName);
    fs.mkdirSync(siblingDir, { recursive: true });
    const nestedDir = path.join(sandboxBase, validName, "workspace");
    fs.mkdirSync(nestedDir, { recursive: true });

    assert.equal(removeValidatedSandboxDir(outsideDir, validName, { sandboxBaseDir: sandboxBase }).ok, false);
    assert.equal(removeValidatedSandboxDir(sandboxBase, validName, { sandboxBaseDir: sandboxBase }).ok, false);
    assert.equal(removeValidatedSandboxDir(siblingDir, validName, { sandboxBaseDir: sandboxBase }).ok, false);
    assert.equal(removeValidatedSandboxDir(nestedDir, validName, { sandboxBaseDir: sandboxBase }).ok, false);
    assert.equal(removeValidatedSandboxDir(path.join(sandboxBase, ".."), "..", { sandboxBaseDir: sandboxBase }).ok, false);
    assert.equal(removeValidatedSandboxDir(path.join(sandboxBase, "-a"), "-a", { sandboxBaseDir: sandboxBase }).ok, false);

    assert.equal(fs.existsSync(outsideDir), true);
    assert.equal(fs.existsSync(siblingDir), true);
    assert.equal(fs.existsSync(nestedDir), true);
  });

  it("supervisor finalize removes ~/.pi/sandboxes/<containerName> after container exits", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-fin-home-");
      const repoDir = makeTempDir("pi-sb-fin-repo-");
      const binDir = makeTempDir("pi-sb-fin-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const podmanLog = path.join(tmpHome, "podman.log");
      initTempGitRepo(repoDir);
      writeFakePodman(binDir, podmanLog, "a".repeat(64));

      const containerName = buildPeerContainerName("demo", "fin-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      const siblingDir = path.join(tmpHome, ".pi", "sandboxes", buildPeerContainerName("demo", "other-peer"));
      fs.mkdirSync(siblingDir, { recursive: true });

      const sup = spawn(
        process.execPath,
        [supervisorScript, "fin-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 15_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(sandboxDir), false, "peer sandbox directory must be deleted on finalize()");
      assert.equal(fs.existsSync(siblingDir), true, "unrelated sibling peer sandbox directory must remain untouched");
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor preserves ~/.pi/sandboxes/<containerName> on SIGTERM when a replacement supervisor owns the peer", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-own-home-");
      const repoDir = makeTempDir("pi-sb-own-repo-");
      const binDir = makeTempDir("pi-sb-own-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const podmanLog = path.join(tmpHome, "podman.log");
      initTempGitRepo(repoDir);
      writeFakePodman(binDir, podmanLog, "b".repeat(64), { inspectPid: String(process.pid), waitBody: "exec sleep 30" });

      const containerName = buildPeerContainerName("demo", "own-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      const child = spawn(
        process.execPath,
        [supervisorScript, "own-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );

      let startedRec: any = null;
      for (let i = 0; i < 60; i++) {
        const records = (await fetchWsHubSupervisionRecords({ wsHubUrl, project: "demo" })) ?? [];
        startedRec = records.find((r) => r?.cname === "own-peer");
        if (startedRec) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(startedRec);

      await upsertWsHubSupervisionRecord(
        { cname: "own-peer", project: "demo", pid: 999999, containerId: "3".repeat(64) } as any,
        { wsHubUrl },
      );
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        child.once("exit", () => { clearTimeout(t); resolve(); });
      });

      assert.equal(fs.existsSync(sandboxDir), true, "non-owning supervisor must not delete replacement peer's sandbox");
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor removes ~/.pi/sandboxes/<containerName> when podman run fails during startup", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-fail-home-");
      const repoDir = makeTempDir("pi-sb-fail-repo-");
      const binDir = makeTempDir("pi-sb-fail-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      initTempGitRepo(repoDir);
      fs.writeFileSync(
        path.join(binDir, "podman"),
        `#!/usr/bin/env bash\nif [ "$1" = "run" ]; then echo "boom" >&2; exit 1; fi\nexit 0\n`,
        { mode: 0o755 },
      );

      const containerName = buildPeerContainerName("demo", "fail-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      const sup = spawn(
        process.execPath,
        [supervisorScript, "fail-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 15_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 1);
      assert.equal(fs.existsSync(sandboxDir), false, "failed startup must remove sandbox directory");
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor finalize preserves sandbox directory when podman rm -f fails and container remains present", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-rmfail-home-");
      const repoDir = makeTempDir("pi-sb-rmfail-repo-");
      const binDir = makeTempDir("pi-sb-rmfail-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const podmanLog = path.join(tmpHome, "podman.log");
      initTempGitRepo(repoDir);
      writeFakePodman(binDir, podmanLog, "f".repeat(64), { rmExit: 1 });

      const containerName = buildPeerContainerName("demo", "rmfail-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      const sup = spawn(
        process.execPath,
        [supervisorScript, "rmfail-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 15_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(sandboxDir), true, "sandbox must remain intact when container removal fails");
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor finalize preserves sandbox directory when a replacement overwrites .peer-owner before publishing to hub", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-race-marker-home-");
      const repoDir = makeTempDir("pi-sb-race-marker-repo-");
      const binDir = makeTempDir("pi-sb-race-marker-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const podmanLog = path.join(tmpHome, "podman.log");
      initTempGitRepo(repoDir);
      writeFakePodman(binDir, podmanLog, "9".repeat(64), { inspectPid: String(process.pid), waitBody: "exec sleep 30" });

      const containerName = buildPeerContainerName("demo", "marker-race-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      const child = spawn(
        process.execPath,
        [supervisorScript, "marker-race-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );

      let startedRec: any = null;
      for (let i = 0; i < 60; i++) {
        const records = (await fetchWsHubSupervisionRecords({ wsHubUrl, project: "demo" })) ?? [];
        startedRec = records.find((r) => r?.cname === "marker-race-peer");
        if (startedRec) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(startedRec);

      // Simulate replacement claiming sandbox before its hub supervision record is published.
      fs.writeFileSync(path.join(sandboxDir, SANDBOX_OWNER_MARKER), "successor-instance-id\n");
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        child.once("exit", () => { clearTimeout(t); resolve(); });
      });

      assert.equal(fs.existsSync(sandboxDir), true, "old supervisor must not wipe successor's sandbox after .peer-owner takeover");
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor preserves sandbox workspace across PEER_RELOAD_EXIT_CODE reload cycle", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-reload-keep-home-");
      const repoDir = makeTempDir("pi-sb-reload-keep-repo-");
      const binDir = makeTempDir("pi-sb-reload-keep-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const runCountFile = path.join(tmpHome, "run-count");
      const secondRunSawSandbox = path.join(tmpHome, "second-run-saw-sandbox");
      initTempGitRepo(repoDir);

      const containerName = buildPeerContainerName("demo", "reload-keep-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      fs.writeFileSync(
        path.join(binDir, "podman"),
        `#!/usr/bin/env bash
if [ "$1" = "run" ]; then
  count=0
  [ -f "${runCountFile}" ] && count=$(cat "${runCountFile}")
  count=$((count + 1))
  echo "$count" > "${runCountFile}"
  if [ "$count" -eq 2 ] && [ -d "${sandboxDir}/workspace" ]; then
    echo "$*" > "${secondRunSawSandbox}"
  fi
  if [ "$count" -eq 1 ]; then echo "${"c".repeat(64)}"; else echo "${"d".repeat(64)}"; fi
  exit 0
fi
if [ "$1" = "inspect" ]; then sleep 2 > /dev/null 2>&1 & echo "$!"; exit 0; fi
if [ "$1" = "wait" ]; then
  # Podman answers after its cleanup: the 5 s check of the supervisor already finds the process gone.
  if [ "$3" = "${"c".repeat(64)}" ]; then sleep 8; echo "${PEER_RELOAD_EXIT_CODE}"; else echo "0"; fi
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const sup = spawn(
        process.execPath,
        [supervisorScript, "reload-keep-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );
      // The peer reports its session, which Pi has not saved yet.
      let reported = false;
      for (let i = 0; i < 60 && !reported; i++) {
        reported = await setWsHubSupervisionSession({ name: "reload-keep-peer", project: "demo", piSessionId: "own-session" }, { wsHubUrl });
        if (!reported) await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(reported, true);
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 30_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(secondRunSawSandbox), true, "sandbox workspace must survive PEER_RELOAD_EXIT_CODE reload cycle");
      assert.match(fs.readFileSync(secondRunSawSandbox, "utf8"), /PI_PEER_SESSION_ID=own-session/);
    } finally {
      await wsServer.stop();
    }
  });

  it("supervisor removes sandbox directory on final exit after reload cycle", async () => {
    const wsServer = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null, comsQueuePath: null });
    const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
    try {
      const tmpHome = makeTempDir("pi-sb-reload-rm-home-");
      const repoDir = makeTempDir("pi-sb-reload-rm-repo-");
      const binDir = makeTempDir("pi-sb-reload-rm-bin-");
      const comsDir = path.join(tmpHome, ".pi", "coms");
      const runCountFile = path.join(tmpHome, "run-count");
      initTempGitRepo(repoDir);

      const containerName = buildPeerContainerName("demo", "reload-rm-peer");
      const sandboxDir = path.join(tmpHome, ".pi", "sandboxes", containerName);
      fs.writeFileSync(
        path.join(binDir, "podman"),
        `#!/usr/bin/env bash
if [ "$1" = "run" ]; then
  count=0
  [ -f "${runCountFile}" ] && count=$(cat "${runCountFile}")
  count=$((count + 1))
  echo "$count" > "${runCountFile}"
  if [ "$count" -eq 1 ]; then echo "${"7".repeat(64)}"; else echo "${"8".repeat(64)}"; fi
  exit 0
fi
if [ "$1" = "inspect" ]; then echo "$$"; exit 0; fi
if [ "$1" = "wait" ]; then
  if [ "$3" = "${"7".repeat(64)}" ]; then echo "${PEER_RELOAD_EXIT_CODE}"; else echo "0"; fi
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const sup = spawn(
        process.execPath,
        [supervisorScript, "reload-rm-peer", "--project", "demo", "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
        { env: isolatedChildEnv(tmpHome, { PI_COMS_DIR: comsDir, PI_WS_URL: wsHubUrl, PATH: `${binDir}:${process.env.PATH}` }), stdio: "ignore" },
      );
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 15_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(sandboxDir), false, "sandbox directory must be removed after final container exit");
    } finally {
      await wsServer.stop();
    }
  });

  it("executePeerKillEntry dead-supervisor fallback preserves sandbox directory when container removal fails", async () => {
    const sandboxBase = makeTempDir("pi-sb-fallback-fail-base-");
    const binDir = makeTempDir("pi-sb-fallback-fail-bin-");
    const podmanLog = path.join(binDir, "podman.log");
    const targetContainer = buildPeerContainerName("proj", "stuck-sup");
    const targetSandbox = path.join(sandboxBase, targetContainer);
    fs.mkdirSync(targetSandbox, { recursive: true });
    writeFakePodman(binDir, podmanLog, "6".repeat(64), { rmExit: 1 });

    const prevPath = process.env.PATH;
    const prevSandboxDir = process.env.PI_COMS_SANDBOX_DIR;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    process.env.PI_COMS_SANDBOX_DIR = sandboxBase;
    try {
      const ok = executePeerKillEntry(
        { name: "stuck-sup", project: "proj", signalPid: 4000, container: targetContainer, reason: "supervisor" },
        { isSupervisorProcess: () => false },
      );
      assert.equal(ok, true);

      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(podmanLog) && fs.readFileSync(podmanLog, "utf8").includes("inspect")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fs.existsSync(targetSandbox), true, "must not delete sandbox dir when podman rm -f fails and container still exists");
    } finally {
      process.env.PATH = prevPath;
      if (prevSandboxDir === undefined) delete process.env.PI_COMS_SANDBOX_DIR;
      else process.env.PI_COMS_SANDBOX_DIR = prevSandboxDir;
    }
  });

  it("executePeerKillEntry dead-supervisor fallback removes only the killed peer's validated sandbox directory", async () => {
    const sandboxBase = makeTempDir("pi-sb-fallback-base-");
    const binDir = makeTempDir("pi-sb-fallback-bin-");
    const podmanLog = path.join(binDir, "podman.log");
    const targetContainer = buildPeerContainerName("proj", "dead-sup");
    const siblingContainer = buildPeerContainerName("proj", "alive-peer");
    const targetSandbox = path.join(sandboxBase, targetContainer);
    const siblingSandbox = path.join(sandboxBase, siblingContainer);
    fs.mkdirSync(targetSandbox, { recursive: true });
    fs.mkdirSync(siblingSandbox, { recursive: true });
    writeFakePodman(binDir, podmanLog, "e".repeat(64));

    assert.equal(
      resolveValidatedLocalPeerSandboxDir(targetContainer, { env: { PI_COMS_SANDBOX_DIR: sandboxBase } }),
      targetSandbox,
    );
    assert.equal(resolveValidatedLocalPeerSandboxDir("../escape", { env: { PI_COMS_SANDBOX_DIR: sandboxBase } }), null);

    const prevPath = process.env.PATH;
    const prevSandboxDir = process.env.PI_COMS_SANDBOX_DIR;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    process.env.PI_COMS_SANDBOX_DIR = sandboxBase;
    try {
      const ok = executePeerKillEntry(
        { name: "dead-sup", project: "proj", signalPid: 4000, container: targetContainer, reason: "supervisor" },
        { isSupervisorProcess: () => false },
      );
      assert.equal(ok, true);

      for (let i = 0; i < 60 && fs.existsSync(targetSandbox); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(fs.existsSync(targetSandbox), false, "dead-supervisor fallback must delete killed peer's sandbox dir");
      assert.equal(fs.existsSync(siblingSandbox), true, "dead-supervisor fallback must not touch sibling sandbox dirs");
      assert.match(fs.readFileSync(podmanLog, "utf8"), new RegExp(`rm -f -- ${targetContainer}`));
    } finally {
      process.env.PATH = prevPath;
      if (prevSandboxDir === undefined) delete process.env.PI_COMS_SANDBOX_DIR;
      else process.env.PI_COMS_SANDBOX_DIR = prevSandboxDir;
    }
  });
});
