/**
 * Promotion queue — structured candidates for graduating memories into
 * skills, enforcement, or project rules.
 *
 * Storage: `.pi/memory/promotions.md` (human + agent readable).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { createLogger } from "../shared/logger.js";
import { getProjectMemoryDir } from "./utils.js";

const log = createLogger("memory");
const PROMOTIONS_LOCK_STALE_MS = 30_000;
const PROMOTIONS_LOCK_RETRIES = 40;
const PROMOTIONS_LOCK_WAIT_MS = 25;

function syncSleepMs(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function withPromotionsLock<T>(cwd: string, fn: () => T): T {
  const memDir = getProjectMemoryDir(cwd);
  mkdirSync(memDir, { recursive: true });
  const lockDir = join(memDir, ".promotions.md.lock");
  let acquired = false;
  for (let attempt = 0; attempt < PROMOTIONS_LOCK_RETRIES; attempt += 1) {
    try {
      mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockDir);
        if (Date.now() - st.mtimeMs > PROMOTIONS_LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      syncSleepMs(PROMOTIONS_LOCK_WAIT_MS);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out acquiring promotions lock: ${lockDir}`);
  }
  try {
    return fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* best-effort lock cleanup */
    }
  }
}

export type PromotionDestination =
  | "memory"
  | "skill"
  | "enforcement"
  | "project_rule"
  | "optimize"
  | "discard";

export type PromotionStatus = "proposed" | "applied" | "rejected";

export interface PromotionCandidate {
  id: string;
  destination: PromotionDestination;
  text: string;
  category: string;
  reason: string;
  evidenceCount?: number;
  status: PromotionStatus;
  trigger?: string;
  action?: string;
  verifier?: string;
  skillName?: string;
  skillCreated?: boolean;
  targetFile?: string;
  measuredWaste?: string;
  suggestion?: string;
  createdAt: string;
}

const DESTINATIONS: PromotionDestination[] = [
  "memory",
  "skill",
  "enforcement",
  "project_rule",
  "optimize",
  "discard",
];

const STATUSES: PromotionStatus[] = ["proposed", "applied", "rejected"];

export function getPromotionsPath(cwd: string): string {
  return join(getProjectMemoryDir(cwd), "promotions.md");
}

/** Stable id from destination + category + text (dedup key). */
export function promotionId(
  destination: PromotionDestination,
  category: string,
  text: string,
): string {
  return createHash("sha256")
    .update(`${destination}|${category}|${text}`)
    .digest("hex")
    .slice(0, 12);
}

export function formatPromotionBlock(c: PromotionCandidate): string {
  const lines = [
    `### ${c.id}`,
    `- destination: ${c.destination}`,
    `- status: ${c.status}`,
    `- category: ${c.category}`,
    `- text: ${c.text}`,
    `- reason: ${c.reason}`,
    `- created: ${c.createdAt}`,
  ];
  if (c.evidenceCount !== undefined) {
    lines.push(`- evidence_count: ${c.evidenceCount}`);
  }
  if (c.trigger) lines.push(`- trigger: ${c.trigger}`);
  if (c.action) lines.push(`- action: ${c.action}`);
  if (c.verifier) lines.push(`- verifier: ${c.verifier}`);
  if (c.skillName) lines.push(`- skill_name: ${c.skillName}`);
  if (c.skillCreated !== undefined) {
    lines.push(`- skill_created: ${c.skillCreated ? "true" : "false"}`);
  }
  if (c.targetFile) lines.push(`- target_file: ${c.targetFile}`);
  if (c.measuredWaste) lines.push(`- measured_waste: ${c.measuredWaste}`);
  if (c.suggestion) lines.push(`- suggestion: ${c.suggestion}`);
  return lines.join("\n") + "\n";
}

const promotionsCache = new Map<
  string,
  { mtimeMs: number; size: number; candidates: PromotionCandidate[] }
>();

function parseBlockFields(lines: string[]): Map<string, string> {
  const fields = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith("- ")) continue;
    const colonIdx = line.indexOf(": ", 2);
    if (colonIdx === -1) continue;
    const key = line.slice(2, colonIdx);
    if (!fields.has(key) && line.length > colonIdx + 2) {
      fields.set(key, line.slice(colonIdx + 2).trim());
    }
  }
  return fields;
}

