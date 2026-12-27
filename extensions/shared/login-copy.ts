/**
 * Logins of a peer on another machine.
 *
 * Many providers accept a renewal key only once. If two machines hold the same key, the first renewal
 * ends the login of the other one. So a remote peer gets its logins without the renewal keys: only the
 * user's machine renews, and the peer asks it for the new login.
 */

export const LOGIN_COPY_FILES = ["auth.json", "mcp-auth.json"] as const;
export type LoginFile = (typeof LOGIN_COPY_FILES)[number];
export type LoginEntry = Record<string, any>;

/** A login that a peer has, and when it ends. */
export interface LoginRequest {
  file: LoginFile;
  key: string;
  expires: number;
}
export interface LoginCopy {
  file: LoginFile;
  key: string;
  entry: LoginEntry;
}

/** How long before its end a login is renewed. Pi itself renews an MCP login only in the last 30 seconds. */
export const RENEW_BEFORE_MS: Record<LoginFile, number> = { "auth.json": 10 * 60_000, "mcp-auth.json": 25_000 };

const isObject = (value: unknown): value is LoginEntry => typeof value === "object" && value !== null && !Array.isArray(value);

export function isLoginFile(name: unknown): name is LoginFile {
  return (LOGIN_COPY_FILES as readonly unknown[]).includes(name);
}

/** The entries of a login file. A file that is missing or broken has none. */
export function parseLogins(text: string | undefined): Record<string, LoginEntry> {
  try {
    const data = JSON.parse(text ?? "{}");
    return isObject(data) ? Object.fromEntries(Object.entries(data).filter((pair): pair is [string, LoginEntry] => isObject(pair[1]))) : {};
  } catch {
    return {};
  }
}

/** When a login that can be renewed ends; undefined for an API key and for a login without a known end. */
export function loginExpiry(file: LoginFile, entry: LoginEntry): number | undefined {
  const expires = file === "auth.json" ? (entry.type === "oauth" ? entry.expires : undefined) : entry.tokens && entry.tokensExpireAt;
  return typeof expires === "number" && Number.isFinite(expires) ? expires : undefined;
}

export function withoutRenewalKey(file: LoginFile, entry: LoginEntry): LoginEntry {
  if (file === "auth.json") return entry.type === "oauth" ? { ...entry, refresh: "" } : entry;
  if (!isObject(entry.tokens)) return entry;
  const { refresh_token: _key, ...tokens } = entry.tokens;
  return { ...entry, tokens };
}

/** False for a login that was made on the peer itself: that one it can renew. */
export function isLoginCopy(file: LoginFile, entry: LoginEntry): boolean {
  return loginExpiry(file, entry) !== undefined && !(file === "auth.json" ? entry.refresh : entry.tokens.refresh_token);
}

/** The content of a login file for another machine. */
export function loginFileForPeer(file: LoginFile, text: string): string {
  const entries = Object.entries(parseLogins(text)).map(([key, entry]) => [key, withoutRenewalKey(file, entry)]);
  return `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`;
}
