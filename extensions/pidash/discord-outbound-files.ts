/**
 * Outbound Discord file attachments for long assistant responses and large diffs (#1829).
 *
 * Normal short replies (<= 3,600 chars without a large diff) remain inline as today.
 * Long replies or large unified diffs are uploaded as a single concise preview message
 * alongside a safely bounded `.diff`, `.md`, or `.txt` file attachment instead of
 * flooding mobile chat with 5+ split text chunks.
 */

import { createLogger } from "../shared/logger.ts";
import { formatKB, MAX_IMAGE_BYTES } from "../shared/chat/chat-attachments.ts";
import { DISCORD_TEXT_LIMIT, NO_MENTIONS } from "./discord-format.ts";

const log = createLogger("pidash-discord-outbound-files");

/** Assistant replies above this character count are uploaded as a file attachment. */
export const OUTBOUND_FILE_THRESHOLD_CHARS = 3600;
/** Large unified diffs above this character count are uploaded as `changes.diff` even under the general threshold. */
export const OUTBOUND_LARGE_DIFF_THRESHOLD_CHARS = 2000;
/** Hard byte cap for outbound Discord file attachments (matches Discord's 8MB default cap). */
export const MAX_OUTBOUND_ATTACHMENT_BYTES = MAX_IMAGE_BYTES;
/** Maximum characters for the preview excerpt included in the accompanying Discord message. */
export const OUTBOUND_PREVIEW_MAX_CHARS = 1200;

export type OutboundAttachmentFilename = "changes.diff" | "response.md" | "output.txt";

export type OutboundResponsePlan =
  | { kind: "inline" }
  | {
      kind: "attachment";
      filename: OutboundAttachmentFilename;
      preview: string;
      content: Buffer;
      bytes: number;
      lines: number;
      truncated: boolean;
    };

export interface PlanOutboundOptions {
  label?: string;
  thresholdChars?: number;
  largeDiffChars?: number;
  maxBytes?: number;
  previewMaxChars?: number;
}

export interface DiscordAttachmentChannel {
  send(payload: Record<string, unknown>): Promise<unknown>;
  messages?: {
    fetch(id: string): Promise<{
      edit(payload: Record<string, unknown>): Promise<unknown>;
      delete?: () => Promise<unknown>;
    }>;
  };
}

const RAW_UNIFIED_DIFF_GIT_RE = /^diff --git /m;
const RAW_UNIFIED_DIFF_OLD_RE = /^--- \S/m;
const RAW_UNIFIED_DIFF_NEW_RE = /^\+\+\+ \S/m;
const RAW_UNIFIED_DIFF_HUNK_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
const FENCED_DIFF_RE = /```(?:diff|patch)[ \t]*\r?\n([\s\S]*?)```/gi;

