import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  spawnSync,
  spawn,
} from "node:child_process";
import * as jobs from "../jobs/jobs";
import { JobManager } from "../jobs/jobs";
import * as pending from "../wake/pending_completions";
import { safeRealpath } from "../shared/utils";
import * as server from "./server";
import { MCPServer } from "./server";
import {
  callTool,
  cleanup,
  content,
  initRepo,
  real,
  response,
  structured,
  tmp,
  waitFor,
  writeJob,
} from "../../tests/helpers/serverHarness";
import {
  sleepCommand,
  writeFile,
} from "../../tests/helpers/fakeCli";
import { ContextMonitor } from "../cockpit/context_monitor";
import {
  readPanelActiveSessions,
  recordPanelActiveSession,
} from "../shared/panel_session";
import { classifyDshEvents } from "../jobs/dsh";
import * as git_ops from "../jobs/git_ops";
import * as notifier from "../wake/notifier";
import * as wake from "../wake/wake_anchor";

type Dict = Record<string, any>;
/// <reference lib="dom" />
// Unit coverage for project isolation, project identity resolution, smart default
// selection, batch scoping, persisted focus batches and task titles.



async function dispatchAndWait(manager: jobs.JobManager, project: string, options: Dict = {}): Promise<Dict> {
  const job = manager.dispatchTask({
    executor: "codex",
    prompt: "x",
    cwd: project,
    role: "explorer",
    ...options,
  });
  await manager.waitOrPoll([job.job_id], 5);
  return job;
}

