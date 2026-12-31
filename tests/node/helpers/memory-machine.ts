/**
 * An in-memory machine for a whole test file: files, network and programs (#2387).
 *
 * Import it before everything else, so that it is in place when the code under test loads:
 *
 *   import "../helpers/memory-machine.js";
 *
 * Files live in memory, `listen` and connections are linked streams, and no program can be started. Real HTTP and
 * WebSocket code runs on top. Only source files of the repository can still be read, because the module loader needs them.
 * What is not supported throws, so a test never reaches the real machine by accident.
 */
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(import.meta.dirname, "../../..");
const real = { ...fs };

const fail = (code: string, call: string, target: unknown): never => {
  throw Object.assign(new Error(`${code}: ${call} '${String(target)}'`), { code, syscall: call, path: String(target), errno: -(os.constants.errno as any)[code] });
};

// ---------------------------------------------------------------- files

interface Entry {
  type: "file" | "dir" | "link";
  data: Buffer;
  children: Map<string, Entry>;
  target: string;
  mode: number;
  mtimeMs: number;
  ino: number;
  nlink: number;
}
let nextIno = 1;
const entry = (type: Entry["type"], mode: number): Entry => ({
  type, mode, data: Buffer.alloc(0), children: new Map(), target: "", mtimeMs: Date.now(), ino: nextIno++, nlink: 1,
});
const root = entry("dir", 0o755);

const toPath = (target: unknown): string =>
  path.resolve(target instanceof URL ? fileURLToPath(target) : Buffer.isBuffer(target) ? target.toString() : String(target));

interface Place { parent: Entry; name: string; node: Entry | undefined; full: string }

/** Walks to `target`, through links. The last part may be missing; `follow` decides about a link there. */
function find(call: string, target: unknown, follow = true, depth = 0): Place {
  if (depth > 40) fail("ELOOP", call, target);
  const parts = toPath(target).split("/").filter(Boolean);
  let place: Place = { parent: root, name: "", node: root, full: "/" };
  for (const [i, name] of parts.entries()) {
    const parent = place.node!;
    if (parent.type !== "dir") fail("ENOTDIR", call, target);
    const node = parent.children.get(name);
    const full = path.join(place.full, name);
    const isLast = i === parts.length - 1;
    if (!node && !isLast) fail("ENOENT", call, target);
    place = { parent, name, node, full };
    if (node?.type === "link" && (follow || !isLast)) {
      place = find(call, path.resolve(path.dirname(full), node.target), true, depth + 1);
      if (!place.node && !isLast) fail("ENOENT", call, target);
    }
  }
  return place;
}

const get = (call: string, target: unknown, follow = true): Entry => find(call, target, follow).node ?? fail("ENOENT", call, target);

function tryGet(target: unknown, follow = true): Entry | undefined {
  try {
    return find("stat", target, follow).node;
  } catch {
    return undefined;
  }
}

function put(call: string, target: unknown, node: Entry, follow = false): Entry {
  const place = find(call, target, follow);
  place.parent.children.set(place.name, node);
  place.parent.mtimeMs = Date.now();
  return node;
}

/** Source files for the module loader. Settings, `.git` and all other files of the repository do not exist. */
function isSource(target: unknown): boolean {
  if (typeof target === "number") return false;
  const full = toPath(target);
  if (!full.startsWith(`${REPO}/`) || tryGet(full)) return false;
  const inside = full.slice(REPO.length + 1);
  return !/(?:^|\/)\.(?:pi|git)(?:\/|$)/.test(inside) && (inside.startsWith("node_modules/") || /\.(?:[cm]?[jt]sx?|json|wasm)$/.test(inside));
}

function statOf(node: Entry) {
  const is = (type: Entry["type"]) => () => node.type === type;
  const no = () => false;
  const time = new Date(node.mtimeMs);
  const kind = { file: 0o100000, dir: 0o040000, link: 0o120000 }[node.type];
  return {
    isFile: is("file"), isDirectory: is("dir"), isSymbolicLink: is("link"),
    isSocket: no, isFIFO: no, isBlockDevice: no, isCharacterDevice: no,
    dev: 1, ino: node.ino, mode: kind | node.mode, nlink: node.nlink, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0,
    size: node.type === "link" ? node.target.length : node.data.length, blksize: 4096, blocks: 0,
    atimeMs: node.mtimeMs, mtimeMs: node.mtimeMs, ctimeMs: node.mtimeMs, birthtimeMs: node.mtimeMs, atime: time, mtime: time, ctime: time, birthtime: time,
  };
}

