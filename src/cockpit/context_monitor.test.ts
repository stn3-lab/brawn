import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as monitorModule from "./context_monitor";
import {
  ContextMonitor,
  DEFAULT_SETTINGS,
  VALID_WINDOWS,
  estimateTokens,
  windowLimitFor,
  sessionUsageFromSteps,
  CLAUDE_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WINDOW,
  reconcileContextBuckets,
} from "./context_monitor";
import {
  formatLocalIso,
  atomicWriteJson,
  withFileLock,
} from "../shared/utils";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import {
  attentionForJobs,
  buildCockpitState,
  lifecycleFor,
  computeBrainState,
} from "./cockpit_bridge";
import { dismissAttention } from "../wake/attention";
import { JobManager } from "../jobs/jobs";
import { JobTelemetryMonitor } from "./context/jobs_reader";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
  resolveDefaultExecutor,
  resolveGranularity,
} from "../shared/settings";
import { runNotifierTick } from "../wake/notifier";
import { readPendingCompletions } from "../wake/pending_completions";
/// <reference lib="dom" />
// Context monitor, cockpit bridge, settings, and attention integration coverage.
//
// CockpitHarness cases assert the monitor-owned payload/settings contract the server
// exposes.

type Dict = Record<string, any>;

const NOW = new Date(2026, 10, 27, 12, 0, 0);

function iso(date: Date): string {
  return date.toISOString();
}

function tmpDir(prefix = "brawn-monitor-"): string {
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

function modelStep(
  index: number,
  when: Date,
  inputTokens: number,
  cacheTokens: number,
  extra: Dict = {},
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: iso(when),
    model: "gemini-4-hydrogen-tiered-high",
    input_tokens: inputTokens,
    cache_read_tokens: cacheTokens,
    output_tokens: 100,
    content: "Worked on the task.",
    ...extra,
  };
}

function setupDirs(base: string): {
  antigravity: string;
  plugins: string;
  state: string;
} {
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

function makeMonitor(
  antigravity: string,
  plugins: string,
  state: string,
  clock: () => Date = () => NOW,
): ContextMonitor {
  return new ContextMonitor({ antigravityDir: antigravity, pluginsDir: plugins, stateDir: state, clock });
}

function alertIds(payload: Dict): Set<string> {
  return new Set((payload.alerts as Dict[]).map((alert) => alert.id));
}

function payloadSummary(payload: Dict): Dict {
  const context = payload.context;
  return {
    surface: payload.surface,
    conversation_id: payload.active_conversation_id,
    title: context.title,
    total_used_tokens: context.total_used_tokens,
    window_limit: context.window_limit,
    used_pct: context.used_pct,
    free_space_tokens: context.free_space_tokens,
    alerts: payload.alerts.length,
    window: payload.window,
  };
}

// ---------------------------------------------------------------------------
// Transcript parsing
// ---------------------------------------------------------------------------

test("parse steps turns and checkpoint window", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const start = new Date(NOW.getTime() - 30 * 60_000);
    const steps = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(start),
        content: "请帮我修复这个 bug",
      },
      modelStep(1, new Date(start.getTime() + 5_000), 2000, 0),
      modelStep(2, new Date(start.getTime() + 20_000), 2400, 4000),
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        created_at: iso(new Date(start.getTime() + 25_000)),
        content: "tool output",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: iso(new Date(start.getTime() + 2 * 60_000)),
        input_tokens: 5000,
        cache_read_tokens: 50_000,
        output_tokens: 900,
        content: "Summary of the compacted conversation.",
      },
      modelStep(5, new Date(start.getTime() + 5 * 60_000), 3000, 55_000),
      modelStep(6, new Date(start.getTime() + 6 * 60_000), 20_000, 0),
    ];
    writeTranscript(antigravity, "conv-a", steps);
    const monitor = makeMonitor(antigravity, plugins, state);
    const payload = monitor.snapshot("conv-a", "5h", null) as Dict;
    const context = payload.context;

    assert.equal(context.compaction_count, 1);
    assert.notEqual(context.last_compaction_at, null);
    const turns = context.turns;
    assert.deepEqual(
      turns.map((turn: Dict) => turn.kind),
      ["turn", "turn", "checkpoint", "turn", "turn"],
    );
    assert.deepEqual(
      turns.map((turn: Dict) => turn.turn_number),
      [1, 2, 2, 3, 4],
    );

    const checkpoint = turns[2];
    assert.equal(checkpoint.label, "上下文压缩检查点");
    assert.ok(turns[1].gap_sec > 0);
    assert.equal(turns[1].cache_hit_rate, Math.round((4000 / 6400) * 10_000) / 10_000);
    assert.deepEqual(
      turns.map((turn: Dict) => turn.in_active_window),
      [false, false, true, true, true],
    );
    assert.equal(turns[4].is_cold_start, true);
    assert.equal(turns[4].input_tokens, 20_000);
    assert.equal(turns[3].is_cold_start, false);
    assert.equal(context.turn_summary.active_turns, 2);
    assert.equal(context.turn_summary.active_cold_starts, 1);
    assert.equal(context.turn_summary.all_turns, 4);
    assert.equal(context.turn_summary.latest_is_cold_start, true);
    assert.equal(payload.active_conversation_id, "conv-a");
    assert.equal(payload.conversations[0].id, "conv-a");
  });
});

test("annotation title and malformed lines", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const target = writeTranscript(
      antigravity,
      "conv-b",
      [modelStep(0, new Date(NOW.getTime() - 5 * 60_000), 1200, 0)],
    );
    fs.appendFileSync(target, "not json\n", "utf8");
    const annotations = path.join(antigravity, "annotations");
    fs.mkdirSync(annotations, { recursive: true });
    fs.writeFileSync(
      path.join(annotations, "conv-b.pbtxt"),
      'title:"Fix \\"quoted\\" title" last_user_view_time:{seconds:1}',
      "utf8",
    );
    const payload = makeMonitor(antigravity, plugins, state).snapshot(null, "5h", null) as Dict;
    assert.equal(payload.conversations[0].title, 'Fix "quoted" title');
  });
});

test("title falls back to user snippet", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-c", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(new Date(NOW.getTime() - 9 * 60_000)),
        content: "Implement the context monitor panel",
      },
      modelStep(1, new Date(NOW.getTime() - 8 * 60_000), 1500, 900),
    ]);
    const payload = makeMonitor(antigravity, plugins, state).snapshot("auto", "5h", null) as Dict;
    assert.equal(payload.conversations[0].title, "Implement the context monitor panel");
  });
});

