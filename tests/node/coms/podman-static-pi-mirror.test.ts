import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearSettingsCache,
  detectSource,
  getCachedSettingsLayers,
  getGlobalSettingsPath,
  getSetting,
  loadGlobalSettings,
  loadSettingsSourceSnapshot,
  resolveSetting,
  resolveSettingForScope,
  setGlobalSettingsPath,
  SETTINGS_KEYS,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildPodmanRunArgs,
  GLOBAL_PI_EXCLUDED_DIRS,
  isAllowedGlobalPiContainerMountPath,
  isExcludedGlobalPiFileName,
  isExcludedProjectPiDirName,
  isExcludedProjectPiFileName,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  PROJECT_PI_EXCLUDED_DIRS,
  PROJECT_PI_RESOURCE_DIRS,
  syncProjectPiResources,
} from "../../../scripts/podman-peer-image.mjs";

const tempDirs: string[] = [];
const restoreModes: Array<{ target: string; mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSilentLogger() {
  const events: Array<{ level: string; event: string; meta?: unknown }> = [];
  const rec = (level: string) => (...args: unknown[]) => {
    events.push({ level, event: String(args[0] ?? ""), meta: args[1] });
  };
  return {
    events,
    logger: {
      debug: rec("debug"),
      info: rec("info"),
      warn: rec("warn"),
      error: rec("error"),
      isDebugEnabled: () => true,
    },
  };
}

function initTempGitRepo(repoDir: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
}

const BASE_RUN_OPTS = {
  imageTag: "localhost/pi-peer:000000000001",
  uid: 12345,
  gid: 12345,
  selinuxEnforcing: true,
  cpus: 4,
  memory: "4g",
  piConfigDir: "/opt/host/pi-orchestrator-config",
  agentDir: "/tmp/sandbox/agent-dir",
  entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
  gitconfigSeedPath: "/tmp/sandbox/gitconfig.seed",
  workspacePath: "/tmp/sandbox/workspace",
  comsDir: "/tmp/host-coms",
  cname: "worker-1",
  project: "my-project",
  env: {},
};

afterEach(() => {
  while (restoreModes.length > 0) {
    const entry = restoreModes.pop()!;
    try {
      fs.chmodSync(entry.target, entry.mode);
    } catch {
      /* already removed */
    }
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Global ~/.pi/ & ~/.pi/agent/ static mirroring (#1606)", () => {
  it("stages and mounts all static global ~/.pi/ & ~/.pi/agent/ files and dirs strictly read-only", () => {
    const fakeHome = makeTempDir("pi-home-global-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-global-");
    fs.mkdirSync(hostAgentDir, { recursive: true });

    // Global static files
    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.json"), JSON.stringify({ dco: true, advisor_enabled: true }));
    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.jsonc"), "// legacy\n{\"dco\": true}\n");
    fs.writeFileSync(path.join(hostPiDir, "web-search.json"), JSON.stringify({ provider: "exa" }));
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: "demo" } } }));

    // Global static dirs (themes is intentionally NOT mirrored — headless peers have no TUI)
    fs.mkdirSync(path.join(hostPiDir, "skills", "global-skill"), { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "skills", "global-skill", "SKILL.md"), "# Global Skill\n");
    fs.mkdirSync(path.join(hostAgentDir, "rules"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "rules", "75-user-rule.md"), "# User Rule\n");
    fs.mkdirSync(path.join(hostAgentDir, "themes"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "themes", "midnight.json"), JSON.stringify({ name: "midnight" }));

    // Static JSON/JSONC extension configs under ~/.pi/agent/extensions/
    fs.mkdirSync(path.join(hostAgentDir, "extensions", "sub-ext"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "custom.jsonc"), "// comment\n{\"mode\": \"fast\"}\n");
    // Code files and subdirs under extensions/ must NOT be mirrored as extension config mounts
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "local-ext.ts"), "export default () => {};\n");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "sub-ext", "index.json"), "{}");

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });

    const byContainer = new Map(res.hostGlobalPiMounts.map((m) => [m.containerPath, m.hostPath]));
    const expectedContainerPaths = [
      "/home/peer/.pi/pi-config-settings.json",
      "/home/peer/.pi/pi-config-settings.jsonc",
      "/home/peer/.pi/web-search.json",
      "/home/peer/.pi/skills",
      "/home/peer/.pi/agent/rules",
      "/home/peer/.pi/agent/mcp.json",
      "/home/peer/.pi/agent/extensions/gortex.json",
      "/home/peer/.pi/agent/extensions/custom.jsonc",
    ];
    for (const cp of expectedContainerPaths) {
      assert.ok(byContainer.has(cp), `expected global static mount for ${cp}`);
    }
    assert.equal(byContainer.has("/home/peer/.pi/agent/themes"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/extensions/local-ext.ts"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/extensions/sub-ext"), false);

    // Verify staged contents
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!, "utf8")),
      { dco: true, advisor_enabled: true },
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/web-search.json")!, "utf8")),
      { provider: "exa" },
    );
    assert.equal(
      fs.readFileSync(path.join(byContainer.get("/home/peer/.pi/skills")!, "global-skill", "SKILL.md"), "utf8"),
      "# Global Skill\n",
    );
    assert.equal(
      fs.readFileSync(path.join(byContainer.get("/home/peer/.pi/agent/rules")!, "75-user-rule.md"), "utf8"),
      "# User Rule\n",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/agent/mcp.json")!, "utf8")),
      { mcpServers: { demo: { command: "demo" } } },
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/agent/extensions/gortex.json")!, "utf8")),
      { enabled: true },
    );

    // Verify agentDir placeholders exist for mounts inside /home/peer/.pi/agent/
    assert.equal(fs.statSync(path.join(res.agentDir, "rules")).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(res.agentDir, "themes")), false);
    assert.equal(fs.statSync(path.join(res.agentDir, "mcp.json")).isFile(), true);
    assert.equal(fs.statSync(path.join(res.agentDir, "extensions", "gortex.json")).isFile(), true);
    assert.equal(fs.statSync(path.join(res.agentDir, "extensions", "custom.jsonc")).isFile(), true);

    // Verify buildPodmanRunArgs emits strictly :ro mounts with zero :Z/:z suffixes
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      agentDir: res.agentDir,
      hostGlobalPiMounts: res.hostGlobalPiMounts,
    });
    for (const [containerPath, hostPath] of byContainer.entries()) {
      assert.ok(argv.includes(`${hostPath}:${containerPath}:ro`), `expected :ro mount for ${containerPath}`);
    }
    for (const arg of argv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });

  it("cleanly skips optional global static files when absent and removes stale placeholders on respawn", () => {
    const fakeHome = makeTempDir("pi-home-opt-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-opt-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });

    const { logger } = makeSilentLogger();
    const emptyRes = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.deepEqual(emptyRes.hostGlobalPiMounts, []);

    // Add mcp.json and gortex.json, prepare, then remove them and respawn
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ ok: true }));
    const withFiles = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.equal(withFiles.hostGlobalPiMounts.length, 2);
    assert.equal(fs.existsSync(path.join(withFiles.agentDir, "mcp.json")), true);
    assert.equal(fs.existsSync(path.join(withFiles.agentDir, "extensions", "gortex.json")), true);

    fs.unlinkSync(path.join(hostAgentDir, "mcp.json"));
    fs.unlinkSync(path.join(hostAgentDir, "extensions", "gortex.json"));
    const afterRemoval = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.deepEqual(afterRemoval.hostGlobalPiMounts, []);
    assert.equal(fs.existsSync(path.join(afterRemoval.agentDir, "mcp.json")), false);
    assert.equal(fs.existsSync(path.join(afterRemoval.agentDir, "extensions", "gortex.json")), false);
  });

  it("STRICTLY excludes all dynamic, runtime, log, cache, backup, and secret paths under ~/.pi/", () => {
    const fakeHome = makeTempDir("pi-home-excl-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-excl-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.mkdirSync(path.join(hostAgentDir, "rules"), { recursive: true });

    // Create EVERY excluded dynamic directory under ~/.pi/
    for (const dir of GLOBAL_PI_EXCLUDED_DIRS) {
      if (dir === ".git") continue;
      fs.mkdirSync(path.join(hostPiDir, dir), { recursive: true });
      fs.writeFileSync(path.join(hostPiDir, dir, "runtime.txt"), "secret-or-runtime");
    }

    // Create EVERY excluded file under ~/.pi/
    const excludedTopFiles = [
      ".env",
      "discord.env",
      "discord-state.json",
      "daemon.log",
      "settings.lock",
      "state.db",
      "state.sqlite",
      "state.sqlite-wal",
      "state.sqlite-shm",
      "pi-config-settings.json.bak.1",
      "pi-config-last-version",
      ".approval-hmac-key",
    ];
    for (const name of excludedTopFiles) {
      fs.writeFileSync(path.join(hostPiDir, name), "SENSITIVE");
    }

    // Excluded files under ~/.pi/agent/extensions/ and ~/.pi/agent/rules/
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "discord-state.json"), "{\"token\":\"x\"}");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json.bak.1"), "{}");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "secret.env"), "KEY=1");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), "{\"ok\":true}");

    fs.writeFileSync(path.join(hostAgentDir, "rules", "80-good.md"), "# Good\n");
    fs.writeFileSync(path.join(hostAgentDir, "rules", "80-good.md.bak.1"), "backup");
    fs.writeFileSync(path.join(hostAgentDir, "rules", ".env"), "SECRET=1");
    fs.writeFileSync(path.join(hostAgentDir, "rules", "trace.log"), "log");
    fs.writeFileSync(path.join(hostAgentDir, "rules", "state.db"), "db");
    fs.writeFileSync(path.join(hostAgentDir, "rules", ".approval-hmac-key"), "hmac");

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      agentDir: res.agentDir,
      hostGlobalPiMounts: res.hostGlobalPiMounts,
    });

    const containerTargets = res.hostGlobalPiMounts.map((m) => m.containerPath);
    assert.deepEqual(containerTargets.sort(), [
      "/home/peer/.pi/agent/extensions/gortex.json",
      "/home/peer/.pi/agent/rules",
    ]);

    const joinedArgs = argv.join(" ");
    for (const forbidden of [
      "discord.env",
      "discord-state.json",
      ".approval-hmac-key",
      "pi-config-last-version",
      ".bak.1",
      "/.pi/logs:",
      "/.pi/sessions:",
      "/.pi/tasks:",
      "/.pi/sandboxes:",
      "/.pi/statuspage:",
      "/.pi/memory:",
      "/.pi/lsp:",
      "/.pi/pi-config:",
      "/.pi/.env:",
    ]) {
      assert.equal(joinedArgs.includes(forbidden), false, `must never mount ${forbidden}`);
    }

    // Verify excluded files inside mirrored ~/.pi/agent/rules were skipped
    const rulesHostMount = res.hostGlobalPiMounts.find((m) => m.containerPath === "/home/peer/.pi/agent/rules")!.hostPath;
    assert.equal(fs.existsSync(path.join(rulesHostMount, "80-good.md")), true);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "80-good.md.bak.1")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, ".env")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "trace.log")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "state.db")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, ".approval-hmac-key")), false);
  });

  it("dereferences safe dotfiles symlinks while blocking symlinks to ~/.ssh, discord.env, auth.json, and /etc", () => {
    const fakeHome = makeTempDir("pi-home-sym-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-sym-");
    fs.mkdirSync(hostAgentDir, { recursive: true });

    // Safe symlink target under ~/dotfiles/
    const dotfiles = path.join(fakeHome, "dotfiles");
    fs.mkdirSync(dotfiles, { recursive: true });
    fs.writeFileSync(path.join(dotfiles, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.symlinkSync(path.join(dotfiles, "pi-config-settings.json"), path.join(hostPiDir, "pi-config-settings.json"));

    // Forbidden targets
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_ed25519"), "PRIVATE-KEY");
    fs.writeFileSync(path.join(hostPiDir, "discord.env"), "DISCORD_TOKEN=secret");
    fs.writeFileSync(path.join(hostAgentDir, "auth.json"), "{\"apiKey\":\"secret\"}");

    // Malicious symlinks
    fs.symlinkSync(path.join(fakeHome, ".ssh", "id_ed25519"), path.join(hostPiDir, "web-search.json"));
    fs.symlinkSync(path.join(hostPiDir, "discord.env"), path.join(hostAgentDir, "mcp.json"));
    fs.symlinkSync(path.join(fakeHome, ".ssh"), path.join(hostPiDir, "skills"));
    fs.mkdirSync(path.join(hostAgentDir, "rules"), { recursive: true });
    fs.symlinkSync(path.join(hostAgentDir, "auth.json"), path.join(hostAgentDir, "rules", "leak-auth.md"));
    fs.writeFileSync(path.join(hostAgentDir, "rules", "ok.md"), "# Safe Rule\n");

    const { logger, events } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const byContainer = new Map(res.hostGlobalPiMounts.map((m) => [m.containerPath, m.hostPath]));

    // Safe symlink dereferenced and staged
    assert.ok(byContainer.has("/home/peer/.pi/pi-config-settings.json"));
    assert.equal(fs.lstatSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!).isSymbolicLink(), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!, "utf8")),
      { dco: true },
    );

    // Malicious symlinks blocked
    assert.equal(byContainer.has("/home/peer/.pi/web-search.json"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/mcp.json"), false);
    assert.equal(byContainer.has("/home/peer/.pi/skills"), false);

    // Safe sibling inside rules copied, malicious symlink inside rules rejected
    const rulesMount = byContainer.get("/home/peer/.pi/agent/rules")!;
    assert.ok(rulesMount);
    assert.equal(fs.existsSync(path.join(rulesMount, "ok.md")), true);
    assert.equal(fs.existsSync(path.join(rulesMount, "leak-auth.md")), false);
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_target_rejected"));
  });

  it("buildPodmanRunArgs rejects disallowed, secret, traversal, and malformed hostGlobalPiMounts", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalPiMounts: [
        { hostPath: "/tmp/ok/settings.json", containerPath: "/home/peer/.pi/pi-config-settings.json" },
        { hostPath: "/tmp/dup/settings.json", containerPath: "/home/peer/.pi/pi-config-settings.json" },
        { hostPath: "/tmp/evil/.env", containerPath: "/home/peer/.pi/.env" },
        { hostPath: "/tmp/evil/discord.env", containerPath: "/home/peer/.pi/discord.env" },
        { hostPath: "/tmp/evil/discord-state.json", containerPath: "/home/peer/.pi/agent/extensions/discord-state.json" },
        { hostPath: "/tmp/evil/gortex.json.bak.1", containerPath: "/home/peer/.pi/agent/extensions/gortex.json.bak.1" },
        { hostPath: "/tmp/evil/logs", containerPath: "/home/peer/.pi/logs" },
        { hostPath: "/tmp/evil/sessions", containerPath: "/home/peer/.pi/sessions" },
        { hostPath: "/tmp/evil/trav", containerPath: "/home/peer/.pi/agent/../.env" },
        { hostPath: "/tmp/evil/etc", containerPath: "/etc/passwd" },
        { hostPath: "relative/path.json", containerPath: "/home/peer/.pi/web-search.json" },
        { hostPath: "/tmp/has:colon/web-search.json", containerPath: "/home/peer/.pi/web-search.json" },
      ],
    });

    assert.ok(argv.includes("/tmp/ok/settings.json:/home/peer/.pi/pi-config-settings.json:ro"));
    assert.equal(argv.some((a) => a.includes("/tmp/dup/")), false);
    assert.equal(argv.some((a) => a.includes("/tmp/evil/")), false);
    assert.equal(argv.some((a) => a.includes("relative/path.json")), false);
    assert.equal(argv.some((a) => a.includes("has:colon")), false);

    assert.equal(isAllowedGlobalPiContainerMountPath("/home/peer/.pi/pi-config-settings.json"), true);
    assert.equal(isAllowedGlobalPiContainerMountPath("/home/peer/.pi/agent/themes"), false);
    assert.equal(isAllowedGlobalPiContainerMountPath("/home/peer/.pi/agent/extensions/gortex.json"), true);
    assert.equal(isAllowedGlobalPiContainerMountPath("/home/peer/.pi/agent/extensions/discord-state.json"), false);
    assert.equal(isAllowedGlobalPiContainerMountPath("/home/peer/.pi/discord.env"), false);
    assert.equal(isExcludedGlobalPiFileName("pi-config-settings.json"), false);
    assert.equal(isExcludedGlobalPiFileName("pi-config-settings.json.bak.1"), true);
    assert.equal(isExcludedGlobalPiFileName("discord.env"), true);
    assert.equal(isExcludedGlobalPiFileName("state.sqlite-wal"), true);
  });
});

