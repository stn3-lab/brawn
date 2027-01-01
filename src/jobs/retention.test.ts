import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { isPidAlive,
  rmWithRetry,
} from "../shared/utils";
import { getJobMeta, openStateDb, stateDbPath, upsertJobMeta } from "../shared/state_db";
import {
  clearWarmWorktreePool,
  createWorktree,
  removeWorktree,
  waitForWarmPoolIdle,
  WARM_POOL_DIR_PREFIX,
} from "./git_ops";
import { JobManager } from "./manager";
import {
  DEFAULT_ORPHAN_GRACE_SEC,
  DEFAULT_RETENTION_MAX_DAYS,
  DEFAULT_RETENTION_MAX_JOBS,
  GLOBAL_ROLLUP_KEY,
  inspectStorage,
  mergeRollupTokens,
  prunedRollupStatusCounts,
  readConversationRollup,
  readRetentionRollups,
  resolveRetentionPolicy,
  runRetention,
} from "./retention";

const DAY = 24 * 60 * 60;

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-retention-"));
}

function removeDir(target: string): void {
  rmWithRetry(target);
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function initRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Tester");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "init");
  return repo;
}

function createGitWorktree(
  root: string,
  name: string,
  mode: "clean" | "dirty" | "unmerged" = "clean",
): { repo: string; wt: string; branch: string } {
  const existing = path.join(root, "repo");
  const repo = fs.existsSync(path.join(existing, ".git")) ? existing : initRepo(root);
  const wt = path.join(root, "worktrees", name);
  const branch = `brawn/${name}`;
  git(repo, "worktree", "add", "-b", branch, wt, "HEAD");
  if (mode === "dirty") {
    fs.writeFileSync(path.join(wt, "dirty.txt"), "local edit\n", "utf8");
  } else if (mode === "unmerged") {
    fs.writeFileSync(path.join(wt, "feature.txt"), "unmerged work\n", "utf8");
    git(wt, "add", "feature.txt");
    git(wt, "commit", "-m", "unmerged feature");
  }
  return { repo, wt, branch };
}

function writeJobAt(
  jobsDir: string,
  dirName: string,
  meta: Record<string, unknown>,
  bytes = 256,
): string {
  const dir = path.join(jobsDir, dirName);
  fs.mkdirSync(dir, { recursive: true });
  upsertJobMeta(path.dirname(jobsDir), dirName, meta);
  fs.writeFileSync(path.join(dir, "stdout.log"), "x".repeat(bytes), "utf8");
  return dir;
}

function writeJob(
  jobsDir: string,
  meta: Record<string, unknown>,
  bytes = 256,
): string {
  return writeJobAt(jobsDir, String(meta.job_id), meta, bytes);
}

function writeWorktree(
  worktreesDir: string,
  jobId: string,
  ageSec: number | null = null,
  nowSec = Date.now() / 1000,
): string {
  const dir = path.join(worktreesDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `${jobId}\n`, "utf8");
  if (ageSec !== null) {
    const stamp = nowSec - ageSec;
    fs.utimesSync(dir, stamp, stamp);
  }
  return dir;
}

test("retention policy defaults to 120 jobs / 14 days and honors env overrides", () => {
  const defaults = resolveRetentionPolicy({}, {});
  assert.equal(defaults.maxJobs, DEFAULT_RETENTION_MAX_JOBS);
  assert.equal(defaults.maxDays, DEFAULT_RETENTION_MAX_DAYS);
  assert.equal(defaults.orphanGraceSec, DEFAULT_ORPHAN_GRACE_SEC);

  const fromSettings = resolveRetentionPolicy(
    { retention_max_jobs: 30, retention_max_days: 3 },
    {},
  );
  assert.equal(fromSettings.maxJobs, 30);
  assert.equal(fromSettings.maxDays, 3);

  const fromEnv = resolveRetentionPolicy(
    { retention_max_jobs: 30, retention_max_days: 3 },
    { BRAWN_RETENTION_MAX_JOBS: "7", BRAWN_RETENTION_MAX_DAYS: "2" },
  );
  assert.equal(fromEnv.maxJobs, 7);
  assert.equal(fromEnv.maxDays, 2);
});

