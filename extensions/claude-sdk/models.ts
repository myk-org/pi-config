/** The models the user's plan offers, read from `claude` without sending a prompt. */
import type { ModelInfo, Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export type QueryFunction = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

/** Pi names only the union of chat, image and classifier models. */
export type ChatModelConfig = Extract<ProviderModelConfig, { thinkingLevelMap?: unknown }>;
type CatalogModel = Pick<Model<Api>, "id" | "name" | "cost" | "contextWindow" | "maxTokens" | "input">;

const DISCOVERY_TIMEOUT_MS = 15_000;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export async function discoverModels(query: QueryFunction, options: Options): Promise<ModelInfo[]> {
	const abortController = new AbortController();
	const stopped = new Promise<void>((resolve) => {
		abortController.signal.addEventListener("abort", () => resolve(), { once: true });
	});
	// Never yields, so no request reaches the API.
	const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
		await stopped;
	})();
	const session = query({ prompt, options: { ...options, abortController } });
	let timer: NodeJS.Timeout | undefined;
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("claude did not list its models in time")), DISCOVERY_TIMEOUT_MS);
		});
		return (await Promise.race([session.initializationResult(), timeout])).models;
	} finally {
		clearTimeout(timer);
		session.close();
		abortController.abort();
	}
}

function thinkingLevels(model: ModelInfo): ThinkingLevelMap {
	const supported = new Set<string>(model.supportedEffortLevels ?? []);
	const map: ThinkingLevelMap = { off: null, minimal: supported.has("low") ? "low" : null };
	for (const effort of EFFORTS) map[effort] = supported.has(effort) ? effort : null;
	return map;
}

/**
 * Claude lists aliases ("default", "opus") that can name the same model, so they are merged by the
 * model they resolve to. Limits and prices, which Claude does not list, come from Pi's catalog.
 */
export function toProviderModels(infos: readonly ModelInfo[], catalog: readonly CatalogModel[]): ChatModelConfig[] {
	const known = new Map(catalog.map((model) => [model.id, model]));
	const models = new Map<string, ChatModelConfig>();
	for (const info of infos) {
		const id = (info.resolvedModel ?? info.value).replace(/\[1m\]$/i, "");
		if (models.has(id) || id === "default") continue;
		const entry = known.get(id);
		models.set(id, {
			id,
			name: `${entry?.name ?? info.displayName} (Claude plan)`,
			reasoning: info.supportsEffort === true,
			...(info.supportsEffort ? { thinkingLevelMap: thinkingLevels(info) } : {}),
			input: entry?.input ?? ["text", "image"],
			cost: entry?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: entry?.contextWindow ?? 200_000,
			maxTokens: entry?.maxTokens ?? 32_000,
		});
	}
	return [...models.values()];
}
