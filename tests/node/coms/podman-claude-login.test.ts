/** The host's `claude` login in Podman peers (#2104). All logins here are made up. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildPodmanRunArgs, prepareSandboxAgentDir, syncClaudeLoginForPeer } from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT = path.join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");

function setup() {
  const homeDir = makeTempDir("claude-home-");
  const sandboxDir = makeTempDir("claude-sandbox-");
  const hostFile = path.join(homeDir, ".claude", ".credentials.json");
  const copy = path.join(sandboxDir, "host-claude", ".credentials.json");
  const signIn = (accessToken: string) => {
    fs.mkdirSync(path.dirname(hostFile), { recursive: true });
    fs.writeFileSync(hostFile, JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: "fake-refresh", refreshTokenExpiresAt: 2, expiresAt: 1, subscriptionType: "pro" } })); // pragma: allowlist secret
  };
  const sync = () => syncClaudeLoginForPeer(sandboxDir, { env: {}, homeDir });
  const readCopy = () => JSON.parse(fs.readFileSync(copy, "utf8")).claudeAiOauth;
  return { homeDir, sandboxDir, hostFile, copy, signIn, sync, readCopy };
}

describe("syncClaudeLoginForPeer", () => {
  it("returns null without a login on the host", () => {
    assert.equal(setup().sync(), null);
  });

  it("copies the access token", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    assert.equal(host.readCopy().accessToken, "fake-access");
  });

  it("keeps the refresh token on the host", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    assert.equal(fs.readFileSync(host.copy, "utf8").includes("fake-refresh"), false);
  });

  it("makes the copy readable only for the user", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    assert.equal(fs.statSync(host.copy).mode & 0o777, 0o600);
  });

  it("follows a renewed login", () => {
    const host = setup();
    host.signIn("fake-old");
    host.sync();
    host.signIn("fake-new");
    host.sync();
    assert.equal(host.readCopy().accessToken, "fake-new");
  });

  it("does not rewrite an unchanged login", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    const before = fs.statSync(host.copy).ino;
    host.sync();
    assert.equal(fs.statSync(host.copy).ino, before);
  });

  it("removes the copy after a sign-out", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    fs.rmSync(host.hostFile);
    host.sync();
    assert.equal(fs.existsSync(host.copy), false);
  });

  it("keeps the copy while the login is being rewritten", () => {
    const host = setup();
    host.signIn("fake-access");
    host.sync();
    fs.writeFileSync(host.hostFile, '{"claudeAi');
    host.sync();
    assert.equal(host.readCopy().accessToken, "fake-access");
  });

  it("reads the login from CLAUDE_CONFIG_DIR", () => {
    const host = setup();
    host.signIn("fake-access");
    const dir = syncClaudeLoginForPeer(host.sandboxDir, { env: { CLAUDE_CONFIG_DIR: path.dirname(host.hostFile) }, homeDir: "/nonexistent" });
    assert.equal(dir, path.dirname(host.copy));
  });
});

describe("peer container", () => {
  const runArgs = (extra: object) => buildPodmanRunArgs({
    imageTag: "localhost/pi-peer:abcdef012345", uid: 1000, gid: 1000, agentDir: "/tmp/agent", workspacePath: "/tmp/ws",
    cname: "worker-1", project: "demo", env: {}, ...extra,
  });

  it("mounts the login read-only", () => {
    assert.ok(runArgs({ hostClaudeDir: "/tmp/sandbox/host-claude" }).includes("/tmp/sandbox/host-claude:/opt/host-claude:ro"));
  });

  it("mounts nothing without a login", () => {
    assert.equal(runArgs({ hostClaudeDir: null }).some((arg: string) => arg.includes("host-claude")), false);
  });

  it("passes a long-lived token by name only", () => {
    const args = runArgs({ env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token" } }); // pragma: allowlist secret
    assert.deepEqual([args.includes("CLAUDE_CODE_OAUTH_TOKEN"), args.join(" ").includes("fake-token")], [true, false]);
  });

  it("sees a login that is renewed after the start", () => {
    const host = setup();
    host.signIn("fake-old");
    const hostClaudeDir = host.sync()!;
    const peerHome = makeTempDir("claude-peer-");
    execFileSync("bash", [ENTRYPOINT], {
      cwd: peerHome,
      env: isolatedChildEnv(peerHome, {
        PATH: process.env.PATH, PI_PEER_HOME: peerHome, PI_PEER_HOST_CLAUDE_DIR: hostClaudeDir,
        PI_PEER_GITCONFIG_SEED: path.join(peerHome, "none"), PI_PEER_GLOBAL_GITIGNORE: path.join(peerHome, "none"),
        PI_PEER_HOST_QODO_DIR: path.join(peerHome, "none"), PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
      }),
      stdio: "ignore",
    });
    host.signIn("fake-new");
    host.sync();
    assert.match(fs.readFileSync(path.join(peerHome, ".claude", ".credentials.json"), "utf8"), /fake-new/);
  });

  it("gets the provider without the SDK's own copies of claude", () => {
    const root = makeTempDir("claude-agent-");
    const hostAgentDir = path.join(root, "agent");
    const modules = path.join(hostAgentDir, "npm", "node_modules");
    const addPackage = (name: string, manifest: object) => {
      fs.mkdirSync(path.join(modules, name), { recursive: true });
      fs.writeFileSync(path.join(modules, name, "package.json"), JSON.stringify({ name, version: "1.0.0", ...manifest }));
    };
    addPackage("@myk-org/pi-claude-sdk", { dependencies: { "@anthropic-ai/claude-agent-sdk": "*" } });
    addPackage("@anthropic-ai/claude-agent-sdk", { optionalDependencies: { "@anthropic-ai/claude-agent-sdk-linux-x64": "*" } });
    addPackage("@anthropic-ai/claude-agent-sdk-linux-x64", {});
    fs.writeFileSync(path.join(hostAgentDir, "settings.json"), JSON.stringify({ packages: ["npm:@myk-org/pi-claude-sdk"] }));
    const { hostPackageMounts } = prepareSandboxAgentDir({ sandboxDir: path.join(root, "sandbox"), hostAgentDir, homeDir: root });
    assert.deepEqual(fs.readdirSync(path.join(hostPackageMounts[0]!.hostPath, "node_modules", "@anthropic-ai")), ["claude-agent-sdk"]);
  });
});
