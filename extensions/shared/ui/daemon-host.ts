function normalizeHostForCheck(host: string): string {
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return "";
  if (bare.startsWith("::ffff:")) {
    const tail = bare.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return tail;
  }
  if (bare.includes(":")) {
    try {
      const canon = new URL(`http://[${bare}]/`).hostname.slice(1, -1).toLowerCase();
      const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canon);
      if (v4Mapped) {
        const hi = Number.parseInt(v4Mapped[1], 16);
        const lo = Number.parseInt(v4Mapped[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return canon;
    } catch {
      return bare;
    }
  }
  return bare;
}

function isWildcardBindHost(addr: string): boolean {
  const h = normalizeHostForCheck(addr);
  return h === "0.0.0.0" || h === "::";
}

function isLoopbackHostValue(host: string): boolean {
  const h = normalizeHostForCheck(host);
  return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Resolve the target host for cross-daemon UI links (Status Page, PiDiff).
 * - When `targetBind` is provided:
 *   - Loopback `targetBind` (`127.x`, `::1`, `0:0:0:0:0:0:0:1`, `::ffff:127.x`, `localhost`):
 *     returns `null` for non-loopback browsers (the target daemon is unreachable remotely),
 *     `"[::1]"` for IPv6 loopback, and `defaultHost` (or the concrete `127.x` IP) for IPv4 loopback.
 *   - Concrete non-loopback `targetBind` (e.g. a Tailscale/LAN IP): returns that exact IP (bracketed
 *     for IPv6) rather than blindly substituting `browserHostname`.
 *   - Wildcard `targetBind` (`0.0.0.0`, `::`): honors a non-loopback `browserHostname` when accessed
 *     remotely, otherwise uses `lanHost` (matching the TUI QR code) when available, falling back to
 *     `defaultHost` / `"[::1]"`.
 * - When `targetBind` is omitted: preserves `defaultHost` on empty or IPv4/localhost
 *   loopback browsers, and rewrites to `browserHostname` (bracketed for IPv6) otherwise.
 */
export function resolveCrossDaemonHost(
  browserHostname?: string | null,
  defaultHost = "127.0.0.1",
  targetBind?: string | null,
  lanHost?: string | null,
): string | null {
  const rawBind = (targetBind ?? "").trim();
  const bareBind = rawBind.startsWith("[") && rawBind.endsWith("]") ? rawBind.slice(1, -1) : rawBind;
  const trimmedBrowser = (browserHostname ?? "").trim();
  const validBrowser = trimmedBrowser && !/[\s/?#@\\]/.test(trimmedBrowser) ? trimmedBrowser : "";
  const bareBrowser = validBrowser.startsWith("[") && validBrowser.endsWith("]")
    ? validBrowser.slice(1, -1)
    : validBrowser;
  const rawLan = (lanHost ?? "").trim();
  const validLan = rawLan && !/[\s/?#@\\]/.test(rawLan) ? rawLan : "";
  const bareLan = validLan.startsWith("[") && validLan.endsWith("]") ? validLan.slice(1, -1) : validLan;

  let wildcardBind = false;
  if (bareBind && !/[\s/?#@\\]/.test(bareBind)) {
    if (isLoopbackHostValue(bareBind)) {
      if (bareBrowser && !isLoopbackHostValue(bareBrowser)) return null;
      const canonBind = normalizeHostForCheck(bareBind);
      if (canonBind === "::1") return "[::1]";
      if (canonBind === "localhost" || canonBind === "127.0.0.1") return defaultHost;
      return canonBind || bareBind;
    }
    if (!isWildcardBindHost(bareBind)) {
      return bareBind.includes(":") ? `[${bareBind}]` : bareBind;
    }
    wildcardBind = true;
  }

  if (bareBrowser && !isLoopbackHostValue(bareBrowser)) {
    return bareBrowser.includes(":") ? `[${bareBrowser}]` : bareBrowser;
  }
  if (wildcardBind && bareLan && !isLoopbackHostValue(bareLan)) {
    return bareLan.includes(":") ? `[${bareLan}]` : bareLan;
  }
  if (!bareBrowser) return defaultHost;
  const canonBrowser = normalizeHostForCheck(bareBrowser);
  if (canonBrowser === "localhost" || canonBrowser === "127.0.0.1") return defaultHost;
  if (canonBrowser === "::1") return "[::1]";
  if (bareBrowser.includes(":")) return `[${bareBrowser}]`;
  return bareBrowser;
}