test("jobs are isolated between projects", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const projectB = initRepo(rootDir, "project-b");
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);

    const jobA1 = await dispatchAndWait(manager, projectA, { taskTitle: "A one", batchId: "batch-a", phase: "explore" });
    const jobA2 = await dispatchAndWait(manager, projectA, { taskTitle: "A two", batchId: "batch-a", phase: "execute" });
    const jobB1 = await dispatchAndWait(manager, projectB, { taskTitle: "B one", batchId: "batch-b", phase: "explore" });
    const rootA = real(projectA);
    const rootB = real(projectB);

    const stateA = structured(
      await callTool(srv, "app_job_action", {
        action: "refresh",
        surface: "side_panel",
        project_root: projectA,
      }),
    );
    assert.deepEqual(stateA.active_project, { project_root: rootA, project_name: "project-a" });
    assert.deepEqual(new Set(stateA.jobs.map((job: Dict) => job.job_id)), new Set([jobA1.job_id, jobA2.job_id]));
    assert.deepEqual(new Set(stateA.jobs.map((job: Dict) => job.project_root)), new Set([rootA]));
    assert.deepEqual(stateA.batches.map((batch: Dict) => batch.batch_id), ["batch-a"]);
    assert.equal(stateA.summary.total, 2);

    const stateB = structured(await callTool(srv, "app_get_dashboard_state", { project_root: rootB }));
    assert.deepEqual(stateB.active_project, { project_root: rootB, project_name: "project-b" });
    assert.deepEqual(stateB.jobs.map((job: Dict) => job.job_id), [jobB1.job_id]);
    assert.deepEqual(stateB.batches.map((batch: Dict) => batch.batch_id), ["batch-b"]);
    assert.equal(stateB.summary.total, 1);
    assert.ok(!stateB.jobs.some((job: Dict) => job.job_id === jobA1.job_id));

    const context = JSON.parse(fs.readFileSync(path.join(stateDir, "active_context.json"), "utf8"));
    assert.equal(context.project_root, rootA);
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("git worktree jobs group under main repo", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const repo = initRepo(rootDir, "main-repo");
    const linked = path.join(rootDir, "linked-worktree");
    assert.equal(
      spawnSync("git", ["worktree", "add", "-b", "linked", linked, "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).status,
      0,
    );
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const job = await dispatchAndWait(manager, linked, { taskTitle: "Linked", phase: "execute" });
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.project_root, real(repo));
    assert.equal(meta.project_name, "main-repo");
    const state = manager.getDashboardState({ projectRoot: repo });
    assert.deepEqual(state.jobs.map((item: Dict) => item.job_id), [job.job_id]);
    const viaLinked = manager.getDashboardState({ projectRoot: linked });
    assert.deepEqual(viaLinked.jobs.map((item: Dict) => item.job_id), [job.job_id]);
    assert.equal(viaLinked.active_project.project_root, real(repo));
    const subdir = path.join(repo, "packages", "app");
    fs.mkdirSync(subdir, { recursive: true });
    const viaSubdir = manager.getDashboardState({ projectRoot: subdir });
    assert.deepEqual(viaSubdir.jobs.map((item: Dict) => item.job_id), [job.job_id]);
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("cwd alias scopes an explicit side-panel conversation", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const projectB = initRepo(rootDir, "project-b");
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    const conversation = "aaaaaaaa-3333-4333-8333-333333333333";
    await dispatchAndWait(manager, projectA, { taskTitle: "A", batchId: "batch-a", phase: "execute" });
    const jobB = await dispatchAndWait(manager, projectB, {
      taskTitle: "B",
      batchId: "batch-b",
      phase: "execute",
      originConversationId: conversation,
    });
    const state = structured(
      await callTool(srv, "open_side_panel", { cwd: projectB, conversation_id: conversation }),
    );
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), [jobB.job_id]);
    const context = JSON.parse(fs.readFileSync(path.join(stateDir, "active_context.json"), "utf8"));
    assert.equal(context.project_root, real(projectB));
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("empty call without context defaults to latest job project", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const projectB = initRepo(rootDir, "project-b");
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    await dispatchAndWait(manager, projectA, { taskTitle: "A", batchId: "batch-a", phase: "execute" });
    const newer = await dispatchAndWait(manager, projectB, { taskTitle: "B", batchId: "batch-b", phase: "execute" });
    await manager.waitOrPoll([newer.job_id], 5);
    fs.rmSync(manager.activeContextPath, { force: true });
    const state = manager.getDashboardState({});
    assert.equal(state.active_project.project_root, real(projectB));
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), [newer.job_id]);
    assert.deepEqual(
      new Set(state.projects.map((item: Dict) => item.project_root)),
      new Set([real(projectA), real(projectB)]),
    );
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("brand new empty project isolated and persisted", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const emptyProject = path.join(rootDir, "brand-new-project");
    fs.mkdirSync(emptyProject);
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    await dispatchAndWait(manager, projectA, { taskTitle: "A job", batchId: "batch-a", phase: "execute" });
    const emptyRoot = real(emptyProject);
    const opened = structured(
      await callTool(srv, "app_job_action", {
        action: "refresh",
        surface: "side_panel",
        project_root: emptyProject,
        batch_id: "batch-new",
      }),
    );
    assert.deepEqual(opened.jobs, []);
    assert.deepEqual(opened.batches, []);
    assert.equal(opened.summary.total, 0);
    assert.deepEqual(opened.active_project, {
      project_root: emptyRoot,
      project_name: "brand-new-project",
    });
    const emptyEntry = opened.projects.find((item: Dict) => item.project_root === emptyRoot);
    assert.equal(emptyEntry.total, 0);
    assert.equal(emptyEntry.running, 0);
    assert.equal(emptyEntry.updated_at, null);
    const contextPath = path.join(stateDir, "active_context.json");
    assert.ok(fs.existsSync(contextPath));
    const context = JSON.parse(fs.readFileSync(contextPath, "utf8"));
    assert.equal(context.project_root, emptyRoot);
    assert.equal(context.project_name, "brand-new-project");
    assert.equal(context.batch_id, "batch-new");
    assert.ok("updated_at" in context);
    const inlineFollowUp = manager.getDashboardState({});
    assert.deepEqual(inlineFollowUp.jobs, []);
    assert.deepEqual(inlineFollowUp.batches, []);
    assert.equal(inlineFollowUp.active_project.project_root, emptyRoot);

    const projectFollowUp = structured(
      await callTool(srv, "app_get_dashboard_state", { project_root: emptyRoot }),
    );
    assert.deepEqual(projectFollowUp.jobs, []);
    assert.deepEqual(projectFollowUp.batches, []);
    assert.equal(projectFollowUp.active_project.project_root, emptyRoot);
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("all projects view spans projects and lists them", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const projectB = initRepo(rootDir, "project-b");
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    const jobA = await dispatchAndWait(manager, projectA, { taskTitle: "A", batchId: "batch-a", phase: "execute" });
    const jobB1 = await dispatchAndWait(manager, projectB, { taskTitle: "B1", batchId: "batch-b", phase: "execute" });
    const jobB2 = await dispatchAndWait(manager, projectB, { taskTitle: "B2", batchId: "batch-b", phase: "verify" });
    await manager.waitOrPoll([jobA.job_id, jobB1.job_id, jobB2.job_id], 5);
    const state = structured(
      await callTool(srv, "app_job_action", {
        action: "refresh",
        surface: "side_panel",
        project_root: "__all__",
      }),
    );
    assert.deepEqual(state.active_project, { project_root: "__all__", project_name: "全部项目" });
    assert.deepEqual(
      new Set(state.jobs.map((job: Dict) => job.job_id)),
      new Set([jobA.job_id, jobB1.job_id, jobB2.job_id]),
    );
    assert.equal(state.summary.total, 3);
    assert.deepEqual(new Set(state.batches.map((batch: Dict) => batch.batch_id)), new Set(["batch-a", "batch-b"]));
    const projects = Object.fromEntries(state.projects.map((item: Dict) => [item.project_root, item]));
    assert.deepEqual(new Set(Object.keys(projects)), new Set([real(projectA), real(projectB)]));
    assert.equal(projects[real(projectA)].total, 1);
    assert.equal(projects[real(projectA)].project_name, "project-a");
    assert.equal(projects[real(projectB)].total, 2);
    assert.equal(projects[real(projectB)].running, 0);
    assert.notEqual(projects[real(projectB)].updated_at, null);
    assert.equal(projects[real(projectB)].updated_at, state.jobs[0].finished_at);
    const context = JSON.parse(fs.readFileSync(path.join(stateDir, "active_context.json"), "utf8"));
    assert.notEqual(context.project_root, "__all__");
    assert.equal(context.project_root, real(projectB));
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("legacy meta backfills project root", () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = initRepo(rootDir, "project-a");
    const projectB = initRepo(rootDir, "project-b");
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const legacyMeta = (jobId: string, originalCwd: string, worktree: Dict | null) => {
      const jobDir = path.join(manager.jobsDir, jobId);
      fs.mkdirSync(jobDir);
      writeFile(
        path.join(jobDir, "meta.json"),
        JSON.stringify({
          job_id: jobId,
          executor: "codex",
          role: "implementer",
          mode: "workspace_write",
          status: "completed",
          created_at: Date.now() / 1000 - 60,
          finished_at: Date.now() / 1000 - 30,
          exit_code: 0,
          session_id: "legacy",
          original_cwd: originalCwd,
          effective_cwd: originalCwd,
          worktree,
          worktree_status: worktree ? "isolated" : "none",
          stdout_path: path.join(jobDir, "stdout.log"),
          stderr_path: path.join(jobDir, "stderr.log"),
          last_msg_path: path.join(jobDir, "last_message.md"),
        }),
      );
    };
    legacyMeta("codex-legacy-worktree", path.join(projectA, "nested"), {
      repo_root: projectA,
      worktree_root: path.join(rootDir, "gone-wt"),
    });
    legacyMeta("codex-legacy-original", projectB, null);
    legacyMeta("codex-legacy-deleted-worktree", projectB, {
      worktree_root: path.join(rootDir, "deleted-worktree"),
    });
    const stateA = manager.getDashboardState({ projectRoot: projectA });
    assert.deepEqual(stateA.jobs.map((job: Dict) => job.job_id), ["codex-legacy-worktree"]);
    assert.equal(stateA.jobs[0].project_root, real(projectA));
    assert.equal(stateA.jobs[0].project_name, "project-a");
    const stateB = manager.getDashboardState({ projectRoot: projectB });
    assert.deepEqual(
      new Set(stateB.jobs.map((job: Dict) => job.job_id)),
      new Set(["codex-legacy-original", "codex-legacy-deleted-worktree"]),
    );
    assert.deepEqual(new Set(stateB.jobs.map((job: Dict) => job.project_root)), new Set([real(projectB)]));
    const persisted = JSON.parse(
      fs.readFileSync(path.join(manager.jobsDir, "codex-legacy-original", "meta.json"), "utf8"),
    );
    assert.equal(persisted.project_root, real(projectB));
    assert.equal(persisted.project_name, "project-b");
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("resolve project identity handles missing paths", () => {
  const stateDir = tmp();
  try {
    const missing = path.join(stateDir, "worktrees", "codex-gone");
    let [root, name] = jobs.resolveProjectIdentity(missing, {
      repo_root: path.join(stateDir, "real-project"),
    });
    assert.equal(root, safeRealpath(path.join(stateDir, "real-project")));
    assert.equal(name, "real-project");
    [root, name] = jobs.resolveProjectIdentity(missing, {
      original_cwd: path.join(stateDir, "fallen-back"),
    });
    assert.equal(root, safeRealpath(path.join(stateDir, "fallen-back")));
    assert.equal(name, "fallen-back");
    [root, name] = jobs.resolveProjectIdentity(missing, null);
    assert.equal(root, safeRealpath(missing));
    assert.equal(name, "codex-gone");
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// Smart default project selection
// ---------------------------------------------------------------------------

function seedJob(
  manager: jobs.JobManager,
  project: string,
  jobId: string,
  status: string,
  createdAt: number,
): void {
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const root = real(project);
  manager._save_meta({
    job_id: jobId,
    task_title: jobId,
    executor: "codex",
    role: "implementer",
    mode: "read_only",
    status,
    created_at: createdAt,
    finished_at: status !== "running" ? createdAt : null,
    exit_code: status !== "running" ? 0 : null,
    session_id: null,
    project_root: root,
    project_name: path.basename(project),
    original_cwd: root,
    effective_cwd: root,
    stdout_path: path.join(jobDir, "stdout.log"),
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: path.join(jobDir, "last_message.md"),
  });
}

test("open_side_panel surfaces deferred completions and dismiss_pending clears them", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const conversation = "eeeeeeee-5555-4666-b777-888899990000";
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    seedJob(manager, projectDir, "codex-pending", "completed", Date.now() / 1000);
    fs.writeFileSync(
      manager.conversationBindingPath,
      JSON.stringify({ conversation_id: conversation, at: Date.now() / 1000 }),
      "utf8",
    );
    pending.addPendingCompletion(stateDir, {
      id: "codex-pending",
      job_id: "codex-pending",
      conversation_id: conversation,
      batch_id: null,
      task_title: "deferred work",
      status: "completed",
      summary: "finished while the user moved on",
      message: "[GeminIron] deferred work completed",
      created_at: Date.now() / 1000,
      wake_deferred_at: Date.now() / 1000,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
    });

    const panel = response(
      await callTool(srv, "open_side_panel", { conversation_id: conversation }),
    ).result.structuredContent as Dict;
    assert.equal(panel.pending_completions_count, 1);
    assert.equal(panel.pending_completions[0].job_id, "codex-pending");
    const panelSummary = content(
      await callTool(srv, "open_side_panel", { conversation_id: conversation }),
    );
    assert.equal(panelSummary.pending_completions.length, 1);

    const dismissed = content(
      await callTool(srv, "app_job_action", {
        action: "dismiss_pending",
        conversation_id: conversation,
      }),
    );
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.confirmed.length, 1);
    assert.equal(pending.listPendingCompletions(stateDir, conversation).length, 0);
    assert.equal(pending.readPendingCompletions(stateDir).length, 0);

    const after = structured(
      await callTool(srv, "open_side_panel", { conversation_id: conversation }),
    );
    assert.equal(after.pending_completions_count, 0);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("hold_pending pauses auto-return through the MCP app_job_action path", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const conversation = "ffffffff-6666-4777-8888-999900001111";
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    seedJob(manager, projectDir, "codex-hold", "completed", Date.now() / 1000);
    fs.writeFileSync(
      manager.conversationBindingPath,
      JSON.stringify({ conversation_id: conversation, at: Date.now() / 1000 }),
      "utf8",
    );
    pending.addPendingCompletion(stateDir, {
      id: "codex-hold",
      job_id: "codex-hold",
      conversation_id: conversation,
      batch_id: null,
      task_title: "auto-return work",
      status: "completed",
      summary: "finished while the user moved on",
      message: "[GeminIron] auto-return work completed",
      created_at: Date.now() / 1000,
      wake_deferred_at: Date.now() / 1000,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: false,
      hold_reason: null,
      auto_return_at: Date.now() + 15_000,
      auto_return_retry_after: null,
      auto_return_attempts: 0,
      last_user_turn_count: 1,
      last_user_ts: Date.now() / 1000,
    });

    const held = content(
      await callTool(srv, "app_job_action", {
        action: "hold_pending",
        conversation_id: conversation,
        pending_ids: ["codex-hold"],
      }),
    );
    assert.equal(held.ok, true);
    assert.equal(held.held.length, 1);
    const [item] = pending.readPendingCompletions(stateDir);
    assert.equal(item.hold_manual, true);
    assert.equal(item.hold_reason, "user_held");
    assert.equal(item.auto_return_at, null);
    assert.equal(item.auto_return_retry_after, null);

    const panel = response(
      await callTool(srv, "open_side_panel", { conversation_id: conversation }),
    ).result.structuredContent as Dict;
    assert.equal(panel.pending_completions[0].hold_manual, true);
    assert.equal(panel.pending_completions[0].hold_reason, "user_held");
    assert.equal(panel.pending_completions[0].auto_return_status, "manual_held");
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("prefers project with running jobs over saved context", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = path.join(rootDir, "project-a");
    const projectB = path.join(rootDir, "project-b");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    const now = Date.now() / 1000;
    seedJob(manager, projectA, "a-done", "completed", now - 100);
    seedJob(manager, projectB, "b-live", "running", now - 50);
    manager.saveActiveContext(real(projectA), "project-a", null);
    const state = manager.getDashboardState({});
    assert.equal(state.active_project.project_root, real(projectB));
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), ["b-live"]);
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("saved context with running jobs is kept", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = path.join(rootDir, "project-a");
    const projectB = path.join(rootDir, "project-b");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    const now = Date.now() / 1000;
    seedJob(manager, projectA, "a-live", "running", now - 10);
    seedJob(manager, projectB, "b-live", "running", now);
    manager.saveActiveContext(real(projectA), "project-a", null);
    const state = manager.getDashboardState({});
    assert.equal(state.active_project.project_root, real(projectA));
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("no context prefers most recently updated project", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectA = path.join(rootDir, "project-a");
    const projectB = path.join(rootDir, "project-b");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    const now = Date.now() / 1000;
    seedJob(manager, projectA, "a-old", "completed", now - 100);
    seedJob(manager, projectB, "b-new", "completed", now);
    fs.rmSync(manager.activeContextPath, { force: true });
    const state = manager.getDashboardState({});
    assert.equal(state.active_project.project_root, real(projectB));
  } finally {
    cleanup(stateDir, rootDir);
  }
});

test("missing saved project falls back to latest", async () => {
  const stateDir = tmp();
  const rootDir = tmp();
  try {
    const projectB = path.join(rootDir, "project-b");
    fs.mkdirSync(projectB);
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.MCPServer(manager);
    seedJob(manager, projectB, "b-done", "completed", Date.now() / 1000);
    manager.saveActiveContext(path.join(rootDir, "ghost-project"), "ghost", null);
    const state = manager.getDashboardState({});
    assert.equal(state.active_project.project_root, real(projectB));
  } finally {
    cleanup(stateDir, rootDir);
  }
});

// ---------------------------------------------------------------------------
// Batch scoping and titles
// ---------------------------------------------------------------------------

test("default scope is most recent batch", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const old = await dispatchAndWait(manager, projectDir, { taskTitle: "Old", batchId: "batch-old" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await dispatchAndWait(manager, projectDir, { taskTitle: "New", batchId: "batch-new" });
    const state = manager.getDashboardState();
    assert.equal(state.batch_scope, "batch");
    assert.equal(state.focus_batch_id, "batch-new");
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), [newer.job_id]);
    assert.deepEqual(new Set(state.batches.map((batch: Dict) => batch.batch_id)), new Set(["batch-old", "batch-new"]));
    assert.ok(!state.jobs.some((job: Dict) => job.job_id === old.job_id));
    const allBatches = manager.getDashboardState({ batchId: "__all__" });
    assert.equal(allBatches.batch_scope, "all");
    assert.equal(allBatches.focus_batch_id, null);
    assert.deepEqual(
      new Set(allBatches.jobs.map((job: Dict) => job.job_id)),
      new Set([old.job_id, newer.job_id]),
    );
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("explicit batch scope filters jobs", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const old = await dispatchAndWait(manager, projectDir, { taskTitle: "Old", batchId: "batch-old" });
    await dispatchAndWait(manager, projectDir, { taskTitle: "New", batchId: "batch-new" });
    const state = manager.getDashboardState({ batchId: "batch-old" });
    assert.equal(state.focus_batch_id, "batch-old");
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), [old.job_id]);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("running job batch wins over newer terminal", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const done = await dispatchAndWait(manager, projectDir, { taskTitle: "Done", batchId: "batch-done" });
    const running = await dispatchAndWait(manager, projectDir, { taskTitle: "Running", batchId: "batch-live" });
    const meta = manager.loadMeta(running.job_id);
    meta.status = "running";
    meta.finished_at = null;
    delete meta.pid;
    manager._save_meta(meta);
    const newerId = "codex-newer-terminal";
    const newerDir = path.join(manager.jobsDir, newerId);
    fs.mkdirSync(newerDir);
    manager._save_meta({
      job_id: newerId,
      task_title: "Newer",
      batch_id: "batch-newer",
      executor: "codex",
      role: "implementer",
      mode: "read_only",
      status: "completed",
      created_at: Date.now() / 1000 + 5,
      finished_at: Date.now() / 1000 + 5,
      exit_code: 0,
      session_id: null,
      effective_cwd: projectDir,
      stdout_path: path.join(newerDir, "stdout.log"),
      stderr_path: path.join(newerDir, "stderr.log"),
      last_msg_path: path.join(newerDir, "last_message.md"),
    });
    const state = manager.getDashboardState();
    assert.equal(state.focus_batch_id, "batch-live");
    assert.deepEqual(state.jobs.map((job: Dict) => job.job_id), [running.job_id]);
    assert.ok(!state.jobs.some((job: Dict) => job.job_id === done.job_id));
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("missing task title falls back to prompt not generic label", () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const jobId = "codex-untitled";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir);
    const prompt =
      "[Role: Focused Implementer]\n" +
      "Complete the requested implementation cleanly, run relevant verification tests, " +
      "and end with a concise summary of changed files and test results.\n\n" +
      "#### Build the inline Agent Flow card\n" +
      "More detail follows here.";
    writeFile(path.join(jobDir, "prompt.txt"), prompt);
    manager._save_meta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "read_only",
      status: "completed",
      created_at: Date.now() / 1000,
      finished_at: Date.now() / 1000,
      exit_code: 0,
      session_id: null,
      effective_cwd: projectDir,
      stdout_path: path.join(jobDir, "stdout.log"),
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
    });
    const dashboardJob = manager._dashboard_job(manager.loadMeta(jobId));
    assert.equal(dashboardJob.task_title, "Build the inline Agent Flow card");

    const emptyId = "codex-empty-prompt";
    const emptyDir = path.join(manager.jobsDir, emptyId);
    fs.mkdirSync(emptyDir);
    writeFile(path.join(emptyDir, "prompt.txt"), "");
    manager._save_meta({
      job_id: emptyId,
      executor: "codex",
      role: "reviewer",
      mode: "read_only",
      status: "completed",
      created_at: Date.now() / 1000,
      finished_at: Date.now() / 1000,
      exit_code: 0,
      session_id: null,
      effective_cwd: projectDir,
      stdout_path: path.join(emptyDir, "stdout.log"),
      stderr_path: path.join(emptyDir, "stderr.log"),
      last_msg_path: path.join(emptyDir, "last_message.md"),
    });
    assert.equal(manager._dashboard_job(manager.loadMeta(emptyId)).task_title, "代码审校");
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("side panel refresh persists the resolved focus batch", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    await dispatchAndWait(manager, projectDir, { taskTitle: "Solo", batchId: "batch-solo" });
    const state = structured(
      await callTool(srv, "app_job_action", {
        action: "refresh",
        surface: "side_panel",
        project_root: projectDir,
      }),
    );
    assert.equal(state.focus_batch_id, "batch-solo");
    const context = JSON.parse(fs.readFileSync(path.join(stateDir, "active_context.json"), "utf8"));
    assert.equal(context.batch_id, "batch-solo");
  } finally {
    cleanup(stateDir, projectDir);
  }
});

// ---------------------------------------------------------------------------
// End-to-end stdio
// ---------------------------------------------------------------------------

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const CONV_A = "11111111-1111-4111-8111-111111111111";
const CONV_B = "22222222-2222-4222-8222-222222222222";

function tmp(prefix = "geminiron-autofollow-"): string {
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
  projectA: string;
  projectB: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  let projectA = path.join(base, "geminiron");
  let projectB = path.join(base, "shorts", "02");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "annotations"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    projectA,
    projectB,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  projectA = fs.realpathSync(projectA);
  projectB = fs.realpathSync(projectB);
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
  return {
    base,
    antigravity,
    plugins,
    state,
    projectA,
    projectB,
    manager,
    monitor,
  };
}

function plannerStep(index: number, createdMs: number): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-3-pro",
    input_tokens: 1_000,
    cache_read_tokens: 100,
    output_tokens: 50,
    content: "Worked on the task.",
  };
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  steps: Dict[],
): void {
  const target = path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    steps.length ? `${steps.map((step) => JSON.stringify(step)).join("\n")}\n` : "",
    "utf8",
  );
}

