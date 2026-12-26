/**
 * Session validation & self-healing — startup tool checks, Pi version floor,
 * automatic copy-on-write sanitization of malformed assistant content and
 * interrupted tool calls (`context` hook + `session_start` diagnostics), and `/repair`.
 */

import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setUvAvailable, isUvAvailable } from "./bash-policy.js";
import { checkMinPiVersion, formatMinPiVersionError } from "../shared/pi-version.js";
export { formatMinPiVersionError };
import { createLogger, type Logger } from "../shared/logger.js";
import { resolveBinary } from "../shared/resolve-binary.js";

const execFileAsync = promisify(execFile);
const log = createLogger("session-validation");

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const REDACTED_THINKING_PLACEHOLDER = "[Reasoning redacted]";
export const INTERRUPTED_TOOL_RESULT_TEXT = "Error: session interrupted \u2014 tool call did not complete";

export interface SanitizeAssistantContentResult<T = AgentMessage> {
  message: T;
  changed: boolean;
  droppedItems: number;
  repairedTextParts: number;
  repairedThinkingParts: number;
}

export interface InterruptedToolCall {
  assistantIndex: number;
  callId: string;
  toolName: string;
}

export interface RepairInterruptedToolCallsOptions {
  timestamp?: number;
}

export interface RepairInterruptedToolCallsResult {
  messages: AgentMessage[];
  changed: boolean;
  repairedCalls: InterruptedToolCall[];
}

export interface SelfHealSessionMessagesResult {
  messages: AgentMessage[];
  changed: boolean;
  sanitizedAssistants: number;
  droppedItems: number;
  repairedTextParts: number;
  repairedThinkingParts: number;
  repairedToolCalls: InterruptedToolCall[];
}

export interface RepairSessionJsonlOptions {
  nowIso?: string;
  nowMs?: number;
  idGen?: () => string;
}

export interface RepairSessionJsonlResult {
  changed: boolean;
  empty: boolean;
  repairedToolCalls: InterruptedToolCall[];
  sanitizedAssistants: number;
  content: string;
}

/**
 * Pure copy-on-write sanitizer for a single assistant message's `content` array.
 * Repairs null/non-object items, non-string `text` parts (`""`), and non-string
 * `thinking` parts (converting redacted thinking with `thinkingSignature` to
 * `"[Reasoning redacted]"` or dropping malformed empty thinking parts).
 */
export function sanitizeAssistantMessageContent<T = AgentMessage>(
  message: T,
): SanitizeAssistantContentResult<T> {
  const msg = message as any;
  if (!msg || typeof msg !== "object" || msg.role !== "assistant") {
    return {
      message,
      changed: false,
      droppedItems: 0,
      repairedTextParts: 0,
      repairedThinkingParts: 0,
    };
  }

  if (!Array.isArray(msg.content)) {
    if (typeof msg.content === "string") {
      const nextContent = msg.content.length > 0 ? [{ type: "text", text: msg.content }] : [];
      return {
        message: { ...msg, content: nextContent } as T,
        changed: true,
        droppedItems: 0,
        repairedTextParts: nextContent.length,
        repairedThinkingParts: 0,
      };
    }
    return {
      message: { ...msg, content: [] } as T,
      changed: true,
      droppedItems: msg.content == null ? 0 : 1,
      repairedTextParts: 0,
      repairedThinkingParts: 0,
    };
  }

  let changed = false;
  let droppedItems = 0;
  let repairedTextParts = 0;
  let repairedThinkingParts = 0;
  const nextContent: any[] = [];

  for (let i = 0; i < msg.content.length; i++) {
    const item = msg.content[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      droppedItems++;
      changed = true;
      continue;
    }
    if (typeof item.type !== "string" || item.type.length === 0) {
      droppedItems++;
      changed = true;
      continue;
    }

    if (item.type === "text") {
      if (typeof item.text !== "string") {
        nextContent.push({ ...item, text: "" });
        repairedTextParts++;
        changed = true;
      } else {
        nextContent.push(item);
      }
      continue;
    }

    if (item.type === "thinking") {
      if (typeof item.thinking !== "string") {
        const hasSignature =
          typeof item.thinkingSignature === "string" && item.thinkingSignature.trim().length > 0;
        if (item.redacted === true && hasSignature) {
          // Redacted thinking with opaque encrypted payload: keep redacted=true so adapters
          // emit `redacted_thinking` instead of a modified signed `thinking` block.
          nextContent.push({ ...item, thinking: REDACTED_THINKING_PLACEHOLDER, redacted: true });
          repairedThinkingParts++;
          changed = true;
        } else if ((item.thinking === undefined || item.thinking === null) && hasSignature) {
          // Signed omitted-thinking block (e.g. Anthropic omitted thinking or OpenAI Responses
          // reasoning item): restore empty string without altering the signed representation.
          nextContent.push({ ...item, thinking: "" });
          repairedThinkingParts++;
          changed = true;
        } else {
          // Never forward placeholder text alongside an original thinkingSignature; drop
          // malformed non-string thinking parts that cannot be safely replayed.
          droppedItems++;
          changed = true;
        }
      } else {
        nextContent.push(item);
      }
      continue;
    }

    nextContent.push(item);
  }

  if (!changed) {
    return {
      message,
      changed: false,
      droppedItems: 0,
      repairedTextParts: 0,
      repairedThinkingParts: 0,
    };
  }

  return {
    message: { ...msg, content: nextContent } as T,
    changed: true,
    droppedItems,
    repairedTextParts,
    repairedThinkingParts,
  };
}

