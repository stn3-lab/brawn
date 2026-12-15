import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  spawnSync,
  spawn,
} from "node:child_process";
import * as git_ops from "./git_ops";
import * as jobs from "./jobs";
import {
  buildCockpitState,
  attentionForJobs,
} from "../cockpit/cockpit_bridge";
import { ContextMonitor } from "../cockpit/context_monitor";
import * as server from "../../tests/helpers/cockpitHarness";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import * as dsh from "./dsh";
import { classifyDshEvents } from "./dsh";
import * as pending from "../wake/pending_completions";
import * as notifier from "../wake/notifier";
import * as wake from "../wake/wake_anchor";
import {
  tmp,
  cleanup,
  callTool,
  initRepo,
} from "../../tests/helpers/serverHarness";

(() => {
type Dict = Record<string, any>;

function tmp(prefix = "brawn-incr-"): string {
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

function git(repo: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function initRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Tester");
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  fs.writeFileSync(path.join(repo, "wip.txt"), "base\n", "utf8");
  git(repo, "add", "app.txt", "wip.txt");
  git(repo, "commit", "-m", "init");
  return repo;
}

test("incremental diff excludes pre-existing WIP and includes untracked files", () => {
  const root = tmp();
  try {
    const repo = initRepo(root);
    // Pre-existing dirty state: one modified file + one untracked file.
    fs.writeFileSync(path.join(repo, "wip.txt"), "user work in progress\n", "utf8");
    fs.writeFileSync(path.join(repo, "scratch-preexisting.txt"), "old\n", "utf8");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));

    const baseline = git_ops.captureWorkspaceTree(repo);
    assert.ok(baseline, "baseline tree should be captured");

    // The real index must be byte-for-byte untouched by the snapshot.
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);

    // Task work: edit tracked, add a brand-new file, delete a tracked file.
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\nv2\nv3\n", "utf8");
    fs.writeFileSync(path.join(repo, "new-task-file.txt"), "alpha\nbeta\n", "utf8");

    const summary = git_ops.getIncrementalDiffSummary(repo, baseline);
    assert.ok(summary);
    const changed = new Set(summary.changed_files);
    assert.ok(changed.has("app.txt"));
    assert.ok(changed.has("new-task-file.txt"));
    assert.ok(!changed.has("wip.txt"), "pre-existing WIP must not leak into the task diff");
    assert.ok(
      !changed.has("scratch-preexisting.txt"),
      "files the task did not touch must not appear",
    );
    const app = (summary.changed_file_stats ?? []).find((stat) => stat.path === "app.txt");
    assert.deepEqual(app, { path: "app.txt", additions: 2, deletions: 0 });
    const added = (summary.changed_file_stats ?? []).find(
      (stat) => stat.path === "new-task-file.txt",
    );
    assert.deepEqual(added, { path: "new-task-file.txt", additions: 2, deletions: 0 });
    assert.equal(summary.insertions, 4);
    assert.equal(summary.deletions, 0);
    assert.match(summary.diff_stat, /2 files changed/);

    // Existing WIP is still in the working tree; the snapshot never reverted it.
    assert.equal(fs.readFileSync(path.join(repo, "wip.txt"), "utf8"), "user work in progress\n");
  } finally {
    cleanup(root);
  }
});

test("incremental diff reports deletions and folds renames to the new path", () => {
  const root = tmp();
  try {
    const repo = initRepo(root);
    fs.writeFileSync(path.join(repo, "old-name.txt"), "one\ntwo\nthree\n", "utf8");
    git(repo, "add", "old-name.txt");
    git(repo, "commit", "-m", "add rename candidate");
    const baseline = git_ops.captureWorkspaceTree(repo);
    assert.ok(baseline);

    fs.renameSync(path.join(repo, "old-name.txt"), path.join(repo, "new-name.txt"));
    fs.rmSync(path.join(repo, "wip.txt"));
    const summary = git_ops.getIncrementalDiffSummary(repo, baseline);
    assert.ok(summary);
    const changed = new Set(summary.changed_files);
    assert.ok(changed.has("new-name.txt"));
    assert.ok(changed.has("wip.txt"), "a task deletion must be reported");
    assert.ok(!changed.has("old-name.txt"), "rename should be folded to its new path");
    const renamed = (summary.changed_file_stats ?? []).find(
      (stat) => stat.path === "new-name.txt",
    );
    assert.ok(renamed);
    assert.equal(renamed.additions, 0);
    assert.equal(renamed.deletions, 0);
  } finally {
    cleanup(root);
  }
});

