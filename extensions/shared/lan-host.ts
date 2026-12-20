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
 * Validate and normalize a daemon listen/bind address (`pi_ws_bind`, `pidash_bind`,
 * `pidiff_bind`, `statuspage_bind`). Accepts trimmed non-empty IPv4, IPv6 (with optional
 * `[...]` brackets), and wildcard addresses (`0.0.0.0`, `::`). Rejects whitespace,
 * control characters, zone IDs, hostnames, and malformed IPs.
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

/**
 * Canonicalize an IP string for equality comparisons: strips optional IPv6 brackets,
 * compresses IPv6 spellings to RFC 5952 canonical form via the built-in WHATWG URL
 * parser, and unwraps IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` / `::ffff:7f00:1`)
 * into dotted IPv4.
 */
export function normalizeIpAddress(addr: string | undefined | null): string {
  if (!addr) return "";
  let normalized = addr.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice(7);
    if (net.isIPv4(tail)) return tail;
  }
  if (net.isIPv6(normalized)) {
    try {
      const canon = new URL(`http://[${normalized}]/`).hostname.slice(1, -1).toLowerCase();
      const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canon);
      if (v4Mapped) {
        const hi = Number.parseInt(v4Mapped[1], 16);
        const lo = Number.parseInt(v4Mapped[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return canon;
    } catch {
      return normalized;
    }
  }
  return normalized;
}

/** True when `addr` is a loopback address (`127.0.0.0/8`, `::1`, `::ffff:127.x`, or `localhost`). */
export function isLoopbackBindAddress(addr: string | undefined | null): boolean {
  const normalized = normalizeIpAddress(addr);
  if (!normalized) return false;
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  return net.isIPv4(normalized) && normalized.startsWith("127.");
}

/** True when `addr` is an all-interfaces wildcard bind (`0.0.0.0`, `::`, `0:0:0:0:0:0:0:0`). */
export function isWildcardBindAddress(addr: string | undefined | null): boolean {
  const normalized = normalizeIpAddress(addr);
  return normalized === "0.0.0.0" || normalized === "::";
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
 * Resolve the local hostname/IP that same-host clients and health probes should connect to
 * for a daemon configured with `bind`:
 * - Any IPv6 wildcard (`::`, `0:0:0:0:0:0:0:0`) or IPv6 loopback (`::1`, `0:0:0:0:0:0:0:1`) → `"::1"`
 * - Any IPv4 wildcard (`0.0.0.0`) or IPv4 loopback (`127.x.x.x`) → `"127.0.0.1"`
 * - Any concrete non-loopback IPv4/IPv6 bind → that exact normalized IP
 */
export function resolveLocalProbeHost(bind: string | undefined | null): string {
  const parsed = parseBindAddress(bind) ?? DEFAULT_BIND_ADDRESS;
  const canonical = normalizeIpAddress(parsed);
  if (canonical === "::" || canonical === "::1") {
    return "::1";
  }
  if (canonical === "0.0.0.0") {
    return "127.0.0.1";
  }
  return canonical || parsed;
}

/**
 * True when `remoteAddress` represents the local machine itself:
 * - Always true for loopback (`127.0.0.0/8`, `::1`, `::ffff:127.x`).
 * - When `listenAddress` is a concrete (non-wildcard) local interface IP, also true when
 *   `remoteAddress` equals that exact `listenAddress` (kernel self-connect on the bound local
 *   interface, verified against `localAddress` when supplied so remote peers can never spoof it).
 */
export function isLocalHostClient(
  remoteAddress: string | undefined | null,
  listenAddress: string | undefined | null,
  localAddress?: string | undefined | null,
): boolean {
  if (isLoopbackBindAddress(remoteAddress)) return true;
  const normRemote = normalizeIpAddress(remoteAddress);
  const normListen = normalizeIpAddress(listenAddress);
  if (!normRemote || !normListen || isWildcardBindAddress(normListen)) return false;
  if (normRemote !== normListen) return false;
  if (localAddress) {
    return normalizeIpAddress(localAddress) === normRemote;
  }
  return true;
}

/** Extract the hostname (without port or IPv6 brackets) from an HTTP `Host` header value. */
export function extractHostnameFromHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end <= 1) return null;
    const rest = trimmed.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return trimmed.slice(1, end).toLowerCase();
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount > 1) return null; // unbracketed IPv6 in Host header is invalid
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
    return trimmed.slice(0, colonIdx).toLowerCase();
  }
  return trimmed.toLowerCase();
}

