/** Pi's own folders that other modules look up: the global skill folders and the sessions of one project. */

import { join, resolve } from "node:path";
import { expandHomePath, resolveCanonicalPath } from "./restricted-folders.js";

export interface PiPlace {
  /** The path as people write it. */
  lexicalRoot: string;
  /** The same path below the real `~/.pi`, which may be a link. */
  root: string;
}

interface PiPlacesInput {
  env: NodeJS.ProcessEnv;
  homeDir: string;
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

/** Pi's folder name for the sessions of one working directory (its `getDefaultSessionDirPath`). */
export function sessionFolderName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
