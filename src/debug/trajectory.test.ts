import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ContextMonitor } from "../cockpit/context_monitor";
import {
  TrajectoryMonitor,
  createTrajectoryMonitor,
  type TrajectoryMonitorOptions,
} from "./trajectory";
type Dict = Record<string, any>;

const NOW = new Date(2026, 11, 1, 12, 0, 0);

function tmpDir(prefix = "brawn-trajectory-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTemp<T>(fn: (base: string) => T): T {
  const base = tmpDir();
  try {
    return fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function writeTranscript(root: string, convId: string, steps: Dict[]): string {
  const target = path.join(
    root,
    "brain",
    convId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
  return target;
}

function setup(base: string): { antigravity: string; plugins: string; state: string } {
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  for (const target of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
  ]) {
    fs.mkdirSync(target, { recursive: true });
  }
  return { antigravity, plugins, state };
}

function monitor(ants: { antigravity: string; plugins: string; state: string }): ContextMonitor {
  return new ContextMonitor({
    antigravityDir: ants.antigravity,
    pluginsDir: ants.plugins,
    stateDir: ants.state,
    clock: () => NOW,
  });
}

function trajectoryMonitor(
  ants: { antigravity: string; plugins: string; state: string },
  options?: TrajectoryMonitorOptions,
): TrajectoryMonitor {
  return createTrajectoryMonitor(monitor(ants), options);
}

const USER_AT = "2026-12-01T10:00:00Z";
const MODEL_AT = "2026-12-01T10:00:02Z";

function userStep(extra: Dict = {}): Dict {
  return {
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: USER_AT,
    content: "请检查这个项目\nThe current local time is: 2026-12-01T10:00:00Z",
    ...extra,
  };
}

function modelStep(extra: Dict = {}): Dict {
  return {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: MODEL_AT,
    model: "gemini-4-hydrogen",
    input_tokens: 1200,
    cache_read_tokens: 800,
    output_tokens: 300,
    content: "I will inspect the files.",
    tool_calls: [
      {
        name: "read_file",
        args: { Path: "/tmp/a.ts" },
      },
    ],
    ...extra,
  };
}

function resultStep(
  stepIndex: number,
  start: string,
  end: string,
  content = "file contents",
  extra: Dict = {},
): Dict {
  return {
    step_index: stepIndex,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: start,
    content: `Created At: ${start}\nCompleted At: ${end}\n${content}`,
    ...extra,
  };
}

test("trajectory groups turns and pairs tool results by call index", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-a", [
      userStep(),
      modelStep({
        tool_calls: [
          { name: "read_file", args: { Path: "/tmp/a.ts" } },
          { name: "run_command", args: { CommandLine: "npm test" } },
        ],
      }),
      resultStep(2, "2026-12-01T10:00:02Z", "2026-12-01T10:00:05Z", "a"),
      resultStep(3, "2026-12-01T10:00:05Z", "2026-12-01T10:00:09Z", "b"),
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T10:00:10Z",
        model: "gemini-4-hydrogen",
        input_tokens: 1500,
        cache_read_tokens: 900,
        output_tokens: 120,
        content: "Done.",
        tool_calls: [],
      },
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-a" });
    assert.equal(payload.turns.length, 1);
    const turn = payload.turns[0];
    assert.equal(turn.kind, "turn");
    assert.equal(turn.label, "请检查这个项目");
    const tools = turn.steps.filter((step) => step.kind === "tool");
    assert.equal(tools.length, 2);
    assert.equal(tools[0].tool_calls[0]?.name, "read_file");
    assert.equal(tools[0].duration_ms, 3000);
    assert.equal(Date.parse(tools[0].ended_at ?? ""), Date.parse("2026-12-01T10:00:05Z"));
    assert.equal(tools[1].duration_ms, 4000);
    assert.equal(tools[1].tool_calls[0]?.name, "run_command");
    assert.equal(turn.steps.filter((step) => step.kind === "assistant").length, 2);
    assert.equal(payload.stats.turns, 1);
    assert.equal(payload.stats.steps, 2);
  });
});

