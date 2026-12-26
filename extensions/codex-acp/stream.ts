/** Runs one Pi request on a Codex thread and converts Codex's events to Pi's events. */
import { calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Message,
	Model,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai";
import { continuation, fingerprint, toolsByApiName } from "../shared/live-transcript.js";
import { createLogger } from "../shared/logger.js";
import { isPlanLimitError, planLimitError } from "../shared/plan-limits.js";
import type { AppServer } from "./app-server.js";
import { signInHint } from "./environment.js";
import { LONG_CONTEXT_WINDOW } from "./models.js";
import { CodexThread, type ThreadSettings } from "./thread.js";
import { type HistoryItem, openingItems, type TurnInput, updateInput } from "./transcript.js";

const log = createLogger("codex-acp");

type Outcome = { reason: "stop" | "toolUse" } | { reason: "error" | "aborted"; message: string };
type Params = Record<string, any>;
type TurnError = { message?: string; codexErrorInfo?: unknown; additionalDetails?: string | null };

/** OpenAI drops an idle prompt cache within the hour, so an idle thread is of no use after that. */
const IDLE_MS = 65 * 60 * 1000;

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Pi reads some of these texts: "context window" starts a compaction, "usage limit reached" a backup model. */
function describeError({ message, codexErrorInfo, additionalDetails }: TurnError): string {
	const text = [message, additionalDetails].filter(Boolean).join(" ");
	switch (typeof codexErrorInfo === "string" ? codexErrorInfo : undefined) {
		case "unauthorized":
			return `${text || "OpenAI rejected the login."} ${signInHint(process.env)}`;
		case "contextWindowExceeded":
			return `The conversation exceeds the context window of this model. ${text}`.trim();
		case "usageLimitExceeded":
			return planLimitError(text || "the limit of your ChatGPT plan is used up.");
		default:
			return text || "Codex failed.";
	}
}

/** A summary or a replay: it must neither continue nor replace the session's thread. */
function isSideRequest(options: SimpleStreamOptions | undefined): boolean {
	return !options?.sessionId || options.disableContinuation === true || options.cacheRetention === "none";
}

/** Builds one Pi assistant message. */
class ResponseBuilder {
	readonly output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #model: Model<Api>;
	readonly #options: SimpleStreamOptions | undefined;
	readonly #thread: CodexThread;
	readonly #open = new Map<string, { index: number; block: TextContent | ThinkingContent; part?: number }>();
	readonly #streamed = new Set<string>();
	readonly #used = emptyUsage();
	#started = false;

	constructor(stream: AssistantMessageEventStream, model: Model<Api>, options: SimpleStreamOptions | undefined, thread: CodexThread, output: AssistantMessage) {
		this.#stream = stream;
		this.#model = model;
		this.#options = options;
		this.#thread = thread;
		this.output = output;
	}

	/** True when content was shown, so the request cannot be repeated on another thread. */
	get started(): boolean {
		return this.#started;
	}

	/** Returns the outcome when the event ended the response. */
	async handle(method: string, params: Params): Promise<Outcome | undefined> {
		await this.#options?.onProviderStreamEvent?.({ type: method, ...params }, this.#model);
		switch (method) {
			case "item/agentMessage/delta":
				await this.#append("text", params.itemId, params.delta);
				return undefined;
			case "item/reasoning/summaryTextDelta":
				await this.#append("thinking", params.itemId, params.delta, params.summaryIndex);
				return undefined;
			case "item/completed":
				if (params.item.type === "agentMessage" && params.item.text && !this.#streamed.has(params.item.id)) {
					await this.#append("text", params.item.id, params.item.text);
				}
				this.#closeBlock(params.item.id);
				return undefined;
			case "rawResponseItem/completed":
				if (params.item.type === "function_call" && this.#thread.isCurrentTurn(params.turnId)) await this.#addToolCall(params.item);
				return undefined;
			case "rawResponse/completed":
				this.output.responseId = params.responseId;
				this.#addUsage(params.usage);
				// Codex now waits for Pi to run the tools.
				if (this.#thread.openCalls.size === 0) return undefined;
				this.#closeBlocks();
				return { reason: "toolUse" };
			case "model/rerouted":
				this.output.responseModel = params.toModel;
				return undefined;
			case "error":
				if (params.willRetry) log.warn("codex retries a request", { error: params.error?.message });
				return undefined;
			case "turn/completed": {
				this.#closeBlocks();
				const { status, error } = params.turn;
				if (status === "completed") {
					await this.#start();
					return { reason: "stop" };
				}
				return { reason: "error", message: status === "interrupted" ? "Codex stopped the answer." : describeError(error ?? {}) };
			}
			default:
				return undefined;
		}
	}

	async #start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		await this.#options?.onResponse?.({ status: 200, headers: {} }, this.#model);
		this.#stream.push({ type: "start", partial: this.output });
	}

	async #append(kind: "text" | "thinking", id: string, delta: string, part?: number): Promise<void> {
		await this.#start();
		this.#streamed.add(id);
		let open = this.#open.get(id);
		if (!open) {
			const block: TextContent | ThinkingContent = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
			open = { index: this.output.content.length, block, part };
			this.output.content.push(block);
			this.#open.set(id, open);
			this.#stream.push({ type: `${kind}_start`, contentIndex: open.index, partial: this.output });
		}
		const text = open.part === part ? delta : `\n\n${delta}`;
		open.part = part;
		if (open.block.type === "text") open.block.text += text;
		else open.block.thinking += text;
		this.#stream.push({ type: `${kind}_delta`, contentIndex: open.index, delta: text, partial: this.output });
	}

	async #addToolCall(item: { name: string; arguments: string; call_id: string }): Promise<void> {
		const name = this.#thread.piToolName(item.name);
		if (name === undefined) {
			log.warn("codex called a tool that Pi does not have", { tool: item.name });
			return; // Codex answers this call itself, with an error.
		}
		await this.#start();
		this.#closeBlocks();
		this.#thread.openCalls.add(item.call_id);
		let args: ToolCall["arguments"] = {};
		try {
			args = JSON.parse(item.arguments || "{}");
		} catch {
			log.warn("codex sent tool arguments that are not JSON", { tool: name }); // Pi's own check of the arguments reports it
		}
		const toolCall: ToolCall = { type: "toolCall", id: item.call_id, name, arguments: args };
		const contentIndex = this.output.content.length;
		this.output.content.push(toolCall);
		this.#stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
		this.#stream.push({ type: "toolcall_delta", contentIndex, delta: item.arguments, partial: this.output });
		this.#stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: this.output });
	}

	#closeBlock(id: string): void {
		const open = this.#open.get(id);
		if (!open) return;
		this.#open.delete(id);
		const { index: contentIndex, block } = open;
		if (block.type === "text") this.#stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
		else this.#stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
	}

	/** A response that broke off leaves blocks open; Pi expects every block to end. */
	#closeBlocks(): void {
		for (const id of [...this.#open.keys()]) this.#closeBlock(id);
	}

	/** What was used is the sum, but the size of the context is that of the newest response. */
	#addUsage(usage: Record<string, number> | null): void {
		if (!usage) return;
		const { inputTokens = 0, cachedInputTokens = 0, cacheWriteInputTokens = 0, outputTokens = 0, reasoningOutputTokens = 0 } = usage;
		const used = this.#used;
		used.input += Math.max(0, inputTokens - cachedInputTokens - cacheWriteInputTokens);
		used.cacheRead += cachedInputTokens;
		used.cacheWrite += cacheWriteInputTokens;
		used.output += outputTokens;
		used.reasoning = (used.reasoning ?? 0) + reasoningOutputTokens;
		used.totalTokens = inputTokens + outputTokens;
		calculateCost(this.#model, used);
		this.output.usage = { ...used, cost: { ...used.cost } };
	}
}

