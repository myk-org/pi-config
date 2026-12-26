/** The user's ChatGPT login in Podman peers (codex-acp). All tokens here are made up. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildPeerSpawn } from "../../../extensions/coms/coms-peers.js";
import { buildPodmanRunArgs, resolveCodexPeerLogin } from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const NOW = Date.now();

function homeWithLogin(expiresIn = 86_400_000): string {
  const home = makeTempDir("codex-peer-home-");
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor((NOW + expiresIn) / 1000) })).toString("base64url");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", OPENAI_API_KEY: "fake-key", // pragma: allowlist secret
    tokens: { access_token: `e30.${payload}.sig`, refresh_token: "fake-refresh", account_id: "a" }, // pragma: allowlist secret
  }));
  return home;
}
const decode = (login: string | undefined) => JSON.parse(Buffer.from(login ?? "", "base64").toString("utf8"));

describe("the codex login for a peer", () => {
  it("has the access token, but nothing that could end or outlive the user's own login", () => {
    const copy = decode(resolveCodexPeerLogin({ homeDir: homeWithLogin(), env: {} }));
    assert.deepEqual([copy.tokens.account_id, copy.tokens.refresh_token, copy.OPENAI_API_KEY], ["a", "", null]);
    assert.match(copy.tokens.access_token, /^e30\./);
  });

  it("is not copied without codex, or when the provider is turned off", () => {
    assert.equal(resolveCodexPeerLogin({ homeDir: makeTempDir("codex-peer-home-"), env: {} }), undefined);
    const home = homeWithLogin();
    assert.equal(resolveCodexPeerLogin({ homeDir: home, env: { PI_CODEX_ACP_ENABLED: "false" } }), undefined);
    fs.mkdirSync(path.join(home, ".pi"));
    fs.writeFileSync(path.join(home, ".pi", "pi-config-settings.json"), '{"codex_acp_enabled": false}');
    assert.equal(resolveCodexPeerLogin({ homeDir: home, env: {} }), undefined);
  });

  it("never appears in the arguments of podman", () => {
    const args = buildPodmanRunArgs({
      imageTag: "localhost/pi-peer:abcdef012345", uid: 1000, gid: 1000, agentDir: "/tmp/agent", workspacePath: "/tmp/ws",
      cname: "worker-1", project: "demo", env: { PI_PEER_CODEX_LOGIN: "fake-login" },
    });
    assert.deepEqual([args.includes("PI_PEER_CODEX_LOGIN"), args.join(" ").includes("fake-login")], [true, false]);
  });

  it("becomes a file that only the peer's user can read", () => {
    const peerHome = makeTempDir("codex-peer-");
    const repo = path.join(peerHome, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo, env: isolatedGitEnv() });
    const none = path.join(peerHome, "none");
    execFileSync("bash", [path.resolve("scripts/podman-peer-entrypoint.sh")], {
      cwd: repo,
      stdio: "ignore",
      env: isolatedChildEnv(peerHome, {
        PATH: process.env.PATH, PI_PEER_HOME: peerHome, PI_PEER_GITCONFIG_SEED: none, PI_PEER_GLOBAL_GITIGNORE: none, PI_PEER_HOST_QODO_DIR: none,
        PI_PEER_ENTRYPOINT_SETUP_ONLY: "1", PI_PEER_CODEX_LOGIN: Buffer.from("{}").toString("base64"),
      }),
    });
    const file = path.join(peerHome, ".codex", "auth.json");
    assert.deepEqual([fs.readFileSync(file, "utf8"), fs.statSync(file).mode & 0o777], ["{}", 0o600]);
  });
});

describe("starting a codex-acp peer", () => {
  const spawn = (home: string) => buildPeerSpawn("/opt/sup/coms-peer-supervisor.mjs", {
    cname: "worker", provider: "codex-acp", model: "gpt-6-luna", sandbox: "podman", image: "localhost/pi-peer:abcdef012345", env: { HOME: home },
  });
  const problem = (home: string) => {
    const plan = spawn(home);
    return plan.ok ? undefined : plan.message;
  };

  it("works with a login", () => assert.equal(problem(homeWithLogin()), undefined));
  it("is refused without one, and says how to sign in", () => assert.match(problem(makeTempDir("codex-peer-home-"))!, /codex login/));
  it("is refused when the login has ended", () => assert.match(problem(homeWithLogin(-1000))!, /expired/));
});
