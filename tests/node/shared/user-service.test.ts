import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { commandOf, formatServiceEnv, jitiOfUnit, launchdPlist, restartThroughService, serviceTarget, systemdUnit, variablesTheServiceLacks } from "../../../extensions/shared/user-service.ts";

test("the service uses the addresses the sessions expect", () => {
  assert.deepEqual(serviceTarget("pidash", { pi_ws_bind: "127.0.0.1", pidash_bind: "0.0.0.0", pidash_port: 5000 }), { enabled: true, port: 5000, bind: "0.0.0.0", remoteReadOnly: false });
  assert.deepEqual(serviceTarget("statuspage", { pi_ws_bind: "0.0.0.0", statuspage_enable: false, statuspage_port: 5001 }), { enabled: false, port: 5001, bind: "0.0.0.0", remoteReadOnly: true });
  assert.deepEqual(serviceTarget("pidiff", { pi_ws_bind: "127.0.0.1", pidiff_bind: "0.0.0.0" }), { enabled: true, port: 19290, bind: "127.0.0.1", remoteReadOnly: false });
  assert.equal(serviceTarget("hub", { pi_ws_remote_url: "ws://host.example.com:19192/ws/peer" }).enabled, false, "another machine runs the hub");
});

test("paths cannot change the meaning of a systemd unit", () => {
  const unit = systemdUnit("hub", { command: ["/opt/no de", '/a"b$c%d'], searchPath: "/bin:/100%", logFile: "/home/dev/.pi/hub.log" });
  assert.ok(unit.includes('ExecStart="/opt/no de" "/a\\"b$$c%%d" "hub"\n'), unit);
  assert.deepEqual(commandOf(unit), ["/opt/no de", '/a"b$c%d', "hub"]);
  const plist = launchdPlist("hub", { command: ["/a & <b>"], searchPath: "/bin", logFile: "/l" });
  assert.deepEqual(commandOf(plist), ["/a & <b>", "hub"]);
  assert.ok(unit.includes('Environment="PATH=/bin:/100%%"\n'), unit);
});

test("missing variables are named, never shown", () => {
  const names = variablesTheServiceLacks({ GH_TOKEN: "made-up", DISCORD_CATEGORY_ID: "1", HOME: "/home/dev", NO_PROXY: "", PI_WS_PORT: "1", GITHUB_TOKEN: "new", GH_HOST: "same", DISCORD_GUILD_ID: "new" }, () => "PATH=/bin\nDISCORD_CATEGORY_ID=1\nDISCORD_GUILD_ID=old\n", { GITHUB_TOKEN: "old", GH_HOST: "same" });
  assert.deepEqual(names, process.platform === "darwin" ? ["DISCORD_CATEGORY_ID", "DISCORD_GUILD_ID", "GH_TOKEN", "GITHUB_TOKEN"] : ["DISCORD_GUILD_ID", "GH_TOKEN", "GITHUB_TOKEN"]);
});

test("a server uses the jiti that started its service", () => {
  for (const write of [systemdUnit, launchdPlist]) {
    const unit = write("hub", { command: ["/bin/node", "/pi/jiti-cli.mjs", "/pi-service.ts"], searchPath: "/bin", logFile: "/l" });
    assert.equal(jitiOfUnit(unit, () => true), "/pi/jiti-cli.mjs");
    assert.equal(jitiOfUnit(unit, () => false), undefined, "gone after an update of Pi");
  }
});

test("saved variables come back unchanged", () => {
  const values = { A: " x=1 # no comment $HOME \\n ", B: "it's", C: `both ' and "`, D: "two\nlines", E: "\nEVIL=1\n" };
  const { text, refused } = formatServiceEnv({ ...values, F: "'`\"" });
  assert.deepEqual({ ...parseEnv(text) }, values);
  assert.deepEqual(refused, ["F"], "not storable, so named");
});

test("a deploy restarts a server through the service only when that runs it and can start it", () => {
  const unit = systemdUnit("statuspage", { command: ["/bin/node", "/jiti.mjs", "/pi-service.ts"], searchPath: "/bin", logFile: "/l" });
  const restart = (deps: { unit?: string | null; pid?: number; gone?: string; enabled?: boolean }): [string, string[]] => {
    const calls: string[] = [];
    const run = (_command: string, args: string[]): string => {
      if (args.includes("show") || args[0] === "print") return process.platform === "darwin" ? `pid = ${deps.pid ?? 42}` : `${deps.pid ?? 42}\n`;
      calls.push(args.find((arg) => /^(restart|kickstart|stop|bootout)$/.test(arg)) ?? args.join(" "));
      return "";
    };
    const result = restartThroughService("statuspage", {
      run,
      readUnit: () => (deps.unit === undefined ? unit : deps.unit),
      exists: (file) => file !== deps.gone,
      isEnabled: () => deps.enabled ?? true,
    });
    return [result, calls];
  };
  const mac = process.platform === "darwin";
  assert.deepEqual(restart({}), ["restarted", [mac ? "kickstart" : "restart"]]);
  assert.deepEqual(restart({ enabled: false }), ["disabled", [mac ? "bootout" : "stop"]]);
  assert.deepEqual(restart({ gone: "/jiti.mjs" }), ["outdated", []], "the running server is left alone");
  assert.deepEqual(restart({ pid: 0 }), ["not-running", []], "someone else started the server");
  assert.deepEqual(restart({ unit: null }), ["not-running", []], "no service");
});
