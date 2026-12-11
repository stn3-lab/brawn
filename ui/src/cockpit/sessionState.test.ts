// Side-panel selection rules and adapter request shape. These are pure UI
// contracts: an explicit active id is always forwarded and unbound polls never
// send auto-follow/unbound clocse fields.

import { test } from "vitest";
import assert from "node:assert/strict";

import {
  advanceSessionSelection,
  applySessionResponseWithTransient,
  captureSessionRequest,
  conversationRequestId,
  createSessionSelection,
  hostConversationIdFromContext,
  isSessionRequestCurrent,
  resetTransientUiSelection,
  shouldHydrateCachedSession,
} from "./sessionState";

test("a backend response displays its conversation but never changes the active id", () => {
  const transition = applySessionResponseWithTransient(
    {
      activeConversationId: "conv-b",
      displayedConversationId: "conv-b",
      sideDetailOpen: true,
      selectedJobId: "job-1",
      drawerOpen: true,
      sideTab: "files",
    },
    { conversationId: "conv-a" },
  );
  assert.equal(transition.result.activeConversationId, "conv-b");
  assert.equal(transition.result.displayedConversationId, "conv-a");
  assert.equal(transition.result.resetTransient, true);
  assert.equal(transition.state.sideDetailOpen, false);
  assert.equal(transition.state.selectedJobId, "");
});

test("request tokens reject a stale generation or a different active conversation", () => {
  const selection = createSessionSelection("conv-a", "/p/a");
  const token = captureSessionRequest(selection);
  assert.equal(conversationRequestId(token.activeConversationId), "conv-a");
  assert.equal(isSessionRequestCurrent(token, selection), true);
  assert.equal(
    isSessionRequestCurrent(token, { ...selection, generation: 1 }),
    false,
  );
  assert.equal(
    isSessionRequestCurrent(token, { ...selection, activeConversationId: "conv-b" }),
    false,
  );
  assert.equal(
    isSessionRequestCurrent(token, { ...selection, projectRoot: "/p/b" }),
    false,
  );
});

test("selecting a conversation advances the selection and carries its project", () => {
  const first = createSessionSelection("conv-a", "/p/a");
  const next = advanceSessionSelection(first, "conv-b", "/p/b");
  assert.equal(next.generation, first.generation + 1);
  assert.equal(next.activeConversationId, "conv-b");
  assert.equal(next.projectRoot, "/p/b");
  assert.equal(advanceSessionSelection(next, "conv-b", "/p/b"), next);
});

test("transient UI reset clears conversation-scoped selections", () => {
  const next = resetTransientUiSelection({
    sideDetailOpen: true,
    selectedJobId: "job",
    drawerOpen: true,
    sideTab: "logs",
    expandedGraphRows: ["a"],
    hoverPopoverId: "x",
  });
  assert.equal(next.sideDetailOpen, false);
  assert.equal(next.selectedJobId, "");
  assert.equal(next.drawerOpen, false);
  assert.equal(next.sideTab, "overview");
  assert.deepEqual(next.expandedGraphRows, []);
  assert.equal(next.hoverPopoverId, null);
});

test("cached snapshots hydrate only for the exact active conversation", () => {
  assert.equal(shouldHydrateCachedSession("conv-a", "conv-a"), true);
  assert.equal(shouldHydrateCachedSession("conv-a", "conv-b"), false);
  assert.equal(shouldHydrateCachedSession("", "conv-a"), false);
});

test("host metadata extracts a conversation id from nested context", () => {
  assert.equal(hostConversationIdFromContext({ cascadeId: "conv-a" }), "conv-a");
  assert.equal(
    hostConversationIdFromContext({ ui: { meta: { session_id: "conv-b" } } }),
    "conv-b",
  );
  assert.equal(hostConversationIdFromContext({ theme: "dark" }), null);
});