interface Handle { node: Entry; at: number; append: boolean }
const handles = new Map<number, Handle>();
let nextFd = 1000;
const handle = (call: string, fd: unknown): Handle => handles.get(fd as number) ?? fail("EBADF", call, fd);

const encodingOf = (options: any): BufferEncoding | undefined => (typeof options === "string" ? options : options?.encoding) as BufferEncoding | undefined;
const bytes = (data: any, options?: any): Buffer =>
  typeof data === "string" ? Buffer.from(data, encodingOf(options) ?? "utf8") : Buffer.from(data.buffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data);
const dirent = (name: string, folder: string, node: Entry) => ({ name, parentPath: folder, path: folder, ...pickKinds(statOf(node)) });
const pickKinds = ({ isFile, isDirectory, isSymbolicLink, isSocket, isFIFO }: ReturnType<typeof statOf>) => ({ isFile, isDirectory, isSymbolicLink, isSocket, isFIFO });

/** Emits a change to every `fs.watch` of the file or its folder. */
const watchers = new Set<{ target: string; emitter: EventEmitter }>();
function changed(target: unknown, event = "change"): void {
  const full = toPath(target);
  for (const { target: watched, emitter } of watchers) {
    if (watched === full || watched === path.dirname(full)) queueMicrotask(() => emitter.emit("change", event, path.basename(full)));
  }
}

function openFile(call: string, target: unknown, flags: string | number = "r", mode = 0o666): Handle {
  const { O_CREAT, O_EXCL, O_TRUNC, O_APPEND, O_NOFOLLOW } = fs.constants;
  const bits = typeof flags === "number" ? flags : 0;
  const text = typeof flags === "string" ? flags : "";
  const creates = /[wa]/.test(text) || (bits & O_CREAT) !== 0;
  const isNew = text.includes("x") || (bits & O_EXCL) !== 0;
  const place = find(call, target, !isNew);
  let { node } = place;
  if (node && isNew) fail("EEXIST", call, target);
  if (bits & O_NOFOLLOW && tryGet(target, false)?.type === "link") fail("ELOOP", call, target);
  if (!node) {
    if (!creates) fail("ENOENT", call, target);
    node = entry("file", mode & ~0o022);
    place.parent.children.set(place.name, node);
    changed(target, "rename");
  }
  if (node!.type === "dir" && creates) fail("EISDIR", call, target);
  if (text.startsWith("w") || bits & O_TRUNC) node!.data = Buffer.alloc(0);
  return { node: node!, at: 0, append: text.startsWith("a") || (bits & O_APPEND) !== 0 };
}

function writeAt(to: Handle, data: Buffer, position?: number | null): number {
  const at = to.append ? to.node.data.length : (position ?? to.at);
  const size = Math.max(to.node.data.length, at + data.length);
  const whole = Buffer.alloc(size);
  to.node.data.copy(whole);
  data.copy(whole, at);
  to.node.data = whole;
  to.node.mtimeMs = Date.now();
  if (position == null) to.at = at + data.length;
  return data.length;
}

const writeAll = (call: string, flag: string) => (target: any, data: any, options?: any) => {
  if (target === 1 || target === 2) return (real as any)[call](target, data, options);
  const to = typeof target === "number" ? handle(call, target) : openFile("open", target, options?.flag ?? flag, options?.mode);
  writeAt(to, bytes(data, options));
  if (typeof target !== "number") changed(target);
};

function remove(call: string, target: unknown): void {
  const place = find(call, target, false);
  if (!place.node) fail("ENOENT", call, target);
  place.node!.nlink--;
  place.parent.children.delete(place.name);
  place.parent.mtimeMs = Date.now();
  changed(target, "rename");
}

