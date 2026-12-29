import type { PlanLimits } from "./plan-limits.ts";
import type { DecisionModelRuntimeStats } from "./decision-model.ts";
import type { WsHubRepoState } from "./ws-hub-protocol.ts";
export type { DecisionModelRuntimeStats };

/** Session info shared between pidash-server and pidash-ui. */
export interface SessionInfo {
  sessionId: string;
  pid: number;
  cwd: string;
  branch: string;
  model: string;
  /** Explicit capability of the active Pi model. */
  reasoning?: boolean;
  /**
   * Whether the active model accepts image input. A chat client uses this to
   * warn instead of forwarding an image the model cannot read.
   */
  supportsImages?: boolean;
  startedAt: string;
  lastActivity: number;
  active: boolean;
  sessionFile?: string;
  /** Repo identity (`host/path` of `origin`) and worktrees, reported by the session itself. */
  repo?: WsHubRepoState;
  gitDirty?: boolean;
  gitChanges?: number;
  container?: boolean;
  /** Deterministic rootless Podman container name (e.g. `pi-peer-<project>-<cname>`) when set (#1512). */
  containerName?: string;
  contextWindow?: number;
  thinkingLevel?: string;
  statuspagePort?: number | null;
  statuspageSlug?: string | null;
  /** Activity is distinct from transport streaming and queued browser prompts. */
  activity?: "working" | "waiting_for_input" | "idle";
  activitySequence?: number;
  /** Activity restored when a prompt opened outside the agent lifecycle closes. */
  activityBeforePrompt?: "working" | "waiting_for_input" | "idle";
  /** Transport/response streaming is independent from activity. */
  streaming?: boolean;
  working?: boolean;
  name?: string;
  comsName?: string;
  comsPurpose?: string;
  comsProject?: string;
  /** True when the session runs on a configured remote machine (#1895). */
  remote?: boolean;
  /** Configured remote machine alias when `remote === true` (#1895). */
  machine?: string | null;
  /** Caller's live local Rex terminal block ID (`$REX_BLOCK`) when running inside Rex (#1928; omitted for remote callers). */
  rexBlock?: string | null;
  /** True when the session is a supervised headless COMS RPC peer (localhost-only watch/control). */
  supervisedPeer?: boolean;
  /** True when watching or receiving broadcasts for this session is restricted to localhost clients (e.g. a subagent spawned by a supervised peer) (#1610). */
  localhostOnly?: boolean;
  /** True when the session is a read-only live subagent child (`PI_SUBAGENT_CHILD=1`) (#1610). */
  subagentChild?: boolean;
  /** Specialist agent identifier for a subagent child (`PI_AGENT_NAME`) (#1610). */
  subagentAgent?: string;
  /** Optional display name supplied when spawning a subagent child (`PI_SUBAGENT_NAME`) (#1610). */
  subagentName?: string;
  /** PiDash sessionId of the parent session that spawned this supervised peer (#1527) or subagent child (#1610). */
  parentSessionId?: string;
  /** Normalized main repository root path (resolves worktrees and sandbox peer ancestors to the owning project root) (#1618). */
  projectRoot?: string;
  /** Owning project slug propagated to read-only subagent children (e.g. from `PI_PEER_PROJECT` / `--project`) (#1618). */
  projectSlug?: string;
  /** Number of currently running async subagents spawned by this session (#1509). */
  runningAsyncAgents?: number;
  /** Exact authoritative Trail savings for this parent Pi session. */
  trailTokenSavings?: number;
  /** Linked (non-main) worktree count for this session's repository. */
  worktreeCount?: number;
  /** Number of worktrees in this session's repository with uncommitted changes. */
  worktreeDirtyCount?: number;
  /** True when this session's cwd is inside a linked (non-main) worktree. */
  inLinkedWorktree?: boolean;
  /** True when session AFK mode is active (manual `/afk`, `/afk --local`, or Auto-AFK prompt timeout) (#1540, #1784). */
  afkActive?: boolean;
  /** How AFK mode was activated when `afkActive` is true. */
  afkReason?: "auto" | "manual";
  /** Scope of active AFK mode: `"global"` (shared `~/.pi/afk.json` presence) or `"local"` (`/afk --local`) (#1784). */
  afkScope?: "global" | "local";
  /** Epoch ms timestamp when AFK mode was activated when `afkActive` is true. */
  afkActivatedAt?: number;
  /** Live cumulative session cost in USD matching the TUI footer (`scanSessionUsage`) (#1769). */
  sessionCostUsd?: number;
  /** Cumulative session token and USD cost totals matching the TUI footer (#1769). */
  sessionUsageTotals?: SessionUsageTotals;
  /** Latest assistant turn token usage for instant InfoBar rendering without replay backfill (#1981). */
  tokens?: TokenUsage;
  /** Live decision-model runtime counters for this session (#1857). */
  decisionModelStats?: DecisionModelRuntimeStats;
  /** Limits of the Claude or ChatGPT plan the session uses, set by the hub only; absent for other providers (#2134). */
  planLimits?: PlanLimits;
}

