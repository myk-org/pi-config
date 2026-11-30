/**
 * Discord message formatting helpers — pure, no discord.js.
 *
 * Lives next to the bot rather than inside it so the behaviour that used to be
 * untestable (chunking, mention suppression) can be covered by node:test.
 */

import { createLogger } from "../logger.ts";

const log = createLogger("chat-format");

/** Default single-message limit when an adapter does not pass its own. */
export const DEFAULT_TEXT_LIMIT = 2000;

const FENCE = "```";

interface OpenFence {
  marker: string;
  lang: string;
}

/** Next fence state after one line (supports 3+ backtick fences per CommonMark §4.5). */
function stepFence(open: OpenFence | null, line: string): OpenFence | null {
  const match = line.match(/^\s{0,3}(`{3,})(.*)$/);
  if (!match) return open;
  const ticks = match[1];
  const rest = match[2];
  if (open === null) {
    return rest.includes("`") ? null : { marker: ticks, lang: rest.trim() };
  }
  return ticks.length >= open.marker.length && rest.trim() === "" ? null : open;
}

/**
 * Split text into Discord-sized chunks without leaving a code fence open.
 *
 * The previous implementation cut at the last newline before 2000 chars and
 * dropped the remainder's leading newlines, which broke any code block that
 * straddled the cut: the first chunk ended mid-fence and Discord rendered the
 * rest as plain text. Here a chunk that ends inside a fence closes it with the
 * matching backtick width, and the next chunk reopens it with the same width
 * and language tag.
 */
export function chunkText(text: string, limit = DEFAULT_TEXT_LIMIT): string[] {
  if (!text) return [];
  if (limit < 32) throw new Error("limit too small to chunk safely");
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let open: OpenFence | null = null;
  let onlyReopenHeader = false;

  const reopenOf = (fence: OpenFence | null): string =>
    fence === null ? "" : `${fence.marker}${fence.lang}`;
  const closingCostOf = (fence: OpenFence | null): number =>
    fence === null ? 0 : fence.marker.length + 1;

  const flush = () => {
    if (!current.length || onlyReopenHeader) return;
    let body = current.join("\n");
    if (open !== null) body += "\n" + open.marker;
    chunks.push(body);
    const reopen = reopenOf(open);
    current = reopen ? [reopen] : [];
    currentLen = reopen.length;
    onlyReopenHeader = Boolean(reopen);
  };

  for (const line of text.split("\n")) {
    const nextOpen = stepFence(open, line);
    // Reserve exact room for the active fence's reopen header + newline + closing fence
    // so even a single giant command line stays balanced inside every chunk.
    const maxPiece = Math.max(
      1,
      open === null
        ? limit - closingCostOf(nextOpen)
        : limit - reopenOf(open).length - 1 - closingCostOf(open),
    );
    let pieces = [line];
    if (line.length > maxPiece) {
      pieces = [];
      for (let i = 0; i < line.length; i += maxPiece) {
        pieces.push(line.slice(i, i + maxPiece));
      }
    }
    for (const piece of pieces) {
      const pieceNextOpen: OpenFence | null = pieces.length === 1 ? nextOpen : open;
      const sep = current.length > 0 ? 1 : 0;
      const projected = currentLen + sep + piece.length + closingCostOf(pieceNextOpen);
      if (current.length > 0 && !onlyReopenHeader && projected > limit) flush();
      const nextSep = current.length > 0 ? 1 : 0;
      current.push(piece);
      currentLen += nextSep + piece.length;
      open = pieceNextOpen;
      onlyReopenHeader = false;
    }
  }
  flush();

  const out = enforceLimit(chunks.filter((chunk) => chunk.trim().length > 0), limit);
  log.debug("chunked discord text", { chunks: out.length, length: text.length, limit });
  return out;
}

/**
 * Guarantee the size invariant.
 *
 * The line-based pass reserves room for a closing/reopening fence, but a single
 * source line longer than the limit can still produce a chunk over it (a fenced
 * block holding one giant line did: 402 chars at a 400 limit). Discord rejects
 * such a message outright, so the limit wins here even though a split inside a
 * pathological single-line fence cannot be repaired.
 */
function enforceLimit(chunks: string[], limit: number): string[] {
  const out: string[] = [];
  for (const chunk of chunks) {
    if (chunk.length <= limit) {
      out.push(chunk);
      continue;
    }
    let rest = chunk;
    const room = Math.max(1, limit - (FENCE.length + 1));
    while (rest.length > limit) {
      let cut = rest.lastIndexOf("\n", room);
      if (cut < Math.floor(room / 3)) cut = room;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\n+/, "");
    }
    if (rest.trim()) out.push(rest);
    log.debug("hard-split an oversized chunk", { from: chunk.length, limit });
  }
  return out;
}

/** Truncate for one-line summaries (status lines, button labels). */
export function truncateLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

/** Escape Discord markdown so user/tool output cannot re-style the message. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>])/g, "\\$1");
}

/* Aliases kept so the Discord-facing modules and their tests read unchanged. */
export const chunkDiscordText = chunkText;
export const escapeDiscordMarkdown = escapeMarkdown;
export const DISCORD_TEXT_LIMIT = DEFAULT_TEXT_LIMIT;
