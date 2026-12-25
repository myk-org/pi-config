/**
 * One live `claude` process for one Pi session.
 *
 * Claude Code normally runs tools itself. Here its own tools are off and Pi's tools are offered by
 * an in-process MCP server. A call to that server waits until Pi has run the tool and sends the
 * transcript back, so every tool still goes through Pi: its checks, its rendering, its subagents.
 */
import { randomUUID } from "node:crypto";
import type { EffortLevel, Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { createLogger } from "../shared/logger.js";
import { TOOL_TIMEOUT_MS } from "./environment.js";
import { accountKey } from "./limits.js";
import type { Runtime } from "./runtime.js";
import type { PromptBlock } from "./transcript.js";

const log = createLogger("claude-sdk");

const SERVER = "pi";
const PREFIX = `mcp__${SERVER}__`;
const TOOL_REFRESH_WAIT_MS = 2_000;
const INTERRUPT_WAIT_MS = 5_000;

export interface ConversationSettings {
	model: string;
	effort: EffortLevel | undefined;
	systemPrompt: string;
	tools: readonly Tool[];
}

/** Receives Claude's messages for the response in progress. `undefined` means the process ended. */
export type Listener = (message: SDKMessage | undefined, error?: Error) => void | Promise<void>;

interface PromptQueue extends AsyncIterable<SDKUserMessage> {
	push(message: SDKUserMessage): void;
	close(): void;
}

function createPromptQueue(): PromptQueue {
	const items: SDKUserMessage[] = [];
	let closed = false;
	let wake = () => {};
	return {
		push(message) {
			items.push(message);
			wake();
		},
		close() {
			closed = true;
			wake();
		},
		async *[Symbol.asyncIterator]() {
			for (;;) {
				while (items.length > 0) yield items.shift()!;
				if (closed) return;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		},
	};
}

/**
 * Pi's tools by the name Claude gets. Claude Code replaces other characters in tool names, so
 * `web.search` becomes `web_search`, or `web_search_2` when Pi also has a `web_search`.
 */
function byClaudeName(tools: readonly Tool[]): Map<string, Tool> {
	const taken = new Set(tools.map((tool) => tool.name));
	const named = new Map<string, Tool>();
	for (const tool of tools) {
		const base = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
		let name = base;
		if (name !== tool.name) for (let count = 2; taken.has(name); count++) name = `${base}_${count}`;
		taken.add(name);
		named.set(name, tool);
	}
	return named;
}

function toMcpTool([name, tool]: [string, Tool]) {
	const schema = JSON.parse(JSON.stringify(tool.parameters ?? {})) as Record<string, unknown>;
	return {
		name,
		description: tool.description,
		inputSchema: { ...schema, type: "object" as const },
		// Without this Claude Code saves a large result to a file, which the model cannot open here.
		_meta: { "anthropic/maxResultSizeChars": 500_000, "anthropic/alwaysLoad": true },
	};
}

function toCallToolResult(message: ToolResultMessage): CallToolResult {
	return {
		content: message.content.map((block) =>
			block.type === "image"
				? { type: "image" as const, data: block.data, mimeType: block.mimeType }
				: { type: "text" as const, text: block.text },
		),
		...(message.isError ? { isError: true } : {}),
	};
}

function withTimeout(work: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		work.then(
			() => resolve(true),
			() => resolve(false),
		).finally(() => clearTimeout(timer));
	});
}

export class ClaudeConversation {
	/** Fingerprints of the transcript Claude already has. */
	seen: string[] = [];
	/** Tool calls Claude made that Pi has not answered yet. */
	readonly openCalls = new Set<string>();
	lastUsed = Date.now();
	closed = false;

