/**
 * Shared content-hashed Podman peer image target resolution & inspection helpers.
 *
 * Pure shared module — zero imports from higher extension layers (`orchestrator`,
 * `coms`, `pidash`, etc.), zero `@earendil-works/*` or `typebox` runtime imports,
 * and zero static `.mjs` imports (reload-safe under Pi's jiti `/reload`).
 *
 * Re-exported by `extensions/coms/podman-peer-helpers.ts` and parity-verified
 * against `scripts/podman-peer-image.mjs` by `tests/node/coms/podman-reload-safety.test.ts`.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolvePackageRoot } from "./package-root.js";

const execFileAsync = promisify(execFile);

/** Matches `MIN_PI_VERSION` in `pi-version.ts` without introducing a `logger.ts` -> `project-settings.ts` import cycle. */
const DEFAULT_MIN_PI_VERSION = "1.11.0";

export const DEFAULT_BASE_IMAGE = "registry.fedoraproject.org/fedora:45";
export const IMAGE_REPO = "localhost/pi-peer";

export interface TargetPeerImage {
  baseImage: string;
  piVersion: string;
  hash: string;
  tag: string;
  containerfilePath: string;
  installPyPath: string;
  installSourcesPath: string;
}

export interface PodmanImageTargetOptions {
  baseImage?: string;
  piVersion?: string;
  minVersion?: string;
  packageRoot?: string;
  containerfilePath?: string;
  installPyPath?: string;
  installSourcesPath?: string;
  containerfileContent?: string;
  installPyContent?: string;
  installSourcesContent?: string;
  execFile?: (...args: any[]) => Promise<any>;
  execFileSync?: (...args: any[]) => any;
  logger?: { debug?(...args: unknown[]): void };
}

let cachedHostPiVersion: string | null = null;
let cachedHostPiVersionFailure: { at: number; message: string } | null = null;
const HOST_PI_VERSION_FAILURE_TTL_MS = 30_000;

export function clearCachedHostPiVersion(): void {
  cachedHostPiVersion = null;
  cachedHostPiVersionFailure = null;
}

export { resolvePackageRoot };

export function validateBaseImage(baseImage: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof baseImage !== "string" || !baseImage.trim()) {
    return { ok: false, error: "coms_peer_sandbox_base_image must be a non-empty pinned image reference" };
  }
  const ref = baseImage.trim();
  if (/[\s"'`$;|&<>\\\x00-\x1f]/.test(ref)) {
    return { ok: false, error: `Invalid base image reference: "${ref}"` };
  }
  if (ref.includes("@sha256:")) {
    return /^.+@sha256:[a-f0-9]{64}$/i.test(ref)
      ? { ok: true, value: ref }
      : { ok: false, error: `Invalid digest-pinned base image reference: "${ref}"` };
  }
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  if (lastColon <= lastSlash) {
    return { ok: false, error: `Base image "${ref}" must specify an explicit pinned tag (never untagged or :latest)` };
  }
  const tag = ref.slice(lastColon + 1);
  if (!tag || tag.toLowerCase() === "latest") {
    return { ok: false, error: `Base image "${ref}" must not use floating :latest tag` };
  }
  return { ok: true, value: ref };
}

export function parseSemver(raw: unknown): { version: string; major: number; minor: number; patch: number } | null {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
  };
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

function readPiVersionFromEnvPackageDir(): string | null {
  const dir = (process.env.PI_PACKAGE_DIR || "").trim();
  if (!dir) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    if (pkg?.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") {
      return pkg.version;
    }
  } catch {
    /* fall through */
  }
  return null;
}

function validateParsedPiVersion(raw: string, minVersion: string): string {
  const parsed = parseSemver(raw);
  if (!parsed) {
    throw new Error(
      `Could not parse host Pi version "${raw}"; requires >= ${minVersion}. Run \`pi update\` and restart Pi.`,
    );
  }
  const cmp = compareSemver(parsed.version, minVersion);
  if (cmp === null || cmp < 0) {
    throw new Error(
      `Host Pi version ${parsed.version} is below required minimum ${minVersion}. Run \`pi update\` and restart Pi.`,
    );
  }
  return parsed.version;
}