describe("Project-local <repo>/.pi/ static mirroring (#1606)", () => {
  it("syncs all static project .pi/ dirs (incl. rules & custom subdirs) and top-level config files while excluding dynamic paths", () => {
    assert.ok(PROJECT_PI_RESOURCE_DIRS.includes("rules"));
    assert.equal(isExcludedProjectPiDirName("cron"), true);
    assert.equal(isExcludedProjectPiDirName("rules"), false);
    assert.equal(isExcludedProjectPiFileName("pi-config-settings.json"), false);
    assert.equal(isExcludedProjectPiFileName(".approval-hmac-key"), true);

    const repo = makeTempDir("pi-proj-static-");
    initTempGitRepo(repo);

    // Static project dirs
    fs.mkdirSync(path.join(repo, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "rules", "90-project.md"), "# Project Rule\n");
    fs.mkdirSync(path.join(repo, ".pi", "skills", "verify"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "verify", "SKILL.md"), "# Verify\n");
    fs.mkdirSync(path.join(repo, ".pi", "templates"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "templates", "pr.md"), "PR template\n");

    // Static top-level config files
    fs.writeFileSync(path.join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.writeFileSync(path.join(repo, ".pi", "pi-config-settings.jsonc"), "{\"dco\": true}\n");
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify({ theme: "dark" }));
    fs.writeFileSync(path.join(repo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ phase: "dev" }));
    fs.writeFileSync(path.join(repo, ".pi", "secrets.jsonc"), JSON.stringify({ patterns: ["FOO_.*"] }));

    // Excluded dynamic/runtime/backup/integrity dirs & files
    for (const dir of PROJECT_PI_EXCLUDED_DIRS) {
      if (dir === ".git") continue;
      fs.mkdirSync(path.join(repo, ".pi", dir), { recursive: true });
      fs.writeFileSync(path.join(repo, ".pi", dir, "state.txt"), "dynamic");
    }
    const excludedFiles = [
      "pi-config-settings.json.bak.1",
      "debug.log",
      "settings.lock",
      "state.db",
      "state.sqlite",
      "state.sqlite-wal",
      "state.sqlite-shm",
      ".approval-hmac-key",
      ".env",
      "local.env",
    ];
    for (const file of excludedFiles) {
      fs.writeFileSync(path.join(repo, ".pi", file), "EXCLUDED");
    }
    // Excluded files nested inside a static dir
    fs.writeFileSync(path.join(repo, ".pi", "rules", "90-project.md.bak.1"), "backup");
    fs.writeFileSync(path.join(repo, ".pi", "rules", ".env"), "SECRET=1");

    const sandboxDir = makeTempDir("pi-sb-proj-static-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      logger,
    });

    // Verify all static dirs and top-level files synced
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "rules", "90-project.md"), "utf8"), "# Project Rule\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "verify", "SKILL.md"), "utf8"), "# Verify\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "templates", "pr.md"), "utf8"), "PR template\n");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "pi-config-settings.json"), "utf8")),
      { dco: true },
    );
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "pi-config-settings.jsonc")), true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "settings.json"), "utf8")),
      { theme: "dark" },
    );
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "mcp.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "gortex.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "work-status.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "secrets.jsonc")), true);

    // Verify ALL excluded dirs and files were NEVER synced
    for (const dir of PROJECT_PI_EXCLUDED_DIRS) {
      assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", dir)), false, `dynamic dir .pi/${dir} must not be synced`);
    }
    for (const file of excludedFiles) {
      assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", file)), false, `excluded file .pi/${file} must not be synced`);
    }
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", "90-project.md.bak.1")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", ".env")), false);

    // git status stays completely clean
    const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: workspaceDir, encoding: "utf8" }).trim();
    assert.equal(porcelain, "");
  });

  it("overlays worktree static .pi/ files and rules over main repo root", () => {
    const mainRepo = makeTempDir("pi-main-static-");
    const wtRoot = path.join(makeTempDir("pi-wt-static-"), "wt-feature");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-feature", wtRoot], { cwd: mainRepo, stdio: "ignore" });

    fs.mkdirSync(path.join(mainRepo, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, ".pi", "rules", "base.md"), "main-rule");
    fs.writeFileSync(path.join(mainRepo, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true, advisor_enabled: false }));
    fs.writeFileSync(path.join(mainRepo, ".pi", "work-status.json"), JSON.stringify({ from: "main" }));

    fs.mkdirSync(path.join(wtRoot, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(wtRoot, ".pi", "rules", "base.md"), "wt-rule");
    fs.writeFileSync(path.join(wtRoot, ".pi", "work-status.json"), JSON.stringify({ from: "worktree" }));

    const sandboxDir = makeTempDir("pi-sb-wt-static-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: wtRoot,
      project: "proj",
      cname: "w1",
      logger,
    });

    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "rules", "base.md"), "utf8"), "wt-rule");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "pi-config-settings.json"), "utf8")),
      { dco: true, advisor_enabled: false },
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "work-status.json"), "utf8")),
      { from: "worktree" },
    );
  });

  it("blocks malicious symlinks in project .pi/ targeting ~/.ssh, .approval-hmac-key, or .pi/data/", () => {
    const fakeHome = makeTempDir("pi-home-psec-");
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_rsa"), "SSH-KEY");
    const repo = path.join(fakeHome, "git", "sec-proj");
    initTempGitRepo(repo);

    fs.mkdirSync(path.join(repo, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "data", "state.db"), "SQLITE");
    fs.writeFileSync(path.join(repo, ".pi", ".approval-hmac-key"), "HMAC");

    fs.symlinkSync(path.join(fakeHome, ".ssh", "id_rsa"), path.join(repo, ".pi", "stolen-ssh.json"));
    fs.symlinkSync(path.join(repo, ".pi", ".approval-hmac-key"), path.join(repo, ".pi", "stolen-hmac.json"));
    fs.symlinkSync(path.join(repo, ".pi", "data", "state.db"), path.join(repo, ".pi", "stolen-db.json"));
    fs.symlinkSync(path.join(fakeHome, ".ssh"), path.join(repo, ".pi", "rules"));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ safe: true }));

    const sandboxDir = makeTempDir("pi-sb-psec-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      homeDir: fakeHome,
      hostAgentDir: path.join(fakeHome, ".pi", "agent"),
      logger,
    });

    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-ssh.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-hmac.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-db.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules")), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "work-status.json"), "utf8")),
      { safe: true },
    );
  });

  it("preserves tracked .pi/ config files, preserves peer edits/deletions, and avoids spurious backups on HEAD advance", () => {
    const repo = makeTempDir("pi-proj-lifecycle-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify({ tracked: true }));
    execFileSync("git", ["add", "-f", ".pi/settings.json"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "track .pi/settings.json"], { cwd: repo, stdio: "ignore" });

    // Untracked static config file alongside tracked .pi/settings.json
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 1 }));
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ v: 1 }));

    const sandboxDir = makeTempDir("pi-sb-lifecycle-");
    const { logger } = makeSilentLogger();
    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: first.workspaceDir, encoding: "utf8" }).trim(),
      "",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(first.workspaceDir, ".pi", "work-status.json"), "utf8")),
      { step: 1 },
    );

    // Advance HEAD with zero peer edits → should re-clone WITHOUT spurious backup
    fs.writeFileSync(path.join(repo, "README.md"), "v2\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: repo, stdio: "ignore" });
    const cleanAdvance = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(cleanAdvance.cloned, true);
    assert.equal(cleanAdvance.backupPath, null);

    // Peer edits .pi/work-status.json and deletes .pi/gortex.json → preserved on workspace reuse
    fs.writeFileSync(path.join(cleanAdvance.workspaceDir, ".pi", "work-status.json"), JSON.stringify({ step: 99 }));
    fs.unlinkSync(path.join(cleanAdvance.workspaceDir, ".pi", "gortex.json"));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 2 }));

    const reused = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(reused.cloned, false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(reused.workspaceDir, ".pi", "work-status.json"), "utf8")),
      { step: 99 },
    );
    assert.equal(fs.existsSync(path.join(reused.workspaceDir, ".pi", "gortex.json")), false);

    // Now advance HEAD → peer edit/deletion MUST trigger workspace backup!
    fs.writeFileSync(path.join(repo, "README.md"), "v3\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "v3"], { cwd: repo, stdio: "ignore" });
    const backedUp = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(backedUp.cloned, true);
    assert.ok(backedUp.backupPath, "peer edit/deletion of staged top-level .pi file must trigger backup");
  });

  it("removes unchanged staged top-level .pi/ file when deleted on host", () => {
    const repo = makeTempDir("pi-proj-del-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ v: 1 }));

    const sandboxDir = makeTempDir("pi-sb-del-");
    const { logger } = makeSilentLogger();
    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(fs.existsSync(path.join(first.workspaceDir, ".pi", "gortex.json")), true);

    fs.unlinkSync(path.join(repo, ".pi", "gortex.json"));
    const marker = JSON.parse(fs.readFileSync(path.join(sandboxDir, "source.json"), "utf8"));
    const synced = syncProjectPiResources({
      sandboxDir,
      workspaceDir: first.workspaceDir,
      sourceCwd: repo,
      previousStagedFiles: marker.stagedProjectPiFiles,
      logger,
    });
    assert.equal(fs.existsSync(path.join(first.workspaceDir, ".pi", "gortex.json")), false);
    assert.equal(synced.stagedFiles[".pi/gortex.json"], undefined);
  });
});

