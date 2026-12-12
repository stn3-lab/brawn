import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import type { HostAdapter, HostHookEvent } from "../adapters/types";
import type { ContextMonitor } from "../cockpit/context_monitor";
import type { JobManager } from "../jobs/jobs";
import { startDaemon } from "./index";
import { createDaemonServer, type DaemonServer } from "./server";

type Dict = Record<string, unknown>;

interface Fixture {
  dir: string;
  uiDir: string;
  tasks: Dict[];
  settings: Dict;
  adapterCalls: Dict[];
  hookEvents: HostHookEvent[];
  managed: Array<{ action: string; jobId: string | null }>;
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  server: DaemonServer;
  base: string;
}

function tmp(prefix = "geminiron-daemon-srv-"): string {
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

interface FakeResponse {
  writes: string[];
  ended: boolean;
  statusCode: number;
  setHeader: ServerResponse["setHeader"];
  flushHeaders: ServerResponse["flushHeaders"];
  write: ServerResponse["write"];
  end: ServerResponse["end"];
  on: EventEmitter["on"];
}

class FakeRequest extends EventEmitter {
  headers: Record<string, string> = {};
  url = "/api/events";
  method = "GET";
}

function subscribe(
  server: DaemonServer,
  filter: { conversationId?: string; projectRoot?: string } = {},
): { req: FakeRequest; res: FakeResponse; chunks: () => string[] } {
  const req = new FakeRequest();
  const writes: string[] = [];
  const res = new EventEmitter() as unknown as FakeResponse;
  res.statusCode = 200;
  res.writes = writes;
  res.ended = false;
  res.setHeader = (() => res) as unknown as ServerResponse["setHeader"];
  res.flushHeaders = (() => {}) as unknown as ServerResponse["flushHeaders"];
  res.write = ((chunk: string) => {
    writes.push(String(chunk));
    return true;
  }) as unknown as ServerResponse["write"];
  res.end = (() => {
    res.ended = true;
    return res;
  }) as unknown as ServerResponse["end"];
  server.eventBus.subscribe(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    filter,
  );
  return { req, res, chunks: () => writes.slice() };
}

function eventData(chunks: string[]): Dict[] {
  return chunks
    .filter((chunk) => chunk.startsWith("id: "))
    .map((chunk) => {
      const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
      return JSON.parse(String(line).slice("data: ".length)) as Dict;
    });
}

async function buildFixture(): Promise<Fixture> {
  const dir = tmp();
  const uiDir = path.join(dir, "ui");
  fs.mkdirSync(path.join(uiDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(uiDir, "side-panel.html"), "<!doctype html><title>GeminIron</title>");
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
    language: "auto",
  };
  const adapterCalls: Dict[] = [];
  const hookEvents: HostHookEvent[] = [];
  const managed: Array<{ action: string; jobId: string | null }> = [];

  const manager = {
    stateDir: dir,
    jobsDir: path.join(dir, "jobs"),
    worktreesDir: path.join(dir, "worktrees"),
    pluginRoot: dir,
    appDataDir: dir,
    now: () => 1_700_000_000,
    environment: () => ({}),
    getDefaultExecutor: () => "dsh",
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    getTaskDetails: (jobId: string, options: Dict) => ({
      job_id: jobId,
      status: "running",
      options,
    }),
    dispatchTask: (options: Dict) => {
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
    resumeTask: (options: Dict) => ({
      job_id: options.jobId,
      status: "running",
      resumed: true,
    }),
    mergeWorktree: (jobId: string, cleanup: boolean) => ({
      job_id: jobId,
      merged: true,
      cleanup,
    }),
    manageJob: (action: string, jobId: string | null) => {
      managed.push({ action, jobId });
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

  const monitor = {
    trajectorySnapshot: (options: Dict) => ({
      surface: "trajectory",
      conversation_id: options.conversationId ?? null,
      turns: [],
      stats: { turns: 2, steps: 5, llm_ms: 10, tool_ms: 20 },
      executors: [],
    }),
    trajectoryStepDetail: (conversationId: string, stepIndex: number) =>
      stepIndex === 1 ? { conversation_id: conversationId, step_index: 1 } : null,
    trajectoryExecutorDetail: (jobId: string) =>
      jobId === "job-1" ? { job_id: jobId, stdout: "" } : null,
  } as unknown as ContextMonitor;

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
  const jobDir = path.join(dataDir, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    `${JSON.stringify({
      job_id: jobId,
      status: "running",
      origin_conversation_id: "c-1",
      project_root: "/tmp/project",
      created_at: Math.floor(Date.now() / 1000),
    })}
`,
  );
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

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
  controller: AbortController,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const result = await reader.read();
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
  }
  controller.abort();
  return text;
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
    { "X-GeminIron-Token": "daemon-secret" },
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

test("browser token bootstrap sets a cookie that authenticates later requests", async () => {
  const response = await fetch(
    `${fixture.base}/?token=daemon-secret&conversationId=c-1&batch_id=b-1`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/?conversationId=c-1&batch_id=b-1");
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /geminiron_session=daemon-secret; HttpOnly; SameSite=Strict; Path=\//);

  const authenticated = await fetch(`${fixture.base}/api/tasks`, {
    headers: { Cookie: "geminiron_session=daemon-secret" },
  });
  assert.equal(authenticated.status, 200);
});

test("cookie-authenticated mutations reject cross-site and non-JSON requests", async () => {
  const cookie = "geminiron_session=daemon-secret";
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
    /geminiron_session=daemon-secret; HttpOnly; SameSite=Strict; Path=\//,
  );
  const body = await json(response);
  assert.equal(body.ok, true);
  assert.equal(body.mode, "standalone");
});

test("serves the UI, static assets, standalone preload shim, and blocks traversal", async () => {
  const page = await fetch(`${fixture.base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /GeminIron/);

  const asset = await fetch(`${fixture.base}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  assert.match(await asset.text(), /console\.log/);

  const preload = await fetch(`${fixture.base}/preload.js`);
  assert.equal(preload.status, 200);
  assert.match(await preload.text(), /__GEMINIRON_DAEMON__/);
  assert.match(await (await fetch(`${fixture.base}/preload.js`)).text(), /standalone/);

  const traversal = await fetch(`${fixture.base}/assets/%2e%2e%2fsecret.txt`);
  assert.ok(traversal.status === 403 || traversal.status === 404);
});

test("lists and filters tasks and exposes details", async () => {
  const all = await json(await fetch(`${fixture.base}/api/tasks`, { headers: auth() }));
  assert.equal(all.ok, true);
  assert.equal(all.total, 2);
  assert.equal((all.tasks as Dict[]).length, 2);
  assert.deepEqual(all.jobs, all.tasks);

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

  const missing = await fetch(`${fixture.base}/api/tasks/nope`, { headers: auth() });
  assert.equal(missing.status, 404);
});

test("dispatches tasks and publishes task SSE events", async () => {
  const subscription = subscribe(fixture.server);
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

  const events = eventData(subscription.chunks());
  const taskEvent = events.find((event) => event.type === "task");
  assert.ok(taskEvent, JSON.stringify(events));
  assert.equal((taskEvent.data as Dict).job_id, "job-new");
  assert.equal(taskEvent.conversation_id, "c-1");
  subscription.req.emit("close");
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
      body: JSON.stringify({ cleanup_worktree: true }),
    }),
  );
  assert.equal(cancel.status, "canceled");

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

  const invalidResume = await fetch(`${fixture.base}/api/tasks/job-1/resume`, {
    method: "POST",
    headers: auth({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
  assert.equal(invalidResume.status, 400);
});

test("cockpit, trajectory, step/executor detail, and stats payloads stay intact", async () => {
  const cockpit = await json(
    await fetch(`${fixture.base}/api/state/cockpit?conversation_id=c-1`, {
      headers: auth(),
    }),
  );
  assert.equal(cockpit.priority_state, "calm");
  assert.equal(cockpit.ok, true);
  assert.equal((cockpit.dashboard as Dict).summary !== undefined, true);

  const trajectory = await json(
    await fetch(`${fixture.base}/api/trajectory?conversation_id=c-1&limit=10`, {
      headers: auth(),
    }),
  );
  assert.equal(trajectory.surface, "trajectory");
  assert.deepEqual(trajectory.stats, {
    turns: 2,
    steps: 5,
    llm_ms: 10,
    tool_ms: 20,
  });

  const step = await json(
    await fetch(`${fixture.base}/api/trajectory/step?conversation_id=c-1&step_index=1`, {
      headers: auth(),
    }),
  );
  assert.equal(step.step_index, 1);
  assert.equal(
    (await fetch(`${fixture.base}/api/trajectory/step?conversation_id=c-1&step_index=9`, {
      headers: auth(),
    })).status,
    404,
  );

  const executor = await json(
    await fetch(`${fixture.base}/api/trajectory/executor?job_id=job-1`, { headers: auth() }),
  );
  assert.equal(executor.job_id, "job-1");

  const stats = await json(
    await fetch(`${fixture.base}/api/stats?conversation_id=c-1`, { headers: auth() }),
  );
  assert.equal(stats.turns, 2);
  assert.equal(stats.steps, 5);
});

test("settings read, write, and publish a settings event", async () => {
  const current = await json(
    await fetch(`${fixture.base}/api/settings`, { headers: auth() }),
  );
  assert.equal(current.default_executor, "dsh");

  const subscription = subscribe(fixture.server);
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
  const event = eventData(subscription.chunks()).find(
    (entry) => entry.type === "settings",
  );
  assert.ok(event);
  assert.equal((event.data as Dict).language, "zh");
  subscription.req.emit("close");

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
  const subscription = subscribe(fixture.server, { conversationId: "c-1" });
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

  const types = eventData(subscription.chunks()).map((entry) => entry.type);
  assert.ok(types.includes("brain"));
  assert.ok(types.includes("pending"));
  subscription.req.emit("close");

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
      /geminiron_session=sidecar-ui-secret; HttpOnly; SameSite=Strict; Path=\//,
    );
    assert.match(await page.text(), /GeminIron/);

    // The cookie attached to the 200 document authenticates the SSE stream.
    const state = await fetch(`${bound.url}/api/state/cockpit`, {
      headers: { Cookie: `geminiron_session=${sidecarToken}` },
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
      /geminiron_session=sidecar-ui-secret/,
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

test("deferred sidecar daemon proxies HTTP and SSE to the live standalone daemon", async () => {
  const dir = tmp("geminiron-handoff-integration-");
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
    const tasks = await json(
      await fetch(`${baseB}/api/tasks?conversation_id=c-1`, {
        headers: { Authorization: "Bearer sidecar-token" },
      }),
    );
    assert.equal(tasks.total, 1);
    assert.equal((tasks.tasks as Dict[])[0].job_id, "job-active");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    const sse = await fetch(`${baseB}/api/events?token=sidecar-token`, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.ok(sse.body);
    const reader = sse.body.getReader();
    first.daemon.server.eventBus.publish({
      type: "task",
      conversation_id: "c-1",
      project_root: "/tmp/project",
      data: { ping: true },
    });
    const streamed = await readSseUntil(reader, '"ping":true', controller);
    clearTimeout(timeout);
    assert.match(streamed, /event: task/);
    assert.match(streamed, /"ping":true/);

    for (let attempt = 0; attempt < 60; attempt += 1) {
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
    proxySseTimeoutMs: 60,
  });
  const bound = await local.start(0);
  try {
    const api = await fetch(`${bound.url}/api/tasks`, {
      headers: { Authorization: "Bearer timeout-token" },
    });
    assert.equal(api.status, 504);
    assert.equal((await json(api)).ok, false);

    const sse = await fetch(`${bound.url}/api/events?token=timeout-token`);
    assert.equal(sse.status, 504);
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
