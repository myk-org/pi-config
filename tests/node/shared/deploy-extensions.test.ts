import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DEPLOY_EXT_SRC = join(REPO_ROOT, "development", "deploy-extensions.sh");

interface DeployFixture {
  repoDir: string;
  homeDir: string;
  pkgDir: string;
  scriptPath: string;
}

function createDeployFixture(): DeployFixture {
  const root = makeTempDir("deploy-ext-");
  const repoDir = join(root, "repo");
  const homeDir = join(root, "home");
  const pkgDir = join(homeDir, ".pi", "agent", "npm", "node_modules", "pi-orchestrator-config");

  mkdirSync(join(repoDir, "development"), { recursive: true });
  const scriptPath = join(repoDir, "development", "deploy-extensions.sh");
  copyFileSync(DEPLOY_EXT_SRC, scriptPath);
  writeFileSync(join(repoDir, "settings-keys.json"), "{}\n", "utf8");
  mkdirSync(join(repoDir, "extensions", "orchestrator"), { recursive: true });
  writeFileSync(join(repoDir, "extensions", "orchestrator", "index.ts"), "// ok\n", "utf8");

  mkdirSync(join(pkgDir, "extensions"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), "{}\n", "utf8");

  return { repoDir, homeDir, pkgDir, scriptPath };
}

function runDeploy(fixture: DeployFixture) {
  return spawnSync("bash", [fixture.scriptPath], {
    cwd: fixture.repoDir,
    env: isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
    encoding: "utf8",
  });
}

describe("development/deploy-extensions.sh copy_glob and target guards", () => {
  it("skips a trailing directory entry in scripts/statuspage under set -e", () => {
    const fixture = createDeployFixture();
    const statuspageSrc = join(fixture.repoDir, "scripts", "statuspage");
    mkdirSync(join(statuspageSrc, "zzz_pycache"), { recursive: true });
    writeFileSync(join(statuspageSrc, "statuspage.py"), "# statuspage\n", "utf8");
    writeFileSync(join(statuspageSrc, "zzz_pycache", "dummy.pyc"), "bytecode", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "statuspage", "statuspage.py"), "utf8"), "# statuspage\n");
    assert.equal(existsSync(join(fixture.pkgDir, "scripts", "statuspage", "zzz_pycache")), false);
  });

  it("copies valid symlinked source files into the installed package", () => {
    const fixture = createDeployFixture();
    const externalFile = join(makeTempDir("deploy-ext-link-"), "linked-pitasks.ts");
    writeFileSync(externalFile, "// linked edit\n", "utf8");
    const pitasksSrc = join(fixture.repoDir, "extensions", "pitasks");
    mkdirSync(pitasksSrc, { recursive: true });
    symlinkSync(externalFile, join(pitasksSrc, "index.ts"));

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "extensions", "pitasks", "index.ts"), "utf8"), "// linked edit\n");
  });

  it("succeeds cleanly when a glob group only contains directories or matches zero files", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "shared", "ui", "__pycache__"), { recursive: true });

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(join(fixture.pkgDir, "extensions", "shared", "ui")), false);
  });

  it("refuses to deploy when PI_PKG_DIR resolves to a git worktree", () => {
    const fixture = createDeployFixture();
    writeFileSync(join(fixture.pkgDir, ".git"), "gitdir: /tmp/fake-worktree\n", "utf8");

    const res = runDeploy(fixture);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /git checkout\/worktree/);
  });
});