describe("Read-only global pi-config-settings.json(c) loading (#1606)", () => {
  it("reads global settings cleanly from read-only pi-config-settings.json inside a 0o555 ~/.pi directory without EROFS/EACCES", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const prevHome = process.env.HOME;
    const fakeHome = makeTempDir("pi-ro-home-");
    const piDir = path.join(fakeHome, ".pi");
    const settingsFile = path.join(piDir, "pi-config-settings.json");
    const legacyFile = path.join(piDir, "pi-config-settings.jsonc");
    const repoDir = makeTempDir("pi-ro-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ dco: true, auto_compact_threshold_pct: 77 }));
    fs.writeFileSync(legacyFile, "// ignored legacy\n{\"dco\": false}\n");

    // Lock down both files and parent directory as read-only (simulating :ro mount)
    fs.chmodSync(settingsFile, 0o444);
    fs.chmodSync(legacyFile, 0o444);
    fs.chmodSync(piDir, 0o555);
    restoreModes.push({ target: piDir, mode: 0o755 }, { target: settingsFile, mode: 0o644 }, { target: legacyFile, mode: 0o644 });

    try {
      process.env.HOME = fakeHome;
      setGlobalSettingsPath(null);
      clearSettingsCache();

      assert.equal(getGlobalSettingsPath(), settingsFile);
      assert.equal(loadGlobalSettings().dco, true);
      assert.equal(getSetting(repoDir, "dco"), true);
      assert.equal(getSetting(repoDir, "auto_compact_threshold_pct"), 77);
      assert.equal(resolveSetting(repoDir, "dco")?.source, "G");
      assert.equal(resolveSettingForScope(repoDir, "dco", "global")?.value, true);
      assert.equal(getCachedSettingsLayers(repoDir, { verifyFresh: true }).global.dco, true);
      const snapshot = loadSettingsSourceSnapshot(repoDir);
      assert.equal(snapshot.global?.dco, true);
      assert.equal(detectSource("dco", SETTINGS_KEYS.dco, repoDir, snapshot), "G");
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it("handles read-only legacy-only pi-config-settings.jsonc inside a 0o555 ~/.pi directory without throwing", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const prevHome = process.env.HOME;
    const fakeHome = makeTempDir("pi-ro-legacy-home-");
    const piDir = path.join(fakeHome, ".pi");
    const legacyFile = path.join(piDir, "pi-config-settings.jsonc");
    const repoDir = makeTempDir("pi-ro-legacy-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(legacyFile, "// legacy only\n{\"dco\": true}\n");

    fs.chmodSync(legacyFile, 0o444);
    fs.chmodSync(piDir, 0o555);
    restoreModes.push({ target: piDir, mode: 0o755 }, { target: legacyFile, mode: 0o644 });

    try {
      process.env.HOME = fakeHome;
      setGlobalSettingsPath(null);
      clearSettingsCache();

      // Must never throw EROFS/EACCES when legacy migration cannot write to a read-only directory
      assert.doesNotThrow(() => getGlobalSettingsPath());
      assert.doesNotThrow(() => loadGlobalSettings());
      assert.doesNotThrow(() => getSetting(repoDir, "dco"));
    } finally {
      process.env.HOME = prevHome;
    }
  });
});
