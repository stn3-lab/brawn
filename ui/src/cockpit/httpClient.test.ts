import { test } from "vitest";
import assert from "node:assert/strict";

import {
  fileUriToPath,
  HttpDaemonClient,
  SIDECAR_BRIDGE_UNAVAILABLE,
  sidecarTokenFromSearch,
} from "./httpClient";

interface Call {
  path: string;
  init: RequestInit;
}

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeFetch(calls: Call[], payloads: unknown[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = typeof input === "string" ? input : input.toString();
    calls.push({ path, init });
    const payload = payloads.length > 0 ? payloads.shift() : { ok: true };
    return response(payload);
  }) as typeof fetch;
}

test("standalone client bootstraps the cookie and maps REST endpoints", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      { ok: true, dashboard: { jobs: [] } },
      { ok: true },
      { turns: 1 },
    ]),
  });
  await client.connect();
  assert.equal(calls[0]?.path, "/api/auth/session");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.credentials, "same-origin");
  assert.equal(
    (calls[0]?.init.headers as Record<string, string>)["Content-Type"],
    "application/json",
  );

  await client.state({ conversation_id: "conv-a", scope: "session" });
  assert.equal(
    calls[1]?.path,
    "/api/state/cockpit?conversation_id=conv-a&scope=session",
  );

  await client.taskAction("merge_worktree", "job-1", { cleanup: false });
  assert.equal(calls[2]?.path, "/api/tasks/job-1/merge");

  const stats = await client.stats({ action: "refresh" });
  assert.equal(calls[3]?.path, "/api/stats");
  assert.deepEqual(stats, { stats: { turns: 1 } });
});

test("sidecar client routes fetch through the host bridge and sends messages", async () => {
  const calls: Call[] = [];
  const sent: Array<{ message: string; conversationId: string | null }> = [];
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: fakeFetch(calls, [{ ok: true }, { ok: true }]),
      conversationId: "conv-sidecar",
      agent: {
        sendMessage: (message, conversationId) => {
          sent.push({ message, conversationId: conversationId ?? null });
          return { ok: true };
        },
      },
    },
  });
  await client.connect();
  assert.equal(client.mode, "sidecar");
  assert.equal(client.capabilities.updateModelContext, true);
  assert.equal(client.conversationId, "conv-sidecar");
  const result = await client.sendInstruction("continue");
  assert.deepEqual(result, { delivered: true, copied: false });
  assert.deepEqual(sent, [{ message: "continue", conversationId: "conv-sidecar" }]);
});

test("standalone failures surface the daemon error detail", async () => {
  let call = 0;
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: (async () => {
      call += 1;
      return call === 1
        ? response({ ok: true })
        : response({ ok: false, error: "task not found" }, 404);
    }) as typeof fetch,
  });
  await client.connect();
  await assert.rejects(
    () => client.taskAction("cancel", "missing"),
    /task not found/,
  );
});

test("workspace file URIs reconcile the active project root", () => {
  const bridge: { emit: ((uris: string[]) => void) | null } = { emit: null };
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: (async () => response({})) as typeof fetch,
      conversationId: "conv-a",
      onWorkspaceChange: (handler) => {
        bridge.emit = handler;
        return () => {
          bridge.emit = null;
        };
      },
    },
  });
  const roots: string[] = [];
  client.onWorkspaceChange((root) => roots.push(root));
  bridge.emit?.(["file:///workspace/acme%20pay"]);
  assert.equal(client.projectRoot, "/workspace/acme pay");
  assert.deepEqual(roots, ["/workspace/acme pay"]);
  bridge.emit?.(["file:///C:/work/repo"]);
  assert.equal(client.projectRoot, "C:/work/repo");
  assert.equal(fileUriToPath("https://example.com/repo"), null);
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, (event: MessageEvent) => void>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener as (event: MessageEvent) => void);
  }
  close(): void {
    this.closed = true;
  }
  emitOpen(): void {
    this.onopen?.(new Event("open"));
  }
  emitError(): void {
    this.onerror?.(new Event("error"));
  }
  emit(type: string, data: unknown): void {
    this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

test("SSE opens, delivers events, backs off on error, and always closes", async () => {
  FakeEventSource.instances = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch([], []),
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    reconnectBaseMs: 5,
  });
  await client.connect();
  const events: string[] = [];
  let opened = 0;
  let errors = 0;
  const stream = client.subscribeEvents(
    { conversationId: "conv-a", projectRoot: "/work/a" },
    {
      onEvent: (event) => events.push(event.type),
      onOpen: () => {
        opened += 1;
      },
      onError: () => {
        errors += 1;
      },
    },
  );
  const first = FakeEventSource.instances[0];
  assert.ok(first.url.includes("/api/events?conversation_id=conv-a&project_root=%2Fwork%2Fa"));
  first.emitOpen();
  first.emit("task", { type: "task", conversation_id: "conv-a", data: { job_id: "j1" } });
  assert.equal(opened, 1);
  assert.deepEqual(events, ["task"]);

  first.emitError();
  assert.equal(first.closed, true);
  assert.equal(errors, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(FakeEventSource.instances.length, 2, "error reconnects after bounded backoff");

  const second = FakeEventSource.instances[1];
  stream.close();
  assert.equal(second.closed, true, "teardown always closes the active source");

  const switched = client.subscribeEvents({ conversationId: "conv-b" }, {
    onEvent: () => undefined,
  });
  const third = FakeEventSource.instances[2];
  switched.close();
  assert.equal(third.closed, true);
});

