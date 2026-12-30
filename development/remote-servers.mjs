/**
 * Runs on the machine of the hub; deploy-remote.sh sends it over SSH.
 *   status                    the hash of the test build that the services use, or nothing
 *   install <hash> <package>  install the package in its own folder, start the servers from it and check them
 *   rollback                  start the servers from the installed release again and remove the test build
 *
 * The installed release is never changed, so the Pi sessions of this machine keep it.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SERVER_SCRIPTS = {
  hub: "scripts/pi-ws-server.ts",
  pidash: "scripts/pidash-server.ts",
  pidiff: "scripts/pidiff-server.ts",
  statuspage: "scripts/statuspage/statuspage_server.py",
};
const NAMES = Object.keys(SERVER_SCRIPTS);
const START_LIMIT_MS = 90_000;
const STOP_LIMIT_MS = 15_000;

const home = os.homedir();
const folder = path.join(home, ".pi", "stage-servers");
const unitName = (name) => `pi-config-${name}.service`;
const unitFile = (name) => path.join(home, ".pi", "run", "service", unitName(name));
const dropIn = (name) => path.join(home, ".config", "systemd", "user", `${unitName(name)}.d`, "stage-servers.conf");

const say = (text) => process.stdout.write(`${text}\n`);
const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the services run instead of their own command. It reads the unit on every start, because an update of Pi or
 * Node writes new paths there, and it goes back to the release once another version is installed.
 */
export function startScript() {
  return `#!/bin/sh
# Written by development/deploy-remote.sh. Remove with development/deploy-remote.sh --rollback.
name=$1
here=$(dirname "$0")
eval "set -- $(sed -n 's/^ExecStart=//p' "$here/../run/service/pi-config-$name.service" | sed 's/%%/%/g')"
# $1 node, $2 jiti, $3 pi-service.ts of the release
release=$(sed -n 's/^  "version": "\\([^"]*\\)".*/\\1/p' "\${3%/scripts/pi-service.ts}/package.json")
stage="$here/$(cat "$here/current")/node_modules/pi-orchestrator-config/scripts/pi-service.ts"
if [ -f "$stage" ] && [ "$release" = "$(cat "$here/release")" ]; then exec "$1" "$2" "$stage" "$name"; fi
exec "$1" "$2" "$3" "$name"
`;
}

export const dropInText = (name, startFile) => `[Service]
ExecStart=
ExecStart="/bin/sh" "${startFile.replace(/%/g, "%%").replace(/\$/g, "$$$$")}" "${name}"
`;

/** The pid of the process that listens on a port, from \`ss -ltnp\`. */
export const listenerPid = (output) => Number(/\bpid=(\d+)/.exec(output)?.[1] ?? 0);

const commandLine = (pid) => {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
};
const mainPid = (name) => Number(systemctl("show", "--property=MainPID", "--value", unitName(name)));
const portPid = (port) => listenerPid(execFileSync("ss", ["-H", "-ltnp", `sport = :${port}`], { encoding: "utf8" }));

/** Port, address and on/off of every server, from the code and the settings of this machine. */
async function readTargets() {
  const missing = NAMES.filter((name) => !fs.existsSync(unitFile(name)));
  if (process.platform !== "linux" || missing.length > 0) {
    throw new Error("The servers of this machine do not run as a service. Run /pi-service on in Pi there (Linux with systemd), then deploy again.");
  }
  const [node, jitiCli, script] = [.../"((?:[^"\\]|\\.)*)"/g[Symbol.matchAll](/^ExecStart=(.*)$/m.exec(fs.readFileSync(unitFile("hub"), "utf8"))?.[1] ?? "")].map((match) => match[1].replace(/%%/g, "%"));
  for (const file of [node, jitiCli, script]) {
    if (!file || !fs.existsSync(file)) throw new Error(`The hub service points to a missing file (${file}). Run /pi-service on in Pi on that machine, then deploy again.`);
  }
  const release = path.dirname(path.dirname(script));
  const { createJiti } = await import(path.join(path.dirname(jitiCli), "jiti.mjs"));
  const { serviceTarget } = await createJiti(script).import(path.join(release, "extensions", "shared", "user-service.ts"));
  const targets = NAMES.map((name) => ({ name, ...serviceTarget(name) }));
  if (!targets[0].enabled) throw new Error("This machine uses the hub of another machine itself (pi_ws_remote_url), so no server runs here.");
  return { node, release, targets: targets.filter(({ enabled }) => enabled) };
}

/** A server that a Pi session started outside of its service. Another program on the port stops the deploy. */
function findStrays(targets) {
  return targets.flatMap(({ name, port }) => {
    const pid = portPid(port);
    if (!pid || pid === mainPid(name)) return [];
    if (!commandLine(pid).some((part) => part.endsWith(SERVER_SCRIPTS[name]))) throw new Error(`Port ${port} of ${name} belongs to another program (pid ${pid}).`);
    return [{ name, pid }];
  });
}

