// Composition contract tests: collaborators are independent classes, the
// monitor wires them explicitly and no domain class inherits from another.

import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ContextMonitor } from "./monitor";
import { ContextMonitorState } from "./state";
import { JobTelemetryMonitor } from "./jobs_reader";
import { TranscriptMonitor, TranscriptParser } from "./transcript_reader";
import { ContextMonitorCache } from "./cache";
import { TrajectoryMonitor } from "./trajectory";
import { ResourcesMonitor } from "./resources";
import { ContextBuilderMonitor } from "./context_builder";
import { UsageMonitor } from "./usage_windows";
import { DEFAULT_SETTINGS } from "./types";
import { iso } from "./helpers";

const NOW = new Date(2026, 4, 20, 12, 0, 0);

function tmpBase(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-composition-"));
}

function setup(base: string): {
  antigravity: string;
  plugins: string;
  state: string;
  stateDir: string;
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
  return { antigravity, plugins, state, stateDir: state };
}

function makeState(dirs: {
  antigravity: string;
  plugins: string;
  state: string;
}): ContextMonitorState {
  return new ContextMonitorState({
    antigravityDir: dirs.antigravity,
    pluginsDir: dirs.plugins,
    stateDir: dirs.state,
    clock: () => NOW,
  });
}

function seedJob(stateDir: string, id: string, projectRoot: string): void {
  const jobDir = path.join(stateDir, "jobs", id);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      job_id: id,
      executor: "claude",
      model: "claude-sonnet",
      project_root: projectRoot,
      project_name: path.basename(projectRoot),
      status: "done",
      created_at: new Date(NOW.getTime() - 60_000).toISOString(),
      telemetry: {
        input_tokens: 1_200,
        cached_input_tokens: 200,
        output_tokens: 300,
        total_tokens: 1_500,
      },
    }),
    "utf8",
  );
}

