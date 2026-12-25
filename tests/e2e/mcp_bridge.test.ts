import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { HostAdapter } from "../../src/adapters/types";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server";
import type { DaemonMetadata } from "../../src/daemon/types";
import { JobManager } from "../../src/jobs/manager";
import { closeStateDb } from "../../src/shared/state_db";
import { DaemonClient, type FetchLike } from "../../src/mcp/daemon_client";
import { createBrawnServer } from "../../src/mcp/server";
import { resolveConversationId, TOOL_NAMES } from "../../src/mcp/tools";

type Dict = Record<string, any>;

const EXPECTED_TOOLS = [
  "cancel_task",
  "dispatch_task",
  "inspect_task",
  "list_tasks",
  "merge_task",
  "resume_task",
];

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-bridge-"));
}

function metadata(port: number, token = "bridge-token"): DaemonMetadata {
  return {
    pid: process.pid,
    port,
    token,
    mode: "standalone",
    version: "0.2.0-beta",
    started_at: new Date().toISOString(),
    host_adapter: "test",
  };
}

/** Minimal manager surface used by the six Daemon routes. */
class FakeManager {
  readonly stateDir: string;
  readonly jobsDir: string;
  readonly worktreesDir: string;
  readonly appDataDir: string;
  readonly calls: Array<{ method: string; args: unknown }> = [];
  private readonly tasks = new Map<string, Dict>();

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.jobsDir = path.join(stateDir, "jobs");
    this.worktreesDir = path.join(stateDir, "worktrees");
    this.appDataDir = stateDir;
  }

  now(): number {
    return Date.now() / 1000;
  }

  environment(): Record<string, string | undefined> {
    return {};
  }

  loadAllMetas(): Dict[] {
    return [...this.tasks.values()];
  }

  dispatchTask(options: Dict): Dict {
    this.calls.push({ method: "dispatchTask", args: options });
    const jobId = `job-${this.tasks.size + 1}`;
    const task = {
      job_id: jobId,
      executor: options.executor ?? "dsh",
      role: options.role ?? "implementer",
      mode: options.mode ?? "workspace_write",
      status: "running",
      prompt: options.prompt,
      cwd: options.cwd,
      conversation_id: options.originConversationId,
      origin_conversation_id: options.originConversationId,
      project_root: options.cwd,
      created_at: this.now(),
    };
    this.tasks.set(jobId, task);
    return task;
  }

  resumeTask(options: Dict): Dict {
    this.calls.push({ method: "resumeTask", args: options });
    const task = this.tasks.get(options.jobId);
    assert.ok(task, `unknown task ${options.jobId}`);
    task.status = "running";
    task.prompt = options.prompt;
    return task;
  }

  getTaskDetails(jobId: string, options: Dict): Dict {
    this.calls.push({ method: "getTaskDetails", args: { jobId, options } });
    const task = this.tasks.get(jobId);
    assert.ok(task, `unknown task ${jobId}`);
    return {
      ...task,
      stdout: options.includeLogs ? "tail" : undefined,
      diff: options.includeDiff ? "diff --git a/x b/x" : undefined,
    };
  }

  mergeWorktree(jobId: string, cleanup: boolean): Dict {
    this.calls.push({ method: "mergeWorktree", args: { jobId, cleanup } });
    const task = this.tasks.get(jobId);
    assert.ok(task, `unknown task ${jobId}`);
    task.status = "completed";
    return { ...task, merged: true, cleanup };
  }

  manageJob(action: string, jobId: string): Dict {
    this.calls.push({ method: "manageJob", args: { action, jobId } });
    const task = this.tasks.get(jobId);
    assert.ok(task, `unknown task ${jobId}`);
    if (action === "cancel") task.status = "canceled";
    return task;
  }
}

const adapter = {
  name: "test",
  handleHookEvent: async () => undefined,
  getBrainState: async () => null,
  updateSidebarTitle: async () => undefined,
  sendWakeMessage: async () => ({ ok: true }),
} as unknown as HostAdapter;

