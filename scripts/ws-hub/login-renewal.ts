/**
 * Renews the user's logins for peers on other machines, which have no renewal keys (`login-copy.ts`).
 * Pi itself does the work, so its locks keep the user's own sessions from renewing at the same time.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { createLogger } from "../../extensions/shared/logger.ts";
import {
  isLoginFile, loginExpiry, type LoginCopy, type LoginFile, type LoginRequest, parseLogins, RENEW_BEFORE_MS, withoutRenewalKey,
} from "../../extensions/shared/login-copy.ts";
import { resolvePiAgentDir } from "../../extensions/shared/pi-agent-dir.ts";

const log = createLogger("login-renewal");
const execFileAsync = promisify(execFile);
const PI_TIMEOUT_MS = 30_000;
/** A Pi session renews a login only when less than this is left. */
const SESSION_RENEWS_MS = 5 * 60_000;

export interface LoginRenewalDeps {
  read?: (agentDir: string, file: LoginFile) => string | undefined;
  runPi?: (args: string[], cwd: string, env: Record<string, string>) => Promise<unknown>;
  now?: () => number;
}

function readLoginFile(agentDir: string, file: LoginFile): string | undefined {
  try {
    return fs.readFileSync(path.join(agentDir, file), "utf8");
  } catch {
    return undefined;
  }
}

/** Its output contains the login, so it is neither returned nor logged. */
async function runPi(args: string[], cwd: string, env: Record<string, string>): Promise<void> {
  // The project of the peer has its own MCP servers. It may be gone, for example a removed worktree.
  await execFileAsync("pi", args, { cwd: fs.existsSync(cwd) ? cwd : env.PI_CODING_AGENT_DIR, env: { ...process.env, ...env }, timeout: PI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
}

/** Several peers ask at the same time, because their logins end at the same time. */
const running = new Map<string, Promise<void>>();

function renewOnce(args: string[], cwd: string, env: Record<string, string>, run: NonNullable<LoginRenewalDeps["runPi"]>): Promise<void> {
  const id = JSON.stringify([args, cwd, env]);
  let renewal = running.get(id);
  if (!renewal) {
    renewal = run(args, cwd, env)
      .then(() => {})
      // `pi mcp list` also fails when another server is down, so the file says whether it worked.
      .catch((error) => log.warn("pi_failed", { command: args.slice(0, 2).join(" "), code: error?.code ?? null }))
      .finally(() => running.delete(id));
    running.set(id, renewal);
  }
  return renewal;
}

export function parseLoginRequests(value: unknown): LoginRequest[] | undefined {
  if (!Array.isArray(value) || value.length > 200) return undefined;
  const valid = value.every((item) => isLoginFile(item?.file) && typeof item.key === "string" && item.key && !item.key.startsWith("-") && Number.isFinite(item.expires));
  return valid ? value.map(({ file, key, expires }) => ({ file, key, expires })) : undefined;
}

/** The requested logins that are newer here than on the peer, renewed first when they end soon. */
export async function newerLogins(
  requests: readonly LoginRequest[],
  /** The project and the Pi folder that the peer was started from. */
  { sourceCwd: cwd, agentDir = resolvePiAgentDir() }: { sourceCwd: string; agentDir?: string },
  { read = readLoginFile, runPi: run = runPi, now = Date.now }: LoginRenewalDeps = {},
): Promise<LoginCopy[]> {
  const env = { PI_CODING_AGENT_DIR: agentDir };
  const entryOf = ({ file, key }: LoginRequest) => {
    const logins = parseLogins(read(agentDir, file));
    return Object.hasOwn(logins, key) ? logins[key] : undefined;
  };
  const endsWithin = (request: LoginRequest, ms: number): boolean => {
    const entry = entryOf(request);
    const expires = entry && loginExpiry(request.file, entry);
    return expires !== undefined && expires - now() < ms;
  };
  const renewAuth = async (request: LoginRequest): Promise<void> => {
    await renewOnce(["auth", "print-bearer-token", "--provider", request.key, "--min-expiry", `${RENEW_BEFORE_MS["auth.json"] / 60_000}m`], cwd, env, run);
    if (!endsWithin(request, SESSION_RENEWS_MS)) return;
    const extension = path.join(import.meta.dirname, "renew-login-extension.ts");
    await renewOnce(["--mode", "rpc", "--no-session", "-e", extension], cwd, { ...env, PI_RENEW_LOGIN: request.key, PI_SUBAGENT_CHILD: "1" }, run);
  };
  const due = requests.filter((request) => endsWithin(request, RENEW_BEFORE_MS[request.file]));
  await Promise.all([
    ...due.filter(({ file }) => file === "auth.json").map(renewAuth),
    // Connecting to the servers is what renews their logins.
    ...(due.some(({ file }) => file === "mcp-auth.json") ? [renewOnce(["mcp", "list", "--json"], cwd, env, run)] : []),
  ]);
  return requests.flatMap((request) => {
    const entry = entryOf(request);
    const expires = entry && loginExpiry(request.file, entry);
    return entry && expires !== undefined && expires > request.expires
      ? [{ file: request.file, key: request.key, entry: withoutRenewalKey(request.file, entry) }]
      : [];
  });
}
