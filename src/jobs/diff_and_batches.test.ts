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
import { buildVerificationReceipt } from "./actions";
import { JobManager } from "./manager";
import { buildCockpitState } from "../cockpit/bridge/state_builder";
import { attentionForJobs } from "../cockpit/bridge/attention";
import { ContextMonitor } from "../cockpit/context/monitor";
import { TOOL_DEFINITIONS } from "../mcp/tools";
import * as dsh from "./dsh";
import { classifyDshEvents } from "./dsh";
import * as pending from "../wake/pending_completions";
import {
  tmp,
  cleanup,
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

test("incremental diff excludes pre-existing WIP and includes untracked files", async () => {
  const root = tmp();
  try {
    const repo = initRepo(root);
    // Pre-existing dirty state: one modified file + one untracked file.
    fs.writeFileSync(path.join(repo, "wip.txt"), "user work in progress\n", "utf8");
    fs.writeFileSync(path.join(repo, "scratch-preexisting.txt"), "old\n", "utf8");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));

    const baseline = await git_ops.captureWorkspaceTree(repo);
    assert.ok(baseline, "baseline tree should be captured");

    // The real index must be byte-for-byte untouched by the snapshot.
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);

    // Task work: edit tracked, add a brand-new file, delete a tracked file.
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\nv2\nv3\n", "utf8");
    fs.writeFileSync(path.join(repo, "new-task-file.txt"), "alpha\nbeta\n", "utf8");

    const summary = await git_ops.getIncrementalDiffSummary(repo, baseline);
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

test("incremental diff reports deletions and folds renames to the new path", async () => {
  const root = tmp();
  try {
    const repo = initRepo(root);
    fs.writeFileSync(path.join(repo, "old-name.txt"), "one\ntwo\nthree\n", "utf8");
    git(repo, "add", "old-name.txt");
    git(repo, "commit", "-m", "add rename candidate");
    const baseline = await git_ops.captureWorkspaceTree(repo);
    assert.ok(baseline);

    fs.renameSync(path.join(repo, "old-name.txt"), path.join(repo, "new-name.txt"));
    fs.rmSync(path.join(repo, "wip.txt"));
    const summary = await git_ops.getIncrementalDiffSummary(repo, baseline);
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
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          "require('fs').writeFileSync('task-output.txt','hello\\nworld\\n')",
        ],
        null,
      ],
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "write a file",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "incremental task",
      allowedPaths: ["task-output.txt"],
    });
    const meta = manager.loadMeta(job.job_id);
    assert.ok(meta.workspace_baseline?.tree, "baseline must be recorded at dispatch");
    await manager.waitOrPoll([job.job_id], 10, 25);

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
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const first = await manager.dispatchTask({
      executor: "codex",
      prompt: "first",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "first attempt",
    });
    await manager.waitOrPoll([first.job_id], 10, 25);
    const firstMeta = manager.loadMeta(first.job_id);
    const baseline = firstMeta.workspace_baseline?.tree as string;
    assert.ok(baseline);

    // Resume needs a recorded session id; the fake CLI emits none.
    firstMeta.session_id = "session-root";
    manager.saveMeta(firstMeta);

    const resumed = await manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.workspace_baseline?.tree, baseline);
    await manager.waitOrPoll([resumed.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root);
  }
});

