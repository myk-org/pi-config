/**
 * Shared model fallback chain for jobs that can have their own model (#2107):
 * agents, internal operations, the advisor and the decision model.
 *
 * Order: the job's own model -> the rest of its tier and the stronger tiers -> the main session
 * model -> `backup_models`.
 *
 * Subagent processes are supervised from the outside: the parent (or the async runner) reads
 * the child's JSON events and starts the job again on the next model. That covers what the
 * child cannot handle itself: Pi exits before a session starts when the provider, model or
 * login is missing, and a request that never answers cannot be cancelled without ending the run.
 *
 * Runtime imports stay limited to `shared/`, because the detached async runner loads this file.
 */

import { isDefinitelyNonOverflowError } from "./pi-upstream-workarounds.js";

/**
 * Set on a subagent child whose parent supervises model fallback, so the child's own
 * `backup_models` failover does not run a second chain.
 */
export const JOB_MODEL_FALLBACK_ENV = "PI_JOB_MODEL_FALLBACK";

export interface ModelRef {
  provider: string;
  model: string;
}

/** Next model for a subagent process, with the thinking level already fitted to it. */
export interface JobFallbackModel extends ModelRef {
  thinking?: string;
}

/** Recorded when a job ran on another model than the configured one. */
export interface ModelFallbackNote {
  from: string;
  to: string;
  reason: string;
}

const STREAMED_CONTENT_EVENT_TYPES = new Set([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

const GENUINE_CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt\s+is\s+too\s+long/i,
  /context[\s_-]*length[\s_-]*exceeded/i,
  /maximum\s+context\s+length/i,
  /exceeds?\s+the\s+context\s+window/i,
  /context\s+window.*exceeded/i,
  /input\s+is\s+too\s+long/i,
  /too\s+many\s+input\s+tokens/i,
  /input\s+token\s+count.*exceeds/i,
  /exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens/i,
  /request\s+too\s+large/i,
  /\b413\s+payload\s+too\s+large\b/i,
];

/** Messages Pi prints when it exits before the first request because of the model setup. */
const MODEL_SETUP_ERROR_PATTERNS: readonly RegExp[] = [
  /Unknown provider\b[^\n]*/i,
  /Model "[^"\n]*" not found[^\n]*/i,
  /No API key found for[^\n]*/i,
  /No models? (?:available|selected)\b[^\n]*/i,
];

/** Parse an explicit `provider/model-id` spec (no whitespace, non-empty parts). */
export function parseProviderModelSpec(raw: string): ModelRef | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIdx);
  const model = trimmed.slice(slashIdx + 1);
  if (!provider || !model || model.startsWith("/") || model.endsWith("/")) return null;
  return { provider, model };
}

/**
 * Return `true` when `errorMessage` represents a genuine context-window overflow
 * (guarded against upstream 429/5xx/quota/TPM/RPM false positives per #1578).
 */
export function isGenuineContextOverflowError(
  errorMessage: string,
  upstreamContextOverflow = false,
): boolean {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) {
    return upstreamContextOverflow === true;
  }
  if (isDefinitelyNonOverflowError(errorMessage)) return false;
  if (upstreamContextOverflow) return true;
  return GENUINE_CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

/** Return `true` if an assistant message already contains emitted output tokens or blocks. */
export function assistantMessageHasOutput(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const msg = message as Record<string, unknown>;
  const usage = msg.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.output === "number" && Number.isFinite(usage.output) && usage.output > 0) {
    return true;
  }
  const content = msg.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "toolCall" || b.type === "tool_use") return true;
    if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) return true;
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.length > 0) return true;
  }
  return false;
}

/** Return `true` for a `message_update` event that carries text, thinking or a tool call. */
export function isStreamedContentUpdate(event: unknown): boolean {
  const type = (event as { assistantMessageEvent?: { type?: unknown } } | null | undefined)?.assistantMessageEvent?.type;
  return typeof type === "string" && STREAMED_CONTENT_EVENT_TYPES.has(type);
}

export function formatModelRef(ref: { provider?: string; model?: string }): string {
  if (!ref.model) return ref.provider || "default model";
  return ref.provider ? `${ref.provider}/${ref.model}` : ref.model;
}

