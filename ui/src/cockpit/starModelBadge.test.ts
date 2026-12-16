import { test } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";
import { applyStarModelBadge } from "./miniTopo";
import { providerFor } from "./contract/lifecycle";

test("the .gi-star-model badge hides for unknown models and reuses the slot", () => {
  const dom = installHappyDomGlobals();
  const host = dom.document.createElement("button");
  host.innerHTML = '<span class="gi-star-model" data-star-model hidden></span>';
  const badge = host.querySelector("[data-star-model]") as unknown as HTMLElement;
  assert.ok(badge);
  assert.equal(badge.getAttribute("class"), "gi-star-model");
  try {
    applyStarModelBadge(badge, providerFor({ modelProvider: "", model: "" }), "");
    assert.equal(badge.hidden, true);
    assert.equal(badge.innerHTML, "");
    assert.equal(badge.title, "");

    applyStarModelBadge(
      badge,
      providerFor({ modelProvider: "deepseek", model: "auto/deepseek-v4.1-flash" }),
      "auto/deepseek-v4.1-flash",
    );
    assert.equal(badge.hidden, false);
    assert.match(badge.innerHTML, /M23\.748 4\.651/);
    assert.equal(badge.title, "DeepSeek · auto/deepseek-v4.1-flash");

    applyStarModelBadge(badge, providerFor({ modelProvider: "", model: "unknown-model" }), "unknown-model");
    assert.equal(badge.hidden, true);
    assert.equal(badge.innerHTML, "");
    assert.equal(badge.title, "");
  } finally {
    dom.restore();
  }
});

test("codex and o-series model ids classify as OpenAI on the badge", () => {
  assert.equal(providerFor({ modelProvider: "", model: "codex-mini-latest" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "auto/o3-mini" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "openai/o4-mini" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "no1thing" }), "");

  const dom = installHappyDomGlobals();
  const badge = dom.document.createElement("span") as unknown as HTMLElement;
  try {
    applyStarModelBadge(badge, providerFor({ modelProvider: "", model: "codex-mini-latest" }), "codex-mini-latest");
    assert.equal(badge.hidden, false);
    assert.equal(badge.title, "OpenAI · codex-mini-latest");

    applyStarModelBadge(badge, providerFor({ modelProvider: "", model: "auto/o3-mini" }), "auto/o3-mini");
    assert.equal(badge.hidden, false);
    assert.equal(badge.title, "OpenAI · auto/o3-mini");
  } finally {
    dom.restore();
  }
});