/**
 * Anti-DNS-rebinding `Host` header validation without hardcoded IP-range scoping:
 * - On loopback binds (`127.0.0.1`, `::1`): requires `localhost`, `127.x.x.x`, or `::1`.
 * - On non-loopback binds (`0.0.0.0`, `::`, concrete IP): requires `localhost` or a valid IPv4/IPv6
 *   literal (`net.isIP(hostname) !== 0`), rejecting attacker-controlled DNS domains (`rebind.evil.com`).
 */
export function isValidDaemonHostHeader(
  hostHeader: string | undefined,
  listenAddress: string,
): boolean {
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (isLoopbackBindAddress(listenAddress)) {
    return isLoopbackBindAddress(hostname);
  }
  return hostname === "localhost" || net.isIP(hostname) !== 0;
}

/**
 * True when `origin` is a valid `http://` or `https://` loopback origin
 * (`localhost`, `[::1]`, or any `127.0.0.0/8` IPv4 loopback address, with optional valid port
 * and no userinfo, path, query, or fragment). Shared by `daemon-shared.ts` and `pidash-api.ts`.
 */
export function isLoopbackOrigin(origin: string | undefined | null): boolean {
  if (typeof origin !== "string") return false;
  const trimmed = origin.trim();
  if (!/^https?:\/\/[^/?#@]+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    const rawAuthority = trimmed.replace(/^https?:\/\//i, "");
    return isValidDaemonHostHeader(rawAuthority, DEFAULT_BIND_ADDRESS);
  } catch {
    return false;
  }
}

/**
 * Validate a browser `Origin` header against the daemon's configured `listenAddress`
 * without artificial RFC 1918 IP-range scoping:
 * - Absent/empty `origin`: allowed (`true`).
 * - Loopback `origin`: allowed (`true`).
 * - When bound to loopback (`127.0.0.0/8`, `::1`): non-loopback origins are rejected.
 * - When bound non-loopback (`0.0.0.0`, `::`, concrete IP): accepts same-origin `http(s)://`
 *   requests whose IP/localhost authority matches `hostHeader` (with no userinfo/path/query/fragment).
 */
export function isAllowedDaemonOrigin(
  origin: string | undefined | null,
  hostHeader: string | undefined,
  listenAddress: string,
): boolean {
  if (!origin) return true;
  if (isLoopbackOrigin(origin)) {
    // A loopback Origin is only same-machine when the target Host is also loopback
    // (never allow a remote LAN client's localhost page to reach a LAN-addressed daemon).
    if (hostHeader) {
      return isValidDaemonHostHeader(hostHeader, DEFAULT_BIND_ADDRESS);
    }
    return isLoopbackBindAddress(listenAddress);
  }
  if (isLoopbackBindAddress(listenAddress)) return false;
  if (!hostHeader || !isValidDaemonHostHeader(hostHeader, listenAddress)) return false;
  const trimmed = origin.trim();
  if (!/^https?:\/\/[^/?#@]+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    const originHostClean = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
    if (originHostClean.toLowerCase() !== "localhost" && parseBindAddress(originHostClean) === null) {
      return false;
    }
    const normalizedHost = hostHeader.trim().toLowerCase();
    const rawAuthority = trimmed.replace(/^https?:\/\//i, "").toLowerCase();
    return parsed.host.toLowerCase() === normalizedHost || rawAuthority === normalizedHost;
  } catch {
    return false;
  }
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
    const canonical = normalizeIpAddress(bind);
    const loopbackHost =
      canonical && canonical !== "::1" && canonical !== "localhost" ? canonical : "127.0.0.1";
    return {
      url: `http://${loopbackHost}:${opts.port}${urlPath}`,
      host: loopbackHost,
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