test("resume inherits the parent's deduplicated depends_on", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const first = await manager.dispatchTask({
      executor: "codex",
      prompt: "review",
      cwd: root,
      role: "reviewer",
      dependsOn: ["worker-a", "worker-a", "worker-b"],
    });
    await manager.waitOrPoll([first.job_id], 10, 25);
    const firstMeta = manager.loadMeta(first.job_id);
    assert.deepEqual(firstMeta.depends_on, ["worker-a", "worker-a", "worker-b"]);
    firstMeta.session_id = "session-review";
    manager.saveMeta(firstMeta);

    const resumed = await manager.resumeTask(first.job_id, "re-review");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.deepEqual(resumedMeta.depends_on, ["worker-a", "worker-b"]);
    await manager.waitOrPoll([resumed.job_id], 10, 25);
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
  manager: JobManager;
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
  fixture.manager.saveMeta(full);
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
  const metas = fixture.manager.loadAllMetas();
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
    const payload = (await fixture.manager.manageJob("resolve", "review-explicit", 20, {
      reason: "re-reviewed",
    })) as Dict;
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
    const before = attention(fixture).get("write-fail")!;
    assert.equal(before.active, true);

    const result = (await fixture.manager.manageJob("resolve", "write-fail", 20, {
      reason: "superseded by the new executor contract",
    })) as Dict;
    assert.equal(result.resolved, true);
    assert.equal(result.resolved_reason, "superseded by the new executor contract");
    assert.equal(result.resolved_at, NOW_SEC);
    assert.equal((result.resolution as Dict)?.kind, "dismissed");

    const meta = fixture.manager.loadMeta("write-fail");
    assert.equal(meta.resolution?.kind, "dismissed");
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
    for (const jobId of ["live", "done"]) {
      await assert.rejects(
        () => fixture.manager.manageJob("resolve", jobId),
        /only failed, timed_out, interrupted, or canceled jobs/,
        `${jobId} must be refused`,
      );
      assert.equal(fixture.manager.loadMeta(jobId).resolution, undefined);
    }
  } finally {
    cleanup(fixture.base);
  }
});

