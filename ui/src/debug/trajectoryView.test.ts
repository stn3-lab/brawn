import { test } from "vitest";
import assert from "node:assert/strict";

import { installMiniDom, flush, MiniElement } from "../../../tests/helpers/miniDom";
import type { TelemetrySource } from "../cockpit/httpClient";
import { TrajectoryView } from "./trajectoryView";

function samplePayload(): Record<string, unknown> {
  return {
    surface: "trajectory",
    generated_at: "2026-12-14T00:00:00Z",
    conversation_id: "conv-tj-1",
    title: "Trajectory Test",
    project_name: "demo",
    project_root: "/work/demo",
    model: "claude-sonnet",
    total_steps: 4,
    returned_steps: 4,
    truncated: false,
    turns: [
      {
        id: "turn-1",
        turn_number: 1,
        kind: "turn",
        label: "Run checks",
        started_at: "2026-12-14T00:00:00Z",
        ended_at: "2026-12-14T00:00:04Z",
        steps: [
          {
            step_index: 1,
            kind: "user",
            label: "Run checks",
            created_at: "2026-12-14T00:00:00Z",
          },
          {
            step_index: 2,
            kind: "assistant",
            label: "Calling tool",
            created_at: "2026-12-14T00:00:01Z",
            duration_ms: 500,
            tool_calls: [
              {
                name: "run_command",
                label: "run_command",
                args_preview: "npm test",
                status: "done",
                result_step_index: 3,
              },
            ],
          },
          {
            step_index: 3,
            kind: "tool",
            label: "run_command",
            preview: "ok",
            created_at: "2026-12-14T00:00:02Z",
            duration_ms: 1000,
          },
          {
            step_index: 4,
            kind: "subtool",
            label: "sub_check",
            preview: "passed",
            parent_step_index: 3,
            depth: 2,
            created_at: "2026-12-14T00:00:03Z",
            duration_ms: 300,
          },
        ],
      },
    ],
    stats: { turns: 1, steps: 4, by_turn: [] },
    conversations: [],
    executors: [],
  };
}

test("TrajectoryView keeps calls/subcalls collapse sets independent and syncs toolbar aria-pressed", async () => {
  const dom = installMiniDom();
  const proto = MiniElement.prototype as unknown as {
    style?: Record<string, unknown>;
    after?: (this: MiniElement, node: MiniElement) => void;
    remove?: (this: MiniElement) => void;
  };
  const prevStyle = proto.style;
  const prevAfter = proto.after;
  const prevRemove = proto.remove;
  Object.defineProperty(MiniElement.prototype, "style", {
    configurable: true,
    get() {
      const target = this as Record<symbol, Record<string, unknown>>;
      const key = Symbol.for("miniDomStyle");
      if (!target[key]) {
        target[key] = { setProperty: () => undefined };
      }
      return target[key];
    },
  });
  proto.after = function after(this: MiniElement, node: MiniElement) {
    this.parent?.append(node);
  };
  proto.remove = function remove(this: MiniElement) {
    this.parent?.removeChild(this);
  };

  const root = dom.document.createElement("div");
  dom.document.body.append(root);
  const source: TelemetrySource = {
    available: true,
    trajectory: async () => samplePayload(),
    trajectoryStep: async () => ({}),
    trajectoryExecutor: async () => ({}),
    stats: async () => ({}),
  };

  try {
    const view = new TrajectoryView(root as unknown as HTMLElement, {
      source,
      projectRoot: "/work/demo",
      conversationId: "conv-tj-1",
    });
    await flush(8);

    const durationBtn = root.querySelector("[data-tj-duration]");
    const turnsBtn = root.querySelector("[data-tj-toggle-turns]");
    const callsBtn = root.querySelector("[data-tj-toggle-calls]");
    const subcallsBtn = root.querySelector("[data-tj-toggle-subcalls]");
    assert.ok(durationBtn && turnsBtn && callsBtn && subcallsBtn);

    // Initial duration button matches default actualDuration = false and updates title on toggle.
    assert.equal(durationBtn.getAttribute("aria-pressed"), "false");
    const initialTitle = durationBtn.getAttribute("title");
    durationBtn.click();
    assert.equal(durationBtn.getAttribute("aria-pressed"), "true");
    assert.notEqual(
      durationBtn.getAttribute("title"),
      initialTitle,
      "toggled duration button must have a distinct tooltip title",
    );

    // Collapse calls: calls aria-pressed becomes true while subcalls remain expanded.
    assert.equal(callsBtn.getAttribute("aria-pressed"), "false");
    assert.equal(subcallsBtn.getAttribute("aria-pressed"), "false");
    assert.ok(root.querySelector('[data-tj-step="4"]'), "subtool row starts visible");

    callsBtn.click();
    assert.equal(callsBtn.getAttribute("aria-pressed"), "true");
    assert.equal(subcallsBtn.getAttribute("aria-pressed"), "false");
    assert.ok(root.innerHTML.includes("tj-calls is-collapsed"));
    assert.ok(root.querySelector('[data-tj-step="4"]'), "collapsing calls must not collapse subcalls");

    // Collapse subcalls: subcalls aria-pressed becomes true while calls STAY collapsed.
    subcallsBtn.click();
    assert.equal(subcallsBtn.getAttribute("aria-pressed"), "true");
    assert.equal(callsBtn.getAttribute("aria-pressed"), "true");
    assert.equal(root.querySelector('[data-tj-step="4"]'), null, "subtool row is hidden");
    assert.ok(root.innerHTML.includes("tj-calls is-collapsed"), "calls stay collapsed");

    // Expand calls: subcalls STAY collapsed.
    callsBtn.click();
    assert.equal(callsBtn.getAttribute("aria-pressed"), "false");
    assert.equal(subcallsBtn.getAttribute("aria-pressed"), "true");
    assert.equal(root.querySelector('[data-tj-step="4"]'), null, "subcalls stay collapsed");

    // Toggle turns updates aria-pressed.
    turnsBtn.click();
    assert.equal(turnsBtn.getAttribute("aria-pressed"), "true");
    turnsBtn.click();
    assert.equal(turnsBtn.getAttribute("aria-pressed"), "false");

    view.dispose();
  } finally {
    if (prevStyle === undefined) delete proto.style;
    else proto.style = prevStyle;
    if (prevAfter === undefined) delete proto.after;
    else proto.after = prevAfter;
    if (prevRemove === undefined) delete proto.remove;
    else proto.remove = prevRemove;
    dom.restore();
  }
});

