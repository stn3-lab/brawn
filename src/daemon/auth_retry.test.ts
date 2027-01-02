import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import type { HostAdapter } from "../adapters/types";
import type { ContextMonitor } from "../cockpit/context/monitor";
import {
  invalidateExecutorAuthReadiness,
  isExecutorAuthMarkedExpired,
  markExecutorAuthExpired,
} from "../jobs/executors/auth_readiness";
import type { JobManager } from "../jobs/manager";
import { rmWithRetry } from "../shared/utils";
import type { NativeLaunchRequest } from "./native_open";
import { createDaemonServer, type DaemonServer } from "./server";

type Dict = Record<string, unknown>;

const CLEANUPS: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateExecutorAuthReadiness();
  while (CLEANUPS.length > 0) {
    const fn = CLEANUPS.pop()!;
    await fn();
  }
});

function postJson(
  baseUrl: string,
  token: string,
  routePath: string,
  body: Dict,
): Promise<{ status: number; data: Dict }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const url = new URL(routePath, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, data: JSON.parse(text) as Dict });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function createTestDaemon(initialTasks: Dict[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-auth-retry-"));
  const stateDir = path.join(dir, "state");
  const jobsDir = path.join(stateDir, "jobs");
  const projectDir = path.join(dir, "project");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const tasks = new Map<string, Dict>();
  for (const t of initialTasks) {
    tasks.set(String(t.job_id), { ...t });
  }
  const dispatchCalls: Dict[] = [];
  const sidebarCalls: Array<{ conversationId: string; title: unknown }> = [];
  const launchRequests: NativeLaunchRequest[] = [];

  const manager = {
    stateDir,
    jobsDir,
    worktreesDir: path.join(stateDir, "worktrees"),
    pluginRoot: dir,
    appDataDir: path.join(dir, "app"),
    now: () => 1_700_000_000,
    environment: () => ({ HOME: dir, PATH: "" }),
    getDefaultExecutor: () => "dsh",
    loadAllMetas: () => [...tasks.values()],
    loadMeta: (id: string) => {
      const found = tasks.get(id);
      if (!found) throw new Error(`missing ${id}`);
      return found;
    },
    saveMeta: (meta: Dict) => {
      tasks.set(String(meta.job_id), meta);
    },
    reconcileLiveness: (meta: Dict) => meta,
    dispatchTask: async (opts: Dict) => {
      dispatchCalls.push(opts);
      const newId = `retry-${dispatchCalls.length}`;
      const created: Dict = {
        job_id: newId,
        status: "running",
        executor: opts.executor ?? "agy",
        role: opts.role ?? "implementer",
        mode: opts.mode ?? "workspace_write",
        task_title: opts.taskTitle ?? null,
        batch_id: opts.batchId ?? null,
        phase: opts.phase ?? null,
        origin_conversation_id: opts.originConversationId ?? null,
        origin_host: opts.originHost ?? "agy",
        project_root: opts.cwd,
      };
      tasks.set(newId, created);
      const supersedes = Array.isArray(opts.supersedes) ? (opts.supersedes as string[]) : [];
      for (const oldId of supersedes) {
        const old = tasks.get(oldId);
        if (old) {
          old.resolution = { kind: "superseded", by_task_id: newId };
        }
      }
      return created;
    },
  } as unknown as JobManager;

  const monitor = {} as unknown as ContextMonitor;
  const adapter: HostAdapter = {
    name: "agy",
    capabilities: {
      supportsSidecar: true,
      supportsNativeWake: true,
      supportsContextTelemetry: true,
      supportsSidebarTitle: true,
      supportsHookInjection: true,
    },
    isAvailable: () => true,
    sendWakeMessage: async () => ({ ok: true, via: "agentapi" }),
    startConversation: async () => ({ conversationId: "c-1", message: "" }),
    getConversationMetadata: async (conversationId) => ({
      conversationId,
      response: { conversationMetadata: { summary: "Session Title" } },
    }),
    updateSidebarTitle: async (conversationId, title) => {
      sidebarCalls.push({ conversationId, title });
    },
    getBrainState: async (conversationId) => ({
      conversation_id: conversationId,
      brain_active: false,
      source: "none",
      reason: null,
      updated_at: new Date().toISOString(),
    }),
    handleHookEvent: async () => {},
    dispose: () => {},
  };

  const server: DaemonServer = createDaemonServer({
    manager,
    monitor,
    adapter,
    mode: "standalone",
    token: "test-token-1234567890",
    nativeOpenLauncher: (req) => {
      launchRequests.push(req);
      return true;
    },
  });
  const addr = await server.start(0);
  CLEANUPS.push(async () => {
    await server.stop();
    rmWithRetry(dir);
  });

  return { dir, jobsDir, projectDir, server, addr, dispatchCalls, sidebarCalls, launchRequests, tasks };
}

test("POST /api/actions/executor-login invalidates auth cache and launches executor login", async () => {
  const { server, addr, launchRequests } = await createTestDaemon();
  markExecutorAuthExpired("agy");
  assert.equal(isExecutorAuthMarkedExpired("agy"), true);

  const cmdRes = await postJson(addr.url, server.token, "/api/actions/executor-login", {
    executor: "agy",
    mode: "command",
  });
  assert.equal(cmdRes.status, 200);
  assert.equal(cmdRes.data.ok, true);
  assert.equal(cmdRes.data.executor, "agy");
  assert.equal(cmdRes.data.launched, false);
  assert.match(String(cmdRes.data.command), /agy login/);
  assert.equal(isExecutorAuthMarkedExpired("agy"), false);

  const openRes = await postJson(addr.url, server.token, "/api/actions/executor-login", {
    executor: "claude",
    mode: "open",
  });
  assert.equal(openRes.status, 200);
  assert.equal(openRes.data.ok, true);
  assert.equal(openRes.data.executor, "claude");
  assert.match(String(openRes.data.command), /claude auth login/);
  if (process.platform === "darwin" || process.platform === "win32") {
    assert.equal(openRes.data.launched, true);
    assert.equal(launchRequests.length, 1);
  }

  const badRes = await postJson(addr.url, server.token, "/api/actions/executor-login", {
    executor: "invalid-cli",
  });
  assert.equal(badRes.status, 400);
});

test("POST /api/tasks/:id/retry re-dispatches failed job with original options, supersedes old job, and invalidates auth cache", async () => {
  const convId = "11111111-2222-4333-8444-555555555555";
  const failedId = "agy-failed-1";
  const runningId = "agy-running-1";
  const completedId = "agy-done-1";

  const ctx = await createTestDaemon([
    {
      job_id: failedId,
      status: "failed",
      executor: "agy",
      profile: "fast-coder",
      role: "implementer",
      mode: "workspace_write",
      model: "gemini-4-neon-high",
      reasoning_effort: "high",
      task_title: "Fix backend auth",
      batch_id: "batch-auth",
      phase: "impl",
      allowed_paths: ["src/jobs/"],
      worktree: { branch: "brawn/agy-failed-1", worktree_root: "/tmp/wt-old" },
      worktree_status: "isolated",
      origin_conversation_id: convId,
      origin_host: "agy",
      original_cwd: "",
      project_root: "",
    },
    {
      job_id: runningId,
      status: "running",
      executor: "agy",
      origin_conversation_id: convId,
    },
    {
      job_id: completedId,
      status: "completed",
      executor: "agy",
      origin_conversation_id: convId,
    },
  ]);

  // Seed absolute project_root + prompt.txt with role preamble so retry strips duplicate preamble.
  const failedMeta = ctx.tasks.get(failedId)!;
  failedMeta.original_cwd = ctx.projectDir;
  failedMeta.project_root = ctx.projectDir;
  const oldJobDir = path.join(ctx.jobsDir, failedId);
  fs.mkdirSync(oldJobDir, { recursive: true });
  fs.writeFileSync(
    path.join(oldJobDir, "prompt.txt"),
    "[Role: Focused Implementer]\n[Execution Efficiency]\n- Batch reads.\n\nFix the login endpoint cleanly.",
    "utf8",
  );

  markExecutorAuthExpired("agy");
  const retryRes = await postJson(
    ctx.addr.url,
    ctx.server.token,
    `/api/tasks/${failedId}/retry`,
    {},
  );
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.data.ok, true);
  assert.equal(retryRes.data.retried_from, failedId);
  assert.equal(retryRes.data.job_id, "retry-1");
  assert.equal(isExecutorAuthMarkedExpired("agy"), false);

  assert.equal(ctx.dispatchCalls.length, 1);
  const dispatched = ctx.dispatchCalls[0];
  assert.equal(dispatched.prompt, "Fix the login endpoint cleanly.");
  assert.equal(dispatched.cwd, path.resolve(ctx.projectDir));
  assert.equal(dispatched.executor, "agy");
  assert.equal(dispatched.profile, "fast-coder");
  assert.equal(dispatched.role, "implementer");
  assert.equal(dispatched.mode, "workspace_write");
  assert.equal(dispatched.model, "gemini-4-neon-high");
  assert.equal(dispatched.reasoningEffort, "high");
  assert.equal(dispatched.taskTitle, "Fix backend auth");
  assert.equal(dispatched.batchId, "batch-auth");
  assert.equal(dispatched.phase, "impl");
  assert.deepEqual(dispatched.allowedPaths, ["src/jobs/"]);
  assert.equal(dispatched.useWorktree, true);
  assert.equal(dispatched.originConversationId, convId);
  assert.deepEqual(dispatched.supersedes, [failedId]);

  // Active and completed jobs cannot be retried.
  const activeRes = await postJson(ctx.addr.url, ctx.server.token, `/api/tasks/${runningId}/retry`, {});
  assert.equal(activeRes.status, 409);
  const doneRes = await postJson(ctx.addr.url, ctx.server.token, `/api/tasks/${completedId}/retry`, {});
  assert.equal(doneRes.status, 409);
});
