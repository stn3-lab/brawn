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
  shouldUpgradeRunningDaemon,
  writeDaemonMetadata,
  type LifecycleFetch,
} from "./lifecycle";
import type { DaemonMetadata } from "./types";
import { rmWithRetry } from "../shared/utils";

function tmp(prefix = "brawn-daemon-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  rmWithRetry(dir);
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

test("daemon metadata round-trips non-empty build_id and omits blank build_id", () => {
  const dir = tmp();
  try {
    const withBuild = metadata({ build_id: "0.5.3+abc1234.1700000100" });
    writeDaemonMetadata(dir, withBuild);
    assert.deepEqual(readDaemonMetadata(dir), withBuild);
    assert.equal(readDaemonMetadata(dir)?.build_id, "0.5.3+abc1234.1700000100");

    const blankBuild = metadata({ build_id: "   " });
    writeDaemonMetadata(dir, blankBuild);
    const readBack = readDaemonMetadata(dir);
    assert.ok(readBack !== null);
    assert.equal("build_id" in readBack, false);
  } finally {
    cleanup(dir);
  }
});

test("shouldUpgradeRunningDaemon is strictly monotonic and never downgrades or loops", () => {
  const dir = tmp();
  try {
    const entry = path.join(dir, "daemon.mjs");
    fs.writeFileSync(entry, "// stub\n", "utf8");
    const entryTimeMs = Date.now() - 10_000;
    fs.utimesSync(entry, entryTimeMs / 1000, entryTimeMs / 1000);

    const noBuild = metadata({ started_at: new Date(entryTimeMs + 2_000).toISOString() });
    const blankBuild = metadata({
      build_id: "   ",
      started_at: new Date(entryTimeMs + 2_000).toISOString(),
    });
    const oldBuild = metadata({
      build_id: "0.5.3+aaa1111.1700000100",
      started_at: new Date(entryTimeMs + 2_000).toISOString(),
    });
    const newBuild = metadata({
      build_id: "0.5.3+bbb2222.1700000200",
      started_at: new Date(entryTimeMs + 2_000).toISOString(),
    });

    // Missing/empty build_id (unbundled dev/in-process Daemon) -> preserved unless entry on disk is newer
    assert.equal(shouldUpgradeRunningDaemon(noBuild, "0.5.3+aaa1111.1700000100"), false);
    assert.equal(shouldUpgradeRunningDaemon(noBuild, "0.5.3+aaa1111.1700000100", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(noBuild, "", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(blankBuild, "0.5.3+aaa1111.1700000100", entry), false);

    // Higher epoch or higher semver -> upgrades
    assert.equal(shouldUpgradeRunningDaemon(oldBuild, "0.5.3+bbb2222.1700000200", entry), true);
    assert.equal(shouldUpgradeRunningDaemon(oldBuild, "0.5.4+ccc3333.1700000001", entry), true);

    // Custom non-epoch without lower semver -> upgrades; lower semver -> never downgrades
    assert.equal(shouldUpgradeRunningDaemon(oldBuild, "custom-build-2", entry), true);
    assert.equal(shouldUpgradeRunningDaemon(oldBuild, "0.5.2-custom", entry), false);

    // Anti-loop / anti-downgrade: older or equal build_id never replaces newer Daemon
    assert.equal(shouldUpgradeRunningDaemon(newBuild, "0.5.3+aaa1111.1700000100", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(newBuild, "0.5.2+zzz9999.1700000999", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(newBuild, "0.5.3+bbb2222.1700000200", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(newBuild, "0.5.3+ccc3333.1700000200", entry), false);

    // Deferred publish: entry mtimeMs > started_at + 1000 triggers upgrade (including unbundled), stops once restarted
    const newerEntryMs = Date.parse(oldBuild.started_at) + 5_000;
    fs.utimesSync(entry, newerEntryMs / 1000, newerEntryMs / 1000);
    assert.equal(shouldUpgradeRunningDaemon(oldBuild, "", entry), true);
    assert.equal(shouldUpgradeRunningDaemon(noBuild, "0.5.3+aaa1111.1700000100", entry), true);
    assert.equal(shouldUpgradeRunningDaemon(noBuild, "", entry), true);

    const restarted = metadata({
      build_id: "0.5.3+bbb2222.1700000200",
      started_at: new Date(newerEntryMs + 500).toISOString(),
    });
    assert.equal(shouldUpgradeRunningDaemon(restarted, "0.5.3+aaa1111.1700000100", entry), false);
    assert.equal(shouldUpgradeRunningDaemon(restarted, "", entry), false);
  } finally {
    cleanup(dir);
  }
});

test("acquireSingletonDaemon upgrades idle older Daemon, preserves unbundled no-build_id Daemon, defers on 409, and never downgrades", async () => {
  const dir = tmp();
  try {
    // 1. Idle Daemon with older build_id hands off cleanly in standalone mode
    const oldMeta = metadata({
      port: 47831,
      mode: "standalone",
      build_id: "0.5.3+aaa1111.1700000100",
    });
    writeDaemonMetadata(dir, oldMeta);
    let healthy = true;
    let ownerAlive = true;
    let shutdownCalls = 0;
    const upgraded = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "standalone",
      buildId: "0.5.3+bbb2222.1700000200",
      pollIntervalMs: 1,
      isPidAlive: () => ownerAlive,
      fetchImpl: async (input, init) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          shutdownCalls += 1;
          assert.equal(init?.body, JSON.stringify({ force: false, drain_when_idle: true }));
          healthy = false;
          ownerAlive = false;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(healthy);
      },
    });
    assert.equal(upgraded.acquired, true);
    assert.equal(shutdownCalls, 1);
    assert.equal(readDaemonMetadata(dir), null);
    releaseDaemonLock(dir, process.pid);

    // 2. Unbundled/in-process Daemon missing build_id is preserved without forced handoff
    const noBuildMeta = metadata({ port: 47832, mode: "sidecar" });
    writeDaemonMetadata(dir, noBuildMeta);
    shutdownCalls = 0;
    const preservedUnbundled = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "sidecar",
      buildId: "0.5.3+bbb2222.1700000200",
      pollIntervalMs: 1,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          shutdownCalls += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(true);
      },
    });
    assert.equal(preservedUnbundled.acquired, false);
    assert.equal(preservedUnbundled.alreadyRunning, true);
    assert.deepEqual(preservedUnbundled.meta, noBuildMeta);
    assert.equal(shutdownCalls, 0);

    // 3. Busy Daemon returning 409 is preserved and handoff is deferred cleanly
    writeDaemonMetadata(dir, oldMeta);
    const deferred = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "standalone",
      buildId: "0.5.3+bbb2222.1700000200",
      pollIntervalMs: 1,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          return { ok: false, status: 409, json: async () => ({ ok: false }) };
        }
        return healthResponse(true);
      },
    });
    assert.equal(deferred.acquired, false);
    assert.equal(deferred.handoffDeferred, true);
    assert.deepEqual(deferred.existingMeta, oldMeta);
    assert.deepEqual(deferred.meta, oldMeta);
    assert.deepEqual(readDaemonMetadata(dir), oldMeta);

    // 4. Newer running Daemon is never downgraded by an older candidate
    const newerMeta = metadata({
      port: 47833,
      mode: "standalone",
      build_id: "0.5.3+bbb2222.1700000200",
    });
    writeDaemonMetadata(dir, newerMeta);
    let downgradeShutdowns = 0;
    const reused = await acquireSingletonDaemon({
      dataDir: dir,
      mode: "standalone",
      buildId: "0.5.3+aaa1111.1700000100",
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          downgradeShutdowns += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(true);
      },
    });
    assert.equal(reused.acquired, false);
    assert.equal(reused.alreadyRunning, true);
    assert.deepEqual(reused.meta, newerMeta);
    assert.equal(downgradeShutdowns, 0);
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning upgrades idle stale Daemon, defers on 409, resists downgrade, and handles deferred publish mtime", async () => {
  const dir = tmp();
  try {
    const { EventEmitter } = await import("node:events");
    const makeFakeChild = () => {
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
      return child;
    };

    const entry = path.join(dir, "daemon.mjs");
    fs.writeFileSync(entry, "// fake daemon\n", "utf8");
    const oldStartMs = Date.now() - 10_000;
    fs.utimesSync(entry, (oldStartMs - 2_000) / 1000, (oldStartMs - 2_000) / 1000);

    // 1. Upgrades idle older Daemon via graceful shutdown and spawns fresh Daemon
    const oldMeta = metadata({
      pid: 41_001,
      port: 47841,
      build_id: "0.5.3+aaa1111.1700000100",
      started_at: new Date(oldStartMs).toISOString(),
    });
    const freshMeta = metadata({
      pid: 41_002,
      port: 47842,
      build_id: "0.5.3+bbb2222.1700000200",
      started_at: new Date().toISOString(),
    });
    writeDaemonMetadata(dir, oldMeta);
    let oldAlive = true;
    let oldHealthy = true;
    let freshHealthy = false;
    let shutdowns = 0;
    let spawns = 0;

    const upgraded = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      expectedBuildId: freshMeta.build_id,
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      handoffTimeoutMs: 500,
      isPidAlive: (pid) => (pid === oldMeta.pid ? oldAlive : true),
      fetchImpl: async (input, init) => {
        if (input.includes(`:${oldMeta.port}/api/daemon/shutdown`)) {
          shutdowns += 1;
          assert.equal(init?.body, JSON.stringify({ force: false, drain_when_idle: true }));
          oldHealthy = false;
          oldAlive = false;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (input.includes(`:${oldMeta.port}/api/health`)) {
          return healthResponse(oldHealthy);
        }
        if (input.includes(`:${freshMeta.port}/api/health`)) {
          return healthResponse(freshHealthy);
        }
        return healthResponse(false);
      },
      spawnImpl: (() => {
        spawns += 1;
        writeDaemonMetadata(dir, freshMeta);
        freshHealthy = true;
        return makeFakeChild();
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(upgraded, freshMeta);
    assert.equal(shutdowns, 1);
    assert.equal(spawns, 1);

    // 2. Preserves busy Daemon returning 409 without killing or spawning
    writeDaemonMetadata(dir, oldMeta);
    let busyShutdowns = 0;
    let busySpawns = 0;
    const preserved = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      expectedBuildId: freshMeta.build_id,
      pollIntervalMs: 1,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          busyShutdowns += 1;
          return { ok: false, status: 409, json: async () => ({ ok: false }) };
        }
        return healthResponse(true);
      },
      spawnImpl: (() => {
        busySpawns += 1;
        throw new Error("must not spawn when daemon is busy");
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(preserved, oldMeta);
    assert.equal(busyShutdowns, 1);
    assert.equal(busySpawns, 0);

    // 3. Never downgrades or loops when running Daemon has a newer build_id (T_new > T_old)
    writeDaemonMetadata(dir, freshMeta);
    let downgradeShutdowns = 0;
    let downgradeSpawns = 0;
    const noDowngrade = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      expectedBuildId: oldMeta.build_id,
      pollIntervalMs: 1,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          downgradeShutdowns += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(true);
      },
      spawnImpl: (() => {
        downgradeSpawns += 1;
        throw new Error("must not spawn on downgrade");
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(noDowngrade, freshMeta);
    assert.equal(downgradeShutdowns, 0);
    assert.equal(downgradeSpawns, 0);

    // 4. Deferred publish: entry mtimeMs > started_at + 1000 upgrades idle Daemon, then stops cycling once restarted
    writeDaemonMetadata(dir, oldMeta);
    const republishedAtMs = oldStartMs + 5_000;
    fs.utimesSync(entry, republishedAtMs / 1000, republishedAtMs / 1000);
    const restartedMeta = metadata({
      pid: 41_003,
      port: 47843,
      build_id: "0.5.3+ccc3333.1700000300",
      started_at: new Date(republishedAtMs + 1_000).toISOString(),
    });
    oldAlive = true;
    oldHealthy = true;
    let restartedHealthy = false;
    let mtimeShutdowns = 0;
    let mtimeSpawns = 0;

    const mtimeUpgraded = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      handoffTimeoutMs: 500,
      isPidAlive: (pid) => (pid === oldMeta.pid ? oldAlive : true),
      fetchImpl: async (input) => {
        if (input.includes(`:${oldMeta.port}/api/daemon/shutdown`)) {
          mtimeShutdowns += 1;
          oldHealthy = false;
          oldAlive = false;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (input.includes(`:${oldMeta.port}/api/health`)) {
          return healthResponse(oldHealthy);
        }
        if (input.includes(`:${restartedMeta.port}/api/health`)) {
          return healthResponse(restartedHealthy);
        }
        return healthResponse(false);
      },
      spawnImpl: (() => {
        mtimeSpawns += 1;
        writeDaemonMetadata(dir, restartedMeta);
        restartedHealthy = true;
        return makeFakeChild();
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(mtimeUpgraded, restartedMeta);
    assert.equal(mtimeShutdowns, 1);
    assert.equal(mtimeSpawns, 1);

    // Subsequent call after restart (even from an older in-memory server.mjs) must NOT cycle again
    const settled = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      expectedBuildId: oldMeta.build_id,
      pollIntervalMs: 1,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          mtimeShutdowns += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(true);
      },
      spawnImpl: (() => {
        mtimeSpawns += 1;
        throw new Error("must not cycle again after restart");
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(settled, restartedMeta);
    assert.equal(mtimeShutdowns, 1);
    assert.equal(mtimeSpawns, 1);

    // 5. After 200 OK shutdown and health drop (closed socket), never return the dead port even if host PID stays alive
    const embeddedMeta = metadata({
      pid: 41_004,
      port: 47844,
      build_id: "0.5.3+aaa1111.1700000100",
      started_at: new Date(oldStartMs).toISOString(),
    });
    const replacementMeta = metadata({
      pid: 41_005,
      port: 47845,
      build_id: "0.5.3+ddd4444.1700000400",
      started_at: new Date().toISOString(),
    });
    writeDaemonMetadata(dir, embeddedMeta);
    fs.writeFileSync(
      daemonLockPath(dir),
      `${JSON.stringify({ pid: embeddedMeta.pid, at: Date.now() })}\n`,
    );
    let embeddedHealthy = true;
    let replacementHealthy = false;
    let replacementSpawns = 0;
    const replaced = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: entry,
      expectedBuildId: replacementMeta.build_id,
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      handoffTimeoutMs: 15,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.includes(`:${embeddedMeta.port}/api/daemon/shutdown`)) {
          embeddedHealthy = false;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (input.includes(`:${embeddedMeta.port}/api/health`)) {
          return healthResponse(embeddedHealthy);
        }
        if (input.includes(`:${replacementMeta.port}/api/health`)) {
          return healthResponse(replacementHealthy);
        }
        return healthResponse(false);
      },
      spawnImpl: (() => {
        replacementSpawns += 1;
        assert.equal(readDaemonMetadata(dir), null, "closed server metadata must be cleaned before spawn");
        assert.equal(fs.existsSync(daemonLockPath(dir)), false, "closed server lock must be released before spawn");
        writeDaemonMetadata(dir, replacementMeta);
        replacementHealthy = true;
        return makeFakeChild();
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(replaced, replacementMeta);
    assert.equal(replacementSpawns, 1);
  } finally {
    cleanup(dir);
  }
});

test("older 0.2.6 bundle with newer mtime never downgrades a running 0.2.7 Daemon", async () => {
  const dir = tmp("brawn-downgrade-guard-");
  try {
    const oldEntry = path.join(dir, "daemon-0.2.6.mjs");
    fs.writeFileSync(oldEntry, "// extracted 0.2.6 bundle\n", "utf8");
    const startedMs = Date.now() - 20_000;
    // Simulate a freshly extracted 0.2.6 bundle whose mtime is newer than the running 0.2.7 Daemon.
    const newerMtimeMs = startedMs + 15_000;
    fs.utimesSync(oldEntry, newerMtimeMs / 1000, newerMtimeMs / 1000);

    const runningWithBuildId = metadata({
      pid: 42_007,
      port: 47891,
      version: "0.2.7-beta",
      build_id: "0.2.7-beta+abc1234.1700000100",
      started_at: new Date(startedMs).toISOString(),
    });
    const runningVersionOnly = metadata({
      pid: 42_008,
      port: 47892,
      version: "0.2.7-beta",
      started_at: new Date(startedMs).toISOString(),
    });

    assert.equal(
      shouldUpgradeRunningDaemon(runningWithBuildId, "0.2.6-beta+zzz9999.1700000999", oldEntry),
      false,
    );
    assert.equal(
      shouldUpgradeRunningDaemon(runningVersionOnly, "0.2.6-beta+zzz9999.1700000999", oldEntry),
      false,
    );

    writeDaemonMetadata(dir, runningWithBuildId);
    let shutdownCalls = 0;
    let spawnCalls = 0;
    const kept = await ensureDaemonRunning({
      dataDir: dir,
      daemonEntry: oldEntry,
      expectedBuildId: "0.2.6-beta+zzz9999.1700000999",
      pollIntervalMs: 1,
      isPidAlive: () => true,
      fetchImpl: async (input) => {
        if (input.endsWith("/api/daemon/shutdown")) {
          shutdownCalls += 1;
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return healthResponse(true);
      },
      spawnImpl: (() => {
        spawnCalls += 1;
        throw new Error("must not spawn an older 0.2.6 daemon");
      }) as unknown as typeof spawn,
    });
    assert.deepEqual(kept, runningWithBuildId);
    assert.equal(shutdownCalls, 0);
    assert.equal(spawnCalls, 0);
  } finally {
    cleanup(dir);
  }
});

test("ensureDaemonRunning strips ambient NODE_OPTIONS unless BRAWN_ALLOW_NODE_OPTIONS=1", async () => {
  const dir = tmp("brawn-node-options-");
  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevAllow = process.env.BRAWN_ALLOW_NODE_OPTIONS;
  try {
    const { EventEmitter } = await import("node:events");
    const makeFakeChild = () => {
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
      return child;
    };

    process.env.NODE_OPTIONS = "--inspect=9229 --require ./bogus.cjs";
    delete process.env.BRAWN_ALLOW_NODE_OPTIONS;

    const spawnedMeta = metadata({ pid: 43_001, port: 47901 });
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    await ensureDaemonRunning({
      dataDir: dir,
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      fetchImpl: async () => healthResponse(true),
      spawnImpl: ((_cmd: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        capturedEnv = opts?.env;
        writeDaemonMetadata(dir, spawnedMeta);
        return makeFakeChild();
      }) as unknown as typeof spawn,
    });
    assert.ok(capturedEnv !== undefined);
    assert.equal("NODE_OPTIONS" in capturedEnv, false);

    // Explicit opt-in via BRAWN_ALLOW_NODE_OPTIONS=1 preserves NODE_OPTIONS.
    removeDaemonMetadata(dir);
    let optInEnv: NodeJS.ProcessEnv | undefined;
    await ensureDaemonRunning({
      dataDir: dir,
      env: { ...process.env, BRAWN_ALLOW_NODE_OPTIONS: "1" },
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      fetchImpl: async () => healthResponse(true),
      spawnImpl: ((_cmd: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        optInEnv = opts?.env;
        writeDaemonMetadata(dir, spawnedMeta);
        return makeFakeChild();
      }) as unknown as typeof spawn,
    });
    assert.equal(optInEnv?.NODE_OPTIONS, "--inspect=9229 --require ./bogus.cjs");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevAllow === undefined) delete process.env.BRAWN_ALLOW_NODE_OPTIONS;
    else process.env.BRAWN_ALLOW_NODE_OPTIONS = prevAllow;
    cleanup(dir);
  }
});
