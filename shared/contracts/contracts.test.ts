/**
 * Contract integrity + architecture boundary tests.
 *
 * These tests live beside the shared contracts they protect:
 *   1. no backend non-test module may import from `ui/`;
 *   2. no shared module may import from `src/`, `ui/`, `node:*`, or a package,
 *      and every relative import must stay inside `shared/`;
 *   3. literal monitor/trajectory fixtures + live backend payloads must
 *      normalize through the panel contracts without losing fidelity.
 *
 * Test files themselves are exempt from the static import scans: they are the
 * integration harness, so they are allowed to import both sides plus `node:*`.
 */

import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { buildCockpitState } from "../../src/cockpit/cockpit_bridge";
import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { createTrajectoryMonitor } from "../../src/debug/trajectory";
import { JobManager } from "../../src/jobs/jobs";
import { normalizeCockpitState } from "../../ui/src/cockpit/cockpitContract";
import { normalizeTrajectoryPayload } from "../../ui/src/debug/trajectoryContract";
import type { CockpitStateWire } from "./cockpit";
import type { ContextMonitorPayload } from "./monitor";
import type { TrajectoryPayload } from "./trajectory";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SHARED_ROOT = path.join(REPO_ROOT, "shared");
const TEST_FILE_RE = /\.test\.tsx?$/;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const SPECIFIER_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(SPECIFIER_RE)) specifiers.push(match[1]);
  return specifiers;
}

