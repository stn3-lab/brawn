import { test } from "vitest";
import assert from "node:assert/strict";

import { installMiniDom, flush } from "../../../tests/helpers/miniDom";
import {
  HttpDaemonClient,
  type TelemetryRequest,
  type TelemetrySource,
} from "../cockpit/httpClient";
import { StatsView } from "./statsView";

test("StatsView renders metrics from /api/stats envelope and loads step detail on row click", async () => {
  const dom = installMiniDom();
  const doc = dom.document as unknown as {
    addEventListener: () => void;
    removeEventListener: () => void;
  };
  doc.addEventListener = () => undefined;
  doc.removeEventListener = () => undefined;

  const root = dom.document.createElement("div");
  dom.document.body.append(root);

  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    requestedUrls.push(url);
    if (url.startsWith("/api/auth/session")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.startsWith("/api/stats")) {
      return new Response(
        JSON.stringify({
          surface: "trajectory",
          conversation_id: "conv-stats-1",
          title: "Billing Audit",
          project_name: "billing",
          stats: {
            turns: 1,
            steps: 2,
            llm_ms: 1400,
            tool_ms: 600,
            ttft_ms: 350,
            ttft_steps: 1,
            decode_ms: 1000,
            decode_tokens: 120,
            input_tokens: 4000,
            cache_read_tokens: 3000,
            output_tokens: 120,
            total_prompt_tokens: 7000,
            cache_hit_rate: 0.75,
            estimated: false,
            by_kind: { tool: 1 },
            by_turn: [
              {
                turn_number: 1,
                kind: "turn",
                label: "Audit invoice",
                started_at: "2026-12-14T10:00:00Z",
                ended_at: "2026-12-14T10:00:02Z",
                wall_ms: 2000,
                steps: 2,
                context_tokens: 7000,
                context_cumulative_tokens: 7000,
                input_tokens: 4000,
                cache_read_tokens: 3000,
                output_tokens: 120,
                total_prompt_tokens: 7000,
                cache_hit_rate: 0.75,
                llm_ms: 1400,
                tool_ms: 600,
                ttft_ms: 350,
                ttft_steps: 1,
                decode_ms: 1000,
                decode_tokens: 120,
                tps: 120,
                tool_calls: [{ name: "read_file", count: 1 }],
                tool_errors: 0,
                events: [],
                step_details: [
                  {
                    step_index: 5,
                    kind: "tool",
                    label: "read_file",
                    detail: "ledger.ts",
                    status: "done",
                    started_at: "2026-12-14T10:00:01Z",
                    context_tokens: 7000,
                    output_tokens: 120,
                    cache_read_tokens: 3000,
                    cache_hit_rate: 0.75,
                    ttft_ms: 350,
                    model_ms: 1400,
                    decode_ms: 1000,
                    decode_tokens: 120,
                    tps: 120,
                    timing_native: true,
                    tool_ms: 600,
                    wall_ms: 2000,
                    tool_calls: [{ name: "read_file", count: 1 }],
                    tool_errors: 0,
                    tool_pending: 0,
                  },
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("/api/trajectory/step")) {
      return new Response(
        JSON.stringify({
          surface: "trajectory_step",
          conversation_id: "conv-stats-1",
          step_index: 5,
          kind: "tool",
          type: "tool_call",
          label: "read_file",
          created_at: "2026-12-14T10:00:01Z",
          duration_ms: 600,
          duration_estimated: false,
          model: "claude-sonnet",
          status: "done",
          text: "Loaded ledger.ts cleanly",
          tool_calls: [],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }) as typeof fetch;

  try {
    const client = new HttpDaemonClient({ sidecar: null, fetchImpl });
    await client.connect();

    const view = new StatsView(root as unknown as HTMLElement, {
      source: client,
      projectRoot: "/work/billing",
      conversationId: "conv-stats-1",
    });
    await flush(8);

    assert.match(root.innerHTML, /Billing Audit/);
    assert.match(root.innerHTML, /billing/);
    assert.match(root.innerHTML, /read_file/);

    const stepRow = root.querySelector('[data-st-step="5"]');
    assert.ok(stepRow, "step row should render for the latest expanded turn");
    stepRow.click();
    await flush(8);

    assert.ok(
      requestedUrls.some((url) =>
        url.includes("/api/trajectory/step?conversation_id=conv-stats-1&step_index=5"),
      ),
      `expected /api/trajectory/step request, got: ${requestedUrls.join(", ")}`,
    );
    assert.match(root.innerHTML, /Loaded ledger\.ts cleanly/);

    view.dispose();
  } finally {
    dom.restore();
  }
});

test("StatsView By Model aggregates main-brain steps with every executor source", async () => {
  const dom = installMiniDom();
  const doc = dom.document as unknown as {
    addEventListener: () => void;
    removeEventListener: () => void;
  };
  doc.addEventListener = () => undefined;
  doc.removeEventListener = () => undefined;
  const root = dom.document.createElement("div");
  dom.document.body.append(root);

  const executor = (
    name: "agy" | "dsh" | "claude" | "codex",
    model: string,
  ): Record<string, unknown> => ({
    job_id: `job-${name}`,
    title: `${name} subagent`,
    executor: name,
    model,
    status: "completed",
    project_name: "mix",
    project_root: null,
    created_at: "2026-12-14T10:00:01Z",
    finished_at: "2026-12-14T10:00:03Z",
    duration_ms: 2_000,
    exit_code: 0,
    input_tokens: 2_000,
    cache_read_tokens: 500,
    cache_creation_tokens: 0,
    output_tokens: 300,
    total_tokens: 2_300,
    stdout_preview: "",
    stderr_preview: "",
    stdout_lines: 0,
    stderr_lines: 0,
    event_count: 0,
  });

  const source: TelemetrySource = {
    available: true,
    trajectory: async () => ({}),
    trajectoryStep: async () => ({}),
    trajectoryExecutor: async () => ({}),
    stats: async () => ({
      surface: "trajectory",
      title: "Model Mix",
      project_name: "mix",
      model: "gemini-pro",
      stats: {
        turns: 1,
        steps: 2,
        by_turn: [
          {
            turn_number: 1,
            kind: "turn",
            label: "Plan",
            started_at: "2026-12-14T10:00:00Z",
            step_details: [
              {
                step_index: 1,
                kind: "assistant",
                label: "Plan",
                started_at: "2026-12-14T10:00:00Z",
                context_tokens: 1_000,
                cache_read_tokens: 400,
                output_tokens: 100,
                model_ms: 500,
              },
            ],
          },
        ],
      },
      executors: [
        executor("agy", "claude-opus"),
        executor("dsh", "dsh-4"),
        executor("claude", "claude-sonnet"),
        executor("codex", "codex-1"),
      ],
    }),
  };

  try {
    const view = new StatsView(root as unknown as HTMLElement, {
      source,
      projectRoot: null,
      conversationId: "conv-model",
    });
    await flush(8);

    root.querySelector('[data-st-view="model"]')!.click();
    await flush(8);

    assert.match(root.innerHTML, /Model Mix/);
    const rows = root.querySelectorAll("[data-st-model-row]");
    assert.equal(rows.length, 5, "one main-brain row plus four executor rows");
    for (const name of ["agy", "dsh", "claude", "codex"]) {
      assert.ok(
        root.querySelector(`[data-st-source="${name}"]`),
        `missing By Model row for ${name}`,
      );
    }
    assert.match(root.innerHTML, /gemini-pro/);
    assert.ok(root.querySelector(".st-source-badge.is-brain"));
    assert.match(root.innerHTML, /st-model-total/);
    view.dispose();
  } finally {
    dom.restore();
  }
});

test("StatsView handles stats payload without explicit surface via TelemetrySource", async () => {
  const dom = installMiniDom();
  const doc = dom.document as unknown as {
    addEventListener: () => void;
    removeEventListener: () => void;
  };
  doc.addEventListener = () => undefined;
  doc.removeEventListener = () => undefined;

  const root = dom.document.createElement("div");
  dom.document.body.append(root);
  const stepCalls: TelemetryRequest[] = [];

  try {
    const view = new StatsView(root as unknown as HTMLElement, {
      source: {
        available: true,
        trajectory: async () => ({}),
        trajectoryStep: async (req) => {
          stepCalls.push(req);
          return {
            surface: "trajectory_step",
            conversation_id: "conv-fallback",
            step_index: 2,
            text: "Step detail ok",
          };
        },
        trajectoryExecutor: async () => ({}),
        stats: async () => ({
          title: "Fallback Stats",
          stats: {
            turns: 1,
            steps: 1,
            by_turn: [
              {
                turn_number: 1,
                kind: "turn",
                label: "Check",
                started_at: "2026-12-14T10:00:00Z",
                step_details: [
                  {
                    step_index: 2,
                    kind: "assistant",
                    label: "Answer",
                    started_at: "2026-12-14T10:00:00Z",
                  },
                ],
              },
            ],
          },
        }),
      },
      projectRoot: null,
      conversationId: "conv-fallback",
    });
    await flush(8);
    assert.match(root.innerHTML, /Fallback Stats/);
    root.querySelector('[data-st-step="2"]')?.click();
    await flush(8);
    assert.equal(stepCalls.length, 1);
    assert.equal(stepCalls[0]?.conversation_id, "conv-fallback");
    assert.equal(stepCalls[0]?.step_index, 2);
    view.dispose();
  } finally {
    dom.restore();
  }
});
