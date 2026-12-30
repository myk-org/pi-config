/** The hub with its real request handlers and rights, but without a port, a socket or a file. */
import { EventEmitter } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { Duplex, Readable, Writable } from "node:stream";
import { WebSocketServer } from "ws";
import type { RemoteMachineRecord } from "../../../extensions/shared/remote-machines.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import type { WebServers } from "../../../scripts/ws-hub/web-servers.ts";
import { stubFileSystem } from "./stub-file-system.ts";

export const HUB_PORT = 19192;
/** Address that the requests come from. */
export const CALLER_ADDRESS = "192.0.2.10";

export const settle = () => new Promise((resolve) => setImmediate(resolve));

export function fakeSocket(onFrame: (msg: any, reply: (msg: unknown) => void) => void = () => {}) {
  const sent: any[] = [];
  const socket: any = new EventEmitter();
  const receive = (msg: unknown) => socket.emit("message", JSON.stringify(msg));
  Object.assign(socket, {
    readyState: 1,
    close: () => {},
    send: (raw: string) => { const msg = JSON.parse(raw); sent.push(msg); onFrame(msg, receive); },
  });
  return { socket, sent, receive };
}

type Handler = (req: any, res: any) => void;

/** Requests of `http.request` go to `handler`; one that throws is a server that does not answer. */
export function stubHttpRequests(mock: any, handler: Handler): () => void {
  const stub = mock.method(http, "request", (options: any, onResponse: (res: any) => void) => {
    const chunks: Buffer[] = [];
    const req: any = new Writable({
      write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
      final(done) {
        done();
        const headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
        try {
          answer(handler, options.method, options.path, headers, chunks, (status, text) =>
            onResponse(Object.assign(Readable.from([Buffer.from(text)]), { statusCode: status })));
        } catch (err) {
          req.emit("error", err);
        }
      },
    });
    return req;
  });
  syncBuiltinESMExports();
  return () => { stub.mock.restore(); syncBuiltinESMExports(); };
}

function answer(handler: Handler, method: string, url: string, headers: object, chunks: Buffer[], done: (status: number, text: string) => void): void {
  let status = 200;
  const req = Object.assign(Readable.from(chunks), {
    method, url, headers: { host: `127.0.0.1:${HUB_PORT}`, ...headers }, socket: { remoteAddress: CALLER_ADDRESS },
  });
  handler(req, { writeHead: (code: number) => { status = code; }, end: (text = "") => done(status, text) });
}

/** Hub settings of the developer's shell must not change a test. */
function withoutHubEnv(t: any): void {
  const own = Object.entries(process.env).filter(([name]) => name.startsWith("PI_WS_"));
  for (const [name] of own) delete process.env[name];
  t.after(() => Object.assign(process.env, Object.fromEntries(own)));
}

export async function startHubWithoutPort(t: any, opts: { hubToken?: string; machines?: RemoteMachineRecord[]; files?: Record<string, string>; webServers?: WebServers } = {}) {
  let hub: PiWsServerHandle | undefined;
  withoutHubEnv(t);
  // Before the stubs: hooks run in this order, and the hub still logs when it stops.
  t.after(() => hub?.stop());
  stubFileSystem(t, {}, opts.files);
  let server!: Server;
  t.mock.method(Server.prototype, "listen", function (this: Server) {
    server = this;
    queueMicrotask(() => this.emit("listening"));
    return this;
  });
  let accepted: (ws: any) => void = () => {};
  t.mock.method(WebSocketServer.prototype, "handleUpgrade", (_req: unknown, _socket: unknown, _head: unknown, done: (ws: any) => void) => accepted(done));
  hub = await startPiWsServer({
    port: HUB_PORT, bind: "127.0.0.1", lockfilePath: null, usageDbPath: ":memory:", isLocalClient: () => false,
    hubToken: opts.hubToken ?? "pihub_unused",
    ...(opts.webServers ? { createWebServers: () => opts.webServers! } : {}),
    machinesOptions: { isEnabled: () => true, rexHostRegistrySync: false, loadMachines: () => opts.machines ?? [], saveMachines: () => ({ ok: true }) },
  });

  const auth = (token: string) => (token ? { authorization: `Bearer ${token}` } : {});
  const handler: Handler = (req, res) => { server.emit("request", req, res); };

  /** Opens a WebSocket: the fake socket, or the HTTP status line of the refusal. */
  const open = (url: string, token: string, onFrame?: Parameters<typeof fakeSocket>[0]) =>
    new Promise<ReturnType<typeof fakeSocket> | string>((resolve) => {
      accepted = (done: any) => { const peer = fakeSocket(onFrame); done(peer.socket); resolve(peer); };
      const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { resolve(String(chunk).split("\r\n")[0]!); done(); } });
      const req = Object.assign(Readable.from([]), { method: "GET", url, headers: { host: `127.0.0.1:${HUB_PORT}`, ...auth(token) }, socket: { remoteAddress: CALLER_ADDRESS } });
      server.emit("upgrade", req, socket, Buffer.alloc(0));
    });

  return {
    hub,
    handler,
    open,
    call: (method: string, url: string, token: string, body?: unknown) =>
      new Promise<{ status: number; body: any }>((resolve) => {
        const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
        const headers = { ...auth(token), ...(body === undefined ? {} : { "content-type": "application/json" }) };
        answer(handler, method, url, headers, chunks, (status, text) => resolve({ status, body: JSON.parse(text) }));
      }),
    /** A connected session. It accepts every request of the hub. */
    async connect(token: string, sessionId: string, hello: object = {}) {
      const waiting = new Map<string, (msg: any) => void>();
      const peer = await open("/ws/peer", token, (msg, reply) => {
        if (msg.type === "rpc.request") reply({ type: "rpc.response", msgId: msg.msgId, ok: true, result: { ok: true, reloaded: true, mode: "reload" } });
        else waiting.get(msg.msgId)?.(msg);
      });
      if (typeof peer === "string") throw new Error(peer);
      peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", ...hello });
      let next = 0;
      return {
        ...peer,
        rpc: (domain: string, method: string, params: object) => new Promise<any>((resolve, reject) => {
          const msgId = `${sessionId}-${next++}`;
          waiting.set(msgId, (msg) => (msg.ok ? resolve(msg.result) : reject(new Error(msg.error.message))));
          peer.receive({ type: "rpc.request", msgId, domain, method, params });
        }),
      };
    },
  };
}
