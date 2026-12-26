/** Runs one Pi request on a Claude session and converts Claude's messages to Pi's events. */
import type { EffortLevel, Options, SDKMessage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import {
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	ToolCallArgumentsStream,
} from "@earendil-works/pi-ai";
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
import { ClaudeConversation, type ConversationSettings } from "./conversation.js";
import { planLimitError } from "../shared/plan-limits.js";
import type { PlanLimitsReporter } from "../shared/plan-limits-reporter.js";
import { continuation, fingerprint } from "../shared/live-transcript.js";
import { createLogger } from "../shared/logger.js";
import { windowsFromEvent } from "./limits.js";
import type { Runtime } from "./runtime.js";
import { openingBlocks, type PromptBlock, updateBlocks } from "./transcript.js";

const log = createLogger("claude-sdk");

type StreamEvent = SDKPartialAssistantMessage["event"];
type Outcome = { reason: "stop" | "length" | "toolUse" } | { reason: "error" | "aborted"; message: string };
type OpenBlock = { index: number; block: TextContent | ThinkingContent | ToolCall; args?: ToolCallArgumentsStream };

/** Hears the plan limits that came with an answer, and that the plan is used up. */
export type LimitsListener = Pick<PlanLimitsReporter, "update" | "reached">;

/** Claude's prompt cache lives for an hour, so an idle process is of no use after that. */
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

function describeError(kind: string | undefined, text: string): string {
	switch (kind) {
		case "authentication_failed":
		case "oauth_org_not_allowed":
			return `${text || "Claude rejected the login."} Run "claude auth login" in a terminal, then /reload. If you set CLAUDE_CODE_OAUTH_TOKEN, it is used instead of the login: create a new one with "claude setup-token" and start Pi again with it.`;
		case "rate_limit":
			return text || "Claude has too many requests.";
		default:
			return text || `Claude failed${kind ? ` (${kind})` : ""}.`;
	}
}

/** A summary or a replay: it must neither continue nor replace the session's process. */
function isSideRequest(options: SimpleStreamOptions | undefined): boolean {
	return !options?.sessionId || options.disableContinuation === true || options.cacheRetention === "none";
}

/** "You've hit your weekly limit", but not the limit of requests per minute. */
const PLAN_LIMIT_TEXT = /\bhit your (?!.*\b(?:requests?|rate)\b).*\blimit\b/i;

/** Builds one Pi assistant message. Claude's turn can hold several API messages. */
class ResponseBuilder {
	readonly output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #model: Model<Api>;
	readonly #options: SimpleStreamOptions | undefined;
	readonly #conversation: ClaudeConversation;
	readonly #limits: LimitsListener;
	readonly #open = new Map<number, OpenBlock>();
	#earlier = emptyUsage();
	#current = emptyUsage();
	#started = false;
	#stopReason: string | null | undefined;
	#errorKind: string | undefined;
	#errorText = "";
	/** Set when Claude refuses requests until the plan's limit resets. */
	#rejected: { resetsAt: number | undefined } | undefined;

	constructor(
		stream: AssistantMessageEventStream,
		model: Model<Api>,
		options: SimpleStreamOptions | undefined,
		conversation: ClaudeConversation,
		output: AssistantMessage,
		limits: LimitsListener,
	) {
		this.#limits = limits;
		this.#stream = stream;
		this.#model = model;
		this.#options = options;
		this.#conversation = conversation;
		this.output = output;
	}

	/** Returns the outcome when the message ended the response. */
	async handle(message: SDKMessage): Promise<Outcome | undefined> {
		if (message.type === "stream_event") {
			if (message.parent_tool_use_id !== null) return undefined;
			await this.#options?.onProviderStreamEvent?.(message.event, this.#model);
			return await this.#handleEvent(message.event);
		}
		if (message.type === "assistant" && message.error) {
			this.#errorKind = message.error;
			this.#errorText = message.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			return undefined;
		}
		if (message.type === "system" && message.subtype === "api_retry") {
			log.warn("claude retries a request", { attempt: message.attempt, error: message.error });
			return undefined;
		}
		if (message.type === "rate_limit_event") {
			const { status, resetsAt } = message.rate_limit_info;
			this.#rejected = status === "rejected" ? { resetsAt: resetsAt === undefined ? undefined : resetsAt * 1000 } : undefined;
			const windows = windowsFromEvent(message.rate_limit_info);
			// Not awaited: the answer does not wait for this.
			const at = Date.now();
			if (windows) void this.#conversation.account().then((account) => this.#limits.update(windows, account, at));
			return undefined;
		}
		if (message.type !== "result") return undefined;

		this.#closeBlocks();
		if (message.subtype !== "success" || message.is_error) {
			const text = message.subtype === "success" ? message.result : message.errors.filter((line) => !line.startsWith("[ede_diagnostic]")).join("\n");
			const atPlanLimit = [this.#errorText, text].find((line) => PLAN_LIMIT_TEXT.test(line));
			const detail = atPlanLimit || this.#errorText || text;
			// The same error kind also stands for a moment with too many requests, which has nothing to do with the plan.
			if (this.#errorKind === "rate_limit" && (this.#rejected || atPlanLimit)) {
				this.#limits.reached(this.#rejected?.resetsAt);
				return { reason: "error", message: planLimitError(detail || "the limit of your Claude plan is used up.") };
			}
			return { reason: "error", message: describeError(this.#errorKind, detail) };
		}
		if (this.#stopReason === "refusal") return { reason: "error", message: "Claude declined to answer this request." };
		// A message that arrived too late for this turn is answered in the next one.
		if (!this.#conversation.promptsRead(message.user_message_uuids)) return undefined;
		return { reason: this.#stopReason === "max_tokens" ? "length" : "stop" };
	}

	async #handleEvent(event: StreamEvent): Promise<Outcome | undefined> {
		switch (event.type) {
			case "message_start": {
				this.#closeBlocks();
				this.#addUsage(event.message.usage, true);
				this.output.responseId = event.message.id;
				if (event.message.model !== this.#model.id) this.output.responseModel = event.message.model;
				if (!this.#started) {
					this.#started = true;
					await this.#options?.onResponse?.({ status: 200, headers: {} }, this.#model);
					this.#stream.push({ type: "start", partial: this.output });
				}
				return undefined;
			}
			case "content_block_start":
				this.#startBlock(event);
				return undefined;
			case "content_block_delta":
				this.#extendBlock(event);
				return undefined;
			case "content_block_stop":
				this.#closeBlock(event.index);
				return undefined;
			case "message_delta":
				this.#stopReason = event.delta.stop_reason;
				this.#addUsage(event.usage, false);
				return undefined;
			case "message_stop":
				// Claude now waits for Pi to run the tools.
				return this.#stopReason === "tool_use" && this.#conversation.openCalls.size > 0 ? { reason: "toolUse" } : undefined;
			default:
				return undefined;
		}
	}

	#startBlock(event: Extract<StreamEvent, { type: "content_block_start" }>): void {
		const source = event.content_block;
		const index = this.output.content.length;
		if (source.type === "text") {
			const block: TextContent = { type: "text", text: "" };
			this.output.content.push(block);
			this.#open.set(event.index, { index, block });
			this.#stream.push({ type: "text_start", contentIndex: index, partial: this.output });
		} else if (source.type === "thinking") {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			this.output.content.push(block);
			this.#open.set(event.index, { index, block });
			this.#stream.push({ type: "thinking_start", contentIndex: index, partial: this.output });
		} else if (source.type === "tool_use") {
			const name = this.#conversation.piToolName(source.name);
			if (name === undefined) {
				log.warn("claude called a tool that Pi does not have", { tool: source.name });
				return; // Claude Code answers this call itself, with an error.
			}
			this.#conversation.openCalls.add(source.id);
			const block: ToolCall = { type: "toolCall", id: source.id, name, arguments: {} };
			this.output.content.push(block);
			this.#open.set(event.index, { index, block, args: new ToolCallArgumentsStream() });
			this.#stream.push({ type: "toolcall_start", contentIndex: index, partial: this.output });
		}
	}

	#extendBlock(event: Extract<StreamEvent, { type: "content_block_delta" }>): void {
		const open = this.#open.get(event.index);
		if (!open) return;
		const { index: contentIndex, block } = open;
		const { delta } = event;
		if (delta.type === "text_delta" && block.type === "text") {
			block.text += delta.text;
			this.#stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: this.output });
		} else if (delta.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += delta.thinking;
			this.#stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: this.output });
		} else if (delta.type === "input_json_delta" && block.type === "toolCall" && open.args) {
			block.arguments = open.args.append(delta.partial_json);
			this.#stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: this.output });
		}
	}

	#closeBlock(eventIndex: number): void {
		const open = this.#open.get(eventIndex);
		if (!open) return;
		this.#open.delete(eventIndex);
		const { index: contentIndex, block, args } = open;
		if (block.type === "text") {
			this.#stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
		} else if (block.type === "thinking") {
			this.#stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
		} else {
			if (args) Object.assign(block, args.finish());
			this.#stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.output });
		}
	}

	/** A response that broke off leaves blocks open; Pi expects every block to end. */
	#closeBlocks(): void {
		for (const index of [...this.#open.keys()]) this.#closeBlock(index);
	}

	#addUsage(
		usage: {
			input_tokens?: number | null;
			output_tokens?: number | null;
			cache_read_input_tokens?: number | null;
			cache_creation_input_tokens?: number | null;
			cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
			output_tokens_details?: { thinking_tokens?: number | null } | null;
		},
		isNewMessage: boolean,
	): void {
		if (isNewMessage) {
			this.#earlier = this.#sum();
			this.#current = emptyUsage();
		}
		const current = this.#current;
		current.input = usage.input_tokens ?? current.input;
		current.output = usage.output_tokens ?? current.output;
		current.cacheRead = usage.cache_read_input_tokens ?? current.cacheRead;
		current.cacheWrite = usage.cache_creation_input_tokens ?? current.cacheWrite;
		current.cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? current.cacheWrite1h;
		current.reasoning = usage.output_tokens_details?.thinking_tokens ?? current.reasoning;
		// What was used is the sum, but the size of the context is that of the newest message.
		current.totalTokens = current.input + current.output + current.cacheRead + current.cacheWrite;
		const total = this.#sum();
		calculateCost(this.#model, total);
		this.output.usage = total;
	}

	#sum(): Usage {
		const [a, b] = [this.#earlier, this.#current];
		return {
			...emptyUsage(),
			input: a.input + b.input,
			output: a.output + b.output,
			cacheRead: a.cacheRead + b.cacheRead,
			cacheWrite: a.cacheWrite + b.cacheWrite,
			cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0),
			reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
			totalTokens: b.totalTokens,
		};
	}
}

/** What is sent to Claude, in the form extensions can inspect and replace before the request. */
export interface ClaudeRequestPayload {
	model: string;
	effort: string | undefined;
	/** False when a live session is continued, which already has the earlier messages. */
	newSession: boolean;
	system: string;
	tools: string[];
	prompt: PromptBlock[];
}

export class ClaudeSessions {
	readonly #sessions = new Map<string, ClaudeConversation>();
	readonly #all = new Set<ClaudeConversation>();
	readonly #loadRuntime: () => Promise<Runtime>;
	readonly #options: Options;
	readonly #limits: LimitsListener;
	#idleTimer: NodeJS.Timeout | undefined;

	constructor(loadRuntime: () => Promise<Runtime>, options: Options, limits: LimitsListener = { update() {}, reached() {} }) {
		this.#limits = limits;
		this.#loadRuntime = loadRuntime;
		this.#options = options;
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
			.catch((error): Outcome => {
				const message = error instanceof Error ? error.message : String(error);
				return options?.signal?.aborted ? { reason: "aborted", message: "Request was aborted" } : { reason: "error", message };
			})
			.then((outcome) => {
				output.stopReason = outcome.reason;
				if (outcome.reason === "error" || outcome.reason === "aborted") {
					output.errorMessage = outcome.message;
					if (outcome.reason === "error") log.warn("claude request failed", { model: model.id, error: outcome.message });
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
		for (const conversation of this.#all) conversation.close();
		this.#all.clear();
		this.#sessions.clear();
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
		const runtime = await this.#loadRuntime();
		signal?.throwIfAborted();
		const effort = options?.reasoning ? (model.thinkingLevelMap?.[options.reasoning] ?? undefined) : undefined;
		if (effort) output.providerThinkingLevel = effort;
		const settings: ConversationSettings = {
			model: model.id,
			effort: effort as EffortLevel | undefined,
			systemPrompt: getCurrentSystemPrompt(messages),
			tools: getCurrentTools(messages),
		};

		const live = this.#findLive(messages, settings, options);
		const added = live && (await live.ready()) ? continuation(live.seen, messages) : undefined;
		const waiting = new Set(live?.openCalls);
		let prompt = added ? updateBlocks(added, (id) => waiting.has(id)) : openingBlocks(messages);
		const payload: ClaudeRequestPayload = {
			model: settings.model,
			effort,
			newSession: added === undefined,
			system: settings.systemPrompt,
			tools: settings.tools.map((tool) => tool.name),
			prompt,
		};
		const replaced = (await options?.onPayload?.(payload, model)) as Partial<ClaudeRequestPayload> | undefined;
		if (Array.isArray(replaced?.prompt)) prompt = replaced.prompt;
		signal?.throwIfAborted();

		const conversation = live && added ? live : this.#start(runtime, settings, options);
		const oneShot = this.#isOneShot(conversation);
		if (added) {
			try {
				await conversation.update(settings);
			} catch (error) {
				this.#drop(conversation); // it may still have the old model or effort
				throw error;
			}
			signal?.throwIfAborted();
		}

		const builder = new ResponseBuilder(stream, model, options, conversation, output, this.#limits);
		const outcome = await new Promise<Outcome>((resolve, reject) => {
			const onAbort = () => resolve({ reason: "aborted", message: "Request was aborted" });
			signal?.addEventListener("abort", onAbort, { once: true });
			const finish = (settle: () => void) => {
				signal?.removeEventListener("abort", onAbort);
				conversation.listen(undefined);
				settle();
			};
			conversation.listen(async (message, error) => {
				if (message === undefined) {
					finish(() => reject(error ?? new Error("The claude process ended before it answered.")));
					return;
				}
				try {
					const result = await builder.handle(message);
					if (result) finish(() => resolve(result));
				} catch (failure) {
					finish(() => reject(failure));
				}
			});
			conversation.watchAbort(signal);
			// The prompt goes first, so that Claude reads it together with the tool results.
			if (prompt.length > 0) conversation.prompt(prompt);
			if (added) conversation.answerTools(added.filter((message): message is ToolResultMessage => message.role === "toolResult"));
		}).catch((error) => {
			this.#drop(conversation);
			throw error;
		});

		conversation.seen = [...messages.map(fingerprint), fingerprint(output)];
		if (outcome.reason === "error" || oneShot) this.#drop(conversation);
		return outcome;
	}

	/** The session's process, unless this is a side request (a summary, a title) that must not disturb it. */
	#findLive(messages: readonly Message[], settings: ConversationSettings, options: SimpleStreamOptions | undefined): ClaudeConversation | undefined {
		if (!options?.sessionId || isSideRequest(options)) return undefined;
		const live = this.#sessions.get(options.sessionId);
		if (!live || live.closed || live.busy) return undefined;
		return continuation(live.seen, messages) ? live : undefined;
	}

	#start(runtime: Runtime, settings: ConversationSettings, options: SimpleStreamOptions | undefined): ClaudeConversation {
		const conversation = new ClaudeConversation(runtime, this.#processOptions(options), settings);
		this.#all.add(conversation);
		const id = isSideRequest(options) ? undefined : options?.sessionId;
		const previous = id ? this.#sessions.get(id) : undefined;
		const keepsPrevious = previous && !previous.closed && (previous.busy || (previous.hasTools && settings.tools.length === 0));
		const kept = id !== undefined && !keepsPrevious;
		if (kept) {
			if (previous) this.#drop(previous);
			this.#sessions.set(id, conversation);
		}
		log.debug("started claude", { model: settings.model, tools: settings.tools.length, kept });
		this.#watchIdle();
		return conversation;
	}

	/** Writing a long summary request to the prompt cache costs extra, and nothing reads it again. */
	#processOptions(options: SimpleStreamOptions | undefined): Options {
		if (options?.cacheRetention !== "none") return this.#options;
		return { ...this.#options, env: { ...this.#options.env, DISABLE_PROMPT_CACHING: "1" } };
	}

	#isOneShot(conversation: ClaudeConversation): boolean {
		return ![...this.#sessions.values()].includes(conversation);
	}

	#drop(conversation: ClaudeConversation): void {
		conversation.close();
		this.#all.delete(conversation);
		for (const [id, value] of this.#sessions) if (value === conversation) this.#sessions.delete(id);
	}

	#watchIdle(): void {
		this.#idleTimer ??= setInterval(() => this.closeIdle(), 5 * 60 * 1000);
		this.#idleTimer.unref();
	}

	closeIdle(now = Date.now()): void {
		for (const conversation of [...this.#all]) {
			const isIdle = !conversation.busy && conversation.openCalls.size === 0 && now - conversation.lastUsed > IDLE_MS;
			if (isIdle || conversation.closed) this.#drop(conversation);
		}
	}
}