async function withBridge(
  fn: (context: {
    client: Client;
    server: DaemonServer;
    manager: FakeManager;
    stateDir: string;
    base: string;
  }) => Promise<void>,
): Promise<void> {
  const stateDir = tmp();
  const manager = new FakeManager(stateDir);
  const server = createDaemonServer({
    manager: manager as unknown as JobManager,
    monitor: {} as any,
    adapter,
    mode: "standalone",
    token: "bridge-token",
    dataDir: stateDir,
    eventBus: undefined,
  });
  const bound = await server.start(0);
  const daemonClient = new DaemonClient({
    dataDir: stateDir,
    env: {},
    ensureDaemon: async () => metadata(bound.port),
  });
  const mcp = createBrawnServer(daemonClient, {
    sessionId: "mcp-fallback-session",
    env: {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "bridge-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    await fn({ client, server, manager, stateDir, base: bound.url });
  } finally {
    await client.close();
    await mcp.close();
    await server.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

function parsed(result: Dict): Dict {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent, "expected structuredContent");
  return result.structuredContent;
}

async function daemonPost(base: string, pathname: string, body: Dict): Promise<Response> {
  return fetch(`${base}${pathname}`, {
    method: "POST",
    headers: {
      Authorization: "Bearer bridge-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("tools/list exposes exactly the six flat tools", async () => {
  await withBridge(async ({ client }) => {
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      EXPECTED_TOOLS,
    );
    assert.deepEqual([...TOOL_NAMES].sort(), EXPECTED_TOOLS);
    for (const tool of listed.tools) {
      assert.doesNotMatch(tool.name, /^(app_|wait_or_poll$|open_side_panel$|open_dashboard$)/);
    }
    const dispatcher = listed.tools.find((tool) => tool.name === "dispatch_task");
    assert.ok(dispatcher);
    const properties = Object.keys(dispatcher.inputSchema.properties ?? {});
    assert.ok(
      Array.isArray(dispatcher.inputSchema.required) &&
        dispatcher.inputSchema.required.includes("cwd"),
      "dispatch_task must require cwd",
    );
    for (const key of [
      "prompt",
      "cwd",
      "conversation_id",
      "session_id",
      "executor",
      "role",
      "mode",
      "model",
      "use_worktree",
      "allowed_paths",
      "task_title",
      "batch_id",
      "phase",
      "depends_on",
      "assignment_reason",
      "timeout_sec",
      "idle_timeout_sec",
      "max_consecutive_errors",
      "max_turns",
    ]) {
      assert.ok(properties.includes(key), `dispatch_task missing ${key}`);
    }
    const props = dispatcher.inputSchema.properties as Dict;
    assert.deepEqual(
      {
        min: props.timeout_sec.minimum,
        max: props.timeout_sec.maximum,
        default: props.timeout_sec.default,
      },
      { min: 30, max: 86400, default: undefined },
    );
    assert.deepEqual(
      {
        min: props.idle_timeout_sec.minimum,
        max: props.idle_timeout_sec.maximum,
        default: props.idle_timeout_sec.default,
      },
      { min: 0, max: 7200, default: undefined },
    );
    assert.deepEqual(
      {
        min: props.max_consecutive_errors.minimum,
        max: props.max_consecutive_errors.maximum,
        default: props.max_consecutive_errors.default,
      },
      { min: 0, max: 100, default: 12 },
    );
    assert.deepEqual(
      {
        min: props.max_turns.minimum,
        max: props.max_turns.maximum,
        default: props.max_turns.default,
      },
      { min: 0, max: 1000, default: 0 },
    );
    const inspectTask = listed.tools.find((tool) => tool.name === "inspect_task");
    assert.ok(inspectTask);
    const inspectProps = inspectTask.inputSchema.properties as Dict;
    assert.equal(inspectProps.diff_max_lines.minimum, 1);
    assert.equal(inspectProps.diff_max_lines.maximum, 2000);
    assert.equal(inspectProps.log_tail_lines.minimum, 0);
    assert.equal(inspectProps.log_tail_lines.maximum, 500);
    const listTask = listed.tools.find((tool) => tool.name === "list_tasks");
    assert.ok(listTask);
    const listProps = listTask.inputSchema.properties as Dict;
    assert.equal(listProps.limit.minimum, 1);
    assert.equal(listProps.limit.maximum, 200);
    assert.equal(listProps.limit.default, 15);
  });
});

test("all six tools forward end-to-end to an ephemeral Daemon", async () => {
  await withBridge(async ({ client }) => {
    const dispatchRaw = await client.callTool({
      name: "dispatch_task",
      arguments: {
        prompt: "implement the feature",
        cwd: "/tmp/project",
        executor: "codex",
        role: "implementer",
        mode: "workspace_write",
        task_title: "Feature",
        batch_id: "batch-1",
        phase: "execute",
        use_worktree: true,
        timeout_sec: 600,
      },
    });
    const dispatchText = (dispatchRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(dispatchText.includes("\n  "), false, "dispatch_task text must stay compact");
    const dispatched = parsed(dispatchRaw);
    const taskId = String(dispatched.job_id);
    assert.ok(taskId);
    assert.equal("task" in dispatched, false, "dispatch_task MCP payload must omit duplicated task");
    assert.equal(dispatched.origin_conversation_id, "mcp-fallback-session");

    const listedRaw = await client.callTool({ name: "list_tasks", arguments: {} });
    const listedText = (listedRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(listedText.includes("\n  "), false, "list_tasks text must stay compact");
    const listed = parsed(listedRaw);
    assert.equal(listed.total, 1);
    assert.equal(listed.tasks[0].job_id, taskId);
    assert.equal("jobs" in listed, false, "list_tasks MCP payload must omit redundant jobs alias");

    const inspectRaw = await client.callTool({
      name: "inspect_task",
      arguments: {
        task_id: taskId,
        include_diff: true,
        include_logs: true,
        diff_max_lines: 12,
        log_tail_lines: 7,
      },
    });
    const inspectText = (inspectRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(inspectText.includes("\n  "), false, "inspect_task text must stay compact");
    const inspected = parsed(inspectRaw);
    assert.equal(inspected.details.job_id, taskId);
    assert.equal(inspected.details.diff, "diff --git a/x b/x");
    assert.equal("task" in inspected, false);

    const resumeRaw = await client.callTool({
      name: "resume_task",
      arguments: { task_id: taskId, prompt: "continue" },
    });
    const resumeText = (resumeRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(resumeText.includes("\n  "), false, "resume_task text must stay compact");
    const resumed = parsed(resumeRaw);
    assert.equal(resumed.job_id, taskId);
    assert.equal("task" in resumed, false, "resume_task MCP payload must omit duplicated task");

    const merged = parsed(
      await client.callTool({
        name: "merge_task",
        arguments: { task_id: taskId, cleanup: true },
      }),
    );
    assert.equal(merged.merged, true);
    assert.equal(merged.cleanup, true);

    const canceled = parsed(
      await client.callTool({
        name: "cancel_task",
        arguments: { task_id: taskId, cleanup_worktree: true },
      }),
    );
    assert.equal(canceled.status, "canceled");
  });
});

test("merge_task supports batch task_ids sequentially and rejects missing or conflicting ids", async () => {
  await withBridge(async ({ client, stateDir }) => {
    const first = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: { prompt: "part 1", cwd: stateDir, use_worktree: true },
      }),
    );
    const second = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: { prompt: "part 2", cwd: stateDir, use_worktree: true },
      }),
    );

    const batch = parsed(
      await client.callTool({
        name: "merge_task",
        arguments: { task_ids: [first.job_id, second.job_id], cleanup: true },
      }),
    );
    assert.equal(batch.ok, true);
    assert.equal(batch.failed.length, 0);
    assert.deepEqual(
      batch.merged.map((m: Dict) => m.task_id),
      [first.job_id, second.job_id],
    );

    const missing = await client.callTool({
      name: "merge_task",
      arguments: { cleanup: true },
    });
    assert.equal(missing.isError, true);

    const both = await client.callTool({
      name: "merge_task",
      arguments: { task_id: first.job_id, task_ids: [second.job_id] },
    });
    assert.equal(both.isError, true);
  });
});

test("DaemonClient re-discovers metadata and retries once after ECONNREFUSED", async () => {
  const calls: Array<{ url: string; authorization: unknown }> = [];
  let ensures = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, authorization: init?.headers?.Authorization });
    if (calls.length === 1) {
      const error = new TypeError("fetch failed");
      (error as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
      throw error;
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, port: 2 }),
      json: async () => ({ ok: true, port: 2 }),
    };
  };
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-reconnect",
    env: {},
    fetchImpl,
    ensureDaemon: async () => {
      ensures += 1;
      return ensures === 1 ? metadata(1111, "first-token") : metadata(2222, "second-token");
    },
  });
  const payload = await client.get("/api/health");
  assert.equal(payload.ok, true);
  assert.equal(ensures, 2);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /127\.0\.0\.1:1111\/api\/health$/);
  assert.equal(calls[0].authorization, "Bearer first-token");
  assert.match(calls[1].url, /127\.0\.0\.1:2222\/api\/health$/);
  assert.equal(calls[1].authorization, "Bearer second-token");
});