test("job final_diff_summary freezes only the task's incremental changes", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const repo = initRepo(root);
    fs.writeFileSync(path.join(repo, "wip.txt"), "pre-existing edit\n", "utf8");
    const manager = new jobs.JobManager(stateDir, {
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          "require('fs').writeFileSync('task-output.txt','hello\\nworld\\n')",
        ],
        null,
      ],
    });
    const job = manager.dispatchTask({
      executor: "codex",
      prompt: "write a file",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "incremental task",
      allowedPaths: ["task-output.txt"],
    });
    const meta = manager.loadMeta(job.job_id);
    assert.ok(meta.workspace_baseline?.tree, "baseline must be recorded at dispatch");
    await manager.waitOrPoll([job.job_id], 10);

    const final = manager.loadMeta(job.job_id);
    assert.equal(final.status, "completed");
    const summary = final.final_diff_summary as Dict;
    assert.ok(summary, "final_diff_summary must be persisted at finalize");
    assert.deepEqual(summary.changed_files, ["task-output.txt"]);
    assert.deepEqual(summary.changed_file_stats, [
      { path: "task-output.txt", additions: 2, deletions: 0 },
    ]);
    assert.equal(summary.insertions, 2);
    assert.equal(summary.deletions, 0);
    assert.ok(!summary.changed_files.includes("wip.txt"));

    const dashboard = manager.getDashboardState({
      projectRoot: repo,
      selectedJobId: job.job_id,
    });
    const row = dashboard.jobs.find((item: Dict) => item.job_id === job.job_id);
    assert.ok(row);
    assert.deepEqual(row.changed_files, ["task-output.txt"]);
    assert.equal(row.changed_files_count, 1);
    assert.match(row.diff_stat, /1 file changed/);
    assert.deepEqual(row.verification.diff_scope, {
      files_changed: 1,
      insertions: 2,
      deletions: 0,
      outside_allowed_paths: [],
    });
    assert.equal("checks" in row.verification, false);
  } finally {
    cleanup(stateDir, root);
  }
});

test("resume inherits the chain root's workspace baseline", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const repo = initRepo(root);
    const manager = new jobs.JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const first = manager.dispatchTask({
      executor: "codex",
      prompt: "first",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "first attempt",
    });
    await manager.waitOrPoll([first.job_id], 10);
    const firstMeta = manager.loadMeta(first.job_id);
    const baseline = firstMeta.workspace_baseline?.tree as string;
    assert.ok(baseline);

    // Resume needs a recorded session id; the fake CLI emits none.
    firstMeta.session_id = "session-root";
    manager._save_meta(firstMeta);

    const resumed = manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.workspace_baseline?.tree, baseline);
    await manager.waitOrPoll([resumed.job_id], 10);
  } finally {
    cleanup(stateDir, root);
  }
});

test("resume inherits the parent's deduplicated depends_on", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const first = manager.dispatchTask({
      executor: "codex",
      prompt: "review",
      cwd: root,
      role: "reviewer",
      dependsOn: ["worker-a", "worker-a", "worker-b"],
    });
    await manager.waitOrPoll([first.job_id], 10);
    const firstMeta = manager.loadMeta(first.job_id);
    assert.deepEqual(firstMeta.depends_on, ["worker-a", "worker-a", "worker-b"]);
    firstMeta.session_id = "session-review";
    manager._save_meta(firstMeta);

    const resumed = manager.resumeTask(first.job_id, "re-review");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.deepEqual(resumedMeta.depends_on, ["worker-a", "worker-b"]);
    await manager.waitOrPoll([resumed.job_id], 10);
  } finally {
    cleanup(stateDir, root);
  }
});
})();

