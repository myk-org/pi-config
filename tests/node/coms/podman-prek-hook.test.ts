/**
 * Tests for Podman peer entrypoint `prek` / `pre-commit` hook auto-installation (#1689).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");

const CORE_PATH_TOOLS = [
  "awk", "basename", "bash", "cat", "chmod", "cp", "dirname", "env", "git",
  "grep", "head", "kill", "ln", "mkdir", "mktemp", "mv", "readlink",
  "realpath", "rm", "sed", "sh", "sleep", "tail", "touch", "tr", "wc",
] as const;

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

function writeFakeHookManager(binDir: string, name: "prek" | "pre-commit", logPath: string, exitCode = 0): void {
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, name);
  const body = exitCode === 0
    ? `if [ "\${1:-}" = "install" ]; then hook_dir="$(git rev-parse --git-path hooks)"; mkdir -p "$hook_dir"; printf '#!/usr/bin/env sh\\n# installed by ${name}\\n' > "$hook_dir/pre-commit"; chmod 755 "$hook_dir/pre-commit"; fi`
    : `exit ${exitCode}`;
  writeFileSync(binPath, `#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s:%s:%s\\n' ${JSON.stringify(name)} "$PWD" "$*" >> ${JSON.stringify(logPath)}\n${body}\n`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
}

function buildCoreBinDir(tmpRoot: string): string {
  const coreBin = join(tmpRoot, "core-bin");
  mkdirSync(coreBin, { recursive: true });
  const entries = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(Boolean);
  for (const tool of CORE_PATH_TOOLS) {
    for (const dir of entries) {
      const candidate = join(dir, tool);
      try {
        if (statSync(candidate).isFile()) {
          accessSync(candidate, fsConstants.X_OK);
          symlinkSync(candidate, join(coreBin, tool));
          break;
        }
      } catch { /* next */ }
    }
  }
  return coreBin;
}

function runSetup(cwd: string, peerHome: string, seedPath: string, pathEnv: string) {
  const r = spawnSync("bash", [ENTRYPOINT_PATH], {
    cwd, encoding: "utf8",
    env: isolatedChildEnv(peerHome, {
      PATH: pathEnv, PI_PEER_HOME: peerHome, PI_PEER_GITCONFIG_SEED: seedPath,
      PI_PEER_GLOBAL_GITIGNORE: join(peerHome, "none"), PI_PEER_HOST_QODO_DIR: join(peerHome, "none"),
      PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
    }),
  });
  return { status: r.status, stderr: r.stderr ?? "" };
}

describe("podman-peer-entrypoint.sh prek hook auto-install (#1689)", () => {
  it("installs via prek, falls back to pre-commit, and warns without aborting on non-zero exit", () => {
    const tmp = makeTempDir("podman-prek-run-");
    try {
      const coreBin = buildCoreBinDir(tmp);
      const seedPath = join(tmp, "gitconfig.seed");
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      for (const [tool, exitCode] of [["prek", 0], ["pre-commit", 0], ["prek", 1]] as const) {
        const sub = join(tmp, `${tool}-${exitCode}`);
        const repoDir = join(sub, "repo");
        const peerHome = join(sub, "home");
        const fakeBin = join(sub, "bin");
        const logPath = join(sub, "mgr.log");
        initTempGitRepo(repoDir);
        writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
        mkdirSync(peerHome, { recursive: true });
        writeFakeHookManager(fakeBin, tool, logPath, exitCode);

        const res = runSetup(repoDir, peerHome, seedPath, `${fakeBin}${delimiter}${coreBin}`);
        assert.equal(res.status, 0, `expected exit 0 for ${tool}(${exitCode}), stderr: ${res.stderr}`);
        if (exitCode === 0) {
          const hook = readFileSync(join(repoDir, ".git", "hooks", "pre-commit"), "utf8");
          assert.ok(hook.includes(`# installed by ${tool}`));
          assert.equal(readFileSync(logPath, "utf8").trim(), `${tool}:${repoDir}:install`);
        } else {
          assert.match(res.stderr, /\[entrypoint\] warning: prek install returned non-zero \(continuing\)/);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips installation when config absent, core.hooksPath set, hook exists, or outside git repo", () => {
    const tmp = makeTempDir("podman-prek-skip-");
    try {
      const coreBin = buildCoreBinDir(tmp);
      const seedPath = join(tmp, "gitconfig.seed");
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");

      const cases: Array<{ name: string; setup: (dir: string) => void; verify?: (dir: string) => void }> = [
        { name: "no-config", setup: (d) => initTempGitRepo(d) },
        {
          name: "hooks-path",
          setup: (d) => {
            initTempGitRepo(d);
            writeFileSync(join(d, ".pre-commit-config.yaml"), "repos: []\n");
            const custom = join(d, "..", "custom-hooks");
            mkdirSync(custom, { recursive: true });
            execFileSync("git", ["config", "core.hooksPath", custom], { cwd: d, env: isolatedGitEnv(), stdio: "ignore" });
          },
        },
        {
          name: "existing-hook",
          setup: (d) => {
            initTempGitRepo(d);
            writeFileSync(join(d, ".pre-commit-config.yaml"), "repos: []\n");
            writeFileSync(join(d, ".git", "hooks", "pre-commit"), "#!/usr/bin/env sh\n# custom\n", { mode: 0o755 });
          },
          verify: (d) => assert.equal(readFileSync(join(d, ".git", "hooks", "pre-commit"), "utf8"), "#!/usr/bin/env sh\n# custom\n"),
        },
        {
          name: "non-git",
          setup: (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, ".pre-commit-config.yaml"), "repos: []\n"); },
        },
      ];

      for (const c of cases) {
        const sub = join(tmp, c.name);
        const workDir = join(sub, "work");
        const peerHome = join(sub, "home");
        const fakeBin = join(sub, "bin");
        const logPath = join(sub, "mgr.log");
        c.setup(workDir);
        mkdirSync(peerHome, { recursive: true });
        writeFakeHookManager(fakeBin, "prek", logPath);

        const res = runSetup(workDir, peerHome, seedPath, `${fakeBin}${delimiter}${coreBin}`);
        assert.equal(res.status, 0, `${c.name}: ${res.stderr}`);
        assert.equal(existsSync(logPath), false, `${c.name}: prek should not run`);
        c.verify?.(workDir);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