function seedJob(fixture: Fixture, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 60,
    updated_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 20,
    exit_code: 0,
    effective_cwd: fixture.projectA,
    project_root: fixture.projectA,
    project_name: path.basename(fixture.projectA),
    batch_id: "batch-autofollow",
    root_job_id: jobId,
    stdout_path: path.join(jobDir, "stdout.log"),
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: path.join(jobDir, "last_message.md"),
    ...meta,
  };
  fs.writeFileSync(full.stdout_path, "", "utf8");
  fs.writeFileSync(full.stderr_path, "", "utf8");
  fs.writeFileSync(full.last_msg_path, "", "utf8");
  fixture.manager._save_meta(full);
}

function bindConversation(fixture: Fixture, conversationId: string, at: number): void {
  fs.writeFileSync(
    fixture.manager.conversationBindingPath,
    JSON.stringify({ conversation_id: conversationId, at }),
    "utf8",
  );
}

function panelSnapshot(fixture: Fixture): Dict {
  return JSON.parse(
    fs.readFileSync(path.join(fixture.state, "panel_active_session.json"), "utf8"),
  );
}

async function callTool(
  server: MCPServer,
  name: string,
  args: Dict,
  meta: Dict = {},
): Promise<Dict> {
  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args, _meta: meta },
  });
  return response?.result?.structuredContent as Dict;
}