async function stop(pid) {
  const alive = () => commandLine(pid).length > 0;
  process.kill(pid, "SIGTERM");
  for (const end = Date.now() + STOP_LIMIT_MS; alive() && Date.now() < end; ) await sleep(200);
  if (alive()) process.kill(pid, "SIGKILL");
}

async function problemOf({ name, port, bind }, root) {
  const pid = mainPid(name);
  if (!pid) return "its service does not run";
  const running = commandLine(pid).find((part) => part.endsWith(SERVER_SCRIPTS[name]));
  if (!running) return "it is still starting";
  if (!fs.realpathSync(running).startsWith(`${fs.realpathSync(root)}${path.sep}`)) return `it runs ${running}`;
  if (portPid(port) !== pid) return `it does not listen on port ${port}`;
  const host = bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind.includes(":") ? `[${bind}]` : bind;
  try {
    const answer = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
    return answer.ok ? "" : `it answers ${answer.status}`;
  } catch (error) {
    return `it does not answer (${error.cause?.code ?? error.name})`;
  }
}

/** Restarts all servers and waits until each one runs from `root` and answers. Returns what is wrong. */
async function restart(targets, root) {
  systemctl("daemon-reload");
  for (const { pid } of findStrays(targets)) await stop(pid);
  systemctl("reset-failed", ...targets.map(({ name }) => unitName(name)));
  systemctl("restart", ...targets.map(({ name }) => unitName(name)));
  let problems = [];
  for (const end = Date.now() + START_LIMIT_MS; Date.now() < end; await sleep(1000)) {
    problems = [];
    for (const target of targets) {
      const problem = await problemOf(target, root);
      if (problem) problems.push(`${target.name}: ${problem}`);
    }
    if (problems.length === 0) return problems;
  }
  return problems;
}

const removeDropIns = () => {
  for (const name of NAMES) {
    fs.rmSync(dropIn(name), { force: true });
    try {
      fs.rmdirSync(path.dirname(dropIn(name)));
    } catch {
      // Gone, or the user has other files there.
    }
  }
};

async function backToRelease({ release, targets }) {
  removeDropIns();
  const problems = await restart(targets, release);
  if (problems.length > 0) throw new Error(`The installed release does not start either. ${problems.join(", ")}`);
  fs.rmSync(folder, { recursive: true, force: true });
}

async function install(hash, archive) {
  const machine = await readTargets();
  findStrays(machine.targets);
  const next = path.join(folder, hash);
  fs.rmSync(next, { recursive: true, force: true });
  fs.mkdirSync(next, { recursive: true });
  try {
    fs.writeFileSync(path.join(next, "package.json"), "{}\n");
    execFileSync("npm", ["install", "--prefix", next, "--no-audit", "--no-fund", "--legacy-peer-deps", "--omit=dev", archive], {
      env: { ...process.env, PATH: `${path.dirname(machine.node)}:${process.env.PATH}` },
      stdio: ["ignore", "ignore", "inherit"],
    });
  } catch (error) {
    fs.rmSync(next, { recursive: true, force: true });
    throw new Error("The test build could not be installed. Nothing was changed on the running servers.", { cause: error });
  }
  const version = JSON.parse(fs.readFileSync(path.join(machine.release, "package.json"), "utf8")).version;
  const startFile = path.join(folder, "start.sh");
  fs.writeFileSync(startFile, startScript());
  fs.writeFileSync(path.join(folder, "release"), version);
  fs.writeFileSync(path.join(folder, "current"), hash);
  for (const { name } of machine.targets) {
    fs.mkdirSync(path.dirname(dropIn(name)), { recursive: true });
    fs.writeFileSync(dropIn(name), dropInText(name, startFile));
  }
  const problems = await restart(machine.targets, next);
  if (problems.length > 0) {
    say(`The test build does not work: ${problems.join(", ")}. Going back to release ${version}…`);
    await backToRelease(machine);
    throw new Error(`The servers run release ${version} again. The reason is in the server logs in ~/.pi on that machine.`);
  }
  for (const entry of fs.readdirSync(folder)) {
    if (!["start.sh", "release", "current", hash].includes(entry)) fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
  }
  say(`Running from the test build: ${machine.targets.map(({ name }) => name).join(", ")}`);
}

/** Empty when the services do not use the test build, for example after an update of the release. */
async function status() {
  const { targets } = await readTargets();
  if (!fs.existsSync(path.join(folder, "current"))) return;
  const hash = fs.readFileSync(path.join(folder, "current"), "utf8");
  for (const target of targets) if (await problemOf(target, path.join(folder, hash)).catch(() => "missing")) return;
  process.stdout.write(hash);
}

async function rollback() {
  if (!fs.existsSync(folder)) return say("No test build is installed there.");
  const machine = await readTargets();
  await backToRelease(machine);
  say("The servers run the installed release again.");
}

if (process.env.NODE_TEST_CONTEXT === undefined) {
  const [command, hash, archive] = process.argv.slice(2);
  try {
    if (command === "install") await install(hash, archive);
    else if (command === "rollback") await rollback();
    else await status();
  } catch (error) {
    process.stderr.write(`❌ ${error.message}\n`);
    process.exitCode = 1;
  }
}