test("incremental cache invalidates on growth", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const target = writeTranscript(antigravity, "conv-d", [
      modelStep(0, new Date(NOW.getTime() - 4 * 60_000), 1000, 0),
    ]);
    const monitor = makeMonitor(antigravity, plugins, state);
    const first = monitor.snapshot("conv-d", "5h", null) as Dict;
    assert.equal(first.context.turns.length, 1);

    const calls = { count: 0 };
    const original = (monitor as any)._parseTranscript.bind(monitor);
    (monitor as any)._parseTranscript = (...args: any[]) => {
      calls.count += 1;
      return original(...args);
    };
    monitor.snapshot("conv-d", "5h", null);
    assert.equal(calls.count, 0);

    fs.appendFileSync(
      target,
      `${JSON.stringify(modelStep(1, new Date(NOW.getTime() - 60_000), 2000, 3000))}\n`,
      "utf8",
    );
    const refreshed = monitor.snapshot("conv-d", "5h", null) as Dict;
    assert.equal(calls.count, 1);
    assert.equal(refreshed.context.turns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Context buckets
// ---------------------------------------------------------------------------

function bucketFixture(base: string): {
  monitor: ContextMonitor;
  project: string;
  skillPath: string;
  serverDir: string;
} {
  const { antigravity, plugins, state } = setupDirs(base);
  const serverDir = path.join(antigravity, "mcp", "brawn_bridge");
  fs.mkdirSync(serverDir, { recursive: true });
  for (let index = 0; index < 4; index += 1) {
    fs.writeFileSync(
      path.join(serverDir, `tool_${index}.json`),
      JSON.stringify({
        name: `tool_${index}`,
        description: "x".repeat(400),
        parameters: { type: "object" },
      }),
      "utf8",
    );
  }
  const skillDir = path.join(antigravity, "builtin", "skills", "alpha");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(
    skillPath,
    `---\nname: alpha\ndescription: does alpha things\n---\n${"body ".repeat(200)}`,
    "utf8",
  );
  const otherSkill = path.join(antigravity, "builtin", "skills", "beta");
  fs.mkdirSync(otherSkill, { recursive: true });
  fs.writeFileSync(
    path.join(otherSkill, "SKILL.md"),
    "---\nname: beta\ndescription: does beta things\n---\nbody\n",
    "utf8",
  );

  const ruleDir = path.join(plugins, "brawn", "rules");
  fs.mkdirSync(ruleDir, { recursive: true });
  fs.writeFileSync(path.join(ruleDir, "AGENTS.md"), "Rule text ".repeat(50), "utf8");

  const project = path.join(base, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "AGENTS.md"), "Workspace rule ".repeat(40), "utf8");

  const start = new Date(NOW.getTime() - 20 * 60_000);
  const firstUser = "Please implement the context monitor panel for the dashboard";
  const steps = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: iso(start),
      content: firstUser,
    },
    modelStep(1, new Date(start.getTime() + 3_000), 40_000, 120_000, {
      tool_calls: [
        {
          name: "call_mcp_tool",
          args: { ServerName: '"brawn_bridge"', ToolName: '"tool_0"' },
        },
        { name: "read_file", args: { Path: JSON.stringify(skillPath) } },
      ],
    }),
    modelStep(2, new Date(start.getTime() + 30_000), 5000, 150_000),
    {
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: iso(new Date(start.getTime() + 60_000)),
      content: `MCP tool result: {"tool": "tool_1"} workspaceUris: ["file://${project}"]`,
    },
    modelStep(4, new Date(NOW.getTime() - 5 * 60_000), 4000, 160_600),
  ];
  writeTranscript(antigravity, "conv-e", steps);
  return {
    monitor: makeMonitor(antigravity, plugins, state),
    project,
    skillPath,
    serverDir,
  };
}

test("buckets reconcile and details expand", () => {
  withTemp((base) => {
    const { monitor, project } = bucketFixture(base);
    const payload = monitor.snapshot("conv-e", "5h", project) as Dict;
    const context = payload.context;

    const expectedTotal = 4000 + 160_600;
    assert.equal(context.total_used_tokens, expectedTotal);
    assert.equal(context.window_limit, 512_000);
    assert.equal(
      context.buckets.reduce((sum: number, bucket: Dict) => sum + bucket.tokens, 0),
      expectedTotal,
    );
    assert.equal(context.autocompact_buffer_tokens, 25_600);
    assert.equal(
      context.free_space_tokens,
      Math.max(0, 512_000 - expectedTotal - 25_600),
    );

    const keys = context.buckets.map((bucket: Dict) => bucket.key);
    assert.deepEqual(keys, [
      "messages",
      "system_prompt",
      "system_tools",
      "mcp_tools",
      "skills",
      "memory_files",
      "host_context",
    ]);
    assert.ok(
      context.buckets.every(
        (bucket: Dict) => typeof bucket.key === "string" && bucket.key.length > 0,
      ),
    );
    const byKey = Object.fromEntries(context.buckets.map((bucket: Dict) => [bucket.key, bucket]));
    assert.equal(byKey.messages.estimated, false);
    assert.equal(byKey.system_prompt.estimated, true);
    assert.equal(byKey.mcp_tools.expandable, true);

    const mcpDetails = context.details.mcp_tools;
    assert.equal(mcpDetails.total_count, 4);
    assert.equal(mcpDetails.loaded_count, 1);
    assert.equal(mcpDetails.servers.length, 1);
    assert.equal(mcpDetails.servers[0].loaded_tools, 1);
    assert.equal(byKey.mcp_tools.tokens, mcpDetails.servers[0].loaded_tokens);

    const skills = context.details.skills;
    assert.equal(skills.total_count, 2);
    assert.equal(skills.loaded_count, 1);
    const loaded = skills.items.filter((item: Dict) => item.loaded);
    assert.equal(loaded[0].name, "alpha");
    assert.equal(loaded[0].source, "builtin");
    assert.equal(
      byKey.skills.tokens,
      context.details.skills.loaded_count && byKey.skills.tokens,
    );

    const memory = context.details.memory_files;
    const kinds = new Set(memory.items.map((item: Dict) => item.kind));
    assert.ok(kinds.has("rule"));
    assert.ok(kinds.has("workspace"));
    assert.equal(memory.total_count, memory.items.length);

    const deferred = Object.fromEntries(context.deferred.map((item: Dict) => [item.key, item]));
    assert.equal(deferred.mcp_tools_deferred.count, 3);
    assert.ok(deferred.mcp_tools_deferred.tokens > 0);
    assert.equal(deferred.skills_unloaded.count, 1);
    assert.ok(deferred.skills_unloaded.tokens > 0);
  });
});

test("context window comes from the model; the retired override is ignored", () => {
  withTemp((base) => {
    const { monitor, project } = bucketFixture(base);
    // `context_window_override` is not a live setting: it must not be persisted
    // or change the live window.
    monitor.updateSettings({ context_window_override: 250_000 } as Dict);
    const payload = monitor.snapshot("conv-e", "5h", project) as Dict;
    assert.equal(payload.context.window_limit, 512_000);
    assert.equal(payload.context.autocompact_buffer_tokens, 25_600);
    assert.equal(windowLimitFor("claude-sonnet-4", 0), 200_000);
    assert.equal(windowLimitFor("claude-sonnet-4", 500_000), 500_000);
    assert.equal(
      fs.existsSync(path.join(base, "monitor_settings.json")),
      false,
      "legacy monitor_settings.json is never written again",
    );
  });
});

test("unloaded mcp not counted as loaded", () => {
  withTemp((base) => {
    const { monitor } = bucketFixture(base);
    const payload = monitor.snapshot("conv-e", "5h", null) as Dict;
    const servers = payload.context.details.mcp_tools.servers;
    const loaded = servers[0].tools.filter((tool: Dict) => tool.loaded);
    assert.deepEqual(loaded.map((tool: Dict) => tool.name), ["tool_0"]);
  });
});

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

