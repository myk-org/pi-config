import type { SessionInfo } from "@/types";
import { createLogger } from "./create-logger.ts";

const log = createLogger("pidash-ux");

export const PINNED_SESSIONS_STORAGE_KEY = "pidash-pinned-sessions";
export const ARCHIVED_SESSIONS_STORAGE_KEY = "pidash-archived-sessions";
export const MAX_PERSISTED_SESSION_IDS = 200;
/** Bounded settling window (ms) during which a provisional inactive `?peer=` match upgrades if an active match arrives. */
export const DEEP_LINK_INACTIVE_PEER_SETTLE_MS = 5_000;

export interface SidebarFlags {
  pinned: Set<string>;
  archived: Set<string>;
}

export interface PidashDeepLinkTarget {
  session?: string;
  peer?: string;
  project?: string;
  worktree?: string;
}

/**
 * Parse `?session=<sessionId>` and/or `?peer=<comsName>&project=<comsProject>`
 * URL deep-link parameters, or `?worktree=<folder>` from the other two pages. Returns `null` when none of
 * `session`, `peer` and `worktree` is set.
 */
export function parsePidashDeepLink(search?: string | null): PidashDeepLinkTarget | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    const session = params.get("session")?.trim() || undefined;
    const peer = params.get("peer")?.trim() || undefined;
    const project = params.get("project")?.trim() || undefined;
    const worktree = params.get("worktree")?.trim() || undefined;
    if (!session && !peer && !worktree) return null;
    const target: PidashDeepLinkTarget = {};
    if (session) target.session = session;
    if (peer) target.peer = peer;
    if (project) target.project = project;
    if (worktree) target.worktree = worktree;
    return target;
  } catch (err) {
    log.warn("failed to parse pidash deep-link query params", { error: String(err) });
    return null;
  }
}

/**
 * Resolve a parsed URL deep-link target against the current PiDash sessions list.
 * Priority:
 * 1. Exact `sessionId === target.session`
 * 2. `comsName === target.peer` (when `target.project` is provided, requires exact
 *    `comsProject === target.project`), preferring `active: true` over inactive
 * 3. `cwd` equal to `target.worktree`, else inside it, preferring `active: true`
 * 4. `null` when no match exists
 */
export function matchDeepLinkSession(
  sessions: readonly SessionInfo[],
  target: PidashDeepLinkTarget | null | undefined,
): SessionInfo | null {
  if (!target || sessions.length === 0) return null;
  if (target.session) {
    const exact = sessions.find((s) => s.sessionId === target.session);
    if (exact) return exact;
  }
  if (target.peer) {
    const peerMatches = sessions.filter((s) => s.comsName?.trim() === target.peer);
    if (peerMatches.length === 0) return null;
    const candidates = target.project
      ? peerMatches.filter((s) => s.comsProject?.trim() === target.project)
      : peerMatches;
    if (candidates.length === 0) return null;
    return candidates.find((s) => s.active) ?? candidates[0];
  }
  if (target.worktree) {
    const folder = normalizeProjectPath(target.worktree);
    const here = sessions.filter((s) => s.subagentChild !== true && `${normalizeProjectPath(s.cwd)}/`.startsWith(`${folder}/`));
    const exact = here.filter((s) => normalizeProjectPath(s.cwd) === folder);
    return exact.find((s) => s.active) ?? here.find((s) => s.active) ?? exact[0] ?? here[0] ?? null;
  }
  return null;
}

/**
 * True when a deep-link match is definitive (exact `sessionId` match, or an `active` peer match).
 * Inactive `?peer=` matches stay provisional for a bounded settling window so a late-arriving
 * active peer with the same name/project can still take precedence.
 */
export function isDefinitiveDeepLinkMatch(
  matched: Pick<SessionInfo, "sessionId" | "active">,
  target: PidashDeepLinkTarget,
): boolean {
  if (target.session && matched.sessionId === target.session) return true;
  return matched.active === true;
}

function normalizeProjectPath(cwd: string | undefined | null): string {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/[\\/]+$/, "");
  return stripped || trimmed;
}

function extractCwdFromSessionId(sessionId: string | undefined | null): string {
  const trimmed = (sessionId ?? "").trim();
  if (!trimmed) return "";
  const match = /^\d+:(.+)$/.exec(trimmed);
  return match ? match[1].trim() : "";
}

function stripWorktreePathSuffix(normalizedPath: string): string {
  const idx = normalizedPath.search(/[\\/]\.worktrees(?:[\\/]|$)/);
  return idx > 0 ? normalizedPath.slice(0, idx) : normalizedPath;
}

function extractSandboxContainerName(cwd: string | undefined | null): string {
  const normalized = normalizeProjectPath(cwd);
  if (!normalized) return "";
  const match = /(?:^|[\\/])sandboxes[\\/](pi-peer-[^\\/]+)(?:[\\/]|$)/i.exec(normalized);
  return match ? match[1].toLowerCase() : "";
}

function cwdBasename(cwd: string | undefined | null): string {
  const cleaned = normalizeProjectPath(cwd);
  if (!cleaned) return "";
  return cleaned.split(/[\\/]/).pop() || cleaned;
}