test("explicit tool completion time drives tool and turn wall clocks", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-b", [
      userStep(),
      modelStep({
        tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 20" } }],
      }),
      resultStep(
        2,
        "2026-12-01T10:00:02Z",
        "2026-12-01T10:00:22Z",
        "finished",
      ),
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T10:00:23Z",
        model: "gemini-4-hydrogen",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
        content: "Finished.",
        tool_calls: [],
      },
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-b" });
    const turn = payload.turns[0];
    const tool = turn.steps.find((step) => step.kind === "tool");
    assert.ok(tool);
    assert.equal(tool.duration_ms, 20_000);
    assert.equal(Date.parse(tool.ended_at ?? ""), Date.parse("2026-12-01T10:00:22Z"));
    assert.equal(Date.parse(turn.ended_at), Date.parse("2026-12-01T10:00:23Z"));
  });
});

test("an explicit conversation id never falls through to another conversation", () => {
  withTemp((base) => {
    const mon = monitor(setup(base));
    const conversations = [
      {
        id: "new-project",
        project_root: "/work/new",
        turns_count: 1,
        updated_dt: new Date("2026-12-01T11:59:00Z"),
      },
      {
        id: "old-project",
        project_root: "/work/old",
        turns_count: 1,
        updated_dt: new Date("2026-12-01T11:58:00Z"),
      },
    ];
    const select = (conversationId: string, projectRoot: string | null): Dict =>
      (mon as any)._selectActive(conversations, conversationId, projectRoot, NOW);

    assert.equal(select("old-project", "/work/new").id, "old-project");
    assert.equal(select("old-project", "__all__").id, "old-project");
    assert.equal(select("old-project", null).id, "old-project");
    assert.equal(select("missing-id", "/work/new"), null);

    const historical = [
      {
        id: "unrelated-new",
        project_root: "/work/other",
        turns_count: 1,
        updated_dt: new Date("2026-12-01T11:59:00Z"),
      },
      {
        id: "project-old",
        project_root: "/work/new",
        turns_count: 1,
        updated_dt: new Date("2026-11-20T11:59:00Z"),
      },
    ];
    assert.equal(
      (mon as any)._selectActive(historical, null, "/work/new", NOW).id,
      "project-old",
    );
    assert.equal((mon as any)._selectActive(historical, null, "/work/missing", NOW), null);
    assert.equal(
      (mon as any)._selectActive(historical, "__unbound__", "/work/new", NOW),
      null,
      "the unbound sentinel must never select another conversation",
    );
  });
});

test("renamed workspace resolves through the conversation's job metadata", () => {
  withTemp((base) => {
    const ants = setup(base);
    const currentRoot = path.join(base, "brawn");
    const staleRoot = path.join(base, "local-executors");
    fs.mkdirSync(currentRoot, { recursive: true });

    writeTranscript(ants.antigravity, "conv-renamed", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: USER_AT,
        content: `workspaceUris: ["file://${staleRoot}"]`,
      },
      userStep(),
      modelStep(),
    ]);

    const jobDir = path.join(ants.state, "jobs", "codex-120000-abcdef");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "meta.json"),
      JSON.stringify({
        job_id: "codex-120000-abcdef",
        executor: "codex",
        status: "completed",
        project_root: currentRoot,
        project_name: "brawn",
        origin_conversation_id: "conv-renamed",
        created_at: Math.trunc(NOW.getTime() / 1000),
      }),
      "utf8",
    );

    const payload = trajectoryMonitor(ants).trajectorySnapshot({ projectRoot: currentRoot });
    assert.equal(payload.conversation_id, "conv-renamed");
    assert.equal(payload.project_root, fs.realpathSync.native(currentRoot));
    assert.ok(payload.total_steps > 0);
    assert.ok(payload.turns.length > 0);
  });
});

test("stale project paths do not override a current candidate in the transcript", () => {
  withTemp((base) => {
    const ants = setup(base);
    const currentRoot = path.join(base, "brawn");
    const staleRoot = path.join(base, "local-executors");
    fs.mkdirSync(currentRoot, { recursive: true });

    for (const [jobId, root] of [
      ["claude-090000-stale", staleRoot],
      ["codex-090100-current", currentRoot],
    ] as const) {
      const jobDir = path.join(ants.state, "jobs", jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      fs.writeFileSync(
        path.join(jobDir, "meta.json"),
        JSON.stringify({
          job_id: jobId,
          executor: jobId.split("-")[0],
          status: "completed",
          project_root: root,
          project_name: path.basename(root),
          created_at: Math.trunc(NOW.getTime() / 1000),
        }),
        "utf8",
      );
    }

    writeTranscript(ants.antigravity, "conv-path", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: USER_AT,
        content: `workspaceUris: ["file://${staleRoot}"]`,
      },
      userStep(),
      modelStep(),
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: MODEL_AT,
        content: `Reading file://${currentRoot}/src/context_monitor.ts`,
      },
    ]);

    const payload = trajectoryMonitor(ants).trajectorySnapshot({ projectRoot: currentRoot });
    assert.equal(payload.conversation_id, "conv-path");
    assert.equal(payload.project_root, fs.realpathSync.native(currentRoot));
  });
});