test("old isolated worktrees and their job metadata survive automatic and immediate cleanup", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const now = 1_000_000_000;
    const { repo, wt, branch } = createGitWorktree(root, "isolated-job", "unmerged");
    const manager = new JobManager(stateDir, {
      env: {
        BRAWN_RETENTION_MAX_JOBS: "1",
        BRAWN_RETENTION_MAX_DAYS: "1",
      },
      now: () => now,
    });
    const jobDir = writeJob(manager.jobsDir, {
      job_id: "isolated-job",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
      worktree_status: "isolated",
      worktree: {
        worktree_root: wt,
        repo_root: repo,
        branch,
      },
    });

    const automatic = await manager.maybeAutoRetentionSweep();
    assert.ok(automatic);
    assert.equal(automatic?.removedWorktrees, 0);
    assert.equal(automatic?.removedJobs, 0);
    assert.equal(fs.existsSync(wt), true);
    assert.equal(fs.existsSync(jobDir), true);
    assert.ok(getJobMeta(stateDir, "isolated-job"));
    assert.notEqual(gitBranch(repo, branch), "", "the unmerged branch must survive");

    const manual = await manager.appJobAction({
      action: "cleanup_storage",
      confirm_cleanup: true,
      limit: 10,
    });
    assert.equal(manual.ok, true);
    assert.equal(manual.removed_worktrees, 0);
    assert.equal(manual.removed_jobs, 0);
    assert.equal(fs.existsSync(wt), true);
    assert.equal(fs.existsSync(jobDir), true);
    assert.notEqual(gitBranch(repo, branch), "", "manual cleanup must preserve the branch");
  } finally {
    removeDir(root);
  }
});

function gitBranch(repo: string, branch: string): string {
  const result = spawnSync("git", ["branch", "--list", branch], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return String(result.stdout ?? "").trim();
}

test("retention preserves active jobs and prunes old/excess terminal jobs", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    writeJob(jobsDir, {
      job_id: "running-old",
      status: "running",
      created_at: now - 30 * DAY,
    });
    writeJob(jobsDir, {
      job_id: "queued-old",
      status: "queued",
      created_at: now - 30 * DAY,
    });
    writeJob(jobsDir, {
      job_id: "terminal-new",
      status: "completed",
      created_at: now - 1 * DAY,
      finished_at: now - 1 * DAY,
    });
    writeJob(jobsDir, {
      job_id: "terminal-excess",
      status: "failed",
      created_at: now - 2 * DAY,
      finished_at: now - 2 * DAY,
    });
    writeJob(jobsDir, {
      job_id: "terminal-old",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
    });

    const report = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 2, maxDays: 14, orphanGraceSec: 365 * DAY },
    });

    assert.equal(report.removedJobs, 1);
    assert.deepEqual(report.removedJobIds, ["terminal-old"]);
    assert.equal(report.removedWorktrees, 0);
    assert.ok(report.reclaimedBytes > 0);
    assert.equal(fs.existsSync(path.join(jobsDir, "running-old")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "queued-old")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "terminal-new")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "terminal-excess")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "terminal-old")), false);
  } finally {
    removeDir(root);
  }
});

test("terminal jobs with a live pid are never pruned", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    const aliveWorktree = writeWorktree(worktreesDir, "canceled-alive", 30 * DAY, now);
    writeJob(jobsDir, {
      job_id: "canceled-alive",
      status: "canceled",
      pid: process.pid,
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
      worktree_status: "merged",
      worktree: { worktree_root: aliveWorktree, repo_root: path.join(root, "repo") },
    });
    const report = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 1, maxDays: 1, orphanGraceSec: 1 },
      immediate: true,
    });
    assert.equal(report.removedJobs, 0);
    assert.equal(report.removedWorktrees, 0);
    assert.equal(fs.existsSync(aliveWorktree), true);
    assert.deepEqual(report.skippedWorktrees, ["canceled-alive"]);
    assert.equal(fs.existsSync(path.join(jobsDir, "canceled-alive")), true);
  } finally {
    removeDir(root);
  }
});