/** Derive the default COMS project slug from a session's cwd (mirrors `ownProject()` in `coms-wrapper.ts`). */
export function deriveComsProjectFromCwd(cwd: string | undefined | null): string {
  const cleaned = (cwd ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
}

function sessionSortLabel(
  session: Pick<SessionInfo, "sessionId" | "name" | "cwd" | "model" | "comsName" | "supervisedPeer" | "subagentChild" | "subagentAgent" | "subagentName">,
): string {
  if (session.subagentChild || session.supervisedPeer) {
    const label = sessionRowDisplayLabel(session);
    if (label && label !== "—") return label;
  }
  const name = session.name?.trim();
  if (name) return name;
  const project = cwdBasename(session.cwd);
  return project || session.model?.trim() || session.sessionId;
}

function normalizeLabelToken(value: string | undefined | null): string {
  return (value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * Primary sidebar row label for a session.
 * - For `subagentChild: true`, prefers `subagentName || subagentAgent` (#1610).
 * - Prefers `comsName` whenever `preferComsName` is true OR `session.supervisedPeer` is true
 *   (unless explicitly overridden with `preferComsName: false`) and the session title is empty
 *   or merely repeats the model name (e.g. "Gemini 4 Neon"), so supervised peers remain
 *   distinguishable across nested rows, Pinned, Archived, and project peer groups (#1481, #1527).
 */
export function sessionRowDisplayLabel(
  session: Pick<SessionInfo, "name" | "model" | "comsName" | "supervisedPeer" | "subagentChild" | "subagentAgent" | "subagentName">,
  opts: { preferComsName?: boolean } = {},
): string {
  if (session.subagentChild) {
    const subName = session.subagentName?.trim() || "";
    const subAgent = session.subagentAgent?.trim() || "";
    return subName || subAgent || session.name?.trim() || session.model?.trim() || "subagent";
  }
  const name = session.name?.trim() || "";
  const model = session.model?.trim() || "";
  const comsName = session.comsName?.trim() || "";
  const shouldPreferComsName = opts.preferComsName ?? Boolean(session.supervisedPeer);
  if (shouldPreferComsName && comsName) {
    if (!name || (model && normalizeLabelToken(name) === normalizeLabelToken(model))) {
      return comsName;
    }
  }
  return name || model || "—";
}

/** Keep at most the most recent `max` entries in insertion order. */
export function capSessionIdSet(ids: ReadonlySet<string>, max = MAX_PERSISTED_SESSION_IDS): Set<string> {
  if (max <= 0) return new Set();
  const list = [...ids];
  return new Set(list.length > max ? list.slice(-max) : list);
}

/** The open Pis that can start a new session. Subagents and supervised peers belong to another session. */
export function newSessionTargets(sessions: readonly SessionInfo[]): SessionInfo[] {
  return sessions.filter((s) => s.active && s.subagentChild !== true && s.supervisedPeer !== true);
}

/** True when an active session is blocked on user input (ask_user / bridged prompt). */
export function isSessionWaitingForInput(
  session: Pick<SessionInfo, "sessionId" | "active" | "activity">,
  extraAttentionIds?: ReadonlySet<string>,
): boolean {
  if (!session.active) return false;
  return session.activity === "waiting_for_input" || Boolean(extraAttentionIds?.has(session.sessionId));
}

/** Format `document.title` for the active watched session (or `"pidash"` when none selected). */
export function formatDocumentTitle(
  session: Pick<SessionInfo, "sessionId" | "name" | "cwd" | "model" | "active" | "activity" | "comsName" | "supervisedPeer" | "subagentChild" | "subagentAgent" | "subagentName"> | null | undefined,
  hasPendingPrompt = false,
): string {
  if (!session) return "PiDash";
  if (session.subagentChild) {
    const subLabel = sessionRowDisplayLabel(session);
    return `⚡ ${subLabel} — PiDash`;
  }
  const label = session.name?.trim()
    || (session.supervisedPeer && session.comsName?.trim())
    || (session.cwd || "").replace(/\/+$/, "").split("/").pop()
    || session.cwd?.trim()
    || session.model?.trim()
    || "";
  if (!label) return "PiDash";
  const waiting = Boolean(session.active && (session.activity === "waiting_for_input" || hasPendingPrompt));
  return `${waiting ? "[!] " : ""}${label} — PiDash`;
}

function readSessionIdSet(key: string, max = MAX_PERSISTED_SESSION_IDS): { ids: Set<string>; ok: boolean } {
  if (typeof localStorage === "undefined") return { ids: new Set(), ok: false };
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return { ids: new Set(), ok: true };
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      log.warn("persisted session id set is not an array", { key });
      return { ids: new Set(), ok: false };
    }
    const valid = parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
    return { ids: capSessionIdSet(new Set(valid), max), ok: true };
  } catch (err) {
    log.warn("failed to load persisted session id set", { key, error: String(err) });
    return { ids: new Set(), ok: false };
  }
}

function writeSessionIdSet(
  key: string,
  ids: ReadonlySet<string>,
  max = MAX_PERSISTED_SESSION_IDS,
): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const capped = capSessionIdSet(ids, max);
    localStorage.setItem(key, JSON.stringify([...capped]));
    return true;
  } catch (err) {
    log.warn("failed to save persisted session id set", { key, error: String(err) });
    return false;
  }
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function persistSidebarFlagsAtomic(base: SidebarFlags, next: SidebarFlags): boolean {
  const pinnedChanged = !setsEqual(base.pinned, next.pinned);
  const archivedChanged = !setsEqual(base.archived, next.archived);
  if (!pinnedChanged && !archivedChanged) return true;
  if (pinnedChanged && !writeSessionIdSet(PINNED_SESSIONS_STORAGE_KEY, next.pinned)) {
    return false;
  }
  if (archivedChanged && !writeSessionIdSet(ARCHIVED_SESSIONS_STORAGE_KEY, next.archived)) {
    if (pinnedChanged) {
      // Roll back the first write so storage is not left half-persisted.
      writeSessionIdSet(PINNED_SESSIONS_STORAGE_KEY, base.pinned);
    }
    return false;
  }
  return true;
}

export function loadPersistedSidebarFlagsDetailed(): { flags: SidebarFlags; ok: boolean } {
  const pinned = readSessionIdSet(PINNED_SESSIONS_STORAGE_KEY);
  const archived = readSessionIdSet(ARCHIVED_SESSIONS_STORAGE_KEY);
  return {
    flags: { pinned: pinned.ids, archived: archived.ids },
    ok: pinned.ok && archived.ok,
  };
}

/** Toggle pin state; pinning an archived session also unarchives it. */
export function togglePinnedSession(
  pinned: ReadonlySet<string>,
  archived: ReadonlySet<string>,
  sessionId: string,
  max = MAX_PERSISTED_SESSION_IDS,
): { pinned: Set<string>; archived: Set<string>; isPinned: boolean } {
  const nextPinned = new Set(pinned);
  const nextArchived = new Set(archived);
  if (nextPinned.has(sessionId)) {
    nextPinned.delete(sessionId);
    return { pinned: capSessionIdSet(nextPinned, max), archived: capSessionIdSet(nextArchived, max), isPinned: false };
  }
  nextPinned.delete(sessionId);
  nextPinned.add(sessionId);
  nextArchived.delete(sessionId);
  return { pinned: capSessionIdSet(nextPinned, max), archived: capSessionIdSet(nextArchived, max), isPinned: true };
}

/** Toggle archive state; archiving a pinned session also unpins it. */
export function toggleArchivedSession(
  pinned: ReadonlySet<string>,
  archived: ReadonlySet<string>,
  sessionId: string,
  max = MAX_PERSISTED_SESSION_IDS,
): { pinned: Set<string>; archived: Set<string>; isArchived: boolean } {
  const nextPinned = new Set(pinned);
  const nextArchived = new Set(archived);
  if (nextArchived.has(sessionId)) {
    nextArchived.delete(sessionId);
    return { pinned: capSessionIdSet(nextPinned, max), archived: capSessionIdSet(nextArchived, max), isArchived: false };
  }
  nextArchived.delete(sessionId);
  nextArchived.add(sessionId);
  nextPinned.delete(sessionId);
  return { pinned: capSessionIdSet(nextPinned, max), archived: capSessionIdSet(nextArchived, max), isArchived: true };
}

/** Remove a session from the archived set (used when sending a message/command). */
export function unarchiveSessionId(
  archived: ReadonlySet<string>,
  sessionId: string,
): { archived: Set<string>; changed: boolean } {
  if (!archived.has(sessionId)) {
    return { archived: archived instanceof Set ? archived : new Set(archived), changed: false };
  }
  const next = new Set(archived);
  next.delete(sessionId);
  return { archived: next, changed: true };
}

/** Read latest storage before toggling pin so concurrent tabs do not clobber each other. */
export function reconcileAndTogglePin(
  fallback: SidebarFlags,
  sessionId: string,
  useStorage = true,
): { pinned: Set<string>; archived: Set<string>; isPinned: boolean; persisted: boolean } {
  const loaded = useStorage ? loadPersistedSidebarFlagsDetailed() : { flags: fallback, ok: false };
  const base = loaded.ok ? loaded.flags : fallback;
  const next = togglePinnedSession(base.pinned, base.archived, sessionId);
  const persisted = useStorage && loaded.ok
    ? persistSidebarFlagsAtomic(base, { pinned: next.pinned, archived: next.archived })
    : false;
  return { ...next, persisted };
}

/** Read latest storage before toggling archive so concurrent tabs do not clobber each other. */
export function reconcileAndToggleArchive(
  fallback: SidebarFlags,
  sessionId: string,
  useStorage = true,
): { pinned: Set<string>; archived: Set<string>; isArchived: boolean; persisted: boolean } {
  const loaded = useStorage ? loadPersistedSidebarFlagsDetailed() : { flags: fallback, ok: false };
  const base = loaded.ok ? loaded.flags : fallback;
  const next = toggleArchivedSession(base.pinned, base.archived, sessionId);
  const persisted = useStorage && loaded.ok
    ? persistSidebarFlagsAtomic(base, { pinned: next.pinned, archived: next.archived })
    : false;
  return { ...next, persisted };
}

/** Read latest storage before auto-unarchiving on send; writes only if the session was archived. */
export function reconcileAndUnarchive(
  fallback: SidebarFlags,
  sessionId: string,
  useStorage = true,
): { pinned: Set<string>; archived: Set<string>; changed: boolean; persisted: boolean } {
  const loaded = useStorage ? loadPersistedSidebarFlagsDetailed() : { flags: fallback, ok: false };
  const base = loaded.ok ? loaded.flags : fallback;
  const { archived, changed } = unarchiveSessionId(base.archived, sessionId);
  const persisted = !changed
    ? loaded.ok
    : (useStorage && loaded.ok ? writeSessionIdSet(ARCHIVED_SESSIONS_STORAGE_KEY, archived) : false);
  return { pinned: base.pinned, archived, changed, persisted };
}

export interface SidebarSessionNode {
  session: SessionInfo;
  children: SessionInfo[];
}

export interface SidebarProjectGroup {
  /** Distinct canonical project-path identity (normalized cwd) so same-named folders never collide (#1527). */
  id: string;
  name: string;
  cwd: string;
  /** Interactive sessions in this project folder, each with directly nested same-project supervised peers. */
  nodes: SidebarSessionNode[];
  /** Same-project supervised peers matched by `comsProject` or via a pinned/archived owner in this project. */
  projectPeers: SessionInfo[];
  /** Live subagent children matched to this project folder when their spawning parent session is absent (#1610). */
  projectSubagents: SessionInfo[];
  /** Flat visual order of all sessions in this group (each parent followed by its subagents/peers, then `projectPeers`). */
  sessions: SessionInfo[];
}

export interface SidebarSessionPartitions {
  pinned: SessionInfo[];
  groups: SidebarProjectGroup[];
  archived: SessionInfo[];
  /** Live subagent children grouped by their spawning `parentSessionId` (Main LLM or Supervised Peer) (#1610). */
  subagentsByParent: Map<string, SessionInfo[]>;
  /** Live subagent children whose parent session and project folder are both absent (#1610). */
  orphanSubagents: SessionInfo[];
}

function peerBelongsToParentProject(
  peer: Pick<SessionInfo, "comsProject">,
  parent: Pick<SessionInfo, "cwd">,
): boolean {
  const peerProject = peer.comsProject?.trim();
  if (!peerProject) return true;
  if (peerProject === deriveComsProjectFromCwd(parent.cwd)) return true;
  if (peerProject === cwdBasename(parent.cwd)) return true;
  return false;
}

function peerProjectGroupLabel(comsProject: string): string {
  const segments = comsProject.split("__").filter(Boolean);
  return segments.pop() || comsProject;
}

function projectRootMatchesComsProject(
  normalizedRoot: string,
  comsProject: string | undefined,
): boolean {
  const slug = comsProject?.trim();
  if (!slug) return true;
  return slug === deriveComsProjectFromCwd(normalizedRoot) || slug === cwdBasename(normalizedRoot);
}

/**
 * Partition sessions into sidebar buckets without duplicating local peers or waiting-for-input sessions (#1527, #1653):
 * - `pinned`: non-archived pinned sessions.
 * - `groups`: distinct project folders (keyed by canonical project path or COMS project slug) containing
 *   interactive sessions with supervised peers nested directly under their spawning `parentSessionId`,
 *   or under their owning project group (`projectRoot` / `comsProject` / `cwd` basename) when the parent
 *   is absent, pinned, or archived. Never emits a separate Coms or unattached section.
 * - `archived`: all archived sessions (for the collapsible Archived footer section).
 */
export function partitionSidebarSessions(
  sessions: readonly SessionInfo[],
  opts: {
    pinnedIds: ReadonlySet<string>;
    archivedIds: ReadonlySet<string>;
  },
): SidebarSessionPartitions {
  const pinned: SessionInfo[] = [];
  const regularInteractive: SessionInfo[] = [];
  const regularSupervised: SessionInfo[] = [];
  const regularSubagents: SessionInfo[] = [];
  const archived: SessionInfo[] = [];

  for (const s of sessions) {
    // Subagent children are ephemeral read-only attachments: never archived, never pinned,
    // never registered as top-level interactive owners or project roots (#1610).
    if (s.subagentChild === true) {
      regularSubagents.push(s);
    } else if (opts.archivedIds.has(s.sessionId)) {
      archived.push(s);
    } else if (opts.pinnedIds.has(s.sessionId)) {
      pinned.push(s);
    } else if (s.supervisedPeer === true) {
      regularSupervised.push(s);
    } else {
      regularInteractive.push(s);
    }
  }

  const sortByActiveThenLabel = (a: SessionInfo, b: SessionInfo) => {
    const activeDiff = (b.active ? 1 : 0) - (a.active ? 1 : 0);
    if (activeDiff !== 0) return activeDiff;
    return sessionSortLabel(a).localeCompare(sessionSortLabel(b));
  };

  pinned.sort(sortByActiveThenLabel);
  archived.sort(sortByActiveThenLabel);

  // Build distinct project groups keyed by canonical project path so two projects sharing
  // a folder basename (e.g. `/work/alice/app` vs `/work/bob/app`) stay separate owners.
  const groups: SidebarProjectGroup[] = [];
  const groupByProjectKey = new Map<string, SidebarProjectGroup>();
  const ensureProjectGroup = (projectKey: string, name: string, cwd: string): SidebarProjectGroup => {
    let group = groupByProjectKey.get(projectKey);
    if (!group) {
      group = { id: projectKey, name, cwd, nodes: [], projectPeers: [], projectSubagents: [], sessions: [] };
      groupByProjectKey.set(projectKey, group);
      groups.push(group);
    }
    return group;
  };

  for (const s of regularInteractive) {
    const projectKey = normalizeProjectPath(s.cwd) || s.sessionId;
    const name = cwdBasename(s.cwd) || s.cwd;
    const group = ensureProjectGroup(projectKey, name, s.cwd);
    group.nodes.push({ session: s, children: [] });
  }
  for (const group of groups) {
    group.nodes.sort((a, b) => (b.session.active ? 1 : 0) - (a.session.active ? 1 : 0));
  }

  // Index ALL interactive sessions (regular, pinned, and archived) as valid local-project owners
  // using strictly cwd-derived identity (never an interactive session's cross-project comsProject).
  interface LocalProjectOwner {
    session: SessionInfo;
    projectKey: string;
    name: string;
    cwd: string;
    regularNode?: SidebarSessionNode;
  }
  interface LocalProjectMeta {
    projectKey: string;
    name: string;
    cwd: string;
    projectRoot?: string;
  }

  const ownerBySessionId = new Map<string, LocalProjectOwner>();
  const projectByDerivedSlug = new Map<string, LocalProjectMeta>();
  const projectsByRootSlug = new Map<string, Map<string, LocalProjectMeta>>();
  const projectsByBasename = new Map<string, Map<string, LocalProjectMeta>>();
  const localProjectsByKey = new Map<string, LocalProjectMeta>();

  const registerProjectMeta = (meta: LocalProjectMeta, explicitSlug?: string) => {
    const existingMeta = localProjectsByKey.get(meta.projectKey);
    const target = existingMeta ?? meta;
    if (!target.projectRoot && meta.projectRoot) target.projectRoot = meta.projectRoot;
    localProjectsByKey.set(meta.projectKey, target);

    const exactSlug = deriveComsProjectFromCwd(target.cwd);
    if (exactSlug && !projectByDerivedSlug.has(exactSlug)) {
      projectByDerivedSlug.set(exactSlug, target);
    }
    // Only register explicit COMS slugs in the 1:1 derived-slug map when they are full
    // non-basename slugs (or the group itself has no filesystem path); basename-style
    // slugs stay in `projectsByBasename` so distinct roots sharing a folder name stay separate.
    if (
      explicitSlug &&
      (explicitSlug !== target.name || target.projectKey === explicitSlug) &&
      !projectByDerivedSlug.has(explicitSlug)
    ) {
      projectByDerivedSlug.set(explicitSlug, target);
    }
    const strippedCwd = stripWorktreePathSuffix(normalizeProjectPath(target.cwd));
    const rootSlugCandidates = [
      target.projectRoot ? deriveComsProjectFromCwd(target.projectRoot) : "",
      strippedCwd && strippedCwd !== normalizeProjectPath(target.cwd) ? deriveComsProjectFromCwd(strippedCwd) : "",
    ];
    for (const slug of rootSlugCandidates) {
      if (!slug || slug === exactSlug) continue;
      let byRoot = projectsByRootSlug.get(slug);
      if (!byRoot) {
        byRoot = new Map();
        projectsByRootSlug.set(slug, byRoot);
      }
      if (!byRoot.has(target.projectKey)) byRoot.set(target.projectKey, target);
    }
    const baseCandidates = [
      target.name,
      target.projectRoot ? cwdBasename(target.projectRoot) : "",
      strippedCwd ? cwdBasename(strippedCwd) : "",
    ];
    for (const base of baseCandidates) {
      if (!base) continue;
      let byKey = projectsByBasename.get(base);
      if (!byKey) {
        byKey = new Map();
        projectsByBasename.set(base, byKey);
      }
      if (!byKey.has(target.projectKey)) byKey.set(target.projectKey, target);
    }
  };

  const registerLocalOwner = (s: SessionInfo, regularNode?: SidebarSessionNode) => {
    const projectKey = normalizeProjectPath(s.cwd) || s.sessionId;
    const name = cwdBasename(s.cwd) || s.cwd;
    const normalizedRoot = normalizeProjectPath(s.projectRoot) || undefined;
    ownerBySessionId.set(s.sessionId, { session: s, projectKey, name, cwd: s.cwd, regularNode });
    registerProjectMeta({ projectKey, name, cwd: s.cwd, projectRoot: normalizedRoot });
  };

  for (const group of groups) {
    for (const node of group.nodes) {
      registerLocalOwner(node.session, node);
    }
  }
  for (const s of pinned) {
    if (s.supervisedPeer !== true) registerLocalOwner(s);
  }
  for (const s of archived) {
    if (s.supervisedPeer !== true) registerLocalOwner(s);
  }

  const supervisedById = new Map<string, SessionInfo>();
  for (const peer of regularSupervised) {
    supervisedById.set(peer.sessionId, peer);
  }

  const resolveOwningInteractive = (peer: SessionInfo): LocalProjectOwner | null => {
    const visited = new Set<string>([peer.sessionId]);
    let parentId = peer.parentSessionId?.trim();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const direct = ownerBySessionId.get(parentId);
      if (direct) return direct;
      const parentPeer = supervisedById.get(parentId);
      parentId = parentPeer?.parentSessionId?.trim();
    }
    return null;
  };

  const resolveOwningProjectMeta = (comsProject: string | undefined): LocalProjectMeta | null => {
    const project = comsProject?.trim();
    if (!project) return null;
    const byDerived = projectByDerivedSlug.get(project);
    if (byDerived) return byDerived;
    const byRoot = projectsByRootSlug.get(project);
    if (byRoot && byRoot.size === 1) {
      return byRoot.values().next().value ?? null;
    }
    const byName = projectsByBasename.get(project);
    if (byName && byName.size === 1) {
      return byName.values().next().value ?? null;
    }
    return null;
  };

  const resolvePeerProjectFallback = (peer: SessionInfo): LocalProjectMeta => {
    const comsSlug = peer.comsProject?.trim() || "";
    const normRoot = normalizeProjectPath(peer.projectRoot);
    if (normRoot && projectRootMatchesComsProject(normRoot, comsSlug)) {
      return {
        projectKey: normRoot,
        name: cwdBasename(normRoot) || normRoot,
        cwd: normRoot,
        projectRoot: normRoot,
      };
    }
    if (comsSlug) {
      return {
        projectKey: comsSlug,
        name: peerProjectGroupLabel(comsSlug),
        cwd: comsSlug,
      };
    }
    const baseCwd = stripWorktreePathSuffix(normalizeProjectPath(peer.cwd));
    const projectKey = baseCwd || peer.sessionId;
    const name = cwdBasename(baseCwd) || peer.cwd || peer.sessionId;
    return { projectKey, name, cwd: baseCwd || peer.cwd };
  };

  for (const peer of regularSupervised) {
    const owner = resolveOwningInteractive(peer);
    if (owner && peerBelongsToParentProject(peer, owner.session)) {
      if (owner.regularNode) {
        owner.regularNode.children.push(peer);
      } else {
        const group = ensureProjectGroup(owner.projectKey, owner.name, owner.cwd);
        group.projectPeers.push(peer);
      }
      continue;
    }
    const comsSlug = peer.comsProject?.trim() || undefined;
    const normRoot = normalizeProjectPath(peer.projectRoot);
    const hasMatchingRoot = Boolean(normRoot && projectRootMatchesComsProject(normRoot, comsSlug));
    const strippedPeerCwd = !extractSandboxContainerName(peer.cwd)
      ? stripWorktreePathSuffix(normalizeProjectPath(peer.cwd))
      : "";
    const slugMeta = resolveOwningProjectMeta(comsSlug);
    const compatibleSlugMeta =
      slugMeta &&
      (!hasMatchingRoot ||
        slugMeta.projectKey === normRoot ||
        slugMeta.projectRoot === normRoot ||
        (!slugMeta.projectKey.includes("/") && !slugMeta.projectKey.includes("\\")))
        ? slugMeta
        : null;
    const projectMeta =
      (hasMatchingRoot
        ? (localProjectsByKey.get(normRoot) ?? resolveOwningProjectMeta(deriveComsProjectFromCwd(normRoot)))
        : null) ??
      compatibleSlugMeta ??
      (strippedPeerCwd && (!comsSlug || projectRootMatchesComsProject(strippedPeerCwd, comsSlug))
        ? localProjectsByKey.get(strippedPeerCwd) ?? null
        : null);
    if (projectMeta) {
      const group = ensureProjectGroup(projectMeta.projectKey, projectMeta.name, projectMeta.cwd);
      group.projectPeers.push(peer);
      continue;
    }
    const synthesized = resolvePeerProjectFallback(peer);
    const group = ensureProjectGroup(synthesized.projectKey, synthesized.name, synthesized.cwd);
    registerProjectMeta(synthesized, comsSlug);
    group.projectPeers.push(peer);
  }

  // Attach live subagent children under their direct spawning parent (Main LLM OR Supervised Peer),
  // falling back to matching project folder or orphanSubagents when the parent is absent (#1610).
  const knownParentIds = new Set<string>();
  for (const s of pinned) knownParentIds.add(s.sessionId);
  for (const s of regularInteractive) knownParentIds.add(s.sessionId);
  for (const s of regularSupervised) knownParentIds.add(s.sessionId);
  for (const s of archived) knownParentIds.add(s.sessionId);

  const subagentsByParent = new Map<string, SessionInfo[]>();
  const orphanSubagents: SessionInfo[] = [];

  // Index supervised peer workspaces & container names already attached to a project group
  // so subagents running in the same worktree/sandbox resolve directly to that group (#1618).
  const peerGroupByCwd = new Map<string, SidebarProjectGroup>();
  const peerGroupByContainer = new Map<string, SidebarProjectGroup>();
  const indexPeerForGroup = (peer: SessionInfo, group: SidebarProjectGroup) => {
    const normPeerCwd = normalizeProjectPath(peer.cwd);
    if (normPeerCwd && !peerGroupByCwd.has(normPeerCwd)) peerGroupByCwd.set(normPeerCwd, group);
    const peerContainer = peer.containerName?.trim().toLowerCase() || extractSandboxContainerName(peer.cwd);
    if (peerContainer && !peerGroupByContainer.has(peerContainer)) {
      peerGroupByContainer.set(peerContainer, group);
    }
  };
  for (const g of groups) {
    for (const node of g.nodes) {
      for (const child of node.children) indexPeerForGroup(child, g);
    }
    for (const peer of g.projectPeers) indexPeerForGroup(peer, g);
  }

  const localProjectList = [...localProjectsByKey.values()];

  const matchProjectGroupByCwd = (
    cwd: string | undefined,
    opts?: { allowRootFallback?: boolean },
  ): SidebarProjectGroup | null => {
    const allowRootFallback = opts?.allowRootFallback ?? true;
    const normalized = normalizeProjectPath(cwd);
    if (!normalized) return null;
    const exact = groupByProjectKey.get(normalized);
    if (exact) return exact;
    const byPeerCwd = peerGroupByCwd.get(normalized);
    if (byPeerCwd) return byPeerCwd;

    // Exact sandbox container match against a peer already attached to a project group.
    // Never guess from a truncated `pi-peer-<tok>-` prefix (e.g. `pi-config` would falsely match `pi`).
    const containerName = extractSandboxContainerName(normalized);
    if (containerName) {
      const byContainer = peerGroupByContainer.get(containerName);
      if (byContainer) return byContainer;
    }

    // Pass 1 (direct): match candidate path directly against each local project's actual `cwd`
    // without collapsing distinct sibling worktree owners onto a shared repo root.
    const considerCandidate = (
      meta: LocalProjectMeta,
      gPath: string,
      cand: string,
      tierBase: number,
      state: { best: LocalProjectMeta | null; score: number; tied: boolean },
    ) => {
      if (!gPath || !cand) return;
      const isExact = cand === gPath;
      const isChild = !isExact && (cand.startsWith(`${gPath}/`) || cand.startsWith(`${gPath}\\`));
      if (!isExact && !isChild) return;
      const score = tierBase + (isExact ? 100_000 : 0) + gPath.length;
      if (score > state.score) {
        state.score = score;
        state.best = meta;
        state.tied = false;
      } else if (score === state.score && state.best && state.best.projectKey !== meta.projectKey) {
        state.tied = true;
      }
    };

    const directState: { best: LocalProjectMeta | null; score: number; tied: boolean } = {
      best: null,
      score: -1,
      tied: false,
    };
    for (const meta of localProjectList) {
      considerCandidate(meta, normalizeProjectPath(meta.cwd), normalized, 200_000, directState);
    }
    if (directState.best && !directState.tied) {
      return ensureProjectGroup(directState.best.projectKey, directState.best.name, directState.best.cwd);
    }
    if (!allowRootFallback) return null;

    // Pass 2 (root fallback): normalize `<repo>/.worktrees/...` and owner `projectRoot` on both
    // sides, returning a match ONLY when unambiguous (never picking an arbitrary first sibling worktree).
    const stripped = stripWorktreePathSuffix(normalized);
    if (stripped && stripped !== normalized) {
      const exactStripped = groupByProjectKey.get(stripped);
      if (exactStripped) return exactStripped;
    }
    const fallbackState = { best: null as LocalProjectMeta | null, score: -1, tied: false };
    for (const meta of localProjectList) {
      const metaCwd = normalizeProjectPath(meta.cwd);
      const strippedMetaCwd = stripWorktreePathSuffix(metaCwd);
      if (stripped && stripped !== normalized) {
        considerCandidate(meta, metaCwd, stripped, 100_000, fallbackState);
      }
      if (meta.projectRoot) {
        considerCandidate(meta, normalizeProjectPath(meta.projectRoot), normalized, 0, fallbackState);
        if (stripped && stripped !== normalized) {
          considerCandidate(meta, normalizeProjectPath(meta.projectRoot), stripped, 0, fallbackState);
        }
      }
      if (strippedMetaCwd && strippedMetaCwd !== metaCwd) {
        considerCandidate(meta, strippedMetaCwd, normalized, 0, fallbackState);
        if (stripped && stripped !== normalized) {
          considerCandidate(meta, strippedMetaCwd, stripped, 0, fallbackState);
        }
      }
    }
    if (fallbackState.best && !fallbackState.tied) {
      return ensureProjectGroup(fallbackState.best.projectKey, fallbackState.best.name, fallbackState.best.cwd);
    }

    return null;
  };

  const resolveSubagentProjectGroup = (sub: SessionInfo): SidebarProjectGroup | null => {
    const parentCwd = extractCwdFromSessionId(sub.parentSessionId);

    // 1. Most specific direct matches first (exact cwd / peer workspace / exact container / child of group cwd)
    //    so sibling worktree sessions never lose their child to another worktree sharing the same repo root.
    const directByCwd = matchProjectGroupByCwd(sub.cwd, { allowRootFallback: false });
    if (directByCwd) return directByCwd;
    const directByParent = matchProjectGroupByCwd(parentCwd, { allowRootFallback: false });
    if (directByParent) return directByParent;

    // 2. Explicit projectSlug / comsProject before host projectRoot so cross-project peers
    //    attach to their target project rather than their spawner's host repository.
    const slugMeta = resolveOwningProjectMeta(sub.projectSlug || sub.comsProject);
    if (slugMeta) {
      return ensureProjectGroup(slugMeta.projectKey, slugMeta.name, slugMeta.cwd);
    }

    // 3. Normalized main repo root (exact main checkout first, then unambiguous worktree root fallback).
    const byProjectRoot = matchProjectGroupByCwd(sub.projectRoot, { allowRootFallback: true });
    if (byProjectRoot) return byProjectRoot;

    // 4. Worktree-stripped fallback on parentCwd and sub.cwd when projectRoot/projectSlug were absent.
    const fallbackByParent = matchProjectGroupByCwd(parentCwd, { allowRootFallback: true });
    if (fallbackByParent) return fallbackByParent;
    return matchProjectGroupByCwd(sub.cwd, { allowRootFallback: true });
  };

  for (const sub of regularSubagents) {
    const parentId = sub.parentSessionId?.trim();
    if (parentId && knownParentIds.has(parentId)) {
      const list = subagentsByParent.get(parentId) ?? [];
      list.push(sub);
      subagentsByParent.set(parentId, list);
      continue;
    }
    const owningGroup = resolveSubagentProjectGroup(sub);
    if (owningGroup) {
      owningGroup.projectSubagents.push(sub);
    } else {
      orphanSubagents.push(sub);
    }
  }

  const sortSubagents = (a: SessionInfo, b: SessionInfo) => {
    const startDiff = (a.startedAt || "").localeCompare(b.startedAt || "");
    if (startDiff !== 0) return startDiff;
    return sessionSortLabel(a).localeCompare(sessionSortLabel(b));
  };
  for (const list of subagentsByParent.values()) list.sort(sortSubagents);
  orphanSubagents.sort(sortSubagents);

  for (const group of groups) {
    const flat: SessionInfo[] = [];
    for (const node of group.nodes) {
      node.children.sort(sortByActiveThenLabel);
      flat.push(node.session);
      const directSubs = subagentsByParent.get(node.session.sessionId);
      if (directSubs) flat.push(...directSubs);
      for (const child of node.children) {
        flat.push(child);
        const peerSubs = subagentsByParent.get(child.sessionId);
        if (peerSubs) flat.push(...peerSubs);
      }
    }
    group.projectPeers.sort(sortByActiveThenLabel);
    for (const peer of group.projectPeers) {
      flat.push(peer);
      const peerSubs = subagentsByParent.get(peer.sessionId);
      if (peerSubs) flat.push(...peerSubs);
    }
    group.projectSubagents.sort(sortSubagents);
    flat.push(...group.projectSubagents);
    group.sessions = flat;
  }

  // Re-sort project groups so a group with an active nested peer sorts with active groups.
  groups.sort((a, b) => {
    const aActive = a.sessions.some((s) => s.active);
    const bActive = b.sessions.some((s) => s.active);
    if (aActive !== bActive) return bActive ? 1 : -1;
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) return nameDiff;
    return a.id.localeCompare(b.id);
  });

  return {
    pinned,
    groups,
    archived,
    subagentsByParent,
    orphanSubagents,
  };
}

