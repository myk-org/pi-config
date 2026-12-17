/**
 * Memory promotion — graduate high-evidence memories into structure.
 *
 * Safe auto-apply: enforcement metadata on existing memories.
 * Propose-only: project_rule (never writes rules files).
 * Skill: queue + dream may auto-create under .pi/skills/.
 */

import { createLogger } from "../shared/logger.js";
import {
  type DecisionCallContext,
  type DecisionCallOptions,
  classifyDecision,
  formatDecisionModelAttribution,
  recordDecisionModelMemoryTelemetry,
  resolveDecisionModelConfig,
} from "../shared/decision-model.js";
import {
  type EnforcementAction,
  type EnforcementTrigger,
  type MemoryCategory,
  type ScoredEntry,
  entryHash,
  hasEnforcementFields,
  loadScores,
} from "./memory-scoring.js";
import { readAllTopicEntries } from "./memory-tree.js";
import {
  applyEnforcementPromotions,
  markEntryEnforced,
} from "./memory-store.js";
import {
  type PromotionCandidate,
  type PromotionCandidatePatch,
  appendPromotions,
  formatPromotionsForReport,
  loadPromotions,
  promotionId,
  updatePromotionCandidates,
  updatePromotionStatus,
} from "./promotion-queue.js";

export const EVIDENCE_ENFORCEMENT = 3;
export const EVIDENCE_SKILL = 3;
export const EVIDENCE_PROJECT_RULE = 5;

const log = createLogger("memory");

export interface InferredEnforcement {
  /** A rule can be ordering-only: then the verifier is the enforcement and there is no
   *  trigger/action pair to fire unconditionally. */
  trigger?: EnforcementTrigger;
  action?: EnforcementAction;
  actionCommand?: string;
  verifier?: string;
  confidence: "high" | "low";
}

