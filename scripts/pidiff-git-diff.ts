/**
 * Request validation for pidiff-server.
 * The diffs themselves are read by the Pi session (`extensions/pidiff/diff-ops.ts`).
 */

import { sanitizeCommitRef } from "../extensions/pidiff/diff-ops.ts";
import type { PeerFileContentsData, PeerGitLogEntry, PeerWorktreeInfo } from "../extensions/pidiff/diff-ops.ts";

export type FileContentsData = Omit<PeerFileContentsData, "oldName" | "deferred" | "baseRef" | "headRef">;
export type GitLogEntry = PeerGitLogEntry;
export type WorktreeInfo = PeerWorktreeInfo;

/** Validate and sanitize a `(fromRef, toRef)` pair for `git diff`. */
export function parseCommitRefs(
  fromRef: unknown,
  toRef: unknown,
): { from: string; to: string } | null {
  const from = sanitizeCommitRef(fromRef);
  const to = sanitizeCommitRef(toRef);
  if (!from || !to) return null;
  return { from, to };
}

export interface ResolvedRequestDiffsParams {
  mode: "branch" | "commits";
  refs?: { from: string; to: string };
  rejected?: boolean;
}

/**
 * Parse and validate browser `request-diffs` parameters before invoking git.
 * Returns `rejected: true` when `commits` mode supplies an invalid ref pair.
 */
export function resolveRequestDiffsParams(parsed: {
  mode?: unknown;
  fromRef?: unknown;
  toRef?: unknown;
}): ResolvedRequestDiffsParams {
  const mode: "branch" | "commits" = parsed.mode === "commits" ? "commits" : "branch";
  if (mode !== "commits") return { mode: "branch" };
  if (parsed.fromRef === undefined && parsed.toRef === undefined) {
    return { mode: "commits" };
  }
  const refs = parseCommitRefs(parsed.fromRef, parsed.toRef);
  if (!refs) return { mode: "commits", rejected: true };
  return { mode: "commits", refs };
}
