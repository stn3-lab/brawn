import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import {
  acquireDaemonLock,
  acquireSingletonDaemon,
  cleanStaleDaemonState,
  createDaemonToken,
  daemonLockPath,
  daemonMetaPath,
  ensureDaemonRunning,
  isPidAlive,
  probeDaemonHealth,
  readDaemonMetadata,
  releaseDaemonLock,
  removeDaemonMetadata,
  writeDaemonMetadata,
  type LifecycleFetch,
} from "./lifecycle";
import type { DaemonMetadata } from "./types";

function tmp(prefix = "brawn-daemon-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function metadata(overrides: Partial<DaemonMetadata> = {}): DaemonMetadata {
  return {
    pid: process.pid,
    port: 47821,
    token: "daemon-token",
    mode: "standalone",
    version: "0.3.0",
    started_at: new Date().toISOString(),
    host_adapter: "agy",
    ...overrides,
  };
}

function healthResponse(ok = true) {
  return {
    ok,
    status: ok ? 200 : 503,
    json: async () => ({ ok }),
  };
}

test("writes daemon.json atomically with owner-only permissions", () => {
  const dir = tmp();
  try {
    const meta = metadata();
    writeDaemonMetadata(dir, meta);
    assert.deepEqual(readDaemonMetadata(dir), meta);
    if (process.platform !== "win32") {
      const mode = fs.statSync(daemonMetaPath(dir)).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    assert.equal(fs.existsSync(`${daemonMetaPath(dir)}.tmp`), false);
    assert.equal(readDaemonMetadata(path.join(dir, "missing")), null);
    fs.writeFileSync(daemonMetaPath(dir), "{not json");
    assert.equal(readDaemonMetadata(dir), null);
    writeDaemonMetadata(dir, meta);
    assert.equal(removeDaemonMetadata(dir, process.pid + 1), false);
    assert.deepEqual(readDaemonMetadata(dir), meta);
    assert.equal(removeDaemonMetadata(dir, process.pid), true);
    assert.equal(readDaemonMetadata(dir), null);
  } finally {
    cleanup(dir);
  }
});

test("probeDaemonHealth requires a 200 response with ok:true", async () => {
  const meta = metadata();
  assert.equal(await probeDaemonHealth(meta, 100, async () => healthResponse(true)), true);
  assert.equal(await probeDaemonHealth(meta, 100, async () => healthResponse(false)), false);
  assert.equal(
    await probeDaemonHealth(meta, 100, async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false }),
    })),
    false,
  );
  assert.equal(
    await probeDaemonHealth(meta, 100, async () => {
      throw new Error("refused");
    }),
    false,
  );
});

test("cleans stale metadata and takes the singleton lock", async () => {
  const dir = tmp();
  try {
    writeDaemonMetadata(dir, metadata({ pid: 999_999 }));
    let probed = 0;
    const result = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "standalone",
      isPidAlive: () => false,
      fetchImpl: async () => {
        probed += 1;
        return healthResponse(false);
      },
    });
    assert.equal(result.acquired, true);
    assert.equal(result.alreadyRunning, undefined);
    assert.equal(probed, 0);
    assert.equal(readDaemonMetadata(dir), null);
    assert.equal(fs.existsSync(daemonLockPath(dir)), true);
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(999_999), false);
  } finally {
    cleanup(dir);
  }
});

test("standalone mode reuses a live Daemon instead of starting a duplicate", async () => {
  const dir = tmp();
  try {
    const meta = metadata();
    writeDaemonMetadata(dir, meta);
    const result = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "standalone",
      fetchImpl: async () => healthResponse(true),
    });
    assert.equal(result.acquired, false);
    assert.equal(result.alreadyRunning, true);
    assert.deepEqual(result.meta, meta);
  } finally {
    cleanup(dir);
  }
});

