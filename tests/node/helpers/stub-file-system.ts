import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** Replaces the file system and child processes: only `files` (path to content) exist, and only `links` lead somewhere else. */
export function stubFileSystem(t: any, links: Record<string, string> = {}, files: Record<string, string> = {}): void {
  const missing = (target: unknown): never => {
    throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: "ENOENT" });
  };
  const file = (target: unknown) => ({
    isFile: () => true, isSymbolicLink: () => false, isDirectory: () => false, size: files[String(target)]!.length,
  });
  const lstat = (target: unknown): unknown =>
    String(target) in links ? { isSymbolicLink: () => true, isDirectory: () => false } : String(target) in files ? file(target) : missing(target);
  t.mock.method(fs, "lstatSync", lstat);
  t.mock.method(fs, "readlinkSync", (target: unknown) => links[String(target)] ?? missing(target));
  t.mock.method(fs, "statSync", (target: unknown, options?: { throwIfNoEntry?: boolean }) =>
    String(target) in files ? file(target) : options?.throwIfNoEntry === false ? undefined : missing(target),
  );
  t.mock.method(fs, "readFileSync", (target: unknown) => files[String(target)] ?? missing(target));
  t.mock.method(fs, "openSync", (target: unknown) => String(target) in files ? target : missing(target));
  t.mock.method(fs, "readSync", (target: unknown, to: Buffer, at: number, length: number, from: number) =>
    Buffer.from(files[String(target)]!).copy(to, at, from, from + length));
  t.mock.method(fs, "closeSync", () => undefined);
  for (const name of ["readdirSync", "opendirSync"] as const) {
    t.mock.method(fs, name, missing);
  }
  for (const name of ["execFileSync", "spawnSync"] as const) t.mock.method(childProcess, name, missing);
  for (const name of ["mkdirSync", "writeFileSync", "appendFileSync", "unlinkSync", "renameSync", "rmSync"] as const) t.mock.method(fs, name, () => undefined);
  t.mock.method(fs, "existsSync", (target: unknown) => String(target) in files);
  t.mock.method(fs, "realpathSync", (target: unknown) => links[String(target)] ?? String(target));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}
