/** Servers that still run old code after an update. All executors are fakes: no server, port or process. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type DaemonAction, restartOutdatedDaemons } from "../../../extensions/shared/daemon-manager.js";
import { isOlderVersion } from "../../../extensions/shared/daemon-version.js";

describe("isOlderVersion", () => {
  for (const [server, own, older] of [
    ["8.17.1", "8.18.0", true],
    ["8.9.0", "8.10.0", true],
    [null, "8.18.0", true],
    ["8.18.0", "8.18.0", false],
    ["9.0.0", "8.18.0", false],
    ["8.17.1", undefined, false],
  ] as const) {
    it(`${server} is ${older ? "" : "not "}older than ${own}`, () => assert.equal(isOlderVersion(server, own), older));
  }
});

describe("restartOutdatedDaemons", () => {
  /** `versions`: what each server on its port reports; undefined when nothing answers there. */
  async function check(versions: Record<string, string | null | undefined>, status: object = {}) {
    const names = Object.keys(versions);
    const actions: string[] = [];
    const notices: string[] = [];
    const executorOf = (name: string) => names.includes(name)
      ? async (action: DaemonAction) => {
          if (action !== "status") actions.push(`${action} ${name}`);
          return { ok: true, text: "", running: true, port: names.indexOf(name) + 1, ...status };
        }
      : undefined;
    await restartOutdatedDaemons({ hasUI: true, ui: { notify: (text: string) => notices.push(text) } }, executorOf, {
      own: "8.18.0",
      readVersion: async (port) => versions[names[port - 1]!],
    });
    return { actions, notices };
  }

  it("restarts only the servers with old code", async () => {
    const { actions } = await check({ "pi-ws": null, pidash: "8.17.1", statuspage: "8.18.0", pidiff: "8.19.0" });
    assert.deepEqual(actions, ["restart pi-ws", "restart pidash"]);
  });

  it("says which servers were restarted", async () => {
    const { notices } = await check({ pidash: "8.17.1" });
    assert.deepEqual(notices, ["pi-config was updated to 8.18.0, so these servers were restarted: pidash."]);
  });

  it("does nothing on a port that does not answer on this machine", async () => {
    assert.deepEqual(await check({ "pi-ws": undefined }), { actions: [], notices: [] });
  });

  it("does not start a stopped server", async () => {
    assert.deepEqual((await check({ pidash: null }, { running: false })).actions, []);
  });
});
