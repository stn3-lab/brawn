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
  removeWorktreeAsync,
} from "./git_ops_async";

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
});