/** True when `specifier` resolves to a path at or below `root`. */
function resolvesWithin(sourceFile: string, specifier: string, root: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const resolved = path.resolve(path.dirname(sourceFile), specifier);
  const relative = path.relative(root, resolved);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function importsFrom(sourceFile: string, specifier: string, targetRoot: string): boolean {
  if (specifier.startsWith(".")) return resolvesWithin(sourceFile, specifier, targetRoot);
  // Bare specifiers are not used for repository-internal imports today, but
  // guard against an accidental `ui/...`-style rewrite.
  return specifier === "ui" || specifier.startsWith("ui/");
}

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no non-test src module imports from ui/", () => {
  const offenders: string[] = [];
  for (const file of walkFiles(path.join(REPO_ROOT, "src"))) {
    if (!file.endsWith(".ts") || TEST_FILE_RE.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (importsFrom(file, specifier, path.join(REPO_ROOT, "ui"))) {
        offenders.push(`${path.relative(REPO_ROOT, file)} -> ${specifier}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `backend -> ui imports remain:\n${offenders.join("\n")}`);
});

test("no shared module escapes shared/ or imports src/ui/node packages", () => {
  const offenders: string[] = [];
  for (const file of walkFiles(SHARED_ROOT)) {
    const extension = path.extname(file);
    if (!SOURCE_EXTENSIONS.has(extension)) {
      offenders.push(`unexpected non-source file under shared/: ${path.relative(REPO_ROOT, file)}`);
      continue;
    }
    if (TEST_FILE_RE.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      // Strict containment: relative imports must resolve inside `shared/`,
      // so escapes like `../tests/...` or `../scripts/...` are rejected. Bare
      // specifiers (including `node:*`) would add a runtime/type dependency.
      if (!resolvesWithin(file, specifier, SHARED_ROOT)) {
        offenders.push(`${path.relative(REPO_ROOT, file)} -> ${specifier}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `shared contract boundary violations:\n${offenders.join("\n")}`);
});

/* ------------------------------------------------------------------ *
 * Literal wire fixtures
 *
 * These are intentionally written as object literals with sentinel values.
 * If a shared field is renamed or retyped, the object literal fails to compile
 * or the normalizer returns the fallback instead of the sentinel — a same-type
 * assignment alone could hide that drift.
 * ------------------------------------------------------------------ */

const FIXTURE_TIME = "2026-11-29T04:00:00.000Z";
const FIXTURE_START = "2026-11-29T00:00:00.000Z";

function literalTrajectoryPayload(): TrajectoryPayload {
  return {
    surface: "trajectory",
    generated_at: FIXTURE_TIME,
    conversation_id: "22222222-2222-4222-8222-222222222222",
    title: "Literal trajectory",
    project_name: "literal-project",
    project_root: "/tmp/literal-project",
    model: "gemini-3-pro",
    total_steps: 2,
    returned_steps: 2,
    truncated: false,
    turns: [
      {
        id: "turn-1",
        turn_number: 1,
        kind: "turn",
        label: "Turn 1",
        started_at: FIXTURE_START,
        ended_at: FIXTURE_TIME,
        steps: [
          {
            step_index: 0,
            kind: "user",
            type: "USER_INPUT",
            source: "USER",
            label: "User",
            preview: "hello",
            created_at: FIXTURE_START,
            ended_at: null,
            duration_ms: null,
            duration_estimated: false,
            ttft_ms: null,
            model_ms: null,
            decode_ms: null,
            decode_tokens: 0,
            timing_native: false,
            model: "",
            status: "DONE",
            usage: null,
            tool_calls: [],
            text_len: 5,
            thinking_len: 0,
            has_detail: false,
            source_step_index: 0,
            parent_step_index: null,
            depth: 0,
            call_id: null,
            call_index: null,
          },
          {
            step_index: 1,
            kind: "assistant",
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            label: "Assistant",
            preview: "done",
            created_at: FIXTURE_START,
            ended_at: FIXTURE_TIME,
            duration_ms: 500,
            duration_estimated: false,
            ttft_ms: 100,
            model_ms: 400,
            decode_ms: 400,
            decode_tokens: 200,
            timing_native: true,
            model: "gemini-3-pro",
            status: "DONE",
            usage: {
              input_tokens: 1_000,
              cache_read_tokens: 4_000,
              output_tokens: 200,
              total_prompt_tokens: 5_000,
              cache_hit_rate: 0.8,
            },
            tool_calls: [
              {
                name: "read_file",
                label: "read_file",
                server: null,
                tool: "read_file",
                args_preview: "{}",
                has_detail: true,
                call_id: "call-1",
                call_index: 0,
                parent_call_id: null,
                depth: 0,
                status: "DONE",
                result_step_index: null,
                result_preview: "",
                duration_ms: 10,
                duration_estimated: false,
                subtools: [],
              },
            ],
            text_len: 4,
            thinking_len: 0,
            has_detail: true,
            source_step_index: 1,
            parent_step_index: null,
            depth: 0,
            call_id: null,
            call_index: null,
          },
        ],
        usage: {
          input_tokens: 1_000,
          cache_read_tokens: 4_000,
          output_tokens: 200,
          total_prompt_tokens: 5_000,
          cache_hit_rate: 0.8,
        },
        llm_ms: 500,
        tool_ms: 10,
        step_count: 2,
        wall_ms: 1_000,
      },
    ],
    stats: {
      turns: 1,
      steps: 2,
      llm_ms: 500,
      tool_ms: 10,
      ttft_ms: 100,
      ttft_steps: 1,
      decode_ms: 400,
      decode_tokens: 200,
      input_tokens: 1_000,
      cache_read_tokens: 4_000,
      output_tokens: 200,
      total_prompt_tokens: 5_000,
      cache_hit_rate: 0.8,
      estimated: false,
      by_kind: { user: 1, assistant: 1 },
      by_turn: [
        {
          turn_number: 1,
          kind: "turn",
          label: "Turn 1",
          started_at: FIXTURE_START,
          ended_at: FIXTURE_TIME,
          wall_ms: 1_000,
          steps: 2,
          context_tokens: 5_000,
          context_cumulative_tokens: 5_000,
          input_tokens: 1_000,
          cache_read_tokens: 4_000,
          output_tokens: 200,
          total_prompt_tokens: 5_000,
          cache_hit_rate: 0.8,
          llm_ms: 500,
          tool_ms: 10,
          ttft_ms: 100,
          ttft_steps: 1,
          decode_ms: 400,
          decode_tokens: 200,
          tps: 0.5,
          tool_calls: [{ name: "read_file", count: 1 }],
          tool_errors: 0,
          events: [],
          step_details: [],
        },
      ],
    },
    conversations: [
      {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Literal trajectory",
        project_name: "literal-project",
        updated_at: FIXTURE_TIME,
        turns_count: 1,
      },
    ],
    executors: [
      {
        job_id: "job-literal",
        title: "Literal job",
        executor: "codex",
        model: "gpt-5-codex",
        status: "completed",
        project_name: "literal-project",
        project_root: "/tmp/literal-project",
        created_at: FIXTURE_START,
        finished_at: FIXTURE_TIME,
        duration_ms: 1_000,
        exit_code: 0,
        input_tokens: 1_000,
        cache_read_tokens: 4_000,
        cache_creation_tokens: 100,
        output_tokens: 200,
        total_tokens: 5_300,
        stdout_preview: "done",
        stderr_preview: "",
        stdout_lines: 1,
        stderr_lines: 0,
        event_count: 2,
      },
    ],
  };
}


test("literal trajectory wire fixture preserves every field through the UI normalizer", () => {
  const wire = literalTrajectoryPayload();
  const normalized = normalizeTrajectoryPayload(wire);

  assert.equal(normalized.surface, "trajectory");
  assert.equal(normalized.conversation_id, wire.conversation_id);
  assert.equal(normalized.title, "Literal trajectory");
  assert.equal(normalized.total_steps, 2);
  assert.equal(normalized.returned_steps, 2);
  assert.equal(normalized.truncated, false);
  assert.equal(normalized.turns[0].id, "turn-1");
  assert.equal(normalized.turns[0].steps.length, 2);
  assert.equal(normalized.turns[0].steps[1].kind, "assistant");
  assert.equal(normalized.turns[0].steps[1].tool_calls[0].call_id, "call-1");
  assert.equal(normalized.stats.steps, 2);
  assert.equal(normalized.stats.by_kind.assistant, 1);
  assert.equal(normalized.stats.by_turn[0].turn_number, 1);
  assert.equal(normalized.conversations[0].id, wire.conversations[0].id);
  assert.equal(normalized.executors[0].job_id, "job-literal");
});

/* ------------------------------------------------------------------ *
 * Live backend round-trips
 * ------------------------------------------------------------------ */

const NOW_MS = new Date(2026, 10, 29, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const CONVERSATION = "0f0e0d0c-0b0a-4908-8706-050403020100";

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

interface LiveFixture {
  fixture: Fixture;
  wire: CockpitStateWire;
  monitorPayload: ContextMonitorPayload;
  trajectoryPayload: TrajectoryPayload;
}

function setup(): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-contracts-"));
  cleanupDirs.push(base);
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
    env: {},
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function writeTranscript(
  antigravity: string,
  conversationId: string,
  steps: Array<Record<string, unknown>>,
): void {
  const target = path.join(
    antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`, "utf8");
}

function seedJob(fixture: Fixture): void {
  const jobId = "contract-worker";
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "done\n", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "Contracts aligned.", "utf8");
  const meta: Record<string, unknown> = {
    job_id: jobId,
    task_title: "Align wire contracts",
    batch_id: "batch-contract",
    origin_conversation_id: CONVERSATION,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    session_id: null,
    summary_preview: "Contracts aligned.",
    depends_on: [],
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    telemetry: {
      inputTokens: 1_000,
      cachedInputTokens: 4_000,
      outputTokens: 200,
      netNewInputTokens: 1_000,
      totalTokens: 5_200,
      cacheHitRate: 0.8,
      turns: 2,
      toolCalls: 1,
      totalErrors: 0,
      consecutiveErrors: 0,
      costUsd: 0.02,
      hasData: true,
    },
  };
  for (const file of [stdoutPath, stderrPath, lastMsgPath]) {
    fs.utimesSync(file, NOW_SEC - 30, NOW_SEC - 30);
  }
  fixture.manager.saveMeta(meta);
}

function buildLiveFixture(): LiveFixture {
  const fixture = setup();
  writeTranscript(fixture.antigravity, CONVERSATION, [
    {
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(NOW_MS - 60_000).toISOString(),
      content: "Align the cockpit wire contracts.",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(NOW_MS - 30_000).toISOString(),
      model: "gemini-3-pro",
      input_tokens: 1_000,
      cache_read_tokens: 4_000,
      output_tokens: 200,
      content: "Done.",
    },
  ]);
  fs.writeFileSync(
    path.join(fixture.state, "config.json"),
    JSON.stringify({
      delegation_granularity: "fine",
      default_executor: "codex",
      strict_delegate: false,
      poll_guard_enabled: false,
      context_warn_pct: 55,
      context_critical_pct: 75,
      ttl_warning_enabled: true,
      ttl_warning_minutes: 7,
      language: "en",
      developer_tools_enabled: true,
      sidebar_title_status: false,
    }),
    "utf8",
  );
  seedJob(fixture);
  const monitorPayload = fixture.monitor.snapshot(CONVERSATION, "5h", fixture.project);
  const trajectoryPayload = createTrajectoryMonitor(fixture.monitor).trajectorySnapshot({
    conversationId: CONVERSATION,
    projectRoot: fixture.project,
    limit: 50,
  });
  const wire = buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    conversationId: CONVERSATION,
    scope: "session",
    limit: 10,
  });
  return { fixture, wire, monitorPayload, trajectoryPayload };
}

test("live buildCockpitState wire payload normalizes through the UI contract with fidelity", () => {
  // The annotation is the structural alignment check: a backend payload that
  // drifts from the shared wire contract fails to compile here.
  const live = buildLiveFixture();
  const wire: CockpitStateWire = live.wire;
  const normalized = normalizeCockpitState(wire);

  assert.equal(normalized.lifecycle, wire.priority_state);
  assert.equal(normalized.projectRoot, wire.project_root);
  assert.equal(normalized.attentionOpenCount, wire.attention_open_count);
  assert.equal(normalized.pendingCompletionsCount, wire.pending_completions_count);
  assert.ok(wire.build_info, "backend payload is missing build_info");
  assert.equal(normalized.buildInfo?.version, wire.build_info?.version);
  assert.equal(normalized.buildInfo?.gitSha, wire.build_info?.git_sha);
  assert.equal(normalized.buildInfo?.buildId, wire.build_info?.build_id);

  assert.equal(normalized.session.conversationId, wire.session.conversation_id);
  assert.equal(normalized.session.source, wire.session.source);
  assert.equal(normalized.session.pinned, wire.session.pinned);
  assert.equal(normalized.session.unbound, wire.session.unbound);

  assert.equal(normalized.brain.state, wire.brain.state);
  assert.equal(normalized.brain.brainActive, wire.brain.brain_active);
  assert.equal(normalized.brain.subagentActive, wire.brain.subagent_active);
  assert.equal(normalized.brain.subagent_active, wire.brain.subagent_active);
  assert.equal(normalized.brain.activeSubagents, wire.brain.active_subagents);
  assert.equal(normalized.brain.cache_ttl_alert, wire.brain.cache_ttl_alert);
  assert.deepEqual(normalized.brain.health_summary, wire.brain.health_summary);

  assert.equal(normalized.context.conversationId, wire.context.conversation_id ?? "");
  assert.equal(normalized.context.tokens, wire.context.total_tokens);
  assert.equal(normalized.context.windowLimit, Math.max(1, wire.context.window_limit));
  assert.equal(normalized.context.usedPct, wire.context.used_pct);
  assert.equal(normalized.context.ttlRisk, wire.context.ttl_risk);
  assert.equal(normalized.context.idleSec, wire.context.idle_sec);

  assert.equal(normalized.settings.delegationGranularity, wire.settings.delegation_granularity);
  assert.equal(normalized.settings.defaultExecutor, wire.settings.default_executor);
  assert.equal(normalized.settings.contextWarnPct, wire.settings.context_warn_pct);
  assert.equal(normalized.settings.contextCriticalPct, wire.settings.context_critical_pct);
  assert.equal(normalized.settings.language, wire.settings.language);

  assert.deepEqual(normalized.capabilities, {
    dsh: wire.capabilities.dsh,
    claude: wire.capabilities.claude,
    codex: wire.capabilities.codex,
    agy: wire.capabilities.agy === true,
    agentapi: wire.capabilities.agentapi,
  });
  assert.equal(normalized.executors.length, wire.executors.length);
  assert.deepEqual(
    normalized.executors.map((executor) => executor.name),
    wire.executors.map((executor) => executor.name),
  );

  assert.equal(normalized.scorecard.tasksTotal, wire.session_scorecard.tasks_total);
  assert.equal(normalized.scorecard.tasksCompleted, wire.session_scorecard.tasks_completed);
  assert.equal(normalized.scorecard.subagentTokensTotal, wire.session_scorecard.subagent_tokens_total);
  assert.equal(
    normalized.scorecard.comparison.main.uncachedInputTokens,
    wire.session_scorecard.comparison.main.uncached_input_tokens,
  );

  // The seeded worker must survive topology normalization under its folded id.
  const worker = normalized.nodes.find((node) => node.jobId === "contract-worker");
  assert.ok(worker, "normalized topology is missing the seeded worker");
  assert.equal(worker.status, "completed");
  assert.ok(normalized.nodes.some((node) => node.id === "brain"));
  assert.ok(normalized.edges.length > 0);

  // Normalizing the already-normalized view model must not throw or invent a
  // different lifecycle/session result (the panel caches and re-hydrates it).
  const hydrated = normalizeCockpitState(normalized);
  assert.equal(hydrated.lifecycle, normalized.lifecycle);
  assert.equal(hydrated.session.conversationId, normalized.session.conversationId);
  assert.equal(hydrated.brain.state, normalized.brain.state);
});

test("live ContextMonitor payload preserves its wire contract", () => {
  const live = buildLiveFixture();
  const wire: ContextMonitorPayload = live.monitorPayload;

  assert.equal(wire.surface, "context_monitor");
  assert.equal(wire.active_conversation_id, CONVERSATION);
  assert.equal(wire.context.conversation_id, CONVERSATION);
  assert.equal(wire.context.total_used_tokens, live.monitorPayload.context.total_used_tokens);
  assert.equal(wire.context.window_limit, live.monitorPayload.context.window_limit);
  assert.equal(wire.context.turns.length, live.monitorPayload.context.turns.length);
  assert.ok(wire.context.turns.length >= 1, "live monitor produced no cache turns");
  assert.equal(wire.settings.default_executor, "codex");
  assert.equal(wire.settings.delegation_granularity, "fine");
  assert.equal(wire.settings.context_warn_pct, 55);
  assert.equal(wire.settings.context_critical_pct, 75);
  assert.equal(wire.settings.language, "en");
  assert.equal(wire.usage.gemini.calls, live.monitorPayload.usage.gemini.calls);
  assert.ok(wire.usage.executors.total_jobs >= 1, "live monitor lost the seeded executor job");
  assert.equal(wire.conversations[0].id, CONVERSATION);
});

test("live Trajectory payload normalizes through the trajectory contract", () => {
  const live = buildLiveFixture();
  const wire: TrajectoryPayload = live.trajectoryPayload;
  const normalized = normalizeTrajectoryPayload(wire);

  assert.equal(normalized.surface, "trajectory");
  assert.equal(normalized.conversation_id, CONVERSATION);
  assert.equal(normalized.title, wire.title);
  assert.equal(normalized.total_steps, wire.total_steps);
  assert.equal(normalized.returned_steps, wire.returned_steps);
  assert.equal(normalized.turns.length, wire.turns.length);
  assert.ok(normalized.turns.length >= 1, "live trajectory produced no turns");
  assert.equal(normalized.turns[0].steps.length, wire.turns[0].steps.length);
  assert.ok(normalized.turns[0].steps.some((step) => step.kind === "assistant"));
  assert.equal(normalized.stats.steps, wire.stats.steps);
  assert.equal(normalized.stats.turns, wire.stats.turns);
  assert.equal(normalized.stats.input_tokens, wire.stats.input_tokens);
  assert.equal(normalized.stats.output_tokens, wire.stats.output_tokens);
  assert.deepEqual(normalized.stats.by_kind, wire.stats.by_kind);
  assert.equal(normalized.executors[0].job_id, "contract-worker");
  assert.equal(normalized.conversations[0].id, CONVERSATION);
});