test("sidecar mode performs a graceful handoff when the standalone Daemon is idle", async () => {
  const dir = tmp();
  try {
    const meta = metadata({ port: 47822, mode: "standalone" });
    writeDaemonMetadata(dir, meta);
    let healthy = true;
    let ownerAlive = true;
    let shutdowns = 0;
    const fetchImpl: LifecycleFetch = async (input) => {
      if (input.endsWith("/api/daemon/shutdown")) {
        shutdowns += 1;
        healthy = false;
        ownerAlive = false;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return healthResponse(healthy);
    };
    const result = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "sidecar",
      fetchImpl,
      isPidAlive: () => ownerAlive,
      pollIntervalMs: 1,
    });
    assert.equal(result.acquired, true);
    assert.equal(shutdowns, 1);
    assert.equal(readDaemonMetadata(dir), null);
  } finally {
    cleanup(dir);
  }
});

test("sidecar mode defers handoff when active jobs reject the shutdown", async () => {
  const dir = tmp();
  try {
    const meta = metadata({ port: 47823, mode: "standalone" });
    writeDaemonMetadata(dir, meta);
    const result = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "sidecar",
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          return { ok: false, status: 409, json: async () => ({ ok: false }) };
        }
        return healthResponse(true);
      },
    });
    assert.equal(result.acquired, false);
    assert.equal(result.handoffDeferred, true);
    assert.deepEqual(result.existingMeta, meta);
    assert.deepEqual(readDaemonMetadata(dir), meta);
  } finally {
    cleanup(dir);
  }
});