test("orphan cleanup removes safe worktrees but preserves dirty/unmerged missing owners", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    const runningWorktree = writeWorktree(worktreesDir, "run-wt", 10 * DAY, now);
    const recentWorktree = writeWorktree(worktreesDir, "recent-wt", 6 * 60 * 60, now);
    const oldWorktree = writeWorktree(worktreesDir, "old-wt", 2 * DAY, now);
    const cleanMissing = createGitWorktree(root, "clean-missing", "clean");
    const dirtyMissing = createGitWorktree(root, "dirty-missing", "dirty");
    const unmergedMissing = createGitWorktree(root, "unmerged-missing", "unmerged");
    for (const entry of [cleanMissing, dirtyMissing, unmergedMissing]) {
      const stamp = now - 3 * DAY;
      fs.utimesSync(entry.wt, stamp, stamp);
    }
    writeJob(jobsDir, {
      job_id: "run-wt",
      status: "running",
      created_at: now - 10 * DAY,
      worktree_status: "isolated",
      worktree: { worktree_root: runningWorktree, repo_root: path.join(root, "repo") },
    });
    writeJob(jobsDir, {
      job_id: "recent-wt",
      status: "completed",
      created_at: now - 6 * 60 * 60,
      finished_at: now - 6 * 60 * 60,
      worktree_status: "merged",
      worktree: { worktree_root: recentWorktree, repo_root: path.join(root, "repo") },
    });
    writeJob(jobsDir, {
      job_id: "old-wt",
      status: "failed",
      created_at: now - 2 * DAY,
      finished_at: now - 2 * DAY,
      worktree_status: "merged",
      worktree: { worktree_root: oldWorktree, repo_root: path.join(root, "repo") },
    });

    const automatic = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 120, maxDays: 14, orphanGraceSec: 24 * 60 * 60 },
    });
    assert.equal(automatic.removedWorktrees, 2);
    assert.deepEqual(
      automatic.removedWorktreeIds.sort(),
      ["clean-missing", "old-wt"],
    );
    assert.equal(fs.existsSync(runningWorktree), true, "running jobs keep their worktree");
    assert.equal(fs.existsSync(recentWorktree), true, "grace protects a recent terminal worktree");
    assert.equal(fs.existsSync(oldWorktree), false);
    assert.equal(fs.existsSync(cleanMissing.wt), false);
    assert.equal(fs.existsSync(dirtyMissing.wt), true, "dirty missing owners are preserved");
    assert.equal(fs.existsSync(unmergedMissing.wt), true, "unmerged missing owners are preserved");
    assert.deepEqual(
      automatic.skippedWorktrees.sort(),
      ["dirty-missing", "unmerged-missing"],
    );

    const immediate = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 120, maxDays: 14, orphanGraceSec: 24 * 60 * 60 },
      immediate: true,
    });
    assert.equal(immediate.removedWorktrees, 1);
    assert.deepEqual(immediate.removedWorktreeIds, ["recent-wt"]);
    assert.equal(fs.existsSync(recentWorktree), false);
    assert.equal(fs.existsSync(runningWorktree), true);
    assert.equal(fs.existsSync(dirtyMissing.wt), true);
    assert.equal(fs.existsSync(unmergedMissing.wt), true);
  } finally {
    removeDir(root);
  }
});

test("job pruning trusts the directory entry name, never meta.job_id", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    writeJobAt(jobsDir, "dirA", {
      job_id: "dirB",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
    });
    writeJobAt(jobsDir, "dirB", {
      job_id: "dirB",
      status: "running",
      created_at: now - 1 * DAY,
    });
    const report = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 1, orphanGraceSec: 1 },
    });
    assert.deepEqual(report.removedJobIds, ["dirA"]);
    assert.equal(fs.existsSync(path.join(jobsDir, "dirA")), false);
    assert.equal(getJobMeta(root, "dirA"), null);
    assert.ok(getJobMeta(root, "dirB"));
  } finally {
    removeDir(root);
  }
});

test("storage inspection reports bounded sizes, terminal counts and orphan candidates", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    writeJob(jobsDir, { job_id: "done", status: "completed", created_at: now - 30 * DAY });
    writeJob(jobsDir, { job_id: "live", status: "running", created_at: now - 30 * DAY });
    const merged = writeWorktree(worktreesDir, "merged", 2 * DAY, now);
    writeJob(jobsDir, {
      job_id: "merged",
      status: "completed",
      created_at: now - 3 * DAY,
      finished_at: now - 3 * DAY,
      worktree_status: "cleaned",
      worktree: { worktree_root: merged, repo_root: path.join(root, "repo") },
    });

    const summary = await inspectStorage({ jobsDir, worktreesDir, nowSec: now });
    assert.equal(summary.terminalJobCount, 2);
    assert.equal(summary.orphanWorktreeCount, 1);
    assert.ok(summary.jobsDirBytes > 0);
    assert.ok(summary.worktreesDirBytes > 0);
    assert.equal(summary.totalBytes, summary.jobsDirBytes + summary.worktreesDirBytes);
  } finally {
    removeDir(root);
  }
});