const MARKDOWN_HINT_PATTERNS = [
  /^#{1,6}\s+\S/m,
  /^```/m,
  /\*\*[^*\n]+\*\*/,
  /\[[^\]\n]+\]\([^)\n]+\)/,
  /^\s*(?:[-*+]|\d+\.)\s+\S/m,
  /^\|.+\|\s*$/m,
];

/** True when `text` looks like a raw unified diff (e.g. `git diff` or `diff -u` output). */
export function isRawUnifiedDiff(text: string): boolean {
  if (RAW_UNIFIED_DIFF_GIT_RE.test(text)) return true;
  return (
    RAW_UNIFIED_DIFF_OLD_RE.test(text) &&
    RAW_UNIFIED_DIFF_NEW_RE.test(text) &&
    RAW_UNIFIED_DIFF_HUNK_RE.test(text)
  );
}

function inspectDiffContent(text: string): {
  isRawDiff: boolean;
  diffChars: number;
  unwrappedBody: string | null;
} {
  let diffChars = 0;
  let blockCount = 0;
  let singleBody: string | null = null;
  let totalMatchChars = 0;

  for (const match of text.matchAll(FENCED_DIFF_RE)) {
    const body = match[1] ?? "";
    blockCount += 1;
    diffChars += body.length;
    totalMatchChars += match[0].length;
    singleBody = blockCount === 1 ? body : null;
  }

  if (blockCount > 0) {
    // Only unwrap a single fenced diff when there is NO surrounding prose/instructions
    // outside the fence; otherwise preserve the complete text so conclusions/warnings
    // are never omitted from the uploaded file.
    const outsideText = text.replace(FENCED_DIFF_RE, "").trim();
    const unwrappedBody = blockCount === 1 && outsideText.length === 0 && singleBody !== null
      ? singleBody
      : null;
    return { isRawDiff: false, diffChars, unwrappedBody };
  }

  if (isRawUnifiedDiff(text)) {
    return { isRawDiff: true, diffChars: text.length, unwrappedBody: null };
  }

  return { isRawDiff: false, diffChars: 0, unwrappedBody: null };
}

function hasMarkdownFormatting(text: string): boolean {
  return MARKDOWN_HINT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Choose the cleanest attachment filename (`changes.diff`, `response.md`, or `output.txt`)
 * and attachment body for an outbound response.
 */
export function detectOutboundAttachment(
  text: string,
  opts: { largeDiffChars?: number } = {},
): { filename: OutboundAttachmentFilename; body: string; isLargeDiff: boolean } {
  const largeDiffChars = opts.largeDiffChars ?? OUTBOUND_LARGE_DIFF_THRESHOLD_CHARS;
  const diffInfo = inspectDiffContent(text);
  const isLargeDiff = diffInfo.diffChars > largeDiffChars;

  if (diffInfo.isRawDiff) {
    return { filename: "changes.diff", body: text, isLargeDiff };
  }
  if (diffInfo.unwrappedBody !== null) {
    return { filename: "changes.diff", body: diffInfo.unwrappedBody, isLargeDiff };
  }
  if (hasMarkdownFormatting(text)) {
    return { filename: "response.md", body: text, isLargeDiff };
  }
  return { filename: "output.txt", body: text, isLargeDiff };
}

/**
 * Truncate UTF-8 text to at most `maxBytes` without splitting a multi-byte character.
 */
export function truncateUtf8ToByteLimit(
  text: string,
  maxBytes: number,
): { buffer: Buffer; truncated: boolean } {
  const full = Buffer.from(text, "utf-8");
  if (full.length <= maxBytes) {
    return { buffer: full, truncated: false };
  }

  const notice = Buffer.from(`\n... [truncated to ${formatKB(maxBytes)}]\n`, "utf-8");
  if (maxBytes <= notice.length) {
    return { buffer: full.subarray(0, Math.max(0, maxBytes)), truncated: true };
  }

  let cut = maxBytes - notice.length;
  // Walk back past any UTF-8 continuation bytes (0b10xxxxxx) so we never split a code point.
  while (cut > 0 && (full[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  const buffer = Buffer.concat([full.subarray(0, cut), notice]);
  return { buffer, truncated: true };
}

/**
 * Build a concise, fence-balanced single-message preview guaranteed to stay within
 * Discord's 2,000-character message limit.
 */
export function buildOutboundPreview(
  text: string,
  meta: {
    label: string;
    filename: OutboundAttachmentFilename;
    bytes: number;
    lines: number;
    truncated: boolean;
    maxBytes: number;
    previewMaxChars?: number;
  },
): string {
  const prefix = `**${meta.label}:** `;
  const truncSuffix = meta.truncated ? `, truncated to ${formatKB(meta.maxBytes)}` : "";
  const footer = `📎 Full output attached as \`${meta.filename}\` (${formatKB(meta.bytes)}, ${meta.lines} lines${truncSuffix}).`;
  const separator = "\n\n";
  // Reserve 5 chars for "…" plus optional "\n```" fence closing.
  const hardBudget = Math.max(0, DISCORD_TEXT_LIMIT - prefix.length - separator.length - footer.length - 5);
  const previewBudget = Math.min(meta.previewMaxChars ?? OUTBOUND_PREVIEW_MAX_CHARS, hardBudget);

  if (previewBudget <= 0) {
    return `${prefix}${footer}`.slice(0, DISCORD_TEXT_LIMIT);
  }

  const normalized = text.trim();
  let excerpt: string;
  if (normalized.length <= previewBudget) {
    excerpt = normalized;
  } else {
    let cut = previewBudget;
    const lastNewline = normalized.lastIndexOf("\n", previewBudget);
    if (lastNewline >= Math.floor(previewBudget * 0.6)) {
      cut = lastNewline;
    }
    excerpt = normalized.slice(0, cut).trimEnd();
    const fenceCount = (excerpt.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      excerpt = `${excerpt}\n\`\`\``;
    }
    excerpt = `${excerpt}…`;
  }

  return `${prefix}${excerpt}${separator}${footer}`.slice(0, DISCORD_TEXT_LIMIT);
}

