/**
 * Google Vertex AI Claude Provider Extension
 *
 * Provides access to Anthropic Claude models via Google Vertex AI.
 * Uses Google Cloud Application Default Credentials (ADC) for authentication.
 *
 * Prerequisites:
 *   1. Install dependencies: cd ~/.pi/agent/extensions/vertex-claude && npm install
 *   2. Authenticate with Google Cloud: gcloud auth application-default login
 *   3. Set environment variables:
 *      - GOOGLE_CLOUD_PROJECT, GCLOUD_PROJECT, or ANTHROPIC_VERTEX_PROJECT_ID: Your GCP project ID
 *      - GOOGLE_CLOUD_LOCATION: Region (optional, defaults to us-east5)
 *
 * Usage:
 *   pi --provider google-vertex-claude --model claude-sonnet-4@20250514
 *
 * Or add to your shell config:
 *   function piv
 *     set -x GOOGLE_CLOUD_PROJECT your-project-id
 *     set -x GOOGLE_CLOUD_LOCATION us-east5
 *     pi --provider google-vertex-claude --model claude-opus-4-5@20251101 $argv
 *   end
 */

import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import type { Base64ImageSource, ContentBlockParam, MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages.js";
import * as piAi from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	ImageContent,
	Message,
	Model,
	SimpleStreamOptions,
	StopReason,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolCallArgumentsStream as ToolCallArgumentsStreamType,
	ToolResultMessage,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as partialParse } from "partial-json";
import { createLogger } from "./logger.ts";

const {
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
} = piAi;

const log = createLogger("pi-vertex-claude");

// =============================================================================
// Models from models.dev google-vertex-anthropic
// Pricing from: https://cloud.google.com/vertex-ai/generative-ai/pricing#partner-models
// =============================================================================

export interface VertexClaudeModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	rank: number;
	label?: string;
}

const VERTEX_CLAUDE_MODELS: VertexClaudeModel[] = [
	{
		id: "claude-opus-4-8",
		name: "Claude Opus 4.8 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1000000,
		maxTokens: 128000,
		rank: 0,
	},
	{
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 200000,
		maxTokens: 128000,
		rank: 0,
	},
	{
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		rank: 0,
	},
	{
		id: "claude-opus-4-5@20251101",
		name: "Claude Opus 4.5 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		contextWindow: 200000,
		maxTokens: 32000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-opus-4-1@20250805",
		name: "Claude Opus 4.1 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		contextWindow: 200000,
		maxTokens: 32000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-opus-4@20250514",
		name: "Claude Opus 4 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		contextWindow: 200000,
		maxTokens: 32000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-sonnet-4-5@20250929",
		name: "Claude Sonnet 4.5 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-sonnet-4@20250514",
		name: "Claude Sonnet 4 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-3-7-sonnet@20250219",
		name: "Claude 3.7 Sonnet (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-haiku-4-5@20251001",
		name: "Claude Haiku 4.5 (Vertex)",
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 200000,
		maxTokens: 64000,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-3-5-sonnet-v2@20241022",
		name: "Claude 3.5 Sonnet v2 (Vertex)",
		reasoning: false,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8192,
		rank: 2,
		label: "legacy",
	},
	{
		id: "claude-3-5-haiku@20241022",
		name: "Claude 3.5 Haiku (Vertex)",
		reasoning: false,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
		contextWindow: 200000,
		maxTokens: 8192,
		rank: 2,
		label: "legacy",
	},
];

// Model IDs that support 1M context window via the anthropic-beta header
const CONTEXT_1M_MODEL_IDS = new Set(["claude-opus-4-6", "claude-sonnet-4-6"]);
const CONTEXT_1M_BETA = "context-1m-2025-08-07";

export function buildModels(): VertexClaudeModel[] {
	const models = [...VERTEX_CLAUDE_MODELS];

	if (process.env.VERTEX_CLAUDE_1M === "true") {
		for (const model of VERTEX_CLAUDE_MODELS) {
			if (CONTEXT_1M_MODEL_IDS.has(model.id)) {
				models.push({
					...model,
					id: `${model.id}-1m`,
					name: model.name.replace("(Vertex)", "(Vertex 1M)"),
					contextWindow: 1000000,
					rank: model.rank + 1,
					label: "1M context",
				});
			}
		}
	}

	return models;
}

// =============================================================================
// Helper Functions
// =============================================================================

