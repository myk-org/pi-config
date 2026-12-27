import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { buildDreamPrompt, evaluateWorthDreaming, hasDreamActivitySinceWatermark } from "../../../extensions/orchestrator/dreaming.js";
import { applyMemoryChange } from "../../../extensions/orchestrator/memory-store.js";
import { addPeerSessionText, registerPeerSessions, returnPeerSessions, takePeerSessions, turnText, waitingPeerSessions } from "../../../extensions/orchestrator/peer-sessions.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const NOW = Date.now();
const MINUTE = 60_000;
const say = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
const project = () => {
  const cwd = makeTempDir("peer-sessions-");
  const memory = path.join(cwd, ".pi", "memory");
  fs.mkdirSync(memory, { recursive: true });
  const watermark = (at: number) => {
    fs.writeFileSync(path.join(memory, ".dream-watermark"), new Date(at).toISOString());
    fs.utimesSync(path.join(memory, ".dream-watermark"), at / 1000, at / 1000);
  };
  /** All that is saved, whatever the files are called. */
  const said = () => {
    const dir = path.join(memory, "peer-sessions");
    return fs.readdirSync(dir).sort().flatMap((name) => {
      let session = name.replace(/^\d+-|-\w+\.jsonl$/g, "");
      return fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n").map((line) => JSON.parse(line))
        .flatMap((line) => { session = line.session ?? session; return line.text ? [`${session}: ${line.text}`] : []; });
    }).join("\n");
  };
  return { cwd, watermark, said };
};

describe("sessions of Podman peers", () => {
  it("keep only what was said, and the end of a turn that is too long for the hub", () => {
    const text = turnText([say("user", "fix it"), { role: "toolResult", content: "secret output" }, { role: "assistant", content: [{ type: "toolCall", name: "bash" }] }, say("assistant", "done")]);
    assert.deepEqual(text.trim().split("\n").map((line) => JSON.parse(line).text), ["fix it", "done"]);
    const long = turnText([...Array.from({ length: 40 }, () => say("assistant", "\"é\"\n".repeat(900))), say("assistant", "the outcome")]);
    assert.ok(Buffer.byteLength(JSON.stringify({ text: long })) < 31_000);
    assert.match(long, /the outcome/);
  });

  it("are saved by the peer after each turn, and not by any other session", () => {
    const { cwd, said } = project();
    const turn = (env: Record<string, string>) =>
      registerPeerSessions({ on: (_name: string, handler: any) => handler({ messages: [say("assistant", "done")] }, { cwd, sessionManager: { getSessionId: () => "s1" } }) } as any, env);
    turn({ PI_COMS_SUPERVISED_PEER: "1" });
    turn({ PI_PODMAN_PEER: "1" });
    assert.deepEqual(waitingPeerSessions(cwd), []);
    turn({ PI_COMS_SUPERVISED_PEER: "1", PI_PODMAN_PEER: "1", PI_PEER_CNAME: "helper" });
    assert.equal(said(), "helper-s1: done");
  });

  it("of a remote peer arrive like its other memory changes, and stay in their folder", async () => {
    const { cwd, said } = project();
    assert.equal(await applyMemoryChange(cwd, { op: "session", category: "../../far-s2", text: turnText([say("assistant", "done")]) }), true);
    assert.equal(said(), "______far-s2: done");
  });

  it("are read by one dream, together with what a failed one left", () => {
    const { cwd, watermark, said } = project();
    const add = (text: string, now: number) => addPeerSessionText(cwd, "helper-s1", turnText([say("assistant", text)]), now);
    watermark(NOW - 5 * MINUTE);
    assert.equal(hasDreamActivitySinceWatermark(cwd), false);
    add("first", NOW - 2);
    add("second", NOW - 1);
    assert.equal(hasDreamActivitySinceWatermark(cwd), true);

    const file = takePeerSessions(cwd, NOW)!;
    assert.ok(buildDreamPrompt(undefined, "/topics", file).includes(`4b. Peer sessions: read ALL of ${file}\n`));
    assert.doesNotMatch(buildDreamPrompt(undefined, "/topics"), /Peer sessions/);
    assert.doesNotMatch(buildDreamPrompt(undefined, "/repo/.pi/memory/topics"), /\/\.\.\//, "the guard refuses such a path");
    assert.equal(takePeerSessions(cwd, NOW), undefined, "another dream does not read them too");

    returnPeerSessions(file, true);
    add("third", NOW + 1);
    const again = takePeerSessions(cwd, NOW + 2)!;
    assert.equal(said(), "helper-s1: first\nhelper-s1: second\nhelper-s1: third");
    returnPeerSessions(again, false);
    assert.equal(waitingPeerSessions(cwd).length, 1);
    takePeerSessions(cwd, NOW + 3);
    assert.deepEqual(waitingPeerSessions(cwd, NOW + 31 * MINUTE), [], "two dreams failed");
    assert.equal(said(), "");
  });

  it("do not pile up where nothing dreams", () => {
    const { cwd } = project();
    const day = 24 * 60 * MINUTE;
    addPeerSessionText(cwd, "old", "{}\n", NOW - 15 * day);
    for (let i = 0; i < 510; i++) addPeerSessionText(cwd, "busy", "{}\n", NOW + i);
    const names = waitingPeerSessions(cwd).map((file) => path.basename(file));
    assert.equal(names.length, 500);
    assert.ok(names[0]!.startsWith(`${NOW + 10}-busy`));
  });

  it("without anything useful are deleted without a dream", async () => {
    const { cwd, watermark, said } = project();
    watermark(NOW - 5 * MINUTE);
    addPeerSessionText(cwd, "helper-s1", turnText([say("user", "hello"), say("assistant", "hi")]));
    let asked = "";
    const registry: any = {
      getModelOfType: (_type: string, provider: string, id: string) => ({ id, provider, api: "mock", type: "classifier" }),
      classify: async (_model: unknown, request: unknown) => {
        asked = JSON.stringify(request);
        return { stopReason: "stop", answers: { worth_dreaming: { type: "bool", probability: 0.1 } } };
      },
    };
    const result = await evaluateWorthDreaming(cwd, {
      decisionCtx: { cwd, modelRegistry: registry, pi: null },
      decisionOpts: { config: { enabled: true, provider: "p", modelId: "m", timeoutMs: 1000 }, pi: null },
    });
    assert.equal(result.worthDreaming, false);
    assert.match(asked, /peer assistant.*hi/);
    assert.equal(said(), "");
  });
});