/** Deduplicated flat list matching the sidebar visual order (for switcher & Ctrl+1..9). */
export function flattenSidebarSessions(partitions: SidebarSessionPartitions): SessionInfo[] {
  const seen = new Set<string>();
  const out: SessionInfo[] = [];
  const pushUnique = (list: readonly SessionInfo[]) => {
    for (const s of list) {
      if (seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      out.push(s);
    }
  };
  const pushWithSubagents = (list: readonly SessionInfo[]) => {
    for (const s of list) {
      pushUnique([s]);
      const subs = partitions.subagentsByParent.get(s.sessionId);
      if (subs) pushUnique(subs);
    }
  };
  pushWithSubagents(partitions.pinned);
  for (const g of partitions.groups) pushUnique(g.sessions);
  pushUnique(partitions.orphanSubagents);
  pushWithSubagents(partitions.archived);
  return out;
}

/** Pause document-level prompt number hotkeys when a modal or mobile overlay covers the chat. */
export function shouldPausePromptHotkeys(opts: {
  showSwitcher: boolean;
  showSettings: boolean;
  showNewSession: boolean;
  hasActivePanel: boolean;
  sidebarOpen: boolean;
  isMobileViewport: boolean;
}): boolean {
  if (opts.showSwitcher || opts.showSettings || opts.showNewSession) return true;
  if (opts.isMobileViewport && (opts.hasActivePanel || opts.sidebarOpen)) return true;
  return false;
}

function isEditableElement(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = node.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable === true) return true;
  const ce = node.getAttribute?.("contenteditable");
  if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
  if (typeof node.closest === "function" && node.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')) {
    return true;
  }
  return false;
}

