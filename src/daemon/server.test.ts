import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import WebSocket from "ws";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import type { HostAdapter, HostHookEvent } from "../adapters/types";
import type { ContextMonitor } from "../cockpit/context/monitor";
import { JobManager } from "../jobs/manager";
import { startDaemon } from "./index";
import { readDaemonMetadata } from "./lifecycle";
import { createDaemonServer, type DaemonServer } from "./server";
import * as z from "zod/mini";
import { aliasSchema, assertMutationScope, pickBody, pickString, zStringList, zTrimmed } from "./routes/shared";
import type { DaemonEventType } from "./types";
import {
  addPendingCompletion,
  confirmPendingCompletions,
  holdPendingCompletions,
  readPendingCompletions,
} from "../wake/pending_completions";
import { readOnboardingState } from "../shared/onboarding";
import { openStateDb, upsertJobMeta } from "../shared/state_db";

type Dict = Record<string, unknown>;

interface Fixture {
  dir: string;
  uiDir: string;
  tasks: Dict[];
  settings: Dict;
  adapterCalls: Dict[];
  hookEvents: HostHookEvent[];
  managed: Array<{ action: string; jobId: string | null; options?: Dict }>;
  dispatchOptions: Dict[];
  resumeOptions: Dict[];
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  server: DaemonServer;
  base: string;
}

function tmp(prefix = "brawn-daemon-srv-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAdapter(store: {
  adapterCalls: Dict[];
  hookEvents: HostHookEvent[];
}): HostAdapter {
  return {
    name: "agy",
    isAvailable: () => true,
    sendWakeMessage: async (opts) => {
      store.adapterCalls.push({ kind: "send", ...opts });
      if (opts.message === "fail") {
        return { ok: false, via: "agentapi", error: "agentapi rejected the message" };
      }
      return { ok: true, via: "agentapi" };
    },
    startConversation: async (opts) => {
      store.adapterCalls.push({ kind: "start", ...opts });
      return { conversationId: "new-conversation", message: opts.message };
    },
    getConversationMetadata: async (conversationId) => {
      store.adapterCalls.push({ kind: "metadata", conversationId });
      return { conversationId, response: { conversationMetadata: {} } };
    },
    updateSidebarTitle: async () => {},
    getBrainState: async (conversationId) => ({
      conversation_id: conversationId,
      brain_active: true,
      source: "hook",
      reason: "brain_active",
      updated_at: new Date().toISOString(),
    }),
    handleHookEvent: async (event) => {
      store.hookEvents.push(event);
    },
    dispose: () => {},
  };
}

interface EventClient {
  ws: WebSocket;
  frames: Dict[];
  next: (predicate?: (frame: Dict) => boolean, timeoutMs?: number) => Promise<Dict>;
  closed: Promise<{ code: number; reason: string }>;
  close: () => Promise<void>;
}

function wsUrl(base: string, path: string): string {
  return `${base.replace(/^http/, "ws")}${path}`;
}

