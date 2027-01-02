import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";

import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fileUriToPath,
  HttpDaemonClient,
  SIDECAR_BRIDGE_UNAVAILABLE,
  sidecarTokenFromSearch,
} from "./httpClient";

interface Call {
  path: string;
  init: RequestInit;
}

afterEach(() => {
  vi.useRealTimers();
});

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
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
});

test("openTaskNative posts to /api/tasks/:id/open-native and adapter handles copy fallbacks", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      {
        ok: true,
        launched: true,
        mode: "open",
        executor: "codex",
        session_id: "sess-1",
        cwd: "/work/repo",
        worktree_fallback: false,
        command: "codex resume sess-1",
        launch_target: "Terminal.app",
      },
      {
        ok: true,
        launched: false,
        mode: "command",
        executor: "dsh",
        session_id: "sess-2",
        cwd: "/work/repo",
        worktree_fallback: true,
        command: "dsh --resume sess-2",
        launch_target: "dsh-desktop",
      },
    ]),
  });
  await client.connect();
  const first = await client.openTaskNative("job/1", "open");
  assert.equal(calls[1]?.path, "/api/tasks/job%2F1/open-native");
  assert.equal(calls[1]?.init.method, "POST");
  assert.equal(calls[1]?.init.body, JSON.stringify({ mode: "open" }));
  assert.equal(first.launched, true);

  const copied: string[] = [];
  const originalNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    },
  });
  try {
    const { HttpCockpitAdapter } = await import("./httpAdapter");
    const notices: string[] = [];
    const adapter = new HttpCockpitAdapter({
      client,
      cockpitState: () => null,
      refresh: async () => undefined,
      notify: (msg) => notices.push(msg),
      openFullPanel: () => undefined,
    });
    const res = await adapter.openTaskNative("job-2", "command");
    assert.deepEqual(res, {
      ok: true,
      launched: false,
      mode: "command",
      executor: "dsh",
      session_id: "sess-2",
      cwd: "/work/repo",
      worktree_fallback: true,
      command: "dsh --resume sess-2",
      launch_target: "dsh-desktop",
    });
    assert.deepEqual(copied, ["dsh --resume sess-2"]);
    assert.equal(notices.length, 1);
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
  }
});

test("openExecutorLogin and retryTask post to the executor-login action and task retry endpoints", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      { ok: true, launched: true, mode: "open", executor: "agy", command: "agy login", launch_target: "terminal" },
      { ok: true, launched: false, mode: "command", executor: "claude", command: "claude auth login", launch_target: "command" },
      { ok: true, job_id: "job-new", task: {}, retried_from: "job-old" },
    ]),
  });
  await client.connect();
  const opened = await client.openExecutorLogin("agy", "open");
  assert.equal(calls[1]?.path, "/api/actions/executor-login");
  assert.equal(calls[1]?.init.method, "POST");
  assert.equal(
    calls[1]?.init.body,
    JSON.stringify({ executor: "agy", mode: "open" }),
  );
  assert.equal(opened.launched, true);

  const command = await client.openExecutorLogin("claude", "command");
  assert.equal(
    calls[2]?.init.body,
    JSON.stringify({ executor: "claude", mode: "command" }),
  );
  assert.equal(command.launched, false);

  const retried = await client.retryTask("job/old", {
    conversation_id: "conv-1",
  });
  assert.equal(calls[3]?.path, "/api/tasks/job%2Fold/retry");
  assert.equal(calls[3]?.init.method, "POST");
  assert.equal(
    calls[3]?.init.body,
    JSON.stringify({ conversation_id: "conv-1" }),
  );
  assert.equal(retried.job_id, "job-new");
});

test("subscribeEvents reports connected, reconnecting, and disconnected status changes", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch([], []),
    webSocketFactory: (url) => new FakeWebSocket(url),
    daemonBaseUrl: "http://127.0.0.1",
    reconnectBaseMs: 5,
  });
  await client.connect();
  const statuses: string[] = [];
  const stream = client.subscribeEvents(
    { conversationId: "conv-status" },
    {
      onEvent: () => undefined,
      onStatusChange: (status) => statuses.push(status),
    },
  );
  const first = FakeWebSocket.instances[0];
  first.emitOpen();
  first.emitError();
  await advance(25);
  const second = FakeWebSocket.instances[1];
  assert.ok(second);
  second.emitOpen();
  stream.close();
  assert.deepEqual(statuses, ["connected", "reconnecting", "connected", "disconnected"]);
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

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  close(code = 1000, reason = ""): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }
  emitOpen(): void {
    this.onopen?.(new Event("open"));
  }
  emitError(): void {
    this.onerror?.(new Event("error"));
  }
  emitMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