test("task, trajectory, and pending actions map to their REST endpoints", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      { ok: true, details: { job_id: "job-1" } },
      { ok: true },
      { ok: true },
      { ok: true },
      { steps: [] },
      { job_id: "job-1" },
      { ok: true },
    ]),
  });
  await client.connect();
  await client.taskDetails("job-1", { log_tail_lines: 12 });
  assert.equal(calls[1]?.path, "/api/tasks/job-1/details?log_tail_lines=12");
  await client.taskAction("cancel", "job-1");
  assert.equal(calls[2]?.path, "/api/tasks/job-1/cancel");
  await client.taskAction("cleanup_worktree", "job-1");
  assert.equal(calls[3]?.path, "/api/tasks/job-1/cleanup");
  await client.taskActionList("report-pending", { pending_ids: ["a", "b"] });
  assert.equal(calls[4]?.path, "/api/actions/report-pending");
  await client.trajectoryStep({ action: "step_detail", conversation_id: "c-1", step_index: 2 });
  assert.equal(calls[5]?.path, "/api/trajectory/step?conversation_id=c-1&step_index=2");
  await client.trajectoryExecutor({ action: "executor_detail", job_id: "job-1" });
  assert.equal(calls[6]?.path, "/api/trajectory/executor?job_id=job-1");
  await client.resetSettings();
  assert.equal(calls[7]?.path, "/api/settings");
  assert.equal(calls[7]?.init.method, "POST");
  assert.equal(calls[7]?.init.body, JSON.stringify({ reset: true }));
});

test("standalone host-only actions degrade without throwing", async () => {
  const client = new HttpDaemonClient({ sidecar: null, fetchImpl: fakeFetch([]) });
  const result = await client.sendInstruction("continue");
  assert.deepEqual(result, { delivered: false, copied: false });
  assert.equal(await client.toggleAuxPane({ tabType: "fileView" }), false);
  await client.setTabTitle("GeminIron");
});

test("connect never waits for a host getWorkspaceUris that never settles", async () => {
  let fetchCalls = 0;
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: (async () => {
        fetchCalls += 1;
        return response({ ok: true });
      }) as typeof fetch,
      getWorkspaceUris: () => new Promise<string[]>(() => undefined),
    },
    workspaceProbeTimeoutMs: 10,
  });
  const started = Date.now();
  await client.connect();
  assert.equal(fetchCalls, 1);
  assert.ok(Date.now() - started < 500, "boot must not await the host workspace probe");

  const probeStarted = Date.now();
  await client.refreshWorkspaceFromHost();
  assert.ok(Date.now() - probeStarted < 500, "the workspace probe itself is bounded");
  assert.equal(client.projectRoot, "");
});

test("a hung REST request rejects at the configured timeout", async () => {
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: (() => new Promise<Response>(() => undefined)) as typeof fetch,
    requestTimeoutMs: 25,
  });
  await assert.rejects(() => client.connect(), /request timed out after 25ms/);
});

test("sidecar EventSource carries the ?token= fallback when cookies are blocked", async () => {
  FakeEventSource.instances = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { search: "?token=side-token&conversationId=c-1" },
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: {
        fetch: (async () => response({ ok: true })) as typeof fetch,
      },
      eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    });
    const stream = client.subscribeEvents({ conversationId: "conv-a" }, {
      onEvent: () => undefined,
    });
    const source = FakeEventSource.instances[0];
    assert.ok(source.url.includes("token=side-token"));
    assert.ok(source.url.includes("conversation_id=conv-a"));
    stream.close();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  assert.equal(sidecarTokenFromSearch("?token=abc&x=1"), "abc");
  assert.equal(sidecarTokenFromSearch("token=def"), "def");
  assert.equal(sidecarTokenFromSearch(""), "");
});

test("captures the sidecar token once and scrubs it from the URL bar", () => {
  FakeEventSource.instances = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  const location = {
    pathname: "/",
    search: "?token=secret-token&conversationId=c-1",
    hash: "#cockpit",
  };
  const replacements: string[] = [];
  (globalThis as { window?: unknown }).window = {
    location,
    history: {
      state: { keep: true },
      replaceState(_state: unknown, _title: string, url: string): void {
        replacements.push(url);
        const parsed = new URL(url, "http://localhost");
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
      },
    },
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: {
        fetch: (async () => response({ ok: true })) as typeof fetch,
      },
      eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    });
    assert.equal(
      location.search,
      "?conversationId=c-1",
      "token is scrubbed but every other query param survives",
    );
    assert.equal(location.hash, "#cockpit");
    assert.deepEqual(replacements, ["/?conversationId=c-1#cockpit"]);

    const stream = client.subscribeEvents(
      { conversationId: "conv-a" },
      { onEvent: () => undefined },
    );
    const source = FakeEventSource.instances[0];
    assert.ok(source.url.includes("token=secret-token"), "SSE keeps the in-memory token");
    assert.ok(source.url.includes("conversation_id=conv-a"));
    stream.close();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("sidecar host globals without window.sidecar surface an explicit diagnostic", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __ANTIGRAVITY_SIDECAR_SEARCH__: "?token=host-token&conversationId=c-1",
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: undefined,
      fetchImpl: fakeFetch([]),
    });
    assert.equal(client.mode, "standalone");
    assert.equal(client.hostBridgeError, SIDECAR_BRIDGE_UNAVAILABLE);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  const normal = new HttpDaemonClient({ sidecar: null, fetchImpl: fakeFetch([]) });
  assert.equal(normal.hostBridgeError, "");
});