/**
 * Find dangling `toolCall` blocks in `messages` that lack a matching `toolResult`.
 * Shared by automatic context self-healing, session-start diagnostics, and `/repair`.
 */
export function findInterruptedToolCalls(
  messages: readonly (AgentMessage | undefined | null)[],
): InterruptedToolCall[] {
  const toolResultIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as any;
    if (msg && typeof msg === "object" && msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
      toolResultIds.add(msg.toolCallId);
    }
  }

  const interrupted: InterruptedToolCall[] = [];
  const seenCallIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as any;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    // pi-ai's transformMessages drops aborted/errored assistant messages before sending to the
    // provider, so synthesizing toolResult messages for them would create orphaned tool_results.
    if (msg.stopReason === "aborted" || msg.stopReason === "error") continue;
    for (let j = 0; j < msg.content.length; j++) {
      const item = msg.content[j];
      if (!item || typeof item !== "object" || item.type !== "toolCall") continue;
      if (typeof item.id !== "string" || !item.id) continue;
      if (toolResultIds.has(item.id) || seenCallIds.has(item.id)) continue;
      seenCallIds.add(item.id);
      const toolName =
        (typeof item.toolName === "string" && item.toolName) ||
        (typeof item.name === "string" && item.name) ||
        "unknown";
      interrupted.push({ assistantIndex: i, callId: item.id, toolName });
    }
  }

  return interrupted;
}

/** Build a synthetic error `toolResult` message for an interrupted tool call. */
export function createInterruptedToolResultMessage(
  callId: string,
  toolName: string,
  timestamp = Date.now(),
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
    isError: true,
    timestamp,
  };
}

function getAssistantToolCallIds(msg: any): Set<string> {
  const ids = new Set<string>();
  if (msg && typeof msg === "object" && msg.role === "assistant" && Array.isArray(msg.content)) {
    for (const item of msg.content) {
      if (item && typeof item === "object" && item.type === "toolCall" && typeof item.id === "string" && item.id) {
        ids.add(item.id);
      }
    }
  }
  return ids;
}

/**
 * Pure copy-on-write repair that closes dangling `toolCall` entries by inserting
 * synthetic error `toolResult` messages right after each affected assistant
 * message's existing `toolResult` run.
 */
export function repairInterruptedToolCalls(
  messages: readonly AgentMessage[],
  options: RepairInterruptedToolCallsOptions = {},
): RepairInterruptedToolCallsResult {
  const interrupted = findInterruptedToolCalls(messages);
  if (interrupted.length === 0) {
    return {
      messages: messages as AgentMessage[],
      changed: false,
      repairedCalls: [],
    };
  }

  const byAssistantIndex = new Map<number, InterruptedToolCall[]>();
  for (const call of interrupted) {
    let group = byAssistantIndex.get(call.assistantIndex);
    if (!group) {
      group = [];
      byAssistantIndex.set(call.assistantIndex, group);
    }
    group.push(call);
  }

  const timestamp = options.timestamp ?? Date.now();
  const nextMessages: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    nextMessages.push(messages[i]);
    const calls = byAssistantIndex.get(i);
    if (!calls) continue;
    // Keep already-completed sibling tool results contiguous before synthetic errors.
    const ownCallIds = getAssistantToolCallIds(messages[i]);
    while (
      i + 1 < messages.length &&
      (messages[i + 1] as any)?.role === "toolResult" &&
      ownCallIds.has((messages[i + 1] as any).toolCallId)
    ) {
      i++;
      nextMessages.push(messages[i]);
    }
    for (const call of calls) {
      nextMessages.push(createInterruptedToolResultMessage(call.callId, call.toolName, timestamp));
    }
  }

  return {
    messages: nextMessages,
    changed: true,
    repairedCalls: interrupted,
  };
}

