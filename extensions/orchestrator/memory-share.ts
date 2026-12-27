/**
 * Memory of a peer on another machine.
 *
 * A local peer writes to the user's memory folders. A remote one has a copy of them, so every change
 * it makes is also sent to the hub, which makes the same change in the memory of the user's machine.
 */
import { postWsHubMemoryChange } from "../coms/coms-registry.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("memory");

const RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;

/** The fields of a new memory, without the context of the session that added it. */
export interface SharedMemoryInput {
  text: string;
  category: string;
  pinned?: boolean;
  trigger?: string;
  action?: string;
  verifier?: string;
  scope?: string;
  sourceSession?: string;
  derivedFrom?: string;
  informs?: string[];
  /** The peer's user confirmed that this replaces what it conflicts with. */
  overrideConflicts?: boolean;
}

export type MemoryChange =
  | { op: "add"; input: SharedMemoryInput }
  | { op: "edit"; category: string; text: string; newText: string; sourceSession?: string; derivedFrom?: string; informs?: string[] }
  | { op: "remove" | "invalidate" | "reinforce"; category: string; text: string }
  /** What was said in a turn of the session `category`, for the next dream. */
  | { op: "session"; category: string; text: string };

type Options = { env?: NodeJS.ProcessEnv; post?: typeof postWsHubMemoryChange; wait?: (ms: number) => Promise<unknown> };

/** What the hub knows this session as, when it is a peer on another machine. */
export function remotePeerTarget(env: NodeJS.ProcessEnv): { name: string; project: string } | undefined {
  return env.PI_REMOTE_MACHINE && env.PI_PEER_CNAME ? { name: env.PI_PEER_CNAME, project: env.PI_PEER_PROJECT || "default" } : undefined;
}

/** One after the other: an edit must not arrive before the memory it changes. */
let queue: Promise<void> = Promise.resolve();

/** A hub that cannot be reached, for example while its computer sleeps, gets the change when it is back. */
async function send(change: MemoryChange, { env, post, wait }: Required<Options>): Promise<void> {
  const target = { ...remotePeerTarget(env)!, change };
  for (let delay = RETRY_MS; ; delay = Math.min(delay * 2, MAX_RETRY_MS)) {
    const result = await post(target);
    if (result === "applied") return;
    // The host's memory changed since this peer started, for example the entry is gone or a newer one conflicts.
    if (result === "not-applied") return log.warn("memory_change_not_applied", { op: change.op });
    if (result === "refused") return log.error("memory_change_refused", { op: change.op });
    await wait(delay);
  }
}

/** Does nothing except in a remote peer. The returned promise never fails. */
export function shareMemoryChange(
  change: MemoryChange,
  { env = process.env, post = postWsHubMemoryChange, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()) }: Options = {},
): Promise<void> {
  if (!remotePeerTarget(env)) return Promise.resolve();
  queue = queue.then(() => send(change, { env, post, wait })).catch((error) => log.error("memory_change_not_shared", { op: change.op, error: String(error) }));
  return queue;
}