(() => {
// Fix 4: deterministic same-batch resolution for read-only explorer failures,
// plus explicit Main-Brain resolution via `manage_job(action: "resolve")`.
// A failed WRITE job must never be auto-resolved by either rule.



type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 7, 8, 15, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const CONV = "cccccccc-3333-4333-8333-cccccccccccc";
const BATCH = "batch-progress";

function tmp(prefix = "brawn-batch-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: jobs.JobManager;
  monitor: ContextMonitor;
}

function setup(): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new jobs.JobManager(state, {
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

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const full: Dict = {
    executor: "dsh",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    batch_id: BATCH,
    origin_conversation_id: CONV,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    root_job_id: jobId,
    created_at: NOW_SEC - 60,
    finished_at: NOW_SEC - 30,
    exit_code: 0,
    changed_files: [],
    changed_files_count: 0,
    stdout_path: path.join(jobDir, "stdout.log"),
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: path.join(jobDir, "last_message.md"),
    ...meta,
  };
  fs.writeFileSync(full.stdout_path, "", "utf8");
  fs.writeFileSync(full.stderr_path, "", "utf8");
  fs.writeFileSync(full.last_msg_path, "", "utf8");
  fixture.manager._save_meta(full);
  return full;
}

function explorerFailure(fixture: Fixture, overrides: Dict = {}): Dict {
  return seedJob(fixture, {
    job_id: "explore-1",
    role: "explorer",
    mode: "read_only",
    status: "timed_out",
    changed_files: [],
    changed_files_count: 0,
    created_at: NOW_SEC - 120,
    finished_at: NOW_SEC - 100,
    exit_code: 124,
    ...overrides,
  });
}

function laterImplementer(fixture: Fixture, overrides: Dict = {}): Dict {
  return seedJob(fixture, {
    job_id: "impl-1",
    role: "implementer",
    mode: "workspace_write",
    phase: "execute",
    status: "completed",
    changed_files: ["src/app.ts"],
    changed_files_count: 1,
    created_at: NOW_SEC - 60,
    finished_at: NOW_SEC - 10,
    exit_code: 0,
    depends_on: ["explore-1"],
    ...overrides,
  });
}

function attention(fixture: Fixture): Map<string, Dict> {
  const metas = fixture.manager._load_all_metas();
  const allJobs = metas.map((meta) => fixture.manager._dashboardJob(meta));
  return attentionForJobs(allJobs, {
    stateDir: fixture.state,
    conversationId: CONV,
    now: NOW_SEC,
  }) as Map<string, Dict>;
}

/* ------------------------------------------------------------------ *
 * Same-batch read-only supersession
 * ------------------------------------------------------------------ */

test("a later completed implementer auto-resolves an earlier failed read-only explorer", () => {
  const fixture = setup();
  try {
    explorerFailure(fixture);
    laterImplementer(fixture);
    const entry = attention(fixture).get("explore-1")!;
    assert.equal(entry.active, false);
    assert.equal(entry.resolved, true);
    assert.equal(entry.resolved_by, "batch_progressed");
    assert.equal(entry.resolved_by_job_id, "impl-1");
    assert.equal(entry.code, "failed");

    // The cockpit agrees: no open attention, no hotspot for the explorer.
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      scope: "session",
      conversationId: CONV,
    });
    assert.equal(state.attention_open_count, 0);
    const node = state.topology.nodes.find((entry) => entry.id === "explore-1")!;
    assert.equal(node.attention.active, false);
    assert.equal(node.attention.resolved_by, "batch_progressed");
  } finally {
    cleanup(fixture.base);
  }
});

test("a read-only non-explorer role (implementer/reviewer) never auto-resolves", () => {
  const fixture = setup();
  try {
    explorerFailure(fixture, { job_id: "readonly-impl", role: "implementer", mode: "read_only" });
    laterImplementer(fixture, { depends_on: [] });
    const entry = attention(fixture).get("readonly-impl")!;
    assert.equal(entry.active, true, "only the explorer role may be auto-resolved");
    assert.notEqual(entry.resolved_by, "batch_progressed");
  } finally {
    cleanup(fixture.base);
  }
});

test("a failed reviewer is NOT auto-resolved by a later completed implementer", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "review-1",
      role: "reviewer",
      mode: "read_only",
      phase: "review",
      status: "failed",
      changed_files: [],
      changed_files_count: 0,
      created_at: NOW_SEC - 120,
      finished_at: NOW_SEC - 100,
      exit_code: 1,
    });
    laterImplementer(fixture, { depends_on: [] });
    const entry = attention(fixture).get("review-1")!;
    assert.equal(entry.active, true, "a failed review is the batch's safety gate");
    assert.equal(entry.resolved, false);
    assert.notEqual(entry.resolved_by, "batch_progressed");
    assert.equal(entry.code, "failed");

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      scope: "session",
      conversationId: CONV,
    });
    assert.equal(state.attention_open_count, 1);
  } finally {
    cleanup(fixture.base);
  }
});

