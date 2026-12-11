import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

type SessionModule = typeof import("./session");
type StateModule = typeof import("./state");
let session: SessionModule | null = null;
let stateModule: StateModule | null = null;

afterEach(() => {
  session = null;
  stateModule = null;
});

test("a host workspace switch reconciles the active project even after a session loaded", async () => {
  const { installMiniDom } = await import("../../../tests/helpers/miniDom");
  const dom = installMiniDom();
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
});
