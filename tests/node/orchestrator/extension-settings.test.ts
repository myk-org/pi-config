/**
 * Extension settings in pi-config-settings.json
 *
 * Uses setGlobalSettingsPath to isolate tests from the real ~/.pi/ directory,
 * ensuring deterministic results regardless of developer machine config.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	SETTINGS_KEYS,
	clearSettingsCache,
	ensureGlobalSettingsDefaults,
	getSetting,
	parseSettingInput,
	parseSettingsFile,
	readSettingsObject,
	resolveSetting,
	setGlobalSettingsPath,
	setSettingsLogger,
	settingsBackupPath,
	validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("extension settings", () => {
	let tmp: string;
	let globalTmp: string;
	const prev = {
		PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
		PI_WS_PORT: process.env.PI_WS_PORT,
		PI_INTERNAL_OPERATIONS_PROVIDER: process.env.PI_INTERNAL_OPERATIONS_PROVIDER,
		PI_INTERNAL_OPERATIONS_MODEL: process.env.PI_INTERNAL_OPERATIONS_MODEL,
		PI_REVIEW_LOOP_MAX_CYCLES: process.env.PI_REVIEW_LOOP_MAX_CYCLES,
	};

	beforeEach(() => {
		clearSettingsCache();
		tmp = makeTempDir("pi-ext-settings-");
		globalTmp = makeTempDir("pi-ext-global-");
		// Isolate from real ~/.pi/pi-config-settings.json
		setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
		delete process.env.PI_PIDASH_PORT;
		delete process.env.PI_WS_PORT;
		delete process.env.PI_INTERNAL_OPERATIONS_PROVIDER;
		delete process.env.PI_INTERNAL_OPERATIONS_MODEL;
		delete process.env.PI_REVIEW_LOOP_MAX_CYCLES;
	});

	afterEach(() => {
		setGlobalSettingsPath(null);
		clearSettingsCache();
		rmSync(tmp, { recursive: true, force: true });
		rmSync(globalTmp, { recursive: true, force: true });
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
			else (process.env as Record<string, string>)[k] = v;
		}
	});

	function writeSettings(data: Record<string, unknown>): void {
		mkdirSync(join(tmp, ".pi"), { recursive: true });
		writeFileSync(join(tmp, ".pi", "pi-config-settings.json"), JSON.stringify(data));
		clearSettingsCache();
	}

	describe("agent model settings", () => {

		it("invalid agent_overrides shapes are skipped", () => {
			writeSettings({
				agent_overrides: {
					ok: { provider: "google", model: "m1" },
					badArray: ["not", "an", "object"],
					badNull: null,
					badString: "nope",
					emptyObj: {},
				},
			});
			assert.deepEqual(getSetting(tmp, "agent_overrides"), {
				ok: { provider: "google", model: "m1" },
			});
		});
	});
});

describe("Deep settings store — unified schema, cache, and atomic persistence (#1353)", () => {
	let tmp: string;
	let globalTmp: string;
	const savedEnv: Record<string, string | undefined> = {};

	function setEnv(name: string, val: string | undefined): void {
		if (!(name in savedEnv)) savedEnv[name] = process.env[name];
		if (val === undefined) delete process.env[name];
		else process.env[name] = val;
	}

	beforeEach(() => {
		clearSettingsCache();
		tmp = makeTempDir("pi-deep-settings-");
		globalTmp = makeTempDir("pi-deep-settings-global-");
		setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
	});

	afterEach(() => {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
			delete savedEnv[k];
		}
		setGlobalSettingsPath(null);
		clearSettingsCache();
		rmSync(tmp, { recursive: true, force: true });
		rmSync(globalTmp, { recursive: true, force: true });
	});

	it("enforces enum constraints consistently across file read, env, validateSetting, and parseSettingInput", () => {
		const projectFile = join(tmp, ".pi", "pi-config-settings.json");
		const globalFile = join(globalTmp, "pi-config-settings.json");
		mkdirSync(join(tmp, ".pi"), { recursive: true });

		// Invalid enum in project falls through to valid global value
		writeFileSync(projectFile, JSON.stringify({ widgets_default_mode: "floating", log_coms: "loud" }));
		writeFileSync(globalFile, JSON.stringify({ widgets_default_mode: "collapsed", log_coms: "warn" }));
		clearSettingsCache();

		assert.equal(parseSettingsFile(projectFile).widgets_default_mode, undefined);
		assert.equal(parseSettingsFile(projectFile).log_coms, undefined);
		assert.equal(getSetting(tmp, "widgets_default_mode"), "collapsed");
		assert.equal(getSetting(tmp, "log_coms"), "warn");
		assert.equal(resolveSetting(tmp, "widgets_default_mode")?.source, "G");

		// Invalid enum in env falls through to default
		rmSync(projectFile);
		rmSync(globalFile);
		clearSettingsCache();
		setEnv("PI_WIDGETS_DEFAULT_MODE", "bogus");
		setEnv("PI_LOG_COMS", "verbose");
		assert.equal(getSetting(tmp, "widgets_default_mode"), "expanded");
		assert.equal(getSetting(tmp, "log_coms"), "info");
		assert.equal(resolveSetting(tmp, "widgets_default_mode")?.source, "D");

		// validateSetting and parseSettingInput reject invalid enums and empty strings for enum keys
		assert.equal(validateSetting("widgets_default_mode", "floating").ok, false);
		assert.equal(validateSetting("widgets_default_mode", "").ok, false);
		assert.equal(validateSetting("log_coms", "loud").ok, false);
		assert.equal(validateSetting("log_coms", "").ok, false);
		assert.equal(parseSettingInput("widgets_default_mode", "floating").ok, false);
		assert.equal(parseSettingInput("log_coms", "(empty)").ok, false);
		assert.deepEqual(parseSettingInput("widgets_default_mode", "collapsed"), { ok: true, value: "collapsed" });
	});

	it("updateSetting performs validated atomic write, preserves unknown keys, rotates backups, and auto-clears cache", () => {
		const projectFile = join(tmp, ".pi", "pi-config-settings.json");
		mkdirSync(join(tmp, ".pi"), { recursive: true });
		writeFileSync(projectFile, JSON.stringify({ custom_future_key: "keep", dco: false }));
		clearSettingsCache();
		assert.equal(getSetting(tmp, "dco"), false);

		// Invalid value is refused before touching disk
		const bad = updateSetting(tmp, "project", "review_loop_max_cycles", 99);
		assert.equal(bad.ok, false);
		assert.equal(bad.reason, "invalid");
		assert.equal(existsSync(settingsBackupPath(projectFile, 1)), false);

		// Valid write rotates backup, preserves unknown keys, and immediately updates getSetting cache
		const ok = updateSetting(tmp, "project", "dco", true);
		assert.equal(ok.ok, true);
		assert.equal(getSetting(tmp, "dco"), true);
		assert.deepEqual(JSON.parse(readFileSync(settingsBackupPath(projectFile, 1), "utf-8")), {
			custom_future_key: "keep",
			dco: false,
		});
		assert.deepEqual(JSON.parse(readFileSync(projectFile, "utf-8")), {
			custom_future_key: "keep",
			dco: true,
		});

		// Corrupt file refuses write and leaves bytes untouched
		writeFileSync(projectFile, "{ broken");
		const corrupt = updateSetting(tmp, "project", "dco", false);
		assert.equal(corrupt.ok, false);
		assert.equal(corrupt.reason, "corrupt");
		assert.equal(readFileSync(projectFile, "utf-8"), "{ broken");
	});

	it("readSettingsObject returns the full raw JSON object and degrades to {} on null, missing, or corrupt files", () => {
		assert.deepEqual(readSettingsObject(null), {});
		const missing = join(tmp, ".pi", "missing.json");
		assert.deepEqual(readSettingsObject(missing), {});

		mkdirSync(join(tmp, ".pi"), { recursive: true });
		const file = join(tmp, ".pi", "pi-config-settings.json");
		writeFileSync(file, JSON.stringify({ project_tmp_max_size: "4G", extra_unknown_key: 123 }));
		assert.deepEqual(readSettingsObject(file), { project_tmp_max_size: "4G", extra_unknown_key: 123 });

		writeFileSync(file, "{ invalid json");
		assert.deepEqual(readSettingsObject(file), {});
	});
});

describe("settings precedence P > E > G > D (#1647)", () => {
	let tmp: string;
	let globalTmp: string;
	const savedEnv: Record<string, string | undefined> = {};

	function setEnv(k: string, v: string | undefined) {
		if (!(k in savedEnv)) savedEnv[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}

	beforeEach(() => {
		tmp = makeTempDir("ext-settings-prec-proj-");
		globalTmp = makeTempDir("ext-settings-prec-global-");
		mkdirSync(join(tmp, ".git"), { recursive: true });
		mkdirSync(join(tmp, ".pi"), { recursive: true });
		setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
		clearSettingsCache();
		for (const k of ["PI_DCO", "PI_PIDASH_PORT", "PI_WS_PORT", "PI_WS_BIND", "PI_COMS_PEER_SANDBOX"]) {
			setEnv(k, undefined);
		}
	});

	afterEach(() => {
		setGlobalSettingsPath(null);
		clearSettingsCache();
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		for (const k of Object.keys(savedEnv)) delete savedEnv[k];
		rmSync(tmp, { recursive: true, force: true });
		rmSync(globalTmp, { recursive: true, force: true });
	});

	it("env overrides global for regular keys", () => {
		writeFileSync(join(globalTmp, "pi-config-settings.json"), JSON.stringify({ pi_ws_port: 19003 }));
		setEnv("PI_WS_PORT", "19002");
		clearSettingsCache();

		const resolved = resolveSetting(tmp, "pi_ws_port");
		assert.equal(resolved?.value, 19002);
		assert.equal(resolved?.source, "E");
	});

	it("invalid env falls through to global value", () => {
		writeFileSync(join(globalTmp, "pi-config-settings.json"), JSON.stringify({ pi_ws_port: 19003 }));
		setEnv("PI_WS_PORT", "not-a-port");
		clearSettingsCache();

		const resolved = resolveSetting(tmp, "pi_ws_port");
		assert.equal(resolved?.value, 19003);
		assert.equal(resolved?.source, "G");
	});
});

describe("ensureGlobalSettingsDefaults (#1647)", () => {
	let globalTmp: string;
	let globalFile: string;
	const savedEnv: Record<string, string | undefined> = {};

	function setEnv(k: string, v: string | undefined) {
		if (!(k in savedEnv)) savedEnv[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}

	beforeEach(() => {
		globalTmp = makeTempDir("ext-settings-seed-global-");
		globalFile = join(globalTmp, "pi-config-settings.json");
		setGlobalSettingsPath(globalFile);
		clearSettingsCache();
		setEnv("PI_SUBAGENT_CHILD", undefined);
		setEnv("PI_COMS_SUPERVISED_PEER", undefined);
	});

	afterEach(() => {
		setGlobalSettingsPath(null);
		setSettingsLogger({});
		clearSettingsCache();
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		for (const k of Object.keys(savedEnv)) delete savedEnv[k];
		rmSync(globalTmp, { recursive: true, force: true });
	});

	it("adds only missing defaults to partial global file while preserving existing values", () => {
		writeFileSync(
			globalFile,
			JSON.stringify({ dco: true, pidash_port: 22222, custom_future_key: "preserve-me" }),
		);

		const result = ensureGlobalSettingsDefaults();
		assert.equal(result.seeded, true);
		assert.equal(result.addedCount, Object.keys(SETTINGS_KEYS).length - 2);

		const written = JSON.parse(readFileSync(globalFile, "utf8")) as Record<string, unknown>;
		assert.equal(written.dco, true);
		assert.equal(written.pidash_port, 22222);
		assert.equal(written.custom_future_key, "preserve-me");
		assert.equal(written.advisor_enabled, SETTINGS_KEYS.advisor_enabled.default);
	});

	it("leaves malformed global file untouched", () => {
		const broken = "{ invalid json";
		writeFileSync(globalFile, broken);
		const warnLogs: string[] = [];
		setSettingsLogger({ warn: (msg) => warnLogs.push(msg) });

		const result = ensureGlobalSettingsDefaults();
		assert.equal(result.seeded, false);
		assert.equal(result.skippedReason, "corrupt");
		assert.equal(readFileSync(globalFile, "utf8"), broken);
		assert.ok(warnLogs.some((m) => m.includes("global_settings_defaults_skipped_corrupt")));
	});

	it("skips seeding under NODE_TEST_CONTEXT against real HOME without override", () => {
		setGlobalSettingsPath(null);
		const result = ensureGlobalSettingsDefaults({
			env: { HOME: homedir(), NODE_TEST_CONTEXT: "child-v8" },
		});
		assert.equal(result.seeded, false);
		assert.equal(result.skippedReason, "test_real_home");
	});
});