/** Cumulative session token and cost totals shared between TUI footer and PiDash (#1769). */
export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** USD per source: `main`, `tool`, `compaction`, or the kind of a usage record such as `subagent`. Free sources are 0. */
  costBySource?: Record<string, number>;
}

export interface WorktreeDirtyCounts {
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
  total: number;
}

export interface WorktreePeerSummary {
  name: string;
  project: string;
  cwd: string;
  busy: boolean;
  pid: number | null;
  purpose: string;
}

export interface WorktreePrInfo {
  number: number;
  url: string;
}

export interface WorktreeItem {
  id: string;
  path: string;
  relativePath: string;
  label: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  isMain: boolean;
  isCurrent: boolean;
  locked: boolean;
  lockedReason?: string;
  prunable: boolean;
  prunableReason?: string;
  dirty?: WorktreeDirtyCounts;
  dirtyText: string;
  tags: string[];
  peers: WorktreePeerSummary[];
  peersUnverifiedReason?: string;
  pr?: WorktreePrInfo;
  canRemove: boolean;
  /** True when normal removal is blocked only by uncommitted/unknown dirty state and can proceed via `--force`. */
  canForceRemove?: boolean;
  removeBlockedReason?: string;
}

export interface WorktreeOpFailure {
  path: string;
  relativePath: string;
  reason: string;
  needsForce?: boolean;
}

export interface WorktreeListPayload {
  cwd: string;
  repoRoot?: string;
  linkedCount: number;
  dirtyCount: number;
  inLinkedWorktree: boolean;
  worktrees: WorktreeItem[];
  error?: string;
}

export interface WorktreeDetailPayload {
  path: string;
  headSubject: string;
  statusLines: string[];
  truncatedCount: number;
  statusOk: boolean;
  statusError?: string;
  error?: string;
}

export interface WorktreeOpResult {
  op: "prune" | "remove";
  ok: boolean;
  message: string;
  needsForce?: boolean;
  pruned?: string[];
  removedGhosts?: string[];
  skippedGhosts?: string[];
  removed?: string[];
  failed?: WorktreeOpFailure[];
  requestId?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  reasoning?: number;
}

export type MessageRole = "user" | "assistant" | "tool" | "thinking" | "system";

export type CompactCustomType =
  | "async-agent-result"
  | "coms-inbound"
  | "coms-response"
  | "coms-peer-joined"
  | "coms-peer-left";

export interface CompactCustomSummary {
  customType: CompactCustomType;
  icon: string;
  tone: "success" | "error" | "accent" | "warning" | "muted";
  label: string;
  metaText?: string;
  badge?: string;
  separator?: string;
  summary?: string;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  text: string;
  className?: string;
  timestamp?: number;
  meta?: {
    turns?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    contextTokens?: number;
    model?: string;
    startTs?: number;
    endTs?: number;
    cost?: number;
    callId?: string;
    partialOutput?: string;
    compactCustom?: CompactCustomSummary;
    /** An open question that also takes a typed answer. */
    freeText?: boolean;
  };
}

export interface SessionCommandInfo {
  name: string;
  description: string;
}

export interface PendingUiRequestPayload {
  type: "extension_ui_request";
  id: string;
  method: "select" | "confirm" | "input";
  title?: string;
  message?: string;
  options?: string[];
  /** Any text is a valid answer, not only one of `options`. */
  freeText?: boolean;
  timestamp?: number;
  [key: string]: unknown;
}

export interface ToolPartialCursor {
  len: number;
  tail: string;
}

export interface AsyncAgentStreamSnapshot {
  mode: "idle" | "text" | "thinking" | "tool_update" | "block";
  activeToolCallId: string;
  toolPartials: Record<string, ToolPartialCursor>;
}

export interface SessionLiveState {
  think: { id: string; text: string; startTs: number };
  assist: { id: string; text: string };
  tool: { id: string; name: string; startTs: number; callId: string };
  asyncMsgs: Record<string, { msgId: string; text: string; streamState?: AsyncAgentStreamSnapshot }>;
  lastUserText: string;
}

/** Canonical server-side snapshot sent to a browser on watch / reconnect. */
export interface SessionSnapshotPayload {
  type: "session_snapshot";
  sessionId: string;
  messages: ChatMessage[];
  live: SessionLiveState;
  model: string;
  tokens: TokenUsage | null;
  streaming: boolean;
  queuedCount: number;
  streamingBehavior: string | null;
  availableCommands: SessionCommandInfo[];
  pendingUiRequests: PendingUiRequestPayload[];
}
