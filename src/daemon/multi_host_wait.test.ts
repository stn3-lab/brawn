import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";

import { createDefaultHostRegistry } from "../adapters";
import { readConversationState } from "../shared/conversation_state";
import { closeStateDb } from "../shared/state_db";
import { startDaemon, type RunningDaemon } from "./index";
import { createDaemonServer, type DaemonServer } from "./server";
import { JobManager } from "../jobs/manager";
import type { ContextMonitor } from "../cockpit/context/monitor";
import { rmWithRetry } from "../shared/utils";

type Dict = Record<string, any>;

const cleanupDirs: string[] = [];
const activeDaemons: RunningDaemon[] = [];
const activeServers: DaemonServer[] = [];

afterEach(async () => {
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.close();
  }
  for (const server of activeServers.splice(0)) {
    await server.stop();
  }
  for (const dir of cleanupDirs.splice(0)) {
    closeStateDb(dir);
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
});

function tmp(prefix = "brawn-multi-host-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

test("POST /api/tasks/wait supports mode=all, mode=any, and timeout with structured receipts", async () => {
  const root = tmp();
  const stateDir = path.join(root, "state");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir, { recursive: true });

  const registry = createDefaultHostRegistry({ host: "codex", env: {}, stateDir });
  const adapter = registry.resolve("codex");
  const manager = new JobManager(stateDir, {
    env: { BRAWN_NO_WAKE: "1" },
    hostAdapter: adapter,
    hostRegistry: registry,
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: true, agentapi: false }),
    buildCliCommand: (_exec, prompt) => {
      const delayMs = prompt.includes("SLOW") ? 450 : prompt.includes("HANG") ? 5_000 : 40;
      const label = prompt.includes("SLOW") ? "SLOW task" : prompt.includes("HANG") ? "HANG task" : "FAST task";
      const script = [
        `setTimeout(() => {`,
        `  process.stdout.write(JSON.stringify({ type: "final", text: "finished " + ${JSON.stringify(label)} }) + "\\n");`,
        `  process.exit(0);`,
        `}, ${delayMs});`,
      ].join("");
      return [[process.execPath, "-e", script], null];
    },
  });

  const token = "wait-test-token";
  const server = createDaemonServer({
    manager,
    monitor: {} as unknown as ContextMonitor,
    adapter,
    registry,
    mode: "standalone",
    token,
    dataDir: stateDir,
    openBrowser: () => {},
  });
  activeServers.push(server);
  const bound = await server.start(0);

  const post = async (pathname: string, body: Dict, headers: Record<string, string> = {}) => {
    const res = await fetch(`${bound.url}${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Dict };
  };

  // 1. mode = "any" returns as soon as the fast task finishes while the slow task is still running.
  const fast = await post("/api/tasks", {
    prompt: "FAST task",
    cwd: projectDir,
    executor: "dsh",
    batch_id: "batch-any",
    origin_host: "codex",
  });
  const slow = await post("/api/tasks", {
    prompt: "SLOW task",
    cwd: projectDir,
    executor: "dsh",
    batch_id: "batch-any",
    origin_host: "codex",
  });
  assert.equal(fast.status, 201);
  assert.equal(slow.status, 201);

  const anyRes = await post("/api/tasks/wait", {
    batch_id: "batch-any",
    mode: "any",
    timeout_sec: 5,
  });
  assert.equal(anyRes.status, 200);
  assert.equal(anyRes.body.ok, true);
  assert.equal(anyRes.body.timed_out, false);
  assert.ok(anyRes.body.completed.some((item: Dict) => item.job_id === fast.body.job_id));
  assert.ok(anyRes.body.still_running.some((item: Dict) => item.job_id === slow.body.job_id));
  const fastReceipt = anyRes.body.completed.find((item: Dict) => item.job_id === fast.body.job_id);
  assert.equal(fastReceipt.status, "completed");
  assert.match(String(fastReceipt.last_message ?? ""), /finished FAST task/);
  assert.ok("verify_line" in fastReceipt);
  assert.ok("fast_path" in fastReceipt);
  assert.ok("risk_level" in fastReceipt);
  assert.ok("diff_stat" in fastReceipt);
  assert.ok("cost_usd" in fastReceipt);
  assert.ok("worktree_branch" in fastReceipt);

  // 2. mode = "all" waits until both tasks finish cleanly.
  const allRes = await post("/api/tasks/wait", {
    task_ids: [fast.body.job_id, slow.body.job_id],
    mode: "all",
    timeout_sec: 5,
  });
  assert.equal(allRes.status, 200);
  assert.equal(allRes.body.timed_out, false);
  assert.equal(allRes.body.still_running.length, 0);
  assert.equal(allRes.body.completed.length, 2);

  // 3. Timeout returns timed_out: true and still_running without hanging.
  const hanging = await post("/api/tasks", {
    prompt: "HANG task",
    cwd: projectDir,
    executor: "dsh",
    origin_host: "codex",
  });
  const timeoutRes = await post("/api/tasks/wait", {
    task_ids: [hanging.body.job_id],
    mode: "all",
    timeout_sec: 0.12,
  });
  assert.equal(timeoutRes.status, 200);
  assert.equal(timeoutRes.body.ok, true);
  assert.equal(timeoutRes.body.timed_out, true);
  assert.equal(timeoutRes.body.completed.length, 0);
  assert.equal(timeoutRes.body.still_running.length, 1);
  assert.equal(timeoutRes.body.still_running[0].job_id, hanging.body.job_id);

  // Clean up the long-running test child.
  await manager.manageJob("cancel", hanging.body.job_id);
});

test("dual-host singleton Daemon serves AGY and Codex tasks concurrently with Codex thread auto-binding and /api/cockpit/open", async () => {
  const root = tmp("brawn-dual-host-");
  const stateDir = path.join(root, "state");
  const projectDir = path.join(root, "project");
  const codexHome = path.join(root, "codex-home");
  const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "28");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const parentThreadId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const workerThreadId = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const nowIso = new Date().toISOString();

  // Seed a Codex Desktop parent thread and a Brawn worker thread in the same cwd.
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-2026-12-28T00-00-01-${parentThreadId}.jsonl`),
    `${JSON.stringify({
      timestamp: nowIso,
      type: "session_meta",
      payload: { id: parentThreadId, cwd: projectDir, originator: "codex_desktop", source: "desktop" },
    })}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-2026-12-28T00-00-02-${workerThreadId}.jsonl`),
    `${JSON.stringify({
      timestamp: nowIso,
      type: "session_meta",
      payload: { id: workerThreadId, cwd: projectDir, originator: "codex_exec", source: "exec" },
    })}\n`,
    "utf8",
  );

  const openedUrls: string[] = [];
  const env = {
    BRAWN_HOST: "agy",
    BRAWN_NOTIFIER_DISABLE: "1",
    CODEX_HOME: codexHome,
  };
  const registry = createDefaultHostRegistry({ env, stateDir });
  const manager = new JobManager(stateDir, {
    env,
    hostAdapter: registry.resolve("agy"),
    hostRegistry: registry,
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: true, agentapi: false }),
    buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
  });
  // Record an existing Brawn codex worker job using workerThreadId so it is excluded.
  manager.saveMeta({
    job_id: "codex-worker-existing",
    executor: "codex",
    status: "completed",
    session_id: workerThreadId,
    project_root: projectDir,
    effective_cwd: projectDir,
    created_at: Math.floor(Date.now() / 1000) - 5,
  });

  const started = await startDaemon({
    dataDir: stateDir,
    mode: "standalone",
    port: 0,
    token: "dual-host-token",
    env,
    registry,
    manager,
    openBrowser: (url) => {
      openedUrls.push(url);
    },
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  activeDaemons.push(started.daemon);

  const port = started.daemon.meta!.port;
  const base = `http://127.0.0.1:${port}`;
  const headers = (host: string) => ({
    Authorization: "Bearer dual-host-token",
    "Content-Type": "application/json",
    "X-Brawn-Host": host,
  });

  // 1. Dispatch an AGY task.
  const agyRes = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: headers("agy"),
    body: JSON.stringify({
      prompt: "agy task",
      cwd: projectDir,
      executor: "dsh",
      conversation_id: "cccccccc-3333-4333-8333-cccccccccccc",
    }),
  });
  assert.equal(agyRes.status, 201);
  const agyBody = (await agyRes.json()) as Dict;
  assert.equal(agyBody.end_your_turn, true);
  assert.equal("auto_wake_supported" in agyBody, false);
  assert.equal("cockpit_url" in agyBody, false);
  assert.equal(manager.loadMeta(agyBody.job_id).origin_host, "agy");
  assert.equal(
    readConversationState("cccccccc-3333-4333-8333-cccccccccccc", stateDir).host_id,
    "agy",
  );

  // 2. Dispatch a Codex task with an mcp-* fallback -> auto-binds to parentThreadId (NOT workerThreadId).
  const codexRes = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: headers("codex"),
    body: JSON.stringify({
      prompt: "codex task",
      cwd: projectDir,
      executor: "dsh",
      conversation_id: "mcp-fallback-0001",
    }),
  });
  assert.equal(codexRes.status, 201);
  const codexBody = (await codexRes.json()) as Dict;
  assert.equal(codexBody.end_your_turn, false);
  assert.equal(codexBody.auto_wake_supported, false);
  assert.equal(codexBody.origin_conversation_id, parentThreadId);
  assert.match(String(codexBody.cockpit_url ?? ""), /host=codex/);
  assert.match(String(codexBody.cockpit_url ?? ""), new RegExp(`conversation_id=${parentThreadId}`));
  assert.equal(manager.loadMeta(codexBody.job_id).origin_host, "codex");
  assert.equal(readConversationState(parentThreadId, stateDir).host_id, "codex");

  // 3. POST /api/cockpit/open builds URL and respects open_browser flag.
  const beforeOpens = openedUrls.length;
  const openNoLaunch = await fetch(`${base}/api/cockpit/open`, {
    method: "POST",
    headers: headers("codex"),
    body: JSON.stringify({ conversation_id: parentThreadId, open_browser: false }),
  });
  assert.equal(openNoLaunch.status, 200);
  const noLaunchBody = (await openNoLaunch.json()) as Dict;
  assert.equal(noLaunchBody.ok, true);
  assert.equal(noLaunchBody.opened, false);
  assert.equal(noLaunchBody.host_id, "codex");
  assert.equal(noLaunchBody.conversation_id, parentThreadId);
  assert.equal(openedUrls.length, beforeOpens);

  const openLaunch = await fetch(`${base}/api/cockpit/open`, {
    method: "POST",
    headers: headers("codex"),
    body: JSON.stringify({ conversation_id: parentThreadId, open_browser: true }),
  });
  assert.equal(openLaunch.status, 200);
  const launchBody = (await openLaunch.json()) as Dict;
  assert.equal(launchBody.ok, true);
  assert.equal(launchBody.opened, true);
  assert.equal(openedUrls.length, beforeOpens + 1);
  assert.equal(openedUrls.at(-1), launchBody.url);

  await Promise.all([
    manager.doneEvents.get(agyBody.job_id)?.promise,
    manager.doneEvents.get(codexBody.job_id)?.promise,
  ]);
});