test("TrajectoryView renders subagent rows inline after their dispatch call and adds a Sub lane", async () => {
  const dom = installMiniDom();
  const proto = MiniElement.prototype as unknown as {
    style?: Record<string, unknown>;
    after?: (this: MiniElement, node: MiniElement) => void;
    remove?: (this: MiniElement) => void;
  };
  const prevStyle = proto.style;
  const prevAfter = proto.after;
  const prevRemove = proto.remove;
  Object.defineProperty(MiniElement.prototype, "style", {
    configurable: true,
    get() {
      const target = this as Record<symbol, Record<string, unknown>>;
      const key = Symbol.for("miniDomStyle");
      if (!target[key]) target[key] = { setProperty: () => undefined };
      return target[key];
    },
  });
  proto.after = function after(this: MiniElement, node: MiniElement) {
    this.parent?.append(node);
  };
  proto.remove = function remove(this: MiniElement) {
    this.parent?.removeChild(this);
  };

  const payload = samplePayload();
  const turn = (payload.turns as Array<Record<string, any>>)[0]!;
  const steps = turn.steps as Array<Record<string, any>>;
  steps[1]!.tool_calls = [
    {
      name: "dispatch_task",
      label: "dispatch_task",
      args_preview: '{"job_id":"job-9"}',
      status: "done",
      result_step_index: 3,
    },
  ];
  payload.executors = [
    {
      job_id: "job-9",
      title: "Subagent run",
      executor: "agy",
      model: "claude-opus",
      status: "completed",
      project_name: "demo",
      project_root: "/work/demo",
      created_at: "2026-12-14T00:00:01Z",
      finished_at: "2026-12-14T00:00:03Z",
      duration_ms: 2_000,
      input_tokens: 900,
      cache_read_tokens: 100,
      cache_creation_tokens: 0,
      output_tokens: 200,
      total_tokens: 1_100,
    },
  ];

  const root = dom.document.createElement("div");
  dom.document.body.append(root);
  const source: TelemetrySource = {
    available: true,
    trajectory: async () => payload,
    trajectoryStep: async () => ({}),
    trajectoryExecutor: async () => ({}),
    stats: async () => ({}),
  };

  try {
    const view = new TrajectoryView(root as unknown as HTMLElement, {
      source,
      projectRoot: "/work/demo",
      conversationId: "conv-tj-1",
    });
    await flush(8);

    const html = root.innerHTML;
    assert.ok(html.includes('data-tj-executor="job-9"'), "subagent row renders inline in the ledger");
    assert.ok(!html.includes("tj-executors"), "floating executor cards are gone");
    const dispatchAt = html.indexOf('data-tj-step="2"');
    const executorAt = html.indexOf('data-tj-executor="job-9"');
    const nextStepAt = html.indexOf('data-tj-step="3"');
    assert.ok(dispatchAt >= 0 && executorAt > dispatchAt);
    assert.ok(nextStepAt < 0 || executorAt < nextStepAt, "row sits directly under its dispatch call");

    assert.ok(
      html.includes("tj-timeline-lane-label is-sub"),
      "mini timeline exposes a fourth Sub lane",
    );
    view.dispose();
  } finally {
    if (prevStyle === undefined) delete proto.style;
    else proto.style = prevStyle;
    if (prevAfter === undefined) delete proto.after;
    else proto.after = prevAfter;
    if (prevRemove === undefined) delete proto.remove;
    else proto.remove = prevRemove;
    dom.restore();
  }
});
