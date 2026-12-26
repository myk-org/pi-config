/**
 * Agent discovery — extended from pi's subagent example.
 *
 * Discovery sources (in priority order, later overrides earlier):
 * 1. Package-bundled agents (this package's agents/ directory)
 * 2. User agents (~/.pi/agent/agents/)
 * 3. Project agents (.pi/agents/ in cwd or parent dirs)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { resolvePackageRoot } from "../shared/package-root.js";
import { isModelTier, type ModelTier } from "./model-tiers.js";
import { isThinkingLevel, type ThinkingLevel } from "../shared/thinking-levels.js";

const log = createLogger("agents");

const PACKAGE_AGENTS_DIR = path.resolve(resolvePackageRoot(import.meta.url), "agents");

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	provider?: string;
	/** Model tier its usual work needs (see `model-tiers.ts`). */
	tier?: ModelTier;
	thinking?: ThinkingLevel;
	systemPrompt: string;
	source: "user" | "project" | "package";
	filePath: string;
	/** Started by pi-config's own code only; the `subagent` tool neither lists nor starts it. */
	internal?: true;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

interface DirAgentsCacheEntry {
	dirMtimeMs: number;
	fileMeta: Map<string, { mtimeMs: number; size: number }>;
	includeLinks: Map<string, string>;
	absentPaths: Set<string>;
	agents: AgentConfig[];
}

const DIR_AGENTS_CACHE_MAX = 32;
const dirAgentsCache = new Map<string, DirAgentsCacheEntry>();
let packageAgentsCache: AgentConfig[] | null = null;

/** Clear cached agent frontmatter reads (tests). */
export function clearAgentsCache(): void {
	dirAgentsCache.clear();
	packageAgentsCache = null;
}

const INCLUDE_PATTERN = /\{\{INCLUDE:([^}\r\n]+)\}\}/g;
const MAX_INCLUDE_DEPTH = 4;

type ResolveIncludeResult =
	| { status: "ok"; candidate: string; canonical: string }
	| { status: "not_found"; candidate: string }
	| { status: "invalid" };

function resolveIncludeCandidate(rel: string, baseDir: string): ResolveIncludeResult {
	if (!rel || path.isAbsolute(rel)) {
		return { status: "invalid" };
	}
	let resolvedBase: string;
	try {
		resolvedBase = fs.realpathSync(baseDir);
	} catch {
		resolvedBase = path.resolve(baseDir);
	}
	const candidate = path.resolve(resolvedBase, rel);
	if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
		return { status: "invalid" };
	}
	let canonical: string;
	try {
		canonical = fs.realpathSync(candidate);
	} catch (e: any) {
		if (e?.code === "ENOENT") {
			return { status: "not_found", candidate };
		}
		return { status: "invalid" };
	}
	if (canonical !== resolvedBase && !canonical.startsWith(resolvedBase + path.sep)) {
		return { status: "invalid" };
	}
	return { status: "ok", candidate, canonical };
}