test("repeated banner pairs do not multiply a tool span", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-repeat", [
      userStep(),
      modelStep(),
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T10:00:02Z",
        content:
          "Created At: 2026-12-01T10:00:02Z\nCompleted At: 2026-12-01T10:00:04Z\n" +
          "Created At: 2026-12-01T10:00:02Z\nCompleted At: 2026-12-01T10:00:04Z\nbody",
      },
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-repeat" });
    const tool = payload.turns[0].steps.find((step) => step.kind === "tool");
    assert.equal(tool?.duration_ms, 2000);
    assert.equal(tool?.tool_calls[0]?.result_preview, "body");
  });
});

test("explicit subtools stay nested and never look pending", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-sub", [
      userStep(),
      modelStep({
        tool_calls: [
          {
            name: "delegate",
            args: { Prompt: "inspect" },
            sub_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }],
          },
        ],
      }),
      resultStep(2, "2026-12-01T10:00:02Z", "2026-12-01T10:00:06Z", "done"),
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-sub" });
    const tool = payload.turns[0].steps.find((step) => step.kind === "tool");
    assert.equal(tool?.tool_calls[0]?.subtools.length, 1);
    assert.equal(tool?.tool_calls[0]?.subtools[0]?.duration_ms, null);
    assert.equal(tool?.tool_calls[0]?.subtools[0]?.duration_estimated, false);
    assert.equal(payload.stats.by_turn[0].step_details[0].tool_pending, 0);
  });
});

test("user label strips the AGY local-time suffix", () => {
  withTemp((base) => {
    const ants = setup(base);
    const longPrompt =
      "请检查这个项目里所有与轨迹统计相关的实现和边界条件，并给出可以复现问题的详细步骤，同时补充回归测试和真实侧栏验收记录，最后把结论整理成一份可以直接交付的中文说明文档";
    writeTranscript(ants.antigravity, "conv-label", [
      userStep({
        content:
          "<USER_REQUEST>\n只保留正文\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T10:00:00Z.\n</ADDITIONAL_METADATA>",
      }),
      modelStep({ tool_calls: [] }),
      userStep({
        step_index: 2,
        created_at: "2026-12-01T10:05:00Z",
        content: `<USER_REQUEST>\n${longPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T10:05:00Z.\n</ADDITIONAL_METADATA>`,
      }),
      modelStep({
        step_index: 3,
        created_at: "2026-12-01T10:05:02Z",
        tool_calls: [],
      }),
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-label" });
    assert.equal(payload.turns[0].steps[0].label, "只保留正文");
    assert.equal(payload.stats.by_turn[0].label, "只保留正文");
    assert.ok(payload.turns[1].label.length <= 48);
    assert.ok(longPrompt.startsWith(payload.turns[1].label.replace(/\.\.\.$/, "")));
    assert.doesNotMatch(payload.turns[1].label, /current local time/i);
  });
});

test("error and compaction remain structural events with stable stats", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-events", [
      userStep(),
      modelStep(),
      resultStep(2, "2026-12-01T10:00:02Z", "2026-12-01T10:00:03Z", "ok"),
      {
        step_index: 3,
        source: "MODEL",
        type: "ERROR_MESSAGE",
        status: "ERROR",
        created_at: "2026-12-01T10:00:04Z",
        content: "tool failed",
        error: "boom",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-12-01T10:00:05Z",
        model: "gemini-4-hydrogen",
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 0,
        content: "compacted",
      },
    ]);
    const payload = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-events" });
    const kinds = payload.turns[0].steps.map((step) => step.kind);
    assert.ok(kinds.includes("error"));
    assert.ok(kinds.includes("compaction"));
    assert.equal(payload.stats.ttft_ms, null);
    assert.equal(payload.stats.ttft_steps, 0);
    assert.equal(payload.stats.by_turn[0].ttft_ms, null);
  });
});