test("WebSocket opens, delivers events, backs off on error, and always closes", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch([], []),
    webSocketFactory: (url) => new FakeWebSocket(url),
    daemonBaseUrl: "http://127.0.0.1",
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
  const first = FakeWebSocket.instances[0];
  assert.match(
    first.url,
    /^ws:\/\/127\.0\.0\.1\/api\/events\?conversation_id=conv-a&project_root=%2Fwork%2Fa$/,
  );
  first.emitOpen();
  first.emitMessage({
    id: 7,
    type: "task",
    conversation_id: "conv-a",
    data: { job_id: "j1" },
  });
  assert.equal(opened, 1);
  assert.deepEqual(events, ["task"]);

  first.emitError();
  assert.equal(first.closed, true);
  assert.equal(errors, 1);
  await advance(30);
  assert.equal(FakeWebSocket.instances.length, 2, "error reconnects after bounded backoff");

  const second = FakeWebSocket.instances[1];
  assert.match(second.url, /last_event_id=7/, "reconnect asks for lossless replay");
  second.emitOpen();
  second.emitError();
  await advance(30);
  assert.equal(FakeWebSocket.instances.length, 3, "open resets the backoff before the next error");

  const third = FakeWebSocket.instances[2];
  stream.close();
  assert.equal(third.closed, true, "teardown always closes the active socket");
  assert.equal(third.closeCode, 1000);
  assert.equal(third.closeReason, "client closed");

  const switched = client.subscribeEvents({ conversationId: "conv-b" }, {
    onEvent: () => undefined,
  });
  const fourth = FakeWebSocket.instances[3];
  switched.close();
  assert.equal(fourth.closed, true);
});