/** True when keyboard focus or event target is inside an editable field. */
export function isEditableTarget(target: EventTarget | null, activeElement?: unknown): boolean {
  return isEditableElement(target) || isEditableElement(activeElement);
}

/** Map unmodified non-repeating `1`–`9` keypresses to a 0-based option index (or `null` if ineligible). */
export function resolvePromptOptionIndex(
  e: {
    key?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    repeat?: boolean;
    defaultPrevented?: boolean;
  },
  optionCount: number,
): number | null {
  if (optionCount <= 0) return null;
  if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  if (!e.key || !/^[1-9]$/.test(e.key)) return null;
  const idx = Number(e.key) - 1;
  return idx < Math.min(optionCount, 9) ? idx : null;
}

/** Enter submits a multi-line custom answer; Shift+Enter inserts a newline and IME composition is ignored. */
export function shouldSubmitMultilineAnswer(
  e: { key?: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number },
): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
}

/** Strip the synthetic leading status icon (`✓ ` / `✗ `) prepended by the transcript reducer. */
export function stripToolResultPrefix(text: string): string {
  return text.replace(/^[✓✗] /, "");
}

export {
  formatCompactCustomSearchText,
  formatToolCallSummary,
  trimMessageDisplayText,
} from "../../../../shared/pidash-transcript-reducer.ts";