/**
 * Decide whether an outbound assistant reply should stay inline or be uploaded as a
 * file attachment alongside a concise preview.
 */
export function planOutboundResponse(
  text: string,
  opts: PlanOutboundOptions = {},
): OutboundResponsePlan {
  const thresholdChars = opts.thresholdChars ?? OUTBOUND_FILE_THRESHOLD_CHARS;
  const largeDiffChars = opts.largeDiffChars ?? OUTBOUND_LARGE_DIFF_THRESHOLD_CHARS;
  const maxBytes = opts.maxBytes ?? MAX_OUTBOUND_ATTACHMENT_BYTES;
  const label = opts.label ?? "PI";

  const detected = detectOutboundAttachment(text, { largeDiffChars });
  if (text.length <= thresholdChars && !detected.isLargeDiff) {
    return { kind: "inline" };
  }

  const { buffer, truncated } = truncateUtf8ToByteLimit(detected.body, maxBytes);
  const lines = detected.body.split("\n").length;
  const preview = buildOutboundPreview(text, {
    label,
    filename: detected.filename,
    bytes: buffer.length,
    lines,
    truncated,
    maxBytes,
    previewMaxChars: opts.previewMaxChars,
  });

  log.debug("planned outbound file attachment", {
    filename: detected.filename,
    chars: text.length,
    bytes: buffer.length,
    lines,
    truncated,
    isLargeDiff: detected.isLargeDiff,
  });

  return {
    kind: "attachment",
    filename: detected.filename,
    preview,
    content: buffer,
    bytes: buffer.length,
    lines,
    truncated,
  };
}

/**
 * Upload a planned outbound attachment to a Discord channel, editing the live streaming
 * message in place when possible and falling back to a new channel message.
 *
 * Returns `true` when delivered, or `false` if Discord rejected the upload (so the
 * caller can gracefully fall back to inline chunked text).
 */
export async function deliverOutboundAttachment(
  channel: DiscordAttachmentChannel,
  plan: Extract<OutboundResponsePlan, { kind: "attachment" }>,
  liveMessageId: string | null = null,
  opts?: { flags?: number },
): Promise<boolean> {
  const payload: Record<string, unknown> = {
    content: plan.preview,
    files: [{ attachment: plan.content, name: plan.filename }],
    ...NO_MENTIONS,
    ...(opts?.flags ? { flags: opts.flags } : {}),
  };

  let fetchedLiveMessage: {
    edit(payload: Record<string, unknown>): Promise<unknown>;
    delete?: () => Promise<unknown>;
  } | null = null;

  if (liveMessageId && channel.messages?.fetch) {
    try {
      fetchedLiveMessage = await channel.messages.fetch(liveMessageId);
      await fetchedLiveMessage.edit(payload);
      log.info("outbound response edited with file attachment", {
        filename: plan.filename,
        bytes: plan.bytes,
        lines: plan.lines,
        truncated: plan.truncated,
      });
      return true;
    } catch (error) {
      log.debug("editing live stream message with attachment failed; falling back to channel.send", {
        liveMessageId,
        filename: plan.filename,
        error: String(error),
      });
    }
  }

  try {
    await channel.send(payload);
    log.info("outbound response sent as file attachment", {
      filename: plan.filename,
      bytes: plan.bytes,
      lines: plan.lines,
      truncated: plan.truncated,
    });
    // Reconcile any partial live streaming message so it is not left behind beside the attachment.
    if (liveMessageId && channel.messages?.fetch) {
      try {
        const stale = fetchedLiveMessage ?? await channel.messages.fetch(liveMessageId);
        if (typeof stale.delete === "function") {
          await stale.delete();
        } else {
          await stale.edit({ content: "📎 *(full response posted below)*", ...NO_MENTIONS });
        }
      } catch (cleanupError) {
        log.debug("could not clean up stale live stream message after attachment send", {
          liveMessageId,
          error: String(cleanupError),
        });
      }
    }
    return true;
  } catch (error) {
    log.warn("outbound file attachment upload failed; falling back to inline chunks", {
      filename: plan.filename,
      bytes: plan.bytes,
      error: String(error),
    });
    return false;
  }
}
