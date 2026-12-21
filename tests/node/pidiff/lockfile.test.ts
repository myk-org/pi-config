/**
 * Unit tests for extensions/pidiff/lockfile.ts:
 * lockfile read/write/remove, `findLiveLockfile`, `killDaemonByPid`,
 * `stopPidiffDaemon`, `registerServerPidFile`, `findFreePort`, `isPortFree`,
 * and `resolveSpawnPort`.
 *
 * Run with: npx tsx --test tests/node/pidiff/lockfile.test.ts
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import * as net from "node:net";
import { join } from "node:path";
import {
  findFreePort,
  findLiveLockfile,
  isPortFree,
  killDaemonByPid,
  readLockfile,
  registerServerPidFile,
  removeLockfile,
  resolveSpawnPort,
  stopPidiffDaemon,
  writeLockfile,
} from "../../../extensions/pidiff/lockfile.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("findLiveLockfile (#1020)", () => {
  let server: Server | undefined;

  const listenHealthy = async (): Promise<number> => {
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return (server!.address() as { port: number }).port;
  };

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("finds the live daemon in a later dir when the first record is stale", async () => {
    const livePort = await listenHealthy();
    const firstDir = makeTempDir("pidiff-live-first-");
    const secondDir = makeTempDir("pidiff-live-second-");
    try {
      const deadPort = await findFreePort();
      writeLockfile(firstDir, deadPort, null, () => {});
      writeLockfile(secondDir, livePort, null, () => {});
      assert.strictEqual(readLockfile(firstDir)!.port, deadPort);
      assert.strictEqual(await findLiveLockfile([firstDir, secondDir]), livePort);
    } finally {
      rmSync(firstDir, { recursive: true, force: true });
      rmSync(secondDir, { recursive: true, force: true });
    }
  });

  it("returns null when no recorded port is healthy", async () => {
    const runDir = makeTempDir("pidiff-live-");
    try {
      writeLockfile(runDir, await findFreePort(), null, () => {});
      assert.strictEqual(await findLiveLockfile([runDir, ""]), null);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("skips ports in skipPorts without probing them (#1269)", async () => {
    const runDir = makeTempDir("pidiff-skip-run-");
    const legacyDir = makeTempDir("pidiff-skip-legacy-");
    try {
      writeLockfile(runDir, 45001, null, () => {});
      writeLockfile(legacyDir, 45001, null, () => {});
      const probed: number[] = [];
      const fakeProbe = async (port: number) => {
        probed.push(port);
        return false;
      };
      assert.strictEqual(await findLiveLockfile([runDir, legacyDir], new Set([45001]), fakeProbe), null);
      assert.deepStrictEqual(probed, []);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it("probes a duplicate port across lock dirs only once (#1269)", async () => {
    const runDir = makeTempDir("pidiff-dedup-run-");
    const legacyDir = makeTempDir("pidiff-dedup-legacy-");
    try {
      writeLockfile(runDir, 45002, null, () => {});
      writeLockfile(legacyDir, 45002, null, () => {});
      const probed: number[] = [];
      const fakeProbe = async (port: number) => {
        probed.push(port);
        return false;
      };
      assert.strictEqual(await findLiveLockfile([runDir, legacyDir], undefined, fakeProbe), null);
      assert.deepStrictEqual(probed, [45002]);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe("lockfile read/write/remove", () => {
  it("round-trips port with pid through lockfile", () => {
    const dir = makeTempDir("pidiff-lf-");
    try {
      writeLockfile(dir, 12345, 99999, () => {});
      assert.deepStrictEqual(readLockfile(dir), { port: 12345, pid: 99999 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles null pid in lockfile", () => {
    const dir = makeTempDir("pidiff-lf-");
    try {
      writeLockfile(dir, 8080, null, () => {});
      assert.deepStrictEqual(readLockfile(dir), { port: 8080, pid: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for non-existent dir", () => {
    assert.strictEqual(readLockfile("/tmp/nonexistent-pidiff-lf-" + Date.now()), null);
  });

  it("ignores a non-regular port file instead of blocking", () => {
    const dir = makeTempDir("pidiff-lf-");
    try {
      mkdirSync(join(dir, "pidiff.port"));
      assert.strictEqual(readLockfile(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes port/pid lockfiles via removeLockfile", () => {
    const dir = makeTempDir("pidiff-lf-");
    try {
      writeLockfile(dir, 12345, 99999, () => {});
      assert.ok(existsSync(join(dir, "pidiff.port")));
      assert.ok(existsSync(join(dir, "pidiff.pid")));
      removeLockfile(dir, () => {});
      assert.ok(!existsSync(join(dir, "pidiff.port")));
      assert.ok(!existsSync(join(dir, "pidiff.pid")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles missing files gracefully in removeLockfile", () => {
    const dir = makeTempDir("pidiff-lf-");
    try {
      assert.doesNotThrow(() => removeLockfile(dir, () => {}));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("killDaemonByPid & stopPidiffDaemon", () => {
  it("returns false for a non-existent pid file", () => {
    assert.strictEqual(killDaemonByPid("/tmp/nonexistent-pid-" + Date.now(), () => {}), false);
  });

  it("returns false for an invalid pid in file", () => {
    const dir = makeTempDir("pidiff-kill-");
    const pidFile = join(dir, "pidiff.pid");
    try {
      writeFileSync(pidFile, "not-a-number");
      assert.strictEqual(killDaemonByPid(pidFile, () => {}), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cleans up pid file for a dead pid", () => {
    const dir = makeTempDir("pidiff-kill-");
    const pidFile = join(dir, "pidiff.pid");
    try {
      writeFileSync(pidFile, "999999999");
      assert.strictEqual(killDaemonByPid(pidFile, () => {}), false);
      assert.ok(!existsSync(pidFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stopPidiffDaemon clears lockfiles in .pi/run", () => {
    const runDir = makeTempDir("pidiff-stop-");
    try {
      writeLockfile(runDir, 41000, 999999998, () => {});
      stopPidiffDaemon(runDir, () => {});
      assert.ok(!existsSync(join(runDir, "pidiff.port")));
      assert.ok(!existsSync(join(runDir, "pidiff.pid")));
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("registerServerPidFile", () => {
  it("writes .pi/run/pidiff.pid then removes it on cleanup", () => {
    const project = makeTempDir("pidiff-srv-");
    try {
      const cleanup = registerServerPidFile(project, () => {}, process.pid);
      const pidFile = join(project, ".pi", "run", "pidiff.pid");
      assert.strictEqual(readFileSync(pidFile, "utf-8"), String(process.pid));
      cleanup();
      assert.strictEqual(existsSync(pidFile), false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("preserves pid file on exit cleanup if overwritten by another live pid", () => {
    const project = makeTempDir("pidiff-srv-");
    try {
      const cleanup = registerServerPidFile(project, () => {}, 999999991);
      const pidFile = join(project, ".pi", "run", "pidiff.pid");
      writeFileSync(pidFile, String(process.pid));
      cleanup();
      assert.strictEqual(existsSync(pidFile), true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("port probing (findFreePort, isPortFree, resolveSpawnPort)", () => {
  it("findFreePort returns a valid ephemeral TCP port", async () => {
    const port = await findFreePort();
    assert.ok(port > 0 && port < 65536);
  });

  it("resolveSpawnPort reuses a free preferred port", async () => {
    const free = await findFreePort();
    assert.strictEqual(await resolveSpawnPort(free), free);
  });

  it("findFreePort and isPortFree honor an explicit non-default bind address", async () => {
    const port = await findFreePort("listen", "0.0.0.0");
    assert.ok(port > 0 && port < 65536);
    assert.strictEqual(await isPortFree(port, "0.0.0.0"), true);
    assert.strictEqual(await resolveSpawnPort(port, "0.0.0.0"), port);
  });

  it("resolveSpawnPort allocates a new port when the preferred port is occupied", async () => {
    const blocker = net.createServer();
    const busy = await new Promise<number>((resolve) => {
      blocker.listen(0, "127.0.0.1", () => {
        resolve((blocker.address() as net.AddressInfo).port);
      });
    });
    try {
      assert.strictEqual(await isPortFree(busy), false);
      const allocated = await resolveSpawnPort(busy);
      assert.notStrictEqual(allocated, busy);
      assert.ok(allocated > 0 && allocated < 65536);
    } finally {
      await new Promise<void>((resolve) => { blocker.close(() => resolve()); });
    }
  });
});