test("a reviewer may still be resolved explicitly via depends_on or manage_job(resolve)", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "review-explicit",
      role: "reviewer",
      mode: "read_only",
      phase: "review",
      status: "failed",
      changed_files: [],
      changed_files_count: 0,
      created_at: NOW_SEC - 120,
      finished_at: NOW_SEC - 100,
      exit_code: 1,
    });
    // Explicit downstream fix: an implementer that names the review dependency.
    laterImplementer(fixture, { depends_on: ["review-explicit"] });
    const explicitEntry = attention(fixture).get("review-explicit")!;
    assert.equal(explicitEntry.active, false);
    assert.equal(explicitEntry.resolved_by, "downstream");

    // Brain verdict path still works too.
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    const resolved = await srv.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "manage_job",
        arguments: { action: "resolve", job_id: "review-explicit", reason: "re-reviewed" },
      },
    });
    const payload = JSON.parse(String(resolved?.result?.content?.[0]?.text ?? "{}")) as Dict;
    assert.equal(payload.resolved, true);
    assert.equal(attention(fixture).get("review-explicit")!.resolved_by, "brain");
  } finally {
    cleanup(fixture.base);
  }
});

test("an explorer without a read-only mode is never auto-resolved by batch progress", () => {
  const fixture = setup();
  try {
    explorerFailure(fixture, { job_id: "explore-write", mode: "workspace_write" });
    laterImplementer(fixture, { depends_on: [] });
    const entry = attention(fixture).get("explore-write")!;
    assert.equal(entry.active, true);
    assert.notEqual(entry.resolved_by, "batch_progressed");
  } finally {
    cleanup(fixture.base);
  }
});

test("a failed WRITE/implementer job is never auto-resolved by batch progress", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "write-fail",
      role: "implementer",
      mode: "workspace_write",
      phase: "execute",
      status: "failed",
      changed_files: ["src/broken.ts"],
      changed_files_count: 1,
      created_at: NOW_SEC - 120,
      finished_at: NOW_SEC - 100,
      exit_code: 1,
    });
    // Deliberately no `depends_on`: the pre-existing downstream rule cannot
    // fire, so only the new same-batch rule is under test.
    laterImplementer(fixture, { depends_on: [] });
    const entry = attention(fixture).get("write-fail")!;
    assert.equal(entry.active, true, "a broken write still needs the Brain/human");
    assert.equal(entry.resolved, false);
    assert.notEqual(entry.resolved_by, "batch_progressed");
  } finally {
    cleanup(fixture.base);
  }
});

test("an explorer that produced a diff is treated as a write and stays active", () => {
  const fixture = setup();
  try {
    explorerFailure(fixture, {
      job_id: "explore-dirty",
      changed_files: ["src/accidental.ts"],
      changed_files_count: 1,
    });
    laterImplementer(fixture, { depends_on: [] });
    const entry = attention(fixture).get("explore-dirty")!;
    assert.equal(entry.active, true);
    assert.notEqual(entry.resolved_by, "batch_progressed");
  } finally {
    cleanup(fixture.base);
  }
});

test("progress in a different batch or a later time does not resolve the explorer", () => {
  const fixture = setup();
  try {
    explorerFailure(fixture);
    // A completed implementer that finished *before* the explorer did.
    laterImplementer(fixture, {
      batch_id: "another-batch",
      created_at: NOW_SEC - 300,
      finished_at: NOW_SEC - 200,
    });
    const entry = attention(fixture).get("explore-1")!;
    assert.equal(entry.active, true);
    assert.notEqual(entry.resolved_by, "batch_progressed");

    // Same batch, but the implementation finished before the explorer failed.
    const second = setup();
    try {
      explorerFailure(second);
      laterImplementer(second, {
        created_at: NOW_SEC - 300,
        finished_at: NOW_SEC - 200,
      });
      const secondEntry = attention(second).get("explore-1")!;
      assert.equal(secondEntry.active, true);
      assert.notEqual(secondEntry.resolved_by, "batch_progressed");
    } finally {
      cleanup(second.base);
    }
  } finally {
    cleanup(fixture.base);
  }
});

/* ------------------------------------------------------------------ *
 * Main-Brain resolve
 * ------------------------------------------------------------------ */

