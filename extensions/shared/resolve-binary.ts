/**
 * Shared binary resolution helpers.
 *
 * In-process PATH scan for resolving CLI binaries. Avoids spawnSync("which")
 * on hot paths.
 *
 * @module shared/resolve-binary
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Cache keyed by `${binary}\0${PATH}` — successful resolves only. */
const resolveBinaryCache = new Map<string, string>();

function isExecutable(filePath: string): boolean {
  try {
    // Directories are often X_OK (searchable); only regular files are binaries.
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function finalizeResolved(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * Resolve a binary name (or path) via an in-process PATH scan.
 * Avoids spawnSync("which") on auth/filter hot paths.
 * Returns realpath when possible, null if missing.
 */
export function resolveBinary(binary: string): string | null {
  if (!binary) return null;

  const pathEnv = process.env.PATH ?? "";
  const cacheKey = `${binary}\0${pathEnv}`;
  const cached = resolveBinaryCache.get(cacheKey);
  if (cached !== undefined) {
    if (isExecutable(cached)) return cached;
    resolveBinaryCache.delete(cacheKey);
  }

  // Absolute or explicit relative path — check directly (mirrors `which /path`).
  const candidates = isAbsolute(binary) || binary.includes("/")
    ? [binary]
    : pathEnv.split(":").filter(Boolean).map((dir) => join(dir, binary));
  const found = candidates.find(isExecutable);
  // Do not cache misses — mid-session install with same PATH must rediscover.
  if (found === undefined) return null;
  const resolved = finalizeResolved(found);
  resolveBinaryCache.set(cacheKey, resolved);
  return resolved;
}