function connectEvents(
  url: string,
  headers: Record<string, string> = {},
): Promise<EventClient> {
  const ws = new WebSocket(url, { headers });
  const frames: Dict[] = [];
  const waiters: Array<{
    predicate: (frame: Dict) => boolean;
    resolve: (frame: Dict) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let cursor = 0;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Dict;
    frames.push(frame);
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (!waiter.predicate(frame)) continue;
      waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      cursor = frames.length;
      waiter.resolve(frame);
      break;
    }
  });
  const next = (
    predicate: (frame: Dict) => boolean = () => true,
    timeoutMs = 2_000,
  ): Promise<Dict> => {
    for (let index = cursor; index < frames.length; index += 1) {
      if (!predicate(frames[index])) continue;
      cursor = index + 1;
      return Promise.resolve(frames[index]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((entry) => entry.resolve === resolve);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for an event; saw ${JSON.stringify(frames)}`));
      }, timeoutMs);
      timer.unref?.();
      waiters.push({ predicate, resolve, reject, timer });
    });
  };
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      resolve({
        ws,
        frames,
        next,
        closed,
        close: () =>
          new Promise<void>((closed) => {
            if (ws.readyState === WebSocket.CLOSED) {
              closed();
              return;
            }
            ws.once("close", () => closed());
            ws.close(1000, "test complete");
          }),
      });
    });
    ws.once("error", reject);
  });
}

async function upgradeStatus(
  url: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.close();
      reject(new Error("upgrade unexpectedly succeeded"));
    });
  });
}

async function rejectedUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_request, response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          body,
          headers: response.headers,
        });
      });
      response.on("error", reject);
    });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.close();
      reject(new Error("upgrade unexpectedly succeeded"));
    });
  });
}

async function buildFixture(): Promise<Fixture> {
  const dir = tmp();
  const uiDir = path.join(dir, "ui");
  fs.mkdirSync(path.join(uiDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(uiDir, "side-panel.html"), "<!doctype html><title>Brawn</title>");
  fs.writeFileSync(path.join(uiDir, "assets", "app.js"), "console.log('ui');");

  const tasks: Dict[] = [
    {
      job_id: "job-1",
      status: "running",
      origin_conversation_id: "c-1",
      project_root: "/tmp/project-a",
      batch_id: "batch-1",
      created_at: 100,
      task_title: "First",
    },
    {
      job_id: "job-2",
      status: "completed",
      origin_conversation_id: "c-2",
      project_root: "/tmp/project-b",
      batch_id: "batch-2",
      created_at: 200,
      task_title: "Second",
    },
  ];
  const settings: Dict = {
    delegation_granularity: "balanced",
    default_executor: "dsh",
    disabled_executors: [],
    language: "auto",
  };
  const capabilities: Dict = {
    dsh: true,
    claude: true,
    codex: true,
    agy: true,
    agentapi: true,
  };
  const adapterCalls: Dict[] = [];
  const hookEvents: HostHookEvent[] = [];
  const managed: Array<{ action: string; jobId: string | null; options?: Dict }> = [];
  const dispatchOptions: Dict[] = [];
  const resumeOptions: Dict[] = [];

  const manager = {
    stateDir: dir,
    jobsDir: path.join(dir, "jobs"),
    worktreesDir: path.join(dir, "worktrees"),
    pluginRoot: dir,
    appDataDir: dir,
    now: () => 1_700_000_000,
    environment: () => ({}),
    capabilities: () => ({ ...capabilities }),
    getDefaultExecutor: () => "dsh",
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    getTaskDetails: (jobId: string, options: Dict) => ({
      job_id: jobId,
      status: "running",
      options,
    }),
    dispatchTask: (options: Dict) => {
      dispatchOptions.push(options);
      const task = {
        job_id: "job-new",
        status: "queued",
        origin_conversation_id: options.originConversationId,
        project_root: options.cwd,
        created_at: 300,
        task_title: options.taskTitle,
      };
      tasks.push(task);
      return task;
    },
    resumeTask: (options: Dict) => {
      resumeOptions.push(options);
      return {
        job_id: "job-resumed",
        status: "running",
        origin_conversation_id: options.originConversationId,
        resumed: true,
      };
    },
    mergeWorktree: (jobId: string, cleanup: boolean) => ({
      job_id: jobId,
      merged: true,
      cleanup,
    }),
    manageJob: (action: string, jobId: string | null, _limit?: number, options?: Dict) => {
      managed.push({ action, jobId, options });
      const task = tasks.find((entry) => entry.job_id === jobId);
      if (task && action === "cancel") task.status = "canceled";
      if (task && action === "resolve") task.status = "failed";
      return { job_id: jobId, action, status: task?.status ?? null };
    },
    getSettings: () => ({ ...settings }),
    updateSettings: (patch: Dict) => {
      Object.assign(settings, patch);
      return { ...settings };
    },
    appJobAction: (options: Dict) => ({
      ok: true,
      action: options.action,
      removed: 0,
    }),
    runRetentionSweep: () => ({ removedJobs: 0 }),
  } as unknown as JobManager;

  const monitor = {} as unknown as ContextMonitor;

  const adapter = makeAdapter({ adapterCalls, hookEvents });
  const server = createDaemonServer({
    manager,
    monitor,
    adapter,
    mode: "standalone",
    token: "daemon-secret",
    sidecarToken: "sidecar-secret",
    version: "0.3.0",
    uiDir,
    cockpitStateBuilder: () => ({
      priority_state: "calm",
      dashboard: { summary: { total: tasks.length, running: 1 } },
      brain: { state: "working" },
    }),
  });
  const bound = await server.start(0);

  return {
    dir,
    uiDir,
    tasks,
    settings,
    adapterCalls,
    hookEvents,
    managed,
    dispatchOptions,
    resumeOptions,
    manager,
    monitor,
    adapter,
    server,
    base: bound.url,
  };
}

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: "Bearer daemon-secret", ...extra };
}

async function json(response: Response): Promise<Dict> {
  return (await response.json()) as Dict;
}

function seedRunningJob(dataDir: string, jobId = "job-active"): void {
  upsertJobMeta(dataDir, jobId, {
    job_id: jobId,
    status: "running",
    origin_conversation_id: "c-1",
    project_root: "/tmp/project",
    created_at: Math.floor(Date.now() / 1000),
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

let fixture: Fixture;

beforeAll(async () => {
  fixture = await buildFixture();
});

afterAll(async () => {
  await fixture.server.stop();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test("health is unauthenticated and reports daemon identity", async () => {
  const response = await fetch(`${fixture.base}/api/health`);
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.equal(body.ok, true);
  assert.equal(body.mode, "standalone");
  assert.equal(body.host_adapter, "agy");
  assert.equal(body.version, "0.3.0");
  assert.equal(body.pid, process.pid);
  assert.equal(body.active_jobs, 1);
  assert.ok(Number(body.uptime_ms) >= 0);
  assert.deepEqual(body.host_capabilities, {
    supportsSidecar: false,
    supportsNativeWake: false,
    supportsContextTelemetry: false,
    supportsSidebarTitle: false,
    supportsHookInjection: false,
  });
});

test("protected routes reject missing and invalid tokens", async () => {
  const missing = await fetch(`${fixture.base}/api/tasks`);
  assert.equal(missing.status, 401);
  assert.deepEqual(await json(missing), { ok: false, error: "unauthorized" });
  const invalid = await fetch(`${fixture.base}/api/tasks`, {
    headers: { Authorization: "Bearer wrong" },
  });
  assert.equal(invalid.status, 401);
});

test("accepts bearer, daemon header, query token, and sidecar token", async () => {
  for (const headers of [
    auth(),
    { "X-Brawn-Token": "daemon-secret" },
    { "X-Sidecar-Token": "sidecar-secret" },
  ]) {
    const response = await fetch(`${fixture.base}/api/tasks`, { headers });
    assert.equal(response.status, 200, JSON.stringify(headers));
  }
  const query = await fetch(`${fixture.base}/api/tasks?token=daemon-secret`);
  assert.equal(query.status, 200);
  const sidecarQuery = await fetch(
    `${fixture.base}/api/tasks?token=sidecar-secret`,
  );
  assert.equal(sidecarQuery.status, 200);
});

test("WebSocket upgrades enforce token/cookie auth and CSWSH origins", async () => {
  const endpoint = wsUrl(fixture.base, "/api/events");
  const cookie = "brawn_session=daemon-secret";

  assert.equal(await upgradeStatus(endpoint), 401);
  assert.equal(
    await upgradeStatus(endpoint, {
      Cookie: cookie,
      Origin: "http://127.0.0.1:1",
    }),
    403,
  );
  assert.equal(
    await upgradeStatus(endpoint, {
      Cookie: cookie,
      Origin: "http://localhost:1",
    }),
    403,
  );

  const queryClient = await connectEvents(`${endpoint}?token=daemon-secret`, {
    Origin: "http://127.0.0.1:1",
  });
  assert.equal((await queryClient.next((frame) => frame.type === "connected")).type, "connected");
  await queryClient.close();

  const sidecarHeaderClient = await connectEvents(endpoint, {
    "X-Sidecar-Token": "sidecar-secret",
    Origin: "http://evil.example",
  });
  await sidecarHeaderClient.next((frame) => frame.type === "connected");
  await sidecarHeaderClient.close();

  const cookieClient = await connectEvents(endpoint, {
    Cookie: cookie,
    Origin: fixture.base,
  });
  await cookieClient.next((frame) => frame.type === "connected");
  await cookieClient.close();

  const localhostClient = await connectEvents(endpoint, {
    Cookie: cookie,
    Origin: fixture.base.replace("//127.0.0.1", "//localhost"),
  });
  await localhostClient.next((frame) => frame.type === "connected");
  await localhostClient.close();

  const nonBrowserClient = await connectEvents(endpoint, { Cookie: cookie });
  await nonBrowserClient.next((frame) => frame.type === "connected");
  await nonBrowserClient.close();

  const http = await fetch(`${fixture.base}/api/events?token=daemon-secret`);
  assert.equal(http.status, 426);
  assert.deepEqual(await json(http), {
    ok: false,
    error: "WebSocket upgrade required",
  });
});

test("concurrent WebSocket clients coexist with HTTP work and receive every event type", async () => {
  const endpoint = wsUrl(fixture.base, "/api/events?token=daemon-secret");
  const clients = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      connectEvents(`${endpoint}&conversation_id=conv-${index % 3}`),
    ),
  );
  try {
    const responses = await Promise.all(
      Array.from({ length: 30 }, () =>
        fetch(`${fixture.base}/api/tasks`, { headers: auth() }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.status), Array(30).fill(200));

    const types: DaemonEventType[] = [
      "snapshot",
      "task",
      "pending",
      "brain",
      "settings",
      "heartbeat",
    ];
    for (const type of types) {
      fixture.server.eventBus.publish({ type, data: { type } });
    }
    for (const type of types) {
      const frame = await clients[0].next((candidate) => candidate.type === type);
      assert.deepEqual(frame.data, { type });
    }
    assert.equal(fixture.server.eventBus.subscriberCount, 12);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
});

test("daemon stop closes live WebSocket clients promptly", async () => {
  const local = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "shutdown-secret",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  const client = await connectEvents(
    wsUrl(bound.url, "/api/events?token=shutdown-secret"),
  );
  await client.next((frame) => frame.type === "connected");

  const started = Date.now();
  await local.stop();
  assert.ok(Date.now() - started < 1_000, "stop must not wait for a WebSocket peer");
  const closed = await client.closed;
  assert.equal(closed.code, 1001);
  assert.equal(local.eventBus.subscriberCount, 0);
});

test("browser token bootstrap sets a cookie that authenticates later requests", async () => {
  const response = await fetch(
    `${fixture.base}/?token=daemon-secret&conversationId=c-1&batch_id=b-1`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/?conversationId=c-1&batch_id=b-1");
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /brawn_session=daemon-secret; HttpOnly; SameSite=Strict; Path=\//);

  const authenticated = await fetch(`${fixture.base}/api/tasks`, {
    headers: { Cookie: "brawn_session=daemon-secret" },
  });
  assert.equal(authenticated.status, 200);
});

test("cookie-authenticated mutations reject cross-site and non-JSON requests", async () => {
  const cookie = "brawn_session=daemon-secret";
  const origin = fixture.base;
  const url = `${fixture.base}/api/settings`;
  const body = JSON.stringify({ settings: { language: "zh" } });

  const textPlain = await fetch(url, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "text/plain" },
    body,
  });
  assert.equal(textPlain.status, 415);

  const missingType = await fetch(url, {
    method: "POST",
    headers: { Cookie: cookie },
    body,
  });
  assert.equal(missingType.status, 415);

  const crossPort = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1:3000",
    },
    body,
  });
  assert.equal(crossPort.status, 403);

  for (const site of ["same-site", "cross-site"]) {
    const rejected = await fetch(url, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: origin,
        "Sec-Fetch-Site": site,
      },
      body,
    });
    assert.equal(rejected.status, 403, site);
  }

  const allowed = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
    },
    body,
  });
  assert.equal(allowed.status, 200);
  assert.equal(((await json(allowed)) as Dict).ok, true);

  for (const headers of [
    auth({ "Content-Type": "text/plain" }),
    { "X-Sidecar-Token": "sidecar-secret", "Content-Type": "text/plain" },
  ]) {
    const explicit = await fetch(url, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(explicit.status, 200, JSON.stringify(headers));
  }
});

test("POST /api/auth/session exchanges a header token for a session cookie", async () => {
  const response = await fetch(`${fixture.base}/api/auth/session`, {
    method: "POST",
    headers: auth(),
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("set-cookie") ?? "",
    /brawn_session=daemon-secret; HttpOnly; SameSite=Strict; Path=\//,
  );
  const body = await json(response);
  assert.equal(body.ok, true);
  assert.equal(body.mode, "standalone");
  // Standalone tabs adopt this origin for the WebSocket so a sidecar sandbox
  // blocking relative WS URLs can still reach the daemon.
  assert.equal(body.daemon_origin, fixture.base);
});

test("serves the UI, static assets, standalone preload shim, and blocks traversal", async () => {
  const page = await fetch(`${fixture.base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Brawn/);

  const asset = await fetch(`${fixture.base}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  assert.match(await asset.text(), /console\.log/);

  const preload = await fetch(`${fixture.base}/preload.js`);
  assert.equal(preload.status, 200);
  assert.match(await preload.text(), /__BRAWN_DAEMON__/);
  assert.match(await (await fetch(`${fixture.base}/preload.js`)).text(), /standalone/);

  const traversal = await fetch(`${fixture.base}/assets/%2e%2e%2fsecret.txt`);
  assert.ok(traversal.status === 403 || traversal.status === 404);
});

test("lists and filters tasks and exposes details", async () => {
  const all = await json(await fetch(`${fixture.base}/api/tasks`, { headers: auth() }));
  assert.equal(all.ok, true);
  assert.equal(all.total, 2);
  assert.equal((all.tasks as Dict[]).length, 2);
  assert.equal(all.jobs, undefined);

  const byConversation = await json(
    await fetch(`${fixture.base}/api/tasks?conversation_id=c-1`, { headers: auth() }),
  );
  assert.deepEqual(
    (byConversation.tasks as Dict[]).map((task) => task.job_id),
    ["job-1"],
  );

  const byStatus = await json(
    await fetch(`${fixture.base}/api/tasks?status=completed&limit=1`, {
      headers: auth(),
    }),
  );
  assert.deepEqual((byStatus.tasks as Dict[]).map((task) => task.job_id), ["job-2"]);

  const one = await json(
    await fetch(`${fixture.base}/api/tasks/job-1`, { headers: auth() }),
  );
  assert.equal((one.task as Dict).job_id, "job-1");

  const details = await json(
    await fetch(`${fixture.base}/api/tasks/job-1/details?include_diff=true`, {
      headers: auth(),
    }),
  );
  assert.equal((details.details as Dict).job_id, "job-1");
  assert.equal(((details.details as Dict).options as Dict).includeDiff, true);
  assert.equal("task" in details, false, "details endpoint must not duplicate payload under task");

  const missing = await fetch(`${fixture.base}/api/tasks/nope`, { headers: auth() });
  assert.equal(missing.status, 404);
});

test("dispatches tasks and publishes task WebSocket events", async () => {
  const events = await connectEvents(
    wsUrl(fixture.base, "/api/events?token=daemon-secret"),
  );
  const response = await fetch(`${fixture.base}/api/tasks`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      prompt: "build it",
      cwd: "/tmp/project-a",
      conversation_id: "c-1",
      task_title: "Build",
    }),
  });
  assert.equal(response.status, 201);
  const body = await json(response);
  assert.equal((body.task as Dict).job_id, "job-new");
  assert.equal(body.ok, true);

  const taskEvent = await events.next((event) => event.type === "task");
  assert.equal((taskEvent.data as Dict).job_id, "job-new");
  assert.equal((taskEvent.data as Dict).origin_conversation_id, "c-1");
  assert.equal((taskEvent.data as Dict).project_root, path.resolve("/tmp/project-a"));
  await events.close();
});

test("resume publishes a task event with the parent's conversation scope", async () => {
  const events = await connectEvents(
    wsUrl(fixture.base, "/api/events?token=daemon-secret"),
  );
  const response = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: "continue", conversation_id: "c-1" }),
  });
  assert.equal(response.status, 200);
  const taskEvent = await events.next(
    (event) => event.type === "task" && (event.data as Dict).job_id === "job-resumed",
  );
  assert.equal((taskEvent.data as Dict).origin_conversation_id, "c-1");
  await events.close();
});

test("resume, merge, cancel, resolve, and cleanup route through the manager", async () => {
  const resume = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: "continue" }),
  });
  assert.equal(resume.status, 200);
  assert.equal((await json(resume)).resumed, true);

  const merge = await json(
    await fetch(`${fixture.base}/api/tasks/job-1/merge`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ cleanup: true }),
    }),
  );
  assert.equal(merge.merged, true);
  assert.equal(merge.cleanup, true);

  const cancel = await json(
    await fetch(`${fixture.base}/api/tasks/job-1/cancel`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ cleanup_worktree: true, reason: "no longer needed" }),
    }),
  );
  assert.equal(cancel.status, "canceled");
  assert.ok(cancel.cleanup !== null && cancel.cleanup !== undefined, "cleanup outcome is reported");

  const resolve = await json(
    await fetch(`${fixture.base}/api/tasks/job-1/resolve`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reason: "reviewed" }),
    }),
  );
  assert.equal(resolve.resolved_reason ?? "reviewed", "reviewed");

  await fetch(`${fixture.base}/api/tasks/job-1/cleanup`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: "{}",
  });
  assert.deepEqual(
    fixture.managed.map((entry) => entry.action),
    ["cancel", "cleanup_worktree", "resolve", "cleanup_worktree"],
  );
  assert.equal(
    fixture.managed[0]?.options?.reason,
    "no longer needed",
    "cancel_task reason reaches the manager",
  );

  const invalidResume = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
  assert.equal(invalidResume.status, 400);
});

test("mutations reject cross-conversation/project scope; resume preserves the parent origin", async () => {
  const beforeResumes = fixture.resumeOptions.length;
  for (const [action, body] of [
    ["cancel", { conversation_id: "c-other", reason: "spoof" }],
    ["resolve", { conversation_id: "c-other", reason: "spoof" }],
    ["resume", { prompt: "continue", conversation_id: "c-other" }],
  ] as const) {
    const response = await fetch(`${fixture.base}/api/tasks/job-1/${action}`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 403, `${action} must reject another conversation`);
  }
  assert.equal(fixture.resumeOptions.length, beforeResumes, "rejected resume never runs");

  const wrongProject = await fetch(`${fixture.base}/api/tasks/job-1/cancel`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ project_root: "/tmp/another-project" }),
  });
  assert.equal(wrongProject.status, 403);

  const resumed = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: "continue", conversation_id: "c-1" }),
  });
  assert.equal(resumed.status, 200);
  assert.equal(fixture.resumeOptions.at(-1)?.originConversationId, "c-1");
});

test("cancel reason longer than 500 characters is rejected", async () => {
  const response = await fetch(`${fixture.base}/api/tasks/job-1/cancel`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ reason: "x".repeat(501) }),
  });
  assert.equal(response.status, 400);
});

test("cancel surfaces a worktree cleanup failure instead of swallowing it", async () => {
  const manager = fixture.manager as unknown as {
    manageJob: (...args: any[]) => any;
  };
  const original = manager.manageJob;
  manager.manageJob = (action: string, ...rest: any[]) => {
    if (action === "cleanup_worktree") throw new Error("worktree is busy");
    return original(action, ...rest);
  };
  try {
    const response = await json(
      await fetch(`${fixture.base}/api/tasks/job-2/cancel`, {
        method: "POST",
        headers: auth({ "Content-Type": "application/json" }),
        body: JSON.stringify({ cleanup_worktree: true }),
      }),
    );
    assert.equal(response.ok, true);
    assert.match(String(response.cleanup_error), /worktree is busy/);
  } finally {
    manager.manageJob = original;
  }
});

test("resolve with dismiss semantics archives a terminal failure instead of marking it brain-resolved", async () => {
  const task = fixture.tasks.find((entry) => entry.job_id === "job-2") as Dict;
  const originalStatus = task.status;
  task.status = "failed";
  try {
    const response = await json(
      await fetch(`${fixture.base}/api/tasks/job-2/resolve`, {
        method: "POST",
        headers: auth({ "Content-Type": "application/json" }),
        body: JSON.stringify({ reason: "archive it", dismiss: true }),
      }),
    );
    assert.equal(response.ok, true);
    assert.equal(fixture.managed.at(-1)?.action, "cancel");
    assert.equal(fixture.managed.at(-1)?.options?.reason, "archive it");
  } finally {
    task.status = originalStatus;
  }
});

test("dispatch accepts bounded supersedes ids and rejects malformed lists", async () => {
  const baselineTasks = fixture.tasks.length;
  try {
  const dispatched = await fetch(`${fixture.base}/api/tasks`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      prompt: "replace the old failure",
      cwd: fixture.dir,
      supersedes: ["old-failed", "old-timeout"],
    }),
  });
  assert.equal(dispatched.status, 201);
  const sent = fixture.dispatchOptions.at(-1) as Dict;
  assert.deepEqual(sent.supersedes, ["old-failed", "old-timeout"]);

  const tooMany = await fetch(`${fixture.base}/api/tasks`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      prompt: "replace too many",
      cwd: fixture.dir,
      supersedes: Array.from({ length: 21 }, (_, index) => `job-${index}`),
    }),
  });
  assert.equal(tooMany.status, 400);

  const malformed = await fetch(`${fixture.base}/api/tasks`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      prompt: "bad supersedes",
      cwd: fixture.dir,
      supersedes: "not-an-array",
    }),
  });
  assert.equal(malformed.status, 400);
  } finally {
    fixture.tasks.length = baselineTasks;
  }
});

test("aliasSchema falls through empty or wrong-typed first alias for string/list fields", async () => {
  const schema = aliasSchema(
    {
      allowedPaths: ["allowed_paths", "allowedPaths"],
      pendingIds: ["pending_ids", "pendingIds"],
      jobId: ["job_id", "jobId"],
    },
    z.object({ allowedPaths: zStringList, pendingIds: zStringList, jobId: zTrimmed }),
  );
  assert.deepEqual(
    schema.parse({ allowed_paths: "", allowedPaths: ["src"], pending_ids: "", pendingIds: ["p1"], job_id: "  ", jobId: "j-1" }),
    { allowedPaths: ["src"], pendingIds: ["p1"], jobId: "j-1" },
  );
  assert.deepEqual(
    schema.parse({ allowed_paths: [], allowedPaths: ["src"], pending_ids: ["p0"], pendingIds: ["p1"] }),
    { allowedPaths: [], pendingIds: ["p0"], jobId: null },
  );

  const baselineTasks = fixture.tasks.length;
  try {
    const dispatched = await fetch(`${fixture.base}/api/tasks`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ prompt: "fallback alias", cwd: fixture.dir, allowed_paths: "", allowedPaths: ["src"] }),
    });
    assert.equal(dispatched.status, 201);
    assert.deepEqual((fixture.dispatchOptions.at(-1) as Dict).allowedPaths, ["src"]);

    const held = await fetch(`${fixture.base}/api/actions/hold-pending`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ pending_ids: "", pendingIds: ["p1"] }),
    });
    assert.equal(held.status, 200);
  } finally {
    fixture.tasks.length = baselineTasks;
  }
});

test("cockpit payload stays intact and removed debug routes return 404", async () => {
  const cockpit = await json(
    await fetch(`${fixture.base}/api/state/cockpit?conversation_id=c-1`, {
      headers: auth(),
    }),
  );
  assert.equal(cockpit.priority_state, "calm");
  assert.equal(cockpit.ok, true);
  assert.equal((cockpit.dashboard as Dict).summary !== undefined, true);

  for (const removed of [
    "/api/trajectory?conversation_id=c-1",
    "/api/trajectory/step?conversation_id=c-1&step_index=1",
    "/api/trajectory/executor?job_id=job-1",
    "/api/stats?conversation_id=c-1",
  ]) {
    const res = await fetch(`${fixture.base}${removed}`, { headers: auth() });
    assert.equal(res.status, 404, `${removed} should return 404`);
  }
});

test("settings read, write, and publish a settings event", async () => {
  const current = await json(
    await fetch(`${fixture.base}/api/settings`, { headers: auth() }),
  );
  assert.equal(current.default_executor, "dsh");

  const events = await connectEvents(
    wsUrl(fixture.base, "/api/events?token=daemon-secret"),
  );
  const updated = await fetch(`${fixture.base}/api/settings`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ settings: { language: "zh", context_warn_pct: 55 } }),
  });
  assert.equal(updated.status, 200);
  const settings = (await json(updated)) as Dict;
  assert.equal(settings.ok, true);
  assert.equal((settings.settings as Dict).language, "zh");
  assert.equal((settings.settings as Dict).context_warn_pct, 55);
  const event = await events.next((entry) => entry.type === "settings");
  assert.equal((event.data as Dict).language, "zh");
  await events.close();

  const reset = await fetch(`${fixture.base}/api/settings`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ reset: true }),
  });
  assert.equal(reset.status, 200);
  const resetPayload = (await json(reset)) as Dict;
  assert.equal(resetPayload.ok, true);
  assert.ok(resetPayload.settings, "reset returns the restored settings object");

  const invalid = await fetch(`${fixture.base}/api/settings`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: "[]",
  });
  assert.equal(invalid.status, 400);
});

test("unbound cockpit never borrows another conversation's brain state", async () => {
  const calls: string[] = [];
  const originalBrain = fixture.adapter.getBrainState;
  const originalCurrent = fixture.manager.currentConversationId;
  fixture.adapter.getBrainState = async (conversationId) => {
    calls.push(conversationId);
    return {
      conversation_id: conversationId,
      brain_active: true,
      source: "hook",
      reason: "brain_active",
      updated_at: new Date().toISOString(),
    };
  };
  (fixture.manager as unknown as { currentConversationId: () => string }).currentConversationId =
    () => "foreign-conversation";
  try {
    const payload = (await json(
      await fetch(`${fixture.base}/api/state/cockpit`, { headers: auth() }),
    )) as Dict;
    assert.equal(calls.length, 0, "unbound reads must not probe another conversation");
    assert.notEqual((payload.brain as Dict).source, "ls_rpc");
  } finally {
    fixture.adapter.getBrainState = originalBrain;
    (fixture.manager as unknown as { currentConversationId: () => string | null }).currentConversationId =
      originalCurrent;
  }
});

test("hook events delegate to the adapter and publish brain plus pending events", async () => {
  const events = await connectEvents(
    wsUrl(fixture.base, "/api/events?token=daemon-secret&conversation_id=c-1"),
  );
  const response = await fetch(`${fixture.base}/api/host/hook-event`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      event: "pre_invocation",
      conversationId: "c-1",
      projectRoot: "/tmp/project-a",
      payload: { turn: 1 },
      timestamp: 1_700_000_000,
    }),
  });
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.equal((body.brain as Dict).brain_active, true);
  assert.equal(fixture.hookEvents.length, 1);
  assert.equal(fixture.hookEvents[0].event, "pre_invocation");
  assert.equal(fixture.hookEvents[0].timestamp, 1_700_000_000_000);

  await events.next((entry) => entry.type === "brain");
  await events.next((entry) => entry.type === "pending");
  await events.close();

  const millis = await fetch(`${fixture.base}/api/host/hook-event`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      event: "tool_use",
      conversation_id: "c-1",
      timestamp: 1_700_000_000_123,
    }),
  });
  assert.equal(millis.status, 200);
  assert.equal(fixture.hookEvents.at(-1)?.timestamp, 1_700_000_000_123);

  const invalid = await fetch(`${fixture.base}/api/host/hook-event`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ event: "explode" }),
  });
  assert.equal(invalid.status, 400);
});

test("sidecar endpoints delegate to the host adapter", async () => {
  const send = await fetch(`${fixture.base}/_sidecar/send-message`, {
    method: "POST",
    headers: { "X-Sidecar-Token": "sidecar-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "c-1", message: "hello", title: "T" }),
  });
  assert.equal(send.status, 200);
  assert.deepEqual(await json(send), { ok: true, via: "agentapi" });
  assert.equal(fixture.adapterCalls.at(-1)?.kind, "send");

  const failed = await fetch(`${fixture.base}/_sidecar/send-message`, {
    method: "POST",
    headers: { "X-Sidecar-Token": "sidecar-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "c-1", message: "fail" }),
  });
  assert.equal(failed.status, 500);
  assert.equal((await json(failed)).error, "agentapi rejected the message");

  const created = await json(
    await fetch(`${fixture.base}/_sidecar/new-conversation`, {
      method: "POST",
      headers: { "X-Sidecar-Token": "sidecar-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ message: "start", model: "pro" }),
    }),
  );
  assert.equal(created.conversationId, "new-conversation");
  assert.equal(created.ok, true);

  const metadata = await json(
    await fetch(`${fixture.base}/_sidecar/get-conversation-metadata`, {
      method: "POST",
      headers: { "X-Sidecar-Token": "sidecar-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "c-1" }),
    }),
  );
  assert.equal(metadata.conversationId, "c-1");

  const unauthorized = await fetch(`${fixture.base}/_sidecar/send-message`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(unauthorized.status, 401);
});

test("sidecar mode serves Antigravity's preload bundle", async () => {
  const preloadPath = path.join(fixture.dir, "preload.js");
  fs.writeFileSync(preloadPath, "window.sidecar = { ready: true };\n");
  const sidecar = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "sidecar-token",
    sidecarToken: "sidecar-token",
    preloadPath,
    uiDir: fixture.uiDir,
  });
  const bound = await sidecar.start(0);
  try {
    const response = await fetch(`${bound.url}/preload.js`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /window\.sidecar/);
    const health = await json(await fetch(`${bound.url}/api/health`));
    assert.equal(health.mode, "sidecar");
  } finally {
    await sidecar.stop();
  }
});

test("sidecar mode serves /?token=... as 200 with a cookie and never redirects", async () => {
  const sidecarToken = "sidecar-ui-secret";
  const sidecar = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "sidecar-daemon-secret",
    sidecarToken,
    version: "0.3.0",
    uiDir: fixture.uiDir,
    cockpitStateBuilder: () => ({
      priority_state: "calm",
      dashboard: { summary: { total: 0, running: 0 } },
    }),
  });
  const bound = await sidecar.start(0);
  try {
    const url = `${bound.url}/?token=${sidecarToken}&conversationId=c-1`;
    const page = await fetch(url, { redirect: "manual" });
    assert.equal(page.status, 200, "sidecar boot must not 302-strip the token");
    assert.equal(page.headers.get("location"), null);
    assert.match(
      page.headers.get("set-cookie") ?? "",
      /brawn_session=sidecar-ui-secret; HttpOnly; SameSite=Strict; Path=\//,
    );
    assert.match(await page.text(), /Brawn/);

    // The cookie attached to the 200 document authenticates the live stream.
    const state = await fetch(`${bound.url}/api/state/cockpit`, {
      headers: { Cookie: `brawn_session=${sidecarToken}` },
    });
    assert.equal(state.status, 200);
    assert.equal(((await json(state)) as Dict).ok, true);

    // An X-Sidecar-Token request from a SafeContentFrame (Origin: null) must
    // never be rejected by the cookie-mutation CSRF guard.
    const session = await fetch(`${bound.url}/api/auth/session`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": sidecarToken,
        "Content-Type": "text/plain",
        Origin: "null",
      },
      body: "{}",
    });
    assert.equal(session.status, 200);
    assert.match(
      session.headers.get("set-cookie") ?? "",
      /brawn_session=sidecar-ui-secret/,
    );
  } finally {
    await sidecar.stop();
  }
});

test("handoff mode proxies protected API calls with the existing daemon token", async () => {
  const seen: Array<{ url: string; authorization: string }> = [];
  const upstream = http.createServer((req, res) => {
    seen.push({
      url: req.url ?? "",
      authorization: String(req.headers.authorization ?? ""),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address !== null && typeof address !== "string");
  const local = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "local-token",
    sidecarToken: "local-token",
    handoff: {
      pid: process.pid,
      port: address.port,
      token: "upstream-token",
      mode: "standalone",
      version: "0.3.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    },
  });
  const bound = await local.start(0);
  try {
    const proxied = await json(
      await fetch(`${bound.url}/api/tasks?conversation_id=c-1`, {
        headers: { Authorization: "Bearer local-token" },
      }),
    );
    assert.equal(proxied.upstream, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/api/tasks?conversation_id=c-1");
    assert.equal(seen[0].authorization, "Bearer upstream-token");

    const health = await json(await fetch(`${bound.url}/api/health`));
    assert.equal(health.ok, true);
    assert.equal(health.mode, "sidecar");
    assert.equal(seen.length, 1);
  } finally {
    await local.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("deferred sidecar daemon proxies HTTP and WebSocket events to the live standalone daemon", async () => {
  const dir = tmp("brawn-handoff-integration-");
  let first: Awaited<ReturnType<typeof startDaemon>> | null = null;
  let second: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    seedRunningJob(dir);
    first = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "primary-token",
      env: {},
      adapter: new GenericHostAdapter(),
      uiDir: fixture.uiDir,
    });
    assert.equal(first.status, "started");
    if (first.status !== "started") return;
    const portA = first.daemon.meta?.port ?? 0;
    assert.ok(portA > 0);

    const portB = await freePort();
    assert.notEqual(portB, portA);
    second = await startDaemon({
      dataDir: dir,
      mode: "sidecar",
      port: portB,
      token: "sidecar-token",
      env: {},
      adapter: new GenericHostAdapter(),
      uiDir: fixture.uiDir,
    });
    assert.equal(second.status, "handoff-deferred");

    const baseB = second.daemon.server.address()?.url;
    assert.ok(baseB);
    assert.equal(
      await upgradeStatus(wsUrl(baseB, "/api/events")),
      401,
      "the handoff daemon still authenticates upgrades locally",
    );
    const tasks = await json(
      await fetch(`${baseB}/api/tasks?conversation_id=c-1`, {
        headers: { Authorization: "Bearer sidecar-token" },
      }),
    );
    assert.equal(tasks.total, 1);
    assert.equal((tasks.tasks as Dict[])[0].job_id, "job-active");

    const events = await connectEvents(
      wsUrl(baseB, "/api/events?token=sidecar-token&conversation_id=c-1"),
    );
    first.daemon.server.eventBus.publish({
      type: "task",
      conversation_id: "c-1",
      project_root: "/tmp/project",
      data: { ping: true },
    });
    const frame = await events.next((event) => event.type === "task");
    assert.equal(typeof frame.id, "number");
    assert.deepEqual({ type: frame.type, data: frame.data }, {
      type: "task",
      data: { ping: true },
    });
    await events.close();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (first.daemon.server.eventBus.subscriberCount === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(first.daemon.server.eventBus.subscriberCount, 0);
  } finally {
    if (second?.status === "started" || second?.status === "handoff-deferred") {
      await second.daemon.close();
    }
    if (first?.status === "started") await first.daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff upgrade relays a chunked non-101 response with clean framing", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(500, {
      "Content-Type": "text/plain; charset=utf-8",
      "Transfer-Encoding": "chunked",
    });
    res.write("chunk-one");
    setTimeout(() => res.end("chunk-two"), 5);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address !== null && typeof address !== "string");
  const local = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "local-token",
    handoff: {
      pid: process.pid,
      port: address.port,
      token: "upstream-token",
      mode: "standalone",
      version: "0.3.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    },
    proxyTimeoutMs: 1_000,
  });
  const bound = await local.start(0);
  try {
    const relayed = await rejectedUpgrade(
      wsUrl(bound.url, "/api/events?token=local-token"),
    );
    assert.equal(relayed.status, 500);
    assert.equal(relayed.body, "chunk-onechunk-two");
    assert.equal(relayed.headers["transfer-encoding"], undefined);
    assert.equal(
      relayed.headers["content-length"],
      String(Buffer.byteLength("chunk-onechunk-two")),
    );
  } finally {
    await local.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("an aborted handoff upgrade handshake neither crashes nor leaks the daemon", async () => {
  const upstream = http.createServer((_req, _res) => {
    // Intentionally never answers the upgrade handshake.
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address !== null && typeof address !== "string");
  const local = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "local-token",
    handoff: {
      pid: process.pid,
      port: address.port,
      token: "upstream-token",
      mode: "standalone",
      version: "0.3.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    },
    proxyTimeoutMs: 5_000,
  });
  const bound = await local.start(0);
  const port = Number(new URL(bound.url).port);
  try {
    const raw = net.connect(port, "127.0.0.1");
    raw.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      raw.once("connect", resolve);
      raw.once("error", reject);
    });
    raw.write(
      "GET /api/events?token=local-token HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        "Connection: Upgrade\r\n" +
        "Upgrade: websocket\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    raw.destroy(new Error("client abort"));

    const started = Date.now();
    await local.stop();
    assert.ok(Date.now() - started < 1_000, "aborted proxy sockets must not block stop");
  } finally {
    await local.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("stopping a handoff daemon disconnects live proxied WebSocket clients", async () => {
  const dir = tmp("brawn-handoff-stop-");
  let first: Awaited<ReturnType<typeof startDaemon>> | null = null;
  let second: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    seedRunningJob(dir);
    first = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "primary-token",
      env: {},
      adapter: new GenericHostAdapter(),
      uiDir: fixture.uiDir,
    });
    assert.equal(first.status, "started");
    if (first.status !== "started") return;

    const portB = await freePort();
    assert.notEqual(portB, first.daemon.meta?.port ?? 0);
    second = await startDaemon({
      dataDir: dir,
      mode: "sidecar",
      port: portB,
      token: "sidecar-token",
      env: {},
      adapter: new GenericHostAdapter(),
      uiDir: fixture.uiDir,
    });
    assert.equal(second.status, "handoff-deferred");
    if (second.status !== "handoff-deferred") return;

    const baseB = second.daemon.server.address()?.url;
    assert.ok(baseB);
    const client = await connectEvents(
      wsUrl(baseB, "/api/events?token=sidecar-token"),
    );
    await client.next((frame) => frame.type === "connected");

    const started = Date.now();
    await second.daemon.close();
    assert.ok(Date.now() - started < 1_000, "handoff stop must destroy proxied upgrades");
    const closed = await client.closed;
    assert.ok(closed.code === 1001 || closed.code === 1006, `close code ${closed.code}`);

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (first.daemon.server.eventBus.subscriberCount === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(first.daemon.server.eventBus.subscriberCount, 0);
  } finally {
    if (second?.status === "started" || second?.status === "handoff-deferred") {
      await second.daemon.close();
    }
    if (first?.status === "started") await first.daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff proxy returns 504 when the upstream never answers", async () => {
  const upstream = http.createServer(() => {
    // Intentionally never responds.
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address !== null && typeof address !== "string");
  const local = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "sidecar",
    token: "timeout-token",
    handoff: {
      pid: process.pid,
      port: address.port,
      token: "upstream-token",
      mode: "standalone",
      version: "0.3.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    },
    proxyTimeoutMs: 60,
  });
  const bound = await local.start(0);
  try {
    const api = await fetch(`${bound.url}/api/tasks`, {
      headers: { Authorization: "Bearer timeout-token" },
    });
    assert.equal(api.status, 504);
    assert.equal((await json(api)).ok, false);

    const events = await fetch(`${bound.url}/api/events?token=timeout-token`);
    assert.equal(events.status, 504);
    assert.equal(
      await upgradeStatus(wsUrl(bound.url, "/api/events?token=timeout-token")),
      504,
    );
  } finally {
    await local.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("force shutdown cancels active jobs before closing", async () => {
  const tasks: Dict[] = [
    {
      job_id: "job-force",
      status: "running",
      origin_conversation_id: "c-force",
      project_root: "/tmp/project",
      created_at: 1,
    },
  ];
  const actions: string[] = [];
  const manager = {
    stateDir: fixture.dir,
    pluginRoot: fixture.dir,
    now: () => 1_700_000_000,
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    reconcileLiveness: (meta: Dict) => meta,
    manageJob: (action: string, jobId: string | null) => {
      actions.push(`${action}:${jobId ?? ""}`);
      if (action === "cancel") {
        const task = tasks.find((entry) => entry.job_id === jobId);
        if (task) task.status = "canceled";
      }
      return { job_id: jobId, action };
    },
    getSettings: () => ({}),
    updateSettings: (patch: Dict) => patch,
    appJobAction: () => ({ ok: true }),
    environment: () => ({}),
  } as unknown as JobManager;
  const local = createDaemonServer({
    manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "force-token",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  try {
    const response = await fetch(`${bound.url}/api/daemon/shutdown`, {
      method: "POST",
      headers: { Authorization: "Bearer force-token", "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(response.status, 200);
    const body = await json(response);
    assert.deepEqual(body.canceled_jobs, ["job-force"]);
    assert.deepEqual(actions, ["cancel:job-force"]);
    for (let attempt = 0; attempt < 50 && local.address() !== null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(local.address(), null);
  } finally {
    await local.stop();
  }
});

test("shutdown reconciles stale running records before counting active jobs", async () => {
  const tasks: Dict[] = [
    {
      job_id: "job-stale",
      status: "running",
      origin_conversation_id: "c-stale",
      project_root: "/tmp/project",
      created_at: 1,
    },
  ];
  const actions: string[] = [];
  const manager = {
    stateDir: fixture.dir,
    pluginRoot: fixture.dir,
    now: () => 1_700_000_000,
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    reconcileLiveness: (meta: Dict) => ({ ...meta, status: "interrupted" }),
    manageJob: (action: string, jobId: string | null) => {
      actions.push(`${action}:${jobId ?? ""}`);
      return { job_id: jobId, action };
    },
    getSettings: () => ({}),
    updateSettings: (patch: Dict) => patch,
    appJobAction: () => ({ ok: true }),
    environment: () => ({}),
  } as unknown as JobManager;
  const local = createDaemonServer({
    manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "reconcile-token",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  try {
    const response = await fetch(`${bound.url}/api/daemon/shutdown`, {
      method: "POST",
      headers: {
        Authorization: "Bearer reconcile-token",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(actions, []);
    for (let attempt = 0; attempt < 50 && local.address() !== null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(local.address(), null);
  } finally {
    await local.stop();
  }
});

test("POST /api/actions/session-mode validates and toggles per-session orchestration", async () => {
  const missingConv = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(missingConv.status, 400);

  const badEnabled = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      conversation_id: "11111111-2222-4333-8444-555555555555",
      enabled: "yes",
    }),
  });
  assert.equal(badEnabled.status, 400);

  const cid = "11111111-2222-4333-8444-555555555555";
  const enableRes = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: cid, enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const enableBody = await json(enableRes);
  assert.equal(enableBody.ok, true);
  assert.equal(enableBody.orchestration_enabled, true);
  assert.equal(enableBody.orchestration_explicit, true);

  const pauseRes = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: cid, enabled: false }),
  });
  assert.equal(pauseRes.status, 200);
  const pauseBody = await json(pauseRes);
  assert.equal(pauseBody.orchestration_enabled, false);
  assert.equal(pauseBody.orchestration_explicit, false);
});

test("session-mode pause reports active job counts and re-enable un-holds only paused items", async () => {
  const cid = "22222222-3333-4444-8555-666666666666";
  const baselineTasks = fixture.tasks.length;
  const seed = (id: string, holdReason: "orchestration_paused" | "user_held") => {
    addPendingCompletion(fixture.dir, {
      id,
      job_id: id,
      conversation_id: cid,
      batch_id: "batch-mode",
      task_title: id,
      status: "completed",
      summary: "done",
      message: `[Brawn] ${id} done`,
      created_at: 1_700_000_000,
      wake_deferred_at: 1_700_000_010,
      wake_deferred_reason:
        holdReason === "orchestration_paused" ? "orchestration_paused" : "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: true,
      hold_reason: holdReason,
      auto_return_at: null,
    });
  };
  seed("pending-paused", "orchestration_paused");
  seed("pending-user", "user_held");
  fixture.tasks.push({
    job_id: "session-running",
    status: "running",
    origin_conversation_id: cid,
    project_root: "/tmp/session-project",
    created_at: 1_700_000_000,
  });
  fixture.tasks.push({
    job_id: "session-worktree",
    status: "running",
    origin_conversation_id: cid,
    project_root: "/tmp/session-project",
    effective_cwd: "/tmp/session-project/.worktrees/session-worktree",
    worktree: { branch: "brawn/session-worktree" },
    created_at: 1_700_000_000,
  });

  const pauseRes = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: cid, enabled: false }),
  });
  assert.equal(pauseRes.status, 200);
  const pauseBody = await json(pauseRes);
  assert.equal(pauseBody.active_jobs_count, 2);
  assert.equal(pauseBody.active_same_cwd_count, 1);

  const afterPause = readPendingCompletions(fixture.dir).filter(
    (item) => item.conversation_id === cid,
  );
  assert.equal(afterPause.find((item) => item.id === "pending-user")?.hold_reason, "user_held");

  const enableRes = await fetch(`${fixture.base}/api/actions/session-mode`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: cid, enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const afterEnable = readPendingCompletions(fixture.dir).filter(
    (item) => item.conversation_id === cid,
  );
  const paused = afterEnable.find((item) => item.id === "pending-paused");
  const userHeld = afterEnable.find((item) => item.id === "pending-user");
  assert.equal(paused?.hold_manual, false);
  assert.equal(paused?.hold_reason, null);
  assert.equal(userHeld?.hold_manual, true);
  assert.equal(userHeld?.hold_reason, "user_held");
  fixture.tasks.length = baselineTasks;
});

test("POST /api/actions/session-mode rejects activation with 400 no_enabled_agents and POST /api/settings pauses active sessions", async () => {
  const cid = "33333333-4444-4555-8666-777777777777";
  const prevDisabled = fixture.settings.disabled_executors;
  try {
    // Enable session while agents are enabled.
    const enableOk = await fetch(`${fixture.base}/api/actions/session-mode`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ conversation_id: cid, enabled: true }),
    });
    assert.equal(enableOk.status, 200);
    assert.equal((await json(enableOk)).orchestration_enabled, true);

    // Disabling all available executors via POST /api/settings pauses active sessions.
    const disableAll = await fetch(`${fixture.base}/api/settings`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        settings: { disabled_executors: ["dsh", "claude", "codex", "agy"] },
      }),
    });
    assert.equal(disableAll.status, 200);

    // Attempting to re-enable session-mode with 0 usable agents returns 400 no_enabled_agents.
    const blocked = await fetch(`${fixture.base}/api/actions/session-mode`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ conversation_id: cid, enabled: true }),
    });
    assert.equal(blocked.status, 400);
    const blockedBody = await json(blocked);
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.error, "no_enabled_agents");
    assert.equal(typeof blockedBody.message, "string");
  } finally {
    fixture.settings.disabled_executors = prevDisabled ?? [];
  }
});

test("cockpit only forwards ls_rpc brain verdict to rpcBrainActive, ignoring stale hook entries", async () => {
  const seenOptions: Dict[] = [];
  const server = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: {
      ...fixture.adapter,
      getBrainState: async (conversationId) => ({
        conversation_id: conversationId,
        brain_active: false,
        source: conversationId === "conv-rpc" ? "ls_rpc" : "hook",
        reason: conversationId === "conv-rpc" ? "RUN_STATE_IDLE" : "brain_idle",
        updated_at: new Date().toISOString(),
      }),
    },
    mode: "standalone",
    token: "rpc-gate-token",
    cockpitStateBuilder: (options) => {
      seenOptions.push({ ...options });
      return { priority_state: "calm", brain: { state: "working" } };
    },
  });
  const bound = await server.start(0);
  try {
    await fetch(`${bound.url}/api/state/cockpit?conversation_id=conv-hook`, {
      headers: { Authorization: "Bearer rpc-gate-token" },
    });
    await fetch(`${bound.url}/api/state/cockpit?conversation_id=conv-rpc`, {
      headers: { Authorization: "Bearer rpc-gate-token" },
    });
    assert.equal(seenOptions[0]?.rpcBrainActive, null);
    assert.equal(seenOptions[1]?.rpcBrainActive, false);
  } finally {
    await server.stop();
  }
});

test("POST /api/tasks/:id/open-native enforces auth, status 409, session_id 400, and safe launch", async () => {
  const launchCalls: Dict[] = [];
  const server = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "open-native-token",
    nativeOpenLauncher: (req) => {
      launchCalls.push({ ...req });
      return true;
    },
  });
  const bound = await server.start(0);
  const baselineTasks = fixture.tasks.length;
  fixture.tasks.push(
    {
      job_id: "job-open-active",
      status: "running",
      executor: "claude",
      session_id: "claude-sess-active",
      project_root: "/tmp/project-a",
    },
    {
      job_id: "job-no-session",
      status: "completed",
      executor: "claude",
      session_id: "",
      project_root: "/tmp/project-a",
    },
    {
      job_id: "job-open-ok",
      status: "completed",
      executor: "claude",
      session_id: "claude-sess-99",
      project_root: "/tmp/project-a",
    },
  );
  try {
    const unauth = await fetch(`${bound.url}/api/tasks/job-open-ok/open-native`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "command" }),
    });
    assert.equal(unauth.status, 401);

    const active = await fetch(`${bound.url}/api/tasks/job-open-active/open-native`, {
      method: "POST",
      headers: {
        Authorization: "Bearer open-native-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "command" }),
    });
    assert.equal(active.status, 409);

    const noSession = await fetch(`${bound.url}/api/tasks/job-no-session/open-native`, {
      method: "POST",
      headers: {
        Authorization: "Bearer open-native-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "command" }),
    });
    assert.equal(noSession.status, 400);

    const commandRes = await fetch(`${bound.url}/api/tasks/job-open-ok/open-native`, {
      method: "POST",
      headers: {
        Authorization: "Bearer open-native-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "command" }),
    });
    assert.equal(commandRes.status, 200);
    const commandBody = await json(commandRes);
    assert.equal(commandBody.ok, true);
    assert.equal(commandBody.launched, false);
    assert.equal(commandBody.mode, "command");
    assert.equal(commandBody.executor, "claude");
    assert.equal(commandBody.session_id, "claude-sess-99");
    assert.match(String(commandBody.command), /--resume claude-sess-99$/);
    assert.equal(launchCalls.length, 0);

    const openRes = await fetch(`${bound.url}/api/tasks/job-open-ok/open-native`, {
      method: "POST",
      headers: {
        Authorization: "Bearer open-native-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "open" }),
    });
    assert.equal(openRes.status, 200);
    const openBody = await json(openRes);
    assert.equal(openBody.ok, true);
    assert.equal(openBody.mode, "open");
    if (process.platform === "darwin") {
      assert.equal(openBody.launched, true);
      assert.equal(launchCalls.length, 1);
    }
  } finally {
    fixture.tasks.length = baselineTasks;
    await server.stop();
  }
});

test("POST /api/actions/onboarding-dismiss marks onboarding dismissed and validates kind", async () => {
  openStateDb(fixture.dir)?.prepare("DELETE FROM kv_store WHERE key = ?").run("onboarding");

  const bad = await fetch(`${fixture.base}/api/actions/onboarding-dismiss`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ kind: "invalid" }),
  });
  assert.equal(bad.status, 400);

  const dismissOnboarding = await fetch(`${fixture.base}/api/actions/onboarding-dismiss`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
  assert.equal(dismissOnboarding.status, 200);
  const onboardingBody = await json(dismissOnboarding);
  assert.equal(onboardingBody.ok, true);
  assert.equal(onboardingBody.kind, "onboarding");
  assert.ok(readOnboardingState(fixture.dir).completed_at !== null);
});

test("POST /api/tasks and POST /api/tasks/:id/resume map expected domain errors to 400 and keep unexpected errors 500", async () => {
  const dir = tmp("brawn-domain-err-");
  const projectDir = path.join(dir, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const realManager = new JobManager(path.join(dir, "state"), {
    pluginRoot: dir,
    env: {},
    probeCapabilities: () => ({
      dsh: false,
      claude: false,
      codex: false,
      agy: false,
      agentapi: false,
    }),
  });
  const local = createDaemonServer({
    manager: realManager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "domain-err-token",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  const headers = {
    Authorization: "Bearer domain-err-token",
    "Content-Type": "application/json",
  };
  try {
    // 0 available agents on POST /api/tasks -> HTTP 400 with readable message (never 500).
    const noAgentsRes = await fetch(`${bound.url}/api/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "do work", cwd: projectDir }),
    });
    assert.equal(noAgentsRes.status, 400);
    const noAgentsBody = await json(noAgentsRes);
    assert.equal(noAgentsBody.ok, false);
    assert.match(
      String(noAgentsBody.error),
      /none of the supported executor CLIs were found/i,
    );
    assert.notEqual(noAgentsBody.error, "internal daemon error");

    // Invalid executor / role / missing cwd on POST /api/tasks -> HTTP 400 with readable message.
    const badRoleRes = await fetch(`${bound.url}/api/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "do work",
        cwd: projectDir,
        executor: "codex",
        role: "not-a-role",
      }),
    });
    assert.equal(badRoleRes.status, 400);
    assert.match(String((await json(badRoleRes)).error), /Invalid role/i);

    const missingCwdRes = await fetch(`${bound.url}/api/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "do work",
        cwd: path.join(dir, "does-not-exist"),
        executor: "codex",
      }),
    });
    assert.equal(missingCwdRes.status, 400);
    assert.match(String((await json(missingCwdRes)).error), /cwd does not exist/i);

    // Disabled executor on POST /api/tasks/:id/resume -> HTTP 400 with readable message.
    realManager.updateSettings({ disabled_executors: ["codex"] });
    upsertJobMeta(realManager.stateDir, "codex-010203-abcdef", {
      job_id: "codex-010203-abcdef",
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      session_id: "sess-1",
      effective_cwd: projectDir,
      project_root: projectDir,
      origin_conversation_id: "c-domain",
    });
    const resumeDisabledRes = await fetch(
      `${bound.url}/api/tasks/codex-010203-abcdef/resume`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "continue", conversation_id: "c-domain" }),
      },
    );
    assert.equal(resumeDisabledRes.status, 400);
    const resumeDisabledBody = await json(resumeDisabledRes);
    assert.equal(resumeDisabledBody.ok, false);
    assert.match(
      String(resumeDisabledBody.error),
      /executor 'codex' is disabled in Brawn Settings/i,
    );

    // Unexpected internal crashes remain HTTP 500 without leaking internal details.
    const originalDispatch = realManager.dispatchTask.bind(realManager);
    (
      realManager as unknown as { dispatchTask: () => Promise<never> }
    ).dispatchTask = async () => {
      throw new TypeError("unexpected internal null dereference");
    };
    try {
      const crashRes = await fetch(`${bound.url}/api/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "crash", cwd: projectDir }),
      });
      assert.equal(crashRes.status, 500);
      assert.deepEqual(await json(crashRes), {
        ok: false,
        error: "internal daemon error",
      });
    } finally {
      realManager.dispatchTask = originalDispatch;
    }
  } finally {
    await local.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/benchmark requires auth and returns benchmark envelope", async () => {
  const unauth = await fetch(`${fixture.base}/api/benchmark`);
  assert.equal(unauth.status, 401);

  const dir = tmp("brawn-benchmark-");
  const realManager = new JobManager(path.join(dir, "state"), { env: {} });
  const local = createDaemonServer({
    manager: realManager,
    monitor: fixture.monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "benchmark-token",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  try {
    const health = await fetch(`${bound.url}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = await json(health);
    assert.equal(healthBody.ok, true);
    assert.deepEqual(healthBody.host_capabilities, {
      supportsSidecar: false,
      supportsNativeWake: false,
      supportsContextTelemetry: false,
      supportsSidebarTitle: false,
      supportsHookInjection: false,
    });

    const res = await fetch(
      `${bound.url}/api/benchmark?project_root=${encodeURIComponent(dir)}&since_days=7`,
      { headers: { Authorization: "Bearer benchmark-token" } },
    );
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.ok(body.totals);
    assert.ok(Array.isArray(body.strategies));
    assert.ok(Array.isArray(body.granularity_curve));
  } finally {
    await local.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("static UI and preload responses include X-Content-Type-Options: nosniff", async () => {
  const rootRes = await fetch(`${fixture.base}/`);
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get("x-content-type-options"), "nosniff");

  const assetRes = await fetch(`${fixture.base}/assets/app.js`);
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");

  const preloadRes = await fetch(`${fixture.base}/preload.js`);
  assert.equal(preloadRes.status, 200);
  assert.equal(preloadRes.headers.get("x-content-type-options"), "nosniff");
});

test("POST /api/tasks broadcasts resolved superseded tasks over WebSocket", async () => {
  const dir = tmp("brawn-superseded-ws-");
  const projectDir = path.join(dir, "proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const realManager = new JobManager(path.join(dir, "state"), {
    env: {},
    buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
  });
  // Seed a failed task that the new dispatch will supersede.
  realManager.saveMeta({
    job_id: "failed-old-1",
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "failed",
    created_at: 1_700_000_000,
    finished_at: 1_700_000_010,
    exit_code: 1,
    original_cwd: projectDir,
    effective_cwd: projectDir,
    project_root: projectDir,
    origin_conversation_id: "conv-sup-1",
  });
  const local = createDaemonServer({
    manager: realManager,
    monitor: fixture.monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "superseded-token",
    uiDir: fixture.uiDir,
  });
  const bound = await local.start(0);
  const client = await connectEvents(wsUrl(bound.url, "/api/events"), {
    Authorization: "Bearer superseded-token",
  });
  try {
    const res = await fetch(`${bound.url}/api/tasks`, {
      method: "POST",
      headers: {
        Authorization: "Bearer superseded-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        executor: "codex",
        prompt: "Retry with fix",
        cwd: projectDir,
        conversation_id: "conv-sup-1",
        supersedes: ["failed-old-1"],
      }),
    });
    assert.equal(res.status, 201);
    const body = await json(res);
    assert.equal(body.ok, true);
    const supersededFrame = await client.next(
      (frame) =>
        frame.type === "task" &&
        (frame.data as Dict | undefined)?.job_id === "failed-old-1",
    );
    const supersededData = supersededFrame.data as Dict;
    assert.equal(supersededData.job_id, "failed-old-1");
    assert.equal((supersededData.resolution as Dict | undefined)?.kind, "superseded");
    await realManager.waitOrPoll([String(body.job_id)], 5, 25);
  } finally {
    await client.close();
    await local.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("router preserves 204, 404, and automatic 405 status codes across routes", async () => {
  const favicon = await fetch(`${fixture.base}/favicon.ico`);
  assert.equal(favicon.status, 204);

  const healthWrongMethod = await fetch(`${fixture.base}/api/health`, { method: "POST" });
  assert.equal(healthWrongMethod.status, 405);

  const tasksWrongMethod = await fetch(`${fixture.base}/api/tasks`, {
    method: "DELETE",
    headers: auth(),
  });
  assert.equal(tasksWrongMethod.status, 405);

  const taskActionWrongMethod = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "GET",
    headers: auth(),
  });
  assert.equal(taskActionWrongMethod.status, 405);

  const sidecarWrongMethod = await fetch(`${fixture.base}/_sidecar/send-message`, {
    method: "GET",
    headers: { "X-Sidecar-Token": "sidecar-secret" },
  });
  assert.equal(sidecarWrongMethod.status, 405);

  const unknownApiUnauth = await fetch(`${fixture.base}/api/does-not-exist`);
  assert.equal(unknownApiUnauth.status, 401);

  const unknownApi = await fetch(`${fixture.base}/api/does-not-exist`, { headers: auth() });
  assert.equal(unknownApi.status, 404);

  const unknownPublic = await fetch(`${fixture.base}/does-not-exist`);
  assert.equal(unknownPublic.status, 404);
});

