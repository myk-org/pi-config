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
  setPublishSettingsFileForTests,
  SETTINGS_KEYS,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildPodmanRunArgs,
  GLOBAL_PI_EXCLUDED_DIRS,
  isAllowedGlobalPiContainerMountPath,
  isExcludedGlobalPiFileName,
  isExcludedProjectPiDirName,
  isExcludedProjectPiFileName,
  isMountableHostMemoryDir,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  prepareWorkspaceProjectDataMountpoint,
  prepareWorkspaceProjectMemoryMountpoint,
  PROJECT_PI_EXCLUDED_DIRS,
  PROJECT_PI_RESOURCE_DIRS,
  resolveHostGlobalDataDir,
  resolveHostGlobalMemoryDir,
  resolveHostProjectDataDir,
  resolveHostProjectMemoryDir,
  syncProjectPiResources,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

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
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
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
  setPublishSettingsFileForTests(null);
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

describe("Global ~/.pi/ static mirroring (#1606)", () => {
  it("stages all static global ~/.pi/ config files into hostGlobalPiMounts", () => {
    const fakeHome = makeTempDir("pi-home-global-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-global-");
    fs.mkdirSync(hostAgentDir, { recursive: true });

    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.json"), JSON.stringify({ dco: true, advisor_enabled: true }));
    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.jsonc"), "// legacy\n{\"dco\": true}\n");
    fs.writeFileSync(path.join(hostPiDir, "web-search.json"), JSON.stringify({ provider: "exa" }));
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: "demo" } } }));
    fs.writeFileSync(path.join(hostAgentDir, "secrets.jsonc"), "// global secret rules\n{\"patterns\":[\"TOKEN_.*\"]}\n");

    fs.mkdirSync(path.join(hostPiDir, "skills", "global-skill"), { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "skills", "global-skill", "SKILL.md"), "# Global Skill\n");
    fs.mkdirSync(path.join(hostAgentDir, "rules"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "rules", "75-user-rule.md"), "# User Rule\n");
    fs.mkdirSync(path.join(hostAgentDir, "themes"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "themes", "midnight.json"), JSON.stringify({ name: "midnight" }));

    fs.mkdirSync(path.join(hostAgentDir, "extensions", "sub-ext"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "custom.jsonc"), "// comment\n{\"mode\": \"fast\"}\n");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "local-ext.ts"), "export default () => {};\n");
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "sub-ext", "index.json"), "{}");

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const byContainer = new Map(res.hostGlobalPiMounts.map((m) => [m.containerPath, m.hostPath]));

    for (const cp of [
      "/home/peer/.pi/pi-config-settings.json",
      "/home/peer/.pi/pi-config-settings.jsonc",
      "/home/peer/.pi/web-search.json",
      "/home/peer/.pi/skills",
      "/home/peer/.pi/agent/rules",
      "/home/peer/.pi/agent/mcp.json",
      "/home/peer/.pi/agent/secrets.jsonc",
      "/home/peer/.pi/agent/extensions/gortex.json",
      "/home/peer/.pi/agent/extensions/custom.jsonc",
    ]) {
      assert.ok(byContainer.has(cp), `expected global static mount for ${cp}`);
    }
    assert.equal(byContainer.has("/home/peer/.pi/agent/themes"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/extensions/local-ext.ts"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/extensions/sub-ext"), false);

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
    assert.ok(
      fs.readFileSync(byContainer.get("/home/peer/.pi/agent/secrets.jsonc")!, "utf8").includes("TOKEN_.*"),
    );
    assert.equal(fs.lstatSync(path.join(res.agentDir, "secrets.jsonc")).isFile(), true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/agent/extensions/gortex.json")!, "utf8")),
      { enabled: true },
    );
  });

  it("mounts staged hostGlobalPiMounts strictly read-only without SELinux relabel suffixes", () => {
    const fakeHome = makeTempDir("pi-home-ro-args-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-ro-args-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ enabled: true }));

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      agentDir: res.agentDir,
      hostGlobalPiMounts: res.hostGlobalPiMounts,
    });

    for (const m of res.hostGlobalPiMounts) {
      assert.ok(argv.includes(`${m.hostPath}:${m.containerPath}:ro`), `expected :ro mount for ${m.containerPath}`);
    }
    for (const arg of argv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });

  it("skips absent optional global static files without error", () => {
    const fakeHome = makeTempDir("pi-home-absent-");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    const sandboxDir = makeTempDir("pi-sb-absent-");
    fs.mkdirSync(hostAgentDir, { recursive: true });

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.deepEqual(res.hostGlobalPiMounts, []);
    assert.equal(fs.existsSync(path.join(res.agentDir, "themes")), false);
  });

  it("removes stale empty agentDir placeholders on respawn after host deletes files", () => {
    const fakeHome = makeTempDir("pi-home-stale-ph-");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    const sandboxDir = makeTempDir("pi-sb-stale-ph-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ ok: true }));

    const { logger } = makeSilentLogger();
    const first = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.equal(fs.existsSync(path.join(first.agentDir, "mcp.json")), true);
    assert.equal(fs.existsSync(path.join(first.agentDir, "extensions", "gortex.json")), true);

    fs.unlinkSync(path.join(hostAgentDir, "mcp.json"));
    fs.unlinkSync(path.join(hostAgentDir, "extensions", "gortex.json"));
    const second = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.deepEqual(second.hostGlobalPiMounts, []);
    assert.equal(fs.existsSync(path.join(second.agentDir, "mcp.json")), false);
    assert.equal(fs.existsSync(path.join(second.agentDir, "extensions", "gortex.json")), false);
  });

  it("replaces peer-created directories or dangling symlinks at agentDir placeholder paths safely", () => {
    const fakeHome = makeTempDir("pi-home-ph-safe-");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    const sandboxDir = makeTempDir("pi-sb-ph-safe-");
    const outsideTarget = path.join(makeTempDir("pi-outside-"), "must-not-be-created.txt");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(hostAgentDir, "extensions", "gortex.json"), JSON.stringify({ ok: true }));

    // Simulate a previous peer replacing placeholder paths with a directory and a dangling symlink
    const agentDir = path.join(sandboxDir, "agent-dir");
    fs.mkdirSync(path.join(agentDir, "mcp.json"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(agentDir, "extensions", "gortex.json"));

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });

    assert.equal(fs.lstatSync(path.join(res.agentDir, "mcp.json")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(res.agentDir, "extensions", "gortex.json")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(res.agentDir, "extensions", "gortex.json")).isSymbolicLink(), false);
    assert.equal(fs.existsSync(outsideTarget), false);
  });

  it("excludes all dynamic, runtime, log, cache, backup, secret dirs/files under ~/.pi/", () => {
    const fakeHome = makeTempDir("pi-home-excl-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-excl-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.mkdirSync(path.join(hostAgentDir, "rules", "cache"), { recursive: true });

    for (const dir of GLOBAL_PI_EXCLUDED_DIRS) {
      if (dir === ".git") continue;
      fs.mkdirSync(path.join(hostPiDir, dir), { recursive: true });
      fs.writeFileSync(path.join(hostPiDir, dir, "runtime.txt"), "secret-or-runtime");
    }

    for (const name of [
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
    ]) {
      fs.writeFileSync(path.join(hostPiDir, name), "SENSITIVE");
    }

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
    fs.writeFileSync(path.join(hostAgentDir, "rules", "cache", "stale.json"), "{}");

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      agentDir: res.agentDir,
      hostGlobalPiMounts: res.hostGlobalPiMounts,
    });

    assert.deepEqual(
      res.hostGlobalPiMounts.map((m) => m.containerPath).sort(),
      ["/home/peer/.pi/agent/extensions/gortex.json", "/home/peer/.pi/agent/rules"],
    );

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

    const rulesHostMount = res.hostGlobalPiMounts.find((m) => m.containerPath === "/home/peer/.pi/agent/rules")!.hostPath;
    assert.equal(fs.existsSync(path.join(rulesHostMount, "80-good.md")), true);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "80-good.md.bak.1")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, ".env")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "trace.log")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "state.db")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, ".approval-hmac-key")), false);
    assert.equal(fs.existsSync(path.join(rulesHostMount, "cache")), false);
  });

  it("preserves bundled lockfiles, databases, example.env files inside host skill trees", () => {
    const fakeHome = makeTempDir("pi-home-skill-files-");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    const sandboxDir = makeTempDir("pi-sb-skill-files-");
    const skillDir = path.join(hostAgentDir, "skills", "bundle-skill");
    fs.mkdirSync(path.join(skillDir, "cache"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Bundle\n");
    fs.writeFileSync(path.join(skillDir, "uv.lock"), "version = 1\n");
    fs.writeFileSync(path.join(skillDir, "Cargo.lock"), "# cargo\n");
    fs.writeFileSync(path.join(skillDir, "reference.db"), "fixture-db");
    fs.writeFileSync(path.join(skillDir, "example.env"), "FOO=bar\n");
    fs.writeFileSync(path.join(skillDir, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(skillDir, "cache", "tmp.txt"), "cached");

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const stagedSkill = path.join(res.hostSkillsDir!, "bundle-skill");

    assert.equal(fs.existsSync(path.join(stagedSkill, "uv.lock")), true);
    assert.equal(fs.existsSync(path.join(stagedSkill, "Cargo.lock")), true);
    assert.equal(fs.existsSync(path.join(stagedSkill, "reference.db")), true);
    assert.equal(fs.existsSync(path.join(stagedSkill, "example.env")), true);
    assert.equal(fs.existsSync(path.join(stagedSkill, ".env")), false);
    assert.equal(fs.existsSync(path.join(stagedSkill, "cache")), false);
  });

  it("dereferences stow-style ~/.dotfiles/ or ~/.config/pi/ symlinks for global static configs", () => {
    const fakeHome = makeTempDir("pi-home-stow-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-stow-");
    fs.mkdirSync(hostAgentDir, { recursive: true });

    const dotDir = path.join(fakeHome, ".dotfiles", "pi");
    const configPiDir = path.join(fakeHome, ".config", "pi");
    fs.mkdirSync(path.join(dotDir, "rules"), { recursive: true });
    fs.mkdirSync(configPiDir, { recursive: true });
    fs.writeFileSync(path.join(dotDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.writeFileSync(path.join(dotDir, "rules", "10-stow.md"), "# Stow Rule\n");
    fs.writeFileSync(path.join(configPiDir, "mcp.json"), JSON.stringify({ mcpServers: { s: {} } }));

    fs.symlinkSync(path.join(dotDir, "pi-config-settings.json"), path.join(hostPiDir, "pi-config-settings.json"));
    fs.symlinkSync(path.join(dotDir, "rules"), path.join(hostAgentDir, "rules"));
    fs.symlinkSync(path.join(configPiDir, "mcp.json"), path.join(hostAgentDir, "mcp.json"));

    const { logger } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const byContainer = new Map(res.hostGlobalPiMounts.map((m) => [m.containerPath, m.hostPath]));

    assert.ok(byContainer.has("/home/peer/.pi/pi-config-settings.json"));
    assert.equal(fs.lstatSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!).isSymbolicLink(), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/pi-config-settings.json")!, "utf8")),
      { dco: true },
    );
    assert.equal(
      fs.readFileSync(path.join(byContainer.get("/home/peer/.pi/agent/rules")!, "10-stow.md"), "utf8"),
      "# Stow Rule\n",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(byContainer.get("/home/peer/.pi/agent/mcp.json")!, "utf8")),
      { mcpServers: { s: {} } },
    );
  });

  it("blocks global symlinks targeting private home folders like ~/Documents or host secrets", () => {
    const fakeHome = makeTempDir("pi-home-sym-block-");
    const hostPiDir = path.join(fakeHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-sym-block-");
    fs.mkdirSync(path.join(hostAgentDir, "extensions"), { recursive: true });
    fs.mkdirSync(path.join(hostAgentDir, "rules"), { recursive: true });

    const docsDir = path.join(fakeHome, "Documents");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, "private.json"), "{\"tax\":123}");
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_ed25519"), "PRIVATE-KEY");
    fs.writeFileSync(path.join(hostPiDir, "discord.env"), "DISCORD_TOKEN=secret");
    fs.writeFileSync(path.join(hostAgentDir, "auth.json"), "{\"apiKey\":\"secret\"}");

    fs.symlinkSync(path.join(docsDir, "private.json"), path.join(hostAgentDir, "extensions", "private.json"));
    fs.symlinkSync(path.join(docsDir, "private.json"), path.join(hostAgentDir, "rules", "leak-doc.md"));
    fs.symlinkSync(path.join(fakeHome, ".ssh", "id_ed25519"), path.join(hostPiDir, "web-search.json"));
    fs.symlinkSync(path.join(hostPiDir, "discord.env"), path.join(hostAgentDir, "mcp.json"));
    fs.symlinkSync(path.join(fakeHome, ".ssh"), path.join(hostPiDir, "skills"));
    fs.symlinkSync(path.join(hostAgentDir, "auth.json"), path.join(hostAgentDir, "rules", "leak-auth.md"));
    fs.writeFileSync(path.join(hostAgentDir, "rules", "ok.md"), "# Safe Rule\n");

    const { logger, events } = makeSilentLogger();
    const res = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    const byContainer = new Map(res.hostGlobalPiMounts.map((m) => [m.containerPath, m.hostPath]));

    assert.equal(byContainer.has("/home/peer/.pi/agent/extensions/private.json"), false);
    assert.equal(byContainer.has("/home/peer/.pi/web-search.json"), false);
    assert.equal(byContainer.has("/home/peer/.pi/agent/mcp.json"), false);
    assert.equal(byContainer.has("/home/peer/.pi/skills"), false);

    const rulesMount = byContainer.get("/home/peer/.pi/agent/rules")!;
    assert.equal(fs.existsSync(path.join(rulesMount, "ok.md")), true);
    assert.equal(fs.existsSync(path.join(rulesMount, "leak-doc.md")), false);
    assert.equal(fs.existsSync(path.join(rulesMount, "leak-auth.md")), false);
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_target_rejected"));
  });

  it("rejects disallowed, secret, traversal, malformed entries in buildPodmanRunArgs hostGlobalPiMounts", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalPiMounts: [
        { hostPath: "/tmp/ok/settings.json", containerPath: "/home/peer/.pi/pi-config-settings.json" },
        { hostPath: "/tmp/dup/settings.json", containerPath: "/home/peer/.pi/pi-config-settings.json" },
        { hostPath: "/tmp/evil/.env", containerPath: "/home/peer/.pi/.env" },
        { hostPath: "/tmp/evil/discord.env", containerPath: "/home/peer/.pi/discord.env" },
        { hostPath: "/tmp/evil/themes", containerPath: "/home/peer/.pi/agent/themes" },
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
    assert.equal(isExcludedGlobalPiFileName("pi-config-settings.json"), false);
    assert.equal(isExcludedGlobalPiFileName("pi-config-settings.json.bak.1"), true);
    assert.equal(isExcludedGlobalPiFileName("discord.env"), true);
    assert.equal(isExcludedGlobalPiFileName("state.sqlite-wal"), true);
  });
});

