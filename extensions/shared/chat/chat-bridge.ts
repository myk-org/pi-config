/**
 * The chat bridge engine — platform-neutral.
 *
 * Everything a client has to get right and nothing about the platform itself:
 * turn streaming (one edited message, then the remainder in chunks), typing,
 * echo suppression, tool lines, and prompt forwarding. A Discord, Telegram or
 * Signal bot is then "implement `ChatAdapter` and call this".
 *
 * The engine is deliberately synchronous-callback shaped: the host calls
 * `onPiEvent` from its event hook and the engine drives the adapter.
 */

import { createLogger } from "../logger.ts";
import type { ChatAdapter, ChatCapabilities, ChatTarget } from "./chat-types.ts";
import { chunkText } from "./chat-format.ts";
import { initialRenderState, renderEvents, shouldSuppressEcho, streamingView, type RenderState } from "./chat-events.ts";
import { isAnswerLike, isPromptExpired, literalAnswer, mapAnswer, renderPrompt, toBridgeResponse, type PendingPrompt, type PromptMethod } from "./chat-prompts.ts";

const log = createLogger("chat-bridge");

/** Per-user, per-session runtime the host owns and passes in. */
export interface ChatSessionStream {
  render: RenderState;
  /** Recent forwarded prompts awaiting their echo, oldest first. */
  pendingEchoes?: string[];
  /** True while the final publication is still running. */
  publishing?: boolean;
  lastStreamEdit: number;
  streamSend: Promise<string | null> | null;
  generation: number;
  /** Monotonic per-session turn id so queued tool/end callbacks stay bound to their own turn. */
  turnId?: number;
  /** True between the first turn event (`agent_start`/`user`/`tool`) and `agent_end`. */
  inTurn?: boolean;
  /** True once `agent_end` already closed the current turn (prevents trailing `agent_settled` from closing the next turn). */
  turnEnded?: boolean;
}

function newStream(): ChatSessionStream {
  return {
    render: initialRenderState(),
    pendingEchoes: [],
    lastStreamEdit: 0,
    streamSend: null,
    generation: 0,
    turnId: 0,
    inTurn: false,
    turnEnded: false,
  };
}

/** How many forwarded prompts can await their echo at once. */
const MAX_PENDING_ECHOES = 8;

export interface ChatRuntimeState {
  /** Default session for messages that arrive outside any thread. */
  watchedSessionId: string | null;
  /**
   * sessionId -> where that session's output goes. A user may hold a thread per
   * session, so output must follow the thread, not the "current" watch — the old
   * single-target model sent prompts from an old thread but posted its replies
   * nowhere (Qodo 721fc807).
   */
  targets?: Record<string, ChatTarget>;
  /** Sessions whose target exists only to deliver a question — NOT sessions to stream output for.
   *  Without this, a question answered outside the chat left its target behind and the session's
   *  whole output streamed into Discord. */
  promptOnlyTargets?: Record<string, true>;
  /** `/disconnect`: stream no output for this user. Questions are still delivered — a user with no
   *  session is exactly who needs to know something is asking. */
  deliveryMuted?: boolean;
  /** Pending prompts per session: two sessions can each be waiting on an answer. */
  pendingPrompts?: Record<string, PendingPrompt>;
  /**
   * Per-session streaming state. One shared buffer meant two live sessions
   * interleaved their deltas into a single message and one could finalise the
   * other's text (Qodo be90d322).
   */
  streams?: Record<string, ChatSessionStream>;
  /**
   * Bumped whenever a turn's final text is published; an edit queued before that
   * point is discarded, so streaming cannot replace a finished reply (Qodo
   * 172504b4).
   */
  renderGeneration?: number;
  target: ChatTarget | null;
  pendingPrompt: PendingPrompt | null;
  render: RenderState;
  lastStreamEdit: number;
  streamSend: Promise<string | null> | null;
}

export function initialChatRuntime(watchedSessionId: string | null = null, target: ChatTarget | null = null): ChatRuntimeState {
  return {
    watchedSessionId,
    targets: watchedSessionId && target ? { [watchedSessionId]: target } : {},
    pendingPrompts: {},
    streams: {},
    target,
    pendingPrompt: null,
    render: initialRenderState(),
    lastStreamEdit: 0,
    streamSend: null,
    renderGeneration: 0,
  };
}