test("manage_job(resolve) persists the brain verdict and clears attention", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "write-fail",
      role: "implementer",
      mode: "workspace_write",
      status: "failed",
      changed_files: [],
      changed_files_count: 0,
      exit_code: 2,
    });
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);

    const before = attention(fixture).get("write-fail")!;
    assert.equal(before.active, true);

    const response = await srv.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "manage_job",
        arguments: {
          action: "resolve",
          job_id: "write-fail",
          reason: "superseded by the new executor contract",
        },
      },
    });
    const result = JSON.parse(
      String(response?.result?.content?.[0]?.text ?? "{}"),
    ) as Dict;
    assert.equal(result.resolved, true);
    assert.equal(result.resolved_by_brain, true);
    assert.equal(result.resolved_reason, "superseded by the new executor contract");
    assert.equal(result.resolved_at, NOW_SEC);

    const meta = fixture.manager.loadMeta("write-fail");
    assert.equal(meta.resolved_by_brain, true);
    assert.equal(meta.resolved_reason, "superseded by the new executor contract");
    assert.equal(meta.resolved_at, NOW_SEC);
    assert.equal(meta.resolved_by, "brain");

    const after = attention(fixture).get("write-fail")!;
    assert.equal(after.active, false);
    assert.equal(after.resolved, true);
    assert.equal(after.resolved_by, "brain");
    assert.equal(after.resolved_by_job_id, "write-fail");

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      scope: "session",
      conversationId: CONV,
    });
    assert.equal(state.attention_open_count, 0);

    // Survives a fresh read: resolution is persisted, not in-memory.
    const reread = attention(fixture).get("write-fail")!;
    assert.equal(reread.resolved_by, "brain");
  } finally {
    cleanup(fixture.base);
  }
});

test("manage_job(resolve) refuses a running or already-completed job", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, { job_id: "live", status: "running", finished_at: null, exit_code: null });
    seedJob(fixture, { job_id: "done", status: "completed" });
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);

    for (const jobId of ["live", "done"]) {
      const response = await srv.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "manage_job",
          arguments: { action: "resolve", job_id: jobId },
        },
      });
      assert.equal(response?.result?.isError, true, `${jobId} must be refused`);
      assert.match(
        String(response?.result?.content?.[0]?.text ?? ""),
        /only failed, timed_out, interrupted, or canceled jobs/,
      );
      assert.equal(fixture.manager.loadMeta(jobId).resolved_by_brain, undefined);
    }
  } finally {
    cleanup(fixture.base);
  }
});

test("bridge schemas expose the task actions used by the cockpit", async () => {
  const stateDir = tmp();
  try {
    const srv = new CockpitHarness(new jobs.JobManager(stateDir));
    const listed = await srv.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const tools = (listed?.result?.tools ?? []) as Dict[];
    const names = new Set(tools.map((tool) => tool.name));
    for (const name of [
      "dispatch_task",
      "resume_task",
      "inspect_task",
      "list_tasks",
      "merge_task",
      "cancel_task",
    ]) {
      assert.ok(names.has(name), `missing ${name}`);
    }
    const inspect = tools.find((tool) => tool.name === "inspect_task")!;
    assert.equal(inspect.inputSchema.properties.task_id.type, "string");
    const dispatch = tools.find((tool) => tool.name === "dispatch_task")!;
    assert.equal(dispatch.inputSchema.properties.supersedes.type, "array");
    assert.equal(dispatch.inputSchema.properties.supersedes.maxItems, 20);
    const cancel = tools.find((tool) => tool.name === "cancel_task")!;
    assert.equal(cancel.inputSchema.properties.cleanup_worktree.default, false);
    assert.equal(cancel.inputSchema.properties.reason.type, "string");
    assert.equal(cancel.inputSchema.properties.reason.maxLength, 500);
  } finally {
    cleanup(stateDir);
  }
});

test("no user-facing Dismiss button is introduced for attention", () => {
  const root = process.cwd();
  for (const relative of [
    "ui/src/cockpit/cockpitView.ts",
    "ui/src/cockpit/gitGraphView.ts",
    "ui/src/cockpit/miniTopo.ts",
    ...fs
      .readdirSync(path.join(root, "ui/src/cockpit/starmap"))
      .filter((entry) => entry.endsWith(".ts"))
      .sort()
      .map((entry) => path.join("ui/src/cockpit/starmap", entry)),
    "ui/src/cockpit/failureDiagnostics.ts",
    "ui/src/sidePanel.ts",
  ]) {
    const source = fs.readFileSync(path.join(root, relative), "utf8");
    assert.doesNotMatch(
      source,
      /data-(?:dismiss|resolve)-attention|>\s*(?:Dismiss|忽略|手动解除)\s*</i,
      `${relative} must not add a manual dismiss/resolve control`,
    );
  }
});
})();