test("pagehide closes the socket immediately and pageshow reconnects", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const listeners = new Map<string, EventListener>();
  const removed: string[] = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: "http://127.0.0.1:7777/" },
    addEventListener(type: string, listener: EventListener) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      removed.push(type);
      listeners.delete(type);
    },
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: fakeFetch([]),
      webSocketFactory: (url) => new FakeWebSocket(url),
      daemonBaseUrl: "http://127.0.0.1:7777",
      reconnectBaseMs: 5,
    });
    await client.connect();
    const stream = client.subscribeEvents({ conversationId: "conv-page" }, {
      onEvent: () => undefined,
    });
    const first = FakeWebSocket.instances[0];
    assert.match(
      first.url,
      /^ws:\/\/127\.0\.0\.1:7777\/api\/events\?conversation_id=conv-page$/,
    );

    listeners.get("pagehide")?.(new Event("pagehide"));
    assert.equal(first.closed, true);
    assert.equal(first.closeCode, 1000);
    assert.equal(first.closeReason, "pagehide");
    await advance(20);
    assert.equal(FakeWebSocket.instances.length, 1, "pagehide must not schedule a reconnect");

    listeners.get("pageshow")?.(new Event("pageshow"));
    assert.equal(FakeWebSocket.instances.length, 2, "a restored page reopens immediately");
    assert.equal(FakeWebSocket.instances[1]?.closed, false);

    listeners.get("beforeunload")?.(new Event("beforeunload"));
    assert.equal(FakeWebSocket.instances[1]?.closed, true);
    assert.equal(FakeWebSocket.instances[1]?.closeReason, "beforeunload");

    stream.close();
    assert.ok(removed.includes("pagehide"));
    assert.ok(removed.includes("beforeunload"));
    assert.ok(removed.includes("pageshow"));
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("visibilitychange keeps the socket open when hidden while pagehide and beforeunload still close it", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const docListeners = new Map<string, EventListener>();
  const winListeners = new Map<string, EventListener>();
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const fakeDocument = {
    hidden: false,
    addEventListener(type: string, listener: EventListener) {
      docListeners.set(type, listener);
    },
    removeEventListener(type: string) {
      docListeners.delete(type);
    },
  };
  (globalThis as { window?: unknown }).window = {
    location: { href: "http://127.0.0.1:7777/" },
    addEventListener(type: string, listener: EventListener) {
      winListeners.set(type, listener);
    },
    removeEventListener(type: string) {
      winListeners.delete(type);
    },
  };
  (globalThis as { document?: unknown }).document = fakeDocument;
  try {
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: fakeFetch([]),
      webSocketFactory: (url) => new FakeWebSocket(url),
      daemonBaseUrl: "http://127.0.0.1:7777",
      reconnectBaseMs: 5,
    });
    await client.connect();
    const statuses: string[] = [];
    const stream = client.subscribeEvents(
      { conversationId: "conv-vis" },
      {
        onEvent: () => undefined,
        onStatusChange: (status) => statuses.push(status),
      },
    );
    const first = FakeWebSocket.instances[0];
    assert.ok(first);
    first.emitOpen();
    assert.equal(first.closed, false);
    assert.equal(docListeners.has("visibilitychange"), false);
    assert.equal(winListeners.has("visibilitychange"), false);

    fakeDocument.hidden = true;
    docListeners.get("visibilitychange")?.(new Event("visibilitychange"));
    assert.equal(first.closed, false, "hiding/occluding the panel must keep the WS alive");
    await advance(25);
    assert.equal(FakeWebSocket.instances.length, 1);

    fakeDocument.hidden = false;
    docListeners.get("visibilitychange")?.(new Event("visibilitychange"));
    assert.equal(first.closed, false);
    assert.equal(FakeWebSocket.instances.length, 1);

    winListeners.get("pagehide")?.(new Event("pagehide"));
    assert.equal(first.closed, true, "pagehide must still close the WS immediately");
    assert.equal(first.closeReason, "pagehide");

    winListeners.get("pageshow")?.(new Event("pageshow"));
    const second = FakeWebSocket.instances[1];
    assert.ok(second);
    second.emitOpen();

    winListeners.get("beforeunload")?.(new Event("beforeunload"));
    assert.equal(second.closed, true, "beforeunload must still close the WS immediately");
    assert.equal(second.closeReason, "beforeunload");

    stream.close();
    assert.deepEqual(statuses, ["connected", "disconnected", "connected", "disconnected"]);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("in-flight reopen is superseded by a pagehide/pageshow flip", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const listeners = new Map<string, EventListener>();
  const pending: Array<(value: Response) => void> = [];
  let fetchCalls = 0;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: "http://127.0.0.1:7777/" },
    addEventListener(type: string, listener: EventListener) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: (async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return response({ ok: true });
        return new Promise<Response>((resolve) => pending.push(resolve));
      }) as typeof fetch,
      webSocketFactory: (url) => new FakeWebSocket(url),
      daemonBaseUrl: "http://127.0.0.1:7777",
      reconnectBaseMs: 5,
    });
    await client.connect();
    const stream = client.subscribeEvents({ conversationId: "conv-race" }, {
      onEvent: () => undefined,
    });
    FakeWebSocket.instances[0]?.emitError();

    await advance(5);
    assert.equal(pending.length, 1, "the reconnect is awaiting the session bootstrap");

    listeners.get("pagehide")?.(new Event("pagehide"));
    listeners.get("pageshow")?.(new Event("pageshow"));
    await advance(0);
    assert.equal(pending.length, 2, "pageshow starts a second reopen while the first is pending");

    pending[0]?.(response({ ok: true }));
    pending[1]?.(response({ ok: true }));
    await advance(20);

    assert.equal(FakeWebSocket.instances.length, 2, "the superseded attempt must not open a socket");
    assert.equal(
      FakeWebSocket.instances.filter((candidate) => !candidate.closed).length,
      1,
      "exactly one live WebSocket remains",
    );
    stream.close();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("opaque documents without a Daemon origin fail cleanly instead of retrying port 80", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: "null", href: "about:blank" },
  };
  try {
    let errors = 0;
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: fakeFetch([]),
      webSocketFactory: (url) => new FakeWebSocket(url),
      reconnectBaseMs: 5,
    });
    const stream = client.subscribeEvents({ conversationId: "conv-opaque" }, {
      onEvent: () => undefined,
      onError: () => {
        errors += 1;
      },
    });
    await advance(20);
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(errors, 1, "the missing origin surfaces one diagnostic");
    await advance(20);
    assert.equal(FakeWebSocket.instances.length, 0, "no endless port-80 reconnect loop");
    stream.close();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("task and pending actions map to their REST endpoints", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      { ok: true, details: { job_id: "job-1" } },
      { ok: true },
      { ok: true },
      { ok: true },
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
  await client.resetSettings();
  assert.equal(calls[5]?.path, "/api/settings");
  assert.equal(calls[5]?.init.method, "POST");
  assert.equal(calls[5]?.init.body, JSON.stringify({ reset: true }));
});

