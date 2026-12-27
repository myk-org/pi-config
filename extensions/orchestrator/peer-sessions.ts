/**
 * What was said in the sessions of Podman peers, for dreaming.
 *
 * Only the user's own session dreams, and the session files of a Podman peer are deleted with the peer. So after
 * each turn the peer adds the text of that turn to `.pi/memory/peer-sessions/` of the project, a remote peer
 * through the hub like its other memory changes. The next dream reads these files, then they are deleted.
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createLogger } from "../shared/logger.js";
import { remotePeerTarget, shareMemoryChange } from "./memory-share.js";
import { isInsidePodmanPeerContainer } from "./state-db.js";
import { getProjectMemoryDir } from "./utils.js";

const log = createLogger("dreaming");

const MAX_TEXT_CHARS = 4_000;
/** The hub accepts 32 KB per request. */
const MAX_TURN_BYTES = 28_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_DREAM = 10;
/** Where dreaming is off nothing reads the files. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** After this long the dream that took a file is gone. */
const CLAIM_MS = 30 * 60 * 1000;
const CLAIMED_RE = /^reading-(\d+)-(.+)$/;

const folder = (cwd: string): string => path.join(getProjectMemoryDir(cwd), "peer-sessions");

function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => String(block.text ?? "")).join("\n").trim();
}

/** One JSON line per message with text. Tool calls and results stay out: dreaming needs decisions, not output. */
export function turnText(messages: readonly unknown[], now = Date.now()): string {
  const lines = messages.flatMap((message: any) => {
    const text = message?.role === "user" || message?.role === "assistant" ? textOf(message.content) : "";
    return text ? [`${JSON.stringify({ role: message.role, text: text.slice(0, MAX_TEXT_CHARS), at: new Date(now).toISOString() })}\n`] : [];
  });
  let size = 0;
  // The end of a long turn has its outcome.
  const kept = lines.reverse().filter((line) => (size += Buffer.byteLength(JSON.stringify(line))) <= MAX_TURN_BYTES).reverse();
  return kept.join("");
}

export function addPeerSessionText(cwd: string, session: string, text: string, now = Date.now()): boolean {
  if (!text) return false;
  const dir = folder(cwd);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (now - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now) > KEEP_MS) fs.rmSync(file, { force: true });
  }
  const file = path.join(dir, `${session.replace(/[^\w-]/g, "_").slice(0, 120)}.jsonl`);
  if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) + text.length > MAX_FILE_BYTES) return false;
  fs.appendFileSync(file, text, { mode: 0o600 });
  return true;
}

/** Files that no running dream has, the oldest first. */
export function waitingPeerSessions(cwd: string, now = Date.now()): string[] {
  const dir = folder(cwd);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".jsonl") && now - Number(CLAIMED_RE.exec(name)?.[1] ?? 0) > CLAIM_MS)
    .map((name) => ({ file: path.join(dir, name), at: fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => a.at - b.at)
    .map(({ file }) => file);
}

/** Renames the files for one dream, so that a peer that is still running starts a new one. */
export function claimPeerSessions(cwd: string, startedAt: number): string[] {
  return waitingPeerSessions(cwd, startedAt).slice(0, MAX_FILES_PER_DREAM).flatMap((file) => {
    const name = path.basename(file);
    const claimed = path.join(path.dirname(file), `reading-${startedAt}-${CLAIMED_RE.exec(name)?.[2] ?? name}`);
    try {
      fs.renameSync(file, claimed);
      return [claimed];
    } catch {
      return []; // another session's dream took it
    }
  });
}

/** Keeps a file that got more text after `readAt`. */
export function deletePeerSessions(files: readonly string[], readAt = Infinity): void {
  for (const file of files) {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) <= readAt) fs.rmSync(file, { force: true });
  }
}

export function registerPeerSessions(pi: ExtensionAPI): void {
  if (process.env.PI_COMS_SUPERVISED_PEER !== "1" || !isInsidePodmanPeerContainer()) return;
  pi.on("agent_end", (event, ctx) => {
    try {
      const text = turnText(event.messages);
      if (!text) return;
      const session = `${process.env.PI_PEER_CNAME || "peer"}-${ctx.sessionManager.getSessionId()}`;
      if (remotePeerTarget(process.env)) void shareMemoryChange({ op: "session", category: session, text });
      else addPeerSessionText(ctx.cwd, session, text);
    } catch (error) {
      log.warn("peer_session_not_saved", { error: String(error).slice(0, 200) });
    }
  });
}