/** Models to try after `own`, in order: `first`, the main session model, then `backups`. No duplicates. */
export function buildFallbackModels(opts: {
  own?: { provider?: string; model?: string };
  first?: readonly ModelRef[];
  main?: { provider?: string; model?: string };
  backups?: readonly string[];
}): ModelRef[] {
  const { own, main, backups = [] } = opts;
  const candidates: ModelRef[] = [...(opts.first ?? [])];
  if (main?.provider && main.model) candidates.push({ provider: main.provider, model: main.model });
  for (const spec of backups) {
    const parsed = parseProviderModelSpec(spec);
    if (parsed) candidates.push(parsed);
  }
  const isOwn = (ref: ModelRef): boolean => {
    if (!own?.model) return false;
    if (own.provider) return own.provider === ref.provider && own.model === ref.model;
    return own.model === ref.model || own.model === formatModelRef(ref);
  };
  const seen = new Set<string>();
  return candidates.filter((ref) => {
    const spec = formatModelRef(ref);
    if (seen.has(spec) || isOwn(ref)) return false;
    seen.add(spec);
    return true;
  });
}

const MODEL_FLAGS = new Set(["--model", "--provider", "--thinking"]);

/** Copy Pi CLI args for another model. The last arg is the task prompt and stays last. */
export function withFallbackModelArgs(args: readonly string[], next: JobFallbackModel): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (i < args.length - 1 && MODEL_FLAGS.has(args[i])) {
      i++;
      continue;
    }
    out.push(args[i]);
  }
  const flags = ["--model", next.model, "--provider", next.provider];
  if (next.thinking) flags.push("--thinking", next.thinking);
  out.splice(Math.max(0, out.length - 1), 0, ...flags);
  return out;
}

export interface JobAttemptEnd {
  exitCode: number | null;
  stopReason?: string;
  errorMessage?: string;
  stderr?: string;
}

/**
 * Follows one subagent process through its JSON events and decides whether the job may start
 * again on another model. Create it right before the process starts. `onSilent` runs when the
 * agent does not start within `timeoutMs`, or when no output arrives within `timeoutMs` after it
 * started. Pi's own retries are not output.
 */
export class JobAttemptWatch {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private producedOutput = false;
  private silent = false;
  private started = false;
  private readonly timeoutMs: number;
  private readonly onSilent: () => void;

  constructor(opts: { timeoutMs: number; onSilent: () => void }) {
    this.timeoutMs = opts.timeoutMs;
    this.onSilent = opts.onSilent;
    this.arm();
  }

  observe(event: unknown): void {
    if (!event || typeof event !== "object" || this.producedOutput) return;
    const ev = event as { type?: unknown; message?: { role?: unknown } };
    if (ev.type === "agent_start") {
      if (!this.started) this.arm();
      this.started = true;
      return;
    }
    if (
      ev.type === "tool_execution_start" ||
      (ev.type === "message_update" && isStreamedContentUpdate(event)) ||
      (ev.type === "message_end" && ev.message?.role === "assistant" && assistantMessageHasOutput(ev.message))
    ) {
      this.producedOutput = true;
      this.dispose();
    }
  }

  private arm(): void {
    this.dispose();
    if (this.timeoutMs <= 0) return;
    this.timer = setTimeout(() => {
      this.silent = true;
      this.onSilent();
    }, this.timeoutMs);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Why the job may move to the next model, or `undefined` when its result must stand. */
  fallbackReason(end: JobAttemptEnd): string | undefined {
    if (this.producedOutput) return undefined;
    if (this.silent) return `no response within ${Math.round(this.timeoutMs / 1000)}s`;
    if (end.stopReason === "error") {
      return shortReason(end.errorMessage?.trim() || "provider error");
    }
    if (end.stopReason === "stop") return "empty response";
    if (end.exitCode !== 0 && !end.stopReason) {
      for (const pattern of MODEL_SETUP_ERROR_PATTERNS) {
        const match = pattern.exec(end.stderr ?? "");
        if (match) return shortReason(match[0]);
      }
    }
    return undefined;
  }
}

function shortReason(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function formatModelFallbackNote(note: ModelFallbackNote): string {
  return `⚠️ Ran on ${note.to} instead of ${note.from} (${note.reason})`;
}

/** Put the notes of agents that ran on another model above a tool result. */
export function withModelFallbackNotes(
  text: string,
  results: ReadonlyArray<{ agent: string; modelFallback?: ModelFallbackNote }>,
): string {
  const notes = results.flatMap((r) =>
    r.modelFallback ? [`${r.agent}: ${formatModelFallbackNote(r.modelFallback)}`] : [],
  );
  return notes.length > 0 ? `${notes.join("\n")}\n\n${text}` : text;
}