function resolveAgentIncludes(
	body: string,
	agentsDir: string,
	packageAgentsDir: string,
	fileMeta: Map<string, { mtimeMs: number; size: number }>,
	includeLinks: Map<string, string>,
	absentPaths: Set<string>,
	visited: Set<string>,
	depth = 0,
): { body: string; complete: boolean } {
	if (!body.includes("{{INCLUDE:")) {
		return { body, complete: true };
	}
	if (depth >= MAX_INCLUDE_DEPTH) {
		log.warn("agent include max depth exceeded", { depth });
		return { body, complete: false };
	}

	let complete = true;
	const resolved = body.replace(new RegExp(INCLUDE_PATTERN.source, "g"), (fullMatch, rawRel: string) => {
		const rel = rawRel.trim();
		let chosenDir = agentsDir;
		let target = resolveIncludeCandidate(rel, agentsDir);
		if (target.status === "invalid") {
			log.warn("agent include rejected invalid or escaping path", { include: rel });
			complete = false;
			return fullMatch;
		}
		if (target.status === "not_found" && path.resolve(agentsDir) !== path.resolve(packageAgentsDir)) {
			// Standalone user/project reviewer overrides can inherit bundled partials from package agents/.
			const pkgTarget = resolveIncludeCandidate(rel, packageAgentsDir);
			if (pkgTarget.status === "ok") {
				absentPaths.add(target.candidate);
				target = pkgTarget;
				chosenDir = packageAgentsDir;
			}
		}
		if (target.status !== "ok") {
			log.warn("agent include not found", { include: rel });
			complete = false;
			return fullMatch;
		}
		const { candidate, canonical } = target;
		if (visited.has(canonical)) {
			log.warn("agent include cycle detected", { include: rel });
			complete = false;
			return fullMatch;
		}
		try {
			const st = fs.statSync(canonical);
			const content = fs.readFileSync(canonical, "utf-8");
			fileMeta.set(canonical, { mtimeMs: st.mtimeMs, size: st.size });
			includeLinks.set(candidate, canonical);
			const nextVisited = new Set(visited);
			nextVisited.add(canonical);
			const nested = resolveAgentIncludes(
				content.trimEnd(),
				chosenDir,
				packageAgentsDir,
				fileMeta,
				includeLinks,
				absentPaths,
				nextVisited,
				depth + 1,
			);
			if (!nested.complete) complete = false;
			return nested.body;
		} catch (e: any) {
			log.warn("agent include read failed", { include: rel, error: e?.message });
			complete = false;
			return fullMatch;
		}
	});
	return { body: resolved, complete };
}