/**
 * Combined copy-on-write session self-healing pass for provider-bound context:
 * sanitizes malformed assistant content blocks and closes interrupted tool calls.
 */
export function selfHealSessionMessages(
  messages: readonly AgentMessage[],
  options: RepairInterruptedToolCallsOptions = {},
): SelfHealSessionMessagesResult {
  let sanitizedAssistants = 0;
  let droppedItems = 0;
  let repairedTextParts = 0;
  let repairedThinkingParts = 0;
  let sanitizedArray: AgentMessage[] | null = null;

  for (let i = 0; i < messages.length; i++) {
    const res = sanitizeAssistantMessageContent(messages[i]);
    if (res.changed) {
      if (!sanitizedArray) sanitizedArray = messages.slice();
      sanitizedArray[i] = res.message;
      sanitizedAssistants++;
      droppedItems += res.droppedItems;
      repairedTextParts += res.repairedTextParts;
      repairedThinkingParts += res.repairedThinkingParts;
    }
  }

  const afterSanitize: readonly AgentMessage[] = sanitizedArray ?? messages;
  const repaired = repairInterruptedToolCalls(afterSanitize, options);
  const changed = sanitizedAssistants > 0 || repaired.changed;

  return {
    messages: changed ? repaired.messages : (messages as AgentMessage[]),
    changed,
    sanitizedAssistants,
    droppedItems,
    repairedTextParts,
    repairedThinkingParts,
    repairedToolCalls: repaired.repairedCalls,
  };
}

/**
 * Pure JSONL repair helper used by `/repair`: walks the active branch, reuses
 * `findInterruptedToolCalls` and `sanitizeAssistantMessageContent`, and returns
 * rewritten JSONL content with synthetic `toolResult` entries and re-parenting.
 */
export function repairSessionJsonl(
  raw: string,
  options: RepairSessionJsonlOptions = {},
): RepairSessionJsonlResult {
  const lines = raw.split("\n").filter((l) => l.trim());

  const entries: any[] = [];
  const byId = new Map<string, any>();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && entry.id) {
        entries.push(entry);
        byId.set(entry.id, entry);
      }
    } catch { /* skip malformed lines */ }
  }

  const leaf = entries[entries.length - 1];
  if (!leaf) {
    return {
      changed: false,
      empty: true,
      repairedToolCalls: [],
      sanitizedAssistants: 0,
      content: raw,
    };
  }

  // Walk active branch (leaf to root) with cycle protection.
  const branch: any[] = [];
  const visited = new Set<string>();
  let cur = leaf;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    branch.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  branch.reverse();

  const branchMessages = branch.map((entry) => entry.message);
  const interrupted = findInterruptedToolCalls(branchMessages);

  const sanitizedById = new Map<string, any>();
  for (const entry of branch) {
    if (!entry.message) continue;
    const sanitized = sanitizeAssistantMessageContent(entry.message);
    if (sanitized.changed) {
      sanitizedById.set(entry.id, sanitized.message);
    }
  }

  if (interrupted.length === 0 && sanitizedById.size === 0) {
    return {
      changed: false,
      empty: false,
      repairedToolCalls: [],
      sanitizedAssistants: 0,
      content: raw,
    };
  }

  // Group orphans by assistant index and locate insertion point after any
  // contiguous completed sibling toolResults on the active branch.
  const orphanGroups = new Map<number, InterruptedToolCall[]>();
  for (const call of interrupted) {
    let group = orphanGroups.get(call.assistantIndex);
    if (!group) {
      group = [];
      orphanGroups.set(call.assistantIndex, group);
    }
    group.push(call);
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = options.nowMs ?? Date.now();
  const idGen = options.idGen ?? (() => crypto.randomBytes(4).toString("hex"));

  const reparentMap = new Map<string, string>();
  const syntheticsByParent = new Map<string, any[]>();

  for (const [assistantIndex, calls] of orphanGroups) {
    const ownCallIds = getAssistantToolCallIds(branch[assistantIndex]?.message);
    let insertIdx = assistantIndex;
    while (
      insertIdx + 1 < branch.length &&
      branch[insertIdx + 1]?.message?.role === "toolResult" &&
      ownCallIds.has(branch[insertIdx + 1].message.toolCallId)
    ) {
      insertIdx++;
    }
    const insertParentId: string = branch[insertIdx].id;
    const nextBranchEntryId: string | null = insertIdx + 1 < branch.length ? branch[insertIdx + 1].id : null;

    const synthetics: any[] = [];
    let prevId = insertParentId;
    for (const call of calls) {
      const synId = idGen();
      synthetics.push({
        type: "message",
        id: synId,
        parentId: prevId,
        timestamp: nowIso,
        message: createInterruptedToolResultMessage(call.callId, call.toolName, nowMs),
      });
      prevId = synId;
    }
    syntheticsByParent.set(insertParentId, synthetics);
    if (nextBranchEntryId) {
      reparentMap.set(nextBranchEntryId, prevId);
    }
  }

  const repairedLines: string[] = [];
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      repairedLines.push(line);
      continue;
    }

    const needsReparent = Boolean(entry?.id && reparentMap.has(entry.id));
    const sanitizedMsg = entry?.id ? sanitizedById.get(entry.id) : undefined;
    if (needsReparent || sanitizedMsg) {
      if (needsReparent) entry.parentId = reparentMap.get(entry.id);
      if (sanitizedMsg) entry.message = sanitizedMsg;
      repairedLines.push(JSON.stringify(entry));
    } else {
      repairedLines.push(line);
    }

    if (entry?.id && syntheticsByParent.has(entry.id)) {
      for (const syn of syntheticsByParent.get(entry.id)!) {
        repairedLines.push(JSON.stringify(syn));
      }
    }
  }

  return {
    changed: true,
    empty: false,
    repairedToolCalls: interrupted,
    sanitizedAssistants: sanitizedById.size,
    content: repairedLines.join("\n") + "\n",
  };
}

