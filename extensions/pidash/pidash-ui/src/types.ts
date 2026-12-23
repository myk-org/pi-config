import type {
  ChatMessage,
  CompactCustomSummary,
  CompactCustomType,
  MessageRole,
  PendingUiRequestPayload,
  SessionCommandInfo,
  SessionInfo,
  SessionLiveState,
  SessionSnapshotPayload,
  SessionUsageTotals,
  TokenUsage,
  WorktreeDetailPayload,
  WorktreeDirtyCounts,
  WorktreeItem,
  WorktreeListPayload,
  WorktreeOpFailure,
  WorktreeOpResult,
  WorktreePeerSummary,
  WorktreePrInfo,
} from "../../../shared/types.ts";
export type {
  ChatMessage,
  CompactCustomSummary,
  CompactCustomType,
  MessageRole,
  PendingUiRequestPayload,
  SessionCommandInfo,
  SessionInfo,
  SessionLiveState,
  SessionSnapshotPayload,
  SessionUsageTotals,
  TokenUsage,
  WorktreeDetailPayload,
  WorktreeDirtyCounts,
  WorktreeItem,
  WorktreeListPayload,
  WorktreeOpFailure,
  WorktreeOpResult,
  WorktreePeerSummary,
  WorktreePrInfo,
};

export interface PiEvent {
  type: string;
  message?: any;
  behavior?: string;
  id?: string;
  method?: string;
  title?: string;
  options?: string[];
  sessions?: any[];
  session?: SessionInfo;
  models?: any[];
  timestamp?: number;
  assistantMessageEvent?: {
    type: string;
    delta?: string;
  };
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, any>;
  result?: {
    content?: Array<{ type: string; text?: string; mimeType?: string; [key: string]: unknown }>;
    details?: {
      mode?: string;
      fullOutputError?: string;
      results?: Array<{
        agent?: string;
        usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number; contextTokens?: number; turns?: number };
        model?: string;
        exitCode?: number;
      }>;
    };
  };
  isError?: boolean;
  // session_notification / watch_denied fields
  sessionId?: string;
  cwd?: string;
  reason?: string;
  isSubagent?: boolean;
  agentName?: string;
  resultText?: string;
  isTestEvent?: boolean;
  testPassed?: boolean;
  partialResult?: { content?: Array<{ type: string; text?: string; mimeType?: string; [key: string]: unknown }> };
  // session_snapshot fields
  messages?: ChatMessage[];
  live?: SessionLiveState;
  model?: string;
  tokens?: TokenUsage | null;
  streaming?: boolean;
  queuedCount?: number;
  streamingBehavior?: string | null;
  availableCommands?: SessionCommandInfo[];
  pendingUiRequests?: PendingUiRequestPayload[];
}

export interface NotificationPreferences {
  turnComplete: boolean;
  agentComplete: boolean;
  testResults: boolean;
  sessionError: boolean;
  toolComplete: boolean;
  inputNeeded: boolean;
}

// ── #968 parity surfaces ──────────────────────────────────────────

export interface TaskItem {
  id: string;
  subject: string;
  description?: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  assignee?: "llm" | "user";
  blockedBy?: string[];
  completedBy?: "llm" | "user";
  completionNote?: string;
  activeForm?: string;
  createdBy?: { origin?: string };
  statusHistory?: Record<string, string>;
}

export interface PeerSandboxResources {
  cpus: number;
  memory: string;
  pidsLimit: number;
}

export interface ComsPeer {
  name: string;
  project?: string;
  purpose?: string;
  provider?: string | null;
  model?: string;
  requestedProvider?: string | null;
  requestedModel?: string | null;
  cwd?: string;
  busy: boolean;
  queueDepth: number;
  contextUsedPct: number;
  tasksSummary?: string | null;
  workload?: { agents: number; tasks: number; crons: number } | null;
  container?: string | null;
  sandbox?: "podman" | "off";
  resources?: PeerSandboxResources | null;
  supervised?: boolean;
  remote?: boolean;
  machine?: string | null;
  attachCommand?: string | null;
}

export type RexReleaseChannel = "stable" | "preview" | "snapshot";

export type RexUserActionReason =
  | "version_mismatch"
  | "local_outdated"
  | "active_peers"
  | "sudo_password_required"
  | "unsupported_platform"
  | "manual_restart_required"
  | "version_still_mismatched"
  | "restart_failed"
  | (string & {});

export interface RexUserAction {
  title: string;
  reason: RexUserActionReason;
  summary: string;
  steps: string[];
  command: string;
}

export interface RemoteMachineRexStatusSummary {
  ok: boolean;
  target: string;
  localOk: boolean;
  remoteOk: boolean | null;
  missing: "none" | "local" | "remote" | "both";
  localVersion: string | null;
  remoteVersion: string | null;
  apiRev: number | null;
  localApiRev?: number | null;
  localSupportedApiMin?: number | null;
  localSupportedApiMax?: number | null;
  error: string | null;
  versionMismatch?: boolean;
  localNormalizedVersion?: string | null;
  remoteNormalizedVersion?: string | null;
  channel?: RexReleaseChannel;
  userAction?: RexUserAction | null;
}

export type RexSyncReason =
  | "up_to_date"
  | "synced"
  | "local_outdated"
  | "active_peers"
  | "manual_restart_required"
  | "sudo_password_required"
  | "unsupported_platform"
  | "local_rex_missing"
  | "remote_rex_unreachable"
  | "upgrade_failed"
  | "version_still_mismatched"
  | "restart_failed"
  | (string & {});