function writeTranscript(
  antigravity: string,
  conversationId: string,
  steps: Array<Record<string, unknown>>,
): string {
  const target = path.join(
    antigravity,
    "brain",
    conversationId,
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

test("every context class is a direct Object subclass", () => {
  const classes = [
    ContextMonitorState,
    JobTelemetryMonitor,
    TranscriptMonitor,
    ContextMonitorCache,
    TrajectoryMonitor,
    ResourcesMonitor,
    ContextBuilderMonitor,
    UsageMonitor,
    ContextMonitor,
  ];
  for (const candidate of classes) {
    assert.equal(
      Object.getPrototypeOf(candidate.prototype),
      Object.prototype,
      `${candidate.name} must not extend another domain class`,
    );
  }
});

test("job telemetry reads a job directory with only shared state", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const project = path.join(base, "project");
    fs.mkdirSync(project, { recursive: true });
    seedJob(dirs.state, "job-standalone", project);

    const state = makeState(dirs);
    const jobs = new JobTelemetryMonitor(state);
    assert.equal(jobs instanceof ContextMonitorState, false);

    const scanned = jobs.scanJobs();
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].job_id, "job-standalone");
    assert.equal(scanned[0].executor, "claude");
    assert.equal(scanned[0].telemetry.total_tokens, 1_500);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("usage collaborator resolves windows and aggregates with only shared state", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const state = makeState(dirs);
    const usage = new UsageMonitor(state);
    assert.equal(usage instanceof ContextMonitorState, false);

    const [windowKey, start, label] = usage.resolveWindow(
      "5h",
      DEFAULT_SETTINGS,
      [],
      [],
      NOW,
    );
    assert.equal(windowKey, "5h");
    assert.equal(label, "近 5 小时");
    assert.equal(start.getTime(), NOW.getTime() - 5 * 3600_000);

    const alerts = usage.buildAlerts(null, {}, DEFAULT_SETTINGS, NOW);
    assert.deepEqual(alerts, []);

    const aggregate = usage.buildUsage([], [], start, NOW, windowKey);
    assert.equal(aggregate.gemini.calls, 0);
    assert.equal(aggregate.gemini.total_tokens, 0);
    assert.equal(aggregate.executors.total_jobs, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("mid collaborators compose peers explicitly without ancestor construction", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const project = path.join(base, "project");
    fs.mkdirSync(project, { recursive: true });
    seedJob(dirs.state, "job-composed", project);
    writeTranscript(dirs.antigravity, "conv-composed", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(NOW.getTime() - 120_000).toISOString(),
        content: "Explain the composition wiring",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW.getTime() - 60_000).toISOString(),
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 2_000,
        cache_read_tokens: 1_000,
        output_tokens: 100,
        content: "The monitor wires the collaborators.",
      },
    ]);

    const state = makeState(dirs);
    const jobs = new JobTelemetryMonitor(state);
    const transcript = new TranscriptMonitor(state);
    const cache = new ContextMonitorCache(state, transcript);
    const trajectory = new TrajectoryMonitor(state, jobs, transcript, cache);
    const resources = new ResourcesMonitor(state);
    const builder = new ContextBuilderMonitor(resources);

    const jobRoots = transcript.jobRoots(jobs.scanJobs());
    const conversations = cache.scanConversations(jobRoots, jobs.scanJobs());
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].id, "conv-composed");

    const context = builder.buildContext(conversations[0], DEFAULT_SETTINGS, NOW);
    assert.equal(context.conversation_id, "conv-composed");
    assert.ok(context.total_used_tokens > 0);

    const snapshot = trajectory.trajectorySnapshot({
      conversationId: "conv-composed",
    });
    assert.equal(snapshot.conversation_id, "conv-composed");
    assert.ok(snapshot.conversations.length >= 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("ContextMonitor exposes the facade over wired collaborators", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    writeTranscript(dirs.antigravity, "conv-facade", [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW.getTime() - 60_000).toISOString(),
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 4_000,
        cache_read_tokens: 1_000,
        output_tokens: 200,
        content: "Wired.",
      },
    ]);
    const monitor = new ContextMonitor({
      antigravityDir: dirs.antigravity,
      pluginsDir: dirs.plugins,
      stateDir: dirs.state,
      clock: () => NOW,
    });
    assert.equal(Object.getPrototypeOf(ContextMonitor.prototype), Object.prototype);
    assert.equal(monitor instanceof ContextMonitorState, false);
    assert.equal(monitor.stateDir, dirs.state);

    const payload = monitor.snapshot("conv-facade", "5h", null);
    assert.equal(payload.active_conversation_id, "conv-facade");
    assert.equal(payload.context.conversation_id, "conv-facade");
    assert.ok(payload.usage.gemini.calls >= 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("ContextMonitor wires one shared state and collaborators own no cache maps", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const monitor = new ContextMonitor({
      antigravityDir: dirs.antigravity,
      pluginsDir: dirs.plugins,
      stateDir: dirs.state,
      clock: () => NOW,
    });
    const wired = monitor as any;
    const state = monitor.state;

    const statefulCollaborators = [
      wired._jobs,
      wired._transcript,
      wired._cache,
      wired._trajectory,
      wired._resources,
      wired._usage,
    ];
    for (const collaborator of statefulCollaborators) {
      assert.equal(
        collaborator.state,
        state,
        `${collaborator.constructor.name} must use the monitor's state instance`,
      );
    }
    assert.equal(wired._builder.resources, wired._resources);
    assert.equal(wired._resources.state, state);

    const cacheFields = [
      "_jobMetaCache",
      "_stdoutCache",
      "_transcriptCache",
      "_convCache",
      "_trajectoryDiskCache",
      "_fileTokenCache",
    ];
    for (const collaborator of [...statefulCollaborators, wired._builder]) {
      for (const key of Object.keys(collaborator)) {
        assert.equal(
          collaborator[key] instanceof Map,
          false,
          `${collaborator.constructor.name}.${key} must not own a cache map`,
        );
      }
      for (const field of cacheFields) {
        assert.equal(
          field in collaborator,
          false,
          `${collaborator.constructor.name} must not own ${field}`,
        );
      }
    }
    for (const field of cacheFields) {
      assert.ok((state as any)[field] instanceof Map, `state must own ${field}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("standalone cache delegates to the transcript's injected parser", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const conversationId = "11111111-1111-4111-8111-111111111111";
    const target = writeTranscript(dirs.antigravity, conversationId, [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW.getTime() - 60_000).toISOString(),
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 1_000,
        cache_read_tokens: 0,
        output_tokens: 50,
        content: "parser seam",
      },
    ]);
    const parserCalls: string[] = [];
    const customParser: TranscriptParser = (received) => {
      parserCalls.push(received);
      return [];
    };
    const state = makeState(dirs);
    const transcript = new TranscriptMonitor(state, customParser);
    const cache = new ContextMonitorCache(state, transcript);

    const conversations = cache.scanConversations([]);

    assert.deepEqual(parserCalls, [target]);
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].id, conversationId);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("patching ContextMonitor._clock updates facade and collaborator timestamps", () => {
  const base = tmpBase();
  try {
    const dirs = setup(base);
    const monitor = new ContextMonitor({
      antigravityDir: dirs.antigravity,
      pluginsDir: dirs.plugins,
      stateDir: dirs.state,
      clock: () => NOW,
    });
    const patched = new Date(NOW.getTime() + 3_600_000);

    (monitor as any)._clock = () => patched;

    assert.equal(monitor.state._clock().getTime(), patched.getTime());
    assert.equal(
      (monitor as any)._trajectory.state._clock().getTime(),
      patched.getTime(),
    );

    const payload = monitor.snapshot(null, "5h", null);
    assert.equal(payload.generated_at, iso(patched));

    const trajectoryPayload = monitor.trajectorySnapshot({});
    assert.equal(trajectoryPayload.generated_at, iso(patched));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