/** Check whether a CLI command is available on PATH (in-process lookup, zero shell spawns). */
function hasCmd(cmd: string): boolean {
  return resolveBinary(cmd) !== null;
}

/** Register the /repair command — fixes orphaned tool calls and malformed assistant messages in session files. */
function registerRepairCommand(pi: ExtensionAPI, log: Logger): void {
  pi.registerCommand("repair", {
    description: "Repair session — fix orphaned tool calls and malformed assistant messages that break API requests",
    handler: async (_args, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !fs.existsSync(sessionFile)) {
        ctx.ui.notify("No session file found", "warning");
        return;
      }

      const raw = fs.readFileSync(sessionFile, "utf-8");
      const repaired = repairSessionJsonl(raw);

      if (repaired.empty) {
        ctx.ui.notify("Session file is empty", "warning");
        return;
      }

      if (!repaired.changed) {
        ctx.ui.notify("Session is clean \u2014 no orphaned tool calls or malformed assistant messages found", "info");
        return;
      }

      fs.writeFileSync(sessionFile, repaired.content);

      const summaryParts: string[] = [];
      if (repaired.repairedToolCalls.length > 0) {
        const count = repaired.repairedToolCalls.length;
        const details = repaired.repairedToolCalls.map((c) => `  \u2022 ${c.toolName} (${c.callId})`).join("\n");
        summaryParts.push(`Repaired ${count} orphaned tool call${count > 1 ? "s" : ""}:\n${details}`);
      }
      if (repaired.sanitizedAssistants > 0) {
        const count = repaired.sanitizedAssistants;
        summaryParts.push(`Sanitized ${count} malformed assistant message${count > 1 ? "s" : ""}`);
      }

      log.info("session_file_repaired", {
        sessionFile,
        repairedToolCalls: repaired.repairedToolCalls.length,
        sanitizedAssistants: repaired.sanitizedAssistants,
      });

      ctx.ui.notify(
        `\ud83d\udd27 ${summaryParts.join("\n")}\nReloading session...`,
        "info",
      );

      // Force session re-read — switchSession to the same file rebuilds the tree
      await ctx.switchSession(sessionFile);
    },
  });
}