test("bridge schemas expose the task actions used by the cockpit", () => {
  const tools = TOOL_DEFINITIONS as unknown as Dict[];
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

function seedMeta(manager: JobManager, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "", "utf8");
  manager.saveMeta({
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

test("M9 non-ASCII paths are not C-quoted in status or diff output", async () => {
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

    const summary = await git_ops.getDiffSummary(repo, true);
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
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          "require('fs').writeFileSync('task-output.txt','task line\\n')",
        ],
        null,
      ],
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "write a file",
      cwd: repo,
      mode: "workspace_write",
      taskTitle: "frozen diff",
    });
    await manager.waitOrPoll([job.job_id], 10, 25);
    const final = manager.loadMeta(job.job_id);
    assert.equal(final.status, "completed");
    const frozen = final.final_diff_summary as Dict;
    assert.ok(frozen?.baseline_tree);
    assert.ok(frozen?.end_tree);

    // Post-completion edits must not rewrite the terminal report.
    fs.writeFileSync(path.join(repo, "task-output.txt"), "task line\npost-completion\n", "utf8");
    fs.writeFileSync(path.join(repo, "after-finish.txt"), "late\n", "utf8");

    const details = await manager.getTaskDetails(job.job_id, {
      includeDiff: true,
      diffMaxLines: 1000,
    });
    const diff = String(details.git?.diff ?? "");
    assert.match(diff, /task line/);
    assert.doesNotMatch(diff, /post-completion/);
    assert.doesNotMatch(diff, /after-finish/);
    assert.equal(details.git?.end_tree, frozen.end_tree);

    // The range helper itself also ignores the live workspace.
    const frozenRange = await git_ops.getTreeRangeDiffSummary(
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
    const manager = new JobManager(stateDir, {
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
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "expand big.txt",
      cwd: repo,
      mode: "workspace_write",
    });
    await manager.waitOrPoll([job.job_id], 10, 25);

    // Seed a verbose last_message to verify dynamic budgeting stays under Antigravity's ~10 KB threshold.
    const meta = manager.loadMeta(job.job_id);
    fs.writeFileSync(meta.last_msg_path, "Summary ".repeat(450), "utf8");

    const details = await manager.getTaskDetails(job.job_id, {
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

    const expanded = await manager.getTaskDetails(job.job_id, {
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
    const manager = new JobManager(stateDir, {
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agentapi: true }),
      buildCliCommand: () => {
        const script =
          "console.log(JSON.stringify({type:'item.completed',item:{id:'c1',type:'command_execution',command:\"/bin/zsh -lc 'npm test'\",exit_code:0,aggregated_output:'12 passed\\n'}}));";
        return [[process.execPath, "-e", script], null];
      },
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "run tests",
      cwd: repo,
      mode: "read_only",
    });
    await manager.waitOrPoll([job.job_id], 10, 25);

    const details = await manager.getTaskDetails(job.job_id);
    assert.deepEqual(details.commands, [
      {
        command: "npm test",
        exit_code: 0,
        ok: true,
        summary: "12 passed",
      },
    ]);
    assert.equal(details.verification.receipt.commands_passed, 1);
    assert.equal(details.verification.receipt.commands_failed, 0);
    assert.equal(details.verification.receipt.risk_level, "low");
  } finally {
    cleanup(stateDir, root);
  }
});

test("reorderDiffSourceFirst places source files before test files and preserves core logic under inline cap", async () => {
  const sampleDiff = [
    "diff --git a/a.test.ts b/a.test.ts",
    "--- a/a.test.ts",
    "+++ b/a.test.ts",
    "@@ -1 +1,2 @@",
    "+test('a', () => {});",
    "diff --git a/src/__tests__/helper.ts b/src/__tests__/helper.ts",
    "--- a/src/__tests__/helper.ts",
    "+++ b/src/__tests__/helper.ts",
    "@@ -1 +1,2 @@",
    "+export const h = 1;",
    "diff --git a/src/core.ts b/src/core.ts",
    "--- a/src/core.ts",
    "+++ b/src/core.ts",
    "@@ -1 +1,2 @@",
    "+export const core = 1;",
    "diff --git a/tests/e2e/smoke.ts b/tests/e2e/smoke.ts",
    "--- a/tests/e2e/smoke.ts",
    "+++ b/tests/e2e/smoke.ts",
    "@@ -1 +1,2 @@",
    "+const smoke = 1;",
    "diff --git a/src/util.spec.ts b/src/util.spec.ts",
    "--- a/src/util.spec.ts",
    "+++ b/src/util.spec.ts",
    "@@ -1 +1,2 @@",
    "+const spec = 1;",
    "diff --git a/src/util.ts b/src/util.ts",
    "--- a/src/util.ts",
    "+++ b/src/util.ts",
    "@@ -1 +1,2 @@",
    "+const util = 2;",
    "",
  ].join("\n");

  const reordered = git_ops.reorderDiffSourceFirst(sampleDiff);
  const headers = reordered
    .split("\n")
    .filter((line) => line.startsWith("diff --git "));
  assert.deepEqual(headers, [
    "diff --git a/src/core.ts b/src/core.ts",
    "diff --git a/src/util.ts b/src/util.ts",
    "diff --git a/a.test.ts b/a.test.ts",
    "diff --git a/src/__tests__/helper.ts b/src/__tests__/helper.ts",
    "diff --git a/tests/e2e/smoke.ts b/tests/e2e/smoke.ts",
    "diff --git a/src/util.spec.ts b/src/util.spec.ts",
  ]);

  // Verify end-to-end under the 9.3 KB inline diff cap: huge alphabetically-first test file
  // must not push a later source file out of the inline diff.
  const stateDir = tmp();
  const root = tmp("brawn-src-first-");
  try {
    const repo = initRepo(root);
    const manager = new JobManager(stateDir, {
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agentapi: true }),
      buildCliCommand: () => {
        const script =
          "const fs=require('fs');" +
          "const bigTest=Array.from({length:160},(_,i)=>'test(\"case_'+i+'\",()=>{const pad=\"'+'z'.repeat(80)+'\";});').join('\\n')+'\\n';" +
          "fs.writeFileSync('a_huge.test.ts', bigTest);" +
          "fs.mkdirSync('src',{recursive:true});" +
          "fs.writeFileSync('src/z_core.ts', 'export function coreLogic() { return 42; }\\n');";
        return [[process.execPath, "-e", script], null];
      },
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "add source and large test",
      cwd: repo,
      mode: "workspace_write",
    });
    await manager.waitOrPoll([job.job_id], 10, 25);

    const details = await manager.getTaskDetails(job.job_id, {
      includeDiff: true,
      diffMaxLines: 250,
    });
    const diff = String(details.git?.diff ?? "");
    const srcIdx = diff.indexOf("diff --git a/src/z_core.ts b/src/z_core.ts");
    const testIdx = diff.indexOf("diff --git a/a_huge.test.ts b/a_huge.test.ts");
    assert.ok(srcIdx >= 0, "source file must be preserved inside inline diff");
    assert.ok(testIdx < 0 || srcIdx < testIdx, "source file must appear before test file");
    assert.match(diff, /export function coreLogic/);
    assert.equal(details.verification.receipt.source_files_changed, 1);
    assert.equal(details.verification.receipt.test_files_changed, 1);
    assert.equal(details.verification.receipt.exported_api_changed, true);
    assert.equal(details.verification.receipt.risk_level, "medium");
    assert.ok(details.verification.receipt.risk_reasons.includes("exported_api_changed"));
    assert.equal(
      details.verification.receipt.risk_reasons.includes("exported_api_changed_multi_file"),
      false,
    );
  } finally {
    cleanup(stateDir, root);
  }
});

