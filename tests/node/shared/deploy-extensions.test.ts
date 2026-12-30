import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DEPLOY_ALL_SRC = join(REPO_ROOT, "development", "deploy-all.sh");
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

  it("deploys ws-hub extension files into the installed package", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.repoDir, "extensions", "ws-hub", "index.ts"), "// ws-hub ext\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "extensions", "ws-hub", "index.ts"), "utf8"), "// ws-hub ext\n");
  });

  it("deploys pi-ws-server daemon scripts into the installed package", () => {
    const fixture = createDeployFixture();
    const hubSrc = join(fixture.repoDir, "scripts", "ws-hub");
    mkdirSync(hubSrc, { recursive: true });
    writeFileSync(join(hubSrc, "hub.ts"), "// hub\n", "utf8");
    writeFileSync(join(fixture.repoDir, "scripts", "pi-ws-server.ts"), "// ws server\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "pi-ws-server.ts"), "utf8"), "// ws server\n");
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "ws-hub", "hub.ts"), "utf8"), "// hub\n");
  });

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
  it("copies extensions/shared .cjs/.d.cts files (#1958)", async () => {
    const fixture = createDeployFixture();
    const srcShared = join(fixture.repoDir, "extensions", "shared");
    mkdirSync(srcShared, { recursive: true });
    writeFileSync(join(srcShared, "podman-peer-spec.cjs"), "module.exports = { ok: true };\n", "utf8");
    writeFileSync(join(srcShared, "podman-peer-spec.d.cts"), "export declare const ok: boolean;\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const deployedShared = join(fixture.pkgDir, "extensions", "shared");
    assert.equal(readFileSync(join(deployedShared, "podman-peer-spec.cjs"), "utf8"), "module.exports = { ok: true };\n");
    assert.equal(readFileSync(join(deployedShared, "podman-peer-spec.d.cts"), "utf8"), "export declare const ok: boolean;\n");
  });

  it("prunes stale .cjs/.d.cts files absent from source (#1958)", async () => {
    const fixture = createDeployFixture();
    const deployedShared = join(fixture.pkgDir, "extensions", "shared");
    mkdirSync(deployedShared, { recursive: true });
    const staleCjs = join(deployedShared, "stale-removed-helper.cjs");
    const staleDcts = join(deployedShared, "stale-removed-helper.d.cts");
    writeFileSync(staleCjs, "module.exports = {};\n", "utf8");
    writeFileSync(staleDcts, "export {};\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleCjs), false, "must prune stale .cjs files absent from source");
    assert.equal(existsSync(staleDcts), false, "must prune stale .d.cts files absent from source");
  });

  it("builds and cleanly deploys extensions-dist and syncs package.json pi field (#2042)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/sub", { recursive: true });',
        'writeFileSync("extensions-dist/index.mjs", "export default function () { return \\"built\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/sub/mod.mjs", "export const ok = true;\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"111111111111\\"}\\n", "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "9.9.9-dev",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "8.11.0",
          dependencies: { ws: "^8.0.0" },
          pi: { extensions: ["./extensions"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    // Pre-populate stale module in target extensions-dist to verify clean swap.
    mkdirSync(join(fixture.pkgDir, "extensions-dist"), { recursive: true });
    const staleDist = join(fixture.pkgDir, "extensions-dist", "stale.mjs");
    writeFileSync(staleDist, "// stale\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleDist), false, "stale files in extensions-dist must not linger");
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "built"; }\n',
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "sub", "mod.mjs"), "utf8"),
      "export const ok = true;\n",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"111111111111"}\n',
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.equal(deployedPkg.version, "8.11.0", "must preserve installed package version");
    assert.deepEqual(deployedPkg.dependencies, { ws: "^8.0.0" }, "must preserve installed dependencies");
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] });

    // Running again with EXTENSIONS_DIST_BUILT=1 must preserve pre-built extensions-dist/ files
    // without re-running build-extensions.mjs and overwriting them.
    writeFileSync(
      join(fixture.repoDir, "extensions-dist", "index.mjs"),
      'export default function () { return "prebuilt"; }\n',
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "extensions-dist", "build-id.json"),
      '{"buildId":"222222222222"}\n',
      "utf8",
    );
    const resSkip = await runDeployAsync(
      fixture,
      isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1", EXTENSIONS_DIST_BUILT: "1" }),
    );
    assert.equal(resSkip.status, 0, resSkip.stderr || resSkip.stdout);
    assert.equal(
      readFileSync(join(fixture.repoDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "prebuilt"; }\n',
      "EXTENSIONS_DIST_BUILT=1 must not overwrite pre-built repo extensions-dist/ files",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "prebuilt"; }\n',
      "EXTENSIONS_DIST_BUILT=1 must deploy the pre-built extensions-dist/ files intact",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"222222222222"}\n',
    );
  });

  it("deploy-all.sh builds and deploys extensions-dist without overwriting via deploy-extensions.sh (#2042)", () => {
    const fixture = createDeployFixture();
    const devDir = join(fixture.repoDir, "development");
    copyFileSync(DEPLOY_ALL_SRC, join(devDir, "deploy-all.sh"));
    for (const sub of [
      "deploy-python.sh",
      "deploy-agents.sh",
      "deploy-prompts.sh",
      "deploy-rules.sh",
      "deploy-skills.sh",
      "deploy-pidash.sh",
      "deploy-pidiff.sh",
      "deploy-remote.sh",
    ]) {
      writeFileSync(join(devDir, sub), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    }
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist", { recursive: true });',
        'const marker = existsSync("extensions-dist/index.mjs") ? "rebuilt-twice" : "built-once";',
        'writeFileSync("extensions-dist/index.mjs", `export default function () { return ${JSON.stringify(marker)}; }\\n`, "utf8");',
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
    mkdirSync(join(fixture.pkgDir, "extensions-dist"), { recursive: true });
    const staleDist = join(fixture.pkgDir, "extensions-dist", "stale.mjs");
    writeFileSync(staleDist, "// stale\n", "utf8");

    const res = spawnSync("bash", [join(devDir, "deploy-all.sh")], {
      cwd: fixture.repoDir,
      env: isolatedChildEnv(fixture.homeDir),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleDist), false, "deploy-all.sh must prune stale files in extensions-dist");
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "built-once"; }\n',
      "deploy-all.sh must build extensions-dist once and preserve it through deploy-extensions.sh",
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions-dist/index.mjs"] });
  });

  it("reverts pi.extensions to ./extensions and removes stale extensions-dist when build-extensions.mjs is absent (#2042)", async () => {
    const fixture = createDeployFixture();
    assert.equal(
      existsSync(join(fixture.repoDir, "scripts", "build-extensions.mjs")),
      false,
      "fixture repoDir must not contain scripts/build-extensions.mjs",
    );
    writeFileSync(
      join(fixture.pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "8.11.0",
          dependencies: { ws: "^8.0.0" },
          pi: { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    mkdirSync(join(fixture.pkgDir, "extensions-dist", "sub"), { recursive: true });
    writeFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "export default function () {}\n", "utf8");
    writeFileSync(join(fixture.pkgDir, "extensions-dist", "sub", "mod.js"), "export const stale = true;\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(
      existsSync(join(fixture.pkgDir, "extensions-dist")),
      false,
      "stale $PI_PKG_DIR/extensions-dist must be removed when build-extensions.mjs is absent",
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.equal(deployedPkg.version, "8.11.0", "must preserve installed package version");
    assert.deepEqual(deployedPkg.dependencies, { ws: "^8.0.0" }, "must preserve installed dependencies");
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions"], prompts: ["./prompts"] });
  });

  it("atomically deploys content-addressed extensions-dist/<buildId>/ while retaining the previous build (#2048)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/bbbbbbbbbbbb/coms", { recursive: true });',
        'writeFileSync("extensions-dist/package.json", "{\\n  \\"type\\": \\"module\\"\\n}\\n", "utf8");',
        'writeFileSync("extensions-dist/bbbbbbbbbbbb/coms/index.js", "export default function () { return \\"v2\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/index.mjs", "export default async function () {}\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"bbbbbbbbbbbb\\"}\\n", "utf8");',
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
    // Pre-populate previous content-addressed build dir in target pkgDir.
    mkdirSync(join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms"), { recursive: true });
    writeFileSync(
      join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms", "index.js"),
      'export default function () { return "v1"; }\n',
      "utf8",
    );
    writeFileSync(
      join(fixture.pkgDir, "extensions-dist", "build-id.json"),
      '{"buildId":"aaaaaaaaaaaa"}\n',
      "utf8",
    );

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms", "index.js"), "utf8"),
      'export default function () { return "v1"; }\n',
      "previous <oldBuildId>/ directory must be retained within the 2-build window for live sessions",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "bbbbbbbbbbbb", "coms", "index.js"), "utf8"),
      'export default function () { return "v2"; }\n',
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"bbbbbbbbbbbb"}\n',
    );
  });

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
