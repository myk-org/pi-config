/** The login and the models of the user's ChatGPT plan, read from `codex` without sending a prompt. */
import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ChatModelConfig, Discovery } from "../shared/plan-provider.js";
import { AppServer, type Connect } from "./app-server.js";

type CatalogModel = Pick<Model<Api>, "id" | "name" | "cost" | "contextWindow" | "maxTokens">;

export interface CodexModel {
	id: string;
	displayName: string;
	hidden?: boolean;
	supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
	inputModalities?: string[];
}

export interface CodexAccount {
	type: string;
	email?: string | null;
	planType?: string;
}

/** The most Codex accepts for a ChatGPT plan. It cuts a larger value down to this. */
export const LONG_CONTEXT_REQUEST = 872_000;
/** What Codex leaves usable of it: 95%. */
export const LONG_CONTEXT_WINDOW = 828_400;

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function thinkingLevels(model: CodexModel): ThinkingLevelMap {
	const supported = new Set(model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort));
	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of LEVELS) map[level] = supported.has(level) ? level : null;
	map.minimal ??= map.low;
	return map;
}

/** Also for a saved list, which can be older than the setting. */
export function withContextWindow<T extends { id: string }>(model: T, catalog: readonly CatalogModel[], longContext: boolean): T & { contextWindow: number } {
	const standard = catalog.find((entry) => entry.id === model.id)?.contextWindow ?? 272_000;
	return { ...model, contextWindow: longContext ? LONG_CONTEXT_WINDOW : standard };
}

/** Limits and prices, which Codex does not list, come from Pi's catalog. */
export function toProviderModels(models: readonly CodexModel[], catalog: readonly CatalogModel[], longContext = false): ChatModelConfig[] {
	const known = new Map(catalog.map((model) => [model.id, model]));
	return models.filter((model) => !model.hidden).map((model) => {
		const entry = known.get(model.id);
		const reasoning = model.supportedReasoningEfforts.length > 0;
		return withContextWindow({
			id: model.id,
			name: `${entry?.name ?? model.displayName} (ChatGPT plan)`,
			reasoning,
			...(reasoning ? { thinkingLevelMap: thinkingLevels(model) } : {}),
			input: model.inputModalities?.includes("image") === false ? ["text"] : ["text", "image"],
			cost: entry?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			maxTokens: entry?.maxTokens ?? 128_000,
		}, catalog, longContext);
	});
}

/** Only a ChatGPT login counts: an API key would be billed. */
export async function readAccount(server: AppServer): Promise<CodexAccount | undefined> {
	const { account } = await server.request<{ account: CodexAccount | null }>("account/read", { refreshToken: false });
	return account?.type === "chatgpt" ? account : undefined;
}

export async function discover(
	connect: Connect,
	catalog: readonly CatalogModel[],
	onLogin: (account: CodexAccount | undefined) => void = () => {},
	longContext = false,
): Promise<Discovery> {
	const server = await AppServer.open(connect);
	try {
		const account = await readAccount(server);
		onLogin(account);
		if (!account) return { status: "signed-out", reason: "codex is not signed in with ChatGPT" };
		const found: CodexModel[] = [];
		let cursor: string | null = null;
		do {
			const page: { data: CodexModel[]; nextCursor?: string | null } = await server.request("model/list", { cursor });
			found.push(...page.data);
			cursor = page.nextCursor ?? null;
		} while (cursor);
		const models = toProviderModels(found, catalog, longContext);
		return models.length > 0 ? { status: "ready", models } : { status: "failed", reason: "codex listed no models" };
	} finally {
		server.close();
	}
}