function loadAgentsFromDir(dir: string, source: "user" | "project" | "package"): AgentConfig[] {
	// Bundled package agents are static for the lifetime of the process — avoid 60+ per-call
	// statSync/realpathSync syscalls on repeated discoverAgents() invocations (cleared via clearAgentsCache).
	if (source === "package" && packageAgentsCache !== null) {
		return packageAgentsCache;
	}
	const cacheKey = `${source}\0${dir}`;
	let dirStat: fs.Stats;
	try {
		dirStat = fs.statSync(dir);
	} catch {
		dirAgentsCache.delete(cacheKey);
		return [];
	}
	if (!dirStat.isDirectory()) {
		dirAgentsCache.delete(cacheKey);
		return [];
	}

	const cached = dirAgentsCache.get(cacheKey);
	if (cached && cached.dirMtimeMs === dirStat.mtimeMs) {
		let valid = true;
		for (const [linkPath, expectedCanonical] of cached.includeLinks) {
			try {
				if (fs.realpathSync(linkPath) !== expectedCanonical) {
					valid = false;
					break;
				}
			} catch {
				valid = false;
				break;
			}
		}
		if (valid) {
			for (const absentPath of cached.absentPaths) {
				if (fs.existsSync(absentPath)) {
					valid = false;
					break;
				}
			}
		}
		if (valid) {
			for (const [filePath, meta] of cached.fileMeta) {
				try {
					const st = fs.statSync(filePath);
					if (st.mtimeMs !== meta.mtimeMs || st.size !== meta.size) {
						valid = false;
						break;
					}
				} catch {
					valid = false;
					break;
				}
			}
		}
		if (valid) {
			dirAgentsCache.delete(cacheKey);
			dirAgentsCache.set(cacheKey, cached);
			return cached.agents;
		}
	}

	const agents: AgentConfig[] = [];
	const fileMeta = new Map<string, { mtimeMs: number; size: number }>();
	const includeLinks = new Map<string, string>();
	const absentPaths = new Set<string>();
	const packageDir = getPackageAgentsDir();
	let complete = true;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		dirAgentsCache.delete(cacheKey);
		return agents;
	}

	for (const entry of entries) {
		if (entry.name.startsWith("_")) continue;
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		let canonicalPath: string;
		try {
			const st = fs.statSync(filePath);
			canonicalPath = fs.realpathSync(filePath);
			content = fs.readFileSync(filePath, "utf-8");
			fileMeta.set(filePath, { mtimeMs: st.mtimeMs, size: st.size });
			includeLinks.set(filePath, canonicalPath);
		} catch {
			complete = false;
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);

		if (!frontmatter.name || !frontmatter.description) continue;

		const included = resolveAgentIncludes(
			body,
			dir,
			packageDir,
			fileMeta,
			includeLinks,
			absentPaths,
			new Set([canonicalPath]),
		);
		if (!included.complete) complete = false;

		const tools = frontmatter.tools
			?.split(",")
			.map((t: string) => t.trim())
			.filter(Boolean);

		let thinking: ThinkingLevel | undefined;
		if (frontmatter.thinking !== undefined) {
			const rawThinking = typeof frontmatter.thinking === "string" ? frontmatter.thinking.trim() : "";
			if (rawThinking !== "") {
				if (isThinkingLevel(rawThinking)) {
					thinking = rawThinking;
				} else {
					log.warn("agent_frontmatter_invalid_thinking", {
						agent: frontmatter.name,
						filePath,
						thinking: rawThinking,
					});
				}
			} else if (typeof frontmatter.thinking !== "string") {
				log.warn("agent_frontmatter_invalid_thinking", {
					agent: frontmatter.name,
					filePath,
					thinking: String(frontmatter.thinking),
				});
			}
		}

		if (frontmatter.tier !== undefined && !isModelTier(frontmatter.tier)) {
			log.warn("agent_frontmatter_invalid_tier", { agent: frontmatter.name, filePath, tier: String(frontmatter.tier) });
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: tools && tools.length > 0 ? tools : undefined,
			model: typeof frontmatter.model === "string" ? frontmatter.model.trim() || undefined : undefined,
			provider: typeof frontmatter.provider === "string" ? frontmatter.provider.trim() || undefined : undefined,
			...(isModelTier(frontmatter.tier) ? { tier: frontmatter.tier } : {}),
			...(thinking !== undefined ? { thinking } : {}),
			...(String(frontmatter.internal) === "true" ? { internal: true as const } : {}),
			systemPrompt: included.body,
			source,
			filePath,
		});
	}

	if (complete) {
		if (source === "package") {
			packageAgentsCache = agents;
		} else {
			if (dirAgentsCache.size >= DIR_AGENTS_CACHE_MAX) {
				const oldest = dirAgentsCache.keys().next().value;
				if (oldest !== undefined) dirAgentsCache.delete(oldest);
			}
			dirAgentsCache.set(cacheKey, { dirMtimeMs: dirStat.mtimeMs, fileMeta, includeLinks, absentPaths, agents });
		}
	} else {
		if (source === "package") {
			packageAgentsCache = null;
		} else {
			dirAgentsCache.delete(cacheKey);
		}
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, ".pi", "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * Get the package's bundled agents directory.
 * This file lives in extensions/orchestrator/agents.ts,
 * and the agents are in ../../agents/ relative to this file.
 */
function getPackageAgentsDir(): string {
	return PACKAGE_AGENTS_DIR;
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const packageDir = getPackageAgentsDir();
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	// Load from all sources
	const packageAgents = loadAgentsFromDir(packageDir, "package");
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	// Merge: package < user < project (later overrides earlier by name)
	const agentMap = new Map<string, AgentConfig>();

	// Package agents are always loaded as the base
	for (const agent of packageAgents) agentMap.set(agent.name, agent);

	if (scope !== "project") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	}

	if (scope !== "user" && projectAgentsDir) {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

/** The agents that the `subagent` tool may start: all but the internal ones. */
export function discoverCallableAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const found = discoverAgents(cwd, scope);
	return { ...found, agents: found.agents.filter((agent) => !agent.internal) };
}

/**
 * Look up a single agent by name while preserving full discovery override precedence
 * (project > user > package) and mtime/process caching.
 */
export function discoverAgentByName(
	cwd: string,
	scope: AgentScope,
	name: string,
): { agent: AgentConfig | undefined; projectAgentsDir: string | null } {
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	if (scope !== "user" && projectAgentsDir) {
		const match = loadAgentsFromDir(projectAgentsDir, "project").find((a) => a.name === name);
		if (match) return { agent: match, projectAgentsDir };
	}
	if (scope !== "project") {
		const userDir = path.join(getAgentDir(), "agents");
		const match = loadAgentsFromDir(userDir, "user").find((a) => a.name === name);
		if (match) return { agent: match, projectAgentsDir };
	}
	const pkgMatch = loadAgentsFromDir(getPackageAgentsDir(), "package").find((a) => a.name === name);
	return { agent: pkgMatch, projectAgentsDir };
}