test("omitted conversation_id uses the connection-scoped fallback", async () => {
  const seen: Array<{ url: string; body: Dict }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({
      url,
      body: init?.body ? JSON.parse(init.body) : {},
    });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    };
  };
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-session",
    env: {},
    fetchImpl,
    ensureDaemon: async () => metadata(3333),
  });
  const mcp = createBrawnServer(client, {
    sessionId: "mcp-connection-123",
    env: {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const sdkClient = new Client({ name: "session-test", version: "1.0.0" });
  await sdkClient.connect(clientTransport);
  try {
    await sdkClient.callTool({
      name: "dispatch_task",
      arguments: { prompt: "work", cwd: "/tmp/project" },
    });
    assert.equal(seen[0].body.conversation_id, "mcp-connection-123");

    await sdkClient.callTool({
      name: "dispatch_task",
      arguments: {
        prompt: "work",
        cwd: "/tmp/project",
        session_id: "host-session-9",
      },
    });
    assert.equal(seen[1].body.conversation_id, "host-session-9");

    await sdkClient.callTool({ name: "list_tasks", arguments: {} });
    assert.match(seen[2].url, /conversation_id=mcp-connection-123/);
  } finally {
    await sdkClient.close();
    await mcp.close();
  }
});

test("HTTP failures surface as structured tool errors", async () => {
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-error",
    env: {},
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ ok: false, error: "daemon busy" }),
      json: async () => ({ ok: false }),
    }),
    ensureDaemon: async () => metadata(4444),
  });
  const mcp = createBrawnServer(client, { sessionId: "mcp-error", env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const sdkClient = new Client({ name: "error-test", version: "1.0.0" });
  await sdkClient.connect(clientTransport);
  try {
    const result = await sdkClient.callTool({
      name: "inspect_task",
      arguments: { task_id: "task-1" },
    });
    assert.equal(result.isError, true);
    const content = result.content as Array<{ type: string; text?: string }>;
    assert.match(String(content?.[0]?.text ?? ""), /503/);
    assert.match(String(content?.[0]?.text ?? ""), /daemon busy/);
  } finally {
    await sdkClient.close();
    await mcp.close();
  }
});