	readonly #query: Query;
	readonly #server: McpServer;
	readonly #prompts = createPromptQueue();
	readonly #waiting = new Map<string, (result: CallToolResult) => void>();
	readonly #results = new Map<string, CallToolResult>();
	readonly #unread = new Set<string>();
	#settings: ConversationSettings;
	#toolList: ReturnType<typeof toMcpTool>[] = [];
	#toolNames = new Map<string, string>();
	#toolState = "";
	#toolsListed = () => {};
	#listener: Listener | undefined;
	#interrupted: { finished: Promise<void>; finish: () => void } | undefined;
	#stopWatchingAbort = () => {};
	#account: Promise<string | undefined> | undefined;

	constructor(runtime: Runtime, options: Options, settings: ConversationSettings) {
		this.#settings = settings;
		this.#setTools(settings.tools);
		this.#server = this.#createServer(runtime);
		this.#query = runtime.query({
			prompt: this.#prompts,
			options: {
				...options,
				model: settings.model,
				...(settings.effort ? { effort: settings.effort } : {}),
				systemPrompt: settings.systemPrompt,
				includePartialMessages: true,
				// Send text exactly as written: no @file expansion, no slash commands.
				verbatimPrompts: true,
				thinking: { type: "adaptive", display: "summarized" },
				mcpServers: { [SERVER]: { type: "sdk", name: SERVER, instance: this.#server, timeout: TOOL_TIMEOUT_MS } },
				allowedTools: [`${PREFIX}*`],
			},
		});
		void this.#readMessages();
	}

	get busy(): boolean {
		return this.#listener !== undefined;
	}

	get hasTools(): boolean {
		return this.#toolList.length > 0;
	}