export function parsePromotionsMarkdown(content: string): PromotionCandidate[] {
  if (!content.trim()) return [];

  const chunks = content.split(/^### /m).filter((c) => c.trim());
  const results: PromotionCandidate[] = [];

  for (const chunk of chunks) {
    const lines = chunk.trim().split("\n");
    const id = lines[0]?.trim();
    if (!id) continue;

    const fields = parseBlockFields(lines);
    const destination = fields.get("destination") as PromotionDestination | undefined;
    const status = fields.get("status") as PromotionStatus | undefined;
    const category = fields.get("category");
    const text = fields.get("text");
    const reason = fields.get("reason");
    const createdAt = fields.get("created");

    if (!destination || !DESTINATIONS.includes(destination)) continue;
    if (!status || !STATUSES.includes(status)) continue;
    if (!category || !text || !reason || !createdAt) continue;

    const evidenceRaw = fields.get("evidence_count");
    const skillCreatedRaw = fields.get("skill_created");
    const targetFile = fields.get("target_file");
    const measuredWaste = fields.get("measured_waste");
    const suggestion = fields.get("suggestion");

    results.push({
      id,
      destination,
      status,
      category,
      text,
      reason,
      createdAt,
      evidenceCount: evidenceRaw !== undefined ? Number(evidenceRaw) : undefined,
      trigger: fields.get("trigger"),
      action: fields.get("action"),
      verifier: fields.get("verifier"),
      skillName: fields.get("skill_name"),
      skillCreated:
        skillCreatedRaw === undefined
          ? undefined
          : skillCreatedRaw === "true",
      ...(targetFile !== undefined ? { targetFile } : {}),
      ...(measuredWaste !== undefined ? { measuredWaste } : {}),
      ...(suggestion !== undefined ? { suggestion } : {}),
    });
  }

  return results;
}

export function loadPromotions(cwd: string): PromotionCandidate[] {
  const path = getPromotionsPath(cwd);
  if (!existsSync(path)) {
    promotionsCache.delete(path);
    return [];
  }
  try {
    const st = statSync(path);
    const cached = promotionsCache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.candidates.map((c) => ({ ...c }));
    }
    const candidates = parsePromotionsMarkdown(readFileSync(path, "utf-8"));
    promotionsCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, candidates });
    log.debug("promotions_loaded", { count: candidates.length });
    return candidates.map((c) => ({ ...c }));
  } catch {
    promotionsCache.delete(path);
    return [];
  }
}

