import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import { sanitizeLogSegment } from "../logger.ts";

const vertexMock = vi.hoisted(() => ({
	ctorArgs: [] as Array<Record<string, unknown>>,
	request: undefined as any,
	requestOptions: undefined as any,
	events: [] as Array<Record<string, unknown>>,
}));
vi.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: class {
		constructor(opts: Record<string, unknown>) {
			vertexMock.ctorArgs.push(opts);
		}
		messages = {
			stream: (request: unknown, requestOptions?: unknown) => {
				vertexMock.request = request;
				vertexMock.requestOptions = requestOptions;
				const events = vertexMock.events;
				return {
					async *[Symbol.asyncIterator]() {
						for (const event of events) {
							yield event;
						}
					},
				};
			},
		};
	},
}));

let convertMessages: typeof import("../index.js").convertMessages;
let mapStopReason: typeof import("../index.js").mapStopReason;
let usesAdaptiveThinking: typeof import("../index.js").usesAdaptiveThinking;
let applyThinkingParams: typeof import("../index.js").applyThinkingParams;
let streamVertexClaude: typeof import("../index.js").streamVertexClaude;

beforeAll(async () => {
	const helpers = await import("../index.js");
	convertMessages = helpers.convertMessages;
	mapStopReason = helpers.mapStopReason;
	usesAdaptiveThinking = helpers.usesAdaptiveThinking;
	applyThinkingParams = helpers.applyThinkingParams;
	streamVertexClaude = helpers.streamVertexClaude;
});

const model = {
	id: "test-model",
	name: "Test Model",
	api: "vertex-claude-api",
	provider: "google-vertex-claude",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
} as const;

const oldTool: Tool = { name: "old_tool", description: "Old", parameters: { type: "object", properties: {} } };
const currentTool: Tool = {
	name: "current_tool",
	description: "Current",
	parameters: {
		type: "object",
		properties: { value: { type: "string" } },
		required: ["value"],
	},
};

async function captureRequest(context: TranscriptContext) {
	process.env.GOOGLE_CLOUD_PROJECT = "test-project";
	process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;
	for await (const _event of streamVertexClaude(model as any, context)) {}
	return vertexMock.request;
}

beforeEach(() => {
	vertexMock.ctorArgs.length = 0;
	vertexMock.request = undefined;
	vertexMock.requestOptions = undefined;
	vertexMock.events = [];
});

describe("Vertex transcript request state", () => {
	it("uses the current system prompt", async () => {
		const context = normalizeContext({ systemPrompt: "Initial instructions", messages: [] });
		context.messages.push({ role: "system", content: "Updated instructions", timestamp: 1 });

		const request = await captureRequest(context);

		expect(request.system[0].text).toBe("Initial instructions\n\nUpdated instructions");
	});

	it("uses the current tools", async () => {
		const context = normalizeContext({ messages: [], tools: [oldTool] });
		context.messages.push({
			role: "system",
			content: "",
			toolsRemoved: [{ name: oldTool.name }],
			toolsAdded: [currentTool],
			timestamp: 1,
		});

		const request = await captureRequest(context);

		expect(request.tools).toEqual([
			{
				name: "current_tool",
				description: "Current",
				input_schema: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
				},
				cache_control: { type: "ephemeral" },
			},
		]);
	});

	it("attaches cache_control only to the last tool definition and stays within 4 breakpoints (#1251)", async () => {
		const context = normalizeContext({
			systemPrompt: "Initial instructions",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
			tools: [oldTool, currentTool],
		});
		context.messages.push({ role: "system", content: "Updated instructions", timestamp: 2 });

		const request = await captureRequest(context);

		expect(request.tools).toHaveLength(2);
		expect(request.tools[0]).not.toHaveProperty("cache_control");
		expect(request.tools[1].cache_control).toEqual({ type: "ephemeral" });

		// Verify total breakpoints across tools + system + messages <= 4 (exactly 3)
		const toolBreakpoints = request.tools.filter((t: any) => t.cache_control).length;
		const systemBreakpoints = (request.system ?? []).filter((b: any) => b.cache_control).length;
		const msgBreakpoints = request.messages
			.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
			.filter((b: any) => b.cache_control).length;
		expect(toolBreakpoints + systemBreakpoints + msgBreakpoints).toBe(3);
	});
});