test("active warm pool slots survive retention while dead-PID brawn-warm leftovers are cleaned", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const repo = initRepo(root);

    const created = await createWorktree(repo, path.join(worktreesDir, "job-1"), "brawn/job-1", {
      BRAWN_WORKTREE_WARM_POOL: "1",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    await waitForWarmPoolIdle(created.repo_root);
    await removeWorktree(created.repo_root, created.worktree_root, created.branch);

    const warmName = fs
      .readdirSync(worktreesDir)
      .find((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
    assert.ok(warmName, "expected a background warm slot");
    assert.ok(warmName.startsWith(`${WARM_POOL_DIR_PREFIX}${process.pid}-`));
    const warmDir = path.join(worktreesDir, warmName);

    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.ok(typeof deadPid === "number" && deadPid > 0);
    assert.equal(isPidAlive(deadPid), false);
    const deadName = `${WARM_POOL_DIR_PREFIX}${deadPid}-deadbeef`;
    const deadDir = path.join(worktreesDir, deadName);
    git(repo, "worktree", "add", "--detach", deadDir, "HEAD");

    const liveName = `${WARM_POOL_DIR_PREFIX}${process.pid}-livebeef`;
    const liveDir = path.join(worktreesDir, liveName);
    git(repo, "worktree", "add", "--detach", liveDir, "HEAD");

    const now = Math.floor(Date.now() / 1000);
    const fast = await inspectStorage({
      jobsDir,
      worktreesDir,
      nowSec: now,
      orphanGraceSec: 0,
      auditOrphans: false,
    });
    assert.equal(fast.orphanWorktreeCount, 1, "only the dead-PID warm leftover is an orphan");

    const audited = await inspectStorage({
      jobsDir,
      worktreesDir,
      nowSec: now,
      orphanGraceSec: 0,
    });
    assert.equal(audited.orphanWorktreeCount, 1);

    const report = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: now,
      immediate: true,
    });
    assert.deepEqual(report.removedWorktreeIds, [deadName]);
    assert.equal(fs.existsSync(deadDir), false);
    assert.equal(fs.existsSync(warmDir), true, "tracked warm slot must survive");
    assert.equal(fs.existsSync(liveDir), true, "live-PID warm dir must survive");
  } finally {
    await clearWarmWorktreePool();
    removeDir(root);
  }
});

test("dead-PID clean warm slots on rebased non-ancestor commits are reclaimed while dirty or live-PID warm slots are preserved", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const repo = initRepo(root);

    // Create a second commit that we will later rewrite away (simulating rebase/reset).
    fs.writeFileSync(path.join(repo, "old.txt"), "before rebase\n", "utf8");
    git(repo, "add", "old.txt");
    git(repo, "commit", "-m", "pre-rebase commit");

    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.ok(typeof deadPid === "number" && deadPid > 0);
    assert.equal(isPidAlive(deadPid), false);

    const deadCleanName = `${WARM_POOL_DIR_PREFIX}${deadPid}-rebased1`;
    const deadCleanDir = path.join(worktreesDir, deadCleanName);
    git(repo, "worktree", "add", "--detach", deadCleanDir, "HEAD");

    const deadDirtyName = `${WARM_POOL_DIR_PREFIX}${deadPid}-dirty001`;
    const deadDirtyDir = path.join(worktreesDir, deadDirtyName);
    git(repo, "worktree", "add", "--detach", deadDirtyDir, "HEAD");
    fs.writeFileSync(path.join(deadDirtyDir, "user-edit.txt"), "keep me\n", "utf8");

    const liveName = `${WARM_POOL_DIR_PREFIX}${process.pid}-live0001`;
    const liveDir = path.join(worktreesDir, liveName);
    git(repo, "worktree", "add", "--detach", liveDir, "HEAD");

    // Rewrite main branch history so the detached warm slots' commit is no longer an ancestor of HEAD.
    git(repo, "reset", "--hard", "HEAD~1");
    fs.writeFileSync(path.join(repo, "rebased.txt"), "after rebase\n", "utf8");
    git(repo, "add", "rebased.txt");
    git(repo, "commit", "-m", "rebased commit");

    const report = await runRetention({
      jobsDir,
      worktreesDir,
      nowSec: Math.floor(Date.now() / 1000),
      immediate: true,
    });
    assert.deepEqual(report.removedWorktreeIds, [deadCleanName]);
    assert.deepEqual(report.skippedWorktrees, [deadDirtyName]);
    assert.equal(fs.existsSync(deadCleanDir), false, "clean dead-PID warm slot must be reclaimed after rebase");
    assert.equal(fs.existsSync(deadDirtyDir), true, "dirty dead-PID warm slot must be preserved");
    assert.equal(fs.existsSync(liveDir), true, "live-PID warm slot must stay protected");
  } finally {
    await clearWarmWorktreePool();
    removeDir(root);
  }
});

test("JobManager auto retention is throttled and applies env policy", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const now = 1_000_000_000;
    const manager = new JobManager(stateDir, {
      env: {
        BRAWN_RETENTION_MAX_JOBS: "10",
        BRAWN_RETENTION_MAX_DAYS: "1",
      },
      now: () => now,
    });
    writeJob(manager.jobsDir, {
      job_id: "old-terminal",
      status: "completed",
      created_at: now - 3 * DAY,
      finished_at: now - 3 * DAY,
    });
    writeJob(manager.jobsDir, {
      job_id: "fresh-terminal",
      status: "completed",
      created_at: now - 1 * 60 * 60,
      finished_at: now - 1 * 60 * 60,
    });
    const first = await manager.maybeAutoRetentionSweep();
    assert.ok(first);
    assert.equal(first?.removedJobs, 1);
    assert.equal(fs.existsSync(path.join(manager.jobsDir, "old-terminal")), false);
    assert.equal(fs.existsSync(path.join(manager.jobsDir, "fresh-terminal")), true);
    assert.equal(await manager.maybeAutoRetentionSweep(), null, "the sweep is throttled for an hour");
  } finally {
    removeDir(root);
  }
});

