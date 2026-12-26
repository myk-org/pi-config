/**
 * Scripts of the user's own skills, which run without the "bare shell invocation" question.
 *
 * A skill is the user's own because of where it is, not because of a marker: a cloned repository can ship any
 * marker, but it cannot ship an untracked file or write to the global skill folders.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { userSkillPlaces } from "./pi-own-paths.js";
import { expandHomePath, isPathInsideFolder } from "./restricted-folders.js";

/** `bash <script> <arguments>`: no options, no variables, no redirects, nothing the shell would still change. */
const SCRIPT_CALL_RE = /^\s*(?:timeout\s+\d+[smh]?\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+([\w~/.][\w~/.@+-]*)(?:\s[^$`\\<>()]*)?$/;
const LEADING_CD_RE = /^\s*cd\s+([\w~/.][\w~/.@+-]*)\s*&&/;
const DIRECTORY_CHANGE_RE = /\b(?:cd|pushd|popd|chdir)\b/g;
const PROJECT_SKILL_RE = /^(.*?)\/(\.pi|\.agents)\/skills\/([^/]+)\/./;

/** True when `statement`, a part of `command`, only starts a script from one of the user's own skills. */
export function runsOwnSkillScript(
  statement: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): boolean {
  const written = SCRIPT_CALL_RE.exec(statement)?.[1];
  // The shell follows links before `..`, `resolve` does not.
  if (!written || written.split("/").includes("..")) return false;
  const named = expandHomePath(written, homeDir);
  const folder = isAbsolute(named) ? cwd : folderOf(command, cwd, homeDir);
  if (!folder) return false;
  const script = resolve(folder, named);
  if (!statSync(script, { throwIfNoEntry: false })?.isFile()) return false;
  const isGlobal = userSkillPlaces({ env, homeDir }).some(
    ({ lexicalRoot, root }) => isPathInsideFolder(script, lexicalRoot) || isPathInsideFolder(script, root),
  );
  return isGlobal || isUntrackedProjectSkill(script);
}

/** Where the command runs: the session's folder, or that of one `cd` at the start. Null when that is not certain. */
function folderOf(command: string, cwd: string, homeDir: string): string | null {
  const changes = command.match(DIRECTORY_CHANGE_RE)?.length ?? 0;
  if (changes === 0) return cwd;
  const target = LEADING_CD_RE.exec(command)?.[1];
  if (changes > 1 || !target || target.split("/").includes("..")) return null;
  return resolve(cwd, expandHomePath(target, homeDir));
}

/** A skill below `.pi/skills` or `.agents/skills` that Git confirms is not part of the repository. */
function isUntrackedProjectSkill(script: string): boolean {
  const [, project, dir, name] = PROJECT_SKILL_RE.exec(script) ?? [];
  if (!project || !dir || !name) return false;
  const parents = [dir, join(dir, "skills")];
  try {
    // Git refuses paths behind a link, so a linked parent is checked in place of the skill.
    const linked = parents.find((path) => lstatSync(join(project, path)).isSymbolicLink());
    const paths = [linked ?? join(dir, "skills", name)];
    // An untracked link can still lead back to a tracked script.
    const target = relative(realpathSync(project), realpathSync(script));
    if (!target.startsWith("..") && !isAbsolute(target)) paths.push(target);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const tracked = execFileSync("git", ["--literal-pathspecs", "ls-files", "--", ...paths], {
      cwd: project,
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
    return tracked === "";
  } catch {
    return false;
  }
}
