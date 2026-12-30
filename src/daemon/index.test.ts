import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import type { HostAdapter } from "../adapters/types";
import {
  clearWarmWorktreePool,
  createWorktree,
  isActiveWarmWorktreeDir,
  removeWorktree,
  waitForWarmPoolIdle,
  WARM_POOL_DIR_PREFIX,
} from "../jobs/git_ops";
import { recordBrainIdle, recordBrainRunning } from "../cockpit/brain_state";
import { deleteBrainStateRow, deleteJobMetas, stateDbPath, upsertJobMeta } from "../shared/state_db";
import { startDaemon } from "./index";
import { JobManager } from "../jobs/manager";
import { daemonLockPath, readDaemonMetadata } from "./lifecycle";
import {
  addPendingCompletion,
  confirmPendingCompletions,
} from "../wake/pending_completions";
import type { HubTargetResolution } from "../adapters/agy/ls_hub";

function tmp(prefix = "brawn-daemon-index-"): string {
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
  upsertJobMeta(dataDir, "job-active", {
    job_id: "job-active",
    status: "running",
    origin_conversation_id: "c-1",
    project_root: "/tmp/project",
    created_at: Math.floor(Date.now() / 1000),
  });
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

test("terminal jobs trigger HostAdapter wake delivery from the Daemon notifier", async () => {
  const dir = tmp();
  const delivered: Array<{ conversationId: string; message: string }> = [];
  const hub = {
    httpPort: 43123,
    csrfToken: "test-csrf",
    pid: 4242,
    httpsPort: null,
    lsVersion: "test",
    hubFile: null,
    projectId: null,
    workspace: null,
  };
  const resolution: HubTargetResolution = {
    hub,
    hubs: [hub],
    target: hub,
    reason: "single_live",
    ownerPid: null,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "wake-test-token",
    env: {},
    adapter: new GenericHostAdapter(),
    notifier: {
      intervalMs: 20,
      idleGraceSec: 0,
      verifyDelivery: false,
      resolveTarget: () => resolution,
      deliver: async (conversationId, message) => {
        delivered.push({ conversationId, message });
        return { ok: true, detail: "test" };
      },
    },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const now = Math.floor(Date.now() / 1000);
    daemon.manager.saveMeta({
      job_id: "wake-job-1",
      executor: "codex",
      role: "implementer",
      status: "completed",
      exit_code: 0,
      task_title: "Wake me",
      effective_cwd: dir,
      project_root: dir,
      origin_conversation_id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
      created_at: now - 10,
      finished_at: now - 5,
    });
    const deadline = Date.now() + 5_000;
    while (delivered.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(delivered.length > 0, "terminal job must trigger a wake delivery");
    assert.equal(delivered[0]?.conversationId, "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa");
    assert.match(delivered[0]?.message ?? "", /Wake me/);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disabling sidebar titles clears applied prefixes and flushes on shutdown", async () => {
  const dir = tmp();
  let updates = 0;
  let clears = 0;
  const adapter: HostAdapter = new GenericHostAdapter();
  adapter.updateSidebarTitle = async () => {
    updates += 1;
  };
  adapter.clearSidebarTitles = async () => {
    clears += 1;
  };
  adapter.flushSidebarTitles = async () => undefined;
  adapter.dispose = () => undefined;
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "sidebar-test-token",
    env: {},
    adapter,
    eventBridge: { intervalMs: 25 },
    notifier: { intervalMs: 60_000 },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const now = Math.floor(Date.now() / 1000);
    daemon.manager.saveMeta({
      job_id: "sidebar-job",
      executor: "codex",
      role: "implementer",
      status: "running",
      effective_cwd: dir,
      origin_conversation_id: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
      created_at: now,
    });
    // Wait for the bridge scan to observe the job before toggling the setting.
    const seedDeadline = Date.now() + 2_000;
    while (updates === 0 && Date.now() < seedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(updates > 0, "bridge must seed sidebar titles before toggle");
    daemon.manager.updateSettings({ sidebar_title_status: false });
    const deadline = Date.now() + 2_000;
    while (clears === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(clears > 0, "disabling titles must clear tracked prefixes");
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BRAWN_NOTIFIER_DISABLE suppresses the terminal-job notifier", async () => {
  const dir = tmp();
  const delivered: string[] = [];
  const hub = {
    httpPort: 43124,
    csrfToken: "test-csrf",
    pid: 4243,
    httpsPort: null,
    lsVersion: "test",
    hubFile: null,
    projectId: null,
    workspace: null,
  };
  const resolution: HubTargetResolution = {
    hub,
    hubs: [hub],
    target: hub,
    reason: "single_live",
    ownerPid: null,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "notifier-disabled-token",
    env: { BRAWN_NOTIFIER_DISABLE: "1" },
    adapter: new GenericHostAdapter(),
    notifier: {
      intervalMs: 10,
      idleGraceSec: 0,
      verifyDelivery: false,
      resolveTarget: () => resolution,
      deliver: async (conversationId) => {
        delivered.push(conversationId);
        return { ok: true, detail: "test" };
      },
    },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const now = Math.floor(Date.now() / 1000);
    daemon.manager.saveMeta({
      job_id: "notifier-disabled-job",
      executor: "codex",
      role: "implementer",
      status: "completed",
      exit_code: 0,
      task_title: "Do not wake",
      effective_cwd: dir,
      project_root: dir,
      origin_conversation_id: "cccccccc-3333-4333-8333-cccccccccccc",
      created_at: now - 10,
      finished_at: now - 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(delivered, [], "disabled notifier must not deliver wakes");
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startup reconciliation clears stale red lights and updates resolved conversations once", async () => {
  const dir = tmp();
  const adapter: HostAdapter = new GenericHostAdapter();
  const calls: Array<{ conversationId: string; state: any }> = [];
  adapter.updateSidebarTitle = async (conversationId, state) => {
    calls.push({ conversationId, state });
  };
  adapter.flushSidebarTitles = async () => undefined;
  adapter.listDecoratedConversations = () => ["decorated-old"];
  assert.deepEqual(adapter.listDecoratedConversations?.(), ["decorated-old"]);
  const manager = new JobManager(dir, { env: {} });
  const now = Math.floor(Date.now() / 1000);
  manager.saveMeta({
    job_id: "old-resolved-failure",
    status: "failed",
    executor: "codex",
    role: "implementer",
    origin_conversation_id: "conv-resolved",
    project_root: dir,
    created_at: now - 100,
    finished_at: now - 50,
    resolution: { kind: "resumed", at: new Date(now * 1000).toISOString(), by_task_id: "child" },
  });
  manager.saveMeta({
    job_id: "live-failure",
    status: "failed",
    executor: "codex",
    role: "implementer",
    origin_conversation_id: "conv-live",
    project_root: dir,
    created_at: now - 20,
    finished_at: now - 5,
  });

  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "startup-title-token",
    env: { BRAWN_NOTIFIER_DISABLE: "true" },
    adapter,
    manager,
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const deadline = Date.now() + 5_000;
    const hasResolvedZero = () =>
      calls.some(
        (call) =>
          call.conversationId === "conv-resolved" &&
          call.state.failedCount === 0 &&
          call.state.runningCount === 0,
      );
    const hasLiveRed = () =>
      calls.some(
        (call) => call.conversationId === "conv-live" && call.state.failedCount === 1,
      );
    const hasDecoratedClean = () =>
      calls.some(
        (call) =>
          call.conversationId === "decorated-old" &&
          call.state.runningCount === 0 &&
          call.state.failedCount === 0 &&
          call.state.pendingCount === 0,
      );
    while (
      (!hasResolvedZero() || !hasLiveRed() || !hasDecoratedClean()) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(hasResolvedZero(), true, "resolved history must not stay red");
    assert.equal(hasLiveRed(), true, "an unresolved failure still lights red");
    assert.equal(
      hasDecoratedClean(),
      true,
      `a discovered decorated conversation is reconciled to a clean title: ${JSON.stringify(calls)}`,
    );
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startup clears stale prefixes when sidebar titles are already disabled", async () => {
  const dir = tmp();
  const adapter: HostAdapter = new GenericHostAdapter();
  const clears: string[][] = [];
  adapter.clearSidebarTitles = async (ids: readonly string[] = []) => {
    clears.push([...ids]);
  };
  adapter.listDecoratedConversations = () => ["decorated-stale"];
  const manager = new JobManager(dir, { env: {} });
  manager.updateSettings({ sidebar_title_status: false });
  manager.saveMeta({
    job_id: "stale-prefix-job",
    status: "failed",
    executor: "codex",
    role: "implementer",
    origin_conversation_id: "conv-stale",
    project_root: dir,
    created_at: Math.floor(Date.now() / 1000) - 10,
  });
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "startup-disabled-title-token",
    env: { BRAWN_NOTIFIER_DISABLE: "true" },
    adapter,
    manager,
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const deadline = Date.now() + 5_000;
    while (clears.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(clears.length > 0, "disabled titles must clear at startup");
    const cleared = new Set(clears.flat());
    assert.equal(cleared.has("conv-stale"), true);
    assert.equal(cleared.has("decorated-stale"), true);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("event bridge watches brain_states in brawn.db and publishes brain events on status or timestamp change", async () => {
  const dir = tmp();
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "brain-watch-token",
    env: { BRAWN_NOTIFIER_DISABLE: "true" },
    adapter: new GenericHostAdapter(),
    eventBridge: { intervalMs: 25 },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const convId = "dddddddd-4444-4444-8444-dddddddddddd";
    const ts1 = Math.floor(Date.now() / 1000);
    recordBrainRunning(dir, convId, ts1);

    const deadline = Date.now() + 3_500;
    const findRunning = () =>
      daemon.server.eventBus.events.find(
        (ev) =>
          ev.type === "brain" &&
          ev.conversation_id === convId &&
          (ev.data as Record<string, unknown>)?.brain_active === true,
      );
    while (!findRunning() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(findRunning(), "brain_states transition to running must publish a brain event");

    const ts2 = ts1 + 2;
    recordBrainIdle(dir, convId, ts2);
    const idleDeadline = Date.now() + 3_500;
    const findIdle = () =>
      daemon.server.eventBus.events.find(
        (ev) =>
          ev.type === "brain" &&
          ev.conversation_id === convId &&
          (ev.data as Record<string, unknown>)?.brain_active === false,
      );
    while (!findIdle() && Date.now() < idleDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(findIdle(), "brain_states transition to idle must publish a brain event");
    assert.equal(fs.existsSync(stateDbPath(dir)), true);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("event bridge evicts vanished jobs and brain conversations so re-appearing IDs emit fresh events", async () => {
  const dir = tmp();
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "eviction-token",
    env: { BRAWN_NOTIFIER_DISABLE: "true" },
    adapter: new GenericHostAdapter(),
    eventBridge: { intervalMs: 20 },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const jobId = "evict-job-1";
    const convId = "eeeeeeee-5555-4555-8555-eeeeeeeeeeee";
    const ts1 = Math.floor(Date.now() / 1000);

    const countTaskEvents = () =>
      daemon.server.eventBus.events.filter(
        (ev) =>
          ev.type === "task" &&
          (ev.data as Record<string, unknown>)?.job_id === jobId,
      ).length;
    const countBrainEvents = () =>
      daemon.server.eventBus.events.filter(
        (ev) => ev.type === "brain" && ev.conversation_id === convId,
      ).length;

    // 1. Create job and brain conversation, wait for initial events.
    daemon.manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      status: "completed",
      effective_cwd: dir,
      origin_conversation_id: convId,
      created_at: ts1,
      finished_at: ts1,
    });
    recordBrainRunning(dir, convId, ts1);

    const seedDeadline = Date.now() + 3_000;
    while ((countTaskEvents() < 1 || countBrainEvents() < 1) && Date.now() < seedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(countTaskEvents(), 1);
    assert.equal(countBrainEvents(), 1);

    // 2. Delete job row (simulating retention) and remove conversation from brain_states.
    deleteJobMetas(dir, [jobId]);
    deleteBrainStateRow(dir, convId);
    // Allow at least one full scan cycle to observe the removals and evict stale keys.
    await new Promise((resolve) => setTimeout(resolve, 350));

    // 3. Re-appear with the exact same job status and brain (status, updated_at).
    daemon.manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      status: "completed",
      effective_cwd: dir,
      origin_conversation_id: convId,
      created_at: ts1,
      finished_at: ts1,
    });
    recordBrainRunning(dir, convId, ts1);

    const reappearDeadline = Date.now() + 3_000;
    while ((countTaskEvents() < 2 || countBrainEvents() < 2) && Date.now() < reappearDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(countTaskEvents(), 2, "re-appearing job ID must emit a fresh task event after eviction");
    assert.equal(countBrainEvents(), 2, "re-appearing brain conversation must emit a fresh brain event after eviction");
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon shutdown clears pooled warm worktrees", async () => {
  const dir = tmp();
  const repo = path.join(dir, "repo");
  const worktreesDir = path.join(dir, "worktrees");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Tester");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "init");

  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    created = await createWorktree(repo, path.join(worktreesDir, "job-1"), "brawn/job-1", {
      BRAWN_WORKTREE_WARM_POOL: "1",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    await waitForWarmPoolIdle(created.repo_root);
    const warmName = fs
      .readdirSync(worktreesDir)
      .find((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
    assert.ok(warmName, "expected a pooled warm worktree directory");
    const warmDir = path.join(worktreesDir, warmName);
    assert.equal(fs.existsSync(warmDir), true);
    assert.equal(isActiveWarmWorktreeDir(warmDir), true);

    const started = await startDaemon({
      dataDir: path.join(dir, "state"),
      mode: "standalone",
      port: 0,
      token: "warm-shutdown-token",
      env: { BRAWN_NOTIFIER_DISABLE: "true" },
      adapter: new GenericHostAdapter(),
    });
    assert.equal(started.status, "started");
    if (started.status !== "started") return;
    await started.daemon.close();

    assert.equal(fs.existsSync(warmDir), false, "daemon shutdown must remove pooled warm worktrees");
    assert.equal(isActiveWarmWorktreeDir(warmDir), false, "daemon shutdown must clear warm pool state");
  } finally {
    if (created) {
      await removeWorktree(created.repo_root, created.worktree_root, created.branch).catch(() => {});
    }
    await clearWarmWorktreePool();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cold-start wake gate unlocks via authenticated POST /api/v1/host/mcp-ready after settle delay", async () => {
  const dir = tmp();
  const delivered: Array<{ conversationId: string; message: string }> = [];
  const hub = {
    httpPort: 43125,
    csrfToken: "test-csrf",
    pid: 4244,
    httpsPort: null,
    lsVersion: "test",
    hubFile: null,
    projectId: null,
    workspace: null,
  };
  const resolution: HubTargetResolution = {
    hub,
    hubs: [hub],
    target: hub,
    reason: "single_live",
    ownerPid: null,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "mcp-ready-token",
    env: {
      BRAWN_WAKE_STARTUP_GRACE_SEC: "15",
      BRAWN_WAKE_MCP_SETTLE_SEC: "0.05",
    },
    adapter: new GenericHostAdapter(),
    notifier: {
      intervalMs: 60_000,
      idleGraceSec: 0,
      verifyDelivery: false,
      resolveTarget: () => resolution,
      deliver: async (conversationId, message) => {
        delivered.push({ conversationId, message });
        return { ok: true, detail: "test" };
      },
    },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const port = daemon.meta?.port ?? 0;
    assert.ok(port > 0);
    const now = Math.floor(Date.now() / 1000);
    daemon.manager.saveMeta({
      job_id: "cold-start-daemon-job",
      executor: "codex",
      role: "implementer",
      status: "completed",
      exit_code: 0,
      task_title: "Wait for MCP ready",
      effective_cwd: dir,
      project_root: dir,
      origin_conversation_id: "ffffffff-1111-4111-8111-ffffffffffff",
      created_at: now - 10,
      finished_at: now - 5,
    });

    // Wait briefly to verify wake stays gated before MCP ready.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(delivered.length, 0);
    assert.equal(daemon.manager.loadMeta("cold-start-daemon-job").wake_delivery, undefined);

    // Endpoint requires authentication.
    const unauth = await fetch(`http://127.0.0.1:${port}/api/v1/host/mcp-ready`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pid: process.pid, source: "mcp_initialized" }),
    });
    assert.equal(unauth.status, 401);

    // Authenticated signal schedules settle timer and triggers notifier well before 15s grace.
    const resp = await fetch(`http://127.0.0.1:${port}/api/v1/host/mcp-ready`, {
      method: "POST",
      headers: {
        Authorization: "Bearer mcp-ready-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pid: process.pid, source: "mcp_initialized" }),
    });
    assert.equal(resp.status, 200);
    const payload = (await resp.json()) as Record<string, unknown>;
    assert.equal(payload.ok, true);
    assert.equal(typeof payload.ready_at, "number");
    assert.equal(payload.settle_sec, 0.05);
    assert.equal(payload.startup_grace_sec, 15);

    const deadline = Date.now() + 2_000;
    while (delivered.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.conversationId, "ffffffff-1111-4111-8111-ffffffffffff");
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startDaemon self-drains and cleans up daemon.json and daemon.lock once active jobs and immediate wakes finish", async () => {
  const dir = tmp("brawn-daemon-drain-");
  const started = await startDaemon({
    dataDir: dir,
    mode: "standalone",
    port: 0,
    token: "self-drain-index-token",
    env: { BRAWN_NOTIFIER_DISABLE: "1" },
    adapter: new GenericHostAdapter(),
    drainPollMs: 15,
    drainIdleSettleMs: 60,
    drainMaxWakeWaitMs: 500,
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  const daemon = started.daemon;
  try {
    const meta = readDaemonMetadata(dir);
    assert.ok(meta);
    assert.equal(fs.existsSync(daemonLockPath(dir)), true);

    const now = Math.floor(Date.now() / 1000);
    daemon.manager.saveMeta({
      job_id: "index-drain-job-1",
      executor: "codex",
      role: "implementer",
      status: "running",
      effective_cwd: dir,
      project_root: dir,
      origin_conversation_id: "conv-index-drain",
      created_at: now,
    });

    const shutdownRes = await fetch(`http://127.0.0.1:${meta.port}/api/daemon/shutdown`, {
      method: "POST",
      headers: {
        Authorization: "Bearer self-drain-index-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ force: false, drain_when_idle: true }),
    });
    assert.equal(shutdownRes.status, 409);
    const shutdownBody = (await shutdownRes.json()) as Record<string, unknown>;
    assert.equal(shutdownBody.ok, false);
    assert.equal(shutdownBody.active_jobs, 1);
    assert.equal(shutdownBody.draining, true);

    const health = (await (
      await fetch(`http://127.0.0.1:${meta.port}/api/health`)
    ).json()) as Record<string, unknown>;
    assert.equal(health.draining, true);

    // Seed an un-held pending completion, then complete the active job.
    addPendingCompletion(dir, {
      id: "index-drain-job-1",
      job_id: "index-drain-job-1",
      conversation_id: "conv-index-drain",
      batch_id: null,
      task_title: "Drain test",
      status: "completed",
      summary: "done",
      message: "wake",
      created_at: now,
      wake_deferred_at: now,
      wake_deferred_reason: "grace",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: false,
    });
    daemon.manager.saveMeta({
      job_id: "index-drain-job-1",
      executor: "codex",
      role: "implementer",
      status: "completed",
      exit_code: 0,
      effective_cwd: dir,
      project_root: dir,
      origin_conversation_id: "conv-index-drain",
      created_at: now,
      finished_at: now + 1,
    });

    // Daemon must remain up while un-held pending wake is present.
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.notEqual(readDaemonMetadata(dir), null);
    assert.notEqual(daemon.server.address(), null);

    // Once the wake is delivered/confirmed, self-drain closes the daemon and removes discovery files.
    confirmPendingCompletions(dir, {
      conversationId: "conv-index-drain",
      id: "index-drain-job-1",
      confirmedBy: "reported",
    });

    const deadline = Date.now() + 2_000;
    while (
      (readDaemonMetadata(dir) !== null ||
        fs.existsSync(daemonLockPath(dir)) ||
        daemon.server.address() !== null) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(daemon.server.address(), null);
    assert.equal(readDaemonMetadata(dir), null);
    assert.equal(fs.existsSync(daemonLockPath(dir)), false);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
