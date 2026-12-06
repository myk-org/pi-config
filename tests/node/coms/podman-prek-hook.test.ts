/**
 * Focused single-behavior unit tests for Podman peer entrypoint `prek` /
 * `pre-commit` hook auto-installation (#1689).
 * Run with: node scripts/run-guarded-tests.mjs node --import tsx --test tests/node/coms/podman-prek-hook.test.ts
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
	"awk",
	"basename",
	"bash",
	"cat",
	"chmod",
	"cp",
	"dirname",
	"env",
	"git",
	"grep",
	"head",
	"kill",
	"ln",
	"mkdir",
	"mktemp",
	"mv",
	"readlink",
	"realpath",
	"rm",
	"sed",
	"sh",
	"sleep",
	"tail",
	"touch",
	"tr",
	"wc",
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

function writeFakeHookManager(
	binDir: string,
	name: "prek" | "pre-commit",
	opts: { logPath: string; exitCode?: number } = { logPath: "" },
): string {
	mkdirSync(binDir, { recursive: true });
	const binPath = join(binDir, name);
	const exitCode = opts.exitCode ?? 0;
	const script = [
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		`printf '%s:%s:%s\\n' ${JSON.stringify(name)} "$PWD" "$*" >> ${JSON.stringify(opts.logPath)}`,
		...(exitCode === 0
			? [
				'if [ "${1:-}" = "install" ]; then',
				'  hook_dir="$(git rev-parse --git-path hooks)"',
				'  mkdir -p "$hook_dir"',
				`  printf '#!/usr/bin/env sh\\n# installed by ${name}\\n' > "$hook_dir/pre-commit"`,
				'  chmod 755 "$hook_dir/pre-commit"',
				"fi",
			]
			: [`exit ${exitCode}`]),
		"",
	].join("\n");
	writeFileSync(binPath, script, { mode: 0o755 });
	chmodSync(binPath, 0o755);
	return binPath;
}

function resolveExecutable(name: string, pathEntries: string[]): string | null {
	for (const dir of pathEntries) {
		const candidate = join(dir, name);
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Continue searching remaining PATH directories.
		}
	}
	return null;
}

/**
 * Build an isolated temp bin dir symlinking core POSIX/Git tools resolved from
 * `sourcePath` (excluding `blockedNames`), so tests never drop `/usr/bin` when
 * `pre-commit` or `prek` lives alongside `cp`/`git` (e.g. Fedora RPM `/usr/bin/pre-commit`).
 */
function buildIsolatedPath(
	tmpRoot: string,
	blockedNames: string[],
	sourcePath = process.env.PATH ?? "/usr/bin:/bin",
): string {
	const coreBin = join(tmpRoot, "core-bin");
	rmSync(coreBin, { recursive: true, force: true });
	mkdirSync(coreBin, { recursive: true });
	const blocked = new Set(blockedNames);
	const pathEntries = sourcePath.split(delimiter).filter(Boolean);
	for (const tool of CORE_PATH_TOOLS) {
		if (blocked.has(tool)) continue;
		const resolved = resolveExecutable(tool, pathEntries);
		if (!resolved) continue;
		symlinkSync(resolved, join(coreBin, tool));
	}
	return coreBin;
}

