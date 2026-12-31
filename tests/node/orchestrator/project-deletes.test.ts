/** Which deletes need no approval (#2404). Files and Git are fakes: nothing is read, started or deleted. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { type DeleteDisk, readDeletes } from "../../../extensions/orchestrator/project-deletes.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";

// Also for the logger, which would write files.
useMemoryFileSystem();

const HOME = "/home/dev";
const PROJECT = "/home/dev/project";

interface Machine {
  /** Every path that exists. A folder ends with `/`. */
  paths?: string[];
  links?: Record<string, string>;
  /** Changed and new files, as full paths. */
  changed?: string[];
  /** Repositories with commits that are on no branch. */
  looseCommits?: string[];
  gitFails?: boolean;
  /** Files marked `assume-unchanged`. */
  hidden?: string[];
}

function fakeDisk({ paths = [], links = {}, changed = [], looseCommits = [], gitFails = false, hidden = [] }: Machine): DeleteDisk {
  const all = [`${PROJECT}/`, `${PROJECT}/.git/`, ...paths];
  const realpath = (path: string): string => {
    const link = Object.keys(links).find((from) => path === from || path.startsWith(`${from}/`));
    return link ? realpath(links[link]! + path.slice(link.length)) : path;
  };
  return {
    realpath,
    list: (folder) => {
      const names = new Map<string, boolean>();
      for (const path of all) {
        if (!path.startsWith(`${folder}/`) || path === `${folder}/`) continue;
        const rest = path.slice(folder.length + 1);
        names.set(rest.split("/")[0]!, rest.includes("/"));
      }
      return names.size > 0 || all.includes(`${folder}/`) ? [...names].map(([name, isFolder]) => ({ name, folder: isFolder })) : null;
    },
    git: (args, folder) => {
      if (gitFails) return null;
      if (args[0] === "log") return looseCommits.includes(folder) ? "abc1234\n" : "";
      const target = args.at(-1)!;
      if (args[0] === "ls-files") return hidden.filter((file) => file.startsWith(`${target}/`)).map((file) => `h ${file.slice(folder.length + 1)}\0`).join("");
      return changed.filter((file) => file === target || file.startsWith(`${target}/`)).map((file) => ` M ${file.slice(folder.length + 1)}\0`).join("");
    },
  };
}

const read = (command: string, machine: Machine = {}, options: { cwd?: string; restrictedFolders?: string[] } = {}) =>
  readDeletes(command, { cwd: PROJECT, restrictedFolders: [], home: HOME, disk: fakeDisk(machine), isScratch: (path) => /^\/tmp\/[^/]/.test(path) || path.startsWith(`${PROJECT}/.pi/tmp/`), ...options });

const DIST = { paths: [`${PROJECT}/dist/a.js`, `${PROJECT}/src/a.ts`] };

it("frees deletes in the project that lose no work", () => {
  for (const [command, left] of [
    ["rm -rf dist", "true"],
    [`rm -rf ${PROJECT}/dist && ls`, "true && ls"],
    ["rm -rf dist/*", "true"],
    ["find dist -name '*.js' -delete", "true"],
    ["D=dist; rm -rf \"$D\"", "D=dist; true"],
    ["for d in dist src; do rm -rf $d; done", "for d in dist src; do true; done"],
    ["cd dist && rm -f a.js", "cd dist && true"],
    ["rm -rf not-there", "true"],
    [`rm -rf .pi/tmp/x-* ${PROJECT}/.pi/tmp/y`, "true"],
    ["rm -rf /tmp/scratch", "true"],
  ]) {
    assert.equal(read(command!, DIST).command, left, command);
  }
});

it("asks when a delete would lose work, and names the files", () => {
  const machine = { ...DIST, changed: [`${PROJECT}/src/a.ts`] };
  assert.deepEqual(read("rm -rf src", machine), { command: "rm -rf src", unsaved: ["src/a.ts"] });
  assert.equal(read("rm -rf dist src", machine).command, "rm -rf dist src");
  assert.equal(read("rm -rf dist; rm -rf src", machine).command, "true; rm -rf src");
  assert.equal(read("for d in dist src; do rm -rf $d; done", machine).command, "for d in dist src; do rm -rf $d; done");
  assert.equal(read("rm -rf dist", { ...DIST, gitFails: true }).command, "rm -rf dist");
  assert.deepEqual(read("rm -rf dist", { ...DIST, hidden: [`${PROJECT}/dist/a.js`] }).unsaved, ["dist/a.js (Git does not look at it)"]);
});

