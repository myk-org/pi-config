/**
 * What was said in the sessions of Podman peers, for dreaming.
 *
 * Only the user's own session dreams, and the session files of a Podman peer are deleted with the peer. So after
 * each turn the peer saves the text of that turn in `.pi/memory/peer-sessions/` of the project, a remote peer
 * through the hub like its other memory changes. The next dream reads these files, then they are deleted.
 */
import { randomUUID } from "node:crypto";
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
/** Where dreaming is off nothing reads the files. */
const MAX_TURNS = 500;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_DREAM_BYTES = 200 * 1024;
/** After this long the dream that reads a file is gone. */
const READING_MS = 30 * 60 * 1000;
/** What a dream reads: when it started, and how many dreams tried. */
const READING_RE = /^reading-(\d+)-(\d+)-\w+\.jsonl$/;
const MAX_TRIES = 2;

const readingName = (startedAt: number, tries: number): string => `reading-${startedAt}-${tries}-${randomUUID().slice(0, 8)}.jsonl`;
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

function namesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
}

/** Each turn is a file of its own that never changes. So nothing is lost when a peer writes while a dream reads. */
export function addPeerSessionText(cwd: string, session: string, text: string, now = Date.now()): boolean {
  if (!text) return false;
  const dir = folder(cwd);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The names start with the time, except for what a dream reads.
  const turns = namesIn(dir).filter((name) => !READING_RE.test(name)).sort();
  const old = turns.filter((name, i) => i < turns.length - MAX_TURNS + 1 || now - Number.parseInt(name, 10) > KEEP_MS);
  deletePeerSessions(old.map((name) => path.join(dir, name)));
  if (old.length > 0) log.info("peer_sessions_dropped", { count: old.length });
  const name = `${now}-${session.replace(/[^\w-]/g, "_").slice(0, 120)}-${randomUUID().slice(0, 8)}.jsonl`;
  fs.writeFileSync(path.join(dir, name), text, { mode: 0o600, flag: "wx" });
  return true;
}

/** Files that no running dream reads, the oldest first. */
export function waitingPeerSessions(cwd: string, now = Date.now()): string[] {
  const dir = folder(cwd);
  return namesIn(dir)
    .filter((name) => {
      const reading = READING_RE.exec(name);
      if (!reading) return true;
      if (now - Number(reading[1]) <= READING_MS) return false;
      if (Number(reading[2]) < MAX_TRIES) return true;
      deletePeerSessions([path.join(dir, name)]);
      return false;
    })
    .sort((a, b) => Number(READING_RE.test(b)) - Number(READING_RE.test(a)) || Number.parseInt(a, 10) - Number.parseInt(b, 10))
    .map((name) => path.join(dir, name));
}

/** Moves what waits into one file for one dream. Undefined when nothing waits. */
export function takePeerSessions(cwd: string, startedAt: number): string | undefined {
  const taken: string[] = [];
  let text = "";
  let tries = 0;
  for (const file of waitingPeerSessions(cwd, startedAt)) {
    let part: string;
    try {
      part = fs.readFileSync(file, "utf8");
    } catch {
      continue; // another session's dream took it
    }
    if (text && Buffer.byteLength(text) + Buffer.byteLength(part) > MAX_DREAM_BYTES) break;
    const name = path.basename(file);
    tries = Math.max(tries, Number(READING_RE.exec(name)?.[2] ?? 0));
    text += READING_RE.test(name) ? part : `${JSON.stringify({ session: name.replace(/^\d+-|-\w+\.jsonl$/g, "") })}\n${part}`;
    taken.push(file);
  }
  if (!text) return undefined;
  const reading = path.join(folder(cwd), readingName(startedAt, tries + 1));
  fs.writeFileSync(reading, text, { mode: 0o600 });
  deletePeerSessions(taken);
  return reading;
}

/** After a dream that failed: the next one reads it at once. Without this it does so after `READING_MS`. */
export function returnPeerSessions(file: string, neverStarted: boolean): void {
  const tries = Number(READING_RE.exec(path.basename(file))?.[2] ?? 1) - (neverStarted ? 1 : 0);
  if (tries >= MAX_TRIES) return deletePeerSessions([file]);
  try {
    fs.renameSync(file, path.join(path.dirname(file), readingName(0, tries)));
  } catch (error) {
    log.warn("peer_sessions_not_returned", { error: String(error).slice(0, 200) });
  }
}

export function deletePeerSessions(files: readonly string[]): void {
  for (const file of files) fs.rmSync(file, { force: true });
}

export function registerPeerSessions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (env.PI_COMS_SUPERVISED_PEER !== "1" || !isInsidePodmanPeerContainer(env)) return;
  pi.on("agent_end", (event, ctx) => {
    try {
      const text = turnText(event.messages);
      if (!text) return;
      const session = `${env.PI_PEER_CNAME || "peer"}-${ctx.sessionManager.getSessionId()}`;
      if (remotePeerTarget(env)) void shareMemoryChange({ op: "session", category: session, text }, { env });
      else addPeerSessionText(ctx.cwd, session, text);
    } catch (error) {
      log.error("peer_session_not_saved", { error: error instanceof Error ? error.stack : String(error) });
    }
  });
}
