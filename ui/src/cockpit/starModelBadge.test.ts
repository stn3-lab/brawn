import { test } from "vitest";
import assert from "node:assert/strict";
import { h, render } from "preact";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";
import { StarModelBadgeView } from "../components/starmap/OrbCanvas";
import { providerFor } from "./contract/lifecycle";

test("the .gi-star-model badge hides for unknown models and reuses the slot", () => {
  const dom = installHappyDomGlobals();
  const host = dom.document.createElement("button") as unknown as HTMLElement;
  dom.document.body.append(host as unknown as Node);
  try {
    render(
      h(StarModelBadgeView, {
        provider: providerFor({ modelProvider: "", model: "" }),
        model: "",
      }),
      host,
    );
    const badge = host.querySelector<HTMLElement>("[data-star-model]");
    assert.ok(badge);
    assert.equal(badge.getAttribute("class"), "gi-star-model");
    assert.equal(badge.hidden, true);
    assert.equal(badge.innerHTML, "");
    assert.equal(badge.title, "");

    render(
      h(StarModelBadgeView, {
        provider: providerFor({ modelProvider: "deepseek", model: "auto/deepseek-v4.1-flash" }),
        model: "auto/deepseek-v4.1-flash",
      }),
      host,
    );
    assert.equal(host.querySelector("[data-star-model]"), badge, "slot element is reused in place");
    assert.equal(badge.hidden, false);
    assert.match(badge.innerHTML, /M23\.748 4\.651/);
    assert.equal(badge.title, "DeepSeek · auto/deepseek-v4.1-flash");

    render(
      h(StarModelBadgeView, {
        provider: providerFor({ modelProvider: "", model: "unknown-model" }),
        model: "unknown-model",
      }),
      host,
    );
    assert.equal(host.querySelector("[data-star-model]"), badge);
    assert.equal(badge.hidden, true);
    assert.equal(badge.innerHTML, "");
    assert.equal(badge.title, "");
  } finally {
    render(null, host);
    dom.restore();
  }
});

test("codex and o-series model ids classify as OpenAI on the badge", () => {
  assert.equal(providerFor({ modelProvider: "", model: "codex-mini-latest" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "auto/o3-mini" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "openai/o4-mini" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "no1thing" }), "");

  const dom = installHappyDomGlobals();
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as unknown as Node);
  try {
    render(
      h(StarModelBadgeView, {
        provider: providerFor({ modelProvider: "", model: "codex-mini-latest" }),
        model: "codex-mini-latest",
      }),
      host,
    );
    const badge = host.querySelector<HTMLElement>("[data-star-model]")!;
    assert.equal(badge.hidden, false);
    assert.equal(badge.title, "OpenAI · codex-mini-latest");

    render(
      h(StarModelBadgeView, {
        provider: providerFor({ modelProvider: "", model: "auto/o3-mini" }),
        model: "auto/o3-mini",
      }),
      host,
    );
    assert.equal(badge.hidden, false);
    assert.equal(badge.title, "OpenAI · auto/o3-mini");
  } finally {
    render(null, host);
    dom.restore();
  }
});
