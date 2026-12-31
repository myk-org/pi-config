import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

function createDeployFixture(homeDir?: string): DeployFixture {
  const root = makeTempDir("deploy-ext-");
  const repoDir = join(root, "repo");
  const resolvedHomeDir = homeDir ?? join(root, "home");
  const pkgDir = join(resolvedHomeDir, ".pi", "agent", "npm", "node_modules", "pi-orchestrator-config");

  mkdirSync(join(repoDir, "development"), { recursive: true });
  const scriptPath = join(repoDir, "development", "deploy-extensions.sh");
  copyFileSync(DEPLOY_EXT_SRC, scriptPath);
  writeFileSync(join(repoDir, "settings-keys.json"), "{}\n", "utf8");
  mkdirSync(join(repoDir, "extensions", "orchestrator"), { recursive: true });
  writeFileSync(join(repoDir, "extensions", "orchestrator", "index.ts"), "// ok\n", "utf8");

  mkdirSync(join(pkgDir, "extensions"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), "{}\n", "utf8");

  return { repoDir, homeDir: resolvedHomeDir, pkgDir, scriptPath };
}

function runDeploy(fixture: DeployFixture) {
  return spawnSync("bash", [fixture.scriptPath], {
    cwd: fixture.repoDir,
    env: isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
    encoding: "utf8",
  });
}

function runDeployAsync(
  fixture: DeployFixture,
  env: NodeJS.ProcessEnv = isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [fixture.scriptPath], {
      cwd: fixture.repoDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", () => resolve({ status: child.exitCode, stdout, stderr }));
  });
}

describe("development/deploy-extensions.sh copy_glob and target guards", () => {
  it("prunes stale .ts files from ws-hub install directories during deploy", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.repoDir, "extensions", "ws-hub", "index.ts"), "// ws-hub ext\n", "utf8");
    mkdirSync(join(fixture.repoDir, "scripts", "ws-hub"), { recursive: true });
    writeFileSync(join(fixture.repoDir, "scripts", "ws-hub", "hub.ts"), "// hub\n", "utf8");
    mkdirSync(join(fixture.pkgDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.pkgDir, "extensions", "ws-hub", "stale.ts"), "// stale\n", "utf8");
    mkdirSync(join(fixture.pkgDir, "scripts", "ws-hub"), { recursive: true });
    writeFileSync(join(fixture.pkgDir, "scripts", "ws-hub", "stale.ts"), "// stale\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(join(fixture.pkgDir, "extensions", "ws-hub", "stale.ts")), false);
    assert.equal(existsSync(join(fixture.pkgDir, "scripts", "ws-hub", "stale.ts")), false);
  });

  it("refuses to deploy when PI_PKG_DIR resolves to a git worktree", () => {
    const fixture = createDeployFixture();
    writeFileSync(join(fixture.pkgDir, ".git"), "gitdir: /tmp/fake-worktree\n", "utf8");

    const res = runDeploy(fixture);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /git checkout\/worktree/);
  });
});

describe("extension files and extensions-dist", () => {
  it("retains active plus 2 most recent previous <buildId>/ dirs while pruning older builds (#2048)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/444444444444/coms", { recursive: true });',
        // Also simulate a repo-side retained previous build that deploy should not blindly copy over.
        'mkdirSync("extensions-dist/000000000000/coms", { recursive: true });',
        'writeFileSync("extensions-dist/000000000000/coms/index.js", "export default function () { return \\"repo-old\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/package.json", "{\\n  \\"type\\": \\"module\\"\\n}\\n", "utf8");',
        'writeFileSync("extensions-dist/444444444444/coms/index.js", "export default function () { return \\"v4\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/index.mjs", "export default async function () {}\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"444444444444\\"}\\n", "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const distDir = join(fixture.pkgDir, "extensions-dist");
    const preExisting = [
      { id: "111111111111", ts: 1_700_000_100 },
      { id: "222222222222", ts: 1_700_000_200 },
      { id: "333333333333", ts: 1_700_000_300 },
    ] as const;
    for (const item of preExisting) {
      const buildRoot = join(distDir, item.id);
      mkdirSync(join(buildRoot, "coms"), { recursive: true });
      writeFileSync(join(buildRoot, "coms", "index.js"), `export const id = "${item.id}";\n`, "utf8");
      const when = new Date(item.ts * 1000);
      utimesSync(buildRoot, when, when);
    }
    writeFileSync(join(distDir, "stale-root.mjs"), "// stale\n", "utf8");
    writeFileSync(join(distDir, "build-id.json"), '{"buildId":"333333333333"}\n', "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);

    assert.equal(existsSync(join(distDir, "444444444444", "coms", "index.js")), true, "active build must exist");
    assert.equal(existsSync(join(distDir, "333333333333", "coms", "index.js")), true, "most recent previous build must be retained");
    assert.equal(existsSync(join(distDir, "222222222222", "coms", "index.js")), true, "2nd most recent previous build must be retained");
    assert.equal(existsSync(join(distDir, "111111111111")), false, "3rd oldest previous build must be pruned");
    assert.equal(existsSync(join(distDir, "000000000000")), false, "repo-local previous build must not be copied into target");
    assert.equal(existsSync(join(distDir, "stale-root.mjs")), false, "stale root files must be pruned");
    assert.equal(readFileSync(join(distDir, "build-id.json"), "utf8"), '{"buildId":"444444444444"}\n');
  });
});
