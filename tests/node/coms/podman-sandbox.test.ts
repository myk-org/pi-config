import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildPeerContainerName,
  buildPodmanRunArgs,
  clearCachedHostPiVersion,
  isValidPeerContainerName,
  prepareSandboxWorkspace,
  rewriteRemoteToHttps,
} from "../../../scripts/podman-peer-image.mjs";
import {
  fetchWsHubSupervisionRecords,
  upsertWsHubSupervisionRecord,
} from "../../../extensions/coms/coms-registry.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import {
  planPeerKills,
  supervisedPeerKeys,
  type RegistryRow,
} from "../../../extensions/coms/coms-peers.ts";
import {
  PEER_RELOAD_EXIT_CODE,
  SANDBOX_OWNER_MARKER,
  removeValidatedSandboxDir,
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

  it("rewrites SSH/credentialed git remotes to clean HTTPS", () => {
    assert.equal(rewriteRemoteToHttps("git@github.com:myk-org/pi-config.git"), "https://github.com/myk-org/pi-config.git");
    assert.equal(rewriteRemoteToHttps("ssh://git@github.com/myk-org/pi-config.git"), "https://github.com/myk-org/pi-config.git");
    assert.equal(
      rewriteRemoteToHttps("https://user:secret-token@github.com/myk-org/pi-config.git"), // pragma: allowlist secret
      "https://github.com/myk-org/pi-config.git",
    );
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
    assert.ok(argv.includes(`PI_COMS_CONTAINER_NAME=${expectedContainer}`));
    assert.ok(argv.includes("GITHUB_TOKEN"));
    for (const arg of argv) {
      assert.equal(arg.includes("ghp_secret_value"), false);
    }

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

  it("writes host-only 0o600 sandbox-meta.json on clone and revive without mounting it into the container", () => {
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

    // 2. Revive preserves real host sourceCwd (never overwrites with sandbox workspace path)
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

    // 3. Verify buildPodmanRunArgs never mounts sandbox-meta.json or sandboxDir root into the container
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

  for (const linked of ["sessions", "sessions/--escaped--"]) it(`skips a symlinked ${linked} during transcript parent snapshotting`, () => {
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
    const link = path.join(sandboxDir, "agent-dir", linked);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outsideDir, link);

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

describe("COMS registry container liveness & container-aware peer kill", () => {
  const verifiedBoxContainer = buildPeerContainerName("proj", "box");

  it("ignores tampered container flags and protects native rows from stale Podman records", () => {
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

  it("removes only its own container, and no folder, on SIGTERM after a replacement supervisor takes ownership", async () => {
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
      assert.equal(fs.existsSync(path.join(tmpHome, ".pi", "sandboxes", buildPeerContainerName("demo", "race-peer"))), true, "the replacement works in this folder");
    } finally {
      await wsServer.stop();
    }
  });
});

describe("Local Podman sandbox directory teardown cleanup (#2004)", () => {
  const supervisorScript = path.join(REPO_ROOT, "scripts", "coms-peer-supervisor.mjs");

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

  it("supervisor preserves the sandbox workspace across a reload, and removes it after the final exit", async () => {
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
    echo "ok" > "${secondRunSawSandbox}"
  fi
  if [ "$count" -eq 1 ]; then echo "${"c".repeat(64)}"; else echo "${"d".repeat(64)}"; fi
  exit 0
fi
if [ "$1" = "inspect" ]; then echo "$$"; exit 0; fi
if [ "$1" = "wait" ]; then
  if [ "$3" = "${"c".repeat(64)}" ]; then echo "${PEER_RELOAD_EXIT_CODE}"; else echo "0"; fi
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
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => { try { sup.kill("SIGKILL"); } catch { /* ignore */ } reject(new Error("timeout")); }, 15_000);
        sup.once("exit", (code) => { clearTimeout(t); resolve(code); });
        sup.once("error", (err) => { clearTimeout(t); reject(err); });
      });

      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(secondRunSawSandbox), true, "sandbox workspace must survive PEER_RELOAD_EXIT_CODE reload cycle");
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
