/**
 * Pure TypeScript turn-time contextual recall for project AGENTS.md / CLAUDE.md
 * rule bullets (#1975).
 *
 * Design guarantees:
 * - Zero LLM calls, zero writes to `.pi/memory/` (`AGENTS.md`/`CLAUDE.md` remains
 *   the sole source of truth).
 * - In-memory cache keyed by file path + mtimeNs + ctimeNs + size for instant
 *   invalidation on edit and zero repeated file reads per turn.
 * - Strict anti-bloat output cap: <= 2 bullets and <= 300 chars total, with a
 *   strict relevance threshold returning empty (`0` tokens) on unrelated prompts.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "../shared/logger.js";

const log = createLogger("agents-md-recall");

/** Activate turn-time AGENTS.md recall only after this many turns (or after compaction). */
export const AGENTS_MD_RECALL_ACTIVATE_AFTER_TURNS = 10;
/** Hard cap on recalled bullets per turn. */
export const AGENTS_MD_RECALL_MAX_BULLETS = 2;
/** Hard cap on rendered recall block characters (~75 tokens max). */
export const AGENTS_MD_RECALL_MAX_CHARS = 300;
/** Maximum length of a single parsed bullet. */
export const AGENTS_MD_BULLET_MAX_CHARS = 160;
/** Strict normalized IDF-weighted relevance threshold. */
export const AGENTS_MD_RECALL_MIN_SCORE = 0.25;
/** Maximum byte size for a project instruction file before skipping. */
export const AGENTS_MD_MAX_FILE_BYTES = 512 * 1024;

const AGENTS_MD_CACHE_MAX_ENTRIES = 64;
const MAX_ANCESTOR_WALK_DEPTH = 16;
const MIN_BULLET_CHARS = 10;
const MIN_RENDER_BULLET_CHARS = 24;
const MAX_SECTION_PREFIX_CHARS = 24;
const INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;

const STOP_WORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "done", "each", "for", "from",
  "get", "got", "had", "has", "have", "having", "he", "her", "here", "hers",
  "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just",
  "like", "make", "may", "me", "might", "more", "most", "must", "my", "need",
  "new", "no", "nor", "not", "now", "of", "off", "on", "once", "one", "only",
  "or", "other", "our", "out", "over", "own", "please", "same", "see", "she",
  "should", "so", "some", "such", "than", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "two", "under", "up", "us", "use", "used", "using", "very", "want", "was",
  "we", "were", "what", "when", "where", "which", "while", "who", "why", "will",
  "with", "would", "you", "your", "also", "about", "after", "all", "before",
  "between", "both", "during", "every", "first", "help", "let", "look", "much",
  "next", "still", "take", "tell", "well", "without", "work", "file", "files",
  "code", "change", "changes", "check", "update", "add", "set", "via",
]);

export interface AgentsMdBullet {
  /** Crisp normalized bullet text (<= 160 chars). */
  text: string;
  /** Concise section heading under which the bullet appeared (empty if top-level). */
  section: string;
  /** Source filename (`AGENTS.md` or `CLAUDE.md`). */
  source: string;
  /** Canonical dedup key (normalized lowercase bullet text). */
  key: string;
  /** Unique meaningful normalized tokens from `text`. */
  tokens: ReadonlySet<string>;
  /** Unique meaningful normalized tokens from `section` not already in `tokens`. */
  sectionTokens: ReadonlySet<string>;
}

export interface AgentsMdRecallMatch {
  bullet: AgentsMdBullet;
  score: number;
}

export interface AgentsMdRecallResult {
  /** Rendered markdown block (`<= 300` chars), or `""` when nothing matched. */
  block: string;
  /** Matched bullets included in `block` (`<= 2`). */
  matched: AgentsMdRecallMatch[];
  /** Number of relevant bullets skipped by the dedup predicate. */
  dedupSkipped: number;
}

export interface RecallAgentsMdOptions {
  cwd: string;
  prompt: string;
  isDeduped?: (key: string) => boolean;
  maxBullets?: number;
  maxChars?: number;
  minScore?: number;
}

interface CachedInstructionFile {
  stamp: string;
  bullets: AgentsMdBullet[];
}

const parsedFileCache = new Map<string, CachedInstructionFile>();

/** Clear the in-memory AGENTS.md/CLAUDE.md parse cache (tests). */
export function clearAgentsMdRecallCache(): void {
  parsedFileCache.clear();
}

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Normalize a single alphanumeric token (lowercase + conservative plural trim). */
function normalizeToken(raw: string): string {
  let tok = raw.toLowerCase();
  if (tok.length > 4 && tok.endsWith("ies")) {
    tok = tok.slice(0, -3) + "y";
  } else if (tok.length > 4 && /(?:ch|sh|x|z)es$/.test(tok)) {
    tok = tok.slice(0, -2);
  } else if (
    tok.length > 3 &&
    tok.endsWith("s") &&
    !tok.endsWith("ss") &&
    !tok.endsWith("us") &&
    !tok.endsWith("is")
  ) {
    tok = tok.slice(0, -1);
  }
  return tok;
}