test("buildVerificationReceipt classifies low, medium, and high risk deterministically", () => {
  const cleanScope = { files_changed: 1, insertions: 5, deletions: 2, outside_allowed_paths: [] };
  const passCmd = [{ command: "npx vitest run", exit_code: 0, ok: true, summary: "10 passed" }];

  // Low risk: single non-sensitive source file, passing command, no export or assertion risk.
  const low = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
    diffText: "diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n",
  });
  assert.deepEqual(low, {
    commands_passed: 1,
    commands_failed: 0,
    source_files_changed: 1,
    test_files_changed: 0,
    exported_api_changed: false,
    test_assertions_removed: false,
    outside_allowed_paths: 0,
    risk_level: "low",
    risk_reasons: [],
  });

  // Medium risk: single-file exported API change with passing command.
  const mediumExport = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
    diffText: "diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n+export function helper() {}\n",
  });
  assert.equal(mediumExport.exported_api_changed, true);
  assert.equal(mediumExport.risk_level, "medium");
  assert.ok(mediumExport.risk_reasons.includes("exported_api_changed"));

  // High risk: failed command.
  const highFailedCmd = buildVerificationReceipt({
    commands: [...passCmd, { command: "npm run lint", exit_code: 1, ok: false, output_tail: "err" }],
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
  });
  assert.equal(highFailedCmd.commands_failed, 1);
  assert.equal(highFailedCmd.risk_level, "high");
  assert.ok(highFailedCmd.risk_reasons.includes("command_failed"));

  // High risk: outside_allowed_paths > 0.
  const highOutside = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.ts", "other.ts"],
    diffScope: { files_changed: 2, insertions: 2, deletions: 0, outside_allowed_paths: ["other.ts"] },
  });
  assert.equal(highOutside.outside_allowed_paths, 1);
  assert.equal(highOutside.risk_level, "high");
  assert.ok(highOutside.risk_reasons.includes("outside_allowed_paths"));

  // High risk: deleted test assertion.
  const highDeletedAssert = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.test.ts"],
    diffScope: cleanScope,
    diffText:
      "diff --git a/src/app.test.ts b/src/app.test.ts\n+++ b/src/app.test.ts\n@@ -1,2 +1 @@\n-assert.equal(run(), 42);\n+export const fixture = 1;\n",
  });
  assert.equal(highDeletedAssert.test_assertions_removed, true);
  assert.equal(highDeletedAssert.exported_api_changed, false, "test exports do not count as exported API");
  assert.equal(highDeletedAssert.risk_level, "high");
  assert.ok(highDeletedAssert.risk_reasons.includes("test_assertions_removed"));

  // High risk: core security/concurrency/config/financial file touched.
  const highSensitive = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/guard/hook_guard.ts"],
    diffScope: cleanScope,
  });
  assert.equal(highSensitive.risk_level, "high");
  assert.ok(highSensitive.risk_reasons.includes("core_sensitive_file"));

  for (const financialFile of [
    "src/ledger/postings.ts",
    "src/webhooks/stripe.ts",
    "src/payments/charge.ts",
    "src/billing/invoice.ts",
  ]) {
    const fin = buildVerificationReceipt({
      commands: passCmd,
      changedFiles: [financialFile],
      diffScope: cleanScope,
    });
    assert.equal(fin.risk_level, "high", `${financialFile} must be high risk`);
    assert.ok(fin.risk_reasons.includes("core_sensitive_file"));
  }

  // Generic algorithmic module names (queue / scheduler) must not false-alarm.
  for (const algoFile of ["src/job-queue/queue.ts", "src/scheduler/cron.ts"]) {
    const algo = buildVerificationReceipt({
      commands: passCmd,
      changedFiles: [algoFile],
      diffScope: cleanScope,
    });
    assert.equal(algo.risk_level, "low", `${algoFile} should not false-alarm as core_sensitive_file`);
    assert.equal(algo.risk_reasons.includes("core_sensitive_file"), false);
  }
});

