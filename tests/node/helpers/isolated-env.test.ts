import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { describe, it } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv, isolatedGitEnv, withIsolatedComsEnv, withIsolatedHome } from "./isolated-env.js";
import { makeTempDir, TEST_RUN_ROOT } from "./temp-dirs.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("isolated-env helpers (#1626)", () => {
	it("isolatedGitEnv sets git config isolation and strips caller GIT_CONFIG_* / repo overrides", () => {
		const saved = {
			GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
			GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
			GIT_DIR: process.env.GIT_DIR,
			GIT_WORK_TREE: process.env.GIT_WORK_TREE,
			GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
			GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		};
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_PARAMETERS = "'commit.gpgsign=true'";
		process.env.GIT_DIR = "/real/.git";
		process.env.GIT_WORK_TREE = "/real";
		process.env.GIT_INDEX_FILE = "/real/.git/index";
		process.env.GIT_COMMON_DIR = "/real/.git";
		process.env.XDG_CONFIG_HOME = "/real/.config";
		try {
			const env = isolatedGitEnv({ CUSTOM_FLAG: "1", GIT_AUTHOR_NAME: "Override Author" });
			assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
			assert.equal(env.GIT_CONFIG_SYSTEM, "/dev/null");
			assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
			assert.equal(env.GIT_TERMINAL_PROMPT, "0");
			assert.equal(env.XDG_CONFIG_HOME, path.join(TEST_RUN_ROOT, "git-xdg"));
			assert.equal(env.GIT_CONFIG_COUNT, undefined);
			assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
			assert.equal(env.GIT_DIR, undefined);
			assert.equal(env.GIT_WORK_TREE, undefined);
			assert.equal(env.GIT_INDEX_FILE, undefined);
			assert.equal(env.GIT_COMMON_DIR, undefined);
			assert.equal(env.GIT_AUTHOR_NAME, "Override Author");
			assert.equal(env.GIT_AUTHOR_EMAIL, "test@example.com");
			assert.equal(env.GIT_COMMITTER_NAME, "Test User");
			assert.equal(env.GIT_COMMITTER_EMAIL, "test@example.com");
			assert.equal(env.CUSTOM_FLAG, "1");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("isolatedChildEnv redirects HOME/USERPROFILE/XDG_* and strips host-coupled vars", () => {
		const homeDir = makeTempDir("isolated-child-");
		const saved = {
			QODO_HOME: process.env.QODO_HOME,
			PI_AGENT_DIR: process.env.PI_AGENT_DIR,
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
			PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
			PI_COMS_PARENT_SESSION_ID: process.env.PI_COMS_PARENT_SESSION_ID,
			PI_COMS_DIR: process.env.PI_COMS_DIR,
			PI_PIDASH_BRIDGE_SOCK: process.env.PI_PIDASH_BRIDGE_SOCK,
			PI_PIDASH_BRIDGE_URL: process.env.PI_PIDASH_BRIDGE_URL,
			PI_PIDASH_BRIDGE_TOKEN: process.env.PI_PIDASH_BRIDGE_TOKEN,
			PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
			PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
			DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN,
			GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
			GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
			PI_LOG: process.env.PI_LOG,
			PI_LOG_COMS: process.env.PI_LOG_COMS,
		};
		process.env.QODO_HOME = "/host/.qodo";
		process.env.PI_AGENT_DIR = "/host/.pi/agent";
		process.env.PI_CODING_AGENT_DIR = "/host/.pi/agent";
		process.env.PI_COMS_SUPERVISED_PEER = "1";
		process.env.PI_COMS_CONTAINER_NAME = "pi-peer-host-x";
		process.env.PI_COMS_PARENT_SESSION_ID = "100:/host/repo";
		process.env.PI_COMS_DIR = "/host/.pi/coms";
		process.env.PI_PIDASH_BRIDGE_SOCK = "/opt/pidash-bridge/bridge.sock";
		process.env.PI_PIDASH_BRIDGE_URL = "http://127.0.0.1:19190";
		process.env.PI_PIDASH_BRIDGE_TOKEN = "bridge-secret";
		process.env.PI_PIDASH_HOST = "127.0.0.1";
		process.env.PI_PIDASH_PORT = "19190";
		process.env.DISCORD_BOT_TOKEN = "secret";
		process.env.GIT_CONFIG_GLOBAL = "/host/.gitconfig";
		process.env.GIT_CONFIG_COUNT = "2";
		process.env.PI_LOG = "debug";
		process.env.PI_LOG_COMS = "debug";
		try {
			const env = isolatedChildEnv(homeDir, { PI_LOG_PITASKS: "debug", EXTRA_KEY: "yes" });
			assert.equal(env.HOME, homeDir);
			assert.equal(env.USERPROFILE, homeDir);
			assert.equal(env.XDG_CONFIG_HOME, path.join(homeDir, ".config"));
			assert.equal(env.XDG_DATA_HOME, path.join(homeDir, ".local", "share"));
			assert.equal(env.XDG_CACHE_HOME, path.join(homeDir, ".cache"));
			assert.equal(env.QODO_HOME, undefined);
			assert.equal(env.PI_AGENT_DIR, undefined);
			assert.equal(env.PI_CODING_AGENT_DIR, undefined);
			assert.equal(env.PI_COMS_SUPERVISED_PEER, undefined);
			assert.equal(env.PI_COMS_CONTAINER_NAME, undefined);
			assert.equal(env.PI_COMS_PARENT_SESSION_ID, undefined);
			assert.equal(env.PI_COMS_DIR, undefined);
			assert.equal(env.PI_PIDASH_BRIDGE_SOCK, undefined);
			assert.equal(env.PI_PIDASH_BRIDGE_URL, undefined);
			assert.equal(env.PI_PIDASH_BRIDGE_TOKEN, undefined);
			assert.equal(env.PI_PIDASH_HOST, undefined);
			assert.equal(env.PI_PIDASH_PORT, undefined);
			assert.equal(env.DISCORD_BOT_TOKEN, undefined);
			assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
			assert.equal(env.GIT_CONFIG_COUNT, undefined);
			assert.equal(env.PI_LOG, undefined);
			assert.equal(env.PI_LOG_COMS, undefined);
			assert.equal(env.PI_LOG_PITASKS, "debug");
			assert.equal(env.EXTRA_KEY, "yes");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("withIsolatedComsEnv scrubs Podman container env vars", () => {
		const saved = {
			PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
			PI_COMS_PARENT_SESSION_ID: process.env.PI_COMS_PARENT_SESSION_ID,
			PI_COMS_DIR: process.env.PI_COMS_DIR,
		};
		process.env.PI_COMS_CONTAINER_NAME = "pi-peer-live-test";
		process.env.PI_COMS_PARENT_SESSION_ID = "100:/live/repo";
		process.env.PI_COMS_DIR = "/live/coms";
		let restore: (() => void) | undefined;
		try {
			const isolatedDir = makeTempDir("isolated-coms-");
			restore = withIsolatedComsEnv(isolatedDir);
			assert.equal(process.env.PI_COMS_CONTAINER_NAME, undefined);
			assert.equal(process.env.PI_COMS_PARENT_SESSION_ID, undefined);
			assert.equal(process.env.PI_COMS_DIR, isolatedDir);
		} finally {
			restore?.();
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("withIsolatedComsEnv scrubs PiDash bridge env vars", () => {
		const saved = {
			PI_PIDASH_BRIDGE_SOCK: process.env.PI_PIDASH_BRIDGE_SOCK,
			PI_PIDASH_BRIDGE_URL: process.env.PI_PIDASH_BRIDGE_URL,
			PI_PIDASH_BRIDGE_TOKEN: process.env.PI_PIDASH_BRIDGE_TOKEN,
			PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
			PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
			PI_COMS_DIR: process.env.PI_COMS_DIR,
		};
		process.env.PI_PIDASH_BRIDGE_SOCK = "/opt/pidash-bridge/bridge.sock";
		process.env.PI_PIDASH_BRIDGE_URL = "http://127.0.0.1:19190";
		process.env.PI_PIDASH_BRIDGE_TOKEN = "bridge-secret";
		process.env.PI_PIDASH_HOST = "host.containers.internal";
		process.env.PI_PIDASH_PORT = "19190";
		process.env.PI_COMS_DIR = "/live/coms";
		let restore: (() => void) | undefined;
		try {
			const isolatedDir = makeTempDir("isolated-coms-pidash-");
			restore = withIsolatedComsEnv(isolatedDir);
			assert.equal(process.env.PI_PIDASH_BRIDGE_SOCK, undefined);
			assert.equal(process.env.PI_PIDASH_BRIDGE_URL, undefined);
			assert.equal(process.env.PI_PIDASH_BRIDGE_TOKEN, undefined);
			assert.equal(process.env.PI_PIDASH_HOST, undefined);
			assert.equal(process.env.PI_PIDASH_PORT, undefined);
		} finally {
			restore?.();
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("withIsolatedComsEnv restores scrubbed env vars idempotently", () => {
		const saved = {
			PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
			PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
			PI_COMS_DIR: process.env.PI_COMS_DIR,
		};
		process.env.PI_COMS_CONTAINER_NAME = "pi-peer-live-test";
		process.env.PI_PIDASH_HOST = "127.0.0.1";
		process.env.PI_COMS_DIR = "/live/coms";
		try {
			const isolatedDir = makeTempDir("isolated-coms-restore-");
			const restore = withIsolatedComsEnv(isolatedDir);
			restore();
			assert.equal(process.env.PI_COMS_CONTAINER_NAME, "pi-peer-live-test");
			assert.equal(process.env.PI_PIDASH_HOST, "127.0.0.1");
			assert.equal(process.env.PI_COMS_DIR, "/live/coms");
			// Idempotent second call must not overwrite later changes.
			process.env.PI_COMS_DIR = "/later/coms";
			restore();
			assert.equal(process.env.PI_COMS_DIR, "/later/coms");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("withIsolatedComsEnv unwinds nested calls cleanly in LIFO order", () => {
		const savedContainer = process.env.PI_COMS_CONTAINER_NAME;
		const savedComsDir = process.env.PI_COMS_DIR;
		process.env.PI_COMS_CONTAINER_NAME = "pi-peer-outer";
		process.env.PI_COMS_DIR = "/outer/coms";
		try {
			const dirA = makeTempDir("isolated-coms-a-");
			const dirB = makeTempDir("isolated-coms-b-");
			const restorers = [withIsolatedComsEnv(dirA), withIsolatedComsEnv(dirB)];
			assert.equal(process.env.PI_COMS_CONTAINER_NAME, undefined);
			assert.equal(process.env.PI_COMS_DIR, dirB);
			for (const restore of restorers.splice(0).reverse()) restore();
			assert.equal(process.env.PI_COMS_CONTAINER_NAME, "pi-peer-outer");
			assert.equal(process.env.PI_COMS_DIR, "/outer/coms");
		} finally {
			if (savedContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
			else process.env.PI_COMS_CONTAINER_NAME = savedContainer;
			if (savedComsDir === undefined) delete process.env.PI_COMS_DIR;
			else process.env.PI_COMS_DIR = savedComsDir;
		}
	});

	it("withIsolatedHome redirects HOME/USERPROFILE and restores idempotently", () => {
		const savedHome = process.env.HOME;
		const savedUserProfile = process.env.USERPROFILE;
		const outerHome = makeTempDir("isolated-home-outer-");
		const innerHome = makeTempDir("isolated-home-inner-");
		process.env.HOME = outerHome;
		process.env.USERPROFILE = outerHome;
		try {
			const restore = withIsolatedHome(innerHome);
			assert.equal(process.env.HOME, innerHome);
			assert.equal(process.env.USERPROFILE, innerHome);
			restore();
			assert.equal(process.env.HOME, outerHome);
			assert.equal(process.env.USERPROFILE, outerHome);
			// Second restore is a no-op.
			process.env.HOME = innerHome;
			restore();
			assert.equal(process.env.HOME, innerHome);
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
			if (savedUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = savedUserProfile;
		}
	});

	it("isolatedChildEnv normalizes oversized (>80 byte) TMPDIR/TEMP/TMP to /tmp (#1670)", () => {
		const homeDir = makeTempDir("isolated-long-tmp-child-");
		const longDir = path.join(homeDir, "segment-one-".repeat(4), "segment-two-".repeat(4));
		fs.mkdirSync(longDir, { recursive: true });
		assert.ok(Buffer.byteLength(longDir, "utf8") > 80);

		const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		process.env.TMPDIR = longDir;
		process.env.TEMP = longDir;
		process.env.TMP = longDir;
		try {
			const childEnv = isolatedChildEnv(homeDir);
			assert.equal(childEnv.TMPDIR, "/tmp");
			assert.equal(childEnv.TEMP, undefined);
			assert.equal(childEnv.TMP, undefined);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("isolatedGitEnv normalizes oversized (>80 byte) TMPDIR/TEMP/TMP to /tmp (#1670)", () => {
		const homeDir = makeTempDir("isolated-long-tmp-git-");
		const longDir = path.join(homeDir, "segment-one-".repeat(4), "segment-two-".repeat(4));
		fs.mkdirSync(longDir, { recursive: true });

		const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		process.env.TMPDIR = longDir;
		process.env.TEMP = longDir;
		process.env.TMP = longDir;
		try {
			const gitEnv = isolatedGitEnv();
			assert.equal(gitEnv.TMPDIR, "/tmp");
			assert.equal(gitEnv.TEMP, undefined);
			assert.equal(gitEnv.TMP, undefined);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("isolatedChildEnv preserves explicit TMPDIR overrides passed in extra (#1670)", () => {
		const homeDir = makeTempDir("isolated-long-tmp-extra-");
		const saved = { TMPDIR: process.env.TMPDIR };
		process.env.TMPDIR = "/tmp/" + "x".repeat(85);
		try {
			const overridden = isolatedChildEnv(homeDir, { TMPDIR: "/tmp/custom-ok" });
			assert.equal(overridden.TMPDIR, "/tmp/custom-ok");
		} finally {
			if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved.TMPDIR;
		}
	});

	it("runs real tsx CLI under isolatedChildEnv when ambient TMPDIR exceeds 80 bytes (#1670)", () => {
		const homeDir = makeTempDir("isolated-long-tmp-tsx-");
		const longDir = path.join(homeDir, "segment-one-".repeat(4), "segment-two-".repeat(4));
		fs.mkdirSync(longDir, { recursive: true });
		assert.ok(Buffer.byteLength(longDir, "utf8") > 80);

		const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		process.env.TMPDIR = longDir;
		process.env.TEMP = longDir;
		process.env.TMP = longDir;
		try {
			const childEnv = isolatedChildEnv(homeDir);
			const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
			const out = execFileSync(tsxBin, ["-e", "const ok: string = 'tsx-ok'; console.log(ok);"], {
				cwd: REPO_ROOT,
				env: childEnv,
				encoding: "utf-8",
				timeout: 15_000,
			}).trim();
			assert.equal(out, "tsx-ok");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("isolatedChildEnv strips ambient PI_AGENT_NAME while honoring explicit overrides (#1674)", () => {
		const homeDir = makeTempDir("isolated-child-agent-name-");
		const saved = process.env.PI_AGENT_NAME;
		process.env.PI_AGENT_NAME = "docs-fetcher";
		try {
			assert.equal(isolatedChildEnv(homeDir).PI_AGENT_NAME, undefined);
			assert.equal(isolatedChildEnv(homeDir, { PI_AGENT_NAME: "docs-fetcher" }).PI_AGENT_NAME, "docs-fetcher");
		} finally {
			if (saved === undefined) delete process.env.PI_AGENT_NAME;
			else process.env.PI_AGENT_NAME = saved;
		}
	});
});
