/**
 * Shared bind-address validation and reachable-URL resolution for pi-config daemons
 * (PiDash, PiDiff, Status Page) and Discord/TUI QR links.
 *
 * Zero external dependencies — Node built-ins only (`node:net`, `node:os`).
 */

import * as net from "node:net";
import * as os from "node:os";

export const DEFAULT_BIND_ADDRESS = "127.0.0.1";

/**
 * Validate and normalize a daemon listen/bind address (`pidash_bind`, `pidiff_bind`,
 * `statuspage_bind`). Accepts trimmed non-empty IPv4, IPv6 (with optional `[...]`
 * brackets), and wildcard addresses (`0.0.0.0`, `::`). Rejects whitespace, control
 * characters, zone IDs, hostnames, and malformed IPs.
 */
export function parseBindAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice(1, -1);
    if (!inner || inner.includes("%") || !net.isIPv6(inner)) return null;
    return inner;
  }

  if (trimmed.includes("%")) return null;
  if (net.isIP(trimmed) === 0) return null;
  return trimmed;
}

/** True when `addr` is a loopback address (`127.0.0.0/8`, `::1`, `::ffff:127.x`, or `localhost`). */
export function isLoopbackBindAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  let normalized = addr.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith("::ffff:")) {
    normalized = normalized.slice(7);
  }
  if (normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return net.isIPv4(normalized) && normalized.startsWith("127.");
}

/** True when `addr` is an all-interfaces wildcard bind (`0.0.0.0`, `::`, `0:0:0:0:0:0:0:0`). */
export function isWildcardBindAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  let normalized = addr.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  return normalized === "0.0.0.0" || normalized === "::" || normalized === "0:0:0:0:0:0:0:0";
}

/** Format an IP/host for placement inside a URL authority (brackets IPv6 addresses). */
export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Resolve the host's first non-internal IPv4 address from network interfaces.
 * Prefers non-link-local addresses over `169.254.x.x` link-local fallbacks.
 */
export function resolveLanIpv4(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string | null {
  try {
    const table = interfaces ?? os.networkInterfaces();
    let linkLocalFallback: string | null = null;
    for (const addresses of Object.values(table)) {
      for (const info of addresses ?? []) {
        const family = String(info.family);
        if (family !== "IPv4" && family !== "4") continue;
        if (info.internal) continue;
        if (!info.address || info.address.startsWith("127.")) continue;
        if (info.address.startsWith("169.254.")) {
          if (!linkLocalFallback) linkLocalFallback = info.address;
          continue;
        }
        return info.address;
      }
    }
    return linkLocalFallback;
  } catch {
    return null;
  }
}

export interface ReachableUrlOptions {
  bind?: string | null;
  port: number;
  path?: string;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

export interface ReachableUrlResult {
  url: string;
  host: string;
  bind: string;
  isLoopback: boolean;
}

/**
 * Build the user/QR-reachable HTTP URL for a daemon given its configured bind address and port:
 * - Wildcard bind (`0.0.0.0` / `::`) → resolves host's non-internal IPv4 (`http://<host-ip>:<port><path>`).
 * - Concrete non-loopback bind IP → uses `http://<bind>:<port><path>` directly.
 * - Loopback bind (`127.0.0.1` / `::1`) → uses `http://127.0.0.1:<port><path>` with `isLoopback: true`.
 */
export function resolveReachableUrl(opts: ReachableUrlOptions): ReachableUrlResult {
  const bind = parseBindAddress(opts.bind) ?? DEFAULT_BIND_ADDRESS;
  const rawPath = opts.path ?? "";
  const urlPath = rawPath === "" ? "" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  if (isWildcardBindAddress(bind)) {
    const lanIp = resolveLanIpv4(opts.interfaces);
    if (lanIp) {
      return {
        url: `http://${lanIp}:${opts.port}${urlPath}`,
        host: lanIp,
        bind,
        isLoopback: false,
      };
    }
    return {
      url: `http://127.0.0.1:${opts.port}${urlPath}`,
      host: "127.0.0.1",
      bind,
      isLoopback: true,
    };
  }

  if (isLoopbackBindAddress(bind)) {
    return {
      url: `http://127.0.0.1:${opts.port}${urlPath}`,
      host: "127.0.0.1",
      bind,
      isLoopback: true,
    };
  }

  const host = formatHostForUrl(bind);
  return {
    url: `http://${host}:${opts.port}${urlPath}`,
    host,
    bind,
    isLoopback: false,
  };
}
