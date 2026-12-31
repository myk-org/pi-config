import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { beforeEach } from "node:test";

/** A folder has no data. Hard links share one entry. */
interface Entry { data?: Buffer; mode: number; mtimeMs: number; ino: number }
type Target = string | URL;

let entries = new Map<string, Entry>();
const watchers = new Set<{ dir: string; notify: (name: string) => void }>();
let made = 0;
let inodes = 0;

const key = (target: Target) => path.resolve(target instanceof URL ? target.pathname : String(target));
const fail = (code: string, target: unknown): never => {
  throw Object.assign(new Error(`${code}: ${String(target)}`), { code });
};
const find = (target: Target): Entry => entries.get(key(target)) ?? fail("ENOENT", target);
const entry = (mode: number, data?: Buffer): Entry => ({ data, mode, mtimeMs: Date.now(), ino: ++inodes });
const children = (dir: string) => [...entries.keys()].filter((file) => file !== dir && path.dirname(file) === dir);

function changed(file: string): void {
  for (const watcher of watchers) {
    if (watcher.dir === path.dirname(file)) setImmediate(() => { if (watchers.has(watcher)) watcher.notify(path.basename(file)); });
  }
}

function put(target: Target, value: Entry): void {
  const file = key(target);
  if (find(path.dirname(file)).data) fail("ENOTDIR", target);
  entries.set(file, value);
  changed(file);
}

function drop(file: string): void {
  entries.delete(file);
  changed(file);
}

function stat(target: Target, options?: { throwIfNoEntry?: boolean; bigint?: boolean }) {
  if (options?.throwIfNoEntry === false && !entries.has(key(target))) return undefined;
  const { data, mode, mtimeMs, ino } = find(target);
  const numbers = { size: data?.length ?? 0, mode, mtimeMs, ctimeMs: mtimeMs, ino, dev: 1, uid: process.getuid?.() ?? 0 };
  const ns = BigInt(Math.trunc(mtimeMs)) * 1_000_000n;
  return {
    isFile: () => data !== undefined, isDirectory: () => data === undefined, isSymbolicLink: () => false,
    ...(options?.bigint
      ? { ...Object.fromEntries(Object.entries(numbers).map(([name, value]) => [name, BigInt(Math.trunc(value))])), mtimeNs: ns, ctimeNs: ns }
      : numbers),
    mtime: new Date(mtimeMs),
  };
}

function mkdirSync(target: Target, options?: { recursive?: boolean; mode?: number }): void {
  const dir = key(target);
  if (entries.has(dir)) {
    if (options?.recursive && !find(dir).data) return;
    fail("EEXIST", target);
  }
  if (options?.recursive && !entries.has(path.dirname(dir))) mkdirSync(path.dirname(dir), options);
  put(dir, entry(options?.mode ?? 0o755));
}

function writeFileSync(target: Target, data: string | Uint8Array, options?: { mode?: number; flag?: string } | string): void {
  const { mode, flag } = typeof options === "object" ? options : {};
  const old = entries.get(key(target));
  if (old && flag?.includes("x")) fail("EEXIST", target);
  if (old && !old.data) fail("EISDIR", target);
  const added = Buffer.from(data as string);
  const next = flag?.startsWith("a") && old ? Buffer.concat([old.data!, added]) : added;
  if (old) {
    Object.assign(old, { data: next, mtimeMs: Date.now() });
    changed(key(target));
  } else put(target, entry(mode ?? 0o644, next));
}

const fileSystem = {
  existsSync: (target: Target) => entries.has(key(target)),
  statSync: stat,
  lstatSync: stat,
  realpathSync: (target: Target) => { find(target); return key(target); },
  readlinkSync: (target: Target) => { find(target); return fail("EINVAL", target); },
  accessSync: (target: Target, wanted = 0) => { if (((find(target).mode >> 6) & wanted) !== wanted) fail("EACCES", target); },
  readFileSync: (target: Target, options?: BufferEncoding | { encoding?: BufferEncoding }) => {
    const data = find(target).data ?? fail("EISDIR", target);
    const encoding = typeof options === "string" ? options : options?.encoding;
    return encoding ? data.toString(encoding) : Buffer.from(data);
  },
  writeFileSync,
  appendFileSync: (target: Target, data: string) => writeFileSync(target, data, { flag: "a" }),
  mkdirSync,
  mkdtempSync: (prefix: string) => {
    const dir = `${prefix}${String(++made).padStart(6, "0")}`;
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  },
  readdirSync: (target: Target, options?: { withFileTypes?: boolean }) => {
    if (find(target).data) fail("ENOTDIR", target);
    const dir = key(target);
    return children(dir).sort().map((file) =>
      options?.withFileTypes ? { ...stat(file), name: path.basename(file), parentPath: dir } : path.basename(file));
  },
  renameSync: (from: Target, to: Target) => {
    const [source, dest] = [key(from), key(to)];
    const moved = find(from);
    if (!moved.data && children(dest).length > 0) fail("ENOTEMPTY", to);
    put(to, moved);
    for (const file of [...entries.keys()].filter((name) => name.startsWith(source + path.sep))) {
      entries.set(dest + file.slice(source.length), entries.get(file)!);
      entries.delete(file);
    }
    if (source !== dest) drop(source);
  },
  linkSync: (from: Target, to: Target) => { if (entries.has(key(to))) fail("EEXIST", to); put(to, find(from)); },
  unlinkSync: (target: Target) => { if (!find(target).data) fail("EISDIR", target); drop(key(target)); },
  rmSync: (target: Target, options?: { recursive?: boolean; force?: boolean }) => {
    const file = key(target);
    if (!entries.has(file)) return options?.force ? undefined : fail("ENOENT", target);
    if (!find(file).data && !options?.recursive) fail("ERR_FS_EISDIR", target);
    for (const name of [...entries.keys()]) if (name.startsWith(file + path.sep)) entries.delete(name);
    drop(file);
  },
  utimesSync: (target: Target, _atime: unknown, mtime: Date | number) => {
    find(target).mtimeMs = mtime instanceof Date ? mtime.getTime() : mtime * 1000;
  },
  watch: (target: Target, _options: unknown, listener: (type: string, name: string) => void) => {
    find(target);
    const watcher = { dir: key(target), notify: (name: string) => listener("change", name) };
    watchers.add(watcher);
    return Object.assign(new EventEmitter(), { close: () => { watchers.delete(watcher); }, unref: () => {}, ref: () => {} });
  },
};

/**
 * Replaces the file system of this process by one in memory, and lets no program start. Each test begins with
 * nothing but an empty temporary folder. Call it once, at the top of a test file: `fs` in the test and in the
 * code under test is then the fake. Read real sources and load modules before.
 */
export function useMemoryFileSystem(): void {
  const reset = () => {
    entries = new Map([["/", entry(0o755)]]);
    watchers.clear();
    mkdirSync(os.tmpdir(), { recursive: true });
  };
  reset();
  beforeEach(() => {
    reset();
    syncBuiltinESMExports(); // The test before may have put its own fakes into named imports.
  });
  Object.assign(fs, fileSystem);
  fs.promises.access = async (target, mode) => fileSystem.accessSync(target as Target, mode);
  for (const name of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"] as const) {
    Object.assign(childProcess, { [name]: (program: unknown) => fail("ENOENT", `spawn ${String(program)}`) });
  }
  syncBuiltinESMExports();
}