test("step detail is paged and returned on demand", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-detail", [
      userStep(),
      modelStep({ tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }] }),
      resultStep(2, "2026-12-01T10:00:02Z", "2026-12-01T10:00:03Z", "content"),
    ]);
    const instance = trajectoryMonitor(ants);
    const payload = instance.trajectorySnapshot({ conversationId: "conv-detail", limit: 1 });
    assert.equal(payload.returned_steps, 1);
    assert.equal(payload.truncated, true);
    const detail = instance.trajectoryStepDetail("conv-detail", payload.turns[0].steps[0].step_index);
    assert.ok(detail);
    assert.equal(detail?.conversation_id, "conv-detail");
    assert.equal(instance.trajectoryStepDetail("conv-detail", 9999), null);
  });
});

test("step detail resolves the transcript step id, not its array offset", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-detail-gap", [
      userStep({ step_index: 100 }),
      modelStep({
        step_index: 101,
        content: "I will read the actual file.",
        tool_calls: [{ name: "read_file", args: { Path: "/tmp/actual.ts" } }],
      }),
      resultStep(
        102,
        "2026-12-01T10:00:02Z",
        "2026-12-01T10:00:03Z",
        "actual file content",
      ),
    ]);
    const instance = trajectoryMonitor(ants);
    const payload = instance.trajectorySnapshot({ conversationId: "conv-detail-gap" });
    const assistant = payload.turns[0].steps.find((step) => step.kind === "assistant");
    const tool = payload.turns[0].steps.find((step) => step.kind === "tool");
    assert.ok(assistant);
    assert.ok(tool);

    const assistantDetail = instance.trajectoryStepDetail(
      "conv-detail-gap",
      assistant.step_index,
    );
    assert.equal(assistantDetail?.text, "I will read the actual file.");

    const toolDetail = instance.trajectoryStepDetail("conv-detail-gap", tool.step_index);
    assert.equal(toolDetail?.tool_calls.length, 1);
    assert.equal(toolDetail?.tool_calls[0]?.name, "read_file");
    assert.match(toolDetail?.tool_calls[0]?.args_text ?? "", /actual\.ts/);
    assert.match(toolDetail?.tool_calls[0]?.result_text ?? "", /actual file content/);
  });
});

test("stats aggregate all turns even when the ledger is paged", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-page", [
      userStep(),
      modelStep({
        tool_calls: [],
        created_at: "2026-12-01T10:00:02Z",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-01T10:05:00Z",
        content: "second",
      },
      modelStep({
        step_index: 3,
        created_at: "2026-12-01T10:05:02Z",
        input_tokens: 2000,
        cache_read_tokens: 500,
        output_tokens: 200,
        tool_calls: [],
      }),
    ]);
    const full = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-page" });
    const paged = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-page", limit: 1 });
    assert.equal(paged.returned_steps, 1);
    assert.equal(paged.stats.turns, full.stats.turns);
    assert.equal(paged.stats.output_tokens, full.stats.output_tokens);
    assert.equal(paged.stats.by_turn.length, full.stats.by_turn.length);
  });
});

test("repeat snapshots reuse the projection until the transcript changes", () => {
  withTemp((base) => {
    const ants = setup(base);
    const transcript = writeTranscript(ants.antigravity, "conv-cache", [
      userStep(),
      modelStep({ tool_calls: [] }),
    ]);
    const instance = trajectoryMonitor(ants);
    const first = instance.trajectorySnapshot({ conversationId: "conv-cache" });
    const second = instance.trajectorySnapshot({ conversationId: "conv-cache" });
    assert.equal(second.turns[0].steps[0], first.turns[0].steps[0]);
    assert.equal(second.stats.turns, first.stats.turns);

    const extended =
      fs.readFileSync(transcript, "utf8")
      + `${JSON.stringify(modelStep({ step_index: 2, tool_calls: [] }))}\n`;
    fs.writeFileSync(transcript, extended, "utf8");
    const third = instance.trajectorySnapshot({ conversationId: "conv-cache" });
    assert.notEqual(third.turns[0].steps[0], first.turns[0].steps[0]);
    assert.ok(third.total_steps > first.total_steps);
  });
});