(() => {
type Dict = Record<string, any>;

function tmp(prefix = "brawn-review-"): string {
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

function git(repo: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function initRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Tester");
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  git(repo, "add", "app.txt");
  git(repo, "commit", "-m", "init");
  return repo;
}

function seedMeta(manager: jobs.JobManager, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "", "utf8");
  manager._save_meta({
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: 1000,
    finished_at: 1100,
    exit_code: 0,
    session_id: null,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  });
}

function pendingItem(id: string, conversationId: string, createdAt = 1000): pending.PendingCompletion {
  return {
    id,
    job_id: id,
    conversation_id: conversationId,
    batch_id: null,
    task_title: id,
    status: "completed",
    summary: id,
    message: `[Brawn] ${id} completed`,
    created_at: createdAt,
    wake_deferred_at: createdAt,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
  };
}

async function callTool(
  srv: server.CockpitHarness,
  name: string,
  args: Dict = {},
): Promise<Dict> {
  const response = await srv.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(response, "expected a JSON-RPC response");
  return response as Dict;
}

function textContent(response: Dict): Dict {
  return JSON.parse(response.result.content[0].text);
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

// ---------------------------------------------------------------------------
// B1: explicit session scope must never be downgraded by project/batch hints
// ---------------------------------------------------------------------------

test("M9 non-ASCII paths are not C-quoted in status or diff output", () => {
  const root = tmp();
  try {
    const repo = initRepo(root);
    const gitRelative = "中文目录/说明.txt";
    const filePath = path.join(repo, "中文目录", "说明.txt");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "第一行\n", "utf8");
    git(repo, "add", gitRelative);
    git(repo, "commit", "-m", "add chinese path");
    fs.writeFileSync(filePath, "第一行\n第二行\n", "utf8");

    const summary = git_ops.getDiffSummary(repo, true);
    assert.ok(summary.is_git_repo);
    assert.ok(
      summary.changed_files.some((line) => line.includes(gitRelative)),
      `status must expose the literal path, got ${JSON.stringify(summary.changed_files)}`,
    );
    assert.doesNotMatch(
      summary.changed_files.join("\n"),
      /\\[0-7]{3}/,
      "paths must not be octal-escaped",
    );
    const stat = (summary.changed_file_stats ?? []).find((entry) => entry.path === gitRelative);
    assert.ok(stat, `numstat must use the literal path, got ${JSON.stringify(summary.changed_file_stats)}`);
    assert.equal(stat.additions, 1);
    assert.match(String(summary.diff), /第二行/);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// M10: terminal diff stays frozen even after the workspace moves on
// ---------------------------------------------------------------------------

test("M10 terminal includeDiff uses the frozen baseline..end_tree range", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const repo = initRepo(root);
    const manager = new jobs.JobManager(stateDir, {
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          "require('fs').writeFileSync('task-output.txt','task line\\n')",
        ],
        null,
      ],
    });
    const job = manager.dispatchTask({
      executor: "codex",
      prompt: "write a file",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "frozen diff",
    });
    await manager.waitOrPoll([job.job_id], 10);
    const final = manager.loadMeta(job.job_id);
    assert.equal(final.status, "completed");
    const frozen = final.final_diff_summary as Dict;
    assert.ok(frozen?.baseline_tree);
    assert.ok(frozen?.end_tree);

    // Post-completion edits must not rewrite the terminal report.
    fs.writeFileSync(path.join(repo, "task-output.txt"), "task line\npost-completion\n", "utf8");
    fs.writeFileSync(path.join(repo, "after-finish.txt"), "late\n", "utf8");

    const details = manager.getTaskDetails(job.job_id, {
      includeDiff: true,
      diffMaxLines: 1000,
    });
    const diff = String(details.git?.diff ?? "");
    assert.match(diff, /task line/);
    assert.doesNotMatch(diff, /post-completion/);
    assert.doesNotMatch(diff, /after-finish/);
    assert.equal(details.git?.end_tree, frozen.end_tree);

    // The range helper itself also ignores the live workspace.
    const frozenRange = git_ops.getTreeRangeDiffSummary(
      repo,
      frozen.baseline_tree,
      frozen.end_tree,
      true,
      1000,
    );
    assert.ok(frozenRange);
    assert.match(String(frozenRange.diff), /task line/);
    assert.doesNotMatch(String(frozenRange.diff), /post-completion/);
  } finally {
    cleanup(stateDir, root);
  }
});

test("getTaskDetails keeps default inline diff envelope under 9.5KB while preserving commands and diff_stat, and honors larger explicit diffMaxLines", async () => {
  const stateDir = tmp();
  const root = tmp("brawn-diff-cap-");
  try {
    const repo = initRepo(root);
    const manager = new jobs.JobManager(stateDir, {
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agentapi: true }),
      buildCliCommand: () => {
        // Write 180 long lines (~21.6 KB) plus a verification command and trailing shell calls.
        const script =
          "const fs=require('fs');" +
          "const body=Array.from({length:180},(_,i)=>'line_'+String(i).padStart(3,'0')+'_'+'x'.repeat(110)).join('\\n')+'\\n';" +
          "fs.writeFileSync('big.txt', body);" +
          "console.log(JSON.stringify({type:'item.completed',item:{id:'c1',type:'command_execution',command:\"/bin/zsh -lc 'npm test'\",exit_code:0,aggregated_output:'42 passed in 0.8s\\n'}}));" +
          "for (let i=0;i<6;i++) console.log(JSON.stringify({type:'item.completed',item:{id:'g'+i,type:'command_execution',command:'git status --short',exit_code:0,aggregated_output:'M big.txt\\n'}}));";
        return [[process.execPath, "-e", script], null];
      },
    });
    const job = manager.dispatchTask({
      executor: "codex",
      prompt: "expand big.txt",
      cwd: repo,
      mode: "workspace_write",
    });
    await manager.waitOrPoll([job.job_id], 10);

    // Seed a verbose last_message to verify dynamic budgeting stays under Antigravity's ~10 KB threshold.
    const meta = manager.loadMeta(job.job_id);
    fs.writeFileSync(meta.last_msg_path, "Summary ".repeat(450), "utf8");

    const details = manager.getTaskDetails(job.job_id, {
      includeDiff: true,
      diffMaxLines: 250,
    });
    const serialized = JSON.stringify(details);
    const diff = String(details.git?.diff ?? "");
    assert.equal(details.git?.diff_truncated, true);
    assert.ok(serialized.length < 9_500, `expected <9500 serialized chars, got ${serialized.length}`);
    assert.ok(String(details.git?.diff_stat ?? "").includes("big.txt"));
    assert.match(diff, /truncated \d+ chars to fit inline/);
    assert.ok(Array.isArray(details.commands) && details.commands.length === 6);
    assert.ok(
      details.commands.some((cmd: Dict) => cmd.command === "npm test" && cmd.exit_code === 0),
      "verification command must be retained in top 6 commands",
    );

    const expanded = manager.getTaskDetails(job.job_id, {
      includeDiff: true,
      diffMaxLines: 500,
    });
    const expandedDiff = String(expanded.git?.diff ?? "");
    assert.ok(
      expandedDiff.length > diff.length,
      `expected larger explicit diffMaxLines (${expandedDiff.length}) > default (${diff.length})`,
    );
  } finally {
    cleanup(stateDir, root);
  }
});

test("getTaskDetails surfaces deterministic executed commands from stdout JSONL", async () => {
  const stateDir = tmp();
  const root = tmp("brawn-cmds-");
  try {
    const repo = initRepo(root);
    const manager = new jobs.JobManager(stateDir, {
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agentapi: true }),
      buildCliCommand: () => {
        const script =
          "console.log(JSON.stringify({type:'item.completed',item:{id:'c1',type:'command_execution',command:\"/bin/zsh -lc 'npm test'\",exit_code:0,aggregated_output:'12 passed\\n'}}));";
        return [[process.execPath, "-e", script], null];
      },
    });
    const job = manager.dispatchTask({
      executor: "codex",
      prompt: "run tests",
      cwd: repo,
      mode: "read_only",
    });
    await manager.waitOrPoll([job.job_id], 10);

    const details = manager.getTaskDetails(job.job_id);
    assert.deepEqual(details.commands, [
      {
        command: "npm test",
        exit_code: 0,
        ok: true,
        output_tail: "12 passed",
      },
    ]);
  } finally {
    cleanup(stateDir, root);
  }
});

// ---------------------------------------------------------------------------
// M5/M6: the side panel sends one merged request and checks the real result
// ---------------------------------------------------------------------------
})();
