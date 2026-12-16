/**
 * Contract integrity + architecture boundary tests.
 *
 * These tests live beside the shared contracts they protect:
 *   1. no backend non-test module may import from `ui/`;
 *   2. no shared module may import from `src/`, `ui/`, `node:*`, or a package,
 *      and every relative import must stay inside `shared/`;
 *   3. live backend payloads must normalize through the panel contracts
 *      without losing fidelity.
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
import { JobManager } from "../../src/jobs/jobs";
import { normalizeCockpitState } from "../../ui/src/cockpit/cockpitContract";
import type { CockpitStateWire } from "./cockpit";
import type { ContextMonitorPayload } from "./monitor";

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
      sidebar_title_status: false,
    }),
    "utf8",
  );
  seedJob(fixture);
  const monitorPayload = fixture.monitor.snapshot(CONVERSATION, "5h", fixture.project);
  const wire = buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    conversationId: CONVERSATION,
    scope: "session",
    limit: 10,
  });
  return { fixture, wire, monitorPayload };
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
