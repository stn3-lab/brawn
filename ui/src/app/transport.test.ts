// Runtime regression coverage for side-panel dashboard transport/poll safety.
//
// A transient `app_job_action` failure must never downgrade the mounted
// Cockpit. Polls send the exact active conversation and nothing else.

import { test, afterEach } from "vitest";
import assert from "node:assert/strict";

type Dict = Record<string, any>;

interface Harness {
  dom: { document: any; restore: () => void };
  shell: typeof import("./shell");
  state: typeof import("./state");
  transport: typeof import("./transport");
  calls: Array<{ name: string; arguments: Dict }>;
}

let harness: Harness | null = null;

async function setup(): Promise<Harness> {
  if (harness) return harness;
  const { installMiniDom } = await import("../../../tests/helpers/miniDom");
  const dom = installMiniDom();
  const globals = globalThis as unknown as Dict;
  const browserWindow = globals.window as Dict;
  browserWindow.setTimeout = setTimeout;
  browserWindow.clearTimeout = clearTimeout;
  browserWindow.setInterval = setInterval;
  browserWindow.clearInterval = clearInterval;
  browserWindow.requestAnimationFrame = (callback: (time: number) => void) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number;
  browserWindow.cancelAnimationFrame = (handle: number) => clearTimeout(handle);
  browserWindow.matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  browserWindow.scrollX = 0;
  browserWindow.scrollY = 0;
  browserWindow.scrollTo = () => undefined;
  globals.CSS = {
    escape: (value: string): string => String(value).replace(/["\\]/gu, "\\$&"),
  };

  const appRoot = dom.document.createElement("div");
  appRoot.setAttribute("id", "app");
  dom.document.body.append(appRoot);

  const shell = await import("./shell");
  const stateModule = await import("./state");
  const transport = await import("./transport");
  const calls: Array<{ name: string; arguments: Dict }> = [];
  (shell.app as unknown as { callServerTool: (input: Dict) => Promise<unknown> }).callServerTool =
    async (input: Dict) => {
      calls.push({ name: String(input.name), arguments: input.arguments as Dict });
      return { isError: false, structuredContent: { jobs: [], batches: [], projects: [] } };
    };

  harness = { dom, shell, state: stateModule, transport, calls };
  return harness;
}

function reset(h: Harness): void {
  const state = h.state.state;
  state.autoRefresh = false;
  if (state.pollTimer !== undefined) window.clearInterval(state.pollTimer);
  if (state.cockpitPollTimer !== undefined) window.clearInterval(state.cockpitPollTimer);
  state.pollTimer = undefined;
  state.cockpitPollTimer = undefined;
  state.polling = false;
  state.dashboardSeq = 0;
  state.surface = "side_panel";
  state.pollTool = "app_job_action_refresh";
  state.activeConversationId = "";
  state.seenPanelOpenSeq = 0;
  state.latestPanelOpen = null;
  state.displayedConversationId = "";
  state.sessionProjectRoot = "";
  state.activeProject = { projectRoot: null, projectName: null };
  state.dashboard = null;
  state.lastDashboardSignature = "";
  state.connected = true;
  state.hostCapabilities = {
    serverTools: { listChanged: false },
  } as unknown as typeof state.hostCapabilities;
  h.calls.length = 0;
}

afterEach(() => {
  if (!harness) return;
  reset(harness);
  harness.dom.restore();
  harness = null;
});

test("side-panel refresh failure falls back only to app_get_dashboard_state and never downgrades surface", async () => {
  const h = await setup();
  reset(h);
  (h.shell.app as unknown as {
    callServerTool: (input: Dict) => Promise<unknown>;
  }).callServerTool = async (input: Dict) => {
    h.calls.push({ name: String(input.name), arguments: input.arguments as Dict });
    if (input.name === "app_job_action") {
      return {
        isError: true,
        content: [{ type: "text", text: "transient backend failure" }],
      };
    }
    if (input.name === "app_get_dashboard_state") {
      return {
        isError: false,
        structuredContent: {
          surface: "inline",
          jobs: [],
          batches: [],
          projects: [],
          active_project: {},
        },
      };
    }
    throw new Error(`side-panel refresh must never call ${String(input.name)}`);
  };

  await h.transport.fetchDashboard();

  assert.deepEqual(
    h.calls.map((call) => call.name),
    ["app_job_action", "app_get_dashboard_state"],
  );
  assert.equal(h.state.state.surface, "side_panel");
  assert.equal(h.state.state.pollTool, "app_get_dashboard_state");
});

test("side-panel polls send the exact active conversation and no auto-follow fields", async () => {
  const h = await setup();
  reset(h);
  const state = h.state.state;
  state.activeProject = { projectRoot: "/p/a", projectName: "a" };

  // Unbound: no conversation id, no auto-follow/unbound_since.
  await h.transport.requestDashboard("app_job_action_refresh");
  const unbound = h.calls[0].arguments;
  assert.equal("conversation_id" in unbound, false);
  assert.equal("auto_follow" in unbound, false);
  assert.equal("unbound_since" in unbound, false);
  assert.equal(unbound.scope, "session");

  // Bound: every poll names the exact conversation.
  h.calls.length = 0;
  state.activeConversationId = "conv-a";
  state.sessionProjectRoot = "/p/a";
  await h.transport.requestDashboard("app_job_action_refresh");
  const bound = h.calls[0].arguments;
  assert.equal(bound.conversation_id, "conv-a");
  assert.equal(bound.project_root, "/p/a");
  assert.equal("auto_follow" in bound, false);
  assert.equal("unbound_since" in bound, false);
});

test("commitDashboard refuses inline downgrade and binds from panel_open", async () => {
  const h = await setup();
  reset(h);
  const state = h.state.state;
  h.transport.commitDashboard({
    surface: "inline",
    jobs: [],
    batches: [],
    projects: [],
    session: { unbound: false, conversation_id: "conv-b" },
    panel_open: { conversation_id: "conv-a", project_root: "/p/a", seq: 1 },
  });
  assert.equal(state.surface, "side_panel", "side panel must never downgrade");
  assert.equal(state.activeConversationId, "conv-a");
  assert.equal(state.seenPanelOpenSeq, 1);
  assert.equal(state.sessionProjectRoot, "/p/a");

  // A dashboard payload never moves the session by itself.
  h.transport.commitDashboard({
    surface: "side_panel",
    jobs: [],
    batches: [],
    projects: [],
    session: { unbound: false, conversation_id: "conv-b" },
  });
  assert.equal(state.activeConversationId, "conv-a");

  // A different conversation's newer panel_open from a background poll must
  // not hijack Panel A; it consumes the sequence but keeps the binding.
  h.transport.commitDashboard({
    surface: "side_panel",
    jobs: [],
    batches: [],
    projects: [],
    session: { unbound: false, conversation_id: "conv-a" },
    panel_open: { conversation_id: "conv-b", project_root: "/p/b", seq: 2 },
  });
  assert.equal(state.activeConversationId, "conv-a");
  assert.equal(
    state.seenPanelOpenSeq,
    1,
    "the ignored foreign sequence is not consumed",
  );
  assert.equal(state.latestPanelOpen?.seq, 2);

  // An unbound panel still adopts a newer open from this window.
  state.activeConversationId = "";
  state.sessionProjectRoot = "";
  state.displayedConversationId = "";
  state.sessionGeneration += 1;
  h.transport.commitDashboard({
    surface: "side_panel",
    jobs: [],
    batches: [],
    projects: [],
    session: { unbound: false, conversation_id: "conv-b" },
    panel_open: { conversation_id: "conv-c", project_root: "/p/c", seq: 3 },
  });
  assert.equal(state.activeConversationId, "conv-c");
});

test("commitDashboard refreshes only when the dashboard signature actually changes", async () => {
  const h = await setup();
  reset(h);
  const state = h.state.state;
  const payload = {
    jobs: [{ job_id: "a", status: "running" }],
    batches: [{ batch_id: "b" }],
    projects: [],
  };
  h.transport.commitDashboard(payload);
  const first = state.lastDashboardSignature;
  assert.notEqual(first, "");
  h.transport.commitDashboard(payload);
  assert.equal(state.lastDashboardSignature, first);
  h.transport.commitDashboard({
    ...payload,
    jobs: [{ job_id: "a", status: "completed" }],
  });
  assert.notEqual(state.lastDashboardSignature, first);
});