it("looks into repositories and worktrees below the folder", () => {
  const tree = `${PROJECT}/.worktrees/one`;
  const worktree = { paths: [`${tree}/.git`, `${tree}/a.ts`] };
  assert.equal(read("rm -rf .worktrees/one", worktree).command, "true");
  assert.deepEqual(read("rm -rf .worktrees/one", { ...worktree, changed: [`${tree}/a.ts`] }).command, "rm -rf .worktrees/one");
  assert.deepEqual(read("rm -rf .worktrees/one", { ...worktree, looseCommits: [tree] }).unsaved, [".worktrees/one (commits on no branch)"]);
  assert.deepEqual(read("rm -rf lib", { paths: [`${PROJECT}/lib/.git/HEAD`] }).unsaved, ["lib (a repository of its own)"]);
  const modules = `${PROJECT}/node_modules`;
  assert.equal(read("rm -rf node_modules", { paths: [`${modules}/a/index.js`, `${modules}/@x/b/src/c.js`] }).command, "true");
  for (const at of ["a", "@x/b", "a/node_modules/c"]) {
    assert.deepEqual(read("rm -rf node_modules", { paths: [`${modules}/${at}/.git/HEAD`] }).unsaved, [`node_modules/${at} (a repository of its own)`]);
  }
});

it("always asks for the project itself, Git, Pi's folder, the home folder and everything outside", () => {
  const machine = { ...DIST, paths: [...DIST.paths, `${PROJECT}/.pi/memory/a.md`], links: { [`${PROJECT}/out`]: "/srv/data", [`${PROJECT}/pi`]: `${PROJECT}/.pi` } };
  for (const command of [
    "rm -rf .", "rm -rf *", `rm -rf ${PROJECT}`, `rm -rf ${PROJECT}/*`, "rm -rf ..", "rm -rf ../other", `rm -rf ${HOME}`, "rm -rf ~", "rm -rf ~/other",
    "rm -rf .git", "rm -rf .GIT", "rm -rf src/../.git", "rm -rf .pi", "rm -rf .pi/memory", "rm -rf /srv/data", "rm -rf /",
    "rm -rf out/x", "rm -rf out/", "rm -rf pi/memory", "find . -delete", "find -delete", "find out -delete", "rm -rf '~/build'",
  ]) {
    assert.equal(read(command, machine).command, command, command);
  }
  // The link itself holds no data.
  assert.equal(read("rm -f out", machine).command, "true");
});

it("does not take a project or a home folder in a temp folder for scratch", () => {
  const cwd = "/tmp/project";
  const machine = { paths: [`${cwd}/`, `${cwd}/src/a.ts`], changed: [`${cwd}/src/a.ts`] };
  for (const command of ["rm -rf *", `rm -rf ${cwd}`, `rm -rf ${cwd}/*`, "rm -rf src", "rm -rf /tmp/*"]) {
    assert.equal(read(command, machine, { cwd }).command, command, command);
  }
  const home = "/tmp/home";
  assert.equal(readDeletes("rm -rf ~/x", { cwd: PROJECT, restrictedFolders: [], home, disk: fakeDisk({}), isScratch: () => true }).command, "rm -rf ~/x");
});

it("asks when it cannot tell what is deleted", () => {
  for (const command of [
    "rm -rf $UNKNOWN/dist", "D=$(cat x); rm -rf \"$D\"", "rm -rf $(cat x)", "rm -rf {dist,.git}", "eval x; rm -rf dist", "source x; rm -rf dist",
    "./build.sh; rm -rf dist", "cd $X; rm -rf dist", "ln -s /srv dist; rm -rf dist/x", "sudo rm -rf dist", "rm -rf --no-preserve-root dist",
    "D=dist; false && D=.git; rm -rf $D", "cd missing; rm -rf dist", "rm -rf dist > src/a.ts", "find dist -exec rm {} + -delete", "PATH=x; rm -rf dist",
    "echo x | while read d; do rm -rf dist; done", "cd dist; rm -rf a.js", "cd dist || rm -rf src", "rm -rf dist/* | ln -s ~ dist",
  ]) {
    assert.ok(/rm -rf|-delete/.test(read(command, DIST).command), command);
  }
});

it("asks for a restricted folder and for what contains it", () => {
  const restrictedFolders = [`${PROJECT}/dist/keys`];
  for (const command of ["rm -rf dist", "rm -rf dist/keys", "rm -rf dist/keys/a"]) {
    assert.equal(read(command, DIST, { restrictedFolders }).command, command, command);
  }
  assert.equal(read("rm -rf src", DIST, { restrictedFolders }).command, "true");
});

it("asks for everything when the home folder is the project", () => {
  assert.equal(read("rm -rf dist", {}, { cwd: HOME }).command, "rm -rf dist");
});