function connectionError(code: string): Error {
  const error = new TypeError("fetch failed");
  (error as { cause?: unknown }).cause = { code };
  return error;
}

test("POST is never retried after ECONNRESET or a truncated response", async () => {
  let calls = 0;
  let ensures = 0;
  const resetClient = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-post-reset",
    env: {},
    ensureDaemon: async () => {
      ensures += 1;
      return metadata(5555);
    },
    fetchImpl: async () => {
      calls += 1;
      throw connectionError("ECONNRESET");
    },
  });
  await assert.rejects(resetClient.post("/api/tasks", { prompt: "once" }), /request failed/);
  assert.equal(calls, 1);
  assert.equal(ensures, 1);

  calls = 0;
  ensures = 0;
  const truncatedClient = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-post-truncated",
    env: {},
    ensureDaemon: async () => {
      ensures += 1;
      return metadata(6666);
    },
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("terminated");
        },
        json: async () => ({}),
      };
    },
  });
  await assert.rejects(truncatedClient.post("/api/tasks", { prompt: "once" }), /interrupted/);
  assert.equal(calls, 1);
  assert.equal(ensures, 1);
});

test("POST retries once after ECONNREFUSED by re-discovering the Daemon", async () => {
  const urls: string[] = [];
  let ensures = 0;
  let calls = 0;
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-post-refused",
    env: {},
    ensureDaemon: async () => {
      ensures += 1;
      return ensures === 1 ? metadata(7777, "old-token") : metadata(8888, "new-token");
    },
    fetchImpl: async (url, init) => {
      calls += 1;
      urls.push(`${url}|${init?.headers?.Authorization}`);
      if (calls === 1) throw connectionError("ECONNREFUSED");
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
        json: async () => ({ ok: true }),
      };
    },
  });
  const result = await client.post("/api/tasks", { prompt: "once" });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  assert.equal(ensures, 2);
  assert.match(urls[0], /127\.0\.0\.1:7777/);
  assert.match(urls[1], /127\.0\.0\.1:8888/);
  assert.ok(urls[1].endsWith("Bearer new-token"));
});