describe("Project-local <repo>/.pi/ static mirroring (#1606)", () => {
  it("syncs static project .pi/ subdirectories plus top-level config files into workspace", () => {
    assert.ok(PROJECT_PI_RESOURCE_DIRS.includes("rules"));
    const repo = makeTempDir("pi-proj-static-");
    initTempGitRepo(repo);

    fs.mkdirSync(path.join(repo, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "rules", "90-project.md"), "# Project Rule\n");
    fs.mkdirSync(path.join(repo, ".pi", "skills", "verify"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "verify", "SKILL.md"), "# Verify\n");
    fs.writeFileSync(path.join(repo, ".pi", "skills", "verify", "uv.lock"), "version = 1\n");
    fs.mkdirSync(path.join(repo, ".pi", "templates"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "templates", "pr.md"), "PR template\n");

    fs.writeFileSync(path.join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.writeFileSync(path.join(repo, ".pi", "pi-config-settings.jsonc"), "{\"dco\": true}\n");
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify({ theme: "dark" }));
    fs.writeFileSync(path.join(repo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ phase: "dev" }));
    fs.writeFileSync(path.join(repo, ".pi", "secrets.jsonc"), JSON.stringify({ patterns: ["FOO_.*"] }));

    const sandboxDir = makeTempDir("pi-sb-proj-static-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      logger,
    });

    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "rules", "90-project.md"), "utf8"), "# Project Rule\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "verify", "SKILL.md"), "utf8"), "# Verify\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "verify", "uv.lock"), "utf8"), "version = 1\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "templates", "pr.md"), "utf8"), "PR template\n");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "pi-config-settings.json"), "utf8")),
      { dco: true },
    );
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "pi-config-settings.jsonc")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "settings.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "mcp.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "gortex.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "work-status.json")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "secrets.jsonc")), true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");
  });

  it("excludes dynamic project .pi/ dirs (incl. git/npm), nested runtime dirs, backup/secret files", () => {
    assert.equal(isExcludedProjectPiDirName("cron"), true);
    assert.equal(isExcludedProjectPiDirName("git"), true);
    assert.equal(isExcludedProjectPiDirName("npm"), true);
    assert.equal(isExcludedProjectPiDirName("rules"), false);
    assert.equal(isExcludedProjectPiFileName("pi-config-settings.json"), false);
    assert.equal(isExcludedProjectPiFileName(".approval-hmac-key"), true);

    const repo = makeTempDir("pi-proj-excl-");
    initTempGitRepo(repo);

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
    fs.mkdirSync(path.join(repo, ".pi", "rules", "cache"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "rules", "ok.md"), "# Rule\n");
    fs.writeFileSync(path.join(repo, ".pi", "rules", "90-project.md.bak.1"), "backup");
    fs.writeFileSync(path.join(repo, ".pi", "rules", ".env"), "SECRET=1");
    fs.writeFileSync(path.join(repo, ".pi", "rules", "cache", "tmp.json"), "{}");

    const sandboxDir = makeTempDir("pi-sb-proj-excl-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      logger,
    });

    for (const dir of PROJECT_PI_EXCLUDED_DIRS) {
      assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", dir)), false, `dynamic dir .pi/${dir} must not be synced`);
    }
    for (const file of excludedFiles) {
      assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", file)), false, `excluded file .pi/${file} must not be synced`);
    }
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", "ok.md")), true);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", "90-project.md.bak.1")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", ".env")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules", "cache")), false);
  });

  it("overlays worktree static .pi/ files over main repository root", () => {
    const mainRepo = makeTempDir("pi-main-static-");
    const wtRoot = path.join(makeTempDir("pi-wt-static-"), "wt-feature");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-feature", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });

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

  it("blocks malicious project .pi/ symlinks targeting ../.git/config, ~/.ssh, .approval-hmac-key, or .pi/data/", () => {
    const fakeHome = makeTempDir("pi-home-psec-");
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_rsa"), "SSH-KEY");
    const repo = path.join(fakeHome, "git", "sec-proj");
    initTempGitRepo(repo);

    fs.mkdirSync(path.join(repo, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "data", "state.db"), "SQLITE");
    fs.writeFileSync(path.join(repo, ".pi", ".approval-hmac-key"), "HMAC");

    fs.symlinkSync("../.git/config", path.join(repo, ".pi", "metadata.json"));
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

    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "metadata.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-ssh.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-hmac.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "stolen-db.json")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "rules")), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "work-status.json"), "utf8")),
      { safe: true },
    );
  });

  it("allows project .pi/skills symlink pointing into a stow-symlinked ~/.pi/agent/skills", () => {
    const fakeHome = makeTempDir("pi-home-stow-proj-");
    const stowSkills = path.join(fakeHome, ".dotfiles", "pi-skills");
    fs.mkdirSync(path.join(stowSkills, "shared-skill"), { recursive: true });
    fs.writeFileSync(path.join(stowSkills, "shared-skill", "SKILL.md"), "# Stow Shared Skill\n");

    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    fs.symlinkSync(stowSkills, path.join(hostAgentDir, "skills"));

    const repo = path.join(fakeHome, "git", "proj-stow");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi", "skills"), { recursive: true });
    fs.symlinkSync(path.join(hostAgentDir, "skills", "shared-skill"), path.join(repo, ".pi", "skills", "shared-skill"));

    const sandboxDir = makeTempDir("pi-sb-stow-proj-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      homeDir: fakeHome,
      hostAgentDir,
      logger,
    });

    assert.equal(
      fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "shared-skill", "SKILL.md"), "utf8"),
      "# Stow Shared Skill\n",
    );
  });

  it("avoids spurious workspace backups on HEAD advance when staged top-level .pi/ files are unmodified", () => {
    const repo = makeTempDir("pi-proj-clean-adv-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify({ tracked: true }));
    execFileSync("git", ["add", "-f", ".pi/settings.json"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "track .pi/settings.json"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 1 }));

    const sandboxDir = makeTempDir("pi-sb-clean-adv-");
    const { logger } = makeSilentLogger();
    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: first.workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");

    fs.writeFileSync(path.join(repo, "README.md"), "v2\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    const cleanAdvance = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(cleanAdvance.cloned, true);
    assert.equal(cleanAdvance.backupPath, null);
  });

  it("preserves peer edits or deletions of top-level .pi/ files across reuse with backup on HEAD advance", () => {
    const repo = makeTempDir("pi-proj-peer-edit-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 1 }));
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ v: 1 }));

    const sandboxDir = makeTempDir("pi-sb-peer-edit-");
    const { logger } = makeSilentLogger();
    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });

    fs.writeFileSync(path.join(first.workspaceDir, ".pi", "work-status.json"), JSON.stringify({ step: 99 }));
    fs.unlinkSync(path.join(first.workspaceDir, ".pi", "gortex.json"));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 2 }));

    const reused = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(reused.cloned, false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(reused.workspaceDir, ".pi", "work-status.json"), "utf8")),
      { step: 99 },
    );
    assert.equal(fs.existsSync(path.join(reused.workspaceDir, ".pi", "gortex.json")), false);

    fs.writeFileSync(path.join(repo, "README.md"), "v3\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "v3"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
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
  it("reads global settings from read-only pi-config-settings.json with zero write attempts", () => {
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

    let publishCalls = 0;
    setPublishSettingsFileForTests(() => {
      publishCalls += 1;
      throw Object.assign(new Error("EROFS"), { code: "EROFS" });
    });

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
      assert.equal(publishCalls, 0);
      assert.deepEqual(fs.readdirSync(piDir).sort(), ["pi-config-settings.json", "pi-config-settings.jsonc"]);
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it("reads legacy-only read-only global pi-config-settings.jsonc without attempting migration writes", () => {
    const prevHome = process.env.HOME;
    const fakeHome = makeTempDir("pi-ro-legacy-home-");
    const piDir = path.join(fakeHome, ".pi");
    const legacyFile = path.join(piDir, "pi-config-settings.jsonc");
    const repoDir = makeTempDir("pi-ro-legacy-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(legacyFile, "// legacy only\n{\"dco\": true, \"auto_compact_threshold_pct\": 81}\n");

    let publishCalls = 0;
    setPublishSettingsFileForTests(() => {
      publishCalls += 1;
      throw Object.assign(new Error("EROFS"), { code: "EROFS" });
    });

    // Mode 0o444 on legacy file inside writable ~/.pi mirrors a `:ro` Podman file mount (works even as root)
    fs.chmodSync(legacyFile, 0o444);
    restoreModes.push({ target: legacyFile, mode: 0o644 });

    try {
      process.env.HOME = fakeHome;
      setGlobalSettingsPath(null);
      clearSettingsCache();

      assert.equal(getGlobalSettingsPath(), legacyFile);
      assert.equal(getSetting(repoDir, "dco"), true);
      assert.equal(getSetting(repoDir, "auto_compact_threshold_pct"), 81);
      assert.equal(publishCalls, 0);
      assert.deepEqual(fs.readdirSync(piDir), ["pi-config-settings.jsonc"]);
    } finally {
      process.env.HOME = prevHome;
    }
  });
});

describe("Direct :rw host global/project memory bind-mounts (#1606)", () => {
  it("mounts host ~/.pi/memory read-write at /home/peer/.pi/memory without SELinux relabeling", () => {
    const fakeHome = makeTempDir("pi-mem-home-");
    const hostMem = path.join(fakeHome, ".pi", "memory");
    fs.mkdirSync(hostMem, { recursive: true });
    const { logger } = makeSilentLogger();

    const resolved = resolveHostGlobalMemoryDir(fakeHome, { logger });
    assert.equal(resolved, fs.realpathSync(hostMem));

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalMemoryDir: resolved,
    });
    assert.ok(argv.includes(`${resolved}:/home/peer/.pi/memory:rw`));
    for (const arg of argv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });

  it("creates missing host ~/.pi/memory only when createIfMissing is enabled", () => {
    const fakeHome = makeTempDir("pi-mem-create-");
    fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
    const { logger } = makeSilentLogger();

    assert.equal(resolveHostGlobalMemoryDir(fakeHome, { logger }), null);
    const created = resolveHostGlobalMemoryDir(fakeHome, { createIfMissing: true, logger });
    assert.equal(created, fs.realpathSync(path.join(fakeHome, ".pi", "memory")));
    assert.equal(fs.statSync(created!).isDirectory(), true);
  });

  it("rejects unsafe global memory symlinks or colon-containing mount paths", () => {
    const fakeHome = makeTempDir("pi-mem-unsafe-");
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
    fs.symlinkSync(path.join(fakeHome, ".ssh"), path.join(fakeHome, ".pi", "memory"));
    const { logger } = makeSilentLogger();

    assert.equal(resolveHostGlobalMemoryDir(fakeHome, { logger }), null);
    assert.equal(isMountableHostMemoryDir("/tmp/has:colon/memory"), false);
    assert.equal(isMountableHostMemoryDir("relative/memory"), false);

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalMemoryDir: "/tmp/has:colon/memory",
      hostProjectMemoryDir: "/tmp/has:colon/proj-memory",
    });
    assert.equal(argv.some((a) => a.includes("has:colon")), false);
  });

  it("resolves linked worktrees to main repository root .pi/memory for :rw mount", () => {
    const mainRepo = makeTempDir("pi-mem-main-");
    const wtRoot = path.join(makeTempDir("pi-mem-wt-"), "wt-branch");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });

    const mainMem = path.join(mainRepo, ".pi", "memory");
    const wtMem = path.join(wtRoot, ".pi", "memory");
    fs.mkdirSync(mainMem, { recursive: true });
    fs.mkdirSync(wtMem, { recursive: true });
    fs.writeFileSync(path.join(mainMem, "lessons.md"), "# Main Lessons\n");

    const sandboxDir = makeTempDir("pi-sb-mem-wt-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: wtRoot,
      project: "proj",
      cname: "w1",
      logger,
    });

    // syncProjectPiResources must never duplicate .pi/memory/ files
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "memory", "lessons.md")), false);

    const hostProjectMemoryDir = resolveHostProjectMemoryDir(wtRoot, { workspaceDir, logger });
    assert.equal(hostProjectMemoryDir, fs.realpathSync(mainMem));
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(workspaceDir), true);
    assert.equal(fs.statSync(path.join(workspaceDir, ".pi", "memory")).isDirectory(), true);

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      workspacePath: workspaceDir,
      hostProjectMemoryDir,
    });
    const wsMountIdx = argv.indexOf(`${workspaceDir}:${workspaceDir}:rw`);
    const memMountIdx = argv.indexOf(`${hostProjectMemoryDir}:${path.join(workspaceDir, ".pi", "memory")}:rw`);
    assert.ok(wsMountIdx >= 0);
    assert.ok(memMountIdx > wsMountIdx, "nested project memory mount must follow workspace mount");
  });

  it("skips project memory mount when .pi/memory is tracked in Git", () => {
    const repo = makeTempDir("pi-mem-tracked-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi", "memory"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "memory", "tracked.md"), "tracked\n");
    execFileSync("git", ["add", "-f", ".pi/memory/tracked.md"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "track memory"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });

    const sandboxDir = makeTempDir("pi-sb-mem-tracked-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      logger,
    });

    assert.equal(resolveHostProjectMemoryDir(repo, { workspaceDir, logger }), null);
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(workspaceDir), false);
  });

  it("avoids spurious workspace backups on HEAD advance when only empty .pi/memory mountpoint exists", () => {
    const repo = makeTempDir("pi-mem-clean-adv-");
    initTempGitRepo(repo);
    const sandboxDir = makeTempDir("pi-sb-mem-clean-adv-");
    const { logger } = makeSilentLogger();

    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(first.workspaceDir), true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: first.workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");

    fs.writeFileSync(path.join(repo, "README.md"), "v2\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });

    const second = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(second.cloned, true);
    assert.equal(second.backupPath, null);
  });

  it("mounts host ~/.pi/data read-write at /home/peer/.pi/data without SELinux relabeling", () => {
    const fakeHome = makeTempDir("pi-data-home-");
    const hostData = path.join(fakeHome, ".pi", "data");
    fs.mkdirSync(hostData, { recursive: true });
    const { logger } = makeSilentLogger();

    const resolved = resolveHostGlobalDataDir(fakeHome, { logger });
    assert.equal(resolved, fs.realpathSync(hostData));

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalDataDir: resolved,
    });
    assert.ok(argv.includes(`${resolved}:/home/peer/.pi/data:rw`));
    for (const arg of argv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });

  it("rejects symlinked ~/.pi/data or colon-containing global data mount paths", () => {
    const fakeHome = makeTempDir("pi-data-sym-");
    const realTarget = path.join(fakeHome, "real-data");
    fs.mkdirSync(realTarget, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
    fs.symlinkSync(realTarget, path.join(fakeHome, ".pi", "data"));
    const { logger } = makeSilentLogger();

    assert.equal(resolveHostGlobalDataDir(fakeHome, { logger }), null);

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalDataDir: "/tmp/has:colon/data",
      hostProjectDataDir: "/tmp/has:colon/proj-data",
    });
    assert.equal(argv.some((a) => a.includes("has:colon")), false);
  });

  it("resolves linked worktrees to main repository root .pi/data for :rw mount", () => {
    const mainRepo = makeTempDir("pi-data-main-");
    const wtRoot = path.join(makeTempDir("pi-data-wt-"), "wt-branch");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });

    const mainData = path.join(mainRepo, ".pi", "data");
    const wtData = path.join(wtRoot, ".pi", "data");
    fs.mkdirSync(mainData, { recursive: true });
    fs.mkdirSync(wtData, { recursive: true });
    fs.writeFileSync(path.join(mainData, "state.db"), "sqlite-main");

    const sandboxDir = makeTempDir("pi-sb-data-wt-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: wtRoot,
      project: "proj",
      cname: "w1",
      logger,
    });

    // syncProjectPiResources must never duplicate .pi/data/ files
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "data", "state.db")), false);

    const hostProjectDataDir = resolveHostProjectDataDir(wtRoot, { workspaceDir, logger });
    assert.equal(hostProjectDataDir, fs.realpathSync(mainData));
    assert.equal(prepareWorkspaceProjectDataMountpoint(workspaceDir), true);
    assert.equal(fs.statSync(path.join(workspaceDir, ".pi", "data")).isDirectory(), true);

    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      workspacePath: workspaceDir,
      hostProjectDataDir,
    });
    const wsMountIdx = argv.indexOf(`${workspaceDir}:${workspaceDir}:rw`);
    const dataMountIdx = argv.indexOf(`${hostProjectDataDir}:${path.join(workspaceDir, ".pi", "data")}:rw`);
    assert.ok(wsMountIdx >= 0);
    assert.ok(dataMountIdx > wsMountIdx, "nested project data mount must follow workspace mount");
  });

  it("skips project data mount when .pi/data is tracked in Git or symlinked", () => {
    const trackedRepo = makeTempDir("pi-data-tracked-");
    initTempGitRepo(trackedRepo);
    fs.mkdirSync(path.join(trackedRepo, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(trackedRepo, ".pi", "data", "tracked.db"), "tracked\n");
    execFileSync("git", ["add", "-f", ".pi/data/tracked.db"], { cwd: trackedRepo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "track data"], { cwd: trackedRepo, stdio: "ignore", env: isolatedGitEnv() });

    const sandboxDir = makeTempDir("pi-sb-data-tracked-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: trackedRepo,
      project: "proj",
      cname: "w1",
      logger,
    });
    assert.equal(resolveHostProjectDataDir(trackedRepo, { workspaceDir, logger }), null);
    assert.equal(prepareWorkspaceProjectDataMountpoint(workspaceDir), false);

    const symRepo = makeTempDir("pi-data-sym-repo-");
    initTempGitRepo(symRepo);
    const extData = makeTempDir("pi-data-ext-");
    fs.mkdirSync(path.join(symRepo, ".pi"), { recursive: true });
    fs.symlinkSync(extData, path.join(symRepo, ".pi", "data"));
    assert.equal(resolveHostProjectDataDir(symRepo, { logger }), null);
  });

  it("avoids spurious workspace backups on HEAD advance when only empty .pi/data mountpoint exists", () => {
    const repo = makeTempDir("pi-data-clean-adv-");
    initTempGitRepo(repo);
    const sandboxDir = makeTempDir("pi-sb-data-clean-adv-");
    const { logger } = makeSilentLogger();

    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(prepareWorkspaceProjectDataMountpoint(first.workspaceDir), true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: first.workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");

    fs.writeFileSync(path.join(repo, "README.md"), "v2\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: repo, stdio: "ignore", env: isolatedGitEnv() });

    const second = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(second.cloned, true);
    assert.equal(second.backupPath, null);
  });

  it("rejects global or project memory symlinks pointing to ~/.pi/agent", () => {
    const fakeHome = makeTempDir("pi-mem-agent-");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "auth.json"), "{\"secret\":true}");
    fs.symlinkSync(hostAgentDir, path.join(fakeHome, ".pi", "memory"));

    const repo = path.join(fakeHome, "git", "mem-agent-repo");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.symlinkSync(hostAgentDir, path.join(repo, ".pi", "memory"));

    const { logger } = makeSilentLogger();
    assert.equal(resolveHostGlobalMemoryDir(fakeHome, { logger }), null);
    assert.equal(resolveHostProjectMemoryDir(repo, { homeDir: fakeHome, logger }), null);
  });

  it("preserves peer-created colliding files at .pi/memory or .pi/data on respawn", () => {
    const repo = makeTempDir("pi-mem-collide-");
    initTempGitRepo(repo);
    const sandboxDir = makeTempDir("pi-sb-mem-collide-");
    const { logger } = makeSilentLogger();

    const { workspaceDir } = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    fs.mkdirSync(path.join(workspaceDir, ".pi"), { recursive: true });
    const memFile = path.join(workspaceDir, ".pi", "memory");
    const dataFile = path.join(workspaceDir, ".pi", "data");
    fs.writeFileSync(memFile, "peer-note");
    fs.writeFileSync(dataFile, "peer-data");

    assert.equal(prepareWorkspaceProjectMemoryMountpoint(workspaceDir, { logger }), false);
    assert.equal(prepareWorkspaceProjectDataMountpoint(workspaceDir, { logger }), false);
    assert.equal(fs.readFileSync(memFile, "utf8"), "peer-note");
    assert.equal(fs.readFileSync(dataFile, "utf8"), "peer-data");
  });

  it("stages global settings when host home resolves beneath /var", () => {
    if (!fs.existsSync("/var/tmp")) return;
    const varHome = fs.mkdtempSync(path.join("/var/tmp", "pi-var-home-"));
    tempDirs.push(varHome);
    const hostPiDir = path.join(varHome, ".pi");
    const hostAgentDir = path.join(hostPiDir, "agent");
    const sandboxDir = makeTempDir("pi-sb-var-");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    fs.writeFileSync(path.join(hostPiDir, "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.mkdirSync(path.join(hostPiDir, "memory"), { recursive: true });

    const { logger } = makeSilentLogger();
    const agentRes = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: varHome, logger });
    assert.ok(agentRes.hostGlobalPiMounts.some((m) => m.containerPath === "/home/peer/.pi/pi-config-settings.json"));
    assert.equal(resolveHostGlobalMemoryDir(varHome, { logger }), fs.realpathSync(path.join(hostPiDir, "memory")));
  });

  it("syncs project resources when repository resides beneath /var", () => {
    if (!fs.existsSync("/var/tmp")) return;
    const varHome = fs.mkdtempSync(path.join("/var/tmp", "pi-var-proj-"));
    tempDirs.push(varHome);
    const hostAgentDir = path.join(varHome, ".pi", "agent");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    const repo = path.join(varHome, "repo");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "rules", "10-var.md"), "# Var Home Rule\n");

    const sandboxDir = makeTempDir("pi-sb-var-proj-");
    const { logger } = makeSilentLogger();
    const wsRes = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: repo,
      project: "proj",
      cname: "w1",
      homeDir: varHome,
      hostAgentDir,
      logger,
    });
    assert.equal(fs.readFileSync(path.join(wsRes.workspaceDir, ".pi", "rules", "10-var.md"), "utf8"), "# Var Home Rule\n");
  });
});
