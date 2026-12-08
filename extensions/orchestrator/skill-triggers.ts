/**
 * Opt-in compaction-aware SKILL.md frontmatter triggers (issue #1710).
 *
 * Reuses the lazy-injection and codemode tool-bubbling pattern from `rules.ts`:
 * - `trigger-keywords`: case-insensitive keyword/phrase match against user prompt (`before_agent_start`)
 * - `trigger-tools`: exact or `*` wildcard tool name match on `tool_call`/`tool_result` (incl. nested `codemode` calls)
 * - `trigger-bash`: whitespace-normalized command substring match against `bash` tool inputs
 * - `disable-model-invocation: true`: never auto-loaded (still participates in name precedence)
 * - Compaction-aware once-per-window delivery: `deliveredSkills` cleared on `session_start`,
 *   `session_compact`, `session_tree`, and non-reload `session_shutdown`.
 * - Explicit `read` deduplication: reading a skill's `SKILL.md` marks it delivered for the window.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { resolveBridgeSessionKey } from "../shared/session-bridge.js";
import { matchRuleKeyword, matchRuleTool } from "./rule-placeholders.js";
import { realpathNearestExisting, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("skill-triggers");

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_SKILLS_DIR = path.resolve(MODULE_DIR, "..", "..", "skills");

export const SKILL_MAX_BYTES = 128 * 1024;
const RAW_SKILL_CACHE_MAX = 256;
const SESSION_STATES_MAX = 32;
const INVALID_SKILL_NAME_RE = /[/\\\0<>"\r\n]/;

export interface SkillTriggers {
  keywords: string[];
  tools: string[];
  bash: string[];
}

export interface ParsedSkillFrontmatter {
  name?: string;
  disableModelInvocation: boolean;
  triggers: SkillTriggers;
  body: string;
}

export interface TriggeredSkill {
  name: string;
  filePath: string;
  realFilePath: string;
  triggers: SkillTriggers;
  body: string;
}

export interface DiscoverSkillTriggersOptions {
  homeDir?: string;
  packageSkillsDir?: string;
  includeMainCheckout?: boolean;
}

interface CachedSkillParse {
  stamp: string;
  parsed: ParsedSkillFrontmatter | null; // null when skipped (>128KB)
}

interface SkillTriggersSessionState {
  cwd: string;
  deliveredSkills: Set<string>;
  pendingSkills: Map<string, TriggeredSkill>;
  pendingSkillsByCallId: Map<string, TriggeredSkill[]>;
}

const rawSkillParseCache = new Map<string, CachedSkillParse>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Clear parsed SKILL.md stat cache (tests). */
export function clearSkillTriggersCache(): void {
  rawSkillParseCache.clear();
}

function stripYamlQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      current += ch;
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      current += ch;
    } else if (ch === "," && bracketDepth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function dedupeNonEmpty(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseYamlStringList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return dedupeNonEmpty(parsed.map((item) => (typeof item === "string" ? item : String(item))));
      }
    } catch {
      // Fall back to YAML-style unquoted or single-quoted inline list
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return dedupeNonEmpty(splitTopLevelCommas(inner).map((part) => stripYamlQuotes(part.trim())));
  }
  return dedupeNonEmpty([stripYamlQuotes(trimmed)]);
}

function isValidSkillName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !INVALID_SKILL_NAME_RE.test(name);
}

/**
 * Parse SKILL.md YAML frontmatter for trigger metadata (`trigger-keywords`,
 * `trigger-tools`, `trigger-bash`), `disable-model-invocation`, optional `name`,
 * and stripped markdown body.
 *
 * Respects top-level YAML indentation so indented multiline scalars (e.g.
 * `description: |` with colons or bullets) never spoof trigger keys.
 */
