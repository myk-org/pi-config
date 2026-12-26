/**
 * One live Codex thread for one Pi session.
 *
 * The thread has none of Codex's own tools, only Pi's. When Codex calls one, the call waits until Pi
 * has run it and sends the transcript back, so every tool still goes through Pi: its checks, its
 * rendering, its subagents.
 */
import { tmpdir } from "node:os";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { settlesWithin, toolsByApiName } from "../shared/live-transcript.js";
import { createLogger } from "../shared/logger.js";
import type { AppServer } from "./app-server.js";
import { LONG_CONTEXT_REQUEST } from "./models.js";
import { type HistoryItem, toToolAnswer, type TurnInput } from "./transcript.js";

const log = createLogger("codex-acp");

const INTERRUPT_WAIT_MS = 5_000;

export interface ThreadSettings {
	model: string;
	longContext: boolean;
	effort: string | undefined;
	systemPrompt: string;
	tools: readonly Tool[];
}

/** An event of the response in progress. Without a method, the connection ended with `error`. */
export type Listener = (method: string | undefined, params: Record<string, any>, error?: Error) => void;

function toolSpecs(tools: readonly Tool[]) {
	return [...toolsByApiName(tools)].map(([name, tool]) => ({
		type: "function",
		name,
		description: tool.description,
		inputSchema: { ...(JSON.parse(JSON.stringify(tool.parameters ?? {})) as object), type: "object" },
	}));
}

export class CodexThread {
	/** Fingerprints of the transcript Codex already has. */
	seen: string[] = [];
	/** Tool calls Codex made that Pi has not answered yet. */
	readonly openCalls = new Set<string>();
	lastUsed = Date.now();
	closed = false;
	readonly hasTools: boolean;

	readonly #server: AppServer;
	readonly #id: string;
	readonly #piNames: Map<string, string>;
	readonly #toolState: string;
	/** Codex asks for a call before or after the response that contains it is over. */
	readonly #waiting = new Map<string, (result: unknown) => void>();
	readonly #results = new Map<string, unknown>();
	#turn: { id: string | undefined; model: string; effort: string | undefined } | undefined;
	#listener: Listener | undefined;
	#interrupted: { finished: Promise<void>; finish: () => void } | undefined;
	#stopWatchingAbort = () => {};

	static async start(server: AppServer, settings: ThreadSettings): Promise<CodexThread> {
		const dynamicTools = toolSpecs(settings.tools);
		const started = await server.request<{ thread: { id: string }; isolatedDynamicTools?: boolean }>("thread/start", {
			model: settings.model,
			modelProvider: "openai",
			ephemeral: true,
			...(settings.longContext ? { config: { model_context_window: LONG_CONTEXT_REQUEST } } : {}),
			cwd: tmpdir(),
			approvalPolicy: "never",
			sandbox: "read-only",
			environments: [],
			baseInstructions: settings.systemPrompt || "You are a helpful assistant.",
			// Required, and empty so that the user's own Codex instructions are not added.
			developerInstructions: "",
			isolatedDynamicTools: true,
			experimentalRawEvents: true,
			dynamicTools,
		});
		if (started.isolatedDynamicTools !== true) {
			await server.request("thread/unsubscribe", { threadId: started.thread.id }).catch(() => {});
			throw new Error("This codex would add its own tools and rules. Update it, for example with `npm install -g @openai/codex`, and run /reload.");
		}
		return new CodexThread(server, started.thread.id, settings, JSON.stringify(dynamicTools));
	}

	private constructor(server: AppServer, id: string, settings: ThreadSettings, toolState: string) {
		this.#server = server;
		this.#id = id;
		this.#toolState = toolState;
		this.#piNames = new Map([...toolsByApiName(settings.tools)].map(([name, tool]) => [name, tool.name]));
		this.hasTools = settings.tools.length > 0;
		server.listen(id, {
			event: (method, params) => this.#onEvent(method, params),
			callTool: (callId) => this.#callTool(callId),
			end: (error) => {
				const listener = this.#listener;
				this.close();
				listener?.(undefined, {}, error);
			},
		});
	}

	get busy(): boolean {
		return this.#listener !== undefined;
	}