/** Detect unambiguous mechanical enforcement from memory text. */
export function inferMechanicalEnforcement(text: string): InferredEnforcement | null {
  const t = text.trim();

  // never/don't use|run `cmd` or "cmd"
  const neverCmd = t.match(
    /\b(?:never|don'?t|do not)\s+(?:use|run|execute)\s+[`"']([^`"']+)[`"']/i,
  );
  if (neverCmd?.[1]) {
    return {
      trigger: `bash_contains ${neverCmd[1].trim()}` as EnforcementTrigger,
      action: "block",
      confidence: "high",
    };
  }

  // never/don't git add .
  const neverGitAdd = t.match(/\b(?:never|don'?t|do not)\s+.*\bgit\s+add\s+\./i);
  if (neverGitAdd) {
    return {
      trigger: "bash_contains git add ." as EnforcementTrigger,
      action: "block",
      confidence: "high",
    };
  }

  // never use tool X / never call X
  const neverTool = t.match(
    /\b(?:never|don'?t|do not)\s+(?:use|call|invoke)\s+(?:the\s+)?([a-z_][a-z0-9_-]{1,40})\b/i,
  );
  if (neverTool?.[1]) {
    const tool = neverTool[1].toLowerCase();
    // Avoid matching generic words
    if (!["this", "that", "the", "a", "an", "any", "our"].includes(tool)) {
      return {
        trigger: `tool_name ${tool}` as EnforcementTrigger,
        action: "block",
        confidence: "high",
      };
    }
  }

  // always ask_user before <command>
  const askBefore = t.match(
    /\balways\s+(?:call\s+)?ask_user\s+before\s+(.+)$/i,
  );
  if (askBefore?.[1]) {
    const cmd = askBefore[1].replace(/[.!]+$/, "").trim();
    if (cmd.length > 2 && cmd.length < 80) {
      // The rule is about ORDER, so the verifier is the enforcement. A `bash_contains` warn
      // would also fire after a compliant `ask_user` + command pair, which is exactly the
      // noise this story keeps producing; and a bare `tool_name bash` is refused at write
      // time and ignored at load time.
      return {
        verifier: `tool_called ask_user before ${cmd}`,
        confidence: "high",
      };
    }
  }

  // warn when modifying <pattern>
  // Only high-confidence when the pattern is matchable by enforcement runtime:
  // `*.ext` suffix or a plain path fragment (no glob metacharacters).
  const warnFile = t.match(
    /\bwarn\s+when\s+modifying\s+([^\s,]+)/i,
  );
  if (warnFile?.[1]) {
    const pattern = warnFile[1].trim();
    const isExtGlob = /^\*\.[A-Za-z0-9]+$/.test(pattern);
    const hasGlobMeta = /[*?[\]{}]|\*\*/.test(pattern);
    if (isExtGlob || !hasGlobMeta) {
      return {
        trigger: `file_modified ${pattern}` as EnforcementTrigger,
        action: "warn",
        confidence: "high",
      };
    }
    // Glob-like patterns (e.g. src/**/*.py) are not matchable — leave for propose-only
    return null;
  }

  // Soft mechanical cue without extractable trigger
  if (
    /\b(?:never|always|don'?t|do not)\b/i.test(t) &&
    /\b(?:git|bash|npm|uv|docker|kubectl|gh|curl)\b/i.test(t)
  ) {
    return null; // mechanical-looking but ambiguous — caller may queue low-confidence
  }

  return null;
}

function looksProcedural(text: string): boolean {
  return (
    /\b(step\s*\d|then\s+|after that|workflow|pipeline)\b/i.test(text) ||
    (text.includes(" → ") || text.includes("->"))
  );
}

function looksProjectConvention(text: string): boolean {
  return /\b(always|never|must|convention|in this (repo|project)|project-wide)\b/i.test(
    text,
  );
}

/** Mark *(enforced)* on the topic line for an entry (delegates to memory-store). */
export function markTopicEntryEnforced(
  cwd: string,
  category: MemoryCategory,
  text: string,
): boolean {
  return markEntryEnforced(cwd, category, text);
}

export interface TopicScored {
  text: string;
  category: MemoryCategory;
  pinned: boolean;
  hash: string;
  scored: ScoredEntry;
}

function loadTopicScored(cwd: string): TopicScored[] {
  const scores = loadScores(cwd);
  const out: TopicScored[] = [];
  for (const te of readAllTopicEntries(cwd)) {
    const hash = entryHash(`- [${te.category}] ${te.text}`);
    const scored = scores.entries[hash];
    if (!scored) continue;
    out.push({
      text: te.text,
      category: te.category,
      pinned: te.pinned,
      hash,
      scored,
    });
  }
  return out;
}

export type PromotionDecisionChoice =
  | "code_enforcement"
  | "skill"
  | "project_rule"
  | "keep_memory_only";

export interface PromotionDecisionOptions {
  decisionCtx?: DecisionCallContext;
  decisionOpts?: DecisionCallOptions;
  /** Cap on uncached decision-model calls per scan (default 12). */
  maxClassificationsPerScan?: number;
}

const DEFAULT_MAX_PROMOTION_CLASSIFICATIONS_PER_SCAN = 12;
const PROMOTION_DECISION_CONCURRENCY = 4;
const PROMOTION_DECISION_CACHE_MAX = 512;

type CachedPromotionClassification = {
  choice: PromotionDecisionChoice;
  provider: string;
  model: string;
  attribution: string;
};

const promotionDecisionCache = new Map<string, CachedPromotionClassification>();

/** Clear in-memory promotion classification cache (tests / config resets). */
export function clearPromotionDecisionCache(): void {
  promotionDecisionCache.clear();
}

function setPromotionCache(key: string, value: CachedPromotionClassification): void {
  if (promotionDecisionCache.size >= PROMOTION_DECISION_CACHE_MAX) {
    const oldest = promotionDecisionCache.keys().next().value;
    if (oldest !== undefined) promotionDecisionCache.delete(oldest);
  }
  promotionDecisionCache.set(key, value);
}

const AUTO_ENFORCEABLE_CATEGORIES = new Set<MemoryCategory>(["lesson", "mistake", "preference"]);

export interface PromotionScanWithDecisionResult {
  candidates: PromotionCandidate[];
  decisionUsed: boolean;
  keptMemoryOnly: number;
  attributions: string[];
  details: string[];
}

function toSkillSlug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "workflow"
  );
}

/** Static heuristic promotion scan for a single scored topic entry. */
function scanSingleEntryStatic(e: TopicScored, now: string): PromotionCandidate[] {
  const candidates: PromotionCandidate[] = [];
  const evidence = e.scored.evidenceCount;
  const inferred = inferMechanicalEnforcement(e.text);

  // Enforcement path
  if (
    evidence >= EVIDENCE_ENFORCEMENT &&
    !hasEnforcementFields(e.scored) &&
    (e.category === "lesson" ||
      e.category === "mistake" ||
      e.category === "preference")
  ) {
    if (inferred && inferred.confidence === "high") {
      candidates.push({
        id: promotionId("enforcement", e.category, e.text),
        destination: "enforcement",
        text: e.text,
        category: e.category,
        reason: `evidenceCount=${evidence} with extractable mechanical trigger`,
        evidenceCount: evidence,
        status: "proposed",
        trigger: inferred.trigger,
        action: inferred.actionCommand
          ? `run_after ${inferred.actionCommand}`
          : inferred.action,
        verifier: inferred.verifier,
        createdAt: now,
      });
    } else if (
      /\b(?:never|always|don'?t|do not)\b/i.test(e.text) &&
      !inferred
    ) {
      candidates.push({
        id: promotionId("enforcement", e.category, e.text),
        destination: "enforcement",
        text: e.text,
        category: e.category,
        reason: `evidenceCount=${evidence}; mechanical language but trigger needs human/LLM fill-in`,
        evidenceCount: evidence,
        status: "proposed",
        createdAt: now,
      });
    }
  }

  // Skill path
  if (
    evidence >= EVIDENCE_SKILL &&
    looksProcedural(e.text) &&
    (e.category === "pattern" || e.category === "lesson" || e.category === "done")
  ) {
    candidates.push({
      id: promotionId("skill", e.category, e.text),
      destination: "skill",
      text: e.text,
      category: e.category,
      reason: `evidenceCount=${evidence}; looks like a multi-step workflow`,
      evidenceCount: evidence,
      status: "proposed",
      skillName: toSkillSlug(e.text),
      skillCreated: false,
      createdAt: now,
    });
  }

  // Project rule path (propose only)
  if (
    evidence >= EVIDENCE_PROJECT_RULE &&
    looksProjectConvention(e.text) &&
    !hasEnforcementFields(e.scored) &&
    !inferred
  ) {
    candidates.push({
      id: promotionId("project_rule", e.category, e.text),
      destination: "project_rule",
      text: e.text,
      category: e.category,
      reason: `evidenceCount=${evidence}; project-wide convention — propose only, never auto-write rules/`,
      evidenceCount: evidence,
      status: "proposed",
      createdAt: now,
    });
  }

  return candidates;
}

/**
 * Scan memories for promotion candidates (does not write).
 */
export function scanPromotionCandidates(cwd: string): PromotionCandidate[] {
  const now = new Date().toISOString();
  const candidates: PromotionCandidate[] = [];
  const entries = loadTopicScored(cwd);

  for (const e of entries) {
    candidates.push(...scanSingleEntryStatic(e, now));
  }

  return candidates;
}

/**
 * Classify a recurring memory (`evidenceCount >= 3`) into a 4-way promotion
 * destination via the opt-in decision model (#1855). Propose-only for
 * `project_rule` (never writes `rules/` or `AGENTS.md`). Falls back to
 * `{ ok: false }` on disabled/error/timeout so callers invoke static logic.
 */
export async function classifyPromotionDestination(
  cwd: string,
  entry: Pick<TopicScored, "category" | "text" | "pinned"> & { evidenceCount: number; enforced?: boolean },
  options: PromotionDecisionOptions = {},
): Promise<
  | { ok: true; choice: PromotionDecisionChoice; provider: string; model: string; attribution: string }
  | { ok: false; fallbackReason: string }
> {
  const dmConfig = resolveDecisionModelConfig(
    cwd,
    options.decisionOpts?.config,
    options.decisionOpts?.env,
  );
  if (!dmConfig.enabled) {
    return { ok: false, fallbackReason: "disabled" };
  }

  const decisionCtx: DecisionCallContext = options.decisionCtx ?? { cwd };
  const pi = options.decisionOpts?.pi ?? decisionCtx.pi;
  const statsStore = options.decisionOpts?.stats;

  const res = await classifyDecision(
    decisionCtx,
    {
      state: {
        category: entry.category,
        text: entry.text,
        evidenceCount: entry.evidenceCount,
        pinned: entry.pinned,
        alreadyEnforced: entry.enforced === true,
      },
      questions: {
        promotion_destination: {
          type: "choice",
          instructions:
            "Choose the best promotion destination for this recurring project memory (evidenceCount >= 3). Prefer `code_enforcement` for mechanical tool/command/file guardrails, `skill` for reusable multi-step workflows, `project_rule` for broad team/repo conventions (propose-only, never auto-written), or `keep_memory_only` when it should remain a project memory.",
          criteria: {
            code_enforcement:
              "Mechanical guardrail enforceable via command/tool/file trigger or verifier (block/warn/ordering check)",
            skill:
              "Reusable multi-step operational workflow or playbook suited for a project skill under .pi/skills/",
            project_rule:
              "Broad project-wide engineering convention or policy suited as a proposed project rule (propose-only)",
            keep_memory_only:
              "Localized fact, finding, or context that should remain in project memory without graduating",
          },
        },
      },
    },
    {
      ...options.decisionOpts,
      note: options.decisionOpts?.note ?? "memory:promotion-classifier",
      isFlagged: (answers) => {
        const ans = answers.promotion_destination;
        return ans?.type === "choice" && ans.choice !== "keep_memory_only";
      },
    },
  );

  if (!res.ok) {
    log.warn("memory_promotion_decision_fallback", {
      category: entry.category,
      fallbackReason: res.fallbackReason,
    });
    return { ok: false, fallbackReason: res.fallbackReason };
  }

  const ans = res.answers.promotion_destination;
  const rawChoice = ans?.type === "choice" ? ans.choice : "";
  if (
    rawChoice !== "code_enforcement" &&
    rawChoice !== "skill" &&
    rawChoice !== "project_rule" &&
    rawChoice !== "keep_memory_only"
  ) {
    log.warn("memory_promotion_invalid_choice_fallback", { choice: rawChoice });
    return { ok: false, fallbackReason: "invalid_response" };
  }

  recordDecisionModelMemoryTelemetry("promotionClassifications", pi, 1, statsStore);
  const attribution = formatDecisionModelAttribution(res.provider, res.model, rawChoice);
  log.info("memory_promotion_classified", {
    category: entry.category,
    choice: rawChoice,
    evidenceCount: entry.evidenceCount,
    attribution,
  });
  return {
    ok: true,
    choice: rawChoice,
    provider: res.provider,
    model: res.model,
    attribution,
  };
}

/**
 * Scan memories for promotion candidates using the opt-in decision model for
 * recurring memories (`evidenceCount >= 3`), falling back cleanly to static
 * `inferMechanicalEnforcement` heuristics when disabled or on any error/timeout.
 * Never writes `rules/` or `AGENTS.md`.
 */
export async function scanPromotionCandidatesWithDecision(
  cwd: string,
  options: PromotionDecisionOptions = {},
): Promise<PromotionScanWithDecisionResult> {
  const dmConfig = resolveDecisionModelConfig(
    cwd,
    options.decisionOpts?.config,
    options.decisionOpts?.env,
  );
  if (!dmConfig.enabled) {
    return {
      candidates: scanPromotionCandidates(cwd),
      decisionUsed: false,
      keptMemoryOnly: 0,
      attributions: [],
      details: [],
    };
  }

  const now = new Date().toISOString();
  const entries = loadTopicScored(cwd);
  const existingPromotions = loadPromotions(cwd);
  const resolvedEntryKeys = new Set<string>();
  for (const p of existingPromotions) {
    if (p.status === "applied" || p.status === "rejected") {
      resolvedEntryKeys.add(`${p.category}:${p.text}`);
    }
  }

  const maxUncached = Math.max(
    1,
    Math.floor(options.maxClassificationsPerScan ?? DEFAULT_MAX_PROMOTION_CLASSIFICATIONS_PER_SCAN),
  );
  const candidates: PromotionCandidate[] = [];
  const attributions: string[] = [];
  const details: string[] = [];
  let decisionUsed = false;
  let keptMemoryOnly = 0;

  // Separate eligible entries into cached hits vs bounded uncached batch (skipping
  // already-enforced or already applied/rejected entries to avoid redundant calls).
  const eligible = entries.filter((e) => e.scored.evidenceCount >= EVIDENCE_ENFORCEMENT);
  const resultsByHash = new Map<
    string,
    { ok: true; choice: PromotionDecisionChoice; provider: string; model: string; attribution: string } | { ok: false }
  >();
  const uncachedBatch: TopicScored[] = [];

  for (const e of eligible) {
    const entryKey = `${e.category}:${e.text}`;
    if (hasEnforcementFields(e.scored) || resolvedEntryKeys.has(entryKey)) {
      continue;
    }
    const cacheKey = `${cwd}\0${e.hash}\0${e.scored.evidenceCount}\0${dmConfig.provider}\0${dmConfig.modelId}`;
    const hit = promotionDecisionCache.get(cacheKey);
    if (hit) {
      resultsByHash.set(e.hash, { ok: true, ...hit });
    } else if (uncachedBatch.length < maxUncached) {
      uncachedBatch.push(e);
    } else {
      // Beyond per-scan classification cap: fall back cleanly to static heuristic
      resultsByHash.set(e.hash, { ok: false });
    }
  }

  // Evaluate uncached entries with bounded concurrency instead of unlimited serial awaits
  for (let i = 0; i < uncachedBatch.length; i += PROMOTION_DECISION_CONCURRENCY) {
    const chunk = uncachedBatch.slice(i, i + PROMOTION_DECISION_CONCURRENCY);
    const settled = await Promise.all(
      chunk.map(async (e) => {
        const res = await classifyPromotionDestination(
          cwd,
          {
            category: e.category,
            text: e.text,
            pinned: e.pinned,
            evidenceCount: e.scored.evidenceCount,
            enforced: hasEnforcementFields(e.scored),
          },
          options,
        );
        return { entry: e, res };
      }),
    );
    for (const { entry: e, res } of settled) {
      if (res.ok) {
        const cacheKey = `${cwd}\0${e.hash}\0${e.scored.evidenceCount}\0${dmConfig.provider}\0${dmConfig.modelId}`;
        setPromotionCache(cacheKey, {
          choice: res.choice,
          provider: res.provider,
          model: res.model,
          attribution: res.attribution,
        });
        resultsByHash.set(e.hash, res);
      } else {
        resultsByHash.set(e.hash, { ok: false });
      }
    }
  }

  for (const e of eligible) {
    const entryKey = `${e.category}:${e.text}`;
    if (hasEnforcementFields(e.scored) || resolvedEntryKeys.has(entryKey)) {
      continue;
    }
    const evidence = e.scored.evidenceCount;
    const classified = resultsByHash.get(e.hash);
    if (!classified || !classified.ok) {
      candidates.push(...scanSingleEntryStatic(e, now));
      continue;
    }

    decisionUsed = true;
    attributions.push(classified.attribution);

    if (classified.choice === "keep_memory_only") {
      keptMemoryOnly += 1;
      details.push(`kept memory-only: [${e.category}] ${e.text} ${classified.attribution}`);
      continue;
    }

    if (classified.choice === "code_enforcement") {
      const inferred = inferMechanicalEnforcement(e.text);
      // Preserve static category safety guard: only lesson/mistake/preference may
      // attach auto-applicable trigger+action; pattern/decision/done stay propose-only.
      if (inferred && inferred.confidence === "high" && AUTO_ENFORCEABLE_CATEGORIES.has(e.category)) {
        candidates.push({
          id: promotionId("enforcement", e.category, e.text),
          destination: "enforcement",
          text: e.text,
          category: e.category,
          reason: `evidenceCount=${evidence}; classified as code_enforcement with extractable trigger ${classified.attribution}`,
          evidenceCount: evidence,
          status: "proposed",
          trigger: inferred.trigger,
          action: inferred.actionCommand
            ? `run_after ${inferred.actionCommand}`
            : inferred.action,
          verifier: inferred.verifier,
          createdAt: now,
        });
      } else {
        candidates.push({
          id: promotionId("enforcement", e.category, e.text),
          destination: "enforcement",
          text: e.text,
          category: e.category,
          reason: `evidenceCount=${evidence}; classified as code_enforcement (propose-only — trigger/category needs review) ${classified.attribution}`,
          evidenceCount: evidence,
          status: "proposed",
          createdAt: now,
        });
      }
      details.push(`classified code_enforcement: [${e.category}] ${e.text} ${classified.attribution}`);
      continue;
    }

    if (classified.choice === "skill") {
      candidates.push({
        id: promotionId("skill", e.category, e.text),
        destination: "skill",
        text: e.text,
        category: e.category,
        reason: `evidenceCount=${evidence}; classified as skill ${classified.attribution}`,
        evidenceCount: evidence,
        status: "proposed",
        skillName: toSkillSlug(e.text),
        skillCreated: false,
        createdAt: now,
      });
      details.push(`proposed skill: [${e.category}] ${e.text} ${classified.attribution}`);
      continue;
    }

    // project_rule — preserve static EVIDENCE_PROJECT_RULE (>= 5) gate AND strict
    // propose-only contract; NEVER auto-write rules/ or AGENTS.md.
    if (evidence < EVIDENCE_PROJECT_RULE) {
      keptMemoryOnly += 1;
      details.push(
        `deferred project_rule (needs evidenceCount>=${EVIDENCE_PROJECT_RULE}): [${e.category}] ${e.text} ${classified.attribution}`,
      );
      continue;
    }
    candidates.push({
      id: promotionId("project_rule", e.category, e.text),
      destination: "project_rule",
      text: e.text,
      category: e.category,
      reason: `evidenceCount=${evidence}; classified as project_rule — propose only, never auto-write rules/ or AGENTS.md ${classified.attribution}`,
      evidenceCount: evidence,
      status: "proposed",
      createdAt: now,
    });
    details.push(`proposed project_rule: [${e.category}] ${e.text} ${classified.attribution}`);
  }

  return { candidates, decisionUsed, keptMemoryOnly, attributions, details };
}

export interface ApplySafeResult {
  applied: number;
  queued: number;
  details: string[];
  keptMemoryOnly?: number;
  attributions?: string[];
}

function applyScannedPromotions(
  cwd: string,
  scanned: readonly PromotionCandidate[],
  extra?: { keptMemoryOnly?: number; attributions?: string[]; scanDetails?: string[] },
): ApplySafeResult {
  const details: string[] = [...(extra?.scanDetails ?? [])];
  let applied = 0;

  const toQueue: PromotionCandidate[] = [];
  const toApply: PromotionCandidate[] = [];

  const scores = scanned.length > 0 ? loadScores(cwd) : null;
  for (const c of scanned) {
    if (c.destination !== "enforcement" || !c.trigger || !c.action) {
      toQueue.push(c);
      continue;
    }

    // Only auto-apply when action is block/warn (not run_after — safer)
    if (c.action !== "block" && c.action !== "warn") {
      toQueue.push(c);
      continue;
    }

    const hash = entryHash(`- [${c.category}] ${c.text}`);
    const entry = scores?.entries[hash];
    if (!entry || hasEnforcementFields(entry)) {
      toQueue.push({ ...c, status: "proposed" });
      continue;
    }

    toApply.push(c);
  }

  // Single deep-store mutation: locked score update + topic *(enforced)* markers
  const appliedItems = applyEnforcementPromotions(
    cwd,
    toApply.map((c) => ({
      category: c.category as MemoryCategory,
      text: c.text,
      trigger: c.trigger as EnforcementTrigger,
      action: c.action as EnforcementAction,
      ...(c.verifier ? { verifier: c.verifier } : {}),
    })),
  );
  const appliedKeys = new Set(appliedItems.map((item) => `${item.category}:${item.text}`));

  for (const c of toApply) {
    if (appliedKeys.has(`${c.category}:${c.text}`)) {
      toQueue.push({ ...c, status: "applied" });
      applied += 1;
      const attrMatch = c.reason.match(/\[decision-model:[^\]]+\]/);
      details.push(`enforced: [${c.category}] ${c.text}${attrMatch ? ` ${attrMatch[0]}` : ""}`);
    } else {
      toQueue.push({ ...c, status: "proposed" });
    }
  }

  // Append-only / batched status updates — avoid lossy full rewrite and per-item I/O.
  const existing = loadPromotions(cwd);
  const byId = new Map(existing.map((x) => [x.id, x]));
  const toAppend: PromotionCandidate[] = [];
  const patches: { id: string; patch: PromotionCandidatePatch }[] = [];

  for (const c of toQueue) {
    const prev = byId.get(c.id);
    if (!prev) {
      toAppend.push(c);
      byId.set(c.id, c);
      continue;
    }
    // Don't reopen applied/rejected as proposed
    if (prev.status !== "proposed" && c.status === "proposed") continue;
    if (c.status === "applied" && prev.status === "proposed") {
      // Merge enforcement metadata for auditability; keep human reason + createdAt
      const merged: PromotionCandidate = {
        ...prev,
        ...c,
        status: "applied",
        reason: prev.reason || c.reason,
        createdAt: prev.createdAt,
        // Prefer new scan values when present; otherwise keep queued metadata
        evidenceCount: c.evidenceCount ?? prev.evidenceCount,
        trigger: c.trigger ?? prev.trigger,
        action: c.action ?? prev.action,
        verifier: c.verifier ?? prev.verifier,
        skillName: c.skillName ?? prev.skillName,
        skillCreated: c.skillCreated ?? prev.skillCreated,
      };
      patches.push({
        id: c.id,
        patch: {
          status: "applied",
          reason: merged.reason,
          ...(c.evidenceCount !== undefined
            ? { evidenceCount: c.evidenceCount }
            : {}),
          ...(c.trigger !== undefined ? { trigger: c.trigger } : {}),
          ...(c.action !== undefined ? { action: c.action } : {}),
          ...(c.verifier !== undefined ? { verifier: c.verifier } : {}),
          ...(c.skillName !== undefined ? { skillName: c.skillName } : {}),
          ...(c.skillCreated !== undefined
            ? { skillCreated: c.skillCreated }
            : {}),
        },
      });
      byId.set(c.id, merged);
    }
  }
  if (patches.length > 0) updatePromotionCandidates(cwd, patches);
  if (toAppend.length > 0) appendPromotions(cwd, toAppend);

  const queued = [...byId.values()].filter((c) => c.status === "proposed").length;
  return {
    applied,
    queued,
    details,
    ...(extra?.keptMemoryOnly !== undefined ? { keptMemoryOnly: extra.keptMemoryOnly } : {}),
    ...(extra?.attributions && extra.attributions.length > 0 ? { attributions: extra.attributions } : {}),
  };
}

/**
 * Apply high-confidence enforcement promotions; queue the rest.
 * Never writes rules files.
 */
export function applySafePromotions(cwd: string): ApplySafeResult {
  const scanned = scanPromotionCandidates(cwd);
  return applyScannedPromotions(cwd, scanned);
}

/**
 * Decision-model-aware async promotion pass: classifies recurring memories
 * (`evidenceCount >= 3`) when enabled, applies high-confidence enforcement
 * promotions, queues proposals, and never writes `rules/` or `AGENTS.md`.
 */
export async function applySafePromotionsAsync(
  cwd: string,
  options: PromotionDecisionOptions = {},
): Promise<ApplySafeResult> {
  const scan = await scanPromotionCandidatesWithDecision(cwd, options);
  return applyScannedPromotions(cwd, scan.candidates, {
    keptMemoryOnly: scan.keptMemoryOnly,
    attributions: scan.attributions,
    scanDetails: scan.details,
  });
}

/**
 * Full promotion pass: scan, apply safe enforcement, refresh queue.
 * Call after reinforce threshold crossings and after dream completes.
 */
export function runPromotionPass(cwd: string): ApplySafeResult {
  try {
    return applySafePromotions(cwd);
  } catch (e: any) {
    log.warn("promotion pass failed:", e?.message || e);
    return { applied: 0, queued: 0, details: [] };
  }
}

/** Async decision-model-aware full promotion pass (#1855). */
export async function runPromotionPassAsync(
  cwd: string,
  options: PromotionDecisionOptions = {},
): Promise<ApplySafeResult> {
  try {
    return await applySafePromotionsAsync(cwd, options);
  } catch (e: any) {
    log.warn("promotion pass (async) failed:", e?.message || e);
    return { applied: 0, queued: 0, details: [] };
  }
}

function shouldRunPromotionForEvidence(evidenceCount: number): boolean {
  return (
    evidenceCount === EVIDENCE_ENFORCEMENT ||
    evidenceCount === EVIDENCE_SKILL ||
    evidenceCount === EVIDENCE_PROJECT_RULE ||
    (evidenceCount > EVIDENCE_ENFORCEMENT &&
      evidenceCount % 3 === 0)
  );
}

/**
 * After reinforce: if evidence crossed a threshold, run promotion pass.
 */
export function maybePromoteAfterReinforce(
  cwd: string,
  entryLine: string,
): ApplySafeResult | null {
  const scores = loadScores(cwd);
  const hash = entryHash(entryLine);
  const entry = scores.entries[hash];
  if (!entry) return null;

  if (!shouldRunPromotionForEvidence(entry.evidenceCount)) return null;
  return runPromotionPass(cwd);
}

/** Async decision-model-aware promotion check after `memory_reinforce` (#1855). */
export async function maybePromoteAfterReinforceAsync(
  cwd: string,
  entryLine: string,
  options: PromotionDecisionOptions = {},
): Promise<ApplySafeResult | null> {
  const scores = loadScores(cwd);
  const hash = entryHash(entryLine);
  const entry = scores.entries[hash];
  if (!entry) return null;

  if (!shouldRunPromotionForEvidence(entry.evidenceCount)) return null;
  return runPromotionPassAsync(cwd, options);
}

export { formatPromotionsForReport, updatePromotionStatus, appendPromotions };