export interface ChatLabels {
  /** Prefix for a message the human sent (e.g. "You"). */
  user: string;
  /** Prefix for agent output (e.g. "PI"). */
  assistant: string;
}

/** Default speaker labels: a plain word beats a ▸ glyph and marks both sides. */
export const DEFAULT_CHAT_LABELS: ChatLabels = { user: "You", assistant: "PI" };

export interface ChatBridgeHost {
  adapter: ChatAdapter;
  labels?: ChatLabels;
  /** Send a prompt (or an answer payload) to the pi session. */
  sendToSession(sessionId: string, payload: Record<string, unknown>): boolean;
  /** All users currently tracked; the bridge only touches their state. */
  users(): Iterable<[string, ChatRuntimeState]>;
  /**
   * Render an agent question. When provided, the host owns delivery so it can
   * attach native controls (Discord buttons/selects/modals) to the SAME message.
   * Without it the engine falls back to plain text.
   */
  renderPrompt?: (target: ChatTarget, prompt: PendingPrompt, body: string) => Promise<void> | void;
  /** Throttle for streaming edits; adapters with strict edit budgets lower it. */
  streamEditIntervalMs?: number;
  /** Pending-prompt TTL. */
  promptTtlMs?: number;
}

export interface ChatBridge {
  /** pi event → adapter output for every user watching that session. */
  onPiEvent(sessionId: string, event: unknown): void;
  /** `extension_ui_request` / `ui-dismiss` → pending prompt bookkeeping + output. */
  onUiEvent(sessionId: string, event: any): void;
  /** Inbound text from a platform: answer a pending prompt or report it is a prompt. */
  handleInbound(
    state: ChatRuntimeState,
    text: string,
    reply: (text: string) => void,
    sessionId?: string,
  ): "answered" | "cancelled" | "not-an-answer" | "expired" | "no-prompt";
  /** Remember that we forwarded this text, so its echo is suppressed; returns the bound turn id. */
  expectEcho(state: ChatRuntimeState, sessionId: string, text: string): number;
  /** Remove one pending echo expectation when a forwarded command or prompt fails to deliver. */
  clearExpectedEcho(state: ChatRuntimeState, sessionId: string, text: string): boolean;
  /** Answer a pending prompt from a native control (button/menu). */
  answer(state: ChatRuntimeState, raw: string, reply: (text: string) => void, sessionId?: string): boolean;
  /** Answer with raw text the user typed as the answer itself (a modal submission) — no parsing. */
  answerLiteral(state: ChatRuntimeState, text: string, reply: (text: string) => void, sessionId?: string): boolean;
  /** Send the agent's question to a user and remember it as pending. */
  askUser(sessionId: string, event: any, state: ChatRuntimeState): PendingPrompt | null;
}

