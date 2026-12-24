/**
 * Shared remote-caller redaction helpers for Usage payloads.
 *
 * Project keys are replaced with a stable opaque digest (`pk_<sha256-16>`) so
 * remote UIs can round-trip `project` / `active_days_project` filters without
 * learning host-absolute paths. The hub resolves the digest back to the full
 * key before querying SQLite.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as crypto from "node:crypto";
import * as path from "node:path";

const PROJECT_KEY_PREFIX = "pk_";

export function usageProjectKeyDigest(projectKey: string): string {
  return `${PROJECT_KEY_PREFIX}${crypto.createHash("sha256").update(projectKey).digest("hex").slice(0, 16)}`;
}

export function isOpaqueUsageProjectKey(value: string): boolean {
  return value.startsWith(PROJECT_KEY_PREFIX);
}

export function redactUsageProjectKeyForRemote(projectKey: string): string {
  const trimmed = (projectKey || "").trim();
  if (!trimmed) return projectKey;
  return usageProjectKeyDigest(trimmed);
}

export function redactUsagePathForRemote(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return value;
  const isAbsolute = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isAbsolute) return value;
  return path.posix.basename(trimmed.replaceAll("\\", "/")) || ".";
}