	/** The account this process signed in with when it started. Undefined when Claude does not say. */
	account(): Promise<string | undefined> {
		this.#account ??= this.#query.accountInfo().then(accountKey).catch((error) => {
			log.warn("claude did not tell its account", { error: String(error) });
			return undefined;
		});
		return this.#account;
	}

	/** Pi's name of a tool Claude called, or undefined for a tool that Pi does not have. */
	piToolName(name: string): string | undefined {
		return name.startsWith(PREFIX) ? this.#toolNames.get(name.slice(PREFIX.length)) : undefined;
	}

	/** Whether every prompt sent so far was read. A late one is answered in a turn of its own. */
	promptsRead(uuids: readonly string[] | undefined): boolean {
		if (uuids === undefined) this.#unread.clear();
		else for (const uuid of uuids) this.#unread.delete(uuid);
		return this.#unread.size === 0;
	}

	listen(listener: Listener | undefined): void {
		this.#listener = listener;
		this.lastUsed = Date.now();
	}

	/** Changes model, effort and tools without a restart, which would lose the prompt cache. */
	async update(settings: ConversationSettings): Promise<void> {
		const previous = this.#settings;
		this.#settings = settings;
		if (settings.model !== previous.model) await this.#query.setModel(settings.model);
		if (settings.effort !== previous.effort) {
			await this.#query.applyFlagSettings({ effortLevel: settings.effort ?? null });
		}
		if (!this.#setTools(settings.tools)) return;
		const listed = new Promise<void>((resolve) => {
			this.#toolsListed = resolve;
		});
		this.#server.sendToolListChanged();
		if (!(await withTimeout(listed, TOOL_REFRESH_WAIT_MS))) log.warn("claude did not reload the tool list in time");
	}

	/** Answers open tool calls. A call Pi gave no result for is answered with an error. */
	answerTools(messages: readonly ToolResultMessage[]): void {
		const answers = new Map(messages.map((message) => [message.toolCallId, toCallToolResult(message)]));
		for (const id of this.openCalls) {
			const result = answers.get(id) ?? { content: [{ type: "text" as const, text: "The tool returned no result." }], isError: true };
			const deliver = this.#waiting.get(id);
			this.#waiting.delete(id);
			if (deliver) deliver(result);
			else this.#results.set(id, result);
		}
		this.openCalls.clear();
	}

	prompt(content: PromptBlock[]): void {
		const uuid = randomUUID();
		this.#unread.add(uuid);
		this.#prompts.push({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content } });
	}

	/**
	 * Interrupts when the user aborts. The signal is watched until the next request, because Pi runs
	 * the tools between two requests and the user can abort there too.
	 */
	watchAbort(signal: AbortSignal | undefined): void {
		this.#stopWatchingAbort();
		this.#stopWatchingAbort = () => {};
		if (!signal) return;
		const onAbort = () => void this.interrupt();
		signal.addEventListener("abort", onAbort, { once: true });
		this.#stopWatchingAbort = () => signal.removeEventListener("abort", onAbort);
	}

	async interrupt(): Promise<void> {
		if (this.closed || this.#interrupted) return;
		let finish = () => {};
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});
		this.#interrupted = { finished, finish };
		this.#listener = undefined;
		this.openCalls.clear();
		this.#results.clear();
		log.debug("interrupting claude");
		try {
			await this.#query.interrupt();
		} catch (error) {
			log.warn("claude could not be interrupted", { error: String(error) });
			this.close();
		}
	}

	/** Waits until an interrupted turn is over. False means the process is no longer usable. */
	async ready(): Promise<boolean> {
		if (this.#interrupted && !(await withTimeout(this.#interrupted.finished, INTERRUPT_WAIT_MS))) {
			log.warn("claude did not stop after an interrupt");
			this.close();
		}
		return !this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.watchAbort(undefined);
		this.#prompts.close();
		for (const deliver of this.#waiting.values()) {
			deliver({ content: [{ type: "text", text: "The session was closed." }], isError: true });
		}
		this.#waiting.clear();
		this.#interrupted?.finish();
		try {
			this.#query.close();
		} catch (error) {
			log.warn("closing claude failed", { error: String(error) });
		}
	}

	/** Returns whether the tools changed. */
	#setTools(tools: readonly Tool[]): boolean {
		const named = byClaudeName(tools);
		const list = [...named].map(toMcpTool);
		const state = JSON.stringify(list);
		if (state === this.#toolState) return false;
		this.#toolState = state;
		this.#toolList = list;
		this.#toolNames = new Map([...named].map(([name, tool]) => [name, tool.name]));
		return true;
	}

	#createServer({ McpServer, ListToolsRequestSchema, CallToolRequestSchema }: Runtime): McpServer {
		const server = new McpServer({ name: SERVER, version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
		// The low-level handlers take JSON schemas as they are; McpServer.registerTool wants Zod.
		server.server.setRequestHandler(ListToolsRequestSchema, () => {
			// After the reply is written, so that Claude has the list before the prompt that follows.
			setImmediate(this.#toolsListed);
			return { tools: this.#toolList };
		});
		server.server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
			const id = (request.params._meta as Record<string, unknown> | undefined)?.["claudecode/toolUseId"];
			if (typeof id !== "string") {
				log.warn("claude sent a tool call without its id", { tool: request.params.name });
				return { content: [{ type: "text", text: "The call had no id, so Pi could not run it." }], isError: true };
			}
			const ready = this.#results.get(id);
			if (ready) {
				this.#results.delete(id);
				return ready;
			}
			return new Promise<CallToolResult>((resolve) => {
				this.#waiting.set(id, resolve);
				extra.signal.addEventListener("abort", () => {
					this.#waiting.delete(id);
					resolve({ content: [{ type: "text", text: "Cancelled." }], isError: true });
				}, { once: true });
			});
		});
		return server;
	}

	async #readMessages(): Promise<void> {
		let failure: Error | undefined;
		try {
			for await (const message of this.#query) {
				if (this.#interrupted) {
					// What is left of the interrupted turn; its result message ends it.
					if (message.type !== "result") continue;
					this.#unread.clear();
					this.#interrupted.finish();
					this.#interrupted = undefined;
					continue;
				}
				await this.#listener?.(message);
			}
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
			if (!this.closed) log.warn("claude ended with an error", { error: failure.message });
		}
		const listener = this.#listener;
		this.#listener = undefined;
		this.close();
		await listener?.(undefined, failure);
	}
}