describe("vertex-claude helpers", () => {
	it("maps known stop reasons and throws on unknown", () => {
		expect(mapStopReason("end_turn")).toBe("stop");
		expect(mapStopReason("tool_use")).toBe("toolUse");
		expect(() => mapStopReason("unknown")).toThrow(/Unhandled stop reason/);
	});

	it("adds cache_control to last tool_result block", () => {
		const model = {
			id: "test-model",
			name: "Test Model",
			api: "vertex-claude-api",
			provider: "google-vertex-claude",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 100,
		} as const;

		const messages = [
			{ role: "user", content: "hi" },
			{
				role: "toolResult",
				toolCallId: "tool-1",
				content: [{ type: "text", text: "ok" }],
				isError: false,
			},
		];

		const params = convertMessages(messages as any, model as any);
		const lastMessage = params[params.length - 1];
		const lastBlock = lastMessage.content[lastMessage.content.length - 1];

		expect(lastBlock.type).toBe("tool_result");
		expect(lastBlock.cache_control).toEqual({ type: "ephemeral" });
	});

	it("attaches cache_control when last user message has plain-string content", () => {
		const messages = [
			{ role: "user", content: "first question" },
			{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
			{ role: "user", content: "follow-up \uD800 question" },
		];

		const params = convertMessages(messages as any, model as any);

		expect(params[0]).toEqual({ role: "user", content: "first question" });
		expect(params[2]).toEqual({
			role: "user",
			content: [
				{
					type: "text",
					text: "follow-up \uFFFD question",
					cache_control: { type: "ephemeral" },
				},
			],
		});
	});
});

describe("adaptive vs extended thinking", () => {
	it("uses adaptive thinking for Opus/Sonnet 4.6+", () => {
		expect(usesAdaptiveThinking("claude-opus-4-8")).toBe(true);
		expect(usesAdaptiveThinking("claude-opus-4-8-1m")).toBe(true);
		expect(usesAdaptiveThinking("claude-opus-4-6")).toBe(true);
		expect(usesAdaptiveThinking("claude-opus-4-6-1m")).toBe(true);
		expect(usesAdaptiveThinking("claude-sonnet-4-6")).toBe(true);
	});

	it("keeps extended thinking for 4.5 and older", () => {
		expect(usesAdaptiveThinking("claude-opus-4-5@20251101")).toBe(false);
		expect(usesAdaptiveThinking("claude-sonnet-4-5@20250929")).toBe(false);
		expect(usesAdaptiveThinking("claude-haiku-4-5@20251001")).toBe(false);
		expect(usesAdaptiveThinking("claude-3-7-sonnet@20250219")).toBe(false);
	});

	it("maps pi reasoning levels to effort", () => {
		const cases: Array<[string, string]> = [
			["minimal", "low"],
			["low", "low"],
			["medium", "medium"],
			["high", "high"],
			["xhigh", "xhigh"],
			["max", "max"],
		];
		for (const [reasoning, effort] of cases) {
			const params = { max_tokens: 4096 };
			applyThinkingParams(params, "claude-opus-4-6", reasoning);
			expect(params.output_config).toEqual({ effort });
			expect(params.thinking).toEqual({ type: "adaptive" });
		}
	});

	it("clamps extended thinking so max_tokens stays within model maxTokens", () => {
		const params = { max_tokens: 4096 };
		applyThinkingParams(params, "claude-opus-4-5@20251101", "max", undefined, 32000);
		const thinking = params.thinking as { type: string; budget_tokens: number };
		expect(thinking.type).toBe("enabled");
		expect(params.max_tokens).toBeLessThanOrEqual(32000);
		expect(thinking.budget_tokens).toBeLessThan(params.max_tokens);
		expect(thinking.budget_tokens).toBe(32000 - 1024);
		expect(params.max_tokens).toBe(32000);
	});
});

describe("package-local logger", () => {
	const originalPiLog = process.env.PI_LOG;
	const originalNamed = process.env.PI_LOG_PI_VERTEX_CLAUDE;

	afterEach(() => {
		if (originalPiLog === undefined) delete process.env.PI_LOG;
		else process.env.PI_LOG = originalPiLog;
		if (originalNamed === undefined) delete process.env.PI_LOG_PI_VERTEX_CLAUDE;
		else process.env.PI_LOG_PI_VERTEX_CLAUDE = originalNamed;
	});

	it("sanitizes log path segments against traversal", () => {
		expect(sanitizeLogSegment("../etc/passwd")).toBe(".._etc_passwd");
		expect(sanitizeLogSegment("foo/../../bar")).toBe("foo_.._.._bar");
		expect(sanitizeLogSegment("a\\b")).toBe("a_b");
		expect(sanitizeLogSegment("...")).toBe("_");
		expect(sanitizeLogSegment("")).toBe("_");
	});
});

describe("Vertex client caching with per-request headers (#1181)", () => {
	const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
	const savedRegion = process.env.GOOGLE_CLOUD_LOCATION;
	const savedCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;

	afterEach(() => {
		if (savedProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
		else process.env.GOOGLE_CLOUD_PROJECT = savedProject;
		if (savedRegion === undefined) delete process.env.GOOGLE_CLOUD_LOCATION;
		else process.env.GOOGLE_CLOUD_LOCATION = savedRegion;
		if (savedCreds === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedCreds;
	});

	it("reuses AnthropicVertex client for same project/region/credentials across standard vs -1m models", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "cache-test-project";
		process.env.GOOGLE_CLOUD_LOCATION = "us-east5";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;

		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		const controller = new AbortController();

		for await (const _e of streamVertexClaude({ ...model, id: "claude-opus-4-6" } as any, context, {
			signal: controller.signal,
		})) {
		}
		expect(vertexMock.ctorArgs).toHaveLength(1);
		expect(vertexMock.ctorArgs[0]).toEqual({ projectId: "cache-test-project", region: "us-east5" });
		expect(vertexMock.requestOptions.signal).toBe(controller.signal);
		expect(vertexMock.requestOptions.headers["anthropic-beta"]).toBe(
			"fine-grained-tool-streaming-2025-05-14,interleaved-thinking-2025-05-14",
		);

		for await (const _e of streamVertexClaude({ ...model, id: "claude-opus-4-6-1m" } as any, context)) {
		}
		expect(vertexMock.ctorArgs).toHaveLength(1);
		expect(vertexMock.request.model).toBe("claude-opus-4-6");
		expect(vertexMock.requestOptions.headers["anthropic-beta"]).toBe(
			"fine-grained-tool-streaming-2025-05-14,interleaved-thinking-2025-05-14,context-1m-2025-08-07",
		);
	});

	it("creates a distinct client when projectId, region, or credentials path changes", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "proj-a";
		process.env.GOOGLE_CLOUD_LOCATION = "us-east5";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;

		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		for await (const _e of streamVertexClaude(model as any, context)) {
		}
		const afterFirst = vertexMock.ctorArgs.length;

		process.env.GOOGLE_CLOUD_PROJECT = "proj-b";
		for await (const _e of streamVertexClaude(model as any, context)) {
		}
		expect(vertexMock.ctorArgs.length).toBe(afterFirst + 1);

		process.env.GOOGLE_CLOUD_LOCATION = "europe-west1";
		for await (const _e of streamVertexClaude(model as any, context)) {
		}
		expect(vertexMock.ctorArgs.length).toBe(afterFirst + 2);

		process.env.GOOGLE_APPLICATION_CREDENTIALS = new URL("../package.json", import.meta.url).pathname;
		for await (const _e of streamVertexClaude(model as any, context)) {
		}
		expect(vertexMock.ctorArgs.length).toBe(afterFirst + 3);
	});

	it("refreshes cached client when the ADC credentials file changes on disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-vertex-adc-"));
		const adcFile = join(dir, "adc.json");
		try {
			writeFileSync(adcFile, '{"type":"authorized_user","refresh_token":"old"}');
			process.env.GOOGLE_CLOUD_PROJECT = "adc-rotate-proj";
			process.env.GOOGLE_CLOUD_LOCATION = "us-east5";
			process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;

			const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
			for await (const _e of streamVertexClaude(model as any, context)) {
			}
			const afterFirst = vertexMock.ctorArgs.length;

			// Unchanged credentials file reuses cached client.
			for await (const _e of streamVertexClaude(model as any, context)) {
			}
			expect(vertexMock.ctorArgs.length).toBe(afterFirst);

			// Re-login replaces the file contents/mtime -> client must be recreated.
			writeFileSync(adcFile, '{"type":"authorized_user","refresh_token":"new-token"}');
			const future = new Date(Date.now() + 5000);
			utimesSync(adcFile, future, future);
			for await (const _e of streamVertexClaude(model as any, context)) {
			}
			expect(vertexMock.ctorArgs.length).toBe(afterFirst + 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("streaming tool-call incremental JSON assembly (#1191)", () => {
	const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
	const savedCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;

	afterEach(() => {
		if (savedProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
		else process.env.GOOGLE_CLOUD_PROJECT = savedProject;
		if (savedCreds === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedCreds;
	});

	it("assembles chunked tool arguments cleanly without leaking internal properties", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "stream-test-project";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;

		const chunks = ['{"pa', 'th":', ' "/tmp/a', '.txt",', ' "count"', ": 42", "}"];
		vertexMock.events = [
			{
				type: "message_start",
				message: { usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "thinking", thinking: "", signature: "" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "thinking_delta", thinking: "hmm" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "signature_delta", signature: "sig-1" },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: { type: "tool_use", id: "call-1", name: "write", input: {} },
			},
			...chunks.map((partial_json) => ({
				type: "content_block_delta",
				index: 1,
				delta: { type: "input_json_delta", partial_json },
			})),
			{ type: "content_block_stop", index: 1 },
			{
				type: "message_delta",
				delta: { stop_reason: "tool_use" },
				usage: { output_tokens: 20 },
			},
		];

		const context = normalizeContext({ messages: [{ role: "user", content: "write file", timestamp: 1 }] });
		const events: Array<any> = [];
		const deltaArgSnapshots: Array<Record<string, unknown>> = [];
		for await (const ev of streamVertexClaude(model as any, context)) {
			events.push(ev);
			if (ev.type === "toolcall_delta") {
				const block = ev.partial.content[ev.contentIndex] as any;
				expect(block).not.toHaveProperty("index");
				expect(block).not.toHaveProperty("partialJson");
				deltaArgSnapshots.push(structuredClone(block.arguments));
			}
		}

		const deltas = events.filter((e) => e.type === "toolcall_delta");
		expect(deltas).toHaveLength(chunks.length);
		// Verify observable incremental partial argument snapshots evolve before all fields arrive.
		expect(deltaArgSnapshots.some((snap) => typeof snap.path === "string" && !("count" in snap))).toBe(true);
		expect(deltaArgSnapshots[chunks.length - 1]).toEqual({ path: "/tmp/a.txt", count: 42 });

		const endEvent = events.find((e) => e.type === "toolcall_end");
		expect(endEvent).toBeDefined();
		expect(endEvent.toolCall).toEqual({
			type: "toolCall",
			id: "call-1",
			name: "write",
			arguments: { path: "/tmp/a.txt", count: 42 },
		});

		const doneEvent = events.find((e) => e.type === "done");
		expect(doneEvent?.reason).toBe("toolUse");
		expect(doneEvent?.message.content[0]).toEqual({
			type: "thinking",
			thinking: "hmm",
			thinkingSignature: "sig-1",
		});
	});

	it("reports argumentsError on malformed completed tool JSON", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "stream-test-project";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;

		vertexMock.events = [
			{ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "bad-call", name: "write", input: {} },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"unterminated' },
			},
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
		];

		const context = normalizeContext({ messages: [{ role: "user", content: "run", timestamp: 1 }] });
		const events: Array<any> = [];
		for await (const ev of streamVertexClaude(model as any, context)) {
			events.push(ev);
		}

		const doneEvent = events.find((e) => e.type === "done");
		expect(doneEvent?.message.content[0]).toMatchObject({
			type: "toolCall",
			id: "bad-call",
			name: "write",
			arguments: {},
		});
		expect(doneEvent?.message.content[0].argumentsError).toBeDefined();
	});

	it("preserves message_start usage fields across message_delta updates (#1257)", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "stream-test-project";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;
		const pricedModel = { ...model, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };

		vertexMock.events = [
			{
				type: "message_start",
				message: {
					usage: {
						input_tokens: 100,
						output_tokens: 1,
						cache_read_input_tokens: 500,
						cache_creation_input_tokens: 50,
					},
				},
			},
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 40 },
			},
		];

		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		let doneEvent: any;
		for await (const ev of streamVertexClaude(pricedModel as any, context)) {
			if (ev.type === "done") doneEvent = ev;
		}
		expect(doneEvent?.message.usage).toMatchObject({
			input: 100,
			output: 40,
			cacheRead: 500,
			cacheWrite: 50,
			totalTokens: 690,
		});
		expect(doneEvent?.message.usage.cost.total).toBeGreaterThan(0);
	});

	it("forwards unbranded TranscriptContext through the registered streamSimple bridge (#1394)", async () => {
		process.env.GOOGLE_CLOUD_PROJECT = "stream-test-project";
		process.env.GOOGLE_APPLICATION_CREDENTIALS = import.meta.filename;

		const registerProvider = vi.fn();
		const mod = await import("../index.js");
		mod.default({ registerProvider } as any);

		expect(registerProvider).toHaveBeenCalledTimes(1);
		const [providerName, providerConfig] = registerProvider.mock.calls[0];
		expect(providerName).toBe("google-vertex-claude");
		expect(typeof providerConfig.streamSimple).toBe("function");

		vertexMock.events = [
			{ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
		];

		const unbrandedContext = {
			messages: [{ role: "user" as const, content: "hi", timestamp: 1 }],
		};
		let doneEvent: any;
		for await (const ev of providerConfig.streamSimple(model as any, unbrandedContext as any, { maxTokens: 128 })) {
			if (ev.type === "done") doneEvent = ev;
		}
		expect(doneEvent?.type).toBe("done");
		expect(vertexMock.request?.max_tokens).toBe(128);
	});
});
