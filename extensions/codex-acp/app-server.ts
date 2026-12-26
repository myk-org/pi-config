/**
 * The connection to one `codex app-server`: requests, answers and events as lines of JSON.
 * https://developers.openai.com/codex/app-server describes the protocol.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createLogger } from "../shared/logger.js";
import type { Env } from "../shared/plan-provider.js";
import { SERVER_ARGS } from "./environment.js";

const log = createLogger("codex-acp");

const ANSWER_TIMEOUT_MS = 30_000;

type Id = number | string;
type Params = Record<string, unknown>;
export interface RpcMessage {
	id?: Id;
	method?: string;
	params?: Params;
	result?: unknown;
	error?: { message?: string };
}

export interface Transport {
	send(message: RpcMessage): void;
	close(): void;
}
/** Starts Codex. `onEnd` comes once, when the process is gone. */
export type Connect = (onMessage: (message: RpcMessage) => void, onEnd: (error: Error) => void) => Transport;

export function connectProcess(binary: string, env: Env): Connect {
	return (onMessage, onEnd) => {
		// A neutral folder: Codex must not read the project's settings.
		const child = spawn(binary, SERVER_ARGS, { cwd: tmpdir(), env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
		let ended = false;
		const end = (error: Error) => {
			if (ended) return;
			ended = true;
			onEnd(error);
		};
		let rest = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = (rest + chunk).split("\n");
			rest = lines.pop()!;
			for (const line of lines) {
				if (!line.trim()) continue;
				let message: RpcMessage;
				try {
					message = JSON.parse(line);
				} catch {
					log.warn("codex wrote a line that is not JSON");
					continue;
				}
				onMessage(message);
			}
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => log.debug("codex stderr", { text }));
		child.stdin.on("error", (error) => log.debug("codex stdin closed", { error: error.message }));
		child.on("error", end);
		child.on("close", (code, signal) => end(new Error(`codex ended (${signal ?? `exit code ${code}`}).`)));
		return {
			send: (message) => void child.stdin.write(`${JSON.stringify(message)}\n`),
			close: () => {
				child.stdin.end();
				child.kill();
			},
		};
	};
}

/** What a thread hears from the server. */
export interface ThreadListener {
	event(method: string, params: Params): void;
	/** Codex wants Pi to run a tool. */
	callTool(callId: string): Promise<unknown>;
	end(error: Error): void;
}

export class AppServer {
	closed = false;
	/** Events that belong to no thread, such as new plan limits. */
	onAccountEvent: (method: string, params: Params) => void = () => {};

	readonly #transport: Transport;
	readonly #threads = new Map<string, ThreadListener>();
	readonly #waiting = new Map<Id, { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	#nextId = 0;
	#onEnd: () => void = () => {};

	private constructor(connect: Connect) {
		this.#transport = connect((message) => this.#receive(message), (error) => this.#end(error));
	}

	/** `signal` ends the process, also while it is still starting. */
	static async open(connect: Connect, signal?: AbortSignal): Promise<AppServer> {
		signal?.throwIfAborted();
		const server = new AppServer(connect);
		const stop = (): void => server.close();
		signal?.addEventListener("abort", stop, { once: true });
		server.#onEnd = () => signal?.removeEventListener("abort", stop);
		try {
			await server.request("initialize", {
				clientInfo: { name: "pi", title: "Pi", version: "1.0.0" },
				capabilities: { experimentalApi: true },
			});
			server.#transport.send({ method: "initialized" });
			return server;
		} catch (error) {
			server.close();
			throw error;
		}
	}

	request<T = unknown>(method: string, params: Params, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T> {
		if (this.closed) return Promise.reject(new Error("codex is not running."));
		const id = ++this.#nextId;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#waiting.delete(id);
				reject(new Error(`codex did not answer ${method} in time.`));
			}, timeoutMs);
			this.#waiting.set(id, { resolve, reject, timer });
			this.#transport.send({ id, method, params });
		});
	}

	listen(threadId: string, listener: ThreadListener | undefined): void {
		if (listener) this.#threads.set(threadId, listener);
		else this.#threads.delete(threadId);
	}

	close(): void {
		if (this.closed) return;
		this.#end(new Error("The codex session was closed."));
		this.#transport.close();
	}

	#receive(message: RpcMessage): void {
		const { id, method, params = {} } = message;
		if (method === undefined) {
			const waiting = id === undefined ? undefined : this.#waiting.get(id);
			if (!waiting) return;
			this.#waiting.delete(id!);
			clearTimeout(waiting.timer);
			if (message.error) waiting.reject(new Error(message.error.message ?? "codex refused the request."));
			else waiting.resolve(message.result);
			return;
		}
		const thread = typeof params.threadId === "string" ? this.#threads.get(params.threadId) : undefined;
		if (id === undefined) {
			if (thread) thread.event(method, params);
			else if (params.threadId === undefined) this.onAccountEvent(method, params);
			return;
		}
		if (method === "item/tool/call" && thread) {
			void thread.callTool(String(params.callId)).then((result) => {
				if (!this.closed) this.#transport.send({ id, result });
			});
			return;
		}
		// Approvals, questions, token requests: Codex has no tools of its own here, so none of these is expected.
		log.warn("refused a request of codex", { method });
		this.#transport.send({ id, error: { code: -32601, message: "Not supported by Pi." } as RpcMessage["error"] });
	}

	#end(error: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.#onEnd();
		for (const { reject, timer } of this.#waiting.values()) {
			clearTimeout(timer);
			reject(error);
		}
		this.#waiting.clear();
		const threads = [...this.#threads.values()];
		this.#threads.clear();
		for (const thread of threads) thread.end(error);
	}
}