export function parseSkillFrontmatter(raw: string): ParsedSkillFrontmatter {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) {
    return {
      disableModelInvocation: false,
      triggers: { keywords: [], tools: [], bash: [] },
      body: raw,
    };
  }

  const frontmatterText = match[1];
  const body = match[2] ?? "";
  const scalarAttrs: Record<string, string> = {};
  const listAttrs: Record<string, string[]> = {};

  let activeBlockListKey: string | null = null;
  let activeBlockListItems: string[] = [];

  const flushBlockList = (): void => {
    if (activeBlockListKey !== null) {
      if (activeBlockListItems.length > 0) {
        listAttrs[activeBlockListKey] = dedupeNonEmpty(activeBlockListItems);
      }
      activeBlockListKey = null;
      activeBlockListItems = [];
    }
  };

  for (const line of frontmatterText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Block list items may be indented or flush at column 0 under an active list key.
    if (activeBlockListKey !== null && /^-\s+/.test(trimmed)) {
      const item = stripYamlQuotes(trimmed.replace(/^-\s+/, "").trim()).trim();
      if (item) activeBlockListItems.push(item);
      continue;
    }

    // Other indented lines belong to the active scalar (e.g. multiline description: |).
    if (/^[ \t]/.test(line)) {
      continue;
    }

    // Top-level YAML line (starts at column 0).
    flushBlockList();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!key) continue;

    if (value === "") {
      activeBlockListKey = key;
      activeBlockListItems = [];
    } else {
      scalarAttrs[key] = value;
    }
  }
  flushBlockList();

  const readList = (key: string): string[] => {
    if (listAttrs[key]) return listAttrs[key];
    return parseYamlStringList(scalarAttrs[key]);
  };

  const rawName = scalarAttrs.name ? stripYamlQuotes(scalarAttrs.name).trim() : "";
  const name = isValidSkillName(rawName) ? rawName : undefined;
  const rawDisable = scalarAttrs["disable-model-invocation"]
    ? stripYamlQuotes(scalarAttrs["disable-model-invocation"]).trim().toLowerCase()
    : "";
  const disableModelInvocation = rawDisable === "true";

  return {
    ...(name ? { name } : {}),
    disableModelInvocation,
    triggers: {
      keywords: readList("trigger-keywords"),
      tools: readList("trigger-tools"),
      bash: readList("trigger-bash"),
    },
    body,
  };
}

/** Return true if the skill defines at least one trigger rule. */
export function hasSkillTriggers(triggers: SkillTriggers): boolean {
  return triggers.keywords.length > 0 || triggers.tools.length > 0 || triggers.bash.length > 0;
}

/** Case-insensitive keyword/phrase match against user prompt text. */
export function matchSkillKeyword(prompt: string, keyword: string): boolean {
  return matchRuleKeyword(prompt, keyword);
}

/** Tool name match supporting exact names and `*` wildcards (e.g. `coms_*`). */
export function matchSkillTool(toolName: string, pattern: string): boolean {
  return matchRuleTool(toolName, pattern);
}

/** Whitespace-normalized substring match against a `bash` command string. */
export function matchSkillBash(command: string, pattern: string): boolean {
  const normPattern = pattern.replace(/\s+/g, " ").trim();
  if (!command || !normPattern) return false;
  const normCommand = command.replace(/\s+/g, " ");
  return normCommand.includes(normPattern);
}

/** Return true if a triggered skill matches a user prompt via `trigger-keywords`. */
export function matchSkillForPrompt(skill: Pick<TriggeredSkill, "triggers">, prompt: string): boolean {
  if (!prompt || skill.triggers.keywords.length === 0) return false;
  return skill.triggers.keywords.some((kw) => matchSkillKeyword(prompt, kw));
}