export function writePromotions(cwd: string, candidates: PromotionCandidate[]): void {
  const path = getPromotionsPath(cwd);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const header =
    "# Memory Promotion Queue\n\n" +
    "Candidates for graduating memories into skills, enforcement, or project rules.\n" +
    "Statuses: `proposed` → `applied` | `rejected`.\n" +
    "Never auto-write package or project rules — `project_rule` stays proposed until a human applies it.\n\n";

  const body = candidates.map(formatPromotionBlock).join("\n");
  const tmpPath = join(
    dir,
    `.promotions.md.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, header + body, "utf-8");
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
  promotionsCache.delete(path);
}

/**
 * Append new candidates, skipping ids that already exist.
 * Serialized across concurrent writers via `.promotions.md.lock`.
 * Returns how many were newly added.
 */
export function appendPromotions(
  cwd: string,
  incoming: PromotionCandidate[],
): number {
  if (incoming.length === 0) return 0;
  return withPromotionsLock(cwd, () => {
    promotionsCache.delete(getPromotionsPath(cwd));
    const existing = loadPromotions(cwd);
    const seen = new Set(existing.map((c) => c.id));
    let added = 0;
    for (const c of incoming) {
      if (seen.has(c.id)) continue;
      existing.push(c);
      seen.add(c.id);
      added += 1;
    }
    if (added > 0) writePromotions(cwd, existing);
    return added;
  });
}

export function updatePromotionStatus(
  cwd: string,
  id: string,
  status: PromotionStatus,
): boolean {
  return updatePromotionStatuses(cwd, [{ id, status }]) === 1;
}

/** Batch status updates — one load/write cycle. Returns how many ids were updated. */
export function updatePromotionStatuses(
  cwd: string,
  updates: { id: string; status: PromotionStatus }[],
): number {
  return updatePromotionCandidates(
    cwd,
    updates.map((u) => ({ id: u.id, patch: { status: u.status } })),
  );
}

/** Mutable fields only — identity keys cannot be patched. */
export type PromotionCandidatePatch = Partial<
  Omit<PromotionCandidate, "id" | "destination" | "text" | "category" | "createdAt">
>;

const IMMUTABLE_PROMOTION_KEYS = new Set([
  "id",
  "destination",
  "text",
  "category",
  "createdAt",
]);

const STRING_PATCH_KEYS = new Set([
  "reason",
  "trigger",
  "action",
  "verifier",
  "skillName",
  "targetFile",
  "measuredWaste",
  "suggestion",
]);

/** Normalize one patch entry; returns undefined to leave the stored field unchanged. */
function normalizePatchValue(
  key: string,
  value: unknown,
): unknown | undefined {
  if (value === undefined || value === null) return undefined;
  if (key === "status") {
    return typeof value === "string" && STATUSES.includes(value as PromotionStatus)
      ? value
      : undefined;
  }
  if (key === "evidenceCount") {
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : undefined;
  }
  if (key === "skillCreated") {
    return typeof value === "boolean" ? value : undefined;
  }
  if (STRING_PATCH_KEYS.has(key)) {
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

/** Batch patch promotion candidates — one locked load/write. Returns how many ids were updated. */
export function updatePromotionCandidates(
  cwd: string,
  updates: { id: string; patch: PromotionCandidatePatch }[],
): number {
  if (updates.length === 0) return 0;
  return withPromotionsLock(cwd, () => {
    promotionsCache.delete(getPromotionsPath(cwd));
    const existing = loadPromotions(cwd);
    const byId = new Map(existing.map((c) => [c.id, c]));
    let n = 0;
    for (const u of updates) {
      const entry = byId.get(u.id);
      if (!entry) continue;
      const safePatch: PromotionCandidatePatch = {};
      for (const [key, value] of Object.entries(u.patch)) {
        if (IMMUTABLE_PROMOTION_KEYS.has(key)) continue;
        const normalized = normalizePatchValue(key, value);
        if (normalized === undefined) continue;
        (safePatch as Record<string, unknown>)[key] = normalized;
      }
      if (Object.keys(safePatch).length === 0) continue;
      Object.assign(entry, safePatch);
      entry.id = u.id;
      n += 1;
    }
    if (n > 0) writePromotions(cwd, [...byId.values()]);
    return n;
  });
}

export function listProposedPromotions(cwd: string): PromotionCandidate[] {
  return loadPromotions(cwd).filter((c) => c.status === "proposed");
}

/** Pending `destination: "optimize"` efficiency proposals (surfaced via badge, PiDash & `/optimize` only). */
export function listProposedOptimizations(cwd: string): PromotionCandidate[] {
  return loadPromotions(cwd).filter(
    (c) => c.status === "proposed" && c.destination === "optimize",
  );
}

/** Mark a promotion candidate `applied` or `rejected`. */
export function setPromotionStatus(
  cwd: string,
  id: string,
  status: "applied" | "rejected",
): boolean {
  return updatePromotionStatus(cwd, id, status);
}

/**
 * Atomically transition currently-`proposed` `optimize` candidates under lock.
 * Ignores non-`optimize` items and entries already marked `applied` or `rejected`
 * so stale callers can never overwrite an intervening decision.
 * Returns how many items were actually modified.
 */
export function resolveProposedOptimizations(
  cwd: string,
  updates: ReadonlyArray<{ id: string; status: "applied" | "rejected" }>,
): number {
  if (updates.length === 0) return 0;
  return withPromotionsLock(cwd, () => {
    promotionsCache.delete(getPromotionsPath(cwd));
    const existing = loadPromotions(cwd);
    const byId = new Map(existing.map((c) => [c.id, c]));
    let modified = 0;
    for (const u of updates) {
      if (u.status !== "applied" && u.status !== "rejected") continue;
      const entry = byId.get(u.id);
      if (!entry || entry.destination !== "optimize" || entry.status !== "proposed") {
        continue;
      }
      entry.status = u.status;
      modified += 1;
    }
    if (modified > 0) writePromotions(cwd, [...byId.values()]);
    return modified;
  });
}

/** Mark all currently proposed `optimize` candidates as `rejected` in one atomic locked pass. */
export function dismissAllOptimizations(cwd: string): number {
  return withPromotionsLock(cwd, () => {
    promotionsCache.delete(getPromotionsPath(cwd));
    const existing = loadPromotions(cwd);
    let modified = 0;
    for (const entry of existing) {
      if (entry.destination === "optimize" && entry.status === "proposed") {
        entry.status = "rejected";
        modified += 1;
      }
    }
    if (modified > 0) writePromotions(cwd, existing);
    return modified;
  });
}

/** Compact section for situation-report injection (~150 tokens). Excludes `optimize` (zero normal-turn bloat). */
export function formatPromotionsForReport(
  cwd: string,
  maxItems: number = 5,
): string {
  const allProposed = listProposedPromotions(cwd).filter(
    (c) => c.destination !== "optimize",
  );
  const proposed = allProposed.slice(0, maxItems);
  if (proposed.length === 0) return "";

  const lines = proposed.map((c) => {
    const dest =
      c.destination === "project_rule"
        ? "project_rule (propose only)"
        : c.destination;
    return `- [${dest}] ${c.text}`;
  });

  const omitted = allProposed.length - proposed.length;
  if (omitted > 0) {
    lines.push(`- ... ${omitted} more proposed`);
  }

  return (
    `## Promotion Candidates\n` +
    `\`.pi/memory/promotions.md\` — apply safe ones; never auto-write rules/.\n` +
    lines.join("\n") +
    "\n"
  );
}