test("projection survives a monitor restart through the disk cache", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-disk", [
      userStep(),
      modelStep({ tool_calls: [] }),
    ]);
    const first = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-disk" });
    const cacheDir = path.join(ants.state, "trajectory-cache");
    assert.ok(fs.existsSync(path.join(cacheDir, "conv-disk.json")));

    const restarted = trajectoryMonitor(ants).trajectorySnapshot({ conversationId: "conv-disk" });
    assert.deepEqual(restarted.stats, first.stats);
    assert.equal(restarted.total_steps, first.total_steps);
  });
});

test("native step timing splits TTFT from generation and fixes TPS", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-timing", [
      userStep(),
      modelStep({
        step_index: 1,
        created_at: "2026-12-01T10:00:02Z",
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }],
      }),
      resultStep(2, "2026-12-01T10:00:04Z", "2026-12-01T10:00:05Z"),
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T10:00:06Z",
        model: "gemini-4-hydrogen",
        input_tokens: 1600,
        cache_read_tokens: 900,
        output_tokens: 300,
        content: "Done.",
        tool_calls: [],
      },
    ]);
    const at = (value: string): number => Date.parse(value);
    const instance = trajectoryMonitor(ants, {
      agyTiming: () => ({
        signature: "test",
        steps: new Map([
          [
            1,
            {
              started_ms: at("2026-12-01T10:00:02.000Z"),
              first_token_ms: at("2026-12-01T10:00:04.000Z"),
              finished_ms: at("2026-12-01T10:00:04.500Z"),
              usage: {
                input_tokens: 1200,
                output_tokens: 200,
                cache_read_tokens: 800,
                text_tokens: 150,
                thinking_tokens: 50,
              },
            },
          ],
          [
            3,
            {
              started_ms: at("2026-12-01T10:00:06.000Z"),
              first_token_ms: at("2026-12-01T10:00:07.000Z"),
              finished_ms: at("2026-12-01T10:00:09.000Z"),
              usage: {
                input_tokens: 1600,
                output_tokens: 300,
                cache_read_tokens: 900,
                text_tokens: 200,
                thinking_tokens: 100,
              },
            },
          ],
        ]),
      }),
    });
    const payload = instance.trajectorySnapshot({ conversationId: "conv-timing" });
    const turn = payload.stats.by_turn[0];
    assert.equal(payload.stats.estimated, false);
    assert.equal(payload.stats.ttft_ms, 1000);
    assert.equal(payload.stats.ttft_steps, 1);
    assert.equal(payload.stats.decode_ms, 2000);
    assert.equal(payload.stats.decode_tokens, 300);
    assert.equal(payload.stats.llm_ms, 5000);
    assert.equal(turn.tps, 150);

    const [toolStep, textStep] = turn.step_details;
    assert.equal(toolStep.ttft_ms, null);
    assert.equal(toolStep.model_ms, 2000);
    // Tool arguments are copied, not streamed at chat speed: no TPS ratio.
    assert.equal(toolStep.decode_ms, null);
    assert.equal(toolStep.decode_tokens, 0);
    assert.equal(toolStep.tps, null);
    assert.equal(toolStep.timing_native, true);

    assert.equal(textStep.ttft_ms, 1000);
    assert.equal(textStep.model_ms, 3000);
    assert.equal(textStep.decode_ms, 2000);
    assert.equal(textStep.decode_tokens, 300);
    assert.equal(textStep.tps, 150);

    const projected = payload.turns[0].steps;
    assert.equal(projected[1].duration_ms, 2000);
    assert.equal(projected[1].duration_estimated, false);
    assert.equal(projected[3].duration_ms, 3000);
  });
});

test("failing AGY timing reader degrades cleanly without breaking trajectory or core snapshots", () => {
  withTemp((base) => {
    const ants = setup(base);
    writeTranscript(ants.antigravity, "conv-fail-isolated", [
      userStep(),
      modelStep({ tool_calls: [] }),
    ]);
    const core = monitor(ants);
    const coreSnapshot = core.snapshot("conv-fail-isolated", "7d", null);
    assert.equal(coreSnapshot.active_conversation_id, "conv-fail-isolated");

    const debugMonitor = createTrajectoryMonitor(core, {
      agyTiming: () => {
        throw new Error("corrupt sqlite/protobuf");
      },
    });
    const payload = debugMonitor.trajectorySnapshot({ conversationId: "conv-fail-isolated" });
    assert.equal(payload.conversation_id, "conv-fail-isolated");
    assert.equal(payload.stats.estimated, true);
    assert.equal(payload.stats.turns, 1);
  });
});
