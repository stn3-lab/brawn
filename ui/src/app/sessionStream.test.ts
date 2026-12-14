import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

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
}

afterEach(() => {
  FakeWebSocket.instances = [];
});

test("hidden pauses the WebSocket stream and visible resumes it with the active scope", async () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const originalFetch = globalThis.fetch;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
    text: async () => "",
  })) as unknown as typeof fetch;
  try {
    const { installMiniDom } = await import("../../../tests/helpers/miniDom");
    const dom = installMiniDom();
    ((globalThis as unknown as { window: Record<string, unknown> }).window).location = { href: "http://127.0.0.1:7777/" };
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);
    const session = await import("./session");
    const { state } = await import("./state");
    state.connected = true;
    state.activeConversationId = "conv-a";
    state.sessionProjectRoot = "/work/a";

    session.syncEventStream();
    assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
    const first = FakeWebSocket.instances[0];
    assert.ok(first);

    session.pauseEventStream();
    assert.equal(first.closed, true);
    assert.equal(session.activeEventStreamKey(), null);

    // Rapid hidden -> visible -> hidden -> visible toggles must always open a
    // fresh scoped stream and close the previous one, never wedge the panel.
    for (let toggle = 0; toggle < 4; toggle += 1) {
      session.resumeEventStream();
      assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
      const opened = FakeWebSocket.instances.at(-1);
      assert.ok(opened);
      assert.equal(opened.closed, false);
      session.pauseEventStream();
      assert.equal(opened.closed, true);
      assert.equal(session.activeEventStreamKey(), null);
    }
    session.resumeEventStream();
    assert.equal(FakeWebSocket.instances.at(-1)?.closed, false);
    session.pauseEventStream();
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
  }
});

test("hidden -> visible resumes the WebSocket even when autoRefresh is off", async () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  try {
    const { installMiniDom } = await import("../../../tests/helpers/miniDom");
    const dom = installMiniDom();
    ((globalThis as unknown as { window: Record<string, unknown> }).window).location = { href: "http://127.0.0.1:7777/" };
    const visibilityListeners: Array<() => void> = [];
    const documentShim = dom.document as unknown as {
      hidden: boolean;
      addEventListener: (type: string, listener: () => void) => void;
      removeEventListener: () => void;
    };
    documentShim.hidden = false;
    documentShim.addEventListener = (type, listener) => {
      if (type === "visibilitychange") visibilityListeners.push(listener);
    };
    documentShim.removeEventListener = () => undefined;

    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);
    const session = await import("./session");
    const { state } = await import("./state");
    state.connected = true;
    state.autoRefresh = false;
    state.activeConversationId = "conv-a";
    state.sessionProjectRoot = "/work/a";
    state.pollTimer = undefined;
    state.cockpitPollTimer = undefined;
    FakeWebSocket.instances = [];

    session.installCockpitVisibilityRefresh();
    assert.equal(visibilityListeners.length, 1, "the visibility listener is installed once");
    session.syncEventStream();
    const first = FakeWebSocket.instances[0];
    assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
    assert.ok(first);

    documentShim.hidden = true;
    visibilityListeners[0]?.();
    assert.equal(session.activeEventStreamKey(), null);
    assert.equal(first.closed, true);

    documentShim.hidden = false;
    visibilityListeners[0]?.();
    assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
    const resumed = FakeWebSocket.instances.at(-1);
    assert.ok(resumed);
    assert.equal(resumed.closed, false);
    // Polling stays off, but real-time invalidation is restored.
    assert.equal(state.pollTimer, undefined);
    assert.equal(state.cockpitPollTimer, undefined);
    session.pauseEventStream();
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
  }
});

test("a failed cockpit read exits loading with a retry action and recovers", async () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const originalFetch = globalThis.fetch;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
    text: async () => "",
  })) as unknown as typeof fetch;
  try {
    const { installMiniDom, MiniElement } = await import("../../../tests/helpers/miniDom");
    const dom = installMiniDom();
    // The real panel relies on inline `style` and event listeners on document;
    // add just those browser primitives to the minimal shim.
    (MiniElement.prototype as unknown as { style: Record<string, string> }).style = {};
    const documentShim = dom.document as unknown as {
      addEventListener: () => void;
      removeEventListener: () => void;
    };
    documentShim.addEventListener = () => undefined;
    documentShim.removeEventListener = () => undefined;
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);

    const session = await import("./session");
    const { state } = await import("./state");
    const { client } = await import("./shell");
    const { SidePanel } = await import("../sidePanel");
    state.connected = true;
    state.autoRefresh = false;
    state.surface = "side_panel";
    state.activeConversationId = "conv-a";
    state.sessionProjectRoot = "/work/a";
    state.cockpitState = null;
    state.toolError = "";

    const originalState = client.state;
    client.state = async () => {
      throw new Error("daemon is unreachable");
    };
    await session.refreshTelemetryAndDashboard();
    assert.match(state.toolError, /daemon is unreachable/);
    assert.equal(state.cockpitState, null);

    const panel = new SidePanel(app as unknown as HTMLElement);
    panel.update(session.sidePanelView());
    const loading = app.querySelector("[data-side-loading]");
    assert.equal(loading?.hidden, true, "a failed boot must hide the spinner");
    const retry = app.querySelector("[data-side-retry]");
    assert.ok(retry, "the error banner exposes an actionable Retry button");

    client.state = async () => ({
      ok: true,
      session: { conversation_id: "conv-a", title: "Recovered" },
      context: { conversation_id: "conv-a" },
      nodes: [],
    });
    await session.refreshTelemetryAndDashboard();
    assert.equal(state.toolError, "");
    assert.ok(state.cockpitState, "a successful retry commits a cockpit snapshot");
    client.state = originalState;
    panel.dispose();
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
  }
});

test("cockpit polling runs at 2.5s while the stream is offline and 45s once connected", async () => {
  const { installMiniDom } = await import("../../../tests/helpers/miniDom");
  const dom = installMiniDom();
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const delays: number[] = [];
  win.setInterval = (_fn: unknown, ms: number) => {
    delays.push(Number(ms));
    return delays.length;
  };
  win.clearInterval = () => undefined;
  const session = await import("./session");
  const { state } = await import("./state");
  const prior = {
    autoRefresh: state.autoRefresh,
    streamStatus: state.streamStatus,
    cockpitPollTimer: state.cockpitPollTimer,
  };
  try {
    state.autoRefresh = true;
    state.streamStatus = "polling";
    state.cockpitPollTimer = undefined;
    session.scheduleCockpitPolling();
    state.cockpitPollTimer = undefined;
    state.streamStatus = "connected";
    session.scheduleCockpitPolling();
    assert.deepEqual(delays, [2_500, 45_000]);
  } finally {
    state.autoRefresh = prior.autoRefresh;
    state.streamStatus = prior.streamStatus;
    state.cockpitPollTimer = prior.cockpitPollTimer;
    dom.restore();
  }
});