function copyTree(from: string, to: string, options: any): void {
  if (options?.filter && !options.filter(from, to)) return;
  const node = get("cp", from, options?.dereference === true);
  if (node.type === "dir") {
    if (!options?.recursive) fail("ERR_FS_EISDIR", "cp", from);
    memory.mkdirSync(to, { recursive: true });
    for (const name of node.children.keys()) copyTree(path.join(from, name), path.join(to, name), options);
  } else {
    if (tryGet(to, false) && options?.force === false) return void (options?.errorOnExist && fail("ERR_FS_CP_EEXIST", "cp", to));
    memory.mkdirSync(path.dirname(to), { recursive: true });
    put("cp", to, { ...node, ino: nextIno++, nlink: 1, data: Buffer.from(node.data), mtimeMs: Date.now() });
  }
}

const memory = {
  existsSync: (target: any) => { try { return tryGet(target) !== undefined; } catch { return false; } },
  accessSync: (target: any, mode = 0) => {
    const node = get("access", target);
    if ((mode & fs.constants.X_OK && !(node.mode & 0o100)) || (mode & fs.constants.W_OK && !(node.mode & 0o200)) || (mode & fs.constants.R_OK && !(node.mode & 0o400))) fail("EACCES", "access", target);
  },
  statSync: (target: any, options?: any) => (options?.throwIfNoEntry === false && !tryGet(target) ? undefined : statOf(get("stat", target))),
  lstatSync: (target: any, options?: any) => (options?.throwIfNoEntry === false && !tryGet(target, false) ? undefined : statOf(get("lstat", target, false))),
  fstatSync: (fd: any) => statOf(handle("fstat", fd).node),
  realpathSync: (target: any) => { const place = find("realpath", target); return place.node ? place.full : fail("ENOENT", "realpath", target); },
  readFileSync: (target: any, options?: any) => {
    const node = typeof target === "number" ? handle("read", target).node : get("open", target);
    if (node.type === "dir") fail("EISDIR", "read", target);
    if (!(node.mode & 0o400)) fail("EACCES", "open", target);
    const encoding = encodingOf(options);
    return encoding ? node.data.toString(encoding) : Buffer.from(node.data);
  },
  writeFileSync: writeAll("writeFileSync", "w"),
  appendFileSync: writeAll("appendFileSync", "a"),
  mkdirSync: (target: any, options?: any) => {
    const mode = (typeof options === "number" ? options : options?.mode) ?? 0o777;
    if (!options?.recursive) {
      if (tryGet(target, false)) fail("EEXIST", "mkdir", target);
      put("mkdir", target, entry("dir", mode & ~0o022));
      return undefined;
    }
    let first: string | undefined;
    let at = "/";
    for (const name of toPath(target).split("/").filter(Boolean)) {
      at = path.join(at, name);
      const node = tryGet(at);
      if (node && node.type !== "dir") fail(at === toPath(target) ? "EEXIST" : "ENOTDIR", "mkdir", target);
      if (!node) { put("mkdir", at, entry("dir", mode & ~0o022)); first ??= at; }
    }
    return first;
  },
  mkdtempSync: (prefix: any) => {
    const target = `${String(prefix)}${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
    put("mkdtemp", target, entry("dir", 0o700));
    return target;
  },
  readdirSync: (target: any, options?: any): any[] => {
    const node = get("scandir", target);
    if (node.type !== "dir") fail("ENOTDIR", "scandir", target);
    const found: any[] = [];
    const walk = (folder: Entry, at: string, prefix: string) => {
      for (const [name, child] of [...folder.children].sort(([a], [b]) => (a < b ? -1 : 1))) {
        found.push(options?.withFileTypes ? dirent(name, at, child) : prefix + name);
        if (options?.recursive && child.type === "dir") walk(child, path.join(at, name), `${prefix}${name}/`);
      }
    };
    walk(node, String(target), "");
    return found;
  },
  opendirSync: (target: any) => {
    const left = memory.readdirSync(target, { withFileTypes: true });
    const close = () => undefined;
    const next = () => left.shift() ?? null;
    return { path: String(target), readSync: next, read: async () => next(), closeSync: close, close: async () => close(), async *[Symbol.asyncIterator]() { yield* left; } };
  },
  rmSync: (target: any, options?: any) => {
    const node = tryGet(target, false);
    if (!node) return options?.force ? undefined : fail("ENOENT", "rm", target);
    if (node.type === "dir" && !options?.recursive) fail("ERR_FS_EISDIR", "rm", target);
    return remove("rm", target);
  },
  rmdirSync: (target: any) => {
    const node = get("rmdir", target, false);
    if (node.type !== "dir") fail("ENOTDIR", "rmdir", target);
    if (node.children.size > 0) fail("ENOTEMPTY", "rmdir", target);
    remove("rmdir", target);
  },
  unlinkSync: (target: any) => {
    if (get("unlink", target, false).type === "dir") fail("EISDIR", "unlink", target);
    remove("unlink", target);
  },
  renameSync: (from: any, to: any) => {
    const node = get("rename", from, false);
    const old = tryGet(to, false);
    if (old && old !== node) {
      if (old.type === "dir" && node.type !== "dir") fail("EISDIR", "rename", to);
      if (old.type !== "dir" && node.type === "dir") fail("ENOTDIR", "rename", to);
      if (old.children.size > 0) fail("ENOTEMPTY", "rename", to);
      old.nlink--;
    }
    find("rename", to, false);
    const source = find("rename", from, false);
    source.parent.children.delete(source.name);
    put("rename", to, node);
    changed(from, "rename");
    changed(to, "rename");
  },
  copyFileSync: (from: any, to: any, mode = 0) => {
    const node = isSource(from) ? { data: real.readFileSync(from), mode: 0o644, type: "file" } : get("copyfile", from);
    if (node.type === "dir") fail("EISDIR", "copyfile", from);
    const target = openFile("copyfile", to, mode & fs.constants.COPYFILE_EXCL ? "wx" : "w", node.mode);
    writeAt(target, node.data as Buffer);
    changed(to);
  },
  cpSync: (from: any, to: any, options?: any) => copyTree(toPath(from), toPath(to), options),
  symlinkSync: (target: any, at: any) => {
    if (tryGet(at, false)) fail("EEXIST", "symlink", at);
    put("symlink", at, Object.assign(entry("link", 0o777), { target: String(target) }));
  },
  readlinkSync: (target: any) => { const node = get("readlink", target, false); return node.type === "link" ? node.target : fail("EINVAL", "readlink", target); },
  linkSync: (from: any, at: any) => {
    if (tryGet(at, false)) fail("EEXIST", "link", at);
    const node = get("link", from, false);
    node.nlink++;
    put("link", at, node);
  },
  chmodSync: (target: any, mode: number) => { get("chmod", target).mode = mode & 0o7777; },
  fchmodSync: (fd: any, mode: number) => { handle("fchmod", fd).node.mode = mode & 0o7777; },
  utimesSync: (target: any, _atime: any, mtime: any) => { get("utime", target).mtimeMs = mtime instanceof Date ? mtime.getTime() : Number(mtime) * 1000; },
  truncateSync: (target: any, length = 0) => { const node = get("open", target); node.data = Buffer.from(node.data.subarray(0, length)); },
  openSync: (target: any, flags?: any, mode?: any) => { handles.set(++nextFd, openFile("open", target, flags, mode)); return nextFd; },
  closeSync: (fd: any) => { handle("close", fd); handles.delete(fd); },
  fsyncSync: (fd: any) => { handle("fsync", fd); },
  fdatasyncSync: (fd: any) => { handle("fdatasync", fd); },
  ftruncateSync: (fd: any, length = 0) => { const { node } = handle("ftruncate", fd); node.data = Buffer.from(node.data.subarray(0, length)); },
  readSync: (fd: any, buffer: any, offset?: any, length?: number, position?: any) => {
    const from = handle("read", fd);
    const options = typeof offset === "object" && offset ? offset : { offset, length, position };
    const at = options.position == null ? from.at : Number(options.position);
    const start = options.offset ?? 0;
    const count = from.node.data.copy(buffer, start, at, at + (options.length ?? buffer.byteLength - start));
    if (options.position == null) from.at += count;
    return count;
  },
  writeSync: (fd: any, data: any, offset?: any, length?: any, position?: any) => {
    if (fd === 1 || fd === 2) return (real.writeSync as any)(fd, data, offset, length, position);
    if (typeof data === "string") return writeAt(handle("write", fd), Buffer.from(data, length ?? "utf8"), offset);
    const start = offset ?? 0;
    return writeAt(handle("write", fd), bytes(data).subarray(start, start + (length ?? data.byteLength - start)), position);
  },
};

/** These may also look at source files. */
const READS = ["existsSync", "accessSync", "statSync", "lstatSync", "realpathSync", "readFileSync", "readlinkSync", "openSync", "readdirSync"];
/** Descriptors of source files. Node's own `readFileSync` opens, reads and closes through these functions. */
const sourceFds = new Set<number>();
const READS_OPEN_FILE = ["closeSync", "readSync", "fstatSync", "readFileSync"];
const isReal = (sync: string, [target, flags = "r"]: any[]): boolean => {
  if (typeof target === "number") return sourceFds.has(target) && READS_OPEN_FILE.includes(sync);
  return READS.includes(sync) && isSource(target) && (sync !== "openSync" || flags === "r" || flags === fs.constants.O_RDONLY);
};
function callReal(sync: string, args: any[]): any {
  const result = (real as any)[sync](...args);
  if (sync === "openSync") sourceFds.add(result);
  if (sync === "closeSync") sourceFds.delete(args[0]);
  return result;
}

function watch(target: any, options?: any, listener?: any): EventEmitter {
  get("watch", target);
  const emitter: any = new EventEmitter();
  const onChange = typeof options === "function" ? options : listener;
  if (onChange) emitter.on("change", onChange);
  const watcher = { target: toPath(target), emitter };
  watchers.add(watcher);
  return Object.assign(emitter, { close: () => { watchers.delete(watcher); }, ref: () => emitter, unref: () => emitter });
}

function installFiles(): void {
  const target = fs as any;
  const isClass = (name: string) => /^[A-Z_]/.test(name) || name === "constants" || name === "promises";
  const known = memory as Record<string, (...args: any[]) => any>;
  for (const name of Object.keys(real)) {
    if (isClass(name) || typeof (real as any)[name] !== "function") continue;
    const sync = name.endsWith("Sync") ? name : `${name}Sync`;
    const run = known[sync]
      ? (...args: any[]) => (isReal(sync, args) ? callReal(sync, args) : known[sync]!(...args))
      : () => { throw new Error(`memory-machine does not support fs.${name}`); };
    if (name === sync) target[name] = run;
    else if (name === "exists") target[name] = (at: any, done: any) => queueMicrotask(() => done(run(at)));
    else target[name] = (...args: any[]) => {
      const done = args.pop();
      let result: any;
      let error: unknown = null;
      try { result = run(...args); } catch (err) { error = err; }
      // `read` and `write` also give the buffer back.
      setImmediate(() => (error ? done(error) : name === "read" || name === "write" ? done(null, result, args[1]) : done(null, result)));
    };
  }
  target.realpathSync.native = target.realpathSync;
  target.realpath.native = target.realpath;
  target.watch = watch;
  for (const name of Object.keys(fs.promises)) {
    if (name === "constants") continue;
    // `open` would have to give a `FileHandle`.
    const run = name === "open" ? undefined : target[`${name}Sync`];
    (fs.promises as any)[name] = async (...args: any[]) => {
      if (!run) throw new Error(`memory-machine does not support fs.promises.${name}`);
      return run(...args);
    };
  }
  memory.mkdirSync("/dev", { recursive: true });
  for (const folder of [REPO, process.cwd(), os.homedir(), os.tmpdir(), "/tmp"]) memory.mkdirSync(folder, { recursive: true });
}

// -------------------------------------------------------------- network

/** Keeps the process alive, as an open socket or a listening server does. */
const stayAlive = (): NodeJS.Timeout => setInterval(() => {}, 2 ** 30);

/** One end of a connection. What is written to it comes out of `other`. */
class Wire extends Duplex {
  other!: Wire;
  connecting = false;
  remoteAddress = "127.0.0.1";
  remoteFamily = "IPv4";
  remotePort = 0;
  localAddress = "127.0.0.1";
  localPort = 0;
  private idle: NodeJS.Timeout | undefined;
  private idleMs = 0;
  private readonly alive = stayAlive();
  override _read(): void {}
  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    if (this.connecting) return void this.once("connect", () => this._write(chunk, encoding, done));
    this.touch();
    setImmediate(() => {
      if (!this.other.destroyed && !this.other.readableEnded) { this.other.touch(); this.other.push(chunk); }
      done();
    });
  }
  override _final(done: () => void): void {
    if (this.connecting) return void this.once("connect", () => this._final(done));
    setImmediate(() => { if (!this.other.destroyed) this.other.push(null); done(); });
  }
  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    clearTimeout(this.idle);
    clearInterval(this.alive);
    // The other side reads the end, and may still have to answer.
    setImmediate(() => { if (this.other && !this.other.destroyed && !this.other.readableEnded) this.other.push(null); });
    done(error);
  }
  touch(): void {
    clearTimeout(this.idle);
    if (this.idleMs > 0 && !this.destroyed) this.idle = setTimeout(() => this.emit("timeout"), this.idleMs).unref();
  }
  setTimeout(ms: number, onTimeout?: () => void): this {
    if (onTimeout) { if (ms > 0) this.once("timeout", onTimeout); else this.off("timeout", onTimeout); }
    this.idleMs = ms;
    this.touch();
    return this;
  }
  destroySoon(): void { if (this.writableFinished) this.destroy(); else this.end(() => this.destroy()); }
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  address() { return { address: this.localAddress, port: this.localPort, family: "IPv4" }; }
  ref(): this { this.alive.ref(); return this; }
  unref(): this { this.alive.unref(); return this; }
}

/** By port, or by path for a Unix socket. */
const servers = new Map<number | string, net.Server>();
const addresses = new WeakMap<net.Server, { key: number | string; address: string; alive: NodeJS.Timeout }>();
const wires = new WeakMap<net.Server, Set<Wire>>();
let nextPort = 40_000;
/** Whether a server that listens on `address` gets a connection to `host`. */
function reaches(address: string, host: string): boolean {
  if (address === "::" || address === host) return true;
  if (address === "0.0.0.0") return !host.includes(":");
  return (address === "localhost" || host === "localhost") && [address, host].some((at) => at === "127.0.0.1" || at === "::1");
}
const LOOPBACK = /^(?:localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|::)$/;

const optionsOf = (args: any[]) => (typeof args[0] === "object" && args[0] ? args[0] : typeof args[0] === "string" && !/^\d+$/.test(args[0]) ? { path: args[0] } : { port: Number(args[0] ?? 0), host: typeof args[1] === "string" ? args[1] : undefined });

function connect(...args: any[]): Wire {
  const options = optionsOf(args);
  const key = options.path ?? Number(options.port);
  const client = new Wire({ allowHalfOpen: false });
  client.connecting = true;
  const onConnect = args.find((arg) => typeof arg === "function");
  if (onConnect) client.once("connect", onConnect);
  setImmediate(() => {
    if (client.destroyed) return;
    const host = options.host ?? options.hostname ?? "127.0.0.1";
    const found = servers.get(key);
    const server = found && (options.path || (LOOPBACK.test(String(host)) && reaches(addresses.get(found)!.address, String(host)))) ? found : undefined;
    client.connecting = false;
    if (!server) {
      const code = options.path ? "ENOENT" : "ECONNREFUSED";
      client.destroy(Object.assign(new Error(`connect ${code} ${options.path ?? `${host}:${key}`}`), { code, syscall: "connect", address: host, port: options.port }));
      return;
    }
    const peer = new Wire({ allowHalfOpen: true });
    client.other = peer;
    peer.other = client;
    client.remotePort = peer.localPort = Number(key) || 0;
    client.localPort = peer.remotePort = nextPort++;
    const open = wires.get(server)!;
    open.add(peer);
    peer.once("close", () => open.delete(peer));
    server.emit("connection", peer);
    client.emit("connect");
    client.emit("ready");
  });
  return client;
}

function installNetwork(): void {
  const proto = net.Server.prototype as any;
  proto.listen = function (this: net.Server, ...args: any[]) {
    const options = optionsOf(args);
    const onListening = args.find((arg) => typeof arg === "function");
    if (onListening) this.once("listening", onListening);
    const key = options.path ?? (Number(options.port) || nextPort++);
    if (servers.has(key)) {
      queueMicrotask(() => this.emit("error", Object.assign(new Error(`listen EADDRINUSE: ${key}`), { code: "EADDRINUSE", syscall: "listen", port: key })));
      return this;
    }
    servers.set(key, this);
    addresses.set(this, { key, address: options.host ?? "::", alive: stayAlive() });
    wires.set(this, new Set());
    queueMicrotask(() => this.emit("listening"));
    return this;
  };
  proto.address = function (this: net.Server) {
    const at = addresses.get(this);
    return !at ? null : typeof at.key === "string" ? at.key : { port: at.key, address: at.address, family: at.address.includes(":") ? "IPv6" : "IPv4" };
  };
  Object.defineProperty(proto, "listening", { configurable: true, get(this: net.Server) { return addresses.has(this); }, set() {} });
  proto.close = function (this: net.Server, done?: (err?: Error) => void) {
    const at = addresses.get(this);
    if (!at) {
      if (done) queueMicrotask(() => done(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })));
      return this;
    }
    if (done) this.once("close", done);
    servers.delete(at.key);
    clearInterval(at.alive);
    addresses.delete(this);
    const open = wires.get(this)!;
    let closed = false;
    const finish = () => {
      if (closed || open.size > 0) return;
      closed = true;
      this.emit("close");
    };
    for (const wire of open) wire.once("close", () => setImmediate(finish));
    if (open.size === 0) queueMicrotask(finish);
    return this;
  };
  proto.getConnections = function (this: net.Server, done: (err: null, count: number) => void) { queueMicrotask(() => done(null, wires.get(this)?.size ?? 0)); };
  proto.ref = function (this: net.Server) { addresses.get(this)?.alive.ref(); return this; };
  proto.unref = function (this: net.Server) { addresses.get(this)?.alive.unref(); return this; };
  (net as any).connect = (net as any).createConnection = connect;
  (http.Agent.prototype as any).createConnection = connect;
  net.Socket.prototype.connect = () => { throw new Error("memory-machine does not support a socket of its own: use net.connect"); };
}

// ------------------------------------------------------------- programs

const noProgram = (name: unknown) => Object.assign(new Error(`spawn ${String(name)} ENOENT`), { code: "ENOENT", errno: -2, syscall: `spawn ${String(name)}`, path: String(name) });

/** No program is installed on this machine. */
function installPrograms(): void {
  const target = childProcess as any;
  target.execFileSync = target.execSync = (name: unknown) => { throw noProgram(name); };
  target.spawnSync = (name: unknown) => ({ pid: 0, status: null, signal: null, output: null, stdout: null, stderr: null, error: noProgram(name) });
  const start = (name: unknown, ...rest: any[]) => {
    const child: any = new EventEmitter();
    const stream = () => { const end = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } }); end.push(null); return end; };
    Object.assign(child, { pid: undefined, exitCode: null, signalCode: null, stdin: stream(), stdout: stream(), stderr: stream(), kill: () => false, ref() {}, unref() {} });
    const done = rest.find((arg) => typeof arg === "function");
    setImmediate(() => { const error = noProgram(name); if (done) done(error, "", ""); else child.emit("error", error); child.emit("close", -2, null); });
    return child;
  };
  target.spawn = target.exec = target.execFile = start;
  target.fork = (name: unknown) => { throw noProgram(name); };
  // Only this process runs. A test that expects a signal mocks `process.kill`.
  process.kill = (pid, signal) => {
    if (pid !== process.pid) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH", errno: -3, syscall: "kill" });
    if (signal !== 0) throw new Error("memory-machine does not send signals");
    return true;
  };
}

installFiles();
installNetwork();
installPrograms();
syncBuiltinESMExports();