test("direct HTTP dispatch rejects missing or relative cwd", async () => {
  await withBridge(async ({ base }) => {
    for (const body of [
      { prompt: "missing cwd" },
      { prompt: "relative cwd", cwd: "relative/project" },
    ]) {
      const response = await daemonPost(base, "/api/tasks", body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.match(String((await response.json() as Dict).error), /cwd/);
    }
  });
});

test("direct HTTP dispatch drops traversal and auto conversation ids", async () => {
  await withBridge(async ({ base, manager }) => {
    for (const conversationId of ["../etc/passwd", "a/b", "auto"]) {
      const response = await daemonPost(base, "/api/tasks", {
        prompt: `dispatch ${conversationId}`,
        cwd: "/tmp/project",
        conversation_id: conversationId,
      });
      assert.equal(response.status, 201, conversationId);
      const dispatch = manager.calls
        .filter((call) => call.method === "dispatchTask")
        .at(-1)?.args as Dict;
      assert.equal(dispatch.originConversationId, null, conversationId);
    }
  });
});

test("conversation normalization rejects traversal, slashes, and auto", () => {
  assert.equal(
    resolveConversationId(
      { conversation_id: "../etc/passwd" },
      "fallback",
      { ANTIGRAVITY_CONVERSATION_ID: "a/b" },
    ),
    "fallback",
  );
  assert.equal(
    resolveConversationId({ conversation_id: "auto", session_id: "safe-session" }, "fallback", {}),
    "safe-session",
  );
  assert.equal(
    resolveConversationId({}, "fallback", { ANTIGRAVITY_CONVERSATION_ID: "auto" }),
    "fallback",
  );
});

test("MCP dispatch falls through invalid ids to a safe session or fallback", async () => {
  await withBridge(async ({ client }) => {
    const withSession = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: {
          prompt: "work",
          cwd: "/tmp/project",
          conversation_id: "../etc/passwd",
          session_id: "safe-session",
        },
      }),
    );
    assert.equal(withSession.origin_conversation_id, "safe-session");

    const withFallback = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: { prompt: "work", cwd: "/tmp/project", conversation_id: "auto" },
      }),
    );
    assert.equal(withFallback.origin_conversation_id, "mcp-fallback-session");

    const invalidSession = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: { prompt: "work", cwd: "/tmp/project", session_id: "a/b" },
      }),
    );
    assert.equal(invalidSession.origin_conversation_id, "mcp-fallback-session");
  });
});

test("daemon preserves explicit zero loop limits", async () => {
  await withBridge(async ({ base, manager }) => {
    const response = await daemonPost(base, "/api/tasks", {
      prompt: "work",
      cwd: "/tmp/project",
      max_consecutive_errors: 0,
      max_turns: 0,
    });
    assert.equal(response.status, 201);
    const dispatch = manager.calls
      .filter((call) => call.method === "dispatchTask")
      .at(-1)?.args as Dict;
    assert.equal(dispatch.maxConsecutiveErrors, 0);
    assert.equal(dispatch.maxTurns, 0);
  });
});

