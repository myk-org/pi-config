/**
 * review-learning.ts — recall addressed review findings at write time
 * (issue #918).
 *
 * The findings come straight from `.pi/data/reviews.db`, which
 * `myk-pi-tools reviews` fills. Only final `addressed` rows count: `skipped`
 * findings are acknowledgement noise or false positives.
 *
 * Three injection surfaces show past addressed findings for files the agent is
 * about to touch, ranked by per-issue recurrence (same path + title across
 * reviews; distinct issues on one file are counted and rendered separately):
 * 1. `before_agent_start` non-displayed turn message (`review-lessons-turn-context`,
 *    preserving prompt-cache prefix stability across turns; paths named in the
 *    prompt + the issue-branch diff, diff paths resolved against the worktree
 *    root so nested sessions match repo-relative DB paths),
 * 2. a first-write `tool_result` hint for paths discovered mid-run,
 * 3. a `tool_call` rewrite appending the block to subagent task text —
 *    single mode, `tasks[]` (parallel), and `chain[]` (sequential) alike.
 * All surfaces omit entirely when empty (zero added tokens), never make model
 * calls, and never throw. Recall is repo-isolated (owner/repo from the git
 * remote) and pushes path/repo filtering into SQL so hook latency does not
 * grow with the whole review history; paths checked once per session
 * (findings or not) are never re-queried on later writes.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { isReportOnlyRun } from "../shared/system-note.js";
import { deliveredKeys, deliveryKey, visibleMessages } from "../shared/visible-context.js";
import { getSetting } from "./project-settings.js";
import { type AgentScope, discoverAgentByName } from "./agents.js";
import { getOriginUrl, parseRemoteRepo, runGit } from "./git-helpers.js";
import { getProjectDataDir, getProjectMemoryDir, resolveWorktreeRoot } from "./utils.js";
import { entryHash, getScoresRevision, loadScores } from "./memory-scoring.js";
import { canonicalTopicLine, readAllTopicEntries } from "./memory-tree.js";

const log = createLogger("review-learning");

// ── Constants ──────────────────────────────────────────────────────────────

/** Prompt-side body truncation per finding. */
const MAX_FINDING_BODY_CHARS = 500;
/** Hard ceiling on the text shown for a finding without a title. */
const MAX_LESSON_CHARS = 100;

// ── Repo resolution ────────────────────────────────────────────────────────

export interface RepoInfo {
  owner: string;
  repo: string;
}

/** Parse `owner/repo` from a git remote URL (https, ssh://, and SCP-like forms). */
export function parseGitHubRepo(remoteUrl: string): { owner: string; repo: string } | null {
  return parseRemoteRepo(remoteUrl);
}

const REPO_INFO_CACHE_TTL_MS = 60_000;
const MAX_CACHED_DBS = 8;
const MAX_BRANCH_DIFF_CACHE = 32;
const MAX_LESSON_CACHE = 16;

interface CachedDbHandle {
  db: DatabaseSync;
  mtimeMs: number;
  size: number;
  walSig: string;
  hasTitleColumn: boolean;
}

const repoInfoCache = new Map<string, { value: RepoInfo | null; expiresAt: number }>();
const branchDiffCache = new Map<string, { headKey: string; paths: string[] }>();
const reviewsDbCache = new Map<string, CachedDbHandle>();
const lessonByCommentCache = new Map<
  string,
  { sig: string; byCommentId: Map<number, { text: string; order: number }> }
>();

/** Clear in-memory caches (for tests or explicit resets). */
export function clearReviewLearningCaches(): void {
  repoInfoCache.clear();
  branchDiffCache.clear();
  for (const handle of reviewsDbCache.values()) {
    try { handle.db.close(); } catch { /* best-effort */ }
  }
  reviewsDbCache.clear();
  lessonByCommentCache.clear();
}

/** Resolve owner/repo from the session cwd via `git remote get-url origin`. Fail-soft, cached 60s per worktree root. */
export function resolveRepoInfo(cwd: string): RepoInfo | null {
  const root = resolveWorktreeRoot(cwd);
  const now = Date.now();
  const cached = repoInfoCache.get(root);
  if (cached && now < cached.expiresAt) {
    return cached.value;
  }
  let repo: RepoInfo | null = null;
  const url = getOriginUrl(cwd);
  if (url) {
    repo = parseGitHubRepo(url);
    if (!repo) log.debug("repo_url_unparsable", { cwd, url: url.slice(0, 120) });
  } else {
    log.debug("repo_resolution_failed", { cwd });
  }
  if (repoInfoCache.size >= 64) {
    const oldest = repoInfoCache.keys().next().value;
    if (oldest !== undefined) repoInfoCache.delete(oldest);
  }
  repoInfoCache.set(root, { value: repo, expiresAt: now + REPO_INFO_CACHE_TTL_MS });
  return repo;
}

// ── Reviews DB access ──────────────────────────────────────────────────────

function statSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "0:0";
  }
}