/** Extract meaningful deduplicated keywords from text, stripping stop-words. */
export function extractMeaningfulTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const parts = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const part of parts) {
    if (part.length < 2) continue;
    if (/^\d+$/.test(part)) continue;
    if (STOP_WORDS.has(part)) continue;
    const norm = normalizeToken(part);
    if (norm.length < 2 || STOP_WORDS.has(norm)) continue;
    tokens.add(norm);
  }
  return tokens;
}

function clipAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  const slice = text.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[\s,;:-]+$/, "") + "…";
}

function cleanInlineMarkdown(text: string): string {
  return text
    // Replace markdown links `[label](url)` with `label`
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Strip bold/underline wrappers while preserving inline code and globs
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse bullet (`- `, `* `, `+ `) and numbered (`1. `, `1) `) rule lines from
 * an `AGENTS.md` / `CLAUDE.md` markdown string.
 *
 * Strips fenced code blocks, HTML comments, markdown tables, headings, and
 * non-bullet prose paragraphs; preserves concise section heading context and
 * keeps each bullet crisp (`<= 160` chars).
 */
export function parseAgentsMdBullets(raw: string, source = "AGENTS.md"): AgentsMdBullet[] {
  const lines = raw.split(/\r?\n/);
  const bullets: AgentsMdBullet[] = [];
  const seenKeys = new Set<string>();

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;
  let currentHeading = "";
  let activeBullet: { text: string; section: string } | null = null;

  const flushBullet = (): void => {
    if (!activeBullet) return;
    const { text: rawBullet, section } = activeBullet;
    activeBullet = null;

    const cleaned = cleanInlineMarkdown(rawBullet);
    if (cleaned.length < MIN_BULLET_CHARS) return;

    // Derive dedup identity and searchable tokens from the full normalized
    // bullet so long rules retain late-step keywords and never collide on a
    // shared 160-char prefix; apply display length cap separately.
    const key = cleaned.toLowerCase();
    if (seenKeys.has(key)) return;

    const tokens = extractMeaningfulTokens(cleaned);
    if (tokens.size < 2) return;

    const crisp = clipAtWordBoundary(cleaned, AGENTS_MD_BULLET_MAX_CHARS);

    const sectionTokens = new Set<string>();
    if (section) {
      for (const tok of extractMeaningfulTokens(section)) {
        if (!tokens.has(tok)) sectionTokens.add(tok);
      }
    }

    seenKeys.add(key);
    bullets.push({
      text: crisp,
      section,
      source,
      key,
      tokens,
      sectionTokens,
    });
  };

  for (const originalLine of lines) {
    // 1. Inside an open fenced code block (``` or ~~~) — ignore until matching closer.
    if (fenceChar !== null) {
      const closeMatch = originalLine.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // 2. HTML comments (single-line or multi-line) BEFORE checking for fence openers,
    // so an unmatched ``` inside a comment never swallows rules after `-->`.
    let line = originalLine;
    if (inHtmlComment) {
      const endIdx = line.indexOf("-->");
      if (endIdx === -1) continue;
      line = line.slice(endIdx + 3);
      inHtmlComment = false;
    }
    while (line.includes("<!--")) {
      const startIdx = line.indexOf("<!--");
      const endIdx = line.indexOf("-->", startIdx + 4);
      if (endIdx === -1) {
        line = line.slice(0, startIdx);
        inHtmlComment = true;
        break;
      }
      line = line.slice(0, startIdx) + line.slice(endIdx + 3);
    }

    // 3. Fenced code block opener outside HTML comments.
    const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (openMatch) {
      flushBullet();
      fenceChar = openMatch[1]![0] as "`" | "~";
      fenceLen = openMatch[1]!.length;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushBullet();
      continue;
    }

    // 3. Markdown tables — skip header/separator/data rows.
    if (trimmed.startsWith("|") || /^:?-{3,}:?\s*\|/.test(trimmed)) {
      flushBullet();
      continue;
    }

    // 4. Headings — update concise section context, do not emit as bullet.
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      flushBullet();
      currentHeading = clipAtWordBoundary(cleanInlineMarkdown(headingMatch[1]!), 60);
      continue;
    }

    // 5. Blockquotes / horizontal rules — flush and ignore.
    if (trimmed.startsWith(">") || /^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      flushBullet();
      continue;
    }

    // 6. Bullet (`- `, `* `, `+ `) or numbered (`1. `, `1) `) list item.
    const bulletMatch = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (bulletMatch) {
      flushBullet();
      const body = bulletMatch[1]!.replace(/^\[[ xX]\]\s+/, "").trim();
      if (body) {
        activeBullet = { text: body, section: currentHeading };
      }
      continue;
    }

    // 7. Wrapped continuation line of an active bullet (bounded to avoid prose blowup).
    if (activeBullet) {
      if (activeBullet.text.length < 400) {
        activeBullet.text += " " + trimmed;
      }
    }
    // Non-bullet prose paragraphs are intentionally ignored.
  }

  flushBullet();
  return bullets;
}

/**
 * Locate the nearest directory (walking upward from `cwd`) containing
 * `AGENTS.md` and/or `CLAUDE.md`, deduplicating symlinks to the same file.
 * Stops at `.git` root, `os.homedir()`, `os.tmpdir()`, or filesystem root.
 * Never throws.
 */
export function findProjectInstructionFiles(cwd: string): string[] {
  const startDir = path.resolve(cwd);
  const homeDir = path.resolve(os.homedir());
  const tmpDir = path.resolve(os.tmpdir());

  let dir = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth++) {
    const found: string[] = [];
    const seenReal = new Set<string>();

    for (const name of INSTRUCTION_FILENAMES) {
      const candidate = path.join(dir, name);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        let real = candidate;
        try {
          real = fs.realpathSync(candidate);
        } catch {
          // Keep candidate path if realpath fails
        }
        if (seenReal.has(real)) continue;
        seenReal.add(real);
        found.push(candidate);
      } catch {
        // Missing or unreadable — skip cleanly
      }
    }

    if (found.length > 0) {
      return found;
    }

    // Stop after checking a git repo root so we don't bleed into parent workspaces.
    try {
      if (fs.existsSync(path.join(dir, ".git"))) break;
    } catch {
      // Ignore stat error on .git check
    }

    const parent = path.dirname(dir);
    if (parent === dir || parent === homeDir || parent === tmpDir) break;
    dir = parent;
  }

  return [];
}