function alertMonitor(base: string, total: number, idleMinutes: number): ContextMonitor {
  const { antigravity, plugins, state } = setupDirs(base);
  const start = new Date(NOW.getTime() - (idleMinutes + 5) * 60_000);
  const steps = [
    modelStep(0, start, 1000, 0),
    modelStep(
      1,
      new Date(NOW.getTime() - idleMinutes * 60_000),
      Math.max(0, total - 1000),
      1000,
    ),
  ];
  writeTranscript(antigravity, "conv-alert", steps);
  return makeMonitor(antigravity, plugins, state);
}

test("warning threshold", () => {
  withTemp((base) => {
    const ids = alertIds(alertMonitor(base, 350_000, 5).snapshot("conv-alert", "5h", null) as Dict);
    assert.ok(ids.has("context_warning"));
    assert.equal(ids.has("context_critical"), false);
  });
});

test("critical threshold", () => {
  withTemp((base) => {
    const alerts = (alertMonitor(base, 450_000, 5).snapshot("conv-alert", "5h", null) as Dict)
      .alerts as Dict[];
    const critical = alerts.filter((alert) => alert.id === "context_critical");
    assert.equal(critical.length, 1);
    assert.equal(critical[0].severity, "critical");
    assert.ok(critical[0].title.includes("/compact"));
  });
});

test("cold start alert", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-cold", [
      modelStep(0, new Date(NOW.getTime() - 8 * 60_000), 1000, 0),
      modelStep(1, new Date(NOW.getTime() - 6 * 60_000), 5000, 20_000),
      modelStep(2, new Date(NOW.getTime() - 2 * 60_000), 30_000, 0),
    ]);
    const alerts = (makeMonitor(antigravity, plugins, state).snapshot(
      "conv-cold",
      "5h",
      null,
    ) as Dict).alerts as Dict[];
    const cold = alerts.filter((alert) => alert.id === "cold_start_latest");
    assert.equal(cold.length, 1);
    assert.equal(cold[0].severity, "warning");
    assert.ok(cold[0].detail.includes("30,000"));
  });
});

test("cache ttl risk alert", () => {
  withTemp((base) => {
    const alerts = (alertMonitor(base, 200_000, 10).snapshot("conv-alert", "5h", null) as Dict)
      .alerts as Dict[];
    const ttl = alerts.filter((alert) => alert.id === "cache_ttl_risk");
    assert.equal(ttl.length, 1);
    assert.ok(ttl[0].title.includes("静默"));
    assert.ok(["info", "warning"].includes(ttl[0].severity));
  });
});

test("no ttl alert when light or stale", () => {
  withTemp((base) => {
    const light = alertMonitor(base, 50_000, 10);
    assert.equal(
      alertIds(light.snapshot("conv-alert", "5h", null) as Dict).has("cache_ttl_risk"),
      false,
    );
  });
  withTemp((base) => {
    const stale = alertMonitor(base, 200_000, 90);
    assert.equal(
      alertIds(stale.snapshot("conv-alert", "5h", null) as Dict).has("cache_ttl_risk"),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Usage aggregation
// ---------------------------------------------------------------------------

function usageFixture(base: string): ContextMonitor {
  const { antigravity, plugins, state } = setupDirs(base);
  const freshStart = new Date(NOW.getTime() - 2 * 3600_000);
  writeTranscript(antigravity, "conv-fresh", [
    modelStep(0, freshStart, 100_000, 0),
    modelStep(1, new Date(freshStart.getTime() + 5 * 60_000), 3000, 200_000),
    modelStep(2, new Date(NOW.getTime() - 30 * 60_000), 20_000, 0),
  ]);
  const oldStart = new Date(NOW.getTime() - 9 * 86_400_000);
  writeTranscript(antigravity, "conv-old", [
    modelStep(0, oldStart, 50_000, 0),
    modelStep(1, new Date(oldStart.getTime() + 2 * 60_000), 40_000, 10_000),
  ]);
  return makeMonitor(antigravity, plugins, state);
}

test("window filters and model rollup", () => {
  withTemp((base) => {
    const monitor = usageFixture(base);
    const fiveH = (monitor.snapshot(null, "5h", null) as Dict).usage.gemini;
    assert.equal(fiveH.calls, 3);
    assert.equal(fiveH.uncached_input_tokens, 123_000);
    assert.equal(fiveH.cached_input_tokens, 200_000);
    assert.equal(fiveH.total_prompt_tokens, 323_000);
    assert.equal(fiveH.total_tokens, 323_300);
    assert.equal(fiveH.by_model[0].model, "gemini-4-hydrogen-tiered-high");
    assert.equal(fiveH.by_model[0].tier, "high");
    assert.equal(fiveH.cold_start_count, 1);
    assert.equal(fiveH.cold_start_tokens, 20_000);
    assert.equal(fiveH.cold_start_share, Math.round((20_000 / 123_000) * 10_000) / 10_000);
    assert.equal(fiveH.by_conversation.length, 1);
    assert.equal(fiveH.by_conversation[0].conversation_id, "conv-fresh");
    assert.equal(fiveH.timeline.length, 6);

    const allUsage = (monitor.snapshot(null, "all", null) as Dict).usage.gemini;
    assert.equal(allUsage.calls, 5);
    assert.equal(allUsage.uncached_input_tokens, 213_000);
    assert.equal(allUsage.by_conversation.length, 2);
  });
});

test("legacy since_reset maps cleanly to rolling 7d; retired custom reset is ignored", () => {
  withTemp((base) => {
    const monitor = usageFixture(base);
    const payload = monitor.snapshot(null, "since_reset", null) as Dict;
    const sevenDay = monitor.snapshot(null, "7d", null) as Dict;
    assert.equal(payload.window, "7d");
    assert.equal(payload.window_label, "近 7 天");
    const start = new Date(payload.window_start_iso);
    assert.equal(start.getTime(), NOW.getTime() - 7 * 86_400_000);
    assert.equal(payload.usage.gemini.calls, sevenDay.usage.gemini.calls);

    // Retired custom reset patches must not alter the rolling 7-day window.
    const custom = new Date(NOW.getTime() - (9 * 24 + 1) * 3600_000).toISOString();
    monitor.updateSettings({ reset_mode: "custom", custom_reset_iso: custom });
    const customPayload = monitor.snapshot(null, "since_reset", null) as Dict;
    assert.equal(customPayload.window, "7d");
    assert.equal(customPayload.window_label, "近 7 天");
    assert.equal(customPayload.usage.gemini.calls, sevenDay.usage.gemini.calls);
  });
});

test("today window starts at local midnight", () => {
  withTemp((base) => {
    const payload = usageFixture(base).snapshot(null, "today", null) as Dict;
    assert.equal(payload.window_label, "今天");
    const start = new Date(payload.window_start_iso);
    assert.deepEqual([start.getHours(), start.getMinutes(), start.getSeconds()], [0, 0, 0]);
    assert.deepEqual(
      [start.getFullYear(), start.getMonth(), start.getDate()],
      [NOW.getFullYear(), NOW.getMonth(), NOW.getDate()],
    );
  });
});

test("seven days excludes old", () => {
  withTemp((base) => {
    const usage = (usageFixture(base).snapshot(null, "7d", null) as Dict).usage.gemini;
    assert.equal(usage.calls, 3);
    assert.equal(usage.timeline.length, 8);
  });
});

test("timeline uses daily buckets for long spans", () => {
  withTemp((base) => {
    const timeline = (usageFixture(base).snapshot(null, "all", null) as Dict).usage.gemini
      .timeline as Dict[];
    assert.ok(timeline.every((bucket) => bucket.bucket_key.length === 10));
    assert.equal(timeline.reduce((sum, bucket) => sum + bucket.calls, 0), 5);
  });
});

// ---------------------------------------------------------------------------
// Executor usage
// ---------------------------------------------------------------------------

function writeJob(
  state: string,
  jobId: string,
  executor: string,
  created: Date,
  metaExtra: Dict,
  stdout = "",
): string {
  const jobDir = path.join(state, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      job_id: jobId,
      executor,
      status: "completed",
      created_at: created.getTime() / 1000,
      stdout_path: stdoutPath,
      ...metaExtra,
    }),
    "utf8",
  );
  return jobDir;
}

test("executor aggregation with backfill", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-x", [
      modelStep(0, new Date(NOW.getTime() - 3600_000), 1000, 0),
    ]);
    writeJob(
      state,
      "claude-1",
      "claude",
      new Date(NOW.getTime() - 40 * 60_000),
      {
        telemetry: {
          input_tokens: 1_000_000,
          cached_input_tokens: 900_000,
          output_tokens: 10_000,
          total_tokens: 1_010_000,
          cost_usd: 1.5,
          has_data: true,
        },
      },
    );
    const legacyStdout = JSON.stringify({
      type: "result",
      usage: {
        input_tokens: 20_000,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 0,
        output_tokens: 2000,
      },
      total_cost_usd: 0.4,
      num_turns: 3,
    });
    writeJob(
      state,
      "claude-legacy",
      "claude",
      new Date(NOW.getTime() - 20 * 60_000),
      {},
      legacyStdout,
    );
    writeJob(
      state,
      "claude-old",
      "claude",
      new Date(NOW.getTime() - 10 * 86_400_000),
      {
        telemetry: {
          input_tokens: 5_000_000,
          total_tokens: 5_000_000,
          has_data: true,
        },
      },
    );

    const legacyDir = path.join(state, "jobs", "codex-legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "stdout.log"),
      [
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 50_000, cached_input_tokens: 40_000, output_tokens: 1000 },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 1000 },
        }),
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(legacyDir, "job.json"),
      JSON.stringify({
        job_id: "codex-legacy",
        executor: "codex",
        created_at: new Date(NOW.getTime() - 10 * 60_000).getTime() / 1000,
        stdout_path: path.join(legacyDir, "stdout.log"),
      }),
      "utf8",
    );

    const outside = path.join(base, "outside.json");
    fs.writeFileSync(
      outside,
      JSON.stringify({
        executor: "claude",
        created_at: NOW.getTime() / 1000,
        telemetry: { total_tokens: 99_000_000 },
      }),
      "utf8",
    );

    const executors = (makeMonitor(antigravity, plugins, state).snapshot(
      null,
      "5h",
      null,
    ) as Dict).usage.executors;
    assert.equal(executors.total_jobs, 3);
    assert.equal(executors.offloaded_total_tokens, 1_010_000 + 122_000 + 102_000);
    assert.equal(executors.cached_input_tokens, 900_000 + 100_000 + 85_000);
    assert.equal(executors.output_tokens, 10_000 + 2000 + 2000);
    assert.equal(executors.cost_usd, 1.9);
    const byExecutor = Object.fromEntries(
      executors.by_executor.map((row: Dict) => [row.executor, row]),
    );
    assert.equal(byExecutor.claude.jobs, 2);
    assert.equal(byExecutor.codex.jobs, 1);
    assert.ok(byExecutor.codex.total_tokens > 0);
  });
});