test("graceful shutdown refuses active jobs and closes when idle", async () => {
  const blocked = await fetch(`${fixture.base}/api/daemon/shutdown`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({ force: false }),
  });
  assert.equal(blocked.status, 409);
  assert.equal((await json(blocked)).active_jobs, 1);

  for (const task of fixture.tasks) task.status = "completed";
  const allowed = await fetch(`${fixture.base}/api/daemon/shutdown`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: "{}",
  });
  assert.equal(allowed.status, 200);
  assert.equal((await json(allowed)).ok, true);
  for (let attempt = 0; attempt < 50 && fixture.server.address() !== null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fixture.server.address(), null);
});

test("pickBody and pickString fall through on explicit null like ??", () => {
  assert.equal(pickBody({ conversation_id: null, conversationId: "conv-1" }, "conversation_id", "conversationId"), "conv-1");
  assert.equal(pickBody({ timeout_sec: 0, timeoutSec: 60 }, "timeout_sec", "timeoutSec"), 0);
  assert.equal(pickString({ project_root: null, projectRoot: "/tmp/proj" }, "project_root", "projectRoot"), "/tmp/proj");
  assert.throws(
    () =>
      assertMutationScope(
        { origin_conversation_id: "conv-owner", project_root: "/tmp/owner" },
        { conversation_id: null, origin_conversation_id: "conv-other" },
      ),
    /different conversation/,
  );
  assert.throws(
    () =>
      assertMutationScope(
        { origin_conversation_id: "conv-owner", project_root: "/tmp/owner" },
        { project_root: null, projectRoot: "/tmp/other" },
      ),
    /different project/,
  );
});