function readInstructionFileCached(filePath: string): AgentsMdBullet[] {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile()) return [];
    const size = Number(st.size);
    if (size > AGENTS_MD_MAX_FILE_BYTES) {
      log.debug("agents_md_read_skipped", { filePath, reason: "oversized", bytes: size });
      return [];
    }
    const stamp = `${st.mtimeMs}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
    const cached = parsedFileCache.get(filePath);
    if (cached && cached.stamp === stamp) {
      // Touch LRU position
      parsedFileCache.delete(filePath);
      parsedFileCache.set(filePath, cached);
      log.debug("agents_md_cache_hit", { filePath, bullets: cached.bullets.length });
      return cached.bullets;
    }

    const raw = fs.readFileSync(filePath, "utf-8");
    const bullets = parseAgentsMdBullets(raw, path.basename(filePath));
    setBoundedCache(parsedFileCache, filePath, { stamp, bullets }, AGENTS_MD_CACHE_MAX_ENTRIES);
    log.debug("agents_md_parsed", { filePath, bullets: bullets.length, bytes: size });
    return bullets;
  } catch (e: any) {
    parsedFileCache.delete(filePath);
    log.error("agents_md_read_skipped", {
      filePath,
      reason: e?.code || "read_error",
      error: e instanceof Error ? e.stack || e.message : String(e),
    });
    return [];
  }
}

/**
 * Load deduplicated rule bullets from the nearest project `AGENTS.md` / `CLAUDE.md`
 * using the in-memory mtime+size cache. Never throws.
 */
export function loadProjectInstructionBullets(cwd: string): AgentsMdBullet[] {
  const files = findProjectInstructionFiles(cwd);
  if (files.length === 0) return [];
  if (files.length === 1) return readInstructionFileCached(files[0]!);

  const merged: AgentsMdBullet[] = [];
  const seenKeys = new Set<string>();
  for (const filePath of files) {
    for (const bullet of readInstructionFileCached(filePath)) {
      if (seenKeys.has(bullet.key)) continue;
      seenKeys.add(bullet.key);
      merged.push(bullet);
    }
  }
  return merged;
}

function formatBulletLine(bullet: AgentsMdBullet): string {
  const sec = bullet.section;
  if (
    sec &&
    sec.length <= MAX_SECTION_PREFIX_CHARS &&
    !bullet.text.toLowerCase().includes(sec.toLowerCase())
  ) {
    return `[${sec}] ${bullet.text}`;
  }
  return bullet.text;
}

/**
 * Score project `AGENTS.md` / `CLAUDE.md` bullets against `prompt`, apply optional
 * dedup filtering, and render a hard-capped (`<= 2` bullets, `<= 300` chars)
 * markdown reminder block. Returns `block: ""` (`0` tokens) on unrelated prompts.
 */
export function recallAgentsMdBullets(options: RecallAgentsMdOptions): AgentsMdRecallResult {
  const maxBullets = options.maxBullets ?? AGENTS_MD_RECALL_MAX_BULLETS;
  const maxChars = options.maxChars ?? AGENTS_MD_RECALL_MAX_CHARS;
  const minScore = options.minScore ?? AGENTS_MD_RECALL_MIN_SCORE;

  const queryTokens = extractMeaningfulTokens(options.prompt);
  if (queryTokens.size < 2 || maxBullets <= 0 || maxChars <= 0) {
    return { block: "", matched: [], dedupSkipped: 0 };
  }

  const bullets = loadProjectInstructionBullets(options.cwd);
  if (bullets.length === 0) {
    return { block: "", matched: [], dedupSkipped: 0 };
  }

  // Document frequency across bullets for lightweight IDF weighting
  const df = new Map<string, number>();
  for (const b of bullets) {
    for (const tok of b.tokens) df.set(tok, (df.get(tok) ?? 0) + 1);
    for (const tok of b.sectionTokens) df.set(tok, (df.get(tok) ?? 0) + 1);
  }
  const n = bullets.length;
  const idf = (tok: string): number => Math.log((n + 1) / ((df.get(tok) ?? 0) + 1)) + 1;

  let queryWeight = 0;
  for (const tok of queryTokens) queryWeight += idf(tok);
  if (queryWeight <= 0) {
    return { block: "", matched: [], dedupSkipped: 0 };
  }

  const scored: Array<{ bullet: AgentsMdBullet; score: number; overlap: number }> = [];
  for (const bullet of bullets) {
    let bulletOverlap = 0;
    let matchedWeight = 0;
    for (const tok of bullet.tokens) {
      if (queryTokens.has(tok)) {
        bulletOverlap += 1;
        matchedWeight += idf(tok);
      }
    }
    if (bulletOverlap === 0) continue;

    let sectionOverlap = 0;
    for (const tok of bullet.sectionTokens) {
      if (queryTokens.has(tok)) {
        sectionOverlap += 1;
        matchedWeight += 0.4 * idf(tok);
      }
    }

    // Strict overlap gate: require >= 2 overlapping meaningful terms
    // (or >= 1 in bullet + >= 1 in its section heading).
    if (bulletOverlap < 2 && sectionOverlap < 1) continue;

    let bulletWeight = 0;
    for (const tok of bullet.tokens) bulletWeight += idf(tok);
    if (bulletWeight <= 0) continue;

    const denom = Math.sqrt(bulletWeight * Math.min(queryWeight, bulletWeight * 2));
    const score = denom > 0 ? matchedWeight / denom : 0;
    if (score < minScore) continue;

    scored.push({ bullet, score, overlap: bulletOverlap + sectionOverlap });
  }

  if (scored.length === 0) {
    log.debug("agents_md_recall_no_match", { candidates: bullets.length });
    return { block: "", matched: [], dedupSkipped: 0 };
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.overlap - a.overlap ||
      a.bullet.text.length - b.bullet.text.length,
  );

  let dedupSkipped = 0;
  const selected: AgentsMdRecallMatch[] = [];
  for (const item of scored) {
    if (options.isDeduped?.(item.bullet.key)) {
      dedupSkipped += 1;
      continue;
    }
    selected.push({ bullet: item.bullet, score: item.score });
    if (selected.length >= maxBullets) break;
  }

  if (selected.length === 0) {
    log.debug("agents_md_recall_all_deduped", {
      candidates: bullets.length,
      dedupSkipped,
    });
    return { block: "", matched: [], dedupSkipped };
  }

  const allClaude = selected.every((m) => m.bullet.source === "CLAUDE.md");
  const header = `## Project Rules Reminder (${allClaude ? "CLAUDE.md" : "AGENTS.md"})`;
  if (header.length + 3 + MIN_RENDER_BULLET_CHARS > maxChars) {
    return { block: "", matched: [], dedupSkipped };
  }

  let block = header;
  const included: AgentsMdRecallMatch[] = [];
  for (const item of selected) {
    const linePrefix = "\n- ";
    const remaining = maxChars - block.length - linePrefix.length;
    if (remaining < MIN_RENDER_BULLET_CHARS) break;
    const rawLine = formatBulletLine(item.bullet);
    const fitted = clipAtWordBoundary(rawLine, Math.min(AGENTS_MD_BULLET_MAX_CHARS, remaining));
    block += linePrefix + fitted;
    included.push(item);
  }

  if (included.length === 0) {
    return { block: "", matched: [], dedupSkipped };
  }

  if (block.length > maxChars) {
    block = clipAtWordBoundary(block, maxChars);
  }

  log.debug("agents_md_recall_matched", {
    candidates: bullets.length,
    matched: scored.length,
    returned: included.length,
    dedupSkipped,
    chars: block.length,
  });

  return {
    block,
    matched: included,
    dedupSkipped,
  };
}