type ProjectEnvVar = "GOOGLE_CLOUD_PROJECT" | "GCLOUD_PROJECT" | "ANTHROPIC_VERTEX_PROJECT_ID";

const DEFAULT_ADC_PATH = join(homedir(), ".config", "gcloud", "application_default_credentials.json");

type CachedVertexClient = { credentialsStamp: string; client: AnthropicVertex };
const vertexClients = new Map<string, CachedVertexClient>();

function resolveAdcPath(): string {
	return process.env.GOOGLE_APPLICATION_CREDENTIALS || DEFAULT_ADC_PATH;
}

function getCredentialsStamp(adcPath: string): string {
	try {
		const st = statSync(adcPath);
		return `${st.mtimeMs}:${st.size}:${st.ino}`;
	} catch {
		return "missing";
	}
}

function getVertexClient(projectId: string, region: string): AnthropicVertex {
	const adcPath = resolveAdcPath();
	const credentialsStamp = getCredentialsStamp(adcPath);
	const baseUrl = process.env.ANTHROPIC_VERTEX_BASE_URL ?? "";
	const cacheKey = `${projectId}\0${region}\0${adcPath}\0${baseUrl}`;
	const cached = vertexClients.get(cacheKey);
	if (cached && cached.credentialsStamp === credentialsStamp) {
		log.debug("getVertexClient: cache hit", { projectId, region });
		return cached.client;
	}
	log.debug(
		cached
			? "getVertexClient: refreshing client after credentials update"
			: "getVertexClient: creating client",
		{ projectId, region },
	);
	const client = new AnthropicVertex({ projectId, region });
	vertexClients.set(cacheKey, { credentialsStamp, client });
	return client;
}

function hasAdcCredentials(): boolean {
	return existsSync(resolveAdcPath());
}

export function resolveProjectId(): { id: string; envVar: ProjectEnvVar } | undefined {
	if (process.env.GOOGLE_CLOUD_PROJECT) {
		return { id: process.env.GOOGLE_CLOUD_PROJECT, envVar: "GOOGLE_CLOUD_PROJECT" };
	}
	if (process.env.GCLOUD_PROJECT) {
		return { id: process.env.GCLOUD_PROJECT, envVar: "GCLOUD_PROJECT" };
	}
	if (process.env.ANTHROPIC_VERTEX_PROJECT_ID) {
		return { id: process.env.ANTHROPIC_VERTEX_PROJECT_ID, envVar: "ANTHROPIC_VERTEX_PROJECT_ID" };
	}
	return undefined;
}

function sanitizeSurrogates(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/g, "\uFFFD");
}

function toAnthropicBlock(block: TextContent | ImageContent): ContentBlockParam {
	if (block.type === "text") {
		return { type: "text", text: sanitizeSurrogates(block.text) };
	}
	return {
		type: "image",
		source: {
			type: "base64",
			media_type: block.mimeType as Base64ImageSource["media_type"],
			data: block.data,
		},
	};
}

function convertContentBlocks(content: (TextContent | ImageContent)[]): string | ContentBlockParam[] {
	const hasImages = content.some((c) => c.type === "image");
	if (!hasImages) {
		return sanitizeSurrogates(content.map((c) => (c as TextContent).text).join("\n"));
	}

	const blocks = content.map(toAnthropicBlock);

	if (!blocks.some((b) => b.type === "text")) {
		blocks.unshift({ type: "text", text: "(see attached image)" });
	}

	return blocks;
}

