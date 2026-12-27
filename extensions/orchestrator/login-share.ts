/**
 * Keeps the logins of a remote peer valid. It has no renewal keys (`login-copy.ts`), so shortly before a
 * login ends it gets the new one from the user's machine.
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { fetchWsHubLogins } from "../coms/coms-registry.js";
import {
  isLoginCopy, LOGIN_COPY_FILES, loginExpiry, type LoginCopy, type LoginFile, type LoginRequest, parseLogins, RENEW_BEFORE_MS,
} from "../shared/login-copy.js";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { remotePeerTarget } from "./memory-share.js";

const log = createLogger("login-share");

const CHECK_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;
/** For a hub that may be back at any time, and for a login that has not ended yet. */
const MAX_OFFLINE_RETRY_MS = 60_000;
/** A turn does not wait longer than this for the user's machine. */
const TURN_WAIT_MS = 10_000;

/** Pi locks a login file with a folder next to the real file while it writes. `change` returns undefined to keep it. */
function changeLoginFile(filePath: string, change: (text: string) => string | undefined): void {
  const lock = `${fs.realpathSync(filePath)}.lock`;
  fs.mkdirSync(lock); // fails while Pi has it; the next check tries again
  try {
    const next = change(fs.readFileSync(filePath, "utf8"));
    if (next !== undefined) fs.writeFileSync(filePath, next, { mode: 0o600 });
  } finally {
    fs.rmdirSync(lock);
  }
}

export interface LoginShareDeps {
  env?: NodeJS.ProcessEnv;
  read?: (file: LoginFile) => string | undefined;
  change?: (file: LoginFile, change: (text: string) => string | undefined) => void;
  fetch?: typeof fetchWsHubLogins;
  now?: () => number;
}

export interface LoginShare {
  /** Never fails. */
  check: () => Promise<void>;
  /** False while the hub gives no answer: then a turn must not wait for it. */
  reachable: () => boolean;
}

/** Undefined everywhere except in a remote peer. */
export function createLoginShare({
  env = process.env,
  read = (file) => {
    try {
      return fs.readFileSync(path.join(resolvePiAgentDir(), file), "utf8");
    } catch {
      return undefined;
    }
  },
  change = (file, fn) => changeLoginFile(path.join(resolvePiAgentDir(), file), fn),
  fetch = fetchWsHubLogins,
  now = Date.now,
}: LoginShareDeps = {}): LoginShare | undefined {
  const target = remotePeerTarget(env);
  if (!target) return undefined;
  /** Logins that the user's machine could not renew, for example because the user signed out there. */
  const retries = new Map<string, { at: number; delay: number }>();
  let running: Promise<void> | undefined;
  let reachable = true;
  /** Counts from the start of the check, a little short, so that the next check is not just too early. */
  const wait = (id: string, started: number, max = MAX_RETRY_MS): void => {
    const delay = Math.min((retries.get(id)?.delay ?? CHECK_MS / 2) * 2, max);
    retries.set(id, { at: started + delay - 1_000, delay });
  };

  const due = (): LoginRequest[] =>
    LOGIN_COPY_FILES.flatMap((file) =>
      Object.entries(parseLogins(read(file))).flatMap(([key, entry]) => {
        const expires = loginExpiry(file, entry);
        if (expires === undefined || !isLoginCopy(file, entry) || expires - now() >= RENEW_BEFORE_MS[file]) return [];
        return (retries.get(`${file} ${key}`)?.at ?? 0) <= now() ? [{ file, key, expires }] : [];
      }));

  const save = (logins: readonly LoginCopy[]): void => {
    for (const file of LOGIN_COPY_FILES) {
      const own = logins.filter((login) => login.file === file);
      if (own.length === 0) continue;
      change(file, (text) => {
        const data = JSON.parse(text) as Record<string, any>;
        for (const { key, entry } of own) {
          // The user may have signed in on this machine meanwhile.
          if (data[key] && isLoginCopy(file, data[key])) data[key] = entry;
        }
        return `${JSON.stringify(data, null, 2)}\n`;
      });
    }
  };

  const check = async (): Promise<void> => {
    const requests = due();
    if (requests.length === 0) return;
    const started = now();
    const logins = await fetch({ ...target, logins: requests });
    reachable = logins !== "unreachable";
    if (logins === "refused" || logins === "unreachable") {
      log.warn("no_logins_from_hub", { reason: logins, count: requests.length });
      for (const { file, key } of requests) wait(`${file} ${key}`, started, reachable ? MAX_RETRY_MS : MAX_OFFLINE_RETRY_MS);
      return;
    }
    save(logins);
    for (const { file, key, expires } of requests) {
      const id = `${file} ${key}`;
      if (logins.some((login) => login.file === file && login.key === key)) {
        retries.delete(id);
        log.info("login_renewed", { file, key });
        continue;
      }
      // Some logins can be renewed only in their last minutes, so it keeps asking until the end.
      wait(id, started, expires > now() ? MAX_OFFLINE_RETRY_MS : MAX_RETRY_MS);
      log.warn("login_not_renewed", { file, key });
    }
  };

  return {
    reachable: () => reachable,
    check: () => (running ??= check()
      .catch((error) => log.warn("login_check_failed", { error: error?.code ?? String(error) }))
      .finally(() => { running = undefined; })),
  };
}

export function registerLoginShare(pi: ExtensionAPI): void {
  // A subagent uses the files of the peer that started it.
  const share = process.env.PI_SUBAGENT_CHILD === "1" ? undefined : createLoginShare();
  if (!share) return;
  const { check, reachable } = share;
  let timer: NodeJS.Timeout | undefined;
  pi.on("session_start", () => {
    clearInterval(timer);
    timer = setInterval(check, CHECK_MS);
    timer.unref();
    void check();
  });
  pi.on("before_agent_start", async () => {
    if (!reachable()) return;
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([check(), new Promise((resolve) => { limit = setTimeout(resolve, TURN_WAIT_MS); })]);
    clearTimeout(limit);
  });
  pi.on("session_shutdown", () => clearInterval(timer));
}
