/**
 * The Claude Agent SDK, downloaded once for users who have `claude`.
 *
 * It is no npm dependency of pi-config on purpose: npm would also download the SDK's own copy of
 * `claude` (over 300 MB) for every user. This provider always runs the user's own `claude`, so the
 * SDK is installed here without its optional packages.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import type { QueryFunction } from "./models.js";

const log = createLogger("claude-sdk");

/** Exact versions. The devDependencies in package.json must name the same ones. */
export const SDK_PACKAGES: Readonly<Record<string, string>> = {
	"@anthropic-ai/claude-agent-sdk": "0.3.358",
	"@modelcontextprotocol/sdk": "1.32.3",
	zod: "4.6.7",
};

export interface Runtime {
	query: QueryFunction;
	McpServer: typeof McpServer;
	CallToolRequestSchema: typeof CallToolRequestSchema;
	ListToolsRequestSchema: typeof ListToolsRequestSchema;
}

const ENTRY = "entry.mjs";
const ENTRY_SOURCE = `export { query } from "@anthropic-ai/claude-agent-sdk";
export { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
export { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
`;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
/** Another Pi may still run an older pi-config, so its copy is kept while it is used. */
const OLD_COPY_MS = 7 * 24 * 60 * 60 * 1000;

export type RunNpm = (args: string[], cwd: string) => Promise<void>;

const runNpm: RunNpm = (args, cwd) =>
	new Promise((resolve, reject) => {
		execFile("npm", args, { cwd, timeout: INSTALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
			if (error) reject(new Error(`npm install failed: ${stderr.trim().slice(-500) || error.message}`));
			else resolve();
		});
	});

export class SdkRuntime {
	readonly #root: string;
	readonly #dir: string;
	readonly #npm: RunNpm;
	#loading: Promise<Runtime> | undefined;

	constructor(root = path.join(resolvePiAgentDir(), "claude-agent-sdk"), npm: RunNpm = runNpm) {
		this.#root = root;
		this.#npm = npm;
		const key = createHash("sha256").update(JSON.stringify(SDK_PACKAGES)).digest("hex").slice(0, 12);
		this.#dir = path.join(root, key);
	}

	/** The entry file is written last, so a copy that has it is complete. */
	installed(): boolean {
		return fs.existsSync(path.join(this.#dir, ENTRY));
	}

	/** Loads the SDK and downloads it first when needed. A failure is not remembered. */
	load(): Promise<Runtime> {
		this.#loading ??= this.#load().catch((error) => {
			this.#loading = undefined;
			throw error;
		});
		return this.#loading;
	}

	async #load(): Promise<Runtime> {
		if (this.installed()) this.#markUsed();
		else await this.#install();
		return (await import(pathToFileURL(path.join(this.#dir, ENTRY)).href)) as Runtime;
	}

	/** The date tells a newer pi-config that this copy is still in use. */
	#markUsed(): void {
		try {
			fs.utimesSync(this.#dir, new Date(), new Date());
		} catch (error) {
			log.debug("the copy of the Claude Agent SDK was not marked as used", { error: String(error) });
		}
	}

	/** Installs next to the final folder and renames, so two Pi processes cannot disturb each other. */
	async #install(): Promise<void> {
		const started = Date.now();
		fs.mkdirSync(this.#root, { recursive: true, mode: 0o700 });
		const temp = fs.mkdtempSync(path.join(this.#root, ".install-"));
		log.info("downloading the Claude Agent SDK", { dir: this.#dir });
		try {
			fs.writeFileSync(path.join(temp, "package.json"), JSON.stringify({ private: true, dependencies: SDK_PACKAGES }));
			await this.#npm(["install", "--omit=optional", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], temp);
			fs.writeFileSync(path.join(temp, ENTRY), ENTRY_SOURCE);
			try {
				fs.renameSync(temp, this.#dir);
			} catch (error) {
				if (!this.installed()) throw error; // otherwise another Pi was faster
			}
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
		log.info("the Claude Agent SDK is ready", { ms: Date.now() - started });
		this.#removeOldCopies();
	}

	#removeOldCopies(): void {
		for (const entry of fs.readdirSync(this.#root, { withFileTypes: true })) {
			const dir = path.join(this.#root, entry.name);
			if (!entry.isDirectory() || dir === this.#dir) continue;
			try {
				if (Date.now() - fs.statSync(dir).mtimeMs > OLD_COPY_MS) fs.rmSync(dir, { recursive: true, force: true });
			} catch (error) {
				log.warn("an old copy of the Claude Agent SDK was not removed", { dir, error: String(error) });
			}
		}
	}
}