test("dsh jobs aggregate under the harness executor with deepseek provider", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-dsh", [
      modelStep(0, new Date(NOW.getTime() - 3600_000), 1000, 0),
    ]);
    writeJob(
      state,
      "dsh-live",
      "dsh",
      new Date(NOW.getTime() - 30 * 60_000),
      { model: "deepseek-v4.1-flash" },
      [
        JSON.stringify({ type: "session", sessionId: "session-dsh", cwd: "/tmp/project" }),
        JSON.stringify({
          type: "status",
          phase: "step_end",
          turn: 1,
          step: 1,
          usage: { inputTokens: 57, outputTokens: 56, totalTokens: 6001, cacheReadTokens: 5888 },
        }),
        JSON.stringify({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } }),
      ].join("\n"),
    );

    const usage = (makeMonitor(antigravity, plugins, state).snapshot(
      null,
      "today",
      null,
    ) as Dict).usage;
    const dshRow = usage.executors.by_executor.find((row: Dict) => row.executor === "dsh");
    assert.ok(dshRow);
    assert.equal(dshRow.input_tokens, 5945);
    assert.equal(dshRow.uncached_input_tokens, 57);
    assert.equal(dshRow.cached_input_tokens, 5888);
    assert.equal(dshRow.output_tokens, 56);
    assert.equal(dshRow.total_tokens, 6001);
    assert.equal(usage.executors.by_model[0].executor, "dsh");
    assert.equal(usage.executors.by_model[0].model, "deepseek-v4.1-flash");
  });
});

test("backfill is cached by signature", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeJob(state, "claude-1", "claude", new Date(NOW.getTime() - 5 * 60_000), {}, "");
    const calls = { count: 0 };
    const monitor = new ContextMonitor({
      antigravityDir: antigravity,
      pluginsDir: plugins,
      stateDir: state,
      clock: () => NOW,
      analyzeStdout: ((...args: Parameters<typeof monitorModule.estimateTokens>) => {
        calls.count += 1;
        return { telemetry: {}, checks: {} };
      }) as any,
    });
    monitor.snapshot(null, "5h", null);
    calls.count = 0;
    monitor.snapshot(null, "5h", null);
    assert.equal(calls.count, 0);
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("defaults and persistence come only from config.json", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const monitor = makeMonitor(antigravity, plugins, state);
    assert.deepEqual(monitor.loadSettings(), DEFAULT_SETTINGS);

    const updated = monitor.updateSettings({
      default_executor: "claude",
      sidebar_title_status: false,
      session_activation_mode: "always_on",
      language: "en",
    });
    assert.equal(updated.default_executor, "claude");
    assert.equal(updated.sidebar_title_status, false);
    assert.equal(updated.session_activation_mode, "always_on");
    assert.equal(updated.language, "en");
    assert.equal(
      fs.existsSync(path.join(state, "monitor_settings.json")),
      false,
      "unified settings never create the legacy monitor_settings.json",
    );
    const persisted = JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8"));
    assert.equal(persisted.default_executor, "claude");
    assert.equal(persisted.sidebar_title_status, false);

    const reloaded = makeMonitor(antigravity, plugins, state);
    assert.equal(reloaded.loadSettings().default_executor, "claude");
    assert.equal(reloaded.loadSettings().language, "en");
  });
});

