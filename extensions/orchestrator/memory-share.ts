/**
 * Memory of a peer on another machine.
 *
 * A local peer writes to the user's memory folders. A remote one has a copy of them, so every change
 * it makes is also sent to the hub, which makes the same change in the memory of the user's machine.
 */
import { postWsHubMemoryChange } from "../coms/coms-registry.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("memory");

const ATTEMPTS = 3;
const RETRY_MS = 2_000;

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
}

export type MemoryChange =
  | { op: "add"; input: SharedMemoryInput }
  | { op: "edit"; category: string; text: string; newText: string; sourceSession?: string; derivedFrom?: string; informs?: string[] }
  | { op: "remove" | "invalidate" | "reinforce"; category: string; text: string };

/** One after the other: an edit must not arrive before the memory it changes. */
let queue: Promise<void> = Promise.resolve();

async function send(change: MemoryChange, post: typeof postWsHubMemoryChange, env: NodeJS.ProcessEnv): Promise<void> {
  const target = { name: env.PI_PEER_CNAME!, project: env.PI_PEER_PROJECT || "default", change };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (await post(target)) return;
    if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, RETRY_MS).unref());
  }
  log.warn("memory_change_not_shared", { op: change.op });
}

/** Does nothing except in a remote peer. The returned promise never fails. */
export function shareMemoryChange(
  change: MemoryChange,
  { env = process.env, post = postWsHubMemoryChange }: { env?: NodeJS.ProcessEnv; post?: typeof postWsHubMemoryChange } = {},
): Promise<void> {
  if (!env.PI_REMOTE_MACHINE || !env.PI_PEER_CNAME) return Promise.resolve();
  queue = queue.then(() => send(change, post, env)).catch((error) => log.warn("memory_change_not_shared", { op: change.op, error: String(error) }));
  return queue;
}