function getCachedDbHandle(dbPath: string): CachedDbHandle | null {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(dbPath);
  } catch {
    const stale = reviewsDbCache.get(dbPath);
    if (stale) {
      reviewsDbCache.delete(dbPath);
      try { stale.db.close(); } catch { /* ignore */ }
    }
    return null;
  }
  const walSig = statSignature(`${dbPath}-wal`);
  const cached = reviewsDbCache.get(dbPath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.walSig === walSig
  ) {
    // Refresh LRU position
    reviewsDbCache.delete(dbPath);
    reviewsDbCache.set(dbPath, cached);
    return cached;
  }
  if (cached) {
    reviewsDbCache.delete(dbPath);
    try { cached.db.close(); } catch { /* ignore */ }
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let hasTitleColumn = false;
    try {
      const cols = db.prepare("PRAGMA table_info(comments)").all() as Array<{ name?: string }>;
      hasTitleColumn = cols.some((c) => c.name === "title");
    } catch {
      hasTitleColumn = false;
    }
    if (reviewsDbCache.size >= MAX_CACHED_DBS) {
      const oldestKey = reviewsDbCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = reviewsDbCache.get(oldestKey);
        reviewsDbCache.delete(oldestKey);
        if (oldest) {
          try { oldest.db.close(); } catch { /* ignore */ }
        }
      }
    }
    const handle: CachedDbHandle = {
      db,
      mtimeMs: st.mtimeMs,
      size: st.size,
      walSig,
      hasTitleColumn,
    };
    reviewsDbCache.set(dbPath, handle);
    log.debug("reviews_db_handle_opened", { dbPath, hasTitleColumn });
    return handle;
  } catch (error: any) {
    log.debug("reviews_db_open_failed", { dbPath, reason: String(error?.message ?? error).slice(0, 200) });
    return null;
  }
}

// ── Finding titles ─────────────────────────────────────────────────────────

/** Optional leading `<path>: ` prefix on stored lesson lines. */
const LEADING_PATH_PREFIX_RE = /^[\w./-]+\.[A-Za-z0-9]{1,8}:\s+/;

/**
 * Conversational ack/reply meta-chatter that must never be stored, queued, or
 * recalled as a technical review lesson (mirrors Python `_REVIEW_CHATTER_PATTERNS`
 * in `myk_pi_tools/reviews/title_extraction.py` — keep the two in sync).
 */
