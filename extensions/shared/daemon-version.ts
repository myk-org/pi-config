/** Which pi-config version a process runs. Servers report it in `/api/health`, so a session can find one with old code. */
import * as fs from "node:fs";
import * as path from "node:path";
import { resolvePackageRoot } from "./package-root.ts";

function readVersion(): string | undefined {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(resolvePackageRoot(import.meta.url), "package.json"), "utf8"));
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Read once when the process starts: after an update the file on disk names the new version, not the running one. */
export const RUNNING_VERSION = readVersion();

/** A server that reports no version is from before it was reported. */
export function isOlderVersion(server: unknown, own: string | undefined): boolean {
  const parse = (version: string) => version.split(/[.-]/).slice(0, 3).map(Number);
  if (!own || parse(own).some(Number.isNaN)) return false;
  if (typeof server !== "string") return true;
  const [theirs, ours] = [parse(server), parse(own)];
  const at = ours.findIndex((part, i) => part !== theirs[i]);
  return at !== -1 && theirs[at]! < ours[at]!;
}
