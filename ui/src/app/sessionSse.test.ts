import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(): void {}
  close(): void {
    this.closed = true;
  }
}

afterEach(() => {
  FakeEventSource.instances = [];
});

test("hidden pauses the SSE stream and visible resumes it with the active scope", async () => {
  const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  const originalFetch = globalThis.fetch;
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
    text: async () => "",
  })) as unknown as typeof fetch;
  try {
    const { installMiniDom } = await import("../../../tests/helpers/miniDom");
    const dom = installMiniDom();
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
    const first = FakeEventSource.instances[0];
    assert.ok(first);

    session.pauseEventStream();
    assert.equal(first.closed, true);
    assert.equal(session.activeEventStreamKey(), null);

    session.resumeEventStream();
    assert.equal(session.activeEventStreamKey(), "conv-a|/work/a");
    assert.equal(FakeEventSource.instances.length, 2);
    assert.equal(FakeEventSource.instances[1]?.closed, false);
    session.pauseEventStream();
  } finally {
    (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
  }
});
