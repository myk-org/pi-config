import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { commandOf, formatServiceEnv, jitiOfUnit, launchdPlist, serviceTarget, systemdUnit, variablesTheServiceLacks } from "../../../extensions/shared/user-service.ts";

test("the service takes the address of the hub from the global settings, and nothing else decides whether it runs", () => {
  assert.deepEqual(serviceTarget({ pi_ws_bind: "0.0.0.0", pi_ws_port: 5000 }), { enabled: true, port: 5000, bind: "0.0.0.0" });
  assert.deepEqual(serviceTarget({ pidash_enable: false, pidash_bind: "0.0.0.0" }), { enabled: true, port: 19192, bind: "127.0.0.1" }, "removed keys have no effect");
  assert.equal(serviceTarget({ pi_ws_remote_url: "ws://host.example.com:19192/ws/peer" }).enabled, false, "another machine runs the hub, also without a token");
});

test("paths cannot change the meaning of a systemd unit", () => {
  const unit = systemdUnit({ command: ["/opt/no de", '/a"b$c%d'], searchPath: "/bin:/100%", logFile: "/home/dev/.pi/hub.log" });
  assert.ok(unit.includes('ExecStart="/opt/no de" "/a\\"b$$c%%d" "hub"\n'), unit);
  assert.deepEqual(commandOf(unit), ["/opt/no de", '/a"b$c%d', "hub"]);
  const plist = launchdPlist({ command: ["/a & <b>"], searchPath: "/bin", logFile: "/l" });
  assert.deepEqual(commandOf(plist), ["/a & <b>", "hub"]);
  assert.ok(unit.includes('Environment="PATH=/bin:/100%%"\n'), unit);
});

test("missing variables are named, never shown", () => {
  const names = variablesTheServiceLacks({ GH_TOKEN: "made-up", DISCORD_CATEGORY_ID: "1", HOME: "/home/dev", NO_PROXY: "", PI_WS_PORT: "1", GITHUB_TOKEN: "new", GH_HOST: "same", DISCORD_GUILD_ID: "new" }, () => "PATH=/bin\nDISCORD_CATEGORY_ID=1\nDISCORD_GUILD_ID=old\n", { GITHUB_TOKEN: "old", GH_HOST: "same" });
  assert.deepEqual(names, process.platform === "darwin" ? ["DISCORD_CATEGORY_ID", "DISCORD_GUILD_ID", "GH_TOKEN", "GITHUB_TOKEN"] : ["DISCORD_GUILD_ID", "GH_TOKEN", "GITHUB_TOKEN"]);
});

test("a server uses the jiti that started its service", () => {
  for (const write of [systemdUnit, launchdPlist]) {
    const unit = write({ command: ["/bin/node", "/pi/jiti-cli.mjs", "/pi-service.ts"], searchPath: "/bin", logFile: "/l" });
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