test("cleanup_storage requires confirmation and reports fresh storage", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const now = 1_000_000_000;
    const manager = new JobManager(stateDir, {
      env: {
        BRAWN_RETENTION_MAX_JOBS: "10",
        BRAWN_RETENTION_MAX_DAYS: "1",
      },
      now: () => now,
    });
    writeJob(manager.jobsDir, {
      job_id: "cleanup-old",
      status: "completed",
      created_at: now - 3 * DAY,
      finished_at: now - 3 * DAY,
    }, 2048);

    const rejected = await manager.appJobAction({ action: "cleanup_storage", limit: 10 });
    assert.equal(rejected.ok, false);
    assert.match(String(rejected.error), /confirm_cleanup/);
    assert.equal(fs.existsSync(path.join(manager.jobsDir, "cleanup-old")), true);

    const result = await manager.appJobAction({
      action: "cleanup_storage",
      confirm_cleanup: true,
      limit: 10,
    });
    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.removed_jobs, 1);
    assert.deepEqual(result.removed_job_ids, ["cleanup-old"]);
    assert.ok(result.reclaimed_bytes > 0);
    assert.equal(fs.existsSync(path.join(manager.jobsDir, "cleanup-old")), false);
    assert.ok(result.storage);
    assert.equal(result.storage.orphan_worktrees_count, 0);
  } finally {
    removeDir(root);
  }
});

test.skipIf(process.platform === "win32")(
  "POSIX job state uses owner-only 0700 directories and 0600 files",
  async () => {
    const root = tempDir();
    try {
      const stateDir = path.join(root, "plugin-data");
      const project = path.join(root, "project");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, "app.txt"), "v1\n", "utf8");
      const manager = new JobManager(stateDir, {
        env: { PATH: process.env.PATH },
        now: () => Date.now() / 1000,
        buildCliCommand: () => [
          [process.execPath, "-e", "process.stdout.write('ok\\n')"],
          null,
        ],
      });
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(manager.jobsDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(manager.worktreesDir).mode & 0o777, 0o700);

      const job = await manager.dispatchTask({
        executor: "dsh",
        prompt: "permission probe",
        cwd: project,
      });
      const results = await manager.waitOrPoll([String(job.job_id)], 10);
      assert.equal(results[0]?.status, "completed");

      const jobDir = path.join(manager.jobsDir, String(job.job_id));
      assert.equal(fs.statSync(jobDir).mode & 0o777, 0o700);
      assert.equal(
        fs.statSync(stateDbPath(stateDir)).mode & 0o777,
        0o600,
        "brawn.db must be owner-only",
      );
      for (const name of ["prompt.txt", "stdout.log", "stderr.log"]) {
        assert.equal(
          fs.statSync(path.join(jobDir, name)).mode & 0o777,
          0o600,
          `${name} must be owner-only`,
        );
      }
    } finally {
      removeDir(root);
    }
  },
);

test("runRetention and JobManager.runRetentionSweep remove safe worktrees non-blockingly while preserving dirty/unmerged ones", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const now = 1_000_000_000;
    const manager = new JobManager(stateDir, {
      env: {
        BRAWN_RETENTION_MAX_JOBS: "10",
        BRAWN_RETENTION_MAX_DAYS: "1",
      },
      now: () => now,
    });
    const cleanMissing = createGitWorktree(stateDir, "clean-async", "clean");
    const dirtyMissing = createGitWorktree(stateDir, "dirty-async", "dirty");
    for (const entry of [cleanMissing, dirtyMissing]) {
      const stamp = now - 3 * DAY;
      fs.utimesSync(entry.wt, stamp, stamp);
    }
    writeJob(manager.jobsDir, {
      job_id: "old-async-job",
      status: "completed",
      created_at: now - 3 * DAY,
      finished_at: now - 3 * DAY,
    });

    const report = await manager.runRetentionSweep({ immediate: false });
    assert.equal(report.removedWorktrees, 1);
    assert.deepEqual(report.removedWorktreeIds, ["clean-async"]);
    assert.deepEqual(report.skippedWorktrees, ["dirty-async"]);
    assert.equal(report.removedJobs, 1);
    assert.deepEqual(report.removedJobIds, ["old-async-job"]);
    assert.equal(fs.existsSync(cleanMissing.wt), false);
    assert.equal(fs.existsSync(dirtyMissing.wt), true);

    // Direct runRetention call also preserves dirty worktrees cleanly.
    const second = await runRetention({
      jobsDir: manager.jobsDir,
      worktreesDir: manager.worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 1, orphanGraceSec: 1 },
      immediate: true,
    });
    assert.equal(second.removedWorktrees, 0);
    assert.deepEqual(second.skippedWorktrees, ["dirty-async"]);
  } finally {
    removeDir(root);
  }
});