/** Return true if a triggered skill matches a tool call via `trigger-tools` or `trigger-bash`. */
export function matchSkillForTool(
  skill: Pick<TriggeredSkill, "triggers">,
  toolName: string,
  input?: Record<string, unknown>,
): boolean {
  if (!toolName) return false;
  if (skill.triggers.tools.length > 0 && skill.triggers.tools.some((pat) => matchSkillTool(toolName, pat))) {
    return true;
  }
  if (toolName === "bash" && skill.triggers.bash.length > 0 && typeof input?.command === "string") {
    return skill.triggers.bash.some((pat) => matchSkillBash(input.command as string, pat));
  }
  return false;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Format matched skills into `<auto_loaded_skill name="..." path="...">` blocks. */
export function formatAutoLoadedSkills(skills: readonly TriggeredSkill[]): string {
  return skills
    .map(
      (s) =>
        `<auto_loaded_skill name="${escapeXmlAttr(s.name)}" path="${escapeXmlAttr(s.filePath)}">\n${s.body}\n</auto_loaded_skill>`,
    )
    .join("\n\n");
}

function readSkillParsedCached(filePath: string): ParsedSkillFrontmatter | null {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    const stamp = `${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
    const cached = rawSkillParseCache.get(filePath);
    if (cached && cached.stamp === stamp) {
      return cached.parsed;
    }
    const size = Number(st.size);
    if (size > SKILL_MAX_BYTES) {
      log.warn("skill_skipped_too_large", {
        path: filePath,
        bytes: size,
        maxBytes: SKILL_MAX_BYTES,
      });
      setBounded(rawSkillParseCache, filePath, { stamp, parsed: null }, RAW_SKILL_CACHE_MAX);
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = parseSkillFrontmatter(raw);
    setBounded(rawSkillParseCache, filePath, { stamp, parsed }, RAW_SKILL_CACHE_MAX);
    return parsed;
  } catch (e: any) {
    rawSkillParseCache.delete(filePath);
    if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") {
      log.debug("skill_read_failed", { path: filePath, error: String(e?.message ?? e).slice(0, 120) });
    }
    return null;
  }
}

function isContainedInsideRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Scan standard Pi skill directories in precedence order and return active
 * triggerable skills (deduplicated by skill name; `disable-model-invocation: true`
 * and triggerless higher-precedence skills shadow lower-precedence definitions).
 *
 * Precedence (highest first):
 *   1. `<cwd>/.pi/skills/`
 *   2. `<main-checkout>/.pi/skills/` (when `cwd` is a linked git worktree)
 *   3. `<homeDir>/.pi/agent/skills/`
 *   4. `<homeDir>/.agents/skills/`
 *   5. shipped `skills/`
 */
export function discoverTriggeredSkills(
  cwd: string,
  options: DiscoverSkillTriggersOptions = {},
): TriggeredSkill[] {
  const resolvedCwd = path.resolve(cwd);
  const homeDir = options.homeDir ?? os.homedir();
  const packageSkillsDir = options.packageSkillsDir ?? DEFAULT_PACKAGE_SKILLS_DIR;

  const roots: string[] = [path.join(resolvedCwd, ".pi", "skills")];
  if (options.includeMainCheckout !== false) {
    const mainRoot = resolveMainCheckoutRoot(resolvedCwd);
    if (path.resolve(mainRoot) !== resolvedCwd) {
      roots.push(path.join(mainRoot, ".pi", "skills"));
    }
  }
  roots.push(
    path.join(homeDir, ".pi", "agent", "skills"),
    path.join(homeDir, ".agents", "skills"),
    packageSkillsDir,
  );

  const seenNames = new Set<string>();
  const triggered: TriggeredSkill[] = [];

  for (const rootDir of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch (e: any) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") {
        log.debug("skill_root_read_failed", { rootDir, error: String(e?.message ?? e).slice(0, 120) });
      }
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!isValidSkillName(entry.name)) continue;

      const skillFile = path.resolve(rootDir, entry.name, "SKILL.md");
      if (!isContainedInsideRoot(rootDir, skillFile)) {
        log.warn("skill_path_traversal_rejected", { rootDir, entry: entry.name });
        continue;
      }

      const parsed = readSkillParsedCached(skillFile);
      if (!parsed) continue;

      const name = parsed.name ?? entry.name;
      if (seenNames.has(name)) continue;
      seenNames.add(name);

      if (parsed.disableModelInvocation) {
        log.debug("skill_auto_load_disabled", { name, path: skillFile });
        continue;
      }
      if (!hasSkillTriggers(parsed.triggers)) continue;

      const realFilePath = realpathNearestExisting(skillFile) ?? skillFile;
      triggered.push({
        name,
        filePath: skillFile,
        realFilePath,
        triggers: parsed.triggers,
        body: parsed.body.trim(),
      });
    }
  }

  return triggered;
}

function queuePendingSkillsForCall(
  state: SkillTriggersSessionState,
  targetCallId: string,
  skills: TriggeredSkill[],
): void {
  if (targetCallId) {
    const existing = state.pendingSkillsByCallId.get(targetCallId) ?? [];
    const existingNames = new Set(existing.map((s) => s.name));
    const merged = [...existing, ...skills.filter((s) => !existingNames.has(s.name))];
    state.pendingSkillsByCallId.set(targetCallId, merged);
  }
  for (const skill of skills) {
    state.pendingSkills.set(skill.name, skill);
  }
}

function markSkillsDelivered(state: SkillTriggersSessionState, skills: readonly TriggeredSkill[]): void {
  const names = new Set<string>();
  for (const s of skills) {
    state.deliveredSkills.add(s.name);
    state.pendingSkills.delete(s.name);
    names.add(s.name);
  }
  for (const [cid, list] of state.pendingSkillsByCallId.entries()) {
    const remaining = list.filter((s) => !names.has(s.name));
    if (remaining.length === 0) state.pendingSkillsByCallId.delete(cid);
    else state.pendingSkillsByCallId.set(cid, remaining);
  }
}

function extractReadInputPath(input: Record<string, unknown> | undefined): string | null {
  if (!input || typeof input !== "object") return null;
  for (const key of ["path", "filePath", "file"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

function findSkillsMatchingReadPath(
  skills: readonly TriggeredSkill[],
  rawReadPath: string,
  cwd: string,
): TriggeredSkill[] {
  const resolved = path.resolve(cwd, rawReadPath);
  const real = realpathNearestExisting(resolved) ?? resolved;
  return skills.filter((s) => s.filePath === resolved || s.realFilePath === real || s.filePath === real);
}

/**
 * Register opt-in SKILL.md frontmatter triggers on the Pi extension API.
 */
export function registerSkillTriggers(
  pi: ExtensionAPI,
  options: DiscoverSkillTriggersOptions = {},
): void {
  const isSubagent = () => process.env.PI_SUBAGENT_CHILD === "1";
  const sessionStates = new Map<string, SkillTriggersSessionState>();

  function getSessionState(ctx: any): SkillTriggersSessionState {
    const key = resolveBridgeSessionKey(ctx);
    const cwd = ctx?.cwd || process.cwd();
    const existing = sessionStates.get(key);
    if (existing && existing.cwd === cwd) {
      return existing;
    }
    const fresh: SkillTriggersSessionState = {
      cwd,
      deliveredSkills: new Set<string>(),
      pendingSkills: new Map<string, TriggeredSkill>(),
      pendingSkillsByCallId: new Map<string, TriggeredSkill[]>(),
    };
    setBounded(sessionStates, key, fresh, SESSION_STATES_MAX);
    return fresh;
  }

  function resetSessionState(ctx: any, reason: string): void {
    const key = resolveBridgeSessionKey(ctx);
    const hadState = sessionStates.delete(key);
    log.debug("session_state_cleared", { sessionKey: key, reason, hadState });
  }

  // Session lifecycle resets: session_start covers startup, reload, and session
  // switches (`new` | `resume` | `fork`); session_compact and session_tree clear
  // once-per-window deduplication so auto-loaded skills re-inject cleanly.
  pi.on("session_start", (event, ctx) => {
    resetSessionState(ctx, `session_start:${(event as any)?.reason ?? "unknown"}`);
  });

  pi.on("session_compact", (event, ctx) => {
    const sessionKey = resolveBridgeSessionKey(ctx);
    sessionStates.delete(sessionKey);
    log.info("session_compact_cleared", {
      sessionKey,
      reason: (event as any)?.reason,
      fromExtension: (event as any)?.fromExtension,
    });
  });

  pi.on("session_tree", (event, ctx) => {
    resetSessionState(ctx, `session_tree:${(event as any)?.newLeafId ?? "none"}`);
  });

  pi.on("session_shutdown", (event, ctx) => {
    if ((event as any)?.reason === "reload") return;
    resetSessionState(ctx, `session_shutdown:${(event as any)?.reason ?? "unknown"}`);
  });

  // Match trigger-keywords on user prompts and flush any undelivered pending skills
  // queued from an earlier blocked/failed tool_call. Delivered via a display:false
  // turn message so the cached system prompt prefix stays byte-identical.
  pi.on("before_agent_start", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const state = getSessionState(ctx);
      const cwd = ctx?.cwd || process.cwd();
      const catalog = discoverTriggeredSkills(cwd, options);
      const matched: TriggeredSkill[] = [];
      const matchedNames = new Set<string>();

      if (state.pendingSkills.size > 0) {
        for (const skill of state.pendingSkills.values()) {
          if (state.deliveredSkills.has(skill.name) || matchedNames.has(skill.name)) continue;
          matchedNames.add(skill.name);
          matched.push(skill);
        }
        state.pendingSkills.clear();
        state.pendingSkillsByCallId.clear();
      }

      const prompt = event.messageType === "user" ? event.prompt : undefined;
      if (prompt && catalog.length > 0) {
        for (const skill of catalog) {
          if (state.deliveredSkills.has(skill.name) || matchedNames.has(skill.name)) continue;
          if (matchSkillForPrompt(skill, prompt)) {
            matchedNames.add(skill.name);
            matched.push(skill);
          }
        }
      }

      if (matched.length === 0) return;

      markSkillsDelivered(state, matched);
      log.info("skills_auto_loaded", {
        hook: "before_agent_start",
        skills: matched.map((s) => s.name),
      });
      return {
        message: {
          customType: "auto-loaded-skill",
          content: formatAutoLoadedSkills(matched),
          display: false,
        },
      };
    } catch (e: any) {
      log.warn("before_agent_start_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });

  // Match trigger-tools / trigger-bash on tool_call and queue for tool_result
  // (or next before_agent_start fallback if the call is blocked/aborted).
  pi.on("tool_call", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const cwd = ctx?.cwd || process.cwd();
      const catalog = discoverTriggeredSkills(cwd, options);
      if (catalog.length === 0) return;

      const state = getSessionState(ctx);
      const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
      const input = (event as any)?.input as Record<string, unknown> | undefined;
      const matched: TriggeredSkill[] = [];
      for (const skill of catalog) {
        if (state.deliveredSkills.has(skill.name)) continue;
        if (matchSkillForTool(skill, toolName, input)) {
          matched.push(skill);
        }
      }
      if (matched.length === 0) return;

      const callId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const parentCallId = typeof (event as any)?.parentToolCallId === "string" ? (event as any).parentToolCallId : "";
      const targetCallId = parentCallId || callId;
      queuePendingSkillsForCall(state, targetCallId, matched);
      log.debug("skills_matched_tool_call", {
        toolName,
        callId: callId || undefined,
        parentToolCallId: parentCallId || undefined,
        skills: matched.map((s) => s.name),
      });
    } catch (e: any) {
      log.warn("tool_call_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });

  // Deliver matched skills on tool_result (bubbling nested codemode calls up to the
  // parent tool_result) and deduplicate explicit `read` calls on SKILL.md files.
  pi.on("tool_result", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const cwd = ctx?.cwd || process.cwd();
      const state = getSessionState(ctx);
      const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
      const input = (event as any)?.input as Record<string, unknown> | undefined;
      const isError = Boolean((event as any)?.isError);
      const callId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const parentCallId = typeof (event as any)?.parentToolCallId === "string" ? (event as any).parentToolCallId : "";

      const catalog = discoverTriggeredSkills(cwd, options);

      // Mark skill delivered when the LLM explicitly reads its SKILL.md.
      if (toolName === "read" && !isError && catalog.length > 0) {
        const rawReadPath = extractReadInputPath(input);
        if (rawReadPath) {
          const readMatches = findSkillsMatchingReadPath(catalog, rawReadPath, cwd);
          if (readMatches.length > 0) {
            markSkillsDelivered(state, readMatches);
            log.debug("skill_marked_delivered_via_read", {
              skills: readMatches.map((s) => s.name),
              path: rawReadPath,
            });
          }
        }
      }

      const delivered: TriggeredSkill[] = [];
      const deliveredNames = new Set<string>();

      if (callId && state.pendingSkillsByCallId.has(callId)) {
        const queued = state.pendingSkillsByCallId.get(callId) ?? [];
        state.pendingSkillsByCallId.delete(callId);
        for (const skill of queued) {
          if (state.deliveredSkills.has(skill.name) || deliveredNames.has(skill.name)) continue;
          deliveredNames.add(skill.name);
          delivered.push(skill);
        }
      }

      if (catalog.length > 0) {
        for (const skill of catalog) {
          if (state.deliveredSkills.has(skill.name) || deliveredNames.has(skill.name)) continue;
          if (matchSkillForTool(skill, toolName, input)) {
            deliveredNames.add(skill.name);
            delivered.push(skill);
          }
        }
      }

      if (delivered.length === 0) return;

      // Nested calls inside codemode must not mutate the raw tool return value
      // handed back to QuickJS: bubble matched skills to the parent call instead.
      if (parentCallId) {
        queuePendingSkillsForCall(state, parentCallId, delivered);
        log.debug("skills_deferred_to_parent", {
          toolName,
          callId: callId || undefined,
          parentToolCallId: parentCallId,
          skills: delivered.map((s) => s.name),
        });
        return;
      }

      markSkillsDelivered(state, delivered);
      const blockText = `\n\n${formatAutoLoadedSkills(delivered)}`;
      const existingContent = Array.isArray((event as any).content) ? (event as any).content : [];
      log.info("skills_auto_loaded", {
        hook: "tool_result",
        toolName,
        skills: delivered.map((s) => s.name),
      });
      return {
        content: [...existingContent, { type: "text" as const, text: blockText }],
        ...((event as any).structuredContent !== undefined
          ? { structuredContent: (event as any).structuredContent }
          : {}),
      };
    } catch (e: any) {
      log.warn("tool_result_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });
}
