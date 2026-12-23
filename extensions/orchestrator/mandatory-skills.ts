/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 *
 * Skills that opt in via YAML frontmatter (`require-before-work: true`) must be
 * read in the current session before work-starting tools (`edit`, `write`,
 * `subagent`, `TaskCreate`, `TaskBulkCreate`) are allowed to proceed.
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { expandHomePath } from "./restricted-folders.js";
import { skillsFromCommands, type RegisteredSkillInfo } from "./skill-maintenance.js";
import { realpathNearestExisting, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("mandatory-skills");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export const REQUIRE_BEFORE_WORK_KEY = "require-before-work";

const FRONTMATTER_MAX_BYTES = 8_192;
const FRONTMATTER_CACHE_MAX = 256;
const PENDING_READ_CALLS_MAX = 128;

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const REQUIRE_BEFORE_WORK_LINE_RE = /^require-before-work[ \t]*:[ \t]*(.*)$/;
const QUOTED_VALUE_RE = /^(?:"([^"]*)"|'([^']*)')[ \t]*(?:#.*)?$/;

const WORK_STARTING_TOOLS = new Set(["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]);

interface FrontmatterCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  required: boolean;
}

export interface MandatorySkillEntry {
  name: string;
  filePath: string;
  realPath: string;
}

const frontmatterCache = new Map<string, FrontmatterCacheEntry>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Read at most the first `FRONTMATTER_MAX_BYTES` bytes of a skill file. */
export function readFrontmatterPrefix(filePath: string): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(FRONTMATTER_MAX_BYTES);
    let offset = 0;
    while (offset < FRONTMATTER_MAX_BYTES) {
      const bytesRead = fs.readSync(fd, buf, offset, FRONTMATTER_MAX_BYTES - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buf.toString("utf8", 0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function parseRequireBeforeWorkValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quoted = QUOTED_VALUE_RE.exec(trimmed);
    if (!quoted) return false;
    const inner = quoted[1] ?? quoted[2] ?? "";
    return inner.toLowerCase() === "true";
  }

  if (trimmed.startsWith("#")) return false;
  const unquoted = trimmed.replace(/[ \t]+#.*$/, "").trim();
  return unquoted.toLowerCase() === "true";
}

/** Parse YAML frontmatter and return whether `require-before-work` is set to `true`. */
export function hasRequireBeforeWork(content: string): boolean {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return false;

  let required = false;
  for (const line of match[1].split(/\r?\n/)) {
    const kv = REQUIRE_BEFORE_WORK_LINE_RE.exec(line);
    if (!kv) continue;
    required = parseRequireBeforeWorkValue(kv[1]);
  }
  return required;
}

/** Check (with stat-validated caching) whether a skill file opts into `require-before-work: true`. */
export function isSkillRequireBeforeWork(filePath: string): boolean {
  const realPath = realpathNearestExisting(filePath) ?? path.resolve(filePath);
  try {
    const stat = fs.statSync(realPath);
    const cached = frontmatterCache.get(realPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) {
      return cached.required;
    }
    const required = hasRequireBeforeWork(readFrontmatterPrefix(realPath));
    setBounded(
      frontmatterCache,
      realPath,
      { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, required },
      FRONTMATTER_CACHE_MAX,
    );
    return required;
  } catch (err) {
    frontmatterCache.delete(realPath);
    log.warn("mandatory_skill_frontmatter_unreadable", { filePath, reason: errMsg(err) });
    return false;
  }
}

/** Clear the frontmatter stat cache. */
export function invalidateMandatorySkillsCache(): void {
  frontmatterCache.clear();
}

/** Format the user-facing block reason listing unread mandatory skills. */
export function formatMandatorySkillBlockReason(unread: readonly MandatorySkillEntry[]): string {
  return `⛔ Mandatory skill not loaded yet: read ${unread.map((s) => `${s.filePath} (${s.name})`).join(", ")} first before editing, creating tasks, or delegating work.`;
}

function pathFromInput(input: unknown): string | null {
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    if (typeof args[key] === "string" && args[key].trim() !== "") return args[key] as string;
  }
  return null;
}

function resolveCanonicalTarget(rawTarget: string, cwd: string): string {
  const abs = path.resolve(cwd, expandHomePath(rawTarget));
  return realpathNearestExisting(abs) ?? abs;
}

function isStrictlyUnder(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isUnderProjectTmpDir(canonicalTarget: string, cwd: string): boolean {
  const realCwd = realpathNearestExisting(cwd) ?? path.resolve(cwd);
  const cwdTmpRaw = path.join(realCwd, ".pi", "tmp");
  const cwdTmp = realpathNearestExisting(cwdTmpRaw) ?? cwdTmpRaw;
  if (isStrictlyUnder(cwdTmp, canonicalTarget)) return true;

  const mainRoot = resolveMainCheckoutRoot(cwd);
  const realMainRoot = realpathNearestExisting(mainRoot) ?? path.resolve(mainRoot);
  if (realMainRoot === realCwd) return false;
  const mainTmpRaw = path.join(realMainRoot, ".pi", "tmp");
  const mainTmp = realpathNearestExisting(mainTmpRaw) ?? mainTmpRaw;
  return isStrictlyUnder(mainTmp, canonicalTarget);
}

/** Register the opt-in mandatory skill gate on the orchestrator extension API. */
export function registerMandatorySkills(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    log.debug("mandatory_skills_skipped_subagent_child");
    return;
  }

  const loadedRealPaths = new Set<string>();
  const pendingReadCalls = new Map<string, { target: string; cwd: string }>();

  let lastRawCommands: unknown = null;
  let lastCommandsFingerprint: string | null = null;
  let lastLiveSkills: RegisteredSkillInfo[] | undefined = undefined;

  const getLiveSkills = (): RegisteredSkillInfo[] => {
    try {
      if (typeof pi.getCommands !== "function") {
        log.warn("mandatory_skills_commands_unavailable", { reason: "getCommands is not a function" });
        return [];
      }
      const commands = pi.getCommands();
      if (commands === lastRawCommands && lastLiveSkills !== undefined) {
        return lastLiveSkills;
      }
      let fp = "";
      for (const cmd of commands as ReadonlyArray<{
        name?: string;
        source?: string;
        sourceInfo?: { path?: string; scope?: string; origin?: string };
      }>) {
        if (cmd?.source !== "skill") continue;
        fp += `${cmd.name ?? ""}\0${cmd.sourceInfo?.path ?? ""}\0${cmd.sourceInfo?.scope ?? ""}\0${cmd.sourceInfo?.origin ?? ""}\n`;
      }
      if (lastLiveSkills !== undefined && fp === lastCommandsFingerprint) {
        lastRawCommands = commands;
        return lastLiveSkills;
      }
      const skills = skillsFromCommands(commands);
      lastRawCommands = commands;
      lastCommandsFingerprint = fp;
      lastLiveSkills = skills;
      log.debug("mandatory_skills_commands_loaded", { count: skills.length });
      return skills;
    } catch (err) {
      lastRawCommands = null;
      lastCommandsFingerprint = null;
      lastLiveSkills = undefined;
      log.warn("mandatory_skills_commands_failed", { reason: errMsg(err) });
      return [];
    }
  };

  const getMandatorySkills = (): MandatorySkillEntry[] => {
    const skills = getLiveSkills();
    if (skills.length === 0) return [];

    const byRealPath = new Map<string, MandatorySkillEntry>();
    for (const skill of skills) {
      const realPath = realpathNearestExisting(skill.filePath) ?? path.resolve(skill.filePath);
      if (byRealPath.has(realPath)) continue;
      if (!isSkillRequireBeforeWork(realPath)) continue;
      byRealPath.set(realPath, { name: skill.name, filePath: skill.filePath, realPath });
    }
    return [...byRealPath.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  const resetSessionState = (reason: string, invalidateCaches: boolean): void => {
    const previouslyLoaded = loadedRealPaths.size;
    loadedRealPaths.clear();
    pendingReadCalls.clear();
    if (invalidateCaches) {
      lastRawCommands = null;
      lastCommandsFingerprint = null;
      lastLiveSkills = undefined;
      invalidateMandatorySkillsCache();
    }
    if (previouslyLoaded > 0) {
      log.info("mandatory_skills_session_reset", { reason, previouslyLoaded });
    } else {
      log.debug("mandatory_skills_session_reset", { reason, previouslyLoaded });
    }
  };

  pi.on("session_start", (event) => {
    const reason = typeof (event as any)?.reason === "string" && (event as any).reason ? `session_start:${(event as any).reason}` : "session_start";
    resetSessionState(reason, true);
  });
  pi.on("session_compact", () => resetSessionState("session_compact", false));
  pi.on("session_tree", () => resetSessionState("session_tree", false));
  pi.on("session_shutdown", () => resetSessionState("session_shutdown", true));

  pi.on("tool_call", (event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;

    const toolName = String((event as any)?.toolName ?? "");
    if (toolName !== "read" && !WORK_STARTING_TOOLS.has(toolName)) return;

    const mandatory = getMandatorySkills();
    if (mandatory.length === 0) return;

    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();

    if (toolName === "read") {
      const toolCallId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const target = pathFromInput((event as any)?.input);
      if (toolCallId && target) {
        setBounded(pendingReadCalls, toolCallId, { target, cwd }, PENDING_READ_CALLS_MAX);
      }
      return undefined;
    }

    const unread = mandatory.filter((s) => !loadedRealPaths.has(s.realPath));
    if (unread.length === 0) return undefined;

    if (toolName === "write" || toolName === "edit") {
      const target = pathFromInput((event as any)?.input);
      if (target) {
        const canonicalTarget = resolveCanonicalTarget(target, cwd);
        if (toolName === "write" && isUnderProjectTmpDir(canonicalTarget, cwd)) {
          log.debug("mandatory_skill_gate_allowed_tmp_write", { target: canonicalTarget });
          return undefined;
        }
        if (mandatory.some((s) => s.realPath === canonicalTarget)) {
          log.debug("mandatory_skill_gate_allowed_skill_edit", { toolName, target: canonicalTarget });
          return undefined;
        }
      }
    }

    log.info("mandatory_skill_gate_blocked", { toolName, unread: unread.map((s) => s.name) });
    return { block: true, reason: formatMandatorySkillBlockReason(unread) };
  });

  pi.on("tool_result", (event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;

    const toolCallId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
    const pending = toolCallId ? pendingReadCalls.get(toolCallId) : undefined;
    if (toolCallId) pendingReadCalls.delete(toolCallId);

    const toolName = String((event as any)?.toolName ?? "");
    if (toolName !== "read") return;

    if ((event as any)?.isError === true) {
      log.debug("mandatory_skill_read_error_ignored", { toolCallId, target: pending?.target ?? null });
      return;
    }

    const target = pathFromInput((event as any)?.input) ?? pending?.target ?? null;
    if (!target) return;

    const mandatory = getMandatorySkills();
    if (mandatory.length === 0) return;

    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : pending?.cwd || process.cwd();
    const trimmed = target.trim();
    const candidates = [resolveCanonicalTarget(target, cwd)];
    if (trimmed.startsWith("@") && trimmed.length > 1) {
      candidates.push(resolveCanonicalTarget(trimmed.slice(1), cwd));
    }

    const matched = mandatory.find((s) => candidates.includes(s.realPath));
    if (!matched) return;

    loadedRealPaths.add(matched.realPath);
    log.info("mandatory_skill_loaded", { skill: matched.name, realPath: matched.realPath });
  });
}
