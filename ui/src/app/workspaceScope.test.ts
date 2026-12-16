import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { HttpDaemonClient } from "../cockpit/httpClient";
import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

type SessionModule = typeof import("./session");
type StateModule = typeof import("./state");
let session: SessionModule | null = null;
let stateModule: StateModule | null = null;

afterEach(() => {
  session = null;
  stateModule = null;
});

test("a host workspace switch reconciles the active project even after a session loaded", async () => {
  const dom = installHappyDomGlobals();
  try {
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);
    session = await import("./session");
    stateModule = await import("./state");
    const { state } = stateModule;
    state.activeConversationId = "conv-a";
    state.sessionProjectRoot = "/work/a";
    state.activeProject = { projectRoot: "/work/a", projectName: "a" };
    const generation = state.sessionGeneration;

    session.applyWorkspaceProjectRoot("/work/b");

    assert.equal(state.sessionProjectRoot, "/work/b");
    assert.equal(state.activeProject.projectRoot, "/work/b");
    assert.equal(state.activeProject.projectName, "b");
    assert.equal(state.sessionGeneration, generation + 1);
    assert.equal(state.cockpitState, null, "stale scoped state must be dropped");
  } finally {
    dom.restore();
  }
});

test("a never-settling host workspace probe cannot block a live workspace switch", async () => {
  const bridge: { emit: ((uris: string[]) => void) | null } = { emit: null };
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      // Antigravity only resolves this after a workspace-change push.
      getWorkspaceUris: () => new Promise<string[]>(() => undefined),
      onWorkspaceChange: (handler) => {
        bridge.emit = handler;
        return () => {
          bridge.emit = null;
        };
      },
    },
    workspaceProbeTimeoutMs: 10,
  });
  await client.connect();
  const roots: string[] = [];
  client.onWorkspaceChange((root) => roots.push(root));

  // A host push still lands immediately while the probe promise is pending.
  bridge.emit?.(["file:///work/one"]);
  assert.equal(client.projectRoot, "/work/one");
  assert.deepEqual(roots, ["/work/one"]);

  const started = Date.now();
  await client.refreshWorkspaceFromHost();
  assert.ok(Date.now() - started < 500, "the probe must be bounded");
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function bridgeClient(getWorkspaceUris: () => Promise<string[]>): {
  client: HttpDaemonClient;
  emit: (uris: string[]) => void;
} {
  const bridge: { emit: ((uris: string[]) => void) | null } = { emit: null };
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      getWorkspaceUris,
      onWorkspaceChange: (handler) => {
        bridge.emit = handler;
        return () => {
          bridge.emit = null;
        };
      },
    },
    workspaceProbeTimeoutMs: 30,
  });
  return {
    client,
    emit: (uris) => bridge.emit?.(uris),
  };
}

test("a slow getWorkspaceUris resolution applies once the boot race expires", async () => {
  const probe = deferred<string[]>();
  const { client } = bridgeClient(() => probe.promise);
  await client.connect();
  const roots: string[] = [];
  client.onWorkspaceChange((root) => roots.push(root));

  await client.refreshWorkspaceFromHost();
  assert.equal(client.projectRoot, "", "the 30ms boot race must not block first paint");

  probe.resolve(["file:///workspace/late"]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.projectRoot, "/workspace/late");
  assert.deepEqual(roots, ["/workspace/late"]);
});

test("a live workspace push supersedes a slower getWorkspaceUris resolution", async () => {
  const probe = deferred<string[]>();
  const { client, emit } = bridgeClient(() => probe.promise);
  await client.connect();
  const roots: string[] = [];
  client.onWorkspaceChange((root) => roots.push(root));

  const refresh = client.refreshWorkspaceFromHost();
  emit(["file:///workspace/live"]);
  probe.resolve(["file:///workspace/late"]);
  await refresh;
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(client.projectRoot, "/workspace/live");
  assert.deepEqual(roots, ["/workspace/live"], "the stale probe must not clobber the push");
});