test("retention persists per-conversation and __global__ rollups before deleting job dirs and double-sweep is idempotent", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const jobsDir = path.join(stateDir, "jobs");
    const worktreesDir = path.join(stateDir, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    const convA = "11111111-2222-4333-8444-555555556666";

    // Two old jobs for convA (1 completed, 1 failed) + one old job without conversation -> __global__
    writeJob(jobsDir, {
      job_id: "pruned-conv-a-1",
      origin_conversation_id: convA,
      executor: "dsh",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY + 40,
      telemetry: {
        input_tokens: 10_000,
        cached_input_tokens: 7_000,
        net_new_input_tokens: 3_000,
        output_tokens: 2_000,
        total_tokens: 12_000,
        tool_calls: 9,
        cost_usd: 0.0125,
      },
    });
    writeJob(jobsDir, {
      job_id: "pruned-conv-a-2",
      origin_conversation_id: convA,
      executor: "claude",
      status: "failed",
      created_at: now - 25 * DAY,
      finished_at: now - 25 * DAY + 15,
      telemetry: {
        input_tokens: 5_000,
        cached_input_tokens: 2_000,
        net_new_input_tokens: 3_000,
        output_tokens: 1_000,
        total_tokens: 6_000,
        tool_calls: 4,
        cost_usd: 0.05,
      },
    });
    writeJob(jobsDir, {
      job_id: "pruned-global-1",
      executor: "codex",
      status: "canceled",
      created_at: now - 20 * DAY,
      finished_at: now - 20 * DAY + 10,
      telemetry: {
        input_tokens: 4_000,
        cached_input_tokens: 1_000,
        net_new_input_tokens: 3_000,
        output_tokens: 500,
        total_tokens: 4_500,
        tool_calls: 2,
        cost_usd: 0.02,
      },
    });
    // One recent job for convA that stays on disk.
    writeJob(jobsDir, {
      job_id: "kept-conv-a-3",
      origin_conversation_id: convA,
      executor: "dsh",
      status: "completed",
      created_at: now - 1 * DAY,
      finished_at: now - 1 * DAY + 20,
      telemetry: {
        input_tokens: 8_000,
        cached_input_tokens: 6_000,
        net_new_input_tokens: 2_000,
        output_tokens: 1_500,
        total_tokens: 9_500,
        tool_calls: 6,
      },
    });

    const first = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
    });
    assert.equal(first.removedJobs, 3);
    assert.equal(fs.existsSync(path.join(jobsDir, "pruned-conv-a-1")), false);
    assert.equal(fs.existsSync(path.join(jobsDir, "pruned-conv-a-2")), false);
    assert.equal(fs.existsSync(path.join(jobsDir, "pruned-global-1")), false);
    assert.equal(fs.existsSync(path.join(jobsDir, "kept-conv-a-3")), true);

    const rollupA = readConversationRollup(stateDir, convA);
    assert.ok(rollupA);
    assert.equal(rollupA.job_count, 2);
    assert.equal(rollupA.completed_count, 1);
    assert.equal(rollupA.failed_count, 1);
    assert.equal(rollupA.canceled_count, 0);
    assert.equal(rollupA.input_tokens, 15_000);
    assert.equal(rollupA.cached_input_tokens, 9_000);
    assert.equal(rollupA.net_new_input_tokens, 6_000);
    assert.equal(rollupA.output_tokens, 3_000);
    assert.equal(rollupA.tool_calls, 13);
    assert.equal(rollupA.cost_usd, 0.0625);
    assert.deepEqual(rollupA.by_executor, {
      dsh: { tasks: 1, tokens: 12_000 },
      claude: { tasks: 1, tokens: 6_000 },
    });

    const store = readRetentionRollups(stateDir);
    const globalRollup = store.conversations[GLOBAL_ROLLUP_KEY];
    assert.ok(globalRollup);
    assert.equal(globalRollup.job_count, 1);
    assert.equal(globalRollup.canceled_count, 1);
    assert.equal(globalRollup.input_tokens, 4_000);
    assert.equal(globalRollup.output_tokens, 500);
    assert.equal(globalRollup.tool_calls, 2);
    assert.equal(globalRollup.cost_usd, 0.02);

    // Second sweep (normal) is completely idempotent.
    const second = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
    });
    assert.equal(second.removedJobs, 0);
    assert.deepEqual(readConversationRollup(stateDir, convA), rollupA);

    // Even if a previously rolled-up job directory is still present (e.g., failed unlink),
    // re-sweeping removes the dir without double-counting into rollups.
    writeJob(jobsDir, {
      job_id: "pruned-conv-a-1",
      origin_conversation_id: convA,
      executor: "dsh",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY + 40,
      telemetry: {
        input_tokens: 10_000,
        cached_input_tokens: 7_000,
        net_new_input_tokens: 3_000,
        output_tokens: 2_000,
        total_tokens: 12_000,
        tool_calls: 9,
        cost_usd: 0.0125,
      },
    });
    const third = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
    });
    assert.equal(third.removedJobs, 1);
    assert.equal(fs.existsSync(path.join(jobsDir, "pruned-conv-a-1")), false);
    assert.deepEqual(readConversationRollup(stateDir, convA), rollupA);
  } finally {
    removeDir(root);
  }
});

