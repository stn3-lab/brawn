import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createWorktree, removeWorktree } from "./git_ops";
import { warmupWorktree } from "./worktree_warmup";

function initTestRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n.env.local\nnode_modules/\n");
  fs.writeFileSync(path.join(dir, "index.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", ".gitignore", "index.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("worktree_warmup", () => {
  test("copies gitignored .env files and warms gitignored node_modules without dirtying git status", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-"));
    try {
      const repo = path.join(root, "repo");
      const wt = path.join(root, "wt", "job-1");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "API_TOKEN=secret-123\n");
      fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

      const created = createWorktree(repo, wt, "brawn/warmup-1", {});
      const report = created.warmup;
      assert.ok(report, "createWorktree should attach warmup report");

      assert.equal(report.enabled, true);
      assert.deepEqual(report.copied_env_files, [".env"]);
      assert.deepEqual(report.warmed_dirs, ["node_modules"]);
      assert.notEqual(report.strategy, "none");
      assert.equal(
        fs.readFileSync(path.join(created.worktree_root, ".env"), "utf8"),
        "API_TOKEN=secret-123\n",
      );
      assert.equal(
        fs.readFileSync(path.join(created.worktree_root, "node_modules", "pkg", "index.js"), "utf8"),
        "module.exports = 1;\n",
      );

      // Must keep git status 100% clean.
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd: created.worktree_root,
        encoding: "utf8",
      }).trim();
      assert.equal(status, "");

      removeWorktree(repo, created.worktree_root, created.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips tracked files and respects BRAWN_WORKTREE_WARMUP=0 opt-out", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-optout-"));
    try {
      const repo = path.join(root, "repo");
      const wt = path.join(root, "wt", "job-2");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
      // Not gitignored: must never be copied even if listed.
      fs.writeFileSync(path.join(repo, ".env.unignored"), "NOPE=1\n");

      const created = createWorktree(repo, wt, "brawn/warmup-2", {
        BRAWN_WORKTREE_WARMUP: "0",
      });
      assert.equal(created.warmup?.enabled, false);
      const disabled = warmupWorktree(repo, created.worktree_root, {
        env: { BRAWN_WORKTREE_WARMUP: "0" },
      });
      assert.equal(disabled.enabled, false);
      assert.deepEqual(disabled.copied_env_files, []);

      const unignored = warmupWorktree(repo, created.worktree_root, {
        env: {},
        envFiles: [".env.unignored"],
        depDirs: [],
      });
      assert.deepEqual(unignored.copied_env_files, []);
      assert.equal(fs.existsSync(path.join(created.worktree_root, ".env.unignored")), false);

      removeWorktree(repo, created.worktree_root, created.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
