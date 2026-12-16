import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  applyWorktreeToRepoAsync,
  captureWorkspaceTreeAsync,
  createWorktreeAsync,
  getDiffSummaryAsync,
  getIncrementalDiffSummaryAsync,
  getTreeRangeDiffSummaryAsync,
  removeWorktreeAsync,
} from "./git_ops_async";
import { JobManager } from "./jobs";

describe("git_ops_async", () => {
  test("async worktree create -> incremental diff -> merge -> remove works non-blockingly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-git-async-"));
    try {
      const repo = path.join(root, "repo");
      const wtRoot = path.join(root, "wt", "async-1");
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
      execFileSync("git", ["add", ".gitignore", "app.ts"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
      fs.writeFileSync(path.join(repo, ".env"), "LOCAL=true\n");

      const created = await createWorktreeAsync(repo, wtRoot, "brawn/async-1");
      assert.ok(fs.existsSync(created.worktree_root));
      assert.deepEqual(created.warmup?.copied_env_files, [".env"]);

      const baseline = await captureWorkspaceTreeAsync(created.worktree_root);
      assert.ok(baseline);

      fs.writeFileSync(path.join(created.worktree_root, "app.ts"), "export const v = 2;\n");
      fs.writeFileSync(path.join(created.worktree_root, "extra.ts"), "export const e = 3;\n");

      const inc = await getIncrementalDiffSummaryAsync(created.worktree_root, baseline, true, 50);
      assert.ok(inc);
      assert.equal(inc.changed_files_total, 2);
      assert.match(inc.diff ?? "", /export const v = 2/);

      const range = await getTreeRangeDiffSummaryAsync(
        created.worktree_root,
        baseline,
        inc.end_tree,
        true,
        50,
      );
      assert.ok(range);
      assert.equal(range.changed_files_total, 2);
      assert.match(range.diff ?? "", /export const v = 2/);

      const diff = await getDiffSummaryAsync(created.worktree_root, true, 50);
      assert.equal(diff.is_git_repo, true);
      assert.ok(diff.changed_files.includes("app.ts"));

      const merged = await applyWorktreeToRepoAsync(created.worktree_root, repo);
      assert.equal(merged.applied, true);
      assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const v = 2;\n");
      assert.equal(fs.readFileSync(path.join(repo, "extra.ts"), "utf8"), "export const e = 3;\n");

      const removed = await removeWorktreeAsync(repo, created.worktree_root, created.branch);
      assert.equal(removed.cleaned, true);
      assert.equal(fs.existsSync(created.worktree_root), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("JobManager async hot paths: dispatchTaskAsync -> getTaskDetailsAsync -> resumeTaskAsync -> manageJobAsync", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-jm-async-"));
    try {
      const repo = path.join(root, "repo");
      const stateDir = path.join(root, "state");
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "file.ts"), "export const n = 1;\n");
      execFileSync("git", ["add", "file.ts"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const manager = new JobManager(stateDir, {
        env: { PATH: process.env.PATH },
        buildCliCommand: (_exec, _prompt, effectiveCwd) => [
          [
            process.execPath,
            "-e",
            `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(
              path.join(effectiveCwd, "file.ts"),
            )}, "export const n = 2;\\n"); console.log(JSON.stringify({ type: "thread.started", thread_id: "sess-async-1" }));`,
          ],
          null,
        ],
      });

      const job = await manager.dispatchTaskAsync({
        executor: "codex",
        prompt: "edit file",
        cwd: repo,
        useWorktree: true,
      });
      await manager.waitOrPoll([String(job.job_id)], 10);

      const details = await manager.getTaskDetailsAsync(String(job.job_id), { includeDiff: true });
      assert.equal(details.status, "completed");
      assert.equal(details.git?.is_git_repo, true);
      assert.match(String(details.git?.diff ?? ""), /export const n = 2/);

      // Ensure session_id is recorded so resumeTaskAsync exercises dispatchTaskAsync.
      const meta = manager.loadMeta(String(job.job_id));
      if (!meta.session_id) {
        meta.session_id = "sess-async-1";
        manager.saveMeta(meta);
      }

      const resumed = await manager.resumeTaskAsync(String(job.job_id), "follow-up check");
      await manager.waitOrPoll([String(resumed.job_id)], 10);
      const resumedMeta = manager.loadMeta(String(resumed.job_id));
      assert.equal(resumedMeta.parent_job_id, job.job_id);
      assert.equal(resumedMeta.status, "completed");

      const cleaned = await manager.manageJobAsync("cleanup_worktree", String(job.job_id));
      assert.equal(cleaned.cleaned, true);
      assert.equal(manager.loadMeta(String(job.job_id)).worktree_status, "cleaned");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("applyWorktreeToRepoAsync merges worker commits and rejects conflicts without touching target repo", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-git-async-commit-"));
    try {
      const repo = path.join(root, "repo");
      const wt1Root = path.join(root, "wt", "committed");
      const wt2Root = path.join(root, "wt", "conflicting");
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
      execFileSync("git", ["add", "app.ts"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const wt1 = await createWorktreeAsync(repo, wt1Root, "brawn/async-committed");
      const wt2 = await createWorktreeAsync(repo, wt2Root, "brawn/async-conflicting");
      assert.ok(wt1.base_commit && /^[0-9a-f]{40,64}$/i.test(wt1.base_commit));

      // Worker 1 commits changes inside its worktree.
      fs.writeFileSync(path.join(wt1.worktree_root, "app.ts"), "export const v = 42;\n");
      fs.writeFileSync(path.join(wt1.worktree_root, "committed.ts"), "export const c = true;\n");
      execFileSync("git", ["add", "-A"], { cwd: wt1.worktree_root });
      execFileSync("git", ["commit", "-q", "-m", "worker commit"], { cwd: wt1.worktree_root });

      const merged1 = await applyWorktreeToRepoAsync(wt1.worktree_root, repo, wt1.base_commit);
      assert.equal(merged1.applied, true, JSON.stringify(merged1));
      assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const v = 42;\n");
      assert.equal(
        fs.readFileSync(path.join(repo, "committed.ts"), "utf8"),
        "export const c = true;\n",
      );

      // Worker 2 edits the same line -> conflict leaves target repo untouched.
      fs.writeFileSync(path.join(wt2.worktree_root, "app.ts"), "export const v = 99;\n");
      fs.writeFileSync(path.join(wt2.worktree_root, "should-not-exist.ts"), "nope\n");
      const merged2 = await applyWorktreeToRepoAsync(wt2.worktree_root, repo, wt2.base_commit);
      assert.equal(merged2.applied, false);
      assert.match(String(merged2.error), /git apply --check; target repo left untouched/);
      assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const v = 42;\n");
      assert.equal(fs.existsSync(path.join(repo, "should-not-exist.ts")), false);

      await removeWorktreeAsync(repo, wt1.worktree_root, wt1.branch);
      await removeWorktreeAsync(repo, wt2.worktree_root, wt2.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
