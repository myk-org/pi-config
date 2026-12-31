/** The in-memory machine of the tests in this folder behaves like the real one where the code depends on it (#2387). */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";

const code = (run: () => unknown): string => {
  try {
    run();
    return "no error";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  }
};

it("keeps files, links, modes and errors", () => {
  fs.mkdirSync("/m/a", { recursive: true });
  fs.writeFileSync("/m/a/f", "one", { mode: 0o600 });
  fs.appendFileSync("/m/a/f", " two");
  fs.symlinkSync("a", "/m/link");
  assert.equal(fs.readFileSync("/m/link/f", "utf8"), "one two");
  assert.equal(fs.realpathSync("/m/link/f"), "/m/a/f");
  assert.equal(fs.statSync("/m/a/f").mode & 0o777, 0o600);
  assert.equal(fs.lstatSync("/m/link").isSymbolicLink(), true);

  assert.equal(code(() => fs.readFileSync("/m/none")), "ENOENT");
  assert.equal(code(() => fs.mkdirSync("/m/a")), "EEXIST");
  assert.equal(code(() => fs.writeFileSync("/m/a/f", "", { flag: "wx" })), "EEXIST");
  assert.equal(code(() => fs.rmdirSync("/m/a")), "ENOTEMPTY");
  assert.equal(code(() => fs.openSync("/m/link", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)), "ELOOP");
  fs.chmodSync("/m/a/f", 0);
  assert.equal(code(() => fs.readFileSync("/m/a/f")), "EACCES");

  fs.rmSync("/m/link");
  fs.renameSync("/m/a", "/m/b");
  assert.deepEqual(fs.readdirSync("/m", { recursive: true }), ["b", "b/f"]);
});

it("gives callbacks and promises what Node gives them", async () => {
  fs.writeFileSync("/f", "text");
  const fd = fs.openSync("/f", "r");
  const buffer = Buffer.alloc(4);
  const got = await new Promise<Buffer>((resolve) => fs.read(fd, buffer, 0, 4, 0, (_err, _count, same) => resolve(same)));
  assert.equal(got, buffer);
  assert.equal(got.toString(), "text");
  fs.closeSync(fd);
  await assert.rejects(fs.promises.open("/f"), /does not support/);
});

it("has nothing of the real machine but source files", () => {
  assert.equal(fs.existsSync("/etc/passwd"), false);
  assert.equal(fs.existsSync(".git"), false);
  assert.equal(fs.existsSync("package.json"), true);
  fs.writeFileSync("package.json", "mine");
  assert.equal(fs.readFileSync("package.json", "utf8"), "mine");
  fs.rmSync("package.json");
  // Source files can only be read, and descriptors of somebody else cannot be used.
  assert.equal(code(() => fs.openSync("package.json", "r+")), "ENOENT");
  assert.equal(code(() => fs.fstatSync(0)), "EBADF");
});

it("starts no program and signals no process", async () => {
  assert.equal((spawnSync("ls").error as NodeJS.ErrnoException).code, "ENOENT");
  const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => execFile("ls", (err) => resolve(err as NodeJS.ErrnoException)));
  assert.equal(error?.code, "ENOENT");
  assert.equal(process.kill(process.pid, 0), true);
  assert.equal(code(() => process.kill(process.pid + 1, 0)), "ESRCH");
});

it("connects only to servers of this process", async () => {
  const server = http.createServer((req, res) => void req.pipe(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const post = (host: string) => new Promise<string>((resolve) => {
    const req = http.request({ host, port, method: "POST", agent: false }, async (res) => {
      let text = "";
      for await (const part of res) text += part;
      resolve(text);
    });
    req.on("error", (err: NodeJS.ErrnoException) => resolve(err.code ?? ""));
    req.end("hello");
  });
  assert.equal(await post("127.0.0.1"), "hello");
  assert.equal(await post("192.0.2.10"), "ECONNREFUSED");
  assert.equal(await post("::1"), "ECONNREFUSED");
  let closed = 0;
  server.on("close", () => closed++);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, 1);
  assert.equal(await post("127.0.0.1"), "ECONNREFUSED");
});
