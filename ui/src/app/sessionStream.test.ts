import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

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
  const dom = installHappyDomGlobals({ url: "http://127.0.0.1:7777/" });
  try {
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
    dom.restore();
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
  }
});

test("hidden keeps the WebSocket open, suppresses background HTTP fetches, and visible triggers a refresh", async () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  const dom = installHappyDomGlobals({ url: "http://127.0.0.1:7777/" });
  try {
    let hidden = false;
    Object.defineProperty(dom.document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    const origAdd = dom.document.addEventListener.bind(dom.document);
    let visibilityAdds = 0;
    dom.document.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "visibilitychange") visibilityAdds += 1;
      origAdd(type, listener, options);
    }) as typeof dom.document.addEventListener;

    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);
    const session = await import("./session");
    const { state } = await import("./state");
    const { client } = await import("./shell");
    state.connected = true;
    state.autoRefresh = false;
    state.activeConversationId = "conv-a";
    state.sessionProjectRoot = "/work/a";
    state.cockpitPollTimer = undefined;
    FakeWebSocket.instances = [];

    let stateReads = 0;
    const originalState = client.state;
    client.state = async () => {
      stateReads += 1;
      return {
        ok: true,
        session: { conversation_id: "conv-a", title: "Session A" },
        context: { conversation_id: "conv-a" },
        nodes: [],
      };
    };

    try {
      session.installCockpitVisibilityRefresh();
      assert.equal(visibilityAdds, 1, "the visibility listener is installed once");
      session.syncEventStream();
      const first = FakeWebSocket.instances[0];
      assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
      assert.ok(first);

      // Hiding/occluding the window keeps the WS alive so panel_presence stays accurate.
      hidden = true;
      dom.document.dispatchEvent(new dom.window.Event("visibilitychange") as unknown as Event);
      assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
      assert.equal(first.closed, false);

      // WebSocket invalidations arriving while hidden must not trigger background HTTP fetches.
      first.onmessage?.({
        data: JSON.stringify({ id: 1, type: "task", conversation_id: "conv-a", data: {} }),
      } as MessageEvent);
      await new Promise((resolve) => setTimeout(resolve, 180));
      assert.equal(stateReads, 0, "hidden panel suppresses background HTTP fetches on WS events");

      // Returning visible triggers a state refresh while keeping polling off when autoRefresh=false.
      hidden = false;
      dom.document.dispatchEvent(new dom.window.Event("visibilitychange") as unknown as Event);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
      assert.equal(first.closed, false);
      assert.equal(stateReads, 1, "returning visible triggers a single state refresh");
      assert.equal(state.cockpitPollTimer, undefined);

      // Actual panel close (pagehide) still closes the WebSocket immediately.
      dom.window.dispatchEvent(new dom.window.Event("pagehide"));
      assert.equal(first.closed, true);
      assert.equal(first.closeReason, "pagehide");
      session.pauseEventStream();
    } finally {
      client.state = originalState;
    }
  } finally {
    dom.restore();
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
  const dom = installHappyDomGlobals();
  try {
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);

    const session = await import("./session");
    const { state } = await import("./state");
    const { client } = await import("./shell");
    const { SidePanel } = await import("../sidePanel");
    state.connected = true;
    state.autoRefresh = false;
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

    const panel = new SidePanel(app);
    panel.update(session.sidePanelView());
    const loading = app.querySelector<HTMLElement>("[data-side-loading]");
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
    dom.restore();
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
  }
});

test("cockpit polling runs at 2.5s while the stream is offline and 45s once connected", async () => {
  const dom = installHappyDomGlobals();
  const win = dom.window as unknown as Record<string, unknown>;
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

test("hiding the panel aborts in-flight cockpit polls and online checks WS health", async () => {
  class WakeWebSocket extends FakeWebSocket {
    readyState = 1;
    sent: string[] = [];
    send(data: string): void {
      this.sent.push(data);
    }
  }
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = WakeWebSocket;
  const dom = installHappyDomGlobals({ url: "http://127.0.0.1:7777/" });
  try {
    let hidden = false;
    Object.defineProperty(dom.document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);
    const session = await import("./session");
    const { state } = await import("./state");
    const { client } = await import("./shell");
    state.connected = true;
    state.autoRefresh = false;
    state.activeConversationId = "conv-wake";
    state.sessionProjectRoot = "/work/wake";
    state.toolError = "";
    FakeWebSocket.instances = [];

    const signals: AbortSignal[] = [];
    const originalState = client.state;
    client.state = (_args = {}, init: RequestInit = {}) => {
      if (init.signal) signals.push(init.signal);
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    };

    try {
      session.installCockpitVisibilityRefresh();
      session.syncEventStream();
      const ws = FakeWebSocket.instances[0] as WakeWebSocket;
      assert.ok(ws);
      ws.onopen?.(new Event("open"));

      // Start an in-flight poll, then hide the panel -> fetch is aborted cleanly without error banner.
      const inFlight = session.fetchCockpitState({ force: true });
      await Promise.resolve();
      assert.equal(signals.length, 1);
      assert.equal(signals[0]?.aborted, false);
      hidden = true;
      dom.document.dispatchEvent(new dom.window.Event("visibilitychange") as unknown as Event);
      await inFlight;
      assert.equal(signals[0]?.aborted, true, "hiding panel aborts in-flight cockpit poll");
      assert.equal(state.toolError, "", "intentional abort must not flash a transport error");

      // Online event after OS sleep probes WS health immediately.
      hidden = false;
      dom.window.dispatchEvent(new dom.window.Event("online"));
      assert.deepEqual(ws.sent, [JSON.stringify({ type: "ping" })]);
      session.cockpitFetcher.abort();
      session.pauseEventStream();
    } finally {
      client.state = originalState;
    }
  } finally {
    dom.restore();
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
  }
});
