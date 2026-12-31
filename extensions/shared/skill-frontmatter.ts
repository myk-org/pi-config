/**
 * Shared zero-dependency skill YAML frontmatter reader and parser.
 *
 * Intentionally imports only `node:fs` (no `@earendil-works/*`, `typebox`, or
 * higher-level extension modules) so both `extensions/orchestrator/mandatory-skills.ts`
 * and standalone daemons (`scripts/pidash-api.ts`) share one authoritative implementation.
 */

import fs from "node:fs";

export const REQUIRE_BEFORE_WORK_KEY = "require-before-work";
/** In the `skill-builder` skill: the version of its rules for skills. */
export const BUILDER_VERSION_KEY = "builder-version";
/** In any other skill: the version of the builder that it was last checked against. */
export const SKILL_BUILDER_TAG = "skill-builder";
export const FRONTMATTER_CHUNK_BYTES = 8_192;
export const FRONTMATTER_MAX_BYTES = 262_144;

/** `require-before-work` gate mode: broad work gate, PR/issue publishing gate, or no gate. */
export type RequireBeforeWorkMode = "work" | "pr" | null;

const FRONTMATTER_START_RE = /^\uFEFF?---\r?\n/;
const FRONTMATTER_RE = /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;
const REQUIRE_BEFORE_WORK_LINE_RE = /^require-before-work[ \t]*:[ \t]*(.*)$/;
const QUOTED_VALUE_RE = /^(?:"([^"]*)"|'([^']*)')[ \t]*(?:#.*)?$/;

/**
 * Read the leading YAML frontmatter block of a file in `FRONTMATTER_CHUNK_BYTES`
 * increments up to `FRONTMATTER_MAX_BYTES`.
 *
 * Exits immediately after the first chunk when the file does not start with a
 * YAML frontmatter delimiter (`---`).
 */
export function readFrontmatterBlock(filePath: string): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let checkedStart = false;

    while (totalBytes < FRONTMATTER_MAX_BYTES) {
      const targetChunkBytes = Math.min(FRONTMATTER_CHUNK_BYTES, FRONTMATTER_MAX_BYTES - totalBytes);
      const chunk = Buffer.allocUnsafe(targetChunkBytes);
      let chunkFilled = 0;
      let hitEof = false;

      while (chunkFilled < targetChunkBytes) {
        const bytesRead = fs.readSync(fd, chunk, chunkFilled, targetChunkBytes - chunkFilled, totalBytes + chunkFilled);
        if (bytesRead <= 0) {
          hitEof = true;
          break;
        }
        chunkFilled += bytesRead;
      }

      if (chunkFilled > 0) {
        chunks.push(chunkFilled === targetChunkBytes ? chunk : chunk.subarray(0, chunkFilled));
        totalBytes += chunkFilled;
      }

      const text = chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks, totalBytes).toString("utf8");

      if (!checkedStart) {
        checkedStart = true;
        if (!FRONTMATTER_START_RE.test(text)) {
          return text;
        }
      }

      if (FRONTMATTER_RE.test(text) || hitEof) {
        return text;
      }
    }

    return chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parseRequireBeforeWorkModeValue(rawValue: string): RequireBeforeWorkMode {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  let value: string;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quoted = QUOTED_VALUE_RE.exec(trimmed);
    if (!quoted) return null;
    value = (quoted[1] ?? quoted[2] ?? "").toLowerCase();
  } else {
    if (trimmed.startsWith("#")) return null;
    value = trimmed.replace(/[ \t]+#.*$/, "").trim().toLowerCase();
  }

  if (value === "true" || value === "work") return "work";
  if (value === "pr") return "pr";
  return null;
}

/**
 * Parse YAML frontmatter and return the `require-before-work` gate mode
 * (column-0, case-insensitive; last matching key wins):
 * - `true` / `work` → `"work"` (broad work gate)
 * - `pr` → `"pr"` (PR/issue publishing gate)
 * - absent / `false` / invalid → `null`
 */
export function parseRequireBeforeWorkMode(content: string): RequireBeforeWorkMode {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;

  const frontmatterBody = match[1];
  if (!frontmatterBody) return null;

  let mode: RequireBeforeWorkMode = null;
  for (const line of frontmatterBody.split(/\r?\n/)) {
    const kv = REQUIRE_BEFORE_WORK_LINE_RE.exec(line);
    if (!kv) continue;
    mode = parseRequireBeforeWorkModeValue(kv[1]!);
  }
  return mode;
}

/** The line of `key`: YAML allows quotes around it and blanks before the colon. */
const keyLine = (key: string): RegExp => new RegExp(`^(["']?)${key}\\1[ \\t]*:(.*)$`);

/** The whole number of `key` in the frontmatter, or null. */
export function readFrontmatterNumber(content: string, key: string): number | null {
  const text = FRONTMATTER_RE.exec(content)?.[1]?.split(/\r?\n/).flatMap((entry) => keyLine(key).exec(entry)?.[2] ?? []).at(-1);
  const value = /^[ \t]*(\d{1,9})[ \t]*(?:#.*)?$/.exec(text ?? "");
  return value ? Number(value[1]) : null;
}

/** `content` with `key` set to `value` in its frontmatter, or without `key` for null. Unchanged without frontmatter. */
export function withFrontmatterNumber(content: string, key: string, value: number | null): string {
  const match = FRONTMATTER_RE.exec(content);
  if (!match?.[1]) return content;
  const eol = match[0].includes("\r\n") ? "\r\n" : "\n";
  const lines = match[1].split(/\r?\n/).filter((entry) => !keyLine(key).test(entry));
  if (value !== null) lines.push(`${key}: ${value}`);
  const start = match[0].indexOf(match[1]);
  return content.slice(0, start) + lines.join(eol) + content.slice(start + match[1].length);
}

/**
 * Parse YAML frontmatter and return whether column-0 `require-before-work`
 * selects any gate (`true`/`work` or `pr`; last matching key wins).
 */
export function hasRequireBeforeWork(content: string): boolean {
  return parseRequireBeforeWorkMode(content) !== null;
}

/**
 * Compute the 1-indexed instruction line range for a skill file.
 *
 * Splits on `"\n"` to match Pi's `read` tool and `cwd-boundary.ts`. Returns
 * `{ totalLines, bodyStartLine }` where `bodyStartLine` is the first non-empty
 * 1-indexed line after the closing frontmatter `---` delimiter (or `1` when
 * there is no frontmatter or all lines after `---` are blank), or `null` on
 * read error.
 */
export function getSkillInstructionLineRange(
  filePath: string,
): { totalLines: number; bodyStartLine: number; bodyEndLine: number } | null {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = content.split("\n");
  const totalLines = lines.length;
  let bodyStartLine = 1;

  const firstLine = (lines[0] ?? "").replace(/^\uFEFF/, "").replace(/\r$/, "");
  if (firstLine === "---") {
    let closeIndex = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]!.replace(/\r$/, "") === "---") {
        closeIndex = i;
        break;
      }
    }
    if (closeIndex !== -1) {
      for (let j = closeIndex + 1; j < lines.length; j++) {
        if (lines[j]!.trim().length > 0) {
          bodyStartLine = j + 1;
          break;
        }
      }
    }
  }

  let bodyEndLine = totalLines;
  for (let k = lines.length - 1; k >= bodyStartLine - 1; k--) {
    if (lines[k]!.trim().length > 0) {
      bodyEndLine = k + 1;
      break;
    }
  }

  return { totalLines, bodyStartLine, bodyEndLine };
}