test("resume preserves explicit zero limits and rejects non-numeric coercion", async () => {
  await withBridge(async ({ base, manager }) => {
    const dispatched = await daemonPost(base, "/api/tasks", {
      prompt: "work",
      cwd: "/tmp/project",
      max_consecutive_errors: 5,
      max_turns: 5,
    });
    const task = (await dispatched.json() as Dict).task as Dict;

    const resumed = await daemonPost(base, `/api/tasks/${task.job_id}/resume`, {
      prompt: "continue",
      max_consecutive_errors: 0,
      max_turns: 0,
    });
    assert.equal(resumed.status, 200);
    const resumeCall = manager.calls
      .filter((call) => call.method === "resumeTask")
      .at(-1)?.args as Dict;
    assert.equal(resumeCall.maxConsecutiveErrors, 0);
    assert.equal(resumeCall.maxTurns, 0);

    const invalid = await daemonPost(base, `/api/tasks/${task.job_id}/resume`, {
      prompt: "continue",
      max_consecutive_errors: "abc",
      max_turns: "nope",
    });
    assert.equal(invalid.status, 200);
    const invalidCall = manager.calls
      .filter((call) => call.method === "resumeTask")
      .at(-1)?.args as Dict;
    assert.equal(invalidCall.maxConsecutiveErrors, null);
    assert.equal(invalidCall.maxTurns, null);
  });
});

test("daemon clamps inspect diff and log tails server-side", async () => {
  await withBridge(async ({ base, manager }) => {
    const dispatched = await daemonPost(base, "/api/tasks", {
      prompt: "work",
      cwd: "/tmp/project",
    });
    const task = (await dispatched.json() as Dict).task as Dict;
    const response = await fetch(
      `${base}/api/tasks/${task.job_id}/details?include_diff=true&diff_max_lines=99999` +
        "&include_logs=true&log_tail_lines=9999",
      { headers: { Authorization: "Bearer bridge-token" } },
    );
    assert.equal(response.status, 200);
    const details = manager.calls
      .filter((call) => call.method === "getTaskDetails")
      .at(-1)?.args as Dict;
    assert.equal(details.options.diffMaxLines, 2000);
    assert.equal(details.options.logTailLines, 500);
  });
});

test("MCP rejects a relative cwd before forwarding", async () => {
  await withBridge(async ({ client, manager }) => {
    const before = manager.calls.length;
    let rejected = false;
    try {
      const result = await client.callTool({
        name: "dispatch_task",
        arguments: { prompt: "work", cwd: "relative/project" },
      });
      rejected = result.isError === true;
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true);
    assert.equal(manager.calls.length, before);
  });
});