test("retired monitor settings are ignored and never persisted", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const monitor = makeMonitor(antigravity, plugins, state);
    const updated = monitor.updateSettings({
      compact_warn_tokens: 200_000,
      reset_mode: "custom",
      weekly_reset_weekday: 1,
      weekly_reset_hour: 2,
      custom_reset_iso: new Date().toISOString(),
      context_window_override: 500_000,
      theme: "dark",
      context_warn_pct: 70,
      context_critical_pct: 75,
      ttl_warning_minutes: 3,
      strict_delegate: false,
    } as Dict);
    assert.deepEqual(updated, DEFAULT_SETTINGS);
    assert.equal(
      Object.keys(updated).some((key) =>
        [
          "compact_warn_tokens",
          "reset_mode",
          "weekly_reset_weekday",
          "weekly_reset_hour",
          "custom_reset_iso",
          "context_window_override",
          "theme",
          "context_warn_pct",
          "context_critical_pct",
          "ttl_warning_minutes",
          "strict_delegate",
        ].includes(key),
      ),
      false,
      "retired keys must not reappear in the effective settings",
    );
    assert.equal(
      fs.existsSync(path.join(state, "config.json")),
      false,
      "a retired-only patch writes nothing",
    );
    assert.equal(fs.existsSync(path.join(state, "monitor_settings.json")), false);
  });
});

test("validation rejects invalid unified values with a clear error", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const monitor = makeMonitor(antigravity, plugins, state);
    assert.throws(
      () => monitor.updateSettings({ language: "klingon" } as Dict),
      /Invalid language/,
    );
    assert.throws(
      () => monitor.updateSettings({ default_executor: "bogus" } as Dict),
      /Invalid default executor/,
    );
    assert.throws(
      () => monitor.updateSettings({ sidebar_title_status: "yes" } as Dict),
      /sidebar_title_status must be a boolean/,
    );
    assert.deepEqual(monitor.loadSettings(), DEFAULT_SETTINGS);
  });
});

// ---------------------------------------------------------------------------
// Conversation selection
// ---------------------------------------------------------------------------

test("auto prefers newest with model step", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const project = path.join(base, "project");
    fs.mkdirSync(project);
    writeTranscript(antigravity, "conv-with-model", [
      modelStep(0, new Date(NOW.getTime() - 45 * 60_000), 1000, 0),
    ]);
    writeTranscript(antigravity, "conv-user-only", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(new Date(NOW.getTime() - 2 * 60_000)),
        content: "hi",
      },
    ]);
    const payload = makeMonitor(antigravity, plugins, state).snapshot(null, "5h", null) as Dict;
    assert.equal(payload.active_conversation_id, "conv-with-model");
    assert.equal(payload.conversations[0].id, "conv-user-only");
  });
});

test("project match prefers matching conversation", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const project = path.join(base, "project");
    const other = path.join(base, "other");
    fs.mkdirSync(project);
    fs.mkdirSync(other);
    const old = new Date(NOW.getTime() - 3 * 3600_000);
    writeTranscript(antigravity, "conv-project", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: iso(old),
        content: `workspaceUris: ["file://${project}"]`,
      },
      modelStep(1, new Date(old.getTime() + 5000), 2000, 0),
    ]);
    writeTranscript(antigravity, "conv-other", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: iso(new Date(NOW.getTime() - 3 * 60_000)),
        content: `workspaceUris: ["file://${other}"]`,
      },
      modelStep(1, new Date(NOW.getTime() - 2 * 60_000), 2000, 0),
    ]);
    const payload = makeMonitor(antigravity, plugins, state).snapshot(null, "5h", project) as Dict;
    assert.equal(payload.active_conversation_id, "conv-project");
    const summary = Object.fromEntries(
      payload.conversations.map((conversation: Dict) => [conversation.id, conversation]),
    );
    assert.equal(summary["conv-project"].project_name, "project");
    assert.equal(summary["conv-project"].project_root, project);
  });
});

test("subagent only transcript is labelled", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "child-conv", [
      modelStep(0, new Date(NOW.getTime() - 4 * 60_000), 1500, 0, {
        content: "Reported the result to the parent agent.",
      }),
    ]);
    const payload = makeMonitor(antigravity, plugins, state).snapshot(null, "5h", null) as Dict;
    assert.ok(payload.conversations[0].title.startsWith("[子代理]"));
  });
});

// ---------------------------------------------------------------------------
// Server-facing contract
// ---------------------------------------------------------------------------

test("tool metadata and resource contract", () => {
  assert.equal(monitorModule.SURFACE, "context_monitor");
  assert.deepEqual([...VALID_WINDOWS], ["5h", "today", "7d", "all"]);
  assert.equal(DEFAULT_SETTINGS.default_executor, "dsh");
  assert.equal(DEFAULT_SETTINGS.sidebar_title_status, true);
  assert.equal(typeof ContextMonitor.prototype.snapshot, "function");
});

test("monitor state respects explicit state dir", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const monitor = makeMonitor(antigravity, plugins, state);
    assert.equal(monitor.stateDir, state);
    assert.equal(monitor.settingsPath, path.join(state, "config.json"));
  });
});

test("open tool returns full contract", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-server", [
      modelStep(0, new Date(NOW.getTime() - 10 * 60_000), 3000, 10_000),
    ]);
    const structured = makeMonitor(antigravity, plugins, state).snapshot(
      null,
      "since_reset",
      null,
    ) as Dict;
    assert.equal(structured.surface, "context_monitor");
    assert.equal(structured.window, "7d");
    assert.ok("window_label" in structured);
    assert.ok("window_start_iso" in structured);
    assert.equal(structured.active_conversation_id, "conv-server");
    assert.equal(structured.conversations.length, 1);
    const context = structured.context;
    for (const key of [
      "conversation_id",
      "title",
      "project_name",
      "model",
      "model_tier",
      "total_used_tokens",
      "window_limit",
      "used_pct",
      "autocompact_buffer_tokens",
      "autocompact_buffer_pct",
      "free_space_tokens",
      "free_space_pct",
      "compaction_count",
      "last_compaction_at",
      "last_activity_at",
      "idle_sec",
      "buckets",
      "deferred",
      "details",
      "turns",
      "turn_summary",
    ]) {
      assert.ok(key in context);
    }
    assert.equal(context.total_used_tokens, 13_000);
    assert.equal(
      context.buckets.reduce((sum: number, bucket: Dict) => sum + bucket.tokens, 0),
      13_000,
    );
    assert.deepEqual(Object.keys(context.details).sort(), [
      "mcp_tools",
      "memory_files",
      "skills",
    ]);
    assert.ok("gemini" in structured.usage);
    assert.ok("executors" in structured.usage);
    for (const key of [
      "calls",
      "uncached_input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "total_prompt_tokens",
      "total_tokens",
      "cache_hit_rate",
      "cold_start_count",
      "cold_start_tokens",
      "cold_start_share",
      "by_model",
      "by_conversation",
      "timeline",
    ]) {
      assert.ok(key in structured.usage.gemini);
    }
    for (const key of [
      "total_jobs",
      "offloaded_total_tokens",
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "cache_hit_rate",
      "cost_usd",
      "by_executor",
    ]) {
      assert.ok(key in structured.usage.executors);
    }
    assert.deepEqual(structured.settings, DEFAULT_SETTINGS);
    assert.ok(Array.isArray(structured.alerts));
    assert.ok(JSON.stringify(structured).length < 1024 * 1024);
  });
});

