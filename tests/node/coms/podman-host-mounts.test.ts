import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { buildPodmanRunArgs, packHostMounts, prepareSandboxAgentDir } from "../../../scripts/podman-peer-image.mjs";
import {
  collectPodmanPassthroughEnvEntries,
  formatGitconfigSeed,
  listHostHomeMounts,
  readHostGitConfig,
  type HostMount,
} from "../../../extensions/shared/podman-peer-spec.cjs";
import { buildRemoteGitCloneScript } from "../../../extensions/coms/coms-peers.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-host-mounts-")));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

/** Read a file as a process in the container would: through the mounts, and following links there. */
function readInContainer(mounts: readonly HostMount[], file: string, base = "", hops = 0): string | null {
  if (hops > 20) return null;
  const parts = file.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const current = `/${parts.slice(0, i).join("/")}`;
    const mount = mounts.filter((m) => current === m.containerPath || current.startsWith(`${m.containerPath}/`))
      .sort((a, b) => b.containerPath.length - a.containerPath.length)[0];
    if (!mount) continue;
    const onHost = path.join(base, mount.hostPath, current.slice(mount.containerPath.length));
    const stat = fs.lstatSync(onHost, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) {
      const target = path.resolve(path.dirname(current), fs.readlinkSync(onHost));
      return readInContainer(mounts, path.join(target, ...parts.slice(i)), base, hops + 1);
    }
    if (i === parts.length) return stat.isFile() ? fs.readFileSync(onHost, "utf8") : null;
  }
  return null;
}

const quiet = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false };

function prepare(home: string, extra: object = {}) {
  return prepareSandboxAgentDir({
    sandboxDir: path.join(home, ".pi", "sandboxes", "demo"), hostAgentDir: path.join(home, ".pi", "agent"),
    homeDir: home, env: {}, logger: quiet, ...extra,
  });
}

/** The mounts of a local peer, with its Pi folder itself. */
function withAgentDir({ hostMounts, agentDir }: ReturnType<typeof prepare>): HostMount[] {
  return [...hostMounts, { hostPath: agentDir, containerPath: "/home/peer/.pi/agent", readOnly: false }];
}