test("retention recovers safely from corrupt or missing rollup summary files", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const jobsDir = path.join(stateDir, "jobs");
    const worktreesDir = path.join(stateDir, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;
    const conv = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    // Missing file returns empty store without throwing.
    assert.equal(readConversationRollup(stateDir, conv), null);
    assert.deepEqual(readRetentionRollups(stateDir).conversations, {});

    // Corrupt JSON in kv_store does not throw on read or on retention sweep, and heals cleanly.
    const db = openStateDb(stateDir, { create: true })!;
    db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run("retention_rollups", "{not valid json", now);
    assert.equal(readConversationRollup(stateDir, conv), null);

    writeJob(jobsDir, {
      job_id: "recover-1",
      origin_conversation_id: conv,
      executor: "dsh",
      status: "completed",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY + 10,
      telemetry: {
        input_tokens: 2_000,
        cached_input_tokens: 1_000,
        net_new_input_tokens: 1_000,
        output_tokens: 500,
        tool_calls: 3,
      },
    });

    const report = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
    });
    assert.equal(report.removedJobs, 1);
    assert.deepEqual(report.errors, []);
    const rollup = readConversationRollup(stateDir, conv);
    assert.ok(rollup);
    assert.equal(rollup.job_count, 1);
    assert.equal(rollup.input_tokens, 2_000);
    assert.equal(rollup.output_tokens, 500);
    assert.equal(rollup.tool_calls, 3);
  } finally {
    removeDir(root);
  }
});

test("rollup helpers handle resolution allocation and token merge edge cases", () => {
  assert.deepEqual(prunedRollupStatusCounts(null), { failed: 0, canceled: 0 });
  assert.deepEqual(prunedRollupStatusCounts({ failed_count: -2, canceled_count: -1 } as any), {
    failed: 0,
    canceled: 0,
  });
  const unresolved = { failed_count: 2, canceled_count: 1 } as any;
  assert.deepEqual(prunedRollupStatusCounts(unresolved), { failed: 2, canceled: 1 });
  assert.deepEqual(
    prunedRollupStatusCounts({ ...unresolved, resolved_failed_count: 1 }),
    { failed: 1, canceled: 1 },
  );
  assert.deepEqual(
    prunedRollupStatusCounts({ ...unresolved, resolved_failed_count: 2 }),
    { failed: 0, canceled: 1 },
  );
  assert.deepEqual(
    prunedRollupStatusCounts({ ...unresolved, resolved_failed_count: 3 }),
    { failed: 0, canceled: 0 },
  );
  assert.deepEqual(
    prunedRollupStatusCounts({ ...unresolved, resolved_failed_count: 99 }),
    { failed: 0, canceled: 0 },
  );

  const base = {
    input_tokens: 100,
    cached_input_tokens: 20,
    net_new_input_tokens: 80,
    output_tokens: 50,
    total_tokens: 150,
  };
  assert.deepEqual(mergeRollupTokens(base, null), {
    ...base,
    cache_hit_rate: 0.2,
  });
  assert.deepEqual(
    mergeRollupTokens(
      {
        input_tokens: 0,
        cached_input_tokens: 0,
        net_new_input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      },
      undefined,
    ),
    {
      input_tokens: 0,
      cached_input_tokens: 0,
      net_new_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cache_hit_rate: null,
    },
  );
  assert.deepEqual(
    mergeRollupTokens(base, {
      input_tokens: 1_000,
      cached_input_tokens: 600,
      net_new_input_tokens: 400,
      output_tokens: 200,
      total_tokens: 9_999,
    } as any),
    {
      input_tokens: 1_100,
      cached_input_tokens: 620,
      net_new_input_tokens: 480,
      output_tokens: 250,
      total_tokens: 1_350,
      cache_hit_rate: 0.5636,
    },
  );
});

test("inspectStorage with auditOrphans: false still respects orphanGraceSec for fresh worktrees", async () => {
  const root = tempDir();
  try {
    const jobsDir = path.join(root, "jobs");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(path.join(worktreesDir, "fresh-orphan"), { recursive: true });

    const now = Math.floor(Date.now() / 1000);
    const withinGrace = await inspectStorage({
      jobsDir,
      worktreesDir,
      nowSec: now,
      auditOrphans: false,
    });
    assert.equal(withinGrace.orphanWorktreeCount, 0);

    const pastGrace = await inspectStorage({
      jobsDir,
      worktreesDir,
      nowSec: now + 2 * DAY,
      auditOrphans: false,
    });
    assert.equal(pastGrace.orphanWorktreeCount, 1);
  } finally {
    removeDir(root);
  }
});

