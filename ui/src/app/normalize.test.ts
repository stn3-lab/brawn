import { test } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

test("model labels never invent a model when the job has none", async () => {
  const dom = installHappyDomGlobals();
  const app = dom.document.createElement("div");
  app.setAttribute("id", "app");
  dom.document.body.append(app);
  try {
    const { normalizeJob, resolveModelLabel } = await import("./normalize");
    assert.equal(resolveModelLabel({}), "");
    assert.equal(resolveModelLabel({ model: "deepseek-v4.1-flash" }), "deepseek-v4.1-flash");
    assert.equal(resolveModelLabel({ resolved_model: "gpt-5-codex", model: "old" }), "gpt-5-codex");

    const job = normalizeJob({ job_id: "codex-empty", executor: "codex", status: "running" });
    assert.ok(job);
    assert.equal(job.modelProvider, "");
    assert.equal(job.modelLabel, "");
    assert.equal(job.model, "");

    const anthropic = normalizeJob({
      job_id: "codex-anthropic",
      executor: "codex",
      status: "running",
      model_provider: "anthropic",
    });
    assert.equal(anthropic?.modelProvider, "anthropic");
    const google = normalizeJob({
      job_id: "codex-google",
      executor: "codex",
      status: "running",
      model_provider: "google",
    });
    assert.equal(google?.modelProvider, "google");
  } finally {
    dom.restore();
  }
});