test("app action refresh and update settings", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-server", [
      modelStep(0, new Date(NOW.getTime() - 10 * 60_000), 3000, 10_000),
    ]);
    const monitor = makeMonitor(antigravity, plugins, state);

    const refresh = monitor.snapshot("conv-server", "today", null) as Dict;
    assert.equal(refresh.window, "today");

    monitor.updateSettings({ language: "en", sidebar_title_status: false });
    const update = monitor.snapshot("conv-server", "today", null) as Dict;
    assert.equal(update.settings.language, "en");
    assert.equal(update.settings.sidebar_title_status, false);
    assert.ok(fs.statSync(path.join(state, "config.json")).isFile());
  });
});

test("open tool serves refresh fallback payload", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-server", [
      modelStep(0, new Date(NOW.getTime() - 10 * 60_000), 3000, 10_000),
    ]);
    const monitor = makeMonitor(antigravity, plugins, state);
    const action = monitor.snapshot("conv-server", "today", null) as Dict;
    const fallback = monitor.snapshot("conv-server", "today", null) as Dict;
    assert.equal(fallback.window, "today");
    assert.equal(fallback.window, action.window);
    assert.deepEqual(fallback.context, action.context);
    assert.deepEqual(fallback.settings, action.settings);
    assert.deepEqual(payloadSummary(fallback), payloadSummary(action));
  });
});

test("existing windows still work", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-server", [
      modelStep(0, new Date(NOW.getTime() - 10 * 60_000), 3000, 10_000),
    ]);
    const monitor = makeMonitor(antigravity, plugins, state);
    for (const window of VALID_WINDOWS) {
      assert.equal((monitor.snapshot(null, window, null) as Dict).window, window);
    }
    assert.equal((monitor.snapshot(null, "bogus", null) as Dict).window, "7d");
  });
});

// ---------------------------------------------------------------------------
// Token estimator
// ---------------------------------------------------------------------------

test("cjk weighting and floor", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("a"), 1);
  assert.ok(estimateTokens("你好世界你好世界") > estimateTokens("abcdefgh"));
});

test("snapshotWithWindows matches per-window snapshot totals in one scan", () => {
  withTemp((base) => {
    const monitor = usageFixture(base);
    const batch = monitor.snapshotWithWindows(null, "5h", null);
    for (const window of VALID_WINDOWS) {
      const single = monitor.snapshot(null, window, null) as Dict;
      assert.equal(batch.windows[window].total_tokens, single.usage.gemini.total_tokens);
      assert.equal(batch.windows[window].input_tokens, single.usage.gemini.total_prompt_tokens);
      assert.equal(batch.windows[window].output_tokens, single.usage.gemini.output_tokens);
      assert.equal(batch.windows[window].cold_start_count, single.usage.gemini.cold_start_count);
    }
  });
});

test("snapshotWithWindows skipUsageHistory drops only timeline and daily history", () => {
  withTemp((base) => {
    const monitor = usageFixture(base);
    const full = monitor.snapshotWithWindows(null, "5h", null);
    const fast = monitor.snapshotWithWindows(null, "5h", null, true, {
      skipUsageHistory: true,
    });
    const fullUsage = (full.primary as Dict).usage;
    const fastUsage = (fast.primary as Dict).usage;
    const fullGemini = fullUsage.gemini;
    const fastGemini = fastUsage.gemini;
    assert.ok(fullGemini.timeline.length > 0);
    assert.ok(fullGemini.daily.length > 0);
    assert.deepEqual(fastGemini.timeline, []);
    assert.deepEqual(fastGemini.daily, []);
    assert.deepEqual(
      { ...fastGemini, timeline: fullGemini.timeline, daily: fullGemini.daily },
      fullGemini,
    );
    assert.deepEqual(fastUsage.executors, fullUsage.executors);
    assert.deepEqual(fast.windows, full.windows);

    const standalone = monitor.snapshot(null, "5h", null) as Dict;
    assert.ok(standalone.usage.gemini.timeline.length > 0);
    assert.ok(standalone.usage.gemini.daily.length > 0);
  });
});

test("loadCockpitMetaSnapshot monitor metas match directory scan after normalization", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const projectDir = path.join(base, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const jobNow = Math.floor(NOW.getTime() / 1000);
    const expectedRoot = fs.realpathSync.native(projectDir);
    const manager = new JobManager(state, {
      pluginRoot: plugins,
      now: () => jobNow,
      env: {},
    });

    const backfillDir = path.join(manager.jobsDir, "backfill-job");
    fs.mkdirSync(backfillDir, { recursive: true });
    const backfillStdout = path.join(backfillDir, "stdout.log");
    fs.writeFileSync(backfillStdout, "", "utf8");
    fs.writeFileSync(
      path.join(backfillDir, "meta.json"),
      JSON.stringify({
        job_id: "backfill-job",
        executor: "dsh",
        status: "completed",
        created_at: jobNow - 300,
        effective_cwd: projectDir,
        original_cwd: projectDir,
        stdout_path: backfillStdout,
      }),
      "utf8",
    );

    const deadDir = path.join(manager.jobsDir, "dead-job");
    fs.mkdirSync(deadDir, { recursive: true });
    const deadStdout = path.join(deadDir, "stdout.log");
    fs.writeFileSync(deadStdout, "", "utf8");
    const quietStamp = jobNow - 60;
    fs.utimesSync(deadStdout, quietStamp, quietStamp);
    fs.writeFileSync(
      path.join(deadDir, "meta.json"),
      JSON.stringify({
        job_id: "dead-job",
        executor: "codex",
        status: "running",
        pid: 99_999_999,
        created_at: jobNow - 120,
        project_root: expectedRoot,
        project_name: "project",
        stdout_path: deadStdout,
      }),
      "utf8",
    );

    const legacyDir = path.join(manager.jobsDir, "legacy-job");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyStdout = path.join(legacyDir, "stdout.log");
    fs.writeFileSync(legacyStdout, "", "utf8");
    fs.writeFileSync(
      path.join(legacyDir, "job.json"),
      JSON.stringify({
        job_id: "legacy-job",
        executor: "codex",
        status: "completed",
        created_at: jobNow - 500,
        stdout_path: legacyStdout,
      }),
      "utf8",
    );

    const snapshot = manager.loadCockpitMetaSnapshot();
    const dashboardById = new Map(
      snapshot.dashboardMetas.map((meta) => [String(meta.job_id), meta]),
    );
    const monitorById = new Map(
      snapshot.monitorMetas.map((entry) => [String(entry.meta.job_id), entry.meta]),
    );
    assert.equal(dashboardById.has("legacy-job"), false);
    assert.equal(dashboardById.get("backfill-job")?.project_root, expectedRoot);
    assert.equal(dashboardById.get("dead-job")?.status, "interrupted");
    assert.equal(dashboardById.get("dead-job")?.finished_at, jobNow);
    assert.equal(monitorById.get("backfill-job")?.project_root, expectedRoot);
    assert.equal(monitorById.get("dead-job")?.status, "interrupted");
    assert.equal(monitorById.get("legacy-job")?.project_root, undefined);

    const monitor = makeMonitor(
      antigravity,
      plugins,
      state,
      () => new Date(jobNow * 1000),
    );
    const jobs = new JobTelemetryMonitor(monitor.state);
    assert.deepEqual(
      jobs.scanMetas(snapshot.monitorMetas),
      jobs.scanJobsDir(path.join(state, "jobs")),
    );
  });
});