export function convertMessages(messages: Message[], model: Model<Api>): any[] {
	const params: any[] = [];

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];

		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim()) {
					params.push({ role: "user", content: sanitizeSurrogates(msg.content) });
				}
			} else {
				const blocks = msg.content.map(toAnthropicBlock);
				// Filter out images if model doesn't support them
				let filteredBlocks = !model?.input.includes("image") ? blocks.filter((b) => b.type !== "image") : blocks;
				filteredBlocks = filteredBlocks.filter((b) => {
					if (b.type === "text") {
						return b.text.trim().length > 0;
					}
					return true;
				});
				if (filteredBlocks.length > 0) {
					params.push({ role: "user", content: filteredBlocks });
				}
			}
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];
			for (const block of msg.content) {
				if (block.type === "text" && block.text.trim()) {
					blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
				} else if (block.type === "thinking") {
					const thinkingBlock = block as ThinkingContent;
					if (thinkingBlock.redacted) {
						if (thinkingBlock.thinkingSignature?.trim()) {
							blocks.push({
								type: "redacted_thinking" as any,
								data: thinkingBlock.thinkingSignature,
							});
						}
					} else if (block.thinking.trim()) {
						// If thinking signature is missing/empty, convert to plain text
						if (thinkingBlock.thinkingSignature?.trim()) {
							blocks.push({
								type: "thinking" as any,
								thinking: sanitizeSurrogates(block.thinking),
								signature: thinkingBlock.thinkingSignature,
							});
						} else {
							blocks.push({ type: "text", text: sanitizeSurrogates(block.thinking) });
						}
					}
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: block.name,
						input: block.arguments,
					});
				}
			}
			if (blocks.length > 0) {
				params.push({ role: "assistant", content: blocks });
			}
		} else if (msg.role === "toolResult") {
			const toolResults: any[] = [];
			toolResults.push({
				type: "tool_result",
				tool_use_id: msg.toolCallId,
				content: convertContentBlocks(msg.content),
				is_error: msg.isError,
			});

			// Collect consecutive tool results
			let j = i + 1;
			while (j < messages.length && messages[j].role === "toolResult") {
				const nextMsg = messages[j] as ToolResultMessage;
				toolResults.push({
					type: "tool_result",
					tool_use_id: nextMsg.toolCallId,
					content: convertContentBlocks(nextMsg.content),
					is_error: nextMsg.isError,
				});
				j++;
			}
			i = j - 1;
			params.push({ role: "user", content: toolResults });
		}
	}

	// Add cache control to last user message
	if (params.length > 0) {
		const last = params[params.length - 1];
		if (last.role === "user") {
			if (Array.isArray(last.content)) {
				const lastBlock = last.content[last.content.length - 1];
				if (lastBlock && (lastBlock.type === "text" || lastBlock.type === "image" || lastBlock.type === "tool_result")) {
					lastBlock.cache_control = { type: "ephemeral" };
				}
			} else if (typeof last.content === "string") {
				last.content = [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }];
				log.debug("convertMessages: attached cache_control to string user message");
			}
		}
	}

	return params;
}

function convertTools(tools: Tool[]): any[] {
	const converted: any[] = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		input_schema: {
			type: "object",
			properties: (tool.parameters as any).properties || {},
			required: (tool.parameters as any).required || [],
		},
	}));
	if (converted.length > 0) {
		converted[converted.length - 1].cache_control = { type: "ephemeral" };
	}
	return converted;
}

export function mapStopReason(reason: string): StopReason {
	switch (reason) {
		case "end_turn":
		case "pause_turn":
		case "stop_sequence":
			return "stop";
		case "max_tokens":
			return "length";
		case "tool_use":
			return "toolUse";
		case "refusal":
			return "error";
		default: {
			throw new Error(`Unhandled stop reason: ${reason}`);
		}
	}
}

export function stripOneMSuffix(id: string): string {
	const stripped = id.endsWith("-1m") ? id.slice(0, -3) : id;
	log.debug("stripOneMSuffix", { id, stripped });
	return stripped;
}

/** Opus/Sonnet 4.6+ use adaptive thinking. 4.5 and older require enabled + budget_tokens. */
export function usesAdaptiveThinking(modelId: string): boolean {
	const match = /^claude-(opus|sonnet)-4-(\d+)/.exec(stripOneMSuffix(modelId));
	const adaptive = match != null && Number(match[2]) >= 6;
	log.debug("usesAdaptiveThinking", { modelId, adaptive });
	return adaptive;
}

const DEFAULT_THINKING_BUDGETS: Record<string, number> = {
	minimal: 1024,
	low: 4096,
	medium: 10240,
	high: 20480,
	xhigh: 32768,
	max: 32768,
};

const EFFORT_BY_REASONING: Record<string, "low" | "medium" | "high" | "xhigh" | "max"> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

function normalizeReasoning(reasoning: string): string {
	const level = reasoning.trim().toLowerCase();
	log.debug("normalizeReasoning", { reasoning, level });
	return level;
}

export function resolveThinkingBudget(
	reasoning: string,
	thinkingBudgets?: Record<string, number | undefined>,
): number {
	const level = normalizeReasoning(reasoning);
	const mapped = level === "max" ? "xhigh" : level;
	const budgetKey = mapped === "xhigh" ? "high" : mapped;
	const budget = thinkingBudgets?.[budgetKey] ?? DEFAULT_THINKING_BUDGETS[mapped] ?? 10240;
	log.debug("resolveThinkingBudget", { reasoning: level, budgetKey, budget });
	return budget;
}

