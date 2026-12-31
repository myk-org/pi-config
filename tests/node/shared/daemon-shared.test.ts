import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";

it("answers 400 to a request or upgrade whose target is not a URL", () => {
  const { server } = createDaemonServer({
    port: 0, uiDir: "/nonexistent", uiName: "test", log: () => {},
    disablePiWs: true, registerSignalHandlers: false, onPiMessage: () => {}, onPiClose: () => {},
  });
  const seen: unknown[] = [];
  const req = { url: "//", method: "GET", headers: {} };
  server.emit("request", req as any, { writeHead: (status: number) => seen.push(status), end: () => seen.push("end") } as any);
  server.emit("upgrade", req as any, { write: (line: string) => seen.push(line.split("\r\n")[0]), destroy: () => seen.push("closed") } as any, Buffer.alloc(0));
  assert.deepEqual(seen, [400, "end", "HTTP/1.1 400 Bad Request", "closed"]);
});

describe("daemon browser fanout helpers (#1265, #1283)", () => {
  it("sendToMatchingBrowsers filters, accepts raw strings, and removes broken sockets", () => {
    const daemon = createDaemonServer({
      port: 0,
      uiDir: "/nonexistent",
      uiName: "test",
      log: () => {},
      onPiMessage: () => {},
      onPiClose: () => {},
    });

    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const wsA = { send: (data: string) => receivedA.push(data) };
    const wsB = { send: (data: string) => receivedB.push(data) };
    const wsBroken = { send: () => { throw new Error("closed"); } };

    daemon.browserClients.add(wsA);
    daemon.browserClients.add(wsB);
    daemon.browserClients.add(wsBroken);
    daemon.browserWatchMap.set(wsA, "s1");
    daemon.browserWatchMap.set(wsB, "s2");
    daemon.browserWatchMap.set(wsBroken, "s1");

    daemon.sendToMatchingBrowsers((_ws, watch) => watch === "s1", { type: "ping" });
    assert.deepEqual(receivedA, ['{"type":"ping"}']);
    assert.deepEqual(receivedB, []);
    assert.equal(daemon.browserClients.has(wsBroken), false, "broken socket removed");

    daemon.sendToMatchingBrowsers((_ws, watch) => watch === "s2", '{"raw":true}');
    assert.deepEqual(receivedB, ['{"raw":true}']);

    daemon.broadcastToBrowsers('{"broadcast":1}');
    assert.deepEqual(receivedA, ['{"type":"ping"}', '{"broadcast":1}']);
    assert.deepEqual(receivedB, ['{"raw":true}', '{"broadcast":1}']);
  });

  it("stop() terminates connected /ws/pi peers without hanging", async () => {
    const daemon = createDaemonServer({
      port: 0,
      uiDir: "/nonexistent",
      uiName: "test",
      log: () => {},
      registerSignalHandlers: false,
      onPiMessage: () => {},
      onPiClose: () => {},
    });

    await new Promise<void>((resolve) => daemon.start(resolve));
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.getPort()}/ws/pi`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      assert.equal(daemon.piWss?.clients.size, 1);

      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await Promise.race([
        daemon.stop(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("daemon.stop() hung with connected /ws/pi peer")), 2_000),
        ),
      ]);
      await closed;
      assert.equal(daemon.piWss?.clients.size, 0);
    } finally {
      try { ws.terminate(); } catch {}
    }
  });
});