function runEntrypointSetup(opts: {
	cwd: string;
	peerHome: string;
	seedPath: string;
	pathEnv: string;
}): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("bash", [ENTRYPOINT_PATH], {
		cwd: opts.cwd,
		encoding: "utf8",
		env: isolatedChildEnv(opts.peerHome, {
			PATH: opts.pathEnv,
			PI_PEER_HOME: opts.peerHome,
			PI_PEER_GITCONFIG_SEED: opts.seedPath,
			PI_PEER_GLOBAL_GITIGNORE: join(opts.peerHome, "nonexistent-gitignore"),
			PI_PEER_HOST_QODO_DIR: join(opts.peerHome, "nonexistent-qodo"),
			PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
		}),
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

describe("podman-peer-entrypoint.sh prek hook auto-install (#1689)", () => {
	it("installs .git/hooks/pre-commit via prek install when .pre-commit-config.yaml exists", () => {
		const tmp = makeTempDir("podman-prek-install-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			initTempGitRepo(repoDir);
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
			assert.equal(existsSync(hookPath), true, "expected .git/hooks/pre-commit to be created");
			assert.ok(readFileSync(hookPath, "utf8").includes("# installed by prek"));
			assert.equal(readFileSync(logPath, "utf8").trim(), `prek:${repoDir}:install`);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("preserves core tools when pre-commit is co-located with cp in PATH", () => {
		const tmp = makeTempDir("podman-prek-colocated-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const sharedUsrBin = join(tmp, "shared-usr-bin");
			const logPath = join(tmp, "hook-mgr.log");
			const hostLogPath = join(tmp, "host-precommit.log");

			initTempGitRepo(repoDir);
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			// Simulate Fedora /usr/bin where pre-commit shares a directory with cp/git/etc.
			mkdirSync(sharedUsrBin, { recursive: true });
			const hostPathEntries = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(Boolean);
			for (const tool of CORE_PATH_TOOLS) {
				const resolved = resolveExecutable(tool, hostPathEntries);
				if (resolved) symlinkSync(resolved, join(sharedUsrBin, tool));
			}
			writeFakeHookManager(sharedUsrBin, "pre-commit", { logPath: hostLogPath, exitCode: 99 });

			const isolatedBin = buildIsolatedPath(tmp, ["prek", "pre-commit"], sharedUsrBin);
			assert.equal(existsSync(join(isolatedBin, "cp")), true, "expected cp symlink in isolated core-bin");
			assert.equal(existsSync(join(isolatedBin, "git")), true, "expected git symlink in isolated core-bin");
			assert.equal(existsSync(join(isolatedBin, "pre-commit")), false, "host pre-commit must be excluded");

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${isolatedBin}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			assert.equal(existsSync(hostLogPath), false, "co-located host pre-commit must not be invoked");
			assert.equal(readFileSync(logPath, "utf8").trim(), `prek:${repoDir}:install`);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("falls back to pre-commit install when prek is unavailable", () => {
		const tmp = makeTempDir("podman-precommit-fallback-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			initTempGitRepo(repoDir);
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "pre-commit", { logPath });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
			assert.equal(existsSync(hookPath), true, "expected fallback pre-commit install to create hook");
			assert.ok(readFileSync(hookPath, "utf8").includes("# installed by pre-commit"));
			assert.equal(readFileSync(logPath, "utf8").trim(), `pre-commit:${repoDir}:install`);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("skips hook installation when .pre-commit-config.yaml is absent", () => {
		const tmp = makeTempDir("podman-prek-noconfig-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			initTempGitRepo(repoDir);
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			assert.equal(existsSync(join(repoDir, ".git", "hooks", "pre-commit")), false);
			assert.equal(existsSync(logPath), false, "prek should not be invoked without .pre-commit-config.yaml");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("skips hook installation when core.hooksPath is configured", () => {
		const tmp = makeTempDir("podman-prek-hookspath-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");
			const customHooksDir = join(tmp, "custom-hooks");

			initTempGitRepo(repoDir);
			mkdirSync(customHooksDir, { recursive: true });
			execFileSync("git", ["config", "core.hooksPath", customHooksDir], {
				cwd: repoDir,
				env: isolatedGitEnv(),
				stdio: "ignore",
			});
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			assert.equal(existsSync(join(repoDir, ".git", "hooks", "pre-commit")), false);
			assert.equal(existsSync(logPath), false, "prek should not run when core.hooksPath is set");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("skips hook installation when .git/hooks/pre-commit already exists", () => {
		const tmp = makeTempDir("podman-prek-existing-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			initTempGitRepo(repoDir);
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
			const customBody = "#!/usr/bin/env sh\n# custom existing hook\n";
			writeFileSync(hookPath, customBody, { mode: 0o755 });
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			assert.equal(readFileSync(hookPath, "utf8"), customBody);
			assert.equal(existsSync(logPath), false, "prek should not overwrite an existing pre-commit hook");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("logs a warning without aborting startup when prek install exits non-zero", () => {
		const tmp = makeTempDir("podman-prek-fail-");
		try {
			const repoDir = join(tmp, "repo");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			initTempGitRepo(repoDir);
			writeFileSync(join(repoDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath, exitCode: 1 });

			const res = runEntrypointSetup({
				cwd: repoDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, "entrypoint setup must continue when prek install fails");
			assert.match(res.stderr, /\[entrypoint\] warning: prek install returned non-zero \(continuing\)/);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("skips hook installation cleanly outside a git repository", () => {
		const tmp = makeTempDir("podman-prek-nongit-");
		try {
			const nonGitDir = join(tmp, "plain-dir");
			const peerHome = join(tmp, "peer-home");
			const seedPath = join(tmp, "gitconfig.seed");
			const fakeBin = join(tmp, "bin");
			const logPath = join(tmp, "hook-mgr.log");

			mkdirSync(nonGitDir, { recursive: true });
			writeFileSync(join(nonGitDir, ".pre-commit-config.yaml"), "repos: []\n");
			mkdirSync(peerHome, { recursive: true });
			writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
			writeFakeHookManager(fakeBin, "prek", { logPath });

			const res = runEntrypointSetup({
				cwd: nonGitDir,
				peerHome,
				seedPath,
				pathEnv: `${fakeBin}${delimiter}${buildIsolatedPath(tmp, ["prek", "pre-commit"])}`,
			});

			assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
			assert.equal(existsSync(logPath), false, "prek should not run outside a git repository");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