/** Check for required/optional CLI tools and notify the user. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function checkSessionTools(ctx: any): Promise<void> {
  // ── uv install suggestion (availability already set in session_start) ──
  if (!isUvAvailable()) {
    ctx.ui.notify(
      "⚡ uv is not installed. Install it for better Python support and auto-fix for python/pip commands:\n" +
      "  • macOS/Linux: curl -LsSf https://astral.sh/uv/install.sh | sh\n" +
      "  • Windows: powershell -ExecutionPolicy ByPass -c \"irm https://astral.sh/uv/install.ps1 | iex\"\n" +
      "  • Docs: https://docs.astral.sh/uv/",
      "warning",
    );
  }

  const missing: string[] = [];
  const optional: string[] = [];

  // Optional
  if (!hasCmd("gh"))
    optional.push("gh — GitHub CLI. Install: https://cli.github.com/");

  // Check agent-browser skill
  const agentBrowserPaths = [
    path.join(process.env.HOME || "", ".agents", "skills", "agent-browser", "SKILL.md"),
    path.join(process.env.HOME || "", ".pi", "agent", "skills", "agent-browser", "SKILL.md"),
  ];
  if (!agentBrowserPaths.some((p) => fs.existsSync(p))) {
    optional.push(
      "agent-browser skill — browser automation. Install: npx skills add vercel-labs/agent-browser@agent-browser -g -y",
    );
  }

  // Check prek only if .pre-commit-config.yaml exists
  try {
    if (
      fs.existsSync(path.join(ctx.cwd, ".pre-commit-config.yaml")) &&
      !hasCmd("prek")
    ) {
      optional.push(
        "prek — pre-commit wrapper (.pre-commit-config.yaml detected). Install: https://github.com/j178/prek",
      );
    }
  } catch (error) {
    log.warn("tool detection failed", { cwd: ctx.cwd, operation: "checkSessionTools", error: error instanceof Error ? error.message : String(error) });
  }

  if (missing.length > 0 || optional.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0)
      parts.push(
        `⚠️ CRITICAL missing:\n${missing.map((m) => `  • ${m}`).join("\n")}`,
      );
    if (optional.length > 0)
      parts.push(
        `Optional missing:\n${optional.map((m) => `  • ${m}`).join("\n")}`,
      );
    ctx.ui.notify(
      parts.join("\n\n"),
      missing.length > 0 ? "warning" : "info",
    );
  }
}

export function findPackageVersion(startDir = MODULE_DIR): string | null {
  let searchDir = startDir;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(searchDir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf-8"));
        if (pkg.name === "pi-orchestrator-config" && pkg.version) return pkg.version;
      } catch (error) {
        log.warn("package manifest read or parse failed", { path: candidate, operation: "findPackageVersion", error: error instanceof Error ? error.message : String(error) });
      }
    }
    searchDir = path.dirname(searchDir);
  }
  return null;
}

/** Check for pi-config version upgrades and show changelog notification. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkUpgradeChangelog(ctx: any): Promise<void> {
  log.debug("checking upgrade changelog", { operation: "checkUpgradeChangelog" });
  try {
    const currentVersion = findPackageVersion();
    if (currentVersion) {
      const versionFile = path.join(
        process.env.HOME || "",
        ".pi",
        "pi-config-last-version",
      );
      let lastVersion: string | null = null;
      try {
        lastVersion = fs.readFileSync(versionFile, "utf-8").trim();
      } catch (error) {
        log.debug("last version read failed", { path: versionFile, operation: "read", error: error instanceof Error ? error.message : String(error) });
      }

      if (!lastVersion) {
        // First run — just record the version, no notification
        try {
          fs.mkdirSync(path.dirname(versionFile), { recursive: true });
          fs.writeFileSync(versionFile, currentVersion, "utf-8");
        } catch (error) {
          log.warn("version file write failed", { path: versionFile, operation: "initial-write", error: error instanceof Error ? error.message : String(error) });
        }
      } else if (lastVersion !== currentVersion && hasCmd("gh")) {
        // Version changed — fetch release notes (5s timeout, no shell)
        const tag = `pi-orchestrator-config@${currentVersion}`;
        const releaseUrl = `https://github.com/myk-org/pi-config/releases/tag/${tag}`;
        let notified = false;
        try {
          const { stdout } = await execFileAsync(
            "gh",
            ["release", "view", "--repo", "myk-org/pi-config", tag, "--json", "body", "--jq", ".body"],
            { timeout: 5000, encoding: "utf-8" },
          );
          const body = stdout.trim();
          if (body) {
            const maxLen = 1500;
            const truncated = body.length > maxLen
              ? body.slice(0, maxLen) + `\n\n... [See full notes](${releaseUrl})`
              : body;
            ctx.ui.notify(
              `🚀 pi-config updated: ${lastVersion} → ${currentVersion}\n\n${truncated}`,
              "info",
            );
            notified = true;
          }
        } catch (error) {
          // A version without a release has no notes later either; asking again at every start helps nobody.
          if (/release not found/i.test(String((error as { stderr?: unknown }).stderr ?? ""))) notified = true;
          log.warn("release notes fetch failed", { tag, operation: "fetch", error: error instanceof Error ? error.message : String(error) });
        }
        // Only update the version file when this is settled, so failed attempts retry on the next session.
        if (notified) {
          try {
            fs.mkdirSync(path.dirname(versionFile), { recursive: true });
            fs.writeFileSync(versionFile, currentVersion, "utf-8");
          } catch (error) {
            log.warn("version file write failed", { path: versionFile, operation: "post-notify-write", error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
    }
  } catch (error) {
    log.warn("upgrade changelog check failed", { operation: "checkUpgradeChangelog", error: error instanceof Error ? error.message : String(error) });
  }
}

export interface SessionValidationOptions {
  checkPiVersion?: typeof checkMinPiVersion;
  log?: Logger;
}

export function registerSessionValidation(
  pi: ExtensionAPI,
  options: SessionValidationOptions = {},
): void {
  const logger = options.log ?? log;
  registerRepairCommand(pi, logger);
  const checkPiVersion = options.checkPiVersion ?? checkMinPiVersion;

  // Copy-on-write self-healing before every provider request: repairs malformed
  // assistant content blocks and closes interrupted tool calls (#1577).
  pi.on("context", (event) => {
    const messages = event?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;

    const healed = selfHealSessionMessages(messages);
    if (!healed.changed) return undefined;

    logger.warn("session_self_healed_context", {
      sanitizedAssistants: healed.sanitizedAssistants,
      droppedItems: healed.droppedItems,
      repairedTextParts: healed.repairedTextParts,
      repairedThinkingParts: healed.repairedThinkingParts,
      repairedToolCalls: healed.repairedToolCalls.map((c) => ({ callId: c.callId, toolName: c.toolName })),
    });
    return { messages: healed.messages };
  });

  pi.on("session_start", async (event, ctx) => {
    // Always check uv availability — even in headless mode.
    // Enforcement depends on this being set correctly.
    try {
      const uvInstalled = hasCmd("uv");
      setUvAvailable(uvInstalled);
    } catch (error) {
      logger.warn("uv availability check failed", { operation: "session_start", error: error instanceof Error ? error.message : String(error) });
    }

    // Enforce minimum Pi version in both interactive and headless modes (no pre-floor compat mode).
    const versionCheck = checkPiVersion();
    if (!versionCheck.ok) {
      const errorMessage = formatMinPiVersionError(versionCheck);
      logger.error("pi_version_below_floor", {
        installed: versionCheck.installed,
        required: versionCheck.required,
        hasUI: ctx.hasUI,
      });
      if (ctx.hasUI) {
        ctx.ui.notify(errorMessage, "error");
        return;
      }
      throw new Error(errorMessage);
    }

    // Inspect active branch on resume/reload/startup/fork for interrupted tool calls
    // or malformed assistant content so structured diagnostics are logged immediately
    // (the `context` hook self-heals them transparently on the next provider request).
    try {
      const branch = ctx?.sessionManager?.getBranch?.();
      if (Array.isArray(branch) && branch.length > 0) {
        const branchMessages: AgentMessage[] = [];
        for (const entry of branch) {
          if (entry && typeof entry === "object" && (entry as any).message) {
            branchMessages.push((entry as any).message);
          }
        }
        if (branchMessages.length > 0) {
          const healed = selfHealSessionMessages(branchMessages);
          if (healed.changed) {
            logger.warn("session_start_self_heal_detected", {
              reason: (event as any)?.reason ?? "unknown",
              sanitizedAssistants: healed.sanitizedAssistants,
              droppedItems: healed.droppedItems,
              repairedTextParts: healed.repairedTextParts,
              repairedThinkingParts: healed.repairedThinkingParts,
              interruptedToolCalls: healed.repairedToolCalls.map((c) => ({ callId: c.callId, toolName: c.toolName })),
            });
          }
        }
      }
    } catch (error) {
      logger.warn("session_start_self_heal_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (!ctx.hasUI) return;

    await checkSessionTools(ctx);

    // ── Upgrade changelog ──────────────────────────────────────────────
    await checkUpgradeChangelog(ctx);
  });
}