export interface RemoteMachineRexSyncResult {
  ok: boolean;
  alias: string;
  target: string;
  status: "up_to_date" | "synced" | "restart_required" | "user_action_required" | "failed";
  reason: RexSyncReason;
  localVersion: string | null;
  remoteVersionBefore: string | null;
  remoteVersionAfter: string | null;
  channel: RexReleaseChannel;
  installKind?: string;
  restarted: boolean;
  activePeers?: string[];
  userAction?: RexUserAction | null;
  error?: string | null;
  rexStatus?: RemoteMachineRexStatusSummary | null;
  durationMs: number;
}

export interface RemoteMachineLivePeer {
  name: string;
  project: string;
  container: string | null;
  rexBlockId: string | null;
  attachCommand: string;
  attachMode: "rex_split" | "rex_window" | "rex_remote";
  scrollbackTail?: string | null;
  exitStatus?: { running: boolean; lastExit: number | null; pid: number | null } | null;
}

export interface RemoteMachineImageStatus {
  targetImage: string | null;
  imagePresent: boolean | null;
  remoteImages?: string[];
  syncState: "idle" | "syncing" | "ready" | "missing" | "error";
  syncMethod?: "already_present" | "remote_build" | null;
  lastCheckedAt?: string | null;
  lastSyncedAt?: string | null;
  error?: string | null;
}

export type PeerPlacementPreference = "local" | "remote";

export interface PoolCapacitySide {
  active: number;
  max: number;
}

export interface PeerPoolCapacitySummary {
  local: PoolCapacitySide;
  remote: PoolCapacitySide;
  total: PoolCapacitySide;
  placementPreference: PeerPlacementPreference;
}

export interface DiscoveredRexHostSummary {
  label: string;
  alias: string;
  host: string;
  port: number;
  user: string;
  endpoints: string[];
  source: string | null;
  managedBy: string | null;
  addedFrom: string | null;
  from: string | null;
  alreadyConfigured: boolean;
  matchedAlias: string | null;
  importable: boolean;
  reason: string | null;
}

export interface RexDiscoverySummary {
  ok: boolean;
  hosts: DiscoveredRexHostSummary[];
  importableCount: number;
  usedFallback?: boolean;
  error?: string | null;
}

export interface RemoteMachineSummary {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  backend: "podman";
  rexTarget?: string;
  rexInstallCommand?: string;
  rexCommand?: string;
  rexStatus?: RemoteMachineRexStatusSummary | null;
  rexImported?: boolean;
  maxPeersConfirmed?: boolean;
  versionMismatch?: boolean;
  channel?: RexReleaseChannel;
  userAction?: RexUserAction | null;
  maxPeers: number;
  enabled: boolean;
  hasToken: boolean;
  verifySourceIp?: boolean;
  createdAt: string;
  activePeers: number;
  livePeers?: RemoteMachineLivePeer[];
  imageStatus?: RemoteMachineImageStatus;
}

export interface ComsQueueItem {
  id: string;
  msg_id: string;
  sender_name: string;
  prompt: string;
  status: "processing" | "pending";
  receivedAt?: number;
}

export interface MemoryLintSummary {
  totalInput: number;
  kept: number;
  expired: number;
  stale: number;
  deduped: number;
  lastRunAt: string;
}

export interface MemoryProvenanceSummary {
  verifiedQuotes: number;
  unverifiedQuotes: number;
  withSourceSession: number;
}

export interface MemoryDecisionModelTelemetry {
  contradictionVerifications: number;
  contradictionsDetected: number;
  standingRejections: number;
  blockedInjectionWrites: number;
  skippedTrivialDreams: number;
  filteredNoiseProcedures: number;
  promotionClassifications: number;
}

export interface MemoryDecisionModelSummary {
  enabled: boolean;
  provider: string;
  modelId: string;
  telemetry?: MemoryDecisionModelTelemetry;
}

export interface PendingOptimizationItem {
  id: string;
  text: string;
  targetFile?: string | null;
  measuredWaste?: string | null;
  suggestion?: string | null;
  evidenceCount?: number | null;
  reason: string;
  created: string;
}

export interface MemoryStatus {
  topics: Array<{ name: string; entryCount: number; hotness: number; newestEntry: string }>;
  usagePct: number | null;
  report: string;
  lint?: MemoryLintSummary | null;
  provenance?: MemoryProvenanceSummary | null;
  decisionModel?: MemoryDecisionModelSummary | null;
  pendingOptimizations?: PendingOptimizationItem[];
  pendingOptimizationCount?: number;
  error?: string;
}

export interface McpServerInfo {
  name?: string;
  server?: string;
  status?: string;
  state?: string;
  tools?: number | Array<{ name: string }>;
  error?: string;
  [key: string]: unknown;
}

export interface SettingsKey {
  key: string;
  description: string;
  type: string;
  env?: string;
  default: unknown;
  group: string;
  enum?: string[];
  min?: number;
  max?: number;
  allow_zero?: boolean;
  globalOnly?: boolean;
  stored: unknown;
  effective?: unknown;
  source?: "P" | "G" | "P+G" | "E" | "D";
}

export interface HostResources {
  cpus: number;
  totalMemoryGb: number;
}

export interface SettingsModelOption {
  id: string;
  provider: string;
  name?: string;
}

export interface SettingsData {
  scope: "project" | "global";
  keys: SettingsKey[];
  hostResources?: HostResources;
  availableProviders?: string[];
  availableModels?: SettingsModelOption[];
  availableDecisionProviders?: string[];
  availableDecisionModels?: SettingsModelOption[];
  error?: string;
}
