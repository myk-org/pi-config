export type DiffMode = "branch" | "commits";

export interface FileDiffData {
  name: string;
  /** Name before a rename. */
  oldName?: string;
  oldContents: string;
  newContents: string;
  status: "added" | "modified" | "deleted" | "renamed";
  area: "staged" | "unstaged" | "committed";
  contentUnavailable?: boolean;
  unavailableReason?: "oversized" | "symlink" | "unavailable";
}

export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  date: string;
}

export interface DiffData {
  mode: DiffMode;
  files: FileDiffData[];
  branch: string;
  fromRef?: string;
  toRef?: string;
}

export interface Worktree {
  path: string;
  canonicalPath?: string;
  branch: string;
  head: string;
  isMain: boolean;
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
  remote?: boolean;
  machine?: string | null;
}

export interface PiSession {
  sessionId: string;
  cwd: string;
  canonicalPath?: string;
  branch: string;
  repo: string;
  worktrees: Worktree[];
  sandbox?: "podman";
  containerName?: string;
  peerName?: string;
  remote?: boolean;
  machine?: string | null;
  remoteAttachCommand?: string | null;
}

export interface ReviewCommentReply {
  author: string;
  body: string;
  timestamp?: string;
}

export interface ReviewComment {
  file: string;
  line: number;
  side: "old" | "new";
  body: string;
  branch?: string;
  worktreePath?: string;
  replies?: ReviewCommentReply[];
  resolved?: boolean;
}

export interface OpenCommentForm {
  file: string;
  side: "deletions" | "additions";
  lineNumber: number;
}