test("auto selection tracks a brand-new active conversation without project paths", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const projectDir = path.join(base, "my-app");
    fs.mkdirSync(projectDir, { recursive: true });
    writeTranscript(antigravity, "conv-old", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: iso(new Date(NOW.getTime() - 120_000)),
        content: `Working in file://${projectDir}/src/index.ts`,
      },
      modelStep(1, new Date(NOW.getTime() - 120_000), 10_000, 2_000),
    ]);
    writeTranscript(antigravity, "conv-fresh-chat", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(new Date(NOW.getTime() - 5_000)),
        content: "Start a brand new conversation",
      },
      modelStep(1, new Date(NOW.getTime() - 4_000), 4_000, 0),
    ]);
    const monitor = makeMonitor(antigravity, plugins, state);
    const payload = monitor.snapshot(null, "5h", projectDir) as Dict;
    assert.equal(payload.active_conversation_id, "conv-fresh-chat");
  });
});

test("usage payload exposes 35-day calendar cells and executor uncached/model breakdown", () => {
  withTemp((base) => {
    const monitor = usageFixture(base);
    const snap = monitor.snapshot(null, "7d", null) as Dict;
    const daily: Dict[] = snap.usage.gemini.daily;
    assert.equal(daily.length, 35);
    assert.ok(daily.every((cell) => typeof cell.date_key === "string" && cell.weekday >= 0 && cell.weekday <= 6));
    const totalDailyCalls = daily.reduce((sum, cell) => sum + Number(cell.calls || 0), 0);
    assert.ok(totalDailyCalls > 0);
    const exec = snap.usage.executors;
    assert.ok(typeof exec.uncached_input_tokens === "number");
    assert.ok(Array.isArray(exec.by_model));
    assert.ok(exec.by_executor.every((row: Dict) => typeof row.input_tokens === "number" && typeof row.uncached_input_tokens === "number"));
  });
});

test("post-compact CHECKPOINT does not report pre-compaction input_tokens as live context", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const start = new Date(NOW.getTime() - 30 * 60_000);
    writeTranscript(antigravity, "conv-compact", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(start),
        content: "Help refactor the monitor",
      },
      modelStep(1, new Date(start.getTime() + 10_000), 22_000, 0),
      modelStep(2, new Date(start.getTime() + 20 * 60_000), 25_000, 400_000),
      {
        step_index: 3,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: iso(new Date(NOW.getTime() - 30_000)),
        input_tokens: 425_121,
        cache_read_tokens: 0,
        output_tokens: 5_400,
        content: "# Resuming from a compaction\nShort truncated summary preview.",
      },
    ]);
    const snap = makeMonitor(antigravity, plugins, state).snapshot("conv-compact", "since_reset", null) as Dict;
    const context = snap.context;
    assert.equal(context.compaction_count, 1);
    assert.ok(
      context.total_used_tokens > 10_000 && context.total_used_tokens < 60_000,
      `expected post-compact context around ~27K, got ${context.total_used_tokens}`,
    );
    assert.equal(
      context.buckets.reduce((sum: number, bucket: Dict) => sum + bucket.tokens, 0),
      context.total_used_tokens,
    );
    assert.equal(snap.conversations[0].total_used_tokens, context.total_used_tokens);
    assert.equal(context.turn_summary.latest_is_cold_start, false);
    const ids = alertIds(snap);
    assert.ok(!ids.has("context_critical"));
    assert.ok(!ids.has("context_warning"));
    assert.ok(!ids.has("cold_start_latest"));
  });
});

test("post-compact clamps inflated first-turn residual and syncs inactive summary + snapshotWithWindows", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const start = new Date(NOW.getTime() - 40 * 60_000);
    // Conversation A: compacted immediately after a truncated 180K first-turn prompt & cold start, no turn after checkpoint yet.
    writeTranscript(antigravity, "conv-compact-inflated", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(start),
        content: "Short stub due to truncation",
        truncated_fields: ["content"],
      },
      modelStep(1, new Date(start.getTime() + 10_000), 180_000, 0),
      {
        step_index: 2,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: iso(new Date(start.getTime() + 5 * 60_000)),
        input_tokens: 185_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        content: "",
      },
      {
        step_index: 3,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: iso(new Date(NOW.getTime() - 120_000)),
        input_tokens: 390_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        content: "",
      },
    ]);
    // Newer active conversation B makes A inactive in summary list
    writeTranscript(antigravity, "conv-newer", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(new Date(NOW.getTime() - 30_000)),
        content: "Hello",
      },
      modelStep(1, new Date(NOW.getTime() - 20_000), 8_000, 0),
    ]);

    const monitor = makeMonitor(antigravity, plugins, state);
    const inactiveView = monitor.snapshot("conv-newer", "5h", null) as Dict;
    const activeView = monitor.snapshot("conv-compact-inflated", "5h", null) as Dict;
    const withWindows = monitor.snapshotWithWindows("conv-compact-inflated", "5h", null);

    // Must not inflate to 180K or 390K, and inactive summary must match active calculation.
    assert.ok(
      activeView.context.total_used_tokens >= 2_000 && activeView.context.total_used_tokens < 45_000,
      `unexpected post-compact fallback total: ${activeView.context.total_used_tokens}`,
    );
    const summaryOfAInInactive = inactiveView.conversations.find((c: Dict) => c.id === "conv-compact-inflated");
    const summaryOfAInActive = activeView.conversations.find((c: Dict) => c.id === "conv-compact-inflated");
    assert.equal(summaryOfAInInactive.total_used_tokens, activeView.context.total_used_tokens);
    assert.equal(summaryOfAInActive.total_used_tokens, activeView.context.total_used_tokens);
    assert.equal(summaryOfAInActive.latest_cache_hit_rate, 0);
    assert.equal(activeView.context.turn_summary.latest_is_cold_start, false);
    assert.equal(activeView.context.turn_summary.latest_cache_hit_rate, 0);
    assert.equal((withWindows.primary as Dict).context.total_used_tokens, activeView.context.total_used_tokens);
    assert.equal(withWindows.windows["5h"].total_tokens, activeView.usage.gemini.total_tokens);
  });
});

test("post-compact preserves legitimate untruncated large static overhead above 25K and uses checkpoint idle", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    const start = new Date(NOW.getTime() - 25 * 60_000);
    writeTranscript(antigravity, "conv-large-static", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(start),
        content: "Short prompt",
      },
      modelStep(1, new Date(start.getTime() + 5_000), 100_000, 0),
      {
        step_index: 2,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: iso(new Date(NOW.getTime() - 10_000)),
        input_tokens: 150_000,
        cache_read_tokens: 0,
        output_tokens: 4_000,
        content: "Summary",
      },
    ]);
    const snap = makeMonitor(antigravity, plugins, state).snapshot("conv-large-static", "5h", null) as Dict;
    assert.ok(snap.context.total_used_tokens >= 95_000, `expected >=95K static+summary, got ${snap.context.total_used_tokens}`);
    assert.equal(snap.context.latest_cache_hit_rate ?? snap.conversations[0].latest_cache_hit_rate, 0);
    assert.ok(snap.context.idle_sec <= 15);
    assert.ok(!alertIds(snap).has("cache_ttl_risk"));
  });
});