export function applyThinkingParams(
	params: { max_tokens: number; thinking?: unknown; output_config?: unknown },
	modelId: string,
	reasoning: string,
	thinkingBudgets?: Record<string, number | undefined>,
	modelMaxTokens?: number,
): void {
	const level = normalizeReasoning(reasoning);
	if (level === "off") {
		delete params.thinking;
		delete params.output_config;
		log.debug("applyThinkingParams: off, omit thinking", { modelId });
		return;
	}

	if (usesAdaptiveThinking(modelId)) {
		const effort = EFFORT_BY_REASONING[level] ?? "high";
		params.thinking = { type: "adaptive" };
		params.output_config = { effort };
		log.debug("applyThinkingParams: adaptive", { modelId, reasoning: level, effort });
		return;
	}

	const minOutputTokens = 1024;
	let thinkingBudget = resolveThinkingBudget(level, thinkingBudgets);
	const cap = modelMaxTokens && modelMaxTokens > 0 ? modelMaxTokens : undefined;
	if (cap !== undefined) {
		const maxBudget = Math.max(minOutputTokens, cap - minOutputTokens);
		if (thinkingBudget > maxBudget) {
			log.debug("applyThinkingParams: clamp budget to model maxTokens", {
				modelId,
				requestedBudget: thinkingBudget,
				maxBudget,
				modelMaxTokens: cap,
			});
			thinkingBudget = maxBudget;
		}
		if (params.max_tokens > cap) {
			params.max_tokens = cap;
		}
	}
	if (params.max_tokens <= thinkingBudget) {
		const raised = thinkingBudget + minOutputTokens;
		params.max_tokens = cap !== undefined ? Math.min(cap, raised) : raised;
	}
	if (thinkingBudget >= params.max_tokens) {
		thinkingBudget = Math.max(minOutputTokens, params.max_tokens - minOutputTokens);
		log.debug("applyThinkingParams: shrink budget below max_tokens", {
			modelId,
			thinkingBudget,
			max_tokens: params.max_tokens,
		});
	}
	params.thinking = {
		type: "enabled",
		budget_tokens: thinkingBudget,
	};
	log.debug("applyThinkingParams: extended", {
		modelId,
		reasoning: level,
		thinkingBudget,
		max_tokens: params.max_tokens,
		modelMaxTokens: cap,
	});
}

// Streaming JSON parser for tool arguments
export function parseStreamingJson(partialJson: string): Record<string, any> {
	if (!partialJson || partialJson.trim() === "") {
		return {};
	}
	try {
		return JSON.parse(partialJson);
	} catch {
		try {
			return partialParse(partialJson) ?? {};
		} catch {
			return {};
		}
	}
}

export interface StreamingToolArgs {
	append(delta: string): Record<string, any>;
	finish(): { arguments: Record<string, any>; argumentsError?: string };
}

/**
 * Use pi-ai >=1.5.0 ToolCallArgumentsStream when present; fall back to single-parse-on-finish
 * on older pi-ai releases so extension loading never fails with a missing named export.
 */
export function createToolCallArgumentsStream(
	StreamCtor: (new () => ToolCallArgumentsStreamType) | null = (
		piAi as { ToolCallArgumentsStream?: new () => ToolCallArgumentsStreamType }
	).ToolCallArgumentsStream ?? null,
): StreamingToolArgs {
	if (StreamCtor) {
		return new StreamCtor();
	}
	log.debug("createToolCallArgumentsStream: ToolCallArgumentsStream unavailable, using fallback");
	let raw = "";
	return {
		append(delta: string) {
			raw += delta;
			return {};
		},
		finish() {
			return { arguments: parseStreamingJson(raw) };
		},
	};
}

function updateUsage(
	usage: AssistantMessage["usage"],
	eventUsage: {
		input_tokens?: number | null;
		output_tokens?: number | null;
		cache_read_input_tokens?: number | null;
		cache_creation_input_tokens?: number | null;
	},
	model: Model<Api>,
): void {
	if (eventUsage.input_tokens != null) usage.input = eventUsage.input_tokens;
	if (eventUsage.output_tokens != null) usage.output = eventUsage.output_tokens;
	if (eventUsage.cache_read_input_tokens != null) usage.cacheRead = eventUsage.cache_read_input_tokens;
	if (eventUsage.cache_creation_input_tokens != null) usage.cacheWrite = eventUsage.cache_creation_input_tokens;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	calculateCost(model, usage);
}

