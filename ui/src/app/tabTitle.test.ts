import { test } from "vitest";
import assert from "node:assert/strict";

import { normalizeCockpitState } from "../cockpit/cockpitContract";
import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

test("the side-panel tab title is posted only when it changes", async () => {
  const dom = installHappyDomGlobals();
  const app = dom.document.createElement("div");
  app.setAttribute("id", "app");
  dom.document.body.append(app);

  const session = await import("./session");
  const { state } = await import("./state");
  const { client } = await import("./shell");
  const calls: string[] = [];
  const original = client.setTabTitle;
  client.setTabTitle = async (title: string): Promise<void> => {
    calls.push(title);
  };
  try {
    state.connected = false;
    const alpha = normalizeCockpitState({
      session: { conversation_id: "conv-a", title: "Alpha" },
      context: { conversation_id: "conv-a" },
      nodes: [],
    });
    assert.equal(session.applyCockpitSession(alpha), true);
    assert.deepEqual(calls, ["Brawn · Alpha"]);

    // A periodic refresh with the same snapshot must not spam the host.
    assert.equal(session.applyCockpitSession(alpha), true);
    assert.equal(calls.length, 1);

    const beta = normalizeCockpitState({
      session: { conversation_id: "conv-a", title: "Beta" },
      context: { conversation_id: "conv-a" },
      nodes: [],
    });
    assert.equal(session.applyCockpitSession(beta), true);
    assert.deepEqual(calls, ["Brawn · Alpha", "Brawn · Beta"]);
  } finally {
    client.setTabTitle = original;
    dom.restore();
  }
});