test("sidecar mode reuses an existing sidecar Daemon", async () => {
  const dir = tmp();
  try {
    writeDaemonMetadata(dir, metadata({ mode: "sidecar" }));
    const result = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "sidecar",
      fetchImpl: async () => healthResponse(true),
    });
    assert.equal(result.alreadyRunning, true);
    assert.equal(result.acquired, false);
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning reuses a healthy Daemon without spawning", async () => {
  const dir = tmp();
  try {
    const meta = metadata();
    writeDaemonMetadata(dir, meta);
    let spawned = 0;
    const result = await ensureDaemonRunning({
      dataDir: dir,
      fetchImpl: async () => healthResponse(true),
      spawnImpl: (() => {
        spawned += 1;
        throw new Error("must not spawn");
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(result, meta);
    assert.equal(spawned, 0);
  } finally {
    cleanup(dir);
  }
});

test("daemon tokens are unique and metadata paths stay under the data root", () => {
  const first = createDaemonToken();
  const second = createDaemonToken();
  assert.equal(first.length, 64);
  assert.notEqual(first, second);
  assert.equal(daemonMetaPath("/tmp/x"), path.join("/tmp/x", "daemon.json"));
  assert.equal(daemonLockPath("/tmp/x"), path.join("/tmp/x", "daemon.lock"));
});

test("live PID metadata is never deleted even when a health probe fails", async () => {
  const dir = tmp();
  try {
    const meta = metadata({ pid: process.pid });
    writeDaemonMetadata(dir, meta);
    fs.writeFileSync(
      daemonLockPath(dir),
      `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`,
    );
    const cleaned = cleanStaleDaemonState(dir, () => true);
    assert.deepEqual(cleaned, { removedMeta: false, removedLock: false });
    assert.deepEqual(readDaemonMetadata(dir), meta);
    assert.equal(fs.existsSync(daemonLockPath(dir)), true);

    const cleanedDead = cleanStaleDaemonState(dir, () => false);
    assert.deepEqual(cleanedDead, { removedMeta: true, removedLock: true });
    assert.equal(readDaemonMetadata(dir), null);
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning refuses to replace a live slow-booting daemon", async () => {
  const dir = tmp();
  try {
    const meta = metadata({ pid: process.pid });
    writeDaemonMetadata(dir, meta);
    let spawned = 0;
    await assert.rejects(
      ensureDaemonRunning({
        dataDir: dir,
        startupTimeoutMs: 40,
        pollIntervalMs: 5,
        isPidAlive: () => true,
        fetchImpl: async () => healthResponse(false),
        spawnImpl: (() => {
          spawned += 1;
          throw new Error("must not spawn");
        }) as unknown as typeof spawn,
      }),
      /live but did not become healthy/,
    );
    assert.equal(spawned, 0);
    assert.deepEqual(readDaemonMetadata(dir), meta);
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning surfaces a bounded stderr snippet on early exit", async () => {
  const dir = tmp();
  try {
    const child = new (await import("node:events")).EventEmitter() as unknown as {
      stderr: import("node:events").EventEmitter & {
        setEncoding?: () => void;
        destroy?: () => void;
      };
      stdout: { destroy: () => void };
      unref: () => void;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.stderr = new (await import("node:events")).EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stderr.destroy = () => {};
    child.stdout = { destroy: () => {} };
    child.unref = () => {};
    child.exitCode = null;
    child.signalCode = null;
    setTimeout(() => {
      child.stderr.emit("data", "fatal: sidecar port already in use");
      child.exitCode = 1;
    }, 2);
    await assert.rejects(
      ensureDaemonRunning({
        dataDir: dir,
        startupTimeoutMs: 200,
        pollIntervalMs: 5,
        fetchImpl: async () => healthResponse(false),
        spawnImpl: (() => child) as unknown as typeof spawn,
      }),
      /daemon exited with code 1: fatal: sidecar port already in use/,
    );
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning reports stderr diagnostics on startup timeout", async () => {
  const dir = tmp();
  try {
    const { EventEmitter } = await import("node:events");
    const child = new EventEmitter() as unknown as {
      stderr: InstanceType<typeof EventEmitter> & {
        setEncoding?: () => void;
        destroy?: () => void;
      };
      stdout: { destroy: () => void };
      unref: () => void;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stderr.destroy = () => {};
    child.stdout = { destroy: () => {} };
    child.unref = () => {};
    child.exitCode = null;
    child.signalCode = null;
    setTimeout(() => {
      child.stderr.emit("data", "still warming the language server");
    }, 2);
    await assert.rejects(
      ensureDaemonRunning({
        dataDir: dir,
        startupTimeoutMs: 40,
        pollIntervalMs: 5,
        fetchImpl: async () => healthResponse(false),
        spawnImpl: (() => child) as unknown as typeof spawn,
      }),
      /did not become healthy.*still warming the language server/s,
    );
  } finally {
    cleanup(dir);
  }
});

test("acquireDaemonLock recovers stale locks exclusively without racing live contenders", async () => {
  const dir = tmp("brawn-lock-race-");
  try {
    const lockPath = daemonLockPath(dir);
    const guardPath = `${lockPath}.reclaim`;

    // 1. Stale lock held by dead PID 999999: concurrent contenders compete, exactly one wins.
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 })}\n`);
    const contenders = [10_001, 10_002, 10_003, 10_004, 10_005, 10_006];
    const livePids = new Set<number>(contenders);
    const alive = (pid: number) => livePids.has(pid);

    const outcomes = await Promise.all(
      contenders.map((pid) =>
        Promise.resolve().then(() => ({ pid, ok: acquireDaemonLock(dir, pid, alive) })),
      ),
    );
    const winners = outcomes.filter((item) => item.ok);
    assert.equal(winners.length, 1, `expected exactly one winner, got ${JSON.stringify(outcomes)}`);
    const winnerPid = winners[0]!.pid;
    const onDisk = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number };
    assert.equal(onDisk.pid, winnerPid);
    assert.equal(fs.existsSync(guardPath), false);

    // Losing PIDs cannot release or overwrite the winner's live lock.
    const loserPid = contenders.find((pid) => pid !== winnerPid)!;
    releaseDaemonLock(dir, loserPid);
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(acquireDaemonLock(dir, loserPid, alive), false);
    assert.equal((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number }).pid, winnerPid);

    // Winner can release its own lock cleanly.
    releaseDaemonLock(dir, winnerPid);
    assert.equal(fs.existsSync(lockPath), false);

    // 2. An active reclaim guard owned by a live contender blocks another contender from clobbering.
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 })}\n`);
    fs.writeFileSync(guardPath, `${contenders[0]}\n`);
    assert.equal(acquireDaemonLock(dir, contenders[1]!, alive), false);
    assert.equal(fs.existsSync(guardPath), true);

    // 3. Once the reclaim guard owner is dead, a live contender cleans both stale guard and stale lock.
    livePids.delete(contenders[0]!);
    assert.equal(acquireDaemonLock(dir, contenders[1]!, alive), true);
    assert.equal(
      (JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number }).pid,
      contenders[1],
    );
    assert.equal(fs.existsSync(guardPath), false);
  } finally {
    cleanup(dir);
  }
});