test("buildVerificationReceipt ignores read-only probe non-zero exits and resolves earlier TDD failures", () => {
  const cleanScope = { files_changed: 1, insertions: 10, deletions: 2, outside_allowed_paths: [] };

  // Non-zero read-only probes never count as commands_failed.
  const probesOnly = buildVerificationReceipt({
    commands: [
      { command: "rg 'not-found' src/", exit_code: 1, ok: false },
      { command: "cd /repo && grep -rn foo src/ | head -n 5", exit_code: 1, ok: false },
      { command: "ls nonexistent_dir", exit_code: 2, ok: false },
      { command: "test -f missing.txt", exit_code: 1, ok: false },
      { command: "[ -d missing ]", exit_code: 1, ok: false },
      { command: "command -v missing_bin", exit_code: 1, ok: false },
      { command: "git -C /repo diff --quiet", exit_code: 1, ok: false },
      { command: "npx vitest run src/app.test.ts", exit_code: 0, ok: true, summary: "5 passed" },
      { command: "which nope", exit_code: 1, ok: false },
    ],
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
  });
  assert.equal(probesOnly.commands_passed, 1);
  assert.equal(probesOnly.commands_failed, 0);
  assert.equal(probesOnly.risk_level, "low");

  // Non-probe piped to a probe (e.g. `npm test | tail -n 20`) still counts on failure.
  const pipedTestFail = buildVerificationReceipt({
    commands: [{ command: "npm test | tail -n 20", exit_code: 1, ok: false }],
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
  });
  assert.equal(pipedTestFail.commands_failed, 1);
  assert.equal(pipedTestFail.risk_level, "high");
  assert.ok(pipedTestFail.risk_reasons.includes("command_failed"));

  // TDD red -> green: earlier failing test resolved by later passing verify command.
  const tddResolved = buildVerificationReceipt({
    commands: [
      { command: "npx vitest run src/app.test.ts", exit_code: 1, ok: false, output_tail: "1 failed" },
      { command: "npm run typecheck", exit_code: 1, ok: false, output_tail: "TS2322" },
      { command: "npx vitest run src/app.test.ts", exit_code: 0, ok: true, summary: "8 passed" },
      { command: "git status --short", exit_code: 0, ok: true },
    ],
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
  });
  assert.equal(tddResolved.commands_passed, 2);
  assert.equal(tddResolved.commands_failed, 0);
  assert.equal(tddResolved.risk_level, "low");

  // A trailing passing read-only probe must NOT clear an earlier failed test.
  const probeDoesNotResolve = buildVerificationReceipt({
    commands: [
      { command: "npx vitest run src/app.test.ts", exit_code: 1, ok: false },
      { command: "git status --short", exit_code: 0, ok: true },
    ],
    changedFiles: ["src/app.ts"],
    diffScope: cleanScope,
  });
  assert.equal(probeDoesNotResolve.commands_failed, 1);
  assert.equal(probeDoesNotResolve.risk_level, "high");
  assert.ok(probeDoesNotResolve.risk_reasons.includes("command_failed"));
});