	/** Whether the thread can go on with these settings. Codex fixes the tools for a thread, and the model for a turn. */
	accepts(settings: ThreadSettings): boolean {
		if (JSON.stringify(toolSpecs(settings.tools)) !== this.#toolState) return false;
		return this.openCalls.size === 0 || this.#turn?.model === settings.model;
	}

	/** Pi's name of a tool Codex called, or undefined for a tool that Pi does not have. */
	piToolName(name: string): string | undefined {
		return this.#piNames.get(name);
	}

	/**
	 * Whether an event is about the turn in progress. Codex reports the history of a new thread like new
	 * items, before it starts the turn. A tool call in there must never run again.
	 */
	isCurrentTurn(turnId: unknown): boolean {
		return this.#turn?.id !== undefined && this.#turn.id === turnId;
	}

	listen(listener: Listener | undefined): void {
		this.#listener = listener;
		this.lastUsed = Date.now();
	}

	async addHistory(items: HistoryItem[]): Promise<void> {
		if (items.length > 0) await this.#server.request("thread/inject_items", { threadId: this.#id, items });
	}

	/**
	 * Sends what is new: as the next turn, or into the turn whose tool calls Pi has now run.
	 * Returns the effort in use, which cannot change inside a turn.
	 */
	async send(settings: ThreadSettings, input: TurnInput[], results: readonly ToolResultMessage[]): Promise<string | undefined> {
		if (this.#turn && this.openCalls.size > 0) {
			// The prompt goes first, so that Codex reads it together with the tool results.
			if (input.length > 0) await this.#server.request("turn/steer", { threadId: this.#id, expectedTurnId: this.#turn.id, input });
			this.#answerTools(results);
			return this.#turn?.effort;
		}
		const turn = { id: undefined as string | undefined, model: settings.model, effort: settings.effort };
		this.#turn = turn;
		const answer = await this.#server.request<{ turn: { id: string } }>("turn/start", {
			threadId: this.#id,
			input,
			model: settings.model,
			...(settings.effort ? { effort: settings.effort } : {}),
			summary: "auto",
		});
		turn.id = answer.turn.id;
		return turn.effort;
	}

	/** Answers open tool calls. A call Pi gave no result for is answered with an error. */
	#answerTools(messages: readonly ToolResultMessage[]): void {
		const answers = new Map(messages.map((message) => [message.toolCallId, message]));
		for (const id of this.openCalls) {
			const answer = toToolAnswer(answers.get(id));
			const deliver = this.#waiting.get(id);
			this.#waiting.delete(id);
			if (deliver) deliver(answer);
			else this.#results.set(id, answer);
		}
		this.openCalls.clear();
	}

	#callTool(callId: string): Promise<unknown> {
		const ready = this.#results.get(callId);
		if (ready) {
			this.#results.delete(callId);
			return Promise.resolve(ready);
		}
		return new Promise((resolve) => this.#waiting.set(callId, resolve));
	}

	#onEvent(method: string, params: Record<string, any>): void {
		// Sent before anything else of the turn, and handled before the answer to `turn/start` is.
		if (method === "turn/started" && this.#turn) this.#turn.id ??= params.turn.id;
		if (method === "turn/completed") {
			this.#turn = undefined;
			this.#waiting.clear();
			this.#results.clear();
			if (this.#interrupted) {
				this.#interrupted.finish();
				this.#interrupted = undefined;
				return;
			}
			// A turn that failed while Pi ran the tools: their results are told in the next turn.
			if (!this.#listener) this.openCalls.clear();
		}
		if (!this.#interrupted) this.#listener?.(method, params);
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
		if (this.closed || this.#interrupted || !this.#turn) return;
		const { id: turnId } = this.#turn;
		// Codex has not said yet which turn it started.
		if (turnId === undefined) return this.close();
		let finish = () => {};
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});
		this.#interrupted = { finished, finish };
		this.#listener = undefined;
		this.openCalls.clear();
		try {
			await this.#server.request("turn/interrupt", { threadId: this.#id, turnId });
		} catch (error) {
			log.warn("codex could not be interrupted", { error: String(error) });
			this.close();
		}
	}

	/** Waits until an interrupted turn is over. False means the thread is no longer usable. */
	async ready(): Promise<boolean> {
		if (this.#interrupted && !(await settlesWithin(this.#interrupted.finished, INTERRUPT_WAIT_MS))) {
			log.warn("codex did not stop after an interrupt");
			this.close();
		}
		return !this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.watchAbort(undefined);
		this.#listener = undefined;
		this.#interrupted?.finish();
		this.#server.listen(this.#id, undefined);
		if (this.#server.closed) return;
		const stop = async () => {
			if (this.#turn?.id) await this.#server.request("turn/interrupt", { threadId: this.#id, turnId: this.#turn.id });
			await this.#server.request("thread/unsubscribe", { threadId: this.#id });
		};
		stop().catch((error) => log.debug("closing the thread failed", { error: String(error) }));
	}
}
