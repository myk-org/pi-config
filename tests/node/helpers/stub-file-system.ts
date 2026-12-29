import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** Replaces the file system and child processes: no file exists, and only `links` lead somewhere else. */
export function stubFileSystem(t: any, links: Record<string, string> = {}): void {
  const missing = (target: unknown): never => {
    throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: "ENOENT" });
  };
  const lstat = (target: unknown): unknown =>
    String(target) in links ? { isSymbolicLink: () => true, isDirectory: () => false } : missing(target);
  t.mock.method(fs, "lstatSync", lstat);
  t.mock.method(fs, "readlinkSync", (target: unknown) => links[String(target)] ?? missing(target));
  t.mock.method(fs, "statSync", (target: unknown, options?: { throwIfNoEntry?: boolean }) =>
    options?.throwIfNoEntry === false ? undefined : missing(target),
  );
  for (const name of ["readFileSync", "readdirSync", "opendirSync", "openSync"] as const) {
    t.mock.method(fs, name, missing);
  }
  for (const name of ["execFileSync", "spawnSync"] as const) t.mock.method(childProcess, name, missing);
  for (const name of ["mkdirSync", "writeFileSync", "appendFileSync"] as const) t.mock.method(fs, name, () => undefined);
  t.mock.method(fs, "existsSync", () => false);
  t.mock.method(fs, "realpathSync", (target: unknown) => links[String(target)] ?? String(target));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}