test("buildVerificationReceipt distinguishes additive vs breaking multi-file exports and ignores test files in source count", () => {
  const passCmd = [{ command: "npx vitest run", exit_code: 0, ok: true, summary: "10 passed" }];
  const twoFileScope = { files_changed: 2, insertions: 30, deletions: 4, outside_allowed_paths: [] };

  // Purely additive exports across multiple source files stay medium (not high).
  const additiveMulti = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/a.ts", "src/b.ts"],
    diffScope: twoFileScope,
    diffText: [
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      "+export function newA() {}",
      "diff --git a/src/b.ts b/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1,2 @@",
      "+export function newB() {}",
    ].join("\n"),
  });
  assert.equal(additiveMulti.exported_api_changed, true);
  assert.equal(additiveMulti.risk_level, "medium");
  assert.equal(additiveMulti.risk_reasons.includes("exported_api_changed_multi_file"), false);

  // Breaking export in 1 source file + 1 test file stays medium (source_files_changed === 1).
  const breakingOneSrcPlusTest = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/a.ts", "src/a.test.ts"],
    diffScope: twoFileScope,
    diffText: [
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export function oldApi(x: string) {}",
      "+export function oldApi(x: number) {}",
    ].join("\n"),
  });
  assert.equal(breakingOneSrcPlusTest.source_files_changed, 1);
  assert.equal(breakingOneSrcPlusTest.test_files_changed, 1);
  assert.equal(breakingOneSrcPlusTest.risk_level, "medium");
  assert.equal(breakingOneSrcPlusTest.risk_reasons.includes("exported_api_changed_multi_file"), false);

  // Breaking export with 2+ source files changed escalates to high.
  const breakingMultiSrc = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/a.ts", "src/b.ts"],
    diffScope: twoFileScope,
    diffText: [
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export function oldApi(x: string) {}",
      "+export function oldApi(x: number) {}",
    ].join("\n"),
  });
  assert.equal(breakingMultiSrc.source_files_changed, 2);
  assert.equal(breakingMultiSrc.risk_level, "high");
  assert.ok(breakingMultiSrc.risk_reasons.includes("exported_api_changed_multi_file"));
});