test("standalone host-only actions degrade without throwing", async () => {
  const client = new HttpDaemonClient({ sidecar: null, fetchImpl: fakeFetch([]) });
  const result = await client.sendInstruction("continue");
  assert.deepEqual(result, { delivered: false, copied: false });
  assert.equal(await client.toggleAuxPane({ tabType: "fileView" }), false);
  await client.setTabTitle("Brawn");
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

test("sidecar WebSocket carries the ?token= fallback when cookies are blocked", async () => {
  FakeWebSocket.instances = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { search: "?token=side-token&conversationId=c-1" },
  };
  try {
    const client = new HttpDaemonClient({
      sidecar: {
        fetch: (async () => response({ ok: true })) as typeof fetch,
      },
      webSocketFactory: (url) => new FakeWebSocket(url),
      daemonBaseUrl: "http://127.0.0.1",
    });
    const stream = client.subscribeEvents({ conversationId: "conv-a" }, {
      onEvent: () => undefined,
    });
    const source = FakeWebSocket.instances[0];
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
  FakeWebSocket.instances = [];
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
      webSocketFactory: (url) => new FakeWebSocket(url),
      daemonBaseUrl: "http://127.0.0.1",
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
    const source = FakeWebSocket.instances[0];
    assert.ok(source.url.includes("token=secret-token"), "the WebSocket keeps the in-memory token");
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

test("sidecar client adopts daemon_origin and reports polling when the sandbox blocks WebSockets", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  let attemptedUrl = "";
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: (async () =>
        response({ ok: true, daemon_origin: "http://127.0.0.1:4567" })) as typeof fetch,
    },
    webSocketFactory: (url) => {
      attemptedUrl = url;
      throw new Error("SecurityError: WebSocket blocked by sandbox");
    },
  });
  await client.connect();
  const statuses: string[] = [];
  const stream = client.subscribeEvents(
    { conversationId: "conv-a" },
    {
      onEvent: () => undefined,
      onStatusChange: (status) => statuses.push(status),
    },
  );
  await advance(0);
  assert.match(attemptedUrl, /^ws:\/\/127\.0\.0\.1:4567\/api\/events/);
  assert.ok(statuses.includes("polling"), `expected polling, got ${statuses.join(",")}`);
  assert.ok(!statuses.includes("disconnected"), "a blocked WS must not look offline");
  stream.close();
});

test("connect captures optional host_capabilities from /api/auth/session", async () => {
  const genericClient = new HttpDaemonClient({
    sidecar: null,
    daemonBaseUrl: "http://127.0.0.1:4567",
    fetchImpl: fakeFetch([], [
      {
        ok: true,
        host_adapter: "generic",
        host_capabilities: {
          supportsSidecar: false,
          supportsNativeWake: false,
          supportsContextTelemetry: false,
          supportsSidebarTitle: false,
          supportsHookInjection: false,
        },
      },
    ]),
  });
  assert.equal(genericClient.hostCapabilities, undefined);
  await genericClient.connect();
  assert.deepEqual(genericClient.hostCapabilities, {
    supportsSidecar: false,
    supportsNativeWake: false,
    supportsContextTelemetry: false,
    supportsSidebarTitle: false,
    supportsHookInjection: false,
  });

  const legacyClient = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch([], [{ ok: true }]),
  });
  await legacyClient.connect();
  assert.equal(legacyClient.hostCapabilities, undefined);
});

test("state() single-flight aborts superseded cockpit polls and respects bounded default timeout", async () => {
  assert.ok(
    DEFAULT_REQUEST_TIMEOUT_MS >= 8_000 && DEFAULT_REQUEST_TIMEOUT_MS <= 10_000,
    `expected 8-10s default request timeout, got ${DEFAULT_REQUEST_TIMEOUT_MS}`,
  );
  const signals: AbortSignal[] = [];
  let resolvers: Array<(res: Response) => void> = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: ((_input: RequestInfo | URL, init: RequestInit = {}) => {
      if (init.signal) signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        resolvers.push(resolve);
      });
    }) as typeof fetch,
  });

  const first = client.state({ scope: "session" });
  await Promise.resolve();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);

  // Launching a second state() poll immediately aborts the superseded first poll.
  const second = client.state({ scope: "session" });
  await Promise.resolve();
  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true, "superseded state poll must be aborted immediately");
  assert.equal(signals[1]?.aborted, false);

  await assert.rejects(() => first, /Aborted/);
  resolvers[1]?.(response({ ok: true, seq: 2 }));
  const result = await second;
  assert.equal(result.seq, 2);
});

