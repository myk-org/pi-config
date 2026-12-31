/**
 * Optional user service (`systemd --user`, `launchd`) that keeps the hub running without an open Pi. The hub runs
 * PiDash, PiDiff and the Status Page. The unit file is the only state: when it exists, starting and stopping the hub
 * goes through it, so `/pi-ws restart` and the restart after an update work as before.
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { loadGlobalSettings, SETTINGS_KEYS } from "../orchestrator/project-settings.js";
import { findJitiPath } from "./find-jiti.js";
import { DEFAULT_BIND_ADDRESS, parseBindAddress } from "./lan-host.js";
import { createLogger } from "./logger.js";
import { resolvePackageRoot } from "./package-root.js";

const log = createLogger("user-service");

/** Up to 8.23 every server had a service of its own. Only the one of the hub is still used. */
type UnitName = "hub" | "pidash" | "pidiff" | "statuspage";
const OLD_UNITS: readonly UnitName[] = ["pidash", "pidiff", "statuspage"];
const HUB_LOG_FILE = path.join("logs", "pi-ws-server", "daemon.log");

const COMMAND_TIMEOUT_MS = 20_000;
const MAC = process.platform === "darwin";

type Run = (command: string, args: string[]) => string;

const defaultRun: Run = (command, args) => {
  // Unit tests never touch the services of this machine.
  if (process.env.NODE_TEST_CONTEXT !== undefined || process.env.PI_TEST_ISOLATED === "1") throw new Error("no services in tests");
  return execFileSync(command, args, { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
};

const unitName = (name: UnitName): string => (MAC ? `org.myk-org.pi-config.${name}` : `pi-config-${name}.service`);

/** systemd links the units from here, so another home folder never sees them. */
export function unitPath(name: UnitName = "hub", home = os.homedir()): string {
  return MAC
    ? path.join(home, "Library", "LaunchAgents", `${unitName(name)}.plist`)
    : path.join(home, ".pi", "run", "service", unitName(name));
}

export const isServiceInstalled = (home?: string): boolean => fs.existsSync(unitPath("hub", home));

const oldUnits = (): UnitName[] => OLD_UNITS.filter((name) => fs.existsSync(unitPath(name)));

/** True while a server still has the service of an older version. */
export const hasOldServices = (): boolean => oldUnits().length > 0;

export const isServiceSupported = (): boolean => MAC || (process.platform === "linux" && fs.existsSync("/run/systemd/system"));

export interface ServiceTarget {
  enabled: boolean;
  port: number;
  bind: string;
}

/** What the service runs: the global settings only, because it has no project and no shell. */
export function serviceTarget(settings: Record<string, unknown> = loadGlobalSettings() as Record<string, unknown>): ServiceTarget {
  const value = (key: string): unknown => settings[key] ?? SETTINGS_KEYS[key].default;
  return {
    enabled: !String(settings.pi_ws_remote_url ?? "").trim(),
    port: Number(value("pi_ws_port")),
    bind: parseBindAddress(value("pi_ws_bind")) ?? DEFAULT_BIND_ADDRESS,
  };
}

export interface UnitOptions {
  /** Node, jiti and the launcher script. */
  command: string[];
  searchPath: string;
  logFile: string;
}

const systemdQuote = (text: string): string => `"${text.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;
const xmlEscape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function systemdUnit({ command, searchPath, logFile }: UnitOptions): string {
  const output = `append:${logFile.replace(/%/g, "%%")}`;
  return `[Unit]
Description=pi-config hub, PiDash, PiDiff and Status Page

[Service]
ExecStart=${[...command, "hub"].map((part) => systemdQuote(part.replace(/\$/g, "$$$$"))).join(" ")}
Environment=${systemdQuote(`PATH=${searchPath}`)}
Restart=on-failure
RestartSec=10
TimeoutStopSec=10
# The hub stops its servers itself. Sessions started from PiDash or Discord go on.
KillMode=process
StandardOutput=${output}
StandardError=${output}

[Install]
WantedBy=default.target
`;
}

export function launchdPlist({ command, searchPath, logFile }: UnitOptions): string {
  const text = (value: string): string => `<string>${xmlEscape(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(unitName("hub"))}
  <key>ProgramArguments</key><array>${[...command, "hub"].map(text).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key>${text(searchPath)}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key>${text(logFile)}
  <key>StandardErrorPath</key>${text(logFile)}
</dict>
</plist>
`;
}

function serviceCommand(): string[] {
  const jiti = findJitiPath();
  if (!jiti) throw new Error("jiti-cli.mjs was not found, so the servers cannot be started");
  return [process.execPath, jiti, path.join(resolvePackageRoot(import.meta.url), "scripts", "pi-service.ts")];
}

function writeUnit(searchPath: string): void {
  const file = unitPath();
  const logFile = path.join(os.homedir(), ".pi", HUB_LOG_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(file, (MAC ? launchdPlist : systemdUnit)({ command: serviceCommand(), searchPath, logFile }));
}

const macDomain = (): string => `gui/${process.getuid?.() ?? 0}`;
const macTarget = (name: UnitName = "hub"): string => `${macDomain()}/${unitName(name)}`;

function succeeds(run: Run, command: string, args: string[]): boolean {
  try {
    run(command, args);
    return true;
  } catch {
    return false;
  }
}

function start(run: Run): void {
  if (!MAC) run("systemctl", ["--user", "start", unitName("hub")]);
  else if (succeeds(run, "launchctl", ["print", macTarget()])) run("launchctl", ["kickstart", macTarget()]);
  else run("launchctl", ["bootstrap", macDomain(), unitPath()]);
}

/**
 * Starts the hub through its service. False when there is none, or when the caller wants another address than the
 * service uses (a project or shell setting); the caller then starts the hub itself.
 */
export function startThroughService(wanted: { port: number; bind: string }, run: Run = defaultRun): boolean {
  if (!isServiceInstalled()) return false;
  const target = serviceTarget();
  if (!target.enabled || target.port !== wanted.port || target.bind !== wanted.bind) return false;
  try {
    repairUnit(run);
    start(run);
    log.info("service_started");
    return true;
  } catch (error) {
    log.error("service_start_failed", { error: String(error) });
    return false;
  }
}

/** The command in a unit file, as it was before `systemdUnit` or `launchdPlist` escaped it. */
export function commandOf(unit: string): string[] {
  if (unit.startsWith("<?xml")) {
    const items = /<array>(.*)<\/array>/.exec(unit)?.[1].matchAll(/<string>([^<]*)<\/string>/g) ?? [];
    return [...items].map((match) => match[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  }
  const parts = /^ExecStart=(.*)$/m.exec(unit)?.[1].matchAll(/"((?:[^"\\]|\\.)*)"/g) ?? [];
  return [...parts].map((match) => match[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$$"));
}

/** The jiti in a unit file. A server cannot search for it: in an npm install it is only inside Pi. */
export function jitiOfUnit(unit: string, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  const jiti = commandOf(unit)[1];
  return jiti && exists(jiti) ? jiti : undefined;
}

/** Node, Pi or this package can move with an update; the unit then points to files that are gone. */
function repairUnit(run: Run): void {
  const unit = fs.readFileSync(unitPath(), "utf8");
  const files = commandOf(unit).slice(0, 3);
  if (files.length === 3 && files.every((file) => fs.existsSync(file))) return;
  writeUnit(process.env.PATH ?? "");
  if (MAC) succeeds(run, "launchctl", ["bootout", macTarget()]);
  else run("systemctl", ["--user", "daemon-reload"]);
  log.info("service_unit_repaired");
}

function servicePid(run: Run): number {
  try {
    return MAC
      ? Number(/\bpid = (\d+)/.exec(run("launchctl", ["print", macTarget()]))?.[1] ?? 0)
      : Number(run("systemctl", ["--user", "show", "--property=MainPID", "--value", unitName("hub")]));
  } catch {
    return 0;
  }
}

/** Stops the hub that the service runs and waits for its end. With `pid` only when that is the hub of the service. */
export function stopThroughService(pid?: number | null, run: Run = defaultRun): void {
  if (!isServiceInstalled() || (pid && servicePid(run) !== pid)) return;
  if (MAC) succeeds(run, "launchctl", ["bootout", macTarget()]);
  else if (!succeeds(run, "systemctl", ["--user", "stop", unitName("hub")])) log.warn("service_stop_failed");
}

/**
 * Writes and enables the service of the hub. The caller restarts the hub, and calls `removeOldServices` once it runs.
 * Returns what the user has to know.
 */
export function installService(run: Run = defaultRun): string[] {
  if (!isServiceSupported()) throw new Error("This system has neither systemd nor launchd.");
  if (!MAC && !succeeds(run, "systemctl", ["--user", "show-environment"])) {
    throw new Error("The systemd user manager does not answer (`systemctl --user status`). Log in directly or with ssh, not with su or sudo.");
  }
  writeUnit(process.env.PATH ?? "");
  if (!MAC) {
    // Last, so a step that fails leaves nothing new enabled. It reloads systemd again itself.
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", unitPath()]);
  }
  if (MAC) return ["The hub starts when you log in."];
  const lingers = (): boolean => {
    try {
      return run("loginctl", ["show-user", os.userInfo().username, "--property=Linger"]).includes("yes");
    } catch {
      return false;
    }
  };
  if (lingers() || (succeeds(run, "loginctl", ["enable-linger"]) && lingers())) return ["The hub starts with this machine, before you log in."];
  return [`The hub starts when you log in. To start it with the machine, run this once: sudo loginctl enable-linger ${os.userInfo().username}`];
}

/** Removes the services of an older version. Without a hub that runs their servers, they have to stay. */
export const removeOldServices = (run: Run = defaultRun): void => removeUnits(oldUnits(), run)();

/** Removes the service, also the ones of an older version. The hub runs on until the caller has replaced it and calls the returned function. */
export const removeService = (run: Run = defaultRun): (() => void) => removeUnits([...(isServiceInstalled() ? (["hub"] as const) : []), ...oldUnits()], run);

function removeUnits(names: readonly UnitName[], run: Run): () => void {
  if (names.length === 0) return () => {};
  if (!MAC) run("systemctl", ["--user", "disable", ...names.map(unitName)]);
  for (const name of names) fs.rmSync(unitPath(name), { force: true });
  log.info("service_units_removed", { names });
  return () => {
    for (const name of names) {
      if (MAC) succeeds(run, "launchctl", ["bootout", macTarget(name)]);
      else succeeds(run, "systemctl", ["--user", "stop", unitName(name)]);
    }
    if (!MAC) succeeds(run, "systemctl", ["--user", "daemon-reload"]);
  };
}

/** What the service manager says about the hub, or null when the service is off. */
export async function serviceState(home?: string, run: (command: string, args: string[]) => Promise<string> = runForOutput): Promise<"running" | "stopped" | null> {
  if (!isServiceInstalled(home)) return null;
  const running = MAC
    ? /state = running/.test(await run("launchctl", ["print", macTarget()]))
    : (await run("systemctl", ["--user", "is-active", unitName("hub")])).trim() === "active";
  return running ? "running" : "stopped";
}

/** `is-active` of a stopped unit has an exit code of its own, so only the output counts. */
function runForOutput(command: string, args: string[]): Promise<string> {
  if (process.env.NODE_TEST_CONTEXT !== undefined || process.env.PI_TEST_ISOLATED === "1") return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: 5_000 }, (_error, stdout) => resolve(stdout ?? ""));
  });
}

const SERVER_ENV_RE = /^(GH_TOKEN|GITHUB_TOKEN|GH_HOST|GH_CONFIG_DIR|DISCORD_\w+|PIDASH_\w+|PI_(WS|PIDASH|PIDIFF|STATUSPAGE)_\w+|PI_REMOTE_MACHINES_ENABLED|HTTPS?_PROXY|NO_PROXY)$/i;
/** The service takes these from the global settings and nowhere else. */
const ADDRESS_ENV_RE = /_(PORT|BIND|LOCKFILE|ENABLE)$/;

/** Variables for the servers, readable only by the user. */
export const serviceEnvPath = (): string => path.join(os.homedir(), ".pi", "service.env");

export function readServiceEnv(): Record<string, string> {
  try {
    return parseEnv(fs.readFileSync(serviceEnvPath(), "utf8")) as Record<string, string>;
  } catch (error: any) {
    if (error?.code !== "ENOENT") log.warn("service_env_unreadable", { error: error?.code ?? "unknown" });
    return {};
  }
}

/** The text of the file, and the names whose value the file format cannot hold. */
export function formatServiceEnv(values: Record<string, string>): { text: string; refused: string[] } {
  const refused: string[] = [];
  const lines = Object.entries(values).flatMap(([name, value]) => {
    const quote = ["'", "`", '"'].find((mark) => !value.includes(mark) && (mark !== '"' || !value.includes("\\")));
    if (quote) return [`${name}=${quote}${value}${quote}\n`];
    refused.push(name);
    return [];
  });
  return { text: lines.join(""), refused };
}

/** Adds variables to the file. Returns the names it could not store. */
export function saveServiceEnv(values: Record<string, string>): string[] {
  // A value that cannot be stored must not cost the old one.
  const { refused } = formatServiceEnv(values);
  const storable = Object.entries(values).filter(([name]) => !refused.includes(name));
  const { text } = formatServiceEnv({ ...readServiceEnv(), ...Object.fromEntries(storable) });
  const file = serviceEnvPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new file, so that its rights never depend on those of an old one.
  const next = `${file}.${process.pid}`;
  fs.rmSync(next, { force: true });
  fs.writeFileSync(next, text, { mode: 0o600, flag: "wx" });
  fs.renameSync(next, file);
  return refused;
}

export const removeServiceEnv = (): void => fs.rmSync(serviceEnvPath(), { force: true });

/**
 * Names of variables the servers read that are set here, but not for the service or with another value there.
 * Values are never returned.
 */
export function variablesTheServiceLacks(env: NodeJS.ProcessEnv = process.env, run: Run = defaultRun, saved: Record<string, string> = readServiceEnv()): string[] {
  let own: Record<string, string> = {};
  if (!MAC) {
    try {
      const lines = run("systemctl", ["--user", "show-environment"]).split("\n").filter((line) => line.includes("="));
      own = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    } catch {}
  }
  // systemd prints a value with special characters as $'...'; that one only counts as present.
  const has = (key: string): boolean => (key in saved ? saved[key] === env[key] : own[key]?.startsWith("$'") || own[key] === env[key]);
  return Object.keys(env)
    .filter((key) => env[key] && SERVER_ENV_RE.test(key) && !ADDRESS_ENV_RE.test(key) && !has(key))
    .sort();
}