export function createChatBridge(host: ChatBridgeHost): ChatBridge {
  const { adapter } = host;
  const caps: ChatCapabilities = adapter.capabilities;
  const interval = host.streamEditIntervalMs ?? 1500;
  const labels: ChatLabels = host.labels ?? DEFAULT_CHAT_LABELS;
  const withLabel = (label: string, text: string) => `**${label}:** ${text}`;
  /**
   * One in-flight operation per channel. Streaming edits and the final publish
   * used to fire without ordering, so a fast turn overlapped several sends and
   * edits and could trip the platform's rate limit (Qodo e8b2817c).
   */
  const channelQueues = new Map<string, Promise<unknown>>();
  function queued<T>(channelId: string, task: () => Promise<T>): Promise<T> {
    const previous = channelQueues.get(channelId) ?? Promise.resolve();
    const next = previous.then(task, task);
    channelQueues.set(channelId, next.catch(() => undefined));
    return next;
  }
  const ttlMs = host.promptTtlMs ?? 10 * 60 * 1000;

  function targetOf(state: ChatRuntimeState, sessionId: string): ChatTarget | null {
    return state.targets?.[sessionId] ?? (state.watchedSessionId === sessionId ? state.target : null);
  }

  function streamFor(state: ChatRuntimeState, sessionId: string): ChatSessionStream {
    state.streams = state.streams ?? {};
    if (!state.streams[sessionId]) state.streams[sessionId] = newStream();
    return state.streams[sessionId];
  }

  function sessionsFor(state: ChatRuntimeState): string[] {
    // `/disconnect` silences OUTPUT only. Questions still arrive — a user with no session is
    // exactly who must be told that something is asking.
    if (state.deliveryMuted) return [];
    // A prompt-only target is an ADDRESS for a question, not a subscription: streaming its session
    // into the chat showed output the user never asked to follow (and never stopped, when the
    // question was answered outside the chat). Only output for sessions the user actually watches
    // (or has a real target for) is streamed.
    const promptOnly = state.promptOnlyTargets ?? {};
    const streamed = Object.keys(state.targets ?? {}).filter((sessionId) => !promptOnly[sessionId]);
    const suppressed = Object.keys(state.targets ?? {}).filter((sessionId) => promptOnly[sessionId]);
    if (suppressed.length) {
      // This filter decides what reaches the chat: a silent skip made a leaked stream impossible to
      // trace back to the target that caused it.
      log.debug("prompt-only sessions excluded from streaming", { suppressed });
    }
    const ids = new Set(streamed);
    if (state.watchedSessionId) ids.add(state.watchedSessionId);
    return [...ids];
  }

  function pendingFor(state: ChatRuntimeState, sessionId?: string): PendingPrompt | null {
    const prompts = state.pendingPrompts ?? {};
    // With a known session there is NO fallback: answering in thread A must never
    // satisfy session B's question (Qodo bb922cda). The fallback exists only for a
    // message that arrived outside any thread.
    if (sessionId) return prompts[sessionId] ?? null;
    // No session (a DM): answer the MOST RECENT question — the one the user is
    // looking at — instead of "whichever session happened to be first", which
    // could answer a different agent than the one that just asked (Qodo 4e656bb3).
    const waiting = Object.values(prompts).sort((a, b) => b.createdAt - a.createdAt);
    return waiting[0] ?? null;
  }

  /** Sessions with a question waiting, newest first — used to disambiguate a DM. */
  function waitingSessions(state: ChatRuntimeState): string[] {
    const prompts = state.pendingPrompts ?? {};
    return Object.values(prompts).sort((a, b) => b.createdAt - a.createdAt).map((prompt) => prompt.sessionId);
  }

  function setPending(state: ChatRuntimeState, sessionId: string, prompt: PendingPrompt | null): void {
    state.pendingPrompts = state.pendingPrompts ?? {};
    if (prompt) state.pendingPrompts[sessionId] = prompt;
    else delete state.pendingPrompts[sessionId];
    state.pendingPrompt = prompt ?? Object.values(state.pendingPrompts)[0] ?? null;
  }

  /** Deliver one mapped answer, clear the prompt, and tell the user what happened. */
  function sendAnswer(
    state: ChatRuntimeState,
    prompt: PendingPrompt,
    answer: ReturnType<typeof mapAnswer>,
    reply: (text: string) => void,
  ): boolean {
    if (answer.kind === "reject") {
      reply(`Didn't understand that: ${answer.reason}.`);
      return false;
    }
    const payload = toBridgeResponse(prompt, answer);
    if (!payload || !host.sendToSession(prompt.sessionId, payload)) {
      reply("The session is not connected.");
      return false;
    }
    setPending(state, prompt.sessionId, null);
    reply(answer.kind === "cancel" ? "Dismissed." : "Answer sent.");
    return true;
  }

  async function publishFinal(text: string, stream: ChatSessionStream, target: ChatTarget): Promise<void> {
    const liveMessageId = stream.render.streamMessageId;
    stream.render.streamMessageId = null;
    stream.render.streamedText = "";
    if (!text) return;
    if (adapter.publishFinalText) {
      try {
        const handled = await queued(target.channelId, () =>
          adapter.publishFinalText!(target, text, { label: labels.assistant, liveMessageId }),
        );
        if (handled) return;
      } catch (error) {
        log.warn("adapter publishFinalText failed, falling back to chunked text", {
          channelId: target.channelId,
          error: String(error),
        });
      }
    }
    const chunks = chunkText(withLabel(labels.assistant, text), caps.maxMessageLength);
    if (!chunks.length) return;
    if (liveMessageId && caps.supportsEdit && (await adapter.editText(target, liveMessageId, chunks[0]))) {
      for (const chunk of chunks.slice(1)) await queued(target.channelId, () => adapter.sendText(target, chunk));
      return;
    }
    for (const chunk of chunks) await queued(target.channelId, () => adapter.sendText(target, chunk));
  }

  return {
    onPiEvent(sessionId: string, rawEvent: unknown): void {
      const event = rawEvent as any;
      if (event?.type === "extension_ui_request") {
        this.onUiEvent(sessionId, event);
        return;
      }
      if (event?.type === "ui-dismiss" || event?.type === "ui_prompt_end") {
        this.onUiEvent(sessionId, event);
        return;
      }

      const isUserEvent = event?.type === "message_start" && event?.message?.role === "user";
      const userText = isUserEvent
        ? (Array.isArray(event.message.content)
          ? event.message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
          : typeof event.message.content === "string" ? event.message.content : "")
        : "";

      for (const [, state] of host.users()) {
        if (!sessionsFor(state).includes(sessionId)) continue;
        const target = targetOf(state, sessionId);
        if (!target) continue;
        const stream = streamFor(state, sessionId);

        // Echo suppression is decided per session and per user, so two watchers
        // of one session both suppress (the old code consumed a shared marker).
        // Compare against EVERY prompt still awaiting its echo: storing a single
        // marker per session lost the earlier one when prompts came in fast
        // (Qodo 6f6c01b5).
        const pendingEchoes = stream.pendingEchoes ?? [];
        const matchedIndex = isUserEvent
          ? pendingEchoes.findIndex((candidate) => shouldSuppressEcho(candidate, userText))
          : -1;
        const suppressEcho = matchedIndex >= 0;
        if (suppressEcho) pendingEchoes.splice(matchedIndex, 1);

        const actions = renderEvents(event, stream.render);
        for (const action of actions) {
          const activeTurnId = stream.turnId ?? 0;

          if (action.kind === "agent-start") {
            stream.inTurn = true;
            stream.turnEnded = false;
            if (caps.supportsTyping) void adapter.setTyping?.(target, true);
            continue;
          }

          if (action.kind === "append-text") {
            stream.inTurn = true;
            stream.turnEnded = false;
            if (!caps.supportsEdit) continue; // no edit budget: the flush publishes once
            const now = Date.now();
            if (now - stream.lastStreamEdit < interval) continue;
            stream.lastStreamEdit = now;
            const text = stream.render.pendingText;
            if (!stream.render.streamMessageId && !stream.streamSend) {
              stream.streamSend = queued(target.channelId, () => adapter.sendText(target, streamingView(withLabel(labels.assistant, text), caps.maxMessageLength))).then((id) => {
                stream.render.streamMessageId = id;
                stream.render.streamedText = text;
                stream.streamSend = null;
                return id;
              });
            } else if (stream.render.streamMessageId && text !== stream.render.streamedText) {
              const generation = stream.generation;
              const messageId = stream.render.streamMessageId;
              void queued(target.channelId, () => adapter.editText(target, messageId, withLabel(labels.assistant, text))).then(() => {
                if (stream.generation !== generation) return; // reply already final
                stream.render.streamedText = text;
              });
            }
            continue;
          }

          if (action.kind === "flush-assistant") {
            const text = action.text;
            stream.generation += 1;
            stream.publishing = true;
            void (async () => {
              try {
                if (stream.streamSend) await stream.streamSend;
                await publishFinal(text, stream, target);
              } finally {
                stream.publishing = false;
              }
            })();
            continue;
          }

          if (action.kind === "tool") {
            stream.inTurn = true;
            stream.turnEnded = false;
            if (adapter.sendToolLine) {
              void queued(target.channelId, () => adapter.sendToolLine!(target, sessionId, action.text, activeTurnId));
            } else {
              void queued(target.channelId, () => adapter.sendText(target, action.text));
            }
            continue;
          }

          if (action.kind === "tool-result") {
            stream.inTurn = true;
            stream.turnEnded = false;
            // Strictly Work-Thread-only: never fall back to adapter.sendText (main channel).
            if (adapter.sendToolResult) {
              const toolResult = {
                toolCallId: action.toolCallId,
                toolName: action.toolName,
                output: action.output,
                isError: action.isError,
              };
              void queued(target.channelId, () => adapter.sendToolResult!(target, sessionId, toolResult, activeTurnId));
            }
            continue;
          }

          if (action.kind === "thinking") {
            stream.inTurn = true;
            stream.turnEnded = false;
            // Strictly Work-Thread-only: never fall back to adapter.sendText (main channel).
            if (adapter.sendThinking) {
              const thinkingText = action.text;
              void queued(target.channelId, () => adapter.sendThinking!(target, sessionId, thinkingText, activeTurnId));
            }
            continue;
          }

          if (action.kind === "user") {
            stream.inTurn = true;
            stream.turnEnded = false;
            if (suppressEcho) {
              continue;
            }
            void queued(target.channelId, async () => {
              const sentId = await adapter.sendText(target, withLabel(labels.user, userText));
              if (sentId) adapter.onUserMessageSent?.(target, sessionId, sentId, userText, activeTurnId);
            });
            continue;
          }

          if (action.kind === "agent-end") {
            if (caps.supportsTyping) void adapter.setTyping?.(target, false);
            if (!stream.turnEnded) {
              const endedTurnId = activeTurnId;
              stream.turnId = endedTurnId + 1;
              stream.inTurn = false;
              stream.turnEnded = true;
              if (adapter.onTurnEnd) {
                void queued(target.channelId, () => Promise.resolve(adapter.onTurnEnd!(target, sessionId, endedTurnId)));
              }
            }
            // Clearing the id here raced the unawaited final publication, which then
            // posted a duplicate message instead of editing the live one (Qodo
            // c13a78c0). publishFinal clears it itself once it is done.
            if (!stream.publishing) {
              stream.render.streamMessageId = null;
              stream.render.streamedText = "";
            }
          }
        }
      }
      log.debug("pi event handled", { sessionId, type: event?.type });
    },

    onUiEvent(sessionId: string, event: any): void {
      if (event?.type === "ui-dismiss" || event?.type === "ui_prompt_end") {
        for (const [, state] of host.users()) {
          const prompts = state.pendingPrompts ?? {};
          if (event.type === "ui_prompt_end") {
            if (prompts[sessionId]) {
              // A prompt-end belongs to ONE session; clearing everyone's was a bug.
              setPending(state, sessionId, null);
              log.debug("pending prompt cleared", { reason: "ui_prompt_end", sessionId });
            }
            continue;
          }
          for (const [pendingSessionId, prompt] of Object.entries(prompts)) {
            if (prompt.id !== event.id) continue;
            setPending(state, pendingSessionId, null);
            log.debug("pending prompt dismissed elsewhere", { sessionId: pendingSessionId, promptId: prompt.id });
          }
        }
        return;
      }
      for (const [, state] of host.users()) {
        if (state.watchedSessionId !== sessionId) continue;
        this.askUser(sessionId, event, state);
      }
    },

    expectEcho(state: ChatRuntimeState, sessionId: string, text: string): number {
      const stream = streamFor(state, sessionId);
      stream.pendingEchoes = [...(stream.pendingEchoes ?? []), text].slice(-MAX_PENDING_ECHOES);
      const baseTurn = stream.turnId ?? 0;
      return stream.inTurn ? baseTurn + 1 : baseTurn;
    },

    clearExpectedEcho(state: ChatRuntimeState, sessionId: string, text: string): boolean {
      const stream = state.streams?.[sessionId];
      const pending = stream?.pendingEchoes;
      if (!pending || pending.length === 0) return false;
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i] === text) {
          pending.splice(i, 1);
          return true;
        }
      }
      return false;
    },

    askUser(sessionId: string, event: any, state: ChatRuntimeState): PendingPrompt | null {
      const target = targetOf(state, sessionId);
      if (!target) return null;
      const method = (event?.method || "input") as PromptMethod;
      const prompt: PendingPrompt = {
        id: event.id,
        sessionId,
        method,
        options: method === "confirm" ? ["Yes", "No"] : Array.isArray(event.options) ? event.options : [],
        // Left UNSET unless the asking side said its prompt takes a free answer: a bridged
        // prompt validates against its options, so offering one there strands it.
        ...(event.freeText === true ? { freeText: true } : {}),
        createdAt: Date.now(),
      };
      setPending(state, sessionId, prompt);
      const rawTitle = String(event.title || "The agent is asking");
      const body = renderPrompt(prompt, rawTitle);
      // The host must own delivery: it attaches native controls (buttons, select
      // menus, modals) to the SAME message. Declaring the hook and then ignoring
      // it is how users ended up with "reply with a number" and nothing to tap.
      // A rejected render must never become an unhandled rejection, and the
      // prompt must not stay pending against a message the user never saw
      // (Qodo 8a1d4ad0).
      if (host.renderPrompt) {
        Promise.resolve()
          .then(() => host.renderPrompt!(target, prompt, body))
          .catch((error: unknown) => {
            log.error("question delivery failed", { sessionId, promptId: prompt.id, error: String(error) });
            // Only drop THIS prompt: a late failure must not erase a newer
            // question the session is already waiting on (Qodo 5c0bd935).
            if (pendingFor(state, sessionId)?.id === prompt.id) setPending(state, sessionId, null);
          });
      } else {
        const chunks = chunkText(body, caps.maxMessageLength);
        const dropPendingOnFailure = (reason: string) => {
          log.error("question delivery failed", { sessionId, promptId: prompt.id, error: reason });
          if (pendingFor(state, sessionId)?.id === prompt.id) setPending(state, sessionId, null);
        };
        if (chunks.length === 1) {
          Promise.resolve(adapter.sendText(target, chunks[0]))
            .then((sentId) => {
              if (sentId === null) dropPendingOnFailure("adapter returned null");
            })
            .catch((error: unknown) => dropPendingOnFailure(String(error)));
        } else if (chunks.length > 1) {
          void (async () => {
            for (const chunk of chunks) {
              const sentId = await queued(target.channelId, () => adapter.sendText(target, chunk));
              if (sentId === null) {
                dropPendingOnFailure("adapter returned null");
                return;
              }
            }
          })().catch((error: unknown) => dropPendingOnFailure(String(error)));
        }
      }
      log.info("prompt forwarded to chat", { platform: adapter.platform, sessionId, method });
      return prompt;
    },

    handleInbound(state, text, reply, sessionId) {
      const prompt = pendingFor(state, sessionId);
      if (!prompt) return "no-prompt";
      if (isPromptExpired(prompt, Date.now(), ttlMs)) {
        setPending(state, prompt.sessionId, null);
        return "expired";
      }
      if (!isAnswerLike(prompt, text)) return "not-an-answer";
      const waiting = waitingSessions(state);
      // Say WHICH session was answered when the user could not tell from context.
      const contextualReply = !sessionId && waiting.length > 1
        ? (content: string) => reply(`${content} (session: ${prompt.sessionId})`)
        : reply;
      const ok = this.answer(state, text, contextualReply, prompt.sessionId);
      if (!ok) return "not-an-answer";
      return mapAnswer(prompt, text).kind === "cancel" ? "cancelled" : "answered";
    },

    answer(state, raw, reply, sessionId) {
      const prompt = pendingFor(state, sessionId);
      if (!prompt) return false;
      return sendAnswer(state, prompt, mapAnswer(prompt, raw), reply);
    },

    answerLiteral(state, text, reply, sessionId) {
      const prompt = pendingFor(state, sessionId);
      if (!prompt) return false;
      return sendAnswer(state, prompt, literalAnswer(text), reply);
    },
  };
}