const REVIEW_CHATTER_PATTERNS: readonly RegExp[] = [
  // Conversational gratitude / LGTM openings
  /^(?:thanks|thank\s+you)(?:\s+(?:for|so\s+much|again))?\b/i,
  /^(?:lgtm|looks\s+good(?:\s+to\s+me)?|good\s+update|nice\s+work|great\s+work|appreciate\s+the\s+update)\b/i,
  // Meta-review status sentences referencing findings/changes being addressed
  /^(?:all\s+(?:active\s+|reported\s+|previous\s+)?findings?|findings?\s+#?\d[\d,\s&#and-]*)\s+(?:is|are|was|were|has\s+been|have\s+been)\s+(?:now\s+)?(?:fully\s+|partially\s+)?(?:addressed|resolved|fixed)\b/i,
  /^the\s+(?:reported\s+|recent\s+|latest\s+|updated\s+)?changes?\s+(?:fully\s+|partially\s+)?(?:address(?:es)?|resolv(?:e|es)|fix(?:es)?)\b/i,
  /^the\s+extraction\s+improves\b/i,
  /^(?:this\s+(?:update|change|pr|commit|revision|fix|refactor|extraction)|the\s+(?:update|change|changes|pr|commit|revision|fix|refactor|extraction)|it)\b.{0,80}\b(?:does\s+not|doesn't|did\s+not|didn't)\s+(?:fully\s+)?address\s+(?:either\s+|any\s+|all\s+|the\s+)?(?:active\s+|reported\s+|open\s+)?findings?\b/i,
  /^(?:findings?\s+#?\d[\d,\s&#and-]*|this\s+(?:finding|issue|comment|update|change|pr|commit|revision)|the\s+(?:finding|issue|update|change|pr|commit|revision)|it)\b.{0,40}\bpartially\s+addressed\b/i,
  /^partially\s+addressed(?:\s*[:—-]|(?:\s+(?:finding|in\s+commit|only)\b)|$)/i,
  /^(?:findings?\s+#?\d[\d,\s&#and-]*|this\s+(?:finding|issue|update|change|pr|commit|revision)|the\s+(?:finding|issue|update|change|pr|commit|revision)|it)\b.{0,40}\bstill\s+needs?\s+direct\s+tests\b/i,
  /^(?:no\s+(?:new|further|remaining|open)\s+(?:findings?|issues?)|no\s+issues?\s+found)\b/i,
];

/** True when `text` is conversational review ack/reply meta-chatter rather than a technical lesson. */
export function isReviewChatter(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  const candidates = [normalized];
  const stripped = normalized.replace(LEADING_PATH_PREFIX_RE, "").trim();
  if (stripped && stripped !== normalized) candidates.push(stripped);
  return candidates.some((candidate) => REVIEW_CHATTER_PATTERNS.some((re) => re.test(candidate)));
}

/** Extract the first meaningful raw title line before chatter filtering. */
function extractRawTitleLine(body: string): string | null {
  if (typeof body !== "string" || !body.trim()) return null;
  const scan = body.slice(0, MAX_FINDING_BODY_CHARS);
  for (let rawLine of scan.split("\n")) {
    let line = rawLine.trim();
    if (!line) continue;
    // Badge lines: shield <img>, markdown images, and bare URL lines.
    if (/^<img\b/i.test(line) || /^!\[[^\]]*\]\([^)]*\)/.test(line) || /^https?:\/\/\S+$/.test(line)) continue;
    // Drop inline label spans FIRST (Qodo type tags like <code>🐞 Bug</code>)
    // so their contents do not leak into the title.
    line = line.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, " ");
    line = line.replace(/<[^>]+>/g, " "); // remaining HTML tags
    line = line.replace(/^\d+\\?\.\s*/, ""); // leading list number ("1\. ")
    line = line.replace(/[*`#>|]/g, " "); // Markdown emphasis/fence chars (keep _ — identifiers use it)
    line = line.replace(/\s+/g, " ").trim();
    if (line.length < 15) continue; // fragments, separators, leftovers
    return line;
  }
  return null;
}

// ── Write-time recall ─────────────────────────────────────

/** Path-shaped tokens: `src/api/foo.py`, `docs/readme.md`, `.env.local`. */
const PATH_TOKEN_RE = /[\w./-]+\.[a-z]{1,4}/gi;

/** Bounded block caps: ~8 lines, ~600 chars — protects the prompt budget. */
const MAX_BLOCK_LINES = 8;
const MAX_BLOCK_CHARS = 600;
/** Per-line gist truncation. */
const MAX_GIST_CHARS = 120;

const BLOCK_HEADER =
  "<review-lessons>\nAddressed findings for target files (N× — avoid repeating):";
const BLOCK_TAIL = "</review-lessons>";

/** Strip a redundant leading `<path>: ` prefix from rendered finding text
 *  (stored lessons already carry `<path>: `, while rendering prefixes path again). */
function stripLeadingPathPrefix(path: string, text: string): string {
  const prefix = `${path}: `;
  if (text.startsWith(prefix) && text.length > prefix.length) {
    return text.slice(prefix.length);
  }
  return text;
}

/**
 * Normalize a cwd-relative or absolute path (tool paths) to repo-relative
 * ("/" separators), or null when it escapes the worktree root.
 */
export function normalizeRepoRelative(cwd: string, value: string): string | null {
  return normalizeAgainst(cwd, value, false);
}

/**
 * Normalize a repo-relative or absolute path that came from Git or the review
 * DB (branch diffs, comment paths) — resolved against the worktree ROOT, not
 * the session cwd, so a nested session does not rebase `src/api.ts` under its
 * subdirectory and lose the match against the DB's repo-relative paths.
 */
export function normalizeRepoRelativeFromRoot(cwd: string, value: string): string | null {
  return normalizeAgainst(cwd, value, true);
}

function normalizeAgainst(cwd: string, value: string, fromRoot: boolean): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  const root = resolveWorktreeRoot(cwd);
  const base = fromRoot ? root : cwd;
  const abs = isAbsolute(trimmed) ? trimmed : resolve(base, trimmed);
  const rel = relative(root, abs);
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/**
 * Mechanically extract file paths from free text, resolved against `cwd`.
 * A token survives only when the file exists, or the token names a directory
 * prefix that exists (e.g. `docs/new-file.md` in an existing `docs/`) — this
 * filters prose noise like "e.g." and version numbers. URL fragments contain
 * "//" and are rejected.
 */
export function extractPathsFromText(text: string, cwd: string): string[] {
  if (typeof text !== "string" || !text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(PATH_TOKEN_RE)) {
    const token = match[0]!;
    if (token.includes("//")) continue; // URL path fragments
    const abs = resolve(cwd, token);
    if (!existsSync(abs) && !(token.includes("/") && existsSync(dirname(abs)))) continue;
    const rel = normalizeRepoRelative(cwd, token);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function resolveGitHeadKey(worktreeRoot: string): string | null {
  try {
    const dotGit = join(worktreeRoot, ".git");
    if (!existsSync(dotGit)) return null;
    const st = statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const line = readFileSync(dotGit, "utf-8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(line);
      if (!match?.[1]) return null;
      gitDir = isAbsolute(match[1]) ? match[1] : resolve(worktreeRoot, match[1]);
    } else if (!st.isDirectory()) {
      return null;
    }

    const headRaw = readFileSync(join(gitDir, "HEAD"), "utf-8").trim();
    let commonDir = gitDir;
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const rel = readFileSync(commonDirFile, "utf-8").trim();
      if (rel) commonDir = isAbsolute(rel) ? rel : resolve(gitDir, rel);
    }

    let activeRef = "";
    if (headRaw.startsWith("ref: ")) {
      const refPath = headRaw.slice(5).trim();
      const localRef = join(gitDir, refPath);
      const sharedRef = join(commonDir, refPath);
      activeRef = existsSync(localRef)
        ? readFileSync(localRef, "utf-8").trim()
        : existsSync(sharedRef)
          ? readFileSync(sharedRef, "utf-8").trim()
          : statSignature(sharedRef);
    }
    const mainSig = statSignature(join(commonDir, "refs", "heads", "main"));
    const originMainSig = statSignature(join(commonDir, "refs", "remotes", "origin", "main"));
    const packedSig = statSignature(join(commonDir, "packed-refs"));
    return `${headRaw}|${activeRef}|${mainSig}|${originMainSig}|${packedSig}`;
  } catch {
    return null;
  }
}

/**
 * Paths changed on the current branch vs main: `git diff --name-only main...HEAD`,
 * falling back to `origin/main...HEAD`. Fresh branches / missing main / no git →
 * [] (fail-soft by design — the write-time hint covers what this misses).
 * Output is repo-relative — normalize with normalizeRepoRelativeFromRoot.
 */
export function branchDiffPaths(cwd: string): string[] {
  const root = resolveWorktreeRoot(cwd);
  const headKey = resolveGitHeadKey(root);
  if (headKey !== null) {
    const cached = branchDiffCache.get(root);
    if (cached && cached.headKey === headKey) {
      return cached.paths.slice();
    }
  }
  let result: string[] = [];
  for (const range of ["main...HEAD", "origin/main...HEAD"]) {
    const diff = runGit(["diff", "--name-only", range], cwd);
    if (diff.code === 0) {
      result = diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      break;
    }
  }
  if (headKey !== null) {
    if (branchDiffCache.size >= MAX_BRANCH_DIFF_CACHE) {
      const oldest = branchDiffCache.keys().next().value;
      if (oldest !== undefined) branchDiffCache.delete(oldest);
    }
    branchDiffCache.set(root, { headKey, paths: result });
  }
  return result.slice();
}

/** First non-empty trimmed line of a body (for short-comment chatter checks without scanning later paragraphs). */
function firstNonEmptyLine(body: string): string {
  for (const line of (body ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** First sentence of a comment body, whitespace-collapsed, ≤ `max` chars. */
export function firstSentence(body: string, max = MAX_GIST_CHARS): string {
  // Prefer the un-buried finding title (badges/HTML/Markdown stripped);
  // fall back to the raw collapsed body only when no title line can be extracted. Check only the candidate
  // title / first sentence for conversational chatter — never the whole body.
  const rawTitle = extractRawTitleLine(body);
  if (rawTitle && isReviewChatter(rawTitle)) return "";
  const text = rawTitle ?? (body ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const match = /^(.{2,}?[.!?])(?:\s|$)/.exec(text);
  const sentence = match?.[1] ?? text;
  if (isReviewChatter(sentence)) return "";
  return sentence.length > max ? `${sentence.slice(0, max - 3)}...` : sentence;
}

interface MatchedComment {
  id: number;
  path: string;
  body: string;
  title: string | null;
}

/**
 * Addressed comments for owner/repo matching any input path — path and repo
 * filtering pushed into SQL (hook latency must not grow with the entire
 * review history), with the `comments.title` column preferred and a
 * body-only fallback for legacy databases. LIKE patterns are re-verified in
 * memory (pathMatches) because `_` in paths is a LIKE wildcard.
 */
function matchedAddressedComments(dbPath: string, owner: string, repo: string, inputs: string[]): MatchedComment[] {
  if (inputs.length === 0) return [];
  const handle = getCachedDbHandle(dbPath);
  if (!handle) return [];
  try {
    const conds = inputs.map(() => "(c.path = ? OR c.path LIKE ? ESCAPE '\\' OR ? LIKE c.path || '/%' ESCAPE '\\')").join(" OR ");
    const params: string[] = [owner, repo];
    const like = (input: string) => input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    for (const input of inputs) params.push(input, `${like(input)}/%`, input);
    const titleCol = handle.hasTitleColumn ? ", c.title" : "";
    const rows = handle.db
      .prepare(
        `SELECT c.id, c.path, c.body${titleCol} FROM comments c ` +
          `JOIN reviews r ON c.review_id = r.id ` +
          `WHERE r.owner=? AND r.repo=? AND c.status='addressed' AND c.path IS NOT NULL AND (${conds})`,
      )
      .all(...params) as any[];
    return rows.map((row) => ({
      id: Number(row.id),
      path: String(row.path),
      body: String(row.body ?? ""),
      title: handle.hasTitleColumn && typeof row.title === "string" && row.title.trim() ? row.title : null,
    }));
  } catch (error: any) {
    log.debug("reviews_db_query_failed", { dbPath, reason: String(error?.message ?? error).slice(0, 200) });
    return [];
  }
}

/** True when a DB comment path matches an input path (exact, or either side is a dir prefix of the other). */
function pathMatches(commentPath: string, inputPath: string): boolean {
  return commentPath === inputPath || commentPath.startsWith(`${inputPath}/`) || inputPath.startsWith(`${commentPath}/`);
}

export interface PathFindings {
  /** Repo-relative path of the finding (issue location). */
  path: string;
  /** Recurrences of THIS issue (same path + title) across all reviews. */
  count: number;
  /** Lesson text when memory has one for this issue, else the finding title. */
  text: string;
}

interface IssueGroup {
  path: string;
  title: string | null;
  body: string;
  ids: number[];
}

function lessonLookupSignature(cwd: string): string {
  const memDir = getProjectMemoryDir(cwd);
  const scoresRev = getScoresRevision(cwd);
  const scoresJsonlSig = statSignature(join(memDir, "memory-scores.jsonl"));
  const scoresJsonSig = statSignature(join(memDir, "memory-scores.json"));
  const topicsDir = join(memDir, "topics");
  let topicsSig = "";
  if (existsSync(topicsDir)) {
    try {
      topicsSig = readdirSync(topicsDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => `${f}:${statSignature(join(topicsDir, f))}`)
        .join("|");
    } catch {
      topicsSig = "";
    }
  }
  return `rev:${scoresRev}|${scoresJsonlSig}|${scoresJsonSig}|${topicsSig}`;
}

function getLessonsByCommentId(
  cwd: string,
  repoSlug: string,
): Map<number, { text: string; order: number }> {
  const cacheKey = `${getProjectMemoryDir(cwd)}\0${repoSlug}`;
  const sig = lessonLookupSignature(cwd);
  const cached = lessonByCommentCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.byCommentId;
  }

  const byCommentId = new Map<number, { text: string; order: number }>();
  const scores = loadScores(cwd);
  const entries = readAllTopicEntries(cwd);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.category !== "lesson") continue;
    const hash = entryHash(canonicalTopicLine(entry));
    const derivedFrom = scores.entries[hash]?.derivedFrom;
    const provenance = derivedFrom ? /^reviews\.db:(\d+);([^/\s]+\/[^\s;]+)$/.exec(derivedFrom) : null;
    if (!provenance || provenance[2] !== repoSlug) continue;
    const commentId = Number(provenance[1]);
    if (!byCommentId.has(commentId)) {
      byCommentId.set(commentId, { text: entry.text, order: i });
    }
  }

  if (lessonByCommentCache.size >= MAX_LESSON_CACHE) {
    const oldest = lessonByCommentCache.keys().next().value;
    if (oldest !== undefined) lessonByCommentCache.delete(oldest);
  }
  lessonByCommentCache.set(cacheKey, { sig, byCommentId });
  return byCommentId;
}

/** Group matched comments by distinct issue, dropping conversational review replies. */
export function groupMatchedComments(
  rows: readonly MatchedComment[],
  inputs: readonly string[],
): { issues: Map<string, IssueGroup>; issueByCommentId: Map<number, string> } {
  const issues = new Map<string, IssueGroup>();
  const issueByCommentId = new Map<number, string>();
  for (const row of rows) {
    if (!inputs.some((input) => pathMatches(row.path, input))) continue; // LIKE-wildcard defense
    if (row.title && isReviewChatter(row.title)) continue;
    const rawLine = extractRawTitleLine(row.body);
    if (!row.title && rawLine && isReviewChatter(rawLine)) continue;
    // Identity: the UNTRUNCATED title recovered from the raw body (both
    // thread and sticky bodies carry the full title line) — never the
    // 100-char display title, which would collapse distinct findings.
    const full = (rawLine && !isReviewChatter(rawLine) ? rawLine : null) ?? row.title;
    if (!full && isReviewChatter(firstNonEmptyLine(row.body))) continue;
    const identity = full ?? `body:${row.body.slice(0, 120)}`;
    const key = `${row.path}\0${identity.toLowerCase()}`;
    const group = issues.get(key) ?? {
      path: row.path,
      title: row.title ?? (full ? full.slice(0, MAX_LESSON_CHARS) : null),
      body: row.body,
      ids: [],
    };
    group.ids.push(row.id);
    issues.set(key, group);
    issueByCommentId.set(row.id, key);
  }
  return { issues, issueByCommentId };
}

/**
 * Collect findings relevant to `paths` — repo-isolated (owner/repo resolved
 * from the git remote, so another repository's reviews in the shared DB never
 * leak into this task) and grouped by distinct issue identity (path +
 * UNTRUNCATED title): each issue is counted and rendered separately, so
 * unrelated findings on one file never masquerade as recurrences of the
 * displayed one, and findings whose titles first differ past the 100-char
 * display cap stay distinct.
 *
 * Inputs are repo-relative paths: they are normalized against the worktree
 * ROOT only (never reinterpreted cwd-relative — in a nested session a
 * repo-relative path must not be rebased onto a nested copy of the file).
 * Callers with cwd-relative TOOL paths (write/edit inputs) normalize them
 * cwd-side first. Memory lessons surface only via review provenance
 * (`derivedFrom` matching a matched comment of this repo) — never by bare
 * text mention. The topic scan runs only when the DB matched at least one
 * comment. Ranked by per-issue count desc, then path asc. Never throws.
 */
export function collectPathFindings(
  cwd: string,
  paths: string[],
  repoInfoFn: (cwd: string) => RepoInfo | null = resolveRepoInfo,
): PathFindings[] {
  const inputs = [
    ...new Set(
      paths.map((p) => normalizeRepoRelativeFromRoot(cwd, p)).filter((p): p is string => Boolean(p)),
    ),
  ];
  if (inputs.length === 0) return [];
  const repo = repoInfoFn(cwd);
  if (!repo) return [];

  const dbPath = join(getProjectDataDir(cwd), "reviews.db");
  const rows = matchedAddressedComments(dbPath, repo.owner, repo.repo, inputs);

  const { issues, issueByCommentId } = groupMatchedComments(rows, inputs);

  // Memory lessons: only lesson entries whose reviews.db provenance resolves
  // to a matched comment of THIS repo (category + provenance + repo suffix).
  // Memoized per (cwd, repo, scores mtime+size, topics mtime+size) to avoid
  // re-hashing every lesson on every turn.
  const lessonTextByIssue = new Map<string, string>();
  if (rows.length > 0) {
    try {
      const byCommentId = getLessonsByCommentId(cwd, `${repo.owner}/${repo.repo}`);
      const bestOrderByIssue = new Map<string, number>();
      for (const [commentId, issueKey] of issueByCommentId) {
        const hit = byCommentId.get(commentId);
        if (!hit) continue;
        const prevOrder = bestOrderByIssue.get(issueKey);
        if (prevOrder === undefined || hit.order < prevOrder) {
          bestOrderByIssue.set(issueKey, hit.order);
          lessonTextByIssue.set(issueKey, hit.text);
        }
      }
    } catch (error: any) {
      log.debug("lesson_scan_failed", { reason: String(error?.message ?? error).slice(0, 200) });
    }
  }

  const findings: PathFindings[] = [];
  for (const [key, group] of issues) {
    const lessonText = lessonTextByIssue.get(key);
    const usableLesson = lessonText && !isReviewChatter(lessonText) ? lessonText : undefined;
    const text = usableLesson ?? group.title ?? firstSentence(group.body);
    if (!text || isReviewChatter(text)) continue; // nothing displayable or conversational chatter
    findings.push({ path: group.path, count: group.ids.length, text });
  }
  findings.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  return findings;
}

const REVIEW_LESSONS_MESSAGE = "review-lessons-turn-context";

function findingDeliveryKey(finding: PathFindings): string {
  return deliveryKey(`${finding.path}\0${finding.text}`);
}

function formatFindingsBlockWithDelivered(
  findings: PathFindings[],
): { block: string; delivered: PathFindings[] } | null {
  if (findings.length === 0) return null;
  let budget = MAX_BLOCK_CHARS - BLOCK_HEADER.length - BLOCK_TAIL.length - 1;
  const lines: string[] = [];
  const delivered: PathFindings[] = [];
  for (const finding of findings) {
    if (lines.length >= MAX_BLOCK_LINES) break;
    const text = stripLeadingPathPrefix(finding.path, finding.text);
    const line = `- ${finding.path} (${finding.count}×): ${text}`;
    const cost = (lines.length > 0 ? 1 : 0) + line.length;
    if (cost > budget) {
      if (lines.length === 0 && budget > 4) {
        lines.push(line.slice(0, budget));
        delivered.push(finding);
        budget = 0;
      }
      break;
    }
    lines.push(line);
    delivered.push(finding);
    budget -= cost;
  }
  if (lines.length === 0) return null;
  return {
    block: `${BLOCK_HEADER}\n${lines.join("\n")}\n${BLOCK_TAIL}`,
    delivered,
  };
}

/** Render findings as the bounded `<review-lessons>` block, or null when empty / nothing fits. */
export function formatFindingsBlock(findings: PathFindings[]): string | null {
  return formatFindingsBlockWithDelivered(findings)?.block ?? null;
}

/**
 * Bounded markdown block of past findings for `paths`, or undefined when
 * empty — the shared query behind all three injection surfaces. `repoInfoFn`
 * is injectable for tests (default: git remote origin).
 */
export function relevantFindings(
  cwd: string,
  paths: string[],
  repoInfoFn: (cwd: string) => RepoInfo | null = resolveRepoInfo,
): string | undefined {
  return formatFindingsBlock(collectPathFindings(cwd, paths, repoInfoFn)) ?? undefined;
}

/** Extract plain text from a `before_agent_start` custom message (string or content parts). */
export function customMessageText(message: any): string {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return "";
}

/** Ops, read-only, planning, E2E, and meta-review agents that never author repo code/docs. */
const SKIP_REVIEW_LESSONS_AGENTS = new Set([
  "git-expert",
  "github-expert",
  "test-runner",
  "scout",
  "planner",
  "debugger",
  "docs-fetcher",
  "security-auditor",
  "e2e-test-planner",
  "e2e-test-executor",
]);
const SKIP_REVIEW_LESSONS_PREFIXES = ["issue-reviewer-"];

/** Code review agents receive lessons even though they only declare read/bash. */
const ALLOW_REVIEW_LESSONS_AGENTS = new Set(["reviewer"]);
const ALLOW_REVIEW_LESSONS_PREFIXES = ["code-reviewer-"];

/**
 * Decide whether Surface 3 should inject `<review-lessons>` into a subagent task.
 * Skips missing/blank names and explicit non-authoring agents/prefixes (even if
 * customized with `write`/`edit`), always allows code reviewers, and otherwise
 * allows resolved agents declaring `write` or `edit` via mtime-cached discovery.
 */
export function shouldInjectReviewLessonsForAgent(
  agentName: string | undefined,
  cwd: string,
  agentScope: AgentScope = "both",
): boolean {
  if (typeof agentName !== "string") return false;
  const name = agentName.trim();
  if (!name) return false;
  const normalized = name.toLowerCase();

  if (
    SKIP_REVIEW_LESSONS_AGENTS.has(normalized) ||
    SKIP_REVIEW_LESSONS_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return false;
  }

  if (
    ALLOW_REVIEW_LESSONS_AGENTS.has(normalized) ||
    ALLOW_REVIEW_LESSONS_PREFIXES.some((prefix) => normalized.startsWith(prefix) && normalized.length > prefix.length)
  ) {
    return true;
  }

  try {
    const { agent } = discoverAgentByName(cwd, agentScope, name);
    const tools = agent?.tools;
    if (!Array.isArray(tools) || tools.length === 0) return false;
    return tools.some((tool) => {
      const normalizedTool = tool.trim().toLowerCase();
      return normalizedTool === "write" || normalizedTool === "edit";
    });
  } catch (error: any) {
    log.warn("recall_subagent_agent_lookup_failed", {
      agent: name,
      reason: String(error?.message ?? error).slice(0, 200),
    });
    return false;
  }
}

// ── Extension wiring ───────────────────────────────────────────────────────

export interface ReviewLearningOptions {
  /** Repo resolution — injectable for tests (default: git remote origin). */
  repoInfo?: (cwd: string) => RepoInfo | null;
  /** Branch-diff path source — injectable for tests (default: git diff main...HEAD). */
  diffPaths?: (cwd: string) => string[];
}

/**
 * The running module's mtime as an ISO stamp — the reload-observability
 * signal. Fail-soft: returns null when the stat lookup throws (a broken
 * stamp must never fail registration).
 */
export function moduleMtimeStamp(modulePath: string = fileURLToPath(import.meta.url)): string | null {
  try {
    return statSync(modulePath).mtime.toISOString();
  } catch {
    return null;
  }
}

/** Emit the reload-status stamp through `logger` (injectable for tests). */
export function emitReviewLearningLoaded(
  logger: { info: (event: string, data?: unknown) => void } = log,
): void {
  const moduleMtime = moduleMtimeStamp();
  if (moduleMtime) logger.info("review_learning_loaded", { moduleMtime });
}

export function createReviewLearning(options: ReviewLearningOptions = {}) {
  const repoInfo = options.repoInfo ?? resolveRepoInfo;
  const diffPaths = options.diffPaths ?? branchDiffPaths;

  // Write-time recall session state: paths that already received a
  // full injection this session, paths already checked (findings or not —
  // a no-findings path must not re-query the DB on every later write), and
  // whether any full block went out yet — later per-path hints degrade to
  // one-liners to protect the budget.
  const recall = {
    injectedPaths: new Set<string>(),
    injectedFindings: new Set<string>(),
    checkedPaths: new Set<string>(),
    fullBlockInjected: false,
  };

  const register = (pi: ExtensionAPI): void => {
    // Reload observability: stamp the running module's mtime at registration
    // (registration re-runs on /reload). Comparing this against the deployed
    // file's mtime answers "is the session running the deployed code?"
    // mechanically — no guessing about whether a reload happened.
    emitReviewLearningLoaded();

    // Subagent children receive lessons through the parent's dispatch rewrite.
    if (process.env.PI_SUBAGENT_CHILD === "1") return;

    const resetRecall = () => {
      recall.injectedPaths.clear();
      recall.injectedFindings.clear();
      recall.checkedPaths.clear();
      recall.fullBlockInjected = false;
    };
    /** Rebuild from the messages still in context, so a reload or `/tree` does not repeat lessons. */
    const restoreRecall = (_event: any, ctx: any) => {
      resetRecall();
      for (const message of visibleMessages(ctx)) {
        if (message.role !== "custom" || message.customType !== REVIEW_LESSONS_MESSAGE) continue;
        for (const path of deliveredKeys(message, "paths")) recall.injectedPaths.add(path);
        for (const key of deliveredKeys(message, "findings")) recall.injectedFindings.add(key);
        recall.fullBlockInjected = true;
      }
      log.debug("recall_restored", { findings: recall.injectedFindings.size });
    };
    pi.on("session_start", restoreRecall);
    pi.on("session_tree", restoreRecall);
    pi.on("session_compact", resetRecall);

    // Surface 1 — before_agent_start injection (trail-gate pattern).
    // Purely mechanical path extraction (prompt tokens + branch diff), sync
    // DB/git with timeouts, no model calls. Diff paths are repo-relative —
    // normalized against the worktree ROOT so nested sessions still match
    // the DB's repo-relative paths. Must be fast and never throw — other
    // before_agent_start handlers (trail gate, rules) must not stall.
    pi.on("before_agent_start", (event: any, ctx: any) => {
      try {
        const cwd = ctx?.cwd;
        if (typeof cwd !== "string" || !getSetting(cwd, "review_learning")) return;
        // Lessons still arrive on the first write to a file and in each agent's task.
        if (isReportOnlyRun(event)) return;
        const opts = event?.systemPromptOptions;
        const deliverAsTurnMessage = Boolean(
          opts && typeof opts === "object" && opts.forceSystemPrompt === undefined,
        );
        const prompt = event?.messageType === "user" && typeof event.prompt === "string"
          ? event.prompt
          : customMessageText(event?.message);
        const diff = diffPaths(cwd)
          .map((p) => normalizeRepoRelativeFromRoot(cwd, p))
          .filter((p): p is string => Boolean(p));
        const paths = [...extractPathsFromText(prompt, cwd), ...diff];
        if (paths.length === 0) return;
        // When delivering via custom turn messages (persisted in session history
        // until compaction/session_start), omit individual findings already
        // delivered this session rather than skipping entire files — so a file
        // with multiple findings whose later items overflowed MAX_BLOCK_LINES /
        // MAX_BLOCK_CHARS can still surface its remaining lessons on later turns (#1685).
        const findings = collectPathFindings(cwd, paths, repoInfo).filter(
          (f) => !deliverAsTurnMessage || !recall.injectedFindings.has(findingDeliveryKey(f)),
        );
        const rendered = formatFindingsBlockWithDelivered(findings);
        if (!rendered) return;
        const { block, delivered } = rendered;
        for (const finding of delivered) {
          recall.injectedPaths.add(finding.path);
          recall.injectedFindings.add(findingDeliveryKey(finding));
        }
        recall.fullBlockInjected = true;
        log.info("recall_injected_prompt", { paths: delivered.length, chars: block.length });
        // Deliver per-turn path-matched review lessons as a non-displayed turn
        // message (rules.ts / trail.ts pattern — keeps systemPromptOptions.sections
        // byte-identical across turns so provider prompt caches stay warm, #1685);
        // fall back to a replacement prompt only when a prior handler forced the
        // whole prompt or structured prompt options are unavailable.
        if (deliverAsTurnMessage) {
          return {
            message: {
              customType: REVIEW_LESSONS_MESSAGE,
              content: block,
              display: false,
              details: {
                paths: [...new Set(delivered.map((finding) => finding.path))],
                findings: delivered.map(findingDeliveryKey),
              },
            },
          };
        }
        const base = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
        return { systemPrompt: base ? `${base}\n\n${block}` : block };
      } catch (error: any) {
        log.debug("recall_prompt_failed", { reason: String(error?.message ?? error).slice(0, 300) });
        return undefined;
      }
    });

    // Surface 2 — first-write tool_result hint (trail blastHint pattern):
    // catches paths discovered mid-run that prompt extraction missed. Appends
    // once per path per session; a path is checked once per session whether
    // or not it has findings (a no-findings path must not re-query the DB on
    // every later write); one-liners after the first full block.
    pi.on("tool_result", (event: any, ctx: any) => {
      try {
        if (event?.isError) return;
        const tool = String(event?.toolName ?? "").toLowerCase();
        if (tool !== "write" && tool !== "edit") return;
        const cwd = ctx?.cwd;
        if (typeof cwd !== "string" || !getSetting(cwd, "review_learning")) return;
        const written = typeof event?.input?.path === "string" ? normalizeRepoRelative(cwd, event.input.path) : null;
        if (!written || recall.injectedPaths.has(written) || recall.checkedPaths.has(written)) return;
        recall.checkedPaths.add(written);
        const findings = collectPathFindings(cwd, [written], repoInfo);
        if (findings.length === 0) return;
        const top = findings[0]!;
        let hint: string | null;
        if (recall.fullBlockInjected) {
          hint = `[review-lessons] ${top.path} (${top.count}×): ${stripLeadingPathPrefix(top.path, top.text)}`;
          recall.injectedFindings.add(findingDeliveryKey(top));
        } else {
          const rendered = formatFindingsBlockWithDelivered(findings);
          hint = rendered?.block ?? null;
          for (const finding of rendered?.delivered ?? []) {
            recall.injectedFindings.add(findingDeliveryKey(finding));
          }
        }
        if (!hint) return;
        recall.injectedPaths.add(written);
        recall.fullBlockInjected = true;
        log.info("recall_injected_write", { path: written, count: top.count });
        return { content: [...(event.content ?? []), { type: "text", text: hint }] };
      } catch (error: any) {
        log.debug("recall_write_failed", { reason: String(error?.message ?? error).slice(0, 300) });
      }
    });

    // Surface 3 — specialist dispatch hook: specialists get no memory
    // injection, so append the block to each eligible subagent task text — the
    // top-level task (single mode), every `tasks[]` entry (parallel), and
    // every `chain[]` entry (sequential), each resolving its own cwd
    // (item.cwd → input.cwd → ctx.cwd). Non-authoring/ops/read-only agents are
    // skipped before path extraction or SQLite queries. In-place mutation only
    // (enforcement tool_call rewrite pattern — never other args).
    pi.on("tool_call", (event: any, ctx: any) => {
      try {
        if (String(event?.toolName ?? "").toLowerCase() !== "subagent") return;
        const input = event?.input;
        if (!input || typeof input !== "object") return;
        const nonEmptyStr = (v: unknown): string | undefined =>
          typeof v === "string" && v.trim() ? v : undefined;
        const targets: Array<{ item: any; source: "single" | "tasks" | "chain" }> = [];
        if (typeof input.task === "string" && input.task.trim()) targets.push({ item: input, source: "single" });
        for (const key of ["tasks", "chain"] as const) {
          if (!Array.isArray(input[key])) continue;
          for (const item of input[key]) {
            if (item && typeof item === "object" && typeof item.task === "string" && item.task.trim()) {
              targets.push({ item, source: key });
            }
          }
        }
        const scope: AgentScope =
          input.agentScope === "user" || input.agentScope === "project" ? input.agentScope : "both";
        // Match subagent-tool.ts agent discovery directory: sync single/parallel/chain
        // calls resolve agents from the parent fallbackCwd, while async chains resolve
        // each step against its own cwd.
        const discoveryFallbackCwd =
          nonEmptyStr(ctx?.cwd) ??
          nonEmptyStr(input.cwd) ??
          nonEmptyStr(Array.isArray(input.tasks) ? input.tasks[0]?.cwd : undefined) ??
          nonEmptyStr(Array.isArray(input.chain) ? input.chain[0]?.cwd : undefined);
        const isAsyncChain = input.async === true;
        for (const { item, source } of targets) {
          const cwd = nonEmptyStr(item.cwd) ?? nonEmptyStr(input.cwd) ?? nonEmptyStr(ctx?.cwd);
          if (typeof cwd !== "string" || !getSetting(cwd, "review_learning")) continue;
          const agentName = typeof item.agent === "string" ? item.agent.trim() : "";
          const agentDiscoveryCwd =
            source === "chain" && isAsyncChain
              ? (nonEmptyStr(item.cwd) ?? discoveryFallbackCwd ?? cwd)
              : (discoveryFallbackCwd ?? cwd);
          if (!shouldInjectReviewLessonsForAgent(agentName || undefined, agentDiscoveryCwd, scope)) {
            log.debug("recall_subagent_skipped_agent", { agent: agentName || null });
            continue;
          }
          // Extract paths relative to BOTH the specialist cwd and the
          // worktree root: a nested-cwd specialist asked about a root-relative
          // path (src/api.py) would otherwise lose it — existence is checked
          // beneath the extraction base only, and the child registers no
          // recall hooks of its own.
          const root = resolveWorktreeRoot(cwd);
          const paths = [...new Set([...extractPathsFromText(item.task, cwd), ...extractPathsFromText(item.task, root)])];
          if (paths.length === 0) continue;
          const block = relevantFindings(cwd, paths, repoInfo);
          if (!block) continue;
          item.task = `${item.task}\n\n${block}`;
          log.info("recall_injected_subagent", { agent: agentName, paths: paths.length, chars: block.length });
        }
      } catch (error: any) {
        log.debug("recall_subagent_failed", { reason: String(error?.message ?? error).slice(0, 300) });
      }
    });
  };

  return { register };
}

export function registerReviewLearning(pi: ExtensionAPI): void {
  createReviewLearning().register(pi);
}