test("startDaemon stamps build_id into daemon.json and /api/health when embedded build info is present", async () => {
  const dir = tmp("brawn-build-id-");
  const globalStore = globalThis as Record<string, unknown>;
  const previousBuildInfo = globalStore.__BRAWN_BUILD_INFO__;
  const testBuildId = "0.5.3+abc1234.1700000555";
  globalStore.__BRAWN_BUILD_INFO__ = {
    version: "0.5.3",
    git_sha: "abc1234",
    built_at: "2026-12-30T00:00:00.000Z",
    build_id: testBuildId,
  };
  let started: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    started = await startDaemon({
      dataDir: dir,
      port: 0,
      mode: "standalone",
      adapter: new GenericHostAdapter(),
      uiDir: fixture.uiDir,
      env: { BRAWN_NOTIFIER_DISABLE: "1" },
    });
    assert.equal(started.status, "started");
    assert.equal(started.daemon.meta?.build_id, testBuildId);

    const onDisk = readDaemonMetadata(dir);
    assert.equal(onDisk?.build_id, testBuildId);

    const bound = started.daemon.server.address();
    assert.ok(bound !== null);
    const healthRes = await fetch(`${bound.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await json(healthRes);
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.build_id, testBuildId);
  } finally {
    if (started && "daemon" in started) {
      await started.daemon.close();
    }
    if (previousBuildInfo === undefined) {
      delete globalStore.__BRAWN_BUILD_INFO__;
    } else {
      globalStore.__BRAWN_BUILD_INFO__ = previousBuildInfo;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/daemon/shutdown with drain_when_idle waits for active jobs, resets on new jobs during settle, respects un-held wakes, and invokes onShutdown", async () => {
  const dir = tmp("brawn-self-drain-");
  const tasks: Dict[] = [
    {
      job_id: "drain-job-1",
      status: "running",
      origin_conversation_id: "conv-drain",
      project_root: "/tmp/project",
      created_at: 100,
    },
  ];
  const manager = {
    stateDir: dir,
    pluginRoot: dir,
    now: () => 1_700_000_000,
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    getSettings: () => ({}),
    updateSettings: (patch: Dict) => patch,
    appJobAction: () => ({ ok: true }),
    environment: () => ({}),
  } as unknown as JobManager;

  let shutdownCalls = 0;
  const local = createDaemonServer({
    manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "drain-secret",
    uiDir: fixture.uiDir,
    drainPollMs: 15,
    drainIdleSettleMs: 70,
    drainMaxWakeWaitMs: 600,
    onShutdown: () => {
      shutdownCalls += 1;
    },
  });
  const bound = await local.start(0);
  const headers = {
    Authorization: "Bearer drain-secret",
    "Content-Type": "application/json",
  };
  try {
    const initialHealth = await json(await fetch(`${bound.url}/api/health`));
    assert.equal(initialHealth.draining, undefined);

    // Without drain_when_idle, 409 does not arm draining.
    const rawBlocked = await fetch(`${bound.url}/api/daemon/shutdown`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: false }),
    });
    assert.equal(rawBlocked.status, 409);
    const rawBody = await json(rawBlocked);
    assert.equal(rawBody.active_jobs, 1);
    assert.equal(rawBody.draining, undefined);
    assert.equal((await json(await fetch(`${bound.url}/api/health`))).draining, undefined);

    // Arm self-drain while active job is running.
    const armed = await fetch(`${bound.url}/api/daemon/shutdown`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: false, drain_when_idle: true }),
    });
    assert.equal(armed.status, 409);
    assert.deepEqual(await json(armed), {
      ok: false,
      error: "active jobs are still running",
      active_jobs: 1,
      draining: true,
    });
    const drainingHealth = await json(await fetch(`${bound.url}/api/health`));
    assert.equal(drainingHealth.draining, true);

    // Stays alive while active job runs.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(shutdownCalls, 0);
    assert.notEqual(local.address(), null);

    // Complete job 1, then start job 2 mid-settle: settle timer must reset and never kill job 2.
    tasks[0]!.status = "completed";
    await new Promise((resolve) => setTimeout(resolve, 35));
    tasks.push({
      job_id: "drain-job-2",
      status: "running",
      origin_conversation_id: "conv-drain",
      project_root: "/tmp/project",
      created_at: 200,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(shutdownCalls, 0, "new job arriving during settle must cancel pending shutdown");
    assert.notEqual(local.address(), null);

    // Queue an un-held pending completion (wake in progress) and a manually held one; finish job 2.
    addPendingCompletion(dir, {
      id: "drain-job-2",
      job_id: "drain-job-2",
      conversation_id: "conv-drain",
      batch_id: null,
      task_title: "Second",
      status: "completed",
      summary: "done",
      message: "wake pending",
      created_at: 200,
      wake_deferred_at: 200,
      wake_deferred_reason: "grace",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: false,
    });
    addPendingCompletion(dir, {
      id: "drain-job-held",
      job_id: "drain-job-held",
      conversation_id: "conv-drain",
      batch_id: null,
      task_title: "Held",
      status: "completed",
      summary: "held",
      message: "held manually",
      created_at: 150,
      wake_deferred_at: 150,
      wake_deferred_reason: "user_held",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: true,
      hold_reason: "user_held",
    });
    tasks[1]!.status = "completed";

    // Must wait past drainIdleSettleMs while un-held wake is still pending.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(shutdownCalls, 0, "un-held pending wake must delay self-drain");
    assert.notEqual(local.address(), null);

    // Confirming the un-held wake (while leaving the manually held item) lets self-drain settle and fire.
    confirmPendingCompletions(dir, {
      conversationId: "conv-drain",
      id: "drain-job-2",
      confirmedBy: "reported",
    });
    const deadline = Date.now() + 1_500;
    while ((shutdownCalls === 0 || local.address() !== null) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(shutdownCalls, 1);
    assert.equal(local.address(), null);
  } finally {
    await local.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server.stop() clears an armed idle drain timer so stopped servers never fire late onShutdown", async () => {
  const dir = tmp("brawn-drain-stop-");
  const tasks: Dict[] = [
    {
      job_id: "drain-stop-job",
      status: "running",
      origin_conversation_id: "conv-stop",
      project_root: "/tmp/project",
      created_at: 100,
    },
  ];
  const manager = {
    stateDir: dir,
    pluginRoot: dir,
    now: () => 1_700_000_000,
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    getSettings: () => ({}),
    updateSettings: (patch: Dict) => patch,
    appJobAction: () => ({ ok: true }),
    environment: () => ({}),
  } as unknown as JobManager;

  let shutdownCalls = 0;
  const local = createDaemonServer({
    manager,
    monitor: fixture.monitor,
    adapter: fixture.adapter,
    mode: "standalone",
    token: "drain-stop-secret",
    uiDir: fixture.uiDir,
    drainPollMs: 15,
    drainIdleSettleMs: 30,
    drainMaxWakeWaitMs: 200,
    onShutdown: () => {
      shutdownCalls += 1;
    },
  });
  const bound = await local.start(0);
  try {
    const armed = await fetch(`${bound.url}/api/daemon/shutdown`, {
      method: "POST",
      headers: {
        Authorization: "Bearer drain-stop-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ force: false, drain_when_idle: true }),
    });
    assert.equal(armed.status, 409);
    assert.equal((await json(armed)).draining, true);

    // Ensure holding a pending completion works cleanly when server stops before drain completes.
    addPendingCompletion(dir, {
      id: "drain-stop-pending",
      job_id: "drain-stop-pending",
      conversation_id: "conv-stop",
      batch_id: null,
      task_title: "Stop",
      status: "completed",
      summary: "done",
      message: "msg",
      created_at: 100,
      wake_deferred_at: 100,
      wake_deferred_reason: "grace",
      confirmed_at: null,
      confirmed_by: null,
    });
    holdPendingCompletions(dir, { conversationId: "conv-stop", id: "drain-stop-pending" });

    await local.stop();
    tasks[0]!.status = "completed";
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(shutdownCalls, 0);
  } finally {
    await local.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
