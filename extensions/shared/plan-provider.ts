/**
 * What the providers that run the user's own, signed-in CLI (claude, codex) have in common: offering
 * the models of the last start at once, reading the current list in the background, and noticing a
 * sign-in or sign-out while Pi runs.
 */
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { Logger } from "./logger.js";

export type Env = Record<string, string | undefined>;

/** Pi names only the union of chat, image and classifier models. */
export type ChatModelConfig = Extract<ProviderModelConfig, { thinkingLevelMap?: unknown }>;

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false; // not there or not executable: the next candidate is tried
	}
}

/** The program on PATH, or the one an environment variable names. */
export function findProgram(name: string, configured: string | undefined, env: Env): string | undefined {
	const path = configured?.trim();
	if (path) return isExecutableFile(path) ? path : undefined;
	return (env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, name))
		.find(isExecutableFile);
}

/** The last model list, so Pi can offer the models at once instead of waiting for the CLI. */
export interface ModelCache {
	read(): ChatModelConfig[];
	write(models: ChatModelConfig[]): void;
	clear(): void;
}

export function createModelCache(file: string, log: Logger): ModelCache {
	return {
		read() {
			try {
				const models: unknown = JSON.parse(readFileSync(file, "utf8"));
				return Array.isArray(models) && models.every((model) => typeof model?.id === "string") ? models : [];
			} catch {
				return []; // no list yet, or not readable: it is read from the CLI again
			}
		},
		write(models) {
			const temp = `${file}.${process.pid}`;
			try {
				mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
				writeFileSync(temp, JSON.stringify(models));
				renameSync(temp, file);
			} catch (error) {
				log.warn("the model list was not saved", { error: String(error) });
			}
		},
		clear() {
			rmSync(file, { force: true });
		},
	};
}

/** `--model <provider>/…`, `--provider <provider>`, `--list-models <provider>`: Pi needs the models right away. */
function needsModelsNow(provider: string, argv: readonly string[], known: readonly ChatModelConfig[]): boolean {
	const args = argv.slice(2);
	const pattern = new RegExp(`^(?:--[a-z-]+=)?${provider}(?:/(\\S*))?$`);
	const asked = args.map((arg) => pattern.exec(arg)).find((match) => match !== null);
	if (!asked) return false;
	if (known.length === 0) return true;
	const model = asked[1] ?? (args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined);
	// Pi accepts a part of the id and a thinking level after a colon.
	const wanted = model?.split(":")[0]?.toLowerCase() ?? "";
	return !known.some(({ id }) => id.toLowerCase().includes(wanted));
}

export type Discovery =
	| { status: "ready"; models: ChatModelConfig[] }
	| { status: "signed-out"; reason: string }
	/** The CLI could not say, so what is offered stays. */
	| { status: "failed"; reason: string };

export interface PlanProviderOptions {
	id: string;
	config: Omit<ProviderConfig, "models">;
	log: Logger;
	env: Env;
	argv: readonly string[];
	cache: ModelCache;
	/** Asks the CLI. `isStopped` tells that the session ended meanwhile. */
	discover(isStopped: () => boolean): Promise<Discovery>;
	/** Changes when the user signs in. */
	loginMarker(): string;
	loginPollMs: number;
	messages: { ready: string; signedOut: string };
}

export class PlanProvider {
	readonly #pi: ExtensionAPI;
	readonly #options: PlanProviderOptions;
	#offered: string | undefined;
	#stopped = false;
	#timer: NodeJS.Timeout | undefined;
	#checking = false;

	constructor(pi: ExtensionAPI, options: PlanProviderOptions) {
		this.#pi = pi;
		this.#options = options;
	}

	/** Offers the known models. Asks the CLI only when Pi was started with a model that is not among them. */
	async load(): Promise<void> {
		const { id, argv, cache } = this.#options;
		const known = cache.read();
		if (known.length > 0) this.#offer(known);
		if (needsModelsNow(id, argv, known)) await this.#refresh();
	}

	/** Agents and one-off prompts end soon; the sessions people work in keep the list current. */
	startSession(ctx: ExtensionContext): void {
		if (!ctx.hasUI || this.#options.env.PI_SUBAGENT_CHILD === "1") return;
		clearInterval(this.#timer);
		this.#refreshInBackground(ctx);
	}

	stop(): void {
		this.#stopped = true;
		clearInterval(this.#timer);
	}

	#offer(models: ChatModelConfig[]): void {
		const { id, config, log } = this.#options;
		const state = JSON.stringify(models);
		if (this.#stopped || state === this.#offered) return;
		this.#pi.registerProvider(id, { ...config, models });
		this.#offered = state;
		log.info("provider registered", { models: models.map((model) => model.id) });
	}

	async #refresh(): Promise<Discovery["status"]> {
		const { id, cache, log, discover } = this.#options;
		const found = await discover(() => this.#stopped).catch((error): Discovery => ({
			status: "failed",
			reason: error instanceof Error ? error.message : String(error),
		}));
		if (this.#stopped) return "failed";
		if (found.status === "ready") {
			cache.write(found.models);
			this.#offer(found.models);
			return "ready";
		}
		if (found.status === "failed") {
			log.error("the models could not be read", { reason: found.reason });
			return "failed";
		}
		log.info("no usable plan login", { reason: found.reason });
		cache.clear();
		if (this.#offered !== undefined) this.#pi.unregisterProvider(id);
		this.#offered = undefined;
		return "signed-out";
	}

	/** One check at a time, so an older answer cannot replace a newer one. */
	#refreshInBackground(ctx: ExtensionContext): void {
		if (this.#checking) return;
		this.#checking = true;
		const { messages, log } = this.#options;
		const check = async () => {
			const wasOffered = this.#offered !== undefined;
			const marker = this.#options.loginMarker();
			const result = await this.#refresh();
			if (this.#stopped) return;
			if (result !== "ready") this.#waitForLogin(ctx, marker);
			if (result === "ready" && !wasOffered) ctx.ui.notify(messages.ready, "info");
			else if (result === "signed-out" && wasOffered) ctx.ui.notify(messages.signedOut, "warning");
		};
		check()
			.catch((error) => log.error("the background check failed", { error: String(error) }))
			.finally(() => {
				this.#checking = false;
			});
	}

	/** Checks file dates and asks the CLI only when one changed. */
	#waitForLogin(ctx: ExtensionContext, before: string): void {
		clearInterval(this.#timer);
		this.#timer = setInterval(() => {
			if (this.#options.loginMarker() === before) return;
			clearInterval(this.#timer);
			this.#refreshInBackground(ctx);
		}, this.#options.loginPollMs);
		this.#timer.unref();
	}
}