function seedTwoProjects(fixture: Fixture): void {
  // Project A has an older transcript and job; Project B is fresher.
  writeTranscript(fixture, CONV_A, [plannerStep(0, NOW_MS - 45 * 60_000)]);
  writeTranscript(fixture, CONV_B, [plannerStep(0, NOW_MS - 60_000)]);
  seedJob(fixture, {
    job_id: "job-a",
    origin_conversation_id: CONV_A,
    project_root: fixture.projectA,
    project_name: path.basename(fixture.projectA),
    created_at: NOW_SEC - 900,
    finished_at: NOW_SEC - 800,
  });
  seedJob(fixture, {
    job_id: "job-b",
    origin_conversation_id: CONV_B,
    project_root: fixture.projectB,
    project_name: path.basename(fixture.projectB),
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 20,
  });
  bindConversation(fixture, CONV_A, NOW_SEC - 900);
  recordPanelActiveSession(fixture.state, {
    conversationId: CONV_A,
    projectRoot: fixture.projectA,
    source: "hook",
    now: NOW_SEC - 700,
  });
  recordPanelActiveSession(fixture.state, {
    conversationId: CONV_B,
    projectRoot: fixture.projectB,
    source: "hook",
    now: NOW_SEC + 60,
  });
}

test("read-only UI polls never mutate panel_active_session.json", async () => {
  const fixture = setup();
  try {
    writeTranscript(fixture, CONV_A, [plannerStep(0, NOW_MS - 60_000)]);
    writeTranscript(fixture, CONV_B, [plannerStep(0, NOW_MS - 30_000)]);
    seedJob(fixture, {
      job_id: "job-a",
      origin_conversation_id: CONV_A,
      project_root: fixture.projectA,
      project_name: path.basename(fixture.projectA),
    });
    recordPanelActiveSession(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.projectA,
      source: "hook",
      now: NOW_SEC,
    });
    const before = panelSnapshot(fixture);
    assert.equal(before.latest.conversation_id, CONV_A);
    assert.equal(before.latest.source, "hook");
    const server = new MCPServer(fixture.manager, fixture.monitor);
    const hostMeta = { cascadeId: CONV_B };
    const cases: Array<[string, Dict]> = [
      [
        "app_job_action",
        {
          action: "get_cockpit_state",
          scope: "session",
          project_root: fixture.projectB,
          conversation_id: CONV_B,
        },
      ],
      [
        "app_job_action",
        {
          action: "refresh",
          surface: "side_panel",
          scope: "session",
          project_root: fixture.projectB,
          conversation_id: CONV_B,
        },
      ],
      [
        "app_get_dashboard_state",
        {
          scope: "session",
          project_root: fixture.projectB,
          conversation_id: CONV_B,
        },
      ],
      [
        "app_job_action",
        {
          action: "get_details",
          job_id: "job-a",
        },
      ],
      [
        "app_context_monitor_action",
        {
          action: "refresh",
          conversation_id: CONV_B,
          project_root: fixture.projectB,
        },
      ],
      ["open_side_panel", {}],
    ];
    for (const [name, args] of cases) {
      await callTool(server, name, args, hostMeta);
      const after = panelSnapshot(fixture);
      assert.equal(
        after.latest.conversation_id,
        CONV_A,
        `${name} ${args.action ?? "open"} must not move the tracker`,
      );
      assert.equal(after.latest.source, "hook");
      assert.equal(after.latest.updated_at, before.latest.updated_at);
    }
    // The hook-owned tracker entry is still intact after every poll.
    const panel = readPanelActiveSessions(fixture.state);
    assert.equal(panel.latest?.conversation_id, CONV_A);
    assert.equal(panel.by_project[fixture.projectA]?.conversation_id, CONV_A);
  } finally {
    cleanup(fixture.base);
  }
});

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

