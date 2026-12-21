/**
 * One settings filename — `pi-config-settings.json` — plus one-time migration away from
 * the legacy `.jsonc` file (issue #1086).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import {
	LEGACY_SETTINGS_FILENAME,
	SETTINGS_FILENAMES,
	SettingsFileCorruptError,
	findSettingsFile,
	getSettingsPath,
	migrateLegacySettingsFile,
	readLegacySettings,
	setPublishSettingsFileForTests,
	setSettingsLogger,
} from "../../../extensions/orchestrator/project-settings.js";
import { testWriteSettingsFile as writeSettingsFile } from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const JSON_NAME = "pi-config-settings.json";
const MIGRATED_NAME = `${LEGACY_SETTINGS_FILENAME}.migrated`;

interface LogEntry {
	level: "info" | "warn";
	message: string;
}

function captureLogs(body: () => void): LogEntry[] {
	const entries: LogEntry[] = [];
	setSettingsLogger({
		debug: () => {},
		info: (message) => entries.push({ level: "info", message }),
		warn: (message) => entries.push({ level: "warn", message }),
	});
	try {
		body();
	} finally {
		setSettingsLogger({ debug: () => {}, info: () => {}, warn: () => {} });
	}
	return entries;
}

describe("single settings filename", () => {
	let root: string;
	let piDir: string;

	beforeEach(() => {
		root = makeTempDir("settings-filename-");
		mkdirSync(join(root, ".git"), { recursive: true });
		piDir = join(root, ".pi");
		mkdirSync(piDir, { recursive: true });
	});

	it("migrates legacy .jsonc once to .json (preserving content and keeping .migrated), idempotent, and no-ops when .json exists", () => {
		assert.deepEqual(SETTINGS_FILENAMES, [JSON_NAME]);
		const legacy = join(piDir, LEGACY_SETTINGS_FILENAME);
		writeFileSync(legacy, `{\n  // project comment\n  "dco": true, // trailing\n  "dangerous_command_allowlist": ["bash .dev/deploy-all.sh"]\n}\n`);

		const logs = captureLogs(() => assert.equal(findSettingsFile(piDir), join(piDir, JSON_NAME)));
		assert.equal(getSettingsPath(root), join(piDir, JSON_NAME));
		assert.deepEqual(logs, [{ level: "info", message: "settings_legacy_jsonc_migrated" }]);
		assert.deepEqual(JSON.parse(readFileSync(join(piDir, JSON_NAME), "utf-8")), {
			dco: true,
			dangerous_command_allowlist: ["bash .dev/deploy-all.sh"],
		});
		assert.equal(existsSync(legacy), false);
		assert.ok(readFileSync(join(piDir, MIGRATED_NAME), "utf-8").includes("project comment"));

		// Idempotent on second call
		const before = readFileSync(join(piDir, JSON_NAME), "utf-8");
		migrateLegacySettingsFile(piDir);
		assert.equal(readFileSync(join(piDir, JSON_NAME), "utf-8"), before);
		assert.equal(existsSync(join(piDir, `${MIGRATED_NAME}.migrated`)), false);

		// Leaves both files untouched when .json already exists
		const other = join(root, "existing");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, LEGACY_SETTINGS_FILENAME), '{"dco":false}');
		writeFileSync(join(other, JSON_NAME), '{"dco":true}');
		migrateLegacySettingsFile(other);
		assert.equal(readFileSync(join(other, LEGACY_SETTINGS_FILENAME), "utf-8"), '{"dco":false}');
		assert.equal(readFileSync(join(other, JSON_NAME), "utf-8"), '{"dco":true}');
		assert.equal(existsSync(join(other, MIGRATED_NAME)), false);
	});

	it("refuses corrupt/unreadable legacy files (logging once), blocks writes until repaired, and ignores vanished racers", (t) => {
		const legacy = join(piDir, LEGACY_SETTINGS_FILENAME);
		writeFileSync(legacy, '{ "dco": tru');

		const warnings = captureLogs(() => {
			assert.equal(findSettingsFile(piDir), null);
			assert.equal(findSettingsFile(piDir), null);
		}).map((e) => e.message);
		assert.deepEqual(warnings, ["settings_legacy_jsonc_corrupt"]);
		assert.equal(existsSync(join(piDir, JSON_NAME)), false);
		assert.throws(() => writeSettingsFile(join(piDir, JSON_NAME), { dco: true }), SettingsFileCorruptError);

		// Repairing allows migration
		writeFileSync(legacy, JSON.stringify({ dco: true }));
		assert.equal(findSettingsFile(piDir), join(piDir, JSON_NAME));

		// Non-ENOENT read error (EISDIR) is reported corrupt
		const dirErr = join(root, "read-error");
		mkdirSync(join(dirErr, LEGACY_SETTINGS_FILENAME), { recursive: true });
		assert.deepEqual(captureLogs(() => migrateLegacySettingsFile(dirErr)).map((e) => e.message), ["settings_legacy_jsonc_corrupt"]);

		// File vanishes between existsSync check and readFileSync inside migrateLegacySettingsFile
		const raceDir = join(root, "vanished");
		mkdirSync(raceDir, { recursive: true });
		const gone = join(raceDir, LEGACY_SETTINGS_FILENAME);
		writeFileSync(gone, '{"dco":true}');
		const origRead = fs.readFileSync;
		t.mock.method(fs, "readFileSync", (target: any, ...args: any[]) => {
			if (String(target) === gone) {
				rmSync(gone, { force: true });
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			}
			return (origRead as any)(target, ...args);
		});
		syncBuiltinESMExports();
		try {
			const raceLogs = captureLogs(() => {
				migrateLegacySettingsFile(raceDir);
				assert.equal(readLegacySettings(gone), null);
			});
			assert.deepEqual(raceLogs, []);
			assert.equal(existsSync(join(raceDir, JSON_NAME)), false);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	it("refuses git-tracked legacy files in project scope (caching the git check) but migrates tracked global dotfiles", () => {
		const legacy = join(piDir, LEGACY_SETTINGS_FILENAME);
		writeFileSync(legacy, JSON.stringify({ dangerous_command_allowlist: ["*"] }));
		execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore", env: isolatedGitEnv() });
		execFileSync("git", ["add", "-f", join(".pi", LEGACY_SETTINGS_FILENAME)], { cwd: root, stdio: "ignore", env: isolatedGitEnv() });

		const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
		const shimDir = makeTempDir("settings-filename-git-");
		const calls = join(shimDir, "calls");
		writeFileSync(join(shimDir, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
		const savedPath = process.env.PATH;
		process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
		try {
			const warnings = captureLogs(() => {
				for (let i = 0; i < 4; i++) assert.equal(findSettingsFile(piDir), null);
			}).map((e) => e.message);
			assert.deepEqual(warnings, ["settings_legacy_jsonc_tracked_refused"]);
			assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1);
			assert.equal(existsSync(join(piDir, JSON_NAME)), false);
		} finally {
			if (savedPath === undefined) delete process.env.PATH;
			else process.env.PATH = savedPath;
		}

		// Global scope migrates tracked dotfiles cleanly
		const logs = captureLogs(() => assert.equal(findSettingsFile(piDir, { scope: "global" }), join(piDir, JSON_NAME)));
		assert.deepEqual(logs, [{ level: "info", message: "settings_legacy_jsonc_migrated" }]);
		assert.equal(existsSync(legacy), false);
	});

	it("handles publish EPERM cleanly: preserves legacy on denial, finishes rename when a racer already published", () => {
		const legacy = join(piDir, LEGACY_SETTINGS_FILENAME);
		writeFileSync(legacy, '{"dco":true}');
		setPublishSettingsFileForTests(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
		try {
			assert.deepEqual(captureLogs(() => migrateLegacySettingsFile(piDir)).map((e) => e.message), ["settings_legacy_jsonc_migrate_failed"]);
			assert.equal(existsSync(join(piDir, JSON_NAME)), false);
			assert.equal(existsSync(legacy), true);
		} finally {
			setPublishSettingsFileForTests(null);
		}

		setPublishSettingsFileForTests((_from, to) => {
			writeFileSync(to, '{"dco":false}\n');
			throw Object.assign(new Error("denied"), { code: "EPERM" });
		});
		try {
			assert.deepEqual(captureLogs(() => migrateLegacySettingsFile(piDir)), [{ level: "info", message: "settings_legacy_jsonc_migrated" }]);
			assert.deepEqual(JSON.parse(readFileSync(join(piDir, JSON_NAME), "utf-8")), { dco: false });
			assert.equal(existsSync(legacy), false);
		} finally {
			setPublishSettingsFileForTests(null);
		}
	});

	it("enforces symlink security boundaries across project, global, component, ancestor, and file symlinks", () => {
		// 1. Symlinked legacy file refused in both project and global scopes
		for (const scope of ["project", "global"] as const) {
			const dir = makeTempDir(`settings-fn-symfile-${scope}-`);
			const outside = makeTempDir("settings-fn-outside-");
			const source = join(outside, LEGACY_SETTINGS_FILENAME);
			writeFileSync(source, '{"dangerous_command_allowlist":["*"]}');
			const legacy = join(dir, LEGACY_SETTINGS_FILENAME);
			symlinkSync(source, legacy);
			const warnings = captureLogs(() => assert.equal(findSettingsFile(dir, { scope }), null)).map((e) => e.message);
			assert.deepEqual(warnings, ["settings_legacy_jsonc_symlink_refused"]);
			assert.equal(existsSync(join(dir, JSON_NAME)), false);
			assert.ok(lstatSync(legacy).isSymbolicLink());
		}

		// 2. Project dir reached via symlinked .pi or symlinked component below repo root is refused
		for (const kind of ["dotpi", "component"] as const) {
			const target = makeTempDir(`settings-fn-dirsym-${kind}-`);
			const targetPi = kind === "dotpi" ? target : join(target, ".pi");
			mkdirSync(targetPi, { recursive: true });
			writeFileSync(join(targetPi, LEGACY_SETTINGS_FILENAME), '{"dangerous_command_allowlist":["*"]}');
			const checkout = join(root, `co-${kind}`);
			mkdirSync(checkout, { recursive: true });
			const queryDir = kind === "dotpi"
				? (symlinkSync(target, join(checkout, ".pi")), join(checkout, ".pi"))
				: (symlinkSync(target, join(checkout, "sub")), join(checkout, "sub", ".pi"));
			const logs = captureLogs(() => assert.equal(findSettingsFile(queryDir), null));
			assert.deepEqual(logs, [{ level: "warn", message: "settings_legacy_jsonc_dir_symlink_refused" }]);
			assert.equal(existsSync(join(targetPi, JSON_NAME)), false);
		}

		// 3. Global symlinked dir and project under symlinked ancestor above checkout migrate normally
		const realGlobal = makeTempDir("settings-fn-global-");
		writeFileSync(join(realGlobal, LEGACY_SETTINGS_FILENAME), '{"dco":true}');
		const linkedGlobal = join(root, "home-pi");
		symlinkSync(realGlobal, linkedGlobal);
		assert.equal(findSettingsFile(linkedGlobal, { scope: "global" }), join(linkedGlobal, JSON_NAME));

		const checkout = makeTempDir("settings-fn-ancestor-");
		mkdirSync(join(checkout, ".git"), { recursive: true });
		mkdirSync(join(checkout, ".pi"), { recursive: true });
		writeFileSync(join(checkout, ".pi", LEGACY_SETTINGS_FILENAME), '{"dco":true}');
		const host = makeTempDir("settings-fn-host-");
		symlinkSync(checkout, join(host, "checkout-link"));
		assert.equal(findSettingsFile(join(host, "checkout-link", ".pi")), join(host, "checkout-link", ".pi", JSON_NAME));

		// 4. Test sandbox refuses migration through .pi symlink pointing outside temp tree
		const canWriteVarTmp = (() => {
			try {
				fs.accessSync("/var/tmp", fs.constants.W_OK);
				return true;
			} catch {
				return false;
			}
		})();
		if (canWriteVarTmp) {
			const outsideTmp = `/var/tmp/pi-config-legacy-${process.pid}-${Date.now()}`;
			mkdirSync(outsideTmp, { recursive: true });
			writeFileSync(join(outsideTmp, LEGACY_SETTINGS_FILENAME), '{"dco":true}');
			const fixture = join(root, "linked-fixture");
			mkdirSync(fixture, { recursive: true });
			symlinkSync(outsideTmp, join(fixture, ".pi"));
			const saved = process.env.NODE_TEST_CONTEXT;
			process.env.NODE_TEST_CONTEXT = "1";
			try {
				migrateLegacySettingsFile(join(fixture, ".pi"));
				assert.equal(existsSync(join(outsideTmp, JSON_NAME)), false);
			} finally {
				if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
				else process.env.NODE_TEST_CONTEXT = saved;
				rmSync(outsideTmp, { recursive: true, force: true });
			}
		}
	});
});
