import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	clearAsyncAgentCachesForTests,
	resolveJitiCliPath,
} from "../../../extensions/orchestrator/async-agents.js";
import { getPiInvocation } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

afterEach(() => {
	clearAsyncAgentCachesForTests();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempRoot(prefix: string): string {
	const dir = makeTempDir(prefix);
	tempDirs.push(dir);
	return dir;
}

function createRelease(
	installRoot: string,
	version: string,
	opts: { withJiti?: boolean } = {},
): { releaseDir: string; releaseBin: string; cliJs: string; jitiCli: string } {
	const releaseDir = join(installRoot, "releases", version);
	const cliJs = join(
		releaseDir,
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
		"dist",
		"bundle",
		"cli.js",
	);
	const releaseBin = join(releaseDir, "node_modules", ".bin", "pi");
	const jitiCli = join(releaseDir, "node_modules", "jiti", "lib", "jiti-cli.mjs");

	mkdirSync(dirname(cliJs), { recursive: true });
	writeFileSync(cliJs, "#!/usr/bin/env node\n", { mode: 0o755 });
	chmodSync(cliJs, 0o755);

	mkdirSync(dirname(releaseBin), { recursive: true });
	symlinkSync("../@earendil-works/pi-coding-agent/dist/bundle/cli.js", releaseBin);

	if (opts.withJiti !== false) {
		mkdirSync(dirname(jitiCli), { recursive: true });
		writeFileSync(jitiCli, "export {};\n");
	}

	return { releaseDir, releaseBin, cliJs, jitiCli };
}

function createManagedLauncher(agentDir: string, currentVersion: string): {
	binDir: string;
	launcherPath: string;
	installRoot: string;
} {
	const binDir = join(agentDir, "bin");
	const installRoot = join(agentDir, "install");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(installRoot, { recursive: true });

	const launcherPath = join(binDir, "pi");
	writeFileSync(launcherPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	chmodSync(launcherPath, 0o755);
	writeFileSync(join(installRoot, "current-version"), `${currentVersion}\n`);

	return { binDir, launcherPath, installRoot };
}

describe("resolveJitiCliPath pruned release recovery (#1493)", () => {

	it("invalidates stale cachedJitiCliPath after deletion to resolve active managed pi on PATH", () => {
		const agentDir = createTempRoot("jiti-managed-prune-");
		const { binDir, installRoot } = createManagedLauncher(agentDir, "1.6.0");
		const r160 = createRelease(installRoot, "1.6.0");
		const r170 = createRelease(installRoot, "1.7.0");

		const before = resolveJitiCliPath({ argv1: r160.releaseBin, envPath: binDir, managedInstallRoot: "" });
		assert.equal(before.path, r160.jitiCli);

		// Simulate `pi update`: flip current-version to 1.7.0 and prune 1.6.0
		writeFileSync(join(installRoot, "current-version"), "1.7.0\n");
		rmSync(r160.releaseDir, { recursive: true, force: true });

		const after = resolveJitiCliPath({ argv1: r160.releaseBin, envPath: binDir, managedInstallRoot: "" });
		assert.equal(after.path, r170.jitiCli);
		assert.ok(after.probes.some((p) => p.startsWith("HIT ") && p.endsWith(r170.jitiCli)));

		// Newly resolved path is cached for subsequent calls
		const cached = resolveJitiCliPath({ argv1: r160.releaseBin, envPath: binDir, managedInstallRoot: "" });
		assert.equal(cached.path, r170.jitiCli);
		assert.deepEqual(cached.probes, []);
	});

	it("ignores an unrelated pi earlier on PATH when resolving jiti-cli.mjs for a pruned managed install", () => {
		const otherAgent = createTempRoot("jiti-other-agent-");
		const ourAgent = createTempRoot("jiti-our-agent-");
		const other = createManagedLauncher(otherAgent, "9.9.9");
		createRelease(other.installRoot, "9.9.9");
		const ours = createManagedLauncher(ourAgent, "1.6.0");
		const r160 = createRelease(ours.installRoot, "1.6.0");
		const r170 = createRelease(ours.installRoot, "1.7.0");
		const envPath = `${other.binDir}:${ours.binDir}`;

		const before = resolveJitiCliPath({ argv1: r160.releaseBin, envPath, managedInstallRoot: "" });
		assert.equal(before.path, r160.jitiCli);

		writeFileSync(join(ours.installRoot, "current-version"), "1.7.0\n");
		rmSync(r160.releaseDir, { recursive: true, force: true });

		const after = resolveJitiCliPath({ argv1: r160.releaseBin, envPath, managedInstallRoot: "" });
		assert.equal(after.path, r170.jitiCli);
	});
});

describe("getPiInvocation pruned release recovery (#1493)", () => {
	const fakeNode = "/usr/bin/node";

	it("falls back to active pi on PATH when process.argv[1] release dir is pruned", () => {
		const agentDir = createTempRoot("pi-inv-pruned-");
		const { binDir, launcherPath, installRoot } = createManagedLauncher(agentDir, "1.7.0");
		const r160 = createRelease(installRoot, "1.6.0");
		createRelease(installRoot, "1.7.0");

		rmSync(r160.releaseDir, { recursive: true, force: true });

		const inv = getPiInvocation(["--mode", "json"], {
			argv1: r160.releaseBin,
			execPath: fakeNode,
			envPath: binDir,
		});
		assert.deepEqual(inv, { command: launcherPath, args: ["--mode", "json"] });
	});

	it("falls back to active pi on PATH when process.argv[1] points to a superseded managed release", () => {
		const agentDir = createTempRoot("pi-inv-superseded-");
		const { binDir, launcherPath, installRoot } = createManagedLauncher(agentDir, "1.7.0");
		const r160 = createRelease(installRoot, "1.6.0");
		createRelease(installRoot, "1.7.0");

		const inv = getPiInvocation(["--mode", "json"], {
			argv1: r160.releaseBin,
			execPath: fakeNode,
			envPath: binDir,
		});
		assert.deepEqual(inv, { command: launcherPath, args: ["--mode", "json"] });
	});

	it("keeps non-release process.argv[1] unchanged", () => {
		const root = createTempRoot("pi-inv-custom-");
		const script = join(root, "custom-cli.js");
		writeFileSync(script, "console.log('ok');\n");

		const inv = getPiInvocation(["--flag"], {
			argv1: script,
			execPath: fakeNode,
			envPath: "",
		});
		assert.deepEqual(inv, { command: fakeNode, args: [script, "--flag"] });
	});

	it("skips an unrelated pi earlier on PATH to select the matching managed launcher later on PATH", () => {
		const otherAgent = createTempRoot("pi-inv-other-later-");
		const ourAgent = createTempRoot("pi-inv-ours-later-");
		const other = createManagedLauncher(otherAgent, "9.9.9");
		createRelease(other.installRoot, "9.9.9");
		const ours = createManagedLauncher(ourAgent, "1.7.0");
		const r160 = createRelease(ours.installRoot, "1.6.0");
		createRelease(ours.installRoot, "1.7.0");

		const inv = getPiInvocation(["--mode", "json"], {
			argv1: r160.releaseBin,
			execPath: fakeNode,
			envPath: `${other.binDir}:${ours.binDir}`,
		});
		assert.deepEqual(inv, { command: ours.launcherPath, args: ["--mode", "json"] });
	});
});
