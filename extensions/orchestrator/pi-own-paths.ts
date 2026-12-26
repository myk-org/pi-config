/**
 * Pi's own folders, which `outside_cwd_access` must not close (#2290).
 *
 * The setting keeps agents out of other projects and private folders. It is not meant to stop Pi from
 * working as Pi: using skills and agents, remembering things, reading its logs.
 *
 * Logins, tokens, settings and the sessions of other projects are in neither list, so they stay guarded.
 */

import { existsSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tryResolveMainCheckoutRoot } from "./project-settings.js";
import { expandHomePath, isPathInsideFolder, resolveCanonicalPath } from "./restricted-folders.js";

export interface PiPlace {
  /** The path as people write it. */
  lexicalRoot: string;
  /** The same path below the real `~/.pi`, which may be a link into a dotfiles folder. */
  root: string;
}

interface PiPlacesInput {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** The session's working directory: decides which project's memory and sessions count as its own. */
  cwd?: string;
}

function placeBelow(base: string, homeDir: string): (...segments: string[]) => PiPlace {
  const lexicalBase = resolve(homeDir, expandHomePath(base, homeDir));
  const realBase = resolveCanonicalPath(base, homeDir, homeDir);
  return (...segments) => ({ lexicalRoot: join(lexicalBase, ...segments), root: join(realBase, ...segments) });
}

function agentDirOf({ env, homeDir }: PiPlacesInput): string {
  return (env.PI_CODING_AGENT_DIR || "").trim() || join(homeDir, ".pi", "agent");
}

/** The user's global skill folders. Skills of installed packages are not here: an update overwrites them. */
export function userSkillPlaces(input: PiPlacesInput): PiPlace[] {
  return [
    placeBelow(agentDirOf(input), input.homeDir)("skills"),
    placeBelow(input.homeDir, input.homeDir)(".agents", "skills"),
  ];
}

/** Folders agents may read and change. */
export function piWritablePlaces(input: PiPlacesInput): PiPlace[] {
  const agent = placeBelow(agentDirOf(input), input.homeDir);
  const places = [...userSkillPlaces(input), agent("agents"), agent("prompts")];
  // A worktree shares the memory and scratch folder of its main checkout.
  const mainRoot = input.cwd ? tryResolveMainCheckoutRoot(input.cwd) : null;
  if (mainRoot) {
    const main = placeBelow(mainRoot, input.homeDir);
    places.push(main(".pi", "memory"), main(".pi", "tmp"));
  }
  return places;
}

/** Folders and files agents may read, search and run scripts from, but not change. */
export function piReadablePlaces(input: PiPlacesInput): PiPlace[] {
  const agent = placeBelow(agentDirOf(input), input.homeDir);
  const pi = placeBelow(join(input.homeDir, ".pi"), input.homeDir);
  const places = [
    ...["npm", "git", "install", "extensions", "AGENTS.md", "pi-tui-crash.log"].map((name) => agent(name)),
    ...["logs", "pidash-server.log", "pidiff-server.log", "statuspage-server.log"].map((name) => pi(name)),
  ];
  if (input.cwd) {
    for (const project of new Set([resolve(input.cwd), tryResolveMainCheckoutRoot(input.cwd) ?? resolve(input.cwd)])) {
      places.push(agent("sessions", sessionFolderName(project)));
    }
  }
  return places;
}

/** Pi's folder name for the sessions of one working directory (its `getDefaultSessionDirPath`). */
export function sessionFolderName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * True when `canonicalTarget` is inside one of the places. A place that is itself a link counts only for
 * a path that goes through it, so the folder it points to stays guarded for direct access.
 */
export function isInPiPlace(
  canonicalTarget: string,
  lexicalTarget: string | null,
  places: readonly PiPlace[],
  homeDir: string,
): boolean {
  return places.some(({ lexicalRoot, root }) => {
    const realRoot = resolveCanonicalPath(root, homeDir, homeDir);
    if (!isPathInsideFolder(canonicalTarget, realRoot)) return false;
    return (
      realRoot === root ||
      (lexicalTarget !== null &&
        (isPathInsideFolder(lexicalTarget, lexicalRoot) || isPathInsideFolder(lexicalTarget, root)))
    );
  });
}

const MAX_WILDCARD_MATCHES = 5_000;

/**
 * The paths an absolute path with `*` and `?` matches, plus the fixed part before the first wildcard.
 * Unlike `fs.globSync` it goes through linked folders, as a shell does. Null when there are too many.
 */
export function expandWildcards(pattern: string): string[] | null {
  const parts = pattern.split(sep).filter(Boolean);
  const first = parts.findIndex((part) => /[*?]/.test(part));
  if (first === -1) return [pattern];
  const base = sep + parts.slice(0, first).join(sep);
  let paths = [base];
  for (const part of parts.slice(first)) {
    if (!/[*?]/.test(part)) {
      paths = paths.map((path) => join(path, part)).filter((path) => existsSync(path));
      continue;
    }
    const name = new RegExp(
      `^${part.replace(/[.+^$()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
      "su",
    );
    paths = paths.flatMap((path) => listFolder(path).filter((entry) => name.test(entry)).map((entry) => join(path, entry)));
    if (paths.length > MAX_WILDCARD_MATCHES) return null;
  }
  return [base, ...paths];
}

function listFolder(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return []; // not a folder: a shell finds nothing there either
  }
}