/** What is sent to Codex, in the form extensions can inspect and replace before the request. */
export interface CodexRequestPayload {
	model: string;
	effort: string | undefined;
	/** False when a live thread is continued, which already has the earlier messages. */
	newThread: boolean;
	system: string;
	tools: string[];
	/** The earlier conversation. Empty when a live thread is continued. */
	history: HistoryItem[];
	input: TurnInput[];
}

export class CodexSessions {
	readonly #sessions = new Map<string, CodexThread>();
	readonly #all = new Set<CodexThread>();
	readonly #open: () => Promise<AppServer>;
	#server: Promise<AppServer> | undefined;
	#idleTimer: NodeJS.Timeout | undefined;

	readonly #onLimitReached: (server: AppServer | undefined) => Promise<void>;

	/** `open` starts Codex and checks the login. The answer fails only after `onLimitReached` is done. */
	constructor(open: () => Promise<AppServer>, onLimitReached: (server: AppServer | undefined) => Promise<void> = async () => {}) {
		this.#open = open;
		this.#onLimitReached = onLimitReached;
	}

	stream(model: Model<Api>, context: Pick<TranscriptContext, "messages">, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};
		void this.#run(stream, output, model, context.messages, options)
			.catch((error): Outcome => ({ reason: "error", message: error instanceof Error ? error.message : String(error) }))
			.then((result) => {
				const outcome: Outcome = options?.signal?.aborted ? { reason: "aborted", message: "Request was aborted" } : result;
				output.stopReason = outcome.reason;
				if (outcome.reason === "error" || outcome.reason === "aborted") {
					output.errorMessage = outcome.message;
					if (outcome.reason === "error") log.warn("codex request failed", { model: model.id, error: outcome.message });
					stream.push({ type: "error", reason: outcome.reason, error: output });
				} else {
					stream.push({ type: "done", reason: outcome.reason, message: output });
				}
				stream.end();
			});
		return stream;
	}

	closeAll(): void {
		clearInterval(this.#idleTimer);
		this.#idleTimer = undefined;
		for (const thread of this.#all) thread.close();
		this.#all.clear();
		this.#sessions.clear();
		this.#closeServer();
	}

	#closeServer(): void {
		void this.#server?.then((server) => server.close(), () => {});
		this.#server = undefined;
	}

	/** One process for all threads. A new one is started when the last one ended. */
	async #connect(): Promise<AppServer> {
		const current = this.#server;
		if (current && !(await current.then((server) => server.closed, () => true))) return current;
		if (this.#server === current) this.#server = this.#open();
		return this.#server!;
	}

	async #run(
		stream: AssistantMessageEventStream,
		output: AssistantMessage,
		model: Model<Api>,
		messages: Message[],
		options: SimpleStreamOptions | undefined,
	): Promise<Outcome> {
		const signal = options?.signal;
		signal?.throwIfAborted();
		const effort = options?.reasoning ? (model.thinkingLevelMap?.[options.reasoning] ?? undefined) : undefined;
		const settings: ThreadSettings = {
			model: model.id,
			longContext: model.contextWindow === LONG_CONTEXT_WINDOW,
			effort,
			systemPrompt: getCurrentSystemPrompt(messages),
			tools: getCurrentTools(messages),
		};

		const live = this.#findLive(messages, settings, options);
		const added = live && (await live.ready()) ? continuation(live.seen, messages) : undefined;
		const apiNames = new Map([...toolsByApiName(settings.tools)].map(([name, tool]) => [tool.name, name]));
		const opening = () => openingItems(messages, (name) => apiNames.get(name) ?? name.replace(/[^\w-]/g, "_"));
		const waiting = new Set(live?.openCalls);
		const prepare = async (continues: boolean) => {
			const { history, input } = continues ? { history: [], input: updateInput(added!, (id) => waiting.has(id)) } : opening();
			const payload: CodexRequestPayload = {
				model: settings.model,
				effort,
				newThread: !continues,
				system: settings.systemPrompt,
				tools: settings.tools.map((tool) => tool.name),
				history,
				input,
			};
			const replaced = (await options?.onPayload?.(payload, model)) as Partial<CodexRequestPayload> | undefined;
			signal?.throwIfAborted();
			return {
				history: Array.isArray(replaced?.history) ? replaced.history : history,
				input: Array.isArray(replaced?.input) ? replaced.input : input,
			};
		};

		if (live && added) {
			const { input } = await prepare(true);
			const results = added.filter((message): message is ToolResultMessage => message.role === "toolResult");
			const { outcome, answered } = await this.#ask(live, stream, output, model, settings, input, results, options);
			if (answered || signal?.aborted) return this.#finish(live, messages, output, outcome);
			// The process or the turn ended while Pi was busy. A new thread knows the whole conversation.
			log.warn("the codex thread is gone, starting a new one", { error: "message" in outcome ? outcome.message : undefined });
			this.#drop(live);
		}
		const { history, input } = await prepare(false);
		const server = await this.#connect();
		signal?.throwIfAborted();
		const thread = await CodexThread.start(server, settings);
		this.#keep(thread, settings, options);
		try {
			await thread.addHistory(history);
			signal?.throwIfAborted();
		} catch (error) {
			this.#drop(thread);
			throw error;
		}
		const { outcome } = await this.#ask(thread, stream, output, model, settings, input, [], options);
		return this.#finish(thread, messages, output, outcome);
	}

	/** `answered` is false when nothing came back, so the request can be made again on another thread. */
	async #ask(
		thread: CodexThread,
		stream: AssistantMessageEventStream,
		output: AssistantMessage,
		model: Model<Api>,
		settings: ThreadSettings,
		input: TurnInput[],
		results: readonly ToolResultMessage[],
		options: SimpleStreamOptions | undefined,
	): Promise<{ outcome: Outcome; answered: boolean }> {
		const signal = options?.signal;
		const builder = new ResponseBuilder(stream, model, options, thread, output);
		let answered = false;
		const outcome = await new Promise<Outcome>((resolve) => {
			let queue = Promise.resolve();
			let done = false;
			const onAbort = () => finish({ reason: "aborted", message: "Request was aborted" });
			const finish = (result: Outcome) => {
				if (done) return;
				done = true;
				signal?.removeEventListener("abort", onAbort);
				thread.listen(undefined);
				resolve(result);
			};
			const fail = (error: unknown) => finish({ reason: "error", message: error instanceof Error ? error.message : String(error) });
			signal?.addEventListener("abort", onAbort, { once: true });
			thread.listen((method, params, error) => {
				if (method === undefined) {
					queue = queue.then(() => fail(error));
					return;
				}
				queue = queue.then(async () => {
					if (done) return;
					const result = await builder.handle(method, params);
					if (!result) return;
					answered = true;
					finish(result);
				}).catch(fail);
			});
			thread.watchAbort(signal);
			thread.send(settings, input, results).then((used) => {
				if (used) output.providerThinkingLevel = used;
			}, fail);
		});
		return { outcome, answered: answered || builder.started };
	}

	async #finish(thread: CodexThread, messages: Message[], output: AssistantMessage, outcome: Outcome): Promise<Outcome> {
		if (outcome.reason === "error" && isPlanLimitError(outcome.message)) {
			await this.#onLimitReached(await this.#server?.catch(() => undefined));
		}
		thread.seen = [...messages.map(fingerprint), fingerprint(output)];
		if (outcome.reason === "error" || ![...this.#sessions.values()].includes(thread)) this.#drop(thread);
		// A new process reads the login again.
		if (outcome.reason === "error" && outcome.message.includes(signInHint(process.env))) this.#closeServer();
		return outcome;
	}

	/** The session's thread, unless this is a side request (a summary, a title) that must not disturb it. */
	#findLive(messages: readonly Message[], settings: ThreadSettings, options: SimpleStreamOptions | undefined): CodexThread | undefined {
		if (!options?.sessionId || isSideRequest(options)) return undefined;
		const live = this.#sessions.get(options.sessionId);
		if (!live || live.closed || live.busy || !live.accepts(settings)) return undefined;
		return continuation(live.seen, messages) ? live : undefined;
	}

	/** Remembers a new thread. It becomes the session's thread unless it is a side request. */
	#keep(thread: CodexThread, settings: ThreadSettings, options: SimpleStreamOptions | undefined): void {
		this.#all.add(thread);
		const id = isSideRequest(options) ? undefined : options?.sessionId;
		const previous = id ? this.#sessions.get(id) : undefined;
		const keepsPrevious = previous && !previous.closed && (previous.busy || (previous.hasTools && settings.tools.length === 0));
		const kept = id !== undefined && !keepsPrevious;
		if (kept) {
			if (previous) this.#drop(previous);
			this.#sessions.set(id, thread);
		}
		log.debug("started a codex thread", { model: settings.model, tools: settings.tools.length, kept });
		this.#idleTimer ??= setInterval(() => this.closeIdle(), 5 * 60 * 1000);
		this.#idleTimer.unref();
	}

	#drop(thread: CodexThread): void {
		thread.close();
		this.#all.delete(thread);
		for (const [id, value] of this.#sessions) if (value === thread) this.#sessions.delete(id);
	}

	closeIdle(now = Date.now()): void {
		for (const thread of [...this.#all]) {
			const isIdle = !thread.busy && thread.openCalls.size === 0 && now - thread.lastUsed > IDLE_MS;
			if (isIdle || thread.closed) this.#drop(thread);
		}
		if (this.#all.size === 0) this.#closeServer();
	}
}