export async function detectHostPiVersionAsync(
  opts: {
    piVersion?: string;
    minVersion?: string;
    execFile?: (...args: any[]) => Promise<any>;
  } = {},
): Promise<string> {
  const minVersion = opts.minVersion ?? DEFAULT_MIN_PI_VERSION;
  const hasCustomOverride = Boolean(opts.piVersion || opts.execFile);
  if (!hasCustomOverride && cachedHostPiVersion) {
    return validateParsedPiVersion(cachedHostPiVersion, minVersion);
  }

  let raw = opts.piVersion;
  if (!raw && !opts.execFile) {
    raw = readPiVersionFromEnvPackageDir() ?? undefined;
  }
  if (!raw) {
    const execFn = opts.execFile ?? execFileAsync;
    try {
      const out = await execFn("pi", ["--version"], { encoding: "utf8", timeout: 5000 });
      raw = String(typeof out === "string" ? out : out?.stdout ?? "").trim();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not detect host Pi version via \`pi --version\`: ${msg}. Run \`pi update\` and restart Pi.`,
      );
    }
  }
  const version = validateParsedPiVersion(raw, minVersion);
  if (!hasCustomOverride) cachedHostPiVersion = version;
  return version;
}

export function detectHostPiVersionSync(
  opts: {
    piVersion?: string;
    minVersion?: string;
    execFileSync?: (...args: any[]) => any;
  } = {},
): string {
  const minVersion = opts.minVersion ?? DEFAULT_MIN_PI_VERSION;
  const hasCustomOverride = Boolean(opts.piVersion || opts.execFileSync);
  if (!hasCustomOverride && cachedHostPiVersion) {
    return validateParsedPiVersion(cachedHostPiVersion, minVersion);
  }
  if (
    !hasCustomOverride &&
    cachedHostPiVersionFailure &&
    Date.now() - cachedHostPiVersionFailure.at < HOST_PI_VERSION_FAILURE_TTL_MS
  ) {
    throw new Error(cachedHostPiVersionFailure.message);
  }

  let raw = opts.piVersion;
  if (!raw && !opts.execFileSync) {
    raw = readPiVersionFromEnvPackageDir() ?? undefined;
  }
  if (!raw) {
    const execFn = opts.execFileSync ?? execFileSync;
    try {
      const out = execFn("pi", ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
      raw = String(out ?? "").trim();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const fullMsg = `Could not detect host Pi version via \`pi --version\`: ${msg}. Run \`pi update\` and restart Pi.`;
      if (!hasCustomOverride) {
        cachedHostPiVersionFailure = { at: Date.now(), message: fullMsg };
      }
      throw new Error(fullMsg);
    }
  }
  const version = validateParsedPiVersion(raw, minVersion);
  if (!hasCustomOverride) {
    cachedHostPiVersion = version;
    cachedHostPiVersionFailure = null;
  }
  return version;
}

export function computePeerImageHash(inputs: {
  containerfileContent?: string;
  installPyContent?: string;
  installSourcesContent?: string;
  baseImage: string;
  piVersion: string;
}): string {
  const payload = JSON.stringify({
    containerfile: inputs.containerfileContent ?? "",
    installPy: inputs.installPyContent ?? "",
    installSourcesPy: inputs.installSourcesContent ?? "",
    baseImage: inputs.baseImage,
    piVersion: inputs.piVersion,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

export function buildPeerImageTag(hash: string): string {
  return `${IMAGE_REPO}:${hash}`;
}

function finalizeTargetPeerImage(
  opts: PodmanImageTargetOptions,
  baseImage: string,
  piVersion: string,
): TargetPeerImage {
  const pkgRoot = opts.packageRoot ?? resolvePackageRoot();
  const containerfilePath = opts.containerfilePath ?? path.join(pkgRoot, "Containerfile.peer");
  const installPyPath = opts.installPyPath ?? path.join(pkgRoot, "scripts", "install.py");
  const installSourcesPath = opts.installSourcesPath ?? path.join(pkgRoot, "scripts", "install_sources.py");

  const containerfileContent = opts.containerfileContent ?? fs.readFileSync(containerfilePath, "utf8");
  const installPyContent = opts.installPyContent ?? fs.readFileSync(installPyPath, "utf8");
  const installSourcesContent =
    opts.installSourcesContent ?? (fs.existsSync(installSourcesPath) ? fs.readFileSync(installSourcesPath, "utf8") : "");

  const hash = computePeerImageHash({
    containerfileContent,
    installPyContent,
    installSourcesContent,
    baseImage,
    piVersion,
  });
  return {
    baseImage,
    piVersion,
    hash,
    tag: buildPeerImageTag(hash),
    containerfilePath,
    installPyPath,
    installSourcesPath,
  };
}

export async function resolveTargetPeerImageAsync(opts: PodmanImageTargetOptions = {}): Promise<TargetPeerImage> {
  const baseImageInput = opts.baseImage ?? DEFAULT_BASE_IMAGE;
  const baseCheck = validateBaseImage(baseImageInput);
  if (!baseCheck.ok) {
    throw new Error(baseCheck.error);
  }
  const piVersion = await detectHostPiVersionAsync({
    piVersion: opts.piVersion,
    minVersion: opts.minVersion,
    execFile: opts.execFile,
  });
  return finalizeTargetPeerImage(opts, baseCheck.value, piVersion);
}

export function resolveTargetPeerImageSync(opts: PodmanImageTargetOptions = {}): TargetPeerImage {
  const baseImageInput = opts.baseImage ?? DEFAULT_BASE_IMAGE;
  const baseCheck = validateBaseImage(baseImageInput);
  if (!baseCheck.ok) {
    throw new Error(baseCheck.error);
  }
  const piVersion = detectHostPiVersionSync({
    piVersion: opts.piVersion,
    minVersion: opts.minVersion,
    execFileSync: opts.execFileSync,
  });
  return finalizeTargetPeerImage(opts, baseCheck.value, piVersion);
}

/**
 * Best-effort synchronous target image lookup for read-only `/api/machines` list snapshots.
 * Returns `null` (never `:latest`) when host `pi --version` or build files are unavailable.
 */
export function tryResolveTargetPeerImageSync(opts: PodmanImageTargetOptions = {}): TargetPeerImage | null {
  try {
    return resolveTargetPeerImageSync(opts);
  } catch (err: unknown) {
    opts.logger?.debug?.("podman_target_image_sync_resolve_unavailable", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function isPodmanAvailableAsync(execFn: (...args: any[]) => Promise<any> = execFileAsync): Promise<boolean> {
  try {
    await execFn("podman", ["--version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function podmanImageExistsAsync(
  imageTag: string,
  execFn: (...args: any[]) => Promise<any> = execFileAsync,
): Promise<boolean> {
  try {
    await execFn("podman", ["image", "exists", imageTag], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function parsePeerImageLines(out: unknown): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const line of String(out ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith(`${IMAGE_REPO}:`)) continue;
    const tagPart = trimmed.slice(IMAGE_REPO.length + 1);
    if (!tagPart || tagPart === "<none>") continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      tags.push(trimmed);
    }
  }
  return tags;
}

export async function listCachedPeerImageTagsAsync(
  opts: {
    execFile?: (...args: any[]) => Promise<any>;
    label?: string;
  } = {},
): Promise<string[]> {
  const execFn = opts.execFile ?? execFileAsync;
  try {
    const out = await execFn("podman", ["images", "--format", "{{.Repository}}:{{.Tag}}", ...(opts.label ? ["--filter", `label=${opts.label}`, "--filter", `reference=${IMAGE_REPO}`] : [IMAGE_REPO])], {
      encoding: "utf8",
      timeout: 5000,
    });
    return parsePeerImageLines(typeof out === "string" ? out : out?.stdout);
  } catch {
    return [];
  }
}