test("MCP dispatch_task strips duplicated task and only includes panel_pill when should_inject is true", async () => {
  let callIndex = 0;
  const fetchImpl: FetchLike = async () => {
    callIndex += 1;
    const task = {
      job_id: `dsh-00000${callIndex}-abcdef`,
      status: "running",
      executor: "dsh",
      executor_requested: callIndex === 2 ? "codex" : "dsh",
      executor_fallback: callIndex === 2,
      role: "implementer",
      effective_cwd: "/tmp/project",
      worktree_branch: "brawn/wt",
      worktree_status: "ready",
      end_your_turn: true,
      log_dir: "/tmp/logs/job",
      next_step: "End this turn now.",
      warning: callIndex === 2 ? "uncommitted changes" : undefined,
    };
    const body = {
      ok: true,
      ...task,
      task,
      auto_open_panel: true,
      panel_pill: {
        mode: "sidecar",
        panel_open: callIndex === 1,
        active_jobs: true,
        should_inject: callIndex === 2,
      },
    };
    return {
      ok: true,
      status: 201,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-lean",
    env: {},
    fetchImpl,
    ensureDaemon: async () => metadata(4455),
  });
  const mcp = createBrawnServer(client, { sessionId: "mcp-lean", env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const sdkClient = new Client({ name: "lean-test", version: "1.0.0" });
  await sdkClient.connect(clientTransport);
  try {
    const first = parsed(
      await sdkClient.callTool({
        name: "dispatch_task",
        arguments: { prompt: "first", cwd: "/tmp/project" },
      }),
    );
    assert.equal("task" in first, false);
    assert.equal("panel_pill" in first, false);
    assert.equal("auto_open_panel" in first, false);
    assert.equal("log_dir" in first, false);
    assert.equal("next_step" in first, false);
    assert.equal("executor_fallback" in first, false);
    assert.equal("executor_requested" in first, false);
    assert.equal(first.job_id, "dsh-000001-abcdef");
    assert.equal(first.end_your_turn, true);

    const second = parsed(
      await sdkClient.callTool({
        name: "dispatch_task",
        arguments: { prompt: "second", cwd: "/tmp/project" },
      }),
    );
    assert.equal("task" in second, false);
    assert.deepEqual(second.panel_pill, {
      mode: "sidecar",
      panel_open: false,
      active_jobs: true,
      should_inject: true,
    });
    assert.equal(second.warning, "uncommitted changes");
    assert.equal(second.executor_fallback, true);
    assert.equal(second.executor_requested, "codex");
  } finally {
    await sdkClient.close();
    await mcp.close();
  }
});

test("MCP inspect_task strips duplicate git.changed_files and internal worktree.warmup", async () => {
  const fetchImpl: FetchLike = async () => {
    const body = {
      ok: true,
      details: {
        job_id: "agy-000001-abcdef",
        status: "completed",
        worktree: {
          repo_root: "/tmp/repo",
          worktree_root: "/tmp/wt",
          branch: "brawn/wt",
          warmup: { enabled: true, duration_ms: 12, linked_dirs: ["node_modules"] },
        },
        git: {
          is_git_repo: true,
          changed_files: ["src/core.ts", "src/core.test.ts"],
          changed_files_total: 2,
          changed_file_stats: [
            { path: "src/core.ts", additions: 5, deletions: 1 },
            { path: "src/core.test.ts", additions: 10, deletions: 0 },
          ],
          diff_stat: " src/core.ts | 6 +++++-\n src/core.test.ts | 10 ++++++++++\n 2 files changed",
          diff: "diff --git a/src/core.ts b/src/core.ts\n+export const x = 1;\n",
        },
      },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  const client = new DaemonClient({
    dataDir: "/tmp/brawn-bridge-inspect-clean",
    env: {},
    fetchImpl,
    ensureDaemon: async () => metadata(4466),
  });
  const mcp = createBrawnServer(client, { sessionId: "mcp-inspect-clean", env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const sdkClient = new Client({ name: "inspect-clean-test", version: "1.0.0" });
  await sdkClient.connect(clientTransport);
  try {
    const inspected = parsed(
      await sdkClient.callTool({
        name: "inspect_task",
        arguments: { task_id: "agy-000001-abcdef", include_diff: true },
      }),
    );
    assert.equal("warmup" in inspected.details.worktree, false);
    assert.equal(inspected.details.worktree.branch, "brawn/wt");
    assert.equal("changed_files" in inspected.details.git, false);
    assert.equal(inspected.details.git.changed_file_stats.length, 2);
    assert.match(inspected.details.git.diff_stat, /src\/core\.ts/);
  } finally {
    await sdkClient.close();
    await mcp.close();
  }
});

test("MCP list_tasks defaults to 15 compact summaries and stays under 8KB for 45 bulky historical jobs", async () => {
  await withBridge(async ({ client, manager }) => {
    const baseTime = Date.now() / 1000 - 1000;
    for (let i = 1; i <= 45; i += 1) {
      const dispatched = manager.dispatchTask({
        prompt: `Detailed task contract #${i}: ${"x".repeat(1200)}`,
        cwd: "/tmp/project",
        originConversationId: "mcp-fallback-session",
      });
      dispatched.task_title = `Task ${i}`;
      dispatched.status = "completed";
      dispatched.exit_code = 0;
      dispatched.created_at = baseTime + i;
      dispatched.finished_at = baseTime + i + 10;
      dispatched.worktree = {
        repo_root: "/tmp/project",
        worktree_root: `/tmp/wt/job-${i}`,
        branch: `brawn/job-${i}`,
        warmup: { enabled: true, copied_env_files: [".env"], warmed_dirs: ["node_modules"] },
      };
      dispatched.worktree_status = "cleaned";
      dispatched.final_diff_summary = {
        changed_files: Array.from({ length: 20 }, (_, idx) => `src/file-${idx}.ts`),
        diff_stat: "20 files changed, 400 insertions(+), 50 deletions(-)",
      };
      dispatched.telemetry = { input_tokens: 50000, output_tokens: 4000, tool_calls: 18 };
      dispatched.verification = { diff_scope: { files_changed: 20 }, review: { status: "approved" } };
    }

    const listedRaw = await client.callTool({ name: "list_tasks", arguments: {} });
    const text = (listedRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.ok(text.length < 8192, `list_tasks payload must stay <8KB, got ${text.length} bytes`);
    const listed = parsed(listedRaw);
    assert.equal(listed.total, 15);
    assert.equal(listed.tasks.length, 15);
    assert.equal(listed.truncated, true);
    assert.equal(listed.total_matching, 45);
    assert.equal(listed.tasks[0].job_id, "job-45");
    assert.equal(listed.tasks[0].worktree_branch, "brawn/job-45");
    assert.equal("prompt" in listed.tasks[0], false);
    assert.equal("final_diff_summary" in listed.tasks[0], false);
    assert.equal("telemetry" in listed.tasks[0], false);
    assert.equal("verification" in listed.tasks[0], false);
    assert.equal("worktree" in listed.tasks[0], false);
  });
});

test("HTTP POST /api/tasks and MCP dispatch_task preserve reviewer 300s wall and 180s idle timeout defaults", async () => {
  const root = tmp();
  const stateDir = path.join(root, "state");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const manager = new JobManager(stateDir, {
    env: {},
    probeCapabilities: async () => ({
      codex: true,
      claude: false,
      dsh: false,
      agy: false,
      agentapi: false,
      default_executor: "codex",
      executors: [
        { name: "codex", available: true, path: "/usr/bin/codex", version: "1.0", is_default: true },
      ],
    }),
    buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
  });
  const server = createDaemonServer({
    manager,
    monitor: {} as any,
    adapter,
    mode: "standalone",
    token: "bridge-token",
    dataDir: stateDir,
    eventBus: undefined,
  });
  const bound = await server.start(0);
  const daemonClient = new DaemonClient({
    dataDir: stateDir,
    env: {},
    ensureDaemon: async () => metadata(bound.port),
  });
  const mcp = createBrawnServer(daemonClient, {
    sessionId: "mcp-reviewer-timeout",
    env: {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "reviewer-timeout-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    // 1. Direct HTTP POST /api/tasks with role: "reviewer" and omitted timeouts.
    const httpRes = await daemonPost(bound.url, "/api/tasks", {
      prompt: "audit changes",
      cwd: projectDir,
      executor: "codex",
      role: "reviewer",
    });
    assert.equal(httpRes.status, 201);
    const httpBody = (await httpRes.json()) as Dict;
    const httpJobId = String(httpBody.job_id);
    await manager.doneEvents.get(httpJobId)?.promise;
    const httpMeta = manager.loadMeta(httpJobId);
    assert.equal(httpMeta.timeout_sec, 300);
    assert.equal(httpMeta.idle_timeout_sec, 180);

    // 2. MCP dispatch_task with role: "reviewer" and omitted timeouts.
    const mcpReviewer = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: {
          prompt: "audit changes via mcp",
          cwd: projectDir,
          executor: "codex",
          role: "reviewer",
        },
      }),
    );
    const mcpJobId = String(mcpReviewer.job_id);
    await manager.doneEvents.get(mcpJobId)?.promise;
    const mcpMeta = manager.loadMeta(mcpJobId);
    assert.equal(mcpMeta.timeout_sec, 300);
    assert.equal(mcpMeta.idle_timeout_sec, 180);

    // 3. Implementer with omitted timeouts still gets 14400 / 1080.
    const mcpImpl = parsed(
      await client.callTool({
        name: "dispatch_task",
        arguments: {
          prompt: "implement change",
          cwd: projectDir,
          executor: "codex",
          role: "implementer",
        },
      }),
    );
    const implJobId = String(mcpImpl.job_id);
    await manager.doneEvents.get(implJobId)?.promise;
    const implMeta = manager.loadMeta(implJobId);
    assert.equal(implMeta.timeout_sec, 14400);
    assert.equal(implMeta.idle_timeout_sec, 1080);
  } finally {
    await client.close();
    await mcp.close();
    await server.stop();
    manager.dispose();
    closeStateDb(stateDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
