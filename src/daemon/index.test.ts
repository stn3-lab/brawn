import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import { startDaemon } from "./index";
import { readDaemonMetadata } from "./lifecycle";

function tmp(prefix = "geminiron-daemon-index-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("startDaemon publishes discovery metadata, serves health, and cleans up", async () => {
  const dir = tmp();
  try {
    const started = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "index-test-token",
      env: {},
      adapter: new GenericHostAdapter(),
    });
    assert.equal(started.status, "started");
    if (started.status !== "started") return;
    const daemon = started.daemon;
    try {
      const meta = readDaemonMetadata(dir);
      assert.ok(meta);
      assert.equal(meta.pid, process.pid);
      assert.equal(meta.token, "index-test-token");
      assert.equal(meta.mode, "standalone");
      assert.equal(meta.host_adapter, "generic");
      assert.ok(meta.port > 0);

      const health = (await (
        await fetch(`http://127.0.0.1:${meta.port}/api/health`)
      ).json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.host_adapter, "generic");
      assert.equal(daemon.server.eventBus.events.length > 0, true);
    } finally {
      await daemon.close();
    }
    assert.equal(readDaemonMetadata(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startDaemon reports an already-running live Daemon", async () => {
  const firstDir = tmp();
  let first: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    first = await startDaemon({
      dataDir: firstDir,
      mode: "standalone",
      port: 0,
      token: "one",
      env: {},
      adapter: new GenericHostAdapter(),
    });
    assert.equal(first.status, "started");
    const second = await startDaemon({
      dataDir: firstDir,
      mode: "standalone",
      port: 0,
      token: "two",
      env: {},
      adapter: new GenericHostAdapter(),
    });
    assert.equal(second.status, "already-running");
    if (second.status === "already-running") {
      assert.equal(second.meta.port, first.status === "started" ? first.daemon.meta?.port : 0);
    }
  } finally {
    if (first?.status === "started") await first.daemon.close();
    fs.rmSync(firstDir, { recursive: true, force: true });
  }
});

test("close only removes metadata owned by this process", async () => {
  const dir = tmp();
  try {
    const started = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "owned",
      env: {},
      adapter: new GenericHostAdapter(),
    });
    assert.equal(started.status, "started");
    if (started.status !== "started") return;
    const meta = readDaemonMetadata(dir);
    assert.ok(meta);
    const foreign = { ...meta, pid: process.pid + 1 };
    fs.writeFileSync(
      path.join(dir, "daemon.json"),
      `${JSON.stringify(foreign)}\n`,
      { mode: 0o600 },
    );
    await started.daemon.close();
    assert.deepEqual(readDaemonMetadata(dir), foreign);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedActiveJob(dataDir: string): void {
  const jobDir = path.join(dataDir, "jobs", "job-active");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    `${JSON.stringify({
      job_id: "job-active",
      status: "running",
      origin_conversation_id: "c-1",
      project_root: "/tmp/project",
      created_at: Math.floor(Date.now() / 1000),
    })}\n`,
  );
}

test("deferred handoff refuses to bind the existing daemon port", async () => {
  const dir = tmp();
  let first: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    seedActiveJob(dir);
    first = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "first",
      env: {},
      adapter: new GenericHostAdapter(),
    });
    assert.equal(first.status, "started");
    if (first.status !== "started") return;
    const port = first.daemon.meta?.port ?? 0;
    assert.ok(port > 0);
    await assert.rejects(
      startDaemon({
        dataDir: dir,
        mode: "sidecar",
        port,
        token: "second",
        env: {},
        adapter: new GenericHostAdapter(),
      }),
      /the existing daemon already owns it/,
    );
  } finally {
    if (first?.status === "started") await first.daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown flushes sidebar titles before disposing the adapter", async () => {
  const dir = tmp();
  const calls: string[] = [];
  const adapter = new GenericHostAdapter();
  adapter.flushSidebarTitles = async () => {
    calls.push("flush");
  };
  adapter.dispose = () => {
    calls.push("dispose");
  };
  try {
    const started = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "flush-order",
      env: {},
      adapter,
    });
    assert.equal(started.status, "started");
    if (started.status !== "started") return;
    await started.daemon.close();
    assert.deepEqual(calls, ["flush", "dispose"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