test("buildVerificationReceipt calibrates test_assertions_removed across expansion, net removal, skip/only, and deleted test files", () => {
  const passCmd = [{ command: "npx vitest run", exit_code: 0, ok: true, summary: "40 passed" }];
  const cleanScope = { files_changed: 1, insertions: 20, deletions: 2, outside_allowed_paths: [] };

  // Refactoring 1 starter test while adding 10 new assertions -> NOT test_assertions_removed.
  const expanded = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.test.ts"],
    diffScope: cleanScope,
    diffText: [
      "diff --git a/src/app.test.ts b/src/app.test.ts",
      "--- a/src/app.test.ts",
      "+++ b/src/app.test.ts",
      "@@ -1,3 +1,14 @@",
      "-test('starter', () => {",
      "-  assert.equal(1, 1);",
      "+test('full suite', () => {",
      ...Array.from({ length: 10 }, (_, i) => `+  expect(run(${i})).toBe(${i});`),
      " });",
    ].join("\n"),
  });
  assert.equal(expanded.test_assertions_removed, false);
  assert.equal(expanded.risk_level, "low");
  assert.equal(expanded.risk_reasons.includes("test_assertions_removed"), false);

  // Removing 3 assertions and adding only 1 -> net reduction triggers test_assertions_removed.
  const netRemoved = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/app.test.ts"],
    diffScope: cleanScope,
    diffText: [
      "diff --git a/src/app.test.ts b/src/app.test.ts",
      "--- a/src/app.test.ts",
      "+++ b/src/app.test.ts",
      "@@ -1,5 +1,3 @@",
      "-expect(a).toBe(1);",
      "-expect(b).toBe(2);",
      "-expect(c).toBe(3);",
      "+expect(a).toBe(1);",
    ].join("\n"),
  });
  assert.equal(netRemoved.test_assertions_removed, true);
  assert.equal(netRemoved.risk_level, "high");
  assert.ok(netRemoved.risk_reasons.includes("test_assertions_removed"));

  // Adding test.skip(...) or it.only(...) triggers test_assertions_removed even if other assertions are added.
  for (const skippedLine of ["+test.skip('flaky', () => {});", "+it.only('focused', () => {});"]) {
    const skipped = buildVerificationReceipt({
      commands: passCmd,
      changedFiles: ["src/app.test.ts"],
      diffScope: cleanScope,
      diffText: [
        "diff --git a/src/app.test.ts b/src/app.test.ts",
        "--- a/src/app.test.ts",
        "+++ b/src/app.test.ts",
        "@@ -1 +1,4 @@",
        skippedLine,
        "+expect(a).toBe(1);",
        "+expect(b).toBe(2);",
      ].join("\n"),
    });
    assert.equal(skipped.test_assertions_removed, true, `expected true for ${skippedLine}`);
    assert.equal(skipped.risk_level, "high");
    assert.ok(skipped.risk_reasons.includes("test_assertions_removed"));
  }

  // Source-file `.skip(` (e.g., query/iterator pagination) must NOT trigger test_assertions_removed.
  const sourceSkip = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/query.ts"],
    diffScope: cleanScope,
    diffText: [
      "diff --git a/src/query.ts b/src/query.ts",
      "--- a/src/query.ts",
      "+++ b/src/query.ts",
      "@@ -1 +1,2 @@",
      "+const page = cursor.skip(10);",
    ].join("\n"),
  });
  assert.equal(sourceSkip.test_assertions_removed, false);
  assert.equal(sourceSkip.risk_level, "low");

  // Deleting a test file (with `diff --git` or standalone `--- a/...` + `+++ /dev/null`) triggers test_assertions_removed.
  const deletedWithGitHeader = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["src/old.test.ts", "src/new.test.ts"],
    diffScope: cleanScope,
    diffText: [
      "diff --git a/src/old.test.ts b/src/old.test.ts",
      "deleted file mode 100644",
      "--- a/src/old.test.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-const helper = 1;",
      "diff --git a/src/new.test.ts b/src/new.test.ts",
      "--- /dev/null",
      "+++ b/src/new.test.ts",
      "@@ -0,0 +1,2 @@",
      "+expect(1).toBe(1);",
      "+expect(2).toBe(2);",
    ].join("\n"),
  });
  assert.equal(deletedWithGitHeader.test_assertions_removed, true);
  assert.equal(deletedWithGitHeader.risk_level, "high");
  assert.ok(deletedWithGitHeader.risk_reasons.includes("test_assertions_removed"));

  const deletedUnifiedOnly = buildVerificationReceipt({
    commands: passCmd,
    changedFiles: ["tests/legacy.spec.ts"],
    diffScope: cleanScope,
    diffText: ["--- a/tests/legacy.spec.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-// empty"].join("\n"),
  });
  assert.equal(deletedUnifiedOnly.test_assertions_removed, true);
  assert.equal(deletedUnifiedOnly.risk_level, "high");
});

// ---------------------------------------------------------------------------
// M5/M6: the side panel sends one merged request and checks the real result
// ---------------------------------------------------------------------------
})();