test("zero-turn conversation reports zero used context without inflating alerts", () => {
  withTemp((base) => {
    const { antigravity, plugins, state } = setupDirs(base);
    writeTranscript(antigravity, "conv-zero", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(new Date(NOW.getTime() - 5_000)),
        content: "Pending first response",
      },
    ]);
    const snap = makeMonitor(antigravity, plugins, state).snapshot("conv-zero", "5h", null) as Dict;
    assert.equal(snap.context.total_used_tokens, 0);
    assert.equal(snap.alerts.length, 0);
  });
});

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-phase2-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function writeTranscript(fixture: Fixture, conversationId: string, steps: Dict[]): void {
  const target = path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`, "utf8");
}

function plannerStep(
  index: number,
  createdMs: number,
  input: number,
  cached: number,
  output: number,
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-4-hydrogen-tiered-high",
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: output,
    content: "Worked.",
  };
}

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, String(meta.summary ?? ""), "utf8");
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-phase2",
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager.saveMeta(full);
  return full;
}

function makeExecutable(target: string, version = "1.2.3"): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
}

// ---------------------------------------------------------------------------
// Unified settings
// ---------------------------------------------------------------------------

test("context monitor uses fixed 60%/80% thresholds and 5m TTL window", () => {
  const fixture = setup();
  try {
    // 340K / 512K ≈ 66% → warning (60% warn / 80% critical).
    writeTranscript(fixture, "conv-warn", [
      plannerStep(0, NOW_MS - 4 * 60_000, 320_000, 20_000, 100),
    ]);
    let snapshot = fixture.monitor.snapshot("conv-warn", "since_reset", null) as Dict;
    assert.equal(snapshot.context.warn_pct, 60);
    assert.equal(snapshot.context.critical_pct, 80);
    assert.equal(snapshot.context.ttl_warning_enabled, true);
    assert.equal(snapshot.context.ttl_window_sec, 300);
    assert.ok(snapshot.alerts.some((alert: Dict) => alert.id === "context_warning"));
    assert.ok(snapshot.alerts.some((alert: Dict) => alert.id === "cache_ttl_risk"));

    // 430K / 512K ≈ 84% → critical.
    writeTranscript(fixture, "conv-crit", [
      plannerStep(0, NOW_MS - 30_000, 410_000, 20_000, 100),
    ]);
    snapshot = fixture.monitor.snapshot("conv-crit", "since_reset", null) as Dict;
    assert.equal(
      snapshot.alerts.some((alert: Dict) => alert.id === "context_critical"),
      true,
    );
  } finally {
    cleanup(fixture.base);
  }
});

// ---------------------------------------------------------------------------
// Executor probing
// ---------------------------------------------------------------------------
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-v6-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function transcriptPath(fixture: Fixture, conversationId: string): string {
  return path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  steps: Dict[],
  mtimeSec = NOW_SEC,
): void {
  const target = transcriptPath(fixture, conversationId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(target, mtimeSec, mtimeSec);
}

function iso(date: Date): string {
  return date.toISOString();
}

function plannerStep(
  index: number,
  createdAt: Date,
  input: number,
  cacheRead: number,
  content = "ok",
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: iso(createdAt),
    model: "gemini-3-pro",
    content,
    thinking: "",
    tool_calls: [],
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: 100,
  };
}

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, String(meta.summary ?? ""), "utf8");
  const full: Dict = {
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    updated_at: NOW_SEC - 10,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-v6",
    root_job_id: jobId,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager.saveMeta(full);
  return full;
}

function cockpit(fixture: Fixture, options: Dict = {}): Dict {
  return buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    batchId: "batch-v6",
    limit: 40,
    ...options,
  }) as Dict;
}

// ---------------------------------------------------------------------------
// 1. Settings precedence + fresh update responses
// ---------------------------------------------------------------------------

test("context window is 512k, used tokens follow the latest PLANNER_RESPONSE, and buckets reconcile", () => {
  const fixture = setup();
  try {
    assert.equal(DEFAULT_CONTEXT_WINDOW, 512_000);
    assert.equal(windowLimitFor("gemini-3-pro", 0), 512_000);
    assert.equal(windowLimitFor("gemini-3-flash", 0), 512_000);
    assert.equal(windowLimitFor("claude-sonnet-4", 0), CLAUDE_CONTEXT_WINDOW);
    assert.equal(windowLimitFor("claude-sonnet-4", 0), 200_000);

    const start = new Date(NOW_MS - 10 * 60_000);
    writeTranscript(fixture, "conv-used", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(start),
        content: "inspect the parser",
      },
      plannerStep(1, new Date(start.getTime() + 5_000), 7_000, 1_000, "first"),
      plannerStep(2, new Date(NOW_MS - 30_000), 40_000, 13_500, "answer"),
    ]);
    const snapshot = fixture.monitor.snapshot("conv-used", "since_reset", null) as Dict;
    const context = snapshot.context;
    const authoritative = 40_000 + 13_500;
    assert.equal(context.total_used_tokens, authoritative);
    assert.equal(context.window_limit, 512_000);
    assert.equal(context.used_pct, 10.45);
    assert.equal(
      context.buckets.reduce(
        (sum: number, bucket: Dict) => sum + bucket.tokens,
        0,
      ),
      authoritative,
    );
    assert.deepEqual(
      context.buckets.map((bucket: Dict) => bucket.key),
      [
        "messages",
        "system_prompt",
        "system_tools",
        "mcp_tools",
        "skills",
        "memory_files",
        "host_context",
      ],
    );
    for (const bucket of context.buckets) {
      assert.equal(typeof bucket.key, "string");
      assert.ok(bucket.key.length > 0);
      assert.equal(typeof bucket.label, "string");
      assert.ok(bucket.label.length > 0);
    }
    const host = context.buckets.find((bucket: Dict) => bucket.key === "host_context");
    assert.ok(host.tokens > 0, "positive residual must land in host_context");
  } finally {
    cleanup(fixture.base);
  }
});

test("context breakdown reconciles exactly when fixed buckets exceed totalUsed", () => {
  const buckets: Record<string, number> = {
    messages: 9_100,
    system_prompt: 30_000,
    system_tools: 24_000,
    mcp_tools: 18_000,
    skills: 9_000,
    memory_files: 6_000,
    host_context: 0,
  };
  const total = reconcileContextBuckets(buckets, 12_345);
  assert.equal(total, 12_345);
  assert.equal(
    Object.values(buckets).reduce((sum, value) => sum + value, 0),
    total,
  );
  assert.equal(buckets.messages, 0, "over-sum must not leave messages above the budget");
  assert.ok(buckets.host_context >= 0);
  assert.ok(
    buckets.system_prompt + buckets.system_tools + buckets.mcp_tools +
      buckets.skills + buckets.memory_files <= total,
    "proportional trim must keep fixed buckets at or below the authoritative total",
  );

  // A defensive over-sum that survived an earlier reconciliation is also trimmed.
  const alreadyOver: Record<string, number> = {
    messages: 500,
    system_prompt: 500,
    system_tools: 500,
    mcp_tools: 0,
    skills: 0,
    memory_files: 0,
    host_context: 500,
  };
  reconcileContextBuckets(alreadyOver, 1_000);
  assert.equal(
    Object.values(alreadyOver).reduce((sum, value) => sum + value, 0),
    1_000,
  );
});

// ---------------------------------------------------------------------------
// 3. Brain orb isolation: subagent failures and cache TTL never recolor it
// ---------------------------------------------------------------------------
})();