describe("what a Podman peer has", () => {
  it("is the user's own files, not copies: Pi folder, keys and logins", () => {
    const home = makeTempDir();
    const files = {
      ".pi/pi-config-settings.json": "{}", ".pi/skills/one/SKILL.md": "one", ".agents/skills/two/SKILL.md": "two",
      ".pi/agent/auth.json": "auth", ".pi/agent/mcp-auth.json": "mcp-auth", ".pi/agent/mcp.json": "mcp", ".pi/agent/AGENTS.md": "mine",
      ".pi/agent/skills/three/.env": "KEY=1", ".pi/agent/rules/r.md": "rule", ".pi/agent/extensions/mine/cache/index.ts": "ext",
      ".pi/agent/extensions/config.json": "cfg", ".ssh/id_ed25519": "key", ".config/gh/hosts.yml": "gh", ".netrc": "netrc",
    };
    write(home, files);
    const prepared = prepare(home);
    const { hostMounts, agentDir } = prepared;
    for (const [rel, content] of Object.entries(files)) {
      assert.equal(readInContainer(withAgentDir(prepared), `/home/peer/${rel}`), content, rel);
    }
    // Config files name keys with the full path of the host.
    assert.equal(readInContainer(hostMounts, path.join(home, ".ssh/id_ed25519")), "key");
    fs.writeFileSync(path.join(home, ".pi/agent/skills/three/.env"), "KEY=2");
    assert.equal(readInContainer(hostMounts, "/home/peer/.pi/agent/skills/three/.env"), "KEY=2");
    assert.deepEqual(hostMounts.filter((m) => m.readOnly), []);

    const args = buildPodmanRunArgs({ imageTag: "localhost/pi-peer:abcdef012345", agentDir, workspacePath: "/tmp/ws", cname: "w", project: "p", env: {}, hostMounts });
    assert.ok(args.includes(`${home}/.ssh:/home/peer/.ssh:rw`));

    // Podman needs an empty file to mount on; a file that is gone leaves none.
    assert.equal(fs.readFileSync(path.join(agentDir, "mcp.json"), "utf8"), "");
    fs.rmSync(path.join(home, ".pi/agent/mcp.json"));
    prepare(home);
    assert.equal(fs.existsSync(path.join(agentDir, "mcp.json")), false);
  });

  it("gets the settings without the hub tokens of the host, which may do everything on the hub", () => {
    const home = makeTempDir();
    const file = (hub: string, remote: string) => `{\n  // mine\n  "dco": true,\n  "pi_ws_hub_token": "${hub}",\n  "pi_ws_remote_token" : "${remote}"\n}\n`;
    for (const name of ["pi-config-settings.json", "pi-config-settings.jsonc"]) write(home, { [`.pi/${name}`]: file('a\\"b', "secret") });
    const { hostMounts } = prepare(home);
    for (const name of ["pi-config-settings.json", "pi-config-settings.jsonc"]) {
      assert.equal(readInContainer(hostMounts, `/home/peer/.pi/${name}`), file("", ""));
      assert.equal(fs.readFileSync(path.join(home, ".pi", name), "utf8"), file('a\\"b', "secret"));
    }
  });

  it("renews logins under the lock of the host's sessions", () => {
    const home = makeTempDir();
    write(home, { "logins/auth.json": "auth", ".pi/agent/.approval-hmac-key": "secret", ".pi/agent/mcp-auth.json": "mcp" });
    fs.symlinkSync(path.join(home, "logins/auth.json"), path.join(home, ".pi/agent/auth.json"));
    const prepared = prepare(home);
    // The lock is a folder next to the file that the link leads to, so that folder has to be the host's.
    for (const [name, folder] of [["auth", "logins"], ["mcp-auth", ".pi/agent"]] as const) {
      assert.equal(fs.readlinkSync(path.join(prepared.agentDir, `${name}.json`)), `/opt/host-login/${name}/${name}.json`);
      assert.equal(prepared.hostMounts.find((m) => m.containerPath === `/opt/host-login/${name}`)?.hostPath, path.join(home, folder));
    }
    assert.equal(prepared.hostMounts.find((m) => m.containerPath.endsWith("/.approval-hmac-key"))?.hostPath, "/dev/null");
    // Without a login on the host, nothing stays behind.
    fs.rmSync(path.join(home, ".pi/agent/auth.json"));
    assert.equal(fs.lstatSync(path.join(prepare(home).agentDir, "auth.json"), { throwIfNoEntry: false }), undefined);
  });

  it("has what links lead to, wherever that is", () => {
    const home = makeTempDir();
    const elsewhere = makeTempDir();
    write(home, { ".pi/agent/skills/own/SKILL.md": "own", "tools/skills/a/SKILL.md": "a", "tools/ssh/config": "ssh", "tools/shared/note.md": "note" });
    write(elsewhere, { "b/SKILL.md": "b", "AGENTS.md": "mine" });
    const link = (target: string, rel: string) => {
      fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      fs.symlinkSync(target, path.join(home, rel));
    };
    link(path.join(home, "tools/skills/a"), ".pi/agent/skills/absolute");
    link("../../../tools/skills/a", ".pi/agent/skills/relative");
    link(path.join(elsewhere, "b"), "tools/skills/b");
    link(path.join(home, "tools/skills/b"), ".pi/agent/skills/chain");
    link(path.join(home, "tools/shared"), "tools/skills/a/shared");
    link(path.join(elsewhere, "AGENTS.md"), ".pi/agent/AGENTS.md");
    link("../tools/ssh/config", ".ssh/config");
    link(home, ".pi/agent/skills/home");
    link(path.join(home, ".pi/agent/skills"), ".pi/agent/skills/loop");
    link("/etc", ".pi/agent/skills/etc");

    const { hostMounts } = prepare(home);
    for (const [file, content] of Object.entries({
      ".pi/agent/skills/own/SKILL.md": "own", ".pi/agent/skills/absolute/SKILL.md": "a", ".pi/agent/skills/relative/SKILL.md": "a",
      ".pi/agent/skills/chain/SKILL.md": "b", ".pi/agent/skills/absolute/shared/note.md": "note", ".pi/agent/AGENTS.md": "mine", ".ssh/config": "ssh",
    })) {
      assert.equal(readInContainer(hostMounts, `/home/peer/${file}`), content, file);
    }
    // Neither the whole home folder nor the container's own system folders.
    assert.deepEqual(hostMounts.filter((m) => m.hostPath === home || m.containerPath === "/etc"), []);
  });

  it("has the user's environment, but not what describes the host", () => {
    const home = makeTempDir();
    write(home, { "keys/cloud.json": "cloud", ".kube/config": "kube", "tools/bin/x": "" });
    const env = {
      MY_TOKEN: "t", AWS_PROFILE: "dev", GOOGLE_APPLICATION_CREDENTIALS: path.join(home, "keys/cloud.json"), KUBECONFIG: path.join(home, ".kube/config"),
      PI_LOG_LEVEL: "debug", PATH: "/usr/bin", HOME: home, PI_MODEL: "m", LD_PRELOAD: "x", TOOLS_HOME: path.join(home, "tools"), "BASH_FUNC_x%%": "()",
    };
    const hostMounts = listHostHomeMounts({ homeDir: home, env });
    const passed = collectPodmanPassthroughEnvEntries({ env, hostMounts }).map(([key]) => key);
    assert.deepEqual(passed.sort(), ["AWS_PROFILE", "GOOGLE_APPLICATION_CREDENTIALS", "KUBECONFIG", "MY_TOKEN", "PI_LOG_LEVEL"]);
    assert.equal(readInContainer(hostMounts, env.GOOGLE_APPLICATION_CREDENTIALS), "cloud");
  });

  it("has the user's git config", () => {
    const home = makeTempDir();
    write(home, {
      ".gitconfig": '[include]\n\tpath = more\n[url "git@github.com:"]\n\tinsteadOf = "https://github.com/"\n[core]\n\thooksPath = ~/hooks\n\texcludesFile = ~/ignore\n[alias]\n\tsay = "!echo \\"a\\\\\\\\b\\""\n[user]\n\tname = Global\n[safe]\n\tdirectory = ~/other-repo\n',
      "other-repo/a": "", more: "[push]\n\tautoSetupRemote\n", "hooks/pre-commit": "hook",
    });
    const env = { ...isolatedGitEnv(), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") };
    const hostConfig = readHostGitConfig({ homeDir: home, env });
    const seed = path.join(home, "seed");
    fs.writeFileSync(seed, formatGitconfigSeed({ name: "Dev", email: "dev@example.com" }, { hostConfig }));
    const get = (file: string, key: string) => execFileSync("git", ["config", "-f", file, "--get", key], { encoding: "utf8", env }).trim();
    assert.equal(get(seed, "url.git@github.com:.insteadOf"), "https://github.com/");
    assert.equal(get(seed, "alias.say"), get(path.join(home, ".gitconfig"), "alias.say"));
    assert.equal(get(seed, "push.autosetupremote"), "");
    assert.equal(get(seed, "user.name"), "Dev");
    assert.equal(get(seed, "core.hooksPath"), path.join(home, "hooks"));
    assert.equal(hostConfig.some((entry) => entry.key === "core.excludesfile"), false);
    assert.equal(readInContainer(listHostHomeMounts({ homeDir: home, env }), path.join(home, "hooks/pre-commit")), "hook");
    assert.equal(listHostHomeMounts({ homeDir: home, env }).some((mount) => mount.hostPath.endsWith("other-repo")), false);
  });

  it("has the MCP servers that are scripts of the user, with their project", () => {
    const home = makeTempDir();
    const args = (...names: string[]) => names.map((name) => path.join(home, name));
    write(home, {
      "tools/server/package.json": "{}", "tools/server/dist/main.js": "", "bin/alone": "",
      ".pi/agent/mcp.json": JSON.stringify({ mcpServers: { a: { command: "node", args: args("tools/server/dist/main.js") }, b: { command: args("bin/alone")[0] } } }),
    });
    const hostPaths = listHostHomeMounts({ homeDir: home, env: { ...isolatedGitEnv(), SSH_AUTH_SOCK: "", XDG_RUNTIME_DIR: "" } }).map((mount) => mount.hostPath);
    assert.deepEqual(hostPaths.filter((p) => !p.includes(".pi")).sort(), args("bin/alone", "tools/server"));
  });
});

describe("a peer on another machine", () => {
  it("gets the same as a local peer", () => {
    const home = makeTempDir();
    write(home, {
      ".pi/agent/skills/a/SKILL.md": "a", ".pi/agent/auth.json": "auth", ".ssh/id_ed25519": "key", ".kube/config": "kube", ".kube/cache/big": "big",
      ".pi/agent/extensions/mine/cache/index.ts": "ext", "tools/s/SKILL.md": "linked", "pkg/package.json": '{"name":"pkg"}',
      ".pi/agent/settings.json": JSON.stringify({ defaultModel: "m", retry: { enabled: true }, shellPath: "/bin/zsh", packages: ["npm:other", "~/pkg"] }),
    });
    fs.chmodSync(path.join(home, ".ssh/id_ed25519"), 0o600);
    fs.symlinkSync(path.join(home, "tools/s"), path.join(home, ".pi/agent/skills/linked"));
    write(home, { "elsewhere/models.json": "models" });
    fs.symlinkSync(path.join(home, "elsewhere/models.json"), path.join(home, ".pi/agent/models.json"));

    const prepared = prepare(home);
    const local = withAgentDir(prepared);
    const outDir = path.join(makeTempDir(), "out");
    fs.mkdirSync(outDir);
    const packed = packHostMounts({ outDir, hostAgentDir: path.join(home, ".pi/agent"), homeDir: home, env: {}, workspacePath: "/workspace", logger: quiet });

    // A remote peer has the login itself; there are no other sessions to share a lock with.
    const others = (mounts: readonly HostMount[]) => mounts.map((m) => m.containerPath).filter((p) => !/^\/opt\/host-login\/|\/auth\.json$/.test(p));
    assert.deepEqual(others(packed), others(prepared.hostMounts));
    for (const file of [".pi/agent/skills/a/SKILL.md", ".pi/agent/skills/linked/SKILL.md", ".pi/agent/auth.json", ".pi/agent/models.json", ".ssh/id_ed25519", ".kube/config", ".pi/agent/extensions/mine/cache/index.ts"]) {
      assert.equal(readInContainer(packed, `/home/peer/${file}`, outDir), readInContainer(local, `/home/peer/${file}`), file);
      assert.notEqual(readInContainer(packed, `/home/peer/${file}`, outDir), null, file);
    }
    assert.equal(readInContainer(packed, "/home/peer/.kube/cache/big", outDir), null);
    // The copies are changed before they are sent, so none may be a link to the user's own file.
    assert.deepEqual(packed.filter((m) => fs.lstatSync(path.join(outDir, m.hostPath)).isSymbolicLink()), []);
    const ssh = packed.find((m) => m.containerPath === "/home/peer/.ssh")!;
    assert.equal(fs.statSync(path.join(outDir, ssh.hostPath, "id_ed25519")).mode & 0o777, 0o600);

    const settings = JSON.parse(fs.readFileSync(path.join(outDir, "agent/settings.json"), "utf8"));
    assert.deepEqual([settings.defaultModel, settings.retry, settings.shellPath], ["m", { enabled: true }, undefined]);
    assert.equal(settings.packages[3], "npm:other");
    assert.equal(readInContainer(packed, `${settings.packages[4]}/package.json`, outDir), '{"name":"pkg"}');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, "agent/trust.json"), "utf8")), { "/workspace": true });
  });

  it("brings memory, the project's own files and commits that are not pushed", () => {
    const home = makeTempDir();
    const repo = path.join(home, "repo");
    const origin = path.join(home, "origin.git");
    write(home, { ".pi/agent/settings.json": "{}", ".pi/memory/topics/lessons.md": "global", ".pi/data/log.jsonl": "x" });
    write(repo, { "a.txt": "1", ".pi/rules/tracked.md": "committed" });
    const env = { ...isolatedGitEnv(), GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com" };
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim();
    execFileSync("git", ["init", "-q", "--bare", origin], { env });
    git("init", "-q", "-b", "main");
    git("add", "-f", "a.txt", ".pi/rules/tracked.md");
    git("commit", "-qm", "first");
    git("remote", "add", "origin", origin);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    git("commit", "-q", "--allow-empty", "-m", "not pushed");
    write(repo, { ".pi/rules/tracked.md": "changed here", ".pi/skills/mine/SKILL.md": "skill", ".pi/memory/topics/lessons.md": "project" });
    fs.mkdirSync(path.join(repo, ".pi/data"));
    const db = new DatabaseSync(path.join(repo, ".pi/data/state.db"));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES ('in the log');");

    const outDir = path.join(makeTempDir(), "peer");
    fs.mkdirSync(outDir);
    const mounts = packHostMounts({ outDir, hostAgentDir: path.join(home, ".pi/agent"), homeDir: home, sourceCwd: repo, env: {}, workspacePath: "/workspace", logger: quiet });
    db.close();
    assert.equal(readInContainer(mounts, "/home/peer/.pi/memory/topics/lessons.md", outDir), "global");
    assert.equal(readInContainer(mounts, "/home/peer/.pi/data/log.jsonl", outDir), "x");

    const ws = path.join(outDir, "workspace");
    const envFile = path.join(outDir, "peer.env");
    const script = buildRemoteGitCloneScript({
      envFile, workspaceDir: ws, askpassPath: path.join(outDir, "askpass"), httpsUrl: origin, branch: "main", headSha: git("rev-parse", "HEAD"), packedDir: outDir,
    });
    fs.writeFileSync(envFile, "");
    execFileSync("/bin/sh", ["-c", script], { stdio: "pipe", env });
    const read = (file: string) => fs.readFileSync(path.join(ws, file), "utf8");
    assert.equal(execFileSync("git", ["-C", ws, "log", "--format=%s"], { encoding: "utf8", env }), "not pushed\nfirst\n");
    assert.equal(execFileSync("git", ["-C", ws, "status", "--porcelain"], { encoding: "utf8", env }), "");
    assert.deepEqual([read(".pi/rules/tracked.md"), read(".pi/skills/mine/SKILL.md"), read(".pi/memory/topics/lessons.md")], ["committed", "skill", "project"]);
    const copy = new DatabaseSync(path.join(ws, ".pi/data/state.db"));
    assert.equal(copy.prepare("SELECT v FROM t").get()!.v, "in the log");
    copy.close();
    assert.deepEqual(["project", "repo.bundle"].filter((name) => fs.existsSync(path.join(outDir, name))), []);
  });
});
