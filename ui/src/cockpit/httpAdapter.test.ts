import { test } from "vitest";
import assert from "node:assert/strict";

import { HttpCockpitAdapter, type HttpCockpitHost } from "./httpAdapter";
import type { HttpDaemonClient } from "./httpClient";

function hostWith(client: Record<string, unknown>): HttpCockpitHost {
  return {
    client: client as unknown as HttpDaemonClient,
    dashboard: () => null,
    cockpitState: () => null,
    refresh: async () => undefined,
    notify: () => undefined,
    openFullPanel: () => undefined,
  };
}

test("settings reset accepts the wrapped { ok, settings } response", async () => {
  const adapter = new HttpCockpitAdapter(
    hostWith({
      resetSettings: async () => ({
        ok: true,
        settings: { delegation_granularity: "coarse", context_warn_pct: 60 },
      }),
    }),
  );
  const result = await adapter.resetSettings();
  assert.equal(result.state, null);
  assert.ok(result.settings);
  assert.equal(result.settings.delegationGranularity, "coarse");
  assert.equal(result.settings.contextWarnPct, 60);
});

test("job details and pending actions use their REST methods", async () => {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const adapter = new HttpCockpitAdapter(
    hostWith({
      taskDetails: async (...args: unknown[]) => {
        calls.push({ name: "details", args });
        return {
          details: {
            last_message: "done",
            changed_files: [{ path: "src/a.ts" }],
          },
        };
      },
      taskActionList: async (...args: unknown[]) => {
        calls.push({ name: "action", args });
        return { ok: true };
      },
    }),
  );
  const details = await adapter.getJobDetails("job-1");
  assert.equal(details?.summary, "done");
  assert.deepEqual(details?.changed_files, ["src/a.ts"]);

  await adapter.reportPending(["p-1", "p-2"]);
  await adapter.dismissPending(["p-3"]);
  await adapter.holdPending(["p-4"]);
  assert.deepEqual(
    calls.filter((call) => call.name === "action").map((call) => call.args[0]),
    ["report-pending", "dismiss-pending", "hold-pending"],
  );
});

test("settings update tolerates a flat settings response as well", async () => {
  const adapter = new HttpCockpitAdapter(
    hostWith({
      settings: async () => ({ delegation_granularity: "fine", context_warn_pct: 70 }),
    }),
  );
  const result = await adapter.updateSettings({ context_warn_pct: 70 });
  assert.equal(result.state, null);
  assert.ok(result.settings);
  assert.equal(result.settings.delegationGranularity, "fine");
  assert.equal(result.settings.contextWarnPct, 70);
});
