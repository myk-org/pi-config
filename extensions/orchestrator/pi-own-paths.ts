/**
 * Pi's own folders, which `outside_cwd_access` must not close (#2290).
 *
 * The setting keeps agents out of other projects and private folders. It is not meant to stop Pi from
 * working as Pi: using skills and agents, remembering things, reading its logs.
 *
 * Logins, tokens, settings and the sessions of other projects are in neither list, so they stay guarded.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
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

/**
 * The main checkout of `cwd`, or null without one that is surely its own. A `.git` file can name any
 * repository, so the repository has to name the worktree too, which only `git worktree add` arranges.
 */
function ownMainCheckout(cwd: string | undefined): string | null {
  const main = cwd ? tryResolveMainCheckoutRoot(cwd) : null;
  if (!cwd || !main) return null;
  let top = resolve(cwd);
  while (!existsSync(join(top, ".git"))) {
    if (dirname(top) === top) return null;
    top = dirname(top);
  }
  if (real(top) === real(main)) return main;
  const worktrees = join(main, ".git", "worktrees");
  const known = listFolder(worktrees).some((name) => {
    try {
      const gitFile = readFileSync(join(worktrees, name, "gitdir"), "utf8").trim();
      return real(dirname(resolve(worktrees, name, gitFile))) === real(top);
    } catch {
      return false;
    }
  });
  return known ? main : null;
}

function real(path: string): string {
  return resolveCanonicalPath(path, path, path);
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
  const mainRoot = ownMainCheckout(input.cwd);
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
  // Where agent-browser puts screenshots without a path. The agent that took one has to look at it.
  places.push(placeBelow(input.homeDir, input.homeDir)(".agent-browser", "tmp"));
  if (input.cwd) {
    for (const project of new Set([resolve(input.cwd), ownMainCheckout(input.cwd) ?? resolve(input.cwd)])) {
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
 * The paths an absolute path with `*` and `?` matches, or the fixed part before the first wildcard when
 * there are none: then the shell uses the pattern itself as a name in that folder. Unlike `fs.globSync` it goes through linked folders, as a shell does. Null when there are too many.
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
  return paths.length > 0 ? paths : [base];
}

const MAX_LINK_CHECK_ENTRIES = 20_000;

/** Whether a link somewhere below `folder` fails `isAllowed`. A folder too large to check counts as one. */
export function hasLinkOut(folder: string, isAllowed: (path: string) => boolean): boolean {
  const open = [folder];
  let seen = 0;
  for (let current = open.pop(); current !== undefined; current = open.pop()) {
    for (const name of listFolder(current)) {
      if (++seen > MAX_LINK_CHECK_ENTRIES) return true;
      const path = join(current, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink() && !isAllowed(path)) return true;
      if (stat?.isDirectory()) open.push(path);
    }
  }
  return false;
}

function listFolder(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return []; // not a folder: a shell finds nothing there either
  }
}