// =============================================================================
// Streaming Implementation
// =============================================================================

export function streamVertexClaude(
	model: Model<Api>,
	// Structural Pick avoids nominal unique-symbol mismatch when pi-coding-agent and
	// pi-vertex-claude resolve separate @earendil-works/pi-ai copies (#1394).
	context: Pick<TranscriptContext, "messages">,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	log.debug("streamVertexClaude: preparing transcript", { modelId: model.id, messageCount: context.messages.length });
	const stream = createAssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		try {
			// Get project and region from environment
			const projectInfo = resolveProjectId();
			const region = process.env.GOOGLE_CLOUD_LOCATION || process.env.CLOUD_ML_REGION || "us-east5";

			if (!projectInfo) {
				throw new Error(
					"Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT, GCLOUD_PROJECT, or ANTHROPIC_VERTEX_PROJECT_ID.\n" +
						"Also ensure you've run: gcloud auth application-default login",
				);
			}

			if (!hasAdcCredentials()) {
				throw new Error(
					"Vertex AI requires Application Default Credentials. Run: gcloud auth application-default login\n" +
						"or set GOOGLE_APPLICATION_CREDENTIALS to a service account key file.",
				);
			}

			// Configure beta features for thinking and fine-grained streaming
			const betaFeatures = ["fine-grained-tool-streaming-2025-05-14", "interleaved-thinking-2025-05-14"];

			// Add 1M context beta header for -1m model variants
			if (model.id.endsWith("-1m")) {
				betaFeatures.push(CONTEXT_1M_BETA);
			}

			// Reuse AnthropicVertex client per (projectId, region, credentials, baseURL) to preserve GoogleAuth token cache
			const client = getVertexClient(projectInfo.id, region);

			// Build request params — strip -1m suffix for the actual API model ID
			const apiModelId = stripOneMSuffix(model.id);
			const params: MessageCreateParamsStreaming = {
				model: apiModelId,
				messages: convertMessages(context.messages, model),
				max_tokens: options?.maxTokens || Math.floor(model.maxTokens / 3),
				stream: true,
			};

			// Add system prompt with cache control
			const systemPrompt = getCurrentSystemPrompt(context.messages);
			if (systemPrompt) {
				params.system = [
					{
						type: "text",
						text: sanitizeSurrogates(systemPrompt),
						cache_control: { type: "ephemeral" },
					},
				];
			}

			// Add temperature if specified
			if (options?.temperature !== undefined) {
				params.temperature = options.temperature;
			}

			// Add tools if provided
			const tools = getCurrentTools(context.messages);
			log.debug("streamVertexClaude: resolved transcript state", {
				modelId: model.id,
				hasSystemPrompt: Boolean(systemPrompt),
				toolCount: tools.length,
			});
			if (tools.length > 0) {
				params.tools = convertTools(tools);
			}

			if (options?.reasoning && model.reasoning) {
				applyThinkingParams(
					params as { max_tokens: number; thinking?: unknown; output_config?: unknown },
					model.id,
					options.reasoning,
					options.thinkingBudgets as Record<string, number | undefined> | undefined,
					model.maxTokens,
				);
			}

			// Start streaming — pass per-request beta header so cached clients work across standard and -1m models
			const anthropicStream = client.messages.stream(params, {
				signal: options?.signal,
				headers: { "anthropic-beta": betaFeatures.join(",") },
			});
			stream.push({ type: "start", partial: output });

			type OpenBlock = {
				block: ThinkingContent | TextContent | ToolCall;
				contentIndex: number;
				arguments?: StreamingToolArgs;
			};
			const openBlocks = new Map<number, OpenBlock>();

			for await (const event of anthropicStream) {
				if (event.type === "message_start") {
					updateUsage(output.usage, event.message.usage as any, model);
				} else if (event.type === "content_block_start") {
					if (event.content_block.type === "text") {
						const block: TextContent = { type: "text", text: "" };
						const contentIndex = output.content.length;
						output.content.push(block);
						openBlocks.set(event.index, { block, contentIndex });
						stream.push({ type: "text_start", contentIndex, partial: output });
					} else if (event.content_block.type === "thinking") {
						const block: ThinkingContent = {
							type: "thinking",
							thinking: "",
							thinkingSignature: "",
						};
						const contentIndex = output.content.length;
						output.content.push(block);
						openBlocks.set(event.index, { block, contentIndex });
						stream.push({ type: "thinking_start", contentIndex, partial: output });
					} else if (event.content_block.type === "tool_use") {
						const block: ToolCall = {
							type: "toolCall",
							id: event.content_block.id,
							name: event.content_block.name,
							arguments: (event.content_block.input as Record<string, any>) ?? {},
						};
						const contentIndex = output.content.length;
						output.content.push(block);
						openBlocks.set(event.index, {
							block,
							contentIndex,
							arguments: createToolCallArgumentsStream(),
						});
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
					}
				} else if (event.type === "content_block_delta") {
					const open = openBlocks.get(event.index);
					if (!open) continue;
					const { block, contentIndex } = open;

					if (event.delta.type === "text_delta" && block.type === "text") {
						block.text += event.delta.text;
						stream.push({ type: "text_delta", contentIndex, delta: event.delta.text, partial: output });
					} else if (event.delta.type === "thinking_delta" && block.type === "thinking") {
						block.thinking += event.delta.thinking;
						stream.push({
							type: "thinking_delta",
							contentIndex,
							delta: event.delta.thinking,
							partial: output,
						});
					} else if (event.delta.type === "input_json_delta" && block.type === "toolCall" && open.arguments) {
						block.arguments = open.arguments.append(event.delta.partial_json);
						stream.push({
							type: "toolcall_delta",
							contentIndex,
							delta: event.delta.partial_json,
							partial: output,
						});
					} else if (event.delta.type === "signature_delta" && block.type === "thinking") {
						block.thinkingSignature = (block.thinkingSignature || "") + (event.delta as any).signature;
					}
				} else if (event.type === "content_block_stop") {
					const open = openBlocks.get(event.index);
					if (!open) continue;
					openBlocks.delete(event.index);
					const { block, contentIndex } = open;

					if (block.type === "text") {
						stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
					} else if (block.type === "thinking") {
						stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
					} else if (block.type === "toolCall") {
						if (open.arguments) {
							Object.assign(block, open.arguments.finish());
						}
						stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
					}
				} else if (event.type === "message_delta") {
					if ((event.delta as any).stop_reason) {
						output.stopReason = mapStopReason((event.delta as any).stop_reason);
						if ((event.delta as any).stop_reason === "refusal") {
							output.errorMessage = (event.delta as any).stop_details?.explanation || "The model refused to complete the request";
						}
					}
					updateUsage(output.usage, event.usage as any, model);
				}
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : JSON.stringify(error);
			log.warn("streamVertexClaude: stream failed", {
				modelId: model.id,
				stopReason: output.stopReason,
				error: output.errorMessage,
			});
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

// =============================================================================
// Extension Entry Point
// =============================================================================

type ProviderStreamSimple = NonNullable<Parameters<ExtensionAPI["registerProvider"]>[1]["streamSimple"]>;

export default function (pi: ExtensionAPI) {
	const projectInfo = resolveProjectId();
	if (!projectInfo || !hasAdcCredentials()) {
		return;
	}

	// Get region from environment for baseUrl (used for display, SDK handles actual endpoint)
	const region = process.env.GOOGLE_CLOUD_LOCATION || process.env.CLOUD_ML_REGION || "us-east5";

	// Bridge across duplicate @earendil-works/pi-ai installs (e.g. 1.6.0 root + 1.6.1 nested under
	// pi-coding-agent) whose nominal #private / unique-symbol fields differ despite identical runtime shape (#1394).
	const streamSimple: ProviderStreamSimple = (model, context, options) =>
		streamVertexClaude(
			model as unknown as Model<Api>,
			context as unknown as Pick<TranscriptContext, "messages">,
			options as unknown as SimpleStreamOptions | undefined,
		) as unknown as ReturnType<ProviderStreamSimple>;

	pi.registerProvider("google-vertex-claude", {
		baseUrl: `https://${region}-aiplatform.googleapis.com`, // Display URL, SDK handles actual endpoint
		apiKey: "$" + projectInfo.envVar, // Env var requires $ prefix for pi 0.77.0+
		api: "vertex-claude-api", // Custom API identifier

		models: buildModels(),

		streamSimple,
	});
}