/** Derive the Status Page repo slug from an explicit slug or the session's workspace path. */
export function deriveStatuspageRepoSlug(
  session: { statuspageSlug?: string | null; cwd?: string | null },
): string | null {
  if (session.statuspageSlug && session.statuspageSlug.trim()) {
    return session.statuspageSlug.trim();
  }
  const cwd = (session.cwd || "").replace(/[/\\]+$/, "");
  if (!cwd) return null;
  const wtMarker = cwd.indexOf("/.worktrees/");
  const basePath = wtMarker > 0 ? cwd.slice(0, wtMarker) : cwd;
  const leaf = basePath.split(/[\/\\]/).filter(Boolean).pop() || "";
  if (!leaf) return null;
  return leaf.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || null;
}

function normalizeHostForCheck(host: string): string {
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return "";
  if (bare.startsWith("::ffff:")) {
    const tail = bare.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return tail;
  }
  if (bare.includes(":")) {
    try {
      const canon = new URL(`http://[${bare}]/`).hostname.slice(1, -1).toLowerCase();
      const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canon);
      if (v4Mapped) {
        const hi = Number.parseInt(v4Mapped[1], 16);
        const lo = Number.parseInt(v4Mapped[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return canon;
    } catch {
      return bare;
    }
  }
  return bare;
}

function isWildcardBindHost(addr: string): boolean {
  const h = normalizeHostForCheck(addr);
  return h === "0.0.0.0" || h === "::";
}

function isLoopbackHostValue(host: string): boolean {
  const h = normalizeHostForCheck(host);
  return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Resolve the target host for cross-daemon UI links (Status Page, PiDiff).
 * - When `targetBind` is provided:
 *   - Loopback `targetBind` (`127.x`, `::1`, `0:0:0:0:0:0:0:1`, `::ffff:127.x`, `localhost`):
 *     returns `null` for non-loopback browsers (the target daemon is unreachable remotely),
 *     `"[::1]"` for IPv6 loopback, and `defaultHost` (or the concrete `127.x` IP) for IPv4 loopback.
 *   - Concrete non-loopback `targetBind` (e.g. a Tailscale/LAN IP): returns that exact IP (bracketed
 *     for IPv6) rather than blindly substituting `browserHostname`.
 *   - Wildcard `targetBind` (`0.0.0.0`, `::`): honors a non-loopback `browserHostname` when accessed
 *     remotely, otherwise uses `lanHost` (matching the TUI QR code) when available, falling back to
 *     `defaultHost` / `"[::1]"`.
 * - When `targetBind` is omitted: preserves `defaultHost` on empty or IPv4/localhost
 *   loopback browsers, and rewrites to `browserHostname` (bracketed for IPv6) otherwise.
 */
export function resolveCrossDaemonHost(
  browserHostname?: string | null,
  defaultHost = "127.0.0.1",
  targetBind?: string | null,
  lanHost?: string | null,
): string | null {
  const rawBind = (targetBind ?? "").trim();
  const bareBind = rawBind.startsWith("[") && rawBind.endsWith("]") ? rawBind.slice(1, -1) : rawBind;
  const trimmedBrowser = (browserHostname ?? "").trim();
  const validBrowser = trimmedBrowser && !/[\s/?#@\\]/.test(trimmedBrowser) ? trimmedBrowser : "";
  const bareBrowser = validBrowser.startsWith("[") && validBrowser.endsWith("]")
    ? validBrowser.slice(1, -1)
    : validBrowser;
  const rawLan = (lanHost ?? "").trim();
  const validLan = rawLan && !/[\s/?#@\\]/.test(rawLan) ? rawLan : "";
  const bareLan = validLan.startsWith("[") && validLan.endsWith("]") ? validLan.slice(1, -1) : validLan;

  let wildcardBind = false;
  if (bareBind && !/[\s/?#@\\]/.test(bareBind)) {
    if (isLoopbackHostValue(bareBind)) {
      if (bareBrowser && !isLoopbackHostValue(bareBrowser)) return null;
      const canonBind = normalizeHostForCheck(bareBind);
      if (canonBind === "::1") return "[::1]";
      if (canonBind === "localhost" || canonBind === "127.0.0.1") return defaultHost;
      return canonBind || bareBind;
    }
    if (!isWildcardBindHost(bareBind)) {
      return bareBind.includes(":") ? `[${bareBind}]` : bareBind;
    }
    wildcardBind = true;
  }

  if (bareBrowser && !isLoopbackHostValue(bareBrowser)) {
    return bareBrowser.includes(":") ? `[${bareBrowser}]` : bareBrowser;
  }
  if (wildcardBind && bareLan && !isLoopbackHostValue(bareLan)) {
    return bareLan.includes(":") ? `[${bareLan}]` : bareLan;
  }
  if (!bareBrowser) return defaultHost;
  const canonBrowser = normalizeHostForCheck(bareBrowser);
  if (canonBrowser === "localhost" || canonBrowser === "127.0.0.1") return defaultHost;
  if (canonBrowser === "::1") return "[::1]";
  if (bareBrowser.includes(":")) return `[${bareBrowser}]`;
  return bareBrowser;
}

interface ServerInfo {
  running?: boolean;
  port?: number | null;
  bind?: string | null;
}

/** Where PiDiff and the Status Page are for this browser, from the answer of `/api/daemons`. */
export function serviceUrlsOf(
  data: { pidiff?: ServerInfo; statuspage?: ServerInfo; lanHost?: string | null },
  browserHostname?: string | null,
): { pidiff: string | null; statuspage: string | null } {
  const urlOf = (server?: ServerInfo) => {
    const host = server?.running && server.port ? resolveCrossDaemonHost(browserHostname, "127.0.0.1", server.bind, data.lanHost) : null;
    return host && `http://${host}:${server!.port}`;
  };
  return { pidiff: urlOf(data.pidiff), statuspage: urlOf(data.statuspage) };
}

/** Build the Status Page deep-link URL targeting the active session's repository. */
export function buildStatuspageUrl(
  session: { statuspagePort?: number | null; statuspageSlug?: string | null; cwd?: string | null },
  fallbackPort?: number | null,
  browserHostname?: string | null,
  targetBind?: string | null,
  lanHost?: string | null,
): string | null {
  const port = session.statuspagePort || fallbackPort || null;
  if (!port) return null;
  const host = resolveCrossDaemonHost(browserHostname, "127.0.0.1", targetBind, lanHost);
  if (!host) return null;
  const slug = deriveStatuspageRepoSlug(session);
  return slug
    ? `http://${host}:${port}/?repo=${encodeURIComponent(slug)}`
    : `http://${host}:${port}/`;
}

const USAGE_ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Strictly validate a `YYYY-MM-DD` calendar date string. */
export function isValidIsoDay(value?: string | null): boolean {
  if (!value || !USAGE_ISO_DAY_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/** Format a concise human-readable label for either a preset period or a custom `from`/`to` range. */
export function formatUsageRangeLabel(
  period: string,
  dateRange?: { from?: string | null; to?: string | null } | null,
): string {
  const from = dateRange?.from && isValidIsoDay(dateRange.from) ? dateRange.from : "";
  const to = dateRange?.to && isValidIsoDay(dateRange.to) ? dateRange.to : "";
  if (from && to) return from === to ? from : `${from} → ${to}`;
  if (from) return `from ${from}`;
  if (to) return `until ${to}`;
  return period || "all";
}

export interface CalendarMonthCell {
  /** Empty string for leading weekday filler slots; `YYYY-MM-DD` for real month days. */
  day: string;
  dayNum: number;
}

/** Build the leading-padded 7-column calendar cells for a given `(year, monthIndex0)` month. */
export function buildCalendarMonthCells(year: number, monthIndex0: number): CalendarMonthCell[] {
  const firstDow = new Date(Date.UTC(year, monthIndex0, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  const ymPrefix = `${String(year).padStart(4, "0")}-${String(monthIndex0 + 1).padStart(2, "0")}`;
  const cells: CalendarMonthCell[] = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push({ day: "", dayNum: 0 });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ day: `${ymPrefix}-${String(d).padStart(2, "0")}`, dayNum: d });
  }
  return cells;
}

/**
 * Pure two-click calendar range transition:
 * - First click selects a single day (`from === to === clickedDay`) and arms `pickingEnd`.
 * - Second click extends to the ordered range `[min, max]` and disarms `pickingEnd`.
 */
export function nextDateRangeOnDayClick(
  current: { from: string; to: string; pickingEnd: boolean },
  clickedDay: string,
): { from: string; to: string; pickingEnd: boolean } {
  if (!isValidIsoDay(clickedDay)) return current;
  if (current.pickingEnd && isValidIsoDay(current.from)) {
    return clickedDay < current.from
      ? { from: clickedDay, to: current.from, pickingEnd: false }
      : { from: current.from, to: clickedDay, pickingEnd: false };
  }
  return { from: clickedDay, to: clickedDay, pickingEnd: true };
}

export function buildStatuspageUsageUrl(
  statuspagePort?: number | null,
  browserHostname?: string | null,
  scope?: {
    period?: string | null;
    from?: string | null;
    to?: string | null;
    project?: string | null;
    session?: string | null;
  },
  targetBind?: string | null,
  lanHost?: string | null,
): string | null {
  if (!statuspagePort) return null;
  const host = resolveCrossDaemonHost(browserHostname, "127.0.0.1", targetBind, lanHost);
  if (!host) return null;
  const params = new URLSearchParams({ view: "usage" });
  const rawFrom = (scope?.from ?? "").trim();
  const rawTo = (scope?.to ?? "").trim();
  const hasValidRange =
    Boolean(rawFrom || rawTo) &&
    (!rawFrom || isValidIsoDay(rawFrom)) &&
    (!rawTo || isValidIsoDay(rawTo)) &&
    !(rawFrom && rawTo && rawFrom > rawTo);
  if (hasValidRange) {
    if (rawFrom) params.set("from", rawFrom);
    if (rawTo) params.set("to", rawTo);
  } else if (scope?.period) {
    params.set("period", scope.period);
  }
  if (scope?.project) {
    params.set("project", scope.project);
    if (scope.session) params.set("session", scope.session);
  }
  return `http://${host}:${statuspagePort}/?${params.toString()}`;
}

/**
 * Resolve which prompt message owns global 1-9 hotkeys:
 * inspects only the newest unanswered prompt in the unfiltered transcript
 * (excluding locally answered IDs) and enables hotkeys only when that same
 * prompt is a visible `select` card.
 */
export function findActiveSelectHotkeyId(
  messages: ReadonlyArray<{ id: string; className?: string }>,
  visibleIds: ReadonlySet<string>,
  locallyAnsweredIds: ReadonlySet<string>,
  paused: boolean,
): string | null {
  if (paused) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg.className?.startsWith("ask|")) continue;
    if (locallyAnsweredIds.has(msg.id)) continue;
    if (!visibleIds.has(msg.id)) return null;
    const method = msg.className.split("|")[2] || "select";
    return method === "select" ? msg.id : null;
  }
  return null;
}