test("B1 explicit session scope ignores project and batch hints", () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    const conversationA = "aaaaaaaa-1111-4222-8333-444455556666";
    const conversationB = "bbbbbbbb-2222-4333-9444-555566667777";
    const manager = new jobs.JobManager(stateDir, { env: {} });
    seedMeta(manager, {
      job_id: "a-old",
      task_title: "A old batch",
      batch_id: "batch-old",
      project_root: projectA,
      project_name: "project-a",
      original_cwd: projectA,
      effective_cwd: projectA,
      origin_conversation_id: conversationA,
    });
    seedMeta(manager, {
      job_id: "a-new",
      task_title: "A new batch",
      batch_id: "batch-new",
      project_root: projectA,
      project_name: "project-a",
      original_cwd: projectA,
      effective_cwd: projectA,
      origin_conversation_id: conversationA,
    });
    seedMeta(manager, {
      job_id: "b-other",
      task_title: "Other session",
      batch_id: "batch-other",
      project_root: projectB,
      project_name: "project-b",
      original_cwd: projectB,
      effective_cwd: projectB,
      origin_conversation_id: conversationB,
    });

    // Both a focused project and a focused batch are supplied on purpose: an
    // explicit session scope must still span every batch and never leak B.
    const state = manager.getDashboardState({
      scope: "session",
      conversationId: conversationA,
      projectRoot: projectA,
      batchId: "batch-new",
    });
    assert.equal(state.session.scoped, true);
    assert.equal(state.batch_scope, "all");
    assert.equal(state.focus_batch_id, null);
    assert.deepEqual(
      new Set(state.jobs.map((job: Dict) => job.job_id)),
      new Set(["a-old", "a-new"]),
    );

    // The side-panel refresh action must forward the same scope fields.
    const refreshed = manager.appJobAction({
      action: "refresh",
      surface: "side_panel",
      scope: "session",
      conversationId: conversationA,
      projectRoot: projectA,
      batchId: "batch-new",
    });
    const refreshedState = refreshed._structured as Dict;
    assert.equal(refreshedState.session.scoped, true);
    assert.deepEqual(
      new Set(refreshedState.jobs.map((job: Dict) => job.job_id)),
      new Set(["a-old", "a-new"]),
    );
  } finally {
    cleanup(stateDir, root);
  }
});

// ---------------------------------------------------------------------------
// M1: wake anchors are real or null, never fabricated
// ---------------------------------------------------------------------------
})();