test("pagehide aborts in-flight fetches immediately", async () => {
  const listeners = new Map<string, EventListener>();
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: "http://127.0.0.1:7777/" },
    addEventListener(type: string, listener: EventListener) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
  };
  try {
    let capturedSignal: AbortSignal | undefined;
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: ((_input: RequestInfo | URL, init: RequestInit = {}) => {
        capturedSignal = init.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }) as typeof fetch,
    });
    const pending = client.state({ scope: "session" });
    await Promise.resolve();
    assert.equal(capturedSignal?.aborted, false);
    listeners.get("pagehide")?.(new Event("pagehide"));
    assert.equal(capturedSignal?.aborted, true, "pagehide must abort in-flight fetch");
    await assert.rejects(() => pending, /Aborted/);
    assert.equal(listeners.has("pagehide"), false, "standalone unload listeners detach once idle");
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("EventStream.checkHealth probes with ping and reconnects cleanly if pong times out", async () => {
  vi.useFakeTimers();
  const sentFrames: string[] = [];
  class PingableWebSocket extends FakeWebSocket {
    readyState = 1;
    send(data: string): void {
      sentFrames.push(data);
    }
  }
  FakeWebSocket.instances = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch([], []),
    webSocketFactory: (url) => new PingableWebSocket(url),
    daemonBaseUrl: "http://127.0.0.1:7777",
    reconnectBaseMs: 5,
    wsStaleMs: 1_000,
    wsPingTimeoutMs: 50,
  });
  await client.connect();
  const receivedTypes: string[] = [];
  const stream = client.subscribeEvents(
    { conversationId: "conv-sleep" },
    { onEvent: (event) => receivedTypes.push(event.type) },
  );
  const first = FakeWebSocket.instances[0] as PingableWebSocket;
  first.emitOpen();

  // Healthy socket answers pong -> stays open and never emits a synthetic event.
  stream.checkHealth?.({ force: true });
  assert.deepEqual(sentFrames, [JSON.stringify({ type: "ping" })]);
  first.emitMessage({ type: "pong", data: { ok: true } });
  await advance(80);
  assert.equal(first.closed, false);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.deepEqual(receivedTypes, []);

  // Zombie socket ignores ping after OS sleep -> ping timeout tears it down and reconnects.
  stream.checkHealth?.({ force: true });
  await advance(60);
  assert.equal(first.closed, true);
  assert.equal(first.closeReason, "ping-timeout");
  assert.equal(FakeWebSocket.instances.length, 2, "stale zombie socket reconnects cleanly");
  stream.close();
});

test("standalone client seeds conversationId and hostHint from window.location.search", async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: {
      href: "http://127.0.0.1:7777/?conversation_id=0195c000-0000-7000-8000-000000000042&host=codex",
      search: "?conversation_id=0195c000-0000-7000-8000-000000000042&host=codex",
    },
  };
  try {
    const calls: Call[] = [];
    const client = new HttpDaemonClient({
      sidecar: null,
      fetchImpl: fakeFetch(calls, [{ ok: true }, { ok: true }, { ok: true }]),
    });
    assert.equal(client.mode, "standalone");
    assert.equal(client.conversationId, "0195c000-0000-7000-8000-000000000042");

    await client.state({
      conversation_id: client.conversationId,
      scope: "session",
    });
    assert.equal(
      calls[0]?.path,
      "/api/state/cockpit?conversation_id=0195c000-0000-7000-8000-000000000042&scope=session&host=codex",
    );

    // Setting the same conversation preserves hostHint; switching clears it so
    // the Daemon resolves the newly selected session's own host_id.
    client.setConversation("0195c000-0000-7000-8000-000000000042");
    await client.state({ conversation_id: client.conversationId, scope: "session" });
    assert.match(calls[1]?.path ?? "", /host=codex/);

    client.setConversation("conv-agy-other");
    await client.state({ conversation_id: "conv-agy-other", scope: "session" });
    assert.equal(
      calls[2]?.path,
      "/api/state/cockpit?conversation_id=conv-agy-other&scope=session",
    );
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