test("retention reconciles old disk-only orphan jobs/* log dirs while protecting fresh in-flight dirs even on immediate cleanup", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const jobsDir = path.join(stateDir, "jobs");
    const worktreesDir = path.join(stateDir, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;

    // Seed one DB-backed active job plus two disk-only dirs (one old orphan, one fresh in-flight dispatch).
    writeJob(jobsDir, { job_id: "active-db-job", status: "running", created_at: now - 10 });
    const oldOrphan = path.join(jobsDir, "orphan-old-logs");
    const freshInFlight = path.join(jobsDir, "inflight-dispatch-dir");
    fs.mkdirSync(oldOrphan, { recursive: true });
    fs.mkdirSync(freshInFlight, { recursive: true });
    fs.writeFileSync(path.join(oldOrphan, "stdout.log"), "y".repeat(512), "utf8");
    fs.writeFileSync(path.join(freshInFlight, "stdout.log"), "z".repeat(512), "utf8");
    fs.utimesSync(oldOrphan, now - 3 * DAY, now - 3 * DAY);
    fs.utimesSync(freshInFlight, now - 60, now - 60);

    // Even under immediate: true, old orphan is removed while fresh meta===null dir survives.
    const immediate = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
      immediate: true,
    });
    assert.deepEqual(immediate.removedJobIds, ["orphan-old-logs"]);
    assert.equal(immediate.removedJobs, 1);
    assert.ok(immediate.reclaimedBytes >= 512);
    assert.equal(fs.existsSync(oldOrphan), false);
    assert.equal(
      fs.existsSync(freshInFlight),
      true,
      "fresh meta===null in-flight dispatch dir must survive immediate cleanup",
    );
    assert.equal(fs.existsSync(path.join(jobsDir, "active-db-job")), true);

    // Explicitly passing orphanGraceSec: 0 allows removing the unreferenced dir.
    const zeroGrace = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: 0 },
      immediate: true,
    });
    assert.deepEqual(zeroGrace.removedJobIds, ["inflight-dispatch-dir"]);
    assert.equal(fs.existsSync(freshInFlight), false);
    assert.ok(getJobMeta(stateDir, "active-db-job"));
  } finally {
    removeDir(root);
  }
});

test("retention cleans expired agy session_ids while excluding sessions still referenced by non-pruned jobs", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    const jobsDir = path.join(stateDir, "jobs");
    const worktreesDir = path.join(stateDir, "worktrees");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
    const now = 1_000_000_000;

    // Expired agy job with unreferenced session -> MUST be cleaned.
    writeJob(jobsDir, {
      job_id: "agy-old-unreferenced",
      executor: "agy",
      status: "completed",
      session_id: "agy-sess-prune-1",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
    });
    // Expired agy job whose session is STILL referenced by a recent resumed child -> MUST NOT be cleaned.
    writeJob(jobsDir, {
      job_id: "agy-old-shared-parent",
      executor: "agy",
      status: "completed",
      session_id: "agy-sess-shared",
      created_at: now - 25 * DAY,
      finished_at: now - 25 * DAY,
    });
    writeJob(jobsDir, {
      job_id: "agy-recent-shared-child",
      executor: "agy",
      status: "completed",
      session_id: "agy-sess-shared",
      created_at: now - 1 * DAY,
      finished_at: now - 1 * DAY,
    });
    // Expired non-agy job -> MUST NOT be sent to agy cleaner.
    writeJob(jobsDir, {
      job_id: "codex-old",
      executor: "codex",
      status: "completed",
      session_id: "codex-sess-1",
      created_at: now - 30 * DAY,
      finished_at: now - 30 * DAY,
    });

    const cleanedBatches: Array<{ ids: string[]; reason?: string }> = [];
    const report = await runRetention({
      stateDir,
      jobsDir,
      worktreesDir,
      nowSec: now,
      policy: { maxJobs: 10, maxDays: 14, orphanGraceSec: DAY },
      cleanAgyConversations: async (sessionIds, opts) => {
        cleanedBatches.push({ ids: [...sessionIds], reason: opts?.reason });
        return { attempted: 1, batches: 1, skippedActive: 0, skippedGuard: false, errors: [] };
      },
    });

    assert.deepEqual(
      report.removedJobIds.sort(),
      ["agy-old-shared-parent", "agy-old-unreferenced", "codex-old"],
    );
    assert.deepEqual(cleanedBatches, [
      { ids: ["agy-sess-prune-1"], reason: "retention" },
    ]);
  } finally {
    removeDir(root);
  }
});
